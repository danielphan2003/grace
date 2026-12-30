import { STORAGE_KEY_LINKED_ENVIRONMENTS, type EnvironmentId } from "@grace/client-runtime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { disconnectRemote } from "./webAuth.ts";
import {
  createEnvApiClient,
  hostedApiClient,
  resolveCoverArtSrc,
  resolveCoverArtSrcForMediaSession,
} from "./webHost.ts";

const NativeURL = URL;
const FIXED_NOW_MS = 1_700_000_000_000;

const okResponse = (bytes: Uint8Array): Response =>
  ({
    ok: true,
    status: 200,
    blob: async () =>
      new Blob([
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      ]),
  }) as unknown as Response;

const errorResponse = (status: number): Response =>
  ({
    ok: false,
    status,
    blob: async () => new Blob(),
  }) as unknown as Response;

const flushMicrotasks = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
};

const setupRemoteCoverEnv = (options?: {
  readonly fetchImpl?: (url: string) => Promise<Response>;
  readonly linkedEnvironments?: ReadonlyArray<{
    readonly id: string;
    readonly serverUrl: string;
    readonly name?: string;
  }>;
}) => {
  const store = new Map<string, string>();
  const environments = options?.linkedEnvironments ?? [
    { id: "env_cover", serverUrl: "https://cover.c-137.me", name: "Cover" },
  ];
  store.set(
    STORAGE_KEY_LINKED_ENVIRONMENTS,
    JSON.stringify(
      environments.map((environment) => ({
        id: environment.id,
        name: environment.name ?? environment.id,
        serverUrl: environment.serverUrl,
        authKind: "bearer",
        addedAtMs: 1,
      })),
    ),
  );
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  });
  let seq = 0;
  const createObjectURL = vi.fn(() => `blob:remote-${++seq}`);
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    if (options?.fetchImpl !== undefined) return options.fetchImpl(String(input));
    return okResponse(new Uint8Array([1, 2, 3, 4]));
  });
  vi.stubGlobal("fetch", fetchMock);
  return { store, createObjectURL, revokeObjectURL, fetchMock };
};

afterEach(() => {
  disconnectRemote();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("web API session credentials", () => {
  it("keeps hosted API calls on this origin while a linked environment exists", async () => {
    const { fetchMock } = setupRemoteCoverEnv({ fetchImpl: async () => errorResponse(401) });
    vi.stubGlobal("URL", NativeURL);
    await expect(hostedApiClient.getStats()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/^\/api\//u),
      expect.objectContaining({ credentials: "same-origin" }),
    );
    await expect(createEnvApiClient("env_cover").getStats()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/cover\.c-137\.me\//u),
      expect.objectContaining({ credentials: "omit" }),
    );
  });
});

describe("webHost remote cover cache", () => {
  it("negative-caches failed remote covers for 60s and retries after TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes("cover-404")) return errorResponse(404);
      if (url.includes("cover-empty")) return okResponse(new Uint8Array());
      throw new Error("network down");
    });
    const { fetchMock } = setupRemoteCoverEnv({ fetchImpl });

    expect(resolveCoverArtSrc("cover-404", 512)).toBeUndefined();
    expect(resolveCoverArtSrc("cover-empty", 512)).toBeUndefined();
    expect(resolveCoverArtSrc("cover-error", 512)).toBeUndefined();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    for (let round = 0; round < 50; round += 1) {
      expect(resolveCoverArtSrc("cover-404", 512)).toBeUndefined();
      expect(resolveCoverArtSrc("cover-empty", 512)).toBeUndefined();
      expect(resolveCoverArtSrc("cover-error", 512)).toBeUndefined();
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);

    fetchImpl.mockImplementation(async () => okResponse(new Uint8Array([9, 8, 7, 6])));
    vi.advanceTimersByTime(59_999);
    expect(resolveCoverArtSrc("cover-404", 512)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    expect(resolveCoverArtSrc("cover-404", 512)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await flushMicrotasks();
    expect(resolveCoverArtSrc("cover-404", 512)).toBe("blob:remote-1");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("clears failed remote cover entries when the connection epoch changes", async () => {
    const fetchImpl = vi.fn(async () => errorResponse(404));
    const firstEnv = setupRemoteCoverEnv({ fetchImpl });

    expect(resolveCoverArtSrc("cover-reset", 512)).toBeUndefined();
    await flushMicrotasks();
    expect(firstEnv.fetchMock).toHaveBeenCalledTimes(1);
    expect(resolveCoverArtSrc("cover-reset", 512)).toBeUndefined();
    expect(firstEnv.fetchMock).toHaveBeenCalledTimes(1);

    disconnectRemote();
    const secondEnv = setupRemoteCoverEnv({ fetchImpl });
    expect(resolveCoverArtSrc("cover-reset", 512)).toBeUndefined();
    await flushMicrotasks();
    expect(secondEnv.fetchMock).toHaveBeenCalledTimes(1);
  });

  it("bounds the remote cover cache by entry count and revokes evicted URLs", async () => {
    const { fetchMock, createObjectURL, revokeObjectURL } = setupRemoteCoverEnv();
    const hashes = Array.from({ length: 256 }, (_, index) => `cover-lru-${index}`);
    for (const hash of hashes) {
      resolveCoverArtSrc(hash, 512);
      await flushMicrotasks();
    }
    expect(fetchMock).toHaveBeenCalledTimes(256);
    expect(createObjectURL).toHaveBeenCalledTimes(256);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    expect(resolveCoverArtSrc(hashes[0], 512)).toBe("blob:remote-1");
    expect(fetchMock).toHaveBeenCalledTimes(256);
    resolveCoverArtSrc("cover-lru-256", 512);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(257);
    expect(createObjectURL).toHaveBeenCalledTimes(257);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:remote-2");
    expect(resolveCoverArtSrc(hashes[0], 512)).toBe("blob:remote-1");
  });

  it("bounds the remote cover cache by total blob bytes", async () => {
    const oneMiB = new Uint8Array(1024 * 1024);
    const { fetchMock, createObjectURL, revokeObjectURL } = setupRemoteCoverEnv({
      fetchImpl: async () => okResponse(oneMiB),
    });
    for (let index = 0; index < 17; index += 1) {
      expect(resolveCoverArtSrc(`cover-big-${index}`, 512)).toBeUndefined();
      await flushMicrotasks();
    }
    expect(fetchMock).toHaveBeenCalledTimes(17);
    expect(createObjectURL).toHaveBeenCalledTimes(17);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:remote-1");
    expect(resolveCoverArtSrc("cover-big-16", 512)).toBe("blob:remote-17");
  });

  it("reuses a requested large cover for Media Session instead of requesting 512", () => {
    const { fetchMock } = setupRemoteCoverEnv();

    expect(resolveCoverArtSrcForMediaSession("cover-session-small")).toBeUndefined();
    expect(resolveCoverArtSrc("cover-session-large", 1024)).toBeUndefined();
    expect(resolveCoverArtSrcForMediaSession("cover-session-large")).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cover.c-137.me/api/covers/cover-session-small?w=512",
    );
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "https://cover.c-137.me/api/covers/cover-session-large?w=1024",
    );
  });

  it("does not reuse stale wifi 1024 history after switching to cellular", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes("w=1024") ? errorResponse(500) : okResponse(new Uint8Array([1, 2, 3, 4])),
    );
    const { fetchMock } = setupRemoteCoverEnv({ fetchImpl });
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });

    expect(resolveCoverArtSrc("cover-stale-history", 1024)).toBeUndefined();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cover.c-137.me/api/covers/cover-stale-history?w=1024",
    );

    vi.stubGlobal("navigator", {
      onLine: true,
      connection: { type: "cellular", effectiveType: "4g", downlink: 10, saveData: false },
    });
    expect(resolveCoverArtSrcForMediaSession("cover-stale-history")).toBeUndefined();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "https://cover.c-137.me/api/covers/cover-stale-history?w=512",
    );
  });

  it("reuses a compatible cellular 1024 request without starting a duplicate 512 fetch", async () => {
    const { fetchMock } = setupRemoteCoverEnv();
    vi.stubGlobal("navigator", {
      onLine: true,
      connection: { type: "cellular", effectiveType: "4g", downlink: 10, saveData: false },
    });

    expect(resolveCoverArtSrc("cover-constrained-reuse", 1024)).toBeUndefined();
    expect(resolveCoverArtSrcForMediaSession("cover-constrained-reuse")).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cover.c-137.me/api/covers/cover-constrained-reuse?w=1024",
    );

    await flushMicrotasks();
    expect(resolveCoverArtSrcForMediaSession("cover-constrained-reuse")).toBe("blob:remote-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("treats effectiveType, downlink, and saveData changes as incompatible on constrained networks", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.includes("w=1024") ? errorResponse(500) : okResponse(new Uint8Array([1, 2, 3, 4])),
    );
    const { fetchMock } = setupRemoteCoverEnv({ fetchImpl });
    const baseConnection = { type: "cellular", effectiveType: "4g", downlink: 10, saveData: false };

    for (const [hash, nextConnection] of [
      ["cover-context-effective", { ...baseConnection, effectiveType: "3g" }],
      ["cover-context-downlink", { ...baseConnection, downlink: 2 }],
      ["cover-context-savedata", { ...baseConnection, saveData: true }],
    ] as const) {
      vi.stubGlobal("navigator", { onLine: true, connection: { ...baseConnection } });
      expect(resolveCoverArtSrc(hash, 1024)).toBeUndefined();
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenLastCalledWith(
        `https://cover.c-137.me/api/covers/${hash}?w=1024`,
      );

      vi.stubGlobal("navigator", { onLine: true, connection: nextConnection });
      expect(resolveCoverArtSrcForMediaSession(hash)).toBeUndefined();
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenLastCalledWith(`https://cover.c-137.me/api/covers/${hash}?w=512`);
    }
  });

  it("reuses cached wifi 1024 artwork on cellular without another request", async () => {
    const { fetchMock } = setupRemoteCoverEnv();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });

    expect(resolveCoverArtSrc("cover-cached-switch", 1024)).toBeUndefined();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.stubGlobal("navigator", {
      onLine: true,
      connection: { type: "cellular", effectiveType: "3g", downlink: 1, saveData: true },
    });
    expect(resolveCoverArtSrcForMediaSession("cover-cached-switch")).toBe("blob:remote-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("partitions 1024 request history by environment", async () => {
    const envA = "env_cover_a" as EnvironmentId;
    const envB = "env_cover_b" as EnvironmentId;
    const { fetchMock } = setupRemoteCoverEnv({
      linkedEnvironments: [
        { id: "env_cover_a", serverUrl: "https://cover-a.c-137.me" },
        { id: "env_cover_b", serverUrl: "https://cover-b.c-137.me" },
      ],
    });
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });

    expect(resolveCoverArtSrc("cover-shared-hash", 1024, envA)).toBeUndefined();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cover-a.c-137.me/api/covers/cover-shared-hash?w=1024",
    );

    expect(resolveCoverArtSrcForMediaSession("cover-shared-hash", envB)).toBeUndefined();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "https://cover-b.c-137.me/api/covers/cover-shared-hash?w=512",
    );
    expect(resolveCoverArtSrcForMediaSession("cover-shared-hash", envA)).toBe("blob:remote-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

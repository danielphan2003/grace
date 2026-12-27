import { STORAGE_KEY_LINKED_ENVIRONMENTS } from "@grace/client-runtime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { disconnectRemote } from "./webAuth.ts";
import { resolveCoverArtSrc, resolveCoverArtSrcForMediaSession } from "./webHost.ts";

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
}) => {
  const store = new Map<string, string>();
  store.set(
    STORAGE_KEY_LINKED_ENVIRONMENTS,
    JSON.stringify([
      {
        id: "env_cover",
        name: "Cover",
        serverUrl: "https://cover.c-137.me",
        authKind: "bearer",
        addedAtMs: 1,
      },
    ]),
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
});

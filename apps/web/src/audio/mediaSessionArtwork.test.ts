import { STORAGE_KEY_LINKED_ENVIRONMENTS, type EnvironmentId } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { OpfsAudioCache } from "./OpfsCache.ts";
import { WebAudioEngine } from "./WebAudioEngine.ts";
import { disconnectRemote } from "./webAuth.ts";
import { resolveCoverArtSrc, resolveCoverArtSrcForMediaSession } from "./webHost.ts";

const tid = (id: string) => id as TrackId;
const ENV_ID = "env_cover" as EnvironmentId;

const makeTrack = (id: string, coverHash: string): Track => ({
  id: tid(id),
  album: "Album",
  title: id,
  artist: "Artist",
  durationMs: 2_000,
  codec: "flac",
  hasLyrics: false,
  sizeBytes: 4,
  updatedAtMs: 0,
  coverHash,
});

const okResponse = (bytes: Uint8Array): Response =>
  ({
    ok: true,
    status: 200,
    blob: async () =>
      new Blob([
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      ]),
  }) as unknown as Response;

const flushMicrotasks = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
};

class FakeAudioContext {
  state = "running";
  sampleRate = 48_000;
  currentTime = 0;
  createGain() {
    return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
  }
  createBufferSource() {
    return {
      playbackRate: { value: 1 },
      start: vi.fn(),
      stop: vi.fn(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      addEventListener: vi.fn(),
    };
  }
  async decodeAudioData() {
    return { duration: 2, length: 4, numberOfChannels: 2 };
  }
  async suspend() {}
  async resume() {}
}

const setupMediaSessionEnv = () => {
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
  const metadataCalls: Array<Record<string, unknown>> = [];
  vi.stubGlobal(
    "MediaMetadata",
    vi.fn(function (init: Record<string, unknown>) {
      metadataCalls.push(init);
      return init;
    }),
  );
  vi.stubGlobal("navigator", {
    onLine: true,
    connection: { type: "cellular", effectiveType: "4g", downlink: 10, saveData: false },
    mediaSession: {
      metadata: null,
      playbackState: "none",
      setActionHandler: vi.fn(),
    },
  });
  let seq = 0;
  vi.stubGlobal("URL", {
    createObjectURL: vi.fn(() => `blob:ms-${++seq}`),
    revokeObjectURL: vi.fn(),
  });
  const fetchMock = vi.fn(async (_input: string | URL | Request) =>
    okResponse(new Uint8Array([1, 2, 3, 4])),
  );
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  return { metadataCalls, fetchMock };
};

afterEach(() => {
  disconnectRemote();
  vi.unstubAllGlobals();
});

describe("Media Session artwork refresh", () => {
  it("refreshes on expand, minimize, and track change without duplicate cover fetches", async () => {
    const { metadataCalls, fetchMock } = setupMediaSessionEnv();
    const cache = new OpfsAudioCache();
    const trackA = makeTrack("ms-track-a", "cover-ms-a");
    const trackB = makeTrack("ms-track-b", "cover-ms-b");
    await cache.write(trackA.id, new ArrayBuffer(4));
    await cache.write(trackB.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn(), undefined, undefined, {
      resolveCoverUrl: (track) => resolveCoverArtSrcForMediaSession(track.coverHash, ENV_ID),
    });

    await engine.loadAndPlay(trackA);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://cover.c-137.me/api/covers/cover-ms-a?w=512");
    await flushMicrotasks();
    engine.refreshMediaSession();
    let latest = metadataCalls.at(-1) as {
      title?: string;
      artwork?: Array<Record<string, unknown>>;
    };
    expect(latest.artwork).toEqual([{ src: "blob:ms-1", sizes: "512x512" }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(resolveCoverArtSrc(trackA.coverHash, 1024, ENV_ID)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "https://cover.c-137.me/api/covers/cover-ms-a?w=1024",
    );
    engine.refreshMediaSession();
    expect(metadataCalls.at(-1)).toBe(latest);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await flushMicrotasks();
    engine.refreshMediaSession();
    latest = metadataCalls.at(-1) as {
      title?: string;
      artwork?: Array<Record<string, unknown>>;
    };
    expect(latest.artwork).toEqual([{ src: "blob:ms-2", sizes: "512x512" }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    engine.refreshMediaSession();
    expect(metadataCalls.at(-1)).toBe(latest);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await engine.loadAndPlay(trackB);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2]?.[0]).toBe("https://cover.c-137.me/api/covers/cover-ms-b?w=512");
    await flushMicrotasks();
    engine.refreshMediaSession();
    latest = metadataCalls.at(-1) as {
      title?: string;
      artwork?: Array<Record<string, unknown>>;
    };
    expect(latest.title).toBe("ms-track-b");
    expect(latest.artwork).toEqual([{ src: "blob:ms-3", sizes: "512x512" }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

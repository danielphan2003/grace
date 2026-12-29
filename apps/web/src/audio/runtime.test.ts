// @effect-diagnostics globalTimers:off -- browser timer stubs drive fake-timer polling tests.
import type { LyricsDocument, PlaybackQueueState, Track, TrackId, UserId } from "@grace/contracts";
import {
  base64UrlToBytes,
  buildRelayVirtualServerUrl,
  bytesToBase64Url,
  decryptRelayFrameAsync,
  deriveRelayKeys,
  encodeLengthPrefixedFrame,
  encryptRelayFrame,
  filterTracksByEnvironment,
  generateRelayKey,
  readLinkedEnvironments,
  RELAY_HEADER_CLIENT_AUTH,
  STORAGE_KEY_LINKED_ENVIRONMENTS,
  utf8Decode,
  utf8Encode,
  writeLinkedEnvironments,
  type EnvironmentId,
  type RelayHttpRequestEnvelope,
} from "@grace/client-runtime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { isPrivateOrLocalOrigin, OpfsAudioCache } from "./OpfsCache.ts";
import { audioRevisionOf, PlaybackClock } from "@grace/client-runtime";
import { Catalog } from "./Catalog.ts";
import { jitteredReconnectDelayMs, LiveSync } from "./LiveSync.ts";
import { computeDesiredPolicyPins, GracePlayerStore, tracksByIdFor } from "./GracePlayerStore.ts";
import {
  completePairHashIfPresent,
  disconnectRemote,
  getFetchForEnv,
  getRemoteConnection,
  getRemoteConnections,
  parsePairingLink,
  renameRemoteConnection,
} from "./webAuth.ts";
import {
  browserStorageHost,
  createEnvApiClient,
  fetchWithEnvAuth,
  webApiClient,
} from "./webHost.ts";
import { WebAudioEngine } from "./WebAudioEngine.ts";

const tid = (id: string) => id as TrackId;

const track: Track = {
  id: tid("one"),
  album: "B",
  title: "A",
  artist: "C",
  durationMs: 2000,
  codec: "flac",
  hasLyrics: false,
  sizeBytes: 4,
  updatedAtMs: 0,
};
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
describe("Web playback clock", () => {
  it("runs one timer at the strongest mounted demand, and sleeps while hidden or paused", () => {
    vi.useFakeTimers();
    const input = {
      appVisible: true,
      isPlaying: true,
      positionMs: 0,
      playbackRate: 1,
      lyricsOffsetMs: 0,
      lyrics: null,
    };
    const clock = new PlaybackClock(() => input);
    const tick = vi.fn();
    const remove = clock.subscribeClock("mini")(tick);
    const dock = clock.subscribeClock("timeline")(() => {});
    expect(vi.getTimerCount()).toBe(1);
    input.positionMs = 1000;
    vi.advanceTimersByTime(1000);
    expect(tick).toHaveBeenCalledOnce();
    dock();
    input.positionMs = 2000;
    vi.advanceTimersByTime(1000);
    expect(tick).toHaveBeenCalledOnce();
    input.appVisible = false;
    clock.refresh();
    expect(vi.getTimerCount()).toBe(0);
    input.appVisible = true;
    input.isPlaying = false;
    clock.refresh();
    expect(vi.getTimerCount()).toBe(0);
    input.isPlaying = true;
    clock.refresh();
    remove();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("updates at word boundaries and refreshes paused offsets", () => {
    vi.useFakeTimers();
    const input = {
      appVisible: true,
      isPlaying: true,
      positionMs: 0,
      playbackRate: 1,
      lyricsOffsetMs: 0,
      lyrics: {
        trackId: track.id,
        format: "ttml" as const,
        lines: [
          {
            voice: "lead" as const,
            startMs: 100,
            endMs: 800,
            text: "one",
            words: [{ text: "one", startMs: 100, endMs: 800 }],
          },
        ],
      },
    };
    const clock = new PlaybackClock(() => input);
    const remove = clock.subscribeClock("lyrics")(() => {});
    input.positionMs = 100;
    vi.advanceTimersByTime(99);
    expect(clock.getClockSnapshot().positionMs).toBe(0);
    vi.advanceTimersByTime(1);
    expect(clock.getClockSnapshot().activeLyric.wordIndex).toBe(0);
    input.isPlaying = false;
    input.lyricsOffsetMs = -100;
    clock.refresh();
    expect(clock.getClockSnapshot().activeLyric.wordIndex).toBe(-1);
    remove();
  });
});
describe("Offline pins", () => {
  it("keeps pinned audio across a streaming cache clear and reload until unpinned", async () => {
    const pins = new Map<string, Response>();
    const storage = {
      match: async (key: string) => pins.get(key)?.clone(),
      open: async () => ({
        keys: async () =>
          [...pins.keys()].map((path) => ({ url: new URL(path, "https://grace.test").href })),
        put: async (key: string, value: Response) => pins.set(key, value),
        delete: async (key: string) => pins.delete(key),
      }),
    };
    vi.stubGlobal("caches", storage);
    const cache = new OpfsAudioCache(4);
    const audio = new Uint8Array([1, 2, 3, 4]).buffer;
    await cache.write(track.id, audio);
    await cache.setPinned(track, true);
    await cache.clear();
    const restored = new OpfsAudioCache();
    expect(await restored.listPins()).toEqual(new Set([track.id]));
    expect(await restored.fetchAndCache(track.id)).toEqual(audio);
    expect(restored.getCachedBytes()).toBe(0);
    await restored.setPinned(track, false);
    expect(await restored.read(track.id)).toBeNull();
  });
  it("retains pinned lyrics and artwork across streaming cache clear and removes them on unpin", async () => {
    const stores = new Map<string, Map<string, Response>>();
    const getStore = (name: string) => {
      let store = stores.get(name);
      if (!store) {
        store = new Map();
        stores.set(name, store);
      }
      return store;
    };
    const storage = {
      match: async (key: string, opts?: { readonly cacheName?: string }) => {
        if (opts?.cacheName) return getStore(opts.cacheName).get(key)?.clone();
        for (const store of stores.values()) {
          const hit = store.get(key);
          if (hit) return hit.clone();
        }
        return undefined;
      },
      open: async (name: string) => {
        const store = getStore(name);
        return {
          keys: async () =>
            [...store.keys()].map((path) => ({ url: new URL(path, "https://grace.test").href })),
          match: async (key: string) => store.get(key)?.clone(),
          put: async (key: string, value: Response) => store.set(key, value),
          delete: async (key: string) => store.delete(key),
        };
      },
    };
    vi.stubGlobal("caches", storage);
    const lyrics: LyricsDocument = {
      trackId: track.id,
      format: "lrc",
      lines: [{ voice: "lead", startMs: 0, endMs: 1000, text: "hello", words: [] }],
    };
    const pinnedTrack: Track = { ...track, hasLyrics: true, coverHash: "cover123" };
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/lyrics")) return Response.json(lyrics);
      if (url.startsWith("/api/covers/"))
        return new Response(new Uint8Array([9, 8, 7]), {
          headers: { "content-type": "image/png" },
        });
      return new Response(new Uint8Array([1, 2, 3, 4]));
    });
    vi.stubGlobal("fetch", fetchMock);
    const cache = new OpfsAudioCache(4);
    await cache.setPinned(pinnedTrack, true);
    expect(fetchMock).toHaveBeenCalledWith("/api/covers/cover123?w=1024");
    await cache.clear();
    vi.stubGlobal("fetch", async () => {
      throw new Error("Offline");
    });
    const restored = new OpfsAudioCache();
    expect(await restored.listPins()).toEqual(new Set([pinnedTrack.id]));
    expect(await restored.readPinnedLyrics(pinnedTrack.id)).toEqual(lyrics);
    const cachedCover = await storage.match("/api/covers/cover123?w=1024", {
      cacheName: "grace-pins-meta-v1",
    });
    expect((await cachedCover?.blob())?.size).toBe(3);
    await restored.setPinned(pinnedTrack, false);
    expect(await restored.readPinnedLyrics(pinnedTrack.id)).toBeNull();
    expect(
      await storage.match("/api/covers/cover123?w=1024", { cacheName: "grace-pins-meta-v1" }),
    ).toBeUndefined();
  });
  it("does not save an incomplete download", async () => {
    const put = vi.fn();
    vi.stubGlobal("caches", { open: async () => ({ put }), match: async () => undefined });
    vi.stubGlobal("fetch", async () => new Response("abc"));
    await expect(new OpfsAudioCache().setPinned(track, true)).rejects.toThrow("Incomplete stream");
    expect(put).not.toHaveBeenCalled();
  });
});
describe("Transient cache", () => {
  it("serializes writes, evicts old entries and skips oversized files", async () => {
    const cache = new OpfsAudioCache(5);
    const two = tid("two");
    await Promise.all([
      cache.write(track.id, new ArrayBuffer(4)),
      cache.write(two, new ArrayBuffer(3)),
    ]);
    await cache.write(track.id, new ArrayBuffer(6));
    expect(cache.getCachedBytes()).toBe(3);
    expect(cache.getCachedTrackIds()).toEqual(new Set([two]));
    await cache.clear();
    expect(cache.getCachedBytes()).toBe(0);
  });
  it.each([
    { connection: { type: "cellular" } },
    { connection: { type: "wifi", saveData: true } },
    { connection: { effectiveType: "3g" } },
    { connection: { effectiveType: "2g" } },
    { connection: { effectiveType: "slow-2g" } },
    {
      connection: { effectiveType: "4g" },
      userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile",
    },
    {
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile",
    },
  ])("refuses speculative requests on %o", async (nav) => {
    vi.stubGlobal("navigator", nav);
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await new OpfsAudioCache().lookAhead(track, new AbortController().signal);
    expect(request).not.toHaveBeenCalled();
  });
  it.each([
    { connection: { type: "wifi" } },
    { connection: { type: "ethernet" } },
    {
      connection: { effectiveType: "4g", saveData: false },
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0",
    },
    {
      userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0",
    },
    {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Safari/605.1.15",
    },
  ])("allows bounded lookahead on desktop/ethernet/wifi profile %o", async (nav) => {
    vi.stubGlobal("navigator", nav);
    const request = vi.fn(
      async () => new Response(new ArrayBuffer(4), { headers: { "content-length": "4" } }),
    );
    vi.stubGlobal("fetch", request);
    await new OpfsAudioCache(16).lookAhead(track, new AbortController().signal);
    expect(request).toHaveBeenCalledOnce();
  });
  it("checks the Wi-Fi budget before fetching and reuses the cached file", async () => {
    vi.stubGlobal("navigator", { connection: { type: "wifi" } });
    const request = vi.fn(
      async () => new Response(new ArrayBuffer(4), { headers: { "content-length": "4" } }),
    );
    vi.stubGlobal("fetch", request);
    const cache = new OpfsAudioCache(4);
    const { signal } = new AbortController();
    await cache.lookAhead({ ...track, sizeBytes: 5 }, signal);
    expect(request).not.toHaveBeenCalled();
    await cache.lookAhead(track, signal);
    await cache.lookAhead(track, signal);
    expect(request).toHaveBeenCalledOnce();
  });
});

it("commits a complete catalog and resumes from the stored cursor", async () => {
  vi.stubGlobal("document", { hidden: false });
  let saved: Response | undefined;
  vi.stubGlobal("caches", {
    open: async () => ({
      put: async (_: string, value: Response) => {
        saved = value;
      },
      match: async () => saved,
    }),
  });
  const request = vi.fn(async (url: string) => {
    if (url === "/api/stats")
      return Response.json({
        syncCursor: 2,
        trackCount: 1,
        artistCount: 1,
        albumCount: 1,
        memoryCount: 0,
      });
    const first = url.includes("cursor=0");
    return Response.json({
      fromCursor: first ? 0 : 1,
      cursor: first ? 1 : 2,
      hasMore: first,
      upsertedTracks: first ? [track] : [],
      removedTrackIds: [],
    });
  });
  vi.stubGlobal("fetch", request);
  const publish = vi.fn();
  await new Catalog(publish).refresh();
  expect(publish).toHaveBeenCalledOnce();
  expect(publish.mock.calls[0]?.[0]).toEqual([track]);
  const next = new Catalog(publish);
  next.restore();
  await next.refresh();
  expect(request).toHaveBeenCalledTimes(4);
  expect(publish).toHaveBeenCalledWith([track], null);
});

it("cancels idle suspension on quick resume and wakes the context after a long pause", async () => {
  vi.useFakeTimers();
  const suspend = vi.fn();
  const resume = vi.fn(async () => undefined);
  class Context {
    state = "running";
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
      return { duration: 2 };
    }
    async suspend() {
      this.state = "suspended";
      suspend();
    }
    resume = resume;
  }
  vi.stubGlobal("AudioContext", Context);
  const cache = new OpfsAudioCache();
  await cache.write(track.id, new ArrayBuffer(4));
  const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
  await engine.loadAndPlay(track);
  engine.pause();
  engine.resume();
  vi.advanceTimersByTime(2000);
  expect(suspend).not.toHaveBeenCalled();
  engine.pause();
  vi.advanceTimersByTime(1500);
  expect(suspend).toHaveBeenCalledOnce();
  engine.seekTo(500);
  engine.resume();
  expect(resume).toHaveBeenCalledOnce();
  expect(engine.getPositionMs()).toBe(500);
});

describe("WebAudioEngine hardening", () => {
  it("handles unschedule() safely when scheduled.source.stop() throws", async () => {
    const disconnect = vi.fn();
    class Context {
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
          stop: vi.fn(() => {
            throw new Error("InvalidStateError");
          }),
          connect: vi.fn(),
          disconnect,
          addEventListener: vi.fn(),
        };
      }
      async decodeAudioData() {
        return { duration: 2, length: 4, numberOfChannels: 2 };
      }
      async suspend() {}
      async resume() {}
    }
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal("navigator", { connection: { type: "ethernet" } });
    const cache = new OpfsAudioCache();
    const second: Track = { ...track, id: tid("two") };
    await cache.write(track.id, new ArrayBuffer(4));
    await cache.write(second.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(track, second);
    for (let i = 0; i < 16; i += 1) await Promise.resolve();
    expect(() => engine.invalidateLookahead()).not.toThrow();
    expect(disconnect).toHaveBeenCalled();
  });

  it("recovers cleanly when waking from a throttled tab after scheduled track duration passed", async () => {
    const sources: Array<{
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      addEventListener: ReturnType<typeof vi.fn>;
    }> = [];
    let ctxCurrentTime = 0;
    class Context {
      state = "running";
      sampleRate = 48_000;
      get currentTime() {
        return ctxCurrentTime;
      }
      createGain() {
        return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
      }
      createBufferSource() {
        const src = {
          playbackRate: { value: 1 },
          start: vi.fn(),
          stop: vi.fn(),
          connect: vi.fn(),
          disconnect: vi.fn(),
          addEventListener: vi.fn(),
        };
        sources.push(src);
        return src;
      }
      async decodeAudioData() {
        return { duration: 2, length: 4, numberOfChannels: 2 };
      }
      async suspend() {}
      async resume() {}
    }
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal("navigator", { connection: { type: "wifi" } });
    const cache = new OpfsAudioCache();
    const second: Track = { ...track, id: tid("two") };
    await cache.write(track.id, new ArrayBuffer(4));
    await cache.write(second.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(track, second);
    await Promise.resolve();
    await Promise.resolve();
    ctxCurrentTime = 10;
    await engine.loadAndPlay(second);
    const activeSource = sources.at(-1)!;
    expect(activeSource.start).toHaveBeenCalledWith(0, 0);
    expect(activeSource.addEventListener).toHaveBeenCalledWith("ended", expect.any(Function), {
      once: true,
    });
  });

  it("uses HTMLAudioElement streaming fallback when decoded PCM exceeds 48 MiB", async () => {
    const decodeAudioData = vi.fn();
    class Context {
      state = "running";
      sampleRate = 48_000;
      currentTime = 0;
      createGain() {
        return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
      }
      async decodeAudioData() {
        decodeAudioData();
        return { duration: 2 };
      }
      async suspend() {}
      async resume() {}
    }
    const created: Array<{
      src: string;
      preload: string;
      volume: number;
      playbackRate: number;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
    }> = [];
    class MockAudio {
      src = "";
      preload = "";
      volume = 1;
      playbackRate = 1;
      currentTime = 0;
      duration = 300;
      readyState = 1;
      play = vi.fn(async () => undefined);
      pause = vi.fn();
      load = vi.fn();
      removeAttribute = vi.fn();
      addEventListener = vi.fn();
      removeEventListener = vi.fn();
      constructor() {
        created.push(this);
      }
    }
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal("Audio", MockAudio);
    const largeTrack: Track = { ...track, id: tid("large"), durationMs: 300_000 };
    const engine = new WebAudioEngine(new OpfsAudioCache(), vi.fn(), vi.fn());
    await engine.loadAndPlay(largeTrack);
    expect(decodeAudioData).not.toHaveBeenCalled();
    expect(created).toHaveLength(1);
    expect(created[0]?.src).toBe("/api/tracks/large/stream");
    expect(created[0]?.play).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    engine.pause();
    expect(created[0]?.pause).toHaveBeenCalledOnce();
  });

  it("skips local lookahead blob.arrayBuffer() when aborted in flight and keeps parity on success", async () => {
    const decodeAudioData = vi.fn(async () => ({ duration: 2, length: 4, numberOfChannels: 2 }));
    class Context {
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
      decodeAudioData = decodeAudioData;
      async suspend() {}
      async resume() {}
    }
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal("navigator", { maxTouchPoints: 0, connection: { type: "ethernet" } });

    const localNext: Track = { ...track, id: tid("local_next"), durationMs: 10_000 };
    const cancelledArrayBuffer = vi.fn(async () => new ArrayBuffer(8));
    const okArrayBuffer = vi.fn(async () => new ArrayBuffer(8));
    const resolvers: Array<(blob: Blob | null) => void> = [];
    const onSnapshot = vi.fn();

    const engine = new WebAudioEngine(
      new OpfsAudioCache(),
      onSnapshot,
      vi.fn(),
      undefined,
      undefined,
      {
        hasLocalAudio: () => true,
        readLocalAudio: () =>
          new Promise<Blob | null>((resolve) => {
            resolvers.push(resolve);
          }),
      },
    );
    const internals = engine as unknown as {
      nextTrack: Track | undefined;
      nextBuffer: { readonly trackId: TrackId } | null;
      lookahead: AbortController | null;
      prepareNext: () => void;
    };

    const flushMicrotasks = async () => {
      for (let i = 0; i < 16; i += 1) {
        await Promise.resolve();
      }
    };

    // Cancelled while local blob lookup is in flight.
    internals.nextTrack = localNext;
    internals.prepareNext();
    expect(internals.lookahead).not.toBeNull();
    engine.invalidateLookahead();
    expect(internals.lookahead).toBeNull();
    resolvers[0]!({ arrayBuffer: cancelledArrayBuffer } as unknown as Blob);
    await flushMicrotasks();

    expect(cancelledArrayBuffer).not.toHaveBeenCalled();
    expect(decodeAudioData).not.toHaveBeenCalled();
    expect(internals.nextBuffer).toBeNull();
    expect(internals.lookahead).toBeNull();
    expect(onSnapshot).not.toHaveBeenCalled();

    // Successful lookahead reads arrayBuffer, decodes, stores nextBuffer, clears lookahead, and emits.
    internals.nextTrack = localNext;
    internals.prepareNext();
    expect(internals.lookahead).not.toBeNull();
    resolvers[1]!({ arrayBuffer: okArrayBuffer } as unknown as Blob);
    await flushMicrotasks();

    expect(okArrayBuffer).toHaveBeenCalledOnce();
    expect(decodeAudioData).toHaveBeenCalledOnce();
    expect(internals.nextBuffer?.trackId).toBe(localNext.id);
    expect(internals.lookahead).toBeNull();
    expect(onSnapshot).toHaveBeenCalledOnce();
  });
});

describe("WebAudioEngine streaming TTFA", () => {
  const createStreamAudioClass = () => {
    const instances: Array<{
      src: string;
      preload: string;
      volume: number;
      playbackRate: number;
      currentTime: number;
      duration: number;
      readyState: number;
      listeners: Map<string, Set<() => void>>;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      dispatch: (event: string) => void;
    }> = [];
    class MockAudio {
      src = "";
      preload = "";
      volume = 1;
      playbackRate = 1;
      currentTime = 0;
      duration = 300;
      readyState = 1;
      listeners = new Map<string, Set<() => void>>();
      play = vi.fn(async () => undefined);
      pause = vi.fn();
      load = vi.fn();
      removeAttribute = vi.fn();
      addEventListener = vi.fn((event: string, cb: () => void) => {
        let set = this.listeners.get(event);
        if (!set) {
          set = new Set();
          this.listeners.set(event, set);
        }
        set.add(cb);
      });
      removeEventListener = vi.fn((event: string, cb: () => void) => {
        this.listeners.get(event)?.delete(cb);
      });
      dispatch(event: string) {
        for (const cb of Array.from(this.listeners.get(event) ?? [])) cb();
      }
      constructor() {
        instances.push(this);
      }
    }
    return { MockAudio, instances };
  };

  const createDecodeContext = (decodeSpy: ReturnType<typeof vi.fn>) => {
    class Context {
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
      decodeAudioData = decodeSpy;
      async suspend() {}
      async resume() {}
    }
    return Context;
  };

  it("streams uncached same-origin tracks via audio element without fetching or decoding", async () => {
    const decodeSpy = vi.fn(async () => ({ duration: 150, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    const fetchMock = vi.fn(async () => new Response(new ArrayBuffer(4)));
    vi.stubGlobal("fetch", fetchMock);

    const coldTrack: Track = {
      ...track,
      id: tid("cold-flac"),
      codec: "flac",
      durationMs: 150_000,
      sizeBytes: 23_000_000,
      replayGainTrackDb: -6.1,
    };
    const cache = new OpfsAudioCache();
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(coldTrack, undefined, 30_000);
    expect(decodeSpy).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(instances).toHaveLength(1);
    expect(instances[0]?.src).toBe("/api/tracks/cold-flac/stream");
    expect(instances[0]?.preload).toBe("auto");
    expect(instances[0]?.play).toHaveBeenCalledOnce();
    expect(instances[0]?.volume).toBeLessThan(0.85);
    expect(instances[0]?.volume).toBeGreaterThan(0);
    instances[0]?.dispatch("loadedmetadata");
    expect(instances[0]?.currentTime).toBe(30);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().isLoading).toBe(false);
  });

  it("starts cached tracks through the media element without decoding and revokes their object URL", async () => {
    const decodeSpy = vi.fn(async () => ({ duration: 150, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    const createObjectURL = vi.fn(() => "blob:grace-cached");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const cache = new OpfsAudioCache();
    const cachedTrack: Track = {
      ...track,
      id: tid("warm-flac"),
      durationMs: 150_000,
      sizeBytes: 23_000_000,
    };
    await cache.write(cachedTrack.id, new ArrayBuffer(4));
    expect(await cache.hasCachedTrack(cachedTrack.id)).toBe(true);
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(cachedTrack);
    expect(decodeSpy).not.toHaveBeenCalled();
    expect(instances).toHaveLength(1);
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(instances[0]?.src).toBe("blob:grace-cached");
    expect(instances[0]?.preload).toBe("auto");
    expect(instances[0]?.play).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    engine.reset();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:grace-cached");
  });

  it("starts local library tracks through the media element and revokes their object URL", async () => {
    const decodeSpy = vi.fn(async () => ({ duration: 150, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    const createObjectURL = vi.fn(() => "blob:grace-local");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const localBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/flac" });
    const readLocalAudio = vi.fn(async () => localBlob);
    const localTrack: Track = {
      ...track,
      id: tid("local-cold"),
      durationMs: 150_000,
      sampleRateHz: 44_100,
    };
    const engine = new WebAudioEngine(
      new OpfsAudioCache(),
      vi.fn(),
      vi.fn(),
      undefined,
      undefined,
      {
        hasLocalAudio: () => true,
        readLocalAudio,
      },
    );
    await engine.loadAndPlay(localTrack);
    expect(readLocalAudio).toHaveBeenCalledOnce();
    expect(decodeSpy).not.toHaveBeenCalled();
    expect(instances).toHaveLength(1);
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(instances[0]?.src).toBe("blob:grace-local");
    expect(instances[0]?.preload).toBe("auto");
    expect(engine.getSnapshot().isPlaying).toBe(true);
    engine.reset();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:grace-local");
  });

  it("keeps armed lookahead on the WebAudio path and hands off from media without a second decode", async () => {
    vi.useFakeTimers();
    const sourceStarts: Array<ReturnType<typeof vi.fn>> = [];
    const resume = vi.fn(async () => {
      contextState = "running";
    });
    const suspend = vi.fn(async () => {
      contextState = "suspended";
    });
    let contextState = "suspended";
    class Context {
      get state() {
        return contextState;
      }
      sampleRate = 48_000;
      currentTime = 0;
      createGain() {
        return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
      }
      createBufferSource() {
        const start = vi.fn();
        sourceStarts.push(start);
        return {
          playbackRate: { value: 1, setValueAtTime: vi.fn() },
          start,
          stop: vi.fn(),
          connect: vi.fn(),
          disconnect: vi.fn(),
          addEventListener: vi.fn(),
        };
      }
      decodeAudioData = vi.fn(async () => ({
        duration: 2,
        length: 4,
        numberOfChannels: 2,
        sampleRate: 48_000,
      }));
      resume = resume;
      suspend = suspend;
    }
    const audios: Array<{
      src: string;
      duration: number;
      listeners: Map<string, Set<() => void>>;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      dispatch: (event: string) => void;
    }> = [];
    class MockAudio {
      src = "";
      preload = "";
      volume = 1;
      playbackRate = 1;
      currentTime = 0;
      duration = 2;
      readyState = 1;
      listeners = new Map<string, Set<() => void>>();
      play = vi.fn(async () => undefined);
      pause = vi.fn();
      load = vi.fn();
      removeAttribute = vi.fn();
      addEventListener(event: string, cb: () => void) {
        let set = this.listeners.get(event);
        if (!set) {
          set = new Set();
          this.listeners.set(event, set);
        }
        set.add(cb);
      }
      removeEventListener(event: string, cb: () => void) {
        this.listeners.get(event)?.delete(cb);
      }
      dispatch(event: string) {
        for (const cb of Array.from(this.listeners.get(event) ?? [])) cb();
      }
      constructor() {
        audios.push(this);
      }
    }
    const createObjectURL = vi.fn(() => "blob:grace-armed-a");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("navigator", { connection: { type: "wifi" }, maxTouchPoints: 0 });
    vi.stubGlobal("location", { hostname: "127.0.0.1", href: "http://127.0.0.1/" });

    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("armed-a"), durationMs: 2_000, sizeBytes: 4 };
    const next: Track = { ...track, id: tid("armed-b"), durationMs: 2_000, sizeBytes: 4 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      currentBuffer: unknown;
      activeMedia: unknown;
      decodeTrackAudio: (...args: Array<unknown>) => Promise<unknown>;
    };
    const decodeSpy = vi.spyOn(internals, "decodeTrackAudio");

    await engine.loadAndPlay(current, next);
    for (let i = 0; i < 24; i += 1) await Promise.resolve();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
    expect(decodeSpy).toHaveBeenCalledOnce();
    expect(internals.currentBuffer).toBeNull();

    audios[0]!.dispatch("ended");
    for (let i = 0; i < 32; i += 1) await Promise.resolve();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(internals.currentBuffer).not.toBeNull();
    expect(internals.activeMedia).toBeNull();
    expect(decodeSpy).toHaveBeenCalledOnce();
    expect(audios).toHaveLength(1);
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:grace-armed-a");
    expect(resume).toHaveBeenCalled();
    expect(sourceStarts.at(-1)).toHaveBeenCalledWith(0, 0);
  });

  it("cancels a stale uncached stream start when the track changes mid-check", async () => {
    const decodeSpy = vi.fn(async () => ({ duration: 150, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new ArrayBuffer(4))),
    );
    const cache = new OpfsAudioCache();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const original = cache.hasCachedTrack.bind(cache);
    vi.spyOn(cache, "hasCachedTrack").mockImplementationOnce(async (id, url) => {
      await firstGate;
      return original(id, url);
    });
    const first: Track = { ...track, id: tid("skip-first"), durationMs: 150_000 };
    const second: Track = { ...track, id: tid("skip-second"), durationMs: 150_000 };
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const firstLoad = engine.loadAndPlay(first);
    await Promise.resolve();
    const secondLoad = engine.loadAndPlay(second);
    releaseFirst();
    await Promise.all([firstLoad, secondLoad]);
    expect(instances).toHaveLength(1);
    expect(instances[0]?.src).toBe("/api/tracks/skip-second/stream");
    expect(engine.getLoadedTrackId()).toBe(second.id);
    expect(engine.getSnapshot().isPlaying).toBe(true);
  });

  it("supports pause, resume, seek, and stream error reporting on uncached streams", async () => {
    const decodeSpy = vi.fn(async () => ({ duration: 150, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    const engine = new WebAudioEngine(new OpfsAudioCache(), vi.fn(), vi.fn());
    const coldTrack: Track = { ...track, id: tid("controls"), durationMs: 150_000 };
    await engine.loadAndPlay(coldTrack);
    const audio = instances[0]!;
    engine.seekTo(45_000);
    expect(audio.currentTime).toBe(45);
    engine.pause();
    expect(audio.pause).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(false);
    audio.play.mockClear();
    engine.resume();
    expect(audio.play).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    audio.dispatch("error");
    expect(engine.getSnapshot().isPlaying).toBe(false);
    expect(engine.getSnapshot().isLoading).toBe(false);
    expect(engine.getSnapshot().errorMessage).toBe("Could not play audio stream.");
    expect(audio.pause).toHaveBeenCalled();
  });

  it("uses authenticated fetchStream for remote tracks over the PCM budget", async () => {
    const decodeSpy = vi.fn(async () => ({ duration: 300, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:grace-remote"),
      revokeObjectURL: vi.fn(),
    });
    const fetchStream = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4])));
    const remoteTrack: Track = {
      ...track,
      id: tid("remote-large"),
      durationMs: 300_000,
      sizeBytes: 50_000_000,
    };
    const engine = new WebAudioEngine(
      new OpfsAudioCache(),
      vi.fn(),
      vi.fn(),
      (t) => `https://remote.example/api/tracks/${t.id}/stream`,
      undefined,
      { fetchStream },
    );
    await engine.loadAndPlay(remoteTrack);
    expect(fetchStream).toHaveBeenCalledOnce();
    expect(instances).toHaveLength(1);
    expect(instances[0]?.src).toBe("blob:grace-remote");
    expect(decodeSpy).not.toHaveBeenCalled();
    expect(engine.getSnapshot().isPlaying).toBe(true);
  });

  it("streams remote uncached tracks with a ticketed URL without fetching or decoding the body", async () => {
    const decodeSpy = vi.fn(async () => ({ duration: 120, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    vi.stubGlobal("location", { href: "https://grace.test/", origin: "https://grace.test" });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    const fetchMock = vi.fn(async () => new Response(new ArrayBuffer(4)));
    vi.stubGlobal("fetch", fetchMock);
    const fetchStream = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4])));
    const issueStreamTicket = vi.fn(async () => ({
      ticket: "st_ticket_123",
      expiresAtMs: 4_102_444_800_000,
    }));
    const cache = new OpfsAudioCache();
    const fetchAndCacheSpy = vi.spyOn(cache, "fetchAndCache");
    const remoteTrack: Track = {
      ...track,
      id: tid("remote-cold"),
      durationMs: 120_000,
      sizeBytes: 4_000_000,
    };
    const streamUrl = `https://remote.example/api/tracks/${remoteTrack.id}/stream`;
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn(), () => streamUrl, undefined, {
      fetchStream,
      issueStreamTicket,
    });
    await engine.loadAndPlay(remoteTrack);
    expect(issueStreamTicket).toHaveBeenCalledOnce();
    expect(issueStreamTicket).toHaveBeenCalledWith(remoteTrack, streamUrl);
    expect(fetchStream).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fetchAndCacheSpy).not.toHaveBeenCalled();
    expect(decodeSpy).not.toHaveBeenCalled();
    expect(instances).toHaveLength(1);
    expect(instances[0]?.src).toBe(`${streamUrl}?ticket=st_ticket_123`);
    expect(instances[0]?.play).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(true);
  });

  it("falls back to blob fetch when remote stream ticket issuance fails", async () => {
    const decodeSpy = vi.fn(async () => ({ duration: 120, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    vi.stubGlobal("location", { href: "https://grace.test/", origin: "https://grace.test" });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:grace-remote-fallback"),
      revokeObjectURL: vi.fn(),
    });
    const fetchStream = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4])));
    const issueStreamTicket = vi.fn(async () => {
      throw new Error("ticket endpoint unavailable");
    });
    const cache = new OpfsAudioCache();
    const fetchAndCacheSpy = vi.spyOn(cache, "fetchAndCache");
    const remoteTrack: Track = {
      ...track,
      id: tid("remote-ticket-fail"),
      durationMs: 120_000,
      sizeBytes: 4_000_000,
    };
    const streamUrl = `https://remote.example/api/tracks/${remoteTrack.id}/stream`;
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn(), () => streamUrl, undefined, {
      fetchStream,
      issueStreamTicket,
    });
    await engine.loadAndPlay(remoteTrack);
    expect(issueStreamTicket).toHaveBeenCalledOnce();
    expect(fetchStream).toHaveBeenCalledOnce();
    expect(fetchAndCacheSpy).not.toHaveBeenCalled();
    expect(decodeSpy).not.toHaveBeenCalled();
    expect(instances).toHaveLength(1);
    expect(instances[0]?.src).toBe("blob:grace-remote-fallback");
    expect(instances[0]?.play).toHaveBeenCalledOnce();
  });

  it("keeps relative same-origin streams local even when a remote environment is linked", async () => {
    const decodeSpy = vi.fn(async () => ({ duration: 120, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    const fetchMock = vi.fn(async () => new Response(new ArrayBuffer(4)));
    vi.stubGlobal("fetch", fetchMock);
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => localMap.get(key) ?? null,
      setItem: (key: string, value: string) => {
        localMap.set(key, value);
      },
      removeItem: (key: string) => {
        localMap.delete(key);
      },
    });
    writeLinkedEnvironments(browserStorageHost, [
      {
        id: "env_remote" as EnvironmentId,
        name: "Remote",
        serverUrl: "https://remote.example",
        authKind: "bearer",
        addedAtMs: 1,
      },
    ]);
    try {
      const fetchStream = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4])));
      const issueStreamTicket = vi.fn(async () => ({
        ticket: "should-not-be-used",
        expiresAtMs: 4_102_444_800_000,
      }));
      const coldTrack: Track = {
        ...track,
        id: tid("relative-cold"),
        durationMs: 120_000,
        sizeBytes: 4_000_000,
      };
      const streamUrl = `/api/tracks/${coldTrack.id}/stream`;
      const engine = new WebAudioEngine(
        new OpfsAudioCache(),
        vi.fn(),
        vi.fn(),
        () => streamUrl,
        undefined,
        { fetchStream, issueStreamTicket },
      );
      await engine.loadAndPlay(coldTrack);
      expect(issueStreamTicket).not.toHaveBeenCalled();
      expect(fetchStream).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(instances).toHaveLength(1);
      expect(instances[0]?.src).toBe(streamUrl);
    } finally {
      disconnectRemote();
    }
  });

  it("preloads remote uncached next tracks with a ticketed media URL", async () => {
    vi.stubGlobal("navigator", { connection: { type: "wifi" }, maxTouchPoints: 0 });
    vi.stubGlobal("location", { href: "https://grace.test/", origin: "https://grace.test" });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    const issueStreamTicket = vi.fn(async () => ({
      ticket: "st_preload",
      expiresAtMs: 4_102_444_800_000,
    }));
    const nextTrack: Track = {
      ...track,
      id: tid("remote-next"),
      durationMs: 120_000,
      sizeBytes: 4_000_000,
    };
    const streamUrl = `https://remote.example/api/tracks/${nextTrack.id}/stream`;
    const engine = new WebAudioEngine(
      new OpfsAudioCache(),
      vi.fn(),
      vi.fn(),
      () => streamUrl,
      undefined,
      { issueStreamTicket },
    );
    const internals = engine as unknown as {
      preloadNextMedia: (track: Track, signal: AbortSignal) => Promise<void>;
      nextMedia: { readonly trackId: TrackId } | null;
    };
    await internals.preloadNextMedia(nextTrack, new AbortController().signal);
    expect(issueStreamTicket).toHaveBeenCalledOnce();
    expect(instances).toHaveLength(1);
    expect(instances[0]?.src).toBe(`${streamUrl}?ticket=st_preload`);
    expect(instances[0]?.preload).toBe("metadata");
    expect(internals.nextMedia?.trackId).toBe(nextTrack.id);

    instances.length = 0;
    const failingEngine = new WebAudioEngine(
      new OpfsAudioCache(),
      vi.fn(),
      vi.fn(),
      () => streamUrl,
      undefined,
      { issueStreamTicket: vi.fn(async () => null) },
    );
    const failingInternals = failingEngine as unknown as {
      preloadNextMedia: (track: Track, signal: AbortSignal) => Promise<void>;
      nextMedia: { readonly trackId: TrackId } | null;
    };
    await failingInternals.preloadNextMedia(nextTrack, new AbortController().signal);
    expect(instances).toHaveLength(0);
    expect(failingInternals.nextMedia).toBeNull();
  });

  it("starts remote playback from the first stream chunk before the body completes", async () => {
    const decodeSpy = vi.fn(async () => ({ duration: 120, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    vi.stubGlobal("location", { href: "https://grace.test/", origin: "https://grace.test" });
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    let resolveDrained!: () => void;
    const drained = new Promise<void>((resolve) => {
      resolveDrained = resolve;
    });
    let bodyClosed = false;
    const fetchMock = vi.fn(async (_input: string) => {
      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new Uint8Array(64 * 1024));
            return;
          }
          await bodyGate;
          bodyClosed = true;
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "audio/flac" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const instances: Array<{
      src: string;
      preload: string;
      volume: number;
      playbackRate: number;
      currentTime: number;
      duration: number;
      readyState: number;
    }> = [];
    class StreamingMockAudio {
      src = "";
      preload = "";
      volume = 1;
      playbackRate = 1;
      currentTime = 0;
      duration = 120;
      readyState = 1;
      listeners = new Map<string, Set<() => void>>();
      pause = vi.fn();
      load = vi.fn();
      removeAttribute = vi.fn();
      addEventListener(event: string, cb: () => void) {
        let set = this.listeners.get(event);
        if (!set) {
          set = new Set();
          this.listeners.set(event, set);
        }
        set.add(cb);
      }
      removeEventListener(event: string, cb: () => void) {
        this.listeners.get(event)?.delete(cb);
      }
      async play() {
        const res = await fetchMock(this.src);
        const reader = res.body!.getReader();
        const first = await reader.read();
        if (first.done) throw new Error("empty stream");
        void (async () => {
          try {
            while (!(await reader.read()).done) {
              // Drain the rest of the response in the background.
            }
          } finally {
            resolveDrained();
          }
        })();
      }
      constructor() {
        instances.push(this);
      }
    }
    vi.stubGlobal("Audio", StreamingMockAudio);
    const issueStreamTicket = vi.fn(async () => ({
      ticket: "st_stream",
      expiresAtMs: 4_102_444_800_000,
    }));
    const remoteTrack: Track = {
      ...track,
      id: tid("remote-first-byte"),
      durationMs: 120_000,
      sizeBytes: 4_000_000,
    };
    const streamUrl = `https://remote.example/api/tracks/${remoteTrack.id}/stream`;
    const engine = new WebAudioEngine(
      new OpfsAudioCache(),
      vi.fn(),
      vi.fn(),
      () => streamUrl,
      undefined,
      { issueStreamTicket },
    );
    await engine.loadAndPlay(remoteTrack);
    expect(instances[0]?.src).toBe(`${streamUrl}?ticket=st_stream`);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(bodyClosed).toBe(false);
    releaseBody();
    await drained;
    expect(bodyClosed).toBe(true);
  });

  it("refreshes an expired remote stream ticket once after a media error and resumes at position", async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 16; i += 1) await Promise.resolve();
    };
    const decodeSpy = vi.fn(async () => ({ duration: 120, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    vi.stubGlobal("location", { href: "https://grace.test/", origin: "https://grace.test" });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    const issueStreamTicket = vi
      .fn()
      .mockResolvedValueOnce({ ticket: "st_expired", expiresAtMs: 0 })
      .mockResolvedValueOnce({ ticket: "st_fresh", expiresAtMs: 4_102_444_800_000 });
    const remoteTrack: Track = {
      ...track,
      id: tid("remote-ticket-refresh"),
      durationMs: 120_000,
      sizeBytes: 4_000_000,
    };
    const streamUrl = `https://remote.example/api/tracks/${remoteTrack.id}/stream`;
    const engine = new WebAudioEngine(
      new OpfsAudioCache(),
      vi.fn(),
      vi.fn(),
      () => streamUrl,
      undefined,
      { issueStreamTicket },
    );
    await engine.loadAndPlay(remoteTrack);
    const audio = instances[0]!;
    expect(audio.src).toBe(`${streamUrl}?ticket=st_expired`);
    expect(audio.play).toHaveBeenCalledTimes(1);
    audio.currentTime = 42;

    audio.dispatch("error");
    await flushMicrotasks();

    expect(issueStreamTicket).toHaveBeenCalledTimes(2);
    expect(issueStreamTicket).toHaveBeenNthCalledWith(2, remoteTrack, streamUrl);
    expect(instances).toHaveLength(1);
    expect(audio.src).toBe(`${streamUrl}?ticket=st_fresh`);
    expect(audio.currentTime).toBe(42);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().isLoading).toBe(false);
    expect(engine.getSnapshot().errorMessage).toBeNull();
  });

  it("surfaces an error after one bounded ticket refresh when the refreshed stream fails again", async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 16; i += 1) await Promise.resolve();
    };
    const decodeSpy = vi.fn(async () => ({ duration: 120, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    vi.stubGlobal("location", { href: "https://grace.test/", origin: "https://grace.test" });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    const issueStreamTicket = vi
      .fn()
      .mockResolvedValueOnce({ ticket: "st_expired", expiresAtMs: 0 })
      .mockResolvedValueOnce({ ticket: "st_still_expired", expiresAtMs: 0 })
      .mockResolvedValue({ ticket: "st_should_not_be_issued", expiresAtMs: 0 });
    const remoteTrack: Track = {
      ...track,
      id: tid("remote-ticket-refresh-fail"),
      durationMs: 120_000,
      sizeBytes: 4_000_000,
    };
    const streamUrl = `https://remote.example/api/tracks/${remoteTrack.id}/stream`;
    const engine = new WebAudioEngine(
      new OpfsAudioCache(),
      vi.fn(),
      vi.fn(),
      () => streamUrl,
      undefined,
      { issueStreamTicket },
    );
    await engine.loadAndPlay(remoteTrack);
    const audio = instances[0]!;
    audio.currentTime = 10;
    audio.dispatch("error");
    await flushMicrotasks();
    expect(issueStreamTicket).toHaveBeenCalledTimes(2);
    expect(audio.src).toBe(`${streamUrl}?ticket=st_still_expired`);
    expect(engine.getSnapshot().isPlaying).toBe(true);

    audio.dispatch("error");
    await flushMicrotasks();
    expect(issueStreamTicket).toHaveBeenCalledTimes(2);
    expect(engine.getSnapshot().isPlaying).toBe(false);
    expect(engine.getSnapshot().isLoading).toBe(false);
    expect(engine.getSnapshot().errorMessage).toBe("Could not play audio stream.");
    expect(audio.pause).toHaveBeenCalled();
    expect(engine.getLoadedTrackId()).toBeNull();
  });

  it("surfaces an error when refreshing an expired ticket fails during playback", async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 16; i += 1) await Promise.resolve();
    };
    const decodeSpy = vi.fn(async () => ({ duration: 120, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    vi.stubGlobal("location", { href: "https://grace.test/", origin: "https://grace.test" });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    const issueStreamTicket = vi
      .fn()
      .mockResolvedValueOnce({ ticket: "st_expired", expiresAtMs: 0 })
      .mockResolvedValueOnce(null);
    const remoteTrack: Track = {
      ...track,
      id: tid("remote-ticket-refresh-null"),
      durationMs: 120_000,
      sizeBytes: 4_000_000,
    };
    const streamUrl = `https://remote.example/api/tracks/${remoteTrack.id}/stream`;
    const engine = new WebAudioEngine(
      new OpfsAudioCache(),
      vi.fn(),
      vi.fn(),
      () => streamUrl,
      undefined,
      { issueStreamTicket },
    );
    await engine.loadAndPlay(remoteTrack);
    const audio = instances[0]!;
    audio.dispatch("error");
    await flushMicrotasks();
    expect(issueStreamTicket).toHaveBeenCalledTimes(2);
    expect(engine.getSnapshot().isPlaying).toBe(false);
    expect(engine.getSnapshot().errorMessage).toBe("Could not play audio stream.");
  });

  it("refreshes an expired stream ticket before a late seek and keeps normal seeks untouched", async () => {
    const flushMicrotasks = async () => {
      for (let i = 0; i < 16; i += 1) await Promise.resolve();
    };
    const decodeSpy = vi.fn(async () => ({ duration: 120, length: 4, numberOfChannels: 2 }));
    vi.stubGlobal("AudioContext", createDecodeContext(decodeSpy));
    vi.stubGlobal("navigator", { maxTouchPoints: 0 });
    vi.stubGlobal("location", { href: "https://grace.test/", origin: "https://grace.test" });
    const { MockAudio, instances } = createStreamAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    const issueStreamTicket = vi
      .fn()
      .mockResolvedValueOnce({ ticket: "st_expired", expiresAtMs: 0 })
      .mockResolvedValueOnce({ ticket: "st_fresh", expiresAtMs: 4_102_444_800_000 });
    const remoteTrack: Track = {
      ...track,
      id: tid("remote-ticket-late-seek"),
      durationMs: 120_000,
      sizeBytes: 4_000_000,
    };
    const streamUrl = `https://remote.example/api/tracks/${remoteTrack.id}/stream`;
    const engine = new WebAudioEngine(
      new OpfsAudioCache(),
      vi.fn(),
      vi.fn(),
      () => streamUrl,
      undefined,
      { issueStreamTicket },
    );
    await engine.loadAndPlay(remoteTrack);
    const audio = instances[0]!;
    expect(audio.src).toBe(`${streamUrl}?ticket=st_expired`);
    audio.currentTime = 30;

    engine.seekTo(90_000);
    await flushMicrotasks();

    expect(issueStreamTicket).toHaveBeenCalledTimes(2);
    expect(audio.src).toBe(`${streamUrl}?ticket=st_fresh`);
    expect(audio.currentTime).toBe(90);
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().errorMessage).toBeNull();

    engine.seekTo(45_000);
    await flushMicrotasks();
    expect(issueStreamTicket).toHaveBeenCalledTimes(2);
    expect(audio.src).toBe(`${streamUrl}?ticket=st_fresh`);
    expect(audio.currentTime).toBe(45);
  });

  it("binds local fetchers returned by getFetchForEnv so detached calls work", async () => {
    const request = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", request);
    const fetchFn = getFetchForEnv();
    expect(fetchFn).not.toBe(request);
    const target = { fetchFn };
    const res = await target.fetchFn("https://grace.test/api/health");
    expect(res.ok).toBe(true);
    expect(request).toHaveBeenCalledWith("https://grace.test/api/health");
  });
});

describe("WebAudioEngine adaptive public lookahead", () => {
  const createAudioClass = (duration: number) => {
    const instances: Array<{
      src: string;
      preload: string;
      duration: number;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
    }> = [];
    class MockAudio {
      src = "";
      preload = "";
      volume = 1;
      playbackRate = 1;
      currentTime = 0;
      duration = duration;
      readyState = 1;
      play = vi.fn(async () => undefined);
      pause = vi.fn();
      load = vi.fn();
      removeAttribute = vi.fn();
      addEventListener = vi.fn();
      removeEventListener = vi.fn();
      constructor() {
        instances.push(this);
      }
    }
    return { MockAudio, instances };
  };

  const createContextClass = (decodeSpy: ReturnType<typeof vi.fn>) => {
    class Context {
      state = "running";
      sampleRate = 48_000;
      currentTime = 0;
      createGain() {
        return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
      }
      createBufferSource() {
        return {
          playbackRate: { value: 1, setValueAtTime: vi.fn() },
          start: vi.fn(),
          stop: vi.fn(),
          connect: vi.fn(),
          disconnect: vi.fn(),
          addEventListener: vi.fn(),
        };
      }
      decodeAudioData = decodeSpy;
      async suspend() {}
      async resume() {}
    }
    return Context;
  };

  const flushMicrotasks = async (rounds = 24) => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };

  it("starts public Wi-Fi same-origin lookahead immediately when downlink is unknown", async () => {
    vi.useFakeTimers();
    const decodeSpy = vi.fn(async () => ({
      duration: 10,
      length: 4,
      numberOfChannels: 2,
    }));
    vi.stubGlobal("AudioContext", createContextClass(decodeSpy));
    const { MockAudio, instances } = createAudioClass(60);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:public-now"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("navigator", { connection: { type: "wifi" }, maxTouchPoints: 0 });
    vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
    const fetchMock = vi.fn(
      async () =>
        new Response(new ArrayBuffer(4), {
          headers: { "content-length": "4" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("pub-now-a"), durationMs: 60_000, sizeBytes: 4 };
    const next: Track = { ...track, id: tid("pub-now-b"), durationMs: 10_000, sizeBytes: 4 };
    await cache.write(current.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tracks/pub-now-b/stream",
      expect.objectContaining({ signal: expect.any(Object) }),
    );
    expect(decodeSpy).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
    expect(instances).toHaveLength(1);
  });

  it("adapts public Wi-Fi same-origin lookahead lead from sizeBytes and downlink", async () => {
    vi.useFakeTimers();
    const decodeSpy = vi.fn(async () => ({
      duration: 10,
      length: 4,
      numberOfChannels: 2,
    }));
    vi.stubGlobal("AudioContext", createContextClass(decodeSpy));
    const { MockAudio } = createAudioClass(60);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:public-adaptive"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("navigator", {
      connection: { type: "wifi", downlink: 0.1 },
      maxTouchPoints: 0,
    });
    vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
    const next: Track = {
      ...track,
      id: tid("pub-adaptive-b"),
      durationMs: 10_000,
      sizeBytes: 100_000,
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array(next.sizeBytes), {
          headers: { "content-length": String(next.sizeBytes) },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("pub-adaptive-a"),
      durationMs: 60_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    // 100 kB at 0.1 Mbps with 25% utilization plus 6 s safety needs a 38 s lead.
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(21_999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
  });

  it("keeps the 30s commit window for ticketed remote lookahead", async () => {
    vi.useFakeTimers();
    const decodeSpy = vi.fn(async () => ({
      duration: 150,
      length: 4,
      numberOfChannels: 2,
    }));
    vi.stubGlobal("AudioContext", createContextClass(decodeSpy));
    const { MockAudio } = createAudioClass(150);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:ticketed"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("navigator", {
      connection: { type: "wifi", downlink: 10 },
      maxTouchPoints: 0,
    });
    vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
    const issueStreamTicket = vi.fn(async () => ({
      ticket: "st_lookahead",
      expiresAtMs: 4_102_444_800_000,
    }));
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("ticket-lookahead-a"),
      durationMs: 150_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("ticket-lookahead-b"),
      durationMs: 150_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    const streamUrl = `https://remote.example/api/tracks/${next.id}/stream`;
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn(), () => streamUrl, undefined, {
      issueStreamTicket,
    });
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(issueStreamTicket).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(119_999);
    await flushMicrotasks();
    expect(issueStreamTicket).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(issueStreamTicket).toHaveBeenCalledOnce();
    expect(issueStreamTicket).toHaveBeenCalledWith(next, streamUrl);
  });

  it("cancels immediate public lookahead on pause without arming or decoding", async () => {
    vi.useFakeTimers();
    const decodeSpy = vi.fn(async () => ({
      duration: 10,
      length: 4,
      numberOfChannels: 2,
    }));
    vi.stubGlobal("AudioContext", createContextClass(decodeSpy));
    const { MockAudio } = createAudioClass(60);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:public-cancel"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("navigator", { connection: { type: "wifi" }, maxTouchPoints: 0 });
    vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("pub-cancel-a"), durationMs: 60_000, sizeBytes: 4 };
    const next: Track = { ...track, id: tid("pub-cancel-b"), durationMs: 10_000, sizeBytes: 4 };
    await cache.write(current.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(capturedSignal?.aborted).toBe(false);
    engine.pause();
    expect(capturedSignal?.aborted).toBe(true);
    resolveFetch(
      new Response(new ArrayBuffer(4), {
        headers: { "content-length": "4" },
      }),
    );
    await flushMicrotasks();
    expect(decodeSpy).not.toHaveBeenCalled();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBeNull();
  });

  it.each([0, Number.NaN])(
    "starts public Wi-Fi same-origin lookahead immediately when sizeBytes is %o",
    async (sizeBytes) => {
      vi.useFakeTimers();
      const decodeSpy = vi.fn(async () => ({
        duration: 10,
        length: 4,
        numberOfChannels: 2,
      }));
      vi.stubGlobal("AudioContext", createContextClass(decodeSpy));
      const { MockAudio } = createAudioClass(60);
      vi.stubGlobal("Audio", MockAudio);
      vi.stubGlobal("URL", {
        createObjectURL: vi.fn(() => "blob:public-size"),
        revokeObjectURL: vi.fn(),
      });
      vi.stubGlobal("navigator", {
        connection: { type: "wifi", downlink: 10 },
        maxTouchPoints: 0,
      });
      vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
      const fetchMock = vi.fn(
        async () =>
          new Response(new ArrayBuffer(4), {
            headers: { "content-length": "4" },
          }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const cache = new OpfsAudioCache();
      const current: Track = {
        ...track,
        id: tid("pub-size-a"),
        durationMs: 60_000,
        sizeBytes: 4,
      };
      const next: Track = { ...track, id: tid("pub-size-b"), durationMs: 10_000, sizeBytes };
      await cache.write(current.id, new ArrayBuffer(4));
      const lookAheadSpy = vi.spyOn(cache, "lookAhead");
      const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
      await engine.loadAndPlay(current, next);
      await flushMicrotasks();
      expect(lookAheadSpy).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(decodeSpy).not.toHaveBeenCalled();
    },
  );

  it.each([0, Number.NaN])(
    "starts public Wi-Fi same-origin lookahead immediately when downlink is %o",
    async (downlink) => {
      vi.useFakeTimers();
      const decodeSpy = vi.fn(async () => ({
        duration: 10,
        length: 4,
        numberOfChannels: 2,
      }));
      vi.stubGlobal("AudioContext", createContextClass(decodeSpy));
      const { MockAudio } = createAudioClass(60);
      vi.stubGlobal("Audio", MockAudio);
      vi.stubGlobal("URL", {
        createObjectURL: vi.fn(() => "blob:public-downlink"),
        revokeObjectURL: vi.fn(),
      });
      vi.stubGlobal("navigator", {
        connection: { type: "wifi", downlink },
        maxTouchPoints: 0,
      });
      vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
      const fetchMock = vi.fn(
        async () =>
          new Response(new ArrayBuffer(4), {
            headers: { "content-length": "4" },
          }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const cache = new OpfsAudioCache();
      const current: Track = {
        ...track,
        id: tid("pub-downlink-a"),
        durationMs: 60_000,
        sizeBytes: 4,
      };
      const next: Track = {
        ...track,
        id: tid("pub-downlink-b"),
        durationMs: 10_000,
        sizeBytes: 4,
      };
      await cache.write(current.id, new ArrayBuffer(4));
      const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
      await engine.loadAndPlay(current, next);
      await flushMicrotasks();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
    },
  );

  it("hardens optimistic downlink against congestion with utilization and safety margins", async () => {
    vi.useFakeTimers();
    const decodeSpy = vi.fn(async () => ({
      duration: 10,
      length: 4,
      numberOfChannels: 2,
    }));
    vi.stubGlobal("AudioContext", createContextClass(decodeSpy));
    const { MockAudio } = createAudioClass(60);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:public-congestion"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("navigator", {
      connection: { type: "wifi", downlink: 10 },
      maxTouchPoints: 0,
    });
    vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
    const current: Track = {
      ...track,
      id: tid("pub-congestion-a"),
      durationMs: 60_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("pub-congestion-b"),
      durationMs: 10_000,
      sizeBytes: 100_000,
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array(next.sizeBytes), {
          headers: { "content-length": String(next.sizeBytes) },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const cache = new OpfsAudioCache();
    await cache.write(current.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
    // 100 kB at 10 Mbps with 25% utilization and 6 s safety needs a 6.32 s lead.
    await vi.advanceTimersByTimeAsync(53_679);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
  });

  it("caps optimistic downlink using effectiveType when the connection is congested", async () => {
    vi.useFakeTimers();
    const decodeSpy = vi.fn(async () => ({
      duration: 10,
      length: 4,
      numberOfChannels: 2,
    }));
    vi.stubGlobal("AudioContext", createContextClass(decodeSpy));
    const { MockAudio } = createAudioClass(60);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:public-congested-3g"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("navigator", {
      connection: { type: "wifi", downlink: 10, effectiveType: "3g" },
      maxTouchPoints: 0,
    });
    vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
    const current: Track = {
      ...track,
      id: tid("pub-3g-a"),
      durationMs: 60_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("pub-3g-b"),
      durationMs: 10_000,
      sizeBytes: 100_000,
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array(next.sizeBytes), {
          headers: { "content-length": String(next.sizeBytes) },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const cache = new OpfsAudioCache();
    await cache.write(current.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
    // effectiveType 3g caps the estimate at 1.5 Mbps, needing an 8.134 s lead.
    await vi.advanceTimersByTimeAsync(51_865);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
  });

  it("keeps cellular and saveData lookahead blocked on public origins", async () => {
    vi.useFakeTimers();
    const decodeSpy = vi.fn(async () => ({
      duration: 10,
      length: 4,
      numberOfChannels: 2,
    }));
    vi.stubGlobal("AudioContext", createContextClass(decodeSpy));
    const { MockAudio } = createAudioClass(120);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:public-save-data"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("navigator", {
      connection: { type: "wifi", saveData: true, downlink: 10 },
      maxTouchPoints: 0,
    });
    vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
    const fetchMock = vi.fn(
      async () =>
        new Response(new ArrayBuffer(4), {
          headers: { "content-length": "4" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("pub-save-a"),
      durationMs: 120_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("pub-save-b"),
      durationMs: 120_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(current, next);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(decodeSpy).not.toHaveBeenCalled();
  });

  it("halves lookahead utilization when connection RTT indicates congestion", async () => {
    vi.useFakeTimers();
    const decodeSpy = vi.fn(async () => ({
      duration: 10,
      length: 4,
      numberOfChannels: 2,
    }));
    vi.stubGlobal("AudioContext", createContextClass(decodeSpy));
    const { MockAudio } = createAudioClass(60);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:public-high-rtt"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("navigator", {
      connection: { type: "wifi", downlink: 10, rtt: 400 },
      maxTouchPoints: 0,
    });
    vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
    const current: Track = {
      ...track,
      id: tid("pub-rtt-a"),
      durationMs: 60_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("pub-rtt-b"),
      durationMs: 10_000,
      sizeBytes: 100_000,
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array(next.sizeBytes), {
          headers: { "content-length": String(next.sizeBytes) },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const cache = new OpfsAudioCache();
    await cache.write(current.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
    // 400 ms RTT halves 25% utilization to 12.5%, needing a 6.64 s lead for 100 kB at 10 Mbps.
    await vi.advanceTimersByTimeAsync(53_359);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
  });
});

describe("WebAudioEngine media handoff and autoplay safety", () => {
  const flushMicrotasks = async (rounds = 32) => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };

  const createHandoffHarness = (
    config: {
      readonly durationSec?: number;
      readonly initialState?: "running" | "suspended" | "interrupted" | "closed";
      readonly resume?: () => Promise<void>;
      readonly play?: () => Promise<void>;
    } = {},
  ) => {
    type ContextState = "running" | "suspended" | "interrupted" | "closed";
    const state = { value: (config.initialState ?? "running") as ContextState };
    const ctxTime = { value: 0 };
    const contextStateListeners = new Set<() => void>();
    let contextCreations = 0;
    const decodeBuffer = {
      duration: config.durationSec ?? 10,
      length: 4,
      numberOfChannels: 2,
      sampleRate: 48_000,
    };
    const decodeSpy = vi.fn(async () => decodeBuffer);
    const resume = vi.fn(() => {
      if (config.resume !== undefined) return config.resume();
      state.value = "running";
      return Promise.resolve();
    });
    const gains: Array<{
      readonly connect: ReturnType<typeof vi.fn>;
      readonly disconnect: ReturnType<typeof vi.fn>;
      readonly gain: {
        readonly setTargetAtTime: ReturnType<typeof vi.fn>;
        readonly cancelScheduledValues: ReturnType<typeof vi.fn>;
        readonly setValueAtTime: ReturnType<typeof vi.fn>;
        readonly linearRampToValueAtTime: ReturnType<typeof vi.fn>;
      };
    }> = [];
    const sources: Array<{
      buffer: unknown;
      readonly playbackRate: { value: number; readonly setValueAtTime: ReturnType<typeof vi.fn> };
      readonly start: ReturnType<typeof vi.fn>;
      readonly stop: ReturnType<typeof vi.fn>;
      readonly connect: ReturnType<typeof vi.fn>;
      readonly disconnect: ReturnType<typeof vi.fn>;
      readonly listeners: Map<string, Set<() => void>>;
      readonly addEventListener: ReturnType<typeof vi.fn>;
      readonly dispatch: (event: string) => void;
    }> = [];
    class Context {
      readonly addEventListener = vi.fn((event: string, cb: () => void) => {
        if (event === "statechange") contextStateListeners.add(cb);
      });
      get state() {
        return state.value;
      }
      sampleRate = 48_000;
      get currentTime() {
        return ctxTime.value;
      }
      constructor() {
        contextCreations += 1;
      }
      createGain() {
        const node = {
          connect: vi.fn(),
          disconnect: vi.fn(),
          gain: {
            setTargetAtTime: vi.fn(),
            cancelScheduledValues: vi.fn(),
            setValueAtTime: vi.fn(),
            linearRampToValueAtTime: vi.fn(),
          },
        };
        gains.push(node);
        return node;
      }
      createBufferSource() {
        const listeners = new Map<string, Set<() => void>>();
        const source = {
          buffer: null as unknown,
          playbackRate: { value: 1, setValueAtTime: vi.fn() },
          start: vi.fn(),
          stop: vi.fn(),
          connect: vi.fn(),
          disconnect: vi.fn(),
          listeners,
          addEventListener: vi.fn((event: string, cb: () => void) => {
            let set = listeners.get(event);
            if (!set) {
              set = new Set();
              listeners.set(event, set);
            }
            set.add(cb);
          }),
          dispatch(event: string) {
            for (const cb of Array.from(listeners.get(event) ?? [])) cb();
          },
        };
        sources.push(source);
        return source;
      }
      decodeAudioData = decodeSpy;
      suspend = vi.fn(async () => {
        state.value = "suspended";
      });
      resume = resume;
    }
    const audios: Array<{
      src: string;
      preload: string;
      volume: number;
      playbackRate: number;
      currentTime: number;
      duration: number;
      ended: boolean;
      readyState: number;
      buffered:
        | {
            readonly length: number;
            readonly start: (index: number) => number;
            readonly end: (index: number) => number;
          }
        | undefined;
      readonly listeners: Map<string, Set<() => void>>;
      readonly play: ReturnType<typeof vi.fn>;
      readonly pause: ReturnType<typeof vi.fn>;
      readonly load: ReturnType<typeof vi.fn>;
      readonly removeAttribute: ReturnType<typeof vi.fn>;
      readonly dispatch: (event: string) => void;
    }> = [];
    class MockAudio {
      src = "";
      preload = "";
      volume = 1;
      playbackRate = 1;
      currentTime = 0;
      duration = config.durationSec ?? 10;
      ended = false;
      readyState = 1;
      buffered:
        | {
            readonly length: number;
            readonly start: (index: number) => number;
            readonly end: (index: number) => number;
          }
        | undefined = undefined;
      listeners = new Map<string, Set<() => void>>();
      play = vi.fn(config.play ?? (async () => undefined));
      pause = vi.fn();
      load = vi.fn();
      removeAttribute = vi.fn();
      addEventListener = vi.fn((event: string, cb: () => void) => {
        let set = this.listeners.get(event);
        if (!set) {
          set = new Set();
          this.listeners.set(event, set);
        }
        set.add(cb);
      });
      removeEventListener = vi.fn((event: string, cb: () => void) => {
        this.listeners.get(event)?.delete(cb);
      });
      dispatch(event: string) {
        for (const cb of Array.from(this.listeners.get(event) ?? [])) cb();
      }
      constructor() {
        audios.push(this);
      }
    }
    let objectUrlCount = 0;
    const createObjectURL = vi.fn(() => `blob:handoff-${++objectUrlCount}`);
    const revokeObjectURL = vi.fn();
    const visibilityListeners = new Set<() => void>();
    const documentStub = {
      hidden: false,
      visibilityState: "visible",
      addEventListener: vi.fn((event: string, cb: () => void) => {
        if (event === "visibilitychange") visibilityListeners.add(cb);
      }),
      removeEventListener: vi.fn((event: string, cb: () => void) => {
        if (event === "visibilitychange") visibilityListeners.delete(cb);
      }),
    };
    const setVisibility = (hidden: boolean) => {
      documentStub.hidden = hidden;
      documentStub.visibilityState = hidden ? "hidden" : "visible";
      for (const cb of Array.from(visibilityListeners)) cb();
    };
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("document", documentStub);
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    vi.stubGlobal("navigator", { connection: { type: "wifi" }, maxTouchPoints: 0 });
    vi.stubGlobal("location", { hostname: "127.0.0.1", href: "http://127.0.0.1/" });
    const emitContextState = (next: ContextState) => {
      state.value = next;
      for (const cb of Array.from(contextStateListeners)) cb();
    };
    return {
      Context,
      state,
      ctxTime,
      decodeBuffer,
      decodeSpy,
      resume,
      gains,
      sources,
      audios,
      createObjectURL,
      revokeObjectURL,
      documentStub,
      setVisibility,
      emitContextState,
      getContextCreations: () => contextCreations,
    };
  };

  it("pre-rolls the armed next buffer with a gain ramp and adopts it without a second decode", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "suspended" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("handoff-a"), durationMs: 10_000, sizeBytes: 4 };
    const next: Track = { ...track, id: tid("handoff-b"), durationMs: 10_000, sizeBytes: 4 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      currentBuffer: unknown;
      activeMedia: unknown;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(env.decodeSpy).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
    expect(env.sources).toHaveLength(0);
    expect(env.audios).toHaveLength(1);

    // Wake the suspended context 500 ms before end, then start the buffer 120 ms before end.
    env.audios[0]!.currentTime = 9.5;
    await vi.advanceTimersByTimeAsync(9_500);
    expect(env.resume).toHaveBeenCalledOnce();
    expect(env.state.value).toBe("running");
    expect(env.sources).toHaveLength(0);

    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 12.5;
    await vi.advanceTimersByTimeAsync(380);
    expect(env.sources).toHaveLength(1);
    const handoffSource = env.sources[0]!;
    expect(handoffSource.buffer).toBe(env.decodeBuffer);
    expect(handoffSource.start).toHaveBeenCalledWith(12.5);
    const handoffGain = env.gains[1]!;
    expect(handoffGain.gain.cancelScheduledValues).toHaveBeenCalledWith(12.5);
    expect(handoffGain.gain.setValueAtTime).toHaveBeenCalledWith(0, 12.5);
    expect(handoffGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 12.62);
    expect(handoffSource.connect).toHaveBeenCalledWith(handoffGain);
    expect(handoffGain.connect).toHaveBeenCalledWith(env.gains[0]);
    expect(handoffSource.addEventListener).not.toHaveBeenCalled();
    expect(env.revokeObjectURL).not.toHaveBeenCalled();
    expect(internals.activeMedia).not.toBeNull();

    env.audios[0]!.currentTime = 10;
    env.ctxTime.value = 12.62;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(env.decodeSpy).toHaveBeenCalledOnce();
    expect(env.sources).toHaveLength(1);
    expect(handoffSource.start).toHaveBeenCalledOnce();
    expect(env.audios).toHaveLength(1);
    expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:handoff-1");
    expect(internals.activeMedia).toBeNull();
    expect(internals.currentBuffer).not.toBeNull();
    expect(handoffSource.addEventListener).toHaveBeenCalledWith("ended", expect.any(Function), {
      once: true,
    });
    expect(engine.getSnapshot().isPlaying).toBe(true);
    await vi.advanceTimersByTimeAsync(600);
    expect(handoffSource.stop).not.toHaveBeenCalled();
  });

  it("falls back to media playback when AudioContext resume rejects during handoff and transition", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({
      durationSec: 10,
      initialState: "suspended",
      resume: () => Promise.reject(new Error("AudioContext blocked")),
    });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("reject-a"), durationMs: 10_000, sizeBytes: 4 };
    const next: Track = { ...track, id: tid("reject-b"), durationMs: 10_000, sizeBytes: 4 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      currentBuffer: unknown;
      activeMedia: unknown;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(env.decodeSpy).toHaveBeenCalledOnce();
    env.audios[0]!.currentTime = 9.5;
    await vi.advanceTimersByTimeAsync(9_500);
    expect(env.resume).toHaveBeenCalledOnce();
    expect(env.sources).toHaveLength(0);
    expect(internals.scheduled).toBeNull();
    expect(internals.activeMedia).not.toBeNull();

    env.audios[0]!.currentTime = 10;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(env.resume).toHaveBeenCalledOnce();
    expect(env.decodeSpy).toHaveBeenCalledOnce();
    expect(env.sources).toHaveLength(0);
    expect(env.audios).toHaveLength(2);
    expect(env.audios[1]!.src).toMatch(/^blob:handoff-/u);
    expect(env.audios[1]!.play).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().errorMessage).toBeNull();
    expect(internals.activeMedia).not.toBeNull();
    expect(internals.currentBuffer).toBeNull();
    expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:handoff-1");
  });

  it("falls back to media when AudioContext resume rejects during an armed transition", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({
      durationSec: 10,
      initialState: "suspended",
      resume: () => Promise.reject(new Error("AudioContext blocked")),
    });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("reject-early-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = { ...track, id: tid("reject-early-b"), durationMs: 10_000, sizeBytes: 4 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      currentBuffer: unknown;
      activeMedia: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(env.decodeSpy).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);

    // End the media track before the handoff timer wakes the context.
    env.audios[0]!.currentTime = 10;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(env.resume).toHaveBeenCalledOnce();
    expect(env.sources).toHaveLength(0);
    expect(env.audios).toHaveLength(2);
    expect(env.audios[1]!.play).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().errorMessage).toBeNull();
    expect(internals.activeMedia).not.toBeNull();
    expect(internals.currentBuffer).toBeNull();
  });

  it("falls back to media playback when AudioContext resume never settles", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({
      durationSec: 10,
      initialState: "suspended",
      resume: () => new Promise<void>(() => {}),
    });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("hang-a"), durationMs: 10_000, sizeBytes: 4 };
    const next: Track = { ...track, id: tid("hang-b"), durationMs: 10_000, sizeBytes: 4 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      currentBuffer: unknown;
      activeMedia: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.5;
    await vi.advanceTimersByTimeAsync(9_500);
    expect(env.resume).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(150);
    expect(env.sources).toHaveLength(0);
    expect(internals.activeMedia).not.toBeNull();

    env.audios[0]!.currentTime = 10;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(env.resume).toHaveBeenCalledOnce();
    expect(env.sources).toHaveLength(0);
    expect(env.audios).toHaveLength(2);
    expect(env.audios[1]!.play).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().errorMessage).toBeNull();
    expect(internals.activeMedia).not.toBeNull();
    expect(internals.currentBuffer).toBeNull();
  });

  it("primes AudioContext only for explicit user gesture loads", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "suspended" });
    const cache = new OpfsAudioCache();
    const cold: Track = { ...track, id: tid("gesture-a"), durationMs: 10_000, sizeBytes: 4 };
    await cache.write(cold.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(cold);
    expect(env.resume).not.toHaveBeenCalled();
    expect(env.gains).toHaveLength(0);

    await engine.loadAndPlay(cold, undefined, 0, { userGesture: true });
    expect(env.resume).toHaveBeenCalledOnce();
    expect(env.gains.length).toBeGreaterThanOrEqual(1);
    engine.pause();
  });

  it("cancels a pre-rolled next source cleanly when skipping to another track near the end", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("skip-preroll-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = { ...track, id: tid("skip-preroll-b"), durationMs: 10_000, sizeBytes: 4 };
    const third: Track = {
      ...track,
      id: tid("skip-preroll-c"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    await cache.write(third.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as {
      nextBuffer: unknown;
      activeMedia: { readonly trackId: TrackId } | null;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    expect(env.sources).toHaveLength(1);
    const handoffSource = env.sources[0]!;
    const handoffGain = env.gains[1]!;
    await engine.loadAndPlay(third);
    expect(handoffSource.stop).toHaveBeenCalledOnce();
    expect(handoffSource.disconnect).toHaveBeenCalled();
    expect(handoffGain.disconnect).toHaveBeenCalled();
    expect(internals.scheduled).toBeNull();
    expect(internals.nextBuffer).toBeNull();
    expect(internals.activeMedia?.trackId).toBe(third.id);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(env.audios).toHaveLength(2);
    expect(env.audios[1]!.play).toHaveBeenCalledOnce();
    expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:handoff-1");
  });

  it("cancels a pre-rolled source when auto-skip advances past the pre-rolled track", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("autoskip-preroll-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("autoskip-preroll-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const third: Track = {
      ...track,
      id: tid("autoskip-preroll-c"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    await cache.write(third.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(third);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      activeMedia: { readonly trackId: TrackId } | null;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    const handoffSource = env.sources[0]!;
    const handoffGain = env.gains[1]!;
    env.audios[0]!.currentTime = 10;
    env.ctxTime.value = 10;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(handoffSource.stop).toHaveBeenCalledOnce();
    expect(handoffSource.disconnect).toHaveBeenCalled();
    expect(handoffGain.disconnect).toHaveBeenCalled();
    expect(internals.scheduled).toBeNull();
    expect(internals.activeMedia?.trackId).toBe(third.id);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(env.audios).toHaveLength(2);
    expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:handoff-1");
  });

  it("cancels pre-roll and starts the same track from a new offset on restart", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("restart-preroll-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("restart-preroll-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as {
      activeMedia: unknown;
      currentBuffer: unknown;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    const handoffSource = env.sources[0]!;
    const handoffGain = env.gains[1]!;
    await engine.loadAndPlay(next, undefined, 5_000);
    expect(handoffSource.stop).toHaveBeenCalledOnce();
    expect(handoffSource.disconnect).toHaveBeenCalled();
    expect(handoffGain.disconnect).toHaveBeenCalled();
    expect(env.sources).toHaveLength(2);
    expect(env.sources[1]!.buffer).toBe(env.decodeBuffer);
    expect(env.sources[1]!.start).toHaveBeenCalledWith(0, 5);
    expect(internals.scheduled).toBeNull();
    expect(internals.activeMedia).toBeNull();
    expect(internals.currentBuffer).not.toBeNull();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBeNull();
    expect(engine.getSnapshot().isPlaying).toBe(true);
  });

  it("cancels pre-roll on pause without leaving a lingering gain node or armed lookahead", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("pause-preroll-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("pause-preroll-b"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as {
      nextBuffer: unknown;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    const handoffSource = env.sources[0]!;
    const handoffGain = env.gains[1]!;
    engine.pause();
    expect(handoffSource.stop).toHaveBeenCalledOnce();
    expect(handoffSource.disconnect).toHaveBeenCalled();
    expect(handoffGain.disconnect).toHaveBeenCalled();
    expect(internals.scheduled).toBeNull();
    expect(internals.nextBuffer).toBeNull();
    expect(engine.getSnapshot().isPlaying).toBe(false);
    expect(engine.getSnapshot().gaplessArmedTrackId).toBeNull();
    expect(env.audios[0]!.pause).toHaveBeenCalled();
  });

  it("cancels stale pre-roll on seek and re-arms for the new position", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("seek-preroll-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("seek-preroll-b"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as {
      nextBuffer: unknown;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    const handoffSource = env.sources[0]!;
    const handoffGain = env.gains[1]!;
    engine.seekTo(5_000);
    expect(env.audios[0]!.currentTime).toBe(5);
    expect(handoffSource.stop).toHaveBeenCalledOnce();
    expect(handoffSource.disconnect).toHaveBeenCalled();
    expect(handoffGain.disconnect).toHaveBeenCalled();
    expect(internals.scheduled).toBeNull();
    expect(internals.nextBuffer).not.toBeNull();
    env.audios[0]!.currentTime = 9.88;
    await vi.advanceTimersByTimeAsync(4_879);
    expect(env.sources).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.sources).toHaveLength(2);
    expect(env.sources[1]!.buffer).toBe(env.decodeBuffer);
    expect(env.sources[1]!.start).toHaveBeenCalledWith(9.88);
  });

  it("replaces the pre-rolled next source when the queue changes during pre-roll", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("queue-preroll-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("queue-preroll-b"), durationMs: 10_000 };
    const replacement: Track = {
      ...track,
      id: tid("queue-preroll-c"),
      durationMs: 10_000,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    await cache.write(replacement.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as {
      scheduled: unknown;
      nextBuffer: { readonly trackId: TrackId } | null;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    const handoffSource = env.sources[0]!;
    const handoffGain = env.gains[1]!;
    engine.reconcileTracks(current, replacement);
    expect(handoffSource.stop).toHaveBeenCalledOnce();
    expect(handoffSource.disconnect).toHaveBeenCalled();
    expect(handoffGain.disconnect).toHaveBeenCalled();
    await flushMicrotasks(64);
    expect(internals.scheduled).toBeNull();
    expect(internals.nextBuffer?.trackId).toBe(replacement.id);
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(replacement.id);
    expect(env.decodeSpy).toHaveBeenCalledTimes(2);
  });

  it("cancels pre-roll and revokes media URLs on stream error during pre-roll", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("error-preroll-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("error-preroll-b"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as {
      activeMedia: unknown;
      nextBuffer: unknown;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    const handoffSource = env.sources[0]!;
    const handoffGain = env.gains[1]!;
    env.audios[0]!.dispatch("error");
    expect(handoffSource.stop).toHaveBeenCalledOnce();
    expect(handoffSource.disconnect).toHaveBeenCalled();
    expect(handoffGain.disconnect).toHaveBeenCalled();
    expect(internals.scheduled).toBeNull();
    expect(internals.nextBuffer).toBeNull();
    expect(internals.activeMedia).toBeNull();
    expect(engine.getSnapshot().isPlaying).toBe(false);
    expect(engine.getSnapshot().errorMessage).toBe("Could not play audio stream.");
    expect(env.audios[0]!.pause).toHaveBeenCalled();
    expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:handoff-1");
  });

  it("cancels pre-roll on media stall and restarts it when playback resumes", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("stall-preroll-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("stall-preroll-b"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as {
      activeMedia: unknown;
      nextBuffer: unknown;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    const handoffSource = env.sources[0]!;
    const handoffGain = env.gains[1]!;
    env.audios[0]!.dispatch("waiting");
    expect(handoffSource.stop).toHaveBeenCalledOnce();
    expect(handoffSource.disconnect).toHaveBeenCalled();
    expect(handoffGain.disconnect).toHaveBeenCalled();
    expect(internals.scheduled).toBeNull();
    expect(internals.nextBuffer).not.toBeNull();
    expect(internals.activeMedia).not.toBeNull();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    env.audios[0]!.dispatch("playing");
    await vi.advanceTimersByTimeAsync(1);
    expect(env.sources).toHaveLength(2);
    expect(env.sources[1]!.start).toHaveBeenCalledWith(9.88);
  });

  it("advances once on timeupdate fallback and ignores duplicate ended events", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("duplicate-end-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("duplicate-end-b"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const onEndedAdvance = vi.fn();
    const engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 10;
    env.audios[0]!.ended = true;
    env.audios[0]!.dispatch("timeupdate");
    env.audios[0]!.dispatch("ended");
    env.audios[0]!.dispatch("timeupdate");
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(false);
    expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:handoff-1");
    expect(env.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it("does not start pre-roll when the handoff timer fires after the track already ended", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("late-timer-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("late-timer-b"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const onEndedAdvance = vi.fn();
    const engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as { scheduled: unknown };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 10;
    env.audios[0]!.ended = true;
    await vi.advanceTimersByTimeAsync(9_880);
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(env.sources).toHaveLength(0);
    expect(internals.scheduled).toBeNull();
  });

  it("advances on visibility resync when an ended event was missed while hidden", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("visibility-end-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("visibility-end-b"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const onEndedAdvance = vi.fn();
    const engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as { activeMedia: unknown };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.setVisibility(true);
    env.audios[0]!.currentTime = 10;
    env.audios[0]!.ended = true;
    env.setVisibility(false);
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(internals.activeMedia).toBeNull();
    expect(env.sources).toHaveLength(0);
    expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:handoff-1");
    env.setVisibility(false);
    expect(onEndedAdvance).toHaveBeenCalledOnce();
  });

  it("resyncs and starts pre-roll from timeupdate when the handoff timer would be late", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("timeupdate-handoff-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("timeupdate-handoff-b"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(100);
    env.audios[0]!.currentTime = 9.9;
    env.ctxTime.value = 9.9;
    env.audios[0]!.dispatch("timeupdate");
    await vi.advanceTimersByTimeAsync(1);
    expect(env.sources).toHaveLength(1);
    expect(env.sources[0]!.start).toHaveBeenCalledWith(9.9);
  });

  it("re-arms handoff when a throttled timer fires early relative to media time", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("early-timer-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("early-timer-b"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as {
      playGeneration: number;
      mediaHandoffResumeToken: number;
      prepareMediaHandoff: (trackId: TrackId, gen: number, token: number) => Promise<void>;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 5;
    env.ctxTime.value = 5;
    await internals.prepareMediaHandoff(
      next.id,
      internals.playGeneration,
      internals.mediaHandoffResumeToken,
    );
    expect(env.sources).toHaveLength(0);
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(4_879);
    expect(env.sources).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.sources).toHaveLength(1);
    expect(env.sources[0]!.start).toHaveBeenCalledWith(9.88);
  });

  it("advances once when a throttled buffer source ends without its ended event", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("buffer-visibility-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("buffer-visibility-b"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    let advances = 0;
    const onEndedAdvance = vi.fn(() => {
      advances += 1;
      if (advances === 1) void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      activeMedia: unknown;
      currentBuffer: unknown;
      currentSource: { readonly dispatch: (event: string) => void } | null;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    const source = env.sources[0]!;
    env.audios[0]!.currentTime = 10;
    env.ctxTime.value = 10;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(advances).toBe(1);
    expect(internals.activeMedia).toBeNull();
    expect(internals.currentBuffer).not.toBeNull();
    expect(internals.currentSource).toBe(source);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    env.ctxTime.value = 25;
    env.setVisibility(false);
    expect(advances).toBe(2);
    expect(engine.getSnapshot().isPlaying).toBe(false);
    expect(source.disconnect).toHaveBeenCalled();
    source.dispatch("ended");
    env.setVisibility(false);
    expect(advances).toBe(2);
  });

  it("recovers from repeated resume rejection through media fallback and a later user gesture", async () => {
    vi.useFakeTimers();
    let allowResume = false;
    let env!: ReturnType<typeof createHandoffHarness>;
    env = createHandoffHarness({
      durationSec: 10,
      initialState: "suspended",
      resume: () => {
        if (allowResume) {
          env.state.value = "running";
          return Promise.resolve();
        }
        return Promise.reject(new Error("AudioContext blocked"));
      },
    });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("reject-repeat-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("reject-repeat-b"), durationMs: 10_000 };
    const third: Track = { ...track, id: tid("reject-repeat-c"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    await cache.write(third.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      activeMedia: { readonly trackId: TrackId } | null;
      currentBuffer: unknown;
      contextResumeBlocked: boolean;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.5;
    await vi.advanceTimersByTimeAsync(9_500);
    expect(env.resume).toHaveBeenCalledOnce();
    await flushMicrotasks();
    expect(internals.contextResumeBlocked).toBe(true);
    env.audios[0]!.currentTime = 10;
    env.audios[0]!.ended = true;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks(64);
    expect(env.resume).toHaveBeenCalledOnce();
    expect(internals.activeMedia?.trackId).toBe(next.id);
    expect(internals.currentBuffer).toBeNull();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().errorMessage).toBeNull();
    allowResume = true;
    await engine.loadAndPlay(third, undefined, 0, { userGesture: true });
    await flushMicrotasks();
    expect(env.resume).toHaveBeenCalledTimes(2);
    expect(internals.contextResumeBlocked).toBe(false);
    expect(internals.activeMedia?.trackId).toBe(third.id);
  });

  it("does not wedge on repeated hanging resume attempts and recovers after a gesture", async () => {
    vi.useFakeTimers();
    let hang = true;
    let env!: ReturnType<typeof createHandoffHarness>;
    env = createHandoffHarness({
      durationSec: 10,
      initialState: "suspended",
      resume: () => {
        if (hang) return new Promise<void>(() => {});
        env.state.value = "running";
        return Promise.resolve();
      },
    });
    const cache = new OpfsAudioCache();
    const first: Track = { ...track, id: tid("hang-repeat-a"), durationMs: 10_000 };
    const second: Track = { ...track, id: tid("hang-repeat-b"), durationMs: 10_000 };
    const third: Track = { ...track, id: tid("hang-repeat-c"), durationMs: 10_000 };
    const fourth: Track = { ...track, id: tid("hang-repeat-d"), durationMs: 10_000 };
    await cache.write(first.id, new ArrayBuffer(4));
    await cache.write(second.id, new ArrayBuffer(4));
    await cache.write(third.id, new ArrayBuffer(4));
    await cache.write(fourth.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as {
      activeMedia: { readonly trackId: TrackId } | null;
      contextResumeBlocked: boolean;
    };
    await engine.loadAndPlay(first);
    await flushMicrotasks();
    await engine.loadAndPlay(second, undefined, 0, { userGesture: true });
    await engine.loadAndPlay(third, undefined, 0, { userGesture: true });
    await flushMicrotasks();
    expect(env.resume).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(250);
    await flushMicrotasks();
    expect(internals.contextResumeBlocked).toBe(true);
    expect(internals.activeMedia?.trackId).toBe(third.id);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().errorMessage).toBeNull();
    hang = false;
    await engine.loadAndPlay(fourth, undefined, 0, { userGesture: true });
    await flushMicrotasks();
    expect(env.resume).toHaveBeenCalledTimes(3);
    expect(internals.contextResumeBlocked).toBe(false);
    expect(internals.activeMedia?.trackId).toBe(fourth.id);
  });

  it("cleans up media fallback state and revokes object URLs when play rejects", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({
      durationSec: 10,
      initialState: "running",
      play: () => Promise.reject(new Error("play failed")),
    });
    const cache = new OpfsAudioCache();
    const cold: Track = { ...track, id: tid("play-reject-a"), durationMs: 10_000 };
    await cache.write(cold.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as { activeMedia: unknown };
    await engine.loadAndPlay(cold);
    expect(internals.activeMedia).toBeNull();
    expect(engine.getSnapshot().isPlaying).toBe(false);
    expect(engine.getSnapshot().isLoading).toBe(false);
    expect(engine.getSnapshot().errorMessage).toBe("play failed");
    expect(env.audios).toHaveLength(1);
    expect(env.audios[0]!.pause).toHaveBeenCalled();
    expect(env.audios[0]!.removeAttribute).toHaveBeenCalledWith("src");
    expect(env.audios[0]!.load).toHaveBeenCalled();
    expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:handoff-1");
  });

  it("disposes a superseded media fallback and revokes only its object URL", async () => {
    vi.useFakeTimers();
    let resolveFirstPlay!: () => void;
    let playCalls = 0;
    const env = createHandoffHarness({
      durationSec: 10,
      initialState: "running",
      play: () => {
        playCalls += 1;
        if (playCalls === 1) {
          return new Promise<void>((resolve) => {
            resolveFirstPlay = resolve;
          });
        }
        return Promise.resolve();
      },
    });
    const cache = new OpfsAudioCache();
    const first: Track = { ...track, id: tid("supersede-media-a"), durationMs: 10_000 };
    const second: Track = { ...track, id: tid("supersede-media-b"), durationMs: 10_000 };
    await cache.write(first.id, new ArrayBuffer(4));
    await cache.write(second.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as {
      activeMedia: { readonly trackId: TrackId } | null;
    };
    const firstLoad = engine.loadAndPlay(first);
    await flushMicrotasks();
    expect(internals.activeMedia?.trackId).toBe(first.id);
    await engine.loadAndPlay(second);
    await flushMicrotasks();
    expect(internals.activeMedia?.trackId).toBe(second.id);
    expect(env.audios).toHaveLength(2);
    expect(env.audios[0]!.pause).toHaveBeenCalled();
    expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:handoff-1");
    expect(env.revokeObjectURL).not.toHaveBeenCalledWith("blob:handoff-2");
    resolveFirstPlay();
    await firstLoad;
    await flushMicrotasks();
    expect(internals.activeMedia?.trackId).toBe(second.id);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(env.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it("honors configured public lookahead utilization and safety margins", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 60, initialState: "running" });
    vi.stubGlobal("navigator", {
      connection: { type: "wifi", downlink: 10 },
      maxTouchPoints: 0,
    });
    vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("config-lookahead-a"),
      durationMs: 60_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("config-lookahead-b"),
      durationMs: 10_000,
      sizeBytes: 100_000,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array(next.sizeBytes), {
          headers: { "content-length": String(next.sizeBytes) },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn(), undefined, undefined, {
      publicLookaheadDownlinkUtilization: 0.25,
      publicLookaheadSafetyMs: 10_000,
    });
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
    // 100 kB at 10 Mbps with 25% utilization plus 10 s safety needs a 10.32 s lead.
    await vi.advanceTimersByTimeAsync(49_679);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
    expect(env.sources).toHaveLength(0);
  });

  it("cancels a stalled lookahead fetch at track end and falls back to media playback", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("stalled-lookahead-a"), durationMs: 10_000 };
    const next: Track = { ...track, id: tid("stalled-lookahead-b"), durationMs: 10_000 };
    await cache.write(current.id, new ArrayBuffer(4));
    let lookaheadSignal: AbortSignal | undefined;
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      lookaheadSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      activeMedia: { readonly trackId: TrackId } | null;
      nextBuffer: unknown;
      nextMedia: unknown;
      lookahead: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(internals.nextBuffer).toBeNull();
    expect(lookaheadSignal?.aborted).toBe(false);
    env.audios[0]!.currentTime = 10;
    env.audios[0]!.ended = true;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks(64);
    expect(lookaheadSignal?.aborted).toBe(true);
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(internals.activeMedia?.trackId).toBe(next.id);
    expect(internals.nextBuffer).toBeNull();
    expect(internals.nextMedia).toBeNull();
    expect(internals.lookahead).toBeNull();
    expect(env.sources).toHaveLength(0);
    expect(env.decodeSpy).not.toHaveBeenCalled();
    resolveFetch(new Response(new ArrayBuffer(4), { headers: { "content-length": "4" } }));
    await flushMicrotasks(64);
    expect(env.decodeSpy).not.toHaveBeenCalled();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBeNull();
    expect(engine.getSnapshot().isPlaying).toBe(true);
  });

  it("promotes severe public congestion to immediate media preload instead of full-file decode", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    vi.stubGlobal("navigator", {
      connection: { type: "wifi", downlink: 0.1 },
      maxTouchPoints: 0,
    });
    vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
    const fetchMock = vi.fn(
      async () =>
        new Response(new ArrayBuffer(4), {
          headers: { "content-length": "4" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("severe-congestion-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("severe-congestion-b"),
      durationMs: 10_000,
      sizeBytes: 100_000,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      activeMedia: { readonly trackId: TrackId } | null;
      nextBuffer: unknown;
      nextMedia: { readonly trackId: TrackId } | null;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(env.decodeSpy).not.toHaveBeenCalled();
    expect(internals.nextBuffer).toBeNull();
    expect(internals.nextMedia?.trackId).toBe(next.id);
    expect(internals.scheduled).toBeNull();
    expect(env.sources).toHaveLength(0);
    expect(env.audios).toHaveLength(2);
    expect(env.audios[1]!.preload).toBe("auto");
    expect(env.audios[1]!.src).toBe(`/api/tracks/${next.id}/stream`);
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);

    env.audios[0]!.currentTime = 10;
    env.audios[0]!.ended = true;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(env.audios[1]!.play).toHaveBeenCalledOnce();
    expect(internals.activeMedia?.trackId).toBe(next.id);
    expect(internals.nextMedia).toBeNull();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(env.decodeSpy).not.toHaveBeenCalled();
  });

  it("pauses pre-roll when the active media buffer is starved and recovers on playing", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("buffer-health-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("buffer-health-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as { scheduled: unknown };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    env.audios[0]!.buffered = { length: 1, start: () => 0, end: () => 9.7 };
    await vi.advanceTimersByTimeAsync(9_880);
    expect(internals.scheduled).toBeNull();
    expect(env.sources).toHaveLength(0);
    expect(env.gains).toHaveLength(1);

    env.audios[0]!.buffered = { length: 1, start: () => 0, end: () => 10 };
    env.audios[0]!.dispatch("playing");
    await vi.advanceTimersByTimeAsync(1);
    expect(env.sources).toHaveLength(1);
    expect(env.sources[0]!.start).toHaveBeenCalledWith(9.88);
  });

  it("clears a pending handoff timer on media stall and re-arms after playback resumes", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("pre-timer-stall-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("pre-timer-stall-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(5_000);
    env.audios[0]!.currentTime = 5;
    env.ctxTime.value = 5;
    env.audios[0]!.dispatch("waiting");
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(4_880);
    expect(env.sources).toHaveLength(0);

    env.audios[0]!.dispatch("playing");
    await vi.advanceTimersByTimeAsync(1);
    expect(env.sources).toHaveLength(1);
    expect(env.sources[0]!.start).toHaveBeenCalledWith(9.88);
  });

  it("stops an unadopted pre-roll source after the natural-end grace period", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("adopt-grace-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("adopt-grace-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const onEndedAdvance = vi.fn();
    const engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as { scheduled: unknown };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    const handoffSource = env.sources[0]!;
    const handoffGain = env.gains[1]!;

    env.audios[0]!.currentTime = 10;
    env.ctxTime.value = 10;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(internals.scheduled).not.toBeNull();
    expect(handoffSource.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(499);
    expect(handoffSource.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(handoffSource.stop).toHaveBeenCalledOnce();
    expect(handoffSource.disconnect).toHaveBeenCalled();
    expect(handoffGain.disconnect).toHaveBeenCalled();
    expect(internals.scheduled).toBeNull();
    expect(env.revokeObjectURL).toHaveBeenCalledWith("blob:handoff-1");
  });

  it("stops a detached pre-roll source when armed playback falls back to media", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("detached-fallback-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("detached-fallback-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      activeMedia: { readonly trackId: TrackId } | null;
      contextResumeBlocked: boolean;
      currentBuffer: unknown;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    const handoffSource = env.sources[0]!;
    const handoffGain = env.gains[1]!;

    env.state.value = "suspended";
    internals.contextResumeBlocked = true;
    env.audios[0]!.currentTime = 10;
    env.ctxTime.value = 10;
    env.audios[0]!.ended = true;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(handoffSource.stop).toHaveBeenCalledOnce();
    expect(handoffSource.disconnect).toHaveBeenCalled();
    expect(handoffGain.disconnect).toHaveBeenCalled();
    expect(internals.scheduled).toBeNull();
    expect(env.sources).toHaveLength(1);
    expect(env.audios).toHaveLength(2);
    expect(env.audios[1]!.play).toHaveBeenCalledOnce();
    expect(internals.activeMedia?.trackId).toBe(next.id);
    expect(internals.currentBuffer).toBeNull();
    expect(engine.getSnapshot().isPlaying).toBe(true);
  });

  it("cancels pre-roll before refreshing an expired stream ticket on seek", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("ticket-preroll-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("ticket-preroll-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(next.id, new ArrayBuffer(4));
    const issueStreamTicket = vi
      .fn()
      .mockResolvedValueOnce({ ticket: "st_expired", expiresAtMs: 0 })
      .mockResolvedValueOnce({ ticket: "st_fresh", expiresAtMs: 4_102_444_800_000 });
    const streamUrl = (item: Track) =>
      item.id === current.id
        ? `https://remote.example/api/tracks/${current.id}/stream`
        : `/api/tracks/${item.id}/stream`;
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn(), streamUrl, undefined, {
      issueStreamTicket,
    });
    const internals = engine as unknown as {
      activeMedia: { readonly trackId: TrackId } | null;
      scheduled: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(issueStreamTicket).toHaveBeenCalledTimes(1);
    expect(internals.activeMedia?.trackId).toBe(current.id);
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    const handoffSource = env.sources[0]!;
    const handoffGain = env.gains[1]!;

    engine.seekTo(5_000);
    expect(handoffSource.stop).toHaveBeenCalledOnce();
    expect(handoffSource.disconnect).toHaveBeenCalled();
    expect(handoffGain.disconnect).toHaveBeenCalled();
    expect(internals.scheduled).toBeNull();
    await flushMicrotasks();
    expect(issueStreamTicket).toHaveBeenCalledTimes(2);
    expect(env.audios[0]!.src).toContain("ticket=st_fresh");
    expect(env.audios[0]!.currentTime).toBe(5);
    expect(engine.getSnapshot().isPlaying).toBe(true);
  });

  it("recovers pre-roll after a Safari-style interrupted AudioContext statechange", async () => {
    vi.useFakeTimers();
    let resumeMode: "reject" | "run" = "reject";
    let env!: ReturnType<typeof createHandoffHarness>;
    env = createHandoffHarness({
      durationSec: 10,
      initialState: "running",
      resume: () => {
        if (resumeMode === "run") {
          env.state.value = "running";
          return Promise.resolve();
        }
        return Promise.reject(new Error("AudioContext interrupted"));
      },
    });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("interrupt-recover-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("interrupt-recover-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as { contextResumeBlocked: boolean };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.emitContextState("interrupted");
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    expect(env.resume).toHaveBeenCalledOnce();
    await flushMicrotasks();
    expect(internals.contextResumeBlocked).toBe(true);
    expect(env.sources).toHaveLength(0);

    resumeMode = "run";
    env.emitContextState("suspended");
    env.emitContextState("running");
    await vi.advanceTimersByTimeAsync(1);
    expect(internals.contextResumeBlocked).toBe(false);
    expect(env.sources).toHaveLength(1);
    expect(env.sources[0]!.start).toHaveBeenCalledWith(9.88);
  });

  it("falls back to media when an interrupted AudioContext resume never reaches running", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({
      durationSec: 10,
      initialState: "interrupted",
      resume: () => Promise.resolve(),
    });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("interrupted-fallback-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("interrupted-fallback-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      activeMedia: { readonly trackId: TrackId } | null;
      currentBuffer: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 10;
    env.audios[0]!.ended = true;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(env.resume).toHaveBeenCalledOnce();
    expect(env.sources).toHaveLength(0);
    expect(env.audios).toHaveLength(2);
    expect(env.audios[1]!.play).toHaveBeenCalledOnce();
    expect(internals.activeMedia?.trackId).toBe(next.id);
    expect(internals.currentBuffer).toBeNull();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().errorMessage).toBeNull();
  });

  it("recreates a closed AudioContext and plays an armed transition on the new context", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("closed-context-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("closed-context-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance);
    const internals = engine as unknown as {
      activeMedia: unknown;
      currentBuffer: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(env.getContextCreations()).toBe(1);
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);

    env.emitContextState("closed");
    env.audios[0]!.currentTime = 10;
    env.audios[0]!.ended = true;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(env.getContextCreations()).toBe(2);
    expect(env.sources.at(-1)?.start).toHaveBeenCalledWith(0, 0);
    expect(internals.activeMedia).toBeNull();
    expect(internals.currentBuffer).not.toBeNull();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().errorMessage).toBeNull();
  });

  it("uses webkitAudioContext when AudioContext is unavailable", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "suspended" });
    vi.stubGlobal("AudioContext", undefined);
    vi.stubGlobal("webkitAudioContext", env.Context);
    const cache = new OpfsAudioCache();
    const cold: Track = {
      ...track,
      id: tid("webkit-context-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(cold.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(cold, undefined, 0, { userGesture: true });
    expect(env.getContextCreations()).toBe(1);
    expect(env.resume).toHaveBeenCalledOnce();
    expect(env.audios).toHaveLength(1);
    expect(env.audios[0]!.play).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().errorMessage).toBeNull();
  });

  it("falls back to media playback when no AudioContext constructor exists", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    vi.stubGlobal("AudioContext", undefined);
    vi.stubGlobal("webkitAudioContext", undefined);
    const cache = new OpfsAudioCache();
    const cold: Track = {
      ...track,
      id: tid("no-context-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(cold.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(cold, undefined, 0, { userGesture: true });
    expect(env.getContextCreations()).toBe(0);
    expect(env.audios).toHaveLength(1);
    expect(env.audios[0]!.play).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(engine.getSnapshot().errorMessage).toBeNull();
  });

  it("handles partial Media Session APIs without MediaMetadata or action handlers", async () => {
    vi.useFakeTimers();
    createHandoffHarness({ durationSec: 10, initialState: "running" });
    vi.stubGlobal("MediaMetadata", undefined);
    const mediaSession = { metadata: null as unknown, playbackState: "none" };
    vi.stubGlobal("navigator", {
      mediaSession,
      connection: { type: "wifi" },
      maxTouchPoints: 0,
    });
    const cache = new OpfsAudioCache();
    const cold: Track = {
      ...track,
      id: tid("partial-media-session-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(cold.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    expect(() =>
      engine.registerMediaSessionHandlers({
        onPlay: vi.fn(),
        onPause: vi.fn(),
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onSeek: vi.fn(),
      }),
    ).not.toThrow();
    await engine.loadAndPlay(cold);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(mediaSession.playbackState).toBe("playing");
    expect(mediaSession.metadata).toBeNull();
    engine.pause();
    expect(mediaSession.playbackState).toBe("paused");
  });

  it("ignores MediaMetadata constructor failures while updating playback state", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    vi.stubGlobal(
      "MediaMetadata",
      class {
        readonly title = "";
        constructor() {
          throw new Error("MediaMetadata unsupported");
        }
      },
    );
    const mediaSession = { metadata: null as unknown, playbackState: "none" };
    vi.stubGlobal("navigator", {
      mediaSession,
      connection: { type: "wifi" },
      maxTouchPoints: 0,
    });
    const cache = new OpfsAudioCache();
    const cold: Track = {
      ...track,
      id: tid("media-metadata-throw-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(cold.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(cold);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(mediaSession.metadata).toBeNull();
    expect(mediaSession.playbackState).toBe("playing");
    expect(env.audios).toHaveLength(1);
  });

  it("refreshes Media Session artwork only when the resolved cover source changes", async () => {
    vi.useFakeTimers();
    createHandoffHarness({ durationSec: 10, initialState: "running" });
    const metadataCalls: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "MediaMetadata",
      vi.fn(function (init: Record<string, unknown>) {
        metadataCalls.push(init);
        return init;
      }),
    );
    const mediaSession = { metadata: null as unknown, playbackState: "none" };
    vi.stubGlobal("navigator", {
      mediaSession,
      connection: { type: "wifi" },
      maxTouchPoints: 0,
    });
    const cache = new OpfsAudioCache();
    const cold: Track = {
      ...track,
      id: tid("refresh-media-session-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(cold.id, new ArrayBuffer(4));
    let coverSrc = "/api/covers/a?w=512";
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn(), undefined, undefined, {
      resolveCoverUrl: () => coverSrc,
    });
    await engine.loadAndPlay(cold);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    metadataCalls.length = 0;

    engine.refreshMediaSession();
    expect(metadataCalls).toHaveLength(0);
    coverSrc = "/api/covers/b?w=512";
    engine.refreshMediaSession();
    expect(metadataCalls).toHaveLength(1);
    expect(metadataCalls[0]?.artwork).toEqual([{ src: "/api/covers/b?w=512", sizes: "512x512" }]);
    engine.refreshMediaSession();
    expect(metadataCalls).toHaveLength(1);
  });

  it("maps cached codec MIME types with a safe unknown-codec fallback", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const blobTypes: Array<string | undefined> = [];
    const OriginalBlob = globalThis.Blob;
    class SpyBlob extends OriginalBlob {
      constructor(parts?: Array<BlobPart>, options?: BlobPropertyBag) {
        super(parts, options);
        blobTypes.push(options?.type);
      }
    }
    vi.stubGlobal("Blob", SpyBlob);
    const cache = new OpfsAudioCache();
    const cases: Array<[string, string]> = [
      ["flac", "audio/flac"],
      ["opus", "audio/ogg"],
      ["aac", "audio/mp4"],
      ["alac", "audio/mp4"],
      ["mp3", "audio/mpeg"],
      ["wav", "audio/wav"],
      ["ogg", "application/octet-stream"],
    ];
    for (const [index, [codec, expectedType]] of cases.entries()) {
      const id = tid(`codec-mime-${index}`);
      await cache.write(id, new ArrayBuffer(4));
      const codecTrack: Track = {
        ...track,
        id,
        durationMs: 10_000,
        codec: codec as Track["codec"],
      };
      const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
      await engine.loadAndPlay(codecTrack);
      expect(blobTypes.at(-1)).toBe(expectedType);
      expect(engine.getSnapshot().isPlaying).toBe(true);
      engine.pause();
      engine.reset();
    }
    expect(env.audios.length).toBeGreaterThanOrEqual(cases.length);
  });

  it("falls back to WebAudio decode when the media element cannot play the codec MIME type", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const documentWithProbe = env.documentStub as typeof env.documentStub & {
      createElement?: (tagName: string) => unknown;
    };
    documentWithProbe.createElement = (tagName) =>
      tagName === "audio"
        ? {
            canPlayType: (mime: string) => (mime === "audio/ogg" ? "" : "probably"),
          }
        : {};
    vi.stubGlobal("document", documentWithProbe);
    const cache = new OpfsAudioCache();
    const opusTrack: Track = {
      ...track,
      id: tid("unsupported-media-codec"),
      durationMs: 10_000,
      sizeBytes: 4,
      codec: "opus",
    };
    await cache.write(opusTrack.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(opusTrack);
    await flushMicrotasks();
    expect(env.audios).toHaveLength(0);
    expect(env.decodeSpy).toHaveBeenCalledOnce();
    expect(env.sources).toHaveLength(1);
    expect(env.sources[0]!.start).toHaveBeenCalledWith(0, 0);
    expect(engine.getSnapshot().isPlaying).toBe(true);
  });

  it("keeps cached next tracks on decoded lookahead under severe downlink estimates", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    vi.stubGlobal("navigator", {
      connection: { type: "wifi", downlink: 0.1 },
      maxTouchPoints: 0,
    });
    vi.stubGlobal("location", { hostname: "grace.test", href: "http://grace.test/" });
    const fetchMock = vi.fn(
      async () =>
        new Response(new ArrayBuffer(4), {
          headers: { "content-length": "4" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("cached-congestion-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("cached-congestion-b"),
      durationMs: 10_000,
      sizeBytes: 100_000,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const internals = engine as unknown as {
      nextBuffer: unknown;
      nextMedia: unknown;
    };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(env.decodeSpy).toHaveBeenCalledOnce();
    expect(internals.nextBuffer).not.toBeNull();
    expect(internals.nextMedia).toBeNull();
    expect(env.audios).toHaveLength(1);
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
  });

  it("supports disabling media handoff crossfade as an overlap kill switch", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("kill-switch-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("kill-switch-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    let engine!: WebAudioEngine;
    const onEndedAdvance = vi.fn(() => {
      void engine.loadAndPlay(next);
    });
    engine = new WebAudioEngine(cache, vi.fn(), onEndedAdvance, undefined, undefined, {
      mediaHandoffCrossfade: false,
    });
    const internals = engine as unknown as { scheduled: unknown };
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.88;
    env.ctxTime.value = 9.88;
    await vi.advanceTimersByTimeAsync(9_880);
    expect(env.sources).toHaveLength(0);
    expect(internals.scheduled).toBeNull();
    expect(env.gains.some((gain) => gain.gain.linearRampToValueAtTime.mock.calls.length > 0)).toBe(
      false,
    );

    env.audios[0]!.currentTime = 10;
    env.audios[0]!.ended = true;
    env.audios[0]!.dispatch("ended");
    await flushMicrotasks();
    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(env.sources).toHaveLength(1);
    expect(env.sources[0]!.start).toHaveBeenCalledWith(0, 0);
    expect(env.decodeSpy).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(true);
  });

  it("honors a configured media handoff preroll duration", async () => {
    vi.useFakeTimers();
    const env = createHandoffHarness({ durationSec: 10, initialState: "running" });
    const cache = new OpfsAudioCache();
    const current: Track = {
      ...track,
      id: tid("custom-preroll-a"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    const next: Track = {
      ...track,
      id: tid("custom-preroll-b"),
      durationMs: 10_000,
      sizeBytes: 4,
    };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn(), undefined, undefined, {
      mediaHandoffPrerollMs: 40,
    });
    await engine.loadAndPlay(current, next);
    await flushMicrotasks();
    env.audios[0]!.currentTime = 9.96;
    env.ctxTime.value = 9.96;
    await vi.advanceTimersByTimeAsync(9_959);
    expect(env.sources).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.sources).toHaveLength(1);
    expect(env.sources[0]!.start).toHaveBeenCalledWith(9.96);
  });
});

describe("WebAudioEngine decode sample-rate selection", () => {
  const createEngine = () => new WebAudioEngine(new OpfsAudioCache(), vi.fn(), vi.fn());
  const decodeTrackAudio = (
    engine: WebAudioEngine,
    ctx: AudioContext,
    trackInput: Track,
    raw: ArrayBuffer,
  ) =>
    (
      engine as unknown as {
        decodeTrackAudio: (
          ctx: AudioContext,
          trackInput: Track,
          raw: ArrayBuffer,
        ) => Promise<AudioBuffer>;
      }
    ).decodeTrackAudio(ctx, trackInput, raw);

  it("decodes 44.1 kHz FLAC with an offline 44.1 kHz context and returns it for 48 kHz playback", async () => {
    const result = {
      duration: 2,
      length: 4,
      numberOfChannels: 2,
      sampleRate: 44_100,
    } as unknown as AudioBuffer;
    const offlineDecode = vi.fn(async () => result);
    const ctorArgs: Array<Array<number>> = [];
    class OfflineAudioContext {
      constructor(channels: number, length: number, sampleRate: number) {
        ctorArgs.push([channels, length, sampleRate]);
      }
      decodeAudioData = offlineDecode;
    }
    vi.stubGlobal("OfflineAudioContext", OfflineAudioContext);
    const mainDecode = vi.fn(async () => ({
      duration: 2,
      length: 4,
      numberOfChannels: 2,
      sampleRate: 48_000,
    }));
    const ctx = {
      sampleRate: 48_000,
      decodeAudioData: mainDecode,
    } as unknown as AudioContext;
    const raw = new ArrayBuffer(8);
    const buffer = await decodeTrackAudio(
      createEngine(),
      ctx,
      { ...track, codec: "flac", sampleRateHz: 44_100 },
      raw,
    );
    expect(ctorArgs).toEqual([[2, 1, 44_100]]);
    expect(offlineDecode).toHaveBeenCalledWith(raw);
    expect(mainDecode).not.toHaveBeenCalled();
    expect(buffer).toBe(result);
  });

  it("uses the playback context for 48 kHz FLAC, 48 kHz Opus, and missing sampleRateHz", async () => {
    const mainDecode = vi.fn(async () => ({
      duration: 1,
      length: 4,
      numberOfChannels: 2,
      sampleRate: 48_000,
    }));
    const offlineCtor = vi.fn();
    class OfflineAudioContext {
      constructor() {
        offlineCtor();
      }
      decodeAudioData = vi.fn();
    }
    vi.stubGlobal("OfflineAudioContext", OfflineAudioContext);
    const ctx = {
      sampleRate: 48_000,
      decodeAudioData: mainDecode,
    } as unknown as AudioContext;
    const engine = createEngine();
    await decodeTrackAudio(
      engine,
      ctx,
      { ...track, codec: "flac", sampleRateHz: 48_000 },
      new ArrayBuffer(4),
    );
    await decodeTrackAudio(
      engine,
      ctx,
      { ...track, codec: "opus", sampleRateHz: 44_100 },
      new ArrayBuffer(4),
    );
    await decodeTrackAudio(engine, ctx, { ...track, codec: "flac" }, new ArrayBuffer(4));
    expect(mainDecode).toHaveBeenCalledTimes(3);
    expect(offlineCtor).not.toHaveBeenCalled();
  });

  it("decodes Opus with an offline 48 kHz context when playback runs at 44.1 kHz", async () => {
    const result = {
      duration: 2,
      length: 4,
      numberOfChannels: 2,
      sampleRate: 48_000,
    } as unknown as AudioBuffer;
    const offlineDecode = vi.fn(async () => result);
    const rates: Array<number> = [];
    class OfflineAudioContext {
      constructor(_channels: number, _length: number, sampleRate: number) {
        rates.push(sampleRate);
      }
      decodeAudioData = offlineDecode;
    }
    vi.stubGlobal("OfflineAudioContext", OfflineAudioContext);
    const mainDecode = vi.fn(async () => ({
      duration: 2,
      length: 4,
      numberOfChannels: 2,
      sampleRate: 44_100,
    }));
    const ctx = {
      sampleRate: 44_100,
      decodeAudioData: mainDecode,
    } as unknown as AudioContext;
    const buffer = await decodeTrackAudio(
      createEngine(),
      ctx,
      { ...track, codec: "opus", sampleRateHz: 44_100 },
      new ArrayBuffer(4),
    );
    expect(rates).toEqual([48_000]);
    expect(offlineDecode).toHaveBeenCalledOnce();
    expect(mainDecode).not.toHaveBeenCalled();
    expect(buffer).toBe(result);
  });

  it("falls back to the playback context when OfflineAudioContext is missing or fails", async () => {
    const mainDecode = vi.fn(async () => ({
      duration: 1,
      length: 4,
      numberOfChannels: 2,
      sampleRate: 48_000,
    }));
    const ctx = {
      sampleRate: 48_000,
      decodeAudioData: mainDecode,
    } as unknown as AudioContext;
    const engine = createEngine();
    vi.stubGlobal("OfflineAudioContext", undefined);
    vi.stubGlobal("webkitOfflineAudioContext", undefined);
    await decodeTrackAudio(
      engine,
      ctx,
      { ...track, codec: "flac", sampleRateHz: 44_100 },
      new ArrayBuffer(4),
    );
    expect(mainDecode).toHaveBeenCalledTimes(1);
    const throwingCtor = vi.fn();
    class ThrowingOfflineAudioContext {
      decodeAudioData = vi.fn();
      constructor() {
        throwingCtor();
        throw new Error("OfflineAudioContext unsupported");
      }
    }
    vi.stubGlobal("OfflineAudioContext", ThrowingOfflineAudioContext);
    await decodeTrackAudio(
      engine,
      ctx,
      { ...track, codec: "flac", sampleRateHz: 44_100 },
      new ArrayBuffer(4),
    );
    expect(mainDecode).toHaveBeenCalledTimes(2);
    expect(throwingCtor).toHaveBeenCalledOnce();
    const rejectedDecode = vi.fn(async () => {
      throw new Error("offline decode failed");
    });
    class RejectingOfflineAudioContext {
      decodeAudioData = rejectedDecode;
    }
    vi.stubGlobal("OfflineAudioContext", RejectingOfflineAudioContext);
    await decodeTrackAudio(
      engine,
      ctx,
      { ...track, codec: "flac", sampleRateHz: 44_100 },
      new ArrayBuffer(4),
    );
    expect(mainDecode).toHaveBeenCalledTimes(3);
    expect(rejectedDecode).toHaveBeenCalledOnce();
  });

  it("uses webkitOfflineAudioContext when OfflineAudioContext is unavailable", async () => {
    vi.stubGlobal("OfflineAudioContext", undefined);
    const result = {
      duration: 2,
      length: 4,
      numberOfChannels: 2,
      sampleRate: 44_100,
    } as unknown as AudioBuffer;
    const offlineDecode = vi.fn(async () => result);
    const rates: Array<number> = [];
    class WebkitOfflineAudioContext {
      constructor(_channels: number, _length: number, sampleRate: number) {
        rates.push(sampleRate);
      }
      decodeAudioData = offlineDecode;
    }
    vi.stubGlobal("webkitOfflineAudioContext", WebkitOfflineAudioContext);
    const mainDecode = vi.fn(async () => ({
      duration: 2,
      length: 4,
      numberOfChannels: 2,
      sampleRate: 48_000,
    }));
    const ctx = {
      sampleRate: 48_000,
      decodeAudioData: mainDecode,
    } as unknown as AudioContext;
    const buffer = await decodeTrackAudio(
      createEngine(),
      ctx,
      { ...track, codec: "flac", sampleRateHz: 44_100 },
      new ArrayBuffer(4),
    );
    expect(rates).toEqual([44_100]);
    expect(offlineDecode).toHaveBeenCalledOnce();
    expect(mainDecode).not.toHaveBeenCalled();
    expect(buffer).toBe(result);
  });
});

describe("GracePlayerStore sleep timer and paused queue edits", () => {
  const setupStoreEnv = () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        localMap.set(k, v);
      },
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    });
    const docListeners = new Map<string, Array<() => void>>();
    const doc = {
      hidden: true,
      addEventListener: (event: string, cb: () => void) => {
        const list = docListeners.get(event) ?? [];
        list.push(cb);
        docListeners.set(event, list);
      },
    };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
    vi.stubGlobal(
      "WebSocket",
      class {
        static OPEN = 1;
        readyState = 1;
        addEventListener = vi.fn();
        send = vi.fn();
        close = vi.fn();
      },
    );
    vi.stubGlobal("caches", {
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
      match: async () => undefined,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({})),
    );
    class Context {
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
    vi.stubGlobal("AudioContext", Context);
    return {
      localMap,
      doc,
      emitVisibility: () => {
        for (const cb of docListeners.get("visibilitychange") ?? []) cb();
      },
    };
  };

  it("keeps playback paused when deleting the current track from a paused queue", async () => {
    setupStoreEnv();
    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    const t1: Track = { ...track, id: tid("t1"), title: "First" };
    const t2: Track = { ...track, id: tid("t2"), title: "Second" };
    await store.playFromList([t1, t2], 0, "Queue");
    expect(store.getSnapshot().audio.isPlaying).toBe(true);
    store.togglePlay();
    expect(store.getSnapshot().audio.isPlaying).toBe(false);
    store.removeFromQueue(0);
    await Promise.resolve();
    expect(store.getSnapshot().currentTrack?.id).toBe(t2.id);
    expect(store.getSnapshot().audio.isPlaying).toBe(false);
    unsub();
  });

  it("replaces every queued YouTube copy with the imported FLAC and keeps the active slot", async () => {
    setupStoreEnv();
    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    const youtubeTrack: Track = {
      ...track,
      id: tid("yt_dQw4w9WgXcQ"),
      title: "YouTube version",
      durationMs: 120_000,
    };
    const nextTrack: Track = { ...track, id: tid("next"), title: "Next" };
    const importedTrack: Track = {
      ...track,
      id: tid("trk_imported"),
      title: "Lossless version",
      durationMs: 120_000,
      codec: "flac",
    };

    await store.playFromList([youtubeTrack, nextTrack, youtubeTrack], 2, "YouTube");
    expect(store.getSnapshot().audio.isPlaying).toBe(true);
    const replaced = await store.replaceQueuedTrack(youtubeTrack.id, importedTrack);

    expect(replaced).toBe(true);
    expect(store.getSnapshot().queue.map((item) => item.id)).toEqual([
      importedTrack.id,
      nextTrack.id,
      importedTrack.id,
    ]);
    expect(store.getSnapshot().queueIndex).toBe(2);
    expect(store.getSnapshot().currentTrack?.id).toBe(importedTrack.id);
    expect(store.getSnapshot().audio.isPlaying).toBe(true);
    unsub();
  });

  it("maintains sleepTimerMinutes, persists deadline, and pauses on visibility wakeup after expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { localMap, doc, emitVisibility } = setupStoreEnv();
    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await store.playFromList([track], 0, "Queue");
    store.setSleepTimer(15);
    expect(store.getSnapshot().sleepTimerMode).toBe("countdown");
    expect(store.getSnapshot().sleepTimerMinutes).toBe(15);
    expect(store.getSnapshot().sleepDeadlineMs).toBe(1_000_000 + 15 * 60_000);
    expect(localMap.get("grace.sleepTimer.v1")).toContain('"minutes":15');

    const reloaded = new GracePlayerStore();
    const unsubReloaded = reloaded.subscribe(() => {});
    expect(reloaded.getSnapshot().sleepTimerMode).toBe("countdown");
    expect(reloaded.getSnapshot().sleepTimerMinutes).toBe(15);
    expect(reloaded.getSnapshot().sleepDeadlineMs).toBe(1_000_000 + 15 * 60_000);
    unsubReloaded();

    vi.setSystemTime(1_000_000 + 16 * 60_000);
    doc.hidden = false;
    emitVisibility();
    expect(store.getSnapshot().audio.isPlaying).toBe(false);
    expect(store.getSnapshot().sleepTimerMode).toBe("off");
    expect(store.getSnapshot().sleepTimerMinutes).toBeNull();
    expect(store.getSnapshot().sleepDeadlineMs).toBeNull();
    expect(localMap.has("grace.sleepTimer.v1")).toBe(false);
    unsub();
  });

  it("loads pinned offline lyrics in GracePlayerStore after streaming cache clear", async () => {
    const { localMap: _localMap } = setupStoreEnv();
    const stores = new Map<string, Map<string, Response>>();
    const getStore = (name: string) => {
      let s = stores.get(name);
      if (!s) {
        s = new Map();
        stores.set(name, s);
      }
      return s;
    };
    vi.stubGlobal("caches", {
      match: async (key: string, opts?: { readonly cacheName?: string }) =>
        opts?.cacheName ? getStore(opts.cacheName).get(key)?.clone() : undefined,
      open: async (name: string) => {
        const s = getStore(name);
        return {
          keys: async () =>
            [...s.keys()].map((path) => ({ url: new URL(path, "https://grace.test").href })),
          match: async (key: string) => s.get(key)?.clone(),
          put: async (key: string, value: Response) => s.set(key, value),
          delete: async (key: string) => s.delete(key),
        };
      },
    });
    const lyrics: LyricsDocument = {
      trackId: track.id,
      format: "lrc",
      lines: [{ voice: "lead", startMs: 0, endMs: 1000, text: "offline line", words: [] }],
    };
    const pinnedTrack: Track = { ...track, hasLyrics: true };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/lyrics")
          ? Response.json(lyrics)
          : new Response(new Uint8Array([1, 2, 3, 4])),
      ),
    );
    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await store.togglePin(pinnedTrack);
    await store.clearOfflineCache();
    unsub();

    vi.stubGlobal("fetch", async () => {
      throw new Error("Offline");
    });
    const reloaded = new GracePlayerStore();
    const unsubReloaded = reloaded.subscribe(() => {});
    await reloaded.playFromList([pinnedTrack], 0, "Pins");
    await Promise.resolve();
    expect(reloaded.getSnapshot().lyrics).toEqual(lyrics);
    unsubReloaded();
  });
});

describe("Wave 2 Round 2 fixes", () => {
  const createMockAudioClass = () => {
    const instances: Array<{
      src: string;
      preload: string;
      volume: number;
      playbackRate: number;
      currentTime: number;
      duration: number;
      readyState: number;
      listeners: Map<string, Set<() => void>>;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      dispatch: (event: string) => void;
    }> = [];
    class MockAudio {
      src = "";
      preload = "";
      volume = 1;
      playbackRate = 1;
      currentTime = 0;
      duration = 300;
      readyState = 1;
      listeners = new Map<string, Set<() => void>>();
      play = vi.fn(async () => undefined);
      pause = vi.fn();
      load = vi.fn();
      removeAttribute = vi.fn();
      addEventListener = vi.fn((event: string, cb: () => void) => {
        let set = this.listeners.get(event);
        if (!set) {
          set = new Set();
          this.listeners.set(event, set);
        }
        set.add(cb);
      });
      removeEventListener = vi.fn((event: string, cb: () => void) => {
        this.listeners.get(event)?.delete(cb);
      });
      dispatch(event: string) {
        for (const cb of Array.from(this.listeners.get(event) ?? [])) cb();
      }
      constructor() {
        instances.push(this);
      }
    }
    return { MockAudio, instances };
  };

  it("fires fallback onEnded after pause and resume and drops PlaybackClock timers to zero", async () => {
    vi.useFakeTimers();
    const { MockAudio, instances } = createMockAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("document", { hidden: false });

    const onEndedAdvance = vi.fn();
    const engine = new WebAudioEngine(
      new OpfsAudioCache(),
      () => {
        clock.refresh();
      },
      onEndedAdvance,
    );
    const clock = new PlaybackClock(() => ({
      isPlaying: engine.getSnapshot().isPlaying,
      appVisible: true,
      positionMs: engine.getPositionMs(),
      playbackRate: 1,
      lyricsOffsetMs: 0,
      lyrics: null,
    }));
    const unsubClock = clock.subscribeClock("timeline")(() => {});

    const largeTrack: Track = { ...track, id: tid("fallback-resume"), durationMs: 300_000 };
    await engine.loadAndPlay(largeTrack);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    engine.pause();
    expect(engine.getSnapshot().isPlaying).toBe(false);
    engine.resume();
    expect(engine.getSnapshot().isPlaying).toBe(true);

    const media = instances[0]!;
    media.currentTime = 300;
    media.dispatch("ended");

    expect(onEndedAdvance).toHaveBeenCalledOnce();
    expect(engine.getSnapshot().isPlaying).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    unsubClock();
  });

  it("suspends running AudioContext when startMediaFallback runs", async () => {
    vi.useFakeTimers();
    const suspend = vi.fn();
    class Context {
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
      async suspend() {
        this.state = "suspended";
        suspend();
      }
      async resume() {
        this.state = "running";
      }
    }
    const { MockAudio } = createMockAudioClass();
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("navigator", { maxTouchPoints: 5 });

    const cache = new OpfsAudioCache();
    await cache.write(track.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(track, undefined, 0, { userGesture: true });

    const largeTrack: Track = { ...track, id: tid("large-suspend"), durationMs: 300_000 };
    await engine.loadAndPlay(largeTrack);
    expect(suspend).toHaveBeenCalled();
  });

  it("uses 64 MiB PCM budget on desktop (maxTouchPoints === 0) and 48 MiB on mobile for decoded lookahead", async () => {
    vi.useFakeTimers();
    const decodeAudioData = vi.fn(async () => ({ duration: 300, length: 4, numberOfChannels: 2 }));
    class Context {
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
      decodeAudioData = decodeAudioData;
      async suspend() {}
      async resume() {}
    }
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:grace-budget"),
      revokeObjectURL: vi.fn(),
    });

    const prelude: Track = { ...track, id: tid("budget-prelude"), durationMs: 2_000, sizeBytes: 4 };
    const song150s: Track = {
      ...track,
      id: tid("five-min"),
      durationMs: 150_000,
      sizeBytes: 4,
    };
    const cache = new OpfsAudioCache();
    await cache.write(prelude.id, new ArrayBuffer(4));
    await cache.write(song150s.id, new ArrayBuffer(4));

    vi.stubGlobal("navigator", { maxTouchPoints: 0, connection: { type: "wifi" } });
    const desktop = createMockAudioClass();
    vi.stubGlobal("Audio", desktop.MockAudio);
    const desktopEngine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await desktopEngine.loadAndPlay(prelude, song150s);
    expect(decodeAudioData).not.toHaveBeenCalled();
    expect(desktop.instances).toHaveLength(1);
    desktop.instances[0]!.duration = 2;
    desktop.instances[0]!.dispatch("loadedmetadata");
    for (let i = 0; i < 24; i += 1) await Promise.resolve();
    expect(decodeAudioData).toHaveBeenCalledOnce();
    expect(desktopEngine.getSnapshot().gaplessArmedTrackId).toBe(song150s.id);
    expect((desktopEngine as unknown as { nextBuffer: unknown }).nextBuffer).not.toBeNull();
    desktopEngine.reset();

    vi.stubGlobal("navigator", { maxTouchPoints: 5, connection: { type: "wifi" } });
    const mobile = createMockAudioClass();
    vi.stubGlobal("Audio", mobile.MockAudio);
    const mobileEngine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await mobileEngine.loadAndPlay(prelude, song150s);
    mobile.instances[0]!.duration = 2;
    mobile.instances[0]!.dispatch("loadedmetadata");
    for (let i = 0; i < 24; i += 1) await Promise.resolve();
    expect(decodeAudioData).toHaveBeenCalledOnce();
    expect(mobileEngine.getSnapshot().gaplessArmedTrackId).toBe(song150s.id);
    expect(
      (mobileEngine as unknown as { nextMedia: { readonly trackId: TrackId } | null }).nextMedia
        ?.trackId,
    ).toBe(song150s.id);
    expect(mobile.instances).toHaveLength(2);
  });

  it("delays lookahead at t = 0s, cancels on pause, and uses metadata preload before commit", async () => {
    vi.useFakeTimers();
    class Context {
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
        return { duration: 180, length: 4, numberOfChannels: 2 };
      }
      async suspend() {}
      async resume() {}
    }
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal("navigator", { connection: { type: "wifi" }, maxTouchPoints: 0 });

    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(new ArrayBuffer(4), { headers: { "content-length": "4" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const cache = new OpfsAudioCache();
    const longTrack: Track = { ...track, id: tid("long-1"), durationMs: 180_000 };
    const nextTrack: Track = { ...track, id: tid("next-2"), durationMs: 180_000 };
    await cache.write(longTrack.id, new ArrayBuffer(4));

    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(longTrack, nextTrack);
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(14_999);
    expect(fetchMock).not.toHaveBeenCalled();

    engine.pause();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchMock).not.toHaveBeenCalled();

    engine.resume();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/tracks/next-2/stream");

    const { MockAudio, instances } = createMockAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("navigator", { connection: { type: "wifi" }, maxTouchPoints: 5 });
    const hugeNext: Track = {
      ...track,
      id: tid("huge-next"),
      durationMs: 300_000,
      sizeBytes: 1024,
    };
    const mobileEngine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await mobileEngine.loadAndPlay(longTrack, hugeNext);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(instances).toHaveLength(2);
    expect(instances[1]?.preload).toBe("metadata");
    await vi.advanceTimersByTimeAsync(270_000);
    expect(instances[1]?.preload).toBe("auto");
  });

  it("aborts abandoned fetchAndCache on skip and does not block TTFA on OPFS write", async () => {
    const signals: Array<AbortSignal> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Response(new ArrayBuffer(8));
      }),
    );
    class Context {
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
    vi.stubGlobal("AudioContext", Context);

    const cache = new OpfsAudioCache();
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    vi.spyOn(cache, "write").mockImplementation(async () => writeGate);

    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    const p1 = engine.loadAndPlay(track);
    await Promise.resolve();
    await Promise.resolve();
    const second: Track = { ...track, id: tid("skip-2") };
    const p2 = engine.loadAndPlay(second);
    await Promise.all([p1, p2]);

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(engine.getSnapshot().isPlaying).toBe(true);
    releaseWrite();
  });

  it("handles LiveSync Hello/FavoritesUpdated/QueueUpdated with zero HTTP calls, 0ms paused close, and 5s playing grace", () => {
    vi.useFakeTimers();
    const doc = { hidden: false };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);
    const fetchMock = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetchMock);

    const status = vi.fn();
    const favorites = vi.fn();
    const historyEntry = vi.fn();
    const queue = vi.fn();
    const library = vi.fn(async () => undefined);
    let playing = true;

    const sync = new LiveSync(
      {
        status,
        library,
        favorites,
        historyEntry,
        queue,
        isPlaying: () => playing,
      },
      7,
    );
    sync.reconcile();
    expect(sockets).toHaveLength(1);
    const ws = sockets[0]!;

    const qState: PlaybackQueueState = {
      userId: "u1" as PlaybackQueueState["userId"],
      trackIds: [track.id],
      currentIndex: 0,
      positionMs: 0,
      isPlaying: true,
      revision: 3,
      updatedAtMs: 100,
    };
    ws.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 7,
        queue: qState,
      }),
    });
    ws.emit("message", {
      data: JSON.stringify({
        _tag: "FavoritesUpdated",
        trackIds: [track.id],
      }),
    });
    ws.emit("message", {
      data: JSON.stringify({
        _tag: "QueueUpdated",
        queue: { ...qState, revision: 4 },
      }),
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(library).not.toHaveBeenCalled();
    expect(favorites).toHaveBeenCalledWith([track.id], undefined);
    expect(queue).toHaveBeenCalledTimes(2);

    // While playing, hiding starts the 5s grace window instead of closing immediately.
    doc.hidden = true;
    sync.reconcile();
    vi.advanceTimersByTime(4_000);
    expect(ws.close).not.toHaveBeenCalled();

    doc.hidden = false;
    sync.reconcile();
    vi.advanceTimersByTime(10_000);
    expect(ws.close).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);

    doc.hidden = true;
    sync.reconcile();
    vi.advanceTimersByTime(5_000);
    expect(ws.close).toHaveBeenCalledOnce();

    // When paused, hiding closes the socket immediately (0ms).
    playing = false;
    doc.hidden = false;
    sync.reconcile();
    expect(sockets).toHaveLength(2);
    const ws2 = sockets[1]!;
    doc.hidden = true;
    sync.reconcile();
    expect(ws2.close).toHaveBeenCalledOnce();
    sync.dispose();
  });

  it("applies /api/sync/events delta directly when syncCursor > localCursor without extra HTTP endpoints", async () => {
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn();
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    const addedTrack: Track = { ...track, id: tid("delta-1"), title: "Delta Song" };
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith("/api/sync/events?cursor=2")) {
        return Response.json({
          fromCursor: 2,
          cursor: 5,
          serverMaxCursor: 5,
          hasMore: false,
          events: [
            { _tag: "TrackUpserted", cursor: 3, track: addedTrack },
            { _tag: "FavoritesChanged", cursor: 4, userId: "u1", trackIds: [addedTrack.id] },
            {
              _tag: "HistoryChanged",
              cursor: 5,
              userId: "u1",
              entry: {
                trackId: addedTrack.id,
                lastPlayedAtMs: 200,
                lastPositionMs: 1000,
                playCount: 1,
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const library = vi.fn(async () => undefined);
    const libraryDelta = vi.fn(async () => undefined);
    const favorites = vi.fn();
    const historyEntry = vi.fn();
    const queue = vi.fn();
    const onCursor = vi.fn();

    const sync = new LiveSync(
      {
        status: vi.fn(),
        onCursor,
        library,
        libraryDelta,
        favorites,
        historyEntry,
        queue,
      },
      2,
    );
    sync.reconcile();
    const ws = sockets[0]!;
    ws.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 5,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 100,
        },
      }),
    });
    await vi.waitFor(() => expect(onCursor).toHaveBeenCalledWith(5));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(library).not.toHaveBeenCalled();
    expect(libraryDelta).toHaveBeenCalledWith([addedTrack], [], 5);
    expect(favorites).toHaveBeenCalledWith([addedTrack.id]);
    expect(historyEntry).toHaveBeenCalledWith({
      trackId: addedTrack.id,
      lastPlayedAtMs: 200,
      lastPositionMs: 1000,
      playCount: 1,
    });
    sync.dispose();
  });

  it("precomputes folded searchIndex, persists cellularLossless stream URLs, and clears errors", async () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        localMap.set(k, v);
      },
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    });
    vi.stubGlobal("document", { hidden: true, addEventListener: vi.fn() });
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
    vi.stubGlobal("navigator", { connection: { type: "cellular" } });
    vi.stubGlobal("caches", {
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
      match: async () => undefined,
    });

    const vnTrack: Track = {
      ...track,
      id: tid("vn-1"),
      title: "Tiếng Việt",
      album: "Đà Nẵng",
      artist: "Nghệ Sĩ",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/stats") {
          return Response.json({
            syncCursor: 1,
            trackCount: 1,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
          });
        }
        if (url.startsWith("/api/sync?")) {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            hasMore: false,
            upsertedTracks: [vnTrack],
            removedTrackIds: [],
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    expect(store.resolveStreamUrl(vnTrack)).toBe("/api/tracks/vn-1/stream?format=opus&bitrate=160");

    store.setCellularLossless(true);
    expect(localMap.get("grace.cellularLossless.v1")).toBe("true");
    expect(store.resolveStreamUrl(vnTrack)).toBe("/api/tracks/vn-1/stream");

    const reloaded = new GracePlayerStore();
    expect(reloaded.getSnapshot().cellularLossless).toBe(true);

    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    await (store as unknown as { catalog: Catalog }).catalog.refresh();
    expect(store.getSnapshot().searchIndex.get(vnTrack.id)).toBe("tieng viet da nang nghe si");

    store.clearError();
    expect(store.getSnapshot().statusMessage).toBeNull();
    expect(store.getSnapshot().audio.errorMessage).toBeNull();
  });

  it("notifies PlaybackClock timeline subscribers only on whole-second or playing changes", () => {
    vi.useFakeTimers();
    const input = {
      appVisible: true,
      isPlaying: true,
      positionMs: 0,
      playbackRate: 1,
      lyricsOffsetMs: 0,
      lyrics: {
        trackId: track.id,
        format: "ttml" as const,
        lines: [
          {
            voice: "lead" as const,
            startMs: 100,
            endMs: 900,
            text: "one",
            words: [
              { text: "o", startMs: 100, endMs: 400 },
              { text: "ne", startMs: 400, endMs: 900 },
            ],
          },
        ],
      },
    };
    const clock = new PlaybackClock(() => input);
    const timelineTick = vi.fn();
    const lyricsTick = vi.fn();
    const unsubTimeline = clock.subscribeClock("timeline")(timelineTick);
    const unsubLyrics = clock.subscribeClock("lyrics")(lyricsTick);

    input.positionMs = 100;
    vi.advanceTimersByTime(100);
    expect(lyricsTick).toHaveBeenCalledTimes(1);
    expect(timelineTick).not.toHaveBeenCalled();

    input.positionMs = 400;
    vi.advanceTimersByTime(300);
    expect(lyricsTick).toHaveBeenCalledTimes(2);
    expect(timelineTick).not.toHaveBeenCalled();

    input.positionMs = 1_000;
    vi.advanceTimersByTime(600);
    expect(timelineTick).toHaveBeenCalledTimes(1);

    unsubTimeline();
    unsubLyrics();
  });
});

describe("Wave 3 Round 3 fixes", () => {
  it("advances unified Catalog and userSyncCursor on user-only drain so reload fetches zero events", async () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        localMap.set(k, v);
      },
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    });
    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });

    const stores = new Map<string, Map<string, Response>>();
    const getStore = (name: string) => {
      let s = stores.get(name);
      if (!s) {
        s = new Map();
        stores.set(name, s);
      }
      return s;
    };
    vi.stubGlobal("caches", {
      match: async (key: string, opts?: { readonly cacheName?: string }) =>
        opts?.cacheName ? getStore(opts.cacheName).get(key)?.clone() : undefined,
      open: async (name: string) => {
        const s = getStore(name);
        return {
          keys: async () =>
            [...s.keys()].map((path) => ({ url: new URL(path, "https://grace.test").href })),
          match: async (key: string) => s.get(key)?.clone(),
          put: async (key: string, value: Response) => {
            s.set(key, value);
          },
          delete: async (key: string) => s.delete(key),
        };
      },
    });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn();
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith("/api/sync?cursor=0")) {
        return Response.json({
          fromCursor: 0,
          cursor: 2,
          serverMaxCursor: 2,
          hasMore: false,
          upsertedTracks: [track],
          removedTrackIds: [],
        });
      }
      if (url === "/api/favorites") {
        return Response.json({ trackIds: [], favoritedAtMs: {} });
      }
      if (url === "/api/history?limit=24") {
        return Response.json({ entries: [] });
      }
      if (url.startsWith("/api/sync/events?cursor=2")) {
        return Response.json({
          fromCursor: 2,
          cursor: 5,
          serverMaxCursor: 5,
          hasMore: false,
          events: [
            { _tag: "FavoritesChanged", cursor: 3, userId: "u1", trackIds: [track.id] },
            {
              _tag: "HistoryChanged",
              cursor: 4,
              userId: "u1",
              entry: {
                trackId: track.id,
                lastPlayedAtMs: 500,
                lastPositionMs: 1000,
                playCount: 1,
              },
            },
            {
              _tag: "QueueChanged",
              cursor: 5,
              queue: {
                userId: "u1",
                trackIds: [track.id],
                currentIndex: 0,
                positionMs: 0,
                isPlaying: false,
                revision: 2,
                updatedAtMs: 500,
              },
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    const helloQueue: PlaybackQueueState = {
      userId: "u1" as PlaybackQueueState["userId"],
      trackIds: [],
      currentIndex: -1,
      positionMs: 0,
      isPlaying: false,
      revision: 1,
      updatedAtMs: 100,
    };

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 2,
        queue: helloQueue,
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1));

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "LibraryUpdated",
        syncCursor: 5,
      }),
    });
    await vi.waitFor(() => {
      const savedSync = JSON.parse(localMap.get("grace.syncState.v1") ?? "{}") as {
        cursor?: number;
      };
      expect(savedSync.cursor).toBe(5);
    });
    await (store as unknown as { catalog: Catalog }).catalog.ready();
    expect((store as unknown as { catalog: Catalog }).catalog.getCursor()).toBe(5);
    unsub();

    // Simulate page reload: catalog and syncState both restore cursor 5, so Hello at 5 fetches 0 events.
    fetchMock.mockClear();
    const reloaded = new GracePlayerStore();
    const unsubReloaded = reloaded.subscribe(() => {});
    sockets[1]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 5,
        queue: helloQueue,
      }),
    });
    await (reloaded as unknown as { catalog: Catalog }).catalog.ready();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/sync"))).toEqual([]);
    unsubReloaded();
  });

  it("keeps prefetching and LRU-evicting in lookAhead when near maxCacheBytes", async () => {
    vi.stubGlobal("navigator", { connection: { type: "wifi" } });
    vi.stubGlobal("location", { hostname: "192.168.1.100", href: "http://192.168.1.100/" });
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-length": "4" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const cache = new OpfsAudioCache(10);
    const t1: Track = { ...track, id: tid("s1"), sizeBytes: 4 };
    const t2: Track = { ...track, id: tid("s2"), sizeBytes: 4 };
    const t3: Track = { ...track, id: tid("s3"), sizeBytes: 4 };
    const t4: Track = { ...track, id: tid("s4"), sizeBytes: 4 };

    await cache.lookAhead(t1, new AbortController().signal);
    await cache.lookAhead(t2, new AbortController().signal);
    expect(cache.getCachedBytes()).toBe(8);

    // Cache is at 8/10 bytes: adding a 4-byte track must still prefetch and LRU-evict t1.
    const third = await cache.lookAhead(t3, new AbortController().signal);
    expect(third).not.toBeNull();
    expect(cache.isCached(t1.id)).toBe(false);
    expect(cache.isCached(t2.id)).toBe(true);
    expect(cache.isCached(t3.id)).toBe(true);
    expect(cache.getCachedBytes()).toBe(8);

    const fourth = await cache.lookAhead(t4, new AbortController().signal);
    expect(fourth).not.toBeNull();
    expect(cache.isCached(t2.id)).toBe(false);
    expect(cache.isCached(t3.id)).toBe(true);
    expect(cache.isCached(t4.id)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("caches cellular Opus streams in OPFS and uses Opus 160 for public WAN Wi-Fi lookahead", async () => {
    const opusTrack: Track = {
      ...track,
      id: tid("opus-1"),
      sizeBytes: 20_000_000,
      durationMs: 180_000,
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array([5, 6, 7, 8]), {
          headers: { "content-length": "4" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    // Cellular Opus fetch caches under :opus160 and serves replays with 0 network bytes.
    vi.stubGlobal("navigator", { connection: { type: "cellular" } });
    const cache = new OpfsAudioCache(1024);
    const opusUrl = `/api/tracks/${opusTrack.id}/stream?format=opus&bitrate=160`;
    const first = await cache.fetchAndCache(opusTrack.id, undefined, opusUrl);
    expect(new Uint8Array(first)).toEqual(new Uint8Array([5, 6, 7, 8]));
    await vi.waitFor(() => expect(cache.isCached(opusTrack.id, opusUrl)).toBe(true));
    expect(cache.isCached(opusTrack.id)).toBe(false);
    expect(cache.getCachedTrackIds()).toEqual(new Set([opusTrack.id]));

    const replay = await cache.fetchAndCache(opusTrack.id, undefined, opusUrl);
    expect(new Uint8Array(replay)).toEqual(new Uint8Array([5, 6, 7, 8]));
    expect(fetchMock).toHaveBeenCalledOnce();

    // Public WAN Wi-Fi lookahead matches resolveStreamUrl (lossless, no codec mismatch) and skips oversized files.
    expect(isPrivateOrLocalOrigin("music.c-137.me")).toBe(false);
    expect(isPrivateOrLocalOrigin("localhost")).toBe(true);
    expect(isPrivateOrLocalOrigin("127.0.0.1")).toBe(true);
    expect(isPrivateOrLocalOrigin("[::1]")).toBe(true);
    expect(isPrivateOrLocalOrigin("10.0.0.8")).toBe(true);
    expect(isPrivateOrLocalOrigin("192.168.1.100")).toBe(true);
    expect(isPrivateOrLocalOrigin("172.16.4.2")).toBe(true);
    expect(isPrivateOrLocalOrigin("172.32.0.1")).toBe(false);
    expect(isPrivateOrLocalOrigin("100.100.1.2")).toBe(true);
    expect(isPrivateOrLocalOrigin("supercomputer.local")).toBe(true);

    vi.stubGlobal("navigator", { connection: { type: "wifi" } });
    vi.stubGlobal("location", { hostname: "music.c-137.me", href: "https://music.c-137.me/" });
    const oversizedWanTrack: Track = {
      ...track,
      id: tid("wan-big"),
      sizeBytes: 20_000_000,
      durationMs: 60_000,
    };
    const wanTrack: Track = {
      ...track,
      id: tid("wan-2"),
      sizeBytes: 4,
      durationMs: 60_000,
    };
    const wanCache = new OpfsAudioCache(4_000_000);
    fetchMock.mockClear();
    await wanCache.lookAhead(oversizedWanTrack, new AbortController().signal);
    expect(fetchMock).not.toHaveBeenCalled();

    await wanCache.lookAhead(wanTrack, new AbortController().signal);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/tracks/wan-2/stream",
      expect.objectContaining({ signal: expect.any(Object) }),
    );
  });

  it("sets MediaSession artwork to ?w=512 with no hardcoded image/png type", async () => {
    const metadataCalls: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "MediaMetadata",
      vi.fn(function (init: Record<string, unknown>) {
        metadataCalls.push(init);
        return init;
      }),
    );
    vi.stubGlobal("navigator", {
      mediaSession: {
        metadata: null,
        playbackState: "none",
        setActionHandler: vi.fn(),
      },
    });
    class Context {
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
    vi.stubGlobal("AudioContext", Context);

    const cache = new OpfsAudioCache();
    const coverTrack: Track = { ...track, id: tid("ms-1"), coverHash: "abc/123" };
    await cache.write(coverTrack.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(coverTrack);

    const latest = metadataCalls.at(-1) as { artwork?: Array<Record<string, unknown>> };
    expect(latest.artwork).toEqual([{ src: "/api/covers/abc%2F123?w=512", sizes: "512x512" }]);
    expect("type" in (latest.artwork?.[0] ?? {})).toBe(false);
  });

  it("pauses LiveSync reconnect while offline, resumes on online, applies jitter, and batches history writes", async () => {
    expect(jitteredReconnectDelayMs(0, 0)).toBe(800);
    expect(jitteredReconnectDelayMs(0, 0.5)).toBe(1000);
    expect(jitteredReconnectDelayMs(0, 1)).toBe(1200);
    expect(jitteredReconnectDelayMs(6, 0.5)).toBe(60_000);

    vi.useFakeTimers();
    const doc = { hidden: false };
    const winListeners = new Map<string, Set<() => void>>();
    const nav = { onLine: false };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("navigator", nav);
    vi.stubGlobal("window", {
      addEventListener: (event: string, cb: () => void) => {
        let set = winListeners.get(event);
        if (!set) {
          set = new Set();
          winListeners.set(event, set);
        }
        set.add(cb);
      },
      removeEventListener: (event: string, cb: () => void) => {
        winListeners.get(event)?.delete(cb);
      },
    });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    const status = vi.fn();
    const sync = new LiveSync(
      {
        status,
        library: vi.fn(async () => undefined),
        favorites: vi.fn(),
        historyEntry: vi.fn(),
        queue: vi.fn(),
      },
      0,
    );
    sync.reconcile();
    expect(sockets).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);

    nav.onLine = true;
    for (const cb of winListeners.get("online") ?? []) cb();
    expect(sockets).toHaveLength(1);

    nav.onLine = false;
    sockets[0]!.emit("close", {});
    expect(vi.getTimerCount()).toBe(0);

    nav.onLine = true;
    for (const cb of winListeners.get("online") ?? []) cb();
    expect(sockets).toHaveLength(2);
    sync.dispose();

    // Verify GracePlayerStore batches multiple HistoryChanged events in a single write.
    const localMap = new Map<string, string>();
    const setItemSpy = vi.fn((k: string, v: string) => {
      localMap.set(k, v);
    });
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: setItemSpy,
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    });
    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    vi.stubGlobal("caches", {
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
      match: async () => undefined,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/sync?cursor=0")) {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") {
          return Response.json({ trackIds: [], favoritedAtMs: {} });
        }
        if (url === "/api/history?limit=24") {
          return Response.json({ entries: [] });
        }
        return Response.json({
          fromCursor: 1,
          cursor: 4,
          serverMaxCursor: 4,
          hasMore: false,
          events: [
            {
              _tag: "HistoryChanged",
              cursor: 2,
              userId: "u1",
              entry: { trackId: tid("h1"), lastPlayedAtMs: 10, lastPositionMs: 100, playCount: 1 },
            },
            {
              _tag: "HistoryChanged",
              cursor: 3,
              userId: "u1",
              entry: { trackId: tid("h2"), lastPlayedAtMs: 20, lastPositionMs: 200, playCount: 1 },
            },
            {
              _tag: "HistoryChanged",
              cursor: 4,
              userId: "u1",
              entry: { trackId: tid("h3"), lastPlayedAtMs: 30, lastPositionMs: 300, playCount: 1 },
            },
          ],
        });
      }),
    );
    sockets.length = 0;
    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 100,
        },
      }),
    });
    await vi.waitFor(() => expect(localMap.get("grace.catalogCursor.v1")).toBe("1"));
    setItemSpy.mockClear();
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "LibraryUpdated",
        syncCursor: 4,
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().recentTrackIds).toEqual(["h3", "h2", "h1"]));
    const syncStateWrites = setItemSpy.mock.calls.filter(([k]) => k === "grace.syncState.v1");
    // One batch write for all 3 history entries + one cursor persistence write (never 3 per-entry writes).
    expect(syncStateWrites).toHaveLength(2);
    unsub();
  });

  it("surfaces a clear statusMessage when cellular Opus falls back to lossless", async () => {
    vi.stubGlobal("navigator", { connection: { type: "cellular" } });
    vi.stubGlobal("document", { hidden: true, addEventListener: vi.fn() });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
    vi.stubGlobal("caches", {
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
      match: async () => undefined,
    });
    class Context {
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
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "X-Grace-Transcode": "fallback" },
          }),
      ),
    );

    const store = new GracePlayerStore();
    await store.playFromList([track], 0, "Cellular");
    expect(store.getSnapshot().statusMessage).toBe(
      "Opus transcode unavailable; streaming lossless",
    );
  });
});

describe("Hillclimb 10 regression fixes", () => {
  const setupStoreEnv = () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        localMap.set(k, v);
      },
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    });
    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });

    const stores = new Map<string, Map<string, Response>>();
    const getStore = (name: string) => {
      let s = stores.get(name);
      if (!s) {
        s = new Map();
        stores.set(name, s);
      }
      return s;
    };
    vi.stubGlobal("caches", {
      match: async (key: string, opts?: { readonly cacheName?: string }) =>
        opts?.cacheName ? getStore(opts.cacheName).get(key)?.clone() : undefined,
      open: async (name: string) => {
        const s = getStore(name);
        return {
          keys: async () =>
            [...s.keys()].map((path) => ({ url: new URL(path, "https://grace.test").href })),
          match: async (key: string) => s.get(key)?.clone(),
          put: async (key: string, value: Response) => {
            s.set(key, value);
          },
          delete: async (key: string) => s.delete(key),
        };
      },
    });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn();
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    class Context {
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
    vi.stubGlobal("AudioContext", Context);

    return { localMap, sockets, stores };
  };

  it("remaps currentIndex when remote queue filters missing tracks and resets position if selected track disappeared", async () => {
    const { sockets } = setupStoreEnv();
    const trackB: Track = { ...track, id: tid("b"), title: "Song B", durationMs: 120_000 };
    const trackC: Track = { ...track, id: tid("c"), title: "Song C", durationMs: 120_000 };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/sync?cursor=0")) {
          return Response.json({
            fromCursor: 0,
            cursor: 2,
            serverMaxCursor: 2,
            hasMore: false,
            upsertedTracks: [trackB, trackC],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") {
          return Response.json({ trackIds: [], favoritedAtMs: {} });
        }
        if (url === "/api/history?limit=24") {
          return Response.json({ entries: [] });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 2,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 100,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2));

    // [missing, B, C] at currentIndex = 1 -> remaps to B at index 0 with B's 75s position.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "QueueUpdated",
        queue: {
          userId: "u1",
          trackIds: ["missing-a", "b", "c"],
          currentIndex: 1,
          positionMs: 75_000,
          isPlaying: false,
          revision: 2,
          updatedAtMs: 200,
        },
      }),
    });
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([trackB.id, trackC.id]);
    expect(store.getSnapshot().queueIndex).toBe(0);
    expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);
    expect(store.getSnapshot().audio.positionMs).toBe(75_000);

    // [missing, C, B] at currentIndex = 0 -> selected track disappeared -> resets position to 0.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "QueueUpdated",
        queue: {
          userId: "u1",
          trackIds: ["missing-x", "c", "b"],
          currentIndex: 0,
          positionMs: 42_000,
          isPlaying: false,
          revision: 3,
          updatedAtMs: 300,
        },
      }),
    });
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([trackC.id, trackB.id]);
    expect(store.getSnapshot().queueIndex).toBe(0);
    expect(store.getSnapshot().currentTrack?.id).toBe(trackC.id);
    expect(store.getSnapshot().audio.positionMs).toBe(0);
    unsub();
  });

  it("discards superseded pendingRemoteQueue when empty queue revision 3 arrives before catalog loads", async () => {
    const { sockets } = setupStoreEnv();
    const trackB: Track = { ...track, id: tid("b"), title: "Song B", durationMs: 120_000 };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/sync?cursor=0")) {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [trackB],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") {
          return Response.json({ trackIds: [], favoritedAtMs: {} });
        }
        if (url === "/api/history?limit=24") {
          return Response.json({ entries: [] });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});

    // Revision 2 arrives while catalog is still empty and is queued as pendingRemoteQueue.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 0,
        queue: {
          userId: "u1",
          trackIds: ["b"],
          currentIndex: 0,
          positionMs: 25_000,
          isPlaying: false,
          revision: 2,
          updatedAtMs: 200,
        },
      }),
    });
    expect(store.getSnapshot().queueRevision).toBe(2);

    // Revision 3 arrives with an explicitly empty cleared queue before catalog loads.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "QueueUpdated",
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 3,
          updatedAtMs: 300,
        },
      }),
    });
    expect(store.getSnapshot().queueRevision).toBe(3);

    // Catalog now loads track B; pending revision 2 must NOT resurrect the cleared queue.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "LibraryUpdated",
        syncCursor: 1,
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1));
    expect(store.getSnapshot().queue).toEqual([]);
    expect(store.getSnapshot().queueIndex).toBe(-1);
    expect(store.getSnapshot().currentTrack).toBeNull();
    expect(store.getSnapshot().queueRevision).toBe(3);
    unsub();
  });

  it("persists offline favorite mutations across failed PUT/reload and replays before authoritative refresh", async () => {
    const { localMap, sockets } = setupStoreEnv();
    const nav = { onLine: true };
    vi.stubGlobal("navigator", nav);

    const trackB: Track = { ...track, id: tid("fav-b"), title: "Fav B" };
    const callLog: Array<string> = [];
    const serverFavorites = new Set<TrackId>();
    let failWrites = true;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        callLog.push(`${method} ${url}`);
        if (url === `/api/tracks/${encodeURIComponent(trackB.id)}/favorite?delta=1`) {
          if (failWrites) {
            return new Response("Unavailable", { status: 503 });
          }
          if (method === "PUT") serverFavorites.add(trackB.id);
          if (method === "DELETE") serverFavorites.delete(trackB.id);
          return Response.json({ trackIds: [...serverFavorites], favoritedAtMs: {} });
        }
        if (url === "/api/favorites") {
          return Response.json({ trackIds: [...serverFavorites], favoritedAtMs: {} });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await store.toggleFavorite(trackB.id);

    expect(store.getSnapshot().favoriteIds.has(trackB.id)).toBe(true);
    const persistedRaw = localMap.get("grace.pendingFavorites.v1");
    expect(persistedRaw).toBeDefined();
    expect(JSON.parse(persistedRaw!)[trackB.id]).toMatchObject({ favorited: true });
    unsub();

    // Reload while offline: pending favorite survives and remains in favoriteIds.
    nav.onLine = false;
    const reloaded = new GracePlayerStore();
    const unsubReloaded = reloaded.subscribe(() => {});
    expect(reloaded.getSnapshot().favoriteIds.has(trackB.id)).toBe(true);
    unsubReloaded();

    // Reload when socket connects but PUT still fails (503): FavoritesUpdated([]) must keep pending favorite overlaid.
    nav.onLine = true;
    callLog.length = 0;
    const reconnected = new GracePlayerStore();
    const unsubReconnected = reconnected.subscribe(() => {});
    sockets[1]!.emit("message", {
      data: JSON.stringify({
        _tag: "FavoritesUpdated",
        trackIds: [],
      }),
    });
    await vi.waitFor(() =>
      expect(callLog).toContain(
        `PUT /api/tracks/${encodeURIComponent(trackB.id)}/favorite?delta=1`,
      ),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(reconnected.getSnapshot().favoriteIds.has(trackB.id)).toBe(true);
    expect(localMap.has("grace.pendingFavorites.v1")).toBe(true);

    // Once server recovers, refreshFavorites replays PUT before GET /api/favorites and clears pending queue.
    failWrites = false;
    callLog.length = 0;
    await reconnected.refreshFavorites();

    expect(callLog).toEqual([
      `PUT /api/tracks/${encodeURIComponent(trackB.id)}/favorite?delta=1`,
      "GET /api/favorites",
    ]);
    expect(localMap.has("grace.pendingFavorites.v1")).toBe(false);
    expect(reconnected.getSnapshot().favoriteIds.has(trackB.id)).toBe(true);
    unsubReconnected();
  });

  it("applies compact favorite toggle responses and replays offline favorites without a full list refresh", async () => {
    const { localMap } = setupStoreEnv();
    const nav = { onLine: true };
    vi.stubGlobal("navigator", nav);
    const trackB: Track = { ...track, id: tid("fav-delta-b"), title: "Fav Delta B" };
    const callLog: Array<string> = [];
    let failWrites = true;
    const serverUpdatedAtMs = 1_800_000_000_000;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        callLog.push(`${method} ${url}`);
        if (url === `/api/tracks/${encodeURIComponent(trackB.id)}/favorite?delta=1`) {
          if (failWrites) return new Response("Unavailable", { status: 503 });
          return Response.json({
            trackId: trackB.id,
            favorite: method === "PUT",
            updatedAtMs: serverUpdatedAtMs,
          });
        }
        if (url === "/api/favorites") {
          return Response.json({ trackIds: [], favoritedAtMs: {} });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await store.toggleFavorite(trackB.id);
    expect(store.getSnapshot().favoriteIds.has(trackB.id)).toBe(true);
    expect(localMap.has("grace.pendingFavorites.v1")).toBe(true);

    failWrites = false;
    callLog.length = 0;
    const replayed = await store.replayPendingFavorites();
    expect(replayed).toBe(true);
    expect(callLog).toEqual([`PUT /api/tracks/${encodeURIComponent(trackB.id)}/favorite?delta=1`]);
    expect(localMap.has("grace.pendingFavorites.v1")).toBe(false);
    expect(store.getSnapshot().favoriteIds.has(trackB.id)).toBe(true);
    expect(store.getSnapshot().favoriteAddedAtMs.get(trackB.id)).toBe(serverUpdatedAtMs);
    unsub();
  });

  it("applies compact FavoriteToggled sync events in order without fetching full favorites", async () => {
    const { sockets } = setupStoreEnv();
    const trackA: Track = { ...track, id: tid("fav-sync-a"), title: "Fav Sync A" };
    const fetchUrls: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchUrls.push(url);
        if (url === "/api/sync/events?cursor=1&limit=2000&favorites=delta") {
          return Response.json({
            fromCursor: 1,
            cursor: 3,
            serverMaxCursor: 3,
            hasMore: false,
            events: [
              {
                _tag: "FavoriteToggled",
                cursor: 2,
                userId: "u1",
                trackId: trackA.id,
                favorite: true,
                updatedAtMs: 1_000,
              },
              {
                _tag: "FavoriteToggled",
                cursor: 3,
                userId: "u1",
                trackId: trackA.id,
                favorite: false,
                updatedAtMs: 2_000,
              },
            ],
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );
    const favorites = vi.fn();
    const toggles: Array<readonly [TrackId, boolean, number]> = [];
    const sync = new LiveSync(
      {
        status: vi.fn(),
        library: vi.fn(async () => undefined),
        libraryDelta: vi.fn(async () => undefined),
        favorites,
        favoriteToggled: (trackId, favorite, updatedAtMs) => {
          toggles.push([trackId, favorite, updatedAtMs]);
        },
        onCursor: vi.fn(),
        historyEntry: vi.fn(),
        queue: vi.fn(),
        isPlaying: () => true,
      },
      1,
    );
    sync.reconcile();
    const ws = sockets[0]!;
    ws.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 3,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 0,
          updatedAtMs: 0,
        },
      }),
    });
    await vi.waitFor(() =>
      expect(toggles).toEqual([
        [trackA.id, true, 1_000],
        [trackA.id, false, 2_000],
      ]),
    );
    expect(fetchUrls).toEqual(["/api/sync/events?cursor=1&limit=2000&favorites=delta"]);
    expect(favorites).not.toHaveBeenCalled();
    sync.dispose();
  });

  it("applies legacy full favorite snapshots from an old server ignoring delta=1", async () => {
    const { localMap } = setupStoreEnv();
    vi.stubGlobal("navigator", { onLine: true });
    const trackB: Track = { ...track, id: tid("fav-legacy-b"), title: "Fav Legacy B" };
    const serverUpdatedAtMs = 1_800_000_000_000;
    const callLog: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        callLog.push(`${init?.method ?? "GET"} ${url}`);
        if (url === `/api/tracks/${encodeURIComponent(trackB.id)}/favorite?delta=1`) {
          return Response.json({
            trackIds: [trackB.id],
            favoritedAtMs: { [trackB.id]: serverUpdatedAtMs },
          });
        }
        if (url === "/api/favorites") {
          return Response.json({ trackIds: [], favoritedAtMs: {} });
        }
        return Response.json({});
      }),
    );
    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await store.toggleFavorite(trackB.id);
    expect(callLog.filter((entry) => entry.includes("/favorite"))).toEqual([
      `PUT /api/tracks/${encodeURIComponent(trackB.id)}/favorite?delta=1`,
    ]);
    expect(store.getSnapshot().favoriteIds.has(trackB.id)).toBe(true);
    expect(store.getSnapshot().favoriteAddedAtMs.get(trackB.id)).toBe(serverUpdatedAtMs);
    expect(localMap.has("grace.pendingFavorites.v1")).toBe(false);
    unsub();
  });

  it("applies legacy FavoritesChanged snapshots when an old server ignores favorites=delta", async () => {
    const { sockets } = setupStoreEnv();
    const trackA: Track = {
      ...track,
      id: tid("fav-legacy-sync-a"),
      title: "Fav Legacy Sync A",
    };
    const fetchUrls: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchUrls.push(url);
        if (url === "/api/sync/events?cursor=1&limit=2000&favorites=delta") {
          return Response.json({
            fromCursor: 1,
            cursor: 2,
            serverMaxCursor: 2,
            hasMore: false,
            events: [
              {
                _tag: "FavoritesChanged",
                cursor: 2,
                userId: "u1",
                trackIds: [trackA.id],
              },
            ],
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );
    const favorites = vi.fn();
    const favoriteToggled = vi.fn();
    const sync = new LiveSync(
      {
        status: vi.fn(),
        library: vi.fn(async () => undefined),
        libraryDelta: vi.fn(async () => undefined),
        favorites,
        favoriteToggled,
        onCursor: vi.fn(),
        historyEntry: vi.fn(),
        queue: vi.fn(),
        isPlaying: () => true,
      },
      1,
    );
    sync.reconcile();
    const ws = sockets[0]!;
    ws.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 2,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 0,
          updatedAtMs: 0,
        },
      }),
    });
    await vi.waitFor(() => expect(favorites).toHaveBeenCalledWith([trackA.id]));
    expect(favoriteToggled).not.toHaveBeenCalled();
    expect(fetchUrls).toEqual(["/api/sync/events?cursor=1&limit=2000&favorites=delta"]);
    sync.dispose();
  });

  it("invalidates stale OPFS cache and pinned track audio when Catalog updates updatedAtMs", async () => {
    const { sockets } = setupStoreEnv();
    const nav = { onLine: true };
    vi.stubGlobal("navigator", nav);

    const opfsFiles = new Map<string, Uint8Array>();
    vi.stubGlobal("navigator", {
      ...nav,
      storage: {
        getDirectory: async () => ({
          getDirectoryHandle: async () => ({
            entries: async function* () {
              for (const name of opfsFiles.keys()) {
                yield [
                  name,
                  {
                    kind: "file" as const,
                    getFile: async () => {
                      const bytes = opfsFiles.get(name)!;
                      return {
                        size: bytes.byteLength,
                        lastModified: 100,
                        text: async () => new TextDecoder().decode(bytes),
                        arrayBuffer: async () => bytes.slice().buffer,
                      };
                    },
                  },
                ];
              }
            },
            getFileHandle: async (name: string, opts?: { create?: boolean }) => {
              if (!opfsFiles.has(name) && !opts?.create) {
                throw new Error("NotFoundError");
              }
              return {
                getFile: async () => {
                  const bytes = opfsFiles.get(name)!;
                  return {
                    size: bytes.byteLength,
                    lastModified: 100,
                    text: async () => new TextDecoder().decode(bytes),
                    arrayBuffer: async () => bytes.slice().buffer,
                  };
                },
                createWritable: async () => {
                  let written = new Uint8Array(0);
                  return {
                    write: async (data: ArrayBuffer | string) => {
                      written =
                        typeof data === "string"
                          ? new TextEncoder().encode(data)
                          : new Uint8Array(data);
                    },
                    close: async () => {
                      opfsFiles.set(name, written);
                    },
                  };
                },
              };
            },
            removeEntry: async (name: string) => {
              opfsFiles.delete(name);
            },
          }),
        }),
      },
    });

    const trackV1: Track = {
      ...track,
      id: tid("rev-track"),
      sizeBytes: 4,
      hasLyrics: true,
      updatedAtMs: 100,
    };
    const transientV1: Track = {
      ...track,
      id: tid("transient-track"),
      sizeBytes: 4,
      updatedAtMs: 100,
    };
    const trackV2: Track = { ...trackV1, updatedAtMs: 200 };
    const transientV2: Track = { ...transientV1, updatedAtMs: 200 };

    let currentBytes = new Uint8Array([1, 2, 3, 4]);
    let currentLyrics = "v1 lyrics";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/stream")) {
          return new Response(currentBytes);
        }
        if (url.endsWith("/lyrics")) {
          return Response.json({
            trackId: trackV1.id,
            format: "lrc",
            lines: [{ voice: "lead", startMs: 0, endMs: 1000, text: currentLyrics, words: [] }],
          });
        }
        if (url.startsWith("/api/sync?cursor=0")) {
          return Response.json({
            fromCursor: 0,
            cursor: 2,
            serverMaxCursor: 2,
            hasMore: false,
            upsertedTracks: [trackV1, transientV1],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") {
          return Response.json({ trackIds: [], favoritedAtMs: {} });
        }
        if (url === "/api/history?limit=24") {
          return Response.json({ entries: [] });
        }
        if (url.startsWith("/api/sync/events?cursor=2")) {
          return Response.json({
            fromCursor: 2,
            cursor: 4,
            serverMaxCursor: 4,
            hasMore: false,
            events: [
              { _tag: "TrackUpserted", cursor: 3, track: trackV2 },
              { _tag: "TrackUpserted", cursor: 4, track: transientV2 },
            ],
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 2,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 100,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2));

    const cache = (store as unknown as { cache: OpfsAudioCache }).cache;
    await cache.write(transientV1.id, currentBytes.buffer, transientV1.updatedAtMs);
    await store.togglePin(trackV1);
    expect(store.getSnapshot().pinned.has(trackV1.id)).toBe(true);
    expect((await cache.readPinMeta(trackV1.id))?.updatedAtMs).toBe(100);
    expect(cache.isCached(transientV1.id)).toBe(true);

    // Server replaces both tracks with v2 bytes and updatedAtMs = 200.
    currentBytes = new Uint8Array([5, 6, 7, 8]);
    currentLyrics = "v2 lyrics";
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "LibraryUpdated",
        syncCursor: 4,
      }),
    });
    await vi.waitFor(async () => {
      const meta = await cache.readPinMeta(trackV1.id);
      expect(meta?.updatedAtMs).toBe(200);
    });
    expect(cache.isCached(transientV1.id)).toBe(false);
    expect(new Uint8Array((await cache.read(trackV2.id))!)).toEqual(new Uint8Array([5, 6, 7, 8]));
    expect((await cache.readPinnedLyrics(trackV2.id))?.lines[0]?.text).toBe("v2 lyrics");

    // If offline when an even newer revision (300) arrives, stale pin is evicted and cleared cleanly.
    nav.onLine = false;
    (navigator as { onLine: boolean }).onLine = false;
    await (
      store as unknown as {
        catalog: Catalog;
      }
    ).catalog.applyDelta([{ ...trackV2, updatedAtMs: 300 }], [], 3);
    await vi.waitFor(() => expect(store.getSnapshot().pinned.has(trackV2.id)).toBe(false));
    expect(await cache.read(trackV2.id)).toBeNull();
    unsub();
  });
});

describe("Wave 4 Round 4 fixes", () => {
  const setupFullStoreEnv = () => {
    const localMap = new Map<string, string>();
    const setItemSpy = vi.fn((k: string, v: string) => {
      localMap.set(k, v);
    });
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: setItemSpy,
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    });
    const docListeners = new Map<string, Array<() => void>>();
    const doc = {
      hidden: false,
      addEventListener: vi.fn((event: string, cb: () => void) => {
        const list = docListeners.get(event) ?? [];
        list.push(cb);
        docListeners.set(event, list);
      }),
    };
    vi.stubGlobal("document", doc);
    const winListeners = new Map<string, Array<() => void>>();
    vi.stubGlobal("window", {
      addEventListener: vi.fn((event: string, cb: () => void) => {
        const list = winListeners.get(event) ?? [];
        list.push(cb);
        winListeners.set(event, list);
      }),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("location", {
      hostname: "127.0.0.1",
      href: "http://127.0.0.1/",
      protocol: "http:",
    });

    const stores = new Map<string, Map<string, Response>>();
    const putSpies = new Map<string, ReturnType<typeof vi.fn>>();
    const getStore = (name: string) => {
      let s = stores.get(name);
      if (!s) {
        s = new Map();
        stores.set(name, s);
      }
      return s;
    };
    vi.stubGlobal("caches", {
      match: async (key: string, opts?: { readonly cacheName?: string }) =>
        opts?.cacheName ? getStore(opts.cacheName).get(key)?.clone() : undefined,
      open: async (name: string) => {
        const s = getStore(name);
        let putSpy = putSpies.get(name);
        if (!putSpy) {
          putSpy = vi.fn(async (key: string, value: Response) => {
            s.set(key, value);
          });
          putSpies.set(name, putSpy);
        }
        return {
          keys: async () =>
            [...s.keys()].map((path) => ({ url: new URL(path, "http://127.0.0.1").href })),
          match: async (key: string) => s.get(key)?.clone(),
          put: putSpy,
          delete: async (key: string) => s.delete(key),
        };
      },
    });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    class Context {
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
    vi.stubGlobal("AudioContext", Context);

    return { localMap, setItemSpy, doc, docListeners, winListeners, stores, putSpies, sockets };
  };

  it("commits only consumed pageCursor in LiveSync.drain so mid-drain notifications are not skipped", async () => {
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn();
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    let releasePage11!: () => void;
    const page11Gate = new Promise<void>((resolve) => {
      releasePage11 = resolve;
    });
    const track11: Track = { ...track, id: tid("t-11"), title: "Eleven" };
    const track12: Track = { ...track, id: tid("t-12"), title: "Twelve" };
    const fetchedCursors: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchedCursors.push(url);
        if (url.startsWith("/api/sync/events?cursor=10")) {
          await page11Gate;
          return Response.json({
            fromCursor: 10,
            cursor: 11,
            serverMaxCursor: 11,
            hasMore: false,
            events: [{ _tag: "TrackUpserted", cursor: 11, track: track11 }],
          });
        }
        if (url.startsWith("/api/sync/events?cursor=11")) {
          return Response.json({
            fromCursor: 11,
            cursor: 12,
            serverMaxCursor: 12,
            hasMore: false,
            events: [{ _tag: "TrackUpserted", cursor: 12, track: track12 }],
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const appliedTracks: Array<string> = [];
    const cursorUpdates: Array<number> = [];
    const sync = new LiveSync(
      {
        status: vi.fn(),
        library: vi.fn(async () => undefined),
        libraryDelta: async (upserts, _removed, cursor) => {
          for (const t of upserts) appliedTracks.push(t.id);
          cursorUpdates.push(cursor);
        },
        favorites: vi.fn(),
        historyEntry: vi.fn(),
        queue: vi.fn(),
        isPlaying: () => true,
      },
      10,
    );
    sync.reconcile();

    // Receive notification for cursor 11.
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 11 }),
    });
    await vi.waitFor(() =>
      expect(fetchedCursors).toEqual(["/api/sync/events?cursor=10&limit=2000&favorites=delta"]),
    );

    // While cursor 11 is in-flight, notification 12 arrives on WebSocket.
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 12 }),
    });
    releasePage11();

    await vi.waitFor(() => expect(appliedTracks).toEqual(["t-11", "t-12"]));
    expect(fetchedCursors).toEqual([
      "/api/sync/events?cursor=10&limit=2000&favorites=delta",
      "/api/sync/events?cursor=11&limit=2000&favorites=delta",
    ]);
    expect(cursorUpdates).toEqual([11, 12]);
    sync.dispose();
  });

  it("drains /api/sync/events pages at limit=2000 and advances the cursor until hasMore is false", async () => {
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);
    const tA: Track = { ...track, id: tid("events-a"), title: "Events A" };
    const tB: Track = { ...track, id: tid("events-b"), title: "Events B" };
    const tC: Track = { ...track, id: tid("events-c"), title: "Events C" };
    const requests: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        requests.push(url);
        if (url === "/api/sync/events?cursor=10&limit=2000&favorites=delta") {
          return Response.json({
            fromCursor: 10,
            cursor: 12,
            serverMaxCursor: 16,
            hasMore: true,
            events: [
              { _tag: "TrackUpserted", cursor: 11, track: tA },
              { _tag: "TrackUpserted", cursor: 12, track: tB },
            ],
          });
        }
        if (url === "/api/sync/events?cursor=12&limit=2000&favorites=delta") {
          return Response.json({
            fromCursor: 12,
            cursor: 16,
            serverMaxCursor: 16,
            hasMore: false,
            events: [{ _tag: "TrackUpserted", cursor: 16, track: tC }],
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );
    const applied: Array<string> = [];
    const cursorUpdates: Array<number> = [];
    let doneResolve!: () => void;
    const done = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });
    const sync = new LiveSync(
      {
        status: vi.fn(),
        library: vi.fn(async () => undefined),
        libraryDelta: async (upserts, _removed, cursor) => {
          for (const item of upserts) applied.push(item.id);
          cursorUpdates.push(cursor);
        },
        favorites: vi.fn(),
        historyEntry: vi.fn(),
        queue: vi.fn(),
        onCursor: (cursor) => {
          if (cursor === 16) doneResolve();
        },
      },
      10,
    );
    sync.reconcile();
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 16 }),
    });
    await done;
    expect(requests).toEqual([
      "/api/sync/events?cursor=10&limit=2000&favorites=delta",
      "/api/sync/events?cursor=12&limit=2000&favorites=delta",
    ]);
    expect(applied).toEqual(["events-a", "events-b", "events-c"]);
    expect(cursorUpdates).toEqual([16]);
    sync.dispose();
  });

  it("handles an empty /api/sync/events page without applying events or looping", async () => {
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);
    const requests: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        requests.push(url);
        return Response.json({
          fromCursor: 10,
          cursor: 10,
          serverMaxCursor: 10,
          hasMore: false,
          events: [],
        });
      }),
    );
    const applied = vi.fn();
    let doneResolve!: () => void;
    const done = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });
    const sync = new LiveSync(
      {
        status: vi.fn(),
        library: vi.fn(async () => undefined),
        libraryDelta: async (upserts) => {
          applied(upserts);
        },
        favorites: vi.fn(),
        historyEntry: vi.fn(),
        queue: vi.fn(),
        onCursor: (cursor) => {
          if (cursor === 10) doneResolve();
        },
      },
      10,
    );
    sync.reconcile();
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 11 }),
    });
    await done;
    expect(requests).toEqual(["/api/sync/events?cursor=10&limit=2000&favorites=delta"]);
    expect(applied).not.toHaveBeenCalled();
    sync.dispose();
  });

  it("handles a failed /api/sync/events page by closing the socket without applying events", async () => {
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
    let closedResolve!: () => void;
    const closed = new Promise<void>((resolve) => {
      closedResolve = resolve;
    });
    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
        closedResolve();
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);
    const requests: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        requests.push(url);
        return Response.json({ error: "unavailable" }, { status: 503 });
      }),
    );
    const applied = vi.fn();
    const sync = new LiveSync(
      {
        status: vi.fn(),
        library: vi.fn(async () => undefined),
        libraryDelta: async (upserts) => {
          applied(upserts);
        },
        favorites: vi.fn(),
        historyEntry: vi.fn(),
        queue: vi.fn(),
      },
      10,
    );
    sync.reconcile();
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 11 }),
    });
    await closed;
    expect(requests).toEqual(["/api/sync/events?cursor=10&limit=2000&favorites=delta"]);
    expect(applied).not.toHaveBeenCalled();
    sync.dispose();
  });

  it("uses snapshot endpoints on cold-start cursor=0 instead of walking /api/sync/events", async () => {
    const { localMap, sockets } = setupFullStoreEnv();
    const tA: Track = { ...track, id: tid("cold-a"), title: "Cold A" };
    const tB: Track = { ...track, id: tid("cold-b"), title: "Cold B" };
    const urls: Array<string> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url.startsWith("/api/sync?cursor=0")) {
          return Response.json({
            fromCursor: 0,
            cursor: 25,
            serverMaxCursor: 40,
            hasMore: false,
            upsertedTracks: [tA, tB],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") {
          return Response.json({ trackIds: [tB.id], favoritedAtMs: {} });
        }
        if (url === "/api/history?limit=24") {
          return Response.json({
            entries: [
              { trackId: tB.id, lastPlayedAtMs: 200, lastPositionMs: 1200, playCount: 2 },
              { trackId: tA.id, lastPlayedAtMs: 100, lastPositionMs: 500, playCount: 1 },
            ],
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 40,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 100,
        },
      }),
    });

    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2));
    await vi.waitFor(() => expect(localMap.get("grace.catalogCursor.v1")).toBe("40"));
    expect(urls.some((u) => u.startsWith("/api/sync/events"))).toBe(false);
    expect(urls).toContain("/api/favorites");
    expect(urls).toContain("/api/history?limit=24");
    expect(store.getSnapshot().favoriteIds.has(tB.id)).toBe(true);
    expect(store.getSnapshot().recentTrackIds).toEqual([tB.id, tA.id]);
    expect(JSON.parse(localMap.get("grace.syncState.v1") ?? "{}").cursor).toBe(40);
    unsub();
  });

  it("serializes rapid favorite PUT -> DELETE per track and discards superseded responses", async () => {
    const { localMap } = setupFullStoreEnv();
    vi.stubGlobal("navigator", { onLine: true });
    const favTrack: Track = { ...track, id: tid("rapid-fav") };

    let releasePut!: (res: Response) => void;
    const putGate = new Promise<Response>((resolve) => {
      releasePut = resolve;
    });
    const methodOrder: Array<string> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        methodOrder.push(method);
        if (method === "PUT") {
          return putGate;
        }
        if (method === "DELETE") {
          return Response.json({ trackIds: [], favoritedAtMs: {} });
        }
        return Response.json({ trackIds: [], favoritedAtMs: {} });
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});

    const pPut = store.toggleFavorite(favTrack.id);
    const pDelete = store.toggleFavorite(favTrack.id);
    expect(store.getSnapshot().favoriteIds.has(favTrack.id)).toBe(false);

    // Server returns delayed stale PUT response saying favTrack is favorited.
    releasePut(Response.json({ trackIds: [favTrack.id], favoritedAtMs: {} }));
    await Promise.all([pPut, pDelete]);

    expect(methodOrder.filter((method) => method !== "GET")).toEqual(["PUT", "DELETE"]);
    expect(store.getSnapshot().favoriteIds.has(favTrack.id)).toBe(false);
    expect(localMap.has("grace.pendingFavorites.v1")).toBe(false);
    unsub();
  });

  it("tracks lyricsStatus states cleanly, skips paused remote lyrics fetches, and retries 503 errors", async () => {
    const { sockets } = setupFullStoreEnv();
    const lyricTrack: Track = {
      ...track,
      id: tid("lyr-1"),
      hasLyrics: true,
      durationMs: 120_000,
    };
    const noLyricTrack: Track = {
      ...track,
      id: tid("lyr-404"),
      hasLyrics: true,
      durationMs: 120_000,
    };
    const fetchedUrls: Array<string> = [];
    let failFirstLyrics = true;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchedUrls.push(url);
        if (url.startsWith("/api/sync?cursor=0")) {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [lyricTrack, noLyricTrack],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === `/api/tracks/${lyricTrack.id}/lyrics`) {
          if (failFirstLyrics) {
            failFirstLyrics = false;
            return new Response("Try again", { status: 503 });
          }
          return Response.json({
            trackId: lyricTrack.id,
            format: "lrc",
            lines: [{ voice: "lead", startMs: 0, endMs: 1000, text: "Recovered line", words: [] }],
          } satisfies LyricsDocument);
        }
        if (url === `/api/tracks/${noLyricTrack.id}/lyrics`) {
          return new Response("Missing", { status: 404 });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [lyricTrack.id],
          currentIndex: 0,
          positionMs: 1000,
          isPlaying: false,
          revision: 2,
          updatedAtMs: 100,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().currentTrack?.id).toBe(lyricTrack.id));

    // Paused remote queue hydration must NOT trigger /lyrics over the network.
    expect(fetchedUrls.some((u) => u.endsWith("/lyrics"))).toBe(false);
    expect(store.getSnapshot().lyricsStatus).toBe("idle");

    // Opening lyrics pane triggers load, hits 503 -> "error" (not negative-cached).
    store.ensureLyricsLoaded();
    await vi.waitFor(() => expect(store.getSnapshot().lyricsStatus).toBe("error"));
    expect(store.getSnapshot().lyrics).toBeNull();

    // retryLyrics fetches again and transitions to "ready".
    store.retryLyrics();
    await vi.waitFor(() => expect(store.getSnapshot().lyricsStatus).toBe("ready"));
    expect(store.getSnapshot().lyrics?.lines[0]?.text).toBe("Recovered line");

    // Confirmed 404 negative-caches "absent" with no duplicate fetch on ensureLyricsLoaded.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "QueueUpdated",
        queue: {
          userId: "u1",
          trackIds: [noLyricTrack.id],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 3,
          updatedAtMs: 200,
        },
      }),
    });
    store.ensureLyricsLoaded();
    await vi.waitFor(() => expect(store.getSnapshot().lyricsStatus).toBe("absent"));
    const count404 = fetchedUrls.filter(
      (u) => u === `/api/tracks/${noLyricTrack.id}/lyrics`,
    ).length;
    store.ensureLyricsLoaded();
    await Promise.resolve();
    expect(fetchedUrls.filter((u) => u === `/api/tracks/${noLyricTrack.id}/lyrics`)).toHaveLength(
      count404,
    );
    unsub();
  });

  const createLocalMockAudioClass = () => {
    const instances: Array<{
      src: string;
      preload: string;
      volume: number;
      playbackRate: number;
      currentTime: number;
      duration: number;
      readyState: number;
      listeners: Map<string, Set<() => void>>;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      dispatch: (event: string) => void;
    }> = [];
    class MockAudio {
      src = "";
      preload = "";
      volume = 1;
      playbackRate = 1;
      currentTime = 0;
      duration = 300;
      readyState = 1;
      listeners = new Map<string, Set<() => void>>();
      play = vi.fn(async () => undefined);
      pause = vi.fn();
      load = vi.fn();
      removeAttribute = vi.fn();
      addEventListener = vi.fn((event: string, cb: () => void) => {
        let set = this.listeners.get(event);
        if (!set) {
          set = new Set();
          this.listeners.set(event, set);
        }
        set.add(cb);
      });
      removeEventListener = vi.fn((event: string, cb: () => void) => {
        this.listeners.get(event)?.delete(cb);
      });
      dispatch(event: string) {
        for (const cb of Array.from(this.listeners.get(event) ?? [])) cb();
      }
      constructor() {
        instances.push(this);
      }
    }
    return { MockAudio, instances };
  };

  it("routes unknown durationMs=0 to HTMLAudioElement with codec MIME type, decodes zero cellular lookahead PCM, and starts public WAN Wi-Fi lookahead immediately", async () => {
    vi.useFakeTimers();
    let decodedDurationSec = 120;
    const decodeSpy = vi.fn(async () => ({
      duration: decodedDurationSec,
      length: 4,
      numberOfChannels: 2,
    }));
    class Context {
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
      decodeAudioData = decodeSpy;
      async suspend() {}
      async resume() {}
    }
    vi.stubGlobal("AudioContext", Context);

    const blobCalls: Array<BlobPropertyBag | undefined> = [];
    const OrigBlob = globalThis.Blob;
    class SpyBlob extends OrigBlob {
      constructor(parts?: Array<BlobPart>, options?: BlobPropertyBag) {
        super(parts, options);
        blobCalls.push(options);
      }
    }
    vi.stubGlobal("Blob", SpyBlob);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:grace-test"),
      revokeObjectURL: vi.fn(),
    });

    const { MockAudio, instances } = createLocalMockAudioClass();
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("navigator", { connection: { type: "wifi" }, maxTouchPoints: 0 });
    vi.stubGlobal("location", { hostname: "127.0.0.1", href: "http://127.0.0.1/" });

    const cache = new OpfsAudioCache();
    const zeroDurTrack: Track = { ...track, id: tid("zero-dur"), durationMs: 0, codec: "mp3" };
    await cache.write(zeroDurTrack.id, new ArrayBuffer(4));

    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(zeroDurTrack);
    expect(decodeSpy).not.toHaveBeenCalled();
    expect(instances).toHaveLength(1);
    expect(blobCalls[0]?.type).toBe("audio/mpeg");

    // Cellular profile skips uncached network lookahead and keeps cached playback and lookahead on media elements (zero PCM decode).
    vi.stubGlobal("navigator", { connection: { type: "cellular" }, maxTouchPoints: 5 });
    const fetchMock = vi.fn(
      async () => new Response(new ArrayBuffer(4), { headers: { "content-length": "4" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const cellCurrent: Track = { ...track, id: tid("cell-cur"), durationMs: 120_000 };
    const cellNextUncached: Track = { ...track, id: tid("cell-uncached"), durationMs: 120_000 };
    const cellNextCached: Track = { ...track, id: tid("cell-cached"), durationMs: 120_000 };
    await cache.write(cellCurrent.id, new ArrayBuffer(4));
    const cellUncachedEngine = new WebAudioEngine(
      cache,
      vi.fn(),
      vi.fn(),
      (t) => `/api/tracks/${t.id}/stream?format=opus&bitrate=160`,
    );
    await cellUncachedEngine.loadAndPlay(cellCurrent, cellNextUncached);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(decodeSpy).not.toHaveBeenCalled();
    cellUncachedEngine.pause();

    await cache.write(`${cellNextCached.id}:opus160`, new ArrayBuffer(4));
    const cellCachedEngine = new WebAudioEngine(
      cache,
      vi.fn(),
      vi.fn(),
      (t) => `/api/tracks/${t.id}/stream?format=opus&bitrate=160`,
    );
    await cellCachedEngine.loadAndPlay(cellCurrent, cellNextCached);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(decodeSpy).not.toHaveBeenCalled();
    expect(instances.length).toBeGreaterThanOrEqual(2);
    cellCachedEngine.pause();

    // Public WAN Wi-Fi same-origin lookahead starts immediately once playback begins when bandwidth is uncertain.
    fetchMock.mockClear();
    decodedDurationSec = 150;
    vi.stubGlobal("navigator", { connection: { type: "wifi" }, maxTouchPoints: 0 });
    vi.stubGlobal("location", { hostname: "music.c-137.me", href: "https://music.c-137.me/" });
    const wanCurrent: Track = { ...track, id: tid("wan-cur"), durationMs: 150_000 };
    const wanNext: Track = { ...track, id: tid("wan-next"), durationMs: 150_000 };
    await cache.write(wanCurrent.id, new ArrayBuffer(4));
    const wanEngine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await wanEngine.loadAndPlay(wanCurrent, wanNext);
    for (let i = 0; i < 24; i += 1) await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tracks/wan-next/stream",
      expect.objectContaining({ signal: expect.any(Object) }),
    );
  });

  it("preserves audio on metadata-only updatedAtMs edits and defers automatic repin on cellular/saveData", async () => {
    const { localMap, sockets } = setupFullStoreEnv();
    const connListeners = new Map<string, Array<() => void>>();
    const nav = {
      onLine: true,
      connection: {
        type: "wifi",
        saveData: false,
        addEventListener: vi.fn((event: string, cb: () => void) => {
          const list = connListeners.get(event) ?? [];
          list.push(cb);
          connListeners.set(event, list);
        }),
      },
      storage: {
        getDirectory: async () => {
          throw new Error("Force Cache fallback");
        },
      },
    };
    vi.stubGlobal("navigator", nav);

    const tV1: Track = {
      ...track,
      id: tid("audio-rev-1"),
      sizeBytes: 4,
      hasLyrics: true,
      updatedAtMs: 100,
      audioUpdatedAtMs: 100,
    };
    const fetchedUrls: Array<string> = [];
    let audioBytes = new Uint8Array([1, 2, 3, 4]);
    let lyricsText = "v1 lyrics";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchedUrls.push(url);
        if (url === `/api/tracks/${tV1.id}/stream`) {
          return new Response(audioBytes);
        }
        if (url === `/api/tracks/${tV1.id}/lyrics`) {
          return Response.json({
            trackId: tV1.id,
            format: "lrc",
            lines: [{ voice: "lead", startMs: 0, endMs: 1000, text: lyricsText, words: [] }],
          });
        }
        if (url === `/api/tracks/${tV1.id}/cover?w=512`) {
          return new Response(new Uint8Array([9, 9]));
        }
        if (url.startsWith("/api/sync?cursor=0")) {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [tV1],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url.startsWith("/api/sync/events?cursor=1")) {
          // Metadata-only update: updatedAtMs moves 100 -> 150, audioUpdatedAtMs stays 100.
          return Response.json({
            fromCursor: 1,
            cursor: 2,
            serverMaxCursor: 2,
            hasMore: false,
            events: [
              {
                _tag: "TrackUpserted",
                cursor: 2,
                track: { ...tV1, title: "Updated Title", updatedAtMs: 150, audioUpdatedAtMs: 100 },
              },
            ],
          });
        }
        if (url.startsWith("/api/sync/events?cursor=2")) {
          // Real audio update: audioUpdatedAtMs moves 100 -> 200.
          return Response.json({
            fromCursor: 2,
            cursor: 3,
            serverMaxCursor: 3,
            hasMore: false,
            events: [
              {
                _tag: "TrackUpserted",
                cursor: 3,
                track: { ...tV1, title: "Remaster", updatedAtMs: 200, audioUpdatedAtMs: 200 },
              },
            ],
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 100,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1));

    await store.togglePin(tV1);
    const cache = (store as unknown as { cache: OpfsAudioCache }).cache;
    expect((await cache.readPinMeta(tV1.id))?.audioUpdatedAtMs).toBe(100);

    // Metadata-only delta refreshes lyrics/cover + pinMeta without re-fetching /stream.
    fetchedUrls.length = 0;
    lyricsText = "v1.5 edited lyrics";
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 2 }),
    });
    await vi.waitFor(async () => {
      const meta = await cache.readPinMeta(tV1.id);
      expect(meta?.updatedAtMs).toBe(150);
    });
    expect(fetchedUrls).not.toContain(`/api/tracks/${tV1.id}/stream`);
    expect((await cache.readPinnedLyrics(tV1.id))?.lines[0]?.text).toBe("v1.5 edited lyrics");

    // Switch to metered/saveData cellular before audio revision 200 arrives: evict stale pin, defer repin.
    nav.connection.type = "cellular";
    nav.connection.saveData = true;
    audioBytes = new Uint8Array([7, 7, 7, 7]);
    fetchedUrls.length = 0;
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 3 }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().pinned.has(tV1.id)).toBe(false));
    expect(fetchedUrls).not.toContain(`/api/tracks/${tV1.id}/stream`);
    expect(JSON.parse(localMap.get("grace.pendingRepins.v1") ?? "[]")).toEqual([tV1.id]);

    // Returning to Wi-Fi resumes pending repin and downloads remastered audio.
    nav.connection.type = "wifi";
    nav.connection.saveData = false;
    for (const cb of connListeners.get("change") ?? []) cb();
    await vi.waitFor(() => expect(store.getSnapshot().pinned.has(tV1.id)).toBe(true));
    expect(fetchedUrls).toContain(`/api/tracks/${tV1.id}/stream`);
    expect((await cache.readPinMeta(tV1.id))?.audioUpdatedAtMs).toBe(200);
    expect(localMap.has("grace.pendingRepins.v1")).toBe(false);
    unsub();
  });

  it("persists Catalog cursor separately without rewriting Cache Storage tracks and toggles dark/light classes in appearance.ts", async () => {
    const { localMap, putSpies } = setupFullStoreEnv();
    const onTracks = vi.fn();
    const catalog = new Catalog(onTracks);
    await catalog.applyDelta([track], [], 5);
    await catalog.flushPersist();

    const catalogPut = putSpies.get("grace-catalog-v1")!;
    expect(catalogPut).toHaveBeenCalledTimes(1);
    expect(localMap.get("grace.catalogCursor.v1")).toBe("5");

    // Advancing cursor must NOT rewrite the full tracks snapshot in Cache Storage.
    await catalog.advanceCursor(9);
    expect(catalogPut).toHaveBeenCalledTimes(1);
    expect(catalog.getCursor()).toBe(9);
    expect(localMap.get("grace.catalogCursor.v1")).toBe("9");

    // Verify restore sees the newer separately persisted cursor.
    let restoredTracks: ReadonlyArray<Track> = [];
    const restored = new Catalog((tracks) => {
      restoredTracks = tracks;
    });
    await restored.restore();
    expect(restored.getCursor()).toBe(9);
    expect(restoredTracks).toHaveLength(1);

    // Verify appearance.ts toggles both .dark and .light classes.
    const classes = new Set<string>();
    const themeMeta = { setAttribute: vi.fn() };
    vi.stubGlobal("document", {
      documentElement: {
        classList: {
          toggle: (name: string, force?: boolean) => {
            if (force) classes.add(name);
            else classes.delete(name);
          },
        },
      },
      querySelector: () => themeMeta,
    });
    vi.stubGlobal("window", {
      matchMedia: () => ({
        matches: false,
        addEventListener: vi.fn(),
      }),
    });
    vi.resetModules();
    const appearance = await import("../lib/appearance.ts");
    appearance.setAppearance("light");
    expect(classes.has("light")).toBe(true);
    expect(classes.has("dark")).toBe(false);
    appearance.setAppearance("dark");
    expect(classes.has("dark")).toBe(true);
    expect(classes.has("light")).toBe(false);
  });
});

describe("Wave 5 Round 5 fixes", () => {
  const setupRound5Env = () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        localMap.set(k, v);
      },
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    });
    const docListeners = new Map<string, Array<() => void>>();
    const doc = {
      hidden: false,
      addEventListener: vi.fn((event: string, cb: () => void) => {
        const list = docListeners.get(event) ?? [];
        list.push(cb);
        docListeners.set(event, list);
      }),
    };
    vi.stubGlobal("document", doc);
    const winListeners = new Map<string, Array<() => void>>();
    vi.stubGlobal("window", {
      addEventListener: vi.fn((event: string, cb: () => void) => {
        const list = winListeners.get(event) ?? [];
        list.push(cb);
        winListeners.set(event, list);
      }),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("location", {
      hostname: "127.0.0.1",
      href: "http://127.0.0.1/",
      protocol: "http:",
    });

    const stores = new Map<string, Map<string, Response>>();
    const putSpies = new Map<string, ReturnType<typeof vi.fn>>();
    const getStore = (name: string) => {
      let s = stores.get(name);
      if (!s) {
        s = new Map();
        stores.set(name, s);
      }
      return s;
    };
    vi.stubGlobal("caches", {
      match: async (key: string, opts?: { readonly cacheName?: string }) =>
        opts?.cacheName ? getStore(opts.cacheName).get(key)?.clone() : undefined,
      open: async (name: string) => {
        const s = getStore(name);
        let putSpy = putSpies.get(name);
        if (!putSpy) {
          putSpy = vi.fn(async (key: string, value: Response) => {
            s.set(key, value);
          });
          putSpies.set(name, putSpy);
        }
        return {
          keys: async () =>
            [...s.keys()].map((path) => ({ url: new URL(path, "http://127.0.0.1").href })),
          match: async (key: string) => s.get(key)?.clone(),
          put: putSpy,
          delete: async (key: string) => s.delete(key),
        };
      },
    });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    const contexts: Array<{
      state: string;
      currentTime: number;
      suspend: ReturnType<typeof vi.fn>;
      resume: ReturnType<typeof vi.fn>;
    }> = [];
    class Context {
      state = "running";
      sampleRate = 48_000;
      currentTime = 0;
      createGain() {
        return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
      }
      createBufferSource() {
        return {
          playbackRate: { value: 1, setValueAtTime: vi.fn() },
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
      suspend = vi.fn(async () => {
        this.state = "suspended";
      });
      resume = vi.fn(async () => {
        this.state = "running";
      });
      constructor() {
        contexts.push(this);
      }
    }
    vi.stubGlobal("AudioContext", Context);

    const audios: Array<{
      src: string;
      preload: string;
      playbackRate: number;
      currentTime: number;
      duration: number;
      paused: boolean;
      error: { message: string } | null;
      listeners: Map<string, Array<() => void>>;
      setAttribute: ReturnType<typeof vi.fn>;
      removeAttribute: ReturnType<typeof vi.fn>;
      load: ReturnType<typeof vi.fn>;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      emit: (event: string) => void;
    }> = [];
    class MockAudio {
      src = "";
      preload = "";
      playbackRate = 1;
      currentTime = 0;
      duration = Number.NaN;
      paused = true;
      error: { message: string } | null = null;
      listeners = new Map<string, Array<() => void>>();
      setAttribute = vi.fn();
      removeAttribute = vi.fn();
      load = vi.fn();
      play = vi.fn(async () => {
        this.paused = false;
      });
      pause = vi.fn(() => {
        this.paused = true;
      });
      addEventListener(event: string, cb: () => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      removeEventListener(event: string, cb: () => void) {
        const list = this.listeners.get(event);
        if (!list) return;
        this.listeners.set(
          event,
          list.filter((fn) => fn !== cb),
        );
      }
      emit(event: string) {
        const list = this.listeners.get(event);
        if (!list) return;
        for (const cb of Array.from(list)) cb();
      }
      constructor() {
        audios.push(this);
      }
    }
    vi.stubGlobal("Audio", MockAudio);

    return {
      localMap,
      doc,
      docListeners,
      winListeners,
      stores,
      putSpies,
      sockets,
      contexts,
      audios,
    };
  };

  it("1. prevents durable Catalog cursor advance on Cache.put failure and rejects mismatched snapshotGeneration", async () => {
    const { localMap, stores, putSpies } = setupRound5Env();
    const idbData = new Map<string, unknown>();
    vi.stubGlobal("indexedDB", {
      open: () => {
        const req: {
          result: unknown;
          listeners: Map<string, Array<() => void>>;
          addEventListener: (event: string, cb: () => void) => void;
        } = {
          result: {
            objectStoreNames: { contains: () => true },
            createObjectStore: vi.fn(),
            close: vi.fn(),
            transaction: () => {
              const txListeners = new Map<string, Array<() => void>>();
              const tx = {
                objectStore: () => ({
                  get: (k: string) => {
                    const getReq = {
                      result: idbData.get(k),
                      addEventListener: (event: string, cb: () => void) => {
                        if (event === "success") queueMicrotask(cb);
                      },
                    };
                    return getReq;
                  },
                  put: (v: unknown, k: string) => {
                    idbData.set(k, v);
                    queueMicrotask(() => {
                      for (const cb of txListeners.get("complete") ?? []) cb();
                    });
                  },
                }),
                addEventListener: (event: string, cb: () => void) => {
                  const list = txListeners.get(event) ?? [];
                  list.push(cb);
                  txListeners.set(event, list);
                },
              };
              return tx;
            },
          },
          listeners: new Map(),
          addEventListener(event: string, cb: () => void) {
            const list = this.listeners.get(event) ?? [];
            list.push(cb);
            this.listeners.set(event, list);
            if (event === "success") queueMicrotask(cb);
          },
        };
        return req;
      },
    });

    const t1: Track = { ...track, id: tid("cat-1"), title: "One" };
    const t2: Track = { ...track, id: tid("cat-2"), title: "Two" };
    const catalog = new Catalog(() => {});
    await catalog.applyDelta([t1], [], 5);
    await catalog.flushPersist();

    const catalogPut = putSpies.get("grace-catalog-v1")!;
    expect(catalogPut).toHaveBeenCalledTimes(1);
    expect(localMap.get("grace.catalogCursor.v1")).toBe("5");

    // Make next Cache.put fail (e.g. quota exceeded).
    catalogPut.mockRejectedValueOnce(new Error("QuotaExceededError"));
    await catalog.applyDelta([t2], [], 6);
    expect(await catalog.flushPersist()).toBe(false);
    await catalog.advanceCursor(7);

    // Durable cursors must remain at 5 instead of advancing past the unpersisted snapshot.
    expect(localMap.get("grace.catalogCursor.v1")).toBe("5");

    const restoredAfterFail = new Catalog(() => {});
    let restoredTracks: ReadonlyArray<Track> = [];
    const restoredTrackCapture = new Catalog((tracks) => {
      restoredTracks = tracks;
    });
    await restoredTrackCapture.restore();
    await restoredAfterFail.restore();
    expect(restoredTrackCapture.getCursor()).toBe(5);
    expect(restoredTracks.map((t) => t.id)).toEqual([t1.id]);

    // Mismatched snapshotGeneration in cursor stores must also be rejected on restore.
    const savedResp = stores.get("grace-catalog-v1")!.get("/.grace/catalog");
    expect(savedResp).toBeDefined();
    localMap.set(
      "grace.catalogCursorMeta.v1",
      JSON.stringify({ cursor: 12, snapshotGeneration: "stale-gen-ls" }),
    );
    idbData.set("cursor", { cursor: 15, snapshotGeneration: "stale-gen-idb" });

    const restoredMismatch = new Catalog(() => {});
    await restoredMismatch.restore();
    expect(restoredMismatch.getCursor()).toBe(5);
  });

  it("2. invalidates cached and pinned OPFS entries on size-only change even with unchanged mtime", async () => {
    const { stores } = setupRound5Env();
    const files = new Map<string, Uint8Array>();
    vi.stubGlobal("navigator", {
      storage: {
        getDirectory: async () => ({
          getFileHandle: async (name: string, opts?: { create?: boolean }) => {
            if (!files.has(name) && !opts?.create) throw new Error("NotFound");
            return {
              getFile: async () => {
                const bytes = files.get(name) ?? new Uint8Array();
                return {
                  size: bytes.byteLength,
                  text: async () => new TextDecoder().decode(bytes),
                  arrayBuffer: async () =>
                    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
                };
              },
              createWritable: async () => {
                let pending = new Uint8Array();
                return {
                  write: async (data: Uint8Array | string) => {
                    pending =
                      typeof data === "string"
                        ? new TextEncoder().encode(data)
                        : new Uint8Array(data);
                  },
                  close: async () => {
                    files.set(name, pending);
                  },
                };
              },
            };
          },
          removeEntry: async (name: string) => {
            files.delete(name);
          },
          async *entries() {
            for (const key of files.keys()) {
              yield [key, {}] as const;
            }
          },
        }),
      },
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })),
    );

    const tPin: Track = {
      ...track,
      id: tid("pin-size"),
      updatedAtMs: 100,
      audioUpdatedAtMs: 100,
      sizeBytes: 4,
    };
    const tTransient: Track = {
      ...track,
      id: tid("cache-size"),
      updatedAtMs: 100,
      audioUpdatedAtMs: 100,
      sizeBytes: 4,
    };

    const cache = new OpfsAudioCache();
    await cache.hydrate();
    await cache.setPinned(tPin, true);
    await cache.write(
      tTransient.id,
      new Uint8Array([9, 8, 7, 6]).buffer,
      audioRevisionOf(tTransient),
    );

    expect(stores.get("grace-pins-v1")!.size).toBeGreaterThan(0);
    expect(cache.isCached(tTransient.id)).toBe(true);

    // Same updatedAtMs and audioUpdatedAtMs (100), but sizeBytes changed 4 -> 5.
    const tPinResized: Track = { ...tPin, sizeBytes: 5 };
    const tTransientResized: Track = { ...tTransient, sizeBytes: 5 };

    const evicted = await cache.evictStaleForTracks([tPinResized, tTransientResized]);
    expect(evicted.has(tTransient.id)).toBe(true);
    expect(cache.isCached(tTransient.id)).toBe(false);

    const stalePins = (await cache.inspectStalePins([tPinResized, tTransientResized])).staleAudio;
    expect(stalePins.map((t) => t.id)).toEqual([tPin.id]);
  });

  it("3. skips catalog scans with no cached records or pins and only records revisions for cached or pinned tracks", async () => {
    const { stores } = setupRound5Env();
    const cache = new OpfsAudioCache();
    const untouchable = new Proxy([] as Array<Track>, {
      get() {
        throw new Error("tracks should not be read when cache and pins are empty");
      },
      has() {
        throw new Error("tracks should not be read when cache and pins are empty");
      },
      ownKeys() {
        throw new Error("tracks should not be read when cache and pins are empty");
      },
    }) as unknown as ReadonlyArray<Track>;
    expect(await cache.evictStaleForTracks(untouchable)).toEqual(new Set());

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })),
    );
    const pinned: Track = {
      ...track,
      id: tid("pin-only"),
      updatedAtMs: 100,
      audioUpdatedAtMs: 100,
      sizeBytes: 4,
    };
    const cached: Track = {
      ...track,
      id: tid("cache-only"),
      updatedAtMs: 100,
      audioUpdatedAtMs: 100,
      sizeBytes: 4,
    };
    const untouched: Track = {
      ...track,
      id: tid("untouched"),
      updatedAtMs: 100,
      audioUpdatedAtMs: 100,
      sizeBytes: 4,
    };
    await cache.setPinned(pinned, true);
    await cache.write(cached.id, new Uint8Array([1, 2, 3, 4]).buffer, audioRevisionOf(cached));
    expect(stores.get("grace-pins-v1")!.size).toBeGreaterThan(0);

    const pinnedUpdated: Track = { ...pinned, updatedAtMs: 200, audioUpdatedAtMs: 200 };
    const evicted = await cache.evictStaleForTracks([pinnedUpdated, cached, untouched]);
    expect(evicted.size).toBe(0);
    const internals = cache as unknown as {
      knownTrackRevisions: Map<TrackId, unknown>;
    };
    expect(internals.knownTrackRevisions.get(pinned.id)).toBe(audioRevisionOf(pinnedUpdated));
    expect(internals.knownTrackRevisions.has(cached.id)).toBe(true);
    expect(internals.knownTrackRevisions.has(untouched.id)).toBe(false);
    expect(await cache.hasCachedTrack(pinned.id)).toBe(false);
  });

  it("4. reconciles queue metadata updates and deleted tracks across Catalog deltas without breaking position or duplicates", async () => {
    const { audios, sockets } = setupRound5Env();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });

    const tA: Track = {
      ...track,
      id: tid("rec-a"),
      title: "Original A",
      durationMs: 180_000,
      sizeBytes: 25_000_000,
      updatedAtMs: 10,
      audioUpdatedAtMs: 10,
    };
    const tB: Track = {
      ...track,
      id: tid("rec-b"),
      title: "Original B",
      durationMs: 180_000,
      sizeBytes: 25_000_000,
      updatedAtMs: 10,
      audioUpdatedAtMs: 10,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/stats") {
          return Response.json({
            syncCursor: 1,
            trackCount: 2,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
          });
        }
        if (url.startsWith("/api/sync?")) {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [tA, tB],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/history/play") return Response.json({}, { status: 204 });
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 10,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2));

    // Queue with duplicates [tA, tB, tA], playing index 2 (second occurrence of tA).
    await store.playFromList([tA, tB, tA], 2, "Test");
    audios[0]!.currentTime = 42;
    expect(store.getSnapshot().audio.isPlaying).toBe(true);

    // Metadata update for tA and removal of tB: position must stay ~42s, duplicates preserved, queueIndex remapped 2 -> 1.
    const tAUpdated: Track = { ...tA, title: "Renamed A", updatedAtMs: 20 };
    const catalog = (store as unknown as { catalog: Catalog }).catalog;
    await catalog.applyDelta([tAUpdated], [tB.id], 2);

    expect(store.getSnapshot().queue.map((t) => t.title)).toEqual(["Renamed A", "Renamed A"]);
    expect(store.getSnapshot().queueIndex).toBe(1);
    expect(store.getSnapshot().currentTrack?.title).toBe("Renamed A");
    expect(store.getSnapshot().audio.isPlaying).toBe(true);
    expect((store as unknown as { engine: WebAudioEngine }).engine.getPositionMs()).toBe(42_000);

    // Removing the active track itself resets playback cleanly.
    await catalog.applyDelta([], [tA.id], 3);
    expect(store.getSnapshot().queue).toEqual([]);
    expect(store.getSnapshot().queueIndex).toBe(-1);
    expect(store.getSnapshot().currentTrack).toBeNull();
    expect(store.getSnapshot().audio.isPlaying).toBe(false);
    unsub();
  });

  it("4. commits user-scoped cold-start boundaryCursor and drains post-boundary events + preserves mid-bootstrap WS favorites", async () => {
    const { localMap, sockets } = setupRound5Env();
    vi.stubGlobal("navigator", { onLine: true });

    const t1: Track = { ...track, id: tid("boot-1"), title: "Boot 1" };
    const tFavWs: Track = { ...track, id: tid("boot-fav-ws"), title: "Boot Fav WS" };
    let releaseFavHttp!: () => void;
    const favHttpGate = new Promise<void>((resolve) => {
      releaseFavHttp = resolve;
    });
    const fetchUrls: Array<string> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchUrls.push(url);
        if (url === "/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 15,
            serverMaxCursor: 15,
            hasMore: false,
            upsertedTracks: [t1],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") {
          await favHttpGate;
          return Response.json({ trackIds: [], favoritedAtMs: {} });
        }
        if (url === "/api/history?limit=24") {
          return Response.json({ entries: [] });
        }
        if (url === "/api/queue") {
          return Response.json({
            userId: "u1",
            trackIds: [],
            currentIndex: -1,
            positionMs: 0,
            isPlaying: false,
            revision: 1,
            membershipRevision: 1,
            updatedAtMs: 100,
          });
        }
        if (url.startsWith("/api/sync/events?cursor=15")) {
          return Response.json({
            fromCursor: 15,
            cursor: 16,
            serverMaxCursor: 16,
            hasMore: false,
            events: [{ _tag: "TrackUpserted", cursor: 16, track: tFavWs }],
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    // Start cold-start bootstrap from Hello with boundary syncCursor 15.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 15,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 100,
        },
      }),
    });

    // Wait until /api/sync?cursor=0 was fetched and /api/favorites is suspended in flight.
    await vi.waitFor(() => expect(fetchUrls).toContain("/api/favorites"));

    // Mid-bootstrap WS arrives with FavoritesUpdated AND cursor 16 (> boundaryCursor 15).
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "FavoritesUpdated", trackIds: [tFavWs.id] }),
    });
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 16 }),
    });

    // Now resolve the stale HTTP /api/favorites [] response.
    releaseFavHttp();

    // Expect boundaryCursor 15 to drain cleanly to 16 (without looping back to 0) and keep WS favorite!
    await vi.waitFor(() => expect(localMap.get("grace.catalogCursor.v1")).toBe("16"));
    expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual([t1.id, tFavWs.id]);
    expect(store.getSnapshot().favoriteIds.has(tFavWs.id)).toBe(true);
    expect(fetchUrls.filter((u) => u === "/api/sync?cursor=0&limit=1000")).toHaveLength(1);
    expect(fetchUrls.some((u) => u.startsWith("/api/sync/events?cursor=15"))).toBe(true);
    unsub();
  });

  it("5. sends compact UpdatePlaybackState on 1000-song queue, reconciles HTTP 409, and retains hidden pauses", async () => {
    const { doc, docListeners, sockets, winListeners } = setupRound5Env();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });

    const bigCatalog: Array<Track> = Array.from({ length: 1_000 }, (_, i) => ({
      ...track,
      id: tid(`big-${i}`),
      title: `Song ${i}`,
      durationMs: 180_000,
      sizeBytes: 25_000_000,
      updatedAtMs: 100,
      audioUpdatedAtMs: 100,
    }));
    const bigIds = bigCatalog.map((t) => t.id);

    const patchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    let nextPatchStatus: "ok" | "409" | "reject" = "ok";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: bigCatalog,
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/history/play") return Response.json({}, { status: 204 });
        if (url === "/api/queue/state") {
          patchCalls.push({ url, init });
          if (nextPatchStatus === "reject") {
            throw new Error("Network down");
          }
          if (nextPatchStatus === "409") {
            return Response.json(
              {
                queue: {
                  userId: "u1",
                  trackIds: bigIds,
                  currentIndex: 1,
                  positionMs: 0,
                  isPlaying: false,
                  revision: 12,
                  membershipRevision: 12,
                  updatedAtMs: 200,
                },
              },
              { status: 409 },
            );
          }
          return Response.json({
            userId: "u1",
            trackIds: bigIds,
            currentIndex: 1,
            positionMs: 0,
            isPlaying: false,
            revision: 11,
            membershipRevision: 10,
            updatedAtMs: 150,
          });
        }
        if (url === "/api/queue") {
          return Response.json({
            userId: "u1",
            trackIds: bigIds,
            currentIndex: 0,
            positionMs: 0,
            isPlaying: false,
            revision: 10,
            membershipRevision: 10,
            updatedAtMs: 100,
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    const initialQueue: PlaybackQueueState = {
      userId: "u1" as UserId,
      trackIds: bigIds,
      currentIndex: 0,
      positionMs: 0,
      isPlaying: false,
      revision: 10,
      membershipRevision: 10,
      updatedAtMs: 100,
    };
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: initialQueue,
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().queue).toHaveLength(1_000));

    // Track transition within synced 1000-song queue must use compact UpdatePlaybackState (< 250 bytes).
    sockets[0]!.send.mockClear();
    await store.playQueueAt(1);
    expect(sockets[0]!.send).toHaveBeenCalledTimes(1);
    const frame = sockets[0]!.send.mock.calls[0]![0] as string;
    expect(frame.length).toBeLessThan(250);
    expect(frame).not.toContain("trackIds");
    expect(JSON.parse(frame)).toMatchObject({
      _tag: "UpdatePlaybackState",
      input: {
        baseRevision: 10,
        currentIndex: 1,
        isPlaying: true,
      },
    });

    // Hidden pause while WebSocket is closed must send keepalive PATCH /api/queue/state.
    sockets[0]!.readyState = 3;
    doc.hidden = true;
    for (const cb of docListeners.get("visibilitychange") ?? []) cb();
    nextPatchStatus = "ok";
    store.togglePlay();
    await vi.waitFor(() => expect(patchCalls).toHaveLength(1));
    expect(patchCalls[0]!.init?.method).toBe("PATCH");
    expect(patchCalls[0]!.init?.keepalive).toBe(true);
    expect(JSON.parse(String(patchCalls[0]!.init?.body))).toMatchObject({
      baseRevision: 10,
      currentIndex: 1,
      isPlaying: false,
    });

    // HTTP 409 returns newer server queue revision 12 and reconciles local state.
    nextPatchStatus = "409";
    doc.hidden = false;
    sockets[0]!.readyState = 1;
    await store.playQueueAt(1);
    sockets[0]!.readyState = 3;
    store.togglePlay();
    await vi.waitFor(() => expect(store.getSnapshot().queueRevision).toBe(12));

    // Failed offline hidden pause is retained in pendingPublish and flushed on next Hello / online.
    nextPatchStatus = "reject";
    sockets[0]!.readyState = 1;
    await store.playQueueAt(1);
    sockets[0]!.readyState = 3;
    doc.hidden = true;
    for (const cb of docListeners.get("visibilitychange") ?? []) cb();
    store.togglePlay();
    await vi.waitFor(() => expect(patchCalls).toHaveLength(3));

    nextPatchStatus = "ok";
    sockets[0]!.readyState = 1;
    doc.hidden = false;
    for (const cb of winListeners.get("online") ?? []) cb();
    sockets[0]!.send.mockClear();
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: { ...initialQueue, revision: 12, membershipRevision: 12 },
      }),
    });
    expect(sockets[0]!.send).toHaveBeenCalled();
    expect(JSON.parse(sockets[0]!.send.mock.calls[0]![0] as string)).toMatchObject({
      _tag: "UpdatePlaybackState",
      input: { isPlaying: false },
    });
    unsub();
  });

  it("6. primes one AudioContext during the play gesture and suspends it after sleep-timer end-of-song", async () => {
    vi.useFakeTimers();
    const { audios, contexts, sockets } = setupRound5Env();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });

    const tWan1: Track = {
      ...track,
      id: tid("wan-1"),
      durationMs: 180_000,
      sizeBytes: 25_000_000,
    };
    const tWan2: Track = {
      ...track,
      id: tid("wan-2"),
      durationMs: 180_000,
      sizeBytes: 25_000_000,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/stats") {
          return Response.json({
            syncCursor: 1,
            trackCount: 2,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
          });
        }
        if (url.startsWith("/api/sync?")) {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [tWan1, tWan2],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/history/play") return Response.json({}, { status: 204 });
        return new Response(null, { status: 404 });
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 100,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2));

    // Part A: Media-element playback primes one AudioContext for later gapless handoff and keeps it suspended.
    await store.playFromList([tWan1, tWan2], 0, "WAN");
    audios[0]!.duration = 180;
    audios[0]!.emit("loadedmetadata");
    await vi.advanceTimersByTimeAsync(150_000);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.state).toBe("suspended");

    // Part B: Ending a media track via sleep timer suspends a running primed context.
    const tShortCached: Track = {
      ...track,
      id: tid("short-cached"),
      durationMs: 2_000,
      sizeBytes: 4,
    };
    const cache = (store as unknown as { cache: OpfsAudioCache }).cache;
    const engine = (store as unknown as { engine: WebAudioEngine }).engine;
    await cache.write(
      tShortCached.id,
      new Uint8Array([1, 2, 3, 4]).buffer,
      audioRevisionOf(tShortCached),
    );
    // Warm up context by briefly starting a cached small track via engine.loadAndPlay, then switch back to media fallback.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 })),
    );
    await engine.loadAndPlay(tShortCached, undefined, 0, { userGesture: true });
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.resume).toHaveBeenCalled();

    await store.playFromList([tWan2], 0, "WAN");
    contexts[0]!.state = "running";
    contexts[0]!.suspend.mockClear();
    store.setSleepTimer("end-of-track");
    audios.at(-1)!.emit("ended");
    await vi.advanceTimersByTimeAsync(3_500);
    expect(contexts[0]!.suspend).toHaveBeenCalled();
    unsub();
  });

  it("7. recalculates lookahead and media commit timers on setPlaybackRate changes", async () => {
    vi.useFakeTimers();
    const { audios } = setupRound5Env();
    vi.stubGlobal("location", {
      hostname: "grace.c-137.me",
      href: "https://grace.c-137.me/",
      protocol: "https:",
    });
    vi.stubGlobal("navigator", {
      onLine: true,
      connection: { type: "wifi", downlink: 1 },
    });

    const lookaheadFetches: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        lookaheadFetches.push(url);
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      }),
    );

    const tWan1: Track = {
      ...track,
      id: tid("rate-1"),
      durationMs: 180_000,
      sizeBytes: 25_000_000,
    };
    const tShortNext: Track = {
      ...track,
      id: tid("rate-next-short"),
      durationMs: 10_000,
      sizeBytes: 1_000_000,
    };

    const cache = new OpfsAudioCache();
    const onSnapshot = vi.fn();
    const engine = new WebAudioEngine(cache, onSnapshot, vi.fn());
    await engine.loadAndPlay(tWan1, tShortNext, 0);

    // 1 Mbps downlink at 25% utilization needs 32s plus 6s safety for 1 MB, so lookahead starts 38s before end.
    // At 2x, lookahead triggers at 71s instead of 142s.
    engine.setPlaybackRate(2);
    await vi.advanceTimersByTimeAsync(70_900);
    expect(lookaheadFetches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(150);
    expect(lookaheadFetches).toContain(`/api/tracks/${tShortNext.id}/stream`);

    // Slow down: 0.5x doubles the 142s remaining delay to 284s.
    lookaheadFetches.length = 0;
    await engine.loadAndPlay(tWan1, tShortNext, 0);
    engine.setPlaybackRate(0.5);
    await vi.advanceTimersByTimeAsync(283_900);
    expect(lookaheadFetches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(150);
    expect(lookaheadFetches).toContain(`/api/tracks/${tShortNext.id}/stream`);

    // Also verify LAN mediaCommitTimer recalculation when nextMedia is armed with preload = "metadata".
    vi.stubGlobal("location", {
      hostname: "127.0.0.1",
      href: "http://127.0.0.1/",
      protocol: "http:",
    });
    const tWan2: Track = {
      ...track,
      id: tid("rate-wan-2"),
      durationMs: 180_000,
      sizeBytes: 25_000_000,
    };
    audios.length = 0;
    await engine.loadAndPlay(tWan1, tWan2, 0);
    // On private origin, lookahead arms nextMedia at 60s (120s remaining -> commit wait 90s at 1x).
    audios[0]!.currentTime = 60;
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(audios).toHaveLength(2));
    expect(audios[1]!.preload).toBe("metadata");

    // Switching playbackRate to 2x recalculates mediaCommitTimer from 90s to 45s.
    engine.setPlaybackRate(2);
    await vi.advanceTimersByTimeAsync(44_900);
    expect(audios[1]!.preload).toBe("metadata");
    await vi.advanceTimersByTimeAsync(200);
    expect(audios[1]!.preload).toBe("auto");
  });

  it("8. suppresses remote lyrics downloads unless lyricsVisible && appVisible, then loads on reveal", async () => {
    const { doc, sockets } = setupRound5Env();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });

    const lyricTrack1: Track = {
      ...track,
      id: tid("lyr-1"),
      hasLyrics: true,
      durationMs: 180_000,
      sizeBytes: 25_000_000,
    };
    const lyricTrack2: Track = {
      ...track,
      id: tid("lyr-2"),
      hasLyrics: true,
      durationMs: 180_000,
      sizeBytes: 25_000_000,
    };
    const fetchUrls: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        fetchUrls.push(url);
        if (url === "/api/stats") {
          return Response.json({
            syncCursor: 1,
            trackCount: 2,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
          });
        }
        if (url.startsWith("/api/sync?")) {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [lyricTrack1, lyricTrack2],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/history/play") return Response.json({}, { status: 204 });
        if (url.endsWith("/lyrics")) {
          return Response.json({
            trackId: lyricTrack2.id,
            format: "lrc",
            lines: [{ voice: "lead", startMs: 0, endMs: 1000, text: "hello", words: [] }],
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 100,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(2));

    // Default lyricsVisible is false -> zero remote lyrics downloads across track transitions.
    doc.hidden = true;
    await store.playFromList([lyricTrack1, lyricTrack2], 0, "Lyrics test");
    await store.playQueueAt(1);
    expect(fetchUrls.filter((u) => u.endsWith("/lyrics"))).toHaveLength(0);

    // Even when visible on screen, lyricsVisible=false prevents fetching until setLyricsVisible(true).
    doc.hidden = false;
    await store.playQueueAt(1);
    expect(fetchUrls.filter((u) => u.endsWith("/lyrics"))).toHaveLength(0);

    // Revealing lyrics triggers immediate load of current track's lyrics.
    store.setLyricsVisible(true);
    await vi.waitFor(() => expect(fetchUrls).toContain(`/api/tracks/${lyricTrack2.id}/lyrics`));
    await vi.waitFor(() => expect(store.getSnapshot().lyricsStatus).toBe("ready"));
    unsub();
  });

  it("9. keeps unknown-duration fallback elapsed position unclamped and emits resolved duration on durationchange", async () => {
    vi.useFakeTimers();
    const { audios } = setupRound5Env();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });

    const lookaheadFetches: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        lookaheadFetches.push(url);
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      }),
    );

    const unknownTrack: Track = {
      ...track,
      id: tid("unk-1"),
      durationMs: 0,
      sizeBytes: 25_000_000,
    };
    const nextTrack: Track = {
      ...track,
      id: tid("unk-2"),
      durationMs: 10_000,
      sizeBytes: 4,
    };

    const cache = new OpfsAudioCache();
    const snapshots: Array<number> = [];
    const engine = new WebAudioEngine(
      cache,
      (snap) => {
        snapshots.push(snap.durationMs);
      },
      vi.fn(),
    );

    await engine.loadAndPlay(unknownTrack, nextTrack, 10_000);
    const media = audios[0]!;
    media.duration = Number.NaN;
    media.currentTime = 12.5;
    media.emit("loadedmetadata");
    expect(media.currentTime).toBe(10);
    media.currentTime = 12.5;
    // Unclamped when duration is still unknown (0 / NaN).
    expect(engine.getPositionMs()).toBe(12_500);
    expect(engine.getSnapshot().durationMs).toBe(0);

    // When duration resolves later via durationchange, snapshot emits immediately and lookahead arms.
    media.duration = 95;
    media.emit("durationchange");
    expect(engine.getSnapshot().durationMs).toBe(95_000);
    expect(snapshots).toContain(95_000);

    // Rescheduled lookahead for 95s track fires after duration resolved.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(lookaheadFetches).toContain(`/api/tracks/${nextTrack.id}/stream`);
  });

  it("10. schedules zero timers in PlaybackClock when only lyrics subscriber is mounted with plain lyrics", () => {
    vi.useFakeTimers();
    const input = {
      appVisible: true,
      isPlaying: true,
      positionMs: 1_000,
      playbackRate: 1,
      lyricsOffsetMs: 0,
      lyrics: {
        trackId: track.id,
        format: "plain" as const,
        lines: [{ voice: "lead" as const, startMs: 0, endMs: 0, text: "plain line", words: [] }],
      } satisfies LyricsDocument,
    };
    const clock = new PlaybackClock(() => input);
    const unsubLyrics = clock.subscribeClock("lyrics")(() => {});
    expect(vi.getTimerCount()).toBe(0);

    // Adding timeline wakes only on the 1s boundary cadence, never sub-second.
    const timelineTick = vi.fn();
    const unsubTimeline = clock.subscribeClock("timeline")(timelineTick);
    expect(vi.getTimerCount()).toBe(1);
    input.positionMs = 1_500;
    vi.advanceTimersByTime(500);
    expect(timelineTick).not.toHaveBeenCalled();
    input.positionMs = 2_000;
    vi.advanceTimersByTime(500);
    expect(timelineTick).toHaveBeenCalledOnce();

    unsubTimeline();
    unsubLyrics();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Wave 6 Round 6 fixes", () => {
  const setupRound6Env = () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        localMap.set(k, v);
      },
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    });
    const docListeners = new Map<string, Array<() => void>>();
    const doc = {
      hidden: false,
      addEventListener: vi.fn((event: string, cb: () => void) => {
        const list = docListeners.get(event) ?? [];
        list.push(cb);
        docListeners.set(event, list);
      }),
    };
    vi.stubGlobal("document", doc);
    const winListeners = new Map<string, Array<() => void>>();
    vi.stubGlobal("window", {
      addEventListener: vi.fn((event: string, cb: () => void) => {
        const list = winListeners.get(event) ?? [];
        list.push(cb);
        winListeners.set(event, list);
      }),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("location", {
      hostname: "127.0.0.1",
      href: "http://127.0.0.1/",
      protocol: "http:",
    });

    const stores = new Map<string, Map<string, Response>>();
    const putSpies = new Map<string, ReturnType<typeof vi.fn>>();
    const getStore = (name: string) => {
      let s = stores.get(name);
      if (!s) {
        s = new Map();
        stores.set(name, s);
      }
      return s;
    };
    vi.stubGlobal("caches", {
      match: async (key: string, opts?: { readonly cacheName?: string }) =>
        opts?.cacheName ? getStore(opts.cacheName).get(key)?.clone() : undefined,
      open: async (name: string) => {
        const s = getStore(name);
        let putSpy = putSpies.get(name);
        if (!putSpy) {
          putSpy = vi.fn(async (key: string, value: Response) => {
            s.set(key, value);
          });
          putSpies.set(name, putSpy);
        }
        return {
          keys: async () =>
            [...s.keys()].map((path) => ({ url: new URL(path, "http://127.0.0.1").href })),
          match: async (key: string) => s.get(key)?.clone(),
          put: putSpy,
          delete: async (key: string) => s.delete(key),
        };
      },
    });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    class Context {
      state = "running";
      sampleRate = 48_000;
      currentTime = 0;
      createGain() {
        return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
      }
      createBufferSource() {
        return {
          playbackRate: { value: 1, setValueAtTime: vi.fn() },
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
      suspend = vi.fn(async () => {
        this.state = "suspended";
      });
      resume = vi.fn(async () => {
        this.state = "running";
      });
    }
    vi.stubGlobal("AudioContext", Context);

    class MockAudio {
      src = "";
      preload = "";
      playbackRate = 1;
      currentTime = 0;
      duration = Number.NaN;
      paused = true;
      error: { message: string } | null = null;
      listeners = new Map<string, Array<() => void>>();
      setAttribute = vi.fn();
      removeAttribute = vi.fn();
      load = vi.fn();
      play = vi.fn(async () => {
        this.paused = false;
      });
      pause = vi.fn(() => {
        this.paused = true;
      });
      addEventListener(event: string, cb: () => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      removeEventListener(event: string, cb: () => void) {
        const list = this.listeners.get(event);
        if (!list) return;
        this.listeners.set(
          event,
          list.filter((fn) => fn !== cb),
        );
      }
    }
    vi.stubGlobal("Audio", MockAudio);

    return {
      localMap,
      doc,
      docListeners,
      winListeners,
      stores,
      putSpies,
      sockets,
    };
  };

  it("1. schedules zero wakeups in PlaybackClock for absent, empty, or plain lyrics when only lyrics subscriber is mounted", () => {
    vi.useFakeTimers();
    const cases: Array<LyricsDocument | null> = [
      null,
      {
        trackId: track.id,
        format: "ttml",
        lines: [],
      },
      {
        trackId: track.id,
        format: "lrc",
        lines: [],
      },
      {
        trackId: track.id,
        format: "plain",
        lines: [{ voice: "lead", startMs: 0, endMs: 0, text: "plain verse", words: [] }],
      },
    ];

    for (const lyrics of cases) {
      const input = {
        appVisible: true,
        isPlaying: true,
        positionMs: 500,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics,
      };
      const clock = new PlaybackClock(() => input);
      const unsubLyrics = clock.subscribeClock("lyrics")(() => {});
      expect(vi.getTimerCount()).toBe(0);

      const unsubTimeline = clock.subscribeClock("timeline")(() => {});
      expect(vi.getTimerCount()).toBe(1);

      unsubTimeline();
      expect(vi.getTimerCount()).toBe(0);
      unsubLyrics();
    }
  });

  it("2. coalesces rapid Catalog.applyDelta bursts into one Cache.put and withholds durable cursor until persistence succeeds", async () => {
    vi.useFakeTimers();
    const { localMap, doc, docListeners, winListeners, putSpies } = setupRound6Env();

    const published: Array<ReadonlyArray<Track>> = [];
    const catalog = new Catalog((tracks) => {
      published.push(tracks);
    });

    const t1: Track = { ...track, id: tid("burst-1"), title: "Alpha" };
    const t2: Track = { ...track, id: tid("burst-2"), title: "Beta" };
    const t3: Track = { ...track, id: tid("burst-3"), title: "Gamma" };

    await catalog.applyDelta([t1], [], 2);
    await catalog.advanceCursor(3);
    await catalog.applyDelta([t2], [], 4);
    await catalog.applyDelta([t3], [t1.id], 5);
    await catalog.advanceCursor(6);

    // UI listeners receive every update immediately, while Cache Storage and durable cursor stay untouched during the burst.
    expect(published).toHaveLength(3);
    expect(published[2]!.map((t) => t.id)).toEqual([t2.id, t3.id]);
    const catalogPut = putSpies.get("grace-catalog-v1");
    expect(catalogPut).toBeUndefined();
    expect(localMap.has("grace.catalogCursor.v1")).toBe(false);
    expect(localMap.has("grace.catalogCursorMeta.v1")).toBe(false);

    // Advancing past the 250ms debounce persists the coalesced snapshot once and atomically commits cursor 6.
    await vi.advanceTimersByTimeAsync(250);
    await catalog.ready();
    expect(putSpies.get("grace-catalog-v1")).toHaveBeenCalledTimes(1);
    expect(localMap.get("grace.catalogCursor.v1")).toBe("6");

    // Failed Cache.put keeps snapshotDirty=true and refuses to advance durable cursor even on advanceCursor.
    putSpies.get("grace-catalog-v1")!.mockRejectedValueOnce(new Error("QuotaExceeded"));
    await catalog.applyDelta([t1], [], 7);
    await vi.advanceTimersByTimeAsync(250);
    await catalog.ready();
    await catalog.advanceCursor(8);
    expect(localMap.get("grace.catalogCursor.v1")).toBe("6");

    // visibilitychange (hidden) and pagehide in GracePlayerStore flush pending dirty catalog writes immediately.
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({})),
    );
    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    const storeCatalog = (store as unknown as { catalog: Catalog }).catalog;

    await storeCatalog.applyDelta([t1], [], 10);
    expect(localMap.get("grace.catalogCursor.v1")).toBe("6");
    doc.hidden = true;
    for (const cb of docListeners.get("visibilitychange") ?? []) cb();
    await storeCatalog.ready();
    expect(localMap.get("grace.catalogCursor.v1")).toBe("10");

    await storeCatalog.applyDelta([t2], [], 11);
    expect(localMap.get("grace.catalogCursor.v1")).toBe("10");
    for (const cb of winListeners.get("pagehide") ?? []) cb();
    await storeCatalog.ready();
    expect(localMap.get("grace.catalogCursor.v1")).toBe("11");
    unsub();
  });

  it("3. applies compact QueueStateUpdated, QueueStateChanged, and PATCH /api/queue/state acks without GET /api/queue when membershipRevision matches, and fetches on mismatch", async () => {
    const { doc, docListeners, sockets } = setupRound6Env();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });

    const t1: Track = {
      ...track,
      id: tid("q-1"),
      title: "Track 1",
      durationMs: 120_000,
      sizeBytes: 25_000_000,
    };
    const t2: Track = {
      ...track,
      id: tid("q-2"),
      title: "Track 2",
      durationMs: 120_000,
      sizeBytes: 25_000_000,
    };
    const t3: Track = {
      ...track,
      id: tid("q-3"),
      title: "Track 3",
      durationMs: 120_000,
      sizeBytes: 25_000_000,
    };

    let getQueueCalls = 0;
    let serverMembershipRev = 10;
    let serverQueueRevision = 10;
    let serverCurrentIndex = 0;
    let serverPositionMs = 0;
    let serverQueueTracks = [t1.id, t2.id];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [t1, t2, t3],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/history/play") return Response.json({}, { status: 204 });
        if (url === "/api/queue" && (!init?.method || init.method === "GET")) {
          getQueueCalls += 1;
          return Response.json({
            userId: "u1",
            trackIds: serverQueueTracks,
            currentIndex: serverCurrentIndex,
            positionMs: serverPositionMs,
            isPlaying: false,
            revision: serverQueueRevision,
            membershipRevision: serverMembershipRev,
            updatedAtMs: 500,
          });
        }
        if (url === "/api/queue/state" && init?.method === "PATCH") {
          return Response.json({
            userId: "u1",
            currentIndex: 1,
            positionMs: 7_500,
            isPlaying: false,
            revision: 13,
            membershipRevision: 10,
            updatedAtMs: 400,
          });
        }
        if (url.startsWith("/api/sync/events?cursor=1")) {
          return Response.json({
            fromCursor: 1,
            cursor: 2,
            serverMaxCursor: 2,
            hasMore: false,
            events: [
              {
                _tag: "QueueStateChanged",
                cursor: 2,
                state: {
                  userId: "u1",
                  currentIndex: 1,
                  positionMs: 9_000,
                  isPlaying: false,
                  revision: 12,
                  membershipRevision: 10,
                  updatedAtMs: 300,
                },
              },
            ],
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [t1.id, t2.id],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 10,
          membershipRevision: 10,
          updatedAtMs: 100,
        },
      }),
    });

    await vi.waitFor(() => expect(store.getSnapshot().queue).toHaveLength(2));
    // Reset counter after cold-start bootstrap (which fetches /api/queue once).
    getQueueCalls = 0;

    // 3a. WS QueueStateUpdated with matching membershipRevision=10 updates index, position, and revision with zero GET /api/queue.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "QueueStateUpdated",
        state: {
          userId: "u1",
          currentIndex: 1,
          positionMs: 5_000,
          isPlaying: false,
          revision: 11,
          membershipRevision: 10,
          updatedAtMs: 200,
        },
      }),
    });
    expect(store.getSnapshot().queueIndex).toBe(1);
    expect(store.getSnapshot().currentTrack?.id).toBe(t2.id);
    expect(store.getSnapshot().queueRevision).toBe(11);
    expect((store as unknown as { engine: WebAudioEngine }).engine.getPositionMs()).toBe(5_000);
    expect(getQueueCalls).toBe(0);

    // 3b. /api/sync/events QueueStateChanged with matching membershipRevision=10 updates state with zero GET /api/queue.
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 2 }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().queueRevision).toBe(12));
    expect((store as unknown as { engine: WebAudioEngine }).engine.getPositionMs()).toBe(9_000);
    expect(getQueueCalls).toBe(0);

    // 3c. Compact PATCH /api/queue/state 200 ack (zero trackIds) with matching membershipRevision=10 updates revision=13 with zero GET /api/queue.
    await store.playQueueAt(1);
    sockets[0]!.readyState = 3;
    doc.hidden = true;
    for (const cb of docListeners.get("visibilitychange") ?? []) cb();
    store.togglePlay();
    await vi.waitFor(() => expect(store.getSnapshot().queueRevision).toBe(13));
    expect(getQueueCalls).toBe(0);

    // 3d. WS QueueStateUpdated with mismatched membershipRevision=11 triggers GET /api/queue to sync membership.
    doc.hidden = false;
    sockets[0]!.readyState = 1;
    serverMembershipRev = 11;
    serverQueueRevision = 15;
    serverCurrentIndex = 2;
    serverPositionMs = 12_000;
    serverQueueTracks = [t1.id, t2.id, t3.id];
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "QueueStateUpdated",
        state: {
          userId: "u1",
          currentIndex: 2,
          positionMs: 12_000,
          isPlaying: false,
          revision: 15,
          membershipRevision: 11,
          updatedAtMs: 500,
        },
      }),
    });
    await vi.waitFor(() => expect(getQueueCalls).toBe(1));
    await vi.waitFor(() => expect(store.getSnapshot().queue).toHaveLength(3));
    expect(store.getSnapshot().queueIndex).toBe(2);
    expect(store.getSnapshot().currentTrack?.id).toBe(t3.id);
    expect(store.getSnapshot().queueRevision).toBe(15);
    unsub();
  });

  it("4. does not advance userSyncCursor or Catalog cursor past serverMaxCursor from global stats.syncCursor", async () => {
    const { localMap, sockets } = setupRound6Env();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });

    const t1: Track = { ...track, id: tid("cur-1"), title: "Cursor 1" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 5,
            serverMaxCursor: 5,
            hasMore: false,
            upsertedTracks: [t1],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/queue") {
          return Response.json({
            userId: "u1",
            trackIds: [],
            currentIndex: -1,
            positionMs: 0,
            isPlaying: false,
            revision: 1,
            membershipRevision: 1,
            updatedAtMs: 100,
          });
        }
        if (url === "/api/scan") {
          return Response.json({
            scannedFiles: 1,
            indexedTracks: 0,
            skippedUnchanged: 1,
            removedTracks: 0,
            lyricsIndexed: 0,
            coversExtracted: 0,
            syncCursor: 25,
          });
        }
        if (url === "/api/stats") {
          return Response.json({
            trackCount: 1,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
            syncCursor: 25,
          });
        }
        if (url === "/api/sync?cursor=5&limit=200") {
          return Response.json({
            fromCursor: 5,
            cursor: 5,
            serverMaxCursor: 5,
            hasMore: false,
            upsertedTracks: [],
            removedTrackIds: [],
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 5,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 100,
        },
      }),
    });

    await vi.waitFor(() => expect(localMap.get("grace.catalogCursor.v1")).toBe("5"));
    expect(JSON.parse(localMap.get("grace.syncState.v1") ?? "{}").cursor).toBe(5);

    // Triggering scan returns global stats.syncCursor=25 while user-scoped serverMaxCursor is still 5.
    await store.triggerScan();
    const storeCatalog = (store as unknown as { catalog: Catalog }).catalog;
    await storeCatalog.ready();

    expect(storeCatalog.getCursor()).toBe(5);
    expect(localMap.get("grace.catalogCursor.v1")).toBe("5");
    expect(JSON.parse(localMap.get("grace.syncState.v1") ?? "{}").cursor).toBe(5);
    expect((store as unknown as { userSyncCursor: number }).userSyncCursor).toBe(5);
    unsub();
  });
});

describe("Wave 7 Round 7 gapless lookahead preservation", () => {
  const setupRound7Env = () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        localMap.set(k, v);
      },
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    });
    const docListeners = new Map<string, Array<() => void>>();
    const doc = {
      hidden: false,
      addEventListener: vi.fn((event: string, cb: () => void) => {
        const list = docListeners.get(event) ?? [];
        list.push(cb);
        docListeners.set(event, list);
      }),
    };
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("location", {
      hostname: "127.0.0.1",
      href: "http://127.0.0.1/",
      protocol: "http:",
    });
    vi.stubGlobal("navigator", {
      onLine: true,
      connection: { type: "wifi" },
      maxTouchPoints: 0,
    });

    const stores = new Map<string, Map<string, Response>>();
    const getStore = (name: string) => {
      let s = stores.get(name);
      if (!s) {
        s = new Map();
        stores.set(name, s);
      }
      return s;
    };
    vi.stubGlobal("caches", {
      match: async (key: string, opts?: { readonly cacheName?: string }) =>
        opts?.cacheName ? getStore(opts.cacheName).get(key)?.clone() : undefined,
      open: async (name: string) => {
        const s = getStore(name);
        return {
          keys: async () =>
            [...s.keys()].map((path) => ({ url: new URL(path, "http://127.0.0.1").href })),
          match: async (key: string) => s.get(key)?.clone(),
          put: async (key: string, value: Response) => s.set(key, value),
          delete: async (key: string) => s.delete(key),
        };
      },
    });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    class Context {
      state = "running";
      sampleRate = 48_000;
      currentTime = 0;
      createGain() {
        return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
      }
      createBufferSource() {
        return {
          playbackRate: { value: 1, setValueAtTime: vi.fn() },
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
      suspend = vi.fn(async () => {
        this.state = "suspended";
      });
      resume = vi.fn(async () => {
        this.state = "running";
      });
    }
    vi.stubGlobal("AudioContext", Context);

    return { sockets };
  };

  const makeTracks = () => {
    const tA: Track = {
      ...track,
      id: tid("w7-a"),
      title: "Track A",
      durationMs: 2_000,
      sizeBytes: 4,
    };
    const tB: Track = {
      ...track,
      id: tid("w7-b"),
      title: "Track B",
      durationMs: 2_000,
      sizeBytes: 4,
    };
    const tC: Track = {
      ...track,
      id: tid("w7-c"),
      title: "Track C",
      durationMs: 2_000,
      sizeBytes: 4,
    };
    const tD: Track = {
      ...track,
      id: tid("w7-d"),
      title: "Track D",
      durationMs: 2_000,
      sizeBytes: 4,
    };
    return { tA, tB, tC, tD };
  };

  it("1. preserves armed lookahead for B when addToQueue or addTracksToQueue appends C after B", async () => {
    setupRound7Env();
    const { tA, tB, tC, tD } = makeTracks();
    const streamFetches: Array<string> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/tracks/")) {
          streamFetches.push(url);
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "content-length": "4" },
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await store.playFromList([tA, tB], 0, "Queue");

    await vi.waitFor(() => expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id));
    expect(streamFetches.filter((u) => u.includes(tB.id))).toHaveLength(1);

    const engine = (store as unknown as { engine: WebAudioEngine }).engine;
    const invalidateSpy = vi.spyOn(engine, "invalidateLookahead");

    store.addToQueue(tC);
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([tA.id, tB.id, tC.id]);
    expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id);
    expect(invalidateSpy).not.toHaveBeenCalled();

    store.addTracksToQueue([tD]);
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([tA.id, tB.id, tC.id, tD.id]);
    expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(streamFetches.filter((u) => u.includes(tB.id))).toHaveLength(1);
    unsub();
  });

  it("2. replaces lookahead and re-arms scheduling for C when playNext inserts C before B", async () => {
    setupRound7Env();
    const { tA, tB, tC } = makeTracks();
    const streamFetches: Array<string> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/tracks/")) {
          streamFetches.push(url);
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "content-length": "4" },
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await store.playFromList([tA, tB], 0, "Queue");
    await vi.waitFor(() => expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id));

    store.playNext(tC);
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([tA.id, tC.id, tB.id]);
    await vi.waitFor(() => expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tC.id));
    expect(streamFetches.some((u) => u.includes(tC.id))).toBe(true);

    // Removing C restores B as upcoming and re-arms B.
    store.removeFromQueue(1);
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([tA.id, tB.id]);
    await vi.waitFor(() => expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id));
    unsub();
  });

  it("3. preserves or re-arms lookahead on remote QueueUpdated and QueueStateUpdated during active playback", async () => {
    const { sockets } = setupRound7Env();
    const { tA, tB, tC } = makeTracks();
    const streamFetches: Array<string> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [tA, tB, tC],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/history/play") return Response.json({}, { status: 204 });
        if (url === "/api/queue") {
          return Response.json({
            userId: "u1",
            trackIds: [tA.id, tB.id],
            currentIndex: 0,
            positionMs: 0,
            isPlaying: false,
            revision: 1,
            membershipRevision: 1,
            updatedAtMs: 100,
          });
        }
        if (url.startsWith("/api/tracks/")) {
          streamFetches.push(url);
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "content-length": "4" },
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [tA.id, tB.id],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          membershipRevision: 1,
          updatedAtMs: 100,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().queue).toHaveLength(2));

    await store.playQueueAt(0);
    await vi.waitFor(() => expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id));
    const bFetchCount = streamFetches.filter((u) => u.includes(tB.id)).length;

    const engine = (store as unknown as { engine: WebAudioEngine }).engine;
    const invalidateSpy = vi.spyOn(engine, "invalidateLookahead");

    // Remote QueueUpdated appends tC after tB: B stays armed with zero invalidation or re-fetch.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "QueueUpdated",
        queue: {
          userId: "u1",
          trackIds: [tA.id, tB.id, tC.id],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: true,
          revision: 2,
          membershipRevision: 2,
          updatedAtMs: 200,
        },
      }),
    });
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([tA.id, tB.id, tC.id]);
    expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(streamFetches.filter((u) => u.includes(tB.id))).toHaveLength(bFetchCount);

    // Remote QueueStateUpdated with matching membershipRevision preserves lookahead while playing tA.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "QueueStateUpdated",
        state: {
          userId: "u1",
          currentIndex: 2,
          positionMs: 500,
          isPlaying: true,
          revision: 3,
          membershipRevision: 2,
          updatedAtMs: 300,
        },
      }),
    });
    expect(store.getSnapshot().queueIndex).toBe(0);
    expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Remote QueueUpdated inserts tC directly after tA: replaces lookahead and re-arms tC.
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "QueueUpdated",
        queue: {
          userId: "u1",
          trackIds: [tA.id, tC.id, tB.id],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: true,
          revision: 4,
          membershipRevision: 3,
          updatedAtMs: 400,
        },
      }),
    });
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([tA.id, tC.id, tB.id]);
    await vi.waitFor(() => expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tC.id));
    expect(streamFetches.some((u) => u.includes(tC.id))).toBe(true);
    unsub();
  });

  it("4. clears lookahead on repeat-one or end-of-track sleep timer and re-arms on cycling back", async () => {
    setupRound7Env();
    const { tA, tB } = makeTracks();
    const streamFetches: Array<string> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/tracks/")) {
          streamFetches.push(url);
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "content-length": "4" },
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await store.playFromList([tA, tB], 0, "Queue");
    await vi.waitFor(() => expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id));
    const bFetchesBeforeCycle = streamFetches.filter((u) => u.includes(tB.id)).length;

    // off -> all: B is still next, so lookahead is preserved with zero re-fetch.
    store.cycleRepeatMode();
    expect(store.getSnapshot().repeatMode).toBe("all");
    expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id);
    expect(streamFetches.filter((u) => u.includes(tB.id))).toHaveLength(bFetchesBeforeCycle);

    // all -> one: clears upcoming lookahead.
    store.cycleRepeatMode();
    expect(store.getSnapshot().repeatMode).toBe("one");
    expect(store.getSnapshot().audio.gaplessArmedTrackId).toBeNull();

    // one -> off: re-arms upcoming lookahead for B.
    store.cycleRepeatMode();
    expect(store.getSnapshot().repeatMode).toBe("off");
    await vi.waitFor(() => expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id));

    // end-of-track sleep timer clears lookahead, and clearing it re-arms B.
    store.setSleepTimer("end-of-track");
    expect(store.getSnapshot().audio.gaplessArmedTrackId).toBeNull();
    store.clearSleepTimer();
    await vi.waitFor(() => expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tB.id));

    // On last track (tB), cycling repeatMode to "all" arms tA.
    await store.playQueueAt(1);
    expect(store.getSnapshot().audio.gaplessArmedTrackId).toBeNull();
    store.cycleRepeatMode();
    expect(store.getSnapshot().repeatMode).toBe("all");
    await vi.waitFor(() => expect(store.getSnapshot().audio.gaplessArmedTrackId).toBe(tA.id));
    unsub();
  });
});

describe("Wave 8 Round 8 shuffle after remote queue update", () => {
  const setupRound8Env = () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        localMap.set(k, v);
      },
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    });
    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("location", {
      hostname: "127.0.0.1",
      href: "http://127.0.0.1/",
      protocol: "http:",
    });
    vi.stubGlobal("navigator", {
      onLine: true,
      connection: { type: "wifi" },
      maxTouchPoints: 0,
    });
    vi.stubGlobal("caches", {
      match: async () => undefined,
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
    });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    class Context {
      state = "running";
      sampleRate = 48_000;
      currentTime = 0;
      createGain() {
        return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
      }
      createBufferSource() {
        return {
          playbackRate: { value: 1, setValueAtTime: vi.fn() },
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
      suspend = vi.fn(async () => {
        this.state = "suspended";
      });
      resume = vi.fn(async () => {
        this.state = "running";
      });
    }
    vi.stubGlobal("AudioContext", Context);

    return { sockets };
  };

  const makeTracks = () => {
    const tA: Track = { ...track, id: tid("w8-a"), title: "Track A" };
    const tB: Track = { ...track, id: tid("w8-b"), title: "Track B" };
    const tC: Track = { ...track, id: tid("w8-c"), title: "Track C" };
    return { tA, tB, tC };
  };

  it("resets shuffle and clears unshuffledQueue on remote QueueUpdated during active playback so toggleShuffle never crashes", async () => {
    const { sockets } = setupRound8Env();
    const { tA, tB, tC } = makeTracks();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [tA, tB, tC],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/history/play") return Response.json({}, { status: 204 });
        if (url === "/api/queue") {
          return Response.json({
            userId: "u1",
            trackIds: [tA.id, tB.id],
            currentIndex: 0,
            positionMs: 0,
            isPlaying: false,
            revision: 1,
            membershipRevision: 1,
            updatedAtMs: 100,
          });
        }
        if (url.startsWith("/api/tracks/")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "content-length": "4" },
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [tA.id, tB.id],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          membershipRevision: 1,
          updatedAtMs: 100,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(3));

    await store.playFromList([tA, tB], 0, "Queue", true);
    expect(store.getSnapshot().shuffle).toBe(true);
    expect(store.getSnapshot().audio.isPlaying).toBe(true);
    expect(store.getSnapshot().currentTrack?.id).toBe(tA.id);
    expect(
      (store as unknown as { unshuffledQueue: ReadonlyArray<Track> | null }).unshuffledQueue,
    ).not.toBeNull();

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "QueueUpdated",
        queue: {
          userId: "u1",
          trackIds: [tA.id, tC.id],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: true,
          revision: 2,
          membershipRevision: 2,
          updatedAtMs: 200,
        },
      }),
    });

    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([tA.id, tC.id]);
    expect(store.getSnapshot().shuffle).toBe(false);
    expect(
      (store as unknown as { unshuffledQueue: ReadonlyArray<Track> | null }).unshuffledQueue,
    ).toBeNull();

    expect(() => store.toggleShuffle()).not.toThrow();
    const afterShuffle = store.getSnapshot();
    expect(afterShuffle.shuffle).toBe(true);
    expect(afterShuffle.queue.every((t) => t !== undefined)).toBe(true);
    expect(afterShuffle.queue).toHaveLength(2);
    expect(new Set(afterShuffle.queue.map((t) => t.id))).toEqual(new Set([tA.id, tC.id]));
    expect(afterShuffle.currentTrack?.id).toBe(tA.id);

    expect(() => store.toggleShuffle()).not.toThrow();
    expect(store.getSnapshot().shuffle).toBe(false);
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([tA.id, tC.id]);
    unsub();
  });

  it("resets shuffle on remote QueueUpdated when paused and defensively filters unresolvable IDs in edit()", async () => {
    const { sockets } = setupRound8Env();
    const { tA, tB, tC } = makeTracks();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [tA, tB, tC],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/history/play") return Response.json({}, { status: 204 });
        if (url === "/api/queue") {
          return Response.json({
            userId: "u1",
            trackIds: [tA.id, tB.id],
            currentIndex: 0,
            positionMs: 0,
            isPlaying: false,
            revision: 1,
            membershipRevision: 1,
            updatedAtMs: 100,
          });
        }
        if (url.startsWith("/api/tracks/")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "content-length": "4" },
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [tA.id, tB.id],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          membershipRevision: 1,
          updatedAtMs: 100,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(3));

    await store.playFromList([tA, tB], 0, "Queue", true);
    store.togglePlay();
    expect(store.getSnapshot().audio.isPlaying).toBe(false);
    expect(store.getSnapshot().shuffle).toBe(true);

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "QueueUpdated",
        queue: {
          userId: "u1",
          trackIds: [tB.id, tC.id],
          currentIndex: 1,
          positionMs: 0,
          isPlaying: false,
          revision: 2,
          membershipRevision: 2,
          updatedAtMs: 200,
        },
      }),
    });

    expect(store.getSnapshot().shuffle).toBe(false);
    expect(
      (store as unknown as { unshuffledQueue: ReadonlyArray<Track> | null }).unshuffledQueue,
    ).toBeNull();
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([tB.id, tC.id]);

    expect(() => store.toggleShuffle()).not.toThrow();
    expect(store.getSnapshot().shuffle).toBe(true);
    expect(store.getSnapshot().queue.every((t) => t !== undefined)).toBe(true);

    // Verify edit() resolves from unshuffledQueue and filters out any unresolvable track IDs.
    const ghost: Track = { ...track, id: tid("w8-ghost"), title: "Ghost" };
    (store as unknown as { unshuffledQueue: ReadonlyArray<Track> | null }).unshuffledQueue = [
      tB,
      ghost,
      tC,
    ];
    expect(() => store.toggleShuffle()).not.toThrow();
    expect(store.getSnapshot().queue.every((t) => t !== undefined)).toBe(true);
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([tB.id, ghost.id, tC.id]);
    expect(store.getSnapshot().queueIndex).toBeGreaterThanOrEqual(0);
    expect(store.getSnapshot().queueIndex).toBeLessThan(store.getSnapshot().queue.length);

    expect(() =>
      (store as unknown as { edit: (command: unknown) => void }).edit({
        _tag: "InsertNext",
        trackId: tid("w8-missing"),
      }),
    ).not.toThrow();
    expect(store.getSnapshot().queue.every((t) => t !== undefined)).toBe(true);
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([tB.id, ghost.id, tC.id]);
    unsub();
  });

  it("resets targetCursor on server cursor rollback instead of looping /api/sync/events", async () => {
    const { sockets } = setupRound8Env();
    let currentCursor = 10;
    const eventRequests: Array<string> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 2,
            serverMaxCursor: 2,
            hasMore: false,
            upsertedTracks: [],
            removedTrackIds: [],
          });
        }
        if (url.startsWith("/api/sync/events")) {
          eventRequests.push(url);
          return Response.json({
            fromCursor: 2,
            cursor: 2,
            serverMaxCursor: 2,
            hasMore: false,
            events: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/queue") {
          return Response.json({
            userId: "u1",
            trackIds: [],
            currentIndex: 0,
            positionMs: 0,
            isPlaying: false,
            revision: 0,
            membershipRevision: 0,
            updatedAtMs: 0,
          });
        }
        return Response.json({});
      }),
    );

    const sync = new LiveSync(
      {
        status: () => {},
        library: async () => {},
        libraryDelta: async () => {},
        queue: () => {},
        favorites: () => {},
        historyEntry: () => {},
        getCursor: () => currentCursor,
        onCursor: (c) => {
          currentCursor = c;
        },
      },
      10,
    );
    sync.reconcile();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0]!.emit("open", {});
    const emptyQueue = {
      userId: "u1",
      trackIds: [],
      currentIndex: 0,
      positionMs: 0,
      isPlaying: false,
      revision: 0,
      membershipRevision: 0,
      updatedAtMs: 0,
    };
    const user = { id: "u1", username: "danie", displayName: "Daniel", role: "admin" };
    // First establish cursor=10 and targetCursor=10, then simulate reconnecting to a
    // restored server whose max cursor rolled back to 2.
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "Hello", user, syncCursor: 10, queue: emptyQueue }),
    });
    await Promise.resolve();
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "Hello", user, syncCursor: 2, queue: emptyQueue }),
    });
    await vi.waitFor(() => expect(currentCursor).toBe(2));
    // Give any runaway drain loop several microtask ticks to fire if unfixed.
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(currentCursor).toBe(2);
    expect(eventRequests.length).toBeLessThanOrEqual(1);
    sync.dispose();
  });

  it("invalidates paused audio buffer on same-track audio revision change and reloads v2 on resume", async () => {
    const { sockets } = setupRound8Env();
    const tV1: Track = {
      ...track,
      id: tid("r6-audio"),
      title: "Audio Track",
      sizeBytes: 4,
      updatedAtMs: 100,
      audioUpdatedAtMs: 100,
    };
    const tV2: Track = {
      ...tV1,
      sizeBytes: 8,
      updatedAtMs: 200,
      audioUpdatedAtMs: 200,
    };
    const streamUrls: Array<string> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [tV1],
            removedTrackIds: [],
          });
        }
        if (url === "/api/sync/events?cursor=1&limit=2000&favorites=delta") {
          return Response.json({
            fromCursor: 1,
            cursor: 2,
            serverMaxCursor: 2,
            hasMore: false,
            events: [
              {
                _tag: "TrackUpserted",
                cursor: 2,
                track: tV2,
              },
            ],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/history/play") return Response.json({}, { status: 204 });
        if (url === "/api/queue") {
          return Response.json({
            userId: "u1",
            trackIds: [],
            currentIndex: 0,
            positionMs: 0,
            isPlaying: false,
            revision: 0,
            membershipRevision: 0,
            updatedAtMs: 0,
          });
        }
        if (url.startsWith("/api/tracks/") && url.includes("/stream")) {
          streamUrls.push(url);
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "content-length": "4" },
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0]!.emit("open", {});
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 0,
          membershipRevision: 0,
          updatedAtMs: 0,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1));

    await store.playFromList([tV1], 0, "Library");
    await vi.waitFor(() => expect(streamUrls.length).toBe(1));

    store.seekTo(600);
    store.togglePlay();
    expect(store.getSnapshot().audio.isPlaying).toBe(false);

    // Push rev 2 with updated audioUpdatedAtMs and sizeBytes while paused.
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 2 }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().currentTrack?.audioUpdatedAtMs).toBe(200));

    // Resuming must fetch the new audio revision instead of replaying rev 1's buffer.
    store.togglePlay();
    await vi.waitFor(() => expect(streamUrls.length).toBe(2));
    unsub();
  });

  it("clears stale lyrics when track revision updates while lyrics are hidden and reloads v2 on reopen", async () => {
    const { sockets } = setupRound8Env();
    const tV1: Track = {
      ...track,
      id: tid("r6-lyr"),
      title: "Lyric Track",
      hasLyrics: true,
      updatedAtMs: 100,
    };
    const tV2: Track = {
      ...tV1,
      updatedAtMs: 200,
    };
    let lyricsVersion = 1;
    let lyricsFetches = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [tV1],
            removedTrackIds: [],
          });
        }
        if (url === "/api/sync/events?cursor=1&limit=2000&favorites=delta") {
          return Response.json({
            fromCursor: 1,
            cursor: 2,
            serverMaxCursor: 2,
            hasMore: false,
            events: [
              {
                _tag: "TrackUpserted",
                cursor: 2,
                track: tV2,
              },
            ],
          });
        }
        if (url.endsWith("/lyrics")) {
          lyricsFetches += 1;
          return Response.json({
            trackId: tV1.id,
            format: "lrc",
            lines: [
              {
                startMs: 0,
                endMs: 1000,
                text: `Line v${lyricsVersion}`,
                voice: "lead",
                words: [],
              },
            ],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/history/play") return Response.json({}, { status: 204 });
        if (url === "/api/queue") {
          return Response.json({
            userId: "u1",
            trackIds: [],
            currentIndex: 0,
            positionMs: 0,
            isPlaying: false,
            revision: 0,
            membershipRevision: 0,
            updatedAtMs: 0,
          });
        }
        if (url.startsWith("/api/tracks/") && url.includes("/stream")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "content-length": "4" },
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0]!.emit("open", {});
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 0,
          membershipRevision: 0,
          updatedAtMs: 0,
        },
      }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1));

    store.setLyricsVisible(true);
    await store.playFromList([tV1], 0, "Library");
    await vi.waitFor(() => expect(store.getSnapshot().lyrics?.lines[0]?.text).toBe("Line v1"));
    expect(lyricsFetches).toBe(1);

    // Leave Lyrics, apply same-track metadata update with lyrics v2, then reopen Lyrics.
    store.setLyricsVisible(false);
    lyricsVersion = 2;
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 2 }),
    });
    await vi.waitFor(() => expect(store.getSnapshot().lyricsStatus).toBe("idle"));
    expect(store.getSnapshot().lyrics).toBeNull();

    store.setLyricsVisible(true);
    await vi.waitFor(() => expect(store.getSnapshot().lyrics?.lines[0]?.text).toBe("Line v2"));
    expect(lyricsFetches).toBe(2);
    unsub();
  });

  it("inspects pinned metadata concurrently in one pass and skips unchanged pins across catalog publishes", async () => {
    const pinAudio = new Map<string, Response>();
    const pinMeta = new Map<string, Response>();
    let listKeysCalls = 0;
    let activeMetaReads = 0;
    let maxConcurrentMetaReads = 0;
    let totalMetaReads = 0;
    const pendingMetaReads: Array<() => void> = [];

    const makeTrack = (i: number, updatedAtMs = 100, audioUpdatedAtMs = 100): Track => ({
      ...track,
      id: `trk_pin_${i}` as TrackId,
      title: `Pinned ${i}`,
      updatedAtMs,
      audioUpdatedAtMs,
    });
    const tracks = Array.from({ length: 6 }, (_, i) => makeTrack(i));
    for (const track of tracks) {
      pinAudio.set(
        `/.grace/pins/${encodeURIComponent(track.id)}`,
        new Response(new Uint8Array([1, 2])),
      );
      const isStaleAudio = track.id === tracks[0]!.id;
      const isStaleMeta = track.id === tracks[1]!.id;
      pinMeta.set(
        `/.grace/pin-meta/${encodeURIComponent(track.id)}`,
        Response.json({
          updatedAtMs: isStaleAudio || isStaleMeta ? 50 : 100,
          audioUpdatedAtMs: isStaleAudio ? 50 : 100,
        }),
      );
    }

    const storage = {
      open: async (name: string) => {
        const map = name === "grace-pins-v1" ? pinAudio : pinMeta;
        return {
          keys: async () => {
            if (name === "grace-pins-v1") listKeysCalls += 1;
            return [...map.keys()].map((path) => ({
              url: new URL(path, "https://grace.test").href,
            }));
          },
          put: async (key: string, value: Response) => {
            map.set(key, value);
          },
          delete: async (key: string) => map.delete(key),
        };
      },
      match: async (key: string, opts?: { readonly cacheName?: string }) => {
        if (opts?.cacheName === "grace-pins-meta-v1") {
          totalMetaReads += 1;
          activeMetaReads += 1;
          maxConcurrentMetaReads = Math.max(maxConcurrentMetaReads, activeMetaReads);
          await new Promise<void>((resolve) => {
            pendingMetaReads.push(resolve);
            if (pendingMetaReads.length === 6) {
              while (pendingMetaReads.length > 0) {
                pendingMetaReads.shift()!();
              }
            }
          });
          activeMetaReads -= 1;
          return pinMeta.get(key)?.clone();
        }
        return pinAudio.get(key)?.clone();
      },
    };
    vi.stubGlobal("caches", storage);

    const cache = new OpfsAudioCache();
    const inspected = await cache.inspectStalePins(tracks);
    expect(listKeysCalls).toBe(1);
    expect(totalMetaReads).toBe(6);
    expect(maxConcurrentMetaReads).toBe(6);
    expect(inspected.staleAudio.map((t) => t.id)).toEqual([tracks[0]!.id]);
    expect(inspected.staleMetadata.map((t) => t.id)).toEqual([tracks[1]!.id]);

    // Now verify GracePlayerStore skips repeated readPinMeta calls when pinned tracks are unchanged.
    const { sockets } = setupRound8Env();
    let metaReadsDuringStore = 0;
    const storeTracks = [makeTrack(10, 100, 100), makeTrack(11, 100, 100)];
    const storePinAudio = new Map<string, Response>([
      [
        `/.grace/pins/${encodeURIComponent(storeTracks[0]!.id)}`,
        new Response(new Uint8Array([1, 2])),
      ],
    ]);
    const storePinMeta = new Map<string, Response>([
      [
        `/.grace/pin-meta/${encodeURIComponent(storeTracks[0]!.id)}`,
        Response.json({ updatedAtMs: 100, audioUpdatedAtMs: 100 }),
      ],
    ]);
    const storeCaches = new Map<string, Map<string, Response>>([
      ["grace-pins-v1", storePinAudio],
      ["grace-pins-meta-v1", storePinMeta],
    ]);
    vi.stubGlobal("caches", {
      open: async (name: string) => {
        let map = storeCaches.get(name);
        if (!map) {
          map = new Map<string, Response>();
          storeCaches.set(name, map);
        }
        return {
          keys: async () =>
            [...map.keys()].map((path) => ({ url: new URL(path, "https://grace.test").href })),
          match: async (key: string) => map.get(key)?.clone(),
          put: async (key: string, value: Response) => {
            map.set(key, value);
          },
          delete: async (key: string) => map.delete(key),
        };
      },
      match: async (key: string, opts?: { readonly cacheName?: string }) => {
        if (opts?.cacheName === "grace-pins-meta-v1") {
          metaReadsDuringStore += 1;
          return storePinMeta.get(key)?.clone();
        }
        return storeCaches
          .get(opts?.cacheName ?? "grace-pins-v1")
          ?.get(key)
          ?.clone();
      },
    });

    let syncStep = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === "/api/me") {
          return Response.json({
            id: "u1",
            username: "danie",
            displayName: "Daniel",
            role: "admin",
          });
        }
        if (url === "/api/stats") {
          return Response.json({
            trackCount: 2,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
            syncCursor: 1,
          });
        }
        if (url === "/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: storeTracks,
            removedTrackIds: [],
          });
        }
        if (url.startsWith("/api/sync/events")) {
          syncStep += 1;
          if (syncStep === 1) {
            // Unrelated unpinned track updated: pinned track 10 must not be re-read from Cache Storage.
            return Response.json({
              fromCursor: 1,
              cursor: 2,
              hasMore: false,
              events: [
                {
                  _tag: "TrackUpserted",
                  cursor: 2,
                  track: makeTrack(11, 200, 100),
                },
              ],
              serverMaxCursor: 2,
            });
          }
          // Pinned track 10 metadata updated: must be re-inspected once.
          return Response.json({
            fromCursor: 2,
            cursor: 3,
            hasMore: false,
            events: [
              {
                _tag: "TrackUpserted",
                cursor: 3,
                track: makeTrack(10, 200, 100),
              },
            ],
            serverMaxCursor: 3,
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/queue") {
          return Response.json({
            userId: "u1",
            trackIds: [],
            currentIndex: 0,
            positionMs: 0,
            isPlaying: false,
            revision: 0,
            membershipRevision: 0,
            updatedAtMs: 0,
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0]!.emit("open", {});
    sockets[0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 0,
          membershipRevision: 0,
          updatedAtMs: 0,
        },
      }),
    });
    await vi.waitFor(() => expect(metaReadsDuringStore).toBe(1));

    // Unrelated track update should not trigger any extra readPinMeta calls.
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 2 }),
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().tracks.find((t) => t.id === storeTracks[1]!.id)?.updatedAtMs).toBe(
        200,
      ),
    );
    await (store as unknown as { revisionReconcileChain: Promise<void> }).revisionReconcileChain;
    expect(metaReadsDuringStore).toBe(1);

    // Pinned track metadata update triggers inspection + refresh.
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 3 }),
    });
    await vi.waitFor(() =>
      expect(store.getSnapshot().tracks.find((t) => t.id === storeTracks[0]!.id)?.updatedAtMs).toBe(
        200,
      ),
    );
    await (store as unknown as { revisionReconcileChain: Promise<void> }).revisionReconcileChain;
    expect(metaReadsDuringStore).toBeGreaterThanOrEqual(2);
    unsub();
  });

  it("loads, saves, and deletes music memories and starts sonic radio", async () => {
    const seed: Track = {
      ...track,
      id: tid("radio-seed"),
      title: "Midnight Rain",
      artist: "Grace Quartet",
      album: "First Light",
      updatedAtMs: 100,
    };
    const neighbor: Track = {
      ...track,
      id: tid("radio-neighbor"),
      title: "Harbor Lights",
      artist: "Grace Quartet",
      album: "First Light",
      updatedAtMs: 101,
    };

    const memoriesStore: Array<Record<string, unknown>> = [
      {
        id: "mem_existing",
        userId: "usr_danie",
        trackId: seed.id,
        recognizedTitle: seed.title,
        recognizedArtist: seed.artist,
        heardAtMs: 1_700_000_000_000,
        placeLabel: "Old quarter",
        note: "Warm speakers",
        source: "playback",
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/memories" && (!init?.method || init.method === "GET")) {
          return Response.json({ memories: memoriesStore });
        }
        if (url === "/api/memories" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          const created = {
            id: "mem_created",
            userId: "usr_danie",
            trackId: body.trackId,
            recognizedTitle: body.recognizedTitle,
            recognizedArtist: body.recognizedArtist,
            heardAtMs: 1_700_000_050_000,
            placeLabel: body.placeLabel,
            note: body.note,
            source: body.source ?? "playback",
          };
          memoriesStore.unshift(created);
          return Response.json(created, { status: 201 });
        }
        if (url === "/api/memories/mem_created" && init?.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        if (url === `/api/tracks/${encodeURIComponent(seed.id)}/similar?limit=25`) {
          return Response.json({
            seedTrackId: seed.id,
            source: "audiomuse",
            tracks: [neighbor],
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    await store.loadMemories();
    expect(store.getSnapshot().memories.map((m) => m.id)).toEqual(["mem_existing"]);

    const saved = await store.saveMemory({
      trackId: neighbor.id,
      recognizedTitle: neighbor.title,
      recognizedArtist: neighbor.artist,
      placeLabel: "Airport lounge",
      note: "Late flight",
      source: "playback",
    });
    expect(saved?.id).toBe("mem_created");
    expect(store.getSnapshot().memories.map((m) => m.id)).toEqual(["mem_created", "mem_existing"]);

    const deleted = await store.deleteMemory(
      "mem_created" as typeof saved extends null ? never : NonNullable<typeof saved>["id"],
    );
    expect(deleted).toBe(true);
    expect(store.getSnapshot().memories.map((m) => m.id)).toEqual(["mem_existing"]);

    // Stub playFromList so we verify sonic radio builds [seed, ...similar] without touching audio hardware.
    const playSpy = vi.spyOn(store, "playFromList").mockResolvedValue(undefined);
    await store.startSonicRadio(seed);
    expect(playSpy).toHaveBeenCalledWith([seed, neighbor], 0, "Sonic radio: Midnight Rain", false);
    expect(store.getSnapshot().statusMessage).toBe("Sonic radio queued 1 song (ML ranked).");
  });

  it("computes desired offline policy pins across favorites, recent, combined, and custom modes", () => {
    const tracks: ReadonlyArray<Track> = [
      { ...track, id: tid("a") },
      { ...track, id: tid("b") },
      { ...track, id: tid("c") },
      { ...track, id: tid("d") },
      { ...track, id: tid("od_yt_unupgraded") },
      { ...track, id: tid("env_home::od_yt_scoped") },
    ];
    const favorites = new Set([
      tid("a"),
      tid("c"),
      tid("od_yt_unupgraded"),
      tid("env_home::od_yt_scoped"),
      tid("missing"),
    ]);
    const recent = [tid("d"), tid("od_yt_unupgraded"), tid("b"), tid("c"), tid("missing")];

    expect([...computeDesiredPolicyPins("custom", tracks, favorites, recent)]).toEqual([]);
    expect([...computeDesiredPolicyPins("favorites", tracks, favorites, recent)]).toEqual([
      tid("a"),
      tid("c"),
      tid("od_yt_unupgraded"),
      tid("env_home::od_yt_scoped"),
    ]);
    expect([...computeDesiredPolicyPins("recent", tracks, favorites, recent, 2)]).toEqual([
      tid("d"),
      tid("od_yt_unupgraded"),
    ]);
    expect([...computeDesiredPolicyPins("favorites_recent", tracks, favorites, recent, 2)]).toEqual(
      [tid("a"), tid("c"), tid("od_yt_unupgraded"), tid("env_home::od_yt_scoped"), tid("d")],
    );
  });

  it("computes desired offline policy pins identically with a lookup map", () => {
    const tracks: ReadonlyArray<Track> = [
      { ...track, id: tid("lookup-a") },
      { ...track, id: tid("lookup-b") },
      { ...track, id: tid("lookup-c") },
      { ...track, id: tid("local_lookup") },
      { ...track, id: tid("od_yt_lookup") },
      { ...track, id: tid("env_home::od_yt_lookup_scoped") },
    ];
    const lookup = new Map(tracks.map((item) => [item.id, item.title]));
    const favorites = new Set([
      tid("lookup-a"),
      tid("lookup-c"),
      tid("local_lookup"),
      tid("od_yt_lookup"),
      tid("env_home::od_yt_lookup_scoped"),
      tid("lookup-missing"),
    ]);
    const recent = [
      tid("lookup-b"),
      tid("od_yt_lookup"),
      tid("lookup-c"),
      tid("env_home::od_yt_lookup_scoped"),
      tid("lookup-missing"),
    ];
    for (const policy of ["favorites", "recent", "favorites_recent", "custom"] as const) {
      for (const limit of [1, 2, 25]) {
        expect([
          ...computeDesiredPolicyPins(policy, tracks, favorites, recent, limit, lookup),
        ]).toEqual([...computeDesiredPolicyPins(policy, tracks, favorites, recent, limit)]);
      }
    }
    expect([
      ...computeDesiredPolicyPins("favorites_recent", tracks, favorites, recent, 25, lookup),
    ]).toEqual([
      tid("lookup-a"),
      tid("lookup-c"),
      tid("od_yt_lookup"),
      tid("env_home::od_yt_lookup_scoped"),
      tid("lookup-b"),
    ]);
  });

  it("caches track lookup maps by tracks array identity", () => {
    const first = { ...track, id: tid("index-a") };
    const second = { ...track, id: tid("index-b") };
    const tracks = [first, second];
    const cached = tracksByIdFor(tracks);
    expect(cached.get(first.id)).toBe(first);
    expect(tracksByIdFor(tracks)).toBe(cached);
    const third = { ...track, id: tid("index-c") };
    const nextTracks = [...tracks, third];
    const next = tracksByIdFor(nextTracks);
    expect(next).not.toBe(cached);
    expect(next.get(third.id)).toBe(third);
  });

  it("bounds the GracePlayerStore lyrics cache and refetches evicted lyrics", async () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => void localMap.set(k, v),
      removeItem: (k: string) => void localMap.delete(k),
    });
    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
    vi.stubGlobal("caches", {
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
      match: async () => undefined,
    });
    vi.stubGlobal(
      "WebSocket",
      class {
        static OPEN = 1;
        readyState = 1;
        addEventListener = vi.fn();
        send = vi.fn();
        close = vi.fn();
      },
    );
    vi.stubGlobal(
      "AudioContext",
      class {
        state = "running";
        sampleRate = 48_000;
        currentTime = 0;
        createGain() {
          return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
        }
        createBufferSource() {
          return {
            playbackRate: { value: 1, setValueAtTime: vi.fn() },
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
      },
    );
    const requested: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        requested.push(url);
        if (url.endsWith("/lyrics")) {
          const rawId = decodeURIComponent(url.split("/")[3] ?? "");
          return Response.json({
            trackId: rawId,
            format: "lrc",
            lines: [{ voice: "lead", startMs: 0, endMs: 1000, text: `Lyric ${rawId}`, words: [] }],
          });
        }
        return Response.json({});
      }),
    );
    const store = new GracePlayerStore();
    const internals = store as unknown as {
      lyricsCache: {
        readonly size: number;
        has(id: TrackId): boolean;
        get(
          id: TrackId,
        ): { readonly updatedAtMs: number; readonly doc: LyricsDocument | null } | undefined;
      };
      loadLyricsFor: (item: Track, force?: boolean, allowNetwork?: boolean) => Promise<void>;
    };
    for (let i = 0; i < 129; i += 1) {
      await internals.loadLyricsFor(
        { ...track, id: tid(`lyr-${i}`), hasLyrics: false, updatedAtMs: 100 },
        false,
        false,
      );
    }
    expect(internals.lyricsCache.size).toBe(128);
    expect(internals.lyricsCache.has(tid("lyr-0"))).toBe(false);
    expect(internals.lyricsCache.has(tid("lyr-1"))).toBe(true);

    await internals.loadLyricsFor(
      { ...track, id: tid("lyr-0"), hasLyrics: true, updatedAtMs: 200 },
      false,
      true,
    );
    expect(requested).toContain("/api/tracks/lyr-0/lyrics");
    expect(internals.lyricsCache.size).toBe(128);
    expect(internals.lyricsCache.has(tid("lyr-0"))).toBe(true);
    expect(internals.lyricsCache.has(tid("lyr-1"))).toBe(false);
    const entry = internals.lyricsCache.get(tid("lyr-0"));
    expect(entry?.updatedAtMs).toBe(200);
    expect(entry?.doc?.lines[0]?.text).toBe("Lyric lyr-0");
  });

  it("persists shuffleConfig and lyricsPrefs and applies tiered shuffle order on playShuffleAll", async () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => void localMap.set(k, v),
      removeItem: (k: string) => void localMap.delete(k),
    });
    const nowMs = 1_796_880_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const libTrack: Track = { ...track, id: tid("lib-1"), title: "Library Song" };
    const recentFav: Track = { ...track, id: tid("fav-1"), title: "Recent Favorite" };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input === "/api/favorites") {
          return Response.json({
            trackIds: [recentFav.id],
            favoritedAtMs: { [recentFav.id]: nowMs - 1_000 },
          });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    await store.refreshFavorites();
    expect(store.getSnapshot().favoriteAddedAtMs.get(recentFav.id)).toBe(nowMs - 1_000);

    store.updateShuffleConfig({
      mode: "tiered",
      tiers: [
        { id: "fav_1w", source: "favorites", order: "recent", withinWeeks: 1 },
        { id: "lib_all", source: "library", order: "random", withinWeeks: null },
      ],
    });
    store.updateLyricsPrefs({ centerText: true, fontSizePx: 30 });

    const reloaded = new GracePlayerStore();
    expect(reloaded.getSnapshot().shuffleConfig.mode).toBe("tiered");
    expect(reloaded.getSnapshot().lyricsPrefs.centerText).toBe(true);
    expect(reloaded.getSnapshot().lyricsPrefs.fontSizePx).toBe(30);
    expect(localMap.get("grace.shuffleConfig.v1")).toContain('"tiered"');

    // Verify tiered shuffle orders recent favorite before library track without touching audio hardware.
    const internal = reloaded as unknown as {
      state: ReturnType<GracePlayerStore["getSnapshot"]>;
      playQueueAt: (index: number) => Promise<void>;
    };
    internal.state = { ...internal.state, tracks: [libTrack, recentFav] };
    vi.spyOn(internal, "playQueueAt").mockResolvedValue(undefined);
    reloaded.playShuffleAll();
    expect(reloaded.getSnapshot().queue.map((item) => item.id)).toEqual([
      recentFav.id,
      libTrack.id,
    ]);
  });

  it("boots into unlinked local-only mode on 401 without error banners or retry loops", async () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => void localMap.set(k, v),
      removeItem: (k: string) => void localMap.delete(k),
    });
    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    vi.stubGlobal("window", {
      location: { href: "https://grace.public.test/", origin: "https://grace.public.test" },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("location", {
      href: "https://grace.public.test/",
      origin: "https://grace.public.test",
      protocol: "https:",
    });
    vi.stubGlobal("caches", {
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
      match: async () => undefined,
    });

    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    const meCalls: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        meCalls.push(input);
        if (input === "/api/me") {
          return new Response("Unauthorized", { status: 401 });
        }
        return new Response("Not found", { status: 404 });
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    // Unauthenticated WS handshake fails and closes before Hello.
    sockets[0]!.emit("close", {});
    await vi.waitFor(() => expect(meCalls).toContain("/api/me"));
    await Promise.resolve();

    const snap = store.getSnapshot();
    expect(snap.remoteStatus).toBe("unlinked");
    expect(snap.wsStatus).toBe("offline");
    expect(snap.statusMessage).toBeNull();
    expect(snap.remoteCapabilities.scan).toBe(false);
    expect(snap.remoteCapabilities.onDemand).toBe(false);
    expect(sockets).toHaveLength(1);
    unsub();
  });

  it("connects with bearer token using ws-ticket and preserves local tracks on disconnect", async () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => void localMap.set(k, v),
      removeItem: (k: string) => void localMap.delete(k),
    });
    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    vi.stubGlobal("window", {
      location: { href: "https://pwa.example.com/", origin: "https://pwa.example.com" },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("location", {
      href: "https://pwa.example.com/",
      origin: "https://pwa.example.com",
      protocol: "https:",
    });
    vi.stubGlobal("caches", {
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
      match: async () => undefined,
    });

    const wsUrls: Array<string> = [];
    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
      emit: (event: string, data: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor(url: string | URL) {
        wsUrls.push(String(url));
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);

    const authHeadersSeen: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url === "https://home.example.com/api/me") {
          authHeadersSeen.push(headers.get("Authorization"));
          if (headers.get("Authorization") !== "Bearer grc_testtoken") {
            return new Response("Unauthorized", { status: 401 });
          }
          return Response.json({
            id: "u1",
            username: "danie",
            displayName: "Daniel",
            role: "admin",
          });
        }
        if (url === "https://home.example.com/api/capabilities") {
          return Response.json({
            name: "Home Grace",
            scan: true,
            onDemand: false,
            sonicRadio: true,
            devicePairing: true,
            memories: true,
            stats: true,
          });
        }
        if (url === "https://home.example.com/api/auth/ws-ticket") {
          authHeadersSeen.push(headers.get("Authorization"));
          return Response.json({ ticket: "ticket_123", expiresAtMs: 600_000 });
        }
        if (url === "https://home.example.com/api/stats") {
          return Response.json({
            trackCount: 1,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
            syncCursor: 1,
          });
        }
        if (url === "https://home.example.com/api/sync?cursor=0&limit=1000") {
          return Response.json({
            fromCursor: 0,
            cursor: 1,
            serverMaxCursor: 1,
            hasMore: false,
            upsertedTracks: [track],
            removedTrackIds: [],
          });
        }
        if (url === "https://home.example.com/api/favorites") {
          return Response.json({ trackIds: [], favoritedAtMs: {} });
        }
        if (url === "https://home.example.com/api/history?limit=24") {
          return Response.json({ entries: [] });
        }
        if (url === "https://home.example.com/api/memories") {
          return Response.json({ memories: [] });
        }
        if (url === "/api/me") {
          return new Response("Unauthorized", { status: 401 });
        }
        return Response.json({});
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    await vi.waitFor(() => expect(store.getSnapshot().remoteStatus).toBe("unlinked"));

    await store.connectWithToken("https://home.example.com", "grc_testtoken");
    await vi.waitFor(() =>
      expect(wsUrls).toContain("wss://home.example.com/api/ws?ticket=ticket_123"),
    );

    const ws = sockets.at(-1)!;
    ws.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 0,
          updatedAtMs: 0,
        },
      }),
    });

    await vi.waitFor(() => expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual([track.id]));
    expect(store.getSnapshot().remoteName).toBe("Home Grace");
    expect(store.getSnapshot().remoteCapabilities.onDemand).toBe(false);
    expect(authHeadersSeen.every((h) => h === "Bearer grc_testtoken")).toBe(true);
    expect(getRemoteConnection()?.token).toBe("grc_testtoken");

    // Verify GraceApiClient routes to the remote server URL with bearer auth.
    await webApiClient.getFavoritesWithTimestamps();

    store.disconnectRemote();
    expect(getRemoteConnection()).toBeNull();
    expect(store.getSnapshot().remoteStatus).toBe("unlinked");
    expect(store.getSnapshot().tracks).toEqual([]);
    disconnectRemote();
    unsub();
  });

  it("imports, plays, favorites, and remembers local tracks completely offline without remote API calls", async () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => void localMap.set(k, v),
      removeItem: (k: string) => void localMap.delete(k),
    });
    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    vi.stubGlobal("window", {
      location: { href: "https://grace.local/", origin: "https://grace.local" },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("location", {
      href: "https://grace.local/",
      origin: "https://grace.local",
      protocol: "https:",
    });
    vi.stubGlobal("navigator", { onLine: false });
    vi.stubGlobal("caches", {
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
      match: async () => undefined,
    });

    class MockAudioContext {
      sampleRate = 48_000;
      currentTime = 0;
      state: "running" | "suspended" = "running";
      destination = {};
      createGain() {
        return {
          gain: { setTargetAtTime: vi.fn() },
          connect: vi.fn(),
        };
      }
      createBufferSource() {
        return {
          buffer: null,
          playbackRate: { value: 1 },
          start: vi.fn(),
          stop: vi.fn(),
          connect: vi.fn(),
          disconnect: vi.fn(),
          addEventListener: vi.fn(),
        };
      }
      async decodeAudioData() {
        return { duration: 4, length: 16, numberOfChannels: 2 };
      }
      async suspend() {}
      async resume() {}
    }
    vi.stubGlobal("AudioContext", MockAudioContext);

    const fetchSpy = vi.fn(async () => new Response("Offline", { status: 503 }));
    vi.stubGlobal("fetch", fetchSpy);

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});

    const mp3Bytes = new Uint8Array(64);
    mp3Bytes[0] = 0xff;
    mp3Bytes[1] = 0xfb;
    mp3Bytes[2] = 0x90;
    const localAudio = {
      name: "Offline Artist - Calm Track.mp3",
      type: "audio/mpeg",
      size: mp3Bytes.byteLength,
      lastModified: 1_700_000_000_000,
      arrayBuffer: async () => mp3Bytes.buffer.slice(0),
      text: async () => "",
    } as unknown as File;
    const localLrc = {
      name: "Offline Artist - Calm Track.lrc",
      type: "text/plain",
      size: 20,
      lastModified: 1_700_000_000_000,
      arrayBuffer: async () => new TextEncoder().encode("[00:01.00]Offline lyric\n").buffer,
      text: async () => "[00:01.00]Offline lyric\n",
    } as unknown as File;

    const addedCount = await store.importLocalFiles([localAudio, localLrc]);
    expect(addedCount).toBe(1);
    const localTrack = store.getSnapshot().tracks[0]!;
    expect(localTrack.id.startsWith("local_")).toBe(true);
    expect(localTrack.artist).toBe("Offline Artist");
    expect(localTrack.title).toBe("Calm Track");
    expect(localTrack.hasLyrics).toBe(true);

    await store.playFromList([localTrack], 0, "Songs");
    expect(store.getSnapshot().audio.isPlaying).toBe(true);

    store.ensureLyricsLoaded();
    await vi.waitFor(() => expect(store.getSnapshot().lyricsStatus).toBe("ready"));
    expect(store.getSnapshot().lyrics?.lines[0]?.text).toBe("Offline lyric");

    await store.toggleFavorite(localTrack.id);
    expect(store.getSnapshot().favoriteIds.has(localTrack.id)).toBe(true);

    const mem = await store.saveMemory({
      trackId: localTrack.id,
      recognizedTitle: localTrack.title,
      recognizedArtist: localTrack.artist,
      note: "Train ride",
    });
    expect(mem?.id.startsWith("local_mem_")).toBe(true);
    expect(store.getSnapshot().memories).toHaveLength(1);

    // Zero remote HTTP calls should have been attempted for local operations (telemetry sync is background).
    const remoteCalls = (fetchSpy.mock.calls as unknown as Array<Array<unknown>>).filter((args) => {
      const value = String(args[0]);
      return (
        !value.startsWith("/api/history/ml-priors") && !value.startsWith("/api/ml/federated/model")
      );
    });
    expect(remoteCalls).toEqual([]);

    // Disconnecting remote environment preserves imported local tracks and favorites.
    store.disconnectRemote();
    expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual([localTrack.id]);
    expect(store.getSnapshot().favoriteIds.has(localTrack.id)).toBe(true);

    await store.removeLocalTrack(localTrack.id);
    expect(store.getSnapshot().tracks).toEqual([]);
    if (mem) await store.deleteMemory(mem.id);
    unsub();
  });

  it("probeRemoteServer maps Grace server capabilities and connectWithPairCode exchanges code for grc_* token", async () => {
    setupRound8Env();
    const store = new GracePlayerStore();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input === "https://grace.c-137.me/api/capabilities") {
          return Response.json({
            environmentId: "env_supercomputer",
            name: "supercomputer",
            kind: "remote",
            version: "0.5.16",
            features: {
              streaming: true,
              transcode: true,
              liveSync: true,
              acquisition: false,
              sonicRadio: false,
              scan: true,
              openSubsonic: true,
            },
          });
        }
        if (input === "https://grace.c-137.me/api/auth/mobile-exchange") {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { code?: string };
          if (parsed.code === "ABC-DEF") {
            return Response.json({
              token: "grc_exchanged_token_123",
              id: "grc_exchanged_token_123",
              label: "Device",
              user: { id: "danie", username: "danie", displayName: "Daniel", role: "member" },
            });
          }
          return Response.json({ error: "invalid" }, { status: 401 });
        }
        if (input === "https://grace.c-137.me/api/auth/ws-ticket") {
          return Response.json({ ticket: "ticket_abc", expiresAtMs: 600_000 });
        }
        if (input === "https://grace.c-137.me/api/stats") {
          return Response.json({
            trackCount: 0,
            albumCount: 0,
            artistCount: 0,
            memoryCount: 0,
            syncCursor: 0,
          });
        }
        if (input.startsWith("https://grace.c-137.me/api/sync")) {
          return Response.json({
            fromCursor: 0,
            cursor: 0,
            serverMaxCursor: 0,
            hasMore: false,
            upsertedTracks: [],
            removedTrackIds: [],
          });
        }
        if (input === "https://grace.c-137.me/api/memories") {
          return Response.json({ memories: [] });
        }
        return new Response(null, { status: 404 });
      }),
    );

    const probed = await store.probeRemoteServer("https://grace.c-137.me/");
    expect(probed.reachable).toBe(true);
    expect(probed.environmentId).toBe("env_supercomputer");
    expect(probed.name).toBe("supercomputer");
    expect(probed.capabilities.onDemand).toBe(false);
    expect(probed.capabilities.sonicRadio).toBe(false);
    expect(probed.capabilities.scan).toBe(true);

    await store.connectWithPairCode("https://grace.c-137.me", "ABC-DEF");
    expect(store.getSnapshot().remoteName).toBe("supercomputer");
    expect(store.getSnapshot().remoteServerUrl).toBe("https://grace.c-137.me");
    expect(store.getSnapshot().remoteCapabilities.onDemand).toBe(false);
    expect(localStorage.getItem("grace.web.remoteEnv.v1")).toContain("grc_exchanged_token_123");
    store.disconnectRemote();
  });
});

describe("Multi-environment Web runtime (Wave 2A)", () => {
  const setupMultiEnvGlobals = () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => void localMap.set(k, v),
      removeItem: (k: string) => void localMap.delete(k),
    });
    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    vi.stubGlobal("window", {
      location: { href: "https://pwa.example.com/", origin: "https://pwa.example.com" },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("location", {
      href: "https://pwa.example.com/",
      origin: "https://pwa.example.com",
      protocol: "https:",
    });
    vi.stubGlobal("navigator", { onLine: true, maxTouchPoints: 0 });
    vi.stubGlobal("caches", {
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
      match: async () => undefined,
    });
    class MockAudioContext {
      sampleRate = 48_000;
      currentTime = 0;
      state: "running" | "suspended" = "running";
      destination = {};
      createGain() {
        return { gain: { setTargetAtTime: vi.fn() }, connect: vi.fn() };
      }
      createBufferSource() {
        return {
          buffer: null,
          playbackRate: { value: 1 },
          start: vi.fn(),
          stop: vi.fn(),
          connect: vi.fn(),
          disconnect: vi.fn(),
          addEventListener: vi.fn(),
        };
      }
      async decodeAudioData() {
        return { duration: 4, length: 16, numberOfChannels: 2 };
      }
      async suspend() {}
      async resume() {}
    }
    vi.stubGlobal("AudioContext", MockAudioContext);

    const socketsByUrl = new Map<
      string,
      Array<{
        readyState: number;
        listeners: Map<string, Array<(e: unknown) => void>>;
        send: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        emit: (event: string, data: unknown) => void;
      }>
    >();
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor(url: string | URL) {
        const key = String(url);
        const list = socketsByUrl.get(key) ?? [];
        list.push(this);
        socketsByUrl.set(key, list);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);
    return { localMap, socketsByUrl };
  };

  it("auto-migrates legacy grace.web.remoteEnv.v1 into grace.environments.v1 on first read", () => {
    const { localMap } = setupMultiEnvGlobals();
    localMap.set(
      "grace.web.remoteEnv.v1",
      JSON.stringify({
        serverUrl: "https://legacy.c-137.me/",
        name: "Legacy NAS",
        token: "grc_legacy_token",
        environmentId: "env_legacy",
        capabilities: {
          name: "Legacy NAS",
          scan: true,
          onDemand: false,
          sonicRadio: true,
          devicePairing: true,
          memories: true,
          stats: true,
        },
      }),
    );

    const conns = getRemoteConnections();
    expect(conns).toHaveLength(1);
    expect(conns[0]?.environmentId).toBe("env_legacy");
    expect(conns[0]?.serverUrl).toBe("https://legacy.c-137.me");
    expect(conns[0]?.name).toBe("Legacy NAS");
    expect(conns[0]?.token).toBe("grc_legacy_token");
    expect(conns[0]?.envCapabilities?.features.acquisition).toBe(false);
    expect(conns[0]?.envCapabilities?.features.sonicRadio).toBe(true);

    const storedLinked = readLinkedEnvironments(browserStorageHost);
    expect(localMap.has(STORAGE_KEY_LINKED_ENVIRONMENTS)).toBe(true);
    expect(storedLinked).toHaveLength(1);
    expect(storedLinked[0]?.id).toBe("env_legacy");
    expect(storedLinked[0]?.authKind).toBe("bearer");
    expect(storedLinked[0]?.token).toBe("grc_legacy_token");
  });

  it("merges 2 remote servers + local library without collisions, routes requests per server, prefers local duplicates, and dims offline tracks", async () => {
    const { socketsByUrl } = setupMultiEnvGlobals();

    const alphaShared: Track = {
      ...track,
      id: tid("trk_shared"),
      title: "Shared ID Song (Alpha)",
      artist: "Alpha Band",
      album: "Alpha LP",
      durationMs: 180_000,
    };
    const alphaOnly: Track = {
      ...track,
      id: tid("trk_alpha_only"),
      title: "Alpha Original",
      artist: "Alpha Band",
      album: "Alpha LP",
      durationMs: 200_000,
    };
    const betaShared: Track = {
      ...track,
      id: tid("trk_shared"),
      title: "Shared ID Song (Beta)",
      artist: "Beta Band",
      album: "Beta LP",
      durationMs: 190_000,
      hasLyrics: true,
    };
    const mockMp3 = new Uint8Array(64);
    mockMp3[0] = 0xff;
    mockMp3[1] = 0xfb;
    mockMp3[2] = 0x90;

    const localAudioFile = {
      name: "Midnight Echoes.mp3",
      type: "audio/mpeg",
      size: mockMp3.byteLength,
      lastModified: 1_700_000_000_000,
      arrayBuffer: async () => mockMp3.buffer.slice(0),
      text: async () => "",
    } as unknown as File;

    let betaMatchedLocal: Track = {
      ...track,
      id: tid("trk_beta_dup"),
      title: "Midnight Echoes",
      artist: "Duo Artist",
      album: "Night Album",
      durationMs: 210_000,
    };
    const betaUnpinned: Track = {
      ...track,
      id: tid("trk_beta_unpinned"),
      title: "Cloud Only",
      artist: "Beta Band",
      album: "Beta LP",
      durationMs: 150_000,
    };
    const betaPinned: Track = {
      ...track,
      id: tid("trk_beta_pinned"),
      title: "Pinned Beta",
      artist: "Beta Band",
      album: "Beta LP",
      durationMs: 160_000,
      sizeBytes: 64,
    };

    const requests: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];

    let betaReachable = true;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = new Headers(init?.headers);
        const auth = headers.get("Authorization");
        const body = typeof init?.body === "string" ? init.body : undefined;
        requests.push({ url, method, auth, ...(body === undefined ? {} : { body }) });

        // Unlinked cookie check
        if (url === "/api/me") return new Response("Unauthorized", { status: 401 });

        // Alpha server (primary: scan only, no acquisition, no sonicRadio)
        if (url.startsWith("https://alpha.c-137.me")) {
          if (url.endsWith("/api/capabilities")) {
            return Response.json({
              environmentId: "env_alpha",
              name: "Alpha Server",
              kind: "remote",
              version: "1.0.0",
              features: {
                streaming: true,
                transcode: true,
                liveSync: true,
                acquisition: false,
                sonicRadio: false,
                scan: true,
                openSubsonic: false,
              },
            });
          }
          if (url.endsWith("/api/me")) {
            return auth === "Bearer grc_alpha"
              ? Response.json({ id: "u1", username: "danie", displayName: "Danie", role: "admin" })
              : new Response("Unauthorized", { status: 401 });
          }
          if (url.endsWith("/api/auth/ws-ticket"))
            return Response.json({ ticket: "ws_alpha", expiresAtMs: 600_000 });
          if (url.endsWith("/api/stats")) {
            return Response.json({
              trackCount: 2,
              albumCount: 1,
              artistCount: 1,
              memoryCount: 0,
              syncCursor: 1,
            });
          }
          if (url.includes("/api/sync?")) {
            return Response.json({
              fromCursor: 0,
              cursor: 1,
              serverMaxCursor: 1,
              hasMore: false,
              upsertedTracks: [alphaShared, alphaOnly],
              removedTrackIds: [],
            });
          }
          if (url.endsWith("/api/favorites"))
            return Response.json({ trackIds: [], favoritedAtMs: {} });
          if (url.endsWith("/api/history?limit=24")) return Response.json({ entries: [] });
          if (url.endsWith("/api/memories")) return Response.json({ memories: [] });
          if (url.endsWith("/api/scan") && method === "POST") {
            return Response.json({
              scannedFiles: 2,
              indexedTracks: 2,
              skippedUnchanged: 2,
              removedTracks: 0,
              durationMs: 12,
            });
          }
        }

        // Beta server (secondary: acquisition + sonicRadio, no scan)
        if (url.startsWith("https://beta.c-137.me")) {
          if (!betaReachable) {
            throw new Error("beta offline");
          }
          if (url.endsWith("/api/capabilities")) {
            return Response.json({
              environmentId: "env_beta",
              name: "Beta Server",
              kind: "remote",
              version: "1.0.0",
              features: {
                streaming: true,
                transcode: true,
                liveSync: true,
                acquisition: true,
                sonicRadio: true,
                scan: false,
                openSubsonic: false,
              },
            });
          }
          if (url.endsWith("/api/me")) {
            return auth === "Bearer grc_beta"
              ? Response.json({ id: "u1", username: "danie", displayName: "Danie", role: "admin" })
              : new Response("Unauthorized", { status: 401 });
          }
          if (url.endsWith("/api/auth/ws-ticket"))
            return Response.json({ ticket: "ws_beta", expiresAtMs: 600_000 });
          if (url.endsWith("/api/stats")) {
            return Response.json({
              trackCount: 4,
              albumCount: 2,
              artistCount: 2,
              memoryCount: 0,
              syncCursor: 1,
            });
          }
          if (url.includes("/api/sync?")) {
            return Response.json({
              fromCursor: 0,
              cursor: 1,
              serverMaxCursor: 1,
              hasMore: false,
              upsertedTracks: [betaShared, betaMatchedLocal, betaUnpinned, betaPinned],
              removedTrackIds: [],
            });
          }
          if (url.endsWith("/api/favorites"))
            return Response.json({ trackIds: [], favoritedAtMs: {} });
          if (url.endsWith("/api/tracks/trk_shared/favorite?delta=1") && method === "PUT") {
            return Response.json({ trackIds: ["trk_shared"], favoritedAtMs: {} });
          }
          if (url.endsWith("/api/tracks/trk_shared/lyrics")) {
            return Response.json({
              trackId: "trk_shared",
              format: "plain",
              lines: [
                {
                  startMs: 0,
                  endMs: 0,
                  text: "Beta shared lyric line",
                  voice: "lead",
                  words: [],
                },
              ],
            });
          }
          if (url.endsWith("/api/tracks/trk_beta_pinned/stream")) {
            return new Response(mockMp3.slice(0), { status: 200 });
          }
          if (url.endsWith("/api/memories") && method === "GET") {
            return Response.json({ memories: [] });
          }
          if (url.endsWith("/api/memories") && method === "POST") {
            const parsed = JSON.parse(body ?? "{}") as Record<string, unknown>;
            return Response.json(
              {
                id: "mem_beta_1",
                userId: "u1",
                trackId: parsed.trackId,
                recognizedTitle: parsed.recognizedTitle,
                recognizedArtist: parsed.recognizedArtist,
                heardAtMs: 1_700_000_000_000,
                note: parsed.note,
                source: "playback",
              },
              { status: 201 },
            );
          }
          if (url.includes("/api/discovery/catalog/search")) {
            return Response.json({ results: [] });
          }
          if (url.includes("/api/tracks/trk_shared/similar")) {
            return Response.json({
              seedTrackId: "trk_shared",
              source: "audiomuse",
              tracks: [betaUnpinned],
            });
          }
          if (url.endsWith("/api/history?limit=24")) return Response.json({ entries: [] });
        }

        return new Response("Not found", { status: 404 });
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});

    // Import matching local file for "Midnight Echoes" with folder path Artist/Album.
    await store.importLocalFiles([
      {
        file: localAudioFile,
        relativePath: "Duo Artist/Night Album/Midnight Echoes.mp3",
      },
    ]);
    const importedLocal = store.getSnapshot().tracks[0]!;
    betaMatchedLocal = {
      ...betaMatchedLocal,
      title: importedLocal.title,
      artist: importedLocal.artist,
      album: importedLocal.album,
      durationMs: importedLocal.durationMs + 500,
    };

    await store.connectWithToken("https://alpha.c-137.me", "grc_alpha");
    await vi.waitFor(() =>
      expect(socketsByUrl.has("wss://alpha.c-137.me/api/ws?ticket=ws_alpha")).toBe(true),
    );
    socketsByUrl.get("wss://alpha.c-137.me/api/ws?ticket=ws_alpha")![0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Danie", role: "admin" },
        syncCursor: 1,
        environmentId: "env_alpha",
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 0,
          updatedAtMs: 0,
        },
      }),
    });

    await store.connectWithToken("https://beta.c-137.me", "grc_beta");
    await vi.waitFor(() =>
      expect(socketsByUrl.has("wss://beta.c-137.me/api/ws?ticket=ws_beta")).toBe(true),
    );
    socketsByUrl.get("wss://beta.c-137.me/api/ws?ticket=ws_beta")![0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Danie", role: "admin" },
        syncCursor: 1,
        environmentId: "env_beta",
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 0,
          updatedAtMs: 0,
        },
      }),
    });

    // Memories saved or deleted on the server reach the web client through live frames.
    const betaSocket = socketsByUrl.get("wss://beta.c-137.me/api/ws?ticket=ws_beta")![0]!;
    betaSocket.emit("message", {
      data: JSON.stringify({
        _tag: "MemoryRecorded",
        memory: {
          id: "mem_live",
          userId: "u1",
          recognizedTitle: "Live Recognition",
          recognizedArtist: "Street Band",
          heardAtMs: 5_000,
          source: "listen",
        },
      }),
    });
    expect(store.getSnapshot().memories.map((m) => m.id)).toEqual(["mem_live"]);
    betaSocket.emit("message", {
      data: JSON.stringify({ _tag: "MemoryDeleted", memoryId: "mem_live" }),
    });
    expect(store.getSnapshot().memories).toEqual([]);

    // Fix track IDs so all 7 tracks (1 local + 2 alpha + 4 beta) appear without collision.
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(7));
    const snap = store.getSnapshot();
    const ids = snap.tracks.map((t) => t.id);
    expect(ids).toContain(tid("trk_shared"));
    expect(ids).toContain(tid("trk_alpha_only"));
    expect(ids).toContain(tid("env_beta:trk_shared"));
    expect(ids).toContain(tid("env_beta:trk_beta_dup"));
    expect(ids).toContain(tid("env_beta:trk_beta_unpinned"));
    expect(ids).toContain(tid("env_beta:trk_beta_pinned"));

    // Environment summaries + merged capabilities across Alpha & Beta.
    expect(snap.environments.map((e) => e.id)).toEqual(["local", "env_alpha", "env_beta"]);
    expect(snap.effectiveCapabilities.scan).toBe(true);
    expect(snap.effectiveCapabilities.acquisition).toBe(true);
    expect(snap.effectiveCapabilities.sonicRadio).toBe(true);

    // Filter pills slice cleanly.
    store.setEnvironmentFilter("env_beta");
    const betaFiltered = filterTracksByEnvironment(
      store.getSnapshot().tracks,
      store.getSnapshot().trackEnvironments,
      store.getSnapshot().environmentFilter,
    );
    expect(new Set(betaFiltered.map((t) => t.id))).toEqual(
      new Set([
        tid("env_beta:trk_shared"),
        tid("env_beta:trk_beta_dup"),
        tid("env_beta:trk_beta_unpinned"),
        tid("env_beta:trk_beta_pinned"),
      ]),
    );
    expect(betaFiltered).toHaveLength(4);
    store.setEnvironmentFilter("all");

    // Stream URL, favorite, lyrics, and memory route to Beta with raw track ID + Bearer grc_beta.
    const betaSharedScoped = snap.tracks.find((t) => t.id === tid("env_beta:trk_shared"))!;
    expect(store.resolveStreamUrl(betaSharedScoped)).toBe(
      "https://beta.c-137.me/api/tracks/trk_shared/stream",
    );

    await store.toggleFavorite(betaSharedScoped.id);
    expect(store.getSnapshot().favoriteIds.has(tid("env_beta:trk_shared"))).toBe(true);
    expect(
      requests.some(
        (r) =>
          r.url === "https://beta.c-137.me/api/tracks/trk_shared/favorite?delta=1" &&
          r.method === "PUT" &&
          r.auth === "Bearer grc_beta",
      ),
    ).toBe(true);

    const lyrics = await store.fetchLyrics(betaSharedScoped.id);
    expect(lyrics?.lines[0]?.text).toBe("Beta shared lyric line");

    const mem = await store.saveMemory({
      trackId: betaSharedScoped.id,
      recognizedTitle: betaSharedScoped.title,
      recognizedArtist: betaSharedScoped.artist,
      note: "Studio session",
    });
    expect(mem?.trackId).toBe("env_beta:trk_shared");
    const memPost = requests.find(
      (r) => r.url === "https://beta.c-137.me/api/memories" && r.method === "POST",
    );
    expect(memPost?.auth).toBe("Bearer grc_beta");
    expect(JSON.parse(memPost?.body ?? "{}").trackId).toBe("trk_shared");

    // Capability-routed actions: searchOnDemand -> Beta, sonicRadio -> Beta, triggerScan -> Alpha.
    await store.searchOnDemand("Midnight");
    expect(
      requests.some(
        (r) =>
          r.url.startsWith("https://beta.c-137.me/api/discovery/catalog/search") &&
          r.auth === "Bearer grc_beta",
      ),
    ).toBe(true);

    const playSpy = vi.spyOn(store, "playFromList").mockResolvedValue(undefined);
    await store.startSonicRadio(betaSharedScoped);
    expect(
      requests.some(
        (r) =>
          r.url.startsWith("https://beta.c-137.me/api/tracks/trk_shared/similar") &&
          r.auth === "Bearer grc_beta",
      ),
    ).toBe(true);
    playSpy.mockRestore();

    await store.triggerScan();
    expect(
      requests.some(
        (r) => r.url === "https://alpha.c-137.me/api/scan" && r.auth === "Bearer grc_alpha",
      ),
    ).toBe(true);

    // Pin one Beta track, verify stream hits Beta.
    const betaPinnedScoped = snap.tracks.find((t) => t.id === tid("env_beta:trk_beta_pinned"))!;
    await store.togglePin(betaPinnedScoped);
    await vi.waitFor(() => expect(store.getSnapshot().pinned.has(betaPinnedScoped.id)).toBe(true));
    expect(
      requests.some(
        (r) =>
          r.url === "https://beta.c-137.me/api/tracks/trk_beta_pinned/stream" &&
          r.auth === "Bearer grc_beta",
      ),
    ).toBe(true);

    // Take Beta offline and verify dimming rules:
    // - unpinned non-duplicate beta tracks -> unavailableTrackIds
    // - pinned beta track -> NOT unavailable
    // - local duplicate betaMatchedLocal -> NOT unavailable, and plays from local audio with 0 HTTP stream requests
    betaReachable = false;
    socketsByUrl.get("wss://beta.c-137.me/api/ws?ticket=ws_beta")![0]!.emit("close", {});
    await vi.waitFor(() =>
      expect(store.getSnapshot().unavailableTrackIds.has(tid("env_beta:trk_beta_unpinned"))).toBe(
        true,
      ),
    );
    expect(store.getSnapshot().unavailableTrackIds.has(tid("env_beta:trk_beta_pinned"))).toBe(
      false,
    );
    expect(store.getSnapshot().unavailableTrackIds.has(tid("env_beta:trk_beta_dup"))).toBe(false);

    const reqCountBeforePlay = requests.length;
    const betaDupScoped = store
      .getSnapshot()
      .tracks.find((t) => t.id === tid("env_beta:trk_beta_dup"))!;
    await store.playFromList([betaDupScoped], 0, "Library");
    expect(store.getSnapshot().audio.isPlaying).toBe(true);
    expect(
      requests.slice(reqCountBeforePlay).some((r) => r.url.includes("trk_beta_dup/stream")),
    ).toBe(false);

    // Rename Beta without disconnecting.
    store.renameEnvironment("env_beta", "Studio NAS");
    expect(store.getSnapshot().environments.find((e) => e.id === "env_beta")?.name).toBe(
      "Studio NAS",
    );
    expect(getRemoteConnections().find((c) => c.environmentId === "env_beta")?.name).toBe(
      "Studio NAS",
    );

    // Remove Beta cleanly while preserving Alpha + Local.
    await store.playFromList([betaPinnedScoped, store.getSnapshot().tracks[0]!], 0, "Queue");
    store.removeEnvironment("env_beta");
    const afterRemove = store.getSnapshot();
    expect(afterRemove.environments.map((e) => e.id)).toEqual(["local", "env_alpha"]);
    expect(afterRemove.tracks.some((t) => t.id.startsWith("env_beta:"))).toBe(false);
    expect(afterRemove.tracks.some((t) => t.id === tid("trk_alpha_only"))).toBe(true);
    expect(afterRemove.queue.some((t) => t.id.startsWith("env_beta:"))).toBe(false);
    expect(getRemoteConnections().map((c) => c.environmentId)).toEqual(["env_alpha"]);

    // Clean up remaining storage
    store.removeEnvironment("env_alpha");
    await store.removeLocalTrack(store.getSnapshot().tracks[0]!.id);
    unsub();
  });
});

describe("E2EE Relay transport, pairing links, and desktop node UI state (Wave 2B)", () => {
  const setupRelayGlobals = () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => void localMap.set(k, v),
      removeItem: (k: string) => void localMap.delete(k),
    });
    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    const historyState = { replaceState: vi.fn(), state: null };
    const locObj = {
      href: "https://grace.c-137.me/",
      origin: "https://grace.c-137.me",
      pathname: "/",
      search: "",
      hash: "",
      protocol: "https:",
    };
    vi.stubGlobal("window", {
      location: locObj,
      history: historyState,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("location", locObj);
    vi.stubGlobal("navigator", { onLine: true, maxTouchPoints: 0 });
    const pinStores = new Map<string, Map<string, Response>>();
    const getPinStore = (name: string) => {
      let s = pinStores.get(name);
      if (!s) {
        s = new Map();
        pinStores.set(name, s);
      }
      return s;
    };
    vi.stubGlobal("caches", {
      open: async (name: string) => {
        const s = getPinStore(name);
        return {
          keys: async () =>
            [...s.keys()].map((path) => ({ url: new URL(path, "https://grace.c-137.me").href })),
          match: async (key: string) => s.get(key)?.clone(),
          put: async (key: string, value: Response) => {
            s.set(key, value);
          },
          delete: async (key: string) => s.delete(key),
        };
      },
      match: async (key: string, opts?: { readonly cacheName?: string }) =>
        opts?.cacheName ? getPinStore(opts.cacheName).get(key)?.clone() : undefined,
    });
    class MockAudioContext {
      sampleRate = 48_000;
      currentTime = 0;
      state: "running" | "suspended" = "running";
      destination = {};
      createGain() {
        return { gain: { setTargetAtTime: vi.fn() }, connect: vi.fn() };
      }
      createBufferSource() {
        return {
          buffer: null,
          playbackRate: { value: 1 },
          start: vi.fn(),
          stop: vi.fn(),
          connect: vi.fn(),
          disconnect: vi.fn(),
          addEventListener: vi.fn(),
        };
      }
      async decodeAudioData() {
        return { duration: 4, length: 16, numberOfChannels: 2 };
      }
      async suspend() {}
      async resume() {}
    }
    vi.stubGlobal("AudioContext", MockAudioContext);

    const socketsByUrl = new Map<
      string,
      Array<{
        readyState: number;
        listeners: Map<string, Array<(e: unknown) => void>>;
        send: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        emit: (event: string, data: unknown) => void;
      }>
    >();
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb(data);
      }
      constructor(url: string | URL) {
        const key = String(url);
        const list = socketsByUrl.get(key) ?? [];
        list.push(this);
        socketsByUrl.set(key, list);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);
    return { localMap, locObj, historyState, socketsByUrl };
  };

  it("parses Web #pair and grace://pair links with and without E2EE relay params", () => {
    setupRelayGlobals();
    const e2eeKey = generateRelayKey((len) => new Uint8Array(len).fill(0x3c));
    const relayUrl = "https://grace.c-137.me";
    const nodeId = "node_workstation";

    const webRelayed = parsePairingLink(
      `https://grace.c-137.me/#pair=PAIR-99&relay=${encodeURIComponent(relayUrl)}&node=${nodeId}&e2ee=${encodeURIComponent(e2eeKey)}`,
    );
    expect(webRelayed).toEqual({
      serverUrl: buildRelayVirtualServerUrl(nodeId),
      code: "PAIR-99",
      relay: { relayUrl, nodeId, e2eeKey },
    });

    const webRelayedWithServer = parsePairingLink(
      `https://grace.c-137.me/#pair=PAIR-88&server=${encodeURIComponent("https://custom.node.local/")}&relay=${encodeURIComponent(relayUrl)}&node=${nodeId}&e2ee=${encodeURIComponent(e2eeKey)}`,
    );
    expect(webRelayedWithServer).toEqual({
      serverUrl: "https://custom.node.local",
      code: "PAIR-88",
      relay: { relayUrl, nodeId, e2eeKey },
    });

    const mobileRelayed = parsePairingLink(
      `grace://pair?server=${encodeURIComponent(buildRelayVirtualServerUrl(nodeId))}&code=MOB-42&relay=${encodeURIComponent(relayUrl)}&node=${nodeId}&e2ee=${encodeURIComponent(e2eeKey)}`,
    );
    expect(mobileRelayed).toEqual({
      serverUrl: buildRelayVirtualServerUrl(nodeId),
      code: "MOB-42",
      relay: { relayUrl, nodeId, e2eeKey },
    });

    const mobileDirect = parsePairingLink(
      "grace://pair?server=https%3A%2F%2Fhome.c-137.me&code=DIR-01",
    );
    expect(mobileDirect).toEqual({
      serverUrl: "https://home.c-137.me",
      code: "DIR-01",
    });

    expect(parsePairingLink("https://grace.c-137.me")).toBeNull();
    expect(() =>
      parsePairingLink("grace://pair?code=BAD&relay=https%3A%2F%2Fgrace.c-137.me&node=n1"),
    ).toThrow("Invalid relay pairing parameters.");
  });

  it("completes #pair hash with E2EE relay params via completePairHashIfPresent", async () => {
    const { locObj, historyState } = setupRelayGlobals();
    const e2eeKey = generateRelayKey((len) => new Uint8Array(len).fill(0x41));
    const relayUrl = "https://grace.c-137.me";
    const nodeId = "node_hash";
    const keys = deriveRelayKeys(e2eeKey);
    const rand = (len: number) => new Uint8Array(len).fill(0x11);

    const encodeRelayJson = (status: number, body: unknown): Uint8Array<ArrayBuffer> => {
      const head = encodeLengthPrefixedFrame(
        encryptRelayFrame(
          keys.encKey,
          utf8Encode(JSON.stringify({ status, headers: { "content-type": "application/json" } })),
          "res-head",
          undefined,
          rand,
        ),
      );
      const chunk0 = encodeLengthPrefixedFrame(
        encryptRelayFrame(
          keys.encKey,
          utf8Encode(JSON.stringify(body)),
          "res-chunk:0",
          undefined,
          rand,
        ),
      );
      const eof = encodeLengthPrefixedFrame(
        encryptRelayFrame(keys.encKey, new Uint8Array(0), "res-chunk:1", undefined, rand),
      );
      const out = new Uint8Array(head.length + chunk0.length + eof.length);
      out.set(head, 0);
      out.set(chunk0, head.length);
      out.set(eof, head.length + chunk0.length);
      return out;
    };

    locObj.hash = `#pair=HASH-11&relay=${encodeURIComponent(relayUrl)}&node=${nodeId}&e2ee=${encodeURIComponent(e2eeKey)}`;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        expect(String(input)).toBe("https://grace.c-137.me/api/relay/tunnel/node_hash");
        const envelope = JSON.parse(
          utf8Decode(await decryptRelayFrameAsync(keys.encKey, init?.body as Uint8Array, "req")),
        ) as RelayHttpRequestEnvelope;
        if (envelope.path === "/api/auth/mobile-exchange") {
          return new Response(
            encodeRelayJson(200, {
              token: "grc_hash_relayed",
              id: "grc_hash_relayed",
              label: "Device",
              user: { id: "danie", username: "danie", displayName: "Daniel", role: "member" },
            }),
          );
        }
        if (envelope.path === "/api/capabilities") {
          return new Response(
            encodeRelayJson(200, {
              environmentId: "env_hash_desk",
              name: "Desktop Hash",
              kind: "desktop",
              version: "0.6.0",
              features: {
                streaming: true,
                transcode: true,
                liveSync: true,
                acquisition: false,
                sonicRadio: false,
                scan: true,
                openSubsonic: false,
              },
              relay: { relayUrl, nodeId },
            }),
          );
        }
        return new Response(encodeRelayJson(404, { error: "not found" }));
      }),
    );

    const res = await completePairHashIfPresent();
    expect(res.handled).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.connection?.environmentId).toBe("env_hash_desk");
    expect(res.connection?.relay).toEqual({ relayUrl, nodeId, e2eeKey });
    expect(res.connection?.envCapabilities?.kind).toBe("desktop");
    expect(historyState.replaceState).toHaveBeenCalledOnce();
    disconnectRemote();
  });

  it("connects a relayed desktop node over E2EE tunnel, encrypts all payloads, and merges with direct/local libraries", async () => {
    const { localMap, socketsByUrl } = setupRelayGlobals();
    const e2eeKey = generateRelayKey((len) => new Uint8Array(len).fill(0x5b));
    const relayUrl = "https://grace.c-137.me";
    const nodeId = "node_workstation";
    const keys = deriveRelayKeys(e2eeKey);
    const rand = (len: number) => new Uint8Array(len).fill(0x19);

    const encodeRelayResponse = (
      status: number,
      headers: Record<string, string>,
      bodyBytes: Uint8Array,
    ): Uint8Array<ArrayBuffer> => {
      const head = encodeLengthPrefixedFrame(
        encryptRelayFrame(
          keys.encKey,
          utf8Encode(JSON.stringify({ status, headers })),
          "res-head",
          undefined,
          rand,
        ),
      );
      const chunk0 = encodeLengthPrefixedFrame(
        encryptRelayFrame(keys.encKey, bodyBytes, "res-chunk:0", undefined, rand),
      );
      const eof = encodeLengthPrefixedFrame(
        encryptRelayFrame(keys.encKey, new Uint8Array(0), "res-chunk:1", undefined, rand),
      );
      const out = new Uint8Array(head.length + chunk0.length + eof.length);
      out.set(head, 0);
      out.set(chunk0, head.length);
      out.set(eof, head.length + chunk0.length);
      return out;
    };

    const encodeRelayJson = (status: number, body: unknown): Uint8Array<ArrayBuffer> =>
      encodeRelayResponse(
        status,
        { "content-type": "application/json" },
        utf8Encode(JSON.stringify(body)),
      );

    const directTrack: Track = {
      ...track,
      id: tid("trk_direct_1"),
      title: "Direct Track",
      artist: "Direct Artist",
      album: "Direct Album",
      durationMs: 140_000,
    };

    const desktopAudio = new Uint8Array(64);
    desktopAudio[0] = 0xff;
    desktopAudio[1] = 0xfb;
    desktopAudio[2] = 0x90;

    const desktopTrack: Track = {
      ...track,
      id: tid("trk_desk_1"),
      title: "Desktop Lossless",
      artist: "Workstation Artist",
      album: "Home Studio",
      durationMs: 175_000,
      hasLyrics: true,
      coverHash: "cov_desk_1",
      sizeBytes: desktopAudio.byteLength,
    };

    const localAudioFile = {
      name: "Local Demo.mp3",
      type: "audio/mpeg",
      size: 64,
      lastModified: 1_700_000_000_000,
      arrayBuffer: async () => desktopAudio.buffer.slice(0),
      text: async () => "",
    } as unknown as File;

    const relayEnvelopeLogs: Array<{
      readonly outerUrl: string;
      readonly outerHeaders: Record<string, string>;
      readonly innerMethod: string;
      readonly innerPath: string;
      readonly innerAuth: string | undefined;
    }> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/me") return new Response("Unauthorized", { status: 401 });

        if (url.startsWith("https://home.c-137.me")) {
          if (url.endsWith("/api/capabilities")) {
            return Response.json({
              environmentId: "env_direct",
              name: "Home Server",
              kind: "remote",
              version: "1.0.0",
              features: {
                streaming: true,
                transcode: true,
                liveSync: true,
                acquisition: false,
                sonicRadio: false,
                scan: true,
                openSubsonic: false,
              },
            });
          }
          if (url.endsWith("/api/me")) {
            return Response.json({
              id: "u1",
              username: "danie",
              displayName: "Danie",
              role: "admin",
            });
          }
          if (url.endsWith("/api/auth/ws-ticket"))
            return Response.json({ ticket: "ws_direct", expiresAtMs: 600_000 });
          if (url.endsWith("/api/stats")) {
            return Response.json({
              trackCount: 1,
              albumCount: 1,
              artistCount: 1,
              memoryCount: 0,
              syncCursor: 1,
            });
          }
          if (url.includes("/api/sync?")) {
            return Response.json({
              fromCursor: 0,
              cursor: 1,
              serverMaxCursor: 1,
              hasMore: false,
              upsertedTracks: [directTrack],
              removedTrackIds: [],
            });
          }
          if (url.endsWith("/api/favorites"))
            return Response.json({ trackIds: [], favoritedAtMs: {} });
          if (url.endsWith("/api/history?limit=24")) return Response.json({ entries: [] });
          if (url.endsWith("/api/memories")) return Response.json({ memories: [] });
        }

        if (url === `https://grace.c-137.me/api/relay/tunnel/${nodeId}`) {
          const outerHeadersObj: Record<string, string> = {};
          new Headers(init?.headers).forEach((v, k) => {
            outerHeadersObj[k.toLowerCase()] = v;
          });
          // Verify cleartext Authorization and inner API paths never leak on the wire to the relay.
          expect(outerHeadersObj.authorization).toBeUndefined();
          expect(outerHeadersObj[RELAY_HEADER_CLIENT_AUTH]).toBe(keys.clientAuthProof);
          expect(init?.body).toBeInstanceOf(Uint8Array);
          const rawWire = utf8Decode(init?.body as Uint8Array);
          expect(rawWire).not.toContain("grc_desktop_token");
          expect(rawWire).not.toContain("/api/tracks");
          expect(rawWire).not.toContain("/api/capabilities");
          expect(rawWire).not.toContain("/api/sync");

          const envelope = JSON.parse(
            utf8Decode(await decryptRelayFrameAsync(keys.encKey, init?.body as Uint8Array, "req")),
          ) as RelayHttpRequestEnvelope;

          const innerAuth =
            envelope.headers.authorization ?? envelope.headers.Authorization ?? undefined;
          relayEnvelopeLogs.push({
            outerUrl: url,
            outerHeaders: outerHeadersObj,
            innerMethod: envelope.method,
            innerPath: envelope.path,
            innerAuth,
          });

          if (envelope.path === "/api/auth/mobile-exchange") {
            const parsedBody = JSON.parse(
              utf8Decode(Uint8Array.from(atob(envelope.bodyBase64 ?? ""), (c) => c.charCodeAt(0))),
            ) as { readonly code?: string };
            if (parsedBody.code !== "DESK-01") {
              return new Response(encodeRelayJson(401, { error: "bad code" }));
            }
            return new Response(
              encodeRelayJson(200, {
                token: "grc_desktop_token",
                id: "grc_desktop_token",
                label: "Device",
                user: { id: "danie", username: "danie", displayName: "Daniel", role: "member" },
              }),
            );
          }
          if (envelope.path === "/api/capabilities") {
            return new Response(
              encodeRelayJson(200, {
                environmentId: "env_desktop",
                name: "Workstation",
                kind: "desktop",
                version: "0.6.0",
                features: {
                  streaming: true,
                  transcode: true,
                  liveSync: true,
                  acquisition: false,
                  sonicRadio: false,
                  scan: true,
                  openSubsonic: false,
                },
                relay: { relayUrl, nodeId },
              }),
            );
          }

          expect(innerAuth).toBe("Bearer grc_desktop_token");

          if (envelope.path === "/api/auth/ws-ticket") {
            return new Response(
              encodeRelayJson(200, { ticket: "ws_desk_ticket", expiresAtMs: 600_000 }),
            );
          }
          if (envelope.path === "/api/stats") {
            return new Response(
              encodeRelayJson(200, {
                trackCount: 1,
                albumCount: 1,
                artistCount: 1,
                memoryCount: 0,
                syncCursor: 1,
              }),
            );
          }
          if (envelope.path.startsWith("/api/sync?")) {
            return new Response(
              encodeRelayJson(200, {
                fromCursor: 0,
                cursor: 1,
                serverMaxCursor: 1,
                hasMore: false,
                upsertedTracks: [desktopTrack],
                removedTrackIds: [],
              }),
            );
          }
          if (envelope.path === "/api/favorites") {
            return new Response(encodeRelayJson(200, { trackIds: [], favoritedAtMs: {} }));
          }
          if (envelope.path.startsWith("/api/history")) {
            return new Response(encodeRelayJson(200, { entries: [] }));
          }
          if (envelope.path === "/api/memories") {
            return new Response(encodeRelayJson(200, { memories: [] }));
          }
          if (envelope.path === "/api/tracks/trk_desk_1/lyrics") {
            return new Response(
              encodeRelayJson(200, {
                trackId: "trk_desk_1",
                format: "lrc",
                lines: [
                  { voice: "lead", startMs: 0, endMs: 1000, text: "Relayed line", words: [] },
                ],
              }),
            );
          }
          if (envelope.path === "/api/tracks/trk_desk_1/stream") {
            return new Response(
              encodeRelayResponse(200, { "content-type": "audio/mpeg" }, desktopAudio),
            );
          }
          if (envelope.path.startsWith("/api/covers/cov_desk_1")) {
            return new Response(
              encodeRelayResponse(200, { "content-type": "image/png" }, new Uint8Array([1, 2, 3])),
            );
          }
          if (envelope.path === "/api/auth/logout") {
            return new Response(encodeRelayJson(200, { ok: true }));
          }
        }

        throw new Error(`Unexpected fetch URL: ${url}`);
      }),
    );

    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});

    // 1. Local track
    await store.importLocalFiles([localAudioFile]);

    // 2. Direct remote server
    await store.connectWithToken("https://home.c-137.me", "grc_direct");
    await vi.waitFor(() =>
      expect(socketsByUrl.has("wss://home.c-137.me/api/ws?ticket=ws_direct")).toBe(true),
    );
    socketsByUrl.get("wss://home.c-137.me/api/ws?ticket=ws_direct")![0]!.emit("message", {
      data: JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Danie", role: "admin" },
        syncCursor: 1,
        environmentId: "env_direct",
        queue: {
          userId: "u1",
          trackIds: [],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 0,
          updatedAtMs: 0,
        },
      }),
    });

    // 3. Relayed desktop node via one-step pairing link
    const pairingLink = `https://grace.c-137.me/#pair=DESK-01&relay=${encodeURIComponent(relayUrl)}&node=${nodeId}&e2ee=${encodeURIComponent(e2eeKey)}`;
    await store.connectWithPairingLink(pairingLink);

    const expectedRelayWsUrl = `wss://grace.c-137.me/api/relay/client/${nodeId}?auth=${keys.clientAuthProof}`;
    await vi.waitFor(() => expect(socketsByUrl.has(expectedRelayWsUrl)).toBe(true));

    const relayWs = socketsByUrl.get(expectedRelayWsUrl)![0]!;
    await vi.waitFor(() => expect(relayWs.send).toHaveBeenCalledOnce());
    const sentAuthCipher = String(relayWs.send.mock.calls[0]?.[0]);
    expect(sentAuthCipher).not.toContain("ws_desk_ticket");
    const decryptedWsAuth = JSON.parse(
      utf8Decode(
        await decryptRelayFrameAsync(keys.encKey, base64UrlToBytes(sentAuthCipher), "ws-c2n"),
      ),
    ) as { readonly type: string; readonly ticket: string };
    expect(decryptedWsAuth).toEqual({ type: "auth", ticket: "ws_desk_ticket" });

    // Deliver encrypted Hello with kind: "desktop"
    const encryptedHello = encryptRelayFrame(
      keys.encKey,
      utf8Encode(
        JSON.stringify({
          _tag: "Hello",
          user: { id: "u1", username: "danie", displayName: "Danie", role: "admin" },
          syncCursor: 1,
          environmentId: "env_desktop",
          capabilities: {
            environmentId: "env_desktop",
            name: "Workstation",
            kind: "desktop",
            version: "0.6.0",
            features: {
              streaming: true,
              transcode: true,
              liveSync: true,
              acquisition: false,
              sonicRadio: false,
              scan: true,
              openSubsonic: false,
            },
            relay: { relayUrl, nodeId },
          },
          queue: {
            userId: "u1",
            trackIds: [],
            currentIndex: 0,
            positionMs: 0,
            isPlaying: false,
            revision: 0,
            updatedAtMs: 0,
          },
        }),
      ),
      "ws-n2c",
      undefined,
      rand,
    );
    relayWs.emit("message", { data: bytesToBase64Url(encryptedHello) });

    // Unified library contains local + direct + relayed desktop tracks
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(3));
    const snap = store.getSnapshot();
    const desktopSummary = snap.environments.find((e) => e.id === "env_desktop");
    expect(desktopSummary).toBeDefined();
    expect(desktopSummary?.kind as string).toBe("desktop");
    expect(desktopSummary?.isRelayed).toBe(true);
    expect(desktopSummary?.relayUrl).toBe("https://grace.c-137.me");
    expect(desktopSummary?.status).toBe("connected");

    const desktopFiltered = filterTracksByEnvironment(
      snap.tracks,
      snap.trackEnvironments,
      "env_desktop",
    );
    expect(desktopFiltered.map((t) => t.id)).toEqual([tid("env_desktop:trk_desk_1")]);

    // Verify fetchWithEnvAuth, createEnvApiClient, and OpfsCache pin all tunnel through E2EE relay
    const lyricsRes = await fetchWithEnvAuth("env_desktop", "/api/tracks/trk_desk_1/lyrics");
    expect(lyricsRes.ok).toBe(true);
    const clientLyrics = await createEnvApiClient("env_desktop").getLyrics(tid("trk_desk_1"));
    expect(clientLyrics?.lines[0]?.text).toBe("Relayed line");

    await store.togglePin(desktopFiltered[0]!);
    await vi.waitFor(() =>
      expect(store.getSnapshot().pinned.has(tid("env_desktop:trk_desk_1"))).toBe(true),
    );
    expect(relayEnvelopeLogs.some((e) => e.innerPath === "/api/tracks/trk_desk_1/stream")).toBe(
      true,
    );
    expect(relayEnvelopeLogs.some((e) => e.innerPath === "/api/covers/cov_desk_1?w=1024")).toBe(
      true,
    );

    // Verify relay and kind: "desktop" persist across rename and store reload
    renameRemoteConnection("env_desktop", "Studio Desktop");
    const reloaded = new GracePlayerStore();
    const reloadedSummary = reloaded.getSnapshot().environments.find((e) => e.id === "env_desktop");
    expect(reloadedSummary?.name).toBe("Studio Desktop");
    expect(reloadedSummary?.kind as string).toBe("desktop");
    expect(reloadedSummary?.isRelayed).toBe(true);
    expect(reloadedSummary?.relayUrl).toBe("https://grace.c-137.me");
    expect(localMap.get(STORAGE_KEY_LINKED_ENVIRONMENTS)).toContain("node_workstation");

    store.removeEnvironment("env_desktop");
    store.removeEnvironment("env_direct");
    await store.removeLocalTrack(snap.tracks.find((t) => t.id.startsWith("local_"))!.id);
    unsub();
  });
});

describe("10WH PR 6 runtime fixes", () => {
  const emptyQueue = {
    userId: "u1",
    trackIds: [],
    currentIndex: -1,
    positionMs: 0,
    isPlaying: false,
    revision: 1,
    updatedAtMs: 100,
  };

  const flushMicrotasks = async (rounds = 12) => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };

  it("batches OPFS index persistence, keeps cached counters incremental, and calls fetch unbound", async () => {
    vi.useFakeTimers();
    const files = new Map<string, Uint8Array>();
    const indexWrites: Array<number> = [];
    const fileHandle = (name: string) => ({
      getFile: async () => {
        const bytes = files.get(name) ?? new Uint8Array();
        return {
          size: bytes.byteLength,
          lastModified: 100,
          text: async () => new TextDecoder().decode(bytes),
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        };
      },
      createWritable: async () => {
        let pending = new Uint8Array();
        return {
          write: async (data: ArrayBuffer | ArrayBufferView | string) => {
            if (typeof data === "string") {
              pending = new TextEncoder().encode(data);
            } else if (data instanceof ArrayBuffer) {
              pending = new Uint8Array(data.slice(0));
            } else {
              pending = new Uint8Array(
                (data.buffer as ArrayBuffer).slice(
                  data.byteOffset,
                  data.byteOffset + data.byteLength,
                ),
              );
            }
          },
          close: async () => {
            files.set(name, pending);
            if (name === "cache-index.json") indexWrites.push(pending.byteLength);
          },
        };
      },
    });
    const dir = {
      getFileHandle: async (name: string, opts?: { create?: boolean }) => {
        if (!files.has(name) && !opts?.create) throw new Error("NotFound");
        return fileHandle(name);
      },
      removeEntry: async (name: string) => {
        files.delete(name);
      },
      entries: async function* () {
        for (const name of files.keys()) {
          yield [name, { kind: "file" as const, name, ...fileHandle(name) }] as const;
        }
      },
    };
    vi.stubGlobal("navigator", {
      connection: { type: "wifi" },
      storage: {
        getDirectory: async () => ({
          getDirectoryHandle: async () => dir,
        }),
      },
    });
    const cache = new OpfsAudioCache(1024);
    const ids = ["opfs-a", "opfs-b", "opfs-c", "opfs-d", "opfs-e"].map((id) => tid(id));
    for (const id of ids) {
      await cache.write(id, new ArrayBuffer(4));
    }
    expect(indexWrites).toHaveLength(0);
    expect(cache.getCachedBytes()).toBe(20);
    expect(cache.getCachedTrackIds()).toEqual(new Set(ids));
    await cache.flushIndex();
    expect(indexWrites).toHaveLength(1);
    const indexJson = JSON.parse(new TextDecoder().decode(files.get("cache-index.json"))) as Array<{
      cacheKey: string;
    }>;
    expect(indexJson.map((entry) => entry.cacheKey)).toEqual(ids);
    await cache.evict([ids[0]!]);
    expect(cache.getCachedBytes()).toBe(16);
    expect(cache.getCachedTrackIds().has(ids[0]!)).toBe(false);
    expect(cache.getCachedTrackIds().size).toBe(4);
    await cache.flushIndex();
    expect(indexWrites).toHaveLength(2);

    const strictFetch = vi.fn(function (
      this: unknown,
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return Promise.resolve(new Response(new ArrayBuffer(4), { status: 200 }));
    });
    vi.stubGlobal("fetch", strictFetch);
    vi.stubGlobal("navigator", { connection: { type: "wifi" } });
    const memoryCache = new OpfsAudioCache(16);
    const bytes = await memoryCache.fetchAndCache(tid("unbound-fetch"));
    expect(bytes.byteLength).toBe(4);
    expect(strictFetch).toHaveBeenCalledOnce();
  });

  it("resumes LiveSync cold-start bootstrap from the last committed page after a drop", async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      emit: (event: string, data?: unknown) => void;
      close: () => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = () => {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.emit("close", {});
      };
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data?: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb({ data });
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);
    const total = 3_000;
    const makeResumeTrack = (index: number): Track => ({
      ...track,
      id: tid(`resume-${index}`),
      title: `Resume ${index}`,
    });
    let dropSeenResolve!: () => void;
    const dropSeen = new Promise<void>((resolve) => {
      dropSeenResolve = resolve;
    });
    let dropped = false;
    const syncUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/sync?cursor=")) {
          syncUrls.push(url);
          const parsed = new URL(url, "https://grace.test");
          const cursor = Number(parsed.searchParams.get("cursor"));
          const limit = Number(parsed.searchParams.get("limit"));
          if (cursor === 1_000 && !dropped) {
            dropped = true;
            dropSeenResolve();
            throw new Error("connection dropped");
          }
          const end = Math.min(total, cursor + limit);
          const upsertedTracks = Array.from({ length: end - cursor }, (_, offset) =>
            makeResumeTrack(cursor + offset),
          );
          return Response.json({
            fromCursor: cursor,
            cursor: end,
            serverMaxCursor: total,
            hasMore: end < total,
            upsertedTracks,
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/queue") return Response.json(emptyQueue);
        return Response.json({});
      }),
    );
    const applied: Array<TrackId> = [];
    const cursors: Array<number> = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const flushLibrary = vi.fn(async () => {
      resolveDone();
      return true;
    });
    const sync = new LiveSync(
      {
        status: vi.fn(),
        library: vi.fn(async () => undefined),
        libraryDelta: async (upserted) => {
          for (const item of upserted) applied.push(item.id);
        },
        flushLibrary,
        favorites: vi.fn(),
        historyEntry: vi.fn(),
        queue: vi.fn(),
        onCursor: (cursor) => {
          cursors.push(cursor);
        },
      },
      0,
    );
    sync.reconcile();
    const hello = (syncCursor: number) =>
      JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor,
        queue: emptyQueue,
      });
    sockets[0]!.emit("message", hello(total));
    await dropSeen;
    await flushMicrotasks(20);
    expect(syncUrls).toEqual(["/api/sync?cursor=0&limit=1000", "/api/sync?cursor=1000&limit=1000"]);
    expect(cursors).toContain(1_000);
    expect(applied).toHaveLength(1_000);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.emit("message", hello(total));
    await done;
    await flushMicrotasks(20);
    expect(syncUrls.filter((url) => url === "/api/sync?cursor=0&limit=1000")).toHaveLength(1);
    expect(syncUrls.slice(2)).toEqual([
      "/api/sync?cursor=1000&limit=1000",
      "/api/sync?cursor=2000&limit=1000",
    ]);
    expect(applied).toHaveLength(total);
    expect(new Set(applied).size).toBe(total);
    expect(cursors.at(-1)).toBe(total);
    expect(flushLibrary).toHaveBeenCalledOnce();
    sync.dispose();
    randomSpy.mockRestore();
  });

  it("backs off exponentially when Hello connections flap without resetting attempts", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      emit: (event: string, data?: unknown) => void;
      close: () => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data?: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb({ data });
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({})),
    );
    const sync = new LiveSync(
      {
        status: vi.fn(),
        library: vi.fn(async () => undefined),
        favorites: vi.fn(),
        historyEntry: vi.fn(),
        queue: vi.fn(),
      },
      1,
    );
    try {
      sync.reconcile();
      const hello = JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: emptyQueue,
      });
      const expectedDelays = [
        1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000,
      ];
      for (let i = 0; i < expectedDelays.length; i += 1) {
        const ws = sockets[i]!;
        ws.emit("message", hello);
        ws.emit("close", {});
        await vi.advanceTimersByTimeAsync(expectedDelays[i]! - 1);
        expect(sockets).toHaveLength(i + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(sockets).toHaveLength(i + 2);
      }
      const stableWs = sockets[12]!;
      stableWs.emit("message", hello);
      await vi.advanceTimersByTimeAsync(10_000);
      stableWs.emit("close", {});
      await vi.advanceTimersByTimeAsync(999);
      expect(sockets).toHaveLength(13);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(14);
    } finally {
      randomSpy.mockRestore();
      sync.dispose();
    }
  });

  it("applies small Catalog deltas incrementally without full sorting", async () => {
    const sortSpy = vi.spyOn(Array.prototype, "sort");
    try {
      const published: Array<ReadonlyArray<Track>> = [];
      const catalog = new Catalog((tracks) => {
        published.push(tracks);
      });
      const initial: Array<Track> = Array.from({ length: 2_000 }, (_, index) => ({
        ...track,
        id: tid(`cat-${index}`),
        title: `Title ${String(index).padStart(4, "0")}`,
        artist: `Artist ${String(index % 20).padStart(2, "0")}`,
        album: `Album ${String(index % 50).padStart(2, "0")}`,
      }));
      await catalog.applyDelta(initial, [], 2_000);
      sortSpy.mockClear();
      const extra: Track = {
        ...track,
        id: tid("cat-extra"),
        title: "Title 0000-extra",
        artist: "Artist 00",
        album: "Album 00",
      };
      await catalog.applyDelta([extra], [], 2_001);
      expect(sortSpy).not.toHaveBeenCalled();
      const afterInsert = published.at(-1)!;
      expect(afterInsert).not.toBe(published.at(-2));
      expect(afterInsert).toHaveLength(2_001);
      expect(afterInsert.some((item) => item.id === extra.id)).toBe(true);

      sortSpy.mockClear();
      const updated: Track = { ...initial[0]!, title: "Title 0000-updated" };
      await catalog.applyDelta([updated], [], 2_002);
      expect(sortSpy).not.toHaveBeenCalled();
      expect(published.at(-1)!.find((item) => item.id === updated.id)?.title).toBe(
        "Title 0000-updated",
      );

      sortSpy.mockClear();
      await catalog.applyDelta([], [extra.id], 2_003);
      expect(sortSpy).not.toHaveBeenCalled();
      expect(published.at(-1)!.some((item) => item.id === extra.id)).toBe(false);

      const publishCount = published.length;
      await catalog.applyDelta([], [], 2_004);
      expect(published).toHaveLength(publishCount);
      expect(catalog.getCursor()).toBe(2_004);
    } finally {
      sortSpy.mockRestore();
    }
  });

  it("updates GracePlayerStore favorites without full recompute and reuses search index for unchanged tracks", async () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => localMap.get(key) ?? null,
      setItem: (key: string, value: string) => {
        localMap.set(key, value);
      },
      removeItem: (key: string) => {
        localMap.delete(key);
      },
    });
    vi.stubGlobal("document", { hidden: false, addEventListener: vi.fn() });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    vi.stubGlobal("location", {
      hostname: "127.0.0.1",
      href: "http://127.0.0.1/",
      protocol: "http:",
    });
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("caches", {
      match: async () => undefined,
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
    });
    const sockets: Array<{
      listeners: Map<string, Array<(e: unknown) => void>>;
      emit: (event: string, data?: unknown) => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data?: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb({ data });
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/sync?cursor=0&limit=1000") {
        return Response.json({
          fromCursor: 0,
          cursor: 1,
          serverMaxCursor: 1,
          hasMore: false,
          upsertedTracks: [track],
          removedTrackIds: [],
        });
      }
      if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
      if (url === "/api/history?limit=24") return Response.json({ entries: [] });
      if (url === "/api/queue") return Response.json(emptyQueue);
      if (url === "/api/tracks/one/favorite?delta=1")
        return Response.json({ trackIds: [track.id], favoritedAtMs: {} });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    sockets[0]!.emit(
      "message",
      JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: 1,
        queue: emptyQueue,
      }),
    );
    await vi.waitFor(() => expect(store.getSnapshot().tracks).toHaveLength(1));
    const initial = store.getSnapshot();
    const storeInternals = store as unknown as { recomputeMergedState: () => void };
    const recomputeSpy = vi.spyOn(storeInternals, "recomputeMergedState");
    try {
      await store.toggleFavorite(track.id);
      expect(recomputeSpy).not.toHaveBeenCalled();
      expect(store.getSnapshot().favoriteIds.has(track.id)).toBe(true);
      expect(store.getSnapshot().favoriteAddedAtMs.has(track.id)).toBe(true);
      expect(store.getSnapshot().searchIndex).toBe(initial.searchIndex);
      expect(store.getSnapshot().tracks).toBe(initial.tracks);

      storeInternals.recomputeMergedState();
      expect(recomputeSpy).toHaveBeenCalledOnce();
      expect(store.getSnapshot().searchIndex).toBe(initial.searchIndex);
      expect(store.getSnapshot().tracks).toBe(initial.tracks);
    } finally {
      recomputeSpy.mockRestore();
      unsub();
    }
  });

  it("uses actual AudioContext sample rate for PCM budget and releases buffers on reset/fallback", async () => {
    vi.useFakeTimers();
    const decodeAudioData = vi.fn(async () => ({ duration: 180, length: 4, numberOfChannels: 2 }));
    class Context {
      state = "running";
      sampleRate = 48_000;
      currentTime = 0;
      createGain() {
        return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
      }
      createBufferSource() {
        return {
          playbackRate: { value: 1, setValueAtTime: vi.fn() },
          start: vi.fn(),
          stop: vi.fn(),
          connect: vi.fn(),
          disconnect: vi.fn(),
          addEventListener: vi.fn(),
        };
      }
      decodeAudioData = decodeAudioData;
      async suspend() {}
      async resume() {}
    }
    const audios: Array<{
      src: string;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
    }> = [];
    class MockAudio {
      src = "";
      preload = "";
      volume = 1;
      playbackRate = 1;
      currentTime = 0;
      duration = 170;
      readyState = 1;
      play = vi.fn(async () => undefined);
      pause = vi.fn();
      load = vi.fn();
      removeAttribute = vi.fn();
      addEventListener = vi.fn();
      removeEventListener = vi.fn();
      constructor() {
        audios.push(this);
      }
    }
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("navigator", { maxTouchPoints: 0, onLine: true });
    vi.stubGlobal("location", { hostname: "127.0.0.1", href: "http://127.0.0.1/" });

    const resampledTrack: Track = {
      ...track,
      id: tid("resampled-budget"),
      durationMs: 180_000,
      sampleRateHz: 44_100,
      sizeBytes: 4,
    };
    const cache = new OpfsAudioCache();
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(resampledTrack);
    expect(decodeAudioData).not.toHaveBeenCalled();
    expect(audios).toHaveLength(1);
    expect(audios[0]?.src).toBe("/api/tracks/resampled-budget/stream");
    expect(engine.getSnapshot().isPlaying).toBe(true);

    const engineInternals = engine as unknown as {
      currentBuffer: unknown;
      nextBuffer: unknown;
      invalidateCurrentLoadedSource: (ms: number) => void;
    };
    const smallTrack: Track = { ...track, id: tid("small-pcm"), durationMs: 2_000, sizeBytes: 4 };
    await cache.write(smallTrack.id, new ArrayBuffer(4));
    let leadCounter = 0;
    const loadSmallWithDecodedBuffer = async () => {
      const leadTrack: Track = {
        ...track,
        id: tid(`small-lead-${leadCounter++}`),
        durationMs: 2_000,
        sizeBytes: 4,
      };
      await cache.write(leadTrack.id, new ArrayBuffer(4));
      await engine.loadAndPlay(leadTrack, smallTrack);
      await vi.advanceTimersByTimeAsync(15_000);
      for (let i = 0; i < 24; i += 1) await Promise.resolve();
      expect(engine.getSnapshot().gaplessArmedTrackId).toBe(smallTrack.id);
      await engine.loadAndPlay(smallTrack);
      expect(engineInternals.currentBuffer).not.toBeNull();
    };

    await loadSmallWithDecodedBuffer();
    engineInternals.nextBuffer = { trackId: smallTrack.id, buffer: engineInternals.currentBuffer };
    engine.reset();
    expect(engineInternals.currentBuffer).toBeNull();
    expect(engineInternals.nextBuffer).toBeNull();

    await loadSmallWithDecodedBuffer();
    engineInternals.nextBuffer = { trackId: smallTrack.id, buffer: engineInternals.currentBuffer };
    engineInternals.invalidateCurrentLoadedSource(0);
    expect(engineInternals.currentBuffer).toBeNull();
    expect(engineInternals.nextBuffer).toBeNull();

    await loadSmallWithDecodedBuffer();
    engineInternals.nextBuffer = { trackId: smallTrack.id, buffer: engineInternals.currentBuffer };
    const largeTrack: Track = { ...track, id: tid("large-pcm"), durationMs: 300_000, sizeBytes: 4 };
    await engine.loadAndPlay(largeTrack);
    expect(engineInternals.currentBuffer).toBeNull();
    expect(engineInternals.nextBuffer).toBeNull();
    expect(engine.getSnapshot().gaplessArmedTrackId).toBeNull();
  });

  it("recovers from a stale OPFS index entry when the backing file is missing", async () => {
    const files = new Map<string, Uint8Array>();
    const fileHandle = (name: string) => ({
      getFile: async () => {
        const bytes = files.get(name) ?? new Uint8Array();
        return {
          size: bytes.byteLength,
          lastModified: 100,
          text: async () => new TextDecoder().decode(bytes),
          arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        };
      },
      createWritable: async () => {
        let pending = new Uint8Array();
        return {
          write: async (data: ArrayBuffer | ArrayBufferView | string) => {
            if (typeof data === "string") {
              pending = new TextEncoder().encode(data);
            } else if (data instanceof ArrayBuffer) {
              pending = new Uint8Array(data.slice(0));
            } else {
              pending = new Uint8Array(
                (data.buffer as ArrayBuffer).slice(
                  data.byteOffset,
                  data.byteOffset + data.byteLength,
                ),
              );
            }
          },
          close: async () => {
            files.set(name, pending);
          },
        };
      },
    });
    const dir = {
      getFileHandle: async (name: string, opts?: { create?: boolean }) => {
        if (!files.has(name) && !opts?.create) throw new Error("NotFound");
        return fileHandle(name);
      },
      removeEntry: async (name: string) => {
        files.delete(name);
      },
      entries: async function* () {
        for (const name of files.keys()) {
          yield [name, { kind: "file" as const, name, ...fileHandle(name) }] as const;
        }
      },
    };
    const installOpfs = () => {
      vi.stubGlobal("navigator", {
        storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) },
      });
    };
    installOpfs();
    const staleTrackId = tid("stale-index-track");
    files.set(`${staleTrackId}.bin`, new Uint8Array([1, 2, 3, 4]));
    files.set(
      "cache-index.json",
      new TextEncoder().encode(
        JSON.stringify([
          {
            cacheKey: staleTrackId,
            trackId: staleTrackId,
            sizeBytes: 4,
            lastUsedAtMs: 100,
            updatedAtMs: 100,
            audioRevision: "100:4",
          },
        ]),
      ),
    );
    const cache = new OpfsAudioCache(1024);
    await cache.hydrate();
    expect(cache.isCached(staleTrackId)).toBe(true);
    expect(cache.getCachedBytes()).toBe(4);
    expect(cache.getCachedTrackIds()).toEqual(new Set([staleTrackId]));

    files.delete(`${staleTrackId}.bin`);
    expect(await cache.read(staleTrackId)).toBeNull();
    expect(cache.isCached(staleTrackId)).toBe(false);
    expect(cache.getCachedBytes()).toBe(0);
    expect(cache.getCachedTrackIds().size).toBe(0);
    const cleanedIndex = JSON.parse(
      new TextDecoder().decode(files.get("cache-index.json")!),
    ) as Array<{ cacheKey: string }>;
    expect(cleanedIndex).toEqual([]);

    installOpfs();
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array([9, 8, 7, 6]), {
          status: 200,
          headers: { "content-length": "4" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const fetched = await cache.fetchAndCache(staleTrackId);
    expect(new Uint8Array(fetched)).toEqual(new Uint8Array([9, 8, 7, 6]));
    expect(fetchMock).toHaveBeenCalledOnce();
    await cache.clear();
  });

  it("cancels pending debounced OPFS index writes on clear and dispose", async () => {
    vi.useFakeTimers();
    const files = new Map<string, Uint8Array>();
    let indexWrites = 0;
    const dir = {
      getFileHandle: async (name: string, opts?: { create?: boolean }) => {
        if (!files.has(name) && !opts?.create) throw new Error("NotFound");
        return {
          getFile: async () => {
            const bytes = files.get(name) ?? new Uint8Array();
            return {
              size: bytes.byteLength,
              lastModified: 100,
              text: async () => new TextDecoder().decode(bytes),
              arrayBuffer: async () =>
                bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
            };
          },
          createWritable: async () => {
            let pending = new Uint8Array();
            return {
              write: async (data: ArrayBuffer | ArrayBufferView | string) => {
                if (typeof data === "string") {
                  pending = new TextEncoder().encode(data);
                } else if (data instanceof ArrayBuffer) {
                  pending = new Uint8Array(data.slice(0));
                } else {
                  pending = new Uint8Array(
                    (data.buffer as ArrayBuffer).slice(
                      data.byteOffset,
                      data.byteOffset + data.byteLength,
                    ),
                  );
                }
              },
              close: async () => {
                files.set(name, pending);
                if (name === "cache-index.json") indexWrites += 1;
              },
            };
          },
        };
      },
      removeEntry: async (name: string) => {
        files.delete(name);
      },
      entries: async function* () {
        for (const name of files.keys()) {
          yield [
            name,
            {
              kind: "file" as const,
              getFile: async () => {
                const bytes = files.get(name) ?? new Uint8Array();
                return {
                  size: bytes.byteLength,
                  lastModified: 100,
                  text: async () => new TextDecoder().decode(bytes),
                  arrayBuffer: async () =>
                    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
                };
              },
            },
          ] as const;
        }
      },
    };
    vi.stubGlobal("navigator", {
      storage: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) },
    });
    const cache = new OpfsAudioCache(1024);
    await cache.write(tid("cancel-clear"), new ArrayBuffer(4));
    expect(indexWrites).toBe(0);
    await cache.clear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(indexWrites).toBe(0);
    expect(files.has("cache-index.json")).toBe(false);

    const disposed = new OpfsAudioCache(1024);
    await disposed.write(tid("cancel-dispose"), new ArrayBuffer(4));
    expect(indexWrites).toBe(0);
    disposed.dispose();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(indexWrites).toBe(0);
    expect(files.has("cache-index.json")).toBe(false);
    await disposed.clear();
  });

  it("defers cold-start Catalog snapshot persistence until one final write", async () => {
    vi.useFakeTimers();
    let catalogPuts = 0;
    const stores = new Map<string, Map<string, Response>>();
    vi.stubGlobal("caches", {
      match: async () => undefined,
      open: async (name: string) => {
        let store = stores.get(name);
        if (!store) {
          store = new Map();
          stores.set(name, store);
        }
        return {
          keys: async () => [],
          match: async (key: string) => store!.get(key)?.clone(),
          put: async (key: string, value: Response) => {
            if (name === "grace-catalog-v1") catalogPuts += 1;
            store!.set(key, value);
          },
          delete: async (key: string) => store!.delete(key),
        };
      },
    });
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const sockets: Array<{
      readyState: number;
      listeners: Map<string, Array<(e: unknown) => void>>;
      emit: (event: string, data?: unknown) => void;
      close: () => void;
    }> = [];
    class MockWebSocket {
      static OPEN = 1;
      readyState = 1;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      send = vi.fn();
      close = () => {
        this.readyState = 3;
      };
      addEventListener(event: string, cb: (e: unknown) => void) {
        const list = this.listeners.get(event) ?? [];
        list.push(cb);
        this.listeners.set(event, list);
      }
      emit(event: string, data?: unknown) {
        for (const cb of this.listeners.get(event) ?? []) cb({ data });
      }
      constructor() {
        sockets.push(this);
      }
    }
    vi.stubGlobal("WebSocket", MockWebSocket);
    const totalPages = 3;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/sync?cursor=")) {
          const parsed = new URL(url, "https://grace.test");
          const cursor = Number(parsed.searchParams.get("cursor"));
          const end = cursor + 1;
          return Response.json({
            fromCursor: cursor,
            cursor: end,
            serverMaxCursor: totalPages,
            hasMore: end < totalPages,
            upsertedTracks: [{ ...track, id: tid(`cold-page-${cursor}`) }],
            removedTrackIds: [],
          });
        }
        if (url === "/api/favorites") return Response.json({ trackIds: [], favoritedAtMs: {} });
        if (url === "/api/history?limit=24") return Response.json({ entries: [] });
        if (url === "/api/queue") return Response.json(emptyQueue);
        return Response.json({});
      }),
    );
    const catalog = new Catalog(() => undefined);
    const optionsSeen: Array<{ readonly deferPersist?: boolean } | undefined> = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const sync = new LiveSync(
      {
        status: vi.fn(),
        library: vi.fn(async () => undefined),
        libraryDelta: async (upserted, removedIds, cursor, options) => {
          optionsSeen.push(options);
          await catalog.applyDelta(upserted, removedIds, cursor, options);
          await vi.advanceTimersByTimeAsync(300);
        },
        flushLibrary: async () => {
          const result = await catalog.flushPersist();
          resolveDone();
          return result;
        },
        favorites: vi.fn(),
        historyEntry: vi.fn(),
        queue: vi.fn(),
      },
      0,
    );
    sync.reconcile();
    sockets[0]!.emit(
      "message",
      JSON.stringify({
        _tag: "Hello",
        user: { id: "u1", username: "danie", displayName: "Daniel", role: "admin" },
        syncCursor: totalPages,
        queue: emptyQueue,
      }),
    );
    await done;
    await flushMicrotasks(20);
    expect(optionsSeen.length).toBeGreaterThanOrEqual(totalPages);
    expect(optionsSeen.every((options) => options?.deferPersist === true)).toBe(true);
    expect(catalogPuts).toBe(1);
    expect(catalog.getCursor()).toBe(totalPages);
    sync.dispose();
  });

  it("matches full Intl.Collator sort across 600 randomized incremental Catalog deltas", async () => {
    let seed = 0x10574e45;
    const random = () => {
      seed = (seed + 0x6d2b79f5) >>> 0;
      let value = seed;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)]!;
    const artists = ["Alpha", "alpha", "Älpha", "Beta", "中文", "Ωmega", "Zed", ""];
    const albums = ["Album 1", "album 1", "Álbum 2", "日本語", "Ω", ""];
    const titles = [
      "e",
      "é",
      "e\u0301",
      "É",
      "ss",
      "ß",
      "Straße",
      "Straße 2",
      "Song 1",
      "song 1",
      "中文歌",
      "🎵 Track",
      "Zeta",
      "",
    ];
    const collator = new Intl.Collator(undefined, { usage: "sort" });
    const compare = (a: Track, b: Track) =>
      collator.compare(a.artist, b.artist) ||
      collator.compare(a.album, b.album) ||
      (a.discNumber ?? 0) - (b.discNumber ?? 0) ||
      (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
      collator.compare(a.title, b.title);
    const makeRandomTrack = (id: string): Track => ({
      ...track,
      id: tid(id),
      artist: pick(artists),
      album: pick(albums),
      title: pick(titles),
      discNumber: Math.floor(random() * 3) + 1,
      trackNumber: Math.floor(random() * 12) + 1,
    });
    const reference = new Map<TrackId, Track>();
    let nextId = 0;
    const published: Array<ReadonlyArray<Track>> = [];
    const catalog = new Catalog((tracks) => {
      published.push(tracks);
    });
    let cursor = 0;
    for (let step = 0; step < 600; step += 1) {
      const batchMode = random();
      const upserted: Array<Track> = [];
      const removedIds: Array<TrackId> = [];
      if (reference.size === 0 || batchMode < 0.75) {
        const op = random();
        if (reference.size === 0 || op < 0.35) {
          upserted.push(makeRandomTrack(`diff-${nextId++}`));
        } else if (op < 0.65) {
          const existingId = pick([...reference.keys()]);
          const existing = reference.get(existingId)!;
          upserted.push(
            random() < 0.5
              ? { ...existing, title: pick(titles) }
              : {
                  ...existing,
                  artist: pick(artists),
                  album: pick(albums),
                  title: pick(titles),
                  trackNumber: Math.floor(random() * 12) + 1,
                  discNumber: Math.floor(random() * 3) + 1,
                },
          );
        } else {
          removedIds.push(pick([...reference.keys()]));
        }
      } else if (batchMode < 0.9) {
        const count = 1 + Math.floor(random() * 10);
        for (let i = 0; i < count; i += 1) {
          if (reference.size === 0 || random() < 0.6) {
            upserted.push(makeRandomTrack(`diff-${nextId++}`));
          } else {
            removedIds.push(pick([...reference.keys()]));
          }
        }
      } else {
        const count = 35 + Math.floor(random() * 10);
        for (let i = 0; i < count; i += 1) {
          if (reference.size === 0 || random() < 0.7) {
            upserted.push(makeRandomTrack(`diff-${nextId++}`));
          } else {
            removedIds.push(pick([...reference.keys()]));
          }
        }
      }
      for (const id of removedIds) reference.delete(id);
      for (const item of upserted) reference.set(item.id, item);
      cursor += 1;
      await catalog.applyDelta(upserted, removedIds, cursor, { deferPersist: true });
      const expected = [...reference.values()].sort(compare);
      const actual = published.at(-1)!;
      expect(actual.map((item) => item.id)).toEqual(expected.map((item) => item.id));
    }
    expect(cursor).toBe(600);
  });

  it("preserves stable tie ordering when incremental updates collide with equal sort keys", async () => {
    const collator = new Intl.Collator(undefined, { usage: "sort" });
    const compare = (a: Track, b: Track) =>
      collator.compare(a.artist, b.artist) ||
      collator.compare(a.album, b.album) ||
      (a.discNumber ?? 0) - (b.discNumber ?? 0) ||
      (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
      collator.compare(a.title, b.title);
    const published: Array<ReadonlyArray<Track>> = [];
    const catalog = new Catalog((tracks) => {
      published.push(tracks);
    });
    const makeTie = (id: string, title = "Same"): Track => ({
      ...track,
      id: tid(id),
      artist: "Same",
      album: "Same",
      discNumber: 1,
      trackNumber: 1,
      title,
    });
    const reference = new Map<TrackId, Track>();
    let cursor = 0;
    const apply = async (upserted: ReadonlyArray<Track>, removedIds: ReadonlyArray<TrackId>) => {
      for (const id of removedIds) reference.delete(id);
      for (const item of upserted) reference.set(item.id, item);
      cursor += 1;
      await catalog.applyDelta(upserted, removedIds, cursor, { deferPersist: true });
      expect(published.at(-1)!.map((item) => item.id)).toEqual(
        [...reference.values()].sort(compare).map((item) => item.id),
      );
    };
    const a = makeTie("tie-a");
    const b = makeTie("tie-b");
    const c = makeTie("tie-c");
    const other = makeTie("tie-other", "Other");
    await apply([a, b, c, other], []);
    const moved = makeTie("tie-other", "Same");
    await apply([moved], []);
    const renamed = { ...b, title: "Other" };
    await apply([renamed], []);
    const renamedBack = makeTie("tie-b", "Same");
    await apply([renamedBack], []);
    await apply([makeTie("tie-d")], []);
    await apply([], [a.id]);
    await apply([a], []);
  });

  it("computes exact PCM budget thresholds at 44.1, 48, and 96 kHz context rates", async () => {
    vi.useFakeTimers();
    const budget = 64 * 1024 * 1024;
    for (const rate of [44_100, 48_000, 96_000]) {
      class Context {
        state = "running";
        sampleRate = rate;
        currentTime = 0;
        createGain() {
          return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
        }
        createBufferSource() {
          return {
            playbackRate: { value: 1, setValueAtTime: vi.fn() },
            start: vi.fn(),
            stop: vi.fn(),
            connect: vi.fn(),
            disconnect: vi.fn(),
            addEventListener: vi.fn(),
          };
        }
        async decodeAudioData() {
          return { duration: 1, length: 4, numberOfChannels: 2 };
        }
        async suspend() {}
        async resume() {}
      }
      vi.stubGlobal("AudioContext", Context);
      vi.stubGlobal("navigator", { maxTouchPoints: 0, onLine: true });
      vi.stubGlobal("location", { hostname: "127.0.0.1", href: "http://127.0.0.1/" });
      const engine = new WebAudioEngine(new OpfsAudioCache(), vi.fn(), vi.fn());
      const internals = engine as unknown as {
        ensureContext: () => { sampleRate: number };
        exceedsDecodedPcmBudget: (item: Track) => boolean;
      };
      expect(internals.ensureContext().sampleRate).toBe(rate);
      const bytesPerMs = (rate * 2 * 4) / 1_000;
      let fitMs = Math.floor(budget / bytesPerMs);
      while (fitMs * bytesPerMs > budget) fitMs -= 1;
      while ((fitMs + 1) * bytesPerMs <= budget) fitMs += 1;
      expect(
        internals.exceedsDecodedPcmBudget({
          ...track,
          id: tid(`rate-${rate}-fit`),
          durationMs: fitMs,
          sampleRateHz: rate,
        }),
      ).toBe(false);
      expect(
        internals.exceedsDecodedPcmBudget({
          ...track,
          id: tid(`rate-${rate}-over`),
          durationMs: fitMs + 1,
          sampleRateHz: rate,
        }),
      ).toBe(true);
    }
  });

  it("routes decoded vs media lookahead using actual context rate across 44.1/48/96 kHz", async () => {
    vi.useFakeTimers();
    const cases = [
      { rate: 44_100, durationMs: 189_000, expectDecode: true },
      { rate: 48_000, durationMs: 189_000, expectDecode: false },
      { rate: 48_000, durationMs: 100_000, expectDecode: true },
      { rate: 96_000, durationMs: 100_000, expectDecode: false },
      { rate: 96_000, durationMs: 87_000, expectDecode: true },
    ];
    for (const [index, item] of cases.entries()) {
      const decodeAudioData = vi.fn(async () => ({
        duration: item.durationMs / 1_000,
        length: 4,
        numberOfChannels: 2,
      }));
      class Context {
        state = "running";
        sampleRate = item.rate;
        currentTime = 0;
        createGain() {
          return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
        }
        createBufferSource() {
          return {
            playbackRate: { value: 1, setValueAtTime: vi.fn() },
            start: vi.fn(),
            stop: vi.fn(),
            connect: vi.fn(),
            disconnect: vi.fn(),
            addEventListener: vi.fn(),
          };
        }
        decodeAudioData = decodeAudioData;
        async suspend() {}
        async resume() {}
      }
      const audios: Array<{ src: string; play: ReturnType<typeof vi.fn> }> = [];
      class MockAudio {
        src = "";
        preload = "";
        volume = 1;
        playbackRate = 1;
        currentTime = 0;
        duration = 2;
        readyState = 1;
        play = vi.fn(async () => undefined);
        pause = vi.fn();
        load = vi.fn();
        removeAttribute = vi.fn();
        addEventListener = vi.fn();
        removeEventListener = vi.fn();
        constructor() {
          audios.push(this);
        }
      }
      vi.stubGlobal("AudioContext", Context);
      vi.stubGlobal("Audio", MockAudio);
      vi.stubGlobal("URL", {
        createObjectURL: vi.fn(() => `blob:rate-${index}`),
        revokeObjectURL: vi.fn(),
      });
      vi.stubGlobal("navigator", {
        maxTouchPoints: 0,
        onLine: true,
        connection: { type: "wifi" },
      });
      vi.stubGlobal("location", { hostname: "127.0.0.1", href: "http://127.0.0.1/" });
      const cache = new OpfsAudioCache();
      const prelude: Track = {
        ...track,
        id: tid(`rate-prelude-${index}`),
        durationMs: 2_000,
        sizeBytes: 4,
      };
      const itemTrack: Track = {
        ...track,
        id: tid(`rate-case-${index}`),
        durationMs: item.durationMs,
        sampleRateHz: 44_100,
        sizeBytes: 4,
      };
      await cache.write(prelude.id, new ArrayBuffer(4));
      await cache.write(itemTrack.id, new ArrayBuffer(4));
      const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
      await engine.loadAndPlay(prelude, itemTrack, 0, { userGesture: true });
      for (let i = 0; i < 24; i += 1) await Promise.resolve();
      expect(engine.getSnapshot().gaplessArmedTrackId).toBe(itemTrack.id);
      if (item.expectDecode) {
        expect(decodeAudioData).toHaveBeenCalledOnce();
        expect(audios).toHaveLength(1);
        expect((engine as unknown as { nextBuffer: unknown }).nextBuffer).not.toBeNull();
      } else {
        expect(decodeAudioData).not.toHaveBeenCalled();
        expect(audios).toHaveLength(2);
        expect((engine as unknown as { nextMedia: unknown }).nextMedia).not.toBeNull();
      }
      engine.reset();
    }
  });

  it("keeps gapless lookahead armed across seek and custom authenticated fetchStream fallback", async () => {
    vi.useFakeTimers();
    let decodeCalls = 0;
    class Context {
      state = "running";
      sampleRate = 48_000;
      currentTime = 0;
      createGain() {
        return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
      }
      createBufferSource() {
        return {
          playbackRate: { value: 1, setValueAtTime: vi.fn() },
          start: vi.fn(),
          stop: vi.fn(),
          connect: vi.fn(),
          disconnect: vi.fn(),
          addEventListener: vi.fn(),
        };
      }
      async decodeAudioData() {
        decodeCalls += 1;
        return { duration: 2, length: 4, numberOfChannels: 2 };
      }
      async suspend() {}
      async resume() {}
    }
    const audios: Array<{ src: string; play: ReturnType<typeof vi.fn> }> = [];
    class MockAudio {
      src = "";
      preload = "";
      volume = 1;
      playbackRate = 1;
      currentTime = 0;
      duration = 2;
      readyState = 1;
      play = vi.fn(async () => undefined);
      pause = vi.fn();
      load = vi.fn();
      removeAttribute = vi.fn();
      addEventListener = vi.fn();
      removeEventListener = vi.fn();
      constructor() {
        audios.push(this);
      }
    }
    vi.stubGlobal("AudioContext", Context);
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal("navigator", {
      maxTouchPoints: 0,
      onLine: true,
      connection: { type: "wifi" },
    });
    vi.stubGlobal("location", { hostname: "127.0.0.1", href: "http://127.0.0.1/" });
    const cache = new OpfsAudioCache();
    const current: Track = { ...track, id: tid("gapless-seek-a"), durationMs: 2_000, sizeBytes: 4 };
    const next: Track = { ...track, id: tid("gapless-seek-b"), durationMs: 2_000, sizeBytes: 4 };
    await cache.write(current.id, new ArrayBuffer(4));
    await cache.write(next.id, new ArrayBuffer(4));
    const engine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await engine.loadAndPlay(current, next);
    await flushMicrotasks(20);
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
    engine.seekTo(500);
    expect(engine.getSnapshot().gaplessArmedTrackId).toBe(next.id);
    expect(engine.getPositionMs()).toBeGreaterThanOrEqual(500);
    await engine.loadAndPlay(next);
    expect(decodeCalls).toBe(1);

    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:remote-stream"),
      revokeObjectURL: vi.fn(),
    });
    const fetchStream = vi.fn(
      async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    );
    const remote: Track = {
      ...track,
      id: tid("auth-remote"),
      durationMs: 300_000,
      sizeBytes: 4,
    };
    const remoteEngine = new WebAudioEngine(
      new OpfsAudioCache(),
      vi.fn(),
      vi.fn(),
      (item) => `https://remote.test/api/tracks/${item.id}/stream`,
      undefined,
      { fetchStream },
    );
    await remoteEngine.loadAndPlay(remote);
    expect(fetchStream).toHaveBeenCalledOnce();
    expect(audios.at(-1)?.src).toBe("blob:remote-stream");
  });
});

describe("GracePlayerStore on-demand upgrade polling", () => {
  const setupPollingEnv = () => {
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => localMap.get(key) ?? null,
      setItem: (key: string, value: string) => {
        localMap.set(key, value);
      },
      removeItem: (key: string) => {
        localMap.delete(key);
      },
    });
    vi.stubGlobal("document", {
      hidden: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("window", {
      location: { href: "https://grace.test/", origin: "https://grace.test" },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setTimeout: (callback: () => void, ms: number) => globalThis.setTimeout(callback, ms),
      clearTimeout: (timer: ReturnType<typeof setTimeout>) => {
        globalThis.clearTimeout(timer);
      },
    });
    vi.stubGlobal("location", {
      href: "https://grace.test/",
      origin: "https://grace.test",
      protocol: "https:",
      hostname: "grace.test",
    });
    vi.stubGlobal("caches", {
      open: async () => ({
        keys: async () => [],
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => false,
      }),
      match: async () => undefined,
    });
    vi.stubGlobal(
      "WebSocket",
      class {
        static OPEN = 1;
        readyState = 1;
        addEventListener = vi.fn();
        send = vi.fn();
        close = vi.fn();
      },
    );
  };

  const flushMicrotasks = async (rounds = 20) => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };

  const advance = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await flushMicrotasks();
  };

  it("backs off upgrade polling from 200ms to the 3000ms cap", async () => {
    vi.useFakeTimers();
    setupPollingEnv();
    let pollCount = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.includes("/api/discovery/upgrade/od_web_backoff")) {
          pollCount += 1;
          return Response.json({
            status: "downloading",
            selectedFilename: `poll-${pollCount}.flac`,
            trackId: "od_web_backoff",
            artist: "Artist",
            title: "Fire",
            album: "Album",
            durationMs: 200_000,
            updatedAtMs: 1,
          });
        }
        return Response.json({});
      }),
    );
    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    const track = store.ensureOnDemandEntry({
      id: "web_backoff",
      title: "Fire",
      artist: "Artist",
      album: "Album",
      durationMs: 200_000,
    });
    const internals = store as unknown as {
      scheduleUpgradePoll: (trackId: TrackId) => void;
      stopUpgradePoll: (trackId: TrackId) => void;
    };
    internals.scheduleUpgradePoll(track.id);
    try {
      expect(pollCount).toBe(0);
      await advance(199);
      expect(pollCount).toBe(0);
      await advance(1);
      expect(pollCount).toBe(1);
      expect(store.getSnapshot().onDemand[track.id]?.upgradeFilename).toBe("poll-1.flac");

      await advance(399);
      expect(pollCount).toBe(1);
      await advance(1);
      expect(pollCount).toBe(2);

      await advance(799);
      expect(pollCount).toBe(2);
      await advance(1);
      expect(pollCount).toBe(3);

      await advance(1_599);
      expect(pollCount).toBe(3);
      await advance(1);
      expect(pollCount).toBe(4);

      await advance(2_999);
      expect(pollCount).toBe(4);
      await advance(1);
      expect(pollCount).toBe(5);

      await advance(2_999);
      expect(pollCount).toBe(5);
      await advance(1);
      expect(pollCount).toBe(6);
    } finally {
      internals.stopUpgradePoll(track.id);
      unsub();
    }
  });

  it("does not overlap upgrade status requests and re-arms after the response", async () => {
    vi.useFakeTimers();
    setupPollingEnv();
    let pollCount = 0;
    let resolveFirst!: (response: Response) => void;
    const firstPoll = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.includes("/api/discovery/upgrade/od_web_non_overlap")) {
          pollCount += 1;
          if (pollCount === 1) return firstPoll;
          return Response.json({
            status: "downloading",
            selectedFilename: "second.flac",
            trackId: "od_web_non_overlap",
            artist: "Artist",
            title: "Fire",
            album: "Album",
            durationMs: 200_000,
            updatedAtMs: 1,
          });
        }
        return Response.json({});
      }),
    );
    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    const track = store.ensureOnDemandEntry({
      id: "web_non_overlap",
      title: "Fire",
      artist: "Artist",
      album: "Album",
      durationMs: 200_000,
    });
    const internals = store as unknown as {
      scheduleUpgradePoll: (trackId: TrackId) => void;
      stopUpgradePoll: (trackId: TrackId) => void;
    };
    internals.scheduleUpgradePoll(track.id);
    try {
      await advance(200);
      expect(pollCount).toBe(1);
      await advance(10_000);
      expect(pollCount).toBe(1);

      resolveFirst(
        Response.json({
          status: "downloading",
          selectedFilename: "first.flac",
          trackId: "od_web_non_overlap",
          artist: "Artist",
          title: "Fire",
          album: "Album",
          durationMs: 200_000,
          updatedAtMs: 1,
        }),
      );
      await advance(0);
      expect(store.getSnapshot().onDemand[track.id]?.upgradeFilename).toBe("first.flac");

      await advance(399);
      expect(pollCount).toBe(1);
      await advance(1);
      expect(pollCount).toBe(2);
      expect(store.getSnapshot().onDemand[track.id]?.upgradeFilename).toBe("second.flac");

      internals.stopUpgradePoll(track.id);
      await advance(10_000);
      expect(pollCount).toBe(2);
    } finally {
      internals.stopUpgradePoll(track.id);
      unsub();
    }
  });

  it("ignores stale upgrade responses after the poll entry is stopped and replaced", async () => {
    vi.useFakeTimers();
    setupPollingEnv();
    let pollCount = 0;
    let resolveFirst!: (response: Response) => void;
    const firstPoll = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = String(input);
        if (url.includes("/api/discovery/upgrade/od_web_stale")) {
          pollCount += 1;
          if (pollCount === 1) return firstPoll;
          return Response.json({
            status: "downloading",
            selectedFilename: "fresh.flac",
            trackId: "od_web_stale",
            artist: "Artist",
            title: "Fire",
            album: "Album",
            durationMs: 200_000,
            updatedAtMs: 1,
          });
        }
        return Response.json({});
      }),
    );
    const store = new GracePlayerStore();
    const unsub = store.subscribe(() => {});
    const track = store.ensureOnDemandEntry({
      id: "web_stale",
      title: "Fire",
      artist: "Artist",
      album: "Album",
      durationMs: 200_000,
    });
    const internals = store as unknown as {
      scheduleUpgradePoll: (trackId: TrackId) => void;
      stopUpgradePoll: (trackId: TrackId) => void;
    };
    internals.scheduleUpgradePoll(track.id);
    try {
      await advance(200);
      expect(pollCount).toBe(1);

      internals.stopUpgradePoll(track.id);
      internals.scheduleUpgradePoll(track.id);
      await advance(200);
      expect(pollCount).toBe(2);
      expect(store.getSnapshot().onDemand[track.id]?.upgradeFilename).toBe("fresh.flac");

      resolveFirst(
        Response.json({
          status: "downloading",
          selectedFilename: "stale.flac",
          trackId: "od_web_stale",
          artist: "Artist",
          title: "Fire",
          album: "Album",
          durationMs: 200_000,
          updatedAtMs: 1,
        }),
      );
      await advance(0);
      expect(store.getSnapshot().onDemand[track.id]?.upgradeFilename).toBe("fresh.flac");

      await advance(400);
      expect(pollCount).toBe(3);

      internals.stopUpgradePoll(track.id);
      await advance(10_000);
      expect(pollCount).toBe(3);
    } finally {
      internals.stopUpgradePoll(track.id);
      unsub();
    }
  });
});

describe("GracePlayerStore catalog indexing and cold-start batching", () => {
  it("decouples pin toggles from catalog/searchIndex rebuilds while updating unavailableTrackIds", () => {
    const store = new GracePlayerStore();
    const envId = "remote-pin" as EnvironmentId;
    const t1: Track = { ...track, id: tid("pin-1"), title: "Alpha" };
    const t2: Track = { ...track, id: tid("pin-2"), title: "Beta" };
    const internals = store as unknown as {
      sessions: Map<EnvironmentId, Record<string, unknown>>;
      state: Record<string, unknown>;
      recomputeMergedState: () => void;
    };
    const session: Record<string, unknown> = {
      id: envId,
      name: "Remote",
      isCookieSession: true,
      isPrimary: true,
      serverUrl: "",
      status: "offline",
      wsStatus: "offline",
      remoteCapabilities: {
        library: true,
        favorites: true,
        history: true,
        memories: true,
        queue: true,
        playlists: true,
        scan: true,
        lyrics: true,
        radio: true,
        acquisition: true,
        openSubsonic: true,
      },
      capabilities: {
        environmentId: envId,
        name: "Remote",
        kind: "remote",
        version: "1",
        features: {
          streaming: true,
          transcode: true,
          liveSync: true,
          acquisition: true,
          sonicRadio: true,
          scan: true,
          openSubsonic: true,
        },
      },
      tracks: [t1, t2],
      stats: null,
      playlists: [],
      favoriteIds: new Set<TrackId>(),
      favoriteAddedAtMs: new Map<TrackId, number>(),
      pendingFavorites: new Map(),
      memories: [],
      historyEntries: [],
      userSyncCursor: 2,
      catalog: null,
      sync: null,
      api: null,
    };
    internals.sessions.clear();
    internals.sessions.set(envId, session);
    internals.recomputeMergedState();

    const snap0 = store.getSnapshot();
    expect(snap0.unavailableTrackIds.has(t1.id)).toBe(true);
    expect(snap0.unavailableTrackIds.has(t2.id)).toBe(true);

    // Pin t1 while offline: tracks and searchIndex references stay identical.
    internals.state = { ...internals.state, pinned: new Set<TrackId>([t1.id]) };
    internals.recomputeMergedState();
    const snap1 = store.getSnapshot();
    expect(snap1.tracks).toBe(snap0.tracks);
    expect(snap1.searchIndex).toBe(snap0.searchIndex);
    expect(snap1.unavailableTrackIds.has(t1.id)).toBe(false);
    expect(snap1.unavailableTrackIds.has(t2.id)).toBe(true);

    // Unpin t1 while offline: unavailableTrackIds updates back with zero index rebuild.
    internals.state = { ...internals.state, pinned: new Set<TrackId>() };
    internals.recomputeMergedState();
    const snap2 = store.getSnapshot();
    expect(snap2.tracks).toBe(snap0.tracks);
    expect(snap2.searchIndex).toBe(snap0.searchIndex);
    expect(snap2.unavailableTrackIds.has(t1.id)).toBe(true);
    expect(snap2.unavailableTrackIds.has(t2.id)).toBe(true);
  });

  it("reuses unchanged searchIndex entries on single-track edits and skips redundant favorite timestamp writes", () => {
    const localMap = new Map<string, string>();
    const setItem = vi.fn((k: string, v: string) => {
      localMap.set(k, v);
    });
    const removeItem = vi.fn((k: string) => {
      localMap.delete(k);
    });
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem,
      removeItem,
    });

    const store = new GracePlayerStore();
    const envId = "remote-edit" as EnvironmentId;
    const t1: Track = {
      ...track,
      id: tid("edit-1"),
      title: "Jóga",
      artist: "Björk",
      album: "Homogenic",
    };
    const t2: Track = {
      ...track,
      id: tid("edit-2"),
      title: "Hyperballad",
      artist: "Björk",
      album: "Post",
    };
    const t3: Track = {
      ...track,
      id: tid("edit-3"),
      title: "Army of Me",
      artist: "Björk",
      album: "Post",
    };
    const internals = store as unknown as {
      sessions: Map<EnvironmentId, Record<string, unknown>>;
      recomputeMergedState: () => void;
    };
    const favMap = new Map<TrackId, number>([[t1.id, 1_700_000_001_000]]);
    const session: Record<string, unknown> = {
      id: envId,
      name: "Remote",
      isCookieSession: true,
      isPrimary: true,
      serverUrl: "",
      status: "connected",
      wsStatus: "live",
      remoteCapabilities: {
        library: true,
        favorites: true,
        history: true,
        memories: true,
        queue: true,
        playlists: true,
        scan: true,
        lyrics: true,
        radio: true,
        acquisition: true,
        openSubsonic: true,
      },
      capabilities: {
        environmentId: envId,
        name: "Remote",
        kind: "remote",
        version: "1",
        features: {
          streaming: true,
          transcode: true,
          liveSync: true,
          acquisition: true,
          sonicRadio: true,
          scan: true,
          openSubsonic: true,
        },
      },
      tracks: [t1, t2, t3],
      stats: null,
      playlists: [],
      favoriteIds: new Set<TrackId>([t1.id]),
      favoriteAddedAtMs: favMap,
      pendingFavorites: new Map(),
      memories: [],
      historyEntries: [],
      userSyncCursor: 3,
      catalog: null,
      sync: null,
      api: null,
    };
    internals.sessions.clear();
    internals.sessions.set(envId, session);
    internals.recomputeMergedState();

    const snap0 = store.getSnapshot();
    const writesAfterInit = setItem.mock.calls.filter(([k]) =>
      String(k).includes("favorite"),
    ).length;
    expect(writesAfterInit).toBe(1);

    // Non-metadata edit keeps the exact same searchIndex reference and skips favorite storage write.
    const t2LyricsOnly: Track = { ...t2, hasLyrics: !t2.hasLyrics };
    session.tracks = [t1, t2LyricsOnly, t3];
    internals.recomputeMergedState();
    const snap1 = store.getSnapshot();
    expect(snap1.searchIndex).toBe(snap0.searchIndex);
    expect(snap1.favoriteAddedAtMs).toBe(snap0.favoriteAddedAtMs);
    expect(setItem.mock.calls.filter(([k]) => String(k).includes("favorite")).length).toBe(1);

    // In-place title edit updates only t2 and keeps t1/t3 folded entries exact.
    const t2Renamed: Track = { ...t2LyricsOnly, title: "Bachelorette (Édition)" };
    session.tracks = [t1, t2Renamed, t3];
    internals.recomputeMergedState();
    const snap2 = store.getSnapshot();
    expect(snap2.searchIndex.get(t1.id)).toBe(snap0.searchIndex.get(t1.id));
    expect(snap2.searchIndex.get(t3.id)).toBe(snap0.searchIndex.get(t3.id));
    expect(snap2.searchIndex.get(t2.id)).toContain("bachelorette");
    expect(snap2.searchIndex.get(t2.id)).toContain("edition");
    expect(setItem.mock.calls.filter(([k]) => String(k).includes("favorite")).length).toBe(1);

    // Reordered edit (positions shifted) also preserves exact parity.
    const t1Moved: Track = { ...t1, title: "Zoë" };
    session.tracks = [t2Renamed, t3, t1Moved];
    internals.recomputeMergedState();
    const snap3 = store.getSnapshot();
    expect(snap3.searchIndex.get(t1.id)).toContain("zoe");
    expect(snap3.searchIndex.get(t2.id)).toBe(snap2.searchIndex.get(t2.id));
    expect(snap3.searchIndex.get(t3.id)).toBe(snap2.searchIndex.get(t3.id));

    // Changing favorite timestamps triggers a write.
    session.favoriteAddedAtMs = new Map<TrackId, number>([
      [t1.id, 1_700_000_001_000],
      [t2.id, 1_700_000_002_000],
    ]);
    internals.recomputeMergedState();
    expect(setItem.mock.calls.filter(([k]) => String(k).includes("favorite")).length).toBe(2);
  });

  it("batches cold-start pages 2..N into one publish and flushes applied pages on mid-sync error", async () => {
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
    vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const localMap = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        localMap.set(k, v);
      },
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    });
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("caches", {
      open: async () => ({
        match: async () => undefined,
        put: async () => undefined,
        delete: async () => true,
        keys: async () => [],
      }),
    });

    const emptyQueue: PlaybackQueueState = {
      userId: "u1" as UserId,
      trackIds: [],
      currentIndex: -1,
      positionMs: 0,
      isPlaying: false,
      revision: 0,
      membershipRevision: 0,
      updatedAtMs: 0,
    };
    const pages = [
      {
        fromCursor: 0,
        cursor: 10,
        serverMaxCursor: 40,
        hasMore: true,
        upsertedTracks: [{ ...track, id: tid("cs-1"), title: "One" }],
        removedTrackIds: [],
      },
      {
        fromCursor: 10,
        cursor: 20,
        serverMaxCursor: 40,
        hasMore: true,
        upsertedTracks: [{ ...track, id: tid("cs-2"), title: "Two" }],
        removedTrackIds: [],
      },
      {
        fromCursor: 20,
        cursor: 30,
        serverMaxCursor: 40,
        hasMore: true,
        upsertedTracks: [{ ...track, id: tid("cs-3"), title: "Three" }],
        removedTrackIds: [],
      },
    ];

    const published: Array<ReadonlyArray<Track>> = [];
    const catalog = new Catalog((tracks) => {
      published.push(tracks);
    });
    const cursors: Array<number> = [];
    const optionsSeen: Array<
      { readonly deferPersist?: boolean; readonly deferPublish?: boolean } | undefined
    > = [];

    const sync = new LiveSync(
      {
        status: vi.fn(),
        library: vi.fn(async () => undefined),
        getFetch: () => async (url: string | URL | Request) => {
          const u = new URL(String(url), "https://grace.test");
          if (u.pathname === "/api/sync") {
            const c = Number(u.searchParams.get("cursor"));
            const page = pages.find((p) => p.fromCursor === c);
            if (!page) {
              return new Response("boom", { status: 500 });
            }
            return Response.json(page);
          }
          if (u.pathname === "/api/favorites")
            return Response.json({ trackIds: [], favoritedAtMs: {} });
          if (u.pathname === "/api/history") return Response.json({ entries: [] });
          if (u.pathname === "/api/queue") return Response.json(emptyQueue);
          return Response.json({});
        },
        libraryDelta: async (upserted, removedIds, cursor, options) => {
          optionsSeen.push(options);
          await catalog.applyDelta(upserted, removedIds, cursor, options);
        },
        flushLibrary: () => catalog.flushPersist(),
        onCursor: (cursor) => {
          cursors.push(cursor);
        },
        favorites: vi.fn(),
        historyEntry: vi.fn(),
        queue: vi.fn(),
      },
      0,
    );

    const internals = sync as unknown as {
      bootstrapColdStart: (signal: AbortSignal, startCursor?: number) => Promise<number | null>;
    };
    await expect(internals.bootstrapColdStart(new AbortController().signal, 0)).rejects.toThrow(
      "Sync unavailable",
    );

    // Page 1 published immediately, pages 2 & 3 deferred then flushed once on error.
    expect(optionsSeen[0]).toEqual({ deferPersist: true });
    expect(optionsSeen[1]).toEqual({ deferPersist: true, deferPublish: true });
    expect(optionsSeen[2]).toEqual({ deferPersist: true, deferPublish: true });
    expect(optionsSeen[3]).toEqual({ deferPersist: true });
    expect(published).toHaveLength(2);
    expect(published[0]!.map((t) => t.id)).toEqual([tid("cs-1")]);
    expect(published[1]!.map((t) => t.id)).toEqual([tid("cs-1"), tid("cs-3"), tid("cs-2")]);
    expect(catalog.getCursor()).toBe(30);
    expect(cursors).toEqual([10, 30]);
    sync.dispose();
  });
});

describe("GracePlayerStore batched offline reconciliation", () => {
  const setupLocalStorage = () => {
    const localMap = new Map<string, string>();
    const counts = { policyWrites: 0 };
    const orig = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const mockStorage = {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (k === "grace.policyPins.v1") counts.policyWrites += 1;
        localMap.set(k, v);
      },
      removeItem: (k: string) => {
        if (k === "grace.policyPins.v1") counts.policyWrites += 1;
        localMap.delete(k);
      },
      clear: () => {
        localMap.clear();
      },
      key: () => null,
      length: 0,
    };
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: mockStorage,
    });
    const restore = () => {
      if (orig) Object.defineProperty(globalThis, "localStorage", orig);
    };
    return { localMap, counts, restore };
  };

  const makeBatchTracks = (count: number): Array<Track> =>
    Array.from({ length: count }, (_, i) => ({
      id: tid(`batch-${i}`),
      title: `Batch Track ${i}`,
      artist: "Batch Artist",
      album: "Batch Album",
      durationMs: 180_000,
      sizeBytes: 5_000_000,
      codec: "flac" as const,
      hasLyrics: false,
      updatedAtMs: 1_760_000_000_000,
    }));

  it("batches unpin/pin state notifications and policyPins localStorage writes with exact final parity", async () => {
    const { localMap, counts, restore } = setupLocalStorage();
    try {
      const tracks = makeBatchTracks(200);
      const oldFavIds = new Set(tracks.slice(0, 100).map((t) => t.id));
      const newFavIds = new Set(tracks.slice(100).map((t) => t.id));

      const store = new GracePlayerStore();
      const internals = store as unknown as {
        initialized: boolean;
        state: ReturnType<GracePlayerStore["getSnapshot"]>;
        cache: { setPinned: (t: Track, pin: boolean) => Promise<void> };
        policyManagedPinIds: Set<TrackId>;
        policyReconcileEpoch: number;
        reconcileOfflinePolicyBody: (epoch: number) => Promise<void>;
      };
      internals.initialized = true;
      internals.cache = { setPinned: vi.fn(async () => undefined) };
      internals.state = {
        ...internals.state,
        tracks,
        searchIndex: new Map(tracks.map((t) => [t.id, t.title])),
        favoriteIds: newFavIds,
        pinned: new Set(oldFavIds),
        pinning: new Set(),
        offlinePolicy: "favorites",
      };
      internals.policyManagedPinIds = new Set(oldFavIds);

      let notifications = 0;
      const unsub = store.subscribe(() => {
        notifications += 1;
      });
      await internals.reconcileOfflinePolicyBody(internals.policyReconcileEpoch);
      unsub();

      // Unbatching would be 100 unpins + 1 start + 300 pin updates + 1 finish = 402 notifications and 101 writes.
      expect(notifications).toBeLessThan(20);
      expect(counts.policyWrites).toBeLessThanOrEqual(6);
      expect(store.getSnapshot().pinned).toEqual(newFavIds);
      expect(store.getSnapshot().pinning.size).toBe(0);
      expect(store.getSnapshot().offlineProgress).toEqual({
        active: false,
        completed: 100,
        total: 100,
        currentTitle: "",
        failed: 0,
      });
      const persisted = JSON.parse(localMap.get("grace.policyPins.v1") ?? "[]") as Array<string>;
      expect(new Set(persisted)).toEqual(newFavIds);
    } finally {
      restore();
    }
  });

  it("isolates one failed pin and respects cancellation via setOfflinePolicy('custom')", async () => {
    const { localMap, restore } = setupLocalStorage();
    try {
      const tracks = makeBatchTracks(50);
      const favIds = new Set(tracks.map((t) => t.id));

      const store = new GracePlayerStore();
      const internals = store as unknown as {
        initialized: boolean;
        state: ReturnType<GracePlayerStore["getSnapshot"]>;
        cache: { setPinned: (t: Track, pin: boolean) => Promise<void> };
        policyManagedPinIds: Set<TrackId>;
        policyReconcileEpoch: number;
        reconcileOfflinePolicyBody: (epoch: number) => Promise<void>;
      };
      internals.initialized = true;
      internals.cache = {
        setPinned: vi.fn(async (t: Track) => {
          if (t.id === tracks[10]!.id) throw new Error("network down");
        }),
      };
      internals.state = {
        ...internals.state,
        tracks,
        searchIndex: new Map(tracks.map((t) => [t.id, t.title])),
        favoriteIds: favIds,
        pinned: new Set(),
        pinning: new Set(),
        offlinePolicy: "favorites",
      };
      internals.policyManagedPinIds = new Set();

      await internals.reconcileOfflinePolicyBody(internals.policyReconcileEpoch);
      expect(store.getSnapshot().pinned.size).toBe(49);
      expect(store.getSnapshot().pinning.size).toBe(0);
      expect(store.getSnapshot().offlineProgress.active).toBe(false);
      expect(store.getSnapshot().offlineProgress.completed).toBe(49);
      expect(store.getSnapshot().offlineProgress.failed).toBe(1);
      const persistedAfterError = JSON.parse(
        localMap.get("grace.policyPins.v1") ?? "[]",
      ) as Array<string>;
      expect(persistedAfterError).toHaveLength(49);

      // Switching to "custom" mid-reconcile clears policyPins and does not resurrect them.
      let callCount = 0;
      internals.state = {
        ...internals.state,
        pinned: new Set(),
        offlinePolicy: "favorites",
      };
      internals.policyManagedPinIds = new Set();
      internals.cache = {
        setPinned: vi.fn(async (t: Track) => {
          callCount += 1;
          if (t.id === tracks[4]!.id) {
            store.setOfflinePolicy("custom");
          }
        }),
      };
      await internals.reconcileOfflinePolicyBody(internals.policyReconcileEpoch);
      expect(callCount).toBe(5);
      expect(store.getSnapshot().pinned.size).toBe(0);
      expect(internals.policyManagedPinIds.size).toBe(0);
      expect(localMap.has("grace.policyPins.v1")).toBe(false);
    } finally {
      restore();
    }
  });

  it("batches processPendingRepinsBody and reconcileCachedRevisionsBody stale evictions with exact parity", async () => {
    const { localMap, restore } = setupLocalStorage();
    try {
      const tracks = makeBatchTracks(100);
      const ids = new Set(tracks.map((t) => t.id));

      const store = new GracePlayerStore();
      const internals = store as unknown as {
        initialized: boolean;
        state: ReturnType<GracePlayerStore["getSnapshot"]>;
        cache: {
          setPinned: (t: Track, pin: boolean) => Promise<void>;
          evictStaleForTracks: () => Promise<Set<TrackId>>;
          listPins: () => Promise<Set<TrackId>>;
          inspectStalePins: () => Promise<{
            staleMetadata: ReadonlyArray<Track>;
            staleAudio: ReadonlyArray<Track>;
          }>;
        };
        pendingRepinIds: Set<TrackId>;
        processPendingRepinsBody: (tracks: ReadonlyArray<Track>) => Promise<void>;
        reconcileCachedRevisionsBody: (
          tracks: ReadonlyArray<Track>,
          preloadedPinnedIds?: ReadonlySet<TrackId>,
        ) => Promise<void>;
      };
      internals.initialized = true;
      internals.cache = {
        setPinned: vi.fn(async () => undefined),
        evictStaleForTracks: async () => new Set(),
        listPins: async () => new Set(ids),
        inspectStalePins: async () => ({ staleMetadata: [], staleAudio: tracks }),
      };
      internals.state = {
        ...internals.state,
        tracks,
        pinned: new Set(ids),
        pinning: new Set(),
      };
      internals.pendingRepinIds = new Set();

      let notifications = 0;
      const unsub = store.subscribe(() => {
        notifications += 1;
      });
      await internals.reconcileCachedRevisionsBody(tracks, ids);
      unsub();

      // 100 stale evicts + 100 repins: unbatched would be 100 + 300 = 400 notifications.
      expect(notifications).toBeLessThan(20);
      expect(store.getSnapshot().pinned).toEqual(ids);
      expect(store.getSnapshot().pinning.size).toBe(0);
      expect(localMap.has("grace.pendingRepins.v1")).toBe(false);
    } finally {
      restore();
    }
  });
});

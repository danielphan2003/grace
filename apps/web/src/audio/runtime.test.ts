// @effect-diagnostics globalTimers:off -- browser timer stubs drive fake-timer polling tests.
import type { LyricsDocument, Track, TrackId } from "@grace/contracts";
import {
  buildRelayVirtualServerUrl,
  decryptRelayFrameAsync,
  deriveRelayKeys,
  encodeLengthPrefixedFrame,
  encryptRelayFrame,
  generateRelayKey,
  readLinkedEnvironments,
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

import { computeDesiredPolicyPins } from "./GracePlayerStore.ts";
import {
  completePairHashIfPresent,
  disconnectRemote,
  getFetchForEnv,
  getRemoteConnections,
  parsePairingLink,
} from "./webAuth.ts";
import { browserStorageHost } from "./webHost.ts";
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
});

describe("Wave 4 Round 4 fixes", () => {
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

  it("routes unknown durationMs=0 to HTMLAudioElement with codec MIME type, decodes zero cellular lookahead PCM, and uses the 30s commit window on public WAN Wi-Fi", async () => {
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

    // Public WAN Wi-Fi same-origin lookahead follows the standard 30s commit window.
    fetchMock.mockClear();
    decodedDurationSec = 150;
    vi.stubGlobal("navigator", { connection: { type: "wifi" }, maxTouchPoints: 0 });
    vi.stubGlobal("location", { hostname: "music.c-137.me", href: "https://music.c-137.me/" });
    const wanCurrent: Track = { ...track, id: tid("wan-cur"), durationMs: 150_000 };
    const wanNext: Track = { ...track, id: tid("wan-next"), durationMs: 150_000 };
    await cache.write(wanCurrent.id, new ArrayBuffer(4));
    const wanEngine = new WebAudioEngine(cache, vi.fn(), vi.fn());
    await wanEngine.loadAndPlay(wanCurrent, wanNext);
    // MockAudio reports duration=300s, so the 30s commit window fires at 270s.
    await vi.advanceTimersByTimeAsync(269_000);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    for (let i = 0; i < 24; i += 1) await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tracks/wan-next/stream",
      expect.objectContaining({ signal: expect.any(Object) }),
    );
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

    // Standard 30s commit window on public origins (180s - 30s = 150s).
    // At 2x, lookahead triggers at 75s.
    engine.setPlaybackRate(2);
    await vi.advanceTimersByTimeAsync(74_900);
    expect(lookaheadFetches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(150);
    expect(lookaheadFetches).toContain(`/api/tracks/${tShortNext.id}/stream`);

    // Slow down: 0.5x doubles the 150s remaining delay to 300s.
    lookaheadFetches.length = 0;
    await engine.loadAndPlay(tWan1, tShortNext, 0);
    engine.setPlaybackRate(0.5);
    await vi.advanceTimersByTimeAsync(299_900);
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
});

describe("Wave 8 Round 8 shuffle after remote queue update", () => {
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
});

describe("10WH PR 6 runtime fixes", () => {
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

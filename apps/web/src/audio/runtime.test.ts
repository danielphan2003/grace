import { TrackId, type Track } from "@grace/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { OpfsAudioCache } from "./OpfsCache.ts";
import { Catalog } from "./Catalog.ts";
import { WebAudioEngine } from "./WebAudioEngine.ts";
import { PlaybackClock } from "./PlaybackClock.ts";

const track: Track = {
  id: TrackId.make("one"),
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
    const two = TrackId.make("two");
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
  it.each([{ type: "cellular" }, { type: "wifi", saveData: true }, {}])(
    "refuses speculative requests on %o",
    async (connection) => {
      vi.stubGlobal("navigator", { connection });
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      await new OpfsAudioCache().lookAhead(track, new AbortController().signal);
      expect(request).not.toHaveBeenCalled();
    },
  );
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

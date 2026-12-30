// @effect-diagnostics globalDate:off -- tests use fake timers for browser sleep deadlines.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { GraceStorageHost } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import { GracePlayerStore } from "./GracePlayerStore.ts";

const track = (id: string): Track => ({
  id: id as TrackId,
  title: id,
  artist: "Artist",
  album: "Album",
  durationMs: 120000,
  codec: "flac",
  sizeBytes: 100,
  hasLyrics: false,
  updatedAtMs: 0,
});
const storage = (): GraceStorageHost => {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
};
const stores: GracePlayerStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const makeStore = (saved = storage()) => {
  const store = new GracePlayerStore({ storage: saved });
  stores.push(store);
  return store;
};

describe("web shared store adapter", () => {
  it("uses the shared queue for paused edits and keeps duplicate occurrences", () => {
    const store = makeStore();
    const a = track("a"),
      b = track("b");
    store.runtime.playQueue([a, b, a], 1, "Test", false);
    expect(store.getSnapshot().queueIndex).toBe(1);
    expect(store.getSnapshot().currentTrack?.id).toBe(b.id);
    store.addTracksToQueue([b]);
    store.removeFromQueue(0);
    expect(store.getSnapshot().queue.map((track) => track.id)).toEqual([b.id, a.id, b.id]);
    expect(store.getSnapshot().audio.isPlaying).toBe(false);
    expect(store.getSnapshot().queue).toBe(store.runtime.getSnapshot().queue);
  });
  it("loads a restored local queue after local files become available", () => {
    const saved = storage();
    const a = track("local_restore");
    const first = makeStore(saved);
    first.runtime.setLocalTracks([a], (id) => "grace-local://" + id);
    first.runtime.playQueue([a], 0, "Local", false);
    first.seekTo(42000);
    first.dispose();
    stores.splice(stores.indexOf(first), 1);
    const restored = makeStore(saved);
    restored.runtime.setLocalTracks([a], (id) => "grace-local://" + id);
    expect(restored.runtime.getSnapshot().audio.activeTrackId).toBe(a.id);
    expect(restored.runtime.getSnapshot().queueIndex).toBe(0);
    expect(restored.getSnapshot().audio.isPlaying).toBe(false);
    expect(restored.getSnapshot().audio.durationMs).toBe(a.durationMs);
    expect(restored.getClockSnapshot().positionMs).toBe(42000);
  });
  it("restores a countdown deadline and clears it after expiry", () => {
    vi.useFakeTimers();
    const saved = storage();
    vi.setSystemTime(1_700_000_000_000);
    const deadline = 1_700_000_060_000;
    saved.setItem(
      "grace.sleepTimer.v1",
      JSON.stringify({ mode: "countdown", minutes: 1, deadlineMs: deadline }),
    );
    const store = makeStore(saved);
    expect(store.getSnapshot().sleepDeadlineMs).toBe(deadline);
    vi.advanceTimersByTime(60000);
    expect(store.getSnapshot().sleepTimerMode).toBe("off");
    expect(saved.getItem("grace.sleepTimer.v1")).toBeNull();
  });
  it("keeps playback speed in sync with the shared playback clock", () => {
    const store = makeStore();
    const setRate = vi.spyOn(store.runtime, "setPlaybackRate");
    store.setPlaybackRate(1.5);
    expect(setRate).toHaveBeenCalledWith(1.5);
    expect(store.getSnapshot().audio.playbackRate).toBe(1.5);
  });
});

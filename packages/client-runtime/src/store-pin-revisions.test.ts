import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { audioRevisionOf } from "./parsers.ts";
import { GraceClientStore } from "./store.ts";
import { STORAGE_PIN_REVISIONS } from "./storeSupport.ts";
import { makeStorage } from "./test-utils.ts";
import { jsonResponse, makeFakeAudio, sampleTrack } from "./store-test-helpers.ts";

const makeTracks = (count: number): Array<Track> =>
  Array.from({ length: count }, (_, index) => ({
    ...sampleTrack,
    id: `trk_pin_${index}` as TrackId,
    title: `Pin Track ${index}`,
    audioUpdatedAtMs: 1_000 + index,
    sizeBytes: 20_000_000 + index,
  }));

const makePinStore = () => {
  const base = makeStorage({
    "grace.environments.v1": JSON.stringify([
      {
        id: "env_test",
        name: "Test",
        serverUrl: "https://grace.c-137.me",
        authKind: "bearer",
        token: "tok_test",
        addedAtMs: 1,
      },
    ]),
  });
  const pinWrites: Array<string> = [];
  const storage = {
    getItem: (key: string) => base.getItem(key),
    setItem: (key: string, value: string) => {
      if (key === STORAGE_PIN_REVISIONS) pinWrites.push(value);
      base.setItem(key, value);
    },
    removeItem: (key: string) => {
      base.removeItem(key);
    },
  };
  const pinnedIds = new Set<string>();
  const store = new GraceClientStore({
    storage,
    audio: makeFakeAudio().host,
    offline: {
      isTrackPinned: (id) => pinnedIds.has(id),
      getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.audio` : null),
      listPinnedTrackIds: () => [...pinnedIds],
      pinTrack: async (ref) => {
        pinnedIds.add(ref.id);
      },
      unpinTrack: async (id) => {
        pinnedIds.delete(id);
      },
    },
    fetch: async () => jsonResponse({}, 404),
  });
  return { store, base, pinWrites };
};

describe("GraceClientStore pin revision persistence", () => {
  it("coalesces rapid pinTrack bursts and persists identical JSON on debounce", async () => {
    vi.useFakeTimers();
    try {
      const { store, base, pinWrites } = makePinStore();
      const tracks = makeTracks(40);
      for (const track of tracks) {
        await store.pinTrack(track);
      }
      expect(store.getSnapshot().pinnedTrackIds.size).toBe(40);
      expect(pinWrites).toHaveLength(0);
      expect(base.getItem(STORAGE_PIN_REVISIONS)).toBeNull();

      await vi.advanceTimersByTimeAsync(499);
      expect(pinWrites).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(pinWrites).toHaveLength(1);
      const expected = Object.fromEntries(
        tracks.map((track) => [track.id, audioRevisionOf(track)]),
      );
      expect(pinWrites[0]).toBe(JSON.stringify(expected));
      expect(base.getItem(STORAGE_PIN_REVISIONS)).toBe(JSON.stringify(expected));

      await vi.advanceTimersByTimeAsync(1_000);
      expect(pinWrites).toHaveLength(1);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes pin revisions synchronously on unpinTrack", async () => {
    vi.useFakeTimers();
    try {
      const { store, base, pinWrites } = makePinStore();
      const [trackA, trackB] = makeTracks(2);
      await store.pinTrack(trackA!);
      await store.pinTrack(trackB!);
      expect(pinWrites).toHaveLength(0);

      await store.unpinTrack(trackA!.id);
      expect(pinWrites).toHaveLength(1);
      const expected = { [trackB!.id]: audioRevisionOf(trackB!) };
      expect(pinWrites[0]).toBe(JSON.stringify(expected));
      expect(base.getItem(STORAGE_PIN_REVISIONS)).toBe(JSON.stringify(expected));

      await vi.advanceTimersByTimeAsync(1_000);
      expect(pinWrites).toHaveLength(1);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears pending pin revisions on clearOfflinePins and disconnect without later writes", async () => {
    vi.useFakeTimers();
    try {
      const cleared = makePinStore();
      await cleared.store.pinTrack(makeTracks(1)[0]!);
      expect(cleared.pinWrites).toHaveLength(0);
      await cleared.store.clearOfflinePins();
      expect(cleared.base.getItem(STORAGE_PIN_REVISIONS)).toBeNull();
      const clearWrites = cleared.pinWrites.length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(cleared.pinWrites).toHaveLength(clearWrites);
      expect(cleared.base.getItem(STORAGE_PIN_REVISIONS)).toBeNull();
      cleared.store.dispose();

      const disconnected = makePinStore();
      await disconnected.store.pinTrack(makeTracks(1)[0]!);
      expect(disconnected.pinWrites).toHaveLength(0);
      disconnected.store.disconnect();
      expect(disconnected.base.getItem(STORAGE_PIN_REVISIONS)).toBeNull();
      const disconnectWrites = disconnected.pinWrites.length;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(disconnected.pinWrites).toHaveLength(disconnectWrites);
      expect(disconnected.base.getItem(STORAGE_PIN_REVISIONS)).toBeNull();
      disconnected.store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes pin revisions synchronously on background and dispose", async () => {
    vi.useFakeTimers();
    try {
      const background = makePinStore();
      const tracks = makeTracks(3);
      await background.store.pinTrack(tracks[0]!);
      await background.store.pinTrack(tracks[1]!);
      expect(background.pinWrites).toHaveLength(0);

      background.store.setAppVisible(false);
      expect(background.pinWrites).toHaveLength(1);
      const expectedBackground = {
        [tracks[0]!.id]: audioRevisionOf(tracks[0]!),
        [tracks[1]!.id]: audioRevisionOf(tracks[1]!),
      };
      expect(background.pinWrites[0]).toBe(JSON.stringify(expectedBackground));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(background.pinWrites).toHaveLength(1);
      background.store.dispose();

      const disposed = makePinStore();
      await disposed.store.pinTrack(tracks[2]!);
      expect(disposed.pinWrites).toHaveLength(0);
      disposed.store.dispose();
      expect(disposed.pinWrites).toHaveLength(1);
      const expectedDispose = { [tracks[2]!.id]: audioRevisionOf(tracks[2]!) };
      expect(disposed.pinWrites[0]).toBe(JSON.stringify(expectedDispose));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(disposed.pinWrites).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

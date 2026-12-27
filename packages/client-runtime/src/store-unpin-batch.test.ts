import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { audioRevisionOf } from "./parsers.ts";
import { GraceClientStore } from "./store.ts";
import { STORAGE_PIN_REVISIONS } from "./storeSupport.ts";
import { makeStorage } from "./test-utils.ts";
import {
  jsonResponse,
  makeCapabilitiesResponse,
  makeFakeAudio,
  makeStatsResponse,
  makeSyncResponse,
  sampleTrack,
} from "./store-test-helpers.ts";

const makeTracks = (count: number): Array<Track> =>
  Array.from({ length: count }, (_, index) => ({
    ...sampleTrack,
    id: `trk_batch_${index}` as TrackId,
    title: `Batch Track ${index}`,
    audioUpdatedAtMs: 2_000 + index,
    sizeBytes: 10_000_000 + index,
  }));

const makeBatchPinStore = (options?: { readonly failIds?: ReadonlySet<string> }) => {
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
  const unpinCalls: Array<string> = [];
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
        unpinCalls.push(id);
        if (options?.failIds?.has(id)) {
          throw new Error(`unpin failed for ${id}`);
        }
        pinnedIds.delete(id);
      },
    },
    fetch: async () => jsonResponse({}, 404),
  });
  return { store, base, pinWrites, pinnedIds, unpinCalls };
};

describe("GraceClientStore.unpinTracks", () => {
  it("matches sequential unpinTrack state with a single KV write and emit", async () => {
    vi.useFakeTimers();
    try {
      const tracks = makeTracks(20);
      const unpinIds = tracks.slice(0, 12).map((t) => t.id);
      const keepIds = tracks.slice(12).map((t) => t.id);

      const batch = makeBatchPinStore();
      const seq = makeBatchPinStore();
      for (const track of tracks) {
        await batch.store.pinTrack(track);
        await seq.store.pinTrack(track);
      }
      await vi.advanceTimersByTimeAsync(500);
      batch.pinWrites.length = 0;
      seq.pinWrites.length = 0;

      let batchEmits = 0;
      let seqEmits = 0;
      const unsubBatch = batch.store.subscribe(() => {
        batchEmits += 1;
      });
      const unsubSeq = seq.store.subscribe(() => {
        seqEmits += 1;
      });

      const result = await batch.store.unpinTracks(unpinIds);
      for (const id of unpinIds) {
        await seq.store.unpinTrack(id);
      }

      unsubBatch();
      unsubSeq();

      expect(result).toEqual({
        unpinnedIds: unpinIds,
        failedIds: [],
        skippedIds: [],
        cancelled: false,
      });
      expect(batchEmits).toBe(1);
      expect(batch.pinWrites).toHaveLength(1);
      expect(seqEmits).toBe(unpinIds.length);
      expect(seq.pinWrites).toHaveLength(unpinIds.length);

      expect([...batch.store.getSnapshot().pinnedTrackIds].sort()).toEqual([...keepIds].sort());
      expect([...batch.store.getSnapshot().pinnedTrackIds].sort()).toEqual(
        [...seq.store.getSnapshot().pinnedTrackIds].sort(),
      );
      expect(batch.base.getItem(STORAGE_PIN_REVISIONS)).toBe(
        seq.base.getItem(STORAGE_PIN_REVISIONS),
      );
      const expectedRevs = Object.fromEntries(
        tracks.slice(12).map((track) => [track.id, audioRevisionOf(track)]),
      );
      expect(batch.pinWrites[0]).toBe(JSON.stringify(expectedRevs));

      await vi.advanceTimersByTimeAsync(1_000);
      expect(batch.pinWrites).toHaveLength(1);
      batch.store.dispose();
      seq.store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists and emits already-unpinned tracks when cancelled mid-batch", async () => {
    vi.useFakeTimers();
    try {
      const tracks = makeTracks(8);
      const env = makeBatchPinStore();
      for (const track of tracks) {
        await env.store.pinTrack(track);
      }
      await vi.advanceTimersByTimeAsync(500);
      env.pinWrites.length = 0;

      let emits = 0;
      const unsub = env.store.subscribe(() => {
        emits += 1;
      });

      let checks = 0;
      const result = await env.store.unpinTracks(
        tracks.map((t) => t.id),
        () => {
          checks += 1;
          return checks <= 3;
        },
      );
      unsub();

      expect(result).toEqual({
        unpinnedIds: tracks.slice(0, 3).map((t) => t.id),
        failedIds: [],
        skippedIds: [],
        cancelled: true,
      });
      expect(emits).toBe(1);
      expect(env.pinWrites).toHaveLength(1);
      const remaining = tracks.slice(3);
      expect([...env.store.getSnapshot().pinnedTrackIds].sort()).toEqual(
        remaining.map((t) => t.id).sort(),
      );
      const expectedRevs = Object.fromEntries(
        remaining.map((track) => [track.id, audioRevisionOf(track)]),
      );
      expect(env.base.getItem(STORAGE_PIN_REVISIONS)).toBe(JSON.stringify(expectedRevs));
      env.store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps failed tracks pinned and continues remaining unpins without aborting", async () => {
    vi.useFakeTimers();
    try {
      const tracks = makeTracks(6);
      const failIds = new Set<string>([tracks[1]!.id, tracks[4]!.id]);
      const env = makeBatchPinStore({ failIds });
      for (const track of tracks) {
        await env.store.pinTrack(track);
      }
      await vi.advanceTimersByTimeAsync(500);
      env.pinWrites.length = 0;

      let emits = 0;
      const unsub = env.store.subscribe(() => {
        emits += 1;
      });

      const result = await env.store.unpinTracks(tracks.map((t) => t.id));
      unsub();

      expect(result).toEqual({
        unpinnedIds: [tracks[0]!.id, tracks[2]!.id, tracks[3]!.id, tracks[5]!.id],
        failedIds: [tracks[1]!.id, tracks[4]!.id],
        skippedIds: [],
        cancelled: false,
      });
      expect(emits).toBe(1);
      expect(env.pinWrites).toHaveLength(1);
      expect([...env.store.getSnapshot().pinnedTrackIds].sort()).toEqual(
        [tracks[1]!.id, tracks[4]!.id].sort(),
      );
      const expectedRevs = {
        [tracks[1]!.id]: audioRevisionOf(tracks[1]!),
        [tracks[4]!.id]: audioRevisionOf(tracks[4]!),
      };
      expect(env.base.getItem(STORAGE_PIN_REVISIONS)).toBe(JSON.stringify(expectedRevs));
      env.store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("deduplicates IDs and skips already-unpinned tracks without extra writes or emits", async () => {
    vi.useFakeTimers();
    try {
      const tracks = makeTracks(3);
      const env = makeBatchPinStore();
      await env.store.pinTrack(tracks[0]!);
      await vi.advanceTimersByTimeAsync(500);
      env.pinWrites.length = 0;

      let emits = 0;
      const unsub = env.store.subscribe(() => {
        emits += 1;
      });

      const emptyResult = await env.store.unpinTracks([tracks[1]!.id, tracks[2]!.id]);
      expect(emptyResult).toEqual({
        unpinnedIds: [],
        failedIds: [],
        skippedIds: [tracks[1]!.id, tracks[2]!.id],
        cancelled: false,
      });
      expect(emits).toBe(0);
      expect(env.pinWrites).toHaveLength(0);
      expect(env.unpinCalls).toHaveLength(0);

      const dupResult = await env.store.unpinTracks([
        tracks[0]!.id,
        tracks[0]!.id,
        tracks[1]!.id,
        tracks[1]!.id,
      ]);
      unsub();

      expect(dupResult).toEqual({
        unpinnedIds: [tracks[0]!.id],
        failedIds: [],
        skippedIds: [tracks[1]!.id],
        cancelled: false,
      });
      expect(env.unpinCalls).toEqual([tracks[0]!.id]);
      expect(emits).toBe(1);
      expect(env.pinWrites).toHaveLength(1);
      env.store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks unpinned tracks from an unavailable remote environment in one emit", async () => {
    let serverOnline = true;
    const rawA: Track = { ...sampleTrack, id: "trk_a" as TrackId, title: "A" };
    const rawB: Track = { ...sampleTrack, id: "trk_b" as TrackId, title: "B" };
    const pinnedIds = new Set<string>();
    const storage = makeStorage();
    const store = new GraceClientStore({
      storage,
      audio: makeFakeAudio().host,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.flac` : null),
        pinTrack: async (ref) => {
          pinnedIds.add(ref.id);
        },
        unpinTrack: async (id) => {
          pinnedIds.delete(id);
        },
        listPinnedTrackIds: () => [...pinnedIds],
      },
      fetch: async (url) => {
        if (!serverOnline) throw new Error("Network offline");
        if (url.endsWith("/api/capabilities")) {
          return makeCapabilitiesResponse("env_home", "Home");
        }
        if (url.includes("/api/sync?")) {
          return makeSyncResponse([rawA, rawB]);
        }
        if (url.includes("/api/favorites")) {
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        }
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: 2 });
        return jsonResponse({}, 404);
      },
    });

    await store.addEnvironment("https://home.example.com", "tok_home");
    await store.pinTrack(rawA);
    await store.pinTrack(rawB);
    serverOnline = false;
    await store.syncEnvironment("env_home");

    expect(store.getSnapshot().unavailableTrackIds.has(rawA.id)).toBe(false);
    expect(store.getSnapshot().unavailableTrackIds.has(rawB.id)).toBe(false);

    let emits = 0;
    const unsub = store.subscribe(() => {
      emits += 1;
    });
    const res = await store.unpinTracks([rawA.id, rawB.id]);
    unsub();

    expect(res.unpinnedIds).toEqual([rawA.id, rawB.id]);
    expect(emits).toBe(1);
    expect(store.getSnapshot().unavailableTrackIds.has(rawA.id)).toBe(true);
    expect(store.getSnapshot().unavailableTrackIds.has(rawB.id)).toBe(true);
    store.dispose();
  });
});

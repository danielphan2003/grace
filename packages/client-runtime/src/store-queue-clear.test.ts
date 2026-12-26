import type { Track, TrackId } from "@grace/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { GraceAudioHost, GraceStorageHost } from "./host.ts";
import { GraceClientStore } from "./store.ts";
import { makeStorage } from "./test-utils.ts";
import { jsonResponse, makeFakeAudio, sampleTrack } from "./store-test-helpers.ts";

const PLAYBACK_STORAGE_KEY = "grace.playback.v1";

function makeCountingStorage(initial?: Record<string, string>): {
  readonly storage: GraceStorageHost;
  readonly base: ReturnType<typeof makeStorage>;
  readonly counts: { persist: number };
} {
  const base = makeStorage(initial);
  const counts = { persist: 0 };
  const storage: GraceStorageHost = {
    getItem: (key) => base.getItem(key),
    setItem: (key, value) => {
      if (key === PLAYBACK_STORAGE_KEY) counts.persist += 1;
      base.setItem(key, value);
    },
    removeItem: (key) => base.removeItem(key),
  };
  return { storage, base, counts };
}

function makeConnectedStorage(): ReturnType<typeof makeCountingStorage> {
  return makeCountingStorage({
    "grace.connection.v1": JSON.stringify({
      serverUrl: "https://grace.c-137.me",
      token: "tok_test",
    }),
  });
}

function makeAudioWithUpcomingSpy() {
  const fake = makeFakeAudio();
  const updateCalls: Array<{ readonly ids: string[]; readonly index: number }> = [];
  const host: GraceAudioHost = {
    ...fake.host,
    updateUpcomingQueue: (tracks, currentIndex) => {
      updateCalls.push({ ids: tracks.map((t) => t.id), index: currentIndex });
    },
  };
  return { host, updateCalls };
}

function makeQueueFetch(putBodies: Array<Record<string, unknown>>) {
  return async (
    url: string,
    init?: { readonly method?: string; readonly body?: string | Uint8Array<ArrayBuffer> },
  ) => {
    if (url.endsWith("/api/queue") && init?.method === "PUT") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      putBodies.push(body);
      return jsonResponse({
        userId: "usr_1",
        ...body,
        revision: 1,
        membershipRevision: 1,
        updatedAtMs: 1_000,
      });
    }
    return jsonResponse({});
  };
}

describe("GraceClientStore clearUpcomingQueue", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is a no-op for empty and single-track queues", async () => {
    vi.useFakeTimers();
    const { storage, counts } = makeConnectedStorage();
    const { host, updateCalls } = makeAudioWithUpcomingSpy();
    const putBodies: Array<Record<string, unknown>> = [];
    const store = new GraceClientStore({
      storage,
      audio: host,
      fetch: makeQueueFetch(putBodies),
    });
    let emits = 0;
    store.subscribe(() => {
      emits += 1;
    });

    store.clearUpcomingQueue();
    expect(store.getSnapshot().queue).toEqual([]);
    expect(updateCalls).toHaveLength(0);
    expect(emits).toBe(0);
    expect(counts.persist).toBe(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(putBodies).toHaveLength(0);

    store.playQueue([sampleTrack], 0, "Library", false);
    await vi.advanceTimersByTimeAsync(400);
    putBodies.length = 0;
    emits = 0;
    counts.persist = 0;

    store.clearUpcomingQueue();
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([sampleTrack.id]);
    expect(store.getSnapshot().queueIndex).toBe(0);
    expect(updateCalls).toHaveLength(0);
    expect(emits).toBe(0);
    expect(counts.persist).toBe(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(putBodies).toHaveLength(0);

    store.dispose();
  });

  it("clears upcoming tracks once with duplicate track IDs", async () => {
    vi.useFakeTimers();
    const { storage, base, counts } = makeConnectedStorage();
    const { host, updateCalls } = makeAudioWithUpcomingSpy();
    const putBodies: Array<Record<string, unknown>> = [];
    const store = new GraceClientStore({
      storage,
      audio: host,
      fetch: makeQueueFetch(putBodies),
    });
    const trackA: Track = { ...sampleTrack, id: "dup_a" as TrackId, title: "First" };
    const trackB: Track = { ...sampleTrack, id: "dup_b" as TrackId, title: "Current" };
    const trackC: Track = { ...sampleTrack, id: "dup_b" as TrackId, title: "Upcoming duplicate" };
    const trackD: Track = { ...sampleTrack, id: "dup_d" as TrackId, title: "Last" };

    store.playQueue([trackA, trackB, trackC, trackD], 1, "Songs", false);
    await vi.advanceTimersByTimeAsync(400);
    putBodies.length = 0;
    updateCalls.length = 0;
    counts.persist = 0;
    let emits = 0;
    store.subscribe(() => {
      emits += 1;
    });

    store.clearUpcomingQueue();

    const snapshot = store.getSnapshot();
    expect(snapshot.queue.map((t) => t.id)).toEqual(["dup_a", "dup_b"]);
    expect(snapshot.queue[1]?.title).toBe("Current");
    expect(snapshot.queueIndex).toBe(1);
    expect(snapshot.currentTrack?.title).toBe("Current");
    expect(updateCalls).toEqual([{ ids: ["dup_a", "dup_b"], index: 1 }]);
    expect(emits).toBe(1);
    expect(counts.persist).toBe(1);
    expect(JSON.parse(base.getItem(PLAYBACK_STORAGE_KEY) ?? "{}")).toMatchObject({
      queueIds: ["dup_a", "dup_b"],
      queueIndex: 1,
    });
    expect(putBodies).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(400);
    expect(putBodies).toHaveLength(1);
    expect(putBodies[0]).toMatchObject({
      trackIds: ["dup_a", "dup_b"],
      currentIndex: 1,
    });

    store.dispose();
  });

  it("keeps queueIndex aligned with snapshot.currentIndex when duplicate tracks exist", () => {
    const { storage } = makeConnectedStorage();
    const fake = makeFakeAudio();
    const updateCalls: Array<{ readonly ids: string[]; readonly index: number }> = [];
    const host: GraceAudioHost = {
      ...fake.host,
      updateUpcomingQueue: (tracks, currentIndex) => {
        updateCalls.push({ ids: tracks.map((t) => t.id), index: currentIndex });
      },
    };
    const store = new GraceClientStore({
      storage,
      audio: host,
      fetch: makeQueueFetch([]),
    });
    const trackA: Track = { ...sampleTrack, id: "dup_a" as TrackId, title: "Track A" };
    const trackB: Track = { ...sampleTrack, id: "dup_b" as TrackId, title: "Track B" };
    const trackC: Track = { ...sampleTrack, id: "dup_c" as TrackId, title: "Track C" };
    const trackX: Track = { ...sampleTrack, id: "dup_x" as TrackId, title: "Queued Next" };

    store.playQueue([trackA, trackB, trackA, trackC], 1, "Songs", true);
    fake.emitSnapshot({
      isPlaying: true,
      isBuffering: false,
      positionMs: 12_000,
      durationMs: trackA.durationMs,
      currentIndex: 2,
      activeTrackId: trackA.id,
      error: null,
    });

    expect(store.getSnapshot().queueIndex).toBe(2);
    expect(store.getSnapshot().currentTrack?.id).toBe(trackA.id);

    store.playNext(trackX);
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([
      "dup_a",
      "dup_b",
      "dup_a",
      "dup_x",
      "dup_c",
    ]);
    expect(store.getSnapshot().queueIndex).toBe(2);
    expect(updateCalls).toEqual([{ ids: ["dup_a", "dup_b", "dup_a", "dup_x", "dup_c"], index: 2 }]);

    store.dispose();
  });
});

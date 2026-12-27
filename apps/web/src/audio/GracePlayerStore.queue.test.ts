import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { PlaybackQueueState, Track, TrackId, UserId } from "@grace/contracts";
import { GracePlayerStore } from "./GracePlayerStore.ts";

const tid = (id: string) => id as TrackId;
const uid = (id: string) => id as UserId;

function makeTrack(id: string, title = `Title ${id}`, artist = "Artist"): Track {
  return {
    id: tid(id),
    title,
    artist,
    album: "Album",
    durationMs: 180_000,
    sizeBytes: 4_000_000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 1_000,
  };
}

function makeRemoteQueue(overrides: Partial<PlaybackQueueState> = {}): PlaybackQueueState {
  return {
    userId: uid("u1"),
    revision: 1,
    trackIds: [],
    currentIndex: -1,
    positionMs: 0,
    isPlaying: false,
    updatedAtMs: 1_000,
    ...overrides,
  };
}

function setupStoreGlobals(): void {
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
  vi.stubGlobal("document", {
    hidden: true,
    addEventListener: () => {},
  });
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
}

interface InternalStore {
  state: {
    tracks: ReadonlyArray<Track>;
    queue: ReadonlyArray<Track>;
    queueIndex: number;
    currentTrack: Track | null;
    queueRevision: number;
    shuffle: boolean;
    audio: {
      isPlaying: boolean;
      isLoading: boolean;
      durationMs: number;
      playbackRate: number;
    };
  };
  cachedCatalogMergeState: {
    tracks: ReadonlyArray<Track>;
    tracksById: ReadonlyMap<TrackId, Track>;
  } | null;
  unshuffledQueue: Track[] | null;
  pendingRemoteQueue: PlaybackQueueState | null;
  applyRemoteQueue: (
    remoteQueue: PlaybackQueueState,
    tracksOverride?: ReadonlyArray<Track>,
    force?: boolean,
  ) => void;
  playNext: (track: Track) => void;
  addToQueue: (track: Track) => void;
  removeFromQueue: (index: number) => void;
  moveQueueItem: (fromIndex: number, toIndex: number) => void;
  toggleShuffle: () => void;
}

function createInternalStore(tracks: ReadonlyArray<Track>): InternalStore {
  const store = new GracePlayerStore() as unknown as InternalStore;
  store.state = {
    ...store.state,
    tracks,
    queue: [],
    queueIndex: -1,
    currentTrack: null,
    queueRevision: 0,
    shuffle: false,
    audio: {
      ...store.state.audio,
      isPlaying: false,
      isLoading: false,
      durationMs: 180_000,
      playbackRate: 1,
    },
  };
  return store;
}

describe("GracePlayerStore remote queue catalog map reuse", () => {
  beforeEach(() => {
    setupStoreGlobals();
  });

  it("reuses cachedCatalogMergeState.tracksById when tracks array reference matches", () => {
    const t1 = makeTrack("t1", "One");
    const t2 = makeTrack("t2", "Two");
    const tracks = [t1, t2];
    const cachedT1 = makeTrack("t1", "One (cached)");
    const cachedT2 = makeTrack("t2", "Two (cached)");
    const cachedTracksById = new Map<TrackId, Track>([
      [t1.id, cachedT1],
      [t2.id, cachedT2],
    ]);

    const store = createInternalStore(tracks);
    store.cachedCatalogMergeState = { tracks, tracksById: cachedTracksById };

    store.applyRemoteQueue(
      makeRemoteQueue({
        revision: 5,
        trackIds: [t1.id, tid("missing"), t2.id],
        currentIndex: 2,
      }),
    );

    expect(store.state.queue).toEqual([cachedT1, cachedT2]);
    expect(store.state.queue[0]).toBe(cachedT1);
    expect(store.state.queue[1]).toBe(cachedT2);
    expect(store.state.queueIndex).toBe(1);
    expect(store.state.currentTrack).toBe(cachedT2);
    expect(store.state.queueRevision).toBe(5);
  });

  it("falls back to building map when cache is null, stale, or tracksOverride is given", () => {
    const t1 = makeTrack("t1", "One");
    const t2 = makeTrack("t2", "Two");
    const staleT1 = makeTrack("t1", "One (stale)");
    const overrideT2 = makeTrack("t2", "Two (override)");
    const tracks = [t1, t2];

    const nullCacheStore = createInternalStore(tracks);
    nullCacheStore.cachedCatalogMergeState = null;
    nullCacheStore.applyRemoteQueue(
      makeRemoteQueue({
        revision: 2,
        trackIds: [t1.id, t2.id],
        currentIndex: 0,
      }),
    );
    expect(nullCacheStore.state.queue[0]).toBe(t1);
    expect(nullCacheStore.state.queue[1]).toBe(t2);

    const staleStore = createInternalStore(tracks);
    staleStore.cachedCatalogMergeState = {
      tracks: [t1, t2],
      tracksById: new Map([[t1.id, staleT1]]),
    };
    staleStore.applyRemoteQueue(
      makeRemoteQueue({
        revision: 3,
        trackIds: [t1.id, t2.id],
        currentIndex: 1,
      }),
    );
    expect(staleStore.state.queue[0]).toBe(t1);
    expect(staleStore.state.queue[1]).toBe(t2);
    expect(staleStore.state.queueIndex).toBe(1);

    const overrideStore = createInternalStore(tracks);
    overrideStore.cachedCatalogMergeState = {
      tracks,
      tracksById: new Map([
        [t1.id, staleT1],
        [t2.id, t2],
      ]),
    };
    overrideStore.applyRemoteQueue(
      makeRemoteQueue({
        revision: 4,
        trackIds: [tid("missing"), t2.id],
        currentIndex: 0,
      }),
      [overrideT2],
    );
    expect(overrideStore.state.queue).toEqual([overrideT2]);
    expect(overrideStore.state.queue[0]).toBe(overrideT2);
    expect(overrideStore.state.queueIndex).toBe(0);
  });

  it("defers remote queue when library is empty and clears when remote is empty", () => {
    const store = createInternalStore([]);
    const pending = makeRemoteQueue({
      revision: 7,
      trackIds: [tid("t1")],
      currentIndex: 0,
    });
    store.applyRemoteQueue(pending);
    expect(store.pendingRemoteQueue).toBe(pending);
    expect(store.state.queueRevision).toBe(7);

    const t1 = makeTrack("t1");
    store.state = {
      ...store.state,
      queue: [t1],
      queueIndex: 0,
      currentTrack: t1,
    };
    store.applyRemoteQueue(makeRemoteQueue({ revision: 8, trackIds: [], currentIndex: -1 }));
    expect(store.state.queue).toEqual([]);
    expect(store.state.queueIndex).toBe(-1);
    expect(store.state.currentTrack).toBeNull();
    expect(store.state.queueRevision).toBe(8);
  });
});

describe("GracePlayerStore queue edits without full-catalog seeding", () => {
  beforeEach(() => {
    setupStoreGlobals();
  });

  it("handles playNext, addToQueue, moveQueueItem, removeFromQueue, and toggleShuffle without iterating state.tracks", () => {
    let catalogIterations = 0;
    const t1 = makeTrack("t1", "One");
    const t2 = makeTrack("t2", "Two");
    const t3 = makeTrack("t3", "Three");
    const externalTrack = makeTrack("ext", "External");
    const catalog = new Proxy<ReadonlyArray<Track>>([makeTrack("t1", "Wrong Catalog Copy")], {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) {
          catalogIterations += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const store = createInternalStore(catalog);

    store.playNext(t1);
    expect(store.state.queue).toEqual([t1]);
    expect(store.state.queue[0]).toBe(t1);
    expect(store.state.queueIndex).toBe(0);

    store.addToQueue(t2);
    expect(store.state.queue).toEqual([t1, t2]);
    expect(store.state.queue[1]).toBe(t2);

    store.playNext(t3);
    expect(store.state.queue).toEqual([t1, t3, t2]);

    store.moveQueueItem(2, 1);
    expect(store.state.queue).toEqual([t1, t2, t3]);

    store.addToQueue(externalTrack);
    expect(store.state.queue).toEqual([t1, t2, t3, externalTrack]);
    expect(store.state.queue[3]).toBe(externalTrack);

    store.toggleShuffle();
    expect(store.state.shuffle).toBe(true);
    expect(store.unshuffledQueue).toEqual([t1, t2, t3, externalTrack]);
    expect(store.state.queue[0]).toBe(t1);
    expect(store.state.queue).toHaveLength(4);

    store.toggleShuffle();
    expect(store.state.shuffle).toBe(false);
    expect(store.unshuffledQueue).toBeNull();
    expect(store.state.queue).toEqual([t1, t2, t3, externalTrack]);
    expect(store.state.queue[0]).toBe(t1);
    expect(store.state.queue[1]).toBe(t2);
    expect(store.state.queue[2]).toBe(t3);
    expect(store.state.queue[3]).toBe(externalTrack);

    store.removeFromQueue(1);
    expect(store.state.queue).toEqual([t1, t3, externalTrack]);

    store.removeFromQueue(2);
    store.removeFromQueue(1);
    store.removeFromQueue(0);
    expect(store.state.queue).toEqual([]);
    expect(store.state.queueIndex).toBe(-1);
    expect(store.state.currentTrack).toBeNull();
    expect(catalogIterations).toBe(0);
  });

  it("preserves duplicate precedence (extra > queue > unshuffledQueue) and duplicate removals", () => {
    const t1 = makeTrack("t1", "Catalog");
    const t2 = makeTrack("t2", "Two");
    const queueCopy = makeTrack("t1", "Queue Copy");
    const unshuffledCopy = makeTrack("t1", "Unshuffled Copy");
    const extraCopy = makeTrack("t1", "Extra Copy");

    const store = createInternalStore([t1, t2]);
    store.state = {
      ...store.state,
      queue: [queueCopy, t2, queueCopy],
      queueIndex: 0,
      currentTrack: queueCopy,
      shuffle: true,
    };
    store.unshuffledQueue = [unshuffledCopy, t2, unshuffledCopy];

    store.moveQueueItem(1, 2);
    expect(store.state.queue[0]).toBe(queueCopy);
    expect(store.state.queue[1]).toBe(queueCopy);
    expect(store.state.queue[2]).toBe(t2);
    // Queue entries override unshuffledQueue entries in the shared byId map.
    expect(store.unshuffledQueue?.[0]).toBe(queueCopy);

    store.addToQueue(extraCopy);
    expect(store.state.queue.every((t) => t.id !== t1.id || t === extraCopy)).toBe(true);
    expect(store.unshuffledQueue?.every((t) => t.id !== t1.id || t === extraCopy)).toBe(true);

    store.toggleShuffle();
    expect(store.state.shuffle).toBe(false);
    expect(store.state.queue.map((t) => t.id)).toEqual([t1.id, t2.id, t1.id, t1.id]);
    expect(store.state.queue[0]).toBe(extraCopy);
    expect(store.state.queue[2]).toBe(extraCopy);
    expect(store.state.queue[3]).toBe(extraCopy);

    store.removeFromQueue(2);
    expect(store.state.queue.map((t) => t.id)).toEqual([t1.id, t2.id, t1.id]);

    // Removing a duplicate while shuffled removes all matching ids from unshuffledQueue in reducePlayback.
    store.toggleShuffle();
    store.removeFromQueue(0);
    store.toggleShuffle();
    expect(store.state.shuffle).toBe(false);
    expect(store.state.queue.map((t) => t.id)).toEqual([t2.id]);
  });
});

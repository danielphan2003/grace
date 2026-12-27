import type { Track, TrackId } from "@grace/contracts";
import type { EnvironmentId, TrackOrigin } from "@grace/client-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { GracePlayerStore } from "./GracePlayerStore.ts";

const tid = (id: string) => id as TrackId;

const makeTrack = (id: string, overrides: Partial<Track> = {}): Track => ({
  id: tid(id),
  album: "Album",
  title: `Title ${id}`,
  artist: "Artist",
  durationMs: 2000,
  codec: "flac",
  hasLyrics: false,
  sizeBytes: 4,
  updatedAtMs: 0,
  ...overrides,
});

const REMOTE_CAPABILITIES = {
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
};

const makeCapabilities = (envId: EnvironmentId) => ({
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
});

interface SessionLike extends Record<string, unknown> {
  id: EnvironmentId;
  name: string;
  isCookieSession: boolean;
  isPrimary: boolean;
  serverUrl: string;
  status: string;
  wsStatus: string;
  remoteCapabilities: typeof REMOTE_CAPABILITIES;
  capabilities: ReturnType<typeof makeCapabilities>;
  tracks: ReadonlyArray<Track>;
  stats: null;
  playlists: [];
  favoriteIds: Set<TrackId>;
  favoriteAddedAtMs: Map<TrackId, number>;
  pendingFavorites: Map<TrackId, { readonly favorited: boolean; readonly updatedAtMs: number }>;
  favoriteSeqByTrack: Map<TrackId, number>;
  favoriteQueueByTrack: Map<TrackId, Promise<void>>;
  replayFavoritesInFlight: null;
  memories: [];
  memoriesLoaded: boolean;
  historyEntries: [];
  historyPositions: Map<TrackId, number>;
  userSyncCursor: number;
  error: string | null;
  capabilitiesProbed: boolean;
  catalog: null;
  sync: null;
  api: null;
}

const makeSession = (
  envId: EnvironmentId,
  tracks: ReadonlyArray<Track>,
  options: { readonly isPrimary?: boolean; readonly status?: string } = {},
): SessionLike => ({
  id: envId,
  name: "Remote",
  isCookieSession: true,
  isPrimary: options.isPrimary ?? true,
  serverUrl: "",
  status: options.status ?? "connected",
  wsStatus: options.status === "offline" || options.status === "error" ? "offline" : "live",
  remoteCapabilities: REMOTE_CAPABILITIES,
  capabilities: makeCapabilities(envId),
  tracks,
  stats: null,
  playlists: [],
  favoriteIds: new Set<TrackId>(),
  favoriteAddedAtMs: new Map<TrackId, number>(),
  pendingFavorites: new Map(),
  favoriteSeqByTrack: new Map<TrackId, number>(),
  favoriteQueueByTrack: new Map<TrackId, Promise<void>>(),
  replayFavoritesInFlight: null,
  memories: [],
  memoriesLoaded: true,
  historyEntries: [],
  historyPositions: new Map<TrackId, number>(),
  userSyncCursor: 0,
  error: null,
  capabilitiesProbed: true,
  catalog: null,
  sync: null,
  api: null,
});

interface InternalStore {
  sessions: Map<EnvironmentId, SessionLike>;
  state: Record<string, unknown> & {
    offlinePolicy: string;
    queue: ReadonlyArray<Track>;
    queueIndex: number;
    currentTrack: Track | null;
    pinned: ReadonlySet<TrackId>;
  };
  localTracks: ReadonlyArray<Track>;
  cachedCatalogMergeState: {
    readonly localTracks: ReadonlyArray<Track>;
    readonly primaryRemoteEnvId: EnvironmentId | null;
    readonly tracks: ReadonlyArray<Track>;
    readonly sessionSig: ReadonlyArray<readonly [EnvironmentId, string, ReadonlyArray<Track>]>;
    readonly tracksById: ReadonlyMap<TrackId, Track>;
    readonly searchIndex: ReadonlyMap<TrackId, string>;
    readonly trackOrigins: ReadonlyMap<TrackId, TrackOrigin>;
    readonly trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>;
    readonly baseUnavailableTrackIds: ReadonlySet<TrackId>;
    readonly localDuplicateMap: ReadonlyMap<TrackId, TrackId>;
  } | null;
  cachedFavoritesState: unknown;
  trackOrigins: ReadonlyMap<TrackId, TrackOrigin>;
  localDuplicateMap: ReadonlyMap<TrackId, TrackId>;
  localFavoriteIds: Set<TrackId>;
  localFavoriteAddedAtMs: Map<TrackId, number>;
  favoritesRevision: number;
  unshuffledQueue: ReadonlyArray<Track> | null;
  recomputeMergedState: (
    extraPatch?: Record<string, unknown>,
    catalogDelta?: {
      readonly environmentId: EnvironmentId;
      readonly upserted: ReadonlyArray<Track>;
      readonly removedIds: ReadonlyArray<TrackId>;
    },
  ) => void;
  getSessionOverlayFavorites: (session: SessionLike) => Set<TrackId>;
  applySessionFavorites: (
    session: SessionLike,
    trackIds: ReadonlyArray<TrackId>,
    favoritedAtMs?: Readonly<Record<string, number>>,
  ) => void;
  replaySessionPendingFavorites: (session: SessionLike) => Promise<boolean>;
  markFavoritesChanged: () => void;
}

const setupStoreGlobals = (): void => {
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
    hidden: true,
    addEventListener: () => {},
  });
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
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
};

const createHarness = (
  tracks: ReadonlyArray<Track>,
  options: { readonly status?: string } = {},
): {
  readonly store: GracePlayerStore;
  readonly internals: InternalStore;
  readonly envId: EnvironmentId;
  readonly session: SessionLike;
} => {
  const store = new GracePlayerStore();
  const envId = "remote-catalog" as EnvironmentId;
  const session = makeSession(envId, tracks, options);
  const internals = store as unknown as InternalStore;
  internals.sessions.clear();
  internals.sessions.set(envId, session);
  internals.state = { ...internals.state, offlinePolicy: "custom" };
  internals.recomputeMergedState();
  return { store, internals, envId, session };
};

const comparableState = (store: GracePlayerStore, internals: InternalStore) => {
  const snap = store.getSnapshot();
  return {
    tracks: snap.tracks.map((track) => ({ ...track })),
    searchIndex: [...snap.searchIndex.entries()].sort(([a], [b]) => a.localeCompare(b)),
    trackEnvironments: [...snap.trackEnvironments.entries()].sort(([a], [b]) => a.localeCompare(b)),
    trackOrigins: [...internals.trackOrigins.entries()]
      .map(([id, origin]) => [id, { ...origin }] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
    localDuplicateMap: [...internals.localDuplicateMap.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    ),
    favoriteIds: [...snap.favoriteIds].sort(),
    favoriteAddedAtMs: [...snap.favoriteAddedAtMs.entries()].sort(([a], [b]) => a.localeCompare(b)),
    unavailableTrackIds: [...snap.unavailableTrackIds].sort(),
    memories: snap.memories,
    queue: snap.queue.map((track) => track.id),
    currentTrack: snap.currentTrack?.id ?? null,
  };
};

beforeEach(() => {
  setupStoreGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GracePlayerStore incremental catalog merge", () => {
  it("matches the full merge across randomized edits, adds, removes, reorders, and ties", () => {
    const initial: Array<Track> = [
      makeTrack("seed-1", { title: "Same", artist: "Alpha", album: "One" }),
      makeTrack("seed-2", { title: "Same", artist: "Alpha", album: "One" }),
      makeTrack("seed-3", { title: "Zeta", artist: "Beta", album: "Two" }),
      makeTrack("seed-4", { title: "Middle", artist: "Älpha", album: "Two" }),
    ];
    const { store, internals, envId, session } = createHarness(initial);
    const collator = new Intl.Collator(undefined, { usage: "sort" });
    const compareOrder = (a: Track, b: Track) =>
      collator.compare(a.artist, b.artist) ||
      collator.compare(a.album, b.album) ||
      (a.discNumber ?? 0) - (b.discNumber ?? 0) ||
      (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
      collator.compare(a.title, b.title);
    const titles = ["Same", "same", "Édit", "Zeta", "Alpha", ""];
    const artists = ["Alpha", "alpha", "Älpha", "Beta", "中文", ""];
    const albums = ["One", "one", "Two", "Ω", ""];
    const reference = new Map<TrackId, Track>();
    const sequence = new Map<TrackId, number>();
    let nextSequence = 0;
    for (const track of initial) {
      reference.set(track.id, track);
      sequence.set(track.id, nextSequence);
      nextSequence += 1;
    }
    let seed = 0x6d2b79f5;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const pick = <T>(items: ReadonlyArray<T>): T => items[next() % items.length]!;
    const sortedTracks = () =>
      [...reference.values()].sort(
        (a, b) => compareOrder(a, b) || (sequence.get(a.id) ?? 0) - (sequence.get(b.id) ?? 0),
      );
    let nextId = 0;

    for (let step = 0; step < 120; step += 1) {
      const operation = next() % 100;
      const upserted: Array<Track> = [];
      const removedIds: Array<TrackId> = [];
      if (operation < 22 || reference.size < 5) {
        const id = `diff-${String(nextId)}`;
        nextId += 1;
        const track = makeTrack(id, {
          title: pick(titles),
          artist: pick(artists),
          album: pick(albums),
          discNumber: 1 + (next() % 2),
          trackNumber: next() % 8,
          updatedAtMs: step,
        });
        reference.set(track.id, track);
        sequence.set(track.id, nextSequence);
        nextSequence += 1;
        upserted.push(track);
      } else if (operation < 40) {
        const id = pick([...reference.keys()]);
        reference.delete(id);
        sequence.delete(id);
        removedIds.push(id);
      } else if (operation < 64) {
        const id = pick([...reference.keys()]);
        const existing = reference.get(id)!;
        const updated: Track = {
          ...existing,
          title: pick(titles),
          artist: pick(artists),
          album: pick(albums),
          discNumber: 1 + (next() % 2),
          trackNumber: next() % 8,
          updatedAtMs: step,
        };
        reference.set(id, updated);
        upserted.push(updated);
      } else if (operation < 84) {
        const id = pick([...reference.keys()]);
        const existing = reference.get(id)!;
        const updated: Track = {
          ...existing,
          hasLyrics: !existing.hasLyrics,
          sizeBytes: existing.sizeBytes + 1 + (next() % 10),
          updatedAtMs: step,
        };
        reference.set(id, updated);
        upserted.push(updated);
      } else if (operation < 93) {
        const id = pick([...reference.keys()]);
        const existing = reference.get(id)!;
        reference.delete(id);
        sequence.delete(id);
        const updated: Track = { ...existing, updatedAtMs: step };
        reference.set(id, updated);
        sequence.set(id, nextSequence);
        nextSequence += 1;
        removedIds.push(id);
        upserted.push(updated);
      } else {
        for (let index = 0; index < 4; index += 1) {
          const id = `batch-${String(nextId)}`;
          nextId += 1;
          const track = makeTrack(id, {
            title: pick(titles),
            artist: pick(artists),
            album: pick(albums),
            updatedAtMs: step,
          });
          reference.set(track.id, track);
          sequence.set(track.id, nextSequence);
          nextSequence += 1;
          upserted.push(track);
        }
      }

      const nextTracks = sortedTracks();
      session.tracks = nextTracks;
      internals.recomputeMergedState({}, { environmentId: envId, upserted, removedIds });
      expect(internals.cachedCatalogMergeState?.tracks).toBe(nextTracks);
      const incremental = comparableState(store, internals);

      internals.cachedCatalogMergeState = null;
      internals.recomputeMergedState();
      const full = comparableState(store, internals);
      expect(incremental).toEqual(full);
    }
  });

  it("uses the full merge fallback for local tracks, offline and error status, multi-env sessions, and full publishes", () => {
    const base = [makeTrack("a", { title: "Alpha" }), makeTrack("b", { title: "Beta" })];
    const extra = makeTrack("c", { title: "Gamma" });
    const sorted = (tracks: ReadonlyArray<Track>) =>
      [...tracks].sort((a, b) => a.title.localeCompare(b.title));

    {
      const { store, internals, session } = createHarness(base);
      session.tracks = sorted([...base, extra]);
      internals.recomputeMergedState();
      expect(internals.cachedCatalogMergeState?.tracks).not.toBe(session.tracks);
      expect(store.getSnapshot().tracks.map((track) => track.id)).toEqual([
        base[0]!.id,
        base[1]!.id,
        extra.id,
      ]);
    }

    {
      const { store, internals, envId, session } = createHarness(base);
      const localTrack = makeTrack("local_1", { title: "Local" });
      internals.localTracks = [localTrack];
      session.tracks = sorted([...base, extra]);
      internals.recomputeMergedState(
        {},
        { environmentId: envId, upserted: [extra], removedIds: [] },
      );
      expect(internals.cachedCatalogMergeState?.tracks).not.toBe(session.tracks);
      expect(store.getSnapshot().tracks.map((track) => track.id)).toEqual([
        localTrack.id,
        base[0]!.id,
        base[1]!.id,
        extra.id,
      ]);
    }

    for (const status of ["offline", "error"]) {
      const { store, internals, envId, session } = createHarness(base);
      session.status = status;
      session.tracks = sorted([...base, extra]);
      internals.recomputeMergedState(
        {},
        { environmentId: envId, upserted: [extra], removedIds: [] },
      );
      expect(internals.cachedCatalogMergeState?.tracks).not.toBe(session.tracks);
      const snap = store.getSnapshot();
      expect(snap.tracks.map((track) => track.id)).toEqual([base[0]!.id, base[1]!.id, extra.id]);
      expect(snap.unavailableTrackIds.has(extra.id)).toBe(true);
    }

    {
      const { store, internals, envId, session } = createHarness(base);
      const secondaryEnvId = "remote-secondary" as EnvironmentId;
      const secondaryTrack = makeTrack("secondary-1", { title: "Secondary" });
      internals.sessions.set(
        secondaryEnvId,
        makeSession(secondaryEnvId, [secondaryTrack], { isPrimary: false }),
      );
      session.tracks = sorted([...base, extra]);
      internals.recomputeMergedState(
        {},
        { environmentId: envId, upserted: [extra], removedIds: [] },
      );
      expect(internals.cachedCatalogMergeState?.tracks).not.toBe(session.tracks);
      const snap = store.getSnapshot();
      expect(snap.tracks.map((track) => track.id)).toEqual([
        base[0]!.id,
        base[1]!.id,
        extra.id,
        "remote-secondary:secondary-1",
      ]);
      expect([...snap.trackEnvironments.values()]).toContain(secondaryEnvId);
    }
  });

  it("reconciles queued tracks on the incremental fast path", () => {
    const t1 = makeTrack("q-1", { title: "Alpha" });
    const t2 = makeTrack("q-2", { title: "Beta" });
    const t3 = makeTrack("q-3", { title: "Gamma" });
    const { store, internals, envId, session } = createHarness([t1, t2, t3]);
    internals.state = {
      ...internals.state,
      queue: [t1, t2],
      queueIndex: 0,
      currentTrack: t1,
    };
    internals.unshuffledQueue = [t1, t2];

    const t1Updated: Track = { ...t1, title: "Alpha Updated" };
    session.tracks = [t1Updated, t2, t3];
    internals.recomputeMergedState(
      {},
      { environmentId: envId, upserted: [t1Updated], removedIds: [] },
    );
    expect(internals.cachedCatalogMergeState?.tracks).toBe(session.tracks);
    expect(store.getSnapshot().queue[0]).toEqual(t1Updated);
    expect(store.getSnapshot().currentTrack).toEqual(t1Updated);
    expect(store.getSnapshot().queue[1]).toEqual(t2);
    expect(internals.unshuffledQueue?.[0]).toEqual(t1Updated);

    session.tracks = [t1Updated, t3];
    internals.recomputeMergedState({}, { environmentId: envId, upserted: [], removedIds: [t2.id] });
    expect(internals.cachedCatalogMergeState?.tracks).toBe(session.tracks);
    expect(store.getSnapshot().queue.map((track) => track.id)).toEqual([t1Updated.id]);
    expect(store.getSnapshot().currentTrack?.id).toBe(t1Updated.id);
    expect(internals.unshuffledQueue?.map((track) => track.id)).toEqual([t1Updated.id]);
  });

  it("caches merged favorites and invalidates on favorite mutations and timestamp changes", async () => {
    const t1 = makeTrack("fav-1", { title: "Alpha" });
    const t2 = makeTrack("fav-2", { title: "Beta" });
    const { store, internals } = createHarness([t1, t2]);
    const overlaySpy = vi.spyOn(
      internals as unknown as {
        getSessionOverlayFavorites: (session: SessionLike) => Set<TrackId>;
      },
      "getSessionOverlayFavorites",
    );

    internals.recomputeMergedState();
    expect(overlaySpy).toHaveBeenCalledTimes(1);
    internals.recomputeMergedState();
    expect(overlaySpy).toHaveBeenCalledTimes(1);

    await store.toggleFavorite(t1.id);
    expect(overlaySpy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().favoriteIds.has(t1.id)).toBe(true);
    internals.recomputeMergedState();
    expect(overlaySpy).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().favoriteIds.has(t1.id)).toBe(true);

    const session = internals.sessions.values().next().value!;
    session.favoriteAddedAtMs = new Map<TrackId, number>([[t1.id, 5_000]]);
    internals.recomputeMergedState();
    expect(overlaySpy).toHaveBeenCalledTimes(3);
    expect(store.getSnapshot().favoriteAddedAtMs.get(t1.id)).toBe(5_000);

    await store.toggleFavorite(t1.id);
    expect(overlaySpy).toHaveBeenCalledTimes(4);
    expect(store.getSnapshot().favoriteIds.has(t1.id)).toBe(false);
    internals.recomputeMergedState();
    expect(overlaySpy).toHaveBeenCalledTimes(4);
    expect(store.getSnapshot().favoriteIds.has(t1.id)).toBe(false);
  });

  it("copies search and provenance maps on write while keeping published snapshots immutable", () => {
    const t1 = makeTrack("s-1", { title: "Alpha", artist: "One", album: "First" });
    const t2 = makeTrack("s-2", { title: "Beta", artist: "Two", album: "Second" });
    const t3 = makeTrack("s-3", { title: "Gamma", artist: "Three", album: "Third" });
    const { store, internals, envId, session } = createHarness([t1, t2, t3]);
    const initial = store.getSnapshot();
    const initialOrigins = internals.trackOrigins;
    const initialEnvironments = initial.trackEnvironments;

    const t2LyricsOnly: Track = { ...t2, hasLyrics: true, sizeBytes: 99 };
    session.tracks = [t1, t2LyricsOnly, t3];
    internals.recomputeMergedState(
      {},
      { environmentId: envId, upserted: [t2LyricsOnly], removedIds: [] },
    );
    const afterLyrics = store.getSnapshot();
    expect(internals.cachedCatalogMergeState?.tracks).toBe(session.tracks);
    expect(afterLyrics.tracks).toBe(session.tracks);
    // Metadata-only edits keep reusing the unchanged search and provenance maps.
    expect(afterLyrics.searchIndex).toBe(initial.searchIndex);
    expect(afterLyrics.trackEnvironments).toBe(initialEnvironments);
    expect(afterLyrics.searchIndex.get(t2.id)).toBe(initial.searchIndex.get(t2.id));

    const t2Renamed: Track = { ...t2LyricsOnly, title: "Zeta", album: "Renamed" };
    session.tracks = [t1, t3, t2Renamed];
    internals.recomputeMergedState(
      {},
      { environmentId: envId, upserted: [t2Renamed], removedIds: [] },
    );
    const afterRename = store.getSnapshot();
    expect(internals.cachedCatalogMergeState?.tracks).toBe(session.tracks);
    expect(afterRename.searchIndex).not.toBe(initial.searchIndex);
    // The previously published snapshot map must not have been mutated in place.
    expect(initial.searchIndex.get(t2.id)).toBe("beta second two");
    expect(afterRename.searchIndex.get(t1.id)).toBe(initial.searchIndex.get(t1.id));
    expect(afterRename.searchIndex.get(t3.id)).toBe(initial.searchIndex.get(t3.id));
    expect(afterRename.searchIndex.get(t2.id)).toBe("zeta renamed two");
    expect(afterRename.trackEnvironments).toBe(initialEnvironments);

    const t4 = makeTrack("s-4", { title: "Delta", artist: "Four", album: "Fourth" });
    session.tracks = [t4, t1, t3, t2Renamed];
    internals.recomputeMergedState({}, { environmentId: envId, upserted: [t4], removedIds: [] });
    const afterAdd = store.getSnapshot();
    expect(internals.cachedCatalogMergeState?.tracks).toBe(session.tracks);
    expect(afterAdd.searchIndex.get(t4.id)).toBe("delta fourth four");
    expect(afterAdd.searchIndex.size).toBe(4);
    expect(afterAdd.trackEnvironments).not.toBe(initialEnvironments);
    expect(initialEnvironments.has(t4.id)).toBe(false);
    expect(initialOrigins.has(t4.id)).toBe(false);
    expect(afterAdd.trackEnvironments.size).toBe(4);

    session.tracks = [t4, t3, t2Renamed];
    internals.recomputeMergedState({}, { environmentId: envId, upserted: [], removedIds: [t1.id] });
    const afterRemove = store.getSnapshot();
    expect(internals.cachedCatalogMergeState?.tracks).toBe(session.tracks);
    expect(afterRemove.searchIndex.has(t1.id)).toBe(false);
    expect(afterRemove.searchIndex.size).toBe(3);
    expect(afterAdd.searchIndex.has(t1.id)).toBe(true);
    expect(afterAdd.trackEnvironments.has(t1.id)).toBe(true);
    expect(afterRemove.trackEnvironments.has(t1.id)).toBe(false);
    expect(afterRemove.trackEnvironments.size).toBe(3);

    const incremental = comparableState(store, internals);
    internals.cachedCatalogMergeState = null;
    internals.recomputeMergedState();
    expect(comparableState(store, internals)).toEqual(incremental);
    expect(store.getSnapshot().searchIndex.size).toBe(3);
  });

  it("invalidates cached favorites for same-size overlay mutations and keeps published favorite maps immutable", async () => {
    const t1 = makeTrack("fav-1", { title: "Alpha" });
    const t2 = makeTrack("fav-2", { title: "Beta" });
    const { store, internals, session } = createHarness([t1, t2]);
    const overlaySpy = vi.spyOn(
      internals as unknown as {
        getSessionOverlayFavorites: (session: SessionLike) => Set<TrackId>;
      },
      "getSessionOverlayFavorites",
    );
    internals.recomputeMergedState();
    expect(overlaySpy).toHaveBeenCalledTimes(1);

    session.favoriteIds.add(t2.id);
    session.pendingFavorites.set(t1.id, { favorited: true, updatedAtMs: 10 });
    internals.markFavoritesChanged();
    internals.recomputeMergedState();
    expect(overlaySpy).toHaveBeenCalledTimes(2);
    const both = store.getSnapshot();
    expect([...both.favoriteIds].sort()).toEqual([t1.id, t2.id]);
    internals.recomputeMergedState();
    expect(overlaySpy).toHaveBeenCalledTimes(2);

    // Same Map identity and size, different pending value: only the revision can catch this.
    session.pendingFavorites.set(t1.id, { favorited: false, updatedAtMs: 20 });
    internals.markFavoritesChanged();
    internals.recomputeMergedState();
    expect(overlaySpy).toHaveBeenCalledTimes(3);
    const withoutT1 = store.getSnapshot();
    expect([...withoutT1.favoriteIds]).toEqual([t2.id]);
    expect(both.favoriteIds.has(t1.id)).toBe(true);

    internals.applySessionFavorites(session, [t1.id, t2.id], { [t1.id]: 5_000, [t2.id]: 6_000 });
    expect(overlaySpy).toHaveBeenCalledTimes(4);
    // The pending unfavorite for t1 still overlays the server snapshot.
    expect(store.getSnapshot().favoriteIds.has(t1.id)).toBe(false);
    session.pendingFavorites.delete(t1.id);
    internals.markFavoritesChanged();
    internals.recomputeMergedState();
    expect(overlaySpy).toHaveBeenCalledTimes(5);
    expect(store.getSnapshot().favoriteIds.has(t1.id)).toBe(true);
    const withTimestamps = store.getSnapshot();
    const oldTimestamp = withTimestamps.favoriteAddedAtMs.get(t1.id);
    internals.applySessionFavorites(session, [t1.id, t2.id], { [t1.id]: 9_000, [t2.id]: 6_000 });
    expect(overlaySpy).toHaveBeenCalledTimes(6);
    expect(withTimestamps.favoriteAddedAtMs.get(t1.id)).toBe(oldTimestamp);
    expect(store.getSnapshot().favoriteAddedAtMs.get(t1.id)).toBe(9_000);

    // Local favorite toggles invalidate too.
    const localTrack = makeTrack("local_fav_1", { title: "Local" });
    internals.localTracks = [localTrack];
    internals.recomputeMergedState();
    await store.toggleFavorite(localTrack.id);
    expect(store.getSnapshot().favoriteIds.has(localTrack.id)).toBe(true);
    await store.toggleFavorite(localTrack.id);
    expect(store.getSnapshot().favoriteIds.has(localTrack.id)).toBe(false);

    // Replaying a rejected pending favorite deletes it and bumps the revision.
    session.pendingFavorites.set(t2.id, { favorited: false, updatedAtMs: 30 });
    internals.markFavoritesChanged();
    internals.recomputeMergedState();
    expect(store.getSnapshot().favoriteIds.has(t2.id)).toBe(false);
    const callsBeforeReplay = overlaySpy.mock.calls.length;
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    await internals.replaySessionPendingFavorites(session);
    expect(session.pendingFavorites.has(t2.id)).toBe(false);
    internals.recomputeMergedState();
    expect(overlaySpy.mock.calls.length).toBeGreaterThan(callsBeforeReplay);
    expect(store.getSnapshot().favoriteIds.has(t2.id)).toBe(true);
  });

  it("matches full recompute across randomized catalog, favorites, queue, and fallback transitions", async () => {
    const collator = new Intl.Collator(undefined, { usage: "sort" });
    const compareOrder = (a: Track, b: Track) =>
      collator.compare(a.artist, b.artist) ||
      collator.compare(a.album, b.album) ||
      (a.discNumber ?? 0) - (b.discNumber ?? 0) ||
      (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
      collator.compare(a.title, b.title);
    const titles = ["Same", "same", "Édit", "Zeta", "Alpha", ""];
    const artists = ["Alpha", "alpha", "Älpha", "Beta", "中文", ""];
    const albums = ["One", "one", "Two", "Ω", ""];
    const seedTracks = [
      makeTrack("seed-1", { title: "Same", artist: "Alpha", album: "One" }),
      makeTrack("seed-2", { title: "Same", artist: "Alpha", album: "One" }),
      makeTrack("seed-3", { title: "Zeta", artist: "Beta", album: "Two" }),
      makeTrack("seed-4", { title: "Middle", artist: "Älpha", album: "Two" }),
    ];
    const reference = new Map<TrackId, Track>();
    const sequence = new Map<TrackId, number>();
    let nextSequence = 0;
    for (const track of seedTracks) {
      reference.set(track.id, track);
      sequence.set(track.id, nextSequence);
      nextSequence += 1;
    }
    const sortedTracks = () =>
      [...reference.values()].sort(
        (a, b) => compareOrder(a, b) || (sequence.get(a.id) ?? 0) - (sequence.get(b.id) ?? 0),
      );
    const { store, internals, envId, session } = createHarness(sortedTracks());
    const secondaryEnvId = "remote-secondary" as EnvironmentId;
    const secondaryReference = new Map<TrackId, Track>([
      [
        tid("sec-1"),
        makeTrack("sec-1", { title: "Secondary Same", artist: "Alpha", album: "One" }),
      ],
      [
        tid("sec-2"),
        makeTrack("sec-2", { title: "Secondary Other", artist: "Beta", album: "Two" }),
      ],
    ]);
    const secondaryTracks = [...secondaryReference.values()].sort(compareOrder);
    let secondarySession: SessionLike | null = null;
    const localTracks: ReadonlyArray<Track> = [
      makeTrack("local_seed_1", { title: "Local One", artist: "Local" }),
      makeTrack("local_seed_2", { title: "Local Two", artist: "Local" }),
    ];
    let seed = 0x9e3779b9;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const pick = <T>(items: ReadonlyArray<T>): T => items[next() % items.length]!;
    let nextId = 0;
    let fastPathHits = 0;

    const mapSignature = (map: ReadonlyMap<string, unknown>): string =>
      [...map.entries()]
        .map(([key, value]) => `${key}=${String(value)}`)
        .sort()
        .join("|");
    const setSignature = (set: ReadonlySet<string>): string => [...set].sort().join("|");
    const trackedSnapshots: Array<{
      readonly searchIndex: ReadonlyMap<TrackId, string>;
      readonly trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>;
      readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
      readonly favoriteIds: ReadonlySet<TrackId>;
      readonly unavailableTrackIds: ReadonlySet<TrackId>;
      readonly searchIndexSig: string;
      readonly trackEnvironmentsSig: string;
      readonly favoriteAddedAtMsSig: string;
      readonly favoriteIdsSig: string;
      readonly unavailableTrackIdsSig: string;
    }> = [];
    const trackSnapshot = (snap: ReturnType<GracePlayerStore["getSnapshot"]>): void => {
      trackedSnapshots.push({
        searchIndex: snap.searchIndex,
        trackEnvironments: snap.trackEnvironments,
        favoriteAddedAtMs: snap.favoriteAddedAtMs,
        favoriteIds: snap.favoriteIds,
        unavailableTrackIds: snap.unavailableTrackIds,
        searchIndexSig: mapSignature(snap.searchIndex),
        trackEnvironmentsSig: mapSignature(snap.trackEnvironments),
        favoriteAddedAtMsSig: mapSignature(snap.favoriteAddedAtMs),
        favoriteIdsSig: setSignature(snap.favoriteIds),
        unavailableTrackIdsSig: setSignature(snap.unavailableTrackIds),
      });
    };
    const assertImmutable = (): void => {
      for (const entry of trackedSnapshots) {
        expect(mapSignature(entry.searchIndex)).toBe(entry.searchIndexSig);
        expect(mapSignature(entry.trackEnvironments)).toBe(entry.trackEnvironmentsSig);
        expect(mapSignature(entry.favoriteAddedAtMs)).toBe(entry.favoriteAddedAtMsSig);
        expect(setSignature(entry.favoriteIds)).toBe(entry.favoriteIdsSig);
        expect(setSignature(entry.unavailableTrackIds)).toBe(entry.unavailableTrackIdsSig);
      }
    };

    const runCatalogDelta = (): void => {
      const upserted: Array<Track> = [];
      const removedIds: Array<TrackId> = [];
      const operation = next() % 100;
      if (operation < 25 || reference.size < 4) {
        const id = `rand-${String(nextId)}`;
        nextId += 1;
        const track = makeTrack(id, {
          title: pick(titles),
          artist: pick(artists),
          album: pick(albums),
          discNumber: 1 + (next() % 2),
          trackNumber: next() % 8,
          updatedAtMs: next(),
        });
        reference.set(track.id, track);
        sequence.set(track.id, nextSequence);
        nextSequence += 1;
        upserted.push(track);
      } else if (operation < 42) {
        const id = pick([...reference.keys()]);
        reference.delete(id);
        sequence.delete(id);
        removedIds.push(id);
      } else if (operation < 66) {
        const id = pick([...reference.keys()]);
        const existing = reference.get(id)!;
        const updated: Track = {
          ...existing,
          title: pick(titles),
          artist: pick(artists),
          album: pick(albums),
          discNumber: 1 + (next() % 2),
          trackNumber: next() % 8,
          updatedAtMs: next(),
        };
        reference.set(id, updated);
        upserted.push(updated);
      } else if (operation < 86) {
        const id = pick([...reference.keys()]);
        const existing = reference.get(id)!;
        const updated: Track = {
          ...existing,
          hasLyrics: !existing.hasLyrics,
          sizeBytes: existing.sizeBytes + 1,
          updatedAtMs: next(),
        };
        reference.set(id, updated);
        upserted.push(updated);
      } else if (operation < 94) {
        const id = pick([...reference.keys()]);
        const existing = reference.get(id)!;
        reference.delete(id);
        sequence.delete(id);
        const updated: Track = { ...existing, updatedAtMs: next() };
        reference.set(id, updated);
        sequence.set(id, nextSequence);
        nextSequence += 1;
        removedIds.push(id);
        upserted.push(updated);
      } else {
        for (let index = 0; index < 3; index += 1) {
          const id = `batch-${String(nextId)}`;
          nextId += 1;
          const track = makeTrack(id, {
            title: pick(titles),
            artist: pick(artists),
            album: pick(albums),
            updatedAtMs: next(),
          });
          reference.set(track.id, track);
          sequence.set(track.id, nextSequence);
          nextSequence += 1;
          upserted.push(track);
        }
      }
      if (next() % 2 === 0) {
        const currentTracks = store.getSnapshot().tracks;
        const queue: Track[] = [];
        if (currentTracks.length > 0) {
          const count = 1 + (next() % Math.min(4, currentTracks.length));
          for (let index = 0; index < count; index += 1) queue.push(pick(currentTracks));
        }
        internals.state = {
          ...internals.state,
          queue,
          queueIndex: queue.length > 0 ? next() % queue.length : 0,
          currentTrack: queue[0] ?? null,
        };
        internals.unshuffledQueue = next() % 2 === 0 ? queue : null;
      }
      const prevTracks = session.tracks;
      const prevLocalLength = internals.localTracks.length;
      const cachedBefore = internals.cachedCatalogMergeState;
      const fastEligible =
        cachedBefore !== null &&
        session.status === "connected" &&
        internals.sessions.size === 1 &&
        prevLocalLength === 0 &&
        internals.localTracks.length === 0 &&
        cachedBefore.localTracks === internals.localTracks &&
        cachedBefore.primaryRemoteEnvId === envId &&
        cachedBefore.sessionSig.length === 1 &&
        cachedBefore.sessionSig[0]![0] === envId &&
        cachedBefore.sessionSig[0]![1] === "connected" &&
        cachedBefore.tracks.length === prevTracks.length &&
        cachedBefore.tracksById.size === cachedBefore.tracks.length &&
        cachedBefore.searchIndex.size === cachedBefore.tracks.length &&
        cachedBefore.trackOrigins.size === cachedBefore.tracks.length &&
        cachedBefore.trackEnvironments.size === cachedBefore.tracks.length &&
        cachedBefore.baseUnavailableTrackIds.size === 0 &&
        cachedBefore.localDuplicateMap.size === 0;
      session.tracks = sortedTracks();
      internals.recomputeMergedState({}, { environmentId: envId, upserted, removedIds });
      if (fastEligible) {
        fastPathHits += 1;
        expect(internals.cachedCatalogMergeState?.tracks).toBe(session.tracks);
      }
    };

    for (let step = 0; step < 80; step += 1) {
      // Warm up with guaranteed single-primary connected deltas so the fast path is exercised
      // before randomized fallback transitions interleave.
      const operation = step < 12 ? 0 : next() % 100;
      if (operation < 45) {
        runCatalogDelta();
      } else if (operation < 62) {
        const id = pick([...reference.keys()]);
        await store.toggleFavorite(id);
      } else if (operation < 75) {
        const ids = [...reference.keys()].filter(() => next() % 2 === 0);
        const timestamps: Record<string, number> = {};
        for (const id of ids) timestamps[id] = 1 + (next() % 10_000);
        internals.applySessionFavorites(session, ids, timestamps);
      } else if (operation < 85) {
        if (internals.localTracks.length === 0) {
          internals.localTracks = localTracks;
          internals.recomputeMergedState();
        }
        const localTrack = pick(internals.localTracks);
        await store.toggleFavorite(localTrack.id);
      } else {
        const variant = next() % 5;
        if (variant === 0) {
          session.status = pick(["connected", "connected", "offline", "error"]);
        } else if (variant === 1) {
          if (internals.sessions.has(secondaryEnvId)) {
            internals.sessions.delete(secondaryEnvId);
            secondarySession = null;
          } else {
            secondarySession = makeSession(secondaryEnvId, secondaryTracks, {
              isPrimary: false,
            });
            internals.sessions.set(secondaryEnvId, secondarySession);
          }
        } else if (variant === 2) {
          internals.localTracks = internals.localTracks.length === 0 ? localTracks : [];
        } else if (variant === 3 && secondarySession !== null) {
          secondarySession.status = pick(["connected", "offline", "error"]);
        } else {
          session.status = "connected";
          internals.sessions.delete(secondaryEnvId);
          secondarySession = null;
          internals.localTracks = [];
        }
        // Ensure the primary track array is a fresh catalog-style array on transitions.
        session.tracks = sortedTracks();
        internals.recomputeMergedState();
      }

      const incremental = comparableState(store, internals);
      trackSnapshot(store.getSnapshot());
      assertImmutable();
      internals.cachedCatalogMergeState = null;
      internals.cachedFavoritesState = null;
      internals.recomputeMergedState();
      const full = comparableState(store, internals);
      expect(incremental).toEqual(full);
      internals.recomputeMergedState();
      expect(comparableState(store, internals)).toEqual(full);
    }
    expect(fastPathHits).toBeGreaterThan(10);
    assertImmutable();
  });

  it("collapses and flattens persistent map overlays without mutating earlier snapshots", () => {
    const N = 120;
    const tracks: Array<Track> = Array.from({ length: N }, (_, index) =>
      makeTrack(`overlay-${String(index).padStart(3, "0")}`, {
        title: `Original ${String(index).padStart(3, "0")}`,
        artist: `Artist ${String(index % 7)}`,
        album: `Album ${String(index % 11)}`,
      }),
    );
    const { store, internals, envId, session } = createHarness(tracks);
    const initial = store.getSnapshot();
    const initialSearchIndex = initial.searchIndex;
    const initialEnvironments = initial.trackEnvironments;
    const tracked: Array<{
      readonly snap: ReturnType<GracePlayerStore["getSnapshot"]>;
      readonly searchSig: string;
      readonly envSig: string;
    }> = [];
    const sig = (map: ReadonlyMap<string, unknown>) =>
      [...map.entries()]
        .map(([key, value]) => `${key}=${String(value)}`)
        .sort()
        .join("|");
    const record = () => {
      const snap = store.getSnapshot();
      tracked.push({ snap, searchSig: sig(snap.searchIndex), envSig: sig(snap.trackEnvironments) });
    };

    // 80 distinct title edits force multiple collapses and the flatten threshold for both
    // searchIndex and tracksById while keeping every old snapshot intact.
    for (let step = 1; step <= 80; step += 1) {
      const index = (step * 13) % N;
      const updated: Track = {
        ...session.tracks.find((track) => track.id === tracks[index]!.id)!,
        title: `Edited ${String(step).padStart(3, "0")}`,
        updatedAtMs: step,
      };
      tracks[index] = updated;
      session.tracks = session.tracks.map((track) => (track.id === updated.id ? updated : track));
      internals.recomputeMergedState(
        {},
        { environmentId: envId, upserted: [updated], removedIds: [] },
      );
      expect(internals.cachedCatalogMergeState?.tracks).toBe(session.tracks);
      record();
    }

    // Alternate adds and removes to exercise origin/environment overlay collapse too.
    let nextAdd = 0;
    for (let step = 0; step < 40; step += 1) {
      if (step % 2 === 0) {
        const added = makeTrack(`overlay-add-${String(nextAdd)}`, {
          title: `Added ${String(nextAdd)}`,
        });
        nextAdd += 1;
        tracks.push(added);
        session.tracks = [...session.tracks, added];
        internals.recomputeMergedState(
          {},
          { environmentId: envId, upserted: [added], removedIds: [] },
        );
      } else {
        const removed = tracks.pop()!;
        session.tracks = session.tracks.filter((track) => track.id !== removed.id);
        internals.recomputeMergedState(
          {},
          { environmentId: envId, upserted: [], removedIds: [removed.id] },
        );
      }
      expect(internals.cachedCatalogMergeState?.tracks).toBe(session.tracks);
      record();
    }

    for (const entry of tracked) {
      expect(sig(entry.snap.searchIndex)).toBe(entry.searchSig);
      expect(sig(entry.snap.trackEnvironments)).toBe(entry.envSig);
    }
    const latest = store.getSnapshot();
    expect(latest.searchIndex.size).toBe(N);
    expect(initialSearchIndex.get(tid("overlay-000"))).toBe("original 000 album 0 artist 0");
    expect(initialEnvironments.has(tid("overlay-add-0"))).toBe(false);
    expect(latest.searchIndex.get(tid("overlay-add-0"))).toBeUndefined();
    expect(latest.trackEnvironments.has(tid("overlay-add-0"))).toBe(false);

    const incremental = comparableState(store, internals);
    internals.cachedCatalogMergeState = null;
    internals.recomputeMergedState();
    expect(comparableState(store, internals)).toEqual(incremental);
  });
});

import type { EnvironmentId } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import type { Props } from "../components/Library.tsx";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  FAVORITE_JOURNAL_CHECKPOINT_ENTRIES,
  FAVORITE_JOURNAL_COMPACT_DELAY_MS,
  FAVORITE_JOURNAL_STORAGE_KEY,
  FAVORITE_SNAPSHOT_STORAGE_KEY,
  favoriteJournalStorageKey,
} from "./FavoritePersistence.ts";
import { SingleSessionFavoriteSet } from "./FavoriteSet.ts";
import { GracePlayerStore, type GracePlayerState } from "./GracePlayerStore.ts";

const tid = (id: string) => id as TrackId;
const NOW = 1_800_000_000_000;

interface StorageWrite {
  readonly key: string;
  readonly value: string;
}

interface StorageController {
  readonly map: Map<string, string>;
  readonly writes: Array<StorageWrite>;
  readonly attempts: Array<StorageWrite>;
  readonly storage: {
    readonly length: number;
    key(index: number): string | null;
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
  };
  setFailure(failure: ((key: string, value: string) => boolean) | null): void;
}

const createStorageController = (): StorageController => {
  const map = new Map<string, string>();
  const writes: Array<StorageWrite> = [];
  const attempts: Array<StorageWrite> = [];
  let failure: ((key: string, value: string) => boolean) | null = null;
  const storage = {
    get length() {
      return map.size;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      attempts.push({ key, value });
      if (failure !== null && failure(key, value)) {
        throw new Error("QuotaExceededError");
      }
      writes.push({ key, value });
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
  return {
    map,
    writes,
    attempts,
    storage,
    setFailure(next) {
      failure = next;
    },
  };
};

const installGlobals = (controller: StorageController, onLine: boolean): void => {
  vi.stubGlobal("localStorage", controller.storage);
  vi.stubGlobal("document", { hidden: true, addEventListener: () => {} });
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
  vi.stubGlobal("navigator", { onLine });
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

const clearWrites = (controller: StorageController): void => {
  controller.writes.length = 0;
  controller.attempts.length = 0;
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

interface TestSession extends Record<string, unknown> {
  id: EnvironmentId;
  name: string;
  isCookieSession: boolean;
  isPrimary: boolean;
  serverUrl: string;
  status: string;
  wsStatus: string;
  tracks: ReadonlyArray<Track>;
  favoriteIds: Set<TrackId>;
  favoriteAddedAtMs: Map<TrackId, number>;
  pendingFavorites: Map<TrackId, { readonly favorited: boolean; readonly updatedAtMs: number }>;
  memories: [];
  memoriesLoaded: boolean;
  historyEntries: ReadonlyArray<{
    readonly trackId: TrackId;
    readonly lastPlayedAtMs: number;
    readonly lastPositionMs: number;
    readonly playCount: number;
  }>;
  historyPositions: Map<TrackId, number>;
  userSyncCursor: number;
  error: string | null;
  capabilitiesProbed: boolean;
  stats: null;
  playlists: [];
  catalogs?: unknown;
}

const makeSession = (
  envId: EnvironmentId,
  options: {
    readonly isPrimary?: boolean;
    readonly favoriteIds?: ReadonlyArray<TrackId>;
    readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
    readonly pendingFavorites?: ReadonlyMap<
      TrackId,
      { readonly favorited: boolean; readonly updatedAtMs: number }
    >;
  } = {},
): TestSession => ({
  id: envId,
  name: "Remote",
  isCookieSession: false,
  isPrimary: options.isPrimary ?? true,
  serverUrl: "",
  status: "connected",
  wsStatus: "live",
  tracks: [],
  favoriteIds: new Set(options.favoriteIds ?? []),
  favoriteAddedAtMs: new Map(options.favoriteAddedAtMs ?? []),
  pendingFavorites: new Map(options.pendingFavorites ?? []),
  memories: [],
  memoriesLoaded: true,
  historyEntries: [],
  historyPositions: new Map(),
  userSyncCursor: 3,
  error: null,
  capabilitiesProbed: true,
  stats: null,
  playlists: [],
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
  catalog: { rebindEnvId: vi.fn(), resetCursor: vi.fn() },
  sync: { dispose: vi.fn() },
  api: {},
});

interface StoreInternals {
  sessions: Map<EnvironmentId, TestSession>;
  state: GracePlayerState & Record<string, unknown>;
  localTracks: ReadonlyArray<Track>;
  localFavoriteIds: Set<TrackId>;
  localFavoriteAddedAtMs: Map<TrackId, number>;
  localFavoriteOrder: ReadonlySet<TrackId>;
  cachedFavoritesState: unknown;
  recomputeMergedState: () => void;
  recomputeFavoritesOnly: () => void;
  markFavoritesChanged: () => void;
  applySessionFavoriteDelta: (
    session: TestSession,
    trackId: TrackId,
    favorite: boolean,
    updatedAtMs: number,
  ) => void;
  deleteSessionPendingFavorite: (session: TestSession, rawId: TrackId) => boolean;
  applySessionFavorites: (
    session: TestSession,
    trackIds: ReadonlyArray<TrackId>,
    favoritedAtMs?: Readonly<Record<string, number>>,
  ) => void;
  persistSessionSyncState: (session: TestSession) => void;
  getSessionOverlayFavorites: (session: TestSession) => Set<TrackId>;
  flushFavoritePersistence: () => void;
}

const internalsOf = (store: GracePlayerStore): StoreInternals => store as unknown as StoreInternals;

const createHarness = (
  sessions: ReadonlyArray<TestSession>,
  options: { readonly localFavoriteIds?: ReadonlyArray<TrackId> } = {},
): {
  readonly store: GracePlayerStore;
  readonly internals: StoreInternals;
} => {
  const store = new GracePlayerStore();
  const internals = internalsOf(store);
  internals.sessions.clear();
  for (const session of sessions) internals.sessions.set(session.id, session);
  internals.localTracks = [];
  internals.localFavoriteIds = new Set(options.localFavoriteIds ?? []);
  internals.localFavoriteOrder = new Set(options.localFavoriteIds ?? []);
  internals.localFavoriteAddedAtMs = new Map(
    (options.localFavoriteIds ?? []).map((id, index) => [id, 1_000 + index]),
  );
  internals.state = { ...internals.state, offlinePolicy: "custom" };
  internals.markFavoritesChanged();
  internals.recomputeMergedState();
  return { store, internals };
};

const makeTrack = (id: string, overrides: Partial<Track> = {}): Track => ({
  id: tid(id),
  album: "Album",
  title: `Title ${id}`,
  artist: "Artist",
  durationMs: 2_000,
  codec: "flac",
  hasLyrics: false,
  sizeBytes: 4,
  updatedAtMs: 0,
  ...overrides,
});

describe("GracePlayerStore favorite persistence", () => {
  it("replays journal entries across reload and compacts via snapshot without rewriting syncState favorites", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    installGlobals(controller, false);
    const store = new GracePlayerStore();
    await store.toggleFavorite(tid("trk_journal_a"));
    await store.toggleFavorite(tid("trk_journal_b"));

    const syncWrites = controller.writes.filter((entry) => entry.key === "grace.syncState.v1");
    expect(syncWrites).toHaveLength(0);
    expect([...store.getSnapshot().favoriteIds]).toEqual([
      tid("trk_journal_a"),
      tid("trk_journal_b"),
    ]);
    expect(store.getSnapshot().favoriteAddedAtMs.get(tid("trk_journal_a"))).toBe(NOW);
    expect(store.getSnapshot().favoriteAddedAtMs.get(tid("trk_journal_b"))).toBe(NOW);
    const journalEntryWrites = controller.writes.filter((entry) =>
      entry.key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}.`),
    );
    expect(journalEntryWrites).toHaveLength(2);
    for (const write of journalEntryWrites) expect(write.value.length).toBeLessThanOrEqual(96);

    const reloaded = new GracePlayerStore();
    expect([...reloaded.getSnapshot().favoriteIds]).toEqual([
      tid("trk_journal_a"),
      tid("trk_journal_b"),
    ]);
    expect(reloaded.getSnapshot().favoriteAddedAtMs.get(tid("trk_journal_a"))).toBe(NOW);
    expect(reloaded.getSnapshot().favoriteAddedAtMs.get(tid("trk_journal_b"))).toBe(NOW);

    vi.advanceTimersByTime(FAVORITE_JOURNAL_COMPACT_DELAY_MS);
    expect(controller.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(true);
    expect(controller.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    expect(controller.map.has(`${FAVORITE_JOURNAL_STORAGE_KEY}.1`)).toBe(false);

    const compactedReload = new GracePlayerStore();
    expect([...compactedReload.getSnapshot().favoriteIds]).toEqual([
      tid("trk_journal_a"),
      tid("trk_journal_b"),
    ]);
    expect(compactedReload.getSnapshot().favoriteAddedAtMs.get(tid("trk_journal_b"))).toBe(NOW);

    const finalSync = new GracePlayerStore();
    await finalSync.toggleFavorite(tid("trk_journal_c"));
    const syncAfterToggle = controller.writes.filter((entry) => entry.key === "grace.syncState.v1");
    expect(syncAfterToggle).toHaveLength(0);
  });

  it("migrates legacy syncState favorites and timestamps into a snapshot and strips legacy syncState on rewrite", () => {
    const controller = createStorageController();
    installGlobals(controller, false);
    controller.map.set(
      "grace.syncState.v1",
      JSON.stringify({
        cursor: 7,
        favoriteIds: [tid("legacy_a"), tid("legacy_b")],
        recentHistory: [{ trackId: tid("legacy_a"), lastPositionMs: 500 }],
      }),
    );
    controller.map.set("grace.favoriteTimestamps.v1", JSON.stringify({ [tid("legacy_a")]: 111 }));

    const store = new GracePlayerStore();
    expect([...store.getSnapshot().favoriteIds]).toEqual([tid("legacy_a"), tid("legacy_b")]);
    expect(store.getSnapshot().favoriteAddedAtMs.get(tid("legacy_a"))).toBe(111);
    expect(controller.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(true);
    const rewrittenSync = JSON.parse(controller.map.get("grace.syncState.v1") ?? "{}") as Record<
      string,
      unknown
    >;
    expect(rewrittenSync.cursor).toBe(7);
    expect(rewrittenSync).not.toHaveProperty("favoriteIds");
    expect(controller.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);

    const reloaded = new GracePlayerStore();
    expect([...reloaded.getSnapshot().favoriteIds]).toEqual([tid("legacy_a"), tid("legacy_b")]);
    expect(reloaded.getSnapshot().favoriteAddedAtMs.get(tid("legacy_a"))).toBe(111);
  });

  it("keeps pending overlay order, timestamps, and duplicate toggles exact and replays server deltas", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    installGlobals(controller, false);
    const store = new GracePlayerStore();
    const a = tid("trk_order_a");
    const b = tid("trk_order_b");

    await store.toggleFavorite(a);
    vi.setSystemTime(NOW + 1_000);
    await store.toggleFavorite(b);
    expect([...store.getSnapshot().favoriteIds]).toEqual([b, a]);
    expect(store.getSnapshot().favoriteAddedAtMs.get(b)).toBe(NOW + 1_000);

    vi.setSystemTime(NOW + 2_000);
    await store.toggleFavorite(a);
    expect([...store.getSnapshot().favoriteIds]).toEqual([b]);
    expect(store.getSnapshot().favoriteAddedAtMs.has(a)).toBe(false);

    vi.setSystemTime(NOW + 3_000);
    await store.toggleFavorite(a);
    expect([...store.getSnapshot().favoriteIds]).toEqual([a, b]);
    expect(store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(NOW + 3_000);

    const reloaded = new GracePlayerStore();
    expect([...reloaded.getSnapshot().favoriteIds]).toEqual([a, b]);
    expect(reloaded.getSnapshot().favoriteAddedAtMs.get(a)).toBe(NOW + 3_000);
    expect(reloaded.getSnapshot().favoriteAddedAtMs.get(b)).toBe(NOW + 1_000);

    installGlobals(controller, true);
    const deltaStore = createHarness([makeSession("env_delta" as EnvironmentId)]).internals;
    const session = deltaStore.sessions.values().next().value!;
    const deltaTrack = tid("trk_delta_dup");
    const snapshotBefore = deltaStore.state.favoriteIds;
    deltaStore.applySessionFavoriteDelta(session, deltaTrack, true, 100);
    expect([...deltaStore.state.favoriteIds]).toEqual([deltaTrack]);
    expect(deltaStore.state.favoriteIds).not.toBe(snapshotBefore);
    expect(deltaStore.state.favoriteAddedAtMs.get(deltaTrack)).toBe(100);
    const afterFirst = deltaStore.state.favoriteIds;
    deltaStore.applySessionFavoriteDelta(session, deltaTrack, true, 200);
    expect([...deltaStore.state.favoriteIds]).toEqual([deltaTrack]);
    expect(deltaStore.state.favoriteIds).not.toBe(afterFirst);
    expect(deltaStore.state.favoriteAddedAtMs.get(deltaTrack)).toBe(200);
    deltaStore.applySessionFavoriteDelta(session, deltaTrack, false, 300);
    expect(deltaStore.state.favoriteIds.has(deltaTrack)).toBe(false);
    expect(deltaStore.state.favoriteAddedAtMs.has(deltaTrack)).toBe(false);
    deltaStore.applySessionFavoriteDelta(session, deltaTrack, true, 0);
    expect(deltaStore.state.favoriteIds.has(deltaTrack)).toBe(true);
    expect(deltaStore.state.favoriteAddedAtMs.has(deltaTrack)).toBe(false);
  });

  it("replays offline pending favorites and applies compact delta responses", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    installGlobals(controller, false);
    const favTrack = tid("trk_offline_delta");
    const serverUpdatedAtMs = NOW + 50_000;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === `/api/tracks/${encodeURIComponent(favTrack)}/favorite?delta=1`) {
        return Response.json({
          trackId: favTrack,
          favorite: init?.method === "PUT",
          updatedAtMs: serverUpdatedAtMs,
        });
      }
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    const store = new GracePlayerStore();
    await store.toggleFavorite(favTrack);
    expect(store.getSnapshot().favoriteIds.has(favTrack)).toBe(true);
    expect(controller.map.has("grace.pendingFavorites.v1")).toBe(true);

    vi.stubGlobal("navigator", { onLine: true });
    const replayed = await store.replayPendingFavorites();
    expect(replayed).toBe(true);
    expect(store.getSnapshot().favoriteIds.has(favTrack)).toBe(true);
    expect(store.getSnapshot().favoriteAddedAtMs.get(favTrack)).toBe(serverUpdatedAtMs);
    expect(controller.map.has("grace.pendingFavorites.v1")).toBe(false);
  });

  it("preserves multi-session scoped ids, pending overlays, and local favorites exactly", () => {
    const controller = createStorageController();
    installGlobals(controller, false);
    const p = tid("trk_pending");
    const a = tid("trk_primary");
    const b = tid("trk_secondary");
    const q = tid("trk_hidden");
    const local = tid("local_fav_1");
    const primary = makeSession("env_primary" as EnvironmentId, {
      isPrimary: true,
      favoriteIds: [a, q],
      favoriteAddedAtMs: new Map([[a, 10]]),
      pendingFavorites: new Map([
        [p, { favorited: true, updatedAtMs: 40 }],
        [q, { favorited: false, updatedAtMs: 30 }],
      ]),
    });
    const secondary = makeSession("env_secondary" as EnvironmentId, {
      isPrimary: false,
      favoriteIds: [b, q],
      favoriteAddedAtMs: new Map([
        [b, 5],
        [q, 15],
      ]),
    });
    const { store, internals } = createHarness([primary, secondary], {
      localFavoriteIds: [local],
    });
    const scoped = (raw: TrackId) => tid(`env_secondary:${raw}`);
    expect([...store.getSnapshot().favoriteIds]).toEqual([local, p, a, scoped(b), scoped(q)]);
    expect(store.getSnapshot().favoriteAddedAtMs.get(local)).toBe(1_000);
    expect(store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(10);
    expect(store.getSnapshot().favoriteAddedAtMs.get(scoped(q))).toBe(15);
    expect(store.getSnapshot().favoriteAddedAtMs.has(q)).toBe(false);

    const overlaySpy = vi.spyOn(internals, "getSessionOverlayFavorites");
    internals.applySessionFavoriteDelta(secondary, tid("trk_new"), true, 99);
    expect(overlaySpy).not.toHaveBeenCalled();
    expect(store.getSnapshot().favoriteIds.has(scoped(tid("trk_new")))).toBe(true);
    expect(store.getSnapshot().favoriteAddedAtMs.get(scoped(tid("trk_new")))).toBe(99);
    expect([...store.getSnapshot().favoriteIds]).toEqual([
      local,
      p,
      a,
      scoped(b),
      scoped(q),
      scoped(tid("trk_new")),
    ]);
  });

  it("matches full recomputation after incremental multi-session, pending, and local updates", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    installGlobals(controller, false);
    const a = tid("trk_parity_a");
    const b = tid("trk_parity_b");
    const p = tid("trk_parity_pending");
    const local = tid("local_parity_1");
    const primary = makeSession("env_primary" as EnvironmentId, {
      isPrimary: true,
      favoriteIds: [a],
      favoriteAddedAtMs: new Map([[a, 10]]),
      pendingFavorites: new Map([[p, { favorited: true, updatedAtMs: 20 }]]),
    });
    const secondary = makeSession("env_secondary" as EnvironmentId, {
      isPrimary: false,
      favoriteIds: [b],
      favoriteAddedAtMs: new Map([[b, 5]]),
    });
    const { store, internals } = createHarness([primary, secondary], {
      localFavoriteIds: [local],
    });
    const assertParity = (): void => {
      const snapshot = store.getSnapshot();
      const incrementalIds = [...snapshot.favoriteIds];
      const incrementalTimestamps = [...snapshot.favoriteAddedAtMs.entries()].sort(
        ([left], [right]) => String(left).localeCompare(String(right)),
      );
      internals.cachedFavoritesState = null;
      internals.recomputeMergedState();
      const full = store.getSnapshot();
      expect([...full.favoriteIds]).toEqual(incrementalIds);
      expect(
        [...full.favoriteAddedAtMs.entries()].sort(([left], [right]) =>
          String(left).localeCompare(String(right)),
        ),
      ).toEqual(incrementalTimestamps);
    };

    assertParity();
    internals.applySessionFavoriteDelta(primary, tid("trk_parity_new_primary"), true, 30);
    assertParity();
    internals.applySessionFavoriteDelta(secondary, tid("trk_parity_new_secondary"), true, 40);
    assertParity();
    internals.deleteSessionPendingFavorite(primary, p);
    internals.recomputeFavoritesOnly();
    assertParity();
    await store.toggleFavorite(local);
    assertParity();
    await store.toggleFavorite(local);
    assertParity();
    internals.applySessionFavoriteDelta(secondary, tid("trk_parity_new_secondary"), false, 60);
    assertParity();
    const onDemand = tid("od_parity");
    internals.applySessionFavoriteDelta(secondary, onDemand, true, 70);
    assertParity();
    internals.applySessionFavoriteDelta(primary, onDemand, true, 80);
    assertParity();
    internals.applySessionFavoriteDelta(secondary, onDemand, false, 90);
    assertParity();
  });

  it("handles corrupt journal tails without losing valid earlier entries and repairs on load", () => {
    const controller = createStorageController();
    installGlobals(controller, false);
    const { store, internals } = createHarness([makeSession("env_corrupt" as EnvironmentId)]);
    const session = internals.sessions.values().next().value!;
    const a = tid("trk_corrupt_a");
    const b = tid("trk_corrupt_b");
    const c = tid("trk_corrupt_c");
    internals.applySessionFavoriteDelta(session, a, true, 10);
    internals.applySessionFavoriteDelta(session, b, true, 20);
    internals.applySessionFavoriteDelta(session, c, true, 30);
    expect(store.getSnapshot().favoriteIds.has(c)).toBe(true);
    const lastEntryKey = `${favoriteJournalStorageKey(session.id, session.isPrimary)}.3`;
    const corruptValue = controller.map.get(lastEntryKey)!;
    controller.map.set(lastEntryKey, corruptValue.slice(0, corruptValue.length - 3));

    const reloaded = new GracePlayerStore();
    expect([...reloaded.getSnapshot().favoriteIds]).toEqual([a, b]);
    expect(reloaded.getSnapshot().favoriteAddedAtMs.get(a)).toBe(10);
    expect(reloaded.getSnapshot().favoriteAddedAtMs.get(b)).toBe(20);
    expect(controller.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(true);
    expect(controller.map.has(favoriteJournalStorageKey(session.id, session.isPrimary))).toBe(
      false,
    );
  });

  it("recovers journal entries with corrupt metadata and journals replacement snapshots when compaction fails", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    installGlobals(controller, false);
    const { internals } = createHarness([makeSession("env_recover" as EnvironmentId)]);
    const session = internals.sessions.values().next().value!;
    const a = tid("trk_recover_a");
    const b = tid("trk_recover_b");
    internals.applySessionFavoriteDelta(session, a, true, 10);
    internals.applySessionFavoriteDelta(session, b, true, 20);
    controller.map.set(FAVORITE_JOURNAL_STORAGE_KEY, "corrupt-meta");
    const recovered = new GracePlayerStore();
    expect([...recovered.getSnapshot().favoriteIds]).toEqual([a, b]);
    expect(recovered.getSnapshot().favoriteAddedAtMs.get(a)).toBe(10);
    expect(recovered.getSnapshot().favoriteAddedAtMs.get(b)).toBe(20);

    const replacementController = createStorageController();
    installGlobals(replacementController, false);
    const replacementHarness = createHarness([makeSession("env_replace" as EnvironmentId)]);
    const replacementSession = replacementHarness.internals.sessions.values().next().value!;
    const c = tid("trk_replace_c");
    const d = tid("trk_replace_d");
    replacementController.setFailure((key) => key === FAVORITE_SNAPSHOT_STORAGE_KEY);
    replacementHarness.internals.applySessionFavorites(replacementSession, [c, d], {
      [c]: 30,
      [d]: 40,
    });
    expect([...replacementHarness.store.getSnapshot().favoriteIds]).toEqual([c, d]);
    replacementController.setFailure(null);
    const replacementReload = new GracePlayerStore();
    expect([...replacementReload.getSnapshot().favoriteIds]).toEqual([c, d]);
    expect(replacementReload.getSnapshot().favoriteAddedAtMs.get(c)).toBe(30);
    expect(replacementReload.getSnapshot().favoriteAddedAtMs.get(d)).toBe(40);
  });

  it("does not overwrite a valid snapshot when a checkpointed journal baseline is corrupt", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    installGlobals(controller, false);
    const base = tid("trk_baseline");
    const added = tid("trk_after_baseline");
    const snapshotValue = JSON.stringify({
      v: 1,
      journalEpoch: 0,
      favoriteIds: [base],
      favoriteAddedAtMs: { [base]: 11 },
    });
    const journalKey = favoriteJournalStorageKey("__grace_cookie__" as EnvironmentId, true);
    controller.map.set(FAVORITE_SNAPSHOT_STORAGE_KEY, snapshotValue);
    controller.map.set(journalKey, "0:5:6");
    controller.map.set(`${journalKey}.5`, "not-json");
    controller.map.set(`${journalKey}.6`, JSON.stringify([added, 1, 22]));

    const store = new GracePlayerStore();
    expect(store.getSnapshot().favoriteIds.has(base)).toBe(true);
    expect(store.getSnapshot().favoriteIds.has(added)).toBe(true);
    expect(controller.map.get(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(snapshotValue);
    expect(controller.map.get(journalKey)).toBe("0:5:6");
    expect(controller.map.has(`${journalKey}.5`)).toBe(true);
  });

  it("falls back safely on journal quota failure and keeps journal durable when compaction fails", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    installGlobals(controller, false);
    const store = new GracePlayerStore();
    const a = tid("trk_quota_a");
    const b = tid("trk_quota_b");

    const journalKey = favoriteJournalStorageKey("unused" as EnvironmentId, true);
    controller.setFailure(
      (key) => key === journalKey || key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}.`),
    );
    void store.toggleFavorite(a);
    expect(store.getSnapshot().favoriteIds.has(a)).toBe(true);
    expect(controller.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(true);
    controller.setFailure(null);

    controller.setFailure(
      (key) =>
        key === FAVORITE_SNAPSHOT_STORAGE_KEY || key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}.`),
    );
    void store.toggleFavorite(b);
    expect(store.getSnapshot().favoriteIds.has(b)).toBe(true);
    controller.setFailure(null);
    vi.advanceTimersByTime(FAVORITE_JOURNAL_COMPACT_DELAY_MS);
    const reloaded = new GracePlayerStore();
    expect(reloaded.getSnapshot().favoriteIds.has(a)).toBe(true);
    expect(reloaded.getSnapshot().favoriteIds.has(b)).toBe(true);

    controller.setFailure((key) => key === FAVORITE_SNAPSHOT_STORAGE_KEY);
    const c = tid("trk_compaction_c");
    void store.toggleFavorite(c);
    vi.advanceTimersByTime(FAVORITE_JOURNAL_COMPACT_DELAY_MS);
    const journalMeta = controller.map.get(
      favoriteJournalStorageKey("__grace_cookie__" as EnvironmentId, true),
    );
    expect(journalMeta).toBeDefined();
    controller.setFailure(null);
    const afterCompactionFailure = new GracePlayerStore();
    expect(afterCompactionFailure.getSnapshot().favoriteIds.has(c)).toBe(true);
  });

  it("bounds journal replay with checkpoints and retains entries past 4,096 through snapshot failure and quota recovery", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    installGlobals(controller, false);
    const { internals } = createHarness([makeSession("env_journal" as EnvironmentId)]);
    const session = internals.sessions.values().next().value!;
    const total = 4_900;
    const idAt = (index: number) => tid(`trk_ck_${String(index).padStart(5, "0")}`);
    controller.setFailure((key) => key === FAVORITE_SNAPSHOT_STORAGE_KEY);
    for (let index = 0; index < total; index += 1) {
      if (index === 3_500) controller.setFailure(() => true);
      if (index === 3_503) {
        controller.setFailure((key) => key === FAVORITE_SNAPSHOT_STORAGE_KEY);
      }
      internals.applySessionFavoriteDelta(session, idAt(index), true, index + 1);
    }
    const journalEntryKeys = [...controller.map.keys()].filter((key) =>
      key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}.`),
    );
    expect(journalEntryKeys.length).toBeLessThanOrEqual(FAVORITE_JOURNAL_CHECKPOINT_ENTRIES + 32);
    expect(controller.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(false);

    controller.setFailure(null);
    const reloaded = new GracePlayerStore();
    expect(reloaded.getSnapshot().favoriteIds.size).toBe(total);
    expect(reloaded.getSnapshot().favoriteIds.has(idAt(0))).toBe(true);
    expect(reloaded.getSnapshot().favoriteIds.has(idAt(total - 1))).toBe(true);
    expect(reloaded.getSnapshot().favoriteAddedAtMs.get(idAt(0))).toBe(1);
    expect(reloaded.getSnapshot().favoriteAddedAtMs.get(idAt(total - 1))).toBe(total);

    vi.advanceTimersByTime(FAVORITE_JOURNAL_COMPACT_DELAY_MS);
    expect(controller.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(true);
    const compacted = new GracePlayerStore();
    expect(compacted.getSnapshot().favoriteIds.size).toBe(total);
    expect(compacted.getSnapshot().favoriteIds.has(idAt(0))).toBe(true);
    expect(compacted.getSnapshot().favoriteIds.has(idAt(total - 1))).toBe(true);
    expect(compacted.getSnapshot().favoriteAddedAtMs.get(idAt(total - 1))).toBe(total);
  });

  it("does not rewrite favorites on cursor or history updates", () => {
    const controller = createStorageController();
    installGlobals(controller, false);
    const manyIds: Array<TrackId> = [];
    const timestamps = new Map<TrackId, number>();
    for (let i = 0; i < 100_000; i += 1) {
      const id = tid(`trk_sync_${String(i).padStart(8, "0")}`);
      manyIds.push(id);
      timestamps.set(id, 1_700_000_000_000 + i);
    }
    const session = makeSession("env_sync" as EnvironmentId, {
      favoriteIds: manyIds,
      favoriteAddedAtMs: timestamps,
    });
    const { internals } = createHarness([session]);
    session.historyEntries = [
      {
        trackId: manyIds[0]!,
        lastPlayedAtMs: 10,
        lastPositionMs: 1234,
        playCount: 1,
      },
    ];
    session.historyPositions.set(manyIds[0]!, 1234);
    clearWrites(controller);
    const overlaySpy = vi.spyOn(internals, "getSessionOverlayFavorites");
    internals.persistSessionSyncState(session);
    expect(overlaySpy).not.toHaveBeenCalled();
    expect(controller.writes).toHaveLength(1);
    const write = controller.writes[0]!;
    expect(write.key).toBe("grace.syncState.v1");
    expect(write.value.length).toBeLessThan(512);
    const parsed = JSON.parse(write.value) as Record<string, unknown>;
    expect(parsed.cursor).toBe(3);
    expect(parsed).not.toHaveProperty("favoriteIds");
    expect(Array.isArray(parsed.recentHistory)).toBe(true);
  });

  it("invalidates Library favorite rows with a new favoriteIds identity and preserves favorite sort order", () => {
    const controller = createStorageController();
    installGlobals(controller, false);
    const t1 = makeTrack("lib_fav_1", { title: "Alpha", artist: "Zed" });
    const t2 = makeTrack("lib_fav_2", { title: "Beta", artist: "Amy" });
    const tracks: ReadonlyArray<Track> = [t1, t2];
    const makeProps = (
      favoriteIds: GracePlayerState["favoriteIds"],
      sort: Props["sort"] = "Newest",
    ): Props => ({
      state: {
        tracks,
        favoriteIds,
        pinned: new Set<TrackId>(),
        pinning: new Set<TrackId>(),
        recentTrackIds: [],
        searchIndex: new Map<TrackId, string>(),
        environmentFilter: "all",
        trackEnvironments: new Map<TrackId, EnvironmentId>(),
      } as unknown as GracePlayerState,
      tab: "Favorites",
      sort,
      group: null,
      search: false,
      query: "",
      mobile: false,
      hidden: false,
      selection: [],
      positions: new Map<string, number>(),
      input: { current: null },
      settingsButton: { current: null },
      back: () => {},
      onSearch: () => {},
      onFilter: () => {},
      onQuery: () => {},
      onAlbum: () => {},
      toggle: () => {},
      onSettings: () => {},
      onConnectServer: () => {},
      onOfflinePolicy: () => {},
      onSort: () => {},
      onSong: () => {},
      onMemory: () => {},
    });
    const view1 = new SingleSessionFavoriteSet({
      localOrder: new Set<TrackId>(),
      sessionOrder: new Set<TrackId>([t1.id]),
      pendingAdded: [],
      pendingRemoved: new Set<TrackId>(),
      virtualIds: [],
    });
    const view2 = new SingleSessionFavoriteSet({
      localOrder: new Set<TrackId>(),
      sessionOrder: new Set<TrackId>([t2.id, t1.id]),
      pendingAdded: [],
      pendingRemoved: new Set<TrackId>(),
      virtualIds: [],
    });
    return import("../components/Library.tsx").then(({ libraryRows }) => {
      const first = libraryRows(makeProps(view1), false);
      expect(first.map((row) => row.id)).toEqual([t1.id]);
      const second = libraryRows(makeProps(view2, "Newest"), false);
      expect(second.map((row) => row.id)).toEqual([t2.id, t1.id]);
      expect(view1).not.toBe(view2);
      expect(libraryRows(makeProps(view2, "Newest"), false)).toBe(second);
      expect(libraryRows(makeProps(view2, "Oldest"), false).map((row) => row.id)).toEqual([
        t1.id,
        t2.id,
      ]);
      expect(libraryRows(makeProps(view2, "Title"), false).map((row) => row.id)).toEqual([
        t1.id,
        t2.id,
      ]);
      expect(libraryRows(makeProps(view2, "Artist"), false).map((row) => row.id)).toEqual([
        t2.id,
        t1.id,
      ]);
    });
  });

  it("keeps the 100k favorite delta O(1) with no full snapshot or timestamp rewrite", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    installGlobals(controller, false);
    const favoriteIds = new Set<TrackId>();
    const timestamps = new Map<TrackId, number>();
    for (let i = 0; i < 100_000; i += 1) {
      const id = tid(`trk_big_${String(i).padStart(8, "0")}`);
      favoriteIds.add(id);
      timestamps.set(id, 1_700_000_000_000 + i);
    }
    const session = makeSession("env_big" as EnvironmentId, {
      favoriteIds: [...favoriteIds],
      favoriteAddedAtMs: timestamps,
    });
    const { internals } = createHarness([session]);
    clearWrites(controller);
    const overlaySpy = vi.spyOn(internals, "getSessionOverlayFavorites");
    const deltaTrack = tid("trk_big_new");
    internals.applySessionFavoriteDelta(session, deltaTrack, true, NOW);
    expect(overlaySpy).not.toHaveBeenCalled();
    expect(internals.state.favoriteIds.has(deltaTrack)).toBe(true);
    expect(internals.state.favoriteAddedAtMs.get(deltaTrack)).toBe(NOW);
    expect(overlaySpy).not.toHaveBeenCalled();
    const writtenBytes = controller.writes.reduce((sum, entry) => sum + entry.value.length, 0);
    expect(writtenBytes).toBeLessThan(256);
    expect(
      controller.writes.some(
        (entry) =>
          entry.key === FAVORITE_SNAPSHOT_STORAGE_KEY ||
          entry.key === "grace.syncState.v1" ||
          entry.key === "grace.favoriteTimestamps.v1",
      ),
    ).toBe(false);
    expect(
      controller.writes.filter((entry) => entry.key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}.`)),
    ).toHaveLength(1);

    clearWrites(controller);
    internals.persistSessionSyncState(session);
    expect(controller.writes).toHaveLength(1);
    expect(controller.writes[0]!.key).toBe("grace.syncState.v1");
    expect(controller.writes[0]!.value.length).toBeLessThan(512);
  });

  it("keeps 100k multi-session and local favorite changes incremental without full scans or writes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    installGlobals(controller, false);
    const primaryIds: Array<TrackId> = [];
    const secondaryIds: Array<TrackId> = [];
    const primaryTimestamps = new Map<TrackId, number>();
    const secondaryTimestamps = new Map<TrackId, number>();
    for (let index = 0; index < 50_000; index += 1) {
      const primaryId = tid(`trk_p_${String(index).padStart(6, "0")}`);
      const secondaryId = tid(`trk_s_${String(index).padStart(6, "0")}`);
      primaryIds.push(primaryId);
      secondaryIds.push(secondaryId);
      primaryTimestamps.set(primaryId, 1_700_000_000_000 + index);
      secondaryTimestamps.set(secondaryId, 1_700_100_000_000 + index);
    }
    const primary = makeSession("env_primary_big" as EnvironmentId, {
      isPrimary: true,
      favoriteIds: primaryIds,
      favoriteAddedAtMs: primaryTimestamps,
    });
    const secondary = makeSession("env_secondary_big" as EnvironmentId, {
      isPrimary: false,
      favoriteIds: secondaryIds,
      favoriteAddedAtMs: secondaryTimestamps,
    });
    const { store, internals } = createHarness([primary, secondary]);
    clearWrites(controller);
    const overlaySpy = vi.spyOn(internals, "getSessionOverlayFavorites");
    const secondaryDelta = tid("trk_secondary_big_new");
    internals.applySessionFavoriteDelta(secondary, secondaryDelta, true, NOW);
    const scopedDelta = tid(`env_secondary_big:${secondaryDelta}`);
    expect(overlaySpy).not.toHaveBeenCalled();
    expect(store.getSnapshot().favoriteIds.has(scopedDelta)).toBe(true);
    expect(store.getSnapshot().favoriteAddedAtMs.get(scopedDelta)).toBe(NOW);
    expect(internals.state.favoriteIds.size).toBe(100_001);
    const deltaBytes = controller.writes.reduce((sum, entry) => sum + entry.value.length, 0);
    expect(deltaBytes).toBeLessThan(256);
    expect(
      controller.writes.some(
        (entry) =>
          entry.key === FAVORITE_SNAPSHOT_STORAGE_KEY ||
          entry.key === "grace.syncState.v1" ||
          entry.key === "grace.favoriteTimestamps.v1",
      ),
    ).toBe(false);

    clearWrites(controller);
    const localTrack = tid("local_big_new");
    await store.toggleFavorite(localTrack);
    expect(overlaySpy).not.toHaveBeenCalled();
    expect(store.getSnapshot().favoriteIds.has(localTrack)).toBe(true);
    expect(store.getSnapshot().favoriteIds.size).toBe(100_002);
    expect(
      controller.writes.some(
        (entry) =>
          entry.key === FAVORITE_SNAPSHOT_STORAGE_KEY ||
          entry.key === "grace.syncState.v1" ||
          entry.key === "grace.favoriteTimestamps.v1",
      ),
    ).toBe(false);
  });
});

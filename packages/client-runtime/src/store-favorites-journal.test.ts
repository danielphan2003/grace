import type { Track, TrackId } from "@grace/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { encodeTrackRef, scopedStorageKey } from "./environments.ts";
import {
  encodeFavoriteJournalEntry,
  FAVORITE_JOURNAL_CHECKPOINT_ENTRIES,
  FAVORITE_JOURNAL_COMPACT_BYTES,
  FAVORITE_JOURNAL_COMPACT_DELAY_MS,
  FAVORITE_JOURNAL_COMPACT_ENTRIES,
  FAVORITE_JOURNAL_STORAGE_KEY,
  FAVORITE_SNAPSHOT_STORAGE_KEY,
  favoriteJournalStorageKey,
  favoriteSnapshotStorageKey,
} from "./favoritePersistence.ts";
import type { GraceFetchFn, GraceStorageHost } from "./host.ts";
import {
  LOCAL_ENVIRONMENT_ID,
  STORAGE_KEY_LINKED_ENVIRONMENTS as STORAGE_LINKED,
} from "./index.ts";
import { GraceClientStore } from "./store.ts";
import { makeTrack } from "./test-utils.ts";
import {
  flushMicrotasks,
  jsonResponse,
  makeCapabilitiesResponse,
  makeFakeAudio,
  makeStatsResponse,
  makeSyncResponse,
} from "./store-test-helpers.ts";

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
  readonly storage: GraceStorageHost;
  setFailure(failure: ((key: string, value: string) => boolean) | null): void;
  setRemoveFailure(failure: ((key: string) => boolean) | null): void;
  clearWrites(): void;
}

const createStorageController = (options?: { readonly listKeys?: boolean }): StorageController => {
  const map = new Map<string, string>();
  const writes: Array<StorageWrite> = [];
  const attempts: Array<StorageWrite> = [];
  let failure: ((key: string, value: string) => boolean) | null = null;
  let removeFailure: ((key: string) => boolean) | null = null;
  const storage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
    listKeys?: () => ReadonlyArray<string>;
  } = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      attempts.push({ key, value });
      if (failure?.(key, value)) throw new Error("QuotaExceededError");
      writes.push({ key, value });
      map.set(key, value);
    },
    removeItem: (key) => {
      if (removeFailure?.(key)) throw new Error("RemoveFailed");
      map.delete(key);
    },
  };
  if (options?.listKeys !== false) {
    storage.listKeys = () => [...map.keys()];
  }
  return {
    map,
    writes,
    attempts,
    storage,
    setFailure(next) {
      failure = next;
    },
    setRemoveFailure(next) {
      removeFailure = next;
    },
    clearWrites() {
      writes.length = 0;
      attempts.length = 0;
    },
  };
};

const copyController = (
  source: StorageController,
  options?: { readonly listKeys?: boolean },
): StorageController => {
  const copy = createStorageController(options);
  for (const [key, value] of source.map) copy.map.set(key, value);
  return copy;
};

const linkedEnv = (id: string, name = id) => ({
  id,
  name,
  serverUrl: `https://${id}.test`,
  authKind: "bearer" as const,
  token: `tok_${id}`,
  addedAtMs: 1,
});

const seedLinked = (controller: StorageController, envIds: ReadonlyArray<string>): void => {
  controller.map.set(STORAGE_LINKED, JSON.stringify(envIds.map((id) => linkedEnv(id))));
};

const journalEntries = (controller: StorageController, journalKey: string): Array<unknown> => {
  const keys = [...controller.map.keys()]
    .filter((key) => key.startsWith(`${journalKey}.`))
    .sort(
      (a, b) => Number(a.slice(journalKey.length + 1)) - Number(b.slice(journalKey.length + 1)),
    );
  return keys.map((key) => JSON.parse(controller.map.get(key) ?? "null") as unknown);
};

const snapshotOf = (
  controller: StorageController,
  key = FAVORITE_SNAPSHOT_STORAGE_KEY,
): {
  readonly journalEpoch: number;
  readonly favoriteIds: ReadonlyArray<TrackId>;
  readonly favoriteAddedAtMs: Readonly<Record<string, number>>;
} | null => {
  const raw = controller.map.get(key);
  if (raw === undefined) return null;
  const parsed = JSON.parse(raw) as {
    readonly journalEpoch: number;
    readonly favoriteIds: ReadonlyArray<TrackId>;
    readonly favoriteAddedAtMs: Readonly<Record<string, number>>;
  };
  expect(Number.isInteger(parsed.journalEpoch)).toBe(true);
  return parsed;
};

const makeDefaultFetch =
  (
    envId = "env_main",
    options?: {
      readonly tracks?: ReadonlyArray<Track>;
      readonly favoriteStatus?: () => number;
      readonly favorites?: () => {
        readonly trackIds: ReadonlyArray<TrackId>;
        readonly favoritedAtMs: Record<string, number>;
      };
      readonly onFavoriteRequest?: (url: string, init?: { readonly method?: string }) => void;
    },
  ): GraceFetchFn =>
  async (url, init) => {
    if (url.includes("/api/capabilities")) {
      return makeCapabilitiesResponse(envId, envId);
    }
    if (url.includes("/api/auth/ws-ticket")) {
      return jsonResponse({ ticket: "tkt_journal", expiresAtMs: 600_000 });
    }
    if (url.includes("/api/sync?")) {
      return makeSyncResponse(options?.tracks ?? [], { cursor: 1 });
    }
    if (url.includes("/api/favorites")) {
      const payload = options?.favorites?.() ?? { trackIds: [], favoritedAtMs: {} };
      return jsonResponse(payload);
    }
    if (url.includes("/favorite")) {
      options?.onFavoriteRequest?.(url, init);
      const status = options?.favoriteStatus?.() ?? 200;
      if (status >= 400) return jsonResponse({ error: "unavailable" }, status);
      return jsonResponse({ ok: true });
    }
    if (url.includes("/api/discovery/save") && init?.method === "POST") {
      let trackId = "od_saved";
      try {
        const payload = JSON.parse(String(init.body ?? "{}")) as { readonly trackId?: string };
        if (typeof payload.trackId === "string" && payload.trackId.length > 0) {
          trackId = payload.trackId;
        }
      } catch {
        // Use fallback track id for malformed mock bodies.
      }
      return jsonResponse({ track: makeTrack(trackId), trackIds: [trackId] });
    }
    if (url.includes("/api/discovery/youtube/match")) {
      return jsonResponse({ error: "unavailable" }, 503);
    }
    if (url.includes("/api/history/ml-priors")) return jsonResponse({}, 404);
    if (url.includes("/api/ml/federated/model")) return jsonResponse({}, 404);
    if (url.includes("/api/history")) return jsonResponse({ entries: [] });
    if (url.includes("/api/stats"))
      return makeStatsResponse({ trackCount: options?.tracks?.length ?? 0 });
    if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
    if (url.includes("/api/queue")) return jsonResponse({}, 404);
    return jsonResponse({}, 404);
  };

const createStore = (
  controller: StorageController,
  options?: {
    readonly fetch?: GraceFetchFn;
    readonly live?: boolean;
  },
): {
  readonly store: GraceClientStore;
  readonly emitWs: (frame: Record<string, unknown>) => void;
} => {
  const wsMessageHandlers: Array<(event: { readonly data?: unknown }) => void> = [];
  const store = new GraceClientStore({
    storage: controller.storage,
    audio: makeFakeAudio().host,
    ...(options?.live
      ? {
          createWebSocket: () => ({
            addEventListener: (
              type: string,
              listener: (event: { readonly data?: unknown }) => void,
            ) => {
              if (type === "message") wsMessageHandlers.push(listener);
            },
            close: () => {},
          }),
        }
      : {}),
    fetch: options?.fetch ?? makeDefaultFetch(),
  });
  return {
    store,
    emitWs: (frame) => {
      for (const handler of wsMessageHandlers) {
        handler({ data: JSON.stringify(frame) });
      }
    },
  };
};

const connectLive = async (
  store: GraceClientStore,
  options?: { readonly sync?: boolean },
): Promise<void> => {
  if (options?.sync !== false) {
    await store.syncAll();
  }
  await store.connectLive();
  await vi.advanceTimersByTimeAsync(20);
  await flushMicrotasks();
};

afterEach(() => {
  vi.useRealTimers();
});

describe("GraceClientStore favorite journal persistence", () => {
  it("migrates legacy favorites and timestamps into a compact snapshot and replays journal entries in order", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    seedLinked(controller, ["env_main"]);
    const a = tid("trk_migrate_a");
    const b = tid("trk_migrate_b");
    const c = tid("trk_migrate_c");
    controller.map.set("grace.favorites.v1", JSON.stringify([a, b]));
    controller.map.set("grace.favoriteTimestamps.v1", JSON.stringify({ [a]: 111, [b]: 222 }));
    const { store } = createStore(controller, { fetch: makeDefaultFetch("env_main") });

    expect(controller.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(true);
    expect(controller.map.has("grace.favorites.v1")).toBe(false);
    expect(controller.map.has("grace.favoriteTimestamps.v1")).toBe(false);
    expect([...store.getSnapshot().favoriteIds]).toEqual([a, b]);
    expect(store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(111);
    expect(store.getSnapshot().favoriteAddedAtMs.get(b)).toBe(222);

    controller.clearWrites();
    vi.setSystemTime(NOW + 1_000);
    await store.toggleFavorite(c);
    expect([...store.getSnapshot().favoriteIds]).toEqual([a, b, c]);
    const writesAfterAdd = controller.writes.filter(
      (entry) => !entry.key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}`),
    );
    expect(writesAfterAdd).toHaveLength(0);
    for (const entry of controller.writes) {
      expect(entry.key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}`)).toBe(true);
      expect(entry.value.length).toBeLessThanOrEqual(96);
    }
    expect(
      controller.writes.filter((entry) => entry.key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}.`)),
    ).toHaveLength(1);

    vi.setSystemTime(NOW + 2_000);
    await store.toggleFavorite(a);
    expect([...store.getSnapshot().favoriteIds]).toEqual([b, c]);
    expect(store.getSnapshot().favoriteAddedAtMs.has(a)).toBe(false);

    vi.setSystemTime(NOW + 3_000);
    await store.toggleFavorite(a);
    expect([...store.getSnapshot().favoriteIds]).toEqual([b, c, a]);
    expect(store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(NOW + 3_000);
    expect(store.getSnapshot().favoriteAddedAtMs.get(c)).toBe(NOW + 1_000);
    expect(snapshotOf(controller)?.favoriteIds).toEqual([a, b]);

    const replayController = copyController(controller);
    const replay = createStore(replayController, { fetch: makeDefaultFetch("env_main") });
    expect([...replay.store.getSnapshot().favoriteIds]).toEqual([b, c, a]);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(b)).toBe(222);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(c)).toBe(NOW + 1_000);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(NOW + 3_000);
    replay.store.dispose();

    await vi.advanceTimersByTimeAsync(FAVORITE_JOURNAL_COMPACT_DELAY_MS);
    expect(snapshotOf(controller)?.favoriteIds).toEqual([b, c, a]);
    expect(controller.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    expect(controller.map.has(`${FAVORITE_JOURNAL_STORAGE_KEY}.1`)).toBe(false);
    const compactedController = copyController(controller);
    const compacted = createStore(compactedController, { fetch: makeDefaultFetch("env_main") });
    expect([...compacted.store.getSnapshot().favoriteIds]).toEqual([b, c, a]);
    expect(compacted.store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(NOW + 3_000);
    compacted.store.dispose();
    store.dispose();
  });

  it("handles duplicate toggles and live FavoriteToggled timestamps including zero", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    seedLinked(controller, ["env_main"]);
    const { store, emitWs } = createStore(controller, {
      fetch: makeDefaultFetch("env_main"),
      live: true,
    });
    await connectLive(store);
    controller.clearWrites();

    const zero = tid("trk_zero_ts");
    const conflict = tid("trk_conflict_ts");
    emitWs({ _tag: "FavoriteToggled", trackId: zero, favorite: true, updatedAtMs: 0 });
    expect(store.getSnapshot().favoriteIds.has(zero)).toBe(true);
    expect(store.getSnapshot().favoriteAddedAtMs.has(zero)).toBe(false);
    expect(journalEntries(controller, FAVORITE_JOURNAL_STORAGE_KEY).at(-1)).toEqual([zero, 1, 0]);

    emitWs({ _tag: "FavoriteToggled", trackId: zero, favorite: true, updatedAtMs: 555 });
    expect(store.getSnapshot().favoriteAddedAtMs.get(zero)).toBe(555);
    emitWs({ _tag: "FavoriteToggled", trackId: zero, favorite: true, updatedAtMs: 0 });
    expect(store.getSnapshot().favoriteAddedAtMs.get(zero)).toBe(555);
    expect(journalEntries(controller, FAVORITE_JOURNAL_STORAGE_KEY).at(-1)).toEqual([zero, 1, 0]);

    emitWs({ _tag: "FavoriteToggled", trackId: conflict, favorite: true, updatedAtMs: 777 });
    emitWs({ _tag: "FavoriteToggled", trackId: conflict, favorite: false, updatedAtMs: 0 });
    expect(store.getSnapshot().favoriteIds.has(conflict)).toBe(false);
    expect(store.getSnapshot().favoriteAddedAtMs.has(conflict)).toBe(false);
    emitWs({ _tag: "FavoriteToggled", trackId: conflict, favorite: true, updatedAtMs: 888 });
    expect([...store.getSnapshot().favoriteIds]).toEqual([zero, conflict]);
    expect(store.getSnapshot().favoriteAddedAtMs.get(conflict)).toBe(888);

    const replayController = copyController(controller);
    const replay = createStore(replayController, { fetch: makeDefaultFetch("env_main") });
    expect([...replay.store.getSnapshot().favoriteIds]).toEqual([zero, conflict]);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(zero)).toBe(555);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(conflict)).toBe(888);
    replay.store.dispose();
    store.dispose();
  });

  it("writes authoritative base snapshots for full FavoritesUpdated and clears the journal", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    seedLinked(controller, ["env_main"]);
    const a = tid("trk_full_a");
    const b = tid("trk_full_b");
    const c = tid("trk_full_c");
    const { store, emitWs } = createStore(controller, {
      fetch: makeDefaultFetch("env_main"),
      live: true,
    });
    await connectLive(store);
    await store.toggleFavorite(c);
    expect(journalEntries(controller, FAVORITE_JOURNAL_STORAGE_KEY)).toHaveLength(1);
    expect(snapshotOf(controller)).toBeNull();

    emitWs({
      _tag: "FavoritesUpdated",
      trackIds: [b, a],
      favoritedAtMs: { [a]: 43, [b]: 42, [c]: 0 },
    });
    expect([...store.getSnapshot().favoriteIds]).toEqual([b, a]);
    expect(store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(43);
    expect(store.getSnapshot().favoriteAddedAtMs.get(b)).toBe(42);
    expect(store.getSnapshot().favoriteAddedAtMs.has(c)).toBe(false);
    expect(snapshotOf(controller)?.favoriteIds).toEqual([b, a]);
    expect(snapshotOf(controller)?.favoriteAddedAtMs).toEqual({ [a]: 43, [b]: 42 });
    expect(controller.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    expect(controller.map.has(`${FAVORITE_JOURNAL_STORAGE_KEY}.1`)).toBe(false);
    expect(controller.map.has("grace.favorites.v1")).toBe(false);

    const replayController = copyController(controller);
    const replay = createStore(replayController, { fetch: makeDefaultFetch("env_main") });
    expect([...replay.store.getSnapshot().favoriteIds]).toEqual([b, a]);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(43);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(b)).toBe(42);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.has(c)).toBe(false);
    replay.store.dispose();
    store.dispose();
  });

  it("preserves offline pending favorites overlay across reload and replays them on sync", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    seedLinked(controller, ["env_main"]);
    const a = tid("trk_offline_a");
    let favoriteStatus = 503;
    let serverFavorites: ReadonlyArray<TrackId> = [];
    const serverTimestamps: Record<string, number> = {};
    const fetch = makeDefaultFetch("env_main", {
      favoriteStatus: () => favoriteStatus,
      favorites: () => ({ trackIds: serverFavorites, favoritedAtMs: serverTimestamps }),
    });
    const first = createStore(controller, { fetch });
    await first.store.toggleFavorite(a);
    expect(first.store.getSnapshot().favoriteIds.has(a)).toBe(true);
    expect(JSON.parse(controller.map.get("grace.pendingFavorites.v1") ?? "{}")).toEqual({
      [a]: true,
    });
    expect(journalEntries(controller, FAVORITE_JOURNAL_STORAGE_KEY)).toEqual([[a, 1, NOW]]);
    first.store.dispose();

    const reloadController = copyController(controller);
    const reloaded = createStore(reloadController, { fetch });
    expect(reloaded.store.getSnapshot().favoriteIds.has(a)).toBe(true);
    expect(reloaded.store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(NOW);
    expect(JSON.parse(reloadController.map.get("grace.pendingFavorites.v1") ?? "{}")).toEqual({
      [a]: true,
    });

    favoriteStatus = 200;
    serverFavorites = [a];
    serverTimestamps[a] = 999;
    await reloaded.store.syncAll();
    expect(JSON.parse(reloadController.map.get("grace.pendingFavorites.v1") ?? "{}")).toEqual({});
    expect(reloaded.store.getSnapshot().favoriteIds.has(a)).toBe(true);
    expect(reloaded.store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(999);
    expect(snapshotOf(reloadController)?.favoriteIds).toEqual([a]);
    expect(snapshotOf(reloadController)?.favoriteAddedAtMs).toEqual({ [a]: 999 });
    reloaded.store.dispose();
  });

  it("preserves multi-environment scoped ids, local favorites, order, promotion, and logout cleanup", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController({ listKeys: false });
    seedLinked(controller, ["env_primary", "env_secondary"]);
    const localA = tid("local_journal_a");
    const p1 = tid("trk_primary_1");
    const p2 = tid("trk_primary_2");
    const p3 = tid("trk_primary_3");
    const s1 = tid("trk_secondary_1");
    const s2 = tid("trk_secondary_2");
    const scopedS1 = encodeTrackRef("env_secondary", s1) as TrackId;
    const scopedS2 = encodeTrackRef("env_secondary", s2) as TrackId;
    const localB = tid("local_journal_b");
    controller.map.set(
      scopedStorageKey(LOCAL_ENVIRONMENT_ID, "favorites.v1"),
      JSON.stringify([localA]),
    );
    controller.map.set(
      scopedStorageKey(LOCAL_ENVIRONMENT_ID, "favoriteTimestamps.v1"),
      JSON.stringify({ [localA]: 5 }),
    );
    controller.map.set("grace.favorites.v1", JSON.stringify([p1, p2]));
    controller.map.set("grace.favoriteTimestamps.v1", JSON.stringify({ [p1]: 10, [p2]: 20 }));
    controller.map.set(scopedStorageKey("env_secondary", "favorites.v1"), JSON.stringify([s1]));
    controller.map.set(
      scopedStorageKey("env_secondary", "favoriteTimestamps.v1"),
      JSON.stringify({ [s1]: 15 }),
    );
    const fetch = makeDefaultFetch("env_primary");
    const { store } = createStore(controller, { fetch });
    const initialIds = [localA, p1, p2, scopedS1];
    expect([...store.getSnapshot().favoriteIds]).toEqual(initialIds);
    expect(store.getSnapshot().favoriteAddedAtMs.get(localA)).toBe(5);
    expect(store.getSnapshot().favoriteAddedAtMs.get(p1)).toBe(10);
    expect(store.getSnapshot().favoriteAddedAtMs.get(p2)).toBe(20);
    expect(store.getSnapshot().favoriteAddedAtMs.get(scopedS1)).toBe(15);
    expect(controller.map.has(favoriteSnapshotStorageKey("env_secondary", false))).toBe(true);
    expect(controller.map.has(favoriteSnapshotStorageKey(LOCAL_ENVIRONMENT_ID, false))).toBe(true);

    controller.clearWrites();
    vi.setSystemTime(NOW + 1_000);
    await store.toggleFavorite(p3);
    expect([...store.getSnapshot().favoriteIds]).toEqual([localA, p1, p2, p3, scopedS1]);
    vi.setSystemTime(NOW + 2_000);
    await store.toggleFavorite(scopedS2);
    expect([...store.getSnapshot().favoriteIds]).toEqual([localA, p1, p2, p3, scopedS1, scopedS2]);
    vi.setSystemTime(NOW + 3_000);
    await store.toggleFavorite(localB);
    expect([...store.getSnapshot().favoriteIds]).toEqual([
      localA,
      localB,
      p1,
      p2,
      p3,
      scopedS1,
      scopedS2,
    ]);
    expect(store.getSnapshot().favoriteAddedAtMs.get(localB)).toBe(NOW + 3_000);
    expect(
      controller.writes.every(
        (entry) =>
          entry.key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}`) ||
          entry.key.startsWith(`${favoriteJournalStorageKey("env_secondary", false)}`) ||
          entry.key.startsWith(`${favoriteJournalStorageKey(LOCAL_ENVIRONMENT_ID, false)}`),
      ),
    ).toBe(true);
    expect(
      controller.writes.some(
        (entry) =>
          entry.key === FAVORITE_SNAPSHOT_STORAGE_KEY ||
          entry.key === favoriteSnapshotStorageKey("env_secondary", false),
      ),
    ).toBe(false);

    const replayController = copyController(controller, { listKeys: false });
    const replay = createStore(replayController, { fetch });
    expect([...replay.store.getSnapshot().favoriteIds]).toEqual([
      localA,
      localB,
      p1,
      p2,
      p3,
      scopedS1,
      scopedS2,
    ]);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(localB)).toBe(NOW + 3_000);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(p3)).toBe(NOW + 1_000);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(scopedS2)).toBe(NOW + 2_000);
    replay.store.dispose();

    store.removeEnvironment("env_primary");
    expect(store.getSnapshot().primaryEnvironmentId).toBe("env_secondary");
    expect([...store.getSnapshot().favoriteIds]).toEqual([localA, localB, s1, s2]);
    expect(controller.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(true);
    expect(controller.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    expect(controller.map.has(favoriteSnapshotStorageKey("env_secondary", false))).toBe(false);
    expect(controller.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(true);
    expect(controller.map.get(FAVORITE_SNAPSHOT_STORAGE_KEY)).toContain(s1);

    const promotedController = copyController(controller, { listKeys: false });
    const promoted = createStore(promotedController, { fetch });
    expect([...promoted.store.getSnapshot().favoriteIds]).toEqual([localA, localB, s1, s2]);
    expect(promoted.store.getSnapshot().favoriteAddedAtMs.get(localB)).toBe(NOW + 3_000);
    expect(promoted.store.getSnapshot().favoriteAddedAtMs.get(s1)).toBe(15);
    expect(promoted.store.getSnapshot().favoriteAddedAtMs.get(s2)).toBe(NOW + 2_000);
    promoted.store.dispose();

    store.disconnect();
    expect(controller.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(false);
    expect(controller.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    expect(controller.map.has("grace.favorites.v1")).toBe(false);
    expect(controller.map.has("grace.favoriteTimestamps.v1")).toBe(false);
    expect(controller.map.has("grace.pendingFavorites.v1")).toBe(false);
    expect(controller.map.has(favoriteSnapshotStorageKey(LOCAL_ENVIRONMENT_ID, false))).toBe(true);

    const loggedOutController = copyController(controller, { listKeys: false });
    const loggedOut = createStore(loggedOutController, { fetch });
    expect([...loggedOut.store.getSnapshot().favoriteIds]).toEqual([localA, localB]);
    loggedOut.store.dispose();
    store.dispose();
  });

  it("persists optimistic On Demand favorites and reverts failed saves through the journal", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    seedLinked(controller, ["env_main"]);
    const { store } = createStore(controller, { fetch: makeDefaultFetch("env_main") });
    const song = {
      id: "yt_od_song",
      title: "On Demand",
      artist: "Artist",
      album: "Album",
      durationMs: 2_000,
    };
    await store.toggleOnDemandFavorite(song);
    const odId = tid("od_yt_od_song");
    expect(store.getSnapshot().favoriteIds.has(odId)).toBe(true);
    expect(store.getSnapshot().favoriteAddedAtMs.get(odId)).toBe(NOW);
    expect(journalEntries(controller, FAVORITE_JOURNAL_STORAGE_KEY)).toEqual([[odId, 1, NOW]]);

    const replayController = copyController(controller);
    const replay = createStore(replayController, { fetch: makeDefaultFetch("env_main") });
    expect(replay.store.getSnapshot().favoriteIds.has(odId)).toBe(true);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(odId)).toBe(NOW);
    replay.store.dispose();

    const failedSong = {
      id: "od_fail_song",
      title: "Failed",
      artist: "Artist",
      album: "Album",
      durationMs: 2_000,
    };
    await store.toggleOnDemandFavorite(failedSong);
    const failedId = tid("od_fail_song");
    expect(store.getSnapshot().favoriteIds.has(failedId)).toBe(false);
    expect(journalEntries(controller, FAVORITE_JOURNAL_STORAGE_KEY).slice(-2)).toEqual([
      [failedId, 1, NOW],
      [failedId, 0, 0],
    ]);
    const afterFailController = copyController(controller);
    const afterFail = createStore(afterFailController, { fetch: makeDefaultFetch("env_main") });
    expect(afterFail.store.getSnapshot().favoriteIds.has(failedId)).toBe(false);
    expect(afterFail.store.getSnapshot().favoriteIds.has(odId)).toBe(true);
    afterFail.store.dispose();

    const revertController = createStorageController();
    seedLinked(revertController, ["env_main"]);
    const revertFetch: GraceFetchFn = async (url, init) => {
      if (url.includes("/api/discovery/youtube/match")) {
        return jsonResponse({ error: "no match" }, 503);
      }
      return makeDefaultFetch("env_main")(url, init);
    };
    const failing = createStore(revertController, { fetch: revertFetch });
    await failing.store.toggleOnDemandFavorite({
      id: "od_unknown_song",
      title: "Unknown",
      artist: "Artist",
      album: "Album",
      durationMs: 2_000,
    });
    const unknownId = tid("od_unknown_song");
    expect(failing.store.getSnapshot().favoriteIds.has(unknownId)).toBe(false);
    expect(journalEntries(revertController, FAVORITE_JOURNAL_STORAGE_KEY).at(-1)).toEqual([
      unknownId,
      0,
      0,
    ]);
    const unknownReplayController = copyController(revertController);
    const unknownReplay = createStore(unknownReplayController, {
      fetch: makeDefaultFetch("env_main"),
    });
    expect(unknownReplay.store.getSnapshot().favoriteIds.has(unknownId)).toBe(false);
    unknownReplay.store.dispose();
    failing.store.dispose();
    store.dispose();
  });

  it("saves a YouTube search result favorited from Now Playing with a valid server track ID", async () => {
    const controller = createStorageController();
    seedLinked(controller, ["env_main"]);
    const savedPayloads: Array<{ trackId: string; youtubeVideoId: string; favorite: boolean }> = [];
    const fallback = makeDefaultFetch("env_main");
    const fetch: GraceFetchFn = async (url, init) => {
      if (url.includes("/api/discovery/save") && init?.method === "POST") {
        const payload = JSON.parse(String(init.body)) as (typeof savedPayloads)[number];
        savedPayloads.push(payload);
        if (!/^od_[A-Za-z0-9_-]{1,80}$/u.test(payload.trackId)) {
          return jsonResponse({ error: "invalid track id" }, 400);
        }
        return jsonResponse({ track: makeTrack(payload.trackId), trackIds: [payload.trackId] });
      }
      return fallback(url, init);
    };
    const { store } = createStore(controller, { fetch });
    await store.playOnDemand({
      id: "yt_abcdefghijk",
      title: "Example",
      artist: "Artist",
      album: "Album",
      durationMs: 2_000,
      youtubeVideoId: "abcdefghijk",
    });
    const trackId = store.getSnapshot().currentTrack?.id;
    expect(trackId).toBe(tid("od_yt_abcdefghijk"));
    if (!trackId) throw new Error("Expected a current track");
    await store.toggleFavorite(trackId);
    expect(savedPayloads).toMatchObject([
      { trackId, youtubeVideoId: "abcdefghijk", favorite: true },
    ]);
    expect(store.getSnapshot().favoriteIds.has(trackId)).toBe(true);
    store.dispose();
  });

  it("compacts the journal at the bounded entry and byte thresholds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    seedLinked(controller, ["env_main"]);
    const fetch = makeDefaultFetch("env_main");
    const { store } = createStore(controller, { fetch });
    controller.clearWrites();
    for (let index = 0; index < FAVORITE_JOURNAL_COMPACT_ENTRIES - 1; index += 1) {
      await store.toggleFavorite(tid(`trk_count_${String(index).padStart(3, "0")}`));
    }
    expect(snapshotOf(controller)).toBeNull();
    expect(journalEntries(controller, FAVORITE_JOURNAL_STORAGE_KEY)).toHaveLength(
      FAVORITE_JOURNAL_COMPACT_ENTRIES - 1,
    );
    await store.toggleFavorite(tid("trk_count_trigger"));
    expect(snapshotOf(controller)?.favoriteIds).toHaveLength(FAVORITE_JOURNAL_COMPACT_ENTRIES);
    expect(controller.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    expect(
      [...controller.map.keys()].some((key) => key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}.`)),
    ).toBe(false);
    store.dispose();

    const bytesController = createStorageController({ listKeys: false });
    seedLinked(bytesController, ["env_main"]);
    const bytesStore = createStore(bytesController, { fetch });
    bytesController.clearWrites();
    const longPrefix = `trk_${"x".repeat(400)}_`;
    const payloadLength = encodeFavoriteJournalEntry({
      trackId: tid(`${longPrefix}0000`),
      favorite: true,
      updatedAtMs: NOW,
    }).length;
    const expectedEntries = Math.ceil(FAVORITE_JOURNAL_COMPACT_BYTES / payloadLength);
    expect(expectedEntries).toBeLessThan(FAVORITE_JOURNAL_COMPACT_ENTRIES);
    for (let index = 0; index < expectedEntries; index += 1) {
      await bytesStore.store.toggleFavorite(tid(`${longPrefix}${String(index).padStart(4, "0")}`));
    }
    expect(snapshotOf(bytesController)?.favoriteIds).toHaveLength(expectedEntries);
    expect(bytesController.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    const bytesReplayController = copyController(bytesController, { listKeys: false });
    const bytesReplay = createStore(bytesReplayController, { fetch });
    expect(bytesReplay.store.getSnapshot().favoriteIds.size).toBe(expectedEntries);
    bytesReplay.store.dispose();
    bytesStore.store.dispose();
  });

  it("preserves the last committed snapshot on quota failures and recovers pending journal writes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    seedLinked(controller, ["env_main"]);
    const a = tid("trk_quota_a");
    const b = tid("trk_quota_b");
    const c = tid("trk_quota_c");
    const { store, emitWs } = createStore(controller, {
      fetch: makeDefaultFetch("env_main"),
      live: true,
    });
    await connectLive(store);
    vi.setSystemTime(NOW);
    emitWs({
      _tag: "FavoritesUpdated",
      trackIds: [a],
      favoritedAtMs: { [a]: 111 },
    });
    const committedSnapshot = controller.map.get(FAVORITE_SNAPSHOT_STORAGE_KEY);
    expect(committedSnapshot).toBeDefined();
    controller.clearWrites();

    controller.setFailure((key) => key === FAVORITE_SNAPSHOT_STORAGE_KEY);
    await store.toggleFavorite(b);
    expect(controller.map.get(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(committedSnapshot);
    expect(journalEntries(controller, FAVORITE_JOURNAL_STORAGE_KEY)).toEqual([[b, 1, NOW]]);
    controller.setFailure(null);
    await vi.advanceTimersByTimeAsync(FAVORITE_JOURNAL_COMPACT_DELAY_MS);
    expect(snapshotOf(controller)?.favoriteIds).toEqual([a, b]);
    expect(controller.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    vi.setSystemTime(NOW);
    await store.toggleFavorite(c);
    const beforeBothFail = controller.map.get(FAVORITE_SNAPSHOT_STORAGE_KEY);
    controller.setFailure(
      (key) =>
        key === FAVORITE_SNAPSHOT_STORAGE_KEY ||
        key === FAVORITE_JOURNAL_STORAGE_KEY ||
        key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}.`),
    );
    await store.toggleFavorite(a);
    expect(controller.map.get(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(beforeBothFail);
    expect(store.getSnapshot().favoriteIds.has(a)).toBe(false);
    controller.setFailure(null);
    store.flushPersistence();
    const replayController = copyController(controller);
    const replay = createStore(replayController, { fetch: makeDefaultFetch("env_main") });
    expect([...replay.store.getSnapshot().favoriteIds]).toEqual([b, c]);
    replay.store.dispose();
    await vi.advanceTimersByTimeAsync(FAVORITE_JOURNAL_COMPACT_DELAY_MS);
    expect(snapshotOf(controller)?.favoriteIds).toEqual([b, c]);
    expect(controller.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    store.dispose();
  });

  it("recovers corrupt journal tails, corrupt metadata, and snapshot-write replacement failures", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController({ listKeys: false });
    seedLinked(controller, ["env_main"]);
    const a = tid("trk_corrupt_a");
    const b = tid("trk_corrupt_b");
    const c = tid("trk_corrupt_c");
    const fetch = makeDefaultFetch("env_main");
    const { store } = createStore(controller, { fetch });
    await store.toggleFavorite(a);
    await store.toggleFavorite(b);
    await store.toggleFavorite(c);
    const lastEntryKey = `${FAVORITE_JOURNAL_STORAGE_KEY}.3`;
    const lastEntry = controller.map.get(lastEntryKey)!;
    controller.map.set(lastEntryKey, lastEntry.slice(0, lastEntry.length - 3));
    store.dispose();

    const tailController = copyController(controller, { listKeys: false });
    const tail = createStore(tailController, { fetch });
    expect([...tail.store.getSnapshot().favoriteIds]).toEqual([a, b]);
    expect(tail.store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(NOW);
    expect(snapshotOf(tailController)?.favoriteIds).toEqual([a, b]);
    expect(tailController.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    tail.store.dispose();

    const metaController = createStorageController({ listKeys: false });
    seedLinked(metaController, ["env_main"]);
    const metaStore = createStore(metaController, { fetch });
    await metaStore.store.toggleFavorite(a);
    await metaStore.store.toggleFavorite(b);
    metaController.map.set(FAVORITE_JOURNAL_STORAGE_KEY, "corrupt-meta");
    metaStore.store.dispose();
    const recoveredController = copyController(metaController, { listKeys: false });
    const recovered = createStore(recoveredController, { fetch });
    expect([...recovered.store.getSnapshot().favoriteIds]).toEqual([a, b]);
    expect(snapshotOf(recoveredController)?.favoriteIds).toEqual([a, b]);
    expect(recoveredController.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    recovered.store.dispose();

    const replacementController = createStorageController();
    seedLinked(replacementController, ["env_main"]);
    const replacement = createStore(replacementController, {
      fetch,
      live: true,
    });
    await connectLive(replacement.store);
    vi.setSystemTime(NOW);
    replacementController.setFailure((key) => key === FAVORITE_SNAPSHOT_STORAGE_KEY);
    replacement.emitWs({
      _tag: "FavoritesUpdated",
      trackIds: [a, b],
      favoritedAtMs: { [a]: 30, [b]: 40 },
    });
    expect(replacementController.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(false);
    expect(journalEntries(replacementController, FAVORITE_JOURNAL_STORAGE_KEY)).toHaveLength(1);
    replacementController.setFailure(null);
    replacement.store.dispose();
    const replacementReplayController = copyController(replacementController);
    const replacementReplay = createStore(replacementReplayController, { fetch });
    expect([...replacementReplay.store.getSnapshot().favoriteIds]).toEqual([a, b]);
    expect(replacementReplay.store.getSnapshot().favoriteAddedAtMs.get(a)).toBe(30);
    expect(replacementReplay.store.getSnapshot().favoriteAddedAtMs.get(b)).toBe(40);
    replacementReplay.store.dispose();
  });

  it("does not overwrite a valid snapshot when a checkpointed journal baseline is corrupt", () => {
    const controller = createStorageController();
    seedLinked(controller, ["env_main"]);
    const base = tid("trk_baseline");
    const added = tid("trk_after_baseline");
    const snapshotValue = JSON.stringify({
      v: 1,
      journalEpoch: 0,
      favoriteIds: [base],
      favoriteAddedAtMs: { [base]: 11 },
    });
    const journalKey = favoriteJournalStorageKey("env_main", true);
    controller.map.set(FAVORITE_SNAPSHOT_STORAGE_KEY, snapshotValue);
    controller.map.set(journalKey, "0:5:6");
    controller.map.set(`${journalKey}.5`, "not-json");
    controller.map.set(`${journalKey}.6`, JSON.stringify([added, 1, 22]));
    const { store } = createStore(controller, { fetch: makeDefaultFetch("env_main") });
    expect(store.getSnapshot().favoriteIds.has(base)).toBe(true);
    expect(store.getSnapshot().favoriteIds.has(added)).toBe(true);
    expect(controller.map.get(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(snapshotValue);
    expect(controller.map.get(journalKey)).toBe("0:5:6");
    expect(controller.map.has(`${journalKey}.5`)).toBe(true);
    store.dispose();
  });

  it("recovers crashes between snapshot writes, journal cleanup, and journal metadata/entry writes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController({ listKeys: false });
    seedLinked(controller, ["env_main"]);
    const a = tid("trk_crash_a");
    const b = tid("trk_crash_b");
    const fetch = makeDefaultFetch("env_main");
    const { store } = createStore(controller, { fetch });
    await store.toggleFavorite(a);
    controller.setRemoveFailure(
      (key) =>
        key === FAVORITE_JOURNAL_STORAGE_KEY || key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}.`),
    );
    await vi.advanceTimersByTimeAsync(FAVORITE_JOURNAL_COMPACT_DELAY_MS);
    expect(snapshotOf(controller)?.favoriteIds).toEqual([a]);
    expect(controller.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(true);
    controller.setRemoveFailure(null);
    store.dispose();

    const staleController = copyController(controller, { listKeys: false });
    const stale = createStore(staleController, { fetch });
    expect([...stale.store.getSnapshot().favoriteIds]).toEqual([a]);
    expect(staleController.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    expect(staleController.map.has(`${FAVORITE_JOURNAL_STORAGE_KEY}.1`)).toBe(false);
    stale.store.dispose();

    const crashController = createStorageController({ listKeys: false });
    seedLinked(crashController, ["env_main"]);
    const crashStore = createStore(crashController, { fetch });
    await crashStore.store.toggleFavorite(a);
    crashController.setFailure(
      (key) => key === `${FAVORITE_JOURNAL_STORAGE_KEY}.2` || key === FAVORITE_SNAPSHOT_STORAGE_KEY,
    );
    await crashStore.store.toggleFavorite(b);
    expect(crashController.map.get(FAVORITE_JOURNAL_STORAGE_KEY)).toBe("0:2");
    expect(crashController.map.has(`${FAVORITE_JOURNAL_STORAGE_KEY}.2`)).toBe(false);
    const crashedStateController = copyController(crashController, { listKeys: false });
    crashController.setFailure(null);
    crashStore.store.dispose();
    const recoveredController = crashedStateController;
    const recovered = createStore(recoveredController, { fetch });
    expect([...recovered.store.getSnapshot().favoriteIds]).toEqual([a]);
    expect(recovered.store.getSnapshot().favoriteIds.has(b)).toBe(false);
    expect(snapshotOf(recoveredController)?.favoriteIds).toEqual([a]);
    expect(recoveredController.map.has(FAVORITE_JOURNAL_STORAGE_KEY)).toBe(false);
    recovered.store.dispose();
  });

  it("keeps 100k favorite toggles to small journal writes and restores exact order and timestamps", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    seedLinked(controller, ["env_big"]);
    const seeds: Array<TrackId> = [];
    const timestamps: Record<string, number> = {};
    for (let index = 0; index < 100_000; index += 1) {
      const id = tid(`trk_big_${String(index).padStart(8, "0")}`);
      seeds.push(id);
      timestamps[id] = 1_700_000_000_000 + index;
    }
    controller.map.set(
      FAVORITE_SNAPSHOT_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        journalEpoch: 0,
        favoriteIds: seeds,
        favoriteAddedAtMs: timestamps,
      }),
    );
    const { store } = createStore(controller, { fetch: makeDefaultFetch("env_big") });
    expect(store.getSnapshot().favoriteIds.size).toBe(100_000);
    controller.clearWrites();
    const added = tid("trk_big_new");
    await store.toggleFavorite(added);
    expect(store.getSnapshot().favoriteIds.has(added)).toBe(true);
    expect(store.getSnapshot().favoriteAddedAtMs.get(added)).toBe(NOW);
    expect(controller.writes).toHaveLength(2);
    expect(
      controller.writes.every((entry) => entry.key.startsWith(FAVORITE_JOURNAL_STORAGE_KEY)),
    ).toBe(true);
    expect(controller.writes.reduce((sum, entry) => sum + entry.value.length, 0)).toBeLessThan(256);
    expect(
      controller.writes.some(
        (entry) =>
          entry.key === FAVORITE_SNAPSHOT_STORAGE_KEY ||
          entry.key === "grace.favorites.v1" ||
          entry.key === "grace.favoriteTimestamps.v1",
      ),
    ).toBe(false);

    const replayController = copyController(controller);
    const replay = createStore(replayController, { fetch: makeDefaultFetch("env_big") });
    const ids = [...replay.store.getSnapshot().favoriteIds];
    expect(ids).toHaveLength(100_001);
    expect(ids[0]).toBe(seeds[0]!);
    expect(ids.at(-1)).toBe(added);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(seeds[0]!)).toBe(1_700_000_000_000);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(added)).toBe(NOW);
    replay.store.dispose();
    store.dispose();
  });

  it("keeps multi-session and local favorite changes incremental and order-compatible with reload", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController();
    seedLinked(controller, ["env_primary", "env_secondary"]);
    const localFavorites = [tid("local_inc_1")];
    const primaryFavorites: Array<TrackId> = [];
    const secondaryFavorites: Array<TrackId> = [];
    const primaryTimestamps: Record<string, number> = {};
    const secondaryTimestamps: Record<string, number> = {};
    for (let index = 0; index < 20_000; index += 1) {
      const primaryId = tid(`trk_p_${String(index).padStart(6, "0")}`);
      const secondaryId = tid(`trk_s_${String(index).padStart(6, "0")}`);
      primaryFavorites.push(primaryId);
      secondaryFavorites.push(secondaryId);
      primaryTimestamps[primaryId] = 1_700_000_000_000 + index;
      secondaryTimestamps[secondaryId] = 1_700_100_000_000 + index;
    }
    controller.map.set(
      scopedStorageKey(LOCAL_ENVIRONMENT_ID, "favorites.v1"),
      JSON.stringify(localFavorites),
    );
    controller.map.set("grace.favorites.v1", JSON.stringify(primaryFavorites));
    controller.map.set("grace.favoriteTimestamps.v1", JSON.stringify(primaryTimestamps));
    controller.map.set(
      scopedStorageKey("env_secondary", "favorites.v1"),
      JSON.stringify(secondaryFavorites),
    );
    controller.map.set(
      scopedStorageKey("env_secondary", "favoriteTimestamps.v1"),
      JSON.stringify(secondaryTimestamps),
    );
    const fetch = makeDefaultFetch("env_primary");
    const { store } = createStore(controller, { fetch });
    expect(store.getSnapshot().favoriteIds.size).toBe(40_001);
    controller.clearWrites();
    const primaryAdd = tid("trk_p_new");
    await store.toggleFavorite(primaryAdd);
    const secondaryAdd = tid("trk_s_new");
    const scopedSecondaryAdd = encodeTrackRef("env_secondary", secondaryAdd) as TrackId;
    await store.toggleFavorite(scopedSecondaryAdd);
    const localAdd = tid("local_inc_new");
    await store.toggleFavorite(localAdd);
    expect([...store.getSnapshot().favoriteIds].slice(0, 2)).toEqual([localFavorites[0], localAdd]);
    const merged = [...store.getSnapshot().favoriteIds];
    expect(merged.at(-1)).toBe(scopedSecondaryAdd);
    const primaryAddIndex = merged.indexOf(primaryAdd);
    const firstSecondaryIndex = merged.indexOf(
      encodeTrackRef("env_secondary", secondaryFavorites[0]!) as TrackId,
    );
    expect(primaryAddIndex).toBeLessThan(firstSecondaryIndex);
    expect(primaryAddIndex).toBeLessThan(merged.indexOf(scopedSecondaryAdd));
    expect(store.getSnapshot().favoriteAddedAtMs.get(localAdd)).toBe(NOW);
    expect(store.getSnapshot().favoriteAddedAtMs.get(primaryAdd)).toBe(NOW);
    expect(store.getSnapshot().favoriteAddedAtMs.get(scopedSecondaryAdd)).toBe(NOW);
    expect(
      controller.writes.every(
        (entry) =>
          entry.key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}`) ||
          entry.key.startsWith(`${favoriteJournalStorageKey("env_secondary", false)}`) ||
          entry.key.startsWith(`${favoriteJournalStorageKey(LOCAL_ENVIRONMENT_ID, false)}`),
      ),
    ).toBe(true);
    expect(
      controller.writes.some(
        (entry) =>
          entry.key === FAVORITE_SNAPSHOT_STORAGE_KEY ||
          entry.key === "grace.favorites.v1" ||
          entry.key === "grace.favoriteTimestamps.v1",
      ),
    ).toBe(false);

    const replayController = copyController(controller);
    const replay = createStore(replayController, { fetch });
    expect([...replay.store.getSnapshot().favoriteIds]).toEqual(merged);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(localAdd)).toBe(NOW);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(primaryAdd)).toBe(NOW);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(scopedSecondaryAdd)).toBe(NOW);
    replay.store.dispose();
    store.dispose();
  });

  it("bounds journal replay with checkpoints when snapshot writes are unavailable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const controller = createStorageController({ listKeys: false });
    seedLinked(controller, ["env_main"]);
    const fetch = makeDefaultFetch("env_main");
    const { store } = createStore(controller, { fetch });
    controller.setFailure((key) => key === FAVORITE_SNAPSHOT_STORAGE_KEY);
    const total = FAVORITE_JOURNAL_CHECKPOINT_ENTRIES + 40;
    for (let index = 0; index < total; index += 1) {
      await store.toggleFavorite(tid(`trk_ck_${String(index).padStart(4, "0")}`));
    }
    const entryKeys = [...controller.map.keys()].filter((key) =>
      key.startsWith(`${FAVORITE_JOURNAL_STORAGE_KEY}.`),
    );
    expect(entryKeys.length).toBeLessThanOrEqual(FAVORITE_JOURNAL_CHECKPOINT_ENTRIES + 16);
    expect(controller.map.has(FAVORITE_SNAPSHOT_STORAGE_KEY)).toBe(false);
    controller.setFailure(null);
    store.dispose();

    const replayController = copyController(controller, { listKeys: false });
    const replay = createStore(replayController, { fetch });
    expect(replay.store.getSnapshot().favoriteIds.size).toBe(total);
    expect(replay.store.getSnapshot().favoriteAddedAtMs.get(tid("trk_ck_0000"))).toBe(NOW);
    expect(
      replay.store
        .getSnapshot()
        .favoriteAddedAtMs.get(tid(`trk_ck_${String(total - 1).padStart(4, "0")}`)),
    ).toBe(NOW);
    replay.store.dispose();
  });
});

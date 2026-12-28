import type { Track, TrackId } from "@grace/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  GracePlayerStore,
  WEB_OFFLINE_PIN_CONCURRENCY,
  type GracePlayerStoreOptions,
} from "./GracePlayerStore.ts";

const tid = (id: string) => id as TrackId;

const makeTrack = (id: string, overrides: Partial<Track> = {}): Track => ({
  id: tid(id),
  album: "Album",
  title: `Title ${id}`,
  artist: "Artist",
  durationMs: 180_000,
  codec: "flac",
  hasLyrics: false,
  sizeBytes: 4,
  updatedAtMs: 1_760_000_000_000,
  ...overrides,
});

const makeTracks = (count: number, prefix = "policy"): Array<Track> =>
  Array.from({ length: count }, (_, index) => makeTrack(`${prefix}-${index}`));

const createDeferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

interface PinCall {
  readonly track: Track;
  readonly signal: AbortSignal | undefined;
  resolve: () => void;
  reject: (error: unknown) => void;
}

const createPinCacheHarness = (options: {
  readonly hold: () => boolean;
  readonly failIds?: ReadonlySet<TrackId>;
  readonly onStart?: (call: PinCall, startedCount: number) => void;
}) => {
  let active = 0;
  let maxActive = 0;
  const started: Array<TrackId> = [];
  const calls: Array<PinCall> = [];
  const unpinned: Array<TrackId> = [];
  const setPinned = (
    track: Track,
    pin: boolean,
    _envContext?: unknown,
    pinOptions?: { readonly signal?: AbortSignal },
  ): Promise<void> =>
    new Promise<void>((resolvePromise, rejectPromise) => {
      if (!pin) {
        unpinned.push(track.id);
        resolvePromise();
        return;
      }
      active += 1;
      maxActive = Math.max(maxActive, active);
      started.push(track.id);
      let settled = false;
      const signal = pinOptions?.signal;
      const onAbort = () => {
        settle(new DOMException("Aborted", "AbortError"));
      };
      const settle = (error?: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        active -= 1;
        if (error === undefined) resolvePromise();
        else rejectPromise(error);
      };
      const call: PinCall = {
        track,
        signal,
        resolve: () => settle(),
        reject: (error) => settle(error),
      };
      calls.push(call);
      options.onStart?.(call, started.length);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      if (options.failIds?.has(track.id)) {
        Promise.resolve().then(() => settle(new Error("network down")));
        return;
      }
      if (!options.hold()) settle();
    });
  return {
    setPinned,
    started,
    calls,
    unpinned,
    get active() {
      return active;
    },
    get maxActive() {
      return maxActive;
    },
  };
};

interface StoreInternals {
  initialized: boolean;
  state: ReturnType<GracePlayerStore["getSnapshot"]>;
  cache: {
    setPinned: (
      track: Track,
      pin: boolean,
      envContext?: unknown,
      options?: { readonly signal?: AbortSignal },
    ) => Promise<void>;
  };
  policyManagedPinIds: Set<TrackId>;
  policyReconcileEpoch: number;
  policyReconcileChain: Promise<void>;
  inFlightPinIds: Set<TrackId>;
  reconcileOfflinePolicyBody: (epoch: number, abortController?: AbortController) => Promise<void>;
  reconcileOfflinePolicy: () => Promise<void>;
}

const setupLocalStorage = () => {
  const localMap = new Map<string, string>();
  const counts = { policyWrites: 0 };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => localMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (key === "grace.policyPins.v1") counts.policyWrites += 1;
      localMap.set(key, value);
    },
    removeItem: (key: string) => {
      if (key === "grace.policyPins.v1") counts.policyWrites += 1;
      localMap.delete(key);
    },
    clear: () => localMap.clear(),
    key: () => null,
    length: 0,
  });
  return { localMap, counts };
};

const setupStore = (options: {
  readonly tracks: ReadonlyArray<Track>;
  readonly favoriteIds?: ReadonlySet<TrackId>;
  readonly recentTrackIds?: ReadonlyArray<TrackId>;
  readonly offlinePolicy?: "custom" | "favorites" | "recent" | "favorites_recent";
  readonly pinned?: ReadonlySet<TrackId>;
  readonly storeOptions?: GracePlayerStoreOptions;
}) => {
  const store = new GracePlayerStore(options.storeOptions);
  const internals = store as unknown as StoreInternals;
  internals.initialized = true;
  internals.state = {
    ...internals.state,
    tracks: options.tracks,
    searchIndex: new Map(options.tracks.map((track) => [track.id, track.title])),
    favoriteIds: options.favoriteIds ?? new Set(),
    recentTrackIds: options.recentTrackIds ?? [],
    pinned: options.pinned ?? new Set(),
    pinning: new Set(),
    offlinePolicy: options.offlinePolicy ?? "favorites",
  };
  internals.policyManagedPinIds = new Set();
  return { store, internals };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GracePlayerStore offline policy pin concurrency", () => {
  it("bounds policy pin downloads to the configured cap and commits every track", async () => {
    const { localMap, counts } = setupLocalStorage();
    const tracks = makeTracks(25);
    const favoriteIds = new Set(tracks.map((track) => track.id));
    const { store, internals } = setupStore({
      tracks,
      favoriteIds,
      offlinePolicy: "favorites",
    });
    let hold = true;
    const nextWaveStarted = createDeferred<void>();
    const cache = createPinCacheHarness({
      hold: () => hold,
      onStart: (_call, startedCount) => {
        if (startedCount === WEB_OFFLINE_PIN_CONCURRENCY + 1) nextWaveStarted.resolve();
      },
    });
    internals.cache = cache;

    const reconcile = internals.reconcileOfflinePolicyBody(internals.policyReconcileEpoch);
    expect(cache.started).toEqual(tracks.slice(0, WEB_OFFLINE_PIN_CONCURRENCY).map((t) => t.id));
    expect(cache.maxActive).toBe(WEB_OFFLINE_PIN_CONCURRENCY);

    cache.calls[0]!.resolve();
    await nextWaveStarted.promise;
    expect(cache.started).toHaveLength(WEB_OFFLINE_PIN_CONCURRENCY + 1);
    expect(cache.active).toBe(WEB_OFFLINE_PIN_CONCURRENCY);
    expect(cache.maxActive).toBe(WEB_OFFLINE_PIN_CONCURRENCY);

    hold = false;
    for (const call of cache.calls) call.resolve();
    await reconcile;

    expect(new Set(cache.started)).toEqual(favoriteIds);
    expect(cache.started).toHaveLength(tracks.length);
    expect(cache.maxActive).toBe(WEB_OFFLINE_PIN_CONCURRENCY);
    expect(store.getSnapshot().pinned).toEqual(favoriteIds);
    expect(store.getSnapshot().pinning.size).toBe(0);
    expect(store.getSnapshot().offlineProgress).toEqual({
      active: false,
      completed: 25,
      total: 25,
      currentTitle: "",
      failed: 0,
    });
    expect([...internals.policyManagedPinIds]).toEqual(tracks.map((track) => track.id));
    const persisted = JSON.parse(localMap.get("grace.policyPins.v1") ?? "[]") as Array<string>;
    expect(persisted).toEqual(tracks.map((track) => track.id));
    expect(counts.policyWrites).toBe(1);
  });

  it("preserves cap=1 serial parity and configurable concurrency", async () => {
    const tracks = makeTracks(12, "parity");
    const favoriteIds = new Set(tracks.map((track) => track.id));

    const run = async (storeOptions: GracePlayerStoreOptions) => {
      const { localMap } = setupLocalStorage();
      const { store, internals } = setupStore({
        tracks,
        favoriteIds,
        offlinePolicy: "favorites",
        storeOptions,
      });
      const cache = createPinCacheHarness({ hold: () => false });
      internals.cache = cache;
      await internals.reconcileOfflinePolicyBody(internals.policyReconcileEpoch);
      return {
        started: [...cache.started],
        maxActive: cache.maxActive,
        pinned: [...store.getSnapshot().pinned],
        progress: store.getSnapshot().offlineProgress,
        persisted: JSON.parse(localMap.get("grace.policyPins.v1") ?? "[]") as Array<string>,
      };
    };

    const serial = await run({ offlinePinConcurrency: 1 });
    expect(serial.started).toEqual(tracks.map((track) => track.id));
    expect(serial.maxActive).toBe(1);

    const concurrent = await run({ offlinePinConcurrency: WEB_OFFLINE_PIN_CONCURRENCY });
    expect(concurrent.maxActive).toBe(1);
    expect(new Set(concurrent.started)).toEqual(favoriteIds);
    expect(concurrent.pinned).toEqual(serial.pinned);
    expect(concurrent.progress).toEqual(serial.progress);
    expect(concurrent.persisted).toEqual(serial.persisted);
  });

  it("isolates one failed pin and retries only that track on the next reconcile", async () => {
    const { localMap } = setupLocalStorage();
    const tracks = makeTracks(25, "failure");
    const favoriteIds = new Set(tracks.map((track) => track.id));
    const failedTrack = tracks[7]!;
    const failIds = new Set<TrackId>([failedTrack.id]);
    const { store, internals } = setupStore({
      tracks,
      favoriteIds,
      offlinePolicy: "favorites",
    });
    const cache = createPinCacheHarness({ hold: () => false, failIds });
    internals.cache = cache;

    await internals.reconcileOfflinePolicyBody(internals.policyReconcileEpoch);

    expect(store.getSnapshot().pinned.size).toBe(24);
    expect(store.getSnapshot().pinned.has(failedTrack.id)).toBe(false);
    expect(store.getSnapshot().offlineProgress).toEqual({
      active: false,
      completed: 24,
      total: 25,
      currentTitle: "",
      failed: 1,
    });
    expect(internals.policyManagedPinIds.has(failedTrack.id)).toBe(false);
    expect(cache.started).toHaveLength(25);

    failIds.clear();
    const retryCache = createPinCacheHarness({ hold: () => false, failIds });
    internals.cache = retryCache;
    await internals.reconcileOfflinePolicyBody(internals.policyReconcileEpoch);

    expect(retryCache.started).toEqual([failedTrack.id]);
    expect(store.getSnapshot().pinned).toEqual(favoriteIds);
    expect(store.getSnapshot().offlineProgress).toEqual({
      active: false,
      completed: 25,
      total: 25,
      currentTitle: "",
      failed: 0,
    });
    const persisted = JSON.parse(localMap.get("grace.policyPins.v1") ?? "[]") as Array<string>;
    expect(new Set(persisted)).toEqual(favoriteIds);
  });

  it("aborts in-flight downloads and stops scheduling on cancellation", async () => {
    const { localMap } = setupLocalStorage();
    const tracks = makeTracks(25, "cancel");
    const favoriteIds = new Set(tracks.map((track) => track.id));
    const { store, internals } = setupStore({
      tracks,
      favoriteIds,
      offlinePolicy: "favorites",
    });
    const firstWaveStarted = createDeferred<void>();
    const cache = createPinCacheHarness({
      hold: () => true,
      onStart: (_call, startedCount) => {
        if (startedCount === WEB_OFFLINE_PIN_CONCURRENCY) firstWaveStarted.resolve();
      },
    });
    internals.cache = cache;

    const reconcile = internals.reconcileOfflinePolicy();
    await firstWaveStarted.promise;
    expect(cache.started).toHaveLength(WEB_OFFLINE_PIN_CONCURRENCY);
    expect(cache.calls.every((call) => call.signal?.aborted === false)).toBe(true);

    store.setOfflinePolicy("custom");
    expect(cache.calls.every((call) => call.signal?.aborted === true)).toBe(true);
    await reconcile;

    expect(cache.started).toHaveLength(WEB_OFFLINE_PIN_CONCURRENCY);
    expect(cache.active).toBe(0);
    expect(store.getSnapshot().pinned.size).toBe(0);
    expect(internals.policyManagedPinIds.size).toBe(0);
    expect(store.getSnapshot().offlineProgress).toEqual({
      active: false,
      completed: 0,
      total: 0,
      currentTitle: "",
      failed: 0,
    });
    expect(localMap.has("grace.policyPins.v1")).toBe(false);
  });

  it("deduplicates rapid policy reconcile requests before scheduling downloads", async () => {
    const { localMap } = setupLocalStorage();
    const tracks = makeTracks(25, "duplicate");
    const favoriteIds = new Set(tracks.map((track) => track.id));
    const { store, internals } = setupStore({
      tracks,
      favoriteIds,
      offlinePolicy: "favorites",
    });
    const cache = createPinCacheHarness({ hold: () => false });
    internals.cache = cache;

    const first = internals.reconcileOfflinePolicy();
    const second = internals.reconcileOfflinePolicy();
    await Promise.all([first, second, internals.policyReconcileChain]);

    expect(cache.started).toHaveLength(tracks.length);
    expect(new Set(cache.started)).toEqual(favoriteIds);
    expect(store.getSnapshot().pinned).toEqual(favoriteIds);
    expect(store.getSnapshot().offlineProgress).toEqual({
      active: false,
      completed: 25,
      total: 25,
      currentTitle: "",
      failed: 0,
    });
    expect(JSON.parse(localMap.get("grace.policyPins.v1") ?? "[]")).toEqual(
      tracks.map((track) => track.id),
    );
  });

  it("deduplicates a manual pin request against an in-flight policy download", async () => {
    const { localMap } = setupLocalStorage();
    const tracks = makeTracks(1, "dedupe");
    const track = tracks[0]!;
    const favoriteIds = new Set([track.id]);
    const { store, internals } = setupStore({
      tracks,
      favoriteIds,
      offlinePolicy: "favorites",
    });
    const started = createDeferred<void>();
    const cache = createPinCacheHarness({
      hold: () => true,
      onStart: () => started.resolve(),
    });
    internals.cache = cache;

    const reconcile = internals.reconcileOfflinePolicy();
    await started.promise;
    const manualPin = store.pinTrack(track);
    expect(cache.started).toEqual([track.id]);

    cache.calls[0]!.resolve();
    await Promise.all([reconcile, manualPin]);

    expect(cache.started).toEqual([track.id]);
    expect(store.getSnapshot().pinned).toEqual(favoriteIds);
    expect(store.getSnapshot().offlineProgress.completed).toBe(1);
    expect(JSON.parse(localMap.get("grace.policyPins.v1") ?? "[]")).toEqual([track.id]);
  });

  it("cancels an in-flight policy download when the track is unpinned", async () => {
    setupLocalStorage();
    const track = makeTrack("unpin-race");
    const { store, internals } = setupStore({
      tracks: [track],
      recentTrackIds: [track.id],
      offlinePolicy: "recent",
    });
    const started = createDeferred<void>();
    const cache = createPinCacheHarness({
      hold: () => true,
      onStart: () => started.resolve(),
    });
    internals.cache = cache;

    const reconcile = internals.reconcileOfflinePolicy();
    await started.promise;
    expect(cache.started).toEqual([track.id]);

    const unpin = store.unpinTrack(track);
    expect(cache.calls[0]!.signal?.aborted).toBe(true);
    await unpin;
    await internals.policyReconcileChain;
    await reconcile;

    expect(cache.started).toEqual([track.id]);
    expect(cache.unpinned).toContain(track.id);
    expect(store.getSnapshot().pinned.size).toBe(0);
    expect(store.getSnapshot().pinning.size).toBe(0);
    expect(store.getSnapshot().offlineProgress).toEqual({
      active: false,
      completed: 0,
      total: 1,
      currentTitle: "",
      failed: 0,
    });
    expect(internals.policyManagedPinIds.size).toBe(0);
    expect(internals.inFlightPinIds.size).toBe(0);
  });

  it("switches policy mid-reconcile and reconciles only the new desired set", async () => {
    const { localMap } = setupLocalStorage();
    const tracks = makeTracks(8, "switch");
    const favoriteIds = new Set(tracks.map((track) => track.id));
    const recentIds = tracks.slice(0, 3).map((track) => track.id);
    const { store, internals } = setupStore({
      tracks,
      favoriteIds,
      offlinePolicy: "favorites",
    });
    let hold = true;
    const firstWaveStarted = createDeferred<void>();
    const cache = createPinCacheHarness({
      hold: () => hold,
      onStart: (_call, startedCount) => {
        if (startedCount === WEB_OFFLINE_PIN_CONCURRENCY) firstWaveStarted.resolve();
      },
    });
    internals.cache = cache;

    const firstReconcile = internals.reconcileOfflinePolicy();
    await firstWaveStarted.promise;
    expect(cache.started).toEqual(tracks.slice(0, 6).map((track) => track.id));

    hold = false;
    internals.state = { ...internals.state, favoriteIds: new Set(), recentTrackIds: recentIds };
    store.setOfflinePolicy("recent");
    const secondReconcile = internals.policyReconcileChain;
    await Promise.all([firstReconcile, secondReconcile]);

    expect(cache.calls.slice(0, 6).every((call) => call.signal?.aborted === true)).toBe(true);
    expect(cache.started.slice(6)).toEqual(recentIds);
    expect(store.getSnapshot().pinned).toEqual(new Set(recentIds));
    expect(store.getSnapshot().offlineProgress).toEqual({
      active: false,
      completed: 3,
      total: 3,
      currentTitle: "",
      failed: 0,
    });
    expect([...internals.policyManagedPinIds]).toEqual(recentIds);
    expect(JSON.parse(localMap.get("grace.policyPins.v1") ?? "[]")).toEqual(recentIds);
  });

  it("keeps persisted pin order and progress deterministic under out-of-order completion", async () => {
    const { localMap } = setupLocalStorage();
    const tracks = makeTracks(25, "order");
    const favoriteIds = new Set(tracks.map((track) => track.id));
    const { store, internals } = setupStore({
      tracks,
      favoriteIds,
      offlinePolicy: "favorites",
    });
    const startedWaiters = Array.from({ length: 26 }, () => createDeferred<void>());
    const cache = createPinCacheHarness({
      hold: () => true,
      onStart: (_call, startedCount) => {
        startedWaiters[startedCount]?.resolve();
      },
    });
    internals.cache = cache;
    const progressEvents: Array<ReturnType<GracePlayerStore["getSnapshot"]>["offlineProgress"]> =
      [];
    const unsubscribe = store.subscribe(() => {
      progressEvents.push(store.getSnapshot().offlineProgress);
    });

    const reconcile = internals.reconcileOfflinePolicyBody(internals.policyReconcileEpoch);
    await startedWaiters[6]!.promise;
    for (let index = 5; index < 25; index += 1) {
      cache.calls[index]!.resolve();
      if (index < 24) await startedWaiters[index + 2]!.promise;
    }
    for (let index = 0; index < 5; index += 1) {
      cache.calls[index]!.resolve();
    }
    await reconcile;
    unsubscribe();

    expect(store.getSnapshot().pinned).toEqual(favoriteIds);
    expect([...internals.policyManagedPinIds]).toEqual(tracks.map((track) => track.id));
    const persisted = JSON.parse(localMap.get("grace.policyPins.v1") ?? "[]") as Array<string>;
    expect(persisted).toEqual(tracks.map((track) => track.id));
    const finalProgress = progressEvents.at(-1);
    expect(finalProgress).toEqual({
      active: false,
      completed: 25,
      total: 25,
      currentTitle: "",
      failed: 0,
    });
    let lastCompleted = 0;
    for (const progress of progressEvents) {
      expect(progress.completed).toBeGreaterThanOrEqual(lastCompleted);
      lastCompleted = progress.completed;
    }
  });

  it("batches large policy runs without unbounded state notifications", async () => {
    const { localMap, counts } = setupLocalStorage();
    const tracks = makeTracks(80, "batch");
    const favoriteIds = new Set(tracks.map((track) => track.id));
    const { store, internals } = setupStore({
      tracks,
      favoriteIds,
      offlinePolicy: "favorites",
    });
    const cache = createPinCacheHarness({ hold: () => false });
    internals.cache = cache;
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    await internals.reconcileOfflinePolicyBody(internals.policyReconcileEpoch);
    unsubscribe();

    expect(notifications).toBeLessThan(12);
    expect(counts.policyWrites).toBeLessThanOrEqual(4);
    expect(store.getSnapshot().pinned).toEqual(favoriteIds);
    expect(store.getSnapshot().offlineProgress).toEqual({
      active: false,
      completed: 80,
      total: 80,
      currentTitle: "",
      failed: 0,
    });
    const persisted = JSON.parse(localMap.get("grace.policyPins.v1") ?? "[]") as Array<string>;
    expect(new Set(persisted)).toEqual(favoriteIds);
  });
});

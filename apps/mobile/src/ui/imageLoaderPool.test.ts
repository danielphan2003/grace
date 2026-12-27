import { describe, expect, it } from "vite-plus/test";
import {
  COVER_LOADER_POOL_OPTIONS,
  generatedCoverBucket,
  generatedLoaderPoolTier,
  type ManagedDisposable,
  RefCountedLoaderPool,
  remoteLoaderPoolTier,
  THUMBNAIL_LOADER_POOL_OPTIONS,
} from "./imageLoaderPool.ts";

class FakeLoader implements ManagedDisposable {
  disposed = 0;
  dispose(): void {
    this.disposed += 1;
  }
}

function createFakePool(options: {
  readonly maxIdle: number;
  readonly startClock: number;
  readonly releaseGraceMs?: number;
  readonly abandonedGraceMs?: number;
}) {
  let clock = options.startClock;
  const timers: Array<{ id: number; at: number; fn: () => void }> = [];
  let nextId = 1;
  const pool = new RefCountedLoaderPool<FakeLoader>({
    maxIdle: options.maxIdle,
    ...(options.releaseGraceMs === undefined ? {} : { releaseGraceMs: options.releaseGraceMs }),
    ...(options.abandonedGraceMs === undefined
      ? {}
      : { abandonedGraceMs: options.abandonedGraceMs }),
    now: () => clock,
    schedule: (fn, ms) => {
      const id = nextId++;
      timers.push({ id, at: clock + ms, fn });
      return id;
    },
    cancel: (handle) => {
      const idx = timers.findIndex((t) => t.id === handle);
      if (idx >= 0) timers.splice(idx, 1);
    },
  });
  return {
    pool,
    timers,
    advance: (ms: number) => {
      clock += ms;
    },
    fireNextTimer: () => {
      const timer = timers.shift();
      if (timer === undefined) throw new Error("no scheduled timer to fire");
      timer.fn();
    },
  };
}

describe("RefCountedLoaderPool", () => {
  it("never disposes entries during a 500-item render burst before mount or while active", () => {
    const { pool, advance } = createFakePool({
      maxIdle: 64,
      startClock: 1_000,
      releaseGraceMs: 2_000,
      abandonedGraceMs: 30_000,
    });

    // Simulate a single React render pass creating 500 loaders before effects run.
    const created = Array.from({ length: 500 }, (_, i) =>
      pool.getOrCreate(`cover-${i}`, () => new FakeLoader()),
    );
    expect(pool.size).toBe(500);
    expect(created.every((e) => !e.disposed && e.value.disposed === 0)).toBe(true);

    // Mount all 500 views.
    for (const entry of created) pool.acquire(entry);
    advance(60_000);
    expect(pool.pruneNow()).toBe(0);
    expect(created.every((e) => !e.disposed && e.value.disposed === 0)).toBe(true);
  });

  it("defers disposal until after releaseGraceMs and cancels disposal if re-acquired", () => {
    const { pool, advance } = createFakePool({
      maxIdle: 2,
      startClock: 10_000,
      releaseGraceMs: 2_000,
    });

    const entries = [0, 1, 2, 3].map((i) => {
      const e = pool.getOrCreate(`k-${i}`, () => new FakeLoader());
      pool.acquire(e);
      return e;
    });

    // Release all 4 entries.
    for (const e of entries) pool.release(e);
    expect(entries.every((e) => e.value.disposed === 0)).toBe(true);

    // Before grace window expires, re-acquire k-0.
    advance(1_000);
    expect(pool.pruneNow()).toBe(0);
    const reacquired = pool.getOrCreate("k-0", () => new FakeLoader());
    expect(reacquired).toBe(entries[0]);
    pool.acquire(reacquired);

    // Advance past grace window and prune.
    advance(1_500);
    const disposed = pool.pruneNow();
    expect(disposed).toBe(1);
    // k-0 is active (kept); k-1 is oldest idle (disposed); k-2 & k-3 stay within maxIdle=2.
    expect(entries[0]!.value.disposed).toBe(0);
    expect(entries[1]!.value.disposed).toBe(1);
    expect(entries[2]!.value.disposed).toBe(0);
    expect(entries[3]!.value.disposed).toBe(0);
  });

  it("eventually cleans up abandoned entries whose renders never committed", () => {
    const { pool, advance } = createFakePool({
      maxIdle: 0,
      startClock: 5_000,
      releaseGraceMs: 2_000,
      abandonedGraceMs: 30_000,
    });

    const abandoned = pool.getOrCreate("abandoned", () => new FakeLoader());
    const active = pool.getOrCreate("active", () => new FakeLoader());
    pool.acquire(active);

    advance(5_000);
    // abandoned has not passed 30s yet; active is still mounted.
    expect(pool.pruneNow()).toBe(0);
    expect(abandoned.value.disposed).toBe(0);

    advance(30_000);
    expect(pool.pruneNow()).toBe(1);
    expect(abandoned.value.disposed).toBe(1);
    expect(active.value.disposed).toBe(0);
  });

  it("disposes from the scheduled prune timer callback after the grace window", () => {
    const { pool, timers, advance, fireNextTimer } = createFakePool({
      maxIdle: 0,
      startClock: 1_000,
      releaseGraceMs: 2_000,
    });

    const entry = pool.getOrCreate("k", () => new FakeLoader());
    pool.acquire(entry);
    pool.release(entry);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.at).toBe(3_000);

    advance(2_000);
    fireNextTimer();
    expect(entry.value.disposed).toBe(1);
    expect(timers).toHaveLength(0);
  });

  it("splits thumbnail and large cover pools across the size thresholds", () => {
    expect(remoteLoaderPoolTier(48)).toBe("thumbnail");
    expect(remoteLoaderPoolTier(256)).toBe("thumbnail");
    expect(remoteLoaderPoolTier(257)).toBe("cover");
    expect(remoteLoaderPoolTier(1024)).toBe("cover");

    expect(generatedCoverBucket(64)).toBe(160);
    expect(generatedCoverBucket(66)).toBe(384);
    expect(generatedCoverBucket(70)).toBe(384);
    expect(generatedCoverBucket(120)).toBe(384);
    expect(generatedCoverBucket(180)).toBe(768);
    expect(generatedCoverBucket(300)).toBe(768);
    expect(generatedCoverBucket(440)).toBe(1024);
    expect(generatedLoaderPoolTier(160)).toBe("thumbnail");
    expect(generatedLoaderPoolTier(384)).toBe("cover");
  });

  it("caps idle large covers at 8 while retaining 120 thumbnails", () => {
    const cover = createFakePool({
      maxIdle: COVER_LOADER_POOL_OPTIONS.maxIdle,
      startClock: 1_000,
      ...(COVER_LOADER_POOL_OPTIONS.releaseGraceMs === undefined
        ? {}
        : { releaseGraceMs: COVER_LOADER_POOL_OPTIONS.releaseGraceMs }),
      ...(COVER_LOADER_POOL_OPTIONS.abandonedGraceMs === undefined
        ? {}
        : { abandonedGraceMs: COVER_LOADER_POOL_OPTIONS.abandonedGraceMs }),
    });
    const covers = Array.from({ length: 40 }, (_, index) => {
      const entry = cover.pool.getOrCreate(`cover-${index}`, () => new FakeLoader());
      cover.pool.acquire(entry);
      return entry;
    });
    for (const entry of covers) cover.pool.release(entry);
    cover.advance(COVER_LOADER_POOL_OPTIONS.releaseGraceMs ?? 0);
    expect(cover.pool.pruneNow()).toBe(32);
    expect(cover.pool.size).toBe(8);
    expect(covers.filter((entry) => entry.disposed).length).toBe(32);

    const thumbnail = createFakePool({
      maxIdle: THUMBNAIL_LOADER_POOL_OPTIONS.maxIdle,
      startClock: 1_000,
    });
    const thumbnails = Array.from({ length: 130 }, (_, index) => {
      const entry = thumbnail.pool.getOrCreate(`thumb-${index}`, () => new FakeLoader());
      thumbnail.pool.acquire(entry);
      return entry;
    });
    for (const entry of thumbnails) thumbnail.pool.release(entry);
    thumbnail.advance(2_000);
    expect(thumbnail.pool.pruneNow()).toBe(10);
    expect(thumbnail.pool.size).toBe(120);
  });

  it("keeps thumbnail and cover entries isolated when a component crosses the threshold", () => {
    const thumbnail = new RefCountedLoaderPool<FakeLoader>(THUMBNAIL_LOADER_POOL_OPTIONS);
    const cover = new RefCountedLoaderPool<FakeLoader>(COVER_LOADER_POOL_OPTIONS);
    const thumbnailEntry = thumbnail.getOrCreate("shared-key", () => new FakeLoader());
    thumbnail.acquire(thumbnailEntry);
    const coverEntry = cover.getOrCreate("shared-key", () => new FakeLoader());
    cover.acquire(coverEntry);

    expect(thumbnailEntry).not.toBe(coverEntry);
    expect(thumbnailEntry.value).not.toBe(coverEntry.value);

    thumbnail.release(thumbnailEntry);
    cover.release(coverEntry);
    expect(thumbnail.size).toBe(1);
    expect(cover.size).toBe(1);
  });
});

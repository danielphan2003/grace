import { describe, expect, it } from "vite-plus/test";
import { type ManagedDisposable, RefCountedLoaderPool } from "./imageLoaderPool.ts";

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
});

import { describe, expect, it } from "vite-plus/test";
import { type ManagedDisposable, RefCountedLoaderPool } from "./imageLoaderPool.ts";

class FakeLoader implements ManagedDisposable {
  disposed = 0;
  dispose(): void {
    this.disposed += 1;
  }
}

describe("RefCountedLoaderPool", () => {
  it("never disposes entries during a 500-item render burst before mount or while active", () => {
    let clock = 1_000;
    const timers: Array<{ id: number; at: number; fn: () => void }> = [];
    let nextId = 1;

    const pool = new RefCountedLoaderPool<FakeLoader>({
      maxIdle: 64,
      releaseGraceMs: 2_000,
      abandonedGraceMs: 30_000,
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

    // Simulate a single React render pass creating 500 loaders before effects run.
    const created = Array.from({ length: 500 }, (_, i) =>
      pool.getOrCreate(`cover-${i}`, () => new FakeLoader()),
    );
    expect(pool.size).toBe(500);
    expect(created.every((e) => !e.disposed && e.value.disposed === 0)).toBe(true);

    // Mount all 500 views.
    for (const entry of created) pool.acquire(entry);
    clock += 60_000;
    expect(pool.pruneNow()).toBe(0);
    expect(created.every((e) => !e.disposed && e.value.disposed === 0)).toBe(true);
  });

  it("defers disposal until after releaseGraceMs and cancels disposal if re-acquired", () => {
    let clock = 10_000;
    const timers: Array<{ id: number; at: number; fn: () => void }> = [];
    let nextId = 1;

    const pool = new RefCountedLoaderPool<FakeLoader>({
      maxIdle: 2,
      releaseGraceMs: 2_000,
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

    const entries = [0, 1, 2, 3].map((i) => {
      const e = pool.getOrCreate(`k-${i}`, () => new FakeLoader());
      pool.acquire(e);
      return e;
    });

    // Release all 4 entries.
    for (const e of entries) pool.release(e);
    expect(entries.every((e) => e.value.disposed === 0)).toBe(true);

    // Before grace window expires, re-acquire k-0.
    clock += 1_000;
    expect(pool.pruneNow()).toBe(0);
    const reacquired = pool.getOrCreate("k-0", () => new FakeLoader());
    expect(reacquired).toBe(entries[0]);
    pool.acquire(reacquired);

    // Advance past grace window and fire scheduled prune.
    clock += 1_500;
    const disposed = pool.pruneNow();
    expect(disposed).toBe(1);
    // k-0 is active (kept); k-1 is oldest idle (disposed); k-2 & k-3 stay within maxIdle=2.
    expect(entries[0]!.value.disposed).toBe(0);
    expect(entries[1]!.value.disposed).toBe(1);
    expect(entries[2]!.value.disposed).toBe(0);
    expect(entries[3]!.value.disposed).toBe(0);
  });

  it("eventually cleans up abandoned entries whose renders never committed", () => {
    let clock = 5_000;
    const pool = new RefCountedLoaderPool<FakeLoader>({
      maxIdle: 0,
      releaseGraceMs: 2_000,
      abandonedGraceMs: 30_000,
      now: () => clock,
      schedule: () => 0,
      cancel: () => {},
    });

    const abandoned = pool.getOrCreate("abandoned", () => new FakeLoader());
    const active = pool.getOrCreate("active", () => new FakeLoader());
    pool.acquire(active);

    clock += 5_000;
    // abandoned has not passed 30s yet; active is still mounted.
    expect(pool.pruneNow()).toBe(0);
    expect(abandoned.value.disposed).toBe(0);

    clock += 30_000;
    expect(pool.pruneNow()).toBe(1);
    expect(abandoned.value.disposed).toBe(1);
    expect(active.value.disposed).toBe(0);
  });
});

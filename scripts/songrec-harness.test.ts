import { describe, expect, it } from "vite-plus/test";

import { createOrderedPool, resolveClipConcurrency } from "./songrec-harness.ts";

const flushMicrotasks = async (rounds = 12): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

describe("scripts/songrec-harness bounded clip pool", () => {
  it("computes bounded clip concurrency from CPU count, env, or override", () => {
    expect(resolveClipConcurrency({ envValue: undefined, parallelism: 2 })).toBe(2);
    expect(resolveClipConcurrency({ envValue: undefined, parallelism: 6 })).toBe(6);
    expect(resolveClipConcurrency({ envValue: undefined, parallelism: 16 })).toBe(8);
    expect(resolveClipConcurrency({ envValue: "3", parallelism: 16 })).toBe(3);
    expect(resolveClipConcurrency({ envValue: "0", parallelism: 16 })).toBe(8);
    expect(resolveClipConcurrency({ envValue: "invalid", parallelism: 4 })).toBe(4);
    expect(resolveClipConcurrency({ override: 5, envValue: "2", parallelism: 16 })).toBe(5);
  });

  it("caps in-flight clip generation, bounds buffering, and preserves input order", async () => {
    const gates = Array.from({ length: 4 }, () => Promise.withResolvers<string>());
    const started: Array<number> = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const pool = createOrderedPool({
      jobs: [0, 1, 2, 3],
      concurrency: 2,
      generate: async (job) => {
        started.push(job);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const result = await gates[job]!.promise;
        inFlight -= 1;
        return result;
      },
    });

    await flushMicrotasks();
    expect(started).toEqual([0, 1]);
    expect(inFlight).toBe(2);

    // Completing job 1 before job 0 must not yield out of order or start new work
    // beyond the bounded buffer window.
    gates[1]!.resolve("result-1");
    await flushMicrotasks();
    expect(started).toEqual([0, 1]);

    const firstPromise = pool.next();
    let firstSettled = false;
    void firstPromise.then(() => {
      firstSettled = true;
    });
    await flushMicrotasks();
    expect(firstSettled).toBe(false);

    gates[0]!.resolve("result-0");
    const first = await firstPromise;
    expect(first).toEqual({ job: 0, result: "result-0" });

    const second = await pool.next();
    expect(second).toEqual({ job: 1, result: "result-1" });

    await flushMicrotasks();
    expect(started).toEqual([0, 1, 2, 3]);
    expect(maxInFlight).toBe(2);

    gates[3]!.resolve("result-3");
    gates[2]!.resolve("result-2");
    const third = await pool.next();
    const fourth = await pool.next();
    expect(third).toEqual({ job: 2, result: "result-2" });
    expect(fourth).toEqual({ job: 3, result: "result-3" });
    expect(await pool.next()).toBeUndefined();
    await pool.cancel();
  });

  it("stops scheduling on HTTP 429, awaits in-flight cleanup, and keeps completed results ordered", async () => {
    const gates = Array.from({ length: 5 }, () => Promise.withResolvers<string>());
    const started: Array<number> = [];
    const pool = createOrderedPool({
      jobs: [0, 1, 2, 3, 4],
      concurrency: 2,
      generate: async (job) => {
        started.push(job);
        return await gates[job]!.promise;
      },
    });

    await flushMicrotasks();
    expect(started).toEqual([0, 1]);

    gates[0]!.resolve("clip-0");
    expect(await pool.next()).toEqual({ job: 0, result: "clip-0" });
    await flushMicrotasks();
    expect(started).toEqual([0, 1, 2]);

    // Simulate a 429 on the first recognized clip: break out and cancel the pool.
    let cancelSettled = false;
    const cancelPromise = pool.cancel().then(() => {
      cancelSettled = true;
    });
    await flushMicrotasks();
    expect(cancelSettled).toBe(false);
    expect(started).toEqual([0, 1, 2]);

    gates[2]!.resolve("clip-2");
    gates[1]!.resolve("clip-1");
    await cancelPromise;
    expect(cancelSettled).toBe(true);
    expect(started).toEqual([0, 1, 2]);
    expect(await pool.next()).toBeUndefined();
    await pool.cancel();

    // No later jobs were ever generated.
    expect(started).not.toContain(3);
    expect(started).not.toContain(4);
  });

  it("propagates generation errors in order and still waits for active jobs", async () => {
    const gates = Array.from({ length: 3 }, () => Promise.withResolvers<string>());
    const started: Array<number> = [];
    const pool = createOrderedPool({
      jobs: [0, 1, 2],
      concurrency: 2,
      generate: async (job) => {
        started.push(job);
        if (job === 1) throw new Error("ffmpeg failed");
        return await gates[job]!.promise;
      },
    });

    await flushMicrotasks();
    expect(started).toEqual([0, 1]);
    const pending = pool.next();
    await flushMicrotasks();
    // Job 0 completed before the failure at index 1, so it is still delivered first.
    gates[0]!.resolve("clip-0");
    expect(await pending).toEqual({ job: 0, result: "clip-0" });
    await expect(pool.next()).rejects.toThrow("ffmpeg failed");
    expect(started).toEqual([0, 1]);
  });
});

import { describe, expect, it } from "@effect/vitest";

import { resolveConcurrency, runWithConcurrency } from "./run-parallel.ts";

describe("scripts/run-parallel", () => {
  it("computes bounded default concurrency and honors overrides", () => {
    expect(resolveConcurrency({ envValue: undefined, parallelism: 2 })).toBe(2);
    expect(resolveConcurrency({ envValue: undefined, parallelism: 6 })).toBe(3);
    expect(resolveConcurrency({ envValue: undefined, parallelism: 16 })).toBe(4);
    expect(resolveConcurrency({ envValue: "1", parallelism: 16 })).toBe(1);
    expect(resolveConcurrency({ envValue: "6", parallelism: 16 })).toBe(6);
    expect(resolveConcurrency({ envValue: "0", parallelism: 16 })).toBe(4);
    expect(resolveConcurrency({ envValue: "not-a-number", parallelism: 16 })).toBe(4);
    expect(resolveConcurrency({ override: 2, envValue: "6", parallelism: 16 })).toBe(2);
  });

  it("caps in-flight workers and preserves input order", async () => {
    const started = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
    const release = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
    let inFlight = 0;
    let maxInFlight = 0;
    let startedCount = 0;

    const runPromise = runWithConcurrency([0, 1, 2, 3], 2, async (item) => {
      inFlight += 1;
      startedCount += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      started[item]!.resolve();
      await release[item]!.promise;
      inFlight -= 1;
      return item * 10;
    });

    await Promise.all([started[0]!.promise, started[1]!.promise]);
    expect(inFlight).toBe(2);
    expect(startedCount).toBe(2);

    release[0]!.resolve();
    await started[2]!.promise;
    expect(inFlight).toBe(2);
    expect(startedCount).toBe(3);

    release[1]!.resolve();
    await started[3]!.promise;
    expect(inFlight).toBe(2);
    expect(startedCount).toBe(4);

    release[2]!.resolve();
    release[3]!.resolve();

    const results = await runPromise;
    expect(inFlight).toBe(0);
    expect(maxInFlight).toBe(2);
    expect(results).toEqual([0, 10, 20, 30]);
  });

  it("stops launching queued tasks once interrupted", async () => {
    const started: Array<number> = [];
    let stop = false;

    const results = await runWithConcurrency(
      [1, 2, 3, 4],
      1,
      async (item) => {
        started.push(item);
        if (item === 2) stop = true;
        return item;
      },
      () => stop,
    );

    expect(started).toEqual([1, 2]);
    expect(results).toEqual([1, 2]);
  });
});

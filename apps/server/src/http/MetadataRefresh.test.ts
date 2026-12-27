import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import { describe, expect, it } from "../testing/effectTest.ts";
import * as MetadataRefresh from "./MetadataRefresh.ts";

describe("@grace/server/http/MetadataRefresh", () => {
  it.effect("deduplicates keys, caps concurrency, waits in drain, and releases slots", () =>
    Effect.gen(function* () {
      const refresher = yield* MetadataRefresh.MetadataRefresh;
      const release = yield* Deferred.make<void>();
      const fourStarted = yield* Deferred.make<void>();
      let runs = 0;
      const job = Effect.gen(function* () {
        runs += 1;
        if (runs === MetadataRefresh.MAX_BACKGROUND_METADATA_REFRESHES) {
          Deferred.doneUnsafe(fourStarted, Exit.void);
        }
        yield* Deferred.await(release);
      });

      for (let index = 0; index < MetadataRefresh.MAX_BACKGROUND_METADATA_REFRESHES; index += 1) {
        expect(yield* refresher.schedule(`key-${index}`, job)).toBe(true);
      }
      expect(yield* refresher.schedule("key-0", job)).toBe(false);
      expect(yield* refresher.schedule("overflow", job)).toBe(false);
      yield* Deferred.await(fourStarted);
      expect(runs).toBe(MetadataRefresh.MAX_BACKGROUND_METADATA_REFRESHES);

      const drainFiber = yield* Effect.forkChild(refresher.drain);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(drainFiber);
      expect(yield* refresher.schedule("after-drain", Effect.void)).toBe(true);
      yield* refresher.drain;
    }).pipe(Effect.provide(MetadataRefresh.layer)),
  );

  it.effect("race-safe duplicate scheduling admits exactly one job", () =>
    Effect.gen(function* () {
      const refresher = yield* MetadataRefresh.MetadataRefresh;
      const release = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      let runs = 0;
      const job = Effect.gen(function* () {
        runs += 1;
        Deferred.doneUnsafe(started, Exit.void);
        yield* Deferred.await(release);
      });
      const results = yield* Effect.all(
        [refresher.schedule("same-key", job), refresher.schedule("same-key", job)],
        { concurrency: 2 },
      );
      expect(results.filter((scheduled) => scheduled)).toHaveLength(1);
      yield* Deferred.await(started);
      expect(runs).toBe(1);
      yield* Deferred.succeed(release, undefined);
      yield* refresher.drain;
    }).pipe(Effect.provide(MetadataRefresh.layer)),
  );

  it.effect("shutdown interrupts active jobs, drains completions, and rejects new schedules", () =>
    Effect.gen(function* () {
      const refresher = yield* MetadataRefresh.MetadataRefresh;
      const started = yield* Deferred.make<void>();
      let finalized = 0;
      const job = Effect.gen(function* () {
        Deferred.doneUnsafe(started, Exit.void);
        return yield* Effect.never;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            finalized += 1;
          }),
        ),
      );
      expect(yield* refresher.schedule("blocked", job)).toBe(true);
      yield* Deferred.await(started);
      yield* refresher.shutdown;
      expect(finalized).toBe(1);
      expect(yield* refresher.schedule("after-shutdown", Effect.void)).toBe(false);
      yield* refresher.shutdown;
      yield* refresher.drain;
    }).pipe(Effect.provide(MetadataRefresh.layer)),
  );

  it.effect("layer scope closure cancels active refresh fibers without explicit shutdown", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void).pipe(Effect.ignore));
      const context = yield* Layer.buildWithScope(MetadataRefresh.layer, scope);
      const refresher = Context.get(context, MetadataRefresh.MetadataRefresh);
      const started = yield* Deferred.make<void>();
      let finalized = 0;
      const job = Effect.gen(function* () {
        Deferred.doneUnsafe(started, Exit.void);
        return yield* Effect.never;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            finalized += 1;
          }),
        ),
      );
      expect(yield* refresher.schedule("blocked", job)).toBe(true);
      yield* Deferred.await(started);
      yield* Scope.close(scope, Exit.void);
      expect(finalized).toBe(1);
      expect(yield* refresher.schedule("after-close", Effect.void)).toBe(false);
      yield* refresher.drain;
    }),
  );
});

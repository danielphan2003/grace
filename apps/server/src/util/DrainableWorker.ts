import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as TxQueue from "effect/TxQueue";
import * as TxRef from "effect/TxRef";

export interface DrainableWorker<A> {
  readonly enqueue: (item: A) => Effect.Effect<boolean>;
  readonly drain: Effect.Effect<void>;
}

/**
 * Background worker whose `drain` waits for both queued items and the currently executing item.
 * Item failures or defects are logged and skipped so later items keep running.
 */
export const makeDrainableWorker = Effect.fn("DrainableWorker.makeDrainableWorker")(function* <
  A,
  E,
  R,
>(
  process: (item: A) => Effect.Effect<void, E, R>,
): Effect.fn.Return<DrainableWorker<A>, never, Scope.Scope | R> {
  const outstanding = yield* TxRef.make(0);
  const queue = yield* Effect.acquireRelease(TxQueue.unbounded<A>(), (activeQueue) =>
    // Uncount only dropped items; an in-flight item uncounts itself in `ensuring`.
    TxQueue.clear(activeQueue).pipe(
      Effect.flatMap((dropped) => TxRef.update(outstanding, (count) => count - dropped.length)),
      Effect.andThen(TxQueue.shutdown(activeQueue)),
      Effect.tx,
    ),
  );

  yield* TxQueue.take(queue).pipe(
    Effect.flatMap((item) =>
      Effect.suspend(() => process(item)).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logError("DrainableWorker item failed", cause),
        ),
        Effect.ensuring(TxRef.update(outstanding, (count) => count - 1)),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  const drain: DrainableWorker<A>["drain"] = TxRef.get(outstanding).pipe(
    Effect.flatMap((count) => (count > 0 ? Effect.txRetry : Effect.void)),
    Effect.tx,
  );

  const enqueue = (item: A): Effect.Effect<boolean> =>
    TxQueue.offer(queue, item).pipe(
      Effect.tap((offered) =>
        offered ? TxRef.update(outstanding, (count) => count + 1) : Effect.void,
      ),
      Effect.tx,
    );

  return { enqueue, drain } satisfies DrainableWorker<A>;
});

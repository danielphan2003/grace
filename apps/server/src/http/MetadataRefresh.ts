import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

export const MAX_BACKGROUND_METADATA_REFRESHES = 4;

interface RefreshEntry {
  readonly completion: Deferred.Deferred<void>;
  fiber: Fiber.Fiber<void> | undefined;
}

export class MetadataRefresh extends Context.Service<
  MetadataRefresh,
  {
    readonly schedule: <R>(
      key: string,
      refresh: Effect.Effect<void, never, R>,
    ) => Effect.Effect<boolean, never, R>;
    readonly drain: Effect.Effect<void>;
    readonly shutdown: Effect.Effect<void>;
  }
>()("@grace/server/http/MetadataRefresh") {}

const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const entries = new Map<string, RefreshEntry>();
  let closed = false;
  let shutdownEffect: Effect.Effect<void> | undefined;

  const finishEntry = (key: string, entry: RefreshEntry): void => {
    if (entries.get(key) === entry) entries.delete(key);
    Deferred.doneUnsafe(entry.completion, Exit.void);
  };

  const schedule = <R>(
    key: string,
    refresh: Effect.Effect<void, never, R>,
  ): Effect.Effect<boolean, never, R> =>
    Effect.suspend(() => {
      if (closed || entries.has(key) || entries.size >= MAX_BACKGROUND_METADATA_REFRESHES) {
        return Effect.succeed(false);
      }
      const entry: RefreshEntry = {
        completion: Deferred.makeUnsafe<void>(),
        fiber: undefined,
      };
      entries.set(key, entry);
      const run = refresh.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("Background metadata refresh failed").pipe(
                Effect.annotateLogs({ key, cause: String(cause) }),
              ),
        ),
        Effect.ensuring(Effect.sync(() => finishEntry(key, entry))),
      );
      return Effect.uninterruptible(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkIn(run, scope, { startImmediately: true });
          entry.fiber = fiber;
          if (closed) {
            finishEntry(key, entry);
            return false;
          }
          return true;
        }),
      );
    });

  const drain: Effect.Effect<void> = Effect.suspend(() => {
    const pending = [...entries.values()].map((entry) => entry.completion);
    if (pending.length === 0) return Effect.void;
    return Effect.forEach(pending, (completion) => Deferred.await(completion), {
      discard: true,
      concurrency: "unbounded",
    });
  });

  const shutdown: Effect.Effect<void> = Effect.suspend(() => {
    if (shutdownEffect !== undefined) return shutdownEffect;
    closed = true;
    const active = [...entries.values()];
    const fibers = active.flatMap((entry) => (entry.fiber === undefined ? [] : [entry.fiber]));
    shutdownEffect = Effect.forEach(fibers, (fiber) => Fiber.interrupt(fiber).pipe(Effect.ignore), {
      discard: true,
      concurrency: "unbounded",
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const [key, entry] of entries) finishEntry(key, entry);
        }),
      ),
    );
    return shutdownEffect;
  });

  yield* Effect.addFinalizer(() => shutdown);

  return MetadataRefresh.of({ schedule, drain, shutdown });
});

export const layer = Layer.effect(MetadataRefresh, make);

// @effect-diagnostics nodeBuiltinImport:off -- canonical cover optimization uses Bun.Image/ffmpeg via CoverVariants.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as DrainableWorker from "../util/DrainableWorker.ts";
import * as CoverVariants from "./CoverVariants.ts";
import type * as LibraryStore from "./LibraryStore.ts";
import * as LibraryStoreService from "./LibraryStore.ts";

export const CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS = 3 as const;
export const CANONICAL_COVER_OPTIMIZE_BACKOFF_MS = [
  60 * 1_000,
  5 * 60 * 1_000,
  30 * 60 * 1_000,
] as const;
export const COVER_OPTIMIZE_BACKGROUND_BATCH_LIMIT = 8 as const;

export type CoverOptimizeOutcome = "optimized" | "attempted" | "failed" | "skipped";

export interface CoverOptimizeBatchResult {
  readonly checked: number;
  readonly optimized: number;
  readonly attempted: number;
  readonly failed: number;
  readonly skipped: number;
}

const backoffForAttempt = (attemptsAfterFailure: number): number => {
  const index = Math.min(
    Math.max(0, attemptsAfterFailure - 1),
    CANONICAL_COVER_OPTIMIZE_BACKOFF_MS.length - 1,
  );
  return CANONICAL_COVER_OPTIMIZE_BACKOFF_MS[index]!;
};

export class CoverOptimizer extends Context.Service<
  CoverOptimizer,
  {
    readonly processPending: (
      limit?: number,
    ) => Effect.Effect<CoverOptimizeBatchResult, LibraryStore.LibraryStoreError>;
    readonly optimizeHash: (
      hash: string,
    ) => Effect.Effect<CoverOptimizeOutcome, LibraryStore.LibraryStoreError>;
    readonly requestOptimize: (hash: string) => Effect.Effect<boolean>;
    readonly drain: Effect.Effect<void>;
  }
>()("@grace/server/library/CoverOptimizer") {}

export const layer = Layer.effect(
  CoverOptimizer,
  Effect.gen(function* () {
    const store = yield* LibraryStoreService.LibraryStore;
    const optimizeSemaphore = yield* Semaphore.make(1);
    const activeHashes = new Set<string>();
    const queuedHashes = new Set<string>();

    const optimizeHash = Effect.fn("CoverOptimizer.optimizeHash")(function* (hash: string) {
      return yield* optimizeSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          const candidate = yield* store.getPendingCoverOptimization(
            hash,
            CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
            nowMs,
            CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
          );
          if (Option.isNone(candidate)) {
            return "skipped" as const;
          }
          const cover = yield* store.getCover(hash);
          if (Option.isNone(cover)) {
            return "skipped" as const;
          }
          const optimized = yield* Effect.promise(() =>
            CoverVariants.optimizeCanonicalCover(cover.value.data, cover.value.mimeType),
          );
          if (optimized.optimized) {
            yield* store.replaceCover({
              hash,
              mimeType: optimized.mimeType,
              data: optimized.data,
              sizeBytes: optimized.data.byteLength,
              optimizeAttempted: true,
            });
            return "optimized" as const;
          }
          if (optimized.attempted) {
            yield* store.markCoverOptimizeAttempted(hash);
            return "attempted" as const;
          }
          const attemptsAfterFailure = candidate.value.optimizeAttempts + 1;
          yield* store.recordCoverOptimizeFailure(
            hash,
            nowMs,
            CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
            backoffForAttempt(attemptsAfterFailure),
          );
          return "failed" as const;
        }),
      );
    });

    // Untraced helper: called inside CoverOptimizer.requestOptimize's worker span and layer scope.
    const processQueued = Effect.fnUntraced(function* (hash: string) {
      queuedHashes.delete(hash);
      if (activeHashes.has(hash)) return;
      activeHashes.add(hash);
      yield* optimizeHash(hash).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            activeHashes.delete(hash);
          }),
        ),
      );
    });

    const worker = yield* DrainableWorker.makeDrainableWorker((hash: string) =>
      processQueued(hash),
    );

    const requestOptimize = Effect.fn("CoverOptimizer.requestOptimize")(function* (hash: string) {
      if (hash.length === 0 || queuedHashes.has(hash) || activeHashes.has(hash)) return false;
      queuedHashes.add(hash);
      const offered = yield* worker.enqueue(hash);
      if (!offered) {
        queuedHashes.delete(hash);
        return false;
      }
      return true;
    });

    const processPending = Effect.fn("CoverOptimizer.processPending")(function* (
      limit = COVER_OPTIMIZE_BACKGROUND_BATCH_LIMIT,
    ) {
      const safeLimit = Math.max(1, Math.min(Math.floor(limit), 64));
      const nowMs = yield* Clock.currentTimeMillis;
      const candidates = yield* store.listPendingCoverOptimizations(
        CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
        safeLimit,
        nowMs,
        CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
      );
      let checked = 0;
      let optimized = 0;
      let attempted = 0;
      let failed = 0;
      let skipped = 0;
      for (const candidate of candidates) {
        if (activeHashes.has(candidate.hash) || queuedHashes.has(candidate.hash)) {
          skipped += 1;
          continue;
        }
        activeHashes.add(candidate.hash);
        const outcome = yield* optimizeHash(candidate.hash).pipe(
          Effect.catchTags({
            LibraryStoreError: () => Effect.succeed("failed" as const),
          }),
          Effect.ensuring(
            Effect.sync(() => {
              activeHashes.delete(candidate.hash);
            }),
          ),
        );
        checked += 1;
        if (outcome === "optimized") optimized += 1;
        else if (outcome === "attempted") attempted += 1;
        else if (outcome === "failed") failed += 1;
        else skipped += 1;
      }
      return { checked, optimized, attempted, failed, skipped };
    });

    return CoverOptimizer.of({
      processPending,
      optimizeHash,
      requestOptimize,
      drain: worker.drain,
    });
  }),
);

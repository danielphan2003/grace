// @effect-diagnostics nodeBuiltinImport:off -- canonical cover optimization uses Bun.Image/ffmpeg via CoverVariants.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config/ServerConfig.ts";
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
export const COVER_OPTIMIZE_MAX_BATCH_LIMIT = 64 as const;
export const COVER_OPTIMIZE_STARTUP_DELAY_MS = 5_000 as const;
export const COVER_OPTIMIZE_ACTIVE_POLL_INTERVAL_MS = 2_000 as const;
export const COVER_OPTIMIZE_IDLE_POLL_INTERVAL_MS = 30_000 as const;

export type CoverOptimizeOutcome = "optimized" | "attempted" | "failed" | "skipped";

export interface CoverOptimizeBatchResult {
  readonly checked: number;
  readonly optimized: number;
  readonly attempted: number;
  readonly failed: number;
  readonly skipped: number;
}

export const EMPTY_COVER_OPTIMIZE_BATCH_RESULT: CoverOptimizeBatchResult = Object.freeze({
  checked: 0,
  optimized: 0,
  attempted: 0,
  failed: 0,
  skipped: 0,
});

export const normalizeCoverOptimizeBatchLimit = (limit: number | undefined): number => {
  const normalized =
    limit === undefined || !Number.isFinite(limit)
      ? COVER_OPTIMIZE_BACKGROUND_BATCH_LIMIT
      : Math.floor(limit);
  return Math.max(1, Math.min(normalized, COVER_OPTIMIZE_MAX_BATCH_LIMIT));
};

export const coverOptimizeBackgroundPollDelayMs = (
  result: Pick<CoverOptimizeBatchResult, "checked">,
): number =>
  result.checked > 0
    ? COVER_OPTIMIZE_ACTIVE_POLL_INTERVAL_MS
    : COVER_OPTIMIZE_IDLE_POLL_INTERVAL_MS;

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
    const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const optimizationDisabled =
      Option.isSome(configOpt) && configOpt.value.coverOptimizationDisabled === true;
    const optimizeSemaphore = yield* Semaphore.make(1);
    const pendingSemaphore = yield* Semaphore.make(1);
    const activeHashes = new Set<string>();
    const queuedHashes = new Set<string>();

    const logFailure = (hash: string, attempts: number, operation?: string) =>
      Effect.logWarning("Canonical cover optimization failed").pipe(
        Effect.annotateLogs({
          hash,
          attempts,
          ...(operation === undefined ? {} : { operation }),
        }),
      );

    const recordFailure = Effect.fn("CoverOptimizer.recordFailure")(function* (
      hash: string,
      expectedVersion: number,
      attemptsAfterFailure: number,
    ) {
      const failureNowMs = yield* Clock.currentTimeMillis;
      return yield* store.recordCoverOptimizeFailure(
        hash,
        failureNowMs,
        CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
        backoffForAttempt(attemptsAfterFailure),
        expectedVersion,
      );
    });

    const handleCommitFailure = Effect.fnUntraced(function* (
      hash: string,
      expectedVersion: number,
      attemptsAfterFailure: number,
      error: LibraryStore.LibraryStoreError,
    ) {
      yield* logFailure(hash, attemptsAfterFailure, error.operation);
      const recorded = yield* recordFailure(hash, expectedVersion, attemptsAfterFailure).pipe(
        Effect.catchTags({
          LibraryStoreError: (recordError) =>
            logFailure(hash, attemptsAfterFailure, recordError.operation).pipe(Effect.as(false)),
        }),
      );
      return recorded ? ("failed" as const) : ("skipped" as const);
    });

    const optimizeHash = Effect.fn("CoverOptimizer.optimizeHash")(function* (hash: string) {
      if (optimizationDisabled) return "skipped" as const;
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
          const attemptsAfterFailure = candidate.value.optimizeAttempts + 1;
          const cover = yield* store.getCover(hash);
          if (Option.isNone(cover)) {
            const meta = yield* store.getCoverMeta(hash);
            if (Option.isNone(meta)) {
              return "skipped" as const;
            }
            yield* logFailure(hash, attemptsAfterFailure, "raw_cover_unreadable");
            const recorded = yield* recordFailure(
              hash,
              candidate.value.version,
              attemptsAfterFailure,
            );
            return recorded ? ("failed" as const) : ("skipped" as const);
          }
          const optimized = yield* Effect.promise(() =>
            CoverVariants.optimizeCanonicalCover(cover.value.data, cover.value.mimeType).then(
              (result) => result,
              () => undefined,
            ),
          );
          if (optimized === undefined) {
            yield* logFailure(hash, attemptsAfterFailure, "optimizer_threw");
            const recorded = yield* recordFailure(
              hash,
              candidate.value.version,
              attemptsAfterFailure,
            );
            return recorded ? ("failed" as const) : ("skipped" as const);
          }
          if (optimized.optimized) {
            return yield* store
              .replaceCover(
                {
                  hash,
                  mimeType: optimized.mimeType,
                  data: optimized.data,
                  sizeBytes: optimized.data.byteLength,
                  optimizeAttempted: true,
                },
                {
                  expectedVersion: candidate.value.version,
                  expectedMimeType: candidate.value.mimeType,
                  expectedSizeBytes: candidate.value.sizeBytes,
                },
              )
              .pipe(
                Effect.map((committed) =>
                  committed ? ("optimized" as const) : ("skipped" as const),
                ),
                Effect.catchTags({
                  LibraryStoreError: (error) =>
                    handleCommitFailure(hash, candidate.value.version, attemptsAfterFailure, error),
                }),
              );
          }
          if (optimized.attempted) {
            const marked = yield* store.markCoverOptimizeAttempted(hash, candidate.value.version);
            return marked ? ("attempted" as const) : ("skipped" as const);
          }
          yield* logFailure(hash, attemptsAfterFailure, "encoder_unavailable");
          const recorded = yield* recordFailure(
            hash,
            candidate.value.version,
            attemptsAfterFailure,
          );
          return recorded ? ("failed" as const) : ("skipped" as const);
        }),
      );
    });

    // Untraced helper: runs inside the DrainableWorker fiber created by this layer's scope.
    const processQueued = Effect.fnUntraced(function* (hash: string) {
      queuedHashes.delete(hash);
      if (activeHashes.has(hash)) return;
      activeHashes.add(hash);
      yield* optimizeHash(hash).pipe(
        Effect.catchTags({
          LibraryStoreError: (error) =>
            Effect.logWarning("Canonical cover optimization queued work failed").pipe(
              Effect.annotateLogs({ hash, operation: error.operation }),
            ),
        }),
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
      if (
        optimizationDisabled ||
        hash.length === 0 ||
        queuedHashes.has(hash) ||
        activeHashes.has(hash)
      ) {
        return false;
      }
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
      if (optimizationDisabled) return EMPTY_COVER_OPTIMIZE_BATCH_RESULT;
      const safeLimit = normalizeCoverOptimizeBatchLimit(limit);
      return yield* pendingSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          const candidates = yield* store.listPendingCoverOptimizations(
            CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
            safeLimit,
            nowMs,
            CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
          );
          if (candidates.length === 0) {
            return EMPTY_COVER_OPTIMIZE_BATCH_RESULT;
          }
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
                LibraryStoreError: (error) =>
                  Effect.logWarning("Canonical cover optimization batch item failed").pipe(
                    Effect.annotateLogs({
                      hash: candidate.hash,
                      operation: error.operation,
                    }),
                    Effect.as("failed" as const),
                  ),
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
        }),
      );
    });

    return CoverOptimizer.of({
      processPending,
      optimizeHash,
      requestOptimize,
      drain: worker.drain,
    });
  }),
);

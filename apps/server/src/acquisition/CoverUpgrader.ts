// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off preferSchemaOverJson:off -- Periodic and on-demand background low-res cover art upgrade service.

import { CoverUpgradeStatus, type MetadataCandidate, TrackId } from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config/ServerConfig.ts";
import {
  artworkUrlResolutionPx,
  LOW_QUALITY_COVER_MAX_BYTES_PER_PIXEL,
  LOW_QUALITY_COVER_MIN_BYTES,
} from "../library/artworkQuality.ts";
import * as CoverVariants from "../library/CoverVariants.ts";
import * as CoverStorage from "../library/CoverStorage.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import { fetchRemoteCover } from "./TrackMetadataService.ts";

const DEFAULT_SWEEP_LIMIT = 10;
const MANUAL_SWEEP_LIMIT = 100;
const COVER_HEADER_MAX_BYTES = 16_384;
const BACKOFF_STEPS_MS = [
  60 * 60_000,
  6 * 60 * 60_000,
  24 * 60 * 60_000,
  7 * 24 * 60 * 60_000,
] as const;

const backoffForAttempts = (attempts: number): number =>
  BACKOFF_STEPS_MS[Math.min(Math.max(0, attempts - 1), BACKOFF_STEPS_MS.length - 1)] ??
  BACKOFF_STEPS_MS[BACKOFF_STEPS_MS.length - 1]!;

const CountRow = Schema.Struct({ count: Schema.Int });
const decodeCountRows = Schema.decodeUnknownEffect(Schema.Array(CountRow));

const MissingDimRow = Schema.Struct({
  hash: Schema.String,
  mime_type: Schema.String,
  data_len: Schema.Int,
  header: Schema.NullOr(Schema.Uint8Array),
});
const decodeMissingDimRows = Schema.decodeUnknownEffect(Schema.Array(MissingDimRow));

const LowResCandidateRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  artist: Schema.String,
  album: Schema.String,
  duration_ms: Schema.Int,
  file_path: Schema.String,
  cover_width: Schema.Int,
  cover_height: Schema.Int,
  attempt_count: Schema.Int,
  last_attempted_at: Schema.Int,
});
const decodeLowResCandidateRows = Schema.decodeUnknownEffect(Schema.Array(LowResCandidateRow));

export interface CoverUpgradeSweepResult {
  readonly checked: number;
  readonly upgraded: number;
}

export class CoverUpgrader extends Context.Service<
  CoverUpgrader,
  {
    readonly available: boolean;
    readonly status: () => Effect.Effect<CoverUpgradeStatus>;
    readonly sweepLowResCovers: (
      limit?: number,
      ignoreBackoff?: boolean,
    ) => Effect.Effect<CoverUpgradeSweepResult>;
    readonly triggerSweep: () => Effect.Effect<CoverUpgradeStatus>;
  }
>()("@grace/server/acquisition/CoverUpgrader") {}

const isUpgradeablePath = (filePath: string): boolean => {
  if (filePath.startsWith("youtube://")) return true;
  const lower = filePath.toLowerCase();
  return lower.endsWith(".flac") || lower.endsWith(".mp3");
};

const pickOfficialArtworkCandidate = (
  candidates: ReadonlyArray<MetadataCandidate>,
): MetadataCandidate | undefined => {
  let best: MetadataCandidate | undefined;
  let bestPx = -1;
  for (const candidate of candidates) {
    if (
      candidate.isCompilation ||
      candidate.score <= 0 ||
      (candidate.source !== "itunes" && candidate.source !== "deezer") ||
      typeof candidate.artworkUrl !== "string" ||
      candidate.artworkUrl.trim().length === 0
    ) {
      continue;
    }
    const px = artworkUrlResolutionPx(candidate.artworkUrl);
    if (px > bestPx || (px === bestPx && (best === undefined || candidate.score > best.score))) {
      best = candidate;
      bestPx = px;
    }
  }
  return best;
};

export const layer = Layer.effect(
  CoverUpgrader,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const store = yield* LibraryStore.LibraryStore;
    const scanner = yield* LibraryScanner.LibraryScanner;
    const hub = yield* SyncHub.SyncHub;
    const sql = yield* SqlClient.SqlClient;

    const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
    const importBaseUrl = Option.getOrUndefined(config.importUrl ?? Option.none());
    const available = acquisitionBaseUrl !== undefined;

    let running = false;
    let lastRunAtMs: number | undefined;

    const backfillDimensions = Effect.fn("CoverUpgrader.backfillDimensions")(function* () {
      const missing = yield* sql`
        SELECT
          hash,
          mime_type,
          length(data) AS data_len,
          substr(data, 1, ${COVER_HEADER_MAX_BYTES}) AS header
        FROM covers
        WHERE width IS NULL OR height IS NULL
        LIMIT 2000
      `.pipe(
        Effect.flatMap(decodeMissingDimRows),
        Effect.orElseSucceed(() => []),
      );
      if (missing.length === 0) return;
      const updates: Array<{
        readonly hash: string;
        readonly width: number;
        readonly height: number;
      }> = [];
      for (const row of missing) {
        let header: Uint8Array;
        if (row.data_len > 0 && row.header !== null) {
          header = row.header;
        } else {
          const headerOpt = yield* store
            .readCoverHeader(row.hash, COVER_HEADER_MAX_BYTES)
            .pipe(Effect.orElseSucceed(Option.none));
          if (Option.isNone(headerOpt)) continue;
          header = headerOpt.value;
        }
        let dims = CoverVariants.readCoverDimensions(header);
        if (
          dims === undefined &&
          header.byteLength >= COVER_HEADER_MAX_BYTES &&
          (row.data_len === 0 || row.data_len > header.byteLength)
        ) {
          // Fall back to a full read for images whose dimensions appear after the first 16 KiB
          // (for example JPEGs with large EXIF metadata blocks before SOF).
          const coverOpt = yield* store.getCover(row.hash).pipe(Effect.orElseSucceed(Option.none));
          if (Option.isNone(coverOpt)) continue;
          dims = CoverVariants.readCoverDimensions(coverOpt.value.data);
        }
        if (dims !== undefined) {
          updates.push({ hash: row.hash, width: dims.width, height: dims.height });
        } else {
          // Mark unrecognized images as 0x0 so they are not re-read on every pass.
          updates.push({ hash: row.hash, width: 0, height: 0 });
        }
      }
      if (updates.length > 0) {
        yield* store.setCoverDimensionsBatch(updates).pipe(Effect.orElseSucceed(() => undefined));
      }
    });

    const queryStatus = Effect.fn("CoverUpgrader.status")(function* () {
      yield* backfillDimensions();
      const [lowResRows, upgradedRows] = yield* Effect.all([
        sql`
          SELECT COUNT(*) AS count
          FROM tracks t
          JOIN covers c ON c.hash = t.cover_hash
          WHERE c.width > 0 AND c.height > 0
            AND (
              c.width < ${sql.literal(String(CoverVariants.LOW_RES_COVER_MIN_PX))}
              OR c.height < ${sql.literal(String(CoverVariants.LOW_RES_COVER_MIN_PX))}
              OR (c.size_bytes >= ${LOW_QUALITY_COVER_MIN_BYTES} AND c.size_bytes * 100 < c.width * c.height * ${Math.round(LOW_QUALITY_COVER_MAX_BYTES_PER_PIXEL * 100)})
            )
        `.pipe(
          Effect.flatMap(decodeCountRows),
          Effect.orElseSucceed(() => []),
        ),
        sql`
          SELECT COUNT(*) AS count
          FROM cover_upgrade_state
          WHERE status = 'upgraded'
        `.pipe(
          Effect.flatMap(decodeCountRows),
          Effect.orElseSucceed(() => []),
        ),
      ]);
      return CoverUpgradeStatus.make({
        lowResCount: Math.max(0, lowResRows[0]?.count ?? 0),
        upgradedCount: Math.max(0, upgradedRows[0]?.count ?? 0),
        running,
        ...(lastRunAtMs !== undefined ? { lastRunAtMs } : {}),
      });
    });

    const recordState = (
      trackId: string,
      status: "upgraded" | "no_match" | "failed",
      now: number,
    ) =>
      sql`
        INSERT INTO cover_upgrade_state (track_id, status, attempt_count, last_attempted_at, upgraded_at)
        VALUES (${trackId}, ${status}, 1, ${now}, ${status === "upgraded" ? now : null})
        ON CONFLICT(track_id) DO UPDATE SET
          status = excluded.status,
          attempt_count = cover_upgrade_state.attempt_count + 1,
          last_attempted_at = excluded.last_attempted_at,
          upgraded_at = COALESCE(excluded.upgraded_at, cover_upgrade_state.upgraded_at)
      `.pipe(
        Effect.asVoid,
        Effect.orElseSucceed(() => undefined),
      );

    const upgradeOneTrack = Effect.fn("CoverUpgrader.upgradeOneTrack")(function* (
      candidate: typeof LowResCandidateRow.Type,
    ) {
      if (acquisitionBaseUrl === undefined) return false;
      const now = yield* Clock.currentTimeMillis;
      const currentMinPx = Math.min(candidate.cover_width, candidate.cover_height);

      const candidatesPayload = yield* Effect.tryPromise({
        try: async () => {
          const res = await fetch(new URL("/metadata/candidates", acquisitionBaseUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              title: candidate.title,
              artist: candidate.artist,
              album: candidate.album,
              durationMs: candidate.duration_ms,
              limit: 5,
            }),
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) return null;
          return (await res.json()) as { candidates?: ReadonlyArray<MetadataCandidate> };
        },
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));

      if (candidatesPayload === null) {
        yield* recordState(candidate.id, "failed", now);
        return false;
      }

      const best = pickOfficialArtworkCandidate(candidatesPayload.candidates ?? []);
      if (best?.artworkUrl === undefined) {
        yield* recordState(candidate.id, "no_match", now);
        return false;
      }

      const fetched = yield* Effect.promise(() =>
        fetchRemoteCover(acquisitionBaseUrl, best.artworkUrl!, 10_000),
      );
      if (fetched === null) {
        yield* recordState(candidate.id, "failed", now);
        return false;
      }

      const nextDims = CoverVariants.readCoverDimensions(fetched.data);
      const nextMinPx = nextDims !== undefined ? Math.min(nextDims.width, nextDims.height) : 0;
      if (nextMinPx < CoverVariants.LOW_RES_COVER_MIN_PX || nextMinPx <= currentMinPx) {
        yield* recordState(candidate.id, "no_match", now);
        return false;
      }

      if (!candidate.file_path.startsWith("youtube://")) {
        if (importBaseUrl === undefined) {
          yield* recordState(candidate.id, "failed", now);
          return false;
        }
        const retagOk = yield* Effect.tryPromise({
          try: async () => {
            const res = await fetch(new URL("/retag", importBaseUrl), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                relativePath: candidate.file_path,
                cover: {
                  mimeType: fetched.mimeType,
                  dataBase64: Buffer.from(fetched.data).toString("base64"),
                },
              }),
              redirect: "error",
              signal: AbortSignal.timeout(20_000),
            });
            if (!res.ok) return false;
            const body = (await res.json()) as { status?: unknown };
            return body.status === "retagged";
          },
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));

        if (!retagOk) {
          yield* recordState(candidate.id, "failed", now);
          return false;
        }

        const scanResult = yield* scanner.scanPaths([candidate.file_path]).pipe(Effect.option);
        if (Option.isSome(scanResult)) {
          yield* hub.publishLibrary(scanResult.value.summary.syncCursor);
        }
        // Scanner skips unchanged tracks in some cases; explicitly store and apply the
        // fetched cover so a successful retag always updates the canonical artwork.
        const trackId = TrackId.make(candidate.id);
        const currentTrack = yield* store.getTrack(trackId).pipe(Effect.orElseSucceed(Option.none));
        const currentCoverHash = Option.isSome(currentTrack)
          ? currentTrack.value.coverHash
          : undefined;
        const currentMeta =
          currentCoverHash !== undefined
            ? yield* store.getCoverMeta(currentCoverHash).pipe(Effect.orElseSucceed(Option.none))
            : Option.none();
        if (
          currentCoverHash === undefined ||
          CoverVariants.shouldReplaceCanonicalCover(
            Option.getOrUndefined(currentMeta),
            fetched.data,
          )
        ) {
          const hashOpt = yield* CoverStorage.storeCanonicalCoverFromSource(
            store,
            fetched.data,
            fetched.mimeType,
            { deferOptimization: config.deferCoverOptimization !== false },
          ).pipe(Effect.option);
          if (Option.isSome(hashOpt)) {
            const cursorOpt = yield* store
              .updateTrackCover(trackId, hashOpt.value, now)
              .pipe(Effect.orElseSucceed(Option.none));
            if (Option.isSome(cursorOpt)) {
              yield* hub.publishLibrary(cursorOpt.value);
            }
          }
        }
        yield* recordState(candidate.id, "upgraded", now);
        return true;
      }

      // Virtual YouTube track: store canonical cover and update only cover_hash.
      const hash = yield* CoverStorage.storeCanonicalCoverFromSource(
        store,
        fetched.data,
        fetched.mimeType,
        { deferOptimization: config.deferCoverOptimization !== false },
      ).pipe(Effect.orElseSucceed(() => undefined));
      if (hash === undefined) {
        yield* recordState(candidate.id, "failed", now);
        return false;
      }
      const cursorOpt = yield* store
        .updateTrackCover(TrackId.make(candidate.id), hash, now)
        .pipe(Effect.orElseSucceed(Option.none));
      if (Option.isSome(cursorOpt)) {
        yield* hub.publishLibrary(cursorOpt.value);
      }
      yield* recordState(candidate.id, "upgraded", now);
      return true;
    });

    const runSweepLocked = Effect.fn("CoverUpgrader.runSweepLocked")(function* (
      limit: number,
      ignoreBackoff: boolean,
    ) {
      return yield* Effect.gen(function* () {
        yield* backfillDimensions();
        const now = yield* Clock.currentTimeMillis;
        const rows = yield* sql`
          SELECT
            t.id,
            t.title,
            t.artist,
            t.album,
            t.duration_ms,
            t.file_path,
            c.width AS cover_width,
            c.height AS cover_height,
            COALESCE(s.attempt_count, 0) AS attempt_count,
            COALESCE(s.last_attempted_at, 0) AS last_attempted_at
          FROM tracks t
          JOIN covers c ON c.hash = t.cover_hash
          LEFT JOIN cover_upgrade_state s ON s.track_id = t.id
          WHERE c.width > 0 AND c.height > 0
            AND (
              c.width < ${sql.literal(String(CoverVariants.LOW_RES_COVER_MIN_PX))}
              OR c.height < ${sql.literal(String(CoverVariants.LOW_RES_COVER_MIN_PX))}
              OR (c.size_bytes >= ${LOW_QUALITY_COVER_MIN_BYTES} AND c.size_bytes * 100 < c.width * c.height * ${Math.round(LOW_QUALITY_COVER_MAX_BYTES_PER_PIXEL * 100)})
            )
            AND (s.status IS NULL OR s.status <> 'upgraded')
            AND (
              substr(t.file_path, 1, 10) = 'youtube://'
              OR lower(t.file_path) LIKE '%.flac'
              OR lower(t.file_path) LIKE '%.mp3'
            )
            AND (
              ${ignoreBackoff ? 1 : 0} = 1
              OR COALESCE(s.attempt_count, 0) <= 0
              OR ${now} - COALESCE(s.last_attempted_at, 0) >= CASE COALESCE(s.attempt_count, 0)
                WHEN 1 THEN ${BACKOFF_STEPS_MS[0]}
                WHEN 2 THEN ${BACKOFF_STEPS_MS[1]}
                WHEN 3 THEN ${BACKOFF_STEPS_MS[2]}
                ELSE ${BACKOFF_STEPS_MS[3]}
              END
            )
          ORDER BY CASE WHEN c.width < c.height THEN c.width ELSE c.height END ASC, COALESCE(s.last_attempted_at, 0) ASC
          LIMIT ${Math.max(limit * 4, 40)}
        `.pipe(
          Effect.flatMap(decodeLowResCandidateRows),
          Effect.orElseSucceed(() => []),
        );

        let checked = 0;
        let upgraded = 0;
        for (const row of rows) {
          if (checked >= limit) break;
          if (!isUpgradeablePath(row.file_path)) continue;
          if (
            !ignoreBackoff &&
            row.attempt_count > 0 &&
            now - row.last_attempted_at < backoffForAttempts(row.attempt_count)
          ) {
            continue;
          }
          checked += 1;
          const ok = yield* upgradeOneTrack(row);
          if (ok) upgraded += 1;
        }
        lastRunAtMs = yield* Clock.currentTimeMillis;
        if (checked > 0) {
          yield* Effect.log("Cover upgrade sweep finished").pipe(
            Effect.annotateLogs({ checked, upgraded }),
          );
        }
        return { checked, upgraded };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            running = false;
          }),
        ),
      );
    });

    const sweepLowResCovers = Effect.fn("CoverUpgrader.sweepLowResCovers")(function* (
      limit = DEFAULT_SWEEP_LIMIT,
      ignoreBackoff = false,
    ) {
      if (!available || limit <= 0 || running) {
        return { checked: 0, upgraded: 0 };
      }
      running = true;
      return yield* runSweepLocked(limit, ignoreBackoff);
    });

    const triggerSweep = Effect.fn("CoverUpgrader.triggerSweep")(function* () {
      if (available && !running) {
        running = true;
        yield* Effect.forkDetach(
          runSweepLocked(MANUAL_SWEEP_LIMIT, true).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("On-demand cover upgrade sweep failed").pipe(
                Effect.annotateLogs({ cause: String(cause) }),
              ),
            ),
          ),
        );
      }
      return yield* queryStatus();
    });

    return CoverUpgrader.of({
      available,
      status: queryStatus,
      sweepLowResCovers,
      triggerSweep,
    });
  }),
);

// @effect-diagnostics globalDate:off globalFetchInEffect:off preferSchemaOverJson:off runEffectInsideEffect:off -- Background and on-demand Soulseek lossless upgrade service calling loopback acquisition/importer and bridging UpgradeManager callbacks into Effect services.
import { type SyncCursor, type Track, TrackId } from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as CoverVariants from "../library/CoverVariants.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import {
  artistAliases,
  cleanSongTitle,
  createLibraryTrackMatcher,
  isVirtualFilePath,
  type LibraryTrackCandidate,
  stripTrailingSoloCredit,
} from "../library/LibraryTrackMatch.ts";
import * as SearchText from "../library/SearchText.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import * as DrainableWorker from "../util/DrainableWorker.ts";
import * as LyricsEnricher from "./LyricsEnricher.ts";
import { cleanupImportedTrackMetadata, fetchRemoteCover } from "./TrackMetadataService.ts";
import {
  type PeerHistory,
  type PeerReputation,
  type UpgradeJob,
  UpgradeManager,
  type UpgradeRequest,
} from "./UpgradeManager.ts";

const NO_MATCH_COOLDOWN_MS = 6 * 60 * 60_000;
const MAX_NO_MATCH_COOLDOWN_MS = 7 * 24 * 60 * 60_000;
const FAILED_COOLDOWN_MS = 60 * 60_000;
const MAX_FAILED_COOLDOWN_MS = 24 * 60 * 60_000;
const DEFAULT_SWEEP_LIMIT = 25;
const ARTIST_QUERY_CHUNK_SIZE = 500;

export const computeTrackUpgradeRetryCooldownMs = (
  status: "no_match" | "failed",
  attemptCount: number,
): number => {
  const exponent = Math.max(0, Math.min(10, Math.floor(attemptCount) - 1));
  const base = status === "no_match" ? NO_MATCH_COOLDOWN_MS : FAILED_COOLDOWN_MS;
  const max = status === "no_match" ? MAX_NO_MATCH_COOLDOWN_MS : MAX_FAILED_COOLDOWN_MS;
  return Math.min(max, base * 2 ** exponent);
};

export const makePeerHistory = (sql: SqlClient.SqlClient): PeerHistory => ({
  load: async () => {
    const rows = await Effect.runPromise(sql<PeerReputation & { readonly username: string }>`
      SELECT username, measured_bytes_per_sec, success_count, failure_count, timeout_count, cooldown_until
      FROM acquisition_peer_reputation
    `);
    return new Map(rows.map((row) => [row.username.toLowerCase(), row]));
  },
  record: async (username, outcome, speed) => {
    const now = Date.now();
    const cooldown =
      outcome === "rejected"
        ? now + 24 * 60 * 60_000
        : outcome === "success"
          ? 0
          : now + FAILED_COOLDOWN_MS;
    // Update counters and the 25% EWMA in one statement across concurrent jobs.
    await Effect.runPromise(sql`
      INSERT INTO acquisition_peer_reputation
        (username, measured_bytes_per_sec, success_count, failure_count, timeout_count, last_seen_at, cooldown_until)
      VALUES (${username}, ${speed ?? null}, ${Number(outcome === "success")},
        ${Number(outcome === "failure" || outcome === "rejected")}, ${Number(outcome === "timeout")}, ${now}, ${cooldown})
      ON CONFLICT(username) DO UPDATE SET
        measured_bytes_per_sec = CASE
          WHEN excluded.measured_bytes_per_sec IS NULL THEN measured_bytes_per_sec
          WHEN measured_bytes_per_sec IS NULL THEN excluded.measured_bytes_per_sec
          ELSE 0.75 * measured_bytes_per_sec + 0.25 * excluded.measured_bytes_per_sec END,
        success_count = success_count + excluded.success_count,
        failure_count = failure_count + excluded.failure_count,
        timeout_count = timeout_count + excluded.timeout_count,
        last_seen_at = excluded.last_seen_at,
        cooldown_until = MAX(cooldown_until, excluded.cooldown_until)
    `);
  },
});

export class LosslessUpgrader extends Context.Service<
  LosslessUpgrader,
  {
    readonly available: boolean;
    readonly start: (req: UpgradeRequest) => UpgradeJob | undefined;
    readonly get: (trackId: string) => UpgradeJob | undefined;
    readonly enqueueSavedTrack: (track: Track) => Effect.Effect<boolean>;
    readonly reconcileSavedOnDemandMatches: () => Effect.Effect<{
      readonly checked: number;
      readonly merged: number;
    }>;
    readonly sweepSavedOnDemand: (limit?: number) => Effect.Effect<{
      readonly checked: number;
      readonly upgraded: number;
      readonly failed?: number;
    }>;
    readonly sweepLibraryAlbums: (limit?: number) => Effect.Effect<{
      readonly checked: number;
      readonly upgraded: number;
      readonly failed?: number;
    }>;
    readonly drain: Effect.Effect<void>;
  }
>()("@grace/server/acquisition/LosslessUpgrader") {}

export const layer = Layer.effect(
  LosslessUpgrader,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const reader = yield* Sqlite.ReadOnlySql;
    const store = yield* LibraryStore.LibraryStore;
    const scanner = yield* LibraryScanner.LibraryScanner;
    const hub = yield* SyncHub.SyncHub;
    const lyricsEnricher = yield* LyricsEnricher.LyricsEnricher;

    const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
    const importBaseUrl = Option.getOrUndefined(config.importUrl ?? Option.none());

    const cooldownUntil = LyricsEnricher.createCooldownTracker();
    const setCooldown = cooldownUntil.set;

    const getPersistedRetryState = Effect.fnUntraced(function* (trackId: string) {
      const rows = yield* sql<{
        readonly attempt_count: number;
        readonly next_retry_at: number;
        readonly status: string;
      }>`
        SELECT attempt_count, next_retry_at, status
        FROM track_upgrade_state
        WHERE track_id = ${trackId}
      `.pipe(Effect.orElseSucceed(() => []));
      return rows[0];
    });

    const recordTrackUpgradeOutcome = Effect.fnUntraced(function* (
      trackId: string,
      status: "no_match" | "failed",
      now: number,
      lastError?: string,
    ) {
      const previous = yield* getPersistedRetryState(trackId);
      const nextAttemptCount = (previous?.attempt_count ?? 0) + 1;
      const cooldownMs = computeTrackUpgradeRetryCooldownMs(status, nextAttemptCount);
      const nextRetryAt = now + cooldownMs;
      setCooldown(trackId, cooldownMs);
      yield* sql`
        INSERT INTO track_upgrade_state (
          track_id, status, attempt_count, last_attempted_at, next_retry_at, last_error
        )
        VALUES (
          ${trackId}, ${status}, ${nextAttemptCount}, ${now}, ${nextRetryAt}, ${lastError ?? null}
        )
        ON CONFLICT(track_id) DO UPDATE SET
          status = excluded.status,
          attempt_count = excluded.attempt_count,
          last_attempted_at = excluded.last_attempted_at,
          next_retry_at = excluded.next_retry_at,
          last_error = excluded.last_error
      `.pipe(
        Effect.asVoid,
        Effect.orElseSucceed(() => undefined),
      );
    });

    const clearTrackUpgradeState = Effect.fnUntraced(function* (trackId: string) {
      cooldownUntil.delete(trackId);
      yield* sql`
        DELETE FROM track_upgrade_state
        WHERE track_id = ${trackId}
      `.pipe(
        Effect.asVoid,
        Effect.orElseSucceed(() => undefined),
      );
    });

    const migrateVirtualTrackToLibrary = Effect.fn("LosslessUpgrader.migrateVirtualTrackToLibrary")(
      function* (virtualTrackId: string, targetTrackId: TrackId, initialCursor?: SyncCursor) {
        let latestCursor = initialCursor;
        let migrated = false;
        if (virtualTrackId.startsWith("od_") && virtualTrackId !== targetTrackId) {
          const virtualId = TrackId.make(virtualTrackId);
          const virtualFile = yield* store
            .getTrackFile(virtualId)
            .pipe(Effect.orElseSucceed(Option.none));
          if (Option.isSome(virtualFile) && virtualFile.value.filePath.startsWith("youtube://")) {
            const swapped = yield* store.transferFavoritesAndRemoveTrack(virtualId, targetTrackId);
            latestCursor = swapped.cursor;
            migrated = true;
            yield* clearTrackUpgradeState(virtualId);
            for (const updated of swapped.updatedFavorites) {
              yield* hub.publishFavorites(updated.userId, updated.trackIds);
            }
            for (const updated of swapped.updatedPlaylists) {
              yield* hub.publishPlaylists(updated.userId, updated.playlists);
            }
            for (const updatedQueue of swapped.updatedQueues) {
              yield* hub.publishQueue(updatedQueue);
            }
          }
        }
        if (latestCursor !== undefined) {
          yield* hub.publishLibrary(latestCursor);
        }
        return { latestCursor, migrated };
      },
    );

    const findExistingLibraryMatch = Effect.fn("LosslessUpgrader.findExistingLibraryMatch")(
      function* (artist: string, title: string, durationMs: number, album?: string) {
        const foldedTitle = SearchText.foldSearchText(title);
        const searchQueries = new Set<string>();
        if (title.trim().length > 0) searchQueries.add(title.trim());
        const cleaned = cleanSongTitle(foldedTitle);
        if (cleaned.length > 0) searchQueries.add(cleaned);
        const soloBase = stripTrailingSoloCredit(foldedTitle);
        if (soloBase !== null) searchQueries.add(soloBase);

        const candidatesById = new Map<TrackId, Track>();
        for (const query of searchQueries) {
          const rows = yield* store.searchTracks(query, 20);
          for (const candidate of rows) {
            if (candidate.id.startsWith("od_")) continue;
            if (candidatesById.has(candidate.id)) continue;
            candidatesById.set(candidate.id, candidate);
          }
        }
        if (candidatesById.size === 0) return null;

        const paths = yield* reader<{ readonly id: string; readonly file_path: string }>`
          SELECT id, file_path FROM tracks WHERE ${reader.in("id", [...candidatesById.keys()])}
        `.pipe(
          Effect.map((rows) => new Map(rows.map((row) => [row.id, row.file_path]))),
          Effect.orElseSucceed(() => undefined),
        );
        const candidates: (LibraryTrackCandidate & { readonly track: Track })[] = [];
        for (const candidate of candidatesById.values()) {
          let filePath = paths?.get(candidate.id);
          if (paths === undefined) {
            const fileOpt = yield* store
              .getTrackFile(candidate.id)
              .pipe(Effect.orElseSucceed(Option.none));
            filePath = Option.isSome(fileOpt) ? fileOpt.value.filePath : undefined;
          }
          if (isVirtualFilePath(filePath)) continue;
          candidates.push({
            id: candidate.id,
            title: candidate.title,
            artist: candidate.artist,
            album: candidate.album,
            durationMs: candidate.durationMs,
            codec: candidate.codec,
            filePath,
            track: candidate,
          });
        }
        if (candidates.length === 0) return null;
        const matcher = createLibraryTrackMatcher(candidates, {
          requireLosslessCodecForSoloFallback: true,
        });
        const matched = matcher.match({
          title,
          artist,
          ...(album !== undefined ? { album } : {}),
          ...(durationMs > 0 ? { durationMs } : {}),
        });
        return matched ? matched.track : null;
      },
    );

    const manager =
      acquisitionBaseUrl !== undefined && importBaseUrl !== undefined
        ? new UpgradeManager(
            acquisitionBaseUrl,
            importBaseUrl,
            async (relativePath, virtualTrackId, artworkUrl) =>
              Effect.runPromise(
                Effect.gen(function* () {
                  const scanResult = yield* scanner.scanPaths([relativePath]);
                  let latestCursor = scanResult.summary.syncCursor;
                  let importedId = scanResult.trackIdsByPath.get(relativePath);
                  if (importedId === undefined) {
                    const importedRow = yield* store.getTrackIndexByFilePath(relativePath);
                    if (Option.isSome(importedRow)) {
                      importedId = importedRow.value.id;
                    }
                  }
                  if (importedId === undefined) {
                    yield* hub.publishLibrary(latestCursor);
                    return null;
                  }

                  // Best-effort automatic compilation cleanup before preserving fallback covers.
                  const cleaned = yield* cleanupImportedTrackMetadata(
                    {
                      store,
                      scanner,
                      acquisitionBaseUrl,
                      importBaseUrl,
                      deferCoverOptimization: config.deferCoverOptimization !== false,
                      coverOptimizationDisabled: config.coverOptimizationDisabled === true,
                    },
                    importedId,
                  );
                  if (cleaned.cleaned && cleaned.cursor !== undefined) {
                    latestCursor = cleaned.cursor;
                  }

                  // Preserve or upgrade artwork when an imported Soulseek FLAC lacks a picture or has a low-res one.
                  if (relativePath.toLowerCase().endsWith(".flac")) {
                    const importedTrackOpt = yield* store
                      .getTrack(importedId)
                      .pipe(Effect.orElseSucceed(Option.none));
                    const importedCoverHash = Option.isSome(importedTrackOpt)
                      ? importedTrackOpt.value.coverHash
                      : undefined;
                    let existingMinPx = 0;
                    let needsCover =
                      Option.isSome(importedTrackOpt) && importedCoverHash === undefined;
                    if (Option.isSome(importedTrackOpt) && importedCoverHash !== undefined) {
                      const metaOpt = yield* store
                        .getCoverMeta(importedCoverHash)
                        .pipe(Effect.orElseSucceed(Option.none));
                      if (
                        Option.isSome(metaOpt) &&
                        metaOpt.value.width !== undefined &&
                        metaOpt.value.height !== undefined
                      ) {
                        existingMinPx = Math.min(metaOpt.value.width, metaOpt.value.height);
                        if (
                          existingMinPx > 0 &&
                          existingMinPx < CoverVariants.LOW_RES_COVER_MIN_PX
                        ) {
                          needsCover = true;
                        }
                      }
                    }

                    if (needsCover) {
                      let fallbackCover: {
                        readonly mimeType: string;
                        readonly data: Uint8Array;
                      } | null = null;
                      const replacingLowRes = importedCoverHash !== undefined;

                      if (replacingLowRes && artworkUrl !== undefined && artworkUrl.length > 0) {
                        fallbackCover = yield* Effect.promise(() =>
                          fetchRemoteCover(acquisitionBaseUrl, artworkUrl, 8_000),
                        );
                      }
                      if (fallbackCover === null && virtualTrackId.startsWith("od_")) {
                        const virtualTrackOpt = yield* store
                          .getTrack(TrackId.make(virtualTrackId))
                          .pipe(Effect.orElseSucceed(Option.none));
                        const virtualCoverHash = Option.isSome(virtualTrackOpt)
                          ? virtualTrackOpt.value.coverHash
                          : undefined;
                        if (virtualCoverHash !== undefined) {
                          const coverOpt = yield* store
                            .getCover(virtualCoverHash)
                            .pipe(Effect.orElseSucceed(Option.none));
                          if (Option.isSome(coverOpt)) {
                            fallbackCover = {
                              mimeType: coverOpt.value.mimeType,
                              data: coverOpt.value.data,
                            };
                          }
                        }
                      }
                      if (
                        fallbackCover === null &&
                        artworkUrl !== undefined &&
                        artworkUrl.length > 0
                      ) {
                        fallbackCover = yield* Effect.promise(() =>
                          fetchRemoteCover(acquisitionBaseUrl, artworkUrl, 8_000),
                        );
                      }
                      if (fallbackCover !== null && replacingLowRes) {
                        const nextDims = CoverVariants.readCoverDimensions(fallbackCover.data);
                        const nextMinPx =
                          nextDims !== undefined ? Math.min(nextDims.width, nextDims.height) : 0;
                        if (
                          nextMinPx < CoverVariants.LOW_RES_COVER_MIN_PX ||
                          nextMinPx <= existingMinPx
                        ) {
                          fallbackCover = null;
                        }
                      }
                      if (fallbackCover !== null) {
                        const coverPayload = fallbackCover;
                        const embedded = yield* Effect.tryPromise({
                          try: async () => {
                            if (replacingLowRes) {
                              const res = await fetch(new URL("/retag", importBaseUrl), {
                                method: "POST",
                                headers: { "content-type": "application/json" },
                                body: JSON.stringify({
                                  relativePath,
                                  cover: {
                                    mimeType: coverPayload.mimeType,
                                    dataBase64: Buffer.from(coverPayload.data).toString("base64"),
                                  },
                                }),
                                signal: AbortSignal.timeout(15_000),
                                redirect: "error",
                              });
                              if (!res.ok) return false;
                              const body = (await res.json()) as { status?: unknown };
                              return body.status === "retagged";
                            }
                            const res = await fetch(new URL("/cover", importBaseUrl), {
                              method: "POST",
                              headers: { "content-type": "application/json" },
                              body: JSON.stringify({
                                relativePath,
                                mimeType: coverPayload.mimeType,
                                dataBase64: Buffer.from(coverPayload.data).toString("base64"),
                              }),
                              signal: AbortSignal.timeout(15_000),
                              redirect: "error",
                            });
                            return res.status === 201;
                          },
                          catch: () => false,
                        }).pipe(Effect.orElseSucceed(() => false));
                        if (embedded) {
                          const rescan = yield* scanner.scanPaths([relativePath]);
                          latestCursor = rescan.summary.syncCursor;
                        }
                      }
                    }
                  }

                  yield* migrateVirtualTrackToLibrary(virtualTrackId, importedId, latestCursor);
                  yield* lyricsEnricher.enqueueTrack(importedId);
                  const track = yield* store.getTrack(importedId);
                  return Option.isSome(track) ? track.value : null;
                }).pipe(Effect.orElseSucceed(() => null)),
              ),
            async (artist, title, durationMs, album) =>
              Effect.runPromise(
                findExistingLibraryMatch(artist, title, durationMs, album).pipe(
                  Effect.orElseSucceed(() => null),
                ),
              ),
            {
              peers: makePeerHistory(sql),
              albumConcurrency: config.albumUpgradeConcurrency,
              onExistingLibraryMatch: async (existingTrack, virtualTrackId) =>
                Effect.runPromise(
                  Effect.gen(function* () {
                    yield* migrateVirtualTrackToLibrary(virtualTrackId, existingTrack.id);
                    const refreshed = yield* store
                      .getTrack(existingTrack.id)
                      .pipe(Effect.orElseSucceed(Option.none));
                    return Option.isSome(refreshed) ? refreshed.value : existingTrack;
                  }).pipe(Effect.orElseSucceed(() => existingTrack)),
                ),
            },
          )
        : undefined;
    if (manager !== undefined) {
      yield* Effect.addFinalizer(() => Effect.sync(() => manager.shutdown()));
    }

    const upgradeSavedTrack = Effect.fn("LosslessUpgrader.upgradeSavedTrack")(function* (
      track: Track,
    ) {
      if (manager === undefined) return false;
      const now = yield* Clock.currentTimeMillis;
      const until = cooldownUntil.get(track.id);
      if (until !== undefined && now < until) {
        return false;
      }
      const persisted = yield* getPersistedRetryState(track.id);
      if (
        persisted !== undefined &&
        persisted.status !== "upgraded" &&
        now < persisted.next_retry_at
      ) {
        setCooldown(track.id, persisted.next_retry_at - now);
        return false;
      }
      const job = yield* Effect.tryPromise({
        try: () =>
          manager.startAndWait({
            trackId: track.id,
            artist: track.artist,
            title: track.title,
            album: track.album,
            durationMs: track.durationMs,
          }),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
      const completedAt = yield* Clock.currentTimeMillis;
      if (job === null) {
        yield* recordTrackUpgradeOutcome(track.id, "failed", completedAt, "upgrade request failed");
        return false;
      }
      if (job.status === "ready") {
        yield* clearTrackUpgradeState(track.id);
        return true;
      }
      if (job.status === "no_match") {
        yield* recordTrackUpgradeOutcome(track.id, "no_match", completedAt, job.error);
      } else if (job.status === "failed") {
        yield* recordTrackUpgradeOutcome(track.id, "failed", completedAt, job.error);
      }
      return false;
    });

    const worker = yield* DrainableWorker.makeDrainableWorker((trackId: TrackId) =>
      Effect.gen(function* () {
        const trackOpt = yield* store.getTrack(trackId).pipe(Effect.orElseSucceed(Option.none));
        if (Option.isNone(trackOpt)) return;
        const fileOpt = yield* store.getTrackFile(trackId).pipe(Effect.orElseSucceed(Option.none));
        if (Option.isNone(fileOpt) || !fileOpt.value.filePath.startsWith("youtube://")) return;
        yield* upgradeSavedTrack(trackOpt.value);
      }).pipe(Effect.asVoid, Effect.ignoreCause),
    );

    const enqueueSavedTrack = (track: Track): Effect.Effect<boolean> => {
      if (manager === undefined || !track.id.startsWith("od_")) {
        return Effect.succeed(false);
      }
      const until = cooldownUntil.get(track.id);
      if (until !== undefined && Date.now() < until) {
        return Effect.succeed(false);
      }
      return worker.enqueue(track.id);
    };

    const reconcileSavedOnDemandMatches = Effect.fn(
      "LosslessUpgrader.reconcileSavedOnDemandMatches",
    )(
      function* () {
        const virtualRows = yield* sql<{
          readonly id: string;
          readonly title: string;
          readonly artist: string;
          readonly album: string;
          readonly duration_ms: number;
        }>`
        SELECT id, title, artist, album, duration_ms
        FROM tracks
        WHERE id LIKE 'od_%' AND file_path LIKE 'youtube://%'
        ORDER BY id
      `;
        if (virtualRows.length === 0) return { checked: 0, merged: 0 };

        const wantedAliases = new Set<string>();
        for (const virtualRow of virtualRows) {
          for (const alias of artistAliases(virtualRow.artist)) {
            wantedAliases.add(alias);
          }
        }

        const hasLocalTrack = () =>
          sql<{ readonly found: number }>`
            SELECT 1 AS found
            FROM tracks
            WHERE id NOT LIKE 'od_%' AND file_path NOT LIKE '%://%'
            LIMIT 1
          `.pipe(Effect.map((rows) => rows.length > 0));

        const matchingArtists: string[] = [];
        if (wantedAliases.size > 0) {
          const artistRows = yield* sql<{ readonly artist: string }>`
            SELECT DISTINCT artist FROM tracks
          `;
          for (const row of artistRows) {
            if (artistAliases(row.artist).some((alias) => wantedAliases.has(alias))) {
              matchingArtists.push(row.artist);
            }
          }
        }

        if (matchingArtists.length === 0) {
          return (yield* hasLocalTrack())
            ? { checked: virtualRows.length, merged: 0 }
            : { checked: 0, merged: 0 };
        }

        type LocalCandidateRow = {
          readonly id: string;
          readonly title: string;
          readonly artist: string;
          readonly album: string;
          readonly duration_ms: number;
          readonly codec: string;
          readonly file_path: string;
        };

        const localRows: LocalCandidateRow[] = [];
        for (let offset = 0; offset < matchingArtists.length; offset += ARTIST_QUERY_CHUNK_SIZE) {
          const chunk = matchingArtists.slice(offset, offset + ARTIST_QUERY_CHUNK_SIZE);
          const placeholders = chunk.map(() => "?").join(", ");
          const chunkRows = yield* sql.unsafe<LocalCandidateRow>(
            `SELECT id, title, artist, album, duration_ms, codec, file_path
             FROM tracks
             WHERE artist IN (${placeholders}) AND id NOT LIKE 'od_%' AND file_path NOT LIKE '%://%'
             ORDER BY id`,
            chunk,
          );
          for (const row of chunkRows) localRows.push(row);
        }

        if (localRows.length === 0) {
          return (yield* hasLocalTrack())
            ? { checked: virtualRows.length, merged: 0 }
            : { checked: 0, merged: 0 };
        }

        if (matchingArtists.length > ARTIST_QUERY_CHUNK_SIZE) {
          localRows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        }

        const matcher = createLibraryTrackMatcher(
          localRows.map((row) => ({
            id: row.id,
            title: row.title,
            artist: row.artist,
            album: row.album,
            durationMs: row.duration_ms,
            codec: row.codec,
            filePath: row.file_path,
          })),
          { requireLosslessCodecForSoloFallback: true },
        );

        let merged = 0;
        for (const virtualRow of virtualRows) {
          const matched = matcher.match({
            title: virtualRow.title,
            artist: virtualRow.artist,
            album: virtualRow.album,
            ...(virtualRow.duration_ms > 0 ? { durationMs: virtualRow.duration_ms } : {}),
          });
          if (matched === undefined) continue;
          const result = yield* migrateVirtualTrackToLibrary(
            virtualRow.id,
            TrackId.make(matched.id),
          ).pipe(Effect.orElseSucceed(() => ({ latestCursor: undefined, migrated: false })));
          if (result.migrated) merged += 1;
        }

        if (merged > 0) {
          yield* Effect.log("Reconciled saved on-demand tracks against existing library").pipe(
            Effect.annotateLogs({ checked: virtualRows.length, merged }),
          );
        }
        return { checked: virtualRows.length, merged };
      },
      Effect.orElseSucceed(() => ({ checked: 0, merged: 0 })),
    );

    const sweepSavedOnDemand = Effect.fn("LosslessUpgrader.sweepSavedOnDemand")(function* (
      limit = DEFAULT_SWEEP_LIMIT,
    ) {
      const reconciled = yield* reconcileSavedOnDemandMatches();
      if (manager === undefined || limit <= 0) {
        return { checked: reconciled.merged, upgraded: reconciled.merged };
      }
      const now = yield* Clock.currentTimeMillis;
      const candidateResult = yield* sql<{ readonly id: string }>`
        WITH candidates AS MATERIALIZED (
          SELECT
            t.id,
            t.updated_at_ms,
            s.track_id AS state_track_id,
            s.last_attempted_at,
            (SELECT MAX(f.created_at_ms) FROM favorite_tracks f WHERE f.track_id = t.id) AS fav_at,
            (SELECT MAX(pe.played_at_ms) FROM play_events pe WHERE pe.track_id = t.id AND pe.track_id IS NOT NULL) AS played_at
          FROM tracks t
          LEFT JOIN track_upgrade_state s ON s.track_id = t.id
          WHERE t.id LIKE 'od_%'
            AND t.file_path LIKE 'youtube://%'
            AND (s.track_id IS NULL OR (s.status <> 'upgraded' AND s.next_retry_at <= ${now}))
        )
        SELECT id
        FROM candidates
        ORDER BY
          CASE WHEN fav_at IS NOT NULL THEN 0 ELSE 1 END ASC,
          CASE WHEN played_at IS NOT NULL THEN 0 ELSE 1 END ASC,
          CASE WHEN state_track_id IS NULL THEN 0 ELSE 1 END ASC,
          COALESCE(played_at, 0) DESC,
          COALESCE(fav_at, 0) DESC,
          COALESCE(last_attempted_at, 0) ASC,
          updated_at_ms DESC,
          id ASC
        LIMIT ${limit}
      `.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("LosslessUpgrader sweep could not query eligible tracks").pipe(
            Effect.annotateLogs({
              error: error instanceof Error ? error.message : "Unknown error",
            }),
          ),
        ),
        Effect.option,
      );
      if (Option.isNone(candidateResult)) {
        return { checked: reconciled.merged, upgraded: reconciled.merged, failed: 1 };
      }
      let checked = reconciled.merged;
      let upgraded = reconciled.merged;
      for (const candidate of candidateResult.value) {
        const until = cooldownUntil.get(candidate.id);
        if (until !== undefined && now < until) continue;
        const trackOpt = yield* store
          .getTrack(TrackId.make(candidate.id))
          .pipe(Effect.orElseSucceed(Option.none));
        if (Option.isNone(trackOpt)) continue;
        checked += 1;
        const ok = yield* upgradeSavedTrack(trackOpt.value);
        if (ok) upgraded += 1;
      }
      if (checked > 0) {
        yield* Effect.log("Background lossless upgrade sweep finished").pipe(
          Effect.annotateLogs({ checked, upgraded, reconciled: reconciled.merged }),
        );
      }
      return { checked, upgraded };
    });

    const sweepLibraryAlbums = Effect.fn("LosslessUpgrader.sweepLibraryAlbums")(
      function* (limit = 1) {
        if (!manager || limit <= 0) return { checked: 0, upgraded: 0 };
        const now = yield* Clock.currentTimeMillis;
        const albums = yield* sql<{
          readonly artist: string;
          readonly album: string;
          readonly album_key: string;
        }>`
        WITH eligible AS (
          SELECT artist, album, json_array(artist, album) AS album_key, MIN(updated_at_ms) AS oldest
          FROM tracks
          WHERE file_path NOT LIKE '%://%' AND codec NOT IN ('flac', 'wav', 'alac')
          GROUP BY artist, album
        )
        SELECT e.artist, e.album, e.album_key FROM eligible e
        LEFT JOIN album_upgrade_state s ON s.album_key = e.album_key
        WHERE s.status IS NULL OR (s.status <> 'upgraded' AND
          (s.last_attempted_at IS NULL OR s.last_attempted_at <= ${now - NO_MATCH_COOLDOWN_MS}))
        ORDER BY s.last_attempted_at ASC, e.oldest ASC, e.album_key ASC
        LIMIT ${limit}
      `;
        let upgraded = 0;
        let pendingReadyJobs = 0;
        let fullScanRequired = false;
        const changedPaths = new Set<string>();
        for (const { artist, album, album_key: key } of albums) {
          const rows = yield* sql<{
            readonly id: string;
            readonly title: string;
            readonly duration_ms: number;
            readonly file_path: string;
            readonly codec: string;
          }>`
          SELECT id, title, duration_ms, file_path, codec FROM tracks
          WHERE artist = ${artist} AND album = ${album} AND file_path NOT LIKE '%://%'
          ORDER BY disc_number, track_number, title
        `;
          const originalPathsById = new Map(rows.map((row) => [row.id, row.file_path]));
          const tracks = rows
            .filter((row) => !["flac", "wav", "alac"].includes(row.codec))
            .map((row) => ({
              filePath: row.file_path,
              request: {
                trackId: row.id,
                artist,
                album,
                title: row.title,
                durationMs: row.duration_ms,
              },
            }));
          if (!tracks.length) continue;
          const attemptedAt = yield* Clock.currentTimeMillis;
          yield* sql`
          INSERT INTO album_upgrade_state (album_key, artist, album, last_attempted_at, attempt_count)
          VALUES (${key}, ${artist}, ${album}, ${attemptedAt}, 1)
          ON CONFLICT(album_key) DO UPDATE SET status = 'pending', last_attempted_at = excluded.last_attempted_at,
            attempt_count = attempt_count + 1, notes = NULL
        `;
          const jobs = yield* Effect.tryPromise({
            try: () =>
              manager.upgradeAlbum(
                tracks,
                rows.map((row) => row.title),
              ),
            catch: () => null,
          }).pipe(Effect.orElseSucceed(() => []));
          const ready = jobs.filter((job) => job.status === "ready");
          const complete =
            ready.length === tracks.length && ready.every((job) => job.verifiedLossless);
          const status = complete
            ? "upgraded"
            : ready.length
              ? "pending"
              : jobs.some((job) => job.verifiedQualityScore !== undefined)
                ? "skipped_better"
                : "exhausted";
          const best = Math.max(0, ...jobs.map((job) => job.verifiedQualityScore ?? 0));
          const notes =
            jobs.find((job) => job.status !== "ready")?.error ??
            (jobs.length
              ? `${ready.length} of ${tracks.length} tracks improved`
              : "Album search unavailable");
          yield* sql`
          UPDATE album_upgrade_state SET status = ${status}, best_quality_score = MAX(best_quality_score, ${best}),
            notes = ${notes} WHERE album_key = ${key}
        `;
          if (ready.length > 0) {
            upgraded += ready.length;
            pendingReadyJobs += ready.length;
            for (const job of ready) {
              const originalPath = originalPathsById.get(job.trackId);
              const importedPath = job.relativePath;
              if (
                originalPath === undefined ||
                originalPath.length === 0 ||
                importedPath === undefined ||
                importedPath.length === 0
              ) {
                fullScanRequired = true;
                continue;
              }
              changedPaths.add(originalPath);
              changedPaths.add(importedPath);
            }
          }
        }
        if (pendingReadyJobs > 0) {
          if (fullScanRequired || changedPaths.size === 0) {
            const summary = yield* scanner.scanNow();
            yield* hub.publishLibrary(summary.syncCursor);
          } else {
            const scanResult = yield* scanner.scanPaths([...changedPaths]);
            yield* hub.publishLibrary(scanResult.summary.syncCursor);
          }
        }
        return { checked: albums.length, upgraded };
      },
      Effect.tapError((error) =>
        Effect.logWarning("Library album upgrade sweep failed").pipe(
          Effect.annotateLogs({
            error: error instanceof Error ? error.message : "Unknown error",
          }),
        ),
      ),
      Effect.orElseSucceed(() => ({ checked: 0, upgraded: 0, failed: 1 })),
    );

    return {
      available: manager !== undefined,
      start: (req) => {
        if (manager === undefined) return undefined;
        cooldownUntil.delete(req.trackId);
        return manager.start(req);
      },
      get: (trackId) => manager?.get(trackId),
      enqueueSavedTrack,
      reconcileSavedOnDemandMatches,
      sweepSavedOnDemand,
      sweepLibraryAlbums,
      drain: worker.drain,
    };
  }),
);

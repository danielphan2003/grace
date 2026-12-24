// @effect-diagnostics globalDate:off globalFetchInEffect:off preferSchemaOverJson:off runEffectInsideEffect:off -- Background and on-demand Soulseek lossless upgrade service calling loopback acquisition/importer and bridging UpgradeManager callbacks into Effect services.
import { type Track, TrackId } from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import * as DrainableWorker from "../util/DrainableWorker.ts";
import * as LyricsEnricher from "./LyricsEnricher.ts";
import { cleanupImportedTrackMetadata } from "./TrackMetadataService.ts";
import {
  type PeerHistory,
  type PeerReputation,
  type UpgradeJob,
  UpgradeManager,
  type UpgradeRequest,
} from "./UpgradeManager.ts";

const NO_MATCH_COOLDOWN_MS = 6 * 60 * 60_000;
const FAILED_COOLDOWN_MS = 60 * 60_000;
const DEFAULT_SWEEP_LIMIT = 10;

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

const normalizeText = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export class LosslessUpgrader extends Context.Service<
  LosslessUpgrader,
  {
    readonly available: boolean;
    readonly start: (req: UpgradeRequest) => UpgradeJob | undefined;
    readonly get: (trackId: string) => UpgradeJob | undefined;
    readonly enqueueSavedTrack: (track: Track) => Effect.Effect<boolean>;
    readonly sweepSavedOnDemand: (
      limit?: number,
    ) => Effect.Effect<{ readonly checked: number; readonly upgraded: number }>;
    readonly sweepLibraryAlbums: (
      limit?: number,
    ) => Effect.Effect<{ readonly checked: number; readonly upgraded: number }>;
    readonly drain: Effect.Effect<void>;
  }
>()("@grace/server/acquisition/LosslessUpgrader") {}

export const layer = Layer.effect(
  LosslessUpgrader,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const store = yield* LibraryStore.LibraryStore;
    const scanner = yield* LibraryScanner.LibraryScanner;
    const hub = yield* SyncHub.SyncHub;
    const lyricsEnricher = yield* LyricsEnricher.LyricsEnricher;

    const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
    const importBaseUrl = Option.getOrUndefined(config.importUrl ?? Option.none());

    const cooldownUntil = new Map<string, number>();

    const setCooldown = (trackId: string, ms: number): void => {
      cooldownUntil.set(trackId, Date.now() + ms);
      if (cooldownUntil.size > 4_096) {
        const oldest = cooldownUntil.keys().next().value;
        if (oldest !== undefined) cooldownUntil.delete(oldest);
      }
    };

    const manager =
      acquisitionBaseUrl !== undefined && importBaseUrl !== undefined
        ? new UpgradeManager(
            acquisitionBaseUrl,
            importBaseUrl,
            async (relativePath, virtualTrackId, artworkUrl) =>
              Effect.runPromise(
                Effect.gen(function* () {
                  const summary = yield* scanner.scanNow();
                  let latestCursor = summary.syncCursor;
                  const index = yield* store.listTrackIndex();
                  const imported = index.find((entry) => entry.filePath === relativePath);
                  if (imported === undefined) {
                    yield* hub.publishLibrary(latestCursor);
                    return null;
                  }

                  // Best-effort automatic compilation cleanup before preserving fallback covers.
                  const cleaned = yield* cleanupImportedTrackMetadata(
                    { store, scanner, acquisitionBaseUrl, importBaseUrl },
                    imported.id,
                  );
                  if (cleaned.cleaned && cleaned.cursor !== undefined) {
                    latestCursor = cleaned.cursor;
                  }

                  // Preserve on-demand artwork when an imported Soulseek FLAC lacks an embedded picture.
                  if (relativePath.toLowerCase().endsWith(".flac")) {
                    const importedTrackOpt = yield* store
                      .getTrack(imported.id)
                      .pipe(Effect.orElseSucceed(Option.none));
                    if (
                      Option.isSome(importedTrackOpt) &&
                      importedTrackOpt.value.coverHash === undefined
                    ) {
                      let fallbackCover: {
                        readonly mimeType: string;
                        readonly data: Uint8Array;
                      } | null = null;
                      if (virtualTrackId.startsWith("od_")) {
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
                        fallbackCover = yield* Effect.tryPromise({
                          try: async () => {
                            const res = await fetch(
                              new URL(
                                `/cover?url=${encodeURIComponent(artworkUrl)}`,
                                acquisitionBaseUrl,
                              ),
                              {
                                method: "GET",
                                redirect: "error",
                                signal: AbortSignal.timeout(8_000),
                              },
                            );
                            if (!res.ok) return null;
                            const mimeType = res.headers.get("content-type") ?? "image/jpeg";
                            const data = new Uint8Array(await res.arrayBuffer());
                            return data.byteLength > 0 ? { mimeType, data } : null;
                          },
                          catch: () => null,
                        }).pipe(Effect.orElseSucceed(() => null));
                      }
                      if (fallbackCover !== null) {
                        const coverPayload = fallbackCover;
                        const embedded = yield* Effect.tryPromise({
                          try: async () => {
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
                          const rescan = yield* scanner.scanNow();
                          latestCursor = rescan.syncCursor;
                        }
                      }
                    }
                  }

                  if (virtualTrackId.startsWith("od_")) {
                    const virtualId = TrackId.make(virtualTrackId);
                    const virtualFile = yield* store.getTrackFile(virtualId);
                    if (
                      Option.isSome(virtualFile) &&
                      virtualFile.value.filePath.startsWith("youtube://")
                    ) {
                      const swapped = yield* store.transferFavoritesAndRemoveTrack(
                        virtualId,
                        imported.id,
                      );
                      latestCursor = swapped.cursor;
                      for (const updated of swapped.updatedFavorites) {
                        yield* hub.publishFavorites(updated.userId, updated.trackIds);
                      }
                      for (const updated of swapped.updatedPlaylists) {
                        yield* hub.publishPlaylists(updated.userId, updated.playlists);
                      }
                    }
                  }
                  yield* hub.publishLibrary(latestCursor);
                  yield* lyricsEnricher.enqueueTrack(imported.id);
                  const track = yield* store.getTrack(imported.id);
                  return Option.isSome(track) ? track.value : null;
                }).pipe(Effect.orElseSucceed(() => null)),
              ),
            async (artist, title, durationMs) =>
              Effect.runPromise(
                Effect.gen(function* () {
                  const matches = yield* store.searchTracks(title, 20);
                  const normTitle = normalizeText(title);
                  const normArtist = normalizeText(artist);
                  for (const candidate of matches) {
                    if (candidate.id.startsWith("od_")) continue;
                    if (normalizeText(candidate.title) !== normTitle) continue;
                    const candArtist = normalizeText(candidate.artist);
                    if (
                      normArtist.length > 0 &&
                      !candArtist.includes(normArtist) &&
                      !normArtist.includes(candArtist)
                    ) {
                      continue;
                    }
                    if (
                      durationMs > 0 &&
                      candidate.durationMs > 0 &&
                      Math.abs(candidate.durationMs - durationMs) > 8_000
                    ) {
                      continue;
                    }
                    return candidate;
                  }
                  return null;
                }).pipe(Effect.orElseSucceed(() => null)),
              ),
            { peers: makePeerHistory(sql) },
          )
        : undefined;

    const upgradeSavedTrack = Effect.fn("LosslessUpgrader.upgradeSavedTrack")(function* (
      track: Track,
    ) {
      if (manager === undefined) return false;
      const now = yield* Clock.currentTimeMillis;
      const until = cooldownUntil.get(track.id);
      if (until !== undefined && now < until) {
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
      if (job === null) {
        setCooldown(track.id, FAILED_COOLDOWN_MS);
        return false;
      }
      if (job.status === "ready") {
        cooldownUntil.delete(track.id);
        return true;
      }
      if (job.status === "no_match") {
        setCooldown(track.id, NO_MATCH_COOLDOWN_MS);
      } else if (job.status === "failed") {
        setCooldown(track.id, FAILED_COOLDOWN_MS);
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

    const sweepSavedOnDemand = Effect.fn("LosslessUpgrader.sweepSavedOnDemand")(function* (
      limit = DEFAULT_SWEEP_LIMIT,
    ) {
      if (manager === undefined) return { checked: 0, upgraded: 0 };
      const index = yield* store.listTrackIndex().pipe(Effect.orElseSucceed(() => []));
      const now = yield* Clock.currentTimeMillis;
      let checked = 0;
      let upgraded = 0;
      for (const entry of index) {
        if (checked >= limit) break;
        if (!entry.id.startsWith("od_") || !entry.filePath.startsWith("youtube://")) continue;
        const until = cooldownUntil.get(entry.id);
        if (until !== undefined && now < until) continue;
        const trackOpt = yield* store.getTrack(entry.id).pipe(Effect.orElseSucceed(Option.none));
        if (Option.isNone(trackOpt)) continue;
        checked += 1;
        const ok = yield* upgradeSavedTrack(trackOpt.value);
        if (ok) upgraded += 1;
      }
      if (checked > 0) {
        yield* Effect.log("Background lossless upgrade sweep finished").pipe(
          Effect.annotateLogs({ checked, upgraded }),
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
            const summary = yield* scanner.scanNow();
            yield* hub.publishLibrary(summary.syncCursor);
            upgraded += ready.length;
          }
        }
        return { checked: albums.length, upgraded };
      },
      Effect.tapError(() => Effect.logWarning("Library album upgrade sweep failed")),
      Effect.orElseSucceed(() => ({ checked: 0, upgraded: 0 })),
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
      sweepSavedOnDemand,
      sweepLibraryAlbums,
      drain: worker.drain,
    };
  }),
);

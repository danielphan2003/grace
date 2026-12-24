// @effect-diagnostics globalDate:off globalFetchInEffect:off preferSchemaOverJson:off runEffectInsideEffect:off -- Background and on-demand Soulseek lossless upgrade service calling loopback acquisition/importer and bridging UpgradeManager callbacks into Effect services.
import { type Track, TrackId } from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import * as DrainableWorker from "../util/DrainableWorker.ts";
import * as LyricsEnricher from "./LyricsEnricher.ts";
import { cleanupImportedTrackMetadata } from "./TrackMetadataService.ts";
import { type UpgradeJob, UpgradeManager, type UpgradeRequest } from "./UpgradeManager.ts";

const NO_MATCH_COOLDOWN_MS = 6 * 60 * 60_000;
const FAILED_COOLDOWN_MS = 60 * 60_000;
const DEFAULT_SWEEP_LIMIT = 10;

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
    readonly drain: Effect.Effect<void>;
  }
>()("@grace/server/acquisition/LosslessUpgrader") {}

export const layer = Layer.effect(
  LosslessUpgrader,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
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
      drain: worker.drain,
    };
  }),
);

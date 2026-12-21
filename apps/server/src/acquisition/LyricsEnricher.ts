// @effect-diagnostics globalFetchInEffect:off preferSchemaOverJson:off globalDate:off -- Background and on-demand lyrics enricher calling loopback grace-acquisition and grace-library-importer.
import type { LyricsDocument, TrackId } from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import {
  detectLyricsFormat,
  hasWordTiming,
  isPoisonedPlainLyricsDocument,
  parseLyricsByFormat,
} from "../scanner/LyricsParser.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import * as DrainableWorker from "../util/DrainableWorker.ts";

const MISS_COOLDOWN_MS = 6 * 60 * 60_000;
const ERROR_COOLDOWN_MS = 15 * 60_000;
const UPGRADE_RETRY_MS = 6 * 60 * 60_000;
const BATCH_SPACING_MS = 1_500;
const DEFAULT_BATCH_LIMIT = 12;

interface UpstreamLyricsPayload {
  readonly level?: string;
  readonly format?: string;
  readonly extension?: string | null;
  readonly content?: string | null;
  readonly source?: string | null;
}

const extensionForFormat = (format: string, hinted: string | null | undefined): string => {
  if (hinted === ".ttml" || hinted === ".elrc" || hinted === ".lrc" || hinted === ".txt") {
    return hinted;
  }
  switch (format) {
    case "ttml":
      return ".ttml";
    case "elrc":
      return ".elrc";
    case "lrc":
      return ".lrc";
    default:
      return ".txt";
  }
};

export class LyricsEnricher extends Context.Service<
  LyricsEnricher,
  {
    readonly enrichTrack: (
      trackId: TrackId,
      options?: { readonly force?: boolean },
    ) => Effect.Effect<Option.Option<LyricsDocument>>;
    readonly enqueueTrack: (trackId: TrackId) => Effect.Effect<boolean>;
    readonly enrichMissingBatch: (
      limit?: number,
    ) => Effect.Effect<{ readonly checked: number; readonly enriched: number }>;
    readonly drain: Effect.Effect<void>;
  }
>()("@grace/server/acquisition/LyricsEnricher") {}

export const layer = Layer.effect(
  LyricsEnricher,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const store = yield* LibraryStore.LibraryStore;
    const hub = yield* SyncHub.SyncHub;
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

    const fetchUpstream = (
      artist: string,
      title: string,
      album: string,
      durationMs: number,
    ): Effect.Effect<UpstreamLyricsPayload | null> => {
      if (acquisitionBaseUrl === undefined) return Effect.succeed(null);
      return Effect.tryPromise({
        try: async () => {
          const endpoint = new URL("/lyrics", acquisitionBaseUrl);
          endpoint.searchParams.set("artist", artist);
          endpoint.searchParams.set("title", title);
          endpoint.searchParams.set("album", album);
          if (durationMs > 0) endpoint.searchParams.set("durationMs", String(durationMs));
          const res = await fetch(endpoint, {
            method: "GET",
            redirect: "error",
            signal: AbortSignal.timeout(22_000),
          });
          if (!res.ok) return null;
          return (await res.json()) as UpstreamLyricsPayload;
        },
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
    };

    const persistSidecar = (
      relativePath: string,
      extension: string,
      content: string,
    ): Effect.Effect<boolean> => {
      if (importBaseUrl === undefined || relativePath.startsWith("youtube://")) {
        return Effect.succeed(false);
      }
      return Effect.tryPromise({
        try: async () => {
          const res = await fetch(new URL("/sidecar", importBaseUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ relativePath, extension, content }),
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
          });
          return res.ok;
        },
        catch: () => false,
      }).pipe(Effect.orElseSucceed(() => false));
    };

    const enrichTrack = Effect.fn("LyricsEnricher.enrichTrack")(function* (
      trackId: TrackId,
      options?: { readonly force?: boolean },
    ) {
      if (acquisitionBaseUrl === undefined) return Option.none<LyricsDocument>();
      const now = yield* Clock.currentTimeMillis;
      if (!options?.force) {
        const until = cooldownUntil.get(trackId);
        if (until !== undefined && until > now) {
          return Option.none<LyricsDocument>();
        }
      }

      const foundFile = yield* store.getTrackFile(trackId).pipe(Effect.orElseSucceed(Option.none));
      if (Option.isNone(foundFile)) return Option.none<LyricsDocument>();

      const entry = yield* store.getLyricsEntry(trackId).pipe(Effect.orElseSucceed(Option.none));
      const cached = Option.isSome(entry) ? entry.value : null;
      const isOnDemand = foundFile.value.filePath.startsWith("youtube://");

      if (cached !== null && !isPoisonedPlainLyricsDocument(cached.doc)) {
        if (hasWordTiming(cached.doc)) {
          return Option.some(cached.doc);
        }
        const staleUpgrade =
          isOnDemand &&
          (cached.sourceMtimeMs === foundFile.value.mtimeMs ||
            now - cached.sourceMtimeMs >= UPGRADE_RETRY_MS);
        if (!staleUpgrade && !options?.force) {
          return Option.some(cached.doc);
        }
      }

      const t = foundFile.value.track;
      const upstream = yield* fetchUpstream(t.artist, t.title, t.album, t.durationMs);
      if (upstream === null) {
        setCooldown(trackId, ERROR_COOLDOWN_MS);
        return cached !== null && !isPoisonedPlainLyricsDocument(cached.doc)
          ? Option.some(cached.doc)
          : Option.none<LyricsDocument>();
      }
      if (typeof upstream.content !== "string" || upstream.content.trim().length === 0) {
        setCooldown(trackId, MISS_COOLDOWN_MS);
        return cached !== null && !isPoisonedPlainLyricsDocument(cached.doc)
          ? Option.some(cached.doc)
          : Option.none<LyricsDocument>();
      }

      const format = detectLyricsFormat(
        upstream.content,
        upstream.format ?? upstream.extension ?? undefined,
      );
      const parsed = parseLyricsByFormat(trackId, format, upstream.content, {
        title: t.title,
        artist: t.artist,
      });
      if (parsed.lines.length === 0) {
        setCooldown(trackId, MISS_COOLDOWN_MS);
        return cached !== null && !isPoisonedPlainLyricsDocument(cached.doc)
          ? Option.some(cached.doc)
          : Option.none<LyricsDocument>();
      }

      // Never downgrade existing synced lyrics to plain text during an upgrade attempt.
      if (
        cached !== null &&
        !isPoisonedPlainLyricsDocument(cached.doc) &&
        !hasWordTiming(parsed) &&
        cached.doc.format !== "plain" &&
        parsed.format === "plain"
      ) {
        yield* store.upsertLyrics(cached.doc, now).pipe(Effect.orElseSucceed(() => undefined));
        return Option.some(cached.doc);
      }

      const ext = extensionForFormat(parsed.format, upstream.extension);
      if (!isOnDemand) {
        yield* persistSidecar(foundFile.value.filePath, ext, upstream.content);
      }
      const cursor = yield* store
        .upsertLyricsAndMarkTrack(parsed, now)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (cursor !== undefined) {
        yield* hub.publishLibrary(cursor);
      }
      cooldownUntil.delete(trackId);
      return Option.some(parsed);
    });

    const worker = yield* DrainableWorker.makeDrainableWorker((trackId: TrackId) =>
      enrichTrack(trackId).pipe(Effect.asVoid, Effect.ignoreCause),
    );

    const enrichMissingBatch = Effect.fn("LyricsEnricher.enrichMissingBatch")(function* (
      limit = DEFAULT_BATCH_LIMIT,
    ) {
      if (acquisitionBaseUrl === undefined) {
        return { checked: 0, enriched: 0 };
      }
      const missing = yield* store
        .listTracksMissingLyrics(Math.max(limit * 3, limit))
        .pipe(Effect.orElseSucceed(() => []));
      const now = yield* Clock.currentTimeMillis;
      let checked = 0;
      let enriched = 0;
      for (const item of missing) {
        if (checked >= limit) break;
        const until = cooldownUntil.get(item.track.id);
        if (until !== undefined && until > now) continue;
        if (checked > 0) {
          yield* Effect.sleep(Duration.millis(BATCH_SPACING_MS));
        }
        checked += 1;
        const result = yield* enrichTrack(item.track.id);
        if (Option.isSome(result)) enriched += 1;
      }
      if (checked > 0) {
        yield* Effect.log("Background lyrics enrichment batch finished").pipe(
          Effect.annotateLogs({ checked, enriched }),
        );
      }
      return { checked, enriched };
    });

    return LyricsEnricher.of({
      enrichTrack,
      enqueueTrack: worker.enqueue,
      enrichMissingBatch,
      drain: worker.drain,
    });
  }),
);

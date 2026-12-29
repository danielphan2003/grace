// @effect-diagnostics globalFetchInEffect:off preferSchemaOverJson:off globalDate:off -- Background and on-demand lyrics enricher calling loopback grace-acquisition and grace-library-importer.
import type { LyricsDocument, TrackId } from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import {
  backfillMissingRomanizations,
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
const DEFAULT_BATCH_LIMIT = 12;
const DEFAULT_BATCH_CONCURRENCY = 4;
const MAX_BATCH_CONCURRENCY = 8;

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

export const createCooldownTracker = (maxEntries = 4_096) => {
  const cooldownUntil = new Map<string, number>();
  return {
    get: (trackId: string): number | undefined => cooldownUntil.get(trackId),
    set: (trackId: string, ms: number, now = Date.now()): void => {
      cooldownUntil.set(trackId, now + ms);
      if (cooldownUntil.size > maxEntries) {
        const oldest = cooldownUntil.keys().next().value;
        if (oldest !== undefined) cooldownUntil.delete(oldest);
      }
    },
    activeIds: (now: number): ReadonlyArray<TrackId> => {
      const active: Array<TrackId> = [];
      for (const [trackId, until] of cooldownUntil) {
        if (until > now) active.push(trackId as TrackId);
        else cooldownUntil.delete(trackId);
      }
      return active;
    },
    delete: (trackId: string): void => {
      cooldownUntil.delete(trackId);
    },
  };
};

interface EnrichTrackOptions {
  readonly force?: boolean;
  readonly foundFile?: Option.Option<LibraryStore.TrackFileRecord>;
}

export class LyricsEnricher extends Context.Service<
  LyricsEnricher,
  {
    readonly enrichTrack: (
      trackId: TrackId,
      options?: EnrichTrackOptions,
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
    const configuredConcurrency = config.lyricsEnrichConcurrency;
    const batchConcurrency =
      configuredConcurrency === undefined || !Number.isFinite(configuredConcurrency)
        ? DEFAULT_BATCH_CONCURRENCY
        : Math.max(1, Math.min(Math.floor(configuredConcurrency), MAX_BATCH_CONCURRENCY));

    const cooldownUntil = createCooldownTracker();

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
            signal: AbortSignal.timeout(8_000),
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
    ): Effect.Effect<"written" | "skipped_higher_tier" | "failed" | "not_needed"> => {
      if (importBaseUrl === undefined || relativePath.startsWith("youtube://")) {
        return Effect.succeed("not_needed");
      }
      return Effect.promise(async () => {
        try {
          const res = await fetch(new URL("/sidecar", importBaseUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ relativePath, extension, content }),
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) return "failed";
          const payload = (await res.json().catch(() => null)) as { status?: unknown } | null;
          if (payload?.status === "skipped_higher_tier") return "skipped_higher_tier";
          return payload?.status === "written" || res.status === 201 ? "written" : "failed";
        } catch {
          return "failed";
        }
      });
    };

    const enrichTrack = Effect.fn("LyricsEnricher.enrichTrack")(function* (
      trackId: TrackId,
      options?: EnrichTrackOptions,
    ) {
      if (acquisitionBaseUrl === undefined) return Option.none<LyricsDocument>();
      const now = yield* Clock.currentTimeMillis;
      if (!options?.force) {
        const until = cooldownUntil.get(trackId);
        if (until !== undefined && until > now) {
          return Option.none<LyricsDocument>();
        }
      }

      const foundFile =
        options?.foundFile ??
        (yield* store.getTrackFile(trackId).pipe(Effect.orElseSucceed(Option.none)));
      if (Option.isNone(foundFile)) return Option.none<LyricsDocument>();

      const entry = yield* store.getLyricsEntry(trackId).pipe(Effect.orElseSucceed(Option.none));
      const cached = Option.isSome(entry) ? entry.value : null;
      const usableCached =
        cached !== null && !isPoisonedPlainLyricsDocument(cached.doc) ? cached.doc : null;
      const isOnDemand = foundFile.value.filePath.startsWith("youtube://");

      if (usableCached !== null) {
        const backfilled = backfillMissingRomanizations(usableCached);
        const currentCached = backfilled ?? usableCached;
        if (backfilled !== null) {
          yield* store.upsertLyrics(backfilled, now).pipe(Effect.orElseSucceed(() => undefined));
        }
        if (hasWordTiming(currentCached)) {
          return Option.some(currentCached);
        }
        const staleUpgrade =
          cached !== null &&
          isOnDemand &&
          (cached.sourceMtimeMs === foundFile.value.mtimeMs ||
            now - cached.sourceMtimeMs >= UPGRADE_RETRY_MS);
        if (!staleUpgrade && !options?.force) {
          return Option.some(currentCached);
        }
      }

      const t = foundFile.value.track;
      const upstream = yield* fetchUpstream(t.artist, t.title, t.album, t.durationMs);
      if (upstream === null) {
        cooldownUntil.set(trackId, ERROR_COOLDOWN_MS, now);
        return usableCached !== null ? Option.some(usableCached) : Option.none<LyricsDocument>();
      }
      if (typeof upstream.content !== "string" || upstream.content.trim().length === 0) {
        cooldownUntil.set(trackId, MISS_COOLDOWN_MS, now);
        return usableCached !== null ? Option.some(usableCached) : Option.none<LyricsDocument>();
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
        cooldownUntil.set(trackId, MISS_COOLDOWN_MS, now);
        return usableCached !== null ? Option.some(usableCached) : Option.none<LyricsDocument>();
      }

      // Never downgrade existing synced lyrics to plain text during an upgrade attempt.
      if (usableCached !== null && usableCached.format !== "plain" && parsed.format === "plain") {
        yield* store.upsertLyrics(usableCached, now).pipe(Effect.orElseSucceed(() => undefined));
        return Option.some(usableCached);
      }

      const ext = extensionForFormat(parsed.format, upstream.extension);
      if (!isOnDemand) {
        const sidecarResult = yield* persistSidecar(
          foundFile.value.filePath,
          ext,
          upstream.content,
        );
        if (sidecarResult === "failed") {
          yield* Effect.logWarning("Lyrics sidecar write failed").pipe(
            Effect.annotateLogs({ trackId }),
          );
        } else if (sidecarResult === "skipped_higher_tier") {
          yield* Effect.log("Lyrics sidecar skipped in favor of higher-tier sidecar").pipe(
            Effect.annotateLogs({ trackId }),
          );
        }
      }
      const persistedCursor = yield* store
        .upsertLyricsAndMarkTrack(parsed, now)
        .pipe(Effect.option);
      if (Option.isNone(persistedCursor)) {
        cooldownUntil.set(trackId, ERROR_COOLDOWN_MS, now);
        yield* Effect.logWarning("Lyrics enrichment persistence failed").pipe(
          Effect.annotateLogs({ trackId }),
        );
        return Option.none<LyricsDocument>();
      }
      yield* hub.publishLibrary(persistedCursor.value);
      cooldownUntil.delete(trackId);
      return Option.some(parsed);
    });

    const worker = yield* DrainableWorker.makeDrainableWorker((trackId: TrackId) =>
      enrichTrack(trackId).pipe(Effect.asVoid, Effect.ignoreCause),
    );

    const enrichMissingBatch = Effect.fn("LyricsEnricher.enrichMissingBatch")(function* (
      limit = DEFAULT_BATCH_LIMIT,
    ) {
      if (acquisitionBaseUrl === undefined || limit <= 0) {
        return { checked: 0, enriched: 0 };
      }
      const now = yield* Clock.currentTimeMillis;
      const missing = yield* store
        .listTracksMissingLyrics(limit, { excludeTrackIds: cooldownUntil.activeIds(now) })
        .pipe(Effect.orElseSucceed(() => []));
      const checked = missing.length;
      if (checked === 0) return { checked: 0, enriched: 0 };
      const results = yield* Effect.all(
        missing.map((item) => enrichTrack(item.track.id)),
        { concurrency: batchConcurrency },
      );
      const enriched = results.reduce(
        (total, result) => total + (Option.isSome(result) ? 1 : 0),
        0,
      );
      yield* Effect.log("Background lyrics enrichment batch finished").pipe(
        Effect.annotateLogs({ checked, enriched }),
      );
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

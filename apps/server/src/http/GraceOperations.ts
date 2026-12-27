// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off preferSchemaOverJson:off -- Shared server operations call local acquisition bridges and generate memory identifiers.
import * as NodeCrypto from "node:crypto";

import {
  AlbumMetadataResponse,
  ApplyTrackLyricsResponse,
  type ApplyTrackLyricsRequest,
  type ApplyTrackMetadataRequest,
  ArtistDetailResponse,
  type ArtistDiscographyRelease,
  type ArtistTopSong,
  type CreateMusicMemoryInput,
  type DiscoveryLyricsResponse,
  LibraryStats,
  type ListeningHistoryEntry,
  LyricsCandidate,
  LyricsDocument,
  MetadataCandidate,
  MemoryId,
  type MusicMemory,
  MusicMemoriesResponse,
  MusicMemory as MusicMemorySchema,
  type MutationEnvelope,
  type OnDemandUpgradeJobResponse,
  type ProviderEnvironmentUpdate,
  type RecordPlayInput,
  type SaveOnDemandResponse,
  type SimilarArtistSummary,
  Track,
  TrackId,
  type TrackLyricsCandidatesRequest,
  TrackLyricsCandidatesResponse,
  type TrackMetadataCandidatesRequest,
  TrackMetadataCandidatesResponse,
  TrackSearchResponse,
  type UpdatePlaybackQueueInput,
  type UpdatePlaybackStateInput,
  type UserId,
  type UserIdentity,
} from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as CoverUpgrader from "../acquisition/CoverUpgrader.ts";
import * as LosslessUpgrader from "../acquisition/LosslessUpgrader.ts";
import * as LyricsEnricher from "../acquisition/LyricsEnricher.ts";
import { detectCompilation } from "../acquisition/MetadataResolver.ts";
import {
  applyTrackMetadataToLibrary,
  buildYoutubeThumbnailCandidate,
  extractYoutubeVideoId,
  fetchRemoteCover,
  fetchYoutubeThumbnailCover,
} from "../acquisition/TrackMetadataService.ts";
import * as AuthService from "../auth/AuthService.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as AudioMuseClient from "../library/AudioMuseClient.ts";
import * as CoverStorage from "../library/CoverStorage.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as ProviderSettings from "../library/ProviderSettings.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import {
  backfillMissingRomanizations,
  detectLyricsFormat,
  isPoisonedPlainLyricsDocument,
  parseLyricsByFormat,
} from "../scanner/LyricsParser.ts";
import * as SyncHub from "../sync/SyncHub.ts";

export class OperationBadRequestError extends Schema.TaggedError<OperationBadRequestError>()(
  "GraceOperationBadRequestError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export class OperationNotFoundError extends Schema.TaggedError<OperationNotFoundError>()(
  "GraceOperationNotFoundError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export class OperationUnprocessableError extends Schema.TaggedError<OperationUnprocessableError>()(
  "GraceOperationUnprocessableError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export class OperationUnavailableError extends Schema.TaggedError<OperationUnavailableError>()(
  "GraceOperationUnavailableError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export class OperationBadGatewayError extends Schema.TaggedError<OperationBadGatewayError>()(
  "GraceOperationBadGatewayError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export class OperationUpstreamResponseError extends Schema.TaggedError<OperationUpstreamResponseError>()(
  "GraceOperationUpstreamResponseError",
  {
    status: Schema.Int,
    payload: Schema.Unknown,
  },
) {
  override get message(): string {
    return "Provider request failed.";
  }
}

export const isOperationBadRequestError = Schema.is(OperationBadRequestError);
export const isOperationNotFoundError = Schema.is(OperationNotFoundError);
export const isOperationUnprocessableError = Schema.is(OperationUnprocessableError);
export const isOperationUnavailableError = Schema.is(OperationUnavailableError);
export const isOperationBadGatewayError = Schema.is(OperationBadGatewayError);
export const isOperationUpstreamResponseError = Schema.is(OperationUpstreamResponseError);

export interface AcquisitionJsonResult {
  readonly status: number;
  readonly ok: boolean;
  readonly payload: unknown;
}

export interface AcquisitionFetchOptions {
  readonly method?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly body?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

const readRecordString = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
};

const decodeLyricsCandidates = Schema.decodeUnknownOption(Schema.Array(LyricsCandidate));
const decodeMetadataCandidates = Schema.decodeUnknownOption(Schema.Array(MetadataCandidate));

const clampDurationMs = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

const trimToUndefined = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

export const buildFavoritedAtMs = (
  entries: ReadonlyArray<{ readonly trackId: TrackId; readonly createdAtMs: number }>,
): Record<string, number> => {
  const favoritedAtMs: Record<string, number> = {};
  for (const entry of entries) {
    if (entry.createdAtMs > 0) {
      favoritedAtMs[entry.trackId] = entry.createdAtMs;
    }
  }
  return favoritedAtMs;
};

export const searchTracks = Effect.fn("GraceOperations.searchTracks")(function* (
  query: string,
  limit?: number,
) {
  const store = yield* LibraryStore.LibraryStore;
  const tracks = yield* store.searchTracks(query, limit);
  return TrackSearchResponse.make({ query, tracks });
});

export const loadLibraryStats = Effect.fn("GraceOperations.loadLibraryStats")(function* (
  userId: UserId,
) {
  const store = yield* LibraryStore.LibraryStore;
  const [generation, userSyncCursor] = yield* Effect.all([
    store.getStatsGeneration(),
    store.getUserSyncCursor(userId),
  ]);
  const libStats = yield* store.stats();
  const stats = LibraryStats.make({
    ...libStats,
    syncCursor: userSyncCursor,
  });
  return { generation, userSyncCursor, stats };
});

export const similarTracks = Effect.fn("GraceOperations.similarTracks")(function* (
  userId: UserId,
  trackId: TrackId,
  limit: number,
) {
  const store = yield* LibraryStore.LibraryStore;
  const audioMuse = yield* AudioMuseClient.AudioMuseClient;
  const found = yield* store.getTrack(trackId);
  if (Option.isNone(found)) {
    return yield* new OperationNotFoundError({ error: "track not found" });
  }
  const result = yield* audioMuse.similarTracks(found.value, limit, userId);
  return {
    seedTrackId: found.value.id,
    source: result.source,
    tracks: result.tracks,
  };
});

export const scanLibrary = Effect.fn("GraceOperations.scanLibrary")(function* (user: UserIdentity) {
  const auth = yield* AuthService.AuthService;
  yield* auth.requireAdmin(user);
  const scanner = yield* LibraryScanner.LibraryScanner;
  const hub = yield* SyncHub.SyncHub;
  const summary = yield* scanner.scanNow();
  if (summary.indexedTracks > 0 || summary.removedTracks > 0) {
    yield* hub.publishLibrary(summary.syncCursor);
  }
  return summary;
});

const applyTrackFavorite = Effect.fn("GraceOperations.applyTrackFavorite")(function* (
  userId: UserId,
  trackId: TrackId,
  favorite: boolean,
) {
  const store = yield* LibraryStore.LibraryStore;
  const hub = yield* SyncHub.SyncHub;
  if (favorite) {
    const existing = yield* store.getTrack(trackId);
    if (Option.isNone(existing)) {
      return yield* new OperationNotFoundError({ error: "track not found" });
    }
  }
  const result = yield* store.setFavorite(userId, trackId, favorite);
  yield* hub.publishFavoriteToggled(userId, trackId, favorite, result.updatedAtMs);
  return result;
});

export const setTrackFavoriteDelta = Effect.fn("GraceOperations.setTrackFavoriteDelta")(function* (
  userId: UserId,
  trackId: TrackId,
  favorite: boolean,
) {
  const result = yield* applyTrackFavorite(userId, trackId, favorite);
  return {
    trackId: result.trackId,
    favorite: result.favorite,
    updatedAtMs: result.updatedAtMs,
  };
});

export const setTrackFavorite = Effect.fn("GraceOperations.setTrackFavorite")(function* (
  userId: UserId,
  trackId: TrackId,
  favorite: boolean,
) {
  const store = yield* LibraryStore.LibraryStore;
  yield* applyTrackFavorite(userId, trackId, favorite);
  const entries = yield* store.listFavoriteEntries(userId);
  const favoritedAtMs = buildFavoritedAtMs(entries);
  return { trackIds: entries.map((entry) => entry.trackId), favoritedAtMs };
});

export const postMutation = Effect.fn("GraceOperations.postMutation")(function* (
  userId: UserId,
  envelope: MutationEnvelope,
) {
  const store = yield* LibraryStore.LibraryStore;
  const hub = yield* SyncHub.SyncHub;
  const result = yield* store.applyMutation(userId, envelope);
  if (result.receipt.applied) {
    if (result.favoriteDelta !== undefined) {
      yield* hub.publishFavoriteToggled(
        userId,
        result.favoriteDelta.trackId,
        result.favoriteDelta.favorite,
        result.favoriteDelta.updatedAtMs,
      );
    }
    if (result.queueStatePatch !== undefined) {
      yield* hub.publishQueueState(result.queueStatePatch);
    } else if (result.queue !== undefined) {
      yield* hub.publishQueue(result.queue);
    }
    if (result.historyEntry !== undefined) {
      yield* hub.publishHistory(userId, result.historyEntry);
    }
  }
  return result.receipt;
});

export const getPlaybackQueue = Effect.fn("GraceOperations.getPlaybackQueue")(function* (
  userId: UserId,
) {
  const store = yield* LibraryStore.LibraryStore;
  return yield* store.getQueue(userId);
});

export const putPlaybackQueue = Effect.fn("GraceOperations.putPlaybackQueue")(function* (
  userId: UserId,
  input: UpdatePlaybackQueueInput,
) {
  const store = yield* LibraryStore.LibraryStore;
  const hub = yield* SyncHub.SyncHub;
  const saved = yield* store.saveQueue(userId, input);
  yield* hub.publishQueue(saved);
  return saved;
});

export const updatePlaybackState = Effect.fn("GraceOperations.updatePlaybackState")(function* (
  userId: UserId,
  input: UpdatePlaybackStateInput,
) {
  const store = yield* LibraryStore.LibraryStore;
  const hub = yield* SyncHub.SyncHub;
  const res = yield* store.updatePlaybackState(userId, input);
  if (res.applied) {
    yield* hub.publishQueueState(res.statePatch);
  }
  return res;
});

export const recordPlay = Effect.fn("GraceOperations.recordPlay")(function* (
  userId: UserId,
  input: RecordPlayInput,
) {
  const store = yield* LibraryStore.LibraryStore;
  const hub = yield* SyncHub.SyncHub;
  const recorded = yield* store.recordPlay(userId, input);
  if (recorded.deduped !== true) {
    yield* hub.publishHistory(userId, recorded.entry);
  }
  return recorded.entry satisfies ListeningHistoryEntry;
});

export const listMemories = Effect.fn("GraceOperations.listMemories")(function* (userId: UserId) {
  const store = yield* LibraryStore.LibraryStore;
  const memories = yield* store.listMemories(userId);
  return MusicMemoriesResponse.make({ memories });
});

export const createMemory = Effect.fn("GraceOperations.createMemory")(function* (
  userId: UserId,
  parsed: CreateMusicMemoryInput,
) {
  const store = yield* LibraryStore.LibraryStore;
  const hub = yield* SyncHub.SyncHub;
  const now = yield* Clock.currentTimeMillis;
  const placeLabel = parsed.placeLabel?.trim();
  const note = parsed.note?.trim();
  const memory = MusicMemorySchema.make({
    id: MemoryId.make(`mem_${NodeCrypto.randomBytes(8).toString("hex")}`),
    userId,
    ...(parsed.trackId !== undefined ? { trackId: parsed.trackId } : {}),
    recognizedTitle: parsed.recognizedTitle,
    recognizedArtist: parsed.recognizedArtist,
    heardAtMs: parsed.heardAtMs ?? now,
    ...(placeLabel !== undefined && placeLabel.length > 0 ? { placeLabel } : {}),
    ...(note !== undefined && note.length > 0 ? { note } : {}),
    source: parsed.source ?? "playback",
  });
  yield* store.recordMemory(memory);
  yield* hub.publishMemoryRecorded(userId, memory);
  return memory satisfies MusicMemory;
});

export const deleteMemory = Effect.fn("GraceOperations.deleteMemory")(function* (
  userId: UserId,
  memoryId: MemoryId,
) {
  const store = yield* LibraryStore.LibraryStore;
  const hub = yield* SyncHub.SyncHub;
  const deleted = yield* store.deleteMemory(userId, memoryId);
  if (deleted) {
    yield* hub.publishMemoryDeleted(userId, memoryId);
  }
  return deleted;
});

export const trackLyrics = Effect.fn("GraceOperations.trackLyrics")(function* (trackId: TrackId) {
  const store = yield* LibraryStore.LibraryStore;
  const lyricsEnricher = yield* LyricsEnricher.LyricsEnricher;
  const foundFile = yield* store.getTrackFile(trackId);
  const enriched = yield* lyricsEnricher.enrichTrack(trackId);
  if (Option.isSome(enriched)) {
    return enriched.value;
  }
  const entry = yield* store.getLyricsEntry(trackId);
  const cachedDoc = Option.isSome(entry) ? entry.value.doc : null;
  if (cachedDoc !== null && !isPoisonedPlainLyricsDocument(cachedDoc)) {
    const backfilled = backfillMissingRomanizations(cachedDoc);
    if (backfilled !== null) {
      const now = yield* Clock.currentTimeMillis;
      yield* store.upsertLyrics(backfilled, now).pipe(Effect.ignore);
      return backfilled;
    }
    return cachedDoc;
  }
  if (cachedDoc !== null) {
    const now = yield* Clock.currentTimeMillis;
    const rawText = cachedDoc.lines.map((line) => line.text).join("\n");
    const detectedFormat = detectLyricsFormat(rawText);
    const options = Option.isSome(foundFile)
      ? {
          title: foundFile.value.track.title,
          artist: foundFile.value.track.artist,
        }
      : undefined;
    const repaired = parseLyricsByFormat(trackId, detectedFormat, rawText, options);
    if (repaired.lines.length > 0) {
      yield* store.upsertLyrics(repaired, now).pipe(Effect.ignore);
      return repaired;
    }
  }
  return null;
});

export const trackLyricsCandidates = Effect.fn("GraceOperations.trackLyricsCandidates")(function* (
  rawTrackId: string,
  parsed: TrackLyricsCandidatesRequest,
) {
  const config = yield* ServerConfig.ServerConfig;
  const store = yield* LibraryStore.LibraryStore;
  const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
  if (rawTrackId.length === 0) {
    return yield* new OperationBadRequestError({ error: "missing track id" });
  }
  if (acquisitionBaseUrl === undefined) {
    return yield* new OperationUnavailableError({ error: "acquisition unavailable" });
  }
  const trackId = TrackId.make(rawTrackId);
  const trackFileOpt = yield* store.getTrackFile(trackId);
  const track = Option.isSome(trackFileOpt) ? trackFileOpt.value.track : null;
  const customQuery = parsed.query?.trim() ?? "";
  const queryTitle = parsed.title?.trim() || track?.title || "";
  const queryArtist = parsed.artist?.trim() || track?.artist || "";
  const durationMs = parsed.durationMs ?? track?.durationMs ?? 0;

  if (customQuery.length === 0 && queryTitle.length === 0) {
    return yield* new OperationBadRequestError({ error: "missing lyrics search query" });
  }

  const upstream = yield* Effect.tryPromise({
    try: () =>
      fetch(new URL("/lyrics/candidates", acquisitionBaseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(customQuery.length > 0 ? { query: customQuery } : {}),
          ...(queryTitle.length > 0 ? { title: queryTitle } : {}),
          ...(queryArtist.length > 0 ? { artist: queryArtist } : {}),
          ...(durationMs > 0 ? { durationMs } : {}),
        }),
        redirect: "error",
        signal: AbortSignal.timeout(18_000),
      }),
    catch: () => "acquisition_unreachable" as const,
  }).pipe(Effect.option);
  if (Option.isNone(upstream)) {
    return yield* new OperationUnavailableError({ error: "acquisition unavailable" });
  }
  const payload = yield* Effect.tryPromise({
    try: async (): Promise<unknown> => upstream.value.json(),
    catch: () => "acquisition_invalid_response" as const,
  }).pipe(Effect.option);
  if (Option.isNone(payload)) {
    return yield* new OperationBadGatewayError({ error: "invalid provider response" });
  }
  if (!upstream.value.ok) {
    return yield* new OperationUpstreamResponseError({
      status: upstream.value.status,
      payload: payload.value,
    });
  }
  const record = Predicate.isObject(payload.value) ? payload.value : {};
  const effectiveQuery =
    typeof record.query === "string"
      ? record.query
      : customQuery || `${queryArtist} ${queryTitle}`.trim();
  const rawValue: unknown = record.candidates;
  const rawCandidates: ReadonlyArray<unknown> = Array.isArray(rawValue) ? rawValue : [];
  const candidates = Option.getOrElse(decodeLyricsCandidates(rawCandidates), () => []);
  return TrackLyricsCandidatesResponse.make({
    trackId,
    query: effectiveQuery,
    candidates,
  });
});

export const applyTrackLyrics = Effect.fn("GraceOperations.applyTrackLyrics")(function* (
  rawTrackId: string,
  parsed: ApplyTrackLyricsRequest,
) {
  const config = yield* ServerConfig.ServerConfig;
  const store = yield* LibraryStore.LibraryStore;
  const hub = yield* SyncHub.SyncHub;
  const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
  const importBaseUrl = Option.getOrUndefined(config.importUrl ?? Option.none());

  if (rawTrackId.length === 0) {
    return yield* new OperationBadRequestError({ error: "missing track id" });
  }
  const trackId = TrackId.make(rawTrackId);
  const trackFileOpt = yield* store.getTrackFile(trackId);

  let rawContent = parsed.content ?? "";
  let formatHint: string | undefined = parsed.format;
  let extensionHint: string | undefined;
  const candidateId = parsed.candidateId;

  if (rawContent.trim().length === 0 && candidateId !== undefined) {
    if (acquisitionBaseUrl === undefined) {
      return yield* new OperationUnavailableError({ error: "acquisition unavailable" });
    }
    const upstream = yield* Effect.tryPromise({
      try: () =>
        fetch(new URL(`/lyrics/candidate/${encodeURIComponent(candidateId)}`, acquisitionBaseUrl), {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        }),
      catch: () => "acquisition_unreachable" as const,
    }).pipe(Effect.option);
    if (Option.isNone(upstream)) {
      return yield* new OperationUnavailableError({ error: "acquisition unavailable" });
    }
    if (!upstream.value.ok) {
      return yield* new OperationNotFoundError({
        error: "lyrics selection expired, please search again",
      });
    }
    const payload = yield* Effect.tryPromise({
      try: async (): Promise<unknown> => upstream.value.json(),
      catch: () => "acquisition_invalid_response" as const,
    }).pipe(Effect.option);
    if (Option.isNone(payload) || !Predicate.isObject(payload.value)) {
      return yield* new OperationBadGatewayError({ error: "invalid lyrics candidate" });
    }
    const content = readRecordString(payload.value, "content");
    if (content === undefined) {
      return yield* new OperationBadGatewayError({ error: "invalid lyrics candidate" });
    }
    rawContent = content;
    const format = readRecordString(payload.value, "format");
    if (format !== undefined) formatHint = format;
    extensionHint = readRecordString(payload.value, "extension");
  }

  if (rawContent.trim().length === 0) {
    return yield* new OperationBadRequestError({ error: "missing lyrics content" });
  }

  const track = Option.isSome(trackFileOpt) ? trackFileOpt.value.track : null;
  const format = detectLyricsFormat(rawContent, formatHint ?? extensionHint);
  const parseTitle = parsed.title ?? track?.title;
  const parseArtist = parsed.artist ?? track?.artist;
  const doc = parseLyricsByFormat(trackId, format, rawContent, {
    ...(parseTitle !== undefined ? { title: parseTitle } : {}),
    ...(parseArtist !== undefined ? { artist: parseArtist } : {}),
  });
  if (doc.lines.length === 0) {
    return yield* new OperationUnprocessableError({ error: "lyrics had no usable lines" });
  }

  const now = yield* Clock.currentTimeMillis;
  const ext =
    extensionHint === ".ttml" ||
    extensionHint === ".elrc" ||
    extensionHint === ".lrc" ||
    extensionHint === ".txt"
      ? extensionHint
      : doc.format === "ttml"
        ? ".ttml"
        : doc.format === "elrc"
          ? ".elrc"
          : doc.format === "lrc"
            ? ".lrc"
            : ".txt";

  if (
    Option.isSome(trackFileOpt) &&
    importBaseUrl !== undefined &&
    !trackFileOpt.value.filePath.startsWith("youtube://")
  ) {
    yield* Effect.tryPromise({
      try: () =>
        fetch(new URL("/sidecar", importBaseUrl), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            relativePath: trackFileOpt.value.filePath,
            extension: ext,
            content: rawContent,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        }),
      catch: () => undefined,
    }).pipe(Effect.ignore);
  }

  let cursor: number | undefined;
  if (Option.isSome(trackFileOpt)) {
    cursor = yield* store.upsertLyricsAndMarkTrack(doc, now);
    yield* hub.publishLibrary(cursor);
  } else {
    yield* store.upsertLyrics(doc, now);
  }

  return ApplyTrackLyricsResponse.make({
    lyrics: doc,
    ...(cursor !== undefined ? { cursor } : {}),
  });
});

export const trackMetadataCandidates = Effect.fn("GraceOperations.trackMetadataCandidates")(
  function* (trackId: TrackId, parsed: TrackMetadataCandidatesRequest) {
    const config = yield* ServerConfig.ServerConfig;
    const store = yield* LibraryStore.LibraryStore;
    const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
    const trackFileOpt = yield* store.getTrackFile(trackId);
    if (Option.isNone(trackFileOpt)) {
      return yield* new OperationNotFoundError({ error: "track not found" });
    }
    const { track, filePath } = trackFileOpt.value;
    const youtubeVideoId = extractYoutubeVideoId(filePath);
    const verificationOpt = yield* store.getTrackMetadataVerification(trackId);
    const verification = Option.getOrUndefined(verificationOpt);
    const coverMetaOpt =
      track.coverHash !== undefined
        ? yield* store.getCoverMeta(track.coverHash).pipe(Effect.orElseSucceed(Option.none))
        : Option.none();
    const coverMeta = Option.getOrUndefined(coverMetaOpt);
    const currentDetection = detectCompilation({
      album: track.album,
      artist: track.artist,
    });
    if (acquisitionBaseUrl === undefined) {
      return yield* new OperationUnavailableError({ error: "acquisition unavailable" });
    }

    const queryTitle = parsed.title?.trim() || track.title;
    const queryArtist = parsed.artist?.trim() || track.artist;
    const queryAlbum = parsed.album?.trim() || track.album;
    const customQuery = parsed.query?.trim() ?? "";
    const upstream = yield* Effect.tryPromise({
      try: () =>
        fetch(new URL("/metadata/candidates", acquisitionBaseUrl), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: queryTitle,
            artist: queryArtist,
            album: queryAlbum,
            durationMs: track.durationMs,
            ...(customQuery.length > 0 ? { query: customQuery } : {}),
            ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        }),
      catch: () => "acquisition_unreachable" as const,
    }).pipe(Effect.option);
    if (Option.isNone(upstream)) {
      return yield* new OperationUnavailableError({ error: "acquisition unavailable" });
    }
    const payload = yield* Effect.tryPromise({
      try: async (): Promise<unknown> => upstream.value.json(),
      catch: () => "acquisition_invalid_response" as const,
    }).pipe(Effect.option);
    if (Option.isNone(payload)) {
      return yield* new OperationBadGatewayError({ error: "invalid provider response" });
    }
    if (!upstream.value.ok) {
      return yield* new OperationUpstreamResponseError({
        status: upstream.value.status,
        payload: payload.value,
      });
    }
    const record = Predicate.isObject(payload.value) ? payload.value : {};
    const effectiveQuery =
      typeof record.query === "string"
        ? record.query
        : customQuery || `${queryArtist} ${queryTitle}`.trim();
    const rawValue: unknown = record.candidates;
    const rawCandidates: ReadonlyArray<unknown> = Array.isArray(rawValue) ? rawValue : [];
    const decodedCandidates = Option.getOrElse(decodeMetadataCandidates(rawCandidates), () => []);
    const candidates =
      youtubeVideoId !== null &&
      !decodedCandidates.some((candidate) => candidate.source === "youtube")
        ? [...decodedCandidates, buildYoutubeThumbnailCandidate(track, youtubeVideoId)]
        : decodedCandidates;

    return TrackMetadataCandidatesResponse.make({
      trackId,
      query: effectiveQuery,
      current: {
        title: track.title,
        artist: track.artist,
        album: track.album,
        ...(track.trackNumber !== undefined ? { trackNumber: track.trackNumber } : {}),
        ...(track.discNumber !== undefined ? { discNumber: track.discNumber } : {}),
        ...(track.coverHash !== undefined ? { coverHash: track.coverHash } : {}),
        ...(coverMeta?.width !== undefined && coverMeta.width > 0
          ? { coverWidth: coverMeta.width }
          : {}),
        ...(coverMeta?.height !== undefined && coverMeta.height > 0
          ? { coverHeight: coverMeta.height }
          : {}),
        isCompilation: currentDetection.isCompilation,
        ...(currentDetection.reason !== null ? { compilationReason: currentDetection.reason } : {}),
        ...(verification?.metadataVerifiedAt != null
          ? { metadataVerifiedAt: verification.metadataVerifiedAt }
          : {}),
        ...(verification?.metadataSource != null && verification.metadataSource.length > 0
          ? { metadataSource: verification.metadataSource }
          : {}),
      },
      candidates,
    });
  },
);

export const applyTrackMetadata = Effect.fn("GraceOperations.applyTrackMetadata")(function* (
  user: UserIdentity,
  trackId: TrackId,
  parsed: ApplyTrackMetadataRequest,
) {
  const auth = yield* AuthService.AuthService;
  yield* auth.requireAdmin(user);
  const config = yield* ServerConfig.ServerConfig;
  const store = yield* LibraryStore.LibraryStore;
  const scanner = yield* LibraryScanner.LibraryScanner;
  const hub = yield* SyncHub.SyncHub;
  const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
  const importBaseUrl = Option.getOrUndefined(config.importUrl ?? Option.none());
  const appliedOpt = yield* applyTrackMetadataToLibrary(
    { store, scanner, acquisitionBaseUrl, importBaseUrl },
    {
      trackId,
      input: parsed,
      markVerified: true,
      defaultSource: "manual",
    },
  );
  if (Option.isNone(appliedOpt)) {
    return yield* new OperationNotFoundError({ error: "track not found" });
  }
  yield* hub.publishLibrary(appliedOpt.value.cursor);
  return appliedOpt.value;
});

const fetchAcquisitionJson = Effect.fn("GraceOperations.fetchAcquisitionJson")(function* (
  pathAndQuery: string,
  options: AcquisitionFetchOptions = {},
) {
  const config = yield* ServerConfig.ServerConfig;
  const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
  if (acquisitionBaseUrl === undefined) {
    return yield* new OperationUnavailableError({ error: "acquisition unavailable" });
  }
  const response = yield* Effect.tryPromise({
    try: () =>
      fetch(new URL(pathAndQuery, acquisitionBaseUrl), {
        method: options.method ?? "GET",
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
        ...(options.body !== undefined ? { body: options.body } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      }),
    catch: () => "acquisition_unreachable" as const,
  }).pipe(Effect.option);
  if (Option.isNone(response)) {
    return yield* new OperationUnavailableError({ error: "acquisition unavailable" });
  }
  const payload = yield* Effect.tryPromise({
    try: async (): Promise<unknown> => response.value.json(),
    catch: () => "acquisition_invalid_response" as const,
  }).pipe(Effect.option);
  if (Option.isNone(payload)) {
    return yield* new OperationBadGatewayError({ error: "invalid provider response" });
  }
  return {
    status: response.value.status,
    ok: response.value.ok,
    payload: payload.value,
  } satisfies AcquisitionJsonResult;
});

export const discoveryCatalogSearch = Effect.fn("GraceOperations.discoveryCatalogSearch")(
  function* (rawQuery: string) {
    const query = rawQuery.trim();
    if (query.length === 0 || query.length > 200) {
      return yield* new OperationBadRequestError({ error: "invalid query" });
    }
    return yield* fetchAcquisitionJson(`/catalog/search?q=${encodeURIComponent(query)}`);
  },
);

export const discoveryYoutubeSearch = Effect.fn("GraceOperations.discoveryYoutubeSearch")(
  function* (rawQuery: string) {
    const query = rawQuery.trim();
    if (query.length === 0 || query.length > 200) {
      return yield* new OperationBadRequestError({ error: "invalid query" });
    }
    return yield* fetchAcquisitionJson(`/youtube/search?q=${encodeURIComponent(query)}`);
  },
);

export const discoveryYoutubeMatch = Effect.fn("GraceOperations.discoveryYoutubeMatch")(function* (
  rawArtist: string,
  rawTitle: string,
  durationMs: string,
) {
  const artist = rawArtist.trim();
  const title = rawTitle.trim();
  const duration = durationMs.trim() || "0";
  if (title.length === 0 || artist.length + title.length > 200) {
    return yield* new OperationBadRequestError({ error: "invalid match query" });
  }
  return yield* fetchAcquisitionJson(
    `/youtube/match?artist=${encodeURIComponent(artist)}&title=${encodeURIComponent(title)}&durationMs=${encodeURIComponent(duration)}`,
  );
});

export interface DiscoveryLyricsInput {
  readonly trackId?: string | undefined;
  readonly artist: string;
  readonly title: string;
  readonly album?: string | undefined;
  readonly durationMs?: string | undefined;
}

export const discoveryLyrics = Effect.fn("GraceOperations.discoveryLyrics")(function* (
  input: DiscoveryLyricsInput,
) {
  const config = yield* ServerConfig.ServerConfig;
  const store = yield* LibraryStore.LibraryStore;
  const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
  if (acquisitionBaseUrl === undefined) {
    return yield* new OperationUnavailableError({ error: "acquisition unavailable" });
  }
  const trackIdRaw = input.trackId?.trim() ?? "od_preview";
  const artist = input.artist.trim();
  const title = input.title.trim();
  const album = input.album?.trim() ?? "";
  const durationMs = input.durationMs?.trim() ?? "0";

  if (trackIdRaw.length > 0 && trackIdRaw !== "od_preview") {
    const cached = yield* store
      .getLyricsEntry(TrackId.make(trackIdRaw))
      .pipe(Effect.orElseSucceed(Option.none));
    if (Option.isSome(cached) && cached.value.doc.lines.length > 0) {
      return cached.value.doc satisfies DiscoveryLyricsResponse;
    }
  }
  if (artist.length === 0 || title.length === 0 || artist.length + title.length > 200) {
    return yield* new OperationBadRequestError({ error: "invalid lyrics query" });
  }
  const upstream = yield* Effect.tryPromise({
    try: () =>
      fetch(
        new URL(
          `/lyrics?artist=${encodeURIComponent(artist)}&title=${encodeURIComponent(title)}&album=${encodeURIComponent(album)}&durationMs=${encodeURIComponent(durationMs)}`,
          acquisitionBaseUrl,
        ),
        {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(18_000),
        },
      ),
    catch: () => "acquisition_unreachable" as const,
  }).pipe(Effect.option);
  if (Option.isNone(upstream)) {
    return yield* new OperationBadGatewayError({ error: "lyrics unavailable" });
  }
  if (!upstream.value.ok) {
    if (upstream.value.status === 404) {
      return yield* new OperationNotFoundError({ error: "lyrics unavailable" });
    }
    return yield* new OperationBadGatewayError({ error: "lyrics unavailable" });
  }
  const payload = yield* Effect.tryPromise({
    try: async (): Promise<unknown> => upstream.value.json(),
    catch: () => "acquisition_invalid_response" as const,
  }).pipe(Effect.option);
  if (Option.isNone(payload) || !Predicate.isObject(payload.value)) {
    return yield* new OperationBadGatewayError({ error: "lyrics unavailable" });
  }
  const content = readRecordString(payload.value, "content");
  if (content === undefined || content.trim().length === 0) {
    return yield* new OperationNotFoundError({ error: "lyrics not found" });
  }
  const ext = readRecordString(payload.value, "extension");
  const format = detectLyricsFormat(content, ext);
  return parseLyricsByFormat(TrackId.make(trackIdRaw), format, content, {
    title,
    artist,
  }) satisfies LyricsDocument;
});

export interface DiscoverySaveOnDemandInput {
  readonly trackId: string;
  readonly title: string;
  readonly artist: string;
  readonly album?: string | undefined;
  readonly youtubeVideoId: string;
  readonly durationMs?: number | undefined;
  readonly artworkUrl?: string | undefined;
  readonly favorite?: boolean | undefined;
}

export const saveOnDemandTrack = Effect.fn("GraceOperations.saveOnDemandTrack")(function* (
  userId: UserId,
  input: DiscoverySaveOnDemandInput,
) {
  const config = yield* ServerConfig.ServerConfig;
  const store = yield* LibraryStore.LibraryStore;
  const hub = yield* SyncHub.SyncHub;
  const lyricsEnricher = yield* LyricsEnricher.LyricsEnricher;
  const losslessUpgrader = yield* LosslessUpgrader.LosslessUpgrader;
  const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());

  const rawTrackId = input.trackId.trim();
  const title = input.title.trim();
  const artist = input.artist.trim();
  const album = input.album?.trim() || "On Demand";
  const youtubeVideoId = input.youtubeVideoId.trim();
  const durationMs = clampDurationMs(input.durationMs);
  const artworkUrl = input.artworkUrl?.trim() ?? "";
  const favorite = input.favorite === true;

  if (!/^od_[A-Za-z0-9_-]{1,80}$/u.test(rawTrackId)) {
    return yield* new OperationBadRequestError({ error: "invalid track id" });
  }
  if (!/^[A-Za-z0-9_-]{11}$/u.test(youtubeVideoId)) {
    return yield* new OperationBadRequestError({ error: "invalid youtube video id" });
  }
  if (title.length === 0 || artist.length === 0) {
    return yield* new OperationBadRequestError({ error: "missing title or artist" });
  }

  const trackId = TrackId.make(rawTrackId);
  const now = yield* Clock.currentTimeMillis;

  let coverHash: string | undefined;
  const existing = yield* store.getTrack(trackId);
  if (Option.isSome(existing) && existing.value.coverHash !== undefined) {
    coverHash = existing.value.coverHash;
  } else if (acquisitionBaseUrl !== undefined) {
    const fetched = yield* Effect.promise(async () => {
      if (artworkUrl.length > 0) {
        const primary = await fetchRemoteCover(acquisitionBaseUrl, artworkUrl);
        if (primary !== null) return primary;
      }
      return fetchYoutubeThumbnailCover(acquisitionBaseUrl, youtubeVideoId);
    });
    if (fetched !== null) {
      coverHash = yield* CoverStorage.storeCanonicalCoverFromSource(
        store,
        fetched.data,
        fetched.mimeType,
      );
    }
  }

  const track = Track.make({
    id: trackId,
    title,
    artist,
    artists: [artist],
    album,
    durationMs,
    sizeBytes: 0,
    bitrateKbps: 160,
    codec: "opus",
    hasLyrics: true,
    ...(coverHash === undefined ? {} : { coverHash }),
    updatedAtMs: now,
  });

  const cursor = yield* store.upsertTrack({
    track,
    filePath: `youtube://${youtubeVideoId}`,
    mtimeMs: now,
  });
  yield* hub.publishLibrary(cursor);
  yield* lyricsEnricher.enqueueTrack(track.id);
  yield* losslessUpgrader.enqueueSavedTrack(track);

  if (favorite) {
    const result = yield* store.setFavorite(userId, trackId, true);
    yield* hub.publishFavoriteToggled(userId, trackId, true, result.updatedAtMs);
    const trackIds = yield* store.listFavorites(userId);
    return { track, trackIds } satisfies SaveOnDemandResponse;
  }
  return { track } satisfies SaveOnDemandResponse;
});

export interface DiscoveryStartUpgradeInput {
  readonly trackId: string;
  readonly artist: string;
  readonly title: string;
  readonly album: string;
  readonly durationMs: number;
  readonly artworkUrl?: string | undefined;
  readonly searchQuery?: string | undefined;
}

export const startOnDemandUpgrade = Effect.fn("GraceOperations.startOnDemandUpgrade")(function* (
  input: DiscoveryStartUpgradeInput,
) {
  const losslessUpgrader = yield* LosslessUpgrader.LosslessUpgrader;
  if (!losslessUpgrader.available) {
    return yield* new OperationUnavailableError({ error: "upgrade unavailable" });
  }
  const trackId = input.trackId.trim();
  const artist = input.artist.trim();
  const title = input.title.trim();
  if (trackId.length === 0 || trackId.length > 120 || artist.length === 0 || title.length === 0) {
    return yield* new OperationBadRequestError({ error: "invalid upgrade request" });
  }
  const artworkUrl = trimToUndefined(input.artworkUrl);
  const searchQuery = trimToUndefined(input.searchQuery)?.slice(0, 200);
  const job = losslessUpgrader.start({
    trackId,
    artist,
    title,
    album: input.album.trim(),
    durationMs: clampDurationMs(input.durationMs),
    ...(artworkUrl === undefined ? {} : { artworkUrl }),
    ...(searchQuery === undefined ? {} : { searchQuery }),
  });
  if (job === undefined) {
    return yield* new OperationUnavailableError({ error: "upgrade unavailable" });
  }
  return job satisfies OnDemandUpgradeJobResponse;
});

export const getOnDemandUpgradeStatus = Effect.fn("GraceOperations.getOnDemandUpgradeStatus")(
  function* (trackId: string) {
    const losslessUpgrader = yield* LosslessUpgrader.LosslessUpgrader;
    if (!losslessUpgrader.available) {
      return yield* new OperationUnavailableError({ error: "upgrade unavailable" });
    }
    const job = losslessUpgrader.get(trackId);
    if (job === undefined) {
      return yield* new OperationNotFoundError({ error: "upgrade not found" });
    }
    return job satisfies OnDemandUpgradeJobResponse;
  },
);

export const listProviders = Effect.fn("GraceOperations.listProviders")(function* (
  user: UserIdentity,
) {
  const auth = yield* AuthService.AuthService;
  yield* auth.requireAdmin(user);
  const config = yield* ServerConfig.ServerConfig;
  const store = yield* LibraryStore.LibraryStore;
  return yield* ProviderSettings.listProviderSettings(config, store, config.dbPath);
});

export const updateProviderEnvironment = Effect.fn("GraceOperations.updateProviderEnvironment")(
  function* (user: UserIdentity, providerId: string, update: ProviderEnvironmentUpdate) {
    const auth = yield* AuthService.AuthService;
    yield* auth.requireAdmin(user);
    if (!ProviderSettings.hasProvider(providerId)) {
      return yield* new OperationNotFoundError({ error: "provider not found" });
    }
    const config = yield* ServerConfig.ServerConfig;
    const store = yield* LibraryStore.LibraryStore;
    return yield* ProviderSettings.updateProviderEnvironment(
      providerId,
      update,
      config,
      store,
      config.dbPath,
    );
  },
);

const METADATA_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const METADATA_PENDING_CACHE_TTL_MS = 60_000;
const MAX_BACKGROUND_METADATA_REFRESHES = 4;
const inflightArtistRefreshes = new Set<string>();
const inflightAlbumRefreshes = new Set<string>();
let activeBackgroundMetadataRefreshes = 0;
const backgroundMetadataCompletions = new Set<Promise<void>>();

interface MetadataWriteState {
  latestWritten: number;
  active: number;
}
const metadataWriteStates = new Map<string, MetadataWriteState>();
let metadataWriteSequence = 0;

const beginMetadataFetch = (scopeKey: string): number => {
  metadataWriteSequence += 1;
  const sequence = metadataWriteSequence;
  const state = metadataWriteStates.get(scopeKey);
  if (state === undefined) {
    metadataWriteStates.set(scopeKey, { latestWritten: 0, active: 1 });
  } else {
    state.active += 1;
  }
  return sequence;
};

const endMetadataFetch = (scopeKey: string): void => {
  const state = metadataWriteStates.get(scopeKey);
  if (state === undefined) return;
  state.active -= 1;
  if (state.active <= 0) metadataWriteStates.delete(scopeKey);
};

const reserveMetadataCacheWrite = (scopeKey: string, sequence: number): boolean => {
  const state = metadataWriteStates.get(scopeKey);
  if (state === undefined) return true;
  if (sequence < state.latestWritten) return false;
  state.latestWritten = sequence;
  return true;
};

export const waitForMetadataRefreshesForTest = async (): Promise<void> => {
  await Promise.all(backgroundMetadataCompletions);
};

const normalizeMetadataKey = (value: string): string =>
  value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/\((?:deluxe|expanded|remastered|special|bonus|anniversary)[^)]*\)/giu, "")
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
    .trim();

const ExternalArtistCachePayload = Schema.Struct({
  name: Schema.NonEmptyString,
  portraitUrl: Schema.optionalKey(Schema.String),
  bio: Schema.optionalKey(Schema.String),
  origin: Schema.optionalKey(Schema.String),
  activeSince: Schema.optionalKey(Schema.String),
  monthlyListeners: Schema.optionalKey(Schema.String),
  genres: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  topSongs: Schema.Array(
    Schema.Struct({
      title: Schema.NonEmptyString,
      album: Schema.optionalKey(Schema.String),
      durationMs: Schema.optionalKey(Schema.Int),
      coverUrl: Schema.optionalKey(Schema.String),
    }),
  ),
  discography: Schema.Array(
    Schema.Struct({
      title: Schema.NonEmptyString,
      year: Schema.optionalKey(Schema.Int),
      type: Schema.Literals(["album", "ep", "single"]),
      trackCount: Schema.optionalKey(Schema.Int),
      coverUrl: Schema.optionalKey(Schema.String),
    }),
  ),
  similarArtists: Schema.Array(
    Schema.Struct({
      name: Schema.NonEmptyString,
      avatarUrl: Schema.optionalKey(Schema.String),
    }),
  ),
  fetchedAtMs: Schema.optionalKey(Schema.Int),
  cacheVersion: Schema.optionalKey(Schema.Int),
  enrichmentPending: Schema.optionalKey(Schema.Boolean),
});
type ExternalArtistCachePayload = typeof ExternalArtistCachePayload.Type;
const decodeExternalArtistPayload = Schema.decodeUnknownOption(ExternalArtistCachePayload);

const ExternalAlbumCachePayload = Schema.Struct({
  artist: Schema.NonEmptyString,
  album: Schema.NonEmptyString,
  releaseDate: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  coverUrl: Schema.optionalKey(Schema.String),
  fetchedAtMs: Schema.optionalKey(Schema.Int),
  enrichmentPending: Schema.optionalKey(Schema.Boolean),
});
type ExternalAlbumCachePayload = typeof ExternalAlbumCachePayload.Type;
const decodeExternalAlbumPayload = Schema.decodeUnknownOption(ExternalAlbumCachePayload);

const parseJsonOption = (raw: string): Option.Option<unknown> => {
  try {
    return Option.some(JSON.parse(raw));
  } catch {
    return Option.none();
  }
};

// Bump whenever artist metadata derivation rules change so stale cached payloads
// (for example the old blind Wikipedia fallback) are ignored and refreshed.
const ARTIST_METADATA_CACHE_VERSION = 2;

const extendExistingArtistCache = Effect.fn("GraceOperations.extendExistingArtistCache")(function* (
  cacheKey: string,
) {
  const store = yield* LibraryStore.LibraryStore;
  const now = yield* Clock.currentTimeMillis;
  const existing = yield* store.getArtistMetadataCache(cacheKey);
  if (Option.isSome(existing) && now >= existing.value.expiresAtMs) {
    yield* store
      .setArtistMetadataCache({
        ...existing.value,
        expiresAtMs: now + METADATA_PENDING_CACHE_TTL_MS,
      })
      .pipe(Effect.ignore);
  }
});

const extendExistingAlbumCache = Effect.fn("GraceOperations.extendExistingAlbumCache")(function* (
  cacheKey: string,
) {
  const store = yield* LibraryStore.LibraryStore;
  const now = yield* Clock.currentTimeMillis;
  const existing = yield* store.getAlbumMetadataCache(cacheKey);
  if (Option.isSome(existing) && now >= existing.value.expiresAtMs) {
    yield* store
      .setAlbumMetadataCache({
        ...existing.value,
        expiresAtMs: now + METADATA_PENDING_CACHE_TTL_MS,
      })
      .pipe(Effect.ignore);
  }
});

const fetchAndCacheArtistMetadata = Effect.fn("GraceOperations.fetchAndCacheArtistMetadata")(
  function* (cacheKey: string, artistName: string, background = false) {
    const scopeKey = `artist:${cacheKey}`;
    const sequence = beginMetadataFetch(scopeKey);
    return yield* Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const enrichmentQuery = background ? "&enrichment=full" : "";
      const upstream = yield* fetchAcquisitionJson(
        `/artist/metadata?name=${encodeURIComponent(artistName)}${enrichmentQuery}`,
        { timeoutMs: background ? 15_000 : 10_000 },
      ).pipe(Effect.option);
      if (Option.isNone(upstream) || !upstream.value.ok) {
        if (background) yield* extendExistingArtistCache(cacheKey);
        return Option.none<ExternalArtistCachePayload>();
      }
      const decoded = decodeExternalArtistPayload(upstream.value.payload);
      if (Option.isNone(decoded)) {
        if (background) yield* extendExistingArtistCache(cacheKey);
        return Option.none<ExternalArtistCachePayload>();
      }
      const now = yield* Clock.currentTimeMillis;
      const payload: ExternalArtistCachePayload = {
        ...decoded.value,
        fetchedAtMs: decoded.value.fetchedAtMs ?? now,
        cacheVersion: ARTIST_METADATA_CACHE_VERSION,
      };
      if (!reserveMetadataCacheWrite(scopeKey, sequence)) {
        return background ? Option.none<ExternalArtistCachePayload>() : Option.some(payload);
      }
      const enrichmentPending = payload.enrichmentPending === true;
      if (background && enrichmentPending) {
        const existing = yield* store.getArtistMetadataCache(cacheKey);
        if (Option.isSome(existing)) {
          if (now >= existing.value.expiresAtMs) {
            yield* store
              .setArtistMetadataCache({
                ...existing.value,
                expiresAtMs: now + METADATA_PENDING_CACHE_TTL_MS,
              })
              .pipe(Effect.ignore);
          }
          return Option.none<ExternalArtistCachePayload>();
        }
      }
      yield* store
        .setArtistMetadataCache({
          cacheKey,
          payloadJson: JSON.stringify(payload),
          fetchedAtMs: now,
          expiresAtMs:
            now + (enrichmentPending ? METADATA_PENDING_CACHE_TTL_MS : METADATA_CACHE_TTL_MS),
        })
        .pipe(Effect.ignore);
      return Option.some(payload);
    }).pipe(Effect.ensuring(Effect.sync(() => endMetadataFetch(scopeKey))));
  },
);

const fetchAndCacheAlbumMetadata = Effect.fn("GraceOperations.fetchAndCacheAlbumMetadata")(
  function* (cacheKey: string, artist: string, album: string, background = false) {
    const scopeKey = `album:${cacheKey}`;
    const sequence = beginMetadataFetch(scopeKey);
    return yield* Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const enrichmentQuery = background ? "&enrichment=full" : "";
      const upstream = yield* fetchAcquisitionJson(
        `/album/metadata?artist=${encodeURIComponent(artist)}&album=${encodeURIComponent(album)}${enrichmentQuery}`,
        { timeoutMs: background ? 15_000 : 10_000 },
      ).pipe(Effect.option);
      if (Option.isNone(upstream) || !upstream.value.ok) {
        if (background) yield* extendExistingAlbumCache(cacheKey);
        return Option.none<ExternalAlbumCachePayload>();
      }
      const decoded = decodeExternalAlbumPayload(upstream.value.payload);
      if (Option.isNone(decoded)) {
        if (background) yield* extendExistingAlbumCache(cacheKey);
        return Option.none<ExternalAlbumCachePayload>();
      }
      const now = yield* Clock.currentTimeMillis;
      const payload: ExternalAlbumCachePayload = {
        ...decoded.value,
        fetchedAtMs: decoded.value.fetchedAtMs ?? now,
      };
      if (!reserveMetadataCacheWrite(scopeKey, sequence)) {
        return background ? Option.none<ExternalAlbumCachePayload>() : Option.some(payload);
      }
      const enrichmentPending = payload.enrichmentPending === true;
      if (background && enrichmentPending) {
        const existing = yield* store.getAlbumMetadataCache(cacheKey);
        if (Option.isSome(existing)) {
          if (now >= existing.value.expiresAtMs) {
            yield* store
              .setAlbumMetadataCache({
                ...existing.value,
                expiresAtMs: now + METADATA_PENDING_CACHE_TTL_MS,
              })
              .pipe(Effect.ignore);
          }
          return Option.none<ExternalAlbumCachePayload>();
        }
      }
      yield* store
        .setAlbumMetadataCache({
          cacheKey,
          payloadJson: JSON.stringify(payload),
          fetchedAtMs: now,
          expiresAtMs:
            now + (enrichmentPending ? METADATA_PENDING_CACHE_TTL_MS : METADATA_CACHE_TTL_MS),
        })
        .pipe(Effect.ignore);
      return Option.some(payload);
    }).pipe(Effect.ensuring(Effect.sync(() => endMetadataFetch(scopeKey))));
  },
);

const startArtistMetadataRefresh = Effect.fn("GraceOperations.startArtistMetadataRefresh")(
  function* (cacheKey: string, artistName: string) {
    if (
      inflightArtistRefreshes.has(cacheKey) ||
      activeBackgroundMetadataRefreshes >= MAX_BACKGROUND_METADATA_REFRESHES
    ) {
      return;
    }
    inflightArtistRefreshes.add(cacheKey);
    activeBackgroundMetadataRefreshes += 1;
    let resolveCompletion = () => {};
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    backgroundMetadataCompletions.add(completion);
    yield* Effect.forkDetach(
      fetchAndCacheArtistMetadata(cacheKey, artistName, true).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            inflightArtistRefreshes.delete(cacheKey);
            activeBackgroundMetadataRefreshes -= 1;
            backgroundMetadataCompletions.delete(completion);
            resolveCompletion();
          }),
        ),
        Effect.ignore,
      ),
    );
  },
);

const startAlbumMetadataRefresh = Effect.fn("GraceOperations.startAlbumMetadataRefresh")(function* (
  cacheKey: string,
  artist: string,
  album: string,
) {
  if (
    inflightAlbumRefreshes.has(cacheKey) ||
    activeBackgroundMetadataRefreshes >= MAX_BACKGROUND_METADATA_REFRESHES
  ) {
    return;
  }
  inflightAlbumRefreshes.add(cacheKey);
  activeBackgroundMetadataRefreshes += 1;
  let resolveCompletion = () => {};
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });
  backgroundMetadataCompletions.add(completion);
  yield* Effect.forkDetach(
    fetchAndCacheAlbumMetadata(cacheKey, artist, album, true).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inflightAlbumRefreshes.delete(cacheKey);
          activeBackgroundMetadataRefreshes -= 1;
          backgroundMetadataCompletions.delete(completion);
          resolveCompletion();
        }),
      ),
      Effect.ignore,
    ),
  );
});

export const getArtistDetail = Effect.fn("GraceOperations.getArtistDetail")(function* (
  rawName: string,
) {
  const artistName = rawName.trim();
  if (artistName.length === 0 || artistName.length > 200) {
    return yield* new OperationBadRequestError({ error: "invalid artist name" });
  }
  const store = yield* LibraryStore.LibraryStore;
  const now = yield* Clock.currentTimeMillis;
  const cacheKey = artistName.toLowerCase();

  const [cachedOpt, localTracks] = yield* Effect.all([
    store.getArtistMetadataCache(cacheKey),
    store.listTracksByArtist(artistName),
  ]);

  let external: ExternalArtistCachePayload | undefined;
  let fetchedAtMs: number | undefined;
  if (Option.isSome(cachedOpt)) {
    const parsed = parseJsonOption(cachedOpt.value.payloadJson).pipe(
      Option.flatMap(decodeExternalArtistPayload),
    );
    if (Option.isSome(parsed) && parsed.value.cacheVersion === ARTIST_METADATA_CACHE_VERSION) {
      external = parsed.value;
      fetchedAtMs = cachedOpt.value.fetchedAtMs;
      if (now >= cachedOpt.value.expiresAtMs) {
        yield* startArtistMetadataRefresh(cacheKey, artistName);
      }
    }
  }

  if (external === undefined) {
    const fresh = yield* fetchAndCacheArtistMetadata(cacheKey, artistName);
    if (Option.isSome(fresh)) {
      external = fresh.value;
      fetchedAtMs = fresh.value.fetchedAtMs ?? now;
      if (fresh.value.enrichmentPending === true) {
        yield* startArtistMetadataRefresh(cacheKey, artistName);
      }
    }
  }

  // Index local tracks & albums for accurate inLibrary flags
  const localTrackByTitle = new Map<string, Track>();
  const localAlbums = new Map<
    string,
    { readonly title: string; count: number; coverHash?: string }
  >();
  for (const track of localTracks) {
    const titleKey = normalizeMetadataKey(track.title);
    if (titleKey.length > 0 && !localTrackByTitle.has(titleKey)) {
      localTrackByTitle.set(titleKey, track);
    }
    const albumTitle = track.album.trim();
    if (albumTitle.length > 0) {
      const albumKey = normalizeMetadataKey(albumTitle);
      const existing = localAlbums.get(albumKey);
      if (existing) {
        existing.count += 1;
      } else {
        localAlbums.set(albumKey, {
          title: albumTitle,
          count: 1,
          ...(track.coverHash ? { coverHash: track.coverHash } : {}),
        });
      }
    }
  }

  const topSongs: ArtistTopSong[] = [];
  if (external && external.topSongs.length > 0) {
    for (const song of external.topSongs) {
      const localMatch = localTrackByTitle.get(normalizeMetadataKey(song.title));
      topSongs.push({
        title: song.title,
        ...(song.album !== undefined
          ? { album: song.album }
          : localMatch !== undefined
            ? { album: localMatch.album }
            : {}),
        ...(song.durationMs !== undefined
          ? { durationMs: song.durationMs }
          : localMatch !== undefined
            ? { durationMs: localMatch.durationMs }
            : {}),
        ...(song.coverUrl !== undefined ? { coverUrl: song.coverUrl } : {}),
        inLibrary: localMatch !== undefined,
        ...(localMatch !== undefined ? { libraryTrackId: localMatch.id } : {}),
      });
    }
  } else {
    for (const track of localTracks.slice(0, 10)) {
      topSongs.push({
        title: track.title,
        album: track.album,
        durationMs: track.durationMs,
        inLibrary: true,
        libraryTrackId: track.id,
      });
    }
  }

  const discography: ArtistDiscographyRelease[] = [];
  const matchedLocalAlbumKeys = new Set<string>();
  for (const release of external?.discography ?? []) {
    const key = normalizeMetadataKey(release.title);
    const localMatch = localAlbums.get(key);
    if (localMatch) matchedLocalAlbumKeys.add(key);
    discography.push({
      title: release.title,
      ...(release.year !== undefined ? { year: release.year } : {}),
      type: release.type,
      ...(release.trackCount !== undefined
        ? { trackCount: release.trackCount }
        : localMatch !== undefined
          ? { trackCount: localMatch.count }
          : {}),
      ...(release.coverUrl !== undefined ? { coverUrl: release.coverUrl } : {}),
      inLibrary: localMatch !== undefined,
      ...(localMatch !== undefined ? { libraryAlbumKey: localMatch.title } : {}),
    });
  }
  for (const [key, localAlbum] of localAlbums) {
    if (matchedLocalAlbumKeys.has(key)) continue;
    discography.push({
      title: localAlbum.title,
      type: localAlbum.count <= 2 ? "single" : localAlbum.count <= 6 ? "ep" : "album",
      trackCount: localAlbum.count,
      inLibrary: true,
      libraryAlbumKey: localAlbum.title,
    });
  }

  const similarArtistNames = (external?.similarArtists ?? []).map((sim) => sim.name);
  const localArtistSet: ReadonlySet<string> =
    similarArtistNames.length > 0
      ? yield* store.findExistingArtists(similarArtistNames)
      : new Set<string>();

  const similarArtists: SimilarArtistSummary[] = [];
  for (const sim of external?.similarArtists ?? []) {
    similarArtists.push({
      name: sim.name,
      ...(sim.avatarUrl !== undefined ? { avatarUrl: sim.avatarUrl } : {}),
      inLibrary: localArtistSet.has(sim.name.trim().toLowerCase()),
    });
  }

  return ArtistDetailResponse.make({
    name: artistName,
    ...(external?.portraitUrl !== undefined ? { portraitUrl: external.portraitUrl } : {}),
    ...(external?.bio !== undefined ? { bio: external.bio } : {}),
    ...(external?.origin !== undefined ? { origin: external.origin } : {}),
    ...(external?.activeSince !== undefined ? { activeSince: external.activeSince } : {}),
    ...(external?.monthlyListeners !== undefined
      ? { monthlyListeners: external.monthlyListeners }
      : {}),
    ...(external?.genres !== undefined && external.genres.length > 0
      ? { genres: external.genres }
      : {}),
    topSongs,
    discography,
    similarArtists,
    ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
  });
});

export const getAlbumMetadata = Effect.fn("GraceOperations.getAlbumMetadata")(function* (
  rawArtist: string,
  rawAlbum: string,
) {
  const artist = rawArtist.trim();
  const album = rawAlbum.trim();
  if (artist.length === 0 || album.length === 0 || artist.length > 200 || album.length > 200) {
    return yield* new OperationBadRequestError({ error: "invalid artist or album" });
  }
  const store = yield* LibraryStore.LibraryStore;
  const now = yield* Clock.currentTimeMillis;
  const cacheKey = `${artist.toLowerCase()}\0${album.toLowerCase()}`;

  const cachedOpt = yield* store.getAlbumMetadataCache(cacheKey);
  let external: ExternalAlbumCachePayload | undefined;
  let fetchedAtMs: number | undefined;

  if (Option.isSome(cachedOpt)) {
    const parsed = parseJsonOption(cachedOpt.value.payloadJson).pipe(
      Option.flatMap(decodeExternalAlbumPayload),
    );
    if (Option.isSome(parsed)) {
      external = parsed.value;
      fetchedAtMs = cachedOpt.value.fetchedAtMs;
      if (now >= cachedOpt.value.expiresAtMs) {
        yield* startAlbumMetadataRefresh(cacheKey, artist, album);
      }
    }
  }

  if (external === undefined) {
    const fresh = yield* fetchAndCacheAlbumMetadata(cacheKey, artist, album);
    if (Option.isSome(fresh)) {
      external = fresh.value;
      fetchedAtMs = fresh.value.fetchedAtMs ?? now;
      if (fresh.value.enrichmentPending === true) {
        yield* startAlbumMetadataRefresh(cacheKey, artist, album);
      }
    }
  }

  return AlbumMetadataResponse.make({
    artist,
    album,
    ...(external?.releaseDate !== undefined ? { releaseDate: external.releaseDate } : {}),
    ...(external?.label !== undefined ? { label: external.label } : {}),
    ...(external?.note !== undefined ? { note: external.note } : {}),
    ...(external?.coverUrl !== undefined ? { coverUrl: external.coverUrl } : {}),
    ...(fetchedAtMs !== undefined ? { fetchedAtMs } : {}),
  });
});

export const getCoverUpgradeStatus = Effect.fn("GraceOperations.getCoverUpgradeStatus")(function* (
  user: UserIdentity,
) {
  const auth = yield* AuthService.AuthService;
  yield* auth.requireAdmin(user);
  const upgrader = yield* CoverUpgrader.CoverUpgrader;
  return yield* upgrader.status();
});

export const triggerCoverUpgrade = Effect.fn("GraceOperations.triggerCoverUpgrade")(function* (
  user: UserIdentity,
) {
  const auth = yield* AuthService.AuthService;
  yield* auth.requireAdmin(user);
  const upgrader = yield* CoverUpgrader.CoverUpgrader;
  return yield* upgrader.triggerSweep();
});

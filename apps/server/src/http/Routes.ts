// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off preferSchemaOverJson:off effectFnOpportunity:off anyUnknownInErrorContext:off runEffectInsideEffect:off -- This transport adapter proxies provider HTTP and bridges background upgrade callbacks into Effect services.
import * as NodeCrypto from "node:crypto";

import {
  ApplyTrackLyricsResponse,
  decodeApplyTrackLyricsRequest,
  decodeApplyTrackMetadataRequest,
  parseYoutubeMusicCommit,
  parseYoutubeMusicInput,
  decodeCreateMusicMemoryInput,
  decodeDeviceCodeApproveRequest,
  decodeDeviceCodePollRequest,
  decodeDeviceCodeRequest,
  decodeFederatedModelUpdateInput,
  decodeMobileExchangeRequest,
  decodeMutationEnvelope,
  decodeRecordPlayInput,
  decodeTrackLyricsCandidatesRequest,
  decodeTrackMetadataCandidatesRequest,
  decodeProviderEnvironmentUpdate,
  decodeUpdatePlaybackQueueInput,
  decodeUpdatePlaybackStateInput,
  DeviceCodeApproveResponse,
  DeviceCodePollResponse,
  DeviceCodeResponse,
  EnvironmentCapabilities,
  HealthResponse,
  LibraryStats,
  ListeningHistoryResponse,
  type ListeningStatsRange,
  type LyricsCandidate,
  IdentifySongInput,
  ShazamImportInput,
  MemoryId,
  type MetadataCandidate,
  MobilePairResponse,
  MusicMemoriesResponse,
  MusicMemory,
  SimilarTracksResponse,
  Track,
  TrackId,
  TrackLyricsCandidatesResponse,
  TrackMetadataCandidatesResponse,
  TrackSearchResponse,
  WsClientMessage,
  WsServerMessage,
  WsTicketResponse,
} from "@grace/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Semaphore from "effect/Semaphore";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { renderCoverArtSvg } from "../../../../packages/client-runtime/src/coverArt.ts";
import * as LosslessUpgrader from "../acquisition/LosslessUpgrader.ts";
import * as LyricsEnricher from "../acquisition/LyricsEnricher.ts";
import { detectCompilation } from "../acquisition/MetadataResolver.ts";
import {
  applyTrackMetadataToLibrary,
  buildYoutubeThumbnailCandidate,
  cleanupImportedTrackMetadata,
  extractYoutubeVideoId,
  fetchRemoteCover,
  fetchYoutubeThumbnailCover,
} from "../acquisition/TrackMetadataService.ts";
import * as AuthService from "../auth/AuthService.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as AudioMuseClient from "../library/AudioMuseClient.ts";
import * as CoverVariants from "../library/CoverVariants.ts";
import * as ShazamImport from "../library/ShazamImport.ts";
import * as Recognition from "../library/Recognition.ts";
import * as YoutubeMusicImport from "../library/YoutubeMusicImport.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as MediaFiles from "../library/MediaFiles.ts";
import * as ProviderSettings from "../library/ProviderSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import {
  backfillMissingRomanizations,
  detectLyricsFormat,
  isPoisonedPlainLyricsDocument,
  parseLyricsByFormat,
} from "../scanner/LyricsParser.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import * as HttpConditional from "./HttpConditional.ts";

const runtimeKind = (): "bun" | "node" => ("Bun" in globalThis ? "bun" : "node");

const API_CORS_HEADERS: Readonly<Record<string, string>> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, Accept, Range, X-Grace-Relay-Client-Auth",
  "access-control-expose-headers": "Content-Range, Content-Length, Accept-Ranges, ETag",
  "access-control-max-age": "86400",
};

const trimTrailingSlashes = (url: string): string => {
  const trimmed = url.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return trimmed.slice(0, end);
};

export const buildServerCapabilities = (
  config: ServerConfig.ServerConfig["Service"],
  environmentId: string,
  relayOverride?: { readonly relayUrl: string; readonly nodeId: string },
): EnvironmentCapabilities => {
  const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
  const acquisitionEnabled = (acquisitionBaseUrl?.trim().length ?? 0) > 0;
  const environmentName = (config.environmentName ?? "Grace").trim() || "Grace";
  const isDesktopNode = config.environmentKind === "desktop";
  const hasSubsonicServiceUser =
    Option.isSome(config.subsonicServiceUser) && config.subsonicServiceUser.value.trim().length > 0;
  const configuredRelayUrl =
    relayOverride?.relayUrl ?? Option.getOrUndefined(config.relayUrl ?? Option.none());
  const configuredNodeId =
    relayOverride?.nodeId ?? Option.getOrUndefined(config.relayNodeId ?? Option.none());
  const cleanRelayUrl = configuredRelayUrl ? trimTrailingSlashes(configuredRelayUrl) : "";
  const cleanNodeId = configuredNodeId ? configuredNodeId.trim() : "";
  const relay =
    cleanRelayUrl.length > 0 && cleanNodeId.length > 0
      ? { relayUrl: cleanRelayUrl, nodeId: cleanNodeId }
      : undefined;

  return EnvironmentCapabilities.make({
    environmentId,
    name: environmentName,
    kind: isDesktopNode ? "desktop" : "remote",
    version: config.version,
    features: {
      streaming: true,
      transcode: true,
      liveSync: true,
      acquisition: acquisitionEnabled,
      recognition: config.recognition?.available ?? false,
      sonicRadio: false,
      scan: true,
      openSubsonic: isDesktopNode ? hasSubsonicServiceUser : true,
    },
    ...(relay !== undefined ? { relay } : {}),
  });
};

const isApiRequestPath = (rawUrl: string): boolean => {
  const pathname = new URL(rawUrl, "http://grace.local").pathname;
  return pathname === "/api" || pathname.startsWith("/api/");
};

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const trimString = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const optionalTrimmedString = (value: unknown, maxLength?: number): string | undefined => {
  const trimmed = trimString(value);
  if (trimmed.length === 0) return undefined;
  return maxLength === undefined ? trimmed : trimmed.slice(0, maxLength);
};

const clampDurationMs = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

const routeParamOrError = (
  raw: string | undefined,
  errorMessage: string,
): string | HttpServerResponse.HttpServerResponse =>
  raw !== undefined && raw.length > 0 ? raw : json({ error: errorMessage }, 400);

const buildFavoritedAtMs = (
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

export const rangeNotSatisfiableResponse = (
  sizeBytes: number,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.empty({
    status: 416,
    headers: { "content-range": `bytes */${sizeBytes}` },
  });

const encodeWsServerMessage = Schema.encodeEffect(Schema.fromJsonString(WsServerMessage));
const decodeShazamInput = Schema.decodeUnknownEffect(ShazamImportInput);
const decodeIdentifyInput = Schema.decodeUnknownEffect(IdentifySongInput);
const decodeYoutubeMusicInput = (body: unknown) =>
  Effect.try({
    try: () => parseYoutubeMusicInput(body),
    catch: (error) => error as Schema.SchemaError,
  });
const decodeYoutubeMusicCommit = (body: unknown) =>
  Effect.try({
    try: () => parseYoutubeMusicCommit(body),
    catch: (error) => error as Schema.SchemaError,
  });
const decodeWsClientMessageJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WsClientMessage),
);
const CreateTokenBody = Schema.Struct({
  label: Schema.optional(Schema.String),
});
const decodeCreateTokenBody = Schema.decodeUnknownEffect(CreateTokenBody);
const textDecoder = new TextDecoder("utf-8");

export const COVER_CACHE_CONTROL = "private, max-age=31536000, immutable";
export const COVER_FALLBACK_CACHE_CONTROL = "private, max-age=60";

export const generatedCoverResponse = (
  request: HttpServerRequest.HttpServerRequest,
  album: string,
  artist: string,
  title: string,
  size = 720,
) => {
  const data = HttpConditional.textEncoder.encode(
    renderCoverArtSvg({ album, artist, title, size }),
  );
  return HttpConditional.respondWithConditionalBytes(request, {
    data,
    contentType: "image/svg+xml",
    etag: `generated-${HttpConditional.sha256Prefix(data)}`,
    cacheControl: COVER_CACHE_CONTROL,
  });
};
const STATIC_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const STATIC_CACHE_MAX_ENTRIES = 64;
const STATIC_IN_MEMORY_MAX_FILE_BYTES = 2 * 1024 * 1024;

class AcquisitionStreamError extends Schema.TaggedError<AcquisitionStreamError>()(
  "AcquisitionStreamError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Acquisition audio stream could not be read.";
  }
}

export const proxyYoutubeStreamById = Effect.fn("Routes.proxyYoutubeStreamById")(function* (
  request: HttpServerRequest.HttpServerRequest,
  acquisitionBaseUrl: string | undefined,
  id: string,
) {
  if (!/^[A-Za-z0-9_-]{11}$/u.test(id)) return json({ error: "invalid video id" }, 400);
  if (acquisitionBaseUrl === undefined) {
    return json({ error: "acquisition unavailable" }, 503);
  }
  const range = HttpConditional.readHeaderValue(request.headers, "range");
  const upstream = yield* Effect.tryPromise({
    try: () =>
      fetch(new URL(`/youtube/${encodeURIComponent(id)}/stream`, acquisitionBaseUrl), {
        method: "GET",
        ...(range === undefined ? {} : { headers: { range } }),
        redirect: "error",
        signal: AbortSignal.timeout(90_000),
      }),
    catch: () => "acquisition_unreachable" as const,
  }).pipe(Effect.option);
  if (Option.isNone(upstream)) return json({ error: "audio unavailable" }, 502);
  const headers: Record<string, string> = { "cache-control": "private, max-age=86400" };
  for (const name of [
    "accept-ranges",
    "content-length",
    "content-range",
    "content-type",
    "x-grace-audio-codec",
    "x-grace-audio-source",
    "x-grace-youtube-client",
  ]) {
    const value = upstream.value.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  if (request.method === "HEAD" || upstream.value.body === null) {
    void upstream.value.body?.cancel().catch(() => {});
    return HttpServerResponse.empty({ status: upstream.value.status, headers });
  }
  return HttpServerResponse.stream(
    Stream.fromReadableStream({
      evaluate: () => upstream.value.body!,
      onError: (cause) => new AcquisitionStreamError({ cause }),
    }),
    { status: upstream.value.status, headers },
  );
});

export const buildStreamTrackInput = (
  request: HttpServerRequest.HttpServerRequest,
  found: {
    readonly track: Track;
    readonly filePath: string;
    readonly mtimeMs: number;
  },
  searchParams: URLSearchParams,
  bitrateParam: "bitrate" | "maxBitRate",
) => ({
  trackId: found.track.id,
  relPath: found.filePath,
  codec: found.track.codec,
  rangeHeader: HttpConditional.readHeaderValue(request.headers, "range"),
  etag: `${found.track.id}-${found.mtimeMs}-${found.track.sizeBytes}`,
  mtimeMs: found.mtimeMs,
  sizeBytes: found.track.sizeBytes,
  ifNoneMatchHeader: HttpConditional.readHeaderValue(request.headers, "if-none-match"),
  ifRangeHeader: HttpConditional.readHeaderValue(request.headers, "if-range"),
  method: request.method,
  transcode: MediaFiles.parseOpusTranscodeOptions(
    searchParams.get("format"),
    searchParams.get(bitrateParam),
  ),
});

export const coverAssetResponse = Effect.fn("Routes.coverAssetResponse")(function* (
  request: HttpServerRequest.HttpServerRequest,
  dbPath: string,
  meta: { readonly hash: string; readonly mimeType: string; readonly sizeBytes: number },
  requestedWidth: CoverVariants.CoverWidth | undefined,
  options: {
    readonly allowCanonicalAvifPassthrough: boolean;
    readonly notFound: () => Effect.Effect<HttpServerResponse.HttpServerResponse>;
    readonly store: LibraryStore.LibraryStore["Service"];
  },
) {
  const acceptHeader = HttpConditional.readHeaderValue(request.headers, "accept");
  const needsAvifFallback =
    requestedWidth === undefined &&
    meta.mimeType === "image/avif" &&
    !CoverVariants.acceptsCoverFormat(acceptHeader, "image/avif");
  const width: CoverVariants.CoverWidth | undefined = needsAvifFallback
    ? CoverVariants.CANONICAL_COVER_MAX_WIDTH
    : requestedWidth;
  const canonicalAvifPassthrough =
    options.allowCanonicalAvifPassthrough &&
    width === CoverVariants.CANONICAL_COVER_MAX_WIDTH &&
    meta.mimeType === "image/avif" &&
    CoverVariants.acceptsCoverFormat(acceptHeader, "image/avif");
  const variantFormat =
    width !== undefined
      ? canonicalAvifPassthrough
        ? ("avif" as const)
        : CoverVariants.selectCoverFormat(acceptHeader)
      : undefined;
  const etag = CoverVariants.coverVariantEtag(meta.hash, width, variantFormat);
  const vary = width !== undefined || meta.mimeType === "image/avif" ? "Accept" : undefined;

  if (
    HttpConditional.matchesIfNoneMatch(
      HttpConditional.readHeaderValue(request.headers, "if-none-match"),
      etag,
    )
  ) {
    return HttpConditional.notModifiedResponse(etag, COVER_CACHE_CONTROL, vary);
  }

  if (request.method === "HEAD") {
    if (width !== undefined && variantFormat !== undefined) {
      const directCanonicalAvif =
        width === CoverVariants.CANONICAL_COVER_MAX_WIDTH &&
        variantFormat === "avif" &&
        meta.mimeType === "image/avif";
      const cachedSize = directCanonicalAvif
        ? meta.sizeBytes
        : yield* CoverVariants.statCachedVariant(dbPath, meta.hash, width, variantFormat);
      return HttpServerResponse.empty({
        status: 200,
        headers: {
          "content-type": CoverVariants.coverVariantMimeType(variantFormat),
          etag: HttpConditional.formatEtag(etag),
          "cache-control": COVER_CACHE_CONTROL,
          vary: "Accept",
          ...(cachedSize !== undefined ? { "content-length": String(cachedSize) } : {}),
        },
      });
    }
    return HttpServerResponse.empty({
      status: 200,
      headers: {
        "content-type": meta.mimeType,
        "content-length": String(meta.sizeBytes),
        etag: HttpConditional.formatEtag(etag),
        "cache-control": COVER_CACHE_CONTROL,
        ...(vary !== undefined ? { vary } : {}),
      },
    });
  }

  if (width !== undefined && variantFormat !== undefined) {
    const variant = yield* CoverVariants.getOrCreateVariant({
      dbPath,
      hash: meta.hash,
      width,
      format: variantFormat,
      loadOriginal: options.store.getCover(meta.hash),
    });
    if (Option.isNone(variant)) {
      return yield* options.notFound();
    }
    return yield* HttpConditional.respondWithConditionalBytes(request, {
      data: variant.value.bytes,
      contentType: variant.value.contentType,
      etag: variant.value.isFallback ? meta.hash : etag,
      cacheControl: variant.value.isFallback ? COVER_FALLBACK_CACHE_CONTROL : COVER_CACHE_CONTROL,
      vary: "Accept",
    });
  }

  const cover = yield* options.store.getCover(meta.hash);
  if (Option.isNone(cover)) {
    return yield* options.notFound();
  }
  return yield* HttpConditional.respondWithConditionalBytes(request, {
    data: cover.value.data,
    contentType: cover.value.mimeType,
    etag,
    cacheControl: COVER_CACHE_CONTROL,
    ...(vary !== undefined ? { vary } : {}),
  });
});

interface StaticAssetCacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly bytes: Uint8Array;
  readonly gzipBytes: Uint8Array | undefined;
  readonly etag: string;
}

interface BunLikeFile {
  stream(): ReadableStream<Uint8Array>;
}

interface BunLikeGlobal {
  readonly file: (path: string) => BunLikeFile;
}

const getBunGlobal = (): BunLikeGlobal | undefined => {
  if (!("Bun" in globalThis)) return undefined;
  const candidate = (globalThis as { readonly Bun?: unknown }).Bun;
  if (typeof candidate === "object" && candidate !== null && "file" in candidate) {
    return candidate as BunLikeGlobal;
  }
  return undefined;
};

interface ConditionalJsonPayload {
  readonly bytes: Uint8Array;
  readonly etag: string;
  readonly vary: string | undefined;
}

const buildConditionalJsonPayload = (body: unknown, etagPrefix: string): ConditionalJsonPayload => {
  const bytes = HttpConditional.textEncoder.encode(JSON.stringify(body));
  const etag = `${etagPrefix}-${HttpConditional.sha256Prefix(bytes)}`;
  const vary = bytes.byteLength >= HttpConditional.GZIP_MIN_BYTES ? "Accept-Encoding" : undefined;
  return { bytes, etag, vary };
};

const respondWithConditionalJsonPayload = (
  request: HttpServerRequest.HttpServerRequest,
  payload: ConditionalJsonPayload,
  cacheControl = HttpConditional.NO_CACHE_CONTROL,
) =>
  HttpConditional.respondWithConditionalBytes(request, {
    data: payload.bytes,
    contentType: "application/json; charset=utf-8",
    etag: payload.etag,
    cacheControl,
  });

const conditionalJson = (
  request: HttpServerRequest.HttpServerRequest,
  body: unknown,
  etagPrefix: string,
  cacheControl = HttpConditional.NO_CACHE_CONTROL,
) =>
  respondWithConditionalJsonPayload(
    request,
    buildConditionalJsonPayload(body, etagPrefix),
    cacheControl,
  );

const createBoundedPayloadCache = (maxEntries: number, maxBytes: number) => {
  const entries = new Map<string, ConditionalJsonPayload>();
  let totalBytes = 0;
  return {
    get: (key: string): ConditionalJsonPayload | undefined => {
      const hit = entries.get(key);
      if (hit === undefined) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set: (key: string, value: ConditionalJsonPayload): void => {
      const existing = entries.get(key);
      if (existing !== undefined) {
        entries.delete(key);
        totalBytes = Math.max(0, totalBytes - existing.bytes.byteLength);
      }
      const bytes = value.bytes.byteLength;
      if (bytes > maxBytes) return;
      while (entries.size > 0 && (entries.size >= maxEntries || totalBytes + bytes > maxBytes)) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        const evicted = entries.get(oldest);
        entries.delete(oldest);
        if (evicted !== undefined) {
          totalBytes = Math.max(0, totalBytes - evicted.bytes.byteLength);
        }
      }
      entries.set(key, value);
      totalBytes += bytes;
    },
  };
};

const createBoundedEntryCache = <T>(maxEntries: number) => {
  const entries = new Map<string, T>();
  return {
    get: (key: string): T | undefined => {
      const hit = entries.get(key);
      if (hit === undefined) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set: (key: string, value: T): void => {
      const existing = entries.get(key);
      if (existing !== undefined) entries.delete(key);
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(key, value);
    },
  };
};

interface CachedEtagEntry {
  readonly etag: string;
  readonly vary: string | undefined;
}

interface CachedSyncEtagEntry extends CachedEtagEntry {
  readonly serverMaxCursor: number;
  readonly globalMaxCursor: number;
}

const resolveRequestOrigin = (request: HttpServerRequest.HttpServerRequest): string => {
  const forwardedProto = HttpConditional.readHeaderValue(request.headers, "x-forwarded-proto")
    ?.split(",")[0]
    ?.trim();
  const forwardedHost = HttpConditional.readHeaderValue(request.headers, "x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  const hostHeader = HttpConditional.readHeaderValue(request.headers, "host");
  const url = new URL(request.url, "http://grace.local");
  const proto =
    forwardedProto !== undefined && forwardedProto.length > 0
      ? forwardedProto
      : url.protocol.replace(/:$/u, "");
  const host =
    forwardedHost !== undefined && forwardedHost.length > 0
      ? forwardedHost
      : hostHeader !== undefined && hostHeader.length > 0
        ? hostHeader
        : url.host;
  return `${proto}://${host}`;
};

const STATIC_MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

const apiRoutes = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const db = yield* Sqlite.Database;
  const store = yield* LibraryStore.LibraryStore;
  const audioMuse = yield* AudioMuseClient.AudioMuseClient;
  const scanner = yield* LibraryScanner.LibraryScanner;
  const lyricsEnricher = yield* LyricsEnricher.LyricsEnricher;
  const losslessUpgrader = yield* LosslessUpgrader.LosslessUpgrader;
  const media = yield* MediaFiles.MediaFiles;
  const auth = yield* AuthService.AuthService;
  const hub = yield* SyncHub.SyncHub;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
  const importBaseUrl = Option.getOrUndefined(config.importUrl ?? Option.none());
  const serverCapabilities = buildServerCapabilities(config, store.environmentId);
  const resolveRecognitionService = () =>
    ProviderSettings.recognitionService(config, store, config.dbPath).pipe(
      Effect.orElseSucceed(() => undefined),
    );
  const statsPayloadCache = createBoundedPayloadCache(128, 4 * 1024 * 1024);
  const listeningStatsPayloadCache = createBoundedPayloadCache(256, 8 * 1024 * 1024);
  const mlPriorsEtagCache = createBoundedEntryCache<CachedEtagEntry>(64);
  const syncDeltaEtagCache = createBoundedEntryCache<CachedSyncEtagEntry>(256);
  const syncEventsEtagCache = createBoundedEntryCache<CachedSyncEtagEntry>(256);

  const acquisitionJson = Effect.fn("Routes.acquisitionJson")(function* (
    request: HttpServerRequest.HttpServerRequest,
    pathAndQuery: string,
    init?: RequestInit,
  ) {
    yield* auth.authenticateRequest(request);
    if (acquisitionBaseUrl === undefined) {
      return json({ error: "acquisition unavailable" }, 503);
    }
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(new URL(pathAndQuery, acquisitionBaseUrl), {
          ...init,
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        }),
      catch: () => "acquisition_unreachable" as const,
    }).pipe(Effect.option);
    if (Option.isNone(response)) return json({ error: "acquisition unavailable" }, 503);
    const payload = yield* Effect.tryPromise({
      try: () => response.value.json() as Promise<unknown>,
      catch: () => "acquisition_invalid_response" as const,
    }).pipe(Effect.option);
    if (Option.isNone(payload)) {
      return json({ error: "invalid provider response" }, 502);
    }
    return yield* HttpConditional.jsonResponse(request, payload.value, response.value.status);
  });

  const acquisitionSearch = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(request.url, "http://grace.local").searchParams.get("q")?.trim() ?? "";
    if (query.length === 0 || query.length > 200) return json({ error: "invalid query" }, 400);
    return yield* acquisitionJson(request, `/youtube/search?q=${encodeURIComponent(query)}`);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
    }),
  );

  const acquisitionCatalogSearch = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(request.url, "http://grace.local").searchParams.get("q")?.trim() ?? "";
    if (query.length === 0 || query.length > 200) return json({ error: "invalid query" }, 400);
    return yield* acquisitionJson(request, `/catalog/search?q=${encodeURIComponent(query)}`);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
    }),
  );

  const acquisitionYoutubeMatch = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = new URL(request.url, "http://grace.local").searchParams;
    const artist = params.get("artist")?.trim() ?? "";
    const title = params.get("title")?.trim() ?? "";
    const durationMs = params.get("durationMs")?.trim() ?? "0";
    if (title.length === 0 || artist.length + title.length > 200) {
      return json({ error: "invalid match query" }, 400);
    }
    return yield* acquisitionJson(
      request,
      `/youtube/match?artist=${encodeURIComponent(artist)}&title=${encodeURIComponent(title)}&durationMs=${encodeURIComponent(durationMs)}`,
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
    }),
  );

  const acquisitionCover = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    if (acquisitionBaseUrl === undefined) {
      return json({ error: "acquisition unavailable" }, 503);
    }
    const targetUrl =
      new URL(request.url, "http://grace.local").searchParams.get("url")?.trim() ?? "";
    if (targetUrl.length === 0 || targetUrl.length > 2048) {
      return json({ error: "invalid cover url" }, 400);
    }
    const upstream = yield* Effect.tryPromise({
      try: () =>
        fetch(new URL(`/cover?url=${encodeURIComponent(targetUrl)}`, acquisitionBaseUrl), {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
        }),
      catch: () => "acquisition_unreachable" as const,
    }).pipe(Effect.option);
    if (Option.isNone(upstream)) {
      return json({ error: "cover unavailable" }, 502);
    }
    if (!upstream.value.ok) {
      return json({ error: "cover unavailable" }, upstream.value.status === 404 ? 404 : 502);
    }
    const bytes = yield* Effect.tryPromise({
      try: async () => new Uint8Array(await upstream.value.arrayBuffer()),
      catch: () => "acquisition_read_failed" as const,
    }).pipe(Effect.option);
    if (Option.isNone(bytes)) return json({ error: "cover unavailable" }, 502);
    return HttpServerResponse.uint8Array(bytes.value, {
      status: 200,
      headers: {
        "content-type": upstream.value.headers.get("content-type") ?? "image/jpeg",
        "cache-control": "public, max-age=86400",
        "x-content-type-options": "nosniff",
      },
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
    }),
  );

  const acquisitionLyrics = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    if (acquisitionBaseUrl === undefined) {
      return json({ error: "acquisition unavailable" }, 503);
    }
    const params = new URL(request.url, "http://grace.local").searchParams;
    const trackIdRaw = params.get("trackId")?.trim() ?? "od_preview";
    const artist = params.get("artist")?.trim() ?? "";
    const title = params.get("title")?.trim() ?? "";
    const album = params.get("album")?.trim() ?? "";
    const durationMs = params.get("durationMs")?.trim() ?? "0";
    if (trackIdRaw.length > 0 && trackIdRaw !== "od_preview") {
      const cached = yield* store
        .getLyricsEntry(TrackId.make(trackIdRaw))
        .pipe(Effect.orElseSucceed(Option.none));
      if (Option.isSome(cached) && cached.value.doc.lines.length > 0) {
        return yield* HttpConditional.jsonResponse(request, cached.value.doc, 200);
      }
    }
    if (artist.length === 0 || title.length === 0 || artist.length + title.length > 200) {
      return json({ error: "invalid lyrics query" }, 400);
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
      return json({ error: "lyrics unavailable" }, 502);
    }
    if (!upstream.value.ok) {
      return json({ error: "lyrics unavailable" }, upstream.value.status === 404 ? 404 : 502);
    }
    const payload = yield* Effect.tryPromise({
      try: () =>
        upstream.value.json() as Promise<{
          level?: unknown;
          extension?: unknown;
          content?: unknown;
        }>,
      catch: () => "acquisition_invalid_response" as const,
    }).pipe(Effect.option);
    if (Option.isNone(payload)) {
      return json({ error: "lyrics unavailable" }, 502);
    }
    if (typeof payload.value.content !== "string" || payload.value.content.trim().length === 0) {
      return json({ error: "lyrics not found" }, 404);
    }
    const ext = typeof payload.value.extension === "string" ? payload.value.extension : undefined;
    const format = detectLyricsFormat(payload.value.content, ext);
    const parsed = parseLyricsByFormat(TrackId.make(trackIdRaw), format, payload.value.content, {
      title,
      artist,
    });
    return yield* HttpConditional.jsonResponse(request, parsed, 200);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
    }),
  );

  const acquisitionUpgradeStart = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    if (!losslessUpgrader.available) {
      return json({ error: "upgrade unavailable" }, 503);
    }
    const rawBody = yield* request.json;
    const body = asRecord(rawBody);
    if (body === undefined) {
      return json({ error: "invalid upgrade request" }, 400);
    }
    const artist = trimString(body.artist);
    const title = trimString(body.title);
    if (
      typeof body.trackId !== "string" ||
      body.trackId.length === 0 ||
      body.trackId.length > 120 ||
      artist.length === 0 ||
      title.length === 0
    ) {
      return json({ error: "invalid upgrade request" }, 400);
    }
    const artworkUrl = optionalTrimmedString(body.artworkUrl);
    const searchQuery = optionalTrimmedString(body.searchQuery, 200);
    const job = losslessUpgrader.start({
      trackId: body.trackId,
      artist,
      title,
      album: trimString(body.album),
      durationMs: clampDurationMs(body.durationMs),
      ...(artworkUrl === undefined ? {} : { artworkUrl }),
      ...(searchQuery === undefined ? {} : { searchQuery }),
    });
    if (job === undefined) return json({ error: "upgrade unavailable" }, 503);
    return json(job, 200);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
    }),
  );

  const acquisitionUpgradeStatus = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    if (!losslessUpgrader.available) {
      return json({ error: "upgrade unavailable" }, 503);
    }
    const params = yield* HttpRouter.params;
    const trackId = params.trackId ?? "";
    const job = losslessUpgrader.get(trackId);
    if (job === undefined) return json({ error: "upgrade not found" }, 404);
    return json(job, 200);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
    }),
  );

  const acquisitionSoulseekSearch = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawBody = yield* request.json;
    const query = trimString(asRecord(rawBody)?.query);
    if (query.length === 0 || query.length > 200) return json({ error: "invalid query" }, 400);
    return yield* acquisitionJson(request, "/soulseek/searches", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
    }),
  );

  const acquisitionSoulseekPoll = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const id = params.id ?? "";
    if (!/^[A-Za-z0-9._-]{1,160}$/u.test(id)) return json({ error: "invalid search id" }, 400);
    return yield* acquisitionJson(request, `/soulseek/searches/${encodeURIComponent(id)}`);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
    }),
  );

  const acquisitionSoulseekTransfer = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawBody = yield* request.json;
    const body = asRecord(rawBody);
    if (
      body === undefined ||
      typeof body.peerUsername !== "string" ||
      typeof body.filename !== "string"
    ) {
      return json({ error: "invalid transfer target" }, 400);
    }
    return yield* acquisitionJson(request, "/soulseek/transfers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
    }),
  );

  const acquisitionSoulseekTransferPoll = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const id = params.id ?? "";
    if (!/^[A-Za-z0-9._-]{1,160}$/u.test(id)) return json({ error: "invalid transfer id" }, 400);
    return yield* acquisitionJson(request, `/soulseek/transfers/${encodeURIComponent(id)}`);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
    }),
  );

  const acquisitionSoulseekImport = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const body = asRecord(rawBody);
    if (
      body === undefined ||
      typeof body.peerUsername !== "string" ||
      typeof body.filename !== "string" ||
      typeof body.title !== "string" ||
      typeof body.artist !== "string"
    ) {
      return json({ error: "invalid import request" }, 400);
    }
    if (importBaseUrl === undefined) return json({ error: "import unavailable" }, 503);
    const upstream = yield* Effect.tryPromise({
      try: () =>
        fetch(new URL("/import", importBaseUrl), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        }),
      catch: () => "import_unreachable" as const,
    }).pipe(Effect.option);
    if (Option.isNone(upstream)) return json({ error: "import unavailable" }, 503);
    const payload = yield* Effect.tryPromise({
      try: () => upstream.value.json() as Promise<unknown>,
      catch: () => "import_invalid_response" as const,
    }).pipe(Effect.orElseSucceed(() => ({ error: "invalid import response" })));
    if (!upstream.value.ok) return json(payload, upstream.value.status);
    const relativePath = (payload as { relativePath?: unknown }).relativePath;
    if (typeof relativePath !== "string") {
      return json({ error: "imported track path is unavailable" }, 502);
    }
    const musicRoot = path.resolve(config.musicDir);
    const importedPath = path.resolve(musicRoot, relativePath);
    const fromMusicRoot = path.relative(musicRoot, importedPath);
    if (
      fromMusicRoot.length === 0 ||
      fromMusicRoot === ".." ||
      fromMusicRoot.startsWith(`..${path.sep}`) ||
      path.isAbsolute(fromMusicRoot)
    ) {
      return json({ error: "invalid imported track path" }, 502);
    }
    const libraryRelativePath = fromMusicRoot.replaceAll("\\", "/");
    const scanResult = yield* scanner.scanPaths([libraryRelativePath]);
    const summary = scanResult.summary;
    if (summary.indexedTracks > 0 || summary.removedTracks > 0) {
      yield* hub.publishLibrary(summary.syncCursor);
    }
    let importedId = scanResult.trackIdsByPath.get(libraryRelativePath);
    if (importedId === undefined) {
      const importedRow = yield* store.getTrackIndexByFilePath(libraryRelativePath);
      if (Option.isSome(importedRow)) {
        importedId = importedRow.value.id;
      }
    }
    if (importedId === undefined) {
      return json({ error: "imported track was not indexed" }, 502);
    }
    const cleaned = yield* cleanupImportedTrackMetadata(
      { store, scanner, acquisitionBaseUrl, importBaseUrl },
      importedId,
    );
    if (cleaned.cleaned && cleaned.cursor !== undefined) {
      yield* hub.publishLibrary(cleaned.cursor);
    }
    const upgradedTrack = yield* store.getTrack(importedId);
    if (Option.isNone(upgradedTrack)) {
      return json({ error: "imported track is unavailable" }, 502);
    }
    return json({
      ...(payload as Record<string, unknown>),
      indexedTracks: summary.indexedTracks,
      upgradedTrack: upgradedTrack.value,
      metadataCleaned: cleaned.cleaned,
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      LibraryScanError: () =>
        Effect.succeed(json({ error: "library scan failed after import" }, 500)),
      LibraryStoreError: () =>
        Effect.succeed(json({ error: "library unavailable after import" }, 500)),
    }),
  );

  const acquisitionYoutubeStream = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    return yield* proxyYoutubeStreamById(request, acquisitionBaseUrl, params.id ?? "");
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
    }),
  );

  const acquisitionDiscoverySave = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const body = asRecord(rawBody) ?? {};
    const rawTrackId = trimString(body.trackId);
    const title = trimString(body.title);
    const artist = trimString(body.artist);
    const album = optionalTrimmedString(body.album) ?? "On Demand";
    const youtubeVideoId = trimString(body.youtubeVideoId);
    const durationMs = clampDurationMs(body.durationMs);
    const artworkUrl = trimString(body.artworkUrl);
    const favorite = body.favorite === true;

    if (!/^od_[A-Za-z0-9_-]{1,80}$/u.test(rawTrackId)) {
      return json({ error: "invalid track id" }, 400);
    }
    if (!/^[A-Za-z0-9_-]{11}$/u.test(youtubeVideoId)) {
      return json({ error: "invalid youtube video id" }, 400);
    }
    if (title.length === 0 || artist.length === 0) {
      return json({ error: "missing title or artist" }, 400);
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
        const hash = HttpConditional.sha256Prefix(fetched.data);
        const existingCover = yield* store.getCoverMeta(hash);
        if (Option.isNone(existingCover)) {
          const optimized = yield* Effect.promise(() =>
            CoverVariants.optimizeCanonicalCover(fetched.data, fetched.mimeType),
          );
          yield* store.upsertCover({
            hash,
            mimeType: optimized.mimeType,
            data: optimized.data,
            sizeBytes: optimized.data.byteLength,
          });
        }
        coverHash = hash;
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
      const trackIds = yield* store.setFavorite(user.id, trackId, true);
      yield* hub.publishFavoriteToggled(user.id, trackId, true, now);
      return json({ track, trackIds }, 200);
    }
    return json({ track }, 200);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const health = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const [dbStatus, libStats] = yield* Effect.all([db.status(), store.stats()]);
    return yield* HttpConditional.jsonResponse(
      request,
      HealthResponse.make({
        status: "ok",
        service: "grace",
        version: config.version,
        runtime: runtimeKind(),
        sqliteWal: dbStatus.sqliteWal,
        fts5Enabled: dbStatus.fts5Enabled,
        incrementalVacuumEnabled: dbStatus.incrementalVacuumEnabled,
        syncCursor: libStats.syncCursor,
      }),
    );
  }).pipe(
    Effect.catchTags({
      DatabaseStatusError: () => Effect.succeed(json({ error: "database unavailable" }, 503)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const me = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    return yield* HttpConditional.jsonResponse(request, user);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const stats = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const [generation, userSyncCursor] = yield* Effect.all([
      store.getStatsGeneration(),
      store.getUserSyncCursor(user.id),
    ]);
    const cacheKey = `${user.id}\0${generation}\0${userSyncCursor}`;
    const cached = statsPayloadCache.get(cacheKey);
    if (cached !== undefined) {
      return yield* respondWithConditionalJsonPayload(request, cached);
    }
    const libStats = yield* store.stats();
    const payload = LibraryStats.make({
      ...libStats,
      syncCursor: userSyncCursor,
    });
    const jsonPayload = buildConditionalJsonPayload(payload, `stats-${user.id}`);
    statsPayloadCache.set(cacheKey, jsonPayload);
    return yield* respondWithConditionalJsonPayload(request, jsonPayload);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const searchTracks = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const query = url.searchParams.get("q") ?? "";
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
    const tracks = yield* store.searchTracks(query, Number.isFinite(limitParam) ? limitParam : 50);
    return yield* conditionalJson(request, TrackSearchResponse.make({ query, tracks }), "tracks");
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "search unavailable" }, 503)),
    }),
  );

  const syncDelta = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const rawCursor = Number.parseInt(url.searchParams.get("cursor") ?? "0", 10);
    const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
    const cursor = Number.isFinite(rawCursor) ? rawCursor : 0;
    const limit = Number.isFinite(rawLimit) ? rawLimit : 100;
    const cacheKey = `${user.id}\0${cursor}\0${limit}`;
    const globalMaxBefore = yield* store.getGlobalSyncCursor();
    const cached = syncDeltaEtagCache.get(cacheKey);
    if (
      cached !== undefined &&
      HttpConditional.matchesIfNoneMatch(
        HttpConditional.readHeaderValue(request.headers, "if-none-match"),
        cached.etag,
      ) &&
      globalMaxBefore === cached.globalMaxCursor
    ) {
      return HttpConditional.notModifiedResponse(
        cached.etag,
        HttpConditional.NO_CACHE_CONTROL,
        cached.vary,
      );
    }
    const delta = yield* store.syncDelta(cursor, limit, user.id);
    const jsonPayload = buildConditionalJsonPayload(
      delta,
      `sync-${user.id}-${delta.fromCursor}-${delta.cursor}-${delta.serverMaxCursor ?? 0}`,
    );
    syncDeltaEtagCache.set(cacheKey, {
      etag: jsonPayload.etag,
      vary: jsonPayload.vary,
      serverMaxCursor: delta.serverMaxCursor ?? 0,
      globalMaxCursor: globalMaxBefore,
    });
    return yield* respondWithConditionalJsonPayload(request, jsonPayload);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "sync unavailable" }, 503)),
    }),
  );

  const syncEvents = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const rawCursor = Number.parseInt(url.searchParams.get("cursor") ?? "0", 10);
    const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
    const cursor = Number.isFinite(rawCursor) ? rawCursor : 0;
    const limit = Number.isFinite(rawLimit) ? rawLimit : 100;
    const cacheKey = `${user.id}\0${cursor}\0${limit}`;
    const globalMaxBefore = yield* store.getGlobalSyncCursor();
    const cached = syncEventsEtagCache.get(cacheKey);
    if (
      cached !== undefined &&
      HttpConditional.matchesIfNoneMatch(
        HttpConditional.readHeaderValue(request.headers, "if-none-match"),
        cached.etag,
      ) &&
      globalMaxBefore === cached.globalMaxCursor
    ) {
      return HttpConditional.notModifiedResponse(
        cached.etag,
        HttpConditional.NO_CACHE_CONTROL,
        cached.vary,
      );
    }
    const feed = yield* store.listSyncEvents(user.id, cursor, limit);
    const jsonPayload = buildConditionalJsonPayload(
      feed,
      `events-${user.id}-${feed.fromCursor}-${feed.cursor}-${feed.serverMaxCursor}`,
    );
    syncEventsEtagCache.set(cacheKey, {
      etag: jsonPayload.etag,
      vary: jsonPayload.vary,
      serverMaxCursor: feed.serverMaxCursor,
      globalMaxCursor: globalMaxBefore,
    });
    return yield* respondWithConditionalJsonPayload(request, jsonPayload);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "sync unavailable" }, 503)),
    }),
  );

  const postMutation = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const envelope = yield* decodeMutationEnvelope(rawBody);
    const result = yield* store.applyMutation(user.id, envelope);
    if (result.receipt.applied) {
      if (result.favoriteDelta !== undefined) {
        yield* hub.publishFavoriteToggled(
          user.id,
          result.favoriteDelta.trackId,
          result.favoriteDelta.favorite,
          result.favoriteDelta.updatedAtMs,
        );
      } else if (result.favoriteTrackIds !== undefined) {
        yield* hub.publishFavorites(user.id, result.favoriteTrackIds);
      }
      if (result.queueStatePatch !== undefined) {
        yield* hub.publishQueueState(result.queueStatePatch);
      } else if (result.queue !== undefined) {
        yield* hub.publishQueue(result.queue);
      }
      if (result.historyEntry !== undefined) {
        yield* hub.publishHistory(user.id, result.historyEntry);
      }
    }
    return yield* HttpConditional.jsonResponse(request, result.receipt);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid mutation envelope" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "mutation failed" }, 503)),
    }),
  );

  const getHistory = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "24", 10);
    const limit = Number.isFinite(limitParam) ? limitParam : 24;
    const entries = yield* store.listHistory(user.id, limit);
    return yield* conditionalJson(
      request,
      ListeningHistoryResponse.make({ entries }),
      `history-${user.id}-${limit}`,
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "history unavailable" }, 503)),
    }),
  );

  const getHistoryStats = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const rawRange = url.searchParams.get("range") ?? "30d";
    const range: ListeningStatsRange =
      rawRange === "7d" ||
      rawRange === "30d" ||
      rawRange === "90d" ||
      rawRange === "365d" ||
      rawRange === "all"
        ? rawRange
        : "30d";
    const rawTz = Number.parseInt(url.searchParams.get("tzOffsetMin") ?? "0", 10);
    const tzOffsetMin = Number.isFinite(rawTz) ? rawTz : 0;
    const generation = yield* store.getStatsGeneration();
    const nowMs = yield* Clock.currentTimeMillis;
    const clampedTz = Math.max(-840, Math.min(840, Math.trunc(tzOffsetMin)));
    const dayBucket = Math.floor((nowMs + clampedTz * 60_000) / 86_400_000);
    const cacheKey = `${user.id}\0${range}\0${tzOffsetMin}\0${generation}\0${dayBucket}`;
    const cached = listeningStatsPayloadCache.get(cacheKey);
    if (cached !== undefined) {
      return yield* respondWithConditionalJsonPayload(request, cached);
    }
    const stats = yield* store.getListeningStats(user.id, range, tzOffsetMin);
    const jsonPayload = buildConditionalJsonPayload(
      stats,
      `history-stats-${user.id}-${range}-${tzOffsetMin}`,
    );
    listeningStatsPayloadCache.set(cacheKey, jsonPayload);
    return yield* respondWithConditionalJsonPayload(request, jsonPayload);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "history stats unavailable" }, 503)),
    }),
  );

  const exportHistory = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "10000", 10);
    const limit = Number.isFinite(limitParam) ? limitParam : 10_000;
    const events = yield* store.exportPlayEvents(user.id, limit);
    const exportedAtMs = yield* Clock.currentTimeMillis;
    return yield* HttpConditional.jsonResponse(request, {
      format: "listenbrainz",
      exportedAtMs,
      username: user.username,
      count: events.length,
      listens: events.map((event) => ({
        listened_at: Math.floor(event.playedAtMs / 1000),
        track_metadata: {
          artist_name: event.artist,
          track_name: event.title,
          release_name: event.album,
          additional_info: {
            duration_ms: event.durationMs,
            media_player: "Grace",
            ...(event.trackId !== undefined ? { grace_track_id: event.trackId } : {}),
            grace_source: event.source,
          },
        },
      })),
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "history export unavailable" }, 503)),
    }),
  );

  const getHistoryMlPriors = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const rawTz = Number.parseInt(url.searchParams.get("tzOffsetMin") ?? "0", 10);
    const tzOffsetMin = Number.isFinite(rawTz) ? rawTz : 0;
    const generation = yield* store.getStatsGeneration();
    const maxPlayEventId = yield* store.getMaxPlayEventId();
    const cacheKey = `${user.id}\0${tzOffsetMin}\0${generation}\0${maxPlayEventId}`;
    const cached = mlPriorsEtagCache.get(cacheKey);
    if (
      cached !== undefined &&
      HttpConditional.matchesIfNoneMatch(
        HttpConditional.readHeaderValue(request.headers, "if-none-match"),
        cached.etag,
      )
    ) {
      return HttpConditional.notModifiedResponse(
        cached.etag,
        HttpConditional.NO_CACHE_CONTROL,
        cached.vary,
      );
    }
    const priors = yield* store.getHistoryMlPriors(user.id, tzOffsetMin);
    const jsonPayload = buildConditionalJsonPayload(
      priors,
      `history-ml-priors-${user.id}-${tzOffsetMin}`,
    );
    mlPriorsEtagCache.set(cacheKey, { etag: jsonPayload.etag, vary: jsonPayload.vary });
    return yield* respondWithConditionalJsonPayload(request, jsonPayload);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "history priors unavailable" }, 503)),
    }),
  );

  const postHistoryPlay = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const input = yield* decodeRecordPlayInput(rawBody);
    const recorded = yield* store.recordPlay(user.id, input);
    yield* hub.publishHistory(user.id, recorded.entry);
    return yield* HttpConditional.jsonResponse(request, recorded.entry);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid history payload" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "history unavailable" }, 503)),
    }),
  );

  const getFederatedModel = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const model = yield* store.getFederatedModel();
    return yield* HttpConditional.jsonResponse(request, model);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "federated model unavailable" }, 503)),
    }),
  );

  const postFederatedModelUpdate = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const input = yield* decodeFederatedModelUpdateInput(rawBody);
    const result = yield* store.submitFederatedModelUpdate(input);
    return yield* HttpConditional.jsonResponse(request, result);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid federated model update" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "federated model unavailable" }, 503)),
    }),
  );

  const triggerScan = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    yield* auth.requireAdmin(user);
    const summary = yield* scanner.scanNow();
    if (summary.indexedTracks > 0 || summary.removedTracks > 0) {
      yield* hub.publishLibrary(summary.syncCursor);
    }
    return yield* HttpConditional.jsonResponse(request, summary);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      ForbiddenError: () => Effect.succeed(json({ error: "forbidden" }, 403)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
      LibraryScanError: () => Effect.succeed(json({ error: "scan failed" }, 500)),
    }),
  );

  const streamTrack = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing track id");
    if (typeof rawId !== "string") return rawId;
    const found = yield* store.getTrackFile(TrackId.make(rawId));
    if (Option.isNone(found)) {
      return json({ error: "track not found" }, 404);
    }
    if (found.value.filePath.startsWith("youtube://")) {
      return yield* proxyYoutubeStreamById(
        request,
        acquisitionBaseUrl,
        found.value.filePath.slice("youtube://".length),
      );
    }
    const url = new URL(request.url, "http://grace.local");
    return yield* media.streamTrack(
      buildStreamTrackInput(request, found.value, url.searchParams, "bitrate"),
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
      MediaFileNotFoundError: () => Effect.succeed(json({ error: "media file not found" }, 404)),
      MediaFilePathViolationError: () => Effect.succeed(json({ error: "forbidden path" }, 403)),
      MediaFileRangeError: ({ sizeBytes }) =>
        Effect.succeed(rangeNotSatisfiableResponse(sizeBytes)),
      MediaFileReadError: () => Effect.succeed(json({ error: "media read failed" }, 500)),
    }),
  );

  const prewarmTrack = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing track id");
    if (typeof rawId !== "string") return rawId;
    const found = yield* store.getTrackFile(TrackId.make(rawId));
    if (Option.isNone(found)) {
      return json({ error: "track not found" }, 404);
    }
    if (found.value.filePath.startsWith("youtube://")) {
      return json({ accepted: true, trackId: found.value.track.id }, 202);
    }
    const { track } = found.value;
    const coverHash = track.coverHash;
    const url = new URL(request.url, "http://grace.local");
    const transcode = MediaFiles.parseOpusTranscodeOptions(
      url.searchParams.get("format"),
      url.searchParams.get("bitrate"),
    );
    const coverFormat =
      coverHash !== undefined
        ? CoverVariants.selectCoverFormat(
            HttpConditional.readHeaderValue(request.headers, "accept"),
          )
        : "webp";
    const warmAudio =
      transcode !== undefined && track.codec !== transcode.format
        ? media
            .prewarmTrack({
              trackId: track.id,
              relPath: found.value.filePath,
              codec: track.codec,
              mtimeMs: found.value.mtimeMs,
              sizeBytes: track.sizeBytes,
              transcode,
            })
            .pipe(Effect.ignore)
        : Effect.void;
    const warmCover =
      coverHash !== undefined
        ? Effect.gen(function* () {
            const acceptHeader = HttpConditional.readHeaderValue(request.headers, "accept");
            const meta = yield* store.getCoverMeta(coverHash);
            const widths: ReadonlyArray<CoverVariants.CoverWidth> =
              Option.isSome(meta) &&
              meta.value.mimeType === "image/avif" &&
              CoverVariants.acceptsCoverFormat(acceptHeader, "image/avif")
                ? [128]
                : [128, 1024];
            yield* Effect.forEach(
              widths,
              (width) =>
                CoverVariants.getOrCreateVariant({
                  dbPath: config.dbPath,
                  hash: coverHash,
                  width,
                  format: coverFormat,
                  loadOriginal: store.getCover(coverHash),
                }).pipe(Effect.ignore),
              { concurrency: 2, discard: true },
            );
          }).pipe(Effect.ignore)
        : Effect.void;
    yield* Effect.all([warmCover, warmAudio], { concurrency: 2, discard: true }).pipe(
      Effect.ignore,
      Effect.forkDetach,
    );
    return json({ accepted: true, trackId: track.id }, 202);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const trackLyrics = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing track id");
    if (typeof rawId !== "string") return rawId;
    const trackId = TrackId.make(rawId);
    const foundFile = yield* store.getTrackFile(trackId);
    const enriched = yield* lyricsEnricher.enrichTrack(trackId);
    if (Option.isSome(enriched)) {
      return yield* conditionalJson(request, enriched.value, `lyrics-${rawId}`);
    }
    const entry = yield* store.getLyricsEntry(trackId);
    const cachedDoc = Option.isSome(entry) ? entry.value.doc : null;
    if (cachedDoc !== null && !isPoisonedPlainLyricsDocument(cachedDoc)) {
      const backfilled = backfillMissingRomanizations(cachedDoc);
      if (backfilled !== null) {
        const now = yield* Clock.currentTimeMillis;
        yield* store.upsertLyrics(backfilled, now).pipe(Effect.ignore);
        return yield* conditionalJson(request, backfilled, `lyrics-${rawId}`);
      }
      return yield* conditionalJson(request, cachedDoc, `lyrics-${rawId}`);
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
        return yield* conditionalJson(request, repaired, `lyrics-${rawId}`);
      }
    }
    return json({ error: "lyrics not found" }, 404);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "lyrics unavailable" }, 503)),
    }),
  );

  const trackLyricsCandidates = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = params.id;
    if (rawId === undefined || rawId.length === 0) {
      return json({ error: "missing track id" }, 400);
    }
    if (acquisitionBaseUrl === undefined) {
      return json({ error: "acquisition unavailable" }, 503);
    }
    const trackId = TrackId.make(rawId);
    const trackFileOpt = yield* store.getTrackFile(trackId);
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const parsed = yield* decodeTrackLyricsCandidatesRequest(
      typeof rawBody === "object" && rawBody !== null ? rawBody : {},
    );

    const track = Option.isSome(trackFileOpt) ? trackFileOpt.value.track : null;
    const customQuery = parsed.query?.trim() ?? "";
    const queryTitle = parsed.title?.trim() || track?.title || "";
    const queryArtist = parsed.artist?.trim() || track?.artist || "";
    const durationMs = parsed.durationMs ?? track?.durationMs ?? 0;

    if (customQuery.length === 0 && queryTitle.length === 0) {
      return json({ error: "missing lyrics search query" }, 400);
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
      return json({ error: "acquisition unavailable" }, 503);
    }
    const payload = yield* Effect.tryPromise({
      try: () =>
        upstream.value.json() as Promise<{
          query?: unknown;
          candidates?: ReadonlyArray<LyricsCandidate>;
          error?: unknown;
        }>,
      catch: () => "acquisition_invalid_response" as const,
    }).pipe(Effect.option);
    if (Option.isNone(payload)) {
      return json({ error: "invalid provider response" }, 502);
    }
    if (!upstream.value.ok) {
      return json(payload.value, upstream.value.status);
    }

    const effectiveQuery =
      typeof payload.value.query === "string"
        ? payload.value.query
        : customQuery || `${queryArtist} ${queryTitle}`.trim();
    const candidates = Array.isArray(payload.value.candidates) ? payload.value.candidates : [];

    return yield* HttpConditional.jsonResponse(
      request,
      TrackLyricsCandidatesResponse.make({
        trackId,
        query: effectiveQuery,
        candidates,
      }),
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      SchemaError: () => Effect.succeed(json({ error: "invalid lyrics search request" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const applyTrackLyrics = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = params.id;
    if (rawId === undefined || rawId.length === 0) {
      return json({ error: "missing track id" }, 400);
    }
    const trackId = TrackId.make(rawId);
    const trackFileOpt = yield* store.getTrackFile(trackId);
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const parsed = yield* decodeApplyTrackLyricsRequest(
      typeof rawBody === "object" && rawBody !== null ? rawBody : {},
    );

    let rawContent = parsed.content ?? "";
    let formatHint: string | undefined = parsed.format;
    let extensionHint: string | undefined;

    if (rawContent.trim().length === 0 && parsed.candidateId !== undefined) {
      if (acquisitionBaseUrl === undefined) {
        return json({ error: "acquisition unavailable" }, 503);
      }
      const upstream = yield* Effect.tryPromise({
        try: () =>
          fetch(
            new URL(
              `/lyrics/candidate/${encodeURIComponent(parsed.candidateId!)}`,
              acquisitionBaseUrl,
            ),
            {
              method: "GET",
              redirect: "error",
              signal: AbortSignal.timeout(10_000),
            },
          ),
        catch: () => "acquisition_unreachable" as const,
      }).pipe(Effect.option);
      if (Option.isNone(upstream)) {
        return json({ error: "acquisition unavailable" }, 503);
      }
      if (!upstream.value.ok) {
        return json({ error: "lyrics selection expired, please search again" }, 404);
      }
      const payload = yield* Effect.tryPromise({
        try: () =>
          upstream.value.json() as Promise<{
            content?: unknown;
            format?: unknown;
            extension?: unknown;
          }>,
        catch: () => "acquisition_invalid_response" as const,
      }).pipe(Effect.option);
      if (Option.isNone(payload) || typeof payload.value.content !== "string") {
        return json({ error: "invalid lyrics candidate" }, 502);
      }
      rawContent = payload.value.content;
      if (typeof payload.value.format === "string") formatHint = payload.value.format;
      if (typeof payload.value.extension === "string") extensionHint = payload.value.extension;
    }

    if (rawContent.trim().length === 0) {
      return json({ error: "missing lyrics content" }, 400);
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
      return json({ error: "lyrics had no usable lines" }, 422);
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

    return yield* HttpConditional.jsonResponse(
      request,
      ApplyTrackLyricsResponse.make({
        lyrics: doc,
        ...(cursor !== undefined ? { cursor } : {}),
      }),
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      SchemaError: () => Effect.succeed(json({ error: "invalid lyrics apply request" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const generatedCover = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = new URL(request.url, "http://grace.local").searchParams;
    return yield* generatedCoverResponse(
      request,
      params.get("album") ?? "",
      params.get("artist") ?? "",
      params.get("title") ?? "",
      CoverVariants.parseCoverWidth(params.get("w")),
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
    }),
  );

  const coverAsset = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const hash = routeParamOrError(params.hash, "missing cover hash");
    if (typeof hash !== "string") return hash;

    const meta = yield* store.getCoverMeta(hash);
    if (Option.isNone(meta)) {
      return json({ error: "cover not found" }, 404);
    }

    const requestedWidth = CoverVariants.parseCoverWidth(
      new URL(request.url, "http://grace.local").searchParams.get("w"),
    );
    return yield* coverAssetResponse(request, config.dbPath, meta.value, requestedWidth, {
      allowCanonicalAvifPassthrough: true,
      notFound: () => Effect.succeed(json({ error: "cover not found" }, 404)),
      store,
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "cover unavailable" }, 503)),
    }),
  );

  const getQueue = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const queue = yield* store.getQueue(user.id);
    return yield* conditionalJson(request, queue, `queue-${user.id}-${queue.revision}`);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "queue unavailable" }, 503)),
    }),
  );

  const putQueue = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const input = yield* decodeUpdatePlaybackQueueInput(rawBody);
    const saved = yield* store.saveQueue(user.id, input);
    yield* hub.publishQueue(saved);
    return yield* HttpConditional.jsonResponse(request, saved);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid queue payload" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "queue unavailable" }, 503)),
    }),
  );

  const updateQueueState = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const input = yield* decodeUpdatePlaybackStateInput(rawBody);
    const res = yield* store.updatePlaybackState(user.id, input);
    if (!res.applied) {
      return json({ error: "queue revision mismatch", queue: res.queue }, 409);
    }
    yield* hub.publishQueueState(res.statePatch);
    return yield* HttpConditional.jsonResponse(request, res.statePatch);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid queue state payload" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "queue unavailable" }, 503)),
    }),
  );

  const liveWs = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, "http://grace.local");
    const user = url.searchParams.has("ticket")
      ? yield* auth.consumeWsTicket(url.searchParams.get("ticket") ?? "")
      : yield* auth.authenticateRequest(request);
    const [syncCursor, queue, playlists] = yield* Effect.all([
      store.getUserSyncCursor(user.id),
      store.getQueue(user.id),
      store.listPlaylists(user.id),
    ]);
    const socket = yield* request.upgrade;

    yield* Effect.scoped(
      Effect.gen(function* () {
        const { write } = yield* socket.writer;
        const { pull } = yield* socket.reader;
        const sendEncoded = (encoded: string) =>
          write(encoded).pipe(
            Effect.catchCause((cause) => Effect.logError("liveWs send failed", cause)),
          );
        const send = (message: WsServerMessage) =>
          encodeWsServerMessage(message).pipe(Effect.flatMap(sendEncoded));

        yield* send(
          WsServerMessage.cases.Hello.make({
            playlists,
            user,
            syncCursor,
            queue,
            environmentId: store.environmentId,
            capabilities: serverCapabilities,
          }),
        );

        const handleFrame = Effect.fnUntraced(function* (raw: string | Uint8Array) {
          const text = typeof raw === "string" ? raw : textDecoder.decode(raw);
          const parsedOpt = yield* decodeWsClientMessageJson(text).pipe(Effect.option);
          if (Option.isNone(parsedOpt)) return;
          const parsed = parsedOpt.value;
          if (parsed._tag === "Ping") {
            const now = yield* Clock.currentTimeMillis;
            yield* send(WsServerMessage.cases.Pong.make({ serverTimeMs: now }));
            return;
          }
          if (parsed._tag === "UpdatePlaybackState") {
            const res = yield* store.updatePlaybackState(user.id, parsed.input);
            if (res.applied) {
              yield* hub.publishQueueState(res.statePatch);
            } else {
              yield* send(WsServerMessage.cases.QueueUpdated.make({ queue: res.queue }));
            }
            return;
          }
          const saved = yield* store.saveQueue(user.id, parsed.input);
          yield* hub.publishQueue(saved);
        });

        const syncStream = hub.streamForUser(user.id).pipe(
          Stream.runForEach(sendEncoded),
          Effect.catchTags({
            SlowConsumerError: () =>
              write(new Socket.CloseEvent(1013, "slow_consumer")).pipe(Effect.ignore),
          }),
        );
        const pullLoop = pull.pipe(
          Effect.flatMap((batch) =>
            Effect.forEach(batch, (chunk) => handleFrame(chunk), { discard: true }),
          ),
          Effect.forever,
          Effect.catchCause((cause) => Effect.logError("liveWs connection failed", cause)),
        );

        yield* Effect.raceFirst(syncStream, pullLoop);
      }).pipe(Effect.catchCause((cause) => Effect.logError("liveWs session failed", cause))),
    );

    return HttpServerResponse.empty();
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "websocket upgrade required" }, 426)),
      LibraryStoreError: () => Effect.succeed(json({ error: "sync unavailable" }, 503)),
    }),
  );

  const importYoutubeMusic = Effect.fn("Routes.importYoutubeMusic")(
    function* (commit: boolean) {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const user = yield* auth.authenticateRequest(request);
      const body = yield* request.json;
      const options = commit ? yield* decodeYoutubeMusicCommit(body) : undefined;
      const payload = options?.payload ?? (yield* decodeYoutubeMusicInput(body));
      const data = yield* YoutubeMusicImport.readInput(payload, yield* Clock.currentTimeMillis);
      const result = yield* store.importYoutubeMusic(user.id, data, options, {
        acquisitionAvailable: acquisitionBaseUrl !== undefined,
      });
      if (result.libraryCursor !== undefined) {
        yield* hub.publishLibrary(result.libraryCursor);
      }
      if (result.favorites)
        yield* hub.publishFavorites(
          user.id,
          result.favorites.trackIds,
          result.favorites.favoritedAtMs,
        );
      if (result.playlists) yield* hub.publishPlaylists(user.id, result.playlists);
      if (result.createdTracks && result.createdTracks.length > 0 && losslessUpgrader.available) {
        // Seed a small initial batch; periodic sweepSavedOnDemand handles the rest safely.
        for (const track of result.createdTracks.slice(0, 5)) {
          yield* losslessUpgrader.enqueueSavedTrack(track);
        }
      }
      return json(result.report);
    },
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid request" }, 400)),
      SchemaError: () =>
        Effect.succeed(json({ error: "invalid YouTube Music export or options" }, 400)),
      InvalidYoutubeMusicExport: () =>
        Effect.succeed(json({ error: "invalid YouTube Music file" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "import unavailable" }, 503)),
    }),
  );

  const getFavorites = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const entries = yield* store.listFavoriteEntries(user.id);
    const trackIds = entries.map((entry) => entry.trackId);
    const favoritedAtMs = buildFavoritedAtMs(entries);
    return yield* conditionalJson(request, { trackIds, favoritedAtMs }, `favorites-${user.id}`);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "favorites unavailable" }, 503)),
    }),
  );

  const toggleTrackFavorite = Effect.fn("Routes.toggleTrackFavorite")(
    function* (favorite: boolean) {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const user = yield* auth.authenticateRequest(request);
      const params = yield* HttpRouter.params;
      const rawId = routeParamOrError(params.id, "missing track id");
      if (typeof rawId !== "string") return rawId;
      const trackId = TrackId.make(rawId);
      if (favorite) {
        const existing = yield* store.getTrack(trackId);
        if (Option.isNone(existing)) {
          return json({ error: "track not found" }, 404);
        }
      }
      const now = yield* Clock.currentTimeMillis;
      const trackIds = yield* store.setFavorite(user.id, trackId, favorite);
      const entries = yield* store.listFavoriteEntries(user.id);
      const favoritedAtMs = buildFavoritedAtMs(entries);
      yield* hub.publishFavoriteToggled(user.id, trackId, favorite, now);
      return yield* HttpConditional.jsonResponse(request, { trackIds, favoritedAtMs });
    },
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "favorites unavailable" }, 503)),
    }),
  );

  const listTokens = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const tokens = yield* store.listApiTokens(user.id);
    return yield* HttpConditional.jsonResponse(request, { tokens });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "tokens unavailable" }, 503)),
    }),
  );

  const createToken = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const parsed = yield* decodeCreateTokenBody(rawBody);
    const created = yield* auth.createApiToken(user, parsed.label ?? "Mobile device");
    return yield* HttpConditional.jsonResponse(
      request,
      {
        token: created.token,
        id: created.record.id,
        label: created.record.label,
        createdAtMs: created.record.createdAtMs,
      },
      201,
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      SchemaError: () => Effect.succeed(json({ error: "invalid token request" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "tokens unavailable" }, 503)),
    }),
  );

  const deleteToken = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing token id");
    if (typeof rawId !== "string") return rawId;
    const deleted = yield* store.revokeApiToken(user.id, rawId);
    if (!deleted) {
      return json({ error: "token not found" }, 404);
    }
    return yield* HttpConditional.jsonResponse(request, { revoked: true, id: rawId });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "tokens unavailable" }, 503)),
    }),
  );

  const mobileLogin = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const codeChallenge = url.searchParams.get("code_challenge")?.trim();
    const codeChallengeMethod = url.searchParams.get("code_challenge_method")?.trim();
    const state = url.searchParams.get("state")?.trim();
    if (codeChallengeMethod !== undefined && codeChallengeMethod.length > 0) {
      if (codeChallengeMethod !== "S256") {
        return json({ error: "unsupported code_challenge_method" }, 400);
      }
      if (codeChallenge === undefined || codeChallenge.length === 0) {
        return json({ error: "missing code_challenge" }, 400);
      }
    }
    const issued = yield* auth.issueMobileLoginCode(user, {
      codeChallenge,
      codeChallengeMethod,
      state,
    });
    const callbackParams = new URLSearchParams({ code: issued.code });
    if (state !== undefined && state.length > 0) {
      callbackParams.set("state", state);
    }
    const callbackUrl = `grace://auth/callback?${callbackParams.toString()}`;
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="theme-color" content="#F7F8FF" media="(prefers-color-scheme: light)" />
  <meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)" />
  <meta http-equiv="refresh" content="0;url=${callbackUrl}" />
  <title>Sign in to Grace</title>
  <style>
    :root { color-scheme: light dark; --ground: #F7F8FF; --surface: #E8EAF4; --ink: #151622; --quiet: #606176; --border: rgba(21,22,34,0.12); --iris: #384FAD; --iris-ink: #FFFFFF; }
    @media (prefers-color-scheme: dark) {
      :root { --ground: #000000; --surface: #191A21; --ink: #F5F3FA; --quiet: #ABAAB8; --border: rgba(245,243,250,0.14); --iris: #B4C3FF; --iris-ink: #152352; }
    }
    body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: var(--ground); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; padding: 24px; }
    .card { max-width: 360px; width: 100%; background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 24px; text-align: center; box-sizing: border-box; }
    h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
    p { margin: 0 0 20px; font-size: 14px; color: var(--quiet); }
    a { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; background: var(--iris); color: var(--iris-ink); text-decoration: none; font-weight: 600; font-size: 14px; padding: 0 20px; border-radius: 999px; }
    a:focus-visible { outline: 2px solid var(--iris); outline-offset: 2px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Signed in as ${user.displayName.replace(/[<>&"']/gu, "")}</h1>
    <p>Returning to the Grace app...</p>
    <a href="${callbackUrl}">Open Grace</a>
  </div>
  <script>window.location.replace("${callbackUrl}");</script>
</body>
</html>`;
    return HttpServerResponse.text(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const pairRateWindow = new Map<string, Array<number>>();
  const PAIR_RATE_WINDOW_MS = 5 * 60_000;
  const checkPairRateLimit = Effect.fn("Routes.checkPairRateLimit")(function* (
    request: HttpServerRequest.HttpServerRequest,
    bucket: string,
    maxHits: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const clientIp =
      HttpConditional.readHeaderValue(request.headers, "x-real-ip") ??
      HttpConditional.readHeaderValue(request.headers, "x-forwarded-for")?.split(",")[0]?.trim() ??
      "local";
    const key = `${bucket}:${clientIp}`;
    const existing = pairRateWindow.get(key) ?? [];
    const recent = existing.filter((ts) => now - ts < PAIR_RATE_WINDOW_MS);
    if (recent.length >= maxHits) {
      pairRateWindow.set(key, recent);
      return false;
    }
    recent.push(now);
    pairRateWindow.set(key, recent);
    if (pairRateWindow.size > 512) {
      for (const [entryKey, hits] of pairRateWindow) {
        if (hits.every((ts) => now - ts >= PAIR_RATE_WINDOW_MS)) {
          pairRateWindow.delete(entryKey);
        }
      }
    }
    return true;
  });

  const mobileExchange = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const allowed = yield* checkPairRateLimit(request, "exchange", 20);
    if (!allowed) {
      return json({ error: "too many pairing attempts, wait a few minutes" }, 429);
    }
    const rawBody = yield* request.json;
    const parsed = yield* decodeMobileExchangeRequest(rawBody);
    const result = yield* auth.exchangeMobileLoginCode(
      parsed.code,
      parsed.label ?? "Android phone",
      {
        codeVerifier: parsed.codeVerifier,
        state: parsed.state,
      },
    );
    return yield* HttpConditional.jsonResponse(request, {
      token: result.token,
      id: result.record.id,
      label: result.record.label,
      user: result.user,
    });
  }).pipe(
    Effect.catchTags({
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid exchange payload" }, 400)),
      UnauthorizedError: () => Effect.succeed(json({ error: "invalid or expired code" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const logout = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const authHeader = HttpConditional.readHeaderValue(request.headers, "authorization");
    if (authHeader !== undefined && /^bearer\s+/iu.test(authHeader)) {
      const rawToken = authHeader.replace(/^bearer\s+/iu, "").trim();
      if (rawToken.length > 0) {
        yield* auth.revokePresentingToken(rawToken);
      }
    }
    return yield* HttpConditional.jsonResponse(request, { ok: true });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const wsTicket = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const issued = yield* auth.issueWsTicket(user);
    return yield* HttpConditional.jsonResponse(request, WsTicketResponse.make(issued));
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const mobilePair = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const issued = yield* auth.issueMobileLoginCode(user, { short: true });
    const origin = resolveRequestOrigin(request);
    const pairUri = `grace://pair?server=${encodeURIComponent(origin)}&code=${encodeURIComponent(issued.code)}`;
    return yield* HttpConditional.jsonResponse(
      request,
      MobilePairResponse.make({
        code: issued.code,
        expiresAtMs: issued.expiresAtMs,
        pairUri,
      }),
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const deviceCodeCreate = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const allowed = yield* checkPairRateLimit(request, "device-code", 20);
    if (!allowed) {
      return json({ error: "too many device code requests, wait a few minutes" }, 429);
    }
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const parsed = yield* decodeDeviceCodeRequest(rawBody);
    const issued = yield* auth.issueDevicePairCode(parsed.label);
    return yield* HttpConditional.jsonResponse(
      request,
      DeviceCodeResponse.make({
        code: issued.code,
        secret: issued.secret,
        expiresAtMs: issued.expiresAtMs,
      }),
    );
  }).pipe(
    Effect.catchTags({
      SchemaError: () => Effect.succeed(json({ error: "invalid device code payload" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const deviceCodeApprove = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const allowed = yield* checkPairRateLimit(request, "device-approve", 20);
    if (!allowed) {
      return json({ error: "too many approval attempts, wait a few minutes" }, 429);
    }
    const rawBody = yield* request.json;
    const parsed = yield* decodeDeviceCodeApproveRequest(rawBody);
    const approved = yield* auth.approveDevicePairCode(user, parsed.code);
    return yield* HttpConditional.jsonResponse(
      request,
      DeviceCodeApproveResponse.make({
        ok: true,
        label: approved.label,
      }),
    );
  }).pipe(
    Effect.catchTags({
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid device approval payload" }, 400)),
      UnauthorizedError: () => Effect.succeed(json({ error: "invalid or expired code" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const deviceCodePoll = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawBody = yield* request.json;
    const parsed = yield* decodeDeviceCodePollRequest(rawBody);
    const result = yield* auth.pollDevicePairCode(parsed.secret);
    if (result.status === "expired") {
      return json(DeviceCodePollResponse.make({ status: "expired" }), 410);
    }
    if (result.status === "pending") {
      return yield* HttpConditional.jsonResponse(
        request,
        DeviceCodePollResponse.make({
          status: "pending",
          expiresAtMs: result.expiresAtMs,
        }),
      );
    }
    return yield* HttpConditional.jsonResponse(
      request,
      DeviceCodePollResponse.make({
        status: "approved",
        token: result.token,
        id: result.record.id,
        label: result.record.label,
        user: result.user,
      }),
    );
  }).pipe(
    Effect.catchTags({
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid poll payload" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const trackSimilar = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing track id");
    if (typeof rawId !== "string") return rawId;
    const found = yield* store.getTrack(TrackId.make(rawId));
    if (Option.isNone(found)) {
      return json({ error: "track not found" }, 404);
    }
    const url = new URL(request.url, "http://grace.local");
    const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "25", 10);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 25;
    const result = yield* audioMuse.similarTracks(found.value, limit, user.id);
    return yield* HttpConditional.jsonResponse(
      request,
      SimilarTracksResponse.make({
        seedTrackId: found.value.id,
        source: result.source,
        tracks: result.tracks,
      }),
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "similar tracks unavailable" }, 503)),
    }),
  );

  const listMemories = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const memories = yield* store.listMemories(user.id);
    return yield* conditionalJson(
      request,
      MusicMemoriesResponse.make({ memories }),
      `memories-${user.id}`,
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "memories unavailable" }, 503)),
    }),
  );

  const memoryErrors = {
    UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
    HttpServerError: (error: import("effect/http/HttpServerError").HttpServerError) =>
      Effect.succeed(
        error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
          ? json({ error: "payload too large" }, 413)
          : json({ error: "invalid request" }, 400),
      ),
    SchemaError: () => Effect.succeed(json({ error: "invalid payload" }, 400)),
    LibraryStoreError: () => Effect.succeed(json({ error: "memories unavailable" }, 503)),
  };
  const importShazam = Effect.fn("Routes.importShazam")(
    function* (commit: boolean) {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const user = yield* auth.authenticateRequest(request);
      const input = yield* decodeShazamInput(yield* request.json);
      const data = yield* Effect.try({
        try: () => ShazamImport.parseShazam(input.csv),
        catch: () => new ShazamImport.InvalidShazamExport(),
      });
      const report = yield* store.importShazam(user.id, data, commit);
      if (commit && report.imported > 0) {
        const memories = yield* store.listMemories(user.id);
        yield* hub.publishMemoriesUpdated(user.id, memories);
      }
      return json(report);
    },
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.mebibytes(8)),
    Effect.catchTags({
      ...memoryErrors,
      InvalidShazamExport: () => Effect.succeed(json({ error: "invalid SyncedSongs.csv" }, 400)),
    }),
  );

  const listProviderSettingsRoute = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    yield* auth.requireAdmin(user);
    const settings = yield* ProviderSettings.listProviderSettings(config, store, config.dbPath);
    return json(settings);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      ForbiddenError: () => Effect.succeed(json({ error: "forbidden" }, 403)),
      ProviderSettingsError: () =>
        Effect.succeed(json({ error: "provider settings unavailable" }, 503)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const updateProviderEnvironmentRoute = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    yield* auth.requireAdmin(user);
    const params = yield* HttpRouter.params;
    const providerId = routeParamOrError(params.id, "missing provider id");
    if (typeof providerId !== "string") return providerId;
    if (!ProviderSettings.hasProvider(providerId)) {
      return json({ error: "provider not found" }, 404);
    }
    const parsed = yield* decodeProviderEnvironmentUpdate(yield* request.json);
    const settings = yield* ProviderSettings.updateProviderEnvironment(
      providerId,
      parsed,
      config,
      store,
      config.dbPath,
    );
    return json(settings);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      ForbiddenError: () => Effect.succeed(json({ error: "forbidden" }, 403)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid provider settings payload" }, 400)),
      ProviderSettingsError: () =>
        Effect.succeed(json({ error: "provider settings unavailable" }, 503)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const recognitionSlots = yield* Semaphore.make(2);
  const identifySong = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const recognition = (yield* resolveRecognitionService()) ?? config.recognition;
    const result = yield* recognitionSlots.withPermitsIfAvailable(1)(
      Effect.gen(function* () {
        const input = yield* decodeIdentifyInput(yield* request.json);
        return yield* Recognition.identify(recognition, store, user.id, input);
      }),
    );
    if (Option.isSome(result) && result.value.memory !== undefined) {
      yield* hub.publishMemoryRecorded(user.id, result.value.memory);
    }
    return Option.isSome(result)
      ? json(result.value)
      : HttpServerResponse.setHeaders(json({ error: "recognition busy", retryAfterSec: 5 }, 429), {
          "Retry-After": "5",
        });
  }).pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.mebibytes(7)),
    Effect.catchTags({
      ...memoryErrors,
      RecognitionError: ({ status, retryAfterSec }) => {
        if (status === 429) {
          const response = json(
            {
              error: "recognition rate limited",
              ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
            },
            429,
          );
          return Effect.succeed(
            retryAfterSec !== undefined
              ? HttpServerResponse.setHeaders(response, { "retry-after": String(retryAfterSec) })
              : response,
          );
        }
        return Effect.succeed(
          json(
            { error: status === 503 ? "recognition unavailable" : "invalid audio clip" },
            status,
          ),
        );
      },
    }),
  );

  const createMemory = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const parsed = yield* decodeCreateMusicMemoryInput(rawBody);
    const now = yield* Clock.currentTimeMillis;
    const placeLabel = parsed.placeLabel?.trim();
    const note = parsed.note?.trim();
    const memory = MusicMemory.make({
      id: MemoryId.make(`mem_${NodeCrypto.randomBytes(8).toString("hex")}`),
      userId: user.id,
      ...(parsed.trackId !== undefined ? { trackId: parsed.trackId } : {}),
      recognizedTitle: parsed.recognizedTitle,
      recognizedArtist: parsed.recognizedArtist,
      heardAtMs: parsed.heardAtMs ?? now,
      ...(placeLabel !== undefined && placeLabel.length > 0 ? { placeLabel } : {}),
      ...(note !== undefined && note.length > 0 ? { note } : {}),
      source: parsed.source ?? "playback",
    });
    yield* store.recordMemory(memory);
    yield* hub.publishMemoryRecorded(user.id, memory);
    return yield* HttpConditional.jsonResponse(request, memory, 201);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid memory payload" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "memories unavailable" }, 503)),
    }),
  );

  const deleteMemory = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing memory id");
    if (typeof rawId !== "string") return rawId;
    const memoryId = MemoryId.make(rawId);
    const deleted = yield* store.deleteMemory(user.id, memoryId);
    if (!deleted) {
      return json({ error: "memory not found" }, 404);
    }
    yield* hub.publishMemoryDeleted(user.id, memoryId);
    return HttpServerResponse.empty({ status: 204 });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "memories unavailable" }, 503)),
    }),
  );

  const trackMetadataCandidates = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing track id");
    if (typeof rawId !== "string") return rawId;
    const trackId = TrackId.make(rawId);
    const trackFileOpt = yield* store.getTrackFile(trackId);
    if (Option.isNone(trackFileOpt)) {
      return json({ error: "track not found" }, 404);
    }
    const { track, filePath } = trackFileOpt.value;
    const youtubeVideoId = extractYoutubeVideoId(filePath);

    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const parsed = yield* decodeTrackMetadataCandidatesRequest(
      typeof rawBody === "object" && rawBody !== null ? rawBody : {},
    );

    const verificationOpt = yield* store.getTrackMetadataVerification(trackId);
    const verification = Option.getOrUndefined(verificationOpt);
    const currentDetection = detectCompilation({
      album: track.album,
      artist: track.artist,
    });

    if (acquisitionBaseUrl === undefined) {
      return json({ error: "acquisition unavailable" }, 503);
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
      return json({ error: "acquisition unavailable" }, 503);
    }
    const payload = yield* Effect.tryPromise({
      try: () =>
        upstream.value.json() as Promise<{
          query?: unknown;
          candidates?: ReadonlyArray<MetadataCandidate>;
          error?: unknown;
        }>,
      catch: () => "acquisition_invalid_response" as const,
    }).pipe(Effect.option);
    if (Option.isNone(payload)) {
      return json({ error: "invalid provider response" }, 502);
    }
    if (!upstream.value.ok) {
      return json(payload.value, upstream.value.status);
    }

    const effectiveQuery =
      typeof payload.value.query === "string"
        ? payload.value.query
        : customQuery || `${queryArtist} ${queryTitle}`.trim();
    const rawCandidates = Array.isArray(payload.value.candidates) ? payload.value.candidates : [];
    const candidates =
      youtubeVideoId !== null && !rawCandidates.some((candidate) => candidate.source === "youtube")
        ? [...rawCandidates, buildYoutubeThumbnailCandidate(track, youtubeVideoId)]
        : rawCandidates;

    return yield* HttpConditional.jsonResponse(
      request,
      TrackMetadataCandidatesResponse.make({
        trackId,
        query: effectiveQuery,
        current: {
          title: track.title,
          artist: track.artist,
          album: track.album,
          ...(track.trackNumber !== undefined ? { trackNumber: track.trackNumber } : {}),
          ...(track.discNumber !== undefined ? { discNumber: track.discNumber } : {}),
          ...(track.coverHash !== undefined ? { coverHash: track.coverHash } : {}),
          isCompilation: currentDetection.isCompilation,
          ...(currentDetection.reason !== null
            ? { compilationReason: currentDetection.reason }
            : {}),
          ...(verification?.metadataVerifiedAt != null
            ? { metadataVerifiedAt: verification.metadataVerifiedAt }
            : {}),
          ...(verification?.metadataSource != null && verification.metadataSource.length > 0
            ? { metadataSource: verification.metadataSource }
            : {}),
        },
        candidates,
      }),
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      SchemaError: () => Effect.succeed(json({ error: "invalid metadata lookup payload" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const applyTrackMetadata = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    yield* auth.requireAdmin(user);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing track id");
    if (typeof rawId !== "string") return rawId;
    const trackId = TrackId.make(rawId);
    const rawBody = yield* request.json;
    const parsed = yield* decodeApplyTrackMetadataRequest(rawBody);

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
      return json({ error: "track not found" }, 404);
    }
    yield* hub.publishLibrary(appliedOpt.value.cursor);
    return yield* HttpConditional.jsonResponse(request, appliedOpt.value);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      ForbiddenError: () => Effect.succeed(json({ error: "forbidden" }, 403)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid metadata apply payload" }, 400)),
      LibraryScanError: () =>
        Effect.succeed(json({ error: "library scan failed after metadata update" }, 500)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const capabilities = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const recognition = yield* resolveRecognitionService();
    const payload =
      recognition === undefined
        ? serverCapabilities
        : EnvironmentCapabilities.make({
            ...serverCapabilities,
            features: {
              ...serverCapabilities.features,
              recognition: recognition.available,
            },
          });
    return yield* HttpConditional.jsonResponse(request, payload);
  });

  const routes = [
    HttpRouter.route("GET", "/api/health", health),
    HttpRouter.route("GET", "/api/capabilities", capabilities),
    HttpRouter.route("GET", "/api/me", me),
    HttpRouter.route("GET", "/api/auth/mobile-login", mobileLogin),
    HttpRouter.route("POST", "/api/auth/mobile-exchange", mobileExchange),
    HttpRouter.route("POST", "/api/auth/logout", logout),
    HttpRouter.route("POST", "/api/auth/ws-ticket", wsTicket),
    HttpRouter.route("POST", "/api/auth/pair", mobilePair),
    HttpRouter.route("POST", "/api/auth/device-code", deviceCodeCreate),
    HttpRouter.route("POST", "/api/auth/device-code/approve", deviceCodeApprove),
    HttpRouter.route("POST", "/api/auth/device-code/poll", deviceCodePoll),
    HttpRouter.route("GET", "/api/tokens", listTokens),
    HttpRouter.route("POST", "/api/tokens", createToken),
    HttpRouter.route("DELETE", "/api/tokens/:id", deleteToken),
    HttpRouter.route("GET", "/api/providers", listProviderSettingsRoute),
    HttpRouter.route("PUT", "/api/providers/:id/environment", updateProviderEnvironmentRoute),
    HttpRouter.route("GET", "/api/stats", stats),
    HttpRouter.route("GET", "/api/tracks", searchTracks),
    HttpRouter.route("GET", "/api/discovery/catalog/search", acquisitionCatalogSearch),
    HttpRouter.route("GET", "/api/discovery/youtube/search", acquisitionSearch),
    HttpRouter.route("GET", "/api/discovery/youtube/match", acquisitionYoutubeMatch),
    HttpRouter.route("GET", "/api/discovery/youtube/:id/stream", acquisitionYoutubeStream),
    HttpRouter.route("GET", "/api/discovery/cover", acquisitionCover),
    HttpRouter.route("GET", "/api/discovery/lyrics", acquisitionLyrics),
    HttpRouter.route("POST", "/api/discovery/save", acquisitionDiscoverySave),
    HttpRouter.route("POST", "/api/discovery/upgrade", acquisitionUpgradeStart),
    HttpRouter.route("GET", "/api/discovery/upgrade/:trackId", acquisitionUpgradeStatus),
    HttpRouter.route("POST", "/api/discovery/soulseek/searches", acquisitionSoulseekSearch),
    HttpRouter.route("GET", "/api/discovery/soulseek/searches/:id", acquisitionSoulseekPoll),
    HttpRouter.route("POST", "/api/discovery/soulseek/transfers", acquisitionSoulseekTransfer),
    HttpRouter.route(
      "GET",
      "/api/discovery/soulseek/transfers/:id",
      acquisitionSoulseekTransferPoll,
    ),
    HttpRouter.route("POST", "/api/discovery/soulseek/import", acquisitionSoulseekImport),
    HttpRouter.route("GET", "/api/tracks/:id/stream", streamTrack),
    HttpRouter.route("POST", "/api/tracks/:id/prewarm", prewarmTrack),
    HttpRouter.route("GET", "/api/tracks/:id/lyrics", trackLyrics),
    HttpRouter.route("POST", "/api/tracks/:id/lyrics/candidates", trackLyricsCandidates),
    HttpRouter.route("POST", "/api/tracks/:id/lyrics/apply", applyTrackLyrics),
    HttpRouter.route("GET", "/api/tracks/:id/similar", trackSimilar),
    HttpRouter.route("POST", "/api/tracks/:id/metadata/candidates", trackMetadataCandidates),
    HttpRouter.route("POST", "/api/tracks/:id/metadata/apply", applyTrackMetadata),
    HttpRouter.route("GET", "/api/memories", listMemories),
    HttpRouter.route("POST", "/api/memories", createMemory),
    HttpRouter.route("POST", "/api/memories/import/shazam/preview", importShazam(false)),
    HttpRouter.route("POST", "/api/memories/import/shazam/commit", importShazam(true)),
    HttpRouter.route("POST", "/api/recognition/identify", identifySong),
    HttpRouter.route("DELETE", "/api/memories/:id", deleteMemory),
    HttpRouter.route("POST", "/api/library/import/ytmusic/preview", importYoutubeMusic(false)),
    HttpRouter.route("POST", "/api/library/import/ytmusic/commit", importYoutubeMusic(true)),
    HttpRouter.route("GET", "/api/favorites", getFavorites),
    HttpRouter.route("PUT", "/api/tracks/:id/favorite", toggleTrackFavorite(true)),
    HttpRouter.route("DELETE", "/api/tracks/:id/favorite", toggleTrackFavorite(false)),
    HttpRouter.route("GET", "/api/covers/generated", generatedCover),
    HttpRouter.route("GET", "/api/covers/:hash", coverAsset),
    HttpRouter.route("GET", "/api/sync", syncDelta),
    HttpRouter.route("GET", "/api/sync/events", syncEvents),
    HttpRouter.route("POST", "/api/mutations", postMutation),
    HttpRouter.route("GET", "/api/history", getHistory),
    HttpRouter.route("GET", "/api/history/stats", getHistoryStats),
    HttpRouter.route("GET", "/api/history/export", exportHistory),
    HttpRouter.route("GET", "/api/history/ml-priors", getHistoryMlPriors),
    HttpRouter.route("POST", "/api/history/play", postHistoryPlay),
    HttpRouter.route("GET", "/api/ml/federated/model", getFederatedModel),
    HttpRouter.route("POST", "/api/ml/federated/update", postFederatedModelUpdate),
    HttpRouter.route("POST", "/api/scan", triggerScan),
    HttpRouter.route("GET", "/api/queue", getQueue),
    HttpRouter.route("PUT", "/api/queue", putQueue),
    HttpRouter.route("PATCH", "/api/queue/state", updateQueueState),
    HttpRouter.route("GET", "/api/ws", liveWs),
  ];

  if (Option.isSome(config.webDistDir)) {
    const webRoot = path.resolve(config.webDistDir.value);
    const staticCache = new Map<string, StaticAssetCacheEntry>();
    let staticCacheBytes = 0;

    // Untraced helper: called inside serveStatic span to avoid double stat/exists syscalls.
    const statRegularFile = Effect.fnUntraced(function* (filePath: string) {
      return yield* fs.stat(filePath).pipe(
        Effect.map((info) => (info.type === "File" ? Option.some(info) : Option.none())),
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound" ? Effect.succeedNone : Effect.fail(error),
        }),
      );
    });

    const evictStaticCacheIfNeeded = (incomingBytes: number) => {
      while (
        staticCache.size > 0 &&
        (staticCache.size >= STATIC_CACHE_MAX_ENTRIES ||
          staticCacheBytes + incomingBytes > STATIC_CACHE_MAX_BYTES)
      ) {
        const oldestKey = staticCache.keys().next().value;
        if (oldestKey === undefined) break;
        const removed = staticCache.get(oldestKey);
        staticCache.delete(oldestKey);
        if (removed !== undefined) {
          staticCacheBytes -= removed.bytes.byteLength + (removed.gzipBytes?.byteLength ?? 0);
        }
      }
    };

    const serveStatic = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = new URL(request.url, "http://grace.local");
      const rawPath = url.pathname === "/" ? "/index.html" : url.pathname;
      const relPath = rawPath.replace(/^\/+/u, "");
      const candidate = path.resolve(webRoot, relPath);
      const relative = path.relative(webRoot, candidate);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        return json({ error: "forbidden" }, 403);
      }

      const candidateStat = yield* statRegularFile(candidate);
      let targetPath = candidate;
      let fileInfo = Option.getOrUndefined(candidateStat);
      if (fileInfo === undefined) {
        targetPath = path.join(webRoot, "index.html");
        const fallbackStat = yield* statRegularFile(targetPath);
        fileInfo = Option.getOrUndefined(fallbackStat);
      }
      if (fileInfo === undefined) {
        return json({ error: "not found" }, 404);
      }

      const targetRelative = path.relative(webRoot, targetPath).replaceAll("\\", "/");
      const ext = path.extname(targetPath).toLowerCase();
      const contentType = STATIC_MIME[ext] ?? "application/octet-stream";
      const isNoCache = ext === ".html" || path.basename(targetPath) === "sw.js";
      const isImmutableAsset = !isNoCache && targetRelative.startsWith("assets/");
      const cacheControl = isNoCache
        ? "no-cache"
        : isImmutableAsset
          ? "public, max-age=31536000, immutable"
          : "public, max-age=3600, must-revalidate";
      const size = Number(fileInfo.size);
      const mtimeMs = Option.getOrUndefined(fileInfo.mtime)?.getTime() ?? 0;

      if (size <= STATIC_IN_MEMORY_MAX_FILE_BYTES) {
        const existing = staticCache.get(targetPath);
        let entry: StaticAssetCacheEntry;
        if (existing !== undefined && existing.mtimeMs === mtimeMs && existing.size === size) {
          staticCache.delete(targetPath);
          staticCache.set(targetPath, existing);
          entry = existing;
        } else {
          if (existing !== undefined) {
            staticCache.delete(targetPath);
            staticCacheBytes -= existing.bytes.byteLength + (existing.gzipBytes?.byteLength ?? 0);
          }
          const bytes = yield* fs.readFile(targetPath);
          const etag = `static-${HttpConditional.sha256Prefix(bytes)}`;
          const gzipBytes =
            HttpConditional.isCompressibleContentType(contentType) && bytes.byteLength >= 512
              ? yield* HttpConditional.gzipBytes(bytes)
              : undefined;
          entry = { mtimeMs, size, bytes, gzipBytes, etag };
          const entryCost = bytes.byteLength + (gzipBytes?.byteLength ?? 0);
          evictStaticCacheIfNeeded(entryCost);
          staticCache.set(targetPath, entry);
          staticCacheBytes += entryCost;
        }

        return yield* HttpConditional.respondWithConditionalBytes(request, {
          data: entry.bytes,
          precompressedGzip: entry.gzipBytes,
          contentType,
          etag: entry.etag,
          cacheControl,
        });
      }

      const largeEtag = `static-${size}-${mtimeMs}`;
      if (
        HttpConditional.matchesIfNoneMatch(
          HttpConditional.readHeaderValue(request.headers, "if-none-match"),
          largeEtag,
        )
      ) {
        return HttpConditional.notModifiedResponse(largeEtag, cacheControl);
      }
      if (request.method === "HEAD") {
        return HttpServerResponse.empty({
          status: 200,
          headers: {
            "content-type": contentType,
            "content-length": String(size),
            etag: HttpConditional.formatEtag(largeEtag),
            "cache-control": cacheControl,
          },
        });
      }
      const bun = getBunGlobal();
      if (bun !== undefined) {
        return HttpServerResponse.raw(bun.file(targetPath).stream(), {
          status: 200,
          headers: {
            "content-type": contentType,
            "content-length": String(size),
            etag: HttpConditional.formatEtag(largeEtag),
            "cache-control": cacheControl,
          },
        });
      }
      const bytes = yield* fs.readFile(targetPath);
      return yield* HttpConditional.respondWithConditionalBytes(request, {
        data: bytes,
        contentType,
        etag: largeEtag,
        cacheControl,
      });
    }).pipe(
      Effect.catchTags({
        PlatformError: () => Effect.succeed(json({ error: "asset read failed" }, 500)),
      }),
    );

    routes.push(HttpRouter.route("GET", "/", serveStatic));
    routes.push(HttpRouter.route("GET", "/*", serveStatic));
  }

  return routes;
});

const apiCorsMiddleware = HttpRouter.middleware(
  (httpApp) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!isApiRequestPath(request.url)) {
        return yield* httpApp;
      }
      if (request.method === "OPTIONS") {
        return HttpServerResponse.empty({
          status: 204,
          headers: API_CORS_HEADERS,
        });
      }
      return yield* HttpEffect.withPreResponseHandler(httpApp, (_req, response) =>
        Effect.succeed(HttpServerResponse.setHeaders(response, API_CORS_HEADERS)),
      );
    }),
  { global: true },
);

export const layer = Layer.mergeAll(HttpRouter.addAll(apiRoutes), apiCorsMiddleware);

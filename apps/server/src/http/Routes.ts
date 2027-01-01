// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off preferSchemaOverJson:off effectFnOpportunity:off anyUnknownInErrorContext:off runEffectInsideEffect:off -- This transport adapter proxies provider HTTP and bridges background upgrade callbacks into Effect services.
import {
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
  decodeStreamTicketRequest,
  decodeTrackLyricsCandidatesRequest,
  decodeTrackMetadataCandidatesRequest,
  decodeProviderEnvironmentUpdate,
  decodeUpdatePlaybackQueueInput,
  decodeUpdatePlaybackStateInput,
  DeviceCodeApproveResponse,
  DeviceCodePollResponse,
  DeviceCodeResponse,
  EnvironmentCapabilities,
  GraceHttpApi,
  HealthResponse,
  ListeningHistoryResponse,
  type ListeningStatsRange,
  IdentifySongInput,
  ShazamImportInput,
  MemoryId,
  MobilePairResponse,
  StreamTicketResponse,
  Track,
  TrackId,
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
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { renderCoverArtSvg } from "../../../../packages/client-runtime/src/coverArt.ts";
import * as CoverUpgrader from "../acquisition/CoverUpgrader.ts";
import * as LosslessUpgrader from "../acquisition/LosslessUpgrader.ts";
import * as LyricsEnricher from "../acquisition/LyricsEnricher.ts";
import { cleanupImportedTrackMetadata } from "../acquisition/TrackMetadataService.ts";
import * as AuthService from "../auth/AuthService.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as AudioMuseClient from "../library/AudioMuseClient.ts";
import * as CoverOptimizer from "../library/CoverOptimizer.ts";
import * as CoverVariants from "../library/CoverVariants.ts";
import * as ShazamImport from "../library/ShazamImport.ts";
import * as Recognition from "../library/Recognition.ts";
import * as YoutubeMusicImport from "../library/YoutubeMusicImport.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as MediaFiles from "../library/MediaFiles.ts";
import * as ProviderSettings from "../library/ProviderSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import * as GraceOperations from "./GraceOperations.ts";
import { makeRpcRoutes } from "./GraceRpcRoutes.ts";
import * as HttpConditional from "./HttpConditional.ts";
import * as MetadataRefresh from "./MetadataRefresh.ts";
import {
  httpBadGateway,
  httpBadRequest,
  httpConflict,
  httpForbidden,
  httpInternal,
  httpNotFound,
  httpPayloadTooLarge,
  httpTooManyRequests,
  httpUnauthorized,
  httpUnavailable,
  httpUnsupportedMediaType,
  catchHttpFailures,
  httpUpgradeRequired,
  withHttpFailureResponse,
} from "./HttpErrors.ts";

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
  Predicate.isObject(value) ? value : undefined;

const trimString = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const optionalTrimmedString = (value: unknown, maxLength?: number): string | undefined => {
  const trimmed = trimString(value);
  if (trimmed.length === 0) return undefined;
  return maxLength === undefined ? trimmed : trimmed.slice(0, maxLength);
};

const clampDurationMs = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

const requestUrl = (request: HttpServerRequest.HttpServerRequest): URL =>
  new URL(request.url, "http://grace.local");

const routeParamOrError = (
  raw: string | undefined,
  errorMessage: string,
): string | HttpServerResponse.HttpServerResponse =>
  raw !== undefined && raw.length > 0 ? raw : httpBadRequest(errorMessage);

const decodeUriComponentSafe = (raw: string): string => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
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
export const COVER_FALLBACK_CACHE_CONTROL = `private, max-age=${Math.floor(
  CoverVariants.COVER_VARIANT_FALLBACK_TTL_MS / 1_000,
)}`;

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
  if (!/^[A-Za-z0-9_-]{11}$/u.test(id)) return httpBadRequest("invalid video id");
  if (acquisitionBaseUrl === undefined) {
    return httpUnavailable("acquisition unavailable");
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
  if (Option.isNone(upstream)) return httpBadGateway("audio unavailable");
  const headers: Record<string, string> = {
    "cache-control": upstream.value.status >= 400 ? "no-store" : "private, max-age=86400",
  };
  for (const name of [
    "accept-ranges",
    "content-length",
    "content-range",
    "content-type",
    "x-grace-audio-codec",
    "x-grace-audio-source",
    "x-grace-youtube-client",
    "x-grace-youtube-unplayable",
  ]) {
    const value = upstream.value.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  if (request.method === "HEAD" || upstream.value.body === null) {
    void upstream.value.body?.cancel().catch(() => {});
    return HttpServerResponse.empty({ status: upstream.value.status, headers });
  }
  if (upstream.value.status >= 400) {
    const bodyText = yield* Effect.tryPromise({
      try: () => upstream.value.text(),
      catch: () => "",
    }).pipe(Effect.orElseSucceed(() => ""));
    delete headers["content-length"];
    return HttpServerResponse.text(bodyText, {
      status: upstream.value.status,
      headers,
    });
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

export const maybeRequestCanonicalCoverOptimization = (
  coverOptimizer: CoverOptimizer.CoverOptimizer["Service"],
  meta: {
    readonly hash: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly optimizeAttempted: boolean;
  },
) =>
  meta.optimizeAttempted === false &&
  CoverVariants.isCanonicalCoverOptimizable(meta.mimeType, meta.sizeBytes)
    ? coverOptimizer.requestOptimize(meta.hash)
    : Effect.succeed(false);

export const coverAssetResponse = Effect.fn("Routes.coverAssetResponse")(function* (
  request: HttpServerRequest.HttpServerRequest,
  dbPath: string,
  meta: {
    readonly hash: string;
    readonly mimeType: string;
    readonly sizeBytes: number;
    readonly version?: number | undefined;
  },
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
  const etag = CoverVariants.coverVariantEtag(meta.hash, width, variantFormat, meta.version ?? 0);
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
      etag: variant.value.isFallback
        ? CoverVariants.coverVariantEtag(meta.hash, undefined, undefined, meta.version ?? 0)
        : etag,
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
  readonly zstdBytes: Uint8Array | undefined;
  readonly etag: string;
}

const staticAssetCacheEntryCost = (entry: StaticAssetCacheEntry): number =>
  entry.bytes.byteLength + (entry.gzipBytes?.byteLength ?? 0) + (entry.zstdBytes?.byteLength ?? 0);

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

const pipeWithCompression = (
  stream: ReadableStream<Uint8Array>,
  encoding: "zstd" | "gzip",
): ReadableStream<Uint8Array> | undefined => {
  try {
    return stream.pipeThrough(
      new CompressionStream(encoding) as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
    );
  } catch {
    return undefined;
  }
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
  const url = requestUrl(request);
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

const REQUIRED_API_QUERY_DEFAULTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  "/api/discovery/catalog/search": ["q"],
  "/api/discovery/youtube/search": ["q"],
  "/api/discovery/youtube/match": ["title"],
  "/api/discovery/lyrics": ["artist", "title"],
  "/api/discovery/cover": ["url"],
};
const LISTENING_STATS_RANGES = new Set(["7d", "30d", "90d", "365d", "all"]);
const TRACK_TRANSCODE_FORMATS = new Set(["opus", "aac", "m4a"]);
const LIMIT_QUERY_KEYS = new Set(["limit"]);
const TRACK_MEDIA_QUERY_KEYS = new Set(["bitrate"]);
const SYNC_QUERY_KEYS = new Set(["cursor", "limit"]);
const TZ_OFFSET_QUERY_KEYS = new Set(["tzOffsetMin"]);
const COVER_WIDTH_QUERY_KEYS = new Set(["w"]);
const DISCOVERY_DURATION_QUERY_KEYS = new Set(["durationMs"]);
const TRACK_MEDIA_ROUTE = /^\/api\/tracks\/[^/]+\/(?:stream|prewarm)$/u;
const TRACK_SIMILAR_ROUTE = /^\/api\/tracks\/[^/]+\/similar$/u;
const COVER_ROUTE = /^\/api\/covers\/[^/]+$/u;

interface ApiQuerySanitizeRules {
  readonly integerKeys?: ReadonlySet<string>;
  readonly allowedValues?: Readonly<Record<string, ReadonlySet<string>>>;
}

const apiQuerySanitizeRules = (pathname: string): ApiQuerySanitizeRules | undefined => {
  if (pathname === "/api/tracks") {
    return { integerKeys: LIMIT_QUERY_KEYS };
  }
  if (TRACK_MEDIA_ROUTE.test(pathname)) {
    return {
      integerKeys: TRACK_MEDIA_QUERY_KEYS,
      allowedValues: { format: TRACK_TRANSCODE_FORMATS },
    };
  }
  if (TRACK_SIMILAR_ROUTE.test(pathname)) {
    return { integerKeys: LIMIT_QUERY_KEYS };
  }
  if (pathname === "/api/sync" || pathname === "/api/sync/events") {
    return { integerKeys: SYNC_QUERY_KEYS };
  }
  if (pathname === "/api/history" || pathname === "/api/history/export") {
    return { integerKeys: LIMIT_QUERY_KEYS };
  }
  if (pathname === "/api/history/stats") {
    return {
      integerKeys: TZ_OFFSET_QUERY_KEYS,
      allowedValues: { range: LISTENING_STATS_RANGES },
    };
  }
  if (pathname === "/api/history/ml-priors") {
    return { integerKeys: TZ_OFFSET_QUERY_KEYS };
  }
  if (COVER_ROUTE.test(pathname)) {
    return { integerKeys: COVER_WIDTH_QUERY_KEYS };
  }
  if (pathname === "/api/discovery/youtube/match" || pathname === "/api/discovery/lyrics") {
    return { integerKeys: DISCOVERY_DURATION_QUERY_KEYS };
  }
  return undefined;
};

export const sanitizeApiRequestUrl = (
  request: HttpServerRequest.HttpServerRequest,
): string | undefined => {
  const url = new URL(request.url, "http://grace.local");
  if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) return undefined;
  const rules = apiQuerySanitizeRules(url.pathname);
  const required = REQUIRED_API_QUERY_DEFAULTS[url.pathname] ?? [];
  if (rules === undefined && required.length === 0) return undefined;
  const params = new URLSearchParams();
  const sanitizedKeys = new Set<string>();
  for (const [name, value] of url.searchParams) {
    if (rules !== undefined) {
      const isIntegerKey = rules.integerKeys?.has(name) ?? false;
      const allowedValues = rules.allowedValues?.[name];
      if (isIntegerKey || allowedValues !== undefined) {
        if (sanitizedKeys.has(name)) continue;
        if (isIntegerKey && (!/^-?\d+$/u.test(value) || !Number.isSafeInteger(Number(value)))) {
          continue;
        }
        if (allowedValues !== undefined && !allowedValues.has(value)) continue;
        sanitizedKeys.add(name);
      }
    }
    params.append(name, value);
  }
  for (const key of required) {
    if (!params.has(key)) params.append(key, "");
  }
  const search = params.toString();
  const sanitized = `${url.pathname}${search.length > 0 ? `?${search}` : ""}`;
  return sanitized === `${url.pathname}${url.search}` ? undefined : sanitized;
};

const apiQueryCompatMiddleware = HttpRouter.middleware(
  (httpApp) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const sanitizedUrl = sanitizeApiRequestUrl(request);
      if (sanitizedUrl === undefined) {
        return yield* httpApp;
      }
      return yield* Effect.provideService(
        httpApp,
        HttpServerRequest.HttpServerRequest,
        request.modify({ url: sanitizedUrl }),
      );
    }),
  { global: true },
);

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

const apiRoutes = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const db = yield* Sqlite.Database;
  const store = yield* LibraryStore.LibraryStore;
  const scanner = yield* LibraryScanner.LibraryScanner;
  const coverOptimizer = yield* CoverOptimizer.CoverOptimizer;
  const losslessUpgrader = yield* LosslessUpgrader.LosslessUpgrader;
  const media = yield* MediaFiles.MediaFiles;
  const auth = yield* AuthService.AuthService;
  const hub = yield* SyncHub.SyncHub;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
  const importBaseUrl = Option.getOrUndefined(config.importUrl ?? Option.none());
  const serverCapabilities = buildServerCapabilities(config, store.environmentId);
  const apiServices = yield* Effect.context<
    | AuthService.AuthService
    | LibraryStore.LibraryStore
    | AudioMuseClient.AudioMuseClient
    | LibraryScanner.LibraryScanner
    | LyricsEnricher.LyricsEnricher
    | LosslessUpgrader.LosslessUpgrader
    | CoverUpgrader.CoverUpgrader
    | CoverOptimizer.CoverOptimizer
    | MediaFiles.MediaFiles
    | SyncHub.SyncHub
    | ServerConfig.ServerConfig
    | MetadataRefresh.MetadataRefresh
  >();
  const finalizeHandler = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    withHttpFailureResponse(Effect.provideContext(effect, apiServices));
  const resolveRecognitionService = () =>
    ProviderSettings.recognitionService(config, store, config.dbPath).pipe(
      Effect.orElseSucceed(() => undefined),
    );
  const statsPayloadCache = createBoundedPayloadCache(128, 4 * 1024 * 1024);
  const listeningStatsPayloadCache = createBoundedPayloadCache(256, 8 * 1024 * 1024);
  const historyPayloadCache = createBoundedPayloadCache(256, 4 * 1024 * 1024);
  const mlPriorsPayloadCache = createBoundedPayloadCache(64, 32 * 1024 * 1024);
  const favoritesPayloadCache = createBoundedPayloadCache(128, 32 * 1024 * 1024);
  const queuePayloadCache = createBoundedPayloadCache(256, 4 * 1024 * 1024);
  const memoriesPayloadCache = createBoundedPayloadCache(256, 4 * 1024 * 1024);
  const syncDeltaEtagCache = createBoundedEntryCache<CachedSyncEtagEntry>(256);
  const syncEventsEtagCache = createBoundedEntryCache<CachedSyncEtagEntry>(256);

  const acquisitionJson = Effect.fn("Routes.acquisitionJson")(function* (
    request: HttpServerRequest.HttpServerRequest,
    pathAndQuery: string,
    init?: RequestInit,
  ) {
    yield* auth.authenticateRequest(request);
    if (acquisitionBaseUrl === undefined) {
      return httpUnavailable("acquisition unavailable");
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
    if (Option.isNone(response)) return httpUnavailable("acquisition unavailable");
    const payload = yield* Effect.tryPromise({
      try: () => response.value.json() as Promise<unknown>,
      catch: () => "acquisition_invalid_response" as const,
    }).pipe(Effect.option);
    if (Option.isNone(payload)) {
      return httpBadGateway("invalid provider response");
    }
    return yield* HttpConditional.jsonResponse(request, payload.value, response.value.status);
  });

  const acquisitionSearch = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = requestUrl(request).searchParams.get("q")?.trim() ?? "";
    if (query.length === 0 || query.length > 200) return httpBadRequest("invalid query");
    yield* auth.authenticateRequest(request);
    const result = yield* GraceOperations.discoveryYoutubeSearch(query);
    return yield* HttpConditional.jsonResponse(request, result.payload, result.status);
  });

  const acquisitionCatalogSearch = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = requestUrl(request).searchParams.get("q")?.trim() ?? "";
    if (query.length === 0 || query.length > 200) return httpBadRequest("invalid query");
    yield* auth.authenticateRequest(request);
    const result = yield* GraceOperations.discoveryCatalogSearch(query);
    return yield* HttpConditional.jsonResponse(request, result.payload, result.status);
  });

  const acquisitionYoutubeMatch = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = requestUrl(request).searchParams;
    const artist = params.get("artist")?.trim() ?? "";
    const title = params.get("title")?.trim() ?? "";
    const durationMs = params.get("durationMs")?.trim() ?? "0";
    if (title.length === 0 || artist.length + title.length > 200) {
      return httpBadRequest("invalid match query");
    }
    yield* auth.authenticateRequest(request);
    const result = yield* GraceOperations.discoveryYoutubeMatch(artist, title, durationMs);
    return yield* HttpConditional.jsonResponse(request, result.payload, result.status);
  });

  const acquisitionCover = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    if (acquisitionBaseUrl === undefined) {
      return httpUnavailable("acquisition unavailable");
    }
    const targetUrl = requestUrl(request).searchParams.get("url")?.trim() ?? "";
    if (targetUrl.length === 0 || targetUrl.length > 2048) {
      return httpBadRequest("invalid cover url");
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
      return httpBadGateway("cover unavailable");
    }
    if (!upstream.value.ok) {
      return upstream.value.status === 404
        ? httpNotFound("cover unavailable")
        : httpBadGateway("cover unavailable");
    }
    const bytes = yield* Effect.tryPromise({
      try: async () => new Uint8Array(await upstream.value.arrayBuffer()),
      catch: () => "acquisition_read_failed" as const,
    }).pipe(Effect.option);
    if (Option.isNone(bytes)) return httpBadGateway("cover unavailable");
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
    }),
  );

  const acquisitionLyrics = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = requestUrl(request).searchParams;
    const doc = yield* GraceOperations.discoveryLyrics({
      trackId: params.get("trackId")?.trim() ?? "od_preview",
      artist: params.get("artist")?.trim() ?? "",
      title: params.get("title")?.trim() ?? "",
      album: params.get("album")?.trim() ?? "",
      durationMs: params.get("durationMs")?.trim() ?? "0",
    });
    return yield* HttpConditional.jsonResponse(request, doc, 200);
  });

  const acquisitionUpgradeStart = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const body = asRecord(rawBody);
    if (body === undefined) {
      return httpBadRequest("invalid upgrade request");
    }
    const job = yield* GraceOperations.startOnDemandUpgrade({
      trackId: trimString(body.trackId),
      artist: trimString(body.artist),
      title: trimString(body.title),
      album: trimString(body.album),
      durationMs: clampDurationMs(body.durationMs),
      artworkUrl: optionalTrimmedString(body.artworkUrl),
      searchQuery: optionalTrimmedString(body.searchQuery),
    });
    return json(job, 200);
  });

  const acquisitionUpgradeStatus = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const trackId = params.trackId ?? "";
    const job = yield* GraceOperations.getOnDemandUpgradeStatus(trackId);
    return json(job, 200);
  });

  const acquisitionSoulseekSearch = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawBody = yield* request.json;
    const query = trimString(asRecord(rawBody)?.query);
    if (query.length === 0 || query.length > 200) return httpBadRequest("invalid query");
    return yield* acquisitionJson(request, "/soulseek/searches", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      HttpServerError: () => Effect.succeed(httpBadRequest("invalid json body")),
    }),
  );

  const acquisitionSoulseekPoll = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const id = params.id ?? "";
    if (!/^[A-Za-z0-9._-]{1,160}$/u.test(id)) return httpBadRequest("invalid search id");
    return yield* acquisitionJson(request, `/soulseek/searches/${encodeURIComponent(id)}`);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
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
      return httpBadRequest("invalid transfer target");
    }
    return yield* acquisitionJson(request, "/soulseek/transfers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      HttpServerError: () => Effect.succeed(httpBadRequest("invalid json body")),
    }),
  );

  const acquisitionSoulseekTransferPoll = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const id = params.id ?? "";
    if (!/^[A-Za-z0-9._-]{1,160}$/u.test(id)) return httpBadRequest("invalid transfer id");
    return yield* acquisitionJson(request, `/soulseek/transfers/${encodeURIComponent(id)}`);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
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
      return httpBadRequest("invalid import request");
    }
    if (importBaseUrl === undefined) return httpUnavailable("import unavailable");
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
    if (Option.isNone(upstream)) return httpUnavailable("import unavailable");
    const payload = yield* Effect.tryPromise({
      try: () => upstream.value.json() as Promise<unknown>,
      catch: () => "import_invalid_response" as const,
    }).pipe(Effect.orElseSucceed(() => ({ error: "invalid import response" })));
    if (!upstream.value.ok) return json(payload, upstream.value.status);
    const relativePath = (payload as { relativePath?: unknown }).relativePath;
    if (typeof relativePath !== "string") {
      return httpBadGateway("imported track path is unavailable");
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
      return httpBadGateway("invalid imported track path");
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
      return httpBadGateway("imported track was not indexed");
    }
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
      yield* hub.publishLibrary(cleaned.cursor);
    }
    const upgradedTrack = yield* store.getTrack(importedId);
    if (Option.isNone(upgradedTrack)) {
      return httpBadGateway("imported track is unavailable");
    }
    return json({
      ...(payload as Record<string, unknown>),
      indexedTracks: summary.indexedTracks,
      upgradedTrack: upgradedTrack.value,
      metadataCleaned: cleaned.cleaned,
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      HttpServerError: () => Effect.succeed(httpBadRequest("invalid json body")),
      LibraryScanError: () => Effect.succeed(httpInternal("library scan failed after import")),
      LibraryStoreError: () => Effect.succeed(httpInternal("library unavailable after import")),
    }),
  );

  const acquisitionYoutubeStream = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    return yield* proxyYoutubeStreamById(request, acquisitionBaseUrl, params.id ?? "");
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
    }),
  );

  const acquisitionDiscoverySave = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const body = asRecord(rawBody) ?? {};
    const result = yield* GraceOperations.saveOnDemandTrack(user.id, {
      trackId: trimString(body.trackId),
      title: trimString(body.title),
      artist: trimString(body.artist),
      album: trimString(body.album),
      youtubeVideoId: trimString(body.youtubeVideoId),
      durationMs: clampDurationMs(body.durationMs),
      artworkUrl: trimString(body.artworkUrl),
      favorite: body.favorite === true,
    });
    return yield* HttpConditional.jsonResponse(request, result, 200);
  });

  const health = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const [dbStatus, syncCursor] = yield* Effect.all([db.status(), store.getGlobalSyncCursor()]);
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
        syncCursor,
      }),
    );
  }).pipe(
    Effect.catchTags({
      DatabaseStatusError: () => Effect.succeed(httpUnavailable("database unavailable")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("library unavailable")),
    }),
  );

  const me = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    return yield* HttpConditional.jsonResponse(request, user);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("auth unavailable")),
    }),
  );

  const stats = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const snapshot = yield* GraceOperations.loadLibraryStats(user.id);
    const cacheKey = `${user.id}\0${snapshot.generation}\0${snapshot.userSyncCursor}`;
    const cached = statsPayloadCache.get(cacheKey);
    if (cached !== undefined) {
      return yield* respondWithConditionalJsonPayload(request, cached);
    }
    const jsonPayload = buildConditionalJsonPayload(snapshot.stats, `stats-${user.id}`);
    statsPayloadCache.set(cacheKey, jsonPayload);
    return yield* respondWithConditionalJsonPayload(request, jsonPayload);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "library unavailable",
    }),
  );

  const searchTracks = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const url = requestUrl(request);
    const query = url.searchParams.get("q") ?? "";
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
    const limit = Number.isFinite(limitParam) ? limitParam : 50;
    const response = yield* GraceOperations.searchTracks(query, limit);
    return yield* conditionalJson(request, response, "tracks");
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "search unavailable",
    }),
  );

  const syncDelta = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = requestUrl(request);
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("sync unavailable")),
    }),
  );

  const syncEvents = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = requestUrl(request);
    const rawCursor = Number.parseInt(url.searchParams.get("cursor") ?? "0", 10);
    const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
    const cursor = Number.isFinite(rawCursor) ? rawCursor : 0;
    const limit = Number.isFinite(rawLimit) ? rawLimit : 100;
    const favoriteEvents = url.searchParams.get("favorites") === "delta" ? "delta" : "snapshot";
    const cacheKey = `${user.id}\0${cursor}\0${limit}\0${favoriteEvents}`;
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
    const feed = yield* store.listSyncEvents(user.id, cursor, limit, {
      favoriteEvents,
    });
    const jsonPayload = buildConditionalJsonPayload(
      feed,
      `events-${user.id}-${feed.fromCursor}-${feed.cursor}-${feed.serverMaxCursor}-${favoriteEvents}`,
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("sync unavailable")),
    }),
  );

  const postMutation = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const envelope = yield* decodeMutationEnvelope(rawBody);
    const receipt = yield* GraceOperations.postMutation(user.id, envelope);
    return yield* HttpConditional.jsonResponse(request, receipt);
  }).pipe(
    catchHttpFailures({
      invalidJson: "invalid json body",
      schemaError: "invalid mutation envelope",
      libraryUnavailable: "mutation failed",
    }),
  );

  const getHistory = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = requestUrl(request);
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "24", 10);
    const limit = Number.isFinite(limitParam) ? limitParam : 24;
    const generation = yield* store.getStatsGeneration();
    const cacheKey = `${user.id}\0${limit}\0${generation}`;
    const cached = historyPayloadCache.get(cacheKey);
    if (cached !== undefined) {
      return yield* respondWithConditionalJsonPayload(request, cached);
    }
    const entries = yield* store.listHistory(user.id, limit);
    const jsonPayload = buildConditionalJsonPayload(
      ListeningHistoryResponse.make({ entries }),
      `history-${user.id}-${limit}`,
    );
    historyPayloadCache.set(cacheKey, jsonPayload);
    return yield* respondWithConditionalJsonPayload(request, jsonPayload);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("history unavailable")),
    }),
  );

  const getHistoryStats = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = requestUrl(request);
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("history stats unavailable")),
    }),
  );

  const exportHistory = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = requestUrl(request);
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "10000", 10);
    const limit = Number.isFinite(limitParam) ? limitParam : 10_000;
    const offsetParam = Number.parseInt(url.searchParams.get("offset") ?? "0", 10);
    const offset = Number.isSafeInteger(offsetParam) ? Math.max(0, offsetParam) : 0;
    const beforeParam = Number.parseInt(url.searchParams.get("beforeMs") ?? "", 10);
    const beforeMs = Number.isSafeInteger(beforeParam) ? Math.max(0, beforeParam) : undefined;
    const events = yield* store.exportPlayEvents(user.id, limit, offset, beforeMs);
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("history export unavailable")),
    }),
  );

  const getHistoryMlPriors = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = requestUrl(request);
    const rawTz = Number.parseInt(url.searchParams.get("tzOffsetMin") ?? "0", 10);
    const tzOffsetMin = Number.isFinite(rawTz) ? rawTz : 0;
    const generation = yield* store.getStatsGeneration();
    const maxPlayEventId = yield* store.getMaxPlayEventId();
    const cacheKey = `${user.id}\0${tzOffsetMin}\0${generation}\0${maxPlayEventId}`;
    const cached = mlPriorsPayloadCache.get(cacheKey);
    if (cached !== undefined) {
      return yield* respondWithConditionalJsonPayload(request, cached);
    }
    const priors = yield* store.getHistoryMlPriors(user.id, tzOffsetMin);
    const jsonPayload = buildConditionalJsonPayload(
      priors,
      `history-ml-priors-${user.id}-${tzOffsetMin}`,
    );
    mlPriorsPayloadCache.set(cacheKey, jsonPayload);
    return yield* respondWithConditionalJsonPayload(request, jsonPayload);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("history priors unavailable")),
    }),
  );

  const postHistoryPlay = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const input = yield* decodeRecordPlayInput(rawBody);
    const entry = yield* GraceOperations.recordPlay(user.id, input);
    return yield* HttpConditional.jsonResponse(request, entry);
  }).pipe(
    catchHttpFailures({
      invalidJson: "invalid json body",
      schemaError: "invalid history payload",
      libraryUnavailable: "history unavailable",
    }),
  );

  const getFederatedModel = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const model = yield* store.getFederatedModel();
    return yield* HttpConditional.jsonResponse(request, model);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("federated model unavailable")),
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      HttpServerError: () => Effect.succeed(httpBadRequest("invalid json body")),
      SchemaError: () => Effect.succeed(httpBadRequest("invalid federated model update")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("federated model unavailable")),
    }),
  );

  const triggerScan = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const summary = yield* GraceOperations.scanLibrary(user);
    return yield* HttpConditional.jsonResponse(request, summary);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "library unavailable",
    }),
  );

  const coverUpgradeStatus = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const status = yield* GraceOperations.getCoverUpgradeStatus(user);
    return yield* HttpConditional.jsonResponse(request, status);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "library unavailable",
    }),
  );

  const triggerCoverUpgrade = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const status = yield* GraceOperations.triggerCoverUpgrade(user);
    return yield* HttpConditional.jsonResponse(request, status);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "library unavailable",
    }),
  );

  const youtubeAutoHealInflight = new Map<string, Promise<string | null>>();
  const youtubeAutoHealCooldown = new Map<string, number>();
  const YOUTUBE_AUTO_HEAL_COOLDOWN_MS = 5 * 60_000;
  const YOUTUBE_VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/u;

  const healUnplayableYoutubeTrack = Effect.fn("Routes.healUnplayableYoutubeTrack")(function* (
    track: Track,
    brokenVideoId: string,
  ) {
    if (acquisitionBaseUrl === undefined) return null;
    const key = `${track.id}:${brokenVideoId}`;
    const now = yield* Clock.currentTimeMillis;
    const cooledUntil = youtubeAutoHealCooldown.get(key);
    if (cooledUntil !== undefined && cooledUntil > now) return null;

    const existingJob = youtubeAutoHealInflight.get(key);
    if (existingJob !== undefined) {
      return yield* Effect.tryPromise({
        try: () => existingJob,
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
    }

    let finishJob!: (value: string | null) => void;
    const sharedPromise = new Promise<string | null>((resolve) => {
      finishJob = resolve;
    });
    youtubeAutoHealInflight.set(key, sharedPromise);
    let resolvedValue: string | null = null;
    return yield* Effect.gen(function* () {
      const matchUrl = new URL("/youtube/match", acquisitionBaseUrl);
      matchUrl.searchParams.set("title", track.title);
      if (track.artist.trim().length > 0) matchUrl.searchParams.set("artist", track.artist);
      if (track.album.trim().length > 0) matchUrl.searchParams.set("album", track.album);
      if (track.durationMs > 0) matchUrl.searchParams.set("durationMs", String(track.durationMs));
      const matchResponse = yield* Effect.tryPromise({
        try: () =>
          fetch(matchUrl, {
            method: "GET",
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
          }),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
      let replacement: { readonly id: string; readonly durationMs: number } | null = null;
      if (matchResponse !== null && matchResponse.ok) {
        const payload = yield* Effect.tryPromise({
          try: () =>
            matchResponse.json() as Promise<{
              best?: { id?: unknown; durationMs?: unknown } | null;
              candidates?: ReadonlyArray<{ id?: unknown; durationMs?: unknown }>;
            }>,
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        if (payload !== null) {
          const seen = new Set<string>([brokenVideoId]);
          const rawCandidates = [
            ...(payload.best ? [payload.best] : []),
            ...(Array.isArray(payload.candidates) ? payload.candidates : []),
          ];
          const candidates: Array<{ id: string; durationMs: number }> = [];
          for (const item of rawCandidates) {
            const id = typeof item.id === "string" ? item.id.trim() : "";
            if (!YOUTUBE_VIDEO_ID_PATTERN.test(id) || seen.has(id)) continue;
            seen.add(id);
            const durationMs =
              typeof item.durationMs === "number" && Number.isFinite(item.durationMs)
                ? Math.max(0, Math.round(item.durationMs))
                : 0;
            candidates.push({ id, durationMs });
            if (candidates.length >= 3) break;
          }
          for (const candidate of candidates) {
            const probe = yield* Effect.tryPromise({
              try: () =>
                fetch(
                  new URL(
                    `/youtube/${encodeURIComponent(candidate.id)}/stream`,
                    acquisitionBaseUrl,
                  ),
                  {
                    method: "GET",
                    headers: { range: "bytes=0-1" },
                    redirect: "error",
                    signal: AbortSignal.timeout(15_000),
                  },
                ),
              catch: () => null,
            }).pipe(Effect.orElseSucceed(() => null));
            if (probe !== null) {
              void probe.body?.cancel().catch(() => {});
              if (probe.status === 200 || probe.status === 206) {
                replacement = candidate;
                break;
              }
            }
          }
        }
      }
      if (replacement === null) {
        if (youtubeAutoHealCooldown.size >= 512) {
          const oldest = youtubeAutoHealCooldown.keys().next().value;
          if (oldest !== undefined) youtubeAutoHealCooldown.delete(oldest);
        }
        youtubeAutoHealCooldown.set(key, now + YOUTUBE_AUTO_HEAL_COOLDOWN_MS);
        return null;
      }
      const repairedTrack = Track.make({
        ...track,
        durationMs: track.durationMs > 0 ? track.durationMs : replacement.durationMs,
        updatedAtMs: now,
      });
      const persisted = yield* store
        .upsertTrack({
          track: repairedTrack,
          filePath: `youtube://${replacement.id}`,
          mtimeMs: now,
        })
        .pipe(Effect.option);
      if (Option.isSome(persisted)) {
        yield* hub.publishLibrary(persisted.value);
      }
      youtubeAutoHealCooldown.delete(key);
      resolvedValue = replacement.id;
      return replacement.id;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          youtubeAutoHealInflight.delete(key);
          finishJob(resolvedValue);
        }),
      ),
    );
  });

  const streamTrack = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing track id");
    if (typeof rawId !== "string") return rawId;
    const url = requestUrl(request);
    if (url.searchParams.has("ticket")) {
      const ticketUser = yield* auth.resolveStreamTicket(
        url.searchParams.get("ticket") ?? "",
        TrackId.make(rawId),
      );
      const authHeader = HttpConditional.readHeaderValue(request.headers, "authorization");
      if (authHeader !== undefined && /^bearer\s+/iu.test(authHeader)) {
        const bearerUser = yield* auth.authenticateRequest(request);
        if (bearerUser.id !== ticketUser.id) {
          return yield* new AuthService.UnauthorizedError({
            reason: "stream_ticket_user_mismatch",
          });
        }
      }
    } else {
      yield* auth.authenticateRequest(request);
    }
    const found = yield* store.getTrackFile(TrackId.make(rawId));
    if (Option.isNone(found)) {
      return httpNotFound("track not found");
    }
    if (found.value.filePath.startsWith("youtube://")) {
      const videoId = found.value.filePath.slice("youtube://".length);
      const firstResponse = yield* proxyYoutubeStreamById(request, acquisitionBaseUrl, videoId);
      if (firstResponse.status === 410 && acquisitionBaseUrl !== undefined) {
        const healedId = yield* healUnplayableYoutubeTrack(found.value.track, videoId);
        if (healedId !== null) {
          return yield* proxyYoutubeStreamById(request, acquisitionBaseUrl, healedId);
        }
      }
      return firstResponse;
    }
    return yield* media.streamTrack(
      buildStreamTrackInput(request, found.value, url.searchParams, "bitrate"),
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("library unavailable")),
      MediaFileNotFoundError: () => Effect.succeed(httpNotFound("media file not found")),
      MediaFilePathViolationError: () => Effect.succeed(httpForbidden("forbidden path")),
      MediaFileRangeError: ({ sizeBytes }) =>
        Effect.succeed(rangeNotSatisfiableResponse(sizeBytes)),
      MediaFileReadError: () => Effect.succeed(httpInternal("media read failed")),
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
      return httpNotFound("track not found");
    }
    if (found.value.filePath.startsWith("youtube://")) {
      return json({ accepted: true, trackId: found.value.track.id }, 202);
    }
    const { track } = found.value;
    const coverHash = track.coverHash;
    const url = requestUrl(request);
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("library unavailable")),
    }),
  );

  const trackLyrics = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing track id");
    if (typeof rawId !== "string") return rawId;
    const doc = yield* GraceOperations.trackLyrics(TrackId.make(rawId));
    if (doc === null) return httpNotFound("lyrics not found");
    return yield* conditionalJson(request, doc, `lyrics-${rawId}`);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "lyrics unavailable",
    }),
  );

  const trackLyricsCandidates = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = params.id ?? "";
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const parsed = yield* decodeTrackLyricsCandidatesRequest(
      typeof rawBody === "object" && rawBody !== null ? rawBody : {},
    );
    const response = yield* GraceOperations.trackLyricsCandidates(rawId, parsed);
    return yield* HttpConditional.jsonResponse(request, response);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "library unavailable",
      schemaError: "invalid lyrics search request",
    }),
  );

  const applyTrackLyrics = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = params.id ?? "";
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const parsed = yield* decodeApplyTrackLyricsRequest(
      typeof rawBody === "object" && rawBody !== null ? rawBody : {},
    );
    const response = yield* GraceOperations.applyTrackLyrics(rawId, parsed);
    return yield* HttpConditional.jsonResponse(request, response);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "library unavailable",
      schemaError: "invalid lyrics apply request",
    }),
  );

  const generatedCover = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = requestUrl(request).searchParams;
    return yield* generatedCoverResponse(
      request,
      params.get("album") ?? "",
      params.get("artist") ?? "",
      params.get("title") ?? "",
      CoverVariants.parseCoverWidth(params.get("w")),
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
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
      return httpNotFound("cover not found");
    }

    const requestedWidth = CoverVariants.parseCoverWidth(requestUrl(request).searchParams.get("w"));
    const response = yield* coverAssetResponse(request, config.dbPath, meta.value, requestedWidth, {
      allowCanonicalAvifPassthrough: true,
      notFound: () => Effect.succeed(httpNotFound("cover not found")),
      store,
    });
    yield* maybeRequestCanonicalCoverOptimization(coverOptimizer, meta.value);
    return response;
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("cover unavailable")),
    }),
  );

  const getQueue = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const cacheKey = `${user.id}\0${store.getQueueGeneration()}`;
    const cached = queuePayloadCache.get(cacheKey);
    if (cached !== undefined) {
      return yield* respondWithConditionalJsonPayload(request, cached);
    }
    const queue = yield* GraceOperations.getPlaybackQueue(user.id);
    const jsonPayload = buildConditionalJsonPayload(queue, `queue-${user.id}-${queue.revision}`);
    queuePayloadCache.set(cacheKey, jsonPayload);
    return yield* respondWithConditionalJsonPayload(request, jsonPayload);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "queue unavailable",
    }),
  );

  const putQueue = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const input = yield* decodeUpdatePlaybackQueueInput(rawBody);
    const saved = yield* GraceOperations.putPlaybackQueue(user.id, input);
    return yield* HttpConditional.jsonResponse(request, saved);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "queue unavailable",
      schemaError: "invalid queue payload",
    }),
  );

  const updateQueueState = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const input = yield* decodeUpdatePlaybackStateInput(rawBody);
    const res = yield* GraceOperations.updatePlaybackState(user.id, input);
    if (!res.applied) {
      return httpConflict("queue revision mismatch", res.queue);
    }
    return yield* HttpConditional.jsonResponse(request, res.statePatch);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "queue unavailable",
      schemaError: "invalid queue state payload",
    }),
  );

  const liveWs = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = requestUrl(request);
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      HttpServerError: () => Effect.succeed(httpUpgradeRequired("websocket upgrade required")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("sync unavailable")),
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      HttpServerError: () => Effect.succeed(httpBadRequest("invalid request")),
      SchemaError: () => Effect.succeed(httpBadRequest("invalid YouTube Music export or options")),
      InvalidYoutubeMusicExport: () => Effect.succeed(httpBadRequest("invalid YouTube Music file")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("import unavailable")),
    }),
  );

  const getFavorites = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const cacheKey = `${user.id}\0${store.getFavoritesGeneration()}`;
    const cached = favoritesPayloadCache.get(cacheKey);
    if (cached !== undefined) {
      return yield* respondWithConditionalJsonPayload(request, cached);
    }
    const entries = yield* store.listFavoriteEntries(user.id);
    const trackIds = entries.map((entry) => entry.trackId);
    const favoritedAtMs = GraceOperations.buildFavoritedAtMs(entries);
    const jsonPayload = buildConditionalJsonPayload(
      { trackIds, favoritedAtMs },
      `favorites-${user.id}`,
    );
    favoritesPayloadCache.set(cacheKey, jsonPayload);
    return yield* respondWithConditionalJsonPayload(request, jsonPayload);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "favorites unavailable",
    }),
  );

  const toggleTrackFavorite = Effect.fn("Routes.toggleTrackFavorite")(
    function* (favorite: boolean) {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const user = yield* auth.authenticateRequest(request);
      const params = yield* HttpRouter.params;
      const rawId = routeParamOrError(params.id, "missing track id");
      if (typeof rawId !== "string") return rawId;
      const delta = requestUrl(request).searchParams.get("delta") === "1";
      const response = yield* delta
        ? GraceOperations.setTrackFavoriteDelta(user.id, TrackId.make(rawId), favorite)
        : GraceOperations.setTrackFavorite(user.id, TrackId.make(rawId), favorite);
      return yield* HttpConditional.jsonResponse(request, response);
    },
    catchHttpFailures({
      libraryUnavailable: "favorites unavailable",
    }),
  );

  const listTokens = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const tokens = yield* store.listApiTokens(user.id);
    return yield* HttpConditional.jsonResponse(request, { tokens });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("tokens unavailable")),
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      SchemaError: () => Effect.succeed(httpBadRequest("invalid token request")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("tokens unavailable")),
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
      return httpNotFound("token not found");
    }
    return yield* HttpConditional.jsonResponse(request, { revoked: true, id: rawId });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("tokens unavailable")),
    }),
  );

  const mobileLogin = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = requestUrl(request);
    const codeChallenge = url.searchParams.get("code_challenge")?.trim();
    const codeChallengeMethod = url.searchParams.get("code_challenge_method")?.trim();
    const state = url.searchParams.get("state")?.trim();
    if (codeChallengeMethod !== undefined && codeChallengeMethod.length > 0) {
      if (codeChallengeMethod !== "S256") {
        return httpBadRequest("unsupported code_challenge_method");
      }
      if (codeChallenge === undefined || codeChallenge.length === 0) {
        return httpBadRequest("missing code_challenge");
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("auth unavailable")),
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
    // Caddy's mkProxy overwrites X-Real-Ip with {http.request.remote.host}.
    const clientIp =
      HttpConditional.readHeaderValue(request.headers, "x-real-ip") ??
      HttpConditional.readHeaderValue(request.headers, "x-forwarded-for")?.split(",")[0]?.trim() ??
      "local";
    const key = `${bucket}:${clientIp}`;
    const existing = pairRateWindow.get(key) ?? [];
    const recent = existing.filter((ts) => now - ts < PAIR_RATE_WINDOW_MS);
    if (recent.length >= maxHits) {
      pairRateWindow.delete(key);
      pairRateWindow.set(key, recent);
      return false;
    }
    recent.push(now);
    pairRateWindow.delete(key);
    pairRateWindow.set(key, recent);
    if (pairRateWindow.size > 512) {
      for (const [entryKey, hits] of pairRateWindow) {
        if (hits.every((ts) => now - ts >= PAIR_RATE_WINDOW_MS)) {
          pairRateWindow.delete(entryKey);
        }
      }
      // Strictly bound memory even if >512 distinct IPs are active inside the window.
      while (pairRateWindow.size > 512) {
        const oldestKey = pairRateWindow.keys().next().value;
        if (oldestKey === undefined) break;
        pairRateWindow.delete(oldestKey);
      }
    }
    return true;
  });

  const mobileExchange = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const allowed = yield* checkPairRateLimit(request, "exchange", 20);
    if (!allowed) {
      return httpTooManyRequests("too many pairing attempts, wait a few minutes");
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
      HttpServerError: () => Effect.succeed(httpBadRequest("invalid json body")),
      SchemaError: () => Effect.succeed(httpBadRequest("invalid exchange payload")),
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("invalid or expired code")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("auth unavailable")),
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("auth unavailable")),
    }),
  );

  const wsTicket = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const issued = yield* auth.issueWsTicket(user);
    return yield* HttpConditional.jsonResponse(request, WsTicketResponse.make(issued));
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("auth unavailable")),
    }),
  );

  const streamTicket = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const input = yield* decodeStreamTicketRequest(rawBody);
    const issued = yield* auth.issueStreamTicket(user, input.trackId);
    return yield* HttpConditional.jsonResponse(request, StreamTicketResponse.make(issued));
  }).pipe(
    Effect.catchTags({
      HttpServerError: () => Effect.succeed(httpBadRequest("invalid json body")),
      SchemaError: () => Effect.succeed(httpBadRequest("invalid stream ticket payload")),
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("auth unavailable")),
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
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("auth unavailable")),
    }),
  );

  const deviceCodeCreate = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const allowed = yield* checkPairRateLimit(request, "device-code", 20);
    if (!allowed) {
      return httpTooManyRequests("too many device code requests, wait a few minutes");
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
      SchemaError: () => Effect.succeed(httpBadRequest("invalid device code payload")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("auth unavailable")),
    }),
  );

  const deviceCodeApprove = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const allowed = yield* checkPairRateLimit(request, "device-approve", 20);
    if (!allowed) {
      return httpTooManyRequests("too many approval attempts, wait a few minutes");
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
      HttpServerError: () => Effect.succeed(httpBadRequest("invalid json body")),
      SchemaError: () => Effect.succeed(httpBadRequest("invalid device approval payload")),
      UnauthorizedError: () => Effect.succeed(httpUnauthorized("invalid or expired code")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("auth unavailable")),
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
      HttpServerError: () => Effect.succeed(httpBadRequest("invalid json body")),
      SchemaError: () => Effect.succeed(httpBadRequest("invalid poll payload")),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("auth unavailable")),
    }),
  );

  const trackSimilar = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing track id");
    if (typeof rawId !== "string") return rawId;
    const url = requestUrl(request);
    const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "25", 10);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 25;
    const response = yield* GraceOperations.similarTracks(user.id, TrackId.make(rawId), limit);
    return yield* HttpConditional.jsonResponse(request, response);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "similar tracks unavailable",
    }),
  );

  const artistDetail = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawName = routeParamOrError(params.name, "missing artist name");
    if (typeof rawName !== "string") return rawName;
    const decodedName = decodeUriComponentSafe(rawName);
    const response = yield* GraceOperations.getArtistDetail(decodedName);
    return yield* HttpConditional.jsonResponse(request, response);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "artist metadata unavailable",
    }),
  );

  const albumMetadata = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const url = requestUrl(request);
    const artist = url.searchParams.get("artist")?.trim() ?? "";
    const album = url.searchParams.get("album")?.trim() ?? "";
    if (artist.length === 0 || album.length === 0) {
      return httpBadRequest("missing artist or album");
    }
    const response = yield* GraceOperations.getAlbumMetadata(artist, album);
    return yield* HttpConditional.jsonResponse(request, response);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "album metadata unavailable",
    }),
  );

  const listMemories = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const cacheKey = `${user.id}\0${store.getMemoryGeneration()}`;
    const cached = memoriesPayloadCache.get(cacheKey);
    if (cached !== undefined) {
      return yield* respondWithConditionalJsonPayload(request, cached);
    }
    const response = yield* GraceOperations.listMemories(user.id);
    const jsonPayload = buildConditionalJsonPayload(response, `memories-${user.id}`);
    memoriesPayloadCache.set(cacheKey, jsonPayload);
    return yield* respondWithConditionalJsonPayload(request, jsonPayload);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "memories unavailable",
    }),
  );

  const memoryErrors = {
    UnauthorizedError: () => Effect.succeed(httpUnauthorized("unauthorized")),
    HttpServerError: (error: import("effect/http/HttpServerError").HttpServerError) =>
      Effect.succeed(
        error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
          ? httpPayloadTooLarge("payload too large")
          : httpBadRequest("invalid request"),
      ),
    SchemaError: () => Effect.succeed(httpBadRequest("invalid payload")),
    LibraryStoreError: () => Effect.succeed(httpUnavailable("memories unavailable")),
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
      InvalidShazamExport: () => Effect.succeed(httpBadRequest("invalid SyncedSongs.csv")),
    }),
  );

  const listProviderSettingsRoute = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const settings = yield* GraceOperations.listProviders(user);
    return json(settings);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "library unavailable",
    }),
  );

  const updateProviderEnvironmentRoute = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const providerId = routeParamOrError(params.id, "missing provider id");
    if (typeof providerId !== "string") return providerId;
    const parsed = yield* decodeProviderEnvironmentUpdate(yield* request.json);
    const settings = yield* GraceOperations.updateProviderEnvironment(user, providerId, parsed);
    return json(settings);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "library unavailable",
      schemaError: "invalid provider settings payload",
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
    return Option.isSome(result) ? json(result.value) : httpTooManyRequests("recognition busy", 5);
  }).pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.mebibytes(7)),
    Effect.catchTags({
      ...memoryErrors,
      RecognitionError: ({ reason, retryAfterSec }) => {
        switch (reason) {
          case "rate_limited":
            return Effect.succeed(httpTooManyRequests("recognition rate limited", retryAfterSec));
          case "unavailable":
            return Effect.succeed(httpUnavailable("recognition unavailable"));
          case "clip_too_large":
            return Effect.succeed(httpPayloadTooLarge("invalid audio clip"));
          case "unsupported_media_type":
            return Effect.succeed(httpUnsupportedMediaType("invalid audio clip"));
          case "invalid_audio":
            return Effect.succeed(httpBadRequest("invalid audio clip"));
        }
      },
    }),
  );

  const createMemory = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const parsed = yield* decodeCreateMusicMemoryInput(rawBody);
    const memory = yield* GraceOperations.createMemory(user.id, parsed);
    return yield* HttpConditional.jsonResponse(request, memory, 201);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "memories unavailable",
      schemaError: "invalid memory payload",
    }),
  );

  const deleteMemory = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing memory id");
    if (typeof rawId !== "string") return rawId;
    const deleted = yield* GraceOperations.deleteMemory(user.id, MemoryId.make(rawId));
    if (!deleted) {
      return httpNotFound("memory not found");
    }
    return HttpServerResponse.empty({ status: 204 });
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "memories unavailable",
    }),
  );

  const trackMetadataCandidates = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing track id");
    if (typeof rawId !== "string") return rawId;
    const trackId = TrackId.make(rawId);
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const parsed = yield* decodeTrackMetadataCandidatesRequest(
      typeof rawBody === "object" && rawBody !== null ? rawBody : {},
    );
    const response = yield* GraceOperations.trackMetadataCandidates(trackId, parsed);
    return yield* HttpConditional.jsonResponse(request, response);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "library unavailable",
      schemaError: "invalid metadata lookup payload",
    }),
  );

  const applyTrackMetadata = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = routeParamOrError(params.id, "missing track id");
    if (typeof rawId !== "string") return rawId;
    const trackId = TrackId.make(rawId);
    const rawBody = yield* request.json;
    const parsed = yield* decodeApplyTrackMetadataRequest(rawBody);
    const applied = yield* GraceOperations.applyTrackMetadata(user, trackId, parsed);
    return yield* HttpConditional.jsonResponse(request, applied);
  }).pipe(
    catchHttpFailures({
      libraryUnavailable: "library unavailable",
      schemaError: "invalid metadata apply payload",
      scanFailed: "library scan failed after metadata update",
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

  const extraRoutes = [...(yield* makeRpcRoutes(serverCapabilities))];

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
          staticCacheBytes -= staticAssetCacheEntryCost(removed);
        }
      }
    };

    const serveStatic = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = requestUrl(request);
      const rawPath = url.pathname === "/" ? "/index.html" : url.pathname;
      const relPath = rawPath.replace(/^\/+/u, "");
      const candidate = path.resolve(webRoot, relPath);
      const relative = path.relative(webRoot, candidate);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        return httpForbidden("forbidden");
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
        return httpNotFound("not found");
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
            staticCacheBytes -= staticAssetCacheEntryCost(existing);
          }
          const bytes = yield* fs.readFile(targetPath);
          const etag = `static-${HttpConditional.sha256Prefix(bytes)}`;
          const compressible =
            HttpConditional.isCompressibleContentType(contentType) && bytes.byteLength >= 512;
          const gzipBytes = compressible ? yield* HttpConditional.gzipBytes(bytes) : undefined;
          const zstdBytes = compressible ? yield* HttpConditional.zstdBytes(bytes) : undefined;
          entry = { mtimeMs, size, bytes, gzipBytes, zstdBytes, etag };
          const entryCost = staticAssetCacheEntryCost(entry);
          evictStaticCacheIfNeeded(entryCost);
          staticCache.set(targetPath, entry);
          staticCacheBytes += entryCost;
        }

        return yield* HttpConditional.respondWithConditionalBytes(request, {
          data: entry.bytes,
          precompressedGzip: entry.gzipBytes,
          precompressedZstd: entry.zstdBytes,
          contentType,
          etag: entry.etag,
          cacheControl,
        });
      }

      const largeEtag = `static-${size}-${mtimeMs}`;
      const largeCompressible =
        HttpConditional.isCompressibleContentType(contentType) &&
        size >= HttpConditional.GZIP_MIN_BYTES;
      const largeVary = largeCompressible ? "Accept-Encoding" : undefined;
      if (
        HttpConditional.matchesIfNoneMatch(
          HttpConditional.readHeaderValue(request.headers, "if-none-match"),
          largeEtag,
        )
      ) {
        return HttpConditional.notModifiedResponse(largeEtag, cacheControl, largeVary);
      }
      if (request.method === "HEAD") {
        return HttpServerResponse.empty({
          status: 200,
          headers: {
            "content-type": contentType,
            "content-length": String(size),
            etag: HttpConditional.formatEtag(largeEtag),
            "cache-control": cacheControl,
            ...(largeVary !== undefined ? { vary: largeVary } : {}),
          },
        });
      }
      const bun = getBunGlobal();
      if (bun !== undefined) {
        const acceptEncoding = HttpConditional.readHeaderValue(request.headers, "accept-encoding");
        const wantsZstd = HttpConditional.acceptsHeaderValue(acceptEncoding, "zstd", false);
        const wantsGzip = HttpConditional.acceptsHeaderValue(acceptEncoding, "gzip", true);
        const encoding =
          largeCompressible && wantsZstd && HttpConditional.supportsZstdCompression()
            ? "zstd"
            : largeCompressible && wantsGzip
              ? "gzip"
              : undefined;
        if (encoding !== undefined) {
          const stream = pipeWithCompression(bun.file(targetPath).stream(), encoding);
          if (stream !== undefined) {
            return HttpServerResponse.raw(stream, {
              status: 200,
              headers: {
                "content-type": contentType,
                "content-encoding": encoding,
                etag: HttpConditional.formatEtag(largeEtag),
                "cache-control": cacheControl,
                ...(largeVary !== undefined ? { vary: largeVary } : {}),
              },
            });
          }
        }
        return HttpServerResponse.raw(bun.file(targetPath).stream(), {
          status: 200,
          headers: {
            "content-type": contentType,
            "content-length": String(size),
            etag: HttpConditional.formatEtag(largeEtag),
            "cache-control": cacheControl,
            ...(largeVary !== undefined ? { vary: largeVary } : {}),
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
        PlatformError: () => Effect.succeed(httpInternal("asset read failed")),
      }),
    );

    extraRoutes.push(HttpRouter.route("GET", "/", serveStatic));
    extraRoutes.push(HttpRouter.route("GET", "/*", serveStatic));
  }

  const groupLayers = Layer.mergeAll(
    HttpApiBuilder.group(GraceHttpApi, "system", (handlers) =>
      handlers.handleAll({
        health: () => finalizeHandler(health),
        capabilities: () => finalizeHandler(capabilities),
        me: () => finalizeHandler(me),
        stats: () => finalizeHandler(stats),
        scan: () => finalizeHandler(triggerScan),
      }),
    ),
    HttpApiBuilder.group(GraceHttpApi, "auth", (handlers) =>
      handlers
        .handleAll({
          mobileLogin: () => finalizeHandler(mobileLogin),
          logout: () => finalizeHandler(logout),
          wsTicket: () => finalizeHandler(wsTicket),
          streamTicket: () => finalizeHandler(streamTicket),
          pair: () => finalizeHandler(mobilePair),
          tokens: () => finalizeHandler(listTokens),
          revokeToken: () => finalizeHandler(deleteToken),
        })
        .handleRaw("mobileExchange", () => finalizeHandler(mobileExchange))
        .handleRaw("deviceCode", () => finalizeHandler(deviceCodeCreate))
        .handleRaw("deviceCodeApprove", () => finalizeHandler(deviceCodeApprove))
        .handleRaw("deviceCodePoll", () => finalizeHandler(deviceCodePoll))
        .handleRaw("createToken", () => finalizeHandler(createToken)),
    ),
    HttpApiBuilder.group(GraceHttpApi, "library", (handlers) =>
      handlers
        .handleAll({
          tracks: () => finalizeHandler(searchTracks),
          prewarmTrack: () => finalizeHandler(prewarmTrack),
          lyrics: () => finalizeHandler(trackLyrics),
          similarTracks: () => finalizeHandler(trackSimilar),
          coverUpgradeStatus: () => finalizeHandler(coverUpgradeStatus),
          triggerCoverUpgrade: () => finalizeHandler(triggerCoverUpgrade),
          favorites: () => finalizeHandler(getFavorites),
          setFavorite: () => finalizeHandler(toggleTrackFavorite(true)),
          unsetFavorite: () => finalizeHandler(toggleTrackFavorite(false)),
          artistDetail: () => finalizeHandler(artistDetail),
          albumMetadata: () => finalizeHandler(albumMetadata),
        })
        .handleRaw("lyricsCandidates", () => finalizeHandler(trackLyricsCandidates))
        .handleRaw("applyLyrics", () => finalizeHandler(applyTrackLyrics))
        .handleRaw("metadataCandidates", () => finalizeHandler(trackMetadataCandidates))
        .handleRaw("applyMetadata", () => finalizeHandler(applyTrackMetadata))
        .handleRaw("previewYoutubeMusicImport", () => finalizeHandler(importYoutubeMusic(false)))
        .handleRaw("commitYoutubeMusicImport", () => finalizeHandler(importYoutubeMusic(true))),
    ),
    HttpApiBuilder.group(GraceHttpApi, "sync", (handlers) =>
      handlers
        .handleAll({
          delta: () => finalizeHandler(syncDelta),
          events: () => finalizeHandler(syncEvents),
          ws: () => finalizeHandler(liveWs),
        })
        .handleRaw("mutations", () => finalizeHandler(postMutation)),
    ),
    HttpApiBuilder.group(GraceHttpApi, "playback", (handlers) =>
      handlers
        .handleAll({
          queue: () => finalizeHandler(getQueue),
          history: () => finalizeHandler(getHistory),
          historyStats: () => finalizeHandler(getHistoryStats),
          historyExport: () => finalizeHandler(exportHistory),
          historyMlPriors: () => finalizeHandler(getHistoryMlPriors),
          federatedModel: () => finalizeHandler(getFederatedModel),
        })
        .handleRaw("putQueue", () => finalizeHandler(putQueue))
        .handleRaw("queueState", () => finalizeHandler(updateQueueState))
        .handleRaw("recordPlay", () => finalizeHandler(postHistoryPlay))
        .handleRaw("submitFederatedModelUpdate", () => finalizeHandler(postFederatedModelUpdate)),
    ),
    HttpApiBuilder.group(GraceHttpApi, "memories", (handlers) =>
      handlers
        .handleAll({
          list: () => finalizeHandler(listMemories),
          delete: () => finalizeHandler(deleteMemory),
        })
        .handleRaw("create", () => finalizeHandler(createMemory))
        .handleRaw("previewShazamImport", () => finalizeHandler(importShazam(false)))
        .handleRaw("commitShazamImport", () => finalizeHandler(importShazam(true)))
        .handleRaw("identify", () => finalizeHandler(identifySong)),
    ),
    HttpApiBuilder.group(GraceHttpApi, "discovery", (handlers) =>
      handlers
        .handleAll({
          catalogSearch: () => finalizeHandler(acquisitionCatalogSearch),
          youtubeSearch: () => finalizeHandler(acquisitionSearch),
          youtubeMatch: () => finalizeHandler(acquisitionYoutubeMatch),
          lyrics: () => finalizeHandler(acquisitionLyrics),
          upgradeStatus: () => finalizeHandler(acquisitionUpgradeStatus),
          soulseekSearchStatus: () => finalizeHandler(acquisitionSoulseekPoll),
          soulseekTransferStatus: () => finalizeHandler(acquisitionSoulseekTransferPoll),
        })
        .handleRaw("save", () => finalizeHandler(acquisitionDiscoverySave))
        .handleRaw("startUpgrade", () => finalizeHandler(acquisitionUpgradeStart))
        .handleRaw("soulseekSearch", () => finalizeHandler(acquisitionSoulseekSearch))
        .handleRaw("soulseekTransfer", () => finalizeHandler(acquisitionSoulseekTransfer))
        .handleRaw("soulseekImport", () => finalizeHandler(acquisitionSoulseekImport)),
    ),
    HttpApiBuilder.group(GraceHttpApi, "providers", (handlers) =>
      handlers
        .handleAll({
          list: () => finalizeHandler(listProviderSettingsRoute),
        })
        .handleRaw("updateEnvironment", () => finalizeHandler(updateProviderEnvironmentRoute)),
    ),
    HttpApiBuilder.group(GraceHttpApi, "media", (handlers) =>
      handlers.handleAll({
        streamTrack: () => finalizeHandler(streamTrack),
        cover: () => finalizeHandler(coverAsset),
        generatedCover: () => finalizeHandler(generatedCover),
        youtubeStream: () => finalizeHandler(acquisitionYoutubeStream),
        discoveryCover: () => finalizeHandler(acquisitionCover),
      }),
    ),
  );
  const apiLayer = HttpApiBuilder.layer(GraceHttpApi).pipe(
    Layer.provide(groupLayers),
    Layer.provide(HttpServer.layerServices),
  );
  return Layer.mergeAll(
    apiLayer,
    HttpRouter.addAll(extraRoutes),
    apiCorsMiddleware,
    apiQueryCompatMiddleware,
  );
});

export const layer = Layer.unwrap(apiRoutes);

// @effect-diagnostics nodeBuiltinImport:off -- uses async node:zlib gzip and node:crypto SHA-256 for non-blocking origin HTTP compression and ETags.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export const GZIP_MIN_BYTES = 512;
const GZIP_CACHE_MAX_ENTRIES = 64;
const GZIP_CACHE_MAX_BYTES = 4 * 1024 * 1024;
export const textEncoder = new TextEncoder();
export const NO_CACHE_CONTROL = "private, no-cache";

const COMPRESSIBLE_CONTENT_TYPES = new Set([
  "application/json",
  "application/xml",
  "text/xml",
  "text/html",
  "application/javascript",
  "text/javascript",
  "text/css",
  "image/svg+xml",
  "text/plain",
  "application/manifest+json",
]);

const gzipLruCache = new Map<string, Uint8Array>();
let gzipLruTotalBytes = 0;
let gzipCacheHits = 0;
let gzipCacheMisses = 0;

export const getGzipCacheStats = () => ({
  hits: gzipCacheHits,
  misses: gzipCacheMisses,
  entries: gzipLruCache.size,
  totalBytes: gzipLruTotalBytes,
});

export const sha256Prefix = (data: Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(data).digest("hex").slice(0, 24);

const getCachedGzip = (key: string): Uint8Array | undefined => {
  const hit = gzipLruCache.get(key);
  if (hit === undefined) return undefined;
  gzipLruCache.delete(key);
  gzipLruCache.set(key, hit);
  gzipCacheHits += 1;
  return hit;
};

const putCachedGzip = (key: string, bytes: Uint8Array): void => {
  if (bytes.byteLength > GZIP_CACHE_MAX_BYTES) return;
  const existing = gzipLruCache.get(key);
  if (existing !== undefined) {
    gzipLruCache.delete(key);
    gzipLruTotalBytes -= existing.byteLength;
  }
  while (
    gzipLruCache.size > 0 &&
    (gzipLruCache.size >= GZIP_CACHE_MAX_ENTRIES ||
      gzipLruTotalBytes + bytes.byteLength > GZIP_CACHE_MAX_BYTES)
  ) {
    const oldestKey = gzipLruCache.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = gzipLruCache.get(oldestKey);
    gzipLruCache.delete(oldestKey);
    if (evicted !== undefined) {
      gzipLruTotalBytes -= evicted.byteLength;
    }
  }
  gzipLruCache.set(key, bytes);
  gzipLruTotalBytes += bytes.byteLength;
};

export const isCompressibleContentType = (contentType: string): boolean => {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return COMPRESSIBLE_CONTENT_TYPES.has(mime);
};

export const acceptsHeaderValue = (
  header: string | undefined,
  token: string,
  wildcard: boolean,
): boolean => {
  if (header === undefined) return false;
  const target = token.trim().toLowerCase();
  for (const part of header.split(",")) {
    const segments = part
      .trim()
      .toLowerCase()
      .split(";")
      .map((s) => s.trim());
    const coding = segments[0];
    if (coding !== target && !(wildcard && coding === "*")) continue;
    const qParam = segments.slice(1).find((s) => s.startsWith("q="));
    if (qParam !== undefined) {
      const q = Number.parseFloat(qParam.slice(2));
      if (Number.isFinite(q) && q <= 0) continue;
    }
    return true;
  }
  return false;
};

const acceptsEncoding = (
  request: HttpServerRequest.HttpServerRequest,
  encoding: "zstd" | "gzip",
): boolean =>
  acceptsHeaderValue(
    readHeaderValue(request.headers, "accept-encoding"),
    encoding,
    encoding === "gzip",
  );

interface BunCompressionRuntime {
  readonly zstdCompress?: (
    data: Uint8Array,
    options?: { readonly level?: number },
  ) => Promise<Uint8Array>;
}

const getBunCompression = (): BunCompressionRuntime | undefined =>
  (globalThis as { readonly Bun?: BunCompressionRuntime }).Bun;

const zstdBytesWith = (
  compress: NonNullable<BunCompressionRuntime["zstdCompress"]>,
  data: Uint8Array,
): Effect.Effect<Uint8Array | undefined> =>
  Effect.promise(() => compress(data, { level: 3 }).catch(() => undefined));

const NO_COMPRESSED_BYTES: Uint8Array | undefined = undefined;

export const supportsZstdCompression = (): boolean =>
  typeof getBunCompression()?.zstdCompress === "function";

export const zstdBytes = (data: Uint8Array): Effect.Effect<Uint8Array | undefined> => {
  const zstdCompress = getBunCompression()?.zstdCompress;
  if (typeof zstdCompress !== "function") return Effect.succeed(NO_COMPRESSED_BYTES);
  return zstdBytesWith(zstdCompress, data);
};

const mergeVaryHeader = (existing: string | undefined, token: string): string => {
  const items: Array<string> = [];
  const seen = new Set<string>();
  for (const raw of [existing, token]) {
    if (raw === undefined) continue;
    for (const part of raw.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length === 0) continue;
      const lower = trimmed.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        items.push(trimmed);
      }
    }
  }
  return items.join(", ");
};

export const gzipBytes = (data: Uint8Array): Effect.Effect<Uint8Array | undefined> =>
  Effect.promise(
    () =>
      new Promise<Uint8Array | undefined>((resolve) => {
        NodeZlib.gzip(data, (error, compressed) => {
          if (error !== null || compressed === undefined) {
            resolve(undefined);
            return;
          }
          resolve(new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength));
        });
      }),
  );

export const readHeaderValue = (
  headers: HttpServerRequest.HttpServerRequest["headers"],
  name: string,
): string | undefined => {
  const value = headers[name.toLowerCase()];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
};

const stripQuotes = (etag: string): string =>
  etag.startsWith('"') && etag.endsWith('"') && etag.length >= 2 ? etag.slice(1, -1) : etag;

export const formatEtag = (etag: string): string => `"${stripQuotes(etag)}"`;

export const matchesIfNoneMatch = (header: string | undefined, etag: string): boolean => {
  if (header === undefined || header.trim().length === 0) return false;
  const raw = stripQuotes(etag);
  const quoted = formatEtag(raw);
  for (const part of header.split(",")) {
    const token = part.trim();
    if (token.length === 0) continue;
    if (token === "*") return true;
    const candidate = token.startsWith("W/") ? token.slice(2).trim() : token;
    if (candidate === quoted || candidate === raw) {
      return true;
    }
  }
  return false;
};

export const matchesIfRange = (header: string | undefined, etag: string): boolean => {
  if (header === undefined || header.trim().length === 0) return true;
  const trimmed = header.trim();
  if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) return false;
  const raw = stripQuotes(etag);
  const quoted = formatEtag(raw);
  return trimmed === quoted || trimmed === raw;
};

export const notModifiedResponse = (
  etag: string,
  cacheControl?: string,
  vary?: string,
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.empty({
    status: 304,
    headers: {
      etag: formatEtag(etag),
      ...(cacheControl !== undefined ? { "cache-control": cacheControl } : {}),
      ...(vary !== undefined && vary.length > 0 ? { vary } : {}),
    },
  });

const compressBytesResponse = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  options: {
    readonly data: Uint8Array;
    readonly contentType: string;
    readonly status?: number | undefined;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly etag?: string | undefined;
    readonly precompressedGzip?: Uint8Array | undefined;
    readonly precompressedZstd?: Uint8Array | undefined;
  },
) {
  const status = options.status ?? 200;
  const compressible =
    isCompressibleContentType(options.contentType) && options.data.byteLength >= GZIP_MIN_BYTES;
  const existingVary = options.headers?.vary;
  const vary = compressible ? mergeVaryHeader(existingVary, "Accept-Encoding") : existingVary;

  const baseHeaders: Record<string, string> = {
    ...options.headers,
    "content-type": options.contentType,
    ...(vary !== undefined && vary.length > 0 ? { vary } : {}),
  };

  if (request.method === "HEAD") {
    return HttpServerResponse.empty({
      status,
      headers: {
        ...baseHeaders,
        "content-length": String(options.data.byteLength),
      },
    });
  }

  const tryCompressedResponse = Effect.fn("HttpConditional.tryCompressedResponse")(function* (
    encoding: "zstd" | "gzip",
    cacheKey: string | undefined,
    compress: () => Effect.Effect<Uint8Array | undefined>,
    precompressed?: Uint8Array,
  ) {
    let compressed =
      precompressed ?? (cacheKey !== undefined ? getCachedGzip(cacheKey) : undefined);
    if (compressed === undefined) {
      gzipCacheMisses += 1;
      compressed = yield* compress();
      if (
        compressed !== undefined &&
        cacheKey !== undefined &&
        compressed.byteLength < options.data.byteLength
      ) {
        putCachedGzip(cacheKey, compressed);
      }
    }
    if (compressed === undefined || compressed.byteLength >= options.data.byteLength) {
      return undefined;
    }
    return HttpServerResponse.uint8Array(compressed, {
      status,
      headers: {
        ...baseHeaders,
        "content-encoding": encoding,
        "content-length": String(compressed.byteLength),
      },
    });
  });

  if (compressible) {
    const cacheKey = options.etag !== undefined ? formatEtag(options.etag) : undefined;
    const zstdCompress = getBunCompression()?.zstdCompress;
    if (
      acceptsEncoding(request, "zstd") &&
      (options.precompressedZstd !== undefined || typeof zstdCompress === "function")
    ) {
      const response = yield* tryCompressedResponse(
        "zstd",
        cacheKey !== undefined ? `zstd:${cacheKey}` : undefined,
        () =>
          typeof zstdCompress === "function"
            ? zstdBytesWith(zstdCompress, options.data)
            : Effect.succeed(NO_COMPRESSED_BYTES),
        options.precompressedZstd,
      );
      if (response !== undefined) return response;
    }

    if (acceptsEncoding(request, "gzip")) {
      const response = yield* tryCompressedResponse(
        "gzip",
        cacheKey,
        () => gzipBytes(options.data),
        options.precompressedGzip,
      );
      if (response !== undefined) return response;
    }
  }

  return HttpServerResponse.uint8Array(options.data, {
    status,
    headers: {
      ...baseHeaders,
      "content-length": String(options.data.byteLength),
    },
  });
});

export const jsonResponse = (
  request: HttpServerRequest.HttpServerRequest,
  body: unknown,
  status = 200,
): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
  const bytes = textEncoder.encode(JSON.stringify(body));
  return compressBytesResponse(request, {
    data: bytes,
    contentType: "application/json; charset=utf-8",
    status,
  });
};

export const respondWithConditionalBytes = (
  request: HttpServerRequest.HttpServerRequest,
  options: {
    readonly data: Uint8Array;
    readonly contentType: string;
    readonly etag: string;
    readonly cacheControl: string;
    readonly vary?: string | undefined;
    readonly precompressedGzip?: Uint8Array | undefined;
    readonly precompressedZstd?: Uint8Array | undefined;
  },
): Effect.Effect<HttpServerResponse.HttpServerResponse> => {
  const compressible =
    isCompressibleContentType(options.contentType) && options.data.byteLength >= GZIP_MIN_BYTES;
  const vary = compressible ? mergeVaryHeader(options.vary, "Accept-Encoding") : options.vary;

  if (matchesIfNoneMatch(readHeaderValue(request.headers, "if-none-match"), options.etag)) {
    return Effect.succeed(notModifiedResponse(options.etag, options.cacheControl, vary));
  }
  return compressBytesResponse(request, {
    data: options.data,
    contentType: options.contentType,
    status: 200,
    etag: options.etag,
    headers: {
      etag: formatEtag(options.etag),
      "cache-control": options.cacheControl,
      ...(vary !== undefined && vary.length > 0 ? { vary } : {}),
    },
    precompressedGzip: options.precompressedGzip,
    precompressedZstd: options.precompressedZstd,
  });
};

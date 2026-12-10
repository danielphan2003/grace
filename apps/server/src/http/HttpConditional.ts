import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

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
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.empty({
    status: 304,
    headers: {
      etag: formatEtag(etag),
      ...(cacheControl !== undefined ? { "cache-control": cacheControl } : {}),
    },
  });

export const respondWithConditionalBytes = (
  request: HttpServerRequest.HttpServerRequest,
  options: {
    readonly data: Uint8Array;
    readonly contentType: string;
    readonly etag: string;
    readonly cacheControl: string;
  },
): HttpServerResponse.HttpServerResponse => {
  if (matchesIfNoneMatch(readHeaderValue(request.headers, "if-none-match"), options.etag)) {
    return notModifiedResponse(options.etag, options.cacheControl);
  }
  const headers = {
    "content-type": options.contentType,
    "content-length": String(options.data.byteLength),
    etag: formatEtag(options.etag),
    "cache-control": options.cacheControl,
  };
  if (request.method === "HEAD") {
    return HttpServerResponse.empty({ status: 200, headers });
  }
  return HttpServerResponse.uint8Array(options.data, { status: 200, headers });
};

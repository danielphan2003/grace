// @effect-diagnostics globalFetch:off -- relay transport wraps platform/Web fetch and WebSocket hosts for E2EE tunneling.
import type { GraceFetchFn, GraceHttpRequestInit, GraceHttpResponse } from "./host.ts";
import {
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  createLengthPrefixedDecoder,
  decryptRelayFrame,
  decryptRelayFrameAsync,
  deriveRelayKeys,
  encryptRelayFrame,
  encryptRelayFrameAsync,
  encryptRelayFrameForVersion,
  RELAY_FRAME_VERSION_V2,
  supportsAsyncAesGcm,
  supportsSyncAesGcm,
  utf8Decode,
  utf8Encode,
} from "./relayCrypto.ts";

export const RELAY_HEADER_CLIENT_AUTH = "x-grace-relay-client-auth";
export const RELAY_HEADER_NODE_AUTH = "x-grace-relay-node-auth";
export const RELAY_VIRTUAL_HOST = "grace-relay.local";

export interface RelayConfig {
  readonly relayUrl: string;
  readonly nodeId: string;
  readonly e2eeKey: string;
}

export interface RelayHttpRequestEnvelope {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyBase64?: string;
  readonly acceptTunnelEncoding?: "gzip";
}

export interface RelayHttpResponseHead {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly tunnelEncoding?: "gzip";
}

export interface RelayWebSocketLike {
  readonly addEventListener: (
    type: "message" | "close" | "error" | "open",
    listener: (event: { readonly data?: unknown }) => void,
  ) => void;
  readonly close: () => void;
  readonly send?: (data: string | Uint8Array) => void;
  readonly readyState?: number | undefined;
}

export interface RelayClientWebSocket extends RelayWebSocketLike {
  readonly send: (data: string | Uint8Array) => void;
}

export type RelayWebSocketCreateFn = (url: string) => RelayWebSocketLike;

export interface RelayTransportOptions {
  readonly randomBytes?: (len: number) => Uint8Array;
}

export interface RelayPairingParamsLike {
  readonly get: (name: string) => string | null;
}

interface WebHeadersLike {
  forEach: (callback: (value: string, key: string) => void) => void;
}

interface WebRequestLike {
  readonly url: string;
  readonly method: string;
  readonly headers: WebHeadersLike;
  readonly body: unknown;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

interface WebReaderLike {
  read: () => Promise<
    | { readonly done: true; readonly value?: undefined }
    | { readonly done: false; readonly value: Uint8Array }
  >;
  cancel: (reason?: unknown) => Promise<void>;
}

interface WebBodyLike {
  getReader: () => WebReaderLike;
}

interface WebResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly body: WebBodyLike | null;
  text: () => Promise<string>;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

interface WebReadableStreamLike {
  readonly pipeThrough?: (transform: unknown) => WebReadableStreamLike;
}

interface WebRuntimeGlobals {
  readonly Request?: new (input: unknown) => WebRequestLike;
  readonly Headers?: new (init?: unknown) => WebHeadersLike;
  readonly Response?: new (
    body: unknown,
    init?: { readonly status?: number; readonly headers?: Record<string, string> },
  ) => WebResponseLike;
  readonly ReadableStream?: new (underlyingSource: {
    start?: (controller: {
      enqueue: (chunk: Uint8Array<ArrayBuffer>) => void;
      close: () => void;
    }) => void;
    pull?: (controller: {
      enqueue: (chunk: Uint8Array<ArrayBuffer>) => void;
      close: () => void;
      error: (err: unknown) => void;
    }) => void | Promise<void>;
    cancel?: (reason?: unknown) => void | Promise<void>;
  }) => WebReadableStreamLike;
  readonly DecompressionStream?: new (format: "gzip") => unknown;
}

const hasGzipDecompression = (): boolean => {
  const globals = globalThis as unknown as WebRuntimeGlobals;
  const streamProto = (
    globals.ReadableStream as unknown as { readonly prototype?: WebReadableStreamLike } | undefined
  )?.prototype;
  return (
    typeof globals.DecompressionStream === "function" &&
    typeof globals.ReadableStream === "function" &&
    typeof globals.Response === "function" &&
    typeof streamProto?.pipeThrough === "function"
  );
};

async function decompressGzipBytes(
  compressed: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const globals = globalThis as unknown as WebRuntimeGlobals;
  const DecompressionStreamCtor = globals.DecompressionStream;
  const ReadableStreamCtor = globals.ReadableStream;
  const ResponseCtor = globals.Response;
  if (!DecompressionStreamCtor || !ReadableStreamCtor || !ResponseCtor) {
    throw new Error("Gzip decompression unavailable");
  }
  const source = new ReadableStreamCtor({
    start(controller) {
      controller.enqueue(compressed);
      controller.close();
    },
  });
  const pipeThrough = source.pipeThrough;
  if (typeof pipeThrough !== "function") {
    throw new Error("Gzip decompression unavailable");
  }
  const decompressedStream = pipeThrough.call(source, new DecompressionStreamCtor("gzip"));
  const buf = await new ResponseCtor(decompressedStream).arrayBuffer();
  return new Uint8Array(buf);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const trimTrailingSlashes = (url: string): string => {
  const trimmed = url.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return trimmed.slice(0, end);
};

const toWsBaseUrl = (httpUrl: string): string => {
  const clean = trimTrailingSlashes(httpUrl);
  if (clean.startsWith("https://")) return `wss://${clean.slice(8)}`;
  if (clean.startsWith("http://")) return `ws://${clean.slice(7)}`;
  return clean;
};

export function normalizeRelayConfig(raw: unknown): RelayConfig | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.relayUrl !== "string" ||
    typeof raw.nodeId !== "string" ||
    typeof raw.e2eeKey !== "string"
  ) {
    return undefined;
  }
  const relayUrl = trimTrailingSlashes(raw.relayUrl);
  const nodeId = raw.nodeId.trim();
  const e2eeKey = raw.e2eeKey.trim();
  if (!/^https?:\/\/[^/?#\s]+/iu.test(relayUrl) || nodeId.length === 0 || e2eeKey.length === 0) {
    return undefined;
  }
  try {
    deriveRelayKeys(e2eeKey);
  } catch {
    return undefined;
  }
  return {
    relayUrl,
    nodeId,
    e2eeKey,
  };
}

export function buildRelayVirtualServerUrl(nodeId: string): string {
  return `https://${RELAY_VIRTUAL_HOST}/${encodeURIComponent(nodeId)}`;
}

const RELAY_VIRTUAL_URL_PATTERN = new RegExp(
  `^https?:\\/\\/${RELAY_VIRTUAL_HOST.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\/([^/?#]+)(.*)$`,
  "iu",
);

export function parseRelayVirtualUrl(
  url: string,
): { readonly nodeId: string; readonly path: string } | null {
  const match = RELAY_VIRTUAL_URL_PATTERN.exec(url.trim());
  if (!match) return null;
  let nodeId: string;
  try {
    nodeId = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  if (nodeId.length === 0) return null;
  const rawRest = match[2] ?? "";
  const hashIdx = rawRest.indexOf("#");
  const withoutHash = hashIdx >= 0 ? rawRest.slice(0, hashIdx) : rawRest;
  const path =
    withoutHash.length === 0 ? "/" : withoutHash.startsWith("/") ? withoutHash : `/${withoutHash}`;
  return { nodeId, path };
}

export function buildRelayTunnelUrl(relayUrl: string, nodeId: string): string {
  return `${trimTrailingSlashes(relayUrl)}/api/relay/tunnel/${encodeURIComponent(nodeId)}`;
}

export function buildRelayStatusUrl(relayUrl: string, nodeId: string): string {
  return `${trimTrailingSlashes(relayUrl)}/api/relay/status/${encodeURIComponent(nodeId)}`;
}

export function buildRelayNodeWsUrl(relayUrl: string, nodeId: string): string {
  return `${toWsBaseUrl(relayUrl)}/api/relay/node/${encodeURIComponent(nodeId)}`;
}

export function buildRelayClientWsUrl(
  relayUrl: string,
  nodeId: string,
  clientAuthProof: string,
): string {
  return `${toWsBaseUrl(relayUrl)}/api/relay/client/${encodeURIComponent(nodeId)}?auth=${encodeURIComponent(clientAuthProof)}`;
}

export function parseRelayPairingParams(params: RelayPairingParamsLike): RelayConfig | undefined {
  const relayUrl = params.get("relay");
  const nodeId = params.get("node");
  const e2eeKey = params.get("e2ee");
  if (!relayUrl || !nodeId || !e2eeKey) return undefined;
  return normalizeRelayConfig({ relayUrl, nodeId, e2eeKey });
}

export function formatRelayPairQuery(relay: RelayConfig): string {
  return `relay=${encodeURIComponent(trimTrailingSlashes(relay.relayUrl))}&node=${encodeURIComponent(relay.nodeId)}&e2ee=${encodeURIComponent(relay.e2eeKey)}`;
}

function extractRelayRequestPath(input: string, expectedNodeId: string): string {
  const virtual = parseRelayVirtualUrl(input);
  if (virtual !== null) {
    if (virtual.nodeId !== expectedNodeId) {
      throw new Error("Relay nodeId mismatch");
    }
    return virtual.path;
  }
  const trimmed = input.trim();
  const hashIdx = trimmed.indexOf("#");
  const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  if (withoutHash.startsWith("/")) {
    return withoutHash;
  }
  const originMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?]+(.*)$/u.exec(withoutHash);
  if (originMatch) {
    const rest = originMatch[1] ?? "";
    if (rest.length === 0) return "/";
    return rest.startsWith("/") ? rest : `/${rest}`;
  }
  return withoutHash.length === 0 ? "/" : `/${withoutHash}`;
}

function parseResponseHead(plainBytes: Uint8Array): RelayHttpResponseHead {
  const parsed = JSON.parse(utf8Decode(plainBytes)) as unknown;
  if (!isRecord(parsed) || typeof parsed.status !== "number" || !Number.isInteger(parsed.status)) {
    throw new Error("Invalid relay response head");
  }
  const headers: Record<string, string> = {};
  if (isRecord(parsed.headers)) {
    for (const [k, v] of Object.entries(parsed.headers)) {
      if (typeof v === "string") {
        headers[k] = v;
      }
    }
  }
  return {
    status: parsed.status,
    headers,
    ...(parsed.tunnelEncoding === "gzip" ? { tunnelEncoding: "gzip" as const } : {}),
  };
}

function concatChunks(
  chunks: ReadonlyArray<Uint8Array>,
  totalLen: number,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

async function readGraceResponseBytes(res: GraceHttpResponse): Promise<Uint8Array> {
  if (typeof res.arrayBuffer === "function") {
    return new Uint8Array(await res.arrayBuffer());
  }
  return utf8Encode(await res.text());
}

interface RelayTunnelResponseLike {
  readonly ok: boolean;
  readonly status: number;
  text: () => Promise<string>;
}

type RelayDerivedKeys = ReturnType<typeof deriveRelayKeys>;

async function sendRelayEnvelope<TRes extends RelayTunnelResponseLike>(
  callFetch: (
    url: string,
    init: {
      readonly method: string;
      readonly headers: Record<string, string>;
      readonly body: Uint8Array<ArrayBuffer>;
      readonly signal?: unknown;
    },
  ) => Promise<TRes>,
  tunnelUrl: string,
  keys: RelayDerivedKeys,
  envelope: RelayHttpRequestEnvelope,
  options: RelayTransportOptions | undefined,
  signal: unknown,
): Promise<TRes> {
  const reqFrame = await encryptRelayFrameAsync(
    keys.encKey,
    utf8Encode(JSON.stringify(envelope)),
    "req",
    undefined,
    options?.randomBytes,
  );
  const relayRes = await callFetch(tunnelUrl, {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
      [RELAY_HEADER_CLIENT_AUTH]: keys.clientAuthProof,
    },
    body: reqFrame,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!relayRes.ok) {
    const errBody = await relayRes.text().catch(() => "");
    throw new Error(`Relay tunnel error (${relayRes.status})${errBody ? `: ${errBody}` : ""}`);
  }
  return relayRes;
}

interface DecodedRelayResponse {
  readonly head: RelayHttpResponseHead;
  readonly bodyChunks: ReadonlyArray<Uint8Array>;
  readonly totalBodyLen: number;
}

async function decodeCompleteRelayResponse(
  encKey: RelayDerivedKeys["encKey"],
  frames: ReadonlyArray<Uint8Array>,
): Promise<DecodedRelayResponse> {
  if (frames.length < 2) {
    throw new Error("Relay stream truncated before EOF");
  }
  const head = parseResponseHead(await decryptRelayFrameAsync(encKey, frames[0]!, "res-head"));
  const bodyChunks: Array<Uint8Array> = [];
  let totalBodyLen = 0;
  let eofSeen = false;
  for (let i = 1; i < frames.length; i += 1) {
    const seq = i - 1;
    const chunk = await decryptRelayFrameAsync(encKey, frames[i]!, `res-chunk:${seq}`);
    if (chunk.length === 0) {
      if (i !== frames.length - 1) {
        throw new Error("Unexpected frame after relay EOF");
      }
      eofSeen = true;
      break;
    }
    bodyChunks.push(chunk);
    totalBodyLen += chunk.length;
  }
  if (!eofSeen) {
    throw new Error("Relay stream truncated before EOF");
  }
  return { head, bodyChunks, totalBodyLen };
}

export function createRelayGraceFetch(
  relay: RelayConfig,
  baseFetch: GraceFetchFn,
  options?: RelayTransportOptions,
): GraceFetchFn {
  const keys = deriveRelayKeys(relay.e2eeKey);
  const tunnelUrl = buildRelayTunnelUrl(relay.relayUrl, relay.nodeId);

  return async (input: string, init?: GraceHttpRequestInit): Promise<GraceHttpResponse> => {
    const path = extractRelayRequestPath(input, relay.nodeId);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = init?.headers ? { ...init.headers } : {};
    let bodyBase64: string | undefined;
    if (init?.body !== undefined) {
      const bodyBytes = typeof init.body === "string" ? utf8Encode(init.body) : init.body;
      bodyBase64 = bytesToBase64(bodyBytes);
    }

    const envelope: RelayHttpRequestEnvelope = {
      method,
      path,
      headers,
      ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      ...(hasGzipDecompression() ? { acceptTunnelEncoding: "gzip" as const } : {}),
    };
    const relayRes = await sendRelayEnvelope(
      (url, reqInit) => baseFetch(url, reqInit as unknown as GraceHttpRequestInit),
      tunnelUrl,
      keys,
      envelope,
      options,
      init?.signal,
    );

    const rawBytes = await readGraceResponseBytes(relayRes);
    const decoder = createLengthPrefixedDecoder();
    const frames = decoder.push(rawBytes);
    if (decoder.pendingBytes > 0) {
      throw new Error("Relay stream truncated before EOF");
    }

    const { head, bodyChunks, totalBodyLen } = await decodeCompleteRelayResponse(
      keys.encKey,
      frames,
    );

    const rawBodyBytes = concatChunks(bodyChunks, totalBodyLen);
    const bodyBytes =
      head.tunnelEncoding === "gzip" ? await decompressGzipBytes(rawBodyBytes) : rawBodyBytes;
    return {
      ok: head.status >= 200 && head.status < 300,
      status: head.status,
      headers: head.headers,
      json: async () => JSON.parse(utf8Decode(bodyBytes)) as unknown,
      text: async () => utf8Decode(bodyBytes),
      arrayBuffer: async () => {
        const copy = new Uint8Array(bodyBytes.length);
        copy.set(bodyBytes);
        return copy.buffer;
      },
    };
  };
}

const isWebHeadersLike = (value: unknown): value is WebHeadersLike =>
  isRecord(value) && typeof value.forEach === "function";

const isWebRequestLike = (value: unknown): value is WebRequestLike => {
  if (!isRecord(value) || typeof value.url !== "string") return false;
  const WebRequestCtor = (globalThis as unknown as WebRuntimeGlobals).Request;
  return WebRequestCtor !== undefined
    ? value instanceof WebRequestCtor
    : typeof value.arrayBuffer === "function";
};

function collectWebHeaders(input: unknown, initHeaders: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const WebHeadersCtor = (globalThis as unknown as WebRuntimeGlobals).Headers;

  const copyFrom = (source: unknown) => {
    if (!source) return;
    if (isWebHeadersLike(source)) {
      source.forEach((value, key) => {
        out[key] = value;
      });
      return;
    }
    if (WebHeadersCtor) {
      new WebHeadersCtor(source).forEach((value, key) => {
        out[key] = value;
      });
      return;
    }
    if (Array.isArray(source)) {
      for (const pair of source) {
        if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") {
          out[pair[0]] = pair[1];
        }
      }
      return;
    }
    if (isRecord(source)) {
      for (const [key, value] of Object.entries(source)) {
        if (typeof value === "string") {
          out[key] = value;
        }
      }
    }
  };

  if (isWebRequestLike(input)) {
    copyFrom(input.headers);
  }
  copyFrom(initHeaders);
  return out;
}

async function encodeWebRequestBody(
  input: unknown,
  initBody: unknown,
): Promise<string | undefined> {
  const WebResponseCtor = (globalThis as unknown as WebRuntimeGlobals).Response;
  if (initBody !== undefined && initBody !== null) {
    if (typeof initBody === "string") {
      return bytesToBase64(utf8Encode(initBody));
    }
    if (initBody instanceof Uint8Array) {
      return bytesToBase64(initBody);
    }
    if (initBody instanceof ArrayBuffer) {
      return bytesToBase64(new Uint8Array(initBody));
    }
    if (ArrayBuffer.isView(initBody)) {
      return bytesToBase64(
        new Uint8Array(initBody.buffer, initBody.byteOffset, initBody.byteLength),
      );
    }
    if (WebResponseCtor) {
      const buf = await new WebResponseCtor(initBody).arrayBuffer();
      return bytesToBase64(new Uint8Array(buf));
    }
  }
  if (isWebRequestLike(input) && input.body !== null && input.body !== undefined) {
    const buf = await input.arrayBuffer();
    return bytesToBase64(new Uint8Array(buf));
  }
  return undefined;
}

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export function createRelayWebFetch<
  TFetch extends (input: never, init?: never) => Promise<unknown>,
>(relay: RelayConfig, baseFetch: TFetch, options?: RelayTransportOptions): TFetch {
  const keys = deriveRelayKeys(relay.e2eeKey);
  const tunnelUrl = buildRelayTunnelUrl(relay.relayUrl, relay.nodeId);

  const relayFetch = async (
    input: unknown,
    init?: {
      readonly method?: string;
      readonly headers?: unknown;
      readonly body?: unknown;
      readonly signal?: unknown;
    },
  ): Promise<WebResponseLike> => {
    const globals = globalThis as unknown as WebRuntimeGlobals;
    const WebResponseCtor = globals.Response;
    const WebReadableStreamCtor = globals.ReadableStream;
    if (!WebResponseCtor || !WebReadableStreamCtor) {
      throw new Error("Web Fetch Response/ReadableStream APIs unavailable");
    }

    const urlStr =
      typeof input === "string"
        ? input
        : isRecord(input) && typeof input.href === "string"
          ? input.href
          : isRecord(input) && typeof input.url === "string"
            ? input.url
            : String(input);
    const path = extractRelayRequestPath(urlStr, relay.nodeId);
    const method = (init?.method ?? (isWebRequestLike(input) ? input.method : "GET")).toUpperCase();
    const headers = collectWebHeaders(input, init?.headers);
    const bodyBase64 = await encodeWebRequestBody(input, init?.body);

    const envelope: RelayHttpRequestEnvelope = {
      method,
      path,
      headers,
      ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      ...(hasGzipDecompression() ? { acceptTunnelEncoding: "gzip" as const } : {}),
    };
    const callBaseFetch = baseFetch as unknown as (
      url: string,
      reqInit: {
        readonly method: string;
        readonly headers: Record<string, string>;
        readonly body: Uint8Array<ArrayBuffer>;
        readonly signal?: unknown;
      },
    ) => Promise<WebResponseLike>;
    const relayRes = await sendRelayEnvelope(
      callBaseFetch,
      tunnelUrl,
      keys,
      envelope,
      options,
      init?.signal,
    );

    const decoder = createLengthPrefixedDecoder();
    const pendingFrames: Array<Uint8Array<ArrayBuffer>> = [];
    let head: RelayHttpResponseHead | null = null;
    let seq = 0;
    let eofSeen = false;

    if (!relayRes.body) {
      const raw = new Uint8Array(await relayRes.arrayBuffer());
      const frames = decoder.push(raw);
      if (decoder.pendingBytes > 0) {
        throw new Error("Relay stream truncated before EOF");
      }
      const complete = await decodeCompleteRelayResponse(keys.encKey, frames);
      if (NULL_BODY_STATUSES.has(complete.head.status)) {
        return new WebResponseCtor(null, {
          status: complete.head.status,
          headers: complete.head.headers,
        });
      }
      const rawBody = concatChunks(complete.bodyChunks, complete.totalBodyLen);
      const body =
        complete.head.tunnelEncoding === "gzip" ? await decompressGzipBytes(rawBody) : rawBody;
      return new WebResponseCtor(body, {
        status: complete.head.status,
        headers: complete.head.headers,
      });
    }

    const reader = relayRes.body.getReader();
    let readerDone = false;

    while (head === null) {
      const next = await reader.read();
      if (next.done) {
        throw new Error("Relay stream truncated before response head");
      }
      const frames = decoder.push(next.value);
      if (frames.length > 0) {
        head = parseResponseHead(await decryptRelayFrameAsync(keys.encKey, frames[0]!, "res-head"));
        for (let i = 1; i < frames.length; i += 1) {
          pendingFrames.push(frames[i]!);
        }
      }
    }

    const processPending = async (
      enqueue?: (chunk: Uint8Array<ArrayBuffer>) => void,
    ): Promise<boolean> => {
      while (pendingFrames.length > 0) {
        const frame = pendingFrames.shift()!;
        const plain = await decryptRelayFrameAsync(keys.encKey, frame, `res-chunk:${seq}`);
        seq += 1;
        if (plain.length === 0) {
          if (pendingFrames.length > 0) {
            throw new Error("Unexpected frame after relay EOF");
          }
          return true;
        }
        enqueue?.(plain);
      }
      return false;
    };

    if (NULL_BODY_STATUSES.has(head.status)) {
      eofSeen = await processPending();
      while (!eofSeen) {
        const next = await reader.read();
        if (next.done) {
          readerDone = true;
          break;
        }
        const frames = decoder.push(next.value);
        for (const frame of frames) pendingFrames.push(frame);
        eofSeen = await processPending();
      }
      if (!eofSeen || decoder.pendingBytes > 0) {
        throw new Error("Relay stream truncated before EOF");
      }
      if (!readerDone) {
        void reader.cancel().catch(() => {});
      }
      return new WebResponseCtor(null, { status: head.status, headers: head.headers });
    }

    const stream = new WebReadableStreamCtor({
      async pull(controller) {
        try {
          while (!eofSeen) {
            let emitted = false;
            eofSeen = await processPending((chunk) => {
              controller.enqueue(chunk);
              emitted = true;
            });
            if (eofSeen) {
              if (decoder.pendingBytes > 0) {
                throw new Error("Relay stream truncated before EOF");
              }
              controller.close();
              void reader.cancel().catch(() => {});
              return;
            }
            if (emitted) {
              return;
            }
            const next = await reader.read();
            if (next.done) {
              throw new Error("Relay stream truncated before EOF");
            }
            const frames = decoder.push(next.value);
            for (const frame of frames) {
              pendingFrames.push(frame);
            }
          }
        } catch (err) {
          controller.error(err);
          void reader.cancel().catch(() => {});
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => {});
      },
    });

    const responseBody =
      head.tunnelEncoding === "gzip" &&
      globals.DecompressionStream &&
      typeof stream.pipeThrough === "function"
        ? stream.pipeThrough(new globals.DecompressionStream("gzip"))
        : stream;

    return new WebResponseCtor(responseBody, {
      status: head.status,
      headers: head.headers,
    });
  };

  return relayFetch as unknown as TFetch;
}

export function createRelayWebSocket(
  relay: RelayConfig,
  baseCreateWs: RelayWebSocketCreateFn,
  options?: {
    readonly ticket?: string;
    readonly randomBytes?: (len: number) => Uint8Array;
  },
): RelayClientWebSocket {
  const keys = deriveRelayKeys(relay.e2eeKey);
  const wsUrl = buildRelayClientWsUrl(relay.relayUrl, relay.nodeId, keys.clientAuthProof);
  const baseWs = baseCreateWs(wsUrl);

  const messageListeners = new Set<(event: { readonly data?: unknown }) => void>();
  const closeListeners = new Set<(event: { readonly data?: unknown }) => void>();
  const errorListeners = new Set<(event: { readonly data?: unknown }) => void>();
  const openListeners = new Set<(event: { readonly data?: unknown }) => void>();
  const pendingOutbound: Array<string> = [];
  let closed = false;
  let opened = baseWs.readyState !== 0;
  // Web has no synchronous native AES-GCM backend, so serialize async v2 frames to keep wire order.
  const useAsyncV2 = !supportsSyncAesGcm() && supportsAsyncAesGcm();
  let outboundChain: Promise<void> = Promise.resolve();
  let inboundChain: Promise<void> = Promise.resolve();
  let inboundPending = 0;

  const notifyError = (event: { readonly data?: unknown } = {}) => {
    for (const listener of errorListeners) {
      listener(event);
    }
  };

  const flushPending = () => {
    if (closed || typeof baseWs.send !== "function") return;
    while (pendingOutbound.length > 0) {
      const next = pendingOutbound.shift()!;
      baseWs.send(next);
    }
  };

  const sendWire = (wire: string): void => {
    if (closed || typeof baseWs.send !== "function") return;
    if (baseWs.readyState === 0) {
      pendingOutbound.push(wire);
    } else {
      baseWs.send(wire);
    }
  };

  const sendEncrypted = (data: string | Uint8Array): void => {
    if (closed || typeof baseWs.send !== "function") return;
    const plainBytes =
      typeof data === "string" ? utf8Encode(data) : useAsyncV2 ? new Uint8Array(data) : data;
    if (!useAsyncV2) {
      const encrypted = supportsSyncAesGcm()
        ? encryptRelayFrameForVersion(
            keys.encKey,
            plainBytes,
            "ws-c2n",
            RELAY_FRAME_VERSION_V2,
            undefined,
            options?.randomBytes,
          )
        : encryptRelayFrame(keys.encKey, plainBytes, "ws-c2n", undefined, options?.randomBytes);
      sendWire(bytesToBase64Url(encrypted));
      return;
    }
    outboundChain = outboundChain
      .then(async () => {
        if (closed || typeof baseWs.send !== "function") return;
        const encrypted = await encryptRelayFrameAsync(
          keys.encKey,
          plainBytes,
          "ws-c2n",
          undefined,
          options?.randomBytes,
        );
        if (closed) return;
        sendWire(bytesToBase64Url(encrypted));
      })
      .catch(() => {
        if (!closed) notifyError();
      })
      .catch(() => {
        // Listener failures must not poison later outbound sends.
      });
  };

  const decodeFrameBytes = (frameBytes: Uint8Array): string => {
    const plaintext = decryptRelayFrame(keys.encKey, frameBytes, "ws-n2c");
    return utf8Decode(plaintext);
  };

  const dispatchMessage = (decoded: string): void => {
    for (const listener of messageListeners) {
      listener({ data: decoded });
    }
  };

  const dispatchSyncFrame = (frameBytes: Uint8Array): void => {
    let decoded: string;
    try {
      decoded = decodeFrameBytes(frameBytes);
    } catch {
      notifyError();
      return;
    }
    dispatchMessage(decoded);
  };

  const enqueueInbound = (task: () => void | Promise<void>): void => {
    inboundPending += 1;
    inboundChain = inboundChain
      .then(task)
      .catch(() => {
        if (!closed) notifyError();
      })
      .finally(() => {
        inboundPending -= 1;
      })
      .catch(() => {
        // Listener failures must not poison later inbound frame delivery.
      });
  };

  const notifyOpened = (event: { readonly data?: unknown }) => {
    opened = true;
    flushPending();
    for (const listener of openListeners) {
      listener(event);
    }
  };
  if (baseWs.readyState === 0) {
    const addAnyListener = baseWs.addEventListener as (
      this: RelayWebSocketLike,
      type: string,
      listener: (event: { readonly data?: unknown }) => void,
    ) => void;
    addAnyListener.call(baseWs, "open", (event) => {
      notifyOpened(event);
    });
  }
  if (typeof baseWs.send === "function") {
    if (options?.ticket) {
      sendEncrypted(JSON.stringify({ type: "auth", ticket: options.ticket }));
    }
  }

  baseWs.addEventListener("message", (event) => {
    if (closed) return;
    let frameBytes: Uint8Array;
    try {
      if (event.data instanceof Uint8Array) {
        frameBytes = event.data;
      } else if (event.data instanceof ArrayBuffer) {
        frameBytes = new Uint8Array(event.data);
      } else if (typeof event.data === "string") {
        frameBytes = base64UrlToBytes(event.data);
      } else {
        throw new Error("Unsupported relay WebSocket message payload");
      }
    } catch {
      notifyError();
      return;
    }
    const needsAsyncDecrypt = frameBytes[0] === RELAY_FRAME_VERSION_V2 && !supportsSyncAesGcm();
    if (!needsAsyncDecrypt && inboundPending === 0) {
      dispatchSyncFrame(frameBytes);
      return;
    }
    enqueueInbound(async () => {
      if (closed) return;
      if (!needsAsyncDecrypt) {
        dispatchSyncFrame(frameBytes);
        return;
      }
      let decoded: string;
      try {
        const plaintext = await decryptRelayFrameAsync(keys.encKey, frameBytes, "ws-n2c");
        decoded = utf8Decode(plaintext);
      } catch {
        if (!closed) notifyError();
        return;
      }
      if (closed) return;
      dispatchMessage(decoded);
    });
  });

  baseWs.addEventListener("close", (event) => {
    closed = true;
    pendingOutbound.length = 0;
    for (const listener of closeListeners) {
      listener(event);
    }
  });

  baseWs.addEventListener("error", (event) => {
    for (const listener of errorListeners) {
      listener(event);
    }
  });

  return {
    addEventListener(type, listener) {
      if (type === "message") {
        messageListeners.add(listener);
      } else if (type === "close") {
        closeListeners.add(listener);
      } else if (type === "open") {
        if (opened && !closed) {
          listener({});
        }
        openListeners.add(listener);
      } else {
        errorListeners.add(listener);
      }
    },
    send: sendEncrypted,
    close() {
      closed = true;
      pendingOutbound.length = 0;
      baseWs.close();
    },
    get readyState(): number | undefined {
      return baseWs.readyState;
    },
  };
}

// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off anyUnknownInErrorContext:off preferSchemaOverJson:off runEffectInsideEffect:off -- Outbound E2EE relay connector dispatches in-process HTTP and WebSocket frames over Bun WebSocket using HttpRouter.asHttpEffect().
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import {
  type EnvironmentCapabilities,
  type PlaybackQueueState,
  type UserIdentity,
  WsClientMessage,
  WsServerMessage,
} from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as HttpConditional from "../http/HttpConditional.ts";
import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64Url,
  decryptRelayFrame,
  deriveRelayKeys,
  encryptRelayFrameForVersion,
  generateRelayKey,
  registerNativeAesGcmBackend,
  RELAY_FRAME_VERSION,
  RELAY_FRAME_VERSION_V2,
  type RelayDerivedKeys,
  type RelayFrameVersion,
  utf8Decode,
  utf8Encode,
} from "../../../../packages/client-runtime/src/relayCrypto.ts";
import {
  buildRelayNodeWsUrl,
  RELAY_HEADER_CLIENT_AUTH,
  RELAY_HEADER_NODE_AUTH,
  type RelayHttpRequestEnvelope,
} from "../../../../packages/client-runtime/src/relayTransport.ts";
import * as AuthService from "../auth/AuthService.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as Routes from "../http/Routes.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import { chmodBestEffort, ensurePrivateDir } from "../util/FsPermissions.ts";
import {
  BIN_OP_HTTP_FRAME,
  BIN_OP_HTTP_REQ,
  decodeRelayBinaryFrame,
  encodeRelayBinaryFrame,
  RELAY_FEATURE_HTTP_ACK,
  RELAY_FEATURE_HTTP_ACK_SEQ,
  RELAY_FEATURE_LARGE_FRAMES,
} from "./RelayFraming.ts";

registerNativeAesGcmBackend({
  encrypt(key, nonce, plaintext, aad) {
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad);
    const enc = cipher.update(plaintext);
    const fin = cipher.final();
    const tag = cipher.getAuthTag();
    const out = new Uint8Array(enc.byteLength + fin.byteLength + tag.byteLength);
    out.set(enc, 0);
    out.set(fin, enc.byteLength);
    out.set(tag, enc.byteLength + fin.byteLength);
    return out;
  },
  decrypt(key, nonce, ciphertextWithTag, aad) {
    const ctLen = ciphertextWithTag.byteLength - 16;
    const ct = ciphertextWithTag.subarray(0, ctLen);
    const tag = ciphertextWithTag.subarray(ctLen);
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const dec = decipher.update(ct);
    const fin = decipher.final();
    const out = new Uint8Array(dec.byteLength + fin.byteLength);
    out.set(dec, 0);
    out.set(fin, dec.byteLength);
    return out;
  },
});

// Legacy nodes/relays use 128 KB frames and a 16-frame flow window. Only use
// the larger framing and tighter window when the relay advertises both features.
const LEGACY_RESPONSE_CHUNK_BYTES = 128 * 1024;
const LEGACY_HTTP_RESPONSE_WINDOW_FRAMES = 16;
const LARGE_RESPONSE_CHUNK_BYTES = 512 * 1024;
const LARGE_HTTP_RESPONSE_WINDOW_FRAMES = 4;
const MAX_WS_BUFFERED_AMOUNT = 8 * 1024 * 1024;
const WS_DRAIN_POLL_INTERVAL_MS = 5;
const WS_DRAIN_TIMEOUT_MS = 30_000;
export const MAX_RELAY_REQUEST_FRAME_BYTES = 24 * 1024 * 1024;
const MAX_RELAY_REQUEST_BASE64_CHARS = Math.ceil(MAX_RELAY_REQUEST_FRAME_BYTES / 3) * 4;
const TUNNEL_GZIP_MIN_BYTES = 512;
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const KEEPALIVE_INTERVAL_MS = 25_000;

const decodeWsClientMessageJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WsClientMessage),
);

const slugifyNodeId = (raw: string): string => {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : "grace-node";
};

export interface RelayNodeIdentity {
  readonly nodeId: string;
  readonly e2eeKey: string;
  readonly createdAtMs: number;
  readonly keys: RelayDerivedKeys;
}

export function loadOrCreateRelayIdentity(
  dataDir: string,
  fallbackNodeId: string,
): RelayNodeIdentity {
  ensurePrivateDir(dataDir);

  const keyPath = NodePath.join(dataDir, "relay-key.json");
  if (NodeFS.existsSync(keyPath)) {
    const rawText = NodeFS.readFileSync(keyPath, "utf8");
    const parsed = JSON.parse(rawText) as unknown;
    if (
      Predicate.isObject(parsed) &&
      typeof parsed.nodeId === "string" &&
      parsed.nodeId.trim().length > 0 &&
      typeof parsed.e2eeKey === "string"
    ) {
      const nodeId = parsed.nodeId.trim();
      const e2eeKey = parsed.e2eeKey.trim();
      const keys = deriveRelayKeys(e2eeKey);
      const createdAtMs =
        typeof parsed.createdAtMs === "number" && Number.isFinite(parsed.createdAtMs)
          ? parsed.createdAtMs
          : Date.now();
      chmodBestEffort(keyPath, 0o600);
      return { nodeId, e2eeKey, createdAtMs, keys };
    }
    throw new Error(`Invalid relay identity file at ${keyPath}`);
  }

  const nodeId = `${slugifyNodeId(fallbackNodeId)}-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const e2eeKey = generateRelayKey(() => NodeCrypto.randomBytes(32));
  const createdAtMs = Date.now();
  const keys = deriveRelayKeys(e2eeKey);
  NodeFS.writeFileSync(keyPath, `${JSON.stringify({ nodeId, e2eeKey, createdAtMs }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodBestEffort(keyPath, 0o600);
  return { nodeId, e2eeKey, createdAtMs, keys };
}

interface RelayNodeClientOptions {
  readonly relayUrl: string;
  readonly identity: RelayNodeIdentity;
  readonly handler: (request: Request) => Promise<Response>;
  readonly authenticateWsTicket: (ticket: string) => Promise<UserIdentity | null>;
  readonly loadHelloState: (user: UserIdentity) => Promise<{
    readonly syncCursor: number;
    readonly queue: PlaybackQueueState;
    readonly environmentId: string;
  }>;
  readonly subscribeUserSync: (
    user: UserIdentity,
    onMessage: (message: string) => void,
    onOverflow: () => void,
  ) => () => void;
  readonly handleWsClientMessage: (
    user: UserIdentity,
    rawText: string,
    reply: (message: WsServerMessage) => void,
  ) => Promise<void>;
  readonly capabilities: EnvironmentCapabilities;
  readonly onConnected?: () => void;
  readonly onDisconnected?: (reason: string) => void;
  readonly onError?: (error: unknown) => void;
  readonly randomBytes?: (len: number) => Uint8Array;
}

interface RelayNodeHandle {
  readonly nodeId: string;
  readonly keyFingerprint: string;
  readonly isConnected: () => boolean;
  readonly close: () => void;
}

interface RelayedWsSession {
  readonly streamId: string;
  user: UserIdentity | null;
  closed: boolean;
  frameVersion: RelayFrameVersion;
  unsubscribe: (() => void) | undefined;
  chain: Promise<void>;
}

interface HttpFlowState {
  sent: number;
  acked: number;
  readonly windowFrames: number;
  readonly ackSeq: boolean;
  waiters: Array<() => void>;
}

export interface HttpFlowCreditState {
  readonly sent: number;
  acked: number;
  readonly ackSeq?: boolean;
}

export const creditHttpAck = (flow: HttpFlowCreditState, frames: number): boolean => {
  if (!Number.isFinite(frames)) return false;
  const credit = Math.floor(frames);
  if (credit <= 0) return false;
  const outstanding = flow.sent - flow.acked;
  if (outstanding <= 0) return false;
  flow.acked += Math.min(outstanding, credit);
  return true;
};

export const creditHttpAckSeq = (flow: HttpFlowCreditState, seq: number): boolean => {
  if (!Number.isInteger(seq)) return false;
  if (seq <= flow.acked || seq > flow.sent) return false;
  flow.acked = seq;
  return true;
};

export const applyHttpAck = (
  flow: HttpFlowCreditState,
  ack: { readonly frames?: unknown; readonly seq?: unknown },
): boolean => {
  if (flow.ackSeq === true) {
    return typeof ack.seq === "number" && creditHttpAckSeq(flow, ack.seq);
  }
  return typeof ack.frames === "number" && creditHttpAck(flow, ack.frames);
};

const waitForFlowWindow = (flow: HttpFlowState, signal: AbortSignal): Promise<boolean> => {
  if (signal.aborted) return Promise.resolve(false);
  if (flow.sent - flow.acked < flow.windowFrames) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(false);
    };
    const wake = () => {
      if (settled) return;
      if (signal.aborted) {
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(false);
        return;
      }
      if (flow.sent - flow.acked < flow.windowFrames) {
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(true);
        return;
      }
      flow.waiters.push(wake);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    flow.waiters.push(wake);
  });
};

const SKIPPED_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "accept-encoding",
]);

const SKIPPED_RESPONSE_HEADERS = new Set(["connection", "transfer-encoding"]);

function parseRequestEnvelope(plainBytes: Uint8Array): RelayHttpRequestEnvelope {
  const parsed = JSON.parse(utf8Decode(plainBytes)) as unknown;
  if (
    !Predicate.isObject(parsed) ||
    typeof parsed.method !== "string" ||
    typeof parsed.path !== "string" ||
    !parsed.path.startsWith("/")
  ) {
    throw new Error("Invalid relay HTTP request envelope");
  }
  const headers: Record<string, string> = {};
  if (Predicate.isObject(parsed.headers)) {
    for (const [key, val] of Object.entries(parsed.headers)) {
      if (typeof val === "string" && !SKIPPED_REQUEST_HEADERS.has(key.toLowerCase())) {
        headers[key] = val;
      }
    }
  }
  return {
    method: parsed.method.toUpperCase(),
    path: parsed.path,
    headers,
    ...(typeof parsed.bodyBase64 === "string" ? { bodyBase64: parsed.bodyBase64 } : {}),
    ...(parsed.acceptTunnelEncoding === "gzip" ? { acceptTunnelEncoding: "gzip" as const } : {}),
  };
}

export interface RelayWsBufferLike {
  readonly bufferedAmount: number;
}

export const waitForWsDrain = (
  ws: RelayWsBufferLike,
  isSendable: () => boolean,
  signal: AbortSignal,
  maxBufferedAmount: number = MAX_WS_BUFFERED_AMOUNT,
  timeoutMs: number = WS_DRAIN_TIMEOUT_MS,
  pollIntervalMs: number = WS_DRAIN_POLL_INTERVAL_MS,
): Promise<boolean> => {
  if (signal.aborted || !isSendable()) return Promise.resolve(false);
  if (ws.bufferedAmount <= maxBufferedAmount) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      signal.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (signal.aborted || !isSendable()) {
        finish(false);
        return;
      }
      if (ws.bufferedAmount <= maxBufferedAmount) {
        finish(true);
        return;
      }
      if (Date.now() >= deadline) {
        finish(false);
        return;
      }
      pollTimer = setTimeout(check, pollIntervalMs);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    pollTimer = setTimeout(check, pollIntervalMs);
  });
};

export const gzipRelayBody = (bytes: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new Error("gzip aborted"));
      return;
    }
    const gzip = NodeZlib.createGzip({ level: 6 });
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      gzip.destroy();
      reject(err);
    };
    const onAbort = () => {
      fail(new Error("gzip aborted"));
    };
    gzip.on("data", (chunk: Uint8Array) => {
      chunks.push(chunk);
      total += chunk.byteLength;
    });
    gzip.on("error", fail);
    gzip.on("close", () => {
      if (!settled) fail(new Error("gzip closed before end"));
    });
    gzip.on("end", () => {
      if (settled) return;
      settled = true;
      cleanup();
      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      }
      resolve(out);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      gzip.end(bytes);
    } catch (err) {
      fail(err);
    }
  });

function startRelayNodeClient(options: RelayNodeClientOptions): RelayNodeHandle {
  const { identity } = options;
  const { encKey, nodeAuthProof, clientAuthProof, keyFingerprint } = identity.keys;
  const rand = options.randomBytes ?? ((len: number) => NodeCrypto.randomBytes(len));

  let stopped = false;
  let connected = false;
  let flowControlSupported = false;
  let ackSeqSupported = false;
  let largeFramesSupported = false;
  let retryAttempt = 0;
  let currentWs: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;

  const inflightAbort = new Map<string, AbortController>();
  const inflightFlow = new Map<string, HttpFlowState>();
  const wsSessions = new Map<string, RelayedWsSession>();

  const clearTimers = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    if (keepaliveTimer !== undefined) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = undefined;
    }
  };

  const cleanupActiveStreams = () => {
    for (const controller of inflightAbort.values()) {
      controller.abort();
    }
    for (const flow of inflightFlow.values()) {
      flow.waiters = [];
    }
    inflightAbort.clear();
    inflightFlow.clear();
    for (const session of wsSessions.values()) {
      session.closed = true;
      session.unsubscribe?.();
      session.unsubscribe = undefined;
    }
    wsSessions.clear();
  };

  const isWsSendable = (ws: WebSocket): boolean =>
    !stopped && ws === currentWs && ws.readyState === WebSocket.OPEN;

  const sendJson = (ws: WebSocket, payload: unknown): boolean => {
    if (!isWsSendable(ws)) {
      return false;
    }
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  };

  const sendBinary = async (
    ws: WebSocket,
    payload: Uint8Array,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (!isWsSendable(ws)) {
      return false;
    }
    if (!(await waitForWsDrain(ws, () => isWsSendable(ws), signal))) {
      return false;
    }
    if (!isWsSendable(ws)) {
      return false;
    }
    try {
      ws.send(payload);
      return true;
    } catch {
      return false;
    }
  };

  const sendEncryptedWsJson = (
    ws: WebSocket,
    streamId: string,
    encoded: string,
    version: RelayFrameVersion = 1,
  ): boolean => {
    if (ws.bufferedAmount > MAX_WS_BUFFERED_AMOUNT) {
      return false;
    }
    try {
      const encrypted = encryptRelayFrameForVersion(
        encKey,
        utf8Encode(encoded),
        "ws-n2c",
        version,
        undefined,
        rand,
      );
      return sendJson(ws, {
        type: "ws_n2c",
        streamId,
        frame: bytesToBase64Url(encrypted),
      });
    } catch (err) {
      options.onError?.(err);
      return false;
    }
  };

  const sendEncryptedWsMessage = (
    ws: WebSocket,
    streamId: string,
    message: WsServerMessage,
    version: RelayFrameVersion,
  ): void => {
    sendEncryptedWsJson(ws, streamId, JSON.stringify(message), version);
  };

  const handleHttpReq = async (
    ws: WebSocket,
    reqId: string,
    frameBytes: Uint8Array,
  ): Promise<void> => {
    if (inflightAbort.has(reqId)) {
      sendJson(ws, { type: "http_err", reqId, message: "duplicate_request" });
      return;
    }
    const responseVersion: RelayFrameVersion =
      frameBytes[0] === RELAY_FRAME_VERSION_V2 ? RELAY_FRAME_VERSION_V2 : RELAY_FRAME_VERSION;
    let envelope: RelayHttpRequestEnvelope;
    try {
      const plainBytes = decryptRelayFrame(encKey, frameBytes, "req");
      envelope = parseRequestEnvelope(plainBytes);
    } catch {
      sendJson(ws, { type: "http_err", reqId, message: "decryption_failed" });
      return;
    }

    const controller = new AbortController();
    inflightAbort.set(reqId, controller);
    const useLargeFrames = flowControlSupported && largeFramesSupported;
    const responseChunkBytes = useLargeFrames
      ? LARGE_RESPONSE_CHUNK_BYTES
      : LEGACY_RESPONSE_CHUNK_BYTES;
    const responseWindowFrames = useLargeFrames
      ? LARGE_HTTP_RESPONSE_WINDOW_FRAMES
      : LEGACY_HTTP_RESPONSE_WINDOW_FRAMES;
    const flow: HttpFlowState = {
      sent: 0,
      acked: 0,
      windowFrames: responseWindowFrames,
      ackSeq: flowControlSupported && ackSeqSupported,
      waiters: [],
    };
    inflightFlow.set(reqId, flow);

    try {
      const hasBody =
        envelope.bodyBase64 !== undefined &&
        envelope.method !== "GET" &&
        envelope.method !== "HEAD";
      const bodyBytes = hasBody ? base64ToBytes(envelope.bodyBase64!) : undefined;
      const localRequest = new Request(`http://grace-node.local${envelope.path}`, {
        method: envelope.method,
        headers: envelope.headers,
        ...(bodyBytes !== undefined ? { body: bodyBytes } : {}),
        signal: controller.signal,
      });

      const localResponse = await options.handler(localRequest);
      if (controller.signal.aborted || ws !== currentWs) return;

      const resHeaders: Record<string, string> = {};
      localResponse.headers.forEach((value, key) => {
        if (!SKIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
          resHeaders[key] = value;
        }
      });

      const contentType = localResponse.headers.get("content-type") ?? undefined;
      const alreadyEncoded = localResponse.headers.has("content-encoding");
      const canCompress =
        envelope.method !== "HEAD" &&
        envelope.acceptTunnelEncoding === "gzip" &&
        !alreadyEncoded &&
        contentType !== undefined &&
        HttpConditional.isCompressibleContentType(contentType);

      let bufferedBody: Uint8Array | undefined;
      let tunnelEncoding: "gzip" | undefined;
      if (canCompress) {
        const rawBody = new Uint8Array(await localResponse.arrayBuffer());
        if (controller.signal.aborted || ws !== currentWs) return;
        if (rawBody.byteLength >= TUNNEL_GZIP_MIN_BYTES) {
          const compressed = await gzipRelayBody(rawBody, controller.signal);
          if (controller.signal.aborted || ws !== currentWs) return;
          if (compressed.byteLength < rawBody.byteLength) {
            bufferedBody = compressed;
            tunnelEncoding = "gzip";
          } else {
            bufferedBody = rawBody;
          }
        } else {
          bufferedBody = rawBody;
        }
      }

      const headBytes = utf8Encode(
        JSON.stringify({
          status: localResponse.status,
          headers: resHeaders,
          ...(tunnelEncoding !== undefined ? { tunnelEncoding } : {}),
        }),
      );
      const headFrame = encryptRelayFrameForVersion(
        encKey,
        headBytes,
        "res-head",
        responseVersion,
        undefined,
        rand,
      );
      if (
        !(await sendBinary(
          ws,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, headFrame),
          controller.signal,
        ))
      ) {
        controller.abort();
        return;
      }

      let seq = 0;
      const emitChunk = async (chunk: Uint8Array): Promise<boolean> => {
        for (let offset = 0; offset < chunk.byteLength; offset += responseChunkBytes) {
          if (controller.signal.aborted || ws !== currentWs) {
            controller.abort();
            return false;
          }
          if (flowControlSupported && flow.sent - flow.acked >= responseWindowFrames) {
            const ready = await waitForFlowWindow(flow, controller.signal);
            if (!ready || controller.signal.aborted || ws !== currentWs) {
              controller.abort();
              return false;
            }
          }
          const slice = chunk.subarray(
            offset,
            Math.min(offset + responseChunkBytes, chunk.byteLength),
          );
          const encrypted = encryptRelayFrameForVersion(
            encKey,
            slice,
            `res-chunk:${seq}`,
            responseVersion,
            undefined,
            rand,
          );
          seq += 1;
          flow.sent += 1;
          if (
            !(await sendBinary(
              ws,
              encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, encrypted),
              controller.signal,
            ))
          ) {
            controller.abort();
            return false;
          }
        }
        return true;
      };

      if (envelope.method !== "HEAD") {
        if (bufferedBody !== undefined) {
          if (bufferedBody.byteLength > 0 && !(await emitChunk(bufferedBody))) {
            return;
          }
        } else if (localResponse.body !== null) {
          const reader = localResponse.body.getReader();
          let abortListener: (() => void) | undefined;
          const aborted = new Promise<{ readonly done: true; readonly value: undefined }>(
            (resolve) => {
              if (controller.signal.aborted) {
                resolve({ done: true, value: undefined });
                return;
              }
              abortListener = () => resolve({ done: true, value: undefined });
              controller.signal.addEventListener("abort", abortListener, { once: true });
            },
          );
          try {
            while (!controller.signal.aborted) {
              const next = await Promise.race([reader.read(), aborted]);
              if (controller.signal.aborted) break;
              if (next.done) break;
              if (next.value.byteLength > 0 && !(await emitChunk(next.value))) {
                await reader.cancel().catch(() => {});
                return;
              }
            }
            if (controller.signal.aborted) {
              await reader.cancel().catch(() => {});
              return;
            }
          } finally {
            if (abortListener !== undefined) {
              controller.signal.removeEventListener("abort", abortListener);
            }
            reader.releaseLock();
          }
        } else {
          const fallbackBytes = new Uint8Array(await localResponse.arrayBuffer());
          if (fallbackBytes.byteLength > 0 && !(await emitChunk(fallbackBytes))) {
            return;
          }
        }
      }

      if (controller.signal.aborted || ws !== currentWs) return;
      const eofFrame = encryptRelayFrameForVersion(
        encKey,
        new Uint8Array(0),
        `res-chunk:${seq}`,
        responseVersion,
        undefined,
        rand,
      );
      if (
        !(await sendBinary(
          ws,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, eofFrame),
          controller.signal,
        ))
      ) {
        return;
      }
      sendJson(ws, { type: "http_end", reqId });
    } catch (err) {
      if (!controller.signal.aborted && ws === currentWs) {
        options.onError?.(err);
        sendJson(ws, { type: "http_err", reqId, message: "local_dispatch_failed" });
      }
    } finally {
      if (inflightAbort.get(reqId) === controller) {
        inflightAbort.delete(reqId);
      }
      if (inflightFlow.get(reqId) === flow) {
        inflightFlow.delete(reqId);
      }
      flow.waiters = [];
    }
  };

  const createWsSession = (streamId: string): RelayedWsSession => ({
    streamId,
    user: null,
    closed: false,
    frameVersion: RELAY_FRAME_VERSION,
    unsubscribe: undefined,
    chain: Promise.resolve(),
  });

  const removeWsSession = (streamId: string): void => {
    const session = wsSessions.get(streamId);
    if (session !== undefined) {
      session.closed = true;
      session.unsubscribe?.();
      session.unsubscribe = undefined;
      wsSessions.delete(streamId);
    }
  };

  const closeRelayedSession = (ws: WebSocket, streamId: string) => {
    removeWsSession(streamId);
    sendJson(ws, { type: "ws_close", streamId });
  };

  const handleWsClientFrame = (ws: WebSocket, streamId: string, encodedFrame: string): void => {
    let session = wsSessions.get(streamId);
    if (session === undefined) {
      session = createWsSession(streamId);
      wsSessions.set(streamId, session);
    }

    const activeSession = session;
    activeSession.chain = activeSession.chain
      .then(async () => {
        if (activeSession.closed || ws !== currentWs) return;
        let plainText: string;
        let frameVersion: RelayFrameVersion = RELAY_FRAME_VERSION;
        try {
          const frameBytes = base64UrlToBytes(encodedFrame);
          if (frameBytes[0] === RELAY_FRAME_VERSION_V2) {
            frameVersion = RELAY_FRAME_VERSION_V2;
          }
          const plainBytes = decryptRelayFrame(encKey, frameBytes, "ws-c2n");
          plainText = utf8Decode(plainBytes);
        } catch {
          closeRelayedSession(ws, streamId);
          return;
        }
        if (frameVersion === RELAY_FRAME_VERSION_V2) {
          activeSession.frameVersion = RELAY_FRAME_VERSION_V2;
        }

        if (activeSession.user === null) {
          let authPayload: unknown;
          try {
            authPayload = JSON.parse(plainText) as unknown;
          } catch {
            closeRelayedSession(ws, streamId);
            return;
          }
          if (
            !Predicate.isObject(authPayload) ||
            authPayload.type !== "auth" ||
            typeof authPayload.ticket !== "string"
          ) {
            closeRelayedSession(ws, streamId);
            return;
          }

          const user = await options.authenticateWsTicket(authPayload.ticket);
          if (user === null || activeSession.closed || ws !== currentWs) {
            closeRelayedSession(ws, streamId);
            return;
          }
          activeSession.user = user;

          const helloState = await options.loadHelloState(user);
          if (activeSession.closed || ws !== currentWs) return;

          sendEncryptedWsMessage(
            ws,
            streamId,
            WsServerMessage.cases.Hello.make({
              user,
              syncCursor: helloState.syncCursor,
              queue: helloState.queue,
              environmentId: helloState.environmentId,
              capabilities: options.capabilities,
            }),
            activeSession.frameVersion,
          );

          activeSession.unsubscribe = options.subscribeUserSync(
            user,
            (encoded) => {
              if (!activeSession.closed && ws === currentWs) {
                if (!sendEncryptedWsJson(ws, streamId, encoded, activeSession.frameVersion)) {
                  closeRelayedSession(ws, streamId);
                }
              }
            },
            () => {
              if (!activeSession.closed && ws === currentWs) {
                closeRelayedSession(ws, streamId);
              }
            },
          );
          return;
        }

        await options.handleWsClientMessage(activeSession.user, plainText, (reply) => {
          if (!activeSession.closed && ws === currentWs) {
            sendEncryptedWsMessage(ws, streamId, reply, activeSession.frameVersion);
          }
        });
      })
      .catch((err) => {
        options.onError?.(err);
        if (!activeSession.closed && ws === currentWs) {
          closeRelayedSession(ws, streamId);
        }
      });
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer !== undefined) return;
    const delayMs = Math.min(
      MAX_RECONNECT_DELAY_MS,
      INITIAL_RECONNECT_DELAY_MS * 2 ** Math.min(retryAttempt, 5),
    );
    retryAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delayMs);
  };

  const connect = () => {
    if (stopped) return;
    const wsUrl = new URL(buildRelayNodeWsUrl(options.relayUrl, identity.nodeId));
    wsUrl.searchParams.set("nodeAuth", nodeAuthProof);
    wsUrl.searchParams.set("clientAuth", clientAuthProof);

    const ws = new WebSocket(wsUrl.toString(), {
      headers: {
        [RELAY_HEADER_NODE_AUTH]: nodeAuthProof,
        [RELAY_HEADER_CLIENT_AUTH]: clientAuthProof,
      },
    });
    ws.binaryType = "arraybuffer";
    currentWs = ws;

    ws.addEventListener("open", () => {
      if (stopped || ws !== currentWs) {
        ws.close();
        return;
      }
      connected = true;
      flowControlSupported = false;
      ackSeqSupported = false;
      largeFramesSupported = false;
      retryAttempt = 0;
      if (keepaliveTimer !== undefined) {
        clearInterval(keepaliveTimer);
      }
      keepaliveTimer = setInterval(() => {
        sendJson(ws, { type: "ping" });
      }, KEEPALIVE_INTERVAL_MS);
      options.onConnected?.();
    });

    ws.addEventListener("message", (event) => {
      if (stopped || ws !== currentWs) return;
      if (event.data instanceof Uint8Array || event.data instanceof ArrayBuffer) {
        const bytes = event.data instanceof Uint8Array ? event.data : new Uint8Array(event.data);
        const frame = decodeRelayBinaryFrame(bytes, BIN_OP_HTTP_REQ);
        if (frame !== undefined) {
          if (frame.payload.byteLength > MAX_RELAY_REQUEST_FRAME_BYTES) {
            sendJson(ws, {
              type: "http_err",
              reqId: frame.reqId,
              message: "oversized_request_frame",
            });
            return;
          }
          void handleHttpReq(ws, frame.reqId, frame.payload);
          return;
        }
      }
      const text =
        typeof event.data === "string"
          ? event.data
          : event.data instanceof Uint8Array
            ? utf8Decode(event.data)
            : event.data instanceof ArrayBuffer
              ? utf8Decode(new Uint8Array(event.data))
              : "";
      if (text.length === 0) return;
      let msg: unknown;
      try {
        msg = JSON.parse(text) as unknown;
      } catch {
        return;
      }
      if (!Predicate.isObject(msg) || typeof msg.type !== "string") return;

      switch (msg.type) {
        case "pong":
          return;
        case "relay_capabilities": {
          const features = Array.isArray(msg.features) ? msg.features : [];
          flowControlSupported = features.includes(RELAY_FEATURE_HTTP_ACK);
          ackSeqSupported = flowControlSupported && features.includes(RELAY_FEATURE_HTTP_ACK_SEQ);
          largeFramesSupported =
            flowControlSupported && features.includes(RELAY_FEATURE_LARGE_FRAMES);
          return;
        }
        case "http_ack": {
          if (typeof msg.reqId !== "string") {
            return;
          }
          const flow = inflightFlow.get(msg.reqId);
          if (flow === undefined) return;
          if (!applyHttpAck(flow, { frames: msg.frames, seq: msg.seq })) return;
          const waiters = flow.waiters;
          flow.waiters = [];
          for (const wake of waiters) {
            wake();
          }
          return;
        }
        case "http_req": {
          if (typeof msg.reqId !== "string" || typeof msg.payloadBase64 !== "string") return;
          if (msg.payloadBase64.length > MAX_RELAY_REQUEST_BASE64_CHARS) {
            sendJson(ws, {
              type: "http_err",
              reqId: msg.reqId,
              message: "oversized_request_frame",
            });
            return;
          }
          try {
            const payload = base64ToBytes(msg.payloadBase64);
            if (payload.byteLength > MAX_RELAY_REQUEST_FRAME_BYTES) {
              sendJson(ws, {
                type: "http_err",
                reqId: msg.reqId,
                message: "oversized_request_frame",
              });
              return;
            }
            void handleHttpReq(ws, msg.reqId, payload);
          } catch {
            sendJson(ws, { type: "http_err", reqId: msg.reqId, message: "decryption_failed" });
          }
          return;
        }
        case "http_cancel": {
          if (typeof msg.reqId !== "string") return;
          inflightAbort.get(msg.reqId)?.abort();
          return;
        }
        case "ws_open": {
          if (typeof msg.streamId !== "string") return;
          wsSessions.set(msg.streamId, createWsSession(msg.streamId));
          return;
        }
        case "ws_c2n": {
          if (typeof msg.streamId !== "string" || typeof msg.frame !== "string") return;
          handleWsClientFrame(ws, msg.streamId, msg.frame);
          return;
        }
        case "ws_close": {
          if (typeof msg.streamId !== "string") return;
          removeWsSession(msg.streamId);
          return;
        }
        default:
          return;
      }
    });

    ws.addEventListener("close", (event) => {
      if (ws !== currentWs) return;
      connected = false;
      flowControlSupported = false;
      ackSeqSupported = false;
      largeFramesSupported = false;
      currentWs = null;
      if (keepaliveTimer !== undefined) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = undefined;
      }
      cleanupActiveStreams();
      const closeReason =
        typeof (event as { readonly reason?: unknown }).reason === "string"
          ? (event as { readonly reason: string }).reason || "closed"
          : "closed";
      options.onDisconnected?.(closeReason);
      scheduleReconnect();
    });

    ws.addEventListener("error", (event) => {
      if (ws !== currentWs) return;
      options.onError?.(event);
    });
  };

  connect();

  return {
    nodeId: identity.nodeId,
    keyFingerprint,
    isConnected: () => connected,
    close: () => {
      stopped = true;
      connected = false;
      clearTimers();
      cleanupActiveStreams();
      const ws = currentWs;
      currentWs = null;
      if (ws !== null) {
        try {
          ws.close();
        } catch {
          // Ignore close errors during shutdown.
        }
      }
    },
  };
}

export const acquireWithHandler = Effect.fn("RelayNodeClient.acquireWithHandler")(
  function* (options: {
    readonly handler: (request: Request) => Promise<Response>;
    readonly onConnected?: () => void;
  }) {
    const config = yield* ServerConfig.ServerConfig;
    const rawRelayUrl = Option.getOrUndefined(config.relayUrl ?? Option.none())?.trim();
    if (rawRelayUrl === undefined || rawRelayUrl.length === 0) {
      return undefined;
    }

    const auth = yield* AuthService.AuthService;
    const store = yield* LibraryStore.LibraryStore;
    const hub = yield* SyncHub.SyncHub;
    const context = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(context);
    const runFork = Effect.runForkWith(context);

    const dataDir =
      Option.getOrUndefined(config.relayDataDir ?? Option.none())?.trim() ||
      NodePath.dirname(config.dbPath);
    const identity = loadOrCreateRelayIdentity(dataDir, config.environmentName ?? "grace-node");
    const capabilities = Routes.buildServerCapabilities(config, store.environmentId, {
      relayUrl: rawRelayUrl,
      nodeId: identity.nodeId,
    });

    return yield* Effect.acquireRelease(
      Effect.sync(() =>
        startRelayNodeClient({
          relayUrl: rawRelayUrl,
          identity,
          handler: options.handler,
          capabilities,
          authenticateWsTicket: (ticket) =>
            runPromise(
              auth.consumeWsTicket(ticket).pipe(
                Effect.map((user): UserIdentity | null => user),
                Effect.catchTags({
                  UnauthorizedError: () => Effect.succeed(null),
                  LibraryStoreError: () => Effect.succeed(null),
                }),
              ),
            ),
          loadHelloState: (user) =>
            runPromise(
              Effect.all([store.getUserSyncCursor(user.id), store.getQueue(user.id)]).pipe(
                Effect.map(([syncCursor, queue]) => ({
                  syncCursor,
                  queue,
                  environmentId: store.environmentId,
                })),
              ),
            ),
          subscribeUserSync: (user, onMessage, onOverflow) => {
            const fiber = runFork(
              hub.streamForUser(user.id).pipe(
                Stream.runForEach((encoded) => Effect.sync(() => onMessage(encoded))),
                Effect.catchTags({
                  SlowConsumerError: () => Effect.sync(() => onOverflow()),
                }),
              ),
            );
            return () => {
              fiber.interruptUnsafe();
            };
          },
          handleWsClientMessage: (user, rawText, reply) =>
            runPromise(
              Effect.gen(function* () {
                const parsed = yield* decodeWsClientMessageJson(rawText);
                if (parsed._tag === "Ping") {
                  const now = yield* Clock.currentTimeMillis;
                  reply(WsServerMessage.cases.Pong.make({ serverTimeMs: now }));
                  return;
                }
                if (parsed._tag === "UpdatePlaybackState") {
                  const res = yield* store.updatePlaybackState(user.id, parsed.input);
                  if (res.applied) {
                    yield* hub.publishQueueState(res.statePatch);
                  } else {
                    reply(WsServerMessage.cases.QueueUpdated.make({ queue: res.queue }));
                  }
                  return;
                }
                const saved = yield* store.saveQueue(user.id, parsed.input);
                yield* hub.publishQueue(saved);
              }),
            ),
          onConnected: () => {
            runFork(
              Effect.log("Connected to Grace E2EE relay").pipe(
                Effect.annotateLogs({
                  relayUrl: rawRelayUrl,
                  nodeId: identity.nodeId,
                  fingerprint: identity.keys.keyFingerprint,
                }),
              ),
            );
            options.onConnected?.();
          },
          onDisconnected: (reason) => {
            runFork(
              Effect.logWarning("Disconnected from Grace E2EE relay; reconnecting").pipe(
                Effect.annotateLogs({
                  relayUrl: rawRelayUrl,
                  nodeId: identity.nodeId,
                  reason,
                }),
              ),
            );
          },
        }),
      ),
      (handle) => Effect.sync(() => handle.close()),
    );
  },
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const rawRelayUrl = Option.getOrUndefined(config.relayUrl ?? Option.none())?.trim();
    if (rawRelayUrl === undefined || rawRelayUrl.length === 0) {
      return;
    }

    const router = yield* HttpRouter.HttpRouter;
    const context = yield* Effect.context<never>();
    const handler = HttpEffect.toWebHandlerWith<
      never,
      HttpServerRequest.HttpServerRequest | Scope.Scope
    >(context)(router.asHttpEffect());

    yield* acquireWithHandler({ handler });
  }),
);

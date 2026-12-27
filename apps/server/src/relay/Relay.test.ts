// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off globalTimers:off -- Relay tests inspect relay-key.json POSIX permissions, execute client-runtime fetch adapters against the ephemeral local relay server, and verify drain polling timers are cleared on abort.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import {
  decodeEnvironmentCapabilities,
  decodeTrackSearchResponse,
  decodeUserIdentity,
  decodeWsServerMessage,
  decodeWsTicketResponse,
} from "@grace/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import {
  type GraceFetchFn,
  type GraceHttpRequestInit,
} from "../../../../packages/client-runtime/src/host.ts";
import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64Url,
  decryptRelayFrame,
  encodeLengthPrefixedFrame,
  encryptRelayFrame,
  encryptRelayFrameForVersion,
  generateRelayKey,
  RELAY_FRAME_VERSION,
  RELAY_FRAME_VERSION_V2,
  utf8Decode,
  utf8Encode,
} from "../../../../packages/client-runtime/src/relayCrypto.ts";
import {
  createRelayGraceFetch,
  createRelayWebFetch,
  createRelayWebSocket,
  RELAY_HEADER_CLIENT_AUTH,
  type RelayWebSocketLike,
} from "../../../../packages/client-runtime/src/relayTransport.ts";
import * as AuthService from "../auth/AuthService.ts";
import * as Cli from "../cli.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as Main from "../Main.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as FlacParser from "../scanner/FlacParser.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import { FIXTURES_TRACKS_DIR, testHttpLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import {
  BIN_OP_HTTP_FRAME,
  BIN_OP_HTTP_REQ,
  decodeRelayBinaryFrame,
  encodeRelayBinaryFrame,
  RELAY_FEATURE_HTTP_ACK,
  RELAY_FEATURE_HTTP_ACK_SEQ,
  RELAY_FEATURE_LARGE_FRAMES,
} from "./RelayFraming.ts";
import * as RelayNodeClient from "./RelayNodeClient.ts";

function padFlacFixtureOver64Kb(srcPath: string, destPath: string, paddingBytes: number): void {
  const original = NodeFS.readFileSync(srcPath);
  if (!FlacParser.isFlacMagic(original)) {
    throw new Error(`Expected FLAC header in ${srcPath}`);
  }
  let offset = 4;
  let lastBlockHeaderOffset = -1;
  while (offset + 4 <= original.byteLength) {
    const header = FlacParser.readFlacBlockHeader(original, offset);
    if (header === undefined) break;
    lastBlockHeaderOffset = offset;
    offset += 4 + header.blockLength;
    if (header.isLast) break;
  }
  if (lastBlockHeaderOffset < 0) {
    throw new Error("Could not find FLAC metadata blocks");
  }
  const patched = Buffer.alloc(original.byteLength + 4 + paddingBytes);
  original.copy(patched, 0, 0, offset);
  patched[lastBlockHeaderOffset] = patched[lastBlockHeaderOffset]! & 0x7f;
  patched[offset] = 0x81;
  patched[offset + 1] = (paddingBytes >> 16) & 0xff;
  patched[offset + 2] = (paddingBytes >> 8) & 0xff;
  patched[offset + 3] = paddingBytes & 0xff;
  original.copy(patched, offset + 4 + paddingBytes, offset);
  NodeFS.writeFileSync(destPath, patched);
}

const toGraceFetch =
  (spy?: (url: string, init?: GraceHttpRequestInit) => void): GraceFetchFn =>
  async (input, init) => {
    spy?.(input, init);
    const res = await fetch(input, {
      method: init?.method ?? "GET",
      ...(init?.headers !== undefined ? { headers: init.headers } : {}),
      ...(init?.body !== undefined ? { body: init.body } : {}),
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });
    return {
      ok: res.ok,
      status: res.status,
      headers,
      json: () => res.json(),
      text: () => res.text(),
      arrayBuffer: () => res.arrayBuffer(),
    };
  };

const makeRelayTestConfig = (
  overrides: Partial<ServerConfig.ServerConfig["Service"]>,
): ServerConfig.ServerConfig["Service"] => ({
  host: "127.0.0.1",
  port: 0,
  unixSocket: Option.none(),
  dbPath: ":memory:",
  musicDir: FIXTURES_TRACKS_DIR,
  webDistDir: Option.none(),
  version: "0.1.0-test",
  trustProxyAuth: false,
  adminGroups: ["admins"],
  devUser: Option.none(),
  scanOnStart: false,
  scanIntervalSec: 0,
  audioMuseUrl: Option.none(),
  audioMuseApiToken: Option.none(),
  subsonicServiceUser: Option.none(),
  subsonicServicePassword: Option.none(),
  ...overrides,
});

const startTestRelayServer = Effect.gen(function* () {
  const relayLayer = HttpRouter.serve(Main.router, { disableLogger: true }).pipe(
    Layer.provideMerge(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })),
    Layer.provideMerge(
      Sqlite.makeLayer(
        { open: (options) => SqliteClient.make(options) },
        { filename: ":memory:", backgroundMaintenance: false },
      ),
    ),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(
      Layer.succeed(ServerConfig.ServerConfig, makeRelayTestConfig({ relayEnabled: true })),
    ),
    Layer.provideMerge(BunServices.layer),
  );

  const relayCtx = yield* Layer.build(relayLayer);
  const relayHttp = yield* Effect.service(HttpServer.HttpServer).pipe(Effect.provide(relayCtx));
  const relayAddr = relayHttp.address;
  if (relayAddr._tag !== "InetAddressV4" && relayAddr._tag !== "InetAddressV6") {
    return yield* Effect.die(new Error("Expected Inet address for relay"));
  }
  return { relayUrl: `http://127.0.0.1:${relayAddr.port}` };
});

const makeRelayNodeTestContext = (relayUrl: string, dataDir: string) =>
  Layer.mergeAll(
    Layer.succeed(
      ServerConfig.ServerConfig,
      makeRelayTestConfig({
        dbPath: NodePath.join(dataDir, "grace.sqlite"),
        relayEnabled: false,
        relayUrl: Option.some(relayUrl),
        relayDataDir: Option.some(dataDir),
      }),
    ),
    // HTTP-only relay tests never invoke the WebSocket ticket or sync callbacks.
    Layer.succeed(AuthService.AuthService, {
      consumeWsTicket: () => Effect.succeed(null),
    } as unknown as AuthService.AuthService["Service"]),
    Layer.succeed(LibraryStore.LibraryStore, {
      environmentId: "relay-test-env",
      getUserSyncCursor: () => Effect.succeed(0),
      getQueue: () => Effect.die("unused in HTTP relay tests"),
      updatePlaybackState: () => Effect.die("unused in HTTP relay tests"),
      saveQueue: () => Effect.die("unused in HTTP relay tests"),
    } as unknown as LibraryStore.LibraryStore["Service"]),
    Layer.succeed(SyncHub.SyncHub, {} as unknown as SyncHub.SyncHub["Service"]),
  );

const makeDeterministicBytes = (length: number): Uint8Array => {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    out[index] = (index * 131 + (index >>> 8) * 17 + (index >>> 16) * 29) & 0xff;
  }
  return out;
};

const createAbortController = (): AbortController => new AbortController();

const makeTrackedAbortSignal = () => {
  const listeners = new Set<() => void>();
  let aborted = false;
  const signal = {
    get aborted() {
      return aborted;
    },
    addEventListener(type: string, listener: () => void) {
      if (type === "abort") listeners.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === "abort") listeners.delete(listener);
    },
  };
  return {
    signal: signal as unknown as AbortSignal,
    listenerCount: () => listeners.size,
    abort: () => {
      if (aborted) return;
      aborted = true;
      const pending = [...listeners];
      listeners.clear();
      for (const listener of pending) listener();
    },
  };
};

const LEGACY_CHUNK_BYTES = 128 * 1024;
const RELAY_CRYPTO_OVERHEAD_BYTES = 1 + 12 + 16;

// Simulates legacy wire behavior for capability/backpressure tests; it is not a compiled old binary.
const startLegacyRelayServer = (options: {
  readonly features?: ReadonlyArray<string>;
  readonly sendAcks?: boolean;
  readonly onControlMessage?: (raw: string) => void;
}) => {
  const stats = {
    frameCount: 0,
    maxFramePayloadBytes: 0,
    acksSent: 0,
    nodeClosed: 0,
    tunnelRequests: 0,
    controlMessages: [] as Array<string>,
  };
  type LegacyTunnel = {
    readonly controller: ReadableStreamDefaultController<Uint8Array>;
    frameIndex: number;
  };
  const inflight = new Map<string, LegacyTunnel>();
  let nodeSocket: { readonly send: (data: string | Uint8Array) => void } | null = null;
  let reqCounter = 0;

  const closeTunnel = (reqId: string, error?: Error) => {
    const tunnel = inflight.get(reqId);
    if (tunnel === undefined) return;
    inflight.delete(reqId);
    if (error === undefined) {
      tunnel.controller.close();
    } else {
      tunnel.controller.error(error);
    }
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, upgradeServer) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/api/relay/node/")) {
        if (upgradeServer.upgrade(req)) return undefined;
        return new Response("upgrade required", { status: 426 });
      }
      if (url.pathname.startsWith("/api/relay/tunnel/") && req.method === "POST") {
        if (nodeSocket === null) return new Response("offline", { status: 503 });
        stats.tunnelRequests += 1;
        const reqId = `legacy-${reqCounter}`;
        reqCounter += 1;
        const body = new Uint8Array(await req.arrayBuffer());
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            inflight.set(reqId, { controller, frameIndex: 0 });
          },
          cancel() {
            if (inflight.delete(reqId)) {
              nodeSocket?.send(JSON.stringify({ type: "http_cancel", reqId }));
            }
          },
        });
        nodeSocket.send(encodeRelayBinaryFrame(BIN_OP_HTTP_REQ, reqId, body));
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        nodeSocket = ws;
        if (options.features !== undefined) {
          ws.send(JSON.stringify({ type: "relay_capabilities", features: options.features }));
        }
      },
      message(ws, rawMessage) {
        if (typeof rawMessage === "string") {
          stats.controlMessages.push(rawMessage);
          options.onControlMessage?.(rawMessage);
          let msg: unknown;
          try {
            msg = JSON.parse(rawMessage) as unknown;
          } catch {
            return;
          }
          if (typeof msg !== "object" || msg === null) return;
          const record = msg as Record<string, unknown>;
          if (typeof record.reqId !== "string") return;
          if (record.type === "http_end") {
            closeTunnel(record.reqId);
          } else if (record.type === "http_err") {
            closeTunnel(
              record.reqId,
              new Error(typeof record.message === "string" ? record.message : "node_error"),
            );
          }
          return;
        }
        const bytes =
          rawMessage instanceof Uint8Array
            ? rawMessage
            : new Uint8Array(rawMessage as unknown as ArrayBuffer);
        const frame = decodeRelayBinaryFrame(bytes, BIN_OP_HTTP_FRAME);
        if (frame === undefined) return;
        stats.frameCount += 1;
        stats.maxFramePayloadBytes = Math.max(stats.maxFramePayloadBytes, frame.payload.byteLength);
        const tunnel = inflight.get(frame.reqId);
        if (tunnel === undefined) return;
        tunnel.controller.enqueue(encodeLengthPrefixedFrame(frame.payload));
        tunnel.frameIndex += 1;
        if (options.sendAcks === true && tunnel.frameIndex > 1) {
          const dataFrames = tunnel.frameIndex - 1;
          if (dataFrames % 4 === 0) {
            stats.acksSent += 1;
            ws.send(JSON.stringify({ type: "http_ack", reqId: frame.reqId, frames: 4 }));
          }
        }
      },
      close() {
        stats.nodeClosed += 1;
        nodeSocket = null;
      },
    },
  });

  return {
    server,
    url: `http://127.0.0.1:${server.port}`,
    stats,
    sendToNode: (payload: string | Uint8Array) => {
      if (nodeSocket === null) {
        throw new Error("Legacy relay node socket is not connected");
      }
      nodeSocket.send(payload);
    },
  };
};

const LEGACY_NODE_WINDOW_FRAMES = 16;

const startLegacyNodeClient = (options: {
  readonly relayUrl: string;
  readonly identity: RelayNodeClient.RelayNodeIdentity;
  readonly handler: (request: Request) => Promise<Response>;
  readonly onCapabilities?: (features: ReadonlyArray<string>) => void;
  readonly onClosed?: () => void;
}) => {
  const { identity } = options;
  const stats = {
    ackMessages: 0,
    ackedFrames: 0,
    maxChunkSentBytes: 0,
    streamErrors: 0,
    closed: 0,
    capabilities: [] as ReadonlyArray<string>,
  };
  type LegacyNodeState = {
    sent: number;
    acked: number;
    waiters: Array<() => void>;
    readonly abort: AbortController;
  };
  const states = new Map<string, LegacyNodeState>();
  const randomBytes = (len: number): Uint8Array => {
    const out = new Uint8Array(len);
    crypto.getRandomValues(out);
    return out;
  };
  const wsUrl = `${options.relayUrl.replace(/^http/u, "ws")}/api/relay/node/${encodeURIComponent(identity.nodeId)}?nodeAuth=${identity.keys.nodeAuthProof}&clientAuth=${identity.keys.clientAuthProof}`;
  const ws = new WebSocket(wsUrl, {
    headers: {
      [RELAY_HEADER_CLIENT_AUTH]: identity.keys.clientAuthProof,
      "x-grace-relay-node-auth": identity.keys.nodeAuthProof,
    },
  });
  ws.binaryType = "arraybuffer";

  const sendBinaryFrame = (reqId: string, payload: Uint8Array) => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    ws.send(encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, payload));
    return true;
  };

  const waitWindow = (state: LegacyNodeState): Promise<boolean> => {
    if (state.abort.signal.aborted) return Promise.resolve(false);
    if (state.sent - state.acked < LEGACY_NODE_WINDOW_FRAMES) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        state.abort.signal.removeEventListener("abort", onAbort);
        resolve(ok);
      };
      const onAbort = () => finish(false);
      const wake = () => {
        if (state.sent - state.acked < LEGACY_NODE_WINDOW_FRAMES) {
          finish(true);
        } else {
          state.waiters.push(wake);
        }
      };
      state.abort.signal.addEventListener("abort", onAbort, { once: true });
      state.waiters.push(wake);
    });
  };

  const handleRequest = async (reqId: string, frameBytes: Uint8Array) => {
    const state: LegacyNodeState = { sent: 0, acked: 0, waiters: [], abort: new AbortController() };
    states.set(reqId, state);
    try {
      const plain = decryptRelayFrame(identity.keys.encKey, frameBytes, "req");
      const envelope = JSON.parse(utf8Decode(plain)) as {
        readonly method: string;
        readonly path: string;
        readonly headers?: Record<string, string>;
        readonly bodyBase64?: string;
      };
      const body =
        envelope.bodyBase64 !== undefined ? base64ToBytes(envelope.bodyBase64) : undefined;
      const localRequest = new Request(`http://legacy-node.local${envelope.path}`, {
        method: envelope.method,
        ...(envelope.headers !== undefined ? { headers: envelope.headers } : {}),
        ...(body !== undefined ? { body } : {}),
        signal: state.abort.signal,
      });
      const response = await options.handler(localRequest);
      if (state.abort.signal.aborted) return;
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        if (key !== "connection" && key !== "transfer-encoding") headers[key] = value;
      });
      const headFrame = encryptRelayFrame(
        identity.keys.encKey,
        utf8Encode(JSON.stringify({ status: response.status, headers })),
        "res-head",
        undefined,
        randomBytes,
      );
      if (!sendBinaryFrame(reqId, headFrame)) return;
      const bodyBytes = new Uint8Array(await response.arrayBuffer());
      let seq = 0;
      for (let offset = 0; offset < bodyBytes.byteLength; offset += LEGACY_CHUNK_BYTES) {
        if (!(await waitWindow(state)) || state.abort.signal.aborted) return;
        const slice = bodyBytes.subarray(
          offset,
          Math.min(offset + LEGACY_CHUNK_BYTES, bodyBytes.byteLength),
        );
        stats.maxChunkSentBytes = Math.max(stats.maxChunkSentBytes, slice.byteLength);
        const encrypted = encryptRelayFrame(
          identity.keys.encKey,
          slice,
          `res-chunk:${seq}`,
          undefined,
          randomBytes,
        );
        seq += 1;
        state.sent += 1;
        if (!sendBinaryFrame(reqId, encrypted)) return;
      }
      const eofFrame = encryptRelayFrame(
        identity.keys.encKey,
        new Uint8Array(0),
        `res-chunk:${seq}`,
        undefined,
        randomBytes,
      );
      if (!sendBinaryFrame(reqId, eofFrame)) return;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "http_end", reqId }));
      }
    } catch {
      if (!state.abort.signal.aborted && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "http_err", reqId, message: "legacy_node_error" }));
      }
    } finally {
      states.delete(reqId);
    }
  };

  ws.addEventListener("message", (event) => {
    const data: unknown = event.data;
    if (typeof data === "string") {
      let msg: unknown;
      try {
        msg = JSON.parse(data) as unknown;
      } catch {
        return;
      }
      if (typeof msg !== "object" || msg === null) return;
      const record = msg as Record<string, unknown>;
      if (record.type === "relay_capabilities") {
        const features = Array.isArray(record.features)
          ? record.features.filter((item): item is string => typeof item === "string")
          : [];
        stats.capabilities = features;
        options.onCapabilities?.(features);
      } else if (record.type === "http_ack") {
        if (
          typeof record.reqId !== "string" ||
          typeof record.frames !== "number" ||
          !Number.isFinite(record.frames)
        ) {
          return;
        }
        const state = states.get(record.reqId);
        if (state === undefined) return;
        stats.ackMessages += 1;
        const frames = Math.max(0, Math.floor(record.frames));
        stats.ackedFrames += frames;
        state.acked += frames;
        const waiters = state.waiters;
        state.waiters = [];
        for (const wake of waiters) wake();
      } else if (record.type === "http_cancel" && typeof record.reqId === "string") {
        states.get(record.reqId)?.abort.abort();
      } else if (record.type === "ping" && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "pong" }));
      }
      return;
    }
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : data instanceof Uint8Array
          ? data
          : new Uint8Array(0);
    const frame = decodeRelayBinaryFrame(bytes, BIN_OP_HTTP_REQ);
    if (frame !== undefined) {
      void handleRequest(frame.reqId, frame.payload);
    }
  });
  ws.addEventListener("error", () => {
    stats.streamErrors += 1;
  });
  ws.addEventListener("close", () => {
    stats.closed += 1;
    for (const state of states.values()) state.abort.abort();
    states.clear();
    options.onClosed?.();
  });

  return {
    stats,
    close: () => {
      try {
        ws.close();
      } catch {
        // Ignore close errors during cleanup.
      }
    },
  };
};

describe("Grace E2EE Relay and Node", () => {
  it.effect("returns 404 for all /api/relay/* endpoints when relayEnabled is false", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(testHttpLayer)),
      (webHandler) =>
        Effect.gen(function* () {
          const statusRes = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://grace.local/api/relay/status/test-node")),
          );
          expect(statusRes.status).toBe(404);

          const tunnelRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/relay/tunnel/test-node", {
                method: "POST",
                body: new Uint8Array([1, 2, 3]),
              }),
            ),
          );
          expect(tunnelRes.status).toBe(404);

          const nodeRes = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://grace.local/api/relay/node/test-node")),
          );
          expect(nodeRes.status).toBe(404);

          const clientRes = yield* Effect.promise(() =>
            webHandler.handler(
              new Request("http://grace.local/api/relay/client/test-node?auth=abc"),
            ),
          );
          expect(clientRes.status).toBe(404);
        }),
      (webHandler) => Effect.promise(() => webHandler.dispose()),
    ),
  );

  it.effect("persists relay identity with 0700 dir and 0600 key file permissions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-relay-id-" });
      const dataDir = path.join(tempDir, "node-data");

      const first = RelayNodeClient.loadOrCreateRelayIdentity(dataDir, "Daniel's Workstation");
      expect(first.nodeId).toMatch(/^daniel-s-workstation-[0-9a-f]{8}$/u);
      expect(first.keys.nodeAuthProof).toHaveLength(64);
      expect(first.keys.clientAuthProof).toHaveLength(64);
      expect(first.keys.keyFingerprint).toHaveLength(16);

      const dirMode = NodeFS.statSync(dataDir).mode & 0o777;
      const fileMode = NodeFS.statSync(NodePath.join(dataDir, "relay-key.json")).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);

      const second = RelayNodeClient.loadOrCreateRelayIdentity(dataDir, "Other Name");
      expect(second.nodeId).toBe(first.nodeId);
      expect(second.e2eeKey).toBe(first.e2eeKey);
      expect(second.keys.clientAuthProof).toBe(first.keys.clientAuthProof);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("parses grace serve and relay CLI options and formats startup banner", () =>
    Effect.sync(() => {
      const serveDefaults = Cli.parseCliArgs(["serve"]);
      expect(serveDefaults._tag).toBe("Serve");
      if (serveDefaults._tag !== "Serve") throw new Error("Expected Serve");
      expect(serveDefaults.hasExplicitOptions).toBe(false);

      const serveCustom = Cli.parseCliArgs([
        "serve",
        "--music-dir",
        "/tmp/music",
        "--data-dir",
        "/tmp/data",
        "--name",
        "Desk",
        "--lan",
        "--port",
        "3999",
        "--relay",
        "https://grace.c-137.me/",
        "--web-origin",
        "https://grace.c-137.me/",
        "--user",
        "alice",
        "--role",
        "member",
        "--pair",
      ]);
      expect(serveCustom._tag).toBe("Serve");
      if (serveCustom._tag !== "Serve") throw new Error("Expected Serve");
      const merged = Cli.mergeNodeConfig(undefined, serveCustom);
      expect(merged.host).toBe("0.0.0.0");
      expect(merged.port).toBe(3999);
      expect(merged.name).toBe("Desk");
      expect(merged.relayUrl).toBe("https://grace.c-137.me");
      expect(merged.username).toBe("alice");
      expect(merged.role).toBe("member");
      expect(serveCustom.pair).toBe(true);

      const relayCmd = Cli.parseCliArgs(["relay", "--host", "0.0.0.0", "--port", "4000"]);
      expect(relayCmd).toEqual({ _tag: "Relay", host: "0.0.0.0", port: 4000 });

      const noPairBanner = Cli.formatNodeStartupBanner({
        name: "Desk",
        directUrl: "http://127.0.0.1:3881",
        musicDir: "/music",
        dataDir: "/data",
        webOrigin: "https://grace.c-137.me",
        username: "danie",
        role: "admin",
        relay: {
          relayUrl: "https://grace.c-137.me",
          nodeId: "desk-1234",
          keyFingerprint: "abcdef0123456789",
          e2eeKey: "SECRET_RAW_KEY_SHOULD_NOT_PRINT",
        },
      });
      expect(noPairBanner).toContain("fingerprint: abcdef0123456789");
      expect(noPairBanner).not.toContain("SECRET_RAW_KEY_SHOULD_NOT_PRINT");

      const pairBanner = Cli.formatNodeStartupBanner({
        name: "Desk",
        directUrl: "http://127.0.0.1:3881",
        musicDir: "/music",
        dataDir: "/data",
        webOrigin: "https://grace.c-137.me",
        username: "danie",
        role: "admin",
        relay: {
          relayUrl: "https://grace.c-137.me",
          nodeId: "desk-1234",
          keyFingerprint: "abcdef0123456789",
          e2eeKey: "KEY_123",
        },
        pairingCode: "ABC-DEF",
      });
      expect(pairBanner).toContain("Web link:");
      expect(pairBanner).toContain("#pair=ABC-DEF");
      expect(pairBanner).toContain("relay=https%3A%2F%2Fgrace.c-137.me");
      expect(pairBanner).toContain("node=desk-1234");
      expect(pairBanner).toContain("e2ee=KEY_123");
      expect(pairBanner).toContain("Mobile link:  grace://pair?");
    }),
  );

  it.live(
    "tunnels HTTP pairing, metadata, multi-chunk Range audio, and LiveSync WS end-to-end with zero plaintext on the relay",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-relay-e2e-" });
          const relayDataDir = path.join(tempDir, "node-data");
          const nodeMusicDir = path.join(tempDir, "node-music");
          NodeFS.mkdirSync(nodeMusicDir, { recursive: true });
          padFlacFixtureOver64Kb(
            path.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac"),
            path.join(nodeMusicDir, "01-grace-note.flac"),
            96 * 1024,
          );
          NodeFS.copyFileSync(
            path.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac"),
            path.join(nodeMusicDir, "02-tau-ceti-dawn.flac"),
          );

          // Start the built-in Grace relay server on an ephemeral port.
          const relayLayer = HttpRouter.serve(Main.router, { disableLogger: true }).pipe(
            Layer.provideMerge(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })),
            Layer.provideMerge(
              Sqlite.makeLayer(
                { open: (options) => SqliteClient.make(options) },
                { filename: ":memory:", backgroundMaintenance: false },
              ),
            ),
            Layer.provideMerge(Reactivity.layer),
            Layer.provideMerge(
              Layer.succeed(ServerConfig.ServerConfig, makeRelayTestConfig({ relayEnabled: true })),
            ),
            Layer.provideMerge(BunServices.layer),
          );

          const relayCtx = yield* Layer.build(relayLayer);
          const relayHttp = yield* Effect.service(HttpServer.HttpServer).pipe(
            Effect.provide(relayCtx),
          );
          const relayAddr = relayHttp.address;
          if (relayAddr._tag !== "InetAddressV4" && relayAddr._tag !== "InetAddressV6") {
            return yield* Effect.die(new Error("Expected Inet address for relay"));
          }
          const relayUrl = `http://127.0.0.1:${relayAddr.port}`;
          const identity = RelayNodeClient.loadOrCreateRelayIdentity(relayDataDir, "desk-node");

          // Build an in-process Grace desktop node router sharing memoized services with the web handler.
          const nodeInfraLayer = Sqlite.makeLayer(
            { open: (options) => SqliteClient.make(options) },
            { filename: ":memory:", backgroundMaintenance: false },
          ).pipe(
            Layer.provideMerge(Reactivity.layer),
            Layer.provideMerge(
              Layer.succeed(
                ServerConfig.ServerConfig,
                makeRelayTestConfig({
                  port: 3881,
                  dbPath: path.join(relayDataDir, "grace.sqlite"),
                  musicDir: nodeMusicDir,
                  environmentName: "Desk Node",
                  environmentKind: "desktop",
                  relayEnabled: false,
                  relayUrl: Option.some(relayUrl),
                  relayDataDir: Option.some(relayDataDir),
                  relayNodeId: Option.some(identity.nodeId),
                }),
              ),
            ),
            Layer.provideMerge(BunServices.layer),
          );

          const memoMap = yield* Layer.makeMemoMap;
          const scope = yield* Effect.scope;
          const nodeCtx = yield* Layer.buildWithMemoMap(
            Main.services.pipe(Layer.provideMerge(nodeInfraLayer)),
            memoMap,
            scope,
          );
          const nodeWebApp = yield* Effect.acquireRelease(
            Effect.sync(() =>
              HttpRouter.toWebHandler(Main.router.pipe(Layer.provideMerge(nodeInfraLayer)), {
                disableLogger: true,
                memoMap,
              }),
            ),
            (app) => Effect.promise(() => app.dispose()),
          );
          yield* Effect.promise(() => nodeWebApp.ready());
          const nodeAuth = yield* Effect.service(AuthService.AuthService).pipe(
            Effect.provide(nodeCtx),
          );
          const nodeStore = yield* Effect.service(LibraryStore.LibraryStore).pipe(
            Effect.provide(nodeCtx),
          );
          const nodeScanner = yield* Effect.service(LibraryScanner.LibraryScanner).pipe(
            Effect.provide(nodeCtx),
          );

          yield* nodeScanner.scanNow();
          const ownerUser = yield* nodeStore.upsertUser({
            username: "danie",
            displayName: "Daniel",
            role: "admin",
          });
          const pairIssued = yield* nodeAuth.issueMobileLoginCode(ownerUser, { short: true });

          // Wait deterministically for the outbound node WebSocket to register on the relay.
          const connectedDeferred = yield* Deferred.make<void>();
          const nodeHandle = yield* RelayNodeClient.acquireWithHandler({
            handler: nodeWebApp.handler,
            onConnected: () => {
              Deferred.doneUnsafe(connectedDeferred, Exit.succeed(undefined));
            },
          }).pipe(Effect.provide(nodeCtx));
          if (nodeHandle === undefined) {
            return yield* Effect.die(new Error("Expected relay node handle"));
          }

          yield* Deferred.await(connectedDeferred).pipe(Effect.timeout("5 seconds"));
          expect(nodeHandle.isConnected()).toBe(true);

          // Verify /api/relay/status/:nodeId, CORS headers, and proof enforcement.
          const statusRes = yield* Effect.promise(() =>
            fetch(`${relayUrl}/api/relay/status/${encodeURIComponent(identity.nodeId)}`, {
              headers: { [RELAY_HEADER_CLIENT_AUTH]: identity.keys.clientAuthProof },
            }),
          );
          expect(statusRes.status).toBe(200);
          expect(statusRes.headers.get("access-control-allow-origin")).toBe("*");
          expect(statusRes.headers.get("access-control-allow-headers")).toContain(
            "X-Grace-Relay-Client-Auth",
          );
          const statusBody = (yield* Effect.promise(() => statusRes.json())) as {
            readonly online: boolean;
            readonly connectedAtMs?: number;
          };
          expect(statusBody.online).toBe(true);
          expect(typeof statusBody.connectedAtMs).toBe("number");

          const wrongStatusRes = yield* Effect.promise(() =>
            fetch(`${relayUrl}/api/relay/status/${encodeURIComponent(identity.nodeId)}`, {
              headers: { [RELAY_HEADER_CLIENT_AUTH]: "0".repeat(64) },
            }),
          );
          expect(wrongStatusRes.status).toBe(403);

          const wrongTunnelRes = yield* Effect.promise(() =>
            fetch(`${relayUrl}/api/relay/tunnel/${encodeURIComponent(identity.nodeId)}`, {
              method: "POST",
              headers: {
                "content-type": "application/octet-stream",
                [RELAY_HEADER_CLIENT_AUTH]: "0".repeat(64),
              },
              body: new Uint8Array([1, 2, 3, 4]),
            }),
          );
          expect(wrongTunnelRes.status).toBe(403);

          // Mismatched nodeAuthProof cannot hijack the active node registration.
          const hijackRejected = yield* Effect.callback<boolean>((resume) => {
            const badWs = new WebSocket(
              `${relayUrl.replace("http://", "ws://")}/api/relay/node/${encodeURIComponent(identity.nodeId)}?nodeAuth=${"0".repeat(64)}&clientAuth=${"1".repeat(64)}`,
            );
            badWs.addEventListener("error", () => resume(Effect.succeed(true)));
            badWs.addEventListener("close", () => resume(Effect.succeed(true)));
            return Effect.sync(() => badWs.close());
          }).pipe(Effect.timeout("5 seconds"));
          expect(hijackRejected).toBe(true);
          expect(nodeHandle.isConnected()).toBe(true);

          // Exercise createRelayGraceFetch and inspect wire payloads for zero plaintext leakage.
          const seenTunnelBodies: Array<Uint8Array> = [];
          const relayConfig = {
            relayUrl,
            nodeId: identity.nodeId,
            e2eeKey: identity.e2eeKey,
          };
          const relayGraceFetch = createRelayGraceFetch(
            relayConfig,
            toGraceFetch((_url, init) => {
              if (init?.body instanceof Uint8Array) {
                seenTunnelBodies.push(init.body);
              }
            }),
          );

          const capsRes = yield* Effect.promise(() => relayGraceFetch("/api/capabilities"));
          expect(capsRes.status).toBe(200);
          const caps = yield* decodeEnvironmentCapabilities(
            yield* Effect.promise(() => capsRes.json()),
          );
          expect(caps.environmentId).toBe(nodeStore.environmentId);
          expect(caps.name).toBe("Desk Node");
          expect(caps.kind).toBe("desktop");
          expect(caps.features.openSubsonic).toBe(false);
          expect(caps.relay).toEqual({
            relayUrl,
            nodeId: identity.nodeId,
          });

          const exchangeRes = yield* Effect.promise(() =>
            relayGraceFetch("/api/auth/mobile-exchange", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ code: pairIssued.code, label: "Relay Test Client" }),
            }),
          );
          expect(exchangeRes.status).toBe(200);
          const exchanged = (yield* Effect.promise(() => exchangeRes.json())) as {
            readonly token: string;
          };
          expect(exchanged.token.startsWith("grc_")).toBe(true);

          const authHeaders = { authorization: `Bearer ${exchanged.token}` };
          const meRes = yield* Effect.promise(() =>
            relayGraceFetch("/api/me", { headers: authHeaders }),
          );
          expect(meRes.status).toBe(200);
          const meUser = yield* decodeUserIdentity(yield* Effect.promise(() => meRes.json()));
          expect(meUser.username).toBe("danie");

          const tracksRes = yield* Effect.promise(() =>
            relayGraceFetch("/api/tracks", { headers: authHeaders }),
          );
          expect(tracksRes.status).toBe(200);
          const trackSearch = yield* decodeTrackSearchResponse(
            yield* Effect.promise(() => tracksRes.json()),
          );
          expect(trackSearch.tracks.length).toBeGreaterThanOrEqual(2);
          const track = trackSearch.tracks.find((item) => item.sizeBytes > 64 * 1024);
          expect(track).toBeDefined();
          if (track === undefined) {
            return yield* Effect.die(new Error("Expected >64 KB track"));
          }

          // Verify Range / 206 Partial Content AND full multi-chunk (>64 KB) streaming via createRelayWebFetch.
          const relayWebFetch = createRelayWebFetch(relayConfig, fetch);
          const rangeRes = yield* Effect.promise(() =>
            relayWebFetch(
              `https://grace-relay.local/${identity.nodeId}/api/tracks/${track.id}/stream`,
              {
                headers: { ...authHeaders, range: "bytes=0-127" },
              },
            ),
          );
          expect(rangeRes.status).toBe(206);
          expect(rangeRes.headers.get("content-range")).toMatch(/^bytes 0-127\//u);
          const rangeBytes = new Uint8Array(yield* Effect.promise(() => rangeRes.arrayBuffer()));
          expect(rangeBytes.byteLength).toBe(128);
          expect(
            String.fromCharCode(rangeBytes[0]!, rangeBytes[1]!, rangeBytes[2]!, rangeBytes[3]!),
          ).toBe("fLaC");

          // Full track fetch confirms multi-chunk res-chunk:0..N framing.
          const fullStreamRes = yield* Effect.promise(() =>
            relayWebFetch(
              `https://grace-relay.local/${identity.nodeId}/api/tracks/${track.id}/stream`,
              {
                headers: authHeaders,
              },
            ),
          );
          expect(fullStreamRes.status).toBe(200);
          const fullBytes = new Uint8Array(
            yield* Effect.promise(() => fullStreamRes.arrayBuffer()),
          );
          expect(fullBytes.byteLength).toBe(track.sizeBytes);
          expect(fullBytes.byteLength).toBeGreaterThan(64 * 1024);

          // Assert wire tunnel bodies seen by the relay contain zero plaintext paths or Bearer tokens.
          const combinedWire = Buffer.concat(seenTunnelBodies).toString("latin1");
          expect(combinedWire).not.toContain("/api/me");
          expect(combinedWire).not.toContain("/api/tracks");
          expect(combinedWire).not.toContain(exchanged.token);
          expect(combinedWire).not.toContain(pairIssued.code);

          // Client with wrong e2eeKey cannot decrypt frames (and gets 403 from relay).
          const wrongKeyFetch = createRelayGraceFetch(
            {
              relayUrl,
              nodeId: identity.nodeId,
              e2eeKey: generateRelayKey(),
            },
            toGraceFetch(),
          );
          const wrongKeyErr = yield* Effect.promise(() =>
            wrongKeyFetch("/api/capabilities").then(
              () => null,
              (err: unknown) => err,
            ),
          );
          expect(wrongKeyErr).toBeInstanceOf(Error);

          // Tampered ciphertext response from relay is rejected by client AEAD verification.
          const tamperedBaseFetch: GraceFetchFn = async (url, init) => {
            const real = await toGraceFetch()(url, init);
            const raw = new Uint8Array(await real.arrayBuffer!());
            raw[raw.length - 1] = raw[raw.length - 1]! ^ 0xff;
            return {
              ...real,
              arrayBuffer: async () => raw.buffer,
            };
          };
          const tamperedFetch = createRelayGraceFetch(relayConfig, tamperedBaseFetch);
          const tamperErr = yield* Effect.promise(() =>
            tamperedFetch("/api/capabilities").then(
              () => null,
              (err: unknown) => err,
            ),
          );
          expect(tamperErr).toBeInstanceOf(Error);

          // LiveSync WebSocket over /api/relay/client/:nodeId exchanges encrypted Hello + Ping/Pong.
          const ticketRes = yield* Effect.promise(() =>
            relayGraceFetch("/api/auth/ws-ticket", {
              method: "POST",
              headers: authHeaders,
            }),
          );
          expect(ticketRes.status).toBe(200);
          const ticketBody = yield* decodeWsTicketResponse(
            yield* Effect.promise(() => ticketRes.json()),
          );

          const wsEvents = yield* Effect.callback<ReadonlyArray<string>, string>((resume) => {
            const received: Array<string> = [];
            const ws = createRelayWebSocket(
              relayConfig,
              (url) => new WebSocket(url) as unknown as RelayWebSocketLike,
              { ticket: ticketBody.ticket },
            );
            ws.addEventListener("message", (event) => {
              const text = String(event.data ?? "");
              received.push(text);
              if (received.length === 1) {
                ws.send(JSON.stringify({ _tag: "Ping" }));
              } else if (received.length >= 2) {
                ws.close();
                resume(Effect.succeed(received));
              }
            });
            ws.addEventListener("error", () => {
              resume(Effect.fail("Relayed WebSocket error"));
            });
            ws.addEventListener("close", (event) => {
              if (received.length < 2) {
                const closeData = event as { readonly code?: unknown; readonly reason?: unknown };
                resume(
                  Effect.fail(
                    `Relayed WebSocket closed early after ${received.length} msgs (code=${String(closeData.code)}, reason=${String(closeData.reason)})`,
                  ),
                );
              }
            });
            return Effect.sync(() => ws.close());
          }).pipe(Effect.timeout("5 seconds"));

          expect(wsEvents).toHaveLength(2);
          const helloMsg = yield* decodeWsServerMessage(JSON.parse(wsEvents[0]!) as unknown);
          expect(helloMsg._tag).toBe("Hello");
          if (helloMsg._tag === "Hello") {
            expect(helloMsg.user.username).toBe("danie");
            expect(helloMsg.environmentId).toBe(nodeStore.environmentId);
            expect(helloMsg.capabilities?.relay).toEqual({
              relayUrl,
              nodeId: identity.nodeId,
            });
          }
          const pongMsg = yield* decodeWsServerMessage(JSON.parse(wsEvents[1]!) as unknown);
          expect(pongMsg._tag).toBe("Pong");

          // Raw v2 and legacy v1 clients both complete auth + Ping/Pong; replies match the peer version.
          const legacyUrl = `${relayUrl.replace(/^http/u, "ws")}/api/relay/client/${encodeURIComponent(identity.nodeId)}?auth=${identity.keys.clientAuthProof}`;
          const exchangeRawWs = (
            frameVersion: typeof RELAY_FRAME_VERSION | typeof RELAY_FRAME_VERSION_V2,
          ) =>
            Effect.gen(function* () {
              const rawTicketRes = yield* Effect.promise(() =>
                relayGraceFetch("/api/auth/ws-ticket", {
                  method: "POST",
                  headers: authHeaders,
                }),
              );
              expect(rawTicketRes.status).toBe(200);
              const rawTicket = (yield* decodeWsTicketResponse(
                yield* Effect.promise(() => rawTicketRes.json()),
              )).ticket;
              let nonceCounter = 1;
              const randomBytes = (len: number) => {
                nonceCounter += 1;
                return new Uint8Array(len).fill(nonceCounter);
              };
              const encryptForVersion = (payload: string) => {
                const plaintext = utf8Encode(payload);
                if (frameVersion === RELAY_FRAME_VERSION_V2) {
                  return encryptRelayFrameForVersion(
                    identity.keys.encKey,
                    plaintext,
                    "ws-c2n",
                    RELAY_FRAME_VERSION_V2,
                    undefined,
                    randomBytes,
                  );
                }
                return encryptRelayFrame(
                  identity.keys.encKey,
                  plaintext,
                  "ws-c2n",
                  undefined,
                  randomBytes,
                );
              };
              const frames = yield* Effect.callback<ReadonlyArray<Uint8Array>, string>((resume) => {
                const received: Array<Uint8Array> = [];
                const ws = new WebSocket(legacyUrl);
                const sendPlain = (payload: string) => {
                  ws.send(bytesToBase64Url(encryptForVersion(payload)));
                };
                ws.addEventListener("open", () => {
                  sendPlain(JSON.stringify({ type: "auth", ticket: rawTicket }));
                });
                ws.addEventListener("message", (event) => {
                  if (typeof event.data !== "string") {
                    resume(Effect.fail("Expected text relay WebSocket frame"));
                    return;
                  }
                  received.push(base64UrlToBytes(event.data));
                  if (received.length === 1) {
                    sendPlain(JSON.stringify({ _tag: "Ping" }));
                  } else if (received.length >= 2) {
                    ws.close();
                    resume(Effect.succeed(received));
                  }
                });
                ws.addEventListener("error", () => {
                  resume(Effect.fail("Raw relay WebSocket error"));
                });
                ws.addEventListener("close", (event) => {
                  if (received.length < 2) {
                    const closeData = event as {
                      readonly code?: unknown;
                      readonly reason?: unknown;
                    };
                    resume(
                      Effect.fail(
                        `Raw relay WebSocket closed early after ${received.length} frames (code=${String(closeData.code)}, reason=${String(closeData.reason)})`,
                      ),
                    );
                  }
                });
                return Effect.sync(() => ws.close());
              }).pipe(Effect.timeout("5 seconds"));
              return { frames, frameVersion };
            });

          for (const version of [RELAY_FRAME_VERSION_V2, RELAY_FRAME_VERSION] as const) {
            const raw = yield* exchangeRawWs(version);
            expect(raw.frames).toHaveLength(2);
            expect(raw.frames[0]![0]).toBe(version);
            expect(raw.frames[1]![0]).toBe(version);
            const rawHello = yield* decodeWsServerMessage(
              JSON.parse(
                utf8Decode(decryptRelayFrame(identity.keys.encKey, raw.frames[0]!, "ws-n2c")),
              ) as unknown,
            );
            expect(rawHello._tag).toBe("Hello");
            const rawPong = yield* decodeWsServerMessage(
              JSON.parse(
                utf8Decode(decryptRelayFrame(identity.keys.encKey, raw.frames[1]!, "ws-n2c")),
              ) as unknown,
            );
            expect(rawPong._tag).toBe("Pong");
          }
        }).pipe(Effect.provide(BunServices.layer)),
      ),
  );

  it.live(
    "streams 12 MB byte-for-byte, preserves multi-chunk ranges, and gzip-compresses JSON",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-relay-stream-" });
          const relayDataDir = path.join(tempDir, "node-data");
          const { relayUrl } = yield* startTestRelayServer;

          const totalBytes = 12 * 1024 * 1024;
          const expected12 = makeDeterministicBytes(totalBytes);
          const jsonPayload = {
            items: Array.from({ length: 24_000 }, (_, index) => ({
              id: index,
              title: "Grace relay compression sample ".repeat(2),
              tags: ["flac", "stream", "relay"],
            })),
          };
          const expectedJsonText = JSON.stringify(jsonPayload);

          const handler = async (request: Request): Promise<Response> => {
            const url = new URL(request.url);
            if (url.pathname === "/relay-test/12mb") {
              const streamChunkBytes = 200_000;
              const body = new ReadableStream<Uint8Array>({
                start(controller) {
                  for (let offset = 0; offset < totalBytes; offset += streamChunkBytes) {
                    controller.enqueue(
                      expected12.subarray(offset, Math.min(offset + streamChunkBytes, totalBytes)),
                    );
                  }
                  controller.close();
                },
              });
              return new Response(body, {
                status: 200,
                headers: {
                  "content-type": "application/octet-stream",
                  "content-length": String(totalBytes),
                },
              });
            }
            if (url.pathname === "/relay-test/range") {
              const match = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.get("range") ?? "");
              if (match === null) {
                return new Response("range required", { status: 416 });
              }
              const start = Number.parseInt(match[1]!, 10);
              const end = Math.min(Number.parseInt(match[2]!, 10), totalBytes - 1);
              const slice = expected12.slice(start, end + 1);
              return new Response(slice, {
                status: 206,
                headers: {
                  "content-type": "application/octet-stream",
                  "content-range": `bytes ${start}-${end}/${totalBytes}`,
                  "content-length": String(slice.byteLength),
                },
              });
            }
            if (url.pathname === "/relay-test/json") {
              return new Response(expectedJsonText, {
                status: 200,
                headers: { "content-type": "application/json; charset=utf-8" },
              });
            }
            return new Response("not found", { status: 404 });
          };

          const connectedDeferred = yield* Deferred.make<void>();
          const nodeHandle = yield* RelayNodeClient.acquireWithHandler({
            handler,
            onConnected: () => {
              Deferred.doneUnsafe(connectedDeferred, Exit.succeed(undefined));
            },
          }).pipe(Effect.provide(makeRelayNodeTestContext(relayUrl, relayDataDir)));
          if (nodeHandle === undefined) {
            return yield* Effect.die(new Error("Expected relay node handle"));
          }
          yield* Deferred.await(connectedDeferred).pipe(Effect.timeout("5 seconds"));

          const identity = RelayNodeClient.loadOrCreateRelayIdentity(relayDataDir, "desk-node");
          const relayConfig = {
            relayUrl,
            nodeId: identity.nodeId,
            e2eeKey: identity.e2eeKey,
          };
          const relayGraceFetch = createRelayGraceFetch(relayConfig, toGraceFetch());
          const relayWebFetch = createRelayWebFetch(relayConfig, fetch);

          // 12 MB complete response, byte-for-byte across 512 KB encrypted chunks.
          const full12 = yield* Effect.promise(() => relayGraceFetch("/relay-test/12mb")).pipe(
            Effect.timeout("15 seconds"),
          );
          expect(full12.status).toBe(200);
          const full12Bytes = new Uint8Array(yield* Effect.promise(() => full12.arrayBuffer!()));
          expect(full12Bytes.byteLength).toBe(totalBytes);
          expect(Buffer.compare(Buffer.from(full12Bytes), Buffer.from(expected12))).toBe(0);

          // Streaming web adapter also preserves the 12 MB body byte-for-byte.
          const stream12 = yield* Effect.promise(() =>
            relayWebFetch(`https://grace-relay.local/${identity.nodeId}/relay-test/12mb`, {}),
          ).pipe(Effect.timeout("15 seconds"));
          expect(stream12.status).toBe(200);
          const stream12Bytes = new Uint8Array(yield* Effect.promise(() => stream12.arrayBuffer()));
          expect(Buffer.compare(Buffer.from(stream12Bytes), Buffer.from(expected12))).toBe(0);

          // A range spanning multiple 512 KB chunks preserves status, headers, and bytes.
          const rangeStart = 700_000;
          const rangeEnd = 1_900_000;
          const rangeRes = yield* Effect.promise(() =>
            relayWebFetch(`https://grace-relay.local/${identity.nodeId}/relay-test/range`, {
              headers: { range: `bytes=${rangeStart}-${rangeEnd}` },
            }),
          );
          expect(rangeRes.status).toBe(206);
          expect(rangeRes.headers.get("content-range")).toBe(
            `bytes ${rangeStart}-${rangeEnd}/${totalBytes}`,
          );
          const rangeBytes = new Uint8Array(yield* Effect.promise(() => rangeRes.arrayBuffer()));
          expect(rangeBytes.byteLength).toBe(rangeEnd - rangeStart + 1);
          expect(
            Buffer.compare(
              Buffer.from(rangeBytes),
              Buffer.from(expected12.subarray(rangeStart, rangeEnd + 1)),
            ),
          ).toBe(0);

          // Compressible JSON round-trips byte-for-byte and travels gzip-compressed on the wire.
          let jsonTunnelBytes = 0;
          const countingBaseFetch: GraceFetchFn = async (input, init) => {
            const res = await fetch(input, {
              method: init?.method ?? "GET",
              ...(init?.headers !== undefined ? { headers: init.headers } : {}),
              ...(init?.body !== undefined ? { body: init.body } : {}),
            });
            const headers: Record<string, string> = {};
            res.headers.forEach((value, key) => {
              headers[key] = value;
            });
            const raw = new Uint8Array(await res.arrayBuffer());
            if (input.includes("/api/relay/tunnel/")) {
              jsonTunnelBytes = raw.byteLength;
            }
            return {
              ok: res.ok,
              status: res.status,
              headers,
              json: async () => JSON.parse(utf8Decode(raw)) as unknown,
              text: async () => utf8Decode(raw),
              arrayBuffer: async () => {
                const copy = new Uint8Array(raw.length);
                copy.set(raw);
                return copy.buffer;
              },
            };
          };
          const countingRelayFetch = createRelayGraceFetch(relayConfig, countingBaseFetch);
          const jsonRes = yield* Effect.promise(() => countingRelayFetch("/relay-test/json")).pipe(
            Effect.timeout("15 seconds"),
          );
          expect(jsonRes.status).toBe(200);
          expect(yield* Effect.promise(() => jsonRes.text())).toBe(expectedJsonText);
          expect(jsonTunnelBytes).toBeGreaterThan(0);
          expect(jsonTunnelBytes).toBeLessThan(expectedJsonText.length / 2);

          // A paused slow consumer does not block a concurrent fast download; both stay intact.
          const slowRes = yield* Effect.promise(() =>
            relayWebFetch(`https://grace-relay.local/${identity.nodeId}/relay-test/12mb`, {}),
          ).pipe(Effect.timeout("15 seconds"));
          expect(slowRes.status).toBe(200);
          const slowBody = slowRes.body;
          if (slowBody === null) {
            return yield* Effect.die(new Error("Expected streaming response body"));
          }
          const slowReader = slowBody.getReader();
          const firstChunk = yield* Effect.promise(() => slowReader.read());
          expect(firstChunk.done).toBe(false);

          const fastRes = yield* Effect.promise(() => relayGraceFetch("/relay-test/12mb")).pipe(
            Effect.timeout("15 seconds"),
          );
          expect(fastRes.status).toBe(200);
          const fastBytes = new Uint8Array(yield* Effect.promise(() => fastRes.arrayBuffer!()));
          expect(Buffer.compare(Buffer.from(fastBytes), Buffer.from(expected12))).toBe(0);

          const slowChunks: Array<Uint8Array> = [];
          if (!firstChunk.done) slowChunks.push(firstChunk.value);
          for (;;) {
            const next = yield* Effect.promise(() => slowReader.read());
            if (next.done) break;
            slowChunks.push(next.value);
          }
          const slowTotal = slowChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
          expect(slowTotal).toBe(totalBytes);
          const slowCombined = new Uint8Array(slowTotal);
          let slowOffset = 0;
          for (const chunk of slowChunks) {
            slowCombined.set(chunk, slowOffset);
            slowOffset += chunk.byteLength;
          }
          expect(Buffer.compare(Buffer.from(slowCombined), Buffer.from(expected12))).toBe(0);
        }).pipe(Effect.provide(BunServices.layer)),
      ),
  );

  it.effect("clamps legacy duplicate and oversized relay ack credits to outstanding frames", () =>
    Effect.sync(() => {
      const flow = { sent: 4, acked: 0 };
      expect(RelayNodeClient.creditHttpAck(flow, 4)).toBe(true);
      expect(flow.acked).toBe(4);
      expect(RelayNodeClient.creditHttpAck(flow, 4)).toBe(false);
      expect(flow.acked).toBe(4);

      flow.sent = 6;
      expect(RelayNodeClient.creditHttpAck(flow, 1_000_000)).toBe(true);
      expect(flow.acked).toBe(6);
      expect(RelayNodeClient.creditHttpAck(flow, 1)).toBe(false);

      expect(RelayNodeClient.creditHttpAck(flow, -4)).toBe(false);
      expect(RelayNodeClient.creditHttpAck(flow, 0)).toBe(false);
      expect(RelayNodeClient.creditHttpAck(flow, Number.NaN)).toBe(false);
      expect(RelayNodeClient.creditHttpAck(flow, Number.POSITIVE_INFINITY)).toBe(false);
      expect(flow.acked).toBe(6);
    }),
  );

  it.effect(
    "credits sequenced relay acks idempotently and ignores duplicate, out-of-order, forged, and missing acks",
    () =>
      Effect.sync(() => {
        const sequenced = { sent: 6, acked: 0, ackSeq: true };
        expect(RelayNodeClient.applyHttpAck(sequenced, { seq: 4, frames: 1_000_000 })).toBe(true);
        expect(sequenced.acked).toBe(4);
        // Duplicate retransmission of the same cumulative sequence is idempotent.
        expect(RelayNodeClient.applyHttpAck(sequenced, { seq: 4, frames: 4 })).toBe(false);
        expect(sequenced.acked).toBe(4);
        // Out-of-order older credits cannot roll back or advance the window.
        expect(RelayNodeClient.applyHttpAck(sequenced, { seq: 2, frames: 2 })).toBe(false);
        expect(sequenced.acked).toBe(4);
        // Forged future credits cannot advance past sent frames.
        expect(RelayNodeClient.applyHttpAck(sequenced, { seq: 7, frames: 3 })).toBe(false);
        expect(sequenced.acked).toBe(4);
        // Non-integer, negative, and missing sequence fields are ignored.
        expect(RelayNodeClient.applyHttpAck(sequenced, { seq: 6.5 })).toBe(false);
        expect(RelayNodeClient.applyHttpAck(sequenced, { seq: -1 })).toBe(false);
        expect(RelayNodeClient.applyHttpAck(sequenced, { frames: 4 })).toBe(false);
        expect(sequenced.acked).toBe(4);
        expect(RelayNodeClient.applyHttpAck(sequenced, { seq: 5 })).toBe(true);
        expect(sequenced.acked).toBe(5);
        expect(RelayNodeClient.applyHttpAck(sequenced, { seq: 6 })).toBe(true);
        expect(sequenced.acked).toBe(6);
        expect(RelayNodeClient.applyHttpAck(sequenced, { seq: 6 })).toBe(false);

        expect(RelayNodeClient.creditHttpAckSeq(sequenced, Number.NaN)).toBe(false);
        expect(RelayNodeClient.creditHttpAckSeq(sequenced, Number.POSITIVE_INFINITY)).toBe(false);

        // Legacy peers without the capability still use incremental frame credits.
        const legacy = { sent: 6, acked: 0, ackSeq: false };
        expect(RelayNodeClient.applyHttpAck(legacy, { frames: 4, seq: 99 })).toBe(true);
        expect(legacy.acked).toBe(4);
        expect(RelayNodeClient.applyHttpAck(legacy, { frames: 1_000_000 })).toBe(true);
        expect(legacy.acked).toBe(6);
        expect(RelayNodeClient.applyHttpAck(legacy, { frames: 4 })).toBe(false);
        expect(RelayNodeClient.applyHttpAck(legacy, { seq: 6 })).toBe(false);
      }),
  );

  it.live("gzip-compresses relay JSON off the event loop and waits for WebSocket drain", () =>
    Effect.promise(async () => {
      const jsonBody = utf8Encode(
        JSON.stringify({
          items: Array.from({ length: 24_000 }, (_, index) => ({
            id: index,
            title: "Grace relay compression sample ".repeat(2),
            tags: ["flac", "stream", "relay"],
          })),
        }),
      );
      let tickedWhileCompressing = false;
      const compressedPromise = RelayNodeClient.gzipRelayBody(jsonBody);
      setImmediate(() => {
        tickedWhileCompressing = true;
      });
      const compressed = await compressedPromise;
      expect(tickedWhileCompressing).toBe(true);
      expect(compressed.byteLength).toBeLessThan(jsonBody.byteLength / 2);
      const expectedLevel6 = NodeZlib.gzipSync(jsonBody, { level: 6 });
      expect(Buffer.compare(Buffer.from(compressed), expectedLevel6)).toBe(0);
      const inflated = NodeZlib.gunzipSync(compressed);
      expect(Buffer.compare(inflated, Buffer.from(jsonBody))).toBe(0);

      const preAborted = makeTrackedAbortSignal();
      preAborted.abort();
      await expect(RelayNodeClient.gzipRelayBody(jsonBody, preAborted.signal)).rejects.toThrow(
        "gzip aborted",
      );
      expect(preAborted.listenerCount()).toBe(0);

      const abortDuring = makeTrackedAbortSignal();
      const abortedCompression = RelayNodeClient.gzipRelayBody(jsonBody, abortDuring.signal);
      abortDuring.abort();
      await expect(abortedCompression).rejects.toThrow("gzip aborted");
      expect(abortDuring.listenerCount()).toBe(0);

      const errorTracked = makeTrackedAbortSignal();
      await expect(
        RelayNodeClient.gzipRelayBody({} as unknown as Uint8Array, errorTracked.signal),
      ).rejects.toThrow("chunk");
      expect(errorTracked.listenerCount()).toBe(0);

      const maxBuffered = 8 * 1024 * 1024;
      const fakeWs = { bufferedAmount: maxBuffered + 1 };
      let sendable = true;
      const drainSignal = makeTrackedAbortSignal();
      const draining = RelayNodeClient.waitForWsDrain(
        fakeWs,
        () => sendable,
        drainSignal.signal,
        maxBuffered,
        1_000,
        1,
      );
      queueMicrotask(() => {
        fakeWs.bufferedAmount = maxBuffered;
      });
      expect(await draining).toBe(true);
      expect(drainSignal.listenerCount()).toBe(0);

      fakeWs.bufferedAmount = maxBuffered + 1;
      const abortSignal = makeTrackedAbortSignal();
      const abortWait = RelayNodeClient.waitForWsDrain(
        fakeWs,
        () => sendable,
        abortSignal.signal,
        maxBuffered,
        1_000,
        1,
      );
      queueMicrotask(() => {
        abortSignal.abort();
      });
      expect(await abortWait).toBe(false);
      expect(abortSignal.listenerCount()).toBe(0);

      const timeoutSignal = makeTrackedAbortSignal();
      expect(
        await RelayNodeClient.waitForWsDrain(
          fakeWs,
          () => sendable,
          timeoutSignal.signal,
          maxBuffered,
          10,
          1,
        ),
      ).toBe(false);
      expect(timeoutSignal.listenerCount()).toBe(0);

      const unsendableSignal = makeTrackedAbortSignal();
      sendable = false;
      fakeWs.bufferedAmount = 0;
      expect(
        await RelayNodeClient.waitForWsDrain(
          fakeWs,
          () => sendable,
          unsendableSignal.signal,
          maxBuffered,
          10,
          1,
        ),
      ).toBe(false);
      expect(unsendableSignal.listenerCount()).toBe(0);
      sendable = true;

      // A socket that becomes unsendable while waiting for drain aborts the wait and cleans up.
      let sendableDrops = 0;
      const droppingWs = {
        get bufferedAmount() {
          sendableDrops += 1;
          return maxBuffered + 1;
        },
      };
      const dropSignal = makeTrackedAbortSignal();
      const dropWait = RelayNodeClient.waitForWsDrain(
        droppingWs,
        () => sendable,
        dropSignal.signal,
        maxBuffered,
        1_000,
        1,
      );
      queueMicrotask(() => {
        sendable = false;
      });
      expect(await dropWait).toBe(false);
      expect(dropSignal.listenerCount()).toBe(0);
      const readsAtDrop = sendableDrops;
      // oxlint-disable-next-line grace/no-real-time-wait-in-tests -- ensures a leaked drain poll timer would have fired again.
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(sendableDrops).toBe(readsAtDrop);
      sendable = true;

      // Aborting a drain wait clears its polling timer and stops reading bufferedAmount.
      let bufferedReads = 0;
      const trackedWs = {
        get bufferedAmount() {
          bufferedReads += 1;
          return maxBuffered + 1;
        },
      };
      const stopSignal = makeTrackedAbortSignal();
      const stoppedWait = RelayNodeClient.waitForWsDrain(
        trackedWs,
        () => true,
        stopSignal.signal,
        maxBuffered,
        1_000,
        2,
      );
      // oxlint-disable-next-line grace/no-real-time-wait-in-tests -- allows the real drain poll timer to tick once before aborting it.
      await new Promise((resolve) => setTimeout(resolve, 10));
      stopSignal.abort();
      expect(await stoppedWait).toBe(false);
      expect(stopSignal.listenerCount()).toBe(0);
      const readsAtAbort = bufferedReads;
      // oxlint-disable-next-line grace/no-real-time-wait-in-tests -- ensures a leaked drain poll timer would have fired again.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(bufferedReads).toBe(readsAtAbort);

      // Timing out a drain wait also clears its polling timer and listener.
      let timeoutReads = 0;
      const timeoutWs = {
        get bufferedAmount() {
          timeoutReads += 1;
          return maxBuffered + 1;
        },
      };
      const timeoutCleanupSignal = makeTrackedAbortSignal();
      expect(
        await RelayNodeClient.waitForWsDrain(
          timeoutWs,
          () => true,
          timeoutCleanupSignal.signal,
          maxBuffered,
          5,
          1,
        ),
      ).toBe(false);
      expect(timeoutCleanupSignal.listenerCount()).toBe(0);
      const readsAtTimeout = timeoutReads;
      // oxlint-disable-next-line grace/no-real-time-wait-in-tests -- ensures a leaked drain poll timer would have fired again.
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(timeoutReads).toBe(readsAtTimeout);
    }),
  );

  it.live(
    "falls back to legacy 128 KB frames against an old relay without capabilities, for grace and web adapters",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({
            prefix: "grace-relay-legacy-server-",
          });
          const legacy = yield* Effect.acquireRelease(
            Effect.sync(() => startLegacyRelayServer({})),
            (started) => Effect.promise(() => started.server.stop(true)),
          );
          const expectedBin = makeDeterministicBytes(1_500_000);
          const expectedJson = JSON.stringify({
            items: Array.from({ length: 4_000 }, (_, index) => ({
              id: index,
              title: "Legacy relay compression sample ".repeat(2),
            })),
          });
          const handler = async (request: Request): Promise<Response> => {
            const url = new URL(request.url);
            if (url.pathname === "/legacy/bin") {
              return new Response(expectedBin, {
                status: 200,
                headers: { "content-type": "application/octet-stream" },
              });
            }
            if (url.pathname === "/legacy/json") {
              return new Response(expectedJson, {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response("not found", { status: 404 });
          };

          const connected = yield* Deferred.make<void>();
          const nodeHandle = yield* RelayNodeClient.acquireWithHandler({
            handler,
            onConnected: () => {
              Deferred.doneUnsafe(connected, Exit.succeed(undefined));
            },
          }).pipe(Effect.provide(makeRelayNodeTestContext(legacy.url, tempDir)));
          if (nodeHandle === undefined) {
            return yield* Effect.die(new Error("Expected relay node handle"));
          }
          yield* Deferred.await(connected).pipe(Effect.timeout("5 seconds"));

          const identity = RelayNodeClient.loadOrCreateRelayIdentity(tempDir, "desk-node");
          const relayConfig = {
            relayUrl: legacy.url,
            nodeId: identity.nodeId,
            e2eeKey: identity.e2eeKey,
          };
          const relayGraceFetch = createRelayGraceFetch(relayConfig, toGraceFetch());
          const relayWebFetch = createRelayWebFetch(relayConfig, fetch);

          const graceBin = yield* Effect.promise(() => relayGraceFetch("/legacy/bin")).pipe(
            Effect.timeout("15 seconds"),
          );
          expect(graceBin.status).toBe(200);
          const graceBinBytes = new Uint8Array(
            yield* Effect.promise(() => graceBin.arrayBuffer!()),
          );
          expect(Buffer.compare(Buffer.from(graceBinBytes), Buffer.from(expectedBin))).toBe(0);
          const graceJson = yield* Effect.promise(() => relayGraceFetch("/legacy/json")).pipe(
            Effect.timeout("15 seconds"),
          );
          expect(graceJson.status).toBe(200);
          expect(yield* Effect.promise(() => graceJson.text())).toBe(expectedJson);

          const webBin = yield* Effect.promise(() =>
            relayWebFetch(`https://grace-relay.local/${identity.nodeId}/legacy/bin`, {}),
          ).pipe(Effect.timeout("15 seconds"));
          expect(webBin.status).toBe(200);
          const webBinBytes = new Uint8Array(yield* Effect.promise(() => webBin.arrayBuffer()));
          expect(Buffer.compare(Buffer.from(webBinBytes), Buffer.from(expectedBin))).toBe(0);
          const webJson = yield* Effect.promise(() =>
            relayWebFetch(`https://grace-relay.local/${identity.nodeId}/legacy/json`, {}),
          ).pipe(Effect.timeout("15 seconds"));
          expect(webJson.status).toBe(200);
          expect(yield* Effect.promise(() => webJson.text())).toBe(expectedJson);

          expect(legacy.stats.maxFramePayloadBytes).toBeLessThanOrEqual(
            LEGACY_CHUNK_BYTES + RELAY_CRYPTO_OVERHEAD_BYTES,
          );
          expect(legacy.stats.frameCount).toBeGreaterThan(20);
          expect(legacy.stats.nodeClosed).toBe(0);
          expect(nodeHandle.isConnected()).toBe(true);
        }).pipe(Effect.provide(BunServices.layer)),
      ),
  );

  it.live(
    "falls back to the legacy 16-frame flow window when a relay advertises only http_ack",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-relay-ack-only-" });
          const legacy = yield* Effect.acquireRelease(
            Effect.sync(() =>
              startLegacyRelayServer({ features: [RELAY_FEATURE_HTTP_ACK], sendAcks: true }),
            ),
            (started) => Effect.promise(() => started.server.stop(true)),
          );
          const expectedBin = makeDeterministicBytes(3_000_000);
          const handler = async (request: Request): Promise<Response> => {
            const url = new URL(request.url);
            if (url.pathname === "/legacy-ack/bin") {
              return new Response(expectedBin, {
                status: 200,
                headers: { "content-type": "application/octet-stream" },
              });
            }
            return new Response("not found", { status: 404 });
          };
          const connected = yield* Deferred.make<void>();
          const nodeHandle = yield* RelayNodeClient.acquireWithHandler({
            handler,
            onConnected: () => {
              Deferred.doneUnsafe(connected, Exit.succeed(undefined));
            },
          }).pipe(Effect.provide(makeRelayNodeTestContext(legacy.url, tempDir)));
          if (nodeHandle === undefined) {
            return yield* Effect.die(new Error("Expected relay node handle"));
          }
          yield* Deferred.await(connected).pipe(Effect.timeout("5 seconds"));

          const identity = RelayNodeClient.loadOrCreateRelayIdentity(tempDir, "desk-node");
          const relayConfig = {
            relayUrl: legacy.url,
            nodeId: identity.nodeId,
            e2eeKey: identity.e2eeKey,
          };
          const relayGraceFetch = createRelayGraceFetch(relayConfig, toGraceFetch());
          const relayWebFetch = createRelayWebFetch(relayConfig, fetch);

          const graceRes = yield* Effect.promise(() => relayGraceFetch("/legacy-ack/bin")).pipe(
            Effect.timeout("15 seconds"),
          );
          const graceBytes = new Uint8Array(yield* Effect.promise(() => graceRes.arrayBuffer!()));
          expect(Buffer.compare(Buffer.from(graceBytes), Buffer.from(expectedBin))).toBe(0);

          const webRes = yield* Effect.promise(() =>
            relayWebFetch(`https://grace-relay.local/${identity.nodeId}/legacy-ack/bin`, {}),
          ).pipe(Effect.timeout("15 seconds"));
          const webBytes = new Uint8Array(yield* Effect.promise(() => webRes.arrayBuffer()));
          expect(Buffer.compare(Buffer.from(webBytes), Buffer.from(expectedBin))).toBe(0);

          expect(legacy.stats.maxFramePayloadBytes).toBeLessThanOrEqual(
            LEGACY_CHUNK_BYTES + RELAY_CRYPTO_OVERHEAD_BYTES,
          );
          expect(legacy.stats.acksSent).toBeGreaterThan(0);
          expect(legacy.stats.nodeClosed).toBe(0);
          expect(nodeHandle.isConnected()).toBe(true);
        }).pipe(Effect.provide(BunServices.layer)),
      ),
  );

  it.live(
    "uses large frames with legacy incremental acks when a relay advertises both features without ack_seq",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({
            prefix: "grace-relay-large-legacy-ack-",
          });
          const legacy = yield* Effect.acquireRelease(
            Effect.sync(() =>
              startLegacyRelayServer({
                features: [RELAY_FEATURE_HTTP_ACK, RELAY_FEATURE_LARGE_FRAMES],
                sendAcks: true,
              }),
            ),
            (started) => Effect.promise(() => started.server.stop(true)),
          );
          const expectedBin = makeDeterministicBytes(3_000_000);
          const handler = async (request: Request): Promise<Response> => {
            const url = new URL(request.url);
            if (url.pathname === "/legacy-large-ack/bin") {
              return new Response(expectedBin, {
                status: 200,
                headers: { "content-type": "application/octet-stream" },
              });
            }
            return new Response("not found", { status: 404 });
          };
          const connected = yield* Deferred.make<void>();
          const nodeHandle = yield* RelayNodeClient.acquireWithHandler({
            handler,
            onConnected: () => {
              Deferred.doneUnsafe(connected, Exit.succeed(undefined));
            },
          }).pipe(Effect.provide(makeRelayNodeTestContext(legacy.url, tempDir)));
          if (nodeHandle === undefined) {
            return yield* Effect.die(new Error("Expected relay node handle"));
          }
          yield* Deferred.await(connected).pipe(Effect.timeout("5 seconds"));

          const identity = RelayNodeClient.loadOrCreateRelayIdentity(tempDir, "desk-node");
          const relayGraceFetch = createRelayGraceFetch(
            {
              relayUrl: legacy.url,
              nodeId: identity.nodeId,
              e2eeKey: identity.e2eeKey,
            },
            toGraceFetch(),
          );
          const res = yield* Effect.promise(() => relayGraceFetch("/legacy-large-ack/bin")).pipe(
            Effect.timeout("15 seconds"),
          );
          expect(res.status).toBe(200);
          const bytes = new Uint8Array(yield* Effect.promise(() => res.arrayBuffer!()));
          expect(Buffer.compare(Buffer.from(bytes), Buffer.from(expectedBin))).toBe(0);
          expect(legacy.stats.maxFramePayloadBytes).toBeGreaterThan(LEGACY_CHUNK_BYTES);
          expect(legacy.stats.maxFramePayloadBytes).toBeLessThanOrEqual(
            512 * 1024 + RELAY_CRYPTO_OVERHEAD_BYTES,
          );
          expect(legacy.stats.acksSent).toBeGreaterThan(0);
          expect(legacy.stats.nodeClosed).toBe(0);
          expect(nodeHandle.isConnected()).toBe(true);
        }).pipe(Effect.provide(BunServices.layer)),
      ),
  );

  it.live(
    "ignores large-frame capability without http_ack and keeps the legacy 128 KB fallback",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-relay-large-only-" });
          const legacy = yield* Effect.acquireRelease(
            Effect.sync(() =>
              startLegacyRelayServer({ features: [RELAY_FEATURE_LARGE_FRAMES], sendAcks: false }),
            ),
            (started) => Effect.promise(() => started.server.stop(true)),
          );
          const expectedBin = makeDeterministicBytes(1_500_000);
          const handler = async (request: Request): Promise<Response> => {
            const url = new URL(request.url);
            if (url.pathname === "/legacy-large/bin") {
              return new Response(expectedBin, {
                status: 200,
                headers: { "content-type": "application/octet-stream" },
              });
            }
            return new Response("not found", { status: 404 });
          };
          const connected = yield* Deferred.make<void>();
          const nodeHandle = yield* RelayNodeClient.acquireWithHandler({
            handler,
            onConnected: () => {
              Deferred.doneUnsafe(connected, Exit.succeed(undefined));
            },
          }).pipe(Effect.provide(makeRelayNodeTestContext(legacy.url, tempDir)));
          if (nodeHandle === undefined) {
            return yield* Effect.die(new Error("Expected relay node handle"));
          }
          yield* Deferred.await(connected).pipe(Effect.timeout("5 seconds"));

          const identity = RelayNodeClient.loadOrCreateRelayIdentity(tempDir, "desk-node");
          const relayConfig = {
            relayUrl: legacy.url,
            nodeId: identity.nodeId,
            e2eeKey: identity.e2eeKey,
          };
          const relayGraceFetch = createRelayGraceFetch(relayConfig, toGraceFetch());
          const res = yield* Effect.promise(() => relayGraceFetch("/legacy-large/bin")).pipe(
            Effect.timeout("15 seconds"),
          );
          expect(res.status).toBe(200);
          const bytes = new Uint8Array(yield* Effect.promise(() => res.arrayBuffer!()));
          expect(Buffer.compare(Buffer.from(bytes), Buffer.from(expectedBin))).toBe(0);
          expect(legacy.stats.maxFramePayloadBytes).toBeLessThanOrEqual(
            LEGACY_CHUNK_BYTES + RELAY_CRYPTO_OVERHEAD_BYTES,
          );
          expect(legacy.stats.frameCount).toBeGreaterThan(10);
          expect(legacy.stats.acksSent).toBe(0);
          expect(legacy.stats.nodeClosed).toBe(0);
          expect(nodeHandle.isConnected()).toBe(true);
        }).pipe(Effect.provide(BunServices.layer)),
      ),
  );

  it.live(
    "rejects duplicate request ids and oversized request frames without disturbing active requests",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-relay-dup-req-" });
          const dupStarted = yield* Deferred.make<void>();
          const dupAborted = yield* Deferred.make<void>();
          const duplicateRejected = yield* Deferred.make<void>();
          const oversizedRejected = yield* Deferred.make<void>();
          const oversizedJsonRejected = yield* Deferred.make<void>();
          const malformedRejected = yield* Deferred.make<void>();
          let dupCalls = 0;

          const legacy = yield* Effect.acquireRelease(
            Effect.sync(() =>
              startLegacyRelayServer({
                onControlMessage: (raw) => {
                  let parsed: unknown;
                  try {
                    parsed = JSON.parse(raw) as unknown;
                  } catch {
                    return;
                  }
                  if (typeof parsed !== "object" || parsed === null) return;
                  const record = parsed as Record<string, unknown>;
                  if (record.type !== "http_err") return;
                  if (record.reqId === "dup-req" && record.message === "duplicate_request") {
                    Deferred.doneUnsafe(duplicateRejected, Exit.succeed(undefined));
                  }
                  if (
                    record.reqId === "oversized-req" &&
                    record.message === "oversized_request_frame"
                  ) {
                    Deferred.doneUnsafe(oversizedRejected, Exit.succeed(undefined));
                  }
                  if (
                    record.reqId === "oversized-json" &&
                    record.message === "oversized_request_frame"
                  ) {
                    Deferred.doneUnsafe(oversizedJsonRejected, Exit.succeed(undefined));
                  }
                  if (record.reqId === "malformed-req" && record.message === "decryption_failed") {
                    Deferred.doneUnsafe(malformedRejected, Exit.succeed(undefined));
                  }
                },
              }),
            ),
            (started) => Effect.promise(() => started.server.stop(true)),
          );

          const handler = async (request: Request): Promise<Response> => {
            const url = new URL(request.url);
            if (url.pathname === "/dup") {
              dupCalls += 1;
              Deferred.doneUnsafe(dupStarted, Exit.succeed(undefined));
              request.signal.addEventListener(
                "abort",
                () => {
                  Deferred.doneUnsafe(dupAborted, Exit.succeed(undefined));
                },
                { once: true },
              );
              const body = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new Uint8Array([1, 2, 3]));
                },
                cancel() {},
              });
              return new Response(body, {
                status: 200,
                headers: { "content-type": "application/octet-stream" },
              });
            }
            if (url.pathname === "/health") {
              return new Response("ok", {
                status: 200,
                headers: { "content-type": "text/plain" },
              });
            }
            return new Response("not found", { status: 404 });
          };

          const connected = yield* Deferred.make<void>();
          const nodeHandle = yield* RelayNodeClient.acquireWithHandler({
            handler,
            onConnected: () => {
              Deferred.doneUnsafe(connected, Exit.succeed(undefined));
            },
          }).pipe(Effect.provide(makeRelayNodeTestContext(legacy.url, tempDir)));
          if (nodeHandle === undefined) {
            return yield* Effect.die(new Error("Expected relay node handle"));
          }
          yield* Deferred.await(connected).pipe(Effect.timeout("5 seconds"));

          const identity = RelayNodeClient.loadOrCreateRelayIdentity(tempDir, "desk-node");
          const relayConfig = {
            relayUrl: legacy.url,
            nodeId: identity.nodeId,
            e2eeKey: identity.e2eeKey,
          };
          const relayGraceFetch = createRelayGraceFetch(relayConfig, toGraceFetch());
          const makeRequestFrame = (reqId: string, path: string): Uint8Array =>
            encodeRelayBinaryFrame(
              BIN_OP_HTTP_REQ,
              reqId,
              encryptRelayFrame(
                identity.keys.encKey,
                utf8Encode(JSON.stringify({ method: "GET", path, headers: {} })),
                "req",
              ),
            );

          legacy.sendToNode(makeRequestFrame("dup-req", "/dup"));
          yield* Deferred.await(dupStarted).pipe(Effect.timeout("5 seconds"));
          legacy.sendToNode(makeRequestFrame("dup-req", "/dup"));
          yield* Deferred.await(duplicateRejected).pipe(Effect.timeout("5 seconds"));
          expect(dupCalls).toBe(1);

          legacy.sendToNode(
            encodeRelayBinaryFrame(
              BIN_OP_HTTP_REQ,
              "oversized-req",
              new Uint8Array(RelayNodeClient.MAX_RELAY_REQUEST_FRAME_BYTES + 1),
            ),
          );
          yield* Deferred.await(oversizedRejected).pipe(Effect.timeout("5 seconds"));

          const oversizedBase64Chars =
            Math.ceil(RelayNodeClient.MAX_RELAY_REQUEST_FRAME_BYTES / 3) * 4;
          legacy.sendToNode(
            JSON.stringify({
              type: "http_req",
              reqId: "oversized-json",
              payloadBase64: "A".repeat(oversizedBase64Chars + 1),
            }),
          );
          yield* Deferred.await(oversizedJsonRejected).pipe(Effect.timeout("5 seconds"));

          legacy.sendToNode(
            encodeRelayBinaryFrame(BIN_OP_HTTP_REQ, "malformed-req", new Uint8Array([1, 2, 3, 4])),
          );
          yield* Deferred.await(malformedRejected).pipe(Effect.timeout("5 seconds"));
          // Malformed acks and unknown control messages are ignored without disturbing the node.
          legacy.sendToNode(
            JSON.stringify({ type: "http_ack", reqId: "missing-req", frames: 1e9, seq: 1e9 }),
          );
          legacy.sendToNode(JSON.stringify({ type: "http_ack", reqId: "dup-req", seq: "bad" }));
          legacy.sendToNode(JSON.stringify({ type: "http_ack", reqId: 42, frames: null }));
          legacy.sendToNode(JSON.stringify({ type: "unknown_control", reqId: "dup-req" }));

          legacy.sendToNode(JSON.stringify({ type: "http_cancel", reqId: "dup-req" }));
          yield* Deferred.await(dupAborted).pipe(Effect.timeout("5 seconds"));

          const health = yield* Effect.promise(() => relayGraceFetch("/health")).pipe(
            Effect.timeout("5 seconds"),
          );
          expect(health.status).toBe(200);
          expect(yield* Effect.promise(() => health.text())).toBe("ok");
          expect(dupCalls).toBe(1);
          expect(legacy.stats.nodeClosed).toBe(0);
          expect(nodeHandle.isConnected()).toBe(true);
        }).pipe(Effect.provide(BunServices.layer)),
      ),
  );

  it.live(
    "serves legacy 128 KB window-16 relay nodes through the new relay for grace and web adapters",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-relay-legacy-node-" });
          const { relayUrl } = yield* startTestRelayServer;
          const expectedBin = makeDeterministicBytes(4 * 1024 * 1024);
          const identity = RelayNodeClient.loadOrCreateRelayIdentity(tempDir, "legacy-node");
          const capabilities = yield* Deferred.make<void>();
          let closedEvents = 0;

          const handler = async (request: Request): Promise<Response> => {
            const url = new URL(request.url);
            if (url.pathname === "/legacy-node/bin") {
              return new Response(expectedBin, {
                status: 200,
                headers: {
                  "content-type": "application/octet-stream",
                  "content-length": String(expectedBin.byteLength),
                },
              });
            }
            return new Response("not found", { status: 404 });
          };

          const legacyNode = yield* Effect.acquireRelease(
            Effect.sync(() =>
              startLegacyNodeClient({
                relayUrl,
                identity,
                handler,
                onCapabilities: (features) => {
                  if (features.includes(RELAY_FEATURE_HTTP_ACK)) {
                    Deferred.doneUnsafe(capabilities, Exit.succeed(undefined));
                  }
                },
                onClosed: () => {
                  closedEvents += 1;
                },
              }),
            ),
            (started) => Effect.sync(() => started.close()),
          );
          yield* Deferred.await(capabilities).pipe(Effect.timeout("5 seconds"));
          expect(legacyNode.stats.capabilities).toContain(RELAY_FEATURE_HTTP_ACK);
          expect(legacyNode.stats.capabilities).toContain(RELAY_FEATURE_HTTP_ACK_SEQ);
          expect(legacyNode.stats.capabilities).toContain(RELAY_FEATURE_LARGE_FRAMES);

          const relayConfig = {
            relayUrl,
            nodeId: identity.nodeId,
            e2eeKey: identity.e2eeKey,
          };
          const relayGraceFetch = createRelayGraceFetch(relayConfig, toGraceFetch());
          const relayWebFetch = createRelayWebFetch(relayConfig, fetch);

          const graceRes = yield* Effect.promise(() => relayGraceFetch("/legacy-node/bin")).pipe(
            Effect.timeout("15 seconds"),
          );
          expect(graceRes.status).toBe(200);
          const graceBytes = new Uint8Array(yield* Effect.promise(() => graceRes.arrayBuffer!()));
          expect(Buffer.compare(Buffer.from(graceBytes), Buffer.from(expectedBin))).toBe(0);

          const webRes = yield* Effect.promise(() =>
            relayWebFetch(`https://grace-relay.local/${identity.nodeId}/legacy-node/bin`, {}),
          ).pipe(Effect.timeout("15 seconds"));
          expect(webRes.status).toBe(200);
          const webBytes = new Uint8Array(yield* Effect.promise(() => webRes.arrayBuffer()));
          expect(Buffer.compare(Buffer.from(webBytes), Buffer.from(expectedBin))).toBe(0);

          expect(legacyNode.stats.maxChunkSentBytes).toBe(LEGACY_CHUNK_BYTES);
          expect(legacyNode.stats.ackMessages).toBeGreaterThan(0);
          expect(legacyNode.stats.ackedFrames).toBe(legacyNode.stats.ackMessages * 4);
          expect(legacyNode.stats.closed).toBe(0);
          expect(closedEvents).toBe(0);
          const statusRes = yield* Effect.promise(() =>
            fetch(`${relayUrl}/api/relay/status/${encodeURIComponent(identity.nodeId)}`, {
              headers: { [RELAY_HEADER_CLIENT_AUTH]: identity.keys.clientAuthProof },
            }),
          );
          expect(statusRes.status).toBe(200);
          expect(
            ((yield* Effect.promise(() => statusRes.json())) as { online: boolean }).online,
          ).toBe(true);
        }).pipe(Effect.provide(BunServices.layer)),
      ),
  );

  // Loopback OS/Bun socket buffers absorb more bytes than a real WAN path, so this
  // proves bounded backpressure and byte-exactness rather than WAN latency behavior.
  it.live(
    "backpressures a slow loopback reader while a concurrent fast client stays byte-exact",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-relay-slow-reader-" });
          const { relayUrl } = yield* startTestRelayServer;
          const totalBytes = 24 * 1024 * 1024;
          const expected = makeDeterministicBytes(totalBytes);
          let slowProducedBytes = 0;
          let streamCancels = 0;

          const handler = async (request: Request): Promise<Response> => {
            const url = new URL(request.url);
            if (url.pathname === "/bp/slow" || url.pathname === "/bp/fast") {
              let offset = 0;
              const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (offset >= totalBytes) {
                    controller.close();
                    return;
                  }
                  const end = Math.min(offset + 200_000, totalBytes);
                  if (url.pathname === "/bp/slow") {
                    slowProducedBytes = Math.max(slowProducedBytes, end);
                  }
                  controller.enqueue(expected.subarray(offset, end));
                  offset = end;
                },
                cancel() {
                  streamCancels += 1;
                },
              });
              return new Response(body, {
                status: 200,
                headers: {
                  "content-type": "application/octet-stream",
                  "content-length": String(totalBytes),
                },
              });
            }
            return new Response("not found", { status: 404 });
          };

          const connected = yield* Deferred.make<void>();
          const nodeHandle = yield* RelayNodeClient.acquireWithHandler({
            handler,
            onConnected: () => {
              Deferred.doneUnsafe(connected, Exit.succeed(undefined));
            },
          }).pipe(Effect.provide(makeRelayNodeTestContext(relayUrl, tempDir)));
          if (nodeHandle === undefined) {
            return yield* Effect.die(new Error("Expected relay node handle"));
          }
          yield* Deferred.await(connected).pipe(Effect.timeout("5 seconds"));

          const identity = RelayNodeClient.loadOrCreateRelayIdentity(tempDir, "desk-node");
          const relayConfig = {
            relayUrl,
            nodeId: identity.nodeId,
            e2eeKey: identity.e2eeKey,
          };

          let releaseSlow: (() => void) | undefined;
          const slowGate = new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
          let throttlePaused = false;
          const throttledBaseFetch = async (input: string, init?: Record<string, unknown>) => {
            const res = await fetch(input, init as RequestInit);
            if (!input.includes("/api/relay/tunnel/") || res.body === null) {
              return res;
            }
            const source = res.body.getReader();
            const stream = new ReadableStream<Uint8Array>({
              async pull(controller) {
                if (throttlePaused) await slowGate;
                const next = await source.read();
                if (next.done) {
                  controller.close();
                  return;
                }
                controller.enqueue(next.value);
              },
              async cancel(reason) {
                await source.cancel(reason).catch(() => {});
              },
            });
            return new Response(stream, { status: res.status, headers: res.headers });
          };
          const slowWebFetch = createRelayWebFetch(
            relayConfig,
            throttledBaseFetch as unknown as typeof fetch,
          );
          const fastGraceFetch = createRelayGraceFetch(relayConfig, toGraceFetch());

          try {
            const slowRes = yield* Effect.promise(() =>
              slowWebFetch(`https://grace-relay.local/${identity.nodeId}/bp/slow`, {}),
            ).pipe(Effect.timeout("10 seconds"));
            expect(slowRes.status).toBe(200);
            const slowBody = slowRes.body;
            if (slowBody === null) {
              return yield* Effect.die(new Error("Expected streaming response body"));
            }
            const slowReader = slowBody.getReader();
            const firstChunk = yield* Effect.promise(() => slowReader.read());
            expect(firstChunk.done).toBe(false);
            throttlePaused = true;

            // The fast transfer completes while the slow reader stays stalled,
            // giving backpressure time to propagate without a wall-clock sleep.
            const fastRes = yield* Effect.promise(() => fastGraceFetch("/bp/fast")).pipe(
              Effect.timeout("10 seconds"),
            );
            expect(fastRes.status).toBe(200);
            const fastBytes = new Uint8Array(yield* Effect.promise(() => fastRes.arrayBuffer!()));
            expect(Buffer.compare(Buffer.from(fastBytes), Buffer.from(expected))).toBe(0);
            expect(slowProducedBytes).toBeGreaterThan(0);
            expect(slowProducedBytes).toBeLessThan(totalBytes);
            // Relay queue (8 MB) plus flow window (2 MB) plus loopback socket
            // buffering must stall well before the full 24 MB body is produced.
            expect(slowProducedBytes).toBeLessThanOrEqual(16 * 1024 * 1024);

            releaseSlow?.();
            const slowChunks: Array<Uint8Array> = [];
            if (!firstChunk.done) slowChunks.push(firstChunk.value);
            for (;;) {
              const next = yield* Effect.promise(() => slowReader.read());
              if (next.done) break;
              slowChunks.push(next.value);
            }
            const combined = new Uint8Array(totalBytes);
            let offset = 0;
            for (const chunk of slowChunks) {
              combined.set(chunk, offset);
              offset += chunk.byteLength;
            }
            expect(offset).toBe(totalBytes);
            expect(Buffer.compare(Buffer.from(combined), Buffer.from(expected))).toBe(0);
            expect(streamCancels).toBe(0);
            expect(nodeHandle.isConnected()).toBe(true);
          } finally {
            releaseSlow?.();
          }
        }).pipe(Effect.provide(BunServices.layer)),
      ),
  );

  it.live("cancels a stalled slow reader cleanly and releases its backpressured tunnel", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-relay-stall-cancel-" });
        const { relayUrl } = yield* startTestRelayServer;
        const totalBytes = 24 * 1024 * 1024;
        const expected = makeDeterministicBytes(totalBytes);
        const slowAborted = yield* Deferred.make<void>();
        const slowCanceled = yield* Deferred.make<void>();
        let producedBytes = 0;
        let streamCancels = 0;

        const handler = async (request: Request): Promise<Response> => {
          const url = new URL(request.url);
          if (url.pathname === "/stall/slow" || url.pathname === "/stall/fast") {
            if (url.pathname === "/stall/slow") {
              request.signal.addEventListener(
                "abort",
                () => {
                  Deferred.doneUnsafe(slowAborted, Exit.succeed(undefined));
                },
                { once: true },
              );
            }
            let offset = 0;
            const body = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (offset >= totalBytes) {
                  controller.close();
                  return;
                }
                const end = Math.min(offset + 200_000, totalBytes);
                if (url.pathname === "/stall/slow") {
                  producedBytes = Math.max(producedBytes, end);
                }
                controller.enqueue(expected.subarray(offset, end));
                offset = end;
              },
              cancel() {
                if (url.pathname === "/stall/slow") {
                  streamCancels += 1;
                  Deferred.doneUnsafe(slowCanceled, Exit.succeed(undefined));
                }
              },
            });
            return new Response(body, {
              status: 200,
              headers: {
                "content-type": "application/octet-stream",
                "content-length": String(totalBytes),
              },
            });
          }
          if (url.pathname === "/stall/health") {
            return new Response("ok", {
              status: 200,
              headers: { "content-type": "text/plain" },
            });
          }
          return new Response("not found", { status: 404 });
        };

        const connected = yield* Deferred.make<void>();
        const nodeHandle = yield* RelayNodeClient.acquireWithHandler({
          handler,
          onConnected: () => {
            Deferred.doneUnsafe(connected, Exit.succeed(undefined));
          },
        }).pipe(Effect.provide(makeRelayNodeTestContext(relayUrl, tempDir)));
        if (nodeHandle === undefined) {
          return yield* Effect.die(new Error("Expected relay node handle"));
        }
        yield* Deferred.await(connected).pipe(Effect.timeout("5 seconds"));

        const identity = RelayNodeClient.loadOrCreateRelayIdentity(tempDir, "desk-node");
        const relayConfig = {
          relayUrl,
          nodeId: identity.nodeId,
          e2eeKey: identity.e2eeKey,
        };

        let releaseSlow: (() => void) | undefined;
        const slowGate = new Promise<void>((resolve) => {
          releaseSlow = resolve;
        });
        let throttlePaused = false;
        const throttledBaseFetch = async (input: string, init?: Record<string, unknown>) => {
          const res = await fetch(input, init as RequestInit);
          if (!input.includes("/api/relay/tunnel/") || res.body === null) {
            return res;
          }
          const source = res.body.getReader();
          const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (throttlePaused) await slowGate;
              const next = await source.read();
              if (next.done) {
                controller.close();
                return;
              }
              controller.enqueue(next.value);
            },
            async cancel(reason) {
              await source.cancel(reason).catch(() => {});
            },
          });
          return new Response(stream, { status: res.status, headers: res.headers });
        };
        const slowWebFetch = createRelayWebFetch(
          relayConfig,
          throttledBaseFetch as unknown as typeof fetch,
        );
        const fastGraceFetch = createRelayGraceFetch(relayConfig, toGraceFetch());

        try {
          const slowRes = yield* Effect.promise(() =>
            slowWebFetch(`https://grace-relay.local/${identity.nodeId}/stall/slow`, {}),
          ).pipe(Effect.timeout("10 seconds"));
          expect(slowRes.status).toBe(200);
          const slowBody = slowRes.body;
          if (slowBody === null) {
            return yield* Effect.die(new Error("Expected streaming response body"));
          }
          const slowReader = slowBody.getReader();
          const firstChunk = yield* Effect.promise(() => slowReader.read());
          expect(firstChunk.done).toBe(false);
          throttlePaused = true;

          const fastRes = yield* Effect.promise(() => fastGraceFetch("/stall/fast")).pipe(
            Effect.timeout("10 seconds"),
          );
          expect(fastRes.status).toBe(200);
          const fastBytes = new Uint8Array(yield* Effect.promise(() => fastRes.arrayBuffer!()));
          expect(Buffer.compare(Buffer.from(fastBytes), Buffer.from(expected))).toBe(0);
          expect(producedBytes).toBeGreaterThan(0);
          expect(producedBytes).toBeLessThan(totalBytes);
          expect(producedBytes).toBeLessThanOrEqual(16 * 1024 * 1024);

          const cancelPromise = slowReader.cancel("stalled_reader");
          releaseSlow?.();
          yield* Effect.promise(() => cancelPromise);
          yield* Deferred.await(slowAborted).pipe(Effect.timeout("5 seconds"));
          yield* Deferred.await(slowCanceled).pipe(Effect.timeout("5 seconds"));
          const producedAtCancel = producedBytes;
          expect(streamCancels).toBe(1);

          const health = yield* Effect.promise(() => fastGraceFetch("/stall/health")).pipe(
            Effect.timeout("5 seconds"),
          );
          expect(health.status).toBe(200);
          expect(yield* Effect.promise(() => health.text())).toBe("ok");
          expect(producedBytes).toBe(producedAtCancel);
          expect(nodeHandle.isConnected()).toBe(true);
        } finally {
          releaseSlow?.();
        }
      }).pipe(Effect.provide(BunServices.layer)),
    ),
  );

  it.live(
    "cancels relayed streams and aborts node handlers on client abort and reader cancel",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-relay-cancel-" });
          const { relayUrl } = yield* startTestRelayServer;
          const firstChunkBytes = makeDeterministicBytes(200_000);
          const abortHandled = yield* Deferred.make<void>();
          const dropAborted = yield* Deferred.make<void>();
          const dropCanceled = yield* Deferred.make<void>();

          const streamResponse = (request: Request, onCancel?: () => void): Response => {
            let sentFirst = false;
            const body = new ReadableStream<Uint8Array>({
              pull(controller) {
                if (!sentFirst) {
                  sentFirst = true;
                  controller.enqueue(firstChunkBytes);
                  return;
                }
                return new Promise<void>((resolve) => {
                  if (request.signal.aborted) {
                    resolve();
                    return;
                  }
                  request.signal.addEventListener("abort", () => resolve(), { once: true });
                });
              },
              cancel() {
                onCancel?.();
              },
            });
            return new Response(body, {
              status: 200,
              headers: { "content-type": "application/octet-stream" },
            });
          };

          const handler = async (request: Request): Promise<Response> => {
            const url = new URL(request.url);
            if (url.pathname === "/cancel/abort") {
              request.signal.addEventListener(
                "abort",
                () => {
                  Deferred.doneUnsafe(abortHandled, Exit.succeed(undefined));
                },
                { once: true },
              );
              return streamResponse(request);
            }
            if (url.pathname === "/cancel/drop") {
              request.signal.addEventListener(
                "abort",
                () => {
                  Deferred.doneUnsafe(dropAborted, Exit.succeed(undefined));
                },
                { once: true },
              );
              return streamResponse(request, () => {
                Deferred.doneUnsafe(dropCanceled, Exit.succeed(undefined));
              });
            }
            if (url.pathname === "/cancel/health") {
              return new Response("healthy", {
                status: 200,
                headers: { "content-type": "text/plain" },
              });
            }
            return new Response("not found", { status: 404 });
          };

          const connected = yield* Deferred.make<void>();
          const nodeHandle = yield* RelayNodeClient.acquireWithHandler({
            handler,
            onConnected: () => {
              Deferred.doneUnsafe(connected, Exit.succeed(undefined));
            },
          }).pipe(Effect.provide(makeRelayNodeTestContext(relayUrl, tempDir)));
          if (nodeHandle === undefined) {
            return yield* Effect.die(new Error("Expected relay node handle"));
          }
          yield* Deferred.await(connected).pipe(Effect.timeout("5 seconds"));

          const identity = RelayNodeClient.loadOrCreateRelayIdentity(tempDir, "desk-node");
          const relayConfig = {
            relayUrl,
            nodeId: identity.nodeId,
            e2eeKey: identity.e2eeKey,
          };
          const relayWebFetch = createRelayWebFetch(relayConfig, fetch);
          const relayGraceFetch = createRelayGraceFetch(relayConfig, toGraceFetch());
          const virtualBase = `https://grace-relay.local/${identity.nodeId}`;

          const abortController = createAbortController();
          const abortedRes = yield* Effect.promise(() =>
            relayWebFetch(`${virtualBase}/cancel/abort`, { signal: abortController.signal }),
          ).pipe(Effect.timeout("5 seconds"));
          const abortedBody = abortedRes.body;
          if (abortedBody === null) {
            return yield* Effect.die(new Error("Expected streaming response body"));
          }
          const abortedReader = abortedBody.getReader();
          const abortedFirst = yield* Effect.promise(() => abortedReader.read());
          expect(abortedFirst.done).toBe(false);
          abortController.abort();
          yield* Effect.promise(() => abortedReader.cancel().catch(() => {}));
          yield* Deferred.await(abortHandled).pipe(Effect.timeout("5 seconds"));

          const cancelRes = yield* Effect.promise(() =>
            relayWebFetch(`${virtualBase}/cancel/drop`, {}),
          ).pipe(Effect.timeout("5 seconds"));
          const cancelBody = cancelRes.body;
          if (cancelBody === null) {
            return yield* Effect.die(new Error("Expected streaming response body"));
          }
          const cancelReader = cancelBody.getReader();
          const cancelFirst = yield* Effect.promise(() => cancelReader.read());
          expect(cancelFirst.done).toBe(false);
          yield* Effect.promise(() => cancelReader.cancel("test_cancel"));
          yield* Deferred.await(dropAborted).pipe(Effect.timeout("5 seconds"));
          yield* Deferred.await(dropCanceled).pipe(Effect.timeout("5 seconds"));

          const healthWeb = yield* Effect.promise(() =>
            relayWebFetch(`${virtualBase}/cancel/health`, {}),
          ).pipe(Effect.timeout("5 seconds"));
          expect(healthWeb.status).toBe(200);
          expect(yield* Effect.promise(() => healthWeb.text())).toBe("healthy");
          const healthGrace = yield* Effect.promise(() => relayGraceFetch("/cancel/health")).pipe(
            Effect.timeout("5 seconds"),
          );
          expect(healthGrace.status).toBe(200);
          expect(yield* Effect.promise(() => healthGrace.text())).toBe("healthy");
          expect(nodeHandle.isConnected()).toBe(true);
        }).pipe(Effect.provide(BunServices.layer)),
      ),
  );
});

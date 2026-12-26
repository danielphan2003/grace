// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off -- Relay tests inspect relay-key.json POSIX permissions and execute client-runtime fetch adapters against the ephemeral local relay server.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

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
  base64UrlToBytes,
  bytesToBase64Url,
  decryptRelayFrame,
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
import * as Sqlite from "../persistence/Sqlite.ts";
import * as FlacParser from "../scanner/FlacParser.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import { FIXTURES_TRACKS_DIR, testHttpLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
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
});

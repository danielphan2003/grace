// @effect-diagnostics globalFetchInEffect:off -- RPC tests exercise the real loopback Bun HTTP/WebSocket server and ticket endpoint.
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as BunSocket from "@effect/platform-bun/BunSocket";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import {
  decodeWsTicketResponse,
  GraceWsRpcGroup,
  TrackId,
  type WsServerMessage,
} from "@grace/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import * as LibraryStore from "../library/LibraryStore.ts";
import * as Main from "../Main.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import { makeTestConfigLayer, makeTestHttpLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";

type WebHandler = Pick<ReturnType<typeof HttpRouter.toWebHandler>, "handler">;

type RpcClientInstance = RpcClient.FromGroup<typeof GraceWsRpcGroup, RpcClientError>;

const adminHeaders = {
  "remote-user": "danie",
  "remote-name": "Daniel",
  "remote-groups": "admins",
};

const memberHeaders = {
  "remote-user": "katt",
  "remote-name": "Katt",
  "remote-groups": "music",
};

const webRequest = (
  webHandler: WebHandler,
  path: string,
  init?: RequestInit,
): Effect.Effect<Response> =>
  Effect.promise(() =>
    webHandler.handler(new Request(`http://grace.local${path}`, init), undefined as never),
  );

const responseJson = (response: Response): Effect.Effect<unknown> =>
  Effect.promise(() => response.json());

const withRpcClient = <A, E>(
  port: number,
  options: {
    readonly headers?: Readonly<Record<string, string>>;
    readonly query?: string;
  },
  use: (client: RpcClientInstance) => Effect.Effect<A, E, Scope.Scope>,
): Effect.Effect<A, E, Scope.Scope> => {
  const url = `ws://127.0.0.1:${port}/api/rpc${options.query ?? ""}`;
  const protocolLayer = RpcClient.layerProtocolSocket({ pingInterval: "1 minute" }).pipe(
    Layer.provide(
      BunSocket.layerWebSocket(
        url,
        options.headers === undefined ? undefined : { headers: options.headers },
      ),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );
  return Effect.gen(function* () {
    const client = yield* RpcClient.make(GraceWsRpcGroup);
    return yield* use(client);
  }).pipe(Effect.provide(protocolLayer));
};

const startRpcServer = (options?: Parameters<typeof makeTestConfigLayer>[0]) =>
  Effect.gen(function* () {
    const serverLayer = HttpRouter.serve(Main.router, { disableLogger: true }).pipe(
      Layer.provideMerge(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })),
      Layer.provideMerge(
        Sqlite.makeLayer(
          { open: (sqliteOptions) => SqliteClient.make(sqliteOptions) },
          { filename: ":memory:", backgroundMaintenance: false },
        ),
      ),
      Layer.provideMerge(Reactivity.layer),
      Layer.provideMerge(makeTestConfigLayer(options)),
      Layer.provideMerge(BunServices.layer),
    );
    const ctx = yield* Layer.build(serverLayer);
    const httpServer = yield* Effect.service(HttpServer.HttpServer).pipe(Effect.provide(ctx));
    const store = yield* Effect.service(LibraryStore.LibraryStore).pipe(Effect.provide(ctx));
    const scanner = yield* Effect.service(LibraryScanner.LibraryScanner).pipe(Effect.provide(ctx));
    const hub = yield* Effect.service(SyncHub.SyncHub).pipe(Effect.provide(ctx));
    const address = httpServer.address;
    if (address._tag !== "InetAddressV4" && address._tag !== "InetAddressV6") {
      return yield* Effect.die(new Error(`Expected Inet address, got ${address._tag}`));
    }
    return { port: address.port, store, scanner, hub };
  });

describe("GraceWsRpcGroup over /api/rpc", () => {
  it.effect("authenticates /api/rpc with tickets and rejects non-upgrade requests", () =>
    Effect.acquireUseRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          makeTestHttpLayer({ trustProxyAuth: true, devUser: Option.none() }),
        ),
      ),
      (webHandler) =>
        Effect.gen(function* () {
          const unauthenticated = yield* webRequest(webHandler, "/api/rpc");
          expect(unauthenticated.status).toBe(401);
          expect(yield* responseJson(unauthenticated)).toEqual({ error: "unauthorized" });

          const authenticatedNoUpgrade = yield* webRequest(webHandler, "/api/rpc", {
            headers: adminHeaders,
          });
          expect(authenticatedNoUpgrade.status).toBe(426);
          expect(yield* responseJson(authenticatedNoUpgrade)).toEqual({
            error: "websocket upgrade required",
          });

          const ticketRes = yield* webRequest(webHandler, "/api/auth/ws-ticket", {
            method: "POST",
            headers: adminHeaders,
          });
          expect(ticketRes.status).toBe(200);
          const ticket = yield* decodeWsTicketResponse(yield* responseJson(ticketRes));
          const ticketPath = `/api/rpc?ticket=${encodeURIComponent(ticket.ticket)}`;

          const malformedUpgradeHeaders = [
            {},
            { Upgrade: "websocket" },
            { Upgrade: "websocket", Connection: "Upgrade" },
            {
              Upgrade: "websocket",
              Connection: "keep-alive",
              "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            },
          ] as const;
          for (const headers of malformedUpgradeHeaders) {
            const malformed = yield* webRequest(webHandler, ticketPath, { headers });
            expect(malformed.status).toBe(426);
            expect(yield* responseJson(malformed)).toEqual({
              error: "websocket upgrade required",
            });
          }

          const validUpgradeHeaders = {
            Upgrade: "websocket",
            Connection: "keep-alive, Upgrade",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          };
          const upgradeUnavailable = yield* webRequest(webHandler, ticketPath, {
            headers: validUpgradeHeaders,
          });
          expect(upgradeUnavailable.status).toBe(426);
          expect(yield* responseJson(upgradeUnavailable)).toEqual({
            error: "websocket upgrade required",
          });

          const replay = yield* webRequest(webHandler, ticketPath, {
            headers: validUpgradeHeaders,
          });
          expect(replay.status).toBe(401);
        }),
      (webHandler) => Effect.promise(() => webHandler.dispose()),
    ),
  );

  it.live("serves RPC calls and maps domain errors", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startRpcServer();
        yield* server.scanner.scanNow();
        const tracks = yield* server.store.searchTracks("Grace");
        const trackId = tracks[0]?.id ?? TrackId.make("trk_missing");

        yield* withRpcClient(server.port, { headers: adminHeaders }, (client) =>
          Effect.gen(function* () {
            const stats = yield* client["library.stats"](undefined);
            expect(stats.trackCount).toBeGreaterThanOrEqual(2);

            const search = yield* client["library.search"]({ query: "Grace" });
            expect(search.tracks).toHaveLength(1);
            const foundId = search.tracks[0]?.id ?? trackId;

            const memory = yield* client["memories.create"]({
              recognizedTitle: "Grace Note",
              recognizedArtist: "Erid Ensemble",
              placeLabel: "RPC test",
            });
            expect(memory.recognizedTitle).toBe("Grace Note");
            const memories = yield* client["memories.list"](undefined);
            expect(memories.memories.some((entry) => entry.id === memory.id)).toBe(true);
            yield* client["memories.delete"]({ id: memory.id });
            const missingMemory = yield* client["memories.delete"]({ id: memory.id }).pipe(
              Effect.map(() => null),
              Effect.catchTags({
                GraceRpcNotFoundError: (error) => Effect.succeed(error),
              }),
            );
            expect(missingMemory?._tag).toBe("GraceRpcNotFoundError");
            if (missingMemory?._tag === "GraceRpcNotFoundError") {
              expect(missingMemory.error).toBe("memory not found");
            }

            const missingTrack = yield* client["library.similar"]({
              trackId: TrackId.make("trk_missing"),
            }).pipe(
              Effect.map(() => null),
              Effect.catchTags({
                GraceRpcNotFoundError: (error) => Effect.succeed(error),
              }),
            );
            expect(missingTrack?._tag).toBe("GraceRpcNotFoundError");
            if (missingTrack?._tag === "GraceRpcNotFoundError") {
              expect(missingTrack.error).toBe("track not found");
            }

            const saved = yield* client["playback.putQueue"]({
              trackIds: [foundId],
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
            });
            expect(saved.revision).toBe(1);
            const conflict = yield* client["playback.updateState"]({
              baseRevision: 99,
              currentIndex: 0,
              positionMs: 10,
              isPlaying: true,
            }).pipe(
              Effect.map(() => null),
              Effect.catchTags({
                GraceRpcConflictError: (error) => Effect.succeed(error),
              }),
            );
            expect(conflict?._tag).toBe("GraceRpcConflictError");
            if (conflict?._tag === "GraceRpcConflictError") {
              expect(conflict.error).toBe("queue revision mismatch");
            }
            const updated = yield* client["playback.updateState"]({
              baseRevision: 1,
              currentIndex: 0,
              positionMs: 1234,
              isPlaying: true,
            });
            expect(updated.revision).toBe(2);

            const played = yield* client["playback.recordPlay"]({
              trackId: foundId,
              positionMs: 1000,
            });
            expect(played.playCount).toBe(1);

            const favorites = yield* client["library.setFavorite"]({
              trackId: foundId,
              favorite: true,
            });
            expect("trackIds" in favorites && favorites.trackIds).toContain(foundId);

            const favoriteDelta = yield* client["library.setFavorite"]({
              trackId: foundId,
              favorite: false,
              delta: true,
            });
            expect("trackId" in favoriteDelta && favoriteDelta.trackId).toBe(foundId);
            expect("favorite" in favoriteDelta && favoriteDelta.favorite).toBe(false);
            expect("updatedAtMs" in favoriteDelta && favoriteDelta.updatedAtMs).toBeGreaterThan(0);
            expect("trackIds" in favoriteDelta).toBe(false);

            const providers = yield* client["providers.list"](undefined);
            expect(providers.providers.length).toBeGreaterThan(0);

            const scan = yield* client["library.scan"](undefined);
            expect(scan.scannedFiles).toBeGreaterThanOrEqual(2);

            const badMatch = yield* client["discovery.youtubeMatch"]({
              artist: "Erid",
              title: "   ",
            }).pipe(
              Effect.map(() => null),
              Effect.catchTags({
                GraceRpcBadRequestError: (error) => Effect.succeed(error),
              }),
            );
            expect(badMatch?._tag).toBe("GraceRpcBadRequestError");
            if (badMatch?._tag === "GraceRpcBadRequestError") {
              expect(badMatch.error).toBe("invalid match query");
            }
          }),
        );

        yield* withRpcClient(server.port, { headers: memberHeaders }, (client) =>
          Effect.gen(function* () {
            const forbidden = yield* client["library.scan"](undefined).pipe(
              Effect.map(() => null),
              Effect.catchTags({
                GraceRpcForbiddenError: (error) => Effect.succeed(error),
              }),
            );
            expect(forbidden?._tag).toBe("GraceRpcForbiddenError");
            if (forbidden?._tag === "GraceRpcForbiddenError") {
              expect(forbidden.error).toBe("forbidden");
            }
          }),
        );
      }),
    ),
  );

  it.live("streams Hello and live SyncHub updates through sync.subscribe", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startRpcServer();
        yield* server.scanner.scanNow();
        const tracks = yield* server.store.searchTracks("Grace");
        const trackId = tracks[0]?.id ?? TrackId.make("trk_missing");

        yield* withRpcClient(server.port, { headers: adminHeaders }, (client) =>
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<WsServerMessage>();
            const streamFiber = yield* client["sync.subscribe"](undefined).pipe(
              Stream.runForEach((message) => Queue.offer(queue, message).pipe(Effect.asVoid)),
              Effect.forkScoped,
            );

            const hello = yield* Queue.take(queue).pipe(Effect.timeout("5 seconds"));
            expect(hello._tag).toBe("Hello");
            if (hello._tag === "Hello") {
              expect(hello.user.username).toBe("danie");
              expect(hello.environmentId).toBe(hello.capabilities?.environmentId);
            }

            const favorite = yield* client["library.setFavorite"]({
              trackId,
              favorite: true,
              delta: true,
            });
            expect("trackId" in favorite && favorite.trackId).toBe(trackId);
            const event = yield* Queue.take(queue).pipe(Effect.timeout("5 seconds"));
            expect(event._tag).toBe("FavoriteToggled");
            if (event._tag === "FavoriteToggled") {
              expect(event.trackId).toBe(trackId);
              expect(event.favorite).toBe(true);
              if ("updatedAtMs" in favorite) {
                expect(event.updatedAtMs).toBe(favorite.updatedAtMs);
              }
            }

            yield* Fiber.interrupt(streamFiber);
          }),
        );
      }),
    ),
  );

  it.live(
    "subscribes to SyncHub before reading the snapshot so snapshot-window events are not dropped",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* startRpcServer();
          const snapshotStarted = yield* Deferred.make<void>();
          const releaseSnapshot = yield* Deferred.make<void>();
          const originalGetUserSyncCursor = server.store.getUserSyncCursor;
          Object.assign(server.store, {
            getUserSyncCursor: (userId: Parameters<typeof originalGetUserSyncCursor>[0]) =>
              Deferred.succeed(snapshotStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseSnapshot)),
                Effect.andThen(originalGetUserSyncCursor(userId)),
              ),
          });

          yield* withRpcClient(server.port, { headers: adminHeaders }, (client) =>
            Effect.gen(function* () {
              const queue = yield* Queue.unbounded<WsServerMessage>();
              const streamFiber = yield* client["sync.subscribe"](undefined).pipe(
                Stream.runForEach((message) => Queue.offer(queue, message).pipe(Effect.asVoid)),
                Effect.forkScoped,
              );

              yield* Deferred.await(snapshotStarted).pipe(Effect.timeout("5 seconds"));
              yield* server.hub.publishLibrary(1);
              yield* Deferred.succeed(releaseSnapshot, undefined);

              const hello = yield* Queue.take(queue).pipe(Effect.timeout("5 seconds"));
              expect(hello._tag).toBe("Hello");
              const event = yield* Queue.take(queue).pipe(Effect.timeout("5 seconds"));
              expect(event._tag).toBe("LibraryUpdated");
              if (event._tag === "LibraryUpdated") {
                expect(event.syncCursor).toBe(1);
              }

              yield* Fiber.interrupt(streamFiber);
            }),
          );
        }),
      ),
  );

  it.live("authenticates the /api/rpc WebSocket with a single-use ws ticket", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* startRpcServer({
          trustProxyAuth: true,
          devUser: Option.none(),
        });
        const ticketRes = yield* Effect.tryPromise({
          try: () =>
            fetch(`http://127.0.0.1:${server.port}/api/auth/ws-ticket`, {
              method: "POST",
              headers: adminHeaders,
            }),
          catch: () => "ticket_request_failed" as const,
        });
        expect(ticketRes.status).toBe(200);
        const ticket = yield* decodeWsTicketResponse(yield* Effect.promise(() => ticketRes.json()));

        yield* withRpcClient(
          server.port,
          { query: `?ticket=${encodeURIComponent(ticket.ticket)}` },
          (client) =>
            Effect.gen(function* () {
              const stats = yield* client["library.stats"](undefined);
              expect(stats.trackCount).toBe(0);
            }),
        );

        const replay = yield* Effect.tryPromise({
          try: () =>
            fetch(
              `http://127.0.0.1:${server.port}/api/rpc?ticket=${encodeURIComponent(ticket.ticket)}`,
              {
                headers: {
                  Upgrade: "websocket",
                  Connection: "Upgrade",
                  "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
                },
              },
            ),
          catch: () => "replay_request_failed" as const,
        });
        expect(replay.status).toBe(401);
      }),
    ),
  );
});

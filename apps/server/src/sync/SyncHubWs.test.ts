// @effect-diagnostics anyUnknownInErrorContext:off runEffectInsideEffect:off -- builds shared HTTP server layers whose framework error channels are unknown and forces a synchronous burst so the live WebSocket subscriber queue overflows deterministically.
import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { TrackId } from "@grace/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as LibraryStore from "../library/LibraryStore.ts";
import * as Main from "../Main.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { makeTestConfigLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as SyncHub from "./SyncHub.ts";

describe("SyncHub WebSocket overflow", () => {
  it.live("closes an overflowing WebSocket subscriber with 1013 slow_consumer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverLayer = HttpRouter.serve(Main.router, { disableLogger: true }).pipe(
          Layer.provideMerge(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })),
          Layer.provideMerge(
            Sqlite.makeLayer(
              { open: (options) => SqliteClient.make(options) },
              { filename: ":memory:", backgroundMaintenance: false },
            ),
          ),
          Layer.provideMerge(Reactivity.layer),
          Layer.provideMerge(makeTestConfigLayer()),
          Layer.provideMerge(BunServices.layer),
        );

        const ctx = yield* Layer.build(serverLayer);
        const httpServer = yield* Effect.service(HttpServer.HttpServer).pipe(Effect.provide(ctx));
        const store = yield* Effect.service(LibraryStore.LibraryStore).pipe(Effect.provide(ctx));
        const hub = yield* Effect.service(SyncHub.SyncHub).pipe(Effect.provide(ctx));
        const address = httpServer.address;
        if (address._tag !== "InetAddressV4" && address._tag !== "InetAddressV6") {
          return yield* Effect.die(new Error(`Expected Inet address, got ${address._tag}`));
        }
        const wsUrl = `ws://127.0.0.1:${address.port}/api/ws`;
        const user = yield* store.upsertUser({
          username: "danie",
          displayName: "Daniel",
          role: "admin",
        });

        const helloReady = yield* Deferred.make<void>();
        const closed = yield* Deferred.make<{ readonly code: number; readonly reason: string }>();
        const ws = new WebSocket(wsUrl);
        ws.addEventListener("message", (event) => {
          const parsed = JSON.parse(String(event.data)) as { readonly _tag?: unknown };
          if (parsed._tag === "Hello") {
            Deferred.doneUnsafe(helloReady, Effect.void);
          }
        });
        ws.addEventListener("close", (event) => {
          const closeEvent = event as { readonly code?: unknown; readonly reason?: unknown };
          Deferred.doneUnsafe(
            closed,
            Effect.succeed({
              code: typeof closeEvent.code === "number" ? closeEvent.code : 0,
              reason: typeof closeEvent.reason === "string" ? closeEvent.reason : "",
            }),
          );
        });
        ws.addEventListener("error", () => {});
        yield* Effect.addFinalizer(() => Effect.sync(() => ws.close()));

        yield* Deferred.await(helloReady).pipe(Effect.timeout("5 seconds"));
        yield* Effect.sync(() => {
          const trackId = TrackId.make("trk_slow_consumer");
          for (let index = 0; index < 400; index += 1) {
            // oxlint-disable-next-line grace/no-manual-effect-runtime-in-tests -- forces a synchronous burst to overflow the live WebSocket subscriber queue.
            Effect.runSync(hub.publishFavorites(user.id, [trackId]));
          }
        });
        const closeEvent = yield* Deferred.await(closed).pipe(Effect.timeout("5 seconds"));
        expect(closeEvent).toEqual({ code: 1013, reason: "slow_consumer" });
      }),
    ),
  );
});

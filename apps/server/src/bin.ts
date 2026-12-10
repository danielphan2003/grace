import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Reactivity from "effect/reactivity/Reactivity";

import * as ServerConfig from "./config/ServerConfig.ts";
import * as Main from "./Main.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as LibraryScanner from "./scanner/LibraryScanner.ts";
import * as SyncHub from "./sync/SyncHub.ts";

const bunSqliteDriver: Sqlite.SqliteDriver = {
  open: (options) => SqliteClient.make(options),
};

const sqliteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return Sqlite.makeLayer(bunSqliteDriver, { filename: config.dbPath });
  }),
);

const httpServerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    if (Option.isSome(config.unixSocket)) {
      return BunHttpServer.layer({ unix: config.unixSocket.value });
    }
    return BunHttpServer.layer({ hostname: config.host, port: config.port });
  }),
);

const backgroundScanLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    if (!config.scanOnStart && config.scanIntervalSec <= 0) {
      return;
    }
    const scanner = yield* LibraryScanner.LibraryScanner;
    const hub = yield* SyncHub.SyncHub;

    const runScanOnce = scanner.scanNow().pipe(
      Effect.flatMap((summary) =>
        Effect.gen(function* () {
          yield* Effect.log("Library scan finished").pipe(
            Effect.annotateLogs({
              scannedFiles: summary.scannedFiles,
              indexedTracks: summary.indexedTracks,
              removedTracks: summary.removedTracks,
              syncCursor: summary.syncCursor,
            }),
          );
          if (summary.indexedTracks > 0 || summary.removedTracks > 0) {
            yield* hub.publishLibrary(summary.syncCursor);
          }
        }),
      ),
      Effect.catchTags({
        LibraryScanError: (error) =>
          Effect.logWarning("Background library scan failed").pipe(
            Effect.annotateLogs({ error: error.message }),
          ),
      }),
    );

    const loop =
      config.scanIntervalSec > 0
        ? runScanOnce.pipe(Effect.repeat(Schedule.spaced(Duration.seconds(config.scanIntervalSec))))
        : runScanOnce;

    yield* Effect.forkScoped(loop);
  }),
).pipe(Layer.provide(Main.services));

const appLayer = Layer.mergeAll(
  HttpRouter.serve(Main.router, {
    disableLogger: false,
  }),
  backgroundScanLayer,
).pipe(
  Layer.provideMerge(httpServerLayer),
  Layer.provideMerge(sqliteLayer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(ServerConfig.layer),
  Layer.provideMerge(BunServices.layer),
);

Layer.launch(appLayer).pipe(
  Effect.tapCause((cause) => Effect.logError("grace-server stopped", cause)),
  BunRuntime.runMain,
);

import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Reactivity from "effect/reactivity/Reactivity";

import * as LosslessUpgrader from "./acquisition/LosslessUpgrader.ts";
import * as LyricsEnricher from "./acquisition/LyricsEnricher.ts";
import * as AuthService from "./auth/AuthService.ts";
import * as Cli from "./cli.ts";
import * as ServerConfig from "./config/ServerConfig.ts";
import * as LibraryStore from "./library/LibraryStore.ts";
import * as Main from "./Main.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as LibraryScanner from "./scanner/LibraryScanner.ts";
import * as LibraryWatcher from "./scanner/LibraryWatcher.ts";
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
    const watchEnabled = config.watchMusicDir !== false;
    if (!config.scanOnStart && config.scanIntervalSec <= 0 && !watchEnabled) {
      return;
    }
    const scanner = yield* LibraryScanner.LibraryScanner;
    const lyricsEnricher = yield* LyricsEnricher.LyricsEnricher;
    const losslessUpgrader = yield* LosslessUpgrader.LosslessUpgrader;
    const hub = yield* SyncHub.SyncHub;
    const enrichTriggers = yield* Queue.sliding<void>(1);

    if (Option.isSome(config.acquisitionUrl ?? Option.none())) {
      yield* Effect.forkScoped(
        Queue.take(enrichTriggers).pipe(
          Effect.andThen(
            lyricsEnricher.enrichMissingBatch().pipe(Effect.catchCause(() => Effect.void)),
          ),
          Effect.forever,
        ),
      );
      yield* Effect.forkScoped(
        lyricsEnricher.enrichMissingBatch().pipe(
          Effect.catchCause(() => Effect.void),
          Effect.delay(Duration.minutes(5)),
          Effect.repeat(Schedule.spaced(Duration.minutes(30))),
        ),
      );
    }

    if (losslessUpgrader.available) {
      yield* Effect.forkScoped(
        losslessUpgrader.sweepSavedOnDemand().pipe(
          Effect.catchCause(() => Effect.void),
          Effect.delay(Duration.seconds(15)),
          Effect.repeat(Schedule.spaced(Duration.hours(3))),
        ),
      );
    }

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
          if (summary.indexedTracks > 0) {
            Queue.offerUnsafe(enrichTriggers, undefined);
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

    if (config.scanOnStart || config.scanIntervalSec > 0) {
      const loop =
        config.scanIntervalSec > 0
          ? runScanOnce.pipe(
              Effect.repeat(Schedule.spaced(Duration.seconds(config.scanIntervalSec))),
            )
          : runScanOnce;
      yield* Effect.forkScoped(loop);
    }

    if (watchEnabled) {
      // Sliding queue of capacity 1 coalesces bursts of file-watcher events that arrive
      // while a scan is already running into a single follow-up incremental scan.
      const watchTriggers = yield* Queue.sliding<void>(1);
      const watchErrors = yield* Queue.sliding<string>(4);
      yield* Effect.forkScoped(
        Queue.take(watchTriggers).pipe(Effect.andThen(runScanOnce), Effect.forever),
      );
      yield* Effect.forkScoped(
        Queue.take(watchErrors).pipe(
          Effect.flatMap((message) =>
            Effect.logWarning("Music directory watcher error").pipe(
              Effect.annotateLogs({ dir: config.musicDir, error: message }),
            ),
          ),
          Effect.forever,
        ),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          LibraryWatcher.startMusicDirWatcher({
            dir: config.musicDir,
            debounceMs: config.watchDebounceMs ?? 2_500,
            onTrigger: () => {
              Queue.offerUnsafe(watchTriggers, undefined);
            },
            onError: (error) => {
              Queue.offerUnsafe(watchErrors, String(error));
            },
          }),
        ).pipe(
          Effect.tap((handle) =>
            handle !== undefined
              ? Effect.log("Watching music directory for live library changes").pipe(
                  Effect.annotateLogs({
                    dir: config.musicDir,
                    debounceMs: config.watchDebounceMs ?? 2_500,
                  }),
                )
              : Effect.void,
          ),
        ),
        (handle) => Effect.sync(() => handle?.close()),
      );
    }
  }),
).pipe(Layer.provide(Main.services));

const cliSqliteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return Sqlite.makeLayer(bunSqliteDriver, {
      filename: config.dbPath,
      backgroundMaintenance: false,
    });
  }),
);

const cliLayer = AuthService.layer.pipe(
  Layer.provideMerge(LibraryStore.layer),
  Layer.provideMerge(cliSqliteLayer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(ServerConfig.layer),
  Layer.provideMerge(BunServices.layer),
);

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

let cliCommand: Cli.CliCommand;
try {
  cliCommand = Cli.parseCliArgs(process.argv.slice(2));
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n\n${Cli.CLI_USAGE}\n`,
  );
  process.exit(2);
}

if (cliCommand._tag === "Help") {
  process.stdout.write(`${Cli.CLI_USAGE}\n`);
} else if (cliCommand._tag === "Serve") {
  Layer.launch(appLayer).pipe(
    Effect.tapCause((cause) => Effect.logError("grace-server stopped", cause)),
    BunRuntime.runMain,
  );
} else {
  const command = cliCommand;
  Cli.runCliCommand(command).pipe(
    Effect.tap((result) =>
      Effect.sync(() => {
        process.stdout.write(`${result.output}\n`);
      }),
    ),
    Effect.provide(cliLayer),
    BunRuntime.runMain,
  );
}

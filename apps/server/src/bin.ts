// @effect-diagnostics nodeBuiltinImport:off -- bin entrypoint sets up POSIX directory permissions and dispatches CLI commands.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Config from "effect/Config";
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
import * as RelayNodeClient from "./relay/RelayNodeClient.ts";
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

const serveConfigLayer = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const base = yield* ServerConfig.ServerConfig;
    const rawRelayUrl = Option.getOrUndefined(base.relayUrl ?? Option.none())?.trim();
    if (rawRelayUrl === undefined || rawRelayUrl.length === 0) {
      return base;
    }
    const existingNodeId = Option.getOrUndefined(base.relayNodeId ?? Option.none())?.trim();
    if (existingNodeId !== undefined && existingNodeId.length > 0) {
      return base;
    }
    const dataDir =
      Option.getOrUndefined(base.relayDataDir ?? Option.none())?.trim() ||
      NodePath.dirname(base.dbPath);
    const identity = RelayNodeClient.loadOrCreateRelayIdentity(
      dataDir,
      base.environmentName ?? "grace-node",
    );
    return ServerConfig.ServerConfig.of({
      ...base,
      relayNodeId: Option.some(identity.nodeId),
    });
  }),
).pipe(Layer.provide(ServerConfig.layer));

const makeServeAppLayer = (
  configLayer: Layer.Layer<ServerConfig.ServerConfig, Config.ConfigError>,
) =>
  Layer.mergeAll(
    HttpRouter.serve(Layer.provideMerge(RelayNodeClient.layer, Main.router), {
      disableLogger: false,
    }),
    backgroundScanLayer,
  ).pipe(
    Layer.provideMerge(httpServerLayer),
    Layer.provideMerge(sqliteLayer),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(BunServices.layer),
  );

const makeNodeAppLayer = (command: Extract<Cli.CliCommand, { readonly _tag: "Node" }>) => {
  NodeFS.mkdirSync(command.dataDir, { recursive: true, mode: 0o700 });
  try {
    NodeFS.chmodSync(command.dataDir, 0o700);
  } catch {
    // Best-effort permission hardening on platforms without POSIX modes.
  }

  const relayIdentity =
    command.relayUrl !== undefined
      ? RelayNodeClient.loadOrCreateRelayIdentity(command.dataDir, command.name)
      : undefined;

  const nodeConfigLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const base = yield* ServerConfig.ServerConfig;
      return ServerConfig.ServerConfig.of({
        ...base,
        host: command.host,
        port: command.port,
        unixSocket: Option.none(),
        dbPath: NodePath.join(command.dataDir, "grace.sqlite"),
        musicDir: command.musicDir,
        environmentName: command.name,
        environmentKind: "desktop",
        scanOnStart: true,
        watchMusicDir: true,
        devUser: Option.none(),
        relayEnabled: false,
        relayUrl: Option.fromNullishOr(command.relayUrl),
        relayDataDir: Option.some(command.dataDir),
        relayNodeId: Option.fromNullishOr(relayIdentity?.nodeId),
      });
    }),
  ).pipe(Layer.provide(ServerConfig.layer));

  const nodeBannerLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const auth = yield* AuthService.AuthService;
      const user = yield* store.upsertUser({
        username: command.username,
        displayName: command.username,
        role: command.role,
      });
      const existingTokens = yield* store.listApiTokens(user.id);
      const issued =
        command.pair || existingTokens.length === 0
          ? yield* auth.issueMobileLoginCode(user, { short: true })
          : undefined;
      const directHost = command.host === "0.0.0.0" ? "127.0.0.1" : command.host;
      const directUrl = `http://${directHost}:${command.port}`;
      const banner = Cli.formatNodeStartupBanner({
        name: command.name,
        directUrl,
        musicDir: command.musicDir,
        dataDir: command.dataDir,
        webOrigin: command.webOrigin,
        username: user.username,
        role: user.role,
        ...(command.relayUrl !== undefined && relayIdentity !== undefined
          ? {
              relay: {
                relayUrl: command.relayUrl,
                nodeId: relayIdentity.nodeId,
                keyFingerprint: relayIdentity.keys.keyFingerprint,
                e2eeKey: relayIdentity.e2eeKey,
              },
            }
          : {}),
        ...(issued !== undefined ? { pairingCode: issued.code } : {}),
      });
      process.stdout.write(`${banner}\n`);
    }),
  ).pipe(Layer.provide(Main.services));

  return Layer.mergeAll(
    HttpRouter.serve(Layer.provideMerge(RelayNodeClient.layer, Main.router), {
      disableLogger: false,
    }),
    backgroundScanLayer,
    nodeBannerLayer,
  ).pipe(
    Layer.provideMerge(httpServerLayer),
    Layer.provideMerge(sqliteLayer),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(nodeConfigLayer),
    Layer.provideMerge(BunServices.layer),
  );
};

const makeRelayAppLayer = (command: Extract<Cli.CliCommand, { readonly _tag: "Relay" }>) => {
  const relayConfigLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const base = yield* ServerConfig.ServerConfig;
      return ServerConfig.ServerConfig.of({
        ...base,
        host: command.host ?? base.host,
        port: command.port ?? base.port,
        relayEnabled: true,
        scanOnStart: false,
        watchMusicDir: false,
      });
    }),
  ).pipe(Layer.provide(ServerConfig.layer));

  return makeServeAppLayer(relayConfigLayer);
};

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
  Layer.launch(makeServeAppLayer(serveConfigLayer)).pipe(
    Effect.tapCause((cause) => Effect.logError("grace-server stopped", cause)),
    BunRuntime.runMain,
  );
} else if (cliCommand._tag === "Node") {
  Layer.launch(makeNodeAppLayer(cliCommand)).pipe(
    Effect.tapCause((cause) => Effect.logError("grace-server node stopped", cause)),
    BunRuntime.runMain,
  );
} else if (cliCommand._tag === "Relay") {
  Layer.launch(makeRelayAppLayer(cliCommand)).pipe(
    Effect.tapCause((cause) => Effect.logError("grace-server relay stopped", cause)),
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

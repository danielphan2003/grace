// @effect-diagnostics nodeBuiltinImport:off -- bin entrypoint sets up POSIX directory permissions and dispatches grace CLI commands.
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
import * as NodeConfig from "./cli/NodeConfig.ts";
import * as ServiceManager from "./cli/ServiceManager.ts";
import * as ServerConfig from "./config/ServerConfig.ts";
import * as LibraryStore from "./library/LibraryStore.ts";
import * as Main from "./Main.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as RelayNodeClient from "./relay/RelayNodeClient.ts";
import * as LibraryScanner from "./scanner/LibraryScanner.ts";
import * as LibraryWatcher from "./scanner/LibraryWatcher.ts";
import * as SyncHub from "./sync/SyncHub.ts";
import { ensurePrivateDir } from "./util/FsPermissions.ts";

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

const logBackgroundFailure = (message: string) =>
  Effect.catchCause((cause) =>
    Effect.logWarning(message).pipe(Effect.annotateLogs({ cause: String(cause) })),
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
            lyricsEnricher
              .enrichMissingBatch()
              .pipe(logBackgroundFailure("Background lyrics enrichment failed")),
          ),
          Effect.forever,
        ),
      );
      yield* Effect.forkScoped(
        lyricsEnricher
          .enrichMissingBatch()
          .pipe(
            logBackgroundFailure("Background lyrics enrichment failed"),
            Effect.delay(Duration.minutes(5)),
            Effect.repeat(Schedule.spaced(Duration.minutes(30))),
          ),
      );
    }

    if (losslessUpgrader.available) {
      yield* Effect.forkScoped(
        losslessUpgrader
          .sweepSavedOnDemand()
          .pipe(
            Effect.andThen(losslessUpgrader.sweepLibraryAlbums()),
            logBackgroundFailure("Background lossless upgrade sweep failed"),
            Effect.delay(Duration.seconds(15)),
            Effect.repeat(Schedule.spaced(Duration.hours(3))),
          ),
      );
    }

    const pendingWatchPaths = new Set<string>();
    let pendingWatchFullScan = false;
    const mergeWatchPaths = (changedPaths: ReadonlyArray<string> | null) => {
      if (changedPaths === null) {
        pendingWatchFullScan = true;
        pendingWatchPaths.clear();
        return;
      }
      if (pendingWatchFullScan) return;
      for (const changedPath of changedPaths) {
        if (pendingWatchPaths.size >= 256) {
          pendingWatchFullScan = true;
          pendingWatchPaths.clear();
          break;
        }
        pendingWatchPaths.add(changedPath);
      }
    };

    const runScanOnce = (changedPaths: ReadonlyArray<string> | null) => {
      const scanEffect =
        changedPaths === null
          ? scanner.scanNow()
          : scanner.scanPaths(changedPaths).pipe(Effect.map((result) => result.summary));
      return scanEffect.pipe(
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
    };

    if (config.scanOnStart || config.scanIntervalSec > 0) {
      const runFullScan = () => runScanOnce(null);
      const loop =
        config.scanIntervalSec > 0
          ? runFullScan().pipe(
              Effect.repeat(Schedule.spaced(Duration.seconds(config.scanIntervalSec))),
            )
          : runFullScan();
      yield* Effect.forkScoped(loop);
    }

    if (watchEnabled) {
      const watchTriggers = yield* Queue.sliding<void>(1);
      const watchErrors = yield* Queue.sliding<string>(4);
      yield* Effect.forkScoped(
        Queue.take(watchTriggers).pipe(
          Effect.andThen(
            Effect.sync((): ReadonlyArray<string> | null => {
              if (pendingWatchFullScan) {
                pendingWatchFullScan = false;
                pendingWatchPaths.clear();
                return null;
              }
              const paths = [...pendingWatchPaths];
              pendingWatchPaths.clear();
              return paths.length > 0 ? paths : null;
            }),
          ),
          Effect.flatMap(runScanOnce),
          Effect.forever,
        ),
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
            onTrigger: (changedPaths) => {
              mergeWatchPaths(changedPaths);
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

const makeCliConfigLayer = (dataDirOverride: string | undefined) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const base = yield* ServerConfig.ServerConfig;
      const hasEnvDb = (process.env.GRACE_DB_PATH?.trim().length ?? 0) > 0;
      const resolvedDataDir =
        dataDirOverride ??
        (!hasEnvDb && NodeConfig.loadNodeConfig(NodeConfig.defaultGraceDataDir()) !== undefined
          ? NodeConfig.defaultGraceDataDir()
          : undefined);
      if (resolvedDataDir === undefined) {
        return base;
      }
      const saved = NodeConfig.loadNodeConfig(resolvedDataDir);
      return ServerConfig.ServerConfig.of({
        ...base,
        dbPath: NodePath.join(resolvedDataDir, "grace.sqlite"),
        musicDir: saved?.musicDir ?? base.musicDir,
        ...(saved?.name !== undefined ? { environmentName: saved.name } : {}),
        ...(saved?.relayUrl !== undefined ? { relayUrl: Option.some(saved.relayUrl) } : {}),
        relayDataDir: Option.some(resolvedDataDir),
      });
    }),
  ).pipe(Layer.provide(ServerConfig.layer));

const makeCliLayer = (dataDirOverride: string | undefined) => {
  const configLayer = makeCliConfigLayer(dataDirOverride);
  const cliSqliteLayer = Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return Sqlite.makeLayer(bunSqliteDriver, {
        filename: config.dbPath,
        backgroundMaintenance: false,
      });
    }),
  );
  return AuthService.layer.pipe(
    Layer.provideMerge(LibraryStore.layer),
    Layer.provideMerge(cliSqliteLayer),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(BunServices.layer),
  );
};

const serveEnvConfigLayer = Layer.effect(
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
      base.environmentName ?? "grace",
    );
    return ServerConfig.ServerConfig.of({
      ...base,
      relayNodeId: Option.some(identity.nodeId),
    });
  }),
).pipe(Layer.provide(ServerConfig.layer));

const storageCompactionLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* LibraryStore.LibraryStore;
    yield* Effect.forkScoped(
      store.compactStorage().pipe(
        Effect.delay(Duration.seconds(3)),
        Effect.tap((summary) =>
          summary.compressedLyrics > 0 || summary.externalizedCovers > 0
            ? Effect.log("Compacted library storage").pipe(
                Effect.annotateLogs({
                  compressedLyrics: summary.compressedLyrics,
                  externalizedCovers: summary.externalizedCovers,
                }),
              )
            : Effect.void,
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Background storage compaction failed").pipe(
            Effect.annotateLogs({ cause: String(cause) }),
          ),
        ),
      ),
    );
  }),
).pipe(Layer.provide(Main.services));

const makeServeAppLayer = <E = never, R = never>(
  configLayer: Layer.Layer<ServerConfig.ServerConfig, Config.ConfigError>,
  extraLayer?: Layer.Layer<never, E, R>,
) =>
  Layer.mergeAll(
    HttpRouter.serve(Layer.provideMerge(RelayNodeClient.layer, Main.router), {
      disableLogger: false,
    }),
    backgroundScanLayer,
    storageCompactionLayer,
    ...(extraLayer !== undefined ? [extraLayer] : []),
  ).pipe(
    Layer.provideMerge(httpServerLayer),
    Layer.provideMerge(sqliteLayer),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(BunServices.layer),
  );

const buildNodeBanner = (
  nodeCfg: NodeConfig.GraceNodeConfig,
  dataDir: string,
  relayIdentity: RelayNodeClient.RelayNodeIdentity | undefined,
  user: { readonly username: string; readonly role: NodeConfig.GraceNodeConfig["role"] },
  options: { readonly serviceDetail?: string; readonly pairingCode?: string },
) => {
  const directHost = nodeCfg.host === "0.0.0.0" ? "127.0.0.1" : nodeCfg.host;
  const directUrl = `http://${directHost}:${nodeCfg.port}`;
  return Cli.formatNodeStartupBanner({
    name: nodeCfg.name,
    directUrl,
    musicDir: nodeCfg.musicDir,
    dataDir,
    webOrigin: nodeCfg.webOrigin,
    username: user.username,
    role: user.role,
    ...(options.serviceDetail !== undefined ? { serviceStatus: options.serviceDetail } : {}),
    ...(nodeCfg.relayUrl !== undefined && relayIdentity !== undefined
      ? {
          relay: {
            relayUrl: nodeCfg.relayUrl,
            nodeId: relayIdentity.nodeId,
            keyFingerprint: relayIdentity.keys.keyFingerprint,
            e2eeKey: relayIdentity.e2eeKey,
          },
        }
      : {}),
    ...(options.pairingCode !== undefined ? { pairingCode: options.pairingCode } : {}),
  });
};

const makeNodeServeAppLayer = (
  dataDir: string,
  nodeCfg: NodeConfig.GraceNodeConfig,
  issuePairOnStart: boolean,
) => {
  ensurePrivateDir(dataDir);

  const relayIdentity =
    nodeCfg.relayUrl !== undefined
      ? RelayNodeClient.loadOrCreateRelayIdentity(dataDir, nodeCfg.name)
      : undefined;

  const nodeConfigLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const base = yield* ServerConfig.ServerConfig;
      return ServerConfig.ServerConfig.of({
        ...base,
        host: nodeCfg.host,
        port: nodeCfg.port,
        unixSocket: Option.none(),
        dbPath: NodePath.join(dataDir, "grace.sqlite"),
        musicDir: nodeCfg.musicDir,
        environmentName: nodeCfg.name,
        environmentKind: nodeCfg.environmentKind,
        scanOnStart: true,
        watchMusicDir: true,
        devUser: Option.none(),
        relayEnabled: false,
        relayUrl: Option.fromNullishOr(nodeCfg.relayUrl),
        relayDataDir: Option.some(dataDir),
        relayNodeId: Option.fromNullishOr(relayIdentity?.nodeId),
      });
    }),
  ).pipe(Layer.provide(ServerConfig.layer));

  const nodeBannerLayer = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const auth = yield* AuthService.AuthService;
      const user = yield* store.upsertUser({
        username: nodeCfg.username,
        displayName: nodeCfg.username,
        role: nodeCfg.role,
      });
      const existingTokens = yield* store.listApiTokens(user.id);
      const issued =
        issuePairOnStart || existingTokens.length === 0
          ? yield* auth.issueMobileLoginCode(user, { short: true })
          : undefined;
      const banner = buildNodeBanner(
        nodeCfg,
        dataDir,
        relayIdentity,
        user,
        issued !== undefined ? { pairingCode: issued.code } : {},
      );
      process.stdout.write(`${banner}\n`);
    }),
  ).pipe(Layer.provide(Main.services));

  return makeServeAppLayer(nodeConfigLayer, nodeBannerLayer);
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

const issueCodeForNode = Effect.fn("Cli.issueCodeForNode")(function* (
  dataDir: string,
  nodeCfg: NodeConfig.GraceNodeConfig,
  serviceDetail?: string,
  relayIdentity?: RelayNodeClient.RelayNodeIdentity,
) {
  const store = yield* LibraryStore.LibraryStore;
  const auth = yield* AuthService.AuthService;
  const user = yield* store.upsertUser({
    username: nodeCfg.username,
    displayName: nodeCfg.username,
    role: nodeCfg.role,
  });
  const issued = yield* auth.issueMobileLoginCode(user, { short: true });
  return buildNodeBanner(nodeCfg, dataDir, relayIdentity, user, {
    ...(serviceDetail !== undefined ? { serviceDetail } : {}),
    pairingCode: issued.code,
  });
});

// oxlint-disable-next-line grace/no-global-process-runtime -- CLI entrypoint reads the host OS platform once to dispatch systemd vs launchd service commands.
const hostPlatform: NodeJS.Platform = process.platform;

const shouldUseEnvServe = (
  command: Extract<Cli.CliCommand, { readonly _tag: "Serve" }>,
): boolean => {
  if (command.hasExplicitOptions) return false;
  const hasServerEnv =
    (process.env.GRACE_DB_PATH?.trim().length ?? 0) > 0 ||
    (process.env.GRACE_MUSIC_DIR?.trim().length ?? 0) > 0 ||
    (process.env.GRACE_UNIX_SOCKET?.trim().length ?? 0) > 0 ||
    (process.env.GRACE_RELAY_ENABLED?.trim().length ?? 0) > 0;
  if (hasServerEnv) return true;
  return NodeConfig.loadNodeConfig(NodeConfig.defaultGraceDataDir()) === undefined;
};

const internalSubcommand = process.argv[2];
if (internalSubcommand === "_acquisition") {
  void import("./acquisition/AcquisitionServer.ts").then((mod) => {
    mod.startAcquisitionServer();
  });
} else if (internalSubcommand === "_importer") {
  void import("./acquisition/LibraryImporter.ts").then((mod) => {
    mod.startLibraryImporter();
  });
} else {
  runMainCli();
}

function runMainCli(): void {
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
  } else if (cliCommand._tag === "Version") {
    process.stdout.write(`grace ${process.env.GRACE_VERSION ?? ServerConfig.DEFAULT_VERSION}\n`);
  } else if (cliCommand._tag === "Serve") {
    if (shouldUseEnvServe(cliCommand)) {
      Layer.launch(makeServeAppLayer(serveEnvConfigLayer)).pipe(
        Effect.tapCause((cause) => Effect.logError("grace stopped", cause)),
        BunRuntime.runMain,
      );
    } else {
      const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
      const existing = NodeConfig.loadNodeConfig(dataDir);
      const merged = Cli.mergeNodeConfig(existing, cliCommand);
      Layer.launch(makeNodeServeAppLayer(dataDir, merged, cliCommand.pair === true)).pipe(
        Effect.tapCause((cause) => Effect.logError("grace stopped", cause)),
        BunRuntime.runMain,
      );
    }
  } else if (cliCommand._tag === "Up") {
    const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
    const existing = NodeConfig.loadNodeConfig(dataDir);
    const merged = Cli.mergeNodeConfig(existing, cliCommand);
    NodeConfig.saveNodeConfig(dataDir, merged);
    const relayIdentity =
      merged.relayUrl !== undefined
        ? RelayNodeClient.loadOrCreateRelayIdentity(dataDir, merged.name)
        : undefined;
    const status = ServiceManager.installService({ dataDir, platform: hostPlatform });
    issueCodeForNode(dataDir, merged, `${status.detail} (${status.unitPath})`, relayIdentity).pipe(
      Effect.tap((output) => Effect.sync(() => process.stdout.write(`${output}\n`))),
      Effect.provide(makeCliLayer(dataDir)),
      BunRuntime.runMain,
    );
  } else if (cliCommand._tag === "Service") {
    const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
    const serviceOptions: ServiceManager.ServiceManagerOptions = {
      dataDir,
      platform: hostPlatform,
    };
    try {
      let status: ServiceManager.ServiceStatus;
      switch (cliCommand.action) {
        case "install": {
          if (NodeConfig.loadNodeConfig(dataDir) === undefined) {
            NodeConfig.saveNodeConfig(dataDir, NodeConfig.defaultNodeConfig());
          }
          status = ServiceManager.installService(serviceOptions);
          break;
        }
        case "uninstall":
          status = ServiceManager.uninstallService(serviceOptions);
          break;
        case "start":
          status = ServiceManager.startService(serviceOptions);
          break;
        case "stop":
          status = ServiceManager.stopService(serviceOptions);
          break;
        case "restart":
          status = ServiceManager.restartService(serviceOptions);
          break;
        case "status":
          status = ServiceManager.getServiceStatus(serviceOptions);
          break;
      }
      process.stdout.write(`${Cli.formatServiceStatusOutput(status, dataDir)}\n`);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  } else if (cliCommand._tag === "Connect") {
    const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
    const existing = NodeConfig.loadNodeConfig(dataDir);
    const next = Cli.mergeNodeConfig(existing, {
      relayUrl: cliCommand.relayUrl,
      ...(cliCommand.webOrigin !== undefined ? { webOrigin: cliCommand.webOrigin } : {}),
      ...(cliCommand.username !== undefined ? { username: cliCommand.username } : {}),
      ...(cliCommand.role !== undefined ? { role: cliCommand.role } : {}),
    });
    NodeConfig.saveNodeConfig(dataDir, next);
    const relayIdentity = RelayNodeClient.loadOrCreateRelayIdentity(dataDir, next.name);
    let serviceDetail = "not installed (run `grace service install` or `grace serve`)";
    const currentService = ServiceManager.getServiceStatus({ dataDir, platform: hostPlatform });
    if (currentService.installed) {
      const restarted = ServiceManager.restartService({ dataDir, platform: hostPlatform });
      serviceDetail = `${restarted.detail} (restarted)`;
    }
    issueCodeForNode(dataDir, next, serviceDetail, relayIdentity).pipe(
      Effect.tap((output) => Effect.sync(() => process.stdout.write(`${output}\n`))),
      Effect.provide(makeCliLayer(dataDir)),
      BunRuntime.runMain,
    );
  } else if (cliCommand._tag === "ConnectStatus") {
    const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
    const saved = NodeConfig.loadNodeConfig(dataDir);
    const existing = Cli.loadExistingRelayIdentity(dataDir, saved?.name ?? "grace");
    const identity = existing.identity;
    Effect.gen(function* () {
      if (!saved?.relayUrl) {
        const lines = [
          "Relay:        disabled",
          `Data dir:     ${dataDir}`,
          ...(identity !== undefined
            ? [
                `Stored key:   node ${identity.nodeId} (fingerprint: ${identity.keys.keyFingerprint})`,
              ]
            : []),
        ];
        process.stdout.write(`${lines.join("\n")}\n`);
        return;
      }
      if (identity === undefined) {
        const detail =
          existing.error !== undefined ? `key unreadable: ${existing.error}` : "key missing";
        process.stdout.write(
          `Relay:        ${saved.relayUrl}\nNode ID:      ${detail}\nData dir:     ${dataDir}\n`,
        );
        return;
      }
      const probe = yield* Effect.promise(() =>
        Cli.probeRelayNodeStatus(saved.relayUrl!, identity),
      );
      const lines = [
        `Relay:        ${saved.relayUrl}`,
        `Node ID:      ${identity.nodeId}`,
        `Fingerprint:  ${identity.keys.keyFingerprint}`,
        `Reachability: ${probe.state} (${probe.detail})`,
        `Data dir:     ${dataDir}`,
      ];
      process.stdout.write(`${lines.join("\n")}\n`);
    }).pipe(BunRuntime.runMain);
  } else if (cliCommand._tag === "ConnectUnlink") {
    const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
    const existing = NodeConfig.loadNodeConfig(dataDir);
    if (existing !== undefined && existing.relayUrl !== undefined) {
      const { relayUrl: _removed, ...rest } = existing;
      NodeConfig.saveNodeConfig(dataDir, rest);
    }
    const currentService = ServiceManager.getServiceStatus({ dataDir, platform: hostPlatform });
    let serviceNote = "service not installed";
    if (currentService.installed) {
      const restarted = ServiceManager.restartService({ dataDir, platform: hostPlatform });
      serviceNote = `restarted ${restarted.serviceName} (${restarted.detail})`;
    }
    process.stdout.write(
      `Disabled outbound E2EE relay for ${dataDir} (stored relay key preserved; ${serviceNote}).\n`,
    );
  } else if (cliCommand._tag === "Status") {
    const dataDir = cliCommand.dataDir ?? NodeConfig.defaultGraceDataDir();
    const saved = NodeConfig.loadNodeConfig(dataDir);
    const service = ServiceManager.getServiceStatus({ dataDir, platform: hostPlatform });
    Effect.gen(function* () {
      const lines = [
        `Config:       ${saved ? NodeConfig.nodeConfigPath(dataDir) : "not configured (run `grace up` or `grace service install`)"}`,
        `Data dir:     ${dataDir}`,
        ...(saved
          ? [
              `Name:         ${saved.name}`,
              `Music dir:    ${saved.musicDir}`,
              `Listen:       http://${saved.host === "0.0.0.0" ? "127.0.0.1" : saved.host}:${saved.port}`,
            ]
          : []),
        `Service:      ${service.detail} (${service.unitPath})`,
      ];
      if (saved?.relayUrl) {
        const existing = Cli.loadExistingRelayIdentity(dataDir, saved.name);
        const identity = existing.identity;
        if (identity === undefined) {
          const detail =
            existing.error !== undefined ? `key unreadable: ${existing.error}` : "key missing";
          lines.push(`Relay:        ${saved.relayUrl} (${detail})`);
        } else {
          const probe = yield* Effect.promise(() =>
            Cli.probeRelayNodeStatus(saved.relayUrl!, identity),
          );
          lines.push(
            `Relay:        ${saved.relayUrl} (${probe.state}, node: ${identity.nodeId}, fingerprint: ${identity.keys.keyFingerprint})`,
          );
        }
      } else {
        lines.push("Relay:        disabled");
      }
      process.stdout.write(`${lines.join("\n")}\n`);
    }).pipe(BunRuntime.runMain);
  } else if (cliCommand._tag === "Relay") {
    Layer.launch(makeRelayAppLayer(cliCommand)).pipe(
      Effect.tapCause((cause) => Effect.logError("grace relay stopped", cause)),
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
      Effect.provide(makeCliLayer(command.dataDir)),
      BunRuntime.runMain,
    );
  }
}

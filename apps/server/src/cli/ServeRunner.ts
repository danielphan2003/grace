// @effect-diagnostics nodeBuiltinImport:off -- Serve and relay commands wire the foreground server layers on demand.
import * as NodePath from "node:path";

import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Reactivity from "effect/reactivity/Reactivity";

import * as CoverUpgrader from "../acquisition/CoverUpgrader.ts";
import * as LosslessUpgrader from "../acquisition/LosslessUpgrader.ts";
import * as LyricsEnricher from "../acquisition/LyricsEnricher.ts";
import * as AuthService from "../auth/AuthService.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as CoverOptimizer from "../library/CoverOptimizer.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as StreamTicketMaintenance from "../library/StreamTicketMaintenance.ts";
import * as Main from "../Main.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as RelayNodeClient from "../relay/RelayNodeClient.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import * as LibraryWatcher from "../scanner/LibraryWatcher.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import { ensurePrivateDir } from "../util/FsPermissions.ts";
import { mergeNodeConfig, type CliCommand } from "./args.ts";
import * as NodeConfig from "./NodeConfig.ts";
import { buildNodeBanner, bunSqliteDriver } from "./NodeRuntime.ts";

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
    const coverOptimizationDisabled = config.coverOptimizationDisabled === true;
    const coverOptimizeBatchLimit = CoverOptimizer.normalizeCoverOptimizeBatchLimit(
      config.coverOptimizationBatchSize,
    );
    const watchEnabled = config.watchMusicDir !== false;
    if (!config.scanOnStart && config.scanIntervalSec <= 0 && !watchEnabled) {
      return;
    }
    const scanner = yield* LibraryScanner.LibraryScanner;
    const coverOptimizer = yield* CoverOptimizer.CoverOptimizer;
    const lyricsEnricher = yield* LyricsEnricher.LyricsEnricher;
    const losslessUpgrader = yield* LosslessUpgrader.LosslessUpgrader;
    const coverUpgrader = yield* CoverUpgrader.CoverUpgrader;
    const hub = yield* SyncHub.SyncHub;
    const enrichTriggers = yield* Queue.sliding<void>(1);
    const optimizeTriggers = yield* Queue.sliding<void>(1);
    if (!coverOptimizationDisabled) {
      yield* Effect.forkScoped(
        Queue.take(optimizeTriggers).pipe(
          Effect.andThen(
            coverOptimizer
              .processPending(coverOptimizeBatchLimit)
              .pipe(logBackgroundFailure("Background cover optimization failed")),
          ),
          Effect.forever,
        ),
      );
    }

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
            Effect.repeat(Schedule.spaced(Duration.minutes(30))),
          ),
      );
    }

    if (coverUpgrader.available) {
      yield* Effect.forkScoped(
        coverUpgrader
          .sweepLowResCovers()
          .pipe(
            logBackgroundFailure("Background cover upgrade sweep failed"),
            Effect.delay(Duration.seconds(45)),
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
              yield* losslessUpgrader.reconcileSavedOnDemandMatches();
              Queue.offerUnsafe(enrichTriggers, undefined);
            }
            if (!coverOptimizationDisabled) {
              Queue.offerUnsafe(optimizeTriggers, undefined);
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

const streamTicketMaintenanceLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const intervalSec = Math.max(0, config.streamTicketCleanupIntervalSec ?? 60);
    yield* Effect.forkScoped(
      StreamTicketMaintenance.makeStreamTicketCleanupLoop({
        interval: Duration.seconds(intervalSec),
      }),
    );
  }),
).pipe(Layer.provide(Main.services));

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

const backgroundCoverOptimizeLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    if (config.coverOptimizationDisabled === true) return;
    const coverOptimizer = yield* CoverOptimizer.CoverOptimizer;
    const batchLimit = CoverOptimizer.normalizeCoverOptimizeBatchLimit(
      config.coverOptimizationBatchSize,
    );
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        yield* Effect.sleep(Duration.millis(CoverOptimizer.COVER_OPTIMIZE_STARTUP_DELAY_MS));
        while (true) {
          const batch = yield* coverOptimizer
            .processPending(batchLimit)
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Background cover optimization failed").pipe(
                  Effect.annotateLogs({ cause: String(cause) }),
                  Effect.as(CoverOptimizer.EMPTY_COVER_OPTIMIZE_BATCH_RESULT),
                ),
              ),
            );
          yield* Effect.sleep(
            Duration.millis(CoverOptimizer.coverOptimizeBackgroundPollDelayMs(batch)),
          );
        }
      }),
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
    backgroundCoverOptimizeLayer,
    storageCompactionLayer,
    streamTicketMaintenanceLayer,
    ...(extraLayer !== undefined ? [extraLayer] : []),
  ).pipe(
    Layer.provideMerge(httpServerLayer),
    Layer.provideMerge(sqliteLayer),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(BunServices.layer),
  );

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

const makeRelayAppLayer = (command: Extract<CliCommand, { readonly _tag: "Relay" }>) => {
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

const shouldUseEnvServe = (command: Extract<CliCommand, { readonly _tag: "Serve" }>): boolean => {
  if (command.hasExplicitOptions) return false;
  const hasServerEnv =
    (process.env.GRACE_DB_PATH?.trim().length ?? 0) > 0 ||
    (process.env.GRACE_MUSIC_DIR?.trim().length ?? 0) > 0 ||
    (process.env.GRACE_UNIX_SOCKET?.trim().length ?? 0) > 0 ||
    (process.env.GRACE_RELAY_ENABLED?.trim().length ?? 0) > 0;
  if (hasServerEnv) return true;
  return NodeConfig.loadNodeConfig(NodeConfig.defaultGraceDataDir()) === undefined;
};

export const runServe = (command: Extract<CliCommand, { readonly _tag: "Serve" }>): void => {
  if (shouldUseEnvServe(command)) {
    Layer.launch(makeServeAppLayer(serveEnvConfigLayer)).pipe(
      Effect.tapCause((cause) => Effect.logError("grace stopped", cause)),
      BunRuntime.runMain,
    );
    return;
  }
  const dataDir = command.dataDir ?? NodeConfig.defaultGraceDataDir();
  const existing = NodeConfig.loadNodeConfig(dataDir);
  const merged = mergeNodeConfig(existing, command);
  Layer.launch(makeNodeServeAppLayer(dataDir, merged, command.pair === true)).pipe(
    Effect.tapCause((cause) => Effect.logError("grace stopped", cause)),
    BunRuntime.runMain,
  );
};

export const runRelay = (command: Extract<CliCommand, { readonly _tag: "Relay" }>): void => {
  Layer.launch(makeRelayAppLayer(command)).pipe(
    Effect.tapCause((cause) => Effect.logError("grace relay stopped", cause)),
    BunRuntime.runMain,
  );
};

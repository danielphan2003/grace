// @effect-diagnostics nodeBuiltinImport:off -- resolves the fixture directory relative to this module and runs loopback test servers.
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpServer from "effect/http/HttpServer";
import * as Reactivity from "effect/reactivity/Reactivity";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as Main from "../Main.ts";
import * as Sqlite from "../persistence/Sqlite.ts";

export const FIXTURES_TRACKS_DIR = NodePath.resolve(
  import.meta.dirname,
  "../../../../fixtures/tracks",
);

export const bunSqliteDriver: Sqlite.SqliteDriver = {
  open: (options) => SqliteClient.make(options),
};

export const listenLoopbackServer = (server: NodeHttp.Server): Promise<string> =>
  new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve(serverUrl(server));
    });
  });

export const startLoopbackServer = (
  handler: NodeHttp.RequestListener,
): Promise<NodeHttp.Server> => {
  const server = NodeHttp.createServer(handler);
  return listenLoopbackServer(server).then(() => server);
};

export const serverUrl = (server: NodeHttp.Server): string => {
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP server address");
  }
  return `http://127.0.0.1:${addr.port}`;
};

export const closeLoopbackServer = (server: NodeHttp.Server): Promise<void> =>
  new Promise((resolve, reject) => {
    server.close((error?: Error) => {
      if (error !== undefined) reject(error);
      else resolve();
    });
  });

export interface TestAppOptions {
  readonly recognition?: ServerConfig.ServerConfig["Service"]["recognition"];
  readonly musicDir?: string | undefined;
  readonly dbPath?: string | undefined;
  readonly webDistDir?: Option.Option<string> | undefined;
  readonly version?: string | undefined;
  readonly trustProxyAuth?: boolean | undefined;
  readonly devUser?: Option.Option<string> | undefined;
  readonly deferCoverOptimization?: boolean | undefined;
  readonly coverOptimizationDisabled?: boolean | undefined;
  readonly coverOptimizationBatchSize?: number | undefined;
  readonly watchMusicDir?: boolean | undefined;
  readonly watchDebounceMs?: number | undefined;
  readonly audioMuseUrl?: Option.Option<string> | undefined;
  readonly audioMuseApiToken?: Option.Option<string> | undefined;
  readonly subsonicServiceUser?: Option.Option<string> | undefined;
  readonly subsonicServicePassword?: Option.Option<string> | undefined;
  readonly acquisitionUrl?: Option.Option<string> | undefined;
  readonly importUrl?: Option.Option<string> | undefined;
  readonly albumUpgradeConcurrency?: number | undefined;
  readonly environmentName?: string | undefined;
  readonly environmentKind?: "remote" | "desktop" | undefined;
  readonly publicOrigin?: Option.Option<string> | undefined;
  readonly relayEnabled?: boolean | undefined;
  readonly relayUrl?: Option.Option<string> | undefined;
  readonly relayDataDir?: Option.Option<string> | undefined;
  readonly relayNodeId?: Option.Option<string> | undefined;
}

export const makeTestConfigLayer = (options: TestAppOptions = {}) =>
  Layer.succeed(ServerConfig.ServerConfig, {
    ...(options.recognition && { recognition: options.recognition }),
    host: "127.0.0.1",
    port: 0,
    unixSocket: Option.none(),
    dbPath: options.dbPath ?? ":memory:",
    musicDir: options.musicDir ?? FIXTURES_TRACKS_DIR,
    webDistDir: options.webDistDir ?? Option.none(),
    version: options.version ?? "0.1.0-test",
    trustProxyAuth: options.trustProxyAuth ?? true,
    adminGroups: ["admins"],
    devUser: options.devUser ?? Option.some("danie"),
    scanOnStart: false,
    scanIntervalSec: 0,
    ...(options.deferCoverOptimization !== undefined && {
      deferCoverOptimization: options.deferCoverOptimization,
    }),
    ...(options.coverOptimizationDisabled !== undefined && {
      coverOptimizationDisabled: options.coverOptimizationDisabled,
    }),
    ...(options.coverOptimizationBatchSize !== undefined && {
      coverOptimizationBatchSize: options.coverOptimizationBatchSize,
    }),
    ...(options.watchMusicDir !== undefined && { watchMusicDir: options.watchMusicDir }),
    ...(options.watchDebounceMs !== undefined && { watchDebounceMs: options.watchDebounceMs }),
    audioMuseUrl: options.audioMuseUrl ?? Option.none(),
    audioMuseApiToken: options.audioMuseApiToken ?? Option.none(),
    subsonicServiceUser: options.subsonicServiceUser ?? Option.none(),
    subsonicServicePassword: options.subsonicServicePassword ?? Option.none(),
    acquisitionUrl: options.acquisitionUrl ?? Option.none(),
    importUrl: options.importUrl ?? Option.none(),
    ...(options.albumUpgradeConcurrency !== undefined && {
      albumUpgradeConcurrency: options.albumUpgradeConcurrency,
    }),
    ...(options.environmentName !== undefined && { environmentName: options.environmentName }),
    ...(options.environmentKind !== undefined && { environmentKind: options.environmentKind }),
    ...(options.publicOrigin !== undefined && { publicOrigin: options.publicOrigin }),
    ...(options.relayEnabled !== undefined && { relayEnabled: options.relayEnabled }),
    ...(options.relayUrl !== undefined && { relayUrl: options.relayUrl }),
    ...(options.relayDataDir !== undefined && { relayDataDir: options.relayDataDir }),
    ...(options.relayNodeId !== undefined && { relayNodeId: options.relayNodeId }),
  });

const makeMemorySqliteLayer = () =>
  Sqlite.makeLayer(bunSqliteDriver, {
    filename: ":memory:",
    backgroundMaintenance: false,
  });

export const makeTestServicesLayer = (options?: TestAppOptions) =>
  Main.services.pipe(
    Layer.provideMerge(makeMemorySqliteLayer()),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(makeTestConfigLayer(options)),
    Layer.provideMerge(BunServices.layer),
  );

export const makeTestHttpLayer = (options?: TestAppOptions) =>
  Main.router.pipe(
    Layer.provideMerge(makeMemorySqliteLayer()),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(makeTestConfigLayer(options)),
    Layer.provideMerge(Layer.merge(HttpServer.layerServices, BunServices.layer)),
  );

export const testServicesLayer = makeTestServicesLayer();
export const testHttpLayer = makeTestHttpLayer();

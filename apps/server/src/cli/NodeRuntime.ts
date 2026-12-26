// @effect-diagnostics nodeBuiltinImport:off -- CLI node commands share the SQLite, auth, and library layers for local account administration.
import * as NodePath from "node:path";

import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";

import * as AuthService from "../auth/AuthService.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import type * as RelayNodeClient from "../relay/RelayNodeClient.ts";
import { formatNodeStartupBanner } from "./args.ts";
import * as NodeConfig from "./NodeConfig.ts";

export const bunSqliteDriver: Sqlite.SqliteDriver = {
  open: (options) => SqliteClient.make(options),
};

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

export const makeCliLayer = (dataDirOverride: string | undefined) => {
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

export const buildNodeBanner = (
  nodeCfg: NodeConfig.GraceNodeConfig,
  dataDir: string,
  relayIdentity: RelayNodeClient.RelayNodeIdentity | undefined,
  user: { readonly username: string; readonly role: NodeConfig.GraceNodeConfig["role"] },
  options: { readonly serviceDetail?: string; readonly pairingCode?: string },
) => {
  const directHost = nodeCfg.host === "0.0.0.0" ? "127.0.0.1" : nodeCfg.host;
  const directUrl = `http://${directHost}:${nodeCfg.port}`;
  return formatNodeStartupBanner({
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

export const issueCodeForNode = Effect.fn("Cli.issueCodeForNode")(function* (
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

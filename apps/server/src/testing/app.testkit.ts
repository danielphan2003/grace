// @effect-diagnostics nodeBuiltinImport:off -- resolves fixture directory relative to testkit module path.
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

const bunSqliteDriver: Sqlite.SqliteDriver = {
  open: (options) => SqliteClient.make(options),
};

export interface TestAppOptions {
  readonly recognition?: ServerConfig.ServerConfig["Service"]["recognition"];
  readonly musicDir?: string | undefined;
  readonly trustProxyAuth?: boolean | undefined;
  readonly devUser?: Option.Option<string> | undefined;
  readonly audioMuseUrl?: Option.Option<string> | undefined;
  readonly audioMuseApiToken?: Option.Option<string> | undefined;
  readonly subsonicServiceUser?: Option.Option<string> | undefined;
  readonly subsonicServicePassword?: Option.Option<string> | undefined;
  readonly acquisitionUrl?: Option.Option<string> | undefined;
  readonly importUrl?: Option.Option<string> | undefined;
  readonly environmentName?: string | undefined;
  readonly oidcIssuer?: Option.Option<string> | undefined;
  readonly oidcClientId?: Option.Option<string> | undefined;
  readonly oidcRedirectUri?: string | undefined;
  readonly oidcScope?: string | undefined;
  readonly webOidcClientId?: Option.Option<string> | undefined;
  readonly webOidcIssuer?: Option.Option<string> | undefined;
  readonly webOidcRedirectUri?: Option.Option<string> | undefined;
}

const makeTestConfigLayer = (options: TestAppOptions = {}) =>
  Layer.succeed(ServerConfig.ServerConfig, {
    ...(options.recognition && { recognition: options.recognition }),
    host: "127.0.0.1",
    port: 0,
    unixSocket: Option.none(),
    dbPath: ":memory:",
    musicDir: options.musicDir ?? FIXTURES_TRACKS_DIR,
    webDistDir: Option.none(),
    version: "0.1.0-test",
    trustProxyAuth: options.trustProxyAuth ?? true,
    adminGroups: ["admins"],
    devUser: options.devUser ?? Option.some("danie"),
    scanOnStart: false,
    scanIntervalSec: 0,
    audioMuseUrl: options.audioMuseUrl ?? Option.none(),
    audioMuseApiToken: options.audioMuseApiToken ?? Option.none(),
    subsonicServiceUser: options.subsonicServiceUser ?? Option.none(),
    subsonicServicePassword: options.subsonicServicePassword ?? Option.none(),
    acquisitionUrl: options.acquisitionUrl ?? Option.none(),
    importUrl: options.importUrl ?? Option.none(),
    ...(options.environmentName !== undefined ? { environmentName: options.environmentName } : {}),
    ...(options.oidcIssuer !== undefined ? { oidcIssuer: options.oidcIssuer } : {}),
    ...(options.oidcClientId !== undefined ? { oidcClientId: options.oidcClientId } : {}),
    ...(options.oidcRedirectUri !== undefined ? { oidcRedirectUri: options.oidcRedirectUri } : {}),
    ...(options.oidcScope !== undefined ? { oidcScope: options.oidcScope } : {}),
    ...(options.webOidcClientId !== undefined ? { webOidcClientId: options.webOidcClientId } : {}),
    ...(options.webOidcIssuer !== undefined ? { webOidcIssuer: options.webOidcIssuer } : {}),
    ...(options.webOidcRedirectUri !== undefined
      ? { webOidcRedirectUri: options.webOidcRedirectUri }
      : {}),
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

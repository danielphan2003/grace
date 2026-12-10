import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpServer from "effect/http/HttpServer";
import * as Reactivity from "effect/reactivity/Reactivity";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as Main from "../Main.ts";
import * as Sqlite from "../persistence/Sqlite.ts";

const nodeSqliteDriver: Sqlite.SqliteDriver = {
  open: (options) => SqliteClient.make(options),
};

const testConfigLayer = Layer.succeed(ServerConfig.ServerConfig, {
  host: "127.0.0.1",
  port: 0,
  unixSocket: Option.none(),
  dbPath: ":memory:",
  musicDir: "./fixtures/tracks",
  version: "0.1.0-test",
});

const memorySqliteLayer = Sqlite.makeLayer(nodeSqliteDriver, {
  filename: ":memory:",
  backgroundMaintenance: false,
});

export const testServicesLayer = Main.services.pipe(
  Layer.provideMerge(memorySqliteLayer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(testConfigLayer),
  Layer.provideMerge(NodeServices.layer),
);

export const testHttpLayer = Main.router.pipe(
  Layer.provideMerge(memorySqliteLayer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(testConfigLayer),
  Layer.provideMerge(HttpServer.layerServices),
  Layer.provideMerge(NodeServices.layer),
);

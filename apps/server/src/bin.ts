import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Reactivity from "effect/reactivity/Reactivity";

import * as ServerConfig from "./config/ServerConfig.ts";
import * as Main from "./Main.ts";
import * as Sqlite from "./persistence/Sqlite.ts";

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

const appLayer = HttpRouter.serve(Main.router, {
  disableLogger: false,
}).pipe(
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

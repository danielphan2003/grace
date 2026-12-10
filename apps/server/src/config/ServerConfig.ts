import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

export interface ServerConfigShape {
  readonly host: string;
  readonly port: number;
  readonly unixSocket: Option.Option<string>;
  readonly dbPath: string;
  readonly musicDir: string;
  readonly version: string;
}

export class ServerConfig extends Context.Service<ServerConfig, ServerConfigShape>()(
  "@grace/server/config/ServerConfig",
) {}

export const layer = Layer.effect(
  ServerConfig,
  Effect.gen(function* () {
    const host = yield* Config.String("GRACE_HOST").pipe(Config.withDefault("127.0.0.1"));
    const port = yield* Config.Int("GRACE_PORT").pipe(Config.withDefault(3880));
    const unixSocket = yield* Config.String("GRACE_UNIX_SOCKET").pipe(Config.option);
    const dbPath = yield* Config.String("GRACE_DB_PATH").pipe(Config.withDefault("./grace.sqlite"));
    const musicDir = yield* Config.String("GRACE_MUSIC_DIR").pipe(Config.withDefault("./music"));
    const version = yield* Config.String("GRACE_VERSION").pipe(Config.withDefault("0.1.0"));

    return ServerConfig.of({
      host,
      port,
      unixSocket,
      dbPath,
      musicDir,
      version,
    });
  }),
);

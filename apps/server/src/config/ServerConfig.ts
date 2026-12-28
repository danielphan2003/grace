// @effect-diagnostics nodeBuiltinImport:off -- resolves bundled PWA assets relative to the executable when GRACE_WEB_DIST_DIR is unset.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  ProviderRegistry,
  RemoteRecognitionProvider,
  ShazamProvider,
  AcrCloudProvider,
  AuddProvider,
  AcoustIdProvider,
  RecognitionService,
} from "@grace/providers";
import * as Redacted from "effect/Redacted";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { DEFAULT_VERSION } from "../version.ts";

export const resolveBundledWebDistDir = (execPath = process.execPath): Option.Option<string> => {
  const execDir = NodePath.dirname(NodePath.resolve(execPath));
  const candidates = [
    NodePath.resolve(execDir, "..", "share", "grace", "web"),
    NodePath.resolve(execDir, "web"),
  ];
  for (const candidate of candidates) {
    if (NodeFS.existsSync(NodePath.join(candidate, "index.html"))) {
      return Option.some(candidate);
    }
  }
  return Option.none();
};

export class ServerConfig extends Context.Service<
  ServerConfig,
  {
    readonly recognition?: RecognitionService;
    readonly host: string;
    readonly port: number;
    readonly unixSocket: Option.Option<string>;
    readonly dbPath: string;
    readonly musicDir: string;
    readonly webDistDir: Option.Option<string>;
    readonly version: string;
    readonly trustProxyAuth: boolean;
    readonly adminGroups: ReadonlyArray<string>;
    readonly devUser: Option.Option<string>;
    readonly scanOnStart: boolean;
    readonly scanIntervalSec: number;
    readonly deferCoverOptimization?: boolean;
    readonly coverOptimizationDisabled?: boolean;
    readonly coverOptimizationBatchSize?: number;
    readonly watchMusicDir?: boolean;
    readonly watchDebounceMs?: number;
    readonly audioMuseUrl: Option.Option<string>;
    readonly acquisitionUrl?: Option.Option<string>;
    readonly importUrl?: Option.Option<string>;
    readonly audioMuseApiToken: Option.Option<string>;
    readonly lyricsEnrichConcurrency?: number;
    readonly albumUpgradeConcurrency?: number;
    readonly subsonicServiceUser: Option.Option<string>;
    readonly subsonicServicePassword: Option.Option<string>;
    readonly environmentName?: string;
    readonly environmentKind?: "remote" | "desktop";
    readonly publicOrigin?: Option.Option<string>;
    readonly relayEnabled?: boolean;
    readonly relayUrl?: Option.Option<string>;
    readonly relayDataDir?: Option.Option<string>;
    readonly relayNodeId?: Option.Option<string>;
    readonly streamTicketCleanupIntervalSec?: number;
  }
>()("@grace/server/config/ServerConfig") {}

const make = Effect.gen(function* () {
  const host = yield* Config.String("GRACE_HOST").pipe(Config.withDefault("127.0.0.1"));
  const port = yield* Config.Int("GRACE_PORT").pipe(Config.withDefault(3880));
  const unixSocket = yield* Config.String("GRACE_UNIX_SOCKET").pipe(Config.option);
  const dbPath = yield* Config.String("GRACE_DB_PATH").pipe(Config.withDefault("./grace.sqlite"));
  const musicDir = yield* Config.String("GRACE_MUSIC_DIR").pipe(Config.withDefault("./music"));
  const configuredWebDistDir = yield* Config.String("GRACE_WEB_DIST_DIR").pipe(Config.option);
  const webDistDir = Option.orElse(configuredWebDistDir, () => resolveBundledWebDistDir());
  const version = yield* Config.String("GRACE_VERSION").pipe(Config.withDefault(DEFAULT_VERSION));
  const trustProxyAuth = yield* Config.Boolean("GRACE_TRUST_PROXY_AUTH").pipe(
    Config.withDefault(false),
  );
  const adminGroupsRaw = yield* Config.String("GRACE_ADMIN_GROUPS").pipe(
    Config.withDefault("admins"),
  );
  const adminGroups = adminGroupsRaw
    .split(",")
    .map((group) => group.trim())
    .filter((group) => group.length > 0);
  const devUser = yield* Config.String("GRACE_DEV_USER").pipe(Config.option);
  const scanOnStart = yield* Config.Boolean("GRACE_SCAN_ON_START").pipe(Config.withDefault(false));
  const scanIntervalSec = yield* Config.Int("GRACE_SCAN_INTERVAL_SEC").pipe(Config.withDefault(0));
  const deferCoverOptimization = yield* Config.Boolean("GRACE_DEFER_COVER_OPTIMIZATION").pipe(
    Config.withDefault(true),
  );
  const coverOptimizationDisabled = yield* Config.Boolean("GRACE_COVER_OPTIMIZATION_DISABLED").pipe(
    Config.withDefault(false),
  );
  const coverOptimizationBatchSize = yield* Config.Int("GRACE_COVER_OPTIMIZATION_BATCH_SIZE").pipe(
    Config.withDefault(8),
  );
  const watchMusicDir = yield* Config.Boolean("GRACE_WATCH_MUSIC_DIR").pipe(
    Config.withDefault(true),
  );
  const watchDebounceMs = yield* Config.Int("GRACE_WATCH_DEBOUNCE_MS").pipe(
    Config.withDefault(2_500),
  );
  const audioMuseUrl = yield* Config.String("GRACE_AUDIOMUSE_URL").pipe(Config.option);
  const acquisitionUrl = yield* Config.String("GRACE_ACQUISITION_URL").pipe(Config.option);
  const importUrl = yield* Config.String("GRACE_IMPORT_URL").pipe(Config.option);
  const audioMuseApiToken = yield* Config.String("GRACE_AUDIOMUSE_API_TOKEN").pipe(Config.option);
  const lyricsEnrichConcurrency = yield* Config.Int("GRACE_LYRICS_ENRICH_CONCURRENCY").pipe(
    Config.withDefault(4),
  );
  const albumUpgradeConcurrency = yield* Config.Int("GRACE_ALBUM_UPGRADE_CONCURRENCY").pipe(
    Config.withDefault(4),
  );
  const subsonicServiceUser = yield* Config.String("GRACE_SUBSONIC_SERVICE_USER").pipe(
    Config.option,
  );
  const subsonicServicePassword = yield* Config.String("GRACE_SUBSONIC_SERVICE_PASSWORD").pipe(
    Config.option,
  );
  const environmentName = yield* Config.String("GRACE_ENVIRONMENT_NAME").pipe(
    Config.withDefault("Grace"),
  );
  const environmentKindRaw = yield* Config.String("GRACE_ENVIRONMENT_KIND").pipe(
    Config.withDefault("remote"),
  );
  const environmentKind: "remote" | "desktop" =
    environmentKindRaw.trim().toLowerCase() === "desktop" ? "desktop" : "remote";
  const publicOrigin = yield* Config.String("GRACE_PUBLIC_ORIGIN").pipe(Config.option);
  const relayEnabled = yield* Config.Boolean("GRACE_RELAY_ENABLED").pipe(Config.withDefault(false));
  const relayUrl = yield* Config.String("GRACE_RELAY_URL").pipe(Config.option);
  const relayDataDir = yield* Config.String("GRACE_RELAY_DATA_DIR").pipe(Config.option);
  const relayNodeId = yield* Config.String("GRACE_RELAY_NODE_ID").pipe(Config.option);
  const streamTicketCleanupIntervalSec = yield* Config.Int(
    "GRACE_STREAM_TICKET_CLEANUP_INTERVAL_SEC",
  ).pipe(Config.withDefault(60));

  const audd = yield* Config.Redacted("GRACE_AUDD_TOKEN").pipe(Config.option);
  const acoustId = yield* Config.Redacted("GRACE_ACOUSTID_TOKEN").pipe(Config.option);
  const acrHost = yield* Config.String("GRACE_ACRCLOUD_HOST").pipe(Config.option);
  const acrAccessKey = yield* Config.Redacted("GRACE_ACRCLOUD_ACCESS_KEY").pipe(Config.option);
  const acrAccessSecret = yield* Config.Redacted("GRACE_ACRCLOUD_ACCESS_SECRET").pipe(
    Config.option,
  );
  const acrcloud =
    Option.isSome(acrHost) && Option.isSome(acrAccessKey) && Option.isSome(acrAccessSecret)
      ? {
          host: acrHost.value,
          accessKey: Redacted.value(acrAccessKey.value),
          accessSecret: Redacted.value(acrAccessSecret.value),
        }
      : undefined;
  const acrCloud = acrcloud
    ? new AcrCloudProvider(acrcloud.host, acrcloud.accessKey, acrcloud.accessSecret)
    : new AcrCloudProvider();
  const remoteCredentials =
    acrcloud !== undefined || Option.isSome(audd) || Option.isSome(acoustId)
      ? {
          ...(acrcloud !== undefined ? { acrcloud } : {}),
          ...(Option.isSome(audd) ? { audd: { token: Redacted.value(audd.value) } } : {}),
          ...(Option.isSome(acoustId)
            ? { acoustid: { token: Redacted.value(acoustId.value) } }
            : {}),
        }
      : undefined;
  const recognitionProviders = [
    ...(Option.isSome(acquisitionUrl)
      ? [new RemoteRecognitionProvider(acquisitionUrl.value, fetch, remoteCredentials)]
      : []),
    new ShazamProvider(),
    acrCloud,
    new AuddProvider(Option.isSome(audd) ? Redacted.value(audd.value) : undefined),
    new AcoustIdProvider(Option.isSome(acoustId) ? Redacted.value(acoustId.value) : undefined),
  ];
  const recognition = new RecognitionService(new ProviderRegistry("server", recognitionProviders));

  return ServerConfig.of({
    recognition,
    host,
    port,
    unixSocket,
    dbPath,
    musicDir,
    webDistDir,
    version,
    trustProxyAuth,
    adminGroups,
    devUser,
    scanOnStart,
    scanIntervalSec,
    deferCoverOptimization,
    coverOptimizationDisabled,
    coverOptimizationBatchSize,
    watchMusicDir,
    watchDebounceMs,
    audioMuseUrl,
    acquisitionUrl,
    importUrl,
    audioMuseApiToken,
    lyricsEnrichConcurrency,
    albumUpgradeConcurrency,
    subsonicServiceUser,
    subsonicServicePassword,
    environmentName,
    environmentKind,
    publicOrigin,
    relayEnabled,
    relayUrl,
    relayDataDir,
    relayNodeId,
    streamTicketCleanupIntervalSec,
  });
});

export const layer = Layer.effect(ServerConfig, make);

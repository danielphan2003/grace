// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off -- encrypts stored provider environment secrets with a local key file beside the SQLite database and queries the private acquisition bridge status endpoint.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  ProviderEnvironmentUpdate,
  ProviderSettingsResponse,
  ProviderSetting,
} from "@grace/contracts";
import {
  ProviderRegistry,
  RemoteRecognitionProvider,
  type RemoteRecognitionCredentials,
  ShazamProvider,
  AcrCloudProvider,
  AuddProvider,
  AcoustIdProvider,
  RecognitionService,
} from "@grace/providers";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as ServerConfig from "../config/ServerConfig.ts";
import type * as LibraryStore from "./LibraryStore.ts";

class ProviderSettingsError extends Schema.TaggedError<ProviderSettingsError>()(
  "ProviderSettingsError",
  {
    operation: Schema.String,
  },
) {
  override get message() {
    return "Provider settings operation failed";
  }
}

interface ProviderVariableSpec {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly sensitive: boolean;
  readonly fallbackEnv?: string;
}

interface ProviderCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly variables: ReadonlyArray<ProviderVariableSpec>;
}

const PROVIDER_CATALOG: ReadonlyArray<ProviderCatalogEntry> = [
  {
    id: "shazam",
    name: "Shazam",
    description: "Local SongRec fingerprint lookup. Uses the installed songrec and ffmpeg tools.",
    variables: [],
  },
  {
    id: "acrcloud",
    name: "ACRCloud",
    description: "Full-track, cover, singing, and humming recognition using an ACRCloud project.",
    variables: [
      {
        name: "GRACE_ACRCLOUD_HOST",
        fallbackEnv: "ACRCLOUD_HOST",
        label: "Host",
        description: "Region host, for example identify-ap-southeast-1.acrcloud.com",
        sensitive: false,
      },
      {
        name: "GRACE_ACRCLOUD_ACCESS_KEY",
        fallbackEnv: "ACRCLOUD_ACCESS_KEY",
        label: "Access key",
        description: "ACRCloud project access key.",
        sensitive: true,
      },
      {
        name: "GRACE_ACRCLOUD_ACCESS_SECRET",
        fallbackEnv: "ACRCLOUD_ACCESS_SECRET",
        label: "Access secret",
        description: "ACRCloud project access secret.",
        sensitive: true,
      },
    ],
  },
  {
    id: "audd",
    name: "AudD",
    description: "Cloud music recognition fallback.",
    variables: [
      {
        name: "GRACE_AUDD_TOKEN",
        fallbackEnv: "AUDD_TOKEN",
        label: "API token",
        description: "AudD API token.",
        sensitive: true,
      },
    ],
  },
  {
    id: "acoustid",
    name: "AcoustID",
    description: "Acoustic fingerprint lookup through fpcalc.",
    variables: [
      {
        name: "GRACE_ACOUSTID_TOKEN",
        fallbackEnv: "ACOUSTID_TOKEN",
        label: "API key",
        description: "AcoustID application API key.",
        sensitive: true,
      },
    ],
  },
];

export const hasProvider = (providerId: string): boolean =>
  PROVIDER_CATALOG.some((provider) => provider.id === providerId);

const providerVariableById = new Map<string, Map<string, ProviderVariableSpec>>(
  PROVIDER_CATALOG.map((provider) => [
    provider.id,
    new Map(provider.variables.map((spec) => [spec.name, spec])),
  ]),
);

const providerVariableSpec = (providerId: string, name: string): ProviderVariableSpec => {
  const spec = providerVariableById.get(providerId)?.get(name);
  if (spec === undefined) {
    throw new Error(`Unknown provider variable: ${providerId}/${name}`);
  }
  return spec;
};

const keyCache = new Map<string, Buffer>();

const providerKeyPath = (dbPath: string): string | null =>
  dbPath === ":memory:" || dbPath.startsWith("file::memory:")
    ? null
    : NodePath.join(NodePath.dirname(dbPath), "provider-settings.key");

const loadKeySync = (dbPath: string): Buffer => {
  const envKey = process.env.GRACE_PROVIDER_SETTINGS_KEY?.trim();
  if (envKey) return NodeCrypto.createHash("sha256").update(envKey).digest();
  const path = providerKeyPath(dbPath);
  const cacheKey = path ?? `memory:${dbPath}`;
  const cached = keyCache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (path === null) {
    const generated = NodeCrypto.randomBytes(32);
    keyCache.set(cacheKey, generated);
    return generated;
  }
  let existing: Buffer | undefined;
  try {
    existing = NodeFS.readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (existing !== undefined) {
    if (existing.length !== 32) throw new Error("Invalid provider settings key");
    NodeFS.chmodSync(path, 0o600);
    keyCache.set(cacheKey, existing);
    return existing;
  }
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  const generated = NodeCrypto.randomBytes(32);
  try {
    NodeFS.writeFileSync(path, generated, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new Error("Could not initialize provider settings key", { cause: error });
    }
    const raced = NodeFS.readFileSync(path);
    if (raced.length !== 32) {
      throw new Error("Invalid provider settings key", { cause: error });
    }
    keyCache.set(cacheKey, raced);
    return raced;
  }
  NodeFS.chmodSync(path, 0o600);
  keyCache.set(cacheKey, generated);
  return generated;
};

const loadKey = (dbPath: string) =>
  Effect.try({
    try: () => loadKeySync(dbPath),
    catch: () => new ProviderSettingsError({ operation: "load provider settings key" }),
  });

const encryptSecret = (key: Buffer, plaintext: string): string => {
  const iv = NodeCrypto.randomBytes(12);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `v1.${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ciphertext.toString("base64url")}`;
};

const decryptSecret = (key: Buffer, stored: string): string | undefined => {
  if (!stored.startsWith("v1.")) return undefined;
  const parts = stored.split(".");
  if (parts.length !== 4) return undefined;
  try {
    const iv = Buffer.from(parts[1]!, "base64url");
    const tag = Buffer.from(parts[2]!, "base64url");
    const ciphertext = Buffer.from(parts[3]!, "base64url");
    const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    return undefined;
  }
};

const envValue = (
  env: Readonly<Record<string, string | undefined>>,
  spec: ProviderVariableSpec,
): string | undefined => {
  const primary = env[spec.name]?.trim();
  if (primary) return primary;
  const fallback = spec.fallbackEnv ? env[spec.fallbackEnv]?.trim() : undefined;
  return fallback && fallback.length > 0 ? fallback : undefined;
};

const buildRemoteCredentials = (
  acrHost: string | undefined,
  acrKey: string | undefined,
  acrSecret: string | undefined,
  audd: string | undefined,
  acoustid: string | undefined,
): RemoteRecognitionCredentials | undefined => {
  const acrcloud =
    acrHost && acrKey && acrSecret
      ? { host: acrHost, accessKey: acrKey, accessSecret: acrSecret }
      : undefined;
  const auddObj = audd ? { token: audd } : undefined;
  const acoustObj = acoustid ? { token: acoustid } : undefined;
  if (!acrcloud && !auddObj && !acoustObj) return undefined;
  return {
    ...(acrcloud ? { acrcloud } : {}),
    ...(auddObj ? { audd: auddObj } : {}),
    ...(acoustObj ? { acoustid: acoustObj } : {}),
  };
};

interface RemoteProviderStatus {
  readonly reachable: boolean;
  readonly healthById: ReadonlyMap<string, string>;
  readonly songrec: boolean;
  readonly fpcalc: boolean;
}

const unreachableRemoteStatus = (): RemoteProviderStatus => ({
  reachable: false,
  healthById: new Map<string, string>(),
  songrec: false,
  fpcalc: false,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const fetchRemoteProviderStatus = (acquisitionUrl: string | undefined) =>
  Effect.tryPromise({
    try: async (): Promise<RemoteProviderStatus> => {
      if (!acquisitionUrl) return unreachableRemoteStatus();
      const trimmed = acquisitionUrl.trim().replace(/\/+$/u, "");
      if (!trimmed) return unreachableRemoteStatus();
      const response = await fetch(`${trimmed}/providers/status`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(2_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return unreachableRemoteStatus();
      }
      const payload: unknown = await response.json();
      const providers =
        isRecord(payload) && Array.isArray(payload.providers) ? payload.providers : [];
      const healthById = new Map<string, string>();
      for (const entry of providers) {
        if (
          isRecord(entry) &&
          typeof entry.id === "string" &&
          isRecord(entry.health) &&
          typeof entry.health.state === "string"
        ) {
          healthById.set(entry.id, entry.health.state);
        }
      }
      const toolsAvailable =
        isRecord(payload) && isRecord(payload.toolsAvailable) ? payload.toolsAvailable : {};
      const shazamReady = healthById.get("shazam") === "ready";
      const songrec =
        typeof toolsAvailable.songrec === "boolean" ? toolsAvailable.songrec : shazamReady;
      const fpcalc = typeof toolsAvailable.fpcalc === "boolean" ? toolsAvailable.fpcalc : false;
      return { reachable: true, healthById, songrec, fpcalc };
    },
    catch: () => "remote_status_unavailable" as const,
  }).pipe(
    Effect.tapError((error) => Effect.logDebug("Remote provider status unavailable", error)),
    Effect.orElseSucceed(() => unreachableRemoteStatus()),
  );

const buildRecognitionService = (
  config: ServerConfig.ServerConfig["Service"],
  storedValues: ReadonlyMap<string, string>,
): RecognitionService => {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const [name, value] of storedValues) {
    if (value.length > 0) env[name] = value;
  }
  const acquisitionUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
  const acrHost = envValue(env, providerVariableSpec("acrcloud", "GRACE_ACRCLOUD_HOST"));
  const acrKey = envValue(env, providerVariableSpec("acrcloud", "GRACE_ACRCLOUD_ACCESS_KEY"));
  const acrSecret = envValue(env, providerVariableSpec("acrcloud", "GRACE_ACRCLOUD_ACCESS_SECRET"));
  const audd = envValue(env, providerVariableSpec("audd", "GRACE_AUDD_TOKEN"));
  const acoustid = envValue(env, providerVariableSpec("acoustid", "GRACE_ACOUSTID_TOKEN"));
  const remoteCredentials = buildRemoteCredentials(acrHost, acrKey, acrSecret, audd, acoustid);
  const providers = [
    ...(acquisitionUrl
      ? [new RemoteRecognitionProvider(acquisitionUrl, fetch, remoteCredentials)]
      : []),
    new ShazamProvider(),
    new AcrCloudProvider(acrHost, acrKey, acrSecret),
    new AuddProvider(audd),
    new AcoustIdProvider(acoustid),
  ];
  return new RecognitionService(new ProviderRegistry("server", providers));
};

interface ProviderState {
  readonly rawByProvider: ReadonlyMap<
    string,
    ReadonlyMap<string, { readonly value: string; readonly sensitive: boolean }>
  >;
  readonly storedValues: ReadonlyMap<string, string>;
  readonly hasStoredRows: boolean;
  readonly key: Buffer;
}

const readProviderState = Effect.fn("ProviderSettings.readProviderState")(function* (
  store: LibraryStore.LibraryStore["Service"],
  dbPath: string,
) {
  const rows = yield* store.listProviderEnvironment();
  const key = yield* loadKey(dbPath);
  const rawByProvider = new Map<
    string,
    Map<string, { readonly value: string; readonly sensitive: boolean }>
  >();
  const storedValues = new Map<string, string>();
  for (const row of rows) {
    let providerMap = rawByProvider.get(row.providerId);
    if (providerMap === undefined) {
      providerMap = new Map();
      rawByProvider.set(row.providerId, providerMap);
    }
    providerMap.set(row.name, { value: row.value, sensitive: row.sensitive });
    const decoded = row.sensitive ? decryptSecret(key, row.value) : row.value;
    if (decoded !== undefined && decoded.length > 0) storedValues.set(row.name, decoded);
  }
  return { rawByProvider, storedValues, hasStoredRows: rows.length > 0, key };
});

const resolveRecognitionService = (
  config: ServerConfig.ServerConfig["Service"],
  state: ProviderState,
): RecognitionService | undefined => {
  if (!state.hasStoredRows) return config.recognition;
  return buildRecognitionService(config, state.storedValues);
};

const buildProviderSettings = (
  config: ServerConfig.ServerConfig["Service"],
  state: ProviderState,
  remote: RemoteProviderStatus,
): ProviderSettingsResponse => {
  const recognition = resolveRecognitionService(config, state);
  const healthById = new Map((recognition?.status() ?? []).map((entry) => [entry.id, entry.state]));
  const providers: ProviderSetting[] = PROVIDER_CATALOG.map((provider) => {
    const environment = provider.variables.map((spec) => {
      const storedRow = state.rawByProvider.get(provider.id)?.get(spec.name);
      const storedValue = storedRow
        ? storedRow.sensitive
          ? decryptSecret(state.key, storedRow.value)
          : storedRow.value
        : undefined;
      const storedConfigured = storedValue !== undefined && storedValue.length > 0;
      const serverValue = storedConfigured ? undefined : envValue(process.env, spec);
      const serverConfigured = serverValue !== undefined && serverValue.length > 0;
      const value = storedConfigured ? storedValue : serverConfigured ? serverValue : "";
      return {
        name: spec.name,
        label: spec.label,
        description: spec.description,
        value: spec.sensitive ? "" : value,
        sensitive: spec.sensitive,
        configured: storedConfigured || serverConfigured,
        source: storedConfigured
          ? ("stored" as const)
          : serverConfigured
            ? ("server" as const)
            : ("none" as const),
      };
    });
    const localState = healthById.get(provider.id) ?? "disabled";
    const remoteState = remote.healthById.get(provider.id);
    const allConfigured = environment.length > 0 && environment.every((v) => v.configured);
    let effectiveState = localState;
    if (localState !== "ready") {
      if (provider.id === "shazam" && (remoteState === "ready" || remote.songrec)) {
        effectiveState = "ready";
      } else if (
        (provider.id === "acrcloud" || provider.id === "audd") &&
        (remoteState === "ready" || (allConfigured && remote.reachable))
      ) {
        effectiveState = "ready";
      } else if (
        provider.id === "acoustid" &&
        (remoteState === "ready" || (allConfigured && remote.fpcalc))
      ) {
        effectiveState = "ready";
      }
    }
    return {
      id: provider.id,
      name: provider.name,
      description: provider.description,
      capabilities: ["recognize"],
      supportedEnvironments: ["server", "desktop"],
      health: { state: effectiveState },
      environment,
    };
  });
  return { providers };
};

export const listProviderSettings = Effect.fn("ProviderSettings.list")(function* (
  config: ServerConfig.ServerConfig["Service"],
  store: LibraryStore.LibraryStore["Service"],
  dbPath: string,
) {
  const state = yield* readProviderState(store, dbPath);
  const remote = yield* fetchRemoteProviderStatus(
    Option.getOrUndefined(config.acquisitionUrl ?? Option.none()),
  );
  return buildProviderSettings(config, state, remote);
});

export const recognitionService = Effect.fn("ProviderSettings.recognitionService")(function* (
  config: ServerConfig.ServerConfig["Service"],
  store: LibraryStore.LibraryStore["Service"],
  dbPath: string,
) {
  const state = yield* readProviderState(store, dbPath);
  return resolveRecognitionService(config, state);
});

export const updateProviderEnvironment = Effect.fn("ProviderSettings.update")(function* (
  providerId: string,
  update: ProviderEnvironmentUpdate,
  config: ServerConfig.ServerConfig["Service"],
  store: LibraryStore.LibraryStore["Service"],
  dbPath: string,
) {
  const provider = PROVIDER_CATALOG.find((entry) => entry.id === providerId);
  if (provider === undefined) {
    return yield* new ProviderSettingsError({ operation: "unknown provider" });
  }
  const state = yield* readProviderState(store, dbPath);
  const existing = new Map(state.rawByProvider.get(providerId) ?? []);
  const inputByName = new Map(update.environment.map((entry) => [entry.name, entry]));
  const removeNames = new Set(update.remove ?? []);
  const nextRows: Array<{
    readonly name: string;
    readonly value: string;
    readonly sensitive: boolean;
  }> = [];
  const specsByName = new Map(provider.variables.map((spec) => [spec.name, spec]));
  for (const [name, row] of existing) {
    const spec = specsByName.get(name);
    if (spec === undefined) continue;
    if (removeNames.has(name)) continue;
    const input = inputByName.get(name);
    if (input?.value === undefined) {
      nextRows.push({ name, value: row.value, sensitive: row.sensitive });
      continue;
    }
    if (input.value.trim().length === 0) continue;
    const sensitive = spec.sensitive;
    nextRows.push({
      name,
      value: sensitive ? encryptSecret(state.key, input.value.trim()) : input.value.trim(),
      sensitive,
    });
  }
  for (const spec of provider.variables) {
    if (existing.has(spec.name) || removeNames.has(spec.name)) continue;
    const input = inputByName.get(spec.name);
    if (input?.value === undefined || input.value.trim().length === 0) continue;
    nextRows.push({
      name: spec.name,
      value: spec.sensitive ? encryptSecret(state.key, input.value.trim()) : input.value.trim(),
      sensitive: spec.sensitive,
    });
  }
  yield* store.replaceProviderEnvironment(providerId, nextRows);
  const updatedState = yield* readProviderState(store, dbPath);
  const remote = yield* fetchRemoteProviderStatus(
    Option.getOrUndefined(config.acquisitionUrl ?? Option.none()),
  );
  return buildProviderSettings(config, updatedState, remote);
});

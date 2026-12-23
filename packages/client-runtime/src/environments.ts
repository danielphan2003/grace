import type { GraceStorageHost } from "./host.ts";
import { parseEnvironmentCapabilities } from "./parsers.ts";

export type EnvironmentId = string;

export const LOCAL_ENVIRONMENT_ID = "local" as const;

export type EnvironmentKind = "local" | "remote";

export interface EnvironmentFeatures {
  readonly streaming: boolean;
  readonly transcode: boolean;
  readonly liveSync: boolean;
  readonly acquisition: boolean;
  readonly sonicRadio: boolean;
  readonly scan: boolean;
  readonly openSubsonic: boolean;
}

export interface EnvironmentCapabilities {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly kind: EnvironmentKind;
  readonly version: string;
  readonly features: EnvironmentFeatures;
}

export const LOCAL_ENVIRONMENT_CAPABILITIES: EnvironmentCapabilities = {
  environmentId: LOCAL_ENVIRONMENT_ID,
  name: "Local",
  kind: "local",
  version: "1",
  features: {
    streaming: false,
    transcode: false,
    liveSync: false,
    acquisition: false,
    sonicRadio: false,
    scan: false,
    openSubsonic: false,
  },
};

export type EnvironmentAuthKind = "bearer" | "oidc";

export type EnvironmentConnectionStatus =
  | "local"
  | "connecting"
  | "connected"
  | "offline"
  | "auth-required"
  | "error";

export interface LinkedEnvironmentConfig {
  readonly id: EnvironmentId;
  readonly name: string;
  readonly serverUrl: string;
  readonly authKind: EnvironmentAuthKind;
  readonly token?: string;
  readonly refreshToken?: string;
  readonly tokenExpiresAtMs?: number;
  readonly lastCapabilities?: EnvironmentCapabilities;
  readonly addedAtMs: number;
}

export const STORAGE_KEY_LINKED_ENVIRONMENTS = "grace.environments.v1";
export const STORAGE_KEY_ENVIRONMENT_FILTER = "grace.environments.filter.v1";

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return trimmed.slice(0, end);
}

export function scopedStorageKey(envId: EnvironmentId, baseKey: string): string {
  return `grace.env:${encodeURIComponent(envId)}:${baseKey}`;
}

export function encodeTrackRef(envId: EnvironmentId, trackId: string): string {
  if (envId.length === 0 || trackId.length === 0) {
    throw new Error("Invalid track reference");
  }
  return `${encodeURIComponent(envId)}:${trackId}`;
}

export function parseTrackRef(ref: string): { environmentId: EnvironmentId; trackId: string } {
  if (ref.length === 0) {
    throw new Error("Invalid track reference");
  }
  const sep = ref.indexOf(":");
  if (sep === -1) {
    return { environmentId: LOCAL_ENVIRONMENT_ID, trackId: ref };
  }
  if (sep === 0 || sep === ref.length - 1) {
    throw new Error("Invalid track reference");
  }
  const encodedEnv = ref.slice(0, sep);
  const trackId = ref.slice(sep + 1);
  let environmentId: string;
  try {
    environmentId = decodeURIComponent(encodedEnv);
  } catch {
    throw new Error("Invalid track reference");
  }
  if (environmentId.length === 0 || trackId.length === 0) {
    throw new Error("Invalid track reference");
  }
  return { environmentId, trackId };
}

export function mergeEnvironmentCapabilities(
  list: ReadonlyArray<EnvironmentCapabilities>,
): EnvironmentFeatures {
  let streaming = false;
  let transcode = false;
  let liveSync = false;
  let acquisition = false;
  let sonicRadio = false;
  let scan = false;
  let openSubsonic = false;
  for (const env of list) {
    streaming = streaming || env.features.streaming;
    transcode = transcode || env.features.transcode;
    liveSync = liveSync || env.features.liveSync;
    acquisition = acquisition || env.features.acquisition;
    sonicRadio = sonicRadio || env.features.sonicRadio;
    scan = scan || env.features.scan;
    openSubsonic = openSubsonic || env.features.openSubsonic;
  }
  return {
    streaming,
    transcode,
    liveSync,
    acquisition,
    sonicRadio,
    scan,
    openSubsonic,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

const isEnvironmentAuthKind = (value: unknown): value is EnvironmentAuthKind =>
  value === "bearer" || value === "oidc";

export function readLinkedEnvironments(
  storage: GraceStorageHost,
): ReadonlyArray<LinkedEnvironmentConfig> {
  let raw: string | null;
  try {
    raw = storage.getItem(STORAGE_KEY_LINKED_ENVIRONMENTS);
  } catch {
    return [];
  }
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const configs: Array<LinkedEnvironmentConfig> = [];
  for (const entry of parsed) {
    if (
      !isRecord(entry) ||
      !isNonEmptyString(entry.id) ||
      !isNonEmptyString(entry.name) ||
      !isNonEmptyString(entry.serverUrl) ||
      !isEnvironmentAuthKind(entry.authKind) ||
      typeof entry.addedAtMs !== "number" ||
      !Number.isFinite(entry.addedAtMs) ||
      entry.addedAtMs < 0
    ) {
      continue;
    }
    const serverUrl = normalizeServerUrl(entry.serverUrl);
    if (serverUrl.length === 0) continue;

    let lastCapabilities: EnvironmentCapabilities | undefined;
    if (entry.lastCapabilities !== undefined) {
      try {
        lastCapabilities = parseEnvironmentCapabilities(entry.lastCapabilities);
      } catch {
        lastCapabilities = undefined;
      }
    }

    configs.push({
      id: entry.id,
      name: entry.name,
      serverUrl,
      authKind: entry.authKind,
      ...(isNonEmptyString(entry.token) ? { token: entry.token } : {}),
      ...(isNonEmptyString(entry.refreshToken) ? { refreshToken: entry.refreshToken } : {}),
      ...(typeof entry.tokenExpiresAtMs === "number" &&
      Number.isFinite(entry.tokenExpiresAtMs) &&
      entry.tokenExpiresAtMs >= 0
        ? { tokenExpiresAtMs: entry.tokenExpiresAtMs }
        : {}),
      ...(lastCapabilities !== undefined ? { lastCapabilities } : {}),
      addedAtMs: entry.addedAtMs,
    });
  }
  return configs;
}

export function writeLinkedEnvironments(
  storage: GraceStorageHost,
  envs: ReadonlyArray<LinkedEnvironmentConfig>,
): void {
  try {
    storage.setItem(STORAGE_KEY_LINKED_ENVIRONMENTS, JSON.stringify(envs));
  } catch {
    // Ignore storage write failures in private browsing.
  }
}

export function upsertLinkedEnvironment(
  envs: ReadonlyArray<LinkedEnvironmentConfig>,
  next: LinkedEnvironmentConfig,
): ReadonlyArray<LinkedEnvironmentConfig> {
  const normalizedUrl = normalizeServerUrl(next.serverUrl);
  const normalizedNext: LinkedEnvironmentConfig = {
    ...next,
    serverUrl: normalizedUrl,
  };
  const out: Array<LinkedEnvironmentConfig> = [];
  let inserted = false;
  for (const env of envs) {
    const matches =
      env.id === normalizedNext.id || normalizeServerUrl(env.serverUrl) === normalizedUrl;
    if (matches) {
      if (!inserted) {
        out.push(normalizedNext);
        inserted = true;
      }
      continue;
    }
    out.push(env);
  }
  if (!inserted) {
    out.push(normalizedNext);
  }
  return out;
}

export function removeLinkedEnvironment(
  envs: ReadonlyArray<LinkedEnvironmentConfig>,
  id: EnvironmentId,
): ReadonlyArray<LinkedEnvironmentConfig> {
  return envs.filter((env) => env.id !== id);
}

export function readEnvironmentFilter(storage: GraceStorageHost): "all" | EnvironmentId {
  try {
    const raw = storage.getItem(STORAGE_KEY_ENVIRONMENT_FILTER);
    if (!raw || raw.trim() === "" || raw === "all") return "all";
    return raw;
  } catch {
    return "all";
  }
}

export function writeEnvironmentFilter(
  storage: GraceStorageHost,
  filter: "all" | EnvironmentId,
): void {
  try {
    const trimmed = filter.trim();
    storage.setItem(STORAGE_KEY_ENVIRONMENT_FILTER, trimmed.length > 0 ? trimmed : "all");
  } catch {
    // Ignore storage write failures in private browsing.
  }
}

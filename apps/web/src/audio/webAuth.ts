// @effect-diagnostics globalFetch:off globalDate:off -- browser auth and multi-environment server connection storage for Grace Web.
import {
  buildRelayVirtualServerUrl,
  createRelayWebFetch,
  LOCAL_ENVIRONMENT_ID,
  normalizeRelayConfig,
  normalizeServerUrl as normalizeBaseUrl,
  parseEnvironmentCapabilities,
  parseRelayPairingParams,
  readLinkedEnvironments,
  removeLinkedEnvironment,
  STORAGE_KEY_LINKED_ENVIRONMENTS,
  upsertLinkedEnvironment,
  writeLinkedEnvironments,
  type EnvironmentCapabilities,
  type EnvironmentId,
  type GraceStorageHost,
  type LinkedEnvironmentConfig,
  type RelayConfig,
} from "@grace/client-runtime";
import { isNonEmptyString } from "@grace/contracts";
import * as Predicate from "effect/Predicate";

const REMOTE_ENV_STORAGE_KEY = "grace.web.remoteEnv.v1";
const PROVISIONAL_PRIMARY_ENV_ID = "remote_primary";
const PROVISIONAL_ENV_PREFIX = "remote_provisional_";

export interface RemoteEnvCapabilities {
  readonly library: boolean;
  readonly scan: boolean;
  readonly onDemand: boolean;
  readonly sonicRadio: boolean;
  readonly devicePairing: boolean;
  readonly memories: boolean;
  readonly stats: boolean;
}

export const LOCAL_ONLY_CAPABILITIES: RemoteEnvCapabilities = {
  library: false,
  scan: false,
  onDemand: false,
  sonicRadio: false,
  devicePairing: false,
  memories: false,
  stats: false,
};

export const DEFAULT_REMOTE_CAPABILITIES: RemoteEnvCapabilities = {
  library: true,
  scan: true,
  onDemand: true,
  sonicRadio: true,
  devicePairing: true,
  memories: true,
  stats: true,
};

export interface RemoteEnvConnection {
  readonly serverUrl: string;
  readonly name: string;
  readonly token: string;
  readonly authKind: "bearer";
  readonly environmentId?: EnvironmentId;
  readonly relay?: RelayConfig;
  readonly capabilities?: RemoteEnvCapabilities;
  readonly envCapabilities?: EnvironmentCapabilities;
  readonly addedAtMs?: number;
}

export interface ParsedPairingLink {
  readonly serverUrl: string;
  readonly code: string;
  readonly relay?: RelayConfig;
}

export interface ServerProbeResult {
  readonly serverUrl: string;
  readonly name: string;
  readonly environmentId?: EnvironmentId;
  readonly capabilities: RemoteEnvCapabilities;
  readonly envCapabilities?: EnvironmentCapabilities;
  readonly reachable: boolean;
}

export interface PairingCodeChallenge {
  readonly serverUrl: string;
  readonly code: string;
  readonly secret: string;
  readonly expiresAtMs: number;
  readonly relay?: RelayConfig;
}

export interface PairHashResult {
  readonly handled: boolean;
  readonly ok: boolean;
  readonly connection?: RemoteEnvConnection;
  readonly error?: string;
}

const isLocalOrPrivateHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
};

const normalizeServerUrl = (raw?: string): string => {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    if (typeof window !== "undefined" && window.location?.origin) {
      const origin = normalizeBaseUrl(window.location.origin);
      if (origin && origin !== "null") return origin;
    }
    return "";
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed);
  let candidate = trimmed;
  if (!hasScheme) {
    const authority = trimmed.split("/")[0] ?? "";
    let hostPart: string;
    if (authority.startsWith("[")) {
      const end = authority.indexOf("]");
      hostPart = end > 0 ? authority.slice(1, end) : authority;
    } else if (authority.startsWith("::1")) {
      hostPart = "::1";
    } else {
      const colon = authority.indexOf(":");
      hostPart = colon >= 0 ? authority.slice(0, colon) : authority;
    }
    const scheme = isLocalOrPrivateHost(hostPart) ? "http://" : "https://";
    candidate = `${scheme}${trimmed}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("Enter a valid Grace server URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Server URL must use http:// or https://.");
  }
  return normalizeBaseUrl(`${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`);
};

const displayNameForServerUrl = (serverUrl: string): string => {
  try {
    return new URL(serverUrl).host;
  } catch {
    return serverUrl || "Grace server";
  }
};

export const browserStorageHost: GraceStorageHost = {
  getItem(key: string): string | null {
    try {
      if (typeof localStorage === "undefined") return null;
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string): void {
    try {
      if (typeof localStorage === "undefined") return;
      localStorage.setItem(key, value);
    } catch {
      // Storage can be disabled in private browsing.
    }
  },
  removeItem(key: string): void {
    try {
      if (typeof localStorage === "undefined") return;
      localStorage.removeItem(key);
    } catch {
      // Storage can be disabled in private browsing.
    }
  },
  listKeys(): ReadonlyArray<string> {
    try {
      if (typeof localStorage === "undefined") return [];
      const keys: Array<string> = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key !== null) keys.push(key);
      }
      return keys;
    } catch {
      return [];
    }
  },
};

const readBool = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

export const toRemoteEnvCapabilities = (
  caps: EnvironmentCapabilities,
  existing?: RemoteEnvCapabilities,
): RemoteEnvCapabilities => {
  const isRemoteLike = caps.kind !== "local";
  return {
    library: caps.features.streaming,
    scan: caps.features.scan,
    onDemand: caps.features.acquisition,
    sonicRadio: caps.features.sonicRadio,
    devicePairing: existing?.devicePairing ?? isRemoteLike,
    memories: existing?.memories ?? isRemoteLike,
    stats: existing?.stats ?? isRemoteLike,
  };
};

export const toEnvironmentCapabilities = (
  envId: EnvironmentId,
  name: string,
  caps?: RemoteEnvCapabilities,
  existing?: EnvironmentCapabilities,
): EnvironmentCapabilities => {
  if (existing !== undefined) {
    return {
      ...existing,
      environmentId: envId,
      name,
    };
  }
  const source = caps ?? DEFAULT_REMOTE_CAPABILITIES;
  return {
    environmentId: envId,
    name,
    kind: "remote",
    version: "1",
    features: {
      streaming: source.library,
      transcode: true,
      liveSync: true,
      acquisition: source.onDemand,
      sonicRadio: source.sonicRadio,
      scan: source.scan,
      openSubsonic: true,
    },
  };
};

const parseServerCapabilities = (
  raw: unknown,
  fallbackId = PROVISIONAL_PRIMARY_ENV_ID,
  fallbackName = "Grace server",
): {
  readonly capabilities: RemoteEnvCapabilities;
  readonly envCapabilities?: EnvironmentCapabilities;
} => {
  if (!Predicate.isObject(raw)) {
    return { capabilities: { ...DEFAULT_REMOTE_CAPABILITIES } };
  }
  try {
    const parsedEnvCaps = parseEnvironmentCapabilities(raw);
    return {
      capabilities: toRemoteEnvCapabilities(parsedEnvCaps),
      envCapabilities: parsedEnvCaps,
    };
  } catch {
    // Fall back to legacy capability fields.
  }
  const features = Predicate.isObject(raw.features) ? raw.features : raw;
  const auth = Predicate.isObject(raw.auth) ? raw.auth : raw;
  const capabilities: RemoteEnvCapabilities = {
    library:
      readBool(features.streaming) ?? readBool(features.library) ?? readBool(raw.library) ?? true,
    scan: readBool(features.scan) ?? readBool(raw.scan) ?? readBool(raw.libraryScan) ?? true,
    onDemand:
      readBool(features.acquisition) ??
      readBool(features.onDemand) ??
      readBool(raw.onDemand) ??
      readBool(features.discovery) ??
      readBool(raw.discovery) ??
      true,
    sonicRadio:
      readBool(features.sonicRadio) ??
      readBool(raw.sonicRadio) ??
      readBool(features.similarTracks) ??
      true,
    devicePairing:
      readBool(auth.pairing) ??
      readBool(raw.devicePairing) ??
      readBool(raw.pairing) ??
      readBool(features.devicePairing) ??
      true,
    memories: readBool(features.memories) ?? readBool(raw.memories) ?? true,
    stats:
      readBool(features.stats) ?? readBool(raw.stats) ?? readBool(features.listeningStats) ?? true,
  };
  const resolvedId = isNonEmptyString(raw.environmentId) ? raw.environmentId.trim() : fallbackId;
  const resolvedName = isNonEmptyString(raw.name)
    ? raw.name.trim()
    : isNonEmptyString(raw.serverName)
      ? raw.serverName.trim()
      : fallbackName;
  const resolvedKind: EnvironmentCapabilities["kind"] =
    raw.kind === "desktop" ? "desktop" : raw.kind === "local" ? "local" : "remote";
  const resolvedRelay =
    Predicate.isObject(raw.relay) &&
    isNonEmptyString(raw.relay.relayUrl) &&
    isNonEmptyString(raw.relay.nodeId)
      ? { relayUrl: raw.relay.relayUrl, nodeId: raw.relay.nodeId }
      : undefined;
  return {
    capabilities,
    envCapabilities: {
      environmentId: resolvedId,
      name: resolvedName,
      kind: resolvedKind,
      version: isNonEmptyString(raw.version) ? raw.version : "1",
      features: {
        streaming: capabilities.library,
        transcode: readBool(features.transcode) ?? true,
        liveSync: readBool(features.liveSync) ?? true,
        acquisition: capabilities.onDemand,
        sonicRadio: capabilities.sonicRadio,
        scan: capabilities.scan,
        openSubsonic: readBool(features.openSubsonic) ?? true,
      },
      ...(resolvedRelay !== undefined ? { relay: resolvedRelay } : {}),
    },
  };
};

const parseCapabilitiesRecord = (raw: unknown): RemoteEnvCapabilities | undefined => {
  if (!Predicate.isObject(raw)) return undefined;
  return parseServerCapabilities(raw).capabilities;
};

const parseStoredLegacyConnection = (raw: string | null): RemoteEnvConnection | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Predicate.isObject(parsed)) return null;
    if (
      typeof parsed.serverUrl !== "string" ||
      !isNonEmptyString(parsed.name) ||
      !isNonEmptyString(parsed.token) ||
      (parsed.authKind !== undefined && parsed.authKind !== "bearer")
    ) {
      return null;
    }
    const capabilities = parseCapabilitiesRecord(parsed.capabilities);
    return {
      serverUrl: normalizeBaseUrl(parsed.serverUrl),
      name: parsed.name,
      token: parsed.token,
      authKind: "bearer",
      ...(isNonEmptyString(parsed.environmentId) ? { environmentId: parsed.environmentId } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
    };
  } catch {
    return null;
  }
};

const configToConnection = (
  config: LinkedEnvironmentConfig,
  extraRemoteCaps?: RemoteEnvCapabilities,
): RemoteEnvConnection => {
  const envCaps = config.lastCapabilities;
  const capabilities = envCaps
    ? toRemoteEnvCapabilities(envCaps, extraRemoteCaps)
    : (extraRemoteCaps ?? { ...DEFAULT_REMOTE_CAPABILITIES });
  const relay = config.relay !== undefined ? normalizeRelayConfig(config.relay) : undefined;
  return {
    serverUrl: normalizeBaseUrl(config.serverUrl),
    name: config.name,
    token: config.token ?? "",
    authKind: config.authKind,
    environmentId: config.id,
    ...(relay !== undefined ? { relay } : {}),
    capabilities,
    ...(envCaps !== undefined ? { envCapabilities: envCaps } : {}),
    addedAtMs: config.addedAtMs,
  };
};

const connectionToConfig = (
  conn: RemoteEnvConnection,
  fallbackId: EnvironmentId,
  existing?: LinkedEnvironmentConfig,
): LinkedEnvironmentConfig => {
  const id = conn.environmentId || existing?.id || fallbackId;
  const serverUrl = normalizeBaseUrl(conn.serverUrl);
  const relay = conn.relay !== undefined ? normalizeRelayConfig(conn.relay) : undefined;
  const envCaps =
    conn.envCapabilities ??
    (conn.capabilities !== undefined
      ? toEnvironmentCapabilities(id, conn.name, conn.capabilities, existing?.lastCapabilities)
      : existing?.lastCapabilities);
  return {
    id,
    name: conn.name,
    serverUrl,
    authKind: "bearer",
    ...(conn.token ? { token: conn.token } : {}),
    ...(relay !== undefined ? { relay } : {}),
    ...(envCaps !== undefined ? { lastCapabilities: envCaps } : {}),
    addedAtMs: conn.addedAtMs ?? existing?.addedAtMs ?? Date.now(),
  };
};

const allocateProvisionalEnvId = (
  existing: ReadonlyArray<LinkedEnvironmentConfig>,
): EnvironmentId => {
  const ids = new Set(existing.map((item) => item.id));
  if (!ids.has(PROVISIONAL_PRIMARY_ENV_ID)) return PROVISIONAL_PRIMARY_ENV_ID;
  let index = 2;
  while (ids.has(`${PROVISIONAL_ENV_PREFIX}${index}`)) {
    index += 1;
  }
  return `${PROVISIONAL_ENV_PREFIX}${index}`;
};

const syncLegacyPrimaryStorage = (connections: ReadonlyArray<RemoteEnvConnection>): void => {
  const primary = connections[0];
  if (!primary || !primary.token) {
    browserStorageHost.removeItem(REMOTE_ENV_STORAGE_KEY);
    return;
  }
  const legacyPayload: RemoteEnvConnection = {
    serverUrl: primary.serverUrl,
    name: primary.name,
    token: primary.token,
    authKind: "bearer",
    ...(primary.environmentId !== undefined ? { environmentId: primary.environmentId } : {}),
    ...(primary.relay !== undefined ? { relay: primary.relay } : {}),
    ...(primary.capabilities !== undefined ? { capabilities: primary.capabilities } : {}),
  };
  browserStorageHost.setItem(REMOTE_ENV_STORAGE_KEY, JSON.stringify(legacyPayload));
};

const restoreDesktopCapabilitiesFromRaw = (
  configs: ReadonlyArray<LinkedEnvironmentConfig>,
): ReadonlyArray<LinkedEnvironmentConfig> => {
  const raw = browserStorageHost.getItem(STORAGE_KEY_LINKED_ENVIRONMENTS);
  if (!raw) return configs;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return configs;
  }
  if (!Array.isArray(parsed)) return configs;
  const desktopCapsById = new Map<EnvironmentId, EnvironmentCapabilities>();
  for (const entry of parsed) {
    if (
      Predicate.isObject(entry) &&
      isNonEmptyString(entry.id) &&
      Predicate.isObject(entry.lastCapabilities) &&
      entry.lastCapabilities.kind === "desktop"
    ) {
      const recovered = parseServerCapabilities(
        entry.lastCapabilities,
        entry.id,
        isNonEmptyString(entry.name) ? entry.name : "Grace server",
      ).envCapabilities;
      if (recovered !== undefined) {
        desktopCapsById.set(entry.id, recovered);
      }
    }
  }
  if (desktopCapsById.size === 0) return configs;
  return configs.map((cfg) => {
    const recovered = desktopCapsById.get(cfg.id);
    if (recovered === undefined || cfg.lastCapabilities !== undefined) return cfg;
    return { ...cfg, lastCapabilities: recovered };
  });
};

const extraRemoteCapsById = new Map<EnvironmentId, RemoteEnvCapabilities>();
let memoryConnections: Array<RemoteEnvConnection> = [];
const connectionListeners = new Set<() => void>();
let cachedConnections: ReadonlyArray<RemoteEnvConnection> | null = null;
let cachedConnectionsStorage: Storage | null = null;
const observedStorageWindows = new WeakSet<object>();

const readLocalStorage = (): Storage | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

const invalidateConnectionsCache = (): void => {
  cachedConnections = null;
  cachedConnectionsStorage = null;
};

const emitConnections = (next: ReadonlyArray<RemoteEnvConnection>): void => {
  memoryConnections = [...next];
  cachedConnections = memoryConnections;
  cachedConnectionsStorage = readLocalStorage();
  for (const listener of connectionListeners) {
    listener();
  }
};

const ensureStorageListener = (): void => {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  if (observedStorageWindows.has(window)) return;
  observedStorageWindows.add(window);
  window.addEventListener("storage", (event) => {
    if (
      event.key !== null &&
      event.key !== STORAGE_KEY_LINKED_ENVIRONMENTS &&
      event.key !== REMOTE_ENV_STORAGE_KEY
    ) {
      return;
    }
    invalidateConnectionsCache();
    if (readLocalStorage() !== null) {
      emitConnections(loadAndMigrateConnections());
    }
  });
};

const loadAndMigrateConnections = (): ReadonlyArray<RemoteEnvConnection> => {
  ensureStorageListener();
  const storage = readLocalStorage();
  if (storage === null) {
    return memoryConnections;
  }
  if (cachedConnections !== null && cachedConnectionsStorage === storage) {
    return cachedConnections;
  }
  const linked = restoreDesktopCapabilitiesFromRaw(readLinkedEnvironments(browserStorageHost));
  if (linked.length > 0) {
    const connections = linked.map((cfg) =>
      configToConnection(cfg, extraRemoteCapsById.get(cfg.id)),
    );
    memoryConnections = connections;
    cachedConnections = connections;
    cachedConnectionsStorage = storage;
    return connections;
  }

  const legacyRaw = browserStorageHost.getItem(REMOTE_ENV_STORAGE_KEY);
  const legacy = parseStoredLegacyConnection(legacyRaw);
  if (legacy !== null) {
    const envId = legacy.environmentId || PROVISIONAL_PRIMARY_ENV_ID;
    if (legacy.capabilities !== undefined) {
      extraRemoteCapsById.set(envId, legacy.capabilities);
    }
    const migrated = connectionToConfig(legacy, envId);
    writeLinkedEnvironments(browserStorageHost, [migrated]);
    const connections = [configToConnection(migrated, legacy.capabilities)];
    memoryConnections = connections;
    cachedConnections = connections;
    cachedConnectionsStorage = storage;
    return connections;
  }

  memoryConnections = [];
  cachedConnections = memoryConnections;
  cachedConnectionsStorage = storage;
  return memoryConnections;
};

if (typeof localStorage !== "undefined") {
  loadAndMigrateConnections();
}

export const subscribeRemoteConnection = (listener: () => void): (() => void) => {
  connectionListeners.add(listener);
  return () => {
    connectionListeners.delete(listener);
  };
};

export const getRemoteConnections = (): ReadonlyArray<RemoteEnvConnection> =>
  loadAndMigrateConnections();

export const getRemoteConnection = (): RemoteEnvConnection | null =>
  getRemoteConnections()[0] ?? null;

export const getRemoteConnectionById = (envId: EnvironmentId): RemoteEnvConnection | null => {
  if (!envId || envId === LOCAL_ENVIRONMENT_ID) return null;
  return getRemoteConnections().find((conn) => conn.environmentId === envId) ?? null;
};

export const findRemoteConnectionForUrl = (url: string): RemoteEnvConnection | null => {
  const trimmed = url.trim();
  if (!/^https?:\/\//iu.test(trimmed)) return null;
  const connections = getRemoteConnections();
  let best: RemoteEnvConnection | null = null;
  for (const conn of connections) {
    if (!conn.serverUrl) continue;
    if (
      trimmed === conn.serverUrl ||
      trimmed.startsWith(`${conn.serverUrl}/`) ||
      trimmed.startsWith(`${conn.serverUrl}?`)
    ) {
      if (best === null || conn.serverUrl.length > best.serverUrl.length) {
        best = conn;
      }
    }
  }
  return best;
};

export const hasRemoteConnection = (): boolean => getRemoteConnections().length > 0;

export const getRemoteServerUrl = (): string => getRemoteConnection()?.serverUrl ?? "";

export const getAuthHeaders = (): Record<string, string> => {
  const conn = getRemoteConnection();
  return conn?.token ? { Authorization: `Bearer ${conn.token}` } : {};
};

export const getAuthHeadersForEnv = (envId: EnvironmentId): Record<string, string> => {
  const conn = getRemoteConnectionById(envId);
  return conn?.token ? { Authorization: `Bearer ${conn.token}` } : {};
};

export const resolveRemoteApiUrl = (path: string): string => {
  if (/^https?:\/\//iu.test(path)) return path;
  const base = getRemoteServerUrl();
  if (!base) return path;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${base}${normalizedPath}`;
};

export const resolveEnvApiUrl = (envId: EnvironmentId, path: string): string => {
  if (/^https?:\/\//iu.test(path)) return path;
  const conn = getRemoteConnectionById(envId);
  if (!conn?.serverUrl) return path;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${conn.serverUrl}${normalizedPath}`;
};

const buildWsUrl = (base: string, ticket?: string): string => {
  const url = new URL("/api/ws", base ? `${base}/` : location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (ticket) url.searchParams.set("ticket", ticket);
  return url.href;
};

export const resolveRemoteWsUrl = (ticket?: string): string =>
  buildWsUrl(getRemoteServerUrl(), ticket);

export const resolveEnvWsUrl = (envId: EnvironmentId, ticket?: string): string =>
  buildWsUrl(getRemoteConnectionById(envId)?.serverUrl ?? "", ticket);

const dynamicGlobalFetch: typeof globalThis.fetch = (...args) => globalThis.fetch(...args);
const relayFetchCache = new Map<string, typeof globalThis.fetch>();

const getFetchForRelay = (relay: RelayConfig | undefined): typeof globalThis.fetch => {
  if (relay === undefined) return dynamicGlobalFetch;
  const key = `${relay.relayUrl}\0${relay.nodeId}\0${relay.e2eeKey}`;
  const cached = relayFetchCache.get(key);
  if (cached !== undefined) return cached;
  const created = createRelayWebFetch(relay, dynamicGlobalFetch);
  relayFetchCache.set(key, created);
  return created;
};

export const getFetchForEnv = (envId?: EnvironmentId): typeof globalThis.fetch => {
  if (!envId || envId === LOCAL_ENVIRONMENT_ID) return dynamicGlobalFetch;
  const conn = getRemoteConnectionById(envId);
  return getFetchForRelay(conn?.relay);
};

const logoutConnection = (conn: RemoteEnvConnection): void => {
  if (!conn.token || typeof fetch !== "function") return;
  const base = conn.serverUrl;
  const url = base ? `${base}/api/auth/logout` : "/api/auth/logout";
  const fetchFn = getFetchForRelay(conn.relay);
  void fetchFn(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${conn.token}` },
  }).catch(() => undefined);
};

const resolveValidatedRelay = (relay?: RelayConfig): RelayConfig | undefined => {
  if (relay === undefined) return undefined;
  const normalized = normalizeRelayConfig(relay);
  if (normalized === undefined) {
    throw new Error("Invalid relay configuration.");
  }
  return normalized;
};

const resolveAuthServerUrl = (rawServerUrl?: string, relay?: RelayConfig): string => {
  const trimmed = (rawServerUrl ?? "").trim();
  if (!trimmed && relay !== undefined) {
    return buildRelayVirtualServerUrl(relay.nodeId);
  }
  return normalizeServerUrl(rawServerUrl);
};

const upsertRemoteConnection = (conn: RemoteEnvConnection): RemoteEnvConnection => {
  const cleanUrl = normalizeBaseUrl(conn.serverUrl);
  const existingConnections = getRemoteConnections();
  const existingConfigs = existingConnections.map((item) =>
    connectionToConfig(item, item.environmentId ?? PROVISIONAL_PRIMARY_ENV_ID),
  );
  const matched = existingConfigs.find(
    (item) =>
      (conn.environmentId !== undefined && item.id === conn.environmentId) ||
      normalizeBaseUrl(item.serverUrl) === cleanUrl ||
      (conn.relay !== undefined &&
        item.relay !== undefined &&
        item.relay.relayUrl === conn.relay.relayUrl &&
        item.relay.nodeId === conn.relay.nodeId),
  );
  const targetId = conn.environmentId ?? matched?.id ?? allocateProvisionalEnvId(existingConfigs);
  if (conn.capabilities !== undefined) {
    extraRemoteCapsById.set(targetId, conn.capabilities);
  }
  const nextConfig = connectionToConfig(
    { ...conn, serverUrl: cleanUrl, environmentId: targetId },
    targetId,
    matched,
  );
  const updatedConfigs = upsertLinkedEnvironment(existingConfigs, nextConfig);
  if (typeof localStorage !== "undefined") {
    writeLinkedEnvironments(browserStorageHost, updatedConfigs);
  }
  const nextConnections = updatedConfigs.map((cfg) =>
    configToConnection(cfg, extraRemoteCapsById.get(cfg.id)),
  );
  syncLegacyPrimaryStorage(nextConnections);
  emitConnections(nextConnections);
  return nextConnections.find((item) => item.environmentId === targetId)!;
};

export const removeRemoteConnection = (envId: EnvironmentId): void => {
  if (!envId || envId === LOCAL_ENVIRONMENT_ID) return;
  const existingConnections = getRemoteConnections();
  const target = existingConnections.find((item) => item.environmentId === envId);
  const existingConfigs = existingConnections.map((item) =>
    connectionToConfig(item, item.environmentId ?? PROVISIONAL_PRIMARY_ENV_ID),
  );
  const updatedConfigs = removeLinkedEnvironment(existingConfigs, envId);
  extraRemoteCapsById.delete(envId);

  if (typeof localStorage !== "undefined") {
    if (updatedConfigs.length === 0) {
      browserStorageHost.removeItem(STORAGE_KEY_LINKED_ENVIRONMENTS);
    } else {
      writeLinkedEnvironments(browserStorageHost, updatedConfigs);
    }
  }

  const nextConnections = updatedConfigs.map((cfg) =>
    configToConnection(cfg, extraRemoteCapsById.get(cfg.id)),
  );
  syncLegacyPrimaryStorage(nextConnections);
  emitConnections(nextConnections);

  if (target) logoutConnection(target);
};

export const renameRemoteConnection = (envId: EnvironmentId, name: string): void => {
  const trimmed = name.trim();
  if (!trimmed || !envId || envId === LOCAL_ENVIRONMENT_ID) return;
  const existingConnections = getRemoteConnections();
  const target = existingConnections.find((item) => item.environmentId === envId);
  if (!target) return;
  const existingConfigs = existingConnections.map((item) =>
    connectionToConfig(item, item.environmentId ?? PROVISIONAL_PRIMARY_ENV_ID),
  );
  const updatedConfigs: Array<LinkedEnvironmentConfig> = [];
  for (const cfg of existingConfigs) {
    if (cfg.id === envId) {
      updatedConfigs.push({
        id: cfg.id,
        name: trimmed,
        serverUrl: cfg.serverUrl,
        authKind: cfg.authKind,
        ...(cfg.token !== undefined ? { token: cfg.token } : {}),
        ...(cfg.relay !== undefined ? { relay: cfg.relay } : {}),
        ...(cfg.lastCapabilities !== undefined
          ? { lastCapabilities: { ...cfg.lastCapabilities, name: trimmed } }
          : {}),
        addedAtMs: cfg.addedAtMs,
      });
    } else {
      updatedConfigs.push(cfg);
    }
  }
  if (typeof localStorage !== "undefined") {
    writeLinkedEnvironments(browserStorageHost, updatedConfigs);
  }
  const nextConnections = updatedConfigs.map((cfg) =>
    configToConnection(cfg, extraRemoteCapsById.get(cfg.id)),
  );
  syncLegacyPrimaryStorage(nextConnections);
  emitConnections(nextConnections);
};

export const updateRemoteConnectionCapabilities = (
  envId: EnvironmentId,
  nextId: EnvironmentId,
  name: string,
  caps: EnvironmentCapabilities,
): void => {
  if (!envId || envId === LOCAL_ENVIRONMENT_ID) return;
  const existingConnections = getRemoteConnections();
  const target = existingConnections.find((item) => item.environmentId === envId);
  if (!target) return;

  const collision =
    nextId !== envId && existingConnections.some((item) => item.environmentId === nextId);
  const resolvedId = collision ? envId : nextId;
  const resolvedName = name.trim() || target.name;
  const normalizedCaps: EnvironmentCapabilities = {
    ...caps,
    environmentId: resolvedId,
    name: resolvedName,
  };
  const existingExtra = extraRemoteCapsById.get(envId);
  if (resolvedId !== envId) {
    extraRemoteCapsById.delete(envId);
  }
  extraRemoteCapsById.set(resolvedId, toRemoteEnvCapabilities(normalizedCaps, existingExtra));

  const existingConfigs = existingConnections.map((item) =>
    connectionToConfig(item, item.environmentId ?? PROVISIONAL_PRIMARY_ENV_ID),
  );
  const updatedConfigs: Array<LinkedEnvironmentConfig> = [];
  for (const cfg of existingConfigs) {
    if (cfg.id === envId) {
      updatedConfigs.push({
        id: resolvedId,
        name: resolvedName,
        serverUrl: cfg.serverUrl,
        authKind: cfg.authKind,
        ...(cfg.token !== undefined ? { token: cfg.token } : {}),
        ...(cfg.relay !== undefined ? { relay: cfg.relay } : {}),
        lastCapabilities: normalizedCaps,
        addedAtMs: cfg.addedAtMs,
      });
    } else {
      updatedConfigs.push(cfg);
    }
  }
  if (typeof localStorage !== "undefined") {
    writeLinkedEnvironments(browserStorageHost, updatedConfigs);
  }
  const nextConnections = updatedConfigs.map((cfg) =>
    configToConnection(cfg, extraRemoteCapsById.get(cfg.id)),
  );
  syncLegacyPrimaryStorage(nextConnections);
  emitConnections(nextConnections);
};

export const disconnectRemote = (envId?: EnvironmentId): void => {
  if (envId !== undefined) {
    removeRemoteConnection(envId);
    return;
  }
  const existing = getRemoteConnections();
  extraRemoteCapsById.clear();
  browserStorageHost.removeItem(STORAGE_KEY_LINKED_ENVIRONMENTS);
  browserStorageHost.removeItem(REMOTE_ENV_STORAGE_KEY);
  emitConnections([]);
  for (const conn of existing) {
    logoutConnection(conn);
  }
};

const hasAnyRelayParam = (params: URLSearchParams): boolean =>
  Boolean(params.get("relay")?.trim() || params.get("node")?.trim() || params.get("e2ee")?.trim());

const resolvePairingServerUrl = (
  params: URLSearchParams,
  relay: RelayConfig | undefined,
  fallback: () => string,
): string => {
  const serverParam = params.get("server")?.trim();
  if (serverParam) return normalizeServerUrl(serverParam);
  if (relay !== undefined) return buildRelayVirtualServerUrl(relay.nodeId);
  return fallback();
};

export const parsePairingLink = (rawInput: string): ParsedPairingLink | null => {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  const extractRelay = (params: URLSearchParams): RelayConfig | undefined => {
    const relay = parseRelayPairingParams(params);
    if (hasAnyRelayParam(params) && relay === undefined) {
      throw new Error("Invalid relay pairing parameters.");
    }
    return relay;
  };

  if (/^grace:\/\/pair(?:[/?#]|$)/iu.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error("Enter a valid Grace pairing link.");
    }
    const params = parsed.searchParams;
    const code = (params.get("code") ?? params.get("pair") ?? "").trim();
    if (!code) {
      throw new Error("Pairing link is missing a pairing code.");
    }
    const relay = extractRelay(params);
    const serverUrl = resolvePairingServerUrl(params, relay, () => normalizeServerUrl(undefined));
    return {
      serverUrl,
      code,
      ...(relay !== undefined ? { relay } : {}),
    };
  }

  if (trimmed.startsWith("#")) {
    const params = new URLSearchParams(trimmed.slice(1));
    const code = (params.get("pair") ?? params.get("code") ?? "").trim();
    if (!code) return null;
    const relay = extractRelay(params);
    const serverUrl = resolvePairingServerUrl(params, relay, () => normalizeServerUrl(undefined));
    return {
      serverUrl,
      code,
      ...(relay !== undefined ? { relay } : {}),
    };
  }

  if (/^https?:\/\//iu.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    const hashRaw = parsed.hash.replace(/^#/u, "");
    const hashParams = hashRaw ? new URLSearchParams(hashRaw) : null;
    const hashCode = (hashParams?.get("pair") ?? hashParams?.get("code") ?? "").trim();
    const queryCode = (
      parsed.searchParams.get("pair") ??
      parsed.searchParams.get("code") ??
      ""
    ).trim();
    const activeParams = hashCode ? hashParams! : queryCode ? parsed.searchParams : null;
    const code = hashCode || queryCode;
    if (!activeParams || !code) return null;

    const relay = extractRelay(activeParams);
    const serverUrl = resolvePairingServerUrl(activeParams, relay, () =>
      normalizeBaseUrl(parsed.origin),
    );
    return {
      serverUrl,
      code,
      ...(relay !== undefined ? { relay } : {}),
    };
  }

  return null;
};

export const probeServer = async (
  rawServerUrl?: string,
  relay?: RelayConfig,
): Promise<ServerProbeResult> => {
  const normalizedRelay = resolveValidatedRelay(relay);
  const serverUrl = resolveAuthServerUrl(rawServerUrl, normalizedRelay);
  const fetchFn = getFetchForRelay(normalizedRelay);
  const capRes = await fetchFn(`${serverUrl}/api/capabilities`).catch(() => null);

  let capRaw: unknown = null;
  if (capRes !== null && capRes.ok) {
    capRaw = (await capRes.json().catch(() => null)) as unknown;
  }

  const reachable =
    capRes !== null && (capRes.ok || capRes.status === 401 || capRes.status === 404);

  const fallbackName = displayNameForServerUrl(serverUrl);
  const name =
    Predicate.isObject(capRaw) && isNonEmptyString(capRaw.name)
      ? capRaw.name.trim()
      : Predicate.isObject(capRaw) && isNonEmptyString(capRaw.serverName)
        ? capRaw.serverName.trim()
        : fallbackName;
  const environmentId =
    Predicate.isObject(capRaw) && isNonEmptyString(capRaw.environmentId)
      ? capRaw.environmentId.trim()
      : undefined;
  const parsed = parseServerCapabilities(capRaw, environmentId ?? PROVISIONAL_PRIMARY_ENV_ID, name);

  return {
    serverUrl,
    name,
    ...(environmentId !== undefined ? { environmentId } : {}),
    capabilities: parsed.capabilities,
    ...(parsed.envCapabilities !== undefined ? { envCapabilities: parsed.envCapabilities } : {}),
    reachable,
  };
};

const buildRemoteEnvConnection = (
  serverUrl: string,
  token: string,
  relay: RelayConfig | undefined,
  probe: ServerProbeResult | null,
): RemoteEnvConnection => ({
  serverUrl,
  name: probe?.name ?? displayNameForServerUrl(serverUrl),
  token,
  authKind: "bearer",
  ...(probe?.environmentId !== undefined ? { environmentId: probe.environmentId } : {}),
  ...(relay !== undefined ? { relay } : {}),
  capabilities: probe?.capabilities ?? DEFAULT_REMOTE_CAPABILITIES,
  ...(probe?.envCapabilities !== undefined ? { envCapabilities: probe.envCapabilities } : {}),
});

export const connectWithPairCode = async (
  rawServerUrl: string | undefined,
  rawCode: string,
  label = "Grace Web",
  relay?: RelayConfig,
): Promise<RemoteEnvConnection> => {
  const normalizedRelay = resolveValidatedRelay(relay);
  const serverUrl = resolveAuthServerUrl(rawServerUrl, normalizedRelay);
  const code = rawCode.trim();
  if (!code) {
    throw new Error("Enter a pairing code.");
  }
  const fetchFn = getFetchForRelay(normalizedRelay);
  const res = await fetchFn(`${serverUrl}/api/auth/mobile-exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, label }),
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error("Pairing code is invalid or expired.");
  }
  if (!res.ok) {
    throw new Error(`Pairing failed (HTTP ${res.status}).`);
  }
  const raw = (await res.json()) as unknown;
  if (!Predicate.isObject(raw) || !isNonEmptyString(raw.token)) {
    throw new Error("Server returned an invalid pairing response.");
  }
  const probe = await probeServer(serverUrl, normalizedRelay).catch(() => null);
  const connection = buildRemoteEnvConnection(serverUrl, raw.token, normalizedRelay, probe);
  return upsertRemoteConnection(connection);
};

export const completePairHashIfPresent = async (): Promise<PairHashResult> => {
  if (typeof window === "undefined" || !window.location?.hash) {
    return { handled: false, ok: false };
  }
  const rawHash = window.location.hash.replace(/^#/u, "");
  if (!rawHash) return { handled: false, ok: false };

  const params = new URLSearchParams(rawHash);
  const code = params.get("pair")?.trim();
  if (!code) {
    return { handled: false, ok: false };
  }
  const serverParam = params.get("server")?.trim() || undefined;
  const relay = parseRelayPairingParams(params);

  if (typeof window.history?.replaceState === "function") {
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}`,
    );
  }

  if (hasAnyRelayParam(params) && relay === undefined) {
    return {
      handled: true,
      ok: false,
      error: "Invalid relay pairing parameters.",
    };
  }

  try {
    const connection = await connectWithPairCode(serverParam, code, undefined, relay);
    return { handled: true, ok: true, connection };
  } catch (err) {
    return {
      handled: true,
      ok: false,
      error: err instanceof Error ? err.message : "Pairing link failed.",
    };
  }
};

export const requestPairingCode = async (
  rawServerUrl?: string,
  label = "Grace Web",
  relay?: RelayConfig,
): Promise<PairingCodeChallenge> => {
  const normalizedRelay = resolveValidatedRelay(relay);
  const serverUrl = resolveAuthServerUrl(rawServerUrl, normalizedRelay);
  const fetchFn = getFetchForRelay(normalizedRelay);
  const res = await fetchFn(`${serverUrl}/api/auth/device-code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label }),
  });
  if (!res.ok) {
    throw new Error(`Could not start pairing (${res.status}).`);
  }
  const raw = (await res.json()) as unknown;
  if (
    !Predicate.isObject(raw) ||
    !isNonEmptyString(raw.code) ||
    !isNonEmptyString(raw.secret) ||
    typeof raw.expiresAtMs !== "number"
  ) {
    throw new Error("Server returned an invalid pairing code.");
  }
  return {
    serverUrl,
    code: raw.code,
    secret: raw.secret,
    expiresAtMs: raw.expiresAtMs,
    ...(normalizedRelay !== undefined ? { relay: normalizedRelay } : {}),
  };
};

export type PairingPollResult =
  | { readonly status: "pending"; readonly expiresAtMs?: number }
  | { readonly status: "expired" }
  | { readonly status: "approved"; readonly connection: RemoteEnvConnection };

export const pollPairingCode = async (
  serverUrl: string,
  secret: string,
  relay?: RelayConfig,
): Promise<PairingPollResult> => {
  const normalizedRelay = resolveValidatedRelay(relay);
  const cleanUrl = resolveAuthServerUrl(serverUrl, normalizedRelay);
  const fetchFn = getFetchForRelay(normalizedRelay);
  const res = await fetchFn(`${cleanUrl}/api/auth/device-code/poll`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret }),
  });
  if (res.status === 410 || res.status === 404) {
    return { status: "expired" };
  }
  if (!res.ok) {
    throw new Error(`Pairing poll failed (${res.status}).`);
  }
  const raw = (await res.json()) as unknown;
  if (!Predicate.isObject(raw)) return { status: "expired" };
  if (raw.status === "expired") return { status: "expired" };
  if (raw.status === "approved" && isNonEmptyString(raw.token)) {
    const probe = await probeServer(cleanUrl, normalizedRelay).catch(() => null);
    const connection = buildRemoteEnvConnection(cleanUrl, raw.token, normalizedRelay, probe);
    const saved = upsertRemoteConnection(connection);
    return { status: "approved", connection: saved };
  }
  return {
    status: "pending",
    ...(typeof raw.expiresAtMs === "number" ? { expiresAtMs: raw.expiresAtMs } : {}),
  };
};

export const connectWithBearerToken = async (
  rawServerUrl: string | undefined,
  rawToken: string,
  relay?: RelayConfig,
): Promise<RemoteEnvConnection> => {
  const normalizedRelay = resolveValidatedRelay(relay);
  const serverUrl = resolveAuthServerUrl(rawServerUrl, normalizedRelay);
  const token = rawToken.trim();
  if (!token) {
    throw new Error("Enter a bearer token.");
  }
  const fetchFn = getFetchForRelay(normalizedRelay);
  const meRes = await fetchFn(`${serverUrl}/api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (meRes.status === 401 || meRes.status === 403) {
    throw new Error("Token rejected by server.");
  }
  if (!meRes.ok) {
    throw new Error(`Server returned HTTP ${meRes.status}.`);
  }
  const probe = await probeServer(serverUrl, normalizedRelay).catch(() => null);
  const connection = buildRemoteEnvConnection(serverUrl, token, normalizedRelay, probe);
  return upsertRemoteConnection(connection);
};

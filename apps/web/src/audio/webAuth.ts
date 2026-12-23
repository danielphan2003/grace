// @effect-diagnostics globalFetch:off globalDate:off -- browser auth and remote server connection storage for Grace Web.
import { isNonEmptyString, isRecord } from "./Catalog.ts";

const REMOTE_ENV_STORAGE_KEY = "grace.web.remoteEnv.v1";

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
  readonly environmentId?: string;
  readonly capabilities?: RemoteEnvCapabilities;
}

export interface ServerProbeResult {
  readonly serverUrl: string;
  readonly name: string;
  readonly environmentId?: string;
  readonly capabilities: RemoteEnvCapabilities;
  readonly reachable: boolean;
}

export interface PairingCodeChallenge {
  readonly serverUrl: string;
  readonly code: string;
  readonly secret: string;
  readonly expiresAtMs: number;
}

export interface PairHashResult {
  readonly handled: boolean;
  readonly ok: boolean;
  readonly connection?: RemoteEnvConnection;
  readonly error?: string;
}

const trimTrailingSlashes = (url: string): string => {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
};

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
      const origin = trimTrailingSlashes(window.location.origin);
      if (origin && origin !== "null") return origin;
    }
    return "";
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed);
  let candidate = trimmed;
  if (!hasScheme) {
    const hostPart = trimmed.split("/")[0]?.split(":")[0] ?? "";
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
  return trimTrailingSlashes(`${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`);
};

const displayNameForServerUrl = (serverUrl: string): string => {
  try {
    return new URL(serverUrl).host;
  } catch {
    return serverUrl || "Grace server";
  }
};

const readStorage = (key: string): string | null => {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const writeStorage = (key: string, value: string): void => {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(key, value);
  } catch {
    // Storage can be disabled in private browsing.
  }
};

const removeStorage = (key: string): void => {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(key);
  } catch {
    // Storage can be disabled in private browsing.
  }
};

const readBool = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

const parseServerCapabilities = (raw: unknown): RemoteEnvCapabilities => {
  if (!isRecord(raw)) {
    return { ...DEFAULT_REMOTE_CAPABILITIES };
  }
  const features = isRecord(raw.features) ? raw.features : raw;
  const auth = isRecord(raw.auth) ? raw.auth : raw;
  return {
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
};

const parseCapabilitiesRecord = (raw: unknown): RemoteEnvCapabilities | undefined => {
  if (!isRecord(raw)) return undefined;
  return parseServerCapabilities(raw);
};

const parseStoredConnection = (raw: string | null): RemoteEnvConnection | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    if (
      typeof parsed.serverUrl !== "string" ||
      !isNonEmptyString(parsed.name) ||
      !isNonEmptyString(parsed.token) ||
      parsed.authKind !== "bearer"
    ) {
      return null;
    }
    const capabilities = parseCapabilitiesRecord(parsed.capabilities);
    return {
      serverUrl: trimTrailingSlashes(parsed.serverUrl),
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

let currentConnection: RemoteEnvConnection | null = parseStoredConnection(
  readStorage(REMOTE_ENV_STORAGE_KEY),
);
const connectionListeners = new Set<() => void>();

const emitConnection = (next: RemoteEnvConnection | null): void => {
  currentConnection = next;
  for (const listener of connectionListeners) {
    listener();
  }
};

export const subscribeRemoteConnection = (listener: () => void): (() => void) => {
  connectionListeners.add(listener);
  return () => {
    connectionListeners.delete(listener);
  };
};

export const getRemoteConnection = (): RemoteEnvConnection | null => {
  if (typeof localStorage !== "undefined") {
    const raw = readStorage(REMOTE_ENV_STORAGE_KEY);
    if (raw === null && currentConnection !== null) {
      currentConnection = null;
    } else if (raw !== null) {
      const parsed = parseStoredConnection(raw);
      if (parsed !== null && parsed.token !== currentConnection?.token) {
        currentConnection = parsed;
      } else if (parsed === null && currentConnection !== null) {
        currentConnection = null;
      }
    }
  }
  return currentConnection;
};

export const hasRemoteConnection = (): boolean => getRemoteConnection() !== null;

export const getRemoteServerUrl = (): string => getRemoteConnection()?.serverUrl ?? "";

export const getAuthHeaders = (): Record<string, string> => {
  const conn = getRemoteConnection();
  return conn?.token ? { Authorization: `Bearer ${conn.token}` } : {};
};

export const resolveRemoteApiUrl = (path: string): string => {
  if (/^https?:\/\//iu.test(path)) return path;
  const base = getRemoteServerUrl();
  if (!base) return path;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${base}${normalizedPath}`;
};

export const resolveRemoteWsUrl = (ticket?: string): string => {
  const base = getRemoteServerUrl();
  if (base) {
    const url = new URL("/api/ws", `${base}/`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (ticket) url.searchParams.set("ticket", ticket);
    return url.href;
  }
  const url = new URL("/api/ws", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  if (ticket) url.searchParams.set("ticket", ticket);
  return url.href;
};

const saveRemoteConnection = (connection: RemoteEnvConnection): void => {
  const normalized: RemoteEnvConnection = {
    ...connection,
    serverUrl: trimTrailingSlashes(connection.serverUrl),
  };
  writeStorage(REMOTE_ENV_STORAGE_KEY, JSON.stringify(normalized));
  emitConnection(normalized);
};

export const disconnectRemote = (): void => {
  const existing = getRemoteConnection();
  removeStorage(REMOTE_ENV_STORAGE_KEY);
  emitConnection(null);
  if (existing && typeof fetch === "function") {
    const base = existing.serverUrl;
    const url = base ? `${base}/api/auth/logout` : "/api/auth/logout";
    void fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${existing.token}` },
    }).catch(() => undefined);
  }
};

export const probeServer = async (rawServerUrl?: string): Promise<ServerProbeResult> => {
  const serverUrl = normalizeServerUrl(rawServerUrl);
  const capRes = await fetch(`${serverUrl}/api/capabilities`).catch(() => null);

  let capRaw: unknown = null;
  if (capRes !== null && capRes.ok) {
    capRaw = (await capRes.json().catch(() => null)) as unknown;
  }

  const reachable =
    capRes !== null && (capRes.ok || capRes.status === 401 || capRes.status === 404);

  const name =
    isRecord(capRaw) && isNonEmptyString(capRaw.name)
      ? capRaw.name.trim()
      : isRecord(capRaw) && isNonEmptyString(capRaw.serverName)
        ? capRaw.serverName.trim()
        : displayNameForServerUrl(serverUrl);
  const environmentId =
    isRecord(capRaw) && isNonEmptyString(capRaw.environmentId)
      ? capRaw.environmentId.trim()
      : undefined;
  const capabilities = parseServerCapabilities(capRaw);

  return {
    serverUrl,
    name,
    ...(environmentId !== undefined ? { environmentId } : {}),
    capabilities,
    reachable,
  };
};

export const connectWithPairCode = async (
  rawServerUrl: string | undefined,
  rawCode: string,
  label = "Grace Web",
): Promise<RemoteEnvConnection> => {
  const serverUrl = normalizeServerUrl(rawServerUrl);
  const code = rawCode.trim();
  if (!code) {
    throw new Error("Enter a pairing code.");
  }
  const res = await fetch(`${serverUrl}/api/auth/mobile-exchange`, {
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
  if (!isRecord(raw) || !isNonEmptyString(raw.token)) {
    throw new Error("Server returned an invalid pairing response.");
  }
  const probe = await probeServer(serverUrl).catch(() => null);
  const connection: RemoteEnvConnection = {
    serverUrl,
    name: probe?.name ?? displayNameForServerUrl(serverUrl),
    token: raw.token,
    authKind: "bearer",
    ...(probe?.environmentId !== undefined ? { environmentId: probe.environmentId } : {}),
    capabilities: probe?.capabilities ?? DEFAULT_REMOTE_CAPABILITIES,
  };
  saveRemoteConnection(connection);
  return connection;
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

  if (typeof window.history?.replaceState === "function") {
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}`,
    );
  }

  try {
    const connection = await connectWithPairCode(serverParam, code);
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
): Promise<PairingCodeChallenge> => {
  const serverUrl = normalizeServerUrl(rawServerUrl);
  const res = await fetch(`${serverUrl}/api/auth/device-code`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label }),
  });
  if (!res.ok) {
    throw new Error(`Could not start pairing (${res.status}).`);
  }
  const raw = (await res.json()) as unknown;
  if (
    !isRecord(raw) ||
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
  };
};

export type PairingPollResult =
  | { readonly status: "pending"; readonly expiresAtMs?: number }
  | { readonly status: "expired" }
  | { readonly status: "approved"; readonly connection: RemoteEnvConnection };

export const pollPairingCode = async (
  serverUrl: string,
  secret: string,
): Promise<PairingPollResult> => {
  const cleanUrl = normalizeServerUrl(serverUrl);
  const res = await fetch(`${cleanUrl}/api/auth/device-code/poll`, {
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
  if (!isRecord(raw)) return { status: "expired" };
  if (raw.status === "expired") return { status: "expired" };
  if (raw.status === "approved" && isNonEmptyString(raw.token)) {
    const probe = await probeServer(cleanUrl).catch(() => null);
    const connection: RemoteEnvConnection = {
      serverUrl: cleanUrl,
      name: probe?.name ?? displayNameForServerUrl(cleanUrl),
      token: raw.token,
      authKind: "bearer",
      ...(probe?.environmentId !== undefined ? { environmentId: probe.environmentId } : {}),
      capabilities: probe?.capabilities ?? DEFAULT_REMOTE_CAPABILITIES,
    };
    saveRemoteConnection(connection);
    return { status: "approved", connection };
  }
  return {
    status: "pending",
    ...(typeof raw.expiresAtMs === "number" ? { expiresAtMs: raw.expiresAtMs } : {}),
  };
};

export const connectWithBearerToken = async (
  rawServerUrl: string | undefined,
  rawToken: string,
): Promise<RemoteEnvConnection> => {
  const serverUrl = normalizeServerUrl(rawServerUrl);
  const token = rawToken.trim();
  if (!token) {
    throw new Error("Enter a bearer token.");
  }
  const meRes = await fetch(`${serverUrl}/api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (meRes.status === 401 || meRes.status === 403) {
    throw new Error("Token rejected by server.");
  }
  if (!meRes.ok) {
    throw new Error(`Server returned HTTP ${meRes.status}.`);
  }
  const probe = await probeServer(serverUrl).catch(() => null);
  const connection: RemoteEnvConnection = {
    serverUrl,
    name: probe?.name ?? displayNameForServerUrl(serverUrl),
    token,
    authKind: "bearer",
    ...(probe?.environmentId !== undefined ? { environmentId: probe.environmentId } : {}),
    capabilities: probe?.capabilities ?? DEFAULT_REMOTE_CAPABILITIES,
  };
  saveRemoteConnection(connection);
  return connection;
};

// @effect-diagnostics globalFetch:off globalDate:off -- browser auth and remote server connection storage for Grace Web.
import { isNonEmptyString, isRecord } from "./Catalog.ts";

const REMOTE_ENV_STORAGE_KEY = "grace.web.remoteEnv.v1";
const OIDC_PKCE_SESSION_KEY = "grace.web.oidcPkce.v1";

export interface RemoteEnvCapabilities {
  readonly library: boolean;
  readonly scan: boolean;
  readonly onDemand: boolean;
  readonly sonicRadio: boolean;
  readonly devicePairing: boolean;
  readonly memories: boolean;
  readonly stats: boolean;
  readonly oidc: boolean;
}

export const LOCAL_ONLY_CAPABILITIES: RemoteEnvCapabilities = {
  library: false,
  scan: false,
  onDemand: false,
  sonicRadio: false,
  devicePairing: false,
  memories: false,
  stats: false,
  oidc: false,
};

export const DEFAULT_REMOTE_CAPABILITIES: RemoteEnvCapabilities = {
  library: true,
  scan: true,
  onDemand: true,
  sonicRadio: true,
  devicePairing: true,
  memories: true,
  stats: true,
  oidc: false,
};

export interface RemoteEnvConnection {
  readonly serverUrl: string;
  readonly name: string;
  readonly token: string;
  readonly refreshToken?: string;
  readonly tokenExpiresAtMs?: number;
  readonly authKind: "bearer" | "oidc";
  readonly environmentId?: string;
  readonly capabilities?: RemoteEnvCapabilities;
}

export interface ServerOidcConfig {
  readonly enabled: boolean;
  readonly issuer?: string;
  readonly clientId?: string;
  readonly redirectUri?: string;
  readonly scope?: string;
}

export interface ServerProbeResult {
  readonly serverUrl: string;
  readonly name: string;
  readonly environmentId?: string;
  readonly capabilities: RemoteEnvCapabilities;
  readonly oidc: ServerOidcConfig;
  readonly reachable: boolean;
}

export interface PairingCodeChallenge {
  readonly serverUrl: string;
  readonly code: string;
  readonly secret: string;
  readonly expiresAtMs: number;
}

interface PendingOidcPkce {
  readonly serverUrl: string;
  readonly name: string;
  readonly environmentId?: string;
  readonly capabilities: RemoteEnvCapabilities;
  readonly issuer: string;
  readonly clientId: string;
  readonly tokenEndpoint: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly state: string;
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

const parseServerCapabilities = (
  raw: unknown,
  oidcEnabledFallback = false,
): RemoteEnvCapabilities => {
  if (!isRecord(raw)) {
    return { ...DEFAULT_REMOTE_CAPABILITIES, oidc: oidcEnabledFallback };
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
    oidc:
      readBool(auth.oidc) ?? readBool(raw.oidc) ?? readBool(raw.oidcEnabled) ?? oidcEnabledFallback,
  };
};

const parseCapabilitiesRecord = (raw: unknown): RemoteEnvCapabilities | undefined => {
  if (!isRecord(raw)) return undefined;
  return parseServerCapabilities(raw, readBool(raw.oidc) ?? false);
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
      (parsed.authKind !== "bearer" && parsed.authKind !== "oidc")
    ) {
      return null;
    }
    const capabilities = parseCapabilitiesRecord(parsed.capabilities);
    return {
      serverUrl: trimTrailingSlashes(parsed.serverUrl),
      name: parsed.name,
      token: parsed.token,
      authKind: parsed.authKind,
      ...(isNonEmptyString(parsed.refreshToken) ? { refreshToken: parsed.refreshToken } : {}),
      ...(typeof parsed.tokenExpiresAtMs === "number" && Number.isFinite(parsed.tokenExpiresAtMs)
        ? { tokenExpiresAtMs: parsed.tokenExpiresAtMs }
        : {}),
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

const parseOidcConfig = (raw: unknown): ServerOidcConfig => {
  if (!isRecord(raw)) {
    return { enabled: false };
  }
  const webBlock = isRecord(raw.web) ? raw.web : undefined;
  if (webBlock !== undefined) {
    const issuer = isNonEmptyString(webBlock.issuer)
      ? webBlock.issuer.trim()
      : isNonEmptyString(raw.issuer)
        ? raw.issuer.trim()
        : undefined;
    const clientId = isNonEmptyString(webBlock.clientId) ? webBlock.clientId.trim() : undefined;
    const redirectUri = isNonEmptyString(webBlock.redirectUri)
      ? webBlock.redirectUri.trim()
      : undefined;
    const scope = isNonEmptyString(webBlock.scope)
      ? webBlock.scope.trim()
      : isNonEmptyString(raw.scope)
        ? raw.scope.trim()
        : undefined;
    if (issuer && clientId) {
      return {
        enabled: true,
        issuer,
        clientId,
        ...(redirectUri !== undefined ? { redirectUri } : {}),
        ...(scope !== undefined ? { scope } : {}),
      };
    }
  }
  if (raw.enabled !== true) {
    return { enabled: false };
  }
  const issuer = isNonEmptyString(raw.issuer) ? raw.issuer.trim() : undefined;
  const clientId = isNonEmptyString(raw.webClientId)
    ? raw.webClientId.trim()
    : isNonEmptyString(raw.clientId)
      ? raw.clientId.trim()
      : undefined;
  const redirectUri = isNonEmptyString(raw.webRedirectUri)
    ? raw.webRedirectUri.trim()
    : isNonEmptyString(raw.redirectUri)
      ? raw.redirectUri.trim()
      : undefined;
  const scope = isNonEmptyString(raw.scope) ? raw.scope.trim() : undefined;
  // Do not treat a mobile-only OIDC payload (e.g. grace://auth/callback without a web block) as web OIDC.
  if (
    !isNonEmptyString(raw.webClientId) &&
    redirectUri !== undefined &&
    !/^https?:\/\//iu.test(redirectUri)
  ) {
    return { enabled: false };
  }
  if (!issuer || !clientId) {
    return { enabled: false };
  }
  return {
    enabled: true,
    issuer,
    clientId,
    ...(redirectUri !== undefined ? { redirectUri } : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
};

export const probeServer = async (rawServerUrl?: string): Promise<ServerProbeResult> => {
  const serverUrl = normalizeServerUrl(rawServerUrl);
  const apiBase = serverUrl;
  const [capRes, oidcRes] = await Promise.all([
    fetch(`${apiBase}/api/capabilities`).catch(() => null),
    fetch(`${apiBase}/api/auth/oidc-config`).catch(() => null),
  ]);

  let oidc: ServerOidcConfig = { enabled: false };
  if (oidcRes !== null && oidcRes.ok) {
    const oidcRaw = (await oidcRes.json().catch(() => null)) as unknown;
    oidc = parseOidcConfig(oidcRaw);
  }

  let capRaw: unknown = null;
  if (capRes !== null && capRes.ok) {
    capRaw = (await capRes.json().catch(() => null)) as unknown;
  }

  const reachable =
    (capRes !== null && (capRes.ok || capRes.status === 401 || capRes.status === 404)) ||
    (oidcRes !== null && (oidcRes.ok || oidcRes.status === 401));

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
  const capabilities = parseServerCapabilities(capRaw, oidc.enabled);

  return {
    serverUrl,
    name,
    ...(environmentId !== undefined ? { environmentId } : {}),
    capabilities,
    oidc,
    reachable,
  };
};

const toBase64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
};

const generateRandomBase64Url = (byteLength: number): string => {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
};

const computeS256CodeChallenge = async (verifier: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
};

const webRedirectUri = (serverRedirectUri?: string): string => {
  if (serverRedirectUri && /^https?:\/\//iu.test(serverRedirectUri)) {
    return serverRedirectUri;
  }
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${trimTrailingSlashes(window.location.origin)}/auth/callback`;
  }
  return "/auth/callback";
};

export const startOidcSignIn = async (rawServerUrl?: string): Promise<string> => {
  const probe = await probeServer(rawServerUrl);
  if (!probe.oidc.enabled || !probe.oidc.issuer || !probe.oidc.clientId) {
    throw new Error("This server does not have web OIDC sign-in configured.");
  }

  const issuerBase = trimTrailingSlashes(probe.oidc.issuer);
  const discoveryRes = await fetch(`${issuerBase}/.well-known/openid-configuration`);
  if (!discoveryRes.ok) {
    throw new Error(`Could not load OIDC discovery metadata (${discoveryRes.status}).`);
  }
  const discovery = (await discoveryRes.json()) as unknown;
  if (
    !isRecord(discovery) ||
    !isNonEmptyString(discovery.authorization_endpoint) ||
    !isNonEmptyString(discovery.token_endpoint)
  ) {
    throw new Error("OIDC discovery document is missing authorization or token endpoints.");
  }

  const codeVerifier = generateRandomBase64Url(48);
  const codeChallenge = await computeS256CodeChallenge(codeVerifier);
  const state = generateRandomBase64Url(24);
  const redirectUri = webRedirectUri(probe.oidc.redirectUri);

  const pending: PendingOidcPkce = {
    serverUrl: probe.serverUrl,
    name: probe.name,
    ...(probe.environmentId !== undefined ? { environmentId: probe.environmentId } : {}),
    capabilities: probe.capabilities,
    issuer: issuerBase,
    clientId: probe.oidc.clientId,
    tokenEndpoint: discovery.token_endpoint,
    redirectUri,
    codeVerifier,
    state,
  };

  if (typeof sessionStorage !== "undefined") {
    sessionStorage.setItem(OIDC_PKCE_SESSION_KEY, JSON.stringify(pending));
  }

  const authUrl = new URL(discovery.authorization_endpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", probe.oidc.clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", probe.oidc.scope ?? "openid profile email groups_name");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  if (typeof window !== "undefined" && typeof window.location?.assign === "function") {
    window.location.assign(authUrl.toString());
  }
  return authUrl.toString();
};

export interface OidcCallbackResult {
  readonly handled: boolean;
  readonly ok: boolean;
  readonly connection?: RemoteEnvConnection;
  readonly error?: string;
}

const cleanCallbackUrl = (): void => {
  if (typeof window !== "undefined" && typeof window.history?.replaceState === "function") {
    window.history.replaceState(window.history.state, "", "/");
  }
};

export const completeOidcCallbackIfPresent = async (): Promise<OidcCallbackResult> => {
  if (typeof window === "undefined" || !window.location) {
    return { handled: false, ok: false };
  }
  const url = new URL(window.location.href);
  const isCallbackPath = url.pathname === "/auth/callback" || url.pathname === "/auth/callback/";
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const oidcError = url.searchParams.get("error");
  const oidcErrorDesc = url.searchParams.get("error_description");

  if (!isCallbackPath && !code) {
    return { handled: false, ok: false };
  }

  let pendingRaw: string | null = null;
  try {
    pendingRaw =
      typeof sessionStorage !== "undefined" ? sessionStorage.getItem(OIDC_PKCE_SESSION_KEY) : null;
  } catch {
    pendingRaw = null;
  }

  if (oidcError) {
    if (typeof sessionStorage !== "undefined") {
      try {
        sessionStorage.removeItem(OIDC_PKCE_SESSION_KEY);
      } catch {
        // Ignore storage errors.
      }
    }
    cleanCallbackUrl();
    return {
      handled: true,
      ok: false,
      error: oidcErrorDesc ? `${oidcError}: ${oidcErrorDesc}` : oidcError,
    };
  }

  if (!code || !state || !pendingRaw) {
    if (isCallbackPath) cleanCallbackUrl();
    return {
      handled: isCallbackPath,
      ok: false,
      ...(isCallbackPath ? { error: "Missing OIDC sign-in session." } : {}),
    };
  }

  let pending: PendingOidcPkce | null = null;
  try {
    const parsed = JSON.parse(pendingRaw) as unknown;
    if (
      isRecord(parsed) &&
      typeof parsed.serverUrl === "string" &&
      isNonEmptyString(parsed.name) &&
      isNonEmptyString(parsed.clientId) &&
      isNonEmptyString(parsed.tokenEndpoint) &&
      isNonEmptyString(parsed.redirectUri) &&
      isNonEmptyString(parsed.codeVerifier) &&
      isNonEmptyString(parsed.state)
    ) {
      pending = parsed as unknown as PendingOidcPkce;
    }
  } catch {
    pending = null;
  }

  try {
    sessionStorage.removeItem(OIDC_PKCE_SESSION_KEY);
  } catch {
    // Ignore storage errors.
  }

  if (pending === null || pending.state !== state) {
    cleanCallbackUrl();
    return { handled: true, ok: false, error: "OIDC state mismatch. Please try signing in again." };
  }

  try {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: pending.redirectUri,
      client_id: pending.clientId,
      code_verifier: pending.codeVerifier,
    });
    const tokenRes = await fetch(pending.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!tokenRes.ok) {
      cleanCallbackUrl();
      return {
        handled: true,
        ok: false,
        error: `OIDC token exchange failed (${tokenRes.status}).`,
      };
    }
    const tokenJson = (await tokenRes.json()) as unknown;
    if (!isRecord(tokenJson) || !isNonEmptyString(tokenJson.access_token)) {
      cleanCallbackUrl();
      return { handled: true, ok: false, error: "OIDC provider did not return an access token." };
    }

    const expiresInSec =
      typeof tokenJson.expires_in === "number" && Number.isFinite(tokenJson.expires_in)
        ? tokenJson.expires_in
        : undefined;
    const connection: RemoteEnvConnection = {
      serverUrl: pending.serverUrl,
      name: pending.name,
      token: tokenJson.access_token,
      authKind: "oidc",
      ...(isNonEmptyString(tokenJson.refresh_token)
        ? { refreshToken: tokenJson.refresh_token }
        : {}),
      ...(expiresInSec !== undefined
        ? { tokenExpiresAtMs: Date.now() + expiresInSec * 1_000 }
        : {}),
      ...(pending.environmentId !== undefined ? { environmentId: pending.environmentId } : {}),
      capabilities: pending.capabilities,
    };
    saveRemoteConnection(connection);
    cleanCallbackUrl();
    return { handled: true, ok: true, connection };
  } catch (err) {
    cleanCallbackUrl();
    return {
      handled: true,
      ok: false,
      error: err instanceof Error ? err.message : "OIDC sign-in failed.",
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

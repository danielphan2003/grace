// @effect-diagnostics globalFetch:off globalDate:off -- browser host adapter binding @grace/client-runtime to globalThis.fetch, localStorage, and Bearer/local cover resolution with failure TTLs.
import {
  GraceApiClient,
  LOCAL_ENVIRONMENT_ID,
  parseArtworkStylePref,
  parseSeekbarStylePref,
  STORAGE_ARTWORK_STYLE,
  STORAGE_SEEKBAR_STYLE,
  STORAGE_TAP_ARTWORK_SEEK,
  type ArtworkStylePref,
  type EnvironmentId,
  type GraceHttpHost,
  type GraceHttpRequestInit,
  type GraceHttpResponse,
  type SeekbarStylePref,
} from "@grace/client-runtime";
import { isLocalCoverHash, localLibrary } from "./LocalLibrary.ts";
import { getNetworkContext, type NetworkContext } from "./OpfsCache.ts";
import {
  browserStorageHost,
  findRemoteConnectionForUrl,
  getAuthHeaders,
  getAuthHeadersForEnv,
  getFetchForEnv,
  getRemoteConnection,
  getRemoteConnectionById,
  getRemoteConnections,
  hasRemoteConnection,
  resolveEnvApiUrl,
  resolveRemoteApiUrl,
  subscribeRemoteConnection,
} from "./webAuth.ts";

export { browserStorageHost };

const mergeRequestAuthHeaders = (
  authHeaders: Record<string, string>,
  init?: RequestInit,
): RequestInit | undefined => {
  if (Object.keys(authHeaders).length === 0) {
    return init;
  }
  const mergedHeaders = new Headers(init?.headers);
  for (const [k, v] of Object.entries(authHeaders)) {
    if (!mergedHeaders.has(k)) mergedHeaders.set(k, v);
  }
  return { ...init, headers: mergedHeaders };
};

export const fetchWithRemoteAuth = (path: string, init?: RequestInit): Promise<Response> => {
  const url = resolveRemoteApiUrl(path);
  const isAbsolute = /^https?:\/\//iu.test(path);
  const conn = isAbsolute ? findRemoteConnectionForUrl(path) : getRemoteConnection();
  const authHeaders: Record<string, string> = isAbsolute
    ? conn?.token
      ? { Authorization: `Bearer ${conn.token}` }
      : {}
    : getAuthHeaders();
  const nextInit = mergeRequestAuthHeaders(authHeaders, init);
  const fetchFn = getFetchForEnv(conn?.environmentId);
  return nextInit !== undefined ? fetchFn(url, nextInit) : fetchFn(url);
};

export const fetchWithEnvAuth = (
  envId: EnvironmentId | undefined,
  path: string,
  init?: RequestInit,
): Promise<Response> => {
  if (!envId || envId === LOCAL_ENVIRONMENT_ID) {
    return fetchWithRemoteAuth(path, init);
  }
  const targetEnvId = /^https?:\/\//iu.test(path)
    ? (findRemoteConnectionForUrl(path)?.environmentId ?? envId)
    : envId;
  const url = resolveEnvApiUrl(targetEnvId, path);
  const authHeaders = getAuthHeadersForEnv(targetEnvId);
  const nextInit = mergeRequestAuthHeaders(authHeaders, init);
  const fetchFn = getFetchForEnv(targetEnvId);
  return nextInit !== undefined ? fetchFn(url, nextInit) : fetchFn(url);
};

const responseHeadersToRecord = (
  headers: Headers | undefined,
): Record<string, string> | undefined => {
  if (headers === undefined || headers === null || typeof headers.forEach !== "function") {
    return undefined;
  }
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
};

const makeHttpHost = (
  getConnectionFn: GraceHttpHost["getConnection"],
  getFetchFn: () => typeof globalThis.fetch,
  credentials: () => RequestCredentials,
): GraceHttpHost => ({
  getConnection: getConnectionFn,
  async fetch(input: string, init?: GraceHttpRequestInit): Promise<GraceHttpResponse> {
    const { signal, ...request } = init ?? {};
    const fetchFn = getFetchFn();
    const res = await fetchFn(input, {
      ...request,
      credentials: credentials(),
      ...(signal !== undefined ? { signal: signal as AbortSignal } : {}),
    });
    const headers = responseHeadersToRecord(res.headers);
    return {
      ok: res.ok,
      status: res.status,
      ...(headers !== undefined ? { headers } : {}),
      json: () => res.json(),
      text: () =>
        typeof res.text === "function"
          ? res.text()
          : res.json().then((data) => (data === undefined ? "" : JSON.stringify(data))),
    };
  },
});

const browserHttpHost: GraceHttpHost = makeHttpHost(
  () => {
    const conn = getRemoteConnection();
    return { serverUrl: conn?.serverUrl ?? "", token: conn?.token ?? "" };
  },
  () => getFetchForEnv(getRemoteConnection()?.environmentId),
  () => (getRemoteConnection() ? "omit" : "same-origin"),
);

// A hosted session stays on this origin even when a linked server becomes primary.
export const hostedApiClient = new GraceApiClient(
  makeHttpHost(
    () => null,
    () => globalThis.fetch,
    () => "same-origin",
  ),
);

export const webApiClient = new GraceApiClient(browserHttpHost);

export const createEnvApiClient = (envId: EnvironmentId): GraceApiClient =>
  new GraceApiClient(
    makeHttpHost(
      () => {
        const conn = getRemoteConnectionById(envId);
        return { serverUrl: conn?.serverUrl ?? "", token: conn?.token ?? "" };
      },
      () => getFetchForEnv(envId),
      () => "omit",
    ),
  );

// Authenticated remote & local cover object-URL cache for <img> / CSS backgrounds.
const REMOTE_COVER_MAX_ENTRIES = 256;
const REMOTE_COVER_MAX_BYTES = 16 * 1024 * 1024;
const REMOTE_COVER_FAILURE_TTL_MS = 60_000;

interface RemoteCoverCacheEntry {
  readonly url: string;
  readonly bytes: number;
}

const remoteCoverUrlCache = new Map<string, RemoteCoverCacheEntry>();
const remoteCoverFailures = new Map<string, number>();
const remoteCoverInflight = new Set<string>();
const pendingLocalCoverReads = new Set<string>();
const coverUrlListeners = new Set<() => void>();
const requestedLargeCoverContexts = new Map<string, NetworkContext>();
const REQUESTED_LARGE_COVER_LIMIT = 128;
let remoteCoverCacheBytes = 0;
let lastServerFingerprints = new Map<string, string>();
let remoteCoverEpoch = 0;

const coverArtRequestKey = (coverHash: string, envId?: EnvironmentId): string =>
  `${envId === undefined || envId === LOCAL_ENVIRONMENT_ID ? "" : envId}|${coverHash}`;

const isConstrainedNetworkContext = (context: NetworkContext): boolean =>
  context.profile === "cellular" || context.saveData;

const isLargeCoverRequestReusable = (
  requested: NetworkContext,
  current: NetworkContext,
): boolean => {
  if (!isConstrainedNetworkContext(current)) return true;
  return (
    isConstrainedNetworkContext(requested) &&
    requested.profile === current.profile &&
    requested.saveData === current.saveData &&
    requested.effectiveType === current.effectiveType &&
    requested.downlink === current.downlink
  );
};

const rememberLargeCoverRequest = (coverHash: string, envId?: EnvironmentId): void => {
  const key = coverArtRequestKey(coverHash, envId);
  requestedLargeCoverContexts.delete(key);
  requestedLargeCoverContexts.set(key, getNetworkContext());
  while (requestedLargeCoverContexts.size > REQUESTED_LARGE_COVER_LIMIT) {
    const oldest = requestedLargeCoverContexts.keys().next().value;
    if (oldest === undefined) break;
    requestedLargeCoverContexts.delete(oldest);
  }
};

const emitCoverUrls = (): void => {
  for (const listener of coverUrlListeners) {
    listener();
  }
};

const revokeRemoteCoverUrl = (entry: RemoteCoverCacheEntry): void => {
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(entry.url);
  }
};

const evictRemoteCovers = (): void => {
  while (
    remoteCoverUrlCache.size > REMOTE_COVER_MAX_ENTRIES ||
    remoteCoverCacheBytes > REMOTE_COVER_MAX_BYTES
  ) {
    const oldest = remoteCoverUrlCache.entries().next().value;
    if (oldest === undefined) break;
    const [cacheKey, entry] = oldest;
    remoteCoverUrlCache.delete(cacheKey);
    remoteCoverCacheBytes -= entry.bytes;
    revokeRemoteCoverUrl(entry);
  }
};

const cacheRemoteCover = (cacheKey: string, url: string, bytes: number): void => {
  const existing = remoteCoverUrlCache.get(cacheKey);
  if (existing !== undefined) {
    remoteCoverUrlCache.delete(cacheKey);
    remoteCoverCacheBytes -= existing.bytes;
    if (existing.url !== url) revokeRemoteCoverUrl(existing);
  }
  remoteCoverUrlCache.set(cacheKey, { url, bytes });
  remoteCoverCacheBytes += bytes;
  evictRemoteCovers();
};

subscribeRemoteConnection(() => {
  const currentFingerprints = new Map<string, string>();
  for (const conn of getRemoteConnections()) {
    currentFingerprints.set(conn.serverUrl, conn.token);
  }
  const staleServers = new Set<string>();
  for (const [serverUrl, prevToken] of lastServerFingerprints) {
    if (currentFingerprints.get(serverUrl) !== prevToken) {
      staleServers.add(serverUrl);
    }
  }
  lastServerFingerprints = currentFingerprints;

  if (staleServers.size > 0 || currentFingerprints.size === 0) {
    remoteCoverEpoch += 1;
    for (const [cacheKey, entry] of remoteCoverUrlCache) {
      const sep = cacheKey.indexOf("|");
      const serverUrl = sep >= 0 ? cacheKey.slice(0, sep) : "";
      if (currentFingerprints.size === 0 || staleServers.has(serverUrl)) {
        revokeRemoteCoverUrl(entry);
        remoteCoverUrlCache.delete(cacheKey);
        remoteCoverCacheBytes -= entry.bytes;
      }
    }
    remoteCoverCacheBytes = Math.max(0, remoteCoverCacheBytes);
    remoteCoverFailures.clear();
    remoteCoverInflight.clear();
  }
  emitCoverUrls();
});

export const subscribeCoverUrls = (listener: () => void): (() => void) => {
  coverUrlListeners.add(listener);
  return () => {
    coverUrlListeners.delete(listener);
  };
};

const resolveRemoteCoverConnection = (envId?: EnvironmentId) =>
  envId !== undefined && envId !== LOCAL_ENVIRONMENT_ID
    ? (getRemoteConnectionById(envId) ?? (hasRemoteConnection() ? null : getRemoteConnection()))
    : getRemoteConnection();

const peekCachedRemoteCoverUrl = (
  cacheKeySuffix: string,
  envId?: EnvironmentId,
): string | undefined => {
  const targetConn = resolveRemoteCoverConnection(envId);
  if (targetConn === null) return undefined;
  const cacheKey = `${targetConn.serverUrl}|${cacheKeySuffix}`;
  const cached = remoteCoverUrlCache.get(cacheKey);
  if (cached === undefined) return undefined;
  remoteCoverUrlCache.delete(cacheKey);
  remoteCoverUrlCache.set(cacheKey, cached);
  return cached.url;
};

const resolveRemoteCoverSrc = (
  path: string,
  cacheKeySuffix: string,
  envId?: EnvironmentId,
): string | undefined => {
  const targetConn = resolveRemoteCoverConnection(envId);

  if (targetConn === null) {
    return path;
  }

  const cacheKey = `${targetConn.serverUrl}|${cacheKeySuffix}`;
  const cached = remoteCoverUrlCache.get(cacheKey);
  if (cached !== undefined) {
    remoteCoverUrlCache.delete(cacheKey);
    remoteCoverUrlCache.set(cacheKey, cached);
    return cached.url;
  }

  const failedAt = remoteCoverFailures.get(cacheKey);
  if (failedAt !== undefined) {
    if (Date.now() - failedAt < REMOTE_COVER_FAILURE_TTL_MS) return undefined;
    remoteCoverFailures.delete(cacheKey);
  }

  if (
    !remoteCoverInflight.has(cacheKey) &&
    typeof fetch === "function" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    remoteCoverInflight.add(cacheKey);
    const epoch = remoteCoverEpoch;
    const serverUrl = targetConn.serverUrl;
    const targetEnvId = targetConn.environmentId;
    void fetchWithEnvAuth(targetEnvId, path)
      .then(async (res) => {
        if (epoch !== remoteCoverEpoch) return;
        if (!res.ok) {
          remoteCoverFailures.set(cacheKey, Date.now());
          return;
        }
        const blob = await res.blob();
        if (epoch !== remoteCoverEpoch) return;
        if (blob.size === 0) {
          remoteCoverFailures.set(cacheKey, Date.now());
          return;
        }
        const activeConn = getRemoteConnections().find((c) => c.serverUrl === serverUrl);
        if (!activeConn) return;
        const objUrl = URL.createObjectURL(blob);
        remoteCoverFailures.delete(cacheKey);
        cacheRemoteCover(cacheKey, objUrl, blob.size);
        emitCoverUrls();
      })
      .catch(() => {
        if (epoch === remoteCoverEpoch) {
          remoteCoverFailures.set(cacheKey, Date.now());
        }
      })
      .finally(() => {
        remoteCoverInflight.delete(cacheKey);
      });
  }
  return undefined;
};

export const resolveCoverArtSrc = (
  coverHash: string | undefined,
  width = 512,
  envId?: EnvironmentId,
): string | undefined => {
  if (!coverHash) return undefined;
  if (isLocalCoverHash(coverHash)) {
    const cached = localLibrary.getCoverObjectUrl(coverHash);
    if (cached !== undefined) return cached;
    if (!pendingLocalCoverReads.has(coverHash)) {
      pendingLocalCoverReads.add(coverHash);
      void localLibrary
        .readCoverBlob(coverHash)
        .then((blob) => {
          if (blob !== null) emitCoverUrls();
        })
        .finally(() => {
          pendingLocalCoverReads.delete(coverHash);
        });
    }
    return undefined;
  }

  if (width === 1024) rememberLargeCoverRequest(coverHash, envId);
  const path = `/api/covers/${encodeURIComponent(coverHash)}?w=${width}`;
  return resolveRemoteCoverSrc(path, `${coverHash}|${width}`, envId);
};

export const resolveCoverArtSrcForMediaSession = (
  coverHash: string | undefined,
  envId?: EnvironmentId,
): string | undefined => {
  if (!coverHash) return undefined;
  if (isLocalCoverHash(coverHash)) return resolveCoverArtSrc(coverHash, 512, envId);
  const cachedLarge = peekCachedRemoteCoverUrl(`${coverHash}|1024`, envId);
  if (cachedLarge !== undefined) return cachedLarge;
  const requested = requestedLargeCoverContexts.get(coverArtRequestKey(coverHash, envId));
  if (requested !== undefined && isLargeCoverRequestReusable(requested, getNetworkContext())) {
    const large = resolveCoverArtSrc(coverHash, 1024, envId);
    if (large !== undefined) return large;
    return peekCachedRemoteCoverUrl(`${coverHash}|512`, envId);
  }
  return resolveCoverArtSrc(coverHash, 512, envId);
};

export const resolveDiscoveryCoverSrc = (
  artworkUrl: string | undefined,
  envId?: EnvironmentId,
): string | undefined => {
  if (!artworkUrl) return undefined;
  const path = `/api/discovery/cover?url=${encodeURIComponent(artworkUrl)}`;
  return resolveRemoteCoverSrc(path, `discovery|${artworkUrl}`, envId);
};

export interface WebPlayerPrefs {
  readonly artworkStyle: ArtworkStylePref;
  readonly seekbarStyle: SeekbarStylePref;
  readonly tapArtworkSideToSeek: boolean;
}

const readInitialWebPlayerPrefs = (): WebPlayerPrefs => {
  const tapRaw = browserStorageHost.getItem(STORAGE_TAP_ARTWORK_SEEK);
  return {
    artworkStyle: parseArtworkStylePref(browserStorageHost.getItem(STORAGE_ARTWORK_STYLE)),
    seekbarStyle: parseSeekbarStylePref(browserStorageHost.getItem(STORAGE_SEEKBAR_STYLE)),
    tapArtworkSideToSeek: tapRaw === null ? true : tapRaw === "1",
  };
};

let currentPrefs: WebPlayerPrefs = readInitialWebPlayerPrefs();
const prefListeners = new Set<() => void>();

const emitPrefs = (next: WebPlayerPrefs): void => {
  currentPrefs = next;
  for (const listener of prefListeners) {
    listener();
  }
};

export const subscribeWebPlayerPrefs = (listener: () => void): (() => void) => {
  prefListeners.add(listener);
  return () => {
    prefListeners.delete(listener);
  };
};

export const getWebPlayerPrefsSnapshot = (): WebPlayerPrefs => currentPrefs;

export const setWebArtworkStyle = (style: ArtworkStylePref): void => {
  if (currentPrefs.artworkStyle === style) return;
  browserStorageHost.setItem(STORAGE_ARTWORK_STYLE, style);
  emitPrefs({ ...currentPrefs, artworkStyle: style });
};

export const setWebSeekbarStyle = (style: SeekbarStylePref): void => {
  if (currentPrefs.seekbarStyle === style) return;
  browserStorageHost.setItem(STORAGE_SEEKBAR_STYLE, style);
  emitPrefs({ ...currentPrefs, seekbarStyle: style });
};

export const setWebTapArtworkSideToSeek = (enabled: boolean): void => {
  if (currentPrefs.tapArtworkSideToSeek === enabled) return;
  browserStorageHost.setItem(STORAGE_TAP_ARTWORK_SEEK, enabled ? "1" : "0");
  emitPrefs({ ...currentPrefs, tapArtworkSideToSeek: enabled });
};

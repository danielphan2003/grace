// @effect-diagnostics globalFetch:off -- browser host adapter binding @grace/client-runtime to globalThis.fetch, localStorage, and Bearer/local cover resolution.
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
  type GraceStorageHost,
  type SeekbarStylePref,
} from "@grace/client-runtime";
import { isLocalCoverHash, localLibrary } from "./LocalLibrary.ts";
import {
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
};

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

const makeHttpHost = (
  getConnectionFn: GraceHttpHost["getConnection"],
  getFetchFn: () => typeof globalThis.fetch,
): GraceHttpHost => ({
  getConnection: getConnectionFn,
  async fetch(input: string, init?: GraceHttpRequestInit): Promise<GraceHttpResponse> {
    const fetchInit: RequestInit | undefined =
      init === undefined
        ? undefined
        : {
            ...(init.method !== undefined ? { method: init.method } : {}),
            ...(init.headers !== undefined ? { headers: init.headers } : {}),
            ...(init.body !== undefined ? { body: init.body } : {}),
            ...(init.signal !== undefined ? { signal: init.signal as AbortSignal } : {}),
          };
    const fetchFn = getFetchFn();
    const res = fetchInit !== undefined ? await fetchFn(input, fetchInit) : await fetchFn(input);
    return {
      ok: res.ok,
      status: res.status,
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
    ),
  );

// Authenticated remote & local cover object-URL cache for <img> / CSS backgrounds.
const remoteCoverUrlCache = new Map<string, string>();
const remoteCoverInflight = new Set<string>();
const pendingLocalCoverReads = new Set<string>();
const coverUrlListeners = new Set<() => void>();
let lastServerFingerprints = new Map<string, string>();
let remoteCoverEpoch = 0;

const emitCoverUrls = (): void => {
  for (const listener of coverUrlListeners) {
    listener();
  }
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
    for (const [cacheKey, objUrl] of remoteCoverUrlCache) {
      const sep = cacheKey.indexOf("|");
      const serverUrl = sep >= 0 ? cacheKey.slice(0, sep) : "";
      if (currentFingerprints.size === 0 || staleServers.has(serverUrl)) {
        if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(objUrl);
        }
        remoteCoverUrlCache.delete(cacheKey);
      }
    }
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

  const path = `/api/covers/${encodeURIComponent(coverHash)}?w=${width}`;
  const targetConn =
    envId !== undefined && envId !== LOCAL_ENVIRONMENT_ID
      ? (getRemoteConnectionById(envId) ?? (hasRemoteConnection() ? null : getRemoteConnection()))
      : getRemoteConnection();

  if (targetConn === null) {
    return path;
  }

  const cacheKey = `${targetConn.serverUrl}|${coverHash}|${width}`;
  const cached = remoteCoverUrlCache.get(cacheKey);
  if (cached !== undefined) return cached;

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
        if (!res.ok) return;
        const blob = await res.blob();
        if (epoch !== remoteCoverEpoch || blob.size === 0) return;
        const activeConn = getRemoteConnections().find((c) => c.serverUrl === serverUrl);
        if (!activeConn) return;
        const objUrl = URL.createObjectURL(blob);
        remoteCoverUrlCache.set(cacheKey, objUrl);
        emitCoverUrls();
      })
      .catch(() => undefined)
      .finally(() => {
        remoteCoverInflight.delete(cacheKey);
      });
  }
  return undefined;
};

export const resolveDiscoveryCoverSrc = (
  artworkUrl: string | undefined,
  envId?: EnvironmentId,
): string | undefined => {
  if (!artworkUrl) return undefined;
  const path = `/api/discovery/cover?url=${encodeURIComponent(artworkUrl)}`;
  const targetConn =
    envId !== undefined && envId !== LOCAL_ENVIRONMENT_ID
      ? (getRemoteConnectionById(envId) ?? (hasRemoteConnection() ? null : getRemoteConnection()))
      : getRemoteConnection();

  if (targetConn === null) {
    return path;
  }

  const cacheKey = `${targetConn.serverUrl}|discovery|${artworkUrl}`;
  const cached = remoteCoverUrlCache.get(cacheKey);
  if (cached !== undefined) return cached;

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
        if (!res.ok) return;
        const blob = await res.blob();
        if (epoch !== remoteCoverEpoch || blob.size === 0) return;
        const activeConn = getRemoteConnections().find((c) => c.serverUrl === serverUrl);
        if (!activeConn) return;
        const objUrl = URL.createObjectURL(blob);
        remoteCoverUrlCache.set(cacheKey, objUrl);
        emitCoverUrls();
      })
      .catch(() => undefined)
      .finally(() => {
        remoteCoverInflight.delete(cacheKey);
      });
  }
  return undefined;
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

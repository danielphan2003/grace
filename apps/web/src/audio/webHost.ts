// @effect-diagnostics globalFetch:off -- browser host adapter binding @grace/client-runtime to globalThis.fetch, localStorage, and Bearer/local cover resolution.
import {
  GraceApiClient,
  parseArtworkStylePref,
  parseSeekbarStylePref,
  STORAGE_ARTWORK_STYLE,
  STORAGE_SEEKBAR_STYLE,
  STORAGE_TAP_ARTWORK_SEEK,
  type ArtworkStylePref,
  type GraceHttpHost,
  type GraceHttpRequestInit,
  type GraceHttpResponse,
  type GraceStorageHost,
  type SeekbarStylePref,
} from "@grace/client-runtime";
import { isLocalCoverHash, localLibrary } from "./LocalLibrary.ts";
import {
  getAuthHeaders,
  getRemoteConnection,
  hasRemoteConnection,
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

export const fetchWithRemoteAuth = (path: string, init?: RequestInit): Promise<Response> => {
  const url = resolveRemoteApiUrl(path);
  const authHeaders = getAuthHeaders();
  if (Object.keys(authHeaders).length === 0) {
    return init !== undefined ? globalThis.fetch(url, init) : globalThis.fetch(url);
  }
  const mergedHeaders = new Headers(init?.headers);
  for (const [k, v] of Object.entries(authHeaders)) {
    if (!mergedHeaders.has(k)) mergedHeaders.set(k, v);
  }
  return globalThis.fetch(url, { ...init, headers: mergedHeaders });
};

const browserHttpHost: GraceHttpHost = {
  getConnection: () => {
    const conn = getRemoteConnection();
    return { serverUrl: conn?.serverUrl ?? "", token: conn?.token ?? "" };
  },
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
    const res =
      fetchInit !== undefined
        ? await globalThis.fetch(input, fetchInit)
        : await globalThis.fetch(input);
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
};

export const webApiClient = new GraceApiClient(browserHttpHost);

// Authenticated remote & local cover object-URL cache for <img> / CSS backgrounds.
const remoteCoverUrlCache = new Map<string, string>();
const remoteCoverInflight = new Set<string>();
const pendingLocalCoverReads = new Set<string>();
const coverUrlListeners = new Set<() => void>();
let remoteCoverEpoch = 0;

const emitCoverUrls = (): void => {
  for (const listener of coverUrlListeners) {
    listener();
  }
};

subscribeRemoteConnection(() => {
  remoteCoverEpoch += 1;
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    for (const url of remoteCoverUrlCache.values()) {
      URL.revokeObjectURL(url);
    }
  }
  remoteCoverUrlCache.clear();
  remoteCoverInflight.clear();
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
  if (!hasRemoteConnection()) {
    return path;
  }

  const conn = getRemoteConnection()!;
  const cacheKey = `${conn.serverUrl}|${coverHash}|${width}`;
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
    void fetchWithRemoteAuth(path)
      .then(async (res) => {
        if (!res.ok) return;
        const blob = await res.blob();
        if (epoch !== remoteCoverEpoch || blob.size === 0) return;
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

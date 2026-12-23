// @effect-diagnostics globalFetch:off -- browser same-origin host adapter binding @grace/client-runtime to globalThis.fetch and localStorage.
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

const browserHttpHost: GraceHttpHost = {
  getConnection: () => ({ serverUrl: "", token: "" }),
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

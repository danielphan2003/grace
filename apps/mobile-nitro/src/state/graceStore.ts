// @effect-diagnostics globalFetch:off -- binds Nitro runtime fetch into GraceClientStore.
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  GraceClientStore,
  hashCoverHue,
  type GraceClientSnapshot,
  type GraceHttpResponse,
  type PlaybackClockSnapshot,
} from "@grace/client-runtime";
import type { ClockSubscriberDemand } from "@grace/domain";
import { platformFetch } from "../platform/globals.ts";
import {
  createNativeAudioHost,
  createNativeOfflineHost,
  createNativeStorageHost,
  createNitroWebSocket,
  gracePlatform,
} from "../platform/native.ts";
import type { GraceAppearancePref } from "../ui/theme.ts";

export type LibraryFilter = "Favorites" | "Albums" | "Songs" | "Offline" | "Memories";
export type LibrarySort = "Newest" | "Oldest" | "Title" | "Artist";

export const LIBRARY_FILTERS: ReadonlyArray<LibraryFilter> = [
  "Favorites",
  "Albums",
  "Songs",
  "Offline",
  "Memories",
];

export const LIBRARY_SORTS: ReadonlyArray<LibrarySort> = ["Newest", "Oldest", "Title", "Artist"];

const PREF_FILTER_KEY = "grace.library.filter.v1";
const PREF_SORT_KEY = "grace.library.sort.v1";
const PREF_APPEARANCE_KEY = "grace.appearance.v1";

export const DEFAULT_SERVER_URL = "https://grace.c-137.me";

let storeInstance: GraceClientStore | null = null;
const hueCache = new Map<string, number>();

export function readStoredFilter(): LibraryFilter {
  const saved = gracePlatform().getItem(PREF_FILTER_KEY);
  return LIBRARY_FILTERS.find((f) => f === saved) ?? "Songs";
}

export function writeStoredFilter(filter: LibraryFilter): void {
  gracePlatform().setItem(PREF_FILTER_KEY, filter);
}

export function readStoredSort(): LibrarySort {
  const saved = gracePlatform().getItem(PREF_SORT_KEY);
  return LIBRARY_SORTS.find((s) => s === saved) ?? "Newest";
}

export function writeStoredSort(sort: LibrarySort): void {
  gracePlatform().setItem(PREF_SORT_KEY, sort);
}

export function readStoredAppearance(): GraceAppearancePref {
  const saved = gracePlatform().getItem(PREF_APPEARANCE_KEY);
  return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
}

export function writeStoredAppearance(appearance: GraceAppearancePref): void {
  gracePlatform().setItem(PREF_APPEARANCE_KEY, appearance);
}

export function getGraceStore(): GraceClientStore {
  if (storeInstance !== null) return storeInstance;

  const store = new GraceClientStore({
    storage: createNativeStorageHost(),
    audio: createNativeAudioHost(),
    offline: createNativeOfflineHost(),
    defaultServerUrl: DEFAULT_SERVER_URL,
    fetch: async (input, init): Promise<GraceHttpResponse> => {
      const response = await platformFetch(input, {
        ...(init?.method ? { method: init.method } : {}),
        ...(init?.headers ? { headers: init.headers } : {}),
        ...(init?.body !== undefined ? { body: init.body } : {}),
      });
      return {
        ok: response.ok,
        status: response.status,
        json: () => response.json(),
        text: () => response.text(),
      };
    },
    createWebSocket: createNitroWebSocket,
  });

  // Handle grace://pair and grace://auth/callback deep links from Android intents.
  gracePlatform().setOpenUrlListener((url) => {
    const codeMatch = /[?&]code=([^&]+)/u.exec(url);
    const tokenMatch = /[?&]token=([^&]+)/u.exec(url);
    const serverMatch = /[?&]server=([^&]+)/u.exec(url);
    const stateMatch = /[?&]state=([^&]+)/u.exec(url);
    const server = serverMatch?.[1]
      ? decodeURIComponent(serverMatch[1])
      : store.getSnapshot().serverUrl;
    if (tokenMatch?.[1]) {
      const token = decodeURIComponent(tokenMatch[1]);
      void store.connectWithToken(server, token).catch(() => {});
      return;
    }
    if (codeMatch?.[1]) {
      const code = decodeURIComponent(codeMatch[1]);
      const state = stateMatch?.[1] ? decodeURIComponent(stateMatch[1]) : undefined;
      void store
        .pairWithCode(
          server,
          code,
          gracePlatform().getDeviceName() || "Android",
          state ? { state } : undefined,
        )
        .catch(() => {});
    }
  });

  if (store.getSnapshot().connected) {
    void store.syncAll();
    void store.connectLive();
  }

  storeInstance = store;
  return store;
}

export function useGraceState(): GraceClientSnapshot {
  const store = getGraceStore();
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export function useGraceClock(demand: ClockSubscriberDemand): PlaybackClockSnapshot {
  const store = getGraceStore();
  return useSyncExternalStore(store.clock.subscribeClock(demand), store.getClockSnapshot);
}

export function useActiveArtworkHue(): number | null {
  const store = getGraceStore();
  const state = useGraceState();
  const track = state.currentTrack;
  const coverUrl = store.getTrackCoverUrl(track, 128);
  const fallbackHue = track ? hashCoverHue(`${track.artist}:${track.album}`) : null;
  const [hue, setHue] = useState<number | null>(() => {
    if (coverUrl && hueCache.has(coverUrl)) return hueCache.get(coverUrl)!;
    return fallbackHue;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- queries native BitmapFactory artwork hue extraction for the active cover URL
  useEffect(() => {
    if (!coverUrl) {
      setHue(fallbackHue);
      return;
    }
    const cached = hueCache.get(coverUrl);
    if (cached !== undefined) {
      setHue(cached);
      return;
    }
    setHue(fallbackHue);
    let cancelled = false;
    const auth = store.api.getAuthHeader() ?? "";
    void gracePlatform()
      .extractImageHue(coverUrl, auth)
      .then((extracted) => {
        if (cancelled) return;
        if (Number.isFinite(extracted) && extracted >= 0) {
          hueCache.set(coverUrl, extracted);
          setHue(extracted);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [coverUrl, fallbackHue, store]);

  return hue;
}

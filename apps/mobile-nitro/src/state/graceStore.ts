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
  gracePlatform,
} from "../platform/native.ts";

let storeInstance: GraceClientStore | null = null;
const hueCache = new Map<string, number>();

export function getGraceStore(): GraceClientStore {
  if (storeInstance !== null) return storeInstance;

  const store = new GraceClientStore({
    storage: createNativeStorageHost(),
    audio: createNativeAudioHost(),
    offline: createNativeOfflineHost(),
    defaultServerUrl: "https://grace.c-137.me",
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
    createWebSocket:
      typeof globalThis.WebSocket === "function"
        ? (url) => {
            const ws = new globalThis.WebSocket(url);
            return {
              addEventListener: (type, listener) => {
                ws.addEventListener(type, listener as EventListener);
              },
              close: () => ws.close(),
            };
          }
        : undefined,
  });

  // Handle grace://pair?server=...&code=... deep links from Android intents.
  gracePlatform().setOpenUrlListener((url) => {
    const match = /[?&]code=([^&]+)/u.exec(url);
    const serverMatch = /[?&]server=([^&]+)/u.exec(url);
    if (match?.[1]) {
      const code = decodeURIComponent(match[1]);
      const server = serverMatch?.[1]
        ? decodeURIComponent(serverMatch[1])
        : store.getSnapshot().serverUrl;
      void store.pairWithCode(server, code, gracePlatform().getDeviceName() || "Android");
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

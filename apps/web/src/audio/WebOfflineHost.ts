// @effect-diagnostics globalFetch:off -- browser Cache API / OPFS offline adapter implementing @grace/client-runtime GraceOfflineHost.
import type { GraceAudioTrackRef, GraceOfflineHost } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import type { OpfsAudioCache } from "./OpfsCache.ts";

const PIN_STORE = "grace-pins-v1";
const PIN_META_STORE = "grace-pins-meta-v1";
const pinKey = (id: string) => `/.grace/pins/${encodeURIComponent(id)}`;
const pinLyricsKey = (id: string) => `/.grace/pin-lyrics/${encodeURIComponent(id)}`;
const pinCoverKey = (id: string) => `/.grace/pin-cover/${encodeURIComponent(id)}`;

export const OPFS_PIN_URI_PREFIX = "grace-opfs://";

export const encodeOpfsPinUri = (trackId: string): string =>
  `${OPFS_PIN_URI_PREFIX}${encodeURIComponent(trackId)}`;

export const decodeOpfsPinUri = (uri: string): string | null => {
  if (!uri.startsWith(OPFS_PIN_URI_PREFIX)) return null;
  try {
    return decodeURIComponent(uri.slice(OPFS_PIN_URI_PREFIX.length));
  } catch {
    return null;
  }
};

export interface WebOfflineHostOptions {
  readonly cache: OpfsAudioCache;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly onChange?: () => void;
  readonly getTrackById?: (trackId: string) => Track | undefined;
}

export interface WebOfflineHost extends GraceOfflineHost {
  readonly hydrate: () => Promise<void>;
  readonly getCache: () => OpfsAudioCache;
  readonly getCachedCount: () => number;
  readonly getCachedBytes: () => number;
  readonly getCachedTrackIds: () => ReadonlySet<TrackId>;
  readonly getStorageMode: () => "opfs" | "memory";
}

const trackFromAudioRef = (ref: GraceAudioTrackRef): Track => ({
  id: ref.id as TrackId,
  title: ref.title || "Untitled",
  artist: ref.artist || "Unknown Artist",
  album: ref.album || "Unknown Album",
  durationMs: Math.max(0, Math.round(ref.durationMs)),
  codec: "flac",
  sizeBytes: 0,
  hasLyrics: false,
  updatedAtMs: 0,
  ...(ref.replayGainDb !== null ? { replayGainTrackDb: ref.replayGainDb } : {}),
  ...(ref.replayGainPeak !== null ? { replayGainTrackPeak: ref.replayGainPeak } : {}),
});

const hasCacheApi = (): boolean => typeof caches !== "undefined" && typeof caches.open === "function";

/**
 * Adapts `OpfsAudioCache` and browser Cache API pin stores to `GraceOfflineHost`.
 */
export const createWebOfflineHost = (options: WebOfflineHostOptions): WebOfflineHost => {
  const { cache } = options;
  const fetchImpl = options.fetchFn ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
  const pinnedIds = new Set<string>();
  const lyricsCache = new Map<string, string>();
  const coverObjectUrls = new Map<string, string>();
  let hydratePromise: Promise<void> | null = null;

  const notify = (): void => {
    options.onChange?.();
  };

  const syncPinnedFromCacheApi = async (): Promise<void> => {
    try {
      const ids = await cache.listPins();
      pinnedIds.clear();
      for (const id of ids) pinnedIds.add(id);
    } catch {
      // Cache API may be unavailable in private browsing or test environments.
    }
    notify();
  };

  const hydrate = (): Promise<void> => {
    if (hydratePromise !== null) return hydratePromise;
    hydratePromise = (async () => {
      try {
        await cache.hydrate();
      } catch {
        // OPFS can be unavailable in private browsing; memory fallback remains active.
      }
      await syncPinnedFromCacheApi();
    })();
    return hydratePromise;
  };

  const revokeCoverUrl = (trackId: string): void => {
    const existing = coverObjectUrls.get(trackId);
    if (existing !== undefined) {
      coverObjectUrls.delete(trackId);
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        try {
          URL.revokeObjectURL(existing);
        } catch {
          // Ignore invalid object URL revocation.
        }
      }
    }
  };

  return {
    hydrate,
    getCache: () => cache,
    getCachedCount: () => cache.getCachedCount(),
    getCachedBytes: () => cache.getCachedBytes(),
    getCachedTrackIds: () => cache.getCachedTrackIds(),
    getStorageMode: () => cache.getStorageMode(),

    isTrackPinned(trackId: string): boolean {
      return pinnedIds.has(trackId);
    },

    getLocalAudioUri(trackId: string): string | null {
      return pinnedIds.has(trackId) ? encodeOpfsPinUri(trackId) : null;
    },

    invalidateLocalAudioUri(_trackId: string): void {
      // OPFS pin URIs are symbolic markers; playback resolves bytes fresh from Cache API/OPFS.
    },

    refreshLocalState(): void {
      void syncPinnedFromCacheApi();
    },

    revalidateLocalTrack(_trackId: string): void {
      void syncPinnedFromCacheApi();
    },

    getLocalCoverUri(trackId: string): string | null {
      return coverObjectUrls.get(trackId) ?? null;
    },

    async pinCover(trackId: string, url: string, authHeader: string): Promise<void> {
      if (!url) return;
      const headers: Record<string, string> = {};
      if (authHeader) headers.Authorization = authHeader;
      const res = await fetchImpl(url, Object.keys(headers).length > 0 ? { headers } : undefined);
      if (!res.ok) return;
      const blob = await res.blob();
      if (hasCacheApi()) {
        try {
          const store = await caches.open(PIN_META_STORE);
          await store.put(pinCoverKey(trackId), new Response(blob));
        } catch {
          // Best-effort cover persistence.
        }
      }
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        revokeCoverUrl(trackId);
        coverObjectUrls.set(trackId, URL.createObjectURL(blob));
      }
    },

    getLocalLyrics(trackId: string): string | null {
      return lyricsCache.get(trackId) ?? null;
    },

    saveLocalLyrics(trackId: string, json: string): void {
      lyricsCache.set(trackId, json);
      if (hasCacheApi()) {
        void caches
          .open(PIN_META_STORE)
          .then((store) =>
            store.put(
              pinLyricsKey(trackId),
              new Response(json, { headers: { "content-type": "application/json" } }),
            ),
          )
          .catch(() => {
            // Best-effort lyrics persistence.
          });
      }
    },

    async pinTrack(ref: GraceAudioTrackRef): Promise<void> {
      const fullTrack = options.getTrackById?.(ref.id) ?? trackFromAudioRef(ref);
      if (ref.streamUrl && hasCacheApi() && !ref.streamUrl.startsWith(OPFS_PIN_URI_PREFIX)) {
        const headers: Record<string, string> = {};
        if (ref.authHeader) headers.Authorization = ref.authHeader;
        const res = await fetchImpl(
          ref.streamUrl,
          Object.keys(headers).length > 0 ? { headers } : undefined,
        );
        if (!res.ok || res.redirected) {
          throw new Error(`Stream unavailable (${res.status})`);
        }
        const blob = await res.blob();
        if (!blob.size) {
          throw new Error("Incomplete stream");
        }
        const store = await caches.open(PIN_STORE);
        await store.put(pinKey(ref.id), new Response(blob));
      } else {
        await cache.setPinned(fullTrack, true);
      }
      pinnedIds.add(ref.id);
      if (ref.coverUrl) {
        void this.pinCover?.(ref.id, ref.coverUrl, ref.authHeader ?? "").catch(() => {});
      }
      notify();
    },

    async unpinTrack(trackId: string): Promise<void> {
      const fullTrack = options.getTrackById?.(trackId) ?? {
        id: trackId as TrackId,
        title: "Untitled",
        artist: "Unknown Artist",
        album: "Unknown Album",
        durationMs: 0,
        codec: "flac",
        sizeBytes: 0,
        hasLyrics: false,
        updatedAtMs: 0,
      };
      try {
        await cache.setPinned(fullTrack, false);
      } catch {
        if (hasCacheApi()) {
          const store = await caches.open(PIN_STORE);
          await store.delete(pinKey(trackId));
        }
      }
      pinnedIds.delete(trackId);
      lyricsCache.delete(trackId);
      revokeCoverUrl(trackId);
      notify();
    },

    async clearAllPins(): Promise<void> {
      const ids = Array.from(pinnedIds);
      pinnedIds.clear();
      lyricsCache.clear();
      for (const id of Array.from(coverObjectUrls.keys())) revokeCoverUrl(id);
      if (hasCacheApi()) {
        try {
          const store = await caches.open(PIN_STORE);
          for (const id of ids) {
            await store.delete(pinKey(id));
          }
          const metaStore = await caches.open(PIN_META_STORE);
          for (const id of ids) {
            await metaStore.delete(pinLyricsKey(id));
            await metaStore.delete(pinCoverKey(id));
          }
        } catch {
          // Best-effort clear.
        }
      }
      cache.clear();
      notify();
    },

    listPinnedTrackIds(): ReadonlyArray<string> {
      return Array.from(pinnedIds);
    },
  };
};

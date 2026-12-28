import type { GraceOfflineHost } from "@grace/client-runtime";

export interface NativeOfflinePlatform {
  getLocalAudioUri(trackId: string): string | undefined;
  pinTrack(trackId: string, url: string, authHeader: string): Promise<string>;
  unpinTrack(trackId: string): Promise<void>;
  clearOfflineFiles(): Promise<void>;
  getLocalCoverUri(trackId: string): string | undefined;
  pinCover(trackId: string, url: string, authHeader: string): Promise<string>;
  getLocalLyrics(trackId: string): string | undefined;
  saveLocalLyrics(trackId: string, json: string): void;
  listPinnedTrackIds(): string[];
}

const MAX_COVER_URI_CACHE_ENTRIES = 2048;
const COVER_URI_CACHE_TTL_MS = 15_000;

interface CoverCacheEntry {
  readonly uri: string | null;
  readonly expiresAtMs: number;
}

export function createNativeOfflineHost(
  platform: NativeOfflinePlatform,
  now: () => number = Date.now,
): GraceOfflineHost {
  let pinnedTrackIds: Set<string> | null = null;
  const failedLocalAudioIds = new Set<string>();
  const coverUriCache = new Map<string, CoverCacheEntry>();
  const invalidateCoverUri = (trackId: string) => {
    coverUriCache.delete(trackId);
  };
  const refreshPinnedTrackIds = (): Set<string> => {
    const refreshed = new Set(platform.listPinnedTrackIds());
    for (const id of failedLocalAudioIds) refreshed.delete(id);
    pinnedTrackIds = refreshed;
    return refreshed;
  };
  const ensurePinnedTrackIds = (): Set<string> => pinnedTrackIds ?? refreshPinnedTrackIds();

  return {
    isTrackPinned: (trackId) => ensurePinnedTrackIds().has(trackId),
    getLocalAudioUri: (trackId) => {
      if (failedLocalAudioIds.has(trackId)) return null;
      const pinned = ensurePinnedTrackIds();
      if (!pinned.has(trackId)) return null;
      const uri = platform.getLocalAudioUri(trackId) ?? null;
      if (uri === null) pinned.delete(trackId);
      return uri;
    },
    invalidateLocalAudioUri: (trackId) => {
      failedLocalAudioIds.add(trackId);
      ensurePinnedTrackIds().delete(trackId);
      invalidateCoverUri(trackId);
    },
    refreshLocalState: () => {
      coverUriCache.clear();
    },
    revalidateLocalTrack: (trackId) => {
      invalidateCoverUri(trackId);
      const pinned = pinnedTrackIds;
      if (pinned?.has(trackId)) {
        const uri = platform.getLocalAudioUri(trackId) ?? null;
        if (uri === null) {
          failedLocalAudioIds.add(trackId);
          pinned.delete(trackId);
        }
      }
    },
    getLocalCoverUri: (trackId) => {
      const currentTime = now();
      const cached = coverUriCache.get(trackId);
      if (cached !== undefined && cached.expiresAtMs > currentTime) return cached.uri;
      if (cached !== undefined) coverUriCache.delete(trackId);
      const uri = platform.getLocalCoverUri(trackId) ?? null;
      if (coverUriCache.size >= MAX_COVER_URI_CACHE_ENTRIES) {
        const oldest = coverUriCache.keys().next().value;
        if (oldest !== undefined) coverUriCache.delete(oldest);
      }
      coverUriCache.set(trackId, {
        uri,
        expiresAtMs: currentTime + COVER_URI_CACHE_TTL_MS,
      });
      return uri;
    },
    pinCover: async (trackId, url, authHeader) => {
      try {
        await platform.pinCover(trackId, url, authHeader);
      } finally {
        invalidateCoverUri(trackId);
      }
    },
    getLocalLyrics: (trackId) => platform.getLocalLyrics(trackId) ?? null,
    saveLocalLyrics: (trackId, json) => platform.saveLocalLyrics(trackId, json),
    pinTrack: async (track) => {
      try {
        await platform.pinTrack(track.id, track.streamUrl, track.authHeader ?? "");
        failedLocalAudioIds.delete(track.id);
        (pinnedTrackIds ?? refreshPinnedTrackIds()).add(track.id);
      } finally {
        invalidateCoverUri(track.id);
      }
    },
    unpinTrack: async (trackId) => {
      try {
        await platform.unpinTrack(trackId);
        failedLocalAudioIds.delete(trackId);
        (pinnedTrackIds ?? refreshPinnedTrackIds()).delete(trackId);
      } finally {
        invalidateCoverUri(trackId);
      }
    },
    clearAllPins: async () => {
      try {
        await platform.clearOfflineFiles();
        failedLocalAudioIds.clear();
        pinnedTrackIds = new Set();
      } finally {
        coverUriCache.clear();
      }
    },
    listPinnedTrackIds: () => {
      const ids = platform.listPinnedTrackIds().filter((id) => !failedLocalAudioIds.has(id));
      pinnedTrackIds = new Set(ids);
      return ids;
    },
  };
}

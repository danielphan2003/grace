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

export function createNativeOfflineHost(platform: NativeOfflinePlatform): GraceOfflineHost {
  let pinnedTrackIds: Set<string> | null = null;
  const coverUriCache = new Map<string, string | null>();
  const invalidateCoverUri = (trackId: string) => {
    coverUriCache.delete(trackId);
  };
  const refreshPinnedTrackIds = (): Set<string> => {
    const refreshed = new Set(platform.listPinnedTrackIds());
    pinnedTrackIds = refreshed;
    return refreshed;
  };
  const ensurePinnedTrackIds = (): Set<string> => pinnedTrackIds ?? refreshPinnedTrackIds();

  return {
    isTrackPinned: (trackId) => ensurePinnedTrackIds().has(trackId),
    getLocalAudioUri: (trackId) => {
      const pinned = ensurePinnedTrackIds();
      if (!pinned.has(trackId)) return null;
      const uri = platform.getLocalAudioUri(trackId) ?? null;
      if (uri === null) pinned.delete(trackId);
      return uri;
    },
    invalidateLocalAudioUri: (trackId) => {
      ensurePinnedTrackIds().delete(trackId);
    },
    getLocalCoverUri: (trackId) => {
      if (coverUriCache.has(trackId)) return coverUriCache.get(trackId) ?? null;
      const uri = platform.getLocalCoverUri(trackId) ?? null;
      if (coverUriCache.size >= MAX_COVER_URI_CACHE_ENTRIES) {
        const oldest = coverUriCache.keys().next().value;
        if (oldest !== undefined) coverUriCache.delete(oldest);
      }
      coverUriCache.set(trackId, uri);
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
        (pinnedTrackIds ?? refreshPinnedTrackIds()).add(track.id);
      } finally {
        invalidateCoverUri(track.id);
      }
    },
    unpinTrack: async (trackId) => {
      try {
        await platform.unpinTrack(trackId);
        (pinnedTrackIds ?? refreshPinnedTrackIds()).delete(trackId);
      } finally {
        invalidateCoverUri(trackId);
      }
    },
    clearAllPins: async () => {
      try {
        await platform.clearOfflineFiles();
        pinnedTrackIds = new Set();
      } finally {
        coverUriCache.clear();
      }
    },
    listPinnedTrackIds: () => {
      const ids = platform.listPinnedTrackIds();
      pinnedTrackIds = new Set(ids);
      return ids;
    },
  };
}

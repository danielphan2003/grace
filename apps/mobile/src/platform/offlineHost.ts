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

export function createNativeOfflineHost(platform: NativeOfflinePlatform): GraceOfflineHost {
  let pinnedTrackIds: Set<string> | null = null;
  const ensurePinnedTrackIds = (): Set<string> => {
    if (pinnedTrackIds === null) {
      pinnedTrackIds = new Set(platform.listPinnedTrackIds());
    }
    return pinnedTrackIds;
  };

  return {
    isTrackPinned: (trackId) => ensurePinnedTrackIds().has(trackId),
    getLocalAudioUri: (trackId) => {
      const pinned = ensurePinnedTrackIds();
      if (!pinned.has(trackId)) return null;
      const uri = platform.getLocalAudioUri(trackId) ?? null;
      if (uri === null) pinned.delete(trackId);
      return uri;
    },
    getLocalCoverUri: (trackId) => platform.getLocalCoverUri(trackId) ?? null,
    pinCover: async (trackId, url, authHeader) => {
      await platform.pinCover(trackId, url, authHeader);
    },
    getLocalLyrics: (trackId) => platform.getLocalLyrics(trackId) ?? null,
    saveLocalLyrics: (trackId, json) => platform.saveLocalLyrics(trackId, json),
    pinTrack: async (track) => {
      await platform.pinTrack(track.id, track.streamUrl, track.authHeader ?? "");
      pinnedTrackIds?.add(track.id);
    },
    unpinTrack: async (trackId) => {
      await platform.unpinTrack(trackId);
      pinnedTrackIds?.delete(trackId);
    },
    clearAllPins: async () => {
      await platform.clearOfflineFiles();
      pinnedTrackIds = new Set();
    },
    listPinnedTrackIds: () => {
      const ids = platform.listPinnedTrackIds();
      pinnedTrackIds = new Set(ids);
      return ids;
    },
  };
}

import type { HybridObject } from "react-native-nitro-modules";

export interface GraceStore extends HybridObject<{ ios: "swift"; android: "kotlin" }> {
  open(dbPath: string): void;
  upsertTracksJson(tracksJson: string): number;
  removeTrackIds(trackIds: string[]): number;
  searchTracksJson(query: string, limit: number): string;
  saveLyricsJson(trackId: string, lyricsJson: string): void;
  getLyricsJson(trackId: string): string | undefined;
  getSyncCursor(): number;
  setSyncCursor(cursor: number): void;
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  getTrackCount(): number;
  close(): void;
  getFavoriteIds(): string[];
  setFavoriteIds(ids: string[]): void;
  enqueueFavoriteOp(trackId: string, isFavorite: boolean): void;
  getPendingFavoriteOpsJson(): string;
  clearPendingFavoriteOps(): void;
  getPinnedTrackIds(): string[];
  setTrackPinned(trackId: string, pinned: boolean): void;
  saveQueueStateJson(json: string): void;
  getQueueStateJson(): string | undefined;
  recordRecentSearch(query: string): void;
  getRecentSearches(limit: number): string[];
  clearRecentSearches(): void;
}

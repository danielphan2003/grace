import type { HybridObject } from "react-native-nitro-modules";

export type AudioPlaybackState = "idle" | "buffering" | "playing" | "paused" | "ended" | "error";

export type ReplayGainMode = "off" | "track" | "album";

export type AudioStreamQuality = "lossless" | "opus-320";

export interface AudioQueueItem {
  readonly trackId: string;
  readonly streamUrl: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly sizeBytes: number;
  readonly replayGainTrackDb?: number;
  readonly replayGainAlbumDb?: number;
  readonly artworkUrl?: string;
}

export interface AudioPlaybackSnapshot {
  readonly state: AudioPlaybackState;
  readonly currentIndex: number;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly bufferedMs: number;
  readonly cacheUsedBytes: number;
  readonly errorMessage?: string;
}

export interface GraceAudio extends HybridObject<{ ios: "swift"; android: "kotlin" }> {
  loadQueue(items: AudioQueueItem[], startIndex: number): Promise<void>;
  play(): void;
  pause(): void;
  seekTo(positionMs: number): void;
  skipToIndex(index: number): void;
  reorderQueue(items: AudioQueueItem[], currentIndex: number): void;
  setReplayGain(mode: ReplayGainMode, preampDb: number): void;
  setAuthHeader(headerValue: string): void;
  configurePrefetch(
    maxCacheBytes: number,
    lookaheadCount: number,
    quality: AudioStreamQuality,
    allowCellular: boolean,
  ): void;
  prefetchTracks(items: AudioQueueItem[]): Promise<void>;
  // Synchronous JSI read at a timeline or lyric boundary.
  getPlaybackClockMs(): number;
  getSnapshot(): AudioPlaybackSnapshot;
  onStateChange(listener: (snapshot: AudioPlaybackSnapshot) => void): () => void;
  setPlaybackRate(rate: number): void;
  setRepeatMode(mode: string): void;
  insertNext(items: AudioQueueItem[]): Promise<void>;
  appendQueue(items: AudioQueueItem[]): Promise<void>;
  removeQueueItem(index: number): Promise<void>;
  moveQueueItem(fromIndex: number, toIndex: number): Promise<void>;
  getCachedTrackIds(): string[];
  pinTracks(items: AudioQueueItem[]): Promise<void>;
  evictTrack(trackId: string): void;
  clearCache(): void;
  setSystemBarsStyle(isDark: boolean): void;
  onRemoteAction(listener: (action: string) => void): () => void;
  getMaterialYouPaletteJson(): string;
  extractArtworkPaletteJson(coverUrl: string, authHeader: string): Promise<string>;
  setPredictiveBackMode(mode: string): void;
  onPredictiveBackEvent(
    listener: (phase: string, progress: number, edge: number) => void,
  ): () => void;
}

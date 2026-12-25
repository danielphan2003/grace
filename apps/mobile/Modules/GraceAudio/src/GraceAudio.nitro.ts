import { Android, type HybridObject } from "nitro-core";

export * from "#nitro/GraceAudio";

export interface GraceAudioTrack {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly streamUrl: string;
  readonly coverUrl: string;
  readonly authHeader: string;
  readonly replayGainDb: number;
  readonly replayGainPeak: number;
  readonly isFavorite: boolean;
}

export interface GraceAudioState {
  readonly isPlaying: boolean;
  readonly isBuffering: boolean;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly currentIndex: number;
  readonly activeTrackId: string;
  readonly error: string;
}

@Android({ language: "kotlin", implementation: { className: "HybridGraceAudio" } })
export declare class GraceAudio extends HybridObject {
  public constructor();

  setQueue(
    tracks: GraceAudioTrack[],
    startIndex: number,
    startPositionMs: number,
    autoPlay: boolean,
  ): void;
  updateUpcomingQueue(tracks: GraceAudioTrack[], currentIndex: number): void;
  seekToIndex(index: number, positionMs: number, autoPlay: boolean): void;
  play(): void;
  pause(): void;
  seek(positionMs: number): void;
  next(): void;
  previous(): void;
  setReplayGainMode(mode: string): void;
  setRepeatMode(mode: string): void;
  setPlaybackSpeed(speed: number): void;
  setAudioOffloadEnabled(enabled: boolean): void;
  setAacOffloadEnabled(enabled: boolean): void;
  setIgnoreAudioFocus(ignore: boolean): void;
  setVolumeLongPressSkip(enabled: boolean): void;
  updateTrackFavorite(trackId: string, favorite: boolean): void;
  clearAuth(): void;
  prewarmUrl(url: string, authHeader: string): void;
  clearStreamCache(): Promise<void>;
  getState(): GraceAudioState;
  getLiveQueue(): GraceAudioTrack[];
  setStateListener(listener?: (state: GraceAudioState) => void): void;
  setRemoteCommandListener(listener?: (command: string) => void): void;
}

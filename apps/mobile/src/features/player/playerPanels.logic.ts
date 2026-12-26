import type {
  EnvironmentSummary,
  GraceClientSnapshot,
  LyricsDisplayPrefs,
} from "@grace/client-runtime";
import type { LyricsDocument, TrackId } from "@grace/contracts";

export interface PlayerQueueListSelection {
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly environments: ReadonlyArray<EnvironmentSummary>;
}

export function selectPlayerQueueListState(state: GraceClientSnapshot): PlayerQueueListSelection {
  return {
    favoriteIds: state.favoriteIds,
    environments: state.environments,
  };
}

export interface PlayerLyricsViewSelection {
  readonly lyrics: LyricsDocument | null;
  readonly lyricsStatus: GraceClientSnapshot["lyricsStatus"];
  readonly lyricsOffsetMs: number;
  readonly lyricsPrefs: LyricsDisplayPrefs;
  readonly isPlaying: boolean;
}

export function selectPlayerLyricsViewState(state: GraceClientSnapshot): PlayerLyricsViewSelection {
  return {
    lyrics: state.lyrics,
    lyricsStatus: state.lyricsStatus,
    lyricsOffsetMs: state.lyricsOffsetMs,
    lyricsPrefs: state.lyricsPrefs,
    isPlaying: state.audio.isPlaying,
  };
}

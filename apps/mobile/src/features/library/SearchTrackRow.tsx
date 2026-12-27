import { memo, useMemo } from "react";
import type { Track } from "@grace/contracts";
import { getGraceStore } from "../../state/graceStore.ts";
import { useGraceSnapshotSelector } from "../../state/graceSelector.ts";
import { sameTrackRowFlags, selectTrackRowFlags } from "./libraryList.logic.ts";
import { TrackRow } from "./TrackRow.tsx";

export interface SearchTrackActions {
  readonly onPress: (track: Track, index: number) => void;
  readonly onOpenAlbum: (track: Track) => void;
  readonly onOpenArtist: (track: Track) => void;
  readonly onSaveMemory: (track: Track) => void;
  readonly onOpenAudioSource: (track: Track) => void;
  readonly onRefetchMetadata: (track: Track) => void;
}

export const SearchTrackRow = memo(function SearchTrackRow(props: {
  readonly track: Track;
  readonly index: number;
  readonly actions: SearchTrackActions;
}) {
  const store = getGraceStore();
  const { track, index, actions } = props;
  const selector = useMemo(() => selectTrackRowFlags(track.id), [track.id]);
  const flags = useGraceSnapshotSelector(store, selector, sameTrackRowFlags);
  return (
    <TrackRow
      track={track}
      isActive={flags.isActive}
      isPlaying={flags.isPlaying}
      isFavorite={flags.isFavorite}
      isPinned={flags.isPinned}
      isPinning={flags.isPinning}
      isUnavailable={flags.isUnavailable}
      onPress={() => actions.onPress(track, index)}
      onOpenAlbum={() => actions.onOpenAlbum(track)}
      onOpenArtist={() => actions.onOpenArtist(track)}
      onSaveMemory={() => actions.onSaveMemory(track)}
      onOpenAudioSource={() => actions.onOpenAudioSource(track)}
      onRefetchMetadata={() => actions.onRefetchMetadata(track)}
    />
  );
});

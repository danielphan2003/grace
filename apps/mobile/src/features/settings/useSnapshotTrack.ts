import { useMemo } from "react";
import type { Track } from "@grace/contracts";
import { shallowEqualRecord, useGraceSelector } from "../../state/graceStore.ts";
import { findTrackInSnapshot, selectSnapshotTrackFields } from "./settings.logic.ts";

export function useSnapshotTrack(trackId: string): Track | null {
  const snapshot = useGraceSelector(selectSnapshotTrackFields, shallowEqualRecord);
  return useMemo(
    () =>
      findTrackInSnapshot(
        {
          currentTrack: snapshot.currentTrack,
          queue: snapshot.queue,
          tracks: snapshot.tracks,
        },
        trackId,
      ),
    [snapshot.currentTrack, snapshot.queue, snapshot.tracks, trackId],
  );
}

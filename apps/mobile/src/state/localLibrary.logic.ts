import type { AudioCodec } from "@grace/contracts";

export interface ScannedLocalTrackRecord {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly trackNumber?: number;
  readonly durationMs: number;
  readonly codec: AudioCodec;
  readonly sizeBytes: number;
  readonly audioUri: string;
  readonly coverUri?: string;
  readonly updatedAtMs: number;
}

function recordEquals(a: ScannedLocalTrackRecord, b: ScannedLocalTrackRecord): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.album === b.album &&
    a.trackNumber === b.trackNumber &&
    a.durationMs === b.durationMs &&
    a.codec === b.codec &&
    a.sizeBytes === b.sizeBytes &&
    a.audioUri === b.audioUri &&
    a.coverUri === b.coverUri &&
    a.updatedAtMs === b.updatedAtMs
  );
}

export function recordsEqual(
  previous: ReadonlyArray<ScannedLocalTrackRecord>,
  next: ReadonlyArray<ScannedLocalTrackRecord>,
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i += 1) {
    if (!recordEquals(previous[i]!, next[i]!)) return false;
  }
  return true;
}

export function shouldSkipLocalTrackRefresh(
  lastApplied: ReadonlyArray<ScannedLocalTrackRecord> | null,
  next: ReadonlyArray<ScannedLocalTrackRecord>,
): boolean {
  return lastApplied !== null && recordsEqual(lastApplied, next);
}

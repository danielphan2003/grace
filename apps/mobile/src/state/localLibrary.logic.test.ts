import { describe, expect, it } from "vite-plus/test";

import {
  recordsEqual,
  shouldSkipLocalTrackRefresh,
  type ScannedLocalTrackRecord,
} from "./localLibrary.logic.ts";

function makeRecord(overrides: Partial<ScannedLocalTrackRecord> = {}): ScannedLocalTrackRecord {
  return {
    id: "trk_local_1",
    title: "Local Song",
    artist: "Local Artist",
    album: "Local Album",
    trackNumber: 3,
    durationMs: 183_000,
    codec: "flac",
    sizeBytes: 42_000_000,
    audioUri: "content://music/track1.flac",
    coverUri: "content://music/cover1.jpg",
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe("localLibrary.logic", () => {
  it("treats identical scanned records as equal", () => {
    expect(recordsEqual([makeRecord()], [makeRecord()])).toBe(true);
    expect(recordsEqual([], [])).toBe(true);
  });

  it("detects changes in every compared record field", () => {
    const base = makeRecord();
    const variants: Array<Partial<ScannedLocalTrackRecord>> = [
      { id: "trk_local_2" },
      { title: "Other Title" },
      { artist: "Other Artist" },
      { album: "Other Album" },
      { trackNumber: 4 },
      { trackNumber: undefined },
      { durationMs: 184_000 },
      { codec: "mp3" },
      { sizeBytes: 41_000_000 },
      { audioUri: "content://music/track2.flac" },
      { coverUri: "content://music/cover2.jpg" },
      { coverUri: undefined },
      { updatedAtMs: 1_700_000_000_001 },
    ];
    for (const variant of variants) {
      expect(recordsEqual([base], [makeRecord(variant)])).toBe(false);
    }
  });

  it("detects added, removed, and reordered records", () => {
    const first = makeRecord({ id: "trk_a" });
    const second = makeRecord({ id: "trk_b" });
    expect(recordsEqual([first], [first, second])).toBe(false);
    expect(recordsEqual([first, second], [second, first])).toBe(false);
  });

  it("skips unchanged local refresh work and applies changed records", () => {
    const records = [makeRecord(), makeRecord({ id: "trk_local_2" })];
    expect(shouldSkipLocalTrackRefresh(null, records)).toBe(false);
    expect(shouldSkipLocalTrackRefresh(records, records)).toBe(true);
    expect(
      shouldSkipLocalTrackRefresh(
        records,
        records.map((record) => ({ ...record })),
      ),
    ).toBe(true);
    const changed = [records[0]!, { ...records[1]!, updatedAtMs: 42 }];
    expect(shouldSkipLocalTrackRefresh(records, changed)).toBe(false);
    expect(shouldSkipLocalTrackRefresh([], [])).toBe(true);
  });
});

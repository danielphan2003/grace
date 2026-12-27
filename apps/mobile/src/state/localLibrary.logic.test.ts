import { describe, expect, it } from "vite-plus/test";

import {
  parseLocalScanFullRevision,
  parseLocalScanRevision,
  parseScannedLocalTracksJson,
  parseUnchangedLocalScanToken,
  planLocalScanRefresh,
  recordsEqual,
  resolveLocalScanForceFull,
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

  it("parses full scan JSON with existing defaults and filters invalid rows", () => {
    const rawJson = JSON.stringify([
      makeRecord(),
      {
        id: " trk_local_2 ",
        title: " Second ",
        artist: " ",
        album: "",
        durationMs: 12.4,
        codec: "FLAC",
        sizeBytes: 99.6,
        audioUri: " content://music/track2.flac ",
        updatedAtMs: 1_700_000_000_123.4,
      },
      {
        id: "trk_local_3",
        title: "Fallback codec",
        codec: "unknown",
        durationMs: -1,
        sizeBytes: -1,
        audioUri: "content://music/track3.flac",
        trackNumber: 0,
        updatedAtMs: 10,
        coverUri: "   ",
      },
      { id: "missing-audio-uri", title: "No URI" },
      null,
    ]);
    const records = parseScannedLocalTracksJson(rawJson);
    expect(records).toEqual([
      makeRecord(),
      {
        id: "trk_local_2",
        title: "Second",
        artist: "Unknown artist",
        album: "Singles",
        durationMs: 12,
        codec: "flac",
        sizeBytes: 100,
        audioUri: "content://music/track2.flac",
        updatedAtMs: 1_700_000_000_123,
      },
      {
        id: "trk_local_3",
        title: "Fallback codec",
        artist: "Unknown artist",
        album: "Singles",
        durationMs: 0,
        codec: "mp3",
        sizeBytes: 0,
        audioUri: "content://music/track3.flac",
        updatedAtMs: 10,
      },
    ]);
  });

  it("treats corrupt or non-array full scan JSON as empty records", () => {
    expect(parseScannedLocalTracksJson("")).toEqual([]);
    expect(parseScannedLocalTracksJson("{")).toEqual([]);
    expect(parseScannedLocalTracksJson('{"unchanged":true}')).toEqual([]);
    expect(parseScannedLocalTracksJson("null")).toEqual([]);
    expect(parseScannedLocalTracksJson("[]")).toEqual([]);
  });

  it("parses the compact unchanged sentinel token", () => {
    expect(
      parseUnchangedLocalScanToken('{"unchanged":true,"revision":"abc123","count":42}'),
    ).toEqual({
      unchanged: true,
      revision: "abc123",
      count: 42,
    });
    expect(parseUnchangedLocalScanToken('{"count":0,"revision":"rev","unchanged":true}')).toEqual({
      unchanged: true,
      revision: "rev",
      count: 0,
    });
  });

  it("rejects full JSON, legacy cache JSON, and malformed sentinels", () => {
    expect(parseUnchangedLocalScanToken(JSON.stringify([makeRecord()]))).toBeNull();
    expect(parseUnchangedLocalScanToken('{"unchanged":false,"revision":"r","count":1}')).toBeNull();
    expect(parseUnchangedLocalScanToken('{"unchanged":true,"revision":"","count":1}')).toBeNull();
    expect(parseUnchangedLocalScanToken('{"unchanged":true,"revision":1,"count":1}')).toBeNull();
    expect(parseUnchangedLocalScanToken('{"unchanged":true,"revision":"r","count":-1}')).toBeNull();
    expect(
      parseUnchangedLocalScanToken('{"unchanged":true,"revision":"r","count":1.5}'),
    ).toBeNull();
    expect(parseUnchangedLocalScanToken('{"unchanged":true,"revision":"r"')).toBeNull();
    expect(parseUnchangedLocalScanToken("null")).toBeNull();
    const oversized = `{"unchanged":true,"revision":"r","count":1,"pad":"${"x".repeat(5_000)}"}`;
    expect(parseUnchangedLocalScanToken(oversized)).toBeNull();
    expect(
      parseUnchangedLocalScanToken('{"unchanged":true,"revision":"r","count":9007199254740992}'),
    ).toBeNull();
    expect(
      parseUnchangedLocalScanToken('{"unchanged":true,"revision":"r","count":1e30}'),
    ).toBeNull();
    expect(
      parseUnchangedLocalScanToken(`{"unchanged":true,"revision":"${"x".repeat(129)}","count":1}`),
    ).toBeNull();
    expect(
      parseUnchangedLocalScanToken('{"unchanged":true,"revision":"   ","count":1}'),
    ).toBeNull();
  });

  it("plans sentinel no-op refresh only when applied count and revision match", () => {
    const applied = [makeRecord(), makeRecord({ id: "trk_local_2" })];
    const sentinel = '{"unchanged":true,"revision":"rev-1","count":2}';
    expect(planLocalScanRefresh(sentinel, applied, "rev-1")).toEqual({
      kind: "unchanged",
      revision: "rev-1",
      count: 2,
    });
    expect(planLocalScanRefresh(sentinel, [], "rev-1")).toEqual({ kind: "retry-full" });
    expect(planLocalScanRefresh(sentinel, null, "rev-1")).toEqual({ kind: "retry-full" });
    expect(planLocalScanRefresh(sentinel, applied, "rev-0")).toEqual({ kind: "retry-full" });
    expect(planLocalScanRefresh(sentinel, applied, null)).toEqual({ kind: "retry-full" });
    expect(planLocalScanRefresh(sentinel, applied, "")).toEqual({ kind: "retry-full" });
    expect(planLocalScanRefresh(sentinel, applied, "  rev-1  ")).toEqual({
      kind: "unchanged",
      revision: "rev-1",
      count: 2,
    });
  });

  it("plans full refresh for full scan JSON and retries once for unmatched sentinels", () => {
    const records = [makeRecord()];
    const rawJson = JSON.stringify(records);
    const plan = planLocalScanRefresh(rawJson, records, "rev-1");
    expect(plan).toEqual({ kind: "full", rawJson });
    if (plan.kind === "full") {
      expect(parseScannedLocalTracksJson(plan.rawJson)).toEqual(records);
    }
    expect(planLocalScanRefresh('{"unchanged":true,"revision":"r","count":1}', null, "r")).toEqual({
      kind: "retry-full",
    });
    expect(planLocalScanRefresh("not json", records, "rev-1")).toEqual({
      kind: "full",
      rawJson: "not json",
    });
    expect(
      planLocalScanRefresh(
        `{"unchanged":true,"revision":"${"x".repeat(129)}","count":1}`,
        records,
        "rev-1",
      ),
    ).toEqual({ kind: "retry-full" });
    expect(planLocalScanRefresh('{"unchanged":true,"revision":"r"', records, "rev-1")).toEqual({
      kind: "retry-full",
    });
    expect(planLocalScanRefresh('{"other":true}', records, "rev-1")).toEqual({
      kind: "full",
      rawJson: '{"other":true}',
    });
  });

  it("keeps sentinel and full-path results equivalent for the same records", () => {
    const records = [makeRecord(), makeRecord({ id: "trk_local_2", updatedAtMs: 42 })];
    const fullPlan = planLocalScanRefresh(JSON.stringify(records), records, "rev-2");
    expect(fullPlan.kind).toBe("full");
    const parsedRecords =
      fullPlan.kind === "full" ? parseScannedLocalTracksJson(fullPlan.rawJson) : [];
    expect(recordsEqual(parsedRecords, records)).toBe(true);
    const sentinelPlan = planLocalScanRefresh(
      `{"unchanged":true,"revision":"rev-2","count":${records.length}}`,
      parsedRecords,
      "rev-2",
    );
    expect(sentinelPlan).toEqual({
      kind: "unchanged",
      revision: "rev-2",
      count: records.length,
    });
    expect(shouldSkipLocalTrackRefresh(records, parsedRecords)).toBe(true);
  });

  it("parses full-scan envelopes with revision and legacy arrays without one", () => {
    const records = [makeRecord()];
    const envelope = JSON.stringify({ revision: "rev-envelope", records });
    expect(parseScannedLocalTracksJson(envelope)).toEqual(records);
    expect(parseLocalScanFullRevision(envelope)).toBe("rev-envelope");
    expect(parseScannedLocalTracksJson(JSON.stringify(records))).toEqual(records);
    expect(parseLocalScanFullRevision(JSON.stringify(records))).toBeNull();
    expect(parseLocalScanFullRevision('{"revision":"orphan"}')).toBeNull();
    expect(parseLocalScanFullRevision('{"revision":"","records":[]}')).toBeNull();
    expect(parseLocalScanFullRevision('{"revision":"rev","records":{}}')).toBeNull();
    expect(parseLocalScanFullRevision('{"unchanged":true,"revision":"rev","count":1}')).toBeNull();
    expect(parseLocalScanFullRevision("{")).toBeNull();
    expect(parseScannedLocalTracksJson('{"revision":"rev","records":[]}')).toEqual([]);
    expect(
      parseLocalScanFullRevision(JSON.stringify({ revision: "x".repeat(129), records: [] })),
    ).toBeNull();
    expect(parseLocalScanFullRevision(JSON.stringify({ revision: "   ", records: [] }))).toBeNull();
  });

  it("validates persisted revisions and resolves the force-full bypass switch", () => {
    expect(parseLocalScanRevision("  rev-1  ")).toBe("rev-1");
    expect(parseLocalScanRevision("")).toBeNull();
    expect(parseLocalScanRevision(null)).toBeNull();
    expect(parseLocalScanRevision(undefined)).toBeNull();
    expect(parseLocalScanRevision("x".repeat(129))).toBeNull();
    expect(parseLocalScanRevision("x".repeat(10_000))).toBeNull();
    expect(parseLocalScanRevision(" ".repeat(10_000))).toBeNull();
    expect(resolveLocalScanForceFull(false, null)).toBe(false);
    expect(resolveLocalScanForceFull(false, "0")).toBe(false);
    expect(resolveLocalScanForceFull(false, "1")).toBe(true);
    expect(resolveLocalScanForceFull(false, " 1 ")).toBe(true);
    expect(resolveLocalScanForceFull(false, "true")).toBe(false);
    expect(resolveLocalScanForceFull(false, "")).toBe(false);
    expect(resolveLocalScanForceFull(true, null)).toBe(true);
  });
});

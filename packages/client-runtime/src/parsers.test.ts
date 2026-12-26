import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  FavoritesResponse as FavoritesResponseSchema,
  ListeningHistoryEntry as ListeningHistoryEntrySchema,
  ListeningHistoryResponse as ListeningHistoryResponseSchema,
  MusicMemory as MusicMemorySchema,
  SyncDeltaResponse as SyncDeltaResponseSchema,
  Track as TrackSchema,
} from "@grace/contracts";

import {
  parseFavoritesWithTimestamps,
  parseListeningHistoryEntry,
  parseListeningHistoryResponse,
  parseMusicMemory,
  parseSyncDeltaResponse,
  parseTrack,
  sanitizeFavoriteTimestamps,
} from "./parsers.ts";

const decodeTrackSchema = Schema.decodeUnknownSync(TrackSchema);
const decodeSyncDeltaSchema = Schema.decodeUnknownSync(SyncDeltaResponseSchema);
const decodeMusicMemorySchema = Schema.decodeUnknownSync(MusicMemorySchema);
const decodeHistoryEntrySchema = Schema.decodeUnknownSync(ListeningHistoryEntrySchema);
const decodeHistoryResponseSchema = Schema.decodeUnknownSync(ListeningHistoryResponseSchema);
const decodeFavoritesSchema = Schema.decodeUnknownSync(FavoritesResponseSchema);

const runResult = <T>(
  fn: () => T,
): { readonly ok: true; readonly value: T } | { readonly ok: false } => {
  try {
    return { ok: true, value: fn() };
  } catch {
    return { ok: false };
  }
};

const assertParity = <T>(fast: () => T, schema: () => T, expectedErrorMessage?: string): void => {
  const fastResult = runResult(fast);
  const schemaResult = runResult(schema);
  expect(fastResult.ok).toBe(schemaResult.ok);
  if (fastResult.ok && schemaResult.ok) {
    expect(fastResult.value).toEqual(schemaResult.value);
    if (
      typeof fastResult.value === "object" &&
      fastResult.value !== null &&
      typeof schemaResult.value === "object" &&
      schemaResult.value !== null
    ) {
      expect(Object.keys(fastResult.value)).toEqual(Object.keys(schemaResult.value));
    }
  } else if (!fastResult.ok && expectedErrorMessage !== undefined) {
    expect(fast).toThrow(expectedErrorMessage);
  }
};

const baseTrack = {
  id: "trk_001",
  title: "Café 音楽 🎵",
  artist: "Nadia Vance",
  album: "Glass Meridian",
  durationMs: 243_000,
  sizeBytes: 32_100_000,
  codec: "flac",
  hasLyrics: true,
  updatedAtMs: 1_760_000_000_000,
};

const fullTrack = {
  id: "trk_full",
  title: "星を聴く",
  artist: "Ryuji Sato",
  artists: ["Ryuji Sato", "Nadia Vance"],
  album: "Night Signals",
  trackNumber: 2,
  discNumber: 1,
  durationMs: 0,
  sizeBytes: 0,
  sampleRateHz: 96_000,
  bitDepth: 24,
  bitrateKbps: 2_800,
  codec: "alac",
  replayGainTrackDb: -6.25,
  replayGainAlbumDb: -5.5,
  replayGainTrackPeak: 0.987,
  replayGainAlbumPeak: 0.999,
  hasLyrics: true,
  lyricsFormat: "ttml",
  coverHash: "deadbeef01",
  updatedAtMs: -1,
  audioUpdatedAtMs: 1_759_999_999_000,
};

const baseSyncDelta = {
  fromCursor: 0,
  cursor: 42,
  hasMore: false,
  upsertedTracks: [baseTrack, fullTrack],
  removedTrackIds: ["trk_old_1", "trk_old_2"],
};

const baseMemory = {
  id: "mem_1",
  userId: "usr_1",
  recognizedTitle: "Glass Meridian",
  recognizedArtist: "Nadia Vance",
  heardAtMs: 1_760_000_123_000,
  source: "listen",
};

const normalizeMemoryLikeOld = (raw: unknown): unknown => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((key === "trackId" || key === "placeLabel" || key === "note") && value === "") {
      continue;
    }
    out[key] = value;
  }
  return out;
};

describe("parsers direct validator parity", () => {
  it("matches Track schema for valid records, optional fields, codecs, and key order", () => {
    const validCases: Array<unknown> = [
      baseTrack,
      fullTrack,
      { ...baseTrack, codec: "opus", lyricsFormat: "elrc" },
      { ...baseTrack, codec: "aac", lyricsFormat: "lrc" },
      { ...baseTrack, codec: "mp3", lyricsFormat: "plain" },
      { ...baseTrack, codec: "wav", hasLyrics: false },
      { ...baseTrack, artists: [] },
      { ...baseTrack, durationMs: -0, sizeBytes: -0, replayGainTrackDb: 0 },
      { ...baseTrack, extraField: "stripped", another: 123 },
      { ...baseTrack, updatedAtMs: Number.MAX_SAFE_INTEGER },
      { ...baseTrack, updatedAtMs: Number.MIN_SAFE_INTEGER },
      { ...baseTrack, title: "   ", artist: "\t", album: "\n" },
      Object.assign(Object.create(null), baseTrack),
      Object.assign(Object.create({ trackNumber: 5 }), baseTrack),
    ];

    for (const input of validCases) {
      assertParity(
        () => parseTrack(input),
        () => decodeTrackSchema(input),
        "Invalid track payload",
      );
    }

    const inputWithArtists = { ...baseTrack, artists: ["A", "B"] };
    const parsed = parseTrack(inputWithArtists);
    inputWithArtists.artists.push("C");
    expect(parsed.artists).toEqual(["A", "B"]);
  });

  it("matches Track schema rejection for invalid records and edge constraints", () => {
    const invalidCases: Array<unknown> = [
      null,
      undefined,
      42,
      "track",
      true,
      [],
      {},
      { ...baseTrack, id: "" },
      { ...baseTrack, id: 123 },
      { ...baseTrack, title: "" },
      { ...baseTrack, artist: "" },
      { ...baseTrack, album: "" },
      { ...baseTrack, artists: "not-an-array" },
      { ...baseTrack, artists: [""] },
      { ...baseTrack, artists: [123] },
      { ...baseTrack, trackNumber: undefined },
      { ...baseTrack, trackNumber: null },
      { ...baseTrack, trackNumber: 1.5 },
      { ...baseTrack, discNumber: 2.1 },
      { ...baseTrack, discNumber: Number.NaN },
      { ...baseTrack, durationMs: -1 },
      { ...baseTrack, durationMs: 1.5 },
      { ...baseTrack, durationMs: Number.POSITIVE_INFINITY },
      { ...baseTrack, sizeBytes: -10 },
      { ...baseTrack, sizeBytes: Number.MAX_SAFE_INTEGER + 1 },
      { ...baseTrack, sampleRateHz: 44100.5 },
      { ...baseTrack, bitDepth: "16" },
      { ...baseTrack, bitrateKbps: Number.NEGATIVE_INFINITY },
      { ...baseTrack, codec: "ogg" },
      { ...baseTrack, codec: "FLAC" },
      { ...baseTrack, replayGainTrackDb: Number.NaN },
      { ...baseTrack, replayGainAlbumDb: Number.POSITIVE_INFINITY },
      { ...baseTrack, replayGainTrackPeak: Number.NEGATIVE_INFINITY },
      { ...baseTrack, replayGainAlbumPeak: "0.9" },
      { ...baseTrack, hasLyrics: 1 },
      { ...baseTrack, lyricsFormat: "srt" },
      { ...baseTrack, lyricsFormat: undefined },
      { ...baseTrack, coverHash: "" },
      { ...baseTrack, coverHash: null },
      { ...baseTrack, updatedAtMs: 1.2 },
      { ...baseTrack, updatedAtMs: Number.MAX_SAFE_INTEGER + 1 },
      { ...baseTrack, updatedAtMs: 1e20 },
      { ...baseTrack, audioUpdatedAtMs: undefined },
      { ...baseTrack, audioUpdatedAtMs: 100.5 },
    ];

    for (const input of invalidCases) {
      assertParity(
        () => parseTrack(input),
        () => decodeTrackSchema(input),
        "Invalid track payload",
      );
    }
  });

  it("matches SyncDeltaResponse schema for valid and invalid payloads including optional serverMaxCursor", () => {
    const validCases: Array<unknown> = [
      baseSyncDelta,
      { ...baseSyncDelta, serverMaxCursor: 100 },
      { ...baseSyncDelta, serverMaxCursor: 100.5 },
      { ...baseSyncDelta, serverMaxCursor: undefined },
      { ...baseSyncDelta, serverMaxCursor: Number.NaN },
      { ...baseSyncDelta, serverMaxCursor: Number.POSITIVE_INFINITY },
      { ...baseSyncDelta, upsertedTracks: [], removedTrackIds: [], hasMore: true },
      { ...baseSyncDelta, extra: true },
      Object.assign(Object.create({ serverMaxCursor: 99 }), baseSyncDelta),
    ];
    for (const input of validCases) {
      assertParity(
        () => parseSyncDeltaResponse(input),
        () => decodeSyncDeltaSchema(input),
        "Invalid sync delta payload",
      );
    }

    const inputWithArrays = {
      ...baseSyncDelta,
      upsertedTracks: [{ ...baseTrack }],
      removedTrackIds: ["rm_1"],
    };
    const parsed = parseSyncDeltaResponse(inputWithArrays);
    inputWithArrays.removedTrackIds.push("rm_2");
    expect(parsed.removedTrackIds).toEqual(["rm_1"]);

    const invalidCases: Array<unknown> = [
      null,
      [],
      "sync",
      { ...baseSyncDelta, fromCursor: -1 },
      { ...baseSyncDelta, fromCursor: 1.5 },
      { ...baseSyncDelta, cursor: -5 },
      { ...baseSyncDelta, cursor: Number.MAX_SAFE_INTEGER + 1 },
      { ...baseSyncDelta, hasMore: "false" },
      { ...baseSyncDelta, upsertedTracks: "nope" },
      { ...baseSyncDelta, upsertedTracks: [{ ...baseTrack, codec: "invalid" }] },
      { ...baseSyncDelta, removedTrackIds: "nope" },
      { ...baseSyncDelta, removedTrackIds: [""] },
      { ...baseSyncDelta, removedTrackIds: [42] },
      { ...baseSyncDelta, serverMaxCursor: null },
      { ...baseSyncDelta, serverMaxCursor: "100" },
    ];
    for (const input of invalidCases) {
      assertParity(
        () => parseSyncDeltaResponse(input),
        () => decodeSyncDeltaSchema(input),
        "Invalid sync delta payload",
      );
    }
  });

  it("matches MusicMemory normalization and schema validation", () => {
    const validCases: Array<unknown> = [
      baseMemory,
      {
        ...baseMemory,
        trackId: "trk_1",
        placeLabel: "Tokyo",
        note: "Vinyl shop",
        source: "playback",
      },
      { ...baseMemory, trackId: "", placeLabel: "", note: "" },
      { ...baseMemory, extra: "ignored" },
      Object.assign(Object.create(null), baseMemory),
    ];
    for (const input of validCases) {
      assertParity(
        () => parseMusicMemory(input),
        () => decodeMusicMemorySchema(normalizeMemoryLikeOld(input)),
        "Invalid memory payload",
      );
    }

    const invalidCases: Array<unknown> = [
      null,
      [],
      { ...baseMemory, id: "" },
      { ...baseMemory, userId: "" },
      { ...baseMemory, trackId: undefined },
      { ...baseMemory, trackId: null },
      { ...baseMemory, trackId: 123 },
      { ...baseMemory, recognizedTitle: "" },
      { ...baseMemory, recognizedArtist: "" },
      { ...baseMemory, heardAtMs: 1.5 },
      { ...baseMemory, heardAtMs: 1e20 },
      { ...baseMemory, placeLabel: undefined },
      { ...baseMemory, placeLabel: 42 },
      { ...baseMemory, note: undefined },
      { ...baseMemory, note: 42 },
      { ...baseMemory, source: "shazam" },
    ];
    for (const input of invalidCases) {
      assertParity(
        () => parseMusicMemory(input),
        () => decodeMusicMemorySchema(normalizeMemoryLikeOld(input)),
        "Invalid memory payload",
      );
    }
  });

  it("matches ListeningHistoryEntry, ListeningHistoryResponse, and FavoritesResponse schemas", () => {
    const validEntry = {
      trackId: "trk_1",
      lastPlayedAtMs: 1_760_000_000_000,
      lastPositionMs: 0,
      playCount: 1,
    };
    assertParity(
      () => parseListeningHistoryEntry(validEntry),
      () => decodeHistoryEntrySchema(validEntry),
    );
    for (const bad of [
      null,
      { ...validEntry, trackId: "" },
      { ...validEntry, lastPlayedAtMs: 1.5 },
      { ...validEntry, lastPositionMs: -1 },
      { ...validEntry, playCount: 0 },
      { ...validEntry, playCount: 1.5 },
    ]) {
      assertParity(
        () => parseListeningHistoryEntry(bad),
        () => decodeHistoryEntrySchema(bad),
        "Invalid history entry",
      );
    }

    const validHistory = { entries: [validEntry] };
    assertParity(
      () => parseListeningHistoryResponse(validHistory),
      () => decodeHistoryResponseSchema(validHistory),
    );
    for (const bad of [
      null,
      {},
      { entries: "bad" },
      { entries: [{ ...validEntry, playCount: 0 }] },
    ]) {
      assertParity(
        () => parseListeningHistoryResponse(bad),
        () => decodeHistoryResponseSchema(bad),
        "Invalid listening history response",
      );
    }

    const validFavs = {
      trackIds: ["trk_1", "trk_2"],
      favoritedAtMs: { trk_1: 1234.6, trk_2: -5, "": 10, trk_3: Number.NaN },
    };
    const oldFavs = (raw: unknown) => {
      const normalized =
        typeof raw === "object" && raw !== null && !Array.isArray(raw)
          ? {
              trackIds: (raw as Record<string, unknown>).trackIds,
              favoritedAtMs: sanitizeFavoriteTimestamps(
                (raw as Record<string, unknown>).favoritedAtMs,
              ),
            }
          : raw;
      const decoded = decodeFavoritesSchema(normalized);
      return {
        trackIds: decoded.trackIds,
        favoritedAtMs: sanitizeFavoriteTimestamps(decoded.favoritedAtMs),
      };
    };
    for (const input of [
      validFavs,
      { trackIds: ["trk_1"] },
      null,
      { trackIds: [""] },
      { trackIds: [123] },
      { trackIds: "bad" },
      { trackIds: ["trk_1"], favoritedAtMs: { trk_1: 1e20 } },
    ]) {
      assertParity(
        () => parseFavoritesWithTimestamps(input),
        () => oldFavs(input),
        "Invalid favorites response",
      );
    }
  });
});

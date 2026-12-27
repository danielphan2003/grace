import { describe, expect, it } from "vite-plus/test";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  FavoriteMutationResponse as FavoriteMutationResponseSchema,
  FavoritesResponse as FavoritesResponseSchema,
  HistoryMlPriorsResponse as HistoryMlPriorsResponseSchema,
  ListeningHistoryEntry as ListeningHistoryEntrySchema,
  ListeningHistoryResponse as ListeningHistoryResponseSchema,
  LyricsDocument as LyricsDocumentSchema,
  MusicMemory as MusicMemorySchema,
  PlaybackQueueState as PlaybackQueueStateSchema,
  SyncDeltaResponse as SyncDeltaResponseSchema,
  SyncEventsResponse as SyncEventsResponseSchema,
  Track as TrackSchema,
} from "@grace/contracts";

import {
  parseFavoriteMutationResponse,
  parseFavoritesWithTimestamps,
  parseHistoryMlPriorsResponse,
  parseListeningHistoryEntry,
  parseListeningHistoryResponse,
  parseLyricsDocument,
  parseMusicMemory,
  parsePlaybackQueueState,
  parseSyncDeltaResponse,
  parseSyncEventsResponse,
  parseTrack,
  sanitizeFavoriteTimestamps,
} from "./parsers.ts";

const decodeTrackSchema = Schema.decodeUnknownSync(TrackSchema);
const decodeSyncDeltaSchema = Schema.decodeUnknownSync(SyncDeltaResponseSchema);
const decodeMusicMemorySchema = Schema.decodeUnknownSync(MusicMemorySchema);
const decodeHistoryEntrySchema = Schema.decodeUnknownSync(ListeningHistoryEntrySchema);
const decodeHistoryResponseSchema = Schema.decodeUnknownSync(ListeningHistoryResponseSchema);
const decodeFavoritesSchema = Schema.decodeUnknownSync(FavoritesResponseSchema);
const decodeFavoriteMutationSchema = Schema.decodeUnknownSync(FavoriteMutationResponseSchema);
const decodePlaybackQueueStateSchema = Schema.decodeUnknownSync(PlaybackQueueStateSchema);
const decodeLyricsDocumentSchema = Schema.decodeUnknownSync(LyricsDocumentSchema);
const decodeSyncEventsResponseSchema = Schema.decodeUnknownSync(SyncEventsResponseSchema);
const decodeHistoryMlPriorsResponseSchema = Schema.decodeUnknownSync(HistoryMlPriorsResponseSchema);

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
  if (!Predicate.isObject(raw)) return raw;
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
      const normalized = Predicate.isObject(raw)
        ? {
            trackIds: raw.trackIds,
            favoritedAtMs: sanitizeFavoriteTimestamps(raw.favoritedAtMs),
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

  it("parses compact and legacy favorite mutation responses", () => {
    const deltaRaw = { trackId: "trk_1", favorite: true, updatedAtMs: 1_760_000_000_000 };
    expect(parseFavoriteMutationResponse(deltaRaw)).toEqual({
      kind: "delta",
      trackId: "trk_1",
      favorite: true,
      updatedAtMs: 1_760_000_000_000,
    });
    expect(parseFavoriteMutationResponse(deltaRaw)).toEqual(
      decodeFavoriteMutationSchema(deltaRaw) && {
        kind: "delta",
        ...decodeFavoriteMutationSchema(deltaRaw),
      },
    );

    const fullRaw = {
      trackIds: ["trk_1", "trk_2"],
      favoritedAtMs: { trk_1: 1_760_000_000_000 },
    };
    expect(parseFavoriteMutationResponse(fullRaw)).toEqual({
      kind: "snapshot",
      trackIds: ["trk_1", "trk_2"],
      favoritedAtMs: { trk_1: 1_760_000_000_000 },
    });

    for (const invalid of [
      null,
      {},
      { trackId: "", favorite: true, updatedAtMs: 1 },
      { trackId: "trk_1", favorite: "yes", updatedAtMs: 1 },
      { trackId: "trk_1", favorite: true, updatedAtMs: 1.5 },
      { trackIds: [""] },
    ]) {
      expect(() => parseFavoriteMutationResponse(invalid)).toThrow();
      expect(() => decodeFavoriteMutationSchema(invalid)).toThrow();
    }
  });

  it("matches PlaybackQueueState schema for valid, stripped-extra, and invalid payloads", () => {
    const baseQueue = {
      userId: "usr_1",
      trackIds: ["trk_1", "trk_2"],
      currentIndex: 0,
      positionMs: 12_345,
      isPlaying: true,
      revision: 7,
      updatedAtMs: 1_760_000_000_000,
    };
    const validCases: Array<unknown> = [
      baseQueue,
      { ...baseQueue, membershipRevision: 0 },
      { ...baseQueue, membershipRevision: 4, extraKey: "stripped" },
      { ...baseQueue, trackIds: [], currentIndex: -1, positionMs: 0, revision: 0 },
      Object.assign(Object.create(null), baseQueue),
    ];
    for (const input of validCases) {
      assertParity(
        () => parsePlaybackQueueState(input),
        () => decodePlaybackQueueStateSchema(input),
        "Invalid queue state",
      );
    }

    const mutableQueue = { ...baseQueue, trackIds: ["trk_1"] };
    const parsedQueue = parsePlaybackQueueState(mutableQueue);
    mutableQueue.trackIds.push("trk_2");
    expect(parsedQueue.trackIds).toEqual(["trk_1"]);

    const invalidCases: Array<unknown> = [
      null,
      undefined,
      [],
      {},
      { ...baseQueue, userId: "" },
      { ...baseQueue, trackIds: [""] },
      { ...baseQueue, trackIds: "bad" },
      { ...baseQueue, currentIndex: -2 },
      { ...baseQueue, currentIndex: 1.5 },
      { ...baseQueue, positionMs: -1 },
      { ...baseQueue, isPlaying: "yes" },
      { ...baseQueue, revision: -1 },
      { ...baseQueue, membershipRevision: -1 },
      { ...baseQueue, membershipRevision: undefined },
      { ...baseQueue, updatedAtMs: 1.5 },
      { ...baseQueue, updatedAtMs: 1e20 },
    ];
    for (const input of invalidCases) {
      assertParity(
        () => parsePlaybackQueueState(input),
        () => decodePlaybackQueueStateSchema(input),
        "Invalid queue state",
      );
    }
  });

  it("matches LyricsDocument normalization and schema for valid and invalid payloads", () => {
    const normalizeLyricsLikeOld = (raw: unknown): unknown => {
      if (!Predicate.isObject(raw)) return raw;
      const obj = raw;
      const lines = Array.isArray(obj.lines) ? obj.lines : [];
      const normalizedLines = lines.map((line, index) => {
        if (!Predicate.isObject(line)) return line;
        const lineObj = line;
        const next = lines[index + 1];
        const nextStartMs =
          Predicate.isObject(next) &&
          typeof next.startMs === "number" &&
          Number.isInteger(next.startMs)
            ? next.startMs
            : undefined;
        const startMs =
          typeof lineObj.startMs === "number" && Number.isInteger(lineObj.startMs)
            ? lineObj.startMs
            : 0;
        const out: Record<string, unknown> = Object.assign({}, lineObj);
        out.startMs = startMs;
        out.endMs =
          typeof lineObj.endMs === "number" && Number.isInteger(lineObj.endMs)
            ? lineObj.endMs
            : (nextStartMs ?? startMs);
        out.voice =
          typeof lineObj.voice === "string" && lineObj.voice.length > 0 ? lineObj.voice : "lead";
        out.words = Array.isArray(lineObj.words) ? lineObj.words : [];
        return out;
      });
      const format = obj.format === "synced" ? "lrc" : obj.format;
      const normalized: Record<string, unknown> = { ...obj, format, lines: normalizedLines };
      if (typeof obj.language !== "string" || obj.language.length === 0) delete normalized.language;
      if (obj.timingSource === null || obj.timingSource === undefined) {
        delete normalized.timingSource;
      }
      return normalized;
    };

    const fullDoc = {
      trackId: "trk_1",
      format: "ttml",
      language: "ja",
      timingSource: "aligned",
      extraDocKey: "stripped",
      lines: [
        {
          startMs: 1000,
          endMs: 3000,
          text: "星を聴く",
          romanization: "hoshi o kiku",
          translation: "listen to the stars",
          translations: { en: "listen to the stars", es: "escucha las estrellas" },
          voice: "duet",
          extraLineKey: "stripped",
          words: [
            {
              startMs: 1000,
              endMs: 2000,
              text: "星を",
              spaceBefore: false,
              parts: [{ startMs: 1000, endMs: 1500, text: "星", extraPartKey: "stripped" }],
              romanization: "hoshi o",
              extraWordKey: "stripped",
            },
          ],
        },
        {
          startMs: 4000,
          text: "next line defaults",
        },
        {
          startMs: "bad",
          text: "missing startMs falls back to 0",
        },
      ],
    };
    const validCases: Array<unknown> = [
      fullDoc,
      {
        trackId: "trk_2",
        format: "synced",
        language: "",
        timingSource: null,
        lines: [
          { startMs: 500, text: "hello", voice: "", words: null },
          { startMs: 1500, endMs: 2500, text: "world", voice: "background", words: [] },
        ],
      },
      { trackId: "trk_3", format: "plain", lines: "not-an-array" },
      { trackId: "trk_4", format: "elrc" },
    ];
    for (const input of validCases) {
      assertParity(
        () => parseLyricsDocument(input),
        () => decodeLyricsDocumentSchema(normalizeLyricsLikeOld(input)),
        "Invalid lyrics document",
      );
    }

    const invalidCases: Array<unknown> = [
      null,
      [],
      { trackId: "", format: "lrc", lines: [] },
      { trackId: "trk_1", format: "srt", lines: [] },
      { trackId: "trk_1", format: "lrc", timingSource: "manual", lines: [] },
      {
        trackId: "trk_1",
        format: "lrc",
        lines: [{ startMs: 0, endMs: 100, text: 123, voice: "lead", words: [] }],
      },
      {
        trackId: "trk_1",
        format: "lrc",
        lines: [{ startMs: 0, endMs: 100, text: "x", voice: "choir", words: [] }],
      },
      {
        trackId: "trk_1",
        format: "lrc",
        lines: [{ startMs: 0, endMs: 100, text: "x", romanization: undefined, words: [] }],
      },
      {
        trackId: "trk_1",
        format: "lrc",
        lines: [{ startMs: 0, endMs: 100, text: "x", translations: { en: 42 }, words: [] }],
      },
      {
        trackId: "trk_1",
        format: "lrc",
        lines: [
          { startMs: 0, endMs: 100, text: "x", words: [{ startMs: 1.5, endMs: 2, text: "a" }] },
        ],
      },
      {
        trackId: "trk_1",
        format: "lrc",
        lines: [
          {
            startMs: 0,
            endMs: 100,
            text: "x",
            words: [
              { startMs: 0, endMs: 2, text: "a", parts: [{ startMs: 0, endMs: 1.2, text: "b" }] },
            ],
          },
        ],
      },
      {
        trackId: "trk_1",
        format: "lrc",
        lines: [{ startMs: 1e20, endMs: 1e20, text: "x", words: [] }],
      },
      { trackId: "trk_1", format: "lrc", lines: ["not-a-line"] },
    ];
    for (const input of invalidCases) {
      assertParity(
        () => parseLyricsDocument(input),
        () => decodeLyricsDocumentSchema(normalizeLyricsLikeOld(input)),
        "Invalid lyrics document",
      );
    }
  });

  it("matches SyncEventsResponse schema across all event tags, extra-key stripping, and invalid cases", () => {
    const validResponse = {
      fromCursor: 0,
      cursor: 10,
      serverMaxCursor: 10,
      hasMore: false,
      extraTop: "stripped",
      events: [
        { _tag: "TrackUpserted", cursor: 1, track: { ...baseTrack, extra: 1 }, extraEv: 1 },
        { _tag: "TrackRemoved", cursor: 2, trackId: "trk_001" },
        {
          _tag: "MemoryRecorded",
          cursor: 3,
          memory: { ...baseMemory, trackId: "trk_001", placeLabel: "Osaka", note: "Cafe" },
        },
        { _tag: "MemoryDeleted", cursor: 4, memoryId: "mem_1" },
        {
          _tag: "PlaylistsChanged",
          cursor: 5,
          userId: "usr_1",
          playlists: [
            {
              name: "Late Night",
              trackIds: ["trk_001"],
              description: "Calm",
              createdAtMs: 1_760_000_000_000,
              copyOf: "orig",
              extraPl: "stripped",
            },
          ],
        },
        { _tag: "FavoritesChanged", cursor: 6, userId: "usr_1", trackIds: ["trk_001"] },
        {
          _tag: "FavoriteToggled",
          cursor: 10,
          userId: "usr_1",
          trackId: "trk_001",
          favorite: true,
          updatedAtMs: 1_760_000_000_002,
        },
        {
          _tag: "QueueChanged",
          cursor: 7,
          queue: {
            userId: "usr_1",
            trackIds: ["trk_001"],
            currentIndex: 0,
            positionMs: 0,
            isPlaying: false,
            revision: 1,
            membershipRevision: 1,
            updatedAtMs: 1_760_000_000_000,
          },
        },
        {
          _tag: "QueueStateChanged",
          cursor: 8,
          state: {
            userId: "usr_1",
            currentIndex: -1,
            positionMs: 0,
            isPlaying: true,
            revision: 2,
            membershipRevision: 1,
            updatedAtMs: 1_760_000_000_001,
          },
        },
        {
          _tag: "HistoryChanged",
          cursor: 9,
          userId: "usr_1",
          entry: {
            trackId: "trk_001",
            lastPlayedAtMs: 1_760_000_000_000,
            lastPositionMs: 1000,
            playCount: 2,
          },
        },
      ],
    };

    const validCases: Array<unknown> = [
      validResponse,
      { fromCursor: 0, cursor: 0, serverMaxCursor: 0, hasMore: true, events: [] },
      {
        ...validResponse,
        events: [
          {
            _tag: "MemoryRecorded",
            cursor: 3,
            memory: { ...baseMemory, note: "" },
          },
        ],
      },
    ];
    for (const input of validCases) {
      assertParity(
        () => parseSyncEventsResponse(input),
        () => decodeSyncEventsResponseSchema(input),
        "Invalid sync events response",
      );
    }

    const invalidCases: Array<unknown> = [
      null,
      {},
      { ...validResponse, fromCursor: -1 },
      { ...validResponse, cursor: 1.5 },
      { ...validResponse, serverMaxCursor: -1 },
      { ...validResponse, hasMore: "no" },
      { ...validResponse, events: "bad" },
      { ...validResponse, events: [{ _tag: "UnknownTag", cursor: 1 }] },
      {
        ...validResponse,
        events: [{ _tag: "MemoryRecorded", cursor: 1, memory: { ...baseMemory, trackId: "" } }],
      },
      {
        ...validResponse,
        events: [{ _tag: "MemoryRecorded", cursor: 1, memory: { ...baseMemory, placeLabel: "" } }],
      },
      {
        ...validResponse,
        events: [
          {
            _tag: "PlaylistsChanged",
            cursor: 1,
            userId: "usr_1",
            playlists: [{ name: "", trackIds: [] }],
          },
        ],
      },
      {
        ...validResponse,
        events: [{ _tag: "FavoritesChanged", cursor: 1, userId: "usr_1", trackIds: [""] }],
      },
      {
        ...validResponse,
        events: [
          {
            _tag: "FavoriteToggled",
            cursor: 1,
            userId: "usr_1",
            trackId: "",
            favorite: true,
            updatedAtMs: 1,
          },
        ],
      },
      {
        ...validResponse,
        events: [
          {
            _tag: "FavoriteToggled",
            cursor: 1,
            userId: "usr_1",
            trackId: "trk_001",
            favorite: "yes",
            updatedAtMs: 1,
          },
        ],
      },
      {
        ...validResponse,
        events: [
          {
            _tag: "FavoriteToggled",
            cursor: 1,
            userId: "usr_1",
            trackId: "trk_001",
            favorite: true,
            updatedAtMs: 1.5,
          },
        ],
      },
      {
        ...validResponse,
        events: [
          {
            _tag: "QueueStateChanged",
            cursor: 1,
            state: {
              userId: "usr_1",
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
              revision: 1,
              updatedAtMs: 1,
            },
          },
        ],
      },
      {
        ...validResponse,
        events: [
          {
            _tag: "HistoryChanged",
            cursor: 1,
            userId: "usr_1",
            entry: { trackId: "trk_1", lastPlayedAtMs: 1, lastPositionMs: 0, playCount: 0 },
          },
        ],
      },
    ];
    for (const input of invalidCases) {
      assertParity(
        () => parseSyncEventsResponse(input),
        () => decodeSyncEventsResponseSchema(input),
        "Invalid sync events response",
      );
    }
  });

  it("matches HistoryMlPriorsResponse schema for fast validation and schema fallback", () => {
    const basePriors = {
      totalPlays: 3,
      earliestPlayAtMs: 100,
      latestPlayAtMs: 300,
      daypartPlays: [1, 0, 0, 0, 0, 0, 0, 2],
      dayOfWeekPlays: [1, 1, 1, 0, 0, 0, 0],
      quarterPlays: [2, 0, 1, 0],
      tracks: [
        {
          trackId: "trk_1",
          plays: 2,
          firstPlayedAtMs: 100,
          lastPlayedAtMs: 300,
          daypartPlays: [1, 0, 0, 0, 0, 0, 0, 1],
          recentExposure: 0.5,
          recentMomentum: 0.25,
          preSilencePlays: 0.125,
        },
        {
          trackId: "trk_2",
          plays: 1,
          firstPlayedAtMs: 200,
          lastPlayedAtMs: 200,
          daypartPlays: [0, 0, 0, 0, 0, 0, 0, 1],
        },
      ],
      artists: [
        { artist: "Artist One", plays: 2, lastPlayedAtMs: 300, preSilencePlays: 0.125 },
        { artist: "", plays: 1, lastPlayedAtMs: 200 },
      ],
    };
    const validCases: Array<unknown> = [
      basePriors,
      { ...basePriors, earliestPlayAtMs: null, latestPlayAtMs: null },
      {
        ...basePriors,
        silenceOnsetByHour: Array.from({ length: 24 }, (_, index) => index * 0.25),
        silenceGapWeight: 1.5,
        totalPreSilencePlays: 0,
      },
      { ...basePriors, extraField: "stripped" },
      {
        ...basePriors,
        tracks: [{ ...basePriors.tracks[0], recentExposure: undefined }],
      },
      {
        ...basePriors,
        tracks: [
          { ...basePriors.tracks[0], recentMomentum: undefined, preSilencePlays: undefined },
        ],
      },
      { ...basePriors, silenceOnsetByHour: undefined },
      Object.assign(Object.create(null), basePriors),
    ];
    for (const input of validCases) {
      assertParity(
        () => parseHistoryMlPriorsResponse(input),
        () => decodeHistoryMlPriorsResponseSchema(input),
        "Invalid history ML priors payload",
      );
      const fast = parseHistoryMlPriorsResponse(input);
      const schema = decodeHistoryMlPriorsResponseSchema(input);
      expect(fast.tracks.map((track) => Object.keys(track))).toEqual(
        schema.tracks.map((track) => Object.keys(track)),
      );
      expect(fast.artists.map((artist) => Object.keys(artist))).toEqual(
        schema.artists.map((artist) => Object.keys(artist)),
      );
    }

    const invalidCases: Array<unknown> = [
      null,
      [],
      "priors",
      { ...basePriors, totalPlays: -1 },
      { ...basePriors, totalPlays: 1.5 },
      { ...basePriors, earliestPlayAtMs: "100" },
      { ...basePriors, latestPlayAtMs: 1e20 },
      { ...basePriors, daypartPlays: "bad" },
      { ...basePriors, dayOfWeekPlays: [1, -1, 0, 0, 0, 0, 0] },
      { ...basePriors, quarterPlays: [1, 0, 1.5, 0] },
      { ...basePriors, tracks: "bad" },
      { ...basePriors, artists: "bad" },
      { ...basePriors, tracks: [{ ...basePriors.tracks[0], trackId: "" }] },
      { ...basePriors, tracks: [{ ...basePriors.tracks[0], plays: 0 }] },
      { ...basePriors, tracks: [{ ...basePriors.tracks[0], plays: 1.5 }] },
      { ...basePriors, tracks: [{ ...basePriors.tracks[0], firstPlayedAtMs: -1 }] },
      { ...basePriors, tracks: [{ ...basePriors.tracks[0], daypartPlays: [-1] }] },
      { ...basePriors, tracks: [{ ...basePriors.tracks[0], recentExposure: -0.1 }] },
      { ...basePriors, tracks: [{ ...basePriors.tracks[0], recentExposure: null }] },
      {
        ...basePriors,
        tracks: [{ ...basePriors.tracks[0], recentMomentum: Number.POSITIVE_INFINITY }],
      },
      { ...basePriors, artists: [{ artist: "A", plays: 0, lastPlayedAtMs: 1 }] },
      { ...basePriors, artists: [{ artist: 42, plays: 1, lastPlayedAtMs: 1 }] },
      { ...basePriors, artists: [{ artist: "A", plays: 1, lastPlayedAtMs: -1 }] },
      {
        ...basePriors,
        artists: [{ artist: "A", plays: 1, lastPlayedAtMs: 1, preSilencePlays: -1 }],
      },
      { ...basePriors, silenceOnsetByHour: [1, -1] },
      { ...basePriors, silenceGapWeight: -1 },
      { ...basePriors, totalPreSilencePlays: Number.NaN },
    ];
    for (const input of invalidCases) {
      assertParity(
        () => parseHistoryMlPriorsResponse(input),
        () => decodeHistoryMlPriorsResponseSchema(input),
        "Invalid history ML priors payload",
      );
    }
  });
});

import {
  AudioCodec,
  LyricsFormat,
  PlayEventEntry,
  PlayEventSource,
  Track,
  TrackId,
} from "@grace/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { testServicesLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as LibraryStore from "./LibraryStore.ts";

const compareBinary = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const validTrackRow = {
  id: "trk_1",
  title: "Track One",
  artist: "Artist A",
  artists_json: JSON.stringify(["Artist A"]),
  album: "Album X",
  track_number: 1,
  disc_number: 1,
  duration_ms: 180_000,
  size_bytes: 12_345_678,
  sample_rate_hz: 48_000,
  bit_depth: 24,
  bitrate_kbps: 1024,
  codec: "flac" as const,
  replay_gain_track_db: -3.2,
  replay_gain_album_db: -2.9,
  replay_gain_track_peak: 0.91,
  replay_gain_album_peak: 0.95,
  has_lyrics: 1,
  lyrics_format: "lrc" as const,
  cover_hash: "cov_abc",
  updated_at_ms: 1_700_000_000_000,
  audio_updated_at_ms: 1_700_000_000_000,
};

const validTrackRowWithNulls = {
  ...validTrackRow,
  id: "trk_2",
  artists_json: null,
  track_number: null,
  disc_number: null,
  sample_rate_hz: null,
  bit_depth: null,
  bitrate_kbps: null,
  codec: "opus" as const,
  replay_gain_track_db: null,
  replay_gain_album_db: null,
  replay_gain_track_peak: null,
  replay_gain_album_peak: null,
  has_lyrics: 0,
  lyrics_format: null,
  cover_hash: null,
  audio_updated_at_ms: null,
};

const validTrackFileRow = {
  ...validTrackRow,
  file_path: "/music/artist-a/album-x/01.flac",
  mtime_ms: 1_700_000_000_000,
};

const validTrackIndexRow = {
  id: "trk_1",
  file_path: "/music/artist-a/album-x/01.flac",
  mtime_ms: 1_700_000_000_000,
  size_bytes: 12_345_678,
  source_fingerprint: "fp_1",
  audio_updated_at_ms: 1_700_000_000_000,
};

const validSyncEventRow = {
  cursor: 42,
  event_tag: "TrackUpserted",
  entity_id: "trk_1",
};

const validFullSyncEventRow = {
  cursor: 43,
  event_tag: "HistoryChanged",
  entity_id: "trk_1",
  user_id: "usr_1",
  payload_json: JSON.stringify({
    trackId: "trk_1",
    lastPlayedAtMs: 1_700_000_000_000,
    lastPositionMs: 0,
    playCount: 1,
  }),
};

const validFullSyncEventRowWithNulls = {
  cursor: 44,
  event_tag: "TrackUpserted",
  entity_id: "trk_2",
  user_id: null,
  payload_json: null,
};

const validMemoryRow = {
  id: "mem_1",
  user_id: "usr_1",
  track_id: "trk_1",
  recognized_title: "Track One",
  recognized_artist: "Artist A",
  heard_at_ms: 1_700_000_000_000,
  place_label: "Home",
  note: "note",
  source: "listen" as const,
};

const validMemoryRowWithNulls = {
  ...validMemoryRow,
  id: "mem_2",
  track_id: null,
  place_label: null,
  note: null,
  source: "playback" as const,
};

const validPlayStatsScanRow = {
  track_id: "trk_1",
  title: "Track One",
  artist: "Artist A",
  album: "Album X",
  duration_ms: 180_000,
};

const validTrackStatsMetaRow = {
  id: "trk_1",
  title: "Track One",
  artist: "Artist A",
  album: "Album X",
  cover_hash: "cov_abc",
};

const validArtistCoverRow = {
  artist: "Artist A",
  cover_hash: "cov_abc",
};

const validAlbumCoverRow = {
  artist: "Artist A",
  album: "Album X",
  cover_hash: null,
};

const validPlayEventRow = {
  id: 7,
  track_id: "trk_1",
  title: "Track One",
  artist: "Artist A",
  album: "Album X",
  cover_hash: "cov_abc",
  played_at_ms: 1_700_000_000_000,
  duration_ms: 180_000,
  source: "grace" as const,
};

const TrackRowSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  artist: Schema.String,
  artists_json: Schema.NullOr(Schema.String),
  album: Schema.String,
  track_number: Schema.NullOr(Schema.Int),
  disc_number: Schema.NullOr(Schema.Int),
  duration_ms: Schema.Int,
  size_bytes: Schema.Int,
  sample_rate_hz: Schema.NullOr(Schema.Int),
  bit_depth: Schema.NullOr(Schema.Int),
  bitrate_kbps: Schema.NullOr(Schema.Int),
  codec: AudioCodec,
  replay_gain_track_db: Schema.NullOr(Schema.Finite),
  replay_gain_album_db: Schema.NullOr(Schema.Finite),
  replay_gain_track_peak: Schema.NullOr(Schema.Finite),
  replay_gain_album_peak: Schema.NullOr(Schema.Finite),
  has_lyrics: Schema.Int,
  lyrics_format: Schema.NullOr(LyricsFormat),
  cover_hash: Schema.NullOr(Schema.String),
  updated_at_ms: Schema.Int,
  audio_updated_at_ms: Schema.NullOr(Schema.Int),
});

const TrackFileRowSchema = TrackRowSchema.pipe(
  Schema.fieldsAssign({
    file_path: Schema.String,
    mtime_ms: Schema.Int,
  }),
);

const PlayEventRowSchema = Schema.Struct({
  id: Schema.Int,
  track_id: Schema.NullOr(Schema.String),
  title: Schema.String,
  artist: Schema.String,
  album: Schema.String,
  cover_hash: Schema.NullOr(Schema.String),
  played_at_ms: Schema.Int,
  duration_ms: Schema.Int,
  source: PlayEventSource,
});

const schemaTrackRows = Schema.decodeUnknownEffect(Schema.Array(TrackRowSchema));
const schemaTrackFileRows = Schema.decodeUnknownEffect(Schema.Array(TrackFileRowSchema));
const schemaPlayEventRows = Schema.decodeUnknownEffect(Schema.Array(PlayEventRowSchema));

describe("@grace/server/library/topK", () => {
  it("handles k <= 0, empty input, length < k, and exact k", () => {
    const cmp = (a: number, b: number) => b - a;
    expect(LibraryStore.topK([3, 1, 2], 0, cmp)).toEqual([]);
    expect(LibraryStore.topK([3, 1, 2], -2, cmp)).toEqual([]);
    expect(LibraryStore.topK([], 10, cmp)).toEqual([]);
    expect(LibraryStore.topK([2, 5, 1], 10, cmp)).toEqual([5, 2, 1]);
    expect(LibraryStore.topK([2, 5, 1], 3, cmp)).toEqual([5, 2, 1]);
  });

  it("preserves stable insertion order on ties and matches full sort slice", () => {
    interface Item {
      readonly score: number;
      readonly tie: number;
      readonly label: string;
    }
    const items: Array<Item> = [];
    for (let i = 0; i < 200; i += 1) {
      items.push({
        score: (i * 7) % 12,
        tie: (i * 3) % 5,
        label: `item-${i}`,
      });
    }
    const cmp = (a: Item, b: Item) => b.score - a.score || b.tie - a.tie;
    const expected = [...items].sort(cmp).slice(0, 10);
    const actual = LibraryStore.topK(items, 10, cmp);
    expect(actual).toEqual(expected);

    const map = new Map<string, Item>(items.map((item) => [item.label, item]));
    expect(LibraryStore.topK(map.values(), 10, cmp)).toEqual(expected);
  });
});

describe("@grace/server/library/bulkRowDecoders", () => {
  it.effect("matches Effect Schema decoders on valid rows", () =>
    Effect.gen(function* () {
      const trackRowsInput = [validTrackRow, validTrackRowWithNulls];
      expect(yield* LibraryStore.decodeTrackRows(trackRowsInput)).toEqual(
        yield* schemaTrackRows(trackRowsInput),
      );

      const trackFileRowsInput = [validTrackFileRow];
      expect(yield* LibraryStore.decodeTrackFileRows(trackFileRowsInput)).toEqual(
        yield* schemaTrackFileRows(trackFileRowsInput),
      );

      const trackIndexInput = [
        validTrackIndexRow,
        { ...validTrackIndexRow, id: "trk_2", source_fingerprint: null, audio_updated_at_ms: null },
      ];
      expect(yield* LibraryStore.decodeTrackIndexRows(trackIndexInput)).toEqual(trackIndexInput);

      expect(yield* LibraryStore.decodeSyncEventRows([validSyncEventRow])).toEqual([
        validSyncEventRow,
      ]);
      const fullSyncEventRowsInput = [validFullSyncEventRow, validFullSyncEventRowWithNulls];
      expect(yield* LibraryStore.decodeFullSyncEventRows(fullSyncEventRowsInput)).toEqual(
        fullSyncEventRowsInput,
      );
      const memoryRowsInput = [validMemoryRow, validMemoryRowWithNulls];
      expect(yield* LibraryStore.decodeMemoryRows(memoryRowsInput)).toEqual(memoryRowsInput);
      expect(yield* LibraryStore.decodePlayStatsScanRows([validPlayStatsScanRow])).toEqual([
        validPlayStatsScanRow,
      ]);
      expect(yield* LibraryStore.decodeTrackStatsMetaRows([validTrackStatsMetaRow])).toEqual([
        validTrackStatsMetaRow,
      ]);
      expect(yield* LibraryStore.decodeArtistCoverRows([validArtistCoverRow])).toEqual([
        validArtistCoverRow,
      ]);
      expect(yield* LibraryStore.decodeAlbumCoverRows([validAlbumCoverRow])).toEqual([
        validAlbumCoverRow,
      ]);

      const playEventsInput = [
        validPlayEventRow,
        {
          ...validPlayEventRow,
          id: 8,
          track_id: null,
          cover_hash: null,
          source: "ytmusic_takeout",
        },
      ];
      const decodedPlayEvents = yield* LibraryStore.decodePlayEventRows(playEventsInput);
      expect(decodedPlayEvents).toEqual(yield* schemaPlayEventRows(playEventsInput));

      for (const row of decodedPlayEvents) {
        const expected = PlayEventEntry.make({
          id: row.id,
          ...(row.track_id !== null ? { trackId: TrackId.make(row.track_id) } : {}),
          title: row.title,
          artist: row.artist,
          album: row.album,
          ...(row.cover_hash !== null ? { coverHash: row.cover_hash } : {}),
          playedAtMs: row.played_at_ms,
          durationMs: row.duration_ms,
          source: row.source,
        });
        expect(LibraryStore.rowToPlayEventEntry(row)).toEqual(expected);
      }
    }),
  );

  it.effect("rejects malformed rows, non-integers, non-finite numbers, and bad enum literals", () =>
    Effect.gen(function* () {
      const expectFail = (effect: Effect.Effect<unknown, LibraryStore.LibraryStoreError>) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(effect);
          expect(Exit.isFailure(exit)).toBe(true);
        });

      const badTrackRows: Array<unknown> = [
        null,
        {},
        [null],
        [[]],
        [{ ...validTrackRow, duration_ms: 1.5 }],
        [{ ...validTrackRow, duration_ms: Number.NaN }],
        [{ ...validTrackRow, duration_ms: Number.POSITIVE_INFINITY }],
        [{ ...validTrackRow, duration_ms: Number.MAX_SAFE_INTEGER + 1 }],
        [{ ...validTrackRow, duration_ms: "180000" }],
        [{ ...validTrackRow, codec: "ogg" }],
        [{ ...validTrackRow, lyrics_format: "srt" }],
        [{ ...validTrackRow, replay_gain_track_db: Number.NaN }],
        [{ ...validTrackRow, replay_gain_album_peak: Number.NEGATIVE_INFINITY }],
        [{ ...validTrackRow, cover_hash: 123 }],
        [{ ...validTrackRow, updated_at_ms: undefined }],
      ];
      for (const bad of badTrackRows) {
        yield* expectFail(LibraryStore.decodeTrackRows(bad));
      }

      yield* expectFail(
        LibraryStore.decodeTrackFileRows([{ ...validTrackFileRow, mtime_ms: 1.2 }]),
      );
      yield* expectFail(
        LibraryStore.decodeTrackFileRows([{ ...validTrackFileRow, file_path: 42 }]),
      );

      yield* expectFail(LibraryStore.decodeTrackIndexRows([{ ...validTrackIndexRow, id: "" }]));
      yield* expectFail(
        LibraryStore.decodeTrackIndexRows([{ ...validTrackIndexRow, size_bytes: 1.5 }]),
      );

      yield* expectFail(LibraryStore.decodeSyncEventRows([{ ...validSyncEventRow, cursor: 1.5 }]));
      yield* expectFail(
        LibraryStore.decodeSyncEventRows([{ ...validSyncEventRow, event_tag: null }]),
      );

      const badFullSyncEventRows: Array<unknown> = [
        null,
        {},
        [{ ...validFullSyncEventRow, cursor: 1.5 }],
        [{ ...validFullSyncEventRow, event_tag: null }],
        [{ ...validFullSyncEventRow, entity_id: 5 }],
        [{ ...validFullSyncEventRow, user_id: 5 }],
        [{ ...validFullSyncEventRow, payload_json: 5 }],
      ];
      for (const bad of badFullSyncEventRows) {
        yield* expectFail(LibraryStore.decodeFullSyncEventRows(bad));
      }

      const badMemoryRows: Array<unknown> = [
        null,
        {},
        [{ ...validMemoryRow, id: "" }],
        [{ ...validMemoryRow, user_id: "" }],
        [{ ...validMemoryRow, track_id: "" }],
        [{ ...validMemoryRow, recognized_title: "" }],
        [{ ...validMemoryRow, recognized_artist: "" }],
        [{ ...validMemoryRow, heard_at_ms: 1.5 }],
        [{ ...validMemoryRow, place_label: "" }],
        [{ ...validMemoryRow, note: 5 }],
        [{ ...validMemoryRow, source: "other" }],
      ];
      for (const bad of badMemoryRows) {
        yield* expectFail(LibraryStore.decodeMemoryRows(bad));
      }

      yield* expectFail(
        LibraryStore.decodePlayStatsScanRows([{ ...validPlayStatsScanRow, duration_ms: 2.5 }]),
      );
      yield* expectFail(
        LibraryStore.decodeTrackStatsMetaRows([{ ...validTrackStatsMetaRow, cover_hash: 7 }]),
      );
      yield* expectFail(
        LibraryStore.decodeArtistCoverRows([{ ...validArtistCoverRow, artist: null }]),
      );
      yield* expectFail(LibraryStore.decodeAlbumCoverRows([{ ...validAlbumCoverRow, album: 99 }]));

      const badPlayEvents: Array<unknown> = [
        [{ ...validPlayEventRow, source: "spotify" }],
        [{ ...validPlayEventRow, duration_ms: -1 }],
        [{ ...validPlayEventRow, duration_ms: 10.5 }],
        [{ ...validPlayEventRow, track_id: "" }],
        [{ ...validPlayEventRow, played_at_ms: "100" }],
      ];
      for (const bad of badPlayEvents) {
        yield* expectFail(LibraryStore.decodePlayEventRows(bad));
      }
    }),
  );

  it.effect(
    "wraps malformed SQLite rows as LibraryStoreError on listTrackIndex and exportPlayEvents",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "decoder-error-user",
          displayName: "Decoder Error User",
          role: "member",
        });

        yield* sql.unsafe(
          `INSERT INTO play_events (
          user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
        ) VALUES (?, NULL, 'Bad', 'Artist', 'Album', 1000, 1700000000000, 0, 'unknown_source')`,
          [user.id],
        );
        const exportExit = yield* Effect.exit(store.exportPlayEvents(user.id, 10));
        expect(Exit.isFailure(exportExit)).toBe(true);
        if (Exit.isFailure(exportExit)) {
          const err = Option.getOrUndefined(Cause.findErrorOption(exportExit.cause));
          expect(err?._tag).toBe("LibraryStoreError");
        }

        yield* sql.unsafe(
          `INSERT INTO tracks (
          id, title, artist, album, duration_ms, size_bytes, codec, has_lyrics, file_path, updated_at_ms
        ) VALUES ('', 'Empty', 'Artist', 'Album', 1000, 100, 'flac', 0, '/tmp/empty.flac', 1700000000000)`,
        );
        const indexExit = yield* Effect.exit(store.listTrackIndex());
        expect(Exit.isFailure(indexExit)).toBe(true);
        if (Exit.isFailure(indexExit)) {
          const err = Option.getOrUndefined(Cause.findErrorOption(indexExit.cause));
          expect(err?._tag).toBe("LibraryStoreError");
        }
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect("getListeningStats top-10 rankings match full sort slice including ties", () =>
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const sql = yield* SqlClient.SqlClient;
      const user = yield* store.upsertUser({
        username: "topk-stats-user",
        displayName: "TopK Stats User",
        role: "member",
      });

      const titles: Array<string> = [];
      for (let i = 0; i < 20; i += 1) {
        const id = `trk_tk_${String(i).padStart(2, "0")}`;
        const title =
          i % 2 === 0
            ? `Zeta ${String(20 - i).padStart(2, "0")}`
            : `Alpha ${String(i).padStart(2, "0")}`;
        titles.push(title);
        const track = Track.make({
          id: TrackId.make(id),
          title,
          artist: `Artist ${String(i % 15).padStart(2, "0")}`,
          album: `Album ${String(i % 14).padStart(2, "0")}`,
          durationMs: 180_000,
          sizeBytes: 1_000_000,
          codec: "flac",
          hasLyrics: false,
          updatedAtMs: 1_700_000_000_000,
        });
        yield* store.upsertTrack({
          track,
          filePath: `/music/${id}.flac`,
          mtimeMs: 1_700_000_000_000,
        });
        const plays = i < 12 ? 3 : 1;
        for (let p = 0; p < plays; p += 1) {
          yield* sql.unsafe(
            `INSERT INTO play_events (
              user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'grace')`,
            [
              user.id,
              id,
              title,
              track.artist,
              track.album,
              180_000,
              1_796_800_000_000 + i * 1000 + p,
            ],
          );
        }
      }

      const stats = yield* store.getListeningStats(user.id, "all", 0);
      const expectedTopTitles = titles.slice(0, 12).sort(compareBinary).slice(0, 10);
      expect(stats.topTracks.map((t) => t.title)).toEqual(expectedTopTitles);
      expect(stats.topArtists.length).toBe(10);
      expect(stats.topAlbums.length).toBe(10);
    }).pipe(Effect.provide(testServicesLayer)),
  );
});

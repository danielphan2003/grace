import {
  AudioCodec,
  LibraryStats,
  MemoryId,
  MusicMemory,
  SyncCursor,
  Track,
  TrackId,
} from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class LibraryStoreError extends Schema.TaggedError<LibraryStoreError>()(
  "LibraryStoreError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export interface UpsertTrackInput {
  readonly track: Track;
  readonly filePath: string;
}

export class LibraryStore extends Context.Service<
  LibraryStore,
  {
    readonly upsertTrack: (input: UpsertTrackInput) => Effect.Effect<SyncCursor, LibraryStoreError>;
    readonly searchTracks: (
      query: string,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<Track>, LibraryStoreError>;
    readonly getTrack: (id: TrackId) => Effect.Effect<Option.Option<Track>, LibraryStoreError>;
    readonly recordMemory: (memory: MusicMemory) => Effect.Effect<SyncCursor, LibraryStoreError>;
    readonly listMemories: (
      userId: string,
    ) => Effect.Effect<ReadonlyArray<MusicMemory>, LibraryStoreError>;
    readonly stats: () => Effect.Effect<LibraryStats, LibraryStoreError>;
  }
>()("@grace/server/library/LibraryStore") {}

const TrackRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  artist: Schema.String,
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
  has_lyrics: Schema.Int,
  cover_hash: Schema.NullOr(Schema.String),
  updated_at_ms: Schema.Int,
});
type TrackRow = typeof TrackRow.Type;
const decodeTrackRows = Schema.decodeUnknownEffect(Schema.Array(TrackRow));

const MemoryRow = Schema.Struct({
  id: Schema.String,
  user_id: Schema.String,
  track_id: Schema.NullOr(Schema.String),
  recognized_title: Schema.String,
  recognized_artist: Schema.String,
  heard_at_ms: Schema.Int,
  place_label: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  source: Schema.Literals(["listen", "playback"]),
});
const decodeMemoryRows = Schema.decodeUnknownEffect(Schema.Array(MemoryRow));

const StatsRow = Schema.Struct({
  track_count: Schema.Int,
  album_count: Schema.Int,
  artist_count: Schema.Int,
  memory_count: Schema.Int,
  sync_cursor: Schema.Int,
});
const decodeStatsRows = Schema.decodeUnknownEffect(Schema.Array(StatsRow));

const CursorRow = Schema.Struct({
  cursor: Schema.Int,
});
const decodeCursorRows = Schema.decodeUnknownEffect(Schema.Array(CursorRow));

const decodeTrack = Schema.decodeUnknownEffect(Track);
const decodeMusicMemory = Schema.decodeUnknownEffect(MusicMemory);

const rowToTrack = Effect.fnUntraced(function* (row: TrackRow) {
  return yield* decodeTrack({
    id: row.id,
    title: row.title,
    artist: row.artist,
    album: row.album,
    ...(row.track_number !== null ? { trackNumber: row.track_number } : {}),
    ...(row.disc_number !== null ? { discNumber: row.disc_number } : {}),
    durationMs: row.duration_ms,
    sizeBytes: row.size_bytes,
    ...(row.sample_rate_hz !== null ? { sampleRateHz: row.sample_rate_hz } : {}),
    ...(row.bit_depth !== null ? { bitDepth: row.bit_depth } : {}),
    ...(row.bitrate_kbps !== null ? { bitrateKbps: row.bitrate_kbps } : {}),
    codec: row.codec,
    ...(row.replay_gain_track_db !== null ? { replayGainTrackDb: row.replay_gain_track_db } : {}),
    ...(row.replay_gain_album_db !== null ? { replayGainAlbumDb: row.replay_gain_album_db } : {}),
    hasLyrics: row.has_lyrics === 1,
    ...(row.cover_hash !== null ? { coverHash: row.cover_hash } : {}),
    updatedAtMs: row.updated_at_ms,
  });
});

const toFtsQuery = (raw: string): string => {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((token) => token.replaceAll('"', "").trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return "";
  return tokens.map((token) => `"${token}"*`).join(" AND ");
};

const storeError =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new LibraryStoreError({ operation, cause })));

export const layer = Layer.effect(
  LibraryStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const upsertTrack = Effect.fn("LibraryStore.upsertTrack")(function* ({
      track,
      filePath,
    }: UpsertTrackInput) {
      const now = yield* Clock.currentTimeMillis;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
              INSERT INTO tracks (
                id, title, artist, album, track_number, disc_number, duration_ms, size_bytes,
                sample_rate_hz, bit_depth, bitrate_kbps, codec, replay_gain_track_db,
                replay_gain_album_db, has_lyrics, cover_hash, file_path, updated_at_ms
              ) VALUES (
                ${track.id}, ${track.title}, ${track.artist}, ${track.album},
                ${track.trackNumber ?? null}, ${track.discNumber ?? null},
                ${track.durationMs}, ${track.sizeBytes},
                ${track.sampleRateHz ?? null}, ${track.bitDepth ?? null},
                ${track.bitrateKbps ?? null}, ${track.codec},
                ${track.replayGainTrackDb ?? null}, ${track.replayGainAlbumDb ?? null},
                ${track.hasLyrics ? 1 : 0}, ${track.coverHash ?? null},
                ${filePath}, ${track.updatedAtMs}
              )
              ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                artist = excluded.artist,
                album = excluded.album,
                track_number = excluded.track_number,
                disc_number = excluded.disc_number,
                duration_ms = excluded.duration_ms,
                size_bytes = excluded.size_bytes,
                sample_rate_hz = excluded.sample_rate_hz,
                bit_depth = excluded.bit_depth,
                bitrate_kbps = excluded.bitrate_kbps,
                codec = excluded.codec,
                replay_gain_track_db = excluded.replay_gain_track_db,
                replay_gain_album_db = excluded.replay_gain_album_db,
                has_lyrics = excluded.has_lyrics,
                cover_hash = excluded.cover_hash,
                file_path = excluded.file_path,
                updated_at_ms = excluded.updated_at_ms
            `;
          yield* sql`DELETE FROM tracks_fts WHERE track_id = ${track.id}`;
          yield* sql`
              INSERT INTO tracks_fts (track_id, title, artist, album)
              VALUES (${track.id}, ${track.title}, ${track.artist}, ${track.album})
            `;
          const cursorRows = yield* sql`
              INSERT INTO sync_events (event_tag, entity_id, created_at_ms)
              VALUES ('TrackUpserted', ${track.id}, ${now})
              RETURNING cursor
            `.pipe(Effect.flatMap(decodeCursorRows));
          return SyncCursor.make(cursorRows[0]?.cursor ?? 0);
        }),
      );
    }, storeError("LibraryStore.upsertTrack"));

    const searchTracks = Effect.fn("LibraryStore.searchTracks")(function* (
      query: string,
      limit = 50,
    ) {
      const clampedLimit = Math.max(1, Math.min(limit, 200));
      const ftsQuery = toFtsQuery(query);
      const rows =
        ftsQuery.length === 0
          ? yield* sql`
                SELECT
                  id, title, artist, album, track_number, disc_number, duration_ms, size_bytes,
                  sample_rate_hz, bit_depth, bitrate_kbps, codec, replay_gain_track_db,
                  replay_gain_album_db, has_lyrics, cover_hash, updated_at_ms
                FROM tracks
                ORDER BY artist ASC, album ASC, disc_number ASC, track_number ASC, title ASC
                LIMIT ${clampedLimit}
              `.pipe(Effect.flatMap(decodeTrackRows))
          : yield* sql`
                SELECT
                  t.id, t.title, t.artist, t.album, t.track_number, t.disc_number, t.duration_ms,
                  t.size_bytes, t.sample_rate_hz, t.bit_depth, t.bitrate_kbps, t.codec,
                  t.replay_gain_track_db, t.replay_gain_album_db, t.has_lyrics, t.cover_hash,
                  t.updated_at_ms
                FROM tracks_fts f
                JOIN tracks t ON t.id = f.track_id
                WHERE tracks_fts MATCH ${ftsQuery}
                ORDER BY bm25(tracks_fts) ASC, t.title ASC
                LIMIT ${clampedLimit}
              `.pipe(Effect.flatMap(decodeTrackRows));

      return yield* Effect.forEach(rows, rowToTrack);
    }, storeError("LibraryStore.searchTracks"));

    const getTrack = Effect.fn("LibraryStore.getTrack")(function* (id: TrackId) {
      const rows = yield* sql`
          SELECT
            id, title, artist, album, track_number, disc_number, duration_ms, size_bytes,
            sample_rate_hz, bit_depth, bitrate_kbps, codec, replay_gain_track_db,
            replay_gain_album_db, has_lyrics, cover_hash, updated_at_ms
          FROM tracks
          WHERE id = ${id}
          LIMIT 1
        `.pipe(Effect.flatMap(decodeTrackRows));
      const row = rows[0];
      if (row === undefined) return Option.none();
      return Option.some(yield* rowToTrack(row));
    }, storeError("LibraryStore.getTrack"));

    const recordMemory = Effect.fn("LibraryStore.recordMemory")(function* (memory: MusicMemory) {
      const now = yield* Clock.currentTimeMillis;
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
              INSERT INTO music_memories (
                id, user_id, track_id, recognized_title, recognized_artist,
                heard_at_ms, place_label, note, source
              ) VALUES (
                ${memory.id}, ${memory.userId}, ${memory.trackId ?? null},
                ${memory.recognizedTitle}, ${memory.recognizedArtist},
                ${memory.heardAtMs}, ${memory.placeLabel ?? null},
                ${memory.note ?? null}, ${memory.source}
              )
              ON CONFLICT(id) DO UPDATE SET
                track_id = excluded.track_id,
                recognized_title = excluded.recognized_title,
                recognized_artist = excluded.recognized_artist,
                heard_at_ms = excluded.heard_at_ms,
                place_label = excluded.place_label,
                note = excluded.note,
                source = excluded.source
            `;
          const cursorRows = yield* sql`
              INSERT INTO sync_events (event_tag, entity_id, created_at_ms)
              VALUES ('MemoryRecorded', ${memory.id}, ${now})
              RETURNING cursor
            `.pipe(Effect.flatMap(decodeCursorRows));
          return SyncCursor.make(cursorRows[0]?.cursor ?? 0);
        }),
      );
    }, storeError("LibraryStore.recordMemory"));

    const listMemories = Effect.fn("LibraryStore.listMemories")(function* (userId: string) {
      const rows = yield* sql`
          SELECT
            id, user_id, track_id, recognized_title, recognized_artist,
            heard_at_ms, place_label, note, source
          FROM music_memories
          WHERE user_id = ${userId}
          ORDER BY heard_at_ms DESC
        `.pipe(Effect.flatMap(decodeMemoryRows));
      return yield* Effect.forEach(rows, (row) =>
        decodeMusicMemory({
          id: MemoryId.make(row.id),
          userId: row.user_id,
          ...(row.track_id !== null ? { trackId: row.track_id } : {}),
          recognizedTitle: row.recognized_title,
          recognizedArtist: row.recognized_artist,
          heardAtMs: row.heard_at_ms,
          ...(row.place_label !== null ? { placeLabel: row.place_label } : {}),
          ...(row.note !== null ? { note: row.note } : {}),
          source: row.source,
        }),
      );
    }, storeError("LibraryStore.listMemories"));

    const stats = Effect.fn("LibraryStore.stats")(function* () {
      const rows = yield* sql`
          SELECT
            (SELECT count(*) FROM tracks) AS track_count,
            (SELECT count(DISTINCT album) FROM tracks) AS album_count,
            (SELECT count(DISTINCT artist) FROM tracks) AS artist_count,
            (SELECT count(*) FROM music_memories) AS memory_count,
            COALESCE((SELECT max(cursor) FROM sync_events), 0) AS sync_cursor
        `.pipe(Effect.flatMap(decodeStatsRows));
      const row = rows[0];
      return LibraryStats.make({
        trackCount: row?.track_count ?? 0,
        albumCount: row?.album_count ?? 0,
        artistCount: row?.artist_count ?? 0,
        memoryCount: row?.memory_count ?? 0,
        syncCursor: SyncCursor.make(row?.sync_cursor ?? 0),
      });
    }, storeError("LibraryStore.stats"));

    return LibraryStore.of({
      upsertTrack,
      searchTracks,
      getTrack,
      recordMemory,
      listMemories,
      stats,
    });
  }),
);

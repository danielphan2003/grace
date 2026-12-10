import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS tracks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      album TEXT NOT NULL,
      track_number INTEGER,
      disc_number INTEGER,
      duration_ms INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      sample_rate_hz INTEGER,
      bit_depth INTEGER,
      bitrate_kbps INTEGER,
      codec TEXT NOT NULL,
      replay_gain_track_db REAL,
      replay_gain_album_db REAL,
      has_lyrics INTEGER NOT NULL DEFAULT 0,
      cover_hash TEXT,
      file_path TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_tracks_artist_album
    ON tracks (artist, album, disc_number, track_number)
  `;

  yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
      track_id UNINDEXED,
      title,
      artist,
      album,
      tokenize = 'unicode61 remove_diacritics 2'
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS sync_events (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,
      event_tag TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS music_memories (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      track_id TEXT,
      recognized_title TEXT NOT NULL,
      recognized_artist TEXT NOT NULL,
      heard_at_ms INTEGER NOT NULL,
      place_label TEXT,
      note TEXT,
      source TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_music_memories_user_heard
    ON music_memories (user_id, heard_at_ms DESC)
  `;
});

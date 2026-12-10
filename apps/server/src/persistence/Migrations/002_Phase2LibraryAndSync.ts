import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE tracks ADD COLUMN mtime_ms INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE tracks ADD COLUMN replay_gain_track_peak REAL`;
  yield* sql`ALTER TABLE tracks ADD COLUMN replay_gain_album_peak REAL`;
  yield* sql`ALTER TABLE tracks ADD COLUMN lyrics_format TEXT`;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tracks_file_path
    ON tracks (file_path)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS lyrics_cache (
      track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
      format TEXT NOT NULL,
      language TEXT,
      document_json TEXT NOT NULL,
      source_mtime_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS covers (
      hash TEXT PRIMARY KEY,
      mime_type TEXT NOT NULL,
      data BLOB NOT NULL,
      size_bytes INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      subsonic_password TEXT,
      created_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS playback_queues (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      track_ids_json TEXT NOT NULL,
      current_index INTEGER NOT NULL,
      position_ms INTEGER NOT NULL,
      is_playing INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_sync_events_entity
    ON sync_events (entity_id, cursor DESC)
  `;
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Append-only per-user listen log. Snapshots title/artist/album/duration at play time
  // so historical stats stay intact even if audio files are later retagged or replaced.
  yield* sql`
    CREATE TABLE IF NOT EXISTS play_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      track_id TEXT,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      album TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      played_at_ms INTEGER NOT NULL,
      position_ms INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'grace',
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_play_events_user_played_at
    ON play_events (user_id, played_at_ms DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_play_events_user_track
    ON play_events (user_id, track_id)
  `;

  // Seed one event per existing listening_history entry for its known last_played_at_ms
  // so existing users immediately see recent plays in Listening Stats without fabricating
  // earlier timestamps.
  yield* sql`
    INSERT INTO play_events (
      user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
    )
    SELECT
      h.user_id,
      h.track_id,
      COALESCE(t.title, ''),
      COALESCE(t.artist, ''),
      COALESCE(t.album, ''),
      COALESCE(t.duration_ms, 0),
      h.last_played_at_ms,
      h.last_position_ms,
      'backfill'
    FROM listening_history h
    LEFT JOIN tracks t ON t.id = h.track_id
    WHERE h.last_played_at_ms > 0
      AND NOT EXISTS (SELECT 1 FROM play_events LIMIT 1)
  `;
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE INDEX IF NOT EXISTS idx_sync_events_user_cursor_order ON sync_events (user_id, cursor)`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_tracks_missing_lyrics_updated
    ON tracks (updated_at_ms DESC)
    WHERE has_lyrics = 0
  `;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_favorite_tracks_track ON favorite_tracks (track_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_play_events_track ON play_events (track_id)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_listening_history_track ON listening_history (track_id)`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_tracks_cover_hash
    ON tracks (cover_hash)
    WHERE cover_hash IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_lyrics_cache_missing_text
    ON lyrics_cache (track_id)
    WHERE lyrics_text IS NULL
  `;
});

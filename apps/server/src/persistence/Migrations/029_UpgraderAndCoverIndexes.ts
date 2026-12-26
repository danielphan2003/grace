import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_favorite_tracks_track_created
    ON favorite_tracks (track_id, created_at_ms DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_play_events_track_played
    ON play_events (track_id, played_at_ms DESC)
    WHERE track_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_tracks_lossy_local_album
    ON tracks (artist, album, updated_at_ms)
    WHERE file_path NOT LIKE '%://%' AND codec NOT IN ('flac', 'wav', 'alac')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_covers_missing_dimensions
    ON covers (hash)
    WHERE width IS NULL OR height IS NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_covers_low_res
    ON covers (hash, width, height)
    WHERE width > 0 AND height > 0 AND (width < 600 OR height < 600)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_cover_upgrade_state_upgraded
    ON cover_upgrade_state (track_id)
    WHERE status = 'upgraded'
  `;
});

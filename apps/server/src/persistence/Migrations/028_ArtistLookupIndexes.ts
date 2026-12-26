import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE INDEX IF NOT EXISTS idx_tracks_lower_artist ON tracks(LOWER(artist))`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_track_artists_lower_artist
    ON track_artists(LOWER(artist), track_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_artist_summary_lower_artist
    ON artist_summary(LOWER(artist))
  `;
});

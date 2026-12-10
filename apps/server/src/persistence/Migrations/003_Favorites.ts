import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS favorite_tracks (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (user_id, track_id)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_favorite_tracks_user_created
    ON favorite_tracks (user_id, created_at_ms DESC)
  `;
});

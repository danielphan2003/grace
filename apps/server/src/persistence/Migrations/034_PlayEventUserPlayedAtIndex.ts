import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Priors ignore non-positive timestamps; the partial predicate keeps this index
  // from changing query plans for other parameterized play_events range scans.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_play_events_user_played_at_id
    ON play_events (user_id, played_at_ms, id)
    WHERE played_at_ms > 0
  `;
});

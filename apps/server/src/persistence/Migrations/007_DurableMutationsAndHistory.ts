import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE sync_events ADD COLUMN user_id TEXT`;
  yield* sql`ALTER TABLE sync_events ADD COLUMN payload_json TEXT`;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_sync_events_user_cursor
    ON sync_events (cursor, user_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS applied_mutations (
      mutation_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      result_cursor INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS listening_history (
      user_id TEXT NOT NULL,
      track_id TEXT NOT NULL,
      last_played_at_ms INTEGER NOT NULL,
      last_position_ms INTEGER NOT NULL DEFAULT 0,
      play_count INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (user_id, track_id)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_listening_history_user_recent
    ON listening_history (user_id, last_played_at_ms DESC)
  `;
});

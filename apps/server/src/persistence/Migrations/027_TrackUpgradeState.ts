import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS track_upgrade_state (
      track_id TEXT PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'no_match', 'failed', 'upgraded')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      last_attempted_at INTEGER,
      next_retry_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_track_upgrade_state_next_retry
    ON track_upgrade_state (next_retry_at, last_attempted_at)
  `;
});

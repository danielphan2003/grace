import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE acquisition_peer_reputation (
      username TEXT PRIMARY KEY COLLATE NOCASE,
      measured_bytes_per_sec REAL,
      success_count INTEGER NOT NULL DEFAULT 0,
      failure_count INTEGER NOT NULL DEFAULT 0,
      timeout_count INTEGER NOT NULL DEFAULT 0,
      last_seen_at INTEGER NOT NULL,
      cooldown_until INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE TABLE album_upgrade_state (
      album_key TEXT PRIMARY KEY,
      artist TEXT NOT NULL,
      album TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'upgraded', 'skipped_better', 'exhausted')),
      last_attempted_at INTEGER,
      best_quality_score INTEGER NOT NULL DEFAULT 0,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      notes TEXT
    )
  `;
});

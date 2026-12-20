import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS device_pair_codes (
      secret_hash TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      user_id TEXT,
      display_name TEXT,
      role TEXT,
      expires_at_ms INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_device_pair_codes_expires
    ON device_pair_codes (expires_at_ms)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_device_pair_codes_code_hash
    ON device_pair_codes (code_hash)
  `;
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_environment (
      provider_id TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      sensitive INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (provider_id, name)
    )
  `;
});

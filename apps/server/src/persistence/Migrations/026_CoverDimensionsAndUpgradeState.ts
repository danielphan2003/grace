import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(covers)`;
  if (!columns.some((column) => column.name === "width")) {
    yield* sql`ALTER TABLE covers ADD COLUMN width INTEGER`;
  }
  if (!columns.some((column) => column.name === "height")) {
    yield* sql`ALTER TABLE covers ADD COLUMN height INTEGER`;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS cover_upgrade_state (
      track_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'pending',
      attempt_count INTEGER NOT NULL DEFAULT 0,
      last_attempted_at INTEGER NOT NULL DEFAULT 0,
      upgraded_at INTEGER
    )
  `;
});

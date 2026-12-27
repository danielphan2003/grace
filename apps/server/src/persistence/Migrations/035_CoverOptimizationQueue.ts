import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(covers)`;
  if (!columns.some((column) => column.name === "optimize_attempts")) {
    yield* sql`ALTER TABLE covers ADD COLUMN optimize_attempts INTEGER NOT NULL DEFAULT 0`;
  }
  if (!columns.some((column) => column.name === "optimize_next_attempt_at")) {
    yield* sql`ALTER TABLE covers ADD COLUMN optimize_next_attempt_at INTEGER NOT NULL DEFAULT 0`;
  }
  if (!columns.some((column) => column.name === "content_version")) {
    yield* sql`ALTER TABLE covers ADD COLUMN content_version INTEGER NOT NULL DEFAULT 0`;
  }

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_covers_optimize_pending
    ON covers (optimize_next_attempt_at, size_bytes DESC, hash)
    WHERE LOWER(TRIM(mime_type)) NOT IN ('image/webp', 'image/avif') AND optimize_attempted = 0
  `;
});

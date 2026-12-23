import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = yield* sql<{ readonly name: string }>`PRAGMA table_info(lyrics_cache)`;
  const existing = new Set(cols.map((c) => c.name));
  if (!existing.has("document_zblob")) {
    yield* sql`ALTER TABLE lyrics_cache ADD COLUMN document_zblob BLOB`;
  }
});

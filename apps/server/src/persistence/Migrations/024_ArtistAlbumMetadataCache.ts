import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS artist_metadata_cache (
      cache_key TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      fetched_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_artist_metadata_cache_expires
    ON artist_metadata_cache (expires_at_ms)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS album_metadata_cache (
      cache_key TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      fetched_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_album_metadata_cache_expires
    ON album_metadata_cache (expires_at_ms)
  `;
});

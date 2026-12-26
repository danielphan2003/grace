import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Multiple virtual on-demand tracks (for example two saved od_yt_* entries or
// a broken YouTube video reassigned to an existing candidate) can legitimately
// point to the same youtube://<videoId> stream. Keep strict file_path
// uniqueness for physical library files while indexing all file_path lookups.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP INDEX IF EXISTS idx_tracks_file_path`;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tracks_file_path
    ON tracks (file_path)
    WHERE file_path NOT LIKE 'youtube://%'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_tracks_file_path_lookup
    ON tracks (file_path)
  `;
});

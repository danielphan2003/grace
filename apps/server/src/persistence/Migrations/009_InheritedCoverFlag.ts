import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Distinguish tracks whose cover_hash was inherited from a sibling track on the same
  // (artist, album) from tracks with their own embedded or folder artwork, so album cover
  // changes and removals propagate cleanly without clobbering per-track art.
  yield* sql`
    ALTER TABLE tracks ADD COLUMN cover_inherited INTEGER NOT NULL DEFAULT 0
  `;
});

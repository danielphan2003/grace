import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Track metadata provenance and manual verification markers so automatic
 * compilation cleanup never overwrites user-verified song info.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE tracks ADD COLUMN metadata_verified_at INTEGER
  `;

  yield* sql`
    ALTER TABLE tracks ADD COLUMN metadata_source TEXT
  `;
});

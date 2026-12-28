import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS catalog_revision (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO catalog_revision (id, revision) VALUES (1, 0)
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trg_tracks_catalog_revision_insert
    AFTER INSERT ON tracks
    BEGIN
      UPDATE catalog_revision SET revision = revision + 1 WHERE id = 1;
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trg_tracks_catalog_revision_delete
    AFTER DELETE ON tracks
    BEGIN
      UPDATE catalog_revision SET revision = revision + 1 WHERE id = 1;
    END
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS trg_tracks_catalog_revision_update
    AFTER UPDATE OF id, artist ON tracks
    WHEN OLD.id IS NOT NEW.id OR OLD.artist IS NOT NEW.artist
    BEGIN
      UPDATE catalog_revision SET revision = revision + 1 WHERE id = 1;
    END
  `;
});

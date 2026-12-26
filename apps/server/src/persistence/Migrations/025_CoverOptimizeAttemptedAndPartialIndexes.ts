import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(covers)`;
  if (!columns.some((column) => column.name === "optimize_attempted")) {
    yield* sql`ALTER TABLE covers ADD COLUMN optimize_attempted INTEGER NOT NULL DEFAULT 0`;
  }

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_lyrics_cache_legacy_json
    ON lyrics_cache (track_id)
    WHERE document_zblob IS NULL AND length(document_json) > 0
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_covers_legacy_blob
    ON covers (hash)
    WHERE length(data) > 0
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_tracks_virtual_youtube_cov
    ON tracks (id, title, artist, album, duration_ms)
    WHERE id LIKE 'od_%' AND file_path LIKE 'youtube://%'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_tracks_cover_propagate
    ON tracks (id, artist, album, cover_hash)
    WHERE cover_hash IS NULL OR cover_inherited = 1
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_covers_optimizable_size
    ON covers (size_bytes DESC, hash)
    WHERE mime_type NOT IN ('image/webp', 'image/avif') AND optimize_attempted = 0
  `;
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_tracks_lower_title_artist ON tracks(LOWER(title), LOWER(artist))`;

  const trackColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(tracks)`;
  if (!trackColumns.some((column) => column.name === "audio_updated_at_ms")) {
    yield* sql`ALTER TABLE tracks ADD COLUMN audio_updated_at_ms INTEGER`;
  }
  yield* sql`
    UPDATE tracks
    SET audio_updated_at_ms = CASE WHEN mtime_ms > 0 THEN mtime_ms ELSE updated_at_ms END
    WHERE audio_updated_at_ms IS NULL
  `;

  const queueColumns = yield* sql<{ readonly name: string }>`PRAGMA table_info(playback_queues)`;
  if (!queueColumns.some((column) => column.name === "membership_revision")) {
    yield* sql`ALTER TABLE playback_queues ADD COLUMN membership_revision INTEGER NOT NULL DEFAULT 0`;
  }
  yield* sql`
    UPDATE playback_queues
    SET membership_revision = revision
    WHERE membership_revision = 0
  `;
});

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { normalizeArtists } from "../../scanner/FlacParser.ts";

const ExistingTrackArtistRow = Schema.Struct({
  id: Schema.String,
  artist: Schema.String,
  album: Schema.String,
});
const decodeExistingTrackArtistRows = Schema.decodeUnknownEffect(
  Schema.Array(ExistingTrackArtistRow),
);
const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(tracks)`;
  if (!columns.some((c) => c.name === "artists_json")) {
    yield* sql`ALTER TABLE tracks ADD COLUMN artists_json TEXT`;
  }

  yield* sql`
    CREATE TABLE IF NOT EXISTS track_artists (
      track_id TEXT NOT NULL,
      artist TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (track_id, artist),
      FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_track_artists_artist
    ON track_artists(artist)
  `;

  const existing = yield* sql`SELECT id, artist, album FROM tracks`.pipe(
    Effect.flatMap(decodeExistingTrackArtistRows),
  );

  for (const row of existing) {
    const parts = normalizeArtists([row.artist]);
    const list = parts.length > 0 ? parts : [row.artist];
    const display = list.join(", ");
    const artistsJson = encodeStringArrayJson(list);
    if (display !== row.artist) {
      yield* sql`
        UPDATE tracks
        SET artist = ${display}, artists_json = ${artistsJson}
        WHERE id = ${row.id}
      `;
    } else {
      yield* sql`
        UPDATE tracks
        SET artists_json = ${artistsJson}
        WHERE id = ${row.id}
      `;
    }
    yield* sql`DELETE FROM track_artists WHERE track_id = ${row.id}`;
    for (let i = 0; i < list.length; i += 1) {
      yield* sql`
        INSERT OR IGNORE INTO track_artists (track_id, artist, position)
        VALUES (${row.id}, ${list[i]!}, ${i})
      `;
    }
  }

  // Rebuild album_summary and artist_summary so multi-artist collaborations index under each artist.
  yield* sql`DELETE FROM album_summary`;
  yield* sql`
    INSERT INTO album_summary (artist, album, track_count, duration_ms, cover_hash)
    SELECT
      artist,
      album,
      COUNT(*) AS track_count,
      COALESCE(SUM(duration_ms), 0) AS duration_ms,
      MIN(cover_hash) AS cover_hash
    FROM tracks
    GROUP BY artist, album
  `;

  yield* sql`DELETE FROM artist_summary`;
  yield* sql`
    INSERT INTO artist_summary (artist, album_count, track_count, cover_hash)
    SELECT
      ta.artist,
      COUNT(DISTINCT t.album) AS album_count,
      COUNT(*) AS track_count,
      MIN(t.cover_hash) AS cover_hash
    FROM track_artists ta
    INNER JOIN tracks t ON t.id = ta.track_id
    GROUP BY ta.artist
  `;
});

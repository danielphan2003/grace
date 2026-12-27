import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { normalizeArtists } from "../../scanner/FlacParser.ts";

const ExistingTrackRow = Schema.Struct({
  id: Schema.String,
  artist: Schema.String,
});
const decodeExistingTrackRows = Schema.decodeUnknownEffect(Schema.Array(ExistingTrackRow));
const ArtistNameRow = Schema.Struct({ artist: Schema.String });
const decodeArtistNameRows = Schema.decodeUnknownEffect(Schema.Array(ArtistNameRow));
const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Re-indexes existing collaboration credits (for example "tlinh & 2pillz") into
 * their individual credited artists when that split is unambiguous because both
 * names already exist in the library. Compound band names stay intact.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const existing = yield* sql`SELECT id, artist FROM tracks`.pipe(
    Effect.flatMap(decodeExistingTrackRows),
  );
  const knownRows = yield* sql`
    SELECT DISTINCT artist FROM track_artists
    UNION
    SELECT DISTINCT artist FROM artist_summary
  `.pipe(Effect.flatMap(decodeArtistNameRows));
  const knownArtists = new Set(
    knownRows.map((row) => row.artist.trim().toLowerCase()).filter(Boolean),
  );

  const updates: Array<{
    readonly id: string;
    readonly displayArtist: string;
    readonly artistsJson: string;
    readonly artists: ReadonlyArray<string>;
  }> = [];
  for (const row of existing) {
    const normalized = normalizeArtists([row.artist], { knownArtists });
    const list = normalized.length > 0 ? normalized : [row.artist.trim()];
    const displayArtist = list.join(", ");
    const artistsJson = encodeStringArrayJson(list);
    updates.push({ id: row.id, displayArtist, artistsJson, artists: list });
  }

  for (const row of updates) {
    yield* sql`
      UPDATE tracks
      SET artist = ${row.displayArtist}, artists_json = ${row.artistsJson}
      WHERE id = ${row.id}
    `;
    yield* sql`DELETE FROM track_artists WHERE track_id = ${row.id}`;
    for (const [position, artist] of row.artists.entries()) {
      yield* sql`
        INSERT OR IGNORE INTO track_artists (track_id, artist, position)
        VALUES (${row.id}, ${artist}, ${position})
      `;
    }
  }

  if (updates.length > 0) {
    const now = Date.now();
    for (const row of updates) {
      yield* sql`
        INSERT INTO sync_events (event_tag, entity_id, created_at_ms)
        VALUES ('TrackUpserted', ${row.id}, ${now})
      `;
    }
  }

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

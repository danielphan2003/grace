import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { normalizeArtists } from "../../scanner/FlacParser.ts";

const ExistingTrackRow = Schema.Struct({
  id: Schema.String,
  artist: Schema.String,
  artists_json: Schema.NullOr(Schema.String),
});
const decodeExistingTrackRows = Schema.decodeUnknownEffect(Schema.Array(ExistingTrackRow));
const ArtistNameRow = Schema.Struct({ artist: Schema.String });
const decodeArtistNameRows = Schema.decodeUnknownEffect(Schema.Array(ArtistNameRow));
const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const chunked = <T>(items: ReadonlyArray<T>, size: number): Array<Array<T>> => {
  const chunks: Array<Array<T>> = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
};

const TRACK_UPDATE_CHUNK = 200; // 3 columns per row
const TRACK_ARTIST_DELETE_CHUNK = 500; // 1 column per row
const TRACK_ARTIST_INSERT_CHUNK = 250; // 3 columns per row
const SYNC_EVENT_CHUNK = 200; // 3 columns per row

/**
 * Re-indexes existing collaboration credits (for example "tlinh & 2pillz") into
 * their individual credited artists when that split is unambiguous because both
 * names already exist in the library. Compound band names stay intact.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const existing = yield* sql`SELECT id, artist, artists_json FROM tracks`.pipe(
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
    if (row.artist === displayArtist && row.artists_json === artistsJson) continue;
    updates.push({ id: row.id, displayArtist, artistsJson, artists: list });
  }

  for (const chunk of chunked(updates, TRACK_UPDATE_CHUNK)) {
    const values = chunk.map(() => "(?, ?, ?)").join(", ");
    const params: Array<string> = [];
    for (const row of chunk) {
      params.push(row.id, row.displayArtist, row.artistsJson);
    }
    yield* sql.unsafe(
      `WITH updates(id, artist, artists_json) AS (VALUES ${values})
       UPDATE tracks
       SET
         artist = (SELECT artist FROM updates WHERE updates.id = tracks.id),
         artists_json = (SELECT artists_json FROM updates WHERE updates.id = tracks.id)
       WHERE id IN (SELECT id FROM updates)`,
      params,
    );
  }

  for (const chunk of chunked(updates, TRACK_ARTIST_DELETE_CHUNK)) {
    const placeholders = chunk.map(() => "?").join(", ");
    yield* sql.unsafe(
      `DELETE FROM track_artists WHERE track_id IN (${placeholders})`,
      chunk.map((row) => row.id),
    );
  }

  const trackArtistRows: Array<{
    readonly track_id: string;
    readonly artist: string;
    readonly position: number;
  }> = [];
  for (const row of updates) {
    for (const [position, artist] of row.artists.entries()) {
      trackArtistRows.push({ track_id: row.id, artist, position });
    }
  }
  for (const chunk of chunked(trackArtistRows, TRACK_ARTIST_INSERT_CHUNK)) {
    const values = chunk.map(() => "(?, ?, ?)").join(", ");
    const params: Array<string | number> = [];
    for (const row of chunk) {
      params.push(row.track_id, row.artist, row.position);
    }
    yield* sql.unsafe(
      `INSERT OR IGNORE INTO track_artists (track_id, artist, position) VALUES ${values}`,
      params,
    );
  }

  if (updates.length > 0) {
    const now = yield* Clock.currentTimeMillis;
    for (const chunk of chunked(updates, SYNC_EVENT_CHUNK)) {
      const values = chunk.map(() => "(?, ?, ?)").join(", ");
      const params: Array<string | number> = [];
      for (const row of chunk) {
        params.push("TrackUpserted", row.id, now);
      }
      yield* sql.unsafe(
        `INSERT INTO sync_events (event_tag, entity_id, created_at_ms) VALUES ${values}`,
        params,
      );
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

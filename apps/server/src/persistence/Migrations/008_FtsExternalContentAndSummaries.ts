import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Replace contentful tracks_fts (where DELETE ... WHERE track_id = ? did a full virtual-table scan)
  // with an external-content FTS5 table keyed to tracks.rowid and kept in sync via triggers.
  yield* sql`DROP TRIGGER IF EXISTS tracks_fts_ai`;
  yield* sql`DROP TRIGGER IF EXISTS tracks_fts_ad`;
  yield* sql`DROP TRIGGER IF EXISTS tracks_fts_au`;
  yield* sql`DROP TABLE IF EXISTS tracks_fts`;

  yield* sql`
    CREATE VIRTUAL TABLE tracks_fts USING fts5(
      title,
      artist,
      album,
      search_text,
      content='tracks',
      content_rowid='rowid',
      tokenize = 'unicode61 remove_diacritics 2'
    )
  `;

  yield* sql`
    CREATE TRIGGER tracks_fts_ai AFTER INSERT ON tracks BEGIN
      INSERT INTO tracks_fts(rowid, title, artist, album, search_text)
      VALUES (new.rowid, new.title, new.artist, new.album, new.search_text);
    END
  `;

  yield* sql`
    CREATE TRIGGER tracks_fts_ad AFTER DELETE ON tracks BEGIN
      INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album, search_text)
      VALUES ('delete', old.rowid, old.title, old.artist, old.album, old.search_text);
    END
  `;

  yield* sql`
    CREATE TRIGGER tracks_fts_au AFTER UPDATE OF title, artist, album, search_text ON tracks
    WHEN old.title IS NOT new.title
      OR old.artist IS NOT new.artist
      OR old.album IS NOT new.album
      OR old.search_text IS NOT new.search_text
    BEGIN
      INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album, search_text)
      VALUES ('delete', old.rowid, old.title, old.artist, old.album, old.search_text);
      INSERT INTO tracks_fts(rowid, title, artist, album, search_text)
      VALUES (new.rowid, new.title, new.artist, new.album, new.search_text);
    END
  `;

  yield* sql`INSERT INTO tracks_fts(tracks_fts) VALUES('rebuild')`;

  // Materialized browse summary tables so Subsonic getArtists and getAlbumList2 avoid full tracks scans.
  yield* sql`
    CREATE TABLE IF NOT EXISTS album_summary (
      artist TEXT NOT NULL,
      album TEXT NOT NULL,
      track_count INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      cover_hash TEXT,
      PRIMARY KEY (artist, album)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_album_summary_album_artist
    ON album_summary (album, artist)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS artist_summary (
      artist TEXT PRIMARY KEY,
      album_count INTEGER NOT NULL,
      track_count INTEGER NOT NULL,
      cover_hash TEXT
    )
  `;

  yield* sql`DELETE FROM album_summary`;
  yield* sql`
    INSERT INTO album_summary (artist, album, track_count, duration_ms, cover_hash)
    SELECT artist, album, COUNT(*), COALESCE(SUM(duration_ms), 0), MIN(cover_hash)
    FROM tracks
    GROUP BY artist, album
  `;

  yield* sql`DELETE FROM artist_summary`;
  yield* sql`
    INSERT INTO artist_summary (artist, album_count, track_count, cover_hash)
    SELECT artist, COUNT(*), COALESCE(SUM(track_count), 0), MIN(cover_hash)
    FROM album_summary
    GROUP BY artist
  `;
});

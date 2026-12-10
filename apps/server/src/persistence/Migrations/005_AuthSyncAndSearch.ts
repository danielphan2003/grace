import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SearchText from "../../library/SearchText.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS mobile_auth_codes (
      code_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      code_challenge TEXT,
      state TEXT,
      expires_at_ms INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_mobile_auth_codes_expires
    ON mobile_auth_codes (expires_at_ms)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS ws_tickets (
      ticket_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      expires_at_ms INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_ws_tickets_expires
    ON ws_tickets (expires_at_ms)
  `;

  yield* sql`ALTER TABLE tracks ADD COLUMN search_text TEXT NOT NULL DEFAULT ''`;

  const existingTracks = yield* sql<{
    readonly id: string;
    readonly title: string;
    readonly artist: string;
    readonly album: string;
  }>`SELECT id, title, artist, album FROM tracks`;

  for (const row of existingTracks) {
    const folded = SearchText.foldSearchText(`${row.title} ${row.artist} ${row.album}`);
    yield* sql`UPDATE tracks SET search_text = ${folded} WHERE id = ${row.id}`;
  }

  yield* sql`DROP TABLE IF EXISTS tracks_fts`;

  yield* sql`
    CREATE VIRTUAL TABLE tracks_fts USING fts5(
      track_id UNINDEXED,
      title,
      artist,
      album,
      search_text,
      tokenize = 'unicode61 remove_diacritics 2'
    )
  `;

  yield* sql`
    INSERT INTO tracks_fts (track_id, title, artist, album, search_text)
    SELECT id, title, artist, album, search_text FROM tracks
  `;
});

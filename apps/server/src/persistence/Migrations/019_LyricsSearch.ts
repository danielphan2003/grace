// @effect-diagnostics tryCatchInEffectGen:off -- One-time migration decodes stored lyrics blobs and legacy JSON rows so they can be indexed.
import { LyricsDocument, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as LyricsCodec from "../../library/LyricsCodec.ts";
import * as SearchText from "../../library/SearchText.ts";

const decodeLegacyLyricsJson = Schema.decodeUnknownSync(Schema.fromJsonString(LyricsDocument));

const cleanLyricsForSearch = (doc: LyricsDocument): string =>
  SearchText.foldSearchText(LyricsCodec.searchableLyricsText(doc));

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = yield* sql<{ readonly name: string }>`PRAGMA table_info(lyrics_cache)`;
  if (!cols.some((column) => column.name === "lyrics_text")) {
    yield* sql`ALTER TABLE lyrics_cache ADD COLUMN lyrics_text TEXT`;
  }

  yield* sql`DROP TRIGGER IF EXISTS lyrics_fts_ai`;
  yield* sql`DROP TRIGGER IF EXISTS lyrics_fts_ad`;
  yield* sql`DROP TRIGGER IF EXISTS lyrics_fts_au`;
  yield* sql`DROP TABLE IF EXISTS lyrics_fts`;
  yield* sql`
    CREATE VIRTUAL TABLE lyrics_fts USING fts5(
      lyrics_text,
      content='lyrics_cache',
      content_rowid='rowid',
      tokenize = 'unicode61 remove_diacritics 2'
    )
  `;

  const rows = yield* sql<{
    readonly rowid: number;
    readonly track_id: string;
    readonly document_json: string;
    readonly document_zblob: Uint8Array | null;
  }>`SELECT rowid, track_id, document_json, document_zblob FROM lyrics_cache`;

  for (const row of rows) {
    let lyricsText = "";
    try {
      const doc = row.document_zblob
        ? LyricsCodec.decodeCompactLyricsBlob(TrackId.make(row.track_id), row.document_zblob)
        : decodeLegacyLyricsJson(row.document_json);
      lyricsText = cleanLyricsForSearch(doc);
    } catch (error) {
      yield* Effect.logWarning(
        "Skipping undecodable legacy lyrics row during search backfill",
      ).pipe(Effect.annotateLogs({ trackId: row.track_id, error: String(error) }));
      lyricsText = "";
    }
    yield* sql`UPDATE lyrics_cache SET lyrics_text = ${lyricsText} WHERE rowid = ${row.rowid}`;
  }

  yield* sql`INSERT INTO lyrics_fts(lyrics_fts) VALUES('rebuild')`;

  yield* sql`
    CREATE TRIGGER lyrics_fts_ai AFTER INSERT ON lyrics_cache BEGIN
      INSERT INTO lyrics_fts(rowid, lyrics_text)
      VALUES (new.rowid, new.lyrics_text);
    END
  `;
  yield* sql`
    CREATE TRIGGER lyrics_fts_ad AFTER DELETE ON lyrics_cache BEGIN
      INSERT INTO lyrics_fts(lyrics_fts, rowid, lyrics_text)
      VALUES ('delete', old.rowid, old.lyrics_text);
    END
  `;
  yield* sql`
    CREATE TRIGGER lyrics_fts_au AFTER UPDATE OF lyrics_text ON lyrics_cache
    WHEN old.lyrics_text IS NOT new.lyrics_text
    BEGIN
      INSERT INTO lyrics_fts(lyrics_fts, rowid, lyrics_text)
      VALUES ('delete', old.rowid, old.lyrics_text);
      INSERT INTO lyrics_fts(rowid, lyrics_text)
      VALUES (new.rowid, new.lyrics_text);
    END
  `;
});

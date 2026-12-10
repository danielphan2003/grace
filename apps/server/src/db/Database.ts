import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class DatabaseError extends Schema.TaggedError<DatabaseError>()("DatabaseError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

export interface DatabaseStatus {
  readonly sqliteWal: boolean;
  readonly fts5Enabled: boolean;
}

export class Database extends Context.Service<
  Database,
  {
    readonly status: () => Effect.Effect<DatabaseStatus, DatabaseError>;
  }
>()("@grace/server/db/Database") {}

const JournalModeRow = Schema.Struct({
  journal_mode: Schema.String,
});
const decodeJournalModeRows = Schema.decodeUnknownEffect(Schema.Array(JournalModeRow));

const FtsCountRow = Schema.Struct({
  cnt: Schema.Number,
});
const decodeFtsCountRows = Schema.decodeUnknownEffect(Schema.Array(FtsCountRow));

const MIGRATION_001_STATEMENTS: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tracks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT NOT NULL,
    track_number INTEGER,
    disc_number INTEGER,
    duration_ms INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL,
    sample_rate_hz INTEGER,
    bit_depth INTEGER,
    bitrate_kbps INTEGER,
    codec TEXT NOT NULL,
    replay_gain_track_db REAL,
    replay_gain_album_db REAL,
    has_lyrics INTEGER NOT NULL DEFAULT 0,
    cover_hash TEXT,
    file_path TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tracks_artist_album ON tracks (artist, album, disc_number, track_number)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
    track_id UNINDEXED,
    title,
    artist,
    album,
    tokenize = 'unicode61 remove_diacritics 2'
  )`,
  `CREATE TABLE IF NOT EXISTS sync_events (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
    event_tag TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS music_memories (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    track_id TEXT,
    recognized_title TEXT NOT NULL,
    recognized_artist TEXT NOT NULL,
    heard_at_ms INTEGER NOT NULL,
    place_label TEXT,
    note TEXT,
    source TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_music_memories_user_heard ON music_memories (user_id, heard_at_ms DESC)`,
];

export const layer = Layer.effect(
  Database,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* sql
      .unsafe("PRAGMA journal_mode = WAL")
      .pipe(Effect.mapError((cause) => new DatabaseError({ operation: "pragma.wal", cause })));
    yield* sql
      .unsafe("PRAGMA synchronous = NORMAL")
      .pipe(
        Effect.mapError((cause) => new DatabaseError({ operation: "pragma.synchronous", cause })),
      );
    yield* sql
      .unsafe("PRAGMA foreign_keys = ON")
      .pipe(
        Effect.mapError((cause) => new DatabaseError({ operation: "pragma.foreign_keys", cause })),
      );
    yield* sql
      .unsafe("PRAGMA busy_timeout = 5000")
      .pipe(
        Effect.mapError((cause) => new DatabaseError({ operation: "pragma.busy_timeout", cause })),
      );

    for (const statement of MIGRATION_001_STATEMENTS) {
      yield* sql
        .unsafe(statement)
        .pipe(Effect.mapError((cause) => new DatabaseError({ operation: "migrate.001", cause })));
    }

    const status = Effect.fn("Database.status")(function* () {
      const modeRows = yield* sql.unsafe("PRAGMA journal_mode").pipe(
        Effect.flatMap(decodeJournalModeRows),
        Effect.mapError((cause) => new DatabaseError({ operation: "status.wal", cause })),
      );
      const journalMode = modeRows[0]?.journal_mode.toLowerCase() ?? "";
      const ftsRows = yield* sql.unsafe("SELECT count(*) AS cnt FROM tracks_fts").pipe(
        Effect.flatMap(decodeFtsCountRows),
        Effect.mapError((cause) => new DatabaseError({ operation: "status.fts5", cause })),
      );

      return {
        sqliteWal: journalMode === "wal",
        fts5Enabled: ftsRows[0] !== undefined,
      };
    });

    return Database.of({ status });
  }),
);

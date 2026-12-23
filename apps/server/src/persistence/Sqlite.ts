import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as Migrations from "./Migrations.ts";

export const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;
const INCREMENTAL_VACUUM_PAGES = 64;

// SQLITE_CORRUPT (11) and SQLITE_NOTADB (26); drivers report extended codes whose low byte is the primary code.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

export class DatabaseStatusError extends Schema.TaggedError<DatabaseStatusError>()(
  "DatabaseStatusError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Database status check failed during ${this.operation}.`;
  }
}

export interface DatabaseStatus {
  readonly sqliteWal: boolean;
  readonly fts5Enabled: boolean;
  readonly incrementalVacuumEnabled: boolean;
  readonly journalSizeLimitBytes: number;
  readonly databaseBytes: number;
  readonly reclaimableBytes: number;
}

export class ReadOnlySql extends Context.Service<ReadOnlySql, SqlClient.SqlClient>()(
  "@grace/server/persistence/Sqlite/ReadOnlySql",
) {}

export class Database extends Context.Service<
  Database,
  {
    readonly status: () => Effect.Effect<DatabaseStatus, DatabaseStatusError>;
    readonly checkpoint: () => Effect.Effect<void, DatabaseStatusError>;
  }
>()("@grace/server/persistence/Sqlite/Database") {}

export interface SqliteDriver {
  readonly open: (options: {
    readonly filename: string;
    readonly readonly?: boolean | undefined;
    readonly disableWAL?: boolean | undefined;
    readonly spanAttributes?: Record<string, unknown> | undefined;
  }) => Effect.Effect<SqlClient.SqlClient, SqlError.SqlError, Scope.Scope | Reactivity.Reactivity>;
}

const isMemoryFilename = (filename: string): boolean =>
  filename === ":memory:" || filename.startsWith("file::memory:");

const extractSqliteCode = (value: Record<string, unknown>): number | undefined => {
  if (typeof value.errcode === "number") return value.errcode;
  if (typeof value.errno === "number") return value.errno;
  return undefined;
};

const isDamagedDatabase = (error: SqlError.SqlError): boolean => {
  const seen = new Set<unknown>();
  let cause: unknown = error.cause;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    const code = extractSqliteCode(cause);
    if (code !== undefined && DAMAGED_SQLITE_CODES.has(code & 0xff)) {
      return true;
    }
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return false;
};

const damagedDatabaseError = (dbPath: string, cause: SqlError.SqlError) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation: "open",
      message: `The Grace database at ${dbPath} is damaged or is not a SQLite database, so grace cannot start. Stop grace, move that file and any -wal and -shm files beside it out of the folder or restore from backup, then start again.`,
    }),
  });

const JournalModeRow = Schema.Struct({ journal_mode: Schema.String });
const decodeJournalModeRows = Schema.decodeUnknownEffect(Schema.Array(JournalModeRow));

const AutoVacuumRow = Schema.Struct({ auto_vacuum: Schema.Number });
const decodeAutoVacuumRows = Schema.decodeUnknownEffect(Schema.Array(AutoVacuumRow));

const JournalSizeLimitRow = Schema.Struct({ journal_size_limit: Schema.Number });
const decodeJournalSizeLimitRows = Schema.decodeUnknownEffect(Schema.Array(JournalSizeLimitRow));

const PageCountRow = Schema.Struct({ page_count: Schema.Number });
const decodePageCountRows = Schema.decodeUnknownEffect(Schema.Array(PageCountRow));

const FreelistCountRow = Schema.Struct({ freelist_count: Schema.Number });
const decodeFreelistCountRows = Schema.decodeUnknownEffect(Schema.Array(FreelistCountRow));

const PageSizeRow = Schema.Struct({ page_size: Schema.Number });
const decodePageSizeRows = Schema.decodeUnknownEffect(Schema.Array(PageSizeRow));

const FtsCountRow = Schema.Struct({ cnt: Schema.Number });
const decodeFtsCountRows = Schema.decodeUnknownEffect(Schema.Array(FtsCountRow));

const setupConnection = Effect.fn("Sqlite.setup")(function* (sql: SqlClient.SqlClient) {
  yield* sql`PRAGMA busy_timeout = 5000;`;
  yield* sql`PRAGMA foreign_keys = ON;`;
  // Incremental auto_vacuum must be configured before the first table is created.
  const tables = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'
  `;
  if (tables[0]?.count === 0) {
    yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
  }
  yield* sql`PRAGMA journal_mode = WAL;`;
  // FULL fsyncs every write; NORMAL fsyncs only at WAL checkpoints while staying crash-safe.
  yield* sql`PRAGMA synchronous = NORMAL;`;
  yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
  yield* sql`PRAGMA temp_store = MEMORY;`;
  yield* sql`PRAGMA cache_size = -16000;`;
  yield* sql`PRAGMA mmap_size = 67108864;`;
  yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);

  yield* Migrations.runMigrations().pipe(Effect.provideService(SqlClient.SqlClient, sql));

  // Drop stale query planner stats so small-table stats do not cause scans after library growth.
  const statTables = yield* sql`SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'`;
  if (statTables.length > 0) {
    yield* sql`DELETE FROM sqlite_stat1;`;
    yield* sql`ANALYZE sqlite_schema;`;
  }
});

const statusError =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new DatabaseStatusError({ operation, cause })));

const makeDatabaseService = (writer: SqlClient.SqlClient, reader: SqlClient.SqlClient) => {
  const status = Effect.fn("Database.status")(function* () {
    const modeRows = yield* reader
      .unsafe("PRAGMA journal_mode")
      .pipe(Effect.flatMap(decodeJournalModeRows), statusError("pragma.journal_mode"));
    const autoVacuumRows = yield* reader
      .unsafe("PRAGMA auto_vacuum")
      .pipe(Effect.flatMap(decodeAutoVacuumRows), statusError("pragma.auto_vacuum"));
    const limitRows = yield* writer
      .unsafe("PRAGMA journal_size_limit")
      .pipe(Effect.flatMap(decodeJournalSizeLimitRows), statusError("pragma.journal_size_limit"));
    const pageCountRows = yield* reader
      .unsafe("PRAGMA page_count")
      .pipe(Effect.flatMap(decodePageCountRows), statusError("pragma.page_count"));
    const freelistRows = yield* reader
      .unsafe("PRAGMA freelist_count")
      .pipe(Effect.flatMap(decodeFreelistCountRows), statusError("pragma.freelist_count"));
    const pageSizeRows = yield* reader
      .unsafe("PRAGMA page_size")
      .pipe(Effect.flatMap(decodePageSizeRows), statusError("pragma.page_size"));
    const ftsRows = yield* reader
      .unsafe("SELECT count(*) AS cnt FROM tracks_fts")
      .pipe(Effect.flatMap(decodeFtsCountRows), statusError("status.fts5"));

    const pageSize = pageSizeRows[0]?.page_size ?? 0;
    const pageCount = pageCountRows[0]?.page_count ?? 0;
    const freelistCount = freelistRows[0]?.freelist_count ?? 0;

    return {
      sqliteWal: (modeRows[0]?.journal_mode.toLowerCase() ?? "") === "wal",
      fts5Enabled: ftsRows[0] !== undefined,
      incrementalVacuumEnabled: autoVacuumRows[0]?.auto_vacuum === 2,
      journalSizeLimitBytes: limitRows[0]?.journal_size_limit ?? 0,
      databaseBytes: pageCount * pageSize,
      reclaimableBytes: freelistCount * pageSize,
    };
  });

  const checkpoint = Effect.fn("Database.checkpoint")(function* () {
    yield* writer.unsafe("PRAGMA wal_checkpoint(PASSIVE)").pipe(statusError("wal_checkpoint"));
    yield* writer
      .unsafe(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES})`)
      .pipe(statusError("incremental_vacuum"));
  });

  return Database.of({ status, checkpoint });
};

export const makeLayer = (
  driver: SqliteDriver,
  options: {
    readonly filename: string;
    readonly backgroundMaintenance?: boolean | undefined;
  },
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const isFile = !isMemoryFilename(options.filename);

      if (isFile) {
        yield* fs.makeDirectory(path.dirname(options.filename), { recursive: true });
      }

      const spanAttributes = {
        "db.name": isFile ? path.basename(options.filename) : ":memory:",
        "service.name": "grace",
      };

      const writer = yield* driver
        .open({
          filename: options.filename,
          disableWAL: true,
          spanAttributes: { ...spanAttributes, "db.connection": "writer" },
        })
        .pipe(
          Effect.catchTags({
            SqlError: (error) =>
              Effect.fail(
                isDamagedDatabase(error) ? damagedDatabaseError(options.filename, error) : error,
              ),
          }),
        );

      yield* setupConnection(writer).pipe(
        Effect.catchTags({
          SqlError: (error) =>
            Effect.fail(
              isDamagedDatabase(error) ? damagedDatabaseError(options.filename, error) : error,
            ),
        }),
      );

      // File databases get a separate read-only connection so WAL readers never queue behind writes.
      const reader = isFile
        ? yield* driver.open({
            filename: options.filename,
            readonly: true,
            disableWAL: true,
            spanAttributes: { ...spanAttributes, "db.connection": "reader" },
          })
        : writer;

      if (isFile) {
        yield* reader`PRAGMA busy_timeout = 5000;`;
        yield* reader`PRAGMA temp_store = MEMORY;`;
        yield* reader`PRAGMA cache_size = -16000;`;
        yield* reader`PRAGMA mmap_size = 67108864;`;
      }

      const database = makeDatabaseService(writer, reader);

      if (isFile && options.backgroundMaintenance !== false) {
        yield* database.checkpoint().pipe(
          Effect.catchTags({
            DatabaseStatusError: (error) =>
              Effect.logWarning("Periodic WAL checkpoint failed", error),
          }),
          Effect.repeat(Schedule.spaced("5 minutes")),
          Effect.forkScoped,
        );
      }

      return Context.empty().pipe(
        Context.add(SqlClient.SqlClient, writer),
        Context.add(ReadOnlySql, reader),
        Context.add(Database, database),
      );
    }),
  );

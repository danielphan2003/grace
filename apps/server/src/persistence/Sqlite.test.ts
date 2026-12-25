import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";

import { describe, expect, it } from "../testing/effectTest.ts";
import * as Migrations from "./Migrations.ts";
import * as Sqlite from "./Sqlite.ts";

const bunDriver: Sqlite.SqliteDriver = {
  open: (options) => SqliteClient.make(options),
};

const baseLayer = Layer.mergeAll(BunServices.layer, Reactivity.layer);

describe("@grace/server/persistence/Sqlite", () => {
  it.effect(
    "configures WAL, incremental auto_vacuum, journal_size_limit, migrations, and read-only separation on file DBs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-sqlite-test-" });
        const dbPath = path.join(dir, "nested", "grace.sqlite");

        const sqliteLayer = Sqlite.makeLayer(bunDriver, {
          filename: dbPath,
          backgroundMaintenance: false,
        }).pipe(Layer.provide(baseLayer));

        yield* Effect.gen(function* () {
          const db = yield* Sqlite.Database;
          const reader = yield* Sqlite.ReadOnlySql;
          const writer = yield* SqlClient.SqlClient;

          const status = yield* db.status();
          expect(status.sqliteWal).toBe(true);
          expect(status.fts5Enabled).toBe(true);
          expect(status.incrementalVacuumEnabled).toBe(true);
          expect(status.journalSizeLimitBytes).toBe(Sqlite.WAL_SIZE_LIMIT_BYTES);
          expect(status.databaseBytes).toBeGreaterThan(0);

          const applied = yield* writer<{ readonly migration_id: number; readonly name: string }>`
            SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id ASC
          `;
          expect(applied.map((row) => [row.migration_id, row.name])).toEqual(
            Migrations.migrationManifest.map(([id, name]) => [id, name]),
          );
          expect(yield* Migrations.hasPendingMigrations()).toBe(false);

          // Read-only connection must reject mutations.
          const writeOnReader = yield* Effect.exit(
            reader`INSERT INTO sync_events (event_tag, entity_id, created_at_ms) VALUES ('x', 'y', 1)`,
          );
          expect(writeOnReader._tag).toBe("Failure");
          if (writeOnReader._tag === "Failure") {
            expect(String(writeOnReader.cause).toLowerCase()).toContain("readonly");
          }

          yield* db.checkpoint();
        }).pipe(Effect.provide(sqliteLayer));
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("surfaces an actionable recovery error when opening a damaged file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-corrupt-test-" });
      const dbPath = path.join(dir, "corrupt.sqlite");
      yield* fs.writeFileString(dbPath, "definitely not a sqlite database header");

      const sqliteLayer = Sqlite.makeLayer(bunDriver, {
        filename: dbPath,
        backgroundMaintenance: false,
      }).pipe(Layer.provide(baseLayer));

      const exit = yield* Effect.exit(Effect.void.pipe(Effect.provide(sqliteLayer)));
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(String(exit.cause)).toContain("damaged or is not a SQLite database");
        expect(String(exit.cause)).toContain(dbPath);
      }
    }).pipe(Effect.provide(baseLayer)),
  );
});

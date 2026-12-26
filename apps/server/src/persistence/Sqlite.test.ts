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

  it.effect("preserves sqlite_stat1 across reopen and installs hot-query indexes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-stats-test-" });
      const dbPath = path.join(dir, "grace.sqlite");
      const openLayer = () =>
        Sqlite.makeLayer(bunDriver, {
          filename: dbPath,
          backgroundMaintenance: false,
        }).pipe(Layer.provide(baseLayer));

      yield* Effect.gen(function* () {
        const writer = yield* SqlClient.SqlClient;
        yield* writer`
          INSERT INTO tracks (
            id, title, artist, album, duration_ms, size_bytes, codec,
            has_lyrics, file_path, updated_at_ms
          ) VALUES
            ('trk_stats_1', 'One', 'Artist', 'Album', 1000, 100, 'flac', 0, 'one.flac', 1),
            ('trk_stats_2', 'Two', 'Artist', 'Album', 1000, 100, 'flac', 0, 'two.flac', 2)
        `;
        yield* writer`ANALYZE`;
        const indexes = yield* writer<{ readonly name: string }>`
          SELECT name FROM sqlite_schema
          WHERE type = 'index' AND name IN (
            'idx_sync_events_user_cursor_order',
            'idx_tracks_missing_lyrics_updated',
            'idx_favorite_tracks_track',
            'idx_play_events_track',
            'idx_listening_history_track',
            'idx_tracks_cover_hash',
            'idx_lyrics_cache_missing_text'
          )
        `;
        expect(new Set(indexes.map((row) => row.name))).toEqual(
          new Set([
            "idx_sync_events_user_cursor_order",
            "idx_tracks_missing_lyrics_updated",
            "idx_favorite_tracks_track",
            "idx_play_events_track",
            "idx_listening_history_track",
            "idx_tracks_cover_hash",
            "idx_lyrics_cache_missing_text",
          ]),
        );
        const partialIndexes = yield* writer<{
          readonly name: string;
          readonly sql: string;
        }>`
          SELECT name, sql FROM sqlite_schema
          WHERE type = 'index'
            AND name IN ('idx_tracks_missing_lyrics_updated', 'idx_tracks_cover_hash')
        `;
        const partialSql = new Map(partialIndexes.map((row) => [row.name, row.sql]));
        expect(partialSql.get("idx_tracks_missing_lyrics_updated")).toContain(
          "WHERE has_lyrics = 0",
        );
        expect(partialSql.get("idx_tracks_cover_hash")).toContain("WHERE cover_hash IS NOT NULL");
        const missingLyricsPlan = yield* writer<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT id FROM tracks
          WHERE has_lyrics = 0 AND file_path NOT LIKE 'youtube://%'
          ORDER BY updated_at_ms DESC
          LIMIT 50
        `;
        expect(missingLyricsPlan.map((row) => row.detail).join("\n")).toContain(
          "idx_tracks_missing_lyrics_updated",
        );
        const orphanCoverPlan = yield* writer<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          DELETE FROM covers
          WHERE NOT EXISTS (SELECT 1 FROM tracks t WHERE t.cover_hash = covers.hash)
        `;
        expect(orphanCoverPlan.map((row) => row.detail).join("\n")).toContain(
          "idx_tracks_cover_hash",
        );
      }).pipe(Effect.provide(openLayer()));

      const before = yield* Effect.gen(function* () {
        const reader = yield* Sqlite.ReadOnlySql;
        const rows = yield* reader<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM sqlite_stat1
        `;
        return rows[0]?.count ?? 0;
      }).pipe(Effect.provide(openLayer()));
      expect(before).toBeGreaterThan(0);
      const after = yield* Effect.gen(function* () {
        const reader = yield* Sqlite.ReadOnlySql;
        const rows = yield* reader<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM sqlite_stat1
        `;
        return rows[0]?.count ?? 0;
      }).pipe(Effect.provide(openLayer()));
      expect(after).toBeGreaterThan(0);
      expect(after).toBeGreaterThanOrEqual(before);
    }).pipe(Effect.provide(baseLayer)),
  );
});

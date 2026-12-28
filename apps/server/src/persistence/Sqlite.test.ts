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
import Migration0035 from "./Migrations/035_CoverOptimizationQueue.ts";
import Migration0025 from "./Migrations/025_CoverOptimizeAttemptedAndPartialIndexes.ts";
import Migration0029 from "./Migrations/029_UpgraderAndCoverIndexes.ts";
import Migration0030 from "./Migrations/030_NormalizeArtistCredits.ts";
import Migration0034 from "./Migrations/034_PlayEventUserPlayedAtIndex.ts";
import Migration0036 from "./Migrations/036_CatalogArtistRevision.ts";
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

          const manifestIds = Migrations.migrationManifest.map(([id]) => id);
          expect(manifestIds).toEqual([...manifestIds].sort((a, b) => a - b));
          expect(new Set(manifestIds).size).toBe(manifestIds.length);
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
            'idx_lyrics_cache_missing_text',
            'idx_tracks_lower_artist',
            'idx_track_artists_lower_artist',
            'idx_artist_summary_lower_artist'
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
            "idx_tracks_lower_artist",
            "idx_track_artists_lower_artist",
            "idx_artist_summary_lower_artist",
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

  it.effect(
    "applies migration 25 idempotently on top of migration 24 and uses all partial indexes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-m25-test-" });
        const dbPath = path.join(dir, "grace.sqlite");

        const sqliteLayer = Sqlite.makeLayer(bunDriver, {
          filename: dbPath,
          backgroundMaintenance: false,
        }).pipe(Layer.provide(baseLayer));

        yield* Effect.gen(function* () {
          const writer = yield* SqlClient.SqlClient;

          const applied = yield* writer<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name
          FROM effect_sql_migrations
          WHERE migration_id IN (24, 25)
          ORDER BY migration_id ASC
        `;
          expect(applied.map((row) => [row.migration_id, row.name])).toEqual([
            [24, "ArtistAlbumMetadataCache"],
            [25, "CoverOptimizeAttemptedAndPartialIndexes"],
          ]);

          // Re-running migration 25 directly must be idempotent.
          yield* Migration0025;

          const coverCols = yield* writer<{ readonly name: string }>`PRAGMA table_info(covers)`;
          expect(coverCols.filter((col) => col.name === "optimize_attempted")).toHaveLength(1);

          const expectedIndexes = [
            "idx_lyrics_cache_legacy_json",
            "idx_covers_legacy_blob",
            "idx_tracks_virtual_youtube_cov",
            "idx_tracks_cover_propagate",
            "idx_covers_optimizable_size",
          ] as const;

          const created = yield* writer<{ readonly name: string }>`
          SELECT name FROM sqlite_schema
          WHERE type = 'index' AND name IN (
            'idx_lyrics_cache_legacy_json',
            'idx_covers_legacy_blob',
            'idx_tracks_virtual_youtube_cov',
            'idx_tracks_cover_propagate',
            'idx_covers_optimizable_size'
          )
        `;
          expect(new Set(created.map((row) => row.name))).toEqual(new Set(expectedIndexes));

          const plans = {
            idx_lyrics_cache_legacy_json: yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT track_id, document_json
            FROM lyrics_cache
            WHERE document_zblob IS NULL AND length(document_json) > 0
            LIMIT 100
          `,
            idx_covers_legacy_blob: yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT hash, mime_type, data, size_bytes
            FROM covers
            WHERE length(data) > 0
            LIMIT 50
          `,
            idx_tracks_virtual_youtube_cov: yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT id, title, artist, album, duration_ms
            FROM tracks
            WHERE id LIKE 'od_%' AND file_path LIKE 'youtube://%'
            ORDER BY id
          `,
            idx_tracks_cover_propagate: yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT
              t.id,
              CASE
                WHEN LOWER(TRIM(t.album)) IN ('', 'unknown album', 'singles', 'single') THEN NULL
                ELSE a.cover_hash
              END AS target_cover_hash
            FROM tracks t
            LEFT JOIN album_summary a ON a.artist = t.artist AND a.album = t.album
            WHERE (t.cover_hash IS NULL OR t.cover_inherited = 1)
              AND t.cover_hash IS NOT (
                CASE
                  WHEN LOWER(TRIM(t.album)) IN ('', 'unknown album', 'singles', 'single') THEN NULL
                  ELSE a.cover_hash
                END
              )
            ORDER BY t.id ASC
          `,
            idx_covers_optimizable_size: yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT hash FROM covers
            WHERE mime_type NOT IN ('image/webp', 'image/avif')
              AND size_bytes > 1024
              AND optimize_attempted = 0
            ORDER BY size_bytes DESC, hash ASC
            LIMIT 250
          `,
          };

          for (const indexName of expectedIndexes) {
            const detail = plans[indexName].map((row) => row.detail).join("\n");
            expect(detail, `${indexName} plan:\n${detail}`).toContain(indexName);
          }
        }).pipe(Effect.provide(sqliteLayer));
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "migration 028 installs artist lookup indexes used by EXPLAIN QUERY PLAN with ANALYZE",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-artist-idx-test-" });
        const dbPath = path.join(dir, "grace.sqlite");

        const sqliteLayer = Sqlite.makeLayer(bunDriver, {
          filename: dbPath,
          backgroundMaintenance: false,
        }).pipe(Layer.provide(baseLayer));

        yield* Effect.gen(function* () {
          const writer = yield* SqlClient.SqlClient;
          for (let i = 0; i < 40; i++) {
            const id = `trk_idx_${i}`;
            const artist = `Artist ${i}`;
            yield* writer`
              INSERT INTO tracks (
                id, title, artist, artists_json, album, duration_ms, size_bytes, codec,
                has_lyrics, file_path, updated_at_ms
              ) VALUES (
                ${id}, ${`Track ${i}`}, ${artist}, ${JSON.stringify([artist])}, ${`Album ${i}`},
                180000, 1000000, 'flac', 0, ${`idx/${i}.flac`}, ${i}
              )
            `;
            yield* writer`
              INSERT INTO track_artists (track_id, artist, position)
              VALUES (${id}, ${artist}, 0)
            `;
            yield* writer`
              INSERT INTO artist_summary (artist, album_count, track_count, cover_hash)
              VALUES (${artist}, 1, 1, NULL)
            `;
          }
          yield* writer`ANALYZE`;

          const tracksByArtistPlan = yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT id FROM (
              SELECT id AS matched_id FROM tracks WHERE LOWER(artist) = 'artist 7'
              UNION
              SELECT track_id AS matched_id FROM track_artists WHERE LOWER(artist) = 'artist 7'
            ) matched
            CROSS JOIN tracks ON tracks.id = matched.matched_id
            ORDER BY album ASC, disc_number ASC, track_number ASC, title ASC
          `;
          const tracksByArtistText = tracksByArtistPlan.map((row) => row.detail).join("\n");
          expect(tracksByArtistText).toContain("idx_tracks_lower_artist");
          expect(tracksByArtistText).toContain("idx_track_artists_lower_artist");
          expect(tracksByArtistText).not.toContain("SCAN tracks");

          const existingArtistsPlan = yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT DISTINCT LOWER(artist) AS lower_name
            FROM artist_summary
            WHERE LOWER(artist) IN ('artist 7', 'artist 19')
          `;
          const existingArtistsText = existingArtistsPlan.map((row) => row.detail).join("\n");
          expect(existingArtistsText).toContain("idx_artist_summary_lower_artist");
          expect(existingArtistsText).not.toContain("SCAN artist_summary");
        }).pipe(Effect.provide(sqliteLayer));
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "applies migration 29 idempotently and EXPLAIN QUERY PLAN uses all 6 upgrader and cover indexes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-m29-test-" });
        const dbPath = path.join(dir, "grace.sqlite");

        const sqliteLayer = Sqlite.makeLayer(bunDriver, {
          filename: dbPath,
          backgroundMaintenance: false,
        }).pipe(Layer.provide(baseLayer));

        yield* Effect.gen(function* () {
          const writer = yield* SqlClient.SqlClient;

          const applied = yield* writer<{ readonly migration_id: number; readonly name: string }>`
            SELECT migration_id, name
            FROM effect_sql_migrations
            WHERE migration_id = 29
          `;
          expect(applied.map((row) => [row.migration_id, row.name])).toEqual([
            [29, "UpgraderAndCoverIndexes"],
          ]);

          // Re-running migration 29 directly must be idempotent.
          yield* Migration0029;

          const expectedIndexes = [
            "idx_favorite_tracks_track_created",
            "idx_play_events_track_played",
            "idx_tracks_lossy_local_album",
            "idx_covers_missing_dimensions",
            "idx_covers_low_res",
            "idx_cover_upgrade_state_upgraded",
          ] as const;

          const created = yield* writer<{ readonly name: string }>`
            SELECT name FROM sqlite_schema
            WHERE type = 'index' AND name IN (
              'idx_favorite_tracks_track_created',
              'idx_play_events_track_played',
              'idx_tracks_lossy_local_album',
              'idx_covers_missing_dimensions',
              'idx_covers_low_res',
              'idx_cover_upgrade_state_upgraded'
            )
          `;
          expect(new Set(created.map((row) => row.name))).toEqual(new Set(expectedIndexes));

          // Seed enough skewed rows that ANALYZE chooses each partial/covering index realistically.
          yield* writer`INSERT INTO users (id, username, display_name, role, created_at_ms) VALUES ('u1', 'danie', 'Daniel', 'admin', 1)`;
          yield* writer.withTransaction(
            Effect.gen(function* () {
              for (let i = 0; i < 40; i++) {
                const hash = `c_${i}`;
                const isLow = i < 4;
                const isMissing = i >= 4 && i < 8;
                yield* writer`
                  INSERT INTO covers (hash, mime_type, data, size_bytes, width, height)
                  VALUES (${hash}, 'image/png', ${new Uint8Array(0)}, 100, ${isMissing ? null : isLow ? 300 : 1000}, ${isMissing ? null : isLow ? 300 : 1000})
                `;
              }
              for (let i = 0; i < 80; i++) {
                const id = i < 3 ? `od_${i}` : `trk_${i}`;
                const filePath = i < 3 ? `youtube://v_${i}` : `m/${id}.flac`;
                const codec = i >= 3 && i < 8 ? "mp3" : i < 3 ? "opus" : "flac";
                yield* writer`
                  INSERT INTO tracks (id, title, artist, album, duration_ms, size_bytes, codec, has_lyrics, file_path, cover_hash, updated_at_ms)
                  VALUES (${id}, 'T', ${`A_${i % 10}`}, ${`Al_${i % 20}`}, 180000, 1000, ${codec}, 0, ${filePath}, ${`c_${i % 40}`}, ${1000 + i})
                `;
              }
              for (let i = 0; i < 20; i++) {
                yield* writer`INSERT INTO favorite_tracks (user_id, track_id, created_at_ms) VALUES ('u1', ${`trk_${i + 10}`}, ${1000 + i})`;
              }
              for (let i = 0; i < 120; i++) {
                yield* writer`
                  INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at_ms)
                  VALUES ('u1', ${i % 10 === 0 ? null : `trk_${(i % 40) + 10}`}, 'T', 'A', 'Al', 180000, ${1000 + i})
                `;
              }
              for (let i = 0; i < 20; i++) {
                yield* writer`
                  INSERT INTO cover_upgrade_state (track_id, status, attempt_count, last_attempted_at, upgraded_at)
                  VALUES (${`trk_${i + 10}`}, ${i < 5 ? "upgraded" : "no_match"}, 1, 1000, ${i < 5 ? 1000 : null})
                `;
              }
            }),
          );
          yield* writer`ANALYZE`;

          const now = 1_750_000_000_000;
          const sweepOnDemandPlan = (yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            WITH candidates AS MATERIALIZED (
              SELECT
                t.id,
                t.updated_at_ms,
                s.track_id AS state_track_id,
                s.last_attempted_at,
                (SELECT MAX(f.created_at_ms) FROM favorite_tracks f WHERE f.track_id = t.id) AS fav_at,
                (SELECT MAX(pe.played_at_ms) FROM play_events pe WHERE pe.track_id = t.id AND pe.track_id IS NOT NULL) AS played_at
              FROM tracks t
              LEFT JOIN track_upgrade_state s ON s.track_id = t.id
              WHERE t.id LIKE 'od_%'
                AND t.file_path LIKE 'youtube://%'
                AND (s.track_id IS NULL OR (s.status <> 'upgraded' AND s.next_retry_at <= ${now}))
            )
            SELECT id
            FROM candidates
            ORDER BY
              CASE WHEN fav_at IS NOT NULL THEN 0 ELSE 1 END ASC,
              CASE WHEN played_at IS NOT NULL THEN 0 ELSE 1 END ASC,
              CASE WHEN state_track_id IS NULL THEN 0 ELSE 1 END ASC,
              COALESCE(played_at, 0) DESC,
              COALESCE(fav_at, 0) DESC,
              COALESCE(last_attempted_at, 0) ASC,
              updated_at_ms DESC,
              id ASC
            LIMIT 25
          `)
            .map((row) => row.detail)
            .join("\n");
          expect(sweepOnDemandPlan).toContain("MATERIALIZE candidates");
          expect(sweepOnDemandPlan).toContain("CORRELATED SCALAR SUBQUERY");
          expect(sweepOnDemandPlan).toContain("idx_favorite_tracks_track_created");
          expect(sweepOnDemandPlan).toContain("idx_play_events_track_played");

          const sweepAlbumsPlan = (yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            WITH eligible AS (
              SELECT artist, album, json_array(artist, album) AS album_key, MIN(updated_at_ms) AS oldest
              FROM tracks
              WHERE file_path NOT LIKE '%://%' AND codec NOT IN ('flac', 'wav', 'alac')
              GROUP BY artist, album
            )
            SELECT e.artist, e.album, e.album_key FROM eligible e
            LEFT JOIN album_upgrade_state s ON s.album_key = e.album_key
            WHERE s.status IS NULL OR (s.status <> 'upgraded' AND
              (s.last_attempted_at IS NULL OR s.last_attempted_at <= ${now - 6 * 60 * 60_000}))
            ORDER BY s.last_attempted_at ASC, e.oldest ASC, e.album_key ASC
            LIMIT 1
          `)
            .map((row) => row.detail)
            .join("\n");
          expect(sweepAlbumsPlan).toContain("idx_tracks_lossy_local_album");

          const backfillPlan = (yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT hash, mime_type, length(data) AS data_len, substr(data, 1, 16384) AS header
            FROM covers
            WHERE width IS NULL OR height IS NULL
            LIMIT 2000
          `)
            .map((row) => row.detail)
            .join("\n");
          expect(backfillPlan).toContain("idx_covers_missing_dimensions");

          const lowResPlan = (yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT COUNT(*) AS count
            FROM tracks t
            JOIN covers c ON c.hash = t.cover_hash
            WHERE c.width > 0 AND c.height > 0
              AND (c.width < ${600} OR c.height < ${600})
          `)
            .map((row) => row.detail)
            .join("\n");
          expect(lowResPlan).toContain("idx_covers_low_res");

          const upgradedPlan = (yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT COUNT(*) AS count
            FROM cover_upgrade_state
            WHERE status = 'upgraded'
          `)
            .map((row) => row.detail)
            .join("\n");
          expect(upgradedPlan).toContain("idx_cover_upgrade_state_upgraded");
        }).pipe(Effect.provide(sqliteLayer));
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "migration 30 splits known collaboration credits and preserves compound band names",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-m30-test-" });
        const dbPath = path.join(dir, "grace.sqlite");
        const sqliteLayer = Sqlite.makeLayer(bunDriver, {
          filename: dbPath,
          backgroundMaintenance: false,
        }).pipe(Layer.provide(baseLayer));

        yield* Effect.gen(function* () {
          const writer = yield* SqlClient.SqlClient;
          yield* writer`
            INSERT INTO tracks (
              id, title, artist, artists_json, album, duration_ms, size_bytes, codec,
              has_lyrics, file_path, updated_at_ms
            ) VALUES
              ('t_known_a', 'A', 'tlinh', '["tlinh"]', 'Album', 1000, 100, 'flac', 0, 'a.flac', 1),
              ('t_known_b', 'B', '2pillz', '["2pillz"]', 'Album', 1000, 100, 'flac', 0, 'b.flac', 1),
              ('t_collab', 'C', 'tlinh & 2pillz', '["tlinh & 2pillz"]', 'Album', 1000, 100, 'flac', 0, 'c.flac', 1),
              ('t_band', 'D', 'Selena Gomez & The Scene', '["Selena Gomez & The Scene"]', 'Album', 1000, 100, 'flac', 0, 'd.flac', 1)
          `;
          yield* writer`
            INSERT INTO track_artists (track_id, artist, position) VALUES
              ('t_known_a', 'tlinh', 0),
              ('t_known_b', '2pillz', 0),
              ('t_collab', 'tlinh & 2pillz', 0),
              ('t_band', 'Selena Gomez & The Scene', 0)
          `;
          yield* writer`
            INSERT INTO artist_summary (artist, album_count, track_count, cover_hash) VALUES
              ('tlinh', 1, 1, NULL),
              ('2pillz', 1, 1, NULL),
              ('tlinh & 2pillz', 1, 1, NULL),
              ('Selena Gomez & The Scene', 1, 1, NULL)
          `;

          yield* Migration0030;

          const collab = yield* writer<{ readonly artist: string; readonly artists_json: string }>`
            SELECT artist, artists_json FROM tracks WHERE id = 't_collab'
          `;
          expect(collab).toEqual([{ artist: "tlinh, 2pillz", artists_json: '["tlinh","2pillz"]' }]);
          const collaborators = yield* writer<{ readonly artist: string }>`
            SELECT artist FROM track_artists WHERE track_id = 't_collab' ORDER BY position
          `;
          expect(collaborators.map((row) => row.artist)).toEqual(["tlinh", "2pillz"]);

          const band = yield* writer<{ readonly artist: string }>`
            SELECT artist FROM tracks WHERE id = 't_band'
          `;
          expect(band[0]?.artist).toBe("Selena Gomez & The Scene");

          const summaries = yield* writer<{
            readonly artist: string;
            readonly track_count: number;
          }>`
            SELECT artist, track_count FROM artist_summary ORDER BY artist
          `;
          expect(summaries).toContainEqual({ artist: "tlinh", track_count: 2 });
          expect(summaries).toContainEqual({ artist: "2pillz", track_count: 2 });
          expect(summaries.some((row) => row.artist === "tlinh & 2pillz")).toBe(false);
          expect(summaries).toContainEqual({ artist: "Selena Gomez & The Scene", track_count: 1 });
        }).pipe(Effect.provide(sqliteLayer));
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "migration 30 skips unchanged credits, batches changed rows, and preserves exact summaries",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-m30-idempotent-" });
        const dbPath = path.join(dir, "grace.sqlite");
        const sqliteLayer = Sqlite.makeLayer(bunDriver, {
          filename: dbPath,
          backgroundMaintenance: false,
        }).pipe(Layer.provide(baseLayer));

        yield* Effect.gen(function* () {
          const writer = yield* SqlClient.SqlClient;
          yield* writer`
            INSERT INTO tracks (
              id, title, artist, artists_json, album, duration_ms, size_bytes, codec,
              has_lyrics, file_path, updated_at_ms, cover_hash
            ) VALUES
              ('t_known_a', 'A', 'tlinh', '["tlinh"]', 'A', 1000, 100, 'flac', 0, 'a.flac', 1, 'c1'),
              ('t_known_b', 'B', '2pillz', '["2pillz"]', 'B', 2000, 100, 'flac', 0, 'b.flac', 1, 'c2'),
              ('t_collab', 'C', 'tlinh & 2pillz', '["tlinh & 2pillz"]', 'C', 3000, 100, 'flac', 0, 'c.flac', 1, 'c3'),
              ('t_band', 'D', 'Selena Gomez & The Scene', '["Selena Gomez & The Scene"]', 'D', 4000, 100, 'flac', 0, 'd.flac', 1, NULL),
              ('t_already_split', 'E', 'tlinh, 2pillz', '["tlinh","2pillz"]', 'E', 5000, 100, 'flac', 0, 'e.flac', 1, 'c5'),
              ('t_single', 'F', 'Solo', '["Solo"]', 'F', 6000, 100, 'flac', 0, 'f.flac', 1, 'c6')
          `;
          yield* writer`
            INSERT INTO track_artists (track_id, artist, position) VALUES
              ('t_known_a', 'tlinh', 0),
              ('t_known_b', '2pillz', 0),
              ('t_collab', 'tlinh & 2pillz', 0),
              ('t_band', 'Selena Gomez & The Scene', 0),
              ('t_already_split', 'tlinh', 0),
              ('t_already_split', '2pillz', 1),
              ('t_single', 'Solo', 0)
          `;

          yield* Migration0030;

          const trackRows = yield* writer<{
            readonly id: string;
            readonly artist: string;
            readonly artists_json: string | null;
          }>`
            SELECT id, artist, artists_json FROM tracks ORDER BY id
          `;
          expect(trackRows).toEqual([
            { id: "t_already_split", artist: "tlinh, 2pillz", artists_json: '["tlinh","2pillz"]' },
            {
              id: "t_band",
              artist: "Selena Gomez & The Scene",
              artists_json: '["Selena Gomez & The Scene"]',
            },
            { id: "t_collab", artist: "tlinh, 2pillz", artists_json: '["tlinh","2pillz"]' },
            { id: "t_known_a", artist: "tlinh", artists_json: '["tlinh"]' },
            { id: "t_known_b", artist: "2pillz", artists_json: '["2pillz"]' },
            { id: "t_single", artist: "Solo", artists_json: '["Solo"]' },
          ]);
          const trackArtistRows = yield* writer<{
            readonly track_id: string;
            readonly artist: string;
            readonly position: number;
          }>`
            SELECT track_id, artist, position
            FROM track_artists
            ORDER BY track_id, position
          `;
          expect(trackArtistRows).toEqual([
            { track_id: "t_already_split", artist: "tlinh", position: 0 },
            { track_id: "t_already_split", artist: "2pillz", position: 1 },
            { track_id: "t_band", artist: "Selena Gomez & The Scene", position: 0 },
            { track_id: "t_collab", artist: "tlinh", position: 0 },
            { track_id: "t_collab", artist: "2pillz", position: 1 },
            { track_id: "t_known_a", artist: "tlinh", position: 0 },
            { track_id: "t_known_b", artist: "2pillz", position: 0 },
            { track_id: "t_single", artist: "Solo", position: 0 },
          ]);
          const albumSummary = yield* writer<{
            readonly artist: string;
            readonly album: string;
            readonly track_count: number;
            readonly duration_ms: number;
            readonly cover_hash: string | null;
          }>`
            SELECT artist, album, track_count, duration_ms, cover_hash
            FROM album_summary
            ORDER BY artist, album
          `;
          expect(albumSummary).toEqual([
            { artist: "2pillz", album: "B", track_count: 1, duration_ms: 2000, cover_hash: "c2" },
            {
              artist: "Selena Gomez & The Scene",
              album: "D",
              track_count: 1,
              duration_ms: 4000,
              cover_hash: null,
            },
            { artist: "Solo", album: "F", track_count: 1, duration_ms: 6000, cover_hash: "c6" },
            { artist: "tlinh", album: "A", track_count: 1, duration_ms: 1000, cover_hash: "c1" },
            {
              artist: "tlinh, 2pillz",
              album: "C",
              track_count: 1,
              duration_ms: 3000,
              cover_hash: "c3",
            },
            {
              artist: "tlinh, 2pillz",
              album: "E",
              track_count: 1,
              duration_ms: 5000,
              cover_hash: "c5",
            },
          ]);
          const artistSummary = yield* writer<{
            readonly artist: string;
            readonly album_count: number;
            readonly track_count: number;
            readonly cover_hash: string | null;
          }>`
            SELECT artist, album_count, track_count, cover_hash
            FROM artist_summary
            ORDER BY artist
          `;
          expect(artistSummary).toEqual([
            { artist: "2pillz", album_count: 3, track_count: 3, cover_hash: "c2" },
            {
              artist: "Selena Gomez & The Scene",
              album_count: 1,
              track_count: 1,
              cover_hash: null,
            },
            { artist: "Solo", album_count: 1, track_count: 1, cover_hash: "c6" },
            { artist: "tlinh", album_count: 3, track_count: 3, cover_hash: "c1" },
          ]);
          const syncEvents = yield* writer<{ readonly entity_id: string }>`
            SELECT entity_id FROM sync_events WHERE event_tag = 'TrackUpserted'
          `;
          expect(syncEvents).toEqual([{ entity_id: "t_collab" }]);

          yield* Migration0030;
          const tracksAfterRerun = yield* writer<{
            readonly id: string;
            readonly artist: string;
            readonly artists_json: string | null;
          }>`
            SELECT id, artist, artists_json FROM tracks ORDER BY id
          `;
          expect(tracksAfterRerun).toEqual(trackRows);
          const trackArtistsAfterRerun = yield* writer<{
            readonly track_id: string;
            readonly artist: string;
            readonly position: number;
          }>`
            SELECT track_id, artist, position
            FROM track_artists
            ORDER BY track_id, position
          `;
          expect(trackArtistsAfterRerun).toEqual(trackArtistRows);
          const albumSummaryAfterRerun = yield* writer<{
            readonly artist: string;
            readonly album: string;
            readonly track_count: number;
            readonly duration_ms: number;
            readonly cover_hash: string | null;
          }>`
            SELECT artist, album, track_count, duration_ms, cover_hash
            FROM album_summary
            ORDER BY artist, album
          `;
          expect(albumSummaryAfterRerun).toEqual(albumSummary);
          const artistSummaryAfterRerun = yield* writer<{
            readonly artist: string;
            readonly album_count: number;
            readonly track_count: number;
            readonly cover_hash: string | null;
          }>`
            SELECT artist, album_count, track_count, cover_hash
            FROM artist_summary
            ORDER BY artist
          `;
          expect(artistSummaryAfterRerun).toEqual(artistSummary);
          const syncEventsAfterRerun = yield* writer<{ readonly entity_id: string }>`
            SELECT entity_id FROM sync_events WHERE event_tag = 'TrackUpserted'
          `;
          expect(syncEventsAfterRerun).toEqual(syncEvents);
        }).pipe(Effect.provide(sqliteLayer));
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "applies migration 34 idempotently and priors queries use idx_play_events_user_played_at_id",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-m34-test-" });
        const dbPath = path.join(dir, "grace.sqlite");
        const sqliteLayer = Sqlite.makeLayer(bunDriver, {
          filename: dbPath,
          backgroundMaintenance: false,
        }).pipe(Layer.provide(baseLayer));

        yield* Effect.gen(function* () {
          const writer = yield* SqlClient.SqlClient;
          const applied = yield* writer<{ readonly migration_id: number; readonly name: string }>`
            SELECT migration_id, name
            FROM effect_sql_migrations
            WHERE migration_id = 34
          `;
          expect(applied.map((row) => [row.migration_id, row.name])).toEqual([
            [34, "PlayEventUserPlayedAtIndex"],
          ]);

          yield* Migration0034;

          const created = yield* writer<{
            readonly name: string;
            readonly sql: string;
          }>`
            SELECT name, sql FROM sqlite_schema
            WHERE type = 'index' AND name = 'idx_play_events_user_played_at_id'
          `;
          expect(created.map((row) => row.name)).toEqual(["idx_play_events_user_played_at_id"]);
          expect(created[0]?.sql).toContain("WHERE played_at_ms > 0");

          yield* writer`
            INSERT INTO users (id, username, display_name, role, created_at_ms)
            VALUES ('user_m34', 'm34', 'M34', 'member', 1)
          `;
          yield* writer`
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 100)
            INSERT INTO play_events (
              user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
            )
            SELECT 'user_m34', NULL, 'Title', 'Artist', 'Album', 1000, 1000 + n, 0, 'grace'
            FROM seq
          `;
          yield* writer`ANALYZE`;

          const fullPlan = yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT p.id, p.track_id, p.artist, p.played_at_ms
            FROM play_events p
            WHERE p.user_id = ${"user_m34"} AND p.played_at_ms > 0
            ORDER BY p.played_at_ms ASC, p.id ASC
          `;
          const fullDetails = fullPlan.map((row) => row.detail).join("\n");
          expect(fullDetails).toContain("SEARCH p USING INDEX idx_play_events_user_played_at_id");
          expect(fullDetails).not.toContain("USE TEMP B-TREE");
          expect(fullDetails).not.toContain("idx_play_events_user_played_at (");

          const deltaPlan = yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT p.id, p.track_id, p.artist, p.played_at_ms
            FROM play_events p NOT INDEXED
            WHERE p.user_id = ${"user_m34"} AND p.id > ${1} AND p.played_at_ms > 0
            ORDER BY p.id ASC
          `;
          const deltaDetails = deltaPlan.map((row) => row.detail).join("\n");
          expect(deltaDetails).toContain("INTEGER PRIMARY KEY");
          expect(deltaDetails).not.toContain("idx_play_events_user_played_at_id");
          expect(deltaDetails).not.toContain("USE TEMP B-TREE");

          const parameterizedRangePlan = yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT p.id
            FROM play_events p
            WHERE p.user_id = ${"user_m34"} AND p.played_at_ms >= ${0}
          `;
          const parameterizedRangeDetails = parameterizedRangePlan
            .map((row) => row.detail)
            .join("\n");
          expect(parameterizedRangeDetails).not.toContain("idx_play_events_user_played_at_id");
        }).pipe(Effect.provide(sqliteLayer));
      }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("applies migration 36 idempotently and tracks triggers maintain catalog_revision", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-m36-test-" });
      const dbPath = path.join(dir, "grace.sqlite");
      const sqliteLayer = Sqlite.makeLayer(bunDriver, {
        filename: dbPath,
        backgroundMaintenance: false,
      }).pipe(Layer.provide(baseLayer));

      yield* Effect.gen(function* () {
        const writer = yield* SqlClient.SqlClient;
        const applied = yield* writer<{ readonly migration_id: number; readonly name: string }>`
            SELECT migration_id, name
            FROM effect_sql_migrations
            WHERE migration_id = 36
          `;
        expect(applied.map((row) => [row.migration_id, row.name])).toEqual([
          [36, "CatalogArtistRevision"],
        ]);

        yield* Migration0036;

        const tables = yield* writer<{ readonly name: string }>`
            SELECT name FROM sqlite_schema
            WHERE type = 'table' AND name = 'catalog_revision'
          `;
        expect(tables.map((row) => row.name)).toEqual(["catalog_revision"]);
        const triggers = yield* writer<{ readonly name: string }>`
            SELECT name FROM sqlite_schema
            WHERE type = 'trigger' AND name LIKE 'trg_tracks_catalog_revision_%'
            ORDER BY name ASC
          `;
        expect(triggers.map((row) => row.name)).toEqual([
          "trg_tracks_catalog_revision_delete",
          "trg_tracks_catalog_revision_insert",
          "trg_tracks_catalog_revision_update",
        ]);

        const readRevision = () =>
          writer<{ readonly revision: number }>`
              SELECT revision FROM catalog_revision WHERE id = 1
            `.pipe(Effect.map((rows) => rows[0]?.revision ?? -1));
        expect(yield* readRevision()).toBe(0);

        yield* writer`
            INSERT INTO tracks (
              id, title, artist, album, duration_ms, size_bytes, codec,
              has_lyrics, file_path, updated_at_ms
            ) VALUES ('trg_track', 'Title', 'Artist', 'Album', 1000, 100, 'flac', 0, 'trg.flac', 1)
          `;
        expect(yield* readRevision()).toBe(1);
        yield* writer`UPDATE tracks SET title = 'Title 2' WHERE id = 'trg_track'`;
        expect(yield* readRevision()).toBe(1);
        yield* writer`UPDATE tracks SET artist = 'Artist' WHERE id = 'trg_track'`;
        expect(yield* readRevision()).toBe(1);
        yield* writer`UPDATE tracks SET artist = 'Renamed' WHERE id = 'trg_track'`;
        expect(yield* readRevision()).toBe(2);
        yield* writer`UPDATE tracks SET id = 'trg_track_renamed' WHERE id = 'trg_track'`;
        expect(yield* readRevision()).toBe(3);

        yield* Migration0036;
        expect(yield* readRevision()).toBe(3);
        yield* writer`DELETE FROM tracks WHERE id = 'trg_track_renamed'`;
        expect(yield* readRevision()).toBe(4);
      }).pipe(Effect.provide(sqliteLayer));
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect("migration 30 updates collaboration credits across update chunk boundaries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-m30-chunks-" });
      const dbPath = path.join(dir, "grace.sqlite");
      const sqliteLayer = Sqlite.makeLayer(bunDriver, {
        filename: dbPath,
        backgroundMaintenance: false,
      }).pipe(Layer.provide(baseLayer));

      yield* Effect.gen(function* () {
        const writer = yield* SqlClient.SqlClient;
        yield* writer`
            INSERT INTO tracks (
              id, title, artist, artists_json, album, duration_ms, size_bytes, codec,
              has_lyrics, file_path, updated_at_ms
            ) VALUES
              ('t_known_a', 'A', 'tlinh', '["tlinh"]', 'A', 1000, 100, 'flac', 0, 'a.flac', 1),
              ('t_known_b', 'B', '2pillz', '["2pillz"]', 'B', 2000, 100, 'flac', 0, 'b.flac', 1)
          `;
        yield* writer`
            INSERT INTO track_artists (track_id, artist, position) VALUES
              ('t_known_a', 'tlinh', 0),
              ('t_known_b', '2pillz', 0)
          `;
        yield* writer`
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 450)
            INSERT INTO tracks (
              id, title, artist, artists_json, album, duration_ms, size_bytes, codec,
              has_lyrics, file_path, updated_at_ms
            )
            SELECT
              printf('t_collab_%03d', n), printf('C %03d', n), 'tlinh & 2pillz',
              '["tlinh & 2pillz"]', 'C', 3000, 100, 'flac', 0,
              printf('c_%03d.flac', n), 1
            FROM seq
          `;
        yield* writer`
            INSERT INTO track_artists (track_id, artist, position)
            SELECT id, artist, 0 FROM tracks WHERE id LIKE 't_collab_%'
          `;

        yield* Migration0030;

        const updated = yield* writer<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM tracks
            WHERE id LIKE 't_collab_%'
              AND artist = 'tlinh, 2pillz'
              AND artists_json = '["tlinh","2pillz"]'
          `;
        expect(updated[0]?.count).toBe(450);
        const indexed = yield* writer<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM track_artists
            WHERE track_id LIKE 't_collab_%'
          `;
        expect(indexed[0]?.count).toBe(900);
      }).pipe(Effect.provide(sqliteLayer));
    }).pipe(Effect.provide(baseLayer)),
  );

  it.effect(
    "upgrades pre-migration-35 cover tables idempotently with queue defaults and pending index",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-m35-test-" });
        const dbPath = path.join(dir, "grace.sqlite");
        const rawBytes = new Uint8Array(20_000).fill(0x5a);
        const openLayer = () =>
          Sqlite.makeLayer(bunDriver, {
            filename: dbPath,
            backgroundMaintenance: false,
          }).pipe(Layer.provide(baseLayer));

        yield* Effect.gen(function* () {
          const writer = yield* SqlClient.SqlClient;
          yield* writer`
            INSERT INTO covers (hash, mime_type, data, size_bytes, optimize_attempted, width, height)
            VALUES
              ('rawcover000000000000001', 'image/png', ${rawBytes}, ${rawBytes.byteLength}, 0, 1024, 1024),
              ('webpcover00000000000001', 'image/webp', ${rawBytes}, ${rawBytes.byteLength}, 0, 1024, 1024),
              ('exhaustedcover000000001', 'image/jpeg', ${rawBytes}, ${rawBytes.byteLength}, 1, 1024, 1024)
          `;
          yield* writer`DROP INDEX IF EXISTS idx_covers_optimize_pending`;
          yield* writer`ALTER TABLE covers DROP COLUMN optimize_attempts`;
          yield* writer`ALTER TABLE covers DROP COLUMN optimize_next_attempt_at`;
          yield* writer`ALTER TABLE covers DROP COLUMN content_version`;
          yield* writer`DELETE FROM effect_sql_migrations WHERE migration_id >= 35`;
          const legacyColumns = yield* writer<{ readonly name: string }>`PRAGMA table_info(covers)`;
          expect(legacyColumns.some((column) => column.name === "content_version")).toBe(false);
        }).pipe(Effect.provide(openLayer()));

        yield* Effect.gen(function* () {
          const writer = yield* SqlClient.SqlClient;
          const columns = yield* writer<{
            readonly name: string;
            readonly notnull: number;
            readonly dflt_value: string | null;
          }>`PRAGMA table_info(covers)`;
          for (const columnName of [
            "optimize_attempts",
            "optimize_next_attempt_at",
            "content_version",
          ]) {
            const matching = columns.filter((column) => column.name === columnName);
            expect(matching).toHaveLength(1);
            expect(matching[0]?.notnull).toBe(1);
            expect(matching[0]?.dflt_value).toBe("0");
          }
          const queuedRows = yield* writer<{
            readonly hash: string;
            readonly optimize_attempts: number;
            readonly optimize_next_attempt_at: number;
            readonly content_version: number;
          }>`
            SELECT hash, optimize_attempts, optimize_next_attempt_at, content_version
            FROM covers
            ORDER BY hash ASC
          `;
          expect(queuedRows).toHaveLength(3);
          for (const row of queuedRows) {
            expect(row.optimize_attempts).toBe(0);
            expect(row.optimize_next_attempt_at).toBe(0);
            expect(row.content_version).toBe(0);
          }
          const indexRows = yield* writer<{ readonly name: string }>`
            SELECT name FROM sqlite_schema
            WHERE type = 'index' AND name = 'idx_covers_optimize_pending'
          `;
          expect(indexRows).toHaveLength(1);

          yield* Migration0035;
          yield* Migration0035;
          const columnsAfterRerun = yield* writer<{ readonly name: string }>`
            PRAGMA table_info(covers)
          `;
          for (const columnName of [
            "optimize_attempts",
            "optimize_next_attempt_at",
            "content_version",
          ]) {
            expect(columnsAfterRerun.filter((column) => column.name === columnName)).toHaveLength(
              1,
            );
          }
          const pending = yield* writer<{ readonly hash: string }>`
            SELECT hash FROM covers
            WHERE LOWER(TRIM(mime_type)) NOT IN ('image/webp', 'image/avif')
              AND size_bytes > 1024
              AND optimize_attempted = 0
              AND optimize_attempts >= 0
              AND optimize_attempts < 3
              AND optimize_next_attempt_at <= 0
            ORDER BY size_bytes DESC, hash ASC
            LIMIT 10
          `;
          expect(pending.map((row) => row.hash)).toEqual(["rawcover000000000000001"]);
          const plan = yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT hash FROM covers
            WHERE LOWER(TRIM(mime_type)) NOT IN ('image/webp', 'image/avif')
              AND size_bytes > 1024
              AND optimize_attempted = 0
              AND optimize_attempts >= 0
              AND optimize_attempts < 3
              AND optimize_next_attempt_at <= 0
            ORDER BY size_bytes DESC, hash ASC
            LIMIT 10
          `;
          expect(plan.map((row) => row.detail).join("\n")).toContain("idx_covers_optimize_pending");
        }).pipe(Effect.provide(openLayer()));

        yield* Effect.gen(function* () {
          const writer = yield* SqlClient.SqlClient;
          yield* writer`DROP INDEX IF EXISTS idx_covers_optimize_pending`;
          yield* writer`ALTER TABLE covers DROP COLUMN content_version`;
          yield* writer`DELETE FROM effect_sql_migrations WHERE migration_id >= 35`;
        }).pipe(Effect.provide(openLayer()));

        yield* Effect.gen(function* () {
          const writer = yield* SqlClient.SqlClient;
          const columns = yield* writer<{ readonly name: string }>`PRAGMA table_info(covers)`;
          expect(columns.filter((column) => column.name === "content_version")).toHaveLength(1);
          expect(columns.filter((column) => column.name === "optimize_attempts")).toHaveLength(1);
          expect(
            columns.filter((column) => column.name === "optimize_next_attempt_at"),
          ).toHaveLength(1);
          const indexRows = yield* writer<{ readonly name: string }>`
            SELECT name FROM sqlite_schema
            WHERE type = 'index' AND name = 'idx_covers_optimize_pending'
          `;
          expect(indexRows).toHaveLength(1);
        }).pipe(Effect.provide(openLayer()));
      }).pipe(Effect.provide(baseLayer)),
  );
});

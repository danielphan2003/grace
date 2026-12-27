import * as BunServices from "@effect/platform-bun/BunServices";
import { ListeningStatsResponse, Track, TrackId } from "@grace/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import { bunSqliteDriver, makeTestConfigLayer, testServicesLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as LibraryStore from "./LibraryStore.ts";

const DAY_MS = 86_400_000;
const BASE_TS = 1_796_880_000_000;
const RANGES = ["7d", "30d", "90d", "365d", "all"] as const;
const TZ_OFFSETS = [0, 420, -300] as const;

const decodeStats = Schema.decodeUnknownEffect(ListeningStatsResponse);

const makeTrack = (id: string, overrides: Partial<Parameters<typeof Track.make>[0]> = {}): Track =>
  Track.make({
    id: TrackId.make(id),
    title: `Track ${id}`,
    artist: "Erid Ensemble",
    album: "Tau Ceti Sessions",
    trackNumber: 1,
    discNumber: 1,
    durationMs: 210_000,
    sizeBytes: 12_000_000,
    codec: "flac",
    hasLyrics: false,
    coverHash: "cov_stats_shared",
    updatedAtMs: BASE_TS,
    audioUpdatedAtMs: BASE_TS,
    ...overrides,
  });

const makeSpySqlClient = (base: SqlClient.SqlClient, queries: string[]): SqlClient.SqlClient => {
  const recordTemplate = (strings: TemplateStringsArray) => {
    queries.push(strings.join("?").replace(/\s+/gu, " ").trim());
  };
  return new Proxy(base, {
    apply(target, thisArg, argArray) {
      if (Array.isArray(argArray[0]) && "raw" in argArray[0]) {
        recordTemplate(argArray[0] as TemplateStringsArray);
      }
      return Reflect.apply(target, thisArg, argArray);
    },
    get(target, prop, receiver) {
      if (prop === "unsafe") {
        return (sql: string, params?: ReadonlyArray<unknown>) => {
          queries.push(sql.replace(/\s+/gu, " ").trim());
          return target.unsafe(sql, params as ReadonlyArray<never>);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
};

const makeSpiedStoreLayer = (queries: string[]) => {
  const baseSqlite = Sqlite.makeLayer(bunSqliteDriver, {
    filename: ":memory:",
    backgroundMaintenance: false,
  });
  const spySqlite = Layer.effectContext(
    Effect.gen(function* () {
      const baseWriter = yield* SqlClient.SqlClient;
      const baseReader = yield* Sqlite.ReadOnlySql;
      return Context.empty().pipe(
        Context.add(SqlClient.SqlClient, makeSpySqlClient(baseWriter, queries)),
        Context.add(Sqlite.ReadOnlySql, makeSpySqlClient(baseReader, queries)),
      );
    }),
  ).pipe(Layer.provide(baseSqlite));

  return LibraryStore.layer.pipe(
    Layer.provideMerge(spySqlite),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(makeTestConfigLayer()),
    Layer.provideMerge(BunServices.layer),
  );
};

const countMatching = (queries: ReadonlyArray<string>, needle: string): number =>
  queries.filter((query) => query.includes(needle)).length;

const FULL_SCAN_NEEDLE = "FROM play_events p WHERE p.user_id = ? AND p.played_at_ms >= ?";
const DELTA_SCAN_NEEDLE = "FROM play_events p NOT INDEXED WHERE p.user_id = ? AND p.id > ?";

describe("@grace/server/library/ListeningStatsIncremental", () => {
  it.effect(
    "incremental accumulator matches fresh full rebuilds across ranges, timezones, boundaries, batches, and ties",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "stats-inc-parity",
          displayName: "Stats Incremental Parity",
          role: "member",
        });
        yield* TestClock.setTime(BASE_TS);

        const probe = makeTrack("trk_inc_probe", { title: "Probe", artist: "Probe Artist" });
        const trackA = makeTrack("trk_inc_a", {
          title: "Tie Song",
          artist: "Alpha",
          album: "Shared Album",
          durationMs: 180_000,
        });
        const trackB = makeTrack("trk_inc_b", {
          title: "Tie Song",
          artist: "Beta",
          album: "Shared Album",
          durationMs: 180_000,
        });
        const trackC = makeTrack("trk_inc_c", {
          title: "Gamma",
          artist: "Alpha",
          album: "Second Album",
          durationMs: 120_000,
        });
        const trackD = makeTrack("trk_inc_d", {
          title: "Delta",
          artist: "Delta Artist",
          album: "Delta Album",
          durationMs: 240_000,
        });
        for (const [track, filePath] of [
          [probe, "inc/probe.flac"],
          [trackA, "inc/a.flac"],
          [trackB, "inc/b.flac"],
          [trackC, "inc/c.flac"],
          [trackD, "inc/d.flac"],
        ] as const) {
          yield* store.upsertTrack({ track, filePath });
        }

        const forceFullRebuild = () =>
          store.upsertTrack({ track: probe, filePath: "inc/probe.flac" });

        const statsKeys = [
          ...RANGES.map((range) => ({ range, tzOffsetMin: 0 })),
          ...TZ_OFFSETS.filter((tz) => tz !== 0).map((tzOffsetMin) => ({
            range: "30d" as const,
            tzOffsetMin,
          })),
        ];

        const assertIncrementalParity = Effect.fn("assertIncrementalParity")(function* (
          label: string,
        ) {
          const incremental = new Map<string, ListeningStatsResponse>();
          for (const key of statsKeys) {
            const stats = yield* store.getListeningStats(user.id, key.range, key.tzOffsetMin);
            yield* decodeStats(stats);
            incremental.set(`${key.range}:${key.tzOffsetMin}`, stats);
          }
          yield* forceFullRebuild();
          for (const key of statsKeys) {
            const fresh = yield* store.getListeningStats(user.id, key.range, key.tzOffsetMin);
            const actual = incremental.get(`${key.range}:${key.tzOffsetMin}`)!;
            expect(JSON.stringify(actual), `${label} ${key.range} tz=${key.tzOffsetMin}`).toBe(
              JSON.stringify(fresh),
            );
          }
        });

        // Empty history across all ranges and timezones.
        for (const key of statsKeys) {
          const empty = yield* store.getListeningStats(user.id, key.range, key.tzOffsetMin);
          expect(empty.totalPlays).toBe(0);
          expect(empty.uniqueTracks).toBe(0);
          expect(empty.topTracks).toEqual([]);
          expect(empty.recentPlays).toEqual([]);
        }

        // Seed raw edge cases before warming accumulators: inclusive boundary, excluded older event,
        // null-track album variants, and an orphan track with two retag snapshots.
        yield* sql`
          INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source)
          VALUES
            (${user.id}, ${trackA.id}, 'Tie Song', 'Alpha', 'Shared Album', 180000, ${BASE_TS - 7 * DAY_MS}, 0, 'grace'),
            (${user.id}, ${trackA.id}, 'Tie Song', 'Alpha', 'Shared Album', 180000, ${BASE_TS - 8 * DAY_MS}, 0, 'grace'),
            (${user.id}, NULL, 'Ghost', 'Ghost Artist', 'Ghost Album A', 100000, ${BASE_TS - 2 * DAY_MS}, 0, 'backfill'),
            (${user.id}, NULL, 'Ghost', 'Ghost Artist', 'Ghost Album B', 110000, ${BASE_TS - DAY_MS}, 0, 'backfill'),
            (${user.id}, 'trk_inc_orphan', 'Orphan Title', 'Orphan A', 'Orphan Album A', 90000, ${BASE_TS - 5 * DAY_MS}, 0, 'grace'),
            (${user.id}, 'trk_inc_orphan', 'Orphan Title', 'Orphan B', 'Orphan Album B', 95000, ${BASE_TS - 3 * DAY_MS}, 0, 'grace')
        `;

        // Warm every accumulator with a full build, then append one play.
        for (const key of statsKeys) {
          yield* store.getListeningStats(user.id, key.range, key.tzOffsetMin);
        }
        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 10_000,
          playedAtMs: BASE_TS,
        });
        yield* assertIncrementalParity("single play");

        // Batch with repeated tracks, backdated in-range and out-of-range timestamps, and boundaries.
        yield* store.recordPlayBatch(user.id, [
          { trackId: trackB.id, positionMs: 1_000, playedAtMs: BASE_TS + 1_000 },
          { trackId: trackB.id, positionMs: 2_000, playedAtMs: BASE_TS + 2_000 },
          { trackId: trackC.id, positionMs: 3_000, playedAtMs: BASE_TS + 3_000 },
          { trackId: trackD.id, positionMs: 4_000, playedAtMs: BASE_TS - 40 * DAY_MS },
          { trackId: trackA.id, positionMs: 5_000, playedAtMs: BASE_TS - 7 * DAY_MS },
          { trackId: trackC.id, positionMs: 6_000, playedAtMs: BASE_TS - 7 * DAY_MS - 1 },
        ]);
        yield* assertIncrementalParity("batch with boundaries");

        // Backdated single play inside older ranges and inside 30d.
        yield* store.recordPlay(user.id, {
          trackId: trackD.id,
          positionMs: 7_000,
          playedAtMs: BASE_TS - 10 * DAY_MS,
        });
        yield* assertIncrementalParity("backdated play");

        // Repeated single plays to exercise top-K tie ordering.
        for (let i = 0; i < 4; i += 1) {
          yield* store.recordPlay(user.id, {
            trackId: i % 2 === 0 ? trackB.id : trackC.id,
            positionMs: 8_000 + i,
            playedAtMs: BASE_TS + 10_000 + i,
          });
        }
        yield* assertIncrementalParity("repeated plays");

        // Playing an orphan track changes its fallback snapshot and must rebuild top-K safely.
        yield* store.recordPlay(user.id, {
          trackId: TrackId.make("trk_inc_orphan"),
          positionMs: 9_000,
          playedAtMs: BASE_TS + 20_000,
        });
        yield* assertIncrementalParity("orphan play");
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "incremental path uses only the rowid delta query while catalog invalidation clears accumulators",
    () =>
      Effect.gen(function* () {
        const queries: string[] = [];
        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const sql = yield* SqlClient.SqlClient;
          const user = yield* store.upsertUser({
            username: "stats-inc-queries",
            displayName: "Stats Incremental Queries",
            role: "member",
          });
          yield* TestClock.setTime(BASE_TS);
          const track = makeTrack("trk_inc_q", {
            title: "Query Song",
            artist: "Query Artist",
            album: "Query Album",
          });
          yield* store.upsertTrack({ track, filePath: "inc/q.flac" });

          const generationBefore = yield* store.getStatsGeneration();
          yield* store.recordPlay(user.id, {
            trackId: track.id,
            positionMs: 1_000,
            playedAtMs: BASE_TS,
          });
          const generationAfterPlay = yield* store.getStatsGeneration();
          expect(generationAfterPlay).toBe(generationBefore + 1);

          // Warm accumulator with a full scan.
          queries.length = 0;
          const warm = yield* store.getListeningStats(user.id, "30d", 0);
          expect(warm.totalPlays).toBe(1);
          expect(countMatching(queries, FULL_SCAN_NEEDLE)).toBe(1);
          expect(countMatching(queries, DELTA_SCAN_NEEDLE)).toBe(0);

          // Play-only invalidation keeps the accumulator and replays only the appended id.
          yield* store.recordPlay(user.id, {
            trackId: track.id,
            positionMs: 2_000,
            playedAtMs: BASE_TS + 1_000,
          });
          queries.length = 0;
          const incremental = yield* store.getListeningStats(user.id, "30d", 0);
          expect(incremental.totalPlays).toBe(2);
          expect(countMatching(queries, FULL_SCAN_NEEDLE)).toBe(0);
          expect(countMatching(queries, DELTA_SCAN_NEEDLE)).toBe(1);

          // Delta query plan is a primary-key rowid range seek, not a user/played_at index scan.
          const plan = yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN
             SELECT p.id, p.track_id, p.title, p.artist, p.album, p.duration_ms, p.played_at_ms, p.source
             FROM play_events p NOT INDEXED
             WHERE p.user_id = ? AND p.id > ?
             ORDER BY p.id ASC`,
            [user.id, 1],
          );
          const planDetails = plan.map((row) => row.detail).join("\n");
          expect(planDetails).toContain("INTEGER PRIMARY KEY");
          expect(planDetails).not.toContain("idx_play_events_user_played_at");

          // Catalog invalidation fully clears the accumulator and forces a full rebuild.
          yield* store.applyTrackMetadataUpdate({
            id: track.id,
            title: "Retagged Song",
            artist: "Retagged Artist",
            artists: ["Retagged Artist"],
            album: "Retagged Album",
            verifiedAtMs: null,
            source: "manual",
            updatedAtMs: BASE_TS + 5_000,
          });
          const generationAfterRetag = yield* store.getStatsGeneration();
          expect(generationAfterRetag).toBeGreaterThan(generationAfterPlay);
          queries.length = 0;
          const afterRetag = yield* store.getListeningStats(user.id, "30d", 0);
          expect(afterRetag.topTracks[0]?.title).toBe("Retagged Song");
          expect(afterRetag.topTracks[0]?.artist).toBe("Retagged Artist");
          expect(countMatching(queries, FULL_SCAN_NEEDLE)).toBe(1);
          expect(countMatching(queries, DELTA_SCAN_NEEDLE)).toBe(0);
        }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
      }),
  );

  it.effect(
    "range rollover falls back to a full scan when events age out and remains parity-correct",
    () =>
      Effect.gen(function* () {
        const queries: string[] = [];
        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const user = yield* store.upsertUser({
            username: "stats-inc-rollover",
            displayName: "Stats Incremental Rollover",
            role: "member",
          });
          yield* TestClock.setTime(BASE_TS);
          const track = makeTrack("trk_inc_roll", { title: "Rollover Song" });
          yield* store.upsertTrack({ track, filePath: "inc/rollover.flac" });

          yield* store.recordPlay(user.id, {
            trackId: track.id,
            positionMs: 1_000,
            playedAtMs: BASE_TS - 6 * DAY_MS,
          });
          yield* store.recordPlay(user.id, {
            trackId: track.id,
            positionMs: 2_000,
            playedAtMs: BASE_TS - 60_000,
          });
          const warm = yield* store.getListeningStats(user.id, "7d", 0);
          expect(warm.totalPlays).toBe(2);

          yield* store.recordPlay(user.id, {
            trackId: track.id,
            positionMs: 3_000,
            playedAtMs: BASE_TS,
          });
          yield* TestClock.adjust("2 days");
          queries.length = 0;
          const afterRollover = yield* store.getListeningStats(user.id, "7d", 0);
          expect(afterRollover.totalPlays).toBe(2);
          expect(countMatching(queries, FULL_SCAN_NEEDLE)).toBe(1);

          // Compare against a fresh full rebuild.
          yield* store.upsertTrack({ track, filePath: "inc/rollover.flac" });
          const fresh = yield* store.getListeningStats(user.id, "7d", 0);
          expect(JSON.stringify(afterRollover)).toBe(JSON.stringify(fresh));
        }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
      }),
  );

  it.effect("concurrent and sequential stats reads after plays do not double-apply deltas", () =>
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const user = yield* store.upsertUser({
        username: "stats-inc-concurrent",
        displayName: "Stats Incremental Concurrent",
        role: "member",
      });
      yield* TestClock.setTime(BASE_TS);
      const probe = makeTrack("trk_inc_c_probe", { title: "Probe" });
      const track = makeTrack("trk_inc_concurrent", { title: "Concurrent Song" });
      yield* store.upsertTrack({ track: probe, filePath: "inc/c-probe.flac" });
      yield* store.upsertTrack({ track, filePath: "inc/concurrent.flac" });
      yield* store.recordPlay(user.id, {
        trackId: track.id,
        positionMs: 1_000,
        playedAtMs: BASE_TS,
      });
      const warm = yield* store.getListeningStats(user.id, "all", 0);
      expect(warm.totalPlays).toBe(1);

      yield* store.recordPlay(user.id, {
        trackId: track.id,
        positionMs: 2_000,
        playedAtMs: BASE_TS + 1_000,
      });
      yield* store.recordPlayBatch(user.id, [
        { trackId: track.id, positionMs: 3_000, playedAtMs: BASE_TS + 2_000 },
        { trackId: track.id, positionMs: 4_000, playedAtMs: BASE_TS + 3_000 },
      ]);
      const [first, second] = yield* Effect.all(
        [store.getListeningStats(user.id, "all", 0), store.getListeningStats(user.id, "all", 0)],
        { concurrency: "unbounded" },
      );
      expect(first.totalPlays).toBe(4);
      expect(second.totalPlays).toBe(4);
      expect(first.topTracks[0]?.playCount).toBe(4);
      expect(JSON.stringify(first)).toBe(JSON.stringify(second));

      // Sequential follow-up after another play remains exact.
      yield* store.recordPlay(user.id, {
        trackId: track.id,
        positionMs: 5_000,
        playedAtMs: BASE_TS + 4_000,
      });
      const third = yield* store.getListeningStats(user.id, "all", 0);
      expect(third.totalPlays).toBe(5);
      expect(third.topTracks[0]?.playCount).toBe(5);

      yield* store.upsertTrack({ track: probe, filePath: "inc/c-probe.flac" });
      const fresh = yield* store.getListeningStats(user.id, "all", 0);
      expect(JSON.stringify(third)).toBe(JSON.stringify(fresh));
    }).pipe(Effect.provide(testServicesLayer)),
  );
});

import * as BunServices from "@effect/platform-bun/BunServices";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";

import * as Sqlite from "../persistence/Sqlite.ts";
import { bunSqliteDriver, makeTestConfigLayer } from "../testing/app.testkit.ts";

import {
  Track,
  TrackId,
  type YoutubeMusicCommit,
  type YoutubeMusicExport,
  decodeMutationEnvelope,
} from "@grace/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { describe, expect, it } from "../testing/effectTest.ts";
import { testServicesLayer } from "../testing/app.testkit.ts";
import * as LibraryStore from "./LibraryStore.ts";

const makeTrack = (id: string, overrides: Partial<Parameters<typeof Track.make>[0]> = {}): Track =>
  Track.make({
    id: TrackId.make(id),
    title: "Grace Note",
    artist: "Erid Ensemble",
    album: "Tau Ceti Sessions",
    trackNumber: 1,
    discNumber: 1,
    durationMs: 200_000,
    sizeBytes: 1_000_000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 1_796_880_000_000,
    ...overrides,
  });

type AfterQueryHook = (
  query: string,
) => Effect.Effect<void, LibraryStore.LibraryStoreError> | undefined;

const runAfterQueryHook = <A, E, R>(
  query: string,
  effect: Effect.Effect<A, E, R>,
  afterQuery?: AfterQueryHook,
): Effect.Effect<A, E | LibraryStore.LibraryStoreError, R> => {
  const hook = afterQuery?.(query);
  if (hook === undefined) return effect;
  return Effect.flatMap(effect, (value) => hook.pipe(Effect.as(value)));
};

const makeSpySqlClient = (
  base: SqlClient.SqlClient,
  queries: string[],
  afterQuery?: AfterQueryHook,
): SqlClient.SqlClient => {
  const recordTemplate = (strings: TemplateStringsArray) => {
    const query = strings.join("?").replace(/\s+/gu, " ").trim();
    queries.push(query);
    return query;
  };
  return new Proxy(base, {
    apply(target, thisArg, argArray) {
      let query: string | undefined;
      if (Array.isArray(argArray[0]) && "raw" in argArray[0]) {
        query = recordTemplate(argArray[0] as TemplateStringsArray);
      }
      const result = Reflect.apply(target, thisArg, argArray) as Effect.Effect<
        unknown,
        never,
        never
      >;
      return query === undefined ? result : runAfterQueryHook(query, result, afterQuery);
    },
    get(target, prop, receiver) {
      if (prop === "unsafe") {
        return (sql: string, params?: ReadonlyArray<unknown>) => {
          const query = sql.replace(/\s+/gu, " ").trim();
          queries.push(query);
          const result = target.unsafe(sql, params as ReadonlyArray<never>);
          return runAfterQueryHook(query, result, afterQuery);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
};

const makeSpiedStoreLayer = (queries: string[], afterQuery?: AfterQueryHook) => {
  const baseSqlite = Sqlite.makeLayer(bunSqliteDriver, {
    filename: ":memory:",
    backgroundMaintenance: false,
  });
  const spySqlite = Layer.effectContext(
    Effect.gen(function* () {
      const baseWriter = yield* SqlClient.SqlClient;
      const baseReader = yield* Sqlite.ReadOnlySql;
      return Context.empty().pipe(
        Context.add(SqlClient.SqlClient, makeSpySqlClient(baseWriter, queries, afterQuery)),
        Context.add(Sqlite.ReadOnlySql, makeSpySqlClient(baseReader, queries, afterQuery)),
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

describe("@grace/server/library/LibraryStore performance paths", () => {
  it.effect(
    "listSyncEvents merges global and user events in cursor order across pages and returns empty past the end",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "sync-user",
          displayName: "Sync User",
          role: "member",
        });
        const other = yield* store.upsertUser({
          username: "sync-other",
          displayName: "Sync Other",
          role: "member",
        });
        const observer = yield* store.upsertUser({
          username: "sync-observer",
          displayName: "Sync Observer",
          role: "member",
        });

        const emptyInitial = yield* store.listSyncEvents(user.id, 0, 10);
        expect(emptyInitial.events).toEqual([]);
        expect(emptyInitial.fromCursor).toBe(0);
        expect(emptyInitial.cursor).toBe(0);
        expect(emptyInitial.serverMaxCursor).toBe(0);
        expect(emptyInitial.hasMore).toBe(false);

        const trackA = makeTrack("trk_sync_a", { title: "Sync A" });
        const trackB = makeTrack("trk_sync_b", { title: "Sync B" });
        const trackC = makeTrack("trk_sync_c", { title: "Sync C" });
        const trackD = makeTrack("trk_sync_d", { title: "Sync D" });
        yield* store.upsertTrack({ track: trackA, filePath: "sync-a.flac" });
        yield* store.upsertTrack({ track: trackB, filePath: "sync-b.flac" });
        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 0,
          playedAtMs: 1_796_880_050_000,
        });
        yield* store.upsertTrack({ track: trackC, filePath: "sync-c.flac" });
        yield* store.recordPlay(other.id, {
          trackId: trackB.id,
          positionMs: 0,
          playedAtMs: 1_796_880_060_000,
        });
        yield* store.recordPlay(user.id, {
          trackId: trackB.id,
          positionMs: 0,
          playedAtMs: 1_796_880_070_000,
        });
        yield* store.upsertTrack({ track: trackD, filePath: "sync-d.flac" });
        yield* store.recordPlay(user.id, {
          trackId: trackC.id,
          positionMs: 0,
          playedAtMs: 1_796_880_080_000,
        });

        const rawRows = yield* sql<{
          readonly cursor: number;
          readonly event_tag: string;
          readonly entity_id: string;
          readonly user_id: string | null;
        }>`
          SELECT cursor, event_tag, entity_id, user_id
          FROM sync_events
          WHERE user_id IS NULL OR user_id = ${user.id}
          ORDER BY cursor ASC
        `;
        const otherRows = yield* sql<{ readonly cursor: number }>`
          SELECT cursor
          FROM sync_events
          WHERE user_id = ${other.id}
          ORDER BY cursor ASC
        `;
        expect(otherRows.length).toBeGreaterThan(0);
        const expectedCursors = rawRows.map((row) => row.cursor);
        expect(expectedCursors.length).toBeGreaterThan(4);
        const maxCursor = expectedCursors[expectedCursors.length - 1] ?? 0;

        const fullFeed = yield* store.listSyncEvents(user.id, 0, 200);
        expect(fullFeed.events.map((event) => event.cursor)).toEqual(expectedCursors);
        expect(fullFeed.hasMore).toBe(false);
        expect(fullFeed.cursor).toBe(maxCursor);
        expect(fullFeed.serverMaxCursor).toBe(maxCursor);
        expect(fullFeed.events.map((event) => event._tag)).toEqual([
          "TrackUpserted",
          "TrackUpserted",
          "HistoryChanged",
          "TrackUpserted",
          "HistoryChanged",
          "TrackUpserted",
          "HistoryChanged",
        ]);
        for (const otherRow of otherRows) {
          expect(expectedCursors).not.toContain(otherRow.cursor);
        }

        const pagedCursors: number[] = [];
        let fromCursor = 0;
        let pageCount = 0;
        while (true) {
          const page = yield* store.listSyncEvents(user.id, fromCursor, 2);
          expect(page.fromCursor).toBe(fromCursor);
          expect(page.serverMaxCursor).toBe(maxCursor);
          expect(page.events.length).toBeLessThanOrEqual(2);
          pagedCursors.push(...page.events.map((event) => event.cursor));
          pageCount += 1;
          if (!page.hasMore) {
            expect(page.cursor).toBe(expectedCursors[expectedCursors.length - 1] ?? fromCursor);
            break;
          }
          expect(page.cursor).toBe(page.events[page.events.length - 1]?.cursor ?? fromCursor);
          fromCursor = page.cursor;
        }
        expect(pageCount).toBeGreaterThan(2);
        expect(pagedCursors).toEqual(expectedCursors);

        const midCursor = expectedCursors[2] ?? 0;
        const midFeed = yield* store.listSyncEvents(user.id, midCursor, 200);
        expect(midFeed.events.map((event) => event.cursor)).toEqual(
          expectedCursors.filter((cursor) => cursor > midCursor),
        );

        const pastEnd = yield* store.listSyncEvents(user.id, maxCursor + 100, 50);
        expect(pastEnd.events).toEqual([]);
        expect(pastEnd.hasMore).toBe(false);
        expect(pastEnd.fromCursor).toBe(maxCursor + 100);
        expect(pastEnd.cursor).toBe(maxCursor + 100);
        expect(pastEnd.serverMaxCursor).toBe(maxCursor);

        const observerFeed = yield* store.listSyncEvents(observer.id, 0, 200);
        expect(observerFeed.events.map((event) => event.cursor)).toEqual(
          rawRows.filter((row) => row.user_id === null).map((row) => row.cursor),
        );
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "listSyncEvents clamps page size to 2000 and advances cursors across capped pages",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "sync-cap-user",
          displayName: "Sync Cap User",
          role: "member",
        });
        const track = makeTrack("trk_sync_cap", { title: "Cap Track" });
        yield* store.upsertTrack({ track, filePath: "sync-cap.flac" });
        const start = yield* store.getGlobalSyncCursor();
        yield* sql`
          WITH RECURSIVE seq(i) AS (
            SELECT 1
            UNION ALL
            SELECT i + 1 FROM seq WHERE i < 2001
          )
          INSERT INTO sync_events (event_tag, entity_id, user_id, created_at_ms)
          SELECT 'TrackUpserted', ${track.id}, NULL, 1_796_880_000_000 + i FROM seq
        `;

        const firstPage = yield* store.listSyncEvents(user.id, start, 5000);
        expect(firstPage.hasMore).toBe(true);
        expect(firstPage.cursor).toBe(start + 2000);
        expect(firstPage.events).toHaveLength(1);
        expect(firstPage.events[0]?.cursor).toBe(start + 2000);

        const secondPage = yield* store.listSyncEvents(user.id, firstPage.cursor, 5000);
        expect(secondPage.hasMore).toBe(false);
        expect(secondPage.cursor).toBe(start + 2001);
        expect(secondPage.events).toHaveLength(1);
        expect(secondPage.events[0]?.cursor).toBe(start + 2001);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "sync_events cursor queries use the user/cursor index without MULTI-INDEX OR or table scans",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "plan-user",
          displayName: "Plan User",
          role: "member",
        });

        const indexRows = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master
          WHERE type = 'index' AND name = 'idx_sync_events_user_cursor_order'
        `;
        expect(indexRows).toHaveLength(1);

        const maxPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT COALESCE(MAX(m), 0) AS cursor FROM (
            SELECT MAX(cursor) AS m FROM sync_events WHERE user_id IS NULL
            UNION ALL
            SELECT MAX(cursor) AS m FROM sync_events WHERE user_id = ${user.id}
          )
        `;
        const maxDetails = maxPlan.map((row) => row.detail).join("\n");
        expect(maxDetails).toContain("idx_sync_events_user_cursor_order");
        expect(maxDetails).not.toContain("MULTI-INDEX OR");
        expect(maxDetails).not.toMatch(/SCAN sync_events\b/);

        const listPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT
            feed.cursor,
            feed.event_tag,
            feed.entity_id,
            feed.user_id,
            feed.payload_json,
            max_cursor.cursor AS server_max_cursor
          FROM (
            SELECT cursor, event_tag, entity_id, user_id, payload_json FROM (
              SELECT cursor, event_tag, entity_id, user_id, payload_json
              FROM sync_events
              WHERE user_id IS NULL AND cursor > ${0}
              ORDER BY cursor ASC
              LIMIT ${101}
            )
            UNION ALL
            SELECT cursor, event_tag, entity_id, user_id, payload_json FROM (
              SELECT cursor, event_tag, entity_id, user_id, payload_json
              FROM sync_events
              WHERE user_id = ${user.id} AND cursor > ${0}
              ORDER BY cursor ASC
              LIMIT ${101}
            )
            ORDER BY cursor ASC
            LIMIT ${101}
          ) AS feed
          CROSS JOIN (
            SELECT COALESCE(MAX(m), 0) AS cursor FROM (
              SELECT MAX(cursor) AS m FROM sync_events WHERE user_id IS NULL
              UNION ALL
              SELECT MAX(cursor) AS m FROM sync_events WHERE user_id = ${user.id}
            )
          ) AS max_cursor
        `;
        const listDetails = listPlan.map((row) => row.detail).join("\n");
        expect(listDetails).toContain("idx_sync_events_user_cursor_order");
        expect(listDetails).not.toContain("MULTI-INDEX OR");
        expect(listDetails).not.toMatch(/SCAN sync_events\b/);
        expect(
          listDetails.match(/SEARCH sync_events USING INDEX idx_sync_events_user_cursor_order/g)
            ?.length,
        ).toBeGreaterThanOrEqual(2);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "listSyncEvents rejects malformed payloads and memory rows with LibraryStoreError",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "bad-payload-user",
          displayName: "Bad Payload User",
          role: "member",
        });

        const expectLibraryStoreError = (
          effect: Effect.Effect<unknown, LibraryStore.LibraryStoreError>,
        ) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(effect);
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
              expect(err?._tag).toBe("LibraryStoreError");
            }
          });

        const insertEvent = (tag: string, entityId: string, payload: string | null) =>
          sql`
            INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
            VALUES (${tag}, ${entityId}, ${user.id}, ${payload}, ${1_700_000_000_000})
          `;
        const clearEvents = () => sql`DELETE FROM sync_events WHERE user_id = ${user.id}`;

        const badPayloads: ReadonlyArray<readonly [string, string, string]> = [
          ["QueueChanged", "q1", "{"],
          [
            "QueueChanged",
            "q2",
            JSON.stringify({
              userId: user.id,
              trackIds: [],
              currentIndex: -2,
              positionMs: 0,
              isPlaying: false,
              revision: 1,
              updatedAtMs: 1,
            }),
          ],
          [
            "QueueChanged",
            "q3",
            JSON.stringify({
              userId: user.id,
              trackIds: [""],
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
              revision: 1,
              updatedAtMs: 1,
            }),
          ],
          [
            "QueueStateChanged",
            "qs1",
            JSON.stringify({
              userId: user.id,
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
              revision: 1,
              membershipRevision: -1,
              updatedAtMs: 1,
            }),
          ],
          [
            "HistoryChanged",
            "h1",
            JSON.stringify({
              trackId: "trk_bad",
              lastPlayedAtMs: 1,
              lastPositionMs: 0,
              playCount: 0,
            }),
          ],
          ["HistoryChanged", "h2", "not-json"],
          ["PlaylistsChanged", "p1", JSON.stringify([{ name: "", trackIds: ["trk_bad"] }])],
          ["PlaylistsChanged", "p2", JSON.stringify([{ name: "Mix", trackIds: [""] }])],
          ["FavoritesChanged", "f1", JSON.stringify([""])],
          ["FavoritesChanged", "f2", JSON.stringify({ trackIds: [] })],
        ];
        for (const [tag, entityId, payload] of badPayloads) {
          yield* insertEvent(tag, entityId, payload);
          yield* expectLibraryStoreError(store.listSyncEvents(user.id, 0, 200));
          yield* clearEvents();
        }

        // Memory rows must satisfy the MusicMemory contract before listSyncEvents returns them.
        yield* sql`
          INSERT INTO music_memories (
            id, user_id, track_id, recognized_title, recognized_artist,
            heard_at_ms, place_label, note, source
          ) VALUES (
            ${"mem_bad"}, ${user.id}, NULL, ${""}, ${"Artist"},
            ${1_700_000_000_000}, NULL, NULL, ${"listen"}
          )
        `;
        yield* insertEvent("MemoryRecorded", "mem_bad", null);
        yield* expectLibraryStoreError(store.listSyncEvents(user.id, 0, 200));
        yield* expectLibraryStoreError(store.listMemories(user.id));
        yield* clearEvents();
        yield* sql`DELETE FROM music_memories WHERE id = ${"mem_bad"}`;
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "getListeningStats caches repeats and invalidates on play, retag, upsert, delete, and mutation",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "stats-user",
          displayName: "Stats User",
          role: "member",
        });
        const trackA = makeTrack("trk_stats_a", {
          title: "Original Title",
          artist: "Original Artist",
          album: "Original Album",
          coverHash: "cover_original",
        });
        yield* store.upsertTrack({ track: trackA, filePath: "stats-a.flac" });
        const playedAtMs = 1_796_880_050_000;
        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 0,
          playedAtMs,
        });

        const first = yield* store.getListeningStats(user.id, "all", 0);
        const second = yield* store.getListeningStats(user.id, "all", 0);
        expect(second).toBe(first);
        expect(first.totalPlays).toBe(1);
        expect(first.topTracks[0]?.title).toBe("Original Title");
        expect(first.topTracks[0]?.artist).toBe("Original Artist");
        expect(first.topTracks[0]?.album).toBe("Original Album");
        expect(first.topTracks[0]?.coverHash).toBe("cover_original");

        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 0,
          playedAtMs: playedAtMs + 1_000,
        });
        const afterPlay = yield* store.getListeningStats(user.id, "all", 0);
        expect(afterPlay).not.toBe(first);
        expect(afterPlay.totalPlays).toBe(2);
        expect(afterPlay.topTracks[0]?.playCount).toBe(2);

        yield* store.applyTrackMetadataUpdate({
          id: trackA.id,
          title: "Retagged Title",
          artist: "Retagged Artist",
          artists: ["Retagged Artist"],
          album: "Retagged Album",
          verifiedAtMs: null,
          source: "manual",
          updatedAtMs: 1_796_880_100_000,
        });
        const afterRetag = yield* store.getListeningStats(user.id, "all", 0);
        expect(afterRetag).not.toBe(afterPlay);
        expect(afterRetag.topTracks[0]?.title).toBe("Retagged Title");
        expect(afterRetag.topTracks[0]?.artist).toBe("Retagged Artist");
        expect(afterRetag.topTracks[0]?.album).toBe("Retagged Album");
        expect(afterRetag.topArtists[0]?.artist).toBe("Retagged Artist");
        expect(afterRetag.topAlbums[0]?.album).toBe("Retagged Album");

        yield* store.upsertTrack({
          track: makeTrack("trk_stats_a", {
            title: "Upserted Title",
            artist: "Upserted Artist",
            album: "Upserted Album",
            coverHash: "cover_upserted",
          }),
          filePath: "stats-a.flac",
        });
        const afterUpsert = yield* store.getListeningStats(user.id, "all", 0);
        expect(afterUpsert).not.toBe(afterRetag);
        expect(afterUpsert.topTracks[0]?.title).toBe("Upserted Title");
        expect(afterUpsert.topTracks[0]?.artist).toBe("Upserted Artist");
        expect(afterUpsert.topTracks[0]?.album).toBe("Upserted Album");
        expect(afterUpsert.topTracks[0]?.coverHash).toBe("cover_upserted");

        yield* store.removeTrackById(trackA.id);
        const afterDelete = yield* store.getListeningStats(user.id, "all", 0);
        expect(afterDelete).not.toBe(afterUpsert);
        expect(afterDelete.topTracks[0]?.title).toBe("Original Title");
        expect(afterDelete.topTracks[0]?.artist).toBe("Original Artist");
        expect(afterDelete.topTracks[0]?.album).toBe("Original Album");
        expect(afterDelete.topTracks[0]?.coverHash).toBeUndefined();

        const envelope = yield* decodeMutationEnvelope({
          version: 1,
          mutationId: "mut_stats_play_1",
          userId: user.id,
          issuedAtMs: playedAtMs + 2_000,
          mutation: {
            _tag: "History",
            mutation: {
              _tag: "RecordPlay",
              input: {
                trackId: trackA.id,
                positionMs: 0,
                playedAtMs: playedAtMs + 2_000,
              },
            },
          },
        });
        const applied = yield* store.applyMutation(user.id, envelope);
        expect(applied.receipt.applied).toBe(true);
        const afterMutation = yield* store.getListeningStats(user.id, "all", 0);
        expect(afterMutation).not.toBe(afterDelete);
        expect(afterMutation.totalPlays).toBe(3);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect("getListeningStats matches exact SQL aggregations across edge cases and ranges", () =>
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const sql = yield* SqlClient.SqlClient;
      const user = yield* store.upsertUser({
        username: "stats-parity",
        displayName: "Stats Parity",
        role: "member",
      });

      // Empty user baseline
      const emptyStats = yield* store.getListeningStats(user.id, "all", 0);
      expect(emptyStats.totalPlays).toBe(0);
      expect(emptyStats.totalDurationMs).toBe(0);
      expect(emptyStats.uniqueTracks).toBe(0);
      expect(emptyStats.uniqueArtists).toBe(0);
      expect(emptyStats.topTracks).toEqual([]);
      expect(emptyStats.topArtists).toEqual([]);
      expect(emptyStats.topAlbums).toEqual([]);

      // TestClock starts at 0, so advance past all relative ages before seeding events.
      yield* TestClock.adjust("500 days");
      const now = yield* Clock.currentTimeMillis;
      const dayMs = 86_400_000;

      // Tracks in library with covers, mixed-case artists, ties
      yield* store.upsertTrack({
        track: makeTrack("trk_p_alpha", {
          title: "Beta Tie",
          artist: "Alpha",
          album: "First Album",
          coverHash: "cov_alpha",
          durationMs: 180_000,
        }),
        filePath: "p-alpha.flac",
      });
      yield* store.upsertTrack({
        track: makeTrack("trk_p_alpha_lower", {
          title: "Alpha Tie",
          artist: "alpha",
          album: "Second Album",
          coverHash: "cov_alpha_lower",
          durationMs: 180_000,
        }),
        filePath: "p-alpha-lower.flac",
      });
      yield* store.upsertTrack({
        track: makeTrack("trk_p_spaces", {
          title: "Spaced Song",
          artist: "  Alpha  ",
          album: "   ",
          coverHash: "cov_spaced",
          durationMs: 120_000,
        }),
        filePath: "p-spaces.flac",
      });
      yield* store.upsertTrack({
        track: makeTrack("trk_p_no_artist", {
          title: "No Artist Song",
          artist: "   ",
          album: "Orphan Album",
          durationMs: 150_000,
        }),
        filePath: "p-no-artist.flac",
      });
      yield* store.upsertTrack({
        track: makeTrack("trk_p_nonascii", {
          title: "Cafe Song",
          artist: "Café",
          album: "Bistro",
          coverHash: "cov_cafe",
          durationMs: 200_000,
        }),
        filePath: "p-cafe.flac",
      });
      yield* store.upsertTrack({
        track: makeTrack("trk_p_nonascii_upper", {
          title: "CAFE SONG",
          artist: "CAFÉ",
          album: "Bistro",
          durationMs: 200_000,
        }),
        filePath: "p-cafe-upper.flac",
      });

      const insertEvent = (
        trackId: string | null,
        title: string,
        artist: string,
        album: string,
        durationMs: number,
        ageDays: number,
      ) =>
        sql.unsafe(
          `INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'grace')`,
          [user.id, trackId, title, artist, album, durationMs, now - ageDays * dayMs],
        );

      // Recent (<= 7d): ties in play_count and duration_ms
      yield* insertEvent("trk_p_alpha", "Old Alpha", "OldArtist", "OldAlbum", 180_000, 1);
      yield* insertEvent("trk_p_alpha", "Old Alpha", "OldArtist", "OldAlbum", 180_000, 2);
      yield* insertEvent("trk_p_alpha_lower", "Alpha Tie", "alpha", "Second Album", 180_000, 1);
      yield* insertEvent("trk_p_alpha_lower", "Alpha Tie", "alpha", "Second Album", 180_000, 3);
      yield* insertEvent("trk_p_spaces", "Spaced Song", "  Alpha  ", "   ", 120_000, 2);
      yield* insertEvent("trk_p_no_artist", "No Artist Song", "   ", "Orphan Album", 150_000, 4);

      // Null track_id with same (artist, title) across two different albums
      yield* insertEvent(null, "Ghost Track", "Ghost", "Ghost Album A", 100_000, 1);
      yield* insertEvent(null, "Ghost Track", "Ghost", "Ghost Album B", 110_000, 2);
      // Null track_id with empty/whitespace artist & tab-only artist
      yield* insertEvent(null, "Empty Art", "", "Valid Album", 90_000, 3);
      yield* insertEvent(null, "Tab Art", "\t", "\t", 95_000, 4);

      // Orphan (deleted) track_id spanning two different (artist, album) snapshots
      yield* insertEvent(
        "trk_p_orphan",
        "Deleted Title",
        "Deleted Artist A",
        "Deleted Album A",
        140_000,
        10,
      );
      yield* insertEvent(
        "trk_p_orphan",
        "Deleted Title",
        "Deleted Artist B",
        "Deleted Album B",
        160_000,
        12,
      );

      // Non-ASCII artist casing (SQLite LOWER only lowers ASCII A-Z)
      yield* insertEvent("trk_p_nonascii", "Cafe Song", "Café", "Bistro", 200_000, 100);
      yield* insertEvent("trk_p_nonascii_upper", "CAFE SONG", "CAFÉ", "Bistro", 200_000, 400);

      const assertParity = (range: "7d" | "30d" | "90d" | "365d" | "all", tzOffsetMin: number) =>
        Effect.gen(function* () {
          const sinceMs =
            range === "7d"
              ? now - 7 * dayMs
              : range === "30d"
                ? now - 30 * dayMs
                : range === "90d"
                  ? now - 90 * dayMs
                  : range === "365d"
                    ? now - 365 * dayMs
                    : 0;

          const totalsRows = yield* sql<{
            total_plays: number;
            total_duration_ms: number;
            unique_tracks: number;
            unique_artists: number;
          }>`
              SELECT
                COUNT(*) AS total_plays,
                COALESCE(SUM(duration_ms), 0) AS total_duration_ms,
                COUNT(DISTINCT COALESCE(track_id, artist || char(0) || title)) AS unique_tracks,
                COUNT(DISTINCT CASE WHEN TRIM(artist) <> '' THEN LOWER(TRIM(artist)) END) AS unique_artists
              FROM play_events
              WHERE user_id = ${user.id} AND played_at_ms >= ${sinceMs}
            `;
          const topTrackRows = yield* sql<{
            track_id: string | null;
            title: string;
            artist: string;
            album: string;
            cover_hash: string | null;
            play_count: number;
            duration_ms: number;
          }>`
              SELECT
                p.track_id,
                COALESCE(t.title, p.title) AS title,
                COALESCE(t.artist, p.artist) AS artist,
                COALESCE(t.album, p.album) AS album,
                t.cover_hash,
                COUNT(*) AS play_count,
                COALESCE(SUM(p.duration_ms), 0) AS duration_ms
              FROM play_events p
              LEFT JOIN tracks t ON t.id = p.track_id
              WHERE p.user_id = ${user.id} AND p.played_at_ms >= ${sinceMs}
              GROUP BY COALESCE(p.track_id, p.artist || char(0) || p.title)
              ORDER BY play_count DESC, duration_ms DESC, title ASC
              LIMIT 10
            `;
          const topArtistRows = yield* sql<{
            artist: string;
            cover_hash: string | null;
            play_count: number;
            duration_ms: number;
            unique_tracks: number;
          }>`
              SELECT
                COALESCE(t.artist, p.artist) AS artist,
                a.cover_hash,
                COUNT(*) AS play_count,
                COALESCE(SUM(p.duration_ms), 0) AS duration_ms,
                COUNT(DISTINCT COALESCE(p.track_id, p.title)) AS unique_tracks
              FROM play_events p
              LEFT JOIN tracks t ON t.id = p.track_id
              LEFT JOIN artist_summary a ON a.artist = COALESCE(t.artist, p.artist)
              WHERE p.user_id = ${user.id}
                AND p.played_at_ms >= ${sinceMs}
                AND TRIM(COALESCE(t.artist, p.artist)) <> ''
              GROUP BY COALESCE(t.artist, p.artist)
              ORDER BY play_count DESC, duration_ms DESC, artist ASC
              LIMIT 10
            `;
          const topAlbumRows = yield* sql<{
            album: string;
            artist: string;
            cover_hash: string | null;
            play_count: number;
            duration_ms: number;
          }>`
              SELECT
                COALESCE(t.album, p.album) AS album,
                COALESCE(t.artist, p.artist) AS artist,
                a.cover_hash,
                COUNT(*) AS play_count,
                COALESCE(SUM(p.duration_ms), 0) AS duration_ms
              FROM play_events p
              LEFT JOIN tracks t ON t.id = p.track_id
              LEFT JOIN album_summary a
                ON a.artist = COALESCE(t.artist, p.artist)
                AND a.album = COALESCE(t.album, p.album)
              WHERE p.user_id = ${user.id}
                AND p.played_at_ms >= ${sinceMs}
                AND TRIM(COALESCE(t.album, p.album)) <> ''
              GROUP BY COALESCE(t.artist, p.artist), COALESCE(t.album, p.album)
              ORDER BY play_count DESC, duration_ms DESC, album ASC
              LIMIT 10
            `;

          const actual = yield* store.getListeningStats(user.id, range, tzOffsetMin);
          const totals = totalsRows[0]!;
          expect(actual.totalPlays).toBe(totals.total_plays);
          expect(actual.totalDurationMs).toBe(totals.total_duration_ms);
          expect(actual.uniqueTracks).toBe(totals.unique_tracks);
          expect(actual.uniqueArtists).toBe(totals.unique_artists);
          expect(actual.topTracks).toEqual(
            topTrackRows.map((row) => {
              const entry: {
                trackId?: TrackId;
                title: string;
                artist: string;
                album: string;
                coverHash?: string;
                playCount: number;
                durationMs: number;
              } = {
                title: row.title,
                artist: row.artist,
                album: row.album,
                playCount: row.play_count,
                durationMs: row.duration_ms,
              };
              if (row.track_id !== null) entry.trackId = TrackId.make(row.track_id);
              if (row.cover_hash !== null) entry.coverHash = row.cover_hash;
              return entry;
            }),
          );
          expect(actual.topArtists).toEqual(
            topArtistRows.map((row) => {
              const entry: {
                artist: string;
                coverHash?: string;
                playCount: number;
                durationMs: number;
                uniqueTracks: number;
              } = {
                artist: row.artist,
                playCount: row.play_count,
                durationMs: row.duration_ms,
                uniqueTracks: row.unique_tracks,
              };
              if (row.cover_hash !== null) entry.coverHash = row.cover_hash;
              return entry;
            }),
          );
          expect(actual.topAlbums).toEqual(
            topAlbumRows.map((row) => {
              const entry: {
                album: string;
                artist: string;
                coverHash?: string;
                playCount: number;
                durationMs: number;
              } = {
                album: row.album,
                artist: row.artist,
                playCount: row.play_count,
                durationMs: row.duration_ms,
              };
              if (row.cover_hash !== null) entry.coverHash = row.cover_hash;
              return entry;
            }),
          );
        });

      for (const range of ["7d", "30d", "90d", "365d", "all"] as const) {
        yield* assertParity(range, 0);
      }

      // Also exercise the full-tracks-scan branch (>= 2000 distinct track_ids)
      const bulkUser = yield* store.upsertUser({
        username: "stats-parity-bulk",
        displayName: "Stats Parity Bulk",
        role: "member",
      });
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let i = 0; i < 2050; i += 1) {
            const id = `trk_bulk_${i}`;
            yield* sql.unsafe(
              `INSERT INTO tracks (id, title, artist, album, duration_ms, size_bytes, codec, cover_hash, file_path, updated_at_ms)
                 VALUES (?, ?, ?, ?, 100000, 1000, 'flac', ?, ?, ?)`,
              [
                id,
                `Bulk ${i}`,
                `Bulk Artist ${i % 50}`,
                `Bulk Album ${i % 100}`,
                `cov_b_${i % 100}`,
                `b_${i}.flac`,
                now,
              ],
            );
            yield* sql.unsafe(
              `INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source)
                 VALUES (?, ?, ?, ?, ?, 100000, ?, 0, 'grace')`,
              [
                bulkUser.id,
                id,
                `Bulk ${i}`,
                `Bulk Artist ${i % 50}`,
                `Bulk Album ${i % 100}`,
                now - (i % 10) * 1000,
              ],
            );
          }
          yield* sql.unsafe(
            `INSERT OR REPLACE INTO album_summary (artist, album, track_count, duration_ms, cover_hash)
               SELECT artist, album, COUNT(*), SUM(duration_ms), MIN(cover_hash) FROM tracks WHERE id LIKE 'trk_bulk_%' GROUP BY artist, album`,
          );
          yield* sql.unsafe(
            `INSERT OR REPLACE INTO artist_summary (artist, album_count, track_count, cover_hash)
               SELECT artist, COUNT(*), SUM(track_count), MIN(cover_hash) FROM album_summary WHERE artist LIKE 'Bulk Artist %' GROUP BY artist`,
          );
        }),
      );
      const bulkStats = yield* store.getListeningStats(bulkUser.id, "all", 0);
      expect(bulkStats.totalPlays).toBe(2050);
      expect(bulkStats.uniqueTracks).toBe(2050);
      expect(bulkStats.uniqueArtists).toBe(50);
      expect(bulkStats.topTracks).toHaveLength(10);
      expect(bulkStats.topArtists).toHaveLength(10);
      expect(bulkStats.topAlbums).toHaveLength(10);
      expect(bulkStats.topArtists[0]?.playCount).toBe(41);
    }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "getHistoryMlPriors caches repeats and invalidates on play, retag, upsert, delete, and mutation",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "priors-user",
          displayName: "Priors User",
          role: "member",
        });
        const trackA = makeTrack("trk_priors_a", {
          title: "Original Song",
          artist: "Original Artist",
          album: "Original Album",
        });
        const trackB = makeTrack("trk_priors_b", {
          title: "Second Song",
          artist: "Second Artist",
          album: "Second Album",
        });
        yield* store.upsertTrack({ track: trackA, filePath: "priors-a.flac" });
        yield* store.upsertTrack({ track: trackB, filePath: "priors-b.flac" });
        const playedAtMs = 1_796_880_050_000;
        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 0,
          playedAtMs,
        });

        const first = yield* store.getHistoryMlPriors(user.id, 0);
        const second = yield* store.getHistoryMlPriors(user.id, 0);
        expect(second).toBe(first);
        expect(first.totalPlays).toBe(1);
        expect(first.artists[0]?.artist).toBe("Original Artist");
        expect(first.tracks[0]?.trackId).toBe(trackA.id);

        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 0,
          playedAtMs: playedAtMs + 1_000,
        });
        const afterPlay = yield* store.getHistoryMlPriors(user.id, 0);
        expect(afterPlay).not.toBe(first);
        expect(afterPlay.totalPlays).toBe(2);
        expect(afterPlay.artists[0]?.artist).toBe("Original Artist");
        expect(afterPlay.artists[0]?.plays).toBe(2);
        expect(afterPlay.tracks[0]?.plays).toBe(2);

        yield* store.applyTrackMetadataUpdate({
          id: trackA.id,
          title: "Retagged Song",
          artist: "Retagged Artist",
          artists: ["Retagged Artist"],
          album: "Retagged Album",
          verifiedAtMs: null,
          source: "manual",
          updatedAtMs: 1_796_880_100_000,
        });
        const afterRetag = yield* store.getHistoryMlPriors(user.id, 0);
        expect(afterRetag).not.toBe(afterPlay);
        expect(afterRetag.artists[0]?.artist).toBe("Retagged Artist");
        expect(afterRetag.artists[0]?.plays).toBe(2);

        yield* store.upsertTrack({
          track: makeTrack("trk_priors_a", {
            title: "Upserted Song",
            artist: "Upserted Artist",
            album: "Upserted Album",
          }),
          filePath: "priors-a.flac",
        });
        const afterUpsert = yield* store.getHistoryMlPriors(user.id, 0);
        expect(afterUpsert).not.toBe(afterRetag);
        expect(afterUpsert.artists[0]?.artist).toBe("Upserted Artist");
        expect(afterUpsert.artists[0]?.plays).toBe(2);

        yield* store.removeTrackById(trackA.id);
        const afterDelete = yield* store.getHistoryMlPriors(user.id, 0);
        expect(afterDelete).not.toBe(afterUpsert);
        expect(afterDelete.artists[0]?.artist).toBe("Original Artist");
        expect(afterDelete.artists[0]?.plays).toBe(2);

        const envelope = yield* decodeMutationEnvelope({
          version: 1,
          mutationId: "mut_priors_play_1",
          userId: user.id,
          issuedAtMs: playedAtMs + 2_000,
          mutation: {
            _tag: "History",
            mutation: {
              _tag: "RecordPlay",
              input: {
                trackId: trackB.id,
                positionMs: 0,
                playedAtMs: playedAtMs + 2_000,
              },
            },
          },
        });
        const applied = yield* store.applyMutation(user.id, envelope);
        expect(applied.receipt.applied).toBe(true);
        const afterMutation = yield* store.getHistoryMlPriors(user.id, 0);
        expect(afterMutation).not.toBe(afterDelete);
        expect(afterMutation.totalPlays).toBe(3);
        expect(afterMutation.artists.map((artist) => artist.artist)).toContain("Second Artist");
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "matchSong uses an exact case-insensitive indexed hit and falls back for punctuation and diacritics",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const exactTrack = makeTrack("trk_match_exact", {
          title: "Grace Note",
          artist: "Erid Ensemble",
        });
        const caseTrack = makeTrack("trk_match_case", {
          title: "Mixed Case Song",
          artist: "Case Artist",
        });
        const foldedTrack = makeTrack("trk_match_folded", {
          title: "Étoile - Bleue",
          artist: "Łéa & Ørchestra",
        });
        const punctuationTrack = makeTrack("trk_match_punct", {
          title: "Grace - Note",
          artist: "Punctuation Artist",
        });
        for (const track of [exactTrack, caseTrack, foldedTrack, punctuationTrack]) {
          yield* store.upsertTrack({
            track,
            filePath: `${track.id}.flac`,
          });
        }

        const exact = yield* store.matchSong("Erid Ensemble", "Grace Note");
        expect(Option.isSome(exact)).toBe(true);
        if (Option.isSome(exact)) {
          expect(exact.value.id).toBe(exactTrack.id);
        }

        const caseInsensitive = yield* store.matchSong("case artist", "mixed case song");
        expect(Option.isSome(caseInsensitive)).toBe(true);
        if (Option.isSome(caseInsensitive)) {
          expect(caseInsensitive.value.id).toBe(caseTrack.id);
        }

        const punctuationFallback = yield* store.matchSong("Punctuation Artist", "Grace Note");
        expect(Option.isSome(punctuationFallback)).toBe(true);
        if (Option.isSome(punctuationFallback)) {
          expect(punctuationFallback.value.id).toBe(punctuationTrack.id);
        }

        const foldedFallback = yield* store.matchSong("Lea Orchestra", "Etoile Bleue");
        expect(Option.isSome(foldedFallback)).toBe(true);
        if (Option.isSome(foldedFallback)) {
          expect(foldedFallback.value.id).toBe(foldedTrack.id);
        }

        const miss = yield* store.matchSong("Nobody", "Nothing");
        expect(Option.isNone(miss)).toBe(true);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "getUserTasteProfile uses idx_play_events_user_played_at with sqlite_stat1 populated",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "taste-plan-user",
          displayName: "Taste Plan User",
          role: "member",
        });
        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
          INSERT INTO play_events (
            user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
          )
          SELECT
            ${user.id},
            'trk_plan_' || (i % 40),
            'Plan Title',
            'Plan Artist',
            'Plan Album',
            1000,
            1000000 + i * 1000,
            0,
            'grace'
          FROM n
        `;
        yield* sql`ANALYZE`;
        const statRows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM sqlite_stat1
        `;
        expect(statRows[0]?.count ?? 0).toBeGreaterThan(0);
        const cutoffMs = 1_000_000 + 500 * 1000;
        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT track_id, played_at_ms
          FROM play_events INDEXED BY idx_play_events_user_played_at
          WHERE user_id = ${user.id}
            AND track_id IS NOT NULL
            AND played_at_ms >= ${cutoffMs}
        `;
        const details = plan.map((row) => row.detail).join("\n");
        expect(details).toContain("SEARCH play_events USING INDEX idx_play_events_user_played_at");
        expect(details).not.toContain("idx_play_events_user_track");
        expect(details).not.toContain("SCAN play_events");
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "priors and taste queries avoid LEFT JOIN tracks and reuse the catalog artist map",
    () => {
      const queries: string[] = [];
      return Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "artist-spy-user",
          displayName: "Artist Spy User",
          role: "member",
        });
        const track = makeTrack("trk_spy_a", {
          title: "Spy A",
          artist: "Spy Artist",
        });
        yield* store.upsertTrack({ track, filePath: "spy-a.flac" });
        yield* store.recordPlay(user.id, {
          trackId: track.id,
          positionMs: 0,
          playedAtMs: 1_796_880_050_000,
        });

        queries.length = 0;
        yield* store.getHistoryMlPriors(user.id, 0);
        const coldPriorsQueries = queries.filter((query) => query.includes("FROM play_events p"));
        expect(coldPriorsQueries).toHaveLength(1);
        expect(coldPriorsQueries[0]).toContain("ORDER BY p.played_at_ms ASC, p.id ASC");
        expect(coldPriorsQueries[0]).not.toContain("LEFT JOIN tracks");
        expect(
          queries.filter((query) => query.includes("SELECT id, artist FROM tracks")),
        ).toHaveLength(1);
        expect(queries.some((query) => query.includes("LEFT JOIN tracks"))).toBe(false);

        yield* store.recordPlay(user.id, {
          trackId: track.id,
          positionMs: 0,
          playedAtMs: 1_796_880_060_000,
        });
        queries.length = 0;
        const incremental = yield* store.getHistoryMlPriors(user.id, 0);
        expect(incremental.totalPlays).toBe(2);
        const deltaPriorsQueries = queries.filter((query) => query.includes("FROM play_events p"));
        expect(deltaPriorsQueries).toHaveLength(1);
        expect(deltaPriorsQueries[0]).toContain("NOT INDEXED");
        expect(deltaPriorsQueries[0]).not.toContain("LEFT JOIN tracks");
        expect(queries.some((query) => query.includes("SELECT id, artist FROM tracks"))).toBe(
          false,
        );

        queries.length = 0;
        const taste = yield* store.getUserTasteProfile(user.id);
        expect(taste.artistPlayCounts.get("spy artist")).toBe(2);
        const historyQueries = queries.filter((query) =>
          query.includes("FROM listening_history h"),
        );
        expect(historyQueries).toHaveLength(1);
        expect(historyQueries[0]).not.toContain("LEFT JOIN");
        expect(historyQueries[0]).not.toContain("tracks");
        expect(queries.some((query) => query.includes("LEFT JOIN tracks"))).toBe(false);
        expect(queries.some((query) => query.includes("SELECT id, artist FROM tracks"))).toBe(
          false,
        );
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
    },
  );

  it.effect(
    "artist map cache reloads once after each catalog mutation and keeps missing-track fallbacks",
    () => {
      const queries: string[] = [];
      return Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "artist-map-refresh",
          displayName: "Artist Map Refresh",
          role: "member",
        });
        const trackA = makeTrack("trk_map_a", {
          title: "Map A",
          artist: "Original Alpha",
          album: "Map Album",
        });
        const trackB = makeTrack("trk_map_b", {
          title: "Map B",
          artist: "Original Beta",
          album: "Map Album",
        });
        const virtualTrack = makeTrack("od_yt_map_vid", {
          title: "Map Virtual",
          artist: "Virtual Artist",
          album: "Map Album",
        });
        const targetTrack = makeTrack("trk_map_target", {
          title: "Map Target",
          artist: "Target Artist",
          album: "Map Album",
        });
        const baseTs = 1_796_880_000_000;
        for (const [track, filePath, offsetMin] of [
          [trackA, "map-a.flac", 1],
          [trackB, "map-b.flac", 2],
          [virtualTrack, "youtube://mapVid", 3],
          [targetTrack, "map-target.flac", 4],
        ] as const) {
          yield* store.upsertTrack({ track, filePath });
          yield* store.recordPlay(user.id, {
            trackId: track.id,
            positionMs: 0,
            playedAtMs: baseTs + offsetMin * 60_000,
          });
        }
        const missingId = "trk_map_missing";
        const missingPlayedAtMs = baseTs + 5 * 60_000;
        yield* sql`
          INSERT INTO play_events (
            user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
          ) VALUES (
            ${user.id}, ${missingId}, 'Map Missing', 'Snapshot Ghost', 'Map Album',
            180000, ${missingPlayedAtMs}, 0, 'import'
          )
        `;
        yield* sql`
          INSERT INTO listening_history (
            user_id, track_id, last_played_at_ms, last_position_ms, play_count
          ) VALUES (${user.id}, ${missingId}, ${missingPlayedAtMs}, 0, 1)
        `;

        const mapQuery = "SELECT id, artist FROM tracks";
        const countMapLoads = () => queries.filter((query) => query.includes(mapQuery)).length;
        const artistPlays = (
          priors: {
            readonly artists: ReadonlyArray<{ readonly artist: string; readonly plays: number }>;
          },
          artist: string,
        ) => priors.artists.find((entry) => entry.artist === artist)?.plays;

        queries.length = 0;
        const coldPriors = yield* store.getHistoryMlPriors(user.id, 0);
        expect(countMapLoads()).toBe(1);
        expect(artistPlays(coldPriors, "Virtual Artist")).toBe(1);
        expect(artistPlays(coldPriors, "Snapshot Ghost")).toBe(1);
        const coldTaste = yield* store.getUserTasteProfile(user.id);
        expect(countMapLoads()).toBe(1);
        expect(coldTaste.artistPlayCounts.get("target artist")).toBe(1);
        expect(coldTaste.artistPlayCounts.has("snapshot ghost")).toBe(false);

        yield* store.applyTrackMetadataUpdate({
          id: trackA.id,
          title: trackA.title,
          artist: "Renamed Alpha",
          artists: ["Renamed Alpha"],
          album: trackA.album,
          verifiedAtMs: null,
          source: "test",
          updatedAtMs: baseTs + 10 * 60_000,
        });
        queries.length = 0;
        const renamedPriors = yield* store.getHistoryMlPriors(user.id, 0);
        expect(countMapLoads()).toBe(1);
        expect(artistPlays(renamedPriors, "Renamed Alpha")).toBe(1);
        expect(artistPlays(renamedPriors, "Original Alpha")).toBeUndefined();
        expect(artistPlays(renamedPriors, "Snapshot Ghost")).toBe(1);
        const renamedTaste = yield* store.getUserTasteProfile(user.id);
        expect(countMapLoads()).toBe(1);
        expect(renamedTaste.artistPlayCounts.get("renamed alpha")).toBe(1);
        expect(renamedTaste.artistPlayCounts.has("original alpha")).toBe(false);
        expect(renamedTaste.artistPlayCounts.has("snapshot ghost")).toBe(false);

        yield* store.upsertTrack({
          track: makeTrack("trk_map_b", {
            title: trackB.title,
            artist: "Upserted Beta",
            album: trackB.album,
            updatedAtMs: baseTs + 11 * 60_000,
          }),
          filePath: "map-b.flac",
        });
        queries.length = 0;
        const upsertedTaste = yield* store.getUserTasteProfile(user.id);
        expect(countMapLoads()).toBe(1);
        expect(upsertedTaste.artistPlayCounts.get("upserted beta")).toBe(1);
        expect(upsertedTaste.artistPlayCounts.has("original beta")).toBe(false);
        const upsertedPriors = yield* store.getHistoryMlPriors(user.id, 0);
        expect(countMapLoads()).toBe(1);
        expect(artistPlays(upsertedPriors, "Upserted Beta")).toBe(1);
        expect(artistPlays(upsertedPriors, "Snapshot Ghost")).toBe(1);

        yield* store.removeTrackById(trackA.id);
        queries.length = 0;
        const deletedPriors = yield* store.getHistoryMlPriors(user.id, 0);
        expect(countMapLoads()).toBe(1);
        expect(artistPlays(deletedPriors, "Renamed Alpha")).toBeUndefined();
        expect(artistPlays(deletedPriors, "Original Alpha")).toBe(1);
        expect(artistPlays(deletedPriors, "Snapshot Ghost")).toBe(1);
        const deletedTaste = yield* store.getUserTasteProfile(user.id);
        expect(countMapLoads()).toBe(1);
        expect(deletedTaste.artistPlayCounts.has("renamed alpha")).toBe(false);
        expect(deletedTaste.artistPlayCounts.has("original alpha")).toBe(false);

        yield* store.transferFavoritesAndRemoveTrack(virtualTrack.id, targetTrack.id);
        queries.length = 0;
        const mergedTaste = yield* store.getUserTasteProfile(user.id);
        expect(countMapLoads()).toBe(1);
        expect(mergedTaste.artistPlayCounts.get("target artist")).toBe(2);
        expect(mergedTaste.artistPlayCounts.has("virtual artist")).toBe(false);
        const mergedPriors = yield* store.getHistoryMlPriors(user.id, 0);
        expect(countMapLoads()).toBe(1);
        expect(artistPlays(mergedPriors, "Target Artist")).toBe(2);
        expect(artistPlays(mergedPriors, "Virtual Artist")).toBeUndefined();
        expect(artistPlays(mergedPriors, "Snapshot Ghost")).toBe(1);

        const ytmExport: YoutubeMusicExport = {
          schemaVersion: 1,
          source: "ytmusic-snippet",
          exportedAt: "2026-12-24T00:00:00Z",
          likedTracks: [
            {
              videoId: "mapVidNew01",
              title: "Map Imported",
              artists: ["Imported Map Artist"],
              album: "Map Album",
              durationMs: 180_000,
              orderIndex: 0,
            },
          ],
          playHistory: [
            {
              videoId: "mapVidNew01",
              title: "Map Imported",
              artists: ["Imported Map Artist"],
              playedAtMs: baseTs + 55 * 60_000,
            },
          ],
          playlists: [],
        };
        const ytmCommit: YoutubeMusicCommit = {
          payload: ytmExport,
          importLiked: true,
          importHistory: true,
          selectedPlaylists: [],
          playlistCollisionMode: "merge",
          queueMissingForAcquisition: true,
        };
        const imported = yield* store.importYoutubeMusic(user.id, ytmExport, ytmCommit, {
          acquisitionAvailable: true,
        });
        expect(imported.report.createdTracks).toBe(1);
        queries.length = 0;
        const ytmPriors = yield* store.getHistoryMlPriors(user.id, 0);
        expect(countMapLoads()).toBe(1);
        expect(artistPlays(ytmPriors, "Imported Map Artist")).toBe(1);
        expect(artistPlays(ytmPriors, "Snapshot Ghost")).toBe(1);
        const ytmTaste = yield* store.getUserTasteProfile(user.id);
        expect(countMapLoads()).toBe(1);
        expect(ytmTaste.artistPlayCounts.get("imported map artist")).toBe(1);
        expect(ytmTaste.artistPlayCounts.has("snapshot ghost")).toBe(false);
        expect(queries.some((query) => query.includes("LEFT JOIN tracks"))).toBe(false);
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
    },
  );

  it.effect(
    "large artist lookups reuse a compact catalog map while small lookups stay chunked",
    () => {
      const queries: string[] = [];
      return Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "large-artist-cache",
          displayName: "Large Artist Cache",
          role: "member",
        });
        yield* sql`
          WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 5000)
          INSERT INTO tracks (
            id, title, artist, album, duration_ms, size_bytes, codec,
            has_lyrics, file_path, updated_at_ms
          )
          SELECT
            printf('trk_bulk_art_%05d', n),
            printf('Bulk %d', n),
            printf('Bulk Artist %d', n % 25),
            'Bulk Album',
            1000,
            100,
            'flac',
            0,
            printf('bulk/%d.flac', n),
            1
          FROM seq
        `;
        yield* sql`
          WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 5000)
          INSERT INTO play_events (
            user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
          )
          SELECT
            ${user.id},
            printf('trk_bulk_art_%05d', n),
            printf('Bulk %d', n),
            printf('Bulk Artist %d', n % 25),
            'Bulk Album',
            1000,
            1000 + n,
            0,
            'grace'
          FROM seq
        `;
        yield* sql`
          WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 5000)
          INSERT INTO listening_history (
            user_id, track_id, last_played_at_ms, last_position_ms, play_count
          )
          SELECT
            ${user.id},
            printf('trk_bulk_art_%05d', n),
            1000 + n,
            0,
            1
          FROM seq
        `;
        const unicodeTracks = [
          ["trk_unicode_é", "Unicode Artist É", 6000],
          ["trk_unicode_🎵", "Emoji Artist", 6001],
        ] as const;
        for (const [id, artist, playedAtMs] of unicodeTracks) {
          yield* sql`
            INSERT INTO tracks (
              id, title, artist, album, duration_ms, size_bytes, codec,
              has_lyrics, file_path, updated_at_ms
            ) VALUES (${id}, 'Unicode', ${artist}, 'Unicode Album', 1000, 100, 'flac', 0, ${id}, 1)
          `;
          yield* sql`
            INSERT INTO play_events (
              user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
            ) VALUES (${user.id}, ${id}, 'Unicode', ${artist}, 'Unicode Album', 1000, ${playedAtMs}, 0, 'grace')
          `;
          yield* sql`
            INSERT INTO listening_history (
              user_id, track_id, last_played_at_ms, last_position_ms, play_count
            ) VALUES (${user.id}, ${id}, ${playedAtMs}, 0, 1)
          `;
        }
        yield* sql`
          INSERT INTO play_events (
            user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
          ) VALUES (
            ${user.id}, 'trk_bulk_missing', 'Missing', 'Bulk Ghost', 'Bulk Album', 1000, 6002, 0, 'grace'
          )
        `;
        yield* sql`
          INSERT INTO listening_history (
            user_id, track_id, last_played_at_ms, last_position_ms, play_count
          ) VALUES (${user.id}, 'trk_bulk_missing', 6002, 0, 1)
        `;

        const mapQuery = "SELECT id, artist FROM tracks";
        const countMapLoads = () => queries.filter((query) => query.includes(mapQuery)).length;
        queries.length = 0;
        const priors = yield* store.getHistoryMlPriors(user.id, 0);
        expect(priors.totalPlays).toBe(5003);
        expect(priors.artists.some((artist) => artist.artist === "Unicode Artist É")).toBe(true);
        expect(priors.artists.some((artist) => artist.artist === "Emoji Artist")).toBe(true);
        expect(priors.artists.some((artist) => artist.artist === "Bulk Ghost")).toBe(true);
        expect(countMapLoads()).toBe(1);
        expect(queries.some((query) => query.includes(`${mapQuery} WHERE id IN`))).toBe(false);

        queries.length = 0;
        const taste = yield* store.getUserTasteProfile(user.id);
        expect(taste.trackPlayCounts.size).toBe(5003);
        expect(taste.artistPlayCounts.get("unicode artist é")).toBe(1);
        expect(taste.artistPlayCounts.get("emoji artist")).toBe(1);
        expect(taste.artistPlayCounts.has("bulk ghost")).toBe(false);
        expect(countMapLoads()).toBe(0);

        yield* store.recordPlay(user.id, {
          trackId: TrackId.make("trk_bulk_art_00001"),
          positionMs: 0,
          playedAtMs: 1000 + 5000,
        });
        queries.length = 0;
        const afterPlay = yield* store.getUserTasteProfile(user.id);
        expect(afterPlay.trackPlayCounts.size).toBe(5003);
        expect(countMapLoads()).toBe(0);

        const previousArtistCount = afterPlay.artistPlayCounts.get("bulk artist 1") ?? 0;
        yield* sql`UPDATE tracks SET artist = 'Bulk Renamed' WHERE id = ${"trk_bulk_art_00001"}`;
        queries.length = 0;
        const renamedTaste = yield* store.getUserTasteProfile(user.id);
        expect(renamedTaste.artistPlayCounts.get("bulk renamed")).toBe(2);
        expect(renamedTaste.artistPlayCounts.get("bulk artist 1")).toBe(previousArtistCount - 2);
        expect(countMapLoads()).toBe(1);
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
    },
  );

  it.effect("compact artist map skips retention when artist name bytes exceed cap", () => {
    const queries: string[] = [];
    return Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const sql = yield* SqlClient.SqlClient;
      const user = yield* store.upsertUser({
        username: "artist-name-cap",
        displayName: "Artist Name Cap",
        role: "member",
      });
      yield* sql`
          WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 4100)
          INSERT INTO tracks (
            id, title, artist, album, duration_ms, size_bytes, codec,
            has_lyrics, file_path, updated_at_ms
          )
          SELECT
            printf('trk_cap_%05d', n),
            printf('Cap %d', n),
            printf('Cap Artist %05d ', n) || hex(zeroblob(300)),
            'Cap Album',
            1000,
            100,
            'flac',
            0,
            printf('cap/%d.flac', n),
            1
          FROM seq
        `;
      yield* sql`
          WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 4100)
          INSERT INTO play_events (
            user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
          )
          SELECT
            ${user.id},
            printf('trk_cap_%05d', n),
            printf('Cap %d', n),
            printf('Cap Artist %05d ', n) || hex(zeroblob(300)),
            'Cap Album',
            1000,
            1000 + n,
            0,
            'grace'
          FROM seq
        `;
      yield* sql`
          WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 4100)
          INSERT INTO listening_history (
            user_id, track_id, last_played_at_ms, last_position_ms, play_count
          )
          SELECT ${user.id}, printf('trk_cap_%05d', n), 1000 + n, 0, 1 FROM seq
        `;

      const mapQuery = "SELECT id, artist FROM tracks";
      const countMapLoads = () => queries.filter((query) => query.includes(mapQuery)).length;
      queries.length = 0;
      const priors = yield* store.getHistoryMlPriors(user.id, 0);
      expect(priors.totalPlays).toBe(4100);
      expect(countMapLoads()).toBe(1);

      queries.length = 0;
      const taste = yield* store.getUserTasteProfile(user.id);
      expect(taste.trackPlayCounts.size).toBe(4100);
      expect(taste.artistPlayCounts.size).toBe(4100);
      expect(countMapLoads()).toBe(1);
    }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
  });

  it.effect("getUserTasteProfile retries when a catalog rename races with history reads", () => {
    const queries: string[] = [];
    let rename: (() => Effect.Effect<void, LibraryStore.LibraryStoreError>) | undefined;
    let triggered = false;
    const afterQuery: AfterQueryHook = (query) => {
      if (triggered || !query.includes("FROM listening_history h")) return undefined;
      triggered = true;
      return Effect.suspend(() => rename?.() ?? Effect.void);
    };
    return Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const user = yield* store.upsertUser({
        username: "race-taste-user",
        displayName: "Race Taste User",
        role: "member",
      });
      const track = makeTrack("trk_race_taste", {
        title: "Race Taste",
        artist: "Before Race",
        album: "Race Album",
      });
      yield* store.upsertTrack({ track, filePath: "race-taste.flac" });
      yield* store.recordPlay(user.id, {
        trackId: track.id,
        positionMs: 0,
        playedAtMs: 1_796_880_050_000,
      });
      rename = () =>
        store
          .applyTrackMetadataUpdate({
            id: track.id,
            title: track.title,
            artist: "After Race",
            artists: ["After Race"],
            album: track.album,
            verifiedAtMs: null,
            source: "test",
            updatedAtMs: 1_796_880_060_000,
          })
          .pipe(Effect.asVoid);

      queries.length = 0;
      const profile = yield* store.getUserTasteProfile(user.id);
      expect(triggered).toBe(true);
      expect(profile.artistPlayCounts.get("after race")).toBe(1);
      expect(profile.artistPlayCounts.has("before race")).toBe(false);
      expect(queries.filter((query) => query.includes("FROM listening_history h"))).toHaveLength(2);
    }).pipe(Effect.provide(makeSpiedStoreLayer(queries, afterQuery)));
  });

  it.effect("getHistoryMlPriors retries when a catalog rename races with artist lookup", () => {
    const queries: string[] = [];
    let rename: (() => Effect.Effect<void, LibraryStore.LibraryStoreError>) | undefined;
    let triggered = false;
    const afterQuery: AfterQueryHook = (query) => {
      if (triggered || !query.includes("SELECT id, artist FROM tracks")) return undefined;
      triggered = true;
      return Effect.suspend(() => rename?.() ?? Effect.void);
    };
    return Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const user = yield* store.upsertUser({
        username: "race-priors-user",
        displayName: "Race Priors User",
        role: "member",
      });
      const track = makeTrack("trk_race_priors", {
        title: "Race Priors",
        artist: "Before Priors Race",
        album: "Race Album",
      });
      yield* store.upsertTrack({ track, filePath: "race-priors.flac" });
      yield* store.recordPlay(user.id, {
        trackId: track.id,
        positionMs: 0,
        playedAtMs: 1_796_880_050_000,
      });
      rename = () =>
        store
          .applyTrackMetadataUpdate({
            id: track.id,
            title: track.title,
            artist: "After Priors Race",
            artists: ["After Priors Race"],
            album: track.album,
            verifiedAtMs: null,
            source: "test",
            updatedAtMs: 1_796_880_060_000,
          })
          .pipe(Effect.asVoid);

      queries.length = 0;
      const priors = yield* store.getHistoryMlPriors(user.id, 0);
      expect(triggered).toBe(true);
      expect(priors.artists.some((artist) => artist.artist === "After Priors Race")).toBe(true);
      expect(priors.artists.some((artist) => artist.artist === "Before Priors Race")).toBe(false);
      expect(
        queries.filter((query) => query.includes("SELECT id, artist FROM tracks")),
      ).toHaveLength(2);
    }).pipe(Effect.provide(makeSpiedStoreLayer(queries, afterQuery)));
  });

  it.effect(
    "getHistoryMlPriors falls back to a cold rebuild when a rename races with a dirty delta scan",
    () => {
      const queries: string[] = [];
      let rename: (() => Effect.Effect<void, LibraryStore.LibraryStoreError>) | undefined;
      let triggered = false;
      const afterQuery: AfterQueryHook = (query) => {
        if (triggered || !query.includes("FROM play_events p NOT INDEXED")) return undefined;
        triggered = true;
        return Effect.suspend(() => rename?.() ?? Effect.void);
      };
      return Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "race-delta-user",
          displayName: "Race Delta User",
          role: "member",
        });
        const track = makeTrack("trk_race_delta", {
          title: "Race Delta",
          artist: "Before Delta Race",
          album: "Race Album",
        });
        yield* store.upsertTrack({ track, filePath: "race-delta.flac" });
        yield* store.recordPlay(user.id, {
          trackId: track.id,
          positionMs: 0,
          playedAtMs: 1_796_880_050_000,
        });
        const cold = yield* store.getHistoryMlPriors(user.id, 0);
        expect(cold.artists.some((artist) => artist.artist === "Before Delta Race")).toBe(true);
        yield* store.recordPlay(user.id, {
          trackId: track.id,
          positionMs: 0,
          playedAtMs: 1_796_880_050_000 + 60_000,
        });
        rename = () =>
          store
            .applyTrackMetadataUpdate({
              id: track.id,
              title: track.title,
              artist: "After Delta Race",
              artists: ["After Delta Race"],
              album: track.album,
              verifiedAtMs: null,
              source: "test",
              updatedAtMs: 1_796_880_060_000,
            })
            .pipe(Effect.asVoid);

        queries.length = 0;
        const after = yield* store.getHistoryMlPriors(user.id, 0);
        expect(triggered).toBe(true);
        expect(after.totalPlays).toBe(2);
        expect(after.artists.some((artist) => artist.artist === "After Delta Race")).toBe(true);
        expect(after.artists.some((artist) => artist.artist === "Before Delta Race")).toBe(false);
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries, afterQuery)));
    },
  );

  it.effect(
    "getUserTasteProfile caches per-user results and invalidates on every history, favorite, and track-artist mutation",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const t0 = 1_800_000_000_000;
        yield* TestClock.setTime(t0);
        const user = yield* store.upsertUser({
          username: "taste-cache-user",
          displayName: "Taste Cache User",
          role: "member",
        });
        const trackA = makeTrack("trk_taste_a", {
          title: "Taste A",
          artist: "Artist A",
          album: "Taste Album",
        });
        const trackB = makeTrack("trk_taste_b", {
          title: "Taste B",
          artist: "Artist B",
          album: "Taste Album",
        });
        const trackC = makeTrack("trk_taste_c", {
          title: "Taste C",
          artist: "Artist C",
          album: "Taste Album",
        });
        yield* store.upsertTrack({ track: trackA, filePath: "taste-a.flac" });
        yield* store.upsertTrack({ track: trackB, filePath: "taste-b.flac" });
        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 0,
          playedAtMs: t0 - 60_000,
        });

        const first = yield* store.getUserTasteProfile(user.id);
        expect(first.trackPlayCounts.get(trackA.id)).toBe(1);
        expect(first.artistPlayCounts.get("artist a")).toBe(1);
        expect(first.recentlyPlayedTrackIds.has(trackA.id)).toBe(true);
        expect(yield* store.getUserTasteProfile(user.id)).toBe(first);

        yield* TestClock.setTime(t0 + 60_000);
        expect(yield* store.getUserTasteProfile(user.id)).toBe(first);

        yield* TestClock.setTime(t0 - 60_000 + 6 * 3_600_000 + 1);
        const expired = yield* store.getUserTasteProfile(user.id);
        expect(expired).not.toBe(first);
        expect(expired.recentlyPlayedTrackIds.has(trackA.id)).toBe(false);

        yield* TestClock.setTime(t0);
        const rewound = yield* store.getUserTasteProfile(user.id);
        expect(rewound).not.toBe(expired);
        expect(rewound.recentlyPlayedTrackIds.has(trackA.id)).toBe(true);

        yield* store.setFavorite(user.id, trackA.id, true);
        const favorited = yield* store.getUserTasteProfile(user.id);
        expect(favorited).not.toBe(rewound);
        expect(favorited.favoriteTrackIds.has(trackA.id)).toBe(true);

        yield* store.setFavorite(user.id, trackA.id, false);
        const unfavorited = yield* store.getUserTasteProfile(user.id);
        expect(unfavorited.favoriteTrackIds.has(trackA.id)).toBe(false);

        yield* store.applyTrackMetadataUpdate({
          id: trackA.id,
          title: "Retagged A",
          artist: "Retagged Artist",
          artists: ["Retagged Artist"],
          album: "Taste Album",
          verifiedAtMs: null,
          source: "manual",
          updatedAtMs: t0 + 1,
        });
        const retagged = yield* store.getUserTasteProfile(user.id);
        expect(retagged).not.toBe(unfavorited);
        expect(retagged.artistPlayCounts.has("retagged artist")).toBe(true);
        expect(retagged.artistPlayCounts.has("artist a")).toBe(false);

        yield* store.upsertTrack({
          track: makeTrack("trk_taste_a", {
            title: "Upserted A",
            artist: "Upserted Artist",
            album: "Taste Album",
            updatedAtMs: t0 + 2,
          }),
          filePath: "taste-a.flac",
        });
        const upserted = yield* store.getUserTasteProfile(user.id);
        expect(upserted).not.toBe(retagged);
        expect(upserted.artistPlayCounts.has("upserted artist")).toBe(true);
        expect(upserted.artistPlayCounts.has("retagged artist")).toBe(false);

        yield* store.recordPlay(user.id, {
          trackId: trackB.id,
          positionMs: 0,
          playedAtMs: t0 - 30_000,
        });
        const playedB = yield* store.getUserTasteProfile(user.id);
        expect(playedB.trackPlayCounts.get(trackB.id)).toBe(1);
        expect(playedB.artistPlayCounts.has("artist b")).toBe(true);

        yield* store.removeTrackBatch([trackB.id]);
        const removedB = yield* store.getUserTasteProfile(user.id);
        expect(removedB).not.toBe(playedB);
        expect(removedB.artistPlayCounts.has("artist b")).toBe(false);

        yield* store.upsertTrack({ track: trackC, filePath: "taste-c.flac" });
        yield* store.setFavorite(user.id, trackA.id, true);
        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 0,
          playedAtMs: t0 - 20_000,
        });
        const beforeTransfer = yield* store.getUserTasteProfile(user.id);
        expect(beforeTransfer.favoriteTrackIds.has(trackA.id)).toBe(true);
        yield* store.transferFavoritesAndRemoveTrack(trackA.id, trackC.id);
        const transferred = yield* store.getUserTasteProfile(user.id);
        expect(transferred).not.toBe(beforeTransfer);
        expect(transferred.favoriteTrackIds.has(trackC.id)).toBe(true);
        expect(transferred.favoriteTrackIds.has(trackA.id)).toBe(false);
        expect(transferred.trackPlayCounts.get(trackC.id)).toBeGreaterThan(0);
        expect(transferred.recentlyPlayedTrackIds.has(trackC.id)).toBe(true);
        expect(transferred.recentlyPlayedTrackIds.has(trackA.id)).toBe(false);

        const favoriteEnvelope = yield* decodeMutationEnvelope({
          version: 1,
          mutationId: "mut_taste_favorite_1",
          userId: user.id,
          issuedAtMs: t0 + 10,
          mutation: {
            _tag: "Favorite",
            mutation: {
              _tag: "SetFavorite",
              trackId: trackC.id,
              favorite: false,
            },
          },
        });
        yield* store.applyMutation(user.id, favoriteEnvelope);
        const afterFavoriteMutation = yield* store.getUserTasteProfile(user.id);
        expect(afterFavoriteMutation).not.toBe(transferred);
        expect(afterFavoriteMutation.favoriteTrackIds.has(trackC.id)).toBe(false);

        const historyEnvelope = yield* decodeMutationEnvelope({
          version: 1,
          mutationId: "mut_taste_history_1",
          userId: user.id,
          issuedAtMs: t0 + 20,
          mutation: {
            _tag: "History",
            mutation: {
              _tag: "RecordPlay",
              input: {
                trackId: trackC.id,
                positionMs: 0,
                playedAtMs: t0 - 10_000,
              },
            },
          },
        });
        yield* store.applyMutation(user.id, historyEnvelope);
        const afterHistoryMutation = yield* store.getUserTasteProfile(user.id);
        expect(afterHistoryMutation).not.toBe(afterFavoriteMutation);
        expect(afterHistoryMutation.trackPlayCounts.get(trackC.id)).toBe(
          (afterFavoriteMutation.trackPlayCounts.get(trackC.id) ?? 0) + 1,
        );

        const trackD = makeTrack("trk_taste_d", {
          title: "Imported Song",
          artist: "Imported Artist",
          album: "Imported Album",
        });
        yield* store.upsertTrack({ track: trackD, filePath: "taste-d.flac" });
        const beforeImport = yield* store.getUserTasteProfile(user.id);
        const payload: YoutubeMusicExport = {
          schemaVersion: 1,
          source: "ytmusic-snippet",
          exportedAt: "2026-12-24T00:00:00Z",
          likedTracks: [
            {
              videoId: "dQw4w9WgXcQ",
              title: "Imported Song",
              artists: ["Imported Artist"],
              album: "Imported Album",
              durationMs: 200_000,
              orderIndex: 0,
            },
          ],
          playlists: [],
        };
        const commitOptions: YoutubeMusicCommit = {
          payload,
          importLiked: true,
          importHistory: false,
          selectedPlaylists: [],
          playlistCollisionMode: "merge",
        };
        const imported = yield* store.importYoutubeMusic(user.id, payload, commitOptions);
        expect(imported.report.likedTracks.matched).toBe(1);
        const afterImport = yield* store.getUserTasteProfile(user.id);
        expect(afterImport).not.toBe(beforeImport);
        expect(afterImport.favoriteTrackIds.has(trackD.id)).toBe(true);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "listTracksMissingLyrics and deleteOrphanedCovers use partial indexes and remove only unreferenced covers",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        yield* store.upsertTrack({
          track: makeTrack("trk_missing_1", { hasLyrics: false, updatedAtMs: 300 }),
          filePath: "missing-1.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_missing_2", { hasLyrics: true, updatedAtMs: 400 }),
          filePath: "missing-2.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_missing_3", { hasLyrics: false, updatedAtMs: 500 }),
          filePath: "youtube://vidMissing1",
        });
        const missing = yield* store.listTracksMissingLyrics(10);
        expect(missing.map((row) => row.track.id)).toEqual([TrackId.make("trk_missing_1")]);

        const activeHash = "a1b2c3d4e5f6a1b2c3d4e5f6";
        const orphanHash = "ffffffffffffffffffffffff";
        yield* store.upsertTrack({
          track: makeTrack("trk_cover_owner", { coverHash: activeHash }),
          filePath: "cover-owner.flac",
        });
        yield* store.upsertCover({
          hash: activeHash,
          mimeType: "image/webp",
          data: new Uint8Array([1]),
          sizeBytes: 1,
        });
        yield* store.upsertCover({
          hash: orphanHash,
          mimeType: "image/webp",
          data: new Uint8Array([2]),
          sizeBytes: 1,
        });
        expect(yield* store.deleteOrphanedCovers()).toBe(1);
        expect(yield* store.deleteOrphanedCovers()).toBe(0);
        const remainingCovers = yield* sql<{ readonly hash: string }>`
          SELECT hash FROM covers ORDER BY hash
        `;
        expect(remainingCovers.map((row) => row.hash)).toEqual([activeHash]);

        const missingPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT id FROM tracks
          WHERE has_lyrics = 0 AND file_path NOT LIKE 'youtube://%'
          ORDER BY updated_at_ms DESC
          LIMIT 10
        `;
        expect(missingPlan.map((row) => row.detail).join("\n")).toContain(
          "idx_tracks_missing_lyrics_updated",
        );
        const orphanPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          DELETE FROM covers
          WHERE NOT EXISTS (SELECT 1 FROM tracks t WHERE t.cover_hash = covers.hash)
        `;
        expect(orphanPlan.map((row) => row.detail).join("\n")).toContain("idx_tracks_cover_hash");
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "listTracksMissingLyrics excludes cooled IDs before limit and keyset-paginates past them",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const total = 80;
        for (let index = 0; index < total; index += 1) {
          const suffix = String(index).padStart(3, "0");
          yield* store.upsertTrack({
            track: makeTrack(`trk_lyrics_${suffix}`, { updatedAtMs: 1_000 + index }),
            filePath: `lyrics-${suffix}.flac`,
          });
        }
        const excluded = Array.from({ length: 10 }, (_, offset) =>
          TrackId.make(`trk_lyrics_${String(total - 1 - offset).padStart(3, "0")}`),
        );

        const firstPage = yield* store.listTracksMissingLyrics(64, {
          excludeTrackIds: excluded,
        });
        expect(firstPage).toHaveLength(64);
        expect(firstPage[0]?.track.id).toBe(TrackId.make("trk_lyrics_069"));
        expect(firstPage[63]?.track.id).toBe(TrackId.make("trk_lyrics_006"));
        expect(firstPage.some((row) => excluded.includes(row.track.id))).toBe(false);

        const allEligible = yield* store.listTracksMissingLyrics(70, {
          excludeTrackIds: excluded,
        });
        expect(allEligible).toHaveLength(70);
        expect(allEligible[0]?.track.id).toBe(TrackId.make("trk_lyrics_069"));
        expect(allEligible[69]?.track.id).toBe(TrackId.make("trk_lyrics_000"));

        const keysetPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT id FROM tracks
          WHERE has_lyrics = 0 AND file_path NOT LIKE 'youtube://%'
            AND (updated_at_ms < 1_500 OR (updated_at_ms = 1_500 AND rowid > 1))
          ORDER BY updated_at_ms DESC, rowid ASC
          LIMIT 64
        `;
        expect(keysetPlan.map((row) => row.detail).join("\n")).toContain(
          "idx_tracks_missing_lyrics_updated",
        );
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "allows multiple on-demand tracks to share a youtube:// file_path while keeping physical paths unique",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        yield* store.upsertTrack({
          track: makeTrack("od_yt_ZuPKbxSbN5I", { title: "Back to You Again" }),
          filePath: "youtube://ZuPKbxSbN5I",
        });
        yield* store.upsertTrack({
          track: makeTrack("od_yt_q_0LSzyy7FA", { title: "Back to You Again" }),
          filePath: "youtube://3zXU14RlWDk",
        });
        // Reassigning the second virtual track to the same YouTube video ID must succeed.
        yield* store.upsertTrack({
          track: makeTrack("od_yt_q_0LSzyy7FA", { title: "Back to You Again" }),
          filePath: "youtube://ZuPKbxSbN5I",
        });
        const first = yield* store.getTrackFile(TrackId.make("od_yt_ZuPKbxSbN5I"));
        const second = yield* store.getTrackFile(TrackId.make("od_yt_q_0LSzyy7FA"));
        expect(Option.getOrUndefined(first)?.filePath).toBe("youtube://ZuPKbxSbN5I");
        expect(Option.getOrUndefined(second)?.filePath).toBe("youtube://ZuPKbxSbN5I");

        // Physical library files must remain unique by file_path.
        yield* store.upsertTrack({
          track: makeTrack("trk_phys_1"),
          filePath: "Artist/Album/01.flac",
        });
        const duplicatePhysical = yield* Effect.exit(
          store.upsertTrack({
            track: makeTrack("trk_phys_2"),
            filePath: "Artist/Album/01.flac",
          }),
        );
        expect(duplicatePhysical._tag).toBe("Failure");
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "listTracksByArtist preserves exact parity using artist lookup indexes and avoids full scans",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;

        yield* store.upsertTrack({
          track: makeTrack("trk_la_1", {
            title: "Solo B",
            artist: "Art",
            album: "Beta",
            discNumber: 1,
            trackNumber: 2,
          }),
          filePath: "la/1.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_la_2", {
            title: "Solo A",
            artist: "  art  ",
            album: "Alpha",
            discNumber: 1,
            trackNumber: 1,
          }),
          filePath: "la/2.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_la_3", {
            title: "Collab",
            artist: "Artist One, Art",
            artists: ["Artist One", "Art"],
            album: "Alpha",
            discNumber: 2,
            trackNumber: 1,
          }),
          filePath: "la/3.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_la_4", {
            title: "Substring Trap",
            artist: "Artist One",
            album: "Alpha",
            discNumber: 1,
            trackNumber: 3,
          }),
          filePath: "la/4.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_la_5", {
            title: "Combined Comma Name",
            artist: "A, B",
            album: "Gamma",
            discNumber: 1,
            trackNumber: 1,
          }),
          filePath: "la/5.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_la_6", {
            title: "Smart Trap",
            artist: "Smart",
            artists: ["Smart", "Earth"],
            album: "Gamma",
            discNumber: 1,
            trackNumber: 2,
          }),
          filePath: "la/6.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_la_7", {
            title: "Title Z",
            artist: "Art",
            album: "Beta",
            discNumber: 1,
            trackNumber: 2,
          }),
          filePath: "la/7.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_la_8", {
            title: "Padded Collab",
            artist: "Other,   ArT  ",
            artists: ["Other", "  ArT  "],
            album: "Alpha",
            discNumber: 1,
            trackNumber: 4,
          }),
          filePath: "la/8.flac",
        });

        // Case-insensitive, whitespace-trimmed, multi-artist collab, substring traps excluded, sort order preserved.
        const artTracks = yield* store.listTracksByArtist("  aRt  ");
        expect(artTracks.map((t) => String(t.id))).toEqual([
          "trk_la_2",
          "trk_la_8",
          "trk_la_3",
          "trk_la_1",
          "trk_la_7",
        ]);

        // Combined comma artist string matches as a whole, not split on commas.
        const combinedTracks = yield* store.listTracksByArtist("a, b");
        expect(combinedTracks.map((t) => String(t.id))).toEqual(["trk_la_5"]);
        expect(yield* store.listTracksByArtist("a")).toEqual([]);
        expect(yield* store.listTracksByArtist("b")).toEqual([]);

        // Display name of collab matches via LOWER(artist).
        const collabDisplay = yield* store.listTracksByArtist("artist one, art");
        expect(collabDisplay.map((t) => String(t.id))).toEqual(["trk_la_3"]);

        // Collaborator lookup matches via track_artists.
        const artistOne = yield* store.listTracksByArtist("ARTIST ONE");
        expect(artistOne.map((t) => String(t.id))).toEqual(["trk_la_4", "trk_la_3"]);

        // Missing, empty, and whitespace-only inputs.
        expect(yield* store.listTracksByArtist("Does Not Exist")).toEqual([]);
        expect(yield* store.listTracksByArtist("")).toEqual([]);
        expect(yield* store.listTracksByArtist("   \t  ")).toEqual([]);

        // Query plan must use both lower(artist) indexes without scanning tracks.
        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT id FROM (
            SELECT id AS matched_id FROM tracks WHERE LOWER(artist) = 'art'
            UNION
            SELECT track_id AS matched_id FROM track_artists WHERE LOWER(artist) = 'art'
          ) matched
          CROSS JOIN tracks ON tracks.id = matched.matched_id
          ORDER BY album ASC, disc_number ASC, track_number ASC, title ASC
        `;
        const planText = plan.map((row) => row.detail).join("\n");
        expect(planText).toContain("idx_tracks_lower_artist");
        expect(planText).toContain("idx_track_artists_lower_artist");
        expect(planText).not.toContain("SCAN tracks");
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "findExistingArtists matches case-insensitively, handles empty and chunked lists, and uses covering index",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;

        yield* store.upsertTrack({
          track: makeTrack("trk_fa_1", { artist: "Alpha Artist", album: "One" }),
          filePath: "fa/1.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_fa_2", {
            artist: "Beta, Gamma",
            artists: ["Beta", "Gamma"],
            album: "Two",
          }),
          filePath: "fa/2.flac",
        });

        expect((yield* store.findExistingArtists([])).size).toBe(0);
        expect((yield* store.findExistingArtists(["", "   "])).size).toBe(0);

        const found = yield* store.findExistingArtists([
          "  alpha artist  ",
          "ALPHA ARTIST",
          "gamma",
          "Missing Artist",
          "",
        ]);
        expect(found).toEqual(new Set(["alpha artist", "gamma"]));

        // Verify chunking across >500 inputs.
        const many = Array.from({ length: 550 }, (_, idx) => `Missing ${idx}`);
        many[525] = "BeTa";
        const foundMany = yield* store.findExistingArtists(many);
        expect(foundMany).toEqual(new Set(["beta"]));

        const plan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT DISTINCT LOWER(artist) AS lower_name
          FROM artist_summary
          WHERE LOWER(artist) IN ('alpha artist', 'gamma')
        `;
        const planText = plan.map((row) => row.detail).join("\n");
        expect(planText).toContain("idx_artist_summary_lower_artist");
        expect(planText).not.toContain("SCAN artist_summary");
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "writeTrackSyncEventsTx forces idx_sync_events_entity and preserves sync_events parity across upserts and removals",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "sync-idx-user",
          displayName: "Sync Idx User",
          role: "member",
        });

        // Seed unrelated TrackUpserted events without ANALYZE.
        for (let i = 0; i < 1_000; i += 200) {
          const placeholders = Array.from({ length: 200 }, () => "(?, ?, ?)").join(", ");
          const params: Array<string | number> = [];
          for (let j = 0; j < 200; j += 1) {
            const idx = i + j;
            params.push("TrackUpserted", `trk_seed_${idx}`, 1_700_000_000_000 + idx);
          }
          yield* sql.unsafe(
            `INSERT INTO sync_events (event_tag, entity_id, created_at_ms) VALUES ${placeholders}`,
            params,
          );
        }

        const trackA = makeTrack("trk_ev_a", { title: "Event A" });
        const trackB = makeTrack("trk_ev_b", { title: "Event B" });
        yield* store.upsertTrackBatch([
          { input: { track: trackA, filePath: "ev/a.flac" } },
          { input: { track: trackB, filePath: "ev/b.flac" } },
        ]);
        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 0,
          playedAtMs: 1_796_880_050_000,
        });

        // Duplicate upsert in one batch + repeated upsert keeps exactly one TrackUpserted per entity.
        yield* store.upsertTrackBatch([
          { input: { track: { ...trackA, title: "Event A v2" }, filePath: "ev/a.flac" } },
          { input: { track: { ...trackA, title: "Event A v3" }, filePath: "ev/a.flac" } },
        ]);
        const evAfterUpsert = yield* sql<{
          readonly event_tag: string;
          readonly entity_id: string;
        }>`
          SELECT event_tag, entity_id
          FROM sync_events
          WHERE entity_id IN ('trk_ev_a', 'trk_ev_b')
          ORDER BY cursor ASC
        `;
        expect(evAfterUpsert).toEqual([
          { event_tag: "TrackUpserted", entity_id: "trk_ev_b" },
          { event_tag: "HistoryChanged", entity_id: "trk_ev_a" },
          { event_tag: "TrackUpserted", entity_id: "trk_ev_a" },
        ]);

        // Removal replaces prior TrackUpserted with a single TrackRemoved and keeps HistoryChanged intact.
        yield* store.removeTrackBatch([trackA.id, trackA.id]);
        const evAfterRemove = yield* sql<{
          readonly event_tag: string;
          readonly entity_id: string;
        }>`
          SELECT event_tag, entity_id
          FROM sync_events
          WHERE entity_id IN ('trk_ev_a', 'trk_ev_b')
          ORDER BY cursor ASC
        `;
        expect(evAfterRemove).toEqual([
          { event_tag: "TrackUpserted", entity_id: "trk_ev_b" },
          { event_tag: "HistoryChanged", entity_id: "trk_ev_a" },
          { event_tag: "TrackRemoved", entity_id: "trk_ev_a" },
        ]);

        // Run EXPLAIN QUERY PLAN DELETE last so bun:sqlite's cached statement does not precede a COMMIT.
        const eqp = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          DELETE FROM sync_events INDEXED BY idx_sync_events_entity
          WHERE entity_id IN ('trk_ev_a', 'trk_ev_b')
            AND event_tag IN ('TrackUpserted', 'TrackRemoved')
        `;
        const eqpText = eqp.map((row) => row.detail).join("\n");
        expect(eqpText).toContain("idx_sync_events_entity");
        expect(eqpText).not.toContain("idx_sync_events_tag_cursor");
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "refreshAlbumSummaries uses row-value IN (VALUES ...) with exact parity for single, 100, duplicate, and absent pairs",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;

        // Single pair with inherited cover excluded from cover_hash aggregate.
        const singleTrack1 = makeTrack("trk_as_single_1", {
          artist: "Solo Artist",
          album: "Solo Album",
          durationMs: 120_000,
          coverHash: "own_cov",
        });
        const singleTrack2 = makeTrack("trk_as_single_2", {
          artist: "Solo Artist",
          album: "Solo Album",
          durationMs: 180_000,
          coverHash: "aaa_inherited",
        });
        yield* store.upsertTrackBatch([
          {
            input: {
              track: singleTrack1,
              filePath: "as/single_1.flac",
            },
          },
          {
            input: {
              track: singleTrack2,
              filePath: "as/single_2.flac",
            },
          },
        ]);
        yield* sql`UPDATE tracks SET cover_inherited = 1 WHERE id = ${singleTrack2.id}`;
        yield* store.upsertTrackBatch([
          {
            input: {
              track: { ...singleTrack1, title: "Grace Note Updated" },
              filePath: "as/single_1.flac",
            },
          },
        ]);

        const singleRow = yield* sql<{
          readonly artist: string;
          readonly album: string;
          readonly track_count: number;
          readonly duration_ms: number;
          readonly cover_hash: string | null;
        }>`
          SELECT artist, album, track_count, duration_ms, cover_hash
          FROM album_summary
          WHERE artist = 'Solo Artist' AND album = 'Solo Album'
        `;
        expect(singleRow).toEqual([
          {
            artist: "Solo Artist",
            album: "Solo Album",
            track_count: 2,
            duration_ms: 300_000,
            cover_hash: "own_cov",
          },
        ]);

        // 100 album pairs (exact ALBUM_SUMMARY_CHUNK boundary) plus duplicates inside the batch.
        const hundredItems = Array.from({ length: 100 }, (_, i) => ({
          input: {
            track: makeTrack(`trk_as_100_${i}`, {
              artist: `Artist ${i}`,
              album: `Album ${i}`,
              durationMs: 100_000 + i * 1_000,
              coverHash: `cov_${i}`,
            }),
            filePath: `as/h_${i}.flac`,
          },
        }));
        hundredItems.push({
          input: {
            track: makeTrack("trk_as_100_dup", {
              artist: "Artist 0",
              album: "Album 0",
              durationMs: 50_000,
              coverHash: "cov_0_b",
            }),
            filePath: "as/h_0_dup.flac",
          },
        });
        yield* store.upsertTrackBatch(hundredItems);

        const summaryCount = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt FROM album_summary
        `;
        expect(summaryCount[0]?.cnt).toBe(101);

        const album0 = yield* sql<{
          readonly track_count: number;
          readonly duration_ms: number;
          readonly cover_hash: string | null;
        }>`
          SELECT track_count, duration_ms, cover_hash
          FROM album_summary
          WHERE artist = 'Artist 0' AND album = 'Album 0'
        `;
        expect(album0).toEqual([{ track_count: 2, duration_ms: 150_000, cover_hash: "cov_0" }]);

        // Removing the single album deletes its album_summary entry cleanly.
        yield* store.removeTrackBatch(["trk_as_single_1", "trk_as_single_2"] as Array<TrackId>);
        const removedRow = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt
          FROM album_summary
          WHERE artist = 'Solo Artist' AND album = 'Solo Album'
        `;
        expect(removedRow[0]?.cnt).toBe(0);

        // Verify EXPLAIN QUERY PLAN for single pair and 100 pairs uses idx_tracks_artist_album without MULTI-INDEX OR.
        const singleEqp = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT artist, album, COUNT(*) AS track_count, COALESCE(SUM(duration_ms), 0) AS duration_ms,
                 MIN(CASE WHEN cover_inherited = 0 THEN cover_hash END) AS cover_hash
          FROM tracks
          WHERE (artist, album) IN (VALUES ('Artist 0', 'Album 0'))
          GROUP BY artist, album
        `;
        const singleEqpText = singleEqp.map((r) => r.detail).join("\n");
        expect(singleEqpText).toContain("idx_tracks_artist_album");
        expect(singleEqpText).not.toContain("MULTI-INDEX OR");

        const pairParams: Array<string> = [];
        for (let i = 0; i < 100; i += 1) {
          pairParams.push(`Artist ${i}`, `Album ${i}`);
        }
        const placeholders = Array.from({ length: 100 }, () => "(?, ?)").join(", ");
        const multiEqp = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN
           SELECT artist, album, COUNT(*) AS track_count, COALESCE(SUM(duration_ms), 0) AS duration_ms,
                  MIN(CASE WHEN cover_inherited = 0 THEN cover_hash END) AS cover_hash
           FROM tracks
           WHERE (artist, album) IN (VALUES ${placeholders})
           GROUP BY artist, album`,
          pairParams,
        );
        const multiEqpText = multiEqp.map((r) => r.detail).join("\n");
        expect(multiEqpText).toContain("idx_tracks_artist_album");
        expect(multiEqpText).not.toContain("MULTI-INDEX OR");

        // Duplicate and absent pairs return exact matching rows without errors.
        const dupAbsentRows = yield* sql<{
          readonly artist: string;
          readonly album: string;
          readonly track_count: number;
          readonly duration_ms: number;
        }>`
          SELECT artist, album, COUNT(*) AS track_count, COALESCE(SUM(duration_ms), 0) AS duration_ms
          FROM tracks
          WHERE (artist, album) IN (VALUES ('Artist 0', 'Album 0'), ('Artist 0', 'Album 0'), ('Missing Artist', 'Missing Album'))
          GROUP BY artist, album
        `;
        expect(dupAbsentRows).toEqual([
          { artist: "Artist 0", album: "Album 0", track_count: 2, duration_ms: 150_000 },
        ]);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "preserves the original favorite timestamp when an existing favorite is saved again",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "favorite-timestamp-user",
          displayName: "Favorite Timestamp User",
          role: "member",
        });
        const track = makeTrack("trk_favorite_timestamp", { title: "Favorite Timestamp" });
        yield* store.upsertTrack({ track, filePath: "favorite-timestamp.flac" });
        const t0 = 1_800_000_000_000;
        yield* TestClock.setTime(t0);
        yield* store.setFavorite(user.id, track.id, true);
        yield* TestClock.setTime(t0 + 60_000);
        yield* store.setFavorite(user.id, track.id, true);
        const repeated = yield* store.listFavoriteEntries(user.id);
        expect(repeated.find((entry) => entry.trackId === track.id)?.createdAtMs).toBe(t0);

        yield* store.setFavorite(user.id, track.id, false);
        yield* TestClock.setTime(t0 + 120_000);
        yield* store.setFavorite(user.id, track.id, true);
        const reFavorited = yield* store.listFavoriteEntries(user.id);
        expect(reFavorited.find((entry) => entry.trackId === track.id)?.createdAtMs).toBe(
          t0 + 120_000,
        );
      }).pipe(Effect.provide(testServicesLayer)),
  );
});

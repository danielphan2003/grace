import * as BunServices from "@effect/platform-bun/BunServices";
import { Track, TrackId, decodeMutationEnvelope } from "@grace/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import {
  bunSqliteDriver,
  makeTestConfigLayer,
  makeTestServicesLayer,
} from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as LibraryStore from "./LibraryStore.ts";

const makeTrack = (id: string, overrides: Partial<Parameters<typeof Track.make>[0]> = {}): Track =>
  Track.make({
    id: TrackId.make(id),
    title: `Track ${id}`,
    artist: "Perf Artist",
    album: "Perf Album",
    durationMs: 120_000,
    sizeBytes: 1_000_000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 1_796_880_000_000,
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

const seedBulkTracks = (sql: SqlClient.SqlClient, startIndex: number, count: number) =>
  Effect.gen(function* () {
    const chunkSize = 1_000;
    for (let offset = 0; offset < count; offset += chunkSize) {
      const chunkStart = startIndex + offset;
      const chunkEnd = chunkStart + Math.min(chunkSize, count - offset) - 1;
      yield* sql`
        WITH RECURSIVE n(i) AS (
          SELECT ${chunkStart}
          UNION ALL
          SELECT i + 1 FROM n WHERE i < ${chunkEnd}
        )
        INSERT INTO tracks (
          id, title, artist, album, duration_ms, size_bytes, codec,
          has_lyrics, file_path, updated_at_ms, mtime_ms
        )
        SELECT
          'trk_bulk_' || i,
          'Bulk Title ' || i,
          'Bulk Artist',
          'Bulk Album',
          180000,
          1000000,
          'flac',
          0,
          '/bulk/' || i || '.flac',
          1,
          0
        FROM n
      `;
    }
  });

const seedBulkFavorites = (sql: SqlClient.SqlClient, userId: string) =>
  sql`
    INSERT OR IGNORE INTO favorite_tracks (user_id, track_id, created_at_ms)
    SELECT ${userId}, id, 1796880000000 + CAST(substr(id, 10) AS INTEGER)
    FROM tracks
    WHERE id LIKE 'trk_bulk_%'
  `;

const applyFavoriteEvent = (
  state: Set<string>,
  event:
    | { readonly _tag: "FavoritesChanged"; readonly trackIds: ReadonlyArray<TrackId> }
    | {
        readonly _tag: "FavoriteToggled";
        readonly trackId: TrackId;
        readonly favorite: boolean;
      },
) => {
  if (event._tag === "FavoritesChanged") {
    state.clear();
    for (const trackId of event.trackIds) state.add(trackId);
    return;
  }
  if (event.favorite) state.add(event.trackId);
  else state.delete(event.trackId);
};

const decodeTrackIdPayload = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(TrackId)),
);

describe("@grace/server/library/FavoritesTogglePerf", () => {
  it.effect(
    "setFavorite performs single-row DB work and writes a compact FavoriteToggled event",
    () => {
      const queries: string[] = [];
      return Effect.gen(function* () {
        yield* TestClock.setTime(1_800_000_000_000);
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "fav-perf-user",
          displayName: "Fav Perf User",
          role: "member",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_fav_target"),
          filePath: "fav-target.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_fav_existing"),
          filePath: "fav-existing.flac",
        });
        yield* store.setFavorite(user.id, TrackId.make("trk_fav_existing"), true);

        queries.length = 0;
        const added = yield* store.setFavorite(user.id, TrackId.make("trk_fav_target"), true);
        expect(added.trackId).toBe(TrackId.make("trk_fav_target"));
        expect(added.favorite).toBe(true);
        expect(added.updatedAtMs).toBeGreaterThan(0);
        expect(queries.some((query) => query.includes("ORDER BY created_at_ms DESC"))).toBe(false);
        expect(
          queries.filter((query) => query.includes("INSERT INTO favorite_tracks")).length,
        ).toBe(1);
        expect(queries.filter((query) => query.includes("INSERT INTO sync_events")).length).toBe(1);
        expect(queries.some((query) => query.includes("'FavoritesChanged'"))).toBe(false);
        expect(queries.length).toBeLessThanOrEqual(4);

        const written = yield* sql<{
          readonly event_tag: string;
          readonly payload_json: string | null;
        }>`
          SELECT event_tag, payload_json
          FROM sync_events
          WHERE user_id = ${user.id}
          ORDER BY cursor DESC
          LIMIT 1
        `;
        expect(written).toHaveLength(1);
        expect(written[0]?.event_tag).toBe("FavoriteToggled");
        expect(written[0]?.payload_json?.length ?? 0).toBeLessThan(120);

        queries.length = 0;
        const removed = yield* store.setFavorite(user.id, TrackId.make("trk_fav_target"), false);
        expect(removed.favorite).toBe(false);
        expect(queries.some((query) => query.includes("ORDER BY created_at_ms DESC"))).toBe(false);
        expect(
          queries.filter((query) => query.includes("DELETE FROM favorite_tracks")).length,
        ).toBe(1);
        expect(queries.some((query) => query.includes("'FavoritesChanged'"))).toBe(false);
        expect(queries.length).toBeLessThanOrEqual(4);
        const remaining = yield* store.listFavorites(user.id);
        expect(remaining).toEqual([TrackId.make("trk_fav_existing")]);
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
    },
  );

  it.effect(
    "preserves favorite timestamp semantics across duplicate favorite, unfavorite, and refavorite",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "fav-ts-user",
          displayName: "Fav Ts User",
          role: "member",
        });
        const trackId = TrackId.make("trk_fav_ts");
        yield* store.upsertTrack({
          track: makeTrack(trackId),
          filePath: "fav-ts.flac",
        });

        const t0 = 1_800_000_000_000;
        yield* TestClock.setTime(t0);
        const first = yield* store.setFavorite(user.id, trackId, true);
        expect(first.updatedAtMs).toBe(t0);

        yield* TestClock.setTime(t0 + 60_000);
        const duplicate = yield* store.setFavorite(user.id, trackId, true);
        expect(duplicate.updatedAtMs).toBe(t0);
        const entries = yield* store.listFavoriteEntries(user.id);
        expect(entries).toEqual([{ trackId, createdAtMs: t0 }]);

        const duplicateEvent = yield* store.listSyncEvents(user.id, 0, 200, {
          favoriteEvents: "delta",
        });
        const duplicateToggles = duplicateEvent.events.filter(
          (event) => event._tag === "FavoriteToggled",
        );
        expect(duplicateToggles).toHaveLength(1);
        expect(duplicateToggles[0]).toMatchObject({
          _tag: "FavoriteToggled",
          trackId,
          favorite: true,
          updatedAtMs: t0,
        });

        yield* TestClock.setTime(t0 + 120_000);
        const removed = yield* store.setFavorite(user.id, trackId, false);
        expect(removed.updatedAtMs).toBe(t0 + 120_000);

        yield* TestClock.setTime(t0 + 180_000);
        const again = yield* store.setFavorite(user.id, trackId, true);
        expect(again.updatedAtMs).toBe(t0 + 180_000);
        const refreshed = yield* store.listFavoriteEntries(user.id);
        expect(refreshed).toEqual([{ trackId, createdAtMs: t0 + 180_000 }]);
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "concurrent toggles coalesce per track and delta replay matches the full snapshot",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "fav-concurrent-user",
          displayName: "Fav Concurrent User",
          role: "member",
        });
        const tracks = [
          makeTrack("trk_conc_a"),
          makeTrack("trk_conc_b"),
          makeTrack("trk_conc_c"),
          makeTrack("trk_conc_d"),
        ];
        for (const track of tracks) {
          yield* store.upsertTrack({ track, filePath: `${track.id}.flac` });
        }

        yield* Effect.forEach(tracks, (track) => store.setFavorite(user.id, track.id, true), {
          concurrency: "unbounded",
        });
        yield* Effect.all(
          [
            store.setFavorite(user.id, tracks[0]!.id, false),
            store.setFavorite(user.id, tracks[1]!.id, true),
            store.setFavorite(user.id, tracks[2]!.id, false),
            store.setFavorite(user.id, tracks[3]!.id, true),
          ],
          { concurrency: "unbounded" },
        );

        const full = yield* store.listFavorites(user.id);
        expect(new Set(full)).toEqual(new Set([tracks[1]!.id, tracks[3]!.id]));

        const deltaFeed = yield* store.listSyncEvents(user.id, 0, 200, {
          favoriteEvents: "delta",
        });
        expect(deltaFeed.events.some((event) => event._tag === "FavoritesChanged")).toBe(false);
        const replayed = new Set<string>();
        for (const event of deltaFeed.events) {
          if (event._tag === "FavoritesChanged" || event._tag === "FavoriteToggled") {
            applyFavoriteEvent(replayed, event);
          }
        }
        expect(replayed).toEqual(new Set(full));

        const snapshotFeed = yield* store.listSyncEvents(user.id, 0, 200);
        const snapshotEvents = snapshotFeed.events.filter(
          (event) => event._tag === "FavoritesChanged",
        );
        expect(snapshotEvents).toHaveLength(1);
        if (snapshotEvents[0]?._tag === "FavoritesChanged") {
          expect(new Set(snapshotEvents[0].trackIds)).toEqual(new Set(full));
        }

        const compactRows = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt
          FROM sync_events
          WHERE user_id = ${user.id} AND event_tag = 'FavoriteToggled'
        `;
        expect(compactRows[0]?.cnt).toBe(4);
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "serves legacy FavoritesChanged baselines to delta clients before newer compact toggles",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "fav-legacy-user",
          displayName: "Fav Legacy User",
          role: "member",
        });
        const trackA = makeTrack("trk_legacy_a");
        const trackB = makeTrack("trk_legacy_b");
        const trackC = makeTrack("trk_legacy_c");
        for (const track of [trackA, trackB, trackC]) {
          yield* store.upsertTrack({ track, filePath: `${track.id}.flac` });
        }
        yield* sql`
          INSERT INTO favorite_tracks (user_id, track_id, created_at_ms)
          VALUES (${user.id}, ${trackA.id}, 1000), (${user.id}, ${trackB.id}, 2000)
        `;
        yield* sql`
          INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
          VALUES (
            'FavoritesChanged',
            ${user.id},
            ${user.id},
            ${JSON.stringify([trackA.id, trackB.id])},
            3000
          )
        `;

        yield* store.setFavorite(user.id, trackC.id, true);

        const deltaFeed = yield* store.listSyncEvents(user.id, 0, 200, {
          favoriteEvents: "delta",
        });
        const favoriteEvents = deltaFeed.events.filter(
          (event) => event._tag === "FavoritesChanged" || event._tag === "FavoriteToggled",
        );
        expect(favoriteEvents.map((event) => event._tag)).toEqual([
          "FavoritesChanged",
          "FavoriteToggled",
        ]);
        const replayed = new Set<string>();
        for (const event of favoriteEvents) {
          applyFavoriteEvent(replayed, event);
        }
        expect(replayed).toEqual(new Set([trackA.id, trackB.id, trackC.id]));

        const legacySnapshot = yield* store.listSyncEvents(user.id, 0, 200);
        const snapshotFavoriteEvents = legacySnapshot.events.filter(
          (event) => event._tag === "FavoritesChanged",
        );
        expect(snapshotFavoriteEvents).toHaveLength(1);
        if (snapshotFavoriteEvents[0]?._tag === "FavoritesChanged") {
          expect(new Set(snapshotFavoriteEvents[0].trackIds)).toEqual(
            new Set([trackA.id, trackB.id, trackC.id]),
          );
        }
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect("rejects malformed FavoriteToggled payloads in delta mode with LibraryStoreError", () =>
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const sql = yield* SqlClient.SqlClient;
      const user = yield* store.upsertUser({
        username: "fav-bad-payload",
        displayName: "Fav Bad Payload",
        role: "member",
      });
      for (const payload of [
        null,
        "not-json",
        JSON.stringify({ favorite: "yes", updatedAtMs: 1 }),
        JSON.stringify({ favorite: true, updatedAtMs: 1.5 }),
      ]) {
        yield* sql`DELETE FROM sync_events WHERE user_id = ${user.id}`;
        yield* sql`
            INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
            VALUES ('FavoriteToggled', ${"trk_bad_fav"}, ${user.id}, ${payload}, 1)
          `;
        const exit = yield* Effect.exit(
          store.listSyncEvents(user.id, 0, 200, { favoriteEvents: "delta" }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          expect(error?._tag).toBe("LibraryStoreError");
        }
      }
    }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "toggling with 10k and 100k favorites stays single-row and avoids full snapshot rewrites",
    () => {
      const queries: string[] = [];
      return Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "fav-large-user",
          displayName: "Fav Large User",
          role: "member",
        });
        yield* seedBulkTracks(sql, 0, 10_000);
        yield* seedBulkFavorites(sql, user.id);
        yield* store.upsertTrack({
          track: makeTrack("trk_large_toggle_a"),
          filePath: "large-toggle-a.flac",
        });
        yield* store.upsertTrack({
          track: makeTrack("trk_large_toggle_b"),
          filePath: "large-toggle-b.flac",
        });

        queries.length = 0;
        const tenK = yield* store.setFavorite(user.id, TrackId.make("trk_large_toggle_a"), true);
        expect(tenK.favorite).toBe(true);
        expect(queries.some((query) => query.includes("ORDER BY created_at_ms DESC"))).toBe(false);
        expect(queries.some((query) => query.includes("'FavoritesChanged'"))).toBe(false);
        expect(queries.length).toBeLessThanOrEqual(4);

        const tenKEvent = yield* sql<{ readonly payload_json: string | null }>`
          SELECT payload_json
          FROM sync_events
          WHERE user_id = ${user.id} AND event_tag = 'FavoriteToggled'
          ORDER BY cursor DESC
          LIMIT 1
        `;
        expect(tenKEvent[0]?.payload_json?.length ?? 0).toBeLessThan(120);

        yield* seedBulkTracks(sql, 10_000, 90_000);
        yield* seedBulkFavorites(sql, user.id);
        const countRows = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt
          FROM favorite_tracks
          WHERE user_id = ${user.id}
        `;
        expect(countRows[0]?.cnt).toBe(100_001);

        queries.length = 0;
        const hundredK = yield* store.setFavorite(
          user.id,
          TrackId.make("trk_large_toggle_b"),
          true,
        );
        expect(hundredK.favorite).toBe(true);
        expect(queries.some((query) => query.includes("ORDER BY created_at_ms DESC"))).toBe(false);
        expect(queries.some((query) => query.includes("'FavoritesChanged'"))).toBe(false);
        expect(
          queries.filter((query) => query.includes("INSERT INTO favorite_tracks")).length,
        ).toBe(1);
        expect(queries.length).toBeLessThanOrEqual(4);

        const compactFeed = yield* store.listSyncEvents(user.id, 0, 200, {
          favoriteEvents: "delta",
        });
        const toggleEvents = compactFeed.events.filter((event) => event._tag === "FavoriteToggled");
        expect(toggleEvents).toHaveLength(2);
        const snapshot = yield* store.listFavoriteEntries(user.id);
        expect(snapshot).toHaveLength(100_002);
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
    },
  );

  it.effect(
    "compacts compact toggle rows at the threshold and keeps delta and legacy replay coherent",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "fav-compact-user",
          displayName: "Fav Compact User",
          role: "member",
        });
        const threshold = LibraryStore.FAVORITE_TOGGLE_COMPACTION_THRESHOLD;
        expect(threshold).toBeGreaterThan(2);
        yield* seedBulkTracks(sql, 0, threshold + 2);
        const baseMs = 1_800_000_000_000;
        yield* sql`
          INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
          VALUES ('FavoritesChanged', ${user.id}, ${user.id}, '[]', 1)
        `;

        const favoriteTrackIds: Array<TrackId> = [];
        let compactionCursor = 0;
        for (let index = 0; index < threshold; index += 1) {
          yield* TestClock.setTime(baseMs + index * 1_000);
          const trackId = TrackId.make(`trk_bulk_${index}`);
          favoriteTrackIds.push(trackId);
          const result = yield* store.setFavorite(user.id, trackId, true);
          expect(result.updatedAtMs).toBe(baseMs + index * 1_000);
          if (index < threshold - 1) {
            const rows = yield* sql<{ readonly cnt: number }>`
              SELECT COUNT(*) AS cnt
              FROM sync_events
              WHERE user_id = ${user.id} AND event_tag = 'FavoriteToggled'
            `;
            expect(rows[0]?.cnt).toBe(index + 1);
          } else {
            compactionCursor = result.cursor;
          }
        }

        const postCompactionRows = yield* sql<{
          readonly event_tag: string;
          readonly payload_json: string | null;
        }>`
          SELECT event_tag, payload_json
          FROM sync_events
          WHERE user_id = ${user.id}
            AND event_tag IN ('FavoritesChanged', 'FavoriteToggled')
          ORDER BY cursor ASC
        `;
        expect(postCompactionRows).toHaveLength(1);
        expect(postCompactionRows[0]?.event_tag).toBe("FavoritesChanged");
        const compactionCursorRows = yield* sql<{ readonly cursor: number }>`
          SELECT cursor FROM sync_events
          WHERE user_id = ${user.id} AND event_tag = 'FavoritesChanged'
        `;
        expect(compactionCursorRows[0]?.cursor).toBe(compactionCursor);
        const expectedFull = yield* store.listFavorites(user.id);
        expect(expectedFull).toEqual([...favoriteTrackIds].reverse());
        const payloadIds = yield* decodeTrackIdPayload(postCompactionRows[0]?.payload_json ?? "");
        expect(payloadIds).toEqual(expectedFull);

        const nextIndex = threshold;
        yield* TestClock.setTime(baseMs + nextIndex * 1_000);
        const nextTrackId = TrackId.make(`trk_bulk_${nextIndex}`);
        favoriteTrackIds.push(nextTrackId);
        const nextResult = yield* store.setFavorite(user.id, nextTrackId, true);
        expect(nextResult.cursor).toBeGreaterThan(compactionCursor);
        const deltaFeed = yield* store.listSyncEvents(user.id, 0, 200, {
          favoriteEvents: "delta",
        });
        expect(deltaFeed.events.filter((event) => event._tag === "FavoritesChanged")).toHaveLength(
          1,
        );
        expect(deltaFeed.events.filter((event) => event._tag === "FavoriteToggled")).toHaveLength(
          1,
        );
        const replayed = new Set<string>();
        for (const event of deltaFeed.events) {
          if (event._tag === "FavoritesChanged" || event._tag === "FavoriteToggled") {
            applyFavoriteEvent(replayed, event);
          }
        }
        expect(replayed).toEqual(new Set(favoriteTrackIds));

        const legacyFeed = yield* store.listSyncEvents(user.id, 0, 200);
        const legacyFavoriteEvents = legacyFeed.events.filter(
          (event) => event._tag === "FavoritesChanged" || event._tag === "FavoriteToggled",
        );
        expect(legacyFavoriteEvents).toHaveLength(1);
        expect(legacyFavoriteEvents[0]?._tag).toBe("FavoritesChanged");
        if (legacyFavoriteEvents[0]?._tag === "FavoritesChanged") {
          expect(new Set(legacyFavoriteEvents[0].trackIds)).toEqual(new Set(favoriteTrackIds));
        }

        const coldFeed = yield* store.listSyncEvents(user.id, compactionCursor - 1, 200, {
          favoriteEvents: "delta",
        });
        const coldReplay = new Set<string>();
        for (const event of coldFeed.events) {
          if (event._tag === "FavoritesChanged" || event._tag === "FavoriteToggled") {
            applyFavoriteEvent(coldReplay, event);
          }
        }
        expect(coldReplay).toEqual(new Set(favoriteTrackIds));
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "applyMutation favorite preserves duplicate timestamps and returns the compaction cursor",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "fav-mutation-compact",
          displayName: "Fav Mutation Compact",
          role: "member",
        });
        const threshold = LibraryStore.FAVORITE_TOGGLE_COMPACTION_THRESHOLD;
        yield* seedBulkTracks(sql, 1_000, threshold + 1);
        const favoriteEnvelope = (mutationId: string, trackId: TrackId, favorite: boolean) =>
          decodeMutationEnvelope({
            version: 1,
            mutationId,
            userId: user.id,
            issuedAtMs: 1,
            mutation: {
              _tag: "Favorite",
              mutation: { _tag: "SetFavorite", trackId, favorite },
            },
          });
        const baseMs = 1_800_000_000_000;
        const firstTrackId = TrackId.make("trk_bulk_1000");
        yield* TestClock.setTime(baseMs);
        const first = yield* store.applyMutation(
          user.id,
          yield* favoriteEnvelope("mut_fav_compact_1", firstTrackId, true),
        );
        expect(first.receipt.applied).toBe(true);
        expect(first.favoriteDelta).toEqual({
          trackId: firstTrackId,
          favorite: true,
          updatedAtMs: baseMs,
        });

        yield* TestClock.setTime(baseMs + 1_000);
        const duplicate = yield* store.applyMutation(
          user.id,
          yield* favoriteEnvelope("mut_fav_compact_2", firstTrackId, true),
        );
        expect(duplicate.favoriteDelta?.updatedAtMs).toBe(baseMs);
        expect(yield* store.listFavoriteEntries(user.id)).toEqual([
          { trackId: firstTrackId, createdAtMs: baseMs },
        ]);

        for (let index = 1; index <= threshold - 2; index += 1) {
          yield* TestClock.setTime(baseMs + (index + 1) * 1_000);
          yield* store.setFavorite(user.id, TrackId.make(`trk_bulk_${1_000 + index}`), true);
        }
        const beforeCompaction = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt
          FROM sync_events
          WHERE user_id = ${user.id} AND event_tag = 'FavoriteToggled'
        `;
        expect(beforeCompaction[0]?.cnt).toBe(threshold - 1);

        const lastMs = baseMs + 500_000;
        const lastTrackId = TrackId.make(`trk_bulk_${1_000 + threshold - 1}`);
        yield* TestClock.setTime(lastMs);
        const compacted = yield* store.applyMutation(
          user.id,
          yield* favoriteEnvelope("mut_fav_compact_last", lastTrackId, true),
        );
        expect(compacted.receipt.applied).toBe(true);
        expect(compacted.favoriteDelta?.updatedAtMs).toBe(lastMs);
        const snapshotRows = yield* sql<{
          readonly cursor: number;
          readonly payload_json: string | null;
        }>`
          SELECT cursor, payload_json
          FROM sync_events
          WHERE user_id = ${user.id} AND event_tag = 'FavoritesChanged'
        `;
        expect(snapshotRows).toHaveLength(1);
        expect(snapshotRows[0]?.cursor).toBe(compacted.receipt.cursor);
        const compactRows = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt
          FROM sync_events
          WHERE user_id = ${user.id} AND event_tag = 'FavoriteToggled'
        `;
        expect(compactRows[0]?.cnt).toBe(0);
        const payloadIds = yield* decodeTrackIdPayload(snapshotRows[0]?.payload_json ?? "");
        expect(new Set(payloadIds)).toEqual(new Set(yield* store.listFavorites(user.id)));
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "bulk favorite transfer replaces compact toggles with one legacy snapshot and preserves timestamps",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "fav-transfer-compact",
          displayName: "Fav Transfer Compact",
          role: "member",
        });
        const sourceTrackId = TrackId.make("trk_transfer_source");
        const otherTrackId = TrackId.make("trk_transfer_other");
        const targetTrackId = TrackId.make("trk_transfer_target");
        for (const id of [sourceTrackId, otherTrackId, targetTrackId]) {
          yield* store.upsertTrack({
            track: makeTrack(id),
            filePath: `${id}.flac`,
          });
        }
        const baseMs = 1_800_000_000_000;
        yield* TestClock.setTime(baseMs);
        yield* store.setFavorite(user.id, sourceTrackId, true);
        yield* TestClock.setTime(baseMs + 1_000);
        yield* store.setFavorite(user.id, otherTrackId, true);
        const toggleRows = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt
          FROM sync_events
          WHERE user_id = ${user.id} AND event_tag = 'FavoriteToggled'
        `;
        expect(toggleRows[0]?.cnt).toBe(2);

        yield* TestClock.setTime(baseMs + 2_000);
        const transferred = yield* store.transferFavoritesAndRemoveTrack(
          sourceTrackId,
          targetTrackId,
        );
        expect(transferred.updatedFavorites).toHaveLength(1);
        const rows = yield* sql<{
          readonly event_tag: string;
          readonly payload_json: string | null;
        }>`
          SELECT event_tag, payload_json
          FROM sync_events
          WHERE user_id = ${user.id}
            AND event_tag IN ('FavoritesChanged', 'FavoriteToggled')
          ORDER BY cursor ASC
        `;
        expect(rows).toHaveLength(1);
        expect(rows[0]?.event_tag).toBe("FavoritesChanged");
        const payloadIds = yield* decodeTrackIdPayload(rows[0]?.payload_json ?? "");
        expect(new Set(payloadIds)).toEqual(new Set([otherTrackId, targetTrackId]));
        expect(yield* store.listFavoriteEntries(user.id)).toEqual([
          { trackId: otherTrackId, createdAtMs: baseMs + 1_000 },
          { trackId: targetTrackId, createdAtMs: baseMs },
        ]);
        const deltaFeed = yield* store.listSyncEvents(user.id, 0, 200, {
          favoriteEvents: "delta",
        });
        expect(
          deltaFeed.events.filter(
            (event) => event._tag === "FavoritesChanged" || event._tag === "FavoriteToggled",
          ),
        ).toHaveLength(1);
        expect(deltaFeed.events.some((event) => event._tag === "FavoriteToggled")).toBe(false);
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect("threshold compaction replaces malformed compact rows with a coherent snapshot", () =>
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const sql = yield* SqlClient.SqlClient;
      const user = yield* store.upsertUser({
        username: "fav-malformed-compact",
        displayName: "Fav Malformed Compact",
        role: "member",
      });
      const threshold = LibraryStore.FAVORITE_TOGGLE_COMPACTION_THRESHOLD;
      yield* seedBulkTracks(sql, 2_000, 1);
      for (let index = 0; index < threshold - 1; index += 1) {
        yield* sql`
          INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
          VALUES ('FavoriteToggled', ${`trk_bad_seed_${index}`}, ${user.id}, ${"not-json"}, 1)
        `;
      }
      const trackId = TrackId.make("trk_bulk_2000");
      yield* TestClock.setTime(1_800_000_000_000);
      const result = yield* store.setFavorite(user.id, trackId, true);
      const rows = yield* sql<{
        readonly event_tag: string;
        readonly payload_json: string | null;
      }>`
        SELECT event_tag, payload_json
        FROM sync_events
        WHERE user_id = ${user.id}
          AND event_tag IN ('FavoritesChanged', 'FavoriteToggled')
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.event_tag).toBe("FavoritesChanged");
      const snapshotCursorRows = yield* sql<{ readonly cursor: number }>`
        SELECT cursor FROM sync_events
        WHERE user_id = ${user.id} AND event_tag = 'FavoritesChanged'
      `;
      expect(snapshotCursorRows[0]?.cursor).toBe(result.cursor);
      const deltaFeed = yield* store.listSyncEvents(user.id, 0, 200, {
        favoriteEvents: "delta",
      });
      expect(deltaFeed.events.filter((event) => event._tag === "FavoritesChanged")).toHaveLength(1);
      expect(deltaFeed.events.some((event) => event._tag === "FavoriteToggled")).toBe(false);
      if (deltaFeed.events[0]?._tag === "FavoritesChanged") {
        expect(deltaFeed.events[0].trackIds).toEqual([trackId]);
      }
    }).pipe(Effect.provide(makeTestServicesLayer())),
  );
});

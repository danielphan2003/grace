import { Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { describe, expect, it } from "../testing/effectTest.ts";
import { testServicesLayer } from "../testing/app.testkit.ts";
import * as LibraryStore from "./LibraryStore.ts";

const makeTrack = (id: string): Track =>
  Track.make({
    id: TrackId.make(id),
    title: `Track ${id}`,
    artist: "Erid Ensemble",
    album: "Tau Ceti Sessions",
    durationMs: 200_000,
    sizeBytes: 1_000_000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 1_796_880_000_000,
  });

describe("@grace/server/library/SyncEventsHardening", () => {
  it.effect("recordPlay deduplicates repeated clientPlayId retries without double-counting", () =>
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const sql = yield* SqlClient.SqlClient;
      const user = yield* store.upsertUser({
        username: "dedupe-user",
        displayName: "Dedupe User",
        role: "member",
      });
      const other = yield* store.upsertUser({
        username: "dedupe-other",
        displayName: "Dedupe Other",
        role: "member",
      });
      const track = makeTrack("trk_dedupe_play");
      yield* store.upsertTrack({ track, filePath: "dedupe.flac" });

      const first = yield* store.recordPlay(user.id, {
        trackId: track.id,
        positionMs: 1_200,
        playedAtMs: 1_796_880_000_100,
        clientPlayId: "play_retry_1",
      });
      expect(first.deduped).toBe(false);
      expect(first.entry.playCount).toBe(1);

      const duplicate = yield* store.recordPlay(user.id, {
        trackId: track.id,
        positionMs: 1_200,
        playedAtMs: 1_796_880_000_100,
        clientPlayId: "play_retry_1",
      });
      expect(duplicate.deduped).toBe(true);
      expect(duplicate.entry.playCount).toBe(1);
      expect(duplicate.cursor).toBe(first.cursor);

      const otherUser = yield* store.recordPlay(other.id, {
        trackId: track.id,
        positionMs: 1_200,
        playedAtMs: 1_796_880_000_100,
        clientPlayId: "play_retry_1",
      });
      expect(otherUser.deduped).toBe(false);

      const next = yield* store.recordPlay(user.id, {
        trackId: track.id,
        positionMs: 2_400,
        playedAtMs: 1_796_880_000_200,
        clientPlayId: "play_retry_2",
      });
      expect(next.deduped).toBe(false);
      expect(next.entry.playCount).toBe(2);

      const events = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM play_events
          WHERE user_id = ${user.id} AND track_id = ${track.id}
        `;
      expect(events[0]?.count).toBe(2);
      const history = yield* store.listHistory(user.id, 10);
      expect(history).toEqual([
        {
          trackId: track.id,
          lastPlayedAtMs: 1_796_880_000_200,
          lastPositionMs: 2_400,
          playCount: 2,
        },
      ]);
    }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "listSyncEvents returns a full 2000-event page and resumes exactly at the boundary",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "sync-full-user",
          displayName: "Sync Full User",
          role: "member",
        });
        const start = yield* store.getGlobalSyncCursor();
        yield* sql`
          WITH RECURSIVE seq(i) AS (
            SELECT 1
            UNION ALL
            SELECT i + 1 FROM seq WHERE i < 2000
          )
          INSERT INTO tracks (
            id, title, artist, album, duration_ms, size_bytes, codec, file_path, updated_at_ms
          )
          SELECT
            'trk_full_' || i,
            'Full ' || i,
            'Artist',
            'Album',
            200000,
            1000000,
            'flac',
            'full-' || i || '.flac',
            1796880000000 + i
          FROM seq
        `;
        yield* sql`
          WITH RECURSIVE seq(i) AS (
            SELECT 1
            UNION ALL
            SELECT i + 1 FROM seq WHERE i < 2001
          )
          INSERT INTO sync_events (event_tag, entity_id, user_id, created_at_ms)
          SELECT 'TrackUpserted', 'trk_full_' || MIN(i, 2000), NULL, 1796880000000 + i
          FROM seq
        `;

        const firstPage = yield* store.listSyncEvents(user.id, start, 5000);
        expect(firstPage.hasMore).toBe(true);
        expect(firstPage.events).toHaveLength(2000);
        expect(firstPage.cursor).toBe(start + 2000);
        expect(firstPage.events[0]?.cursor).toBe(start + 1);
        expect(firstPage.events[1999]?.cursor).toBe(start + 2000);

        const secondPage = yield* store.listSyncEvents(user.id, firstPage.cursor, 2000);
        expect(secondPage.hasMore).toBe(false);
        expect(secondPage.events).toHaveLength(1);
        expect(secondPage.cursor).toBe(start + 2001);
        expect(secondPage.events[0]?.cursor).toBe(start + 2001);

        const emptyPage = yield* store.listSyncEvents(user.id, secondPage.cursor, 2000);
        expect(emptyPage.events).toEqual([]);
        expect(emptyPage.hasMore).toBe(false);
        expect(emptyPage.cursor).toBe(secondPage.cursor);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect("listSyncEvents surfaces malformed event payloads as a typed store failure", () =>
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const sql = yield* SqlClient.SqlClient;
      const user = yield* store.upsertUser({
        username: "sync-malformed-user",
        displayName: "Sync Malformed User",
        role: "member",
      });
      yield* sql`
          INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
          VALUES ('FavoritesChanged', ${user.id}, ${user.id}, '{not-json', 1796880000000)
        `;
      const exit = yield* Effect.exit(store.listSyncEvents(user.id, 0, 2000));
      expect(Exit.isFailure(exit)).toBe(true);
    }).pipe(Effect.provide(testServicesLayer)),
  );
});

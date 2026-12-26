import { Track, TrackId, decodeMutationEnvelope } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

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
          WHERE type = 'index' AND name = 'idx_sync_events_user_cursor_ordered'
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
        expect(maxDetails).toContain("idx_sync_events_user_cursor_ordered");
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
        expect(listDetails).toContain("idx_sync_events_user_cursor_ordered");
        expect(listDetails).not.toContain("MULTI-INDEX OR");
        expect(listDetails).not.toMatch(/SCAN sync_events\b/);
        expect(
          listDetails.match(/SEARCH sync_events USING INDEX idx_sync_events_user_cursor_ordered/g)
            ?.length,
        ).toBeGreaterThanOrEqual(2);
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
});

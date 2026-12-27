import {
  HistoryMlPriorsResponse,
  SyncDeltaResponse,
  Track,
  TrackId,
  type YoutubeMusicCommit,
  type YoutubeMusicExport,
} from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { describe, expect, it } from "../testing/effectTest.ts";
import { testServicesLayer } from "../testing/app.testkit.ts";
import * as LibraryStore from "./LibraryStore.ts";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const BASE_TS = 1_796_880_000_000;

const decodeHistoryMlPriors = Schema.decodeUnknownEffect(HistoryMlPriorsResponse);
const decodeSyncDelta = Schema.decodeUnknownEffect(SyncDeltaResponse);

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
    sampleRateHz: 48_000,
    bitDepth: 24,
    bitrateKbps: 1024,
    codec: "flac",
    replayGainTrackDb: -3.5,
    replayGainAlbumDb: -3.1,
    replayGainTrackPeak: 0.91,
    replayGainAlbumPeak: 0.95,
    hasLyrics: true,
    lyricsFormat: "lrc",
    coverHash: "cov_0001",
    updatedAtMs: BASE_TS,
    audioUpdatedAtMs: BASE_TS,
    ...overrides,
  });

describe("@grace/server/library/HistoryMlPriorsAndSyncDelta", () => {
  it.effect(
    "getHistoryMlPriors incremental accumulator stays bit-for-bit identical to cold rebuilds",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "ml-parity-user",
          displayName: "ML Parity User",
          role: "member",
        });

        const probeTrack = makeTrack("trk_ml_probe", {
          title: "Probe",
          artist: "Alpha Quartet",
        });
        const trackA = makeTrack("trk_ml_a", { title: "Song A", artist: "Alpha Quartet" });
        const trackB = makeTrack("trk_ml_b", { title: "Song B", artist: "Beta Trio" });
        const trackC = makeTrack("trk_ml_c", { title: "Song C", artist: "Gamma Duo" });
        for (const [track, filePath] of [
          [probeTrack, "ml/probe.flac"],
          [trackA, "ml/a.flac"],
          [trackB, "ml/b.flac"],
          [trackC, "ml/c.flac"],
        ] as const) {
          yield* store.upsertTrack({ track, filePath });
        }

        const forceColdAndCompare = Effect.fn("forceColdAndCompare")(function* (
          incremental: HistoryMlPriorsResponse,
          tzOffsetMin = 0,
        ) {
          // Validate unchecked response construction against the Effect contract schema.
          yield* decodeHistoryMlPriors(incremental);
          // upsertTrack calls invalidateCatalogCounts(), clearing the accumulator completely.
          yield* store.upsertTrack({ track: probeTrack, filePath: "ml/probe.flac" });
          const cold = yield* store.getHistoryMlPriors(user.id, tzOffsetMin);
          expect(JSON.stringify(incremental)).toBe(JSON.stringify(cold));
          return cold;
        });

        // Empty user cold build.
        const empty = yield* store.getHistoryMlPriors(user.id, 0);
        yield* decodeHistoryMlPriors(empty);
        expect(empty.totalPlays).toBe(0);
        expect(empty.earliestPlayAtMs).toBeNull();
        expect(empty.latestPlayAtMs).toBeNull();

        // Initial plays including a tied timestamp and an unlinked track_id NULL event.
        yield* sql`
          INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source)
          VALUES
            (${user.id}, ${trackA.id}, 'Song A', 'alpha quartet', 'Alb', 200000, ${BASE_TS}, 180000, 'grace'),
            (${user.id}, NULL, 'Ghost', 'External Artist', 'Alb', 200000, ${BASE_TS}, 180000, 'import'),
            (${user.id}, ${trackB.id}, 'Song B', 'Beta Trio', 'Alb', 200000, ${BASE_TS + 10 * MINUTE_MS}, 180000, 'grace')
        `;
        // Force rebuild after raw SQL seed.
        yield* store.upsertTrack({ track: probeTrack, filePath: "ml/probe.flac" });
        const initial = yield* store.getHistoryMlPriors(user.id, 0);
        const initialSnapshot = JSON.stringify(initial);
        yield* forceColdAndCompare(initial, 0);

        // +1 normal monotonic play.
        const t1 = BASE_TS + 20 * MINUTE_MS;
        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 120_000,
          playedAtMs: t1,
        });
        const afterOne = yield* store.getHistoryMlPriors(user.id, 0);
        expect(afterOne.totalPlays).toBe(4);
        yield* forceColdAndCompare(afterOne, 0);

        // +5 rapid plays within 90 minutes.
        for (let i = 1; i <= 5; i += 1) {
          yield* store.recordPlay(user.id, {
            trackId: i % 2 === 0 ? trackB.id : trackC.id,
            positionMs: 100_000,
            playedAtMs: t1 + i * 12 * MINUTE_MS,
          });
        }
        const afterFive = yield* store.getHistoryMlPriors(user.id, 0);
        expect(afterFive.totalPlays).toBe(9);
        yield* forceColdAndCompare(afterFive, 0);

        // Verify previously returned snapshot was not mutated in place.
        expect(JSON.stringify(initial)).toBe(initialSnapshot);

        // +1 play after an 8-hour silence gap (triggers pre-silence attribution and decay).
        const tAfterGap = t1 + 5 * 12 * MINUTE_MS + 8 * HOUR_MS;
        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 190_000,
          playedAtMs: tAfterGap,
        });
        const afterGap = yield* store.getHistoryMlPriors(user.id, 0);
        expect(afterGap.silenceGapWeight).toBeDefined();
        expect(afterGap.totalPreSilencePlays).toBeDefined();
        yield* forceColdAndCompare(afterGap, 0);

        // Same-day gap replacement: add a 5.5h pause then a 9h pause in the same shifted day.
        const tMidPause = tAfterGap + 5.5 * HOUR_MS;
        yield* store.recordPlay(user.id, {
          trackId: trackC.id,
          positionMs: 150_000,
          playedAtMs: tMidPause,
        });
        const afterMidPause = yield* store.getHistoryMlPriors(user.id, 0);
        yield* forceColdAndCompare(afterMidPause, 0);

        const tLongPause = tMidPause + 9 * HOUR_MS;
        yield* store.recordPlay(user.id, {
          trackId: trackB.id,
          positionMs: 150_000,
          playedAtMs: tLongPause,
        });
        const afterLongPause = yield* store.getHistoryMlPriors(user.id, 0);
        yield* forceColdAndCompare(afterLongPause, 0);

        // Out-of-order single recordPlay must fall back to a full rebuild cleanly.
        yield* store.recordPlay(user.id, {
          trackId: trackC.id,
          positionMs: 90_000,
          playedAtMs: BASE_TS + 5 * MINUTE_MS,
        });
        const afterBackdated = yield* store.getHistoryMlPriors(user.id, 0);
        expect(afterBackdated.totalPlays).toBe(13);
        yield* forceColdAndCompare(afterBackdated, 0);

        // Intra-batch out-of-order recordPlayBatch must also fall back cleanly.
        yield* store.recordPlayBatch(user.id, [
          { trackId: trackA.id, positionMs: 100_000, playedAtMs: tLongPause + 30 * MINUTE_MS },
          { trackId: trackB.id, positionMs: 100_000, playedAtMs: tLongPause + 10 * MINUTE_MS },
        ]);
        const afterOooBatch = yield* store.getHistoryMlPriors(user.id, 0);
        expect(afterOooBatch.totalPlays).toBe(15);
        yield* forceColdAndCompare(afterOooBatch, 0);

        // Track artist rename must invalidate the accumulator and reflect the new artist name.
        yield* store.applyTrackMetadataUpdate({
          id: trackC.id,
          title: trackC.title,
          artist: "Renamed Gamma",
          artists: ["Renamed Gamma"],
          album: trackC.album,
          verifiedAtMs: BASE_TS + 1,
          source: "test",
          updatedAtMs: BASE_TS + 1,
        });
        const afterRename = yield* store.getHistoryMlPriors(user.id, 0);
        expect(afterRename.artists.some((a) => a.artist === "Renamed Gamma")).toBe(true);
        yield* forceColdAndCompare(afterRename, 0);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect("getHistoryMlPriors isolates multiple users and timezones with bounded LRU cache", () =>
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const userA = yield* store.upsertUser({
        username: "ml-iso-a",
        displayName: "User A",
        role: "member",
      });
      const userB = yield* store.upsertUser({
        username: "ml-iso-b",
        displayName: "User B",
        role: "member",
      });
      const trackA = makeTrack("trk_iso_a", { artist: "Artist Iso A" });
      const trackB = makeTrack("trk_iso_b", { artist: "Artist Iso B" });
      yield* store.upsertTrack({ track: trackA, filePath: "iso/a.flac" });
      yield* store.upsertTrack({ track: trackB, filePath: "iso/b.flac" });

      yield* store.recordPlay(userA.id, {
        trackId: trackA.id,
        positionMs: 100_000,
        playedAtMs: BASE_TS,
      });
      yield* store.recordPlay(userA.id, {
        trackId: trackA.id,
        positionMs: 100_000,
        playedAtMs: BASE_TS + 7 * HOUR_MS,
      });

      const aUtc0 = yield* store.getHistoryMlPriors(userA.id, 0);
      const aTz420 = yield* store.getHistoryMlPriors(userA.id, 420);
      expect(aUtc0.daypartPlays).not.toEqual(aTz420.daypartPlays);

      // User B records a play; user A's priors must remain unchanged after dirty delta check.
      yield* store.recordPlay(userB.id, {
        trackId: trackB.id,
        positionMs: 100_000,
        playedAtMs: BASE_TS + 8 * HOUR_MS,
      });
      const aUtc0AfterB = yield* store.getHistoryMlPriors(userA.id, 0);
      const aTz420AfterB = yield* store.getHistoryMlPriors(userA.id, 420);
      const bUtc0 = yield* store.getHistoryMlPriors(userB.id, 0);
      expect(JSON.stringify(aUtc0AfterB)).toBe(JSON.stringify(aUtc0));
      expect(JSON.stringify(aTz420AfterB)).toBe(JSON.stringify(aTz420));
      expect(bUtc0.totalPlays).toBe(1);
      expect(bUtc0.artists[0]?.artist).toBe("Artist Iso B");

      // Verify LRU eviction past 16 (userId, tzOffsetMin) entries works cleanly.
      const offsets = Array.from({ length: 18 }, (_, i) => (i - 8) * 60);
      const lastResults: Array<HistoryMlPriorsResponse> = [];
      for (const offset of offsets) {
        lastResults.push(yield* store.getHistoryMlPriors(userA.id, offset));
      }
      yield* store.recordPlay(userA.id, {
        trackId: trackA.id,
        positionMs: 120_000,
        playedAtMs: BASE_TS + 9 * HOUR_MS,
      });
      const evictedRebuilt = yield* store.getHistoryMlPriors(userA.id, offsets[0]!);
      const retainedUpdated = yield* store.getHistoryMlPriors(userA.id, offsets[17]!);
      expect(evictedRebuilt.totalPlays).toBe(3);
      expect(retainedUpdated.totalPlays).toBe(3);
      yield* store.upsertTrack({ track: trackA, filePath: "iso/a.flac" });
      const coldFirst = yield* store.getHistoryMlPriors(userA.id, offsets[0]!);
      const coldLast = yield* store.getHistoryMlPriors(userA.id, offsets[17]!);
      expect(JSON.stringify(evictedRebuilt)).toBe(JSON.stringify(coldFirst));
      expect(JSON.stringify(retainedUpdated)).toBe(JSON.stringify(coldLast));
    }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "getHistoryMlPriors and getUserTasteProfile match LEFT JOIN reference across rename, upsert, delete, transfer, YTM creation, and missing track",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "artist-cache-parity",
          displayName: "Artist Cache Parity",
          role: "member",
        });
        const trackA = makeTrack("trk_parity_a", {
          title: "Parity A",
          artist: "Alpha Quartet",
        });
        const trackB = makeTrack("trk_parity_b", {
          title: "Parity B",
          artist: "Beta Trio",
        });
        yield* store.upsertTrack({ track: trackA, filePath: "parity/a.flac" });
        yield* store.upsertTrack({ track: trackB, filePath: "parity/b.flac" });
        yield* store.recordPlay(user.id, {
          trackId: trackA.id,
          positionMs: 0,
          playedAtMs: BASE_TS,
        });
        yield* store.recordPlay(user.id, {
          trackId: trackB.id,
          positionMs: 0,
          playedAtMs: BASE_TS + 10 * MINUTE_MS,
        });

        const missingTrackId = "trk_parity_missing";
        const missingPlayedAtMs = BASE_TS + 15 * MINUTE_MS;
        yield* sql`
          INSERT INTO play_events (
            user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
          ) VALUES (
            ${user.id}, ${missingTrackId}, 'Missing Song', 'Snapshot Ghost', 'Ghost Album',
            180000, ${missingPlayedAtMs}, 0, 'import'
          )
        `;
        yield* sql`
          INSERT INTO listening_history (
            user_id, track_id, last_played_at_ms, last_position_ms, play_count
          ) VALUES (${user.id}, ${missingTrackId}, ${missingPlayedAtMs}, 0, 1)
        `;

        const sortedEntries = (map: ReadonlyMap<string, number>) =>
          [...map.entries()].sort(([a], [b]) => a.localeCompare(b));

        const checkParity = Effect.fn("checkArtistParity")(function* () {
          const priorRows = yield* sql<{ readonly artist: string }>`
            SELECT COALESCE(t.artist, p.artist) AS artist
            FROM play_events p
            LEFT JOIN tracks t ON t.id = p.track_id
            WHERE p.user_id = ${user.id} AND p.played_at_ms > 0
          `;
          const expectedPriors = new Map<string, number>();
          for (const row of priorRows) {
            const key = row.artist.trim().toLowerCase();
            if (key.length > 0) expectedPriors.set(key, (expectedPriors.get(key) ?? 0) + 1);
          }
          const tasteRows = yield* sql<{
            readonly artist: string | null;
            readonly play_count: number;
          }>`
            SELECT t.artist, h.play_count
            FROM listening_history h
            LEFT JOIN tracks t ON t.id = h.track_id
            WHERE h.user_id = ${user.id} AND h.play_count > 0
          `;
          const expectedTaste = new Map<string, number>();
          for (const row of tasteRows) {
            const key = row.artist?.trim().toLowerCase();
            if (key !== undefined && key.length > 0) {
              expectedTaste.set(key, (expectedTaste.get(key) ?? 0) + row.play_count);
            }
          }

          const priors = yield* store.getHistoryMlPriors(user.id, 0);
          const actualPriors = new Map(
            priors.artists.map((artist) => [artist.artist.trim().toLowerCase(), artist.plays]),
          );
          expect(sortedEntries(actualPriors)).toEqual(sortedEntries(expectedPriors));
          const taste = yield* store.getUserTasteProfile(user.id);
          expect(sortedEntries(taste.artistPlayCounts)).toEqual(sortedEntries(expectedTaste));
          return { priors: actualPriors, taste: taste.artistPlayCounts };
        });

        const initial = yield* checkParity();
        expect(initial.priors.get("alpha quartet")).toBe(1);
        expect(initial.priors.get("beta trio")).toBe(1);
        expect(initial.priors.get("snapshot ghost")).toBe(1);
        expect(initial.taste.get("alpha quartet")).toBe(1);
        expect(initial.taste.get("beta trio")).toBe(1);
        expect(initial.taste.has("snapshot ghost")).toBe(false);

        yield* store.applyTrackMetadataUpdate({
          id: trackA.id,
          title: trackA.title,
          artist: "Renamed Alpha",
          artists: ["Renamed Alpha"],
          album: trackA.album,
          verifiedAtMs: null,
          source: "manual",
          updatedAtMs: BASE_TS + 30 * MINUTE_MS,
        });
        const renamed = yield* checkParity();
        expect(renamed.priors.has("alpha quartet")).toBe(false);
        expect(renamed.priors.get("renamed alpha")).toBe(1);
        expect(renamed.priors.get("snapshot ghost")).toBe(1);
        expect(renamed.taste.has("alpha quartet")).toBe(false);
        expect(renamed.taste.get("renamed alpha")).toBe(1);
        expect(renamed.taste.has("snapshot ghost")).toBe(false);

        yield* store.removeTrackById(trackB.id);
        const removed = yield* checkParity();
        expect(removed.priors.get("beta trio")).toBe(1);
        expect(removed.priors.get("snapshot ghost")).toBe(1);
        expect(removed.taste.has("beta trio")).toBe(false);
        expect(removed.taste.get("renamed alpha")).toBe(1);
        expect(removed.taste.has("snapshot ghost")).toBe(false);

        yield* store.upsertTrack({
          track: makeTrack("trk_parity_a", {
            title: "Upserted Parity A",
            artist: "Upserted Alpha",
          }),
          filePath: "parity/a.flac",
        });
        const upserted = yield* checkParity();
        expect(upserted.priors.has("renamed alpha")).toBe(false);
        expect(upserted.priors.get("upserted alpha")).toBe(1);
        expect(upserted.priors.get("snapshot ghost")).toBe(1);
        expect(upserted.taste.has("renamed alpha")).toBe(false);
        expect(upserted.taste.get("upserted alpha")).toBe(1);
        expect(upserted.taste.has("snapshot ghost")).toBe(false);

        const virtualTrack = makeTrack("od_yt_parity_vid", {
          title: "Parity Virtual",
          artist: "Virtual Singer",
        });
        const targetTrack = makeTrack("trk_parity_target", {
          title: "Parity Target",
          artist: "Target Singer",
        });
        yield* store.upsertTrack({
          track: virtualTrack,
          filePath: "youtube://parityVid",
        });
        yield* store.upsertTrack({
          track: targetTrack,
          filePath: "parity/target.flac",
        });
        yield* store.recordPlay(user.id, {
          trackId: virtualTrack.id,
          positionMs: 0,
          playedAtMs: BASE_TS + 20 * MINUTE_MS,
        });
        yield* store.recordPlay(user.id, {
          trackId: targetTrack.id,
          positionMs: 0,
          playedAtMs: BASE_TS + 25 * MINUTE_MS,
        });
        const beforeMerge = yield* checkParity();
        expect(beforeMerge.priors.get("virtual singer")).toBe(1);
        expect(beforeMerge.taste.get("virtual singer")).toBe(1);

        yield* store.transferFavoritesAndRemoveTrack(virtualTrack.id, targetTrack.id);
        const merged = yield* checkParity();
        expect(merged.priors.has("virtual singer")).toBe(false);
        expect(merged.priors.get("target singer")).toBe(2);
        expect(merged.priors.get("snapshot ghost")).toBe(1);
        expect(merged.taste.has("virtual singer")).toBe(false);
        expect(merged.taste.get("target singer")).toBe(2);
        expect(merged.taste.has("snapshot ghost")).toBe(false);

        const ytmExport: YoutubeMusicExport = {
          schemaVersion: 1,
          source: "ytmusic-snippet",
          exportedAt: "2026-12-24T00:00:00Z",
          likedTracks: [
            {
              videoId: "parityVid01",
              title: "Parity Imported",
              artists: ["Imported Artist"],
              album: "Parity Import Album",
              durationMs: 180_000,
              orderIndex: 0,
            },
          ],
          playHistory: [
            {
              videoId: "parityVid01",
              title: "Parity Imported",
              artists: ["Imported Artist"],
              playedAtMs: BASE_TS + 35 * MINUTE_MS,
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
        const afterImport = yield* checkParity();
        expect(afterImport.priors.get("imported artist")).toBe(1);
        expect(afterImport.priors.get("snapshot ghost")).toBe(1);
        expect(afterImport.taste.get("imported artist")).toBe(1);
        expect(afterImport.taste.has("snapshot ghost")).toBe(false);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "getHistoryMlPriors and getUserTasteProfile match LEFT JOIN reference across randomized edits",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "artist-cache-random",
          displayName: "Artist Cache Random",
          role: "member",
        });
        const trackIds = Array.from({ length: 6 }, (_, index) => TrackId.make(`trk_rand_${index}`));
        const alive = new Set<string>(trackIds);
        for (const [index, id] of trackIds.entries()) {
          yield* store.upsertTrack({
            track: makeTrack(id, {
              title: `Random ${id}`,
              artist: `Seed Artist ${index}`,
              album: "Random Album",
            }),
            filePath: `rand/${id}.flac`,
          });
          yield* store.recordPlay(user.id, {
            trackId: id,
            positionMs: 1_000,
            playedAtMs: BASE_TS + index * MINUTE_MS,
          });
        }
        const missingTrackId = "trk_rand_missing";
        const missingPlayedAtMs = BASE_TS + 20 * MINUTE_MS;
        yield* sql`
          INSERT INTO play_events (
            user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
          ) VALUES (
            ${user.id}, ${missingTrackId}, 'Random Missing', 'Missing Snapshot', 'Missing Album',
            180000, ${missingPlayedAtMs}, 0, 'import'
          )
        `;
        yield* sql`
          INSERT INTO listening_history (
            user_id, track_id, last_played_at_ms, last_position_ms, play_count
          ) VALUES (${user.id}, ${missingTrackId}, ${missingPlayedAtMs}, 0, 1)
        `;

        const sortedEntries = (map: ReadonlyMap<string, number>) =>
          [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
        const checkParity = Effect.fn("checkRandomArtistParity")(function* () {
          const priorRows = yield* sql<{ readonly artist: string }>`
            SELECT COALESCE(t.artist, p.artist) AS artist
            FROM play_events p
            LEFT JOIN tracks t ON t.id = p.track_id
            WHERE p.user_id = ${user.id} AND p.played_at_ms > 0
          `;
          const expectedPriors = new Map<string, number>();
          for (const row of priorRows) {
            const key = row.artist.trim().toLowerCase();
            if (key.length > 0) expectedPriors.set(key, (expectedPriors.get(key) ?? 0) + 1);
          }
          const tasteRows = yield* sql<{
            readonly artist: string | null;
            readonly play_count: number;
          }>`
            SELECT t.artist, h.play_count
            FROM listening_history h
            LEFT JOIN tracks t ON t.id = h.track_id
            WHERE h.user_id = ${user.id} AND h.play_count > 0
          `;
          const expectedTaste = new Map<string, number>();
          for (const row of tasteRows) {
            const key = row.artist?.trim().toLowerCase();
            if (key !== undefined && key.length > 0) {
              expectedTaste.set(key, (expectedTaste.get(key) ?? 0) + row.play_count);
            }
          }
          const priors = yield* store.getHistoryMlPriors(user.id, 0);
          const actualPriors = new Map(
            priors.artists.map((artist) => [artist.artist.trim().toLowerCase(), artist.plays]),
          );
          expect(sortedEntries(actualPriors)).toEqual(sortedEntries(expectedPriors));
          expect(actualPriors.get("missing snapshot")).toBe(1);
          const taste = yield* store.getUserTasteProfile(user.id);
          expect(sortedEntries(taste.artistPlayCounts)).toEqual(sortedEntries(expectedTaste));
          expect(taste.artistPlayCounts.has("missing snapshot")).toBe(false);
        });

        yield* checkParity();
        let seed = 0x51f15e;
        const nextInt = () => {
          seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
          return seed;
        };
        const pickAlive = () => {
          const list = [...alive];
          return list[nextInt() % list.length]!;
        };
        for (let step = 0; step < 30; step += 1) {
          const op = step % 5;
          const ts = BASE_TS + (30 + step) * MINUTE_MS;
          if (op === 0) {
            const id = pickAlive();
            const artist = `Renamed Artist ${step}`;
            yield* store.applyTrackMetadataUpdate({
              id: TrackId.make(id),
              title: `Random ${id}`,
              artist,
              artists: [artist],
              album: "Random Album",
              verifiedAtMs: null,
              source: "test",
              updatedAtMs: ts,
            });
          } else if (op === 1) {
            const id = trackIds[nextInt() % trackIds.length]!;
            const artist = `Upserted Artist ${step}`;
            yield* store.upsertTrack({
              track: makeTrack(id, {
                title: `Random ${id}`,
                artist,
                album: "Random Album",
                updatedAtMs: ts,
              }),
              filePath: `rand/${id}.flac`,
            });
            alive.add(id);
          } else if (op === 2) {
            if (alive.size > 2) {
              const id = pickAlive();
              yield* store.removeTrackById(TrackId.make(id));
              alive.delete(id);
            } else {
              const id = pickAlive();
              const artist = `Fallback Artist ${step}`;
              yield* store.upsertTrack({
                track: makeTrack(id, {
                  title: `Random ${id}`,
                  artist,
                  album: "Random Album",
                  updatedAtMs: ts,
                }),
                filePath: `rand/${id}.flac`,
              });
            }
          } else if (op === 3) {
            if (alive.size > 1) {
              const from = pickAlive();
              let to = pickAlive();
              if (to === from) {
                const list = [...alive];
                to = list[(list.indexOf(from) + 1) % list.length]!;
              }
              yield* store.transferFavoritesAndRemoveTrack(TrackId.make(from), TrackId.make(to));
              alive.delete(from);
            } else {
              const id = pickAlive();
              yield* store.recordPlay(user.id, {
                trackId: TrackId.make(id),
                positionMs: 1_000,
                playedAtMs: ts,
              });
            }
          } else {
            const id = pickAlive();
            yield* store.recordPlay(user.id, {
              trackId: TrackId.make(id),
              positionMs: 1_000,
              playedAtMs: ts,
            });
          }
          yield* checkParity();
        }
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "direct SQL track writes invalidate cached priors and taste via catalog revision triggers",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "direct-sql-artist",
          displayName: "Direct SQL Artist",
          role: "member",
        });
        const track = makeTrack("trk_direct_sql", {
          title: "Direct SQL Track",
          artist: "Original Direct",
        });
        yield* store.upsertTrack({ track, filePath: "direct-sql.flac" });
        yield* store.recordPlay(user.id, {
          trackId: track.id,
          positionMs: 0,
          playedAtMs: BASE_TS,
        });

        const priorsBefore = yield* store.getHistoryMlPriors(user.id, 0);
        const tasteBefore = yield* store.getUserTasteProfile(user.id);
        expect(priorsBefore.artists.some((artist) => artist.artist === "Original Direct")).toBe(
          true,
        );
        expect(tasteBefore.artistPlayCounts.get("original direct")).toBe(1);

        yield* sql`UPDATE tracks SET artist = 'Direct Renamed' WHERE id = ${track.id}`;
        const priorsRenamed = yield* store.getHistoryMlPriors(user.id, 0);
        const tasteRenamed = yield* store.getUserTasteProfile(user.id);
        expect(priorsRenamed).not.toBe(priorsBefore);
        expect(priorsRenamed.artists.some((artist) => artist.artist === "Direct Renamed")).toBe(
          true,
        );
        expect(priorsRenamed.artists.some((artist) => artist.artist === "Original Direct")).toBe(
          false,
        );
        expect(tasteRenamed.artistPlayCounts.get("direct renamed")).toBe(1);
        expect(tasteRenamed.artistPlayCounts.has("original direct")).toBe(false);

        yield* sql`DELETE FROM tracks WHERE id = ${track.id}`;
        const priorsDeleted = yield* store.getHistoryMlPriors(user.id, 0);
        const tasteDeleted = yield* store.getUserTasteProfile(user.id);
        expect(priorsDeleted.artists.some((artist) => artist.artist === "Original Direct")).toBe(
          true,
        );
        expect(priorsDeleted.artists.some((artist) => artist.artist === "Direct Renamed")).toBe(
          false,
        );
        expect(tasteDeleted.artistPlayCounts.has("direct renamed")).toBe(false);
        expect(tasteDeleted.artistPlayCounts.has("original direct")).toBe(false);

        yield* sql`
          INSERT INTO tracks (
            id, title, artist, album, duration_ms, size_bytes, codec,
            has_lyrics, file_path, updated_at_ms
          ) VALUES (
            ${track.id}, 'Direct SQL Track', 'Direct Inserted', 'Album', 180000, 1000,
            'flac', 0, 'direct-sql.flac', ${BASE_TS}
          )
        `;
        const priorsInserted = yield* store.getHistoryMlPriors(user.id, 0);
        const tasteInserted = yield* store.getUserTasteProfile(user.id);
        expect(priorsInserted.artists.some((artist) => artist.artist === "Direct Inserted")).toBe(
          true,
        );
        expect(tasteInserted.artistPlayCounts.get("direct inserted")).toBe(1);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "syncDelta unchecked construction matches Effect Schema JSON key order and optional omission",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const user = yield* store.upsertUser({
          username: "sync-delta-parity",
          displayName: "Sync Delta Parity",
          role: "member",
        });

        const fullTrack = makeTrack("trk_sd_full", {
          title: "Full Track",
          artist: "Lead Artist",
          artists: ["Lead Artist", "Guest Artist"],
          album: "Full Album",
          trackNumber: 3,
          discNumber: 2,
          sampleRateHz: 96_000,
          bitDepth: 24,
          bitrateKbps: 2800,
          codec: "flac",
          replayGainTrackDb: -4.2,
          replayGainAlbumDb: -3.8,
          replayGainTrackPeak: 0.88,
          replayGainAlbumPeak: 0.92,
          hasLyrics: true,
          lyricsFormat: "ttml",
          coverHash: "cov_full",
          updatedAtMs: BASE_TS + 1000,
          audioUpdatedAtMs: BASE_TS + 1000,
        });
        const minimalTrack = Track.make({
          id: TrackId.make("trk_sd_min"),
          title: "Minimal Track",
          artist: "Solo",
          album: "Minimal Album",
          durationMs: 120_000,
          sizeBytes: 3_000_000,
          codec: "mp3",
          hasLyrics: false,
          updatedAtMs: BASE_TS + 2000,
        });
        const removedTrack = makeTrack("trk_sd_rm", { title: "Removed Track" });

        yield* store.upsertTrack({ track: fullTrack, filePath: "sd/full.flac" });
        yield* store.upsertTrack({ track: minimalTrack, filePath: "sd/min.mp3" });
        yield* store.upsertTrack({ track: removedTrack, filePath: "sd/rm.flac" });
        yield* store.removeTrackById(removedTrack.id);

        const delta = yield* store.syncDelta(0, 100, user.id);
        const decoded = yield* decodeSyncDelta(delta);
        const canonical = SyncDeltaResponse.make({
          fromCursor: delta.fromCursor,
          cursor: delta.cursor,
          hasMore: delta.hasMore,
          upsertedTracks: delta.upsertedTracks.map((t) => Track.make(t)),
          removedTrackIds: delta.removedTrackIds.map((id) => TrackId.make(id)),
          serverMaxCursor: delta.serverMaxCursor,
        });

        expect(JSON.stringify(delta)).toBe(JSON.stringify(decoded));
        expect(JSON.stringify(delta)).toBe(JSON.stringify(canonical));
        expect(delta.removedTrackIds).toEqual([removedTrack.id]);

        const minFromDelta = delta.upsertedTracks.find((t) => t.id === minimalTrack.id);
        expect(minFromDelta).toBeDefined();
        expect("trackNumber" in minFromDelta!).toBe(false);
        expect("discNumber" in minFromDelta!).toBe(false);
        expect("sampleRateHz" in minFromDelta!).toBe(false);
        expect("lyricsFormat" in minFromDelta!).toBe(false);
        expect("coverHash" in minFromDelta!).toBe(false);
        expect("audioUpdatedAtMs" in minFromDelta!).toBe(false);
      }).pipe(Effect.provide(testServicesLayer)),
  );
});

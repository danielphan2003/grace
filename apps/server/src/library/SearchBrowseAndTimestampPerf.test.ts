import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { LyricsDocument, Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";

import Migration0030 from "../persistence/Migrations/030_TrackBrowseSortIndex.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { makeTestServicesLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as LibraryStore from "./LibraryStore.ts";
import { fitMonotonicLikedTimestamps } from "./YoutubeMusicImport.ts";

const bunDriver: Sqlite.SqliteDriver = {
  open: (options) => SqliteClient.make(options),
};

const baseLayer = Layer.mergeAll(BunServices.layer, Reactivity.layer);

function fitMonotonicLikedTimestampsReference(
  count: number,
  observedMs: readonly (number | undefined)[],
  ceilingMs: number,
): number[] {
  if (count <= 0) return [];
  const blocks: Array<{ sum: number; count: number; indices: number[] }> = [];
  for (let i = 0; i < count; i++) {
    const obs = observedMs[i];
    if (obs === undefined || !Number.isFinite(obs)) continue;
    blocks.push({ sum: obs, count: 1, indices: [i] });
    while (blocks.length >= 2) {
      const prev = blocks[blocks.length - 2]!;
      const last = blocks[blocks.length - 1]!;
      if (prev.sum / prev.count >= last.sum / last.count) break;
      blocks.pop();
      prev.sum += last.sum;
      prev.count += last.count;
      prev.indices.push(...last.indices);
    }
  }

  const fitted = new Map<number, number>();
  for (const block of blocks) {
    const avg = Math.trunc(block.sum / block.count);
    for (const idx of block.indices) fitted.set(idx, avg);
  }

  const known = [...fitted.keys()].sort((a, b) => a - b);
  const timestamps: number[] = new Array<number>(count);
  if (known.length === 0) {
    for (let i = 0; i < count; i++) timestamps[i] = ceilingMs - i * 1000;
    return timestamps;
  }

  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const exact = fitted.get(i);
    if (exact !== undefined) {
      timestamps[i] = exact;
      while (cursor < known.length && known[cursor]! <= i) cursor++;
      continue;
    }
    const rightIdx = cursor < known.length ? known[cursor] : undefined;
    const leftIdx = cursor > 0 ? known[cursor - 1] : undefined;
    if (leftIdx !== undefined && rightIdx !== undefined) {
      const leftVal = fitted.get(leftIdx)!;
      const rightVal = fitted.get(rightIdx)!;
      const frac = (i - leftIdx) / (rightIdx - leftIdx);
      timestamps[i] = Math.trunc(leftVal + frac * (rightVal - leftVal));
    } else if (leftIdx !== undefined) {
      timestamps[i] = fitted.get(leftIdx)! - (i - leftIdx) * 1000;
    } else {
      timestamps[i] = fitted.get(rightIdx!)! + (rightIdx! - i) * 1000;
    }
  }

  let prev = ceilingMs + 1000;
  for (let i = 0; i < count; i++) {
    const next = Math.min(timestamps[i]!, prev - 1000);
    timestamps[i] = next;
    prev = next;
  }
  return timestamps;
}

const makeTrack = (
  id: string,
  title: string,
  artist: string,
  album: string,
  discNumber = 1,
  trackNumber = 1,
): Track =>
  Track.make({
    id: TrackId.make(id),
    title,
    artist,
    album,
    discNumber,
    trackNumber,
    durationMs: 200_000,
    sizeBytes: 5_000_000,
    sampleRateHz: 44_100,
    bitDepth: 16,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 1_796_880_000_000,
  });

const makeLyricsDoc = (trackId: TrackId, text: string): LyricsDocument =>
  LyricsDocument.make({
    trackId,
    format: "lrc",
    lines: [
      {
        startMs: 0,
        endMs: 1_000,
        text,
        voice: "lead",
        words: [],
      },
    ],
  });

describe("@grace/server/library/SearchBrowseAndTimestampPerf", () => {
  it("fitMonotonicLikedTimestamps matches reference across edge cases and random noisy inputs", () => {
    const ceiling = 2_000_000_000;
    const cases: Array<readonly (number | undefined)[]> = [
      [],
      [undefined, undefined, undefined],
      [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
      [ceiling - 5_000],
      [undefined, ceiling - 5_000, undefined],
      [ceiling - 1_000, ceiling - 2_000, ceiling - 3_000],
      [ceiling - 5_000, ceiling - 4_000, ceiling - 3_000],
      [ceiling - 10_000, undefined, Number.NaN, ceiling - 1_000, undefined, ceiling - 20_000],
      [ceiling - 10_000, undefined, ceiling - 5_000, Number.POSITIVE_INFINITY, ceiling - 1_000],
    ];

    for (const observed of cases) {
      expect(fitMonotonicLikedTimestamps(observed.length, observed, ceiling)).toEqual(
        fitMonotonicLikedTimestampsReference(observed.length, observed, ceiling),
      );
    }

    // Deterministic seeded noisy fixture with missing and non-finite observations inside merged blocks.
    let seed = 1337;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0xffffffff;
    };
    const noisy: Array<number | undefined> = [];
    for (let i = 0; i < 600; i++) {
      const r = nextRand();
      if (r < 0.15) noisy.push(undefined);
      else if (r < 0.18) noisy.push(Number.NaN);
      else if (r < 0.2) noisy.push(Number.POSITIVE_INFINITY);
      else noisy.push(ceiling - i * 1_000 + Math.floor((nextRand() - 0.5) * 40_000));
    }
    expect(fitMonotonicLikedTimestamps(noisy.length, noisy, ceiling)).toEqual(
      fitMonotonicLikedTimestampsReference(noisy.length, noisy, ceiling),
    );
  });

  it("fitMonotonicLikedTimestamps handles a 10k late-outlier collapse accurately", () => {
    const n = 10_000;
    const ceiling = 2_000_000_000;
    const observed: Array<number | undefined> = new Array(n);
    for (let i = 0; i < n; i++) {
      observed[i] = i % 17 === 0 ? undefined : ceiling - (i + 1) * 1_000;
    }
    observed[n - 1] = ceiling + n * n * 1_000;

    const result = fitMonotonicLikedTimestamps(n, observed, ceiling);
    expect(result).toHaveLength(n);
    for (let i = 0; i < n; i++) {
      expect(Number.isFinite(result[i])).toBe(true);
      if (i > 0) expect(result[i]!).toBeLessThanOrEqual(result[i - 1]! - 1_000);
    }
    expect(result[0]!).toBeLessThanOrEqual(ceiling);
  });

  it.effect(
    "searchTracks preserves exact ordering, deduplication, pagination, and skips lyrics FTS on full metadata pages",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;

        const metaTracks = [
          makeTrack("m1", "Aurora Alpha", "Band A", "Album A", 1, 1),
          makeTrack("m2", "Aurora Beta", "Band A", "Album A", 1, 2),
          makeTrack("m3", "Aurora Gamma", "Band A", "Album A", 1, 3),
          makeTrack("m4", "Aurora Delta", "Band A", "Album A", 1, 4),
        ];
        const lyricOnlyTracks = [
          makeTrack("l1", "Quiet One", "Band B", "Album B", 1, 1),
          makeTrack("l2", "Quiet Two", "Band B", "Album B", 1, 2),
          makeTrack("l3", "Solar Only", "Band C", "Album C", 1, 1),
        ];
        const bothTracks = [...metaTracks, ...lyricOnlyTracks];

        yield* store.upsertTrackBatch(
          bothTracks.map((track) => ({
            input: { track, filePath: `${track.artist}/${track.id}.flac`, mtimeMs: 1_000 },
          })),
        );

        // m1 and m2 match both metadata and lyrics so deduplication must preserve metadata position.
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("m1"), "aurora echo line"), 1);
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("m2"), "aurora verse line"), 1);
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("l1"), "aurora hidden lyric"), 1);
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("l2"), "aurora deep lyric"), 1);
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("l3"), "nebula phrase only"), 1);

        // Full metadata page (ordered by bm25 rank then title ASC: Alpha, Beta, Delta, Gamma).
        const fullMetaPage = yield* store.searchTracks("aurora", 2, 0);
        expect(fullMetaPage.map((t) => String(t.id))).toEqual(["m1", "m2"]);

        // Metadata page at non-zero offset still filled by metadata.
        const secondMetaPage = yield* store.searchTracks("aurora", 2, 2);
        expect(secondMetaPage.map((t) => String(t.id))).toEqual(["m4", "m3"]);

        // Mixed page spanning metadata and lyrics, with no duplicate m1/m2.
        const mixedPage = yield* store.searchTracks("aurora", 4, 2);
        expect(mixedPage.map((t) => String(t.id))).toEqual(["m4", "m3", "l1", "l2"]);

        // Full combined result and offset past metadata into lyrics only.
        const allAurora = yield* store.searchTracks("aurora", 20, 0);
        expect(allAurora.map((t) => String(t.id))).toEqual(["m1", "m2", "m4", "m3", "l1", "l2"]);
        const lyricsSlice = yield* store.searchTracks("aurora", 2, 4);
        expect(lyricsSlice.map((t) => String(t.id))).toEqual(["l1", "l2"]);

        // Offset past total matches.
        expect(yield* store.searchTracks("aurora", 10, 10)).toEqual([]);

        // Lyrics-only query.
        expect((yield* store.searchTracks("nebula", 10, 0)).map((t) => String(t.id))).toEqual([
          "l3",
        ]);

        // Miss query.
        expect(yield* store.searchTracks("nonexistenttermxyz", 10, 0)).toEqual([]);

        // Empty-query browse includes title tie-breaker ordering.
        yield* store.upsertTrack({
          track: makeTrack("tie_b", "Zeta", "Artist Z", "Album Z", 1, 1),
          filePath: "Artist Z/tie_b.flac",
          mtimeMs: 1_000,
        });
        yield* store.upsertTrack({
          track: makeTrack("tie_a", "Alpha", "Artist Z", "Album Z", 1, 1),
          filePath: "Artist Z/tie_a.flac",
          mtimeMs: 1_000,
        });
        const browse = yield* store.searchTracks("", 20, 0);
        const zIds = browse.filter((t) => t.artist === "Artist Z").map((t) => String(t.id));
        expect(zIds).toEqual(["tie_a", "tie_b"]);

        // Dropping lyrics_fts proves a full metadata page never executes the lyrics FTS query.
        yield* sql`DROP TABLE lyrics_fts`;
        const stillFullMeta = yield* store.searchTracks("aurora", 2, 0);
        expect(stillFullMeta.map((t) => String(t.id))).toEqual(["m1", "m2"]);
        const stillSecondMeta = yield* store.searchTracks("aurora", 2, 2);
        expect(stillSecondMeta.map((t) => String(t.id))).toEqual(["m4", "m3"]);
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "applies migration 30 idempotently and EXPLAIN QUERY PLAN uses idx_tracks_artist_album_disc_track_title without temp b-tree",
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

          const applied = yield* writer<{ readonly migration_id: number; readonly name: string }>`
            SELECT migration_id, name
            FROM effect_sql_migrations
            WHERE migration_id = 30
          `;
          expect(applied.map((row) => [row.migration_id, row.name])).toEqual([
            [30, "TrackBrowseSortIndex"],
          ]);

          // Re-running migration 30 directly must be idempotent.
          yield* Migration0030;

          const created = yield* writer<{ readonly name: string }>`
            SELECT name FROM sqlite_schema
            WHERE type = 'index' AND name = 'idx_tracks_artist_album_disc_track_title'
          `;
          expect(created.map((row) => row.name)).toEqual([
            "idx_tracks_artist_album_disc_track_title",
          ]);

          yield* writer`ANALYZE`;
          const plan = yield* writer<{ readonly detail: string }>`
            EXPLAIN QUERY PLAN
            SELECT id, title, artist, album, track_number, disc_number
            FROM tracks
            ORDER BY artist ASC, album ASC, disc_number ASC, track_number ASC, title ASC
            LIMIT 50 OFFSET 100
          `;
          const planText = plan.map((row) => row.detail).join("\n");
          expect(planText).toContain("idx_tracks_artist_album_disc_track_title");
          expect(planText).not.toContain("USE TEMP B-TREE");
        }).pipe(Effect.provide(sqliteLayer));
      }).pipe(Effect.provide(baseLayer)),
  );
});

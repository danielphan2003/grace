import * as BunServices from "@effect/platform-bun/BunServices";
import { LyricsDocument, Track, TrackId } from "@grace/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Sqlite from "../persistence/Sqlite.ts";
import { bunSqliteDriver, makeTestConfigLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as AudioMuseClient from "./AudioMuseClient.ts";
import * as LibraryStore from "./LibraryStore.ts";

const makeTrack = (
  id: string,
  title: string,
  artist: string,
  album: string,
  trackNumber = 1,
): Track =>
  Track.make({
    id: TrackId.make(id),
    title,
    artist,
    album,
    discNumber: 1,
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

const countQueries = (queries: readonly string[], needle: string) =>
  queries.filter((query) => query.includes(needle)).length;

describe("@grace/server/library/SearchResultCache", () => {
  it.effect("shares one library page across radio seeds with different artist counts", () => {
    const queries: string[] = [];
    return Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const radio = yield* AudioMuseClient.AudioMuseClient;
      const tracks = [
        makeTrack("a1", "One", "Alpha", "Record", 1),
        makeTrack("a2", "Two", "Alpha", "Record", 2),
        makeTrack("a3", "Three", "Alpha", "Record", 3),
        makeTrack("b1", "Four", "Beta", "Record", 1),
        makeTrack("b2", "Five", "Beta", "Record", 2),
        makeTrack("c1", "Six", "Gamma", "Record"),
      ] as const;
      const rows = tracks.map((track) => ({ input: { track, filePath: `${track.id}.flac` } }));
      const ids = (seed: Track) =>
        radio
          .similarTracks(seed, 3)
          .pipe(Effect.map((result) => result.tracks.map((t) => String(t.id))));

      yield* store.upsertTrackBatch(rows.slice(0, 3));
      expect(yield* ids(tracks[0])).toEqual(["a3", "a2"]);
      yield* store.upsertTrackBatch(rows.slice(3));
      queries.length = 0;
      expect(yield* ids(tracks[0])).toEqual(["a3", "a2", "b1"]);
      expect(yield* ids(tracks[3])).toEqual(["b2", "a1", "a2"]);
      expect(yield* ids(tracks[5])).toEqual(["a1", "a2", "a3"]);
      expect(countQueries(queries, "FROM tracks ORDER BY artist")).toBe(1);
    }).pipe(
      Effect.provide(AudioMuseClient.layer.pipe(Layer.provideMerge(makeSpiedStoreLayer(queries)))),
    );
  });

  it.effect(
    "caches repeated searchTracks calls by normalized query, limit, offset, and generation",
    () => {
      const queries: string[] = [];
      return Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        yield* store.upsertTrackBatch([
          {
            input: {
              track: makeTrack("m1", "Aurora Alpha", "Band A", "Album A", 1),
              filePath: "Band A/1.flac",
            },
          },
          {
            input: {
              track: makeTrack("m2", "Aurora Beta", "Band A", "Album A", 2),
              filePath: "Band A/2.flac",
            },
          },
          {
            input: {
              track: makeTrack("l1", "Quiet One", "Band B", "Album B", 1),
              filePath: "Band B/1.flac",
            },
          },
        ]);
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("l1"), "aurora hidden lyric"), 1);

        queries.length = 0;
        const first = yield* store.searchTracks("aurora", 10, 0);
        expect(first.map((track) => String(track.id))).toEqual(["m1", "m2", "l1"]);
        expect(Object.isFrozen(first)).toBe(true);
        expect(Object.isFrozen(first[0])).toBe(true);
        expect(countQueries(queries, "tracks_fts MATCH")).toBe(1);
        expect(countQueries(queries, "lyrics_fts MATCH")).toBe(1);

        queries.length = 0;
        const repeated = yield* store.searchTracks("AURORA", 10, 0);
        expect(repeated).toEqual(first);
        expect(queries).toEqual([]);

        queries.length = 0;
        const page = yield* store.searchTracks("aurora", 1, 1);
        expect(page.map((track) => String(track.id))).toEqual(["m2"]);
        expect(queries.length).toBeGreaterThan(0);

        queries.length = 0;
        expect(yield* store.searchTracks("aurora", 1, 1)).toEqual(page);
        expect(queries).toEqual([]);
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
    },
  );

  it.effect(
    "invalidates cached searches after track upsert, track removal, and lyrics writes",
    () => {
      const queries: string[] = [];
      return Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        yield* store.upsertTrackBatch([
          {
            input: {
              track: makeTrack("m1", "Aurora Alpha", "Band A", "Album A", 1),
              filePath: "Band A/1.flac",
            },
          },
          {
            input: {
              track: makeTrack("l1", "Quiet One", "Band B", "Album B", 1),
              filePath: "Band B/1.flac",
            },
          },
        ]);

        const warm = yield* store.searchTracks("aurora", 10, 0);
        expect(warm.map((track) => String(track.id))).toEqual(["m1"]);

        // Track upsert invalidates the cached result.
        yield* store.upsertTrack({
          track: makeTrack("m2", "Aurora New", "Band A", "Album A", 2),
          filePath: "Band A/2.flac",
        });
        queries.length = 0;
        const afterUpsert = yield* store.searchTracks("aurora", 10, 0);
        expect(afterUpsert.map((track) => String(track.id))).toEqual(["m1", "m2"]);
        expect(queries.length).toBeGreaterThan(0);

        // Track removal invalidates the cached result.
        yield* store.removeTrackById(TrackId.make("m2"));
        queries.length = 0;
        const afterRemove = yield* store.searchTracks("aurora", 10, 0);
        expect(afterRemove.map((track) => String(track.id))).toEqual(["m1"]);
        expect(queries.length).toBeGreaterThan(0);

        // Lyrics write invalidates cached lyrics-only misses.
        expect(yield* store.searchTracks("velvet", 10, 0)).toEqual([]);
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("l1"), "velvet phrase"), 1);
        queries.length = 0;
        const afterLyrics = yield* store.searchTracks("velvet", 10, 0);
        expect(afterLyrics.map((track) => String(track.id))).toEqual(["l1"]);
        expect(queries.length).toBeGreaterThan(0);

        // Lyrics + mark-track invalidates the cached result as well.
        yield* store.upsertTrack({
          track: makeTrack("l2", "Quiet Two", "Band B", "Album B", 2),
          filePath: "Band B/2.flac",
        });
        expect((yield* store.searchTracks("velvet", 10, 0)).map((t) => String(t.id))).toEqual([
          "l1",
        ]);
        yield* store.upsertLyricsAndMarkTrack(
          makeLyricsDoc(TrackId.make("l2"), "velvet chorus"),
          1,
        );
        queries.length = 0;
        const afterMarkTrack = yield* store.searchTracks("velvet", 10, 0);
        expect(afterMarkTrack.map((track) => String(track.id))).toEqual(["l1", "l2"]);
        expect(queries.length).toBeGreaterThan(0);
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
    },
  );

  it.effect(
    "cached repeats preserve exact metadata, lyrics, mixed, empty, and miss results",
    () => {
      const queries: string[] = [];
      return Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const metaTracks = [
          makeTrack("m1", "Aurora Alpha", "Band A", "Album A", 1),
          makeTrack("m2", "Aurora Beta", "Band A", "Album A", 2),
          makeTrack("m3", "Aurora Gamma", "Band A", "Album A", 3),
          makeTrack("m4", "Aurora Delta", "Band A", "Album A", 4),
        ];
        const lyricOnlyTracks = [
          makeTrack("l1", "Quiet One", "Band B", "Album B", 1),
          makeTrack("l2", "Quiet Two", "Band B", "Album B", 2),
          makeTrack("l3", "Solar Only", "Band C", "Album C", 1),
        ];
        yield* store.upsertTrackBatch(
          [...metaTracks, ...lyricOnlyTracks].map((track) => ({
            input: { track, filePath: `${track.artist}/${track.id}.flac`, mtimeMs: 1_000 },
          })),
        );
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("m1"), "aurora echo line"), 1);
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("m2"), "aurora verse line"), 1);
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("l1"), "aurora hidden lyric"), 1);
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("l2"), "aurora deep lyric"), 1);
        yield* store.upsertLyrics(makeLyricsDoc(TrackId.make("l3"), "nebula phrase only"), 1);

        const cases: ReadonlyArray<[string, number, number, string[]]> = [
          ["aurora", 2, 0, ["m1", "m2"]],
          ["aurora", 2, 2, ["m4", "m3"]],
          ["aurora", 4, 2, ["m4", "m3", "l1", "l2"]],
          ["aurora", 20, 0, ["m1", "m2", "m4", "m3", "l1", "l2"]],
          ["aurora", 2, 4, ["l1", "l2"]],
          ["aurora", 10, 10, []],
          ["nebula", 10, 0, ["l3"]],
          ["nonexistenttermxyz", 10, 0, []],
          ["", 20, 0, ["m1", "m2", "m3", "m4", "l1", "l2", "l3"]],
        ];
        for (const [query, limit, offset, expected] of cases) {
          const cold = yield* store.searchTracks(query, limit, offset);
          expect(cold.map((track) => String(track.id))).toEqual(expected);
          queries.length = 0;
          const cached = yield* store.searchTracks(query, limit, offset);
          expect(cached.map((track) => String(track.id))).toEqual(expected);
          expect(cached).toEqual(cold);
          expect(queries).toEqual([]);
        }
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
    },
  );

  it.effect("bounds the search result cache and refreshes LRU order on hits", () => {
    const queries: string[] = [];
    return Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const max = LibraryStore.SEARCH_RESULT_CACHE_MAX_ENTRIES;
      for (let i = 0; i <= max; i += 1) {
        yield* store.searchTracks(`term${i}`, 10, 0);
      }
      // Cache holds term1..term(max); term0 was evicted.
      queries.length = 0;
      yield* store.searchTracks("term0", 10, 0);
      expect(queries.length).toBeGreaterThan(0);
      queries.length = 0;
      yield* store.searchTracks(`term${max}`, 10, 0);
      expect(queries).toEqual([]);

      // Refresh term1, insert one more entry, and verify term1 survives while term2 is evicted.
      queries.length = 0;
      yield* store.searchTracks("term1", 10, 0);
      expect(queries.length).toBeGreaterThan(0);
      yield* store.searchTracks("overflow", 10, 0);
      queries.length = 0;
      yield* store.searchTracks("term1", 10, 0);
      expect(queries).toEqual([]);
      queries.length = 0;
      yield* store.searchTracks("term2", 10, 0);
      expect(queries.length).toBeGreaterThan(0);
    }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
  });
});

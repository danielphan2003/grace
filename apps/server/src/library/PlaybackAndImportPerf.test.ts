import * as BunServices from "@effect/platform-bun/BunServices";
import { MutationEnvelope, Track, TrackId } from "@grace/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Sqlite from "../persistence/Sqlite.ts";
import { bunSqliteDriver, makeTestConfigLayer, testServicesLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as LibraryStore from "./LibraryStore.ts";
import * as ShazamImport from "./ShazamImport.ts";
import { parseTakeout } from "./YoutubeMusicImport.ts";

const makeTrack = (options: {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album?: string;
  readonly updatedAtMs?: number;
}) =>
  Track.make({
    id: TrackId.make(options.id),
    title: options.title,
    artist: options.artist,
    artists: [options.artist],
    album: options.album ?? "Album One",
    durationMs: 180_000,
    trackNumber: 1,
    discNumber: 1,
    codec: "flac",
    sizeBytes: 1_000_000,
    hasLyrics: false,
    updatedAtMs: options.updatedAtMs ?? 1_700_000_000_000,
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

const countMatching = (queries: readonly string[], needle: string) =>
  queries.filter((q) => q.includes(needle)).length;

describe("Playback and import perf regressions", () => {
  it.effect(
    "caches songCatalog across matchSong calls, invalidates on upsert/update/delete, and preserves ORDER BY id first-wins",
    () => {
      const queries: string[] = [];
      return Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;

        yield* store.upsertTrackBatch([
          {
            input: {
              track: makeTrack({
                id: "trk_b",
                title: "Café Déjà Vu",
                artist: "Réné",
              }),
              filePath: "/music/b.flac",
            },
          },
          {
            input: {
              track: makeTrack({
                id: "trk_a",
                title: "Cafe Deja Vu!",
                artist: "Rene",
              }),
              filePath: "/music/a.flac",
            },
          },
        ]);

        queries.length = 0;
        const catalogNeedle = "SELECT id, artist, title FROM tracks ORDER BY id";

        // First fallback lookup builds and caches songCatalog.
        const firstHit = yield* store.matchSong("Rene", "Cafe Deja Vu");
        expect(Option.map(firstHit, (t) => t.id)).toEqual(Option.some(TrackId.make("trk_a")));
        expect(countMatching(queries, catalogNeedle)).toBe(1);

        // Second fallback lookup and a miss reuse the cached songCatalog.
        const secondHit = yield* store.matchSong("Rene", "Cafe Deja Vu");
        const miss = yield* store.matchSong("Nobody", "Missing Track");
        expect(Option.map(secondHit, (t) => t.id)).toEqual(Option.some(TrackId.make("trk_a")));
        expect(Option.isNone(miss)).toBe(true);
        expect(countMatching(queries, catalogNeedle)).toBe(1);

        // Upsert invalidates cached songCatalog.
        yield* store.upsertTrack({
          track: makeTrack({
            id: "trk_c",
            title: "École",
            artist: "Chloé",
          }),
          filePath: "/music/c.flac",
        });
        const afterUpsert = yield* store.matchSong("Chloe", "Ecole");
        expect(Option.map(afterUpsert, (t) => t.id)).toEqual(Option.some(TrackId.make("trk_c")));
        expect(countMatching(queries, catalogNeedle)).toBe(2);

        // Metadata edit invalidates cached songCatalog.
        yield* store.applyTrackMetadataUpdate({
          id: TrackId.make("trk_c"),
          title: "Nouveau Titre!",
          artist: "Chloé",
          artists: ["Chloé"],
          album: "Album Two",
          verifiedAtMs: 1_700_000_000_100,
          source: "test",
          updatedAtMs: 1_700_000_000_100,
        });
        const oldAfterEdit = yield* store.matchSong("Chloe", "Ecole");
        const newAfterEdit = yield* store.matchSong("Chloe", "Nouveau Titre");
        expect(Option.isNone(oldAfterEdit)).toBe(true);
        expect(Option.map(newAfterEdit, (t) => t.id)).toEqual(Option.some(TrackId.make("trk_c")));
        expect(countMatching(queries, catalogNeedle)).toBe(3);

        // Delete invalidates cached songCatalog and exposes the next ORDER BY id winner.
        yield* store.removeTrackById(TrackId.make("trk_a"));
        const afterDelete = yield* store.matchSong("Rene", "Cafe Deja Vu");
        expect(Option.map(afterDelete, (t) => t.id)).toEqual(Option.some(TrackId.make("trk_b")));
        expect(countMatching(queries, catalogNeedle)).toBe(4);

        // Transactional importShazam(commit = true) always bypasses cached songCatalog.
        const user = yield* store.upsertUser({
          username: "shazam_cache",
          displayName: "Shazam Cache",
          role: "member",
        });
        const data = ShazamImport.parseShazam(
          [
            "Artist,Title,Status,Date,Longitude,Latitude",
            "Rene,Cafe Deja Vu,synced,2025-01-01T00:00:00Z,,",
          ].join("\n"),
        );
        const previewReport = yield* store.importShazam(user.id, data, false);
        expect(previewReport.matched).toBe(1);
        expect(countMatching(queries, catalogNeedle)).toBe(4);

        const commitReport = yield* store.importShazam(user.id, data, true);
        expect(commitReport.matched).toBe(1);
        expect(commitReport.imported).toBe(1);
        expect(countMatching(queries, catalogNeedle)).toBe(5);
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
    },
  );

  it.effect("saves queue revisions without reading the previous track IDs", () => {
    const queries: string[] = [];
    return Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const user = yield* store.upsertUser({
        username: "queue_replace",
        displayName: "Queue Replace",
        role: "member",
      });
      const a = TrackId.make("trk_1");
      const b = TrackId.make("trk_2");
      for (const [trackIds, revision, membershipRevision] of [
        [[a, b], 1, 1],
        [[a, b], 2, 1],
        [[b, a], 3, 3],
        [[b, a], 4, 3],
      ] as const) {
        queries.length = 0;
        const input = {
          trackIds,
          currentIndex: revision % 2,
          positionMs: revision * 100,
          isPlaying: true,
        };
        const saved = yield* store.saveQueue(user.id, input);
        expect(countMatching(queries, "playback_queues")).toBe(1);
        expect(saved).toMatchObject({ ...input, revision, membershipRevision });
        expect(yield* store.getQueue(user.id)).toEqual(saved);
      }
    }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
  });

  it.effect(
    "skips track_ids_json on applied updatePlaybackState and returns full queue on conflict",
    () => {
      const queries: string[] = [];
      return Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        yield* TestClock.setTime(1_700_000_000_000);
        const user = yield* store.upsertUser({
          username: "queue_perf",
          displayName: "Queue Perf",
          role: "member",
        });

        // Missing queue conflicts with default empty queue.
        const missingConflict = yield* store.updatePlaybackState(user.id, {
          baseRevision: 0,
          currentIndex: 0,
          positionMs: 1_000,
          isPlaying: true,
        });
        expect(missingConflict.applied).toBe(false);
        if (!missingConflict.applied) {
          expect(missingConflict.queue.trackIds).toEqual([]);
          expect(missingConflict.queue.revision).toBe(0);
          expect(missingConflict.statePatch.revision).toBe(0);
        }

        const trackIds = [TrackId.make("trk_1"), TrackId.make("trk_2"), TrackId.make("trk_3")];
        const saved = yield* store.saveQueue(user.id, {
          trackIds,
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
        });

        queries.length = 0;
        const applied = yield* store.updatePlaybackState(user.id, {
          baseRevision: saved.revision,
          currentIndex: 2,
          positionMs: 42_000,
          isPlaying: true,
        });
        expect(applied.applied).toBe(true);
        expect("queue" in applied).toBe(false);
        expect(applied.statePatch).toEqual({
          userId: user.id,
          currentIndex: 2,
          positionMs: 42_000,
          isPlaying: true,
          revision: saved.revision + 1,
          membershipRevision: saved.membershipRevision ?? saved.revision,
          updatedAtMs: 1_700_000_000_000,
        });
        expect(applied.cursor).toBeGreaterThan(0);
        expect(countMatching(queries, "track_ids_json")).toBe(0);

        // Stale baseRevision loads and returns the full queue with trackIds.
        queries.length = 0;
        const conflict = yield* store.updatePlaybackState(user.id, {
          baseRevision: 999,
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
        });
        expect(conflict.applied).toBe(false);
        if (!conflict.applied) {
          expect(conflict.queue.trackIds).toEqual(trackIds);
          expect(conflict.queue.revision).toBe(saved.revision + 1);
          expect(conflict.queue.currentIndex).toBe(2);
          expect(conflict.queue.positionMs).toBe(42_000);
          expect(conflict.queue.isPlaying).toBe(true);
          expect(conflict.statePatch.revision).toBe(saved.revision + 1);
        }
        expect(countMatching(queries, "track_ids_json")).toBe(1);

        // applyMutation with Queue.UpdatePlaybackState mirrors the same contract.
        const mutApplied = yield* store.applyMutation(
          user.id,
          MutationEnvelope.make({
            version: 1,
            mutationId: "mut_perf_ok",
            userId: user.id,
            issuedAtMs: 1_700_000_000_500,
            mutation: {
              _tag: "Queue",
              mutation: {
                _tag: "UpdatePlaybackState",
                input: {
                  baseRevision: saved.revision + 1,
                  currentIndex: 1,
                  positionMs: 5_000,
                  isPlaying: false,
                },
              },
            },
          }),
        );
        expect(mutApplied.receipt.applied).toBe(true);
        expect(mutApplied.receipt.queueRevision).toBe(saved.revision + 2);
        expect(mutApplied.queue).toBeUndefined();
        expect(mutApplied.queueStatePatch?.positionMs).toBe(5_000);

        const mutConflict = yield* store.applyMutation(
          user.id,
          MutationEnvelope.make({
            version: 1,
            mutationId: "mut_perf_conflict",
            userId: user.id,
            issuedAtMs: 1_700_000_000_600,
            mutation: {
              _tag: "Queue",
              mutation: {
                _tag: "UpdatePlaybackState",
                input: {
                  baseRevision: 0,
                  currentIndex: 0,
                  positionMs: 0,
                  isPlaying: true,
                },
              },
            },
          }),
        );
        expect(mutConflict.receipt.applied).toBe(false);
        expect(mutConflict.queue?.trackIds).toEqual(trackIds);
        expect(mutConflict.queueStatePatch).toBeUndefined();
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
    },
  );

  it("YoutubeMusicImport.parseTakeout handles varied headers, multi-artist columns, missing headers, duplicates, and empty cells", () => {
    const data = parseTakeout(
      [
        {
          filename: "playlists.csv",
          content: [
            "Title,Playlist ID,Description",
            "My Mix,PL_MIX,Road tunes",
            "Minimal,PL_MIN,",
          ].join("\n"),
        },
        {
          filename: "My Mix.csv",
          content: [
            "Notes,Artist Name 2,Playlist Video Creation Timestamp,Artist Name 1,Album,Song Title,Video ID,Artist 3,Title",
            "keep,,2025-01-02T03:04:05Z,Primary Artist,Blue Album,Real Title,vid1,Third Artist,Duplicate Title Ignored",
            "empty-artists,Second Artist,2025-01-01T00:00:00Z,,,,vid2",
            "missing-all,,,,,,,",
          ].join("\n"),
        },
        {
          filename: "Songs.csv",
          content: [
            "Song Title,Tên nghệ sĩ,Nghệ sĩ 2",
            "First Song,Alpha,",
            "Second Song,,Beta",
          ].join("\n"),
        },
      ],
      1_700_000_000_000,
    );

    expect(data.playlists).toHaveLength(1);
    expect(data.playlists[0]).toMatchObject({
      externalId: "PL_MIX",
      name: "My Mix",
      description: "Road tunes",
    });
    expect(data.playlists[0]?.tracks).toEqual([
      {
        videoId: "vid2",
        title: "vid2",
        artists: ["Second Artist"],
        addedAtMs: Date.parse("2025-01-01T00:00:00Z"),
        orderIndex: 0,
      },
      {
        videoId: "vid1",
        title: "Real Title",
        artists: ["Primary Artist", "Third Artist"],
        album: "Blue Album",
        addedAtMs: Date.parse("2025-01-02T03:04:05Z"),
        orderIndex: 1,
      },
    ]);
    expect(data.likedTracks).toEqual([
      { title: "First Song", artists: ["Alpha"], orderIndex: 0 },
      { title: "Second Song", artists: ["Beta"], orderIndex: 1 },
    ]);
  });

  it.effect(
    "importShazam chunks inserts across >100 rows with idempotent dedup, matching, locations, and sync events",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "shazam_batch",
          displayName: "Shazam Batch",
          role: "member",
        });

        yield* store.upsertTrackBatch([
          {
            input: {
              track: makeTrack({
                id: "trk_match_0",
                title: "Café Song",
                artist: "Réné",
              }),
              filePath: "/music/match_0.flac",
            },
          },
          {
            input: {
              track: makeTrack({
                id: "trk_match_1",
                title: "Plain Song",
                artist: "Plain Artist",
              }),
              filePath: "/music/match_1.flac",
            },
          },
        ]);

        const lines = ["Artist,Title,Status,Date,Longitude,Latitude"];
        const base = Date.UTC(2025, 0, 1, 0, 0, 0);
        const total = 255;
        for (let i = 0; i < total; i++) {
          const dt = DateTime.formatIso(DateTime.makeUnsafe(base + i * 20 * 60_000));
          const hasLoc = i % 2 === 0;
          const lon = hasLoc ? "10.1234" : "";
          const lat = hasLoc ? "20.5678" : "";
          if (i === 0) {
            lines.push(`Rene,Cafe Song,synced,${dt},${lon},${lat}`);
          } else if (i === 1) {
            lines.push(`Plain Artist,Plain Song,synced,${dt},${lon},${lat}`);
          } else {
            lines.push(`Unmatched ${i},Song ${i},synced,${dt},${lon},${lat}`);
          }
        }
        const parsed = ShazamImport.parseShazam(lines.join("\n"));

        const preview = yield* store.importShazam(user.id, parsed, false);
        expect(preview).toEqual({
          rows: total,
          invalid: 0,
          duplicates: 0,
          matched: 2,
          withLocation: 128,
          existing: 0,
          pending: total,
          imported: 0,
        });

        const committed = yield* store.importShazam(user.id, parsed, true);
        expect(committed).toEqual({
          rows: total,
          invalid: 0,
          duplicates: 0,
          matched: 2,
          withLocation: 128,
          existing: 0,
          pending: 0,
          imported: total,
        });

        const memoryCountRows = yield* sql<{ readonly cnt: number }>`
          SELECT count(*) AS cnt FROM music_memories WHERE user_id = ${user.id}
        `;
        const syncCountRows = yield* sql<{ readonly cnt: number }>`
          SELECT count(*) AS cnt FROM sync_events
          WHERE user_id = ${user.id} AND event_tag = 'MemoryRecorded'
        `;
        expect(memoryCountRows[0]?.cnt).toBe(total);
        expect(syncCountRows[0]?.cnt).toBe(total);

        const matchedRows = yield* sql<{ readonly track_id: string | null }>`
          SELECT track_id FROM music_memories
          WHERE user_id = ${user.id} AND track_id IS NOT NULL
          ORDER BY heard_at_ms ASC
        `;
        expect(matchedRows.map((r) => r.track_id)).toEqual(["trk_match_0", "trk_match_1"]);

        // Re-importing is idempotent.
        const secondCommit = yield* store.importShazam(user.id, parsed, true);
        expect(secondCommit).toEqual({
          rows: total,
          invalid: 0,
          duplicates: 0,
          matched: 2,
          withLocation: 128,
          existing: total,
          pending: 0,
          imported: 0,
        });

        // Duplicate IDs within a single manually constructed listen list are deduped via ON CONFLICT DO NOTHING.
        const dupListen = {
          artist: "Dup Artist",
          title: "Dup Title",
          key: ShazamImport.songKey("Dup Artist", "Dup Title"),
          heardAtMs: base + 10_000 * 60_000,
          placeLabel: "1.0000, 2.0000",
        };
        const dupReport = yield* store.importShazam(
          user.id,
          { rows: 2, invalid: 0, duplicates: 0, listens: [dupListen, dupListen] },
          true,
        );
        expect(dupReport).toEqual({
          rows: 2,
          invalid: 0,
          duplicates: 0,
          matched: 0,
          withLocation: 2,
          existing: 1,
          pending: 0,
          imported: 1,
        });

        const finalSyncCount = yield* sql<{ readonly cnt: number }>`
          SELECT count(*) AS cnt FROM sync_events
          WHERE user_id = ${user.id} AND event_tag = 'MemoryRecorded'
        `;
        expect(finalSyncCount[0]?.cnt).toBe(total + 1);
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect(
    "loads known artist names once across batched upserts and reuses them for collaboration splits",
    () => {
      const queries: string[] = [];
      return Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const needle = "SELECT DISTINCT artist FROM track_artists";
        yield* store.upsertTrackBatch([
          {
            input: {
              track: makeTrack({ id: "trk_ka_1", title: "A", artist: "tlinh" }),
              filePath: "ka/1.flac",
            },
          },
          {
            input: {
              track: makeTrack({ id: "trk_ka_2", title: "B", artist: "2pillz" }),
              filePath: "ka/2.flac",
            },
          },
        ]);
        expect(countMatching(queries, needle)).toBe(1);
        yield* store.upsertTrackBatch([
          {
            input: {
              track: makeTrack({ id: "trk_ka_3", title: "C", artist: "tlinh & 2pillz" }),
              filePath: "ka/3.flac",
            },
          },
        ]);
        expect(countMatching(queries, needle)).toBe(1);
        const collab = Option.getOrThrow(yield* store.getTrack(TrackId.make("trk_ka_3")));
        expect(collab.artist).toBe("tlinh, 2pillz");
        expect(collab.artists).toEqual(["tlinh", "2pillz"]);

        yield* store.removeTrackBatch([TrackId.make("trk_ka_1")]);
        yield* store.upsertTrackBatch([
          {
            input: {
              track: makeTrack({ id: "trk_ka_4", title: "D", artist: "Solo" }),
              filePath: "ka/4.flac",
            },
          },
        ]);
        expect(countMatching(queries, needle)).toBe(2);
        yield* store.upsertTrackBatch([
          {
            input: {
              track: makeTrack({ id: "trk_ka_5", title: "E", artist: "Solo Two" }),
              filePath: "ka/5.flac",
            },
          },
        ]);
        expect(countMatching(queries, needle)).toBe(2);
      }).pipe(Effect.provide(makeSpiedStoreLayer(queries)));
    },
  );
});

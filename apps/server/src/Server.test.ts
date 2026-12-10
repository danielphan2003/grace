import { describe, expect, it } from "@effect/vitest";
import {
  decodeHealthResponse,
  decodeLibraryStats,
  MemoryId,
  MusicMemory,
  Track,
  TrackId,
  TrackSearchResponse,
  UserId,
} from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";

import * as LibraryStore from "./library/LibraryStore.ts";
import { testHttpLayer, testServicesLayer } from "./testing/app.testkit.ts";

const decodeTrackSearch = Schema.decodeUnknownEffect(TrackSearchResponse);

const sampleTrack = Track.make({
  id: TrackId.make("trk_grace_note"),
  title: "Grace Note",
  artist: "Erid Ensemble",
  album: "Tau Ceti Sessions",
  trackNumber: 1,
  discNumber: 1,
  durationMs: 2_000,
  sizeBytes: 6_400,
  sampleRateHz: 44_100,
  bitDepth: 16,
  codec: "flac",
  replayGainTrackDb: -6.1,
  hasLyrics: true,
  updatedAtMs: 1_796_880_000_000,
});

describe("@grace/server", () => {
  it.effect(
    "persists tracks, indexes FTS5 search, and tracks Music Memories deterministically",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;

        const cursor1 = yield* store.upsertTrack({
          track: sampleTrack,
          filePath: "fixtures/tracks/01-grace-note.flac",
        });
        expect(cursor1).toBe(1);

        const found = yield* store.getTrack(sampleTrack.id);
        expect(Option.isSome(found)).toBe(true);
        if (Option.isSome(found)) {
          expect(found.value.title).toBe("Grace Note");
        }

        const ftsMatches = yield* store.searchTracks("Erid");
        expect(ftsMatches).toHaveLength(1);
        expect(ftsMatches[0]?.id).toBe(sampleTrack.id);

        const noMatches = yield* store.searchTracks("NonexistentArtist");
        expect(noMatches).toHaveLength(0);

        const cursor2 = yield* store.recordMemory(
          MusicMemory.make({
            id: MemoryId.make("mem_01"),
            userId: UserId.make("danie"),
            trackId: sampleTrack.id,
            recognizedTitle: "Grace Note",
            recognizedArtist: "Erid Ensemble",
            heardAtMs: 1_796_880_000_000,
            placeLabel: "District 1 Coffee",
            note: "Rainy morning espresso",
            source: "listen",
          }),
        );
        expect(cursor2).toBe(2);

        const memories = yield* store.listMemories("danie");
        expect(memories).toHaveLength(1);
        expect(memories[0]?.placeLabel).toBe("District 1 Coffee");

        const stats = yield* store.stats();
        expect(stats).toEqual({
          trackCount: 1,
          albumCount: 1,
          artistCount: 1,
          memoryCount: 1,
          syncCursor: 2,
        });
      }).pipe(Effect.provide(testServicesLayer)),
  );

  it.effect("serves /api/health, /api/stats, and /api/tracks over HTTP", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(testHttpLayer)),
      (webHandler) =>
        Effect.gen(function* () {
          const healthRes = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://grace.local/api/health")),
          );
          expect(healthRes.status).toBe(200);
          const healthBody: unknown = yield* Effect.promise(() => healthRes.json());
          const health = yield* decodeHealthResponse(healthBody);
          expect(health.status).toBe("ok");
          expect(health.service).toBe("grace-server");
          expect(health.fts5Enabled).toBe(true);

          const statsRes = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://grace.local/api/stats")),
          );
          expect(statsRes.status).toBe(200);
          const statsBody: unknown = yield* Effect.promise(() => statsRes.json());
          const stats = yield* decodeLibraryStats(statsBody);
          expect(stats.trackCount).toBe(0);

          const searchRes = yield* Effect.promise(() =>
            webHandler.handler(new Request("http://grace.local/api/tracks?q=Grace")),
          );
          expect(searchRes.status).toBe(200);
          const searchBody: unknown = yield* Effect.promise(() => searchRes.json());
          const search = yield* decodeTrackSearch(searchBody);
          expect(search.query).toBe("Grace");
          expect(search.tracks).toEqual([]);
        }),
      (webHandler) => Effect.promise(() => webHandler.dispose()),
    ),
  );
});

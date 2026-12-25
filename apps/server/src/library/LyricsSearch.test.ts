import { LyricsDocument, Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";

import { makeTestServicesLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as LibraryStore from "./LibraryStore.ts";

describe("@grace/server/library/LyricsSearch", () => {
  it.effect("indexes lyric text and updates the index when lyrics change", () =>
    Effect.gen(function* () {
      const layer = makeTestServicesLayer();
      yield* Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const trackId = TrackId.make("trk_lyrics_search");
        yield* store.upsertTrack({
          track: Track.make({
            id: trackId,
            title: "Bohemian Rhapsody",
            artist: "Queen",
            album: "A Night at the Opera",
            durationMs: 355_000,
            sizeBytes: 12_000_000,
            sampleRateHz: 44_100,
            bitDepth: 16,
            codec: "flac",
            hasLyrics: true,
            updatedAtMs: 1_796_880_000_000,
          }),
          filePath: "Queen/Bohemian Rhapsody.flac",
          mtimeMs: 1_796_880_000_000,
        });

        const doc = (text: string, translation?: string): LyricsDocument =>
          LyricsDocument.make({
            trackId,
            format: "lrc",
            lines: [
              {
                startMs: 0,
                endMs: 1_000,
                text,
                ...(translation === undefined ? {} : { translation }),
                voice: "lead",
                words: [],
              },
            ],
          });

        yield* store.upsertLyrics(doc("Is this the real life", "real life translation"), 1);
        expect((yield* store.searchTracks("real life")).map((t) => t.id)).toEqual([trackId]);
        expect((yield* store.searchTracks("translation")).map((t) => t.id)).toEqual([trackId]);

        yield* store.upsertLyrics(doc("Nothing left of the old verse"), 2);
        expect(yield* store.searchTracks("real life")).toEqual([]);
        expect((yield* store.searchTracks("old verse")).map((t) => t.id)).toEqual([trackId]);
      }).pipe(Effect.provide(layer));
    }),
  );
});

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decodeHealthResponse, decodeLyricsDocument, decodeTrack, TrackId } from "./index.ts";

describe("@grace/contracts", () => {
  it.effect("decodes valid track, health, and karaoke lyrics payloads", () =>
    Effect.gen(function* () {
      const track = yield* decodeTrack({
        id: "trk_01",
        title: "Grace Note",
        artist: "Erid Ensemble",
        album: "Tau Ceti Sessions",
        trackNumber: 1,
        durationMs: 245_000,
        sizeBytes: 31_457_280,
        sampleRateHz: 44_100,
        bitDepth: 16,
        codec: "flac",
        replayGainTrackDb: -6.2,
        hasLyrics: true,
        updatedAtMs: 1_796_880_000_000,
      });

      expect(track.id).toBe(TrackId.make("trk_01"));
      expect(track.codec).toBe("flac");

      const health = yield* decodeHealthResponse({
        status: "ok",
        service: "grace-server",
        version: "0.1.0",
        runtime: "bun",
        sqliteWal: true,
        fts5Enabled: true,
        incrementalVacuumEnabled: true,
        syncCursor: 4,
      });

      expect(health.sqliteWal).toBe(true);
      expect(health.fts5Enabled).toBe(true);

      const lyrics = yield* decodeLyricsDocument({
        trackId: "trk_01",
        format: "ttml",
        language: "ja",
        lines: [
          {
            startMs: 500,
            endMs: 2_500,
            text: "星を聴く",
            romanization: "hoshi o kiku",
            translation: "listening to the stars",
            voice: "lead",
            words: [
              { startMs: 500, endMs: 1_200, text: "星を", romanization: "hoshi o" },
              { startMs: 1_200, endMs: 2_500, text: "聴く", romanization: "kiku" },
            ],
          },
        ],
      });

      expect(lyrics.lines).toHaveLength(1);
      expect(lyrics.lines[0]?.words).toHaveLength(2);
    }),
  );
});

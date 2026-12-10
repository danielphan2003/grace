import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as LibraryStore from "../library/LibraryStore.ts";
import { FIXTURES_TRACKS_DIR, makeTestServicesLayer } from "../testing/app.testkit.ts";
import * as FlacParser from "./FlacParser.ts";
import * as LibraryScanner from "./LibraryScanner.ts";
import * as LyricsParser from "./LyricsParser.ts";

describe("@grace/server/scanner", () => {
  it.effect("parses real FLAC Vorbis comments, ReplayGain 2.0, and embedded cover PNG", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bytes = yield* fs.readFile(path.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac"));
      const parsed = FlacParser.parseFlacMetadata(bytes);

      expect(parsed).toBeDefined();
      expect(parsed?.title).toBe("Grace Note");
      expect(parsed?.artist).toBe("Erid Ensemble");
      expect(parsed?.album).toBe("Tau Ceti Sessions");
      expect(parsed?.trackNumber).toBe(1);
      expect(parsed?.sampleRateHz).toBe(44_100);
      expect(parsed?.bitDepth).toBe(16);
      expect(parsed?.durationMs).toBe(2_000);
      expect(parsed?.replayGainTrackDb).toBeCloseTo(-6.1, 2);
      expect(parsed?.replayGainAlbumDb).toBeCloseTo(-5.8, 2);
      expect(parsed?.replayGainTrackPeak).toBeCloseTo(0.921, 3);
      expect(parsed?.picture?.mimeType).toBe("image/png");
      expect((parsed?.picture?.data.length ?? 0) > 100).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("parses TTML duet/background/romanization/translation and ELRC word timings", () => {
    const ttml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xml:lang="ja">
  <head>
    <metadata>
      <itunes:translations><translation lang="en"><text for="L1">listening to the stars</text></translation></itunes:translations>
      <itunes:transliterations><transliteration lang="ja-Latn"><text for="L1">hoshi o kiku</text></transliteration></itunes:transliterations>
    </metadata>
  </head>
  <body>
    <div>
      <p begin="00:00.100" end="00:01.000" itunes:key="L1" ttm:agent="v2">
        <span begin="00:00.100" end="00:00.500">星を</span>
        <span begin="00:00.500" end="00:01.000">聴く</span>
        <span ttm:role="x-bg" begin="00:00.600" end="00:01.000">(stars)</span>
      </p>
    </div>
  </body>
</tt>`;
    const doc = LyricsParser.parseTtmlLyrics(TrackId.make("trk_1"), ttml);
    expect(doc.language).toBe("ja");
    expect(doc.lines).toHaveLength(2);
    expect(doc.lines[0]?.voice).toBe("duet");
    expect(doc.lines[0]?.romanization).toBe("hoshi o kiku");
    expect(doc.lines[0]?.translation).toBe("listening to the stars");
    expect(doc.lines[0]?.words).toHaveLength(2);
    expect(doc.lines[1]?.voice).toBe("background");

    const elrc = `[00:00.10]<00:00.10>First <00:00.45>chord\n[00:01.20]<00:01.20>Second\n`;
    const elrcDoc = LyricsParser.parseLrcLyrics(TrackId.make("trk_2"), elrc, "elrc");
    expect(elrcDoc.lines).toHaveLength(2);
    expect(elrcDoc.lines[0]?.words).toEqual([
      { startMs: 100, endMs: 450, text: "First" },
      { startMs: 450, endMs: 1_200, text: "chord" },
    ]);
  });

  it.effect(
    "scans fixtures incrementally, skips unchanged files, and removes deleted tracks cleanly",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-scan-test-" });
        for (const file of [
          "01-grace-note.flac",
          "01-grace-note.ttml",
          "02-tau-ceti-dawn.flac",
          "02-tau-ceti-dawn.elrc",
          "cover.png",
        ]) {
          yield* fs.copyFile(path.join(FIXTURES_TRACKS_DIR, file), path.join(tempDir, file));
        }

        const layer = makeTestServicesLayer({ musicDir: tempDir });
        yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;

          const first = yield* scanner.scanNow();
          expect(first.scannedFiles).toBe(2);
          expect(first.indexedTracks).toBe(2);
          expect(first.skippedUnchanged).toBe(0);
          expect(first.lyricsIndexed).toBe(2);
          expect(first.coversExtracted).toBeGreaterThanOrEqual(1);

          const second = yield* scanner.scanNow();
          expect(second.indexedTracks).toBe(0);
          expect(second.skippedUnchanged).toBe(2);

          const tracks = yield* store.searchTracks("");
          expect(tracks).toHaveLength(2);
          const firstTrack = tracks[0];
          expect(firstTrack?.coverHash).toBeDefined();
          if (firstTrack !== undefined) {
            const lyrics = yield* store.getLyrics(firstTrack.id);
            expect(Option.isSome(lyrics)).toBe(true);
            if (firstTrack.coverHash !== undefined) {
              const cover = yield* store.getCover(firstTrack.coverHash);
              expect(Option.isSome(cover)).toBe(true);
            }
          }

          // Delete one file and verify background DrainableWorker scan removes it cleanly.
          yield* fs.remove(path.join(tempDir, "02-tau-ceti-dawn.flac"));
          expect(yield* scanner.enqueueScan()).toBe(true);
          yield* scanner.drain;

          const remaining = yield* store.searchTracks("");
          expect(remaining).toHaveLength(1);
          const delta = yield* store.syncDelta(first.syncCursor);
          expect(delta.removedTrackIds).toHaveLength(1);
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

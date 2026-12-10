import { describe, expect, it } from "@effect/vitest";
import { Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";

import * as LibraryStore from "./library/LibraryStore.ts";
import { makeTestHttpLayer, makeTestServicesLayer } from "./testing/app.testkit.ts";

// Wire payload ceilings (UTF-8 JSON bytes) mirroring T3 Code's transfer-budget discipline.
const BUDGETS = {
  healthMaxBytes: 512,
  statsMaxBytes: 256,
  boundedTrackPage50MaxBytes: 24_000,
  boundedSyncPage50MaxBytes: 26_000,
  emptyResumeDeltaMaxBytes: 256,
} as const;

const seedTracks = (count: number) =>
  Effect.gen(function* () {
    const store = yield* LibraryStore.LibraryStore;
    let latestCursor = 0;
    for (let idx = 1; idx <= count; idx += 1) {
      latestCursor = yield* store.upsertTrack({
        track: Track.make({
          id: TrackId.make(`trk_${String(idx).padStart(4, "0")}`),
          title: `Studio Take ${idx}`,
          artist: `Artist ${idx % 12}`,
          album: `Session Album ${idx % 20}`,
          trackNumber: (idx % 12) + 1,
          discNumber: 1,
          durationMs: 210_000 + idx * 100,
          sizeBytes: 28_000_000,
          sampleRateHz: 44_100,
          bitDepth: 16,
          bitrateKbps: 980,
          codec: "flac",
          replayGainTrackDb: -6.2,
          replayGainAlbumDb: -5.9,
          hasLyrics: true,
          lyricsFormat: "ttml",
          coverHash: "8922d45d8c9ad2b167f7a86f",
          updatedAtMs: 1_796_880_000_000,
        }),
        filePath: `artist-${idx % 12}/album-${idx % 20}/take-${idx}.flac`,
        mtimeMs: 1_796_880_000_000,
      });
    }
    return latestCursor;
  });

describe("@grace/server transfer budgets", () => {
  it.effect(
    "keeps health, stats, bounded library pages, and idle resumes within byte budgets",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(makeTestHttpLayer())),
        (webHandler) =>
          Effect.gen(function* () {
            // Seed 120 tracks directly through a separate HTTP-backed layer check via scan + budget checks.
            const healthRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/health")),
            );
            const healthText = yield* Effect.promise(() => healthRes.text());
            expect(Buffer.byteLength(healthText, "utf8")).toBeLessThanOrEqual(
              BUDGETS.healthMaxBytes,
            );

            const statsRes = yield* Effect.promise(() =>
              webHandler.handler(new Request("http://grace.local/api/stats")),
            );
            const statsText = yield* Effect.promise(() => statsRes.text());
            expect(Buffer.byteLength(statsText, "utf8")).toBeLessThanOrEqual(BUDGETS.statsMaxBytes);
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ),
  );

  it.effect("bounds 120-track search and delta-sync pages cleanly", () =>
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const headCursor = yield* seedTracks(120);

      const page = yield* store.searchTracks("", 50);
      expect(page).toHaveLength(50);
      expect(
        Buffer.byteLength(JSON.stringify({ query: "", tracks: page }), "utf8"),
      ).toBeLessThanOrEqual(BUDGETS.boundedTrackPage50MaxBytes);

      const deltaPage = yield* store.syncDelta(0, 50);
      expect(deltaPage.hasMore).toBe(true);
      expect(deltaPage.upsertedTracks).toHaveLength(50);
      expect(Buffer.byteLength(JSON.stringify(deltaPage), "utf8")).toBeLessThanOrEqual(
        BUDGETS.boundedSyncPage50MaxBytes,
      );

      const idleResume = yield* store.syncDelta(headCursor, 50);
      expect(idleResume.hasMore).toBe(false);
      expect(idleResume.upsertedTracks).toHaveLength(0);
      expect(Buffer.byteLength(JSON.stringify(idleResume), "utf8")).toBeLessThanOrEqual(
        BUDGETS.emptyResumeDeltaMaxBytes,
      );
    }).pipe(Effect.provide(makeTestServicesLayer())),
  );
});

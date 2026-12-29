import { spyOn } from "bun:test";
import { LyricLine, LyricsDocument, Track, TrackId } from "@grace/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as GraceOperations from "../http/GraceOperations.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import { hasWordTiming } from "../scanner/LyricsParser.ts";
import {
  closeLoopbackServer,
  makeTestServicesLayer,
  serverUrl,
  startLoopbackServer,
} from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as LyricsEnricher from "./LyricsEnricher.ts";

const SAMPLE_TTML = `<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml">
  <body>
    <div>
      <p begin="00:01.000" end="00:03.000">
        <span begin="00:01.000" end="00:01.800">Hello </span>
        <span begin="00:01.800" end="00:03.000">world</span>
      </p>
    </div>
  </body>
</tt>`;

const FOUND_LYRICS_RESPONSE = {
  level: "word",
  format: "ttml",
  extension: ".ttml",
  content: SAMPLE_TTML,
  source: "mock",
};

const MISS_LYRICS_RESPONSE = {
  content: "",
  format: "lrc",
  extension: ".lrc",
  source: "mock",
};

const makeMissingTrack = (id: string, title: string, updatedAtMs: number): Track => {
  const trackId = TrackId.make(id);
  return Track.make({
    id: trackId,
    title,
    artist: "Artist",
    album: "Album",
    durationMs: 180_000,
    sizeBytes: 10_000_000,
    sampleRateHz: 44_100,
    bitDepth: 16,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs,
  });
};

const startMockLyricsServer = (
  respond: (url: URL) => { readonly status?: number; readonly body?: unknown },
) =>
  Effect.acquireRelease(
    Effect.promise(() =>
      startLoopbackServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== "/lyrics") {
          res.writeHead(404);
          res.end();
          return;
        }
        const response = respond(url);
        res.writeHead(response.status ?? 200, { "content-type": "application/json" });
        res.end(response.body === undefined ? "" : JSON.stringify(response.body));
      }),
    ),
    (server) => Effect.promise(() => closeLoopbackServer(server)),
  );

describe("@grace/server/acquisition/LyricsEnricher", () => {
  it.effect("reads the track once for lyrics cache hits, misses, cooldown and repair", () =>
    Effect.gen(function* () {
      const server = yield* startMockLyricsServer(() => ({ body: MISS_LYRICS_RESPONSE }));
      const layer = makeTestServicesLayer({ acquisitionUrl: Option.some(serverUrl(server)) });

      yield* Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const track = makeMissingTrack("trk_lookup", "Lookup", 1000);
        yield* store.upsertTrack({ track, filePath: "lookup.flac", mtimeMs: 1000 });
        const files = spyOn(store, "getTrackFile");
        const entries = spyOn(store, "getLyricsEntry");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            files.mockRestore();
            entries.mockRestore();
          }),
        );
        const read = Effect.fn("test.readLyrics")(function* (expectedEntryReads: number) {
          files.mockClear();
          entries.mockClear();
          const doc = yield* GraceOperations.trackLyrics(track.id);
          expect(files).toHaveBeenCalledTimes(1);
          expect(entries).toHaveBeenCalledTimes(expectedEntryReads);
          return doc;
        });

        expect(yield* read(2)).toBeNull();
        expect(yield* read(1)).toBeNull();

        const poisoned = LyricsDocument.make({
          trackId: track.id,
          format: "plain",
          lines: ["[00:01.00]First", "[00:02.00]Second"].map((text) =>
            LyricLine.make({ startMs: 0, endMs: 0, text, voice: "lead", words: [] }),
          ),
        });
        yield* store.upsertLyrics(poisoned, 1000);
        yield* TestClock.adjust("7 hours");
        const repaired = yield* read(2);
        expect(repaired?.format).toBe("lrc");
        expect(repaired?.lines[0]?.startMs).toBe(1000);
        yield* TestClock.adjust("7 hours");
        expect(yield* read(1)).toEqual(repaired);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live(
    "enriches tracks missing lyrics, persists sidecar via importer, and marks hasLyrics=true",
    () =>
      Effect.gen(function* () {
        const receivedSidecars: Array<{
          relativePath: string;
          extension: string;
          content: string;
        }> = [];

        const acquisitionServer = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startLoopbackServer((req, res) => {
              const url = new URL(req.url ?? "/", "http://127.0.0.1");
              if (url.pathname === "/lyrics") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    level: "word",
                    format: "ttml",
                    extension: ".ttml",
                    content: SAMPLE_TTML,
                    source: "unison",
                  }),
                );
                return;
              }
              res.writeHead(404);
              res.end();
            }),
          ),
          (server) => Effect.promise(() => closeLoopbackServer(server)),
        );

        const importerServer = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startLoopbackServer((req, res) => {
              if (req.method === "POST" && req.url === "/sidecar") {
                const chunks: Array<Buffer> = [];
                req.on("data", (c) => chunks.push(Buffer.from(c)));
                req.on("end", () => {
                  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                    relativePath: string;
                    extension: string;
                    content: string;
                  };
                  receivedSidecars.push(parsed);
                  res.writeHead(201, { "content-type": "application/json" });
                  res.end(JSON.stringify({ status: "written" }));
                });
                return;
              }
              res.writeHead(404);
              res.end();
            }),
          ),
          (server) => Effect.promise(() => closeLoopbackServer(server)),
        );

        const layer = makeTestServicesLayer({
          acquisitionUrl: Option.some(serverUrl(acquisitionServer)),
          importUrl: Option.some(serverUrl(importerServer)),
        });

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const enricher = yield* LyricsEnricher.LyricsEnricher;

          const trackId = TrackId.make("trk_enrich_test");
          const track = Track.make({
            id: trackId,
            title: "Go Easy",
            artist: "Dua Lipa",
            album: "Future Nostalgia",
            durationMs: 192_000,
            sizeBytes: 12_000_000,
            sampleRateHz: 44_100,
            bitDepth: 16,
            codec: "flac",
            hasLyrics: false,
            updatedAtMs: 1_796_880_000_000,
          });
          yield* store.upsertTrack({
            track,
            filePath: "Dua Lipa/Go Easy.flac",
            mtimeMs: 1_796_880_000_000,
          });

          const summary = yield* enricher.enrichMissingBatch(5);
          expect(summary).toEqual({ checked: 1, enriched: 1 });

          expect(receivedSidecars).toHaveLength(1);
          expect(receivedSidecars[0]?.relativePath).toBe("Dua Lipa/Go Easy.flac");
          expect(receivedSidecars[0]?.extension).toBe(".ttml");
          expect(receivedSidecars[0]?.content).toContain("Hello ");

          const updated = Option.getOrThrow(yield* store.getTrackFile(trackId));
          expect(updated.track.hasLyrics).toBe(true);

          const cached = Option.getOrThrow(yield* store.getLyrics(trackId));
          expect(cached.format).toBe("ttml");
          expect(hasWordTiming(cached)).toBe(true);

          // Subsequent missing-lyrics scan skips the already enriched track.
          const secondSummary = yield* enricher.enrichMissingBatch(5);
          expect(secondSummary).toEqual({ checked: 0, enriched: 0 });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live("skips cooled newest tracks so older eligible tracks are not starved", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      const acquisitionServer = yield* startMockLyricsServer((url) => {
        const title = url.searchParams.get("title") ?? "";
        requested.push(title);
        const isMiss = title === "Track 9" || title === "Track 8" || title === "Track 7";
        return { body: isMiss ? MISS_LYRICS_RESPONSE : FOUND_LYRICS_RESPONSE };
      });
      const layer = makeTestServicesLayer({
        acquisitionUrl: Option.some(serverUrl(acquisitionServer)),
      });

      yield* Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const enricher = yield* LyricsEnricher.LyricsEnricher;
        for (let index = 0; index < 10; index += 1) {
          yield* store.upsertTrack({
            track: makeMissingTrack(`trk_starve_${index}`, `Track ${index}`, 1_000 + index),
            filePath: `starve-${index}.flac`,
            mtimeMs: 1_000 + index,
          });
        }

        const summaries = [];
        for (let run = 0; run < 4; run += 1) {
          summaries.push(yield* enricher.enrichMissingBatch(1));
        }
        expect(summaries).toEqual([
          { checked: 1, enriched: 0 },
          { checked: 1, enriched: 0 },
          { checked: 1, enriched: 0 },
          { checked: 1, enriched: 1 },
        ]);
        expect(requested).toEqual(["Track 9", "Track 8", "Track 7", "Track 6"]);

        const nextSummary = yield* enricher.enrichMissingBatch(2);
        expect(nextSummary).toEqual({ checked: 2, enriched: 2 });
        expect(requested.slice(4).sort()).toEqual(["Track 4", "Track 5"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("honors cooldown and retries once the cooldown expires", () =>
    Effect.gen(function* () {
      const t0 = 1_800_000_000_000;
      let requests = 0;
      const acquisitionServer = yield* startMockLyricsServer(() => {
        requests += 1;
        return { body: requests === 1 ? MISS_LYRICS_RESPONSE : FOUND_LYRICS_RESPONSE };
      });
      const layer = makeTestServicesLayer({
        acquisitionUrl: Option.some(serverUrl(acquisitionServer)),
      });

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(t0);
        const store = yield* LibraryStore.LibraryStore;
        const enricher = yield* LyricsEnricher.LyricsEnricher;
        const trackId = TrackId.make("trk_cooldown");
        yield* store.upsertTrack({
          track: makeMissingTrack("trk_cooldown", "Cool Track", 1_000),
          filePath: "cool.flac",
          mtimeMs: 1_000,
        });

        expect(yield* enricher.enrichMissingBatch(1)).toEqual({ checked: 1, enriched: 0 });
        expect(requests).toBe(1);
        expect(yield* enricher.enrichMissingBatch(1)).toEqual({ checked: 0, enriched: 0 });
        expect(requests).toBe(1);

        yield* TestClock.setTime(t0 + 6 * 60 * 60_000 + 1);
        expect(yield* enricher.enrichMissingBatch(1)).toEqual({ checked: 1, enriched: 1 });
        expect(requests).toBe(2);
        const updated = Option.getOrThrow(yield* store.getTrackFile(trackId));
        expect(updated.track.hasLyrics).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("bounds concurrent upstream requests and records every result", () =>
    Effect.gen(function* () {
      const totalTracks = 8;
      const expectedCap = 4;
      let requests = 0;
      let inFlight = 0;
      let maxInFlight = 0;
      const reachedCap = yield* Deferred.make<void>();
      let releaseResponses: (() => void) | undefined;
      const releaseGate = new Promise<void>((resolve) => {
        releaseResponses = resolve;
      });
      const release = () => {
        releaseResponses?.();
        releaseResponses = undefined;
      };
      const acquisitionServer = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startLoopbackServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (url.pathname !== "/lyrics") {
              res.writeHead(404);
              res.end();
              return;
            }
            requests += 1;
            inFlight += 1;
            if (inFlight > maxInFlight) maxInFlight = inFlight;
            if (requests === expectedCap) Deferred.doneUnsafe(reachedCap, Effect.void);
            releaseGate.then(() => {
              inFlight -= 1;
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify(FOUND_LYRICS_RESPONSE));
            });
          }),
        ),
        (server) =>
          Effect.promise(() => {
            release();
            return closeLoopbackServer(server);
          }),
      );
      const layer = makeTestServicesLayer({
        acquisitionUrl: Option.some(serverUrl(acquisitionServer)),
      });

      yield* Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const enricher = yield* LyricsEnricher.LyricsEnricher;
        for (let index = 0; index < totalTracks; index += 1) {
          yield* store.upsertTrack({
            track: makeMissingTrack(
              `trk_concurrent_${index}`,
              `Concurrent ${index}`,
              1_000 + index,
            ),
            filePath: `concurrent-${index}.flac`,
            mtimeMs: 1_000 + index,
          });
        }

        const batchFiber = yield* Effect.forkChild(enricher.enrichMissingBatch(totalTracks));
        yield* Deferred.await(reachedCap);
        expect(requests).toBe(expectedCap);
        expect(maxInFlight).toBeLessThanOrEqual(expectedCap);
        release();
        const summary = yield* Fiber.join(batchFiber);
        expect(summary).toEqual({ checked: totalTracks, enriched: totalTracks });
        expect(requests).toBe(totalTracks);
        expect(maxInFlight).toBeLessThanOrEqual(expectedCap);
      }).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(release)));
    }),
  );

  it.effect("applies error and miss cooldowns with matching totals before retrying", () =>
    Effect.gen(function* () {
      const t0 = 1_800_000_000_000;
      const attempts = new Map<string, number>();
      const acquisitionServer = yield* startMockLyricsServer((url) => {
        const title = url.searchParams.get("title") ?? "";
        const attempt = (attempts.get(title) ?? 0) + 1;
        attempts.set(title, attempt);
        if (title === "Track Error" && attempt === 1) {
          return { status: 500, body: { error: "upstream failed" } };
        }
        if (title === "Track Miss" && attempt === 1) {
          return { body: MISS_LYRICS_RESPONSE };
        }
        return { body: FOUND_LYRICS_RESPONSE };
      });
      const layer = makeTestServicesLayer({
        acquisitionUrl: Option.some(serverUrl(acquisitionServer)),
      });

      yield* Effect.gen(function* () {
        yield* TestClock.setTime(t0);
        const store = yield* LibraryStore.LibraryStore;
        const enricher = yield* LyricsEnricher.LyricsEnricher;
        yield* store.upsertTrack({
          track: makeMissingTrack("trk_error", "Track Error", 2_000),
          filePath: "error.flac",
          mtimeMs: 2_000,
        });
        yield* store.upsertTrack({
          track: makeMissingTrack("trk_miss", "Track Miss", 1_000),
          filePath: "miss.flac",
          mtimeMs: 1_000,
        });

        expect(yield* enricher.enrichMissingBatch(2)).toEqual({ checked: 2, enriched: 0 });
        expect(yield* enricher.enrichMissingBatch(2)).toEqual({ checked: 0, enriched: 0 });
        expect([...attempts.values()]).toEqual([1, 1]);

        yield* TestClock.setTime(t0 + 15 * 60_000 + 1);
        expect(yield* enricher.enrichMissingBatch(2)).toEqual({ checked: 1, enriched: 1 });
        expect(yield* enricher.enrichMissingBatch(2)).toEqual({ checked: 0, enriched: 0 });

        yield* TestClock.setTime(t0 + 6 * 60 * 60_000 + 1);
        expect(yield* enricher.enrichMissingBatch(2)).toEqual({ checked: 1, enriched: 1 });
        expect(attempts.get("Track Error")).toBe(2);
        expect(attempts.get("Track Miss")).toBe(2);
        expect(
          Option.getOrThrow(yield* store.getTrackFile(TrackId.make("trk_error"))).track.hasLyrics,
        ).toBe(true);
        expect(
          Option.getOrThrow(yield* store.getTrackFile(TrackId.make("trk_miss"))).track.hasLyrics,
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("returns zero totals for empty candidates and non-positive limits", () =>
    Effect.gen(function* () {
      let requests = 0;
      const acquisitionServer = yield* startMockLyricsServer(() => {
        requests += 1;
        return { body: FOUND_LYRICS_RESPONSE };
      });
      const layer = makeTestServicesLayer({
        acquisitionUrl: Option.some(serverUrl(acquisitionServer)),
      });

      yield* Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const enricher = yield* LyricsEnricher.LyricsEnricher;
        expect(yield* enricher.enrichMissingBatch(5)).toEqual({ checked: 0, enriched: 0 });
        expect(requests).toBe(0);

        yield* store.upsertTrack({
          track: makeMissingTrack("trk_limit_zero", "Limit Zero", 1_000),
          filePath: "limit-zero.flac",
          mtimeMs: 1_000,
        });
        expect(yield* enricher.enrichMissingBatch(0)).toEqual({ checked: 0, enriched: 0 });
        expect(requests).toBe(0);
      }).pipe(Effect.provide(layer));
    }),
  );
});

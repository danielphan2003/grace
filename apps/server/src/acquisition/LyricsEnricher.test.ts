// @effect-diagnostics nodeBuiltinImport:off -- spawns loopback mock HTTP servers to verify LyricsEnricher end-to-end.
import * as NodeHttp from "node:http";

import { Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as LibraryStore from "../library/LibraryStore.ts";
import { hasWordTiming } from "../scanner/LyricsParser.ts";
import { makeTestServicesLayer } from "../testing/app.testkit.ts";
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

const startLoopbackServer = (handler: NodeHttp.RequestListener): Promise<NodeHttp.Server> =>
  new Promise((resolve, reject) => {
    const server = NodeHttp.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });

const serverUrl = (server: NodeHttp.Server): string => {
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP server address");
  }
  return `http://127.0.0.1:${addr.port}`;
};

describe("@grace/server/acquisition/LyricsEnricher", () => {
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
          (server) => Effect.promise(() => new Promise<void>((r) => server.close(() => r()))),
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
          (server) => Effect.promise(() => new Promise<void>((r) => server.close(() => r()))),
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

          const updated = yield* store.getTrackFile(trackId);
          expect(Option.isSome(updated)).toBe(true);
          if (Option.isSome(updated)) {
            expect(updated.value.track.hasLyrics).toBe(true);
          }

          const cached = yield* store.getLyrics(trackId);
          expect(Option.isSome(cached)).toBe(true);
          if (Option.isSome(cached)) {
            expect(cached.value.format).toBe("ttml");
            expect(hasWordTiming(cached.value)).toBe(true);
          }

          // Subsequent missing-lyrics scan skips the already enriched track.
          const secondSummary = yield* enricher.enrichMissingBatch(5);
          expect(secondSummary).toEqual({ checked: 0, enriched: 0 });
        }).pipe(Effect.provide(layer));
      }),
  );
});

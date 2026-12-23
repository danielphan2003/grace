// @effect-diagnostics nodeBuiltinImport:off -- invokes ffmpeg to synthesize realistic FLAC/PNG fixtures and verifies gzip payloads.
import * as NodeChildProcess from "node:child_process";
import * as NodeZlib from "node:zlib";

import * as BunServices from "@effect/platform-bun/BunServices";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { describe, expect, it } from "./testing/effectTest.ts";
import { decodeScanSummary, Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "./config/ServerConfig.ts";
import * as HttpConditional from "./http/HttpConditional.ts";
import * as LibraryStore from "./library/LibraryStore.ts";
import * as Main from "./Main.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import { makeTestHttpLayer, makeTestServicesLayer } from "./testing/app.testkit.ts";

// Wire payload ceilings (UTF-8 JSON bytes) mirroring T3 Code's transfer-budget discipline.
const BUDGETS = {
  healthMaxBytes: 512,
  statsMaxBytes: 256,
  boundedTrackPage50MaxBytes: 24_000,
  boundedSyncPage50MaxBytes: 26_000,
  emptyResumeDeltaMaxBytes: 256,
  coverThumb128WebpMaxBytes: 16 * 1024,
} as const;

const runFfmpeg = (args: ReadonlyArray<string>): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Uint8Array) => {
      stderr += Buffer.from(chunk).toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr}`));
    });
  });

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

  it.effect(
    "enforces resized WebP cover budgets, gzip origin compression, adaptive Opus savings, and static ETags",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-budget-" });
        const musicDir = path.join(tmpRoot, "music");
        const webDistDir = path.join(tmpRoot, "web");
        const assetsDir = path.join(webDistDir, "assets");
        yield* fs.makeDirectory(musicDir, { recursive: true });
        yield* fs.makeDirectory(assetsDir, { recursive: true });

        const flacPath = path.join(musicDir, "01-noise.flac");
        const coverPath = path.join(musicDir, "cover.png");
        const lyricsPath = path.join(musicDir, "01-noise.ttml");

        yield* Effect.promise(() =>
          Promise.all([
            runFfmpeg([
              "-v",
              "error",
              "-y",
              "-f",
              "lavfi",
              "-i",
              "anoisesrc=d=3:c=pink:r=44100:a=0.5",
              "-ac",
              "2",
              "-c:a",
              "flac",
              flacPath,
            ]),
            runFfmpeg([
              "-v",
              "error",
              "-y",
              "-f",
              "lavfi",
              "-i",
              "testsrc2=s=512x512:d=1",
              "-frames:v",
              "1",
              coverPath,
            ]),
          ]),
        );

        yield* fs.copyFile(flacPath, path.join(musicDir, "02-noise.flac"));
        yield* fs.copyFile(flacPath, path.join(musicDir, "03-noise.flac"));

        const ttmlLines = Array.from(
          { length: 24 },
          (_, i) =>
            `<p begin="00:00:${String(i).padStart(2, "0")}.000" end="00:00:${String(i + 1).padStart(2, "0")}.000">Signal line ${i} across tau ceti frequencies</p>`,
        ).join("\n");
        yield* fs.writeFileString(
          lyricsPath,
          `<?xml version="1.0" encoding="utf-8"?><tt xmlns="http://www.w3.org/ns/ttml"><body><div>${ttmlLines}</div></body></tt>`,
        );

        const indexHtml = `<!doctype html><html><head><title>Grace</title></head><body>${"<p>Grace music shell content</p>".repeat(25)}</body></html>`;
        const swJs = `const CACHE_NAME = "grace-v1";\n${"// offline precache manifest entry\n".repeat(25)}`;
        const manifestJson = JSON.stringify({
          name: "Grace",
          short_name: "Grace",
          description: "Adaptive personal FLAC and Opus music player for Grace".repeat(8),
          start_url: "/",
          display: "standalone",
        });
        const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${'<circle cx="32" cy="32" r="24"/>'.repeat(20)}</svg>`;
        const appJs = `export const boot = () => "grace";\n${"// bundled application chunk payload\n".repeat(25)}`;
        yield* fs.writeFileString(path.join(webDistDir, "index.html"), indexHtml);
        yield* fs.writeFileString(path.join(webDistDir, "sw.js"), swJs);
        yield* fs.writeFileString(path.join(webDistDir, "manifest.webmanifest"), manifestJson);
        yield* fs.writeFileString(path.join(webDistDir, "icon.svg"), iconSvg);
        yield* fs.writeFileString(path.join(assetsDir, "app.js"), appJs);

        const rawCoverSize = Number((yield* fs.stat(coverPath)).size);
        const rawFlacSize = Number((yield* fs.stat(flacPath)).size);
        expect(rawCoverSize).toBeGreaterThan(20_000);
        expect(rawFlacSize).toBeGreaterThan(200_000);

        const customHttpLayer = Main.router.pipe(
          Layer.provideMerge(
            Sqlite.makeLayer(
              { open: (options) => SqliteClient.make(options) },
              { filename: ":memory:", backgroundMaintenance: false },
            ),
          ),
          Layer.provideMerge(Reactivity.layer),
          Layer.provideMerge(
            Layer.succeed(ServerConfig.ServerConfig, {
              host: "127.0.0.1",
              port: 0,
              unixSocket: Option.none(),
              dbPath: ":memory:",
              musicDir,
              webDistDir: Option.some(webDistDir),
              version: "0.1.0-test",
              trustProxyAuth: true,
              adminGroups: ["admins"],
              devUser: Option.some("danie"),
              scanOnStart: false,
              scanIntervalSec: 0,
              audioMuseUrl: Option.none(),
              audioMuseApiToken: Option.none(),
              subsonicServiceUser: Option.none(),
              subsonicServicePassword: Option.none(),
            }),
          ),
          Layer.provideMerge(Layer.merge(HttpServer.layerServices, BunServices.layer)),
        );

        yield* Effect.acquireUseRelease(
          Effect.sync(() => HttpRouter.toWebHandler(customHttpLayer)),
          (webHandler) =>
            Effect.gen(function* () {
              const scanRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
              );
              expect(scanRes.status).toBe(200);
              const scan = yield* decodeScanSummary(yield* Effect.promise(() => scanRes.json()));
              expect(scan.indexedTracks).toBe(3);

              const tracksRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/tracks")),
              );
              const tracksJson = (yield* Effect.promise(() => tracksRes.json())) as {
                readonly tracks: ReadonlyArray<{
                  readonly id: string;
                  readonly coverHash?: string;
                  readonly hasLyrics?: boolean;
                }>;
              };
              const track =
                tracksJson.tracks.find((t) => t.hasLyrics === true) ?? tracksJson.tracks[0];
              expect(track).toBeDefined();
              if (track === undefined) return;

              // Resized cover variant (?w=128, Accept: image/webp) <= 16 KiB + 304 zero-body.
              expect(track.coverHash).toBeDefined();
              if (track.coverHash !== undefined) {
                const thumbRes = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(`http://grace.local/api/covers/${track.coverHash}?w=128`, {
                      headers: { accept: "image/webp" },
                    }),
                  ),
                );
                expect(thumbRes.status).toBe(200);
                expect(thumbRes.headers.get("content-type")).toBe("image/webp");
                expect(thumbRes.headers.get("vary")).toContain("Accept");
                const thumbBytes = new Uint8Array(
                  yield* Effect.promise(() => thumbRes.arrayBuffer()),
                );
                expect(thumbBytes.byteLength).toBeLessThanOrEqual(
                  BUDGETS.coverThumb128WebpMaxBytes,
                );
                expect(thumbBytes.byteLength).toBeLessThan(rawCoverSize);

                const thumbEtag = thumbRes.headers.get("etag") ?? "";
                const thumb304 = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(`http://grace.local/api/covers/${track.coverHash}?w=128`, {
                      headers: { accept: "image/webp", "if-none-match": thumbEtag },
                    }),
                  ),
                );
                expect(thumb304.status).toBe(304);
                expect((yield* Effect.promise(() => thumb304.arrayBuffer())).byteLength).toBe(0);
              }

              // Gzip-negotiated /api/sync/delta + /api/tracks/:id/lyrics + lyrics 304 zero-body.
              const syncRawRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/sync/delta?cursor=0")),
              );
              const syncRawBytes = new Uint8Array(
                yield* Effect.promise(() => syncRawRes.arrayBuffer()),
              );

              const syncGzRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request("http://grace.local/api/sync/delta?cursor=0", {
                    headers: { "accept-encoding": "gzip" },
                  }),
                ),
              );
              expect(syncGzRes.status).toBe(200);
              expect(syncGzRes.headers.get("content-encoding")).toBe("gzip");
              expect(syncGzRes.headers.get("vary")).toContain("Accept-Encoding");
              const syncGzBytes = new Uint8Array(
                yield* Effect.promise(() => syncGzRes.arrayBuffer()),
              );
              expect(syncGzBytes.byteLength).toBeLessThan(syncRawBytes.byteLength);
              expect(NodeZlib.gunzipSync(syncGzBytes).byteLength).toBe(syncRawBytes.byteLength);

              const syncZstdRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request("http://grace.local/api/sync/delta?cursor=0", {
                    headers: { "accept-encoding": "zstd, gzip" },
                  }),
                ),
              );
              expect(syncZstdRes.status).toBe(200);
              expect(syncZstdRes.headers.get("content-encoding")).toBe("zstd");
              expect(syncZstdRes.headers.get("vary")).toContain("Accept-Encoding");
              const syncZstdBytes = new Uint8Array(
                yield* Effect.promise(() => syncZstdRes.arrayBuffer()),
              );
              expect(syncZstdBytes.byteLength).toBeLessThan(syncRawBytes.byteLength);
              expect(Bun.zstdDecompressSync(syncZstdBytes).byteLength).toBe(
                syncRawBytes.byteLength,
              );

              const lyricsRawRes = yield* Effect.promise(() =>
                webHandler.handler(new Request(`http://grace.local/api/tracks/${track.id}/lyrics`)),
              );
              const lyricsRawBytes = new Uint8Array(
                yield* Effect.promise(() => lyricsRawRes.arrayBuffer()),
              );
              expect(lyricsRawBytes.byteLength).toBeGreaterThanOrEqual(512);

              const lyricsGzRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/api/tracks/${track.id}/lyrics`, {
                    headers: { "accept-encoding": "gzip" },
                  }),
                ),
              );
              expect(lyricsGzRes.status).toBe(200);
              expect(lyricsGzRes.headers.get("content-encoding")).toBe("gzip");
              const lyricsGzBytes = new Uint8Array(
                yield* Effect.promise(() => lyricsGzRes.arrayBuffer()),
              );
              expect(lyricsGzBytes.byteLength).toBeLessThan(lyricsRawBytes.byteLength * 0.6);

              const lyricsEtag = lyricsGzRes.headers.get("etag") ?? "";
              const lyrics304 = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(`http://grace.local/api/tracks/${track.id}/lyrics`, {
                    headers: { "if-none-match": lyricsEtag },
                  }),
                ),
              );
              expect(lyrics304.status).toBe(304);
              expect((yield* Effect.promise(() => lyrics304.arrayBuffer())).byteLength).toBe(0);

              // Adaptive Opus transcode (?format=opus&bitrate=160) vs source FLAC.
              const opusRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://grace.local/api/tracks/${track.id}/stream?format=opus&bitrate=160`,
                  ),
                ),
              );
              expect(opusRes.status).toBe(200);
              expect(opusRes.headers.get("content-type")).toBe("audio/ogg");
              const opusBytes = new Uint8Array(yield* Effect.promise(() => opusRes.arrayBuffer()));
              expect(String.fromCharCode(...opusBytes.subarray(0, 4))).toBe("OggS");
              expect(opusBytes.byteLength).toBeLessThan(rawFlacSize * 0.5);

              const opusRangeRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://grace.local/api/tracks/${track.id}/stream?format=opus&bitrate=160`,
                    { headers: { range: "bytes=0-127" } },
                  ),
                ),
              );
              expect(opusRangeRes.status).toBe(206);
              expect(opusRangeRes.headers.get("content-type")).toBe("audio/ogg");
              expect(opusRangeRes.headers.get("content-range")).toBe(
                `bytes 0-127/${opusBytes.byteLength}`,
              );
              expect((yield* Effect.promise(() => opusRangeRes.arrayBuffer())).byteLength).toBe(
                128,
              );

              // Static cache headers: index.html/sw.js no-cache, /manifest.webmanifest & /icon.svg max-age=3600 must-revalidate, /assets/* immutable.
              for (const entry of [
                { path: "/index.html", cacheControl: "no-cache" },
                { path: "/sw.js", cacheControl: "no-cache" },
                {
                  path: "/manifest.webmanifest",
                  cacheControl: "public, max-age=3600, must-revalidate",
                },
                { path: "/icon.svg", cacheControl: "public, max-age=3600, must-revalidate" },
                { path: "/assets/app.js", cacheControl: "public, max-age=31536000, immutable" },
              ]) {
                const staticRes = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(`http://grace.local${entry.path}`, {
                      headers: { "accept-encoding": "gzip" },
                    }),
                  ),
                );
                expect(staticRes.status).toBe(200);
                expect(staticRes.headers.get("content-encoding")).toBe("gzip");
                const staticEtag = staticRes.headers.get("etag") ?? "";
                expect(staticEtag.length).toBeGreaterThan(0);
                expect(staticRes.headers.get("cache-control")).toBe(entry.cacheControl);

                const static304 = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(`http://grace.local${entry.path}`, {
                      headers: { "if-none-match": staticEtag },
                    }),
                  ),
                );
                expect(static304.status).toBe(304);
                expect((yield* Effect.promise(() => static304.arrayBuffer())).byteLength).toBe(0);
              }
            }),
          (webHandler) => Effect.promise(() => webHandler.dispose()),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "compresses Subsonic XML and JSON responses and prevents cover fallback ETag poisoning",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-subsonic-budget-" });
        const musicDir = path.join(tmpRoot, "music");
        yield* fs.makeDirectory(musicDir, { recursive: true });

        const flacPath = path.join(musicDir, "01-tone.flac");
        yield* Effect.promise(() =>
          runFfmpeg([
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=1",
            "-c:a",
            "flac",
            flacPath,
          ]),
        );
        const badCoverBytes = Buffer.from("not-a-valid-png-or-webp-cover-payload", "utf8");
        yield* fs.writeFile(path.join(musicDir, "cover.png"), badCoverBytes);

        yield* Effect.promise(() =>
          Promise.all(
            Array.from({ length: 15 }, (_, idx) => {
              const n = idx + 1;
              const trackDir = path.join(musicDir, `Signal Artist ${n}`, `Signal Album ${n}`);
              return fs
                .makeDirectory(trackDir, { recursive: true })
                .pipe(Effect.runPromise)
                .then(() =>
                  runFfmpeg([
                    "-v",
                    "error",
                    "-y",
                    "-i",
                    flacPath,
                    "-c:a",
                    "copy",
                    "-metadata",
                    `artist=Grace Signal Orchestra ${n}`,
                    "-metadata",
                    `album=Studio Signal Archive ${n}`,
                    path.join(trackDir, `01-signal-${n}.flac`),
                  ]),
                );
            }),
          ),
        );

        const sqliteLayer = Sqlite.makeLayer(
          { open: (options) => SqliteClient.make(options) },
          { filename: ":memory:", backgroundMaintenance: false },
        );
        const configLayer = Layer.succeed(ServerConfig.ServerConfig, {
          host: "127.0.0.1",
          port: 0,
          unixSocket: Option.none(),
          dbPath: ":memory:",
          musicDir,
          webDistDir: Option.none(),
          version: "0.1.0-test",
          trustProxyAuth: true,
          adminGroups: ["admins"],
          devUser: Option.some("danie"),
          scanOnStart: false,
          scanIntervalSec: 0,
          audioMuseUrl: Option.none(),
          audioMuseApiToken: Option.none(),
          subsonicServiceUser: Option.none(),
          subsonicServicePassword: Option.none(),
        });

        const routerLayer = Main.router.pipe(
          Layer.provideMerge(sqliteLayer),
          Layer.provideMerge(Reactivity.layer),
          Layer.provideMerge(configLayer),
          Layer.provideMerge(Layer.merge(HttpServer.layerServices, BunServices.layer)),
        );

        yield* Effect.acquireUseRelease(
          Effect.sync(() => HttpRouter.toWebHandler(routerLayer)),
          (webHandler) =>
            Effect.gen(function* () {
              const scanRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
              );
              expect(scanRes.status).toBe(200);

              const tracksRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/tracks")),
              );
              const tracksPayload = (yield* Effect.promise(() => tracksRes.json())) as {
                readonly tracks: ReadonlyArray<{
                  readonly id: string;
                  readonly coverHash?: string;
                }>;
              };
              const coverHash = tracksPayload.tracks.find(
                (t) => t.coverHash !== undefined,
              )?.coverHash;
              expect(coverHash).toBeDefined();
              if (coverHash !== undefined) {
                // Corrupted cover forces ffmpeg failure: fallback must return plain hash ETag & short private cache.
                const fallbackRes = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(`http://grace.local/api/covers/${coverHash}?w=128`, {
                      headers: { accept: "image/webp" },
                    }),
                  ),
                );
                expect(fallbackRes.status).toBe(200);
                expect(fallbackRes.headers.get("etag")).toBe(`"${coverHash}"`);
                expect(fallbackRes.headers.get("cache-control")).toBe("private, max-age=60");
                expect(fallbackRes.headers.get("vary")).toBe("Accept");
                expect(fallbackRes.headers.get("content-type")).toBe("image/png");
                const fbBytes = new Uint8Array(
                  yield* Effect.promise(() => fallbackRes.arrayBuffer()),
                );
                expect(Buffer.from(fbBytes).toString("utf8")).toBe(badCoverBytes.toString("utf8"));

                const subFallbackRes = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(`http://grace.local/rest/getCoverArt?id=${coverHash}&size=128`, {
                      headers: { accept: "image/webp" },
                    }),
                  ),
                );
                expect(subFallbackRes.status).toBe(200);
                expect(subFallbackRes.headers.get("etag")).toBe(`"${coverHash}"`);
                expect(subFallbackRes.headers.get("cache-control")).toBe("private, max-age=60");
                expect(subFallbackRes.headers.get("vary")).toBe("Accept");
              }

              // Subsonic XML and JSON endpoints compress cleanly when payload >= 512 bytes.
              for (const subPath of [
                "/rest/getAlbumList2?f=json&type=alphabeticalByName&size=20",
                "/rest/getAlbumList2?f=xml&type=alphabeticalByName&size=20",
                "/rest/getArtists?f=json",
                "/rest/getArtists?f=xml",
              ]) {
                const rawRes = yield* Effect.promise(() =>
                  webHandler.handler(new Request(`http://grace.local${subPath}`)),
                );
                expect(rawRes.status).toBe(200);
                const rawBytes = new Uint8Array(yield* Effect.promise(() => rawRes.arrayBuffer()));
                expect(rawBytes.byteLength).toBeGreaterThanOrEqual(512);

                const gzRes = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(`http://grace.local${subPath}`, {
                      headers: { "accept-encoding": "gzip" },
                    }),
                  ),
                );
                expect(gzRes.status).toBe(200);
                expect(gzRes.headers.get("content-encoding")).toBe("gzip");
                expect(gzRes.headers.get("vary")).toContain("Accept-Encoding");
                const subEtag = gzRes.headers.get("etag") ?? "";
                expect(subEtag.length).toBeGreaterThan(0);
                const gzBytes = new Uint8Array(yield* Effect.promise(() => gzRes.arrayBuffer()));
                expect(gzBytes.byteLength).toBeLessThan(rawBytes.byteLength);
                expect(NodeZlib.gunzipSync(gzBytes).byteLength).toBe(rawBytes.byteLength);

                // Repeat gzip request hits the ETag-keyed gzip LRU cache; If-None-Match returns 304.
                const hitsBefore = HttpConditional.getGzipCacheStats().hits;
                const gzHitRes = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(`http://grace.local${subPath}`, {
                      headers: { "accept-encoding": "gzip" },
                    }),
                  ),
                );
                expect(gzHitRes.status).toBe(200);
                expect(gzHitRes.headers.get("content-encoding")).toBe("gzip");
                expect(HttpConditional.getGzipCacheStats().hits).toBeGreaterThan(hitsBefore);

                const sub304Res = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(`http://grace.local${subPath}`, {
                      headers: { "if-none-match": subEtag },
                    }),
                  ),
                );
                expect(sub304Res.status).toBe(304);
                expect((yield* Effect.promise(() => sub304Res.arrayBuffer())).byteLength).toBe(0);
              }

              // /api/sync, /api/sync/events, and /api/tracks return ETag and 304 on matching If-None-Match.
              for (const apiPath of [
                "/api/sync?cursor=0",
                "/api/sync/events?cursor=0",
                "/api/tracks",
              ]) {
                const firstRes = yield* Effect.promise(() =>
                  webHandler.handler(new Request(`http://grace.local${apiPath}`)),
                );
                expect(firstRes.status).toBe(200);
                expect(firstRes.headers.get("cache-control")).toBe("private, no-cache");
                const etag = firstRes.headers.get("etag") ?? "";
                expect(etag.length).toBeGreaterThan(0);

                const notModRes = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(`http://grace.local${apiPath}`, {
                      headers: { "if-none-match": etag },
                    }),
                  ),
                );
                expect(notModRes.status).toBe(304);
                expect((yield* Effect.promise(() => notModRes.arrayBuffer())).byteLength).toBe(0);
              }

              // Opus transcode fallback sets Cache-Control: private, max-age=60 and omits Vary: Accept.
              const badMp3Path = path.join(musicDir, "99-corrupt-audio.mp3");
              yield* fs.writeFileString(badMp3Path, "not-a-valid-mp3-audio-payload");
              const rescanRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
              );
              expect(rescanRes.status).toBe(200);

              const badSearchRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/tracks?q=corrupt")),
              );
              const badSearch = (yield* Effect.promise(() => badSearchRes.json())) as {
                readonly tracks: ReadonlyArray<{ readonly id: string }>;
              };
              const badTrack = badSearch.tracks[0];
              expect(badTrack).toBeDefined();
              if (badTrack !== undefined) {
                const fallbackOpusRes = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(
                      `http://grace.local/api/tracks/${badTrack.id}/stream?format=opus&bitrate=160`,
                    ),
                  ),
                );
                expect(fallbackOpusRes.status).toBe(200);
                expect(fallbackOpusRes.headers.get("x-grace-transcode")).toBe("fallback");
                expect(fallbackOpusRes.headers.get("cache-control")).toBe("private, max-age=60");
                expect(fallbackOpusRes.headers.get("vary")).toBeNull();
                expect(yield* Effect.promise(() => fallbackOpusRes.text())).toBe(
                  "not-a-valid-mp3-audio-payload",
                );
              }
            }),
          (webHandler) => Effect.promise(() => webHandler.dispose()),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "compacts superseded sync_events rows and supports 1000-track cold-start sync pages",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "compact-user",
          displayName: "Compact User",
          role: "admin",
        });

        // Upsert the same 10 tracks 3 times each -> sync_events must hold only 10 TrackUpserted rows.
        for (let pass = 0; pass < 3; pass += 1) {
          yield* seedTracks(10);
        }
        const trackEventRows = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt
          FROM sync_events
          WHERE event_tag IN ('TrackUpserted', 'TrackRemoved')
        `;
        expect(trackEventRows[0]?.cnt).toBe(10);

        // Toggle favorites 5 times -> sync_events keeps only 1 FavoritesChanged row per user.
        const trackId = TrackId.make("trk_0001");
        for (let i = 0; i < 5; i += 1) {
          yield* store.setFavorite(user.id, trackId, i % 2 === 0);
        }
        const favEventRows = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt
          FROM sync_events
          WHERE user_id = ${user.id} AND event_tag = 'FavoritesChanged'
        `;
        expect(favEventRows[0]?.cnt).toBe(1);

        // Cold-start syncDelta honors limit=1000 cleanly in a single page.
        const delta = yield* store.syncDelta(0, 1000, user.id);
        expect(delta.hasMore).toBe(false);
        expect(delta.upsertedTracks).toHaveLength(10);
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );
});

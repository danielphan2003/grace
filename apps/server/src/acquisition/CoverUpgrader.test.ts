// @effect-diagnostics nodeBuiltinImport:off -- spawns loopback mock HTTP servers to verify CoverUpgrader end-to-end.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Track, TrackId } from "@grace/contracts";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as CoverVariants from "../library/CoverVariants.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as Main from "../Main.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import {
  bunSqliteDriver,
  closeLoopbackServer,
  FIXTURES_TRACKS_DIR,
  makeTestConfigLayer,
  makeTestServicesLayer,
  serverUrl,
  startLoopbackServer,
} from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as CoverUpgrader from "./CoverUpgrader.ts";

const makePngHeader = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(32);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
};

const makeJpegHeader = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(24);
  bytes.set([0xff, 0xd8, 0xff, 0xc0], 0);
  const view = new DataView(bytes.buffer);
  view.setUint16(4, 11, false);
  bytes[6] = 8;
  view.setUint16(7, height, false);
  view.setUint16(9, width, false);
  return bytes;
};

const makeWebpVp8xHeader = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(32);
  bytes.set(Buffer.from("RIFF"), 0);
  bytes.set(Buffer.from("WEBP"), 8);
  bytes.set(Buffer.from("VP8X"), 12);
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >> 8) & 0xff;
  bytes[26] = (w >> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >> 8) & 0xff;
  bytes[29] = (h >> 16) & 0xff;
  return bytes;
};

const makeAvifIspeHeader = (width: number, height: number): Uint8Array => {
  const bytes = new Uint8Array(40);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 16, false);
  bytes.set(Buffer.from("ftypavif"), 4);
  view.setUint32(16, 20, false);
  bytes.set(Buffer.from("ispe"), 20);
  view.setUint32(28, width, false);
  view.setUint32(32, height, false);
  return bytes;
};

const makeJpegWithLargeExif = (
  width: number,
  height: number,
  exifPayloadBytes: number,
): Uint8Array => {
  // SOI (2) + APP1 marker/len (4) + EXIF payload (exifPayloadBytes) + SOF0 (11) + EOI (2)
  const total = 2 + 4 + exifPayloadBytes + 11 + 2;
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0xff;
  bytes[1] = 0xd8; // SOI
  bytes[2] = 0xff;
  bytes[3] = 0xe1; // APP1 (EXIF)
  view.setUint16(4, exifPayloadBytes + 2, false);
  bytes.set(Buffer.from("Exif\0\0"), 6);
  const sofPos = 2 + 4 + exifPayloadBytes;
  bytes[sofPos] = 0xff;
  bytes[sofPos + 1] = 0xc0; // SOF0
  view.setUint16(sofPos + 2, 11, false);
  bytes[sofPos + 4] = 8;
  view.setUint16(sofPos + 5, height, false);
  view.setUint16(sofPos + 7, width, false);
  bytes[total - 2] = 0xff;
  bytes[total - 1] = 0xd9; // EOI
  return bytes;
};

const makeFileTestServicesLayer = (dbPath: string, musicDir: string) =>
  Main.services.pipe(
    Layer.provideMerge(
      Sqlite.makeLayer(bunSqliteDriver, {
        filename: dbPath,
        backgroundMaintenance: false,
      }),
    ),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(makeTestConfigLayer({ dbPath, musicDir })),
    Layer.provideMerge(BunServices.layer),
  );

const makeTrack = (overrides: Partial<Track> & { readonly id: TrackId }): Track =>
  Track.make({
    title: "Feel My Rhythm",
    artist: "Red Velvet",
    album: "The ReVe Festival 2022",
    durationMs: 210_000,
    codec: "mp3",
    sizeBytes: 5_000_000,
    hasLyrics: false,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  });

describe("@grace/server/acquisition/CoverUpgrader", () => {
  it("reads cover dimensions from PNG, JPEG, WebP, and AVIF headers", () => {
    expect(CoverVariants.readCoverDimensions(makePngHeader(300, 300))).toEqual({
      width: 300,
      height: 300,
    });
    expect(CoverVariants.readCoverDimensions(makeJpegHeader(1024, 1024))).toEqual({
      width: 1024,
      height: 1024,
    });
    expect(CoverVariants.readCoverDimensions(makeWebpVp8xHeader(1200, 900))).toEqual({
      width: 1200,
      height: 900,
    });
    expect(CoverVariants.readCoverDimensions(makeAvifIspeHeader(640, 640))).toEqual({
      width: 640,
      height: 640,
    });
    expect(CoverVariants.readCoverDimensions(new Uint8Array([1, 2, 3, 4]))).toBeUndefined();
  });

  it.effect(
    "backfills dimensions, upgrades low-res covers without touching tags, and respects backoff",
    () =>
      Effect.gen(function* () {
        const highResPng = makePngHeader(1200, 1200);
        const lowResPng = makePngHeader(300, 300);
        const existingHiResPng = makePngHeader(1024, 1024);

        const retagCalls: Array<Record<string, unknown>> = [];
        let candidateRequests = 0;

        const acquisitionServer: NodeHttp.Server = yield* Effect.promise(() =>
          startLoopbackServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (req.method === "POST" && url.pathname === "/metadata/candidates") {
              let raw = "";
              req.on("data", (chunk) => {
                raw += String(chunk);
              });
              req.on("end", () => {
                candidateRequests += 1;
                const body = JSON.parse(raw) as { title?: string };
                if (body.title === "Unmatched Track") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(JSON.stringify({ query: "Unmatched Track", candidates: [] }));
                  return;
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    query: body.title ?? "",
                    candidates: [
                      {
                        id: "itunes:1",
                        source: "itunes",
                        title: "Different Title Should Not Apply",
                        artist: "Different Artist Should Not Apply",
                        album: "Different Album Should Not Apply",
                        releaseType: "single",
                        isCompilation: false,
                        artworkUrl: `${serverUrl(acquisitionServer)}/art.png`,
                        score: 95,
                      },
                    ],
                  }),
                );
              });
              return;
            }
            if (req.method === "GET" && url.pathname === "/cover") {
              res.writeHead(200, { "content-type": "image/png" });
              res.end(Buffer.from(highResPng));
              return;
            }
            res.writeHead(404);
            res.end();
          }),
        );

        const importerServer: NodeHttp.Server = yield* Effect.promise(() =>
          startLoopbackServer((req, res) => {
            if (req.method === "POST" && req.url === "/retag") {
              let raw = "";
              req.on("data", (chunk) => {
                raw += String(chunk);
              });
              req.on("end", () => {
                retagCalls.push(JSON.parse(raw) as Record<string, unknown>);
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ status: "retagged" }));
              });
              return;
            }
            res.writeHead(404);
            res.end();
          }),
        );

        const tempMusicDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-cover-upgrader-")),
        );
        const localRelPath = "Red Velvet/Singles/Feel My Rhythm.flac";
        const localAbsPath = NodePath.join(tempMusicDir, localRelPath);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.dirname(localAbsPath), { recursive: true });
          await NodeFSP.copyFile(
            NodePath.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac"),
            localAbsPath,
          );
        });

        const servicesLayer = makeTestServicesLayer({
          musicDir: tempMusicDir,
          acquisitionUrl: Option.some(serverUrl(acquisitionServer)),
          importUrl: Option.some(serverUrl(importerServer)),
        });

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const scanner = yield* LibraryScanner.LibraryScanner;
          const sql = yield* SqlClient.SqlClient;
          const upgrader = yield* CoverUpgrader.CoverUpgrader;

          yield* store.upsertCover({
            hash: "lowres-hash",
            mimeType: "image/png",
            data: lowResPng,
            sizeBytes: lowResPng.byteLength,
          });
          yield* store.upsertCover({
            hash: "hires-hash",
            mimeType: "image/png",
            data: existingHiResPng,
            sizeBytes: existingHiResPng.byteLength,
          });

          // Clear dimensions on lowres-hash to verify lazy backfill works for pre-migration rows.
          yield* sql`UPDATE covers SET width = NULL, height = NULL WHERE hash = 'lowres-hash'`;

          const scanned = yield* scanner.scanPaths([localRelPath]);
          const localId = scanned.trackIdsByPath.get(localRelPath)!;
          expect(localId).toBeDefined();
          const localBefore = (yield* store.getTrack(localId)).pipe(Option.getOrThrow);
          yield* store.updateTrackCover(localId, "lowres-hash", 1_700_000_000_000);
          yield* store.setTrackMetadataVerification(localId, {
            verifiedAtMs: 1_700_000_000_123,
            source: "manual:itunes",
          });

          const ytId = TrackId.make("od_yt_lowres");
          const unmatchedId = TrackId.make("od_yt_unmatched");
          const hiResId = TrackId.make("trk_local_hires");

          yield* store.upsertTrack({
            track: makeTrack({
              id: ytId,
              title: "Lilith",
              artist: "Halsey",
              album: "Lilith",
              coverHash: "lowres-hash",
            }),
            filePath: "youtube://abcdefghijk",
            mtimeMs: 1_700_000_000_000,
          });

          yield* store.upsertTrack({
            track: makeTrack({
              id: unmatchedId,
              title: "Unmatched Track",
              artist: "Nobody",
              album: "Nowhere",
              coverHash: "lowres-hash",
            }),
            filePath: "youtube://zzzzzzzzzzz",
            mtimeMs: 1_700_000_000_000,
          });

          yield* store.upsertTrack({
            track: makeTrack({
              id: hiResId,
              title: "Already Sharp",
              coverHash: "hires-hash",
            }),
            filePath: "Red Velvet/Singles/Already Sharp.mp3",
            mtimeMs: 1_700_000_000_000,
          });

          const initialStatus = yield* upgrader.status();
          expect(initialStatus.lowResCount).toBe(3);
          expect(initialStatus.upgradedCount).toBe(0);
          expect(initialStatus.running).toBe(false);

          const backfilledMeta = yield* store.getCoverMeta("lowres-hash");
          expect(Option.isSome(backfilledMeta)).toBe(true);
          if (Option.isSome(backfilledMeta)) {
            expect(backfilledMeta.value.width).toBe(300);
            expect(backfilledMeta.value.height).toBe(300);
          }

          const firstSweep = yield* upgrader.sweepLowResCovers(10);
          expect(firstSweep.checked).toBe(3);
          expect(firstSweep.upgraded).toBe(2);

          // Local FLAC must have been retagged with ONLY cover (no title/artist/album).
          expect(retagCalls.length).toBe(1);
          expect(retagCalls[0]?.relativePath).toBe(localRelPath);
          expect(retagCalls[0]?.cover).toBeDefined();
          expect(retagCalls[0]?.title).toBeUndefined();
          expect(retagCalls[0]?.artist).toBeUndefined();
          expect(retagCalls[0]?.album).toBeUndefined();

          const localAfter = yield* store.getTrack(localId);
          expect(Option.isSome(localAfter)).toBe(true);
          if (Option.isSome(localAfter)) {
            expect(localAfter.value.title).toBe(localBefore.title);
            expect(localAfter.value.artist).toBe(localBefore.artist);
          }
          const verificationAfter = yield* store.getTrackMetadataVerification(localId);
          expect(Option.isSome(verificationAfter)).toBe(true);
          if (Option.isSome(verificationAfter)) {
            expect(verificationAfter.value.metadataSource).toBe("manual:itunes");
          }

          // YouTube track got a new cover hash while preserving its original tags.
          const ytAfter = yield* store.getTrack(ytId);
          expect(Option.isSome(ytAfter)).toBe(true);
          if (Option.isSome(ytAfter)) {
            expect(ytAfter.value.title).toBe("Lilith");
            expect(ytAfter.value.coverHash).toBeDefined();
            expect(ytAfter.value.coverHash).not.toBe("lowres-hash");
          }

          // Unmatched track is skipped on immediate background sweep (backoff), retried when ignoreBackoff=true.
          const beforeSecond = candidateRequests;
          const skippedSweep = yield* upgrader.sweepLowResCovers(10, false);
          expect(skippedSweep.checked).toBe(0);
          expect(candidateRequests).toBe(beforeSecond);

          const forcedSweep = yield* upgrader.sweepLowResCovers(10, true);
          expect(forcedSweep.checked).toBe(1);
          expect(candidateRequests).toBe(beforeSecond + 1);

          const finalStatus = yield* upgrader.status();
          expect(finalStatus.upgradedCount).toBe(2);
        }).pipe(
          Effect.provide(servicesLayer),
          Effect.ensuring(
            Effect.promise(async () => {
              await closeLoopbackServer(acquisitionServer);
              await closeLoopbackServer(importerServer);
              await NodeFSP.rm(tempMusicDir, { recursive: true, force: true });
            }),
          ),
        );
      }),
  );

  it.effect(
    "filters cover backoff in SQL so blocked smallest covers do not starve eligible wider covers",
    () =>
      Effect.gen(function* () {
        let candidateRequests = 0;
        const acquisitionServer: NodeHttp.Server = yield* Effect.promise(() =>
          startLoopbackServer((req, res) => {
            if (req.method === "POST" && req.url === "/metadata/candidates") {
              candidateRequests += 1;
            }
            res.writeHead(404);
            res.end();
          }),
        );
        const tempMusicDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-cover-backoff-")),
        );
        const servicesLayer = makeTestServicesLayer({
          musicDir: tempMusicDir,
          acquisitionUrl: Option.some(serverUrl(acquisitionServer)),
        });

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const upgrader = yield* CoverUpgrader.CoverUpgrader;
          const now = yield* Clock.currentTimeMillis;
          yield* sql`
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 40)
            INSERT INTO covers (hash, mime_type, data, size_bytes, width, height)
            SELECT printf('blocked_%02d', n), 'image/jpeg', X'00', 1, 100, 100 FROM seq
          `;
          yield* sql`
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 40)
            INSERT INTO tracks (
              id, title, artist, artists_json, album, duration_ms, size_bytes, codec,
              file_path, updated_at_ms, cover_hash
            )
            SELECT
              printf('trk_blocked_%02d', n), printf('Blocked %02d', n), 'Blocked Artist',
              '["Blocked Artist"]', 'Album', 180000, 1000, 'flac',
              printf('blocked_%02d.flac', n), 1, printf('blocked_%02d', n)
            FROM seq
          `;
          yield* sql`
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 40)
            INSERT INTO cover_upgrade_state (track_id, status, attempt_count, last_attempted_at)
            SELECT printf('trk_blocked_%02d', n), 'no_match', 4, ${now} FROM seq
          `;
          yield* sql`
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 10)
            INSERT INTO covers (hash, mime_type, data, size_bytes, width, height)
            SELECT printf('eligible_%02d', n), 'image/jpeg', X'00', 1, 500, 500 FROM seq
          `;
          yield* sql`
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 10)
            INSERT INTO tracks (
              id, title, artist, artists_json, album, duration_ms, size_bytes, codec,
              file_path, updated_at_ms, cover_hash
            )
            SELECT
              printf('trk_eligible_%02d', n), printf('Eligible %02d', n), 'Eligible Artist',
              '["Eligible Artist"]', 'Album', 180000, 1000, 'flac',
              printf('eligible_%02d.flac', n), 1, printf('eligible_%02d', n)
            FROM seq
          `;

          const normal = yield* upgrader.sweepLowResCovers(10, false);
          expect(normal.checked).toBe(10);
          expect(candidateRequests).toBe(10);
          const eligibleStates = yield* sql<{
            readonly status: string;
            readonly attempt_count: number;
          }>`
            SELECT status, attempt_count
            FROM cover_upgrade_state
            WHERE track_id LIKE 'trk_eligible_%'
            ORDER BY track_id
          `;
          expect(eligibleStates).toHaveLength(10);
          expect(
            eligibleStates.every((row) => row.status === "failed" && row.attempt_count === 1),
          ).toBe(true);

          const skipped = yield* upgrader.sweepLowResCovers(10, false);
          expect(skipped.checked).toBe(0);
          expect(candidateRequests).toBe(10);

          const forced = yield* upgrader.sweepLowResCovers(10, true);
          expect(forced.checked).toBe(10);
          expect(candidateRequests).toBe(20);
          const retriedBlocked = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count
            FROM cover_upgrade_state
            WHERE track_id LIKE 'trk_blocked_%' AND attempt_count = 5
          `;
          expect(retriedBlocked[0]?.count).toBe(10);

          yield* TestClock.adjust("2 hours");
          const afterBackoff = yield* upgrader.sweepLowResCovers(10, false);
          expect(afterBackoff.checked).toBe(10);
          expect(candidateRequests).toBe(30);
        }).pipe(
          Effect.provide(servicesLayer),
          Effect.ensuring(
            Effect.promise(async () => {
              await closeLoopbackServer(acquisitionServer);
              await NodeFSP.rm(tempMusicDir, { recursive: true, force: true });
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "preserves disk and memory cover variants and coverBytesCache on dimension updates",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-cover-dims-")),
        );
        const dbPath = NodePath.join(tempDir, "grace.sqlite");
        const variantDir = NodePath.join(CoverVariants.resolveCacheRoot(dbPath), "cover-variants");
        const layer = makeFileTestServicesLayer(dbPath, tempDir);

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const pngA = makePngHeader(400, 400);
          const pngB = makePngHeader(1000, 1000);

          yield* store.upsertCover({
            hash: "hash-a",
            mimeType: "image/png",
            data: pngA,
            sizeBytes: pngA.byteLength,
          });
          yield* store.upsertCover({
            hash: "hash-b",
            mimeType: "image/png",
            data: pngB,
            sizeBytes: pngB.byteLength,
          });

          // Populate coverMetaCache, coverBytesCache, disk variant, and memory variant cache.
          expect(Option.isSome(yield* store.getCoverMeta("hash-a"))).toBe(true);
          expect(Option.isSome(yield* store.getCoverMeta("hash-b"))).toBe(true);
          expect(Option.isSome(yield* store.getCover("hash-a"))).toBe(true);
          expect(Option.isSome(yield* store.getCover("hash-b"))).toBe(true);

          const beforeCacheStats = yield* store.getCoverCacheStats();
          expect(beforeCacheStats.bytesEntries).toBe(2);

          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(variantDir, { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(variantDir, "hash-a-256.webp"),
              Buffer.from(
                "RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x00\x00\x00\x9d\x01\x2a\x01\x00\x01\x00",
              ),
            );
            await NodeFSP.writeFile(
              NodePath.join(variantDir, "hash-b-256.webp"),
              Buffer.from(
                "RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x00\x00\x00\x9d\x01\x2a\x01\x00\x01\x00",
              ),
            );
          });

          // Prime memory variant cache via CoverVariants.getOrCreateVariant (reads disk file).
          const memBefore = CoverVariants.getCoverVariantMemoryCacheStats();
          const variantA = yield* CoverVariants.getOrCreateVariant({
            dbPath,
            hash: "hash-a",
            width: 256,
            format: "webp",
            loadOriginal: store.getCover("hash-a"),
          });
          expect(Option.isSome(variantA)).toBe(true);
          const memAfterPrime = CoverVariants.getCoverVariantMemoryCacheStats();
          expect(memAfterPrime.entries).toBe(memBefore.entries + 1);

          // Single update must preserve disk variant, memory variant, and coverBytesCache,
          // while refreshing coverMetaCache dimensions.
          yield* store.setCoverDimensions("hash-a", 411, 422);
          const metaA = yield* store.getCoverMeta("hash-a");
          expect(Option.isSome(metaA)).toBe(true);
          if (Option.isSome(metaA)) {
            expect(metaA.value.width).toBe(411);
            expect(metaA.value.height).toBe(422);
          }

          // Batch update must behave identically.
          yield* store.setCoverDimensionsBatch([
            { hash: "hash-a", width: 433, height: 444 },
            { hash: "hash-b", width: 1011, height: 1022 },
          ]);
          const metaA2 = yield* store.getCoverMeta("hash-a");
          const metaB2 = yield* store.getCoverMeta("hash-b");
          expect(Option.getOrThrow(metaA2)).toMatchObject({ width: 433, height: 444 });
          expect(Option.getOrThrow(metaB2)).toMatchObject({ width: 1011, height: 1022 });

          const afterCacheStats = yield* store.getCoverCacheStats();
          expect(afterCacheStats.bytesEntries).toBe(2);
          expect(afterCacheStats.bytesTotal).toBe(beforeCacheStats.bytesTotal);

          const memAfterUpdate = CoverVariants.getCoverVariantMemoryCacheStats();
          expect(memAfterUpdate.entries).toBe(memAfterPrime.entries);

          const diskExistsA = yield* Effect.promise(() =>
            NodeFSP.access(NodePath.join(variantDir, "hash-a-256.webp")).then(
              () => true,
              () => false,
            ),
          );
          const diskExistsB = yield* Effect.promise(() =>
            NodeFSP.access(NodePath.join(variantDir, "hash-b-256.webp")).then(
              () => true,
              () => false,
            ),
          );
          expect(diskExistsA).toBe(true);
          expect(diskExistsB).toBe(true);
        }).pipe(
          Effect.provide(layer),
          Effect.ensuring(
            Effect.promise(async () => {
              CoverVariants.clearCoverVariantMemoryCache();
              await NodeFSP.rm(tempDir, { recursive: true, force: true });
            }),
          ),
        );
      }),
  );

  it.effect(
    "backfills inline and externalized PNG, JPEG, >16 KiB EXIF JPEG, WebP, AVIF, and corrupt covers without thrashing coverBytesCache",
    () =>
      Effect.gen(function* () {
        const tempDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-cover-backfill-")),
        );
        const dbPath = NodePath.join(tempDir, "grace.sqlite");
        const layer = makeFileTestServicesLayer(dbPath, tempDir);

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const sql = yield* SqlClient.SqlClient;
          const upgrader = yield* CoverUpgrader.CoverUpgrader;

          const fixtures: ReadonlyArray<{
            readonly hash: string;
            readonly mimeType: string;
            readonly data: Uint8Array;
            readonly inline: boolean;
            readonly expectedWidth: number | undefined;
            readonly expectedHeight: number | undefined;
          }> = [
            {
              hash: "ext-png",
              mimeType: "image/png",
              data: makePngHeader(640, 480),
              inline: false,
              expectedWidth: 640,
              expectedHeight: 480,
            },
            {
              hash: "ext-jpeg",
              mimeType: "image/jpeg",
              data: makeJpegHeader(800, 600),
              inline: false,
              expectedWidth: 800,
              expectedHeight: 600,
            },
            {
              hash: "ext-exif-jpeg",
              mimeType: "image/jpeg",
              data: makeJpegWithLargeExif(1234, 987, 20_000),
              inline: false,
              expectedWidth: 1234,
              expectedHeight: 987,
            },
            {
              hash: "ext-webp",
              mimeType: "image/webp",
              data: makeWebpVp8xHeader(900, 900),
              inline: false,
              expectedWidth: 900,
              expectedHeight: 900,
            },
            {
              hash: "ext-avif",
              mimeType: "image/avif",
              data: makeAvifIspeHeader(1024, 768),
              inline: false,
              expectedWidth: 1024,
              expectedHeight: 768,
            },
            {
              hash: "ext-corrupt-short",
              mimeType: "image/jpeg",
              data: new Uint8Array([0x01, 0x02, 0x03, 0x04]),
              inline: false,
              expectedWidth: undefined,
              expectedHeight: undefined,
            },
            {
              hash: "ext-corrupt-large",
              mimeType: "image/jpeg",
              data: new Uint8Array(24_000).fill(0xaa),
              inline: false,
              expectedWidth: undefined,
              expectedHeight: undefined,
            },
            {
              hash: "inline-png",
              mimeType: "image/png",
              data: makePngHeader(512, 512),
              inline: true,
              expectedWidth: 512,
              expectedHeight: 512,
            },
            {
              hash: "inline-exif-jpeg",
              mimeType: "image/jpeg",
              data: makeJpegWithLargeExif(1500, 1500, 19_000),
              inline: true,
              expectedWidth: 1500,
              expectedHeight: 1500,
            },
            {
              hash: "inline-corrupt",
              mimeType: "image/png",
              data: new Uint8Array([9, 8, 7, 6]),
              inline: true,
              expectedWidth: undefined,
              expectedHeight: undefined,
            },
          ];

          for (const fixture of fixtures) {
            if (fixture.inline) {
              yield* sql`
                INSERT INTO covers (hash, mime_type, data, size_bytes, width, height)
                VALUES (${fixture.hash}, ${fixture.mimeType}, ${fixture.data}, ${fixture.data.byteLength}, NULL, NULL)
              `;
            } else {
              yield* store.upsertCover({
                hash: fixture.hash,
                mimeType: fixture.mimeType,
                data: fixture.data,
                sizeBytes: fixture.data.byteLength,
              });
              yield* sql`UPDATE covers SET width = NULL, height = NULL WHERE hash = ${fixture.hash}`;
            }
          }

          // Verify readCoverHeader respects maxBytes for both inline and externalized rows.
          const extHeader = Option.getOrThrow(
            yield* store.readCoverHeader("ext-exif-jpeg", 16_384),
          );
          expect(extHeader.byteLength).toBe(16_384);
          const inlineHeader = Option.getOrThrow(
            yield* store.readCoverHeader("inline-exif-jpeg", 16_384),
          );
          expect(inlineHeader.byteLength).toBe(16_384);
          expect(Option.isNone(yield* store.readCoverHeader("nonexistent-hash", 16_384))).toBe(
            true,
          );

          const beforeStats = yield* store.getCoverCacheStats();
          expect(beforeStats.bytesEntries).toBe(0);

          const status = yield* upgrader.status();
          // Low-res (<600): inline-png (512x512) has 0 tracks referencing it, so lowResCount is 0.
          expect(status.lowResCount).toBe(0);

          // Only fallback full reads (>16 KiB unrecognized headers: ext-exif-jpeg, inline-exif-jpeg,
          // ext-corrupt-large) should have entered coverBytesCache!
          const afterStats = yield* store.getCoverCacheStats();
          expect(afterStats.bytesEntries).toBe(3);

          for (const fixture of fixtures) {
            const meta = Option.getOrThrow(yield* store.getCoverMeta(fixture.hash));
            expect(meta.width, fixture.hash).toBe(fixture.expectedWidth);
            expect(meta.height, fixture.hash).toBe(fixture.expectedHeight);
            const raw = yield* sql<{ readonly width: number; readonly height: number }>`
              SELECT width, height FROM covers WHERE hash = ${fixture.hash}
            `;
            expect(raw[0]?.width, fixture.hash).toBe(fixture.expectedWidth ?? 0);
            expect(raw[0]?.height, fixture.hash).toBe(fixture.expectedHeight ?? 0);
          }
        }).pipe(
          Effect.provide(layer),
          Effect.ensuring(
            Effect.promise(async () => {
              await NodeFSP.rm(tempDir, { recursive: true, force: true });
            }),
          ),
        );
      }),
  );

  it.effect(
    "ignores high-res AVIF/WebP BPP false positives, excludes no_match from status, upgrades .m4a via DB, and falls back across candidates",
    () =>
      Effect.gen(function* () {
        const highResPng = makePngHeader(1000, 1000);
        const retagCalls: Array<string> = [];
        const fetchedUrls: Array<string> = [];

        const acquisitionServer: NodeHttp.Server = yield* Effect.promise(() =>
          startLoopbackServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (req.method === "POST" && url.pathname === "/metadata/candidates") {
              let raw = "";
              req.on("data", (chunk) => {
                raw += String(chunk);
              });
              req.on("end", () => {
                const body = JSON.parse(raw) as { title?: string };
                if (body.title === "Permanent Miss") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      candidates: [
                        {
                          id: "itunes:miss1",
                          source: "itunes",
                          title: "Permanent Miss",
                          artist: "Artist",
                          album: "Album",
                          score: 90,
                          isCompilation: false,
                          artworkUrl:
                            "https://is1-ssl.mzstatic.com/image/thumb/miss/3000x3000bb.jpg",
                        },
                        {
                          id: "deezer:miss2",
                          source: "deezer",
                          title: "Permanent Miss",
                          artist: "Artist",
                          album: "Album",
                          score: 80,
                          isCompilation: false,
                          artworkUrl:
                            "https://cdn-images.dzcdn.net/images/cover/miss/1000x1000-000000-80-0-0.jpg",
                        },
                      ],
                    }),
                  );
                  return;
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    candidates: [
                      {
                        id: "itunes:big",
                        source: "itunes",
                        title: body.title ?? "Track",
                        artist: "Artist",
                        album: "Album",
                        score: 95,
                        isCompilation: false,
                        artworkUrl: "https://is1-ssl.mzstatic.com/image/thumb/big/3000x3000bb.jpg",
                      },
                      {
                        id: "deezer:ok",
                        source: "deezer",
                        title: body.title ?? "Track",
                        artist: "Artist",
                        album: "Album",
                        score: 85,
                        isCompilation: false,
                        artworkUrl:
                          "https://cdn-images.dzcdn.net/images/cover/ok/1000x1000-000000-80-0-0.jpg",
                      },
                    ],
                  }),
                );
              });
              return;
            }
            if (req.method === "GET" && url.pathname === "/cover") {
              const target = url.searchParams.get("url") ?? "";
              fetchedUrls.push(target);
              if (target.includes("/big/")) {
                res.writeHead(413, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "cover too large" }));
                return;
              }
              if (target.includes("/miss/")) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: "cover not found" }));
                return;
              }
              res.writeHead(200, { "content-type": "image/png" });
              res.end(Buffer.from(highResPng));
              return;
            }
            res.writeHead(404);
            res.end();
          }),
        );

        const importerServer: NodeHttp.Server = yield* Effect.promise(() =>
          startLoopbackServer((req, res) => {
            retagCalls.push(req.url ?? "");
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "retagged" }));
          }),
        );

        const tempMusicDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-cover-robust-")),
        );
        const servicesLayer = makeTestServicesLayer({
          musicDir: tempMusicDir,
          acquisitionUrl: Option.some(serverUrl(acquisitionServer)),
          importUrl: Option.some(serverUrl(importerServer)),
        });

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const store = yield* LibraryStore.LibraryStore;
          const upgrader = yield* CoverUpgrader.CoverUpgrader;
          const now = yield* Clock.currentTimeMillis;

          // High-res AVIF/WebP compressing under 0.02 B/px must NOT be flagged.
          yield* sql`
            INSERT INTO covers (hash, mime_type, data, size_bytes, width, height) VALUES
              ('avif-hires', 'image/avif', X'00', 18000, 1024, 1024),
              ('webp-hires', 'image/webp', X'00', 147612, 3000, 3000),
              ('jpeg-soft', 'image/jpeg', X'00', 18000, 1024, 1024),
              ('avif-small', 'image/avif', X'00', 18000, 500, 500),
              ('m4a-small', 'image/jpeg', X'00', 12000, 500, 500),
              ('nomatch-small', 'image/jpeg', X'00', 12000, 480, 360)
          `;
          yield* sql`
            INSERT INTO tracks (
              id, title, artist, artists_json, album, duration_ms, size_bytes, codec,
              file_path, updated_at_ms, cover_hash
            ) VALUES
              ('trk_avif_hi', 'Crisp AVIF', 'Artist', '["Artist"]', 'Album', 180000, 1000, 'mp3', 'a.mp3', 1, 'avif-hires'),
              ('trk_webp_hi', 'Crisp WebP', 'Artist', '["Artist"]', 'Album', 180000, 1000, 'flac', 'b.flac', 1, 'webp-hires'),
              ('trk_jpeg_soft', 'Soft JPEG', 'Artist', '["Artist"]', 'Album', 180000, 1000, 'mp3', 'c.mp3', 1, 'jpeg-soft'),
              ('trk_avif_sm', 'Permanent Miss', 'Artist', '["Artist"]', 'Album', 180000, 1000, 'flac', 'd.flac', 1, 'avif-small'),
              ('trk_m4a_sm', 'M4A Fallback', 'Artist', '["Artist"]', 'Album', 180000, 1000, 'aac', 'e.m4a', 1, 'm4a-small'),
              ('trk_nomatch', 'Already No Match', 'Artist', '["Artist"]', 'Album', 180000, 1000, 'opus', 'youtube://xxxxxxxxxxx', 1, 'nomatch-small')
          `;
          yield* sql`
            INSERT INTO cover_upgrade_state (track_id, status, attempt_count, last_attempted_at)
            VALUES ('trk_nomatch', 'no_match', 3, ${now})
          `;

          // Only trk_jpeg_soft, trk_avif_sm, and trk_m4a_sm count as actionable low-res.
          const initialStatus = yield* upgrader.status();
          expect(initialStatus.lowResCount).toBe(3);

          const sweep = yield* upgrader.sweepLowResCovers(10, false);
          expect(sweep.checked).toBe(3);
          expect(sweep.upgraded).toBe(1);

          // .m4a must update DB cover_hash directly without calling /retag.
          const m4aTrack = Option.getOrThrow(yield* store.getTrack(TrackId.make("trk_m4a_sm")));
          expect(m4aTrack.coverHash).not.toBe("m4a-small");
          expect(retagCalls).toEqual([]);

          // Candidate #1 returned 413 so fallback fetched candidate #2 (Deezer).
          expect(fetchedUrls.some((u) => u.includes("/big/"))).toBe(true);
          expect(fetchedUrls.some((u) => u.includes("/ok/"))).toBe(true);

          // All-permanent 404 candidate set records no_match instead of failed.
          const states = yield* sql<{ readonly track_id: string; readonly status: string }>`
            SELECT track_id, status
            FROM cover_upgrade_state
            WHERE track_id IN ('trk_avif_sm', 'trk_m4a_sm', 'trk_jpeg_soft')
            ORDER BY track_id
          `;
          expect(states).toEqual([
            { track_id: "trk_avif_sm", status: "no_match" },
            { track_id: "trk_jpeg_soft", status: "no_match" },
            { track_id: "trk_m4a_sm", status: "upgraded" },
          ]);

          const afterStatus = yield* upgrader.status();
          expect(afterStatus.lowResCount).toBe(0);
          expect(afterStatus.upgradedCount).toBe(1);

          // Automatic sweeps must skip no_match tracks even after max backoff expires.
          yield* TestClock.adjust("8 days");
          const afterExpiredBackoff = yield* upgrader.sweepLowResCovers(10, false);
          expect(afterExpiredBackoff.checked).toBe(0);
        }).pipe(
          Effect.provide(servicesLayer),
          Effect.ensuring(
            Effect.promise(async () => {
              await closeLoopbackServer(acquisitionServer);
              await closeLoopbackServer(importerServer);
              await NodeFSP.rm(tempMusicDir, { recursive: true, force: true });
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );
});

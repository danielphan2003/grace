// @effect-diagnostics nodeBuiltinImport:off -- spawns loopback mock HTTP servers to verify CoverUpgrader end-to-end.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as CoverVariants from "../library/CoverVariants.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import {
  closeLoopbackServer,
  FIXTURES_TRACKS_DIR,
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
});

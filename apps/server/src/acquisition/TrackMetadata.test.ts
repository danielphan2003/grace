// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off -- End-to-end tests for track metadata candidates, apply, verification persistence, and automatic import cleanup.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as BunServices from "@effect/platform-bun/BunServices";
import {
  decodeApplyTrackMetadataResponse,
  decodeTrackMetadataCandidatesResponse,
  decodeTrackSearchResponse,
} from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";

import * as LibraryStore from "../library/LibraryStore.ts";
import * as FlacParser from "../scanner/FlacParser.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import {
  closeLoopbackServer,
  FIXTURES_TRACKS_DIR,
  listenLoopbackServer,
  makeTestHttpLayer,
  makeTestServicesLayer,
} from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import { retagFlacFile, type TrackTagPatch } from "./AudioTagger.ts";
import { createLibraryImporterServer } from "./LibraryImporter.ts";
import { cleanupImportedTrackMetadata } from "./TrackMetadataService.ts";

interface MetadataTestFixture {
  readonly musicDir: string;
  readonly incomingDir: string;
  readonly flacPath: string;
  readonly coverBytes: Buffer;
  readonly acquisitionUrl: string;
  readonly importUrl: string;
  readonly close: () => Promise<void>;
}

const createMetadataFixture = async (options: {
  readonly tempPrefix: string;
  readonly musicSubdir: string;
  readonly flacName: string;
  readonly retag: TrackTagPatch;
  readonly candidates: (body: Record<string, unknown>) => unknown;
}): Promise<MetadataTestFixture> => {
  const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), options.tempPrefix));
  const musicDir = NodePath.join(tmpDir, "music");
  const incomingDir = NodePath.join(tmpDir, "incoming");
  await NodeFSP.mkdir(NodePath.join(musicDir, options.musicSubdir), { recursive: true });
  await NodeFSP.mkdir(incomingDir, { recursive: true });

  const flacPath = NodePath.join(musicDir, options.musicSubdir, options.flacName);
  await NodeFSP.copyFile(NodePath.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac"), flacPath);
  await retagFlacFile(flacPath, options.retag);
  const coverBytes = await NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "cover.png"));

  const acquisitionServer = NodeHttp.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/metadata/candidates") {
      const chunks: Array<Uint8Array> = [];
      for await (const part of req) chunks.push(part as Uint8Array);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(options.candidates(body)));
      return;
    }
    if (req.method === "GET" && url.pathname === "/cover") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(coverBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const importerServer = createLibraryImporterServer({
    incomingDir,
    musicDir,
    rsgainPath: "",
  });
  try {
    const acquisitionUrl = await listenLoopbackServer(acquisitionServer);
    const importUrl = await listenLoopbackServer(importerServer);
    return {
      musicDir,
      incomingDir,
      flacPath,
      coverBytes,
      acquisitionUrl,
      importUrl,
      close: async () => {
        await closeLoopbackServer(acquisitionServer);
        await closeLoopbackServer(importerServer);
        await NodeFSP.rm(tmpDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await closeLoopbackServer(acquisitionServer).catch(() => {});
    await closeLoopbackServer(importerServer).catch(() => {});
    await NodeFSP.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
};

describe("@grace/server/acquisition/TrackMetadata", () => {
  it.effect(
    "cleans unverified compilation imports automatically and never overwrites user-verified tracks",
    () =>
      Effect.gen(function* () {
        const fixture = yield* Effect.acquireRelease(
          Effect.promise(() =>
            createMetadataFixture({
              tempPrefix: "grace-metadata-auto-",
              musicSubdir: "Inbox",
              flacName: "blinding.flac",
              retag: {
                title: "Blinding Lights",
                artist: "The Weeknd",
                album: "538 Hitzone 94",
                albumArtist: "Various Artists",
              },
              candidates: (body) => ({
                query:
                  typeof body.query === "string"
                    ? body.query
                    : `${typeof body.artist === "string" ? body.artist : ""} ${typeof body.title === "string" ? body.title : ""}`.trim(),
                currentLooksLikeCompilation: true,
                compilationReason: "compilation_series",
                candidates: [
                  {
                    id: "itunes:105",
                    source: "itunes",
                    title: "Blinding Lights",
                    artist: "The Weeknd",
                    album: "After Hours",
                    albumArtist: "The Weeknd",
                    releaseYear: 2020,
                    trackNumber: 9,
                    discNumber: 1,
                    durationMs: 200040,
                    releaseType: "album",
                    isCompilation: false,
                    isDeluxe: false,
                    artworkUrl:
                      "https://is1-ssl.mzstatic.com/image/thumb/after-hours/1200x1200bb.jpg",
                    artworkThumbUrl:
                      "https://is1-ssl.mzstatic.com/image/thumb/after-hours/240x240bb.jpg",
                    score: 720,
                  },
                ],
              }),
            }),
          ),
          (created) => Effect.promise(() => created.close()),
        );
        const { musicDir, flacPath, acquisitionUrl, importUrl } = fixture;
        const servicesLayer = makeTestServicesLayer({
          musicDir,
          acquisitionUrl: Option.some(acquisitionUrl),
          importUrl: Option.some(importUrl),
        });

        yield* Effect.gen(function* () {
          const scanner = yield* LibraryScanner.LibraryScanner;
          const store = yield* LibraryStore.LibraryStore;
          yield* scanner.scanNow();

          const index = yield* store.listTrackIndex();
          expect(index.length).toBe(1);
          const trackId = index[0]!.id;
          const beforeTrack = Option.getOrThrow(yield* store.getTrack(trackId));
          expect(beforeTrack.album).toBe("538 Hitzone 94");
          expect(beforeTrack.coverHash).toBeUndefined();

          // 1. Automatic cleanup resolves canonical album + official cover on unverified compilation track.
          const autoCleaned = yield* cleanupImportedTrackMetadata(
            { store, scanner, acquisitionBaseUrl: acquisitionUrl, importBaseUrl: importUrl },
            trackId,
          );
          expect(autoCleaned.cleaned).toBe(true);
          expect(autoCleaned.track?.album).toBe("After Hours");
          expect(autoCleaned.track?.coverHash).toBeDefined();

          const diskAfterAuto = FlacParser.parseFlacMetadata(
            new Uint8Array(yield* Effect.promise(() => NodeFSP.readFile(flacPath))),
          );
          expect(diskAfterAuto?.album).toBe("After Hours");
          expect(diskAfterAuto?.picture?.mimeType).toBe("image/png");

          const verAfterAuto = Option.getOrThrow(
            yield* store.getTrackMetadataVerification(trackId),
          );
          expect(verAfterAuto.metadataVerifiedAt).toBeNull();
          expect(verAfterAuto.metadataSource).toBe("auto:itunes");

          // 2. Manual verification protects the track from being overwritten by automatic cleanup.
          yield* store.applyTrackMetadataUpdate({
            id: trackId,
            title: "Blinding Lights",
            artist: "The Weeknd",
            artists: ["The Weeknd"],
            album: "538 Hitzone 94",
            verifiedAtMs: 1_796_880_000_000,
            source: "manual",
            updatedAtMs: 1_796_880_000_000,
          });

          const blockedAuto = yield* cleanupImportedTrackMetadata(
            { store, scanner, acquisitionBaseUrl: acquisitionUrl, importBaseUrl: importUrl },
            trackId,
          );
          expect(blockedAuto.cleaned).toBe(false);
          const stillUserAlbum = Option.getOrThrow(yield* store.getTrack(trackId));
          expect(stillUserAlbum.album).toBe("538 Hitzone 94");

          // 3. Offline acquisition never fails or throws.
          const offline = yield* cleanupImportedTrackMetadata(
            {
              store,
              scanner,
              acquisitionBaseUrl: "http://127.0.0.1:1",
              importBaseUrl: importUrl,
            },
            trackId,
          );
          expect(offline.cleaned).toBe(false);
        }).pipe(Effect.provide(servicesLayer));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "serves POST /api/tracks/:id/metadata/candidates and /apply over HTTP, retagging FLAC and bumping cover/cursor",
    () =>
      Effect.gen(function* () {
        const fixture = yield* Effect.acquireRelease(
          Effect.promise(() =>
            createMetadataFixture({
              tempPrefix: "grace-metadata-http-",
              musicSubdir: "Album",
              flacName: "song.flac",
              retag: {
                title: "Levitating",
                artist: "Dua Lipa",
                album: "Now That's What I Call Music! 108",
                albumArtist: "Various Artists",
              },
              candidates: () => ({
                query: "Dua Lipa Levitating",
                currentLooksLikeCompilation: true,
                compilationReason: "compilation_series",
                candidates: [
                  {
                    id: "itunes:202",
                    source: "itunes",
                    title: "Levitating",
                    artist: "Dua Lipa",
                    album: "Future Nostalgia",
                    albumArtist: "Dua Lipa",
                    releaseYear: 2020,
                    trackNumber: 5,
                    discNumber: 1,
                    durationMs: 203064,
                    releaseType: "album",
                    isCompilation: false,
                    isDeluxe: false,
                    artworkUrl: "https://is1-ssl.mzstatic.com/image/thumb/fn/1200x1200bb.jpg",
                    artworkThumbUrl: "https://is1-ssl.mzstatic.com/image/thumb/fn/240x240bb.jpg",
                    score: 750,
                  },
                ],
              }),
            }),
          ),
          (created) => Effect.promise(() => created.close()),
        );
        const { musicDir, flacPath, acquisitionUrl, importUrl } = fixture;
        const httpLayer = makeTestHttpLayer({
          musicDir,
          acquisitionUrl: Option.some(acquisitionUrl),
          importUrl: Option.some(importUrl),
        });

        yield* Effect.acquireUseRelease(
          Effect.sync(() => HttpRouter.toWebHandler(httpLayer)),
          (webHandler) =>
            Effect.gen(function* () {
              const scanRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/scan", { method: "POST" })),
              );
              expect(scanRes.status).toBe(200);

              const listRes = yield* Effect.promise(() =>
                webHandler.handler(new Request("http://grace.local/api/tracks?q=Levitating")),
              );
              const list = yield* decodeTrackSearchResponse(
                yield* Effect.promise(() => listRes.json()),
              );
              expect(list.tracks.length).toBe(1);
              const track = list.tracks[0]!;

              const candRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://grace.local/api/tracks/${encodeURIComponent(track.id)}/metadata/candidates`,
                    {
                      method: "POST",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({}),
                    },
                  ),
                ),
              );
              expect(candRes.status).toBe(200);
              const cand = yield* decodeTrackMetadataCandidatesResponse(
                yield* Effect.promise(() => candRes.json()),
              );
              expect(cand.current.isCompilation).toBe(true);
              expect(cand.current.album).toBe("Now That's What I Call Music! 108");
              expect(cand.candidates.length).toBe(1);
              expect(cand.candidates[0]?.album).toBe("Future Nostalgia");

              const applyRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://grace.local/api/tracks/${encodeURIComponent(track.id)}/metadata/apply`,
                    {
                      method: "POST",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({
                        title: "Levitating",
                        artist: "Dua Lipa",
                        album: "Future Nostalgia",
                        albumArtist: "Dua Lipa",
                        releaseYear: 2020,
                        trackNumber: 5,
                        discNumber: 1,
                        artworkUrl: cand.candidates[0]!.artworkUrl,
                        source: "itunes",
                      }),
                    },
                  ),
                ),
              );
              expect(applyRes.status).toBe(200);
              const applied = yield* decodeApplyTrackMetadataResponse(
                yield* Effect.promise(() => applyRes.json()),
              );
              expect(applied.retaggedOnDisk).toBe(true);
              expect(applied.formatStatus).toBe("retagged");
              expect(applied.track.album).toBe("Future Nostalgia");
              expect(applied.track.trackNumber).toBe(5);
              expect(applied.track.coverHash).toBeDefined();
              expect(applied.metadataVerifiedAt).toBeGreaterThan(0);
              expect(applied.metadataSource).toBe("itunes");

              // Confirm FLAC tags and cover were written on disk.
              const diskMeta = FlacParser.parseFlacMetadata(
                new Uint8Array(yield* Effect.promise(() => NodeFSP.readFile(flacPath))),
              );
              expect(diskMeta?.album).toBe("Future Nostalgia");
              expect(diskMeta?.trackNumber).toBe(5);
              expect(diskMeta?.picture?.mimeType).toBe("image/png");
            }),
          (webHandler) => Effect.promise(() => webHandler.dispose()),
        );

        // Non-admin members cannot rewrite shared on-disk track metadata.
        const memberHttpLayer = makeTestHttpLayer({
          musicDir,
          devUser: Option.none(),
          acquisitionUrl: Option.some(acquisitionUrl),
          importUrl: Option.some(importUrl),
        });
        yield* Effect.acquireUseRelease(
          Effect.sync(() => HttpRouter.toWebHandler(memberHttpLayer)),
          (webHandler) =>
            Effect.gen(function* () {
              const forbiddenRes = yield* Effect.promise(() =>
                webHandler.handler(
                  new Request("http://grace.local/api/tracks/trk_any/metadata/apply", {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "Remote-User": "regular-member",
                    },
                    body: JSON.stringify({
                      title: "Levitating",
                      artist: "Dua Lipa",
                      album: "Future Nostalgia",
                    }),
                  }),
                ),
              );
              expect(forbiddenRes.status).toBe(403);
            }),
          (webHandler) => Effect.promise(() => webHandler.dispose()),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "falls back to the YouTube video thumbnail when catalog metadata returns no matches or no cover art",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-yt-thumb-fallback-")),
        );
        const musicDir = NodePath.join(tmpDir, "music");
        yield* Effect.promise(() => NodeFSP.mkdir(musicDir, { recursive: true }));

        const coverBytes = yield* Effect.promise(() =>
          NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "cover.png")),
        );
        const requestedCoverUrls: Array<string> = [];

        const acquisitionServer = NodeHttp.createServer(async (req, res) => {
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          if (req.method === "POST" && url.pathname === "/metadata/candidates") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                query: "Unmatched Cover Song",
                currentLooksLikeCompilation: false,
                candidates: [],
              }),
            );
            return;
          }
          if (req.method === "GET" && url.pathname === "/cover") {
            const target = url.searchParams.get("url") ?? "";
            requestedCoverUrls.push(target);
            // Simulate maxresdefault missing so fallback steps down to sddefault.
            if (target.endsWith("/maxresdefault.jpg")) {
              res.writeHead(404);
              res.end();
              return;
            }
            if (target.endsWith("/sddefault.jpg") || target.endsWith("/hqdefault.jpg")) {
              res.writeHead(200, { "content-type": "image/png" });
              res.end(coverBytes);
              return;
            }
          }
          res.writeHead(404);
          res.end();
        });

        const acquisitionUrl = yield* Effect.promise(() => listenLoopbackServer(acquisitionServer));

        try {
          const httpLayer = makeTestHttpLayer({
            musicDir,
            acquisitionUrl: Option.some(acquisitionUrl),
          });

          yield* Effect.acquireUseRelease(
            Effect.sync(() => HttpRouter.toWebHandler(httpLayer)),
            (webHandler) =>
              Effect.gen(function* () {
                // 1. Saving a YouTube track without artworkUrl still populates coverHash via thumbnail fallback.
                const saveRes = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request("http://grace.local/api/discovery/save", {
                      method: "POST",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({
                        trackId: "od_yt_test_1",
                        youtubeVideoId: "dQw4w9WgXcQ",
                        title: "Unmatched Cover Song",
                        artist: "Bedroom Cover",
                        album: "YouTube",
                        durationMs: 185_000,
                      }),
                    }),
                  ),
                );
                expect(saveRes.status).toBe(200);
                const saved = (yield* Effect.promise(() => saveRes.json())) as {
                  track: { id: string; coverHash?: string };
                };
                expect(saved.track.coverHash).toBeDefined();
                expect(requestedCoverUrls).toContain(
                  "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
                );
                expect(requestedCoverUrls).toContain(
                  "https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg",
                );

                // 2. Refetch song info includes a YouTube thumbnail fallback candidate when catalog has 0 matches.
                const candRes = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(
                      `http://grace.local/api/tracks/${encodeURIComponent(saved.track.id)}/metadata/candidates`,
                      {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({}),
                      },
                    ),
                  ),
                );
                expect(candRes.status).toBe(200);
                const cand = yield* decodeTrackMetadataCandidatesResponse(
                  yield* Effect.promise(() => candRes.json()),
                );
                expect(cand.candidates).toHaveLength(1);
                expect(cand.candidates[0]?.source).toBe("youtube");
                expect(cand.candidates[0]?.artworkUrl).toBe(
                  "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
                );

                // 3. Applying the YouTube fallback candidate upgrades through maxresdefault -> sddefault and saves coverHash.
                requestedCoverUrls.length = 0;
                const applyRes = yield* Effect.promise(() =>
                  webHandler.handler(
                    new Request(
                      `http://grace.local/api/tracks/${encodeURIComponent(saved.track.id)}/metadata/apply`,
                      {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({
                          title: cand.candidates[0]!.title,
                          artist: cand.candidates[0]!.artist,
                          album: cand.candidates[0]!.album,
                          artworkUrl: cand.candidates[0]!.artworkUrl,
                          source: "youtube",
                        }),
                      },
                    ),
                  ),
                );
                expect(applyRes.status).toBe(200);
                const applied = yield* decodeApplyTrackMetadataResponse(
                  yield* Effect.promise(() => applyRes.json()),
                );
                expect(applied.track.coverHash).toBeDefined();
                expect(applied.formatStatus).toBe("virtual_track");
                expect(requestedCoverUrls).toEqual([
                  "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
                  "https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg",
                ]);
              }),
            (webHandler) => Effect.promise(() => webHandler.dispose()),
          );
        } finally {
          yield* Effect.promise(() => closeLoopbackServer(acquisitionServer));
          yield* Effect.promise(() => NodeFSP.rm(tmpDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(BunServices.layer)),
  );
});

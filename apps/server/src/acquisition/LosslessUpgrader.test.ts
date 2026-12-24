// @effect-diagnostics nodeBuiltinImport:off -- spawns loopback mock HTTP servers to verify LosslessUpgrader sweep end-to-end.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as LibraryStore from "../library/LibraryStore.ts";
import { improvesQuality, inspectAudio } from "../scanner/AudioQuality.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import { FIXTURES_TRACKS_DIR, makeTestServicesLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import { embedFlacCoverInFile } from "./FlacCoverEmbed.ts";
import { upgradeLibraryAudio } from "./LibraryImporter.ts";
import * as LosslessUpgrader from "./LosslessUpgrader.ts";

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

// MPEG-1 Layer III mono frames with empty audio data, roughly two seconds.
const mp3Frames = (kbps: 64 | 128) => {
  const frameSize = Math.floor((144 * kbps * 1000) / 44100);
  const bytes = Buffer.alloc(frameSize * 77);
  for (let i = 0; i < bytes.length; i += frameSize) {
    bytes.set([0xff, 0xfb, kbps === 128 ? 0x90 : 0x50, 0xc0], i);
  }
  return bytes;
};

const upgradeRoots = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-album-"))),
  (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
).pipe(
  Effect.flatMap((root) =>
    Effect.promise(async () => {
      const musicDir = NodePath.join(root, "music");
      const incomingDir = NodePath.join(root, "incoming");
      await NodeFSP.mkdir(musicDir);
      await NodeFSP.mkdir(NodePath.join(incomingDir, "peer"), { recursive: true });
      return { musicDir, incomingDir };
    }),
  ),
);

describe("@grace/server/acquisition/LosslessUpgrader", () => {
  it.effect("persists the throughput EWMA and distinct failure, timeout and rejection counts", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const peers = LosslessUpgrader.makePeerHistory(sql);
      yield* Effect.promise(async () => {
        await peers.record("Peer", "success", 100_000);
        await peers.record("peer", "success", 500_000);
        await peers.record("Peer", "timeout");
        await peers.record("Peer", "failure");
        await peers.record("Peer", "rejected");
      });
      const saved = yield* Effect.promise(() => LosslessUpgrader.makePeerHistory(sql).load());
      expect(saved.size).toBe(1);
      expect(saved.get("peer")).toMatchObject({
        measured_bytes_per_sec: 200_000,
        success_count: 2,
        failure_count: 2,
        timeout_count: 1,
      });
      expect(saved.get("peer")!.cooldown_until).toBeGreaterThan(0);
    }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.live(
    "selects unattempted then oldest albums, skipping completed, virtual and lossless tracks",
    () =>
      Effect.gen(function* () {
        const queries: Array<string> = [];
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              async fetch(req) {
                if (req.method === "POST") {
                  queries.push(((await req.json()) as { query: string }).query);
                  return Response.json({ id: "album" });
                }
                return Response.json({ isComplete: true, results: [] });
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        );
        const url = Option.some(server.url.href);
        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const sql = yield* SqlClient.SqlClient;
          const service = yield* LosslessUpgrader.LosslessUpgrader;
          for (const album of ["Done", "Recent", "Old", "First", "Second", "Virtual", "Lossless"]) {
            yield* store.upsertTrack({
              track: Track.make({
                id: TrackId.make(album),
                artist: "Artist",
                album,
                title: "Song",
                durationMs: 2000,
                sizeBytes: 10,
                codec: album === "Lossless" ? "flac" : "mp3",
                hasLyrics: false,
                updatedAtMs: album === "First" ? 100 : 200,
              }),
              filePath: album === "Virtual" ? "youtube://virtual" : album + ".mp3",
            });
          }
          for (const [album, time] of [
            ["Recent", 200],
            ["Old", 100],
            ["Done", 0],
          ] as const) {
            yield* sql`INSERT INTO album_upgrade_state(album_key,artist,album,status,last_attempted_at)
            VALUES (json_array('Artist',${album}), 'Artist',${album},${album === "Done" ? "upgraded" : "exhausted"},${time})`;
          }
          expect(yield* service.sweepLibraryAlbums(3)).toEqual({ checked: 3, upgraded: 0 });
          expect(queries).toEqual(["Artist First", "Artist Second", "Artist Old"]);
          expect(yield* service.sweepLibraryAlbums(3)).toEqual({ checked: 1, upgraded: 0 });
          expect(queries.at(-1)).toBe("Artist Recent");
          expect(yield* service.sweepLibraryAlbums()).toEqual({ checked: 0, upgraded: 0 });
        }).pipe(Effect.provide(makeTestServicesLayer({ acquisitionUrl: url, importUrl: url })));
      }),
  );

  it.effect(
    "refuses equal, worse, malformed or mislabeled audio and removes all staging files",
    () =>
      Effect.gen(function* () {
        const roots = yield* upgradeRoots;
        yield* Effect.promise(async () => {
          const destination = NodePath.join(roots.musicDir, "Song.mp3");
          const peer = NodePath.join(roots.incomingDir, "peer");
          const original = mp3Frames(128);
          await NodeFSP.writeFile(destination, original);
          const before = await NodeFSP.stat(destination);
          for (const [name, bytes] of [
            ["equal.mp3", original],
            ["worse.mp3", mp3Frames(64)],
            ["fake.flac", original],
            ["invalid.flac", Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(5000)])],
          ] as const) {
            await NodeFSP.writeFile(NodePath.join(peer, name), bytes);
            const result = await upgradeLibraryAudio(roots, "Song.mp3", "peer", name);
            expect(result.status).toBe("rejected");
            expect(await NodeFSP.readFile(destination)).toEqual(original);
            expect((await NodeFSP.stat(destination)).ino).toBe(before.ino);
            expect(await NodeFSP.readdir(roots.musicDir)).toEqual(["Song.mp3"]);
          }
          expect(
            (await upgradeLibraryAudio(roots, "../incoming/peer/equal.mp3", "peer", "worse.mp3"))
              .status,
          ).toBe("skipped");
          await NodeFSP.writeFile(destination, mp3Frames(64));
          const higher = await upgradeLibraryAudio(roots, "Song.mp3", "peer", "equal.mp3");
          expect(higher).toMatchObject({
            status: "upgraded",
            quality: { codec: "mp3", bitrateKbps: 128, lossless: false },
          });
          expect((await NodeFSP.stat(destination)).ino).not.toBe(before.ino);
        });
      }),
  );

  it.effect("compares verified lossless depth and rate without rewarding inflated bitrate", () =>
    Effect.gen(function* () {
      const file = NodePath.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac");
      const quality = yield* Effect.promise(() => inspectAudio(file));
      if (!quality) throw new Error("Missing FLAC metadata");
      expect(quality).toMatchObject({
        bitDepth: 16,
        sampleRateHz: 44100,
        lossless: true,
        codec: "flac",
        bitrateKbps: 121,
      });
      expect(improvesQuality(quality, { ...quality, bitrateKbps: 2000 })).toBe(false);
      expect(improvesQuality(quality, { ...quality, bitDepth: 24 })).toBe(true);
      expect(improvesQuality(quality, { ...quality, sampleRateHz: 96000 })).toBe(true);
      expect(improvesQuality(quality, { ...quality, sampleRateHz: 32000, bitDepth: 24 })).toBe(
        false,
      );
      expect(
        improvesQuality(quality, { ...quality, lossless: false, codec: "mp3", bitrateKbps: 320 }),
      ).toBe(false);
    }),
  );

  it.live(
    "searches once, rejects an overstated peer, and upgrades both album tracks atomically with stable IDs",
    () =>
      Effect.gen(function* () {
        const roots = yield* upgradeRoots;
        const titles = ["Grace Note", "Tau Ceti Dawn"];
        const downloads: Array<string> = [];
        const searches: Array<string> = [];
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(roots.incomingDir, "bad"));
          for (const [i, title] of titles.entries()) {
            await NodeFSP.writeFile(NodePath.join(roots.musicDir, title + ".mp3"), mp3Frames(128));
            await NodeFSP.writeFile(
              NodePath.join(roots.incomingDir, "bad", title + ".mp3"),
              mp3Frames(64),
            );
            await NodeFSP.copyFile(
              NodePath.join(
                FIXTURES_TRACKS_DIR,
                i === 0 ? "01-grace-note.flac" : "02-tau-ceti-dawn.flac",
              ),
              NodePath.join(roots.incomingDir, "peer", title + ".flac"),
            );
          }
        });
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              async fetch(req) {
                const path = new URL(req.url).pathname;
                if (path === "/soulseek/searches") {
                  searches.push(((await req.json()) as { query: string }).query);
                  return Response.json({ id: "album" });
                }
                if (path === "/soulseek/searches/album") {
                  return Response.json({
                    isComplete: true,
                    responses: [
                      {
                        username: "bad",
                        hasFreeUploadSlot: true,
                        files: titles.map((title) => ({
                          filename: "Artist/Album/" + title + ".mp3",
                          bitRate: 320,
                        })),
                      },
                      {
                        username: "peer",
                        files: titles.map((title) => ({
                          filename: "Artist/Album/" + title + ".flac",
                        })),
                      },
                    ],
                  });
                }
                if (path === "/soulseek/transfers") {
                  const body = (await req.json()) as { peerUsername: string };
                  downloads.push(body.peerUsername);
                  return Response.json({
                    id: downloads.length,
                    status: "completed",
                    bytesTransferred: 39000,
                    startedAt: 1_700_000_000,
                    endedAt: 1_700_000_002,
                  });
                }
                if (path === "/upgrade") {
                  const body = (await req.json()) as {
                    peerUsername: string;
                    filename: string;
                    relativePath: string;
                  };
                  const result = await upgradeLibraryAudio(
                    roots,
                    body.relativePath,
                    body.peerUsername,
                    body.filename,
                  );
                  return Response.json(result, {
                    status: result.status === "upgraded" ? 201 : 422,
                  });
                }
                return Response.json({});
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        );
        const url = Option.some(server.url.href);
        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const sql = yield* SqlClient.SqlClient;
          const scanner = yield* LibraryScanner.LibraryScanner;
          const service = yield* LosslessUpgrader.LosslessUpgrader;
          yield* scanner.scanNow();
          const index = yield* store.listTrackIndex();
          expect(index).toHaveLength(2);
          for (const entry of index) {
            const file = Option.getOrThrow(yield* store.getTrackFile(entry.id));
            yield* store.upsertTrack({
              ...file,
              track: Track.make({ ...file.track, artist: "Artist", album: "Album" }),
            });
          }
          yield* sql`INSERT INTO acquisition_peer_reputation(username,measured_bytes_per_sec,failure_count,last_seen_at)
          VALUES ('peer',1000,20,0)`;
          expect(yield* service.sweepLibraryAlbums()).toEqual({ checked: 1, upgraded: 2 });
          expect(searches).toEqual(["Artist Album"]);
          expect(downloads).toEqual(["bad", "peer", "peer"]);
          const [album] =
            yield* sql`SELECT status,attempt_count,best_quality_score FROM album_upgrade_state`;
          expect(album).toMatchObject({
            status: "upgraded",
            attempt_count: 1,
            best_quality_score: 1160441,
          });
          const peers = yield* Effect.promise(() => LosslessUpgrader.makePeerHistory(sql).load());
          expect(peers.get("bad")).toMatchObject({
            failure_count: 1,
            measured_bytes_per_sec: 19_500,
          });
          expect(peers.get("peer")?.success_count).toBe(2);
          for (const entry of index) {
            const track = Option.getOrThrow(yield* store.getTrack(entry.id));
            expect(track).toMatchObject({ codec: "flac", bitDepth: 16, sampleRateHz: 44100 });
            const audio = yield* Effect.promise(() =>
              inspectAudio(NodePath.join(roots.musicDir, entry.filePath)),
            );
            expect(audio?.lossless).toBe(true);
          }
          expect(yield* service.sweepLibraryAlbums()).toEqual({ checked: 0, upgraded: 0 });
        }).pipe(
          Effect.provide(
            makeTestServicesLayer({
              musicDir: roots.musicDir,
              acquisitionUrl: url,
              importUrl: url,
            }),
          ),
        );
      }),
  );

  it.live(
    "sweeps saved on-demand tracks, imports matching FLAC, transfers favorites, and removes od_*",
    () =>
      Effect.gen(function* () {
        const musicDir = yield* Effect.acquireRelease(
          Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-upgrader-music-")),
          ),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );

        const remoteFilename = "library\\Ashe\\Stop The Wedding!\\01 - Stop The Wedding!.flac";
        const importedRelativePath = "Grace Inbox/Ashe/Stop The Wedding! [test123456].flac";

        const acquisitionServer = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startLoopbackServer((req, res) => {
              const url = new URL(req.url ?? "/", "http://127.0.0.1");
              if (req.method === "GET" && url.pathname === "/soulseek/transfers") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify([
                    {
                      username: "Korveck",
                      directories: [
                        {
                          directory: "library\\Ashe\\Stop The Wedding!",
                          files: [
                            {
                              id: "299",
                              direction: "Download",
                              username: "Korveck",
                              filename: remoteFilename,
                              state: "Completed",
                              size: 44_045_944,
                              bytesTransferred: 44_045_944,
                              bitRate: 1779,
                              length: 198,
                              endedAt: "1797848588",
                            },
                          ],
                        },
                      ],
                    },
                  ]),
                );
                return;
              }
              if (req.method === "GET" && url.pathname === "/soulseek/transfers/299") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    id: 299,
                    peer_username: "Korveck",
                    filename: remoteFilename,
                    status: "succeeded",
                    size: 44_045_944,
                    bytes_transferred: 44_045_944,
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
              if (req.method === "POST" && req.url === "/import") {
                const dest = NodePath.join(musicDir, importedRelativePath);
                void NodeFSP.mkdir(NodePath.dirname(dest), { recursive: true })
                  .then(() =>
                    NodeFSP.copyFile(
                      NodePath.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac"),
                      dest,
                    ),
                  )
                  .then(() => {
                    res.writeHead(201, { "content-type": "application/json" });
                    res.end(
                      JSON.stringify({ status: "imported", relativePath: importedRelativePath }),
                    );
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
          musicDir,
          acquisitionUrl: Option.some(serverUrl(acquisitionServer)),
          importUrl: Option.some(serverUrl(importerServer)),
        });

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const upgrader = yield* LosslessUpgrader.LosslessUpgrader;

          const user = yield* store.upsertUser({
            username: "danie",
            displayName: "Daniel",
            role: "admin",
          });

          const odId = TrackId.make("od_6795697687");
          yield* store.upsertTrack({
            track: Track.make({
              id: odId,
              title: "Stop The Wedding!",
              artist: "Ashe",
              artists: ["Ashe"],
              album: "Stop The Wedding! - Single",
              durationMs: 198_000,
              sizeBytes: 0,
              bitrateKbps: 160,
              codec: "opus",
              hasLyrics: true,
              updatedAtMs: 1_700_000_000_000,
            }),
            filePath: "youtube://dQw4w9WgXcQ",
            mtimeMs: 1_700_000_000_000,
          });
          yield* store.setFavorite(user.id, odId, true);

          const result = yield* upgrader.sweepSavedOnDemand(5);
          expect(result).toEqual({ checked: 1, upgraded: 1 });

          const oldTrack = yield* store.getTrack(odId);
          expect(Option.isNone(oldTrack)).toBe(true);

          const favIds = yield* store.listFavorites(user.id);
          expect(favIds).toHaveLength(1);
          expect(favIds[0]).not.toBe(odId);

          const upgradedTrack = yield* store.getTrack(favIds[0]!);
          expect(Option.isSome(upgradedTrack)).toBe(true);
          if (Option.isSome(upgradedTrack)) {
            expect(upgradedTrack.value.codec).toBe("flac");
          }
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live(
    "carries over on-demand cover art when an imported Soulseek FLAC has no embedded picture",
    () =>
      Effect.gen(function* () {
        const musicDir = yield* Effect.acquireRelease(
          Effect.promise(() =>
            NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-upgrader-cover-")),
          ),
          (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
        );

        const remoteFilename = "library\\Isabel van Gelder\\Die for you.flac";
        const importedRelativePath = "Grace Inbox/Isabel van Gelder/Die for you [covertest1].flac";
        const coverBytes = new Uint8Array(
          yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(FIXTURES_TRACKS_DIR, "cover.png")),
          ),
        );
        let coverRequests = 0;

        const acquisitionServer = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startLoopbackServer((req, res) => {
              const url = new URL(req.url ?? "/", "http://127.0.0.1");
              if (req.method === "GET" && url.pathname === "/soulseek/transfers") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify([
                    {
                      username: "PeerCover",
                      directories: [
                        {
                          directory: "library\\Isabel van Gelder",
                          files: [
                            {
                              id: "401",
                              direction: "Download",
                              username: "PeerCover",
                              filename: remoteFilename,
                              state: "Completed",
                              size: 39_158,
                              bytesTransferred: 39_158,
                              bitRate: 1480,
                              length: 209,
                              endedAt: "1797854833",
                            },
                          ],
                        },
                      ],
                    },
                  ]),
                );
                return;
              }
              if (req.method === "GET" && url.pathname === "/soulseek/transfers/401") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    id: 401,
                    peer_username: "PeerCover",
                    filename: remoteFilename,
                    status: "succeeded",
                    size: 39_158,
                    bytes_transferred: 39_158,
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
              if (req.method === "POST" && req.url === "/import") {
                const dest = NodePath.join(musicDir, importedRelativePath);
                void NodeFSP.mkdir(NodePath.dirname(dest), { recursive: true })
                  .then(() =>
                    NodeFSP.copyFile(
                      NodePath.join(FIXTURES_TRACKS_DIR, "02-tau-ceti-dawn.flac"),
                      dest,
                    ),
                  )
                  .then(() => {
                    res.writeHead(201, { "content-type": "application/json" });
                    res.end(
                      JSON.stringify({ status: "imported", relativePath: importedRelativePath }),
                    );
                  });
                return;
              }
              if (req.method === "POST" && req.url === "/cover") {
                coverRequests += 1;
                const chunks: Array<Uint8Array> = [];
                req.on("data", (c: Uint8Array) => chunks.push(c));
                req.on("end", () => {
                  const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                    relativePath: string;
                    mimeType: string;
                    dataBase64: string;
                  };
                  const target = NodePath.join(musicDir, body.relativePath);
                  void embedFlacCoverInFile(target, {
                    mimeType: body.mimeType,
                    data: Buffer.from(body.dataBase64, "base64"),
                  }).then((status) => {
                    res.writeHead(status === "embedded" ? 201 : 200, {
                      "content-type": "application/json",
                    });
                    res.end(JSON.stringify({ status, relativePath: body.relativePath }));
                  });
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
          musicDir,
          acquisitionUrl: Option.some(serverUrl(acquisitionServer)),
          importUrl: Option.some(serverUrl(importerServer)),
        });

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const upgrader = yield* LosslessUpgrader.LosslessUpgrader;

          const user = yield* store.upsertUser({
            username: "danie",
            displayName: "Daniel",
            role: "admin",
          });

          const odCoverHash = "odcoverhash1234567890abcd";
          yield* store.upsertCover({
            hash: odCoverHash,
            mimeType: "image/png",
            data: coverBytes,
            sizeBytes: coverBytes.byteLength,
          });

          const odId = TrackId.make("od_1803623779");
          yield* store.upsertTrack({
            track: Track.make({
              id: odId,
              title: "Die for you",
              artist: "Isabel van Gelder",
              artists: ["Isabel van Gelder"],
              album: "Minor Details",
              durationMs: 209_000,
              sizeBytes: 0,
              bitrateKbps: 160,
              codec: "opus",
              hasLyrics: true,
              coverHash: odCoverHash,
              updatedAtMs: 1_700_000_000_000,
            }),
            filePath: "youtube://dQw4w9WgXcQ",
            mtimeMs: 1_700_000_000_000,
          });
          yield* store.setFavorite(user.id, odId, true);

          const result = yield* upgrader.sweepSavedOnDemand(5);
          expect(result).toEqual({ checked: 1, upgraded: 1 });
          expect(coverRequests).toBe(1);

          const favIds = yield* store.listFavorites(user.id);
          expect(favIds).toHaveLength(1);
          const upgradedTrack = yield* store.getTrack(favIds[0]!);
          expect(Option.isSome(upgradedTrack)).toBe(true);
          if (Option.isSome(upgradedTrack)) {
            expect(upgradedTrack.value.codec).toBe("flac");
            expect(upgradedTrack.value.coverHash).toBeDefined();
            const storedCover = yield* store.getCover(upgradedTrack.value.coverHash!);
            expect(Option.isSome(storedCover)).toBe(true);
          }
        }).pipe(Effect.provide(layer));
      }),
  );
});

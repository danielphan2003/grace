// @effect-diagnostics nodeBuiltinImport:off -- spawns loopback mock HTTP servers to verify LosslessUpgrader sweep end-to-end.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as LibraryStore from "../library/LibraryStore.ts";
import { FIXTURES_TRACKS_DIR, makeTestServicesLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import { embedFlacCoverInFile } from "./FlacCoverEmbed.ts";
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

describe("@grace/server/acquisition/LosslessUpgrader", () => {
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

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
});

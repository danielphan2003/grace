// @effect-diagnostics nodeBuiltinImport:off -- spawns loopback mock HTTP servers to verify LosslessUpgrader sweep end-to-end.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Track, TrackId } from "@grace/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as LibraryStore from "../library/LibraryStore.ts";
import { improvesQuality, inspectAudio } from "../scanner/AudioQuality.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import {
  closeLoopbackServer,
  FIXTURES_TRACKS_DIR,
  makeTestServicesLayer,
  serverUrl,
  startLoopbackServer,
} from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import { embedFlacCoverInFile } from "./FlacCoverEmbed.ts";
import { upgradeLibraryAudio } from "./LibraryImporter.ts";
import * as LosslessUpgrader from "./LosslessUpgrader.ts";

const startAcquisitionFixture = (options: {
  readonly peer: string;
  readonly transferId: number;
  readonly remoteFilename: string;
  readonly directory: string;
  readonly size: number;
  readonly bitRate: number;
  readonly length: number;
  readonly endedAt: string;
}): Promise<NodeHttp.Server> =>
  startLoopbackServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/soulseek/transfers") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            username: options.peer,
            directories: [
              {
                directory: options.directory,
                files: [
                  {
                    id: String(options.transferId),
                    direction: "Download",
                    username: options.peer,
                    filename: options.remoteFilename,
                    state: "Completed",
                    size: options.size,
                    bytesTransferred: options.size,
                    bitRate: options.bitRate,
                    length: options.length,
                    endedAt: options.endedAt,
                  },
                ],
              },
            ],
          },
        ]),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === `/soulseek/transfers/${options.transferId}`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: options.transferId,
          peer_username: options.peer,
          filename: options.remoteFilename,
          status: "succeeded",
          size: options.size,
          bytes_transferred: options.size,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

interface CoverFixtureBody {
  readonly relativePath: string;
  readonly mimeType: string;
  readonly dataBase64: string;
}

interface CoverFixtureResult {
  readonly status: string;
  readonly relativePath: string;
}

const startImporterFixture = (
  musicDir: string,
  importedRelativePath: string,
  fixtureFile: string,
  onCover?: (body: CoverFixtureBody) => Promise<CoverFixtureResult>,
): Promise<NodeHttp.Server> =>
  startLoopbackServer((req, res) => {
    if (req.method === "POST" && req.url === "/import") {
      const dest = NodePath.join(musicDir, importedRelativePath);
      void NodeFSP.mkdir(NodePath.dirname(dest), { recursive: true })
        .then(() => NodeFSP.copyFile(NodePath.join(FIXTURES_TRACKS_DIR, fixtureFile), dest))
        .then(() => {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "imported", relativePath: importedRelativePath }));
        })
        .catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "import fixture failed" }));
          } else {
            res.destroy();
          }
        });
      return;
    }
    if (req.method === "POST" && req.url === "/cover" && onCover !== undefined) {
      const chunks: Array<Uint8Array> = [];
      req.on("data", (c: Uint8Array) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CoverFixtureBody;
        void onCover(body)
          .then((result) => {
            res.writeHead(result.status === "embedded" ? 201 : 200, {
              "content-type": "application/json",
            });
            res.end(JSON.stringify(result));
          })
          .catch(() => {
            if (!res.headersSent) {
              res.writeHead(500, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "cover fixture failed" }));
            } else {
              res.destroy();
            }
          });
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

interface ScannerCalls {
  scanNow: number;
  readonly scanPaths: Array<Array<string>>;
}

const makeSpyScannerServicesLayer = (
  options: Parameters<typeof makeTestServicesLayer>[0],
  calls: ScannerCalls,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const ctx = yield* Layer.build(makeTestServicesLayer(options));
      const realScanner = Context.get(ctx, LibraryScanner.LibraryScanner);
      const spyScanner = LibraryScanner.LibraryScanner.of({
        ...realScanner,
        scanNow: () =>
          Effect.suspend(() => {
            calls.scanNow += 1;
            return realScanner.scanNow();
          }),
        scanPaths: (relativePaths) =>
          Effect.suspend(() => {
            calls.scanPaths.push([...relativePaths]);
            return realScanner.scanPaths(relativePaths);
          }),
      });
      return LosslessUpgrader.layer.pipe(
        Layer.provideMerge(
          Layer.succeedContext(Context.add(ctx, LibraryScanner.LibraryScanner, spyScanner)),
        ),
      );
    }),
  );

interface AlbumUpgradeRequestBody {
  readonly peerUsername: string;
  readonly filename: string;
  readonly relativePath: string;
}

const albumUpgradeQuality = {
  codec: "flac",
  bitrateKbps: 1000,
  score: 1_160_441,
  lossless: true,
} as const;

const startAlbumUpgradeServer = (options: {
  readonly filesForQuery: (query: string) => ReadonlyArray<{ readonly filename: string }>;
  readonly onUpgrade: (body: AlbumUpgradeRequestBody) => Response | Promise<Response>;
}) => {
  const searchIds = new Map<string, string>();
  let nextTransferId = 1;
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/soulseek/searches") {
        const body = (await req.json()) as { readonly query: string };
        const id = `search-${searchIds.size + 1}`;
        searchIds.set(id, body.query);
        return Response.json({ id });
      }
      if (req.method === "GET" && url.pathname.startsWith("/soulseek/searches/")) {
        const id = decodeURIComponent(url.pathname.slice("/soulseek/searches/".length));
        const files = options.filesForQuery(searchIds.get(id) ?? "");
        return Response.json({
          isComplete: true,
          responses: files.length > 0 ? [{ username: "peer", hasFreeUploadSlot: true, files }] : [],
        });
      }
      if (req.method === "POST" && url.pathname === "/soulseek/transfers") {
        nextTransferId += 1;
        return Response.json({
          id: nextTransferId,
          status: "completed",
          bytesTransferred: 39000,
          startedAt: 1_700_000_000,
          endedAt: 1_700_000_002,
        });
      }
      if (req.method === "GET" && url.pathname.startsWith("/soulseek/transfers/")) {
        return Response.json({ status: "succeeded" });
      }
      if (req.method === "POST" && url.pathname === "/upgrade") {
        const body = (await req.json()) as AlbumUpgradeRequestBody;
        return options.onUpgrade(body);
      }
      return Response.json({});
    },
  });
};

const seedAlbumTrack = (input: {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly filePath: string;
  readonly updatedAtMs: number;
}) =>
  Effect.gen(function* () {
    const store = yield* LibraryStore.LibraryStore;
    yield* store.upsertTrack({
      track: Track.make({
        id: TrackId.make(input.id),
        title: input.title,
        artist: input.artist,
        artists: [input.artist],
        album: input.album,
        durationMs: 2000,
        sizeBytes: 100,
        codec: "mp3",
        hasLyrics: false,
        updatedAtMs: input.updatedAtMs,
      }),
      filePath: input.filePath,
    });
  });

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

  it.live(
    "targeted album sweep batches ready original and imported paths across albums in one scanPaths call",
    () =>
      Effect.gen(function* () {
        const roots = yield* upgradeRoots;
        const tracks = [
          {
            id: "trk_alpha_first",
            title: "01 First",
            artist: "Artist",
            album: "Alpha",
            filePath: "Artist/Alpha/01 First.mp3",
            updatedAtMs: 100,
          },
          {
            id: "trk_alpha_second",
            title: "02 Second",
            artist: "Artist",
            album: "Alpha",
            filePath: "Artist/Alpha/02 Second.mp3",
            updatedAtMs: 200,
          },
          {
            id: "trk_beta_other",
            title: "01 Other",
            artist: "Artist",
            album: "Beta",
            filePath: "Artist/Beta/01 Other.mp3",
            updatedAtMs: 300,
          },
        ] as const;
        yield* Effect.promise(async () => {
          for (const track of tracks) {
            const target = NodePath.join(roots.musicDir, track.filePath);
            await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
            await NodeFSP.writeFile(target, mp3Frames(128));
          }
        });
        const calls: ScannerCalls = { scanNow: 0, scanPaths: [] };
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            startAlbumUpgradeServer({
              filesForQuery: (query) => {
                if (query === "Artist Alpha") {
                  return [
                    { filename: "Artist/Alpha/01 First.flac" },
                    { filename: "Artist/Alpha/02 Second.flac" },
                  ];
                }
                if (query === "Artist Beta") {
                  return [{ filename: "Artist/Beta/01 Other.flac" }];
                }
                return [];
              },
              onUpgrade: async (body) => {
                const nextPath = body.relativePath.replace(/\.mp3$/u, ".flac");
                await NodeFSP.rm(NodePath.join(roots.musicDir, body.relativePath), { force: true });
                await NodeFSP.copyFile(
                  NodePath.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac"),
                  NodePath.join(roots.musicDir, nextPath),
                );
                return Response.json(
                  {
                    status: "upgraded",
                    relativePath: nextPath,
                    quality: albumUpgradeQuality,
                  },
                  { status: 201 },
                );
              },
            }),
          ),
          (srv) => Effect.promise(() => srv.stop(true)),
        );
        const url = Option.some(server.url.href);
        yield* Effect.gen(function* () {
          const upgrader = yield* LosslessUpgrader.LosslessUpgrader;
          for (const track of tracks) {
            yield* seedAlbumTrack(track);
          }
          expect(yield* upgrader.sweepLibraryAlbums(2)).toEqual({ checked: 2, upgraded: 3 });
          expect(calls.scanNow).toBe(0);
          expect(calls.scanPaths).toHaveLength(1);
          expect(calls.scanPaths[0]).toHaveLength(6);
          expect(new Set(calls.scanPaths[0])).toEqual(
            new Set([
              "Artist/Alpha/01 First.mp3",
              "Artist/Alpha/01 First.flac",
              "Artist/Alpha/02 Second.mp3",
              "Artist/Alpha/02 Second.flac",
              "Artist/Beta/01 Other.mp3",
              "Artist/Beta/01 Other.flac",
            ]),
          );
        }).pipe(
          Effect.provide(
            makeSpyScannerServicesLayer(
              {
                musicDir: roots.musicDir,
                acquisitionUrl: url,
                importUrl: url,
                watchMusicDir: false,
              },
              calls,
            ),
          ),
          Effect.scoped,
        );
      }),
  );

  it.live(
    "extension-changing FLAC upgrade removes the original path and indexes the new path without scanNow",
    () =>
      Effect.gen(function* () {
        const roots = yield* upgradeRoots;
        const oldPath = "Artist/Album/01 Song.mp3";
        const newPath = "Artist/Album/01 Song.flac";
        yield* Effect.promise(async () => {
          const target = NodePath.join(roots.musicDir, oldPath);
          await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
          await NodeFSP.writeFile(target, mp3Frames(128));
        });
        const calls: ScannerCalls = { scanNow: 0, scanPaths: [] };
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            startAlbumUpgradeServer({
              filesForQuery: (query) =>
                query === "Artist Album" ? [{ filename: "Artist/Album/01 Song.flac" }] : [],
              onUpgrade: async (body) => {
                await NodeFSP.rm(NodePath.join(roots.musicDir, body.relativePath), { force: true });
                await NodeFSP.copyFile(
                  NodePath.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac"),
                  NodePath.join(roots.musicDir, newPath),
                );
                return Response.json(
                  {
                    status: "upgraded",
                    relativePath: newPath,
                    quality: albumUpgradeQuality,
                  },
                  { status: 201 },
                );
              },
            }),
          ),
          (srv) => Effect.promise(() => srv.stop(true)),
        );
        const url = Option.some(server.url.href);
        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const upgrader = yield* LosslessUpgrader.LosslessUpgrader;
          yield* seedAlbumTrack({
            id: "trk_extension_change",
            title: "01 Song",
            artist: "Artist",
            album: "Album",
            filePath: oldPath,
            updatedAtMs: 100,
          });
          expect(yield* upgrader.sweepLibraryAlbums()).toEqual({ checked: 1, upgraded: 1 });
          expect(calls.scanNow).toBe(0);
          expect(calls.scanPaths).toEqual([[oldPath, newPath]]);
          const index = yield* store.listTrackIndex();
          expect(index.map((entry) => entry.filePath)).toEqual([newPath]);
          const newTrack = Option.getOrThrow(yield* store.getTrack(index[0]!.id));
          expect(newTrack.codec).toBe("flac");
        }).pipe(
          Effect.provide(
            makeSpyScannerServicesLayer(
              { musicDir: roots.musicDir, acquisitionUrl: url, importUrl: url },
              calls,
            ),
          ),
          Effect.scoped,
        );
      }),
  );

  it.live("albums with no ready jobs do not scan the library", () =>
    Effect.gen(function* () {
      const roots = yield* upgradeRoots;
      const calls: ScannerCalls = { scanNow: 0, scanPaths: [] };
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          startAlbumUpgradeServer({
            filesForQuery: () => [],
            onUpgrade: () => Response.json({ status: "rejected" }, { status: 422 }),
          }),
        ),
        (srv) => Effect.promise(() => srv.stop(true)),
      );
      const url = Option.some(server.url.href);
      yield* Effect.gen(function* () {
        const upgrader = yield* LosslessUpgrader.LosslessUpgrader;
        yield* seedAlbumTrack({
          id: "trk_no_ready",
          title: "01 Missing",
          artist: "Artist",
          album: "NoMatch",
          filePath: "Artist/NoMatch/01 Missing.mp3",
          updatedAtMs: 100,
        });
        expect(yield* upgrader.sweepLibraryAlbums()).toEqual({ checked: 1, upgraded: 0 });
        expect(calls.scanNow).toBe(0);
        expect(calls.scanPaths).toEqual([]);
      }).pipe(
        Effect.provide(
          makeSpyScannerServicesLayer(
            { musicDir: roots.musicDir, acquisitionUrl: url, importUrl: url },
            calls,
          ),
        ),
        Effect.scoped,
      );
    }),
  );

  it.live("falls back to scanNow when any ready job lacks an imported relativePath", () =>
    Effect.gen(function* () {
      const roots = yield* upgradeRoots;
      const calls: ScannerCalls = { scanNow: 0, scanPaths: [] };
      let upgradeRequests = 0;
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          startAlbumUpgradeServer({
            filesForQuery: (query) =>
              query === "Artist Album"
                ? [
                    { filename: "Artist/Album/01 First.flac" },
                    { filename: "Artist/Album/02 Second.flac" },
                  ]
                : [],
            onUpgrade: (body) => {
              upgradeRequests += 1;
              if (upgradeRequests === 1) {
                return Response.json(
                  {
                    status: "upgraded",
                    relativePath: body.relativePath,
                    quality: albumUpgradeQuality,
                  },
                  { status: 201 },
                );
              }
              return Response.json(
                { status: "upgraded", quality: albumUpgradeQuality },
                { status: 201 },
              );
            },
          }),
        ),
        (srv) => Effect.promise(() => srv.stop(true)),
      );
      const url = Option.some(server.url.href);
      yield* Effect.gen(function* () {
        const upgrader = yield* LosslessUpgrader.LosslessUpgrader;
        yield* seedAlbumTrack({
          id: "trk_fallback_first",
          title: "01 First",
          artist: "Artist",
          album: "Album",
          filePath: "Artist/Album/01 First.mp3",
          updatedAtMs: 100,
        });
        yield* seedAlbumTrack({
          id: "trk_fallback_second",
          title: "02 Second",
          artist: "Artist",
          album: "Album",
          filePath: "Artist/Album/02 Second.mp3",
          updatedAtMs: 200,
        });
        expect(yield* upgrader.sweepLibraryAlbums()).toEqual({ checked: 1, upgraded: 2 });
        expect(calls.scanNow).toBe(1);
        expect(calls.scanPaths).toEqual([]);
      }).pipe(
        Effect.provide(
          makeSpyScannerServicesLayer(
            { musicDir: roots.musicDir, acquisitionUrl: url, importUrl: url },
            calls,
          ),
        ),
        Effect.scoped,
      );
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
        bitrateKbps: 156,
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
              track: Track.make({
                ...file.track,
                artist: "Artist",
                artists: ["Artist"],
                album: "Album",
              }),
            });
          }
          yield* sql`INSERT INTO acquisition_peer_reputation(username,measured_bytes_per_sec,failure_count,last_seen_at)
          VALUES ('peer',1000,20,0)`;
          expect(yield* service.sweepLibraryAlbums()).toEqual({ checked: 1, upgraded: 2 });
          expect(searches).toEqual(["Artist Album"]);
          expect(downloads.filter((peer) => peer === "bad")).toHaveLength(2);
          expect(downloads.filter((peer) => peer === "peer")).toHaveLength(2);
          const [album] =
            yield* sql`SELECT status,attempt_count,best_quality_score FROM album_upgrade_state`;
          expect(album).toMatchObject({
            status: "upgraded",
            attempt_count: 1,
            best_quality_score: 1160441,
          });
          const peers = yield* Effect.promise(() => LosslessUpgrader.makePeerHistory(sql).load());
          expect(peers.get("bad")).toMatchObject({
            failure_count: 2,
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
            startAcquisitionFixture({
              peer: "Korveck",
              transferId: 299,
              remoteFilename,
              directory: "library\\Ashe\\Stop The Wedding!",
              size: 44_045_944,
              bitRate: 1779,
              length: 198,
              endedAt: "1797848588",
            }),
          ),
          (server) => Effect.promise(() => closeLoopbackServer(server)),
        );

        const importerServer = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startImporterFixture(musicDir, importedRelativePath, "01-grace-note.flac"),
          ),
          (server) => Effect.promise(() => closeLoopbackServer(server)),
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

          const upgradedTrack = Option.getOrThrow(yield* store.getTrack(favIds[0]!));
          expect(upgradedTrack.codec).toBe("flac");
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
            startAcquisitionFixture({
              peer: "PeerCover",
              transferId: 401,
              remoteFilename,
              directory: "library\\Isabel van Gelder",
              size: 39_158,
              bitRate: 1480,
              length: 209,
              endedAt: "1797854833",
            }),
          ),
          (server) => Effect.promise(() => closeLoopbackServer(server)),
        );

        const importerServer = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startImporterFixture(
              musicDir,
              importedRelativePath,
              "02-tau-ceti-dawn.flac",
              async (body) => {
                coverRequests += 1;
                const target = NodePath.join(musicDir, body.relativePath);
                const status = await embedFlacCoverInFile(target, {
                  mimeType: body.mimeType,
                  data: Buffer.from(body.dataBase64, "base64"),
                });
                return { status, relativePath: body.relativePath };
              },
            ),
          ),
          (server) => Effect.promise(() => closeLoopbackServer(server)),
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
          const upgradedTrack = Option.getOrThrow(yield* store.getTrack(favIds[0]!));
          expect(upgradedTrack.codec).toBe("flac");
          expect(upgradedTrack.coverHash).toBeDefined();
          const storedCover = Option.getOrThrow(yield* store.getCover(upgradedTrack.coverHash!));
          expect(storedCover.hash).toBe(upgradedTrack.coverHash!);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live(
    "reconciles saved od_* solo-credit tracks into existing library FLACs without hitting Soulseek and preserves distinct versions",
    () =>
      Effect.gen(function* () {
        let soulseekRequests = 0;
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch() {
                soulseekRequests += 1;
                return Response.json({ isComplete: true, results: [] });
              },
            }),
          ),
          (srv) => Effect.promise(() => srv.stop(true)),
        );
        const url = Option.some(server.url.href);

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const sql = yield* SqlClient.SqlClient;
          const upgrader = yield* LosslessUpgrader.LosslessUpgrader;
          const user = yield* store.upsertUser({
            username: "danie",
            displayName: "Daniel",
            role: "admin",
          });

          const flacId = TrackId.make("trk_sugarcoat_flac");
          const odSoloId = TrackId.make("od_yt_Tc0cvOLYsus");
          const odAcousticId = TrackId.make("od_yt_Ac0ust1c001");

          yield* store.upsertTrack({
            track: Track.make({
              id: flacId,
              title: "Sugarcoat",
              artist: "KISS OF LIFE",
              artists: ["KISS OF LIFE"],
              album: "KISS OF LIFE",
              durationMs: 180_893,
              sizeBytes: 24_000_000,
              bitrateKbps: 1024,
              codec: "flac",
              hasLyrics: true,
              updatedAtMs: 1_700_000_000_000,
            }),
            filePath: "KISS OF LIFE/KISS OF LIFE/03 Sugarcoat.flac",
          });
          yield* store.upsertTrack({
            track: Track.make({
              id: odSoloId,
              title: "Sugarcoat (NATTY Solo)",
              artist: "KISS OF LIFE",
              artists: ["KISS OF LIFE"],
              album: "KISS OF LIFE",
              durationMs: 180_000,
              sizeBytes: 0,
              bitrateKbps: 160,
              codec: "opus",
              hasLyrics: true,
              updatedAtMs: 1_700_000_000_000,
            }),
            filePath: "youtube://Tc0cvOLYsus",
          });
          yield* store.upsertTrack({
            track: Track.make({
              id: odAcousticId,
              title: "Sugarcoat (Acoustic)",
              artist: "KISS OF LIFE",
              artists: ["KISS OF LIFE"],
              album: "KISS OF LIFE",
              durationMs: 180_500,
              sizeBytes: 0,
              bitrateKbps: 160,
              codec: "opus",
              hasLyrics: true,
              updatedAtMs: 1_700_000_000_000,
            }),
            filePath: "youtube://Ac0ust1c001",
          });

          yield* store.setFavorite(user.id, odSoloId, true);
          yield* store.setFavorite(user.id, odAcousticId, true);
          yield* sql`INSERT INTO server_meta (key, value) VALUES (${"playlists:" + user.id}, ${JSON.stringify([{ name: "K-Pop", trackIds: [odSoloId, odAcousticId] }])})`;

          const reconciled = yield* upgrader.reconcileSavedOnDemandMatches();
          expect(reconciled).toEqual({ checked: 2, merged: 1 });
          expect(soulseekRequests).toBe(0);

          expect(Option.isNone(yield* store.getTrack(odSoloId))).toBe(true);
          expect(Option.isSome(yield* store.getTrack(odAcousticId))).toBe(true);
          expect(yield* store.listFavorites(user.id)).toEqual(
            expect.arrayContaining([flacId, odAcousticId]),
          );
          expect(yield* store.listFavorites(user.id)).not.toContain(odSoloId);
          expect((yield* store.listPlaylists(user.id))[0]?.trackIds).toEqual([
            flacId,
            odAcousticId,
          ]);
        }).pipe(Effect.provide(makeTestServicesLayer({ acquisitionUrl: url, importUrl: url })));
      }),
  );

  it.live(
    "migrates favorites and removes virtual od_* track when on-demand upgrade hits an existing library match",
    () =>
      Effect.gen(function* () {
        let soulseekRequests = 0;
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch() {
                soulseekRequests += 1;
                return Response.json({ isComplete: true, results: [] });
              },
            }),
          ),
          (srv) => Effect.promise(() => srv.stop(true)),
        );
        const url = Option.some(server.url.href);

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const upgrader = yield* LosslessUpgrader.LosslessUpgrader;
          const user = yield* store.upsertUser({
            username: "danie",
            displayName: "Daniel",
            role: "admin",
          });

          const flacId = TrackId.make("trk_sugarcoat_existing");
          const odSoloId = TrackId.make("od_yt_Tc0cvOLYsus");
          yield* store.upsertTrack({
            track: Track.make({
              id: flacId,
              title: "Sugarcoat",
              artist: "KISS OF LIFE",
              artists: ["KISS OF LIFE"],
              album: "KISS OF LIFE",
              durationMs: 180_893,
              sizeBytes: 24_000_000,
              bitrateKbps: 1024,
              codec: "flac",
              hasLyrics: true,
              updatedAtMs: 1_700_000_000_000,
            }),
            filePath: "KISS OF LIFE/KISS OF LIFE/03 Sugarcoat.flac",
          });
          yield* store.upsertTrack({
            track: Track.make({
              id: odSoloId,
              title: "Sugarcoat (NATTY Solo)",
              artist: "KISS OF LIFE",
              artists: ["KISS OF LIFE"],
              album: "KISS OF LIFE",
              durationMs: 180_000,
              sizeBytes: 0,
              bitrateKbps: 160,
              codec: "opus",
              hasLyrics: true,
              updatedAtMs: 1_700_000_000_000,
            }),
            filePath: "youtube://Tc0cvOLYsus",
          });
          yield* store.setFavorite(user.id, odSoloId, true);

          const enqueued = yield* upgrader.enqueueSavedTrack(
            Option.getOrThrow(yield* store.getTrack(odSoloId)),
          );
          expect(enqueued).toBe(true);
          yield* upgrader.drain;

          expect(soulseekRequests).toBe(0);
          expect(Option.isNone(yield* store.getTrack(odSoloId))).toBe(true);
          expect(yield* store.listFavorites(user.id)).toEqual([flacId]);
        }).pipe(Effect.provide(makeTestServicesLayer({ acquisitionUrl: url, importUrl: url })));
      }),
  );

  it.effect("computes capped exponential backoff for no_match and failed track upgrades", () =>
    Effect.sync(() => {
      const hour = 60 * 60_000;
      const day = 24 * hour;
      expect(LosslessUpgrader.computeTrackUpgradeRetryCooldownMs("no_match", 1)).toBe(6 * hour);
      expect(LosslessUpgrader.computeTrackUpgradeRetryCooldownMs("no_match", 2)).toBe(12 * hour);
      expect(LosslessUpgrader.computeTrackUpgradeRetryCooldownMs("no_match", 3)).toBe(24 * hour);
      expect(LosslessUpgrader.computeTrackUpgradeRetryCooldownMs("no_match", 10)).toBe(7 * day);

      expect(LosslessUpgrader.computeTrackUpgradeRetryCooldownMs("failed", 1)).toBe(1 * hour);
      expect(LosslessUpgrader.computeTrackUpgradeRetryCooldownMs("failed", 2)).toBe(2 * hour);
      expect(LosslessUpgrader.computeTrackUpgradeRetryCooldownMs("failed", 3)).toBe(4 * hour);
      expect(LosslessUpgrader.computeTrackUpgradeRetryCooldownMs("failed", 10)).toBe(24 * hour);
    }),
  );

  it.live(
    "prioritizes favorites then recent plays and persists track_upgrade_state across restarts",
    () =>
      Effect.gen(function* () {
        const searchedQueries: Array<string> = [];
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              async fetch(req) {
                if (req.method === "POST") {
                  const body = (await req.json()) as { readonly query?: string };
                  if (body.query) searchedQueries.push(body.query);
                  return Response.json({ id: `s-${searchedQueries.length}` });
                }
                return Response.json({ isComplete: true, results: [] });
              },
            }),
          ),
          (srv) => Effect.promise(() => srv.stop(true)),
        );
        const url = Option.some(server.url.href);

        yield* Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          const sql = yield* SqlClient.SqlClient;
          const upgrader = yield* LosslessUpgrader.LosslessUpgrader;

          const user = yield* store.upsertUser({
            username: "danie",
            displayName: "Daniel",
            role: "admin",
          });

          const backlogId = TrackId.make("od_001_backlog");
          const recentId = TrackId.make("od_002_recent");
          const favoriteId = TrackId.make("od_003_favorite");

          for (const [id, title] of [
            [backlogId, "Alpha Backlog Song"],
            [recentId, "Beta Recent Song"],
            [favoriteId, "Gamma Favorite Song"],
          ] as const) {
            yield* store.upsertTrack({
              track: Track.make({
                id,
                title,
                artist: "Test Artist",
                artists: ["Test Artist"],
                album: "Test Album",
                durationMs: 180_000,
                sizeBytes: 0,
                bitrateKbps: 160,
                codec: "opus",
                hasLyrics: false,
                updatedAtMs: 1_700_000_000_000,
              }),
              filePath: `youtube://${id}`,
            });
          }

          yield* store.setFavorite(user.id, favoriteId, true);
          yield* sql`
            INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at_ms)
            VALUES (${user.id}, ${recentId}, 'Beta Recent Song', 'Test Artist', 'Test Album', 180000, 1750000000000)
          `;

          const firstSweep = yield* upgrader.sweepSavedOnDemand(2);
          expect(firstSweep).toEqual({ checked: 2, upgraded: 0 });

          // Favorite must be checked first, then recent play; backlog stays unattempted.
          expect(searchedQueries[0]).toContain("Gamma Favorite Song");
          expect(searchedQueries.some((q) => q.includes("Beta Recent Song"))).toBe(true);
          expect(searchedQueries.some((q) => q.includes("Alpha Backlog Song"))).toBe(false);

          const states = yield* sql<{
            readonly track_id: string;
            readonly status: string;
            readonly attempt_count: number;
            readonly last_attempted_at: number;
            readonly next_retry_at: number;
          }>`
            SELECT track_id, status, attempt_count, last_attempted_at, next_retry_at
            FROM track_upgrade_state
            ORDER BY track_id ASC
          `;
          expect(states).toHaveLength(2);
          expect(states.map((s) => s.track_id)).toEqual([recentId, favoriteId]);
          expect(states.every((s) => s.status === "no_match" && s.attempt_count === 1)).toBe(true);
          expect(
            states.every((s) => s.next_retry_at - s.last_attempted_at === 6 * 60 * 60_000),
          ).toBe(true);

          // Simulate a service restart by constructing a fresh LosslessUpgrader layer
          // (empty in-memory cooldown map) against the same persisted SQLite database.
          searchedQueries.length = 0;
          yield* Effect.gen(function* () {
            const restartedUpgrader = yield* LosslessUpgrader.LosslessUpgrader;
            const secondSweep = yield* restartedUpgrader.sweepSavedOnDemand(2);
            expect(secondSweep).toEqual({ checked: 1, upgraded: 0 });
            expect(searchedQueries.length).toBeGreaterThan(0);
            expect(searchedQueries.every((q) => q.includes("Alpha Backlog Song"))).toBe(true);
          }).pipe(Effect.provide(LosslessUpgrader.layer));
        }).pipe(Effect.provide(makeTestServicesLayer({ acquisitionUrl: url, importUrl: url })));
      }),
  );

  it.effect("reconcileSavedOnDemandMatches returns immediately when no virtual tracks exist", () =>
    Effect.gen(function* () {
      const store = yield* LibraryStore.LibraryStore;
      const upgrader = yield* LosslessUpgrader.LosslessUpgrader;
      yield* store.upsertTrack({
        track: Track.make({
          id: TrackId.make("trk_local_only"),
          title: "Local Track",
          artist: "Local Artist",
          album: "Local Album",
          durationMs: 180_000,
          sizeBytes: 12_000_000,
          codec: "flac",
          hasLyrics: false,
          updatedAtMs: 1_700_000_000_000,
        }),
        filePath: "Local Artist/Local Album/01 Local Track.flac",
      });
      const result = yield* upgrader.reconcileSavedOnDemandMatches();
      expect(result).toEqual({ checked: 0, merged: 0 });
    }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "sweepSavedOnDemand CTE query preserves exact ordering parity with full GROUP BY subqueries",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const user = yield* store.upsertUser({
          username: "danie",
          displayName: "Daniel",
          role: "admin",
        });

        const seedTracks = [
          { id: "od_fav_played_new", updatedAt: 100 },
          { id: "od_fav_played_old", updatedAt: 500 },
          { id: "od_fav_unplayed_a", updatedAt: 300 },
          { id: "od_fav_unplayed_b", updatedAt: 300 },
          { id: "od_fav_retried", updatedAt: 400 },
          { id: "od_unfav_played", updatedAt: 200 },
          { id: "od_unfav_unplayed_new", updatedAt: 900 },
          { id: "od_unfav_unplayed_old", updatedAt: 100 },
          { id: "od_upgraded", updatedAt: 999 },
          { id: "od_backoff", updatedAt: 999 },
        ] as const;

        for (const t of seedTracks) {
          yield* store.upsertTrack({
            track: Track.make({
              id: TrackId.make(t.id),
              title: t.id,
              artist: "Artist",
              album: "Album",
              durationMs: 180_000,
              sizeBytes: 0,
              codec: "opus",
              hasLyrics: false,
              updatedAtMs: t.updatedAt,
            }),
            filePath: `youtube://${t.id}`,
          });
        }

        // Favorites
        yield* sql`
          INSERT INTO favorite_tracks (user_id, track_id, created_at_ms) VALUES
            (${user.id}, 'od_fav_played_new', 1000),
            (${user.id}, 'od_fav_played_old', 2000),
            (${user.id}, 'od_fav_unplayed_a', 3000),
            (${user.id}, 'od_fav_unplayed_b', 3000),
            (${user.id}, 'od_fav_retried', 4000)
        `;

        // Play events including NULL track_id rows
        yield* sql`
          INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at_ms) VALUES
            (${user.id}, NULL, 'Ghost', 'Ghost', 'Ghost', 0, 999999),
            (${user.id}, 'od_fav_played_new', 'T', 'A', 'Al', 180000, 5000),
            (${user.id}, 'od_fav_played_new', 'T', 'A', 'Al', 180000, 8000),
            (${user.id}, 'od_fav_played_old', 'T', 'A', 'Al', 180000, 4000),
            (${user.id}, 'od_unfav_played', 'T', 'A', 'Al', 180000, 9000)
        `;

        const now = 50_000;
        yield* sql`
          INSERT INTO track_upgrade_state (track_id, status, attempt_count, last_attempted_at, next_retry_at) VALUES
            ('od_fav_retried', 'no_match', 1, 10000, 40000),
            ('od_upgraded', 'upgraded', 1, 10000, 0),
            ('od_backoff', 'no_match', 1, 45000, 90000)
        `;

        const legacyRows = yield* sql<{ readonly id: string }>`
          SELECT t.id
          FROM tracks t
          LEFT JOIN track_upgrade_state s ON s.track_id = t.id
          LEFT JOIN (
            SELECT track_id, MAX(created_at_ms) AS fav_at
            FROM favorite_tracks
            GROUP BY track_id
          ) fav ON fav.track_id = t.id
          LEFT JOIN (
            SELECT track_id, MAX(played_at_ms) AS played_at
            FROM play_events
            WHERE track_id IS NOT NULL
            GROUP BY track_id
          ) played ON played.track_id = t.id
          WHERE t.id LIKE 'od_%'
            AND t.file_path LIKE 'youtube://%'
            AND (s.track_id IS NULL OR (s.status <> 'upgraded' AND s.next_retry_at <= ${now}))
          ORDER BY
            CASE WHEN fav.fav_at IS NOT NULL THEN 0 ELSE 1 END ASC,
            CASE WHEN played.played_at IS NOT NULL THEN 0 ELSE 1 END ASC,
            CASE WHEN s.track_id IS NULL THEN 0 ELSE 1 END ASC,
            COALESCE(played.played_at, 0) DESC,
            COALESCE(fav.fav_at, 0) DESC,
            COALESCE(s.last_attempted_at, 0) ASC,
            t.updated_at_ms DESC,
            t.id ASC
          LIMIT 25
        `;

        const newRows = yield* sql<{ readonly id: string }>`
          WITH candidates AS MATERIALIZED (
            SELECT
              t.id,
              t.updated_at_ms,
              s.track_id AS state_track_id,
              s.last_attempted_at,
              (SELECT MAX(f.created_at_ms) FROM favorite_tracks f WHERE f.track_id = t.id) AS fav_at,
              (SELECT MAX(pe.played_at_ms) FROM play_events pe WHERE pe.track_id = t.id AND pe.track_id IS NOT NULL) AS played_at
            FROM tracks t
            LEFT JOIN track_upgrade_state s ON s.track_id = t.id
            WHERE t.id LIKE 'od_%'
              AND t.file_path LIKE 'youtube://%'
              AND (s.track_id IS NULL OR (s.status <> 'upgraded' AND s.next_retry_at <= ${now}))
          )
          SELECT id
          FROM candidates
          ORDER BY
            CASE WHEN fav_at IS NOT NULL THEN 0 ELSE 1 END ASC,
            CASE WHEN played_at IS NOT NULL THEN 0 ELSE 1 END ASC,
            CASE WHEN state_track_id IS NULL THEN 0 ELSE 1 END ASC,
            COALESCE(played_at, 0) DESC,
            COALESCE(fav_at, 0) DESC,
            COALESCE(last_attempted_at, 0) ASC,
            updated_at_ms DESC,
            id ASC
          LIMIT 25
        `;

        expect(newRows.map((r) => r.id)).toEqual(legacyRows.map((r) => r.id));
        expect(newRows.map((r) => r.id)).toEqual([
          "od_fav_played_new",
          "od_fav_played_old",
          "od_fav_unplayed_a",
          "od_fav_unplayed_b",
          "od_fav_retried",
          "od_unfav_played",
          "od_unfav_unplayed_new",
          "od_unfav_unplayed_old",
        ]);
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "reconcileSavedOnDemandMatches preserves checked parity across zero local and non-matching local libraries",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const upgrader = yield* LosslessUpgrader.LosslessUpgrader;

        yield* store.upsertTrack({
          track: Track.make({
            id: TrackId.make("od_yt_only_virtual"),
            title: "Ghost Song",
            artist: "Ghost Artist",
            artists: ["Ghost Artist"],
            album: "Ghost Album",
            durationMs: 180_000,
            sizeBytes: 0,
            bitrateKbps: 160,
            codec: "opus",
            hasLyrics: false,
            updatedAtMs: 1_700_000_000_000,
          }),
          filePath: "youtube://ghost0001",
        });

        // Case 1: only virtual tracks exist, so artist matches itself in SELECT DISTINCT artist
        // but filtered local query returns 0 rows -> must still report checked: 0.
        expect(yield* upgrader.reconcileSavedOnDemandMatches()).toEqual({ checked: 0, merged: 0 });

        // Case 2: add a virtual track with empty/punctuation-only artist and still no local tracks.
        yield* store.upsertTrack({
          track: Track.make({
            id: TrackId.make("od_yt_blank_artist"),
            title: "Blank Artist Song",
            artist: "   ",
            artists: [],
            album: "Ghost Album",
            durationMs: 180_000,
            sizeBytes: 0,
            bitrateKbps: 160,
            codec: "opus",
            hasLyrics: false,
            updatedAtMs: 1_700_000_000_000,
          }),
          filePath: "youtube://blank0001",
        });
        expect(yield* upgrader.reconcileSavedOnDemandMatches()).toEqual({ checked: 0, merged: 0 });

        // Case 3: add an unrelated local track -> checked must now equal virtualRows.length (2).
        yield* store.upsertTrack({
          track: Track.make({
            id: TrackId.make("trk_unrelated_local"),
            title: "Completely Different",
            artist: "Unrelated Band",
            artists: ["Unrelated Band"],
            album: "Other Album",
            durationMs: 210_000,
            sizeBytes: 20_000_000,
            bitrateKbps: 1000,
            codec: "flac",
            hasLyrics: false,
            updatedAtMs: 1_700_000_000_000,
          }),
          filePath: "Unrelated Band/Other Album/01 Completely Different.flac",
        });
        expect(yield* upgrader.reconcileSavedOnDemandMatches()).toEqual({ checked: 2, merged: 0 });
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "reconcileSavedOnDemandMatches matches feat splits, CJK parenthetical aliases, and solo-credit fallbacks with alias prefilter",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const upgrader = yield* LosslessUpgrader.LosslessUpgrader;

        // Local tracks
        const featLocalId = TrackId.make("trk_feat_local");
        const cjkLocalId = TrackId.make("trk_cjk_local");
        const soloLocalId = TrackId.make("trk_solo_local");
        const noiseLocalId = TrackId.make("trk_noise_local");

        yield* store.upsertTrack({
          track: Track.make({
            id: featLocalId,
            title: "Night Drive",
            artist: "Lead Artist",
            artists: ["Lead Artist"],
            album: "Midnight",
            durationMs: 200_000,
            sizeBytes: 25_000_000,
            bitrateKbps: 1000,
            codec: "flac",
            hasLyrics: false,
            updatedAtMs: 1_700_000_000_000,
          }),
          filePath: "Lead Artist/Midnight/01 Night Drive.flac",
        });
        yield* store.upsertTrack({
          track: Track.make({
            id: cjkLocalId,
            title: "Qilixiang",
            artist: "周杰倫 (Jay Chou)",
            artists: ["周杰倫 (Jay Chou)"],
            album: "Common Jasmine Orange",
            durationMs: 240_000,
            sizeBytes: 28_000_000,
            bitrateKbps: 1000,
            codec: "flac",
            hasLyrics: false,
            updatedAtMs: 1_700_000_000_000,
          }),
          filePath: "Jay Chou/Common Jasmine Orange/01 Qilixiang.flac",
        });
        yield* store.upsertTrack({
          track: Track.make({
            id: soloLocalId,
            title: "Sugarcoat",
            artist: "KISS OF LIFE",
            artists: ["KISS OF LIFE"],
            album: "KISS OF LIFE",
            durationMs: 180_500,
            sizeBytes: 24_000_000,
            bitrateKbps: 1024,
            codec: "flac",
            hasLyrics: false,
            updatedAtMs: 1_700_000_000_000,
          }),
          filePath: "KISS OF LIFE/KISS OF LIFE/03 Sugarcoat.flac",
        });
        yield* store.upsertTrack({
          track: Track.make({
            id: noiseLocalId,
            title: "Unrelated Song",
            artist: "Some Other Artist",
            artists: ["Some Other Artist"],
            album: "Other",
            durationMs: 180_000,
            sizeBytes: 18_000_000,
            bitrateKbps: 900,
            codec: "flac",
            hasLyrics: false,
            updatedAtMs: 1_700_000_000_000,
          }),
          filePath: "Some Other Artist/Other/01 Unrelated Song.flac",
        });

        // Virtual tracks
        const odFeatId = TrackId.make("od_yt_feat0001");
        const odCjkId = TrackId.make("od_yt_cjk00001");
        const odSoloId = TrackId.make("od_yt_solo0001");
        const odMissId = TrackId.make("od_yt_miss0001");

        yield* store.upsertTrack({
          track: Track.make({
            id: odFeatId,
            title: "Night Drive",
            artist: "Lead Artist feat. Guest Vocal",
            artists: ["Lead Artist", "Guest Vocal"],
            album: "Midnight",
            durationMs: 200_200,
            sizeBytes: 0,
            bitrateKbps: 160,
            codec: "opus",
            hasLyrics: false,
            updatedAtMs: 1_700_000_000_000,
          }),
          filePath: "youtube://feat0001",
        });
        yield* store.upsertTrack({
          track: Track.make({
            id: odCjkId,
            title: "Qilixiang",
            artist: "Jay Chou",
            artists: ["Jay Chou"],
            album: "Common Jasmine Orange",
            durationMs: 240_100,
            sizeBytes: 0,
            bitrateKbps: 160,
            codec: "opus",
            hasLyrics: false,
            updatedAtMs: 1_700_000_000_000,
          }),
          filePath: "youtube://cjk00001",
        });
        yield* store.upsertTrack({
          track: Track.make({
            id: odSoloId,
            title: "Sugarcoat (NATTY Solo)",
            artist: "KISS OF LIFE",
            artists: ["KISS OF LIFE"],
            album: "KISS OF LIFE",
            durationMs: 180_000,
            sizeBytes: 0,
            bitrateKbps: 160,
            codec: "opus",
            hasLyrics: false,
            updatedAtMs: 1_700_000_000_000,
          }),
          filePath: "youtube://solo0001",
        });
        yield* store.upsertTrack({
          track: Track.make({
            id: odMissId,
            title: "Missing Track",
            artist: "Unknown Artist",
            artists: ["Unknown Artist"],
            album: "Unknown",
            durationMs: 190_000,
            sizeBytes: 0,
            bitrateKbps: 160,
            codec: "opus",
            hasLyrics: false,
            updatedAtMs: 1_700_000_000_000,
          }),
          filePath: "youtube://miss0001",
        });

        const result = yield* upgrader.reconcileSavedOnDemandMatches();
        expect(result).toEqual({ checked: 4, merged: 3 });

        expect(Option.isNone(yield* store.getTrack(odFeatId))).toBe(true);
        expect(Option.isNone(yield* store.getTrack(odCjkId))).toBe(true);
        expect(Option.isNone(yield* store.getTrack(odSoloId))).toBe(true);
        expect(Option.isSome(yield* store.getTrack(odMissId))).toBe(true);
        expect(Option.isSome(yield* store.getTrack(featLocalId))).toBe(true);
        expect(Option.isSome(yield* store.getTrack(cjkLocalId))).toBe(true);
        expect(Option.isSome(yield* store.getTrack(soloLocalId))).toBe(true);
        expect(Option.isSome(yield* store.getTrack(noiseLocalId))).toBe(true);
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "reconcileSavedOnDemandMatches chunks queries across more than 500 matching artists and preserves id sort tie-breaks",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const upgrader = yield* LosslessUpgrader.LosslessUpgrader;
        const store = yield* LibraryStore.LibraryStore;

        const user = yield* store.upsertUser({
          username: "danie",
          displayName: "Daniel",
          role: "admin",
        });

        const totalArtists = 520;
        for (let i = 0; i < totalArtists; i += 1) {
          const pad = String(i).padStart(3, "0");
          const artist = `Chunk Artist ${pad}`;
          yield* sql`
            INSERT INTO tracks (id, title, artist, album, duration_ms, size_bytes, codec, has_lyrics, file_path, updated_at_ms)
            VALUES (${`trk_chunk_${pad}`}, ${`Song ${pad}`}, ${artist}, ${`Album ${pad}`}, 180000, 10000000, 'flac', 0, ${`chunk/${pad}.flac`}, 1700000000000)
          `;
          yield* sql`
            INSERT INTO tracks (id, title, artist, album, duration_ms, size_bytes, codec, has_lyrics, file_path, updated_at_ms)
            VALUES (${`od_chunk_${pad}`}, ${`Song ${pad}`}, ${artist}, ${`Album ${pad}`}, 180000, 0, 'opus', 0, ${`youtube://chunk${pad}`}, 1700000000000)
          `;
        }

        // Add two identical-score local candidates for the same virtual track spanning different artist strings
        // so chunk ordering + JS sort must still pick trk_tie_a over trk_tie_b.
        yield* sql`
          INSERT INTO tracks (id, title, artist, album, duration_ms, size_bytes, codec, has_lyrics, file_path, updated_at_ms)
          VALUES ('trk_tie_b', 'Shared Title', 'Tie Artist', 'Tie Album', 200000, 10000000, 'flac', 0, 'tie/b.flac', 1700000000000)
        `;
        yield* sql`
          INSERT INTO tracks (id, title, artist, album, duration_ms, size_bytes, codec, has_lyrics, file_path, updated_at_ms)
          VALUES ('trk_tie_a', 'Shared Title', 'Tie Artist feat. Extra', 'Tie Album', 200000, 10000000, 'flac', 0, 'tie/a.flac', 1700000000000)
        `;
        const odTieId = TrackId.make("od_tie_match");
        yield* sql`
          INSERT INTO tracks (id, title, artist, album, duration_ms, size_bytes, codec, has_lyrics, file_path, updated_at_ms)
          VALUES (${odTieId}, 'Shared Title', 'Tie Artist', 'Tie Album', 200000, 0, 'opus', 0, 'youtube://tiematch', 1700000000000)
        `;
        yield* store.setFavorite(user.id, odTieId, true);

        const result = yield* upgrader.reconcileSavedOnDemandMatches();
        expect(result).toEqual({ checked: totalArtists + 1, merged: totalArtists + 1 });

        const favorites = yield* store.listFavorites(user.id);
        expect(favorites).toEqual([TrackId.make("trk_tie_a")]);
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );
});

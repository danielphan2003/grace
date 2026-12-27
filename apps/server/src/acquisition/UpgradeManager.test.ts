import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "bun:test";

import {
  extractTransfersList,
  flattenSoulseekPollPayload,
  rankSoulseekCandidates,
  type UpgradeJob,
  UpgradeManager,
  type UpgradeManagerTiming,
  type UpgradeRequest,
} from "./UpgradeManager.js";

const startStubServer = (
  handler: (req: Request) => Response | Promise<Response>,
): { readonly url: string; readonly close: () => void } => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: handler,
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    close: () => {
      server.stop(true);
    },
  };
};

const makeImportedTrack = (
  id: string,
  title: string,
  artist: string,
  album: string,
  durationMs: number,
  bitrateKbps: number,
  sizeBytes: number,
): Track => ({
  id: id as TrackId,
  title,
  artist,
  album,
  durationMs,
  codec: "flac",
  bitrateKbps,
  sizeBytes,
  hasLyrics: false,
  updatedAtMs: 1_700_000_000_000,
});

const runUpgradeJob = async (options: {
  readonly acq: { readonly url: string; readonly close: () => void };
  readonly importer: { readonly url: string; readonly close: () => void };
  readonly onImported: () => Promise<Track | null>;
  readonly timing: Omit<UpgradeManagerTiming, "onJobUpdated">;
  readonly request: UpgradeRequest;
  readonly onJobUpdated?: (job: UpgradeJob) => void;
}): Promise<UpgradeManager> => {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  try {
    const manager = new UpgradeManager(
      options.acq.url,
      options.importer.url,
      options.onImported,
      async () => null,
      {
        ...options.timing,
        onJobUpdated: (job) => {
          options.onJobUpdated?.(job);
          if (job.status === "ready" || job.status === "failed" || job.status === "no_match") {
            resolveDone();
          }
        },
      },
    );
    manager.start(options.request);
    await done;
    return manager;
  } finally {
    options.acq.close();
    options.importer.close();
  }
};

const makeDeferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const albumTracks = (
  titles: ReadonlyArray<string>,
  artist = "Artist",
  album = "Album",
): ReadonlyArray<{ readonly request: UpgradeRequest; readonly filePath: string }> =>
  titles.map((title, index) => ({
    filePath: `${artist}/${album}/${title}.mp3`,
    request: {
      trackId: `trk_${index}`,
      artist,
      album,
      title,
      durationMs: 200_000,
    },
  }));

const upgradedAlbumResponse = (body: { readonly relativePath: string }): Response =>
  Response.json(
    {
      status: "upgraded",
      relativePath: body.relativePath.replace(/\.mp3$/u, ".flac"),
      quality: { codec: "flac", bitrateKbps: 1000, score: 1000, lossless: true },
    },
    { status: 201 },
  );

const startAlbumStub = (options: {
  readonly titles: ReadonlyArray<string>;
  readonly remoteTitles?: ReadonlyArray<string>;
  readonly onUpgrade: (body: {
    readonly peerUsername: string;
    readonly filename: string;
    readonly relativePath: string;
    readonly title: string;
  }) => Response | Promise<Response>;
}) => {
  const searchQueries: Array<string> = [];
  let nextTransferId = 0;
  const server = startStubServer(async (req) => {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/soulseek/searches") {
      const body = (await req.json()) as { readonly query: string };
      searchQueries.push(body.query);
      return Response.json({ id: "album_search" });
    }
    if (req.method === "GET" && url.pathname === "/soulseek/searches/album_search") {
      return Response.json({
        isComplete: true,
        responses: [
          {
            username: "peer",
            hasFreeUploadSlot: true,
            files: (options.remoteTitles ?? options.titles).map((title) => ({
              filename: `Artist/Album/${title}.flac`,
              size: 30_000_000,
              bitrate: 1000,
              length: 200,
            })),
          },
        ],
      });
    }
    if (req.method === "POST" && url.pathname === "/soulseek/transfers") {
      const body = (await req.json()) as {
        readonly peerUsername: string;
        readonly filename: string;
      };
      nextTransferId += 1;
      return Response.json({
        id: nextTransferId,
        peer_username: body.peerUsername,
        filename: body.filename,
        status: "completed",
        size: 30_000_000,
        bytes_transferred: 30_000_000,
        started_at: 1_700_000_000,
        ended_at: 1_700_000_002,
      });
    }
    if (req.method === "GET" && url.pathname.startsWith("/soulseek/transfers/")) {
      return Response.json({ status: "succeeded" });
    }
    if (req.method === "POST" && url.pathname === "/upgrade") {
      const body = (await req.json()) as {
        readonly peerUsername: string;
        readonly filename: string;
        readonly relativePath: string;
      };
      const title = body.relativePath
        .split("/")
        .at(-1)!
        .replace(/\.mp3$/u, "");
      return options.onUpgrade({ ...body, title });
    }
    return Response.json({}, { status: 404 });
  });
  return { ...server, searchQueries };
};

describe("@grace/server/acquisition/UpgradeManager", () => {
  it("admits missing bitrates with no bonus and distinguishes queue length from a free slot", () => {
    const filename = "Artist/Album/Fire.mp3";
    const results = flattenSoulseekPollPayload({
      responses: [
        { username: "unknown", files: [{ filename }] },
        { username: "reported", files: [{ filename, bitRate: 64 }] },
        { username: "queued", queueLength: 1, files: [{ filename }] },
        { username: "free", hasFreeUploadSlot: true, files: [{ filename }] },
      ],
    });
    const ranked = rankSoulseekCandidates(results, "Artist", "Fire", 0);
    expect(ranked.map((c) => c.result.username)).toEqual(["reported", "free", "queued", "unknown"]);
    expect(ranked[0]!.score - ranked[3]!.score).toBe(64);
  });

  it("favors measured speed, penalizes repeated failures and filters cooling peers", () => {
    const history = {
      measured_bytes_per_sec: 2_000_000,
      success_count: 4,
      failure_count: 0,
      timeout_count: 0,
      cooldown_until: 0,
    };
    const peers = new Map([
      ["fast", history],
      ["slow", { ...history, measured_bytes_per_sec: 20_000 }],
      ["failing", { ...history, timeout_count: 5, failure_count: 8 }],
      ["cooling", { ...history, cooldown_until: Number.MAX_SAFE_INTEGER }],
    ]);
    const results = flattenSoulseekPollPayload({
      responses: ["fresh", "slow", "fast", "failing", "cooling"].map((username) => ({
        username,
        uploadSpeed: username === "fast" ? 1_000_000 : 10_000_000,
        files: [{ filename: "Artist/Fire.flac" }],
      })),
    });
    expect(results[0]?.uploadSpeed).toBe(10_000_000);
    const ranked = rankSoulseekCandidates(results, "Artist", "Fire", 0, { peers });
    expect(ranked.map((c) => c.result.username)).toEqual(["fast", "fresh", "failing", "slow"]);
  });

  it("rewards unique requested tracks in one album directory independent of duplicates", () => {
    const ranked = rankSoulseekCandidates(
      [
        { username: "split", filename: "Artist/Other/Fire.flac", hasFreeUploadSlot: true },
        { username: "split", filename: "Artist/Other/Fire.flac", hasFreeUploadSlot: true },
        { username: "split", filename: "Artist/Elsewhere/Water.flac" },
        { username: "full", filename: "Artist/Elements/01 Fire.flac" },
        { username: "full", filename: "Artist/Elements/02 Water.flac" },
        { username: "full", filename: "Artist/Elements/03 Wildfire.flac" },
        { username: "full", filename: "Artist/Elements/04 Ring of Fire.flac" },
      ],
      "Artist",
      "Fire",
      0,
      { album: "Elements", titles: ["Fire", "Water"] },
    );
    expect(ranked[0]?.result.username).toBe("full");
    expect(ranked).toHaveLength(3);
  });

  it("flattens nested slskR responses and prioritizes free-slot FLAC matches", () => {
    const flattened = flattenSoulseekPollPayload({
      responses: [
        {
          username: "busy_peer",
          hasFreeUploadSlot: false,
          files: [
            {
              filename: "@@music\\Zimmer90\\What Love Is\\01 - What Love Is.flac",
              size: 26_000_000,
              bitRate: 920,
              length: 230,
            },
          ],
        },
        {
          username: "free_peer",
          hasFreeUploadSlot: true,
          files: [
            {
              filename: "@@music\\Zimmer90\\What Love Is\\01 - What Love Is.flac",
              size: 26_000_000,
              bitRate: 920,
              length: 230,
            },
            {
              filename: "@@music\\Zimmer90\\What Love Is\\01 - What Love Is.mp3",
              size: 9_200_000,
              bitRate: 320,
              length: 230,
            },
          ],
        },
      ],
    });

    expect(flattened).toHaveLength(3);
    const ranked = rankSoulseekCandidates(flattened, "Zimmer90", "What Love Is", 230_000);
    expect(ranked[0]?.codec).toBe("flac");
    expect(ranked[0]?.result.username).toBe("free_peer");
    expect(ranked[1]?.result.username).toBe("busy_peer");
    expect(ranked[0]!.score).toBeGreaterThan(ranked[1]!.score);
  });

  it("records terminal failures and timeouts once per peer without retrying duplicates", async () => {
    const results = ["slow", "slow", "offline"].map((username) => ({
      username,
      filename: "Artist/Fire.flac",
    }));
    const outcomes: Array<string> = [];
    const server = startStubServer(async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/soulseek/searches") return Response.json({ id: "test" });
      if (path === "/soulseek/searches/test") return Response.json({ isComplete: true, results });
      if (req.method === "GET") return Response.json([]);
      const { peerUsername } = (await req.json()) as { peerUsername: string };
      return Response.json({
        id: peerUsername,
        status: peerUsername === "slow" ? "timed out" : "denied",
      });
    });
    try {
      const manager = new UpgradeManager(
        server.url,
        server.url,
        async () => null,
        async () => null,
        {
          peers: {
            load: async () => new Map(),
            record: async (name, outcome) => {
              outcomes.push(name + " " + outcome);
            },
          },
        },
      );
      const job = await manager.startAndWait({
        trackId: "od_fire",
        title: "Fire",
        artist: "Artist",
        album: "Album",
        durationMs: 2000,
      });
      expect(job.status).toBe("failed");
      expect(outcomes).toEqual(["slow timeout", "offline failure"]);
    } finally {
      server.close();
    }
  });

  it("reports download progress and adopts slskr auto-retried replacement transfers", async () => {
    let transferPolls = 0;
    const filename = "music\\Olivia Rodrigo\\the cure.flac";
    const acq = startStubServer((req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/soulseek/searches") {
        return Response.json({ id: "srch_1" });
      }
      if (req.method === "GET" && path === "/soulseek/searches/srch_1") {
        return Response.json({
          isComplete: true,
          responses: [
            {
              username: "peer_a",
              hasFreeUploadSlot: true,
              files: [{ filename, size: 30_000_000, bitRate: 940, length: 240 }],
            },
          ],
        });
      }
      if (req.method === "POST" && path === "/soulseek/transfers") {
        return Response.json({ id: 241, status: "queued" });
      }
      if (req.method === "GET" && path === "/soulseek/transfers/241") {
        transferPolls += 1;
        if (transferPolls === 1) {
          return Response.json({
            id: 241,
            status: "transferring",
            size: 30_000_000,
            bytes_transferred: 15_000_000,
          });
        }
        return Response.json({
          id: 241,
          status: "failed",
          size: 30_000_000,
          bytes_transferred: 15_000_000,
        });
      }
      if (req.method === "GET" && path === "/soulseek/transfers") {
        if (transferPolls < 2) {
          return Response.json([]);
        }
        return Response.json([
          {
            id: 261,
            peer_username: "peer_a",
            filename,
            status: "succeeded",
            size: 30_000_000,
            bytes_transferred: 30_000_000,
          },
        ]);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    });

    const importer = startStubServer((req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/import") {
        return Response.json({ relativePath: "Olivia Rodrigo/the cure.flac" });
      }
      return Response.json({}, { status: 404 });
    });

    const importedTrack = makeImportedTrack(
      "trk_imported",
      "the cure",
      "Olivia Rodrigo",
      "Album",
      240_000,
      940,
      30_000_000,
    );

    let sawHalfProgress = false;
    const manager = await runUpgradeJob({
      acq,
      importer,
      onImported: async () => importedTrack,
      timing: {
        searchPollMs: 1,
        transferPollMs: 1,
        stallZeroBytesTimeoutMs: 100,
        stallActiveTimeoutMs: 200,
        maxTransferDurationMs: 2_000,
      },
      request: {
        trackId: "od_cure",
        artist: "Olivia Rodrigo",
        title: "the cure",
        album: "Album",
        durationMs: 240_000,
      },
      onJobUpdated: (job) => {
        if (job.status === "downloading" && job.progress === 0.5) {
          sawHalfProgress = true;
        }
      },
    });

    const finalJob = manager.get("od_cure");
    expect(sawHalfProgress).toBe(true);
    expect(finalJob?.status).toBe("ready");
    expect(finalJob?.upgradedTrack?.id).toBe(importedTrack.id);
    expect(finalJob?.progress).toBe(1);
  });

  it("ignores unrelated peers and historical transfer IDs when looking for a replacement transfer", async () => {
    const acq = startStubServer((req) => {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/soulseek/searches") {
        return Response.json({ id: "srch-2" });
      }
      if (req.method === "GET" && url.pathname === "/soulseek/searches/srch-2") {
        return Response.json({
          isComplete: true,
          results: [
            {
              username: "peerA",
              filename: "@@music\\Artist\\01.flac",
              size: 20_000_000,
              bitrate: 900,
              length: 200,
              hasFreeUploadSlot: true,
            },
          ],
        });
      }
      if (req.method === "POST" && url.pathname === "/soulseek/transfers") {
        return Response.json({
          id: 500,
          peer_username: "peerA",
          filename: "@@music\\Artist\\01.flac",
          status: "queued",
          size: 20_000_000,
          bytes_transferred: 0,
        });
      }
      if (req.method === "GET" && url.pathname === "/soulseek/transfers/500") {
        return Response.json({
          id: 500,
          peer_username: "peerA",
          filename: "@@music\\Artist\\01.flac",
          status: "failed",
          size: 20_000_000,
          bytes_transferred: 0,
        });
      }
      if (req.method === "GET" && url.pathname === "/soulseek/transfers") {
        return Response.json([
          {
            // Different peer with same generic filename -> must be rejected.
            id: 510,
            peer_username: "otherPeer",
            filename: "@@other\\01.flac",
            status: "succeeded",
            size: 20_000_000,
            bytes_transferred: 20_000_000,
          },
          {
            // Same peer, but older historical transfer ID (400 <= 500) -> must be rejected.
            id: 400,
            peer_username: "peerA",
            filename: "@@music\\Artist\\01.flac",
            status: "succeeded",
            size: 20_000_000,
            bytes_transferred: 20_000_000,
          },
        ]);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    });

    let importerCalls = 0;
    const importer = startStubServer(() => {
      importerCalls += 1;
      return Response.json({ error: "should not import" }, { status: 500 });
    });

    const manager = await runUpgradeJob({
      acq,
      importer,
      onImported: async () => null,
      timing: {
        searchPollMs: 1,
        transferPollMs: 1,
        stallZeroBytesTimeoutMs: 50,
        stallActiveTimeoutMs: 100,
        maxTransferDurationMs: 1_000,
      },
      request: {
        trackId: "od_guard",
        artist: "Artist",
        title: "01",
        album: "Album",
        durationMs: 200_000,
      },
    });

    expect(manager.get("od_guard")?.status).toBe("failed");
    expect(importerCalls).toBe(0);
  });

  it("flattens nested slskR GET /api/v0/transfers payloads and ignores uploads", () => {
    const list = extractTransfersList([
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
                filename: "library\\Ashe\\Stop The Wedding!\\01 - Stop The Wedding!.flac",
                state: "Completed",
                size: 44_045_944,
                bytesTransferred: 44_045_944,
                bitRate: 1779,
                length: 198,
                enqueuedAt: "1797848396",
                startedAt: "1797848557",
                endedAt: "1797848588",
              },
              {
                id: "300",
                direction: "Upload",
                username: "Korveck",
                filename: "library\\Ashe\\Stop The Wedding!\\01 - Stop The Wedding!.flac",
                state: "Completed",
                size: 44_045_944,
                bytesTransferred: 44_045_944,
              },
            ],
          },
        ],
      },
    ]);

    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe("299");
    expect(list[0]?.peer_username).toBe("Korveck");
    expect(list[0]?.status).toBe("Completed");
    expect(list[0]?.bytes_transferred).toBe(44_045_944);
    expect(list[0]?.bitrate).toBe(1779);
    expect(list[0]?.updated_at).toBe("1797848588");
  });

  it("reuses an already-completed lossless transfer without starting a new Soulseek search", async () => {
    let searchesStarted = 0;
    let transferDetailChecked = false;
    let importedPeer = "";
    let importedFilename = "";
    const filename = "library\\Ashe\\Stop The Wedding!\\01 - Stop The Wedding!.flac";

    const acq = startStubServer((req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/soulseek/searches") {
        searchesStarted += 1;
        return Response.json({ id: "srch_unexpected" });
      }
      if (req.method === "GET" && path === "/soulseek/transfers") {
        return Response.json([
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
                    filename,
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
        ]);
      }
      if (req.method === "GET" && path === "/soulseek/transfers/299") {
        transferDetailChecked = true;
        return Response.json({
          id: 299,
          peer_username: "Korveck",
          filename,
          status: "succeeded",
          size: 44_045_944,
          bytes_transferred: 44_045_944,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    });

    const importer = startStubServer(async (req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/import") {
        const body = (await req.json()) as { peerUsername: string; filename: string };
        importedPeer = body.peerUsername;
        importedFilename = body.filename;
        return Response.json({
          relativePath: "Grace Inbox/Ashe/Stop The Wedding! [deadbeef01].flac",
        });
      }
      return Response.json({}, { status: 404 });
    });

    const importedTrack = makeImportedTrack(
      "trk_ashe_24bit",
      "Stop The Wedding!",
      "Ashe",
      "Stop The Wedding! - Single",
      198_000,
      1779,
      44_045_944,
    );

    const manager = await runUpgradeJob({
      acq,
      importer,
      onImported: async () => importedTrack,
      timing: {
        searchPollMs: 1,
        transferPollMs: 1,
        stallZeroBytesTimeoutMs: 25,
        stallActiveTimeoutMs: 100,
        maxTransferDurationMs: 1_000,
      },
      request: {
        trackId: "od_6795697687",
        artist: "Ashe",
        title: "Stop The Wedding!",
        album: "Stop The Wedding! - Single",
        durationMs: 198_000,
      },
    });

    expect(searchesStarted).toBe(0);
    expect(transferDetailChecked).toBe(true);
    expect(importedPeer).toBe("Korveck");
    expect(importedFilename).toBe(filename);
    expect(manager.get("od_6795697687")?.status).toBe("ready");
    expect(manager.get("od_6795697687")?.upgradedTrack?.id).toBe(importedTrack.id);
  });

  it("keeps watching queued peer #1 after staggering peer #2 and imports #1 when it completes", async () => {
    const startedPeers: Array<string> = [];
    let peer1PollsAfterPeer2 = 0;
    let importedPeer = "";

    const file1 = "Music\\Non-Album\\Ashe\\Stop the Wedding!.flac";
    const file2 = "library\\Ashe\\Stop The Wedding!\\01 - Stop The Wedding!.flac";

    const acq = startStubServer(async (req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/soulseek/transfers") {
        return Response.json([]);
      }
      if (req.method === "POST" && path === "/soulseek/searches") {
        return Response.json({ id: "srch_pool" });
      }
      if (req.method === "GET" && path === "/soulseek/searches/srch_pool") {
        return Response.json({
          isComplete: true,
          responses: [
            {
              username: "Jaydunn",
              hasFreeUploadSlot: true,
              files: [{ filename: file1, size: 25_348_784, bitRate: 1024, length: 198 }],
            },
            {
              username: "Korveck",
              hasFreeUploadSlot: false,
              files: [{ filename: file2, size: 44_045_944, bitRate: 1779, length: 198 }],
            },
          ],
        });
      }
      if (req.method === "POST" && path === "/soulseek/transfers") {
        const body = (await req.json()) as { peerUsername: string; filename: string };
        startedPeers.push(body.peerUsername);
        if (body.peerUsername === "Jaydunn") {
          return Response.json({
            id: 298,
            peer_username: "Jaydunn",
            filename: file1,
            status: "queued",
          });
        }
        return Response.json({
          id: 299,
          peer_username: "Korveck",
          filename: file2,
          status: "queued",
        });
      }
      if (req.method === "GET" && path === "/soulseek/transfers/298") {
        if (startedPeers.includes("Korveck")) {
          peer1PollsAfterPeer2 += 1;
          if (peer1PollsAfterPeer2 === 1) {
            return Response.json({
              id: 298,
              peer_username: "Jaydunn",
              filename: file1,
              status: "transferring",
              size: 25_348_784,
              bytes_transferred: 12_674_392,
            });
          }
          if (peer1PollsAfterPeer2 >= 2) {
            return Response.json({
              id: 298,
              peer_username: "Jaydunn",
              filename: file1,
              status: "succeeded",
              size: 25_348_784,
              bytes_transferred: 25_348_784,
            });
          }
        }
        return Response.json({
          id: 298,
          peer_username: "Jaydunn",
          filename: file1,
          status: "queued",
          size: 25_348_784,
          bytes_transferred: 0,
        });
      }
      if (req.method === "GET" && path === "/soulseek/transfers/299") {
        return Response.json({
          id: 299,
          peer_username: "Korveck",
          filename: file2,
          status: "queued",
          size: 44_045_944,
          bytes_transferred: 0,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    });

    const importer = startStubServer(async (req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/import") {
        const body = (await req.json()) as { peerUsername: string };
        importedPeer = body.peerUsername;
        return Response.json({
          relativePath: "Grace Inbox/Ashe/Stop The Wedding! [abc1234567].flac",
        });
      }
      return Response.json({}, { status: 404 });
    });

    const importedTrack = makeImportedTrack(
      "trk_jaydunn",
      "Stop The Wedding!",
      "Ashe",
      "Stop The Wedding! - Single",
      198_000,
      1024,
      25_348_784,
    );

    const manager = await runUpgradeJob({
      acq,
      importer,
      onImported: async () => importedTrack,
      timing: {
        searchPollMs: 1,
        transferPollMs: 2,
        stallZeroBytesTimeoutMs: 15,
        stallActiveTimeoutMs: 100,
        maxTransferDurationMs: 2_000,
      },
      request: {
        trackId: "od_pool_test",
        artist: "Ashe",
        title: "Stop The Wedding!",
        album: "Stop The Wedding! - Single",
        durationMs: 198_000,
      },
    });

    expect(startedPeers).toEqual(["Jaydunn", "Korveck"]);
    expect(importedPeer).toBe("Jaydunn");
    expect(manager.get("od_pool_test")?.status).toBe("ready");
    expect(manager.get("od_pool_test")?.upgradedTrack?.id).toBe(importedTrack.id);
  });

  it("matches unwanted Soulseek tokens on word boundaries so Discovery, Alive, and Demons are not rejected", () => {
    const discovery = rankSoulseekCandidates(
      [
        {
          username: "peer1",
          filename: "@@music\\Daft Punk\\Discovery\\01 One More Time.flac",
          size: 32_000_000,
          bitrate: 950,
          length: 320,
          hasFreeUploadSlot: true,
        },
        {
          username: "peer2",
          filename: "@@music\\Daft Punk\\One More Time (Cover).flac",
          size: 32_000_000,
          bitrate: 950,
          length: 320,
          hasFreeUploadSlot: true,
        },
      ],
      "Daft Punk",
      "One More Time",
      320_000,
      { album: "Discovery" },
    );
    expect(discovery.map((c) => c.result.username)).toEqual(["peer1"]);

    const demons = rankSoulseekCandidates(
      [
        {
          username: "peer3",
          filename: "@@music\\Imagine Dragons\\Night Visions\\04 Demons.flac",
          size: 24_000_000,
          bitrate: 900,
          length: 177,
          hasFreeUploadSlot: true,
        },
        {
          username: "peer4",
          filename: "@@music\\Imagine Dragons\\Demons (Demo).flac",
          size: 24_000_000,
          bitrate: 900,
          length: 177,
          hasFreeUploadSlot: true,
        },
      ],
      "Imagine Dragons",
      "Demons",
      177_000,
      { album: "Night Visions" },
    );
    expect(demons.map((c) => c.result.username)).toEqual(["peer3"]);

    const alive = rankSoulseekCandidates(
      [
        {
          username: "peer5",
          filename: "@@music\\Daft Punk\\Alive 2007\\01 Around the World.flac",
          size: 30_000_000,
          bitrate: 900,
          length: 240,
          hasFreeUploadSlot: true,
        },
        {
          username: "peer6",
          filename: "@@music\\Daft Punk\\Around the World (Live).flac",
          size: 30_000_000,
          bitrate: 900,
          length: 240,
          hasFreeUploadSlot: true,
        },
      ],
      "Daft Punk",
      "Around the World",
      240_000,
      { album: "Alive 2007" },
    );
    expect(alive.map((c) => c.result.username)).toEqual(["peer5"]);
  });

  it("passes album to findExistingLibraryMatch and invokes onExistingLibraryMatch before marking ready", async () => {
    const existingTrack = makeImportedTrack(
      "trk_sugarcoat",
      "Sugarcoat",
      "KISS OF LIFE",
      "KISS OF LIFE",
      180_893,
      980,
      24_000_000,
    );
    const seenArgs: Array<{
      readonly artist: string;
      readonly title: string;
      readonly durationMs: number;
      readonly album?: string;
    }> = [];
    const migratedCalls: Array<{ readonly targetId: string; readonly virtualId: string }> = [];

    const manager = new UpgradeManager(
      "http://127.0.0.1:9",
      "http://127.0.0.1:9",
      async () => {
        throw new Error("should not download when library match exists");
      },
      async (artist, title, durationMs, album) => {
        seenArgs.push({ artist, title, durationMs, ...(album !== undefined ? { album } : {}) });
        return existingTrack;
      },
      {
        onExistingLibraryMatch: async (matched, virtualTrackId) => {
          migratedCalls.push({ targetId: matched.id, virtualId: virtualTrackId });
          return matched;
        },
      },
    );

    const job = await manager.startAndWait({
      trackId: "od_yt_Tc0cvOLYsus",
      artist: "KISS OF LIFE",
      title: "Sugarcoat (NATTY Solo)",
      album: "KISS OF LIFE",
      durationMs: 180_000,
    });

    expect(seenArgs).toEqual([
      {
        artist: "KISS OF LIFE",
        title: "Sugarcoat (NATTY Solo)",
        durationMs: 180_000,
        album: "KISS OF LIFE",
      },
    ]);
    expect(migratedCalls).toEqual([{ targetId: "trk_sugarcoat", virtualId: "od_yt_Tc0cvOLYsus" }]);
    expect(job.status).toBe("ready");
    expect(job.upgradedTrack?.id).toBe(existingTrack.id);
  });

  it("uses adaptive backoff for fast-path search and transfer polling", async () => {
    let searchPolls = 0;
    let transferPolls = 0;
    const filename = "Artist/Album/01 Fire.flac";
    const acq = startStubServer((req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/soulseek/searches") {
        return Response.json({ id: "srch_fast" });
      }
      if (req.method === "GET" && path === "/soulseek/searches/srch_fast") {
        searchPolls += 1;
        if (searchPolls === 1) {
          return Response.json({ isComplete: false, results: [] });
        }
        return Response.json({
          isComplete: true,
          results: [
            {
              username: "peer_fast",
              filename,
              size: 30_000_000,
              bitrate: 900,
              length: 200,
              hasFreeUploadSlot: true,
            },
          ],
        });
      }
      if (req.method === "GET" && path === "/soulseek/transfers") {
        return Response.json([]);
      }
      if (req.method === "POST" && path === "/soulseek/transfers") {
        return Response.json({
          id: 241,
          peer_username: "peer_fast",
          filename,
          status: "queued",
          size: 30_000_000,
          bytes_transferred: 0,
        });
      }
      if (req.method === "GET" && path === "/soulseek/transfers/241") {
        transferPolls += 1;
        if (transferPolls === 1) {
          return Response.json({
            id: 241,
            status: "transferring",
            size: 30_000_000,
            bytes_transferred: 15_000_000,
          });
        }
        return Response.json({
          id: 241,
          status: "succeeded",
          size: 30_000_000,
          bytes_transferred: 30_000_000,
        });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    });
    const importer = startStubServer((req) => {
      if (req.method === "POST" && new URL(req.url).pathname === "/import") {
        return Response.json({ relativePath: "Artist/Album/01 Fire.flac" });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    });
    const importedTrack = makeImportedTrack(
      "trk_fast",
      "Fire",
      "Artist",
      "Album",
      200_000,
      900,
      30_000_000,
    );
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const manager = await runUpgradeJob({
        acq,
        importer,
        onImported: async () => importedTrack,
        timing: {
          stallZeroBytesTimeoutMs: 30_000,
          stallActiveTimeoutMs: 45_000,
          maxTransferDurationMs: 360_000,
        },
        request: {
          trackId: "od_fast_backoff",
          artist: "Artist",
          title: "Fire",
          album: "Album",
          durationMs: 200_000,
        },
      });
      expect(manager.get("od_fast_backoff")?.status).toBe("ready");
      expect(searchPolls).toBe(2);
      expect(transferPolls).toBe(3);
      const delays = setTimeoutSpy.mock.calls
        .map((call) => call[1])
        .filter((ms): ms is number => typeof ms === "number");
      expect(delays).toEqual([100, 100, 200]);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it("preserves the full search polling budget on the slow path", async () => {
    let searchPolls = 0;
    const acq = startStubServer((req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/soulseek/searches") {
        return Response.json({ id: "srch_slow" });
      }
      if (req.method === "GET" && path === "/soulseek/searches/srch_slow") {
        searchPolls += 1;
        return Response.json({ isComplete: false, results: [] });
      }
      if (req.method === "GET" && path === "/soulseek/transfers") {
        return Response.json([]);
      }
      return Response.json({ error: "not found" }, { status: 404 });
    });
    const importer = startStubServer(() => Response.json({ error: "not found" }, { status: 404 }));
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const manager = new UpgradeManager(
        acq.url,
        importer.url,
        async () => null,
        async () => null,
        { searchPollMs: 50 },
      );
      const job = await manager.startAndWait({
        trackId: "od_slow_budget",
        artist: "Artist",
        title: "Fire",
        album: "Album",
        durationMs: 200_000,
      });
      expect(job.status).toBe("no_match");
      expect(searchPolls).toBe(8);
      const delays = setTimeoutSpy.mock.calls
        .map((call) => call[1])
        .filter((ms): ms is number => typeof ms === "number");
      expect(delays).toHaveLength(7);
      expect(delays.every((ms) => ms > 0 && ms <= 50)).toBe(true);
    } finally {
      setTimeoutSpy.mockRestore();
      acq.close();
      importer.close();
    }
  });

  it("gathers results for the search poll window before breaking on strong lossless", async () => {
    let searchPolls = 0;
    const filename = "Artist/Album/01 Fire.flac";
    const acq = startStubServer((req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/soulseek/searches") {
        return Response.json({ id: "srch_lossless" });
      }
      if (req.method === "GET" && path === "/soulseek/searches/srch_lossless") {
        searchPolls += 1;
        return Response.json({
          isComplete: false,
          results: [
            {
              username: "peer_lossless",
              filename,
              size: 30_000_000,
              bitrate: 900,
              length: 200,
              hasFreeUploadSlot: true,
            },
          ],
        });
      }
      if (req.method === "GET" && path === "/soulseek/transfers") {
        return Response.json([]);
      }
      if (req.method === "POST" && path === "/soulseek/transfers") {
        return Response.json({ error: "unavailable" }, { status: 500 });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    });
    const importer = startStubServer(() => Response.json({ error: "not found" }, { status: 404 }));
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const manager = new UpgradeManager(
        acq.url,
        importer.url,
        async () => null,
        async () => null,
        { searchPollMs: 100 },
      );
      const job = await manager.startAndWait({
        trackId: "od_lossless_gather",
        artist: "Artist",
        title: "Fire",
        album: "Album",
        durationMs: 200_000,
      });
      expect(searchPolls).toBe(2);
      expect(job.status).toBe("failed");
      const delays = setTimeoutSpy.mock.calls
        .map((call) => call[1])
        .filter((ms): ms is number => typeof ms === "number");
      expect(delays).toEqual([100]);
    } finally {
      setTimeoutSpy.mockRestore();
      acq.close();
      importer.close();
    }
  });

  it("bounds album upgrades to the default concurrency and preserves input result order", async () => {
    const titles = ["Track 1", "Track 2", "Track 3", "Track 4", "Track 5", "Track 6"];
    const tracks = albumTracks(titles);
    const gates = new Map(titles.map((title) => [title, makeDeferred<void>()]));
    const started: Array<string> = [];
    const active = new Set<string>();
    const startedWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
    let maxActive = 0;
    const waitForStarted = (count: number): Promise<void> =>
      started.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            startedWaiters.push({ count, resolve });
          });
    const stub = startAlbumStub({
      titles,
      onUpgrade: async (body) => {
        started.push(body.title);
        active.add(body.title);
        maxActive = Math.max(maxActive, active.size);
        for (const waiter of startedWaiters.splice(0)) {
          if (started.length >= waiter.count) waiter.resolve();
          else startedWaiters.push(waiter);
        }
        await gates.get(body.title)!.promise;
        active.delete(body.title);
        return upgradedAlbumResponse(body);
      },
    });
    try {
      const manager = new UpgradeManager(
        stub.url,
        stub.url,
        async () => null,
        async () => null,
      );
      const album = manager.upgradeAlbum(tracks, titles);
      await waitForStarted(4);
      expect(started).toHaveLength(4);
      expect(active.size).toBe(4);
      expect(maxActive).toBe(4);
      gates.get(started[0]!)!.resolve();
      await waitForStarted(5);
      expect(started).toHaveLength(5);
      expect(maxActive).toBe(4);
      expect(active.size).toBe(4);
      for (const gate of [...gates.values()].reverse()) gate.resolve();
      const jobs = await album;
      expect(jobs.map((job) => job.trackId)).toEqual(tracks.map((track) => track.request.trackId));
      expect(jobs.map((job) => job.status)).toEqual(titles.map(() => "ready"));
      expect(started).toHaveLength(titles.length);
      expect(maxActive).toBe(4);
      expect(stub.searchQueries).toEqual(["Artist Album"]);
    } finally {
      stub.close();
    }
  });

  it("keeps per-track failures isolated and preserves no_match and failed statuses", async () => {
    const titles = ["Track 1", "Track 2", "Track 3", "Track 4"];
    const tracks = albumTracks(titles);
    let upgradeCalls = 0;
    const stub = startAlbumStub({
      titles,
      remoteTitles: ["Track 1", "Track 2", "Track 4"],
      onUpgrade: (body) => {
        upgradeCalls += 1;
        if (body.title === "Track 2") {
          return Response.json(
            { status: "rejected", reason: "Equal or lower audio quality" },
            { status: 422 },
          );
        }
        if (body.title === "Track 4") {
          return new Response("import failed", { status: 500 });
        }
        return upgradedAlbumResponse(body);
      },
    });
    try {
      const manager = new UpgradeManager(
        stub.url,
        stub.url,
        async () => null,
        async () => null,
        { albumConcurrency: 2 },
      );
      const jobs = await manager.upgradeAlbum(tracks, titles);
      expect(jobs.map((job) => job.trackId)).toEqual(["trk_0", "trk_1", "trk_2", "trk_3"]);
      expect(jobs.map((job) => job.status)).toEqual(["ready", "failed", "no_match", "failed"]);
      expect(jobs[1]?.error).toBe("Equal or lower audio quality");
      expect(jobs[2]?.error).toBe("No matching audio found on Soulseek");
      expect(jobs[3]?.error).toBe("Downloaded from Soulseek, but library import failed");
      expect(upgradeCalls).toBe(3);
    } finally {
      stub.close();
    }
  });

  it("deduplicates duplicate album entries", async () => {
    const titles = ["Track 1", "Track 2"];
    const tracks = albumTracks(titles);
    const upgradeCalls = new Map<string, number>();
    const stub = startAlbumStub({
      titles,
      onUpgrade: (body) => {
        upgradeCalls.set(body.title, (upgradeCalls.get(body.title) ?? 0) + 1);
        return upgradedAlbumResponse(body);
      },
    });
    try {
      const manager = new UpgradeManager(
        stub.url,
        stub.url,
        async () => null,
        async () => null,
        { albumConcurrency: 1 },
      );
      const jobs = await manager.upgradeAlbum([tracks[0]!, tracks[0]!, tracks[1]!], titles);
      expect(jobs.map((job) => job.trackId)).toEqual(["trk_0", "trk_1"]);
      expect(jobs.map((job) => job.status)).toEqual(["ready", "ready"]);
      expect(upgradeCalls.get("Track 1")).toBe(1);
      expect(upgradeCalls.get("Track 2")).toBe(1);
    } finally {
      stub.close();
    }
  });

  it("skips album tracks already in flight from another upgrade request", async () => {
    const titles = ["Track 1", "Track 2"];
    const tracks = albumTracks(titles);
    const gates = new Map(titles.map((title) => [title, makeDeferred<void>()]));
    const started: Array<string> = [];
    const upgradeCalls = new Map<string, number>();
    const startedWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
    const waitForStarted = (count: number): Promise<void> =>
      started.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            startedWaiters.push({ count, resolve });
          });
    const stub = startAlbumStub({
      titles,
      onUpgrade: async (body) => {
        started.push(body.title);
        upgradeCalls.set(body.title, (upgradeCalls.get(body.title) ?? 0) + 1);
        for (const waiter of startedWaiters.splice(0)) {
          if (started.length >= waiter.count) waiter.resolve();
          else startedWaiters.push(waiter);
        }
        await gates.get(body.title)!.promise;
        return upgradedAlbumResponse(body);
      },
    });
    try {
      const manager = new UpgradeManager(
        stub.url,
        stub.url,
        async () => null,
        async () => null,
        { albumConcurrency: 2 },
      );
      const first = manager.upgradeAlbum([tracks[0]!], ["Track 1"]);
      await waitForStarted(1);
      const second = manager.upgradeAlbum([tracks[0]!, tracks[1]!], titles);
      await waitForStarted(2);
      for (const gate of gates.values()) gate.resolve();
      const firstJobs = await first;
      const secondJobs = await second;
      expect(firstJobs.map((job) => job.trackId)).toEqual(["trk_0"]);
      expect(secondJobs.map((job) => job.trackId)).toEqual(["trk_1"]);
      expect(upgradeCalls.get("Track 1")).toBe(1);
      expect(upgradeCalls.get("Track 2")).toBe(1);
      expect(stub.searchQueries).toHaveLength(2);
    } finally {
      for (const gate of gates.values()) gate.resolve();
      stub.close();
    }
  });

  it("stops launching queued album tracks on shutdown and resolves active jobs as cancelled", async () => {
    const titles = ["Track 1", "Track 2", "Track 3", "Track 4", "Track 5"];
    const tracks = albumTracks(titles);
    const gates = new Map(titles.map((title) => [title, makeDeferred<void>()]));
    const started: Array<string> = [];
    let resolveTwoStarted!: () => void;
    const twoStarted = new Promise<void>((resolve) => {
      resolveTwoStarted = resolve;
    });
    const stub = startAlbumStub({
      titles,
      onUpgrade: async (body) => {
        started.push(body.title);
        if (started.length === 2) resolveTwoStarted();
        await gates.get(body.title)!.promise;
        return upgradedAlbumResponse(body);
      },
    });
    try {
      const manager = new UpgradeManager(
        stub.url,
        stub.url,
        async () => null,
        async () => null,
        { albumConcurrency: 2 },
      );
      const album = manager.upgradeAlbum(tracks, titles);
      await twoStarted;
      manager.shutdown();
      for (const gate of gates.values()) gate.resolve();
      const jobs = await album;
      expect(started).toHaveLength(2);
      expect(jobs.map((job) => job.trackId)).toEqual(["trk_0", "trk_1"]);
      expect(jobs.map((job) => job.status)).toEqual(["failed", "failed"]);
      expect(jobs.every((job) => job.error === "Upgrade cancelled")).toBe(true);
      expect(manager.get("trk_2")).toBeUndefined();
      expect(manager.get("trk_3")).toBeUndefined();
      expect(manager.get("trk_4")).toBeUndefined();
    } finally {
      for (const gate of gates.values()) gate.resolve();
      stub.close();
    }
  });

  it("keeps cap=1 album upgrades strictly serial with the same result order", async () => {
    const titles = ["Track 1", "Track 2", "Track 3", "Track 4"];
    const tracks = albumTracks(titles);
    const gates = new Map(titles.map((title) => [title, makeDeferred<void>()]));
    const started: Array<string> = [];
    const active = new Set<string>();
    const startedWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
    let maxActive = 0;
    const waitForStarted = (count: number): Promise<void> =>
      started.length >= count
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            startedWaiters.push({ count, resolve });
          });
    const stub = startAlbumStub({
      titles,
      onUpgrade: async (body) => {
        started.push(body.title);
        active.add(body.title);
        maxActive = Math.max(maxActive, active.size);
        for (const waiter of startedWaiters.splice(0)) {
          if (started.length >= waiter.count) waiter.resolve();
          else startedWaiters.push(waiter);
        }
        await gates.get(body.title)!.promise;
        active.delete(body.title);
        return upgradedAlbumResponse(body);
      },
    });
    try {
      const manager = new UpgradeManager(
        stub.url,
        stub.url,
        async () => null,
        async () => null,
        { albumConcurrency: 1 },
      );
      const album = manager.upgradeAlbum(tracks, titles);
      await waitForStarted(1);
      expect(active.size).toBe(1);
      expect(maxActive).toBe(1);
      gates.get(started[0]!)!.resolve();
      await waitForStarted(2);
      expect(maxActive).toBe(1);
      expect(active.size).toBe(1);
      for (const gate of gates.values()) gate.resolve();
      const jobs = await album;
      expect(jobs.map((job) => job.trackId)).toEqual(["trk_0", "trk_1", "trk_2", "trk_3"]);
      expect(jobs.map((job) => job.status)).toEqual(["ready", "ready", "ready", "ready"]);
      expect(started).toHaveLength(titles.length);
      expect(maxActive).toBe(1);
    } finally {
      stub.close();
    }
  });

  it("emits per-track progress and status updates for concurrent album jobs", async () => {
    const titles = ["Track 1", "Track 2", "Track 3"];
    const tracks = albumTracks(titles);
    const events = new Map<string, Array<UpgradeJob>>();
    const stub = startAlbumStub({
      titles,
      onUpgrade: (body) => {
        if (body.title === "Track 2") {
          return Response.json(
            { status: "rejected", reason: "Equal or lower audio quality" },
            { status: 422 },
          );
        }
        return upgradedAlbumResponse(body);
      },
    });
    try {
      const manager = new UpgradeManager(
        stub.url,
        stub.url,
        async () => null,
        async () => null,
        {
          albumConcurrency: 2,
          onJobUpdated: (job) => {
            const list = events.get(job.trackId) ?? [];
            list.push(job);
            events.set(job.trackId, list);
          },
        },
      );
      const jobs = await manager.upgradeAlbum(tracks, titles);
      expect(jobs.map((job) => job.status)).toEqual(["ready", "failed", "ready"]);
      for (const readyTrackId of ["trk_0", "trk_2"]) {
        const list = events.get(readyTrackId) ?? [];
        expect(list.map((job) => job.status)).toEqual(["downloading", "importing", "ready"]);
        expect(list.map((job) => job.progress)).toEqual([0, 1, 1]);
      }
      const failedEvents = events.get("trk_1") ?? [];
      expect(failedEvents.map((job) => job.status)).toEqual([
        "downloading",
        "importing",
        "importing",
        "failed",
      ]);
      expect(failedEvents[2]?.error).toBe("Equal or lower audio quality");
      expect(failedEvents.at(-1)?.error).toBe("Equal or lower audio quality");
    } finally {
      stub.close();
    }
  });
});

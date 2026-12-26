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
});

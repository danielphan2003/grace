import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it } from "bun:test";

import {
  flattenSoulseekPollPayload,
  rankSoulseekCandidates,
  UpgradeManager,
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

describe("@grace/server/acquisition/UpgradeManager", () => {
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

    const importedTrack: Track = {
      id: "trk_imported" as TrackId,
      title: "the cure",
      artist: "Olivia Rodrigo",
      album: "Album",
      durationMs: 240_000,
      codec: "flac",
      bitrateKbps: 940,
      sizeBytes: 30_000_000,
      hasLyrics: false,
      updatedAtMs: 1_700_000_000_000,
    };

    try {
      let sawHalfProgress = false;
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const manager = new UpgradeManager(
        acq.url,
        importer.url,
        async () => importedTrack,
        async () => null,
        {
          searchPollMs: 1,
          transferPollMs: 1,
          stallZeroBytesTimeoutMs: 100,
          stallActiveTimeoutMs: 200,
          maxTransferDurationMs: 2_000,
          onJobUpdated: (job) => {
            if (job.status === "downloading" && job.progress === 0.5) {
              sawHalfProgress = true;
            }
            if (job.status === "ready" || job.status === "failed" || job.status === "no_match") {
              resolveDone();
            }
          },
        },
      );

      manager.start({
        trackId: "od_cure",
        artist: "Olivia Rodrigo",
        title: "the cure",
        album: "Album",
        durationMs: 240_000,
      });

      await done;

      const finalJob = manager.get("od_cure");
      expect(sawHalfProgress).toBe(true);
      expect(finalJob?.status).toBe("ready");
      expect(finalJob?.upgradedTrack?.id).toBe(importedTrack.id);
      expect(finalJob?.progress).toBe(1);
    } finally {
      acq.close();
      importer.close();
    }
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

    const importer = startStubServer(() =>
      Response.json({ error: "should not import" }, { status: 500 }),
    );

    try {
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const manager = new UpgradeManager(
        acq.url,
        importer.url,
        async () => null,
        async () => null,
        {
          searchPollMs: 1,
          transferPollMs: 1,
          stallZeroBytesTimeoutMs: 50,
          stallActiveTimeoutMs: 100,
          maxTransferDurationMs: 1_000,
          onJobUpdated: (job) => {
            if (job.status === "ready" || job.status === "failed" || job.status === "no_match") {
              resolveDone();
            }
          },
        },
      );

      manager.start({
        trackId: "od_guard",
        artist: "Artist",
        title: "01",
        album: "Album",
        durationMs: 200_000,
      });

      await done;
      expect(manager.get("od_guard")?.status).toBe("failed");
    } finally {
      acq.close();
      importer.close();
    }
  });
});

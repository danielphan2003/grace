import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { GraceClientStore } from "./store.ts";
import { makeStorage } from "./test-utils.ts";
import {
  jsonResponse,
  makeStatsResponse,
  makeSyncResponse,
  makeFakeAudio,
  sampleTrack,
} from "./store-test-helpers.ts";

describe("GraceClientStore On Demand", () => {
  it("resumes active lossless upgrade polling on candidate load and stops cleanly on 404", async () => {
    vi.useFakeTimers();
    const storage = makeStorage();
    const audio = makeFakeAudio();
    let pollCount = 0;

    try {
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        fetch: async (url) => {
          if (url.includes("/api/discovery/youtube/match")) {
            return jsonResponse({ best: null, candidates: [] });
          }
          if (url.includes("/api/discovery/upgrade/od_up_1")) {
            pollCount += 1;
            if (pollCount === 1) {
              return jsonResponse({
                status: "downloading",
                selectedCodec: "flac",
                selectedFilename: "song.flac",
                transferStatus: "transferring",
                bytesTransferred: 10_000_000,
                totalBytes: 20_000_000,
                progress: 0.5,
                candidateIndex: 1,
                candidateCount: 3,
              });
            }
            if (pollCount === 2) {
              return jsonResponse({
                status: "downloading",
                selectedCodec: "flac",
                selectedFilename: "song.flac",
                transferStatus: "transferring",
                bytesTransferred: 16_000_000,
                totalBytes: 20_000_000,
                progress: 0.8,
                candidateIndex: 1,
                candidateCount: 3,
              });
            }
            return jsonResponse({ error: "upgrade not found" }, 404);
          }
          return jsonResponse({}, 404);
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_up" });
      const odTrack: Track = {
        ...sampleTrack,
        id: "od_up_1" as TrackId,
        codec: "opus",
        sizeBytes: 0,
      };
      await store.loadOnDemandCandidates(odTrack);
      expect(store.getSnapshot().onDemand["od_up_1"]?.upgradeStatus).toBe("downloading");
      expect(store.getSnapshot().onDemand["od_up_1"]?.upgradeProgress).toBe(0.5);

      await vi.advanceTimersByTimeAsync(2_100);
      expect(store.getSnapshot().onDemand["od_up_1"]?.upgradeProgress).toBe(0.8);

      // Next poll gets 404 -> polling stops cleanly and status resets to no_match.
      await vi.advanceTimersByTimeAsync(2_100);
      expect(store.getSnapshot().onDemand["od_up_1"]?.upgradeStatus).toBe("no_match");
      const pollsAfter404 = pollCount;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pollCount).toBe(pollsAfter404);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks upgrade as failed on POST error and clears stale retry metadata", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    let failStart = true;

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async (url) => {
        if (url.includes("/api/discovery/upgrade") && !url.includes("/od_retry")) {
          if (failStart) {
            return jsonResponse({ error: "unavailable" }, 502);
          }
          return jsonResponse({
            status: "downloading",
            selectedCodec: "flac",
            transferStatus: "queued",
            bytesTransferred: 0,
            totalBytes: 20_000_000,
            progress: 0,
          });
        }
        return jsonResponse({}, 404);
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_retry" });
    const odTrack: Track = {
      ...sampleTrack,
      id: "od_retry" as TrackId,
      codec: "opus",
      sizeBytes: 0,
    };

    // Initial retry fails POST -> status must settle to "failed" rather than spinning in "searching".
    await store.retryOnDemandUpgrade(odTrack);
    expect(store.getSnapshot().onDemand["od_retry"]?.upgradeStatus).toBe("failed");
    expect(store.getSnapshot().onDemand["od_retry"]?.upgradeError).toBeTruthy();

    // Subsequent retry succeeds -> stale upgradeError must be cleared.
    failStart = false;
    await store.retryOnDemandUpgrade(odTrack);
    expect(store.getSnapshot().onDemand["od_retry"]?.upgradeStatus).toBe("downloading");
    expect(store.getSnapshot().onDemand["od_retry"]?.upgradeError).toBeUndefined();
    store.dispose();
  });

  it("re-pins the upgraded FLAC track and unpins the replaced od_* track when a pinned on-demand song finishes upgrading", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const pinnedIds = new Set<string>(["od_pinned_upgrade"]);
    const pinned: Array<string> = [];
    const unpinned: Array<string> = [];
    const upgradedTrack: Track = {
      ...sampleTrack,
      id: "trk_upgraded_flac" as TrackId,
      codec: "flac",
      sizeBytes: 38_000_000,
    };
    const odTrack: Track = {
      ...sampleTrack,
      id: "od_pinned_upgrade" as TrackId,
      codec: "opus",
      sizeBytes: 0,
    };

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.audio` : null),
        listPinnedTrackIds: () => [...pinnedIds],
        pinTrack: async (ref) => {
          pinnedIds.add(ref.id);
          pinned.push(ref.id);
        },
        unpinTrack: async (id) => {
          pinnedIds.delete(id);
          unpinned.push(id);
        },
      },
      fetch: async (url) => {
        if (url.includes("/api/discovery/upgrade")) {
          return jsonResponse({
            trackId: odTrack.id,
            status: "ready",
            selectedCodec: "flac",
            upgradedTrack,
          });
        }
        if (url.includes("/api/sync?")) {
          return makeSyncResponse([upgradedTrack], { cursor: 2, removedTrackIds: [odTrack.id] });
        }
        if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [upgradedTrack.id] });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return makeStatsResponse({
            totalDurationMs: upgradedTrack.durationMs,
            totalBytes: upgradedTrack.sizeBytes,
            syncCursor: 2,
          });
        }
        if (url.includes("/api/queue")) return jsonResponse(null, 404);
        return jsonResponse({}, 404);
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_swap" });
    await store.retryOnDemandUpgrade(odTrack);

    expect(pinned).toContain(upgradedTrack.id);
    expect(unpinned).toContain(odTrack.id);
    expect(store.getSnapshot().pinnedTrackIds.has(upgradedTrack.id)).toBe(true);
    expect(store.getSnapshot().pinnedTrackIds.has(odTrack.id)).toBe(false);
    store.dispose();
  });
});

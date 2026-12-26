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

                trackId: "od_test",
                artist: "Artist",
                title: "Title",
                album: "Album",
                durationMs: 1000,
                updatedAtMs: 1,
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

                trackId: "od_test",
                artist: "Artist",
                title: "Title",
                album: "Album",
                durationMs: 1000,
                updatedAtMs: 1,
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

      await vi.advanceTimersByTimeAsync(200);
      expect(store.getSnapshot().onDemand["od_up_1"]?.upgradeProgress).toBe(0.8);

      // Next poll gets 404 -> polling stops cleanly and status resets to no_match.
      await vi.advanceTimersByTimeAsync(400);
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

            trackId: "od_test",
            artist: "Artist",
            title: "Title",
            album: "Album",
            durationMs: 1000,
            updatedAtMs: 1,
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
            artist: "Artist",
            title: "Title",
            album: "Album",
            durationMs: 1000,
            updatedAtMs: 1,
          });
        }
        if (url.includes("/api/sync?")) {
          return makeSyncResponse([upgradedTrack], { cursor: 2, removedTrackIds: [odTrack.id] });
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [upgradedTrack.id], favoritedAtMs: {} });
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

  it("backs off upgrade polling progressively from 200ms to the 2000ms cap", async () => {
    vi.useFakeTimers();
    const storage = makeStorage();
    const audio = makeFakeAudio();
    let pollCount = 0;

    try {
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        fetch: async (url, init) => {
          if (url.includes("/api/discovery/upgrade") && init?.method === "POST") {
            return jsonResponse({
              status: "downloading",
              progress: 0,
              trackId: "od_backoff",
              artist: "Artist",
              title: "Title",
              album: "Album",
              durationMs: 1000,
              updatedAtMs: 1,
            });
          }
          if (url.includes("/api/discovery/upgrade/od_backoff")) {
            pollCount += 1;
            return jsonResponse({
              status: "downloading",
              progress: pollCount / 20,
              trackId: "od_backoff",
              artist: "Artist",
              title: "Title",
              album: "Album",
              durationMs: 1000,
              updatedAtMs: 1,
            });
          }
          return jsonResponse({}, 404);
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_backoff" });
      const odTrack: Track = {
        ...sampleTrack,
        id: "od_backoff" as TrackId,
        codec: "opus",
        sizeBytes: 0,
      };
      await store.retryOnDemandUpgrade(odTrack);
      expect(pollCount).toBe(0);

      await vi.advanceTimersByTimeAsync(199);
      expect(pollCount).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(pollCount).toBe(1);
      expect(store.getSnapshot().onDemand["od_backoff"]?.upgradeProgress).toBe(0.05);

      await vi.advanceTimersByTimeAsync(399);
      expect(pollCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(pollCount).toBe(2);

      await vi.advanceTimersByTimeAsync(799);
      expect(pollCount).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(pollCount).toBe(3);

      await vi.advanceTimersByTimeAsync(1_599);
      expect(pollCount).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(pollCount).toBe(4);

      await vi.advanceTimersByTimeAsync(1_999);
      expect(pollCount).toBe(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(pollCount).toBe(5);

      await vi.advanceTimersByTimeAsync(1_999);
      expect(pollCount).toBe(5);
      await vi.advanceTimersByTimeAsync(1);
      expect(pollCount).toBe(6);

      store.dispose();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pollCount).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not overlap upgrade polling requests and waits for the response before re-arming", async () => {
    vi.useFakeTimers();
    const storage = makeStorage();
    const audio = makeFakeAudio();
    let pollCount = 0;
    let resolveFirst!: (response: ReturnType<typeof jsonResponse>) => void;
    const firstPoll = new Promise<ReturnType<typeof jsonResponse>>((resolve) => {
      resolveFirst = resolve;
    });

    try {
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        fetch: async (url, init) => {
          if (url.includes("/api/discovery/upgrade") && init?.method === "POST") {
            return jsonResponse({
              status: "downloading",
              progress: 0,
              trackId: "od_non_overlap",
              artist: "Artist",
              title: "Title",
              album: "Album",
              durationMs: 1000,
              updatedAtMs: 1,
            });
          }
          if (url.includes("/api/discovery/upgrade/od_non_overlap")) {
            pollCount += 1;
            if (pollCount === 1) return firstPoll;
            return jsonResponse({
              status: "downloading",
              progress: 0.6,
              trackId: "od_non_overlap",
              artist: "Artist",
              title: "Title",
              album: "Album",
              durationMs: 1000,
              updatedAtMs: 1,
            });
          }
          return jsonResponse({}, 404);
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_non_overlap" });
      const odTrack: Track = {
        ...sampleTrack,
        id: "od_non_overlap" as TrackId,
        codec: "opus",
        sizeBytes: 0,
      };
      await store.retryOnDemandUpgrade(odTrack);

      await vi.advanceTimersByTimeAsync(200);
      expect(pollCount).toBe(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pollCount).toBe(1);

      resolveFirst(
        jsonResponse({
          status: "downloading",
          progress: 0.3,
          trackId: "od_non_overlap",
          artist: "Artist",
          title: "Title",
          album: "Album",
          durationMs: 1000,
          updatedAtMs: 1,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getSnapshot().onDemand["od_non_overlap"]?.upgradeProgress).toBe(0.3);

      await vi.advanceTimersByTimeAsync(399);
      expect(pollCount).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(pollCount).toBe(2);
      expect(store.getSnapshot().onDemand["od_non_overlap"]?.upgradeProgress).toBe(0.6);

      store.dispose();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pollCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores stale upgrade poll responses after a retry replaces the poll generation", async () => {
    vi.useFakeTimers();
    const storage = makeStorage();
    const audio = makeFakeAudio();
    let pollCount = 0;
    let resolveFirst!: (response: ReturnType<typeof jsonResponse>) => void;
    const firstPoll = new Promise<ReturnType<typeof jsonResponse>>((resolve) => {
      resolveFirst = resolve;
    });

    try {
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        fetch: async (url, init) => {
          if (url.includes("/api/discovery/upgrade") && init?.method === "POST") {
            return jsonResponse({
              status: "downloading",
              progress: 0,
              trackId: "od_stale",
              artist: "Artist",
              title: "Title",
              album: "Album",
              durationMs: 1000,
              updatedAtMs: 1,
            });
          }
          if (url.includes("/api/discovery/upgrade/od_stale")) {
            pollCount += 1;
            if (pollCount === 1) return firstPoll;
            return jsonResponse({
              status: "downloading",
              progress: 0.5,
              trackId: "od_stale",
              artist: "Artist",
              title: "Title",
              album: "Album",
              durationMs: 1000,
              updatedAtMs: 1,
            });
          }
          return jsonResponse({}, 404);
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_stale" });
      const odTrack: Track = {
        ...sampleTrack,
        id: "od_stale" as TrackId,
        codec: "opus",
        sizeBytes: 0,
      };
      await store.retryOnDemandUpgrade(odTrack);
      await vi.advanceTimersByTimeAsync(200);
      expect(pollCount).toBe(1);

      await store.retryOnDemandUpgrade(odTrack);
      await vi.advanceTimersByTimeAsync(200);
      expect(pollCount).toBe(2);
      expect(store.getSnapshot().onDemand["od_stale"]?.upgradeProgress).toBe(0.5);

      resolveFirst(
        jsonResponse({
          status: "downloading",
          progress: 0.9,
          trackId: "od_stale",
          artist: "Artist",
          title: "Title",
          album: "Album",
          durationMs: 1000,
          updatedAtMs: 1,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getSnapshot().onDemand["od_stale"]?.upgradeProgress).toBe(0.5);

      await vi.advanceTimersByTimeAsync(400);
      expect(pollCount).toBe(3);

      store.dispose();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pollCount).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops upgrade polling after five consecutive status failures", async () => {
    vi.useFakeTimers();
    const storage = makeStorage();
    const audio = makeFakeAudio();
    let pollCount = 0;

    try {
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        fetch: async (url, init) => {
          if (url.includes("/api/discovery/upgrade") && init?.method === "POST") {
            return jsonResponse({
              status: "downloading",
              progress: 0,
              trackId: "od_errors",
              artist: "Artist",
              title: "Title",
              album: "Album",
              durationMs: 1000,
              updatedAtMs: 1,
            });
          }
          if (url.includes("/api/discovery/upgrade/od_errors")) {
            pollCount += 1;
            return jsonResponse({ error: "unavailable" }, 500);
          }
          return jsonResponse({}, 404);
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_errors" });
      const odTrack: Track = {
        ...sampleTrack,
        id: "od_errors" as TrackId,
        codec: "opus",
        sizeBytes: 0,
      };
      await store.retryOnDemandUpgrade(odTrack);

      await vi.advanceTimersByTimeAsync(200);
      expect(pollCount).toBe(1);
      await vi.advanceTimersByTimeAsync(400);
      expect(pollCount).toBe(2);
      await vi.advanceTimersByTimeAsync(800);
      expect(pollCount).toBe(3);
      await vi.advanceTimersByTimeAsync(1_600);
      expect(pollCount).toBe(4);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(pollCount).toBe(5);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(pollCount).toBe(5);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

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

  it("streams saved od_yt_* tracks via /api/tracks/:id/stream until overridden and rolls back audio on save failure", async () => {
    const savedOdTrack: Track = {
      ...sampleTrack,
      id: "od_yt_q_0LSzyy7FA" as TrackId,
      title: "Back to You Again",
      artist: "Velvet Funk",
      codec: "opus",
      sizeBytes: 0,
    };
    let saveShouldFail = true;
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async (url, init) => {
        if (url.endsWith("/api/discovery/save") && init?.method === "POST") {
          if (saveShouldFail) return jsonResponse({ error: "library unavailable" }, 503);
          return jsonResponse({ track: savedOdTrack }, 200);
        }
        if (url.includes("/api/sync")) {
          return jsonResponse({
            fromCursor: 0,
            cursor: 1,
            hasMore: false,
            upsertedTracks: [savedOdTrack],
            removedTrackIds: [],
          });
        }
        if (url.endsWith("/api/stats")) {
          return jsonResponse({
            trackCount: 1,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
            syncCursor: 1,
          });
        }
        if (url.endsWith("/api/favorites")) {
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        }
        if (url.endsWith("/api/playlists")) {
          return jsonResponse({ playlists: [] });
        }
        return jsonResponse({});
      },
    });
    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
    await store.syncAll();

    // Without a session override, saved od_yt_* tracks stream via /api/tracks/:id/stream so the
    // server resolves any reassigned youtube:// file_path from SQLite instead of the stale track ID.
    expect(store.getStreamUrlForTrack(savedOdTrack)).toBe(
      "https://grace.c-137.me/api/tracks/od_yt_q_0LSzyy7FA/stream",
    );

    store.playQueue([savedOdTrack], 0, "Songs", true);
    audio.emitSnapshot({
      isPlaying: false,
      isBuffering: false,
      positionMs: 0,
      durationMs: savedOdTrack.durationMs,
      currentIndex: 0,
      activeTrackId: savedOdTrack.id,
      error: "HTTP 502",
    });

    // When saving the chosen YouTube candidate fails, rollback both state and audio stream URL.
    const failedErr = await store.selectOnDemandCandidate(savedOdTrack.id, "ZuPKbxSbN5I");
    expect(failedErr).toBeTruthy();
    expect(store.getSnapshot().onDemand[savedOdTrack.id]).toBeUndefined();
    expect(audio.getQueue()[0]?.streamUrl).toBe(
      "https://grace.c-137.me/api/tracks/od_yt_q_0LSzyy7FA/stream",
    );

    // When saving succeeds after an audio error, playback auto-resumes on the new candidate.
    saveShouldFail = false;
    const okErr = await store.selectOnDemandCandidate(savedOdTrack.id, "ZuPKbxSbN5I");
    expect(okErr).toBeNull();
    expect(store.getSnapshot().onDemand[savedOdTrack.id]?.youtubeVideoId).toBe("ZuPKbxSbN5I");
    expect(audio.getQueue()[0]?.streamUrl).toBe(
      "https://grace.c-137.me/api/discovery/youtube/ZuPKbxSbN5I/stream",
    );
    expect(audio.host.getSnapshot().isPlaying).toBe(true);
    store.dispose();
  });

  it("resolves saved, unsaved, and favorited od_yt stream URLs via cache and stale-array fallback", async () => {
    const savedOdTrack: Track = {
      ...sampleTrack,
      id: "od_yt_saved000001" as TrackId,
      title: "Saved YT",
      codec: "opus",
      sizeBytes: 0,
    };
    const unsavedOdTrack: Track = {
      ...sampleTrack,
      id: "od_yt_unsaved0002" as TrackId,
      title: "Unsaved YT",
      codec: "opus",
      sizeBytes: 0,
    };
    const favoritedUnsavedOdTrack: Track = {
      ...sampleTrack,
      id: "od_yt_favonly0003" as TrackId,
      title: "Favorited YT",
      codec: "opus",
      sizeBytes: 0,
    };
    const audio = makeFakeAudio();
    const store = new GraceClientStore({
      storage: makeStorage(),
      audio: audio.host,
      fetch: async (url) => {
        if (url.includes("/api/sync")) {
          return makeSyncResponse([savedOdTrack], { cursor: 1 });
        }
        if (url.includes("/api/stats")) {
          return makeStatsResponse({ trackCount: 1, syncCursor: 1 });
        }
        if (url.includes("/api/favorites")) {
          return jsonResponse({ trackIds: [favoritedUnsavedOdTrack.id], favoritedAtMs: {} });
        }
        if (url.includes("/api/playlists")) {
          return jsonResponse({ playlists: [] });
        }
        return jsonResponse({});
      },
    });
    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
    await store.syncAll();

    // Cached tracksById path during Play All
    store.playQueue([savedOdTrack, unsavedOdTrack, favoritedUnsavedOdTrack], 0, "YouTube", true);
    expect(store.getStreamUrlForTrack(savedOdTrack)).toBe(
      "https://grace.c-137.me/api/tracks/od_yt_saved000001/stream",
    );
    expect(store.getStreamUrlForTrack(unsavedOdTrack)).toBe(
      "https://grace.c-137.me/api/discovery/youtube/unsaved0002/stream",
    );
    expect(store.getStreamUrlForTrack(favoritedUnsavedOdTrack)).toBe(
      "https://grace.c-137.me/api/tracks/od_yt_favonly0003/stream",
    );

    // Stale/replaced state.tracks array reference must fall back to scanning state.tracks
    const internals = store as unknown as {
      state: { tracks: ReadonlyArray<Track> };
    };
    internals.state = {
      ...internals.state,
      tracks: [unsavedOdTrack],
    };
    expect(store.getStreamUrlForTrack(savedOdTrack)).toBe(
      "https://grace.c-137.me/api/discovery/youtube/saved000001/stream",
    );
    expect(store.getStreamUrlForTrack(unsavedOdTrack)).toBe(
      "https://grace.c-137.me/api/tracks/od_yt_unsaved0002/stream",
    );
    expect(store.getStreamUrlForTrack(favoritedUnsavedOdTrack)).toBe(
      "https://grace.c-137.me/api/tracks/od_yt_favonly0003/stream",
    );
    store.dispose();
  });

  it("publishes queue with saved, missing, foreign, and duplicate entries using cached session index and fallback", async () => {
    vi.useFakeTimers();
    const savedRegular: Track = {
      ...sampleTrack,
      id: "trk_reg_1" as TrackId,
      title: "Regular 1",
    };
    const savedOd: Track = {
      ...sampleTrack,
      id: "od_yt_savedpub001" as TrackId,
      title: "Saved OD",
      codec: "opus",
      sizeBytes: 0,
    };
    const missingOd: Track = {
      ...sampleTrack,
      id: "od_yt_missing0002" as TrackId,
      title: "Missing OD",
      codec: "opus",
      sizeBytes: 0,
    };
    const foreignTrack: Track = {
      ...sampleTrack,
      id: "env2::trk_foreign_1" as TrackId,
      title: "Foreign Track",
    };
    const putPayloads: Array<{
      readonly trackIds: ReadonlyArray<string>;
      readonly currentIndex: number;
    }> = [];
    const audio = makeFakeAudio();
    const store = new GraceClientStore({
      storage: makeStorage(),
      audio: audio.host,
      fetch: async (url, init) => {
        if (url.includes("/api/sync")) {
          return makeSyncResponse([savedRegular, savedOd], { cursor: 1 });
        }
        if (url.includes("/api/stats")) {
          return makeStatsResponse({ trackCount: 2, syncCursor: 1 });
        }
        if (url.includes("/api/favorites")) {
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        }
        if (url.includes("/api/playlists")) {
          return jsonResponse({ playlists: [] });
        }
        if (url.includes("/api/queue") && init?.method === "PUT") {
          const body = JSON.parse(String(init.body)) as {
            trackIds: ReadonlyArray<string>;
            currentIndex: number;
          };
          putPayloads.push(body);
          return jsonResponse({
            revision: putPayloads.length,
            membershipRevision: putPayloads.length,
          });
        }
        return jsonResponse({});
      },
    });
    try {
      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
      await store.syncAll();

      // Queue has saved regular, saved od_yt, missing od_yt, foreign-env track, and duplicate saved od_yt.
      const queueTracks = [savedRegular, savedOd, missingOd, foreignTrack, savedOd];
      const internals = store as unknown as {
        trackOrigins: ReadonlyMap<
          TrackId,
          { environmentId: string; rawTrackId: TrackId; scopedTrackId: TrackId }
        >;
        primaryRemoteEnvId: string;
        remoteSessions: Map<string, { tracks: ReadonlyArray<Track> }>;
        schedulePushQueue: () => void;
      };
      const nextOrigins = new Map(internals.trackOrigins);
      nextOrigins.set(foreignTrack.id, {
        environmentId: "env_foreign",
        rawTrackId: "trk_foreign_1" as TrackId,
        scopedTrackId: foreignTrack.id,
      });
      internals.trackOrigins = nextOrigins;

      // 1) Cached sessionTrackStates path (primary.tracks matches cached.tracks)
      store.playQueue(queueTracks, 4, "Mixed", true);
      await vi.advanceTimersByTimeAsync(350);
      expect(putPayloads.length).toBe(1);
      expect(putPayloads[0]).toMatchObject({
        trackIds: [savedRegular.id, savedOd.id, savedOd.id],
        currentIndex: 2,
      });

      // 2) Stale/replaced primary.tracks fallback (bypasses cached sessionTrackStates)
      const primary = internals.remoteSessions.get(internals.primaryRemoteEnvId)!;
      primary.tracks = [savedRegular, missingOd];
      internals.schedulePushQueue();
      await vi.advanceTimersByTimeAsync(350);
      expect(putPayloads.length).toBe(2);
      expect(putPayloads[1]).toMatchObject({
        trackIds: [savedRegular.id, missingOd.id],
        currentIndex: -1,
      });
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });
});

import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import type { GraceAudioHost, GraceAudioTrackRef } from "./host.ts";
import { GraceClientStore } from "./store.ts";
import { makeStorage } from "./test-utils.ts";
import {
  jsonResponse,
  makeAudioSnapshot,
  makeCapabilitiesResponse,
  makeStatsResponse,
  makeSyncResponse,
  makeFakeAudio,
  sampleTrack,
} from "./store-test-helpers.ts";

describe("GraceClientStore playback", () => {
  it("stops playback and persists an empty queue when dismissed", () => {
    const storage = makeStorage();
    const fakeAudio = makeFakeAudio();
    const pause = vi.fn(fakeAudio.host.pause);
    const store = new GraceClientStore({
      storage,
      audio: { ...fakeAudio.host, pause },
      fetch: async () => jsonResponse({}),
    });
    store.playQueue([sampleTrack], 0, "Queue", true);
    fakeAudio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 15_000,
        durationMs: sampleTrack.durationMs,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
      }),
    );
    store.clearQueue();
    expect(pause).toHaveBeenCalled();
    expect(store.getSnapshot().currentTrack).toBeNull();
    expect(store.getSnapshot().queue).toEqual([]);
    expect(JSON.parse(storage.getItem("grace.playback.v1") ?? "{}")).toMatchObject({
      queueIds: [],
      queueIndex: -1,
      currentTrackId: null,
    });
    store.flushPersistence();
    const history = JSON.parse(storage.getItem("grace.telemetry.local.v1") ?? "[]") as Array<{
      trackId: string;
      playedMs: number;
    }>;
    expect(history).toHaveLength(1);
    expect(history[0]?.trackId).toBe(sampleTrack.id);
    expect(history[0]?.playedMs).toBeGreaterThan(0);
    store.dispose();
  });
  it("ignores stale audio ticks from the previous track during an async queue switch", () => {
    const storage = makeStorage();
    const fakeAudio = makeFakeAudio();
    const audio: GraceAudioHost = {
      ...fakeAudio.host,
      setQueue: () => {
        // Native audio queue transitions happen asynchronously on Android's MediaController thread.
      },
    };
    const trackB: Track = {
      ...sampleTrack,
      id: "trk_2" as TrackId,
      title: "Love Options",
      artist: "BESTie",
    };
    const store = new GraceClientStore({
      storage,
      audio,
      fetch: async () => jsonResponse({}),
    });

    store.playQueue([sampleTrack, trackB], 0, "Favorites", true);
    fakeAudio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 12_000,
        durationMs: sampleTrack.durationMs,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
      }),
    );
    expect(store.getSnapshot().currentTrack?.id).toBe(sampleTrack.id);

    // User switches to trackB while a stale tick for sampleTrack arrives from the native thread.
    store.jumpToQueueIndex(1);
    fakeAudio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 12_500,
        durationMs: sampleTrack.durationMs,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
      }),
    );
    expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);
    expect(store.getSnapshot().queueIndex).toBe(1);

    // Once native confirms trackB, normal audio state updates flow through.
    fakeAudio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 300,
        durationMs: trackB.durationMs,
        currentIndex: 1,
        activeTrackId: trackB.id,
      }),
    );
    expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);
    expect(store.getSnapshot().audio.positionMs).toBe(300);
    store.dispose();
  });

  it("invalidates a pinned track's local audio URI after a playback error and falls back to remote streaming", () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const pinnedIds = new Set<string>([sampleTrack.id]);
    const invalidated: Array<string> = [];
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.audio` : null),
        invalidateLocalAudioUri: (id) => {
          invalidated.push(id);
          pinnedIds.delete(id);
        },
        pinTrack: async (ref) => {
          pinnedIds.add(ref.id);
        },
        unpinTrack: async (id) => {
          pinnedIds.delete(id);
        },
        listPinnedTrackIds: () => [...pinnedIds],
      },
      fetch: async (url) => {
        if (url.includes("/prewarm")) return jsonResponse({ ok: true });
        return jsonResponse({});
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_pin" });
    store.playQueue([sampleTrack], 0, "Library", true);
    expect(audio.getQueue()[0]?.streamUrl).toBe(`file:///offline/${sampleTrack.id}.audio`);

    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: false,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
        error: "Audio unavailable",
      }),
    );

    expect(invalidated).toEqual([sampleTrack.id]);
    expect(store.buildAudioTrackRef(sampleTrack).streamUrl).toBe(
      `https://grace.c-137.me/api/tracks/${sampleTrack.id}/stream`,
    );
    store.dispose();
  });

  it("invalidates a newly active pinned track even when the playback error text is unchanged", () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const trackB: Track = { ...sampleTrack, id: "trk_2" as TrackId, title: "Houdini" };
    const pinnedIds = new Set<string>([sampleTrack.id, trackB.id]);
    const invalidated: Array<string> = [];
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.audio` : null),
        invalidateLocalAudioUri: (id) => {
          invalidated.push(id);
          pinnedIds.delete(id);
        },
        pinTrack: async (ref) => {
          pinnedIds.add(ref.id);
        },
        unpinTrack: async (id) => {
          pinnedIds.delete(id);
        },
        listPinnedTrackIds: () => [...pinnedIds],
      },
      fetch: async (url) => {
        if (url.includes("/prewarm")) return jsonResponse({ ok: true });
        return jsonResponse({});
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_pin" });
    store.playQueue([sampleTrack, trackB], 0, "Library", true);
    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: false,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
        error: "Audio unavailable",
      }),
    );
    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: false,
        currentIndex: 1,
        activeTrackId: trackB.id,
        durationMs: trackB.durationMs,
        error: "Audio unavailable",
      }),
    );

    expect(invalidated).toEqual([sampleTrack.id, trackB.id]);
    store.dispose();
  });

  it("refreshes local offline state and revalidates the active pinned track on app resume", () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const pinnedIds = new Set<string>([sampleTrack.id]);
    const events: Array<string> = [];
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.audio` : null),
        refreshLocalState: () => {
          events.push("refresh");
        },
        revalidateLocalTrack: (id) => {
          events.push(`revalidate:${id}`);
        },
        pinTrack: async (ref) => {
          pinnedIds.add(ref.id);
        },
        unpinTrack: async (id) => {
          pinnedIds.delete(id);
        },
        listPinnedTrackIds: () => [...pinnedIds],
      },
      fetch: async (url) => {
        if (url.includes("/prewarm")) return jsonResponse({ ok: true });
        return jsonResponse({});
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_pin" });
    store.playQueue([sampleTrack], 0, "Library", true);
    store.setAppVisible(false);
    events.length = 0;
    store.setAppVisible(true);

    expect(events).toEqual(["refresh", `revalidate:${sampleTrack.id}`]);
    store.dispose();
  });

  it("revalidates a pinned track when playback moves to it", () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const trackB: Track = { ...sampleTrack, id: "trk_2" as TrackId, title: "Houdini" };
    const pinnedIds = new Set<string>([trackB.id]);
    const revalidated: Array<string> = [];
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.audio` : null),
        revalidateLocalTrack: (id) => {
          revalidated.push(id);
        },
        pinTrack: async (ref) => {
          pinnedIds.add(ref.id);
        },
        unpinTrack: async (id) => {
          pinnedIds.delete(id);
        },
        listPinnedTrackIds: () => [...pinnedIds],
      },
      fetch: async (url) => {
        if (url.includes("/prewarm")) return jsonResponse({ ok: true });
        return jsonResponse({});
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_pin" });
    store.playQueue([sampleTrack, trackB], 0, "Library", true);
    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        currentIndex: 1,
        activeTrackId: trackB.id,
        durationMs: trackB.durationMs,
      }),
    );

    expect(revalidated).toContain(trackB.id);
    store.dispose();
  });

  it("streams 128k Opus on metered cellular unless cellularLossless is enabled, always pins lossless, and prewarms next track", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const prewarmedUrls: Array<string> = [];
    const prewarmRequests: Array<string> = [];
    const pinnedRefs: Array<GraceAudioTrackRef> = [];
    const pinnedIds = new Set<string>();
    let metered = true;

    const trackB: Track = { ...sampleTrack, id: "trk_2" as TrackId, title: "Houdini" };
    const audioWithPrewarm: GraceAudioHost = {
      ...audio.host,
      prewarmUrl: (url) => {
        prewarmedUrls.push(url);
      },
    };

    const store = new GraceClientStore({
      storage,
      audio: audioWithPrewarm,
      isNetworkMetered: () => metered,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.audio` : null),
        pinTrack: async (ref) => {
          pinnedRefs.push(ref);
          pinnedIds.add(ref.id);
        },
        unpinTrack: async (id) => {
          pinnedIds.delete(id);
        },
        listPinnedTrackIds: () => [...pinnedIds],
      },
      fetch: async (url) => {
        if (url.includes("/prewarm")) {
          prewarmRequests.push(url);
          return jsonResponse({ ok: true });
        }
        return jsonResponse({
          trackIds: [],
          entries: [],
          upsertedTracks: [],
          removedTrackIds: [],
          fromCursor: 0,
          cursor: 0,
          hasMore: false,
        });
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
    store.playQueue([sampleTrack, trackB], 0, "Library", true);

    expect(audio.getQueue()[0]?.streamUrl).toBe(
      "https://grace.c-137.me/api/tracks/trk_1/stream?format=opus&bitrate=128",
    );
    expect(store.isTrackStreamingOpus(sampleTrack)).toBe(true);
    expect(prewarmRequests).toContain(
      "https://grace.c-137.me/api/tracks/trk_2/prewarm?format=opus&bitrate=128",
    );
    expect(prewarmedUrls).toContain(
      "https://grace.c-137.me/api/tracks/trk_2/stream?format=opus&bitrate=128",
    );

    // Offline pin ALWAYS downloads lossless even while metered and cellularLossless is false.
    await store.togglePinTrack(sampleTrack);
    expect(pinnedRefs[0]?.streamUrl).toBe("https://grace.c-137.me/api/tracks/trk_1/stream");
    expect(store.isTrackStreamingOpus(sampleTrack)).toBe(false);

    // Enabling cellularLossless switches unpinned upcoming tracks to lossless and re-prewarms lossless.
    store.setCellularLossless(true);
    expect(store.getSnapshot().cellularLossless).toBe(true);
    expect(store.isTrackStreamingOpus(trackB)).toBe(false);
    expect(audio.getQueue()[1]?.streamUrl).toBe("https://grace.c-137.me/api/tracks/trk_2/stream");
    expect(prewarmedUrls).toContain("https://grace.c-137.me/api/tracks/trk_2/stream");

    store.dispose();
  });

  it("reattaches to live native playback without calling setQueue, prewarms adjacent tracks, and uses seekToIndex", async () => {
    const storage = makeStorage();
    const trackA: Track = { ...sampleTrack, id: "trk_a" as TrackId, title: "Alpha" };
    const trackB: Track = { ...sampleTrack, id: "trk_b" as TrackId, title: "Beta" };
    const trackC: Track = { ...sampleTrack, id: "trk_c" as TrackId, title: "Gamma" };

    storage.setItem(
      "grace.connection.v1",
      JSON.stringify({ serverUrl: "https://grace.c-137.me", token: "tok_live" }),
    );
    storage.setItem("grace.catalog.v1", JSON.stringify([trackA, trackB, trackC]));
    // Persisted queue was at index 0, while background service advanced to trk_b (index 1).
    storage.setItem(
      "grace.playback.v1",
      JSON.stringify({
        queueIds: [trackA.id, trackB.id, trackC.id],
        queueIndex: 0,
        queueSourceLabel: "Favorites",
        shuffle: false,
        repeatMode: "off",
        lyricsOffsetMs: 0,
      }),
    );

    const setQueueCalls: Array<unknown> = [];
    const seekToIndexCalls: Array<{ index: number; pos: number; autoPlay: boolean }> = [];
    const prewarmedUrls: Array<string> = [];
    const fakeAudio = makeFakeAudio();
    const liveAudio: GraceAudioHost = {
      ...fakeAudio.host,
      setQueue: (...args) => {
        setQueueCalls.push(args);
        fakeAudio.host.setQueue(...args);
      },
      seekToIndex: (index, pos, autoPlay) => {
        seekToIndexCalls.push({ index, pos, autoPlay });
      },
      prewarmUrl: (url) => {
        prewarmedUrls.push(url);
      },
      getSnapshot: () =>
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 42_000,
          durationMs: trackB.durationMs,
          currentIndex: 1,
          activeTrackId: trackB.id,
        }),
    };

    const store = new GraceClientStore({
      storage,
      audio: liveAudio,
      fetch: async () => jsonResponse({}, 404),
    });

    // Must reattach to live track B without calling setQueue (which would pause/reset playback).
    expect(setQueueCalls).toHaveLength(0);
    expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);
    expect(store.getSnapshot().queueIndex).toBe(1);
    expect(store.getSnapshot().audio.isPlaying).toBe(true);
    // Both next (trk_c) and previous (trk_a) must be prewarmed.
    expect(prewarmedUrls).toContain("https://grace.c-137.me/api/tracks/trk_c/stream");
    expect(prewarmedUrls).toContain("https://grace.c-137.me/api/tracks/trk_a/stream");

    // Jumping to previous track uses fast seekToIndex instead of re-marshaling full setQueue.
    store.jumpToQueueIndex(0);
    expect(setQueueCalls).toHaveLength(0);
    expect(seekToIndexCalls).toEqual([{ index: 0, pos: 0, autoPlay: true }]);
    store.dispose();
  });

  it("reattaches live On Demand queues via getLiveQueue and preserves paused session on stale remote revision", async () => {
    const storage = makeStorage();
    const trackA: Track = { ...sampleTrack, id: "trk_a" as TrackId, title: "Alpha" };

    storage.setItem(
      "grace.connection.v1",
      JSON.stringify({ serverUrl: "https://grace.c-137.me", token: "tok_live" }),
    );
    storage.setItem("grace.catalog.v1", JSON.stringify([trackA]));
    storage.setItem(
      "grace.playback.v1",
      JSON.stringify({
        queueIds: [trackA.id],
        queueIndex: 0,
        queueSourceLabel: "On Demand",
        shuffle: false,
        repeatMode: "all",
        lyricsOffsetMs: 0,
        queueRevision: 12,
        queueMembershipRevision: 12,
      }),
    );

    const setQueueCalls: Array<unknown> = [];
    const seekToIndexCalls: Array<{ index: number; pos: number; autoPlay: boolean }> = [];
    const fakeAudio = makeFakeAudio();
    const liveAudio: GraceAudioHost = {
      ...fakeAudio.host,
      setQueue: (...args) => {
        setQueueCalls.push(args);
        fakeAudio.host.setQueue(...args);
      },
      seekToIndex: (index, pos, autoPlay) => {
        seekToIndexCalls.push({ index, pos, autoPlay });
      },
      getSnapshot: () =>
        makeAudioSnapshot({
          positionMs: 1_500,
          durationMs: 200_000,
          currentIndex: 0,
          activeTrackId: "od_live_1",
        }),
      getLiveQueue: () => [
        {
          id: "od_live_1",
          title: "Neon Sky",
          artist: "Vesper",
          album: "Single",
          durationMs: 200_000,
          streamUrl: "https://grace.c-137.me/api/discovery/youtube/vidLive99/stream",
          coverUrl: "https://grace.c-137.me/api/discovery/cover?url=abc",
          authHeader: "Bearer tok_live",
          replayGainDb: null,
          replayGainPeak: null,
          isFavorite: false,
        },
        {
          id: trackA.id,
          title: trackA.title,
          artist: trackA.artist,
          album: trackA.album,
          durationMs: trackA.durationMs,
          streamUrl: "https://grace.c-137.me/api/tracks/trk_a/stream",
          coverUrl: null,
          authHeader: "Bearer tok_live",
          replayGainDb: null,
          replayGainPeak: null,
          isFavorite: false,
        },
      ],
    };

    const store = new GraceClientStore({
      storage,
      audio: liveAudio,
      fetch: async (url) => {
        if (url.includes("/api/sync?")) {
          return makeSyncResponse([trackA]);
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return makeStatsResponse();
        }
        if (url.includes("/api/queue")) {
          return jsonResponse({
            userId: "usr_1",
            trackIds: [trackA.id],
            currentIndex: 0,
            positionMs: 500,
            isPlaying: false,
            revision: 12,
            membershipRevision: 12,
            updatedAtMs: 1,
          });
        }
        return jsonResponse({}, 404);
      },
    });

    // Live queue including od_live_1 must be recovered intact without setQueue.
    expect(store.getSnapshot().currentTrack?.id).toBe("od_live_1");
    expect(store.getSnapshot().queue).toHaveLength(2);
    expect(store.getSnapshot().onDemand["od_live_1"]?.youtubeVideoId).toBe("vidLive99");

    // Syncing with an unchanged remote revision (12 <= 12) must not clobber paused live playback.
    await store.syncAll();
    expect(setQueueCalls).toHaveLength(0);
    expect(store.getSnapshot().currentTrack?.id).toBe("od_live_1");

    // Repeat-all previous at index 0 wraps to last track via seekToIndex without setQueue.
    store.previous();
    expect(seekToIndexCalls).toEqual([{ index: 1, pos: 0, autoPlay: true }]);
    expect(setQueueCalls).toHaveLength(0);

    // Repeat-all next at last track wraps to index 0 via seekToIndex without setQueue.
    store.next();
    expect(seekToIndexCalls).toEqual([
      { index: 1, pos: 0, autoPlay: true },
      { index: 0, pos: 0, autoPlay: true },
    ]);
    expect(setQueueCalls).toHaveLength(0);
    store.dispose();
  });

  it("next() ignores stale ticks from the previous track while accepting an immediate auto-skip forward", () => {
    const storage = makeStorage();
    const fake = makeFakeAudio();
    const audio: GraceAudioHost = {
      ...fake.host,
      // Native next() transitions report asynchronously; the test drives those ticks manually.
      next: () => {},
    };

    const trackA: Track = { ...sampleTrack, id: "trk_a" as TrackId, title: "A" };
    const trackB: Track = { ...sampleTrack, id: "trk_b" as TrackId, title: "B" };
    const trackC: Track = { ...sampleTrack, id: "trk_c" as TrackId, title: "C" };

    const store = new GraceClientStore({
      storage,
      audio,
      fetch: async () => jsonResponse({}, 404),
    });

    store.playQueue([trackA, trackB, trackC], 0, "Favorites", true);
    fake.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 2_000,
        durationMs: trackA.durationMs,
        currentIndex: 0,
        activeTrackId: trackA.id,
      }),
    );

    store.next();
    // Stale tick from trackA is suppressed while transitioning to trackB.
    fake.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 2_100,
        durationMs: trackA.durationMs,
        currentIndex: 0,
        activeTrackId: trackA.id,
      }),
    );
    expect(store.getSnapshot().audio.activeTrackId).toBe(trackB.id);

    // If native auto-skips straight past broken trackB to trackC, accept trackC immediately.
    fake.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        durationMs: trackC.durationMs,
        currentIndex: 2,
        activeTrackId: trackC.id,
      }),
    );
    expect(store.getSnapshot().currentTrack?.id).toBe(trackC.id);
    expect(store.getSnapshot().queueIndex).toBe(2);
    expect(store.getSnapshot().audio.isPlaying).toBe(true);
    store.dispose();
  });

  it("never auto-skips on manual previous() or next(), while still auto-skipping on natural forward advance", () => {
    const storage = makeStorage();
    const fake = makeFakeAudio();
    let nextCalls = 0;
    let prevCalls = 0;
    const audio: GraceAudioHost = {
      ...fake.host,
      next: () => {
        nextCalls += 1;
      },
      previous: () => {
        prevCalls += 1;
      },
    };

    const trackSober: Track = { ...sampleTrack, id: "trk_sober" as TrackId, title: "Sober" };
    const trackDangerous: Track = {
      ...sampleTrack,
      id: "trk_dangerous" as TrackId,
      title: "Dangerous Woman",
    };
    const trackThird: Track = { ...sampleTrack, id: "trk_third" as TrackId, title: "Third" };

    const store = new GraceClientStore({
      storage,
      audio,
      fetch: async () => jsonResponse({}, 404),
    });
    store.setMlSettings({ autoSkipHighRisk: true, autoSkipThreshold: 0.7 });

    // Force evaluateAutoSkip to flag trackSober as high-risk.
    const telemetry = (
      store as unknown as {
        telemetry: {
          evaluateAutoSkip: (
            track: Track,
            trigger: string,
            ctx: unknown,
          ) => {
            shouldAutoSkip: boolean;
            skipProbability: number;
            confidence: number;
            reason: string | null;
          };
        };
      }
    ).telemetry;
    const originalEval = telemetry.evaluateAutoSkip.bind(telemetry);
    telemetry.evaluateAutoSkip = (track, trigger, ctx) =>
      track.id === trackSober.id
        ? { shouldAutoSkip: true, skipProbability: 0.92, confidence: 0.9, reason: "high risk" }
        : originalEval(track, trigger, ctx);

    store.playQueue([trackSober, trackDangerous, trackThird], 1, "Favorites", true);
    fake.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 1_000,
        durationMs: trackDangerous.durationMs,
        currentIndex: 1,
        activeTrackId: trackDangerous.id,
      }),
    );

    // Pressing previous() to go back to high-risk trackSober must NOT auto-skip forward again.
    store.previous();
    expect(prevCalls).toBe(1);
    expect(nextCalls).toBe(0);
    fake.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 0,
        durationMs: trackSober.durationMs,
        currentIndex: 0,
        activeTrackId: trackSober.id,
      }),
    );
    expect(store.getSnapshot().currentTrack?.id).toBe(trackSober.id);
    expect(store.getSnapshot().queueIndex).toBe(0);
    expect(nextCalls).toBe(0);

    // Pressing manual next() into a high-risk track must also NOT auto-skip past it.
    store.playQueue([trackThird, trackSober, trackDangerous], 0, "Favorites", true);
    fake.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 1_000,
        durationMs: trackThird.durationMs,
        currentIndex: 0,
        activeTrackId: trackThird.id,
      }),
    );
    store.next();
    expect(nextCalls).toBe(1);
    fake.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 0,
        durationMs: trackSober.durationMs,
        currentIndex: 1,
        activeTrackId: trackSober.id,
      }),
    );
    expect(store.getSnapshot().currentTrack?.id).toBe(trackSober.id);
    expect(nextCalls).toBe(1);

    // Natural forward advance (no manual skip source) into trackSober DOES still auto-skip forward.
    store.playQueue([trackThird, trackSober, trackDangerous], 0, "Favorites", true);
    fake.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: trackThird.durationMs - 200,
        durationMs: trackThird.durationMs,
        currentIndex: 0,
        activeTrackId: trackThird.id,
      }),
    );
    fake.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 0,
        durationMs: trackSober.durationMs,
        currentIndex: 1,
        activeTrackId: trackSober.id,
      }),
    );
    expect(nextCalls).toBe(2);
    store.dispose();
  });

  it("populates and persists favorite timestamps on sync and toggleFavorite, and applies tiered shuffle", async () => {
    vi.useFakeTimers();
    const nowMs = Date.UTC(2026, 6, 15, 12, 0, 0);
    const msPerDay = 86_400_000;
    const msPerWeek = 7 * msPerDay;
    vi.setSystemTime(nowMs);

    const storage = makeStorage();
    const audio = makeFakeAudio();
    const favRecentTrack: Track = {
      ...sampleTrack,
      id: "trk_fav_recent" as TrackId,
      title: "Recent Favorite",
      updatedAtMs: nowMs - 10 * msPerWeek,
    };
    const favOlderTrack: Track = {
      ...sampleTrack,
      id: "trk_fav_older" as TrackId,
      title: "Older Favorite",
      updatedAtMs: nowMs - 10 * msPerWeek,
    };
    const libTrack: Track = {
      ...sampleTrack,
      id: "trk_lib" as TrackId,
      title: "Library Track",
      updatedAtMs: nowMs - 10 * msPerWeek,
    };
    const toggledTrack: Track = {
      ...sampleTrack,
      id: "trk_toggled" as TrackId,
      title: "Toggled Favorite",
      updatedAtMs: nowMs - 10 * msPerWeek,
    };

    const serverFavorites: Record<string, number> = {
      [favRecentTrack.id]: nowMs - 2 * msPerDay,
      [favOlderTrack.id]: nowMs - 3 * msPerWeek,
    };

    try {
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        fetch: async (url, init) => {
          if (url.includes("/api/sync?")) {
            return makeSyncResponse([libTrack, favOlderTrack, favRecentTrack, toggledTrack]);
          }
          if (url.includes("/api/favorites")) {
            return jsonResponse({
              trackIds: Object.keys(serverFavorites),
              favoritedAtMs: serverFavorites,
            });
          }
          if (url.includes("/favorite")) {
            const trackId = url.split("/api/tracks/")[1]?.split("/")[0] ?? "";
            if (init?.method === "PUT") {
              serverFavorites[trackId] = nowMs;
            } else if (init?.method === "DELETE") {
              delete serverFavorites[trackId];
            }
            return jsonResponse({
              trackIds: Object.keys(serverFavorites),
              favoritedAtMs: serverFavorites,
            });
          }
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) {
            return makeStatsResponse({ trackCount: 4 });
          }
          return jsonResponse({});
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_shuffle" });
      await vi.advanceTimersByTimeAsync(10);

      // syncAll() populates favoriteAddedAtMs and persists it.
      expect(store.getSnapshot().favoriteAddedAtMs.get(favRecentTrack.id)).toBe(
        nowMs - 2 * msPerDay,
      );
      expect(store.getSnapshot().favoriteAddedAtMs.get(favOlderTrack.id)).toBe(
        nowMs - 3 * msPerWeek,
      );
      expect(
        JSON.parse(storage.getItem("grace.favoriteSnapshot.v1") ?? "{}").favoriteAddedAtMs,
      ).toEqual({
        [favRecentTrack.id]: nowMs - 2 * msPerDay,
        [favOlderTrack.id]: nowMs - 3 * msPerWeek,
      });

      // toggleFavorite() updates favoriteAddedAtMs immediately and appends a small journal entry.
      vi.setSystemTime(nowMs + 5_000);
      await store.toggleFavorite(toggledTrack.id);
      expect(store.getSnapshot().favoriteIds.has(toggledTrack.id)).toBe(true);
      expect(store.getSnapshot().favoriteAddedAtMs.get(toggledTrack.id)).toBe(nowMs + 5_000);
      expect(JSON.parse(storage.getItem("grace.favoriteJournal.v1.1") ?? "null")).toEqual([
        toggledTrack.id,
        1,
        nowMs + 5_000,
      ]);

      await store.toggleFavorite(toggledTrack.id);
      expect(store.getSnapshot().favoriteIds.has(toggledTrack.id)).toBe(false);
      expect(store.getSnapshot().favoriteAddedAtMs.has(toggledTrack.id)).toBe(false);
      expect(JSON.parse(storage.getItem("grace.favoriteJournal.v1.2") ?? "null")?.[1]).toBe(0);

      // updateShuffleConfig() persists config and playShuffledQueue() applies tiered order.
      const tieredConfig = {
        mode: "tiered" as const,
        tiers: [
          { id: "t1", source: "favorites" as const, order: "recent" as const, withinWeeks: 1 },
          { id: "t2", source: "favorites" as const, order: "recent" as const, withinWeeks: null },
          { id: "t3", source: "library" as const, order: "random" as const, withinWeeks: null },
        ],
      };
      store.updateShuffleConfig(tieredConfig);
      expect(store.getSnapshot().shuffleConfig).toEqual(tieredConfig);
      expect(JSON.parse(storage.getItem("grace.shuffleConfig.v1") ?? "{}")).toEqual(tieredConfig);

      store.playShuffledQueue([libTrack, favOlderTrack, favRecentTrack], "Library", true);
      expect(store.getSnapshot().shuffle).toBe(true);
      expect(store.getSnapshot().queueIndex).toBe(0);
      expect(store.getSnapshot().queueSourceLabel).toBe("Library");
      expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([
        favRecentTrack.id,
        favOlderTrack.id,
        libTrack.id,
      ]);

      // Updating shuffleConfig while shuffle is active re-shuffles the upcoming queue.
      const singleLibraryConfig = {
        mode: "tiered" as const,
        tiers: [
          { id: "t_lib", source: "library" as const, order: "random" as const, withinWeeks: null },
        ],
      };
      store.updateShuffleConfig(singleLibraryConfig);
      expect(store.getSnapshot().shuffleConfig).toEqual(singleLibraryConfig);
      expect(JSON.parse(storage.getItem("grace.shuffleConfig.v1") ?? "{}")).toEqual(
        singleLibraryConfig,
      );
      expect(store.getSnapshot().queue[0]?.id).toBe(favRecentTrack.id);
      expect(
        store
          .getSnapshot()
          .queue.map((t) => t.id)
          .sort(),
      ).toEqual([favRecentTrack.id, favOlderTrack.id, libTrack.id].sort());

      // Rehydrating a fresh store restores favoriteAddedAtMs and shuffleConfig from storage.
      store.updateShuffleConfig(tieredConfig);
      store.dispose();

      const restoredStore = new GraceClientStore({
        storage,
        audio: audio.host,
        fetch: async () => jsonResponse({}),
      });
      expect(restoredStore.getSnapshot().favoriteAddedAtMs.get(favRecentTrack.id)).toBe(
        nowMs - 2 * msPerDay,
      );
      expect(restoredStore.getSnapshot().shuffleConfig).toEqual(tieredConfig);
      restoredStore.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("long-press shuffle temporarily ignores tiering without mutating persisted shuffleConfig", () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async () => jsonResponse({}, 404),
    });

    const tracks: Array<Track> = Array.from({ length: 12 }, (_, idx) => ({
      ...sampleTrack,
      id: `trk_tier_${idx}` as TrackId,
      title: `Track ${idx}`,
    }));

    // Persist tiered shuffle favoring favorites first.
    store.updateShuffleConfig({
      mode: "tiered",
      tiers: [
        { id: "favs", source: "favorites", order: "random", withinWeeks: null },
        { id: "rest", source: "library", order: "random", withinWeeks: null },
      ],
      smartSkipAvoidance: true,
    });
    // Seed connection + favorites in storage so reloaded store loads them into the primary session.
    storage.setItem(
      "grace.connection.v1",
      JSON.stringify({ serverUrl: "https://grace.c-137.me", token: "tok_tier" }),
    );
    storage.setItem(
      "grace.favorites.v1",
      JSON.stringify(["trk_tier_0", "trk_tier_1", "trk_tier_2"]),
    );
    const reloaded = new GraceClientStore({
      storage,
      audio: makeFakeAudio().host,
      fetch: async () => jsonResponse({}, 404),
    });
    expect(reloaded.getSnapshot().shuffleConfig.mode).toBe("tiered");

    // Normal shuffle respects tiering: top 3 tracks are the 3 favorites.
    reloaded.playShuffledQueue(tracks, "Library", true);
    const tieredTop3 = new Set(
      reloaded
        .getSnapshot()
        .queue.slice(0, 3)
        .map((t) => t.id),
    );
    expect(tieredTop3).toEqual(new Set(["trk_tier_0", "trk_tier_1", "trk_tier_2"]));
    expect(reloaded.getSnapshot().shuffleBypassedTiering).toBe(false);

    // Long-press shuffle ignores tiering for this one shuffle without changing shuffleConfig.
    reloaded.playShuffledQueue(tracks, "Library", true, { ignoreTiering: true });
    expect(reloaded.getSnapshot().shuffle).toBe(true);
    expect(reloaded.getSnapshot().shuffleBypassedTiering).toBe(true);
    expect(reloaded.getSnapshot().statusMessage).toBe("Shuffled without tiering");
    expect(reloaded.getSnapshot().shuffleConfig.mode).toBe("tiered");

    // Long-press toggleShuffle while shuffle is already on keeps shuffle on and stays bypassed.
    reloaded.toggleShuffle({ ignoreTiering: true });
    expect(reloaded.getSnapshot().shuffle).toBe(true);
    expect(reloaded.getSnapshot().shuffleBypassedTiering).toBe(true);

    // Normal toggle off clears bypass, and next normal shuffle restores tiering.
    reloaded.toggleShuffle();
    expect(reloaded.getSnapshot().shuffle).toBe(false);
    expect(reloaded.getSnapshot().shuffleBypassedTiering).toBe(false);
    reloaded.playShuffledQueue(tracks, "Library", true);
    const restoredTop3 = new Set(
      reloaded
        .getSnapshot()
        .queue.slice(0, 3)
        .map((t) => t.id),
    );
    expect(restoredTop3).toEqual(new Set(["trk_tier_0", "trk_tier_1", "trk_tier_2"]));

    store.dispose();
    reloaded.dispose();
  });

  it("handles native volumeNext and volumePrevious commands with volume_key skip trigger", () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const trackA: Track = {
      ...sampleTrack,
      id: "trk_vol_a" as TrackId,
      title: "Pocket Track A",
    };
    const trackB: Track = {
      ...sampleTrack,
      id: "trk_vol_b" as TrackId,
      title: "Pocket Track B",
    };
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async () => jsonResponse({}),
    });

    store.playQueue([trackA, trackB], 0, "Songs", true);
    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 14_000,
        durationMs: trackA.durationMs,
        currentIndex: 0,
        activeTrackId: trackA.id,
      }),
    );
    audio.emitRemoteCommand("volumeNext");
    expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);

    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 1_500,
        durationMs: trackB.durationMs,
        currentIndex: 1,
        activeTrackId: trackB.id,
      }),
    );
    audio.emitRemoteCommand("volumePrevious");
    expect(store.getSnapshot().currentTrack?.id).toBe(trackA.id);

    store.flushPersistence();
    const rawLog = storage.getItem("grace.telemetry.local.v1");
    expect(rawLog).toBeTruthy();
    const events = JSON.parse(rawLog ?? "[]") as ReadonlyArray<{
      readonly trackId?: string;
      readonly skipSource?: string;
      readonly outcome?: string;
    }>;
    const firstSkip = events.find((e) => e.trackId === trackA.id && e.outcome === "skipped");
    expect(firstSkip?.skipSource).toBe("volume_key");

    store.dispose();
  });

  it("buildAudioTrackRef preserves every stream, cover, and auth branch with one origin/api resolution", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    let metered = true;
    const pinnedIds = new Set<string>(["trk_build_pinned"]);
    const localDup: Track = {
      ...sampleTrack,
      id: "local_build_dup" as TrackId,
      title: "Build Dup",
      artist: "Build Artist",
      album: "Build Album",
      durationMs: 200_000,
    };
    const remoteTrack: Track = {
      ...sampleTrack,
      id: "trk_build_remote" as TrackId,
      title: "Remote Build",
      coverHash: "cov_build",
    };
    const remoteDup: Track = {
      ...sampleTrack,
      id: "trk_build_dup" as TrackId,
      title: "Build Dup",
      artist: "Build Artist",
      album: "Build Album",
      durationMs: 200_500,
    };
    const remotePinned: Track = {
      ...sampleTrack,
      id: "trk_build_pinned" as TrackId,
      title: "Pinned Build",
      coverHash: "cov_pin",
    };

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      isNetworkMetered: () => metered,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.flac` : null),
        getLocalCoverUri: (id) => (pinnedIds.has(id) ? `file:///offline_covers/${id}.img` : null),
        pinTrack: async (ref) => {
          pinnedIds.add(ref.id);
        },
        unpinTrack: async (id) => {
          pinnedIds.delete(id);
        },
        listPinnedTrackIds: () => [...pinnedIds],
      },
      fetch: async (url) => {
        if (url.includes("/prewarm")) return jsonResponse({ ok: true });
        if (url.endsWith("/api/capabilities")) {
          return makeCapabilitiesResponse("env_home", "Home", {
            acquisition: true,
            sonicRadio: true,
          });
        }
        if (url.includes("/api/sync?")) {
          return makeSyncResponse([remoteTrack, remoteDup, remotePinned]);
        }
        if (url.includes("/api/favorites")) {
          return jsonResponse({ trackIds: [remoteTrack.id], favoritedAtMs: {} });
        }
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: 3 });
        return jsonResponse({}, 404);
      },
    });

    const customCoverTrack: Track = {
      ...sampleTrack,
      id: "trk_build_custom_cover" as TrackId,
      title: "Custom Cover",
      coverHash: "cov_custom",
    };
    const specialTrack: Track = {
      ...sampleTrack,
      id: "trk build/星?x#y" as TrackId,
      title: "Special Build",
      coverHash: "cov 星/a?b",
    };

    store.setLocalTracks([localDup], (id) => `file:///local/${id}.flac`);
    store.setLocalCoverResolver((id) =>
      id === localDup.id
        ? `file:///covers/${id}.jpg`
        : id === customCoverTrack.id
          ? "file:///custom/cover.jpg"
          : null,
    );
    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_build" });
    await store.syncAll();

    const remoteRef = store.buildAudioTrackRef(remoteTrack);
    expect(remoteRef.streamUrl).toBe(
      "https://grace.c-137.me/api/tracks/trk_build_remote/stream?format=opus&bitrate=128",
    );
    expect(remoteRef.coverUrl).toBe("https://grace.c-137.me/api/covers/cov_build?w=512");
    expect(remoteRef.authHeader).toBe("Bearer tok_build");
    expect(remoteRef.replayGainDb).toBe(-6.5);
    expect(remoteRef.isFavorite).toBe(true);

    const customCoverRef = store.buildAudioTrackRef(customCoverTrack);
    expect(customCoverRef.streamUrl).toBe(
      "https://grace.c-137.me/api/tracks/trk_build_custom_cover/stream?format=opus&bitrate=128",
    );
    expect(customCoverRef.coverUrl).toBe("file:///custom/cover.jpg");

    const specialRef = store.buildAudioTrackRef(specialTrack);
    expect(specialRef.streamUrl).toBe(
      "https://grace.c-137.me/api/tracks/trk%20build%2F%E6%98%9F%3Fx%23y/stream?format=opus&bitrate=128",
    );
    expect(specialRef.coverUrl).toBe(
      "https://grace.c-137.me/api/covers/cov%20%E6%98%9F%2Fa%3Fb?w=512",
    );

    const losslessRef = store.buildAudioTrackRef(remoteTrack, { forceLossless: true });
    expect(losslessRef.streamUrl).toBe("https://grace.c-137.me/api/tracks/trk_build_remote/stream");

    const localRef = store.buildAudioTrackRef(localDup);
    expect(localRef.streamUrl).toBe("file:///local/local_build_dup.flac");
    expect(localRef.coverUrl).toBe("file:///covers/local_build_dup.jpg");
    expect(localRef.authHeader).toBeNull();

    const dupRef = store.buildAudioTrackRef(remoteDup);
    expect(dupRef.streamUrl).toBe("file:///local/local_build_dup.flac");
    expect(dupRef.coverUrl).toBe("file:///covers/local_build_dup.jpg");
    expect(dupRef.authHeader).toBe("Bearer tok_build");

    const pinnedRef = store.buildAudioTrackRef(remotePinned);
    expect(pinnedRef.streamUrl).toBe("file:///offline/trk_build_pinned.flac");
    expect(pinnedRef.coverUrl).toBe("file:///offline_covers/trk_build_pinned.img?v=cov_pin");
    expect(pinnedRef.authHeader).toBe("Bearer tok_build");

    const onDemandTrack: Track = {
      ...sampleTrack,
      id: "od_yt_buildVid" as TrackId,
      title: "On Demand",
      coverHash: "https://img.example/cover.jpg",
    };
    const onDemandRef = store.buildAudioTrackRef(onDemandTrack);
    expect(onDemandRef.streamUrl).toBe(
      "https://grace.c-137.me/api/discovery/youtube/buildVid/stream",
    );
    expect(onDemandRef.coverUrl).toBe(
      "https://grace.c-137.me/api/discovery/cover?url=https%3A%2F%2Fimg.example%2Fcover.jpg",
    );
    expect(store.buildAudioTrackRef(onDemandTrack, { forceLossless: true }).streamUrl).toBe(
      "https://grace.c-137.me/api/discovery/youtube/buildVid/stream",
    );

    metered = false;
    const unmeteredRef = store.buildAudioTrackRef(remoteTrack);
    expect(unmeteredRef.streamUrl).toBe(
      "https://grace.c-137.me/api/tracks/trk_build_remote/stream",
    );
    store.dispose();
  });

  it("persists the full queue including on-demand ids so cold restore keeps the current index", () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async () => jsonResponse({}),
    });
    const odTrack: Track = {
      ...sampleTrack,
      id: "od_persist_1" as TrackId,
      codec: "opus",
      sizeBytes: 0,
    };
    const tracks = Array.from({ length: 260 }, (_, i) => ({
      ...sampleTrack,
      id: `trk_persist_${i}` as TrackId,
      title: `Persist ${i}`,
    }));
    store.playQueue([odTrack, ...tracks], 250, "Queue", false);
    const saved = JSON.parse(storage.getItem("grace.playback.v1") ?? "{}") as {
      readonly queueIds?: ReadonlyArray<string>;
      readonly queueIndex?: number;
      readonly currentTrackId?: string | null;
      readonly currentTrack?: Track;
    };
    expect(saved.queueIds).toHaveLength(261);
    expect(saved.queueIds?.[0]).toBe("od_persist_1");
    expect(saved.queueIds).toContain("od_persist_1");
    expect(saved.queueIndex).toBe(250);
    expect(saved.currentTrackId).toBe("trk_persist_249");
    expect(saved.currentTrack?.id).toBe("trk_persist_249");
    store.dispose();
  });

  it("cold-restores a track at an index past 200 and presses play on that track", () => {
    const storage = makeStorage();
    const tracks = Array.from({ length: 300 }, (_, i) => ({
      ...sampleTrack,
      id: `trk_large_${i}` as TrackId,
      title: `Large ${i}`,
    }));
    const active = tracks[250]!;
    storage.setItem(
      "grace.connection.v1",
      JSON.stringify({ serverUrl: "https://grace.c-137.me", token: "tok_large" }),
    );
    storage.setItem("grace.catalog.v1", JSON.stringify(tracks));

    const fakeAudio = makeFakeAudio();
    const store = new GraceClientStore({
      storage,
      audio: fakeAudio.host,
      fetch: async () => jsonResponse({}, 404),
    });
    store.playQueue(tracks, 250, "Songs", false);
    fakeAudio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: false,
        positionMs: 42_000,
        durationMs: active.durationMs,
        currentIndex: 250,
        activeTrackId: active.id,
      }),
    );
    store.dispose();

    const restoreCalls: Array<{
      readonly index: number;
      readonly positionMs: number;
      readonly length: number;
    }> = [];
    const playCalls: Array<string> = [];
    const coldAudio: GraceAudioHost = {
      ...makeFakeAudio().host,
      setQueue: (queue, index, positionMs) => {
        restoreCalls.push({ index, positionMs, length: queue.length });
      },
      play: () => {
        playCalls.push("play");
      },
      getSnapshot: () => makeAudioSnapshot({ activeTrackId: null, currentIndex: -1 }),
    };
    const restored = new GraceClientStore({
      storage,
      audio: coldAudio,
      fetch: async () => jsonResponse({}, 404),
    });
    expect(restored.getSnapshot().queue).toHaveLength(300);
    expect(restored.getSnapshot().queueIndex).toBe(250);
    expect(restored.getSnapshot().currentTrack?.id).toBe(active.id);
    expect(restored.getSnapshot().audio.positionMs).toBe(42_000);
    expect(restoreCalls).toEqual([{ index: 250, positionMs: 42_000, length: 300 }]);

    restored.togglePlayPause();
    expect(playCalls).toEqual(["play"]);
    expect(restored.getSnapshot().queue).toHaveLength(300);
    expect(restored.getSnapshot().currentTrack?.id).toBe(active.id);
    restored.dispose();
  });

  it("does not replace a pending restored queue with the library first track when Play is pressed early", () => {
    const storage = makeStorage();
    const remoteTrack: Track = {
      ...sampleTrack,
      id: "trk_remote_only" as TrackId,
      title: "Remote Only",
    };
    const localTrack: Track = {
      ...sampleTrack,
      id: "local_pending_1" as TrackId,
      title: "Local Pending",
    };
    storage.setItem(
      "grace.connection.v1",
      JSON.stringify({ serverUrl: "https://grace.c-137.me", token: "tok_pending" }),
    );
    storage.setItem("grace.catalog.v1", JSON.stringify([remoteTrack]));
    storage.setItem(
      "grace.playback.v1",
      JSON.stringify({
        queueIds: [localTrack.id],
        queueIndex: 0,
        currentTrackId: localTrack.id,
        currentTrack: localTrack,
        positionMs: 12_000,
      }),
    );

    const fakeAudio = makeFakeAudio();
    const realPlay = fakeAudio.host.play.bind(fakeAudio.host);
    const playCalls: Array<string> = [];
    const store = new GraceClientStore({
      storage,
      audio: {
        ...fakeAudio.host,
        play: () => {
          playCalls.push("play");
          realPlay();
        },
      },
      fetch: async () => jsonResponse({}, 404),
    });
    // The saved track snapshot resolves the metadata, but its local URI resolver is not loaded yet.
    expect(store.getSnapshot().currentTrack?.id).toBe(localTrack.id);
    store.togglePlayPause();
    expect(fakeAudio.getQueue()).toEqual([]);
    expect(playCalls).toEqual([]);

    store.setLocalTracks([localTrack], () => "file:///local-pending.flac");
    expect(store.getSnapshot().currentTrack?.id).toBe(localTrack.id);
    expect(store.getSnapshot().queueIndex).toBe(0);
    store.togglePlayPause();
    expect(fakeAudio.getQueue().map((track) => track.id)).toEqual([localTrack.id]);
    expect(playCalls).toEqual(["play"]);
    store.dispose();
  });

  it("persists playback position on throttle, pause, seek, and flush, and cold-restores it", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_767_225_600_000);
      const storage = makeStorage();
      const trackA: Track = { ...sampleTrack, id: "trk_pos_a" as TrackId, title: "Alpha" };
      const trackB: Track = {
        ...sampleTrack,
        id: "trk_pos_b" as TrackId,
        title: "Beta",
        durationMs: 120_000,
      };
      storage.setItem(
        "grace.connection.v1",
        JSON.stringify({ serverUrl: "https://grace.c-137.me", token: "tok_pos" }),
      );
      storage.setItem("grace.catalog.v1", JSON.stringify([trackA, trackB]));

      const fakeAudio = makeFakeAudio();
      const store = new GraceClientStore({
        storage,
        audio: fakeAudio.host,
        fetch: async () => jsonResponse({}, 404),
      });

      const readSaved = () =>
        JSON.parse(storage.getItem("grace.playback.v1") ?? "{}") as {
          readonly queueIndex?: number;
          readonly positionMs?: number;
        };

      store.playQueue([trackA, trackB], 1, "Favorites", true);
      expect(readSaved().positionMs).toBe(0);

      // Early active playback tick before 5s throttle window does not rewrite storage.
      fakeAudio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 1_500,
          durationMs: trackB.durationMs,
          currentIndex: 1,
          activeTrackId: trackB.id,
        }),
      );
      expect(readSaved().positionMs).toBe(0);

      // Once 5s elapse and position moved >= 1s, active tick persists positionMs.
      vi.advanceTimersByTime(5_000);
      fakeAudio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 6_500,
          durationMs: trackB.durationMs,
          currentIndex: 1,
          activeTrackId: trackB.id,
        }),
      );
      expect(readSaved().positionMs).toBe(6_500);

      // Pause persists immediately even inside the 5s window.
      fakeAudio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: false,
          positionMs: 7_250,
          durationMs: trackB.durationMs,
          currentIndex: 1,
          activeTrackId: trackB.id,
        }),
      );
      expect(readSaved().positionMs).toBe(7_250);

      // Seek persists immediately.
      store.seek(45_600);
      expect(readSaved().positionMs).toBe(45_600);

      // Disposing flushes an unpersisted position update.
      fakeAudio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 46_900,
          durationMs: trackB.durationMs,
          currentIndex: 1,
          activeTrackId: trackB.id,
        }),
      );
      expect(readSaved().positionMs).toBe(45_600);
      store.dispose();
      expect(readSaved().positionMs).toBe(46_900);

      // Cold restore with no live native playback passes saved positionMs to setQueue and state.
      const setQueueCalls: Array<{
        readonly index: number;
        readonly positionMs: number;
        readonly autoPlay: boolean;
      }> = [];
      const coldFakeAudio = makeFakeAudio();
      const coldAudio: GraceAudioHost = {
        ...coldFakeAudio.host,
        setQueue: (tracks, index, positionMs, autoPlay) => {
          setQueueCalls.push({ index, positionMs, autoPlay });
          coldFakeAudio.host.setQueue(tracks, index, positionMs, autoPlay);
        },
        getSnapshot: () => makeAudioSnapshot({ activeTrackId: null, currentIndex: -1 }),
      };
      const restored = new GraceClientStore({
        storage,
        audio: coldAudio,
        fetch: async () => jsonResponse({}, 404),
      });
      expect(setQueueCalls).toEqual([{ index: 1, positionMs: 46_900, autoPlay: false }]);
      expect(restored.getSnapshot().audio.positionMs).toBe(46_900);
      expect(restored.getSnapshot().queueIndex).toBe(1);

      // Starting a fresh queue resets saved positionMs to 0 instead of leaking the old track's position.
      restored.playQueue([trackA, trackB], 0, "Songs", false);
      expect(readSaved().positionMs).toBe(0);
      restored.dispose();

      // Cold restore clamps positionMs past track duration.
      storage.setItem(
        "grace.playback.v1",
        JSON.stringify({
          queueIds: [trackA.id, trackB.id],
          queueIndex: 1,
          queueSourceLabel: "Favorites",
          positionMs: 999_999,
          shuffle: false,
          repeatMode: "off",
          lyricsOffsetMs: 0,
        }),
      );
      const clampedCalls: Array<number> = [];
      const clampedAudio: GraceAudioHost = {
        ...makeFakeAudio().host,
        setQueue: (_tracks, _index, positionMs) => {
          clampedCalls.push(positionMs);
        },
        getSnapshot: () => makeAudioSnapshot({ activeTrackId: null, currentIndex: -1 }),
      };
      const clampedStore = new GraceClientStore({
        storage,
        audio: clampedAudio,
        fetch: async () => jsonResponse({}, 404),
      });
      expect(clampedCalls).toEqual([trackB.durationMs]);
      expect(clampedStore.getSnapshot().audio.positionMs).toBe(trackB.durationMs);
      clampedStore.dispose();

      // Cold restore ignores saved positionMs if queueIndex was clamped due to missing track.
      storage.setItem(
        "grace.playback.v1",
        JSON.stringify({
          queueIds: [trackA.id],
          queueIndex: 3,
          queueSourceLabel: "Favorites",
          positionMs: 25_000,
          shuffle: false,
          repeatMode: "off",
          lyricsOffsetMs: 0,
        }),
      );
      const fallbackCalls: Array<number> = [];
      const fallbackAudio: GraceAudioHost = {
        ...makeFakeAudio().host,
        setQueue: (_tracks, _index, positionMs) => {
          fallbackCalls.push(positionMs);
        },
        getSnapshot: () => makeAudioSnapshot({ activeTrackId: null, currentIndex: -1 }),
      };
      const fallbackStore = new GraceClientStore({
        storage,
        audio: fallbackAudio,
        fetch: async () => jsonResponse({}, 404),
      });
      expect(fallbackCalls).toEqual([0]);
      expect(fallbackStore.getSnapshot().audio.positionMs).toBe(0);
      fallbackStore.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("remaps filtered queue indices and preserves active track identity on cold restore", () => {
    const storage = makeStorage();
    const odTrack: Track = {
      ...sampleTrack,
      id: "od_filter_1" as TrackId,
      title: "OD",
      codec: "opus",
      sizeBytes: 0,
    };
    const trackA: Track = { ...sampleTrack, id: "trk_filter_a" as TrackId, title: "Alpha" };
    const trackB: Track = { ...sampleTrack, id: "trk_filter_b" as TrackId, title: "Beta" };
    storage.setItem(
      "grace.connection.v1",
      JSON.stringify({ serverUrl: "https://grace.c-137.me", token: "tok_filter" }),
    );
    storage.setItem("grace.catalog.v1", JSON.stringify([trackA, trackB]));

    const fakeAudio = makeFakeAudio();
    const store = new GraceClientStore({
      storage,
      audio: fakeAudio.host,
      fetch: async () => jsonResponse({}, 404),
    });
    store.playQueue([odTrack, trackA, trackB], 1, "Queue", true);
    fakeAudio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: false,
        positionMs: 35_000,
        durationMs: trackA.durationMs,
        currentIndex: 1,
        activeTrackId: trackA.id,
      }),
    );
    const saved = JSON.parse(storage.getItem("grace.playback.v1") ?? "{}") as {
      readonly queueIds?: ReadonlyArray<string>;
      readonly queueIndex?: number;
      readonly currentTrackId?: string | null;
      readonly positionMs?: number;
    };
    expect(saved.queueIds).toEqual([odTrack.id, trackA.id, trackB.id]);
    expect(saved.queueIndex).toBe(1);
    expect(saved.currentTrackId).toBe(trackA.id);
    expect(saved.positionMs).toBe(35_000);
    store.dispose();

    const setQueueCalls: Array<{ readonly index: number; readonly positionMs: number }> = [];
    const coldAudio: GraceAudioHost = {
      ...makeFakeAudio().host,
      setQueue: (_tracks, index, positionMs) => {
        setQueueCalls.push({ index, positionMs });
      },
      getSnapshot: () => makeAudioSnapshot({ activeTrackId: null, currentIndex: -1 }),
    };
    const restored = new GraceClientStore({
      storage,
      audio: coldAudio,
      fetch: async () => jsonResponse({}, 404),
    });
    expect(restored.getSnapshot().currentTrack?.id).toBe(trackA.id);
    expect(restored.getSnapshot().queueIndex).toBe(0);
    expect(restored.getSnapshot().audio.positionMs).toBe(35_000);
    expect(setQueueCalls).toEqual([{ index: 0, positionMs: 35_000 }]);
    restored.dispose();

    // Legacy payload without currentTrackId where a missing entry precedes the active track.
    storage.setItem(
      "grace.playback.v1",
      JSON.stringify({
        queueIds: ["trk_missing", trackA.id, trackB.id],
        queueIndex: 1,
        positionMs: 35_000,
      }),
    );
    const legacyCalls: Array<{ readonly index: number; readonly positionMs: number }> = [];
    const legacyAudio: GraceAudioHost = {
      ...makeFakeAudio().host,
      setQueue: (_tracks, index, positionMs) => {
        legacyCalls.push({ index, positionMs });
      },
      getSnapshot: () => makeAudioSnapshot({ activeTrackId: null, currentIndex: -1 }),
    };
    const legacyStore = new GraceClientStore({
      storage,
      audio: legacyAudio,
      fetch: async () => jsonResponse({}, 404),
    });
    expect(legacyStore.getSnapshot().currentTrack?.id).toBe(trackA.id);
    expect(legacyStore.getSnapshot().queueIndex).toBe(0);
    expect(legacyCalls).toEqual([{ index: 0, positionMs: 35_000 }]);
    legacyStore.dispose();
  });

  it("syncs position before async queue changes, guards stale ticks, and persists live paused seeks", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_767_225_600_000);
      const storage = makeStorage();
      const trackA: Track = { ...sampleTrack, id: "trk_async_a" as TrackId, title: "Alpha" };
      const trackB: Track = { ...sampleTrack, id: "trk_async_b" as TrackId, title: "Beta" };
      storage.setItem(
        "grace.connection.v1",
        JSON.stringify({ serverUrl: "https://grace.c-137.me", token: "tok_async" }),
      );
      storage.setItem("grace.catalog.v1", JSON.stringify([trackA, trackB]));

      const fakeAudio = makeFakeAudio();
      // Simulate Android mainHandler.post: queue operations do not emit snapshots synchronously.
      const delayedAudio: GraceAudioHost = {
        ...fakeAudio.host,
        setQueue: () => {},
        seekToIndex: () => {},
      };
      const store = new GraceClientStore({
        storage,
        audio: delayedAudio,
        fetch: async (url) => {
          if (url.includes("/api/queue/state")) {
            return jsonResponse({ revision: 2, membershipRevision: 1 });
          }
          return jsonResponse({}, 404);
        },
      });
      const readSaved = () =>
        JSON.parse(storage.getItem("grace.playback.v1") ?? "{}") as {
          readonly currentTrackId?: string | null;
          readonly positionMs?: number;
          readonly queueRevision?: number;
        };

      store.playQueue([trackA, trackB], 0, "Songs", true);
      fakeAudio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 42_000,
          durationMs: trackA.durationMs,
          currentIndex: 0,
          activeTrackId: trackA.id,
        }),
      );

      // Remove current track while native snapshot is still delayed on trackA at 42s.
      store.removeFromQueue(0);
      expect(readSaved().currentTrackId).toBe(trackB.id);
      expect(readSaved().positionMs).toBe(0);

      // Jump to trackA, receive a stale guarded tick from trackB at 42.5s, and flush.
      store.playQueue([trackA, trackB], 0, "Songs", true);
      fakeAudio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 42_500,
          durationMs: trackA.durationMs,
          currentIndex: 0,
          activeTrackId: trackA.id,
        }),
      );
      store.jumpToQueueIndex(1);
      expect(readSaved().currentTrackId).toBe(trackB.id);
      expect(readSaved().positionMs).toBe(0);
      fakeAudio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 42_500,
          durationMs: trackA.durationMs,
          currentIndex: 0,
          activeTrackId: trackA.id,
        }),
      );
      store.flushPersistence();
      expect(readSaved().currentTrackId).toBe(trackB.id);
      expect(readSaved().positionMs).toBe(0);

      // Live paused native position newer than storage is persisted on native seek and dispose.
      store.dispose();
      storage.setItem(
        "grace.playback.v1",
        JSON.stringify({
          queueIds: [trackA.id, trackB.id],
          queueIndex: 0,
          currentTrackId: trackA.id,
          positionMs: 42_000,
          queueRevision: 1,
          queueMembershipRevision: 1,
        }),
      );
      const liveFake = makeFakeAudio();
      const liveAudio: GraceAudioHost = {
        ...liveFake.host,
        setQueue: () => {},
        seekToIndex: () => {},
        getSnapshot: () =>
          makeAudioSnapshot({
            isPlaying: false,
            positionMs: 90_000,
            durationMs: trackA.durationMs,
            currentIndex: 0,
            activeTrackId: trackA.id,
          }),
      };
      const liveStore = new GraceClientStore({
        storage,
        audio: liveAudio,
        fetch: async (url) => {
          if (url.includes("/api/queue/state")) {
            return jsonResponse({ revision: 2, membershipRevision: 1 });
          }
          return jsonResponse({}, 404);
        },
      });
      liveFake.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: false,
          positionMs: 95_000,
          durationMs: trackA.durationMs,
          currentIndex: 0,
          activeTrackId: trackA.id,
        }),
      );
      expect(
        (JSON.parse(storage.getItem("grace.playback.v1") ?? "{}") as { positionMs?: number })
          .positionMs,
      ).toBe(95_000);
      liveStore.dispose();

      // Dispose flushes live paused position even with no intervening snapshot.
      storage.setItem(
        "grace.playback.v1",
        JSON.stringify({
          queueIds: [trackA.id, trackB.id],
          queueIndex: 0,
          currentTrackId: trackA.id,
          positionMs: 42_000,
          queueRevision: 1,
          queueMembershipRevision: 1,
        }),
      );
      const disposeStore = new GraceClientStore({
        storage,
        audio: liveAudio,
        fetch: async (url) => {
          if (url.includes("/api/queue/state")) {
            return jsonResponse({ revision: 2, membershipRevision: 1 });
          }
          return jsonResponse({}, 404);
        },
      });
      disposeStore.dispose();
      expect(
        (JSON.parse(storage.getItem("grace.playback.v1") ?? "{}") as { positionMs?: number })
          .positionMs,
      ).toBe(90_000);

      // Server ACK persists queueRevision alongside the newer local checkpoint.
      const revStorage = makeStorage();
      revStorage.setItem(
        "grace.connection.v1",
        JSON.stringify({ serverUrl: "https://grace.c-137.me", token: "tok_rev" }),
      );
      revStorage.setItem("grace.catalog.v1", JSON.stringify([trackA, trackB]));
      revStorage.setItem(
        "grace.playback.v1",
        JSON.stringify({
          queueIds: [trackA.id, trackB.id],
          queueIndex: 0,
          currentTrackId: trackA.id,
          positionMs: 42_000,
          queueRevision: 1,
          queueMembershipRevision: 1,
        }),
      );
      const revFake = makeFakeAudio();
      let resolveRevPatch!: (res: ReturnType<typeof jsonResponse>) => void;
      const revStore = new GraceClientStore({
        storage: revStorage,
        audio: revFake.host,
        fetch: (url) => {
          if (url.includes("/api/queue/state")) {
            return new Promise<ReturnType<typeof jsonResponse>>((resolve) => {
              resolveRevPatch = resolve;
            });
          }
          return Promise.resolve(jsonResponse({}, 404));
        },
      });
      revStore.seek(42_000);
      await vi.advanceTimersByTimeAsync(1_000);
      revFake.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 44_300,
          durationMs: trackA.durationMs,
          currentIndex: 0,
          activeTrackId: trackA.id,
        }),
      );
      revStore.flushPersistence();
      resolveRevPatch(
        jsonResponse({
          userId: "usr_1",
          currentIndex: 0,
          positionMs: 42_000,
          isPlaying: false,
          revision: 2,
          membershipRevision: 1,
          updatedAtMs: 1_767_225_601_000,
        }),
      );
      await vi.waitFor(() => {
        const current = JSON.parse(revStorage.getItem("grace.playback.v1") ?? "{}") as {
          readonly queueRevision?: number;
        };
        expect(current.queueRevision).toBe(2);
      });
      const revSaved = JSON.parse(revStorage.getItem("grace.playback.v1") ?? "{}") as {
        readonly positionMs?: number;
        readonly queueRevision?: number;
      };
      expect(revSaved.positionMs).toBe(44_300);
      expect(revSaved.queueRevision).toBe(2);
      revStore.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers cold restore for local-only libraries until local tracks and URI resolver are loaded", () => {
    const storage = makeStorage();
    const localTrack: Track = {
      ...sampleTrack,
      id: "local_1" as TrackId,
      title: "Local Song",
      durationMs: 120_000,
    };
    storage.setItem(
      "grace.playback.v1",
      JSON.stringify({
        queueIds: [localTrack.id],
        queueIndex: 0,
        currentTrackId: localTrack.id,
        queueSourceLabel: "Songs",
        positionMs: 35_000,
        shuffle: false,
        repeatMode: "off",
        lyricsOffsetMs: 0,
      }),
    );

    const setQueueCalls: Array<{
      readonly count: number;
      readonly index: number;
      readonly positionMs: number;
      readonly autoPlay: boolean;
    }> = [];
    const fakeAudio = makeFakeAudio();
    const localAudio: GraceAudioHost = {
      ...fakeAudio.host,
      setQueue: (refs, index, positionMs, autoPlay) => {
        setQueueCalls.push({ count: refs.length, index, positionMs, autoPlay });
        fakeAudio.host.setQueue(refs, index, positionMs, autoPlay);
      },
      getSnapshot: () => makeAudioSnapshot({ activeTrackId: null, currentIndex: -1 }),
    };

    const store = new GraceClientStore({
      storage,
      audio: localAudio,
      fetch: async () => jsonResponse({}, 404),
    });
    // Before local tracks load, queue is empty and flushing must not wipe saved local IDs.
    expect(store.getSnapshot().queue).toHaveLength(0);
    store.flushPersistence();
    expect(
      (JSON.parse(storage.getItem("grace.playback.v1") ?? "{}") as { queueIds?: Array<string> })
        .queueIds,
    ).toEqual([localTrack.id]);

    // Once mobile loads local tracks and URI resolver, cold restore completes with saved position.
    store.setLocalTracks([localTrack], (id) =>
      id === localTrack.id ? "file:///music/local_1.flac" : null,
    );
    expect(store.getSnapshot().currentTrack?.id).toBe(localTrack.id);
    expect(store.getSnapshot().audio.positionMs).toBe(35_000);
    expect(setQueueCalls).toEqual([{ count: 1, index: 0, positionMs: 35_000, autoPlay: false }]);
    store.dispose();
  });
});

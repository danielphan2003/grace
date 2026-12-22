import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import type {
  GraceAudioHost,
  GraceAudioSnapshot,
  GraceAudioTrackRef,
  GraceHttpResponse,
  GraceStorageHost,
} from "./host.ts";
import { DEFAULT_LYRICS_PREFS } from "./parsers.ts";
import { GraceClientStore } from "./store.ts";

const jsonResponse = (body: unknown, status = 200): GraceHttpResponse => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});

const makeMemoryStorage = (): GraceStorageHost => {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
};

const makeFakeAudio = () => {
  let snapshot: GraceAudioSnapshot = {
    isPlaying: false,
    isBuffering: false,
    positionMs: 0,
    durationMs: 0,
    currentIndex: -1,
    activeTrackId: null,
    error: null,
  };
  let queue: ReadonlyArray<GraceAudioTrackRef> = [];
  const listeners = new Set<(s: GraceAudioSnapshot) => void>();
  const emit = () => {
    for (const l of listeners) l(snapshot);
  };
  const host: GraceAudioHost = {
    setQueue: (tracks, startIndex, startPositionMs, autoPlay) => {
      queue = tracks;
      const active = tracks[startIndex];
      snapshot = {
        isPlaying: autoPlay,
        isBuffering: false,
        positionMs: startPositionMs,
        durationMs: active?.durationMs ?? 0,
        currentIndex: startIndex,
        activeTrackId: active?.id ?? null,
        error: null,
      };
      emit();
    },
    play: () => {
      snapshot = { ...snapshot, isPlaying: true };
      emit();
    },
    pause: () => {
      snapshot = { ...snapshot, isPlaying: false };
      emit();
    },
    seek: (positionMs) => {
      snapshot = { ...snapshot, positionMs };
      emit();
    },
    next: () => {
      const nextIdx = Math.min(queue.length - 1, snapshot.currentIndex + 1);
      const active = queue[nextIdx];
      snapshot = {
        ...snapshot,
        currentIndex: nextIdx,
        activeTrackId: active?.id ?? null,
        durationMs: active?.durationMs ?? 0,
        positionMs: 0,
      };
      emit();
    },
    previous: () => {
      const prevIdx = Math.max(0, snapshot.currentIndex - 1);
      const active = queue[prevIdx];
      snapshot = {
        ...snapshot,
        currentIndex: prevIdx,
        activeTrackId: active?.id ?? null,
        durationMs: active?.durationMs ?? 0,
        positionMs: 0,
      };
      emit();
    },
    setReplayGainMode: () => {},
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { host, getQueue: () => queue };
};

const sampleTrack: Track = {
  id: "trk_1" as TrackId,
  title: "Go Easy",
  artist: "Dua Lipa",
  album: "Radical Optimism",
  durationMs: 210_000,
  codec: "flac",
  sizeBytes: 30_000_000,
  replayGainTrackDb: -6.5,
  replayGainAlbumDb: -4.2,
  hasLyrics: true,
  updatedAtMs: 1_700_000_000_000,
};

describe("GraceClientStore", () => {
  it("restores known lyrics preferences and drops obsolete and invalid fields on save", () => {
    const storage = makeMemoryStorage();
    const key = "grace.lyricsPrefs.v1";
    storage.setItem(
      key,
      JSON.stringify({
        fontSizePx: 28,
        syllableSync: false,
        centerText: true,
        showTranslation: "invalid",
        obsoleteOption: true,
      }),
    );
    const store = new GraceClientStore({
      storage,
      audio: makeFakeAudio().host,
      fetch: async () => jsonResponse({}),
    });
    const restored = {
      ...DEFAULT_LYRICS_PREFS,
      fontSizePx: 28,
      syllableSync: false,
      centerText: true,
    };
    expect(store.getSnapshot().lyricsPrefs).toEqual(restored);
    store.updateLyricsPrefs({ showBackgroundVoices: false });
    expect(JSON.parse(storage.getItem(key)!)).toEqual({ ...restored, showBackgroundVoices: false });
    store.dispose();
  });

  it("syncs library, pairs with code/label, toggles favorites via PUT/DELETE, and plays On Demand songs", async () => {
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const favoriteMethods: Array<string> = [];
    let exchangeBody: Record<string, unknown> | null = null;
    let lastRepeatMode = "off";
    const hostWithExtras: GraceAudioHost = {
      ...audio.host,
      setRepeatMode: (mode) => {
        lastRepeatMode = mode;
      },
    };

    const store = new GraceClientStore({
      storage,
      audio: hostWithExtras,
      fetch: async (url, init) => {
        if (url.includes("/api/auth/mobile-exchange")) {
          exchangeBody = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
          return jsonResponse({ token: "tok_test", user: { id: "danie" } });
        }
        if (url.includes("/api/sync?")) {
          return jsonResponse({
            fromCursor: 0,
            cursor: 1,
            hasMore: false,
            upsertedTracks: [sampleTrack],
            removedTrackIds: [],
          });
        }
        if (url.includes("/api/favorites")) {
          return jsonResponse({ trackIds: ["trk_1"] });
        }
        if (url.includes("/favorite")) {
          favoriteMethods.push(init?.method ?? "GET");
          return jsonResponse({ ok: true });
        }
        if (url.includes("/api/history")) {
          return jsonResponse({ entries: [] });
        }
        if (url.includes("/api/stats")) {
          return jsonResponse({
            trackCount: 1,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
            syncCursor: 1,
          });
        }
        if (url.includes("/api/discovery/catalog/search")) {
          return jsonResponse({
            results: [
              {
                id: "6795697687",
                title: "Training Season",
                artist: "Dua Lipa",
                album: "Radical Optimism",
                durationMs: 209_000,
                artworkUrl: "https://is1-ssl.mzstatic.com/art.jpg",
              },
            ],
          });
        }
        if (url.includes("/api/discovery/youtube/match")) {
          return jsonResponse({
            best: {
              id: "LuxizOvIbog",
              title: "Dua Lipa - Training Season",
              channel: "Dua Lipa",
              durationMs: 209_000,
            },
            candidates: [],
          });
        }
        if (url.includes("/api/discovery/upgrade")) {
          return jsonResponse({
            status: "ready",
            selectedCodec: "flac",
            selectedFilename: "01 - Training Season.flac",
            upgradedTrack: sampleTrack,
          });
        }
        if (url.includes("/api/discovery/lyrics")) {
          return jsonResponse("", 404);
        }
        return jsonResponse({});
      },
    });

    await store.pairWithCode("https://music.c-137.me", "A7K-92M", "Pixel 9");
    expect(exchangeBody).toEqual({ code: "A7K-92M", label: "Pixel 9" });
    expect(store.getSnapshot().serverUrl).toBe("https://grace.c-137.me");
    await store.syncAll();

    expect(store.getSnapshot().tracks).toHaveLength(1);
    expect(store.getSnapshot().favoriteIds.has("trk_1" as TrackId)).toBe(true);

    // Unfavorite sends DELETE, re-favorite sends PUT
    await store.toggleFavorite("trk_1" as TrackId);
    await store.toggleFavorite("trk_1" as TrackId);
    expect(favoriteMethods).toEqual(["DELETE", "PUT"]);

    // ReplayGain respects mode
    store.setReplayGainMode("album");
    store.playQueue([sampleTrack], 0, "Songs", true);
    expect(audio.getQueue()[0]?.replayGainDb).toBe(-4.2);

    // Repeat mode propagates to audio host
    store.cycleRepeatMode();
    expect(lastRepeatMode).toBe("all");

    // On Demand search hits /api/discovery/catalog/search and prefixes od_
    await store.searchOnDemand("Training Season");
    expect(store.getSnapshot().onDemandResults).toHaveLength(1);

    await store.playOnDemand(store.getSnapshot().onDemandResults[0]!);
    expect(store.getSnapshot().currentTrack?.id).toBe("od_6795697687");
    expect(audio.getQueue()[0]?.streamUrl).toBe(
      "https://grace.c-137.me/api/discovery/youtube/LuxizOvIbog/stream",
    );
    expect(audio.getQueue()[0]?.coverUrl).toContain("/api/discovery/cover?url=");

    // Saved on-demand tracks store a server cover hash and must resolve via /api/covers/:hash
    const savedOnDemandTrack: Track = {
      ...sampleTrack,
      id: "od_99887766" as TrackId,
      coverHash: "deadbeef0123456789abcdef",
    };
    expect(store.getTrackCoverUrl(savedOnDemandTrack, 128)).toBe(
      "https://grace.c-137.me/api/covers/deadbeef0123456789abcdef?w=128",
    );

    store.updateLyricsPrefs({ syllableSync: false });
    expect(store.getSnapshot().lyricsPrefs.syllableSync).toBe(false);
    store.dispose();
  });

  it("replaces HTML sign-in pages with an actionable error instead of raw JSON parse failure", async () => {
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("JSON Parse error: Unexpected character: <");
        },
        text: async () => "<!doctype html><html><body>Sign in</body></html>",
      }),
    });

    await expect(store.connectWithToken("https://grace.c-137.me", "grc_test")).rejects.toThrow(
      "Server returned an HTML sign-in page",
    );
    store.dispose();
  });

  it("ignores stale audio ticks from the previous track during an async queue switch", () => {
    const storage = makeMemoryStorage();
    const listeners = new Set<(s: GraceAudioSnapshot) => void>();
    let snapshot: GraceAudioSnapshot = {
      isPlaying: false,
      isBuffering: false,
      positionMs: 0,
      durationMs: 0,
      currentIndex: -1,
      activeTrackId: null,
      error: null,
    };
    const emit = (next: GraceAudioSnapshot) => {
      snapshot = next;
      for (const l of listeners) l(snapshot);
    };
    const audio: GraceAudioHost = {
      setQueue: () => {
        // Native audio queue transitions happen asynchronously on Android's MediaController thread.
      },
      play: () => {},
      pause: () => {},
      seek: () => {},
      next: () => {},
      previous: () => {},
      setReplayGainMode: () => {},
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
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
    emit({
      isPlaying: true,
      isBuffering: false,
      positionMs: 12_000,
      durationMs: sampleTrack.durationMs,
      currentIndex: 0,
      activeTrackId: sampleTrack.id,
      error: null,
    });
    expect(store.getSnapshot().currentTrack?.id).toBe(sampleTrack.id);

    // User switches to trackB while a stale tick for sampleTrack arrives from the native thread.
    store.jumpToQueueIndex(1);
    emit({
      isPlaying: true,
      isBuffering: false,
      positionMs: 12_500,
      durationMs: sampleTrack.durationMs,
      currentIndex: 0,
      activeTrackId: sampleTrack.id,
      error: null,
    });
    expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);
    expect(store.getSnapshot().queueIndex).toBe(1);

    // Once native confirms trackB, normal audio state updates flow through.
    emit({
      isPlaying: true,
      isBuffering: false,
      positionMs: 300,
      durationMs: trackB.durationMs,
      currentIndex: 1,
      activeTrackId: trackB.id,
      error: null,
    });
    expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);
    expect(store.getSnapshot().audio.positionMs).toBe(300);
    store.dispose();
  });

  it("auto-recovers from offline mode and re-syncs once the server is reachable again", async () => {
    vi.useFakeTimers();
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    let online = false;
    let wsCreatedCount = 0;
    let syncCalls = 0;

    try {
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        createWebSocket: () => {
          wsCreatedCount += 1;
          return {
            addEventListener: () => {},
            close: () => {},
          };
        },
        fetch: async (url) => {
          if (!online) {
            throw new Error("Network unreachable");
          }
          if (url.includes("/api/auth/ws-ticket")) {
            return jsonResponse({ ticket: "tkt_recover" });
          }
          if (url.includes("/api/sync?")) {
            syncCalls += 1;
            return jsonResponse({
              fromCursor: 0,
              cursor: 1,
              hasMore: false,
              upsertedTracks: [sampleTrack],
              removedTrackIds: [],
            });
          }
          if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) {
            return jsonResponse({
              trackCount: 1,
              albumCount: 1,
              artistCount: 1,
              memoryCount: 0,
              syncCursor: 1,
            });
          }
          return jsonResponse({});
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
      await vi.advanceTimersByTimeAsync(10);
      expect(store.getSnapshot().syncStatus).toBe("offline");

      // Server comes back online; advancing past the 1s reconnect delay recovers automatically.
      online = true;
      await vi.advanceTimersByTimeAsync(1_500);

      expect(wsCreatedCount).toBe(1);
      expect(syncCalls).toBeGreaterThan(0);
      expect(store.getSnapshot().syncStatus).toBe("live");
      expect(store.getSnapshot().statusMessage).toBeNull();
      expect(store.getSnapshot().tracks).toHaveLength(1);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams 128k Opus on metered cellular unless cellularLossless is enabled, always pins lossless, and prewarms next track", async () => {
    const storage = makeMemoryStorage();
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

    metered = false;
    store.dispose();
  });

  it("pins offline covers and lyrics, falls back offline, and invalidates stale or deleted pins on sync", async () => {
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const pinnedIds = new Set<string>();
    const localCovers = new Map<string, string>();
    const localLyrics = new Map<string, string>();
    let pinCount = 0;
    let lyricsNetworkOnline = true;
    let serverPhase: "initial" | "upgraded" | "removed" = "initial";

    const trackWithCover: Track = {
      ...sampleTrack,
      coverHash: "cov_abc",
      audioUpdatedAtMs: 1_000,
    };
    const trackUpgraded: Track = {
      ...trackWithCover,
      sizeBytes: 35_000_000,
      audioUpdatedAtMs: 2_000,
    };

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.audio` : null),
        getLocalCoverUri: (id) => localCovers.get(id) ?? null,
        pinCover: async (id) => {
          localCovers.set(id, `file:///offline_covers/${id}.img`);
        },
        getLocalLyrics: (id) => localLyrics.get(id) ?? null,
        saveLocalLyrics: (id, json) => {
          localLyrics.set(id, json);
        },
        pinTrack: async (ref) => {
          pinCount += 1;
          pinnedIds.add(ref.id);
        },
        unpinTrack: async (id) => {
          pinnedIds.delete(id);
          localCovers.delete(id);
          localLyrics.delete(id);
        },
        listPinnedTrackIds: () => [...pinnedIds],
      },
      fetch: async (url) => {
        if (url.includes("/lyrics")) {
          if (!lyricsNetworkOnline) throw new Error("Offline");
          return jsonResponse({
            trackId: trackWithCover.id,
            format: "lrc",
            source: "embedded",
            synced: true,
            lines: [{ startMs: 1000, text: "Hello offline world" }],
          });
        }
        if (url.includes("/api/sync?")) {
          if (serverPhase === "initial") {
            return jsonResponse({
              fromCursor: 0,
              cursor: 1,
              hasMore: false,
              upsertedTracks: [trackWithCover],
              removedTrackIds: [],
            });
          }
          if (serverPhase === "upgraded") {
            return jsonResponse({
              fromCursor: 1,
              cursor: 2,
              hasMore: false,
              upsertedTracks: [trackUpgraded],
              removedTrackIds: [],
            });
          }
          return jsonResponse({
            fromCursor: 2,
            cursor: 3,
            hasMore: false,
            upsertedTracks: [],
            removedTrackIds: [trackWithCover.id],
          });
        }
        if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return jsonResponse({
            trackCount: serverPhase === "removed" ? 0 : 1,
            albumCount: serverPhase === "removed" ? 0 : 1,
            artistCount: serverPhase === "removed" ? 0 : 1,
            memoryCount: 0,
            syncCursor: serverPhase === "initial" ? 1 : serverPhase === "upgraded" ? 2 : 3,
          });
        }
        return jsonResponse({}, 404);
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
    await store.syncAll();

    await store.pinTrack(trackWithCover);
    // Calling pinTrack again for an already-pinned track must not redownload or unpin.
    await store.pinTrack(trackWithCover);
    expect(pinCount).toBe(1);
    expect(store.getTrackCoverUrl(trackWithCover, 512)).toBe("file:///offline_covers/trk_1.img");

    // Offline lyrics fallback serves cached lyrics when network throws.
    store.playQueue([trackWithCover], 0, "Library", false);
    lyricsNetworkOnline = false;
    await store.loadLyricsForTrack(trackWithCover);
    expect(store.getSnapshot().lyricsStatus).toBe("ready");
    expect(store.getSnapshot().lyrics?.lines[0]?.text).toBe("Hello offline world");

    // Revised audio triggers re-pin; server deletion unpins automatically.
    serverPhase = "upgraded";
    await store.syncAll();
    await vi.waitFor(() => expect(pinCount).toBe(2));

    serverPhase = "removed";
    await store.syncAll();
    await vi.waitFor(() => {
      expect(store.getSnapshot().pinnedTrackIds.has(trackWithCover.id)).toBe(false);
      expect(pinnedIds.has(trackWithCover.id)).toBe(false);
    });
    store.dispose();
  });

  it("queues failed favorite toggles and play events offline and replays them before reading server state", async () => {
    const storage = makeMemoryStorage();
    const audioListeners = new Set<(s: GraceAudioSnapshot) => void>();
    const audio: GraceAudioHost = {
      ...makeFakeAudio().host,
      subscribe: (l) => {
        audioListeners.add(l);
        return () => audioListeners.delete(l);
      },
    };
    const callOrder: Array<string> = [];
    let online = false;
    const serverFavs = new Set<TrackId>();

    const store = new GraceClientStore({
      storage,
      audio,
      fetch: async (url, init) => {
        if (!online) throw new Error("Offline");
        if (url.includes("/favorite") && init?.method === "PUT") {
          callOrder.push("PUT /favorite");
          serverFavs.add(sampleTrack.id);
          return jsonResponse({ ok: true });
        }
        if (url.includes("/api/history/play")) {
          callOrder.push("POST /history/play");
          return jsonResponse({ ok: true });
        }
        if (url.includes("/api/sync?")) {
          return jsonResponse({
            fromCursor: 0,
            cursor: 1,
            hasMore: false,
            upsertedTracks: [sampleTrack],
            removedTrackIds: [],
          });
        }
        if (url.includes("/api/favorites")) {
          callOrder.push("GET /favorites");
          return jsonResponse({ trackIds: [...serverFavs] });
        }
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return jsonResponse({
            trackCount: 1,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
            syncCursor: 1,
          });
        }
        return jsonResponse({}, 404);
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
    store.playQueue([sampleTrack], 0, "Library", true);
    await store.toggleFavorite(sampleTrack.id);
    for (const l of audioListeners) {
      l({
        isPlaying: true,
        isBuffering: false,
        positionMs: 6_000,
        durationMs: sampleTrack.durationMs,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
        error: null,
      });
    }
    await vi.waitFor(() => expect(storage.getItem("grace.pendingPlays.v1")).toContain("trk_1"));

    // Reconnect and sync: replay runs before GET /favorites so the favorite survives.
    online = true;
    await store.syncAll();

    expect(callOrder.indexOf("PUT /favorite")).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf("POST /history/play")).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf("PUT /favorite")).toBeLessThan(callOrder.indexOf("GET /favorites"));
    expect(store.getSnapshot().favoriteIds.has(sampleTrack.id)).toBe(true);
    store.dispose();
  });

  it("syncs /api/queue across devices and switches On Demand YouTube audio candidates", async () => {
    vi.useFakeTimers();
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const trackB: Track = { ...sampleTrack, id: "trk_2" as TrackId, title: "Houdini" };
    const wsMessageHandlers: Array<(event: { readonly data?: unknown }) => void> = [];
    const putQueues: Array<unknown> = [];

    try {
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        createWebSocket: () => ({
          addEventListener: (type, listener) => {
            if (type === "message") wsMessageHandlers.push(listener);
          },
          close: () => {},
        }),
        fetch: async (url, init) => {
          if (url.includes("/api/auth/ws-ticket")) return jsonResponse({ ticket: "tkt_q" });
          if (url.includes("/api/sync?")) {
            return jsonResponse({
              fromCursor: 0,
              cursor: 1,
              hasMore: false,
              upsertedTracks: [sampleTrack, trackB],
              removedTrackIds: [],
            });
          }
          if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) {
            return jsonResponse({
              trackCount: 2,
              albumCount: 1,
              artistCount: 1,
              memoryCount: 0,
              syncCursor: 1,
            });
          }
          if (url.endsWith("/api/queue") && init?.method === "PUT") {
            const body = JSON.parse(init.body ?? "{}");
            putQueues.push(body);
            return jsonResponse({
              userId: "usr_1",
              ...body,
              revision: 2,
              membershipRevision: 2,
              updatedAtMs: 1000,
            });
          }
          if (url.endsWith("/api/queue")) {
            return jsonResponse({
              userId: "usr_1",
              trackIds: [sampleTrack.id, trackB.id],
              currentIndex: 1,
              positionMs: 12_000,
              isPlaying: false,
              revision: 1,
              membershipRevision: 1,
              updatedAtMs: 900,
            });
          }
          if (url.includes("/api/discovery/youtube/match")) {
            return jsonResponse({
              best: {
                id: "vid_1",
                title: "Official Audio",
                channel: "Artist",
                durationMs: 200_000,
              },
              candidates: [
                { id: "vid_1", title: "Official Audio", channel: "Artist", durationMs: 200_000 },
                { id: "vid_2", title: "Live Session", channel: "Session", durationMs: 205_000 },
              ],
            });
          }
          if (url.includes("/api/discovery/upgrade")) {
            return jsonResponse({ status: "no_match" });
          }
          return jsonResponse({});
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
      await vi.advanceTimersByTimeAsync(20);

      // Remote queue from syncAll applied while paused.
      expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([sampleTrack.id, trackB.id]);
      expect(store.getSnapshot().queueIndex).toBe(1);

      // Local edit pushes debounced PUT /api/queue.
      store.playQueue([sampleTrack], 0, "Songs", false);
      await vi.advanceTimersByTimeAsync(350);
      expect(putQueues.length).toBe(1);

      // Incoming WS QueueUpdated with higher revision updates paused client.
      for (const handler of wsMessageHandlers) {
        handler({
          data: JSON.stringify({
            _tag: "QueueUpdated",
            queue: {
              userId: "usr_1",
              trackIds: [trackB.id, sampleTrack.id],
              currentIndex: 0,
              positionMs: 5_000,
              isPlaying: false,
              revision: 5,
              membershipRevision: 5,
              updatedAtMs: 2000,
            },
          }),
        });
      }
      expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([trackB.id, sampleTrack.id]);
      expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);

      // On Demand candidate selection switches active stream URL immediately.
      const odTrack: Track = {
        ...sampleTrack,
        id: "od_999" as TrackId,
        codec: "opus",
        sizeBytes: 0,
      };
      store.playQueue([odTrack], 0, "On Demand", true);
      await store.loadOnDemandCandidates(odTrack);
      expect(store.getSnapshot().onDemand["od_999"]?.youtubeCandidates).toHaveLength(2);
      await store.selectOnDemandCandidate(odTrack.id, "vid_2");
      expect(audio.getQueue()[0]?.streamUrl).toBe(
        "https://grace.c-137.me/api/discovery/youtube/vid_2/stream",
      );
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reattaches to live native playback without calling setQueue, prewarms adjacent tracks, and uses seekToIndex", async () => {
    const storage = makeMemoryStorage();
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
      getSnapshot: () => ({
        isPlaying: true,
        isBuffering: false,
        positionMs: 42_000,
        durationMs: trackB.durationMs,
        currentIndex: 1,
        activeTrackId: trackB.id,
        error: null,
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

  it("resumes active lossless upgrade polling on candidate load and stops cleanly on 404", async () => {
    vi.useFakeTimers();
    const storage = makeMemoryStorage();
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

  it("reattaches live On Demand queues via getLiveQueue and preserves paused session on stale remote revision", async () => {
    const storage = makeMemoryStorage();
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
      getSnapshot: () => ({
        isPlaying: false,
        isBuffering: false,
        positionMs: 1_500,
        durationMs: 200_000,
        currentIndex: 0,
        activeTrackId: "od_live_1",
        error: null,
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
          return jsonResponse({
            fromCursor: 0,
            cursor: 1,
            hasMore: false,
            upsertedTracks: [trackA],
            removedTrackIds: [],
          });
        }
        if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return jsonResponse({
            trackCount: 1,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
            syncCursor: 1,
          });
        }
        if (url.includes("/api/queue")) {
          return jsonResponse({
            trackIds: [trackA.id],
            currentIndex: 0,
            positionMs: 500,
            isPlaying: false,
            revision: 12,
            membershipRevision: 12,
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

  it("marks upgrade as failed on POST error and clears stale retry metadata", async () => {
    const storage = makeMemoryStorage();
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
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const pinnedIds = new Set<string>(["od_pinned_upgrade"]);
    const pinned: Array<string> = [];
    const unpinned: Array<string> = [];
    let resolveUnpinned!: () => void;
    const unpinnedDone = new Promise<void>((resolve) => {
      resolveUnpinned = resolve;
    });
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
          return jsonResponse({
            fromCursor: 0,
            cursor: 2,
            upsertedTracks: [upgradedTrack],
            removedTrackIds: [odTrack.id],
            hasMore: false,
          });
        }
        if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [upgradedTrack.id] });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return jsonResponse({
            trackCount: 1,
            albumCount: 1,
            artistCount: 1,
            totalDurationMs: upgradedTrack.durationMs,
            totalBytes: upgradedTrack.sizeBytes,
            syncCursor: 2,
          });
        }
        if (url.includes("/api/queue")) return jsonResponse(null, 404);
        return jsonResponse({}, 404);
      },
    });

    const unsub = store.subscribe(() => {
      const snap = store.getSnapshot();
      if (snap.pinnedTrackIds.has(upgradedTrack.id) && !snap.pinnedTrackIds.has(odTrack.id)) {
        resolveUnpinned();
      }
    });
    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_swap" });
    await store.retryOnDemandUpgrade(odTrack);
    await unpinnedDone;
    unsub();

    expect(pinned).toContain(upgradedTrack.id);
    expect(unpinned).toContain(odTrack.id);
    expect(store.getSnapshot().pinnedTrackIds.has(upgradedTrack.id)).toBe(true);
    expect(store.getSnapshot().pinnedTrackIds.has(odTrack.id)).toBe(false);
    store.dispose();
  });

  it("ignores WS QueueStateUpdated echoes while buffering or during an in-flight PATCH", async () => {
    vi.useFakeTimers();
    const storage = makeMemoryStorage();
    const audioListeners = new Set<(s: GraceAudioSnapshot) => void>();
    const seekCalls: Array<{ index: number; pos: number; autoPlay: boolean }> = [];
    const fake = makeFakeAudio();
    const audio: GraceAudioHost = {
      ...fake.host,
      seekToIndex: (index, pos, autoPlay) => {
        seekCalls.push({ index, pos, autoPlay });
      },
      subscribe: (l) => {
        audioListeners.add(l);
        return () => audioListeners.delete(l);
      },
    };
    const emitAudio = (s: GraceAudioSnapshot) => {
      for (const l of audioListeners) l(s);
    };

    const trackA: Track = { ...sampleTrack, id: "trk_a" as TrackId, title: "Die for you" };
    const trackB: Track = { ...sampleTrack, id: "trk_b" as TrackId, title: "Moral of the Story" };
    const wsMessageHandlers: Array<(event: { readonly data?: unknown }) => void> = [];
    let resolvePatch!: () => void;
    const patchGate = new Promise<void>((resolve) => {
      resolvePatch = resolve;
    });

    try {
      const store = new GraceClientStore({
        storage,
        audio,
        createWebSocket: () => ({
          addEventListener: (type, listener) => {
            if (type === "message") wsMessageHandlers.push(listener);
          },
          close: () => {},
        }),
        fetch: async (url, init) => {
          if (url.includes("/api/auth/ws-ticket")) return jsonResponse({ ticket: "tkt_echo" });
          if (url.includes("/api/sync?")) {
            return jsonResponse({
              fromCursor: 0,
              cursor: 1,
              hasMore: false,
              upsertedTracks: [trackA, trackB],
              removedTrackIds: [],
            });
          }
          if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) {
            return jsonResponse({
              trackCount: 2,
              albumCount: 1,
              artistCount: 1,
              memoryCount: 0,
              syncCursor: 1,
            });
          }
          if (url.endsWith("/api/queue") && init?.method === "PUT") {
            return jsonResponse({
              userId: "usr_1",
              trackIds: [trackA.id, trackB.id],
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
              revision: 1,
              membershipRevision: 1,
              updatedAtMs: 1000,
            });
          }
          if (url.endsWith("/api/queue")) {
            return jsonResponse({
              userId: "usr_1",
              trackIds: [trackA.id, trackB.id],
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
              revision: 1,
              membershipRevision: 1,
              updatedAtMs: 1000,
            });
          }
          if (url.endsWith("/api/queue/state") && init?.method === "PATCH") {
            await patchGate;
            return jsonResponse({
              userId: "usr_1",
              currentIndex: 1,
              positionMs: 0,
              isPlaying: false,
              revision: 2,
              membershipRevision: 1,
              updatedAtMs: 2000,
            });
          }
          return jsonResponse({});
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_echo" });
      await vi.advanceTimersByTimeAsync(20);
      seekCalls.length = 0;

      // Transition to trackA in buffering state (isPlaying=false, isBuffering=true).
      emitAudio({
        isPlaying: false,
        isBuffering: true,
        positionMs: 0,
        durationMs: trackA.durationMs,
        currentIndex: 0,
        activeTrackId: trackA.id,
        error: null,
      });

      // Incoming WS QueueStateUpdated pointing to trackB while buffering must NOT yank or pause.
      for (const h of wsMessageHandlers) {
        h({
          data: JSON.stringify({
            _tag: "QueueStateUpdated",
            state: {
              userId: "usr_1",
              currentIndex: 1,
              positionMs: 0,
              isPlaying: false,
              revision: 2,
              membershipRevision: 1,
              updatedAtMs: 1500,
            },
          }),
        });
      }
      expect(seekCalls).toHaveLength(0);
      expect(store.getSnapshot().currentTrack?.id).toBe(trackA.id);

      // Even when not buffering, a WS echo arriving while our own PATCH is in flight must not yank.
      emitAudio({
        isPlaying: false,
        isBuffering: false,
        positionMs: 0,
        durationMs: trackB.durationMs,
        currentIndex: 1,
        activeTrackId: trackB.id,
        error: null,
      });
      await vi.advanceTimersByTimeAsync(1_050);
      for (const h of wsMessageHandlers) {
        h({
          data: JSON.stringify({
            _tag: "QueueStateUpdated",
            state: {
              userId: "usr_1",
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
              revision: 3,
              membershipRevision: 1,
              updatedAtMs: 2500,
            },
          }),
        });
      }
      expect(seekCalls).toHaveLength(0);
      expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);

      resolvePatch();
      await vi.advanceTimersByTimeAsync(10);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("next() ignores stale ticks from the previous track while accepting an immediate auto-skip forward", () => {
    const storage = makeMemoryStorage();
    const audioListeners = new Set<(s: GraceAudioSnapshot) => void>();
    const fake = makeFakeAudio();
    const audio: GraceAudioHost = {
      ...fake.host,
      subscribe: (l) => {
        audioListeners.add(l);
        return () => audioListeners.delete(l);
      },
    };
    const emitAudio = (s: GraceAudioSnapshot) => {
      for (const l of audioListeners) l(s);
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
    emitAudio({
      isPlaying: true,
      isBuffering: false,
      positionMs: 2_000,
      durationMs: trackA.durationMs,
      currentIndex: 0,
      activeTrackId: trackA.id,
      error: null,
    });

    store.next();
    // Stale tick from trackA is suppressed while transitioning to trackB.
    emitAudio({
      isPlaying: true,
      isBuffering: false,
      positionMs: 2_100,
      durationMs: trackA.durationMs,
      currentIndex: 0,
      activeTrackId: trackA.id,
      error: null,
    });
    expect(store.getSnapshot().audio.activeTrackId).toBe(trackB.id);

    // If native auto-skips straight past broken trackB to trackC, accept trackC immediately.
    emitAudio({
      isPlaying: true,
      isBuffering: false,
      positionMs: 0,
      durationMs: trackC.durationMs,
      currentIndex: 2,
      activeTrackId: trackC.id,
      error: null,
    });
    expect(store.getSnapshot().currentTrack?.id).toBe(trackC.id);
    expect(store.getSnapshot().queueIndex).toBe(2);
    expect(store.getSnapshot().audio.isPlaying).toBe(true);
    store.dispose();
  });

  it("populates and persists favorite timestamps on sync and toggleFavorite, and applies tiered shuffle", async () => {
    vi.useFakeTimers();
    const nowMs = Date.UTC(2026, 6, 15, 12, 0, 0);
    const msPerDay = 86_400_000;
    const msPerWeek = 7 * msPerDay;
    vi.setSystemTime(nowMs);

    const storage = makeMemoryStorage();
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
            return jsonResponse({
              fromCursor: 0,
              cursor: 1,
              hasMore: false,
              upsertedTracks: [libTrack, favOlderTrack, favRecentTrack, toggledTrack],
              removedTrackIds: [],
            });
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
            return jsonResponse({
              trackCount: 4,
              albumCount: 1,
              artistCount: 1,
              memoryCount: 0,
              syncCursor: 1,
            });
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
      expect(JSON.parse(storage.getItem("grace.favoriteTimestamps.v1") ?? "{}")).toEqual({
        [favRecentTrack.id]: nowMs - 2 * msPerDay,
        [favOlderTrack.id]: nowMs - 3 * msPerWeek,
      });

      // toggleFavorite() updates favoriteAddedAtMs immediately and persists it.
      vi.setSystemTime(nowMs + 5_000);
      await store.toggleFavorite(toggledTrack.id);
      expect(store.getSnapshot().favoriteIds.has(toggledTrack.id)).toBe(true);
      expect(store.getSnapshot().favoriteAddedAtMs.get(toggledTrack.id)).toBe(nowMs + 5_000);
      expect(
        JSON.parse(storage.getItem("grace.favoriteTimestamps.v1") ?? "{}")[toggledTrack.id],
      ).toBe(nowMs + 5_000);

      await store.toggleFavorite(toggledTrack.id);
      expect(store.getSnapshot().favoriteIds.has(toggledTrack.id)).toBe(false);
      expect(store.getSnapshot().favoriteAddedAtMs.has(toggledTrack.id)).toBe(false);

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
      store.updateShuffleConfig({
        mode: "tiered",
        tiers: [{ id: "t_lib", source: "library", order: "random", withinWeeks: null }],
      });
      expect(store.getSnapshot().queue[0]?.id).toBe(favRecentTrack.id);
      expect(store.getSnapshot().queue).toHaveLength(3);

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
});

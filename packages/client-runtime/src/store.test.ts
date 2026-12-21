import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import type {
  GraceAudioHost,
  GraceAudioSnapshot,
  GraceAudioTrackRef,
  GraceHttpResponse,
  GraceStorageHost,
} from "./host.ts";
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
});

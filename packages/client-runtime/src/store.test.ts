import type { EnvironmentCapabilities, Track, TrackId } from "@grace/contracts";
import { FEDERATED_MODEL_VERSION } from "@grace/domain";
import { describe, expect, it, vi } from "vite-plus/test";
import { filterTracksByEnvironment } from "./environmentRegistry.ts";
import {
  base64UrlToBytes,
  buildRelayVirtualServerUrl,
  bytesToBase64Url,
  decryptRelayFrame,
  deriveRelayKeys,
  encodeLengthPrefixedFrame,
  encodeTrackRef,
  encryptRelayFrame,
  generateRelayKey,
  LOCAL_ENVIRONMENT_ID,
  RELAY_HEADER_CLIENT_AUTH,
  scopedStorageKey,
  STORAGE_KEY_LINKED_ENVIRONMENTS,
  utf8Decode,
  utf8Encode,
  type RelayConfig,
  type RelayHttpRequestEnvelope,
} from "./index.ts";
import type {
  GraceAudioHost,
  GraceAudioSnapshot,
  GraceAudioTrackRef,
  GraceHttpResponse,
  GraceStorageHost,
} from "./host.ts";
import { DEFAULT_LYRICS_PREFS } from "./parsers.ts";
import { decryptRelayFrameAsync } from "./relayCrypto.ts";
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
  const seeks: number[] = [];
  const listeners = new Set<(s: GraceAudioSnapshot) => void>();
  const remoteListeners = new Set<
    (cmd: "next" | "previous" | "toggleFavorite" | "volumeNext" | "volumePrevious") => void
  >();
  const emit = () => {
    for (const l of listeners) l(snapshot);
  };
  const emitRemoteCommand = (
    cmd: "next" | "previous" | "toggleFavorite" | "volumeNext" | "volumePrevious",
  ) => {
    for (const l of remoteListeners) l(cmd);
  };
  const emitSnapshot = (next: GraceAudioSnapshot) => {
    snapshot = next;
    emit();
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
      seeks.push(positionMs);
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
    subscribeRemoteCommand: (listener) => {
      remoteListeners.add(listener);
      return () => {
        remoteListeners.delete(listener);
      };
    },
  };
  return { host, getQueue: () => queue, seeks, emitSnapshot, emitRemoteCommand };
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
          exchangeBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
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

    // Unfavorite sends DELETE, re-favorite sends PUT, and reuses memoized searchIndex/tracks.
    const indexBeforeFav = store.getSnapshot().searchIndex;
    const tracksBeforeFav = store.getSnapshot().tracks;
    await store.toggleFavorite("trk_1" as TrackId);
    expect(store.getSnapshot().searchIndex).toBe(indexBeforeFav);
    expect(store.getSnapshot().tracks).toBe(tracksBeforeFav);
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
    expect(store.getTrackCoverUrl(trackWithCover, 512)).toBe(
      "file:///offline_covers/trk_1.img?v=cov_abc",
    );
    expect(store.getTrackCoverUrl({ ...trackWithCover, coverHash: "cov_2" }, 512)).toBe(
      "file:///offline_covers/trk_1.img?v=cov_2",
    );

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
            const body = JSON.parse(String(init.body ?? "{}"));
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
      expect(store.getSnapshot().onDemand["od_999"]?.durationMs).toBe(205_000);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("syncs Music Memories on connect and through live memory frames, and caches them for offline starts", async () => {
    vi.useFakeTimers();
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const wsMessageHandlers: Array<(event: { readonly data?: unknown }) => void> = [];
    const serverMemories: Array<Record<string, unknown>> = [
      {
        id: "mem_old",
        userId: "usr_1",
        recognizedTitle: "Plastic Love",
        recognizedArtist: "Mariya Takeuchi",
        heardAtMs: 1_000,
        source: "playback",
      },
    ];
    const fetchOnline = async (url: string, init?: { readonly method?: string }) => {
      if (url.includes("/api/auth/ws-ticket")) return jsonResponse({ ticket: "tkt_m" });
      if (url.includes("/api/sync?")) {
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
          memoryCount: serverMemories.length,
          syncCursor: 1,
        });
      }
      if (url.endsWith("/api/memories")) return jsonResponse({ memories: serverMemories });
      if (url.endsWith("/api/queue") && init?.method === "PUT") {
        return jsonResponse({
          userId: "usr_1",
          revision: 2,
          membershipRevision: 2,
          updatedAtMs: 1,
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    };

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
        fetch: fetchOnline,
      });
      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
      await vi.advanceTimersByTimeAsync(20);

      // Memories load on connect without waiting for the Memories tab.
      expect(store.getSnapshot().memories.map((m) => m.id)).toEqual(["mem_old"]);
      expect(storage.getItem("grace.memories.v1")).toContain("mem_old");

      const emit = (frame: Record<string, unknown>) => {
        for (const handler of wsMessageHandlers) {
          handler({ data: JSON.stringify(frame) });
        }
      };

      // A memory saved on another device arrives live and sorts above older memories.
      emit({
        _tag: "MemoryRecorded",
        memory: {
          id: "mem_new",
          userId: "usr_1",
          recognizedTitle: "Midnight Sun",
          recognizedArtist: "Composer",
          heardAtMs: 9_000,
          source: "listen",
          placeLabel: "Rooftop",
        },
      });
      expect(store.getSnapshot().memories.map((m) => m.id)).toEqual(["mem_new", "mem_old"]);

      emit({ _tag: "MemoryDeleted", memoryId: "mem_old" });
      expect(store.getSnapshot().memories.map((m) => m.id)).toEqual(["mem_new"]);
      expect(storage.getItem("grace.memories.v1")).not.toContain("mem_old");

      // Deleting an unknown memory leaves the list and the cache untouched.
      emit({ _tag: "MemoryDeleted", memoryId: "mem_missing" });
      expect(store.getSnapshot().memories.map((m) => m.id)).toEqual(["mem_new"]);

      // Bulk imports replace the whole list through MemoriesUpdated.
      emit({
        _tag: "MemoriesUpdated",
        memories: [
          {
            id: "mem_imported",
            userId: "usr_1",
            recognizedTitle: "Imported",
            recognizedArtist: "DJ",
            heardAtMs: 5_000,
            source: "listen",
          },
        ],
      });
      expect(store.getSnapshot().memories.map((m) => m.id)).toEqual(["mem_imported"]);
      store.dispose();

      // A cold start that cannot reach the server still shows the cached memories.
      const offline = new GraceClientStore({
        storage,
        audio: audio.host,
        fetch: async () => {
          throw new Error("offline");
        },
      });
      expect(offline.getSnapshot().memories.map((m) => m.id)).toEqual(["mem_imported"]);
      expect(offline.getSnapshot().memories[0]?.recognizedTitle).toBe("Imported");
      offline.dispose();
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

  it("auto-swaps non-playing queued copies on lossless ready and switches active track on switchOnDemandToLibrary", async () => {
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const setQueueCalls: Array<{
      readonly ids: ReadonlyArray<string>;
      readonly index: number;
      readonly posMs: number;
      readonly autoPlay: boolean;
    }> = [];
    const wrappedAudio: GraceAudioHost = {
      ...audio.host,
      setQueue: (tracks, startIndex, startPosMs, autoPlay) => {
        setQueueCalls.push({
          ids: tracks.map((t) => t.id),
          index: startIndex,
          posMs: startPosMs,
          autoPlay,
        });
        audio.host.setQueue(tracks, startIndex, startPosMs, autoPlay);
      },
    };
    const odTrack: Track = {
      ...sampleTrack,
      id: "od_what_love_is" as TrackId,
      title: "What Love Is",
      artist: "Zimmer90",
      codec: "opus",
      durationMs: 221_000,
      sizeBytes: 0,
    };
    const otherTrack: Track = {
      ...sampleTrack,
      id: "trk_other" as TrackId,
      title: "Other Song",
    };
    const upgradedTrack: Track = {
      ...sampleTrack,
      id: "trk_what_love_is_flac" as TrackId,
      title: "What Love Is",
      artist: "Zimmer90",
      codec: "flac",
      durationMs: 221_000,
      sizeBytes: 34_000_000,
    };

    const store = new GraceClientStore({
      storage,
      audio: wrappedAudio,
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
            upsertedTracks: [upgradedTrack, otherTrack],
            removedTrackIds: [],
            hasMore: false,
          });
        }
        if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return jsonResponse({
            trackCount: 2,
            albumCount: 1,
            artistCount: 1,
            totalDurationMs: 400_000,
            totalBytes: 34_000_000,
            syncCursor: 2,
          });
        }
        if (url.includes("/api/queue")) return jsonResponse(null, 404);
        return jsonResponse({}, 404);
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_switch" });
    store.playQueue([odTrack, otherTrack, odTrack], 0, "Discovery", true);
    audio.emitSnapshot({
      isPlaying: true,
      isBuffering: false,
      positionMs: 90_000,
      durationMs: 221_000,
      currentIndex: 0,
      activeTrackId: odTrack.id,
      error: null,
    });

    setQueueCalls.length = 0;
    await store.retryOnDemandUpgrade(odTrack);

    // Upcoming copy (index 2) is auto-swapped to FLAC while active track (index 0) keeps playing.
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([
      odTrack.id,
      otherTrack.id,
      upgradedTrack.id,
    ]);
    expect(store.getSnapshot().currentTrack?.id).toBe(odTrack.id);
    expect(store.getSnapshot().onDemand[odTrack.id]?.upgradedTrack?.id).toBe(upgradedTrack.id);

    // Tapping Switch to FLAC replaces the active track and preserves playback position.
    setQueueCalls.length = 0;
    const switched = await store.switchOnDemandToLibrary(odTrack.id);
    expect(switched).toBe(true);
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([
      upgradedTrack.id,
      otherTrack.id,
      upgradedTrack.id,
    ]);
    expect(store.getSnapshot().currentTrack?.id).toBe(upgradedTrack.id);
    expect(setQueueCalls).toHaveLength(1);
    expect(setQueueCalls[0]).toEqual({
      ids: [upgradedTrack.id, otherTrack.id, upgradedTrack.id],
      index: 0,
      posMs: 90_000,
      autoPlay: true,
    });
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

  it("auto-migrates legacy grace.connection.v1 and upgrades provisional id on /api/capabilities", async () => {
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const pinnedIds = new Set<string>(["trk_1"]);

    storage.setItem(
      "grace.connection.v1",
      JSON.stringify({ serverUrl: "https://music.c-137.me/", token: "tok_legacy" }),
    );
    storage.setItem("grace.catalog.v1", JSON.stringify([sampleTrack]));
    storage.setItem("grace.favorites.v1", JSON.stringify(["trk_1"]));
    storage.setItem("grace.cursor.v1", "4");

    const caps: EnvironmentCapabilities = {
      environmentId: "env_home",
      name: "Home Server",
      kind: "remote",
      version: "2.0.0",
      features: {
        streaming: true,
        transcode: true,
        liveSync: true,
        acquisition: true,
        sonicRadio: true,
        scan: true,
        openSubsonic: true,
      },
    };

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.flac` : null),
        pinTrack: async () => {},
        unpinTrack: async () => {},
        listPinnedTrackIds: () => [...pinnedIds],
      },
      fetch: async (url) => {
        if (url === "https://grace.c-137.me/api/capabilities") {
          return jsonResponse(caps);
        }
        if (url.includes("/api/sync?")) {
          return jsonResponse({
            fromCursor: 4,
            cursor: 4,
            hasMore: false,
            upsertedTracks: [],
            removedTrackIds: [],
          });
        }
        if (url.includes("/api/favorites")) {
          return jsonResponse({ trackIds: ["trk_1"], favoritedAtMs: {} });
        }
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return jsonResponse({
            trackCount: 1,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
            syncCursor: 4,
          });
        }
        return jsonResponse({}, 404);
      },
    });

    expect(store.getSnapshot().connected).toBe(true);
    expect(store.getSnapshot().serverUrl).toBe("https://grace.c-137.me");
    expect(store.getSnapshot().primaryEnvironmentId).toBe("remote_primary");
    expect(store.getSnapshot().tracks).toHaveLength(1);
    expect(store.getSnapshot().pinnedTrackIds.has("trk_1" as TrackId)).toBe(true);
    expect(store.getSnapshot().favoriteIds.has("trk_1" as TrackId)).toBe(true);
    expect(store.getSnapshot().environments.map((e) => e.id)).toEqual([
      LOCAL_ENVIRONMENT_ID,
      "remote_primary",
    ]);

    await store.syncAll();

    expect(store.getSnapshot().primaryEnvironmentId).toBe("env_home");
    expect(store.getSnapshot().pinnedTrackIds.has("trk_1" as TrackId)).toBe(true);
    expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual(["trk_1"]);
    const migratedConfigs = JSON.parse(storage.getItem(STORAGE_KEY_LINKED_ENVIRONMENTS) ?? "[]");
    expect(migratedConfigs[0]?.id).toBe("env_home");
    expect(migratedConfigs[0]?.name).toBe("Home Server");
    expect(migratedConfigs[0]?.token).toBe("tok_legacy");
    expect(JSON.parse(storage.getItem("grace.connection.v1") ?? "{}")).toEqual({
      serverUrl: "https://grace.c-137.me",
      token: "tok_legacy",
    });
    store.dispose();
  });

  it("merges two remote environments plus local tracks with per-origin queue refs and routing", async () => {
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const authCalls: Array<{
      readonly url: string;
      readonly auth: string | undefined;
      readonly method: string;
    }> = [];

    const trackA: Track = {
      ...sampleTrack,
      id: "trk_1" as TrackId,
      title: "Alpha",
      coverHash: "cov_a",
    };
    const trackB: Track = {
      ...sampleTrack,
      id: "trk_1" as TrackId,
      title: "Beta",
      artist: "Studio Artist",
      album: "Studio Album",
      coverHash: "cov_b",
    };
    const localTrack: Track = {
      ...sampleTrack,
      id: "local_9" as TrackId,
      title: "Local Demo",
      artist: "Local Artist",
      album: "Local Album",
    };

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async (url, init) => {
        authCalls.push({
          url,
          auth: init?.headers?.Authorization,
          method: init?.method ?? "GET",
        });
        if (url === "https://a.example.com/api/capabilities") {
          return jsonResponse({
            environmentId: "env_a",
            name: "Server A",
            kind: "remote",
            version: "1.0.0",
            features: {
              streaming: true,
              transcode: true,
              liveSync: true,
              acquisition: false,
              sonicRadio: false,
              scan: true,
              openSubsonic: false,
            },
          });
        }
        if (url === "https://b.example.com/api/capabilities") {
          return jsonResponse({
            environmentId: "env_b",
            name: "Server B",
            kind: "remote",
            version: "1.0.0",
            features: {
              streaming: true,
              transcode: true,
              liveSync: true,
              acquisition: true,
              sonicRadio: true,
              scan: false,
              openSubsonic: false,
            },
          });
        }
        if (url.startsWith("https://a.example.com/api/sync?")) {
          return jsonResponse({
            fromCursor: 0,
            cursor: 1,
            hasMore: false,
            upsertedTracks: [trackA],
            removedTrackIds: [],
          });
        }
        if (url.startsWith("https://b.example.com/api/sync?")) {
          return jsonResponse({
            fromCursor: 0,
            cursor: 1,
            hasMore: false,
            upsertedTracks: [trackB],
            removedTrackIds: [],
          });
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        if (url.includes("/api/history/play")) return jsonResponse({ ok: true });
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
        if (url.includes("/favorite")) return jsonResponse({ ok: true });
        if (url.includes("/lyrics")) {
          return jsonResponse({
            trackId: "trk_1",
            format: "lrc",
            lines: [
              {
                startMs: 0,
                endMs: 1000,
                text: url.includes("b.example.com") ? "From B" : "From A",
                voice: "lead",
                words: [],
              },
            ],
          });
        }
        if (url.endsWith("/api/memories") && init?.method === "POST") {
          const body = JSON.parse(String(init.body ?? "{}")) as {
            readonly recognizedTitle: string;
          };
          return jsonResponse({
            id: "mem_b_1",
            userId: "usr_1",
            trackId: "trk_1",
            recognizedTitle: body.recognizedTitle,
            recognizedArtist: "Studio Artist",
            heardAtMs: 1_796_880_000_000,
            source: "playback",
          });
        }
        if (url.includes("/api/memories/mem_b_1") && init?.method === "DELETE") {
          return jsonResponse({ ok: true });
        }
        return jsonResponse({}, 404);
      },
    });

    store.setLocalTracks([localTrack], (id) => `file:///storage/emulated/0/${id}.flac`);
    store.setLocalCoverResolver((id) => (id === localTrack.id ? `file:///covers/${id}.jpg` : null));

    await store.addEnvironment("https://a.example.com", "tok_a");
    await store.addEnvironment("https://b.example.com", "tok_b");

    const snap = store.getSnapshot();
    const scopedBId = encodeTrackRef("env_b", "trk_1") as TrackId;

    expect(snap.primaryEnvironmentId).toBe("env_a");
    expect(snap.localTrackCount).toBe(1);
    expect(snap.tracks.map((t) => t.id)).toEqual([trackA.id, scopedBId, localTrack.id]);
    expect(snap.trackEnvironments.get(trackA.id)).toBe("env_a");
    expect(snap.trackEnvironments.get(scopedBId)).toBe("env_b");
    expect(snap.trackEnvironments.get(localTrack.id)).toBe(LOCAL_ENVIRONMENT_ID);
    expect(snap.environments.map((e) => e.id)).toEqual([LOCAL_ENVIRONMENT_ID, "env_a", "env_b"]);
    expect(storage.getItem(scopedStorageKey("env_b", "cursor.v1"))).toBe("1");

    const mergedTrackA = snap.tracks.find((t) => t.id === trackA.id)!;
    const mergedTrackB = snap.tracks.find((t) => t.id === scopedBId)!;
    const mergedLocal = snap.tracks.find((t) => t.id === localTrack.id)!;

    store.playQueue([mergedTrackA, mergedTrackB, mergedLocal], 0, "Mixed", true);
    const refs = audio.getQueue();
    expect(refs).toHaveLength(3);
    expect(refs[0]).toMatchObject({
      id: trackA.id,
      streamUrl: "https://a.example.com/api/tracks/trk_1/stream",
      coverUrl: "https://a.example.com/api/covers/cov_a?w=512",
      authHeader: "Bearer tok_a",
    });
    expect(refs[1]).toMatchObject({
      id: scopedBId,
      streamUrl: "https://b.example.com/api/tracks/trk_1/stream",
      coverUrl: "https://b.example.com/api/covers/cov_b?w=512",
      authHeader: "Bearer tok_b",
    });
    expect(refs[2]).toMatchObject({
      id: localTrack.id,
      streamUrl: "file:///storage/emulated/0/local_9.flac",
      coverUrl: "file:///covers/local_9.jpg",
      authHeader: null,
    });

    await store.toggleFavorite(scopedBId);
    expect(
      authCalls.some(
        (c) =>
          c.url === "https://b.example.com/api/tracks/trk_1/favorite" &&
          c.auth === "Bearer tok_b" &&
          c.method === "PUT",
      ),
    ).toBe(true);

    const callsBeforeLocalFav = authCalls.length;
    await store.toggleFavorite(localTrack.id);
    expect(store.getSnapshot().favoriteIds.has(localTrack.id)).toBe(true);
    expect(authCalls.length).toBe(callsBeforeLocalFav);

    store.jumpToQueueIndex(1);
    await store.loadLyricsForTrack(mergedTrackB);
    expect(store.getSnapshot().lyrics?.lines[0]?.text).toBe("From B");

    await store.recordPlay(scopedBId, 12_000);
    expect(
      authCalls.some(
        (c) => c.url === "https://b.example.com/api/history/play" && c.auth === "Bearer tok_b",
      ),
    ).toBe(true);

    const savedMemory = await store.saveMemory(mergedTrackB, "Cafe", "Great mix");
    expect(savedMemory).toBe(true);
    expect(store.getSnapshot().memories[0]?.trackId).toBe(scopedBId);
    await store.deleteMemory(store.getSnapshot().memories[0]!.id);
    expect(store.getSnapshot().memories).toHaveLength(0);
    expect(
      authCalls.some(
        (c) => c.url === "https://b.example.com/api/memories/mem_b_1" && c.auth === "Bearer tok_b",
      ),
    ).toBe(true);

    store.dispose();
  });

  it("marks offline remote tracks unavailable except pinned or local-duplicate tracks", async () => {
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const pinnedIds = new Set<string>(["trk_pinned"]);
    let serverOnline = true;

    const trackPinned: Track = { ...sampleTrack, id: "trk_pinned" as TrackId, title: "Pinned" };
    const trackDup: Track = {
      ...sampleTrack,
      id: "trk_dup" as TrackId,
      title: "Midnight City",
      artist: "M83",
      album: "Hurry Up",
      durationMs: 243_000,
    };
    const trackUncached: Track = {
      ...sampleTrack,
      id: "trk_uncached" as TrackId,
      title: "Cloud Only",
      artist: "Remote",
      album: "Cloud",
    };
    const localDup: Track = {
      ...sampleTrack,
      id: "local_dup_1" as TrackId,
      title: "midnight   city",
      artist: "m83",
      album: "Hurry Up",
      durationMs: 244_000,
    };

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.flac` : null),
        pinTrack: async () => {},
        unpinTrack: async () => {},
        listPinnedTrackIds: () => [...pinnedIds],
      },
      fetch: async (url) => {
        if (!serverOnline) throw new Error("Network offline");
        if (url.endsWith("/api/capabilities")) {
          return jsonResponse({
            environmentId: "env_home",
            name: "Home",
            kind: "remote",
            version: "1.0.0",
            features: {
              streaming: true,
              transcode: true,
              liveSync: true,
              acquisition: true,
              sonicRadio: true,
              scan: true,
              openSubsonic: true,
            },
          });
        }
        if (url.includes("/api/sync?")) {
          return jsonResponse({
            fromCursor: 0,
            cursor: 1,
            hasMore: false,
            upsertedTracks: [trackPinned, trackDup, trackUncached],
            removedTrackIds: [],
          });
        }
        if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return jsonResponse({
            trackCount: 3,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
            syncCursor: 1,
          });
        }
        return jsonResponse({}, 404);
      },
    });

    store.setLocalTracks([localDup], (id) => `file:///local_music/${id}.flac`);
    await store.addEnvironment("https://home.example.com", "tok_home");

    expect(store.getSnapshot().unavailableTrackIds.size).toBe(0);
    expect(store.getStreamUrlForTrack(trackDup)).toBe("file:///local_music/local_dup_1.flac");
    expect(store.getStreamUrlForTrack(trackPinned)).toBe("file:///offline/trk_pinned.flac");

    serverOnline = false;
    await store.syncEnvironment("env_home");

    const snap = store.getSnapshot();
    expect(snap.unavailableTrackIds.has(trackUncached.id)).toBe(true);
    expect(snap.unavailableTrackIds.has(trackPinned.id)).toBe(false);
    expect(snap.unavailableTrackIds.has(trackDup.id)).toBe(false);
    expect(store.getStreamUrlForTrack(trackDup)).toBe("file:///local_music/local_dup_1.flac");
    expect(store.getStreamUrlForTrack(trackPinned)).toBe("file:///offline/trk_pinned.flac");
    store.dispose();
  });

  it("routes capability-scoped operations and persists environment management actions", async () => {
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const hitUrls: Array<string> = [];

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async (url) => {
        hitUrls.push(url);
        if (url === "https://a.example.com/api/capabilities") {
          return jsonResponse({
            environmentId: "env_a",
            name: "Primary",
            kind: "remote",
            version: "1.0.0",
            features: {
              streaming: true,
              transcode: true,
              liveSync: true,
              acquisition: false,
              sonicRadio: false,
              scan: true,
              openSubsonic: false,
            },
          });
        }
        if (url === "https://b.example.com/api/capabilities") {
          return jsonResponse({
            environmentId: "env_b",
            name: "Discovery Node",
            kind: "remote",
            version: "1.0.0",
            features: {
              streaming: true,
              transcode: true,
              liveSync: true,
              acquisition: true,
              sonicRadio: true,
              scan: false,
              openSubsonic: false,
            },
          });
        }
        if (url === "https://b.example.com/api/auth/mobile-exchange") {
          return jsonResponse({ token: "tok_paired_b", user: { id: "danie" } });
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
        if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
        if (url.includes("/api/history/stats")) {
          return jsonResponse({
            range: "30d",
            totalPlays: 5,
            totalDurationMs: 100_000,
            uniqueTracks: 1,
            uniqueArtists: 1,
            streakDays: 2,
            topTracks: [],
            topArtists: [],
            topAlbums: [],
            recentPlays: [],
          });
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
        if (url.includes("/api/discovery/catalog/search")) {
          return jsonResponse({
            results: [
              {
                id: "9001",
                title: "Starlight",
                artist: "Muse",
                album: "Black Holes",
                durationMs: 240_000,
              },
            ],
          });
        }
        if (url.includes("/similar")) {
          return jsonResponse({
            seedTrackId: "trk_1",
            source: "audiomuse",
            tracks: [{ ...sampleTrack, id: "trk_sim_1", title: "Similar Song" }],
          });
        }
        if (url.endsWith("/api/scan")) {
          return jsonResponse({
            scannedFiles: 1,
            indexedTracks: 1,
            skippedUnchanged: 0,
            removedTracks: 0,
            lyricsIndexed: 0,
            coversExtracted: 0,
            syncCursor: 1,
          });
        }
        return jsonResponse({}, 404);
      },
    });

    store.setLocalTracks([{ ...sampleTrack, id: "local_keep" as TrackId, title: "Local Keep" }]);
    await store.addEnvironment("https://a.example.com", "tok_a");
    const pairedB = await store.addEnvironmentWithPairCode(
      "https://b.example.com",
      "PAIR-123",
      "Laptop",
    );
    expect(pairedB.id).toBe("env_b");
    expect(pairedB.name).toBe("Discovery Node");

    await store.searchOnDemand("Starlight");
    expect(hitUrls).toContain("https://b.example.com/api/discovery/catalog/search?q=Starlight");
    expect(store.getSnapshot().onDemandResults).toHaveLength(1);

    const similar = await store.loadSimilarTracks(sampleTrack.id, 10);
    expect(hitUrls).toContain("https://b.example.com/api/tracks/trk_1/similar?limit=10");
    expect(similar.tracks[0]?.id).toBe(encodeTrackRef("env_b", "trk_sim_1"));

    await store.triggerScan();
    expect(hitUrls).toContain("https://a.example.com/api/scan");

    const stats = await store.loadListeningStats("30d", -420);
    expect(stats?.totalPlays).toBe(5);
    expect(hitUrls.some((u) => u.startsWith("https://a.example.com/api/history/stats"))).toBe(true);

    store.renameEnvironment("env_b", "Studio Box");
    expect(store.getSnapshot().environments.find((e) => e.id === "env_b")?.name).toBe("Studio Box");

    store.setEnvironmentFilter("env_b");
    expect(store.getSnapshot().environmentFilter).toBe("env_b");
    expect(
      filterTracksByEnvironment(
        store.getSnapshot().tracks,
        store.getSnapshot().trackEnvironments,
        store.getSnapshot().environmentFilter,
      ).map((t) => t.id),
    ).toEqual([encodeTrackRef("env_b", "trk_1")]);

    const probe = await store.probeServer("https://b.example.com");
    expect(probe.reachable).toBe(true);
    expect(probe.environmentId).toBe("env_b");

    store.removeEnvironment("env_b");
    expect(store.getSnapshot().environments.some((e) => e.id === "env_b")).toBe(false);
    expect(store.getSnapshot().environmentFilter).toBe("all");

    store.disconnect();
    expect(store.getSnapshot().connected).toBe(false);
    expect(store.getSnapshot().localTrackCount).toBe(1);
    expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual(["local_keep"]);
    expect(store.getSnapshot().environments.map((e) => e.id)).toEqual([LOCAL_ENVIRONMENT_ID]);
    store.dispose();
  });

  it("pairs, probes, syncs, and receives encrypted live WS events for a relayed environment", async () => {
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const e2eeKey = generateRelayKey((len) => new Uint8Array(len).fill(0x2a));
    const relay: RelayConfig = {
      relayUrl: "https://relay.c-137.me",
      nodeId: "node_supercomputer",
      e2eeKey,
    };
    const keys = deriveRelayKeys(e2eeKey);
    const virtualUrl = buildRelayVirtualServerUrl(relay.nodeId);
    const tunneledPaths: Array<string> = [];
    const wsUrls: Array<string> = [];
    const wsSentFrames: Array<string> = [];
    const wsMessageListeners: Array<(ev: { readonly data?: unknown }) => void> = [];

    const encodeTunnelJson = (status: number, body: unknown): Uint8Array<ArrayBuffer> => {
      const rand = (len: number) => new Uint8Array(len).fill(0x17);
      const head = encodeLengthPrefixedFrame(
        encryptRelayFrame(
          keys.encKey,
          utf8Encode(JSON.stringify({ status, headers: { "content-type": "application/json" } })),
          "res-head",
          undefined,
          rand,
        ),
      );
      const chunk0 = encodeLengthPrefixedFrame(
        encryptRelayFrame(
          keys.encKey,
          utf8Encode(JSON.stringify(body)),
          "res-chunk:0",
          undefined,
          rand,
        ),
      );
      const eof = encodeLengthPrefixedFrame(
        encryptRelayFrame(keys.encKey, new Uint8Array(0), "res-chunk:1", undefined, rand),
      );
      const out = new Uint8Array(head.length + chunk0.length + eof.length);
      out.set(head, 0);
      out.set(chunk0, head.length);
      out.set(eof, head.length + chunk0.length);
      return out;
    };

    const relayedTrack: Track = {
      ...sampleTrack,
      id: "trk_relayed_1" as TrackId,
      title: "Relayed Note",
      coverHash: "cov_relay",
    };
    let serverCursor = 1;

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      createWebSocket: (url) => {
        wsUrls.push(url);
        return {
          readyState: 1,
          addEventListener: (type, listener) => {
            if (type === "message") wsMessageListeners.push(listener);
          },
          send: (data: string | Uint8Array) => {
            wsSentFrames.push(String(data));
          },
          close: () => {},
        };
      },
      fetch: async (url, init) => {
        if (url !== "https://relay.c-137.me/api/relay/tunnel/node_supercomputer") {
          throw new Error(`Unexpected direct fetch to ${url}`);
        }
        expect(init?.headers?.[RELAY_HEADER_CLIENT_AUTH]).toBe(keys.clientAuthProof);
        const envelope = JSON.parse(
          utf8Decode(await decryptRelayFrameAsync(keys.encKey, init?.body as Uint8Array, "req")),
        ) as RelayHttpRequestEnvelope;
        tunneledPaths.push(`${envelope.method} ${envelope.path}`);

        let payload: Uint8Array<ArrayBuffer>;
        if (envelope.path === "/api/auth/mobile-exchange") {
          payload = encodeTunnelJson(200, { token: "tok_relayed", user: { id: "danie" } });
        } else if (envelope.path === "/api/capabilities") {
          payload = encodeTunnelJson(200, {
            environmentId: "env_super",
            name: "supercomputer",
            kind: "remote",
            version: "1.0.0",
            features: {
              streaming: true,
              transcode: true,
              liveSync: true,
              acquisition: true,
              sonicRadio: false,
              scan: true,
              openSubsonic: true,
            },
            relay: {
              relayUrl: relay.relayUrl,
              nodeId: relay.nodeId,
            },
          });
        } else if (envelope.path.startsWith("/api/sync?")) {
          payload = encodeTunnelJson(200, {
            fromCursor: 0,
            cursor: serverCursor,
            hasMore: false,
            upsertedTracks:
              serverCursor === 1
                ? [relayedTrack]
                : [relayedTrack, { ...relayedTrack, id: "trk_relayed_2", title: "Relayed Two" }],
            removedTrackIds: [],
          });
        } else if (envelope.path === "/api/favorites") {
          payload = encodeTunnelJson(200, { trackIds: ["trk_relayed_1"], favoritedAtMs: {} });
        } else if (envelope.path.startsWith("/api/history")) {
          payload = encodeTunnelJson(200, { entries: [] });
        } else if (envelope.path === "/api/stats") {
          payload = encodeTunnelJson(200, {
            trackCount: serverCursor,
            albumCount: 1,
            artistCount: 1,
            memoryCount: 0,
            syncCursor: serverCursor,
          });
        } else if (envelope.path === "/api/auth/ws-ticket") {
          payload = encodeTunnelJson(200, { ticket: "tkt_relay_ws" });
        } else if (envelope.path === "/api/queue") {
          payload = encodeTunnelJson(404, { error: "empty" });
        } else {
          payload = encodeTunnelJson(404, { error: "not found" });
        }

        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () => "",
          arrayBuffer: async () => payload.buffer,
        };
      },
    });

    const probed = await store.probeServer("", relay);
    expect(probed.reachable).toBe(true);
    expect(probed.environmentId).toBe("env_super");
    expect(probed.capabilities.relay).toEqual({
      relayUrl: "https://relay.c-137.me",
      nodeId: "node_supercomputer",
    });

    const summary = await store.addEnvironmentWithPairCode(virtualUrl, "PAIR-R1", "Phone", relay);
    expect(summary.id).toBe("env_super");
    expect(summary.isRelayed).toBe(true);
    expect(summary.relayUrl).toBe("https://relay.c-137.me");
    expect(store.getLinkedEnvironments()).toHaveLength(1);
    expect(store.getLinkedEnvironments()[0]?.relay).toEqual(relay);

    await vi.waitFor(() => {
      expect(wsUrls.length).toBeGreaterThanOrEqual(1);
      expect(wsSentFrames.length).toBeGreaterThanOrEqual(1);
      expect(wsMessageListeners.length).toBeGreaterThanOrEqual(1);
    });

    expect(tunneledPaths).toContain("POST /api/auth/mobile-exchange");
    expect(tunneledPaths).toContain("GET /api/capabilities");
    expect(tunneledPaths).toContain("POST /api/auth/ws-ticket");
    expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual(["trk_relayed_1"]);

    expect(wsUrls[0]).toBe(
      `wss://relay.c-137.me/api/relay/client/node_supercomputer?auth=${keys.clientAuthProof}`,
    );
    const firstWsRaw = wsSentFrames[0]!;
    const authPayload = JSON.parse(
      utf8Decode(decryptRelayFrame(keys.encKey, base64UrlToBytes(firstWsRaw), "ws-c2n")),
    ) as { readonly type: string; readonly ticket: string };
    expect(authPayload).toEqual({ type: "auth", ticket: "tkt_relay_ws" });

    serverCursor = 2;
    const encryptedUpdate = encryptRelayFrame(
      keys.encKey,
      utf8Encode(JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 2 })),
      "ws-n2c",
      undefined,
      (len) => new Uint8Array(len).fill(0x55),
    );
    for (const listener of wsMessageListeners) {
      listener({ data: bytesToBase64Url(encryptedUpdate) });
    }

    await vi.waitFor(() => {
      expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual([
        "trk_relayed_1",
        "trk_relayed_2",
      ]);
    });

    store.dispose();
  });

  it("suppresses store notifications for playing position-only ticks while updating clock and previous()", async () => {
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async () => jsonResponse({}),
    });
    store.setLocalTracks([sampleTrack]);
    store.playQueue([sampleTrack], 0, "Songs", true);

    audio.emitSnapshot({
      isPlaying: true,
      isBuffering: false,
      positionMs: 1_000,
      durationMs: sampleTrack.durationMs,
      currentIndex: 0,
      activeTrackId: sampleTrack.id,
      error: null,
    });

    let storeNotifies = 0;
    let clockNotifies = 0;
    const unsubStore = store.subscribe(() => {
      storeNotifies += 1;
    });
    const unsubClock = store.clock.subscribeClock("timeline")(() => {
      clockNotifies += 1;
    });

    // Steady 250ms playing ticks should not fire store subscribers, only clock on second rollovers.
    audio.emitSnapshot({
      isPlaying: true,
      isBuffering: false,
      positionMs: 1_250,
      durationMs: sampleTrack.durationMs,
      currentIndex: 0,
      activeTrackId: sampleTrack.id,
      error: null,
    });
    audio.emitSnapshot({
      isPlaying: true,
      isBuffering: false,
      positionMs: 1_500,
      durationMs: sampleTrack.durationMs,
      currentIndex: 0,
      activeTrackId: sampleTrack.id,
      error: null,
    });
    audio.emitSnapshot({
      isPlaying: true,
      isBuffering: false,
      positionMs: 2_050,
      durationMs: sampleTrack.durationMs,
      currentIndex: 0,
      activeTrackId: sampleTrack.id,
      error: null,
    });

    expect(storeNotifies).toBe(0);
    expect(clockNotifies).toBe(1);
    expect(store.getClockSnapshot().positionMs).toBe(2_050);

    // previous() still observes live latestAudioPositionMs > 3000 even without store re-emit.
    audio.emitSnapshot({
      isPlaying: true,
      isBuffering: false,
      positionMs: 5_200,
      durationMs: sampleTrack.durationMs,
      currentIndex: 0,
      activeTrackId: sampleTrack.id,
      error: null,
    });
    expect(storeNotifies).toBe(0);
    store.previous();
    expect(audio.seeks).toContain(0);

    // Pause is a discrete change and emits immediately to store subscribers.
    audio.emitSnapshot({
      isPlaying: false,
      isBuffering: false,
      positionMs: 5_200,
      durationMs: sampleTrack.durationMs,
      currentIndex: 0,
      activeTrackId: sampleTrack.id,
      error: null,
    });
    expect(storeNotifies).toBe(1);
    expect(store.getSnapshot().audio.isPlaying).toBe(false);
    expect(store.getSnapshot().audio.positionMs).toBe(5_200);

    // subscribeClock returns a referentially stable subscribe function per demand.
    expect(store.clock.subscribeClock("lyrics-line")).toBe(
      store.clock.subscribeClock("lyrics-line"),
    );

    unsubClock();
    unsubStore();
    store.dispose();
  });

  it("halts PlaybackClock wakeups, closes LiveSync after grace, and defers lyrics/prev-prewarm while backgrounded", async () => {
    vi.useFakeTimers();
    try {
      const storage = makeMemoryStorage();
      const audio = makeFakeAudio();
      const trackA: Track = { ...sampleTrack, id: "trk_a" as TrackId, title: "Alpha" };
      const trackB: Track = { ...sampleTrack, id: "trk_b" as TrackId, title: "Beta" };
      const trackC: Track = { ...sampleTrack, id: "trk_c" as TrackId, title: "Gamma" };

      let wsConnectCount = 0;
      let wsCloseCount = 0;
      let lyricsFetches = 0;
      let syncFetches = 0;
      const prewarmedPaths: Array<string> = [];

      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        liveHiddenGraceMs: 5_000,
        createWebSocket: () => {
          wsConnectCount += 1;
          const handlers = new Map<string, Array<(e: { readonly data?: unknown }) => void>>();
          return {
            addEventListener: (type, listener) => {
              const list = handlers.get(type) ?? [];
              list.push(listener);
              handlers.set(type, list);
            },
            close: () => {
              wsCloseCount += 1;
              for (const fn of handlers.get("close") ?? []) fn({});
            },
          };
        },
        fetch: async (url) => {
          if (url.includes("/api/auth/ws-ticket")) return jsonResponse({ ticket: "tkt_1" });
          if (url.includes("/lyrics")) {
            lyricsFetches += 1;
            return jsonResponse({
              trackId: trackB.id,
              format: "synced",
              lines: [{ startMs: 0, endMs: 4_000, text: "Line one", words: [] }],
            });
          }
          if (url.includes("/prewarm")) {
            prewarmedPaths.push(url);
            return jsonResponse({ ok: true });
          }
          if (url.includes("/api/sync?")) {
            syncFetches += 1;
            return jsonResponse({
              fromCursor: 0,
              cursor: 1,
              hasMore: false,
              upsertedTracks: [trackA, trackB, trackC],
              removedTrackIds: [],
            });
          }
          if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) {
            return jsonResponse({
              trackCount: 3,
              albumCount: 1,
              artistCount: 1,
              memoryCount: 0,
              syncCursor: 1,
            });
          }
          if (url.includes("/api/queue")) return jsonResponse({ ok: true, revision: 1 });
          return jsonResponse({}, 404);
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
      await store.connectLive();
      expect(wsConnectCount).toBe(1);

      store.playQueue([trackA, trackB, trackC], 1, "Songs", true);
      audio.emitSnapshot({
        isPlaying: true,
        isBuffering: false,
        positionMs: 12_950,
        durationMs: trackB.durationMs,
        currentIndex: 1,
        activeTrackId: trackB.id,
        error: null,
      });

      // Lyrics panel is closed, so remote lyrics must not have been fetched yet.
      expect(lyricsFetches).toBe(0);

      let timelineTicks = 0;
      let noneTicks = 0;
      const unsubTimeline = store.clock.subscribeClock("timeline")(() => {
        timelineTicks += 1;
      });
      const unsubNone = store.clock.subscribeClock("none")(() => {
        noneTicks += 1;
      });

      // Background the app: PlaybackClock must stop firing completely even while playing.
      store.setAppVisible(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(timelineTicks).toBe(0);
      expect(noneTicks).toBe(0);
      // LiveSync socket should have been closed after the 5s hidden grace window and not reconnected.
      expect(wsCloseCount).toBe(1);
      expect(wsConnectCount).toBe(1);

      // Background track transition must not fetch lyrics and must skip previous-track prewarm.
      prewarmedPaths.length = 0;
      audio.emitSnapshot({
        isPlaying: true,
        isBuffering: false,
        positionMs: 0,
        durationMs: trackC.durationMs,
        currentIndex: 2,
        activeTrackId: trackC.id,
        error: null,
      });
      expect(lyricsFetches).toBe(0);
      expect(prewarmedPaths.some((u) => u.includes("trk_b"))).toBe(false);

      // Returning to foreground reconnects LiveSync, runs catch-up sync, and resumes timeline ticks.
      const syncBefore = syncFetches;
      store.setAppVisible(true);
      await vi.advanceTimersByTimeAsync(2_200);
      expect(wsConnectCount).toBe(2);
      expect(syncFetches).toBeGreaterThan(syncBefore);
      expect(timelineTicks).toBeGreaterThan(0);
      expect(noneTicks).toBe(0);

      // Opening lyrics while visible triggers the deferred lyrics fetch.
      store.setLyricsVisible(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(lyricsFetches).toBe(1);

      unsubTimeline();
      unsubNone();
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("long-press shuffle temporarily ignores tiering without mutating persisted shuffleConfig", () => {
    const storage = makeMemoryStorage();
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

  it("trains skip, shuffle, and suggestion models offline and syncs only private DP federated weights", async () => {
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const requestedUrls: Array<string> = [];
    const uploadedUpdates: Array<Record<string, unknown>> = [];

    const trackA: Track = { ...sampleTrack, id: "trk_ml_a" as TrackId, title: "Always Skipped" };
    const trackB: Track = { ...sampleTrack, id: "trk_ml_b" as TrackId, title: "Always Finished" };
    const trackC: Track = { ...sampleTrack, id: "trk_ml_c" as TrackId, title: "Another Song" };

    let globalRound = 0;
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      platform: "mobile",
      fetch: async (url, init) => {
        requestedUrls.push(`${init?.method ?? "GET"} ${url}`);
        if (url.includes("/api/ml/federated/update") && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          uploadedUpdates.push(body);
          globalRound += 1;
          return jsonResponse({
            modelVersion: FEDERATED_MODEL_VERSION,
            round: globalRound,
            totalSamples: 6,
            contributorUpdates: 1,
            updatedAtMs: 1_780_000_100_000,
            weights: {
              modelVersion: FEDERATED_MODEL_VERSION,
              skipWeights: Array.from({ length: 48 }, () => 0),
              skipBias: -0.2,
              shuffleWeights: Array.from({ length: 32 }, () => 0),
              shuffleBias: 0.25,
              suggestionWeights: Array.from({ length: 32 }, () => 0),
              suggestionBias: -0.1,
              zoneSkipLogits: [0.6, 0.2, 0, -0.2, -0.4],
              flowSkipLogits: [0.1, 0.5, 0.1, 0, -0.1, -0.2, 0, 0],
            },
            accepted: true,
          });
        }
        if (url.includes("/api/ml/federated/model")) {
          return jsonResponse({
            modelVersion: FEDERATED_MODEL_VERSION,
            round: globalRound,
            totalSamples: 0,
            contributorUpdates: 0,
            updatedAtMs: 1_780_000_000_000,
            weights: {
              modelVersion: FEDERATED_MODEL_VERSION,
              skipWeights: Array.from({ length: 48 }, () => 0),
              skipBias: -0.35,
              shuffleWeights: Array.from({ length: 32 }, () => 0),
              shuffleBias: 0.2,
              suggestionWeights: Array.from({ length: 32 }, () => 0),
              suggestionBias: -0.15,
              zoneSkipLogits: [0.55, 0.25, 0, -0.2, -0.45],
              flowSkipLogits: [0.1, 0.45, 0.15, -0.1, -0.2, -0.25, 0, 0],
            },
          });
        }
        return jsonResponse({}, 404);
      },
    });

    // Local-only mode must perform zero federated network requests.
    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_ml" });
    store.setMlSettings({ federatedPrivacyMode: "local_only" });
    store.recordVolumeSample(0.6);

    // Train offline across 6 plays/skips (including a Keysh volume-key artifact).
    for (let i = 0; i < 3; i += 1) {
      store.playQueue([trackA, trackB, trackC], 0, "Songs", true);
      audio.emitSnapshot({
        isPlaying: true,
        isBuffering: false,
        positionMs: 15_000,
        durationMs: trackA.durationMs,
        currentIndex: 0,
        activeTrackId: trackA.id,
        error: null,
      });
      if (i === 0) store.recordVolumeSample(0.66);
      store.next("notification");

      audio.emitSnapshot({
        isPlaying: true,
        isBuffering: false,
        positionMs: 195_000,
        durationMs: trackB.durationMs,
        currentIndex: 1,
        activeTrackId: trackB.id,
        error: null,
      });
      store.playQueue([trackC], 0, "Songs", true);
    }

    const localOnlyResult = await store.syncFederatedMl();
    expect(localOnlyResult.pulled).toBe(false);
    expect(localOnlyResult.uploaded).toBe(false);
    expect(requestedUrls.filter((u) => u.includes("/api/ml/federated"))).toHaveLength(0);

    const report = store.getSkipFrequencyReport();
    expect(report.totalEvents).toBe(6);
    expect(report.totalSkips).toBe(3);
    expect(report.totalCompleted).toBe(3);
    expect(report.volumeProfile.filteredArtifacts).toBeGreaterThanOrEqual(1);

    const predA = store.predictTrackSkip(trackA);
    const predB = store.predictTrackSkip(trackB);
    expect(predA.skipProbability).toBeGreaterThan(predB.skipProbability);

    // Enable DP Balanced federated learning and sync: only DP weight deltas are sent, zero raw logs.
    store.setMlSettings({ federatedPrivacyMode: "dp_balanced" });
    const fedResult = await store.syncFederatedMl();
    expect(fedResult.uploaded).toBe(true);
    expect(fedResult.round).toBe(1);
    expect(uploadedUpdates).toHaveLength(1);
    expect(requestedUrls.some((u) => u.includes("/api/telemetry/events"))).toBe(false);
    const serializedUpload = JSON.stringify(uploadedUpdates[0]);
    expect(serializedUpload).not.toContain(trackA.id);
    expect(serializedUpload).not.toContain(trackA.title);

    store.dispose();
  });

  it("handles native volumeNext and volumePrevious commands with volume_key skip trigger", () => {
    const storage = makeMemoryStorage();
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
    audio.emitSnapshot({
      isPlaying: true,
      isBuffering: false,
      positionMs: 14_000,
      durationMs: trackA.durationMs,
      currentIndex: 0,
      activeTrackId: trackA.id,
      error: null,
    });
    audio.emitRemoteCommand("volumeNext");
    expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);

    audio.emitSnapshot({
      isPlaying: true,
      isBuffering: false,
      positionMs: 1_500,
      durationMs: trackB.durationMs,
      currentIndex: 1,
      activeTrackId: trackB.id,
      error: null,
    });
    audio.emitRemoteCommand("volumePrevious");
    expect(store.getSnapshot().currentTrack?.id).toBe(trackA.id);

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

  it("keeps merged tracks and searchIndex stable across pinTrack/unpinTrack and no-op catalog syncs", async () => {
    const baseStorage = makeMemoryStorage();
    const setItemKeys: Array<string> = [];
    const storage = {
      getItem: (key: string) => baseStorage.getItem(key),
      setItem: (key: string, value: string) => {
        setItemKeys.push(key);
        baseStorage.setItem(key, value);
      },
      removeItem: (key: string) => baseStorage.removeItem(key),
    };
    const audio = makeFakeAudio();
    const pinnedIds = new Set<string>();
    const trackA: Track = { ...sampleTrack, id: "trk_perf_a" as TrackId, title: "Alpha" };
    const trackB: Track = { ...sampleTrack, id: "trk_perf_b" as TrackId, title: "Beta" };
    let syncCall = 0;

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      offline: {
        isTrackPinned: (id) => pinnedIds.has(id),
        getLocalAudioUri: (id) => (pinnedIds.has(id) ? `file:///offline/${id}.audio` : null),
        listPinnedTrackIds: () => [...pinnedIds],
        pinTrack: async (ref) => {
          pinnedIds.add(ref.id);
        },
        unpinTrack: async (id) => {
          pinnedIds.delete(id);
        },
      },
      fetch: async (url) => {
        if (url.includes("/api/sync?")) {
          syncCall += 1;
          if (syncCall === 1) {
            return jsonResponse({
              fromCursor: 0,
              cursor: 2,
              hasMore: false,
              upsertedTracks: [trackB, trackA],
              removedTrackIds: [],
            });
          }
          return jsonResponse({
            fromCursor: 2,
            cursor: 2,
            hasMore: false,
            upsertedTracks: [],
            removedTrackIds: [],
          });
        }
        if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
        if (url.includes("/api/playlists")) return jsonResponse({ playlists: [] });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return jsonResponse({
            trackCount: 2,
            albumCount: 1,
            artistCount: 1,
            totalDurationMs: 400_000,
            totalBytes: 20_000_000,
            syncCursor: 2,
          });
        }
        return jsonResponse({}, 404);
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_perf" });
    await store.syncAll();

    const snapAfterInitialSync = store.getSnapshot();
    expect(snapAfterInitialSync.tracks.map((t) => t.id)).toEqual([trackA.id, trackB.id]);

    // Pinning and unpinning must not rebuild the merged track list or search index.
    await store.pinTrack(trackA);
    const snapAfterPin = store.getSnapshot();
    expect(snapAfterPin.pinnedTrackIds.has(trackA.id)).toBe(true);
    expect(snapAfterPin.tracks).toBe(snapAfterInitialSync.tracks);
    expect(snapAfterPin.searchIndex).toBe(snapAfterInitialSync.searchIndex);

    await store.unpinTrack(trackA.id);
    const snapAfterUnpin = store.getSnapshot();
    expect(snapAfterUnpin.pinnedTrackIds.has(trackA.id)).toBe(false);
    expect(snapAfterUnpin.tracks).toBe(snapAfterInitialSync.tracks);
    expect(snapAfterUnpin.searchIndex).toBe(snapAfterInitialSync.searchIndex);

    // No-op delta sync must keep tracks/searchIndex identical and skip rewriting cached catalog JSON.
    setItemKeys.length = 0;
    await store.syncAll();
    const snapAfterNoOpSync = store.getSnapshot();
    expect(snapAfterNoOpSync.tracks).toBe(snapAfterInitialSync.tracks);
    expect(snapAfterNoOpSync.searchIndex).toBe(snapAfterInitialSync.searchIndex);
    expect(setItemKeys.some((key) => key.includes("catalog"))).toBe(false);

    store.dispose();
  });

  it("threads favoriteAddedAtMs into ML suggestions and refreshes cached history priors when silence priors arrive", async () => {
    const dayMs = 86_400_000;
    const nowMs = Date.UTC(2026, 11, 20, 15, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const storage = makeMemoryStorage();
    const audio = makeFakeAudio();
    const freshTrack: Track = {
      ...sampleTrack,
      id: "trk_fav_fresh" as TrackId,
      title: "Fresh Heart",
      artist: "Artist One",
    };
    const olderTrack: Track = {
      ...sampleTrack,
      id: "trk_fav_old" as TrackId,
      title: "Older Heart",
      artist: "Artist Two",
    };

    try {
      // Seed an older cached history-priors payload without silenceOnsetByHour.
      storage.setItem(
        "grace.ml.history_priors.v1",
        JSON.stringify({
          totalPlays: 20,
          earliestPlayAtMs: nowMs - 90 * dayMs,
          latestPlayAtMs: nowMs - 3 * dayMs,
          daypartPlays: [0, 0, 5, 5, 5, 5, 0, 0],
          dayOfWeekPlays: [3, 3, 3, 3, 3, 3, 2],
          quarterPlays: [5, 5, 5, 5],
          tracks: [],
          artists: [],
        }),
      );

      const silenceOnsetByHour = Array.from({ length: 24 }, (_, h) => (h === 22 ? 6 : 0));
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        fetch: async (url) => {
          if (url.includes("/api/sync?")) {
            return jsonResponse({
              fromCursor: 0,
              cursor: 1,
              hasMore: false,
              upsertedTracks: [olderTrack, freshTrack],
              removedTrackIds: [],
            });
          }
          if (url.includes("/api/favorites")) {
            return jsonResponse({
              trackIds: [freshTrack.id, olderTrack.id],
              favoritedAtMs: {
                [freshTrack.id]: nowMs - dayMs,
                [olderTrack.id]: nowMs - 365 * dayMs,
              },
            });
          }
          if (url.includes("/api/history/ml-priors")) {
            return jsonResponse({
              totalPlays: 20,
              earliestPlayAtMs: nowMs - 90 * dayMs,
              latestPlayAtMs: nowMs - 3 * dayMs,
              daypartPlays: [0, 0, 5, 5, 5, 5, 0, 0],
              dayOfWeekPlays: [3, 3, 3, 3, 3, 3, 2],
              quarterPlays: [5, 5, 5, 5],
              tracks: [],
              artists: [],
              silenceOnsetByHour,
              silenceGapWeight: 6,
              totalPreSilencePlays: 6,
            });
          }
          if (url.includes("/api/playlists")) return jsonResponse({ playlists: [] });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) {
            return jsonResponse({
              trackCount: 2,
              albumCount: 1,
              artistCount: 2,
              totalDurationMs: 400_000,
              totalBytes: 20_000_000,
              syncCursor: 1,
            });
          }
          return jsonResponse({}, 404);
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_ml" });
      await store.syncAll();

      // Even with identical totalPlays/latestPlayAtMs/tracks.length, upgrading to silenceOnsetByHour triggers hydration.
      const hydrated = await store.hydrateMlPriors();
      expect(hydrated).toBe(true);

      // Fresh favorite outranks year-old favorite in suggestions via time-decayed Heart comfort floor.
      const suggestions = store.getSuggestions(2);
      expect(suggestions[0]?.track.id).toBe(freshTrack.id);
      expect(suggestions[0]?.score).toBeGreaterThan(suggestions[1]!.score);

      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

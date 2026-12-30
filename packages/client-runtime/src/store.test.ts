import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import type { GraceAudioHost } from "./host.ts";
import { DEFAULT_LYRICS_PREFS } from "./parsers.ts";
import { GraceClientStore } from "./store.ts";
import { makeStorage } from "./test-utils.ts";
import {
  jsonResponse,
  flushMicrotasks,
  makeAudioSnapshot,
  makeStatsPayload,
  makeStatsResponse,
  makeSyncResponse,
  makeFakeAudio,
  sampleTrack,
} from "./store-test-helpers.ts";

describe("GraceClientStore", () => {
  it("uses the hosted origin without persisting a link or sending bearer auth", async () => {
    const storage = makeStorage();
    const requests: string[] = [];
    const store = new GraceClientStore({
      hostedOrigin: "https://music.c-137.me",
      storage,
      audio: makeFakeAudio().host,
      fetch: async (url, init) => {
        requests.push(url);
        expect(init?.headers?.Authorization).toBeUndefined();
        return jsonResponse({}, 401);
      },
    });
    await store.syncAll();
    expect(requests[0]).toMatch(/^https:\/\/music\.c-137\.me\/api\//u);
    expect(store.getLinkedEnvironments()).toEqual([]);
    expect(storage.getItem("grace.connection.v1")).toBeNull();
    expect(storage.getItem("grace.environments.v1")).toBeNull();
    store.dispose();
  });

  it("restores known lyrics preferences and drops obsolete and invalid fields on save", () => {
    const storage = makeStorage();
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
    const storage = makeStorage();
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
          return jsonResponse({
            token: "tok_test",
            id: "tok_test",
            label: "Device",
            user: { id: "danie", username: "danie", displayName: "Daniel", role: "member" },
          });
        }
        if (url.includes("/api/sync?")) {
          return makeSyncResponse([sampleTrack]);
        }
        if (url.includes("/api/favorites")) {
          return jsonResponse({ trackIds: ["trk_1"], favoritedAtMs: {} });
        }
        if (url.includes("/favorite")) {
          favoriteMethods.push(init?.method ?? "GET");
          return jsonResponse({ ok: true });
        }
        if (url.includes("/api/history")) {
          return jsonResponse({ entries: [] });
        }
        if (url.includes("/api/stats")) {
          return makeStatsResponse();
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

            trackId: "od_test",
            artist: "Artist",
            title: "Title",
            album: "Album",
            durationMs: 1000,
            updatedAtMs: 1,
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
    expect(store.getCoverUrlForTrack(savedOnDemandTrack, 128)).toBe(
      "https://grace.c-137.me/api/covers/deadbeef0123456789abcdef?w=128",
    );

    store.updateLyricsPrefs({ syllableSync: false });
    expect(store.getSnapshot().lyricsPrefs.syllableSync).toBe(false);
    store.dispose();
  });

  it("replaces HTML sign-in pages with an actionable error instead of raw JSON parse failure", async () => {
    const storage = makeStorage();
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

  it("recognizes HTML error bodies with leading whitespace while accepting whitespace-prefixed JSON", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const jsonStore = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("unused");
        },
        text: async () => ` \n\t ${JSON.stringify(makeStatsPayload())}`,
      }),
    });
    await jsonStore.connectWithToken("https://grace.c-137.me", "grc_test");
    expect(jsonStore.getSnapshot().serverUrl).toBe("https://grace.c-137.me");
    jsonStore.dispose();

    const htmlStore = new GraceClientStore({
      storage: makeStorage(),
      audio: audio.host,
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("unused");
        },
        text: async () => " \n\t <!doctype html><html><body>Sign in</body></html>",
      }),
    });
    await expect(htmlStore.connectWithToken("https://grace.c-137.me", "grc_test")).rejects.toThrow(
      "Server returned an HTML sign-in page",
    );
    htmlStore.dispose();
  });

  it("pins offline covers and lyrics, falls back offline, and invalidates stale or deleted pins on sync", async () => {
    const storage = makeStorage();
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
            lines: [
              { startMs: 1000, endMs: 1000, text: "Hello offline world", voice: "lead", words: [] },
            ],
          });
        }
        if (url.includes("/api/sync?")) {
          if (serverPhase === "initial") {
            return makeSyncResponse([trackWithCover]);
          }
          if (serverPhase === "upgraded") {
            return makeSyncResponse([trackUpgraded], { fromCursor: 1, cursor: 2 });
          }
          return makeSyncResponse([], {
            fromCursor: 2,
            cursor: 3,
            removedTrackIds: [trackWithCover.id],
          });
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return makeStatsResponse({
            trackCount: serverPhase === "removed" ? 0 : 1,
            albumCount: serverPhase === "removed" ? 0 : 1,
            artistCount: serverPhase === "removed" ? 0 : 1,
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
    expect(store.getCoverUrlForTrack(trackWithCover, 512)).toBe(
      "file:///offline_covers/trk_1.img?v=cov_abc",
    );
    expect(store.getCoverUrlForTrack({ ...trackWithCover, coverHash: "cov_2" }, 512)).toBe(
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
    expect(pinCount).toBe(2);

    serverPhase = "removed";
    await store.syncAll();
    expect(store.getSnapshot().pinnedTrackIds.has(trackWithCover.id)).toBe(false);
    expect(pinnedIds.has(trackWithCover.id)).toBe(false);
    store.dispose();
  });

  it("queues failed favorite toggles and play events offline and replays them before reading server state", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const callOrder: Array<string> = [];
    let online = false;
    const serverFavs = new Set<TrackId>();

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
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
          return makeSyncResponse([sampleTrack]);
        }
        if (url.includes("/api/favorites")) {
          callOrder.push("GET /favorites");
          return jsonResponse({ trackIds: [...serverFavs], favoritedAtMs: {} });
        }
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return makeStatsResponse();
        }
        return jsonResponse({}, 404);
      },
    });

    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
    store.playQueue([sampleTrack], 0, "Library", true);
    await store.toggleFavorite(sampleTrack.id);
    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 6_000,
        durationMs: sampleTrack.durationMs,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
      }),
    );
    await flushMicrotasks();
    const queuedPlays = JSON.parse(storage.getItem("grace.pendingPlays.v1") ?? "[]") as Array<
      Record<string, unknown>
    >;
    expect(queuedPlays).toHaveLength(1);
    expect(queuedPlays[0]?.trackId).toBe("trk_1");
    expect(typeof queuedPlays[0]?.playedAtMs).toBe("number");

    // Reconnect and sync: replay runs before GET /favorites so the favorite survives.
    online = true;
    await store.syncAll();

    expect(callOrder.indexOf("PUT /favorite")).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf("POST /history/play")).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf("PUT /favorite")).toBeLessThan(callOrder.indexOf("GET /favorites"));
    expect(store.getSnapshot().favoriteIds.has(sampleTrack.id)).toBe(true);
    store.dispose();
  });

  it("syncs Music Memories on connect and through live memory frames, and caches them for offline starts", async () => {
    vi.useFakeTimers();
    const storage = makeStorage();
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
    const fetchOnline = async (url: string) => {
      if (url.includes("/api/auth/ws-ticket"))
        return jsonResponse({ ticket: "tkt_m", expiresAtMs: 600_000 });
      if (url.includes("/api/sync?")) {
        return makeSyncResponse([sampleTrack]);
      }
      if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [], favoritedAtMs: {} });
      if (url.includes("/api/history")) return jsonResponse({ entries: [] });
      if (url.includes("/api/stats")) {
        return makeStatsResponse({ memoryCount: serverMemories.length });
      }
      if (url.endsWith("/api/memories")) return jsonResponse({ memories: serverMemories });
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

  it("keeps merged tracks and searchIndex stable across pinTrack/unpinTrack and no-op catalog syncs", async () => {
    const baseStorage = makeStorage();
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
            return makeSyncResponse([trackB, trackA], { cursor: 2 });
          }
          return makeSyncResponse([], { fromCursor: 2, cursor: 2 });
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        if (url.includes("/api/playlists")) return jsonResponse({ playlists: [] });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return makeStatsResponse({
            trackCount: 2,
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

  it("auto-swaps non-playing queued copies on lossless ready and switches active track on switchOnDemandToLibrary", async () => {
    const storage = makeStorage();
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
            artist: "Artist",
            title: "Title",
            album: "Album",
            durationMs: 1000,
            updatedAtMs: 1,
          });
        }
        if (url.includes("/api/sync?")) {
          return makeSyncResponse([upgradedTrack, otherTrack], { cursor: 2 });
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return makeStatsResponse({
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

  it("preserves autoPlay when replaceQueuedTrack swaps the active track while buffering or retrying", async () => {
    const odTrack: Track = {
      ...sampleTrack,
      id: "od_yt_buf00000001" as TrackId,
      title: "Buffering Song",
      codec: "opus",
      sizeBytes: 0,
    };
    const upgradedTrack: Track = {
      ...sampleTrack,
      id: "trk_buf_flac_0001" as TrackId,
      title: "Buffering Song",
      codec: "flac",
      sizeBytes: 20_000_000,
    };
    const setQueueCalls: Array<{ readonly autoPlay: boolean }> = [];
    const audio = makeFakeAudio();
    const wrappedAudio: GraceAudioHost = {
      ...audio.host,
      setQueue: (tracks, startIndex, startPosMs, autoPlay) => {
        setQueueCalls.push({ autoPlay });
        audio.host.setQueue(tracks, startIndex, startPosMs, autoPlay);
      },
    };
    const store = new GraceClientStore({
      audio: wrappedAudio,
      storage: makeStorage(),
      fetch: async () => jsonResponse({}),
    });
    store.playQueue([odTrack], 0, "Test", true);
    audio.emitSnapshot({
      isPlaying: false,
      isBuffering: true,
      positionMs: 12_000,
      durationMs: 221_000,
      currentIndex: 0,
      activeTrackId: odTrack.id,
      error: null,
    });
    setQueueCalls.length = 0;
    const replacedWhileBuffering = await store.replaceQueuedTrack(odTrack.id, upgradedTrack);
    expect(replacedWhileBuffering).toBe(true);
    expect(setQueueCalls).toEqual([{ autoPlay: true }]);

    // Also verify retrying error state preserves autoPlay.
    store.playQueue([odTrack], 0, "Test", true);
    audio.emitSnapshot({
      isPlaying: false,
      isBuffering: false,
      positionMs: 15_000,
      durationMs: 221_000,
      currentIndex: 0,
      activeTrackId: odTrack.id,
      error: "Reconnecting...",
    });
    setQueueCalls.length = 0;
    const replacedWhileRetrying = await store.replaceQueuedTrack(odTrack.id, upgradedTrack);
    expect(replacedWhileRetrying).toBe(true);
    expect(setQueueCalls).toEqual([{ autoPlay: true }]);

    // Intentionally paused playback (autoPlay=false) must NOT auto-start even while buffering.
    store.playQueue([odTrack], 0, "Test", false);
    audio.emitSnapshot({
      isPlaying: false,
      isBuffering: true,
      positionMs: 0,
      durationMs: 221_000,
      currentIndex: 0,
      activeTrackId: odTrack.id,
      error: null,
    });
    setQueueCalls.length = 0;
    const replacedWhilePausedBuffering = await store.replaceQueuedTrack(odTrack.id, upgradedTrack);
    expect(replacedWhilePausedBuffering).toBe(true);
    expect(setQueueCalls).toEqual([{ autoPlay: false }]);

    // Paused externally (e.g. notification pause) must also keep autoPlay=false.
    store.playQueue([odTrack], 0, "Test", true);
    audio.emitSnapshot({
      isPlaying: false,
      isBuffering: false,
      positionMs: 20_000,
      durationMs: 221_000,
      currentIndex: 0,
      activeTrackId: odTrack.id,
      error: null,
    });
    setQueueCalls.length = 0;
    const replacedAfterPause = await store.replaceQueuedTrack(odTrack.id, upgradedTrack);
    expect(replacedAfterPause).toBe(true);
    expect(setQueueCalls).toEqual([{ autoPlay: false }]);

    // jumpToQueueIndex starts playback with autoPlay=true and keeps it through buffering.
    store.playQueue([odTrack], 0, "Test", false);
    store.jumpToQueueIndex(0);
    audio.emitSnapshot({
      isPlaying: false,
      isBuffering: true,
      positionMs: 0,
      durationMs: 221_000,
      currentIndex: 0,
      activeTrackId: odTrack.id,
      error: null,
    });
    setQueueCalls.length = 0;
    const replacedAfterJump = await store.replaceQueuedTrack(odTrack.id, upgradedTrack);
    expect(replacedAfterJump).toBe(true);
    expect(setQueueCalls).toEqual([{ autoPlay: true }]);
    store.dispose();
  });

  it("preserves unresolved queue entries on paused partial restore and prefers newer native checkpoint", () => {
    const storage = makeStorage();
    const a: Track = { ...sampleTrack, id: "a" as TrackId, title: "A" };
    const b: Track = { ...sampleTrack, id: "b" as TrackId, title: "B" };
    const c: Track = { ...sampleTrack, id: "c" as TrackId, title: "C" };
    storage.setItem(
      "grace.playback.v1",
      JSON.stringify({
        queueIds: [a.id, b.id, c.id],
        queueIndex: 0,
        currentTrackId: a.id,
        positionMs: 12_000,
        updatedAtMs: 1_000,
        shuffle: false,
        repeatMode: "off",
      }),
    );
    storage.setItem(
      "grace.playback.checkpoint.v1",
      JSON.stringify({
        trackId: a.id,
        positionMs: 48_000,
        updatedAtMs: 2_000,
      }),
    );
    const audio = makeFakeAudio();
    const store = new GraceClientStore({
      fetch: async () => jsonResponse({}),
      audio: audio.host,
      storage,
    });
    store.setLocalTracks([a, c], (id) => `file:///offline/${id}.flac`);
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([a.id, c.id]);
    expect(store.getSnapshot().audio.positionMs).toBe(48_000);
    // Native reports track A paused: must NOT discard pendingPlaybackRestore for B.
    audio.emitSnapshot({
      isPlaying: false,
      isBuffering: false,
      positionMs: 48_000,
      durationMs: 200_000,
      currentIndex: 0,
      activeTrackId: a.id,
      error: null,
    });
    store.setLocalTracks([a, b, c], (id) => `file:///offline/${id}.flac`);
    expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([a.id, b.id, c.id]);
    store.dispose();
  });

  it("preserves duplicate queue occurrences across shuffle toggle and removeFromQueue", () => {
    const a: Track = { ...sampleTrack, id: "dup_a" as TrackId, title: "Dup A" };
    const b: Track = { ...sampleTrack, id: "dup_b" as TrackId, title: "Dup B" };
    const c: Track = { ...sampleTrack, id: "dup_c" as TrackId, title: "Dup C" };
    const store = new GraceClientStore({
      fetch: async () => jsonResponse({}),
      audio: makeFakeAudio().host,
      storage: makeStorage(),
    });
    store.playQueue([a, b, a, c], 0, "Test", false);
    store.toggleShuffle();
    expect(
      store
        .getSnapshot()
        .queue.map((t) => t.id)
        .sort(),
    ).toEqual([a.id, a.id, b.id, c.id]);
    store.removeFromQueue(0);
    expect(store.getSnapshot().queue.filter((t) => t.id === a.id)).toHaveLength(1);
    store.dispose();
  });
});

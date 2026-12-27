import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import { filterTracksByEnvironment } from "./environmentRegistry.ts";
import {
  encodeTrackRef,
  LOCAL_ENVIRONMENT_ID,
  scopedStorageKey,
  STORAGE_KEY_LINKED_ENVIRONMENTS,
} from "./index.ts";
import { GraceClientStore } from "./store.ts";
import { makeStorage } from "./test-utils.ts";
import {
  jsonResponse,
  makeStatsResponse,
  makeSyncResponse,
  makeCapabilitiesPayload,
  makeCapabilitiesResponse,
  makeFakeAudio,
  sampleTrack,
} from "./store-test-helpers.ts";

describe("GraceClientStore environments", () => {
  it("auto-migrates legacy grace.connection.v1 and upgrades provisional id on /api/capabilities", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const pinnedIds = new Set<string>(["trk_1"]);

    storage.setItem(
      "grace.connection.v1",
      JSON.stringify({ serverUrl: "https://music.c-137.me/", token: "tok_legacy" }),
    );
    storage.setItem("grace.catalog.v1", JSON.stringify([sampleTrack]));
    storage.setItem("grace.favorites.v1", JSON.stringify(["trk_1"]));
    storage.setItem("grace.cursor.v1", "4");

    const caps = makeCapabilitiesPayload(
      "env_home",
      "Home Server",
      { acquisition: true, sonicRadio: true, openSubsonic: true },
      { version: "2.0.0" },
    );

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
          return makeSyncResponse([], { fromCursor: 4, cursor: 4 });
        }
        if (url.includes("/api/favorites")) {
          return jsonResponse({ trackIds: ["trk_1"], favoritedAtMs: {} });
        }
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return makeStatsResponse({ syncCursor: 4 });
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
    const storage = makeStorage();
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
          return makeCapabilitiesResponse("env_a", "Server A");
        }
        if (url === "https://b.example.com/api/capabilities") {
          return makeCapabilitiesResponse("env_b", "Server B", {
            acquisition: true,
            sonicRadio: true,
            scan: false,
          });
        }
        if (url.startsWith("https://a.example.com/api/sync?")) {
          return makeSyncResponse([trackA]);
        }
        if (url.startsWith("https://b.example.com/api/sync?")) {
          return makeSyncResponse([trackB]);
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        if (url.includes("/api/history/play")) return jsonResponse({ ok: true });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return makeStatsResponse();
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
          return jsonResponse(
            {
              id: "mem_b_1",
              userId: "usr_1",
              trackId: "trk_1",
              recognizedTitle: body.recognizedTitle,
              recognizedArtist: "Studio Artist",
              heardAtMs: 1_796_880_000_000,
              source: "playback",
            },
            201,
          );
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
          c.url === "https://b.example.com/api/tracks/trk_1/favorite?delta=1" &&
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
    const storage = makeStorage();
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
          return makeCapabilitiesResponse("env_home", "Home", {
            acquisition: true,
            sonicRadio: true,
            openSubsonic: true,
          });
        }
        if (url.includes("/api/sync?")) {
          return makeSyncResponse([trackPinned, trackDup, trackUncached]);
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) {
          return makeStatsResponse({ trackCount: 3 });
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

  it("skips offline host probes for unpinned tracks while resolving pinned, local, and duplicate media", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const prewarmedUrls: Array<string> = [];
    const prewarmRequests: Array<string> = [];
    const pinnedIds = new Set<string>(["trk_pinned", "local_pinned"]);
    const audioCalls: Array<string> = [];
    const coverCalls: Array<string> = [];
    let pinnedProbeCalls = 0;

    const localPlain: Track = {
      ...sampleTrack,
      id: "local_plain" as TrackId,
      title: "Local Plain",
      artist: "Local",
      album: "Local",
    };
    const localPinned: Track = {
      ...sampleTrack,
      id: "local_pinned" as TrackId,
      title: "Local Pinned",
      artist: "Local",
      album: "Local",
    };
    const localDup: Track = {
      ...sampleTrack,
      id: "local_dup_1" as TrackId,
      title: "midnight city",
      artist: "m83",
      album: "Hurry Up",
      durationMs: 244_000,
    };
    const trackPinned: Track = {
      ...sampleTrack,
      id: "trk_pinned" as TrackId,
      title: "Pinned",
      coverHash: "cov_same",
    };
    const trackUnpinned: Track = {
      ...sampleTrack,
      id: "trk_unpinned" as TrackId,
      title: "Unpinned",
      coverHash: "cov_same",
    };
    const trackDup: Track = {
      ...sampleTrack,
      id: "trk_dup" as TrackId,
      title: "Midnight City",
      artist: "M83",
      album: "Hurry Up",
      durationMs: 243_000,
      coverHash: "cov_dup",
    };

    const store = new GraceClientStore({
      storage,
      audio: {
        ...audio.host,
        prewarmUrl: (url) => {
          prewarmedUrls.push(url);
        },
      },
      isNetworkMetered: () => true,
      offline: {
        isTrackPinned: (id) => {
          pinnedProbeCalls += 1;
          return pinnedIds.has(id);
        },
        getLocalAudioUri: (id) => {
          audioCalls.push(id);
          return pinnedIds.has(id) ? `file:///offline/${id}.flac` : null;
        },
        getLocalCoverUri: (id) => {
          coverCalls.push(id);
          return pinnedIds.has(id) ? `file:///offline_covers/${id}.img` : null;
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
        if (url.includes("/prewarm")) {
          prewarmRequests.push(url);
          return jsonResponse({ ok: true });
        }
        if (url.endsWith("/api/capabilities")) {
          return makeCapabilitiesResponse("env_home", "Home");
        }
        if (url.includes("/api/sync?")) {
          return makeSyncResponse([trackPinned, trackUnpinned, trackDup]);
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: 3 });
        return jsonResponse({}, 404);
      },
    });

    store.setLocalTracks([localPlain, localPinned, localDup], (id) => {
      if (id === localPinned.id) return null;
      return `file:///local/${id}.flac`;
    });
    store.setLocalCoverResolver((id) => {
      if (id === localPlain.id || id === localDup.id) return `file:///local_covers/${id}.jpg`;
      return null;
    });
    await store.addEnvironment("https://home.example.com", "tok_home");
    audioCalls.length = 0;
    coverCalls.length = 0;
    pinnedProbeCalls = 0;

    expect(store.getStreamUrlForTrack(trackUnpinned)).toBe(
      "https://home.example.com/api/tracks/trk_unpinned/stream?format=opus&bitrate=128",
    );
    expect(store.getCoverUrlForTrack(trackUnpinned, 128)).toBe(
      "https://home.example.com/api/covers/cov_same?w=128",
    );
    expect(store.isTrackStreamingOpus(trackUnpinned)).toBe(true);
    expect(audioCalls).toEqual([]);
    expect(coverCalls).toEqual([]);
    expect(pinnedProbeCalls).toBe(0);

    expect(store.getStreamUrlForTrack(trackPinned)).toBe("file:///offline/trk_pinned.flac");
    expect(store.getCoverUrlForTrack(trackPinned, 512)).toBe(
      "file:///offline_covers/trk_pinned.img?v=cov_same",
    );
    expect(store.isTrackStreamingOpus(trackPinned)).toBe(false);
    expect(audioCalls).toEqual(["trk_pinned"]);
    expect(coverCalls).toEqual(["trk_pinned"]);
    expect(pinnedProbeCalls).toBe(0);

    audioCalls.length = 0;
    coverCalls.length = 0;
    expect(store.getStreamUrlForTrack(localPlain)).toBe("file:///local/local_plain.flac");
    expect(store.getCoverUrlForTrack(localPlain)).toBe("file:///local_covers/local_plain.jpg");
    expect(audioCalls).toEqual([]);
    expect(coverCalls).toEqual([]);
    expect(store.getStreamUrlForTrack(localPinned)).toBe("file:///offline/local_pinned.flac");
    expect(store.getCoverUrlForTrack(localPinned)).toBe("file:///offline_covers/local_pinned.img");
    expect(audioCalls).toEqual(["local_pinned"]);
    expect(coverCalls).toEqual(["local_pinned"]);

    audioCalls.length = 0;
    coverCalls.length = 0;
    expect(store.getStreamUrlForTrack(trackDup)).toBe("file:///local/local_dup_1.flac");
    expect(audioCalls).toEqual([]);
    expect(coverCalls).toEqual([]);

    prewarmedUrls.length = 0;
    prewarmRequests.length = 0;
    audioCalls.length = 0;
    coverCalls.length = 0;
    pinnedProbeCalls = 0;
    store.playQueue([trackPinned, trackUnpinned], 0, "Library", true);
    expect(prewarmRequests.some((url) => url.includes("trk_unpinned"))).toBe(true);
    expect(prewarmedUrls.some((url) => url.includes("trk_unpinned"))).toBe(true);
    expect(audioCalls.length).toBeGreaterThan(0);
    expect(audioCalls.every((id) => id === "trk_pinned")).toBe(true);
    expect(coverCalls.every((id) => id === "trk_pinned")).toBe(true);
    expect(pinnedProbeCalls).toBe(0);
    store.dispose();
  });

  it("reuses unavailableTrackIds for unchanged inputs and invalidates on pin, duplicate, and status changes", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const pinnedIds = new Set<string>();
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
        pinTrack: async (ref) => {
          pinnedIds.add(ref.id);
        },
        unpinTrack: async (id) => {
          pinnedIds.delete(id);
        },
        listPinnedTrackIds: () => [...pinnedIds],
      },
      fetch: async (url) => {
        if (!serverOnline) throw new Error("Network offline");
        if (url.endsWith("/api/capabilities")) {
          return makeCapabilitiesResponse("env_home", "Home");
        }
        if (url.includes("/api/sync?")) {
          return makeSyncResponse([trackPinned, trackDup, trackUncached]);
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: 3 });
        return jsonResponse({}, 404);
      },
    });

    store.setLocalTracks([localDup], (id) => `file:///local_music/${id}.flac`);
    await store.addEnvironment("https://home.example.com", "tok_home");
    serverOnline = false;
    await store.syncEnvironment("env_home");

    const first = store.getSnapshot().unavailableTrackIds;
    expect(first.has(trackUncached.id)).toBe(true);

    await store.toggleFavorite(trackPinned.id);
    expect(store.getSnapshot().unavailableTrackIds).toBe(first);

    await store.pinTrack(trackUncached);
    await store.toggleFavorite(trackPinned.id);
    const afterPin = store.getSnapshot().unavailableTrackIds;
    expect(afterPin).not.toBe(first);
    expect(afterPin.has(trackUncached.id)).toBe(false);

    await store.unpinTrack(trackUncached.id);
    await store.toggleFavorite(trackPinned.id);
    const afterUnpin = store.getSnapshot().unavailableTrackIds;
    expect(afterUnpin).not.toBe(afterPin);
    expect(afterUnpin.has(trackUncached.id)).toBe(true);

    const localUncachedDup: Track = {
      ...sampleTrack,
      id: "local_uncached_dup" as TrackId,
      title: "Cloud Only",
      artist: "Remote",
      album: "Cloud",
    };
    store.setLocalTracks([localDup, localUncachedDup], (id) => `file:///local_music/${id}.flac`);
    const afterDuplicate = store.getSnapshot().unavailableTrackIds;
    expect(afterDuplicate).not.toBe(afterUnpin);
    expect(afterDuplicate.has(trackUncached.id)).toBe(false);

    serverOnline = true;
    await store.syncEnvironment("env_home");
    expect(store.getSnapshot().unavailableTrackIds.size).toBe(0);
    store.dispose();
  });

  it("routes capability-scoped operations and persists environment management actions", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const hitUrls: Array<string> = [];

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async (url) => {
        hitUrls.push(url);
        if (url === "https://a.example.com/api/capabilities") {
          return makeCapabilitiesResponse("env_a", "Primary");
        }
        if (url === "https://b.example.com/api/capabilities") {
          return makeCapabilitiesResponse("env_b", "Discovery Node", {
            acquisition: true,
            sonicRadio: true,
            scan: false,
          });
        }
        if (url === "https://b.example.com/api/auth/mobile-exchange") {
          return jsonResponse({
            token: "tok_paired_b",
            id: "tok_paired_b",
            label: "Device",
            user: { id: "danie", username: "danie", displayName: "Daniel", role: "member" },
          });
        }
        if (url.includes("/api/sync?")) {
          return makeSyncResponse([sampleTrack]);
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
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
          return makeStatsResponse();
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
});

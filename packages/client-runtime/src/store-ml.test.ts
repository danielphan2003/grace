import type { Track, TrackId } from "@grace/contracts";
import { FEDERATED_MODEL_VERSION } from "@grace/domain";
import { describe, expect, it, vi } from "vite-plus/test";
import { GraceClientStore } from "./store.ts";
import { makeStorage } from "./test-utils.ts";
import {
  jsonResponse,
  makeAudioSnapshot,
  makeStatsResponse,
  makeSyncResponse,
  makeFakeAudio,
  sampleTrack,
} from "./store-test-helpers.ts";

describe("GraceClientStore ML", () => {
  it("trains skip, shuffle, and suggestion models offline and syncs only private DP federated weights", async () => {
    const storage = makeStorage();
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
      audio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 15_000,
          durationMs: trackA.durationMs,
          currentIndex: 0,
          activeTrackId: trackA.id,
        }),
      );
      if (i === 0) store.recordVolumeSample(0.66);
      store.next("notification");

      audio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 195_000,
          durationMs: trackB.durationMs,
          currentIndex: 1,
          activeTrackId: trackB.id,
        }),
      );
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

  it("threads favoriteAddedAtMs into ML suggestions and refreshes cached history priors when silence priors arrive", async () => {
    const dayMs = 86_400_000;
    const nowMs = Date.UTC(2026, 11, 20, 15, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const storage = makeStorage();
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
            return makeSyncResponse([olderTrack, freshTrack]);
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
            return makeStatsResponse({
              trackCount: 2,
              artistCount: 2,
              totalDurationMs: 400_000,
              totalBytes: 20_000_000,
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

  it("revalidates history ML priors with ETag and refits only when the server payload changes", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const requests: Array<Readonly<Record<string, string>>> = [];
    let etag = '"priors-a"';
    let totalPlays = 5;
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async (url, init) => {
        if (url.includes("/api/history/ml-priors")) {
          requests.push({ ...init?.headers });
          if (init?.headers?.["If-None-Match"] === etag) {
            return jsonResponse({}, 304, { ETag: etag });
          }
          return jsonResponse(
            {
              totalPlays,
              earliestPlayAtMs: 100,
              latestPlayAtMs: 200,
              daypartPlays: [1, 0, 0, 0, 0, 0, 0, 0],
              dayOfWeekPlays: [1, 0, 0, 0, 0, 0, 0],
              quarterPlays: [1, 0, 0, 0],
              tracks: [
                {
                  trackId: "trk_etag_ml",
                  plays: totalPlays,
                  firstPlayedAtMs: 100,
                  lastPlayedAtMs: 200,
                  daypartPlays: [1, 0, 0, 0, 0, 0, 0, 0],
                },
              ],
              artists: [{ artist: "Artist", plays: totalPlays, lastPlayedAtMs: 200 }],
            },
            200,
            { ETag: etag },
          );
        }
        return jsonResponse({}, 404);
      },
    });
    store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_etag_ml" });

    vi.useFakeTimers();
    try {
      const baseMs = 1_796_880_000_000;
      vi.setSystemTime(baseMs);
      expect(await store.hydrateMlPriors()).toBe(true);
      expect(requests[0]?.["If-None-Match"]).toBeUndefined();
      expect(requests[0]?.Authorization).toBe("Bearer tok_etag_ml");

      vi.setSystemTime(baseMs + 5 * 60_000);
      expect(await store.hydrateMlPriors()).toBe(false);
      expect(requests[1]?.["If-None-Match"]).toBe('"priors-a"');

      etag = '"priors-b"';
      totalPlays = 9;
      vi.setSystemTime(baseMs + 10 * 60_000);
      expect(await store.hydrateMlPriors()).toBe(true);
      expect(requests[2]?.["If-None-Match"]).toBe('"priors-a"');

      vi.setSystemTime(baseMs + 15 * 60_000);
      expect(await store.hydrateMlPriors()).toBe(false);
      expect(requests[3]?.["If-None-Match"]).toBe('"priors-b"');
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caches shared-store suggestions independently of the active track and promotes the next pick", () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const tracks: Track[] = Array.from({ length: 12 }, (_, index) => ({
      ...sampleTrack,
      id: `trk_suggest_cache_${index}` as TrackId,
      title: `Suggestion ${index}`,
      artist: `Artist ${index % 4}`,
      album: `Album ${index % 3}`,
    }));
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async () => jsonResponse({}, 404),
    });
    store.setLocalTracks(tracks);
    store.setMlSettings({ smartSuggestions: true });
    const telemetry = (
      store as unknown as {
        readonly telemetry: {
          suggestTracks: (...args: Array<unknown>) => unknown;
        };
      }
    ).telemetry;
    const suggestSpy = vi.spyOn(telemetry, "suggestTracks");

    const initial = store.getSuggestions(6);
    expect(initial).toHaveLength(6);
    expect(suggestSpy).toHaveBeenCalledTimes(1);
    const top = initial[0]!.track;
    const promoted = initial[1]!.track;

    store.playQueue([top], 0, "Songs", false);
    expect(store.getSnapshot().currentTrack?.id).toBe(top.id);
    const afterTrackChange = store.getSuggestions(6);
    expect(suggestSpy).toHaveBeenCalledTimes(1);
    expect(afterTrackChange.every((pick) => pick.track.id !== top.id)).toBe(true);
    expect(afterTrackChange[0]?.track.id).toBe(promoted.id);

    expect(store.getSuggestions(5)).toHaveLength(5);
    expect(suggestSpy).toHaveBeenCalledTimes(2);

    store.setMlSettings({ smartSuggestions: true });
    store.getSuggestions(5);
    expect(suggestSpy).toHaveBeenCalledTimes(3);
    store.dispose();
  });
});

import { describe, expect, it, vi } from "vite-plus/test";
import { shuffleTracksWithConfig } from "./prefs.ts";
import { PlaybackTelemetryEngine, STORAGE_PLAYBACK_TELEMETRY } from "./telemetry.ts";
import { loadStoredEvents } from "./telemetryStorage.ts";
import { makeStorage, makeTrack } from "./test-utils.ts";

describe("PlaybackTelemetryEngine persistence", () => {
  it("coalesces event writes and flushes all events on reload", () => {
    vi.useFakeTimers();
    try {
      const storage = makeStorage();
      const engine = new PlaybackTelemetryEngine({
        storage,
        platform: "mobile",
      });
      const track = makeTrack("trk_telemetry_1");
      for (let i = 0; i < 50; i += 1) {
        const base = 1_700_000_000_000 + i * 300_000;
        engine.beginTrack({
          track,
          trigger: "manual_pick",
          queueLength: 1,
          queueIndex: 0,
          nowMs: base,
        });
        engine.finishTrack({
          outcome: "completed",
          endedPositionMs: track.durationMs,
          nowMs: base + track.durationMs,
        });
      }
      expect(engine.getEvents()).toHaveLength(50);
      expect(storage.data.has(STORAGE_PLAYBACK_TELEMETRY)).toBe(false);

      engine.flush();
      const raw = storage.getItem(STORAGE_PLAYBACK_TELEMETRY);
      expect(raw).toBeTruthy();
      expect(JSON.parse(raw ?? "[]")).toHaveLength(50);

      const reloaded = new PlaybackTelemetryEngine({
        storage,
        platform: "mobile",
      });
      expect(reloaded.getEvents()).toHaveLength(50);
      reloaded.resetLocalData();
      expect(storage.getItem(STORAGE_PLAYBACK_TELEMETRY)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a pending idle timer on resetLocalData without resurrecting events", async () => {
    vi.useFakeTimers();
    try {
      const storage = makeStorage();
      const engine = new PlaybackTelemetryEngine({
        storage,
        platform: "mobile",
      });
      const track = makeTrack("trk_telemetry_reset");
      engine.beginTrack({
        track,
        trigger: "manual_pick",
        queueLength: 1,
        queueIndex: 0,
        nowMs: 1_700_000_000_000,
      });
      engine.finishTrack({
        outcome: "completed",
        endedPositionMs: track.durationMs,
        nowMs: 1_700_000_200_000,
      });
      expect(engine.getEvents()).toHaveLength(1);
      expect(storage.getItem(STORAGE_PLAYBACK_TELEMETRY)).toBeNull();
      engine.resetLocalData();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(storage.getItem(STORAGE_PLAYBACK_TELEMETRY)).toBeNull();
      expect(engine.getEvents()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes pending events when the idle timer elapses", async () => {
    vi.useFakeTimers();
    try {
      const storage = makeStorage();
      const engine = new PlaybackTelemetryEngine({
        storage,
        platform: "web",
      });
      const track = makeTrack("trk_telemetry_2");
      engine.beginTrack({
        track,
        trigger: "manual_pick",
        queueLength: 1,
        queueIndex: 0,
        nowMs: 1_700_000_000_000,
      });
      engine.finishTrack({
        outcome: "completed",
        endedPositionMs: track.durationMs,
        nowMs: 1_700_000_200_000,
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(storage.getItem(STORAGE_PLAYBACK_TELEMETRY)).toContain("trk_telemetry_2");
      engine.resetLocalData();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops stored events with an empty trackId while keeping valid and omitted trackId", () => {
    const storage = makeStorage();
    const engine = new PlaybackTelemetryEngine({
      storage,
      platform: "web",
    });
    const track = makeTrack("trk_valid");
    engine.beginTrack({
      track,
      trigger: "manual_pick",
      queueLength: 1,
      queueIndex: 0,
      nowMs: 1_700_000_000_000,
    });
    engine.finishTrack({
      outcome: "completed",
      endedPositionMs: track.durationMs,
      nowMs: 1_700_000_200_000,
    });
    engine.flush();

    const parsed = JSON.parse(storage.getItem(STORAGE_PLAYBACK_TELEMETRY) ?? "[]") as Array<
      Record<string, unknown>
    >;
    const baseEvent = parsed[0]!;
    const { trackId: _omitted, ...omittedBase } = baseEvent;
    const emptyTrackEvent = { ...baseEvent, eventId: "evt_empty", trackId: "" };
    const omittedTrackEvent = { ...omittedBase, eventId: "evt_omitted" };
    const validTrackEvent = { ...baseEvent, eventId: "evt_valid", trackId: "trk_valid" };

    const reloadStorage = makeStorage({
      [STORAGE_PLAYBACK_TELEMETRY]: JSON.stringify([
        validTrackEvent,
        emptyTrackEvent,
        omittedTrackEvent,
      ]),
    });

    const loaded = loadStoredEvents(reloadStorage);
    expect(loaded.map((event) => event.eventId)).toEqual(["evt_valid", "evt_omitted"]);
  });
});

describe("PlaybackTelemetryEngine suggestion cache", () => {
  it("memoizes suggestions and invalidates on inputs, time bucket, and model updates", () => {
    const engine = new PlaybackTelemetryEngine({
      storage: makeStorage(),
      platform: "mobile",
    });
    const tracks = Array.from({ length: 24 }, (_, index) =>
      makeTrack(`trk_suggest_${index}`, {
        title: `Song ${index}`,
        artist: `Artist ${index % 5}`,
        album: `Album ${index % 7}`,
      }),
    );
    const nowMs = 1_796_880_000_000;
    const favoriteIds = new Set([tracks[0]!.id]);
    const favoriteAddedAtMs = new Map([[tracks[0]!.id, nowMs - 1_000]]);
    const baseOptions = { nowMs, limit: 3, favoriteIds, favoriteAddedAtMs };

    const first = engine.suggestTracks(tracks, baseOptions);
    expect(first.length).toBeGreaterThan(0);
    expect(engine.suggestTracks(tracks, { ...baseOptions })).toBe(first);
    expect(engine.suggestTracks(tracks, { ...baseOptions, nowMs: nowMs + 1_000 })).toBe(first);

    const excludeTrackIds = new Set([tracks[1]!.id]);
    const withExcluded = engine.suggestTracks(tracks, { ...baseOptions, excludeTrackIds });
    expect(withExcluded).not.toBe(first);
    expect(
      engine.suggestTracks(tracks, {
        ...baseOptions,
        excludeTrackIds: new Set([tracks[1]!.id]),
      }),
    ).toBe(withExcluded);

    const nextFavoriteIds = new Set(favoriteIds);
    const withNewFavoriteRef = engine.suggestTracks(tracks, {
      ...baseOptions,
      excludeTrackIds,
      favoriteIds: nextFavoriteIds,
    });
    expect(withNewFavoriteRef).not.toBe(withExcluded);

    nextFavoriteIds.add(tracks[2]!.id);
    const withFavoriteSizeChange = engine.suggestTracks(tracks, {
      ...baseOptions,
      excludeTrackIds,
      favoriteIds: nextFavoriteIds,
    });
    expect(withFavoriteSizeChange).not.toBe(withNewFavoriteRef);

    const nextFavoriteAddedAtMs = new Map(favoriteAddedAtMs);
    const withNewFavoriteTimestampRef = engine.suggestTracks(tracks, {
      ...baseOptions,
      excludeTrackIds,
      favoriteIds: nextFavoriteIds,
      favoriteAddedAtMs: nextFavoriteAddedAtMs,
    });
    expect(withNewFavoriteTimestampRef).not.toBe(withFavoriteSizeChange);

    const commonOptions = {
      ...baseOptions,
      excludeTrackIds,
      favoriteIds: nextFavoriteIds,
      favoriteAddedAtMs: nextFavoriteAddedAtMs,
    };
    const laterBucket = engine.suggestTracks(tracks, {
      ...commonOptions,
      nowMs: nowMs + 30_000,
    });
    expect(laterBucket).not.toBe(withNewFavoriteTimestampRef);

    const tracksCopy = [...tracks];
    const withTracksRef = engine.suggestTracks(tracksCopy, {
      ...commonOptions,
      nowMs: nowMs + 30_000,
    });
    expect(withTracksRef).not.toBe(laterBucket);

    const withLimit = engine.suggestTracks(tracksCopy, {
      ...commonOptions,
      nowMs: nowMs + 30_000,
      limit: 4,
    });
    expect(withLimit).not.toBe(withTracksRef);

    engine.beginTrack({
      track: tracks[0]!,
      trigger: "manual_pick",
      queueLength: tracks.length,
      queueIndex: 0,
      nowMs,
    });
    const withActiveTrack = engine.suggestTracks(tracksCopy, {
      ...commonOptions,
      nowMs: nowMs + 30_000,
      limit: 4,
    });
    expect(withActiveTrack).not.toBe(withLimit);

    engine.invalidateSuggestionCache();
    const afterExplicitInvalidation = engine.suggestTracks(tracksCopy, {
      ...commonOptions,
      nowMs: nowMs + 30_000,
      limit: 4,
    });
    expect(afterExplicitInvalidation).not.toBe(withActiveTrack);
    expect(afterExplicitInvalidation).toEqual(withActiveTrack);

    engine.setSettings({ smartShuffle: false });
    const afterSettings = engine.suggestTracks(tracksCopy, {
      ...commonOptions,
      nowMs: nowMs + 30_000,
      limit: 4,
    });
    expect(afterSettings).not.toBe(afterExplicitInvalidation);

    engine.mergeLocalTasteAffinities({ [String(tracks[3]!.id)]: 0.8 });
    const afterAffinity = engine.suggestTracks(tracksCopy, {
      ...commonOptions,
      nowMs: nowMs + 30_000,
      limit: 4,
    });
    expect(afterAffinity).not.toBe(afterSettings);

    engine.resetLocalData();
    const afterReset = engine.suggestTracks(tracksCopy, {
      ...commonOptions,
      nowMs: nowMs + 30_000,
      limit: 4,
    });
    expect(afterReset).not.toBe(afterAffinity);
  });
});

describe("PlaybackTelemetryEngine shuffle score vectors", () => {
  it("returns aligned score vectors matching the map-based shuffle adapter", () => {
    const nowMs = 1_796_880_000_000;
    const engine = new PlaybackTelemetryEngine({
      storage: makeStorage(),
      platform: "mobile",
    });
    const tracks = Array.from({ length: 12 }, (_, i) =>
      makeTrack(`trk_vec_${i}`, {
        artist: `Artist ${i % 4}`,
        album: `Album ${i % 5}`,
        updatedAtMs: nowMs - (i % 7) * 86_400_000,
      }),
    );
    for (let i = 0; i < 16; i += 1) {
      const track = tracks[i % tracks.length]!;
      const startedAtMs = nowMs - (16 - i) * 300_000;
      const completed = i % 3 !== 0;
      engine.beginTrack({
        track,
        trigger: i % 2 === 0 ? "manual_pick" : "auto_shuffle",
        queueLength: tracks.length,
        queueIndex: i % tracks.length,
        nowMs: startedAtMs,
      });
      engine.finishTrack({
        outcome: completed ? "completed" : "skipped",
        skipSource: completed ? "none" : "in_app",
        endedPositionMs: completed ? track.durationMs : 20_000,
        nowMs: startedAtMs + (completed ? track.durationMs : 20_000),
      });
    }
    const favoriteIds = new Set([tracks[0]!.id, tracks[3]!.id]);
    const favoriteAddedAtMs = new Map([
      [tracks[0]!.id, nowMs - 86_400_000],
      [tracks[3]!.id, nowMs - 120 * 86_400_000],
    ]);
    const options = { nowMs: nowMs + 60_000, favoriteIds, favoriteAddedAtMs };
    const maps = engine.scoreTracksForShuffle(tracks, options);
    const vectors = engine.scoreShuffleVectors(tracks, options);
    expect(vectors.skipScores).toHaveLength(tracks.length);
    expect(vectors.shuffleScores).toHaveLength(tracks.length);
    expect(vectors.tasteBoosts).toHaveLength(tracks.length);
    expect(vectors.sourceTracks).toBe(tracks);
    expect(vectors.trackCount).toBe(tracks.length);
    for (let i = 0; i < tracks.length; i += 1) {
      const trackId = tracks[i]!.id;
      expect(vectors.skipScores[i]!).toBeCloseTo(maps.skipScoreByTrackId.get(trackId)!, 12);
      expect(vectors.shuffleScores[i]!).toBeCloseTo(maps.shuffleScoreByTrackId.get(trackId)!, 12);
      expect(vectors.tasteBoosts[i]!).toBeCloseTo(maps.tasteBoostByTrackId.get(trackId)!, 12);
    }

    const empty = new PlaybackTelemetryEngine({
      storage: makeStorage(),
      platform: "mobile",
    });
    expect(empty.scoreShuffleVectors(tracks, { nowMs }).skipScores).toHaveLength(0);
    expect(empty.scoreTracksForShuffle(tracks, { nowMs }).skipScoreByTrackId.size).toBe(0);
  });

  it("produces identical smart shuffle order through vector and map weights across configs", () => {
    const nowMs = 1_796_880_000_000;
    const engine = new PlaybackTelemetryEngine({
      storage: makeStorage(),
      platform: "mobile",
    });
    const tracks = Array.from({ length: 30 }, (_, i) =>
      makeTrack(`trk_order_vec_${i}`, {
        artist: `Artist ${i % 6}`,
        album: `Album ${i % 9}`,
        updatedAtMs: nowMs - (i % 11) * 86_400_000,
      }),
    );
    for (let i = 0; i < 20; i += 1) {
      const track = tracks[i % tracks.length]!;
      const startedAtMs = nowMs - (20 - i) * 300_000;
      const completed = i % 4 !== 0;
      engine.beginTrack({
        track,
        trigger: "auto_shuffle",
        queueLength: tracks.length,
        queueIndex: i % tracks.length,
        nowMs: startedAtMs,
      });
      engine.finishTrack({
        outcome: completed ? "completed" : "skipped",
        skipSource: completed ? "none" : "in_app",
        endedPositionMs: completed ? track.durationMs : 18_000,
        nowMs: startedAtMs + (completed ? track.durationMs : 18_000),
      });
    }
    const favoriteIds = new Set(tracks.filter((_, i) => i % 5 === 0).map((track) => track.id));
    const favoriteAddedAtMs = new Map(
      tracks
        .filter((track) => favoriteIds.has(track.id))
        .map((track) => [track.id, nowMs - 2 * 86_400_000] as const),
    );
    const context = { nowMs: nowMs + 60_000, favoriteIds, favoriteAddedAtMs };
    const maps = engine.scoreTracksForShuffle(tracks, context);
    const vectors = engine.scoreShuffleVectors(tracks, context);
    const configs = [
      {
        mode: "classic" as const,
        tiers: [
          { id: "fav", source: "favorites" as const, order: "random" as const, withinWeeks: null },
        ],
      },
      {
        mode: "tiered" as const,
        tiers: [
          {
            id: "fav_recent",
            source: "favorites" as const,
            order: "recent" as const,
            withinWeeks: 2,
          },
          {
            id: "fav_random",
            source: "favorites" as const,
            order: "random" as const,
            withinWeeks: null,
          },
          {
            id: "lib_all",
            source: "library" as const,
            order: "random" as const,
            withinWeeks: null,
          },
        ],
      },
      {
        mode: "classic" as const,
        tiers: [
          { id: "fav", source: "favorites" as const, order: "random" as const, withinWeeks: null },
        ],
        smartSkipAvoidance: false,
      },
    ];
    for (const config of configs) {
      for (const seed of [1, 7, 42]) {
        const baseOptions = { config, favoriteIds, favoriteAddedAtMs, seed, nowMs: nowMs + 60_000 };
        const mapOrder = shuffleTracksWithConfig(tracks, {
          ...baseOptions,
          skipScoreByTrackId: maps.skipScoreByTrackId,
          shuffleScoreByTrackId: maps.shuffleScoreByTrackId,
          tasteBoostByTrackId: maps.tasteBoostByTrackId,
        });
        const vectorOrder = shuffleTracksWithConfig(tracks, {
          ...baseOptions,
          scoreVectors: vectors,
        });
        expect(vectorOrder.map((track) => track.id)).toEqual(mapOrder.map((track) => track.id));
        expect(vectorOrder.every((track, index) => track === mapOrder[index])).toBe(true);
      }
    }

    const reorderedTracks = [...tracks].reverse();
    const reorderedBase = {
      config: configs[0]!,
      favoriteIds,
      favoriteAddedAtMs,
      seed: 13,
      nowMs: nowMs + 60_000,
    };
    const reorderedMapOrder = shuffleTracksWithConfig(reorderedTracks, {
      ...reorderedBase,
      skipScoreByTrackId: maps.skipScoreByTrackId,
      shuffleScoreByTrackId: maps.shuffleScoreByTrackId,
      tasteBoostByTrackId: maps.tasteBoostByTrackId,
    });
    const reorderedVectorFallback = shuffleTracksWithConfig(reorderedTracks, {
      ...reorderedBase,
      skipScoreByTrackId: maps.skipScoreByTrackId,
      shuffleScoreByTrackId: maps.shuffleScoreByTrackId,
      tasteBoostByTrackId: maps.tasteBoostByTrackId,
      scoreVectors: vectors,
    });
    expect(reorderedVectorFallback.map((track) => track.id)).toEqual(
      reorderedMapOrder.map((track) => track.id),
    );
    expect(
      reorderedVectorFallback.every((track, index) => track === reorderedMapOrder[index]),
    ).toBe(true);
    const reorderedUnweighted = shuffleTracksWithConfig(reorderedTracks, reorderedBase);
    const reorderedUnweightedFallback = shuffleTracksWithConfig(reorderedTracks, {
      ...reorderedBase,
      scoreVectors: vectors,
    });
    expect(reorderedUnweightedFallback.map((track) => track.id)).toEqual(
      reorderedUnweighted.map((track) => track.id),
    );

    const empty = new PlaybackTelemetryEngine({
      storage: makeStorage(),
      platform: "mobile",
    });
    const emptyVectors = empty.scoreShuffleVectors(tracks, { nowMs: nowMs + 60_000 });
    const baseOptions = {
      config: configs[0]!,
      favoriteIds,
      favoriteAddedAtMs,
      seed: 9,
      nowMs: nowMs + 60_000,
    };
    const withEmptyVectors = shuffleTracksWithConfig(tracks, {
      ...baseOptions,
      scoreVectors: emptyVectors,
    });
    const withoutWeights = shuffleTracksWithConfig(tracks, baseOptions);
    expect(withEmptyVectors.map((track) => track.id)).toEqual(
      withoutWeights.map((track) => track.id),
    );
  });
});

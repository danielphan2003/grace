import { describe, expect, it } from "vite-plus/test";
import { PlaybackTelemetryEngine } from "./telemetry.ts";
import { makeStorage, makeTrack } from "./test-utils.ts";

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

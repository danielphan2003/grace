import { describe, expect, it, vi } from "vite-plus/test";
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

import type { LyricsDocument, PlaybackTelemetryEvent, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  aggregateFederatedUpdate,
  applyFederatedGlobalModel,
  buildSkipFrequencyReport,
  classifyDaypart,
  classifySkipIntent,
  classifySongZone,
  computeFavoriteComfortSignal,
  computePreSilenceProximity,
  createDefaultFederatedWeights,
  createFederatedModelUpdate,
  createPlaybackMlSuite,
  decomposeLocalTime,
  DEFAULT_PLAYBACK_ML_SETTINGS,
  evaluateAutoSkip,
  FEDERATED_MODEL_VERSION,
  fitPlaybackMlSuite,
  inferAudioFlow,
  observePlaybackTelemetry,
  predictTrackSkip,
  rerankRadioCandidates,
  scoreTracksForShuffleVectors,
  scoreTracksForSmartShuffle,
  suggestTracksForContext,
  summarizeVolumeTrace,
} from "./playbackMl.ts";
import { applyTieredShuffle, DEFAULT_SHUFFLE_CONFIG } from "./shuffle.ts";
import { referenceScoreTracksForSmartShuffle } from "./playbackMlReference.testkit.ts";

let nextTestEventSeq = 1;

function makeEvent(overrides: Partial<PlaybackTelemetryEvent> = {}): PlaybackTelemetryEvent {
  const durationMs = overrides.durationMs ?? 200_000;
  const endedPositionMs = overrides.endedPositionMs ?? 190_000;
  return {
    eventId: overrides.eventId ?? `ev_${nextTestEventSeq++}`,
    trackId: overrides.trackId ?? ("trk_1" as TrackId),
    title: overrides.title ?? "Song One",
    artist: overrides.artist ?? "Artist A",
    album: overrides.album ?? "Album A",
    durationMs,
    startedAtMs: overrides.startedAtMs ?? 1_780_000_000_000,
    endedAtMs: overrides.endedAtMs ?? 1_780_000_190_000,
    tzOffsetMin: overrides.tzOffsetMin ?? 420,
    playedMs: overrides.playedMs ?? endedPositionMs,
    endedPositionMs,
    completionRatio: overrides.completionRatio ?? endedPositionMs / durationMs,
    songZone: overrides.songZone ?? classifySongZone(endedPositionMs, durationMs),
    audioFlow: overrides.audioFlow ?? "verse",
    outcome: overrides.outcome ?? "completed",
    skipSource: overrides.skipSource ?? "none",
    playTrigger: overrides.playTrigger ?? "auto_shuffle",
    platform: overrides.platform ?? "mobile",
    queueLength: overrides.queueLength ?? 30,
    queueIndex: overrides.queueIndex ?? 2,
    sessionSkipStreak: overrides.sessionSkipStreak ?? 0,
    sessionTrackIndex: overrides.sessionTrackIndex ?? 2,
    inactivityGapMs: overrides.inactivityGapMs ?? 0,
    volumeArtifactCount: overrides.volumeArtifactCount ?? 0,
    ...(overrides.volumeStart !== undefined ? { volumeStart: overrides.volumeStart } : {}),
    ...(overrides.volumeEnd !== undefined ? { volumeEnd: overrides.volumeEnd } : {}),
    ...(overrides.volumeDelta !== undefined ? { volumeDelta: overrides.volumeDelta } : {}),
    ...(overrides.volumeFluctuation !== undefined
      ? { volumeFluctuation: overrides.volumeFluctuation }
      : {}),
    ...(overrides.volumeDeltaOpening !== undefined
      ? { volumeDeltaOpening: overrides.volumeDeltaOpening }
      : {}),
    ...(overrides.volumeDeltaClimax !== undefined
      ? { volumeDeltaClimax: overrides.volumeDeltaClimax }
      : {}),
    ...(overrides.audioMuseAffinity !== undefined
      ? { audioMuseAffinity: overrides.audioMuseAffinity }
      : {}),
  };
}

describe("Playback ML Suite (Skip, Shuffle, Suggest) and Federated Learning", () => {
  it("decomposes UTC + timezone offset into dayparts, weekdays, quarters, and annual progress", () => {
    // 2026-07-15T12:00:00Z + 7h = 19:00 local (Wednesday, Q3, H2, evening)
    const ts = Date.UTC(2026, 6, 15, 12, 0, 0);
    const local = decomposeLocalTime(ts, 420);
    expect(local.year).toBe(2026);
    expect(local.month).toBe(7);
    expect(local.dayOfMonth).toBe(15);
    expect(local.hour).toBe(19);
    expect(local.daypart).toBe("evening");
    expect(local.quarter).toBe(3);
    expect(local.halfYear).toBe(2);
    expect(local.isWeekend).toBe(false);
    expect(classifyDaypart(2)).toBe("late_night");
    expect(classifyDaypart(8)).toBe("morning");
    expect(classifyDaypart(13)).toBe("lunch");
  });

  it("filters Keysh / volume-button-hold skip artifacts while keeping genuine volume boosts", () => {
    const endAt = 1_780_000_030_000;
    const keyshSkip = summarizeVolumeTrace(
      [
        { atMs: endAt - 20_000, positionMs: 5_000, volume: 0.5 },
        { atMs: endAt - 400, positionMs: 24_600, volume: 0.57 },
      ],
      {
        trackEndedAtMs: endAt,
        durationMs: 200_000,
        outcome: "skipped",
        skipSource: "notification",
      },
    );
    expect(keyshSkip.volumeArtifactCount).toBe(1);
    expect(keyshSkip.suspectedVolumeKeySkip).toBe(true);
    expect(keyshSkip.volumeDelta).toBe(0);

    const genuineBoost = summarizeVolumeTrace(
      [
        { atMs: endAt - 120_000, positionMs: 5_000, volume: 0.45 },
        { atMs: endAt - 60_000, positionMs: 115_000, volume: 0.72 },
      ],
      {
        trackEndedAtMs: endAt,
        durationMs: 200_000,
        outcome: "completed",
      },
    );
    expect(genuineBoost.volumeArtifactCount).toBe(0);
    expect(genuineBoost.volumeDelta).toBeCloseTo(0.27, 2);
    expect(genuineBoost.volumeDeltaClimax).toBeCloseTo(0.27, 2);
  });

  it("infers audio flow from synced lyrics and energy ratio", () => {
    const lyrics: LyricsDocument = {
      trackId: "trk_lyrics" as TrackId,
      format: "lrc",
      lines: [
        {
          startMs: 10_000,
          endMs: 18_000,
          text: "Opening verse line one",
          voice: "lead",
          words: [],
        },
        {
          startMs: 25_000,
          endMs: 35_000,
          text: "Hook chorus line repeated",
          voice: "lead",
          words: [],
        },
        { startMs: 60_000, endMs: 70_000, text: "Verse two quiet", voice: "lead", words: [] },
        {
          startMs: 110_000,
          endMs: 120_000,
          text: "Hook chorus line repeated",
          voice: "lead",
          words: [],
        },
        {
          startMs: 150_000,
          endMs: 160_000,
          text: "Hook chorus line repeated",
          voice: "lead",
          words: [],
        },
      ],
    };
    expect(inferAudioFlow({ positionMs: 500, durationMs: 190_000, lyrics })).toBe("silent");
    expect(inferAudioFlow({ positionMs: 5_000, durationMs: 190_000, lyrics })).toBe("intro");
    expect(inferAudioFlow({ positionMs: 27_000, durationMs: 190_000, lyrics })).toBe("chorus");
    expect(inferAudioFlow({ positionMs: 152_000, durationMs: 190_000, lyrics })).toBe("climax");
    expect(inferAudioFlow({ positionMs: 170_000, durationMs: 190_000, lyrics })).toBe("outro");
  });

  it("trains all 3 on-device models (skip, shuffle, suggest) and ranks suggestions + radio offline", () => {
    const eveningTs = Date.UTC(2026, 6, 15, 13, 0, 0); // 20:00 local (+7)
    const events: Array<PlaybackTelemetryEvent> = [];
    for (let i = 0; i < 8; i += 1) {
      events.push(
        makeEvent({
          eventId: `skip_${i}`,
          trackId: "trk_skip" as TrackId,
          title: "Always Skipped",
          artist: "Skip Artist",
          album: "Skip Album",
          endedAtMs: eveningTs + i * 60_000,
          endedPositionMs: 18_000,
          completionRatio: 0.09,
          songZone: "opening",
          audioFlow: "intro",
          outcome: "skipped",
          skipSource: "in_app",
          playTrigger: "auto_shuffle",
          platform: "mobile",
        }),
      );
      events.push(
        makeEvent({
          eventId: `love_${i}`,
          trackId: "trk_love" as TrackId,
          title: "Evening Favorite",
          artist: "Loved Artist",
          album: "Loved Album",
          endedAtMs: eveningTs + i * 60_000 + 30_000,
          endedPositionMs: 196_000,
          completionRatio: 0.98,
          songZone: "ending",
          audioFlow: "outro",
          outcome: "completed",
          skipSource: "none",
          playTrigger: "manual_pick",
          platform: "mobile",
          volumeDelta: 0.14,
          volumeDeltaClimax: 0.1,
        }),
      );
    }

    const suite = fitPlaybackMlSuite(events);
    const context = { nowMs: eveningTs + 900_000, tzOffsetMin: 420, platform: "mobile" as const };
    const trackSkip = {
      id: "trk_skip" as TrackId,
      title: "Always Skipped",
      artist: "Skip Artist",
      album: "Skip Album",
      durationMs: 200_000,
    };
    const trackLove = {
      id: "trk_love" as TrackId,
      title: "Evening Favorite",
      artist: "Loved Artist",
      album: "Loved Album",
      durationMs: 200_000,
    };
    const trackFresh = {
      id: "trk_fresh" as TrackId,
      title: "Unplayed Gem",
      artist: "Fresh Artist",
      album: "Fresh Album",
      durationMs: 200_000,
    };

    const predSkip = predictTrackSkip(suite, trackSkip, context);
    const predLove = predictTrackSkip(suite, trackLove, context);
    expect(predSkip.skipProbability).toBeGreaterThan(predLove.skipProbability + 0.35);
    expect(predSkip.expectedSkipZone).toBe("opening");

    const shuffleScores = scoreTracksForSmartShuffle(
      suite,
      [trackSkip, trackLove, trackFresh],
      context,
    );
    expect(shuffleScores.shuffleScoreByTrackId.get(trackLove.id)!).toBeGreaterThan(
      shuffleScores.shuffleScoreByTrackId.get(trackSkip.id)!,
    );

    const suggestions = suggestTracksForContext(
      suite,
      [trackSkip, trackLove, trackFresh],
      context,
      { limit: 3 },
    );
    expect(suggestions[0]?.track.id).toBe(trackLove.id);
    expect(suggestions[suggestions.length - 1]?.track.id).toBe(trackSkip.id);

    const reranked = rerankRadioCandidates(suite, trackFresh, [trackSkip, trackLove], context);
    expect(reranked[0]?.id).toBe(trackLove.id);

    const report = buildSkipFrequencyReport(suite, context);
    expect(report.totalEvents).toBe(16);
    expect(report.overallSkipRate).toBeCloseTo(0.5, 2);
    expect(report.modelAccuracy).not.toBeNull();
    expect(report.shuffleModelMae).not.toBeNull();
    expect(report.suggestionModelAccuracy).not.toBeNull();
  });

  it("enforces auto-skip guardrails (off by default, never manual picks, capped consecutive skips)", () => {
    const suite = createPlaybackMlSuite();
    const ts = Date.UTC(2026, 6, 15, 13, 0, 0);
    for (let i = 0; i < 12; i += 1) {
      observePlaybackTelemetry(
        suite,
        makeEvent({
          eventId: `as_${i}`,
          trackId: "trk_bad" as TrackId,
          endedAtMs: ts + i * 30_000,
          endedPositionMs: 8_000,
          completionRatio: 0.04,
          outcome: "skipped",
          skipSource: "in_app",
          playTrigger: "auto_shuffle",
        }),
      );
    }
    const track = {
      id: "trk_bad" as TrackId,
      title: "Bad",
      artist: "Artist A",
      album: "Album A",
      durationMs: 200_000,
    };
    const context = { nowMs: ts + 600_000, tzOffsetMin: 420, platform: "mobile" as const };

    // Disabled by default.
    expect(
      evaluateAutoSkip({
        model: suite,
        track,
        context,
        trigger: "auto_shuffle",
        settings: DEFAULT_PLAYBACK_ML_SETTINGS,
        consecutiveAutoSkips: 0,
      }).shouldAutoSkip,
    ).toBe(false);

    const enabled = {
      ...DEFAULT_PLAYBACK_ML_SETTINGS,
      autoSkipHighRisk: true,
      autoSkipThreshold: 0.7,
    };
    // Never triggers on manual picks.
    expect(
      evaluateAutoSkip({
        model: suite,
        track,
        context,
        trigger: "manual_pick",
        settings: enabled,
        consecutiveAutoSkips: 0,
      }).shouldAutoSkip,
    ).toBe(false);

    // Triggers on high-confidence auto-queued track.
    expect(
      evaluateAutoSkip({
        model: suite,
        track,
        context,
        trigger: "auto_shuffle",
        settings: enabled,
        consecutiveAutoSkips: 0,
      }).shouldAutoSkip,
    ).toBe(true);

    // Hard cap stops consecutive auto-skipping at 2.
    expect(
      evaluateAutoSkip({
        model: suite,
        track,
        context,
        trigger: "auto_shuffle",
        settings: enabled,
        consecutiveAutoSkips: 2,
      }).shouldAutoSkip,
    ).toBe(false);

    // Never auto-skips a currently favorited track.
    expect(
      evaluateAutoSkip({
        model: suite,
        track: { ...track, isFavorite: true },
        context,
        trigger: "auto_shuffle",
        settings: enabled,
        consecutiveAutoSkips: 0,
      }).shouldAutoSkip,
    ).toBe(false);

    // Two skips alone are not enough evidence to auto-skip.
    const lightSuite = createPlaybackMlSuite();
    for (let i = 0; i < 2; i += 1) {
      observePlaybackTelemetry(
        lightSuite,
        makeEvent({
          eventId: `light_skip_${i}`,
          trackId: "trk_light" as TrackId,
          endedAtMs: ts + i * 30_000,
          endedPositionMs: 8_000,
          completionRatio: 0.04,
          outcome: "skipped",
          skipSource: "in_app",
          playTrigger: "auto_shuffle",
        }),
      );
    }
    expect(
      evaluateAutoSkip({
        model: lightSuite,
        track: { ...track, id: "trk_light" as TrackId },
        context,
        trigger: "auto_shuffle",
        settings: enabled,
        consecutiveAutoSkips: 0,
      }).shouldAutoSkip,
    ).toBe(false);
  });

  it("supports privacy-preserving Federated Learning (local_only blocks upload, DP delta has zero raw logs, FedAvg transfers learning)", () => {
    const deviceA = createPlaybackMlSuite();
    const ts = Date.UTC(2026, 6, 15, 13, 0, 0);
    for (let i = 0; i < 8; i += 1) {
      observePlaybackTelemetry(
        deviceA,
        makeEvent({
          eventId: `secret_evt_${i}`,
          trackId: "trk_secret_song_xyz" as TrackId,
          title: "Super Secret Song Title",
          artist: "Private Artist Name",
          endedAtMs: ts + i * 25_000,
          endedPositionMs: 12_000,
          completionRatio: 0.06,
          songZone: "opening",
          outcome: "skipped",
          skipSource: "in_app",
        }),
      );
    }

    // local_only never emits a federated update.
    expect(
      createFederatedModelUpdate(deviceA, {
        privacyMode: "local_only",
        updateId: "upd_local",
      }),
    ).toBeNull();

    // DP update emits strictly numeric behavioral deltas with zero identifying strings.
    let seed = 42;
    const detRng = () => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return (seed + 0.5) / 4_294_967_296;
    };
    const update = createFederatedModelUpdate(deviceA, {
      privacyMode: "dp_balanced",
      updateId: "upd_dp_1",
      rng: detRng,
    });
    expect(update).not.toBeNull();
    const serialized = JSON.stringify(update);
    expect(serialized).not.toContain("trk_secret_song_xyz");
    expect(serialized).not.toContain("Super Secret Song Title");
    expect(serialized).not.toContain("Private Artist Name");
    expect(serialized).not.toContain("secret_evt_");

    // Server FedAvg aggregates update into global round 1.
    const initialGlobal = {
      modelVersion: FEDERATED_MODEL_VERSION,
      round: 0,
      totalSamples: 0,
      contributorUpdates: 0,
      updatedAtMs: ts,
      weights: createDefaultFederatedWeights(),
    };
    const round1 = aggregateFederatedUpdate(initialGlobal, update!, ts + 500_000);
    expect(round1.round).toBe(1);
    expect(round1.contributorUpdates).toBe(1);
    expect(round1.totalSamples).toBe(8);
    expect(round1.weights.skipBias).toBeGreaterThan(initialGlobal.weights.skipBias);

    // Cold-start device B pulls round 1 and inherits behavioral shift without seeing any raw events.
    const deviceB = createPlaybackMlSuite();
    const applied = applyFederatedGlobalModel(deviceB, round1);
    expect(applied).toBe(true);
    expect(deviceB.federatedRound).toBe(1);
    expect(deviceB.totalEvents).toBe(0);
    expect(deviceB.trackStats.size).toBe(0);
    expect(deviceB.skipBias).toBeGreaterThan(initialGlobal.weights.skipBias);
  });

  it("hydrates cold-start statistical priors from server play history without fabricating skips or federated deltas", () => {
    const now = Date.UTC(2026, 11, 24, 14, 0, 0);
    const priors = {
      totalPlays: 120,
      earliestPlayAtMs: now - 300 * 86_400_000,
      latestPlayAtMs: now - 2 * 86_400_000,
      daypartPlays: [10, 0, 20, 15, 10, 25, 30, 10],
      dayOfWeekPlays: [15, 20, 20, 15, 20, 15, 15],
      quarterPlays: [30, 30, 30, 30],
      tracks: [
        {
          trackId: "trk_dormant" as TrackId,
          plays: 42,
          firstPlayedAtMs: now - 300 * 86_400_000,
          lastPlayedAtMs: now - 45 * 86_400_000,
          daypartPlays: [0, 0, 0, 0, 0, 22, 20, 0],
        },
      ],
      artists: [{ artist: "Luna", plays: 60, lastPlayedAtMs: now - 2 * 86_400_000 }],
    };

    const suite = fitPlaybackMlSuite([], { historyPriors: priors });
    expect(suite.pendingFederatedSamples).toBe(0);
    expect(suite.totalSkips).toBe(0);
    expect(suite.evalCount).toBe(0);
    expect(suite.daypartStats.evening.plays).toBe(30);
    expect(suite.trackStats.get("trk_dormant")?.plays).toBe(42);
    expect(suite.trackStats.get("trk_dormant")?.skips).toBe(0);
    expect(suite.trackStats.get("trk_dormant")?.lastPlayedAtMs).toBe(now - 45 * 86_400_000);
    expect(suite.artistStats.get("luna")?.plays).toBe(60);

    // Live local events layer cleanly on top of hydrated priors.
    const withLive = fitPlaybackMlSuite(
      [
        makeEvent({
          eventId: "live_1",
          trackId: "trk_dormant" as TrackId,
          artist: "Luna",
          endedAtMs: now - 10_000,
          outcome: "completed",
        }),
      ],
      { historyPriors: priors },
    );
    expect(withLive.trackStats.get("trk_dormant")?.plays).toBe(43);
    expect(withLive.trackStats.get("trk_dormant")?.lastPlayedAtMs).toBe(now - 10_000);
    expect(withLive.pendingFederatedSamples).toBe(1);
  });

  it("batch-scores suggestions and smart shuffle identically to predictTrackSkip while enforcing maxPerArtist", () => {
    const eveningTs = Date.UTC(2026, 6, 15, 13, 0, 0);
    const events: Array<PlaybackTelemetryEvent> = [];
    for (let i = 0; i < 6; i += 1) {
      events.push(
        makeEvent({
          eventId: `batch_same_${i}`,
          trackId: `trk_same_${i % 3}` as TrackId,
          title: `Top Artist Track ${i % 3}`,
          artist: "Dominant Artist",
          endedAtMs: eveningTs + i * 60_000,
          outcome: "completed",
          playTrigger: "manual_pick",
        }),
      );
    }
    const suite = fitPlaybackMlSuite(events);
    const context = {
      nowMs: eveningTs + 900_000,
      tzOffsetMin: 420,
      platform: "mobile" as const,
      queueLength: 5,
    };
    const candidates = [
      {
        id: "trk_same_0" as TrackId,
        title: "A0",
        artist: "Dominant Artist",
        album: "Album A",
        durationMs: 200_000,
      },
      {
        id: "trk_same_1" as TrackId,
        title: "A1",
        artist: "Dominant Artist",
        album: "Album A",
        durationMs: 200_000,
      },
      {
        id: "trk_same_2" as TrackId,
        title: "A2",
        artist: "Dominant Artist",
        album: "Album A",
        durationMs: 200_000,
      },
      {
        id: "trk_other_0" as TrackId,
        title: "B0",
        artist: "Second Artist",
        album: "Album B",
        durationMs: 200_000,
      },
      {
        id: "trk_other_1" as TrackId,
        title: "C0",
        artist: "Third Artist",
        album: "Album C",
        durationMs: 200_000,
      },
    ];

    const shuffle = scoreTracksForSmartShuffle(suite, candidates, context);
    for (const track of candidates) {
      const single = predictTrackSkip(suite, track, context);
      expect(shuffle.skipScoreByTrackId.get(track.id)).toBeCloseTo(single.skipProbability, 12);
    }

    const suggestions = suggestTracksForContext(suite, candidates, context, {
      limit: 3,
      maxPerArtist: 1,
    });
    expect(suggestions).toHaveLength(3);
    expect(new Set(suggestions.map((item) => item.track.artist)).size).toBe(3);
    for (const item of suggestions) {
      const single = predictTrackSkip(suite, item.track, context);
      expect(item.skipProbability).toBeCloseTo(single.skipProbability, 12);
    }
  });

  it("separates temporary fatigue skips from dislike skips and escalates on 3 consecutive skips", () => {
    const dayMs = 86_400_000;
    const hourMs = 3_600_000;
    const baseMs = Date.UTC(2026, 10, 1, 12, 0, 0);
    const favId = "trk_beloved" as TrackId;
    const favSet = new Set<TrackId>([favId]);
    const favAdded = new Map<TrackId, number>([[favId, baseMs - 60 * dayMs]]);
    const belovedTrack = {
      id: favId,
      title: "Beloved Comfort Song",
      artist: "Comfort Artist",
      album: "Comfort Album",
      durationMs: 210_000,
    };

    const suite = createPlaybackMlSuite();
    // Build clear positive affinity across 5 completions.
    for (let i = 0; i < 5; i += 1) {
      observePlaybackTelemetry(
        suite,
        makeEvent({
          eventId: `beloved_done_${i}`,
          trackId: favId,
          title: belovedTrack.title,
          artist: belovedTrack.artist,
          album: belovedTrack.album,
          startedAtMs: baseMs + i * dayMs,
          endedAtMs: baseMs + i * dayMs + 205_000,
          endedPositionMs: 205_000,
          completionRatio: 0.98,
          outcome: "completed",
          playTrigger: "manual_pick",
        }),
        { isFavorite: true, favoriteAddedAtMs: favAdded.get(favId) },
      );
    }

    const beforeSkipMs = baseMs + 5 * dayMs + 4 * hourMs;
    const predBefore = predictTrackSkip(suite, belovedTrack, {
      nowMs: beforeSkipMs,
      tzOffsetMin: 0,
      platform: "mobile",
      favoriteIds: favSet,
      favoriteAddedAtMs: favAdded,
    });

    // Skip once 4h after last completion: automatically classified as a fatigue skip.
    observePlaybackTelemetry(
      suite,
      makeEvent({
        eventId: "beloved_fatigue_1",
        trackId: favId,
        title: belovedTrack.title,
        artist: belovedTrack.artist,
        album: belovedTrack.album,
        startedAtMs: beforeSkipMs,
        endedAtMs: beforeSkipMs + 15_000,
        endedPositionMs: 15_000,
        completionRatio: 0.07,
        outcome: "skipped",
        skipSource: "in_app",
        playTrigger: "auto_shuffle",
      }),
      { isFavorite: true, favoriteAddedAtMs: favAdded.get(favId) },
    );

    const tsAfterOne = suite.trackStats.get(String(favId))!;
    expect(tsAfterOne.fatigueSkips).toBe(1);
    expect(tsAfterOne.dislikeSkips).toBe(0);

    // 2h later: active fatigue cooldown elevates skipProbability and explains cooldown.
    const predCooling = predictTrackSkip(suite, belovedTrack, {
      nowMs: beforeSkipMs + 2 * hourMs,
      tzOffsetMin: 0,
      platform: "mobile",
      favoriteIds: favSet,
      favoriteAddedAtMs: favAdded,
    });
    expect(predCooling.skipProbability).toBeGreaterThan(predBefore.skipProbability + 0.35);
    expect(predCooling.reasons).toContain("Cooling down after a recent skip");

    // 7 days later: cooldown expired without poisoning long-term affinity.
    const predRebound = predictTrackSkip(suite, belovedTrack, {
      nowMs: beforeSkipMs + 7 * dayMs,
      tzOffsetMin: 0,
      platform: "mobile",
      favoriteIds: favSet,
      favoriteAddedAtMs: favAdded,
    });
    expect(predRebound.skipProbability).toBeLessThan(predBefore.skipProbability + 0.08);
    expect(predRebound.reasons).not.toContain("Cooling down after a recent skip");

    // 2nd consecutive skip extends cooldown; 3rd consecutive skip escalates to a dislike skip.
    observePlaybackTelemetry(
      suite,
      makeEvent({
        eventId: "beloved_fatigue_2",
        trackId: favId,
        title: belovedTrack.title,
        artist: belovedTrack.artist,
        album: belovedTrack.album,
        startedAtMs: beforeSkipMs + 8 * dayMs,
        endedAtMs: beforeSkipMs + 8 * dayMs + 12_000,
        endedPositionMs: 12_000,
        completionRatio: 0.06,
        outcome: "skipped",
        skipSource: "in_app",
        playTrigger: "auto_shuffle",
      }),
      { isFavorite: true, favoriteAddedAtMs: favAdded.get(favId) },
    );
    expect(suite.trackStats.get(String(favId))!.fatigueSkips).toBe(2);
    expect(suite.trackStats.get(String(favId))!.dislikeSkips).toBe(0);

    observePlaybackTelemetry(
      suite,
      makeEvent({
        eventId: "beloved_dislike_3",
        trackId: favId,
        title: belovedTrack.title,
        artist: belovedTrack.artist,
        album: belovedTrack.album,
        startedAtMs: beforeSkipMs + 15 * dayMs,
        endedAtMs: beforeSkipMs + 15 * dayMs + 10_000,
        endedPositionMs: 10_000,
        completionRatio: 0.05,
        outcome: "skipped",
        skipSource: "in_app",
        playTrigger: "auto_shuffle",
      }),
      { isFavorite: true, favoriteAddedAtMs: favAdded.get(favId) },
    );
    expect(suite.trackStats.get(String(favId))!.dislikeSkips).toBe(3);
    const predEscalated = predictTrackSkip(suite, belovedTrack, {
      nowMs: beforeSkipMs + 25 * dayMs,
      tzOffsetMin: 0,
      platform: "mobile",
      favoriteIds: favSet,
      favoriteAddedAtMs: favAdded,
    });
    expect(predEscalated.skipProbability).toBeGreaterThan(predRebound.skipProbability + 0.05);

    // Completing the track clears consecutiveSkips and any active fatigue cooldown.
    expect(
      classifySkipIntent({
        completed: 5,
        plays: 7,
        dislikeSkips: 1,
        consecutiveSkips: 2,
        isFavorite: true,
        completionRatio: 0.1,
        hoursSinceLastCompleted: 2,
        recentExposure: 2,
      }),
    ).toBe("dislike");
    observePlaybackTelemetry(
      suite,
      makeEvent({
        eventId: "beloved_reset",
        trackId: favId,
        title: belovedTrack.title,
        artist: belovedTrack.artist,
        album: belovedTrack.album,
        startedAtMs: beforeSkipMs + 26 * dayMs,
        endedAtMs: beforeSkipMs + 26 * dayMs + 205_000,
        endedPositionMs: 205_000,
        completionRatio: 0.98,
        outcome: "completed",
        playTrigger: "manual_pick",
      }),
      { isFavorite: true, favoriteAddedAtMs: favAdded.get(favId) },
    );
    expect(suite.trackStats.get(String(favId))!.consecutiveSkips).toBe(0);
    expect(suite.trackStats.get(String(favId))!.fatigueCooldownUntilMs).toBe(0);
  });

  it("applies time-decayed Heart comfort floor and passive interaction budget without saturation leaks", () => {
    const dayMs = 86_400_000;
    const nowMs = Date.UTC(2026, 11, 20, 15, 0, 0);

    // Time-decayed Heart signal: honeymoon (1.0) -> 7d -> 21d -> enduring 0.42 comfort floor.
    expect(computeFavoriteComfortSignal(false, nowMs, nowMs)).toBe(0);
    const day0 = computeFavoriteComfortSignal(true, nowMs, nowMs);
    const day7 = computeFavoriteComfortSignal(true, nowMs - 7 * dayMs, nowMs);
    const day21 = computeFavoriteComfortSignal(true, nowMs - 21 * dayMs, nowMs);
    const day365 = computeFavoriteComfortSignal(true, nowMs - 365 * dayMs, nowMs);
    expect(day0).toBeCloseTo(1.0, 4);
    expect(day7).toBeGreaterThan(day21);
    expect(day21).toBeGreaterThan(day365);
    expect(day365).toBeGreaterThanOrEqual(0.42);
    expect(day365).toBeLessThan(0.43);

    const freshFav = {
      id: "trk_fresh_fav" as TrackId,
      title: "Fresh Favorite",
      artist: "Artist Fresh",
      album: "Album Fresh",
      durationMs: 200_000,
    };
    const oldFav = {
      id: "trk_old_fav" as TrackId,
      title: "Old Favorite",
      artist: "Artist Old",
      album: "Album Old",
      durationMs: 200_000,
    };
    const nonFav = {
      id: "trk_non_fav" as TrackId,
      title: "Non Favorite",
      artist: "Artist Plain",
      album: "Album Plain",
      durationMs: 200_000,
    };
    const justPlayed = {
      id: "trk_just_played" as TrackId,
      title: "Just Played",
      artist: "Artist Recent",
      album: "Album Recent",
      durationMs: 200_000,
    };
    const sweetSpot = {
      id: "trk_sweet_spot" as TrackId,
      title: "Return Sweet Spot",
      artist: "Artist Return",
      album: "Album Return",
      durationMs: 200_000,
    };

    const suite = fitPlaybackMlSuite([], {
      historyPriors: {
        totalPlays: 50,
        earliestPlayAtMs: nowMs - 100 * dayMs,
        latestPlayAtMs: nowMs - 10 * 60_000,
        daypartPlays: [0, 0, 10, 10, 10, 20, 0, 0],
        dayOfWeekPlays: [7, 7, 7, 7, 7, 7, 8],
        quarterPlays: [12, 12, 13, 13],
        tracks: [
          {
            trackId: freshFav.id,
            plays: 5,
            firstPlayedAtMs: nowMs - 10 * dayMs,
            lastPlayedAtMs: nowMs - 4 * dayMs,
            daypartPlays: [0, 0, 0, 0, 0, 5, 0, 0],
            recentExposure: 0.2,
            recentMomentum: 3.0,
          },
          {
            trackId: oldFav.id,
            plays: 5,
            firstPlayedAtMs: nowMs - 400 * dayMs,
            lastPlayedAtMs: nowMs - 4 * dayMs,
            daypartPlays: [0, 0, 0, 0, 0, 5, 0, 0],
            recentExposure: 0.2,
            recentMomentum: 3.0,
          },
          {
            trackId: nonFav.id,
            plays: 5,
            firstPlayedAtMs: nowMs - 400 * dayMs,
            lastPlayedAtMs: nowMs - 4 * dayMs,
            daypartPlays: [0, 0, 0, 0, 0, 5, 0, 0],
            recentExposure: 0.2,
            recentMomentum: 3.0,
          },
          {
            trackId: justPlayed.id,
            plays: 8,
            firstPlayedAtMs: nowMs - 60 * dayMs,
            lastPlayedAtMs: nowMs - 15 * 60_000,
            daypartPlays: [0, 0, 0, 0, 0, 8, 0, 0],
            recentExposure: 4.5,
            recentMomentum: 3.0,
          },
          {
            trackId: sweetSpot.id,
            plays: 8,
            firstPlayedAtMs: nowMs - 60 * dayMs,
            lastPlayedAtMs: nowMs - 4 * dayMs,
            daypartPlays: [0, 0, 0, 0, 0, 8, 0, 0],
            recentExposure: 0.05,
            recentMomentum: 3.0,
          },
        ],
        artists: [],
      },
    });

    const favoriteIds = new Set<TrackId>([freshFav.id, oldFav.id, justPlayed.id, sweetSpot.id]);
    const favoriteAddedAtMs = new Map<TrackId, number>([
      [freshFav.id, nowMs - 1 * dayMs],
      [oldFav.id, nowMs - 365 * dayMs],
      [justPlayed.id, nowMs - 90 * dayMs],
      [sweetSpot.id, nowMs - 90 * dayMs],
    ]);

    const context = {
      nowMs,
      tzOffsetMin: 0,
      platform: "mobile" as const,
      favoriteIds,
      favoriteAddedAtMs,
    };

    // Cold-start Smart Shuffle works from hydrated historyPriors with zero local events.
    const shuffle = scoreTracksForSmartShuffle(
      suite,
      [freshFav, oldFav, nonFav, justPlayed, sweetSpot],
      context,
    );
    expect(shuffle.shuffleScoreByTrackId.size).toBe(5);
    expect(shuffle.shuffleScoreByTrackId.get(sweetSpot.id)!).toBeGreaterThan(
      shuffle.shuffleScoreByTrackId.get(justPlayed.id)!,
    );

    const suggestions = suggestTracksForContext(
      suite,
      [freshFav, oldFav, nonFav, justPlayed, sweetSpot],
      context,
      { limit: 5 },
    );
    const byId = new Map(suggestions.map((s) => [s.track.id, s]));
    expect(byId.get(freshFav.id)!.score).toBeGreaterThan(byId.get(oldFav.id)!.score);
    expect(byId.get(oldFav.id)!.score).toBeGreaterThan(byId.get(nonFav.id)!.score);
    expect(byId.get(sweetSpot.id)!.score).toBeGreaterThan(byId.get(justPlayed.id)!.score + 0.15);
    expect(byId.get(freshFav.id)!.tag).toBe("Fresh favorite");

    // Suppressing a track played <4h ago holds in a direct head-to-head.
    const recencyPair = suggestTracksForContext(suite, [justPlayed, sweetSpot], context, {
      limit: 2,
    });
    expect(recencyPair[0]?.track.id).toBe(sweetSpot.id);
  });

  it("learns personal pre-silence window and taste purely from 5h-16h silence gaps at any arbitrary hour", () => {
    const dayMs = 86_400_000;
    const hourMs = 3_600_000;
    const startDay = Date.UTC(2026, 9, 1, 0, 0, 0);

    const windDownTrack = {
      id: "trk_winddown" as TrackId,
      title: "Upbeat Pop Winddown",
      artist: "Pop Artist",
      album: "Pop Album",
      durationMs: 195_000,
    };
    const activeTrack = {
      id: "trk_active" as TrackId,
      title: "Morning Track",
      artist: "Morning Artist",
      album: "Morning Album",
      durationMs: 195_000,
    };

    const suite = createPlaybackMlSuite();
    // Simulate a shift-worker listener who is awake 22:30 -> 14:18 (listening every ~4h)
    // and has their single daily 8h silence gap from 14:18 -> 22:30 local (tz=0),
    // proving zero hardcoded night/sleep clock assumptions.
    for (let day = 0; day < 7; day += 1) {
      const dayBase = startDay + day * dayMs;
      for (const awakeHour of [2, 6, 10]) {
        observePlaybackTelemetry(
          suite,
          makeEvent({
            eventId: `awake_${day}_${awakeHour}`,
            trackId: activeTrack.id,
            title: activeTrack.title,
            artist: activeTrack.artist,
            album: activeTrack.album,
            startedAtMs: dayBase + awakeHour * hourMs + 30 * 60_000,
            endedAtMs: dayBase + awakeHour * hourMs + 33 * 60_000,
            tzOffsetMin: 0,
            outcome: "completed",
          }),
        );
      }
      // 14:15 play right before the daily 8h silence gap (14:18 -> 22:30).
      observePlaybackTelemetry(
        suite,
        makeEvent({
          eventId: `presil_${day}`,
          trackId: windDownTrack.id,
          title: windDownTrack.title,
          artist: windDownTrack.artist,
          album: windDownTrack.album,
          startedAtMs: dayBase + 14 * hourMs + 15 * 60_000,
          endedAtMs: dayBase + 14 * hourMs + 18 * 60_000,
          tzOffsetMin: 0,
          outcome: "completed",
        }),
      );
      // 22:30 resume after 8h+ silence gap -> triggers silence-gap attribution.
      observePlaybackTelemetry(
        suite,
        makeEvent({
          eventId: `wake_${day}`,
          trackId: activeTrack.id,
          title: activeTrack.title,
          artist: activeTrack.artist,
          album: activeTrack.album,
          startedAtMs: dayBase + 22 * hourMs + 30 * 60_000,
          endedAtMs: dayBase + 22 * hourMs + 33 * 60_000,
          tzOffsetMin: 0,
          outcome: "completed",
        }),
      );
    }

    expect(suite.silenceGapWeight).toBeGreaterThanOrEqual(6);
    expect(suite.trackStats.get(String(windDownTrack.id))?.preSilencePlays).toBeGreaterThanOrEqual(
      6,
    );
    expect(
      computePreSilenceProximity(suite.silenceOnsetByHour, suite.silenceGapWeight, 14),
    ).toBeGreaterThan(0.6);
    expect(computePreSilenceProximity(suite.silenceOnsetByHour, suite.silenceGapWeight, 9)).toBe(0);

    // Evaluate 4 days later at 14:00 (inside personal pre-silence window): windDownTrack wins with tag.
    const atWindDown = suggestTracksForContext(
      suite,
      [activeTrack, windDownTrack],
      { nowMs: startDay + 11 * dayMs + 14 * hourMs, tzOffsetMin: 0, platform: "mobile" },
      { limit: 2 },
    );
    expect(atWindDown[0]?.track.id).toBe(windDownTrack.id);
    expect(atWindDown[0]?.tag).toBe("Before you wind down");

    // Outside the learned window (09:00): no pre-silence tag or boost.
    const atMorning = suggestTracksForContext(
      suite,
      [activeTrack, windDownTrack],
      { nowMs: startDay + 11 * dayMs + 9 * hourMs, tzOffsetMin: 0, platform: "mobile" },
      { limit: 2 },
    );
    expect(atMorning[0]?.tag).not.toBe("Before you wind down");
  });

  it("never auto-skips tracks with only imported history priors, zero local skips, or a single fatigue skip", () => {
    const dayMs = 86_400_000;
    const nowMs = Date.UTC(2026, 11, 24, 10, 0, 0);
    const takeoutTrack = {
      id: "trk_takeout_only" as TrackId,
      title: "Old Takeout Song",
      artist: "Takeout Artist",
      album: "Takeout Album",
      durationMs: 210_000,
    };
    const otherBadTrack = {
      id: "trk_local_bad" as TrackId,
      title: "Local Bad Song",
      artist: "Bad Artist",
      album: "Bad Album",
      durationMs: 210_000,
    };

    // Hydrate a large YouTube Takeout history (50,000 plays) so daypartStats & trackStats have
    // huge priorPlays, then simulate a burst of skips on OTHER tracks in the same session.
    const suite = fitPlaybackMlSuite([], {
      historyPriors: {
        totalPlays: 50_000,
        earliestPlayAtMs: nowMs - 700 * dayMs,
        latestPlayAtMs: nowMs - 2 * dayMs,
        daypartPlays: [5_000, 1_000, 8_000, 8_000, 8_000, 8_000, 8_000, 4_000],
        dayOfWeekPlays: [7_000, 7_000, 7_000, 7_000, 7_000, 7_000, 8_000],
        quarterPlays: [12_500, 12_500, 12_500, 12_500],
        tracks: [
          {
            trackId: takeoutTrack.id,
            plays: 25,
            firstPlayedAtMs: nowMs - 500 * dayMs,
            lastPlayedAtMs: nowMs - 120 * dayMs,
            daypartPlays: [0, 0, 5, 5, 5, 5, 5, 0],
          },
        ],
        artists: [{ artist: takeoutTrack.artist, plays: 100, lastPlayedAtMs: nowMs - 120 * dayMs }],
      },
    });

    for (let i = 0; i < 15; i += 1) {
      observePlaybackTelemetry(
        suite,
        makeEvent({
          eventId: `burst_skip_${i}`,
          trackId: otherBadTrack.id,
          title: otherBadTrack.title,
          artist: otherBadTrack.artist,
          album: otherBadTrack.album,
          endedAtMs: nowMs - 600_000 + i * 20_000,
          endedPositionMs: 10_000,
          completionRatio: 0.05,
          outcome: "skipped",
          skipSource: "in_app",
          playTrigger: "auto_shuffle",
          platform: "mobile",
          tzOffsetMin: 0,
        }),
      );
    }

    const enabled = {
      ...DEFAULT_PLAYBACK_ML_SETTINGS,
      autoSkipHighRisk: true,
      autoSkipThreshold: 0.7,
    };
    const context = {
      nowMs,
      tzOffsetMin: 0,
      platform: "mobile" as const,
      queueLength: 500,
    };

    // Imported Takeout track with zero local skips must have low confidence and NEVER auto-skip.
    const takeoutPred = predictTrackSkip(suite, takeoutTrack, context);
    expect(takeoutPred.confidence).toBeLessThan(0.55);
    expect(
      evaluateAutoSkip({
        model: suite,
        track: takeoutTrack,
        context,
        trigger: "auto_shuffle",
        settings: enabled,
        consecutiveAutoSkips: 0,
      }).shouldAutoSkip,
    ).toBe(false);

    // Even a single fatigue skip on the Takeout track must NOT trigger auto-skip.
    observePlaybackTelemetry(
      suite,
      makeEvent({
        eventId: "takeout_fatigue_1",
        trackId: takeoutTrack.id,
        title: takeoutTrack.title,
        artist: takeoutTrack.artist,
        album: takeoutTrack.album,
        endedAtMs: nowMs - 30_000,
        endedPositionMs: 15_000,
        completionRatio: 0.07,
        outcome: "skipped",
        skipSource: "in_app",
        playTrigger: "auto_shuffle",
        platform: "mobile",
        tzOffsetMin: 0,
      }),
    );
    expect(
      evaluateAutoSkip({
        model: suite,
        track: takeoutTrack,
        context,
        trigger: "auto_shuffle",
        settings: enabled,
        consecutiveAutoSkips: 0,
      }).shouldAutoSkip,
    ).toBe(false);

    // Meanwhile the genuinely disliked local track STILL auto-skips cleanly.
    expect(
      evaluateAutoSkip({
        model: suite,
        track: otherBadTrack,
        context,
        trigger: "auto_shuffle",
        settings: enabled,
        consecutiveAutoSkips: 0,
      }).shouldAutoSkip,
    ).toBe(true);
  });

  it("rerankRadioCandidates matches independent single-track suggestTracksForContext scoring across duplicates, >50 items, and ties", () => {
    const nowMs = Date.UTC(2026, 7, 15, 18, 0, 0);
    const events: Array<PlaybackTelemetryEvent> = [];
    for (let i = 0; i < 160; i += 1) {
      const completed = i % 4 !== 0;
      const durationMs = 180_000 + (i % 15) * 5_000;
      const endedPositionMs = completed ? durationMs - 2_000 : 18_000;
      events.push(
        makeEvent({
          eventId: `rr_ev_${i}`,
          trackId: `trk_${i % 40}` as TrackId,
          title: `Song ${i % 40}`,
          artist: `Artist ${i % 6}`,
          album: `Album ${i % 10}`,
          durationMs,
          startedAtMs: nowMs - (160 - i) * 300_000,
          endedAtMs: nowMs - (160 - i) * 300_000 + endedPositionMs,
          endedPositionMs,
          completionRatio: endedPositionMs / durationMs,
          outcome: completed ? "completed" : "skipped",
          skipSource: completed ? "none" : "in_app",
          playTrigger: i % 3 === 0 ? "manual_pick" : "auto_shuffle",
          platform: i % 2 === 0 ? "mobile" : "desktop",
        }),
      );
    }
    const model = fitPlaybackMlSuite(events);
    const seed = {
      id: "trk_0" as TrackId,
      title: "Seed",
      artist: "Artist 0",
      album: "Album 0",
      durationMs: 200_000,
    };
    // 65 candidates (> suggestTracksForContext's 50-item cap), duplicate artists, and duplicate IDs.
    const candidates = Array.from({ length: 65 }, (_, i) => ({
      id: `trk_${i % 55}` as TrackId,
      title: `Song ${i}`,
      artist: `Artist ${i % 4}`,
      album: `Album ${i % 5}`,
      durationMs: 180_000 + (i % 10) * 3_000,
      ...(i % 5 === 0 ? { audioMuseAffinity: 0.7 } : {}),
    }));
    const context = {
      nowMs,
      tzOffsetMin: 420,
      platform: "mobile" as const,
      queueLength: 65,
      favoriteIds: new Set<TrackId>(["trk_2" as TrackId, "trk_7" as TrackId]),
      tasteAffinities: new Map<string, number>([
        ["trk_1", 0.95],
        ["trk_3", 0.6],
      ]),
    };

    const actual = rerankRadioCandidates(model, seed, candidates, context);
    const expected = candidates
      .map((track, idx) => {
        const sonicPrior = Math.max(0.15, 1 - idx / Math.max(1, candidates.length));
        const suggestions = suggestTracksForContext(
          model,
          [{ ...track, audioMuseAffinity: Math.max(track.audioMuseAffinity ?? 0, sonicPrior) }],
          {
            ...context,
            previousArtist: seed.artist,
            previousAlbum: `${seed.artist}\0${seed.album}`,
          },
          { limit: 1 },
        );
        const mlScore = suggestions[0]?.score ?? 0.5;
        return { track, blended: sonicPrior * 0.45 + mlScore * 0.55 };
      })
      .sort((a, b) => b.blended - a.blended)
      .map((entry) => entry.track);

    expect(actual.length).toBe(candidates.length);
    expect(actual.map((t) => `${t.id}:${t.title}`)).toEqual(
      expected.map((t) => `${t.id}:${t.title}`),
    );
    expect(rerankRadioCandidates(model, seed, [], context)).toEqual([]);
    expect(rerankRadioCandidates(model, seed, [candidates[0]!], context)).toEqual([candidates[0]!]);
  });

  it("matches map-returning shuffle scores with vector scoring across feature scenarios", () => {
    const nowMs = Date.UTC(2026, 6, 15, 18, 0, 0);
    const model = createPlaybackMlSuite();
    for (let i = 0; i < 6; i += 1) {
      const completed = i % 2 === 0;
      const endedAtMs = nowMs - (6 - i) * 600_000;
      observePlaybackTelemetry(
        model,
        makeEvent({
          eventId: `vec_seed_${i}`,
          trackId: "trk_statted" as TrackId,
          title: "Statted",
          artist: "Artist A",
          album: "Album A",
          durationMs: 200_000,
          startedAtMs: endedAtMs - 210_000,
          endedAtMs,
          endedPositionMs: completed ? 195_000 : 20_000,
          playedMs: completed ? 195_000 : 20_000,
          completionRatio: completed ? 0.975 : 0.1,
          outcome: completed ? "completed" : "skipped",
          skipSource: completed ? "none" : "in_app",
          playTrigger: completed ? "manual_pick" : "auto_shuffle",
        }),
      );
    }
    model.silenceOnsetByHour.fill(1.5);
    model.silenceGapWeight = 8;
    model.totalPreSilencePlays = 4;
    const stattedTs = model.trackStats.get("trk_statted");
    if (stattedTs) stattedTs.preSilencePlays = 3;
    const artistStats = model.artistStats.get("artist a");
    if (artistStats) artistStats.preSilencePlays = 3;

    const tracks = [
      {
        id: "trk_statted" as TrackId,
        title: "Statted",
        artist: "Artist A",
        album: "Album A",
        durationMs: 200_000,
      },
      {
        id: "trk_unstatted" as TrackId,
        title: "Unstatted",
        artist: "Artist B",
        album: "Album B",
        durationMs: 180_000,
        audioMuseAffinity: 0.8,
      },
      {
        id: "trk_artist_only" as TrackId,
        title: "Artist Only",
        artist: "Artist A",
        album: "Album C",
        durationMs: 210_000,
      },
      {
        id: "trk_context" as TrackId,
        title: "Context",
        artist: "Artist Prev",
        album: "Album Prev",
        durationMs: 190_000,
      },
      {
        id: "trk_fav" as TrackId,
        title: "Fav",
        artist: "Artist C",
        album: "Album D",
        durationMs: 220_000,
        isFavorite: true,
      },
    ];
    const context = {
      nowMs,
      tzOffsetMin: 0,
      platform: "mobile" as const,
      queueLength: 30,
      previousArtist: "Artist Prev",
      previousAlbum: "Artist Prev\0Album Prev",
      favoriteIds: new Set<TrackId>(["trk_fav" as TrackId]),
      favoriteAddedAtMs: new Map<TrackId, number>([["trk_fav" as TrackId, nowMs - 2 * 86_400_000]]),
      tasteAffinities: new Map<string, number>([["trk_artist_only", 0.6]]),
    };

    const maps = scoreTracksForSmartShuffle(model, tracks, context);
    const vectors = scoreTracksForShuffleVectors(model, tracks, context);
    expect(vectors.skipScores).toHaveLength(tracks.length);
    expect(vectors.shuffleScores).toHaveLength(tracks.length);
    expect(vectors.tasteBoosts).toHaveLength(tracks.length);
    for (let i = 0; i < tracks.length; i += 1) {
      const trackId = tracks[i]!.id;
      expect(vectors.skipScores[i]!).toBeCloseTo(maps.skipScoreByTrackId.get(trackId)!, 12);
      expect(vectors.shuffleScores[i]!).toBeCloseTo(maps.shuffleScoreByTrackId.get(trackId)!, 12);
      expect(vectors.tasteBoosts[i]!).toBeCloseTo(maps.tasteBoostByTrackId.get(trackId)!, 12);
    }

    const emptyContext = { nowMs, tzOffsetMin: 0, platform: "mobile" as const };
    const emptyModel = createPlaybackMlSuite();
    expect(scoreTracksForShuffleVectors(emptyModel, tracks, emptyContext).skipScores).toHaveLength(
      0,
    );
    expect(
      scoreTracksForSmartShuffle(emptyModel, tracks, emptyContext).skipScoreByTrackId.size,
    ).toBe(0);
  });

  it("invalidates cached track stats when an unstatted track gains stats or the model refits", () => {
    const nowMs = Date.UTC(2026, 6, 15, 18, 0, 0);
    const context = {
      nowMs,
      tzOffsetMin: 0,
      platform: "mobile" as const,
      queueLength: 10,
    };
    const tracks = [
      {
        id: "trk_cache_a" as TrackId,
        title: "Cache A",
        artist: "Artist Cache A",
        album: "Album Cache A",
        durationMs: 200_000,
      },
      {
        id: "trk_cache_b" as TrackId,
        title: "Cache B",
        artist: "Artist Cache B",
        album: "Album Cache B",
        durationMs: 200_000,
      },
    ];
    const model = createPlaybackMlSuite();
    observePlaybackTelemetry(
      model,
      makeEvent({
        eventId: "cache_seed_a",
        trackId: tracks[0]!.id,
        title: tracks[0]!.title,
        artist: tracks[0]!.artist,
        album: tracks[0]!.album,
        outcome: "completed",
      }),
    );
    const before = scoreTracksForShuffleVectors(model, tracks, context);
    expect(before.skipScores[1]!).toBeCloseTo(
      predictTrackSkip(model, tracks[1]!, context).skipProbability,
      12,
    );

    for (let i = 0; i < 4; i += 1) {
      observePlaybackTelemetry(
        model,
        makeEvent({
          eventId: `cache_b_${i}`,
          trackId: tracks[1]!.id,
          title: tracks[1]!.title,
          artist: tracks[1]!.artist,
          album: tracks[1]!.album,
          outcome: "skipped",
          skipSource: "in_app",
          endedPositionMs: 15_000,
          playedMs: 15_000,
          completionRatio: 0.075,
        }),
      );
    }
    const after = scoreTracksForShuffleVectors(model, tracks, context);
    expect(after.skipScores[1]!).toBeCloseTo(
      predictTrackSkip(model, tracks[1]!, context).skipProbability,
      12,
    );
    expect(Math.abs(after.skipScores[1]! - before.skipScores[1]!)).toBeGreaterThan(1e-3);

    const refitTracks = [
      {
        id: "trk_refit_a" as TrackId,
        title: "Refit A",
        artist: "Artist Refit A",
        album: "Album Refit A",
        durationMs: 200_000,
      },
      {
        id: "trk_refit_b" as TrackId,
        title: "Refit B",
        artist: "Artist Refit B",
        album: "Album Refit B",
        durationMs: 200_000,
      },
    ];
    const modelA = createPlaybackMlSuite();
    observePlaybackTelemetry(
      modelA,
      makeEvent({
        eventId: "refit_a",
        trackId: refitTracks[0]!.id,
        title: refitTracks[0]!.title,
        artist: refitTracks[0]!.artist,
        album: refitTracks[0]!.album,
        outcome: "completed",
      }),
    );
    const modelB = fitPlaybackMlSuite([
      makeEvent({
        eventId: "refit_b",
        trackId: refitTracks[1]!.id,
        title: refitTracks[1]!.title,
        artist: refitTracks[1]!.artist,
        album: refitTracks[1]!.album,
        outcome: "skipped",
        skipSource: "in_app",
        endedPositionMs: 15_000,
        playedMs: 15_000,
        completionRatio: 0.075,
      }),
    ]);
    expect(modelA.trackStats.size).toBe(modelB.trackStats.size);
    const scoresA = scoreTracksForShuffleVectors(modelA, refitTracks, context);
    const scoresB = scoreTracksForShuffleVectors(modelB, refitTracks, context);
    for (let i = 0; i < refitTracks.length; i += 1) {
      expect(scoresA.skipScores[i]!).toBeCloseTo(
        predictTrackSkip(modelA, refitTracks[i]!, context).skipProbability,
        12,
      );
      expect(scoresB.skipScores[i]!).toBeCloseTo(
        predictTrackSkip(modelB, refitTracks[i]!, context).skipProbability,
        12,
      );
    }
    expect(Math.abs(scoresA.skipScores[0]! - scoresB.skipScores[0]!)).toBeGreaterThan(1e-3);
  });

  it("refreshes cached track stats after same-size replacement, key swap, clear, and plain Map fallback", () => {
    const nowMs = Date.UTC(2026, 6, 15, 18, 0, 0);
    const context = {
      nowMs,
      tzOffsetMin: 0,
      platform: "mobile" as const,
      queueLength: 10,
    };
    const tracks = [
      {
        id: "trk_replace_a" as TrackId,
        title: "Replace A",
        artist: "Artist Replace A",
        album: "Album Replace A",
        durationMs: 200_000,
      },
      {
        id: "trk_replace_b" as TrackId,
        title: "Replace B",
        artist: "Artist Replace B",
        album: "Album Replace B",
        durationMs: 200_000,
      },
    ];
    const model = createPlaybackMlSuite();
    for (let i = 0; i < 4; i += 1) {
      const trackA = tracks[0]!;
      const trackB = tracks[1]!;
      observePlaybackTelemetry(
        model,
        makeEvent({
          eventId: `replace_a_${i}`,
          trackId: trackA.id,
          title: trackA.title,
          artist: trackA.artist,
          album: trackA.album,
          outcome: "completed",
          endedAtMs: nowMs - (8 - i) * 60_000,
          endedPositionMs: 195_000,
          playedMs: 195_000,
          completionRatio: 0.975,
        }),
      );
      observePlaybackTelemetry(
        model,
        makeEvent({
          eventId: `replace_b_${i}`,
          trackId: trackB.id,
          title: trackB.title,
          artist: trackB.artist,
          album: trackB.album,
          outcome: "skipped",
          skipSource: "in_app",
          endedAtMs: nowMs - (8 - i) * 60_000 + 30_000,
          endedPositionMs: 15_000,
          playedMs: 15_000,
          completionRatio: 0.075,
        }),
      );
    }
    expect(model.trackStats.size).toBe(2);
    const goodStats = { ...model.trackStats.get(String(tracks[0]!.id))! };
    const badStats = { ...model.trackStats.get(String(tracks[1]!.id))! };
    const before = scoreTracksForShuffleVectors(model, tracks, context);
    const beforeMaps = scoreTracksForSmartShuffle(model, tracks, context);
    expect(before.skipScores[0]!).toBe(beforeMaps.skipScoreByTrackId.get(tracks[0]!.id)!);
    expect(Math.abs(before.skipScores[0]! - before.skipScores[1]!)).toBeGreaterThan(0.05);

    // Same Map identity and same size: replace A's TrackStats object with a clone of B's.
    model.trackStats.set(String(tracks[0]!.id), { ...badStats });
    expect(model.trackStats.size).toBe(2);
    const afterReplace = scoreTracksForShuffleVectors(model, tracks, context);
    const referenceAfterReplace = referenceScoreTracksForSmartShuffle(model, tracks, context);
    expect(afterReplace.skipScores[0]!).toBe(
      referenceAfterReplace.skipScoreByTrackId.get(tracks[0]!.id),
    );
    expect(afterReplace.shuffleScores[0]!).toBe(
      referenceAfterReplace.shuffleScoreByTrackId.get(tracks[0]!.id),
    );
    expect(afterReplace.tasteBoosts[0]!).toBe(
      referenceAfterReplace.tasteBoostByTrackId.get(tracks[0]!.id),
    );
    expect(afterReplace.skipScores[0]!).toBeCloseTo(
      predictTrackSkip(model, tracks[0]!, context).skipProbability,
      12,
    );
    expect(afterReplace.skipScores[0]!).not.toBe(before.skipScores[0]!);

    // Same-size key swap: delete A and insert a new key carrying stats.
    model.trackStats.delete(String(tracks[0]!.id));
    model.trackStats.set("trk_replace_c", { ...badStats });
    expect(model.trackStats.size).toBe(2);
    const swappedTracks = [tracks[0]!, { ...tracks[1]!, id: "trk_replace_c" as TrackId }];
    const afterSwap = scoreTracksForShuffleVectors(model, swappedTracks, context);
    const referenceAfterSwap = referenceScoreTracksForSmartShuffle(model, swappedTracks, context);
    expect(afterSwap.skipScores[0]!).toBe(
      referenceAfterSwap.skipScoreByTrackId.get(swappedTracks[0]!.id),
    );
    expect(afterSwap.skipScores[1]!).toBe(
      referenceAfterSwap.skipScoreByTrackId.get(swappedTracks[1]!.id),
    );
    expect(afterSwap.skipScores[0]!).toBeCloseTo(
      predictTrackSkip(model, swappedTracks[0]!, context).skipProbability,
      12,
    );

    // Clear and repopulate to the same size as the original cache entry.
    model.trackStats.clear();
    model.trackStats.set(String(tracks[0]!.id), { ...goodStats });
    model.trackStats.set(String(tracks[1]!.id), { ...badStats });
    expect(model.trackStats.size).toBe(2);
    const afterClear = scoreTracksForShuffleVectors(model, tracks, context);
    const referenceAfterClear = referenceScoreTracksForSmartShuffle(model, tracks, context);
    for (let i = 0; i < tracks.length; i += 1) {
      const trackId = tracks[i]!.id;
      expect(afterClear.skipScores[i]!).toBe(referenceAfterClear.skipScoreByTrackId.get(trackId));
      expect(afterClear.shuffleScores[i]!).toBe(
        referenceAfterClear.shuffleScoreByTrackId.get(trackId),
      );
      expect(afterClear.tasteBoosts[i]!).toBe(referenceAfterClear.tasteBoostByTrackId.get(trackId));
    }
    expect(afterClear.skipScores[0]!).not.toBe(afterReplace.skipScores[0]!);

    // A caller-supplied plain Map has no version, so it must rebuild each batch.
    const plainModel = { ...model, trackStats: new Map(model.trackStats) };
    const plainBefore = scoreTracksForShuffleVectors(plainModel, tracks, context);
    plainModel.trackStats.set(String(tracks[0]!.id), { ...badStats });
    expect(plainModel.trackStats.size).toBe(2);
    const plainAfter = scoreTracksForShuffleVectors(plainModel, tracks, context);
    const plainReference = referenceScoreTracksForSmartShuffle(plainModel, tracks, context);
    expect(plainAfter.skipScores[0]!).toBe(plainReference.skipScoreByTrackId.get(tracks[0]!.id));
    expect(plainAfter.skipScores[0]!).toBeCloseTo(
      predictTrackSkip(plainModel, tracks[0]!, context).skipProbability,
      12,
    );
    expect(plainAfter.skipScores[0]!).not.toBe(plainBefore.skipScores[0]!);
  });

  it("bounds interned entity indexes and rebuilds scoring terms after a cardinality reset", () => {
    const nowMs = Date.UTC(2026, 6, 15, 18, 0, 0);
    const context = {
      nowMs,
      tzOffsetMin: 0,
      platform: "mobile" as const,
      queueLength: 30,
    };
    const model = createPlaybackMlSuite();
    const trackA = {
      id: "trk_cap_a" as TrackId,
      title: "Cap A",
      artist: "Cap Artist A",
      album: "Cap Album A",
      durationMs: 200_000,
    };
    for (let i = 0; i < 4; i += 1) {
      observePlaybackTelemetry(
        model,
        makeEvent({
          eventId: `cap_a_${i}`,
          trackId: trackA.id,
          title: trackA.title,
          artist: trackA.artist,
          album: trackA.album,
          outcome: "skipped",
          skipSource: "in_app",
          endedAtMs: nowMs - (8 - i) * 60_000,
          endedPositionMs: 15_000,
          playedMs: 15_000,
          completionRatio: 0.075,
        }),
      );
    }

    const uniqueCount = 65_536;
    const totalTracks = uniqueCount + 2;
    const tracks = new Array<typeof trackA>(totalTracks);
    tracks[0] = trackA;
    for (let i = 0; i < uniqueCount; i += 1) {
      tracks[i + 1] = {
        id: `trk_cap_unique_${i}` as TrackId,
        title: `Unique ${i}`,
        artist: `Cap Unique Artist ${i}`,
        album: `Cap Unique Album ${i}`,
        durationMs: 200_000,
      };
    }
    tracks[totalTracks - 1] = trackA;

    const vectors = scoreTracksForShuffleVectors(model, tracks, context);
    const checkTrack = (index: number) => {
      const track = tracks[index]!;
      const single = scoreTracksForShuffleVectors(model, [track], context);
      const reference = referenceScoreTracksForSmartShuffle(model, [track], context);
      expect(vectors.skipScores[index]).toBe(reference.skipScoreByTrackId.get(track.id));
      expect(vectors.shuffleScores[index]).toBe(reference.shuffleScoreByTrackId.get(track.id));
      expect(vectors.tasteBoosts[index]).toBe(reference.tasteBoostByTrackId.get(track.id));
      expect(vectors.skipScores[index]).toBe(single.skipScores[0]);
      expect(vectors.skipScores[index]).toBeCloseTo(
        predictTrackSkip(model, track, context).skipProbability,
        12,
      );
    };

    checkTrack(0);
    checkTrack(totalTracks - 2);
    checkTrack(totalTracks - 1);
    expect(vectors.skipScores[0]).toBe(vectors.skipScores[totalTracks - 1]);
  });

  it("keeps deterministic shuffle order identical between vector and map scores for fixed seeds", () => {
    const nowMs = Date.UTC(2026, 6, 15, 18, 0, 0);
    const model = createPlaybackMlSuite();
    const tracks = Array.from({ length: 60 }, (_, i) => ({
      id: `trk_order_${i}` as TrackId,
      title: `Song ${i}`,
      artist: `Artist ${i % 8}`,
      album: `Album ${i % 13}`,
      durationMs: 170_000 + (i % 9) * 5_000,
      updatedAtMs: nowMs - (i % 17) * 86_400_000,
    }));
    for (let i = 0; i < 24; i += 1) {
      const track = tracks[i]!;
      const completed = i % 3 !== 0;
      observePlaybackTelemetry(
        model,
        makeEvent({
          eventId: `order_${i}`,
          trackId: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          durationMs: track.durationMs,
          outcome: completed ? "completed" : "skipped",
          skipSource: completed ? "none" : "in_app",
          endedPositionMs: completed ? 165_000 : 15_000,
          playedMs: completed ? 165_000 : 15_000,
          completionRatio: completed ? 0.97 : 0.08,
        }),
      );
    }
    const favoriteIds = new Set<TrackId>(
      tracks.filter((_, i) => i % 5 === 0).map((track) => track.id),
    );
    const favoriteAddedAtMs = new Map<TrackId, number>(
      tracks
        .filter((track) => favoriteIds.has(track.id))
        .map((track) => [track.id, nowMs - 2 * 86_400_000]),
    );
    const context = {
      nowMs,
      tzOffsetMin: 0,
      platform: "mobile" as const,
      queueLength: tracks.length,
      favoriteIds,
      favoriteAddedAtMs,
      tasteAffinities: new Map<string, number>([
        ["trk_order_2", 0.9],
        ["trk_order_11", 0.4],
      ]),
    };
    const maps = scoreTracksForSmartShuffle(model, tracks, context);
    const vectors = scoreTracksForShuffleVectors(model, tracks, context);
    const configs = [
      { ...DEFAULT_SHUFFLE_CONFIG, mode: "classic" as const },
      { ...DEFAULT_SHUFFLE_CONFIG, mode: "tiered" as const },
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
            id: "fav_rand",
            source: "favorites" as const,
            order: "random" as const,
            withinWeeks: 4,
          },
          {
            id: "lib_rand",
            source: "library" as const,
            order: "random" as const,
            withinWeeks: null,
          },
        ],
      },
    ];
    for (const config of configs) {
      for (const seed of [1, 7, 42]) {
        const baseOptions = {
          config,
          favoriteIds,
          favoriteAddedAtMs,
          seed,
          nowMs,
        };
        const mapOrder = applyTieredShuffle(tracks, {
          ...baseOptions,
          skipScoreByTrackId: maps.skipScoreByTrackId,
          shuffleScoreByTrackId: maps.shuffleScoreByTrackId,
          tasteBoostByTrackId: maps.tasteBoostByTrackId,
        });
        const vectorOrder = applyTieredShuffle(tracks, {
          ...baseOptions,
          skipScores: vectors.skipScores,
          shuffleScores: vectors.shuffleScores,
          tasteBoosts: vectors.tasteBoosts,
        });
        expect(vectorOrder.map((track) => track.id)).toEqual(mapOrder.map((track) => track.id));
        expect(vectorOrder.every((track, index) => track === mapOrder[index])).toBe(true);
      }
    }
  });
});

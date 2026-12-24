import type { LyricsDocument, PlaybackTelemetryEvent, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  aggregateFederatedUpdate,
  applyFederatedGlobalModel,
  buildSkipFrequencyReport,
  classifyDaypart,
  classifySongZone,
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
  scoreTracksForSmartShuffle,
  suggestTracksForContext,
  summarizeVolumeTrace,
} from "./playbackMl.ts";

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
});

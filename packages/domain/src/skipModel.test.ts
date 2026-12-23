import { describe, expect, it } from "vite-plus/test";
import type { LyricsDocument, PlaybackTelemetryEvent, TrackId } from "@grace/contracts";
import {
  applyTieredShuffle,
  buildSkipFrequencyReport,
  classifySongZone,
  decomposeLocalTime,
  fitSkipIntelligenceModel,
  inferAudioFlow,
  predictTrackSkip,
  scoreTracksForSmartShuffle,
  summarizeVolumeTrace,
} from "./index.ts";

const tid = (s: string) => s as TrackId;
let nextEventSeq = 1;

function makeEvent(overrides: Partial<PlaybackTelemetryEvent>): PlaybackTelemetryEvent {
  return {
    eventId: `evt_${nextEventSeq++}`,
    trackId: tid("trk_1"),
    title: "Song One",
    artist: "Artist A",
    album: "Album A",
    durationMs: 200_000,
    startedAtMs: Date.UTC(2026, 5, 15, 10, 0, 0),
    endedAtMs: Date.UTC(2026, 5, 15, 10, 3, 20),
    tzOffsetMin: 420,
    playedMs: 200_000,
    endedPositionMs: 200_000,
    completionRatio: 1,
    songZone: "ending",
    audioFlow: "outro",
    outcome: "completed",
    skipSource: "none",
    playTrigger: "auto_shuffle",
    platform: "mobile",
    queueLength: 50,
    queueIndex: 3,
    sessionSkipStreak: 0,
    sessionTrackIndex: 3,
    inactivityGapMs: 0,
    volumeArtifactCount: 0,
    ...overrides,
  };
}

describe("skipModel", () => {
  it("decomposes UTC + tzOffset into local daypart, weekday, month day, quarter, and half-year", () => {
    // 2026-07-04 04:30 UTC + 7h (UTC+7) = 2026-07-04 11:30 local (Saturday, brunch, Q3, H2).
    const info = decomposeLocalTime(Date.UTC(2026, 6, 4, 4, 30, 0), 420);
    expect(info.year).toBe(2026);
    expect(info.month).toBe(7);
    expect(info.dayOfMonth).toBe(4);
    expect(info.dayOfWeek).toBe(6);
    expect(info.isWeekend).toBe(true);
    expect(info.hour).toBe(11);
    expect(info.daypart).toBe("brunch");
    expect(info.quarter).toBe(3);
    expect(info.halfYear).toBe(2);

    // Dawn (05:00 local) and evening (19:00 local).
    expect(decomposeLocalTime(Date.UTC(2026, 0, 10, 5, 0, 0), 0).daypart).toBe("dawn");
    expect(decomposeLocalTime(Date.UTC(2026, 0, 10, 19, 0, 0), 0).daypart).toBe("evening");
  });

  it("classifies the 5 structural song zones accurately", () => {
    expect(classifySongZone(0.05)).toBe("opening");
    expect(classifySongZone(0.25)).toBe("early");
    expect(classifySongZone(0.5)).toBe("middle");
    expect(classifySongZone(0.75)).toBe("late");
    expect(classifySongZone(0.95)).toBe("ending");
  });

  it("infers audio flow (silent, intro, verse, chorus, climax, instrumental, outro) from synced lyrics", () => {
    const lyrics: LyricsDocument = {
      trackId: tid("trk_l"),
      format: "lrc",
      lines: [
        {
          startMs: 12_000,
          endMs: 16_000,
          text: "First verse line opens slow",
          voice: "lead",
          words: [],
        },
        {
          startMs: 30_000,
          endMs: 35_000,
          text: "Catchy chorus hook repeats",
          voice: "lead",
          words: [],
        },
        {
          startMs: 65_000,
          endMs: 70_000,
          text: "Second verse line continues",
          voice: "lead",
          words: [],
        },
        {
          startMs: 110_000,
          endMs: 115_000,
          text: "Catchy chorus hook repeats",
          voice: "lead",
          words: [],
        },
        {
          startMs: 140_000,
          endMs: 142_000,
          text: "Fast climax vocal burst with many words right here now",
          voice: "lead",
          words: [],
        },
      ],
    };

    expect(inferAudioFlow(1_000, 200_000, lyrics)).toBe("silent");
    expect(inferAudioFlow(6_000, 200_000, lyrics)).toBe("intro");
    expect(inferAudioFlow(32_000, 200_000, lyrics)).toBe("chorus");
    expect(inferAudioFlow(50_000, 200_000, lyrics)).toBe("instrumental");
    expect(inferAudioFlow(141_000, 200_000, lyrics)).toBe("climax");
    expect(inferAudioFlow(170_000, 200_000, lyrics)).toBe("outro");
  });

  it("filters Keysh volume-button-hold bounce-back and pre-skip artifacts from volume trace", () => {
    const summary = summarizeVolumeTrace(
      [
        { timestampMs: 1_000, positionMs: 0, volume: 0.5 },
        { timestampMs: 25_000, positionMs: 24_000, volume: 0.65 }, // real opening boost (+0.15)
        { timestampMs: 120_000, positionMs: 119_000, volume: 0.8 }, // real climax boost (+0.15)
        // Keysh bounce-back artifact (steps down and bounces right back in 180ms)
        { timestampMs: 130_000, positionMs: 129_000, volume: 0.7 },
        { timestampMs: 130_180, positionMs: 129_180, volume: 0.8 },
        // Pre-skip ghost step 120ms before skip
        { timestampMs: 140_000, positionMs: 139_000, volume: 0.7 },
      ],
      200_000,
      140_120,
    );

    expect(summary.volumeArtifactCount).toBe(2);
    expect(summary.suspectedVolumeKeySkip).toBe(true);
    expect(summary.volumeStart).toBe(0.5);
    expect(summary.volumeEnd).toBe(0.8);
    expect(summary.volumeDelta).toBe(0.3);
    expect(summary.volumeDeltaOpening).toBe(0.15);
    expect(summary.volumeDeltaClimax).toBe(0.15);
  });

  it("learns platform-specific skip behavior, predicts skip timing, and separates manual vs auto recurrence", () => {
    const events: Array<PlaybackTelemetryEvent> = [];
    const baseMs = Date.UTC(2026, 4, 1, 8, 0, 0);

    // Track A: skipped every time on mobile in the opening (volume_key / notification), completed on desktop.
    for (let i = 0; i < 8; i += 1) {
      events.push(
        makeEvent({
          eventId: `mob_skip_${i}`,
          trackId: tid("trk_a"),
          title: "Long Intro Song",
          artist: "Artist X",
          album: "Album X",
          startedAtMs: baseMs + i * 3_600_000,
          endedAtMs: baseMs + i * 3_600_000 + 18_000,
          playedMs: 18_000,
          endedPositionMs: 18_000,
          completionRatio: 0.09,
          songZone: "opening",
          audioFlow: "intro",
          outcome: "skipped",
          skipSource: i % 2 === 0 ? "notification" : "volume_key",
          playTrigger: "auto_shuffle",
          platform: "mobile",
          volumeStart: 0.6,
          volumeEnd: 0.45,
          volumeDelta: -0.15,
          volumeDeltaOpening: -0.15,
          volumeFluctuation: 0.15,
        }),
      );
      events.push(
        makeEvent({
          eventId: `desk_ok_${i}`,
          trackId: tid("trk_a"),
          title: "Long Intro Song",
          artist: "Artist X",
          album: "Album X",
          startedAtMs: baseMs + i * 3_600_000 + 600_000,
          endedAtMs: baseMs + i * 3_600_000 + 800_000,
          playedMs: 200_000,
          endedPositionMs: 200_000,
          completionRatio: 1,
          songZone: "ending",
          audioFlow: "outro",
          outcome: "completed",
          skipSource: "none",
          playTrigger: "manual_pick",
          platform: "desktop",
          volumeStart: 0.5,
          volumeEnd: 0.7,
          volumeDelta: 0.2,
          volumeDeltaClimax: 0.2,
          volumeFluctuation: 0.2,
        }),
      );
    }

    // Track B: loved everywhere, manually picked frequently, volume boosted at climax.
    for (let i = 0; i < 6; i += 1) {
      events.push(
        makeEvent({
          eventId: `b_ok_${i}`,
          trackId: tid("trk_b"),
          title: "Banger",
          artist: "Artist Y",
          album: "Album Y",
          startedAtMs: baseMs + i * 7_200_000 + 1_200_000,
          endedAtMs: baseMs + i * 7_200_000 + 1_400_000,
          playedMs: 200_000,
          endedPositionMs: 200_000,
          completionRatio: 1,
          outcome: "completed",
          skipSource: "none",
          playTrigger: "manual_pick",
          platform: "mobile",
          volumeStart: 0.55,
          volumeEnd: 0.8,
          volumeDelta: 0.25,
          volumeDeltaClimax: 0.25,
          volumeFluctuation: 0.25,
        }),
      );
    }

    const model = fitSkipIntelligenceModel(events);

    const predAMobile = predictTrackSkip(
      model,
      {
        id: tid("trk_a"),
        title: "Long Intro Song",
        artist: "Artist X",
        album: "Album X",
        durationMs: 200_000,
      },
      { nowMs: baseMs + 100_000_000, tzOffsetMin: 420, platform: "mobile" },
    );
    const predADesktop = predictTrackSkip(
      model,
      {
        id: tid("trk_a"),
        title: "Long Intro Song",
        artist: "Artist X",
        album: "Album X",
        durationMs: 200_000,
      },
      { nowMs: baseMs + 100_000_000, tzOffsetMin: 420, platform: "desktop" },
    );
    const predBMobile = predictTrackSkip(
      model,
      {
        id: tid("trk_b"),
        title: "Banger",
        artist: "Artist Y",
        album: "Album Y",
        durationMs: 200_000,
      },
      { nowMs: baseMs + 100_000_000, tzOffsetMin: 420, platform: "mobile" },
    );

    expect(predAMobile.skipProbability).toBeGreaterThan(predADesktop.skipProbability);
    expect(predAMobile.skipProbability).toBeGreaterThan(predBMobile.skipProbability);
    expect(predAMobile.expectedSkipZone).toBe("opening");
    expect(predAMobile.expectedAudioFlow).toBe("intro");
    expect(predAMobile.expectedSkipPercent).toBeLessThan(20);
    expect(predAMobile.manualPlayCount).toBe(8);
    expect(predAMobile.autoPlayCount).toBe(8);

    const report = buildSkipFrequencyReport(model, {
      nowMs: baseMs + 100_000_000,
      tzOffsetMin: 420,
      platform: "mobile",
    });
    expect(report.totalEvents).toBe(22);
    expect(report.totalSkips).toBe(8);
    expect(report.manualVsAuto.manualPlays).toBe(14);
    expect(report.manualVsAuto.manualSkips).toBe(0);
    expect(report.manualVsAuto.autoPlays).toBe(8);
    expect(report.manualVsAuto.autoSkips).toBe(8);
    expect(report.byPlatform.find((p) => p.key === "mobile")?.skips).toBe(8);
    expect(report.byPlatform.find((p) => p.key === "desktop")?.skips).toBe(0);
    expect(report.bySkipSource.map((s) => s.source).sort()).toEqual(["notification", "volume_key"]);

    // Smart shuffle ranks low-skip-risk track B ahead of high-skip-risk track A on mobile across seeds,
    // while ignoreTiering: true bypasses smart weighting and tiering completely.
    const tracks = [
      {
        id: tid("trk_a"),
        title: "Long Intro Song",
        artist: "Artist X",
        album: "Album X",
        durationMs: 200_000,
        updatedAtMs: baseMs,
      },
      {
        id: tid("trk_b"),
        title: "Banger",
        artist: "Artist Y",
        album: "Album Y",
        durationMs: 200_000,
        updatedAtMs: baseMs,
      },
    ];
    const scores = scoreTracksForSmartShuffle(model, tracks, {
      nowMs: baseMs + 100_000_000,
      tzOffsetMin: 420,
      platform: "mobile",
    });
    let bFirstCount = 0;
    for (let seed = 1; seed <= 40; seed += 1) {
      const ordered = applyTieredShuffle(tracks, {
        config: {
          mode: "tiered",
          tiers: [{ id: "lib", source: "library", order: "random", withinWeeks: null }],
          smartSkipAvoidance: true,
        },
        favoriteIds: new Set(),
        favoriteAddedAtMs: new Map(),
        seed,
        nowMs: baseMs + 100_000_000,
        skipScoreByTrackId: scores.skipScoreByTrackId,
        tasteBoostByTrackId: scores.tasteBoostByTrackId,
      });
      if (ordered[0]!.id === tid("trk_b")) bFirstCount += 1;
    }
    expect(bFirstCount).toBeGreaterThan(28);
  });
});

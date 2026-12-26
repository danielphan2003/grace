import type { TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  AUDIO_FLOWS,
  DAYPARTS,
  PLATFORMS,
  SONG_ZONES,
  buildSkipFrequencyReport,
  createPlaybackMlSuite,
  extractFederatedWeights,
  hydratePlaybackMlPriors,
  observePlaybackTelemetry,
  predictTrackSkip,
  scoreTracksForSmartShuffle,
  suggestTracksForContext,
} from "./playbackMl.ts";

const TRACKS = [
  { id: "trk_1", title: "One", artist: "Artist A", album: "Album A", durationMs: 200_000 },
  { id: "trk_2", title: "Two", artist: "Artist A", album: "Album B", durationMs: 180_000 },
  { id: "trk_3", title: "Three", artist: "Artist B", album: "Album C", durationMs: 240_000 },
  { id: "trk_4", title: "Four", artist: "Artist C", album: "Album D", durationMs: 150_000 },
  { id: "trk_5", title: "Five", artist: "Artist B", album: "Album C", durationMs: 210_000 },
  { id: "trk_6", title: "Six", artist: "Artist D", album: "Album E", durationMs: 195_000 },
] as const;

const PRIORS = {
  totalPlays: 42,
  earliestPlayAtMs: 1_700_000_000_000,
  latestPlayAtMs: 1_780_000_000_000,
  daypartPlays: [5, 0, 8, 0, 0, 12, 17, 0],
  dayOfWeekPlays: [2, 6, 4, 0, 9, 10, 11],
  quarterPlays: [10, 0, 20, 12],
  tracks: [
    {
      trackId: "trk_1",
      plays: 9,
      firstPlayedAtMs: 1_700_000_000_000,
      lastPlayedAtMs: 1_770_000_000_000,
      daypartPlays: [1, 0, 2, 0, 0, 3, 3, 0],
      recentExposure: 1.4,
      recentMomentum: 2.1,
      preSilencePlays: 2,
    },
    {
      trackId: "trk_2",
      plays: 4,
      firstPlayedAtMs: 1_710_000_000_000,
      lastPlayedAtMs: 1_760_000_000_000,
      daypartPlays: [0, 0, 0, 0, 0, 4, 0, 0],
      recentExposure: 0.4,
    },
    {
      trackId: "trk_3",
      plays: 6,
      firstPlayedAtMs: 1_720_000_000_000,
      lastPlayedAtMs: 1_775_000_000_000,
      daypartPlays: [0, 0, 1, 0, 0, 0, 5, 0],
      recentMomentum: 1.2,
    },
    {
      trackId: "trk_4",
      plays: 1,
      firstPlayedAtMs: 1_730_000_000_000,
      lastPlayedAtMs: 1_750_000_000_000,
      daypartPlays: [0, 0, 0, 0, 0, 0, 1, 0],
    },
  ],
  artists: [
    { artist: "Artist A", plays: 13, lastPlayedAtMs: 1_770_000_000_000, preSilencePlays: 2 },
    { artist: "Artist B", plays: 6, lastPlayedAtMs: 1_775_000_000_000 },
    { artist: "Artist C", plays: 1, lastPlayedAtMs: 1_750_000_000 },
  ],
  silenceOnsetByHour: Array.from({ length: 24 }, (_, h) =>
    h >= 22 || h <= 1 ? 1.5 : h === 13 ? 0.5 : 0,
  ),
  silenceGapWeight: 8,
  totalPreSilencePlays: 3,
};

function makeEvent(overrides: Record<string, unknown>) {
  return {
    eventId: "ev_x",
    trackId: "trk_1",
    title: "One",
    artist: "Artist A",
    album: "Album A",
    durationMs: 200_000,
    startedAtMs: 1_780_000_000_000,
    endedAtMs: 1_780_000_190_000,
    tzOffsetMin: 420,
    playedMs: 190_000,
    endedPositionMs: 190_000,
    completionRatio: 0.95,
    songZone: "ending",
    audioFlow: "verse",
    outcome: "completed",
    skipSource: "none",
    playTrigger: "auto_shuffle",
    platform: "mobile",
    queueLength: 30,
    queueIndex: 2,
    sessionSkipStreak: 0,
    sessionTrackIndex: 2,
    inactivityGapMs: 0,
    volumeArtifactCount: 0,
    ...overrides,
  } as any;
}

const EVENTS = [
  makeEvent({
    eventId: "ev_1",
    trackId: "trk_1",
    startedAtMs: 1_780_000_000_000,
    endedAtMs: 1_780_000_190_000,
    outcome: "completed",
    playTrigger: "manual_pick",
    platform: "web",
    volumeDelta: 0.08,
    volumeDeltaOpening: 0.02,
    volumeDeltaClimax: 0.06,
    volumeFluctuation: 0.1,
    audioMuseAffinity: 0.6,
  }),
  makeEvent({
    eventId: "ev_2",
    trackId: "trk_2",
    startedAtMs: 1_780_001_000_000,
    endedAtMs: 1_780_001_040_000,
    endedPositionMs: 40_000,
    playedMs: 40_000,
    completionRatio: 0.22,
    songZone: "opening",
    audioFlow: "intro",
    outcome: "skipped",
    skipSource: "in_app",
    playTrigger: "auto_shuffle",
    platform: "mobile",
    sessionSkipStreak: 1,
  }),
  makeEvent({
    eventId: "ev_3",
    trackId: "trk_1",
    startedAtMs: 1_780_002_000_000,
    endedAtMs: 1_780_002_050_000,
    endedPositionMs: 50_000,
    playedMs: 50_000,
    completionRatio: 0.25,
    songZone: "opening",
    audioFlow: "intro",
    outcome: "skipped",
    skipSource: "notification",
    playTrigger: "auto_shuffle",
    platform: "mobile",
    sessionSkipStreak: 2,
  }),
  makeEvent({
    eventId: "ev_4",
    trackId: "trk_3",
    startedAtMs: 1_780_003_000_000,
    endedAtMs: 1_780_003_230_000,
    endedPositionMs: 230_000,
    playedMs: 230_000,
    completionRatio: 0.96,
    songZone: "ending",
    audioFlow: "outro",
    outcome: "interrupted",
    playTrigger: "auto_shuffle",
    platform: "desktop",
    artist: "Artist B",
    album: "Album C",
    title: "Three",
    durationMs: 240_000,
  }),
  makeEvent({
    eventId: "ev_5",
    trackId: "trk_4",
    startedAtMs: 1_780_004_000_000,
    endedAtMs: 1_780_004_080_000,
    endedPositionMs: 80_000,
    playedMs: 80_000,
    completionRatio: 0.53,
    songZone: "early",
    audioFlow: "verse",
    outcome: "skipped",
    skipSource: "auto",
    playTrigger: "auto_shuffle",
    platform: "web",
    artist: "Artist C",
    album: "Album D",
    title: "Four",
    durationMs: 150_000,
  }),
  makeEvent({
    eventId: "ev_6",
    trackId: "trk_5",
    startedAtMs: 1_780_005_000_000,
    endedAtMs: 1_780_005_200_000,
    endedPositionMs: 200_000,
    playedMs: 200_000,
    completionRatio: 0.95,
    songZone: "ending",
    audioFlow: "climax",
    outcome: "completed",
    playTrigger: "manual_search",
    platform: "desktop",
    artist: "Artist B",
    album: "Album C",
    title: "Five",
    durationMs: 210_000,
    volumeDelta: -0.04,
    volumeDeltaClimax: -0.05,
  }),
  makeEvent({
    eventId: "ev_7",
    trackId: "trk_2",
    startedAtMs: 1_780_006_000_000,
    endedAtMs: 1_780_006_170_000,
    endedPositionMs: 170_000,
    playedMs: 170_000,
    completionRatio: 0.94,
    songZone: "late",
    audioFlow: "chorus",
    outcome: "switched",
    skipSource: "lockscreen",
    playTrigger: "auto_shuffle",
    platform: "mobile",
    artist: "Artist A",
    album: "Album B",
    title: "Two",
    durationMs: 180_000,
  }),
  makeEvent({
    eventId: "ev_8",
    trackId: "trk_1",
    startedAtMs: 1_780_010_000_000,
    endedAtMs: 1_780_010_100_000,
    endedPositionMs: 100_000,
    playedMs: 100_000,
    completionRatio: 0.5,
    songZone: "early",
    audioFlow: "verse",
    outcome: "skipped",
    skipSource: "volume_key",
    playTrigger: "auto_shuffle",
    platform: "mobile",
    sessionSkipStreak: 1,
  }),
  makeEvent({
    eventId: "ev_9",
    trackId: "trk_6",
    startedAtMs: 1_780_011_000_000,
    endedAtMs: 1_780_011_190_000,
    endedPositionMs: 190_000,
    playedMs: 190_000,
    completionRatio: 0.97,
    songZone: "ending",
    audioFlow: "outro",
    outcome: "completed",
    playTrigger: "auto_shuffle",
    platform: "web",
    artist: "Artist D",
    album: "Album E",
    title: "Six",
    durationMs: 195_000,
    volumeDelta: 0.12,
    volumeFluctuation: 0.2,
  }),
];

const CONTEXT = {
  nowMs: 1_780_020_000_000,
  tzOffsetMin: 420,
  platform: "mobile" as const,
  sessionSkipStreak: 1,
  sessionTrackIndex: 3,
  queueLength: 30,
  previousArtist: "Artist B",
  previousAlbum: "Artist B\0Album C",
  favoriteIds: new Set<TrackId>(["trk_1" as TrackId]),
  favoriteAddedAtMs: new Map<TrackId, number>([["trk_1" as TrackId, 1_779_000_000_000]]),
  tasteAffinities: new Map<string, number>([["trk_5", 0.7]]),
};

function denseCounter(counter: any) {
  return {
    plays: counter?.plays ?? 0,
    skips: counter?.skips ?? 0,
    priorPlays: counter?.priorPlays ?? 0,
  };
}

function denseTrack(ts: any) {
  return {
    plays: ts.plays,
    priorPlays: ts.priorPlays,
    skips: ts.skips,
    fatigueSkips: ts.fatigueSkips,
    dislikeSkips: ts.dislikeSkips,
    consecutiveSkips: ts.consecutiveSkips,
    lastFatigueSkipAtMs: ts.lastFatigueSkipAtMs,
    fatigueCooldownUntilMs: ts.fatigueCooldownUntilMs,
    fatigueCooldownTauMs: ts.fatigueCooldownTauMs,
    completed: ts.completed,
    lastCompletedAtMs: ts.lastCompletedAtMs,
    completionSum: ts.completionSum,
    manualPlays: ts.manualPlays,
    autoPlays: ts.autoPlays,
    autoSkips: ts.autoSkips,
    lastPlayedAtMs: ts.lastPlayedAtMs,
    recentExposure: ts.recentExposure,
    recentMomentum: ts.recentMomentum,
    preSilencePlays: ts.preSilencePlays,
    zoneSkips: Object.fromEntries(SONG_ZONES.map((zone) => [zone, ts.zoneSkips?.[zone] ?? 0])),
    flowSkips: Object.fromEntries(AUDIO_FLOWS.map((flow) => [flow, ts.flowSkips?.[flow] ?? 0])),
    skipRatioSum: ts.skipRatioSum,
    platformStats: Object.fromEntries(
      PLATFORMS.map((platform) => [platform, denseCounter(ts.platformStats?.[platform])]),
    ),
    daypartStats: Object.fromEntries(
      DAYPARTS.map((daypart) => [daypart, denseCounter(ts.daypartStats?.[daypart])]),
    ),
    volDeltaSum: ts.volDeltaSum,
    volOpeningSum: ts.volOpeningSum,
    volClimaxSum: ts.volClimaxSum,
    volFluctSum: ts.volFluctSum,
    volSamples: ts.volSamples,
  };
}

function denseEntity(entity: any) {
  return {
    plays: entity.plays,
    priorPlays: entity.priorPlays,
    skips: entity.skips,
    completionSum: entity.completionSum,
    preSilencePlays: entity.preSilencePlays,
    platformStats: Object.fromEntries(
      PLATFORMS.map((platform) => [platform, denseCounter(entity.platformStats?.[platform])]),
    ),
    zoneSkips: Object.fromEntries(SONG_ZONES.map((zone) => [zone, entity.zoneSkips?.[zone] ?? 0])),
    flowSkips: Object.fromEntries(AUDIO_FLOWS.map((flow) => [flow, entity.flowSkips?.[flow] ?? 0])),
    skipRatioSum: entity.skipRatioSum,
  };
}

function buildParitySnapshot() {
  const model = createPlaybackMlSuite();
  hydratePlaybackMlPriors(model, PRIORS as any);
  let prevArtist: string | null = null;
  let prevAlbum: string | null = null;
  for (const event of EVENTS) {
    observePlaybackTelemetry(model, event, {
      isFavorite: event.trackId === "trk_1",
      favoriteAddedAtMs: event.trackId === "trk_1" ? 1_779_000_000_000 : undefined,
      previousArtist: prevArtist,
      previousAlbum: prevAlbum,
    });
    prevArtist = event.artist;
    prevAlbum = `${event.artist}\0${event.album}`;
  }

  return {
    weights: extractFederatedWeights(model),
    scalars: {
      totalEvents: model.totalEvents,
      totalSkips: model.totalSkips,
      totalCompleted: model.totalCompleted,
      totalPlaytimeMs: model.totalPlaytimeMs,
      manualPlays: model.manualPlays,
      manualSkips: model.manualSkips,
      autoPlays: model.autoPlays,
      autoSkips: model.autoSkips,
      globalSkipRatioSum: model.globalSkipRatioSum,
      priorsTotalPlays: model.priorsTotalPlays,
      priorsLatestPlayAtMs: model.priorsLatestPlayAtMs,
      lastObservedEventAtMs: model.lastObservedEventAtMs,
      lastObservedTzOffsetMin: model.lastObservedTzOffsetMin,
      silenceGapWeight: model.silenceGapWeight,
      totalPreSilencePlays: model.totalPreSilencePlays,
      volDeltaSum: model.volDeltaSum,
      volOpeningSum: model.volOpeningSum,
      volClimaxSum: model.volClimaxSum,
      volFluctSum: model.volFluctSum,
      volSamples: model.volSamples,
      volArtifacts: model.volArtifacts,
      evalCount: model.evalCount,
      evalCorrect: model.evalCorrect,
      evalBrierSum: model.evalBrierSum,
      shuffleEvalCount: model.shuffleEvalCount,
      shuffleMaeSum: model.shuffleMaeSum,
      suggestionEvalCount: model.suggestionEvalCount,
      suggestionEvalCorrect: model.suggestionEvalCorrect,
    },
    modelStats: {
      platformStats: Object.fromEntries(
        PLATFORMS.map((platform) => [
          platform,
          denseCounter((model as any).platformStats[platform]),
        ]),
      ),
      daypartStats: Object.fromEntries(
        DAYPARTS.map((daypart) => [daypart, denseCounter((model as any).daypartStats[daypart])]),
      ),
      dayOfWeekStats: (model as any).dayOfWeekStats.map(denseCounter),
      quarterStats: (model as any).quarterStats.map(denseCounter),
      globalZoneSkips: Object.fromEntries(
        SONG_ZONES.map((zone) => [zone, (model as any).globalZoneSkips[zone]]),
      ),
      globalFlowSkips: Object.fromEntries(
        AUDIO_FLOWS.map((flow) => [flow, (model as any).globalFlowSkips[flow]]),
      ),
      globalSkipSourceCounts: { ...(model as any).globalSkipSourceCounts },
      silenceOnsetByHour: Array.from((model as any).silenceOnsetByHour),
    },
    trackStats: [...model.trackStats.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, value]) => [key, denseTrack(value)]),
    artistStats: [...model.artistStats.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, value]) => [key, denseEntity(value)]),
    albumStats: [...model.albumStats.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, value]) => [key, denseEntity(value)]),
    predictions: TRACKS.map((track) => ({
      id: track.id,
      pred: predictTrackSkip(model, track as any, CONTEXT),
    })),
    shuffle: (() => {
      const result = scoreTracksForSmartShuffle(model, TRACKS as any, CONTEXT);
      return {
        skip: [...result.skipScoreByTrackId.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
        shuffle: [...result.shuffleScoreByTrackId.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
        taste: [...result.tasteBoostByTrackId.entries()].sort(([a], [b]) => (a < b ? -1 : 1)),
      };
    })(),
    suggestions: suggestTracksForContext(model, TRACKS as any, CONTEXT, { limit: 6 }).map(
      (suggestion) => ({
        id: suggestion.track.id,
        score: suggestion.score,
        suggestionScore: suggestion.suggestionScore,
        shuffleScore: suggestion.shuffleScore,
        skipProbability: suggestion.skipProbability,
        confidence: suggestion.confidence,
        tag: suggestion.tag,
        reasons: suggestion.reasons,
      }),
    ),
    report: buildSkipFrequencyReport(model, CONTEXT),
  };
}

function snapshotHash(value: string): string {
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}:${value.length}`;
}

describe("PlaybackMlSuite bit-identical parity and sparse bucket invariants", () => {
  it("matches the pre-optimization golden snapshot bit-for-bit", () => {
    const snapshot = buildParitySnapshot();
    const serialized = JSON.stringify(snapshot);
    // Bit-identical to the pre-optimization implementation on both JSC (Bun) and V8 (Node).
    const expectedHash = "Bun" in globalThis ? "6581d70211bf6f1f:22387" : "5a720e5dff0c8c23:22389";
    expect(snapshotHash(serialized)).toBe(expectedHash);

    expect(snapshot.weights.skipBias).toBe(-0.2934374858528289);
    expect(snapshot.weights.shuffleBias).toBe(0.21469716395475524);
    expect(snapshot.weights.suggestionBias).toBe(-0.086286688381365);
    expect(snapshot.weights.skipWeights.slice(0, 4)).toEqual([
      0, 1.3267854412498126, 1.1232142192888035, 0.7462336186507172,
    ]);
    const expectedPredictions = [
      ["trk_1", 0.6258738397708393],
      ["trk_2", 0.6299102549001006],
      ["trk_3", 0.04484297916464869],
      ["trk_4", 0.41375555963361393],
      ["trk_5", 0.1199814563907352],
      ["trk_6", 0.192825622210011],
    ] as const;
    expect(snapshot.predictions.map((entry) => entry.id)).toEqual(
      expectedPredictions.map(([id]) => id),
    );
    for (const [index, [, expectedProb]] of expectedPredictions.entries()) {
      expect(snapshot.predictions[index]?.pred.skipProbability).toBeCloseTo(expectedProb, 15);
    }
    expect(snapshot.suggestions.map((entry) => [entry.id, entry.score, entry.tag])).toEqual([
      ["trk_5", 0.7750681102157035, "Matches vibe"],
      ["trk_3", 0.6439940147942933, "High completion"],
      ["trk_6", 0.5740441495356408, "Morning fit"],
      ["trk_4", 0.47475333177214435, "Morning fit"],
      ["trk_1", 0.3772381147788021, "In heavy rotation"],
      ["trk_2", 0.17617982294517925, "Morning fit"],
    ]);
  });

  it("lazily allocates sparse per-track/entity buckets and hydrates only non-zero dayparts", () => {
    const model = createPlaybackMlSuite();
    hydratePlaybackMlPriors(model, {
      ...PRIORS,
      tracks: [
        {
          trackId: "trk_sparse",
          plays: 5,
          firstPlayedAtMs: 1_700_000_000_000,
          lastPlayedAtMs: 1_770_000_000_000,
          daypartPlays: [0, 0, 0, 0, 0, 5, 0, 0],
        },
      ],
      artists: [],
    } as any);
    const hydrated = model.trackStats.get("trk_sparse")!;
    expect(hydrated.zoneSkips).toBeUndefined();
    expect(hydrated.flowSkips).toBeUndefined();
    expect(hydrated.platformStats).toBeUndefined();
    expect(Object.keys(hydrated.daypartStats ?? {})).toEqual(["afternoon"]);
    expect(hydrated.daypartStats?.afternoon).toEqual({ plays: 5, skips: 0, priorPlays: 5 });

    const completed = makeEvent({
      eventId: "ev_lazy_completed",
      trackId: "trk_lazy",
      artist: "Lazy Artist",
      album: "Lazy Album",
      outcome: "completed",
      platform: "desktop",
    });
    observePlaybackTelemetry(model, completed);
    const lazyTrack = model.trackStats.get("trk_lazy")!;
    expect(lazyTrack.zoneSkips).toBeUndefined();
    expect(lazyTrack.flowSkips).toBeUndefined();
    expect(Object.keys(lazyTrack.platformStats ?? {})).toEqual(["desktop"]);
    expect(Object.keys(lazyTrack.daypartStats ?? {})).toHaveLength(1);
    const lazyArtist = model.artistStats.get("lazy artist")!;
    expect(lazyArtist.zoneSkips).toBeUndefined();
    expect(lazyArtist.flowSkips).toBeUndefined();
    expect(Object.keys(lazyArtist.platformStats ?? {})).toEqual(["desktop"]);

    observePlaybackTelemetry(
      model,
      makeEvent({
        eventId: "ev_lazy_skip",
        trackId: "trk_lazy",
        artist: "Lazy Artist",
        album: "Lazy Album",
        outcome: "skipped",
        songZone: "early",
        audioFlow: "chorus",
        platform: "desktop",
        skipSource: "in_app",
      }),
    );
    expect(lazyTrack.zoneSkips).toEqual({ early: 1 });
    expect(lazyTrack.flowSkips).toEqual({ chorus: 1 });
    expect(lazyArtist.zoneSkips).toEqual({ early: 1 });
    expect(lazyArtist.flowSkips).toEqual({ chorus: 1 });
  });

  it("skips unused feature vectors on interrupted and auto-skip events without changing updates", () => {
    const model = createPlaybackMlSuite();
    observePlaybackTelemetry(
      model,
      makeEvent({ eventId: "ev_seed", outcome: "completed", trackId: "trk_seed" }),
    );
    const beforeWeights = extractFederatedWeights(model);
    const beforePending = model.pendingFederatedSamples;

    observePlaybackTelemetry(
      model,
      makeEvent({
        eventId: "ev_interrupted",
        trackId: "trk_int",
        outcome: "interrupted",
        title: "Interrupted",
        artist: "Int Artist",
        album: "Int Album",
      }),
    );
    expect(extractFederatedWeights(model).skipWeights).toEqual(beforeWeights.skipWeights);
    expect(extractFederatedWeights(model).skipBias).toBe(beforeWeights.skipBias);
    expect(model.pendingFederatedSamples).toBe(beforePending + 1);
    expect(extractFederatedWeights(model).shuffleWeights).not.toEqual(beforeWeights.shuffleWeights);
    expect(extractFederatedWeights(model).suggestionWeights).not.toEqual(
      beforeWeights.suggestionWeights,
    );

    const beforeAutoWeights = extractFederatedWeights(model);
    const beforeAutoPending = model.pendingFederatedSamples;
    observePlaybackTelemetry(
      model,
      makeEvent({
        eventId: "ev_auto_skip",
        trackId: "trk_auto",
        outcome: "skipped",
        skipSource: "auto",
        songZone: "opening",
        audioFlow: "intro",
      }),
    );
    expect(extractFederatedWeights(model)).toEqual(beforeAutoWeights);
    expect(model.pendingFederatedSamples).toBe(beforeAutoPending);
    expect(model.trackStats.get("trk_auto")?.plays).toBe(1);
    expect(model.trackStats.get("trk_auto")?.zoneSkips).toEqual({ opening: 1 });
  });

  it("recomputes normalized artist and album keys when track strings mutate", () => {
    const model = createPlaybackMlSuite();
    observePlaybackTelemetry(
      model,
      makeEvent({
        eventId: "ev_artist_a",
        trackId: "trk_train",
        artist: "Artist A",
        album: "Album A",
        outcome: "skipped",
        skipSource: "in_app",
        completionRatio: 0.1,
      }),
    );
    const track = {
      id: "trk_mut" as any,
      title: "Mutable",
      artist: "Artist A",
      album: "Album A",
      durationMs: 200_000,
    };
    const baseline = predictTrackSkip(model, track, CONTEXT).skipProbability;
    expect(predictTrackSkip(model, track, CONTEXT).skipProbability).toBe(baseline);

    track.artist = "Artist Unknown";
    track.album = "Album Unknown";
    const mutated = predictTrackSkip(model, track, CONTEXT).skipProbability;
    expect(mutated).not.toBe(baseline);

    track.artist = "Artist A";
    track.album = "Album A";
    expect(predictTrackSkip(model, track, CONTEXT).skipProbability).toBe(baseline);
  });
});

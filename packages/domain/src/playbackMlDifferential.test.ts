import type { PlaybackTelemetryEvent, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  createPlaybackMlSuite,
  fitPlaybackMlSuite,
  observePlaybackTelemetry,
  scoreTracksForShuffleVectors,
  scoreTracksForSmartShuffle,
  suggestTracksForContext,
  type PlaybackMlSuite,
  type SkipModelContext,
} from "./playbackMl.ts";
import {
  referenceScoreTracksForSmartShuffle,
  referenceScoreTracksForSuggestions,
} from "./playbackMlReference.testkit.ts";

const NOW_MS = Date.UTC(2026, 6, 15, 18, 0, 0);
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

interface DifferentialTrack {
  readonly id: TrackId;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly updatedAtMs: number;
  readonly isFavorite?: boolean;
  readonly favoriteAddedAtMs?: number;
  readonly audioMuseAffinity?: number;
}

const PLATFORM_POOL = ["web", "desktop", "mobile"] as const;
const OUTCOME_POOL = ["completed", "skipped", "interrupted"] as const;
const SKIP_SOURCE_POOL = ["in_app", "notification", "volume_key", "unknown"] as const;
const ZONE_POOL = ["opening", "early", "middle", "late", "ending"] as const;
const FLOW_POOL = ["intro", "verse", "chorus", "climax", "outro"] as const;

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

function pick<T>(rng: () => number, values: ReadonlyArray<T>): T {
  return values[Math.floor(rng() * values.length) % values.length]!;
}

function buildCatalog(scenario: number, rng: () => number) {
  const artistPool = Array.from({ length: 5 }, (_, i) => `Differential Artist ${scenario}-${i}`);
  const albumPool = Array.from({ length: 7 }, (_, i) => `Differential Album ${scenario}-${i}`);
  const sourceTracks: Array<DifferentialTrack> = Array.from({ length: 18 }, (_, i) => ({
    id: `trk_diff_${scenario}_${i}` as TrackId,
    title: `Differential Song ${scenario}-${i}`,
    artist: pick(rng, artistPool),
    album: pick(rng, albumPool),
    durationMs: 150_000 + Math.floor(rng() * 90_000),
    updatedAtMs: NOW_MS - Math.floor(rng() * 40) * DAY_MS,
  }));
  const events: Array<PlaybackTelemetryEvent> = [];
  const eventCount = 18 + Math.floor(rng() * 20);
  for (let i = 0; i < eventCount; i += 1) {
    const track = pick(rng, sourceTracks);
    const outcome = pick(rng, OUTCOME_POOL);
    const skipped = outcome === "skipped";
    const completionRatio = skipped
      ? 0.05 + rng() * 0.5
      : outcome === "completed"
        ? 0.75 + rng() * 0.25
        : 0.2 + rng() * 0.65;
    const endedAtMs = NOW_MS - (eventCount - i) * (10 + Math.floor(rng() * 30)) * 60_000;
    const durationMs = track.durationMs;
    const endedPositionMs = Math.round(durationMs * completionRatio);
    const base = {
      eventId: `diff_ev_${scenario}_${i}`,
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationMs,
      startedAtMs: endedAtMs - Math.round(durationMs * completionRatio),
      endedAtMs,
      tzOffsetMin: pick(rng, [-300, 0, 420, 540]),
      playedMs: endedPositionMs,
      endedPositionMs,
      completionRatio,
      songZone: pick(rng, ZONE_POOL),
      audioFlow: pick(rng, FLOW_POOL),
      outcome,
      skipSource: skipped ? pick(rng, SKIP_SOURCE_POOL) : "none",
      playTrigger: pick(rng, ["manual_pick", "auto_shuffle", "auto_tiered_shuffle"] as const),
      platform: pick(rng, PLATFORM_POOL),
      queueLength: 5 + Math.floor(rng() * 60),
      queueIndex: Math.floor(rng() * 10),
      sessionSkipStreak: Math.floor(rng() * 4),
      sessionTrackIndex: Math.floor(rng() * 20),
      inactivityGapMs: Math.floor(rng() * 4 * HOUR_MS),
      volumeArtifactCount: Math.floor(rng() * 2),
      ...(rng() < 0.5
        ? {
            volumeDelta: Math.round((rng() * 0.4 - 0.1) * 100) / 100,
            volumeDeltaOpening: Math.round((rng() * 0.2 - 0.05) * 100) / 100,
            volumeDeltaClimax: Math.round((rng() * 0.3 - 0.05) * 100) / 100,
            volumeFluctuation: Math.round(rng() * 0.3 * 100) / 100,
          }
        : {}),
      ...(rng() < 0.3 ? { audioMuseAffinity: Math.round(rng() * 100) / 100 } : {}),
    } satisfies PlaybackTelemetryEvent;
    events.push(base);
  }

  const scoringTracks: Array<DifferentialTrack> = [];
  const knownTracks = sourceTracks.slice(0, 6);
  for (const track of knownTracks) {
    scoringTracks.push({
      ...track,
      ...(rng() < 0.3
        ? { isFavorite: true, favoriteAddedAtMs: NOW_MS - Math.floor(rng() * 30) * DAY_MS }
        : {}),
    });
  }
  for (let i = 0; i < 4; i += 1) {
    const artist = pick(rng, artistPool);
    const album = pick(rng, albumPool);
    scoringTracks.push({
      id: `trk_diff_unstatted_${scenario}_${i}` as TrackId,
      title: `Unstatted Song ${scenario}-${i}`,
      artist,
      album,
      durationMs: 160_000 + Math.floor(rng() * 80_000),
      updatedAtMs: NOW_MS - Math.floor(rng() * 200) * DAY_MS,
      ...(rng() < 0.4 ? { audioMuseAffinity: Math.round(rng() * 100) / 100 } : {}),
    });
  }
  for (let i = 0; i < 3; i += 1) {
    scoringTracks.push({
      id: `trk_diff_unique_${scenario}_${i}` as TrackId,
      title: `Unique Song ${scenario}-${i}`,
      artist: `Unique Artist ${scenario}-${i}`,
      album: `Unique Album ${scenario}-${i}`,
      durationMs: 140_000 + Math.floor(rng() * 100_000),
      updatedAtMs: NOW_MS - Math.floor(rng() * 400) * DAY_MS,
    });
  }
  for (let i = scoringTracks.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = scoringTracks[i]!;
    scoringTracks[i] = scoringTracks[j]!;
    scoringTracks[j] = tmp;
  }

  const favoriteIds = new Set<TrackId>();
  const favoriteAddedAtMs = new Map<TrackId, number>();
  for (const track of scoringTracks) {
    if (track.isFavorite) {
      favoriteIds.add(track.id);
      favoriteAddedAtMs.set(track.id, NOW_MS - Math.floor(rng() * 120) * DAY_MS);
    } else if (rng() < 0.15) {
      favoriteIds.add(track.id);
      favoriteAddedAtMs.set(track.id, NOW_MS - Math.floor(rng() * 120) * DAY_MS);
    }
  }
  const tasteAffinities = new Map<string, number>();
  for (const track of scoringTracks) {
    if (rng() < 0.25) {
      tasteAffinities.set(String(track.id), Math.round(rng() * 100) / 100);
    }
  }

  const context: SkipModelContext = {
    nowMs: NOW_MS + Math.floor(rng() * 60_000),
    tzOffsetMin: pick(rng, [-300, 0, 420, 540]),
    platform: pick(rng, PLATFORM_POOL),
    sessionSkipStreak: Math.floor(rng() * 4),
    sessionTrackIndex: Math.floor(rng() * 20),
    queueLength: 5 + Math.floor(rng() * 70),
    ...(rng() < 0.6
      ? {
          previousArtist: pick(rng, artistPool),
          previousAlbum: `${pick(rng, artistPool)}\0${pick(rng, albumPool)}`,
        }
      : {}),
    ...(favoriteIds.size > 0 ? { favoriteIds, favoriteAddedAtMs } : {}),
    ...(tasteAffinities.size > 0 ? { tasteAffinities } : {}),
  };

  return { events, tracks: scoringTracks, context, favoriteIds, favoriteAddedAtMs };
}

function assertScenarioParity(
  model: PlaybackMlSuite,
  tracks: ReadonlyArray<DifferentialTrack>,
  context: SkipModelContext,
) {
  const referenceMaps = referenceScoreTracksForSmartShuffle(model, tracks, context);
  const vectors = scoreTracksForShuffleVectors(model, tracks, context);
  const maps = scoreTracksForSmartShuffle(model, tracks, context);

  expect(vectors.sourceTracks).toBe(tracks);
  expect(vectors.trackCount).toBe(tracks.length);
  if (referenceMaps.skipScoreByTrackId.size === 0) {
    expect(vectors.skipScores).toHaveLength(0);
    expect(vectors.shuffleScores).toHaveLength(0);
    expect(vectors.tasteBoosts).toHaveLength(0);
    expect(maps.skipScoreByTrackId.size).toBe(0);
    expect(maps.shuffleScoreByTrackId.size).toBe(0);
    expect(maps.tasteBoostByTrackId.size).toBe(0);
  } else {
    expect(vectors.skipScores).toHaveLength(tracks.length);
    expect(vectors.shuffleScores).toHaveLength(tracks.length);
    expect(vectors.tasteBoosts).toHaveLength(tracks.length);
    for (let i = 0; i < tracks.length; i += 1) {
      const trackId = tracks[i]!.id;
      const refSkip = referenceMaps.skipScoreByTrackId.get(trackId);
      const refShuffle = referenceMaps.shuffleScoreByTrackId.get(trackId);
      const refTaste = referenceMaps.tasteBoostByTrackId.get(trackId);
      expect(refSkip).toBeDefined();
      expect(refShuffle).toBeDefined();
      expect(refTaste).toBeDefined();
      expect(vectors.skipScores[i]).toBe(refSkip);
      expect(vectors.shuffleScores[i]).toBe(refShuffle);
      expect(vectors.tasteBoosts[i]).toBe(refTaste);
      expect(maps.skipScoreByTrackId.get(trackId)).toBe(refSkip);
      expect(maps.shuffleScoreByTrackId.get(trackId)).toBe(refShuffle);
      expect(maps.tasteBoostByTrackId.get(trackId)).toBe(refTaste);
    }
  }

  const referenceSuggestions = referenceScoreTracksForSuggestions(model, tracks, context);
  const actualSuggestions = suggestTracksForContext(model, tracks, context, {
    limit: Math.max(1, tracks.length),
    maxPerArtist: Math.max(1, tracks.length),
  });
  expect(actualSuggestions.length).toBe(referenceSuggestions.length);
  for (let i = 0; i < referenceSuggestions.length; i += 1) {
    const expected = referenceSuggestions[i]!;
    const actual = actualSuggestions[i]!;
    expect(actual.track.id).toBe(expected.id);
    expect(actual.score).toBe(expected.score);
    expect(actual.suggestionScore).toBe(expected.suggestionScore);
    expect(actual.shuffleScore).toBe(expected.shuffleScore);
    expect(actual.skipProbability).toBe(expected.skipProbability);
    expect(actual.confidence).toBe(expected.confidence);
  }
}

describe("Playback ML randomized differential parity", () => {
  it("matches reference scoring for statted, unstatted, refit, and empty catalogs", () => {
    const rng = makeRng(0x146c0ffee);
    for (let scenario = 0; scenario < 14; scenario += 1) {
      const fixture = buildCatalog(scenario, rng);
      let model: PlaybackMlSuite;
      if (scenario === 0) {
        model = createPlaybackMlSuite();
        assertScenarioParity(model, fixture.tracks, {
          nowMs: fixture.context.nowMs,
          tzOffsetMin: fixture.context.tzOffsetMin,
          platform: fixture.context.platform,
        });
      } else if (scenario === 1) {
        model = createPlaybackMlSuite();
        assertScenarioParity(model, fixture.tracks, fixture.context);
      } else if (scenario % 3 === 0) {
        model = fitPlaybackMlSuite(fixture.events, {
          favoriteIds: fixture.favoriteIds,
          favoriteAddedAtMs: fixture.favoriteAddedAtMs,
        });
      } else {
        model = createPlaybackMlSuite();
        for (const event of fixture.events) {
          if (event.trackId === undefined) {
            observePlaybackTelemetry(model, event);
            continue;
          }
          observePlaybackTelemetry(model, event, {
            isFavorite: fixture.favoriteIds.has(event.trackId),
            favoriteAddedAtMs: fixture.favoriteAddedAtMs.get(event.trackId),
          });
        }
      }

      if (scenario !== 0) {
        assertScenarioParity(model, fixture.tracks, fixture.context);
      }

      // Re-score the same track objects through an empty catalog and through a
      // refit model to exercise cache invalidation and entity index rebuilds.
      assertScenarioParity(model, [], fixture.context);
      const refitFixture = buildCatalog(scenario + 100, rng);
      const refitModel = fitPlaybackMlSuite(refitFixture.events, {
        favoriteIds: refitFixture.favoriteIds,
        favoriteAddedAtMs: refitFixture.favoriteAddedAtMs,
      });
      assertScenarioParity(refitModel, fixture.tracks, fixture.context);
    }
  });
});

import type { PlaybackTelemetryEvent, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  createPlaybackMlSuite,
  observePlaybackTelemetry,
  scoreTracksForShuffleVectors,
  scoreTracksForSmartShuffle,
  suggestTracksForContext,
} from "./playbackMl.ts";
import { applyTieredShuffle, DEFAULT_SHUFFLE_CONFIG } from "./shuffle.ts";

const NOW_MS = Date.UTC(2026, 6, 15, 18, 0, 0);

function buildFixture(trackCount: number, stattedCount: number) {
  const model = createPlaybackMlSuite();
  const tracks = new Array<{
    id: TrackId;
    title: string;
    artist: string;
    album: string;
    durationMs: number;
    updatedAtMs: number;
  }>(trackCount);
  for (let i = 0; i < trackCount; i += 1) {
    tracks[i] = {
      id: `trk_perf_${i}` as TrackId,
      title: `Song ${i}`,
      artist: `Artist ${i % 2000}`,
      album: `Album ${i % 5000}`,
      durationMs: 150_000 + (i % 7) * 15_000,
      updatedAtMs: NOW_MS - (i % 30) * 86_400_000,
    };
  }
  const baseMs = Date.UTC(2026, 6, 15, 12, 0, 0);
  for (let i = 0; i < stattedCount; i += 1) {
    const track = tracks[i]!;
    const skipped = i % 3 === 0;
    const endedAtMs = baseMs - (stattedCount - i) * 60_000;
    const playedMs = skipped ? 20_000 : track.durationMs - 5_000;
    const event: PlaybackTelemetryEvent = {
      eventId: `perf_ev_${i}`,
      trackId: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationMs: track.durationMs,
      startedAtMs: endedAtMs - playedMs,
      endedAtMs,
      tzOffsetMin: 0,
      playedMs,
      endedPositionMs: playedMs,
      completionRatio: playedMs / track.durationMs,
      songZone: skipped ? "opening" : "ending",
      audioFlow: skipped ? "intro" : "chorus",
      outcome: skipped ? "skipped" : "completed",
      skipSource: skipped ? "in_app" : "none",
      playTrigger: i % 2 === 0 ? "manual_pick" : "auto_shuffle",
      platform: "mobile",
      queueLength: 30,
      queueIndex: i % 30,
      sessionSkipStreak: 0,
      sessionTrackIndex: i % 30,
      inactivityGapMs: 0,
      volumeArtifactCount: 0,
    };
    observePlaybackTelemetry(model, event);
  }
  return { model, tracks };
}

function assertFixtureParity(trackCount: number, stattedCount: number) {
  const { model, tracks } = buildFixture(trackCount, stattedCount);
  const favoriteIds = new Set<TrackId>([
    tracks[0]!.id,
    tracks[Math.floor(trackCount / 2)]!.id,
    tracks[trackCount - 1]!.id,
  ]);
  const favoriteAddedAtMs = new Map<TrackId, number>([
    [tracks[0]!.id, NOW_MS - 2 * 86_400_000],
    [tracks[Math.floor(trackCount / 2)]!.id, NOW_MS - 45 * 86_400_000],
    [tracks[trackCount - 1]!.id, NOW_MS - 400 * 86_400_000],
  ]);
  const context = {
    nowMs: NOW_MS,
    tzOffsetMin: 0,
    platform: "mobile" as const,
    queueLength: 30,
    previousArtist: "Artist 7",
    previousAlbum: "Artist 7\0Album 7",
    favoriteIds,
    favoriteAddedAtMs,
    tasteAffinities: new Map<string, number>([
      [`trk_perf_1`, 0.75],
      [`trk_perf_${trackCount - 2}`, 0.4],
    ]),
  };

  const maps = scoreTracksForSmartShuffle(model, tracks, context);
  const vectors = scoreTracksForShuffleVectors(model, tracks, context);
  expect(vectors.skipScores).toHaveLength(trackCount);
  expect(vectors.shuffleScores).toHaveLength(trackCount);
  expect(vectors.tasteBoosts).toHaveLength(trackCount);
  let maxDiff = 0;
  for (let i = 0; i < trackCount; i += 1) {
    const id = tracks[i]!.id;
    maxDiff = Math.max(
      maxDiff,
      Math.abs(vectors.skipScores[i]! - maps.skipScoreByTrackId.get(id)!),
      Math.abs(vectors.shuffleScores[i]! - maps.shuffleScoreByTrackId.get(id)!),
      Math.abs(vectors.tasteBoosts[i]! - maps.tasteBoostByTrackId.get(id)!),
    );
  }
  expect(maxDiff).toBeLessThanOrEqual(1e-12);

  const suggestions = suggestTracksForContext(model, tracks, context, { limit: 8 });
  expect(suggestions).toHaveLength(8);
  for (const suggestion of suggestions) {
    expect(Number.isFinite(suggestion.score)).toBe(true);
  }

  for (const config of [
    { ...DEFAULT_SHUFFLE_CONFIG, mode: "classic" as const },
    { ...DEFAULT_SHUFFLE_CONFIG, mode: "tiered" as const },
  ]) {
    const baseOptions = { config, favoriteIds, favoriteAddedAtMs, seed: 7, nowMs: NOW_MS };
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
    expect(vectorOrder.every((track, index) => track.id === mapOrder[index]!.id)).toBe(true);
  }
}

describe("Playback ML scoring catalog fixtures", () => {
  it("matches map and vector scoring and shuffle order on a 20k catalog", () => {
    assertFixtureParity(20_000, 3_000);
  });

  it("matches map and vector scoring and shuffle order on a 100k catalog", () => {
    assertFixtureParity(100_000, 15_000);
  });
});

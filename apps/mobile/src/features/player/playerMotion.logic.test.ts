import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  clampMiniSwipeOffset,
  computeCoverSize,
  computeMiniExpandProgress,
  computeProgressFraction,
  computeSheetMorphFrame,
  createGestureVelocityTracker,
  describeRepeatMode,
  formatClock,
  formatCodecBadge,
  resolveAdjacentMiniTracks,
  resolveAdjacentQueueTracks,
  resolveCoverHorizontalCommit,
  resolveCoverHorizontalOffset,
  resolveEffectiveArtworkStyle,
  resolveExpansionSettle,
  resolveLyricScrollIndex,
  resolveMiniHorizontalCommit,
  resolveMiniHorizontalOffset,
  resolveMiniPanAxis,
  resolveMiniSwipeAction,
  rubberBand,
} from "./playerMotion.logic.ts";

function makeTrack(id: string): Track {
  return {
    id: id as TrackId,
    title: `Song ${id}`,
    artist: "Artist",
    album: "Album",
    durationMs: 200_000,
    sizeBytes: 30_000_000,
    codec: "flac",
    bitDepth: 24,
    sampleRateHz: 96_000,
    hasLyrics: false,
    updatedAtMs: 1_000,
  };
}

describe("playerMotion.logic", () => {
  it("formats clocks safely for edge values", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(-500)).toBe("0:00");
    expect(formatClock(65_400)).toBe("1:05");
    expect(formatClock(3_661_000)).toBe("61:01");
  });

  it("computes clamped progress fraction", () => {
    expect(computeProgressFraction(50, 200)).toBe(0.25);
    expect(computeProgressFraction(300, 200)).toBe(1);
    expect(computeProgressFraction(10, 0)).toBe(0);
  });

  it("resolves horizontal skip and vertical expand swipe actions", () => {
    expect(resolveMiniSwipeAction(-80, 5, 0, 0)).toBe("next");
    expect(resolveMiniSwipeAction(80, -4, 0, 0)).toBe("previous");
    expect(resolveMiniSwipeAction(8, -50, 0, 0)).toBe("expand");
    expect(resolveMiniSwipeAction(-12, 4, -650, 0)).toBe("next");
    expect(resolveMiniSwipeAction(10, 8, 20, 10)).toBe("none");
  });

  it("applies OG exponential rubber-band curve symmetrically and bounds travel", () => {
    expect(rubberBand(0, 52)).toBe(0);
    expect(rubberBand(500, 52)).toBeLessThanOrEqual(52);
    expect(rubberBand(-500, 52)).toBeGreaterThanOrEqual(-52);
    expect(Math.abs(rubberBand(30, 52))).toBeCloseTo(Math.abs(rubberBand(-30, 52)), 6);
    expect(Math.abs(resolveMiniHorizontalOffset(-100, false, true))).toBeLessThanOrEqual(18);
    expect(Math.abs(resolveMiniHorizontalOffset(-100, true, true))).toBeGreaterThan(30);
    expect(clampMiniSwipeOffset(500)).toBeLessThanOrEqual(52);
  });

  it("commits mini player horizontal swipes matching OG thresholds", () => {
    expect(resolveMiniHorizontalCommit(-50, 0, true, true)).toBe("next");
    expect(resolveMiniHorizontalCommit(50, 0, true, true)).toBe("previous");
    expect(resolveMiniHorizontalCommit(-30, -700, true, true)).toBe("next");
    expect(resolveMiniHorizontalCommit(-50, 0, false, true)).toBe("none");
    expect(resolveMiniHorizontalCommit(-20, -700, true, true)).toBe("none");
  });

  it("computes expanded cover carousel offset, reveal, and continuous commit settleStart", () => {
    const swipe = resolveCoverHorizontalOffset(-100, 380, true, true);
    expect(swipe.stride).toBe(400);
    expect(swipe.offset).toBe(-100);
    expect(swipe.dir).toBe("next");
    expect(swipe.reveal).toBeCloseTo(0.25, 4);

    const blocked = resolveCoverHorizontalOffset(120, 380, true, false);
    expect(blocked.offset).toBeLessThanOrEqual(42);

    const commitNext = resolveCoverHorizontalCommit(-110, -200, 380, true, true);
    expect(commitNext.action).toBe("next");
    expect(commitNext.settleStart).toBe(290);

    const commitPrev = resolveCoverHorizontalCommit(110, 200, 380, true, true);
    expect(commitPrev.action).toBe("previous");
    expect(commitPrev.settleStart).toBe(-290);

    const rejected = resolveCoverHorizontalCommit(-40, -100, 380, true, true);
    expect(rejected.action).toBe("none");
  });

  it("resolves interactive expansion settle for effortless one-hand swipe up and down", () => {
    expect(resolveExpansionSettle(0.6, 0, false, -420, 700)).toEqual({
      open: true,
      openQueue: false,
    });
    // Upward flick from low progress with -vy >= 420 and dy < -16 opens
    expect(resolveExpansionSettle(0.18, -440, false, -20, 700)).toEqual({
      open: true,
      openQueue: false,
    });
    // Fast upward flick (-vy >= 560) opens regardless of tiny distance
    expect(resolveExpansionSettle(0.05, -580, false, -8, 700)).toEqual({
      open: true,
      openQueue: false,
    });
    // Progress >= 0.28 without strong downward reversal opens effortlessly
    expect(resolveExpansionSettle(0.3, 100, false, -210, 700)).toEqual({
      open: true,
      openQueue: false,
    });
    // Tiny bump with low velocity stays collapsed
    expect(resolveExpansionSettle(0.08, -200, false, -56, 700)).toEqual({
      open: false,
      openQueue: false,
    });
    // Reversing downward (vy >= 240) cancels mini player expansion
    expect(resolveExpansionSettle(0.55, 700, false, -385, 700)).toEqual({
      open: false,
      openQueue: false,
    });
    // Downward flick while expanded collapses (vy >= 420 && dy > 16)
    expect(resolveExpansionSettle(0.88, 440, true, 24, 700)).toEqual({
      open: false,
      openQueue: false,
    });
    // Fast downward flick while expanded collapses (vy >= 560)
    expect(resolveExpansionSettle(0.95, 580, true, 10, 700)).toEqual({
      open: false,
      openQueue: false,
    });
    // Progress <= 0.72 without strong upward reversal collapses effortlessly
    expect(resolveExpansionSettle(0.7, -100, true, 210, 700)).toEqual({
      open: false,
      openQueue: false,
    });
    // Strong upward reversal while still above 0 keeps expanded
    expect(resolveExpansionSettle(0.65, -300, true, 245, 700)).toEqual({
      open: true,
      openQueue: false,
    });
    expect(resolveExpansionSettle(1, -100, true, -80, 700)).toEqual({
      open: true,
      openQueue: true,
    });
    expect(resolveExpansionSettle(0.4, 0, true, 420, 700)).toEqual({
      open: false,
      openQueue: false,
    });
  });

  it("maps mini-player drag 1:1 to travel and computes staged sheet morph curves", () => {
    expect(resolveMiniPanAxis(-24, -20)).toBe("vertical");
    expect(resolveMiniPanAxis(24, -20)).toBe("vertical");
    expect(resolveMiniPanAxis(-40, -10)).toBe("horizontal");
    expect(resolveMiniPanAxis(-20, 10)).toBe("horizontal");
    expect(computeMiniExpandProgress(-205, 820)).toBeCloseTo(0.25, 4);
    expect(computeMiniExpandProgress(-100, 300)).toBeCloseTo(1 / 3, 4);

    const closed = computeSheetMorphFrame(0, 800);
    expect(closed.sheetTop).toBe(800);
    expect(closed.sheetCornerRadius).toBe(22);
    expect(closed.miniAlpha).toBe(1);
    expect(closed.contentAlpha).toBe(0);
    expect(closed.contentSlideY).toBe(24);

    const mid = computeSheetMorphFrame(0.5, 800);
    expect(mid.sheetTop).toBe(400);
    expect(mid.sheetCornerRadius).toBe(11);
    expect(mid.sheetAlpha).toBe(1);
    expect(mid.miniAlpha).toBe(0);
    expect(mid.contentAlpha).toBeCloseTo(0.5, 4);
    expect(mid.contentSlideY).toBeCloseTo(12, 4);

    const open = computeSheetMorphFrame(1, 800);
    expect(open.sheetTop).toBe(0);
    expect(open.sheetCornerRadius).toBe(0);
    expect(open.miniAlpha).toBe(0);
    expect(open.contentAlpha).toBe(1);
    expect(open.contentSlideY).toBe(0);
  });

  it("resolves normal, immersive, and deterministic per-track random artwork styles", () => {
    expect(resolveEffectiveArtworkStyle("normal", "track-1", 42)).toBe("normal");
    expect(resolveEffectiveArtworkStyle("immersive", "track-1", 42)).toBe("immersive");
    const first = resolveEffectiveArtworkStyle("random", "track-1", 12345);
    expect(resolveEffectiveArtworkStyle("random", "track-1", 12345)).toBe(first);
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) {
      seen.add(resolveEffectiveArtworkStyle("random", `track-${i}`, 12345));
    }
    expect(seen.has("normal")).toBe(true);
    expect(seen.has("immersive")).toBe(true);
  });

  it("tracks screen-space gesture velocity over a recent window", () => {
    const tracker = createGestureVelocityTracker(90);
    tracker.reset(0, 0, 100);
    tracker.push(0, -10, 120);
    tracker.push(0, -60, 170);
    // Samples span 70ms from (0, 0) to (0, -60) -> -857 dp/s
    const v = tracker.velocity(170);
    expect(v.vy).toBeLessThan(-800);
    expect(v.vx).toBeCloseTo(0, 4);

    // Samples older than the window are pruned
    tracker.push(0, -60, 300);
    expect(tracker.velocity(300).vy).toBe(0);
  });

  it("resolves adjacent queue tracks including repeat-all wraparound", () => {
    const queue = [makeTrack("a"), makeTrack("b"), makeTrack("c")];
    expect(resolveAdjacentQueueTracks(queue, 1, "off")).toEqual({
      prevTrack: queue[0],
      prevIndex: 0,
      nextTrack: queue[2],
      nextIndex: 2,
    });
    expect(resolveAdjacentQueueTracks(queue, 0, "off")).toEqual({
      prevTrack: null,
      prevIndex: null,
      nextTrack: queue[1],
      nextIndex: 1,
    });
    expect(resolveAdjacentQueueTracks(queue, 0, "all")).toEqual({
      prevTrack: queue[2],
      prevIndex: 2,
      nextTrack: queue[1],
      nextIndex: 1,
    });
    expect(resolveAdjacentQueueTracks(queue, 2, "all")).toEqual({
      prevTrack: queue[1],
      prevIndex: 1,
      nextTrack: queue[0],
      nextIndex: 0,
    });
  });

  it("resolves adjacent mini tracks with repeat-all wraparound and boundary nulls", () => {
    const queue = [makeTrack("a"), makeTrack("b"), makeTrack("c")];
    expect(resolveAdjacentMiniTracks(queue, 1, "off")).toEqual({
      prev: queue[0],
      next: queue[2],
    });
    expect(resolveAdjacentMiniTracks(queue, 0, "off")).toEqual({
      prev: null,
      next: queue[1],
    });
    expect(resolveAdjacentMiniTracks(queue, 2, "one")).toEqual({
      prev: queue[1],
      next: null,
    });
    expect(resolveAdjacentMiniTracks(queue, 0, "all")).toEqual({
      prev: queue[2],
      next: queue[1],
    });
    expect(resolveAdjacentMiniTracks(queue, 2, "all")).toEqual({
      prev: queue[1],
      next: queue[0],
    });
    expect(resolveAdjacentMiniTracks([queue[0]!], 0, "all")).toEqual({
      prev: null,
      next: null,
    });
    expect(resolveAdjacentMiniTracks([], 0, "all")).toEqual({
      prev: null,
      next: null,
    });
  });

  it("formats lossless codec metadata badges", () => {
    expect(formatCodecBadge(makeTrack("t1"))).toBe("FLAC · 24-bit · 96 kHz");
  });

  it("computes responsive cover sizes for compact and full-height screens", () => {
    expect(computeCoverSize(360, 640)).toBe(228);
    expect(computeCoverSize(412, 915)).toBe(384);
    expect(computeCoverSize(448, 998)).toBe(420);
    expect(computeCoverSize(320, 568)).toBe(168);
  });

  it("retains last started lyric line during inter-line gaps", () => {
    const lines = [{ startMs: 1_000 }, { startMs: 5_000 }, { startMs: 10_000 }];
    expect(resolveLyricScrollIndex(lines, 1, 6_000)).toBe(1);
    expect(resolveLyricScrollIndex(lines, -1, 4_200)).toBe(0);
    expect(resolveLyricScrollIndex(lines, -1, 500)).toBe(-1);
  });

  it("describes repeat modes clearly for accessibility", () => {
    expect(describeRepeatMode("off")).toBe("Repeat off");
    expect(describeRepeatMode("all")).toBe("Repeat all");
    expect(describeRepeatMode("one")).toBe("Repeat one");
  });
});

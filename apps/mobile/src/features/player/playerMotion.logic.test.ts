import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  clampMiniSwipeOffset,
  computeCoverSize,
  computeHeroTransform,
  computeMiniExpandProgress,
  computeProgressFraction,
  createGestureVelocityTracker,
  describeRepeatMode,
  formatClock,
  formatCodecBadge,
  resolveAdjacentQueueTracks,
  resolveCoverHorizontalCommit,
  resolveCoverHorizontalOffset,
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

  it("resolves interactive expansion settle and upward swipe to queue", () => {
    expect(resolveExpansionSettle(0.6, 0, false, -300)).toEqual({ open: true, openQueue: false });
    expect(resolveExpansionSettle(0.2, -700, false, -80)).toEqual({ open: true, openQueue: false });
    // Light one-hand upward flick on mini player expands with small progress
    expect(resolveExpansionSettle(0.08, -210, false, -26)).toEqual({
      open: true,
      openQueue: false,
    });
    // Short upward drag past 44dp without downward reversal expands
    expect(resolveExpansionSettle(0.11, -30, false, -48)).toEqual({
      open: true,
      openQueue: false,
    });
    // Reversing downward cancels mini player expansion
    expect(resolveExpansionSettle(0.25, 260, false, -90)).toEqual({
      open: false,
      openQueue: false,
    });
    expect(resolveExpansionSettle(0.8, 700, true, 90)).toEqual({ open: false, openQueue: false });
    expect(resolveExpansionSettle(1, -100, true, -80)).toEqual({ open: true, openQueue: true });
    expect(resolveExpansionSettle(0.4, 0, true, 350)).toEqual({ open: false, openQueue: false });
  });

  it("biases arcing one-hand upward mini-player drags toward vertical expand", () => {
    expect(resolveMiniPanAxis(-24, -20)).toBe("vertical");
    expect(resolveMiniPanAxis(24, -20)).toBe("vertical");
    expect(resolveMiniPanAxis(-40, -10)).toBe("horizontal");
    expect(resolveMiniPanAxis(-20, 10)).toBe("horizontal");
    expect(computeMiniExpandProgress(-105, 820)).toBeCloseTo(0.25, 4);
    expect(computeMiniExpandProgress(-100, 300)).toBeCloseTo(1 / 3, 4);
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

  it("interpolates hero artwork transform accurately between mini thumb and Symfonium slot", () => {
    const miniSlot = { left: 20, top: 800, size: 50 };
    const largeSlot = { left: 16, top: 96, size: 380 };

    const collapsed = computeHeroTransform(0, miniSlot, largeSlot);
    expect(collapsed.scale).toBeCloseTo(50 / 380, 5);
    expect(collapsed.translateX).toBeCloseTo(45 - 206, 5);
    expect(collapsed.translateY).toBeCloseTo(825 - 286, 5);
    expect(collapsed.cornerRadius * collapsed.scale).toBeCloseTo(13, 3);

    const expanded = computeHeroTransform(1, miniSlot, largeSlot);
    expect(expanded.scale).toBe(1);
    expect(expanded.translateX).toBe(0);
    expect(expanded.translateY).toBe(0);
    expect(expanded.cornerRadius).toBe(22);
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

import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  clampBlockedHorizontalOffset,
  clampMiniSwipeOffset,
  computeArtworkMorphFrame,
  computeCarouselSlotTransforms,
  computeCoverSize,
  computeCrossStyleSlideFrame,
  computeHeroArtworkFrame,
  computeImmersiveFadeStops,
  computeLyricSettingsTargetHeight,
  computeMiniExpandProgress,
  computePredictiveBackTransform,
  computeProgressFraction,
  computeSheetMorphFrame,
  computeSubSurfaceTransitionFrame,
  createGestureVelocityTracker,
  describeRepeatMode,
  easePredictiveBack,
  formatClock,
  formatCodecBadge,
  resolveAdjacentMiniTracks,
  resolveAdjacentQueueTracks,
  resolveCoverHorizontalCommit,
  resolveCoverHorizontalOffset,
  resolveDeferredArtworkStyle,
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
    expect(rubberBand(0, 156)).toBe(0);
    expect(rubberBand(500, 156)).toBeLessThanOrEqual(156);
    expect(rubberBand(-500, 156)).toBeGreaterThanOrEqual(-156);
    expect(Math.abs(rubberBand(30, 156))).toBeCloseTo(Math.abs(rubberBand(-30, 156)), 6);
    expect(Math.abs(resolveMiniHorizontalOffset(-100, false, true))).toBeLessThanOrEqual(18);
    expect(Math.abs(resolveMiniHorizontalOffset(-100, true, true))).toBeGreaterThan(60);
    expect(Math.abs(resolveMiniHorizontalOffset(-600, true, true))).toBeLessThanOrEqual(156);
    expect(Math.abs(resolveMiniHorizontalOffset(-600, true, true))).toBeGreaterThan(120);
    expect(clampMiniSwipeOffset(500)).toBeLessThanOrEqual(156);
  });

  it("commits mini player horizontal swipes matching OG thresholds", () => {
    expect(resolveMiniHorizontalCommit(-50, 0, true, true)).toBe("next");
    expect(resolveMiniHorizontalCommit(50, 0, true, true)).toBe("previous");
    expect(resolveMiniHorizontalCommit(-30, -700, true, true)).toBe("next");
    expect(resolveMiniHorizontalCommit(-50, 0, false, true)).toBe("none");
    expect(resolveMiniHorizontalCommit(-20, -700, true, true)).toBe("none");
  });

  it("computes bounded expanded cover carousel offset, reveal, and continuous commit targetOffset", () => {
    const swipe = resolveCoverHorizontalOffset(-100, 380, true, true);
    expect(swipe.stride).toBe(400);
    expect(swipe.offset).toBeCloseTo(rubberBand(-100, 184), 4);
    expect(swipe.dir).toBe("next");
    expect(swipe.reveal).toBeCloseTo(Math.abs(swipe.offset) / 184, 4);

    // Bounded travel limit even on huge drags
    const largeDrag = resolveCoverHorizontalOffset(-800, 380, true, true);
    expect(Math.abs(largeDrag.offset)).toBeLessThanOrEqual(184);
    expect(Math.abs(largeDrag.offset)).toBeGreaterThan(155);

    // Smaller screens scale maxTravel with stride * 0.48
    const compactDrag = resolveCoverHorizontalOffset(-600, 240, true, true);
    expect(Math.abs(compactDrag.offset)).toBeLessThanOrEqual(260 * 0.48);

    const blocked = resolveCoverHorizontalOffset(120, 380, true, false);
    expect(blocked.offset).toBe(18);

    const commitNext = resolveCoverHorizontalCommit(-80, -200, 380, true, true);
    expect(commitNext.action).toBe("next");
    expect(commitNext.targetOffset).toBe(-400);
    expect(commitNext.releaseVelocity).toBeCloseTo(-110, 4);

    const commitPrev = resolveCoverHorizontalCommit(80, 200, 380, true, true);
    expect(commitPrev.action).toBe("previous");
    expect(commitPrev.targetOffset).toBe(400);
    expect(commitPrev.releaseVelocity).toBeCloseTo(110, 4);

    const flickNext = resolveCoverHorizontalCommit(-24, -700, 380, true, true);
    expect(flickNext.action).toBe("next");
    expect(flickNext.targetOffset).toBe(-400);
    expect(flickNext.releaseVelocity).toBeCloseTo(-385, 4);

    // Extreme flick velocity is clamped to avoid overshoot
    const hugeFlick = resolveCoverHorizontalCommit(-60, -5000, 380, true, true);
    expect(hugeFlick.action).toBe("next");
    expect(hugeFlick.releaseVelocity).toBe(-1400);

    // Velocity pointing opposite to commit direction is zeroed instead of pulling backward
    const reverseVelCommit = resolveCoverHorizontalCommit(-100, 400, 380, true, true);
    expect(reverseVelCommit.action).toBe("next");
    expect(reverseVelCommit.targetOffset).toBe(-400);
    expect(reverseVelCommit.releaseVelocity).toBe(0);

    const smallerCommit = resolveCoverHorizontalCommit(-80, -100, 300, true, true, 0);
    expect(smallerCommit.action).toBe("next");
    expect(smallerCommit.targetOffset).toBe(-300);

    const rejected = resolveCoverHorizontalCommit(-40, -100, 380, true, true);
    expect(rejected.action).toBe("none");
    expect(rejected.targetOffset).toBe(0);
    expect(rejected.releaseVelocity).toBeCloseTo(-45, 4);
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
    expect(closed.immersiveExpandAlpha).toBe(0);

    const dockEdge = computeSheetMorphFrame(0.15, 800);
    expect(dockEdge.immersiveExpandAlpha).toBe(0);

    const bloomMid = computeSheetMorphFrame(0.3, 800);
    expect(bloomMid.immersiveExpandAlpha).toBeCloseTo(0.5, 4);

    const mid = computeSheetMorphFrame(0.5, 800);
    expect(mid.sheetTop).toBe(400);
    expect(mid.sheetCornerRadius).toBe(11);
    expect(mid.sheetAlpha).toBe(1);
    expect(mid.miniAlpha).toBe(0);
    expect(mid.contentAlpha).toBeCloseTo(0.5, 4);
    expect(mid.contentSlideY).toBeCloseTo(12, 4);
    expect(mid.immersiveExpandAlpha).toBe(1);

    const open = computeSheetMorphFrame(1, 800);
    expect(open.sheetTop).toBe(0);
    expect(open.sheetCornerRadius).toBe(0);
    expect(open.miniAlpha).toBe(0);
    expect(open.contentAlpha).toBe(1);
    expect(open.contentSlideY).toBe(0);
    expect(open.immersiveExpandAlpha).toBe(1);
  });

  it("resolves normal, immersive, and stable per-album auto artwork styles", () => {
    const track = {
      album: "Kind of Blue",
      artist: "Miles Davis",
      title: "So What",
      hasArtwork: true,
    };
    expect(resolveEffectiveArtworkStyle("normal", track)).toBe("normal");
    expect(resolveEffectiveArtworkStyle("immersive", track)).toBe("immersive");
    expect(
      resolveEffectiveArtworkStyle("auto", {
        ...track,
        hasArtwork: false,
      }),
    ).toBe("normal");

    // Same album across different tracks / casing / whitespace stays identical
    const first = resolveEffectiveArtworkStyle("auto", track);
    expect(
      resolveEffectiveArtworkStyle("auto", {
        album: "  kind of blue ",
        artist: "Different Artist",
        title: "Freddie Freeloader",
        hasArtwork: true,
      }),
    ).toBe(first);

    // Falls back to artist then title when album is empty
    const byArtist = resolveEffectiveArtworkStyle("auto", {
      album: "   ",
      artist: "Nujabes",
      title: "Track A",
      hasArtwork: true,
    });
    expect(
      resolveEffectiveArtworkStyle("auto", {
        album: "",
        artist: "nujabes",
        title: "Track B",
        hasArtwork: true,
      }),
    ).toBe(byArtist);

    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) {
      seen.add(
        resolveEffectiveArtworkStyle("auto", {
          album: `Album ${i}`,
          artist: "Artist",
          title: `Title ${i}`,
          hasArtwork: true,
        }),
      );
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
    expect(computeCoverSize(360, 640)).toBe(304);
    expect(computeCoverSize(412, 915)).toBe(380);
    expect(computeCoverSize(472, 998)).toBe(440);
    expect(computeCoverSize(320, 568)).toBe(232);
    expect(computeCoverSize(200, 480)).toBe(168);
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

  it("clamps blocked horizontal swipes firmly without bouncy overshoot", () => {
    expect(clampBlockedHorizontalOffset(0)).toBe(0);
    expect(clampBlockedHorizontalOffset(200, 18)).toBe(18);
    expect(clampBlockedHorizontalOffset(-200, 18)).toBe(-18);
    expect(clampBlockedHorizontalOffset(40, 18)).toBeCloseTo(8.8, 4);

    const blockedCover = resolveCoverHorizontalOffset(120, 380, true, false);
    expect(blockedCover.offset).toBe(18);

    const immersiveSwipe = resolveCoverHorizontalOffset(-206, 412, true, true, 0);
    expect(immersiveSwipe.stride).toBe(412);
    expect(immersiveSwipe.offset).toBeCloseTo(rubberBand(-206, 184), 4);
    expect(immersiveSwipe.reveal).toBeCloseTo(Math.abs(immersiveSwipe.offset) / 184, 4);

    const immersiveCommit = resolveCoverHorizontalCommit(-160, -100, 412, true, true, 0);
    expect(immersiveCommit.action).toBe("next");
    expect(immersiveCommit.targetOffset).toBe(-412);
    expect(immersiveCommit.releaseVelocity).toBeCloseTo(-55, 4);
  });

  it("computes M3 predictive back card transforms for left and right edge swipes", () => {
    expect(easePredictiveBack(0)).toBe(0);
    expect(easePredictiveBack(1)).toBe(1);
    expect(easePredictiveBack(0.5)).toBeGreaterThan(0.7);

    const rest = computePredictiveBackTransform(0, "left", 100, 400, 800);
    expect(rest).toEqual({
      progress: 0,
      easedProgress: 0,
      scale: 1,
      cornerRadius: 0,
      translateX: 0,
      translateY: 0,
      scrimAlpha: 0.28,
    });

    const leftMid = computePredictiveBackTransform(0.5, "left", 100, 400, 800);
    expect(leftMid.progress).toBe(0.5);
    expect(leftMid.easedProgress).toBeGreaterThan(0.7);
    expect(leftMid.scale).toBeLessThan(0.93);
    expect(leftMid.scale).toBeGreaterThan(0.9);
    expect(leftMid.cornerRadius).toBeGreaterThanOrEqual(17);
    expect(leftMid.translateX).toBeGreaterThan(8);
    expect(leftMid.translateY).toBeGreaterThan(8);
    expect(leftMid.scrimAlpha).toBeLessThan(0.28);
    expect(leftMid.scrimAlpha).toBeGreaterThan(0.07);

    const rightFull = computePredictiveBackTransform(1.5, "right", -500, 500, 900);
    expect(rightFull.progress).toBe(1);
    expect(rightFull.easedProgress).toBe(1);
    expect(rightFull.scale).toBeCloseTo(0.9, 5);
    expect(rightFull.cornerRadius).toBe(24);
    expect(rightFull.translateX).toBeCloseTo(-17, 4); // (500 * 0.1 * 0.5) - 8 = 17
    expect(rightFull.translateY).toBe(-28);
    expect(rightFull.scrimAlpha).toBeCloseTo(0.28 * 0.28, 4);

    const nanInput = computePredictiveBackTransform(Number.NaN, "left", Number.NaN, 0, 0);
    expect(nanInput.progress).toBe(0);
    expect(nanInput.scale).toBe(1);
    expect(nanInput.translateX).toBe(0);
    expect(nanInput.translateY).toBe(0);
  });

  it("computes hero carousel slot transforms for normal and immersive modes", () => {
    const normalRest = computeCarouselSlotTransforms(0, false);
    expect(normalRest.current).toEqual({ scale: 1, opacity: 1, translateY: 0 });
    expect(normalRest.prev.scale).toBeCloseTo(0.94, 4);
    expect(normalRest.next.scale).toBeCloseTo(0.94, 4);
    expect(normalRest.next.opacity).toBeCloseTo(0.86, 4);
    expect(normalRest.next.translateY).toBe(0);

    // At unitOffset = -1 (arrived at next), next becomes full hero and current recedes calmly
    const normalSettledNext = computeCarouselSlotTransforms(-1, false);
    expect(normalSettledNext.next).toEqual({ scale: 1, opacity: 1, translateY: 0 });
    expect(normalSettledNext.current.scale).toBeCloseTo(0.94, 4);
    expect(normalSettledNext.current.translateY).toBe(0);

    // Mid-swipe left: next rises smoothly toward hero prominence without vertical drop
    const normalMid = computeCarouselSlotTransforms(-0.5, false);
    expect(normalMid.next.scale).toBeGreaterThan(normalRest.next.scale);
    expect(normalMid.next.scale).toBeLessThan(1);
    expect(normalMid.current.scale).toBeLessThan(1);

    // Immersive mode: clean flat slide with no uncanny scale-and-crop distortion
    const immersiveMid = computeCarouselSlotTransforms(-0.5, true);
    expect(immersiveMid.next).toEqual({ scale: 1, opacity: 1, translateY: 0 });
    expect(immersiveMid.current).toEqual({ scale: 1, opacity: 1, translateY: 0 });
    const immersiveSettledNext = computeCarouselSlotTransforms(-1, true);
    expect(immersiveSettledNext.next).toEqual({ scale: 1, opacity: 1, translateY: 0 });
  });

  it("computes animated Cover <-> Queue/Lyrics sub-surface transition frames", () => {
    const rest = computeSubSurfaceTransitionFrame(0);
    expect(rest.subOpacity).toBe(0);
    expect(rest.subTranslateY).toBe(26);
    expect(rest.subScale).toBeCloseTo(0.985, 4);
    expect(rest.coverOpacity).toBe(1);
    expect(rest.coverScale).toBe(1);
    expect(rest.immersiveMaskOpacity).toBe(1);

    // Sequential crossfade: Cover clears quickly before Queue/Lyrics fades in while the
    // immersive backdrop smoothly S-curve dissolves into the blurred glass backdrop
    const early = computeSubSurfaceTransitionFrame(0.2);
    expect(early.subOpacity).toBe(0);
    expect(early.coverOpacity).toBeCloseTo(0.48, 4);
    expect(early.immersiveMaskOpacity).toBeGreaterThan(0.75);
    expect(early.immersiveMaskOpacity).toBeLessThan(1);

    const mid = computeSubSurfaceTransitionFrame(0.5);
    expect(mid.coverOpacity).toBe(0);
    expect(mid.subOpacity).toBeGreaterThan(0.3);
    expect(mid.immersiveMaskOpacity).toBeGreaterThan(0.1);
    expect(mid.immersiveMaskOpacity).toBeLessThan(0.3);

    const dissolved = computeSubSurfaceTransitionFrame(0.7);
    expect(dissolved.immersiveMaskOpacity).toBe(0);

    const open = computeSubSurfaceTransitionFrame(1);
    expect(open.subOpacity).toBe(1);
    expect(open.subTranslateY).toBe(0);
    expect(open.subScale).toBe(1);
    expect(open.coverOpacity).toBe(0);
    expect(open.coverScale).toBeCloseTo(0.98, 4);
    expect(open.immersiveMaskOpacity).toBe(0);
  });

  it("computes shared-element hero artwork flight transforms with scale-compensated corners", () => {
    const mini = { x: 21, y: 816, width: 50, height: 50, cornerRadius: 13 };
    const cover = { x: 16, y: 54, width: 380, height: 380, cornerRadius: 22 };

    const atStart = computeHeroArtworkFrame(0, mini, cover);
    expect(atStart.visible).toBe(false);
    expect(atStart.scaleX).toBeCloseTo(50 / 380, 4);
    expect(atStart.scaleY).toBeCloseTo(50 / 380, 4);
    expect(atStart.translateX).toBeCloseTo(21 + 25 - (16 + 190), 4);
    expect(atStart.translateY).toBeCloseTo(816 + 25 - (54 + 190), 4);
    expect(atStart.cornerRadius).toBeCloseTo(13 / (50 / 380), 2);

    const atMid = computeHeroArtworkFrame(0.5, mini, cover);
    expect(atMid.visible).toBe(true);
    expect(atMid.scaleX).toBeCloseTo((50 + 380) / 2 / 380, 4);
    expect(atMid.scaleY).toBeCloseTo(atMid.scaleX, 4);
    expect(atMid.cornerRadius * atMid.scaleX).toBeCloseTo(17.5, 2);

    const atEnd = computeHeroArtworkFrame(1, mini, cover);
    expect(atEnd.visible).toBe(false);
    expect(atEnd.scaleX).toBe(1);
    expect(atEnd.scaleY).toBe(1);
    expect(atEnd.imageScaleX).toBeCloseTo(1, 5);
    expect(atEnd.imageScaleY).toBeCloseTo(1, 5);
    expect(atEnd.translateX).toBe(0);
    expect(atEnd.translateY).toBe(0);
    expect(atEnd.cornerRadius).toBeCloseTo(22, 4);

    // Portrait immersive target keeps exact 1:1 on-screen aspect ratio via counter-scaled inner square
    const immersive = { x: 0, y: 0, width: 412, height: 586, cornerRadius: 0 };
    const squareSize = Math.max(immersive.width, immersive.height);
    for (const p of [0.1, 0.5, 0.9]) {
      const f = computeHeroArtworkFrame(p, mini, immersive);
      const renderedW = squareSize * f.imageScaleX * f.scaleX;
      const renderedH = squareSize * f.imageScaleY * f.scaleY;
      expect(renderedW).toBeCloseTo(renderedH, 4);
    }
  });

  it("computes smooth full-viewport immersive fade stops reaching opacity 1 before artwork edge", () => {
    const stops = computeImmersiveFadeStops(570, 915);
    const edgeFrac = 570 / 915;
    expect(stops.length).toBeGreaterThanOrEqual(10);
    expect(stops[0]).toEqual({ location: 0, alpha: 0 });
    expect(stops[stops.length - 1]).toEqual({ location: 1, alpha: 1 });

    // Strictly monotonic locations and non-decreasing alphas
    for (let i = 1; i < stops.length; i++) {
      expect(stops[i]!.location).toBeGreaterThan(stops[i - 1]!.location);
      expect(stops[i]!.alpha).toBeGreaterThanOrEqual(stops[i - 1]!.alpha);
    }

    // Reaches full opacity before the bitmap bottom edge so zero horizontal cliff can appear
    const firstOpaque = stops.find((s) => s.alpha >= 1);
    expect(firstOpaque).toBeDefined();
    expect(firstOpaque!.location).toBeLessThan(edgeFrac);
  });

  it("computes clamped inline lyric settings target height", () => {
    expect(computeLyricSettingsTargetHeight(360)).toBe(240);
    expect(computeLyricSettingsTargetHeight(640)).toBe(320);
    expect(computeLyricSettingsTargetHeight(1000)).toBe(420);
    expect(computeLyricSettingsTargetHeight(0)).toBe(240);
  });

  it("defers normal/immersive artwork style switches while horizontal swipe is in flight", () => {
    expect(resolveDeferredArtworkStyle("normal", "immersive", true)).toEqual({
      nextDisplayedStyle: "normal",
      shouldMorph: false,
      targetBlend: 0,
    });
    expect(resolveDeferredArtworkStyle("normal", "immersive", false)).toEqual({
      nextDisplayedStyle: "immersive",
      shouldMorph: true,
      targetBlend: 1,
    });
    expect(resolveDeferredArtworkStyle("immersive", "normal", false)).toEqual({
      nextDisplayedStyle: "normal",
      shouldMorph: true,
      targetBlend: 0,
    });
    expect(resolveDeferredArtworkStyle("immersive", "immersive", false)).toEqual({
      nextDisplayedStyle: "immersive",
      shouldMorph: false,
      targetBlend: 1,
    });
  });

  it("choreographs unified cross-style slide and shape morph in one continuous motion", () => {
    const startN2I = computeCrossStyleSlideFrame(0, "normal", "immersive");
    expect(startN2I.blend).toBe(0);
    expect(startN2I.incomingSlideFraction).toBe(1);
    expect(startN2I.outgoingOpacity).toBe(1);

    const midN2I = computeCrossStyleSlideFrame(0.57, "normal", "immersive");
    expect(midN2I.blend).toBeCloseTo(0.5, 2);
    expect(midN2I.incomingSlideFraction).toBeCloseTo(0.43, 4);
    expect(midN2I.outgoingOpacity).toBeGreaterThan(0);
    expect(midN2I.outgoingOpacity).toBeLessThan(1);

    const endN2I = computeCrossStyleSlideFrame(1, "normal", "immersive");
    expect(endN2I.blend).toBe(1);
    expect(endN2I.incomingSlideFraction).toBe(0);
    expect(endN2I.outgoingOpacity).toBe(0);

    const startI2N = computeCrossStyleSlideFrame(0, "immersive", "normal");
    expect(startI2N.blend).toBe(1);
    const endI2N = computeCrossStyleSlideFrame(1, "immersive", "normal");
    expect(endI2N.blend).toBe(0);
  });

  it("computes single-artwork normal-to-immersive FLIP morph frames with exact 1:1 aspect ratio", () => {
    const normalRect = { x: 24, y: 54, width: 364, height: 364, cornerRadius: 22 };
    const immersiveRect = { x: 0, y: 0, width: 412, height: 586, cornerRadius: 0 };
    const morphSquareSize = Math.max(immersiveRect.width, immersiveRect.height);

    const start = computeArtworkMorphFrame(0, 0.26, normalRect, immersiveRect);
    expect(start.morphHeroVisible).toBe(false);
    expect(start.normalOpacity).toBe(1);
    expect(start.normalScale).toBe(1);
    expect(start.immersiveOpacity).toBe(0);
    expect(start.immersiveScale).toBe(1);
    expect(start.veilOpacity).toBe(0);
    expect(start.blurOpacity).toBeCloseTo(0.26, 5);

    // Mid-morph hides both resting layers (zero double vision) and keeps exact 1:1 inner image scale
    for (const t of [0.005, 0.25, 0.5, 0.75, 0.995]) {
      const f = computeArtworkMorphFrame(t, 0.26, normalRect, immersiveRect);
      expect(f.morphHeroVisible).toBe(true);
      expect(f.normalOpacity).toBe(0);
      expect(f.immersiveOpacity).toBe(0);
      const renderedW = morphSquareSize * f.imageScaleX * f.boxScaleX;
      const renderedH = morphSquareSize * f.imageScaleY * f.boxScaleY;
      expect(renderedW).toBeCloseTo(renderedH, 4);
    }

    const mid = computeArtworkMorphFrame(0.5, 0.26, normalRect, immersiveRect);
    expect(mid.veilOpacity).toBeCloseTo(0.5, 5);
    expect(mid.blurOpacity).toBeCloseTo(0.13, 5);

    const end = computeArtworkMorphFrame(1, 0.26, normalRect, immersiveRect);
    expect(end.morphHeroVisible).toBe(false);
    expect(end.normalOpacity).toBe(0);
    expect(end.immersiveOpacity).toBe(1);
    expect(end.immersiveScale).toBe(1);
    expect(end.veilOpacity).toBe(1);
    expect(end.blurOpacity).toBe(0);
  });
});

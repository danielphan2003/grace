import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  clampMiniSwipeOffset,
  computeProgressFraction,
  formatClock,
  formatCodecBadge,
  resolveMiniSwipeAction,
} from "./playerMotion.logic.ts";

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
    expect(resolveMiniSwipeAction(-12, 4, -600, 0)).toBe("next");
    expect(resolveMiniSwipeAction(10, 8, 20, 10)).toBe("none");
  });

  it("clamps mini swipe offset gently", () => {
    expect(clampMiniSwipeOffset(200)).toBe(48);
    expect(clampMiniSwipeOffset(-200)).toBe(-48);
    expect(clampMiniSwipeOffset(20)).toBe(9);
  });

  it("formats lossless codec metadata badges", () => {
    const track: Track = {
      id: "t1" as TrackId,
      title: "Song",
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
    expect(formatCodecBadge(track)).toBe("FLAC · 24-bit · 96 kHz");
  });
});

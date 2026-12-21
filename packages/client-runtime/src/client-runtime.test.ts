import { describe, expect, it } from "@effect/vitest";
import { LyricsDocument, Track, TrackId } from "@grace/contracts";

import { findActiveLyricPosition, formatBytes, planLookaheadPrefetch } from "./index.ts";

const makeTrack = (id: string, sizeBytes: number, durationMs = 200_000): Track =>
  Track.make({
    id: TrackId.make(id),
    title: `Track ${id}`,
    artist: "Erid Ensemble",
    album: "Tau Ceti",
    durationMs,
    sizeBytes,
    codec: "flac",
    hasLyrics: true,
    updatedAtMs: 1_796_880_000_000,
  });

describe("@grace/client-runtime", () => {
  it("tracks active karaoke line and word progress accurately", () => {
    const doc = LyricsDocument.make({
      trackId: TrackId.make("trk_01"),
      format: "ttml",
      language: "ja",
      lines: [
        {
          startMs: 1_000,
          endMs: 3_000,
          text: "星を聴く",
          romanization: "hoshi o kiku",
          voice: "lead",
          words: [
            {
              startMs: 1_000,
              endMs: 2_000,
              text: "星を",
              romanization: "hoshi o",
              parts: [
                { startMs: 1_000, endMs: 1_400, text: "星" },
                { startMs: 1_400, endMs: 2_000, text: "を" },
              ],
            },
            { startMs: 2_000, endMs: 3_000, text: "聴く", romanization: "kiku" },
          ],
        },
      ],
    });

    expect(findActiveLyricPosition(doc, 500)).toEqual({
      lineIndex: -1,
      wordIndex: -1,
      partIndex: -1,
      wordProgress: 0,
    });
    expect(findActiveLyricPosition(doc, 1_200)).toEqual({
      lineIndex: 0,
      wordIndex: 0,
      partIndex: 0,
      wordProgress: 0.2,
    });
    expect(findActiveLyricPosition(doc, 1_500)).toEqual({
      lineIndex: 0,
      wordIndex: 0,
      partIndex: 1,
      wordProgress: 0.5,
    });
    expect(findActiveLyricPosition(doc, 2_250)).toEqual({
      lineIndex: 0,
      wordIndex: 1,
      partIndex: -1,
      wordProgress: 0.25,
    });
    expect(findActiveLyricPosition(doc, 3_500)).toEqual({
      lineIndex: -1,
      wordIndex: -1,
      partIndex: -1,
      wordProgress: 0,
    });
  });

  it("plans lossless lookahead on Wi-Fi and evicts oldest unpinned entries within cache budget", () => {
    const queue = [
      makeTrack("t1", 30_000_000),
      makeTrack("t2", 30_000_000),
      makeTrack("t3", 30_000_000),
    ];

    const plan = planLookaheadPrefetch({
      queue,
      currentIndex: 0,
      network: "lan-wifi",
      maxCacheBytes: 100_000_000,
      cached: [
        { trackId: TrackId.make("pinned"), sizeBytes: 20_000_000, lastUsedAtMs: 1, pinned: true },
        { trackId: TrackId.make("old"), sizeBytes: 30_000_000, lastUsedAtMs: 2, pinned: false },
        { trackId: TrackId.make("t1"), sizeBytes: 30_000_000, lastUsedAtMs: 10, pinned: false },
      ],
    });

    expect(plan.evictTrackIds).toEqual([TrackId.make("old")]);
    expect(plan.targets).toEqual([
      { trackId: TrackId.make("t2"), quality: "lossless", estimatedBytes: 30_000_000 },
    ]);
    expect(plan.projectedCacheBytes).toBe(80_000_000);
  });

  it("does not prefetch on cellular unless the listener opts in", () => {
    const queue = [
      makeTrack("t1", 30_000_000, 100_000),
      makeTrack("t2", 30_000_000, 100_000),
      makeTrack("t3", 30_000_000, 100_000),
    ];

    const plan = planLookaheadPrefetch({
      queue,
      currentIndex: 0,
      network: "cellular",
      maxCacheBytes: 50_000_000,
      cached: [],
    });

    expect(plan.targets).toEqual([]);

    const optedIn = planLookaheadPrefetch({
      queue,
      currentIndex: 0,
      network: "cellular",
      allowCellularPrefetch: true,
      maxCacheBytes: 50_000_000,
      cached: [],
    });

    expect(optedIn.targets).toEqual([
      { trackId: TrackId.make("t2"), quality: "opus-320", estimatedBytes: 4_000_000 },
    ]);
  });

  it("formats byte counts using binary IEC units (B, KiB, MiB, GiB)", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-10)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1 KiB");
    expect(formatBytes(512 * 1024)).toBe("512 KiB");
    expect(formatBytes(64 * 1024 * 1024)).toBe("64.0 MiB");
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe("2.5 GiB");
  });
});

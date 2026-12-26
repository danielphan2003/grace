import { TrackId, type LyricsDocument } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { PlaybackClock } from "./clock.ts";

const makeLyrics = (lineCount: number, lineDurationMs: number): LyricsDocument => ({
  trackId: TrackId.make("trk_clock"),
  format: "ttml",
  lines: Array.from({ length: lineCount }, (_, index) => ({
    voice: "lead" as const,
    startMs: index * lineDurationMs,
    endMs: (index + 1) * lineDurationMs,
    text: `line ${index}`,
    words: [],
  })),
});

describe("PlaybackClock position jump detection", () => {
  it("does not wake lyrics-line subscribers on normal ticks while notifying on forward and backward seeks", () => {
    vi.useFakeTimers();
    try {
      const input = {
        appVisible: true,
        isPlaying: true,
        positionMs: 0,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: makeLyrics(120, 10_000),
      };
      const clock = new PlaybackClock(() => input);
      const ticks = vi.fn();
      const unsubscribe = clock.subscribeClock("lyrics-line")(ticks);
      ticks.mockClear();

      for (let second = 1; second <= 5; second += 1) {
        input.positionMs = second * 1_000;
        vi.advanceTimersByTime(1_000);
      }
      expect(ticks).not.toHaveBeenCalled();

      // Forward seek: expected delta is 1s but position moves by 6s.
      input.positionMs += 5_000;
      vi.advanceTimersByTime(1_000);
      expect(ticks).toHaveBeenCalledTimes(1);
      ticks.mockClear();

      // Backward seek is always treated as a jump.
      input.positionMs -= 2_000;
      vi.advanceTimersByTime(1_000);
      expect(ticks).toHaveBeenCalledTimes(1);
      ticks.mockClear();

      input.isPlaying = false;
      clock.refresh();
      expect(ticks).toHaveBeenCalledTimes(1);
      ticks.mockClear();
      clock.refresh();
      expect(ticks).not.toHaveBeenCalled();

      input.isPlaying = true;
      clock.refresh();
      expect(ticks).toHaveBeenCalledTimes(1);
      ticks.mockClear();
      input.positionMs += 1_000;
      vi.advanceTimersByTime(1_000);
      expect(ticks).not.toHaveBeenCalled();

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("scales the expected delta by the clamped playback rate and only notifies on line changes", () => {
    vi.useFakeTimers();
    try {
      const input = {
        appVisible: true,
        isPlaying: true,
        positionMs: 0,
        playbackRate: 2,
        lyricsOffsetMs: 0,
        lyrics: makeLyrics(120, 20_000),
      };
      const clock = new PlaybackClock(() => input);
      const ticks = vi.fn();
      const unsubscribe = clock.subscribeClock("lyrics-line")(ticks);
      ticks.mockClear();

      for (let second = 1; second <= 9; second += 1) {
        input.positionMs = second * 2_000;
        vi.advanceTimersByTime(1_000);
      }
      expect(ticks).not.toHaveBeenCalled();

      // Line changes at 20s after the tenth tick.
      input.positionMs = 20_000;
      vi.advanceTimersByTime(1_000);
      expect(ticks).toHaveBeenCalledTimes(1);
      ticks.mockClear();

      // A 4x playback rate is clamped to 2x for expected-delta comparison.
      input.playbackRate = 4;
      input.positionMs += 2_000;
      vi.advanceTimersByTime(1_000);
      expect(ticks).not.toHaveBeenCalled();

      // A genuine seek beyond the clamped expected delta still notifies.
      input.positionMs += 10_000;
      vi.advanceTimersByTime(1_000);
      expect(ticks).toHaveBeenCalledTimes(1);

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not treat paused elapsed time as a jump when resuming", () => {
    vi.useFakeTimers();
    try {
      const input = {
        appVisible: true,
        isPlaying: true,
        positionMs: 0,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: makeLyrics(120, 10_000),
      };
      const clock = new PlaybackClock(() => input);
      const ticks = vi.fn();
      const unsubscribe = clock.subscribeClock("lyrics-line")(ticks);
      ticks.mockClear();

      input.isPlaying = false;
      clock.refresh();
      ticks.mockClear();
      vi.advanceTimersByTime(30_000);
      clock.refresh();
      expect(ticks).not.toHaveBeenCalled();

      input.isPlaying = true;
      clock.refresh();
      expect(ticks).toHaveBeenCalledTimes(1);
      ticks.mockClear();
      input.positionMs += 1_000;
      vi.advanceTimersByTime(1_000);
      expect(ticks).not.toHaveBeenCalled();

      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});

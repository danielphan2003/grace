import type { LyricsDocument } from "@grace/contracts";

export const MOBILE_TRANSIENT_CACHE_DEFAULT_BYTES = 128 * 1024 * 1024;
export const WEB_TRANSIENT_CACHE_DEFAULT_BYTES = 64 * 1024 * 1024;
export const WEB_DECODED_PCM_CAP_MOBILE_BYTES = 48 * 1024 * 1024;
export const WEB_DECODED_PCM_CAP_DESKTOP_BYTES = 160 * 1024 * 1024;
export const DEFAULT_PREFETCH_BYTE_BUDGET = 48 * 1024 * 1024;

export type ClockSubscriberDemand = "none" | "mini" | "timeline" | "lyrics-line" | "lyrics";

export interface ClockWakeupInput {
  readonly isPlaying: boolean;
  readonly appVisible: boolean;
  readonly demand: ClockSubscriberDemand;
  readonly positionMs: number;
  readonly playbackRate: number;
  readonly lyricsOffsetMs: number;
  readonly lyrics: LyricsDocument | null;
}

/**
 * Computes the next battery-frugal timer wakeup in milliseconds.
 * Returns null when no timer should run (paused, hidden/backgrounded, or no active UI subscriber).
 */
export const computeNextClockWakeupMs = (input: ClockWakeupInput): number | null => {
  if (!input.isPlaying || !input.appVisible || input.demand === "none") {
    return null;
  }

  const rate = Number.isFinite(input.playbackRate)
    ? Math.max(0.5, Math.min(2, input.playbackRate))
    : 1;

  if (input.demand === "mini") {
    return 2_000;
  }

  if (input.demand === "timeline") {
    const pos = Math.max(0, input.positionMs);
    const msToNextSecond = 1_000 - (pos % 1_000);
    return Math.max(100, Math.min(1_000, Math.ceil(msToNextSecond / rate)));
  }

  // Karaoke lyrics demand: sleep directly until the next word or line cue boundary.
  // Absent, empty, or plain unsynced lyrics have no cues and never need karaoke clock wakeups.
  const lyrics = input.lyrics;
  if (lyrics === null || lyrics.format === "plain" || lyrics.lines.length === 0) {
    return null;
  }

  const effectiveMs = Math.max(0, input.positionMs + input.lyricsOffsetMs);
  let nextBoundaryMs = Number.POSITIVE_INFINITY;
  let hasPartBoundary = false;
  const lineOnly = input.demand === "lyrics-line";

  for (const line of lyrics.lines) {
    if (line.startMs > effectiveMs && line.startMs < nextBoundaryMs) {
      nextBoundaryMs = line.startMs;
    }
    if (line.endMs > effectiveMs && line.endMs < nextBoundaryMs) {
      nextBoundaryMs = line.endMs;
    }
    if (!lineOnly && effectiveMs >= line.startMs - 250 && effectiveMs <= line.endMs + 250) {
      for (const word of line.words) {
        if (word.startMs > effectiveMs && word.startMs < nextBoundaryMs) {
          nextBoundaryMs = word.startMs;
        }
        if (word.endMs > effectiveMs && word.endMs < nextBoundaryMs) {
          nextBoundaryMs = word.endMs;
        }
        if (
          word.parts &&
          word.parts.length > 0 &&
          effectiveMs >= word.startMs - 150 &&
          effectiveMs <= word.endMs + 150
        ) {
          for (const part of word.parts) {
            if (part.startMs > effectiveMs && part.startMs < nextBoundaryMs) {
              nextBoundaryMs = part.startMs;
              hasPartBoundary = true;
            }
            if (part.endMs > effectiveMs && part.endMs < nextBoundaryMs) {
              nextBoundaryMs = part.endMs;
              hasPartBoundary = true;
            }
          }
        }
      }
    }
    if (line.startMs > effectiveMs + 1_200) {
      break;
    }
  }

  if (!Number.isFinite(nextBoundaryMs)) {
    return 1_000;
  }

  const rawDelta = Math.ceil((nextBoundaryMs - effectiveMs) / rate);
  const minWakeupMs = hasPartBoundary ? 50 : 100;
  return Math.max(minWakeupMs, Math.min(1_000, rawDelta));
};

export const shouldKeepLiveConnection = (input: {
  readonly appVisible: boolean;
  readonly authenticated: boolean;
}): boolean => input.appVisible && input.authenticated;

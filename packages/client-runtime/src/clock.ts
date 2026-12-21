// @effect-diagnostics globalTimers:off -- shared playback wakeup clock across web and mobile surfaces.
import {
  computeNextClockWakeupMs,
  type ClockSubscriberDemand,
  type ClockWakeupInput,
} from "@grace/domain";
import { findActiveLyricPosition, type ActiveLyricPosition } from "./lyrics.ts";

declare function setTimeout(callback: () => void, ms: number): unknown;
declare function clearTimeout(handle: unknown): void;

export interface PlaybackClockSnapshot {
  readonly positionMs: number;
  readonly activeLyric: ActiveLyricPosition;
}

const idle: ActiveLyricPosition = { lineIndex: -1, wordIndex: -1, partIndex: -1, wordProgress: 0 };

export class PlaybackClock {
  private timer: unknown;
  private snapshot: PlaybackClockSnapshot = { positionMs: 0, activeLyric: idle };
  private prevIsPlaying: boolean | null = null;
  private listeners = new Map<() => void, ClockSubscriberDemand>();
  private readonly read: () => Omit<ClockWakeupInput, "demand">;

  constructor(read: () => Omit<ClockWakeupInput, "demand">) {
    this.read = read;
  }

  getClockSnapshot = (): PlaybackClockSnapshot => this.snapshot;

  subscribeClock = (demand: ClockSubscriberDemand) => (listener: () => void) => {
    this.listeners.set(listener, demand);
    this.refresh();
    return () => {
      this.listeners.delete(listener);
      this.refresh();
    };
  };

  dispose = (): void => {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.listeners.clear();
  };

  refresh = (): void => {
    clearTimeout(this.timer);
    const input = this.read();
    const levels = new Set(this.listeners.values());
    const isPlainLyrics = input.lyrics?.format === "plain";
    const hasSyncedLyrics = Boolean(input.lyrics?.lines.length) && !isPlainLyrics;
    const demand =
      levels.has("lyrics") && hasSyncedLyrics
        ? "lyrics"
        : levels.has("timeline")
          ? "timeline"
          : levels.has("mini")
            ? "mini"
            : "none";
    const { positionMs, lyrics, lyricsOffsetMs, isPlaying } = input;
    const activeLyric =
      demand === "lyrics" && lyrics
        ? findActiveLyricPosition(lyrics, Math.max(0, positionMs + lyricsOffsetMs))
        : idle;
    const previous = this.snapshot;
    const lyricChanged =
      activeLyric.lineIndex !== previous.activeLyric.lineIndex ||
      activeLyric.wordIndex !== previous.activeLyric.wordIndex ||
      activeLyric.partIndex !== previous.activeLyric.partIndex;
    const positionChanged = positionMs !== previous.positionMs;
    const wholeSecondChanged =
      Math.floor(Math.max(0, positionMs) / 1_000) !==
        Math.floor(Math.max(0, previous.positionMs) / 1_000) ||
      (positionMs === 0 && previous.positionMs !== 0);
    const playingChanged = this.prevIsPlaying !== null && isPlaying !== this.prevIsPlaying;

    if (positionChanged || lyricChanged) {
      this.snapshot = { positionMs, activeLyric };
    }
    this.prevIsPlaying = isPlaying;

    if (lyricChanged || wholeSecondChanged || playingChanged) {
      for (const [listener, listenerDemand] of this.listeners) {
        if (listenerDemand === "lyrics") {
          if (lyricChanged || playingChanged) listener();
        } else if (wholeSecondChanged || playingChanged) {
          listener();
        }
      }
    }

    const delay = computeNextClockWakeupMs({ ...input, demand });
    if (delay !== null) this.timer = setTimeout(this.refresh, delay);
  };
}

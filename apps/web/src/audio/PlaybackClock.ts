// @effect-diagnostics globalTimers:off -- one browser timeout shared by mounted playback surfaces.
import { findActiveLyricPosition } from "@grace/client-runtime";
import {
  computeNextClockWakeupMs,
  type ClockSubscriberDemand,
  type ClockWakeupInput,
} from "@grace/domain";

const idle = { lineIndex: -1, wordIndex: -1, wordProgress: 0 };
export class PlaybackClock {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private snapshot = { positionMs: 0, activeLyric: idle };
  private listeners = new Map<() => void, ClockSubscriberDemand>();
  private readonly read: () => Omit<ClockWakeupInput, "demand">;
  constructor(read: () => Omit<ClockWakeupInput, "demand">) {
    this.read = read;
  }
  getClockSnapshot = () => this.snapshot;
  subscribeClock = (demand: ClockSubscriberDemand) => (listener: () => void) => {
    this.listeners.set(listener, demand);
    this.refresh();
    return () => {
      this.listeners.delete(listener);
      this.refresh();
    };
  };
  refresh = () => {
    clearTimeout(this.timer);
    const input = this.read();
    const levels = new Set(this.listeners.values());
    const demand =
      levels.has("lyrics") && input.lyrics?.lines.length
        ? "lyrics"
        : levels.has("timeline") || levels.has("lyrics")
          ? "timeline"
          : levels.has("mini")
            ? "mini"
            : "none";
    const { positionMs, lyrics, lyricsOffsetMs } = input;
    const activeLyric =
      demand === "lyrics" && lyrics
        ? findActiveLyricPosition(lyrics, Math.max(0, positionMs + lyricsOffsetMs))
        : idle;
    const previous = this.snapshot;
    if (
      positionMs !== previous.positionMs ||
      activeLyric.lineIndex !== previous.activeLyric.lineIndex ||
      activeLyric.wordIndex !== previous.activeLyric.wordIndex
    ) {
      this.snapshot = { positionMs, activeLyric };
      for (const listener of this.listeners.keys()) listener();
    }
    const delay = computeNextClockWakeupMs({ ...input, demand });
    if (delay !== null) this.timer = setTimeout(this.refresh, delay);
  };
}

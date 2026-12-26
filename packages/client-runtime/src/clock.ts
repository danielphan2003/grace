// @effect-diagnostics globalTimers:off globalDate:off -- shared playback wakeup clock across web and mobile surfaces tracks elapsed wall time to distinguish ticks from seeks.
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
  private prevLyricsOffsetMs: number | null = null;
  private prevRefreshWallMs: number | null = null;
  private listeners = new Map<() => void, ClockSubscriberDemand>();
  private readonly subscriberByDemand = new Map<
    ClockSubscriberDemand,
    (listener: () => void) => () => void
  >();
  private readonly read: () => Omit<ClockWakeupInput, "demand">;

  constructor(read: () => Omit<ClockWakeupInput, "demand">) {
    this.read = read;
  }

  getClockSnapshot = (): PlaybackClockSnapshot => this.snapshot;

  subscribeClock = (demand: ClockSubscriberDemand) => {
    let subscribe = this.subscriberByDemand.get(demand);
    if (!subscribe) {
      subscribe = (listener: () => void) => {
        this.listeners.set(listener, demand);
        this.refresh();
        return () => {
          this.listeners.delete(listener);
          this.refresh();
        };
      };
      this.subscriberByDemand.set(demand, subscribe);
    }
    return subscribe;
  };

  dispose = (): void => {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.listeners.clear();
  };

  refresh = (): void => {
    clearTimeout(this.timer);
    const wallNowMs = Date.now();
    const input = this.read();
    const levels = new Set(this.listeners.values());
    const isPlainLyrics = input.lyrics?.format === "plain";
    const hasSyncedLyrics = Boolean(input.lyrics?.lines.length) && !isPlainLyrics;
    const demand: ClockSubscriberDemand =
      levels.has("lyrics") && hasSyncedLyrics
        ? "lyrics"
        : levels.has("lyrics-line") && hasSyncedLyrics
          ? "lyrics-line"
          : levels.has("timeline")
            ? "timeline"
            : levels.has("mini")
              ? "mini"
              : "none";
    const { positionMs, lyrics, lyricsOffsetMs, isPlaying, playbackRate } = input;
    const activeLyric =
      (demand === "lyrics" || demand === "lyrics-line") && lyrics
        ? findActiveLyricPosition(lyrics, Math.max(0, positionMs + lyricsOffsetMs))
        : idle;
    const previous = this.snapshot;
    const lineChanged = activeLyric.lineIndex !== previous.activeLyric.lineIndex;
    const lyricChanged =
      lineChanged ||
      activeLyric.wordIndex !== previous.activeLyric.wordIndex ||
      activeLyric.partIndex !== previous.activeLyric.partIndex;
    const positionChanged = positionMs !== previous.positionMs;
    const clampedRate = Number.isFinite(playbackRate)
      ? Math.max(0.5, Math.min(2, playbackRate))
      : 1;
    const elapsedWallMs =
      this.prevRefreshWallMs === null ? 0 : Math.max(0, wallNowMs - this.prevRefreshWallMs);
    const expectedDelta = isPlaying ? elapsedWallMs * clampedRate : 0;
    const positionDelta = positionMs - previous.positionMs;
    const positionJumped =
      positionDelta < 0 || Math.abs(positionDelta - expectedDelta) > Math.max(750, expectedDelta);
    const wholeSecondChanged =
      Math.floor(Math.max(0, positionMs) / 1_000) !==
        Math.floor(Math.max(0, previous.positionMs) / 1_000) ||
      (positionMs === 0 && previous.positionMs !== 0);
    const playingChanged = this.prevIsPlaying !== null && isPlaying !== this.prevIsPlaying;
    const offsetChanged =
      this.prevLyricsOffsetMs !== null && lyricsOffsetMs !== this.prevLyricsOffsetMs;

    if (positionChanged || lyricChanged) {
      this.snapshot = { positionMs, activeLyric };
    }
    this.prevIsPlaying = isPlaying;
    this.prevLyricsOffsetMs = lyricsOffsetMs;
    this.prevRefreshWallMs = wallNowMs;

    if (lyricChanged || wholeSecondChanged || playingChanged || positionJumped || offsetChanged) {
      for (const [listener, listenerDemand] of this.listeners) {
        if (listenerDemand === "none") continue;
        if (listenerDemand === "lyrics") {
          if (lyricChanged || playingChanged || positionJumped || offsetChanged) listener();
        } else if (listenerDemand === "lyrics-line") {
          if (lineChanged || playingChanged || positionJumped || offsetChanged) listener();
        } else if (wholeSecondChanged || playingChanged || positionJumped) {
          listener();
        }
      }
    }

    const delay = computeNextClockWakeupMs({ ...input, demand });
    if (delay !== null) this.timer = setTimeout(this.refresh, delay);
  };
}

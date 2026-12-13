// @effect-diagnostics globalTimers:off -- one interruptible timer for visible native playback surfaces.
import { findActiveLyricPosition, type ActiveLyricPosition } from "@grace/client-runtime";
import { computeNextClockWakeupMs, type ClockSubscriberDemand } from "@grace/domain";
import { EMPTY_LYRIC, type MobilePlaybackClock, type RuntimeContext } from "./MobileState.ts";
const DEMAND_PRIORITY: Readonly<Record<ClockSubscriberDemand, number>> = {
  none: 0,
  mini: 1,
  timeline: 2,
  lyrics: 3,
};

export class PlaybackClock {
  private readonly context: RuntimeContext;
  constructor(context: RuntimeContext) {
    this.context = context;
  }
  private readonly clockListeners = new Map<() => void, ClockSubscriberDemand>();
  private clockState: MobilePlaybackClock = { positionMs: 0, activeLyric: EMPTY_LYRIC };
  private clockTimerId: ReturnType<typeof setTimeout> | null = null;
  subscribeClock = (
    listener: () => void,
    demand: ClockSubscriberDemand = "lyrics",
  ): (() => void) => {
    this.clockListeners.set(listener, demand);
    this.refresh();
    return () => {
      this.clockListeners.delete(listener);
      if (this.clockListeners.size === 0) {
        this.stop();
      } else {
        this.refresh();
      }
    };
  };

  getClockSnapshot = (): MobilePlaybackClock => this.clockState;

  private getActiveClockDemand(): ClockSubscriberDemand {
    let highest: ClockSubscriberDemand = "none";
    for (const demand of this.clockListeners.values()) {
      if (DEMAND_PRIORITY[demand] > DEMAND_PRIORITY[highest]) {
        highest = demand;
      }
    }
    return highest;
  }

  emitClock(positionMs: number, activeLyric: ActiveLyricPosition, force = false): void {
    const prev = this.clockState;
    const lyricChanged =
      prev.activeLyric.lineIndex !== activeLyric.lineIndex ||
      prev.activeLyric.wordIndex !== activeLyric.wordIndex;
    const posChangedEnough = Math.abs(positionMs - prev.positionMs) >= 60;
    if (!force && !lyricChanged && !posChangedEnough) {
      return;
    }
    this.clockState = { positionMs, activeLyric };
    for (const listener of this.clockListeners.keys()) {
      listener();
    }
  }

  refresh = () => {
    this.stop();
    const { deps, appVisible, state, disposed } = this.context;
    const demand = this.getActiveClockDemand();
    if (disposed || !appVisible || demand === "none" || !deps.enableAnimationClock) return;
    const positionMs = deps.audio.getPlaybackClockMs();
    const { playbackRate, lyricsOffsetMs, lyrics } = state;
    const activeLyric =
      demand === "lyrics" && lyrics
        ? findActiveLyricPosition(lyrics, Math.max(0, positionMs + lyricsOffsetMs))
        : EMPTY_LYRIC;
    this.emitClock(positionMs, activeLyric);
    const delay = computeNextClockWakeupMs({
      positionMs,
      playbackRate,
      lyricsOffsetMs,
      lyrics,
      appVisible,
      isPlaying: state.playback.state === "playing",
      demand: demand === "lyrics" && !lyrics?.lines.length ? "timeline" : demand,
    });
    if (delay !== null) this.clockTimerId = setTimeout(this.refresh, delay);
  };
  stop(): void {
    if (this.clockTimerId !== null) {
      clearTimeout(this.clockTimerId);
      this.clockTimerId = null;
    }
  }

  sampleKaraokeClock(): ActiveLyricPosition {
    const posMs = this.context.deps.audio.getPlaybackClockMs();
    const activeLyric =
      this.context.state.lyrics !== null
        ? findActiveLyricPosition(
            this.context.state.lyrics,
            Math.max(0, posMs + this.context.state.lyricsOffsetMs),
          )
        : EMPTY_LYRIC;
    this.emitClock(posMs, activeLyric);
    return activeLyric;
  }
}

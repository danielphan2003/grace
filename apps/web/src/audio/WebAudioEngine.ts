// @effect-diagnostics globalTimers:off -- Web Audio playback engine drives browser AudioContext and MediaSession.
import { DEFAULT_PREFETCH_BYTE_BUDGET } from "@grace/domain";
import type { Track, TrackId } from "@grace/contracts";

import type { OpfsAudioCache } from "./OpfsCache.ts";

export type ReplayGainMode = "track" | "album" | "off";

export interface AudioEngineSnapshot {
  readonly isPlaying: boolean;
  readonly isLoading: boolean;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly volume: number;
  readonly playbackRate: number;
  readonly replayGainMode: ReplayGainMode;
  readonly appliedGainDb: number;
  readonly gaplessArmedTrackId: TrackId | null;
  readonly errorMessage: string | null;
}

const computeReplayGainDb = (track: Track | undefined, mode: ReplayGainMode): number => {
  if (track === undefined || mode === "off") return 0;
  const candidate =
    mode === "album"
      ? (track.replayGainAlbumDb ?? track.replayGainTrackDb)
      : (track.replayGainTrackDb ?? track.replayGainAlbumDb);
  return candidate ?? 0;
};

const computeLinearGain = (gainDb: number, peak: number | undefined, volume: number): number => {
  let linear = 10 ** (gainDb / 20);
  if (peak !== undefined && peak > 0 && linear * peak > 1) {
    linear = 1 / peak;
  }
  return Math.max(0, Math.min(2, linear * volume));
};

export class WebAudioEngine {
  private readonly cache: OpfsAudioCache;
  private readonly onSnapshot: (snapshot: AudioEngineSnapshot) => void;
  private readonly onTrackEndedAdvance: () => void;

  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private currentSource: AudioBufferSourceNode | null = null;
  private currentBuffer: AudioBuffer | null = null;
  private currentTrack: Track | undefined;
  private nextBuffer: { readonly trackId: TrackId; readonly buffer: AudioBuffer } | null = null;

  private isPlaying = false;
  private isLoading = false;
  private startedAtCtxSec = 0;
  private offsetSec = 0;
  private volume = 0.85;
  private playbackRate = 1;
  private replayGainMode: ReplayGainMode = "track";
  private errorMessage: string | null = null;
  private playGeneration = 0;
  private lookahead: AbortController | null = null;
  private nextTrack: Track | undefined;
  private scheduled: { source: AudioBufferSourceNode; start: number } | null = null;
  private unschedule() {
    if (!this.scheduled) return;
    this.scheduled.source.stop();
    this.scheduled.source.disconnect();
    this.scheduled = null;
  }
  private scheduleTransition() {
    this.unschedule();
    if (!this.ctx || !this.gainNode || !this.currentBuffer || !this.nextBuffer || !this.isPlaying)
      return;
    const start =
      this.startedAtCtxSec + (this.currentBuffer.duration - this.offsetSec) / this.playbackRate;
    if (start <= this.ctx.currentTime) return;
    const source = this.ctx.createBufferSource();
    source.buffer = this.nextBuffer.buffer;
    source.playbackRate.value = this.playbackRate;
    source.connect(this.gainNode);
    source.start(start);
    this.scheduled = { source, start };
  }
  reset(track?: Track, positionMs = 0) {
    this.pause();
    this.invalidateLookahead();
    this.currentBuffer = null;
    this.currentTrack = track;
    this.errorMessage = null;
    this.offsetSec = positionMs / 1000;
    this.updateMediaSession(track);
    this.emit();
  }
  private stopLookahead() {
    this.unschedule();
    this.lookahead?.abort();
    this.lookahead = null;
    this.nextBuffer = null;
  }
  invalidateLookahead() {
    this.stopLookahead();
    this.nextTrack = undefined;
  }
  private suspendTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    cache: OpfsAudioCache,
    onSnapshot: (snapshot: AudioEngineSnapshot) => void,
    onTrackEndedAdvance: () => void,
  ) {
    this.cache = cache;
    this.onSnapshot = onSnapshot;
    this.onTrackEndedAdvance = onTrackEndedAdvance;
  }

  private ensureContext(): AudioContext {
    if (this.ctx === null) {
      this.ctx = new AudioContext();
      this.gainNode = this.ctx.createGain();
      this.gainNode.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  private applyGain(): number {
    const gainDb = computeReplayGainDb(this.currentTrack, this.replayGainMode);
    const peak =
      this.replayGainMode === "album"
        ? (this.currentTrack?.replayGainAlbumPeak ?? this.currentTrack?.replayGainTrackPeak)
        : (this.currentTrack?.replayGainTrackPeak ?? this.currentTrack?.replayGainAlbumPeak);
    if (this.gainNode !== null && this.ctx !== null) {
      const linear = computeLinearGain(gainDb, peak, this.volume);
      this.gainNode.gain.setTargetAtTime(linear, this.ctx.currentTime, 0.015);
    }
    return gainDb;
  }

  private updateMediaSession(track: Track | undefined): void {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    if (track === undefined) {
      navigator.mediaSession.metadata = null;
      return;
    }
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album,
      artwork:
        track.coverHash !== undefined
          ? [{ src: `/api/covers/${track.coverHash}`, sizes: "512x512", type: "image/png" }]
          : [],
    });
    navigator.mediaSession.playbackState = this.isPlaying ? "playing" : "paused";
  }

  registerMediaSessionHandlers(handlers: {
    readonly onPlay: () => void;
    readonly onPause: () => void;
    readonly onPrev: () => void;
    readonly onNext: () => void;
    readonly onSeek: (ms: number) => void;
  }): void {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    try {
      ms.setActionHandler("play", handlers.onPlay);
      ms.setActionHandler("pause", handlers.onPause);
      ms.setActionHandler("previoustrack", handlers.onPrev);
      ms.setActionHandler("nexttrack", handlers.onNext);
      ms.setActionHandler("seekto", (details) => {
        if (details.seekTime !== undefined) {
          handlers.onSeek(Math.round(details.seekTime * 1_000));
        }
      });
    } catch {
      // Some browser environments omit specific Media Session actions.
    }
  }

  private stopCurrentSource(): void {
    if (this.currentSource !== null) {
      try {
        this.currentSource.stop();
      } catch {
        // Source may already be stopped.
      }
      this.currentSource.disconnect();
      this.currentSource = null;
    }
  }

  getLoadedTrackId(): TrackId | null {
    return this.currentBuffer !== null ? (this.currentTrack?.id ?? null) : null;
  }

  getPositionMs(): number {
    if (this.currentBuffer === null) return Math.round(this.offsetSec * 1_000);
    if (!this.isPlaying || this.ctx === null) {
      return Math.min(
        Math.round(this.currentBuffer.duration * 1_000),
        Math.max(0, Math.round(this.offsetSec * 1_000)),
      );
    }
    const elapsed = (this.ctx.currentTime - this.startedAtCtxSec) * this.playbackRate;
    return Math.min(
      Math.round(this.currentBuffer.duration * 1_000),
      Math.max(0, Math.round((this.offsetSec + elapsed) * 1_000)),
    );
  }

  getSnapshot(): AudioEngineSnapshot {
    const durationMs =
      this.currentBuffer !== null
        ? Math.round(this.currentBuffer.duration * 1_000)
        : (this.currentTrack?.durationMs ?? 0);
    return {
      isPlaying: this.isPlaying,
      isLoading: this.isLoading,
      positionMs: this.getPositionMs(),
      durationMs,
      volume: this.volume,
      playbackRate: this.playbackRate,
      replayGainMode: this.replayGainMode,
      appliedGainDb: computeReplayGainDb(this.currentTrack, this.replayGainMode),
      gaplessArmedTrackId: this.nextBuffer?.trackId ?? null,
      errorMessage: this.errorMessage,
    };
  }

  private emit(): void {
    this.onSnapshot(this.getSnapshot());
  }

  private clearSuspendTimer(): void {
    if (this.suspendTimer !== null) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = null;
    }
  }

  private scheduleSuspendWhenIdle(): void {
    this.clearSuspendTimer();
    this.suspendTimer = setTimeout(() => {
      this.suspendTimer = null;
      if (!this.isPlaying && this.ctx !== null && this.ctx.state === "running") {
        void this.ctx.suspend().catch(() => undefined);
      }
    }, 1_500);
  }

  private startBufferAt(offsetSec: number, scheduled: typeof this.scheduled = null): void {
    if (this.currentBuffer === null) return;
    this.clearSuspendTimer();
    const ctx = this.ensureContext();

    this.stopCurrentSource();

    const clampedOffset = Math.max(
      0,
      Math.min(offsetSec, Math.max(0, this.currentBuffer.duration - 0.01)),
    );
    const source = scheduled?.source ?? ctx.createBufferSource();
    if (!scheduled) {
      source.buffer = this.currentBuffer;
      source.playbackRate.value = this.playbackRate;
      if (this.gainNode !== null) {
        source.connect(this.gainNode);
      } else {
        source.connect(ctx.destination);
      }
    }
    this.applyGain();

    const gen = this.playGeneration;
    source.addEventListener(
      "ended",
      () => {
        if (this.playGeneration !== gen || !this.isPlaying) return;
        this.isPlaying = false;
        this.offsetSec = this.currentBuffer?.duration ?? 0;
        this.currentSource = null;
        source.disconnect();
        this.scheduleSuspendWhenIdle();
        this.updateMediaSession(this.currentTrack);
        this.emit();
        this.onTrackEndedAdvance();
      },
      { once: true },
    );

    this.offsetSec = clampedOffset;
    this.startedAtCtxSec = scheduled?.start ?? ctx.currentTime;
    this.isPlaying = true;
    this.currentSource = source;
    if (ctx.state === "suspended")
      void ctx.resume().catch(() => {
        if (this.currentSource === source) this.pause();
      });
    if (!scheduled) source.start(0, clampedOffset);
    this.updateMediaSession(this.currentTrack);
    this.emit();
  }

  async loadAndPlay(track: Track, nextTrack?: Track, startPositionMs = 0): Promise<void> {
    const gen = ++this.playGeneration;
    this.clearSuspendTimer();
    const armed = this.nextBuffer?.trackId === track.id ? this.nextBuffer.buffer : null;
    const scheduled =
      armed &&
      startPositionMs === 0 &&
      this.scheduled &&
      this.ctx &&
      this.ctx.currentTime >= this.scheduled.start
        ? this.scheduled
        : null;
    if (scheduled) this.scheduled = null;
    this.stopLookahead();
    this.nextTrack = nextTrack;
    this.currentBuffer = null;
    this.stopCurrentSource();
    this.currentTrack = track;
    this.isPlaying = false;
    this.isLoading = true;
    this.errorMessage = null;
    this.offsetSec = startPositionMs / 1_000;
    this.emit();

    try {
      const ctx = this.ensureContext();
      if (ctx.state === "suspended") {
        await ctx.resume();
      }

      let decoded: AudioBuffer;
      if (armed) {
        decoded = armed;
      } else {
        if (gen !== this.playGeneration) return;
        const raw = await this.cache.fetchAndCache(track.id);
        if (gen !== this.playGeneration) return;
        decoded = await ctx.decodeAudioData(raw.slice(0));
      }

      if (this.playGeneration !== gen) return;
      this.currentBuffer = decoded;
      this.isLoading = false;
      this.startBufferAt(this.offsetSec, scheduled);

      this.prepareNext();
    } catch (error) {
      if (this.playGeneration !== gen) return;
      this.isLoading = false;
      this.isPlaying = false;
      this.scheduleSuspendWhenIdle();
      this.errorMessage = error instanceof Error ? error.message : "Could not decode audio track.";
      this.emit();
    }
  }

  private prepareNext() {
    if (!this.nextTrack || this.nextBuffer || this.lookahead || !this.ctx) return;
    const track = this.nextTrack;
    const ctx = this.ctx;
    // Web Audio decodes to float PCM at the context sample rate.
    const canDecode =
      track.durationMs > 0 &&
      (track.durationMs / 1000) * ctx.sampleRate * 2 * 4 <= DEFAULT_PREFETCH_BYTE_BUDGET;
    const controller = new AbortController();
    this.lookahead = controller;
    void this.cache
      .lookAhead(track, controller.signal)
      .then(async (raw) => {
        if (!raw || controller.signal.aborted) return;
        if (!canDecode) {
          this.emit();
          return;
        }
        const buffer = await ctx.decodeAudioData(raw);
        if (controller.signal.aborted) return;
        if (buffer.length * buffer.numberOfChannels * 4 <= DEFAULT_PREFETCH_BYTE_BUDGET)
          this.nextBuffer = { trackId: track.id, buffer };
        this.scheduleTransition();
        this.emit();
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.lookahead === controller) this.lookahead = null;
      });
  }

  pause(): void {
    if (!this.isPlaying && !this.isLoading) return;
    this.isLoading = false;
    this.stopLookahead();
    this.offsetSec = this.getPositionMs() / 1_000;
    this.playGeneration += 1;
    this.stopCurrentSource();
    this.isPlaying = false;
    this.updateMediaSession(this.currentTrack);
    this.scheduleSuspendWhenIdle();
    this.emit();
  }

  resume(): void {
    if (this.isPlaying || this.currentBuffer === null) return;
    this.playGeneration += 1;
    this.startBufferAt(this.offsetSec >= this.currentBuffer.duration ? 0 : this.offsetSec);
    this.prepareNext();
  }

  seekTo(positionMs: number): void {
    const targetSec = Math.max(0, positionMs / 1_000);
    if (this.isPlaying && this.currentBuffer !== null) {
      this.playGeneration += 1;
      this.unschedule();
      this.startBufferAt(targetSec);
      this.scheduleTransition();
      return;
    }
    this.offsetSec = targetSec;
    this.emit();
  }

  setVolume(nextVolume: number): void {
    this.volume = Math.max(0, Math.min(1, nextVolume));
    this.applyGain();
    this.emit();
  }

  setReplayGainMode(mode: ReplayGainMode): void {
    this.replayGainMode = mode;
    this.applyGain();
    this.emit();
  }

  setPlaybackRate(rate: number): void {
    const clamped = Math.max(0.5, Math.min(2, rate));
    if (this.isPlaying && this.ctx !== null) {
      this.offsetSec = this.getPositionMs() / 1_000;
      this.startedAtCtxSec = this.ctx.currentTime;
      if (this.currentSource !== null) {
        this.currentSource.playbackRate.setValueAtTime(clamped, this.ctx.currentTime);
      }
    }
    this.playbackRate = clamped;
    this.scheduleTransition();
    this.emit();
  }
}

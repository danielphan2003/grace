// @effect-diagnostics globalTimers:off globalDate:off -- Web Audio playback engine drives browser AudioContext, MediaSession, timers, and stream ticket expiry.
import { DEFAULT_PREFETCH_BYTE_BUDGET } from "@grace/domain";
import type { Track, TrackId } from "@grace/contracts";

import { audioRevisionOf } from "@grace/client-runtime";
import { isLocalTrackId } from "./LocalLibrary.ts";
import { getNetworkProfile, isPrivateOrLocalOrigin, type OpfsAudioCache } from "./OpfsCache.ts";
import { findRemoteConnectionForUrl } from "./webAuth.ts";
import { fetchWithRemoteAuth } from "./webHost.ts";

export type ReplayGainMode = "track" | "album" | "off";

const DESKTOP_PCM_BYTE_BUDGET = 64 * 1024 * 1024;
const LOOKAHEAD_PLAYBACK_THRESHOLD_MS = 15_000;
const LOOKAHEAD_COMMIT_WINDOW_MS = 30_000;
const STREAM_TICKET_REFRESH_MARGIN_MS = 5_000;
const OPUS_SAMPLE_RATE = 48_000;
const PUBLIC_LOOKAHEAD_DOWNLINK_UTILIZATION = 0.25;
const PUBLIC_LOOKAHEAD_DOWNLOAD_SAFETY_MS = 6_000;
const PUBLIC_LOOKAHEAD_HIGH_RTT_MS = 300;
const PUBLIC_LOOKAHEAD_HIGH_RTT_UTILIZATION_FACTOR = 0.5;
const PUBLIC_LOOKAHEAD_MIN_DOWNLINK_UTILIZATION = 0.1;
const PUBLIC_LOOKAHEAD_EFFECTIVE_TYPE_CAPS_MBPS: Readonly<Record<string, number>> = {
  "slow-2g": 0.05,
  "2g": 0.25,
  "3g": 1.5,
};
const MEDIA_HANDOFF_WAKE_LEAD_MS = 500;
const MEDIA_HANDOFF_PREROLL_MS = 120;
const MEDIA_HANDOFF_FADE_MS = 120;
const MEDIA_HANDOFF_MIN_BUFFER_AHEAD_SEC = 0.2;
const MEDIA_HANDOFF_ADOPT_GRACE_MS = 500;
const MEDIA_TRANSITION_RESUME_TIMEOUT_MS = 150;
const MEDIA_GESTURE_PRIME_TIMEOUT_MS = 250;
const MEDIA_END_EPSILON_SEC = 0.02;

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

const replayGainForMode = (
  track: Track | undefined,
  mode: ReplayGainMode,
): { readonly db: number | undefined; readonly peak: number | undefined } => {
  const albumMode = mode === "album";
  return {
    db: albumMode
      ? (track?.replayGainAlbumDb ?? track?.replayGainTrackDb)
      : (track?.replayGainTrackDb ?? track?.replayGainAlbumDb),
    peak: albumMode
      ? (track?.replayGainAlbumPeak ?? track?.replayGainTrackPeak)
      : (track?.replayGainTrackPeak ?? track?.replayGainAlbumPeak),
  };
};

const computeReplayGainDb = (track: Track | undefined, mode: ReplayGainMode): number => {
  if (track === undefined || mode === "off") return 0;
  return replayGainForMode(track, mode).db ?? 0;
};

const computeLinearGain = (gainDb: number, peak: number | undefined, volume: number): number => {
  let linear = 10 ** (gainDb / 20);
  if (peak !== undefined && peak > 0 && linear * peak > 1) {
    linear = 1 / peak;
  }
  return Math.max(0, Math.min(2, linear * volume));
};

const codecMimeType = (track: Track, isOpus: boolean): string => {
  if (isOpus || track.codec === "opus") return "audio/ogg";
  switch (track.codec) {
    case "flac":
      return "audio/flac";
    case "mp3":
      return "audio/mpeg";
    case "aac":
    case "alac":
      return "audio/mp4";
    case "wav":
      return "audio/wav";
  }
  return "application/octet-stream";
};

type AudioContextConstructor = new () => AudioContext;
type OfflineAudioContextConstructor = new (
  channels: number,
  length: number,
  sampleRate: number,
) => OfflineAudioContext;

const audioContextConstructor = (): AudioContextConstructor | undefined => {
  const scope = globalThis as typeof globalThis & {
    readonly AudioContext?: AudioContextConstructor;
    readonly webkitAudioContext?: AudioContextConstructor;
  };
  if (typeof scope.AudioContext === "function") return scope.AudioContext;
  if (typeof scope.webkitAudioContext === "function") return scope.webkitAudioContext;
  return undefined;
};

const offlineAudioContextConstructor = (): OfflineAudioContextConstructor | undefined => {
  const scope = globalThis as typeof globalThis & {
    readonly OfflineAudioContext?: OfflineAudioContextConstructor;
    readonly webkitOfflineAudioContext?: OfflineAudioContextConstructor;
  };
  if (typeof scope.OfflineAudioContext === "function") return scope.OfflineAudioContext;
  if (typeof scope.webkitOfflineAudioContext === "function") return scope.webkitOfflineAudioContext;
  return undefined;
};

export interface WebAudioEngineOptions {
  readonly hasLocalAudio?: (track: Track) => boolean;
  readonly readLocalAudio?: (track: Track) => Promise<Blob | null>;
  readonly fetchStream?: (track: Track, streamUrl: string) => Promise<Response>;
  readonly issueStreamTicket?: (
    track: Track,
    streamUrl: string,
  ) => Promise<{ readonly ticket: string; readonly expiresAtMs: number } | null>;
  readonly resolveCoverUrl?: (track: Track) => string | undefined;
  readonly publicLookaheadDownlinkUtilization?: number;
  readonly publicLookaheadSafetyMs?: number;
  readonly mediaHandoffCrossfade?: boolean;
  readonly mediaHandoffPrerollMs?: number;
}

export class WebAudioEngine {
  private readonly cache: OpfsAudioCache;
  private readonly onSnapshot: (snapshot: AudioEngineSnapshot) => void;
  private readonly onTrackEndedAdvance: () => void;
  private readonly getStreamUrl: (track: Track) => string;
  private readonly onTranscodeFallback: (() => void) | undefined;
  private readonly hasLocalAudio: ((track: Track) => boolean) | undefined;
  private readonly readLocalAudio: ((track: Track) => Promise<Blob | null>) | undefined;
  private readonly fetchStream:
    | ((track: Track, streamUrl: string) => Promise<Response>)
    | undefined;
  private readonly issueStreamTicket:
    | ((
        track: Track,
        streamUrl: string,
      ) => Promise<{ readonly ticket: string; readonly expiresAtMs: number } | null>)
    | undefined;
  private readonly resolveCoverUrl: ((track: Track) => string | undefined) | undefined;
  private readonly publicLookaheadDownlinkUtilization: number;
  private readonly publicLookaheadSafetyMs: number;
  private readonly mediaHandoffCrossfadeEnabled: boolean;
  private readonly mediaHandoffPrerollMs: number;
  private readonly mediaMimeSupport = new Map<string, boolean>();

  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private currentSource: AudioBufferSourceNode | null = null;
  private currentSourceGain: GainNode | null = null;
  private currentBuffer: AudioBuffer | null = null;
  private currentTrack: Track | undefined;
  private currentAudioStale = false;
  private nextBuffer: { readonly trackId: TrackId; readonly buffer: AudioBuffer } | null = null;

  private isPlaying = false;
  private isLoading = false;
  private startedAtCtxSec = 0;
  private offsetSec = 0;
  private volume = 0.85;
  private playbackRate = 1;
  private replayGainMode: ReplayGainMode = "track";
  private errorMessage: string | null = null;
  private mediaSessionArtworkSrc: string | undefined;
  private playGeneration = 0;
  private loadAbort: AbortController | null = null;
  private lookahead: AbortController | null = null;
  private lookaheadTimer: ReturnType<typeof setTimeout> | null = null;
  private mediaCommitTimer: ReturnType<typeof setTimeout> | null = null;
  private mediaHandoffTimer: ReturnType<typeof setTimeout> | null = null;
  private mediaAdoptTimer: ReturnType<typeof setTimeout> | null = null;
  private mediaHandoffResumeToken = 0;
  private contextResumeBlocked = false;
  private contextResumeAttemptToken = 0;
  private visibilityListenerAttached = false;
  private suspendTimer: ReturnType<typeof setTimeout> | null = null;
  private nextTrack: Track | undefined;
  private scheduled: {
    readonly source: AudioBufferSourceNode;
    readonly start: number;
    readonly trackId?: TrackId;
    readonly gain?: GainNode;
  } | null = null;
  private activeMedia: {
    readonly trackId: TrackId;
    readonly audio: HTMLAudioElement;
    readonly objectUrl: string | null;
    readonly cleanup: () => void;
    readonly isStreamTicketExpired?: () => boolean;
    readonly refreshStreamTicket?: (positionSec?: number) => Promise<boolean>;
    readonly failStream?: () => void;
    readonly isEnded?: () => boolean;
    readonly resync?: () => void;
  } | null = null;
  private nextMedia: {
    readonly trackId: TrackId;
    readonly audio: HTMLAudioElement;
    readonly objectUrl: string | null;
    readonly ticketed?: boolean;
    readonly ticketExpiresAtMs?: number;
  } | null = null;

  private getDecodedPcmBudgetBytes(): number {
    if (typeof navigator !== "undefined" && navigator.maxTouchPoints === 0) {
      return DESKTOP_PCM_BYTE_BUDGET;
    }
    return DEFAULT_PREFETCH_BYTE_BUDGET;
  }

  private decodedPcmBytes(durationMs: number, sampleRate: number): number {
    return (durationMs / 1_000) * sampleRate * 2 * 4;
  }

  private exceedsDecodedPcmBudget(track: Track): boolean {
    if (track.durationMs <= 0) return true;
    const budget = this.getDecodedPcmBudgetBytes();
    if (this.ctx !== null) {
      return this.decodedPcmBytes(track.durationMs, this.ctx.sampleRate) > budget;
    }
    const trackRate =
      track.sampleRateHz !== undefined && track.sampleRateHz > 0 ? track.sampleRateHz : 48_000;
    if (this.decodedPcmBytes(track.durationMs, trackRate) > budget) return true;
    const conservativeRate = Math.max(trackRate, 48_000);
    if (this.decodedPcmBytes(track.durationMs, conservativeRate) <= budget) return false;
    try {
      return this.decodedPcmBytes(track.durationMs, this.ensureContext().sampleRate) > budget;
    } catch {
      return true;
    }
  }

  private disposeMedia(
    media: {
      readonly audio: HTMLAudioElement;
      readonly objectUrl: string | null;
      readonly cleanup?: () => void;
    } | null,
  ): void {
    if (!media) return;
    media.cleanup?.();
    media.audio.pause();
    media.audio.removeAttribute("src");
    media.audio.load();
    if (media.objectUrl !== null) {
      URL.revokeObjectURL(media.objectUrl);
    }
  }

  private disposeScheduledSource(scheduled: NonNullable<WebAudioEngine["scheduled"]>): void {
    try {
      scheduled.source.stop();
    } catch {
      // Scheduled source may have already finished or never started.
    }
    try {
      scheduled.source.disconnect();
    } catch {
      // Source may already be disconnected.
    }
    if (scheduled.gain !== undefined) {
      try {
        scheduled.gain.disconnect();
      } catch {
        // Gain node may already be disconnected.
      }
    }
  }
  private unschedule() {
    const scheduled = this.scheduled;
    if (!scheduled) return;
    this.scheduled = null;
    this.disposeScheduledSource(scheduled);
  }
  private scheduleTransition() {
    this.unschedule();
    if (!this.ctx || !this.currentBuffer || !this.nextBuffer || !this.isPlaying) return;
    const start =
      this.startedAtCtxSec + (this.currentBuffer.duration - this.offsetSec) / this.playbackRate;
    if (start <= this.ctx.currentTime) return;
    const source = this.ctx.createBufferSource();
    source.buffer = this.nextBuffer.buffer;
    source.playbackRate.value = this.playbackRate;
    source.connect(this.gainNode!);
    source.start(start);
    this.scheduled = { source, start, trackId: this.nextBuffer.trackId };
  }
  private clearMediaHandoffTimer(): void {
    if (this.mediaHandoffTimer !== null) {
      clearTimeout(this.mediaHandoffTimer);
      this.mediaHandoffTimer = null;
    }
    this.mediaHandoffResumeToken += 1;
  }
  private clearMediaAdoptTimer(): void {
    if (this.mediaAdoptTimer !== null) {
      clearTimeout(this.mediaAdoptTimer);
      this.mediaAdoptTimer = null;
    }
  }
  private armMediaAdoptWatchdog(scheduled: NonNullable<WebAudioEngine["scheduled"]>): void {
    this.clearMediaAdoptTimer();
    const gen = this.playGeneration;
    this.mediaAdoptTimer = setTimeout(() => {
      this.mediaAdoptTimer = null;
      if (this.playGeneration !== gen) return;
      if (this.scheduled !== scheduled) return;
      this.unschedule();
    }, MEDIA_HANDOFF_ADOPT_GRACE_MS);
  }
  private hasMediaHandoffCandidate(): boolean {
    return this.isPlaying && this.activeMedia !== null && this.nextBuffer !== null;
  }
  private isActiveMediaBufferHealthy(): boolean {
    const audio = this.activeMedia?.audio;
    if (audio === null || audio === undefined) return false;
    const currentSec = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const durationSec =
      Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : undefined;
    if (durationSec !== undefined && durationSec - currentSec <= MEDIA_END_EPSILON_SEC) return true;
    const buffered = (audio as HTMLAudioElement & { readonly buffered?: TimeRanges }).buffered;
    if (buffered === undefined || buffered === null) return true;
    if (buffered.length <= 0) return false;
    let bufferedEnd = 0;
    for (let i = 0; i < buffered.length; i += 1) {
      const start = buffered.start(i);
      const end = buffered.end(i);
      if (start <= currentSec + 0.05 && end >= currentSec - 0.05) {
        bufferedEnd = Math.max(bufferedEnd, end);
      }
    }
    if (bufferedEnd <= 0) return false;
    const timeToEndSec =
      durationSec === undefined
        ? MEDIA_HANDOFF_MIN_BUFFER_AHEAD_SEC
        : Math.max(0, durationSec - currentSec);
    const neededAheadSec = Math.min(MEDIA_HANDOFF_MIN_BUFFER_AHEAD_SEC, timeToEndSec);
    return bufferedEnd - currentSec >= neededAheadSec - 0.01;
  }
  private armMediaHandoffTimer(
    delayMs: number,
    trackId: TrackId,
    gen: number,
    token: number,
  ): void {
    if (this.mediaHandoffTimer !== null) {
      clearTimeout(this.mediaHandoffTimer);
    }
    this.mediaHandoffTimer = setTimeout(
      () => {
        this.mediaHandoffTimer = null;
        if (token !== this.mediaHandoffResumeToken) return;
        if (this.playGeneration !== gen || !this.hasMediaHandoffCandidate()) return;
        if (this.nextBuffer?.trackId !== trackId || this.scheduled !== null) return;
        void this.prepareMediaHandoff(trackId, gen, token);
      },
      Math.max(0, Math.round(delayMs)),
    );
  }
  private scheduleMediaHandoff(): void {
    this.clearMediaHandoffTimer();
    if (!this.mediaHandoffCrossfadeEnabled) return;
    if (!this.hasMediaHandoffCandidate()) return;
    this.unschedule();
    if (!this.isActiveMediaBufferHealthy()) return;
    if (this.ctx !== null && this.ctx.state === "running") {
      this.contextResumeBlocked = false;
    }
    if (this.ctx !== null && this.ctx.state !== "running" && this.contextResumeBlocked) return;
    const remainingMs = this.computeRemainingTrackMs();
    if (remainingMs === null) return;
    const trackId = this.nextBuffer!.trackId;
    const rate = Math.max(0.5, this.playbackRate);
    const prerollMs = this.mediaHandoffPrerollMs;
    const wakeLeadMs =
      this.ctx?.state === "running" ? prerollMs : Math.max(MEDIA_HANDOFF_WAKE_LEAD_MS, prerollMs);
    const token = this.mediaHandoffResumeToken;
    const gen = this.playGeneration;
    this.armMediaHandoffTimer((remainingMs - wakeLeadMs) / rate, trackId, gen, token);
  }
  private async prepareMediaHandoff(trackId: TrackId, gen: number, token: number): Promise<void> {
    if (!this.mediaHandoffCrossfadeEnabled) return;
    if (!this.hasMediaHandoffCandidate()) return;
    if (this.nextBuffer?.trackId !== trackId || this.scheduled !== null) return;
    if (!this.isActiveMediaBufferHealthy()) return;
    if (this.activeMedia?.isEnded?.() === true) {
      this.activeMedia.resync?.();
      return;
    }
    const ctx = this.ctx;
    if (ctx === null) return;
    if (ctx.state !== "running") {
      if (this.contextResumeBlocked) return;
      const resumed = await this.resumeContextForTransition(ctx);
      if (token !== this.mediaHandoffResumeToken) return;
      if (!resumed) return;
      if (this.playGeneration !== gen || !this.hasMediaHandoffCandidate()) return;
      if (this.nextBuffer?.trackId !== trackId || this.scheduled !== null) return;
      if (!this.isActiveMediaBufferHealthy()) return;
      if (this.activeMedia?.isEnded?.() === true) {
        this.activeMedia.resync?.();
        return;
      }
    }
    const remainingMs = this.computeRemainingTrackMs();
    if (remainingMs === null) return;
    const rate = Math.max(0.5, this.playbackRate);
    if (remainingMs > this.mediaHandoffPrerollMs + 25) {
      this.armMediaHandoffTimer(
        (remainingMs - this.mediaHandoffPrerollMs) / rate,
        trackId,
        gen,
        token,
      );
      return;
    }
    this.startMediaHandoffSource(trackId, token);
  }
  private startMediaHandoffSource(trackId: TrackId, token: number): void {
    if (!this.mediaHandoffCrossfadeEnabled) return;
    if (token !== this.mediaHandoffResumeToken) return;
    if (!this.hasMediaHandoffCandidate() || this.scheduled !== null) return;
    if (this.nextBuffer?.trackId !== trackId) return;
    if (!this.isActiveMediaBufferHealthy()) return;
    const ctx = this.ctx;
    const next = this.nextBuffer;
    if (ctx === null || ctx.state !== "running" || next === null) return;
    const source = ctx.createBufferSource();
    source.buffer = next.buffer;
    source.playbackRate.value = this.playbackRate;
    const handoffGain = ctx.createGain();
    const now = ctx.currentTime;
    handoffGain.gain.cancelScheduledValues(now);
    handoffGain.gain.setValueAtTime(0, now);
    handoffGain.gain.linearRampToValueAtTime(1, now + MEDIA_HANDOFF_FADE_MS / 1_000);
    source.connect(handoffGain);
    handoffGain.connect(this.gainNode!);
    source.start(now);
    this.scheduled = { source, start: now, trackId: next.trackId, gain: handoffGain };
  }
  reset(track?: Track, positionMs = 0) {
    this.pause();
    this.currentAudioStale = false;
    this.invalidateLookahead();
    this.disposeMedia(this.activeMedia);
    this.activeMedia = null;
    this.currentBuffer = null;
    this.nextBuffer = null;
    this.currentTrack = track;
    this.errorMessage = null;
    this.offsetSec = positionMs / 1000;
    this.updateMediaSession(track);
    this.emit();
  }
  private clearLookaheadTimer(): void {
    if (this.lookaheadTimer !== null) {
      clearTimeout(this.lookaheadTimer);
      this.lookaheadTimer = null;
    }
  }
  private clearMediaCommitTimer(): void {
    if (this.mediaCommitTimer !== null) {
      clearTimeout(this.mediaCommitTimer);
      this.mediaCommitTimer = null;
    }
  }
  private clearLookaheadTimers(): void {
    this.clearLookaheadTimer();
    this.clearMediaCommitTimer();
    this.clearMediaHandoffTimer();
    this.clearMediaAdoptTimer();
  }
  private stopLookahead() {
    this.clearLookaheadTimers();
    this.unschedule();
    this.lookahead?.abort();
    this.lookahead = null;
    this.nextBuffer = null;
    this.disposeMedia(this.nextMedia);
    this.nextMedia = null;
  }
  invalidateLookahead() {
    this.stopLookahead();
    this.nextTrack = undefined;
  }
  constructor(
    cache: OpfsAudioCache,
    onSnapshot: (snapshot: AudioEngineSnapshot) => void,
    onTrackEndedAdvance: () => void,
    getStreamUrl: (track: Track) => string = (track) =>
      `/api/tracks/${encodeURIComponent(track.id)}/stream`,
    onTranscodeFallback?: () => void,
    options?: WebAudioEngineOptions,
  ) {
    this.cache = cache;
    this.onSnapshot = onSnapshot;
    this.onTrackEndedAdvance = onTrackEndedAdvance;
    this.getStreamUrl = getStreamUrl;
    this.onTranscodeFallback = onTranscodeFallback;
    this.hasLocalAudio = options?.hasLocalAudio;
    this.readLocalAudio = options?.readLocalAudio;
    this.fetchStream = options?.fetchStream;
    this.issueStreamTicket = options?.issueStreamTicket;
    this.resolveCoverUrl = options?.resolveCoverUrl;
    const utilization = options?.publicLookaheadDownlinkUtilization;
    this.publicLookaheadDownlinkUtilization =
      utilization !== undefined && Number.isFinite(utilization) && utilization > 0
        ? Math.min(1, utilization)
        : PUBLIC_LOOKAHEAD_DOWNLINK_UTILIZATION;
    const safetyMs = options?.publicLookaheadSafetyMs;
    this.publicLookaheadSafetyMs =
      safetyMs !== undefined && Number.isFinite(safetyMs) && safetyMs >= 0
        ? safetyMs
        : PUBLIC_LOOKAHEAD_DOWNLOAD_SAFETY_MS;
    this.mediaHandoffCrossfadeEnabled = options?.mediaHandoffCrossfade !== false;
    const prerollMs = options?.mediaHandoffPrerollMs;
    this.mediaHandoffPrerollMs =
      prerollMs !== undefined && Number.isFinite(prerollMs)
        ? Math.max(0, Math.min(500, prerollMs))
        : MEDIA_HANDOFF_PREROLL_MS;
  }

  private isLocalAudioTrack(track: Track): boolean {
    return this.hasLocalAudio ? this.hasLocalAudio(track) : isLocalTrackId(track.id);
  }

  clearError(): void {
    if (this.errorMessage === null) return;
    this.errorMessage = null;
    this.emit();
  }

  private attachContextStateListener(ctx: AudioContext): void {
    const target = ctx as AudioContext & {
      readonly addEventListener?: (type: string, listener: () => void) => void;
    };
    if (typeof target.addEventListener !== "function") return;
    try {
      target.addEventListener("statechange", () => {
        if (this.ctx !== ctx || ctx.state !== "running") return;
        this.contextResumeBlocked = false;
        if (this.isPlaying && this.hasMediaHandoffCandidate() && this.scheduled === null) {
          this.scheduleMediaHandoff();
        }
      });
    } catch {
      // Some AudioContext implementations do not support statechange listeners.
    }
  }

  private ensureContext(): AudioContext {
    if (this.ctx === null || this.ctx.state === "closed") {
      const Ctor = audioContextConstructor();
      if (Ctor === undefined) throw new Error("AudioContext unavailable.");
      const ctx = new Ctor();
      this.ctx = ctx;
      this.gainNode = ctx.createGain();
      this.gainNode.connect(ctx.destination);
      this.contextResumeBlocked = false;
      this.attachContextStateListener(ctx);
    }
    return this.ctx;
  }

  private primeAudioContextForGesture(): void {
    if (audioContextConstructor() === undefined) return;
    try {
      const ctx = this.ensureContext();
      if (ctx.state === "running") {
        this.contextResumeBlocked = false;
        return;
      }
      void this.attemptContextResume(ctx, MEDIA_GESTURE_PRIME_TIMEOUT_MS);
    } catch {
      // AudioContext may be unavailable or blocked before an unlockable gesture.
    }
  }

  private attemptContextResume(ctx: AudioContext, timeoutMs: number): Promise<boolean> {
    const token = ++this.contextResumeAttemptToken;
    let resumePromise: Promise<void>;
    try {
      resumePromise = ctx.resume();
    } catch {
      if (token === this.contextResumeAttemptToken) this.contextResumeBlocked = true;
      return Promise.resolve(false);
    }
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const resumed = Promise.resolve(resumePromise).then(
      () => {
        // A fulfilled resume unlocks the gesture even if idle suspend runs immediately afterwards.
        this.contextResumeBlocked = false;
        return ctx.state === "running";
      },
      () => {
        if (token === this.contextResumeAttemptToken) this.contextResumeBlocked = true;
        return false;
      },
    );
    const timedOut = new Promise<boolean>((resolve) => {
      timeout = setTimeout(() => {
        timeout = null;
        if (token === this.contextResumeAttemptToken) this.contextResumeBlocked = true;
        resolve(false);
      }, timeoutMs);
    });
    return Promise.race([resumed, timedOut]).finally(() => {
      if (timeout !== null) clearTimeout(timeout);
    });
  }

  private async resumeContextForTransition(ctx: AudioContext): Promise<boolean> {
    if (ctx.state === "running") {
      this.contextResumeBlocked = false;
      return true;
    }
    return await this.attemptContextResume(ctx, MEDIA_TRANSITION_RESUME_TIMEOUT_MS);
  }

  private decodeSampleRateFor(track: Track, contextSampleRate: number): number {
    if (track.codec === "opus") return OPUS_SAMPLE_RATE;
    if (track.sampleRateHz !== undefined && track.sampleRateHz > 0) return track.sampleRateHz;
    return contextSampleRate;
  }

  private async decodeTrackAudio(
    ctx: AudioContext,
    track: Track,
    raw: ArrayBuffer,
  ): Promise<AudioBuffer> {
    const decodeRate = this.decodeSampleRateFor(track, ctx.sampleRate);
    const OfflineCtor = offlineAudioContextConstructor();
    if (decodeRate !== ctx.sampleRate && OfflineCtor !== undefined) {
      try {
        const offline = new OfflineCtor(2, 1, decodeRate);
        return await offline.decodeAudioData(raw);
      } catch {
        // Fall back to the playback context when an offline decoder is unavailable or rejects.
      }
    }
    return await ctx.decodeAudioData(raw);
  }

  private applyGain(): number {
    const gainDb = computeReplayGainDb(this.currentTrack, this.replayGainMode);
    const { peak } = replayGainForMode(this.currentTrack, this.replayGainMode);
    const linear = computeLinearGain(gainDb, peak, this.volume);
    if (this.ctx !== null) {
      this.gainNode!.gain.setTargetAtTime(linear, this.ctx.currentTime, 0.015);
    }
    if (this.activeMedia !== null) {
      this.activeMedia.audio.volume = Math.max(0, Math.min(1, linear));
    }
    return gainDb;
  }

  private resolveMediaSessionCoverSrc(track: Track): string | undefined {
    if (this.resolveCoverUrl !== undefined) return this.resolveCoverUrl(track);
    return track.coverHash !== undefined && !this.isLocalAudioTrack(track)
      ? `/api/covers/${encodeURIComponent(track.coverHash)}?w=512`
      : undefined;
  }

  private applyMediaSessionMetadata(track: Track, coverSrc: string | undefined): void {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    if (ms === null || ms === undefined) return;
    this.mediaSessionArtworkSrc = coverSrc;
    if (typeof MediaMetadata !== "undefined") {
      try {
        ms.metadata = new MediaMetadata({
          title: track.title,
          artist: track.artist,
          album: track.album,
          artwork:
            coverSrc !== undefined
              ? [
                  {
                    src: coverSrc,
                    sizes: "512x512",
                  },
                ]
              : [],
        });
      } catch {
        // Skip metadata when MediaMetadata rejects browser-specific fields.
      }
    }
    try {
      ms.playbackState = this.isPlaying ? "playing" : "paused";
    } catch {
      // Some browsers expose a partial Media Session implementation.
    }
  }

  private updateMediaSession(track: Track | undefined): void {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    if (ms === null || ms === undefined) return;
    if (track === undefined) {
      this.mediaSessionArtworkSrc = undefined;
      try {
        ms.metadata = null;
      } catch {
        // Media Session metadata may be read-only or unavailable.
      }
      return;
    }
    this.applyMediaSessionMetadata(track, this.resolveMediaSessionCoverSrc(track));
  }

  refreshMediaSession(): void {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    if (ms === null || ms === undefined) return;
    const track = this.currentTrack;
    if (track === undefined) return;
    const coverSrc = this.resolveMediaSessionCoverSrc(track);
    if (coverSrc === this.mediaSessionArtworkSrc) return;
    this.applyMediaSessionMetadata(track, coverSrc);
  }

  private mediaCanPlayMimeType(mime: string): boolean {
    const cached = this.mediaMimeSupport.get(mime);
    if (cached !== undefined) return cached;
    let supported = true;
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      try {
        const probe = document.createElement("audio") as HTMLAudioElement | null;
        if (probe !== null && typeof probe.canPlayType === "function") {
          const result = probe.canPlayType(mime);
          if (typeof result === "string") supported = result.length > 0;
        }
      } catch {
        supported = true;
      }
    }
    this.mediaMimeSupport.set(mime, supported);
    return supported;
  }

  private mediaCanPlayTrack(track: Track, streamUrl?: string): boolean {
    const url = streamUrl ?? (this.isLocalAudioTrack(track) ? "" : this.getStreamUrl(track));
    const isOpus = url.includes("format=opus") && !this.cache.isCached(track.id);
    return this.mediaCanPlayMimeType(codecMimeType(track, isOpus));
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
    if (ms === null || ms === undefined) return;
    const register = (
      action: Parameters<typeof ms.setActionHandler>[0],
      handler: Parameters<typeof ms.setActionHandler>[1],
    ) => {
      if (typeof ms.setActionHandler !== "function") return;
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Some browser environments omit specific Media Session actions.
      }
    };
    register("play", handlers.onPlay);
    register("pause", handlers.onPause);
    register("previoustrack", handlers.onPrev);
    register("nexttrack", handlers.onNext);
    register("seekto", (details) => {
      if (details.seekTime !== undefined) {
        handlers.onSeek(Math.round(details.seekTime * 1_000));
      }
    });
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
    if (this.currentSourceGain !== null) {
      try {
        this.currentSourceGain.disconnect();
      } catch {
        // Gain node may already be disconnected.
      }
      this.currentSourceGain = null;
    }
  }

  getLoadedTrackId(): TrackId | null {
    return this.currentBuffer !== null || this.activeMedia !== null
      ? (this.currentTrack?.id ?? null)
      : null;
  }

  getPositionMs(): number {
    if (this.activeMedia !== null) {
      const durationSec =
        Number.isFinite(this.activeMedia.audio.duration) && this.activeMedia.audio.duration > 0
          ? this.activeMedia.audio.duration
          : (this.currentTrack?.durationMs ?? 0) / 1_000;
      const rawSec = Number.isFinite(this.activeMedia.audio.currentTime)
        ? this.activeMedia.audio.currentTime
        : this.offsetSec;
      const rawMs = Math.max(0, Math.round(rawSec * 1_000));
      return durationSec > 0 ? Math.min(Math.round(durationSec * 1_000), rawMs) : rawMs;
    }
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

  private getCurrentDurationMs(): number {
    if (this.currentBuffer !== null) {
      return Math.round(this.currentBuffer.duration * 1_000);
    }
    if (
      this.activeMedia !== null &&
      Number.isFinite(this.activeMedia.audio.duration) &&
      this.activeMedia.audio.duration > 0
    ) {
      return Math.round(this.activeMedia.audio.duration * 1_000);
    }
    return this.currentTrack?.durationMs ?? 0;
  }

  getSnapshot(): AudioEngineSnapshot {
    return {
      isPlaying: this.isPlaying,
      isLoading: this.isLoading,
      positionMs: this.getPositionMs(),
      durationMs: this.getCurrentDurationMs(),
      volume: this.volume,
      playbackRate: this.playbackRate,
      replayGainMode: this.replayGainMode,
      appliedGainDb: computeReplayGainDb(this.currentTrack, this.replayGainMode),
      gaplessArmedTrackId: this.nextBuffer?.trackId ?? this.nextMedia?.trackId ?? null,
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

  private scheduleIdleSuspend(): void {
    this.clearSuspendTimer();
    if (this.ctx === null || this.ctx.state !== "running") return;
    this.suspendTimer = setTimeout(() => {
      this.suspendTimer = null;
      if (
        (!this.isPlaying || this.activeMedia !== null) &&
        this.ctx !== null &&
        this.ctx.state === "running"
      ) {
        void this.ctx.suspend().catch(() => undefined);
      }
    }, 1_500);
  }

  private ensureVisibilityListener(): void {
    if (this.visibilityListenerAttached) return;
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
    this.visibilityListenerAttached = true;
  }

  private readonly handleVisibilityChange = (): void => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden" || document.hidden === true) return;
    if (!this.isPlaying) return;
    if (this.activeMedia !== null) {
      this.activeMedia.resync?.();
      return;
    }
    if (this.currentBuffer !== null && this.currentSource !== null && this.ctx !== null) {
      const expectedEndSec =
        this.startedAtCtxSec + (this.currentBuffer.duration - this.offsetSec) / this.playbackRate;
      if (this.ctx.currentTime >= expectedEndSec) {
        this.finishBufferSource(this.currentSource, this.playGeneration);
        return;
      }
      if (this.nextBuffer !== null && this.scheduled === null) this.scheduleTransition();
    }
    if (!this.nextBuffer && !this.nextMedia && !this.lookahead) this.schedulePrepareNext();
    if (this.nextMedia !== null) this.scheduleMediaCommitTimer();
  };

  private finishBufferSource(source: AudioBufferSourceNode, gen: number): void {
    if (this.playGeneration !== gen || !this.isPlaying || this.currentSource !== source) return;
    this.clearLookaheadTimers();
    if (this.scheduled !== null) this.armMediaAdoptWatchdog(this.scheduled);
    this.isPlaying = false;
    this.offsetSec = this.currentBuffer?.duration ?? 0;
    this.currentSource = null;
    try {
      source.disconnect();
    } catch {
      // Source may already be disconnected.
    }
    if (this.currentSourceGain !== null) {
      try {
        this.currentSourceGain.disconnect();
      } catch {
        // Gain node may already be disconnected.
      }
      this.currentSourceGain = null;
    }
    this.scheduleIdleSuspend();
    this.updateMediaSession(this.currentTrack);
    this.emit();
    this.onTrackEndedAdvance();
  }

  private fallbackBufferToMedia(gen: number, positionMs: number): void {
    if (
      this.playGeneration !== gen ||
      this.currentTrack === undefined ||
      this.activeMedia !== null
    ) {
      return;
    }
    const track = this.currentTrack;
    const fallbackGen = ++this.playGeneration;
    this.isPlaying = false;
    this.isLoading = true;
    this.clearSuspendTimer();
    this.stopLookahead();
    this.stopCurrentSource();
    this.currentBuffer = null;
    this.offsetSec = Math.max(0, positionMs / 1_000);
    this.errorMessage = null;
    this.updateMediaSession(track);
    this.emit();
    void this.startMediaFallback(track, fallbackGen, null);
  }

  private startBufferAt(
    offsetSec: number,
    scheduled: typeof this.scheduled = null,
    options?: { readonly userGesture?: boolean },
  ): void {
    if (this.currentBuffer === null) return;
    this.clearSuspendTimer();
    this.ensureVisibilityListener();
    const ctx = this.ensureContext();

    this.stopCurrentSource();

    // Guard against throttled background tabs where a scheduled source already ended before JS resumed.
    let activeScheduled = scheduled;
    if (
      activeScheduled !== null &&
      ctx.currentTime >= activeScheduled.start + this.currentBuffer.duration / this.playbackRate
    ) {
      this.disposeScheduledSource(activeScheduled);
      activeScheduled = null;
    }

    const clampedOffset = Math.max(
      0,
      Math.min(offsetSec, Math.max(0, this.currentBuffer.duration - 0.01)),
    );
    if (ctx.state !== "running" && this.contextResumeBlocked && options?.userGesture !== true) {
      if (activeScheduled !== null) this.disposeScheduledSource(activeScheduled);
      this.offsetSec = clampedOffset;
      this.fallbackBufferToMedia(this.playGeneration, Math.round(clampedOffset * 1_000));
      return;
    }
    const source = activeScheduled?.source ?? ctx.createBufferSource();
    if (!activeScheduled) {
      source.buffer = this.currentBuffer;
      source.playbackRate.value = this.playbackRate;
      source.connect(this.gainNode!);
    } else if (activeScheduled.gain !== undefined) {
      this.currentSourceGain = activeScheduled.gain;
    }
    this.applyGain();

    const gen = this.playGeneration;
    source.addEventListener("ended", () => this.finishBufferSource(source, gen), { once: true });

    this.offsetSec = clampedOffset;
    this.startedAtCtxSec = activeScheduled?.start ?? ctx.currentTime;
    this.isPlaying = true;
    this.currentSource = source;
    if (ctx.state !== "running") {
      void this.resumeContextForTransition(ctx).then((resumed) => {
        if (this.playGeneration !== gen || this.currentSource !== source) return;
        if (resumed) return;
        this.fallbackBufferToMedia(gen, this.getPositionMs());
      });
    }
    if (!activeScheduled) source.start(0, clampedOffset);
    this.updateMediaSession(this.currentTrack);
    this.emit();
  }

  private async startMediaFallback(
    track: Track,
    gen: number,
    preloaded: {
      readonly trackId: TrackId;
      readonly audio: HTMLAudioElement;
      readonly objectUrl: string | null;
      readonly ticketed?: boolean;
      readonly ticketExpiresAtMs?: number;
    } | null,
  ): Promise<void> {
    this.ensureVisibilityListener();
    this.stopLookahead();
    this.stopCurrentSource();
    this.currentBuffer = null;
    if (this.ctx !== null && this.ctx.state === "running") {
      void this.ctx.suspend().catch(() => undefined);
    }
    const streamUrl = this.isLocalAudioTrack(track) ? "" : this.getStreamUrl(track);
    let ticketed = preloaded?.ticketed === true;
    let ticketExpiresAtMs = preloaded?.ticketExpiresAtMs ?? null;
    let audio = preloaded?.audio ?? null;
    let objectUrl = preloaded?.objectUrl ?? null;
    const abandonPending = () => {
      if (audio !== null && this.activeMedia?.audio !== audio) {
        this.disposeMedia({ audio, objectUrl });
        audio = null;
        objectUrl = null;
        return;
      }
      if (objectUrl !== null) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = null;
      }
    };
    try {
      if (audio === null) {
        if (streamUrl.length === 0) {
          const localBlob = (await this.readLocalAudio?.(track)) ?? null;
          if (this.playGeneration !== gen) {
            abandonPending();
            return;
          }
          if (localBlob === null) {
            throw new Error("Local audio file not found.");
          }
          audio = new Audio();
          audio.preload = "auto";
          objectUrl = URL.createObjectURL(localBlob);
          audio.src = objectUrl;
        } else {
          const cached = await this.cache.read(track.id, streamUrl);
          if (this.playGeneration !== gen) {
            abandonPending();
            return;
          }
          audio = new Audio();
          audio.preload = "auto";
          if (cached !== null) {
            objectUrl = URL.createObjectURL(
              new Blob([cached], { type: this.cachedAudioMimeType(track, streamUrl) }),
            );
            audio.src = objectUrl;
          } else if (this.isRemoteStream(streamUrl)) {
            const issued = await this.ticketedStreamUrl(track, streamUrl);
            if (this.playGeneration !== gen) {
              abandonPending();
              return;
            }
            if (issued !== null) {
              ticketed = true;
              ticketExpiresAtMs = issued.expiresAtMs;
              audio.src = issued.url;
            } else {
              const res = this.fetchStream
                ? await this.fetchStream(track, streamUrl)
                : await fetchWithRemoteAuth(streamUrl);
              if (this.playGeneration !== gen) {
                abandonPending();
                return;
              }
              if (!res.ok) {
                throw new Error(`Stream fetch failed (${res.status})`);
              }
              const blob = await res.blob();
              if (this.playGeneration !== gen) {
                abandonPending();
                return;
              }
              objectUrl = URL.createObjectURL(blob);
              audio.src = objectUrl;
            }
          } else {
            audio.src = streamUrl;
          }
        }
      } else {
        audio.preload = "auto";
      }
      const mediaAudio = audio;

      let targetSec = Math.max(0, this.offsetSec);
      let appliedTargetSeek = false;
      let active!: NonNullable<WebAudioEngine["activeMedia"]>;
      let ticketRefreshUsed = false;
      let ticketRefreshPromise: Promise<boolean> | null = null;
      let endedHandled = false;
      const mediaDurationSec = () =>
        Number.isFinite(mediaAudio.duration) && mediaAudio.duration > 0
          ? mediaAudio.duration
          : track.durationMs / 1_000;
      const isMediaEnded = () => {
        if ((mediaAudio as HTMLAudioElement & { readonly ended?: boolean }).ended === true) {
          return true;
        }
        const durationSec = mediaDurationSec();
        if (durationSec <= 0) return false;
        const currentSec = Number.isFinite(mediaAudio.currentTime) ? mediaAudio.currentTime : 0;
        return currentSec >= durationSec - MEDIA_END_EPSILON_SEC;
      };
      const failMedia = () => {
        if (this.activeMedia !== active) return;
        endedHandled = true;
        this.stopLookahead();
        this.isLoading = false;
        this.isPlaying = false;
        this.errorMessage = "Could not play audio stream.";
        this.disposeMedia(active);
        this.activeMedia = null;
        this.scheduleIdleSuspend();
        this.updateMediaSession(this.currentTrack);
        this.emit();
      };
      const finishEnded = () => {
        if (endedHandled) return;
        if (this.activeMedia !== active || !this.isPlaying) return;
        endedHandled = true;
        this.clearLookaheadTimers();
        if (this.scheduled !== null) this.armMediaAdoptWatchdog(this.scheduled);
        this.isPlaying = false;
        this.offsetSec = Number.isFinite(mediaAudio.duration)
          ? mediaAudio.duration
          : track.durationMs / 1_000;
        this.disposeMedia(active);
        this.activeMedia = null;
        this.scheduleIdleSuspend();
        this.updateMediaSession(this.currentTrack);
        this.emit();
        this.onTrackEndedAdvance();
      };
      const resync = () => {
        if (this.activeMedia !== active || !this.isPlaying || endedHandled) return;
        if (isMediaEnded()) {
          finishEnded();
          return;
        }
        if (this.nextBuffer !== null && this.scheduled === null) this.scheduleMediaHandoff();
        if (this.nextMedia !== null) {
          const remainingMs = this.computeRemainingTrackMs();
          if (remainingMs !== null && remainingMs <= LOOKAHEAD_COMMIT_WINDOW_MS) {
            this.nextMedia.audio.preload = "auto";
          } else if (this.mediaCommitTimer === null) {
            this.scheduleMediaCommitTimer();
          }
        }
        if (!this.nextBuffer && !this.nextMedia && !this.lookahead) this.schedulePrepareNext();
      };
      const onEnded = () => finishEnded();
      const onTimeUpdate = () => {
        if (this.activeMedia !== active || !this.isPlaying) return;
        if (isMediaEnded()) {
          finishEnded();
          return;
        }
        if (this.nextBuffer !== null && this.scheduled === null) this.scheduleMediaHandoff();
        if (this.nextMedia !== null) {
          const remainingMs = this.computeRemainingTrackMs();
          if (remainingMs !== null && remainingMs <= LOOKAHEAD_COMMIT_WINDOW_MS) {
            this.nextMedia.audio.preload = "auto";
          } else if (this.mediaCommitTimer === null) {
            this.scheduleMediaCommitTimer();
          }
        }
      };
      const onStalled = () => {
        if (this.activeMedia !== active || !this.isPlaying) return;
        if (this.scheduled !== null) this.unschedule();
        this.clearMediaHandoffTimer();
      };
      const onPlaying = () => {
        if (this.activeMedia !== active || !this.isPlaying) return;
        resync();
      };
      const refreshTicket = (seekPositionSec?: number): Promise<boolean> => {
        if (ticketRefreshUsed) return Promise.resolve(false);
        if (ticketRefreshPromise !== null) return ticketRefreshPromise;
        ticketRefreshUsed = true;
        ticketRefreshPromise = (async () => {
          const positionSec =
            seekPositionSec ??
            (Number.isFinite(mediaAudio.currentTime) ? mediaAudio.currentTime : this.offsetSec);
          const wasPlaying = this.isPlaying;
          if (streamUrl.length === 0) return false;
          const issued = await this.ticketedStreamUrl(track, streamUrl);
          if (this.playGeneration !== gen || this.activeMedia !== active) return true;
          if (issued === null) return false;
          ticketed = true;
          ticketExpiresAtMs = issued.expiresAtMs;
          targetSec = Math.max(0, positionSec);
          appliedTargetSeek = false;
          this.offsetSec = targetSec;
          mediaAudio.src = issued.url;
          mediaAudio.load();
          if (targetSec > 0 && mediaAudio.readyState >= 1) {
            appliedTargetSeek = true;
            mediaAudio.currentTime = targetSec;
          }
          if (wasPlaying) {
            try {
              await mediaAudio.play();
            } catch {
              return false;
            }
          }
          if (this.playGeneration !== gen || this.activeMedia !== active) return true;
          this.isLoading = false;
          this.isPlaying = wasPlaying;
          this.errorMessage = null;
          this.emit();
          return true;
        })().finally(() => {
          ticketRefreshPromise = null;
        });
        return ticketRefreshPromise;
      };
      const onError = () => {
        if (this.activeMedia !== active) return;
        if (ticketRefreshPromise !== null) return;
        if (
          ticketed &&
          ticketExpiresAtMs !== null &&
          this.isStreamTicketExpiredAt(ticketExpiresAtMs) &&
          !ticketRefreshUsed
        ) {
          void refreshTicket()
            .then((ok) => {
              if (ok) return;
              if (this.playGeneration !== gen || this.activeMedia !== active) return;
              failMedia();
            })
            .catch(() => {
              if (this.playGeneration !== gen || this.activeMedia !== active) return;
              failMedia();
            });
          return;
        }
        failMedia();
      };
      const emitResolvedDuration = () => {
        if (this.activeMedia !== active) return;
        if (Number.isFinite(mediaAudio.duration) && mediaAudio.duration > 0) {
          this.emit();
          if (this.isPlaying) {
            if (!this.nextBuffer && !this.nextMedia && !this.lookahead) {
              this.schedulePrepareNext();
            } else if (this.nextMedia !== null) {
              this.scheduleMediaCommitTimer();
            }
          }
        }
      };
      const onMetadata = () => {
        if (this.activeMedia !== active) return;
        if (targetSec > 0 && !appliedTargetSeek) {
          appliedTargetSeek = true;
          mediaAudio.currentTime = targetSec;
        }
        emitResolvedDuration();
      };
      const onDurationChange = () => {
        emitResolvedDuration();
      };

      active = {
        trackId: track.id,
        audio: mediaAudio,
        objectUrl,
        cleanup: () => {
          mediaAudio.removeEventListener("ended", onEnded);
          mediaAudio.removeEventListener("error", onError);
          mediaAudio.removeEventListener("loadedmetadata", onMetadata);
          mediaAudio.removeEventListener("durationchange", onDurationChange);
          mediaAudio.removeEventListener("timeupdate", onTimeUpdate);
          mediaAudio.removeEventListener("stalled", onStalled);
          mediaAudio.removeEventListener("waiting", onStalled);
          mediaAudio.removeEventListener("playing", onPlaying);
        },
        isEnded: isMediaEnded,
        resync,
        ...(ticketed
          ? {
              isStreamTicketExpired: () =>
                ticketExpiresAtMs !== null && this.isStreamTicketExpiredAt(ticketExpiresAtMs),
              refreshStreamTicket: (positionSec?: number) => refreshTicket(positionSec),
              failStream: failMedia,
            }
          : {}),
      };

      mediaAudio.addEventListener("ended", onEnded);
      mediaAudio.addEventListener("error", onError);
      mediaAudio.addEventListener("loadedmetadata", onMetadata);
      mediaAudio.addEventListener("durationchange", onDurationChange);
      mediaAudio.addEventListener("timeupdate", onTimeUpdate);
      mediaAudio.addEventListener("stalled", onStalled);
      mediaAudio.addEventListener("waiting", onStalled);
      mediaAudio.addEventListener("playing", onPlaying);
      if (targetSec > 0 && mediaAudio.readyState >= 1) {
        appliedTargetSeek = true;
        mediaAudio.currentTime = targetSec;
      }

      this.activeMedia = active;
      objectUrl = null;
      mediaAudio.playbackRate = this.playbackRate;
      this.applyGain();
      await mediaAudio.play();
      if (this.playGeneration !== gen) {
        if (this.activeMedia === active) {
          this.disposeMedia(active);
          this.activeMedia = null;
        }
        if (!this.isPlaying && !this.isLoading) {
          this.scheduleIdleSuspend();
        }
        return;
      }
      this.isLoading = false;
      this.isPlaying = true;
      this.scheduleIdleSuspend();
      this.updateMediaSession(this.currentTrack);
      this.emit();
      this.schedulePrepareNext();
    } catch (error) {
      if (audio !== null && this.activeMedia?.audio === audio) {
        this.disposeMedia(this.activeMedia);
        this.activeMedia = null;
      } else {
        abandonPending();
      }
      if (this.playGeneration !== gen) {
        if (!this.isPlaying && !this.isLoading) {
          this.scheduleIdleSuspend();
        }
        return;
      }
      this.isLoading = false;
      this.isPlaying = false;
      this.scheduleIdleSuspend();
      this.errorMessage = error instanceof Error ? error.message : "Could not play audio stream.";
      this.updateMediaSession(this.currentTrack);
      this.emit();
    }
  }

  async loadAndPlay(
    track: Track,
    nextTrack?: Track,
    startPositionMs = 0,
    options?: { readonly userGesture?: boolean },
  ): Promise<void> {
    const gen = ++this.playGeneration;
    if (options?.userGesture === true) {
      this.primeAudioContextForGesture();
    }
    this.loadAbort?.abort();
    const loadController = new AbortController();
    this.loadAbort = loadController;
    this.clearSuspendTimer();
    this.ensureVisibilityListener();
    const preloadedMedia = this.nextMedia?.trackId === track.id ? this.nextMedia : null;
    if (preloadedMedia !== null) this.nextMedia = null;
    const armed = this.nextBuffer?.trackId === track.id ? this.nextBuffer.buffer : null;
    let detachedScheduled =
      armed &&
      startPositionMs === 0 &&
      this.scheduled &&
      (this.scheduled.trackId === undefined || this.scheduled.trackId === track.id) &&
      this.ctx &&
      this.ctx.currentTime >= this.scheduled.start &&
      this.ctx.currentTime < this.scheduled.start + armed.duration / this.playbackRate
        ? this.scheduled
        : null;
    if (detachedScheduled !== null) this.scheduled = null;
    const disposeDetachedScheduled = () => {
      if (detachedScheduled === null) return;
      this.disposeScheduledSource(detachedScheduled);
      detachedScheduled = null;
    };
    let scheduledHandedOff = false;
    this.stopLookahead();
    this.nextTrack = nextTrack;
    this.disposeMedia(this.activeMedia);
    this.activeMedia = null;
    this.currentBuffer = null;
    this.stopCurrentSource();
    this.currentTrack = track;
    this.currentAudioStale = false;
    this.isPlaying = false;
    this.isLoading = true;
    this.errorMessage = null;
    this.offsetSec = startPositionMs / 1_000;
    this.updateMediaSession(track);
    this.emit();

    if (typeof Audio !== "undefined" && armed === null && this.mediaCanPlayTrack(track)) {
      await this.startMediaFallback(track, gen, preloadedMedia);
      if (this.loadAbort === loadController) this.loadAbort = null;
      return;
    }

    try {
      let ctx: AudioContext | null = null;
      try {
        ctx = this.ensureContext();
        if (ctx.state !== "running") {
          if (this.contextResumeBlocked && options?.userGesture !== true) {
            throw new Error("Audio context could not resume.");
          }
          const resumed = await this.resumeContextForTransition(ctx);
          if (this.playGeneration !== gen) return;
          if (!resumed) {
            throw new Error("Audio context could not resume.");
          }
        }
      } catch (contextError) {
        if (this.playGeneration !== gen) return;
        disposeDetachedScheduled();
        if (typeof Audio !== "undefined" && this.mediaCanPlayTrack(track)) {
          await this.startMediaFallback(track, gen, preloadedMedia);
          return;
        }
        throw contextError;
      }
      if (ctx === null) throw new Error("Audio context unavailable.");

      let decoded: AudioBuffer;
      if (armed) {
        decoded = armed;
      } else {
        if (gen !== this.playGeneration) return;
        let raw: ArrayBuffer;
        if (this.isLocalAudioTrack(track)) {
          const localBlob = (await this.readLocalAudio?.(track)) ?? null;
          if (gen !== this.playGeneration) return;
          if (localBlob === null) {
            throw new Error("Local audio file not found.");
          }
          raw = await localBlob.arrayBuffer();
        } else {
          raw = await this.cache.fetchAndCache(
            track.id,
            loadController.signal,
            this.getStreamUrl(track),
            this.onTranscodeFallback,
          );
        }
        if (gen !== this.playGeneration) return;
        decoded = await this.decodeTrackAudio(ctx, track, raw);
      }

      if (this.playGeneration !== gen) return;
      this.currentBuffer = decoded;
      this.isLoading = false;
      scheduledHandedOff = true;
      const adoptedScheduled = detachedScheduled;
      detachedScheduled = null;
      this.startBufferAt(this.offsetSec, adoptedScheduled, {
        userGesture: options?.userGesture === true,
      });

      this.schedulePrepareNext();
    } catch (error) {
      if (this.playGeneration !== gen) return;
      this.isLoading = false;
      this.isPlaying = false;
      this.scheduleIdleSuspend();
      this.errorMessage = error instanceof Error ? error.message : "Could not decode audio track.";
      this.updateMediaSession(this.currentTrack);
      this.emit();
    } finally {
      if (!scheduledHandedOff) disposeDetachedScheduled();
      if (this.loadAbort === loadController) this.loadAbort = null;
    }
  }

  private computeRemainingTrackMs(): number | null {
    const durationMs = this.getCurrentDurationMs();
    if (durationMs <= 0) return null;
    return Math.max(0, durationMs - this.getPositionMs());
  }

  private isPublicSameOriginLookaheadTrack(track: Track | undefined): boolean {
    if (track === undefined || isPrivateOrLocalOrigin()) return false;
    if (getNetworkProfile() !== "lan-wifi") return false;
    if (this.isLocalAudioTrack(track)) return false;
    return !this.isRemoteStream(this.getStreamUrl(track));
  }

  private publicLookaheadUtilizationFor(connection: { readonly rtt?: number }): number {
    let utilization = this.publicLookaheadDownlinkUtilization;
    const rtt = connection.rtt;
    if (typeof rtt === "number" && Number.isFinite(rtt) && rtt >= PUBLIC_LOOKAHEAD_HIGH_RTT_MS) {
      utilization *= PUBLIC_LOOKAHEAD_HIGH_RTT_UTILIZATION_FACTOR;
    }
    return Math.max(PUBLIC_LOOKAHEAD_MIN_DOWNLINK_UTILIZATION, Math.min(1, utilization));
  }

  private computePublicSameOriginLookaheadLeadMs(track: Track): number {
    if (!Number.isFinite(track.sizeBytes) || track.sizeBytes <= 0) return 0;
    const nav =
      typeof navigator === "undefined"
        ? undefined
        : (navigator as Navigator & {
            readonly connection?: {
              readonly downlink?: number;
              readonly effectiveType?: string;
              readonly rtt?: number;
            };
          });
    const connection = nav?.connection;
    const reportedDownlinkMbps = connection?.downlink;
    if (
      reportedDownlinkMbps === undefined ||
      !Number.isFinite(reportedDownlinkMbps) ||
      reportedDownlinkMbps <= 0
    ) {
      return 0;
    }
    const effectiveTypeCap =
      connection?.effectiveType === undefined
        ? undefined
        : PUBLIC_LOOKAHEAD_EFFECTIVE_TYPE_CAPS_MBPS[connection.effectiveType];
    const downlinkMbps =
      effectiveTypeCap === undefined
        ? reportedDownlinkMbps
        : Math.min(reportedDownlinkMbps, effectiveTypeCap);
    const utilization = this.publicLookaheadUtilizationFor(connection ?? {});
    const bytesPerSecond = (downlinkMbps * utilization * 1_000_000) / 8;
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return 0;
    const downloadMs = (track.sizeBytes / bytesPerSecond) * 1_000;
    return Math.ceil(downloadMs + this.publicLookaheadSafetyMs);
  }

  private isSeverePublicCongestionFor(
    track: Track | undefined,
    remainingMs: number | null,
  ): boolean {
    if (track === undefined || remainingMs === null || remainingMs <= 0) return false;
    if (!this.isPublicSameOriginLookaheadTrack(track)) return false;
    if (this.cache.isCached(track.id, this.getStreamUrl(track))) return false;
    const leadMs = this.computePublicSameOriginLookaheadLeadMs(track);
    return leadMs > 0 && leadMs >= remainingMs;
  }

  private computeLookaheadDelayMs(): number {
    const rate = Math.max(0.5, this.playbackRate);
    const durationMs = this.getCurrentDurationMs();
    const adaptivePublic = this.isPublicSameOriginLookaheadTrack(this.nextTrack);
    if (durationMs <= 0) {
      if (adaptivePublic) return 0;
      return Math.round(
        (isPrivateOrLocalOrigin() ? LOOKAHEAD_PLAYBACK_THRESHOLD_MS : LOOKAHEAD_COMMIT_WINDOW_MS) /
          rate,
      );
    }
    const posMs = this.getPositionMs();
    const remainingMs = Math.max(0, durationMs - posMs);
    if (adaptivePublic && this.nextTrack !== undefined) {
      const leadMs = this.computePublicSameOriginLookaheadLeadMs(this.nextTrack);
      if (leadMs <= 0) return 0;
      return Math.round(Math.max(0, remainingMs - leadMs) / rate);
    }
    if (remainingMs <= LOOKAHEAD_COMMIT_WINDOW_MS) return 0;
    const untilCommitWindow = remainingMs - LOOKAHEAD_COMMIT_WINDOW_MS;
    const nextIsRemote =
      this.nextTrack !== undefined && this.isRemoteStream(this.getStreamUrl(this.nextTrack));
    if (!isPrivateOrLocalOrigin() || nextIsRemote) {
      return Math.round(untilCommitWindow / rate);
    }
    const untilThreshold = Math.max(0, LOOKAHEAD_PLAYBACK_THRESHOLD_MS - posMs);
    return Math.round(Math.min(untilThreshold, untilCommitWindow) / rate);
  }

  private schedulePrepareNext(): void {
    this.clearLookaheadTimer();
    if (!this.isPlaying || !this.nextTrack || this.nextBuffer || this.nextMedia || this.lookahead) {
      return;
    }
    const severePublicCongestion = this.isSeverePublicCongestionFor(
      this.nextTrack,
      this.computeRemainingTrackMs(),
    );
    const delayMs = this.computeLookaheadDelayMs();
    if (delayMs <= 0) {
      this.prepareNext(severePublicCongestion);
      return;
    }
    const gen = this.playGeneration;
    this.lookaheadTimer = setTimeout(() => {
      this.lookaheadTimer = null;
      if (this.playGeneration !== gen || !this.isPlaying) return;
      this.prepareNext(false);
    }, delayMs);
  }

  private scheduleMediaCommitTimer(): void {
    this.clearMediaCommitTimer();
    if (!this.isPlaying || this.nextMedia === null) return;
    const remainingMs = this.computeRemainingTrackMs();
    if (remainingMs === null) return;
    if (remainingMs <= LOOKAHEAD_COMMIT_WINDOW_MS) {
      this.nextMedia.audio.preload = "auto";
      return;
    }
    const rate = Math.max(0.5, this.playbackRate);
    const commitDelayMs = Math.round((remainingMs - LOOKAHEAD_COMMIT_WINDOW_MS) / rate);
    const trackId = this.nextMedia.trackId;
    const gen = this.playGeneration;
    this.mediaCommitTimer = setTimeout(() => {
      this.mediaCommitTimer = null;
      if (this.playGeneration !== gen || !this.isPlaying) return;
      if (this.nextMedia?.trackId === trackId) {
        this.nextMedia.audio.preload = "auto";
      }
    }, commitDelayMs);
  }

  private isRemoteStream(streamUrl: string): boolean {
    if (!/^https?:\/\//iu.test(streamUrl)) return false;
    if (findRemoteConnectionForUrl(streamUrl) !== null) return true;
    if (
      typeof location !== "undefined" &&
      typeof location.origin === "string" &&
      location.origin.length > 0
    ) {
      const url = streamUrl.toLowerCase();
      const origin = location.origin.toLowerCase();
      if (url === origin || url.startsWith(`${origin}/`) || url.startsWith(`${origin}?`)) {
        return false;
      }
    }
    return true;
  }

  private isStreamTicketExpiredAt(expiresAtMs: number): boolean {
    return Date.now() >= expiresAtMs - STREAM_TICKET_REFRESH_MARGIN_MS;
  }

  private async ticketedStreamUrl(
    track: Track,
    streamUrl: string,
  ): Promise<{ readonly url: string; readonly expiresAtMs: number } | null> {
    if (this.issueStreamTicket === undefined) return null;
    try {
      const issued = await this.issueStreamTicket(track, streamUrl);
      if (issued === null || issued.ticket.length === 0 || !Number.isFinite(issued.expiresAtMs)) {
        return null;
      }
      const separator = streamUrl.includes("?") ? "&" : "?";
      return {
        url: `${streamUrl}${separator}ticket=${encodeURIComponent(issued.ticket)}`,
        expiresAtMs: issued.expiresAtMs,
      };
    } catch {
      return null;
    }
  }

  private cachedAudioMimeType(track: Track, streamUrl: string): string {
    const isOpus = streamUrl.includes("format=opus") && !this.cache.isCached(track.id);
    return codecMimeType(track, isOpus);
  }

  private async preloadNextMedia(
    track: Track,
    signal: AbortSignal,
    options?: { readonly immediate?: boolean },
  ): Promise<void> {
    if (this.isLocalAudioTrack(track)) {
      const localBlob = (await this.readLocalAudio?.(track)) ?? null;
      if (signal.aborted || localBlob === null) return;
      const audio = new Audio();
      audio.preload = "auto";
      const objectUrl = URL.createObjectURL(localBlob);
      audio.src = objectUrl;
      this.nextMedia = { trackId: track.id, audio, objectUrl };
      this.scheduleMediaCommitTimer();
      this.emit();
      return;
    }
    const streamUrl = this.getStreamUrl(track);
    const cached = await this.cache.read(track.id, streamUrl);
    if (signal.aborted) return;
    if (
      cached === null &&
      (getNetworkProfile() !== "lan-wifi" ||
        (!streamUrl.includes("format=opus") &&
          track.sizeBytes > 0 &&
          track.sizeBytes > DEFAULT_PREFETCH_BYTE_BUDGET))
    ) {
      return;
    }
    const remainingMs = this.computeRemainingTrackMs();
    const atCommitPoint = remainingMs !== null && remainingMs <= LOOKAHEAD_COMMIT_WINDOW_MS;
    const preload =
      options?.immediate === true || cached !== null || atCommitPoint ? "auto" : "metadata";
    let objectUrl: string | null = null;
    let sourceUrl: string;
    let ticketExpiresAtMs: number | undefined;
    if (cached !== null) {
      objectUrl = URL.createObjectURL(
        new Blob([cached], { type: this.cachedAudioMimeType(track, streamUrl) }),
      );
      sourceUrl = objectUrl;
    } else if (this.isRemoteStream(streamUrl)) {
      const issued = await this.ticketedStreamUrl(track, streamUrl);
      if (signal.aborted || issued === null) return;
      sourceUrl = issued.url;
      ticketExpiresAtMs = issued.expiresAtMs;
    } else {
      sourceUrl = streamUrl;
    }
    const audio = new Audio();
    audio.preload = preload;
    audio.src = sourceUrl;
    this.nextMedia = {
      trackId: track.id,
      audio,
      objectUrl,
      ...(ticketExpiresAtMs !== undefined ? { ticketed: true, ticketExpiresAtMs } : {}),
    };
    this.scheduleMediaCommitTimer();
    this.emit();
  }

  private prepareNext(severePublicCongestion = false) {
    if (!this.nextTrack || this.nextBuffer || this.nextMedia || this.lookahead) return;
    const track = this.nextTrack;
    if (
      typeof Audio !== "undefined" &&
      (getNetworkProfile() === "cellular" ||
        this.exceedsDecodedPcmBudget(track) ||
        this.isRemoteStream(this.getStreamUrl(track)) ||
        severePublicCongestion)
    ) {
      const controller = new AbortController();
      this.lookahead = controller;
      void this.preloadNextMedia(track, controller.signal, {
        immediate: severePublicCongestion,
      })
        .catch(() => undefined)
        .finally(() => {
          if (this.lookahead === controller) this.lookahead = null;
          if (!this.nextMedia) {
            this.scheduleIdleSuspend();
          }
        });
      return;
    }
    const budget = this.getDecodedPcmBudgetBytes();
    const estimatedSampleRate = this.ctx?.sampleRate ?? Math.max(track.sampleRateHz ?? 0, 48_000);
    const canEstimateDecode =
      track.durationMs > 0 && this.decodedPcmBytes(track.durationMs, estimatedSampleRate) <= budget;
    const controller = new AbortController();
    this.lookahead = controller;
    const rawPromise = this.isLocalAudioTrack(track)
      ? (this.readLocalAudio?.(track) ?? Promise.resolve(null)).then((blob) =>
          blob && !controller.signal.aborted ? blob.arrayBuffer() : null,
        )
      : this.cache.lookAhead(
          track,
          controller.signal,
          this.getStreamUrl(track),
          this.onTranscodeFallback,
        );
    void rawPromise
      .then(async (raw) => {
        if (!raw || controller.signal.aborted) {
          this.scheduleIdleSuspend();
          return;
        }
        if (!canEstimateDecode) {
          this.scheduleIdleSuspend();
          this.emit();
          return;
        }
        const ctx = this.ensureContext();
        // Web Audio decodes to float PCM at the context sample rate.
        const canDecode =
          track.durationMs > 0 && this.decodedPcmBytes(track.durationMs, ctx.sampleRate) <= budget;
        if (!canDecode) {
          this.scheduleIdleSuspend();
          this.emit();
          return;
        }
        const buffer = await this.decodeTrackAudio(ctx, track, raw);
        if (controller.signal.aborted) {
          this.scheduleIdleSuspend();
          return;
        }
        if (buffer.length * buffer.numberOfChannels * 4 <= budget)
          this.nextBuffer = { trackId: track.id, buffer };
        this.scheduleTransition();
        this.scheduleMediaHandoff();
        if (this.activeMedia !== null || !this.isPlaying) {
          this.scheduleIdleSuspend();
        }
        this.emit();
      })
      .catch(() => {
        this.scheduleIdleSuspend();
      })
      .finally(() => {
        if (this.lookahead === controller) this.lookahead = null;
      });
  }

  pause(): void {
    const hasPendingLookahead =
      this.lookahead !== null ||
      this.nextBuffer !== null ||
      this.nextMedia !== null ||
      this.scheduled !== null ||
      this.lookaheadTimer !== null ||
      this.mediaCommitTimer !== null ||
      this.mediaHandoffTimer !== null;
    if (!this.isPlaying && !this.isLoading && !hasPendingLookahead) {
      this.scheduleIdleSuspend();
      return;
    }
    this.isLoading = false;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.stopLookahead();
    this.offsetSec = this.getPositionMs() / 1_000;
    this.playGeneration += 1;
    this.stopCurrentSource();
    if (this.activeMedia !== null) {
      this.activeMedia.audio.pause();
    }
    this.isPlaying = false;
    if (this.currentAudioStale) {
      this.invalidateCurrentLoadedSource(this.getPositionMs());
    }
    this.updateMediaSession(this.currentTrack);
    this.scheduleIdleSuspend();
    this.emit();
  }

  resume(options?: { readonly userGesture?: boolean }): void {
    if (this.isPlaying) return;
    if (options?.userGesture === true) {
      this.primeAudioContextForGesture();
    }
    if (this.activeMedia !== null) {
      const gen = ++this.playGeneration;
      if (this.ctx !== null && this.ctx.state === "running") {
        void this.ctx.suspend().catch(() => undefined);
      }
      const { audio } = this.activeMedia;
      if (
        Number.isFinite(audio.duration) &&
        audio.duration > 0 &&
        this.offsetSec >= audio.duration
      ) {
        audio.currentTime = 0;
        this.offsetSec = 0;
      }
      audio.playbackRate = this.playbackRate;
      this.applyGain();
      this.isPlaying = true;
      void audio.play().catch(() => {
        if (this.playGeneration === gen && this.activeMedia?.audio === audio) {
          this.pause();
        }
      });
      this.updateMediaSession(this.currentTrack);
      this.emit();
      this.schedulePrepareNext();
      this.scheduleMediaCommitTimer();
      this.scheduleMediaHandoff();
      return;
    }
    if (this.currentBuffer === null) return;
    this.playGeneration += 1;
    this.startBufferAt(this.offsetSec >= this.currentBuffer.duration ? 0 : this.offsetSec, null, {
      userGesture: options?.userGesture === true,
    });
    this.schedulePrepareNext();
    this.scheduleMediaCommitTimer();
    this.scheduleMediaHandoff();
  }

  seekTo(positionMs: number): void {
    const targetSec = Math.max(0, positionMs / 1_000);
    if (this.activeMedia !== null) {
      const active = this.activeMedia;
      const refresh = active.refreshStreamTicket;
      if (refresh !== undefined && active.isStreamTicketExpired?.() === true) {
        const gen = this.playGeneration;
        this.unschedule();
        this.clearMediaHandoffTimer();
        this.offsetSec = targetSec;
        this.emit();
        void refresh(targetSec)
          .then((ok) => {
            if (this.playGeneration !== gen || this.activeMedia !== active) return;
            if (!ok) {
              active.failStream?.();
              return;
            }
            if (this.isPlaying) {
              this.schedulePrepareNext();
              this.scheduleMediaCommitTimer();
              this.scheduleMediaHandoff();
            }
          })
          .catch(() => {
            if (this.playGeneration !== gen || this.activeMedia !== active) return;
            active.failStream?.();
          });
        return;
      }
      active.audio.currentTime = targetSec;
      this.offsetSec = targetSec;
      this.emit();
      if (this.isPlaying) {
        this.schedulePrepareNext();
        this.scheduleMediaCommitTimer();
        this.scheduleMediaHandoff();
      }
      return;
    }
    if (this.isPlaying && this.currentBuffer !== null) {
      this.playGeneration += 1;
      this.unschedule();
      this.startBufferAt(targetSec, null, { userGesture: false });
      this.scheduleTransition();
      this.schedulePrepareNext();
      this.scheduleMediaCommitTimer();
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
    if (this.activeMedia !== null) {
      this.activeMedia.audio.playbackRate = clamped;
    } else if (this.isPlaying && this.ctx !== null) {
      this.offsetSec = this.getPositionMs() / 1_000;
      this.startedAtCtxSec = this.ctx.currentTime;
      if (this.currentSource !== null) {
        this.currentSource.playbackRate.setValueAtTime(clamped, this.ctx.currentTime);
      }
    }
    this.playbackRate = clamped;
    this.scheduleTransition();
    if (this.isPlaying) {
      this.schedulePrepareNext();
      this.scheduleMediaCommitTimer();
      this.scheduleMediaHandoff();
    }
    this.emit();
  }

  private invalidateCurrentLoadedSource(preservedPosMs: number): void {
    this.currentAudioStale = false;
    this.playGeneration += 1;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.isLoading = false;
    this.stopLookahead();
    this.stopCurrentSource();
    this.currentBuffer = null;
    if (this.activeMedia !== null) {
      this.disposeMedia(this.activeMedia);
      this.activeMedia = null;
    }
    const maxSec =
      this.currentTrack !== undefined && this.currentTrack.durationMs > 0
        ? this.currentTrack.durationMs / 1_000
        : Number.POSITIVE_INFINITY;
    this.offsetSec = Math.max(0, Math.min(maxSec, preservedPosMs / 1_000));
  }

  reconcileTracks(currentTrack: Track | undefined, nextTrack: Track | undefined): boolean {
    let currentAudioInvalidated = false;
    if (
      currentTrack !== undefined &&
      this.currentTrack?.id === currentTrack.id &&
      currentTrack !== this.currentTrack
    ) {
      const audioBytesChanged =
        audioRevisionOf(this.currentTrack) !== audioRevisionOf(currentTrack);
      const preservedPosMs = this.getPositionMs();
      this.currentTrack = currentTrack;
      if (audioBytesChanged) {
        if (this.isPlaying) {
          this.currentAudioStale = true;
        } else if (this.currentBuffer !== null || this.activeMedia !== null || this.isLoading) {
          this.invalidateCurrentLoadedSource(preservedPosMs);
          currentAudioInvalidated = true;
        }
      }
      this.applyGain();
      this.updateMediaSession(currentTrack);
      this.emit();
    }
    const nextChanged =
      this.nextTrack?.id !== nextTrack?.id ||
      (this.nextTrack !== undefined &&
        nextTrack !== undefined &&
        audioRevisionOf(this.nextTrack) !== audioRevisionOf(nextTrack));
    if (nextChanged) {
      this.invalidateLookahead();
      this.nextTrack = nextTrack;
      if (this.isPlaying && nextTrack !== undefined) {
        this.schedulePrepareNext();
      }
      this.emit();
    } else if (nextTrack !== undefined) {
      this.nextTrack = nextTrack;
    }
    return currentAudioInvalidated;
  }
}

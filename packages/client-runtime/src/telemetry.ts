// @effect-diagnostics globalDate:off -- offline client ML engine reads local wall clock/timezone for diurnal features and sync timestamps.
import type {
  FederatedGlobalModelResponse,
  FederatedPrivacyMode,
  HistoryMlPriorsResponse,
  LyricsDocument,
  PlaybackMlSettings,
  PlaybackOutcome,
  PlaybackPlatform,
  PlaybackSkipSource,
  PlaybackTelemetryEvent,
  PlaybackTrigger,
  Track,
  TrackId,
} from "@grace/contracts";
import {
  applyFederatedGlobalModel,
  buildSkipFrequencyReport,
  classifySongZone,
  createFederatedModelUpdate,
  createPlaybackMlSuite,
  DEFAULT_FEDERATED_MIN_SAMPLES,
  evaluateAutoSkip,
  fitPlaybackMlSuite,
  inferAudioFlow,
  isCompatibleFederatedWeights,
  isSkipOutcome,
  observePlaybackTelemetry,
  predictTrackSkip,
  rerankRadioCandidates,
  scoreTracksForSmartShuffle,
  suggestTracksForContext,
  summarizeVolumeTrace,
  type AutoSkipDecision,
  type PlaybackMlSuite,
  type SkipFrequencyReport,
  type SkipModelContext,
  type SkipTrackFeatureInput,
  type TrackSkipPrediction,
  type TrackSuggestion,
  type VolumeTraceSample,
} from "@grace/domain";
// @effect-diagnostics globalDate:off -- offline client ML engine reads local wall clock/timezone for diurnal features and sync timestamps.
import type { GraceApiClient } from "./api.ts";
// @effect-diagnostics globalDate:off -- offline client ML engine reads local wall clock/timezone for diurnal features and sync timestamps.
import type { GraceStorageHost } from "./host.ts";
import { readStoredMlSettings, writeStoredMlSettings } from "./prefs.ts";

/** Strictly local on-device listening history ring buffer. Never uploaded. */
export const STORAGE_PLAYBACK_TELEMETRY = "grace.telemetry.local.v1";
/** Cached federated global model weights & round state (no raw listening logs). */
export const STORAGE_FEDERATED_MODEL = "grace.ml.federated.v2";
/** Optional local-only sonic affinity cache from AudioMuse radio interactions. */
export const STORAGE_TASTE_AFFINITIES = "grace.ml.taste.local.v1";
/** Cached aggregated server play-history priors for offline cold-start ML hydration. */
const STORAGE_HISTORY_PRIORS = "grace.ml.history_priors.v1";

const MAX_LOCAL_EVENTS = 1_500;
const MIN_EVENT_PLAYED_MS = 1_200;

interface ActivePlaybackSession {
  readonly track: Track;
  readonly startedAtMs: number;
  readonly trigger: PlaybackTrigger;
  readonly queueLength: number;
  readonly queueIndex: number;
  readonly inactivityGapMs: number;
  maxPositionMs: number;
  lastPositionMs: number;
  playedMs: number;
  lastProgressWallMs: number;
  isPlaying: boolean;
  readonly volumeSamples: Array<VolumeTraceSample>;
}

export interface FinishTrackOptions {
  readonly outcome?: PlaybackOutcome;
  readonly skipSource?: PlaybackSkipSource;
  readonly endedPositionMs?: number;
  readonly lyrics?: LyricsDocument | null;
  readonly audioEnergyRatio?: number;
  readonly isFavorite?: boolean;
  readonly favoriteAddedAtMs?: number | undefined;
  readonly nowMs?: number;
}

export interface PlaybackMlStatus {
  readonly localEventCount: number;
  readonly federatedRound: number;
  readonly pendingFederatedSamples: number;
  readonly federatedTotalSamples: number;
  readonly federatedContributorUpdates: number;
  readonly privacyMode: FederatedPrivacyMode;
  readonly lastFederatedSyncMs: number | null;
  readonly skipAccuracy: number | null;
  readonly shuffleMae: number | null;
  readonly suggestionAccuracy: number | null;
}

export interface FederatedSyncResult {
  readonly privacyMode: FederatedPrivacyMode;
  readonly pulled: boolean;
  readonly uploaded: boolean;
  readonly round: number;
}

function getLocalTzOffsetMin(nowMs: number): number {
  try {
    // JS getTimezoneOffset() is UTC - local; negate to get local - UTC.
    return -new Date(nowMs).getTimezoneOffset();
  } catch {
    return 0;
  }
}

let localIdSeq = 0;

function randomBase36(): string {
  localIdSeq = (localIdSeq + 1) >>> 0;
  try {
    const maybeCrypto = (
      globalThis as {
        readonly crypto?: { readonly getRandomValues?: (arr: Uint32Array) => Uint32Array };
      }
    ).crypto;
    if (typeof maybeCrypto?.getRandomValues === "function") {
      const buf = new Uint32Array(1);
      maybeCrypto.getRandomValues(buf);
      return (buf[0]! ^ localIdSeq).toString(36).padStart(7, "0");
    }
  } catch {
    // Fallback to monotonic sequence below.
  }
  return localIdSeq.toString(36).padStart(7, "0");
}

function makeOpaqueUpdateId(nowMs: number): string {
  return `fed_${nowMs.toString(36)}_${randomBase36()}`;
}

function makeLocalEventId(platform: PlaybackPlatform, nowMs: number): string {
  return `${platform}_${nowMs.toString(36)}_${randomBase36()}`;
}

function sanitizeLocalEvent(raw: unknown): PlaybackTelemetryEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.eventId !== "string" ||
    typeof r.title !== "string" ||
    typeof r.artist !== "string" ||
    typeof r.album !== "string" ||
    typeof r.durationMs !== "number" ||
    typeof r.startedAtMs !== "number" ||
    typeof r.endedAtMs !== "number" ||
    typeof r.playedMs !== "number" ||
    typeof r.endedPositionMs !== "number" ||
    typeof r.completionRatio !== "number" ||
    typeof r.outcome !== "string" ||
    typeof r.platform !== "string"
  ) {
    return null;
  }
  return r as unknown as PlaybackTelemetryEvent;
}

interface StoredFederatedState {
  readonly globalModel: FederatedGlobalModelResponse;
  readonly lastSyncMs: number | null;
}

/**
 * Offline on-device ML engine (Skip, Shuffle, Suggest). Raw listening logs stay
 * strictly on-device; optional Federated Learning syncs only clipped DP deltas.
 */
export class PlaybackTelemetryEngine {
  private readonly storage: GraceStorageHost;
  private readonly platform: PlaybackPlatform;
  private readonly events: Array<PlaybackTelemetryEvent> = [];
  private readonly eventIds = new Set<string>();
  private readonly tasteAffinities = new Map<string, number>();
  private model: PlaybackMlSuite;
  private settings: PlaybackMlSettings;
  private globalModel: FederatedGlobalModelResponse | null = null;
  private historyPriors: HistoryMlPriorsResponse | null = null;
  private lastFederatedSyncMs: number | null = null;
  private active: ActivePlaybackSession | null = null;
  private currentVolume: number | null = null;
  private sessionSkipStreak = 0;
  private sessionTrackIndex = 0;
  private consecutiveAutoSkips = 0;
  private lastArtist: string | null = null;
  private lastAlbum: string | null = null;
  private lastTrackEndedAtMs = new Map<string, number>();
  private syncInFlight: Promise<FederatedSyncResult> | null = null;
  private priorsHydrationInFlight: Promise<boolean> | null = null;
  private revision = 0;

  constructor(options: {
    readonly storage: GraceStorageHost;
    readonly platform: PlaybackPlatform;
    readonly favoriteIds?: ReadonlySet<TrackId>;
    readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
  }) {
    this.storage = options.storage;
    this.platform = options.platform;
    this.settings = readStoredMlSettings(options.storage);
    this.model = createPlaybackMlSuite();
    this.loadFromStorage(options.favoriteIds, options.favoriteAddedAtMs);
  }

  getPlatform(): PlaybackPlatform {
    return this.platform;
  }

  getRevision(): number {
    return this.revision;
  }

  getSettings(): PlaybackMlSettings {
    return this.settings;
  }

  setSettings(patch: Partial<PlaybackMlSettings>): PlaybackMlSettings {
    this.settings = writeStoredMlSettings(this.storage, {
      ...this.settings,
      ...patch,
    });
    this.revision += 1;
    return this.settings;
  }

  getModel(): PlaybackMlSuite {
    return this.model;
  }

  getEvents(): ReadonlyArray<PlaybackTelemetryEvent> {
    return this.events;
  }

  getMlStatus(): PlaybackMlStatus {
    return {
      localEventCount: this.events.length,
      federatedRound: this.model.federatedRound,
      pendingFederatedSamples: this.model.pendingFederatedSamples,
      federatedTotalSamples: this.globalModel?.totalSamples ?? 0,
      federatedContributorUpdates: this.globalModel?.contributorUpdates ?? 0,
      privacyMode: this.settings.federatedPrivacyMode,
      lastFederatedSyncMs: this.lastFederatedSyncMs,
      skipAccuracy:
        this.model.evalCount >= 5 ? this.model.evalCorrect / this.model.evalCount : null,
      shuffleMae:
        this.model.shuffleEvalCount >= 5
          ? this.model.shuffleMaeSum / this.model.shuffleEvalCount
          : null,
      suggestionAccuracy:
        this.model.suggestionEvalCount >= 5
          ? this.model.suggestionEvalCorrect / this.model.suggestionEvalCount
          : null,
    };
  }

  /**
   * Records local-only sonic affinity hints (e.g., from AudioMuse radio).
   * Stored locally to enrich offline suggestions and smart shuffle.
   */
  mergeLocalTasteAffinities(
    affinities: ReadonlyMap<string, number> | Record<string, number>,
  ): void {
    const entries =
      affinities instanceof Map ? Array.from(affinities.entries()) : Object.entries(affinities);
    let changed = false;
    for (const [trackId, score] of entries) {
      if (typeof score === "number" && Number.isFinite(score) && score > 0) {
        const clamped = Math.min(1, Math.max(0, score));
        const prev = this.tasteAffinities.get(trackId) ?? 0;
        if (Math.abs(clamped - prev) >= 0.01) {
          this.tasteAffinities.set(trackId, Math.max(prev, clamped));
          changed = true;
        }
      }
    }
    if (changed) {
      this.persistTasteAffinities();
      this.revision += 1;
    }
  }

  getActiveTrackId(): TrackId | null {
    return this.active ? this.active.track.id : null;
  }

  recordVolumeSample(volume: number, positionMs?: number, atMs = Date.now()): void {
    if (!Number.isFinite(volume)) return;
    const clamped = Math.max(0, Math.min(1, volume));
    this.currentVolume = clamped;
    if (!this.active) return;
    const last = this.active.volumeSamples[this.active.volumeSamples.length - 1];
    if (last && Math.abs(last.volume - clamped) < 0.005 && atMs - last.atMs < 250) {
      return;
    }
    this.active.volumeSamples.push({
      atMs,
      positionMs:
        typeof positionMs === "number" && Number.isFinite(positionMs)
          ? Math.max(0, Math.round(positionMs))
          : this.active.lastPositionMs,
      volume: clamped,
    });
    if (this.active.volumeSamples.length > 64) {
      this.active.volumeSamples.splice(1, 1);
    }
  }

  beginTrack(params: {
    readonly track: Track;
    readonly trigger: PlaybackTrigger;
    readonly queueLength: number;
    readonly queueIndex: number;
    readonly initialVolume?: number | null;
    readonly nowMs?: number;
  }): void {
    if (typeof params.initialVolume === "number" && Number.isFinite(params.initialVolume)) {
      this.currentVolume = Math.max(0, Math.min(1, params.initialVolume));
    }
    this.startTrack(params);
  }

  updatePosition(positionMs: number, isPlaying = true, nowMs = Date.now()): void {
    this.updateProgress({ positionMs, isPlaying, nowMs });
  }

  startTrack(params: {
    readonly track: Track;
    readonly trigger: PlaybackTrigger;
    readonly queueLength: number;
    readonly queueIndex: number;
    readonly nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    const prevEnded = this.lastTrackEndedAtMs.get(String(params.track.id)) ?? 0;
    const inactivityGapMs = prevEnded > 0 && nowMs > prevEnded ? nowMs - prevEnded : 0;
    const initialSamples: Array<VolumeTraceSample> =
      this.currentVolume !== null
        ? [{ atMs: nowMs, positionMs: 0, volume: this.currentVolume }]
        : [];
    this.active = {
      track: params.track,
      startedAtMs: nowMs,
      trigger: params.trigger,
      queueLength: Math.max(0, params.queueLength),
      queueIndex: params.queueIndex,
      inactivityGapMs,
      maxPositionMs: 0,
      lastPositionMs: 0,
      playedMs: 0,
      lastProgressWallMs: nowMs,
      isPlaying: true,
      volumeSamples: initialSamples,
    };
  }

  updateProgress(params: {
    readonly trackId?: TrackId | null;
    readonly positionMs: number;
    readonly isPlaying: boolean;
    readonly nowMs?: number;
  }): void {
    if (!this.active) return;
    if (params.trackId && params.trackId !== this.active.track.id) return;
    const nowMs = params.nowMs ?? Date.now();
    const pos = Math.max(0, Math.round(params.positionMs));
    if (this.active.isPlaying && params.isPlaying) {
      const wallDelta = Math.max(0, Math.min(10_000, nowMs - this.active.lastProgressWallMs));
      const posDelta = Math.max(0, pos - this.active.lastPositionMs);
      this.active.playedMs += posDelta > 0 && posDelta <= 10_000 ? posDelta : wallDelta;
    }
    this.active.lastPositionMs = pos;
    if (pos > this.active.maxPositionMs) this.active.maxPositionMs = pos;
    this.active.isPlaying = params.isPlaying;
    this.active.lastProgressWallMs = nowMs;
  }

  finishTrack(options: FinishTrackOptions = {}): PlaybackTelemetryEvent | null {
    const session = this.active;
    if (!session) return null;
    this.active = null;

    const nowMs = options.nowMs ?? Date.now();
    const durationMs = Math.max(1, session.track.durationMs);
    const endedPosMs = Math.max(
      0,
      Math.round(
        options.endedPositionMs ?? Math.max(session.lastPositionMs, session.maxPositionMs),
      ),
    );
    const playedMs = Math.max(Math.round(session.playedMs), Math.min(durationMs, endedPosMs));

    if (
      playedMs < MIN_EVENT_PLAYED_MS &&
      options.outcome !== "skipped" &&
      options.skipSource !== "auto"
    ) {
      return null;
    }

    const completionRatio = Math.max(0, Math.min(1, endedPosMs / durationMs));
    const outcome: PlaybackOutcome =
      options.outcome ??
      (completionRatio >= 0.85 || durationMs - endedPosMs <= 8_000
        ? "completed"
        : completionRatio < 0.75
          ? "skipped"
          : "interrupted");

    const volSummary = summarizeVolumeTrace(session.volumeSamples, {
      trackEndedAtMs: nowMs,
      durationMs,
      outcome,
      ...(options.skipSource !== undefined ? { skipSource: options.skipSource } : {}),
    });

    const skipSource: PlaybackSkipSource =
      outcome === "completed" || outcome === "interrupted"
        ? "none"
        : volSummary.suspectedVolumeKeySkip &&
            (!options.skipSource ||
              options.skipSource === "notification" ||
              options.skipSource === "lockscreen" ||
              options.skipSource === "unknown")
          ? "volume_key"
          : (options.skipSource ?? "unknown");

    const songZone = classifySongZone(endedPosMs, durationMs);
    const audioFlow = inferAudioFlow({
      positionMs: endedPosMs,
      durationMs,
      ...(options.lyrics !== undefined ? { lyrics: options.lyrics } : {}),
      ...(options.audioEnergyRatio !== undefined
        ? { audioEnergyRatio: options.audioEnergyRatio }
        : {}),
    });

    const affinity = this.tasteAffinities.get(String(session.track.id));

    const event: PlaybackTelemetryEvent = {
      eventId: makeLocalEventId(this.platform, nowMs),
      trackId: session.track.id,
      title: session.track.title,
      artist: session.track.artist,
      album: session.track.album,
      durationMs: Math.round(session.track.durationMs),
      startedAtMs: Math.round(session.startedAtMs),
      endedAtMs: Math.round(nowMs),
      tzOffsetMin: getLocalTzOffsetMin(nowMs),
      playedMs: Math.round(playedMs),
      endedPositionMs: Math.round(endedPosMs),
      completionRatio: Math.round(completionRatio * 1000) / 1000,
      songZone,
      audioFlow,
      outcome,
      skipSource,
      playTrigger: session.trigger,
      platform: this.platform,
      queueLength: session.queueLength,
      queueIndex: session.queueIndex,
      sessionSkipStreak: this.sessionSkipStreak,
      sessionTrackIndex: this.sessionTrackIndex,
      inactivityGapMs: Math.round(session.inactivityGapMs),
      ...(volSummary.volumeStart !== undefined ? { volumeStart: volSummary.volumeStart } : {}),
      ...(volSummary.volumeEnd !== undefined ? { volumeEnd: volSummary.volumeEnd } : {}),
      ...(volSummary.volumeDelta !== undefined ? { volumeDelta: volSummary.volumeDelta } : {}),
      ...(volSummary.volumeFluctuation !== undefined
        ? { volumeFluctuation: volSummary.volumeFluctuation }
        : {}),
      ...(volSummary.volumeDeltaOpening !== undefined
        ? { volumeDeltaOpening: volSummary.volumeDeltaOpening }
        : {}),
      ...(volSummary.volumeDeltaClimax !== undefined
        ? { volumeDeltaClimax: volSummary.volumeDeltaClimax }
        : {}),
      volumeArtifactCount: volSummary.volumeArtifactCount,
      ...(affinity !== undefined ? { audioMuseAffinity: affinity } : {}),
    };

    // Train all 3 models immediately offline on-device.
    this.appendLocalEvent(event, options.isFavorite ?? false, options.favoriteAddedAtMs);

    if (isSkipOutcome(outcome)) {
      this.sessionSkipStreak += 1;
      if (skipSource === "auto") {
        this.consecutiveAutoSkips += 1;
      } else {
        this.consecutiveAutoSkips = 0;
      }
    } else {
      this.sessionSkipStreak = 0;
      this.consecutiveAutoSkips = 0;
    }
    this.sessionTrackIndex += 1;
    this.lastArtist = session.track.artist;
    this.lastAlbum = `${session.track.artist}\0${session.track.album}`;
    this.lastTrackEndedAtMs.set(String(session.track.id), nowMs);

    return event;
  }

  private buildContext(options?: {
    readonly nowMs?: number | undefined;
    readonly queueLength?: number | undefined;
    readonly favoriteIds?: ReadonlySet<TrackId> | undefined;
    readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number> | undefined;
  }): SkipModelContext {
    const nowMs = options?.nowMs ?? Date.now();
    return {
      nowMs,
      tzOffsetMin: getLocalTzOffsetMin(nowMs),
      platform: this.platform,
      sessionSkipStreak: this.sessionSkipStreak,
      sessionTrackIndex: this.sessionTrackIndex,
      ...(options?.queueLength !== undefined ? { queueLength: options.queueLength } : {}),
      previousArtist: this.lastArtist,
      previousAlbum: this.lastAlbum,
      ...(options?.favoriteIds !== undefined ? { favoriteIds: options.favoriteIds } : {}),
      ...(options?.favoriteAddedAtMs !== undefined
        ? { favoriteAddedAtMs: options.favoriteAddedAtMs }
        : {}),
      tasteAffinities: this.tasteAffinities,
    };
  }

  predictTrackSkip(
    track: SkipTrackFeatureInput,
    options?: {
      readonly nowMs?: number;
      readonly queueLength?: number;
      readonly favoriteIds?: ReadonlySet<TrackId>;
      readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
    },
  ): TrackSkipPrediction {
    return predictTrackSkip(this.model, track, this.buildContext(options));
  }

  evaluateAutoSkip(
    track: SkipTrackFeatureInput,
    trigger: PlaybackTrigger,
    options?: {
      readonly nowMs?: number;
      readonly queueLength?: number;
      readonly favoriteIds?: ReadonlySet<TrackId>;
      readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
    },
  ): AutoSkipDecision {
    return evaluateAutoSkip({
      model: this.model,
      track,
      context: this.buildContext(options),
      trigger,
      settings: this.settings,
      consecutiveAutoSkips: this.consecutiveAutoSkips,
    });
  }

  predictTrack(
    track: SkipTrackFeatureInput,
    options?: {
      readonly nowMs?: number;
      readonly queueLength?: number;
      readonly favoriteIds?: ReadonlySet<TrackId>;
      readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
    },
  ): TrackSkipPrediction {
    return this.predictTrackSkip(track, options);
  }

  getFrequencyReport(options?: {
    readonly nowMs?: number;
    readonly queueLength?: number;
    readonly favoriteIds?: ReadonlySet<TrackId>;
    readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
  }): SkipFrequencyReport {
    return this.getSkipFrequencyReport(options);
  }

  scoreTracksForShuffle<T extends SkipTrackFeatureInput>(
    tracks: ReadonlyArray<T>,
    options?: {
      readonly nowMs?: number;
      readonly favoriteIds?: ReadonlySet<TrackId>;
      readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
    },
  ): {
    readonly skipScoreByTrackId: Map<TrackId, number>;
    readonly shuffleScoreByTrackId: Map<TrackId, number>;
    readonly tasteBoostByTrackId: Map<TrackId, number>;
  } {
    return this.scoreTracksForSmartShuffle(tracks, options);
  }

  getSkipFrequencyReport(options?: {
    readonly nowMs?: number;
    readonly queueLength?: number;
  }): SkipFrequencyReport {
    return buildSkipFrequencyReport(this.model, this.buildContext(options));
  }

  scoreTracksForSmartShuffle<T extends SkipTrackFeatureInput>(
    tracks: ReadonlyArray<T>,
    options?: {
      readonly nowMs?: number;
      readonly favoriteIds?: ReadonlySet<TrackId>;
      readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
    },
  ): {
    readonly skipScoreByTrackId: Map<TrackId, number>;
    readonly shuffleScoreByTrackId: Map<TrackId, number>;
    readonly tasteBoostByTrackId: Map<TrackId, number>;
  } {
    return scoreTracksForSmartShuffle(
      this.model,
      tracks,
      this.buildContext({
        nowMs: options?.nowMs,
        queueLength: tracks.length,
        favoriteIds: options?.favoriteIds,
        favoriteAddedAtMs: options?.favoriteAddedAtMs,
      }),
    );
  }

  suggestTracks<T extends SkipTrackFeatureInput>(
    tracks: ReadonlyArray<T>,
    options?: {
      readonly limit?: number;
      readonly excludeTrackIds?: ReadonlySet<TrackId>;
      readonly favoriteIds?: ReadonlySet<TrackId>;
      readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
      readonly nowMs?: number;
    },
  ): Array<TrackSuggestion<T>> {
    if (!this.settings.smartSuggestions || tracks.length === 0) return [];
    return suggestTracksForContext(
      this.model,
      tracks,
      this.buildContext({
        nowMs: options?.nowMs,
        queueLength: tracks.length,
        favoriteIds: options?.favoriteIds,
        favoriteAddedAtMs: options?.favoriteAddedAtMs,
      }),
      {
        limit: options?.limit ?? 8,
        ...(options?.excludeTrackIds !== undefined
          ? { excludeTrackIds: options.excludeTrackIds }
          : {}),
      },
    );
  }

  rerankRadioCandidates<T extends SkipTrackFeatureInput>(
    seedTrack: SkipTrackFeatureInput,
    candidates: ReadonlyArray<T>,
    options?: {
      readonly favoriteIds?: ReadonlySet<TrackId>;
      readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
      readonly nowMs?: number;
    },
  ): Array<T> {
    // Cache Sonic Radio affinity hints strictly locally for offline future suggestions.
    if (candidates.length > 0) {
      const localHints = new Map<string, number>();
      const total = candidates.length;
      for (let i = 0; i < candidates.length; i += 1) {
        const c = candidates[i]!;
        localHints.set(String(c.id), Math.round((1 - i / (total + 1)) * 0.85 * 1000) / 1000);
      }
      this.mergeLocalTasteAffinities(localHints);
    }
    if (!this.settings.smartSuggestions || candidates.length <= 1) return [...candidates];
    return rerankRadioCandidates(
      this.model,
      seedTrack,
      candidates,
      this.buildContext({
        nowMs: options?.nowMs,
        queueLength: candidates.length,
        favoriteIds: options?.favoriteIds,
        favoriteAddedAtMs: options?.favoriteAddedAtMs,
      }),
    );
  }

  /**
   * Hydrates cold-start local statistical priors from the user's own server play history
   * (e.g. imported YouTube Music Takeout plays). Works even when federated learning is
   * set to `local_only` because no data leaves the user's server.
   */
  async hydrateFromHistoryPriors(
    api: GraceApiClient,
    favoriteIds?: ReadonlySet<TrackId>,
    favoriteAddedAtMs?: ReadonlyMap<TrackId, number>,
  ): Promise<boolean> {
    if (this.priorsHydrationInFlight) return this.priorsHydrationInFlight;
    const run = (async () => {
      try {
        const tzOffsetMin = getLocalTzOffsetMin(Date.now());
        const priors = await api.getHistoryMlPriors(tzOffsetMin);
        if (!priors || typeof priors.totalPlays !== "number" || priors.totalPlays <= 0) {
          return false;
        }
        const hadSilencePriors = this.historyPriors?.silenceOnsetByHour !== undefined;
        const hasSilencePriors = priors.silenceOnsetByHour !== undefined;
        const unchanged =
          this.historyPriors !== null &&
          this.historyPriors.totalPlays === priors.totalPlays &&
          this.historyPriors.latestPlayAtMs === priors.latestPlayAtMs &&
          this.historyPriors.tracks.length === priors.tracks.length &&
          (!hasSilencePriors || hadSilencePriors);
        if (unchanged) return false;
        this.historyPriors = priors;
        this.persistHistoryPriors();
        for (const tp of priors.tracks) {
          const prev = this.lastTrackEndedAtMs.get(String(tp.trackId)) ?? 0;
          if (tp.lastPlayedAtMs > prev) {
            this.lastTrackEndedAtMs.set(String(tp.trackId), tp.lastPlayedAtMs);
          }
        }
        this.model = fitPlaybackMlSuite(this.events, {
          ...(favoriteIds !== undefined ? { favoriteIds } : {}),
          ...(favoriteAddedAtMs !== undefined ? { favoriteAddedAtMs } : {}),
          globalModel: this.globalModel,
          historyPriors: this.historyPriors,
        });
        this.revision += 1;
        return true;
      } catch {
        return false;
      }
    })();
    this.priorsHydrationInFlight = run;
    try {
      return await run;
    } finally {
      if (this.priorsHydrationInFlight === run) {
        this.priorsHydrationInFlight = null;
      }
    }
  }

  /**
   * Privacy-preserving FedAvg sync: skips network in `local_only` mode, otherwise
   * pulls global weights and submits only clipped DP weight deltas.
   */
  async syncFederatedModel(
    api: GraceApiClient,
    options?: { readonly minSamples?: number },
  ): Promise<FederatedSyncResult> {
    const mode = this.settings.federatedPrivacyMode;
    if (mode === "local_only") {
      return {
        privacyMode: mode,
        pulled: false,
        uploaded: false,
        round: this.model.federatedRound,
      };
    }
    if (this.syncInFlight) return this.syncInFlight;
    const run = this.performFederatedSync(api, mode, options?.minSamples);
    this.syncInFlight = run;
    try {
      return await run;
    } finally {
      this.syncInFlight = null;
    }
  }

  private async performFederatedSync(
    api: GraceApiClient,
    privacyMode: FederatedPrivacyMode,
    minSamples = DEFAULT_FEDERATED_MIN_SAMPLES,
  ): Promise<FederatedSyncResult> {
    let pulled = false;
    let uploaded = false;
    const nowMs = Date.now();

    try {
      const remoteGlobal = await api.getFederatedModel();
      if (remoteGlobal && isCompatibleFederatedWeights(remoteGlobal.weights)) {
        const hadNewer = remoteGlobal.round > this.model.federatedRound;
        applyFederatedGlobalModel(this.model, remoteGlobal, { resetPendingSamples: false });
        this.globalModel = remoteGlobal;
        this.lastFederatedSyncMs = nowMs;
        pulled = hadNewer || this.globalModel.round >= 0;
        this.persistFederatedState();
      }
    } catch {
      // Offline or federated endpoint unavailable: continue fully offline.
      return {
        privacyMode,
        pulled: false,
        uploaded: false,
        round: this.model.federatedRound,
      };
    }

    const update = createFederatedModelUpdate(this.model, {
      privacyMode,
      updateId: makeOpaqueUpdateId(nowMs),
      minSamples,
    });
    if (update) {
      try {
        const updatedGlobal = await api.submitFederatedModelUpdate(update);
        if (updatedGlobal && isCompatibleFederatedWeights(updatedGlobal.weights)) {
          applyFederatedGlobalModel(this.model, updatedGlobal, { resetPendingSamples: true });
          this.globalModel = updatedGlobal;
          this.lastFederatedSyncMs = Date.now();
          uploaded = updatedGlobal.accepted !== false;
          this.persistFederatedState();
        }
      } catch {
        // Keep pending local delta for the next online window.
      }
    }

    if (pulled || uploaded) {
      this.revision += 1;
    }
    return {
      privacyMode,
      pulled,
      uploaded,
      round: this.model.federatedRound,
    };
  }

  resetLocalData(): void {
    this.events.length = 0;
    this.eventIds.clear();
    this.tasteAffinities.clear();
    this.lastTrackEndedAtMs.clear();
    this.active = null;
    this.sessionSkipStreak = 0;
    this.sessionTrackIndex = 0;
    this.consecutiveAutoSkips = 0;
    this.lastArtist = null;
    this.lastAlbum = null;
    this.globalModel = null;
    this.historyPriors = null;
    this.lastFederatedSyncMs = null;
    this.model = createPlaybackMlSuite();
    try {
      this.storage.removeItem(STORAGE_PLAYBACK_TELEMETRY);
      this.storage.removeItem(STORAGE_FEDERATED_MODEL);
      this.storage.removeItem(STORAGE_TASTE_AFFINITIES);
      this.storage.removeItem(STORAGE_HISTORY_PRIORS);
    } catch {
      // Ignore storage failures.
    }
    this.revision += 1;
  }

  private appendLocalEvent(
    event: PlaybackTelemetryEvent,
    isFavorite: boolean,
    favoriteAddedAtMs?: number,
  ): void {
    if (this.eventIds.has(event.eventId)) return;
    this.eventIds.add(event.eventId);
    this.events.push(event);
    observePlaybackTelemetry(this.model, event, {
      isFavorite,
      favoriteAddedAtMs,
      previousArtist: this.lastArtist,
      previousAlbum: this.lastAlbum,
    });
    if (this.events.length > MAX_LOCAL_EVENTS) {
      const removed = this.events.splice(0, this.events.length - MAX_LOCAL_EVENTS);
      for (const r of removed) this.eventIds.delete(r.eventId);
    }
    this.revision += 1;
    this.persistLocalEvents();
  }

  private loadFromStorage(
    favoriteIds?: ReadonlySet<TrackId>,
    favoriteAddedAtMs?: ReadonlyMap<TrackId, number>,
  ): void {
    try {
      const rawFed = this.storage.getItem(STORAGE_FEDERATED_MODEL);
      if (rawFed) {
        const parsed = JSON.parse(rawFed) as Partial<StoredFederatedState>;
        if (
          parsed &&
          parsed.globalModel &&
          isCompatibleFederatedWeights(parsed.globalModel.weights)
        ) {
          this.globalModel = parsed.globalModel;
          this.lastFederatedSyncMs =
            typeof parsed.lastSyncMs === "number" ? parsed.lastSyncMs : null;
        }
      }
    } catch {
      // Ignore corrupt federated cache.
    }

    try {
      const rawTaste = this.storage.getItem(STORAGE_TASTE_AFFINITIES);
      if (rawTaste) {
        const parsed = JSON.parse(rawTaste) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === "number" && Number.isFinite(value)) {
              this.tasteAffinities.set(key, value);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt taste cache.
    }

    try {
      const rawEvents = this.storage.getItem(STORAGE_PLAYBACK_TELEMETRY);
      if (rawEvents) {
        const parsed = JSON.parse(rawEvents) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const ev = sanitizeLocalEvent(item);
            if (!ev || this.eventIds.has(ev.eventId)) continue;
            this.eventIds.add(ev.eventId);
            this.events.push(ev);
            if (ev.trackId) {
              const prev = this.lastTrackEndedAtMs.get(String(ev.trackId)) ?? 0;
              if (ev.endedAtMs > prev)
                this.lastTrackEndedAtMs.set(String(ev.trackId), ev.endedAtMs);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt local event buffer.
    }

    try {
      const rawPriors = this.storage.getItem(STORAGE_HISTORY_PRIORS);
      if (rawPriors) {
        const parsed = JSON.parse(rawPriors) as Partial<HistoryMlPriorsResponse>;
        if (
          parsed &&
          typeof parsed.totalPlays === "number" &&
          Array.isArray(parsed.tracks) &&
          Array.isArray(parsed.artists) &&
          Array.isArray(parsed.daypartPlays) &&
          Array.isArray(parsed.dayOfWeekPlays) &&
          Array.isArray(parsed.quarterPlays)
        ) {
          this.historyPriors = parsed as HistoryMlPriorsResponse;
          for (const tp of this.historyPriors.tracks) {
            const prev = this.lastTrackEndedAtMs.get(String(tp.trackId)) ?? 0;
            if (tp.lastPlayedAtMs > prev) {
              this.lastTrackEndedAtMs.set(String(tp.trackId), tp.lastPlayedAtMs);
            }
          }
        }
      }
    } catch {
      // Ignore corrupt history priors cache.
    }

    // Reconstruct on-device ML suite offline from federated anchor + history priors + local events.
    this.model = fitPlaybackMlSuite(this.events, {
      ...(favoriteIds !== undefined ? { favoriteIds } : {}),
      ...(favoriteAddedAtMs !== undefined ? { favoriteAddedAtMs } : {}),
      globalModel: this.globalModel,
      historyPriors: this.historyPriors,
    });
  }

  private persistHistoryPriors(): void {
    if (!this.historyPriors) return;
    try {
      this.storage.setItem(STORAGE_HISTORY_PRIORS, JSON.stringify(this.historyPriors));
    } catch {
      // Ignore storage quota errors.
    }
  }

  private persistLocalEvents(): void {
    try {
      this.storage.setItem(STORAGE_PLAYBACK_TELEMETRY, JSON.stringify(this.events));
    } catch {
      // Ignore storage quota errors.
    }
  }

  private persistFederatedState(): void {
    if (!this.globalModel) return;
    try {
      const payload: StoredFederatedState = {
        globalModel: this.globalModel,
        lastSyncMs: this.lastFederatedSyncMs,
      };
      this.storage.setItem(STORAGE_FEDERATED_MODEL, JSON.stringify(payload));
    } catch {
      // Ignore storage quota errors.
    }
  }

  private persistTasteAffinities(): void {
    try {
      this.storage.setItem(
        STORAGE_TASTE_AFFINITIES,
        JSON.stringify(Object.fromEntries(this.tasteAffinities)),
      );
    } catch {
      // Ignore storage quota errors.
    }
  }
}

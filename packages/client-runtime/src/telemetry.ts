// @effect-diagnostics globalDate:off globalTimers:off -- offline client ML engine reads local wall clock/timezone for diurnal features and coalesces telemetry persistence with a timer.
declare function setTimeout(callback: () => void, ms: number): unknown;
declare function clearTimeout(handle: unknown): void;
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
  decomposeLocalTime,
  DEFAULT_FEDERATED_MIN_SAMPLES,
  evaluateAutoSkip,
  fitPlaybackMlSuite,
  inferAudioFlow,
  isCompatibleFederatedWeights,
  isSkipOutcome,
  observePlaybackTelemetry,
  predictTrackSkip,
  rerankRadioCandidates,
  scoreTracksForShuffleVectors,
  scoreTracksForSmartShuffle,
  suggestTracksForContext,
  summarizeVolumeTrace,
  type AutoSkipDecision,
  type PlaybackMlSuite,
  type ShuffleScoreVectors,
  type SkipFrequencyReport,
  type SkipModelContext,
  type SkipTrackFeatureInput,
  type TrackSkipPrediction,
  type TrackSuggestion,
  type VolumeTraceSample,
} from "@grace/domain";
import type { GraceApiClient } from "./api.ts";
import type { GraceStorageHost } from "./host.ts";
import { readStoredMlSettings, writeStoredMlSettings } from "./prefs.ts";
import {
  loadStoredEvents,
  loadStoredFederatedState,
  loadStoredHistoryPriors,
  loadStoredTasteAffinities,
  STORAGE_FEDERATED_MODEL,
  STORAGE_HISTORY_PRIORS,
  STORAGE_PLAYBACK_TELEMETRY,
  STORAGE_TASTE_AFFINITIES,
  writeStorageValue,
  type StoredFederatedState,
} from "./telemetryStorage.ts";

export { STORAGE_FEDERATED_MODEL, STORAGE_PLAYBACK_TELEMETRY, STORAGE_TASTE_AFFINITIES };

const MAX_LOCAL_EVENTS = 1_500;
const MIN_EVENT_PLAYED_MS = 1_200;
const DEFAULT_HISTORY_PRIORS_MIN_REFRESH_INTERVAL_MS = 5 * 60_000;
const HISTORY_PRIORS_RETRY_BACKOFF_MS = 30_000;

export interface HydrateHistoryPriorsOptions {
  readonly nowMs?: number;
  readonly force?: boolean;
  readonly minRefreshIntervalMs?: number;
}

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
  // JS getTimezoneOffset() is UTC - local; negate to get local - UTC.
  return -new Date(nowMs).getTimezoneOffset();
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

interface MlContextOptions {
  readonly nowMs?: number | undefined;
  readonly queueLength?: number | undefined;
  readonly favoriteIds?: ReadonlySet<TrackId> | undefined;
  readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number> | undefined;
}

interface MlSuggestionOptions extends MlContextOptions {
  readonly limit?: number | undefined;
  readonly excludeTrackIds?: ReadonlySet<TrackId> | undefined;
}

interface SuggestionCacheEntry {
  readonly revision: number;
  readonly tracks: ReadonlyArray<SkipTrackFeatureInput>;
  readonly tracksLength: number;
  readonly limit: number;
  readonly excludeTrackIds: ReadonlySet<TrackId> | undefined;
  readonly excludeSize: number;
  readonly excludeSnapshot: ReadonlySet<TrackId> | null;
  readonly favoriteIds: ReadonlySet<TrackId> | undefined;
  readonly favoriteIdsSize: number;
  readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number> | undefined;
  readonly favoriteAddedAtMsSize: number;
  readonly activeTrackId: TrackId | null;
  readonly daypart: string;
  readonly timeBucket: number;
  readonly result: Array<TrackSuggestion<SkipTrackFeatureInput>>;
}

const sameExcludedTrackIds = (
  cached: SuggestionCacheEntry,
  excludeTrackIds: ReadonlySet<TrackId> | undefined,
): boolean => {
  if (cached.excludeTrackIds === excludeTrackIds) return true;
  const size = excludeTrackIds?.size ?? 0;
  if (cached.excludeSize !== size) return false;
  if (size === 0) return true;
  if (cached.excludeSnapshot === null || excludeTrackIds === undefined) return false;
  for (const id of excludeTrackIds) {
    if (!cached.excludeSnapshot.has(id)) return false;
  }
  return true;
};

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
  private historyPriorsLastAttemptAtMs: number | null = null;
  private historyPriorsLastAttemptTzOffsetMin: number | null = null;
  private historyPriorsLastAttemptFailed = false;
  private revision = 0;
  private eventsPersistDirty = false;
  private eventsPersistTimer: unknown = undefined;
  private suggestionCache: SuggestionCacheEntry | null = null;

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

  invalidateSuggestionCache(): void {
    this.suggestionCache = null;
  }

  setSettings(patch: Partial<PlaybackMlSettings>): PlaybackMlSettings {
    this.settings = writeStoredMlSettings(this.storage, {
      ...this.settings,
      ...patch,
    });
    this.invalidateSuggestionCache();
    this.revision += 1;
    return this.settings;
  }

  getModel(): PlaybackMlSuite {
    return this.model;
  }

  getEvents(): ReadonlyArray<PlaybackTelemetryEvent> {
    return this.events;
  }

  flush(): void {
    if (this.eventsPersistTimer !== undefined) {
      clearTimeout(this.eventsPersistTimer);
      this.eventsPersistTimer = undefined;
    }
    if (!this.eventsPersistDirty) return;
    this.eventsPersistDirty = false;
    writeStorageValue(this.storage, STORAGE_PLAYBACK_TELEMETRY, this.events);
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
        const clamped = Math.min(1, score);
        const prev = this.tasteAffinities.get(trackId) ?? 0;
        const next = Math.max(prev, clamped);
        if (next - prev >= 0.01) {
          this.tasteAffinities.set(trackId, next);
          changed = true;
        }
      }
    }
    if (changed) {
      this.persistTasteAffinities();
      this.invalidateSuggestionCache();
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

  updatePosition(positionMs: number, isPlaying = true, nowMs = Date.now()): void {
    if (!this.active) return;
    const pos = Math.max(0, Math.round(positionMs));
    if (this.active.isPlaying && isPlaying) {
      const wallDelta = Math.max(0, Math.min(10_000, nowMs - this.active.lastProgressWallMs));
      const posDelta = Math.max(0, pos - this.active.lastPositionMs);
      this.active.playedMs += posDelta > 0 && posDelta <= 10_000 ? posDelta : wallDelta;
    }
    this.active.lastPositionMs = pos;
    if (pos > this.active.maxPositionMs) this.active.maxPositionMs = pos;
    this.active.isPlaying = isPlaying;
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

  private buildContext(options?: MlContextOptions): SkipModelContext {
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

  predictTrack(track: SkipTrackFeatureInput, options?: MlContextOptions): TrackSkipPrediction {
    return predictTrackSkip(this.model, track, this.buildContext(options));
  }

  evaluateAutoSkip(
    track: SkipTrackFeatureInput,
    trigger: PlaybackTrigger,
    options?: MlContextOptions,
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

  getFrequencyReport(options?: MlContextOptions): SkipFrequencyReport {
    return buildSkipFrequencyReport(this.model, this.buildContext(options));
  }

  scoreTracksForShuffle<T extends SkipTrackFeatureInput>(
    tracks: ReadonlyArray<T>,
    options?: MlContextOptions,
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

  scoreShuffleVectors<T extends SkipTrackFeatureInput>(
    tracks: ReadonlyArray<T>,
    options?: MlContextOptions,
  ): ShuffleScoreVectors {
    return scoreTracksForShuffleVectors(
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
    options?: MlSuggestionOptions,
  ): Array<TrackSuggestion<T>> {
    if (!this.settings.smartSuggestions || tracks.length === 0) return [];
    const nowMs = options?.nowMs ?? Date.now();
    const limit = options?.limit ?? 8;
    const excludeTrackIds = options?.excludeTrackIds;
    const excludeSize = excludeTrackIds?.size ?? 0;
    const favoriteIds = options?.favoriteIds;
    const favoriteAddedAtMs = options?.favoriteAddedAtMs;
    const activeTrackId = this.getActiveTrackId();
    const tzOffsetMin = getLocalTzOffsetMin(nowMs);
    const daypart = decomposeLocalTime(nowMs, tzOffsetMin).daypart;
    const timeBucket = Math.floor(nowMs / 30_000);
    const cached = this.suggestionCache;
    if (
      cached !== null &&
      cached.revision === this.revision &&
      cached.tracks === tracks &&
      cached.tracksLength === tracks.length &&
      cached.limit === limit &&
      sameExcludedTrackIds(cached, excludeTrackIds) &&
      cached.favoriteIds === favoriteIds &&
      cached.favoriteIdsSize === (favoriteIds?.size ?? 0) &&
      cached.favoriteAddedAtMs === favoriteAddedAtMs &&
      cached.favoriteAddedAtMsSize === (favoriteAddedAtMs?.size ?? 0) &&
      cached.activeTrackId === activeTrackId &&
      cached.daypart === daypart &&
      cached.timeBucket === timeBucket
    ) {
      return cached.result as Array<TrackSuggestion<T>>;
    }
    const result = suggestTracksForContext(
      this.model,
      tracks,
      this.buildContext({
        nowMs,
        queueLength: tracks.length,
        favoriteIds,
        favoriteAddedAtMs,
      }),
      {
        limit,
        ...(excludeTrackIds !== undefined ? { excludeTrackIds } : {}),
      },
    );
    this.suggestionCache = {
      revision: this.revision,
      tracks,
      tracksLength: tracks.length,
      limit,
      excludeTrackIds,
      excludeSize,
      excludeSnapshot:
        excludeTrackIds !== undefined && excludeTrackIds.size > 0 ? new Set(excludeTrackIds) : null,
      favoriteIds,
      favoriteIdsSize: favoriteIds?.size ?? 0,
      favoriteAddedAtMs,
      favoriteAddedAtMsSize: favoriteAddedAtMs?.size ?? 0,
      activeTrackId,
      daypart,
      timeBucket,
      result: result as Array<TrackSuggestion<SkipTrackFeatureInput>>,
    };
    return result;
  }

  rerankRadioCandidates<T extends SkipTrackFeatureInput>(
    seedTrack: SkipTrackFeatureInput,
    candidates: ReadonlyArray<T>,
    options?: MlContextOptions,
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
    options?: HydrateHistoryPriorsOptions,
  ): Promise<boolean> {
    if (this.priorsHydrationInFlight) return this.priorsHydrationInFlight;
    const nowMs = options?.nowMs ?? Date.now();
    const tzOffsetMin = getLocalTzOffsetMin(nowMs);
    const normalizedTzOffsetMin = Math.round(tzOffsetMin);
    const configuredInterval = options?.minRefreshIntervalMs;
    const minRefreshIntervalMs =
      configuredInterval !== undefined && Number.isFinite(configuredInterval)
        ? Math.max(0, configuredInterval)
        : DEFAULT_HISTORY_PRIORS_MIN_REFRESH_INTERVAL_MS;
    if (!options?.force && this.historyPriorsLastAttemptAtMs !== null) {
      const sameTz = this.historyPriorsLastAttemptTzOffsetMin === normalizedTzOffsetMin;
      if (sameTz) {
        const effectiveIntervalMs = this.historyPriorsLastAttemptFailed
          ? Math.min(minRefreshIntervalMs, HISTORY_PRIORS_RETRY_BACKOFF_MS)
          : minRefreshIntervalMs;
        const elapsedMs = nowMs - this.historyPriorsLastAttemptAtMs;
        if (elapsedMs >= 0 && elapsedMs < effectiveIntervalMs) return false;
      }
    }
    const run = (async () => {
      try {
        const priors = await api.getHistoryMlPriors(tzOffsetMin);
        this.historyPriorsLastAttemptAtMs = nowMs;
        this.historyPriorsLastAttemptTzOffsetMin = normalizedTzOffsetMin;
        this.historyPriorsLastAttemptFailed = false;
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
        this.invalidateSuggestionCache();
        this.revision += 1;
        return true;
      } catch {
        this.historyPriorsLastAttemptAtMs = nowMs;
        this.historyPriorsLastAttemptTzOffsetMin = normalizedTzOffsetMin;
        this.historyPriorsLastAttemptFailed = true;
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
        this.invalidateSuggestionCache();
        this.globalModel = remoteGlobal;
        this.lastFederatedSyncMs = nowMs;
        pulled = hadNewer;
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
          this.invalidateSuggestionCache();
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
    if (this.eventsPersistTimer !== undefined) {
      clearTimeout(this.eventsPersistTimer);
      this.eventsPersistTimer = undefined;
    }
    this.eventsPersistDirty = false;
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
    this.historyPriorsLastAttemptAtMs = null;
    this.historyPriorsLastAttemptTzOffsetMin = null;
    this.historyPriorsLastAttemptFailed = false;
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
    this.invalidateSuggestionCache();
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
    this.invalidateSuggestionCache();
    this.revision += 1;
    this.scheduleLocalEventsPersist();
  }

  private loadFromStorage(
    favoriteIds?: ReadonlySet<TrackId>,
    favoriteAddedAtMs?: ReadonlyMap<TrackId, number>,
  ): void {
    const storedFed = loadStoredFederatedState(this.storage);
    if (storedFed && isCompatibleFederatedWeights(storedFed.globalModel.weights)) {
      this.globalModel = storedFed.globalModel;
      this.lastFederatedSyncMs = storedFed.lastSyncMs;
    }

    for (const [key, value] of loadStoredTasteAffinities(this.storage)) {
      this.tasteAffinities.set(key, value);
    }

    for (const ev of loadStoredEvents(this.storage)) {
      if (this.eventIds.has(ev.eventId)) continue;
      this.eventIds.add(ev.eventId);
      this.events.push(ev);
      if (ev.trackId) {
        const prev = this.lastTrackEndedAtMs.get(String(ev.trackId)) ?? 0;
        if (ev.endedAtMs > prev) this.lastTrackEndedAtMs.set(String(ev.trackId), ev.endedAtMs);
      }
    }

    const storedPriors = loadStoredHistoryPriors(this.storage);
    if (storedPriors) {
      this.historyPriors = storedPriors;
      for (const tp of this.historyPriors.tracks) {
        const prev = this.lastTrackEndedAtMs.get(String(tp.trackId)) ?? 0;
        if (tp.lastPlayedAtMs > prev) {
          this.lastTrackEndedAtMs.set(String(tp.trackId), tp.lastPlayedAtMs);
        }
      }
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
    writeStorageValue(this.storage, STORAGE_HISTORY_PRIORS, this.historyPriors);
  }

  private scheduleLocalEventsPersist(): void {
    this.eventsPersistDirty = true;
    if (this.eventsPersistTimer !== undefined) return;
    this.eventsPersistTimer = setTimeout(() => {
      this.eventsPersistTimer = undefined;
      this.flush();
    }, 500);
  }

  private persistFederatedState(): void {
    if (!this.globalModel) return;
    const payload: StoredFederatedState = {
      globalModel: this.globalModel,
      lastSyncMs: this.lastFederatedSyncMs,
    };
    writeStorageValue(this.storage, STORAGE_FEDERATED_MODEL, payload);
  }

  private persistTasteAffinities(): void {
    writeStorageValue(
      this.storage,
      STORAGE_TASTE_AFFINITIES,
      Object.fromEntries(this.tasteAffinities),
    );
  }
}

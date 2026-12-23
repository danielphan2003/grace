// @effect-diagnostics globalDate:off -- client playback telemetry uses wall-clock timestamps and local timezone offset for diurnal skip modeling.
import type {
  LyricsDocument,
  PlaybackOutcome,
  PlaybackPlatform,
  PlaybackSkipSource,
  PlaybackTelemetryEvent,
  PlaybackTrigger,
  Track,
  TrackId,
} from "@grace/contracts";
import {
  buildSkipFrequencyReport,
  classifySongZone,
  createSkipIntelligenceModel,
  fitSkipIntelligenceModel,
  inferAudioFlow,
  observePlaybackTelemetry,
  predictTrackSkip,
  scoreTracksForSmartShuffle,
  summarizeVolumeTrace,
  type SkipFrequencyReport,
  type SkipIntelligenceModel,
  type SkipModelContext,
  type TrackSkipPrediction,
  type VolumeTraceSample,
} from "@grace/domain";
import type { GraceApiClient } from "./api.ts";
import type { GraceStorageHost } from "./host.ts";

export const STORAGE_PLAYBACK_TELEMETRY = "grace.playbackTelemetry.v1";
export const STORAGE_PLAYBACK_TELEMETRY_OUTBOX = "grace.playbackTelemetryOutbox.v1";
export const STORAGE_TASTE_AFFINITIES = "grace.tasteAffinities.v1";

const MAX_STORED_EVENTS = 1_500;
const MAX_OUTBOX_EVENTS = 250;
const MAX_VOLUME_SAMPLES = 64;
const SKIP_COMPLETION_THRESHOLD = 0.85;
const MIN_MEANINGFUL_PLAY_MS = 1_200;

interface ActivePlaybackSession {
  readonly track: Track;
  readonly rawTrackId?: TrackId;
  readonly trigger: PlaybackTrigger;
  readonly startedAtMs: number;
  readonly queueLength: number;
  readonly queueIndex: number;
  readonly volumeSamples: Array<VolumeTraceSample>;
  lastPositionMs: number;
}

export interface FinishTrackOptions {
  readonly outcome?: PlaybackOutcome;
  readonly skipSource: PlaybackSkipSource;
  readonly endedPositionMs: number;
  readonly durationMs?: number;
  readonly lyrics?: LyricsDocument | null;
  readonly energyRatio?: number | null;
  readonly nowMs?: number;
  readonly tzOffsetMin?: number;
  readonly isFavorite?: boolean;
}

function getLocalTzOffsetMin(): number {
  return -new Date().getTimezoneOffset();
}

function readJson(storage: GraceStorageHost, key: string): unknown {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function writeJson(storage: GraceStorageHost, key: string, value: unknown): void {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage write errors (quota / private mode).
  }
}

function isTelemetryEventLike(value: unknown): value is PlaybackTelemetryEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.eventId === "string" &&
    r.eventId.length > 0 &&
    typeof r.endedAtMs === "number" &&
    typeof r.outcome === "string" &&
    typeof r.platform === "string"
  );
}

/**
 * Shared on-device playback telemetry collector, offline ring-buffer, server
 * synchronizer, and live online SkipIntelligenceModel wrapper used by both
 * Grace mobile (`GraceClientStore`) and Grace web/desktop (`GracePlayerStore`).
 */
export class PlaybackTelemetryEngine {
  private readonly storage: GraceStorageHost;
  private readonly platform: PlaybackPlatform;
  private events: Array<PlaybackTelemetryEvent> = [];
  private outbox: Array<PlaybackTelemetryEvent> = [];
  private tasteAffinities = new Map<string, number>();
  private model: SkipIntelligenceModel = createSkipIntelligenceModel();
  private active: ActivePlaybackSession | null = null;
  private sessionSkipStreak = 0;
  private sessionTrackIndex = 0;
  private previousArtist: string | null = null;
  private previousAlbum: string | null = null;
  private lastPlayedAtByTrack = new Map<string, number>();
  private eventSeq = 0;
  private revision = 0;
  private lastSyncedEndedAtMs = 0;

  constructor(options: {
    readonly storage: GraceStorageHost;
    readonly platform: PlaybackPlatform;
    readonly favoriteIds?: ReadonlySet<TrackId>;
  }) {
    this.storage = options.storage;
    this.platform = options.platform;
    this.hydrate(options.favoriteIds);
  }

  private hydrate(favoriteIds?: ReadonlySet<TrackId>): void {
    const rawEvents = readJson(this.storage, STORAGE_PLAYBACK_TELEMETRY);
    if (Array.isArray(rawEvents)) {
      this.events = rawEvents.filter(isTelemetryEventLike).slice(-MAX_STORED_EVENTS);
    }
    const rawOutbox = readJson(this.storage, STORAGE_PLAYBACK_TELEMETRY_OUTBOX);
    if (Array.isArray(rawOutbox)) {
      this.outbox = rawOutbox.filter(isTelemetryEventLike).slice(-MAX_OUTBOX_EVENTS);
    }
    const rawTaste = readJson(this.storage, STORAGE_TASTE_AFFINITIES);
    if (rawTaste && typeof rawTaste === "object" && !Array.isArray(rawTaste)) {
      for (const [k, v] of Object.entries(rawTaste as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1) {
          this.tasteAffinities.set(k, v);
        }
      }
    }
    for (const ev of this.events) {
      if (ev.trackId) {
        const prev = this.lastPlayedAtByTrack.get(ev.trackId) ?? 0;
        if (ev.endedAtMs > prev) this.lastPlayedAtByTrack.set(ev.trackId, ev.endedAtMs);
      }
      if (ev.endedAtMs > this.lastSyncedEndedAtMs) {
        this.lastSyncedEndedAtMs = ev.endedAtMs;
      }
    }
    this.model = fitSkipIntelligenceModel(this.events, favoriteIds);
  }

  private persist(): void {
    writeJson(this.storage, STORAGE_PLAYBACK_TELEMETRY, this.events.slice(-MAX_STORED_EVENTS));
    writeJson(
      this.storage,
      STORAGE_PLAYBACK_TELEMETRY_OUTBOX,
      this.outbox.slice(-MAX_OUTBOX_EVENTS),
    );
  }

  private persistTaste(): void {
    writeJson(
      this.storage,
      STORAGE_TASTE_AFFINITIES,
      Object.fromEntries(this.tasteAffinities.entries()),
    );
  }

  getPlatform(): PlaybackPlatform {
    return this.platform;
  }

  getRevision(): number {
    return this.revision;
  }

  getSessionSkipStreak(): number {
    return this.sessionSkipStreak;
  }

  getEvents(): ReadonlyArray<PlaybackTelemetryEvent> {
    return this.events;
  }

  getModel(): SkipIntelligenceModel {
    return this.model;
  }

  getActiveTrackId(): TrackId | null {
    return this.active?.track.id ?? null;
  }

  beginTrack(input: {
    readonly track: Track;
    readonly rawTrackId?: TrackId;
    readonly trigger: PlaybackTrigger;
    readonly queueLength: number;
    readonly queueIndex: number;
    readonly initialVolume?: number | null;
    readonly nowMs?: number;
  }): void {
    const nowMs = input.nowMs ?? Date.now();
    const volumeSamples: Array<VolumeTraceSample> = [];
    if (typeof input.initialVolume === "number" && Number.isFinite(input.initialVolume)) {
      volumeSamples.push({
        timestampMs: nowMs,
        positionMs: 0,
        volume: Math.max(0, Math.min(1, input.initialVolume)),
      });
    }
    this.active = {
      track: input.track,
      ...(input.rawTrackId !== undefined ? { rawTrackId: input.rawTrackId } : {}),
      trigger: input.trigger,
      startedAtMs: nowMs,
      queueLength: Math.max(0, input.queueLength),
      queueIndex: input.queueIndex,
      volumeSamples,
      lastPositionMs: 0,
    };
  }

  updatePosition(positionMs: number): void {
    if (!this.active || !Number.isFinite(positionMs)) return;
    if (positionMs > this.active.lastPositionMs) {
      this.active.lastPositionMs = positionMs;
    }
  }

  recordVolumeSample(volume: number, positionMs?: number, nowMs = Date.now()): void {
    if (!this.active || !Number.isFinite(volume)) return;
    const clamped = Math.max(0, Math.min(1, volume));
    const samples = this.active.volumeSamples;
    const last = samples.length > 0 ? samples[samples.length - 1] : null;
    if (last && Math.abs(last.volume - clamped) < 0.005) return;
    const pos = Math.max(0, positionMs ?? this.active.lastPositionMs);
    if (samples.length >= MAX_VOLUME_SAMPLES) {
      // Keep the opening sample and drop the second oldest to preserve start->end trajectory.
      samples.splice(1, 1);
    }
    samples.push({ timestampMs: nowMs, positionMs: pos, volume: clamped });
  }

  finishTrack(options: FinishTrackOptions): PlaybackTelemetryEvent | null {
    const active = this.active;
    if (!active) return null;
    this.active = null;

    const nowMs = options.nowMs ?? Date.now();
    const tzOffsetMin = options.tzOffsetMin ?? getLocalTzOffsetMin();
    const durationMs = Math.max(0, Math.round(options.durationMs ?? active.track.durationMs));
    const endedPositionMs = Math.max(
      0,
      Math.round(Math.max(options.endedPositionMs, active.lastPositionMs)),
    );
    const wallElapsedMs = Math.max(0, nowMs - active.startedAtMs);
    const playedMs = Math.min(
      durationMs > 0 ? durationMs : Math.max(endedPositionMs, wallElapsedMs),
      Math.max(endedPositionMs, Math.min(wallElapsedMs, endedPositionMs + 5_000)),
    );
    const completionRatio =
      durationMs > 0
        ? Math.max(0, Math.min(1, endedPositionMs / durationMs))
        : playedMs >= 30_000
          ? 1
          : 0;

    let outcome: PlaybackOutcome =
      options.outcome ?? (completionRatio >= SKIP_COMPLETION_THRESHOLD ? "completed" : "skipped");

    // Ignore ultra-short accidental bounces (<1.2s) only when interrupted, never when explicitly skipped.
    if (outcome === "interrupted" && playedMs < MIN_MEANINGFUL_PLAY_MS) {
      return null;
    }

    const skipTimestampMs = outcome === "skipped" ? nowMs : null;
    const volSummary = summarizeVolumeTrace(active.volumeSamples, durationMs, skipTimestampMs);

    let skipSource: PlaybackSkipSource = outcome === "completed" ? "none" : options.skipSource;
    if (
      outcome === "skipped" &&
      volSummary.suspectedVolumeKeySkip &&
      (skipSource === "notification" || skipSource === "media_key" || skipSource === "unknown")
    ) {
      skipSource = "volume_key";
    }

    const songZone = classifySongZone(completionRatio);
    const audioFlow = inferAudioFlow(
      endedPositionMs,
      durationMs,
      options.lyrics,
      options.energyRatio,
    );

    const trackKey = String(active.rawTrackId ?? active.track.id);
    const prevPlayedAt = this.lastPlayedAtByTrack.get(trackKey) ?? 0;
    const inactivityGapMs =
      prevPlayedAt > 0 && active.startedAtMs > prevPlayedAt
        ? Math.round(active.startedAtMs - prevPlayedAt)
        : 0;
    this.lastPlayedAtByTrack.set(trackKey, nowMs);

    const audioMuseAffinity =
      this.tasteAffinities.get(String(active.track.id)) ?? this.tasteAffinities.get(trackKey);

    this.eventSeq += 1;
    const eventId = `${this.platform}_${nowMs.toString(36)}_${this.eventSeq.toString(36)}`;
    const event: PlaybackTelemetryEvent = {
      eventId,
      trackId: active.rawTrackId ?? active.track.id,
      title: active.track.title,
      artist: active.track.artist,
      album: active.track.album,
      durationMs,
      startedAtMs: Math.round(active.startedAtMs),
      endedAtMs: Math.round(nowMs),
      tzOffsetMin: Math.round(tzOffsetMin),
      playedMs: Math.round(playedMs),
      endedPositionMs,
      completionRatio: Math.round(completionRatio * 10_000) / 10_000,
      songZone,
      audioFlow,
      outcome,
      skipSource,
      playTrigger: active.trigger,
      platform: this.platform,
      queueLength: active.queueLength,
      queueIndex: active.queueIndex,
      sessionSkipStreak: this.sessionSkipStreak,
      sessionTrackIndex: this.sessionTrackIndex,
      inactivityGapMs,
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
      ...(audioMuseAffinity !== undefined ? { audioMuseAffinity } : {}),
    };

    observePlaybackTelemetry(this.model, event, {
      previousArtist: this.previousArtist,
      previousAlbum: this.previousAlbum,
      isFavorite: options.isFavorite === true,
    });

    this.previousArtist = active.track.artist;
    this.previousAlbum = active.track.album;
    this.sessionTrackIndex += 1;
    if (outcome === "skipped") {
      this.sessionSkipStreak += 1;
    } else if (outcome === "completed") {
      this.sessionSkipStreak = 0;
    }

    this.events.push(event);
    if (this.events.length > MAX_STORED_EVENTS) {
      this.events = this.events.slice(-MAX_STORED_EVENTS);
    }
    this.outbox.push(event);
    if (this.outbox.length > MAX_OUTBOX_EVENTS) {
      this.outbox = this.outbox.slice(-MAX_OUTBOX_EVENTS);
    }
    this.revision += 1;
    this.persist();
    return event;
  }

  buildContext(options?: {
    readonly nowMs?: number;
    readonly tzOffsetMin?: number;
    readonly queueLength?: number;
    readonly favoriteIds?: ReadonlySet<TrackId>;
  }): SkipModelContext {
    return {
      nowMs: options?.nowMs ?? Date.now(),
      tzOffsetMin: options?.tzOffsetMin ?? getLocalTzOffsetMin(),
      platform: this.platform,
      sessionSkipStreak: this.sessionSkipStreak,
      sessionTrackIndex: this.sessionTrackIndex,
      queueLength: options?.queueLength ?? 0,
      previousArtist: this.previousArtist,
      previousAlbum: this.previousAlbum,
      ...(options?.favoriteIds ? { favoriteIds: options.favoriteIds } : {}),
      tasteAffinities: this.tasteAffinities,
    };
  }

  scoreTracksForShuffle<T extends Track>(
    tracks: ReadonlyArray<T>,
    options?: {
      readonly nowMs?: number;
      readonly tzOffsetMin?: number;
      readonly favoriteIds?: ReadonlySet<TrackId>;
    },
  ): {
    readonly skipScoreByTrackId: Map<TrackId, number>;
    readonly tasteBoostByTrackId: Map<TrackId, number>;
  } {
    return scoreTracksForSmartShuffle(
      this.model,
      tracks,
      this.buildContext({
        ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
        ...(options?.tzOffsetMin !== undefined ? { tzOffsetMin: options.tzOffsetMin } : {}),
        queueLength: tracks.length,
        ...(options?.favoriteIds ? { favoriteIds: options.favoriteIds } : {}),
      }),
    );
  }

  predictTrack(
    track: Track,
    options?: {
      readonly queueLength?: number;
      readonly favoriteIds?: ReadonlySet<TrackId>;
    },
  ): TrackSkipPrediction {
    return predictTrackSkip(
      this.model,
      {
        id: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
        isFavorite: options?.favoriteIds?.has(track.id) ?? false,
      },
      this.buildContext(options),
    );
  }

  getFrequencyReport(options?: {
    readonly queueLength?: number;
    readonly favoriteIds?: ReadonlySet<TrackId>;
  }): SkipFrequencyReport {
    return buildSkipFrequencyReport(this.model, this.buildContext(options));
  }

  async syncWithServer(
    api: GraceApiClient,
    options?: {
      readonly favoriteIds?: ReadonlySet<TrackId>;
      readonly includeTaste?: boolean;
      readonly mapRemoteTrackId?: (rawId: TrackId) => TrackId;
    },
  ): Promise<boolean> {
    let changed = false;

    if (this.outbox.length > 0) {
      const pending = this.outbox.slice(0, 100);
      try {
        await api.recordPlaybackTelemetry(pending);
        const sentIds = new Set(pending.map((e) => e.eventId));
        this.outbox = this.outbox.filter((e) => !sentIds.has(e.eventId));
        this.persist();
      } catch {
        // Keep outbox intact for next online sync.
      }
    }

    try {
      const remote = await api.getPlaybackTelemetry({
        sinceMs: this.lastSyncedEndedAtMs,
        limit: MAX_STORED_EVENTS,
        includeTaste: options?.includeTaste ?? true,
      });

      if (remote.tasteAffinities) {
        for (const [rawId, score] of Object.entries(remote.tasteAffinities)) {
          if (typeof score === "number" && Number.isFinite(score)) {
            const mapped = options?.mapRemoteTrackId
              ? String(options.mapRemoteTrackId(rawId as TrackId))
              : rawId;
            this.tasteAffinities.set(mapped, Math.max(0, Math.min(1, score)));
            this.tasteAffinities.set(rawId, Math.max(0, Math.min(1, score)));
          }
        }
        this.persistTaste();
        changed = true;
      }

      if (remote.events.length > 0) {
        const byId = new Map(this.events.map((e) => [e.eventId, e]));
        let added = 0;
        for (const ev of remote.events) {
          if (ev.endedAtMs > this.lastSyncedEndedAtMs) {
            this.lastSyncedEndedAtMs = ev.endedAtMs;
          }
          if (!byId.has(ev.eventId)) {
            const mappedTrackId =
              ev.trackId !== undefined && options?.mapRemoteTrackId
                ? options.mapRemoteTrackId(ev.trackId)
                : ev.trackId;
            const normalized: PlaybackTelemetryEvent =
              mappedTrackId !== undefined ? { ...ev, trackId: mappedTrackId } : ev;
            byId.set(ev.eventId, normalized);
            added += 1;
          }
        }
        if (added > 0) {
          this.events = [...byId.values()]
            .sort((a, b) => a.endedAtMs - b.endedAtMs)
            .slice(-MAX_STORED_EVENTS);
          for (const ev of this.events) {
            if (ev.trackId) {
              const prev = this.lastPlayedAtByTrack.get(ev.trackId) ?? 0;
              if (ev.endedAtMs > prev) this.lastPlayedAtByTrack.set(ev.trackId, ev.endedAtMs);
            }
          }
          this.model = fitSkipIntelligenceModel(this.events, options?.favoriteIds);
          this.revision += 1;
          this.persist();
          changed = true;
        }
      }
    } catch {
      // Stay fully functional offline.
    }

    return changed;
  }
}

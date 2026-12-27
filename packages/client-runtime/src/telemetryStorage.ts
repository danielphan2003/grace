import {
  isFiniteNumber,
  isNonEmptyString,
  isNonNegativeSafeInt,
  isSafeInt,
  PlaybackAudioFlow,
  PlaybackOutcome,
  PlaybackPlatform,
  PlaybackSkipSource,
  PlaybackSongZone,
  PlaybackTrigger,
  type FederatedGlobalModelResponse,
  type HistoryMlPriorsResponse,
  type PlaybackTelemetryEvent,
} from "@grace/contracts";
import * as Predicate from "effect/Predicate";
import type { GraceStorageHost } from "./host.ts";
import { readJsonFromStorage } from "./prefs.ts";

/** Strictly local on-device listening history ring buffer. Never uploaded. */
export const STORAGE_PLAYBACK_TELEMETRY = "grace.telemetry.local.v1";
/** Cached federated global model weights & round state (no raw listening logs). */
export const STORAGE_FEDERATED_MODEL = "grace.ml.federated.v2";
/** Optional local-only sonic affinity cache from AudioMuse radio interactions. */
export const STORAGE_TASTE_AFFINITIES = "grace.ml.taste.local.v1";
/** Cached aggregated server play-history priors for offline cold-start ML hydration. */
export const STORAGE_HISTORY_PRIORS = "grace.ml.history_priors.v1";

export interface StoredFederatedState {
  readonly globalModel: FederatedGlobalModelResponse;
  readonly lastSyncMs: number | null;
}

const isOptionalFinite = (value: unknown): boolean => value === undefined || isFiniteNumber(value);

const isEnumMember = (value: unknown, allowed: ReadonlySet<string>): boolean =>
  typeof value === "string" && allowed.has(value);

const PLAYBACK_SONG_ZONES: ReadonlySet<string> = new Set(PlaybackSongZone.literals);
const PLAYBACK_AUDIO_FLOWS: ReadonlySet<string> = new Set(PlaybackAudioFlow.literals);
const PLAYBACK_OUTCOMES: ReadonlySet<string> = new Set(PlaybackOutcome.literals);
const PLAYBACK_SKIP_SOURCES: ReadonlySet<string> = new Set(PlaybackSkipSource.literals);
const PLAYBACK_TRIGGERS: ReadonlySet<string> = new Set(PlaybackTrigger.literals);
const PLAYBACK_PLATFORMS: ReadonlySet<string> = new Set(PlaybackPlatform.literals);

function sanitizeLocalEvent(raw: unknown): PlaybackTelemetryEvent | null {
  if (!Predicate.isObject(raw)) return null;
  const r = raw;
  if (
    !isNonEmptyString(r.eventId) ||
    (r.trackId !== undefined && !isNonEmptyString(r.trackId)) ||
    typeof r.title !== "string" ||
    typeof r.artist !== "string" ||
    typeof r.album !== "string" ||
    !isNonNegativeSafeInt(r.durationMs) ||
    !isSafeInt(r.startedAtMs) ||
    !isSafeInt(r.endedAtMs) ||
    !isSafeInt(r.tzOffsetMin) ||
    !isNonNegativeSafeInt(r.playedMs) ||
    !isNonNegativeSafeInt(r.endedPositionMs) ||
    !isFiniteNumber(r.completionRatio) ||
    !isEnumMember(r.songZone, PLAYBACK_SONG_ZONES) ||
    !isEnumMember(r.audioFlow, PLAYBACK_AUDIO_FLOWS) ||
    !isEnumMember(r.outcome, PLAYBACK_OUTCOMES) ||
    !isEnumMember(r.skipSource, PLAYBACK_SKIP_SOURCES) ||
    !isEnumMember(r.playTrigger, PLAYBACK_TRIGGERS) ||
    !isEnumMember(r.platform, PLAYBACK_PLATFORMS) ||
    !isNonNegativeSafeInt(r.queueLength) ||
    !isSafeInt(r.queueIndex) ||
    !isNonNegativeSafeInt(r.sessionSkipStreak) ||
    !isNonNegativeSafeInt(r.sessionTrackIndex) ||
    !isNonNegativeSafeInt(r.inactivityGapMs) ||
    !isOptionalFinite(r.volumeStart) ||
    !isOptionalFinite(r.volumeEnd) ||
    !isOptionalFinite(r.volumeDelta) ||
    !isOptionalFinite(r.volumeFluctuation) ||
    !isOptionalFinite(r.volumeDeltaOpening) ||
    !isOptionalFinite(r.volumeDeltaClimax) ||
    !isNonNegativeSafeInt(r.volumeArtifactCount) ||
    !isOptionalFinite(r.audioMuseAffinity)
  ) {
    return null;
  }
  return r as unknown as PlaybackTelemetryEvent;
}

export function loadStoredFederatedState(storage: GraceStorageHost): StoredFederatedState | null {
  const storedFed = readJsonFromStorage(storage, STORAGE_FEDERATED_MODEL);
  if (!Predicate.isObject(storedFed) || !Predicate.isObject(storedFed.globalModel)) return null;
  const globalModel = storedFed.globalModel as unknown as FederatedGlobalModelResponse;
  return {
    globalModel,
    lastSyncMs: typeof storedFed.lastSyncMs === "number" ? storedFed.lastSyncMs : null,
  };
}

export function loadStoredTasteAffinities(storage: GraceStorageHost): Map<string, number> {
  const storedTaste = readJsonFromStorage(storage, STORAGE_TASTE_AFFINITIES);
  const affinities = new Map<string, number>();
  if (Predicate.isObject(storedTaste)) {
    for (const [key, value] of Object.entries(storedTaste)) {
      if (isFiniteNumber(value)) {
        affinities.set(key, value);
      }
    }
  }
  return affinities;
}

export function loadStoredEvents(storage: GraceStorageHost): Array<PlaybackTelemetryEvent> {
  const storedEvents = readJsonFromStorage(storage, STORAGE_PLAYBACK_TELEMETRY);
  const events: Array<PlaybackTelemetryEvent> = [];
  if (Array.isArray(storedEvents)) {
    for (const item of storedEvents) {
      const ev = sanitizeLocalEvent(item);
      if (ev) events.push(ev);
    }
  }
  return events;
}

export function loadStoredHistoryPriors(storage: GraceStorageHost): HistoryMlPriorsResponse | null {
  const storedPriors = readJsonFromStorage(storage, STORAGE_HISTORY_PRIORS);
  if (
    Predicate.isObject(storedPriors) &&
    typeof storedPriors.totalPlays === "number" &&
    Array.isArray(storedPriors.tracks) &&
    Array.isArray(storedPriors.artists) &&
    Array.isArray(storedPriors.daypartPlays) &&
    Array.isArray(storedPriors.dayOfWeekPlays) &&
    Array.isArray(storedPriors.quarterPlays)
  ) {
    return storedPriors as unknown as HistoryMlPriorsResponse;
  }
  return null;
}

export function writeStorageValue(storage: GraceStorageHost, key: string, value: unknown): void {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors.
  }
}

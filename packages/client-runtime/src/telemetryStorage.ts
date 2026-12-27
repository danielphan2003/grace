import type {
  FederatedGlobalModelResponse,
  HistoryMlPriorsResponse,
  PlaybackTelemetryEvent,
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

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);

const isNonNegativeInt = (value: unknown): value is number => isInteger(value) && value >= 0;

const isOptionalFinite = (value: unknown): boolean => value === undefined || isFiniteNumber(value);

const isEnumMember = (value: unknown, allowed: ReadonlyArray<string>): boolean =>
  typeof value === "string" && allowed.includes(value);

const PLAYBACK_SONG_ZONES: ReadonlyArray<string> = ["opening", "early", "middle", "late", "ending"];
const PLAYBACK_AUDIO_FLOWS: ReadonlyArray<string> = [
  "silent",
  "intro",
  "verse",
  "chorus",
  "climax",
  "outro",
  "instrumental",
  "unknown",
];
const PLAYBACK_OUTCOMES: ReadonlyArray<string> = [
  "completed",
  "skipped",
  "switched",
  "interrupted",
];
const PLAYBACK_SKIP_SOURCES: ReadonlyArray<string> = [
  "none",
  "in_app",
  "notification",
  "lockscreen",
  "volume_key",
  "media_key",
  "other_device",
  "auto",
  "unknown",
];
const PLAYBACK_TRIGGERS: ReadonlyArray<string> = [
  "manual_pick",
  "manual_search",
  "manual_replay",
  "auto_queue",
  "auto_shuffle",
  "auto_tiered_shuffle",
  "auto_repeat",
  "unknown",
];
const PLAYBACK_PLATFORMS: ReadonlyArray<string> = ["web", "desktop", "mobile"];

function sanitizeLocalEvent(raw: unknown): PlaybackTelemetryEvent | null {
  if (!Predicate.isObject(raw)) return null;
  const r = raw;
  if (
    typeof r.eventId !== "string" ||
    r.eventId.length === 0 ||
    (r.trackId !== undefined && typeof r.trackId !== "string") ||
    typeof r.title !== "string" ||
    typeof r.artist !== "string" ||
    typeof r.album !== "string" ||
    !isNonNegativeInt(r.durationMs) ||
    !isInteger(r.startedAtMs) ||
    !isInteger(r.endedAtMs) ||
    !isInteger(r.tzOffsetMin) ||
    !isNonNegativeInt(r.playedMs) ||
    !isNonNegativeInt(r.endedPositionMs) ||
    !isFiniteNumber(r.completionRatio) ||
    !isEnumMember(r.songZone, PLAYBACK_SONG_ZONES) ||
    !isEnumMember(r.audioFlow, PLAYBACK_AUDIO_FLOWS) ||
    !isEnumMember(r.outcome, PLAYBACK_OUTCOMES) ||
    !isEnumMember(r.skipSource, PLAYBACK_SKIP_SOURCES) ||
    !isEnumMember(r.playTrigger, PLAYBACK_TRIGGERS) ||
    !isEnumMember(r.platform, PLAYBACK_PLATFORMS) ||
    !isNonNegativeInt(r.queueLength) ||
    !isInteger(r.queueIndex) ||
    !isNonNegativeInt(r.sessionSkipStreak) ||
    !isNonNegativeInt(r.sessionTrackIndex) ||
    !isNonNegativeInt(r.inactivityGapMs) ||
    !isOptionalFinite(r.volumeStart) ||
    !isOptionalFinite(r.volumeEnd) ||
    !isOptionalFinite(r.volumeDelta) ||
    !isOptionalFinite(r.volumeFluctuation) ||
    !isOptionalFinite(r.volumeDeltaOpening) ||
    !isOptionalFinite(r.volumeDeltaClimax) ||
    !isNonNegativeInt(r.volumeArtifactCount) ||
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

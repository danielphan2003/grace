import type {
  FederatedGlobalModelResponse,
  FederatedModelUpdateInput,
  FederatedModelWeights,
  FederatedPrivacyMode,
  HistoryMlPriorsResponse,
  LyricsDocument,
  PlaybackAudioFlow,
  PlaybackMlSettings,
  PlaybackOutcome,
  PlaybackPlatform,
  PlaybackSkipSource,
  PlaybackSongZone,
  PlaybackTelemetryEvent,
  PlaybackTrigger,
  TrackId,
} from "@grace/contracts";
import { civilFromDays, MS_PER_DAY } from "./calendar.ts";

const MS_PER_MINUTE = 60_000;
const TWO_PI = Math.PI * 2;

export const FEDERATED_MODEL_VERSION = 3;
export const SKIP_FEATURE_COUNT = 48;
export const SHUFFLE_FEATURE_COUNT = 32;
export const SUGGESTION_FEATURE_COUNT = 32;
export const DEFAULT_FEDERATED_MIN_SAMPLES = 5;
const DP_DELTA = 1e-5;

export const DEFAULT_PLAYBACK_ML_SETTINGS: PlaybackMlSettings = {
  smartShuffle: true,
  smartSuggestions: true,
  autoSkipHighRisk: false,
  autoSkipThreshold: 0.82,
  federatedPrivacyMode: "dp_balanced",
};

export const DAYPARTS = [
  "late_night",
  "dawn",
  "morning",
  "brunch",
  "lunch",
  "afternoon",
  "evening",
  "night",
] as const;
export type Daypart = (typeof DAYPARTS)[number];

export const SONG_ZONES: ReadonlyArray<PlaybackSongZone> = [
  "opening",
  "early",
  "middle",
  "late",
  "ending",
];

export const AUDIO_FLOWS: ReadonlyArray<PlaybackAudioFlow> = [
  "silent",
  "intro",
  "verse",
  "chorus",
  "climax",
  "outro",
  "instrumental",
  "unknown",
];

export const PLATFORMS: ReadonlyArray<PlaybackPlatform> = ["web", "desktop", "mobile"];

export const SKIP_SOURCES: ReadonlyArray<PlaybackSkipSource> = [
  "in_app",
  "notification",
  "lockscreen",
  "volume_key",
  "media_key",
  "other_device",
  "auto",
  "unknown",
];

export interface LocalTimeDecomposition {
  readonly year: number;
  readonly month: number;
  readonly dayOfMonth: number;
  readonly dayOfYear: number;
  readonly dayOfWeek: number;
  readonly isWeekend: boolean;
  readonly hour: number;
  readonly minute: number;
  readonly hourFloat: number;
  readonly daypart: Daypart;
  readonly quarter: 1 | 2 | 3 | 4;
  readonly halfYear: 1 | 2;
  readonly yearProgress: number;
}

export function classifyDaypart(hour: number): Daypart {
  const h = ((Math.floor(hour) % 24) + 24) % 24;
  if (h < 4) return "late_night";
  if (h < 6) return "dawn";
  if (h < 10) return "morning";
  if (h < 12) return "brunch";
  if (h < 14) return "lunch";
  if (h < 17) return "afternoon";
  if (h < 21) return "evening";
  return "night";
}

export function decomposeLocalTime(timestampMs: number, tzOffsetMin = 0): LocalTimeDecomposition {
  const safeTs = Number.isFinite(timestampMs) ? timestampMs : 0;
  const safeOffset = Number.isFinite(tzOffsetMin)
    ? Math.max(-840, Math.min(840, Math.round(tzOffsetMin)))
    : 0;
  const localMs = safeTs + safeOffset * MS_PER_MINUTE;
  const daysSinceEpoch = Math.floor(localMs / MS_PER_DAY);
  const msInDay = localMs - daysSinceEpoch * MS_PER_DAY;
  const totalMinutes = Math.floor(msInDay / MS_PER_MINUTE);
  const hour = Math.floor(totalMinutes / 60);
  const minute = totalMinutes % 60;
  const hourFloat = msInDay / 3_600_000;
  const dayOfWeek = (((daysSinceEpoch + 4) % 7) + 7) % 7;
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
  const { year, month, dayOfMonth, dayOfYear, daysInYear } = civilFromDays(daysSinceEpoch);
  const quarter = (Math.floor((month - 1) / 3) + 1) as 1 | 2 | 3 | 4;
  const halfYear = (month <= 6 ? 1 : 2) as 1 | 2;
  const yearProgress = Math.max(0, Math.min(0.9999, (dayOfYear - 1) / daysInYear));

  return {
    year,
    month,
    dayOfMonth,
    dayOfYear,
    dayOfWeek,
    isWeekend,
    hour,
    minute,
    hourFloat,
    daypart: classifyDaypart(hour),
    quarter,
    halfYear,
    yearProgress,
  };
}

export function classifySongZone(positionMs: number, durationMs: number): PlaybackSongZone {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "opening";
  const ratio = Math.max(0, Math.min(1, positionMs / durationMs));
  if (ratio < 0.15) return "opening";
  if (ratio < 0.35) return "early";
  if (ratio < 0.65) return "middle";
  if (ratio < 0.85) return "late";
  return "ending";
}

function normalizeLyricLine(text: string): string {
  return text
    .toLowerCase()
    .replaceAll(/[^a-z0-9\s]/g, "")
    .replaceAll(/\s+/g, " ")
    .trim();
}

export function inferAudioFlow(params: {
  readonly positionMs: number;
  readonly durationMs: number;
  readonly lyrics?: LyricsDocument | null;
  readonly audioEnergyRatio?: number;
}): PlaybackAudioFlow {
  const { positionMs, durationMs, lyrics, audioEnergyRatio } = params;
  const safeDuration = Math.max(1, durationMs);
  const ratio = Math.max(0, Math.min(1, positionMs / safeDuration));

  if (audioEnergyRatio !== undefined && Number.isFinite(audioEnergyRatio)) {
    if (audioEnergyRatio < 0.08) return "silent";
    if (audioEnergyRatio >= 0.82 && ratio >= 0.3 && ratio <= 0.88) return "climax";
  }

  if (lyrics && lyrics.format !== "plain" && lyrics.lines.length >= 4) {
    const lines = lyrics.lines;
    const firstLineMs = lines[0]?.startMs ?? 0;
    const lastLineMs = lines[lines.length - 1]?.startMs ?? safeDuration;
    if (positionMs < Math.max(2_500, firstLineMs - 400)) {
      return positionMs < 1_500 ? "silent" : "intro";
    }
    if (positionMs > lastLineMs + 6_000) {
      return "outro";
    }
    let activeIdx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if ((lines[i]?.startMs ?? 0) <= positionMs) activeIdx = i;
      else break;
    }
    if (activeIdx >= 0) {
      const current = lines[activeIdx]!;
      const next = lines[activeIdx + 1];
      const gapBefore = activeIdx > 0 ? current.startMs - (lines[activeIdx - 1]?.startMs ?? 0) : 0;
      const gapAfter = next ? next.startMs - current.startMs : 0;
      const lineEnd = current.endMs > current.startMs ? current.endMs : current.startMs + 6_000;
      if (
        (gapAfter >= 14_000 && positionMs > lineEnd + 2_500) ||
        (gapBefore >= 14_000 && positionMs < current.startMs + 500)
      ) {
        return "instrumental";
      }
      const norm = normalizeLyricLine(current.text);
      if (norm.length >= 6) {
        let repeats = 0;
        for (const line of lines) {
          if (normalizeLyricLine(line.text) === norm) repeats += 1;
        }
        if (repeats >= 2) {
          return ratio >= 0.58 && ratio <= 0.88 ? "climax" : "chorus";
        }
      }
      return ratio >= 0.65 && ratio <= 0.85 ? "climax" : "verse";
    }
  }

  if (ratio < 0.025 && positionMs < 2_000) return "silent";
  if (ratio < 0.14) return "intro";
  if (ratio < 0.38) return "verse";
  if (ratio < 0.62) return "chorus";
  if (ratio < 0.84) return "climax";
  return "outro";
}

export interface VolumeTraceSample {
  readonly atMs: number;
  readonly positionMs: number;
  readonly volume: number;
}

export interface VolumeDynamicsSummary {
  readonly volumeStart?: number;
  readonly volumeEnd?: number;
  readonly volumeDelta?: number;
  readonly volumeFluctuation?: number;
  readonly volumeDeltaOpening?: number;
  readonly volumeDeltaClimax?: number;
  readonly volumeArtifactCount: number;
  readonly suspectedVolumeKeySkip: boolean;
}

/**
 * Summarizes track volume trajectory while filtering Keysh / hardware volume-hold
 * skip interference (1-2 step volume bumps within 1.5s of track end).
 */
export function summarizeVolumeTrace(
  samples: ReadonlyArray<VolumeTraceSample>,
  params: {
    readonly trackEndedAtMs: number;
    readonly durationMs: number;
    readonly outcome: PlaybackOutcome;
    readonly skipSource?: PlaybackSkipSource;
  },
): VolumeDynamicsSummary {
  if (samples.length === 0) {
    return { volumeArtifactCount: 0, suspectedVolumeKeySkip: false };
  }

  const sorted = [...samples]
    .filter((s) => Number.isFinite(s.volume) && Number.isFinite(s.atMs))
    .sort((a, b) => a.atMs - b.atMs);
  if (sorted.length === 0) {
    return { volumeArtifactCount: 0, suspectedVolumeKeySkip: false };
  }

  const isSkip = params.outcome === "skipped" || params.outcome === "switched";
  const skipTriggerWindowMs = 1_500;
  const filtered: Array<VolumeTraceSample> = [];
  let artifactCount = 0;
  let suspectedVolumeKeySkip = params.skipSource === "volume_key";

  for (let i = 0; i < sorted.length; i += 1) {
    const sample = sorted[i]!;
    const prev = filtered[filtered.length - 1];
    const timeBeforeEnd = params.trackEndedAtMs - sample.atMs;

    if (
      isSkip &&
      prev &&
      timeBeforeEnd >= -150 &&
      timeBeforeEnd <= skipTriggerWindowMs &&
      Math.abs(sample.volume - prev.volume) <= 0.16 &&
      Math.abs(sample.volume - prev.volume) >= 0.015
    ) {
      const next = sorted[i + 1];
      const nextStepSmall = !next || Math.abs(next.volume - sample.volume) <= 0.12;
      if (nextStepSmall && sorted.length - i <= 2) {
        artifactCount += 1;
        suspectedVolumeKeySkip = true;
        continue;
      }
    }
    filtered.push(sample);
  }

  if (filtered.length === 0) {
    return {
      volumeArtifactCount: artifactCount,
      suspectedVolumeKeySkip,
    };
  }

  const startVol = Math.max(0, Math.min(1, filtered[0]!.volume));
  const endVol = Math.max(0, Math.min(1, filtered[filtered.length - 1]!.volume));
  let totalFluctuation = 0;
  let openingDelta = 0;
  let climaxDelta = 0;
  const safeDuration = Math.max(1, params.durationMs);

  for (let i = 1; i < filtered.length; i += 1) {
    const prev = filtered[i - 1]!;
    const curr = filtered[i]!;
    const step = curr.volume - prev.volume;
    totalFluctuation += Math.abs(step);
    const zone = classifySongZone(curr.positionMs, safeDuration);
    if (zone === "opening" || zone === "early") openingDelta += step;
    if (zone === "middle" || zone === "late") climaxDelta += step;
  }

  return {
    volumeStart: Math.round(startVol * 1000) / 1000,
    volumeEnd: Math.round(endVol * 1000) / 1000,
    volumeDelta: Math.round((endVol - startVol) * 1000) / 1000,
    volumeFluctuation: Math.round(totalFluctuation * 1000) / 1000,
    volumeDeltaOpening: Math.round(openingDelta * 1000) / 1000,
    volumeDeltaClimax: Math.round(climaxDelta * 1000) / 1000,
    volumeArtifactCount: artifactCount,
    suspectedVolumeKeySkip,
  };
}

export function isManualTrigger(trigger: PlaybackTrigger): boolean {
  return trigger === "manual_pick" || trigger === "manual_search" || trigger === "manual_replay";
}

export function isSkipOutcome(outcome: PlaybackOutcome): boolean {
  return outcome === "skipped" || outcome === "switched";
}

export type SkipIntent = "fatigue" | "dislike";

const MS_PER_HOUR = 3_600_000;
const EXPOSURE_TAU_HOURS = 36;
const MOMENTUM_TAU_HOURS = 30 * 24;
const PRE_SILENCE_WINDOW_MS = 90 * 60_000;
const FAVORITE_COMFORT_FLOOR = 0.42;
const FAVORITE_HONEYMOON_BOOST = 0.58;
const FAVORITE_HONEYMOON_TAU_DAYS = 21;

/**
 * Time-decayed Heart comfort floor: freshly favorited tracks get a warm honeymoon
 * boost (`1.00` on day 0, `~0.83` at 1 week, `~0.63` at 3 weeks) that decays smoothly
 * into a steady `0.42` enduring comfort floor so older favorites stay familiar without
 * locking out current rotation or overriding fatigue skips.
 */
export function computeFavoriteComfortSignal(
  isFavorite: boolean,
  favoriteAddedAtMs: number | undefined,
  nowMs: number,
): number {
  if (!isFavorite) return 0;
  if (
    favoriteAddedAtMs === undefined ||
    !Number.isFinite(favoriteAddedAtMs) ||
    favoriteAddedAtMs <= 0
  ) {
    return 0.55;
  }
  const ageDays = Math.max(0, (nowMs - favoriteAddedAtMs) / MS_PER_DAY);
  return (
    FAVORITE_COMFORT_FLOOR +
    FAVORITE_HONEYMOON_BOOST * Math.exp(-ageDays / FAVORITE_HONEYMOON_TAU_DAYS)
  );
}

/**
 * Classifies a skip automatically into a temporary fatigue skip (not right now /
 * overplayed) vs a genuine dislike skip without requiring any Snooze or mode button.
 * Three or more consecutive skips without an intervening completion always escalate
 * to dislike so long-term taste still adapts when a listener moves on from a favorite.
 */
export function classifySkipIntent(input: {
  readonly completed: number;
  readonly plays: number;
  readonly dislikeSkips: number;
  readonly consecutiveSkips: number;
  readonly isFavorite: boolean;
  readonly completionRatio: number;
  readonly hoursSinceLastCompleted: number;
  readonly recentExposure: number;
}): SkipIntent {
  if (input.consecutiveSkips >= 2) return "dislike";

  const completionRate = input.plays > 0 ? input.completed / input.plays : 0;
  const hasPositiveAffinity =
    (input.completed >= 3 && completionRate >= 0.65) ||
    (input.isFavorite && input.completed >= 1 && input.dislikeSkips < 2) ||
    (input.plays >= 6 && input.dislikeSkips === 0);

  if (!hasPositiveAffinity) return "dislike";

  if (
    input.hoursSinceLastCompleted < 48 ||
    input.recentExposure >= 1.5 ||
    input.completionRatio >= 0.4 ||
    input.isFavorite ||
    input.completed >= 5
  ) {
    return "fatigue";
  }
  return "dislike";
}

/**
 * Computes `[0, 1]` confidence-gated proximity to the listener's own personal
 * daily silence onset (learned purely from 5h-16h inactivity gaps, with zero
 * hardcoded sleep clock or timezone assumptions).
 */
export function computePreSilenceProximity(
  silenceOnsetByHour: ArrayLike<number>,
  silenceGapWeight: number,
  localHour: number,
): number {
  if (
    !Number.isFinite(silenceGapWeight) ||
    silenceGapWeight < 1 ||
    silenceOnsetByHour.length < 24
  ) {
    return 0;
  }
  const h = ((Math.floor(localHour) % 24) + 24) % 24;
  const nextH = (h + 1) % 24;
  const pNow =
    (0.6 * (silenceOnsetByHour[h] ?? 0) + 0.4 * (silenceOnsetByHour[nextH] ?? 0)) /
    silenceGapWeight;
  const conf = Math.min(1, silenceGapWeight / 8);
  return conf * Math.max(0, Math.min(1, (pNow * 24 - 0.85) / 1.4));
}

function computeFatigueCooldownPenalty(ts: TrackStats | undefined, nowMs: number): number {
  if (!ts || ts.fatigueCooldownUntilMs <= 0 || ts.lastFatigueSkipAtMs <= 0) return 0;
  if (nowMs <= ts.lastFatigueSkipAtMs) return 1;
  const tau = Math.max(MS_PER_HOUR, ts.fatigueCooldownTauMs);
  if (nowMs >= ts.fatigueCooldownUntilMs + tau * 2) return 0;
  const elapsed = nowMs - ts.lastFatigueSkipAtMs;
  return Math.max(0, Math.min(1, Math.exp(-elapsed / tau)));
}

interface CounterPair {
  plays: number;
  skips: number;
  priorPlays: number;
}

interface TrackStats {
  plays: number;
  priorPlays: number;
  skips: number;
  fatigueSkips: number;
  dislikeSkips: number;
  consecutiveSkips: number;
  lastFatigueSkipAtMs: number;
  fatigueCooldownUntilMs: number;
  fatigueCooldownTauMs: number;
  completed: number;
  lastCompletedAtMs: number;
  completionSum: number;
  manualPlays: number;
  autoPlays: number;
  autoSkips: number;
  lastPlayedAtMs: number;
  recentExposure: number;
  recentMomentum: number;
  preSilencePlays: number;
  zoneSkips?: Partial<Record<PlaybackSongZone, number>>;
  flowSkips?: Partial<Record<PlaybackAudioFlow, number>>;
  skipRatioSum: number;
  platformStats?: Partial<Record<PlaybackPlatform, CounterPair>>;
  daypartStats?: Partial<Record<Daypart, CounterPair>>;
  volDeltaSum: number;
  volOpeningSum: number;
  volClimaxSum: number;
  volFluctSum: number;
  volSamples: number;
}

interface EntityStats {
  plays: number;
  priorPlays: number;
  skips: number;
  completionSum: number;
  preSilencePlays: number;
  platformStats?: Partial<Record<PlaybackPlatform, CounterPair>>;
  zoneSkips?: Partial<Record<PlaybackSongZone, number>>;
  flowSkips?: Partial<Record<PlaybackAudioFlow, number>>;
  skipRatioSum: number;
}

function emptyZoneCounts(): Record<PlaybackSongZone, number> {
  return { opening: 0, early: 0, middle: 0, late: 0, ending: 0 };
}

function emptyFlowCounts(): Record<PlaybackAudioFlow, number> {
  return {
    silent: 0,
    intro: 0,
    verse: 0,
    chorus: 0,
    climax: 0,
    outro: 0,
    instrumental: 0,
    unknown: 0,
  };
}

function emptyPlatformStats(): Record<PlaybackPlatform, CounterPair> {
  return {
    web: { plays: 0, skips: 0, priorPlays: 0 },
    desktop: { plays: 0, skips: 0, priorPlays: 0 },
    mobile: { plays: 0, skips: 0, priorPlays: 0 },
  };
}

function emptyDaypartStats(): Record<Daypart, CounterPair> {
  return {
    late_night: { plays: 0, skips: 0, priorPlays: 0 },
    dawn: { plays: 0, skips: 0, priorPlays: 0 },
    morning: { plays: 0, skips: 0, priorPlays: 0 },
    brunch: { plays: 0, skips: 0, priorPlays: 0 },
    lunch: { plays: 0, skips: 0, priorPlays: 0 },
    afternoon: { plays: 0, skips: 0, priorPlays: 0 },
    evening: { plays: 0, skips: 0, priorPlays: 0 },
    night: { plays: 0, skips: 0, priorPlays: 0 },
  };
}

function createTrackStats(): TrackStats {
  return {
    plays: 0,
    priorPlays: 0,
    skips: 0,
    fatigueSkips: 0,
    dislikeSkips: 0,
    consecutiveSkips: 0,
    lastFatigueSkipAtMs: 0,
    fatigueCooldownUntilMs: 0,
    fatigueCooldownTauMs: 0,
    completed: 0,
    lastCompletedAtMs: 0,
    completionSum: 0,
    manualPlays: 0,
    autoPlays: 0,
    autoSkips: 0,
    lastPlayedAtMs: 0,
    recentExposure: 0,
    recentMomentum: 0,
    preSilencePlays: 0,
    skipRatioSum: 0,
    volDeltaSum: 0,
    volOpeningSum: 0,
    volClimaxSum: 0,
    volFluctSum: 0,
    volSamples: 0,
  };
}

function createEntityStats(): EntityStats {
  return {
    plays: 0,
    priorPlays: 0,
    skips: 0,
    completionSum: 0,
    preSilencePlays: 0,
    skipRatioSum: 0,
  };
}

export interface SkipModelContext {
  readonly nowMs: number;
  readonly tzOffsetMin: number;
  readonly platform: PlaybackPlatform;
  readonly sessionSkipStreak?: number;
  readonly sessionTrackIndex?: number;
  readonly queueLength?: number;
  readonly previousArtist?: string | null;
  readonly previousAlbum?: string | null;
  readonly favoriteIds?: ReadonlySet<TrackId>;
  readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
  readonly tasteAffinities?: ReadonlyMap<string, number>;
}

export interface SkipTrackFeatureInput {
  readonly id: TrackId;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly isFavorite?: boolean;
  readonly favoriteAddedAtMs?: number;
  readonly audioMuseAffinity?: number;
}

export interface TrackSkipPrediction {
  readonly skipProbability: number;
  readonly expectedSkipZone: PlaybackSongZone;
  readonly expectedSkipPercent: number;
  readonly expectedAudioFlow: PlaybackAudioFlow;
  readonly confidence: number;
  readonly platformSkipRate: number;
  readonly trackPlayCount: number;
  readonly trackSkipCount: number;
  readonly manualPlayCount: number;
  readonly autoPlayCount: number;
  readonly inactivityDays: number;
  readonly reasons: ReadonlyArray<string>;
}

export interface TrackSuggestion<T extends SkipTrackFeatureInput = SkipTrackFeatureInput> {
  readonly track: T;
  readonly score: number;
  readonly suggestionScore: number;
  readonly shuffleScore: number;
  readonly skipProbability: number;
  readonly confidence: number;
  readonly tag: string;
  readonly reasons: ReadonlyArray<string>;
}

export interface AutoSkipDecision {
  readonly shouldAutoSkip: boolean;
  readonly skipProbability: number;
  readonly confidence: number;
  readonly reason: string | null;
}

export interface BucketSkipStat {
  readonly key: string;
  readonly plays: number;
  readonly skips: number;
  readonly skipRate: number;
}

export interface SkipFrequencyReport {
  readonly totalEvents: number;
  readonly totalSkips: number;
  readonly totalCompleted: number;
  readonly totalPlaytimeMs: number;
  readonly overallSkipRate: number;
  readonly expectedSkipsPerTen: number;
  readonly meanTracksBetweenSkips: number;
  readonly currentContextSkipRate: number;
  readonly expectedSkipZone: PlaybackSongZone;
  readonly expectedSkipPercent: number;
  readonly byPlatform: ReadonlyArray<BucketSkipStat>;
  readonly byDaypart: ReadonlyArray<BucketSkipStat>;
  readonly byDayOfWeek: ReadonlyArray<BucketSkipStat>;
  readonly byQuarter: ReadonlyArray<BucketSkipStat>;
  readonly bySongZone: ReadonlyArray<{
    readonly zone: PlaybackSongZone;
    readonly skips: number;
    readonly share: number;
  }>;
  readonly byAudioFlow: ReadonlyArray<{
    readonly flow: PlaybackAudioFlow;
    readonly skips: number;
    readonly share: number;
  }>;
  readonly bySkipSource: ReadonlyArray<{
    readonly source: PlaybackSkipSource;
    readonly skips: number;
    readonly share: number;
  }>;
  readonly manualVsAuto: {
    readonly manualPlays: number;
    readonly manualSkips: number;
    readonly manualSkipRate: number;
    readonly autoPlays: number;
    readonly autoSkips: number;
    readonly autoSkipRate: number;
  };
  readonly volumeProfile: {
    readonly sampleCount: number;
    readonly meanDelta: number;
    readonly meanOpeningDelta: number;
    readonly meanClimaxDelta: number;
    readonly meanFluctuation: number;
    readonly filteredArtifacts: number;
  };
  readonly modelAccuracy: number | null;
  readonly brierScore: number | null;
  readonly shuffleModelMae: number | null;
  readonly suggestionModelAccuracy: number | null;
  readonly federatedRound: number;
  readonly pendingFederatedSamples: number;
}

/**
 * Offline on-device Playback ML suite (Skip Predictor, Shuffle Ranker, Context
 * Suggester). Per-track/artist/album priors stay local; only clipped DP deltas
 * participate in FedAvg sync.
 */
export interface PlaybackMlSuite {
  // Model 1: Skip Predictor
  readonly weights: Float64Array;
  readonly gradSq: Float64Array;
  skipBias: number;
  skipBiasGradSq: number;
  readonly zoneSkipLogits: Float64Array;
  readonly flowSkipLogits: Float64Array;

  // Model 2: Smart Shuffle Ranker
  readonly shuffleWeights: Float64Array;
  readonly shuffleGradSq: Float64Array;
  shuffleBias: number;
  shuffleBiasGradSq: number;

  // Model 3: Context Suggester
  readonly suggestionWeights: Float64Array;
  readonly suggestionGradSq: Float64Array;
  suggestionBias: number;
  suggestionBiasGradSq: number;

  // Federated Learning (FedProx anchor + round state)
  federatedRound: number;
  pendingFederatedSamples: number;
  federatedAnchor: FederatedModelWeights;

  // Strictly local-only personalization priors & counters (never uploaded)
  totalEvents: number;
  totalSkips: number;
  totalCompleted: number;
  totalPlaytimeMs: number;
  manualPlays: number;
  manualSkips: number;
  autoPlays: number;
  autoSkips: number;
  readonly globalZoneSkips: Record<PlaybackSongZone, number>;
  readonly globalFlowSkips: Record<PlaybackAudioFlow, number>;
  readonly globalSkipSourceCounts: Record<PlaybackSkipSource, number>;
  globalSkipRatioSum: number;
  readonly platformStats: Record<PlaybackPlatform, CounterPair>;
  readonly daypartStats: Record<Daypart, CounterPair>;
  readonly dayOfWeekStats: ReadonlyArray<CounterPair>;
  readonly quarterStats: ReadonlyArray<CounterPair>;
  readonly trackStats: Map<string, TrackStats>;
  readonly artistStats: Map<string, EntityStats>;
  readonly albumStats: Map<string, EntityStats>;
  readonly silenceOnsetByHour: Float64Array;
  silenceGapWeight: number;
  totalPreSilencePlays: number;
  priorsTotalPlays: number;
  priorsLatestPlayAtMs: number;
  lastObservedEventAtMs: number;
  lastObservedTzOffsetMin: number;
  readonly recentSessionBuffer: Array<{
    readonly trackKey: string;
    readonly artistKey: string;
    readonly endedAtMs: number;
  }>;
  volDeltaSum: number;
  volOpeningSum: number;
  volClimaxSum: number;
  volFluctSum: number;
  volSamples: number;
  volArtifacts: number;
  evalCount: number;
  evalCorrect: number;
  evalBrierSum: number;
  shuffleEvalCount: number;
  shuffleMaeSum: number;
  suggestionEvalCount: number;
  suggestionEvalCorrect: number;
}

function sigmoid(z: number): number {
  if (z >= 30) return 1 - 1e-13;
  if (z <= -30) return 1e-13;
  return 1 / (1 + Math.exp(-z));
}

function logit(p: number): number {
  const clamped = Math.max(0.01, Math.min(0.99, p));
  return Math.log(clamped / (1 - clamped));
}

function smoothedRate(skips: number, plays: number, prior: number, priorStrength: number): number {
  return (skips + prior * priorStrength) / (plays + priorStrength);
}

function smoothedMean(sum: number, count: number, prior: number, priorStrength: number): number {
  return (sum + prior * priorStrength) / (count + priorStrength);
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

interface CachedTrackKeys {
  readonly artistRaw: string;
  readonly albumRaw: string;
  readonly artistKey: string;
  readonly albumKey: string;
  readonly artistIndex: number;
  readonly albumIndex: number;
  readonly artistGeneration: number;
  readonly albumGeneration: number;
}

const MAX_INTERNED_ENTITY_KEYS = 65_536;

interface EntityIndexInterner {
  readonly byKey: Map<string, number>;
  nextIndex: number;
  generation: number;
}

function createEntityIndexInterner(): EntityIndexInterner {
  return { byKey: new Map(), nextIndex: 0, generation: 0 };
}

const artistIndexInterner = createEntityIndexInterner();
const albumIndexInterner = createEntityIndexInterner();
const normalizedTrackKeysCache = new WeakMap<object, CachedTrackKeys>();

function resetEntityIndexInterner(interner: EntityIndexInterner): void {
  interner.byKey.clear();
  interner.nextIndex = 0;
  interner.generation += 1;
}

function resetEntityIndexInterners(): void {
  resetEntityIndexInterner(artistIndexInterner);
  resetEntityIndexInterner(albumIndexInterner);
}

function internEntityIndex(interner: EntityIndexInterner, key: string): number {
  const existing = interner.byKey.get(key);
  if (existing !== undefined) return existing;
  // Interning avoids string-keyed Map lookups in scoring loops. The cap bounds
  // process memory for unusually diverse catalogs; generation bumps invalidate
  // cached per-track indices and batch term entries after any reset.
  if (interner.byKey.size >= MAX_INTERNED_ENTITY_KEYS) {
    resetEntityIndexInterner(interner);
  }
  const index = interner.nextIndex;
  interner.nextIndex += 1;
  interner.byKey.set(key, index);
  return index;
}

function normalizedTrackKeys(track: {
  readonly artist: string;
  readonly album: string;
}): CachedTrackKeys {
  const artistRaw = track.artist || "unknown";
  const albumRaw = track.album || "unknown";
  const cached = normalizedTrackKeysCache.get(track);
  if (cached !== undefined && cached.artistRaw === artistRaw && cached.albumRaw === albumRaw) {
    if (
      cached.artistGeneration === artistIndexInterner.generation &&
      cached.albumGeneration === albumIndexInterner.generation
    ) {
      return cached;
    }
    const artistIndex = internEntityIndex(artistIndexInterner, cached.artistKey);
    const albumIndex = internEntityIndex(albumIndexInterner, cached.albumKey);
    const refreshed: CachedTrackKeys = {
      artistRaw,
      albumRaw,
      artistKey: cached.artistKey,
      albumKey: cached.albumKey,
      artistIndex,
      albumIndex,
      artistGeneration: artistIndexInterner.generation,
      albumGeneration: albumIndexInterner.generation,
    };
    normalizedTrackKeysCache.set(track, refreshed);
    return refreshed;
  }
  const artistKey = normalizeKey(artistRaw);
  const albumKey = normalizeKey(`${artistRaw}\0${albumRaw}`);
  const artistIndex = internEntityIndex(artistIndexInterner, artistKey);
  const albumIndex = internEntityIndex(albumIndexInterner, albumKey);
  const entry: CachedTrackKeys = {
    artistRaw,
    albumRaw,
    artistKey,
    albumKey,
    artistIndex,
    albumIndex,
    artistGeneration: artistIndexInterner.generation,
    albumGeneration: albumIndexInterner.generation,
  };
  normalizedTrackKeysCache.set(track, entry);
  return entry;
}

const trackStatsMapVersions = new WeakMap<Map<string, TrackStats>, number>();

function bumpTrackStatsMapVersion(map: Map<string, TrackStats>): void {
  trackStatsMapVersions.set(map, (trackStatsMapVersions.get(map) ?? 0) + 1);
}

class VersionedTrackStatsMap extends Map<string, TrackStats> {
  constructor() {
    super();
    trackStatsMapVersions.set(this, 0);
  }

  override set(key: string, value: TrackStats): this {
    super.set(key, value);
    bumpTrackStatsMapVersion(this);
    return this;
  }

  override delete(key: string): boolean {
    const deleted = super.delete(key);
    if (deleted) bumpTrackStatsMapVersion(this);
    return deleted;
  }

  override clear(): void {
    if (this.size > 0) {
      bumpTrackStatsMapVersion(this);
    }
    super.clear();
  }
}

interface TrackStatsLookupCache {
  readonly version: number;
  readonly size: number;
  readonly lookup: Record<string, TrackStats>;
}

const trackStatsLookupCache = new WeakMap<Map<string, TrackStats>, TrackStatsLookupCache>();

function buildTrackStatsLookup(trackStats: Map<string, TrackStats>): Record<string, TrackStats> {
  const lookup = Object.create(null) as Record<string, TrackStats>;
  for (const [key, value] of trackStats) {
    lookup[key] = value;
  }
  return lookup;
}

function getTrackStatsLookup(trackStats: Map<string, TrackStats>): Record<string, TrackStats> {
  const version = trackStatsMapVersions.get(trackStats);
  // Plain Map instances (for example a caller-supplied trackStats replacement)
  // have no mutation version, so rebuild every batch instead of risking staleness.
  if (version === undefined) return buildTrackStatsLookup(trackStats);
  const size = trackStats.size;
  const cached = trackStatsLookupCache.get(trackStats);
  if (cached !== undefined && cached.version === version && cached.size === size) {
    return cached.lookup;
  }
  const lookup = buildTrackStatsLookup(trackStats);
  trackStatsLookupCache.set(trackStats, { version, size, lookup });
  return lookup;
}

function clampWeight(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-6, Math.min(6, v));
}

function createInitialSkipWeights(): Float64Array {
  const w = new Float64Array(SKIP_FEATURE_COUNT);
  w[0] = 0; // kept zero; skipBias owns intercept
  w[1] = 1.6;
  w[2] = 1.15;
  w[3] = 0.75;
  w[4] = 0.9;
  w[5] = 0.55;
  w[6] = 0.4;
  w[7] = -0.55;
  w[8] = 0.25;
  w[9] = -0.18;
  w[10] = 0.08;
  w[11] = -0.65;
  w[12] = -0.45;
  w[13] = -0.55;
  w[14] = 0.2;
  w[15] = 0.55;
  w[16] = 0.06;
  w[17] = -0.12;
  w[18] = -0.15;
  w[19] = -0.45;
  w[20] = 0.08;
  w[21] = -0.75;
  return w;
}

function createInitialShuffleWeights(): Float64Array {
  const w = new Float64Array(SHUFFLE_FEATURE_COUNT);
  w.set([
    1.25, 0.65, 0.35, 0.85, 0.75, 0.45, 0.4, 0.55, 0.35, 0.28, -0.3, -0.05, -0.22, -0.28, -0.06,
    0.75,
  ]);
  return w;
}

function createInitialSuggestionWeights(): Float64Array {
  const w = new Float64Array(SUGGESTION_FEATURE_COUNT);
  w.set([
    1.15, 0.6, 0.35, 0.9, 1.05, 0.95, 0.65, 0.6, 0.45, 0.32, -0.25, 0, 0.2, 0.12, -0.05, 0.95,
  ]);
  return w;
}

function createInitialZoneLogits(): Float64Array {
  // Slight cold-start prior favoring opening/early skips (typical human music skip curve).
  return new Float64Array([0.55, 0.25, 0.0, -0.2, -0.45]);
}

function createInitialFlowLogits(): Float64Array {
  return new Float64Array([0.1, 0.45, 0.15, -0.1, -0.2, -0.25, 0.0, 0.0]);
}

export function createDefaultFederatedWeights(): FederatedModelWeights {
  return {
    modelVersion: FEDERATED_MODEL_VERSION,
    skipWeights: Array.from(createInitialSkipWeights()),
    skipBias: -0.35,
    shuffleWeights: Array.from(createInitialShuffleWeights()),
    shuffleBias: 0.2,
    suggestionWeights: Array.from(createInitialSuggestionWeights()),
    suggestionBias: -0.15,
    zoneSkipLogits: Array.from(createInitialZoneLogits()),
    flowSkipLogits: Array.from(createInitialFlowLogits()),
  };
}

function cloneFederatedWeights(w: FederatedModelWeights): FederatedModelWeights {
  return {
    modelVersion: w.modelVersion,
    skipWeights: [...w.skipWeights],
    skipBias: w.skipBias,
    shuffleWeights: [...w.shuffleWeights],
    shuffleBias: w.shuffleBias,
    suggestionWeights: [...w.suggestionWeights],
    suggestionBias: w.suggestionBias,
    zoneSkipLogits: [...w.zoneSkipLogits],
    flowSkipLogits: [...w.flowSkipLogits],
  };
}

export function createPlaybackMlSuite(
  initialGlobal?: FederatedGlobalModelResponse | null,
): PlaybackMlSuite {
  const base =
    initialGlobal && isCompatibleFederatedWeights(initialGlobal.weights)
      ? cloneFederatedWeights(initialGlobal.weights)
      : createDefaultFederatedWeights();

  return {
    weights: Float64Array.from(base.skipWeights),
    gradSq: new Float64Array(SKIP_FEATURE_COUNT).fill(1),
    skipBias: base.skipBias,
    skipBiasGradSq: 1,
    zoneSkipLogits: Float64Array.from(base.zoneSkipLogits),
    flowSkipLogits: Float64Array.from(base.flowSkipLogits),

    shuffleWeights: Float64Array.from(base.shuffleWeights),
    shuffleGradSq: new Float64Array(SHUFFLE_FEATURE_COUNT).fill(1),
    shuffleBias: base.shuffleBias,
    shuffleBiasGradSq: 1,

    suggestionWeights: Float64Array.from(base.suggestionWeights),
    suggestionGradSq: new Float64Array(SUGGESTION_FEATURE_COUNT).fill(1),
    suggestionBias: base.suggestionBias,
    suggestionBiasGradSq: 1,

    federatedRound: initialGlobal?.round ?? 0,
    pendingFederatedSamples: 0,
    federatedAnchor: cloneFederatedWeights(base),

    totalEvents: 0,
    totalSkips: 0,
    totalCompleted: 0,
    totalPlaytimeMs: 0,
    manualPlays: 0,
    manualSkips: 0,
    autoPlays: 0,
    autoSkips: 0,
    globalZoneSkips: emptyZoneCounts(),
    globalFlowSkips: emptyFlowCounts(),
    globalSkipSourceCounts: {
      none: 0,
      in_app: 0,
      notification: 0,
      lockscreen: 0,
      volume_key: 0,
      media_key: 0,
      other_device: 0,
      auto: 0,
      unknown: 0,
    },
    globalSkipRatioSum: 0,
    platformStats: emptyPlatformStats(),
    daypartStats: emptyDaypartStats(),
    dayOfWeekStats: Array.from({ length: 7 }, () => ({ plays: 0, skips: 0, priorPlays: 0 })),
    quarterStats: Array.from({ length: 4 }, () => ({ plays: 0, skips: 0, priorPlays: 0 })),
    trackStats: new VersionedTrackStatsMap(),
    artistStats: new Map(),
    albumStats: new Map(),
    silenceOnsetByHour: new Float64Array(24),
    silenceGapWeight: 0,
    totalPreSilencePlays: 0,
    priorsTotalPlays: 0,
    priorsLatestPlayAtMs: 0,
    lastObservedEventAtMs: 0,
    lastObservedTzOffsetMin: 0,
    recentSessionBuffer: [],
    volDeltaSum: 0,
    volOpeningSum: 0,
    volClimaxSum: 0,
    volFluctSum: 0,
    volSamples: 0,
    volArtifacts: 0,
    evalCount: 0,
    evalCorrect: 0,
    evalBrierSum: 0,
    shuffleEvalCount: 0,
    shuffleMaeSum: 0,
    suggestionEvalCount: 0,
    suggestionEvalCorrect: 0,
  };
}

export function isCompatibleFederatedWeights(w: FederatedModelWeights | null | undefined): boolean {
  if (!w || w.modelVersion !== FEDERATED_MODEL_VERSION) return false;
  return (
    w.skipWeights.length === SKIP_FEATURE_COUNT &&
    w.shuffleWeights.length === SHUFFLE_FEATURE_COUNT &&
    w.suggestionWeights.length === SUGGESTION_FEATURE_COUNT &&
    w.zoneSkipLogits.length === SONG_ZONES.length &&
    w.flowSkipLogits.length === AUDIO_FLOWS.length &&
    Number.isFinite(w.skipBias) &&
    Number.isFinite(w.shuffleBias) &&
    Number.isFinite(w.suggestionBias) &&
    w.skipWeights.every(Number.isFinite) &&
    w.shuffleWeights.every(Number.isFinite) &&
    w.suggestionWeights.every(Number.isFinite) &&
    w.zoneSkipLogits.every(Number.isFinite) &&
    w.flowSkipLogits.every(Number.isFinite)
  );
}

interface RawFeatureInput {
  readonly trackKey: string;
  readonly artistKey: string;
  readonly albumKey: string;
  readonly durationMs: number;
  readonly timestampMs: number;
  readonly tzOffsetMin: number;
  readonly platform: PlaybackPlatform;
  readonly sessionSkipStreak: number;
  readonly sessionTrackIndex: number;
  readonly queueLength: number;
  readonly inactivityGapMs: number;
  readonly sameArtist: boolean;
  readonly sameAlbum: boolean;
  readonly isFavorite: boolean;
  readonly favoriteComfort: number;
  readonly audioMuseAffinity: number;
  readonly volumeDelta?: number | undefined;
  readonly volumeDeltaOpening?: number | undefined;
  readonly volumeDeltaClimax?: number | undefined;
  readonly volumeFluctuation?: number | undefined;
}

function buildSkipFeatureVector(
  model: PlaybackMlSuite,
  input: RawFeatureInput,
  precomputedTime?: LocalTimeDecomposition,
): Float64Array {
  const x = new Float64Array(SKIP_FEATURE_COUNT);
  const time = precomputedTime ?? decomposeLocalTime(input.timestampMs, input.tzOffsetMin);

  const globalPrior = smoothedRate(model.totalSkips, model.totalEvents, 0.28, 6);
  const logitGlobalPrior = logit(globalPrior);
  const platformCounter = model.platformStats[input.platform];
  const platformPrior = smoothedRate(platformCounter.skips, platformCounter.plays, globalPrior, 4);
  const logitPlatformPrior = logit(platformPrior);
  const daypartCounter = model.daypartStats[time.daypart];
  const localDaypartPlays = Math.max(0, daypartCounter.plays - daypartCounter.priorPlays);
  const daypartPrior = smoothedRate(daypartCounter.skips, localDaypartPlays, globalPrior, 4);
  const logitDaypartPrior = logit(daypartPrior);

  const ts = model.trackStats.get(input.trackKey);
  const as = model.artistStats.get(input.artistKey);
  const als = model.albumStats.get(input.albumKey);

  const trackRate = ts ? smoothedRate(ts.dislikeSkips, ts.plays, globalPrior, 3) : globalPrior;
  const trackPlatCounter = ts?.platformStats?.[input.platform];
  const trackPlatRate = trackPlatCounter
    ? smoothedRate(trackPlatCounter.skips, trackPlatCounter.plays, platformPrior, 2)
    : ts
      ? smoothedRate(0, 0, platformPrior, 2)
      : platformPrior;
  const trackDaypartCounter = ts?.daypartStats?.[time.daypart];
  const localTrackDpPlays = trackDaypartCounter
    ? Math.max(0, trackDaypartCounter.plays - trackDaypartCounter.priorPlays)
    : 0;
  const trackDaypartRate = trackDaypartCounter
    ? smoothedRate(trackDaypartCounter.skips, localTrackDpPlays, daypartPrior, 2)
    : ts
      ? smoothedRate(0, 0, daypartPrior, 2)
      : daypartPrior;

  const artistRate = as ? smoothedRate(as.skips, as.plays, globalPrior, 4) : globalPrior;
  const artistPlatCounter = as?.platformStats?.[input.platform];
  const artistPlatRate = artistPlatCounter
    ? smoothedRate(artistPlatCounter.skips, artistPlatCounter.plays, platformPrior, 3)
    : as
      ? smoothedRate(0, 0, platformPrior, 3)
      : platformPrior;
  const albumRate = als ? smoothedRate(als.skips, als.plays, globalPrior, 4) : globalPrior;

  const manualRecurrence = ts ? Math.min(1, Math.log1p(ts.manualPlays) / Math.log(12)) : 0;
  const autoSkipDelta = ts && ts.autoPlays > 0 ? ts.autoSkips / ts.autoPlays - globalPrior : 0;
  const dormancyLog = Math.min(
    1,
    Math.log1p(Math.max(0, input.inactivityGapMs) / MS_PER_DAY) / Math.log(91),
  );
  const queueSizeLog = Math.min(1, Math.log1p(Math.max(0, input.queueLength)) / Math.log(200));

  const volDelta =
    input.volumeDelta ?? (ts && ts.volSamples > 0 ? ts.volDeltaSum / ts.volSamples : 0);
  const volOpening =
    input.volumeDeltaOpening ?? (ts && ts.volSamples > 0 ? ts.volOpeningSum / ts.volSamples : 0);
  const volClimax =
    input.volumeDeltaClimax ?? (ts && ts.volSamples > 0 ? ts.volClimaxSum / ts.volSamples : 0);
  const volFluct =
    input.volumeFluctuation ?? (ts && ts.volSamples > 0 ? ts.volFluctSum / ts.volSamples : 0);

  x[0] = 0; // bias lives in skipBias
  x[1] = logit(trackRate) - logitGlobalPrior;
  x[2] = logit(trackPlatRate) - logitPlatformPrior;
  x[3] = logit(trackDaypartRate) - logitDaypartPrior;
  x[4] = logit(artistRate) - logitGlobalPrior;
  x[5] = logit(artistPlatRate) - logitPlatformPrior;
  x[6] = logit(albumRate) - logitGlobalPrior;
  x[7] = manualRecurrence;
  x[8] = Math.max(-1, Math.min(1, autoSkipDelta));
  x[9] = dormancyLog;
  x[10] = queueSizeLog;
  x[11] = Math.max(-1, Math.min(1, volDelta * 2.5));
  x[12] = Math.max(-1, Math.min(1, volOpening * 2.5));
  x[13] = Math.max(-1, Math.min(1, volClimax * 2.5));
  x[14] = Math.min(1, Math.max(0, volFluct * 2));
  x[15] = Math.min(1, Math.max(0, input.sessionSkipStreak) / 5);
  x[16] = Math.min(1, Math.max(0, input.sessionTrackIndex) / 25);
  x[17] = input.sameArtist ? 1 : 0;
  x[18] = input.sameAlbum ? 1 : 0;
  x[19] = input.favoriteComfort;
  x[20] = Math.min(1, Math.log1p(Math.max(0, input.durationMs) / 60_000) / Math.log(12));
  x[21] = Math.max(-1, Math.min(1, input.audioMuseAffinity));

  const platIdx = PLATFORMS.indexOf(input.platform);
  if (platIdx >= 0) x[22 + platIdx] = 1;

  const daypartIdx = DAYPARTS.indexOf(time.daypart);
  if (daypartIdx >= 0) x[25 + daypartIdx] = 1;

  const hourAngle = (time.hourFloat / 24) * TWO_PI;
  x[33] = Math.sin(hourAngle);
  x[34] = Math.cos(hourAngle);
  const dowAngle = (time.dayOfWeek / 7) * TWO_PI;
  x[35] = Math.sin(dowAngle);
  x[36] = Math.cos(dowAngle);
  x[37] = time.isWeekend ? 1 : 0;
  const domAngle = ((time.dayOfMonth - 1) / 31) * TWO_PI;
  x[38] = Math.sin(domAngle);
  x[39] = Math.cos(domAngle);
  x[40 + (time.quarter - 1)] = 1;
  x[44] = time.halfYear === 1 ? 1 : -1;
  const yearAngle = time.yearProgress * TWO_PI;
  x[45] = Math.sin(yearAngle);
  x[46] = Math.cos(yearAngle);
  x[47] = ts ? Math.min(1, Math.log1p(ts.plays) / Math.log(30)) : 0;

  return x;
}

function buildContextAffinityVector(
  model: PlaybackMlSuite,
  input: RawFeatureInput,
  precomputedTime?: LocalTimeDecomposition,
): Float64Array {
  const x = new Float64Array(SHUFFLE_FEATURE_COUNT);
  const time = precomputedTime ?? decomposeLocalTime(input.timestampMs, input.tzOffsetMin);

  const globalCompletion = smoothedMean(model.totalCompleted, model.totalEvents, 0.72, 6);
  const ts = model.trackStats.get(input.trackKey);
  const as = model.artistStats.get(input.artistKey);
  const als = model.albumStats.get(input.albumKey);

  const trackCompletion = ts
    ? smoothedMean(ts.completionSum, ts.plays, globalCompletion, 3)
    : globalCompletion;
  const artistCompletion = as
    ? smoothedMean(as.completionSum, as.plays, globalCompletion, 4)
    : globalCompletion;
  const albumCompletion = als
    ? smoothedMean(als.completionSum, als.plays, globalCompletion, 4)
    : globalCompletion;

  const trackPlat = ts?.platformStats?.[input.platform];
  const trackPlatKeep = trackPlat
    ? 1 - smoothedRate(trackPlat.skips, trackPlat.plays, 1 - globalCompletion, 2)
    : ts
      ? 1 - smoothedRate(0, 0, 1 - globalCompletion, 2)
      : globalCompletion;
  const trackDp = ts?.daypartStats?.[time.daypart];
  const trackDpKeep = trackDp
    ? 1 - smoothedRate(trackDp.skips, trackDp.plays, 1 - globalCompletion, 2)
    : ts
      ? 1 - smoothedRate(0, 0, 1 - globalCompletion, 2)
      : globalCompletion;

  const manualAffinity = ts ? Math.min(1, Math.log1p(ts.manualPlays) / Math.log(10)) : 0;
  const dormancyLog = Math.min(
    1,
    Math.log1p(Math.max(0, input.inactivityGapMs) / MS_PER_DAY) / Math.log(91),
  );
  const volDelta =
    input.volumeDelta ?? (ts && ts.volSamples > 0 ? ts.volDeltaSum / ts.volSamples : 0);
  const volClimax =
    input.volumeDeltaClimax ?? (ts && ts.volSamples > 0 ? ts.volClimaxSum / ts.volSamples : 0);

  x[0] = trackCompletion - 0.5;
  x[1] = artistCompletion - 0.5;
  x[2] = albumCompletion - 0.5;
  x[3] = trackPlatKeep - 0.5;
  x[4] = trackDpKeep - 0.5;
  x[5] = manualAffinity;
  x[6] = input.favoriteComfort;
  x[7] = Math.max(-1, Math.min(1, volDelta * 2.5));
  x[8] = Math.max(-1, Math.min(1, volClimax * 2.5));
  x[9] = dormancyLog;
  x[10] = Math.min(1, Math.max(0, input.sessionSkipStreak) / 5);
  x[11] = Math.min(1, Math.max(0, input.sessionTrackIndex) / 25);
  x[12] = input.sameArtist ? 1 : 0;
  x[13] = input.sameAlbum ? 1 : 0;
  x[14] = Math.min(1, Math.log1p(Math.max(0, input.durationMs) / 60_000) / Math.log(12));
  x[15] = Math.max(-1, Math.min(1, input.audioMuseAffinity));

  const platIdx = PLATFORMS.indexOf(input.platform);
  if (platIdx >= 0) x[16 + platIdx] = 1;

  const dpIdx = DAYPARTS.indexOf(time.daypart);
  if (dpIdx >= 0) x[19 + dpIdx] = 1;

  x[27] = time.isWeekend ? 1 : 0;
  const hourAngle = (time.hourFloat / 24) * TWO_PI;
  x[28] = Math.sin(hourAngle);
  x[29] = Math.cos(hourAngle);
  const yearAngle = time.yearProgress * TWO_PI;
  x[30] = Math.sin(yearAngle);
  x[31] = Math.cos(yearAngle);

  return x;
}

function dot(weights: Float64Array, features: Float64Array): number {
  let sum = 0;
  for (let i = 0; i < weights.length; i += 1) {
    sum += weights[i]! * features[i]!;
  }
  return sum;
}

function updateAdaGradFedProx(params: {
  readonly weights: Float64Array;
  readonly gradSq: Float64Array;
  readonly anchor: ReadonlyArray<number>;
  readonly features: Float64Array;
  readonly error: number;
  readonly sampleWeight: number;
  readonly lr: number;
  readonly l2: number;
  readonly fedProxMu: number;
  readonly contextStartIndex?: number;
  readonly contextL2?: number;
  readonly contextWeightCap?: number;
}): void {
  const {
    weights,
    gradSq,
    anchor,
    features,
    error,
    sampleWeight,
    lr,
    l2,
    fedProxMu,
    contextStartIndex,
    contextL2,
    contextWeightCap,
  } = params;
  for (let i = 0; i < weights.length; i += 1) {
    const xi = features[i]!;
    if (xi === 0 && fedProxMu === 0) continue;
    const wi = weights[i]!;
    const anchorW = anchor[i] ?? 0;
    const isContext = contextStartIndex !== undefined && i >= contextStartIndex;
    const effectiveL2 = isContext && contextL2 !== undefined ? contextL2 : l2;
    const g = error * xi * sampleWeight + effectiveL2 * wi + fedProxMu * (wi - anchorW);
    gradSq[i] = gradSq[i]! + g * g;
    const nextW = wi - (lr / Math.sqrt(gradSq[i]! + 1e-8)) * g;
    if (isContext && contextWeightCap !== undefined && Number.isFinite(nextW)) {
      weights[i] = Math.max(-contextWeightCap, Math.min(contextWeightCap, nextW));
    } else {
      weights[i] = clampWeight(nextW);
    }
  }
}

function updateSoftmaxHead(logits: Float64Array, targetIndex: number, lr: number): void {
  if (targetIndex < 0 || targetIndex >= logits.length) return;
  let maxLogit = -Infinity;
  for (let i = 0; i < logits.length; i += 1) {
    if (logits[i]! > maxLogit) maxLogit = logits[i]!;
  }
  let sumExp = 0;
  const probs = new Float64Array(logits.length);
  for (let i = 0; i < logits.length; i += 1) {
    const e = Math.exp(logits[i]! - maxLogit);
    probs[i] = e;
    sumExp += e;
  }
  for (let i = 0; i < logits.length; i += 1) {
    const target = i === targetIndex ? 1 : 0;
    const grad = probs[i]! / Math.max(1e-9, sumExp) - target + 0.01 * logits[i]!;
    logits[i] = clampWeight(logits[i]! - lr * grad);
  }
}

/**
 * Online on-device training step across all 3 models (Skip Predictor, Shuffle Ranker,
 * Context Suggester) plus local-only priors. Runs 100% offline inside the app.
 */
export function observePlaybackTelemetry(
  model: PlaybackMlSuite,
  event: PlaybackTelemetryEvent,
  options?: {
    readonly isFavorite?: boolean;
    readonly favoriteAddedAtMs?: number | undefined;
    readonly previousArtist?: string | null;
    readonly previousAlbum?: string | null;
  },
): void {
  const trackKey = String(event.trackId);
  const { artistKey, albumKey } = normalizedTrackKeys(event);
  const prevArtist = options?.previousArtist ? normalizeKey(options.previousArtist) : null;
  const prevAlbum = options?.previousAlbum ? normalizeKey(options.previousAlbum) : null;
  const time = decomposeLocalTime(event.endedAtMs, event.tzOffsetMin);
  const isFavorite = options?.isFavorite ?? false;
  const favoriteComfort = computeFavoriteComfortSignal(
    isFavorite,
    options?.favoriteAddedAtMs,
    event.endedAtMs,
  );

  const featureInput: RawFeatureInput = {
    trackKey,
    artistKey,
    albumKey,
    durationMs: event.durationMs,
    timestampMs: event.endedAtMs,
    tzOffsetMin: event.tzOffsetMin,
    platform: event.platform,
    sessionSkipStreak: event.sessionSkipStreak,
    sessionTrackIndex: event.sessionTrackIndex,
    queueLength: event.queueLength,
    inactivityGapMs: event.inactivityGapMs,
    sameArtist: prevArtist !== null && prevArtist === artistKey,
    sameAlbum: prevAlbum !== null && prevAlbum === albumKey,
    isFavorite,
    favoriteComfort,
    audioMuseAffinity: event.audioMuseAffinity ?? 0,
    volumeDelta: event.volumeDelta,
    volumeDeltaOpening: event.volumeDeltaOpening,
    volumeDeltaClimax: event.volumeDeltaClimax,
    volumeFluctuation: event.volumeFluctuation,
  };

  const skipped = isSkipOutcome(event.outcome);
  const completed = event.outcome === "completed";
  const manual = isManualTrigger(event.playTrigger);
  const clampedCompletion = Math.max(0, Math.min(1, event.completionRatio));

  // Don't double-train skip classifier on system auto-skips (prevents self-reinforcing loops).
  const isAutoSystemSkip = skipped && event.skipSource === "auto";
  const needSkipFeatures = (skipped || completed) && !isAutoSystemSkip;
  const needContextFeatures = !isAutoSystemSkip;
  const xSkip = needSkipFeatures ? buildSkipFeatureVector(model, featureInput, time) : undefined;
  const xContext = needContextFeatures
    ? buildContextAffinityVector(model, featureInput, time)
    : undefined;
  const predSkip = xSkip !== undefined ? sigmoid(dot(model.weights, xSkip) + model.skipBias) : 0;
  const predShuffle =
    xContext !== undefined ? sigmoid(dot(model.shuffleWeights, xContext) + model.shuffleBias) : 0;
  const predSuggest =
    xContext !== undefined
      ? sigmoid(dot(model.suggestionWeights, xContext) + model.suggestionBias)
      : 0;
  const fedProxMu = model.federatedRound > 0 ? 0.015 : 0.002;

  const existingTs = model.trackStats.get(trackKey);
  const decayedRecentExposure =
    existingTs && existingTs.lastPlayedAtMs > 0 && event.endedAtMs >= existingTs.lastPlayedAtMs
      ? existingTs.recentExposure *
        Math.exp(
          -(event.endedAtMs - existingTs.lastPlayedAtMs) / (EXPOSURE_TAU_HOURS * MS_PER_HOUR),
        )
      : (existingTs?.recentExposure ?? 0);
  const hoursSinceLastCompleted =
    existingTs &&
    existingTs.lastCompletedAtMs > 0 &&
    event.endedAtMs >= existingTs.lastCompletedAtMs
      ? (event.endedAtMs - existingTs.lastCompletedAtMs) / MS_PER_HOUR
      : Infinity;
  const skipIntent: SkipIntent | null =
    skipped && !isAutoSystemSkip
      ? classifySkipIntent({
          completed: existingTs?.completed ?? 0,
          plays: existingTs?.plays ?? 0,
          dislikeSkips: existingTs?.dislikeSkips ?? 0,
          consecutiveSkips: existingTs?.consecutiveSkips ?? 0,
          isFavorite,
          completionRatio: clampedCompletion,
          hoursSinceLastCompleted,
          recentExposure: decayedRecentExposure,
        })
      : null;
  const isFatigueSkip = skipIntent === "fatigue";

  // 1. Train Skip Predictor (binary skip classification; damped on temporary fatigue skips)
  if (needSkipFeatures) {
    const ySkip = skipped ? 1 : 0;
    if (model.totalEvents >= 3) {
      model.evalCount += 1;
      if ((predSkip >= 0.5 ? 1 : 0) === ySkip) model.evalCorrect += 1;
      model.evalBrierSum += (predSkip - ySkip) ** 2;
    }

    const skipWeight = isFatigueSkip ? 0.15 : skipped && event.completionRatio < 0.25 ? 1.2 : 1.0;
    const errSkip = predSkip - ySkip;
    updateAdaGradFedProx({
      weights: model.weights,
      gradSq: model.gradSq,
      anchor: model.federatedAnchor.skipWeights,
      features: xSkip!,
      error: errSkip,
      sampleWeight: skipWeight,
      lr: 0.24,
      l2: 0.003,
      fedProxMu,
      // Collinear platform/daypart/calendar indicators cannot stack spurious global skip bias.
      contextStartIndex: 22,
      contextL2: 0.04,
      contextWeightCap: 0.45,
    });
    const biasG =
      errSkip * skipWeight + fedProxMu * (model.skipBias - model.federatedAnchor.skipBias);
    model.skipBiasGradSq += biasG * biasG;
    model.skipBias = clampWeight(
      model.skipBias - (0.24 / Math.sqrt(model.skipBiasGradSq + 1e-8)) * biasG,
    );

    if (skipped) {
      updateSoftmaxHead(model.zoneSkipLogits, SONG_ZONES.indexOf(event.songZone), 0.12);
      updateSoftmaxHead(model.flowSkipLogits, AUDIO_FLOWS.indexOf(event.audioFlow), 0.12);
    }
  }

  // 2. Train Shuffle Ranker (expected listen quality / completion)
  if (needContextFeatures) {
    const volBonus =
      event.volumeDelta !== undefined && event.volumeDelta > 0.03
        ? Math.min(0.14, event.volumeDelta * 0.7)
        : 0;
    const manualBonus = manual && !skipped ? 0.1 : 0;
    const skipQualityPenalty = skipped ? (isFatigueSkip ? 0.04 : 0.18) : 0;
    const yQuality = Math.max(
      0,
      Math.min(1, clampedCompletion * 0.8 + volBonus + manualBonus - skipQualityPenalty),
    );
    if (model.totalEvents >= 3) {
      model.shuffleEvalCount += 1;
      model.shuffleMaeSum += Math.abs(predShuffle - yQuality);
    }
    const shuffleSampleWeight = isFatigueSkip ? 0.2 : 1.0;
    const errShuffle = predShuffle - yQuality;
    updateAdaGradFedProx({
      weights: model.shuffleWeights,
      gradSq: model.shuffleGradSq,
      anchor: model.federatedAnchor.shuffleWeights,
      features: xContext!,
      error: errShuffle,
      sampleWeight: shuffleSampleWeight,
      lr: 0.2,
      l2: 0.003,
      fedProxMu,
    });
    const sBiasG =
      errShuffle * shuffleSampleWeight +
      fedProxMu * (model.shuffleBias - model.federatedAnchor.shuffleBias);
    model.shuffleBiasGradSq += sBiasG * sBiasG;
    model.shuffleBias = clampWeight(
      model.shuffleBias - (0.2 / Math.sqrt(model.shuffleBiasGradSq + 1e-8)) * sBiasG,
    );

    // 3. Train Context Suggester (strong positive intent vs rejection)
    const ySuggest =
      manual && !skipped
        ? 1.0
        : completed
          ? event.volumeDelta !== undefined && event.volumeDelta > 0.04
            ? 0.94
            : 0.84
          : isFatigueSkip
            ? 0.42
            : skipped
              ? clampedCompletion < 0.2
                ? 0.02
                : 0.12
              : 0.45;
    if (model.totalEvents >= 3 && (ySuggest >= 0.75 || ySuggest <= 0.2)) {
      model.suggestionEvalCount += 1;
      const expectedPos = ySuggest >= 0.5 ? 1 : 0;
      if ((predSuggest >= 0.5 ? 1 : 0) === expectedPos) model.suggestionEvalCorrect += 1;
    }
    const suggestSampleWeight = isFatigueSkip ? 0.15 : manual ? 1.25 : 1.0;
    const errSuggest = predSuggest - ySuggest;
    updateAdaGradFedProx({
      weights: model.suggestionWeights,
      gradSq: model.suggestionGradSq,
      anchor: model.federatedAnchor.suggestionWeights,
      features: xContext!,
      error: errSuggest,
      sampleWeight: suggestSampleWeight,
      lr: 0.22,
      l2: 0.003,
      fedProxMu,
    });
    const sugBiasG =
      errSuggest * suggestSampleWeight +
      fedProxMu * (model.suggestionBias - model.federatedAnchor.suggestionBias);
    model.suggestionBiasGradSq += sugBiasG * sugBiasG;
    model.suggestionBias = clampWeight(
      model.suggestionBias - (0.22 / Math.sqrt(model.suggestionBiasGradSq + 1e-8)) * sugBiasG,
    );

    model.pendingFederatedSamples += 1;
  }

  // Learn personal daily silence-gap window & pre-silence taste online from 5h-16h inactivity gaps.
  const eventStartMs = Math.min(event.startedAtMs, event.endedAtMs);
  if (model.lastObservedEventAtMs > 0 && eventStartMs > model.lastObservedEventAtMs) {
    const gapMs = eventStartMs - model.lastObservedEventAtMs;
    if (gapMs >= 5 * MS_PER_HOUR && gapMs <= 16 * MS_PER_HOUR) {
      const prevTime = decomposeLocalTime(
        model.lastObservedEventAtMs,
        model.lastObservedTzOffsetMin,
      );
      const h = ((Math.floor(prevTime.hourFloat) % 24) + 24) % 24;
      const prevH = (h + 23) % 24;
      const nextH = (h + 1) % 24;
      model.silenceOnsetByHour[h] = (model.silenceOnsetByHour[h] ?? 0) + 0.6;
      model.silenceOnsetByHour[prevH] = (model.silenceOnsetByHour[prevH] ?? 0) + 0.2;
      model.silenceOnsetByHour[nextH] = (model.silenceOnsetByHour[nextH] ?? 0) + 0.2;
      model.silenceGapWeight += 1;

      for (const item of model.recentSessionBuffer) {
        if (model.lastObservedEventAtMs - item.endedAtMs <= PRE_SILENCE_WINDOW_MS) {
          const preTs = model.trackStats.get(item.trackKey);
          if (preTs) preTs.preSilencePlays += 1;
          const preAs = model.artistStats.get(item.artistKey);
          if (preAs) preAs.preSilencePlays += 1;
          model.totalPreSilencePlays += 1;
        }
      }
      model.recentSessionBuffer.length = 0;
    }
  }

  // Update strictly local-only priors & analytics counters
  model.totalEvents += 1;
  if (skipped) model.totalSkips += 1;
  if (completed) model.totalCompleted += 1;
  model.totalPlaytimeMs += Math.max(0, event.playedMs);
  if (manual) {
    model.manualPlays += 1;
    if (skipped) model.manualSkips += 1;
  } else {
    model.autoPlays += 1;
    if (skipped) model.autoSkips += 1;
  }

  model.platformStats[event.platform].plays += 1;
  if (skipped) model.platformStats[event.platform].skips += 1;

  model.daypartStats[time.daypart].plays += 1;
  if (skipped) model.daypartStats[time.daypart].skips += 1;

  const dowBucket = model.dayOfWeekStats[time.dayOfWeek];
  if (dowBucket) {
    dowBucket.plays += 1;
    if (skipped) dowBucket.skips += 1;
  }
  const qBucket = model.quarterStats[time.quarter - 1];
  if (qBucket) {
    qBucket.plays += 1;
    if (skipped) qBucket.skips += 1;
  }

  if (skipped) {
    model.globalZoneSkips[event.songZone] += 1;
    model.globalFlowSkips[event.audioFlow] += 1;
    model.globalSkipSourceCounts[event.skipSource] += 1;
    model.globalSkipRatioSum += clampedCompletion;
  }

  model.volArtifacts += Math.max(0, event.volumeArtifactCount);
  if (event.volumeDelta !== undefined && Number.isFinite(event.volumeDelta)) {
    model.volSamples += 1;
    model.volDeltaSum += event.volumeDelta;
    model.volOpeningSum += event.volumeDeltaOpening ?? 0;
    model.volClimaxSum += event.volumeDeltaClimax ?? 0;
    model.volFluctSum += event.volumeFluctuation ?? 0;
  }

  let ts = model.trackStats.get(trackKey);
  if (!ts) {
    ts = createTrackStats();
    model.trackStats.set(trackKey, ts);
  }
  if (ts.lastPlayedAtMs > 0 && event.endedAtMs > ts.lastPlayedAtMs) {
    const dtHours = (event.endedAtMs - ts.lastPlayedAtMs) / MS_PER_HOUR;
    ts.recentExposure *= Math.exp(-dtHours / EXPOSURE_TAU_HOURS);
    ts.recentMomentum *= Math.exp(-dtHours / MOMENTUM_TAU_HOURS);
  }
  ts.recentExposure += Math.max(0.25, clampedCompletion);
  if (!skipped) {
    ts.recentMomentum += Math.max(0.35, clampedCompletion);
  }

  ts.plays += 1;
  ts.completionSum += clampedCompletion;
  if (skipped) {
    ts.skips += 1;
    ts.zoneSkips ??= {};
    ts.zoneSkips[event.songZone] = (ts.zoneSkips[event.songZone] ?? 0) + 1;
    ts.flowSkips ??= {};
    ts.flowSkips[event.audioFlow] = (ts.flowSkips[event.audioFlow] ?? 0) + 1;
    ts.skipRatioSum += clampedCompletion;
    if (!isAutoSystemSkip) {
      ts.consecutiveSkips += 1;
      if (isFatigueSkip) {
        ts.fatigueSkips += 1;
        ts.lastFatigueSkipAtMs = event.endedAtMs;
        const cooldownTauMs = ts.consecutiveSkips >= 2 ? 72 * MS_PER_HOUR : 18 * MS_PER_HOUR;
        ts.fatigueCooldownTauMs = cooldownTauMs;
        ts.fatigueCooldownUntilMs = event.endedAtMs + Math.round(cooldownTauMs * 1.35);
      } else {
        // When a 3rd consecutive skip escalates from temporary fatigue to genuine dislike,
        // promote the 2 prior consecutive fatigue skips in the streak so taste adapts promptly.
        const promotedFatigue = ts.consecutiveSkips === 3 ? Math.min(2, ts.fatigueSkips) : 0;
        ts.dislikeSkips += 1 + promotedFatigue;
        if (ts.consecutiveSkips >= 3) {
          ts.fatigueCooldownUntilMs = 0;
          ts.lastFatigueSkipAtMs = 0;
          ts.fatigueCooldownTauMs = 0;
        }
      }
    }
  } else if (completed || manual) {
    ts.consecutiveSkips = 0;
    ts.fatigueCooldownUntilMs = 0;
    ts.lastFatigueSkipAtMs = 0;
    ts.fatigueCooldownTauMs = 0;
  }
  if (completed) {
    ts.completed += 1;
    ts.lastCompletedAtMs = Math.max(ts.lastCompletedAtMs, event.endedAtMs);
  }
  const countsAsDislikeSkip = skipped && !isFatigueSkip;
  if (manual) ts.manualPlays += 1;
  else {
    ts.autoPlays += 1;
    if (countsAsDislikeSkip) ts.autoSkips += 1;
  }
  ts.lastPlayedAtMs = Math.max(ts.lastPlayedAtMs, event.endedAtMs);
  ts.platformStats ??= {};
  const tsPlatformCounter = (ts.platformStats[event.platform] ??= {
    plays: 0,
    skips: 0,
    priorPlays: 0,
  });
  tsPlatformCounter.plays += 1;
  if (countsAsDislikeSkip) tsPlatformCounter.skips += 1;
  ts.daypartStats ??= {};
  const tsDaypartCounter = (ts.daypartStats[time.daypart] ??= {
    plays: 0,
    skips: 0,
    priorPlays: 0,
  });
  tsDaypartCounter.plays += 1;
  if (countsAsDislikeSkip) tsDaypartCounter.skips += 1;
  if (event.volumeDelta !== undefined && Number.isFinite(event.volumeDelta)) {
    ts.volSamples += 1;
    ts.volDeltaSum += event.volumeDelta;
    ts.volOpeningSum += event.volumeDeltaOpening ?? 0;
    ts.volClimaxSum += event.volumeDeltaClimax ?? 0;
    ts.volFluctSum += event.volumeFluctuation ?? 0;
  }

  const updateEntity = (map: Map<string, EntityStats>, key: string) => {
    let es = map.get(key);
    if (!es) {
      es = createEntityStats();
      map.set(key, es);
    }
    es.plays += 1;
    es.completionSum += clampedCompletion;
    if (skipped) {
      es.zoneSkips ??= {};
      es.zoneSkips[event.songZone] = (es.zoneSkips[event.songZone] ?? 0) + 1;
      es.flowSkips ??= {};
      es.flowSkips[event.audioFlow] = (es.flowSkips[event.audioFlow] ?? 0) + 1;
      es.skipRatioSum += clampedCompletion;
    }
    if (countsAsDislikeSkip) {
      es.skips += 1;
    }
    es.platformStats ??= {};
    const esPlatformCounter = (es.platformStats[event.platform] ??= {
      plays: 0,
      skips: 0,
      priorPlays: 0,
    });
    esPlatformCounter.plays += 1;
    if (countsAsDislikeSkip) esPlatformCounter.skips += 1;
  };

  updateEntity(model.artistStats, artistKey);
  updateEntity(model.albumStats, albumKey);

  if (!skipped) {
    model.recentSessionBuffer.push({ trackKey, artistKey, endedAtMs: event.endedAtMs });
    const cutoff = event.endedAtMs - PRE_SILENCE_WINDOW_MS;
    while (
      model.recentSessionBuffer.length > 40 ||
      (model.recentSessionBuffer.length > 0 && model.recentSessionBuffer[0]!.endedAtMs < cutoff)
    ) {
      model.recentSessionBuffer.shift();
    }
  }
  if (event.endedAtMs >= model.lastObservedEventAtMs) {
    model.lastObservedEventAtMs = event.endedAtMs;
    model.lastObservedTzOffsetMin = event.tzOffsetMin;
  }
}

/**
 * Seeds local statistical priors (play counts, dormancy recency, daypart/weekday/quarter
 * distributions, and artist affinity counts) from server-side listening history such as a
 * YouTube Music Takeout import. Never fabricates skip events or federated training deltas.
 */
export function hydratePlaybackMlPriors(
  model: PlaybackMlSuite,
  priors: HistoryMlPriorsResponse,
): void {
  if (priors.totalPlays <= 0) return;

  model.priorsTotalPlays += Math.max(0, Math.trunc(priors.totalPlays));
  const refLatestMs = priors.latestPlayAtMs ?? 0;
  if (refLatestMs > model.priorsLatestPlayAtMs) {
    model.priorsLatestPlayAtMs = refLatestMs;
  }

  if (
    priors.silenceOnsetByHour &&
    priors.silenceOnsetByHour.length >= 24 &&
    typeof priors.silenceGapWeight === "number" &&
    Number.isFinite(priors.silenceGapWeight) &&
    priors.silenceGapWeight > 0
  ) {
    for (let h = 0; h < 24; h += 1) {
      const val = priors.silenceOnsetByHour[h] ?? 0;
      if (Number.isFinite(val) && val > 0) {
        model.silenceOnsetByHour[h] = (model.silenceOnsetByHour[h] ?? 0) + val;
      }
    }
    model.silenceGapWeight += priors.silenceGapWeight;
  }
  if (
    typeof priors.totalPreSilencePlays === "number" &&
    Number.isFinite(priors.totalPreSilencePlays) &&
    priors.totalPreSilencePlays > 0
  ) {
    model.totalPreSilencePlays += priors.totalPreSilencePlays;
  }

  for (let i = 0; i < DAYPARTS.length; i += 1) {
    const dp = DAYPARTS[i]!;
    const count = Math.max(0, Math.trunc(priors.daypartPlays[i] ?? 0));
    if (count > 0) {
      model.daypartStats[dp].plays += count;
      model.daypartStats[dp].priorPlays += count;
    }
  }
  for (let d = 0; d < 7; d += 1) {
    const count = Math.max(0, Math.trunc(priors.dayOfWeekPlays[d] ?? 0));
    const bucket = model.dayOfWeekStats[d];
    if (bucket && count > 0) {
      bucket.plays += count;
      bucket.priorPlays += count;
    }
  }
  for (let q = 0; q < 4; q += 1) {
    const count = Math.max(0, Math.trunc(priors.quarterPlays[q] ?? 0));
    const bucket = model.quarterStats[q];
    if (bucket && count > 0) {
      bucket.plays += count;
      bucket.priorPlays += count;
    }
  }

  for (const tp of priors.tracks) {
    const plays = Math.max(0, Math.trunc(tp.plays));
    if (plays <= 0) continue;
    const trackKey = String(tp.trackId);
    let ts = model.trackStats.get(trackKey);
    if (!ts) {
      ts = createTrackStats();
      model.trackStats.set(trackKey, ts);
    }
    ts.plays += plays;
    ts.priorPlays += plays;
    ts.completed += plays;
    ts.completionSum += plays * 0.85;
    ts.lastPlayedAtMs = Math.max(ts.lastPlayedAtMs, tp.lastPlayedAtMs);
    ts.lastCompletedAtMs = Math.max(ts.lastCompletedAtMs, tp.lastPlayedAtMs);

    const gapFromLatestH =
      refLatestMs > tp.lastPlayedAtMs ? (refLatestMs - tp.lastPlayedAtMs) / MS_PER_HOUR : 0;
    if (
      typeof tp.recentExposure === "number" &&
      Number.isFinite(tp.recentExposure) &&
      tp.recentExposure > 0
    ) {
      const atLastPlay =
        gapFromLatestH <= EXPOSURE_TAU_HOURS * 8
          ? tp.recentExposure * Math.exp(gapFromLatestH / EXPOSURE_TAU_HOURS)
          : tp.recentExposure;
      ts.recentExposure += atLastPlay;
    }
    if (
      typeof tp.recentMomentum === "number" &&
      Number.isFinite(tp.recentMomentum) &&
      tp.recentMomentum > 0
    ) {
      const atLastPlay =
        gapFromLatestH <= MOMENTUM_TAU_HOURS * 8
          ? tp.recentMomentum * Math.exp(gapFromLatestH / MOMENTUM_TAU_HOURS)
          : tp.recentMomentum;
      ts.recentMomentum += atLastPlay;
    }
    if (
      typeof tp.preSilencePlays === "number" &&
      Number.isFinite(tp.preSilencePlays) &&
      tp.preSilencePlays > 0
    ) {
      ts.preSilencePlays += tp.preSilencePlays;
    }

    for (let i = 0; i < DAYPARTS.length; i += 1) {
      const dp = DAYPARTS[i]!;
      const count = Math.max(0, Math.trunc(tp.daypartPlays[i] ?? 0));
      if (count > 0) {
        ts.daypartStats ??= {};
        const bucket = (ts.daypartStats[dp] ??= { plays: 0, skips: 0, priorPlays: 0 });
        bucket.plays += count;
        bucket.priorPlays += count;
      }
    }
  }

  for (const ap of priors.artists) {
    const plays = Math.max(0, Math.trunc(ap.plays));
    if (plays <= 0) continue;
    const artistKey = normalizeKey(ap.artist || "unknown");
    let es = model.artistStats.get(artistKey);
    if (!es) {
      es = createEntityStats();
      model.artistStats.set(artistKey, es);
    }
    es.plays += plays;
    es.priorPlays += plays;
    es.completionSum += plays * 0.85;
    if (
      typeof ap.preSilencePlays === "number" &&
      Number.isFinite(ap.preSilencePlays) &&
      ap.preSilencePlays > 0
    ) {
      es.preSilencePlays += ap.preSilencePlays;
    }
  }
}

export function fitPlaybackMlSuite(
  events: ReadonlyArray<PlaybackTelemetryEvent>,
  options?: {
    readonly favoriteIds?: ReadonlySet<TrackId>;
    readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
    readonly globalModel?: FederatedGlobalModelResponse | null;
    readonly historyPriors?: HistoryMlPriorsResponse | null;
  },
): PlaybackMlSuite {
  resetEntityIndexInterners();
  const model = createPlaybackMlSuite(options?.globalModel);
  if (options?.historyPriors) {
    hydratePlaybackMlPriors(model, options.historyPriors);
  }
  const sorted = [...events].sort((a, b) => a.endedAtMs - b.endedAtMs);
  let prevArtist: string | null = null;
  let prevAlbum: string | null = null;
  for (const event of sorted) {
    observePlaybackTelemetry(model, event, {
      isFavorite:
        event.trackId !== undefined ? (options?.favoriteIds?.has(event.trackId) ?? false) : false,
      favoriteAddedAtMs:
        event.trackId !== undefined ? options?.favoriteAddedAtMs?.get(event.trackId) : undefined,
      previousArtist: prevArtist,
      previousAlbum: prevAlbum,
    });
    prevArtist = event.artist;
    prevAlbum = `${event.artist}\0${event.album}`;
  }
  return model;
}

function pickTopZone(
  trackZones: Partial<Record<PlaybackSongZone, number>> | undefined,
  artistZones: Partial<Record<PlaybackSongZone, number>> | undefined,
  globalZones: Record<PlaybackSongZone, number>,
  federatedLogits: Float64Array,
): PlaybackSongZone {
  let bestZone: PlaybackSongZone = "opening";
  let bestScore = -1;
  for (let i = 0; i < SONG_ZONES.length; i += 1) {
    const zone = SONG_ZONES[i]!;
    const fedPrior = Math.exp(federatedLogits[i] ?? 0) * 0.2;
    const score =
      (trackZones?.[zone] ?? 0) * 3 +
      (artistZones?.[zone] ?? 0) * 1.2 +
      globalZones[zone] * 0.4 +
      fedPrior;
    if (score > bestScore) {
      bestScore = score;
      bestZone = zone;
    }
  }
  return bestZone;
}

function pickTopFlow(
  trackFlows: Partial<Record<PlaybackAudioFlow, number>> | undefined,
  artistFlows: Partial<Record<PlaybackAudioFlow, number>> | undefined,
  globalFlows: Record<PlaybackAudioFlow, number>,
  federatedLogits: Float64Array,
): PlaybackAudioFlow {
  let bestFlow: PlaybackAudioFlow = "intro";
  let bestScore = -1;
  for (let i = 0; i < AUDIO_FLOWS.length; i += 1) {
    const flow = AUDIO_FLOWS[i]!;
    if (flow === "unknown") continue;
    const fedPrior = Math.exp(federatedLogits[i] ?? 0) * 0.2;
    const score =
      (trackFlows?.[flow] ?? 0) * 3 +
      (artistFlows?.[flow] ?? 0) * 1.2 +
      globalFlows[flow] * 0.4 +
      fedPrior;
    if (score > bestScore) {
      bestScore = score;
      bestFlow = flow;
    }
  }
  return bestFlow;
}

export function predictTrackSkip(
  model: PlaybackMlSuite,
  track: SkipTrackFeatureInput,
  context: SkipModelContext,
): TrackSkipPrediction {
  const trackKey = String(track.id);
  const { artistKey, albumKey } = normalizedTrackKeys(track);
  const prevArtist = context.previousArtist ? normalizeKey(context.previousArtist) : null;
  const prevAlbum = context.previousAlbum ? normalizeKey(context.previousAlbum) : null;
  const isFavorite = track.isFavorite ?? context.favoriteIds?.has(track.id) ?? false;
  const favAddedAt = track.favoriteAddedAtMs ?? context.favoriteAddedAtMs?.get(track.id);
  const favoriteComfort = computeFavoriteComfortSignal(isFavorite, favAddedAt, context.nowMs);
  const audioMuseAffinity = track.audioMuseAffinity ?? context.tasteAffinities?.get(trackKey) ?? 0;

  const ts = model.trackStats.get(trackKey);
  const as = model.artistStats.get(artistKey);
  const inactivityGapMs =
    ts && ts.lastPlayedAtMs > 0 && context.nowMs > ts.lastPlayedAtMs
      ? context.nowMs - ts.lastPlayedAtMs
      : 0;

  const x = buildSkipFeatureVector(model, {
    trackKey,
    artistKey,
    albumKey,
    durationMs: track.durationMs,
    timestampMs: context.nowMs,
    tzOffsetMin: context.tzOffsetMin,
    platform: context.platform,
    sessionSkipStreak: context.sessionSkipStreak ?? 0,
    sessionTrackIndex: context.sessionTrackIndex ?? 0,
    queueLength: context.queueLength ?? 0,
    inactivityGapMs,
    sameArtist: prevArtist !== null && prevArtist === artistKey,
    sameAlbum: prevAlbum !== null && prevAlbum === albumKey,
    isFavorite,
    favoriteComfort,
    audioMuseAffinity,
  });

  const baseSkipProbability = sigmoid(dot(model.weights, x) + model.skipBias);
  const fatigueCooldown = computeFatigueCooldownPenalty(ts, context.nowMs);
  const skipProbability = Math.min(
    0.98,
    baseSkipProbability + (1 - baseSkipProbability) * 0.65 * fatigueCooldown,
  );
  const globalPrior = smoothedRate(model.totalSkips, model.totalEvents, 0.28, 6);
  const trackPlat = ts?.platformStats?.[context.platform];
  const platformSkipRate = ts
    ? smoothedRate(trackPlat?.skips ?? 0, trackPlat?.plays ?? 0, globalPrior, 2)
    : smoothedRate(
        model.platformStats[context.platform].skips,
        model.platformStats[context.platform].plays,
        globalPrior,
        4,
      );

  const expectedSkipZone = pickTopZone(
    ts?.zoneSkips,
    as?.zoneSkips,
    model.globalZoneSkips,
    model.zoneSkipLogits,
  );
  const expectedAudioFlow = pickTopFlow(
    ts?.flowSkips,
    as?.flowSkips,
    model.globalFlowSkips,
    model.flowSkipLogits,
  );

  const globalMeanSkipRatio =
    model.totalSkips > 0 ? model.globalSkipRatioSum / model.totalSkips : 0.18;
  const artistMeanSkipRatio = as && as.skips > 0 ? as.skipRatioSum / as.skips : globalMeanSkipRatio;
  const expectedSkipRatio =
    ts && ts.skips > 0
      ? (ts.skipRatioSum + artistMeanSkipRatio * 2) / (ts.skips + 2)
      : artistMeanSkipRatio;

  // Only local playback observations (where skip outcomes are observable) count toward
  // skip-prediction confidence; skip-blind imported history priors must never unlock auto-skip.
  const localTrackPlays = ts ? Math.max(0, ts.plays - ts.priorPlays) : 0;
  const localArtistPlays = as ? Math.max(0, as.plays - as.priorPlays) : 0;
  const evidence =
    localTrackPlays * 2 +
    localArtistPlays * 0.5 +
    model.totalEvents * 0.05 +
    (model.federatedRound > 0 ? 1.5 : 0);
  const confidence = Math.min(1, evidence / 12);

  const reasons: Array<string> = [];
  if (fatigueCooldown >= 0.25) {
    reasons.push("Cooling down after a recent skip");
  }
  if (ts && ts.dislikeSkips >= 2 && ts.dislikeSkips / Math.max(1, ts.plays) >= 0.5) {
    reasons.push(`Skipped ${ts.dislikeSkips}/${ts.plays} plays`);
  }
  if (trackPlat && trackPlat.plays >= 2 && trackPlat.skips / trackPlat.plays >= 0.6) {
    reasons.push(`High skip rate on ${context.platform}`);
  }
  if (ts && ts.manualPlays >= 2) {
    reasons.push(`Manually picked ${ts.manualPlays}x`);
  }
  if (ts && ts.volSamples >= 2 && ts.volDeltaSum / ts.volSamples >= 0.06) {
    reasons.push("Volume usually turned up");
  } else if (ts && ts.volSamples >= 2 && ts.volDeltaSum / ts.volSamples <= -0.06) {
    reasons.push("Volume usually turned down");
  }
  if (audioMuseAffinity >= 0.5) {
    reasons.push("Matches sonic taste");
  }
  if ((context.sessionSkipStreak ?? 0) >= 2) {
    reasons.push("Active skip streak");
  }

  return {
    skipProbability,
    expectedSkipZone,
    expectedSkipPercent: Math.round(Math.max(0, Math.min(1, expectedSkipRatio)) * 100),
    expectedAudioFlow,
    confidence,
    platformSkipRate,
    trackPlayCount: ts?.plays ?? 0,
    trackSkipCount: ts?.skips ?? 0,
    manualPlayCount: ts?.manualPlays ?? 0,
    autoPlayCount: ts?.autoPlays ?? 0,
    inactivityDays: Math.round((inactivityGapMs / MS_PER_DAY) * 10) / 10,
    reasons,
  };
}

/**
 * Evaluates whether an auto-queued / auto-shuffled track should be auto-skipped
 * when opt-in Auto-Skip is enabled. Never triggers on manual picks or beyond
 * the consecutive auto-skip safety cap.
 */
export function evaluateAutoSkip(params: {
  readonly model: PlaybackMlSuite;
  readonly track: SkipTrackFeatureInput;
  readonly context: SkipModelContext;
  readonly trigger: PlaybackTrigger;
  readonly settings: PlaybackMlSettings;
  readonly consecutiveAutoSkips: number;
}): AutoSkipDecision {
  const pred = predictTrackSkip(params.model, params.track, params.context);
  if (!params.settings.autoSkipHighRisk) {
    return {
      shouldAutoSkip: false,
      skipProbability: pred.skipProbability,
      confidence: pred.confidence,
      reason: null,
    };
  }
  if (isManualTrigger(params.trigger) || params.trigger === "auto_repeat") {
    return {
      shouldAutoSkip: false,
      skipProbability: pred.skipProbability,
      confidence: pred.confidence,
      reason: null,
    };
  }
  const isFavorite =
    params.track.isFavorite ?? params.context.favoriteIds?.has(params.track.id) ?? false;
  if (isFavorite) {
    return {
      shouldAutoSkip: false,
      skipProbability: pred.skipProbability,
      confidence: pred.confidence,
      reason: null,
    };
  }
  if (params.consecutiveAutoSkips >= 2) {
    return {
      shouldAutoSkip: false,
      skipProbability: pred.skipProbability,
      confidence: pred.confidence,
      reason: null,
    };
  }
  // Never auto-skip tracks without strong, direct local dislike-skip evidence on this track
  // (protects newly imported Takeout/history tracks, unplayed tracks, and occasional fatigue skips).
  const ts = params.model.trackStats.get(String(params.track.id));
  const localTrackPlays = ts ? Math.max(0, ts.plays - ts.priorPlays) : 0;
  const hasDirectDislikeEvidence =
    ts !== undefined &&
    localTrackPlays >= 3 &&
    ts.dislikeSkips >= 3 &&
    ts.dislikeSkips / localTrackPlays >= 0.6 &&
    (ts.consecutiveSkips >= 2 || ts.dislikeSkips / Math.max(1, ts.plays) >= 0.6);
  if (!hasDirectDislikeEvidence) {
    return {
      shouldAutoSkip: false,
      skipProbability: pred.skipProbability,
      confidence: pred.confidence,
      reason: null,
    };
  }
  const threshold = Math.max(0.65, Math.min(0.96, params.settings.autoSkipThreshold));
  if (pred.confidence >= 0.65 && pred.skipProbability >= threshold) {
    return {
      shouldAutoSkip: true,
      skipProbability: pred.skipProbability,
      confidence: pred.confidence,
      reason: `Predicted ${Math.round(pred.skipProbability * 100)}% skip (${pred.expectedSkipZone})`,
    };
  }
  return {
    shouldAutoSkip: false,
    skipProbability: pred.skipProbability,
    confidence: pred.confidence,
    reason: null,
  };
}

const DAYPART_LABELS: Record<Daypart, string> = {
  late_night: "Late night",
  dawn: "Dawn",
  morning: "Morning",
  brunch: "Mid-morning",
  lunch: "Midday",
  afternoon: "Afternoon",
  evening: "Evening",
  night: "Night",
};

const INV_LOG_12 = 1 / Math.log(12);
const INV_LOG_10 = 1 / Math.log(10);
const INV_LOG_91 = 1 / Math.log(91);
const INV_LOG_30 = 1 / Math.log(30);
const INV_LOG_200 = 1 / Math.log(200);

interface PreparedBatchContext {
  readonly time: LocalTimeDecomposition;
  readonly daypartLabel: string;
  readonly globalPrior: number;
  readonly logitGlobalPrior: number;
  readonly platformPrior: number;
  readonly logitPlatformPrior: number;
  readonly daypartPrior: number;
  readonly logitDaypartPrior: number;
  readonly globalCompletion: number;
  readonly prevArtist: string | null;
  readonly prevAlbum: string | null;
  readonly baseSkipDot: number;
  readonly baseSuggestDot: number;
  readonly baseShuffleDot: number;
  readonly preSilenceProximity: number;
  readonly denomAllPlays: number;
  readonly denomPreSilencePlays: number;
}

function prepareBatchScoringContext(
  model: PlaybackMlSuite,
  context: SkipModelContext,
  skipQueueLength: number,
): PreparedBatchContext {
  const time = decomposeLocalTime(context.nowMs, context.tzOffsetMin);
  const daypartLabel = DAYPART_LABELS[time.daypart];
  const globalPrior = smoothedRate(model.totalSkips, model.totalEvents, 0.28, 6);
  const logitGlobalPrior = logit(globalPrior);
  const platformCounter = model.platformStats[context.platform];
  const platformPrior = smoothedRate(platformCounter.skips, platformCounter.plays, globalPrior, 4);
  const logitPlatformPrior = logit(platformPrior);
  const daypartCounter = model.daypartStats[time.daypart];
  const localDaypartPlays = Math.max(0, daypartCounter.plays - daypartCounter.priorPlays);
  const daypartPrior = smoothedRate(daypartCounter.skips, localDaypartPlays, globalPrior, 4);
  const logitDaypartPrior = logit(daypartPrior);
  const globalCompletion = smoothedMean(model.totalCompleted, model.totalEvents, 0.72, 6);
  const prevArtist = context.previousArtist ? normalizeKey(context.previousArtist) : null;
  const prevAlbum = context.previousAlbum ? normalizeKey(context.previousAlbum) : null;

  const queueSizeLog = Math.min(1, Math.log1p(Math.max(0, skipQueueLength)) * INV_LOG_200);
  const streakNorm = Math.min(1, Math.max(0, context.sessionSkipStreak ?? 0) / 5);
  const sessionTrackNorm = Math.min(1, Math.max(0, context.sessionTrackIndex ?? 0) / 25);
  const platIdx = PLATFORMS.indexOf(context.platform);
  const dpIdx = DAYPARTS.indexOf(time.daypart);
  const hourAngle = (time.hourFloat / 24) * TWO_PI;
  const hourSin = Math.sin(hourAngle);
  const hourCos = Math.cos(hourAngle);
  const dowAngle = (time.dayOfWeek / 7) * TWO_PI;
  const dowSin = Math.sin(dowAngle);
  const dowCos = Math.cos(dowAngle);
  const domAngle = ((time.dayOfMonth - 1) / 31) * TWO_PI;
  const domSin = Math.sin(domAngle);
  const domCos = Math.cos(domAngle);
  const yearAngle = time.yearProgress * TWO_PI;
  const yearSin = Math.sin(yearAngle);
  const yearCos = Math.cos(yearAngle);
  const isWeekendNum = time.isWeekend ? 1 : 0;
  const halfYearNum = time.halfYear === 1 ? 1 : -1;

  const wSkip = model.weights;
  let baseSkipDot =
    model.skipBias +
    wSkip[10]! * queueSizeLog +
    wSkip[15]! * streakNorm +
    wSkip[16]! * sessionTrackNorm +
    wSkip[33]! * hourSin +
    wSkip[34]! * hourCos +
    wSkip[35]! * dowSin +
    wSkip[36]! * dowCos +
    wSkip[37]! * isWeekendNum +
    wSkip[38]! * domSin +
    wSkip[39]! * domCos +
    wSkip[40 + (time.quarter - 1)]! +
    wSkip[44]! * halfYearNum +
    wSkip[45]! * yearSin +
    wSkip[46]! * yearCos;
  if (platIdx >= 0) baseSkipDot += wSkip[22 + platIdx]!;
  if (dpIdx >= 0) baseSkipDot += wSkip[25 + dpIdx]!;

  const wSug = model.suggestionWeights;
  const wShuf = model.shuffleWeights;
  let baseSuggestDot =
    model.suggestionBias +
    wSug[10]! * streakNorm +
    wSug[11]! * sessionTrackNorm +
    wSug[27]! * isWeekendNum +
    wSug[28]! * hourSin +
    wSug[29]! * hourCos +
    wSug[30]! * yearSin +
    wSug[31]! * yearCos;
  let baseShuffleDot =
    model.shuffleBias +
    wShuf[10]! * streakNorm +
    wShuf[11]! * sessionTrackNorm +
    wShuf[27]! * isWeekendNum +
    wShuf[28]! * hourSin +
    wShuf[29]! * hourCos +
    wShuf[30]! * yearSin +
    wShuf[31]! * yearCos;
  if (platIdx >= 0) {
    baseSuggestDot += wSug[16 + platIdx]!;
    baseShuffleDot += wShuf[16 + platIdx]!;
  }
  if (dpIdx >= 0) {
    baseSuggestDot += wSug[19 + dpIdx]!;
    baseShuffleDot += wShuf[19 + dpIdx]!;
  }

  const preSilenceProximity = computePreSilenceProximity(
    model.silenceOnsetByHour,
    model.silenceGapWeight,
    time.hourFloat,
  );
  const denomAllPlays = Math.max(1, model.totalEvents + model.priorsTotalPlays);
  const denomPreSilencePlays = Math.max(0, model.totalPreSilencePlays);

  return {
    time,
    daypartLabel,
    globalPrior,
    logitGlobalPrior,
    platformPrior,
    logitPlatformPrior,
    daypartPrior,
    logitDaypartPrior,
    globalCompletion,
    prevArtist,
    prevAlbum,
    baseSkipDot,
    baseSuggestDot,
    baseShuffleDot,
    preSilenceProximity,
    denomAllPlays,
    denomPreSilencePlays,
  };
}

interface ArtistScoringTerms {
  readonly artistCompletion: number;
  readonly sameArtistNum: number;
  readonly logitArtistRate: number;
  readonly logitArtistPlatRate: number;
  readonly artistPre: number;
  readonly artistPreSignal: number;
  readonly localArtistPlays: number;
}

interface AlbumScoringTerms {
  readonly albumCompletion: number;
  readonly sameAlbumNum: number;
  readonly logitAlbumRate: number;
}

function computeArtistScoringTerms(
  as: EntityStats | undefined,
  artistKey: string,
  globalPrior: number,
  platformPrior: number,
  globalCompletion: number,
  platform: PlaybackPlatform,
  prevArtist: string | null,
  preSilenceProximity: number,
  denomPreSilencePlays: number,
  basePreRate: number,
): ArtistScoringTerms {
  const artistRate = as ? smoothedRate(as.skips, as.plays, globalPrior, 4) : globalPrior;
  const artistPlatCounter = as?.platformStats?.[platform];
  const artistPlatRate = artistPlatCounter
    ? smoothedRate(artistPlatCounter.skips, artistPlatCounter.plays, platformPrior, 3)
    : as
      ? smoothedRate(0, 0, platformPrior, 3)
      : platformPrior;
  const artistCompletion = as
    ? smoothedMean(as.completionSum, as.plays, globalCompletion, 4)
    : globalCompletion;
  const sameArtistNum = prevArtist !== null && prevArtist === artistKey ? 1 : 0;
  const artistPre = as?.preSilencePlays ?? 0;
  const localArtistPlays = as ? Math.max(0, as.plays - as.priorPlays) : 0;
  let artistPreSignal = 0;
  if (preSilenceProximity > 0.05 && denomPreSilencePlays >= 5 && artistPre > 0) {
    const artistRatio =
      (artistPre + 1.5 * basePreRate) / (((as?.plays ?? 0) + 6) * basePreRate + 1.5);
    artistPreSignal = Math.min(1, Math.log1p(Math.max(0, artistRatio - 0.9)) / Math.log(4));
  }
  return {
    artistCompletion,
    sameArtistNum,
    logitArtistRate: logit(artistRate),
    logitArtistPlatRate: logit(artistPlatRate),
    artistPre,
    artistPreSignal,
    localArtistPlays,
  };
}

function computeAlbumScoringTerms(
  als: EntityStats | undefined,
  albumKey: string,
  globalPrior: number,
  globalCompletion: number,
  prevAlbum: string | null,
): AlbumScoringTerms {
  const albumRate = als ? smoothedRate(als.skips, als.plays, globalPrior, 4) : globalPrior;
  const albumCompletion = als
    ? smoothedMean(als.completionSum, als.plays, globalCompletion, 4)
    : globalCompletion;
  const sameAlbumNum = prevAlbum !== null && prevAlbum === albumKey ? 1 : 0;
  return {
    albumCompletion,
    sameAlbumNum,
    logitAlbumRate: logit(albumRate),
  };
}

interface CachedArtistScoringTerms {
  readonly generation: number;
  readonly terms: ArtistScoringTerms;
}

interface CachedAlbumScoringTerms {
  readonly generation: number;
  readonly terms: AlbumScoringTerms;
}

interface ScoringTermCaches {
  readonly artistTermsByIndex: Array<CachedArtistScoringTerms | undefined>;
  readonly albumTermsByIndex: Array<CachedAlbumScoringTerms | undefined>;
  readonly defaultArtistTerms: ArtistScoringTerms;
  readonly defaultArtistTermsSame: ArtistScoringTerms;
  readonly defaultAlbumTerms: AlbumScoringTerms;
  readonly defaultAlbumTermsSame: AlbumScoringTerms;
  readonly trackStatsLookup: Record<string, TrackStats>;
  readonly globalCompletionMinusHalf: number;
  readonly preSilenceActive: boolean;
}

function createScoringTermCaches(
  model: PlaybackMlSuite,
  prep: PreparedBatchContext,
): ScoringTermCaches {
  const defaultArtistTerms: ArtistScoringTerms = {
    artistCompletion: prep.globalCompletion,
    sameArtistNum: 0,
    logitArtistRate: prep.logitGlobalPrior,
    logitArtistPlatRate: prep.logitPlatformPrior,
    artistPre: 0,
    artistPreSignal: 0,
    localArtistPlays: 0,
  };
  const defaultAlbumTerms: AlbumScoringTerms = {
    albumCompletion: prep.globalCompletion,
    sameAlbumNum: 0,
    logitAlbumRate: prep.logitGlobalPrior,
  };
  return {
    artistTermsByIndex: [],
    albumTermsByIndex: [],
    defaultArtistTerms,
    defaultArtistTermsSame: { ...defaultArtistTerms, sameArtistNum: 1 },
    defaultAlbumTerms,
    defaultAlbumTermsSame: { ...defaultAlbumTerms, sameAlbumNum: 1 },
    trackStatsLookup: getTrackStatsLookup(model.trackStats),
    globalCompletionMinusHalf: prep.globalCompletion - 0.5,
    preSilenceActive: prep.preSilenceProximity > 0.05 && prep.denomPreSilencePlays >= 5,
  };
}

interface SuggestionScoreScratch {
  artistKey: string;
  score: number;
  suggestionScore: number;
  shuffleScore: number;
  skipProbability: number;
  inactivityDaysRaw: number;
  isFavorite: boolean;
  favoriteComfort: number;
  preSilenceLift: number;
  decayedMomentum: number;
  audioMuseAffinity: number;
  localArtistPlays: number;
  ts: TrackStats | undefined;
}

function createSuggestionScoreScratch(): SuggestionScoreScratch {
  return {
    artistKey: "",
    score: 0,
    suggestionScore: 0,
    shuffleScore: 0,
    skipProbability: 0,
    inactivityDaysRaw: 0,
    isFavorite: false,
    favoriteComfort: 0,
    preSilenceLift: 0,
    decayedMomentum: 0,
    audioMuseAffinity: 0,
    localArtistPlays: 0,
    ts: undefined,
  };
}

function evaluateTrackSuggestionScore(
  model: PlaybackMlSuite,
  prep: PreparedBatchContext,
  basePreRate: number,
  caches: ScoringTermCaches,
  platform: PlaybackPlatform,
  nowMs: number,
  favoriteIds: ReadonlySet<TrackId> | undefined,
  favoriteAddedAtMap: ReadonlyMap<TrackId, number> | undefined,
  tasteAffinities: ReadonlyMap<string, number> | undefined,
  track: SkipTrackFeatureInput,
  audioMuseAffinityOverride: number | undefined,
  out: SuggestionScoreScratch,
): number {
  const { time, globalPrior, logitGlobalPrior, platformPrior, logitPlatformPrior } = prep;
  const { daypartPrior, logitDaypartPrior, globalCompletion } = prep;
  const { preSilenceProximity, denomPreSilencePlays } = prep;
  const wSkip = model.weights;
  const wSug = model.suggestionWeights;
  const wShuf = model.shuffleWeights;

  const trackKey = String(track.id);
  const { artistKey, albumKey, artistIndex, albumIndex } = normalizedTrackKeys(track);
  const artistGeneration = artistIndexInterner.generation;
  const albumGeneration = albumIndexInterner.generation;
  const isFavorite = track.isFavorite ?? favoriteIds?.has(track.id) ?? false;
  let favoriteComfort = 0;
  if (isFavorite) {
    const favAddedAt = track.favoriteAddedAtMs ?? favoriteAddedAtMap?.get(track.id);
    favoriteComfort = computeFavoriteComfortSignal(true, favAddedAt, nowMs);
  }
  const audioMuseAffinity =
    audioMuseAffinityOverride ?? track.audioMuseAffinity ?? tasteAffinities?.get(trackKey) ?? 0;

  const ts = caches.trackStatsLookup[trackKey] as TrackStats | undefined;
  let artistTermsEntry = caches.artistTermsByIndex[artistIndex];
  if (artistTermsEntry === undefined || artistTermsEntry.generation !== artistGeneration) {
    const as = model.artistStats.get(artistKey);
    artistTermsEntry = {
      generation: artistGeneration,
      terms:
        as === undefined
          ? prep.prevArtist !== null && prep.prevArtist === artistKey
            ? caches.defaultArtistTermsSame
            : caches.defaultArtistTerms
          : computeArtistScoringTerms(
              as,
              artistKey,
              prep.globalPrior,
              prep.platformPrior,
              prep.globalCompletion,
              platform,
              prep.prevArtist,
              prep.preSilenceProximity,
              prep.denomPreSilencePlays,
              basePreRate,
            ),
    };
    caches.artistTermsByIndex[artistIndex] = artistTermsEntry;
  }
  const artistTerms = artistTermsEntry.terms;
  let albumTermsEntry = caches.albumTermsByIndex[albumIndex];
  if (albumTermsEntry === undefined || albumTermsEntry.generation !== albumGeneration) {
    const als = model.albumStats.get(albumKey);
    albumTermsEntry = {
      generation: albumGeneration,
      terms:
        als === undefined
          ? prep.prevAlbum !== null && prep.prevAlbum === albumKey
            ? caches.defaultAlbumTermsSame
            : caches.defaultAlbumTerms
          : computeAlbumScoringTerms(
              als,
              albumKey,
              prep.globalPrior,
              prep.globalCompletion,
              prep.prevAlbum,
            ),
    };
    caches.albumTermsByIndex[albumIndex] = albumTermsEntry;
  }
  const albumTerms = albumTermsEntry.terms;
  const artistCompletion = artistTerms.artistCompletion;
  const albumCompletion = albumTerms.albumCompletion;
  const sameArtistNum = artistTerms.sameArtistNum;
  const sameAlbumNum = albumTerms.sameAlbumNum;
  const durNorm = Math.min(1, Math.log1p(Math.max(0, track.durationMs) / 60_000) * INV_LOG_12);
  const clampedAffinity = Math.max(-1, Math.min(1, audioMuseAffinity));

  if (ts === undefined) {
    const cUnstat = caches.globalCompletionMinusHalf;
    const c1 = artistCompletion - 0.5;
    const c2 = albumCompletion - 0.5;
    const skipDot =
      prep.baseSkipDot +
      wSkip[4]! * (artistTerms.logitArtistRate - logitGlobalPrior) +
      wSkip[5]! * (artistTerms.logitArtistPlatRate - logitPlatformPrior) +
      wSkip[6]! * (albumTerms.logitAlbumRate - logitGlobalPrior) +
      wSkip[17]! * sameArtistNum +
      wSkip[18]! * sameAlbumNum +
      wSkip[19]! * favoriteComfort +
      wSkip[20]! * durNorm +
      wSkip[21]! * clampedAffinity;
    const baseSkipProbability = sigmoid(skipDot);
    const skipProbability = Math.min(0.98, baseSkipProbability);
    const sugDot =
      prep.baseSuggestDot +
      wSug[0]! * cUnstat +
      wSug[1]! * c1 +
      wSug[2]! * c2 +
      wSug[3]! * cUnstat +
      wSug[4]! * cUnstat +
      wSug[6]! * favoriteComfort +
      wSug[12]! * sameArtistNum +
      wSug[13]! * sameAlbumNum +
      wSug[14]! * durNorm +
      wSug[15]! * clampedAffinity;
    const shufDot =
      prep.baseShuffleDot +
      wShuf[0]! * cUnstat +
      wShuf[1]! * c1 +
      wShuf[2]! * c2 +
      wShuf[3]! * cUnstat +
      wShuf[4]! * cUnstat +
      wShuf[6]! * favoriteComfort +
      wShuf[12]! * sameArtistNum +
      wShuf[13]! * sameAlbumNum +
      wShuf[14]! * durNorm +
      wShuf[15]! * clampedAffinity;
    const suggestionScore = sigmoid(sugDot);
    const shuffleScore = sigmoid(shufDot);
    const explorationBonus = 0.14;
    let preSilenceLift = 0;
    if (caches.preSilenceActive && artistTerms.artistPre > 0) {
      preSilenceLift = Math.max(0, artistTerms.artistPreSignal * 0.65);
    }
    const preSilenceBoost = 0.14 * preSilenceProximity * preSilenceLift;
    const comfortFloorBoost = 0.07 * favoriteComfort;
    const combined =
      suggestionScore * 0.44 +
      shuffleScore * 0.2 +
      (1 - skipProbability) * 0.2 +
      explorationBonus * 0.25 +
      audioMuseAffinity * 0.14 +
      comfortFloorBoost +
      preSilenceBoost;
    const score = Math.max(0, Math.min(1, combined));

    out.artistKey = artistKey;
    out.score = score;
    out.suggestionScore = suggestionScore;
    out.shuffleScore = shuffleScore;
    out.skipProbability = skipProbability;
    out.inactivityDaysRaw = 0;
    out.isFavorite = isFavorite;
    out.favoriteComfort = favoriteComfort;
    out.preSilenceLift = preSilenceLift;
    out.decayedMomentum = 0;
    out.audioMuseAffinity = audioMuseAffinity;
    out.localArtistPlays = artistTerms.localArtistPlays;
    out.ts = undefined;
    return score;
  }

  const inactivityGapMs =
    ts && ts.lastPlayedAtMs > 0 && nowMs > ts.lastPlayedAtMs ? nowMs - ts.lastPlayedAtMs : 0;
  const hoursSinceLastPlay =
    ts && ts.lastPlayedAtMs > 0 && nowMs >= ts.lastPlayedAtMs
      ? (nowMs - ts.lastPlayedAtMs) / MS_PER_HOUR
      : Infinity;

  const trackRate = ts ? smoothedRate(ts.dislikeSkips, ts.plays, globalPrior, 3) : globalPrior;
  const trackPlatCounter = ts?.platformStats?.[platform];
  const trackPlatRate = trackPlatCounter
    ? smoothedRate(trackPlatCounter.skips, trackPlatCounter.plays, platformPrior, 2)
    : ts
      ? smoothedRate(0, 0, platformPrior, 2)
      : platformPrior;
  const trackDaypartCounter = ts?.daypartStats?.[time.daypart];
  const localTrackDpPlays = trackDaypartCounter
    ? Math.max(0, trackDaypartCounter.plays - trackDaypartCounter.priorPlays)
    : 0;
  const trackDaypartRate = trackDaypartCounter
    ? smoothedRate(trackDaypartCounter.skips, localTrackDpPlays, daypartPrior, 2)
    : ts
      ? smoothedRate(0, 0, daypartPrior, 2)
      : daypartPrior;

  const manualRecurrence = ts ? Math.min(1, Math.log1p(ts.manualPlays) * INV_LOG_12) : 0;
  const autoSkipDelta = ts && ts.autoPlays > 0 ? ts.autoSkips / ts.autoPlays - globalPrior : 0;
  const dormancyLog = Math.min(
    1,
    Math.log1p(Math.max(0, inactivityGapMs) / MS_PER_DAY) * INV_LOG_91,
  );
  const volDelta = ts && ts.volSamples > 0 ? ts.volDeltaSum / ts.volSamples : 0;
  const volOpening = ts && ts.volSamples > 0 ? ts.volOpeningSum / ts.volSamples : 0;
  const volClimax = ts && ts.volSamples > 0 ? ts.volClimaxSum / ts.volSamples : 0;
  const volFluct = ts && ts.volSamples > 0 ? ts.volFluctSum / ts.volSamples : 0;
  const clampedVolDelta = Math.max(-1, Math.min(1, volDelta * 2.5));
  const clampedVolClimax = Math.max(-1, Math.min(1, volClimax * 2.5));
  const playsNorm = ts ? Math.min(1, Math.log1p(ts.plays) * INV_LOG_30) : 0;

  const skipDot =
    prep.baseSkipDot +
    wSkip[1]! * (logit(trackRate) - logitGlobalPrior) +
    wSkip[2]! * (logit(trackPlatRate) - logitPlatformPrior) +
    wSkip[3]! * (logit(trackDaypartRate) - logitDaypartPrior) +
    wSkip[4]! * (artistTerms.logitArtistRate - logitGlobalPrior) +
    wSkip[5]! * (artistTerms.logitArtistPlatRate - logitPlatformPrior) +
    wSkip[6]! * (albumTerms.logitAlbumRate - logitGlobalPrior) +
    wSkip[7]! * manualRecurrence +
    wSkip[8]! * Math.max(-1, Math.min(1, autoSkipDelta)) +
    wSkip[9]! * dormancyLog +
    wSkip[11]! * clampedVolDelta +
    wSkip[12]! * Math.max(-1, Math.min(1, volOpening * 2.5)) +
    wSkip[13]! * clampedVolClimax +
    wSkip[14]! * Math.min(1, Math.max(0, volFluct * 2)) +
    wSkip[17]! * sameArtistNum +
    wSkip[18]! * sameAlbumNum +
    wSkip[19]! * favoriteComfort +
    wSkip[20]! * durNorm +
    wSkip[21]! * clampedAffinity +
    wSkip[47]! * playsNorm;
  const baseSkipProbability = sigmoid(skipDot);
  const fatigueCooldown = computeFatigueCooldownPenalty(ts, nowMs);
  const skipProbability = Math.min(
    0.98,
    baseSkipProbability + (1 - baseSkipProbability) * 0.65 * fatigueCooldown,
  );

  const trackCompletion = ts
    ? smoothedMean(ts.completionSum, ts.plays, globalCompletion, 3)
    : globalCompletion;
  const trackPlatKeep = trackPlatCounter
    ? 1 - smoothedRate(trackPlatCounter.skips, trackPlatCounter.plays, 1 - globalCompletion, 2)
    : ts
      ? 1 - smoothedRate(0, 0, 1 - globalCompletion, 2)
      : globalCompletion;
  const trackDpKeep = trackDaypartCounter
    ? 1 -
      smoothedRate(trackDaypartCounter.skips, trackDaypartCounter.plays, 1 - globalCompletion, 2)
    : ts
      ? 1 - smoothedRate(0, 0, 1 - globalCompletion, 2)
      : globalCompletion;
  const manualAffinity = ts ? Math.min(1, Math.log1p(ts.manualPlays) * INV_LOG_10) : 0;

  const c0 = trackCompletion - 0.5;
  const c1 = artistCompletion - 0.5;
  const c2 = albumCompletion - 0.5;
  const c3 = trackPlatKeep - 0.5;
  const c4 = trackDpKeep - 0.5;

  const sugDot =
    prep.baseSuggestDot +
    wSug[0]! * c0 +
    wSug[1]! * c1 +
    wSug[2]! * c2 +
    wSug[3]! * c3 +
    wSug[4]! * c4 +
    wSug[5]! * manualAffinity +
    wSug[6]! * favoriteComfort +
    wSug[7]! * clampedVolDelta +
    wSug[8]! * clampedVolClimax +
    wSug[9]! * dormancyLog +
    wSug[12]! * sameArtistNum +
    wSug[13]! * sameAlbumNum +
    wSug[14]! * durNorm +
    wSug[15]! * clampedAffinity;
  const shufDot =
    prep.baseShuffleDot +
    wShuf[0]! * c0 +
    wShuf[1]! * c1 +
    wShuf[2]! * c2 +
    wShuf[3]! * c3 +
    wShuf[4]! * c4 +
    wShuf[5]! * manualAffinity +
    wShuf[6]! * favoriteComfort +
    wShuf[7]! * clampedVolDelta +
    wShuf[8]! * clampedVolClimax +
    wShuf[9]! * dormancyLog +
    wShuf[12]! * sameArtistNum +
    wShuf[13]! * sameAlbumNum +
    wShuf[14]! * durNorm +
    wShuf[15]! * clampedAffinity;

  const suggestionScore = sigmoid(sugDot);
  const shuffleScore = sigmoid(shufDot);
  const explorationBonus = Math.min(0.14, 0.14 / Math.sqrt(1 + (ts?.plays ?? 0)));

  // Passive Interaction Budget: <4h recency guard, 36h exposure saturation,
  // 30d EWMA momentum, natural 1-14d return sweet spot, attenuated Heart floor,
  // and personal silence-gap pre-silence taste boost.
  const decayedExposure =
    ts && Number.isFinite(hoursSinceLastPlay)
      ? ts.recentExposure * Math.exp(-hoursSinceLastPlay / EXPOSURE_TAU_HOURS)
      : 0;
  const decayedMomentum =
    ts && Number.isFinite(hoursSinceLastPlay)
      ? ts.recentMomentum * Math.exp(-hoursSinceLastPlay / MOMENTUM_TAU_HOURS)
      : 0;
  const recencyPenalty = hoursSinceLastPlay < 4 ? 0.24 * Math.exp(-hoursSinceLastPlay / 1.5) : 0;
  const exposurePenalty =
    decayedExposure > 1 ? 0.11 * (1 - Math.exp(-(decayedExposure - 1) / 3)) : 0;
  const fatiguePenalty = 0.28 * fatigueCooldown;
  const momentumBoost =
    decayedMomentum > 0 ? 0.12 * Math.min(1, Math.log1p(decayedMomentum) * INV_LOG_12) : 0;

  const inactivityDaysRaw = inactivityGapMs / MS_PER_DAY;
  const returnSweetSpot =
    inactivityDaysRaw >= 0.5 && inactivityDaysRaw <= 45
      ? 0.06 * Math.exp(-Math.pow((Math.log(inactivityDaysRaw) - Math.log(4)) / 1.15, 2))
      : 0;
  const effectiveFavComfort = favoriteComfort * (1 - 0.85 * fatigueCooldown);
  const comfortFloorBoost = 0.07 * effectiveFavComfort;

  let preSilenceLift = 0;
  if (preSilenceProximity > 0.05 && denomPreSilencePlays >= 5) {
    const trackPre = ts?.preSilencePlays ?? 0;
    const artistPre = artistTerms.artistPre;
    if (trackPre > 0 || artistPre > 0) {
      const trackRatio =
        trackPre > 0
          ? (trackPre + 0.5 * basePreRate) / (((ts?.plays ?? 0) + 2) * basePreRate + 0.5)
          : 0;
      const trackSignal =
        trackPre > 0 ? Math.min(1, Math.log1p(Math.max(0, trackRatio - 0.8)) / Math.log(4)) : 0;
      preSilenceLift = Math.max(trackSignal, artistTerms.artistPreSignal * 0.65);
    }
  }
  const preSilenceBoost = 0.14 * preSilenceProximity * preSilenceLift;

  const combined =
    suggestionScore * 0.44 +
    shuffleScore * 0.2 +
    (1 - skipProbability) * 0.2 +
    explorationBonus * 0.25 +
    audioMuseAffinity * 0.14 +
    momentumBoost +
    returnSweetSpot +
    comfortFloorBoost +
    preSilenceBoost -
    recencyPenalty -
    exposurePenalty -
    fatiguePenalty;
  const score = Math.max(0, Math.min(1, combined));

  out.artistKey = artistKey;
  out.score = score;
  out.suggestionScore = suggestionScore;
  out.shuffleScore = shuffleScore;
  out.skipProbability = skipProbability;
  out.inactivityDaysRaw = inactivityDaysRaw;
  out.isFavorite = isFavorite;
  out.favoriteComfort = favoriteComfort;
  out.preSilenceLift = preSilenceLift;
  out.decayedMomentum = decayedMomentum;
  out.audioMuseAffinity = audioMuseAffinity;
  out.localArtistPlays = artistTerms.localArtistPlays;
  out.ts = ts;
  return score;
}

/**
 * Generates contextual, explainable track suggestions 100% offline on-device
 * using the Context Suggester + Shuffle Ranker + Skip Predictor models.
 */
export function suggestTracksForContext<T extends SkipTrackFeatureInput>(
  model: PlaybackMlSuite,
  tracks: ReadonlyArray<T>,
  context: SkipModelContext,
  options?: {
    readonly limit?: number;
    readonly excludeTrackIds?: ReadonlySet<TrackId>;
    readonly maxPerArtist?: number;
  },
): Array<TrackSuggestion<T>> {
  const limit = Math.max(1, Math.min(50, options?.limit ?? 8));
  const maxPerArtist = Math.max(1, options?.maxPerArtist ?? 2);
  const prep = prepareBatchScoringContext(model, context, context.queueLength ?? 0);
  const { time, daypartLabel } = prep;
  const exclude = options?.excludeTrackIds;
  const favoriteIds = context.favoriteIds;
  const favoriteAddedAtMap = context.favoriteAddedAtMs;
  const tasteAffinities = context.tasteAffinities;
  const platform = context.platform;
  const nowMs = context.nowMs;
  const modelBaseEvidence = model.totalEvents * 0.05 + (model.federatedRound > 0 ? 1.5 : 0);
  const { preSilenceProximity, denomAllPlays, denomPreSilencePlays } = prep;
  const basePreRate = denomPreSilencePlays / denomAllPlays;
  const caches = createScoringTermCaches(model, prep);
  const scratch = createSuggestionScoreScratch();

  // Keep a small sorted candidate pool (with artist-diversity headroom) to avoid
  // sorting or constructing reason arrays for thousands of rejected tracks.
  const poolLimit = Math.min(tracks.length, Math.max(limit * 8, limit + maxPerArtist * 6));
  const candidates: Array<{
    readonly track: T;
    readonly artistKey: string;
    readonly score: number;
    readonly suggestionScore: number;
    readonly shuffleScore: number;
    readonly skipProbability: number;
    readonly confidence: number;
    readonly inactivityDays: number;
    readonly isFavorite: boolean;
    readonly favoriteComfort: number;
    readonly preSilenceLift: number;
    readonly decayedMomentum: number;
    readonly audioMuseAffinity: number;
    readonly ts: TrackStats | undefined;
  }> = [];
  let minPoolScore = -Infinity;

  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    if (exclude?.has(track.id)) continue;
    const score = evaluateTrackSuggestionScore(
      model,
      prep,
      basePreRate,
      caches,
      platform,
      nowMs,
      favoriteIds,
      favoriteAddedAtMap,
      tasteAffinities,
      track,
      undefined,
      scratch,
    );

    if (candidates.length >= poolLimit && score < minPoolScore) {
      continue;
    }

    const ts = scratch.ts;
    const localTrackPlays = ts ? Math.max(0, ts.plays - ts.priorPlays) : 0;
    const evidence = localTrackPlays * 2 + scratch.localArtistPlays * 0.5 + modelBaseEvidence;
    candidates.push({
      track,
      artistKey: scratch.artistKey,
      score,
      suggestionScore: scratch.suggestionScore,
      shuffleScore: scratch.shuffleScore,
      skipProbability: scratch.skipProbability,
      confidence: Math.min(1, evidence / 12),
      inactivityDays: Math.round(scratch.inactivityDaysRaw * 10) / 10,
      isFavorite: scratch.isFavorite,
      favoriteComfort: scratch.favoriteComfort,
      preSilenceLift: scratch.preSilenceLift,
      decayedMomentum: scratch.decayedMomentum,
      audioMuseAffinity: scratch.audioMuseAffinity,
      ts,
    });

    if (candidates.length >= poolLimit * 2) {
      candidates.sort((a, b) => b.score - a.score || (a.track.id < b.track.id ? -1 : 1));
      const trimmed: typeof candidates = [];
      const seenArtists = new Map<string, number>();
      for (const item of candidates) {
        const c = seenArtists.get(item.artistKey) ?? 0;
        if (c >= maxPerArtist) continue;
        seenArtists.set(item.artistKey, c + 1);
        trimmed.push(item);
        if (trimmed.length >= poolLimit) break;
      }
      candidates.length = 0;
      for (const item of trimmed) candidates.push(item);
      if (candidates.length >= poolLimit) {
        minPoolScore = candidates[poolLimit - 1]!.score;
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score || (a.track.id < b.track.id ? -1 : 1));

  // Enforce gentle artist diversity across top suggestions and format reasons only for picked rows.
  const picked: Array<TrackSuggestion<T>> = [];
  const artistCounts = new Map<string, number>();
  for (const item of candidates) {
    if (picked.length >= limit) break;
    const count = artistCounts.get(item.artistKey) ?? 0;
    if (count >= maxPerArtist) continue;
    artistCounts.set(item.artistKey, count + 1);

    const ts = item.ts;
    const dpStat = ts?.daypartStats?.[time.daypart];
    const strongDaypartFit =
      dpStat !== undefined && dpStat.plays >= 2 && dpStat.skips / dpStat.plays <= 0.25;
    const reasons: Array<string> = [];
    let tag = `${daypartLabel} fit`;

    if (preSilenceProximity >= 0.4 && item.preSilenceLift >= 0.35) {
      tag = "Before you wind down";
      reasons.push("Often played before your daily break");
    } else if (item.audioMuseAffinity >= 0.45) {
      tag = "Matches vibe";
      reasons.push("Matches sonic profile");
    } else if (item.isFavorite && item.favoriteComfort >= 0.82) {
      tag = "Fresh favorite";
      reasons.push("Recently favorited");
    } else if (item.decayedMomentum >= 2.5) {
      tag = "In heavy rotation";
      reasons.push("Played often recently");
    } else if (strongDaypartFit) {
      tag = `${daypartLabel} fit`;
      reasons.push(`Strong completion during ${daypartLabel.toLowerCase()}`);
    } else if ((ts?.manualPlays ?? 0) >= 2) {
      tag = "Frequent replay";
      reasons.push(`Replayed manually ${ts?.manualPlays ?? 0}x`);
    } else if (item.inactivityDays >= 14 && item.skipProbability < 0.35) {
      tag = "Rediscovery";
      reasons.push(`Unplayed for ${Math.round(item.inactivityDays)}d`);
    } else if (ts && ts.completed >= 2 && ts.dislikeSkips === 0) {
      tag = "High completion";
      reasons.push(`Finished ${ts.completed}/${ts.plays} plays`);
    } else if (item.isFavorite) {
      tag = "Favorite pick";
      reasons.push("Saved favorite");
    } else if ((ts?.plays ?? 0) === 0) {
      tag = "Fresh spin";
      reasons.push("Exploration pick");
    }

    if (item.skipProbability <= 0.2) {
      reasons.push("Low skip risk");
    }

    picked.push({
      track: item.track,
      score: item.score,
      suggestionScore: item.suggestionScore,
      shuffleScore: item.shuffleScore,
      skipProbability: item.skipProbability,
      confidence: item.confidence,
      tag,
      reasons,
    });
  }
  return picked;
}

/**
 * Reranks Sonic Radio / AudioMuse candidates on-device using all 3 models
 * while preserving the seed's sonic similarity order as a prior.
 */
export function rerankRadioCandidates<T extends SkipTrackFeatureInput>(
  model: PlaybackMlSuite,
  seedTrack: SkipTrackFeatureInput,
  candidates: ReadonlyArray<T>,
  context: SkipModelContext,
): Array<T> {
  if (candidates.length <= 1) return [...candidates];
  const radioContext: SkipModelContext = {
    ...context,
    previousArtist: seedTrack.artist,
    previousAlbum: `${seedTrack.artist}\0${seedTrack.album}`,
  };
  const prep = prepareBatchScoringContext(model, radioContext, radioContext.queueLength ?? 0);
  const basePreRate = prep.denomPreSilencePlays / prep.denomAllPlays;
  const caches = createScoringTermCaches(model, prep);
  const scratch = createSuggestionScoreScratch();
  const denom = Math.max(1, candidates.length);
  const platform = radioContext.platform;
  const nowMs = radioContext.nowMs;
  const favoriteIds = radioContext.favoriteIds;
  const favoriteAddedAtMap = radioContext.favoriteAddedAtMs;
  const tasteAffinities = radioContext.tasteAffinities;

  const scored = candidates.map((track, idx) => {
    // Earlier AudioMuse results have higher sonic similarity.
    const sonicPrior = Math.max(0.15, 1 - idx / denom);
    const mlScore = evaluateTrackSuggestionScore(
      model,
      prep,
      basePreRate,
      caches,
      platform,
      nowMs,
      favoriteIds,
      favoriteAddedAtMap,
      tasteAffinities,
      track,
      Math.max(track.audioMuseAffinity ?? 0, sonicPrior),
      scratch,
    );
    return {
      track,
      blended: sonicPrior * 0.45 + mlScore * 0.55,
    };
  });
  scored.sort((a, b) => b.blended - a.blended);
  return scored.map((entry) => entry.track);
}

/**
 * Fast score-vector API aligned to the input `tracks` array. Prefer this over
 * `scoreTracksForSmartShuffle` when feeding shuffle directly to avoid building
 * three string-keyed Maps over the full catalog.
 */
export interface ShuffleScoreVectors {
  readonly skipScores: Float64Array;
  readonly shuffleScores: Float64Array;
  readonly tasteBoosts: Float64Array;
  /** Exact input track array these vectors align to by index. */
  readonly sourceTracks: ReadonlyArray<unknown>;
  readonly trackCount: number;
}

/**
 * Scores tracks for Smart Shuffle using both the Shuffle Ranker (completion/flow +
 * UCB exploration) and Skip Predictor (skip avoidance) models.
 */
export function scoreTracksForShuffleVectors<T extends SkipTrackFeatureInput>(
  model: PlaybackMlSuite,
  tracks: ReadonlyArray<T>,
  context: SkipModelContext,
): ShuffleScoreVectors {
  const trackCount = tracks.length;
  const sourceTracks = tracks as ReadonlyArray<unknown>;
  if (
    model.totalEvents === 0 &&
    model.federatedRound === 0 &&
    model.priorsTotalPlays === 0 &&
    model.trackStats.size === 0 &&
    (!context.tasteAffinities || context.tasteAffinities.size === 0) &&
    (!context.favoriteIds || context.favoriteIds.size === 0)
  ) {
    return {
      skipScores: new Float64Array(0),
      shuffleScores: new Float64Array(0),
      tasteBoosts: new Float64Array(0),
      sourceTracks,
      trackCount,
    };
  }

  const skipScores = new Float64Array(trackCount);
  const shuffleScores = new Float64Array(trackCount);
  const tasteBoosts = new Float64Array(trackCount);

  const prep = prepareBatchScoringContext(model, context, context.queueLength ?? 0);
  const { time, globalPrior, logitGlobalPrior, platformPrior, logitPlatformPrior } = prep;
  const { daypartPrior, logitDaypartPrior, globalCompletion } = prep;
  const { preSilenceProximity, denomAllPlays, denomPreSilencePlays } = prep;
  const basePreRate = denomPreSilencePlays / denomAllPlays;
  const caches = createScoringTermCaches(model, prep);
  const wSkip = model.weights;
  const wShuf = model.shuffleWeights;
  const favoriteIds = context.favoriteIds;
  const favoriteAddedAtMap = context.favoriteAddedAtMs;
  const tasteAffinities = context.tasteAffinities;
  const platform = context.platform;
  const nowMs = context.nowMs;
  const effectiveQueueLen = context.queueLength ?? tracks.length;
  const cUnstat = caches.globalCompletionMinusHalf;

  for (let i = 0; i < trackCount; i += 1) {
    const track = tracks[i]!;
    const trackKey = String(track.id);
    const { artistKey, albumKey, artistIndex, albumIndex } = normalizedTrackKeys(track);
    const artistGeneration = artistIndexInterner.generation;
    const albumGeneration = albumIndexInterner.generation;
    const isFavorite = track.isFavorite ?? favoriteIds?.has(track.id) ?? false;
    let favoriteComfort = 0;
    if (isFavorite) {
      const favAddedAt = track.favoriteAddedAtMs ?? favoriteAddedAtMap?.get(track.id);
      favoriteComfort = computeFavoriteComfortSignal(true, favAddedAt, nowMs);
    }
    const affinity = track.audioMuseAffinity ?? tasteAffinities?.get(trackKey) ?? 0;
    const ts = caches.trackStatsLookup[trackKey] as TrackStats | undefined;
    let artistTermsEntry = caches.artistTermsByIndex[artistIndex];
    if (artistTermsEntry === undefined || artistTermsEntry.generation !== artistGeneration) {
      const as = model.artistStats.get(artistKey);
      artistTermsEntry = {
        generation: artistGeneration,
        terms:
          as === undefined
            ? prep.prevArtist !== null && prep.prevArtist === artistKey
              ? caches.defaultArtistTermsSame
              : caches.defaultArtistTerms
            : computeArtistScoringTerms(
                as,
                artistKey,
                prep.globalPrior,
                prep.platformPrior,
                prep.globalCompletion,
                platform,
                prep.prevArtist,
                prep.preSilenceProximity,
                prep.denomPreSilencePlays,
                basePreRate,
              ),
      };
      caches.artistTermsByIndex[artistIndex] = artistTermsEntry;
    }
    const artistTerms = artistTermsEntry.terms;
    let albumTermsEntry = caches.albumTermsByIndex[albumIndex];
    if (albumTermsEntry === undefined || albumTermsEntry.generation !== albumGeneration) {
      const als = model.albumStats.get(albumKey);
      albumTermsEntry = {
        generation: albumGeneration,
        terms:
          als === undefined
            ? prep.prevAlbum !== null && prep.prevAlbum === albumKey
              ? caches.defaultAlbumTermsSame
              : caches.defaultAlbumTerms
            : computeAlbumScoringTerms(
                als,
                albumKey,
                prep.globalPrior,
                prep.globalCompletion,
                prep.prevAlbum,
              ),
      };
      caches.albumTermsByIndex[albumIndex] = albumTermsEntry;
    }
    const albumTerms = albumTermsEntry.terms;
    const artistCompletion = artistTerms.artistCompletion;
    const albumCompletion = albumTerms.albumCompletion;
    const sameArtistNum = artistTerms.sameArtistNum;
    const sameAlbumNum = albumTerms.sameAlbumNum;
    const durNorm = Math.min(1, Math.log1p(Math.max(0, track.durationMs) / 60_000) * INV_LOG_12);
    const clampedAffinity = Math.max(-1, Math.min(1, affinity));

    if (ts === undefined) {
      const skipDot =
        prep.baseSkipDot +
        wSkip[4]! * (artistTerms.logitArtistRate - logitGlobalPrior) +
        wSkip[5]! * (artistTerms.logitArtistPlatRate - logitPlatformPrior) +
        wSkip[6]! * (albumTerms.logitAlbumRate - logitGlobalPrior) +
        wSkip[17]! * sameArtistNum +
        wSkip[18]! * sameAlbumNum +
        wSkip[19]! * favoriteComfort +
        wSkip[20]! * durNorm +
        wSkip[21]! * clampedAffinity;
      const skipProbability = Math.min(0.98, sigmoid(skipDot));
      skipScores[i] = skipProbability;

      const c1 = artistCompletion - 0.5;
      const c2 = albumCompletion - 0.5;
      const shufDot =
        prep.baseShuffleDot +
        wShuf[0]! * cUnstat +
        wShuf[1]! * c1 +
        wShuf[2]! * c2 +
        wShuf[3]! * cUnstat +
        wShuf[4]! * cUnstat +
        wShuf[6]! * favoriteComfort +
        wShuf[12]! * sameArtistNum +
        wShuf[13]! * sameAlbumNum +
        wShuf[14]! * durNorm +
        wShuf[15]! * clampedAffinity;
      const expectedQuality = sigmoid(shufDot);

      let preSilenceLift = 0;
      if (caches.preSilenceActive && artistTerms.artistPre > 0) {
        preSilenceLift = Math.max(0, artistTerms.artistPreSignal * 0.65);
      }
      const preSilenceBoost = 0.12 * preSilenceProximity * preSilenceLift;
      shuffleScores[i] = Math.max(
        0,
        Math.min(1, expectedQuality + 0.18 + 0.05 * favoriteComfort + preSilenceBoost),
      );
      tasteBoosts[i] = Math.min(1, affinity * 0.65 + preSilenceBoost);
      continue;
    }

    const inactivityGapMs =
      ts && ts.lastPlayedAtMs > 0 && nowMs > ts.lastPlayedAtMs ? nowMs - ts.lastPlayedAtMs : 0;
    const hoursSinceLastPlay =
      ts && ts.lastPlayedAtMs > 0 && nowMs >= ts.lastPlayedAtMs
        ? (nowMs - ts.lastPlayedAtMs) / MS_PER_HOUR
        : Infinity;

    const trackRate = ts ? smoothedRate(ts.dislikeSkips, ts.plays, globalPrior, 3) : globalPrior;
    const trackPlatCounter = ts?.platformStats?.[platform];
    const trackPlatRate = trackPlatCounter
      ? smoothedRate(trackPlatCounter.skips, trackPlatCounter.plays, platformPrior, 2)
      : ts
        ? smoothedRate(0, 0, platformPrior, 2)
        : platformPrior;
    const trackDaypartCounter = ts?.daypartStats?.[time.daypart];
    const localTrackDpPlays = trackDaypartCounter
      ? Math.max(0, trackDaypartCounter.plays - trackDaypartCounter.priorPlays)
      : 0;
    const trackDaypartRate = trackDaypartCounter
      ? smoothedRate(trackDaypartCounter.skips, localTrackDpPlays, daypartPrior, 2)
      : ts
        ? smoothedRate(0, 0, daypartPrior, 2)
        : daypartPrior;

    const manualRecurrence = ts ? Math.min(1, Math.log1p(ts.manualPlays) * INV_LOG_12) : 0;
    const autoSkipDelta = ts && ts.autoPlays > 0 ? ts.autoSkips / ts.autoPlays - globalPrior : 0;
    const dormancyLog = Math.min(
      1,
      Math.log1p(Math.max(0, inactivityGapMs) / MS_PER_DAY) * INV_LOG_91,
    );
    const volDelta = ts && ts.volSamples > 0 ? ts.volDeltaSum / ts.volSamples : 0;
    const volOpening = ts && ts.volSamples > 0 ? ts.volOpeningSum / ts.volSamples : 0;
    const volClimax = ts && ts.volSamples > 0 ? ts.volClimaxSum / ts.volSamples : 0;
    const volFluct = ts && ts.volSamples > 0 ? ts.volFluctSum / ts.volSamples : 0;
    const clampedVolDelta = Math.max(-1, Math.min(1, volDelta * 2.5));
    const clampedVolClimax = Math.max(-1, Math.min(1, volClimax * 2.5));
    const playsNorm = ts ? Math.min(1, Math.log1p(ts.plays) * INV_LOG_30) : 0;

    const skipDot =
      prep.baseSkipDot +
      wSkip[1]! * (logit(trackRate) - logitGlobalPrior) +
      wSkip[2]! * (logit(trackPlatRate) - logitPlatformPrior) +
      wSkip[3]! * (logit(trackDaypartRate) - logitDaypartPrior) +
      wSkip[4]! * (artistTerms.logitArtistRate - logitGlobalPrior) +
      wSkip[5]! * (artistTerms.logitArtistPlatRate - logitPlatformPrior) +
      wSkip[6]! * (albumTerms.logitAlbumRate - logitGlobalPrior) +
      wSkip[7]! * manualRecurrence +
      wSkip[8]! * Math.max(-1, Math.min(1, autoSkipDelta)) +
      wSkip[9]! * dormancyLog +
      wSkip[11]! * clampedVolDelta +
      wSkip[12]! * Math.max(-1, Math.min(1, volOpening * 2.5)) +
      wSkip[13]! * clampedVolClimax +
      wSkip[14]! * Math.min(1, Math.max(0, volFluct * 2)) +
      wSkip[17]! * sameArtistNum +
      wSkip[18]! * sameAlbumNum +
      wSkip[19]! * favoriteComfort +
      wSkip[20]! * durNorm +
      wSkip[21]! * clampedAffinity +
      wSkip[47]! * playsNorm;
    const baseSkipProbability = sigmoid(skipDot);
    const fatigueCooldown = computeFatigueCooldownPenalty(ts, nowMs);
    const skipProbability = Math.min(
      0.98,
      baseSkipProbability + (1 - baseSkipProbability) * 0.65 * fatigueCooldown,
    );
    skipScores[i] = skipProbability;

    const trackCompletion = ts
      ? smoothedMean(ts.completionSum, ts.plays, globalCompletion, 3)
      : globalCompletion;
    const trackPlatKeep = trackPlatCounter
      ? 1 - smoothedRate(trackPlatCounter.skips, trackPlatCounter.plays, 1 - globalCompletion, 2)
      : ts
        ? 1 - smoothedRate(0, 0, 1 - globalCompletion, 2)
        : globalCompletion;
    const trackDpKeep = trackDaypartCounter
      ? 1 -
        smoothedRate(trackDaypartCounter.skips, trackDaypartCounter.plays, 1 - globalCompletion, 2)
      : ts
        ? 1 - smoothedRate(0, 0, 1 - globalCompletion, 2)
        : globalCompletion;
    const manualAffinity = ts ? Math.min(1, Math.log1p(ts.manualPlays) * INV_LOG_10) : 0;

    const shufDot =
      prep.baseShuffleDot +
      wShuf[0]! * (trackCompletion - 0.5) +
      wShuf[1]! * (artistCompletion - 0.5) +
      wShuf[2]! * (albumCompletion - 0.5) +
      wShuf[3]! * (trackPlatKeep - 0.5) +
      wShuf[4]! * (trackDpKeep - 0.5) +
      wShuf[5]! * manualAffinity +
      wShuf[6]! * favoriteComfort +
      wShuf[7]! * clampedVolDelta +
      wShuf[8]! * clampedVolClimax +
      wShuf[9]! * dormancyLog +
      wShuf[12]! * sameArtistNum +
      wShuf[13]! * sameAlbumNum +
      wShuf[14]! * durNorm +
      wShuf[15]! * clampedAffinity;

    const expectedQuality = sigmoid(shufDot);
    const ucbExploration = Math.min(0.18, 0.18 / Math.sqrt(1 + (ts?.plays ?? 0)));

    const decayedExposure =
      ts && Number.isFinite(hoursSinceLastPlay)
        ? ts.recentExposure * Math.exp(-hoursSinceLastPlay / EXPOSURE_TAU_HOURS)
        : 0;
    const decayedMomentum =
      ts && Number.isFinite(hoursSinceLastPlay)
        ? ts.recentMomentum * Math.exp(-hoursSinceLastPlay / MOMENTUM_TAU_HOURS)
        : 0;
    const recencyPenalty = hoursSinceLastPlay < 4 ? 0.22 * Math.exp(-hoursSinceLastPlay / 1.5) : 0;
    const exposurePenalty =
      decayedExposure > 1 ? 0.1 * (1 - Math.exp(-(decayedExposure - 1) / 3)) : 0;
    const fatiguePenalty = 0.25 * fatigueCooldown;
    const momentumBoost =
      decayedMomentum > 0 ? 0.1 * Math.min(1, Math.log1p(decayedMomentum) * INV_LOG_12) : 0;
    const effectiveFavComfort = favoriteComfort * (1 - 0.85 * fatigueCooldown);

    let preSilenceLift = 0;
    if (preSilenceProximity > 0.05 && denomPreSilencePlays >= 5) {
      const trackPre = ts?.preSilencePlays ?? 0;
      const artistPre = artistTerms.artistPre;
      if (trackPre > 0 || artistPre > 0) {
        const trackRatio =
          trackPre > 0
            ? (trackPre + 0.5 * basePreRate) / (((ts?.plays ?? 0) + 2) * basePreRate + 0.5)
            : 0;
        const trackSignal =
          trackPre > 0 ? Math.min(1, Math.log1p(Math.max(0, trackRatio - 0.8)) / Math.log(4)) : 0;
        preSilenceLift = Math.max(trackSignal, artistTerms.artistPreSignal * 0.65);
      }
    }
    const preSilenceBoost = 0.12 * preSilenceProximity * preSilenceLift;

    shuffleScores[i] = Math.max(
      0,
      Math.min(
        1,
        expectedQuality +
          ucbExploration +
          momentumBoost +
          0.05 * effectiveFavComfort +
          preSilenceBoost -
          recencyPenalty -
          exposurePenalty -
          fatiguePenalty,
      ),
    );

    const inactivityDays = Math.round((inactivityGapMs / MS_PER_DAY) * 10) / 10;
    const dormancyBoost =
      effectiveQueueLen >= 30 && inactivityDays >= 14
        ? Math.min(0.25, Math.log1p(inactivityDays) / 16)
        : 0;
    const manualBoost = Math.min(0.25, Math.log1p(ts?.manualPlays ?? 0) / 8);
    tasteBoosts[i] = Math.min(1, affinity * 0.65 + dormancyBoost + manualBoost + preSilenceBoost);
  }

  return { skipScores, shuffleScores, tasteBoosts, sourceTracks, trackCount };
}

/**
 * Map-returning adapter for callers/tests that still key scores by track ID.
 */
export function scoreTracksForSmartShuffle<T extends SkipTrackFeatureInput>(
  model: PlaybackMlSuite,
  tracks: ReadonlyArray<T>,
  context: SkipModelContext,
): {
  readonly skipScoreByTrackId: Map<TrackId, number>;
  readonly shuffleScoreByTrackId: Map<TrackId, number>;
  readonly tasteBoostByTrackId: Map<TrackId, number>;
} {
  const skipScoreByTrackId = new Map<TrackId, number>();
  const shuffleScoreByTrackId = new Map<TrackId, number>();
  const tasteBoostByTrackId = new Map<TrackId, number>();
  const vectors = scoreTracksForShuffleVectors(model, tracks, context);
  if (vectors.skipScores.length === 0) {
    return { skipScoreByTrackId, shuffleScoreByTrackId, tasteBoostByTrackId };
  }
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    skipScoreByTrackId.set(track.id, vectors.skipScores[i]!);
    shuffleScoreByTrackId.set(track.id, vectors.shuffleScores[i]!);
    tasteBoostByTrackId.set(track.id, vectors.tasteBoosts[i]!);
  }
  return { skipScoreByTrackId, shuffleScoreByTrackId, tasteBoostByTrackId };
}

const DOW_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function buildSkipFrequencyReport(
  model: PlaybackMlSuite,
  context: SkipModelContext,
): SkipFrequencyReport {
  const overallSkipRate = model.totalEvents > 0 ? model.totalSkips / model.totalEvents : 0;
  const time = decomposeLocalTime(context.nowMs, context.tzOffsetMin);

  const neutralVec = buildSkipFeatureVector(
    model,
    {
      trackKey: "__neutral__",
      artistKey: "__neutral__",
      albumKey: "__neutral__",
      durationMs: 210_000,
      timestampMs: context.nowMs,
      tzOffsetMin: context.tzOffsetMin,
      platform: context.platform,
      sessionSkipStreak: context.sessionSkipStreak ?? 0,
      sessionTrackIndex: context.sessionTrackIndex ?? 0,
      queueLength: context.queueLength ?? 0,
      inactivityGapMs: 0,
      sameArtist: false,
      sameAlbum: false,
      isFavorite: false,
      favoriteComfort: 0,
      audioMuseAffinity: 0,
    },
    time,
  );
  const currentContextSkipRate =
    model.totalEvents > 0 || model.federatedRound > 0
      ? sigmoid(dot(model.weights, neutralVec) + model.skipBias)
      : 0;

  const byPlatform: Array<BucketSkipStat> = PLATFORMS.map((platform) => {
    const c = model.platformStats[platform];
    return {
      key: platform,
      plays: c.plays,
      skips: c.skips,
      skipRate: c.plays > 0 ? c.skips / c.plays : 0,
    };
  });

  const byDaypart: Array<BucketSkipStat> = DAYPARTS.map((daypart) => {
    const c = model.daypartStats[daypart];
    return {
      key: daypart,
      plays: c.plays,
      skips: c.skips,
      skipRate: c.plays > 0 ? c.skips / c.plays : 0,
    };
  });

  const byDayOfWeek: Array<BucketSkipStat> = model.dayOfWeekStats.map((c, idx) => ({
    key: DOW_LABELS[idx] ?? String(idx),
    plays: c.plays,
    skips: c.skips,
    skipRate: c.plays > 0 ? c.skips / c.plays : 0,
  }));

  const byQuarter: Array<BucketSkipStat> = model.quarterStats.map((c, idx) => ({
    key: `Q${idx + 1}`,
    plays: c.plays,
    skips: c.skips,
    skipRate: c.plays > 0 ? c.skips / c.plays : 0,
  }));

  const skipDenom = Math.max(1, model.totalSkips);
  const bySongZone = SONG_ZONES.map((zone) => ({
    zone,
    skips: model.globalZoneSkips[zone],
    share: model.totalSkips > 0 ? model.globalZoneSkips[zone] / skipDenom : 0,
  }));

  const byAudioFlow = AUDIO_FLOWS.filter((flow) => model.globalFlowSkips[flow] > 0).map((flow) => ({
    flow,
    skips: model.globalFlowSkips[flow],
    share: model.globalFlowSkips[flow] / skipDenom,
  }));

  const bySkipSource = SKIP_SOURCES.filter((source) => model.globalSkipSourceCounts[source] > 0)
    .map((source) => ({
      source,
      skips: model.globalSkipSourceCounts[source],
      share: model.globalSkipSourceCounts[source] / skipDenom,
    }))
    .sort((a, b) => b.skips - a.skips);

  const expectedSkipZone = pickTopZone(
    undefined,
    undefined,
    model.globalZoneSkips,
    model.zoneSkipLogits,
  );
  const expectedSkipPercent =
    model.totalSkips > 0 ? Math.round((model.globalSkipRatioSum / model.totalSkips) * 100) : 0;

  const effectiveRate =
    model.totalEvents > 0 ? Math.max(0.01, (overallSkipRate + currentContextSkipRate) / 2) : 0;
  const meanTracksBetweenSkips = effectiveRate > 0 ? Math.round((1 / effectiveRate) * 10) / 10 : 0;

  return {
    totalEvents: model.totalEvents,
    totalSkips: model.totalSkips,
    totalCompleted: model.totalCompleted,
    totalPlaytimeMs: model.totalPlaytimeMs,
    overallSkipRate,
    expectedSkipsPerTen: Math.round(overallSkipRate * 100) / 10,
    meanTracksBetweenSkips,
    currentContextSkipRate:
      model.daypartStats[time.daypart].plays > 0 || model.federatedRound > 0
        ? currentContextSkipRate
        : overallSkipRate,
    expectedSkipZone,
    expectedSkipPercent,
    byPlatform,
    byDaypart,
    byDayOfWeek,
    byQuarter,
    bySongZone,
    byAudioFlow,
    bySkipSource,
    manualVsAuto: {
      manualPlays: model.manualPlays,
      manualSkips: model.manualSkips,
      manualSkipRate: model.manualPlays > 0 ? model.manualSkips / model.manualPlays : 0,
      autoPlays: model.autoPlays,
      autoSkips: model.autoSkips,
      autoSkipRate: model.autoPlays > 0 ? model.autoSkips / model.autoPlays : 0,
    },
    volumeProfile: {
      sampleCount: model.volSamples,
      meanDelta: model.volSamples > 0 ? model.volDeltaSum / model.volSamples : 0,
      meanOpeningDelta: model.volSamples > 0 ? model.volOpeningSum / model.volSamples : 0,
      meanClimaxDelta: model.volSamples > 0 ? model.volClimaxSum / model.volSamples : 0,
      meanFluctuation: model.volSamples > 0 ? model.volFluctSum / model.volSamples : 0,
      filteredArtifacts: model.volArtifacts,
    },
    modelAccuracy: model.evalCount >= 5 ? model.evalCorrect / model.evalCount : null,
    brierScore: model.evalCount >= 5 ? model.evalBrierSum / model.evalCount : null,
    shuffleModelMae:
      model.shuffleEvalCount >= 5 ? model.shuffleMaeSum / model.shuffleEvalCount : null,
    suggestionModelAccuracy:
      model.suggestionEvalCount >= 5
        ? model.suggestionEvalCorrect / model.suggestionEvalCount
        : null,
    federatedRound: model.federatedRound,
    pendingFederatedSamples: model.pendingFederatedSamples,
  };
}

export function extractFederatedWeights(model: PlaybackMlSuite): FederatedModelWeights {
  return {
    modelVersion: FEDERATED_MODEL_VERSION,
    skipWeights: Array.from(model.weights),
    skipBias: model.skipBias,
    shuffleWeights: Array.from(model.shuffleWeights),
    shuffleBias: model.shuffleBias,
    suggestionWeights: Array.from(model.suggestionWeights),
    suggestionBias: model.suggestionBias,
    zoneSkipLogits: Array.from(model.zoneSkipLogits),
    flowSkipLogits: Array.from(model.flowSkipLogits),
  };
}

function flattenWeights(w: FederatedModelWeights): Array<number> {
  return [
    ...w.skipWeights,
    w.skipBias,
    ...w.shuffleWeights,
    w.shuffleBias,
    ...w.suggestionWeights,
    w.suggestionBias,
    ...w.zoneSkipLogits,
    ...w.flowSkipLogits,
  ];
}

function unflattenWeights(flat: ReadonlyArray<number>): FederatedModelWeights {
  let offset = 0;
  const skipWeights = flat.slice(offset, offset + SKIP_FEATURE_COUNT);
  offset += SKIP_FEATURE_COUNT;
  const skipBias = flat[offset++] ?? 0;
  const shuffleWeights = flat.slice(offset, offset + SHUFFLE_FEATURE_COUNT);
  offset += SHUFFLE_FEATURE_COUNT;
  const shuffleBias = flat[offset++] ?? 0;
  const suggestionWeights = flat.slice(offset, offset + SUGGESTION_FEATURE_COUNT);
  offset += SUGGESTION_FEATURE_COUNT;
  const suggestionBias = flat[offset++] ?? 0;
  const zoneSkipLogits = flat.slice(offset, offset + SONG_ZONES.length);
  offset += SONG_ZONES.length;
  const flowSkipLogits = flat.slice(offset, offset + AUDIO_FLOWS.length);
  return {
    modelVersion: FEDERATED_MODEL_VERSION,
    skipWeights,
    skipBias,
    shuffleWeights,
    shuffleBias,
    suggestionWeights,
    suggestionBias,
    zoneSkipLogits,
    flowSkipLogits,
  };
}

function vectorL2Norm(values: ReadonlyArray<number>): number {
  let sumSq = 0;
  for (const v of values) sumSq += v * v;
  return Math.sqrt(sumSq);
}

function sampleGaussian(rng: () => number): number {
  const u1 = Math.max(1e-12, Math.min(1 - 1e-12, rng()));
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(TWO_PI * u2);
}

/**
 * Produces a clipped, differentially-private federated weight delta from local
 * training (returns `null` in `local_only` mode or below `minSamples`).
 * Contains numeric deltas only: zero track IDs, timestamps, or raw logs.
 */
export function createFederatedModelUpdate(
  model: PlaybackMlSuite,
  options: {
    readonly privacyMode: FederatedPrivacyMode;
    readonly updateId: string;
    readonly minSamples?: number;
    readonly rng?: () => number;
  },
): FederatedModelUpdateInput | null {
  if (options.privacyMode === "local_only") return null;
  const minSamples = options.minSamples ?? DEFAULT_FEDERATED_MIN_SAMPLES;
  if (model.pendingFederatedSamples < minSamples) return null;

  const localFlat = flattenWeights(extractFederatedWeights(model));
  const anchorFlat = flattenWeights(model.federatedAnchor);
  const rawDelta = localFlat.map((v, idx) => v - (anchorFlat[idx] ?? 0));

  const clipNorm = options.privacyMode === "dp_strict" ? 0.65 : 1.0;
  const dpEpsilon = options.privacyMode === "dp_strict" ? 1.5 : 4.0;
  const norm = vectorL2Norm(rawDelta);
  if (norm < 1e-6) return null;

  const scale = norm > clipNorm ? clipNorm / norm : 1;
  // Per-update (epsilon, delta)-DP Gaussian mechanism calibrated to the L2 sensitivity clipNorm.
  const noiseSigma = (clipNorm * Math.sqrt(2 * Math.log(1.25 / DP_DELTA))) / dpEpsilon;
  const rng = options.rng ?? Math.random;

  const privateDelta = rawDelta.map((v) => {
    const clipped = v * scale;
    const noisy = clipped + sampleGaussian(rng) * noiseSigma;
    return Math.round(noisy * 1_000_000) / 1_000_000;
  });

  return {
    updateId: options.updateId,
    modelVersion: FEDERATED_MODEL_VERSION,
    baseRound: model.federatedRound,
    sampleCount: Math.max(1, Math.min(500, Math.round(model.pendingFederatedSamples))),
    clipNorm,
    dpEpsilon,
    delta: unflattenWeights(privateDelta),
  };
}

/**
 * Server-side asynchronous Sample-Weighted FedAvg aggregator with server-enforced
 * L2 norm capping and staleness damping for intermittently offline devices.
 */
export function aggregateFederatedUpdate(
  current: FederatedGlobalModelResponse,
  update: FederatedModelUpdateInput,
  nowMs: number,
): FederatedGlobalModelResponse {
  if (
    !isCompatibleFederatedWeights(current.weights) ||
    !isCompatibleFederatedWeights(update.delta)
  ) {
    return current;
  }

  const baseFlat = flattenWeights(current.weights);
  const deltaFlat = flattenWeights(update.delta);
  const norm = vectorL2Norm(deltaFlat);
  const serverMaxNorm = 1.5;
  const normScale = norm > serverMaxNorm ? serverMaxNorm / norm : 1;

  const effectiveSamples = Math.max(1, Math.min(500, update.sampleCount));
  const roundLag = Math.max(0, current.round - update.baseRound);
  const stalenessDamping = 1 / (1 + roundLag * 0.25);
  const rawWeight =
    (effectiveSamples / (current.totalSamples + effectiveSamples)) * stalenessDamping;
  const stepAlpha = Math.max(0.05, Math.min(0.45, rawWeight));

  const nextFlat = baseFlat.map((w, idx) =>
    clampWeight(w + stepAlpha * (deltaFlat[idx] ?? 0) * normScale),
  );

  return {
    modelVersion: FEDERATED_MODEL_VERSION,
    round: current.round + 1,
    totalSamples: current.totalSamples + effectiveSamples,
    contributorUpdates: current.contributorUpdates + 1,
    updatedAtMs: Math.round(nowMs),
    weights: unflattenWeights(nextFlat),
  };
}

/**
 * Applies a newly fetched federated global model to the local on-device suite
 * (Personalized Federated Learning / FedPer + FedProx anchor update) without
 * overwriting strictly local per-track/artist/album priors.
 */
export function applyFederatedGlobalModel(
  model: PlaybackMlSuite,
  globalModel: FederatedGlobalModelResponse,
  options?: {
    readonly resetPendingSamples?: boolean;
  },
): boolean {
  if (!isCompatibleFederatedWeights(globalModel.weights)) return false;
  if (globalModel.round <= model.federatedRound) return false;

  const blendRate = model.totalEvents < 12 ? 0.72 : 0.35;
  const g = globalModel.weights;

  const blendArray = (local: Float64Array, remote: ReadonlyArray<number>) => {
    for (let i = 0; i < local.length; i += 1) {
      local[i] = clampWeight(local[i]! * (1 - blendRate) + (remote[i] ?? 0) * blendRate);
    }
  };

  blendArray(model.weights, g.skipWeights);
  model.skipBias = clampWeight(model.skipBias * (1 - blendRate) + g.skipBias * blendRate);
  blendArray(model.shuffleWeights, g.shuffleWeights);
  model.shuffleBias = clampWeight(model.shuffleBias * (1 - blendRate) + g.shuffleBias * blendRate);
  blendArray(model.suggestionWeights, g.suggestionWeights);
  model.suggestionBias = clampWeight(
    model.suggestionBias * (1 - blendRate) + g.suggestionBias * blendRate,
  );
  blendArray(model.zoneSkipLogits, g.zoneSkipLogits);
  blendArray(model.flowSkipLogits, g.flowSkipLogits);

  model.federatedRound = globalModel.round;
  model.federatedAnchor = cloneFederatedWeights(g);
  if (options?.resetPendingSamples) {
    model.pendingFederatedSamples = 0;
  }
  return true;
}

import type {
  LyricsDocument,
  PlaybackAudioFlow,
  PlaybackOutcome,
  PlaybackPlatform,
  PlaybackSkipSource,
  PlaybackSongZone,
  PlaybackTelemetryEvent,
  PlaybackTrigger,
  TrackId,
} from "@grace/contracts";

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
const TWO_PI = Math.PI * 2;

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
  readonly month: number; // 1..12
  readonly dayOfMonth: number; // 1..31
  readonly dayOfYear: number; // 1..366
  readonly dayOfWeek: number; // 0=Sun..6=Sat
  readonly isWeekend: boolean;
  readonly hour: number; // 0..23
  readonly minute: number; // 0..59
  readonly hourFloat: number; // [0, 24)
  readonly daypart: Daypart;
  readonly quarter: 1 | 2 | 3 | 4;
  readonly halfYear: 1 | 2;
  readonly yearProgress: number; // [0, 1)
}

function civilFromDays(daysSinceEpoch: number): {
  readonly year: number;
  readonly month: number;
  readonly dayOfMonth: number;
  readonly dayOfYear: number;
  readonly daysInYear: number;
} {
  // Howard Hinnant's exact Gregorian civil_from_days algorithm (no Date allocation).
  const z = daysSinceEpoch + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1_460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const y = yoe + era * 400;
  const doyMar = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doyMar + 2) / 153);
  const dayOfMonth = doyMar - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = y + (month <= 2 ? 1 : 0);
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInYear = isLeap ? 366 : 365;
  const monthOffsets = isLeap
    ? [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335]
    : [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  const dayOfYear = (monthOffsets[month - 1] ?? 0) + dayOfMonth;
  return { year, month, dayOfMonth, dayOfYear, daysInYear };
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

/**
 * Collapses UTC timestamp + user timezone offset into local calendar and diurnal
 * ML features (daypart, day of week, date of month, quarter, biannual, annual).
 */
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
  // 1970-01-01 was Thursday (4).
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

/**
 * Classifies playback position ratio into 5 structural song zones:
 * opening (0-15%), early (15-35%), middle (35-65%), late (65-85%), ending (85-100%).
 */
export function classifySongZone(completionRatio: number): PlaybackSongZone {
  const r = Number.isFinite(completionRatio) ? Math.max(0, Math.min(1, completionRatio)) : 0;
  if (r < 0.15) return "opening";
  if (r < 0.35) return "early";
  if (r < 0.65) return "middle";
  if (r < 0.85) return "late";
  return "ending";
}

function normalizeLyricLine(text: string): string {
  return text
    .toLowerCase()
    .replaceAll(/[^a-z0-9\s]/g, "")
    .replaceAll(/\s+/g, " ")
    .trim();
}

/**
 * Infers real musical flow segment at `positionMs` from synced lyrics structure
 * (silent gaps, intro/outro, repeated chorus lines, high-density climax, verse,
 * instrumental break) and optional measured audio energy `[0, 1]`.
 */
export function inferAudioFlow(
  positionMs: number,
  durationMs: number,
  lyrics?: LyricsDocument | null,
  energyRatio?: number | null,
): PlaybackAudioFlow {
  const pos = Math.max(0, Number.isFinite(positionMs) ? positionMs : 0);
  const dur = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  const ratio = dur > 0 ? Math.max(0, Math.min(1, pos / dur)) : 0;
  const energy =
    typeof energyRatio === "number" && Number.isFinite(energyRatio)
      ? Math.max(0, Math.min(1, energyRatio))
      : null;

  if (energy !== null && energy < 0.06) {
    return "silent";
  }

  const lines = lyrics?.lines ?? [];
  const hasTimedLines = lines.some((l) => l.endMs > l.startMs || l.startMs > 0);
  if (hasTimedLines) {
    const firstStart = lines[0]!.startMs;
    const lastEnd = lines[lines.length - 1]!.endMs || lines[lines.length - 1]!.startMs + 4_000;

    if (pos < firstStart) {
      return pos < 2_500 ? "silent" : "intro";
    }
    if (pos > lastEnd + 1_500) {
      return dur > 0 && dur - pos < 2_500 ? "silent" : "outro";
    }

    // Count normalized line repetitions to identify chorus segments.
    const counts = new Map<string, number>();
    let totalDensity = 0;
    let densitySamples = 0;
    for (const line of lines) {
      const norm = normalizeLyricLine(line.text);
      if (norm.length >= 6) {
        counts.set(norm, (counts.get(norm) ?? 0) + 1);
      }
      const spanMs = Math.max(1_000, line.endMs - line.startMs);
      const wordCount = Math.max(1, line.words.length || line.text.trim().split(/\s+/).length);
      totalDensity += wordCount / (spanMs / 1_000);
      densitySamples += 1;
    }
    const meanDensity = densitySamples > 0 ? totalDensity / densitySamples : 2;

    let activeIdx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const lineEnd = line.endMs > line.startMs ? line.endMs : line.startMs + 4_000;
      if (pos >= line.startMs && pos <= lineEnd + 750) {
        activeIdx = i;
        break;
      }
      if (i + 1 < lines.length) {
        const nextStart = lines[i + 1]!.startMs;
        if (pos > lineEnd + 750 && pos < nextStart) {
          const gapMs = nextStart - lineEnd;
          if (gapMs >= 6_000) {
            return energy !== null && energy < 0.12 ? "silent" : "instrumental";
          }
          activeIdx = i;
          break;
        }
      }
    }

    if (activeIdx >= 0) {
      const line = lines[activeIdx]!;
      const norm = normalizeLyricLine(line.text);
      const repeats = norm.length >= 6 ? (counts.get(norm) ?? 1) : 1;
      const spanMs = Math.max(1_000, line.endMs - line.startMs);
      const wordCount = Math.max(1, line.words.length || line.text.trim().split(/\s+/).length);
      const lineDensity = wordCount / (spanMs / 1_000);

      if (
        ratio >= 0.55 &&
        ratio <= 0.88 &&
        (lineDensity >= meanDensity * 1.35 || (energy !== null && energy >= 0.8))
      ) {
        return "climax";
      }
      if (repeats >= 2) {
        return "chorus";
      }
      if (ratio < 0.12 && activeIdx <= 1) {
        return "intro";
      }
      if (ratio > 0.88 && activeIdx >= lines.length - 2) {
        return "outro";
      }
      return "verse";
    }
  }

  if (energy !== null) {
    if (energy >= 0.82 && ratio >= 0.45 && ratio <= 0.9) return "climax";
    if (ratio < 0.12) return "intro";
    if (ratio > 0.88) return "outro";
    return "instrumental";
  }

  return "unknown";
}

export interface VolumeTraceSample {
  readonly timestampMs: number;
  readonly positionMs: number;
  readonly volume: number; // normalized [0, 1]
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

const KEYSH_BOUNCE_WINDOW_MS = 500;
const KEYSH_PRESKIP_WINDOW_MS = 400;

/**
 * Summarizes playback volume trajectory while filtering out Keysh-style
 * volume-button-hold-to-skip interference (rapid bounce-back glitches and
 * single-step changes immediately preceding an external skip).
 */
export function summarizeVolumeTrace(
  samples: ReadonlyArray<VolumeTraceSample>,
  durationMs: number,
  skipTimestampMs?: number | null,
): VolumeDynamicsSummary {
  if (samples.length === 0) {
    return { volumeArtifactCount: 0, suspectedVolumeKeySkip: false };
  }

  const ordered = [...samples]
    .filter(
      (s) =>
        Number.isFinite(s.timestampMs) &&
        Number.isFinite(s.positionMs) &&
        Number.isFinite(s.volume),
    )
    .map((s) => ({
      timestampMs: s.timestampMs,
      positionMs: Math.max(0, s.positionMs),
      volume: Math.max(0, Math.min(1, s.volume)),
    }))
    .sort((a, b) => a.timestampMs - b.timestampMs);

  if (ordered.length === 0) {
    return { volumeArtifactCount: 0, suspectedVolumeKeySkip: false };
  }

  // Filter Keysh / media-remapper bounce-back spikes: sample[i] moves away from sample[i-1]
  // and sample[i+1] returns near sample[i-1] within KEYSH_BOUNCE_WINDOW_MS.
  const filtered: Array<VolumeTraceSample> = [];
  let artifactCount = 0;
  let suspectedVolumeKeySkip = false;

  for (let i = 0; i < ordered.length; i += 1) {
    const curr = ordered[i]!;
    const prev = filtered.length > 0 ? filtered[filtered.length - 1]! : null;
    const next = i + 1 < ordered.length ? ordered[i + 1]! : null;

    if (prev && next) {
      const movedFromPrev = Math.abs(curr.volume - prev.volume);
      const returnedToPrev = Math.abs(next.volume - prev.volume);
      const bounceDt = next.timestampMs - curr.timestampMs;
      if (movedFromPrev >= 0.02 && returnedToPrev <= 0.02 && bounceDt <= KEYSH_BOUNCE_WINDOW_MS) {
        artifactCount += 1;
        if (
          typeof skipTimestampMs === "number" &&
          Math.abs(skipTimestampMs - curr.timestampMs) <= KEYSH_BOUNCE_WINDOW_MS * 2
        ) {
          suspectedVolumeKeySkip = true;
        }
        continue;
      }
    }

    if (
      prev &&
      typeof skipTimestampMs === "number" &&
      i === ordered.length - 1 &&
      Math.abs(curr.volume - prev.volume) >= 0.02 &&
      skipTimestampMs >= curr.timestampMs &&
      skipTimestampMs - curr.timestampMs <= KEYSH_PRESKIP_WINDOW_MS
    ) {
      artifactCount += 1;
      suspectedVolumeKeySkip = true;
      continue;
    }

    filtered.push(curr);
  }

  if (filtered.length === 0) {
    return { volumeArtifactCount: artifactCount, suspectedVolumeKeySkip };
  }

  const startVol = filtered[0]!.volume;
  const endVol = filtered[filtered.length - 1]!.volume;
  let fluctuation = 0;
  let deltaOpening = 0;
  let deltaClimax = 0;
  const safeDur = Math.max(1, durationMs);

  for (let i = 1; i < filtered.length; i += 1) {
    const prev = filtered[i - 1]!;
    const curr = filtered[i]!;
    const dv = curr.volume - prev.volume;
    fluctuation += Math.abs(dv);
    const ratio = curr.positionMs / safeDur;
    if (ratio <= 0.25) {
      deltaOpening += dv;
    } else if (ratio >= 0.5 && ratio <= 0.85) {
      deltaClimax += dv;
    }
  }

  const round3 = (n: number) => Math.round(n * 1_000) / 1_000;
  return {
    volumeStart: round3(startVol),
    volumeEnd: round3(endVol),
    volumeDelta: round3(endVol - startVol),
    volumeFluctuation: round3(fluctuation),
    volumeDeltaOpening: round3(deltaOpening),
    volumeDeltaClimax: round3(deltaClimax),
    volumeArtifactCount: artifactCount,
    suspectedVolumeKeySkip,
  };
}

export function isManualTrigger(trigger: PlaybackTrigger): boolean {
  return trigger === "manual_pick" || trigger === "manual_search" || trigger === "manual_replay";
}

export function isSkipOutcome(outcome: PlaybackOutcome): boolean {
  return outcome === "skipped";
}

interface CounterPair {
  plays: number;
  skips: number;
}

interface TrackStats {
  plays: number;
  skips: number;
  completed: number;
  manualPlays: number;
  autoPlays: number;
  autoSkips: number;
  lastPlayedAtMs: number;
  totalPlayedMs: number;
  zoneSkips: Record<PlaybackSongZone, number>;
  flowSkips: Record<PlaybackAudioFlow, number>;
  skipRatioSum: number;
  platformStats: Record<PlaybackPlatform, CounterPair>;
  daypartStats: Record<Daypart, CounterPair>;
  volDeltaSum: number;
  volOpeningSum: number;
  volClimaxSum: number;
  volFluctSum: number;
  volSamples: number;
}

interface EntityStats {
  plays: number;
  skips: number;
  manualPlays: number;
  autoPlays: number;
  platformStats: Record<PlaybackPlatform, CounterPair>;
  zoneSkips: Record<PlaybackSongZone, number>;
  flowSkips: Record<PlaybackAudioFlow, number>;
  skipRatioSum: number;
  volDeltaSum: number;
  volSamples: number;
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
    web: { plays: 0, skips: 0 },
    desktop: { plays: 0, skips: 0 },
    mobile: { plays: 0, skips: 0 },
  };
}

function emptyDaypartStats(): Record<Daypart, CounterPair> {
  return {
    late_night: { plays: 0, skips: 0 },
    dawn: { plays: 0, skips: 0 },
    morning: { plays: 0, skips: 0 },
    brunch: { plays: 0, skips: 0 },
    lunch: { plays: 0, skips: 0 },
    afternoon: { plays: 0, skips: 0 },
    evening: { plays: 0, skips: 0 },
    night: { plays: 0, skips: 0 },
  };
}

function createTrackStats(): TrackStats {
  return {
    plays: 0,
    skips: 0,
    completed: 0,
    manualPlays: 0,
    autoPlays: 0,
    autoSkips: 0,
    lastPlayedAtMs: 0,
    totalPlayedMs: 0,
    zoneSkips: emptyZoneCounts(),
    flowSkips: emptyFlowCounts(),
    skipRatioSum: 0,
    platformStats: emptyPlatformStats(),
    daypartStats: emptyDaypartStats(),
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
    skips: 0,
    manualPlays: 0,
    autoPlays: 0,
    platformStats: emptyPlatformStats(),
    zoneSkips: emptyZoneCounts(),
    flowSkips: emptyFlowCounts(),
    skipRatioSum: 0,
    volDeltaSum: 0,
    volSamples: 0,
  };
}

// Structured feature vector size for online regularized logistic regression.
const FEATURE_COUNT = 48;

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
  readonly tasteAffinities?: ReadonlyMap<string, number>;
}

export interface SkipTrackFeatureInput {
  readonly id: TrackId;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly isFavorite?: boolean;
  readonly audioMuseAffinity?: number;
}

export interface TrackSkipPrediction {
  readonly skipProbability: number; // [0, 1]
  readonly expectedSkipZone: PlaybackSongZone;
  readonly expectedSkipPercent: number; // [0, 100]
  readonly expectedAudioFlow: PlaybackAudioFlow;
  readonly confidence: number; // [0, 1]
  readonly platformSkipRate: number;
  readonly trackPlayCount: number;
  readonly trackSkipCount: number;
  readonly manualPlayCount: number;
  readonly autoPlayCount: number;
  readonly inactivityDays: number;
  readonly reasons: ReadonlyArray<string>;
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
}

export interface SkipIntelligenceModel {
  readonly weights: Float64Array;
  readonly gradSq: Float64Array;
  readonly totalEvents: number;
  readonly totalSkips: number;
  readonly totalCompleted: number;
  readonly totalPlaytimeMs: number;
  readonly manualPlays: number;
  readonly manualSkips: number;
  readonly autoPlays: number;
  readonly autoSkips: number;
  readonly globalZoneSkips: Record<PlaybackSongZone, number>;
  readonly globalFlowSkips: Record<PlaybackAudioFlow, number>;
  readonly globalSkipSourceCounts: Record<PlaybackSkipSource, number>;
  readonly globalSkipRatioSum: number;
  readonly platformStats: Record<PlaybackPlatform, CounterPair>;
  readonly daypartStats: Record<Daypart, CounterPair>;
  readonly dayOfWeekStats: ReadonlyArray<CounterPair>;
  readonly quarterStats: ReadonlyArray<CounterPair>;
  readonly trackStats: Map<string, TrackStats>;
  readonly artistStats: Map<string, EntityStats>;
  readonly albumStats: Map<string, EntityStats>;
  readonly volDeltaSum: number;
  readonly volOpeningSum: number;
  readonly volClimaxSum: number;
  readonly volFluctSum: number;
  readonly volSamples: number;
  readonly volArtifacts: number;
  readonly evalCount: number;
  readonly evalCorrect: number;
  readonly evalBrierSum: number;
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

function normalizeKey(value: string): string {
  return value.trim().toLowerCase();
}

function createInitialWeights(): Float64Array {
  // Sensible cold-start inductive bias so predictions are helpful even before 20 events,
  // while AdaGrad updates adapt every weight to the user's real listening habits.
  const w = new Float64Array(FEATURE_COUNT);
  w[0] = -0.35; // bias (slightly prefer playing over skipping at cold start)
  w[1] = 1.6; // track smoothed skip logit
  w[2] = 1.15; // track x platform smoothed skip logit
  w[3] = 0.75; // track x daypart smoothed skip logit
  w[4] = 0.9; // artist smoothed skip logit
  w[5] = 0.55; // artist x platform smoothed skip logit
  w[6] = 0.4; // album smoothed skip logit
  w[7] = -0.55; // manual recurrence strength (user picks this song intentionally)
  w[8] = 0.25; // auto skip rate deviation
  w[9] = -0.18; // inactivity / dormancy novelty (unheard tracks deserve a fresh spin)
  w[10] = 0.08; // large queue size
  w[11] = -0.65; // volume delta sentiment (turning volume up => lower skip)
  w[12] = -0.45; // volume delta opening
  w[13] = -0.55; // volume delta climax
  w[14] = 0.2; // volume fluctuation (fidgeting often precedes skip)
  w[15] = 0.55; // session skip streak
  w[16] = 0.06; // session fatigue (tracks played)
  w[17] = -0.12; // same artist continuity
  w[18] = -0.15; // same album continuity
  w[19] = -0.45; // isFavorite
  w[20] = 0.08; // duration log
  w[21] = -0.75; // AudioMuse taste affinity
  return w;
}

export function createSkipIntelligenceModel(): SkipIntelligenceModel {
  return {
    weights: createInitialWeights(),
    gradSq: new Float64Array(FEATURE_COUNT).fill(1),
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
    dayOfWeekStats: Array.from({ length: 7 }, () => ({ plays: 0, skips: 0 })),
    quarterStats: Array.from({ length: 4 }, () => ({ plays: 0, skips: 0 })),
    trackStats: new Map(),
    artistStats: new Map(),
    albumStats: new Map(),
    volDeltaSum: 0,
    volOpeningSum: 0,
    volClimaxSum: 0,
    volFluctSum: 0,
    volSamples: 0,
    volArtifacts: 0,
    evalCount: 0,
    evalCorrect: 0,
    evalBrierSum: 0,
  };
}

function buildFeatureVector(
  model: SkipIntelligenceModel,
  input: {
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
    readonly audioMuseAffinity: number;
  },
): Float64Array {
  const x = new Float64Array(FEATURE_COUNT);
  const time = decomposeLocalTime(input.timestampMs, input.tzOffsetMin);

  const globalPrior = smoothedRate(model.totalSkips, model.totalEvents, 0.28, 6);
  const platCounter = model.platformStats[input.platform];
  const platformPrior = smoothedRate(platCounter.skips, platCounter.plays, globalPrior, 5);
  const dpCounter = model.daypartStats[time.daypart];
  const daypartPrior = smoothedRate(dpCounter.skips, dpCounter.plays, globalPrior, 5);

  const ts = model.trackStats.get(input.trackKey);
  const as = model.artistStats.get(input.artistKey);
  const als = model.albumStats.get(input.albumKey);

  const artistRate = as ? smoothedRate(as.skips, as.plays, globalPrior, 4) : globalPrior;
  const artistPlatCounter = as?.platformStats[input.platform];
  const artistPlatformRate = artistPlatCounter
    ? smoothedRate(artistPlatCounter.skips, artistPlatCounter.plays, artistRate, 3)
    : artistRate;

  const albumRate = als ? smoothedRate(als.skips, als.plays, artistRate, 4) : artistRate;

  const trackRate = ts ? smoothedRate(ts.skips, ts.plays, artistRate, 3) : artistRate;
  const trackPlatCounter = ts?.platformStats[input.platform];
  const trackPlatformRate = trackPlatCounter
    ? smoothedRate(trackPlatCounter.skips, trackPlatCounter.plays, trackRate, 2.5)
    : trackRate;
  const trackDpCounter = ts?.daypartStats[time.daypart];
  const trackDaypartRate = trackDpCounter
    ? smoothedRate(trackDpCounter.skips, trackDpCounter.plays, trackRate, 2.5)
    : trackRate;

  const manualStrength = ts ? Math.log1p(ts.manualPlays) / 3 : 0;
  const autoSkipDev =
    ts && ts.autoPlays > 0
      ? smoothedRate(ts.autoSkips, ts.autoPlays, globalPrior, 2) - globalPrior
      : 0;
  const inactivityDays = Math.max(0, input.inactivityGapMs / MS_PER_DAY);
  const inactivityScore = Math.min(2, Math.log1p(inactivityDays) / 2.5);
  const bigQueueDormancy =
    input.queueLength >= 40 ? Math.min(1, Math.log1p(input.queueLength) / 6) : 0;

  const trackVolDelta =
    ts && ts.volSamples > 0
      ? ts.volDeltaSum / ts.volSamples
      : as && as.volSamples > 0
        ? as.volDeltaSum / as.volSamples
        : 0;
  const trackVolOpening = ts && ts.volSamples > 0 ? ts.volOpeningSum / ts.volSamples : 0;
  const trackVolClimax = ts && ts.volSamples > 0 ? ts.volClimaxSum / ts.volSamples : 0;
  const trackVolFluct = ts && ts.volSamples > 0 ? Math.min(1.5, ts.volFluctSum / ts.volSamples) : 0;

  const baseLogit = logit(globalPrior);
  x[0] = 1;
  x[1] = logit(trackRate) - baseLogit;
  x[2] = logit(trackPlatformRate) - baseLogit;
  x[3] = logit(trackDaypartRate) - baseLogit;
  x[4] = logit(artistRate) - baseLogit;
  x[5] = logit(artistPlatformRate) - baseLogit;
  x[6] = logit(albumRate) - baseLogit;
  x[7] = manualStrength;
  x[8] = autoSkipDev;
  x[9] = inactivityScore;
  x[10] = bigQueueDormancy;
  x[11] = trackVolDelta;
  x[12] = trackVolOpening;
  x[13] = trackVolClimax;
  x[14] = trackVolFluct;
  x[15] = Math.min(5, input.sessionSkipStreak) / 3;
  x[16] = Math.min(3, Math.log1p(input.sessionTrackIndex) / 2);
  x[17] = input.sameArtist ? 1 : 0;
  x[18] = input.sameAlbum ? 1 : 0;
  x[19] = input.isFavorite ? 1 : 0;
  x[20] = Math.min(2, Math.log1p(Math.max(0, input.durationMs) / 60_000) / 2);
  x[21] = Math.max(0, Math.min(1, input.audioMuseAffinity));

  // Platform indicators & platform prior deviation [22..25]
  x[22] = input.platform === "web" ? 1 : 0;
  x[23] = input.platform === "desktop" ? 1 : 0;
  x[24] = input.platform === "mobile" ? 1 : 0;
  x[25] = logit(platformPrior) - baseLogit;

  // Temporal cyclical encodings [26..35]
  x[26] = Math.sin((TWO_PI * time.hourFloat) / 24);
  x[27] = Math.cos((TWO_PI * time.hourFloat) / 24);
  x[28] = Math.sin((TWO_PI * time.dayOfWeek) / 7);
  x[29] = Math.cos((TWO_PI * time.dayOfWeek) / 7);
  x[30] = time.isWeekend ? 1 : 0;
  x[31] = Math.sin((TWO_PI * (time.dayOfMonth - 1)) / 31);
  x[32] = Math.cos((TWO_PI * (time.dayOfMonth - 1)) / 31);
  x[33] = Math.sin(TWO_PI * time.yearProgress);
  x[34] = Math.cos(TWO_PI * time.yearProgress);
  x[35] = logit(daypartPrior) - baseLogit;

  // Daypart one-hot [36..43]
  const dpIdx = DAYPARTS.indexOf(time.daypart);
  if (dpIdx >= 0) x[36 + dpIdx] = 1;

  // Quarter [44..46] + Half-year (biannual) [47]
  if (time.quarter === 1) x[44] = 1;
  else if (time.quarter === 2) x[45] = 1;
  else if (time.quarter === 3) x[46] = 1;
  x[47] = time.halfYear === 2 ? 1 : 0;

  return x;
}

function dot(w: Float64Array, x: Float64Array): number {
  let s = 0;
  for (let i = 0; i < w.length; i += 1) {
    s += w[i]! * x[i]!;
  }
  return s;
}

function updateWeightsOnline(
  weights: Float64Array,
  gradSq: Float64Array,
  x: Float64Array,
  label: number,
  learningRate = 0.16,
  l2 = 0.004,
): number {
  const pred = sigmoid(dot(weights, x));
  const err = pred - label;
  for (let i = 0; i < weights.length; i += 1) {
    const xi = x[i]!;
    if (xi === 0 && i !== 0) continue;
    const reg = i === 0 ? 0 : l2 * weights[i]!;
    const g = err * xi + reg;
    gradSq[i] = gradSq[i]! + g * g;
    weights[i] = weights[i]! - (learningRate * g) / Math.sqrt(gradSq[i]!);
  }
  return pred;
}

function mutableModel(model: SkipIntelligenceModel): {
  -readonly [K in keyof SkipIntelligenceModel]: SkipIntelligenceModel[K];
} {
  return model as { -readonly [K in keyof SkipIntelligenceModel]: SkipIntelligenceModel[K] };
}

/**
 * Ingests a single playback outcome event in online fashion: first scores the
 * event with the current parameters (leak-free prequential evaluation), updates
 * the online logistic regression weights, and updates hierarchical entity priors.
 */
export function observePlaybackTelemetry(
  model: SkipIntelligenceModel,
  event: PlaybackTelemetryEvent,
  options?: {
    readonly previousArtist?: string | null;
    readonly previousAlbum?: string | null;
    readonly isFavorite?: boolean;
  },
): SkipIntelligenceModel {
  const m = mutableModel(model);
  const trackKey = event.trackId
    ? String(event.trackId)
    : normalizeKey(`${event.artist}::${event.title}`);
  const artistKey = normalizeKey(event.artist || "unknown");
  const albumKey = normalizeKey(event.album || "unknown");
  const skipped = isSkipOutcome(event.outcome);
  const completed = event.outcome === "completed";
  const label = skipped ? 1 : 0;
  const time = decomposeLocalTime(event.endedAtMs, event.tzOffsetMin);

  const prevArtist = options?.previousArtist ? normalizeKey(options.previousArtist) : null;
  const prevAlbum = options?.previousAlbum ? normalizeKey(options.previousAlbum) : null;

  const existingTrack = m.trackStats.get(trackKey);
  const inactivityGapMs =
    event.inactivityGapMs > 0
      ? event.inactivityGapMs
      : existingTrack &&
          existingTrack.lastPlayedAtMs > 0 &&
          event.startedAtMs > existingTrack.lastPlayedAtMs
        ? event.startedAtMs - existingTrack.lastPlayedAtMs
        : 0;

  const x = buildFeatureVector(m, {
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
    inactivityGapMs,
    sameArtist: prevArtist !== null && prevArtist === artistKey,
    sameAlbum: prevAlbum !== null && prevAlbum === albumKey,
    isFavorite: options?.isFavorite === true,
    audioMuseAffinity: event.audioMuseAffinity ?? 0,
  });

  // Only train discriminative weights on definitive skip vs completed/switched plays.
  if (event.outcome !== "interrupted") {
    const pred = updateWeightsOnline(m.weights, m.gradSq, x, label);
    if (m.totalEvents >= 5) {
      m.evalCount += 1;
      if ((pred >= 0.5 ? 1 : 0) === label) m.evalCorrect += 1;
      const diff = pred - label;
      m.evalBrierSum += diff * diff;
    }
  }

  // Update global counters.
  m.totalEvents += 1;
  if (skipped) m.totalSkips += 1;
  if (completed) m.totalCompleted += 1;
  m.totalPlaytimeMs += Math.max(0, event.playedMs);

  const manual = isManualTrigger(event.playTrigger);
  if (manual) {
    m.manualPlays += 1;
    if (skipped) m.manualSkips += 1;
  } else {
    m.autoPlays += 1;
    if (skipped) m.autoSkips += 1;
  }

  m.platformStats[event.platform].plays += 1;
  if (skipped) m.platformStats[event.platform].skips += 1;

  m.daypartStats[time.daypart].plays += 1;
  if (skipped) m.daypartStats[time.daypart].skips += 1;

  const dowBucket = m.dayOfWeekStats[time.dayOfWeek]!;
  dowBucket.plays += 1;
  if (skipped) dowBucket.skips += 1;

  const qBucket = m.quarterStats[time.quarter - 1]!;
  qBucket.plays += 1;
  if (skipped) qBucket.skips += 1;

  if (skipped) {
    m.globalZoneSkips[event.songZone] += 1;
    m.globalFlowSkips[event.audioFlow] += 1;
    m.globalSkipSourceCounts[event.skipSource] += 1;
    m.globalSkipRatioSum += Math.max(0, Math.min(1, event.completionRatio));
  }

  m.volArtifacts += Math.max(0, event.volumeArtifactCount);
  if (typeof event.volumeDelta === "number" && Number.isFinite(event.volumeDelta)) {
    m.volSamples += 1;
    m.volDeltaSum += event.volumeDelta;
    m.volOpeningSum += event.volumeDeltaOpening ?? 0;
    m.volClimaxSum += event.volumeDeltaClimax ?? 0;
    m.volFluctSum += event.volumeFluctuation ?? 0;
  }

  // Update track stats.
  let ts = m.trackStats.get(trackKey);
  if (!ts) {
    ts = createTrackStats();
    m.trackStats.set(trackKey, ts);
  }
  ts.plays += 1;
  if (skipped) ts.skips += 1;
  if (completed) ts.completed += 1;
  if (manual) ts.manualPlays += 1;
  else {
    ts.autoPlays += 1;
    if (skipped) ts.autoSkips += 1;
  }
  ts.lastPlayedAtMs = Math.max(ts.lastPlayedAtMs, event.endedAtMs);
  ts.totalPlayedMs += Math.max(0, event.playedMs);
  ts.platformStats[event.platform].plays += 1;
  if (skipped) ts.platformStats[event.platform].skips += 1;
  ts.daypartStats[time.daypart].plays += 1;
  if (skipped) ts.daypartStats[time.daypart].skips += 1;
  if (skipped) {
    ts.zoneSkips[event.songZone] += 1;
    ts.flowSkips[event.audioFlow] += 1;
    ts.skipRatioSum += Math.max(0, Math.min(1, event.completionRatio));
  }
  if (typeof event.volumeDelta === "number" && Number.isFinite(event.volumeDelta)) {
    ts.volSamples += 1;
    ts.volDeltaSum += event.volumeDelta;
    ts.volOpeningSum += event.volumeDeltaOpening ?? 0;
    ts.volClimaxSum += event.volumeDeltaClimax ?? 0;
    ts.volFluctSum += event.volumeFluctuation ?? 0;
  }

  // Update artist stats.
  let as = m.artistStats.get(artistKey);
  if (!as) {
    as = createEntityStats();
    m.artistStats.set(artistKey, as);
  }
  as.plays += 1;
  if (skipped) as.skips += 1;
  if (manual) as.manualPlays += 1;
  else as.autoPlays += 1;
  as.platformStats[event.platform].plays += 1;
  if (skipped) as.platformStats[event.platform].skips += 1;
  if (skipped) {
    as.zoneSkips[event.songZone] += 1;
    as.flowSkips[event.audioFlow] += 1;
    as.skipRatioSum += Math.max(0, Math.min(1, event.completionRatio));
  }
  if (typeof event.volumeDelta === "number" && Number.isFinite(event.volumeDelta)) {
    as.volSamples += 1;
    as.volDeltaSum += event.volumeDelta;
  }

  // Update album stats.
  let als = m.albumStats.get(albumKey);
  if (!als) {
    als = createEntityStats();
    m.albumStats.set(albumKey, als);
  }
  als.plays += 1;
  if (skipped) als.skips += 1;
  if (manual) als.manualPlays += 1;
  else als.autoPlays += 1;
  als.platformStats[event.platform].plays += 1;
  if (skipped) als.platformStats[event.platform].skips += 1;
  if (skipped) {
    als.zoneSkips[event.songZone] += 1;
    als.flowSkips[event.audioFlow] += 1;
    als.skipRatioSum += Math.max(0, Math.min(1, event.completionRatio));
  }

  return m;
}

/**
 * Fits a fresh SkipIntelligenceModel chronologically from persisted/synced events.
 */
export function fitSkipIntelligenceModel(
  events: ReadonlyArray<PlaybackTelemetryEvent>,
  favoriteIds?: ReadonlySet<TrackId>,
): SkipIntelligenceModel {
  const model = createSkipIntelligenceModel();
  if (events.length === 0) return model;

  const sorted = [...events].sort((a, b) => a.endedAtMs - b.endedAtMs);
  let prevArtist: string | null = null;
  let prevAlbum: string | null = null;
  for (const event of sorted) {
    observePlaybackTelemetry(model, event, {
      previousArtist: prevArtist,
      previousAlbum: prevAlbum,
      isFavorite: event.trackId !== undefined && favoriteIds?.has(event.trackId) === true,
    });
    prevArtist = event.artist;
    prevAlbum = event.album;
  }
  return model;
}

function pickTopZone(
  trackZones: Record<PlaybackSongZone, number> | undefined,
  artistZones: Record<PlaybackSongZone, number> | undefined,
  globalZones: Record<PlaybackSongZone, number>,
): PlaybackSongZone {
  let bestZone: PlaybackSongZone = "opening";
  let bestScore = -1;
  for (const zone of SONG_ZONES) {
    const score =
      (trackZones?.[zone] ?? 0) * 4 + (artistZones?.[zone] ?? 0) * 1.5 + globalZones[zone] * 0.4;
    if (score > bestScore) {
      bestScore = score;
      bestZone = zone;
    }
  }
  return bestZone;
}

function pickTopFlow(
  trackFlows: Record<PlaybackAudioFlow, number> | undefined,
  artistFlows: Record<PlaybackAudioFlow, number> | undefined,
  globalFlows: Record<PlaybackAudioFlow, number>,
): PlaybackAudioFlow {
  let bestFlow: PlaybackAudioFlow = "unknown";
  let bestScore = 0;
  for (const flow of AUDIO_FLOWS) {
    if (flow === "unknown") continue;
    const score =
      (trackFlows?.[flow] ?? 0) * 4 + (artistFlows?.[flow] ?? 0) * 1.5 + globalFlows[flow] * 0.4;
    if (score > bestScore) {
      bestScore = score;
      bestFlow = flow;
    }
  }
  return bestFlow;
}

/**
 * Predicts both skip probability and expected skip timing (song zone, percent,
 * audio flow) for a candidate track in the current platform/time/session context.
 */
export function predictTrackSkip(
  model: SkipIntelligenceModel,
  track: SkipTrackFeatureInput,
  context: SkipModelContext,
): TrackSkipPrediction {
  const trackKey = String(track.id);
  const artistKey = normalizeKey(track.artist);
  const albumKey = normalizeKey(track.album);
  const ts = model.trackStats.get(trackKey);
  const as = model.artistStats.get(artistKey);
  const prevArtist = context.previousArtist ? normalizeKey(context.previousArtist) : null;
  const prevAlbum = context.previousAlbum ? normalizeKey(context.previousAlbum) : null;
  const isFavorite = track.isFavorite ?? context.favoriteIds?.has(track.id) ?? false;
  const audioMuseAffinity = track.audioMuseAffinity ?? context.tasteAffinities?.get(trackKey) ?? 0;
  const inactivityGapMs =
    ts && ts.lastPlayedAtMs > 0 && context.nowMs > ts.lastPlayedAtMs
      ? context.nowMs - ts.lastPlayedAtMs
      : 0;

  const x = buildFeatureVector(model, {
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
    audioMuseAffinity,
  });

  const skipProbability = sigmoid(dot(model.weights, x));
  const globalPrior = smoothedRate(model.totalSkips, model.totalEvents, 0.28, 6);
  const trackPlat = ts?.platformStats[context.platform];
  const platformSkipRate = trackPlat
    ? smoothedRate(trackPlat.skips, trackPlat.plays, globalPrior, 2)
    : smoothedRate(
        model.platformStats[context.platform].skips,
        model.platformStats[context.platform].plays,
        globalPrior,
        4,
      );

  const expectedSkipZone = pickTopZone(ts?.zoneSkips, as?.zoneSkips, model.globalZoneSkips);
  const expectedAudioFlow = pickTopFlow(ts?.flowSkips, as?.flowSkips, model.globalFlowSkips);

  const globalMeanSkipRatio =
    model.totalSkips > 0 ? model.globalSkipRatioSum / model.totalSkips : 0.18;
  const artistMeanSkipRatio = as && as.skips > 0 ? as.skipRatioSum / as.skips : globalMeanSkipRatio;
  const expectedSkipRatio =
    ts && ts.skips > 0
      ? (ts.skipRatioSum + artistMeanSkipRatio * 2) / (ts.skips + 2)
      : artistMeanSkipRatio;

  const evidence = (ts?.plays ?? 0) * 2 + (as?.plays ?? 0) * 0.5 + model.totalEvents * 0.05;
  const confidence = Math.min(1, evidence / 12);

  const reasons: Array<string> = [];
  if (ts && ts.skips >= 2 && ts.skips / Math.max(1, ts.plays) >= 0.5) {
    reasons.push(`Skipped ${ts.skips}/${ts.plays} plays`);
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
    reasons.push("Matches recent AudioMuse taste");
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

const DOW_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/**
 * Produces a full breakdown of how frequently and when the user skips across
 * platforms, dayparts, weekdays, quarters, song zones, audio flows, skip sources,
 * manual vs auto recurrence, and volume dynamics.
 */
export function buildSkipFrequencyReport(
  model: SkipIntelligenceModel,
  context: SkipModelContext,
): SkipFrequencyReport {
  const overallSkipRate = model.totalEvents > 0 ? model.totalSkips / model.totalEvents : 0;
  const time = decomposeLocalTime(context.nowMs, context.tzOffsetMin);

  // Predict baseline skip rate for a neutral track in the current platform/time/streak context.
  const neutralVec = buildFeatureVector(model, {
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
    audioMuseAffinity: 0,
  });
  const currentContextSkipRate =
    model.totalEvents > 0 ? sigmoid(dot(model.weights, neutralVec)) : 0;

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

  const expectedSkipZone = pickTopZone(undefined, undefined, model.globalZoneSkips);
  const expectedSkipPercent =
    model.totalSkips > 0 ? Math.round((model.globalSkipRatioSum / model.totalSkips) * 100) : 0;

  // Compute expected tracks between skips from overall rate.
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
      model.daypartStats[time.daypart].plays > 0 ? currentContextSkipRate : overallSkipRate,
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
  };
}

/**
 * Computes per-track skip probabilities and AudioMuse/inactivity taste boosts
 * ready to pass directly into `applyTieredShuffle`.
 */
export function scoreTracksForSmartShuffle<T extends SkipTrackFeatureInput>(
  model: SkipIntelligenceModel,
  tracks: ReadonlyArray<T>,
  context: SkipModelContext,
): {
  readonly skipScoreByTrackId: Map<TrackId, number>;
  readonly tasteBoostByTrackId: Map<TrackId, number>;
} {
  const skipScoreByTrackId = new Map<TrackId, number>();
  const tasteBoostByTrackId = new Map<TrackId, number>();
  if (model.totalEvents === 0 && (!context.tasteAffinities || context.tasteAffinities.size === 0)) {
    return { skipScoreByTrackId, tasteBoostByTrackId };
  }
  for (const track of tracks) {
    const pred = predictTrackSkip(model, track, context);
    skipScoreByTrackId.set(track.id, pred.skipProbability);
    const affinity = track.audioMuseAffinity ?? context.tasteAffinities?.get(String(track.id)) ?? 0;
    const dormancyBoost =
      (context.queueLength ?? tracks.length) >= 30 && pred.inactivityDays >= 14
        ? Math.min(0.25, Math.log1p(pred.inactivityDays) / 16)
        : 0;
    const manualBoost = Math.min(0.25, Math.log1p(pred.manualPlayCount) / 8);
    tasteBoostByTrackId.set(track.id, Math.min(1, affinity * 0.65 + dormancyBoost + manualBoost));
  }
  return { skipScoreByTrackId, tasteBoostByTrackId };
}

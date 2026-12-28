import type { PlaybackPlatform, TrackId } from "@grace/contracts";
import { MS_PER_DAY } from "./calendar.ts";
import {
  computeFavoriteComfortSignal,
  computePreSilenceProximity,
  DAYPARTS,
  decomposeLocalTime,
  PLATFORMS,
  type Daypart,
  type LocalTimeDecomposition,
  type PlaybackMlSuite,
  type SkipModelContext,
  type SkipTrackFeatureInput,
} from "./playbackMl.ts";

const TWO_PI = Math.PI * 2;
const MS_PER_HOUR = 3_600_000;
const EXPOSURE_TAU_HOURS = 36;
const MOMENTUM_TAU_HOURS = 30 * 24;
type TrackStatsLike = NonNullable<ReturnType<PlaybackMlSuite["trackStats"]["get"]>>;

function computeFatigueCooldownPenalty(ts: TrackStatsLike | undefined, nowMs: number): number {
  if (!ts || ts.fatigueCooldownUntilMs <= 0 || ts.lastFatigueSkipAtMs <= 0) return 0;
  if (nowMs <= ts.lastFatigueSkipAtMs) return 1;
  const tau = Math.max(MS_PER_HOUR, ts.fatigueCooldownTauMs);
  if (nowMs >= ts.fatigueCooldownUntilMs + tau * 2) return 0;
  const elapsed = nowMs - ts.lastFatigueSkipAtMs;
  return Math.max(0, Math.min(1, Math.exp(-elapsed / tau)));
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

function normalizedTrackKeys(track: { readonly artist: string; readonly album: string }): {
  readonly artistKey: string;
  readonly albumKey: string;
} {
  const artistRaw = track.artist || "unknown";
  const albumRaw = track.album || "unknown";
  return {
    artistKey: normalizeKey(artistRaw),
    albumKey: normalizeKey(`${artistRaw}\0${albumRaw}`),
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
  model: PlaybackMlSuite,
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
  const as = model.artistStats.get(artistKey);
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
  model: PlaybackMlSuite,
  albumKey: string,
  globalPrior: number,
  globalCompletion: number,
  prevAlbum: string | null,
): AlbumScoringTerms {
  const als = model.albumStats.get(albumKey);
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
  ts: TrackStatsLike | undefined;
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
  artistCache: Map<string, ArtistScoringTerms>,
  albumCache: Map<string, AlbumScoringTerms>,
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
  const { daypartPrior, logitDaypartPrior, globalCompletion, prevArtist, prevAlbum } = prep;
  const { preSilenceProximity, denomPreSilencePlays } = prep;
  const wSkip = model.weights;
  const wSug = model.suggestionWeights;
  const wShuf = model.shuffleWeights;

  const trackKey = String(track.id);
  const { artistKey, albumKey } = normalizedTrackKeys(track);
  const isFavorite = track.isFavorite ?? favoriteIds?.has(track.id) ?? false;
  const favAddedAt = track.favoriteAddedAtMs ?? favoriteAddedAtMap?.get(track.id);
  const favoriteComfort = computeFavoriteComfortSignal(isFavorite, favAddedAt, nowMs);
  const audioMuseAffinity =
    audioMuseAffinityOverride ?? track.audioMuseAffinity ?? tasteAffinities?.get(trackKey) ?? 0;

  const ts = model.trackStats.get(trackKey);
  let artistTerms = artistCache.get(artistKey);
  if (artistTerms === undefined) {
    artistTerms = computeArtistScoringTerms(
      model,
      artistKey,
      globalPrior,
      platformPrior,
      globalCompletion,
      platform,
      prevArtist,
      preSilenceProximity,
      denomPreSilencePlays,
      basePreRate,
    );
    artistCache.set(artistKey, artistTerms);
  }
  let albumTerms = albumCache.get(albumKey);
  if (albumTerms === undefined) {
    albumTerms = computeAlbumScoringTerms(
      model,
      albumKey,
      globalPrior,
      globalCompletion,
      prevAlbum,
    );
    albumCache.set(albumKey, albumTerms);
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
  const artistCompletion = artistTerms.artistCompletion;
  const albumCompletion = albumTerms.albumCompletion;
  const sameArtistNum = artistTerms.sameArtistNum;
  const sameAlbumNum = albumTerms.sameAlbumNum;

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
  const durNorm = Math.min(1, Math.log1p(Math.max(0, track.durationMs) / 60_000) * INV_LOG_12);
  const clampedAffinity = Math.max(-1, Math.min(1, audioMuseAffinity));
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

export function referenceScoreTracksForSmartShuffle<T extends SkipTrackFeatureInput>(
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

  if (
    model.totalEvents === 0 &&
    model.federatedRound === 0 &&
    model.priorsTotalPlays === 0 &&
    model.trackStats.size === 0 &&
    (!context.tasteAffinities || context.tasteAffinities.size === 0) &&
    (!context.favoriteIds || context.favoriteIds.size === 0)
  ) {
    return { skipScoreByTrackId, shuffleScoreByTrackId, tasteBoostByTrackId };
  }

  const prep = prepareBatchScoringContext(model, context, context.queueLength ?? 0);
  const { time, globalPrior, logitGlobalPrior, platformPrior, logitPlatformPrior } = prep;
  const { daypartPrior, logitDaypartPrior, globalCompletion, prevArtist, prevAlbum } = prep;
  const { preSilenceProximity, denomAllPlays, denomPreSilencePlays } = prep;
  const basePreRate = denomPreSilencePlays / denomAllPlays;
  const artistCache = new Map<string, ArtistScoringTerms>();
  const albumCache = new Map<string, AlbumScoringTerms>();
  const wSkip = model.weights;
  const wShuf = model.shuffleWeights;
  const favoriteIds = context.favoriteIds;
  const favoriteAddedAtMap = context.favoriteAddedAtMs;
  const tasteAffinities = context.tasteAffinities;
  const platform = context.platform;
  const nowMs = context.nowMs;
  const effectiveQueueLen = context.queueLength ?? tracks.length;

  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    const trackKey = String(track.id);
    const { artistKey, albumKey } = normalizedTrackKeys(track);
    const isFavorite = track.isFavorite ?? favoriteIds?.has(track.id) ?? false;
    const favAddedAt = track.favoriteAddedAtMs ?? favoriteAddedAtMap?.get(track.id);
    const favoriteComfort = computeFavoriteComfortSignal(isFavorite, favAddedAt, nowMs);
    const affinity = track.audioMuseAffinity ?? tasteAffinities?.get(trackKey) ?? 0;
    const ts = model.trackStats.get(trackKey);
    let artistTerms = artistCache.get(artistKey);
    if (artistTerms === undefined) {
      artistTerms = computeArtistScoringTerms(
        model,
        artistKey,
        globalPrior,
        platformPrior,
        globalCompletion,
        platform,
        prevArtist,
        preSilenceProximity,
        denomPreSilencePlays,
        basePreRate,
      );
      artistCache.set(artistKey, artistTerms);
    }
    let albumTerms = albumCache.get(albumKey);
    if (albumTerms === undefined) {
      albumTerms = computeAlbumScoringTerms(
        model,
        albumKey,
        globalPrior,
        globalCompletion,
        prevAlbum,
      );
      albumCache.set(albumKey, albumTerms);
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
    const artistCompletion = artistTerms.artistCompletion;
    const albumCompletion = albumTerms.albumCompletion;
    const sameArtistNum = artistTerms.sameArtistNum;
    const sameAlbumNum = albumTerms.sameAlbumNum;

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
    const durNorm = Math.min(1, Math.log1p(Math.max(0, track.durationMs) / 60_000) * INV_LOG_12);
    const clampedAffinity = Math.max(-1, Math.min(1, affinity));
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
    skipScoreByTrackId.set(track.id, skipProbability);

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

    shuffleScoreByTrackId.set(
      track.id,
      Math.max(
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
      ),
    );

    const inactivityDays = Math.round((inactivityGapMs / MS_PER_DAY) * 10) / 10;
    const dormancyBoost =
      effectiveQueueLen >= 30 && inactivityDays >= 14
        ? Math.min(0.25, Math.log1p(inactivityDays) / 16)
        : 0;
    const manualBoost = Math.min(0.25, Math.log1p(ts?.manualPlays ?? 0) / 8);
    tasteBoostByTrackId.set(
      track.id,
      Math.min(1, affinity * 0.65 + dormancyBoost + manualBoost + preSilenceBoost),
    );
  }

  return { skipScoreByTrackId, shuffleScoreByTrackId, tasteBoostByTrackId };
}

export interface ReferenceSuggestionScore {
  readonly id: TrackId;
  readonly score: number;
  readonly suggestionScore: number;
  readonly shuffleScore: number;
  readonly skipProbability: number;
  readonly confidence: number;
}

export function referenceScoreTracksForSuggestions<T extends SkipTrackFeatureInput>(
  model: PlaybackMlSuite,
  tracks: ReadonlyArray<T>,
  context: SkipModelContext,
): Array<ReferenceSuggestionScore> {
  const prep = prepareBatchScoringContext(model, context, context.queueLength ?? 0);
  const basePreRate = prep.denomPreSilencePlays / prep.denomAllPlays;
  const artistCache = new Map<string, ArtistScoringTerms>();
  const albumCache = new Map<string, AlbumScoringTerms>();
  const scratch = createSuggestionScoreScratch();
  const platform = context.platform;
  const nowMs = context.nowMs;
  const favoriteIds = context.favoriteIds;
  const favoriteAddedAtMap = context.favoriteAddedAtMs;
  const tasteAffinities = context.tasteAffinities;
  const modelBaseEvidence = model.totalEvents * 0.05 + (model.federatedRound > 0 ? 1.5 : 0);
  const results = tracks.map((track) => {
    const score = evaluateTrackSuggestionScore(
      model,
      prep,
      basePreRate,
      artistCache,
      albumCache,
      platform,
      nowMs,
      favoriteIds,
      favoriteAddedAtMap,
      tasteAffinities,
      track,
      undefined,
      scratch,
    );
    const ts = scratch.ts;
    const localTrackPlays = ts ? Math.max(0, ts.plays - ts.priorPlays) : 0;
    const evidence = localTrackPlays * 2 + scratch.localArtistPlays * 0.5 + modelBaseEvidence;
    return {
      id: track.id,
      score,
      suggestionScore: scratch.suggestionScore,
      shuffleScore: scratch.shuffleScore,
      skipProbability: scratch.skipProbability,
      confidence: Math.min(1, evidence / 12),
    };
  });
  results.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  return results;
}

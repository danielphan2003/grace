import type { TrackId } from "@grace/contracts";
import { deterministicShuffle } from "./playback.ts";

const MS_PER_DAY = 86_400_000;

export type ShuffleMode = "classic" | "tiered";
export type ShuffleTierSource = "favorites" | "library";
export type ShuffleTierOrder = "random" | "recent";

export interface ShuffleTierRule {
  readonly id: string;
  readonly source: ShuffleTierSource;
  readonly order: ShuffleTierOrder;
  /**
   * Optional recency window measured in ISO week-of-year distance from the current
   * ISO week (`null` matches all tracks in the tier's source).
   */
  readonly withinWeeks: number | null;
}

export interface ShuffleConfig {
  readonly mode: ShuffleMode;
  readonly tiers: ReadonlyArray<ShuffleTierRule>;
  /**
   * When enabled (default `true` in tiered mode), randomized tiers softly weight
   * tracks using the on-device Skip Intelligence ML model and AudioMuse taste
   * affinity. Bypassed temporarily when long-pressing Shuffle.
   */
  readonly smartSkipAvoidance?: boolean;
}

export const DEFAULT_SHUFFLE_TIERS: ReadonlyArray<ShuffleTierRule> = [
  { id: "tier_fav_1w", source: "favorites", order: "random", withinWeeks: 1 },
  { id: "tier_lib_all", source: "library", order: "random", withinWeeks: null },
];

export const DEFAULT_SHUFFLE_CONFIG: ShuffleConfig = {
  mode: "classic",
  tiers: DEFAULT_SHUFFLE_TIERS,
  smartSkipAvoidance: true,
};

export interface IsoWeekInfo {
  readonly isoYear: number;
  readonly isoWeek: number;
  /** Monotonic Monday-aligned ISO week index since 1970-W01. */
  readonly weekSerial: number;
}

function gregorianYearAndDayOfYear(daysSinceEpoch: number): {
  readonly year: number;
  readonly dayOfYear: number;
} {
  // Howard Hinnant's civil_from_days algorithm (exact Gregorian calendar, zero Date allocation).
  const z = daysSinceEpoch + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097; // [0, 146096]
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1_460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100)); // [0, 365] from Mar 1
  const mp = Math.floor((5 * doy + 2) / 153); // [0, 11]
  const m = mp < 10 ? mp + 3 : mp - 9; // [1, 12]
  const year = y + (m <= 2 ? 1 : 0);
  // Jan 1 of `year` in daysSinceEpoch:
  const yPrev = year - 1;
  const jan1Era = Math.floor((yPrev >= 0 ? yPrev : yPrev - 399) / 400);
  const jan1Yoe = yPrev - jan1Era * 400;
  const jan1Days =
    jan1Era * 146_097 +
    365 * jan1Yoe +
    Math.floor(jan1Yoe / 4) -
    Math.floor(jan1Yoe / 100) +
    306 -
    719_468;
  return { year, dayOfYear: daysSinceEpoch - jan1Days };
}

/**
 * Computes ISO-8601 week-of-year (`isoYear`, `isoWeek` 1..53) and a monotonic
 * Monday-aligned `weekSerial` for stable week boundaries and ordering across years.
 */
export function getIsoWeekInfo(timestampMs: number): IsoWeekInfo {
  const safeMs = Number.isFinite(timestampMs) ? timestampMs : 0;
  const daySerial = Math.floor(safeMs / MS_PER_DAY);
  // 1970-01-01 (daySerial 0) was Thursday of 1970-W01 (Monday offset = 3).
  const weekSerial = Math.floor((daySerial + 3) / 7);
  const thursdayDaySerial = weekSerial * 7;
  const { year: isoYear, dayOfYear } = gregorianYearAndDayOfYear(thursdayDaySerial);
  const isoWeek = Math.floor(dayOfYear / 7) + 1;
  return { isoYear, isoWeek, weekSerial };
}

export function sanitizeShuffleConfig(raw: unknown): ShuffleConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return DEFAULT_SHUFFLE_CONFIG;
  }
  const rec = raw as Record<string, unknown>;
  const mode: ShuffleMode = rec.mode === "tiered" ? "tiered" : "classic";
  const rawTiers = Array.isArray(rec.tiers) ? rec.tiers : [];
  const tiers: Array<ShuffleTierRule> = [];
  for (let i = 0; i < rawTiers.length; i += 1) {
    const entry = rawTiers[i];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const t = entry as Record<string, unknown>;
    const source: ShuffleTierSource = t.source === "favorites" ? "favorites" : "library";
    const order: ShuffleTierOrder = t.order === "recent" ? "recent" : "random";
    const withinWeeks =
      typeof t.withinWeeks === "number" && Number.isInteger(t.withinWeeks) && t.withinWeeks >= 1
        ? Math.min(52, t.withinWeeks)
        : null;
    const id =
      typeof t.id === "string" && t.id.length > 0
        ? t.id
        : `tier_${i + 1}_${source}_${order}_${withinWeeks ?? "all"}`;
    tiers.push({ id, source, order, withinWeeks });
  }
  const hasSmartSkip = typeof rec.smartSkipAvoidance === "boolean";
  return {
    mode,
    tiers: tiers.length > 0 ? tiers : DEFAULT_SHUFFLE_TIERS,
    ...(hasSmartSkip ? { smartSkipAvoidance: rec.smartSkipAvoidance as boolean } : {}),
  };
}

export interface ShuffleTrackLike {
  readonly id: TrackId;
  readonly updatedAtMs: number;
}

export interface TieredShuffleOptions {
  readonly config: ShuffleConfig;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
  readonly seed: number;
  readonly nowMs: number;
  /** Temporary one-shot bypass (e.g., long-press Shuffle): ignores tiers and ML weights. */
  readonly ignoreTiering?: boolean;
  /** Optional predicted skip probabilities `[0, 1]` from on-device Skip Predictor model. */
  readonly skipScoreByTrackId?: ReadonlyMap<TrackId, number>;
  /** Optional predicted listen-quality + exploration scores `[0, 1]` from Shuffle Ranker model. */
  readonly shuffleScoreByTrackId?: ReadonlyMap<TrackId, number>;
  /** Optional positive taste/AudioMuse/dormancy boost `[0, 1]` per track. */
  readonly tasteBoostByTrackId?: ReadonlyMap<TrackId, number>;
}

function weightedDeterministicShuffle<T extends ShuffleTrackLike>(
  tracks: ReadonlyArray<T>,
  seed: number,
  skipScoreByTrackId?: ReadonlyMap<TrackId, number>,
  shuffleScoreByTrackId?: ReadonlyMap<TrackId, number>,
  tasteBoostByTrackId?: ReadonlyMap<TrackId, number>,
): Array<T> {
  if (
    tracks.length <= 1 ||
    ((!skipScoreByTrackId || skipScoreByTrackId.size === 0) &&
      (!shuffleScoreByTrackId || shuffleScoreByTrackId.size === 0) &&
      (!tasteBoostByTrackId || tasteBoostByTrackId.size === 0))
  ) {
    return deterministicShuffle(tracks, seed);
  }
  // Efraimidis-Spirakis weighted reservoir key: u^(1 / weight), higher key plays earlier.
  let state = seed >>> 0 || 0x9e3779b9;
  const nextU = (): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    // Map to (0, 1) open interval to avoid log(0).
    return (state + 0.5) / 4_294_967_296;
  };
  const keyed = tracks.map((track) => {
    const pSkip = skipScoreByTrackId?.get(track.id) ?? 0.25;
    const shuffleQuality = shuffleScoreByTrackId?.get(track.id);
    const taste = tasteBoostByTrackId?.get(track.id) ?? 0;
    const qualityTerm = shuffleQuality !== undefined ? (shuffleQuality - 0.5) * 0.75 : 0;
    const weight = Math.max(0.12, Math.min(2.2, 1 - 0.72 * pSkip + qualityTerm + 0.4 * taste));
    const key = Math.log(nextU()) / weight;
    return { track, key };
  });
  keyed.sort((a, b) => b.key - a.key);
  return keyed.map((entry) => entry.track);
}

/**
 * Orders a track list using either classic deterministic shuffle or user-configured
 * preference tiers with ISO week-of-year bucketing, optional on-device skip-ML
 * weighting, and one-shot tiering bypass (long-press Shuffle).
 */
export function applyTieredShuffle<T extends ShuffleTrackLike>(
  tracks: ReadonlyArray<T>,
  options: TieredShuffleOptions,
): Array<T> {
  if (tracks.length <= 1) return [...tracks];
  if (options.ignoreTiering === true) {
    return deterministicShuffle(tracks, options.seed);
  }
  const useSmartWeights = options.config.smartSkipAvoidance !== false;
  const skipMap = useSmartWeights ? options.skipScoreByTrackId : undefined;
  const shuffleMap = useSmartWeights ? options.shuffleScoreByTrackId : undefined;
  const tasteMap = useSmartWeights ? options.tasteBoostByTrackId : undefined;

  if (options.config.mode === "classic") {
    return weightedDeterministicShuffle(tracks, options.seed, skipMap, shuffleMap, tasteMap);
  }

  const tiers = options.config.tiers.length > 0 ? options.config.tiers : DEFAULT_SHUFFLE_TIERS;
  const currentWeekSerial = getIsoWeekInfo(options.nowMs).weekSerial;
  const claimed = new Set<TrackId>();
  const ordered: Array<T> = [];

  for (let tierIdx = 0; tierIdx < tiers.length; tierIdx += 1) {
    const tier = tiers[tierIdx]!;
    const candidates: Array<{
      readonly track: T;
      readonly ts: number | null;
      readonly weekSerial: number;
    }> = [];

    for (const track of tracks) {
      if (claimed.has(track.id)) continue;

      if (tier.source === "favorites") {
        if (!options.favoriteIds.has(track.id)) continue;
        const favTs = options.favoriteAddedAtMs.get(track.id) ?? null;
        if (tier.withinWeeks !== null) {
          if (favTs === null) continue;
          const favWeek = getIsoWeekInfo(favTs).weekSerial;
          const weekDiff = currentWeekSerial - favWeek;
          if (weekDiff > tier.withinWeeks) continue;
          candidates.push({ track, ts: favTs, weekSerial: favWeek });
        } else {
          const favWeek = favTs !== null ? getIsoWeekInfo(favTs).weekSerial : -1;
          candidates.push({ track, ts: favTs, weekSerial: favWeek });
        }
      } else {
        const trackTs = track.updatedAtMs;
        const trackWeek = getIsoWeekInfo(trackTs).weekSerial;
        if (tier.withinWeeks !== null) {
          const weekDiff = currentWeekSerial - trackWeek;
          if (weekDiff > tier.withinWeeks) continue;
        }
        candidates.push({ track, ts: trackTs, weekSerial: trackWeek });
      }
    }

    if (candidates.length === 0) continue;

    if (tier.order === "recent") {
      candidates.sort((a, b) => {
        if (b.weekSerial !== a.weekSerial) return b.weekSerial - a.weekSerial;
        const tsA = a.ts ?? -1;
        const tsB = b.ts ?? -1;
        if (tsB !== tsA) return tsB - tsA;
        return a.track.id < b.track.id ? -1 : a.track.id > b.track.id ? 1 : 0;
      });
      for (const item of candidates) {
        claimed.add(item.track.id);
        ordered.push(item.track);
      }
    } else {
      const shuffled = weightedDeterministicShuffle(
        candidates.map((c) => c.track),
        options.seed + (tierIdx + 1) * 7919,
        skipMap,
        shuffleMap,
        tasteMap,
      );
      for (const track of shuffled) {
        claimed.add(track.id);
        ordered.push(track);
      }
    }
  }

  const remaining = tracks.filter((t) => !claimed.has(t.id));
  if (remaining.length > 0) {
    ordered.push(
      ...weightedDeterministicShuffle(
        remaining,
        options.seed + 99_991,
        skipMap,
        shuffleMap,
        tasteMap,
      ),
    );
  }

  return ordered;
}

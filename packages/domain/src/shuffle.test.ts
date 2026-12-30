import { TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import { deterministicShuffle } from "./playback.ts";
import {
  applyTieredShuffle,
  DEFAULT_SHUFFLE_CONFIG,
  DEFAULT_SHUFFLE_TIERS,
  getIsoWeekInfo,
  sanitizeShuffleConfig,
  type ShuffleConfig,
  type ShuffleTrackLike,
  type TieredShuffleOptions,
} from "./shuffle.ts";

const track = (id: string, updatedAtMs = 1_000) => ({
  id: TrackId.make(id),
  updatedAtMs,
});

function legacyWeightedDeterministicShuffle<T extends ShuffleTrackLike>(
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
  let state = seed >>> 0 || 0x9e3779b9;
  const nextU = (): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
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

function legacyApplyTieredShuffle<T extends ShuffleTrackLike>(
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
    return legacyWeightedDeterministicShuffle(tracks, options.seed, skipMap, shuffleMap, tasteMap);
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

    for (const item of tracks) {
      if (claimed.has(item.id)) continue;

      if (tier.source === "favorites") {
        if (!options.favoriteIds.has(item.id)) continue;
        const favTs = options.favoriteAddedAtMs.get(item.id) ?? null;
        if (tier.withinWeeks !== null) {
          if (favTs === null) continue;
          const favWeek = getIsoWeekInfo(favTs).weekSerial;
          const weekDiff = currentWeekSerial - favWeek;
          if (weekDiff > tier.withinWeeks) continue;
          candidates.push({ track: item, ts: favTs, weekSerial: favWeek });
        } else {
          const favWeek = favTs !== null ? getIsoWeekInfo(favTs).weekSerial : -1;
          candidates.push({ track: item, ts: favTs, weekSerial: favWeek });
        }
      } else {
        const trackTs = item.updatedAtMs;
        const trackWeek = getIsoWeekInfo(trackTs).weekSerial;
        if (tier.withinWeeks !== null) {
          const weekDiff = currentWeekSerial - trackWeek;
          if (weekDiff > tier.withinWeeks) continue;
        }
        candidates.push({ track: item, ts: trackTs, weekSerial: trackWeek });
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
      const shuffled = legacyWeightedDeterministicShuffle(
        candidates.map((c) => c.track),
        options.seed + (tierIdx + 1) * 7919,
        skipMap,
        shuffleMap,
        tasteMap,
      );
      for (const item of shuffled) {
        claimed.add(item.id);
        ordered.push(item);
      }
    }
  }

  const remaining = tracks.filter((t) => !claimed.has(t.id));
  if (remaining.length > 0) {
    ordered.push(
      ...legacyWeightedDeterministicShuffle(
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

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

describe("shuffle", () => {
  it("computes stable ISO-8601 week numbers across year boundaries", () => {
    const w52 = getIsoWeekInfo(Date.UTC(2026, 11, 21, 12, 0, 0)); // Mon Dec 21 2026
    expect(w52.isoYear).toBe(2026);
    expect(w52.isoWeek).toBe(52);

    const w53 = getIsoWeekInfo(Date.UTC(2026, 11, 28, 12, 0, 0)); // Mon Dec 28 2026
    expect(w53.isoYear).toBe(2026);
    expect(w53.isoWeek).toBe(53);
    expect(w53.weekSerial - w52.weekSerial).toBe(1);

    const w01 = getIsoWeekInfo(Date.UTC(2027, 0, 4, 12, 0, 0)); // Mon Jan 4 2027
    expect(w01.isoYear).toBe(2027);
    expect(w01.isoWeek).toBe(1);
    expect(w01.weekSerial - w53.weekSerial).toBe(1);
  });

  it("places 1-week favorites ahead of the rest of the library in default tiered mode", () => {
    const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0); // 2026-W52
    const recentFavA = track("fav_a");
    const recentFavB = track("fav_b");
    const oldFav = track("fav_old");
    const libA = track("lib_a");
    const libB = track("lib_b");

    const favoriteIds = new Set([recentFavA.id, recentFavB.id, oldFav.id]);
    const favoriteAddedAtMs = new Map<TrackId, number>([
      [recentFavA.id, Date.UTC(2026, 11, 22, 10, 0, 0)], // 2026-W52 (diff 0)
      [recentFavB.id, Date.UTC(2026, 11, 18, 10, 0, 0)], // 2026-W51 (diff 1)
      [oldFav.id, Date.UTC(2026, 10, 1, 10, 0, 0)], // 2026-W44 (diff 8)
    ]);

    const config: ShuffleConfig = { ...DEFAULT_SHUFFLE_CONFIG, mode: "tiered" };
    const result = applyTieredShuffle([libA, oldFav, recentFavA, libB, recentFavB], {
      config,
      favoriteIds,
      favoriteAddedAtMs,
      seed: 7,
      nowMs,
    });

    expect(
      result
        .slice(0, 2)
        .map((t) => t.id)
        .sort(),
    ).toEqual([recentFavA.id, recentFavB.id]);
    expect(
      result
        .slice(2)
        .map((t) => t.id)
        .sort(),
    ).toEqual([oldFav.id, libA.id, libB.id]);
  });

  it("supports multi-tier chronological 1w favorites, random 2w favorites, and random library", () => {
    const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0); // 2026-W52
    const favNewest = track("fav_newest");
    const favLastWeek = track("fav_last_week");
    const favTwoWeeksA = track("fav_2w_a");
    const favTwoWeeksB = track("fav_2w_b");
    const libTrack = track("lib_only");

    const favoriteIds = new Set([favNewest.id, favLastWeek.id, favTwoWeeksA.id, favTwoWeeksB.id]);
    const favoriteAddedAtMs = new Map<TrackId, number>([
      [favNewest.id, Date.UTC(2026, 11, 22, 15, 0, 0)], // W52 (diff 0)
      [favLastWeek.id, Date.UTC(2026, 11, 16, 15, 0, 0)], // W51 (diff 1)
      [favTwoWeeksA.id, Date.UTC(2026, 11, 9, 15, 0, 0)], // W50 (diff 2)
      [favTwoWeeksB.id, Date.UTC(2026, 11, 11, 15, 0, 0)], // W50 (diff 2)
    ]);

    const config: ShuffleConfig = {
      mode: "tiered",
      tiers: [
        { id: "t1", source: "favorites", order: "recent", withinWeeks: 1 },
        { id: "t2", source: "favorites", order: "random", withinWeeks: 2 },
        { id: "t3", source: "library", order: "random", withinWeeks: null },
      ],
    };

    const result = applyTieredShuffle(
      [libTrack, favTwoWeeksA, favLastWeek, favTwoWeeksB, favNewest],
      {
        config,
        favoriteIds,
        favoriteAddedAtMs,
        seed: 42,
        nowMs,
      },
    );

    // Tier 1 is strictly chronological newest-first by ISO week + timestamp.
    expect(result[0]!.id).toBe(favNewest.id);
    expect(result[1]!.id).toBe(favLastWeek.id);
    // Tier 2 holds the remaining 2-week favorites without duplicating Tier 1.
    expect(
      result
        .slice(2, 4)
        .map((t) => t.id)
        .sort(),
    ).toEqual([favTwoWeeksA.id, favTwoWeeksB.id]);
    // Tier 3 holds the remaining library track.
    expect(result[4]!.id).toBe(libTrack.id);
  });

  it("sanitizes corrupted or empty shuffle configs safely", () => {
    expect(sanitizeShuffleConfig(null)).toEqual(DEFAULT_SHUFFLE_CONFIG);
    expect(sanitizeShuffleConfig({ mode: "tiered", tiers: [] })).toEqual({
      mode: "tiered",
      tiers: DEFAULT_SHUFFLE_CONFIG.tiers,
    });
    expect(sanitizeShuffleConfig({ mode: "tiered", tiers: [], smartSkipAvoidance: false })).toEqual(
      {
        mode: "tiered",
        tiers: DEFAULT_SHUFFLE_CONFIG.tiers,
        smartSkipAvoidance: false,
      },
    );
  });

  it("ignores tiering and smart weighting when ignoreTiering is set", () => {
    const now = Date.UTC(2026, 6, 15, 12, 0, 0);
    const favA = track("fav_a", now - 1_000);
    const favB = track("fav_b", now - 2_000);
    const libA = track("lib_a", now - 3_000);
    const libB = track("lib_b", now - 4_000);
    const tracks = [libA, favA, libB, favB];
    const favIds = new Set<TrackId>([favA.id, favB.id]);
    const favAdded = new Map<TrackId, number>([
      [favA.id, now - 1_000],
      [favB.id, now - 2_000],
    ]);
    const baseOptions = {
      config: { mode: "tiered" as const, tiers: DEFAULT_SHUFFLE_CONFIG.tiers },
      favoriteIds: favIds,
      favoriteAddedAtMs: favAdded,
      seed: 4,
      nowMs: now,
    };

    const bypassed = applyTieredShuffle(tracks, {
      ...baseOptions,
      ignoreTiering: true,
      skipScoreByTrackId: new Map([
        [libA.id, 0.99],
        [libB.id, 0.99],
      ]),
    });
    expect(bypassed.map((t) => t.id)).toEqual(
      deterministicShuffle(tracks, 4).map((t) => t.id),
    );
    // Regression: even/odd seeds must diverge and 4 items must span >12 permutations.
    const tenTracks = Array.from({ length: 10 }, (_, i) => ({
      id: TrackId.make(`s_${i}`),
      updatedAtMs: now - i * 1000,
    }));
    expect(deterministicShuffle(tenTracks, 2).map((t) => t.id)).not.toEqual(
      deterministicShuffle(tenTracks, 3).map((t) => t.id),
    );
    const seen = new Set<string>();
    for (let s = 1; s <= 100; s += 1) {
      seen.add(deterministicShuffle(tracks, s).map((t) => t.id).join(","));
    }
    expect(seen.size).toBeGreaterThan(12);

    const tiered = applyTieredShuffle(tracks, { ...baseOptions, ignoreTiering: false });
    expect(
      tiered
        .slice(0, 2)
        .map((t) => t.id)
        .sort(),
    ).toEqual([favA.id, favB.id]);
    expect(
      tiered
        .slice(2)
        .map((t) => t.id)
        .sort(),
    ).toEqual([libA.id, libB.id]);
  });

  it("matches legacy tiered shuffle ordering exactly across configs, seeds, and smart weights", () => {
    const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0);
    const rng = makeRng(20_261_223);
    const tracks = Array.from({ length: 80 }, (_, i) => ({
      id: TrackId.make(`t_${String(i).padStart(3, "0")}`),
      updatedAtMs: nowMs - Math.floor(rng() * 20 * 7 * 86_400_000),
    }));
    const favoriteIds = new Set<TrackId>();
    const favoriteAddedAtMs = new Map<TrackId, number>();
    const skipScoreByTrackId = new Map<TrackId, number>();
    const shuffleScoreByTrackId = new Map<TrackId, number>();
    const tasteBoostByTrackId = new Map<TrackId, number>();
    for (const item of tracks) {
      if (rng() < 0.3) favoriteIds.add(item.id);
      if (rng() < 0.75) {
        favoriteAddedAtMs.set(item.id, nowMs - Math.floor(rng() * 12 * 7 * 86_400_000));
      }
      if (rng() < 0.5) skipScoreByTrackId.set(item.id, rng());
      if (rng() < 0.5) shuffleScoreByTrackId.set(item.id, rng());
      if (rng() < 0.5) tasteBoostByTrackId.set(item.id, rng());
    }

    const configs: ReadonlyArray<ShuffleConfig> = [
      { mode: "tiered", tiers: DEFAULT_SHUFFLE_TIERS },
      { mode: "tiered", tiers: DEFAULT_SHUFFLE_TIERS, smartSkipAvoidance: false },
      {
        mode: "tiered",
        tiers: [
          { id: "fav_recent_1w", source: "favorites", order: "recent", withinWeeks: 1 },
          { id: "fav_random_2w", source: "favorites", order: "random", withinWeeks: 2 },
          { id: "lib_random_all", source: "library", order: "random", withinWeeks: null },
        ],
      },
      {
        mode: "tiered",
        tiers: [{ id: "lib_recent_4w", source: "library", order: "recent", withinWeeks: 4 }],
      },
      {
        mode: "tiered",
        tiers: [{ id: "fav_random_all", source: "favorites", order: "random", withinWeeks: null }],
      },
      {
        mode: "tiered",
        tiers: [{ id: "fav_recent_all", source: "favorites", order: "recent", withinWeeks: null }],
      },
      {
        mode: "tiered",
        tiers: [
          { id: "lib_random_6w", source: "library", order: "random", withinWeeks: 6 },
          { id: "fav_recent_3w", source: "favorites", order: "recent", withinWeeks: 3 },
        ],
      },
      { mode: "classic", tiers: DEFAULT_SHUFFLE_TIERS },
    ];

    for (const config of configs) {
      for (const seed of [1, 7, 42, 12_345, 0x7fffffff]) {
        const options = {
          config,
          favoriteIds,
          favoriteAddedAtMs,
          seed,
          nowMs,
          skipScoreByTrackId,
          shuffleScoreByTrackId,
          tasteBoostByTrackId,
        };
        const actual = applyTieredShuffle(tracks, options);
        const legacy = legacyApplyTieredShuffle(tracks, options);
        expect(actual.map((item) => item.id)).toEqual(legacy.map((item) => item.id));
        expect(actual.every((item, index) => item === legacy[index])).toBe(true);

        const plainOptions = { config, favoriteIds, favoriteAddedAtMs, seed, nowMs };
        const actualPlain = applyTieredShuffle(tracks, plainOptions);
        const legacyPlain = legacyApplyTieredShuffle(tracks, plainOptions);
        expect(actualPlain.map((item) => item.id)).toEqual(legacyPlain.map((item) => item.id));
      }
    }

    const allFavoriteOptions = {
      config: {
        mode: "tiered" as const,
        tiers: [
          {
            id: "fav_random_all",
            source: "favorites" as const,
            order: "random" as const,
            withinWeeks: null,
          },
        ],
      },
      favoriteIds: new Set(tracks.map((item) => item.id)),
      favoriteAddedAtMs: new Map(tracks.slice(0, 10).map((item) => [item.id, item.updatedAtMs])),
      seed: 99,
      nowMs,
    };
    const allFavorites = applyTieredShuffle(tracks, allFavoriteOptions);
    const legacyAllFavorites = legacyApplyTieredShuffle(tracks, allFavoriteOptions);
    expect(allFavorites.map((item) => item.id)).toEqual(legacyAllFavorites.map((item) => item.id));
  });

  it("matches map weighting when consuming aligned score vectors", () => {
    const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0);
    const rng = makeRng(9_876_543);
    const tracks = Array.from({ length: 80 }, (_, i) => ({
      id: TrackId.make(`v_${String(i).padStart(3, "0")}`),
      updatedAtMs: nowMs - Math.floor(rng() * 20 * 7 * 86_400_000),
    }));
    const favoriteIds = new Set<TrackId>();
    const favoriteAddedAtMs = new Map<TrackId, number>();
    const skipScoreByTrackId = new Map<TrackId, number>();
    const shuffleScoreByTrackId = new Map<TrackId, number>();
    const tasteBoostByTrackId = new Map<TrackId, number>();
    for (const item of tracks) {
      if (rng() < 0.3) favoriteIds.add(item.id);
      if (rng() < 0.75) {
        favoriteAddedAtMs.set(item.id, nowMs - Math.floor(rng() * 12 * 7 * 86_400_000));
      }
      skipScoreByTrackId.set(item.id, rng());
      shuffleScoreByTrackId.set(item.id, rng());
      tasteBoostByTrackId.set(item.id, rng() * 0.6);
    }
    const skipScores = Float64Array.from(tracks, (item) => skipScoreByTrackId.get(item.id)!);
    const shuffleScores = Float64Array.from(tracks, (item) => shuffleScoreByTrackId.get(item.id)!);
    const tasteBoosts = Float64Array.from(tracks, (item) => tasteBoostByTrackId.get(item.id)!);
    const configs: ReadonlyArray<ShuffleConfig> = [
      { mode: "classic", tiers: DEFAULT_SHUFFLE_TIERS },
      { mode: "tiered", tiers: DEFAULT_SHUFFLE_TIERS },
      {
        mode: "tiered",
        tiers: [
          { id: "fav_recent_1w", source: "favorites", order: "recent", withinWeeks: 1 },
          { id: "fav_random_3w", source: "favorites", order: "random", withinWeeks: 3 },
          { id: "lib_random_all", source: "library", order: "random", withinWeeks: null },
        ],
      },
      {
        mode: "tiered",
        tiers: [
          { id: "lib_random_6w", source: "library", order: "random", withinWeeks: 6 },
          { id: "fav_random_all", source: "favorites", order: "random", withinWeeks: null },
        ],
      },
    ];
    for (const config of configs) {
      for (const seed of [1, 7, 42, 12_345]) {
        const baseOptions = { config, favoriteIds, favoriteAddedAtMs, seed, nowMs };
        const mapOrder = applyTieredShuffle(tracks, {
          ...baseOptions,
          skipScoreByTrackId,
          shuffleScoreByTrackId,
          tasteBoostByTrackId,
        });
        const vectorOrder = applyTieredShuffle(tracks, {
          ...baseOptions,
          skipScores,
          shuffleScores,
          tasteBoosts,
        });
        expect(vectorOrder.map((item) => item.id)).toEqual(mapOrder.map((item) => item.id));
        expect(vectorOrder.every((item, index) => item === mapOrder[index])).toBe(true);
      }
    }

    const classic = { mode: "classic" as const, tiers: DEFAULT_SHUFFLE_TIERS };
    const emptyVectors = applyTieredShuffle(tracks, {
      config: classic,
      favoriteIds,
      favoriteAddedAtMs,
      seed: 7,
      nowMs,
      skipScores: new Float64Array(0),
      shuffleScores: new Float64Array(0),
      tasteBoosts: new Float64Array(0),
    });
    expect(emptyVectors.map((item) => item.id)).toEqual(
      deterministicShuffle(tracks, 7).map((item) => item.id),
    );

    const partialSkipMap = new Map<TrackId, number>();
    const partialShuffleMap = new Map<TrackId, number>();
    const partialTasteMap = new Map<TrackId, number>();
    for (let i = 0; i < 40; i += 1) {
      const item = tracks[i]!;
      partialSkipMap.set(item.id, skipScoreByTrackId.get(item.id)!);
      partialShuffleMap.set(item.id, shuffleScoreByTrackId.get(item.id)!);
      partialTasteMap.set(item.id, tasteBoostByTrackId.get(item.id)!);
    }
    const partialSkipScores = Float64Array.from(tracks.slice(0, 40), (item) =>
      partialSkipMap.get(item.id)!,
    );
    const partialShuffleScores = Float64Array.from(tracks.slice(0, 40), (item) =>
      partialShuffleMap.get(item.id)!,
    );
    const partialTasteBoosts = Float64Array.from(tracks.slice(0, 40), (item) =>
      partialTasteMap.get(item.id)!,
    );
    for (const config of configs) {
      for (const seed of [3, 19]) {
        const baseOptions = { config, favoriteIds, favoriteAddedAtMs, seed, nowMs };
        const mapOrder = applyTieredShuffle(tracks, {
          ...baseOptions,
          skipScoreByTrackId: partialSkipMap,
          shuffleScoreByTrackId: partialShuffleMap,
          tasteBoostByTrackId: partialTasteMap,
        });
        const vectorOrder = applyTieredShuffle(tracks, {
          ...baseOptions,
          skipScores: partialSkipScores,
          shuffleScores: partialShuffleScores,
          tasteBoosts: partialTasteBoosts,
        });
        expect(vectorOrder.map((item) => item.id)).toEqual(mapOrder.map((item) => item.id));
        expect(vectorOrder.every((item, index) => item === mapOrder[index])).toBe(true);
      }
    }

    const smartOff = { ...classic, smartSkipAvoidance: false };
    const vectorsIgnored = applyTieredShuffle(tracks, {
      config: smartOff,
      favoriteIds,
      favoriteAddedAtMs,
      seed: 11,
      nowMs,
      skipScores,
      shuffleScores,
      tasteBoosts,
    });
    expect(vectorsIgnored.map((item) => item.id)).toEqual(
      deterministicShuffle(tracks, 11).map((item) => item.id),
    );
  });

  it("rejects over-long vectors and matches map weighting for mixed partial vector lengths", () => {
    const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0);
    const tracks = Array.from({ length: 8 }, (_, i) => ({
      id: TrackId.make(`vec_bound_${i}`),
      updatedAtMs: nowMs - i * 86_400_000,
    }));
    const favoriteIds = new Set<TrackId>([tracks[0]!.id, tracks[2]!.id]);
    const favoriteAddedAtMs = new Map<TrackId, number>([
      [tracks[0]!.id, nowMs],
      [tracks[2]!.id, nowMs - 3 * 86_400_000],
    ]);
    const skipScoreByTrackId = new Map<TrackId, number>();
    const shuffleScoreByTrackId = new Map<TrackId, number>();
    const tasteBoostByTrackId = new Map<TrackId, number>();
    for (let i = 0; i < tracks.length; i += 1) {
      const item = tracks[i]!;
      skipScoreByTrackId.set(item.id, (i % 4) * 0.2);
      shuffleScoreByTrackId.set(item.id, (i % 3) * 0.15);
      tasteBoostByTrackId.set(item.id, (i % 2) * 0.3);
    }
    const configs: ReadonlyArray<ShuffleConfig> = [
      { mode: "classic", tiers: DEFAULT_SHUFFLE_TIERS },
      { mode: "tiered", tiers: DEFAULT_SHUFFLE_TIERS },
    ];
    const overLong = new Float64Array(tracks.length + 3).fill(0.99);
    for (const config of configs) {
      const base = { config, favoriteIds, favoriteAddedAtMs, seed: 13, nowMs };
      const mapOrder = applyTieredShuffle(tracks, {
        ...base,
        skipScoreByTrackId,
        shuffleScoreByTrackId,
        tasteBoostByTrackId,
      });
      const overLongWithMaps = applyTieredShuffle(tracks, {
        ...base,
        skipScoreByTrackId,
        shuffleScoreByTrackId,
        tasteBoostByTrackId,
        skipScores: overLong,
        shuffleScores: overLong,
        tasteBoosts: overLong,
      });
      expect(overLongWithMaps.map((item) => item.id)).toEqual(mapOrder.map((item) => item.id));
      expect(overLongWithMaps.every((item, index) => item === mapOrder[index])).toBe(true);

      const noWeightOrder = applyTieredShuffle(tracks, base);
      const overLongAlone = applyTieredShuffle(tracks, {
        ...base,
        skipScores: overLong,
        shuffleScores: overLong,
        tasteBoosts: overLong,
      });
      expect(overLongAlone.map((item) => item.id)).toEqual(noWeightOrder.map((item) => item.id));
    }

    const skipLength = 3;
    const shuffleLength = 6;
    const tasteLength = 2;
    const partialSkipMap = new Map(
      tracks.slice(0, skipLength).map((item) => [item.id, skipScoreByTrackId.get(item.id)!]),
    );
    const partialShuffleMap = new Map(
      tracks.slice(0, shuffleLength).map((item) => [item.id, shuffleScoreByTrackId.get(item.id)!]),
    );
    const partialTasteMap = new Map(
      tracks.slice(0, tasteLength).map((item) => [item.id, tasteBoostByTrackId.get(item.id)!]),
    );
    const partialSkipScores = Float64Array.from(tracks.slice(0, skipLength), (item) =>
      partialSkipMap.get(item.id)!,
    );
    const partialShuffleScores = Float64Array.from(tracks.slice(0, shuffleLength), (item) =>
      partialShuffleMap.get(item.id)!,
    );
    const partialTasteBoosts = Float64Array.from(tracks.slice(0, tasteLength), (item) =>
      partialTasteMap.get(item.id)!,
    );
    for (const config of configs) {
      for (const seed of [5, 23]) {
        const base = { config, favoriteIds, favoriteAddedAtMs, seed, nowMs };
        const mapOrder = applyTieredShuffle(tracks, {
          ...base,
          skipScoreByTrackId: partialSkipMap,
          shuffleScoreByTrackId: partialShuffleMap,
          tasteBoostByTrackId: partialTasteMap,
        });
        const vectorOrder = applyTieredShuffle(tracks, {
          ...base,
          skipScores: partialSkipScores,
          shuffleScores: partialShuffleScores,
          tasteBoosts: partialTasteBoosts,
        });
        expect(vectorOrder.map((item) => item.id)).toEqual(mapOrder.map((item) => item.id));
        expect(vectorOrder.every((item, index) => item === mapOrder[index])).toBe(true);
      }
    }
  });

  it("preserves ordering on timestamp ties and across fixed seeds for vector and map weights", () => {
    const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0);
    const tiedTracks = [
      { id: TrackId.make("tie_d"), updatedAtMs: 1_000 },
      { id: TrackId.make("tie_b"), updatedAtMs: 1_000 },
      { id: TrackId.make("tie_a"), updatedAtMs: 1_000 },
      { id: TrackId.make("tie_c"), updatedAtMs: 1_000 },
    ];
    const recentConfig: ShuffleConfig = {
      mode: "tiered",
      tiers: [{ id: "lib_recent_ties", source: "library", order: "recent", withinWeeks: null }],
    };
    const tiedOrder = applyTieredShuffle(tiedTracks, {
      config: recentConfig,
      favoriteIds: new Set(),
      favoriteAddedAtMs: new Map(),
      seed: 42,
      nowMs,
    });
    expect(tiedOrder.map((item) => String(item.id))).toEqual(["tie_a", "tie_b", "tie_c", "tie_d"]);
    const tiedWeighted = applyTieredShuffle(tiedTracks, {
      config: recentConfig,
      favoriteIds: new Set(),
      favoriteAddedAtMs: new Map(),
      seed: 42,
      nowMs,
      skipScores: Float64Array.from([0.4, 0.1, 0.9, 0.2]),
      shuffleScores: Float64Array.from([0.2, 0.8, 0.3, 0.7]),
      tasteBoosts: Float64Array.from([0.5, 0.2, 0.1, 0.6]),
    });
    expect(tiedWeighted.map((item) => String(item.id))).toEqual([
      "tie_a",
      "tie_b",
      "tie_c",
      "tie_d",
    ]);

    const seedTracks = Array.from({ length: 12 }, (_, i) => ({
      id: TrackId.make(`seed_${String(i).padStart(2, "0")}`),
      updatedAtMs: nowMs - i * 86_400_000,
    }));
    const favoriteIds = new Set<TrackId>([seedTracks[0]!.id, seedTracks[3]!.id]);
    const favoriteAddedAtMs = new Map<TrackId, number>([
      [seedTracks[0]!.id, nowMs],
      [seedTracks[3]!.id, nowMs - 10 * 86_400_000],
    ]);
    const skipScoreByTrackId = new Map(seedTracks.map((item, i) => [item.id, (i % 5) * 0.1]));
    const shuffleScoreByTrackId = new Map(seedTracks.map((item) => [item.id, 0.5]));
    const tasteBoostByTrackId = new Map(seedTracks.map((item, i) => [item.id, (i % 3) * 0.1]));
    const vectors = {
      skipScores: Float64Array.from(seedTracks, (item) => skipScoreByTrackId.get(item.id)!),
      shuffleScores: Float64Array.from(seedTracks, (item) => shuffleScoreByTrackId.get(item.id)!),
      tasteBoosts: Float64Array.from(seedTracks, (item) => tasteBoostByTrackId.get(item.id)!),
    };
    const expectedByMode = [
      [
        "classic",
        [
          "seed_09",
          "seed_10",
          "seed_01",
          "seed_03",
          "seed_05",
          "seed_02",
          "seed_11",
          "seed_06",
          "seed_00",
          "seed_08",
          "seed_07",
          "seed_04",
        ],
      ],
      [
        "tiered",
        [
          "seed_00",
          "seed_10",
          "seed_05",
          "seed_02",
          "seed_01",
          "seed_04",
          "seed_07",
          "seed_06",
          "seed_11",
          "seed_08",
          "seed_09",
          "seed_03",
        ],
      ],
    ] as const;
    for (const [mode, expected] of expectedByMode) {
      for (const seed of [1, 7, 42]) {
        const base = {
          config: { mode, tiers: DEFAULT_SHUFFLE_TIERS },
          favoriteIds,
          favoriteAddedAtMs,
          seed,
          nowMs,
        };
        const mapOrder = applyTieredShuffle(seedTracks, {
          ...base,
          skipScoreByTrackId,
          shuffleScoreByTrackId,
          tasteBoostByTrackId,
        });
        const vectorOrder = applyTieredShuffle(seedTracks, { ...base, ...vectors });
        const repeatedVectorOrder = applyTieredShuffle(seedTracks, { ...base, ...vectors });
        expect(vectorOrder.map((item) => item.id)).toEqual(mapOrder.map((item) => item.id));
        expect(repeatedVectorOrder.map((item) => item.id)).toEqual(
          vectorOrder.map((item) => item.id),
        );
        if (seed === 7) {
          expect(vectorOrder.map((item) => String(item.id))).toEqual(expected);
        }
      }
    }
  });

  it("rejects misaligned score-vector objects and falls back to map or unweighted shuffle", () => {
    const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0);
    const tracks = Array.from({ length: 10 }, (_, i) => ({
      id: TrackId.make(`aligned_${i}`),
      updatedAtMs: nowMs - i * 86_400_000,
    }));
    const favoriteIds = new Set<TrackId>([tracks[1]!.id, tracks[4]!.id]);
    const favoriteAddedAtMs = new Map<TrackId, number>([
      [tracks[1]!.id, nowMs],
      [tracks[4]!.id, nowMs - 8 * 86_400_000],
    ]);
    const skipScoreByTrackId = new Map(tracks.map((item, i) => [item.id, (i % 5) * 0.15]));
    const shuffleScoreByTrackId = new Map(tracks.map((item, i) => [item.id, (i % 3) * 0.2]));
    const tasteBoostByTrackId = new Map(tracks.map((item, i) => [item.id, (i % 2) * 0.35]));
    const scoreVectors = {
      skipScores: Float64Array.from(tracks, (item) => skipScoreByTrackId.get(item.id)!),
      shuffleScores: Float64Array.from(tracks, (item) => shuffleScoreByTrackId.get(item.id)!),
      tasteBoosts: Float64Array.from(tracks, (item) => tasteBoostByTrackId.get(item.id)!),
      sourceTracks: tracks as ReadonlyArray<unknown>,
      trackCount: tracks.length,
    };
    const configs: ReadonlyArray<ShuffleConfig> = [
      { mode: "classic", tiers: DEFAULT_SHUFFLE_TIERS },
      { mode: "tiered", tiers: DEFAULT_SHUFFLE_TIERS },
    ];
    const reordered = [...tracks].reverse();
    for (const config of configs) {
      for (const seed of [2, 17]) {
        const base = { config, favoriteIds, favoriteAddedAtMs, seed, nowMs };
        const mapOrder = applyTieredShuffle(tracks, {
          ...base,
          skipScoreByTrackId,
          shuffleScoreByTrackId,
          tasteBoostByTrackId,
        });
        const alignedOrder = applyTieredShuffle(tracks, { ...base, scoreVectors });
        expect(alignedOrder.map((item) => item.id)).toEqual(mapOrder.map((item) => item.id));
        expect(alignedOrder.every((item, index) => item === mapOrder[index])).toBe(true);

        const reorderedMapOrder = applyTieredShuffle(reordered, {
          ...base,
          skipScoreByTrackId,
          shuffleScoreByTrackId,
          tasteBoostByTrackId,
        });
        const reorderedFallback = applyTieredShuffle(reordered, {
          ...base,
          skipScoreByTrackId,
          shuffleScoreByTrackId,
          tasteBoostByTrackId,
          scoreVectors,
        });
        expect(reorderedFallback.map((item) => item.id)).toEqual(
          reorderedMapOrder.map((item) => item.id),
        );
        expect(reorderedFallback.every((item, index) => item === reorderedMapOrder[index])).toBe(
          true,
        );

        const reorderedUnweighted = applyTieredShuffle(reordered, base);
        const reorderedUnweightedFallback = applyTieredShuffle(reordered, {
          ...base,
          scoreVectors,
        });
        expect(reorderedUnweightedFallback.map((item) => item.id)).toEqual(
          reorderedUnweighted.map((item) => item.id),
        );
      }
    }

    const mutableTracks = [...tracks];
    const mutableVectors = { ...scoreVectors, sourceTracks: mutableTracks };
    mutableTracks.push({ id: TrackId.make("aligned_extra"), updatedAtMs: nowMs });
    const mutableBase = {
      config: configs[0]!,
      favoriteIds,
      favoriteAddedAtMs,
      seed: 5,
      nowMs,
    };
    const mutableMapOrder = applyTieredShuffle(mutableTracks, {
      ...mutableBase,
      skipScoreByTrackId,
      shuffleScoreByTrackId,
      tasteBoostByTrackId,
    });
    const mutableFallback = applyTieredShuffle(mutableTracks, {
      ...mutableBase,
      skipScoreByTrackId,
      shuffleScoreByTrackId,
      tasteBoostByTrackId,
      scoreVectors: mutableVectors,
    });
    expect(mutableFallback.map((item) => item.id)).toEqual(mutableMapOrder.map((item) => item.id));
    expect(mutableFallback.every((item, index) => item === mutableMapOrder[index])).toBe(true);
  });
});

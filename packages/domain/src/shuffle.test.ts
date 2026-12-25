import { TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  applyTieredShuffle,
  DEFAULT_SHUFFLE_CONFIG,
  getIsoWeekInfo,
  sanitizeShuffleConfig,
  type ShuffleConfig,
} from "./shuffle.ts";

const track = (id: string, updatedAtMs = 1_000) => ({
  id: TrackId.make(id),
  updatedAtMs,
});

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
    expect(bypassed.map((t) => t.id)).toEqual([libB.id, favB.id, favA.id, libA.id]);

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
});

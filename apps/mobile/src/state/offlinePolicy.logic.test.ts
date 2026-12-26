import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  computeDesiredOfflineTrackIds,
  computeOfflinePolicySignature,
  filterPendingPinsByCooldown,
  planOfflinePolicyReconcile,
  runBoundedPool,
} from "./offlinePolicy.logic.ts";

const makeTrack = (id: string, title: string): Track => ({
  id: id as TrackId,
  title,
  artist: "Ashe",
  album: "Stop The Wedding!",
  durationMs: 198_000,
  codec: id.startsWith("od_") ? "opus" : "flac",
  sizeBytes: id.startsWith("od_") ? 0 : 44_045_944,
  hasLyrics: true,
  updatedAtMs: 1_700_000_000_000,
});

describe("mobile offlinePolicy.logic", () => {
  it("skips unupgraded od_* tracks until they upgrade to a library FLAC track and updates the signature", () => {
    const keepTrack = makeTrack("trk_keep", "Moral of the Story");
    const beforeTrack = makeTrack("od_6795697687", "Stop The Wedding!");
    const scopedOdTrack = makeTrack("env_home::od_yt_abc123", "Scoped Pending");
    const afterTrack = makeTrack("trk_044c8497846fa57a", "Stop The Wedding!");

    const beforeDesired = computeDesiredOfflineTrackIds(
      "favorites",
      [keepTrack, beforeTrack, scopedOdTrack],
      new Set([keepTrack.id, beforeTrack.id, scopedOdTrack.id]),
      [],
    );
    const afterDesired = computeDesiredOfflineTrackIds(
      "favorites",
      [keepTrack, afterTrack, scopedOdTrack],
      new Set([keepTrack.id, afterTrack.id, scopedOdTrack.id]),
      [],
    );

    expect(beforeDesired).toEqual([keepTrack.id]);
    expect(afterDesired).toEqual([keepTrack.id, afterTrack.id]);
    expect(computeOfflinePolicySignature("favorites", [keepTrack.id, beforeTrack.id])).not.toBe(
      computeOfflinePolicySignature("favorites", [keepTrack.id, afterTrack.id]),
    );
  });

  it("plans pinning the upgraded FLAC track and unpinning the removed od_* track", () => {
    const keepId = "trk_keep" as TrackId;
    const oldOdId = "od_6795697687" as TrackId;
    const newFlacId = "trk_044c8497846fa57a" as TrackId;

    const plan = planOfflinePolicyReconcile({
      desiredIds: [keepId, newFlacId],
      pinnedTrackIds: new Set([keepId, oldOdId]),
      pinningTrackIds: new Set(),
      managedPins: new Set([keepId, oldOdId]),
    });

    expect(plan.staleManagedIds).toEqual([oldOdId]);
    expect(plan.unpinIds).toEqual([oldOdId]);
    expect(plan.pendingPinIds).toEqual([newFlacId]);
    expect(plan.completedCount).toBe(1);
    expect(plan.total).toBe(2);
  });

  it("respects the 25-track cap for recent policy and skips tracks already pinning", () => {
    const tracks = Array.from({ length: 30 }, (_, i) => makeTrack(`trk_${i}`, `Song ${i}`));
    const recentIds = tracks.map((t) => t.id);

    const desired = computeDesiredOfflineTrackIds("recent", tracks, new Set(), recentIds);
    expect(desired).toHaveLength(25);

    const pinned = tracks[10]!;
    const pinning = tracks[24]!;
    const plan = planOfflinePolicyReconcile({
      desiredIds: desired,
      pinnedTrackIds: new Set([pinned.id]),
      pinningTrackIds: new Set([pinning.id]),
      managedPins: new Set([pinned.id]),
    });

    expect(plan.completedCount).toBe(1);
    expect(plan.pendingPinIds).toEqual(
      desired.filter((id) => id !== pinned.id && id !== pinning.id),
    );
  });

  it("downloads in parallel up to concurrency so a slow or failing track never blocks others", async () => {
    const items = ["slow_fail", "fast_1", "fast_2", "fast_3", "fast_4"];
    const completed: Array<string> = [];
    let active = 0;
    let maxActive = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let resolveFastDone!: () => void;
    const fastDone = new Promise<void>((resolve) => {
      resolveFastDone = resolve;
    });

    const poolPromise = runBoundedPool(
      items,
      3,
      () => true,
      async (item) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          if (item === "slow_fail") {
            await slowGate;
            throw new Error("Download failed (500)");
          }
          await Promise.resolve();
          completed.push(item);
          if (completed.length === 4) resolveFastDone();
        } finally {
          active -= 1;
        }
      },
    );

    // All 4 remaining tracks must finish while slow_fail is still stalled in worker 1.
    await fastDone;
    expect(completed).toHaveLength(4);
    expect(new Set(completed)).toEqual(new Set(["fast_1", "fast_2", "fast_3", "fast_4"]));
    expect(maxActive).toBe(3);

    releaseSlow();
    await poolPromise;
    expect(active).toBe(0);
  });

  it("defers recently failed pins during cooldown and retries them once expired", () => {
    const t1 = "trk_fail" as TrackId;
    const t2 = "trk_ok" as TrackId;
    const t3 = "trk_expired" as TrackId;
    const cooldowns = new Map<string, number>([
      [t1, 10_000],
      [t3, 4_000],
    ]);

    const filtered = filterPendingPinsByCooldown([t1, t2, t3], cooldowns, 5_000);
    expect(filtered.runnableIds).toEqual([t2, t3]);
    expect(filtered.deferredFailedCount).toBe(1);
  });

  it("reuses the cached valid track id set across favorite toggles on the same tracks array", () => {
    const libraryTracks = [
      makeTrack("trk_keep", "Keep"),
      makeTrack("od_pending", "Pending"),
      makeTrack("env_home::yt_scoped", "Scoped"),
      makeTrack("trk_second", "Second"),
    ];
    const favoriteIds = new Set<TrackId>([
      "trk_second" as TrackId,
      "missing" as TrackId,
      "od_pending" as TrackId,
      "trk_keep" as TrackId,
    ]);

    expect(computeDesiredOfflineTrackIds("favorites", libraryTracks, favoriteIds, [])).toEqual([
      "trk_second",
      "trk_keep",
    ]);

    favoriteIds.add("trk_third" as TrackId);
    const upgradedTracks = [...libraryTracks, makeTrack("trk_third", "Third")];
    expect(computeDesiredOfflineTrackIds("favorites", libraryTracks, favoriteIds, [])).toEqual([
      "trk_second",
      "trk_keep",
    ]);
    expect(computeDesiredOfflineTrackIds("favorites", upgradedTracks, favoriteIds, [])).toEqual([
      "trk_second",
      "trk_keep",
      "trk_third",
    ]);
  });

  it("unions favorites and capped recent tracks without duplicating ids", () => {
    const libraryTracks = Array.from({ length: 30 }, (_, i) => makeTrack(`trk_${i}`, `Song ${i}`));
    const favoriteIds = new Set<TrackId>(["trk_29" as TrackId, "trk_0" as TrackId]);
    const recentIds = libraryTracks.map((track) => track.id);
    const desired = computeDesiredOfflineTrackIds(
      "favorites_and_recent",
      libraryTracks,
      favoriteIds,
      recentIds,
    );
    expect(desired).toHaveLength(26);
    expect(desired[0]).toBe("trk_29");
    expect(desired[1]).toBe("trk_0");
    expect(new Set(desired).size).toBe(26);
  });
});

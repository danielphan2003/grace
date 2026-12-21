import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  computeDesiredOfflineTrackIds,
  computeOfflinePolicySignature,
  planOfflinePolicyReconcile,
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
  it("changes signature when an on-demand favorite is replaced in-place by a FLAC track with the same count", () => {
    const keepTrack = makeTrack("trk_keep", "Moral of the Story");
    const beforeTrack = makeTrack("od_6795697687", "Stop The Wedding!");
    const afterTrack = makeTrack("trk_044c8497846fa57a", "Stop The Wedding!");

    const beforeDesired = computeDesiredOfflineTrackIds(
      "favorites",
      [keepTrack, beforeTrack],
      new Set([keepTrack.id, beforeTrack.id]),
      [],
    );
    const afterDesired = computeDesiredOfflineTrackIds(
      "favorites",
      [keepTrack, afterTrack],
      new Set([keepTrack.id, afterTrack.id]),
      [],
    );

    expect(beforeDesired).toHaveLength(2);
    expect(afterDesired).toHaveLength(2);
    expect(computeOfflinePolicySignature("favorites", afterDesired)).not.toBe(
      computeOfflinePolicySignature("favorites", beforeDesired),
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

    const plan = planOfflinePolicyReconcile({
      desiredIds: desired,
      pinnedTrackIds: new Set([tracks[0]!.id]),
      pinningTrackIds: new Set([tracks[1]!.id]),
      managedPins: new Set([tracks[0]!.id]),
    });

    expect(plan.completedCount).toBe(1);
    expect(plan.pendingPinIds).toHaveLength(23);
    expect(plan.pendingPinIds).not.toContain(tracks[0]!.id);
    expect(plan.pendingPinIds).not.toContain(tracks[1]!.id);
  });
});

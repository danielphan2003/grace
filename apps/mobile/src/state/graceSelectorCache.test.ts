import type { GraceClientSnapshot } from "@grace/client-runtime";
import type { TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import { selectGraceSnapshot, type GraceSelectorCacheRef } from "./graceSelectorCache.ts";

function makeSnapshot(overrides: Partial<GraceClientSnapshot> = {}): GraceClientSnapshot {
  return {
    favoriteIds: new Set<TrackId>(),
    queue: [],
    ...overrides,
  } as GraceClientSnapshot;
}

describe("graceSelectorCache", () => {
  it("recomputes when a prop-bound selector changes on the same snapshot", () => {
    const t1 = "t1" as TrackId;
    const t2 = "t2" as TrackId;
    const snapshot = makeSnapshot({ favoriteIds: new Set<TrackId>([t1]) });
    const cacheRef: GraceSelectorCacheRef<boolean> = { current: null };
    const selectT1 = (state: GraceClientSnapshot) => state.favoriteIds.has(t1);
    const selectT2 = (state: GraceClientSnapshot) => state.favoriteIds.has(t2);

    expect(selectGraceSnapshot(cacheRef, snapshot, selectT1, Object.is)).toBe(true);
    expect(selectGraceSnapshot(cacheRef, snapshot, selectT1, Object.is)).toBe(true);
    expect(selectGraceSnapshot(cacheRef, snapshot, selectT2, Object.is)).toBe(false);
    expect(selectGraceSnapshot(cacheRef, snapshot, selectT1, Object.is)).toBe(true);
  });

  it("keeps the cached selection object when an inline selector recreates it equally", () => {
    const first = makeSnapshot({ favoriteIds: new Set<TrackId>(["t1" as TrackId]) });
    const second = makeSnapshot({ favoriteIds: new Set<TrackId>(["t2" as TrackId]) });
    const cacheRef: GraceSelectorCacheRef<{ readonly count: number }> = { current: null };
    const equalCount = (a: { readonly count: number }, b: { readonly count: number }): boolean =>
      a.count === b.count;

    const selected = selectGraceSnapshot(
      cacheRef,
      first,
      (state) => ({ count: state.favoriteIds.size }),
      equalCount,
    );
    const resampled = selectGraceSnapshot(
      cacheRef,
      second,
      (state) => ({ count: state.favoriteIds.size }),
      equalCount,
    );
    expect(resampled).toBe(selected);
    expect(resampled.count).toBe(1);

    const larger = makeSnapshot({
      favoriteIds: new Set<TrackId>(["t1" as TrackId, "t2" as TrackId]),
    });
    const changed = selectGraceSnapshot(
      cacheRef,
      larger,
      (state) => ({ count: state.favoriteIds.size }),
      equalCount,
    );
    expect(changed).not.toBe(selected);
    expect(changed.count).toBe(2);
  });
});

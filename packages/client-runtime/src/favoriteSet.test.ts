import type { TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import { encodeTrackRef } from "./environments.ts";
import {
  emptyOrderedSet,
  MAP_DELETED,
  mapWithChanges,
  MultiSessionFavoriteSet,
  orderedSetAdd,
  orderedSetDelete,
  rawFavoriteIdForSessionScoped,
  SingleSessionFavoriteSet,
} from "./favoriteSet.ts";
import type { EnvironmentId } from "./environments.ts";

const tid = (id: string) => id as TrackId;

describe("favorite set overlays", () => {
  it("keeps insertion order and immutable snapshots across copy-on-write updates", () => {
    let current = emptyOrderedSet<TrackId>();
    const first = orderedSetAdd(current, tid("a"));
    expect(first).not.toBe(current);
    expect([...first]).toEqual([tid("a")]);
    expect([...current]).toEqual([]);
    current = orderedSetAdd(orderedSetAdd(first, tid("b")), tid("c"));
    expect([...current]).toEqual([tid("a"), tid("b"), tid("c")]);
    const removed = orderedSetDelete(current, tid("b"));
    expect([...removed]).toEqual([tid("a"), tid("c")]);
    expect([...current]).toEqual([tid("a"), tid("b"), tid("c")]);
    expect(orderedSetAdd(current, tid("a"))).toBe(current);
    expect(orderedSetDelete(current, tid("missing"))).toBe(current);
    let flattened = current;
    for (let index = 0; index < 400; index += 1) {
      flattened = orderedSetAdd(flattened, tid(`bulk_${String(index)}`));
    }
    expect(flattened.size).toBe(403);
    expect(flattened.has(tid("bulk_399"))).toBe(true);
    expect(orderedSetDelete(flattened, tid("bulk_200")).has(tid("bulk_200"))).toBe(false);
    expect(flattened.has(tid("bulk_200"))).toBe(true);
  });

  it("preserves single-session pending overlays and virtual ids exactly", () => {
    const local = tid("local_1");
    const session = tid("trk_1");
    const pendingAdded = tid("trk_new");
    const pendingRemoved = tid("trk_removed");
    const view = new SingleSessionFavoriteSet({
      localOrder: new Set([local]),
      sessionOrder: new Set([session, pendingRemoved]),
      pendingAdded: [pendingAdded],
      pendingRemoved: new Set([pendingRemoved]),
      virtualIds: [tid("od_virtual")],
    });
    expect(view.size).toBe(4);
    expect(view.has(local)).toBe(true);
    expect(view.has(session)).toBe(true);
    expect(view.has(pendingAdded)).toBe(true);
    expect(view.has(pendingRemoved)).toBe(false);
    expect(view.has(tid("od_virtual"))).toBe(true);
    expect([...view]).toEqual([local, pendingAdded, session, tid("od_virtual")]);
  });

  it("maps multi-session scoped ids and pending overlays without rebuilding session sets", () => {
    const primary = "env_primary" as EnvironmentId;
    const secondary = "env_secondary" as EnvironmentId;
    const primaryA = tid("trk_a");
    const secondaryB = tid("trk_b");
    const scopedB = encodeTrackRef(secondary, secondaryB) as TrackId;
    const view = new MultiSessionFavoriteSet({
      primaryRemoteEnvId: primary,
      localOrder: new Set([tid("local_1")]),
      sections: [
        {
          id: primary,
          order: new Set([primaryA]),
          pendingAdded: [tid("trk_pending")],
          pendingRemoved: new Set(),
          pendingAddedSet: new Set([tid("trk_pending")]),
        },
        {
          id: secondary,
          order: new Set([secondaryB]),
          pendingAdded: [],
          pendingRemoved: new Set(),
          pendingAddedSet: new Set(),
        },
      ],
      virtualIds: [],
      size: 4,
    });
    expect(view.has(primaryA)).toBe(true);
    expect(view.has(scopedB)).toBe(true);
    expect(view.has(encodeTrackRef(secondary, primaryA) as TrackId)).toBe(false);
    expect(rawFavoriteIdForSessionScoped(scopedB, secondary, primary)).toBe(secondaryB);
    expect(rawFavoriteIdForSessionScoped(tid("od_yt_1"), secondary, primary)).toBe(tid("od_yt_1"));
    expect([...view]).toEqual([tid("local_1"), tid("trk_pending"), primaryA, scopedB]);
  });

  it("updates timestamp maps incrementally with immutable deltas", () => {
    const base = new Map<TrackId, number>([[tid("a"), 1]]);
    const added = mapWithChanges(base, new Map([[tid("b"), 2]]));
    const removed = mapWithChanges(added, new Map([[tid("a"), MAP_DELETED]]));
    expect(base.get(tid("b"))).toBeUndefined();
    expect(added.get(tid("b"))).toBe(2);
    expect(removed.has(tid("a"))).toBe(false);
    expect(removed.get(tid("b"))).toBe(2);
    expect([...removed.entries()]).toEqual([[tid("b"), 2]]);
    const updated = mapWithChanges(removed, new Map([[tid("b"), 3]]));
    expect(updated.get(tid("b"))).toBe(3);
    expect(removed.get(tid("b"))).toBe(2);
  });
});

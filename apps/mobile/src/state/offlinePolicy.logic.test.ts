import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  computeDesiredOfflineTrackIds,
  computeOfflinePolicySignature,
  filterPendingPinsByCooldown,
  planOfflinePolicyReconcile,
  POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX,
  POLICY_MANAGED_PINS_FLUSH_BATCH,
  POLICY_MANAGED_PINS_JOURNAL_BATCH,
  POLICY_MANAGED_PINS_MANIFEST_KEY,
  PolicyManagedPinsPersister,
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

const sortedIds = (ids: Iterable<string>): Array<string> => [...ids].sort();

const expectIds = (actual: Iterable<string>, expected: Array<string>): void => {
  expect(sortedIds(actual)).toEqual(sortedIds(expected));
};

class MemoryPolicyStorage {
  readonly values: Map<string, string>;
  readonly setCalls: Array<{ readonly key: string; readonly value: string }> = [];
  readonly removeCalls: Array<string> = [];
  onBeforeSet: ((key: string, value: string) => void) | null = null;
  onAfterSet: ((key: string, value: string) => void) | null = null;
  onBeforeRemove: ((key: string) => void) | null = null;

  constructor(initial?: Iterable<readonly [string, string]>) {
    this.values = new Map(initial ?? []);
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.onBeforeSet?.(key, value);
    this.values.set(key, value);
    this.setCalls.push({ key, value });
    this.onAfterSet?.(key, value);
  }

  removeItem(key: string): void {
    this.onBeforeRemove?.(key);
    this.removeCalls.push(key);
    this.values.delete(key);
  }

  copy(): MemoryPolicyStorage {
    return new MemoryPolicyStorage(this.values);
  }

  bytesWritten(): number {
    let total = 0;
    for (const call of this.setCalls) {
      total += new TextEncoder().encode(call.value).byteLength;
    }
    return total;
  }

  chunkKeys(): Array<string> {
    return [...this.values.keys()].filter((key) =>
      key.startsWith(POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX),
    );
  }
}

const makePersister = (
  storage: MemoryPolicyStorage,
  options: {
    readonly chunkSize?: number;
    readonly flushBatch?: number;
    readonly journalBatch?: number;
  } = {},
): PolicyManagedPinsPersister =>
  new PolicyManagedPinsPersister({
    storage,
    manifestKey: POLICY_MANAGED_PINS_MANIFEST_KEY,
    chunkKeyPrefix: POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX,
    ...options,
  });

const seedCommitted = (
  ids: Array<string>,
  options: { readonly chunkSize: number; readonly flushBatch?: number },
): MemoryPolicyStorage => {
  const storage = new MemoryPolicyStorage();
  const persister = makePersister(storage, {
    chunkSize: options.chunkSize,
    flushBatch: options.flushBatch ?? POLICY_MANAGED_PINS_FLUSH_BATCH,
  });
  for (const id of ids) persister.add(id);
  persister.flush();
  return storage;
};

describe("mobile offlinePolicy.logic", () => {
  it("includes unupgraded od_* tracks and updates the signature when they upgrade to a library FLAC track", () => {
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

    expect(beforeDesired).toEqual([keepTrack.id, beforeTrack.id, scopedOdTrack.id]);
    expect(afterDesired).toEqual([keepTrack.id, afterTrack.id, scopedOdTrack.id]);
    expect(computeOfflinePolicySignature("favorites", [keepTrack.id, beforeTrack.id])).not.toBe(
      computeOfflinePolicySignature("favorites", [keepTrack.id, afterTrack.id]),
    );
  });

  it("includes od_* and yt_* tracks in recent policy up to the 25-track cap", () => {
    const t1 = makeTrack("od_yt_one", "YT One");
    const t2 = makeTrack("env_home::yt_two", "YT Two");
    const t3 = makeTrack("trk_three", "Lib Three");

    expect(
      computeDesiredOfflineTrackIds("recent", [t1, t2, t3], new Set(), [t1.id, t2.id, t3.id]),
    ).toEqual([t1.id, t2.id, t3.id]);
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
      "od_pending",
      "trk_keep",
    ]);

    favoriteIds.add("trk_third" as TrackId);
    const upgradedTracks = [...libraryTracks, makeTrack("trk_third", "Third")];
    expect(computeDesiredOfflineTrackIds("favorites", libraryTracks, favoriteIds, [])).toEqual([
      "trk_second",
      "od_pending",
      "trk_keep",
    ]);
    expect(computeDesiredOfflineTrackIds("favorites", upgradedTracks, favoriteIds, [])).toEqual([
      "trk_second",
      "od_pending",
      "trk_keep",
      "trk_third",
    ]);
  });

  it("keeps an unfavorited current download until another song is selected", () => {
    const playing = "trk_playing" as TrackId;
    const next = "trk_next" as TrackId;
    const input = {
      desiredIds: [next],
      pinnedTrackIds: new Set([playing, next]),
      pinningTrackIds: new Set<TrackId>(),
      managedPins: new Set<string>([playing, next]),
    };
    const unfavorited = planOfflinePolicyReconcile({ ...input, currentTrackId: playing });
    expect(unfavorited.unpinIds).toEqual([]);
    expect(unfavorited.staleManagedIds).toEqual([]);
    const refavorited = planOfflinePolicyReconcile({
      ...input,
      desiredIds: [playing, next],
      currentTrackId: playing,
    });
    expect(refavorited.pendingPinIds).toEqual([]);
    const movedOn = planOfflinePolicyReconcile({ ...input, currentTrackId: next });
    expect(movedOn.unpinIds).toEqual([playing]);
    expect(movedOn.staleManagedIds).toEqual([playing]);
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

  it("does not rewrite managed pins at the old 10-pin threshold", () => {
    const storage = new MemoryPolicyStorage();
    const persister = makePersister(storage);

    for (let i = 0; i < 10; i += 1) {
      persister.add(`trk_${i}`);
    }

    expect(storage.setCalls).toHaveLength(0);
    persister.flush();
    expect(
      storage.setCalls.some((call) => call.key.startsWith(POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX)),
    ).toBe(true);
    const reloaded = makePersister(storage.copy());
    expectIds(
      reloaded.ids,
      Array.from({ length: 10 }, (_, i) => `trk_${i}`),
    );
  });

  it("checkpoints 10k managed pins as bounded immutable chunks and reloads the exact set", () => {
    const storage = new MemoryPolicyStorage();
    const persister = makePersister(storage);
    const total = 10_000;
    for (let i = 0; i < total; i += 1) {
      persister.add(`trk_${String(i).padStart(8, "0")}`);
    }
    persister.flush();

    const chunkWrites = storage.setCalls.filter((call) =>
      call.key.startsWith(POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX),
    );
    const manifestWrites = storage.setCalls.length - chunkWrites.length;
    expect(chunkWrites.length).toBeLessThanOrEqual(
      Math.ceil(total / POLICY_MANAGED_PINS_JOURNAL_BATCH) + 1,
    );
    expect(manifestWrites).toBeLessThanOrEqual(
      Math.ceil(total / POLICY_MANAGED_PINS_FLUSH_BATCH) + 1,
    );
    for (const write of chunkWrites) {
      const parsed = JSON.parse(write.value) as { readonly ids: Array<string> };
      expect(parsed.ids.length).toBeLessThanOrEqual(POLICY_MANAGED_PINS_FLUSH_BATCH);
    }
    const reloaded = makePersister(storage.copy());
    expectIds(
      reloaded.ids,
      Array.from({ length: total }, (_, i) => `trk_${String(i).padStart(8, "0")}`),
    );
  });

  it("bounds journal chunk writes and bytes for 50k managed pins", () => {
    const storage = new MemoryPolicyStorage();
    const persister = makePersister(storage);
    const total = 50_000;
    for (let i = 0; i < total; i += 1) {
      persister.add(`trk_${String(i).padStart(8, "0")}`);
    }
    persister.flush();

    const chunkWrites = storage.setCalls.filter((call) =>
      call.key.startsWith(POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX),
    );
    const manifestWrites = storage.setCalls.length - chunkWrites.length;
    expect(chunkWrites.length).toBeLessThanOrEqual(
      Math.ceil(total / POLICY_MANAGED_PINS_JOURNAL_BATCH) + 1,
    );
    expect(manifestWrites).toBeLessThanOrEqual(
      Math.ceil(total / POLICY_MANAGED_PINS_FLUSH_BATCH) + 1,
    );
    expect(storage.bytesWritten()).toBeLessThan(1_500_000);
    const reloaded = makePersister(storage.copy());
    expect(reloaded.ids.size).toBe(total);
    expect(reloaded.ids.has("trk_00000000")).toBe(true);
    expect(reloaded.ids.has("trk_00049999")).toBe(true);
  });

  it("flushes dirty pins once for cancel, epoch change, error, and background", () => {
    const scenarios = ["cancel", "epoch change", "error", "background"] as const;
    for (const scenario of scenarios) {
      const storage = new MemoryPolicyStorage();
      const persister = makePersister(storage);
      persister.add("trk_a");
      persister.add("trk_b");

      if (scenario === "error") {
        try {
          throw new Error("pin failed");
        } catch {
          // The reconcile finally flushes dirty pins even when the pool throws.
        } finally {
          persister.flush();
        }
      } else {
        persister.flush();
      }

      expect(storage.setCalls.length, scenario).toBeGreaterThan(0);
      const reloaded = makePersister(storage.copy());
      expectIds(reloaded.ids, ["trk_a", "trk_b"]);
      const writesBefore = storage.setCalls.length;
      persister.flush();
      expect(storage.setCalls.length, scenario).toBe(writesBefore);
    }
  });

  it("keeps dirty pins after a failed chunk or manifest write so a later flush retries", () => {
    for (const failKeyKind of ["chunk", "manifest"] as const) {
      let failWrite = true;
      const storage = new MemoryPolicyStorage();
      storage.onBeforeSet = (key) => {
        const matches =
          failKeyKind === "manifest"
            ? key === POLICY_MANAGED_PINS_MANIFEST_KEY
            : key.startsWith(POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX);
        if (failWrite && matches) {
          failWrite = false;
          throw new Error("storage unavailable");
        }
      };
      const persister = makePersister(storage);
      persister.add("trk_retry");

      expect(() => persister.flush(), failKeyKind).toThrow("storage unavailable");
      storage.onBeforeSet = null;
      persister.flush();

      const reloaded = makePersister(storage.copy());
      expectIds(reloaded.ids, ["trk_retry"]);
      expect(
        storage.removeCalls.every((key) => key.startsWith(POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX)),
      ).toBe(true);
    }
  });

  it("recovers an exact old or new set from process death at every flush write point", () => {
    const initialIds = ["trk_keep", "trk_remove"];
    const finalIds = ["trk_keep", "trk_add_0", "trk_add_1", "trk_add_2"];
    const seeded = seedCommitted(initialIds, { chunkSize: 2 });

    const dryStorage = seeded.copy();
    const dryPersister = makePersister(dryStorage, { chunkSize: 2, flushBatch: 100 });
    dryPersister.delete("trk_remove");
    for (const id of finalIds.slice(1)) dryPersister.add(id);
    dryPersister.flush();
    const writeCount = dryStorage.setCalls.length;
    expect(writeCount).toBeGreaterThanOrEqual(2);

    for (const failAfterApply of [false, true]) {
      for (let failIndex = 0; failIndex < writeCount; failIndex += 1) {
        const storage = seeded.copy();
        const persister = makePersister(storage, { chunkSize: 2, flushBatch: 100 });
        persister.delete("trk_remove");
        for (const id of finalIds.slice(1)) persister.add(id);
        let setCount = 0;
        const trigger = (): void => {
          const shouldFail = setCount === failIndex;
          setCount += 1;
          if (shouldFail) throw new Error("process killed");
        };
        if (failAfterApply) {
          storage.onAfterSet = trigger;
        } else {
          storage.onBeforeSet = trigger;
        }
        try {
          persister.flush();
        } catch {
          // Simulated abrupt process death.
        }
        const reloaded = makePersister(storage.copy(), { chunkSize: 2, flushBatch: 100 });
        const actual = sortedIds(reloaded.ids);
        const oldSet = sortedIds(initialIds);
        const newSet = sortedIds(finalIds);
        expect(
          [oldSet, newSet],
          `${failAfterApply}:${failIndex}:${actual.join(",")}`,
        ).toContainEqual(actual);
      }
    }
  });

  it("drops corrupted, truncated, or misplaced committed chunks and repairs the manifest", () => {
    const seeded = seedCommitted(["trk_a", "trk_b", "trk_c", "trk_d"], {
      chunkSize: 2,
      flushBatch: 100,
    });
    const manifest = JSON.parse(seeded.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!) as {
      readonly chunks: Array<number>;
    };
    expect(manifest.chunks).toHaveLength(2);
    const corruptKey = `${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}${manifest.chunks[1]}`;
    const originalChunk = seeded.getItem(corruptKey)!;
    const corruptions: Array<[string, string]> = [
      ["truncated", originalChunk.slice(0, Math.floor(originalChunk.length / 2))],
      ["not-json", "{"],
      ["wrong-hash", originalChunk.replace(/"h":"[0-9a-f]+"/u, '"h":"deadbeef"')],
      ["wrong-key", originalChunk.replace(/"k":\d+/u, '"k":999')],
      ["empty-ids", JSON.stringify({ v: 1, k: manifest.chunks[1], ids: [], h: "0" })],
    ];
    for (const [label, corruptValue] of corruptions) {
      const storage = seeded.copy();
      storage.values.set(corruptKey, corruptValue);
      const recovered = makePersister(storage, { chunkSize: 2, flushBatch: 100 });
      expectIds(recovered.ids, ["trk_a", "trk_b"]);
      recovered.flush();
      expect(storage.values.has(corruptKey), label).toBe(false);
      const afterRepair = makePersister(storage.copy(), { chunkSize: 2, flushBatch: 100 });
      expectIds(afterRepair.ids, ["trk_a", "trk_b"]);
      recovered.add("trk_e");
      recovered.flush();
      const withNew = makePersister(storage.copy(), { chunkSize: 2, flushBatch: 100 });
      expectIds(withNew.ids, ["trk_a", "trk_b", "trk_e"]);
    }
  });

  it("ignores chunks missing from the manifest and recovers when the manifest is absent", () => {
    const seeded = seedCommitted(["trk_a", "trk_b"], { chunkSize: 2, flushBatch: 100 });
    const secondStorage = seeded.copy();
    const persister2 = makePersister(secondStorage, { chunkSize: 2, flushBatch: 100 });
    persister2.add("trk_c");
    persister2.add("trk_d");
    persister2.flush();
    const manifest = JSON.parse(seeded.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!) as {
      readonly chunks: Array<number>;
    };
    const unstagedChunk = `${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}${manifest.chunks[0]! + 1}`;
    const validSecondChunk = secondStorage.getItem(
      `${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}${manifest.chunks[0]! + 1}`,
    )!;
    seeded.values.set(unstagedChunk, validSecondChunk);
    const unfilteredStorage = seeded.copy();
    const loaded = makePersister(unfilteredStorage, { chunkSize: 2, flushBatch: 100 });
    expectIds(loaded.ids, ["trk_a", "trk_b"]);
    loaded.add("trk_e");
    loaded.flush();
    expect(unfilteredStorage.chunkKeys().includes(unstagedChunk)).toBe(false);
    const reloaded = makePersister(unfilteredStorage.copy(), { chunkSize: 2, flushBatch: 100 });
    expectIds(reloaded.ids, ["trk_a", "trk_b", "trk_e"]);

    const missingManifest = seeded.copy();
    missingManifest.values.delete(POLICY_MANAGED_PINS_MANIFEST_KEY);
    const orphanId = manifest.chunks[0]! + 50;
    missingManifest.values.set(
      `${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}${orphanId}`,
      validSecondChunk,
    );
    const fresh = makePersister(missingManifest, { chunkSize: 2, flushBatch: 100 });
    expectIds(fresh.ids, []);
    fresh.add("trk_new");
    fresh.flush();
    const afterFresh = makePersister(missingManifest.copy(), { chunkSize: 2, flushBatch: 100 });
    expectIds(afterFresh.ids, ["trk_new"]);
  });

  it("migrates the legacy full-array manifest to chunked storage", () => {
    const storage = new MemoryPolicyStorage([
      [POLICY_MANAGED_PINS_MANIFEST_KEY, JSON.stringify(["trk_legacy_0", "trk_legacy_1"])],
    ]);
    const persister = makePersister(storage, { chunkSize: 1, flushBatch: 100 });
    expectIds(persister.ids, ["trk_legacy_0", "trk_legacy_1"]);
    persister.flush();
    const rawManifest = storage.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!;
    expect(rawManifest.trimStart().startsWith("{")).toBe(true);
    const reloaded = makePersister(storage.copy(), { chunkSize: 1, flushBatch: 100 });
    expectIds(reloaded.ids, ["trk_legacy_0", "trk_legacy_1"]);
  });

  it("treats a corrupt manifest as empty and rewrites a valid manifest on flush", () => {
    const storage = new MemoryPolicyStorage([[POLICY_MANAGED_PINS_MANIFEST_KEY, "{not-valid"]]);
    const persister = makePersister(storage);
    expectIds(persister.ids, []);
    persister.flush();
    expect(storage.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)).toContain('"version":2');
    persister.add("trk_after");
    persister.flush();
    const reloaded = makePersister(storage.copy());
    expectIds(reloaded.ids, ["trk_after"]);
  });

  it("removes replaced chunks on delete and all chunks when cleared", () => {
    const storage = seedCommitted(["trk_a", "trk_b", "trk_c", "trk_d"], {
      chunkSize: 2,
      flushBatch: 100,
    });
    const initialChunkKeys = storage.chunkKeys();
    expect(initialChunkKeys).toHaveLength(2);
    const persister = makePersister(storage, { chunkSize: 2, flushBatch: 100 });
    persister.delete("trk_a");
    persister.delete("trk_missing");
    persister.flush();
    expect(storage.chunkKeys().length).toBeLessThanOrEqual(2);
    expect(storage.removeCalls.length).toBeGreaterThanOrEqual(1);
    const deleteStorage = storage.copy();
    const afterDelete = makePersister(deleteStorage, { chunkSize: 2, flushBatch: 100 });
    expectIds(afterDelete.ids, ["trk_b", "trk_c", "trk_d"]);

    afterDelete.clear();
    afterDelete.flush();
    const afterClear = makePersister(deleteStorage.copy(), { chunkSize: 2, flushBatch: 100 });
    expectIds(afterClear.ids, []);
    expect(deleteStorage.chunkKeys()).toHaveLength(0);
    expect(JSON.parse(deleteStorage.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!)).toEqual({
      version: 2,
      chunks: [],
      nextChunkKey: 3,
    });
  });

  it("flushes reentrant additions and deletions made during a storage write", () => {
    const storage = new MemoryPolicyStorage();
    const persister = makePersister(storage, { chunkSize: 2, flushBatch: 100 });
    persister.add("trk_a");
    persister.add("trk_b");
    persister.add("trk_c");
    let mutated = false;
    storage.onAfterSet = (key) => {
      if (mutated || !key.startsWith(POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX)) return;
      mutated = true;
      persister.add("trk_late");
      persister.delete("trk_a");
    };
    persister.flush();
    expectIds(persister.ids, ["trk_b", "trk_c", "trk_late"]);
    const reloaded = makePersister(storage.copy(), { chunkSize: 2, flushBatch: 100 });
    expectIds(reloaded.ids, ["trk_b", "trk_c", "trk_late"]);
  });

  it("writes journal chunks before manifest checkpoints and recovers them without a manifest", () => {
    const options = { journalBatch: 4, flushBatch: 10, chunkSize: 5 };
    const storage = new MemoryPolicyStorage();
    const persister = makePersister(storage, options);
    for (let i = 0; i < 6; i += 1) persister.add(`trk_${i}`);

    expect(
      storage.setCalls.filter((call) => call.key === POLICY_MANAGED_PINS_MANIFEST_KEY),
    ).toHaveLength(0);
    expect(
      storage.setCalls.filter((call) => call.key.startsWith(POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX)),
    ).toHaveLength(1);
    const reloaded = makePersister(storage.copy(), options);
    expectIds(reloaded.ids, ["trk_0", "trk_1", "trk_2", "trk_3"]);
    reloaded.flush();
    const afterCommit = makePersister(storage.copy(), options);
    expectIds(afterCommit.ids, ["trk_0", "trk_1", "trk_2", "trk_3"]);
  });

  it("recovers the durable prefix when killed at every journal and manifest write point", () => {
    const options = { journalBatch: 2, flushBatch: 4, chunkSize: 2 };
    const ids = Array.from({ length: 7 }, (_, i) => `trk_${i}`);
    const dryStorage = new MemoryPolicyStorage();
    const dryPersister = makePersister(dryStorage, options);
    for (const id of ids) dryPersister.add(id);
    dryPersister.flush();
    const writeCount = dryStorage.setCalls.length;
    expect(writeCount).toBe(6);
    const expectedByAppliedWrites: Array<Array<string>> = [
      [],
      ["trk_0", "trk_1"],
      ["trk_0", "trk_1", "trk_2", "trk_3"],
      ["trk_0", "trk_1", "trk_2", "trk_3"],
      ["trk_0", "trk_1", "trk_2", "trk_3", "trk_4", "trk_5"],
      ["trk_0", "trk_1", "trk_2", "trk_3", "trk_4", "trk_5"],
      ids,
    ];

    for (const failAfterApply of [false, true]) {
      for (let failIndex = 0; failIndex < writeCount; failIndex += 1) {
        const storage = new MemoryPolicyStorage();
        let setCount = 0;
        const trigger = (): void => {
          const shouldFail = setCount === failIndex;
          setCount += 1;
          if (shouldFail) throw new Error("process killed");
        };
        if (failAfterApply) {
          storage.onAfterSet = trigger;
        } else {
          storage.onBeforeSet = trigger;
        }
        try {
          const persister = makePersister(storage, options);
          for (const id of ids) persister.add(id);
          persister.flush();
        } catch {
          // Simulated abrupt process death at this write point.
        }
        storage.onBeforeSet = null;
        storage.onAfterSet = null;
        const applied = failAfterApply ? failIndex + 1 : failIndex;
        const expected = expectedByAppliedWrites[applied]!;
        const reloaded = makePersister(storage, options);
        expectIds(reloaded.ids, expected);
        reloaded.flush();
        const afterCleanup = makePersister(storage.copy(), options);
        expectIds(afterCleanup.ids, expected);
        const finalManifestRaw = storage.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY);
        if (finalManifestRaw === null) {
          expect(storage.chunkKeys()).toHaveLength(0);
        } else {
          const finalManifest = JSON.parse(finalManifestRaw) as {
            readonly chunks: Array<number>;
          };
          expect(sortedIds(storage.chunkKeys())).toEqual(
            sortedIds(
              finalManifest.chunks.map((id) => `${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}${id}`),
            ),
          );
        }
      }
    }
  });

  it("recovers corrupted committed chunks across killed repair writes", () => {
    const options = { chunkSize: 2, flushBatch: 100, journalBatch: 100 };
    const seeded = seedCommitted(["trk_a", "trk_b", "trk_c", "trk_d"], options);
    const manifest = JSON.parse(seeded.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!) as {
      readonly chunks: Array<number>;
    };
    const corruptKey = `${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}${manifest.chunks[1]}`;
    seeded.values.set(corruptKey, seeded.getItem(corruptKey)!.slice(0, 10));
    const dryStorage = seeded.copy();
    const dryPersister = makePersister(dryStorage, options);
    expectIds(dryPersister.ids, ["trk_a", "trk_b"]);
    dryPersister.flush();
    const writeCount = dryStorage.setCalls.length;
    expect(writeCount).toBe(2);

    for (const failAfterApply of [false, true]) {
      for (let failIndex = 0; failIndex < writeCount; failIndex += 1) {
        const storage = seeded.copy();
        let setCount = 0;
        const trigger = (): void => {
          const shouldFail = setCount === failIndex;
          setCount += 1;
          if (shouldFail) throw new Error("process killed");
        };
        if (failAfterApply) storage.onAfterSet = trigger;
        else storage.onBeforeSet = trigger;
        try {
          const persister = makePersister(storage, options);
          persister.flush();
        } catch {
          // Simulated abrupt process death during repair.
        }
        storage.onBeforeSet = null;
        storage.onAfterSet = null;
        const reloaded = makePersister(storage, options);
        expectIds(reloaded.ids, ["trk_a", "trk_b"]);
        reloaded.flush();
        expect(storage.values.has(corruptKey)).toBe(false);
        const afterRepair = makePersister(storage.copy(), options);
        expectIds(afterRepair.ids, ["trk_a", "trk_b"]);
      }
    }
  });

  it("recovers legacy manifest migration across killed migration writes", () => {
    const legacyIds = ["trk_legacy_0", "trk_legacy_1", "trk_legacy_2"];
    const options = { chunkSize: 2, flushBatch: 100, journalBatch: 100 };
    const seeded = new MemoryPolicyStorage([
      [POLICY_MANAGED_PINS_MANIFEST_KEY, JSON.stringify(legacyIds)],
    ]);
    const dryStorage = seeded.copy();
    const dryPersister = makePersister(dryStorage, options);
    expectIds(dryPersister.ids, legacyIds);
    dryPersister.flush();
    const writeCount = dryStorage.setCalls.length;
    expect(writeCount).toBe(3);

    for (const failAfterApply of [false, true]) {
      for (let failIndex = 0; failIndex < writeCount; failIndex += 1) {
        const storage = seeded.copy();
        let setCount = 0;
        const trigger = (): void => {
          const shouldFail = setCount === failIndex;
          setCount += 1;
          if (shouldFail) throw new Error("process killed");
        };
        if (failAfterApply) storage.onAfterSet = trigger;
        else storage.onBeforeSet = trigger;
        try {
          const persister = makePersister(storage, options);
          persister.flush();
        } catch {
          // Simulated abrupt process death during migration.
        }
        storage.onBeforeSet = null;
        storage.onAfterSet = null;
        const reloaded = makePersister(storage, options);
        expectIds(reloaded.ids, legacyIds);
        reloaded.flush();
        expect(storage.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!.trimStart().startsWith("{")).toBe(
          true,
        );
        const afterMigration = makePersister(storage.copy(), options);
        expectIds(afterMigration.ids, legacyIds);
        const orphanKeys = storage.chunkKeys().filter((key) => {
          const id = Number(key.slice(POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX.length));
          const manifest = JSON.parse(storage.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!) as {
            readonly chunks: Array<number>;
          };
          return !manifest.chunks.includes(id);
        });
        expect(orphanKeys).toHaveLength(0);
      }
    }
  });

  it("drops corrupted manifest data and cleans orphan chunks without resurrecting them", () => {
    const options = { chunkSize: 2, flushBatch: 100, journalBatch: 100 };
    const seeded = seedCommitted(["trk_a", "trk_b"], options);
    const chunkKey = `${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}0`;
    const truncated = new MemoryPolicyStorage([
      [POLICY_MANAGED_PINS_MANIFEST_KEY, '{"version":2,"chunks":[0,'],
      [chunkKey, seeded.getItem(chunkKey)!],
    ]);
    const persister = makePersister(truncated, options);
    expectIds(persister.ids, []);
    persister.flush();
    expect(truncated.values.has(chunkKey)).toBe(false);
    expect(JSON.parse(truncated.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!)).toEqual({
      version: 2,
      chunks: [],
      nextChunkKey: 1,
    });
    const reloaded = makePersister(truncated.copy(), options);
    expectIds(reloaded.ids, []);
  });

  it("cleans retired chunks after a killed removal or failed removal", () => {
    const options = { chunkSize: 2, flushBatch: 100, journalBatch: 100 };
    const seeded = seedCommitted(["trk_a", "trk_b", "trk_c", "trk_d"], options);
    const storage = seeded.copy();
    const persister = makePersister(storage, options);
    let removeFailed = true;
    storage.onBeforeRemove = () => {
      if (removeFailed) throw new Error("remove failed");
    };
    persister.delete("trk_a");
    persister.flush();
    expectIds(persister.ids, ["trk_b", "trk_c", "trk_d"]);
    const manifestWithRetired = JSON.parse(storage.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!) as {
      readonly retired?: Array<number>;
    };
    expect(manifestWithRetired.retired).toContain(0);
    expect(storage.values.has(`${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}0`)).toBe(true);

    removeFailed = false;
    const reloaded = makePersister(storage, options);
    expectIds(reloaded.ids, ["trk_b", "trk_c", "trk_d"]);
    reloaded.flush();
    expect(storage.values.has(`${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}0`)).toBe(false);
    expect(JSON.parse(storage.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!)).not.toHaveProperty(
      "retired",
    );
    const afterCleanup = makePersister(storage.copy(), options);
    expectIds(afterCleanup.ids, ["trk_b", "trk_c", "trk_d"]);
  });

  it("ignores malformed retired metadata and repairs the manifest without losing chunks", () => {
    const options = { chunkSize: 2, flushBatch: 100, journalBatch: 100 };
    const seeded = seedCommitted(["trk_a", "trk_b"], options);
    const manifest = JSON.parse(seeded.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!) as Record<
      string,
      unknown
    >;
    seeded.values.set(
      POLICY_MANAGED_PINS_MANIFEST_KEY,
      JSON.stringify({ ...manifest, retired: "bad" }),
    );
    const persister = makePersister(seeded, options);
    expectIds(persister.ids, ["trk_a", "trk_b"]);
    persister.flush();
    expect(JSON.parse(seeded.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!)).toEqual(manifest);
    const reloaded = makePersister(seeded.copy(), options);
    expectIds(reloaded.ids, ["trk_a", "trk_b"]);
  });

  it("recovers later journal chunks after a truncated journal chunk", () => {
    const options = { journalBatch: 2, flushBatch: 100, chunkSize: 2 };
    const storage = new MemoryPolicyStorage();
    const persister = makePersister(storage, options);
    persister.add("trk_a");
    persister.add("trk_b");
    persister.add("trk_c");
    persister.add("trk_d");
    const firstChunkKey = `${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}0`;
    storage.values.set(firstChunkKey, storage.getItem(firstChunkKey)!.slice(0, 8));

    const reloaded = makePersister(storage, options);
    expectIds(reloaded.ids, ["trk_c", "trk_d"]);
    reloaded.flush();
    expect(storage.values.has(firstChunkKey)).toBe(false);
    const afterRepair = makePersister(storage.copy(), options);
    expectIds(afterRepair.ids, ["trk_c", "trk_d"]);
  });

  it("recovers journal chunks from legacy v2 manifests without nextChunkKey", () => {
    const options = { chunkSize: 2, flushBatch: 100, journalBatch: 2 };
    const storage = seedCommitted(["trk_a", "trk_b"], options);
    const manifest = JSON.parse(storage.getItem(POLICY_MANAGED_PINS_MANIFEST_KEY)!) as Record<
      string,
      unknown
    >;
    delete manifest.nextChunkKey;
    storage.values.set(POLICY_MANAGED_PINS_MANIFEST_KEY, JSON.stringify(manifest));

    const persister = makePersister(storage, options);
    persister.add("trk_c");
    persister.add("trk_d");
    expect(storage.getItem(`${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}1`)).not.toBeNull();
    const reloaded = makePersister(storage.copy(), options);
    expectIds(reloaded.ids, ["trk_a", "trk_b", "trk_c", "trk_d"]);
  });

  it("preserves the chunk key high-water mark after deleting the highest chunk before journaling", () => {
    const options = { chunkSize: 1, flushBatch: 100, journalBatch: 2 };
    const storage = seedCommitted(["trk_a", "trk_b", "trk_c"], options);
    const persister = makePersister(storage, options);
    persister.delete("trk_c");
    persister.flush();
    expect(storage.getItem(`${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}2`)).toBeNull();

    const restarted = makePersister(storage, options);
    restarted.add("trk_d");
    restarted.add("trk_e");
    expect(storage.getItem(`${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}3`)).not.toBeNull();
    const reloaded = makePersister(storage.copy(), options);
    expectIds(reloaded.ids, ["trk_a", "trk_b", "trk_d", "trk_e"]);
  });

  it("flushes reentrant mutations during journal chunk and manifest writes", () => {
    const options = { journalBatch: 2, flushBatch: 100, chunkSize: 2 };
    const storage = new MemoryPolicyStorage();
    const persister = makePersister(storage, options);
    let mutated = false;
    storage.onAfterSet = (key) => {
      if (mutated || key !== `${POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX}0`) return;
      mutated = true;
      persister.add("trk_c");
      persister.add("trk_d");
      persister.delete("trk_a");
    };
    persister.add("trk_a");
    persister.add("trk_b");
    persister.flush();
    expectIds(persister.ids, ["trk_b", "trk_c", "trk_d"]);
    const reloaded = makePersister(storage.copy(), options);
    expectIds(reloaded.ids, ["trk_b", "trk_c", "trk_d"]);

    const manifestStorage = new MemoryPolicyStorage();
    const manifestPersister = makePersister(manifestStorage, options);
    let manifestMutated = false;
    manifestStorage.onAfterSet = (key) => {
      if (manifestMutated || key !== POLICY_MANAGED_PINS_MANIFEST_KEY) return;
      manifestMutated = true;
      manifestPersister.add("trk_late");
      manifestPersister.delete("trk_b");
    };
    manifestPersister.add("trk_a");
    manifestPersister.add("trk_b");
    manifestPersister.flush();
    expectIds(manifestPersister.ids, ["trk_a", "trk_late"]);
    const manifestReloaded = makePersister(manifestStorage.copy(), options);
    expectIds(manifestReloaded.ids, ["trk_a", "trk_late"]);
    const writesBefore = manifestStorage.setCalls.length;
    manifestPersister.flush();
    expect(manifestStorage.setCalls.length).toBe(writesBefore);
  });

  it("drains more than eight reentrant flush mutations before returning", () => {
    const options = { journalBatch: 100, flushBatch: 100, chunkSize: 1 };
    const storage = new MemoryPolicyStorage();
    const persister = makePersister(storage, options);
    let added = 0;
    storage.onAfterSet = (key) => {
      if (!key.startsWith(POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX) || added >= 10) return;
      added += 1;
      persister.add(`trk_late_${added}`);
    };
    persister.add("trk_a");
    persister.flush();
    expectIds(persister.ids, [
      "trk_a",
      ...Array.from({ length: 10 }, (_, i) => `trk_late_${i + 1}`),
    ]);
    const reloaded = makePersister(storage.copy(), options);
    expectIds(reloaded.ids, [
      "trk_a",
      ...Array.from({ length: 10 }, (_, i) => `trk_late_${i + 1}`),
    ]);
  });
});

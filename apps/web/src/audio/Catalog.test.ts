import type { Track, TrackId } from "@grace/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Catalog, type CatalogOptions } from "./Catalog.ts";

const tid = (id: string) => id as TrackId;
const CACHE_NAME = "grace-catalog-v1";
const BASE_KEY = "/.grace/catalog";
const DELTA_KEY = "/.grace/catalog.delta";

interface PutRecord {
  readonly key: string;
  readonly bytes: number;
}

const makeTrack = (id: string, overrides: Partial<Track> = {}): Track => ({
  id: tid(id),
  album: "Album",
  title: "Title",
  artist: "Artist",
  durationMs: 2000,
  codec: "flac",
  hasLyrics: false,
  sizeBytes: 4,
  updatedAtMs: 0,
  ...overrides,
});

const setupEnv = () => {
  const localMap = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => localMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      localMap.set(k, v);
    },
    removeItem: (k: string) => {
      localMap.delete(k);
    },
  });
  vi.stubGlobal("indexedDB", undefined);

  const stores = new Map<string, Map<string, Response>>();
  const puts: PutRecord[] = [];
  const getStore = (name: string) => {
    let store = stores.get(name);
    if (!store) {
      store = new Map();
      stores.set(name, store);
    }
    return store;
  };
  vi.stubGlobal("caches", {
    match: async (key: string, opts?: { readonly cacheName?: string }) =>
      opts?.cacheName ? getStore(opts.cacheName).get(key)?.clone() : undefined,
    open: async (name: string) => {
      const store = getStore(name);
      return {
        match: async (key: string) => store.get(key)?.clone(),
        put: async (key: string, value: Response) => {
          const text = await value.text();
          puts.push({ key, bytes: new TextEncoder().encode(text).byteLength });
          store.set(key, new Response(text, { headers: { "content-type": "application/json" } }));
        },
        delete: async (key: string) => store.delete(key),
        keys: async () =>
          [...store.keys()].map((path) => ({ url: new URL(path, "https://grace.test").href })),
      };
    },
  });
  return {
    localMap,
    puts,
    cache: () => getStore(CACHE_NAME),
    store: (name: string) => getStore(name),
  };
};

const restoreCatalog = async (options?: CatalogOptions) => {
  const published: Array<ReadonlyArray<Track>> = [];
  const catalog = new Catalog((tracks) => {
    published.push([...tracks]);
  }, options);
  await catalog.restore();
  return {
    catalog,
    published,
    tracks: () => published[published.length - 1] ?? [],
  };
};

const writeDeltaLog = (
  env: ReturnType<typeof setupEnv>,
  key: string,
  value: unknown,
  cacheName = CACHE_NAME,
) => {
  env.store(cacheName).set(
    key,
    new Response(JSON.stringify(value), {
      headers: { "content-type": "application/json" },
    }),
  );
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Catalog delta log persistence", () => {
  it("writes a base snapshot once, appends delta logs for later changes, and restores the exact state", async () => {
    const env = setupEnv();
    const t1 = makeTrack("a", { title: "Alpha" });
    const t2 = makeTrack("b", { title: "Beta" });
    const t3 = makeTrack("c", { title: "Gamma" });
    const catalog = new Catalog(() => {});

    await catalog.applyDelta([t1, t2], [], 2);
    await catalog.flushPersist();
    expect(env.puts.map((put) => put.key)).toEqual([BASE_KEY]);
    const base = (await env.cache().get(BASE_KEY)!.clone().json()) as {
      snapshotGeneration: string;
      cursor: number;
    };
    expect(typeof base.snapshotGeneration).toBe("string");
    expect(env.cache().has(DELTA_KEY)).toBe(false);

    await catalog.applyDelta([t3], [t1.id], 4);
    await catalog.flushPersist();
    expect(env.puts.map((put) => put.key)).toEqual([BASE_KEY, DELTA_KEY]);
    const deltaLog = (await env.cache().get(DELTA_KEY)!.clone().json()) as {
      version: number;
      generation: string;
      deltas: Array<{
        cursor: number;
        upsertedTracks: Track[];
        removedTrackIds: string[];
      }>;
    };
    expect(deltaLog.version).toBe(1);
    expect(deltaLog.generation).toBe(base.snapshotGeneration);
    expect(deltaLog.deltas).toHaveLength(1);
    expect(deltaLog.deltas[0]!.cursor).toBe(4);
    expect(deltaLog.deltas[0]!.removedTrackIds).toEqual([t1.id]);
    expect(deltaLog.deltas[0]!.upsertedTracks).toEqual([t3]);

    const t2Updated = makeTrack("b", { title: "Beta Updated" });
    await catalog.applyDelta([t2Updated], [], 5);
    await catalog.flushPersist();
    expect(env.puts.map((put) => put.key)).toEqual([BASE_KEY, DELTA_KEY, DELTA_KEY]);
    expect(env.localMap.get("grace.catalogCursor.v1")).toBe("5");
    expect(JSON.parse(env.localMap.get("grace.catalogCursorMeta.v1") ?? "{}")).toEqual({
      cursor: 5,
      snapshotGeneration: `${base.snapshotGeneration}:2`,
    });

    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(5);
    expect(restored.tracks().map((track) => track.id)).toEqual([t2.id, t3.id]);
    expect(restored.tracks()).toEqual([t2Updated, t3]);
  });

  it("coalesces a burst of deltas into a single delta-log write without rewriting the base snapshot", async () => {
    const env = setupEnv();
    const baseTrack = makeTrack("base", { title: "Base" });
    const catalog = new Catalog(() => {});
    await catalog.applyDelta([baseTrack], [], 1);
    await catalog.flushPersist();
    const baseGeneration = (
      (await env.cache().get(BASE_KEY)!.clone().json()) as { snapshotGeneration: string }
    ).snapshotGeneration;

    const burst: Track[] = [];
    for (let index = 0; index < 20; index += 1) {
      const track = makeTrack(`burst-${String(index).padStart(2, "0")}`, {
        title: `Burst ${String(index).padStart(2, "0")}`,
        updatedAtMs: index,
      });
      burst.push(track);
      await catalog.applyDelta([track], [], index + 2);
    }
    await catalog.flushPersist();

    expect(env.puts.filter((put) => put.key === BASE_KEY)).toHaveLength(1);
    expect(env.puts.filter((put) => put.key === DELTA_KEY)).toHaveLength(1);
    const deltaLog = (await env.cache().get(DELTA_KEY)!.clone().json()) as {
      generation: string;
      deltas: Array<{ cursor: number }>;
    };
    expect(deltaLog.generation).toBe(baseGeneration);
    expect(deltaLog.deltas.map((delta) => delta.cursor)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 2),
    );

    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(21);
    expect(restored.tracks()).toEqual([baseTrack, ...burst]);
  });

  it("compacts at the delta count threshold, writes a fresh base generation, and deletes the delta log", async () => {
    const env = setupEnv();
    const baseTrack = makeTrack("seed", { title: "Seed" });
    const catalog = new Catalog(() => {});
    await catalog.applyDelta([baseTrack], [], 1);
    await catalog.flushPersist();
    const firstGeneration = (
      (await env.cache().get(BASE_KEY)!.clone().json()) as { snapshotGeneration: string }
    ).snapshotGeneration;

    for (let index = 1; index <= 64; index += 1) {
      await catalog.applyDelta(
        [makeTrack(`delta-${String(index).padStart(2, "0")}`, { title: `Delta ${index}` })],
        [],
        index + 1,
      );
      await catalog.flushPersist();
    }
    expect(env.puts.filter((put) => put.key === BASE_KEY)).toHaveLength(1);
    expect(env.cache().has(DELTA_KEY)).toBe(true);
    expect(
      ((await env.cache().get(DELTA_KEY)!.clone().json()) as { deltas: unknown[] }).deltas,
    ).toHaveLength(64);

    const compactionTrack = makeTrack("compaction", { title: "Compaction" });
    await catalog.applyDelta([compactionTrack], [], 66);
    await catalog.flushPersist();

    expect(env.puts.filter((put) => put.key === BASE_KEY)).toHaveLength(2);
    expect(env.cache().has(DELTA_KEY)).toBe(false);
    const compacted = (await env.cache().get(BASE_KEY)!.clone().json()) as {
      snapshotGeneration: string;
      cursor: number;
      upsertedTracks: Track[];
    };
    expect(compacted.snapshotGeneration).not.toBe(firstGeneration);
    expect(compacted.cursor).toBe(66);
    expect(compacted.upsertedTracks).toHaveLength(66);
    expect(compacted.upsertedTracks).toContainEqual(compactionTrack);
    expect(JSON.parse(env.localMap.get("grace.catalogCursorMeta.v1") ?? "{}")).toEqual({
      cursor: 66,
      snapshotGeneration: compacted.snapshotGeneration,
    });

    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(66);
    expect(restored.tracks()).toHaveLength(66);
    expect(restored.tracks()).toEqual(compacted.upsertedTracks);
  });

  it("compacts when the delta item threshold is exceeded", async () => {
    const env = setupEnv();
    const catalog = new Catalog(() => {});
    await catalog.applyDelta([makeTrack("seed", { title: "Seed" })], [], 1);
    await catalog.flushPersist();

    const batch = Array.from({ length: 257 }, (_, index) =>
      makeTrack(`item-${String(index).padStart(3, "0")}`, { title: `Item ${index}` }),
    );
    await catalog.applyDelta(batch, [], 2);
    await catalog.flushPersist();

    expect(env.puts.filter((put) => put.key === BASE_KEY)).toHaveLength(2);
    expect(env.cache().has(DELTA_KEY)).toBe(false);
    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(2);
    expect(restored.tracks()).toHaveLength(258);
  });

  it("ignores a stale delta log with a mismatched generation and does not trust its durable cursor", async () => {
    const env = setupEnv();
    const baseTrack = makeTrack("base", { title: "Base" });
    const deltaTrack = makeTrack("delta", { title: "Delta" });
    const staleTrack = makeTrack("stale", { title: "Stale" });
    const catalog = new Catalog(() => {});
    await catalog.applyDelta([baseTrack], [], 3);
    await catalog.flushPersist();
    const baseGeneration = (
      (await env.cache().get(BASE_KEY)!.clone().json()) as { snapshotGeneration: string }
    ).snapshotGeneration;

    await catalog.applyDelta([deltaTrack], [], 5);
    await catalog.flushPersist();
    expect(env.localMap.get("grace.catalogCursor.v1")).toBe("5");

    writeDeltaLog(env, DELTA_KEY, {
      version: 1,
      generation: "stale-generation",
      deltas: [
        {
          cursor: 9,
          upsertedTracks: [staleTrack],
          removedTrackIds: [baseTrack.id],
        },
      ],
    });

    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(3);
    expect(restored.tracks()).toEqual([baseTrack]);

    // A delta log for a newer base generation that does not match the persisted base is ignored too.
    writeDeltaLog(env, DELTA_KEY, {
      version: 1,
      generation: baseGeneration,
      deltas: [
        {
          cursor: 5,
          upsertedTracks: [deltaTrack],
          removedTrackIds: [],
        },
      ],
    });
    writeDeltaLog(env, DELTA_KEY, {
      version: 1,
      generation: `${baseGeneration}-old`,
      deltas: [
        {
          cursor: 5,
          upsertedTracks: [staleTrack],
          removedTrackIds: [],
        },
      ],
    });
    const restoredStaleNewer = await restoreCatalog();
    expect(restoredStaleNewer.catalog.getCursor()).toBe(3);
    expect(restoredStaleNewer.tracks()).toEqual([baseTrack]);
  });

  it("ignores corrupt or truncated delta log JSON without losing the base snapshot", async () => {
    const env = setupEnv();
    const baseTrack = makeTrack("base", { title: "Base" });
    const deltaTrack = makeTrack("delta", { title: "Delta" });
    const catalog = new Catalog(() => {});
    await catalog.applyDelta([baseTrack], [], 1);
    await catalog.flushPersist();
    const baseGeneration = (
      (await env.cache().get(BASE_KEY)!.clone().json()) as { snapshotGeneration: string }
    ).snapshotGeneration;
    await catalog.applyDelta([deltaTrack], [], 2);
    await catalog.flushPersist();

    env.cache().set(DELTA_KEY, new Response('{"version":1,"generation":"', { status: 200 }));
    const truncated = await restoreCatalog();
    expect(truncated.catalog.getCursor()).toBe(1);
    expect(truncated.tracks()).toEqual([baseTrack]);

    writeDeltaLog(env, DELTA_KEY, {
      version: 1,
      generation: baseGeneration,
      deltas: "not-an-array",
    });
    const malformed = await restoreCatalog();
    expect(malformed.catalog.getCursor()).toBe(1);
    expect(malformed.tracks()).toEqual([baseTrack]);

    writeDeltaLog(env, DELTA_KEY, {
      version: 1,
      generation: baseGeneration,
      deltas: [
        {
          cursor: 2,
          upsertedTracks: [{ id: "broken" }],
          removedTrackIds: [],
        },
      ],
    });
    const invalidTrack = await restoreCatalog();
    expect(invalidTrack.catalog.getCursor()).toBe(1);
    expect(invalidTrack.tracks()).toEqual([baseTrack]);
  });

  it("ignores delta logs with non-monotonic or out-of-order cursors", async () => {
    const env = setupEnv();
    const baseTrack = makeTrack("base", { title: "Base" });
    const t1 = makeTrack("one", { title: "One" });
    const t2 = makeTrack("two", { title: "Two" });
    const catalog = new Catalog(() => {});
    await catalog.applyDelta([baseTrack], [], 1);
    await catalog.flushPersist();
    const baseGeneration = (
      (await env.cache().get(BASE_KEY)!.clone().json()) as { snapshotGeneration: string }
    ).snapshotGeneration;

    writeDeltaLog(env, DELTA_KEY, {
      version: 1,
      generation: baseGeneration,
      deltas: [
        { cursor: 2, upsertedTracks: [t1], removedTrackIds: [] },
        { cursor: 2, upsertedTracks: [t2], removedTrackIds: [] },
      ],
    });
    const duplicateCursor = await restoreCatalog();
    expect(duplicateCursor.catalog.getCursor()).toBe(1);
    expect(duplicateCursor.tracks()).toEqual([baseTrack]);

    writeDeltaLog(env, DELTA_KEY, {
      version: 1,
      generation: baseGeneration,
      deltas: [
        { cursor: 3, upsertedTracks: [t1], removedTrackIds: [] },
        { cursor: 2, upsertedTracks: [t2], removedTrackIds: [] },
      ],
    });
    const decreasingCursor = await restoreCatalog();
    expect(decreasingCursor.catalog.getCursor()).toBe(1);
    expect(decreasingCursor.tracks()).toEqual([baseTrack]);
  });

  it("restores legacy base snapshots without a generation and writes a fresh base on the next change", async () => {
    const env = setupEnv();
    const t1 = makeTrack("legacy-1", { title: "Legacy 1" });
    const t2 = makeTrack("legacy-2", { title: "Legacy 2" });
    env.cache().set(
      BASE_KEY,
      Response.json({
        fromCursor: 0,
        cursor: 7,
        hasMore: false,
        removedTrackIds: [],
        upsertedTracks: [t1, t2],
      }),
    );
    env.localMap.set("grace.catalogCursor.v1", "9");

    const legacy = await restoreCatalog();
    expect(legacy.catalog.getCursor()).toBe(9);
    expect(legacy.tracks()).toEqual([t1, t2]);

    const t3 = makeTrack("legacy-3", { title: "Legacy 3" });
    await legacy.catalog.applyDelta([t3], [], 10);
    await legacy.catalog.flushPersist();
    expect(env.puts.map((put) => put.key)).toEqual([BASE_KEY]);
    const base = (await env.cache().get(BASE_KEY)!.clone().json()) as {
      snapshotGeneration: string;
      cursor: number;
      upsertedTracks: Track[];
    };
    expect(typeof base.snapshotGeneration).toBe("string");
    expect(base.cursor).toBe(10);
    expect(base.upsertedTracks).toEqual([t1, t2, t3]);
    expect(env.cache().has(DELTA_KEY)).toBe(false);

    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(10);
    expect(restored.tracks()).toEqual([t1, t2, t3]);
  });

  it("resetCursor clears both the base snapshot and delta log keys and resets persistence state", async () => {
    const env = setupEnv();
    const t1 = makeTrack("a", { title: "Alpha" });
    const t2 = makeTrack("b", { title: "Beta" });
    const catalog = new Catalog(() => {});
    await catalog.applyDelta([t1], [], 1);
    await catalog.flushPersist();
    await catalog.applyDelta([t2], [], 2);
    await catalog.flushPersist();
    expect(env.cache().has(BASE_KEY)).toBe(true);
    expect(env.cache().has(DELTA_KEY)).toBe(true);

    await catalog.resetCursor();
    expect(catalog.getCursor()).toBe(0);
    expect(env.cache().has(BASE_KEY)).toBe(false);
    expect(env.cache().has(DELTA_KEY)).toBe(false);
    expect(env.localMap.get("grace.catalogCursor.v1")).toBe("0");
    expect(JSON.parse(env.localMap.get("grace.catalogCursorMeta.v1") ?? "{}")).toEqual({
      cursor: 0,
    });

    await catalog.applyDelta([t1], [], 1);
    await catalog.flushPersist();
    expect(env.puts.map((put) => put.key).slice(-1)).toEqual([BASE_KEY]);
    expect(env.cache().has(DELTA_KEY)).toBe(false);
    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(1);
    expect(restored.tracks()).toEqual([t1]);
  });

  it("scopes the delta log key to the same environment namespace as the base snapshot", async () => {
    const env = setupEnv();
    const envId = "env / primary" as NonNullable<CatalogOptions["envId"]>;
    const encoded = encodeURIComponent(envId);
    const options: CatalogOptions = { envId, isPrimary: false };
    const t1 = makeTrack("a", { title: "Alpha" });
    const t2 = makeTrack("b", { title: "Beta" });
    const catalog = new Catalog(() => {}, options);
    await catalog.applyDelta([t1], [], 1);
    await catalog.flushPersist();
    await catalog.applyDelta([t2], [], 2);
    await catalog.flushPersist();

    const baseKey = `/.grace/catalog/${encoded}`;
    const deltaKey = `/.grace/catalog/${encoded}.delta`;
    expect(env.puts.map((put) => put.key)).toEqual([baseKey, deltaKey]);
    expect(env.cache().has(BASE_KEY)).toBe(false);
    expect(env.cache().has(DELTA_KEY)).toBe(false);

    const restored = await restoreCatalog(options);
    expect(restored.catalog.getCursor()).toBe(2);
    expect(restored.tracks()).toEqual([t1, t2]);
  });

  it("matches a full-snapshot persist exactly across a randomized 300-operation differential sequence", async () => {
    const env = setupEnv();
    let seed = 0x5eed1234;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const ids = Array.from(
      { length: 40 },
      (_, index) => `id-${String((index * 17) % 40).padStart(3, "0")}`,
    );
    const randomId = () => ids[next() % ids.length]!;
    const reference = new Map<TrackId, Track>();
    let expectedCursor = 0;
    let titleCounter = 0;
    const catalog = new Catalog(() => {});

    for (let op = 0; op < 300; op += 1) {
      if (op % 9 !== 0) {
        expectedCursor += 1 + (next() % 3);
      }
      const upserts: Track[] = [];
      const removedIds: TrackId[] = [];
      const upsertCount = next() % 3;
      for (let index = 0; index < upsertCount; index += 1) {
        const id = randomId();
        titleCounter += 1;
        const track = makeTrack(id, {
          title: `Title ${titleCounter}`,
          artist: `Artist ${next() % 7}`,
          album: `Album ${next() % 5}`,
          trackNumber: next() % 12,
          discNumber: 1 + (next() % 2),
          durationMs: next() % 5000,
          sizeBytes: next() % 10_000,
          updatedAtMs: titleCounter,
        });
        upserts.push(track);
      }
      const removeCount = next() % 3;
      for (let index = 0; index < removeCount; index += 1) {
        removedIds.push(tid(randomId()));
      }
      await catalog.applyDelta(upserts, removedIds, expectedCursor);
      for (const id of removedIds) reference.delete(id);
      for (const track of upserts) reference.set(track.id, track);
      await catalog.flushPersist();
    }
    expect(reference.size).toBeGreaterThan(0);
    expect(env.puts.some((put) => put.key === DELTA_KEY)).toBe(true);
    expect(env.puts.filter((put) => put.key === BASE_KEY).length).toBeGreaterThan(1);

    const full = new Catalog(() => {});
    await full.applyDelta([...reference.values()], [], expectedCursor);
    await full.flushPersist();

    const restoredDelta = await restoreCatalog();
    const restoredFull = await restoreCatalog();
    expect(restoredDelta.catalog.getCursor()).toBe(expectedCursor);
    expect(restoredDelta.catalog.getCursor()).toBe(restoredFull.catalog.getCursor());
    expect(new Map(restoredDelta.tracks().map((track) => [track.id, track]))).toEqual(reference);
    expect(restoredDelta.tracks()).toEqual(restoredFull.tracks());
    expect(JSON.stringify(restoredDelta.tracks())).toBe(JSON.stringify(restoredFull.tracks()));
  });

  it("defers publish, sort, and cursor advancement until flushed", async () => {
    const env = setupEnv();
    const published: Array<ReadonlyArray<Track>> = [];
    const catalog = new Catalog((tracks) => {
      published.push(tracks);
    });

    const t1 = makeTrack("t1", { artist: "Beta", title: "One", updatedAtMs: 1 });
    const t2 = makeTrack("t2", { artist: "Alpha", title: "Two", updatedAtMs: 2 });
    const t3 = makeTrack("t3", { artist: "Gamma", title: "Three", updatedAtMs: 3 });
    const t2v2 = makeTrack("t2", { artist: "Alpha", title: "Two Edited", updatedAtMs: 4 });
    const t4 = makeTrack("t4", { artist: "Alpha", title: "Zero", updatedAtMs: 5 });

    // Page 1 publishes immediately for instant first paint.
    await catalog.applyDelta([t1], [], 1, { deferPersist: true });
    expect(published).toHaveLength(1);
    expect(catalog.getCursor()).toBe(1);

    // Pages 2..4 are deferred: no publishes, no cursor bump, no cache writes.
    await catalog.applyDelta([t2, t3], [], 2, { deferPersist: true, deferPublish: true });
    await catalog.applyDelta([t2v2], [t3.id], 3, { deferPersist: true, deferPublish: true });
    await catalog.applyDelta([t4], [], 4, { deferPersist: true, deferPublish: true });
    expect(published).toHaveLength(1);
    expect(catalog.getCursor()).toBe(1);
    expect(env.puts).toHaveLength(0);

    // Flushing publishes all deferred changes once in sorted order and advances cursor.
    await catalog.applyDelta([], [], 4, { deferPersist: true });
    expect(published).toHaveLength(2);
    expect(catalog.getCursor()).toBe(4);
    expect(published[1]!.map((t) => t.id)).toEqual([t2v2.id, t4.id, t1.id]);
    expect(published[1]!.find((t) => t.id === t2v2.id)?.title).toBe("Two Edited");

    // Compare against sequential applyDelta for exact parity.
    const seqPublished: Array<ReadonlyArray<Track>> = [];
    const seq = new Catalog((tracks) => {
      seqPublished.push(tracks);
    });
    await seq.applyDelta([t1], [], 1, { deferPersist: true });
    await seq.applyDelta([t2, t3], [], 2, { deferPersist: true });
    await seq.applyDelta([t2v2], [t3.id], 3, { deferPersist: true });
    await seq.applyDelta([t4], [], 4, { deferPersist: true });
    expect(published[1]!.map((t) => t.id)).toEqual(seqPublished.at(-1)!.map((t) => t.id));
    expect(published[1]).toEqual(seqPublished.at(-1));

    // flushPersist also flushes any pending deferred deltas before persisting.
    const t5 = makeTrack("t5", { artist: "Delta", title: "Five", updatedAtMs: 6 });
    await catalog.applyDelta([t5], [], 5, { deferPersist: true, deferPublish: true });
    expect(published).toHaveLength(2);
    expect(catalog.getCursor()).toBe(4);
    await catalog.flushPersist();
    expect(published).toHaveLength(3);
    expect(catalog.getCursor()).toBe(5);
    expect(published[2]!.some((t) => t.id === t5.id)).toBe(true);
    expect(env.puts.length).toBeGreaterThanOrEqual(1);
  });

  it("flushes cursor-only deferred updates without extra publishes", async () => {
    setupEnv();
    const published: Array<ReadonlyArray<Track>> = [];
    const catalog = new Catalog((tracks) => {
      published.push(tracks);
    });
    const t1 = makeTrack("t1", { artist: "Alpha", title: "One" });
    await catalog.applyDelta([t1], [], 1);
    await catalog.flushPersist();
    expect(published).toHaveLength(1);
    expect(catalog.getCursor()).toBe(1);

    await catalog.applyDelta([], [], 5, { deferPersist: true, deferPublish: true });
    expect(catalog.getCursor()).toBe(1);
    await catalog.flushPersist();
    expect(published).toHaveLength(1);
    expect(catalog.getCursor()).toBe(5);
  });

  it("keeps limit=1000 across all pages of cold-start and reset syncs while using 200 for small incremental syncs", async () => {
    setupEnv();
    vi.stubGlobal("document", { hidden: false });

    const requests: string[] = [];
    let statsCursor = 2_500;
    let statsTrackCount = 2_500;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        requests.push(url);
        if (url === "/api/stats") {
          return Response.json({
            trackCount: statsTrackCount,
            albumCount: 10,
            artistCount: 10,
            memoryCount: 0,
            syncCursor: statsCursor,
          });
        }
        const parsed = new URL(url, "https://grace.test");
        if (parsed.pathname === "/api/sync") {
          const cursor = Number(parsed.searchParams.get("cursor"));
          const limit = Number(parsed.searchParams.get("limit"));
          const nextCursor = Math.min(statsCursor, cursor + limit);
          const count = nextCursor - cursor;
          const upsertedTracks = Array.from({ length: count }, (_, idx) =>
            makeTrack(`trk-${cursor + idx}`, { title: `Track ${cursor + idx}` }),
          );
          return Response.json({
            fromCursor: cursor,
            cursor: nextCursor,
            serverMaxCursor: statsCursor,
            hasMore: nextCursor < statsCursor,
            upsertedTracks,
            removedTrackIds: [],
          });
        }
        return Response.json({});
      }),
    );

    const catalog = new Catalog(() => {});

    // Cold-start sync (cursor 0 -> 2500): every page must keep limit=1000.
    await catalog.refresh();
    expect(requests.filter((u) => u.startsWith("/api/sync?"))).toEqual([
      "/api/sync?cursor=0&limit=1000",
      "/api/sync?cursor=1000&limit=1000",
      "/api/sync?cursor=2000&limit=1000",
    ]);
    expect(catalog.getCursor()).toBe(2_500);

    // Small incremental sync (2500 -> 2520, gap 20 <= 200): must use limit=200.
    requests.length = 0;
    statsCursor = 2_520;
    statsTrackCount = 2_520;
    await catalog.refresh();
    expect(requests.filter((u) => u.startsWith("/api/sync?"))).toEqual([
      "/api/sync?cursor=2500&limit=200",
    ]);
    expect(catalog.getCursor()).toBe(2_520);

    // Large incremental catch-up (2520 -> 3700, gap 1180 > 200): uses 1000 while gap > 200, then 200.
    requests.length = 0;
    statsCursor = 3_700;
    statsTrackCount = 3_700;
    await catalog.refresh();
    expect(requests.filter((u) => u.startsWith("/api/sync?"))).toEqual([
      "/api/sync?cursor=2520&limit=1000",
      "/api/sync?cursor=3520&limit=200",
    ]);
    expect(catalog.getCursor()).toBe(3_700);

    // Reset sync (server cursor rolled back to 2150 < 3700): resets to 0 and keeps limit=1000 on every page.
    requests.length = 0;
    statsCursor = 2_150;
    statsTrackCount = 2_150;
    await catalog.refresh();
    expect(requests.filter((u) => u.startsWith("/api/sync?"))).toEqual([
      "/api/sync?cursor=0&limit=1000",
      "/api/sync?cursor=1000&limit=1000",
      "/api/sync?cursor=2000&limit=1000",
    ]);
    expect(catalog.getCursor()).toBe(2_150);
  });
});

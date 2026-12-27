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

const segmentKeyFor = (generation: string, index: number, deltaKey = DELTA_KEY) =>
  `${deltaKey}.seg.${encodeURIComponent(generation)}.${index}`;

const segmentKeys = (env: ReturnType<typeof setupEnv>, deltaKey = DELTA_KEY) =>
  [...env.cache().keys()].filter((key) => key.startsWith(`${deltaKey}.seg.`));

const setupEnv = (options?: {
  readonly shouldFailPut?: (key: string) => boolean;
  readonly keysMode?: "normal" | "throw" | "missing";
}) => {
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
      const cache: Record<string, unknown> = {
        match: async (key: string) => store.get(key)?.clone(),
        put: async (key: string, value: Response) => {
          if (options?.shouldFailPut?.(key)) throw new Error("QuotaExceededError");
          const text = await value.text();
          puts.push({ key, bytes: new TextEncoder().encode(text).byteLength });
          store.set(key, new Response(text, { headers: { "content-type": "application/json" } }));
        },
        delete: async (key: string) => store.delete(key),
      };
      if (options?.keysMode !== "missing") {
        cache.keys = async () => {
          if (options?.keysMode === "throw") throw new Error("keys unavailable");
          return [...store.keys()].map((path) => ({
            url: new URL(path, "https://grace.test").href,
          }));
        };
      }
      return cache;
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
    const segment0Key = segmentKeyFor(base.snapshotGeneration, 0);
    expect(env.puts.map((put) => put.key)).toEqual([BASE_KEY, segment0Key, DELTA_KEY]);
    const manifest = (await env.cache().get(DELTA_KEY)!.clone().json()) as {
      version: number;
      generation: string;
      segments: Array<{ index: number; deltaCount: number }>;
    };
    expect(manifest.version).toBe(2);
    expect(manifest.generation).toBe(base.snapshotGeneration);
    expect(manifest.segments).toHaveLength(1);
    expect(manifest.segments[0]).toMatchObject({ index: 0, deltaCount: 1 });
    const segment = (await env.cache().get(segment0Key)!.clone().json()) as {
      version: number;
      generation: string;
      deltas: Array<{
        cursor: number;
        upsertedTracks: Track[];
        removedTrackIds: string[];
      }>;
    };
    expect(segment.version).toBe(2);
    expect(segment.generation).toBe(base.snapshotGeneration);
    expect(segment.deltas).toHaveLength(1);
    expect(segment.deltas[0]!.cursor).toBe(4);
    expect(segment.deltas[0]!.removedTrackIds).toEqual([t1.id]);
    expect(segment.deltas[0]!.upsertedTracks).toEqual([t3]);

    const t2Updated = makeTrack("b", { title: "Beta Updated" });
    await catalog.applyDelta([t2Updated], [], 5);
    await catalog.flushPersist();
    const segment1Key = segmentKeyFor(base.snapshotGeneration, 1);
    expect(env.puts.map((put) => put.key)).toEqual([
      BASE_KEY,
      segment0Key,
      DELTA_KEY,
      segment1Key,
      DELTA_KEY,
    ]);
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
    const segment0Key = segmentKeyFor(baseGeneration, 0);
    expect(env.puts.filter((put) => put.key === segment0Key)).toHaveLength(1);
    const manifest = (await env.cache().get(DELTA_KEY)!.clone().json()) as {
      generation: string;
      segments: Array<{ index: number; deltaCount: number }>;
    };
    expect(manifest.generation).toBe(baseGeneration);
    expect(manifest.segments).toEqual([expect.objectContaining({ index: 0, deltaCount: 20 })]);
    const segment = (await env.cache().get(segment0Key)!.clone().json()) as {
      deltas: Array<{ cursor: number }>;
    };
    expect(segment.deltas.map((delta) => delta.cursor)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 2),
    );

    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(21);
    expect(restored.tracks()).toEqual([baseTrack, ...burst]);
  });

  it("compacts at the delta count threshold, writes a fresh base generation, and deletes the delta log and segments", async () => {
    const env = setupEnv();
    const baseTrack = makeTrack("seed", { title: "Seed" });
    const catalog = new Catalog(() => {});
    await catalog.applyDelta([baseTrack], [], 1);
    await catalog.flushPersist();
    const firstGeneration = (
      (await env.cache().get(BASE_KEY)!.clone().json()) as { snapshotGeneration: string }
    ).snapshotGeneration;

    for (let index = 1; index <= 4096; index += 1) {
      await catalog.applyDelta(
        [makeTrack(`delta-${String(index).padStart(4, "0")}`, { title: `Delta ${index}` })],
        [],
        index + 1,
        { deferPersist: true },
      );
    }
    await catalog.flushPersist();
    expect(env.puts.filter((put) => put.key === BASE_KEY)).toHaveLength(1);
    const manifest = (await env.cache().get(DELTA_KEY)!.clone().json()) as {
      generation: string;
      segments: Array<{ index: number; deltaCount: number }>;
    };
    expect(manifest.generation).toBe(firstGeneration);
    expect(manifest.segments).toEqual([expect.objectContaining({ index: 0, deltaCount: 4096 })]);
    expect(segmentKeys(env)).toHaveLength(1);

    const compactionTrack = makeTrack("compaction", { title: "Compaction" });
    await catalog.applyDelta([compactionTrack], [], 4098, { deferPersist: true });
    await catalog.flushPersist();

    expect(env.puts.filter((put) => put.key === BASE_KEY)).toHaveLength(2);
    expect(env.cache().has(DELTA_KEY)).toBe(false);
    expect(segmentKeys(env)).toHaveLength(0);
    const compacted = (await env.cache().get(BASE_KEY)!.clone().json()) as {
      snapshotGeneration: string;
      cursor: number;
      upsertedTracks: Track[];
    };
    expect(compacted.snapshotGeneration).not.toBe(firstGeneration);
    expect(compacted.cursor).toBe(4098);
    expect(compacted.upsertedTracks).toHaveLength(4098);
    expect(compacted.upsertedTracks).toContainEqual(compactionTrack);
    expect(JSON.parse(env.localMap.get("grace.catalogCursorMeta.v1") ?? "{}")).toEqual({
      cursor: 4098,
      snapshotGeneration: compacted.snapshotGeneration,
    });

    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(4098);
    expect(restored.tracks()).toHaveLength(4098);
    expect(restored.tracks()).toEqual(compacted.upsertedTracks);
  });

  it("compacts when the delta item threshold is exceeded", async () => {
    const env = setupEnv();
    const catalog = new Catalog(() => {});
    const seed = makeTrack("seed", { title: "Seed" });
    await catalog.applyDelta([seed], [], 1);
    await catalog.flushPersist();

    const removedIds = Array.from({ length: 50_001 }, (_, index) =>
      tid(`missing-${String(index).padStart(5, "0")}`),
    );
    await catalog.applyDelta([], removedIds, 2);
    await catalog.flushPersist();

    expect(env.puts.filter((put) => put.key === BASE_KEY)).toHaveLength(2);
    expect(env.cache().has(DELTA_KEY)).toBe(false);
    expect(segmentKeys(env)).toHaveLength(0);
    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(2);
    expect(restored.tracks()).toEqual([seed]);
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
    expect(segmentKeys(env)).toHaveLength(1);

    await catalog.resetCursor();
    expect(catalog.getCursor()).toBe(0);
    expect(env.cache().has(BASE_KEY)).toBe(false);
    expect(env.cache().has(DELTA_KEY)).toBe(false);
    expect(segmentKeys(env)).toHaveLength(0);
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
    const baseGeneration = (
      (await env.cache().get(baseKey)!.clone().json()) as { snapshotGeneration: string }
    ).snapshotGeneration;
    const scopedSegmentKey = segmentKeyFor(baseGeneration, 0, deltaKey);
    expect(env.puts.map((put) => put.key)).toEqual([baseKey, scopedSegmentKey, deltaKey]);
    expect(env.cache().has(BASE_KEY)).toBe(false);
    expect(env.cache().has(DELTA_KEY)).toBe(false);
    expect(segmentKeys(env, deltaKey)).toEqual([scopedSegmentKey]);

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

  it("appends 100 x 200-track deltas as segments without rewriting the base snapshot and restores exact parity", async () => {
    const env = setupEnv();
    const catalog = new Catalog(() => {});
    const seed = makeTrack("seed", { title: "Seed" });
    await catalog.applyDelta([seed], [], 1);
    await catalog.flushPersist();
    expect(env.puts.filter((put) => put.key === BASE_KEY)).toHaveLength(1);

    const reference = new Map<TrackId, Track>([[seed.id, seed]]);
    let cursor = 1;
    for (let batch = 0; batch < 100; batch += 1) {
      const tracks: Track[] = [];
      for (let index = 0; index < 200; index += 1) {
        const value = batch * 200 + index;
        const track = makeTrack(`bulk-${String(value).padStart(5, "0")}`, {
          title: `Bulk ${String(value).padStart(5, "0")}`,
          artist: `Artist ${String(value % 37).padStart(2, "0")}`,
          album: `Album ${String(value % 53).padStart(2, "0")}`,
        });
        tracks.push(track);
        reference.set(track.id, track);
      }
      cursor += 1;
      await catalog.applyDelta(tracks, [], cursor);
      await catalog.flushPersist();
    }

    expect(env.puts.filter((put) => put.key === BASE_KEY)).toHaveLength(1);
    expect(env.puts.filter((put) => put.key === DELTA_KEY)).toHaveLength(100);
    const manifest = (await env.cache().get(DELTA_KEY)!.clone().json()) as {
      version: number;
      segments: Array<{ index: number; deltaCount: number }>;
    };
    expect(manifest.version).toBe(2);
    expect(manifest.segments).toHaveLength(100);
    expect(segmentKeys(env)).toHaveLength(100);

    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(cursor);
    const restoredTracks = restored.tracks();
    expect(restoredTracks).toHaveLength(20_001);
    const restoredById = new Map(restoredTracks.map((track) => [track.id, track]));
    expect(restoredById.get(seed.id)).toEqual(seed);
    expect(restoredById.get(tid("bulk-19999"))).toEqual(reference.get(tid("bulk-19999")));

    setupEnv();
    const full = new Catalog(() => {});
    await full.applyDelta([...reference.values()], [], cursor);
    await full.flushPersist();
    const restoredFull = await restoreCatalog();
    expect(restoredFull.catalog.getCursor()).toBe(cursor);
    expect(restoredTracks).toEqual(restoredFull.tracks());
  });

  it("falls back to the base snapshot when a delta segment is missing or corrupt", async () => {
    const env = setupEnv();
    const catalog = new Catalog(() => {});
    const base = makeTrack("base", { title: "Base" });
    await catalog.applyDelta([base], [], 1);
    await catalog.flushPersist();
    const baseGeneration = (
      (await env.cache().get(BASE_KEY)!.clone().json()) as { snapshotGeneration: string }
    ).snapshotGeneration;
    const d1 = makeTrack("d1", { title: "Delta 1" });
    const d2 = makeTrack("d2", { title: "Delta 2" });
    await catalog.applyDelta([d1], [], 2);
    await catalog.flushPersist();
    await catalog.applyDelta([d2], [], 3);
    await catalog.flushPersist();
    expect(segmentKeys(env)).toHaveLength(2);

    const segment0Key = segmentKeyFor(baseGeneration, 0);
    const segment1Key = segmentKeyFor(baseGeneration, 1);
    env.cache().set(segment1Key, new Response('{"version":2,"generation":"', { status: 200 }));
    const corrupt = await restoreCatalog();
    expect(corrupt.catalog.getCursor()).toBe(1);
    expect(corrupt.tracks()).toEqual([base]);

    env.cache().delete(segment1Key);
    const missing = await restoreCatalog();
    expect(missing.catalog.getCursor()).toBe(1);
    expect(missing.tracks()).toEqual([base]);

    env.cache().delete(segment0Key);
    const missingFirst = await restoreCatalog();
    expect(missingFirst.catalog.getCursor()).toBe(1);
    expect(missingFirst.tracks()).toEqual([base]);
  });

  it("restores legacy v1 delta logs and migrates them into segments on the next flush", async () => {
    const env = setupEnv();
    const base = makeTrack("base", { title: "Base" });
    const d1 = makeTrack("legacy-delta", { title: "Legacy Delta" });
    env.cache().set(
      BASE_KEY,
      Response.json({
        fromCursor: 0,
        cursor: 1,
        hasMore: false,
        removedTrackIds: [],
        upsertedTracks: [base],
        snapshotGeneration: "legacy-gen",
      }),
    );
    writeDeltaLog(env, DELTA_KEY, {
      version: 1,
      generation: "legacy-gen",
      deltas: [{ cursor: 2, upsertedTracks: [d1], removedTrackIds: [] }],
    });
    env.localMap.set("grace.catalogCursor.v1", "2");
    env.localMap.set(
      "grace.catalogCursorMeta.v1",
      JSON.stringify({ cursor: 2, snapshotGeneration: "legacy-gen:1" }),
    );

    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(2);
    expect(restored.tracks()).toEqual([base, d1]);

    const d2 = makeTrack("new-delta", { title: "New Delta" });
    await restored.catalog.applyDelta([d2], [], 3);
    await restored.catalog.flushPersist();
    const manifest = (await env.cache().get(DELTA_KEY)!.clone().json()) as {
      version: number;
      generation: string;
      segments: Array<{ index: number; deltaCount: number }>;
    };
    expect(manifest.version).toBe(2);
    expect(manifest.generation).toBe("legacy-gen");
    expect(manifest.segments).toEqual([expect.objectContaining({ index: 0, deltaCount: 2 })]);
    const segment = (await env.cache().get(segmentKeyFor("legacy-gen", 0))!.clone().json()) as {
      deltas: Array<{ cursor: number }>;
    };
    expect(segment.deltas.map((delta) => delta.cursor)).toEqual([2, 3]);

    const restoredAgain = await restoreCatalog();
    expect(restoredAgain.catalog.getCursor()).toBe(3);
    expect(restoredAgain.tracks()).toEqual([base, d1, d2]);
  });

  it("advances the durable cursor only after both segment and manifest writes succeed", async () => {
    let shouldFail: (key: string) => boolean = () => false;
    const env = setupEnv({ shouldFailPut: (key) => shouldFail(key) });
    const catalog = new Catalog(() => {});
    const base = makeTrack("base", { title: "Base" });
    await catalog.applyDelta([base], [], 1);
    await catalog.flushPersist();
    const baseGeneration = (
      (await env.cache().get(BASE_KEY)!.clone().json()) as { snapshotGeneration: string }
    ).snapshotGeneration;

    const delta = makeTrack("delta", { title: "Delta" });
    shouldFail = (key) => key === DELTA_KEY;
    await catalog.applyDelta([delta], [], 2, { deferPersist: true });
    expect(await catalog.flushPersist()).toBe(false);
    expect(env.localMap.get("grace.catalogCursor.v1")).toBe("1");
    const afterManifestFail = await restoreCatalog();
    expect(afterManifestFail.catalog.getCursor()).toBe(1);
    expect(afterManifestFail.tracks()).toEqual([base]);

    shouldFail = () => false;
    expect(await catalog.flushPersist()).toBe(true);
    expect(env.localMap.get("grace.catalogCursor.v1")).toBe("2");
    expect(segmentKeys(env)).toHaveLength(1);
    const restored = await restoreCatalog();
    expect(restored.catalog.getCursor()).toBe(2);
    expect(restored.tracks()).toEqual([base, delta]);

    const delta2 = makeTrack("delta2", { title: "Delta 2" });
    shouldFail = (key) => key.startsWith(`${DELTA_KEY}.seg.`);
    await catalog.applyDelta([delta2], [], 3, { deferPersist: true });
    expect(await catalog.flushPersist()).toBe(false);
    expect(env.localMap.get("grace.catalogCursor.v1")).toBe("2");
    expect(JSON.parse(env.localMap.get("grace.catalogCursorMeta.v1") ?? "{}")).toEqual({
      cursor: 2,
      snapshotGeneration: `${baseGeneration}:1`,
    });
    // A failed segment write must not leave an uncommitted orphan behind.
    expect(segmentKeys(env)).toHaveLength(1);
    const afterSegmentFail = await restoreCatalog();
    expect(afterSegmentFail.catalog.getCursor()).toBe(2);
    expect(afterSegmentFail.tracks()).toEqual([base, delta]);

    shouldFail = () => false;
    expect(await catalog.flushPersist()).toBe(true);
    expect(env.localMap.get("grace.catalogCursor.v1")).toBe("3");
    expect(segmentKeys(env)).toHaveLength(2);
    const restoredAgain = await restoreCatalog();
    expect(restoredAgain.catalog.getCursor()).toBe(3);
    expect(restoredAgain.tracks()).toEqual([base, delta, delta2]);
  });

  it("cleans delta segments deterministically when Cache.keys() throws or is missing", async () => {
    for (const keysMode of ["throw", "missing"] as const) {
      const env = setupEnv({ keysMode });
      const catalog = new Catalog(() => {});
      const base = makeTrack("base", { title: "Base" });
      await catalog.applyDelta([base], [], 1);
      await catalog.flushPersist();
      const d1 = makeTrack("d1", { title: "Delta 1" });
      await catalog.applyDelta([d1], [], 2);
      await catalog.flushPersist();
      expect(segmentKeys(env)).toHaveLength(1);
      expect(env.cache().has(DELTA_KEY)).toBe(true);

      await catalog.resetCursor();
      expect(env.cache().has(BASE_KEY)).toBe(false);
      expect(env.cache().has(DELTA_KEY)).toBe(false);
      expect(segmentKeys(env)).toHaveLength(0);
    }

    {
      const env = setupEnv({ keysMode: "throw" });
      const catalog = new Catalog(() => {});
      const seed = makeTrack("seed", { title: "Seed" });
      await catalog.applyDelta([seed], [], 1);
      await catalog.flushPersist();
      await catalog.applyDelta([makeTrack("d1", { title: "Delta 1" })], [], 2);
      await catalog.flushPersist();
      expect(segmentKeys(env)).toHaveLength(1);

      // Item-threshold compaction writes a fresh base snapshot and removes the old manifest
      // and segments through manifest key derivation even though Cache.keys() throws.
      const removedIds = Array.from({ length: 50_001 }, (_, index) =>
        tid(`missing-${String(index).padStart(5, "0")}`),
      );
      await catalog.applyDelta([], removedIds, 3);
      await catalog.flushPersist();
      expect(env.cache().has(DELTA_KEY)).toBe(false);
      expect(segmentKeys(env)).toHaveLength(0);
    }
  });

  it("removes unusable delta storage on restore after corrupt manifest or missing segment", async () => {
    const setupTwoDeltas = async () => {
      const env = setupEnv();
      const catalog = new Catalog(() => {});
      const base = makeTrack("base", { title: "Base" });
      await catalog.applyDelta([base], [], 1);
      await catalog.flushPersist();
      const baseGeneration = (
        (await env.cache().get(BASE_KEY)!.clone().json()) as { snapshotGeneration: string }
      ).snapshotGeneration;
      await catalog.applyDelta([makeTrack("d1", { title: "Delta 1" })], [], 2);
      await catalog.flushPersist();
      await catalog.applyDelta([makeTrack("d2", { title: "Delta 2" })], [], 3);
      await catalog.flushPersist();
      return { env, base, baseGeneration };
    };

    {
      const { env, base, baseGeneration } = await setupTwoDeltas();
      expect(segmentKeys(env)).toHaveLength(2);
      env.cache().delete(segmentKeyFor(baseGeneration, 1));
      const restored = await restoreCatalog();
      expect(restored.catalog.getCursor()).toBe(1);
      expect(restored.tracks()).toEqual([base]);
      expect(env.cache().has(DELTA_KEY)).toBe(false);
      expect(segmentKeys(env)).toHaveLength(0);
    }

    {
      const { env, base } = await setupTwoDeltas();
      writeDeltaLog(env, DELTA_KEY, { version: 2, generation: "wrong", segments: [] });
      const restored = await restoreCatalog();
      expect(restored.catalog.getCursor()).toBe(1);
      expect(restored.tracks()).toEqual([base]);
      expect(env.cache().has(DELTA_KEY)).toBe(false);
      expect(segmentKeys(env)).toHaveLength(0);
    }

    {
      const { env, base } = await setupTwoDeltas();
      env.store(CACHE_NAME).set(DELTA_KEY, new Response("{not json", { status: 200 }));
      const restored = await restoreCatalog();
      expect(restored.catalog.getCursor()).toBe(1);
      expect(restored.tracks()).toEqual([base]);
      expect(env.cache().has(DELTA_KEY)).toBe(false);
      expect(segmentKeys(env)).toHaveLength(0);
    }
  });

  it("keeps stable tie ordering for large batches with new, updated, removed, and re-added tracks", async () => {
    const collator = new Intl.Collator(undefined, { usage: "sort" });
    const compareOrder = (a: Track, b: Track) =>
      collator.compare(a.artist, b.artist) ||
      collator.compare(a.album, b.album) ||
      (a.discNumber ?? 0) - (b.discNumber ?? 0) ||
      (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
      collator.compare(a.title, b.title);
    const published: Array<ReadonlyArray<Track>> = [];
    const catalog = new Catalog((tracks) => {
      published.push([...tracks]);
    });
    const makeTie = (id: string, overrides: Partial<Track> = {}): Track =>
      makeTrack(id, {
        artist: "Same",
        album: "Same",
        discNumber: 1,
        trackNumber: 1,
        title: "Same",
        ...overrides,
      });
    const base = Array.from({ length: 40 }, (_, index) => makeTie(`base-${String(index)}`));
    const sequence = new Map<TrackId, number>();
    const reference = new Map<TrackId, Track>();
    base.forEach((track, index) => {
      sequence.set(track.id, index);
      reference.set(track.id, track);
    });
    let nextSequence = base.length;
    await catalog.applyDelta(base, [], 1, { deferPersist: true });
    const applyLarge = async (
      upserts: ReadonlyArray<Track>,
      removedIds: ReadonlyArray<TrackId>,
      cursor: number,
    ) => {
      for (const id of removedIds) {
        reference.delete(id);
        sequence.delete(id);
      }
      const upsertedById = new Map<TrackId, Track>();
      for (const track of upserts) upsertedById.set(track.id, track);
      for (const track of upsertedById.values()) {
        if (!reference.has(track.id)) {
          sequence.set(track.id, nextSequence);
          nextSequence += 1;
        }
        reference.set(track.id, track);
      }
      await catalog.applyDelta(upserts, removedIds, cursor, { deferPersist: true });
      const expected = [...reference.values()]
        .sort((a, b) => compareOrder(a, b) || (sequence.get(a.id) ?? 0) - (sequence.get(b.id) ?? 0))
        .map((track) => track.id);
      expect(published.at(-1)!.map((track) => track.id)).toEqual(expected);
    };

    const newTies = Array.from({ length: 20 }, (_, index) => makeTie(`new-${String(index)}`));
    const updated: Array<Track> = [];
    for (let index = 0; index < 10; index += 1) {
      const track = base[index]!;
      updated.push(
        index % 2 === 0
          ? { ...track, title: "Other" }
          : { ...track, title: "Same", updatedAtMs: index + 1 },
      );
    }
    const removed = base.slice(20, 30).map((track) => track.id);
    const readded = makeTie("base-20", { title: "Same" });
    await applyLarge(
      [...updated, ...newTies, readded, { ...readded, updatedAtMs: 99 }],
      removed,
      2,
    );
    await applyLarge(
      Array.from({ length: 40 }, (_, index) =>
        makeTie(`new2-${String(index)}`, { title: index % 2 === 0 ? "Same" : "Other" }),
      ),
      [tid("base-30"), tid("base-31"), tid("new-0")],
      3,
    );
    await applyLarge(
      Array.from({ length: 200 }, (_, index) => makeTie(`scan-${String(index)}`)),
      [],
      4,
    );
  });
});

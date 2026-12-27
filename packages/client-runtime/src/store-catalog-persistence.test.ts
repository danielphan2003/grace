import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  CATALOG_DELTA_MAX_COUNT,
  CATALOG_DELTA_MAX_SEGMENT_CHARS,
  CATALOG_DELTA_MAX_SEGMENTS,
  CATALOG_SNAPSHOT_MAX_CHUNK_CHARS,
  CATALOG_SNAPSHOT_MAX_CHUNKS,
  catalogSegmentChecksum,
  CatalogPersistence,
} from "./catalogPersistence.ts";
import {
  encodeTrackRef,
  scopedStorageKey,
  STORAGE_KEY_LINKED_ENVIRONMENTS,
} from "./environments.ts";
import type { GraceFetchFn, GraceStorageHost } from "./host.ts";
import { GraceClientStore } from "./store.ts";
import { compareTrackTitles } from "./storeSupport.ts";
import { makeStorage, makeTrack } from "./test-utils.ts";
import {
  jsonResponse,
  makeCapabilitiesResponse,
  makeFakeAudio,
  makeStatsResponse,
  makeSyncResponse,
} from "./store-test-helpers.ts";

const CATALOG_KEY = "grace.catalog.v1";
const CURSOR_KEY = "grace.cursor.v1";
const MANIFEST_KEY = `${CATALOG_KEY}.delta`;
const SNAPSHOT_META_KEY = `${CATALOG_KEY}.meta`;
const SNAPSHOT_STAGE_KEY = `${CATALOG_KEY}.baseStage`;
const BASE_CHUNK_PREFIX = `${CATALOG_KEY}.base.`;
const CURSOR_META_KEY = `${CURSOR_KEY}.meta`;

const linkedEnv = (id: string, serverUrl: string): Record<string, unknown> => ({
  id,
  name: id,
  serverUrl,
  authKind: "bearer",
  token: `tok_${id}`,
  addedAtMs: 1,
});

const PRIMARY_LINKED = JSON.stringify([linkedEnv("env_test", "https://test.grace")]);

interface WriteRecord {
  readonly key: string;
  readonly value: string;
}

const cursorFromUrl = (url: string): number => {
  const query = url.split("?")[1] ?? "";
  for (const part of query.split("&")) {
    const [key, value] = part.split("=");
    if (key === "cursor" && value !== undefined) return Number(value);
  }
  return 0;
};

const makeInstrumentedStorage = (initial: Record<string, string> = {}) => {
  const base = makeStorage(initial);
  const writes: Array<WriteRecord> = [];
  const storage: GraceStorageHost & { readonly data: Map<string, string> } = {
    getItem: (key) => base.getItem(key),
    setItem: (key, value) => {
      writes.push({ key, value });
      base.setItem(key, value);
    },
    removeItem: (key) => {
      base.removeItem(key);
    },
    listKeys: () => [...base.data.keys()],
    data: base.data,
  };
  return { storage, base, writes };
};

interface SyncStep {
  readonly cursor: number;
  readonly upsertedTracks: ReadonlyArray<Track>;
  readonly removedTrackIds: ReadonlyArray<TrackId>;
}

interface SyncHarnessOptions {
  readonly onSyncRequest?: () => void;
}

const makeSyncHarness = (options?: SyncHarnessOptions) => {
  const steps = new Map<number, SyncStep>();
  const requestedCursors: Array<number> = [];
  let statsCursor = 0;
  const setStep = (
    fromCursor: number,
    cursor: number,
    upsertedTracks: ReadonlyArray<Track>,
    removedTrackIds: ReadonlyArray<TrackId> = [],
  ): void => {
    steps.set(fromCursor, { cursor, upsertedTracks, removedTrackIds });
    if (cursor > statsCursor) statsCursor = cursor;
  };
  const fetchImpl: GraceFetchFn = async (url) => {
    if (url.includes("/api/capabilities")) {
      return makeCapabilitiesResponse("env_test", "Test");
    }
    if (url.includes("/api/auth/ws-ticket")) {
      return jsonResponse({ ticket: "tkt_test", expiresAtMs: 600_000 });
    }
    if (url.includes("/api/sync?")) {
      const cursor = cursorFromUrl(url);
      requestedCursors.push(cursor);
      options?.onSyncRequest?.();
      const step = steps.get(cursor);
      if (step) {
        return makeSyncResponse(step.upsertedTracks, {
          fromCursor: cursor,
          cursor: step.cursor,
          removedTrackIds: step.removedTrackIds,
        });
      }
      return makeSyncResponse([], { fromCursor: cursor, cursor });
    }
    if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [], favoritedAtMs: {} });
    if (url.includes("/api/history/ml-priors")) return jsonResponse({}, 404);
    if (url.includes("/api/ml/federated/model")) return jsonResponse({}, 404);
    if (url.includes("/api/history")) return jsonResponse({ entries: [] });
    if (url.includes("/api/stats")) return makeStatsResponse({ syncCursor: statsCursor });
    if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
    if (url.includes("/api/queue")) return jsonResponse({}, 404);
    return jsonResponse({}, 404);
  };
  return { fetchImpl, requestedCursors, setStep };
};

const makeStore = (
  storage: GraceStorageHost,
  fetchImpl: GraceFetchFn,
  initialLinked = PRIMARY_LINKED,
): GraceClientStore => {
  if (storage.getItem(STORAGE_KEY_LINKED_ENVIRONMENTS) === null) {
    storage.setItem(STORAGE_KEY_LINKED_ENVIRONMENTS, initialLinked);
  }
  const audio = makeFakeAudio();
  return new GraceClientStore({ storage, audio: audio.host, fetch: fetchImpl });
};

const readCatalogIds = (storage: GraceStorageHost, key = CATALOG_KEY): Array<string> => {
  const raw = storage.getItem(key);
  if (raw === null) return [];
  return (JSON.parse(raw) as ReadonlyArray<{ readonly id: string }>).map((track) => track.id);
};

const baseChunkKeyFor = (generation: string, index: number, key = CATALOG_KEY): string =>
  `${key}.base.${encodeURIComponent(generation)}.${index}`;

const readPersistedBaseIds = (storage: GraceStorageHost, key = CATALOG_KEY): Array<string> => {
  const metaRaw = storage.getItem(`${key}.meta`);
  if (metaRaw !== null) {
    const meta = JSON.parse(metaRaw) as {
      readonly version?: number;
      readonly generation?: string;
      readonly baseChunks?: ReadonlyArray<{ readonly index: number }>;
    };
    if (
      meta.version === 3 &&
      typeof meta.generation === "string" &&
      Array.isArray(meta.baseChunks)
    ) {
      const serialized = meta.baseChunks
        .map((_, index) => {
          const raw = storage.getItem(baseChunkKeyFor(meta.generation!, index, key));
          if (raw === null) throw new Error(`Missing base chunk ${index}`);
          return raw;
        })
        .join("");
      return (JSON.parse(serialized) as ReadonlyArray<{ readonly id: string }>).map(
        (track) => track.id,
      );
    }
  }
  return readCatalogIds(storage, key);
};

const readJson = <T>(storage: GraceStorageHost, key: string): T => {
  const raw = storage.getItem(key);
  if (raw === null) throw new Error(`Missing ${key}`);
  return JSON.parse(raw) as T;
};

const segmentKeyFor = (generation: string, index: number, slot: 0 | 1 = 0): string =>
  `${MANIFEST_KEY}.seg.${encodeURIComponent(generation)}.${index}.${slot}`;

const sortTracks = (tracks: ReadonlyArray<Track>): Array<Track> => {
  const sorted = [...tracks];
  sorted.sort((a, b) => {
    const byTitle = compareTrackTitles(a, b);
    if (byTitle !== 0) return byTitle;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return sorted;
};

const makeHint = (
  upsertedTracks: ReadonlyArray<Track>,
  removedTrackIds: ReadonlyArray<TrackId> = [],
) => ({
  upsertedTracks: new Map(upsertedTracks.map((track) => [track.id, track] as const)),
  removedTrackIds: new Set(removedTrackIds),
});

const makeLargeTracks = (count: number, prefix = "trk_big"): Array<Track> =>
  Array.from({ length: count }, (_, index) =>
    makeTrack(`${prefix}_${String(index).padStart(6, "0")}`, {
      title: `Track ${String(index).padStart(6, "0")}`,
    }),
  );

interface StoredChunkedMeta {
  readonly version: number;
  readonly generation: string;
  readonly cursor: number;
  readonly baseChunks: ReadonlyArray<{
    readonly index: number;
    readonly byteCount: number;
    readonly checksum: string;
  }>;
  readonly retiredGeneration?: string;
  readonly retiredSegmentCount?: number;
  readonly retiredBaseGeneration?: string;
  readonly retiredBaseChunkCount?: number;
}

const readStoredChunkedMeta = (storage: GraceStorageHost): StoredChunkedMeta =>
  readJson<StoredChunkedMeta>(storage, SNAPSHOT_META_KEY);

const maxStorageValueChars = (storage: GraceStorageHost & { readonly data: Map<string, string> }) =>
  Math.max(0, ...[...storage.data.values()].map((value) => value.length));

const withoutListKeys = (
  storage: GraceStorageHost & { readonly data: Map<string, string> },
): GraceStorageHost & { readonly data: Map<string, string> } => ({
  getItem: (key) => storage.getItem(key),
  setItem: (key, value) => storage.setItem(key, value),
  removeItem: (key) => storage.removeItem(key),
  data: storage.data,
});

const seedChunkedBaseStorage = (count = 6_000) => {
  const storage = makeStorage();
  const persistence = CatalogPersistence.empty(storage, CATALOG_KEY, CURSOR_KEY, true);
  const baseTracks = makeLargeTracks(count);
  persistence.markCatalogChanged(1, makeHint(baseTracks));
  if (!persistence.flush(sortTracks(baseTracks), 1)) throw new Error("base flush failed");
  const deltaTrack = makeTrack("trk_chunk_delta", { title: "Track chunk delta" });
  const combined = sortTracks([...baseTracks, deltaTrack]);
  persistence.markCatalogChanged(2, makeHint([deltaTrack]));
  if (!persistence.flush(combined, 2)) throw new Error("delta flush failed");
  const meta = readStoredChunkedMeta(storage);
  return {
    storage,
    baseTracks,
    deltaTrack,
    combined,
    meta,
    chunkKeys: meta.baseChunks.map((ref) => baseChunkKeyFor(meta.generation, ref.index)),
  };
};

describe("GraceClientStore segmented catalog persistence", () => {
  it("coalesces a burst of deltas into one numbered segment without rewriting the base snapshot", async () => {
    vi.useFakeTimers();
    try {
      const { storage, base, writes } = makeInstrumentedStorage({
        [STORAGE_KEY_LINKED_ENVIRONMENTS]: PRIMARY_LINKED,
      });
      const harness = makeSyncHarness();
      const store = makeStore(storage, harness.fetchImpl);
      const a = makeTrack("trk_a", { title: "Track 0001" });
      const b = makeTrack("trk_b", { title: "Track 0002" });
      const c = makeTrack("trk_c", { title: "Track 0003" });
      const d = makeTrack("trk_d", { title: "Track 0004" });

      harness.setStep(0, 1, [a, b]);
      await store.syncEnvironment("env_test");
      store.flushPersistence();
      expect(readPersistedBaseIds(base)).toEqual([a.id, b.id]);

      writes.length = 0;
      harness.setStep(1, 2, [c]);
      harness.setStep(2, 3, [d], [b.id]);
      await store.syncEnvironment("env_test");
      await store.syncEnvironment("env_test");
      expect(writes.some((write) => write.key === CATALOG_KEY)).toBe(false);

      store.flushPersistence();
      expect(readPersistedBaseIds(base)).toEqual([a.id, b.id]);
      const meta = readJson<{ readonly generation: string }>(base, SNAPSHOT_META_KEY);
      const manifest = readJson<{
        readonly version: number;
        readonly generation: string;
        readonly segments: ReadonlyArray<{
          readonly index: number;
          readonly deltaCount: number;
          readonly itemCount: number;
        }>;
      }>(base, MANIFEST_KEY);
      expect(manifest.version).toBe(3);
      expect(manifest.generation).toBe(meta.generation);
      expect(manifest.segments).toEqual([
        expect.objectContaining({ index: 0, deltaCount: 2, itemCount: 3 }),
      ]);
      const segmentKey = segmentKeyFor(meta.generation, 0);
      const segment = readJson<{
        readonly version: number;
        readonly generation: string;
        readonly deltas: ReadonlyArray<{
          readonly cursor: number;
          readonly upsertedTracks: ReadonlyArray<Track>;
          readonly removedTrackIds: ReadonlyArray<TrackId>;
        }>;
      }>(base, segmentKey);
      expect(segment.version).toBe(3);
      expect(segment.generation).toBe(meta.generation);
      expect(segment.deltas.map((delta) => delta.cursor)).toEqual([2, 3]);
      const keyOrder = writes.map((write) => write.key);
      expect(keyOrder.indexOf(segmentKey)).toBeGreaterThanOrEqual(0);
      expect(keyOrder.indexOf(MANIFEST_KEY)).toBeGreaterThan(keyOrder.indexOf(segmentKey));
      expect(keyOrder.indexOf(CURSOR_KEY)).toBeGreaterThan(keyOrder.indexOf(MANIFEST_KEY));

      const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks.map((track) => track.id)).toEqual([a.id, c.id, d.id]);
      expect(restored.cursor).toBe(3);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores numbered segments in order and accepts cursor-only advances", () => {
    const storage = makeStorage();
    const persistence = CatalogPersistence.empty(storage, CATALOG_KEY, CURSOR_KEY, true);
    const a = makeTrack("trk_a", { title: "Track 0001" });
    const b = makeTrack("trk_b", { title: "Track 0002" });
    const c = makeTrack("trk_c", { title: "Track 0003" });

    persistence.markCatalogChanged(1, makeHint([a]));
    expect(persistence.flush([a], 1)).toBe(true);
    persistence.markCatalogChanged(2, makeHint([b]));
    expect(persistence.flush(sortTracks([a, b]), 2)).toBe(true);
    persistence.markCatalogChanged(3, makeHint([c], [a.id]));
    expect(persistence.flush(sortTracks([b, c]), 3)).toBe(true);
    persistence.markCursorOnly(7);

    const manifest = readJson<{
      readonly segments: ReadonlyArray<{ readonly index: number; readonly slot: number }>;
    }>(storage, MANIFEST_KEY);
    expect(manifest.segments.map((segment) => segment.index)).toEqual([0]);
    expect(manifest.segments[0]!.slot).toBe(1);
    expect([...storage.data.keys()].filter((key) => key.includes(".seg."))).toEqual([
      segmentKeyFor(
        readJson<{ readonly generation: string }>(storage, SNAPSHOT_META_KEY).generation,
        0,
        1,
      ),
    ]);
    expect(storage.getItem(CURSOR_KEY)).toBe("7");
    const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual([b, c]);
    expect(restored.cursor).toBe(7);
  });

  it("compacts at the delta count threshold, writes a fresh base generation, and removes segments", () => {
    const { storage, base, writes } = makeInstrumentedStorage();
    const persistence = CatalogPersistence.empty(storage, CATALOG_KEY, CURSOR_KEY, true);
    const seed = makeTrack("seed", { title: "Track 0000" });
    persistence.markCatalogChanged(1, makeHint([seed]));
    expect(persistence.flush([seed], 1)).toBe(true);
    const firstGeneration = readJson<{ readonly generation: string }>(
      base,
      SNAPSHOT_META_KEY,
    ).generation;
    const removedId = "missing" as TrackId;
    const half = CATALOG_DELTA_MAX_COUNT / 2;
    let cursor = 1;
    for (let index = 0; index < half; index += 1) {
      cursor += 1;
      persistence.markCatalogChanged(cursor, makeHint([], [removedId]));
    }
    expect(persistence.flush([seed], cursor)).toBe(true);
    for (let index = 0; index < half; index += 1) {
      cursor += 1;
      persistence.markCatalogChanged(cursor, makeHint([], [removedId]));
    }
    expect(persistence.flush([seed], cursor)).toBe(true);
    const filled = readJson<{
      readonly segments: ReadonlyArray<{ readonly deltaCount: number }>;
    }>(base, MANIFEST_KEY);
    expect(filled.segments).toHaveLength(2);
    expect(filled.segments.reduce((sum, segment) => sum + segment.deltaCount, 0)).toBe(
      CATALOG_DELTA_MAX_COUNT,
    );

    cursor += 1;
    persistence.markCatalogChanged(cursor, makeHint([], [removedId]));
    expect(persistence.flush([seed], cursor)).toBe(true);
    expect(writes.filter((write) => write.key === CATALOG_KEY)).toHaveLength(0);
    expect([...base.data.keys()].some((key) => key.startsWith(BASE_CHUNK_PREFIX))).toBe(true);
    expect(base.getItem(SNAPSHOT_STAGE_KEY)).toBeNull();
    expect(base.getItem(MANIFEST_KEY)).toBeNull();
    expect([...base.data.keys()].some((key) => key.includes(".seg."))).toBe(false);
    const compactedGeneration = readJson<{ readonly generation: string }>(
      base,
      SNAPSHOT_META_KEY,
    ).generation;
    expect(compactedGeneration).not.toBe(firstGeneration);
    const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual([seed]);
    expect(restored.cursor).toBe(cursor);
  });

  const seedSegmentStorage = () => {
    const storage = makeStorage();
    const persistence = CatalogPersistence.empty(storage, CATALOG_KEY, CURSOR_KEY, true);
    const baseTrack = makeTrack("trk_base", { title: "Track 0001" });
    const deltaTrack = makeTrack("trk_delta", { title: "Track 0002" });
    persistence.markCatalogChanged(1, makeHint([baseTrack]));
    expect(persistence.flush([baseTrack], 1)).toBe(true);
    persistence.markCatalogChanged(2, makeHint([deltaTrack]));
    expect(persistence.flush(sortTracks([baseTrack, deltaTrack]), 2)).toBe(true);
    const meta = readJson<{ readonly generation: string }>(storage, SNAPSHOT_META_KEY);
    return {
      storage,
      baseTrack,
      deltaTrack,
      generation: meta.generation,
      segmentKey: segmentKeyFor(meta.generation, 0),
    };
  };

  it("falls back to the base snapshot when a referenced segment is missing", () => {
    const { storage, baseTrack, generation, segmentKey } = seedSegmentStorage();
    storage.removeItem(segmentKey);

    const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual([baseTrack]);
    expect(restored.cursor).toBe(1);
    expect(storage.getItem(MANIFEST_KEY)).toBeNull();

    const next = makeTrack("trk_next", { title: "Track 0003" });
    restored.persistence.markCatalogChanged(3, makeHint([next]));
    expect(restored.persistence.flush(sortTracks([baseTrack, next]), 3)).toBe(true);
    const recovered = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(recovered.tracks).toEqual([baseTrack, next]);
    expect(recovered.cursor).toBe(3);
    expect(storage.getItem(segmentKeyFor(generation, 0))).not.toBeNull();
  });

  it("falls back to the base snapshot when segments or the manifest are corrupt or mismatched", () => {
    {
      const { storage, baseTrack, segmentKey } = seedSegmentStorage();
      storage.setItem(segmentKey, "{");
      const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual([baseTrack]);
      expect(restored.cursor).toBe(1);
    }
    {
      const { storage, baseTrack, generation, segmentKey } = seedSegmentStorage();
      const segment = readJson<Record<string, unknown>>(storage, segmentKey);
      storage.setItem(
        segmentKey,
        JSON.stringify({ ...segment, generation: `${generation}-other` }),
      );
      const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual([baseTrack]);
      expect(restored.cursor).toBe(1);
    }
    {
      const { storage, baseTrack } = seedSegmentStorage();
      const manifest = readJson<Record<string, unknown>>(storage, MANIFEST_KEY);
      storage.setItem(MANIFEST_KEY, JSON.stringify({ ...manifest, generation: "stale" }));
      const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual([baseTrack]);
      expect(restored.cursor).toBe(1);
    }
    {
      const { storage, baseTrack } = seedSegmentStorage();
      storage.setItem(MANIFEST_KEY, "{");
      const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual([baseTrack]);
      expect(restored.cursor).toBe(1);
      expect(storage.getItem(MANIFEST_KEY)).toBeNull();
    }
  });

  it("restores legacy v1 full blobs and migrates the next small delta into segments", async () => {
    vi.useFakeTimers();
    try {
      const a = makeTrack("trk_a", { title: "Track 0001" });
      const b = makeTrack("trk_b", { title: "Track 0002" });
      const c = makeTrack("trk_c", { title: "Track 0003" });
      const { storage, base } = makeInstrumentedStorage({
        [STORAGE_KEY_LINKED_ENVIRONMENTS]: PRIMARY_LINKED,
        [CATALOG_KEY]: JSON.stringify([a, b]),
        [CURSOR_KEY]: "7",
      });
      const legacyRestored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
      expect(legacyRestored.tracks.map((track) => track.id)).toEqual([a.id, b.id]);
      expect(legacyRestored.cursor).toBe(7);

      const harness = makeSyncHarness();
      const store = makeStore(storage, harness.fetchImpl);
      harness.setStep(7, 8, [c]);
      await store.syncEnvironment("env_test");
      store.flushPersistence();
      expect(readCatalogIds(base)).toEqual([a.id, b.id]);
      expect(base.getItem(SNAPSHOT_META_KEY)).not.toBeNull();
      const manifest = readJson<{
        readonly version: number;
        readonly segments: ReadonlyArray<{ readonly deltaCount: number }>;
      }>(base, MANIFEST_KEY);
      expect(manifest.version).toBe(3);
      expect(manifest.segments).toHaveLength(1);
      const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks.map((track) => track.id)).toEqual([a.id, b.id, c.id]);
      expect(restored.cursor).toBe(8);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps cursor updates atomic with segment/manifest commits and recovers from a stale cursor", async () => {
    vi.useFakeTimers();
    try {
      const { storage, base, writes } = makeInstrumentedStorage({
        [STORAGE_KEY_LINKED_ENVIRONMENTS]: PRIMARY_LINKED,
      });
      const harness = makeSyncHarness();
      const store = makeStore(storage, harness.fetchImpl);
      const a = makeTrack("trk_a", { title: "Track 0001" });
      const b = makeTrack("trk_b", { title: "Track 0002" });
      harness.setStep(0, 1, [a]);
      await store.syncEnvironment("env_test");
      store.flushPersistence();
      expect(base.getItem(CURSOR_KEY)).toBe("1");

      writes.length = 0;
      harness.setStep(1, 2, [b]);
      await store.syncEnvironment("env_test");
      expect(base.getItem(CURSOR_KEY)).toBe("1");
      expect(base.getItem(MANIFEST_KEY)).toBeNull();
      store.flushPersistence();
      expect(base.getItem(CURSOR_KEY)).toBe("2");
      const meta = readJson<{ readonly generation: string }>(base, SNAPSHOT_META_KEY);
      expect(readJson(base, CURSOR_META_KEY)).toEqual({
        version: 1,
        cursor: 2,
        generation: meta.generation,
        deltaCount: 1,
      });
      const keyOrder = writes.map((write) => write.key);
      const segmentKey = segmentKeyFor(meta.generation, 0);
      expect(keyOrder.indexOf(MANIFEST_KEY)).toBeGreaterThan(keyOrder.indexOf(segmentKey));
      expect(keyOrder.indexOf(CURSOR_KEY)).toBeGreaterThan(keyOrder.indexOf(MANIFEST_KEY));

      base.setItem(CURSOR_KEY, "1");
      base.setItem(
        CURSOR_META_KEY,
        JSON.stringify({ version: 1, cursor: 1, generation: meta.generation, deltaCount: 0 }),
      );
      const crashRecovered = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
      expect(crashRecovered.tracks.map((track) => track.id)).toEqual([a.id, b.id]);
      expect(crashRecovered.cursor).toBe(2);

      harness.setStep(2, 5, []);
      await store.syncEnvironment("env_test");
      expect(base.getItem(CURSOR_KEY)).toBe("5");
      const cursorOnly = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
      expect(cursorOnly.tracks.map((track) => track.id)).toEqual([a.id, b.id]);
      expect(cursorOnly.cursor).toBe(5);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains pending changes without advancing the cursor when catalog writes fail, then retries", async () => {
    vi.useFakeTimers();
    try {
      const base = makeStorage({ [STORAGE_KEY_LINKED_ENVIRONMENTS]: PRIMARY_LINKED });
      let failCatalogWrites = false;
      const storage: GraceStorageHost = {
        getItem: (key) => base.getItem(key),
        setItem: (key, value) => {
          if (failCatalogWrites && key.includes("catalog")) throw new Error("quota");
          base.setItem(key, value);
        },
        removeItem: (key) => base.removeItem(key),
      };
      const harness = makeSyncHarness();
      const store = makeStore(storage, harness.fetchImpl);
      const a = makeTrack("trk_a", { title: "Track 0001" });
      const b = makeTrack("trk_b", { title: "Track 0002" });
      harness.setStep(0, 1, [a]);
      await store.syncEnvironment("env_test");
      store.flushPersistence();
      expect(base.getItem(CURSOR_KEY)).toBe("1");

      failCatalogWrites = true;
      harness.setStep(1, 2, [b]);
      await store.syncEnvironment("env_test");
      store.flushPersistence();
      expect(base.getItem(CURSOR_KEY)).toBe("1");
      const duringFailure = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
      expect(duringFailure.tracks.map((track) => track.id)).toEqual([a.id]);

      failCatalogWrites = false;
      store.flushPersistence();
      expect(base.getItem(CURSOR_KEY)).toBe("2");
      expect(readPersistedBaseIds(base)).toEqual([a.id, b.id]);
      const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks.map((track) => track.id)).toEqual([a.id, b.id]);
      expect(restored.cursor).toBe(2);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to a full snapshot when segment storage is unavailable", async () => {
    vi.useFakeTimers();
    try {
      const base = makeStorage({ [STORAGE_KEY_LINKED_ENVIRONMENTS]: PRIMARY_LINKED });
      let failSegmentWrites = false;
      const storage: GraceStorageHost = {
        getItem: (key) => base.getItem(key),
        setItem: (key, value) => {
          if (failSegmentWrites && key.includes(".seg.")) throw new Error("unsupported");
          base.setItem(key, value);
        },
        removeItem: (key) => base.removeItem(key),
      };
      const harness = makeSyncHarness();
      const store = makeStore(storage, harness.fetchImpl);
      const a = makeTrack("trk_a", { title: "Track 0001" });
      const b = makeTrack("trk_b", { title: "Track 0002" });
      harness.setStep(0, 1, [a]);
      await store.syncEnvironment("env_test");
      store.flushPersistence();

      failSegmentWrites = true;
      harness.setStep(1, 2, [b]);
      await store.syncEnvironment("env_test");
      store.flushPersistence();
      expect(readPersistedBaseIds(base)).toEqual([a.id, b.id]);
      expect(base.getItem(CATALOG_KEY)).toBeNull();
      expect(base.getItem(MANIFEST_KEY)).toBeNull();
      expect([...base.data.keys()].some((key) => key.includes(".seg."))).toBe(false);
      expect(base.getItem(CURSOR_KEY)).toBe("2");
      const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks.map((track) => track.id)).toEqual([a.id, b.id]);
      expect(restored.cursor).toBe(2);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles concurrent sync and persistence writes without losing deltas", async () => {
    vi.useFakeTimers();
    try {
      const { storage, base } = makeInstrumentedStorage({
        [STORAGE_KEY_LINKED_ENVIRONMENTS]: PRIMARY_LINKED,
      });
      let store: GraceClientStore | null = null;
      const harness = makeSyncHarness({
        onSyncRequest: () => {
          store?.flushPersistence();
        },
      });
      store = makeStore(storage, harness.fetchImpl);
      const a = makeTrack("trk_a", { title: "Track 0001" });
      const b = makeTrack("trk_b", { title: "Track 0002" });
      const c = makeTrack("trk_c", { title: "Track 0003" });
      harness.setStep(0, 1, [a]);
      await store.syncEnvironment("env_test");
      store.flushPersistence();

      harness.setStep(1, 2, [b]);
      await store.syncEnvironment("env_test");
      harness.setStep(2, 3, [c]);
      const first = store.syncEnvironment("env_test");
      const second = store.syncEnvironment("env_test");
      store.flushPersistence();
      await Promise.all([first, second]);
      store.flushPersistence();

      const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks.map((track) => track.id)).toEqual([a.id, b.id, c.id]);
      expect(restored.cursor).toBe(3);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates primary segmented state from multi-environment scoped full snapshots", async () => {
    vi.useFakeTimers();
    try {
      const linkedConfigs = [
        linkedEnv("env_a", "https://a.test"),
        linkedEnv("env_b", "https://b.test"),
      ];
      const { storage, base } = makeInstrumentedStorage({
        [STORAGE_KEY_LINKED_ENVIRONMENTS]: JSON.stringify(linkedConfigs),
      });
      const steps = new Map<string, SyncStep>();
      const setEnvStep = (
        env: "a" | "b",
        fromCursor: number,
        cursor: number,
        upsertedTracks: ReadonlyArray<Track>,
      ): void => {
        steps.set(`${env}:${fromCursor}`, { cursor, upsertedTracks, removedTrackIds: [] });
      };
      const fetchImpl: GraceFetchFn = async (url) => {
        const env = url.startsWith("https://a.test")
          ? "a"
          : url.startsWith("https://b.test")
            ? "b"
            : null;
        if (env !== null && url.includes("/api/capabilities")) {
          return makeCapabilitiesResponse(env === "a" ? "env_a" : "env_b", env.toUpperCase());
        }
        if (env !== null && url.includes("/api/sync?")) {
          const cursor = cursorFromUrl(url);
          const step = steps.get(`${env}:${cursor}`);
          if (step) {
            return makeSyncResponse(step.upsertedTracks, {
              fromCursor: cursor,
              cursor: step.cursor,
            });
          }
          return makeSyncResponse([], { fromCursor: cursor, cursor });
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        if (url.includes("/api/history/ml-priors")) return jsonResponse({}, 404);
        if (url.includes("/api/ml/federated/model")) return jsonResponse({}, 404);
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) return makeStatsResponse({ syncCursor: 2 });
        if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
        if (url.includes("/api/queue")) return jsonResponse({}, 404);
        return jsonResponse({}, 404);
      };
      const store = makeStore(storage, fetchImpl, JSON.stringify(linkedConfigs));
      const a1 = makeTrack("trk_a1", { title: "Track A1" });
      const a2 = makeTrack("trk_a2", { title: "Track A2" });
      const b1 = makeTrack("trk_b1", { title: "Track B1" });
      const b2 = makeTrack("trk_b2", { title: "Track B2" });
      setEnvStep("a", 0, 1, [a1]);
      setEnvStep("b", 0, 1, [b1]);
      await store.syncAll();
      store.flushPersistence();
      setEnvStep("a", 1, 2, [a2]);
      setEnvStep("b", 1, 2, [b2]);
      await store.syncAll();
      store.flushPersistence();

      expect(readPersistedBaseIds(base, CATALOG_KEY)).toEqual([a1.id]);
      const scopedCatalogKey = scopedStorageKey("env_b", "catalog.v1");
      expect(readCatalogIds(base, scopedCatalogKey)).toEqual([b1.id, b2.id]);
      expect(base.getItem(scopedStorageKey("env_b", "cursor.v1"))).toBe("2");
      expect(base.getItem(MANIFEST_KEY)).not.toBeNull();
      const primaryBaseKeys = [...base.data.keys()].filter((key) =>
        key.startsWith(BASE_CHUNK_PREFIX),
      );
      expect(primaryBaseKeys.length).toBeGreaterThan(0);
      const primaryBaseValues = primaryBaseKeys.map((key) => [key, base.getItem(key)] as const);
      expect(
        [...base.data.keys()].some((key) => key.includes("env_b") && key.includes(".delta")),
      ).toBe(false);
      expect(
        [...base.data.keys()].some((key) => key.includes("env_b") && key.includes(".seg.")),
      ).toBe(false);
      expect(
        [...base.data.keys()].some((key) => key.includes("env_b") && key.includes(".base.")),
      ).toBe(false);
      expect(
        [...base.data.keys()].some((key) => key.includes("env_b") && key.includes(".meta")),
      ).toBe(false);

      store.dispose();
      const restoredStore = makeStore(storage, fetchImpl, JSON.stringify(linkedConfigs));
      const restoredIds = restoredStore.getSnapshot().tracks.map((track) => track.id);
      expect(restoredIds).toHaveLength(4);
      expect(restoredIds).toContain(a1.id);
      expect(restoredIds).toContain(a2.id);
      expect(restoredIds).toContain(encodeTrackRef("env_b", b1.id) as TrackId);
      expect(restoredIds).toContain(encodeTrackRef("env_b", b2.id) as TrackId);

      restoredStore.removeEnvironment("env_b");
      expect(base.getItem(scopedCatalogKey)).toBeNull();
      expect(base.getItem(MANIFEST_KEY)).not.toBeNull();
      for (const [key, value] of primaryBaseValues) {
        expect(base.getItem(key)).toBe(value);
      }
      expect(readPersistedBaseIds(base, CATALOG_KEY)).toEqual([a1.id]);
      expect(restoredStore.getSnapshot().tracks.map((track) => track.id)).toEqual([a1.id, a2.id]);
      restoredStore.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps randomized delta restores identical to the full catalog snapshot", () => {
    const { storage, base } = makeInstrumentedStorage();
    const persistence = CatalogPersistence.empty(storage, CATALOG_KEY, CURSOR_KEY, true);
    const expected = new Map<TrackId, Track>();
    for (let index = 0; index < 30; index += 1) {
      const id = `trk_${String(index).padStart(3, "0")}`;
      const track = makeTrack(id, { title: `Track ${String(index).padStart(3, "0")}` });
      expected.set(track.id, track);
    }
    persistence.markCatalogChanged(1, makeHint([...expected.values()]));
    expect(persistence.flush(sortTracks([...expected.values()]), 1)).toBe(true);

    let seed = 0x1234abcd;
    let cursor = 1;
    let flushes = 0;
    const nextRandom = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed;
    };
    for (let step = 0; step < 160; step += 1) {
      const random = nextRandom();
      const upserted: Array<Track> = [];
      const removed: Array<TrackId> = [];
      const primaryIndex = random % 50;
      const primaryId = `trk_${String(primaryIndex).padStart(3, "0")}` as TrackId;
      if (random % 3 !== 0) {
        const updated = makeTrack(primaryId, {
          title: `Track ${String(primaryIndex).padStart(3, "0")}`,
          album: `Album v${step}`,
          updatedAtMs: step,
        });
        upserted.push(updated);
        expected.set(updated.id, updated);
      } else {
        removed.push(primaryId);
        expected.delete(primaryId);
      }
      if (random % 5 === 0) {
        const secondIndex = nextRandom() % 60;
        const secondId = `trk_${String(secondIndex).padStart(3, "0")}` as TrackId;
        if (expected.has(secondId)) {
          expected.delete(secondId);
          removed.push(secondId);
        } else {
          const added = makeTrack(secondId, {
            title: `Track ${String(secondIndex).padStart(3, "0")}`,
            album: `Added v${step}`,
            updatedAtMs: step,
          });
          expected.set(added.id, added);
          upserted.push(added);
        }
      }
      cursor += 1 + (random % 3);
      persistence.markCatalogChanged(cursor, makeHint(upserted, removed));
      if (random % 4 === 0 || step === 159) {
        const currentTracks = sortTracks([...expected.values()]);
        expect(persistence.flush(currentTracks, cursor)).toBe(true);
        flushes += 1;
        const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
        const fullSnapshot = JSON.parse(JSON.stringify(currentTracks)) as ReadonlyArray<Track>;
        expect(restored.tracks).toEqual(fullSnapshot);
        expect(restored.tracks).toEqual(currentTracks);
        expect(restored.cursor).toBe(cursor);
      }
    }
    expect(flushes).toBeGreaterThan(1);
    expect(base.getItem(MANIFEST_KEY)).not.toBeNull();
  });

  it("never stringifies the full catalog or writes a full snapshot for a small delta", async () => {
    vi.useFakeTimers();
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      const { storage, base, writes } = makeInstrumentedStorage({
        [STORAGE_KEY_LINKED_ENVIRONMENTS]: PRIMARY_LINKED,
      });
      const harness = makeSyncHarness();
      const store = makeStore(storage, harness.fetchImpl);
      const baseTracks = Array.from({ length: 1200 }, (_, index) =>
        makeTrack(`trk_${String(index).padStart(4, "0")}`, {
          title: `Track ${String(index).padStart(4, "0")}`,
        }),
      );
      harness.setStep(0, 1, baseTracks);
      await store.syncEnvironment("env_test");
      store.flushPersistence();
      const fullSnapshotText = JSON.stringify(baseTracks);
      expect(fullSnapshotText.length).toBeGreaterThan(50_000);
      expect(base.getItem(CATALOG_KEY)).toBeNull();

      stringifySpy.mockClear();
      writes.length = 0;
      const deltaTracks = Array.from({ length: 10 }, (_, index) =>
        makeTrack(`trk_delta_${index}`, { title: `Track Delta ${index}` }),
      );
      harness.setStep(1, 2, deltaTracks);
      await store.syncEnvironment("env_test");
      store.flushPersistence();

      const serializedOutputs = stringifySpy.mock.results
        .map((result) => (result.type === "return" ? String(result.value) : ""))
        .filter((value) => value.length > 0);
      expect(serializedOutputs.length).toBeGreaterThan(0);
      const largestSerialized = serializedOutputs.reduce(
        (largest, value) => Math.max(largest, value.length),
        0,
      );
      expect(largestSerialized).toBeLessThan(fullSnapshotText.length / 4);
      expect(writes.filter((write) => write.key === CATALOG_KEY)).toHaveLength(0);
      const segmentWrites = writes.filter((write) => write.key.includes(".seg."));
      expect(segmentWrites).toHaveLength(1);
      expect(segmentWrites[0]!.value.length).toBeLessThanOrEqual(CATALOG_DELTA_MAX_SEGMENT_CHARS);
      expect(segmentWrites[0]!.value.length).toBeLessThan(512 * 1024);
      const totalWrittenChars = writes.reduce((sum, write) => sum + write.value.length, 0);
      expect(totalWrittenChars).toBeLessThan(fullSnapshotText.length / 4);

      const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toHaveLength(baseTracks.length + deltaTracks.length);
      expect(restored.tracks.some((track) => track.id === deltaTracks[0]!.id)).toBe(true);
      expect(restored.cursor).toBe(2);
      store.dispose();
    } finally {
      stringifySpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("rejects truncated, same-length corrupt, missing, and mismatched segment metadata", () => {
    const expectFallback = (
      mutate: (context: ReturnType<typeof seedSegmentStorage>) => void,
    ): void => {
      const context = seedSegmentStorage();
      mutate(context);
      const restored = CatalogPersistence.restore(context.storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual([context.baseTrack]);
      expect(restored.cursor).toBe(1);
      expect(context.storage.getItem(MANIFEST_KEY)).toBeNull();
      expect([...context.storage.data.keys()].filter((key) => key.includes(".seg."))).toHaveLength(
        0,
      );
    };
    expectFallback(({ storage, segmentKey }) => {
      const raw = storage.getItem(segmentKey) ?? "";
      storage.setItem(segmentKey, raw.slice(0, raw.length - 5));
    });
    expectFallback(({ storage, segmentKey }) => {
      const raw = storage.getItem(segmentKey) ?? "";
      expect(raw).toContain("Track 0002");
      storage.setItem(segmentKey, raw.replace("Track 0002", "Truck 0002"));
    });
    expectFallback(({ storage, segmentKey }) => {
      storage.removeItem(segmentKey);
    });
    expectFallback(({ storage }) => {
      const manifest = readJson<{ segments: Array<Record<string, unknown>> }>(
        storage,
        MANIFEST_KEY,
      );
      manifest.segments[0]!.byteCount = Number(manifest.segments[0]!.byteCount) + 1;
      storage.setItem(MANIFEST_KEY, JSON.stringify(manifest));
    });
    expectFallback(({ storage }) => {
      const manifest = readJson<{ segments: Array<Record<string, unknown>> }>(
        storage,
        MANIFEST_KEY,
      );
      manifest.segments[0]!.deltaCount = Number(manifest.segments[0]!.deltaCount) + 1;
      storage.setItem(MANIFEST_KEY, JSON.stringify(manifest));
    });
    expectFallback(({ storage }) => {
      const manifest = readJson<{ segments: Array<Record<string, unknown>> }>(
        storage,
        MANIFEST_KEY,
      );
      manifest.segments[0]!.itemCount = Number(manifest.segments[0]!.itemCount) + 1;
      storage.setItem(MANIFEST_KEY, JSON.stringify(manifest));
    });
    expectFallback(({ storage }) => {
      const manifest = readJson<{ segments: Array<Record<string, unknown>> }>(
        storage,
        MANIFEST_KEY,
      );
      manifest.segments[0]!.checksum = "0000000000000000";
      storage.setItem(MANIFEST_KEY, JSON.stringify(manifest));
    });
    expectFallback(({ storage }) => {
      const manifest = readJson<{ segments: Array<Record<string, unknown>> }>(
        storage,
        MANIFEST_KEY,
      );
      manifest.segments[0]!.slot = 1;
      storage.setItem(MANIFEST_KEY, JSON.stringify(manifest));
    });
    expectFallback(({ storage, generation }) => {
      const manifest = readJson<{
        generation: string;
        segments: Array<Record<string, unknown>>;
      }>(storage, MANIFEST_KEY);
      manifest.generation = `${generation.slice(0, -1)}${generation.endsWith("x") ? "y" : "x"}`;
      storage.setItem(MANIFEST_KEY, JSON.stringify(manifest));
    });
  });

  it("rejects non-monotonic segment cursors even with a matching checksum", () => {
    const storage = makeStorage();
    const persistence = CatalogPersistence.empty(storage, CATALOG_KEY, CURSOR_KEY, true);
    const baseTrack = makeTrack("trk_base", { title: "Track 0001" });
    const first = makeTrack("trk_first", { title: "Track 0002" });
    const second = makeTrack("trk_second", { title: "Track 0003" });
    persistence.markCatalogChanged(1, makeHint([baseTrack]));
    expect(persistence.flush([baseTrack], 1)).toBe(true);
    persistence.markCatalogChanged(3, makeHint([first]));
    expect(persistence.flush(sortTracks([baseTrack, first]), 3)).toBe(true);
    persistence.markCatalogChanged(4, makeHint([second]));
    expect(persistence.flush(sortTracks([baseTrack, first, second]), 4)).toBe(true);
    const meta = readJson<{ readonly generation: string }>(storage, SNAPSHOT_META_KEY);
    const manifest = readJson<{
      readonly segments: Array<Record<string, unknown>>;
    }>(storage, MANIFEST_KEY);
    const lastRef = manifest.segments[manifest.segments.length - 1]!;
    const segmentKey = segmentKeyFor(meta.generation, 0, lastRef.slot as 0 | 1);
    const segment = readJson<{ deltas: Array<{ cursor: number }> }>(storage, segmentKey);
    expect(segment.deltas.map((delta) => delta.cursor)).toEqual([3, 4]);
    segment.deltas[1]!.cursor = 2;
    const tampered = JSON.stringify(segment);
    lastRef.byteCount = tampered.length;
    lastRef.checksum = catalogSegmentChecksum(tampered);
    storage.setItem(segmentKey, tampered);
    storage.setItem(MANIFEST_KEY, JSON.stringify(manifest));

    const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual([baseTrack]);
    expect(restored.cursor).toBe(1);
    expect(storage.getItem(MANIFEST_KEY)).toBeNull();
  });

  it("ignores mismatched cursor metadata while preserving validated segments", () => {
    const { storage, baseTrack, deltaTrack, generation } = seedSegmentStorage();
    const expectedTracks = sortTracks([baseTrack, deltaTrack]);
    storage.setItem(
      CURSOR_META_KEY,
      JSON.stringify({ version: 1, cursor: 99, generation: `${generation}-other`, deltaCount: 1 }),
    );
    let restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual(expectedTracks);
    expect(restored.cursor).toBe(2);

    storage.setItem(
      CURSOR_META_KEY,
      JSON.stringify({ version: 1, cursor: 99, generation, deltaCount: 0 }),
    );
    restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual(expectedTracks);
    expect(restored.cursor).toBe(2);

    storage.setItem(
      CURSOR_META_KEY,
      JSON.stringify({ version: 1, cursor: 1, generation, deltaCount: 1 }),
    );
    restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual(expectedTracks);
    expect(restored.cursor).toBe(2);

    storage.setItem(CURSOR_META_KEY, "{");
    restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual(expectedTracks);
    expect(restored.cursor).toBe(2);

    storage.setItem(
      CURSOR_META_KEY,
      JSON.stringify({ version: 1, cursor: 5, generation, deltaCount: 1 }),
    );
    restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual(expectedTracks);
    expect(restored.cursor).toBe(5);
  });

  it("recovers every partial flush permutation from coalesced and fresh segment writes", () => {
    interface StorageOp {
      readonly kind: "set" | "remove";
      readonly key: string;
      readonly value?: string;
    }
    const applyOps = (initial: ReadonlyMap<string, string>, ops: ReadonlyArray<StorageOp>) => {
      const data = new Map(initial);
      for (const op of ops) {
        if (op.kind === "set") data.set(op.key, op.value ?? "");
        else data.delete(op.key);
      }
      return makeStorage(Object.fromEntries(data));
    };
    const captureFlush = (
      initial: ReadonlyMap<string, string>,
      nextTracks: ReadonlyArray<Track>,
      delta: Track,
      deltaCursor: number,
      cursorOnly: number | null,
      targetCursor: number,
    ) => {
      const data = new Map(initial);
      const ops: Array<StorageOp> = [];
      const storage: GraceStorageHost = {
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => {
          ops.push({ kind: "set", key, value });
          data.set(key, value);
        },
        removeItem: (key) => {
          ops.push({ kind: "remove", key });
          data.delete(key);
        },
        listKeys: () => [...data.keys()],
      };
      const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      ops.length = 0;
      restored.persistence.markCatalogChanged(deltaCursor, makeHint([delta]));
      if (cursorOnly !== null) restored.persistence.markCursorOnly(cursorOnly);
      expect(restored.persistence.flush(nextTracks, targetCursor)).toBe(true);
      return ops;
    };

    const baseTrack = makeTrack("trk_base", { title: "Track 0001" });
    const first = makeTrack("trk_first", { title: "Track 0002" });
    const second = makeTrack("trk_second", { title: "Track 0003" });
    const seedStorage = makeStorage();
    const persistence = CatalogPersistence.empty(seedStorage, CATALOG_KEY, CURSOR_KEY, true);
    persistence.markCatalogChanged(1, makeHint([baseTrack]));
    expect(persistence.flush([baseTrack], 1)).toBe(true);

    // Fresh segment write after a base-only snapshot: segment written, manifest not.
    const baseOnly = new Map(seedStorage.data);
    const freshOps = captureFlush(baseOnly, sortTracks([baseTrack, first]), first, 2, null, 2);
    const freshManifestIndex = freshOps.findIndex(
      (op) => op.kind === "set" && op.key === MANIFEST_KEY,
    );
    const freshCursorIndex = freshOps.findIndex((op) => op.kind === "set" && op.key === CURSOR_KEY);
    expect(freshManifestIndex).toBeGreaterThan(0);
    expect(freshCursorIndex).toBeGreaterThan(freshManifestIndex);
    {
      const crashed = applyOps(baseOnly, freshOps.slice(0, freshManifestIndex));
      const restored = CatalogPersistence.restore(crashed, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual([baseTrack]);
      expect(restored.cursor).toBe(1);
      expect([...crashed.data.keys()].some((key) => key.includes(".seg."))).toBe(false);
    }
    {
      const crashed = applyOps(baseOnly, freshOps.slice(0, freshCursorIndex));
      const restored = CatalogPersistence.restore(crashed, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual(sortTracks([baseTrack, first]));
      expect(restored.cursor).toBe(2);
    }
    {
      const crashed = applyOps(baseOnly, freshOps);
      const restored = CatalogPersistence.restore(crashed, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual(sortTracks([baseTrack, first]));
      expect(restored.cursor).toBe(2);
    }

    // Coalesced segment rewrite on top of an existing segment, plus a cursor-only advance.
    persistence.markCatalogChanged(2, makeHint([first]));
    expect(persistence.flush(sortTracks([baseTrack, first]), 2)).toBe(true);
    const coalesceInitial = new Map(seedStorage.data);
    const coalesceOps = captureFlush(
      coalesceInitial,
      sortTracks([baseTrack, first, second]),
      second,
      3,
      5,
      5,
    );
    const manifestIndex = coalesceOps.findIndex(
      (op) => op.kind === "set" && op.key === MANIFEST_KEY,
    );
    const cursorIndex = coalesceOps.findIndex((op) => op.kind === "set" && op.key === CURSOR_KEY);
    const cursorMetaIndex = coalesceOps.findIndex(
      (op) => op.kind === "set" && op.key === CURSOR_META_KEY,
    );
    expect(manifestIndex).toBeGreaterThan(0);
    expect(cursorIndex).toBeGreaterThan(manifestIndex);
    expect(cursorMetaIndex).toBeGreaterThan(cursorIndex);
    {
      const crashed = applyOps(coalesceInitial, coalesceOps.slice(0, manifestIndex));
      const restored = CatalogPersistence.restore(crashed, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual(sortTracks([baseTrack, first]));
      expect(restored.cursor).toBe(2);
      expect([...crashed.data.keys()].filter((key) => key.includes(".seg."))).toHaveLength(1);
    }
    {
      const crashed = applyOps(coalesceInitial, coalesceOps.slice(0, cursorIndex));
      const restored = CatalogPersistence.restore(crashed, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual(sortTracks([baseTrack, first, second]));
      expect(restored.cursor).toBe(3);
    }
    {
      const crashed = applyOps(coalesceInitial, coalesceOps.slice(0, cursorMetaIndex));
      const restored = CatalogPersistence.restore(crashed, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual(sortTracks([baseTrack, first, second]));
      expect(restored.cursor).toBe(3);
    }
    {
      const crashed = applyOps(coalesceInitial, coalesceOps);
      const restored = CatalogPersistence.restore(crashed, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual(sortTracks([baseTrack, first, second]));
      expect(restored.cursor).toBe(5);
    }
  });

  it("coalesces repeated flushes into one bounded manifest and one live segment key", () => {
    const { storage, base, writes } = makeInstrumentedStorage();
    const persistence = CatalogPersistence.empty(storage, CATALOG_KEY, CURSOR_KEY, true);
    const seed = makeTrack("trk_seed", { title: "Track seed" });
    persistence.markCatalogChanged(1, makeHint([seed]));
    expect(persistence.flush([seed], 1)).toBe(true);
    const expected = new Map<TrackId, Track>([[seed.id, seed]]);
    let cursor = 1;
    for (let index = 0; index < 100; index += 1) {
      cursor += 1;
      const track = makeTrack(`trk_${String(index).padStart(3, "0")}`, {
        title: `Track ${String(index).padStart(3, "0")}`,
      });
      persistence.markCatalogChanged(cursor, makeHint([track]));
      expected.set(track.id, track);
      expect(persistence.flush(sortTracks([...expected.values()]), cursor)).toBe(true);
      const manifest = readJson<{
        readonly segments: ReadonlyArray<{ readonly deltaCount: number }>;
      }>(base, MANIFEST_KEY);
      expect(manifest.segments).toHaveLength(1);
      expect(manifest.segments[0]!.deltaCount).toBe(index + 1);
      expect((base.getItem(MANIFEST_KEY) ?? "").length).toBeLessThan(512);
      expect([...base.data.keys()].filter((key) => key.includes(".seg."))).toHaveLength(1);
    }
    expect(writes.filter((write) => write.key === CATALOG_KEY)).toHaveLength(0);
    expect(writes.filter((write) => write.key.startsWith(BASE_CHUNK_PREFIX))).toHaveLength(1);
    const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual(sortTracks([...expected.values()]));
    expect(restored.cursor).toBe(cursor);
  });

  it("opens bounded segments and compacts at the segment count limit", () => {
    const { storage, base, writes } = makeInstrumentedStorage();
    const persistence = CatalogPersistence.empty(storage, CATALOG_KEY, CURSOR_KEY, true);
    const seed = makeTrack("trk_seed", { title: "Track seed" });
    persistence.markCatalogChanged(1, makeHint([seed]));
    expect(persistence.flush([seed], 1)).toBe(true);
    const expected = new Map<TrackId, Track>([[seed.id, seed]]);
    const longTitle = "x".repeat(1500);
    let cursor = 1;
    let trackIndex = 0;
    for (let batch = 0; batch < CATALOG_DELTA_MAX_SEGMENTS + 1; batch += 1) {
      const batchTracks: Array<Track> = [];
      for (let index = 0; index < 120; index += 1) {
        trackIndex += 1;
        const track = makeTrack(`trk_long_${String(trackIndex).padStart(4, "0")}`, {
          title: `${longTitle}${trackIndex}`,
        });
        batchTracks.push(track);
        expected.set(track.id, track);
      }
      cursor += 1;
      persistence.markCatalogChanged(cursor, makeHint(batchTracks));
      expect(persistence.flush(sortTracks([...expected.values()]), cursor)).toBe(true);
      const rawManifest = base.getItem(MANIFEST_KEY);
      if (rawManifest !== null) {
        const manifest = JSON.parse(rawManifest) as {
          readonly segments: ReadonlyArray<{ readonly byteCount: number }>;
        };
        expect(manifest.segments.length).toBeLessThanOrEqual(CATALOG_DELTA_MAX_SEGMENTS);
        expect(
          manifest.segments.every(
            (segment) => segment.byteCount <= CATALOG_DELTA_MAX_SEGMENT_CHARS,
          ),
        ).toBe(true);
        expect(rawManifest.length).toBeLessThan(4096);
      }
    }
    expect(base.getItem(MANIFEST_KEY)).toBeNull();
    expect([...base.data.keys()].some((key) => key.includes(".seg."))).toBe(false);
    expect(writes.filter((write) => write.key === CATALOG_KEY)).toHaveLength(0);
    expect(
      writes.filter((write) => write.key.startsWith(BASE_CHUNK_PREFIX)).length,
    ).toBeGreaterThan(1);
    const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual(sortTracks([...expected.values()]));
    expect(restored.cursor).toBe(cursor);
  });

  it("cleans derivable segment keys on a corrupt manifest without key listing", () => {
    const { storage, baseTrack, generation } = seedSegmentStorage();
    const androidLike: GraceStorageHost & { readonly data: Map<string, string> } = {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => storage.setItem(key, value),
      removeItem: (key) => storage.removeItem(key),
      data: storage.data,
    };
    storage.setItem(segmentKeyFor(generation, 7, 0), "stray");
    storage.setItem(segmentKeyFor(generation, 7, 1), "stray");
    const unrelatedKey = "grace.env:env_b:catalog.v1.delta.seg.other.0.0";
    storage.setItem(unrelatedKey, "keep");
    storage.setItem(MANIFEST_KEY, "{");

    const restored = CatalogPersistence.restore(androidLike, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual([baseTrack]);
    expect(restored.cursor).toBe(1);
    expect(
      [...storage.data.keys()].filter((key) => key.startsWith(`${MANIFEST_KEY}.seg.`)),
    ).toHaveLength(0);
    expect(
      [...storage.data.keys()].filter((key) => key.startsWith(BASE_CHUNK_PREFIX)),
    ).toHaveLength(1);
    expect(storage.getItem(unrelatedKey)).toBe("keep");
  });

  it("uses optional key listing to remove unknown generation orphans", () => {
    const { storage, baseTrack } = seedSegmentStorage();
    const orphanKey = `${MANIFEST_KEY}.seg.unknown-generation.3.0`;
    storage.setItem(orphanKey, "orphan");
    storage.setItem(MANIFEST_KEY, "{");

    const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual([baseTrack]);
    expect(storage.getItem(orphanKey)).toBeNull();
  });

  it("cleans previous-generation keys from retired metadata and bubbles compaction crashes", () => {
    {
      const { storage, baseTrack, generation } = seedSegmentStorage();
      const retiredKey = segmentKeyFor("retired-generation", 0, 0);
      storage.setItem(retiredKey, "retired");
      const meta = readJson<Record<string, unknown>>(storage, SNAPSHOT_META_KEY);
      storage.setItem(
        SNAPSHOT_META_KEY,
        JSON.stringify({
          ...meta,
          retiredGeneration: "retired-generation",
          retiredSegmentCount: 1,
        }),
      );
      const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks.map((track) => track.id)).toEqual([baseTrack.id, "trk_delta"]);
      expect(storage.getItem(retiredKey)).toBeNull();
      expect(readJson<Record<string, unknown>>(storage, SNAPSHOT_META_KEY)).toEqual({
        version: 3,
        generation,
        cursor: 1,
        baseChunks: [
          expect.objectContaining({
            index: 0,
            byteCount: expect.any(Number),
            checksum: expect.any(String),
          }),
        ],
      });
    }
    {
      const { storage, baseTrack } = seedSegmentStorage();
      storage.removeItem(MANIFEST_KEY);
      const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual([baseTrack]);
      expect(restored.cursor).toBe(1);
      expect([...storage.data.keys()].some((key) => key.includes(".seg."))).toBe(false);
      expect(storage.getItem(CURSOR_META_KEY)).not.toBeNull();
    }
    {
      const { storage } = seedSegmentStorage();
      storage.setItem(SNAPSHOT_META_KEY, "{");
      const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual([]);
      expect(restored.cursor).toBe(0);
      expect(storage.getItem(CATALOG_KEY)).toBeNull();
      expect(storage.getItem(SNAPSHOT_META_KEY)).toBeNull();
      expect([...storage.data.keys()].some((key) => key.includes(".seg."))).toBe(false);
    }
  });

  it("chunks a large base snapshot under the value cap with exact refs and restores parity", () => {
    const { storage, base, writes } = makeInstrumentedStorage();
    const tracks = makeLargeTracks(25_000);
    const persistence = CatalogPersistence.empty(storage, CATALOG_KEY, CURSOR_KEY, true);
    persistence.markCatalogChanged(1, makeHint(tracks));
    expect(persistence.flush(sortTracks(tracks), 1)).toBe(true);
    expect(base.getItem(CATALOG_KEY)).toBeNull();
    expect(base.getItem(SNAPSHOT_STAGE_KEY)).toBeNull();
    const meta = readStoredChunkedMeta(base);
    expect(meta.version).toBe(3);
    expect(meta.cursor).toBe(1);
    expect(meta.baseChunks.length).toBeGreaterThan(4);
    expect(meta.baseChunks.length).toBeLessThanOrEqual(CATALOG_SNAPSHOT_MAX_CHUNKS);
    expect((base.getItem(SNAPSHOT_META_KEY) ?? "").length).toBeLessThanOrEqual(
      CATALOG_SNAPSHOT_MAX_CHUNK_CHARS,
    );
    for (const ref of meta.baseChunks) {
      const raw = base.getItem(baseChunkKeyFor(meta.generation, ref.index)) ?? "";
      expect(raw.length).toBe(ref.byteCount);
      expect(raw.length).toBeLessThanOrEqual(CATALOG_SNAPSHOT_MAX_CHUNK_CHARS);
      expect(catalogSegmentChecksum(raw)).toBe(ref.checksum);
    }
    expect(maxStorageValueChars(base)).toBeLessThanOrEqual(CATALOG_SNAPSHOT_MAX_CHUNK_CHARS);
    expect(Math.max(...writes.map((write) => write.value.length))).toBeLessThanOrEqual(
      CATALOG_SNAPSHOT_MAX_CHUNK_CHARS,
    );
    expect(writes.some((write) => write.key === CATALOG_KEY)).toBe(false);
    const stageIndex = writes.findIndex((write) => write.key === SNAPSHOT_STAGE_KEY);
    const firstChunkIndex = writes.findIndex((write) => write.key.startsWith(BASE_CHUNK_PREFIX));
    const metaIndex = writes.findIndex((write) => write.key === SNAPSHOT_META_KEY);
    const cursorIndex = writes.findIndex((write) => write.key === CURSOR_KEY);
    expect(stageIndex).toBeGreaterThanOrEqual(0);
    expect(firstChunkIndex).toBeGreaterThan(stageIndex);
    expect(metaIndex).toBeGreaterThan(firstChunkIndex);
    expect(cursorIndex).toBeGreaterThan(metaIndex);
    const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual(sortTracks(tracks));
    expect(restored.cursor).toBe(1);
    expect(base.getItem(SNAPSHOT_STAGE_KEY)).toBeNull();
  });

  it("keeps surrogate pairs intact at base chunk boundaries", () => {
    const { storage, base } = makeInstrumentedStorage();
    const title = `a${"😀".repeat(200_000)}`;
    const track = makeTrack("trk_emoji", { title });
    const persistence = CatalogPersistence.empty(storage, CATALOG_KEY, CURSOR_KEY, true);
    persistence.markCatalogChanged(1, makeHint([track]));
    expect(persistence.flush([track], 1)).toBe(true);
    const meta = readStoredChunkedMeta(base);
    expect(meta.baseChunks.length).toBeGreaterThan(1);
    for (const ref of meta.baseChunks) {
      const raw = base.getItem(baseChunkKeyFor(meta.generation, ref.index)) ?? "";
      expect(raw.length).toBeLessThanOrEqual(CATALOG_SNAPSHOT_MAX_CHUNK_CHARS);
      const firstCode = raw.charCodeAt(0);
      const lastCode = raw.charCodeAt(raw.length - 1);
      expect(firstCode >= 0xdc00 && firstCode <= 0xdfff).toBe(false);
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
    }
    const restored = CatalogPersistence.restore(base, CATALOG_KEY, CURSOR_KEY, true);
    expect(restored.tracks).toEqual([track]);
    expect(restored.tracks[0]!.title).toBe(title);
  });

  it("falls back to resync on missing, truncated, corrupt, or mismatched base chunks", () => {
    const expectReset = (
      mutate: (context: ReturnType<typeof seedChunkedBaseStorage>) => void,
      useStorage: (
        storage: ReturnType<typeof seedChunkedBaseStorage>["storage"],
      ) => GraceStorageHost = (storage) => storage,
    ): ReturnType<typeof seedChunkedBaseStorage> => {
      const context = seedChunkedBaseStorage();
      expect(context.chunkKeys.length).toBeGreaterThan(1);
      mutate(context);
      const restored = CatalogPersistence.restore(
        useStorage(context.storage),
        CATALOG_KEY,
        CURSOR_KEY,
        true,
      );
      expect(restored.tracks).toEqual([]);
      expect(restored.cursor).toBe(0);
      expect(context.storage.getItem(CATALOG_KEY)).toBeNull();
      expect(context.storage.getItem(SNAPSHOT_META_KEY)).toBeNull();
      expect(context.storage.getItem(SNAPSHOT_STAGE_KEY)).toBeNull();
      expect(context.storage.getItem(MANIFEST_KEY)).toBeNull();
      expect(context.storage.getItem(CURSOR_KEY)).toBeNull();
      expect(context.storage.getItem(CURSOR_META_KEY)).toBeNull();
      expect(
        [...context.storage.data.keys()].filter((key) => key.startsWith(BASE_CHUNK_PREFIX)),
      ).toEqual([]);
      expect([...context.storage.data.keys()].filter((key) => key.includes(".seg."))).toHaveLength(
        0,
      );
      return context;
    };
    expectReset(({ storage, chunkKeys }) => {
      storage.removeItem(chunkKeys[1]!);
    });
    expectReset(
      ({ storage, chunkKeys }) => {
        storage.removeItem(chunkKeys[1]!);
      },
      (storage) => withoutListKeys(storage),
    );
    expectReset(({ storage, chunkKeys }) => {
      const raw = storage.getItem(chunkKeys[0]!) ?? "";
      storage.setItem(chunkKeys[0]!, raw.slice(0, raw.length - 1));
    });
    expectReset(({ storage, chunkKeys }) => {
      const raw = storage.getItem(chunkKeys[1]!) ?? "";
      const last = raw.endsWith("A") ? "B" : "A";
      storage.setItem(chunkKeys[1]!, `${raw.slice(0, raw.length - 1)}${last}`);
    });
    expectReset(({ storage }) => {
      const meta = readJson<Record<string, unknown>>(storage, SNAPSHOT_META_KEY);
      const chunks = [...(meta.baseChunks as Array<Record<string, unknown>>)];
      chunks[0] = { ...chunks[0], byteCount: Number(chunks[0]!.byteCount) + 1 };
      storage.setItem(SNAPSHOT_META_KEY, JSON.stringify({ ...meta, baseChunks: chunks }));
    });
    expectReset(({ storage }) => {
      const meta = readJson<Record<string, unknown>>(storage, SNAPSHOT_META_KEY);
      const chunks = [...(meta.baseChunks as Array<Record<string, unknown>>)];
      chunks[0] = { ...chunks[0], checksum: "0000000000000000" };
      storage.setItem(SNAPSHOT_META_KEY, JSON.stringify({ ...meta, baseChunks: chunks }));
    });
    expectReset(({ storage }) => {
      const meta = readJson<Record<string, unknown>>(storage, SNAPSHOT_META_KEY);
      const chunks = [...(meta.baseChunks as Array<Record<string, unknown>>)].slice(0, -1);
      storage.setItem(SNAPSHOT_META_KEY, JSON.stringify({ ...meta, baseChunks: chunks }));
    });
    expectReset(({ storage }) => {
      const meta = readJson<Record<string, unknown>>(storage, SNAPSHOT_META_KEY);
      const chunks = [...(meta.baseChunks as Array<Record<string, unknown>>)];
      chunks[0] = { ...chunks[0], index: 1 };
      storage.setItem(SNAPSHOT_META_KEY, JSON.stringify({ ...meta, baseChunks: chunks }));
    });
    expectReset(({ storage, chunkKeys }) => {
      storage.removeItem(chunkKeys[0]!);
      storage.setItem(CURSOR_KEY, "99");
      storage.setItem(
        CURSOR_META_KEY,
        JSON.stringify({ version: 1, cursor: 99, generation: "stale", deltaCount: 1 }),
      );
    });

    {
      const context = seedChunkedBaseStorage();
      context.storage.removeItem(context.chunkKeys[0]!);
      const restored = CatalogPersistence.restore(context.storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual([]);
      expect(restored.cursor).toBe(0);
      const resync = makeTrack("trk_resync", { title: "Track resync" });
      restored.persistence.markCatalogChanged(1, makeHint([resync]));
      expect(restored.persistence.flush([resync], 1)).toBe(true);
      const recovered = CatalogPersistence.restore(context.storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(recovered.tracks).toEqual([resync]);
      expect(recovered.cursor).toBe(1);
    }
  });

  it("cleans staged, retired, and orphan base chunks with and without key listing", () => {
    const { storage, combined, meta } = seedChunkedBaseStorage(6_000);
    const androidLike = withoutListKeys(storage);
    const stagedGeneration = "staged-base-generation";
    storage.setItem(
      SNAPSHOT_STAGE_KEY,
      JSON.stringify({ version: 1, generation: stagedGeneration, chunkCount: 3 }),
    );
    for (let index = 0; index < 3; index += 1) {
      storage.setItem(baseChunkKeyFor(stagedGeneration, index), `staged-${index}`);
    }
    const restoredStage = CatalogPersistence.restore(androidLike, CATALOG_KEY, CURSOR_KEY, true);
    expect(restoredStage.tracks).toEqual(combined);
    expect(storage.getItem(SNAPSHOT_STAGE_KEY)).toBeNull();
    for (let index = 0; index < 3; index += 1) {
      expect(storage.getItem(baseChunkKeyFor(stagedGeneration, index))).toBeNull();
    }

    const retiredBaseGeneration = "retired-base-generation";
    const retiredSegmentGeneration = "retired-segment-generation";
    for (let index = 0; index < 2; index += 1) {
      storage.setItem(baseChunkKeyFor(retiredBaseGeneration, index), `retired-${index}`);
    }
    storage.setItem(segmentKeyFor(retiredSegmentGeneration, 0, 0), "retired");
    storage.setItem(
      SNAPSHOT_META_KEY,
      JSON.stringify({
        ...meta,
        retiredGeneration: retiredSegmentGeneration,
        retiredSegmentCount: 1,
        retiredBaseGeneration,
        retiredBaseChunkCount: 2,
      }),
    );
    const restoredRetired = CatalogPersistence.restore(androidLike, CATALOG_KEY, CURSOR_KEY, true);
    expect(restoredRetired.tracks).toEqual(combined);
    expect(storage.getItem(baseChunkKeyFor(retiredBaseGeneration, 0))).toBeNull();
    expect(storage.getItem(baseChunkKeyFor(retiredBaseGeneration, 1))).toBeNull();
    expect(storage.getItem(segmentKeyFor(retiredSegmentGeneration, 0, 0))).toBeNull();
    expect(readStoredChunkedMeta(storage)).toEqual({
      version: 3,
      generation: meta.generation,
      cursor: meta.cursor,
      baseChunks: meta.baseChunks,
    });

    const orphanKey = baseChunkKeyFor("unknown-base-generation", 9);
    storage.setItem(orphanKey, "orphan");
    const restoredOrphan = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(restoredOrphan.tracks).toEqual(combined);
    expect(storage.getItem(orphanKey)).toBeNull();

    const livePersistence = CatalogPersistence.restore(
      androidLike,
      CATALOG_KEY,
      CURSOR_KEY,
      true,
    ).persistence;
    livePersistence.removePersistedData();
    expect(
      [...storage.data.keys()].filter(
        (key) =>
          key === CATALOG_KEY ||
          key.startsWith(`${CATALOG_KEY}.`) ||
          key === CURSOR_KEY ||
          key === CURSOR_META_KEY,
      ),
    ).toEqual([]);
    expect(maxStorageValueChars(storage)).toBeLessThanOrEqual(CATALOG_SNAPSHOT_MAX_CHUNK_CHARS);
  });

  it("migrates legacy full snapshots and delta segments into a chunked base on compaction", () => {
    const legacyTracks = makeLargeTracks(6_000, "trk_legacy");
    const storage = makeStorage({
      [CATALOG_KEY]: JSON.stringify(legacyTracks),
      [CURSOR_KEY]: "5",
    });
    const legacyRestored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(legacyRestored.tracks).toEqual(sortTracks(legacyTracks));
    expect(legacyRestored.cursor).toBe(5);

    const extra = makeTrack("trk_legacy_extra", { title: "Track ZZ extra" });
    const withExtra = sortTracks([...legacyTracks, extra]);
    legacyRestored.persistence.markCatalogChanged(6, makeHint([extra]));
    expect(legacyRestored.persistence.flush(withExtra, 6)).toBe(true);
    expect(storage.getItem(CATALOG_KEY)).not.toBeNull();
    const legacyMeta = readJson<{ readonly version: number; readonly generation: string }>(
      storage,
      SNAPSHOT_META_KEY,
    );
    expect(legacyMeta.version).toBe(2);
    expect(storage.getItem(segmentKeyFor(legacyMeta.generation, 0, 0))).not.toBeNull();
    const beforeCompaction = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(beforeCompaction.tracks).toEqual(withExtra);
    expect(beforeCompaction.cursor).toBe(6);

    beforeCompaction.persistence.markCatalogChanged(7);
    expect(beforeCompaction.persistence.flush(withExtra, 7)).toBe(true);
    expect(storage.getItem(CATALOG_KEY)).toBeNull();
    expect(storage.getItem(MANIFEST_KEY)).toBeNull();
    expect(storage.getItem(segmentKeyFor(legacyMeta.generation, 0, 0))).toBeNull();
    expect(storage.getItem(segmentKeyFor(legacyMeta.generation, 0, 1))).toBeNull();
    const meta = readStoredChunkedMeta(storage);
    expect(meta.version).toBe(3);
    expect(meta.cursor).toBe(7);
    expect(meta.baseChunks.length).toBeGreaterThan(1);
    expect(meta.retiredGeneration).toBeUndefined();
    expect(meta.retiredBaseGeneration).toBeUndefined();
    expect(maxStorageValueChars(storage)).toBeLessThanOrEqual(CATALOG_SNAPSHOT_MAX_CHUNK_CHARS);
    const finalRestore = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
    expect(finalRestore.tracks).toEqual(withExtra);
    expect(finalRestore.cursor).toBe(7);
  });

  it("retains the previous chunked snapshot when a base chunk or manifest write fails", () => {
    const runFailureCase = (failOn: (key: string, chunkWrites: number) => boolean): void => {
      const { storage: seedStorage, combined, meta } = seedChunkedBaseStorage(6_000);
      const nextTracks = sortTracks([
        ...combined.filter((track) => track.id !== combined[0]!.id),
        makeTrack("trk_after_failure", { title: "Track zz after failure" }),
      ]);
      const data = new Map(seedStorage.data);
      let chunkWrites = 0;
      let failed = false;
      const storage: GraceStorageHost = {
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => {
          if (key.startsWith(BASE_CHUNK_PREFIX)) chunkWrites += 1;
          if (!failed && failOn(key, chunkWrites)) {
            failed = true;
            throw new Error("quota");
          }
          data.set(key, value);
        },
        removeItem: (key) => data.delete(key),
        listKeys: () => [...data.keys()],
      };
      const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(restored.tracks).toEqual(combined);
      restored.persistence.markCatalogChanged(9);
      expect(restored.persistence.flush(nextTracks, 9)).toBe(false);
      expect(data.get(SNAPSHOT_STAGE_KEY)).toBeUndefined();
      expect(
        [...data.keys()].filter(
          (key) =>
            key.startsWith(BASE_CHUNK_PREFIX) &&
            !key.startsWith(`${BASE_CHUNK_PREFIX}${encodeURIComponent(meta.generation)}.`),
        ),
      ).toEqual([]);
      const afterFailure = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(afterFailure.tracks).toEqual(combined);
      expect(afterFailure.cursor).toBe(2);
      afterFailure.persistence.markCatalogChanged(9);
      expect(afterFailure.persistence.flush(nextTracks, 9)).toBe(true);
      const retried = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(retried.tracks).toEqual(nextTracks);
      expect(retried.cursor).toBe(9);
      expect([...data.keys()].filter((key) => key.startsWith(BASE_CHUNK_PREFIX)).length).toBe(
        readStoredChunkedMeta(storage).baseChunks.length,
      );
    };
    runFailureCase((key, chunkWrites) => key.startsWith(BASE_CHUNK_PREFIX) && chunkWrites === 2);
    runFailureCase((key) => key === SNAPSHOT_META_KEY);
  });

  it("recovers every crash point across staged base saves, deltas, and compaction", () => {
    interface StorageOp {
      readonly kind: "set" | "remove";
      readonly key: string;
      readonly value?: string;
    }
    const applyOps = (initial: ReadonlyMap<string, string>, ops: ReadonlyArray<StorageOp>) => {
      const data = new Map(initial);
      for (const op of ops) {
        if (op.kind === "set") data.set(op.key, op.value ?? "");
        else data.delete(op.key);
      }
      return makeStorage(Object.fromEntries(data));
    };
    const captureOps = (
      initial: ReadonlyMap<string, string>,
      run: (persistence: CatalogPersistence) => void,
    ): Array<StorageOp> => {
      const data = new Map(initial);
      const ops: Array<StorageOp> = [];
      const storage: GraceStorageHost = {
        getItem: (key) => data.get(key) ?? null,
        setItem: (key, value) => {
          ops.push({ kind: "set", key, value });
          data.set(key, value);
        },
        removeItem: (key) => {
          ops.push({ kind: "remove", key });
          data.delete(key);
        },
        listKeys: () => [...data.keys()],
      };
      const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      ops.length = 0;
      run(restored.persistence);
      return ops;
    };
    const expectStableRestore = (
      storage: GraceStorageHost,
      oldTracks: ReadonlyArray<Track>,
      oldCursor: number,
      newTracks: ReadonlyArray<Track>,
      newCursor: number,
    ): void => {
      const restored = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      if (restored.tracks.length === oldTracks.length && restored.cursor === oldCursor) {
        expect(restored.tracks).toEqual(oldTracks);
        expect(restored.cursor).toBe(oldCursor);
      } else {
        expect(restored.tracks).toEqual(newTracks);
        expect(restored.cursor).toBe(newCursor);
      }
      const again = CatalogPersistence.restore(storage, CATALOG_KEY, CURSOR_KEY, true);
      expect(again.tracks).toEqual(restored.tracks);
      expect(again.cursor).toBe(restored.cursor);
      expect(storage.getItem(SNAPSHOT_STAGE_KEY)).toBeNull();
    };

    const freshTracks = sortTracks(makeLargeTracks(2_500, "trk_fresh"));
    const freshOps = captureOps(new Map(), (persistence) => {
      persistence.markCatalogChanged(1, makeHint(freshTracks));
      expect(persistence.flush(freshTracks, 1)).toBe(true);
    });
    expect(freshOps.length).toBeGreaterThan(4);
    for (let index = 0; index <= freshOps.length; index += 1) {
      const crashed = applyOps(new Map(), freshOps.slice(0, index));
      expectStableRestore(crashed, [], 0, freshTracks, 1);
      expect(maxStorageValueChars(crashed)).toBeLessThanOrEqual(CATALOG_SNAPSHOT_MAX_CHUNK_CHARS);
    }

    const deltaContext = seedChunkedBaseStorage(2_500);
    const nextDelta = makeTrack("trk_crash_delta", { title: "Track zzz crash delta" });
    const deltaTracks = sortTracks([...deltaContext.combined, nextDelta]);
    const deltaOps = captureOps(new Map(deltaContext.storage.data), (persistence) => {
      persistence.markCatalogChanged(3, makeHint([nextDelta]));
      expect(persistence.flush(deltaTracks, 3)).toBe(true);
    });
    expect(deltaOps.some((op) => op.kind === "set" && op.key === MANIFEST_KEY)).toBe(true);
    expect(deltaOps.some((op) => op.kind === "set" && op.key === CURSOR_KEY)).toBe(true);
    for (let index = 0; index <= deltaOps.length; index += 1) {
      const crashed = applyOps(new Map(deltaContext.storage.data), deltaOps.slice(0, index));
      expectStableRestore(crashed, deltaContext.combined, 2, deltaTracks, 3);
    }

    const compactContext = seedChunkedBaseStorage(2_500);
    const compactTracks = sortTracks([
      ...compactContext.combined.filter((track) => track.id !== compactContext.deltaTrack.id),
      ...makeLargeTracks(1_200, "trk_compacted"),
    ]);
    const compactOps = captureOps(new Map(compactContext.storage.data), (persistence) => {
      persistence.markCatalogChanged(5);
      expect(persistence.flush(compactTracks, 5)).toBe(true);
    });
    expect(compactOps.some((op) => op.kind === "set" && op.key === SNAPSHOT_META_KEY)).toBe(true);
    expect(compactOps.some((op) => op.kind === "set" && op.key === CURSOR_KEY)).toBe(true);
    for (let index = 0; index <= compactOps.length; index += 1) {
      const crashed = applyOps(new Map(compactContext.storage.data), compactOps.slice(0, index));
      expectStableRestore(crashed, compactContext.combined, 2, compactTracks, 5);
      expect(maxStorageValueChars(crashed)).toBeLessThanOrEqual(CATALOG_SNAPSHOT_MAX_CHUNK_CHARS);
    }
    const compactedStorage = applyOps(new Map(compactContext.storage.data), compactOps.slice());
    const compactedMeta = readStoredChunkedMeta(compactedStorage);
    expect(
      [...compactedStorage.data.keys()].filter((key) => key.startsWith(BASE_CHUNK_PREFIX)),
    ).toHaveLength(compactedMeta.baseChunks.length);
  });
});

// @effect-diagnostics globalFetch:off globalTimers:off cryptoRandomUUID:off globalDate:off globalRandom:off -- Cache Storage holds the shared catalog and cursor together, never user data.
import {
  isSyncCursor,
  parseLibraryStats,
  parseSyncDeltaResponse,
  scopedStorageKey,
  type EnvironmentId,
} from "@grace/client-runtime";
import * as Predicate from "effect/Predicate";
import {
  isNonEmptyString,
  type LibraryStats,
  type SyncDeltaResponse,
  type Track,
  type TrackId,
} from "@grace/contracts";
import {
  getAuthHeaders,
  getAuthHeadersForEnv,
  getFetchForEnv,
  resolveEnvApiUrl,
  resolveRemoteApiUrl,
} from "./webAuth.ts";

const storage = "grace-catalog-v1";
const key = "/.grace/catalog";
const deltaLogKey = "/.grace/catalog.delta";
const DELTA_LOG_VERSION = 1;
const MAX_DELTA_COUNT = 64;
const MAX_DELTA_ITEMS = 256;
const MAX_DELTA_BYTES = 256_000;
const CURSOR_STORAGE_KEY = "grace.catalogCursor.v1";
const CURSOR_META_STORAGE_KEY = "grace.catalogCursorMeta.v1";
const IDB_NAME = "grace-catalog-meta-v1";
const IDB_STORE = "meta";
const IDB_CURSOR_KEY = "cursor";

interface CatalogStorageKeys {
  readonly cacheKey: string;
  readonly deltaLogKey: string;
  readonly cursorStorageKey: string;
  readonly cursorMetaStorageKey: string;
  readonly idbCursorKey: string;
}

const storageKeysFor = (envId?: EnvironmentId, isPrimary = true): CatalogStorageKeys => {
  if (envId && !isPrimary) {
    const encoded = encodeURIComponent(envId);
    return {
      cacheKey: `/.grace/catalog/${encoded}`,
      deltaLogKey: `/.grace/catalog/${encoded}.delta`,
      cursorStorageKey: scopedStorageKey(envId, "catalogCursor.v1"),
      cursorMetaStorageKey: scopedStorageKey(envId, "catalogCursorMeta.v1"),
      idbCursorKey: `cursor:${encoded}`,
    };
  }
  return {
    cacheKey: key,
    deltaLogKey,
    cursorStorageKey: CURSOR_STORAGE_KEY,
    cursorMetaStorageKey: CURSOR_META_STORAGE_KEY,
    idbCursorKey: IDB_CURSOR_KEY,
  };
};

export interface CatalogOptions {
  readonly envId?: EnvironmentId;
  readonly isPrimary?: boolean;
  readonly getAuthHeaders?: () => Record<string, string>;
  readonly resolveApiUrl?: (path: string) => string;
  readonly getFetch?: () => typeof globalThis.fetch;
}

interface PersistedCursorRecord {
  readonly cursor: number;
  readonly snapshotGeneration?: string;
}

interface PersistedCatalogSnapshot extends SyncDeltaResponse {
  readonly snapshotGeneration?: string;
}

interface PersistedDelta {
  readonly cursor: number;
  readonly upsertedTracks: ReadonlyArray<Track>;
  readonly removedTrackIds: ReadonlyArray<TrackId>;
}

interface PersistedDeltaLog {
  readonly version: typeof DELTA_LOG_VERSION;
  readonly generation: string;
  readonly deltas: ReadonlyArray<PersistedDelta>;
}

interface ParsedDeltaLog {
  readonly deltas: PersistedDelta[];
  readonly itemCount: number;
  readonly byteCount: number;
}

let generationCounter = 0;
const createSnapshotGeneration = (): string => {
  generationCounter += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${generationCounter}-${Math.random().toString(36).slice(2)}`;
};

const utf8ByteLength = (value: string): number => {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(value).byteLength;
  }
  return value.length;
};

const jsonByteLength = (value: unknown): number => utf8ByteLength(JSON.stringify(value));

const cursorGenerationFor = (baseGeneration: string | null, deltaCount: number): string | null => {
  if (baseGeneration === null) return null;
  return deltaCount === 0 ? baseGeneration : `${baseGeneration}:${deltaCount}`;
};

const parsePersistedDeltaLog = (
  raw: unknown,
  baseGeneration: string,
  baseCursor: number,
): ParsedDeltaLog | null => {
  if (
    !Predicate.isObject(raw) ||
    raw.version !== DELTA_LOG_VERSION ||
    raw.generation !== baseGeneration ||
    !Array.isArray(raw.deltas) ||
    raw.deltas.length > MAX_DELTA_COUNT
  ) {
    return null;
  }
  const deltas: PersistedDelta[] = [];
  let previousCursor = baseCursor;
  let itemCount = 0;
  let byteCount = 0;
  for (const entry of raw.deltas) {
    if (!Predicate.isObject(entry)) return null;
    let parsed: SyncDeltaResponse;
    try {
      parsed = parseSyncDeltaResponse({
        fromCursor: previousCursor,
        cursor: entry.cursor,
        hasMore: false,
        upsertedTracks: entry.upsertedTracks,
        removedTrackIds: entry.removedTrackIds,
      });
    } catch {
      return null;
    }
    if (parsed.cursor <= previousCursor) return null;
    const delta: PersistedDelta = {
      cursor: parsed.cursor,
      upsertedTracks: parsed.upsertedTracks,
      removedTrackIds: parsed.removedTrackIds,
    };
    itemCount += delta.upsertedTracks.length + delta.removedTrackIds.length;
    if (itemCount > MAX_DELTA_ITEMS) return null;
    byteCount += jsonByteLength(delta);
    if (byteCount > MAX_DELTA_BYTES) return null;
    deltas.push(delta);
    previousCursor = parsed.cursor;
  }
  return { deltas, itemCount, byteCount };
};

const parsePersistedCursorRecord = (raw: unknown): PersistedCursorRecord | null => {
  if (isSyncCursor(raw)) {
    return { cursor: raw };
  }
  if (
    Predicate.isObject(raw) &&
    isSyncCursor(raw.cursor) &&
    (raw.snapshotGeneration === undefined || isNonEmptyString(raw.snapshotGeneration))
  ) {
    return raw.snapshotGeneration !== undefined
      ? { cursor: raw.cursor, snapshotGeneration: raw.snapshotGeneration }
      : { cursor: raw.cursor };
  }
  return null;
};

const readLocalStorageCursorRecord = (keys: CatalogStorageKeys): PersistedCursorRecord | null => {
  try {
    if (typeof localStorage === "undefined") return null;
    const rawMeta = localStorage.getItem(keys.cursorMetaStorageKey);
    if (rawMeta !== null) {
      const parsed = parsePersistedCursorRecord(JSON.parse(rawMeta) as unknown);
      if (parsed !== null) return parsed;
    }
    const raw = localStorage.getItem(keys.cursorStorageKey);
    if (raw === null) return null;
    const parsed = Number(raw);
    return isSyncCursor(parsed) ? { cursor: parsed } : null;
  } catch {
    return null;
  }
};

const writeLocalStorageCursorRecord = (
  keys: CatalogStorageKeys,
  cursor: number,
  snapshotGeneration: string | null,
): void => {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(keys.cursorStorageKey, String(cursor));
    localStorage.setItem(
      keys.cursorMetaStorageKey,
      JSON.stringify({
        cursor,
        ...(snapshotGeneration !== null ? { snapshotGeneration } : {}),
      }),
    );
  } catch {
    // Storage can be disabled in private browsing.
  }
};

const openMetaDb = (): Promise<IDBDatabase | null> => {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(IDB_NAME, 1);
      request.addEventListener(
        "upgradeneeded",
        () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE);
          }
        },
        { once: true },
      );
      request.addEventListener("success", () => resolve(request.result), { once: true });
      request.addEventListener("error", () => resolve(null), { once: true });
      request.addEventListener("blocked", () => resolve(null), { once: true });
    } catch {
      resolve(null);
    }
  });
};

const readIdbCursorRecord = async (
  idbKey = IDB_CURSOR_KEY,
): Promise<PersistedCursorRecord | null> => {
  const db = await openMetaDb();
  if (db === null) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(idbKey);
      req.addEventListener(
        "success",
        () => {
          resolve(parsePersistedCursorRecord(req.result as unknown));
        },
        { once: true },
      );
      req.addEventListener("error", () => resolve(null), { once: true });
      tx.addEventListener("complete", () => db.close(), { once: true });
      tx.addEventListener(
        "abort",
        () => {
          db.close();
          resolve(null);
        },
        { once: true },
      );
    } catch {
      db.close();
      resolve(null);
    }
  });
};

const writeIdbCursorRecord = async (
  cursor: number,
  snapshotGeneration: string | null,
  idbKey = IDB_CURSOR_KEY,
): Promise<void> => {
  const db = await openMetaDb();
  if (db === null) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const value: PersistedCursorRecord =
        snapshotGeneration !== null ? { cursor, snapshotGeneration } : { cursor };
      tx.objectStore(IDB_STORE).put(value, idbKey);
      tx.addEventListener(
        "complete",
        () => {
          db.close();
          resolve();
        },
        { once: true },
      );
      tx.addEventListener(
        "error",
        () => {
          db.close();
          resolve();
        },
        { once: true },
      );
      tx.addEventListener(
        "abort",
        () => {
          db.close();
          resolve();
        },
        { once: true },
      );
    } catch {
      db.close();
      resolve();
    }
  });
};

const trackCollator = new Intl.Collator(undefined, { usage: "sort" });

function order(a: Track, b: Track) {
  return (
    trackCollator.compare(a.artist, b.artist) ||
    trackCollator.compare(a.album, b.album) ||
    (a.discNumber ?? 0) - (b.discNumber ?? 0) ||
    (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
    trackCollator.compare(a.title, b.title)
  );
}

type TrackComparator = (a: Track, b: Track) => number;

function lowerBound(sorted: ReadonlyArray<Track>, target: Track, compare: TrackComparator): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compare(sorted[mid]!, target) < 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

function upperBound(sorted: ReadonlyArray<Track>, target: Track, compare: TrackComparator): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compare(sorted[mid]!, target) <= 0) low = mid + 1;
    else high = mid;
  }
  return low;
}

function findTrackIndex(
  sorted: ReadonlyArray<Track>,
  target: Track,
  compare: TrackComparator,
): number {
  let index = lowerBound(sorted, target, compare);
  while (index < sorted.length && compare(sorted[index]!, target) === 0) {
    if (sorted[index]!.id === target.id) return index;
    index += 1;
  }
  return -1;
}

export class Catalog {
  private static readonly PERSIST_DEBOUNCE_MS = 250;
  private cursor = 0;
  private snapshotGeneration: string | null = null;
  private persistedBaseGeneration: string | null = null;
  private persistedBaseCursor = 0;
  private deltaLog: PersistedDelta[] = [];
  private deltaItems = 0;
  private deltaBytes = 0;
  private needsCompaction = false;
  private snapshotDirty = false;
  private tracks = new Map<TrackId, Track>();
  private readonly trackSequences = new Map<TrackId, number>();
  private nextTrackSequence = 0;
  private sortedTracks: Track[] = [];
  private pendingDeferredUpserts = new Map<TrackId, Track>();
  private pendingDeferredRemovals = new Set<TrackId>();
  private deferredCursor = 0;
  private pending = Promise.resolve();
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly publish: (tracks: Track[], stats: LibraryStats | null) => void;
  private envId: EnvironmentId | undefined;
  private isPrimary: boolean;
  private storageKeys: CatalogStorageKeys;
  private readonly getAuthHeadersFn: (() => Record<string, string>) | undefined;
  private readonly resolveApiUrlFn: ((path: string) => string) | undefined;
  private readonly getFetchFn: (() => typeof globalThis.fetch) | undefined;

  constructor(
    publish: (tracks: Track[], stats: LibraryStats | null) => void,
    options?: CatalogOptions,
  ) {
    this.publish = publish;
    this.envId = options?.envId;
    this.isPrimary = options?.isPrimary ?? true;
    this.storageKeys = storageKeysFor(this.envId, this.isPrimary);
    this.getAuthHeadersFn = options?.getAuthHeaders;
    this.resolveApiUrlFn = options?.resolveApiUrl;
    this.getFetchFn = options?.getFetch;
  }

  rebindEnvId(nextEnvId: EnvironmentId, isPrimary: boolean): void {
    this.envId = nextEnvId;
    this.isPrimary = isPrimary;
    this.storageKeys = storageKeysFor(nextEnvId, isPrimary);
    this.persistedBaseGeneration = null;
    this.persistedBaseCursor = 0;
    this.deltaLog = [];
    this.deltaItems = 0;
    this.deltaBytes = 0;
    this.needsCompaction = true;
    if (this.sortedTracks.length > 0) {
      this.snapshotGeneration = createSnapshotGeneration();
      this.snapshotDirty = true;
      this.schedulePersist();
    } else {
      this.clearPersistTimer();
      this.snapshotGeneration = null;
      this.snapshotDirty = false;
    }
  }

  private resolveAuthHeaders(): Record<string, string> {
    if (this.getAuthHeadersFn) return this.getAuthHeadersFn();
    if (this.envId) return getAuthHeadersForEnv(this.envId);
    return getAuthHeaders();
  }

  private resolveApi(path: string): string {
    if (this.resolveApiUrlFn) return this.resolveApiUrlFn(path);
    if (this.envId) return resolveEnvApiUrl(this.envId, path);
    return resolveRemoteApiUrl(path);
  }
  private resolveFetch(): typeof globalThis.fetch {
    if (this.getFetchFn) return this.getFetchFn();
    if (this.envId) return getFetchForEnv(this.envId);
    return globalThis.fetch;
  }
  private clearPersistTimer(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
  }
  private schedulePersist(): void {
    this.clearPersistTimer();
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.flushPersist();
    }, Catalog.PERSIST_DEBOUNCE_MS);
  }
  private compareTracks(a: Track, b: Track): number {
    const orderDiff = order(a, b);
    if (orderDiff !== 0) return orderDiff;
    return (this.trackSequences.get(a.id) ?? 0) - (this.trackSequences.get(b.id) ?? 0);
  }
  private rebuildTrackSequences(): void {
    this.trackSequences.clear();
    this.nextTrackSequence = 0;
    for (const id of this.tracks.keys()) {
      this.trackSequences.set(id, this.nextTrackSequence);
      this.nextTrackSequence += 1;
    }
  }
  getCursor(): number {
    return this.cursor;
  }
  ready(): Promise<void> {
    return this.pending;
  }
  restore(): Promise<void> {
    this.pending = this.pending.then(async () => {
      try {
        const keys = this.storageKeys;
        const cache = await caches.open(storage);
        const [saved, deltaSaved, lsRecord, idbRecord] = await Promise.all([
          cache.match(keys.cacheKey),
          cache.match(keys.deltaLogKey),
          Promise.resolve(readLocalStorageCursorRecord(keys)),
          readIdbCursorRecord(keys.idbCursorKey),
        ]);
        if (!saved) return;
        const rawSnapshot = (await saved.json()) as PersistedCatalogSnapshot;
        const snapshot = parseSyncDeltaResponse(rawSnapshot) as PersistedCatalogSnapshot;
        const snapshotGen = isNonEmptyString(rawSnapshot.snapshotGeneration)
          ? rawSnapshot.snapshotGeneration
          : undefined;
        let parsedDeltaLog: ParsedDeltaLog | null = null;
        if (snapshotGen !== undefined && deltaSaved) {
          try {
            parsedDeltaLog = parsePersistedDeltaLog(
              (await deltaSaved.json()) as unknown,
              snapshotGen,
              snapshot.cursor,
            );
          } catch {
            parsedDeltaLog = null;
          }
        }
        const deltas = parsedDeltaLog?.deltas ?? [];
        const tracks = new Map<TrackId, Track>(
          snapshot.upsertedTracks.map((track) => [track.id, track]),
        );
        let restoredCursor = snapshot.cursor;
        for (const delta of deltas) {
          for (const id of delta.removedTrackIds) tracks.delete(id);
          for (const track of delta.upsertedTracks) tracks.set(track.id, track);
          restoredCursor = Math.max(restoredCursor, delta.cursor);
        }
        const expectedCursorGeneration =
          snapshotGen === undefined ? undefined : cursorGenerationFor(snapshotGen, deltas.length);
        const lsCursor =
          lsRecord !== null && lsRecord.snapshotGeneration === expectedCursorGeneration
            ? lsRecord.cursor
            : null;
        const idbCursor =
          idbRecord !== null && idbRecord.snapshotGeneration === expectedCursorGeneration
            ? idbRecord.cursor
            : null;
        this.clearPersistTimer();
        this.clearPendingDeferred();
        this.tracks = tracks;
        this.rebuildTrackSequences();
        this.sortedTracks = [...tracks.values()].sort(order);
        this.snapshotGeneration = snapshotGen ?? null;
        this.persistedBaseGeneration = snapshotGen ?? null;
        this.persistedBaseCursor = snapshot.cursor;
        this.deltaLog = deltas;
        this.deltaItems = parsedDeltaLog?.itemCount ?? 0;
        this.deltaBytes = parsedDeltaLog?.byteCount ?? 0;
        this.needsCompaction = false;
        this.snapshotDirty = false;
        this.cursor = Math.max(restoredCursor, lsCursor ?? 0, idbCursor ?? 0);
        this.publish(this.sortedTracks, null);
      } catch {
        // Private browsing may disable Cache Storage.
      }
    });
    return this.pending;
  }
  refresh() {
    const job = this.pending.then(() => this.update());
    this.pending = job.catch(() => undefined);
    return job;
  }
  flushPersist(): Promise<boolean> {
    this.clearPersistTimer();
    const job = this.pending.then(() => this.flushPersistBody());
    this.pending = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }
  advanceCursor(cursor: number): Promise<void> {
    const job = this.pending.then(async () => {
      if (cursor <= this.cursor) return;
      this.cursor = cursor;
      if (this.snapshotDirty || this.hasPendingDeferred()) return;
      await this.persistCursor(this.cursor, this.cursorGeneration());
    });
    this.pending = job.catch(() => undefined);
    return job;
  }
  resetCursor(): Promise<void> {
    this.clearPersistTimer();
    const job = this.pending.then(async () => {
      this.clearPersistTimer();
      this.clearPendingDeferred();
      this.cursor = 0;
      this.snapshotGeneration = null;
      this.persistedBaseGeneration = null;
      this.persistedBaseCursor = 0;
      this.deltaLog = [];
      this.deltaItems = 0;
      this.deltaBytes = 0;
      this.needsCompaction = false;
      this.snapshotDirty = false;
      this.tracks.clear();
      this.trackSequences.clear();
      this.nextTrackSequence = 0;
      this.sortedTracks = [];
      this.publish([], null);
      try {
        const cache = await caches.open(storage);
        await Promise.allSettled([
          cache.delete(this.storageKeys.cacheKey),
          cache.delete(this.storageKeys.deltaLogKey),
        ]);
      } catch {
        // Cache Storage is unavailable; there is no persisted snapshot to clear.
      }
      await this.persistCursor(0, null);
    });
    this.pending = job.catch(() => undefined);
    return job;
  }
  private hasPendingDeferred(): boolean {
    return (
      this.pendingDeferredUpserts.size > 0 ||
      this.pendingDeferredRemovals.size > 0 ||
      this.deferredCursor > this.cursor
    );
  }
  private clearPendingDeferred(): void {
    this.pendingDeferredUpserts.clear();
    this.pendingDeferredRemovals.clear();
    this.deferredCursor = 0;
  }
  private stageDeferredDelta(
    upserted: ReadonlyArray<Track>,
    removedIds: ReadonlyArray<TrackId>,
    cursor: number,
  ): void {
    this.deferredCursor = Math.max(this.deferredCursor, cursor);
    for (const id of removedIds) {
      this.pendingDeferredUpserts.delete(id);
      this.pendingDeferredRemovals.add(id);
    }
    for (const track of upserted) {
      this.pendingDeferredRemovals.delete(track.id);
      this.pendingDeferredUpserts.set(track.id, track);
    }
  }
  private applyBatchBody(
    upserted: ReadonlyArray<Track>,
    removedIds: ReadonlyArray<TrackId>,
    cursor: number,
    options?: { readonly deferPersist?: boolean },
  ): void {
    this.cursor = Math.max(this.cursor, cursor);
    if (upserted.length === 0 && removedIds.length === 0) return;
    const compare: TrackComparator = (a, b) => this.compareTracks(a, b);
    const changedCount = upserted.length + removedIds.length;
    if (changedCount <= 32) {
      const sorted = this.sortedTracks.slice();
      for (const id of removedIds) {
        const existing = this.tracks.get(id);
        if (existing === undefined) continue;
        const index = findTrackIndex(sorted, existing, compare);
        this.tracks.delete(id);
        this.trackSequences.delete(id);
        if (index >= 0) sorted.splice(index, 1);
      }
      for (const track of upserted) {
        const existing = this.tracks.get(track.id);
        if (existing !== undefined) {
          if (order(existing, track) === 0) {
            const index = findTrackIndex(sorted, existing, compare);
            if (index >= 0) {
              sorted[index] = track;
              this.tracks.set(track.id, track);
              continue;
            }
          }
          const index = findTrackIndex(sorted, existing, compare);
          if (index >= 0) sorted.splice(index, 1);
        } else {
          this.trackSequences.set(track.id, this.nextTrackSequence);
          this.nextTrackSequence += 1;
        }
        this.tracks.set(track.id, track);
        sorted.splice(upperBound(sorted, track, compare), 0, track);
      }
      this.sortedTracks = sorted;
      this.appendDeltaOrCompact(upserted, removedIds);
      this.publish(sorted, null);
    } else {
      const removedSet = new Set(removedIds);
      const upsertedById = new Map<TrackId, Track>();
      for (const track of upserted) upsertedById.set(track.id, track);
      for (const id of removedIds) {
        this.tracks.delete(id);
        this.trackSequences.delete(id);
      }
      for (const track of upsertedById.values()) {
        if (!this.tracks.has(track.id)) {
          this.trackSequences.set(track.id, this.nextTrackSequence);
          this.nextTrackSequence += 1;
        }
        this.tracks.set(track.id, track);
      }
      const retained = this.sortedTracks.filter(
        (track) => !removedSet.has(track.id) && !upsertedById.has(track.id),
      );
      const additions = [...upsertedById.values()].sort(compare);
      const merged = new Array<Track>(retained.length + additions.length);
      let retainedIndex = 0;
      let additionIndex = 0;
      let outputIndex = 0;
      while (retainedIndex < retained.length && additionIndex < additions.length) {
        if (compare(retained[retainedIndex]!, additions[additionIndex]!) <= 0) {
          merged[outputIndex] = retained[retainedIndex]!;
          retainedIndex += 1;
        } else {
          merged[outputIndex] = additions[additionIndex]!;
          additionIndex += 1;
        }
        outputIndex += 1;
      }
      while (retainedIndex < retained.length) {
        merged[outputIndex] = retained[retainedIndex]!;
        retainedIndex += 1;
        outputIndex += 1;
      }
      while (additionIndex < additions.length) {
        merged[outputIndex] = additions[additionIndex]!;
        additionIndex += 1;
        outputIndex += 1;
      }
      this.sortedTracks = merged;
      this.appendDeltaOrCompact(upserted, removedIds);
      this.publish(merged, null);
    }
    if (!options?.deferPersist) this.schedulePersist();
  }
  applyDelta(
    upserted: ReadonlyArray<Track>,
    removedIds: ReadonlyArray<TrackId>,
    cursor: number,
    options?: { readonly deferPersist?: boolean; readonly deferPublish?: boolean },
  ): Promise<void> {
    const job = this.pending.then(async () => {
      if (options?.deferPublish) {
        const tracksChanged = upserted.length > 0 || removedIds.length > 0;
        const maxCursor = Math.max(this.cursor, this.deferredCursor);
        if (!tracksChanged && cursor <= maxCursor) return;
        this.stageDeferredDelta(upserted, removedIds, cursor);
        return;
      }

      let effectiveUpserted = upserted;
      let effectiveRemovedIds = removedIds;
      let effectiveCursor = cursor;
      if (this.hasPendingDeferred()) {
        effectiveCursor = Math.max(cursor, this.deferredCursor);
        if (upserted.length > 0 || removedIds.length > 0) {
          this.stageDeferredDelta(upserted, removedIds, effectiveCursor);
        }
        effectiveUpserted =
          this.pendingDeferredUpserts.size > 0 ? [...this.pendingDeferredUpserts.values()] : [];
        effectiveRemovedIds =
          this.pendingDeferredRemovals.size > 0 ? [...this.pendingDeferredRemovals] : [];
        this.clearPendingDeferred();
      }

      const tracksChanged = effectiveUpserted.length > 0 || effectiveRemovedIds.length > 0;
      const cursorChanged = effectiveCursor > this.cursor;
      if (!tracksChanged && !cursorChanged) return;
      this.cursor = Math.max(this.cursor, effectiveCursor);
      if (!tracksChanged) {
        if (!this.snapshotDirty) {
          await this.persistCursor(this.cursor, this.cursorGeneration());
        }
        return;
      }
      this.applyBatchBody(effectiveUpserted, effectiveRemovedIds, this.cursor, options);
    });
    this.pending = job.catch(() => undefined);
    return job;
  }
  private async update() {
    if (document.hidden) return;
    const authHeaders = this.resolveAuthHeaders();
    const fetchFn = this.resolveFetch();
    const init = Object.keys(authHeaders).length > 0 ? { headers: authHeaders } : undefined;
    const res =
      init !== undefined
        ? await fetchFn(this.resolveApi("/api/stats"), init)
        : await fetchFn(this.resolveApi("/api/stats"));
    if (!res.ok) throw new Error(res.status === 401 ? "Unauthorized" : "Library unavailable");
    const stats = parseLibraryStats(await res.json());
    const reset =
      stats.syncCursor < this.cursor ||
      (stats.syncCursor === this.cursor && stats.trackCount !== this.tracks.size);
    let cursor = reset ? 0 : this.cursor;
    const isColdOrReset = cursor === 0;
    const tracks = reset ? new Map<TrackId, Track>() : new Map(this.tracks);
    let tracksChanged = reset;
    while (cursor < stats.syncCursor) {
      if (document.hidden) return;
      const pageLimit = isColdOrReset || stats.syncCursor - cursor > 200 ? 1000 : 200;
      const syncUrl = this.resolveApi(`/api/sync?cursor=${cursor}&limit=${pageLimit}`);
      const response = init !== undefined ? await fetchFn(syncUrl, init) : await fetchFn(syncUrl);
      if (!response.ok)
        throw new Error(response.status === 401 ? "Unauthorized" : "Catalog unavailable");
      const page = parseSyncDeltaResponse(await response.json());
      if (
        page.fromCursor !== cursor ||
        page.cursor < cursor ||
        (page.hasMore && page.cursor === cursor)
      )
        throw new Error("Invalid catalog cursor");
      if (page.removedTrackIds.length > 0 || page.upsertedTracks.length > 0) {
        tracksChanged = true;
      }
      for (const id of page.removedTrackIds) tracks.delete(id);
      for (const track of page.upsertedTracks) tracks.set(track.id, track);
      cursor = page.cursor;
      if (!page.hasMore) {
        cursor = Math.max(cursor, page.serverMaxCursor ?? stats.syncCursor);
        break;
      }
    }
    const cursorChanged = cursor !== this.cursor;
    this.clearPendingDeferred();
    this.cursor = cursor;
    if (tracksChanged) {
      this.tracks = tracks;
      this.rebuildTrackSequences();
      const sorted = [...tracks.values()].sort(order);
      this.sortedTracks = sorted;
      this.planFullSnapshot();
      this.publish(sorted, stats);
      await this.flushPersistBody();
    } else {
      this.publish(this.sortedTracks, stats);
      if (this.snapshotDirty) {
        await this.flushPersistBody();
      } else if (cursorChanged) {
        await this.persistCursor(cursor, this.cursorGeneration());
      }
    }
  }
  private cursorGeneration(): string | null {
    return cursorGenerationFor(this.persistedBaseGeneration, this.deltaLog.length);
  }
  private planFullSnapshot(): void {
    this.snapshotGeneration = createSnapshotGeneration();
    this.deltaLog = [];
    this.deltaItems = 0;
    this.deltaBytes = 0;
    this.needsCompaction = true;
    this.snapshotDirty = true;
  }
  private appendDeltaOrCompact(
    upserted: ReadonlyArray<Track>,
    removedIds: ReadonlyArray<TrackId>,
  ): void {
    const baseGeneration = this.persistedBaseGeneration;
    if (baseGeneration === null || this.needsCompaction) {
      this.planFullSnapshot();
      return;
    }
    const delta: PersistedDelta = {
      cursor: this.cursor,
      upsertedTracks: [...upserted],
      removedTrackIds: [...removedIds],
    };
    const lastCursor =
      this.deltaLog.length > 0
        ? this.deltaLog[this.deltaLog.length - 1]!.cursor
        : this.persistedBaseCursor;
    const nextCount = this.deltaLog.length + 1;
    const nextItems = this.deltaItems + upserted.length + removedIds.length;
    if (delta.cursor <= lastCursor || nextCount > MAX_DELTA_COUNT || nextItems > MAX_DELTA_ITEMS) {
      this.planFullSnapshot();
      return;
    }
    const nextBytes = this.deltaBytes + jsonByteLength(delta);
    if (nextBytes > MAX_DELTA_BYTES) {
      this.planFullSnapshot();
      return;
    }
    this.deltaLog.push(delta);
    this.deltaItems = nextItems;
    this.deltaBytes = nextBytes;
    this.snapshotGeneration = baseGeneration;
    this.snapshotDirty = true;
  }
  private async persistCursor(cursor: number, snapshotGeneration: string | null) {
    writeLocalStorageCursorRecord(this.storageKeys, cursor, snapshotGeneration);
    await writeIdbCursorRecord(cursor, snapshotGeneration, this.storageKeys.idbCursorKey);
  }
  private async flushPersistBody(): Promise<boolean> {
    this.clearPersistTimer();
    if (this.hasPendingDeferred()) {
      const deferredUpserted =
        this.pendingDeferredUpserts.size > 0 ? [...this.pendingDeferredUpserts.values()] : [];
      const deferredRemovedIds =
        this.pendingDeferredRemovals.size > 0 ? [...this.pendingDeferredRemovals] : [];
      const deferredCursor = Math.max(this.cursor, this.deferredCursor);
      const deferredTracksChanged = deferredUpserted.length > 0 || deferredRemovedIds.length > 0;
      const deferredCursorChanged = deferredCursor > this.cursor;
      this.clearPendingDeferred();
      if (deferredTracksChanged) {
        this.applyBatchBody(deferredUpserted, deferredRemovedIds, deferredCursor, {
          deferPersist: true,
        });
      } else if (deferredCursorChanged) {
        this.cursor = deferredCursor;
        if (!this.snapshotDirty) {
          await this.persistCursor(this.cursor, this.cursorGeneration());
        }
      }
    }
    if (!this.snapshotDirty) {
      return true;
    }
    if (
      !this.needsCompaction &&
      this.persistedBaseGeneration !== null &&
      this.deltaLog.length > 0 &&
      this.deltaLog.length <= MAX_DELTA_COUNT &&
      this.deltaItems <= MAX_DELTA_ITEMS &&
      this.deltaBytes <= MAX_DELTA_BYTES
    ) {
      const baseGeneration = this.persistedBaseGeneration;
      const serialized = JSON.stringify({
        version: DELTA_LOG_VERSION,
        generation: baseGeneration,
        deltas: this.deltaLog,
      } satisfies PersistedDeltaLog);
      if (utf8ByteLength(serialized) <= MAX_DELTA_BYTES) {
        return this.persistDeltaLog(baseGeneration, serialized);
      }
      this.planFullSnapshot();
    }
    const targetGeneration = this.snapshotGeneration ?? createSnapshotGeneration();
    this.snapshotGeneration = targetGeneration;
    return this.persistSnapshot(this.sortedTracks, this.cursor, targetGeneration);
  }
  private async persistDeltaLog(baseGeneration: string, serialized: string): Promise<boolean> {
    try {
      const cache = await caches.open(storage);
      await cache.put(
        this.storageKeys.deltaLogKey,
        new Response(serialized, { headers: { "content-type": "application/json" } }),
      );
      this.snapshotGeneration = baseGeneration;
      this.snapshotDirty = false;
      await this.persistCursor(
        this.cursor,
        cursorGenerationFor(baseGeneration, this.deltaLog.length),
      );
      return true;
    } catch {
      this.snapshotDirty = true;
      // Keep the pending delta log for the next flush, and never advance the durable cursor
      // past changes that were not written to Cache Storage.
      return false;
    }
  }
  private async persistSnapshot(
    sorted: ReadonlyArray<Track>,
    cursor: number,
    generation: string,
  ): Promise<boolean> {
    try {
      const cache = await caches.open(storage);
      await cache.put(
        this.storageKeys.cacheKey,
        Response.json({
          fromCursor: 0,
          cursor,
          hasMore: false,
          removedTrackIds: [],
          upsertedTracks: sorted,
          snapshotGeneration: generation,
        }),
      );
      try {
        await cache.delete(this.storageKeys.deltaLogKey);
      } catch {
        // A stale delta log with an older generation is ignored on restore.
      }
      this.snapshotGeneration = generation;
      this.persistedBaseGeneration = generation;
      this.persistedBaseCursor = cursor;
      this.snapshotDirty = false;
      this.needsCompaction = false;
      this.deltaLog = [];
      this.deltaItems = 0;
      this.deltaBytes = 0;
      await this.persistCursor(cursor, generation);
      return true;
    } catch {
      this.snapshotDirty = true;
      this.needsCompaction = true;
      // Keep the live catalog when the browser denies persistence,
      // but never advance the durable cursor past an unpersisted snapshot.
      return false;
    }
  }
}

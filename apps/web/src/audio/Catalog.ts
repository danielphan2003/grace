// @effect-diagnostics globalFetch:off globalTimers:off cryptoRandomUUID:off globalDate:off globalRandom:off -- Cache Storage holds the shared catalog and cursor together, never user data.
import {
  isNonEmptyString,
  isRecord,
  isSyncCursor,
  parseLibraryStats,
  parseSyncDeltaResponse,
  scopedStorageKey,
  type EnvironmentId,
} from "@grace/client-runtime";
import type { LibraryStats, SyncDeltaResponse, Track, TrackId } from "@grace/contracts";
import {
  getAuthHeaders,
  getAuthHeadersForEnv,
  getFetchForEnv,
  resolveEnvApiUrl,
  resolveRemoteApiUrl,
} from "./webAuth.ts";

const storage = "grace-catalog-v1";
const key = "/.grace/catalog";
const CURSOR_STORAGE_KEY = "grace.catalogCursor.v1";
const CURSOR_META_STORAGE_KEY = "grace.catalogCursorMeta.v1";
const IDB_NAME = "grace-catalog-meta-v1";
const IDB_STORE = "meta";
const IDB_CURSOR_KEY = "cursor";

interface CatalogStorageKeys {
  readonly cacheKey: string;
  readonly cursorStorageKey: string;
  readonly cursorMetaStorageKey: string;
  readonly idbCursorKey: string;
}

const storageKeysFor = (envId?: EnvironmentId, isPrimary = true): CatalogStorageKeys => {
  if (envId && !isPrimary) {
    const encoded = encodeURIComponent(envId);
    return {
      cacheKey: `/.grace/catalog/${encoded}`,
      cursorStorageKey: scopedStorageKey(envId, "catalogCursor.v1"),
      cursorMetaStorageKey: scopedStorageKey(envId, "catalogCursorMeta.v1"),
      idbCursorKey: `cursor:${encoded}`,
    };
  }
  return {
    cacheKey: key,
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

let generationCounter = 0;
const createSnapshotGeneration = (): string => {
  generationCounter += 1;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${generationCounter}-${Math.random().toString(36).slice(2)}`;
};

const parsePersistedCursorRecord = (raw: unknown): PersistedCursorRecord | null => {
  if (isSyncCursor(raw)) {
    return { cursor: raw };
  }
  if (
    isRecord(raw) &&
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
  private snapshotDirty = false;
  private tracks = new Map<TrackId, Track>();
  private readonly trackSequences = new Map<TrackId, number>();
  private nextTrackSequence = 0;
  private sortedTracks: Track[] = [];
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
    if (this.sortedTracks.length > 0) {
      this.snapshotDirty = true;
      this.schedulePersist();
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
        const [saved, lsRecord, idbRecord] = await Promise.all([
          caches.open(storage).then((cache) => cache.match(keys.cacheKey)),
          Promise.resolve(readLocalStorageCursorRecord(keys)),
          readIdbCursorRecord(keys.idbCursorKey),
        ]);
        if (!saved) return;
        const snapshot = parseSyncDeltaResponse(await saved.json()) as PersistedCatalogSnapshot;
        const snapshotGen = isNonEmptyString(snapshot.snapshotGeneration)
          ? snapshot.snapshotGeneration
          : undefined;
        const lsCursor =
          lsRecord !== null && lsRecord.snapshotGeneration === snapshotGen ? lsRecord.cursor : null;
        const idbCursor =
          idbRecord !== null && idbRecord.snapshotGeneration === snapshotGen
            ? idbRecord.cursor
            : null;
        this.clearPersistTimer();
        this.tracks = new Map(snapshot.upsertedTracks.map((track) => [track.id, track]));
        this.rebuildTrackSequences();
        this.sortedTracks = [...this.tracks.values()].sort(order);
        this.snapshotGeneration = snapshotGen ?? null;
        this.snapshotDirty = false;
        this.cursor = Math.max(snapshot.cursor, lsCursor ?? 0, idbCursor ?? 0);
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
      if (this.snapshotDirty) return;
      await this.persistCursor(this.cursor, this.snapshotGeneration);
    });
    this.pending = job.catch(() => undefined);
    return job;
  }
  resetCursor(): Promise<void> {
    this.clearPersistTimer();
    const job = this.pending.then(async () => {
      this.clearPersistTimer();
      this.cursor = 0;
      this.snapshotGeneration = null;
      this.snapshotDirty = false;
      this.tracks.clear();
      this.trackSequences.clear();
      this.nextTrackSequence = 0;
      this.sortedTracks = [];
      this.publish([], null);
      const persisted = await this.persistSnapshot([], 0, createSnapshotGeneration());
      if (!persisted) {
        try {
          const cache = await caches.open(storage);
          await cache.delete(this.storageKeys.cacheKey);
        } catch {
          // Cache Storage is unavailable; there is no persisted snapshot to clear.
        }
        await this.persistCursor(0, null);
      }
    });
    this.pending = job.catch(() => undefined);
    return job;
  }
  applyDelta(
    upserted: ReadonlyArray<Track>,
    removedIds: ReadonlyArray<TrackId>,
    cursor: number,
    options?: { readonly deferPersist?: boolean },
  ): Promise<void> {
    const job = this.pending.then(async () => {
      const tracksChanged = upserted.length > 0 || removedIds.length > 0;
      const cursorChanged = cursor > this.cursor;
      if (!tracksChanged && !cursorChanged) return;
      this.cursor = Math.max(this.cursor, cursor);
      if (!tracksChanged) {
        if (!this.snapshotDirty) {
          await this.persistCursor(this.cursor, this.snapshotGeneration);
        }
        return;
      }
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
        this.snapshotDirty = true;
        this.snapshotGeneration = createSnapshotGeneration();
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
        this.snapshotDirty = true;
        this.snapshotGeneration = createSnapshotGeneration();
        this.publish(merged, null);
      }
      if (!options?.deferPersist) this.schedulePersist();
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
    const tracks = reset ? new Map<TrackId, Track>() : new Map(this.tracks);
    let tracksChanged = reset;
    while (cursor < stats.syncCursor) {
      if (document.hidden) return;
      const pageLimit = cursor === 0 ? 1000 : 200;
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
    this.cursor = cursor;
    if (tracksChanged) {
      this.tracks = tracks;
      this.rebuildTrackSequences();
      const sorted = [...tracks.values()].sort(order);
      this.sortedTracks = sorted;
      this.snapshotDirty = true;
      this.snapshotGeneration = createSnapshotGeneration();
      this.publish(sorted, stats);
      await this.flushPersistBody();
    } else {
      this.publish(this.sortedTracks, stats);
      if (this.snapshotDirty) {
        await this.flushPersistBody();
      } else if (cursorChanged) {
        await this.persistCursor(cursor, this.snapshotGeneration);
      }
    }
  }
  private async persistCursor(cursor: number, snapshotGeneration: string | null) {
    writeLocalStorageCursorRecord(this.storageKeys, cursor, snapshotGeneration);
    await writeIdbCursorRecord(cursor, snapshotGeneration, this.storageKeys.idbCursorKey);
  }
  private async flushPersistBody(): Promise<boolean> {
    this.clearPersistTimer();
    if (!this.snapshotDirty) {
      return true;
    }
    const targetGeneration = this.snapshotGeneration ?? createSnapshotGeneration();
    this.snapshotGeneration = targetGeneration;
    return this.persistSnapshot(this.sortedTracks, this.cursor, targetGeneration);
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
      this.snapshotGeneration = generation;
      this.snapshotDirty = false;
      await this.persistCursor(cursor, generation);
      return true;
    } catch {
      this.snapshotDirty = true;
      // Keep the live catalog when the browser denies persistence,
      // but never advance the durable cursor past an unpersisted snapshot.
      return false;
    }
  }
}

// @effect-diagnostics globalFetch:off globalTimers:off cryptoRandomUUID:off globalDate:off globalRandom:off -- Cache Storage holds the shared catalog and cursor together, never user data.
import type { LibraryStats, SyncDeltaResponse, Track, TrackId } from "@grace/contracts";

const storage = "grace-catalog-v1";
const key = "/.grace/catalog";
const CURSOR_STORAGE_KEY = "grace.catalogCursor.v1";
const CURSOR_META_STORAGE_KEY = "grace.catalogCursorMeta.v1";
const IDB_NAME = "grace-catalog-meta-v1";
const IDB_STORE = "meta";
const IDB_CURSOR_KEY = "cursor";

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

const AUDIO_CODECS = new Set(["flac", "opus", "aac", "mp3", "alac", "wav"]);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

export const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);

export const isSyncCursor = (value: unknown): value is number => isInt(value) && value >= 0;

export const audioRevisionOf = (track: Track): string =>
  `${track.audioUpdatedAtMs ?? track.updatedAtMs}:${track.sizeBytes}`;

export const parseTrack = (raw: unknown): Track => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.title) ||
    !isNonEmptyString(raw.artist) ||
    !isNonEmptyString(raw.album) ||
    !isSyncCursor(raw.durationMs) ||
    !isSyncCursor(raw.sizeBytes) ||
    typeof raw.codec !== "string" ||
    !AUDIO_CODECS.has(raw.codec) ||
    typeof raw.hasLyrics !== "boolean" ||
    !isInt(raw.updatedAtMs) ||
    (raw.audioUpdatedAtMs !== undefined && !isInt(raw.audioUpdatedAtMs))
  ) {
    throw new Error("Invalid track payload");
  }
  return raw as unknown as Track;
};

const parseLibraryStats = (raw: unknown): LibraryStats => {
  if (
    !isRecord(raw) ||
    !isInt(raw.trackCount) ||
    !isInt(raw.albumCount) ||
    !isInt(raw.artistCount) ||
    !isInt(raw.memoryCount) ||
    !isSyncCursor(raw.syncCursor)
  ) {
    throw new Error("Invalid library stats payload");
  }
  return raw as unknown as LibraryStats;
};

export const parseSyncDeltaResponse = (raw: unknown): SyncDeltaResponse => {
  if (
    !isRecord(raw) ||
    !isSyncCursor(raw.fromCursor) ||
    !isSyncCursor(raw.cursor) ||
    typeof raw.hasMore !== "boolean" ||
    !Array.isArray(raw.upsertedTracks) ||
    !Array.isArray(raw.removedTrackIds) ||
    !raw.removedTrackIds.every(isNonEmptyString) ||
    (raw.serverMaxCursor !== undefined && !isSyncCursor(raw.serverMaxCursor))
  ) {
    throw new Error("Invalid sync delta payload");
  }
  for (const track of raw.upsertedTracks) {
    parseTrack(track);
  }
  return raw as unknown as SyncDeltaResponse;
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

const readLocalStorageCursorRecord = (): PersistedCursorRecord | null => {
  try {
    if (typeof localStorage === "undefined") return null;
    const rawMeta = localStorage.getItem(CURSOR_META_STORAGE_KEY);
    if (rawMeta !== null) {
      const parsed = parsePersistedCursorRecord(JSON.parse(rawMeta) as unknown);
      if (parsed !== null) return parsed;
    }
    const raw = localStorage.getItem(CURSOR_STORAGE_KEY);
    if (raw === null) return null;
    const parsed = Number(raw);
    return isSyncCursor(parsed) ? { cursor: parsed } : null;
  } catch {
    return null;
  }
};

const writeLocalStorageCursorRecord = (cursor: number, snapshotGeneration: string | null): void => {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(CURSOR_STORAGE_KEY, String(cursor));
    localStorage.setItem(
      CURSOR_META_STORAGE_KEY,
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

const readIdbCursorRecord = async (): Promise<PersistedCursorRecord | null> => {
  const db = await openMetaDb();
  if (db === null) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(IDB_CURSOR_KEY);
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
): Promise<void> => {
  const db = await openMetaDb();
  if (db === null) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const value: PersistedCursorRecord =
        snapshotGeneration !== null ? { cursor, snapshotGeneration } : { cursor };
      tx.objectStore(IDB_STORE).put(value, IDB_CURSOR_KEY);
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

export class Catalog {
  private static readonly PERSIST_DEBOUNCE_MS = 250;
  private cursor = 0;
  private snapshotGeneration: string | null = null;
  private snapshotDirty = false;
  private tracks = new Map<TrackId, Track>();
  private sortedTracks: Track[] = [];
  private pending = Promise.resolve();
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly publish: (tracks: Track[], stats: LibraryStats | null) => void;
  constructor(publish: (tracks: Track[], stats: LibraryStats | null) => void) {
    this.publish = publish;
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
  getCursor(): number {
    return this.cursor;
  }
  ready(): Promise<void> {
    return this.pending;
  }
  restore(): Promise<void> {
    this.pending = this.pending.then(async () => {
      try {
        const [saved, lsRecord, idbRecord] = await Promise.all([
          caches.open(storage).then((cache) => cache.match(key)),
          Promise.resolve(readLocalStorageCursorRecord()),
          readIdbCursorRecord(),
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
  persistNow(): Promise<boolean> {
    return this.flushPersist();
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
    const job = this.pending.then(async () => {
      this.clearPersistTimer();
      this.cursor = 0;
      this.snapshotGeneration = null;
      this.snapshotDirty = false;
      this.tracks.clear();
      this.sortedTracks = [];
      this.publish([], null);
      const persisted = await this.persistSnapshot([], 0, createSnapshotGeneration());
      if (!persisted) {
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
      const tracks = new Map(this.tracks);
      for (const id of removedIds) tracks.delete(id);
      for (const track of upserted) tracks.set(track.id, track);
      const sorted = [...tracks.values()].sort(order);
      this.tracks = tracks;
      this.sortedTracks = sorted;
      this.snapshotDirty = true;
      this.snapshotGeneration = createSnapshotGeneration();
      this.publish(sorted, null);
      this.schedulePersist();
    });
    this.pending = job.catch(() => undefined);
    return job;
  }
  private async update() {
    if (document.hidden) return;
    const res = await fetch("/api/stats");
    if (!res.ok) throw new Error("Library unavailable");
    const stats = parseLibraryStats(await res.json());
    const reset =
      stats.syncCursor < this.cursor ||
      (stats.syncCursor === this.cursor && stats.trackCount !== this.tracks.size);
    let cursor = reset ? 0 : this.cursor;
    const tracks = reset ? new Map<TrackId, Track>() : new Map(this.tracks);
    let tracksChanged = reset;
    while (cursor < stats.syncCursor) {
      if (document.hidden) return;
      const response = await fetch(`/api/sync?cursor=${cursor}&limit=200`);
      if (!response.ok) throw new Error("Catalog unavailable");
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
      const sorted = [...tracks.values()].sort(order);
      this.tracks = tracks;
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
    writeLocalStorageCursorRecord(cursor, snapshotGeneration);
    await writeIdbCursorRecord(cursor, snapshotGeneration);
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
        key,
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

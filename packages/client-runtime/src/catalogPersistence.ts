// @effect-diagnostics globalDate:off -- catalog generations include a timestamp when crypto UUIDs are unavailable.
import type { Track, TrackId } from "@grace/contracts";
import type { GraceStorageHost } from "./host.ts";
import { isNonEmptyString, isRecord, isSyncCursor, parseTrack } from "./parsers.ts";
import { compareTrackTitles, parseCachedTracks } from "./storeSupport.ts";

const CATALOG_SNAPSHOT_META_VERSION = 1;
const CATALOG_CURSOR_META_VERSION = 1;
const CATALOG_DELTA_MANIFEST_VERSION = 2;
const CATALOG_DELTA_SEGMENT_VERSION = 2;
export const CATALOG_DELTA_MAX_COUNT = 4096;
const CATALOG_DELTA_MAX_ITEMS = 50_000;
const CATALOG_DELTA_MAX_BYTES = 8_000_000;
// Keeps every segment below the Android KV blob cache threshold (512K chars).
export const CATALOG_DELTA_MAX_SEGMENT_CHARS = 256_000;

export interface CatalogDeltaHint {
  readonly upsertedTracks: ReadonlyMap<TrackId, Track>;
  readonly removedTrackIds: ReadonlySet<TrackId>;
}

interface CatalogStorageKeys {
  readonly catalogKey: string;
  readonly cursorKey: string;
  readonly snapshotMetaKey: string;
  readonly cursorMetaKey: string;
  readonly deltaManifestKey: string;
}

export interface PersistedCatalogDelta {
  readonly cursor: number;
  readonly upsertedTracks: ReadonlyArray<Track>;
  readonly removedTrackIds: ReadonlyArray<TrackId>;
}

export interface PersistedCatalogDeltaSegmentRef {
  readonly index: number;
  readonly deltaCount: number;
  readonly itemCount: number;
  readonly byteCount: number;
}

interface PersistedCatalogDeltaManifest {
  readonly version: typeof CATALOG_DELTA_MANIFEST_VERSION;
  readonly generation: string;
  readonly segments: ReadonlyArray<PersistedCatalogDeltaSegmentRef>;
}

interface PersistedCatalogDeltaSegment {
  readonly version: typeof CATALOG_DELTA_SEGMENT_VERSION;
  readonly generation: string;
  readonly deltas: ReadonlyArray<PersistedCatalogDelta>;
}

interface PersistedCatalogSnapshotMeta {
  readonly version: typeof CATALOG_SNAPSHOT_META_VERSION;
  readonly generation: string;
  readonly cursor: number;
}

interface PersistedCatalogCursorMeta {
  readonly version: typeof CATALOG_CURSOR_META_VERSION;
  readonly cursor: number;
  readonly generation: string;
  readonly deltaCount: number;
}

interface PersistedCatalogState {
  readonly generation: string | null;
  readonly baseCursor: number;
  readonly segments: ReadonlyArray<PersistedCatalogDeltaSegmentRef>;
  readonly deltaCount: number;
  readonly itemCount: number;
  readonly byteCount: number;
  readonly lastDeltaCursor: number;
}

interface ParsedManifest {
  readonly segments: Array<PersistedCatalogDeltaSegmentRef>;
  readonly deltaCount: number;
  readonly itemCount: number;
  readonly byteCount: number;
}

interface ParsedDeltas {
  readonly deltas: Array<PersistedCatalogDelta>;
  readonly itemCount: number;
  readonly byteCount: number;
  readonly lastCursor: number;
}

interface RestoredCatalogData {
  readonly tracks: Array<Track>;
  readonly cursor: number;
  readonly state: PersistedCatalogState | null;
}

interface PendingCatalogDeltaDraft {
  cursor: number;
  readonly upsertedTracks: Map<TrackId, Track>;
  readonly removedTrackIds: Set<TrackId>;
}

export interface RestoredCatalogPersistence {
  readonly tracks: Array<Track>;
  readonly cursor: number;
  readonly persistence: CatalogPersistence;
}

let generationCounter = 0;

const createCatalogGeneration = (): string => {
  generationCounter += 1;
  return `${Date.now().toString(36)}-${generationCounter.toString(36)}`;
};

const textLength = (value: string): number => value.length;

const catalogStorageKeysFor = (catalogKey: string, cursorKey: string): CatalogStorageKeys => ({
  catalogKey,
  cursorKey,
  snapshotMetaKey: `${catalogKey}.meta`,
  cursorMetaKey: `${cursorKey}.meta`,
  deltaManifestKey: `${catalogKey}.delta`,
});

const deltaSegmentKeyFor = (keys: CatalogStorageKeys, generation: string, index: number): string =>
  `${keys.deltaManifestKey}.seg.${encodeURIComponent(generation)}.${index}`;

const safeGetItem = (storage: GraceStorageHost, key: string): string | null => {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
};

const safeSetItem = (storage: GraceStorageHost, key: string, value: string): boolean => {
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
};

const safeRemoveItem = (storage: GraceStorageHost, key: string): boolean => {
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
};

const readJsonValue = (storage: GraceStorageHost, key: string): unknown => {
  const raw = safeGetItem(storage, key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

const readLegacyCursor = (storage: GraceStorageHost, key: string): number => {
  const raw = safeGetItem(storage, key);
  if (raw === null) return 0;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
};

const parseSnapshotMeta = (raw: unknown): PersistedCatalogSnapshotMeta | null => {
  if (
    !isRecord(raw) ||
    raw.version !== CATALOG_SNAPSHOT_META_VERSION ||
    !isNonEmptyString(raw.generation) ||
    !isSyncCursor(raw.cursor)
  ) {
    return null;
  }
  return { version: CATALOG_SNAPSHOT_META_VERSION, generation: raw.generation, cursor: raw.cursor };
};

const parseCursorMeta = (raw: unknown): PersistedCatalogCursorMeta | null => {
  if (
    !isRecord(raw) ||
    raw.version !== CATALOG_CURSOR_META_VERSION ||
    !isSyncCursor(raw.cursor) ||
    !isNonEmptyString(raw.generation) ||
    typeof raw.deltaCount !== "number" ||
    !Number.isInteger(raw.deltaCount) ||
    raw.deltaCount < 0
  ) {
    return null;
  }
  return {
    version: CATALOG_CURSOR_META_VERSION,
    cursor: raw.cursor,
    generation: raw.generation,
    deltaCount: raw.deltaCount,
  };
};

const parsePersistedDeltaEntry = (
  entry: unknown,
  previousCursor: number,
): {
  readonly delta: PersistedCatalogDelta;
  readonly itemCount: number;
  readonly byteCount: number;
} | null => {
  if (!isRecord(entry)) return null;
  const cursor = entry.cursor;
  const rawUpserted = entry.upsertedTracks;
  const rawRemoved = entry.removedTrackIds;
  if (
    !isSyncCursor(cursor) ||
    cursor <= previousCursor ||
    !Array.isArray(rawUpserted) ||
    !Array.isArray(rawRemoved)
  ) {
    return null;
  }
  const upsertedTracks = new Array<Track>(rawUpserted.length);
  for (let index = 0; index < rawUpserted.length; index += 1) {
    try {
      upsertedTracks[index] = parseTrack(rawUpserted[index]);
    } catch {
      return null;
    }
  }
  const removedTrackIds = new Array<TrackId>(rawRemoved.length);
  for (let index = 0; index < rawRemoved.length; index += 1) {
    const id = rawRemoved[index];
    if (!isNonEmptyString(id)) return null;
    removedTrackIds[index] = id as TrackId;
  }
  const delta: PersistedCatalogDelta = { cursor, upsertedTracks, removedTrackIds };
  return {
    delta,
    itemCount: upsertedTracks.length + removedTrackIds.length,
    byteCount: textLength(JSON.stringify(delta)),
  };
};

const parsePersistedDeltaManifest = (
  raw: unknown,
  expectedGeneration: string,
): ParsedManifest | null => {
  if (
    !isRecord(raw) ||
    raw.version !== CATALOG_DELTA_MANIFEST_VERSION ||
    raw.generation !== expectedGeneration ||
    !Array.isArray(raw.segments) ||
    raw.segments.length > CATALOG_DELTA_MAX_COUNT
  ) {
    return null;
  }
  const segments: Array<PersistedCatalogDeltaSegmentRef> = [];
  let deltaCount = 0;
  let itemCount = 0;
  let byteCount = 0;
  for (let index = 0; index < raw.segments.length; index += 1) {
    const entry = raw.segments[index];
    if (!isRecord(entry) || entry.index !== index) return null;
    const segmentDeltaCount = entry.deltaCount;
    const segmentItemCount = entry.itemCount;
    const segmentByteCount = entry.byteCount;
    if (
      typeof segmentDeltaCount !== "number" ||
      !Number.isInteger(segmentDeltaCount) ||
      segmentDeltaCount <= 0 ||
      typeof segmentItemCount !== "number" ||
      !Number.isInteger(segmentItemCount) ||
      segmentItemCount < 0 ||
      typeof segmentByteCount !== "number" ||
      !Number.isInteger(segmentByteCount) ||
      segmentByteCount < 0
    ) {
      return null;
    }
    deltaCount += segmentDeltaCount;
    itemCount += segmentItemCount;
    byteCount += segmentByteCount;
    if (deltaCount > CATALOG_DELTA_MAX_COUNT) return null;
    if (itemCount > CATALOG_DELTA_MAX_ITEMS) return null;
    if (byteCount > CATALOG_DELTA_MAX_BYTES) return null;
    segments.push({
      index,
      deltaCount: segmentDeltaCount,
      itemCount: segmentItemCount,
      byteCount: segmentByteCount,
    });
  }
  return { segments, deltaCount, itemCount, byteCount };
};

const parsePersistedDeltaSegments = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  manifest: ParsedManifest,
  generation: string,
  baseCursor: number,
): ParsedDeltas | null => {
  const deltas: Array<PersistedCatalogDelta> = [];
  let previousCursor = baseCursor;
  let itemCount = 0;
  let byteCount = 0;
  let rawCharsRead = 0;
  for (const segmentRef of manifest.segments) {
    const rawSegment = safeGetItem(storage, deltaSegmentKeyFor(keys, generation, segmentRef.index));
    if (rawSegment === null) return null;
    rawCharsRead += textLength(rawSegment);
    if (rawCharsRead > CATALOG_DELTA_MAX_BYTES) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(rawSegment) as unknown;
    } catch {
      return null;
    }
    if (
      !isRecord(raw) ||
      raw.version !== CATALOG_DELTA_SEGMENT_VERSION ||
      raw.generation !== generation ||
      !Array.isArray(raw.deltas) ||
      raw.deltas.length !== segmentRef.deltaCount
    ) {
      return null;
    }
    let segmentItems = 0;
    for (const entry of raw.deltas) {
      const parsed = parsePersistedDeltaEntry(entry, previousCursor);
      if (parsed === null) return null;
      deltas.push(parsed.delta);
      previousCursor = parsed.delta.cursor;
      segmentItems += parsed.itemCount;
      itemCount += parsed.itemCount;
      byteCount += parsed.byteCount;
      if (deltas.length > CATALOG_DELTA_MAX_COUNT) return null;
      if (itemCount > CATALOG_DELTA_MAX_ITEMS) return null;
      if (byteCount > CATALOG_DELTA_MAX_BYTES) return null;
    }
    if (segmentItems !== segmentRef.itemCount) return null;
  }
  if (deltas.length !== manifest.deltaCount || itemCount !== manifest.itemCount) return null;
  return { deltas, itemCount, byteCount, lastCursor: previousCursor };
};

const applyCatalogDeltas = (
  baseTracks: ReadonlyArray<Track>,
  deltas: ReadonlyArray<PersistedCatalogDelta>,
): Array<Track> => {
  const byId = new Map<TrackId, Track>();
  for (const track of baseTracks) byId.set(track.id, track);
  for (const delta of deltas) {
    for (const id of delta.removedTrackIds) byId.delete(id);
    for (const track of delta.upsertedTracks) byId.set(track.id, track);
  }
  const tracks = [...byId.values()];
  tracks.sort((a, b) => {
    const byTitle = compareTrackTitles(a, b);
    if (byTitle !== 0) return byTitle;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return tracks;
};

const collectManifestSegmentKeys = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  rawManifest: unknown,
  fallbackGeneration: string | null,
): Set<string> => {
  const segmentKeys = new Set<string>();
  if (
    isRecord(rawManifest) &&
    rawManifest.version === CATALOG_DELTA_MANIFEST_VERSION &&
    isNonEmptyString(rawManifest.generation) &&
    Array.isArray(rawManifest.segments)
  ) {
    for (const entry of rawManifest.segments) {
      if (
        isRecord(entry) &&
        typeof entry.index === "number" &&
        Number.isInteger(entry.index) &&
        entry.index >= 0
      ) {
        segmentKeys.add(deltaSegmentKeyFor(keys, rawManifest.generation, entry.index));
      }
    }
    return segmentKeys;
  }
  if (fallbackGeneration !== null) {
    const raw = safeGetItem(storage, keys.deltaManifestKey);
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        return collectManifestSegmentKeys(storage, keys, parsed, null);
      } catch {
        // Unreadable manifest: fall through to the caller's known segment refs.
      }
    }
  }
  return segmentKeys;
};

const cleanupDeltaStorage = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  knownSegmentKeys: ReadonlySet<string>,
): void => {
  const rawManifest = readJsonValue(storage, keys.deltaManifestKey);
  const keySet = new Set(knownSegmentKeys);
  for (const key of collectManifestSegmentKeys(storage, keys, rawManifest, null)) keySet.add(key);
  safeRemoveItem(storage, keys.deltaManifestKey);
  for (const key of keySet) safeRemoveItem(storage, key);
};

const legacyCatalogState = (cursor: number): PersistedCatalogState => ({
  generation: null,
  baseCursor: cursor,
  segments: [],
  deltaCount: 0,
  itemCount: 0,
  byteCount: 0,
  lastDeltaCursor: cursor,
});

const restoredBaseState = (generation: string, baseCursor: number): PersistedCatalogState => ({
  generation,
  baseCursor,
  segments: [],
  deltaCount: 0,
  itemCount: 0,
  byteCount: 0,
  lastDeltaCursor: baseCursor,
});

const restoreCatalogData = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  segmented: boolean,
): RestoredCatalogData => {
  const rawCatalog = safeGetItem(storage, keys.catalogKey);
  if (rawCatalog === null) {
    if (!segmented)
      return { tracks: [], cursor: readLegacyCursor(storage, keys.cursorKey), state: null };
    const rawManifest = safeGetItem(storage, keys.deltaManifestKey);
    const meta = parseSnapshotMeta(readJsonValue(storage, keys.snapshotMetaKey));
    if (rawManifest === null && meta === null) {
      return { tracks: [], cursor: readLegacyCursor(storage, keys.cursorKey), state: null };
    }
    cleanupDeltaStorage(storage, keys, new Set());
    safeRemoveItem(storage, keys.snapshotMetaKey);
    safeRemoveItem(storage, keys.cursorMetaKey);
    return { tracks: [], cursor: 0, state: null };
  }
  let parsedCatalog: unknown;
  try {
    parsedCatalog = JSON.parse(rawCatalog) as unknown;
  } catch {
    if (segmented) {
      cleanupDeltaStorage(storage, keys, new Set());
      safeRemoveItem(storage, keys.snapshotMetaKey);
      safeRemoveItem(storage, keys.cursorMetaKey);
    }
    return { tracks: [], cursor: 0, state: null };
  }
  if (!Array.isArray(parsedCatalog)) {
    if (segmented) {
      cleanupDeltaStorage(storage, keys, new Set());
      safeRemoveItem(storage, keys.snapshotMetaKey);
      safeRemoveItem(storage, keys.cursorMetaKey);
    }
    return { tracks: [], cursor: 0, state: null };
  }
  const baseTracks = parseCachedTracks(parsedCatalog);
  if (!segmented) {
    return {
      tracks: baseTracks,
      cursor: readLegacyCursor(storage, keys.cursorKey),
      state: null,
    };
  }
  const meta = parseSnapshotMeta(readJsonValue(storage, keys.snapshotMetaKey));
  if (meta === null) {
    const legacyCursor = readLegacyCursor(storage, keys.cursorKey);
    cleanupDeltaStorage(storage, keys, new Set());
    safeRemoveItem(storage, keys.cursorMetaKey);
    return {
      tracks: baseTracks,
      cursor: legacyCursor,
      state: legacyCatalogState(legacyCursor),
    };
  }
  const rawManifestText = safeGetItem(storage, keys.deltaManifestKey);
  if (rawManifestText === null) {
    const cursorMeta = parseCursorMeta(readJsonValue(storage, keys.cursorMetaKey));
    const cursor =
      cursorMeta !== null &&
      cursorMeta.generation === meta.generation &&
      cursorMeta.deltaCount === 0 &&
      cursorMeta.cursor >= meta.cursor
        ? cursorMeta.cursor
        : meta.cursor;
    return {
      tracks: baseTracks,
      cursor,
      state: restoredBaseState(meta.generation, meta.cursor),
    };
  }
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(rawManifestText) as unknown;
  } catch {
    rawManifest = null;
  }
  const manifest = parsePersistedDeltaManifest(rawManifest, meta.generation);
  if (manifest === null) {
    cleanupDeltaStorage(storage, keys, new Set());
    return {
      tracks: baseTracks,
      cursor: meta.cursor,
      state: restoredBaseState(meta.generation, meta.cursor),
    };
  }
  const parsedSegments = parsePersistedDeltaSegments(
    storage,
    keys,
    manifest,
    meta.generation,
    meta.cursor,
  );
  if (parsedSegments === null) {
    cleanupDeltaStorage(storage, keys, new Set());
    return {
      tracks: baseTracks,
      cursor: meta.cursor,
      state: restoredBaseState(meta.generation, meta.cursor),
    };
  }
  const cursorMeta = parseCursorMeta(readJsonValue(storage, keys.cursorMetaKey));
  const restoredCursor =
    cursorMeta !== null &&
    cursorMeta.generation === meta.generation &&
    cursorMeta.deltaCount === manifest.deltaCount &&
    cursorMeta.cursor >= parsedSegments.lastCursor
      ? cursorMeta.cursor
      : parsedSegments.lastCursor;
  return {
    tracks: applyCatalogDeltas(baseTracks, parsedSegments.deltas),
    cursor: restoredCursor,
    state: {
      generation: meta.generation,
      baseCursor: meta.cursor,
      segments: manifest.segments,
      deltaCount: manifest.deltaCount,
      itemCount: manifest.itemCount,
      byteCount: manifest.byteCount,
      lastDeltaCursor: parsedSegments.lastCursor,
    },
  };
};

const mergeDeltaHint = (draft: PendingCatalogDeltaDraft, hint: CatalogDeltaHint): void => {
  for (const id of hint.removedTrackIds) {
    draft.upsertedTracks.delete(id);
    draft.removedTrackIds.add(id);
  }
  for (const [id, track] of hint.upsertedTracks) {
    draft.removedTrackIds.delete(id);
    draft.upsertedTracks.set(id, track);
  }
};

export class CatalogPersistence {
  private readonly storage: GraceStorageHost;
  private keys: CatalogStorageKeys;
  private segmented: boolean;
  private state: PersistedCatalogState | null;
  private pendingFullSnapshot = false;
  private pendingDeltas: Array<PendingCatalogDeltaDraft> = [];
  private pendingCursor: number | null = null;

  private constructor(
    storage: GraceStorageHost,
    keys: CatalogStorageKeys,
    segmented: boolean,
    state: PersistedCatalogState | null,
  ) {
    this.storage = storage;
    this.keys = keys;
    this.segmented = segmented;
    this.state = state;
  }

  static restore(
    storage: GraceStorageHost,
    catalogKey: string,
    cursorKey: string,
    segmented: boolean,
  ): RestoredCatalogPersistence {
    const keys = catalogStorageKeysFor(catalogKey, cursorKey);
    const restored = restoreCatalogData(storage, keys, segmented);
    return {
      tracks: restored.tracks,
      cursor: restored.cursor,
      persistence: new CatalogPersistence(storage, keys, segmented, restored.state),
    };
  }

  static empty(
    storage: GraceStorageHost,
    catalogKey: string,
    cursorKey: string,
    segmented: boolean,
  ): CatalogPersistence {
    return new CatalogPersistence(
      storage,
      catalogStorageKeysFor(catalogKey, cursorKey),
      segmented,
      null,
    );
  }

  retarget(catalogKey: string, cursorKey: string, segmented: boolean): void {
    const nextKeys = catalogStorageKeysFor(catalogKey, cursorKey);
    const keysChanged =
      nextKeys.catalogKey !== this.keys.catalogKey ||
      nextKeys.cursorKey !== this.keys.cursorKey ||
      segmented !== this.segmented;
    this.keys = nextKeys;
    this.segmented = segmented;
    if (keysChanged) this.state = null;
  }

  hasPendingCatalogChanges(): boolean {
    return this.pendingFullSnapshot || this.pendingDeltas.length > 0 || this.pendingCursor !== null;
  }

  clearPending(): void {
    this.pendingFullSnapshot = false;
    this.pendingDeltas = [];
    this.pendingCursor = null;
  }

  markCatalogChanged(cursor: number, hint?: CatalogDeltaHint): void {
    if (!this.segmented) {
      this.pendingFullSnapshot = true;
      this.pendingDeltas = [];
      this.pendingCursor = cursor;
      return;
    }
    this.pendingCursor = cursor;
    if (this.pendingFullSnapshot) return;
    if (hint === undefined) {
      this.pendingFullSnapshot = true;
      this.pendingDeltas = [];
      return;
    }
    if (hint.upsertedTracks.size + hint.removedTrackIds.size === 0) return;
    const last = this.pendingDeltas[this.pendingDeltas.length - 1];
    if (last !== undefined && cursor <= last.cursor) {
      if (cursor < last.cursor) {
        this.pendingFullSnapshot = true;
        this.pendingDeltas = [];
        return;
      }
      mergeDeltaHint(last, hint);
      return;
    }
    const draft: PendingCatalogDeltaDraft = {
      cursor,
      upsertedTracks: new Map<TrackId, Track>(),
      removedTrackIds: new Set<TrackId>(),
    };
    mergeDeltaHint(draft, hint);
    this.pendingDeltas.push(draft);
  }

  markCursorOnly(cursor: number): void {
    if (this.hasPendingCatalogChanges()) {
      this.pendingCursor = cursor;
      return;
    }
    this.persistCursorOnly(cursor);
  }

  flush(tracks: ReadonlyArray<Track>, currentCursor: number): boolean {
    const targetCursor = this.pendingCursor ?? currentCursor;
    const hasCatalogChanges = this.pendingFullSnapshot || this.pendingDeltas.length > 0;
    if (!hasCatalogChanges) {
      if (this.pendingCursor !== null) {
        this.persistCursorOnly(targetCursor);
        this.pendingCursor = null;
      }
      return true;
    }
    if (!this.segmented || this.pendingFullSnapshot || this.state === null) {
      const ok = this.persistFullSnapshot(tracks, targetCursor);
      if (ok) this.clearPending();
      else this.retainFullSnapshot(targetCursor);
      return ok;
    }
    if (this.tryPersistSegment(targetCursor)) {
      this.clearPending();
      return true;
    }
    const ok = this.persistFullSnapshot(tracks, targetCursor);
    if (ok) {
      this.clearPending();
      return true;
    }
    this.retainFullSnapshot(targetCursor);
    return false;
  }

  removePersistedData(): void {
    const knownSegments = this.collectStateSegmentKeys();
    cleanupDeltaStorage(this.storage, this.keys, knownSegments);
    if (this.segmented) {
      safeRemoveItem(this.storage, this.keys.snapshotMetaKey);
      safeRemoveItem(this.storage, this.keys.cursorMetaKey);
    }
    safeRemoveItem(this.storage, this.keys.catalogKey);
    safeRemoveItem(this.storage, this.keys.cursorKey);
    this.state = null;
    this.clearPending();
  }

  private retainFullSnapshot(cursor: number): void {
    this.pendingFullSnapshot = true;
    this.pendingDeltas = [];
    this.pendingCursor = cursor;
  }

  private persistCursorOnly(cursor: number): void {
    if (!this.segmented || this.state === null || this.state.generation === null) {
      safeSetItem(this.storage, this.keys.cursorKey, String(cursor));
      return;
    }
    this.writeCursor(cursor, this.state.generation, this.state.deltaCount);
  }

  private writeCursor(cursor: number, generation: string, deltaCount: number): void {
    safeSetItem(this.storage, this.keys.cursorKey, String(cursor));
    safeSetItem(
      this.storage,
      this.keys.cursorMetaKey,
      JSON.stringify({
        version: CATALOG_CURSOR_META_VERSION,
        cursor,
        generation,
        deltaCount,
      } satisfies PersistedCatalogCursorMeta),
    );
  }

  private collectStateSegmentKeys(): Set<string> {
    const keys = new Set<string>();
    const state = this.state;
    if (state !== null && state.generation !== null) {
      for (const segment of state.segments) {
        keys.add(deltaSegmentKeyFor(this.keys, state.generation, segment.index));
      }
    }
    const rawManifest = readJsonValue(this.storage, this.keys.deltaManifestKey);
    for (const key of collectManifestSegmentKeys(this.storage, this.keys, rawManifest, null)) {
      keys.add(key);
    }
    return keys;
  }

  private persistFullSnapshot(tracks: ReadonlyArray<Track>, cursor: number): boolean {
    if (!this.segmented) {
      const stored = safeSetItem(this.storage, this.keys.catalogKey, JSON.stringify(tracks));
      if (!stored) return false;
      safeSetItem(this.storage, this.keys.cursorKey, String(cursor));
      return true;
    }
    const staleSegmentKeys = this.collectStateSegmentKeys();
    if (!safeRemoveItem(this.storage, this.keys.deltaManifestKey)) return false;
    for (const key of staleSegmentKeys) safeRemoveItem(this.storage, key);
    const generation = createCatalogGeneration();
    if (!safeSetItem(this.storage, this.keys.catalogKey, JSON.stringify(tracks))) {
      this.state = null;
      return false;
    }
    if (
      !safeSetItem(
        this.storage,
        this.keys.snapshotMetaKey,
        JSON.stringify({
          version: CATALOG_SNAPSHOT_META_VERSION,
          generation,
          cursor,
        } satisfies PersistedCatalogSnapshotMeta),
      )
    ) {
      this.state = null;
      return false;
    }
    this.writeCursor(cursor, generation, 0);
    this.state = {
      generation,
      baseCursor: cursor,
      segments: [],
      deltaCount: 0,
      itemCount: 0,
      byteCount: 0,
      lastDeltaCursor: cursor,
    };
    return true;
  }

  private tryPersistSegment(targetCursor: number): boolean {
    const state = this.state;
    if (state === null || this.pendingDeltas.length === 0) return false;
    const deltas: Array<PersistedCatalogDelta> = [];
    let previousCursor = state.lastDeltaCursor;
    let deltaItems = 0;
    let deltaBytes = 0;
    for (const draft of this.pendingDeltas) {
      if (draft.cursor <= previousCursor) return false;
      const delta: PersistedCatalogDelta = {
        cursor: draft.cursor,
        upsertedTracks: [...draft.upsertedTracks.values()],
        removedTrackIds: [...draft.removedTrackIds],
      };
      const itemCount = delta.upsertedTracks.length + delta.removedTrackIds.length;
      deltaItems += itemCount;
      deltaBytes += textLength(JSON.stringify(delta));
      deltas.push(delta);
      previousCursor = delta.cursor;
    }
    if (deltas.length === 0) return false;
    const nextCount = state.deltaCount + deltas.length;
    const nextItems = state.itemCount + deltaItems;
    const nextBytes = state.byteCount + deltaBytes;
    if (
      nextCount > CATALOG_DELTA_MAX_COUNT ||
      nextItems > CATALOG_DELTA_MAX_ITEMS ||
      nextBytes > CATALOG_DELTA_MAX_BYTES
    ) {
      return false;
    }
    let generation = state.generation;
    const migrateLegacyBase = generation === null;
    if (generation === null) generation = createCatalogGeneration();
    const serializedSegment = JSON.stringify({
      version: CATALOG_DELTA_SEGMENT_VERSION,
      generation,
      deltas,
    } satisfies PersistedCatalogDeltaSegment);
    if (textLength(serializedSegment) > CATALOG_DELTA_MAX_SEGMENT_CHARS) return false;
    if (
      migrateLegacyBase &&
      !safeSetItem(
        this.storage,
        this.keys.snapshotMetaKey,
        JSON.stringify({
          version: CATALOG_SNAPSHOT_META_VERSION,
          generation,
          cursor: state.baseCursor,
        } satisfies PersistedCatalogSnapshotMeta),
      )
    ) {
      return false;
    }
    const segmentKey = deltaSegmentKeyFor(this.keys, generation, state.segments.length);
    if (!safeSetItem(this.storage, segmentKey, serializedSegment)) {
      safeRemoveItem(this.storage, segmentKey);
      return false;
    }
    const segmentRef: PersistedCatalogDeltaSegmentRef = {
      index: state.segments.length,
      deltaCount: deltas.length,
      itemCount: deltaItems,
      byteCount: deltaBytes,
    };
    const segments = [...state.segments, segmentRef];
    const manifest: PersistedCatalogDeltaManifest = {
      version: CATALOG_DELTA_MANIFEST_VERSION,
      generation,
      segments,
    };
    if (!safeSetItem(this.storage, this.keys.deltaManifestKey, JSON.stringify(manifest))) {
      safeRemoveItem(this.storage, segmentKey);
      return false;
    }
    this.writeCursor(targetCursor, generation, nextCount);
    this.state = {
      generation,
      baseCursor: state.baseCursor,
      segments,
      deltaCount: nextCount,
      itemCount: nextItems,
      byteCount: nextBytes,
      lastDeltaCursor: previousCursor,
    };
    return true;
  }
}

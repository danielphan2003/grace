// @effect-diagnostics globalDate:off -- catalog generations include a timestamp when crypto UUIDs are unavailable.
// Mobile/web catalog persistence keeps the full catalog snapshot as the restorable base and appends
// bounded, checksummed delta segments (manifest v3, segment v3) after small sync and metadata deltas.
//
// Write order for a delta flush is: segment (a new key or the alternate slot of the last segment),
// manifest, cursor key, cursor metadata. A power loss between any two writes leaves either the previous
// manifest (previous slot still live) or a new manifest whose deltas derive the committed cursor, so
// restore never applies a half-written segment. Every segment ref records the exact serialized length
// and a deterministic checksum of the segment string, plus delta/item counts and monotonic cursors;
// any mismatch falls back to the base snapshot and resyncs from its cursor.
//
// Android SharedPreferences commits individual keys asynchronously, so the ordering above is the only
// atomicity available without native changes. Hosts that implement `listKeys` let cleanup remove every
// segment key under the catalog prefix (web localStorage does). Android does not expose key enumeration,
// so cleanup derives keys from the manifest, snapshot/cursor metadata, and the retired generation marker;
// an orphan is only possible if the manifest and all metadata are corrupt at once, and it never affects
// restored data. Quota failures on any segment/manifest write fall back to a full snapshot, or retain
// pending changes for retry when the full snapshot also fails.
import { isNonEmptyString, type Track, type TrackId } from "@grace/contracts";
import * as Predicate from "effect/Predicate";
import type { GraceStorageHost } from "./host.ts";
import { isSyncCursor, parseTrack } from "./parsers.ts";
import { compareTrackTitles, parseCachedTracks } from "./storeSupport.ts";

const CATALOG_SNAPSHOT_META_VERSION = 2;
const CATALOG_CURSOR_META_VERSION = 1;
const CATALOG_DELTA_MANIFEST_VERSION = 3;
const CATALOG_DELTA_SEGMENT_VERSION = 3;
export const CATALOG_DELTA_MAX_COUNT = 4096;
const CATALOG_DELTA_MAX_ITEMS = 50_000;
const CATALOG_DELTA_MAX_BYTES = 8_000_000;
// Keeps every segment below the Android KV blob cache threshold (512K chars).
export const CATALOG_DELTA_MAX_SEGMENT_CHARS = 256_000;
// Bounds manifest size (~32 refs) and segments whose writes are rewritten during coalescing.
export const CATALOG_DELTA_MAX_SEGMENTS = 32;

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
  readonly slot: 0 | 1;
  readonly deltaCount: number;
  readonly itemCount: number;
  // Exact serialized length of the segment string, in UTF-16 code units.
  readonly byteCount: number;
  readonly checksum: string;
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
  readonly retiredGeneration?: string;
  readonly retiredSegmentCount?: number;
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
  readonly lastSegmentDeltas: ReadonlyArray<PersistedCatalogDelta> | null;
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
  readonly lastSegmentDeltas: Array<PersistedCatalogDelta>;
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

const hex8 = (value: number): string => (value >>> 0).toString(16).padStart(8, "0");

export const catalogSegmentChecksum = (value: string): string => {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first ^= code;
    first = Math.imul(first, 0x01000193);
    second ^= code + ((index & 0xff) << 8);
    second = Math.imul(second, 0x85ebca6b);
    second ^= second >>> 13;
  }
  first = Math.imul(first ^ (first >>> 16), 0x21f0aaad);
  first = Math.imul(first ^ (first >>> 15), 0x735a2d97);
  first ^= first >>> 15;
  second = Math.imul(second ^ (second >>> 16), 0x2c1b3c6d);
  second = Math.imul(second ^ (second >>> 15), 0x297a2d39);
  second ^= second >>> 15;
  return `${hex8(first)}${hex8(second)}`;
};

const catalogStorageKeysFor = (catalogKey: string, cursorKey: string): CatalogStorageKeys => ({
  catalogKey,
  cursorKey,
  snapshotMetaKey: `${catalogKey}.meta`,
  cursorMetaKey: `${cursorKey}.meta`,
  deltaManifestKey: `${catalogKey}.delta`,
});

const deltaSegmentKeyFor = (
  keys: CatalogStorageKeys,
  generation: string,
  index: number,
  slot: 0 | 1,
): string => `${keys.deltaManifestKey}.seg.${encodeURIComponent(generation)}.${index}.${slot}`;

const legacyDeltaSegmentKeyFor = (
  keys: CatalogStorageKeys,
  generation: string,
  index: number,
): string => `${keys.deltaManifestKey}.seg.${encodeURIComponent(generation)}.${index}`;

const deltaSegmentPrefixFor = (keys: CatalogStorageKeys): string => `${keys.deltaManifestKey}.seg.`;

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
    !Predicate.isObject(raw) ||
    (raw.version !== 1 && raw.version !== CATALOG_SNAPSHOT_META_VERSION) ||
    !isNonEmptyString(raw.generation) ||
    !isSyncCursor(raw.cursor)
  ) {
    return null;
  }
  if (raw.retiredGeneration === undefined && raw.retiredSegmentCount === undefined) {
    return {
      version: CATALOG_SNAPSHOT_META_VERSION,
      generation: raw.generation,
      cursor: raw.cursor,
    };
  }
  if (
    !isNonEmptyString(raw.retiredGeneration) ||
    typeof raw.retiredSegmentCount !== "number" ||
    !Number.isInteger(raw.retiredSegmentCount) ||
    raw.retiredSegmentCount < 0 ||
    raw.retiredSegmentCount > CATALOG_DELTA_MAX_SEGMENTS
  ) {
    return null;
  }
  return {
    version: CATALOG_SNAPSHOT_META_VERSION,
    generation: raw.generation,
    cursor: raw.cursor,
    retiredGeneration: raw.retiredGeneration,
    retiredSegmentCount: raw.retiredSegmentCount,
  };
};

const parseCursorMeta = (raw: unknown): PersistedCatalogCursorMeta | null => {
  if (
    !Predicate.isObject(raw) ||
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
): { readonly delta: PersistedCatalogDelta; readonly itemCount: number } | null => {
  if (!Predicate.isObject(entry)) return null;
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
  return { delta, itemCount: upsertedTracks.length + removedTrackIds.length };
};

const parsePersistedDeltaManifest = (
  raw: unknown,
  expectedGeneration: string,
): ParsedManifest | null => {
  if (
    !Predicate.isObject(raw) ||
    raw.version !== CATALOG_DELTA_MANIFEST_VERSION ||
    raw.generation !== expectedGeneration ||
    !Array.isArray(raw.segments) ||
    raw.segments.length > CATALOG_DELTA_MAX_SEGMENTS
  ) {
    return null;
  }
  const segments: Array<PersistedCatalogDeltaSegmentRef> = [];
  let deltaCount = 0;
  let itemCount = 0;
  let byteCount = 0;
  for (let index = 0; index < raw.segments.length; index += 1) {
    const entry = raw.segments[index];
    if (!Predicate.isObject(entry) || entry.index !== index) return null;
    if (entry.slot !== 0 && entry.slot !== 1) return null;
    const segmentDeltaCount = entry.deltaCount;
    const segmentItemCount = entry.itemCount;
    const segmentByteCount = entry.byteCount;
    const segmentChecksum = entry.checksum;
    if (
      typeof segmentDeltaCount !== "number" ||
      !Number.isInteger(segmentDeltaCount) ||
      segmentDeltaCount <= 0 ||
      typeof segmentItemCount !== "number" ||
      !Number.isInteger(segmentItemCount) ||
      segmentItemCount < 0 ||
      typeof segmentByteCount !== "number" ||
      !Number.isInteger(segmentByteCount) ||
      segmentByteCount <= 0 ||
      typeof segmentChecksum !== "string" ||
      !/^[0-9a-f]{16}$/.test(segmentChecksum)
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
      slot: entry.slot,
      deltaCount: segmentDeltaCount,
      itemCount: segmentItemCount,
      byteCount: segmentByteCount,
      checksum: segmentChecksum,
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
  let lastSegmentDeltas: Array<PersistedCatalogDelta> = [];
  for (const segmentRef of manifest.segments) {
    const rawSegment = safeGetItem(
      storage,
      deltaSegmentKeyFor(keys, generation, segmentRef.index, segmentRef.slot),
    );
    if (rawSegment === null) return null;
    if (textLength(rawSegment) !== segmentRef.byteCount) return null;
    if (catalogSegmentChecksum(rawSegment) !== segmentRef.checksum) return null;
    byteCount += segmentRef.byteCount;
    if (byteCount > CATALOG_DELTA_MAX_BYTES) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(rawSegment) as unknown;
    } catch {
      return null;
    }
    if (
      !Predicate.isObject(raw) ||
      raw.version !== CATALOG_DELTA_SEGMENT_VERSION ||
      raw.generation !== generation ||
      !Array.isArray(raw.deltas) ||
      raw.deltas.length !== segmentRef.deltaCount
    ) {
      return null;
    }
    let segmentItems = 0;
    const segmentDeltas: Array<PersistedCatalogDelta> = [];
    for (const entry of raw.deltas) {
      const parsed = parsePersistedDeltaEntry(entry, previousCursor);
      if (parsed === null) return null;
      segmentDeltas.push(parsed.delta);
      deltas.push(parsed.delta);
      previousCursor = parsed.delta.cursor;
      segmentItems += parsed.itemCount;
      itemCount += parsed.itemCount;
      if (deltas.length > CATALOG_DELTA_MAX_COUNT) return null;
      if (itemCount > CATALOG_DELTA_MAX_ITEMS) return null;
    }
    if (segmentItems !== segmentRef.itemCount) return null;
    lastSegmentDeltas = segmentDeltas;
  }
  if (
    deltas.length !== manifest.deltaCount ||
    itemCount !== manifest.itemCount ||
    byteCount !== manifest.byteCount
  ) {
    return null;
  }
  return { deltas, itemCount, byteCount, lastCursor: previousCursor, lastSegmentDeltas };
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
  keys: CatalogStorageKeys,
  rawManifest: unknown,
): Set<string> => {
  const segmentKeys = new Set<string>();
  if (
    !Predicate.isObject(rawManifest) ||
    !isNonEmptyString(rawManifest.generation) ||
    !Array.isArray(rawManifest.segments)
  ) {
    return segmentKeys;
  }
  for (const entry of rawManifest.segments) {
    if (
      !Predicate.isObject(entry) ||
      typeof entry.index !== "number" ||
      !Number.isInteger(entry.index) ||
      entry.index < 0 ||
      entry.index >= CATALOG_DELTA_MAX_COUNT
    ) {
      continue;
    }
    if (rawManifest.version === CATALOG_DELTA_MANIFEST_VERSION) {
      segmentKeys.add(deltaSegmentKeyFor(keys, rawManifest.generation, entry.index, 0));
      segmentKeys.add(deltaSegmentKeyFor(keys, rawManifest.generation, entry.index, 1));
    } else if (rawManifest.version === 2) {
      segmentKeys.add(legacyDeltaSegmentKeyFor(keys, rawManifest.generation, entry.index));
    }
  }
  return segmentKeys;
};

const collectMetadataGenerations = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
): Set<string> => {
  const generations = new Set<string>();
  const addGeneration = (raw: unknown): void => {
    if (!Predicate.isObject(raw)) return;
    if (isNonEmptyString(raw.generation)) generations.add(raw.generation);
    if (isNonEmptyString(raw.retiredGeneration)) generations.add(raw.retiredGeneration);
  };
  addGeneration(readJsonValue(storage, keys.snapshotMetaKey));
  addGeneration(readJsonValue(storage, keys.cursorMetaKey));
  return generations;
};

const addSegmentKeysForGeneration = (
  target: Set<string>,
  keys: CatalogStorageKeys,
  generation: string,
  segmentCount: number,
): void => {
  const bound = Math.min(Math.max(segmentCount, 0), CATALOG_DELTA_MAX_SEGMENTS);
  for (let index = 0; index < bound; index += 1) {
    target.add(deltaSegmentKeyFor(keys, generation, index, 0));
    target.add(deltaSegmentKeyFor(keys, generation, index, 1));
  }
};

const cleanupGenerationSegments = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  generation: string,
  segmentCount: number,
): void => {
  const keySet = new Set<string>();
  addSegmentKeysForGeneration(keySet, keys, generation, segmentCount);
  for (const key of keySet) safeRemoveItem(storage, key);
};

const cleanupDeltaStorage = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  knownSegmentKeys: ReadonlySet<string>,
): void => {
  const rawManifest = readJsonValue(storage, keys.deltaManifestKey);
  const keySet = new Set(knownSegmentKeys);
  for (const key of collectManifestSegmentKeys(keys, rawManifest)) keySet.add(key);
  const generations = collectMetadataGenerations(storage, keys);
  if (Predicate.isObject(rawManifest) && isNonEmptyString(rawManifest.generation)) {
    generations.add(rawManifest.generation);
  }
  for (const generation of generations) {
    addSegmentKeysForGeneration(keySet, keys, generation, CATALOG_DELTA_MAX_SEGMENTS);
  }
  if (storage.listKeys !== undefined) {
    try {
      const prefix = deltaSegmentPrefixFor(keys);
      for (const key of storage.listKeys()) {
        if (key.startsWith(prefix)) keySet.add(key);
      }
    } catch {
      // Optional host key listing is best effort.
    }
  }
  safeRemoveItem(storage, keys.deltaManifestKey);
  for (const key of keySet) safeRemoveItem(storage, key);
};

const clearRetiredGeneration = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  meta: PersistedCatalogSnapshotMeta,
): PersistedCatalogSnapshotMeta => {
  if (meta.retiredGeneration === undefined) return meta;
  cleanupGenerationSegments(
    storage,
    keys,
    meta.retiredGeneration,
    meta.retiredSegmentCount ?? CATALOG_DELTA_MAX_SEGMENTS,
  );
  const cleared: PersistedCatalogSnapshotMeta = {
    version: CATALOG_SNAPSHOT_META_VERSION,
    generation: meta.generation,
    cursor: meta.cursor,
  };
  safeSetItem(storage, keys.snapshotMetaKey, JSON.stringify(cleared));
  return cleared;
};

const cleanupStaleSegmentSlots = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  generation: string,
  segments: ReadonlyArray<PersistedCatalogDeltaSegmentRef>,
): void => {
  for (const segment of segments) {
    const staleSlot = segment.slot === 0 ? 1 : 0;
    safeRemoveItem(storage, deltaSegmentKeyFor(keys, generation, segment.index, staleSlot));
  }
};

const legacyCatalogState = (cursor: number): PersistedCatalogState => ({
  generation: null,
  baseCursor: cursor,
  segments: [],
  deltaCount: 0,
  itemCount: 0,
  byteCount: 0,
  lastDeltaCursor: cursor,
  lastSegmentDeltas: null,
});

const restoredBaseState = (generation: string, baseCursor: number): PersistedCatalogState => ({
  generation,
  baseCursor,
  segments: [],
  deltaCount: 0,
  itemCount: 0,
  byteCount: 0,
  lastDeltaCursor: baseCursor,
  lastSegmentDeltas: null,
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
  const rawSnapshotMeta = safeGetItem(storage, keys.snapshotMetaKey);
  const parsedMeta = parseSnapshotMeta(readJsonValue(storage, keys.snapshotMetaKey));
  if (parsedMeta === null) {
    cleanupDeltaStorage(storage, keys, new Set());
    safeRemoveItem(storage, keys.snapshotMetaKey);
    safeRemoveItem(storage, keys.cursorMetaKey);
    if (rawSnapshotMeta === null) {
      const legacyCursor = readLegacyCursor(storage, keys.cursorKey);
      return {
        tracks: baseTracks,
        cursor: legacyCursor,
        state: legacyCatalogState(legacyCursor),
      };
    }
    // Corrupt snapshot metadata leaves the base catalog at an unknown cursor; restart from zero.
    safeRemoveItem(storage, keys.catalogKey);
    return { tracks: [], cursor: 0, state: null };
  }
  const meta = clearRetiredGeneration(storage, keys, parsedMeta);
  const rawManifestText = safeGetItem(storage, keys.deltaManifestKey);
  if (rawManifestText === null) {
    const cursorMeta = parseCursorMeta(readJsonValue(storage, keys.cursorMetaKey));
    const baseMetadataCurrent =
      cursorMeta !== null &&
      cursorMeta.generation === meta.generation &&
      cursorMeta.deltaCount === 0 &&
      cursorMeta.cursor >= meta.cursor;
    if (baseMetadataCurrent) {
      // A crash between the first segment write and the manifest leaves only index 0 orphaned.
      safeRemoveItem(storage, deltaSegmentKeyFor(keys, meta.generation, 0, 0));
      safeRemoveItem(storage, deltaSegmentKeyFor(keys, meta.generation, 0, 1));
    } else {
      cleanupGenerationSegments(storage, keys, meta.generation, CATALOG_DELTA_MAX_SEGMENTS);
    }
    const cursor = baseMetadataCurrent && cursorMeta !== null ? cursorMeta.cursor : meta.cursor;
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
    safeRemoveItem(storage, keys.cursorMetaKey);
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
    safeRemoveItem(storage, keys.cursorMetaKey);
    return {
      tracks: baseTracks,
      cursor: meta.cursor,
      state: restoredBaseState(meta.generation, meta.cursor),
    };
  }
  cleanupStaleSegmentSlots(storage, keys, meta.generation, manifest.segments);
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
      lastSegmentDeltas: parsedSegments.lastSegmentDeltas,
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

const serializeSnapshotMeta = (meta: PersistedCatalogSnapshotMeta): string => JSON.stringify(meta);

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
        keys.add(deltaSegmentKeyFor(this.keys, state.generation, segment.index, segment.slot));
        keys.add(
          deltaSegmentKeyFor(
            this.keys,
            state.generation,
            segment.index,
            segment.slot === 0 ? 1 : 0,
          ),
        );
      }
    }
    const rawManifest = readJsonValue(this.storage, this.keys.deltaManifestKey);
    for (const key of collectManifestSegmentKeys(this.keys, rawManifest)) {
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
    const previousGeneration = this.state?.generation ?? null;
    const previousSegmentCount = this.state?.segments.length ?? 0;
    if (!safeRemoveItem(this.storage, this.keys.deltaManifestKey)) return false;
    cleanupDeltaStorage(this.storage, this.keys, staleSegmentKeys);
    const generation = createCatalogGeneration();
    if (!safeSetItem(this.storage, this.keys.catalogKey, JSON.stringify(tracks))) {
      this.state = null;
      return false;
    }
    const meta: PersistedCatalogSnapshotMeta = {
      version: CATALOG_SNAPSHOT_META_VERSION,
      generation,
      cursor,
      ...(previousGeneration !== null
        ? { retiredGeneration: previousGeneration, retiredSegmentCount: previousSegmentCount }
        : {}),
    };
    if (!safeSetItem(this.storage, this.keys.snapshotMetaKey, serializeSnapshotMeta(meta))) {
      this.state = null;
      return false;
    }
    this.writeCursor(cursor, generation, 0);
    if (previousGeneration !== null) {
      safeSetItem(
        this.storage,
        this.keys.snapshotMetaKey,
        serializeSnapshotMeta({
          version: CATALOG_SNAPSHOT_META_VERSION,
          generation,
          cursor,
        }),
      );
    }
    this.state = restoredBaseState(generation, cursor);
    return true;
  }

  private tryPersistSegment(targetCursor: number): boolean {
    const state = this.state;
    if (state === null || this.pendingDeltas.length === 0) return false;
    const deltas: Array<PersistedCatalogDelta> = [];
    let previousCursor = state.lastDeltaCursor;
    let deltaItems = 0;
    for (const draft of this.pendingDeltas) {
      if (draft.cursor <= previousCursor) return false;
      const delta: PersistedCatalogDelta = {
        cursor: draft.cursor,
        upsertedTracks: [...draft.upsertedTracks.values()],
        removedTrackIds: [...draft.removedTrackIds],
      };
      deltaItems += delta.upsertedTracks.length + delta.removedTrackIds.length;
      deltas.push(delta);
      previousCursor = delta.cursor;
    }
    if (deltas.length === 0) return false;
    const nextCount = state.deltaCount + deltas.length;
    const nextItems = state.itemCount + deltaItems;
    if (nextCount > CATALOG_DELTA_MAX_COUNT || nextItems > CATALOG_DELTA_MAX_ITEMS) return false;
    const migrateLegacyBase = state.generation === null;
    const generation = state.generation ?? createCatalogGeneration();
    const lastSegment = state.segments[state.segments.length - 1];
    let index: number;
    let slot: 0 | 1;
    let serializedSegment: string;
    let segmentDeltas: Array<PersistedCatalogDelta>;
    let segments: Array<PersistedCatalogDeltaSegmentRef>;
    let nextBytes: number;
    let replacedSlotKey: string | null = null;
    const coalescedDeltas =
      lastSegment !== undefined && state.lastSegmentDeltas !== null
        ? [...state.lastSegmentDeltas, ...deltas]
        : null;
    const coalescedSegment =
      coalescedDeltas === null
        ? null
        : JSON.stringify({
            version: CATALOG_DELTA_SEGMENT_VERSION,
            generation,
            deltas: coalescedDeltas,
          } satisfies PersistedCatalogDeltaSegment);
    const canCoalesce =
      lastSegment !== undefined &&
      coalescedSegment !== null &&
      textLength(coalescedSegment) <= CATALOG_DELTA_MAX_SEGMENT_CHARS &&
      state.byteCount - lastSegment.byteCount + textLength(coalescedSegment) <=
        CATALOG_DELTA_MAX_BYTES;
    if (canCoalesce && lastSegment !== undefined && coalescedSegment !== null) {
      index = lastSegment.index;
      slot = lastSegment.slot === 0 ? 1 : 0;
      serializedSegment = coalescedSegment;
      segmentDeltas = coalescedDeltas ?? deltas;
      const segmentRef: PersistedCatalogDeltaSegmentRef = {
        index,
        slot,
        deltaCount: lastSegment.deltaCount + deltas.length,
        itemCount: lastSegment.itemCount + deltaItems,
        byteCount: textLength(serializedSegment),
        checksum: catalogSegmentChecksum(serializedSegment),
      };
      segments = [...state.segments.slice(0, -1), segmentRef];
      nextBytes = state.byteCount - lastSegment.byteCount + segmentRef.byteCount;
      replacedSlotKey = deltaSegmentKeyFor(this.keys, generation, index, lastSegment.slot);
    } else {
      if (state.segments.length >= CATALOG_DELTA_MAX_SEGMENTS) return false;
      index = state.segments.length;
      slot = 0;
      serializedSegment = JSON.stringify({
        version: CATALOG_DELTA_SEGMENT_VERSION,
        generation,
        deltas,
      } satisfies PersistedCatalogDeltaSegment);
      if (textLength(serializedSegment) > CATALOG_DELTA_MAX_SEGMENT_CHARS) return false;
      nextBytes = state.byteCount + textLength(serializedSegment);
      if (nextBytes > CATALOG_DELTA_MAX_BYTES) return false;
      segmentDeltas = deltas;
      const segmentRef: PersistedCatalogDeltaSegmentRef = {
        index,
        slot,
        deltaCount: deltas.length,
        itemCount: deltaItems,
        byteCount: textLength(serializedSegment),
        checksum: catalogSegmentChecksum(serializedSegment),
      };
      segments = [...state.segments, segmentRef];
    }
    if (
      migrateLegacyBase &&
      !safeSetItem(
        this.storage,
        this.keys.snapshotMetaKey,
        serializeSnapshotMeta({
          version: CATALOG_SNAPSHOT_META_VERSION,
          generation,
          cursor: state.baseCursor,
        }),
      )
    ) {
      return false;
    }
    const segmentKey = deltaSegmentKeyFor(this.keys, generation, index, slot);
    if (!safeSetItem(this.storage, segmentKey, serializedSegment)) {
      safeRemoveItem(this.storage, segmentKey);
      return false;
    }
    const manifest: PersistedCatalogDeltaManifest = {
      version: CATALOG_DELTA_MANIFEST_VERSION,
      generation,
      segments,
    };
    if (!safeSetItem(this.storage, this.keys.deltaManifestKey, JSON.stringify(manifest))) {
      safeRemoveItem(this.storage, segmentKey);
      return false;
    }
    if (replacedSlotKey !== null) safeRemoveItem(this.storage, replacedSlotKey);
    this.writeCursor(targetCursor, generation, nextCount);
    this.state = {
      generation,
      baseCursor: state.baseCursor,
      segments,
      deltaCount: nextCount,
      itemCount: nextItems,
      byteCount: nextBytes,
      lastDeltaCursor: previousCursor,
      lastSegmentDeltas: segmentDeltas,
    };
    return true;
  }
}

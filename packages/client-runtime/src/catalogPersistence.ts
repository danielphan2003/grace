// @effect-diagnostics globalDate:off -- catalog generations include a timestamp when crypto UUIDs are unavailable.
// Mobile/web catalog persistence keeps the restorable base snapshot in bounded, checksummed chunks
// (snapshot manifest v3) and appends bounded, checksummed delta segments (manifest v3, segment v3)
// after small sync and metadata deltas.
//
// Write order for a full snapshot or compaction is: stage metadata, base chunks under a fresh
// generation, snapshot manifest (chunk refs), cursor key, cursor metadata, then cleanup of the
// previous generation. A power loss before the manifest write leaves the previous manifest and its
// chunks intact; a power loss after it leaves a complete new base whose cursor is baked into the
// manifest, never a half-written snapshot. Write order for a delta flush is: segment (a new key or the
// alternate slot of the last segment), manifest, cursor key, cursor metadata. Every chunk and segment
// ref records the exact serialized length and a deterministic checksum, plus counts and monotonic
// cursors; any mismatch falls back to the base snapshot or resyncs from zero when the base itself is
// corrupt or missing.
//
// Android SharedPreferences commits individual keys asynchronously, so the ordering above is the only
// atomicity available without native changes. Hosts that implement `listKeys` let cleanup remove every
// base chunk or segment key under the catalog prefix (web localStorage does). Android does not expose
// key enumeration, so cleanup derives keys from the stage marker, snapshot/cursor metadata, manifest,
// and retired generation markers; an orphan is only possible if all metadata is corrupt at once, and it
// never affects restored data. Quota failures on any write clean staged keys and leave the previous
// snapshot intact, or retain pending changes for retry when no snapshot was committed.
import { isNonEmptyString, type Track, type TrackId } from "@grace/contracts";
import * as Predicate from "effect/Predicate";
import type { GraceStorageHost } from "./host.ts";
import { isSyncCursor, parseTrack } from "./parsers.ts";
import { compareTrackTitles, parseCachedTracks } from "./storeSupport.ts";

const CATALOG_SNAPSHOT_META_VERSION = 2;
const CATALOG_CHUNKED_SNAPSHOT_META_VERSION = 3 as const;
const CATALOG_BASE_STAGE_VERSION = 1 as const;
const CATALOG_CURSOR_META_VERSION = 1;
const CATALOG_DELTA_MANIFEST_VERSION = 3;
const CATALOG_DELTA_SEGMENT_VERSION = 3;
export const CATALOG_DELTA_MAX_COUNT = 4096;
const CATALOG_DELTA_MAX_ITEMS = 50_000;
const CATALOG_DELTA_MAX_BYTES = 8_000_000;
// Keeps every chunk and segment below the Android KV blob cache threshold (512K chars).
export const CATALOG_SNAPSHOT_MAX_CHUNK_CHARS = 256_000;
export const CATALOG_DELTA_MAX_SEGMENT_CHARS = 256_000;
// Keeps the snapshot manifest itself under the chunk cap (about 2,048 refs).
export const CATALOG_SNAPSHOT_MAX_CHUNKS = 2048;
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
  readonly snapshotStageKey: string;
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

interface PersistedCatalogBaseChunkRef {
  readonly index: number;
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

interface PersistedCatalogLegacySnapshotMeta {
  readonly version: typeof CATALOG_SNAPSHOT_META_VERSION;
  readonly generation: string;
  readonly cursor: number;
  readonly retiredGeneration?: string;
  readonly retiredSegmentCount?: number;
}

interface PersistedCatalogChunkedSnapshotMeta {
  readonly version: typeof CATALOG_CHUNKED_SNAPSHOT_META_VERSION;
  readonly generation: string;
  readonly cursor: number;
  readonly baseChunks: ReadonlyArray<PersistedCatalogBaseChunkRef>;
  readonly retiredGeneration?: string;
  readonly retiredSegmentCount?: number;
  readonly retiredBaseGeneration?: string;
  readonly retiredBaseChunkCount?: number;
}

type PersistedCatalogSnapshotMeta =
  | PersistedCatalogLegacySnapshotMeta
  | PersistedCatalogChunkedSnapshotMeta;

interface PersistedCatalogBaseStage {
  readonly version: typeof CATALOG_BASE_STAGE_VERSION;
  readonly generation: string;
  readonly chunkCount: number;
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
  readonly baseChunkCount: number;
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
  snapshotStageKey: `${catalogKey}.baseStage`,
  cursorMetaKey: `${cursorKey}.meta`,
  deltaManifestKey: `${catalogKey}.delta`,
});

const baseChunkPrefixFor = (keys: CatalogStorageKeys): string => `${keys.catalogKey}.base.`;

const baseChunkKeyFor = (keys: CatalogStorageKeys, generation: string, index: number): string =>
  `${baseChunkPrefixFor(keys)}${encodeURIComponent(generation)}.${index}`;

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

const parseBaseChunkRefs = (raw: unknown): Array<PersistedCatalogBaseChunkRef> | null => {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > CATALOG_SNAPSHOT_MAX_CHUNKS) {
    return null;
  }
  const refs = new Array<PersistedCatalogBaseChunkRef>(raw.length);
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!Predicate.isObject(entry) || entry.index !== index) return null;
    const byteCount = entry.byteCount;
    const checksum = entry.checksum;
    if (
      typeof byteCount !== "number" ||
      !Number.isInteger(byteCount) ||
      byteCount <= 0 ||
      byteCount > CATALOG_SNAPSHOT_MAX_CHUNK_CHARS ||
      typeof checksum !== "string" ||
      !/^[0-9a-f]{16}$/.test(checksum)
    ) {
      return null;
    }
    refs[index] = { index, byteCount, checksum };
  }
  return refs;
};

const parseSnapshotMeta = (raw: unknown): PersistedCatalogSnapshotMeta | null => {
  if (
    !Predicate.isObject(raw) ||
    (raw.version !== 1 &&
      raw.version !== CATALOG_SNAPSHOT_META_VERSION &&
      raw.version !== CATALOG_CHUNKED_SNAPSHOT_META_VERSION) ||
    !isNonEmptyString(raw.generation) ||
    !isSyncCursor(raw.cursor)
  ) {
    return null;
  }
  let retiredGeneration: string | undefined;
  let retiredSegmentCount: number | undefined;
  if (raw.retiredGeneration !== undefined || raw.retiredSegmentCount !== undefined) {
    if (
      !isNonEmptyString(raw.retiredGeneration) ||
      typeof raw.retiredSegmentCount !== "number" ||
      !Number.isInteger(raw.retiredSegmentCount) ||
      raw.retiredSegmentCount < 0 ||
      raw.retiredSegmentCount > CATALOG_DELTA_MAX_SEGMENTS
    ) {
      return null;
    }
    retiredGeneration = raw.retiredGeneration;
    retiredSegmentCount = raw.retiredSegmentCount;
  }
  if (raw.version === CATALOG_CHUNKED_SNAPSHOT_META_VERSION) {
    const baseChunks = parseBaseChunkRefs(raw.baseChunks);
    if (baseChunks === null) return null;
    let retiredBaseGeneration: string | undefined;
    let retiredBaseChunkCount: number | undefined;
    if (raw.retiredBaseGeneration !== undefined || raw.retiredBaseChunkCount !== undefined) {
      if (
        !isNonEmptyString(raw.retiredBaseGeneration) ||
        typeof raw.retiredBaseChunkCount !== "number" ||
        !Number.isInteger(raw.retiredBaseChunkCount) ||
        raw.retiredBaseChunkCount <= 0 ||
        raw.retiredBaseChunkCount > CATALOG_SNAPSHOT_MAX_CHUNKS
      ) {
        return null;
      }
      retiredBaseGeneration = raw.retiredBaseGeneration;
      retiredBaseChunkCount = raw.retiredBaseChunkCount;
    }
    return {
      version: CATALOG_CHUNKED_SNAPSHOT_META_VERSION,
      generation: raw.generation,
      cursor: raw.cursor,
      baseChunks,
      ...(retiredGeneration !== undefined && retiredSegmentCount !== undefined
        ? { retiredGeneration, retiredSegmentCount }
        : {}),
      ...(retiredBaseGeneration !== undefined && retiredBaseChunkCount !== undefined
        ? { retiredBaseGeneration, retiredBaseChunkCount }
        : {}),
    };
  }
  return {
    version: CATALOG_SNAPSHOT_META_VERSION,
    generation: raw.generation,
    cursor: raw.cursor,
    ...(retiredGeneration !== undefined && retiredSegmentCount !== undefined
      ? { retiredGeneration, retiredSegmentCount }
      : {}),
  };
};

const parseSnapshotStage = (raw: unknown): PersistedCatalogBaseStage | null => {
  if (
    !Predicate.isObject(raw) ||
    raw.version !== CATALOG_BASE_STAGE_VERSION ||
    !isNonEmptyString(raw.generation) ||
    typeof raw.chunkCount !== "number" ||
    !Number.isInteger(raw.chunkCount) ||
    raw.chunkCount <= 0 ||
    raw.chunkCount > CATALOG_SNAPSHOT_MAX_CHUNKS
  ) {
    return null;
  }
  return {
    version: CATALOG_BASE_STAGE_VERSION,
    generation: raw.generation,
    chunkCount: raw.chunkCount,
  };
};

const splitSnapshotChunks = (serialized: string): Array<string> => {
  if (serialized.length === 0) return [""];
  const chunks: Array<string> = [];
  let start = 0;
  while (start < serialized.length) {
    let end = Math.min(start + CATALOG_SNAPSHOT_MAX_CHUNK_CHARS, serialized.length);
    if (end < serialized.length) {
      const lastCode = serialized.charCodeAt(end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && end - 1 > start) end -= 1;
    }
    chunks.push(serialized.slice(start, end));
    start = end;
  }
  return chunks;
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

const addBaseChunkKeysForGeneration = (
  target: Set<string>,
  keys: CatalogStorageKeys,
  generation: string,
  chunkCount: number,
): void => {
  const bound = Math.min(Math.max(chunkCount, 0), CATALOG_SNAPSHOT_MAX_CHUNKS);
  for (let index = 0; index < bound; index += 1) {
    target.add(baseChunkKeyFor(keys, generation, index));
  }
};

const cleanupBaseGenerationChunks = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  generation: string,
  chunkCount: number,
): void => {
  const keySet = new Set<string>();
  addBaseChunkKeysForGeneration(keySet, keys, generation, chunkCount);
  for (const key of keySet) safeRemoveItem(storage, key);
};

const cleanupUnknownBaseChunks = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  keepGeneration: string | null,
): void => {
  if (storage.listKeys === undefined) return;
  const prefix = baseChunkPrefixFor(keys);
  const keepPrefix =
    keepGeneration === null ? null : `${prefix}${encodeURIComponent(keepGeneration)}.`;
  try {
    for (const key of storage.listKeys()) {
      if (!key.startsWith(prefix)) continue;
      if (keepPrefix !== null && key.startsWith(keepPrefix)) continue;
      safeRemoveItem(storage, key);
    }
  } catch {
    // Optional host key listing is best effort.
  }
};

const cleanupBaseStorage = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  known: ReadonlyArray<{ readonly generation: string; readonly chunkCount: number }> = [],
): void => {
  const keySet = new Set<string>();
  for (const entry of known) {
    addBaseChunkKeysForGeneration(keySet, keys, entry.generation, entry.chunkCount);
  }
  const parsedMeta = parseSnapshotMeta(readJsonValue(storage, keys.snapshotMetaKey));
  if (parsedMeta !== null && parsedMeta.version === CATALOG_CHUNKED_SNAPSHOT_META_VERSION) {
    addBaseChunkKeysForGeneration(
      keySet,
      keys,
      parsedMeta.generation,
      parsedMeta.baseChunks.length,
    );
    if (
      parsedMeta.retiredBaseGeneration !== undefined &&
      parsedMeta.retiredBaseChunkCount !== undefined
    ) {
      addBaseChunkKeysForGeneration(
        keySet,
        keys,
        parsedMeta.retiredBaseGeneration,
        parsedMeta.retiredBaseChunkCount,
      );
    }
  }
  const stage = parseSnapshotStage(readJsonValue(storage, keys.snapshotStageKey));
  if (stage !== null) {
    addBaseChunkKeysForGeneration(keySet, keys, stage.generation, stage.chunkCount);
  }
  if (storage.listKeys !== undefined) {
    try {
      const prefix = baseChunkPrefixFor(keys);
      for (const key of storage.listKeys()) {
        if (key.startsWith(prefix)) keySet.add(key);
      }
    } catch {
      // Optional host key listing is best effort.
    }
  }
  for (const key of keySet) safeRemoveItem(storage, key);
  safeRemoveItem(storage, keys.snapshotStageKey);
};

const cleanupSnapshotStage = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  activeGeneration: string | null,
): void => {
  const rawStageText = safeGetItem(storage, keys.snapshotStageKey);
  if (rawStageText === null) return;
  let rawStage: unknown = null;
  try {
    rawStage = JSON.parse(rawStageText) as unknown;
  } catch {
    rawStage = null;
  }
  const stage = parseSnapshotStage(rawStage);
  if (stage !== null && stage.generation !== activeGeneration) {
    cleanupBaseGenerationChunks(storage, keys, stage.generation, stage.chunkCount);
  }
  safeRemoveItem(storage, keys.snapshotStageKey);
};

const parseCatalogBaseChunks = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  meta: PersistedCatalogChunkedSnapshotMeta,
): Array<Track> | null => {
  const parts = new Array<string>(meta.baseChunks.length);
  for (const ref of meta.baseChunks) {
    const raw = safeGetItem(storage, baseChunkKeyFor(keys, meta.generation, ref.index));
    if (raw === null) return null;
    if (textLength(raw) !== ref.byteCount) return null;
    if (catalogSegmentChecksum(raw) !== ref.checksum) return null;
    parts[ref.index] = raw;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(parts.join("")) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return parseCachedTracks(parsed);
};

const resetCatalogStorage = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  knownBase: ReadonlyArray<{ readonly generation: string; readonly chunkCount: number }> = [],
  knownSegmentKeys: ReadonlySet<string> = new Set(),
): void => {
  cleanupDeltaStorage(storage, keys, knownSegmentKeys);
  cleanupBaseStorage(storage, keys, knownBase);
  safeRemoveItem(storage, keys.snapshotMetaKey);
  safeRemoveItem(storage, keys.cursorMetaKey);
  safeRemoveItem(storage, keys.catalogKey);
  safeRemoveItem(storage, keys.cursorKey);
};

const clearRetiredGeneration = <T extends PersistedCatalogSnapshotMeta>(
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  meta: T,
): T => {
  const retiredGeneration = meta.retiredGeneration;
  const retiredSegmentCount = meta.retiredSegmentCount;
  const retiredBaseGeneration =
    meta.version === CATALOG_CHUNKED_SNAPSHOT_META_VERSION ? meta.retiredBaseGeneration : undefined;
  const retiredBaseChunkCount =
    meta.version === CATALOG_CHUNKED_SNAPSHOT_META_VERSION ? meta.retiredBaseChunkCount : undefined;
  if (retiredGeneration === undefined && retiredBaseGeneration === undefined) {
    return meta;
  }
  if (retiredGeneration !== undefined) {
    cleanupGenerationSegments(
      storage,
      keys,
      retiredGeneration,
      retiredSegmentCount ?? CATALOG_DELTA_MAX_SEGMENTS,
    );
  }
  if (retiredBaseGeneration !== undefined) {
    cleanupBaseGenerationChunks(
      storage,
      keys,
      retiredBaseGeneration,
      retiredBaseChunkCount ?? CATALOG_SNAPSHOT_MAX_CHUNKS,
    );
  }
  const cleared: PersistedCatalogSnapshotMeta =
    meta.version === CATALOG_CHUNKED_SNAPSHOT_META_VERSION
      ? {
          version: CATALOG_CHUNKED_SNAPSHOT_META_VERSION,
          generation: meta.generation,
          cursor: meta.cursor,
          baseChunks: meta.baseChunks,
        }
      : {
          version: CATALOG_SNAPSHOT_META_VERSION,
          generation: meta.generation,
          cursor: meta.cursor,
        };
  safeSetItem(storage, keys.snapshotMetaKey, serializeSnapshotMeta(cleared));
  return cleared as T;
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
  baseChunkCount: 0,
  segments: [],
  deltaCount: 0,
  itemCount: 0,
  byteCount: 0,
  lastDeltaCursor: cursor,
  lastSegmentDeltas: null,
});

const restoredBaseState = (
  generation: string,
  baseCursor: number,
  baseChunkCount = 0,
): PersistedCatalogState => ({
  generation,
  baseCursor,
  baseChunkCount,
  segments: [],
  deltaCount: 0,
  itemCount: 0,
  byteCount: 0,
  lastDeltaCursor: baseCursor,
  lastSegmentDeltas: null,
});

const parseLegacyCatalogText = (rawCatalog: string): Array<Track> | null => {
  let parsedCatalog: unknown;
  try {
    parsedCatalog = JSON.parse(rawCatalog) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(parsedCatalog)) return null;
  return parseCachedTracks(parsedCatalog);
};

const restoreDeltaState = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  generation: string,
  baseCursor: number,
  baseChunkCount: number,
  baseTracks: Array<Track>,
): RestoredCatalogData => {
  const rawManifestText = safeGetItem(storage, keys.deltaManifestKey);
  if (rawManifestText === null) {
    const cursorMeta = parseCursorMeta(readJsonValue(storage, keys.cursorMetaKey));
    const baseMetadataCurrent =
      cursorMeta !== null &&
      cursorMeta.generation === generation &&
      cursorMeta.deltaCount === 0 &&
      cursorMeta.cursor >= baseCursor;
    if (baseMetadataCurrent) {
      // A crash between the first segment write and the manifest leaves only index 0 orphaned.
      safeRemoveItem(storage, deltaSegmentKeyFor(keys, generation, 0, 0));
      safeRemoveItem(storage, deltaSegmentKeyFor(keys, generation, 0, 1));
    } else {
      cleanupGenerationSegments(storage, keys, generation, CATALOG_DELTA_MAX_SEGMENTS);
    }
    const cursor = baseMetadataCurrent && cursorMeta !== null ? cursorMeta.cursor : baseCursor;
    return {
      tracks: baseTracks,
      cursor,
      state: restoredBaseState(generation, baseCursor, baseChunkCount),
    };
  }
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(rawManifestText) as unknown;
  } catch {
    rawManifest = null;
  }
  const manifest = parsePersistedDeltaManifest(rawManifest, generation);
  if (manifest === null) {
    cleanupDeltaStorage(storage, keys, new Set());
    safeRemoveItem(storage, keys.cursorMetaKey);
    return {
      tracks: baseTracks,
      cursor: baseCursor,
      state: restoredBaseState(generation, baseCursor, baseChunkCount),
    };
  }
  const parsedSegments = parsePersistedDeltaSegments(
    storage,
    keys,
    manifest,
    generation,
    baseCursor,
  );
  if (parsedSegments === null) {
    cleanupDeltaStorage(storage, keys, new Set());
    safeRemoveItem(storage, keys.cursorMetaKey);
    return {
      tracks: baseTracks,
      cursor: baseCursor,
      state: restoredBaseState(generation, baseCursor, baseChunkCount),
    };
  }
  cleanupStaleSegmentSlots(storage, keys, generation, manifest.segments);
  const cursorMeta = parseCursorMeta(readJsonValue(storage, keys.cursorMetaKey));
  const restoredCursor =
    cursorMeta !== null &&
    cursorMeta.generation === generation &&
    cursorMeta.deltaCount === manifest.deltaCount &&
    cursorMeta.cursor >= parsedSegments.lastCursor
      ? cursorMeta.cursor
      : parsedSegments.lastCursor;
  return {
    tracks: applyCatalogDeltas(baseTracks, parsedSegments.deltas),
    cursor: restoredCursor,
    state: {
      generation,
      baseCursor,
      baseChunkCount,
      segments: manifest.segments,
      deltaCount: manifest.deltaCount,
      itemCount: manifest.itemCount,
      byteCount: manifest.byteCount,
      lastDeltaCursor: parsedSegments.lastCursor,
      lastSegmentDeltas: parsedSegments.lastSegmentDeltas,
    },
  };
};

const restoreCatalogData = (
  storage: GraceStorageHost,
  keys: CatalogStorageKeys,
  segmented: boolean,
): RestoredCatalogData => {
  if (!segmented) {
    const rawCatalog = safeGetItem(storage, keys.catalogKey);
    if (rawCatalog === null) {
      return { tracks: [], cursor: readLegacyCursor(storage, keys.cursorKey), state: null };
    }
    const baseTracks = parseLegacyCatalogText(rawCatalog);
    if (baseTracks === null) return { tracks: [], cursor: 0, state: null };
    return {
      tracks: baseTracks,
      cursor: readLegacyCursor(storage, keys.cursorKey),
      state: null,
    };
  }
  const rawSnapshotMetaText = safeGetItem(storage, keys.snapshotMetaKey);
  let rawSnapshotMetaValue: unknown = null;
  if (rawSnapshotMetaText !== null) {
    try {
      rawSnapshotMetaValue = JSON.parse(rawSnapshotMetaText) as unknown;
    } catch {
      rawSnapshotMetaValue = null;
    }
  }
  const parsedMeta = rawSnapshotMetaText === null ? null : parseSnapshotMeta(rawSnapshotMetaValue);
  if (rawSnapshotMetaText !== null && parsedMeta === null) {
    // Corrupt snapshot metadata leaves the base catalog at an unknown cursor; restart from zero.
    resetCatalogStorage(storage, keys);
    return { tracks: [], cursor: 0, state: null };
  }
  if (parsedMeta !== null && parsedMeta.version === CATALOG_CHUNKED_SNAPSHOT_META_VERSION) {
    cleanupSnapshotStage(storage, keys, parsedMeta.generation);
    const meta = clearRetiredGeneration(storage, keys, parsedMeta);
    cleanupUnknownBaseChunks(storage, keys, meta.generation);
    const baseTracks = parseCatalogBaseChunks(storage, keys, meta);
    if (baseTracks === null) {
      resetCatalogStorage(storage, keys, [
        { generation: meta.generation, chunkCount: meta.baseChunks.length },
      ]);
      return { tracks: [], cursor: 0, state: null };
    }
    // A chunked manifest supersedes any stale legacy full snapshot left by a crash.
    safeRemoveItem(storage, keys.catalogKey);
    return restoreDeltaState(
      storage,
      keys,
      meta.generation,
      meta.cursor,
      meta.baseChunks.length,
      baseTracks,
    );
  }
  if (parsedMeta !== null) {
    cleanupSnapshotStage(storage, keys, null);
    cleanupUnknownBaseChunks(storage, keys, null);
    const rawCatalog = safeGetItem(storage, keys.catalogKey);
    if (rawCatalog === null) {
      resetCatalogStorage(storage, keys);
      return { tracks: [], cursor: 0, state: null };
    }
    const baseTracks = parseLegacyCatalogText(rawCatalog);
    if (baseTracks === null) {
      resetCatalogStorage(storage, keys);
      return { tracks: [], cursor: 0, state: null };
    }
    const meta = clearRetiredGeneration(storage, keys, parsedMeta);
    return restoreDeltaState(storage, keys, meta.generation, meta.cursor, 0, baseTracks);
  }
  cleanupSnapshotStage(storage, keys, null);
  cleanupUnknownBaseChunks(storage, keys, null);
  const rawCatalog = safeGetItem(storage, keys.catalogKey);
  if (rawCatalog !== null) {
    const baseTracks = parseLegacyCatalogText(rawCatalog);
    if (baseTracks === null) {
      resetCatalogStorage(storage, keys);
      return { tracks: [], cursor: 0, state: null };
    }
    cleanupDeltaStorage(storage, keys, new Set());
    safeRemoveItem(storage, keys.snapshotMetaKey);
    safeRemoveItem(storage, keys.cursorMetaKey);
    const legacyCursor = readLegacyCursor(storage, keys.cursorKey);
    return {
      tracks: baseTracks,
      cursor: legacyCursor,
      state: legacyCatalogState(legacyCursor),
    };
  }
  const rawManifest = safeGetItem(storage, keys.deltaManifestKey);
  if (rawManifest === null && rawSnapshotMetaText === null) {
    return { tracks: [], cursor: readLegacyCursor(storage, keys.cursorKey), state: null };
  }
  resetCatalogStorage(storage, keys);
  return { tracks: [], cursor: 0, state: null };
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
    const knownBase =
      this.state !== null && this.state.generation !== null
        ? [
            {
              generation: this.state.generation,
              chunkCount: this.state.baseChunkCount,
            },
          ]
        : [];
    if (this.segmented) {
      resetCatalogStorage(this.storage, this.keys, knownBase, knownSegments);
    } else {
      cleanupDeltaStorage(this.storage, this.keys, knownSegments);
      safeRemoveItem(this.storage, this.keys.catalogKey);
      safeRemoveItem(this.storage, this.keys.cursorKey);
    }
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
    const previousBaseChunkCount = this.state?.baseChunkCount ?? 0;
    const chunkValues = splitSnapshotChunks(JSON.stringify(tracks));
    if (chunkValues.length === 0 || chunkValues.length > CATALOG_SNAPSHOT_MAX_CHUNKS) return false;
    const activeMeta = parseSnapshotMeta(readJsonValue(this.storage, this.keys.snapshotMetaKey));
    cleanupSnapshotStage(
      this.storage,
      this.keys,
      activeMeta !== null && activeMeta.version === CATALOG_CHUNKED_SNAPSHOT_META_VERSION
        ? activeMeta.generation
        : null,
    );
    const generation = createCatalogGeneration();
    const stage: PersistedCatalogBaseStage = {
      version: CATALOG_BASE_STAGE_VERSION,
      generation,
      chunkCount: chunkValues.length,
    };
    if (!safeSetItem(this.storage, this.keys.snapshotStageKey, JSON.stringify(stage))) return false;
    const chunkRefs = new Array<PersistedCatalogBaseChunkRef>(chunkValues.length);
    for (let index = 0; index < chunkValues.length; index += 1) {
      const value = chunkValues[index]!;
      const chunkKey = baseChunkKeyFor(this.keys, generation, index);
      if (!safeSetItem(this.storage, chunkKey, value)) {
        cleanupBaseGenerationChunks(this.storage, this.keys, generation, chunkValues.length);
        safeRemoveItem(this.storage, this.keys.snapshotStageKey);
        return false;
      }
      chunkRefs[index] = {
        index,
        byteCount: textLength(value),
        checksum: catalogSegmentChecksum(value),
      };
    }
    const meta: PersistedCatalogChunkedSnapshotMeta = {
      version: CATALOG_CHUNKED_SNAPSHOT_META_VERSION,
      generation,
      cursor,
      baseChunks: chunkRefs,
      ...(previousGeneration !== null
        ? { retiredGeneration: previousGeneration, retiredSegmentCount: previousSegmentCount }
        : {}),
      ...(previousGeneration !== null && previousBaseChunkCount > 0
        ? {
            retiredBaseGeneration: previousGeneration,
            retiredBaseChunkCount: previousBaseChunkCount,
          }
        : {}),
    };
    if (!safeSetItem(this.storage, this.keys.snapshotMetaKey, serializeSnapshotMeta(meta))) {
      cleanupBaseGenerationChunks(this.storage, this.keys, generation, chunkValues.length);
      safeRemoveItem(this.storage, this.keys.snapshotStageKey);
      return false;
    }
    this.writeCursor(cursor, generation, 0);
    safeRemoveItem(this.storage, this.keys.snapshotStageKey);
    cleanupDeltaStorage(this.storage, this.keys, staleSegmentKeys);
    if (previousGeneration !== null && previousBaseChunkCount > 0) {
      cleanupBaseGenerationChunks(
        this.storage,
        this.keys,
        previousGeneration,
        previousBaseChunkCount,
      );
    }
    cleanupUnknownBaseChunks(this.storage, this.keys, generation);
    safeRemoveItem(this.storage, this.keys.catalogKey);
    safeSetItem(
      this.storage,
      this.keys.snapshotMetaKey,
      serializeSnapshotMeta({
        version: CATALOG_CHUNKED_SNAPSHOT_META_VERSION,
        generation,
        cursor,
        baseChunks: chunkRefs,
      } satisfies PersistedCatalogChunkedSnapshotMeta),
    );
    this.state = restoredBaseState(generation, cursor, chunkRefs.length);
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
      baseChunkCount: state.baseChunkCount,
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

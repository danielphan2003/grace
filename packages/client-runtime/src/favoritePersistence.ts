// @effect-diagnostics globalFetch:off -- Shared storage snapshot and append-only journal persistence for favorites.
import { isNonEmptyString, type TrackId } from "@grace/contracts";
import * as Predicate from "effect/Predicate";
import { scopedStorageKey, type EnvironmentId } from "./environments.ts";

export const FAVORITE_SNAPSHOT_STORAGE_KEY = "grace.favoriteSnapshot.v1";
export const FAVORITE_JOURNAL_STORAGE_KEY = "grace.favoriteJournal.v1";
export const FAVORITE_JOURNAL_COMPACT_ENTRIES = 128;
export const FAVORITE_JOURNAL_CHECKPOINT_ENTRIES = 512;
export const FAVORITE_JOURNAL_COMPACT_BYTES = 32_768;
export const FAVORITE_JOURNAL_CHECKPOINT_BYTES = 131_072;
export const FAVORITE_JOURNAL_COMPACT_DELAY_MS = 2_000;

const FAVORITE_JOURNAL_REPLAY_WINDOW_LIMIT = 65_536;
const FAVORITE_JOURNAL_SCAN_LIMIT = 4_096;

export interface FavoriteStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly listKeys?: () => ReadonlyArray<string>;
  readonly length?: number;
  key?(index: number): string | null;
}

export const favoriteSnapshotStorageKey = (envId: EnvironmentId, isPrimary: boolean): string =>
  isPrimary ? FAVORITE_SNAPSHOT_STORAGE_KEY : scopedStorageKey(envId, "favoriteSnapshot.v1");

export const favoriteJournalStorageKey = (envId: EnvironmentId, isPrimary: boolean): string =>
  isPrimary ? FAVORITE_JOURNAL_STORAGE_KEY : scopedStorageKey(envId, "favoriteJournal.v1");

const favoriteJournalEntryKey = (journalKey: string, seq: number): string =>
  `${journalKey}.${String(seq)}`;

export interface FavoriteSnapshotData {
  readonly present: boolean;
  readonly journalEpoch: number;
  readonly favoriteIds: ReadonlyArray<TrackId>;
  readonly favoriteAddedAtMs: Map<TrackId, number>;
  readonly hasTimestamps: boolean;
  readonly corrupt: boolean;
}

const emptySnapshot = (): FavoriteSnapshotData => ({
  present: false,
  journalEpoch: 0,
  favoriteIds: [],
  favoriteAddedAtMs: new Map(),
  hasTimestamps: false,
  corrupt: false,
});

const parseFavoriteSnapshot = (raw: string | null): FavoriteSnapshotData => {
  if (raw === null) return emptySnapshot();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      !Predicate.isObject(parsed) ||
      (parsed.v !== undefined && parsed.v !== 1) ||
      !Array.isArray(parsed.favoriteIds) ||
      !parsed.favoriteIds.every(isNonEmptyString)
    ) {
      return { ...emptySnapshot(), present: true, corrupt: true };
    }
    const favoriteIds = parsed.favoriteIds as unknown as ReadonlyArray<TrackId>;
    const journalEpoch =
      typeof parsed.journalEpoch === "number" &&
      Number.isInteger(parsed.journalEpoch) &&
      parsed.journalEpoch >= 0
        ? parsed.journalEpoch
        : 0;
    const hasTimestamps = Object.prototype.hasOwnProperty.call(parsed, "favoriteAddedAtMs");
    if (hasTimestamps && !Predicate.isObject(parsed.favoriteAddedAtMs)) {
      return {
        present: true,
        journalEpoch,
        favoriteIds,
        favoriteAddedAtMs: new Map(),
        hasTimestamps: false,
        corrupt: true,
      };
    }
    const favoriteAddedAtMs = new Map<TrackId, number>();
    if (hasTimestamps && Predicate.isObject(parsed.favoriteAddedAtMs)) {
      for (const [id, ts] of Object.entries(parsed.favoriteAddedAtMs)) {
        if (isNonEmptyString(id) && typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
          favoriteAddedAtMs.set(id as TrackId, ts);
        }
      }
    }
    return {
      present: true,
      journalEpoch,
      favoriteIds,
      favoriteAddedAtMs,
      hasTimestamps,
      corrupt: false,
    };
  } catch {
    return { ...emptySnapshot(), present: true, corrupt: true };
  }
};

export const readFavoriteSnapshot = (
  storage: FavoriteStorage | null,
  snapshotKey: string,
): FavoriteSnapshotData => {
  if (storage === null) return emptySnapshot();
  try {
    return parseFavoriteSnapshot(storage.getItem(snapshotKey));
  } catch {
    return { ...emptySnapshot(), present: true, corrupt: true };
  }
};

export const writeFavoriteSnapshot = (
  storage: FavoriteStorage | null,
  snapshotKey: string,
  favoriteIds: ReadonlyArray<TrackId>,
  favoriteAddedAtMs: ReadonlyMap<TrackId, number>,
  journalEpoch: number,
): boolean => {
  if (storage === null) return false;
  const serializedTimestamps: Record<string, number> = {};
  for (const [id, ts] of favoriteAddedAtMs) {
    if (Number.isFinite(ts) && ts > 0) serializedTimestamps[id] = ts;
  }
  const payload = JSON.stringify({
    v: 1,
    journalEpoch,
    favoriteIds,
    favoriteAddedAtMs: serializedTimestamps,
  });
  try {
    storage.setItem(snapshotKey, payload);
    return true;
  } catch {
    return false;
  }
};

export interface FavoriteJournalEntry {
  readonly trackId: TrackId;
  readonly favorite: boolean;
  readonly updatedAtMs: number;
}

export interface FavoriteJournalReplace {
  readonly replaceFavoriteIds: ReadonlyArray<TrackId>;
  readonly replaceFavoriteAddedAtMs: ReadonlyMap<TrackId, number>;
}

export type FavoriteJournalRecord = FavoriteJournalEntry | FavoriteJournalReplace;

const isReplaceRecord = (record: FavoriteJournalRecord): record is FavoriteJournalReplace =>
  "replaceFavoriteIds" in record;

export const encodeFavoriteJournalEntry = (entry: FavoriteJournalRecord): string => {
  if (isReplaceRecord(entry)) {
    const timestamps: Record<string, number> = {};
    for (const [id, ts] of entry.replaceFavoriteAddedAtMs) {
      if (Number.isFinite(ts) && ts > 0) timestamps[id] = ts;
    }
    return JSON.stringify(["replace", entry.replaceFavoriteIds, timestamps]);
  }
  return JSON.stringify([entry.trackId, entry.favorite ? 1 : 0, entry.updatedAtMs]);
};

const parseFavoriteJournalEntry = (raw: string): FavoriteJournalRecord | null => {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    if (parsed[0] === "replace") {
      if (!Array.isArray(parsed[1]) || !parsed[1].every(isNonEmptyString)) return null;
      if (!Predicate.isObject(parsed[2])) return null;
      const favoriteAddedAtMs = new Map<TrackId, number>();
      for (const [id, ts] of Object.entries(parsed[2])) {
        if (isNonEmptyString(id) && typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
          favoriteAddedAtMs.set(id as TrackId, ts);
        }
      }
      return {
        replaceFavoriteIds: parsed[1] as unknown as ReadonlyArray<TrackId>,
        replaceFavoriteAddedAtMs: favoriteAddedAtMs,
      };
    }
    if (
      !isNonEmptyString(parsed[0]) ||
      (parsed[1] !== 0 && parsed[1] !== 1) ||
      typeof parsed[2] !== "number" ||
      !Number.isFinite(parsed[2])
    ) {
      return null;
    }
    return {
      trackId: parsed[0] as TrackId,
      favorite: parsed[1] === 1,
      updatedAtMs: parsed[2],
    };
  } catch {
    return null;
  }
};

export interface FavoriteJournalRead {
  readonly epoch: number;
  readonly entries: ReadonlyArray<FavoriteJournalRecord>;
  readonly baseSeq: number;
  readonly maxSeq: number;
  readonly bytes: number;
  readonly corrupt: boolean;
  readonly baselineCorrupt: boolean;
  readonly staleEpoch: boolean;
  readonly overflow: boolean;
}

const emptyJournalRead = (
  epoch: number,
  corrupt = false,
  staleEpoch = false,
): FavoriteJournalRead => ({
  epoch,
  entries: [],
  baseSeq: 0,
  maxSeq: 0,
  bytes: 0,
  corrupt,
  baselineCorrupt: false,
  staleEpoch,
  overflow: false,
});

interface JournalMeta {
  readonly epoch: number;
  readonly baseSeq: number;
  readonly seq: number;
}

const parseJournalMeta = (raw: string | null): JournalMeta | null => {
  if (raw === null) return null;
  const match = /^(\d+):(\d+)(?::(\d+))?$/u.exec(raw.trim());
  if (match === null) return null;
  const epoch = Number(match[1]);
  const first = Number(match[2]);
  const seq = match[3] === undefined ? first : Number(match[3]);
  const baseSeq = match[3] === undefined ? 0 : first;
  if (
    !Number.isSafeInteger(epoch) ||
    !Number.isSafeInteger(baseSeq) ||
    !Number.isSafeInteger(seq) ||
    epoch < 0 ||
    baseSeq < 0 ||
    seq < 0 ||
    baseSeq > seq
  ) {
    return null;
  }
  return { epoch, baseSeq, seq };
};

export const readFavoriteJournalMeta = (
  storage: FavoriteStorage | null,
  journalKey: string,
): JournalMeta | null => {
  if (storage === null) return null;
  try {
    return parseJournalMeta(storage.getItem(journalKey));
  } catch {
    return null;
  }
};

const enumeratedJournalSeqs = (
  storage: FavoriteStorage,
  journalKey: string,
): ReadonlyArray<number> | null => {
  const prefix = `${journalKey}.`;
  const seqs: Array<number> = [];
  if (typeof storage.listKeys === "function") {
    let keys: ReadonlyArray<string>;
    try {
      keys = storage.listKeys();
    } catch {
      return null;
    }
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue;
      const seq = Number(key.slice(prefix.length));
      if (Number.isSafeInteger(seq) && seq > 0) seqs.push(seq);
    }
    seqs.sort((a, b) => a - b);
    return seqs;
  }
  if (typeof storage.key !== "function" || typeof storage.length !== "number") return null;
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key === null || !key.startsWith(prefix)) continue;
    const seq = Number(key.slice(prefix.length));
    if (Number.isSafeInteger(seq) && seq > 0) seqs.push(seq);
  }
  seqs.sort((a, b) => a - b);
  return seqs;
};

const scannedJournalSeqs = (storage: FavoriteStorage, journalKey: string): Array<number> => {
  const enumerated = enumeratedJournalSeqs(storage, journalKey);
  if (enumerated !== null) return [...enumerated];
  const seqs: Array<number> = [];
  for (let seq = 1; seq <= FAVORITE_JOURNAL_SCAN_LIMIT; seq += 1) {
    try {
      if (storage.getItem(favoriteJournalEntryKey(journalKey, seq)) !== null) {
        seqs.push(seq);
      }
    } catch {
      break;
    }
  }
  return seqs;
};

const readEntriesAtSeqs = (
  storage: FavoriteStorage,
  journalKey: string,
  seqs: ReadonlyArray<number>,
  baseSeq: number,
  epoch: number,
): FavoriteJournalRead => {
  if (seqs.length > FAVORITE_JOURNAL_REPLAY_WINDOW_LIMIT) {
    return {
      epoch,
      entries: [],
      baseSeq,
      maxSeq: seqs[seqs.length - 1] ?? 0,
      bytes: 0,
      corrupt: true,
      baselineCorrupt: false,
      staleEpoch: false,
      overflow: true,
    };
  }
  const entries: Array<FavoriteJournalRecord> = [];
  let corrupt = false;
  let baselineCorrupt = false;
  let bytes = 0;
  for (const seq of seqs) {
    let raw: string | null = null;
    try {
      raw = storage.getItem(favoriteJournalEntryKey(journalKey, seq));
    } catch {
      corrupt = true;
      if (seq === baseSeq) baselineCorrupt = true;
      continue;
    }
    if (raw === null) {
      corrupt = true;
      if (seq === baseSeq) baselineCorrupt = true;
      continue;
    }
    const entry = parseFavoriteJournalEntry(raw);
    if (entry === null) {
      corrupt = true;
      if (seq === baseSeq) baselineCorrupt = true;
      continue;
    }
    entries.push(entry);
    bytes += raw.length;
  }
  return {
    epoch,
    entries,
    baseSeq,
    maxSeq: seqs[seqs.length - 1] ?? 0,
    bytes,
    corrupt,
    baselineCorrupt,
    staleEpoch: false,
    overflow: false,
  };
};

export const readFavoriteJournal = (
  storage: FavoriteStorage | null,
  journalKey: string,
  expectedEpoch: number,
): FavoriteJournalRead => {
  if (storage === null) return emptyJournalRead(expectedEpoch);
  try {
    const metaRaw = storage.getItem(journalKey);
    let corrupt = false;
    const meta = parseJournalMeta(metaRaw);
    if (metaRaw !== null && meta === null) {
      corrupt = true;
      const seqs = scannedJournalSeqs(storage, journalKey);
      if (seqs.length === 0) return emptyJournalRead(expectedEpoch, true);
      const read = readEntriesAtSeqs(storage, journalKey, seqs, seqs[0]!, expectedEpoch);
      return { ...read, corrupt: true };
    }
    if (meta === null) {
      const seqs = scannedJournalSeqs(storage, journalKey);
      if (seqs.length === 0) return emptyJournalRead(expectedEpoch);
      return readEntriesAtSeqs(storage, journalKey, seqs, seqs[0]!, expectedEpoch);
    }
    if (meta.epoch !== expectedEpoch) {
      return {
        epoch: expectedEpoch,
        entries: [],
        baseSeq: 0,
        maxSeq: 0,
        bytes: 0,
        corrupt,
        baselineCorrupt: false,
        staleEpoch: true,
        overflow: false,
      };
    }
    if (meta.seq === 0) {
      return {
        epoch: meta.epoch,
        entries: [],
        baseSeq: 0,
        maxSeq: 0,
        bytes: 0,
        corrupt,
        baselineCorrupt: false,
        staleEpoch: false,
        overflow: false,
      };
    }
    const baseSeq = meta.baseSeq > 0 ? meta.baseSeq : 1;
    const windowSize = meta.seq - baseSeq + 1;
    if (windowSize > FAVORITE_JOURNAL_REPLAY_WINDOW_LIMIT) {
      return {
        epoch: meta.epoch,
        entries: [],
        baseSeq,
        maxSeq: meta.seq,
        bytes: 0,
        corrupt: true,
        baselineCorrupt: false,
        staleEpoch: false,
        overflow: true,
      };
    }
    const seqs: Array<number> = [];
    for (let seq = baseSeq; seq <= meta.seq; seq += 1) seqs.push(seq);
    const read = readEntriesAtSeqs(storage, journalKey, seqs, baseSeq, meta.epoch);
    return { ...read, corrupt: corrupt || read.corrupt };
  } catch {
    return emptyJournalRead(expectedEpoch, true);
  }
};

export const writeFavoriteJournalMeta = (
  storage: FavoriteStorage | null,
  journalKey: string,
  epoch: number,
  seq: number,
  baseSeq = 0,
): boolean => {
  if (storage === null) return false;
  try {
    storage.setItem(
      journalKey,
      baseSeq > 0
        ? `${String(epoch)}:${String(baseSeq)}:${String(seq)}`
        : `${String(epoch)}:${String(seq)}`,
    );
    return true;
  } catch {
    return false;
  }
};

export const writeFavoriteJournalEntry = (
  storage: FavoriteStorage | null,
  journalKey: string,
  seq: number,
  payload: string,
): boolean => {
  if (storage === null) return false;
  try {
    storage.setItem(favoriteJournalEntryKey(journalKey, seq), payload);
    return true;
  } catch {
    return false;
  }
};

export const pruneFavoriteJournalEntries = (
  storage: FavoriteStorage | null,
  journalKey: string,
  fromSeq: number,
  beforeSeq: number,
): void => {
  if (storage === null || beforeSeq <= fromSeq) return;
  const enumerated = enumeratedJournalSeqs(storage, journalKey);
  if (enumerated !== null) {
    for (const seq of enumerated) {
      if (seq >= beforeSeq) continue;
      try {
        storage.removeItem(favoriteJournalEntryKey(journalKey, seq));
      } catch {
        // Checkpoint metadata already ignores pruned keys; cleanup is best effort.
      }
    }
    return;
  }
  const start = Math.max(1, fromSeq);
  const limit = Math.min(beforeSeq, start + FAVORITE_JOURNAL_REPLAY_WINDOW_LIMIT);
  for (let seq = start; seq < limit; seq += 1) {
    try {
      storage.removeItem(favoriteJournalEntryKey(journalKey, seq));
    } catch {
      // Checkpoint metadata already ignores pruned keys; cleanup is best effort.
    }
  }
};

export const removeFavoriteJournal = (
  storage: FavoriteStorage | null,
  journalKey: string,
  fromSeq: number,
  maxSeq: number,
): void => {
  if (storage === null) return;
  const enumerated = enumeratedJournalSeqs(storage, journalKey);
  if (enumerated !== null) {
    for (const seq of enumerated) {
      try {
        storage.removeItem(favoriteJournalEntryKey(journalKey, seq));
      } catch {
        // Best-effort cleanup; the stale epoch metadata is removed last.
      }
    }
  } else {
    const startSeq = Math.max(1, fromSeq);
    const limit = Math.min(maxSeq, startSeq + FAVORITE_JOURNAL_REPLAY_WINDOW_LIMIT - 1);
    for (let seq = startSeq; seq <= limit; seq += 1) {
      try {
        storage.removeItem(favoriteJournalEntryKey(journalKey, seq));
      } catch {
        // Best-effort cleanup; the stale epoch metadata is removed last.
      }
    }
  }
  // Remove metadata last: a crash during cleanup leaves an epoch that the new snapshot ignores,
  // never orphaned entry keys that could replay onto the compacted base.
  try {
    storage.removeItem(journalKey);
  } catch {
    // Snapshot epoch makes stale journal metadata harmless.
  }
};

export const removeStaleFavoriteJournal = (
  storage: FavoriteStorage | null,
  journalKey: string,
): void => {
  if (storage === null) return;
  const meta = readFavoriteJournalMeta(storage, journalKey);
  if (meta !== null) {
    removeFavoriteJournal(storage, journalKey, meta.baseSeq > 0 ? meta.baseSeq : 1, meta.seq);
    return;
  }
  const seqs = scannedJournalSeqs(storage, journalKey);
  for (const seq of seqs) {
    try {
      storage.removeItem(favoriteJournalEntryKey(journalKey, seq));
    } catch {
      // Best-effort cleanup; stale entry keys are ignored by the snapshot epoch.
    }
  }
  try {
    storage.removeItem(journalKey);
  } catch {
    // Stale metadata is harmless once entries are gone.
  }
};

export const replayFavoriteJournal = (
  entries: ReadonlyArray<FavoriteJournalRecord>,
  baseFavoriteIds: Iterable<TrackId>,
  baseTimestamps: ReadonlyMap<TrackId, number>,
): {
  readonly favoriteIds: Set<TrackId>;
  readonly favoriteAddedAtMs: Map<TrackId, number>;
} => {
  let favoriteIds = new Set<TrackId>(baseFavoriteIds);
  let favoriteAddedAtMs = new Map<TrackId, number>(baseTimestamps);
  for (const entry of entries) {
    if (isReplaceRecord(entry)) {
      favoriteIds = new Set<TrackId>(entry.replaceFavoriteIds);
      favoriteAddedAtMs = new Map<TrackId, number>(entry.replaceFavoriteAddedAtMs);
      continue;
    }
    if (entry.favorite) {
      favoriteIds.add(entry.trackId);
      if (entry.updatedAtMs > 0) {
        favoriteAddedAtMs.set(entry.trackId, entry.updatedAtMs);
      }
    } else {
      favoriteIds.delete(entry.trackId);
      favoriteAddedAtMs.delete(entry.trackId);
    }
  }
  return { favoriteIds, favoriteAddedAtMs };
};

// @effect-diagnostics globalFetch:off -- localStorage snapshot and append-only journal persistence for favorites.
import { scopedStorageKey, type EnvironmentId } from "@grace/client-runtime";
import { isNonEmptyString, type TrackId } from "@grace/contracts";
import * as Predicate from "effect/Predicate";

export const FAVORITE_SNAPSHOT_STORAGE_KEY = "grace.favoriteSnapshot.v1";
export const FAVORITE_JOURNAL_STORAGE_KEY = "grace.favoriteJournal.v1";
export const FAVORITE_JOURNAL_COMPACT_ENTRIES = 128;
export const FAVORITE_JOURNAL_COMPACT_DELAY_MS = 2_000;

const FAVORITE_JOURNAL_REPLAY_LIMIT = 4_096;
const FAVORITE_JOURNAL_SCAN_LIMIT = 512;

export interface FavoriteStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

export const currentWebStorage = (): FavoriteStorage | null => {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
};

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
    const hasTimestamps = Object.hasOwn(parsed, "favoriteAddedAtMs");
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
  readonly maxSeq: number;
  readonly corrupt: boolean;
  readonly staleEpoch: boolean;
}

const parseJournalMeta = (
  raw: string | null,
): { readonly epoch: number; readonly seq: number } | null => {
  if (raw === null) return null;
  const match = /^(\d+):(\d+)$/u.exec(raw.trim());
  if (match === null) return null;
  const epoch = Number(match[1]);
  const seq = Number(match[2]);
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(seq) || epoch < 0 || seq < 0) {
    return null;
  }
  return { epoch, seq };
};

export const readFavoriteJournalMeta = (
  storage: FavoriteStorage | null,
  journalKey: string,
): { readonly epoch: number; readonly seq: number } | null => {
  if (storage === null) return null;
  try {
    return parseJournalMeta(storage.getItem(journalKey));
  } catch {
    return null;
  }
};

const scannedJournalSeq = (storage: FavoriteStorage, journalKey: string): number => {
  const prefix = `${journalKey}.`;
  if (typeof storage.key === "function" && typeof storage.length === "number") {
    let maxSeq = 0;
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key === null || !key.startsWith(prefix)) continue;
      const seq = Number(key.slice(prefix.length));
      if (Number.isSafeInteger(seq) && seq > maxSeq) maxSeq = seq;
    }
    return Math.min(maxSeq, FAVORITE_JOURNAL_REPLAY_LIMIT);
  }
  let maxSeq = 0;
  for (let seq = 1; seq <= FAVORITE_JOURNAL_SCAN_LIMIT; seq += 1) {
    try {
      if (storage.getItem(favoriteJournalEntryKey(journalKey, seq)) !== null) {
        maxSeq = seq;
      }
    } catch {
      break;
    }
  }
  return maxSeq;
};

export const readFavoriteJournal = (
  storage: FavoriteStorage | null,
  journalKey: string,
  expectedEpoch: number,
): FavoriteJournalRead => {
  if (storage === null) {
    return { epoch: expectedEpoch, entries: [], maxSeq: 0, corrupt: false, staleEpoch: false };
  }
  try {
    const metaRaw = storage.getItem(journalKey);
    let corrupt = false;
    let meta = parseJournalMeta(metaRaw);
    if (metaRaw !== null && meta === null) {
      corrupt = true;
      meta = { epoch: expectedEpoch, seq: scannedJournalSeq(storage, journalKey) };
    }
    if (meta === null) {
      let hasAnyEntry = false;
      try {
        hasAnyEntry = storage.getItem(favoriteJournalEntryKey(journalKey, 1)) !== null;
      } catch {
        hasAnyEntry = false;
      }
      if (!hasAnyEntry) {
        return { epoch: expectedEpoch, entries: [], maxSeq: 0, corrupt: false, staleEpoch: false };
      }
      corrupt = true;
      meta = { epoch: expectedEpoch, seq: scannedJournalSeq(storage, journalKey) };
    }
    if (meta.epoch !== expectedEpoch) {
      return {
        epoch: expectedEpoch,
        entries: [],
        maxSeq: 0,
        corrupt,
        staleEpoch: true,
      };
    }
    if (meta.seq > FAVORITE_JOURNAL_REPLAY_LIMIT) corrupt = true;
    const seqLimit = Math.min(meta.seq, FAVORITE_JOURNAL_REPLAY_LIMIT);
    const entries: Array<FavoriteJournalRecord> = [];
    for (let seq = 1; seq <= seqLimit; seq += 1) {
      let raw: string | null = null;
      try {
        raw = storage.getItem(favoriteJournalEntryKey(journalKey, seq));
      } catch {
        corrupt = true;
        continue;
      }
      if (raw === null) {
        corrupt = true;
        continue;
      }
      const entry = parseFavoriteJournalEntry(raw);
      if (entry === null) {
        corrupt = true;
        continue;
      }
      entries.push(entry);
    }
    return { epoch: meta.epoch, entries, maxSeq: meta.seq, corrupt, staleEpoch: false };
  } catch {
    return { epoch: expectedEpoch, entries: [], maxSeq: 0, corrupt: true, staleEpoch: false };
  }
};

export const writeFavoriteJournalMeta = (
  storage: FavoriteStorage | null,
  journalKey: string,
  epoch: number,
  seq: number,
): boolean => {
  if (storage === null) return false;
  try {
    storage.setItem(journalKey, `${String(epoch)}:${String(seq)}`);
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

export const removeFavoriteJournal = (
  storage: FavoriteStorage | null,
  journalKey: string,
  maxSeq: number,
): void => {
  if (storage === null) return;
  try {
    storage.removeItem(journalKey);
  } catch {
    // Snapshot epoch makes stale journal metadata harmless; continue clearing entries.
  }
  const seqLimit = Math.min(maxSeq, FAVORITE_JOURNAL_REPLAY_LIMIT);
  for (let seq = 1; seq <= seqLimit; seq += 1) {
    try {
      storage.removeItem(favoriteJournalEntryKey(journalKey, seq));
    } catch {
      // Best-effort cleanup; stale entry keys are ignored by the snapshot epoch.
    }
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

import type { Track, TrackId } from "@grace/contracts";
import * as Predicate from "effect/Predicate";

export type OfflinePolicyId = "custom" | "favorites" | "recent" | "favorites_and_recent";

const RECENT_OFFLINE_LIMIT = 25;

/**
 * Unupgraded YouTube on-demand tracks (`od_*` / `yt_*`, including environment-scoped
 * `env_...::od_*` IDs) are skipped by automatic offline policies until the server
 * upgrades them to a library FLAC (`trk_*`), preventing repeated failed YouTube
 * stream requests during background reconciliation.
 */
function isUnupgradedOnDemandId(id: string): boolean {
  const sep = id.indexOf("::");
  const raw = sep >= 0 ? id.slice(sep + 2) : id;
  return raw.startsWith("od_") || raw.startsWith("yt_");
}

const validTrackIdsCache = new WeakMap<ReadonlyArray<Track>, Set<TrackId>>();

function validOfflineTrackIds(tracks: ReadonlyArray<Track>): Set<TrackId> {
  const cached = validTrackIdsCache.get(tracks);
  if (cached !== undefined) return cached;
  const valid = new Set<TrackId>();
  for (let i = 0; i < tracks.length; i += 1) {
    const id = tracks[i]!.id;
    if (!isUnupgradedOnDemandId(id)) {
      valid.add(id);
    }
  }
  validTrackIdsCache.set(tracks, valid);
  return valid;
}

export function computeDesiredOfflineTrackIds(
  policy: OfflinePolicyId,
  tracks: ReadonlyArray<Track>,
  favoriteIds: ReadonlySet<TrackId>,
  recentTrackIds: ReadonlyArray<TrackId>,
): ReadonlyArray<TrackId> {
  if (policy === "custom") return [];
  const trackIds = validOfflineTrackIds(tracks);
  const desired = new Set<TrackId>();
  if (policy === "favorites" || policy === "favorites_and_recent") {
    for (const id of favoriteIds) {
      if (trackIds.has(id)) desired.add(id);
    }
  }
  if (policy === "recent" || policy === "favorites_and_recent") {
    let added = 0;
    for (const trackId of recentTrackIds) {
      if (added >= RECENT_OFFLINE_LIMIT) break;
      if (trackIds.has(trackId)) {
        desired.add(trackId);
        added += 1;
      }
    }
  }
  return [...desired];
}

/**
 * Deterministic signature over the exact desired track IDs (not just counts),
 * so in-place ID replacements (such as an on-demand `od_*` track upgrading to
 * a library FLAC `trk_*` track with the same total favorite count) always
 * trigger offline policy reconciliation.
 */
export function computeOfflinePolicySignature(
  policy: OfflinePolicyId,
  desiredIds: ReadonlyArray<TrackId>,
): string {
  let hash = 2_166_136_261;
  for (const id of desiredIds) {
    for (let i = 0; i < id.length; i += 1) {
      hash ^= id.charCodeAt(i);
      hash = Math.imul(hash, 16_777_619);
    }
    hash ^= 0x1f;
    hash = Math.imul(hash, 16_777_619);
  }
  return `${policy}|${desiredIds.length}|${(hash >>> 0).toString(16)}`;
}

export interface OfflinePolicyReconcilePlan {
  readonly staleManagedIds: ReadonlyArray<string>;
  readonly unpinIds: ReadonlyArray<TrackId>;
  readonly pendingPinIds: ReadonlyArray<TrackId>;
  readonly completedCount: number;
  readonly total: number;
}

export function planOfflinePolicyReconcile(input: {
  readonly desiredIds: ReadonlyArray<TrackId>;
  readonly pinnedTrackIds: ReadonlySet<TrackId>;
  readonly pinningTrackIds: ReadonlySet<TrackId>;
  readonly managedPins: ReadonlySet<string>;
}): OfflinePolicyReconcilePlan {
  const desiredSet = new Set<string>(input.desiredIds);
  const staleManagedIds: Array<string> = [];
  const unpinIds: Array<TrackId> = [];

  for (const id of input.managedPins) {
    if (!desiredSet.has(id)) {
      staleManagedIds.push(id);
      if (input.pinnedTrackIds.has(id as TrackId)) {
        unpinIds.push(id as TrackId);
      }
    }
  }

  const pendingPinIds: Array<TrackId> = [];
  let completedCount = 0;
  for (const id of input.desiredIds) {
    if (input.pinnedTrackIds.has(id)) {
      completedCount += 1;
    } else if (!input.pinningTrackIds.has(id)) {
      pendingPinIds.push(id);
    }
  }

  return {
    staleManagedIds,
    unpinIds,
    pendingPinIds,
    completedCount,
    total: input.desiredIds.length,
  };
}

export const POLICY_MANAGED_PINS_FLUSH_BATCH = 512;
export const POLICY_MANAGED_PINS_JOURNAL_BATCH = 32;
export const POLICY_MANAGED_PINS_MANIFEST_KEY = "grace.offline.policy_pins.v1";
export const POLICY_MANAGED_PINS_CHUNK_KEY_PREFIX = `${POLICY_MANAGED_PINS_MANIFEST_KEY}.chunk.`;

const POLICY_MANAGED_PINS_MANIFEST_VERSION = 2;
const POLICY_MANAGED_PINS_CHUNK_VERSION = 1;

interface PolicyManagedPinsStorage {
  getItem(key: string): string | null | undefined;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface PolicyManagedPinsManifest {
  readonly version: typeof POLICY_MANAGED_PINS_MANIFEST_VERSION;
  readonly chunks: ReadonlyArray<number>;
  readonly nextChunkKey?: number;
  readonly retired?: ReadonlyArray<number>;
}

interface ManagedPinChunk {
  readonly keyId: number;
  readonly ids: ReadonlyArray<string>;
}

function isManagedPinId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function hashManagedPinChunkIds(ids: ReadonlyArray<string>): string {
  let hash = 2_166_136_261;
  for (const id of ids) {
    for (let i = 0; i < id.length; i += 1) {
      hash ^= id.charCodeAt(i);
      hash = Math.imul(hash, 16_777_619);
    }
    hash ^= 0x1f;
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0).toString(16);
}

/**
 * Keeps the managed pin set in memory and persists additions as immutable
 * chunks referenced by a small manifest. Small journal chunks are written
 * between manifest checkpoints so abrupt process death loses at most one
 * journal batch, and every chunk write is retryable and crash-consistent.
 */
export class PolicyManagedPinsPersister {
  private readonly storage: PolicyManagedPinsStorage;
  private readonly manifestKey: string;
  private readonly chunkKeyPrefix: string;
  private readonly chunkSize: number;
  private readonly flushBatch: number;
  private readonly journalBatch: number;
  private readonly idsSet = new Set<string>();
  private readonly persistedIds = new Set<string>();
  private readonly pendingAdds = new Set<string>();
  private readonly pendingDeletes = new Set<string>();
  private readonly retiredChunkKeyIds = new Set<number>();
  private chunks: Array<ManagedPinChunk> = [];
  private highestChunkKeyId = -1;
  private uncommittedJournalIds = 0;
  private repairNeeded = false;
  private manifestDirty = false;
  private dirty = false;
  private busy = false;
  private mutationVersion = 0;

  constructor(options: {
    readonly storage: PolicyManagedPinsStorage;
    readonly manifestKey?: string;
    readonly chunkKeyPrefix?: string;
    readonly chunkSize?: number;
    readonly flushBatch?: number;
    readonly journalBatch?: number;
  }) {
    this.storage = options.storage;
    this.manifestKey = options.manifestKey ?? POLICY_MANAGED_PINS_MANIFEST_KEY;
    this.chunkKeyPrefix = options.chunkKeyPrefix ?? `${this.manifestKey}.chunk.`;
    this.chunkSize = Math.min(
      POLICY_MANAGED_PINS_FLUSH_BATCH,
      Math.max(1, Math.floor(options.chunkSize ?? POLICY_MANAGED_PINS_FLUSH_BATCH)),
    );
    this.flushBatch = Math.max(
      1,
      Math.floor(options.flushBatch ?? POLICY_MANAGED_PINS_FLUSH_BATCH),
    );
    this.journalBatch = Math.min(
      POLICY_MANAGED_PINS_FLUSH_BATCH,
      this.flushBatch,
      Math.max(1, Math.floor(options.journalBatch ?? POLICY_MANAGED_PINS_JOURNAL_BATCH)),
    );
    this.load();
  }

  get ids(): ReadonlySet<string> {
    return this.idsSet;
  }

  add(id: string): void {
    if (this.idsSet.has(id)) return;
    this.idsSet.add(id);
    if (this.persistedIds.has(id)) {
      this.pendingDeletes.delete(id);
    } else {
      this.pendingAdds.add(id);
    }
    this.mutationVersion += 1;
    this.dirty = this.hasPendingChanges();
    if (!this.busy) this.persistProgress();
  }

  delete(id: string): void {
    if (!this.idsSet.delete(id)) return;
    if (this.persistedIds.has(id)) {
      this.pendingDeletes.add(id);
    } else {
      this.pendingAdds.delete(id);
    }
    this.mutationVersion += 1;
    this.dirty = this.hasPendingChanges();
  }

  clear(): void {
    if (this.idsSet.size === 0) return;
    for (const id of this.idsSet) {
      this.idsSet.delete(id);
      if (this.persistedIds.has(id)) {
        this.pendingDeletes.add(id);
      } else {
        this.pendingAdds.delete(id);
      }
    }
    this.mutationVersion += 1;
    this.dirty = this.hasPendingChanges();
  }

  flush(): void {
    if (this.busy || (!this.dirty && !this.repairNeeded)) return;
    this.busy = true;
    try {
      this.flushLoop();
    } finally {
      this.busy = false;
    }
  }

  private persistProgress(): void {
    if (this.busy) return;
    this.busy = true;
    try {
      while (true) {
        if (this.pendingAdds.size >= this.flushBatch) {
          this.flushLoop();
          continue;
        }
        if (this.repairNeeded && this.pendingAdds.size >= this.journalBatch) {
          this.flushLoop();
          continue;
        }
        if (
          !this.repairNeeded &&
          this.pendingAdds.size >= this.journalBatch &&
          this.uncommittedJournalIds < this.flushBatch
        ) {
          this.appendJournalChunk();
          continue;
        }
        if (this.uncommittedJournalIds >= this.flushBatch) {
          this.flushLoop();
          continue;
        }
        break;
      }
    } finally {
      this.busy = false;
    }
  }

  private flushLoop(): void {
    while (this.dirty || this.repairNeeded) {
      this.flushOnce();
    }
  }

  private chunkKey(keyId: number): string {
    return `${this.chunkKeyPrefix}${keyId}`;
  }

  private encodeChunk(keyId: number, ids: ReadonlyArray<string>, journal = false): string {
    return JSON.stringify({
      v: POLICY_MANAGED_PINS_CHUNK_VERSION,
      k: keyId,
      ids,
      h: hashManagedPinChunkIds(ids),
      ...(journal ? { j: true } : {}),
    });
  }

  private decodeChunkRecord(
    keyId: number,
  ): { readonly ids: ReadonlyArray<string>; readonly journal: boolean } | null {
    const raw = this.storage.getItem(this.chunkKey(keyId));
    if (raw === null || raw === undefined || raw.length === 0) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!Predicate.isObject(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.v !== POLICY_MANAGED_PINS_CHUNK_VERSION || obj.k !== keyId) return null;
    if (obj.j !== undefined && typeof obj.j !== "boolean") return null;
    if (!Array.isArray(obj.ids)) return null;
    if (obj.ids.length === 0 || obj.ids.length > POLICY_MANAGED_PINS_FLUSH_BATCH) return null;
    const ids: Array<string> = [];
    const seen = new Set<string>();
    for (const item of obj.ids) {
      if (!isManagedPinId(item) || seen.has(item)) return null;
      seen.add(item);
      ids.push(item);
    }
    if (obj.h !== hashManagedPinChunkIds(ids)) return null;
    return { ids, journal: obj.j === true };
  }

  private isManifest(value: unknown): value is PolicyManagedPinsManifest {
    if (!Predicate.isObject(value)) return false;
    const obj = value as Record<string, unknown>;
    if (obj.version !== POLICY_MANAGED_PINS_MANIFEST_VERSION) return false;
    if (!Array.isArray(obj.chunks)) return false;
    const seen = new Set<number>();
    for (const item of obj.chunks) {
      if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 0 || seen.has(item)) {
        return false;
      }
      seen.add(item);
    }
    return true;
  }

  private parseRetiredList(value: unknown): ReadonlyArray<number> | null {
    if (value === undefined) return [];
    if (!Array.isArray(value)) return null;
    const seen = new Set<number>();
    const retired: Array<number> = [];
    for (const item of value) {
      if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 0 || seen.has(item)) {
        return null;
      }
      seen.add(item);
      retired.push(item);
    }
    return retired;
  }

  private parseNextChunkKey(value: unknown): number | null | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
    return value;
  }

  private encodeManifest(
    chunks: ReadonlyArray<ManagedPinChunk>,
    nextChunkKey: number,
    retired: ReadonlyArray<number>,
  ): string {
    const manifest: PolicyManagedPinsManifest = {
      version: POLICY_MANAGED_PINS_MANIFEST_VERSION,
      chunks: chunks.map((chunk) => chunk.keyId),
      nextChunkKey,
      ...(retired.length > 0 ? { retired } : {}),
    };
    return JSON.stringify(manifest);
  }

  private load(): void {
    const raw = this.storage.getItem(this.manifestKey);
    if (raw !== null && raw !== undefined && raw.length > 0) {
      let parsed: unknown;
      let parsedOk = true;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsedOk = false;
      }
      if (parsedOk && Array.isArray(parsed)) {
        this.repairNeeded = true;
        for (const item of parsed) {
          if (!isManagedPinId(item) || this.idsSet.has(item)) continue;
          this.idsSet.add(item);
          this.pendingAdds.add(item);
        }
      } else if (parsedOk && this.isManifest(parsed)) {
        const parsedRetired = this.parseRetiredList(parsed.retired);
        if (parsedRetired === null) {
          this.repairNeeded = true;
        }
        const parsedNextChunkKey = this.parseNextChunkKey(parsed.nextChunkKey);
        if (parsedNextChunkKey === null) {
          this.repairNeeded = true;
        }
        let maxListedChunkKeyId = -1;
        for (const keyId of parsed.chunks) {
          if (keyId > maxListedChunkKeyId) maxListedChunkKeyId = keyId;
          if (keyId > this.highestChunkKeyId) this.highestChunkKeyId = keyId;
        }
        for (const keyId of parsed.chunks) {
          const decoded = this.decodeChunkRecord(keyId);
          if (decoded === null) {
            this.repairNeeded = true;
            this.retiredChunkKeyIds.add(keyId);
            continue;
          }
          let hasDuplicateId = false;
          for (const id of decoded.ids) {
            if (this.idsSet.has(id)) {
              hasDuplicateId = true;
              break;
            }
          }
          if (hasDuplicateId) {
            this.repairNeeded = true;
            this.retiredChunkKeyIds.add(keyId);
            continue;
          }
          this.chunks.push({ keyId, ids: decoded.ids });
          for (const id of decoded.ids) {
            this.idsSet.add(id);
            this.persistedIds.add(id);
          }
        }
        if (parsedRetired !== null && parsedRetired.length > 0) {
          this.repairNeeded = true;
          const activeChunkIds = new Set(this.chunks.map((chunk) => chunk.keyId));
          for (const keyId of parsedRetired) {
            if (keyId > this.highestChunkKeyId) this.highestChunkKeyId = keyId;
            if (activeChunkIds.has(keyId)) continue;
            const rawChunk = this.storage.getItem(this.chunkKey(keyId));
            if (rawChunk === null || rawChunk === undefined) continue;
            try {
              this.storage.removeItem(this.chunkKey(keyId));
            } catch {
              this.retiredChunkKeyIds.add(keyId);
            }
          }
        }
        if (parsedNextChunkKey !== null && parsedNextChunkKey !== undefined) {
          if (parsedNextChunkKey <= maxListedChunkKeyId) {
            this.repairNeeded = true;
          }
          if (parsedNextChunkKey - 1 > this.highestChunkKeyId) {
            this.highestChunkKeyId = parsedNextChunkKey - 1;
          }
        }
      } else {
        this.repairNeeded = true;
      }
    }
    this.loadUnmanifestedChunks();
    this.dirty = this.hasPendingChanges();
  }

  private loadUnmanifestedChunks(): void {
    let keyId = this.highestChunkKeyId + 1;
    while (true) {
      const raw = this.storage.getItem(this.chunkKey(keyId));
      if (raw === null || raw === undefined) break;
      const decoded = this.decodeChunkRecord(keyId);
      if (decoded === null || !decoded.journal) {
        this.repairNeeded = true;
        this.retiredChunkKeyIds.add(keyId);
      } else {
        const uniqueIds: Array<string> = [];
        let hasDuplicate = false;
        for (const id of decoded.ids) {
          if (this.idsSet.has(id)) {
            hasDuplicate = true;
          } else {
            uniqueIds.push(id);
          }
        }
        if (hasDuplicate) {
          this.repairNeeded = true;
          this.retiredChunkKeyIds.add(keyId);
          for (const id of uniqueIds) {
            this.idsSet.add(id);
            this.pendingAdds.add(id);
          }
        } else {
          this.chunks.push({ keyId, ids: decoded.ids });
          for (const id of decoded.ids) {
            this.idsSet.add(id);
            this.persistedIds.add(id);
          }
          this.uncommittedJournalIds += decoded.ids.length;
          this.manifestDirty = true;
        }
      }
      this.highestChunkKeyId = keyId;
      keyId += 1;
    }
  }

  private hasPendingChanges(): boolean {
    return (
      this.pendingAdds.size > 0 ||
      this.pendingDeletes.size > 0 ||
      this.repairNeeded ||
      this.manifestDirty
    );
  }

  private recomputePending(): void {
    this.pendingAdds.clear();
    this.pendingDeletes.clear();
    for (const id of this.idsSet) {
      if (!this.persistedIds.has(id)) this.pendingAdds.add(id);
    }
    for (const id of this.persistedIds) {
      if (!this.idsSet.has(id)) this.pendingDeletes.add(id);
    }
    this.dirty = this.hasPendingChanges();
  }

  private appendJournalChunk(): void {
    const startVersion = this.mutationVersion;
    const group = [...this.pendingAdds].slice(0, this.journalBatch);
    if (group.length === 0) return;
    const keyId = this.highestChunkKeyId + 1;
    this.storage.setItem(this.chunkKey(keyId), this.encodeChunk(keyId, group, true));
    this.chunks.push({ keyId, ids: group });
    for (const id of group) {
      this.pendingAdds.delete(id);
      this.persistedIds.add(id);
    }
    this.highestChunkKeyId = keyId;
    this.uncommittedJournalIds += group.length;
    this.manifestDirty = true;
    if (this.mutationVersion !== startVersion) {
      this.recomputePending();
    } else {
      this.dirty = this.hasPendingChanges();
    }
  }

  private flushOnce(): void {
    const startVersion = this.mutationVersion;
    const added = [...this.pendingAdds];
    const deleted = [...this.pendingDeletes];
    this.pendingAdds.clear();
    this.pendingDeletes.clear();
    let committed = false;
    try {
      let nextKeyId = this.highestChunkKeyId + 1;
      const deleteSet = new Set(deleted);
      const staged: Array<{ readonly keyId: number; readonly payload: string }> = [];
      const nextChunks: Array<ManagedPinChunk> = [];
      const addedChunks: Array<ManagedPinChunk> = [];
      const retired = new Set<number>(this.retiredChunkKeyIds);

      for (const chunk of this.chunks) {
        if (deleteSet.size === 0) {
          nextChunks.push(chunk);
          continue;
        }
        let changed = false;
        const kept: Array<string> = [];
        for (const id of chunk.ids) {
          if (deleteSet.has(id)) {
            changed = true;
          } else {
            kept.push(id);
          }
        }
        if (!changed) {
          nextChunks.push(chunk);
          continue;
        }
        retired.add(chunk.keyId);
        if (kept.length === 0) continue;
        const keyId = nextKeyId;
        nextKeyId += 1;
        const record = { keyId, ids: kept };
        staged.push({ keyId, payload: this.encodeChunk(keyId, kept) });
        nextChunks.push(record);
      }

      let cursor = 0;
      while (cursor < added.length) {
        const group = added.slice(cursor, cursor + this.chunkSize);
        cursor += group.length;
        if (group.length === 0) break;
        const keyId = nextKeyId;
        nextKeyId += 1;
        const record = { keyId, ids: group };
        staged.push({ keyId, payload: this.encodeChunk(keyId, group) });
        nextChunks.push(record);
        addedChunks.push(record);
      }

      const activeChunkIds = new Set(nextChunks.map((chunk) => chunk.keyId));
      const retiredForManifest = [...retired]
        .filter((keyId) => !activeChunkIds.has(keyId))
        .sort((a, b) => a - b);
      const cleanManifest = this.encodeManifest(nextChunks, nextKeyId, []);
      const manifestPayload =
        retiredForManifest.length > 0
          ? this.encodeManifest(nextChunks, nextKeyId, retiredForManifest)
          : cleanManifest;
      for (const write of staged) {
        this.storage.setItem(this.chunkKey(write.keyId), write.payload);
      }
      this.storage.setItem(this.manifestKey, manifestPayload);

      this.chunks = nextChunks;
      for (const id of deleted) {
        this.persistedIds.delete(id);
      }
      for (const chunk of addedChunks) {
        for (const id of chunk.ids) {
          this.persistedIds.add(id);
        }
      }
      if (nextKeyId - 1 > this.highestChunkKeyId) {
        this.highestChunkKeyId = nextKeyId - 1;
      }
      this.uncommittedJournalIds = 0;
      this.manifestDirty = false;
      this.repairNeeded = false;
      committed = true;

      let removeFailed = false;
      for (const keyId of retiredForManifest) {
        try {
          this.storage.removeItem(this.chunkKey(keyId));
          this.retiredChunkKeyIds.delete(keyId);
        } catch {
          removeFailed = true;
          this.retiredChunkKeyIds.add(keyId);
        }
      }
      for (const keyId of this.retiredChunkKeyIds) {
        if (activeChunkIds.has(keyId)) this.retiredChunkKeyIds.delete(keyId);
      }
      if (retiredForManifest.length > 0 && !removeFailed) {
        try {
          this.storage.setItem(this.manifestKey, cleanManifest);
        } catch (error) {
          this.repairNeeded = true;
          this.dirty = true;
          throw error;
        }
      }
      if (this.mutationVersion !== startVersion) {
        this.recomputePending();
      } else {
        this.dirty = this.hasPendingChanges();
      }
    } finally {
      if (!committed) {
        this.recomputePending();
      }
    }
  }
}

export const OFFLINE_DOWNLOAD_CONCURRENCY = 3;
export const FAILED_PIN_COOLDOWN_MS = 5 * 60_000;

export function filterPendingPinsByCooldown(
  pendingPinIds: ReadonlyArray<TrackId>,
  failedCooldownUntil: ReadonlyMap<string, number>,
  nowMs: number,
): { readonly runnableIds: ReadonlyArray<TrackId>; readonly deferredFailedCount: number } {
  const runnableIds: Array<TrackId> = [];
  let deferredFailedCount = 0;
  for (const id of pendingPinIds) {
    const until = failedCooldownUntil.get(id);
    if (until !== undefined && until > nowMs) {
      deferredFailedCount += 1;
    } else {
      runnableIds.push(id);
    }
  }
  return { runnableIds, deferredFailedCount };
}

/**
 * Runs up to `concurrency` workers in parallel over `items` without letting a
 * single slow or rejected item block remaining items from downloading.
 */
export async function runBoundedPool<T>(
  items: ReadonlyArray<T>,
  concurrency: number,
  shouldContinue: () => boolean,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  let cursor = 0;

  const runWorker = async (): Promise<void> => {
    while (shouldContinue()) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      try {
        await worker(items[idx]!);
      } catch {
        // Individual item failures never abort or block sibling workers.
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
}

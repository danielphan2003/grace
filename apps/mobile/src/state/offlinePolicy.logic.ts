import type { Track, TrackId } from "@grace/contracts";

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

/**
 * Keeps the managed pin set in memory and coalesces persistence writes so
 * large policies do not re-serialize the full set on every pin completion.
 */
export class PolicyManagedPinsPersister {
  private readonly managedIds: Set<string>;
  private readonly write: (ids: ReadonlySet<string>) => void;
  private readonly flushBatch: number;
  private pendingAdds = 0;
  private dirty = false;

  constructor(options: {
    readonly initialIds?: Iterable<string>;
    readonly write: (ids: ReadonlySet<string>) => void;
    readonly flushBatch?: number;
  }) {
    this.managedIds = new Set(options.initialIds ?? []);
    this.write = options.write;
    const batch = options.flushBatch ?? POLICY_MANAGED_PINS_FLUSH_BATCH;
    this.flushBatch = Math.max(1, Math.floor(batch));
  }

  get ids(): ReadonlySet<string> {
    return this.managedIds;
  }

  add(id: string): void {
    if (this.managedIds.has(id)) return;
    this.managedIds.add(id);
    this.dirty = true;
    this.pendingAdds += 1;
    if (this.pendingAdds >= this.flushBatch) this.flush();
  }

  delete(id: string): void {
    if (!this.managedIds.delete(id)) return;
    this.dirty = true;
  }

  flush(): void {
    this.pendingAdds = 0;
    if (!this.dirty) return;
    this.write(this.managedIds);
    this.dirty = false;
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

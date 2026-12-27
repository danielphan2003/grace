// @effect-diagnostics globalTimers:off globalDate:off -- schedules deferred native ImageLoader disposal after React unmount.

export interface ManagedDisposable {
  dispose(): void;
}

export interface LoaderPoolEntry<T extends ManagedDisposable> {
  readonly key: string;
  readonly value: T;
  refs: number;
  everAcquired: boolean;
  readonly createdAt: number;
  lastReleasedAt: number;
  disposed: boolean;
}

export interface RefCountedLoaderPoolOptions {
  readonly maxIdle: number;
  readonly releaseGraceMs?: number;
  readonly abandonedGraceMs?: number;
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly cancel?: (handle: ReturnType<typeof setTimeout>) => void;
}

export const THUMBNAIL_LOADER_POOL_OPTIONS: RefCountedLoaderPoolOptions = {
  maxIdle: 120,
};

export const COVER_LOADER_POOL_OPTIONS: RefCountedLoaderPoolOptions = {
  maxIdle: 8,
  releaseGraceMs: 750,
  abandonedGraceMs: 5_000,
};

export const REMOTE_COVER_SIZE_THRESHOLD = 256;

export type LoaderPoolTier = "thumbnail" | "cover";

export function remoteLoaderPoolTier(size: number): LoaderPoolTier {
  return size > REMOTE_COVER_SIZE_THRESHOLD ? "cover" : "thumbnail";
}

export function generatedCoverBucket(size: number): 160 | 384 | 768 | 1024 {
  const target = Math.round(size * 2.5);
  if (target > 768) return 1024;
  if (target > 384) return 768;
  if (target > 160) return 384;
  return 160;
}

export function generatedLoaderPoolTier(bucket: number): LoaderPoolTier {
  return bucket > 256 ? "cover" : "thumbnail";
}

/**
 * Reference-counted LRU pool for native Nitro `ImageLoader` instances.
 * Never disposes synchronously during render or while `refs > 0`; excess idle entries are disposed after unmount grace.
 */
export class RefCountedLoaderPool<T extends ManagedDisposable> {
  private readonly entries = new Map<string, LoaderPoolEntry<T>>();
  private readonly maxIdle: number;
  private readonly releaseGraceMs: number;
  private readonly abandonedGraceMs: number;
  private readonly now: () => number;
  private readonly schedule: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly cancel: (handle: ReturnType<typeof setTimeout>) => void;
  private pruneTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: RefCountedLoaderPoolOptions) {
    this.maxIdle = Math.max(0, options.maxIdle);
    this.releaseGraceMs = options.releaseGraceMs ?? 2_000;
    this.abandonedGraceMs = options.abandonedGraceMs ?? 30_000;
    this.now = options.now ?? (() => Date.now());
    this.schedule = options.schedule ?? ((cb, ms) => setTimeout(cb, ms));
    this.cancel = options.cancel ?? ((handle) => clearTimeout(handle));
  }

  get size(): number {
    return this.entries.size;
  }

  getOrCreate(key: string, factory: () => T): LoaderPoolEntry<T> {
    const existing = this.entries.get(key);
    if (existing !== undefined && !existing.disposed) {
      this.touch(existing);
      return existing;
    }
    const entry: LoaderPoolEntry<T> = {
      key,
      value: factory(),
      refs: 0,
      everAcquired: false,
      createdAt: this.now(),
      lastReleasedAt: 0,
      disposed: false,
    };
    this.entries.set(key, entry);
    return entry;
  }

  acquire(entry: LoaderPoolEntry<T>): void {
    if (entry.disposed) return;
    entry.refs += 1;
    entry.everAcquired = true;
    this.touch(entry);
  }

  release(entry: LoaderPoolEntry<T>): void {
    if (entry.disposed) return;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0) {
      entry.lastReleasedAt = this.now();
      this.schedulePrune(this.releaseGraceMs);
    }
  }

  pruneNow(): number {
    if (this.pruneTimer !== null) {
      this.cancel(this.pruneTimer);
      this.pruneTimer = null;
    }

    let idleCount = 0;
    for (const entry of this.entries.values()) {
      if (entry.refs === 0) idleCount += 1;
    }
    if (idleCount <= this.maxIdle) return 0;

    const currentTime = this.now();
    let disposedCount = 0;
    let earliestRemainingMs: number | null = null;

    for (const entry of this.entries.values()) {
      if (idleCount <= this.maxIdle) break;
      if (entry.refs > 0 || entry.disposed) continue;

      const elapsed = entry.everAcquired
        ? currentTime - entry.lastReleasedAt
        : currentTime - entry.createdAt;
      const requiredGrace = entry.everAcquired ? this.releaseGraceMs : this.abandonedGraceMs;
      if (elapsed < requiredGrace) {
        const remaining = requiredGrace - elapsed;
        if (earliestRemainingMs === null || remaining < earliestRemainingMs) {
          earliestRemainingMs = remaining;
        }
        continue;
      }

      this.entries.delete(entry.key);
      entry.disposed = true;
      idleCount -= 1;
      disposedCount += 1;
      try {
        entry.value.dispose();
      } catch {
        // Ignore already-closed native objects during shutdown.
      }
    }

    if (idleCount > this.maxIdle && earliestRemainingMs !== null) {
      this.schedulePrune(Math.max(16, earliestRemainingMs));
    }

    return disposedCount;
  }

  private touch(entry: LoaderPoolEntry<T>): void {
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
      this.entries.set(entry.key, entry);
    }
  }

  private schedulePrune(delayMs: number): void {
    if (this.pruneTimer !== null) return;
    this.pruneTimer = this.schedule(() => {
      this.pruneTimer = null;
      this.pruneNow();
    }, delayMs);
  }
}

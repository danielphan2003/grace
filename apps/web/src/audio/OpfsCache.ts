// @effect-diagnostics globalFetch:off globalDate:off -- browser OPFS prefetch cache outside Effect runtime.
import { type CachedTrackEntry, planLookaheadPrefetch } from "@grace/client-runtime";
import { type Track, TrackId } from "@grace/contracts";

const CACHE_DIR_NAME = "grace-audio-cache";
const DEFAULT_MAX_CACHE_BYTES = 64 * 1024 * 1024;

type BrowserConnection = {
  readonly type?: string;
  readonly saveData?: boolean;
};

const getNetworkProfile = () => {
  if (typeof navigator === "undefined") return "cellular" as const;
  const connection = (navigator as Navigator & { readonly connection?: BrowserConnection })
    .connection;
  if (connection?.saveData === true || connection?.type === "cellular") return "cellular" as const;
  return connection?.type === "wifi" ? ("lan-wifi" as const) : ("cellular" as const);
};

interface CacheRecord {
  readonly trackId: TrackId;
  readonly sizeBytes: number;
  lastUsedAtMs: number;
  readonly pinned: boolean;
}

export class OpfsAudioCache {
  private readonly records = new Map<TrackId, CacheRecord>();
  private readonly memoryFallback = new Map<TrackId, ArrayBuffer>();
  private readonly inflight = new Map<TrackId, Promise<ArrayBuffer>>();
  private readonly maxCacheBytes: number;
  private dirPromise: Promise<FileSystemDirectoryHandle | null> | null = null;
  private storageMode: "opfs" | "memory" = "memory";

  constructor(maxCacheBytes = DEFAULT_MAX_CACHE_BYTES) {
    this.maxCacheBytes = maxCacheBytes;
  }

  private getDirectory(): Promise<FileSystemDirectoryHandle | null> {
    if (this.dirPromise !== null) return this.dirPromise;
    this.dirPromise = (async () => {
      if (
        typeof navigator === "undefined" ||
        navigator.storage === undefined ||
        typeof navigator.storage.getDirectory !== "function"
      ) {
        return null;
      }
      try {
        if (typeof navigator.storage.persist === "function") {
          void navigator.storage.persist();
        }
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle(CACHE_DIR_NAME, { create: true });
        this.storageMode = "opfs";
        return dir;
      } catch {
        return null;
      }
    })();
    return this.dirPromise;
  }

  private fileNameFor(trackId: TrackId): string {
    return `${trackId.replace(/[^a-zA-Z0-9_-]/gu, "_")}.bin`;
  }

  async hydrate(): Promise<void> {
    const dir = await this.getDirectory();
    if (dir === null) return;
    try {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind !== "file" || !name.endsWith(".bin")) continue;
        const rawId = name.slice(0, -4);
        if (rawId.length === 0) continue;
        const trackId = TrackId.make(rawId);
        if (this.records.has(trackId)) continue;
        try {
          const file = await (handle as FileSystemFileHandle).getFile();
          this.records.set(trackId, {
            trackId,
            sizeBytes: file.size,
            lastUsedAtMs: file.lastModified > 0 ? file.lastModified : Date.now(),
            pinned: false,
          });
        } catch {
          // Skip unreadable OPFS cache entry.
        }
      }
    } catch {
      // Directory iteration unsupported or restricted.
    }
  }

  async clear(): Promise<void> {
    this.records.clear();
    this.memoryFallback.clear();
    const dir = await this.getDirectory();
    if (dir === null) return;
    try {
      const names: Array<string> = [];
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === "file" && name.endsWith(".bin")) {
          names.push(name);
        }
      }
      for (const name of names) {
        try {
          await dir.removeEntry(name);
        } catch {
          // Entry may already be absent.
        }
      }
    } catch {
      // Directory iteration unsupported or restricted.
    }
  }

  getCachedCount(): number {
    return this.records.size;
  }

  getCachedBytes(): number {
    let total = 0;
    for (const entry of this.records.values()) {
      total += entry.sizeBytes;
    }
    return total;
  }

  getStorageMode(): "opfs" | "memory" {
    return this.storageMode;
  }

  isCached(trackId: TrackId): boolean {
    return this.records.has(trackId);
  }

  getCachedTrackIds(): ReadonlySet<TrackId> {
    return new Set(this.records.keys());
  }

  private snapshotEntries(): ReadonlyArray<CachedTrackEntry> {
    const out: Array<CachedTrackEntry> = [];
    for (const record of this.records.values()) {
      out.push({
        trackId: record.trackId,
        sizeBytes: record.sizeBytes,
        lastUsedAtMs: record.lastUsedAtMs,
        pinned: record.pinned,
      });
    }
    return out;
  }

  async read(trackId: TrackId): Promise<ArrayBuffer | null> {
    const record = this.records.get(trackId);
    if (record !== undefined) {
      record.lastUsedAtMs = Date.now();
    }

    const memHit = this.memoryFallback.get(trackId);
    if (memHit !== undefined) {
      return memHit.slice(0);
    }

    const dir = await this.getDirectory();
    if (dir === null) return null;
    try {
      const handle = await dir.getFileHandle(this.fileNameFor(trackId));
      const file = await handle.getFile();
      const buffer = await file.arrayBuffer();
      if (!this.records.has(trackId)) {
        this.records.set(trackId, {
          trackId,
          sizeBytes: buffer.byteLength,
          lastUsedAtMs: Date.now(),
          pinned: false,
        });
      }
      return buffer;
    } catch {
      return null;
    }
  }

  async write(trackId: TrackId, buffer: ArrayBuffer): Promise<void> {
    const dir = await this.getDirectory();
    if (dir !== null) {
      try {
        const handle = await dir.getFileHandle(this.fileNameFor(trackId), { create: true });
        const writable = await handle.createWritable();
        await writable.write(buffer);
        await writable.close();
        this.records.set(trackId, {
          trackId,
          sizeBytes: buffer.byteLength,
          lastUsedAtMs: Date.now(),
          pinned: false,
        });
        return;
      } catch {
        // Fall through to memory cache when OPFS write is restricted.
      }
    }

    this.memoryFallback.set(trackId, buffer.slice(0));
    this.records.set(trackId, {
      trackId,
      sizeBytes: buffer.byteLength,
      lastUsedAtMs: Date.now(),
      pinned: false,
    });
  }

  async evict(trackIds: ReadonlyArray<TrackId>): Promise<void> {
    const dir = await this.getDirectory();
    for (const trackId of trackIds) {
      this.records.delete(trackId);
      this.memoryFallback.delete(trackId);
      if (dir !== null) {
        try {
          await dir.removeEntry(this.fileNameFor(trackId));
        } catch {
          // Entry may already be absent.
        }
      }
    }
  }

  async fetchAndCache(trackId: TrackId): Promise<ArrayBuffer> {
    const existing = await this.read(trackId);
    if (existing !== null) return existing;

    const pending = this.inflight.get(trackId);
    if (pending !== undefined) return pending;

    const job = (async () => {
      const response = await fetch(`/api/tracks/${encodeURIComponent(trackId)}/stream`);
      if (!response.ok) {
        throw new Error(`Stream fetch failed (${response.status})`);
      }
      const buffer = await response.arrayBuffer();
      await this.write(trackId, buffer);
      return buffer;
    })();

    this.inflight.set(trackId, job);
    try {
      return await job;
    } finally {
      this.inflight.delete(trackId);
    }
  }

  async prefetchQueue(
    queue: ReadonlyArray<Track>,
    currentIndex: number,
    onProgress?: () => void,
  ): Promise<void> {
    const plan = planLookaheadPrefetch({
      queue,
      currentIndex,
      network: getNetworkProfile(),
      cached: this.snapshotEntries(),
      maxCacheBytes: this.maxCacheBytes,
    });

    if (plan.evictTrackIds.length > 0) {
      await this.evict(plan.evictTrackIds);
    }

    for (const target of plan.targets) {
      try {
        await this.fetchAndCache(target.trackId);
        onProgress?.();
      } catch {
        // Ignore transient prefetch failure; playback fetches on demand.
      }
    }
  }
}

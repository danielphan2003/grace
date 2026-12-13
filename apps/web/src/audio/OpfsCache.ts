// @effect-diagnostics globalFetch:off globalDate:off -- browser OPFS prefetch cache outside Effect runtime.
import { WEB_TRANSIENT_CACHE_DEFAULT_BYTES, DEFAULT_PREFETCH_BYTE_BUDGET } from "@grace/domain";
import { type Track, TrackId } from "@grace/contracts";

const pinStore = "grace-pins-v1";
const pinKey = (id: TrackId) => "/.grace/pins/" + encodeURIComponent(id);
const CACHE_DIR_NAME = "grace-audio-cache";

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
}

export class OpfsAudioCache {
  private readonly records = new Map<TrackId, CacheRecord>();
  private readonly memoryFallback = new Map<TrackId, ArrayBuffer>();
  private readonly inflight = new Map<TrackId, Promise<ArrayBuffer>>();
  private readonly maxCacheBytes: number;
  private dirPromise: Promise<FileSystemDirectoryHandle | null> | null = null;
  private storageMode: "opfs" | "memory" = "memory";

  constructor(maxCacheBytes = WEB_TRANSIENT_CACHE_DEFAULT_BYTES) {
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
          });
        } catch {
          // Skip unreadable OPFS cache entry.
        }
      }
    } catch {
      // Directory iteration unsupported or restricted.
    }
    await this.serialize(() => this.trim());
  }

  private writes = Promise.resolve();
  private serialize(task: () => Promise<void>) {
    const job = this.writes.then(task);
    this.writes = job.catch(() => undefined);
    return job;
  }
  private async trim(incoming = 0) {
    let bytes = this.getCachedBytes() + incoming;
    const expired: TrackId[] = [];
    for (const entry of [...this.records.values()].sort(
      (a, b) => a.lastUsedAtMs - b.lastUsedAtMs,
    )) {
      if (bytes <= this.maxCacheBytes) break;
      expired.push(entry.trackId);
      bytes -= entry.sizeBytes;
    }
    if (expired.length) await this.evict(expired);
  }
  clear() {
    return this.serialize(() => this.removeAll());
  }
  private async removeAll() {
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

  async listPins() {
    try {
      const entries = await (await caches.open(pinStore)).keys();
      return new Set(
        entries.map((entry) =>
          TrackId.make(decodeURIComponent(new URL(entry.url).pathname.split("/").at(-1)!)),
        ),
      );
    } catch {
      return new Set<TrackId>();
    }
  }

  async setPinned(track: Track, pinned: boolean) {
    const storage = await caches.open(pinStore);
    const key = pinKey(track.id);
    if (!pinned) {
      await storage.delete(key);
      return;
    }
    const existing = await this.read(track.id);
    const response = existing
      ? new Response(existing)
      : await fetch(`/api/tracks/${encodeURIComponent(track.id)}/stream`);
    if (response.status !== 200 || response.redirected) throw new Error("Stream unavailable");
    const blob = await response.blob();
    if (!blob.size || (track.sizeBytes > 0 && blob.size !== track.sizeBytes))
      throw new Error("Incomplete stream");
    await storage.put(key, new Response(blob));
  }

  async read(trackId: TrackId): Promise<ArrayBuffer | null> {
    try {
      const pin = await caches.match(pinKey(trackId), { cacheName: pinStore });
      if (pin) return await pin.arrayBuffer();
    } catch {
      // Cache Storage can be unavailable on insecure LAN origins.
    }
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
      if (!file.size || file.size > this.maxCacheBytes) return null;
      const buffer = await file.arrayBuffer();

      if (!this.records.has(trackId)) {
        this.records.set(trackId, {
          trackId,
          sizeBytes: buffer.byteLength,
          lastUsedAtMs: Date.now(),
        });
      }
      return buffer;
    } catch {
      return null;
    }
  }

  write(trackId: TrackId, buffer: ArrayBuffer) {
    return this.serialize(async () => {
      if (buffer.byteLength > this.maxCacheBytes) return;
      if (this.records.has(trackId)) await this.evict([trackId]);
      await this.trim(buffer.byteLength);
      await this.store(trackId, buffer);
    });
  }
  private async store(trackId: TrackId, buffer: ArrayBuffer) {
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

  async lookAhead(track: Track, signal: AbortSignal) {
    if (
      getNetworkProfile() !== "lan-wifi" ||
      track.sizeBytes <= 0 ||
      track.sizeBytes > Math.min(this.maxCacheBytes, DEFAULT_PREFETCH_BYTE_BUDGET)
    )
      return null;
    if (!this.isCached(track.id) && this.getCachedBytes() + track.sizeBytes > this.maxCacheBytes)
      return null;
    const hit = await this.read(track.id);
    if (hit) return hit;
    if (signal.aborted || getNetworkProfile() !== "lan-wifi") return null;
    const response = await fetch(`/api/tracks/${encodeURIComponent(track.id)}/stream`, { signal });
    const length = Number(response.headers.get("content-length"));
    if (!response.ok || length !== track.sizeBytes) {
      await response.body?.cancel();
      return null;
    }
    const raw = await response.arrayBuffer();
    if (signal.aborted || raw.byteLength !== length) return null;
    await this.write(track.id, raw);
    return raw;
  }
}

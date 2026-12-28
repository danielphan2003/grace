// @effect-diagnostics globalFetch:off globalDate:off globalTimers:off -- browser OPFS prefetch cache outside Effect runtime with debounced index persistence.
import { LOCAL_ENVIRONMENT_ID, parseTrackRef, type EnvironmentId } from "@grace/client-runtime";
import { WEB_TRANSIENT_CACHE_DEFAULT_BYTES, DEFAULT_PREFETCH_BYTE_BUDGET } from "@grace/domain";
import type { LyricsDocument, Track, TrackId } from "@grace/contracts";
import { audioRevisionOf } from "@grace/client-runtime";
import {
  findRemoteConnectionForUrl,
  getAuthHeaders,
  getAuthHeadersForEnv,
  getFetchForEnv,
  getRemoteConnection,
  getRemoteConnectionById,
  resolveEnvApiUrl,
  resolveRemoteApiUrl,
} from "./webAuth.ts";

const pinStore = "grace-pins-v1";
const pinMetaStore = "grace-pins-meta-v1";
const PIN_META_CHANNEL = "grace-opfs-pin-meta";
const pinPrefix = "/.grace/pins/";
const pinMetaPrefix = "/.grace/pin-meta/";
const pinKey = (id: TrackId) => `${pinPrefix}${encodeURIComponent(id)}`;
const pinLyricsKey = (id: TrackId) => `/.grace/pin-lyrics/${encodeURIComponent(id)}`;
const pinMetaKey = (id: TrackId) => `${pinMetaPrefix}${encodeURIComponent(id)}`;
const pinCoverKey = (coverHash: string) => `/api/covers/${encodeURIComponent(coverHash)}?w=1024`;
const CACHE_DIR_NAME = "grace-audio-cache";
const CACHE_INDEX_FILE = "cache-index.json";
const OPUS_KEY_SUFFIX = ":opus160";
const OPUS_FILE_EXT = ".opus160.bin";

export type AudioRevision = number | string;

export interface CacheMetaEntry {
  readonly cacheKey: string;
  readonly trackId: TrackId;
  readonly sizeBytes: number;
  lastUsedAtMs: number;
  updatedAtMs?: number;
  audioRevision?: string;
}

export interface PinMetaEntry {
  readonly coverHash?: string;
  readonly updatedAtMs?: number;
  readonly audioUpdatedAtMs?: number;
  readonly audioRevision?: string;
}

type CoverRefIndex = {
  readonly coverToTracks: Map<string, Set<TrackId>>;
  readonly trackToCover: Map<TrackId, string>;
};

const addCoverRef = (index: CoverRefIndex, trackId: TrackId, coverHash: string): void => {
  let refs = index.coverToTracks.get(coverHash);
  if (refs === undefined) {
    refs = new Set<TrackId>();
    index.coverToTracks.set(coverHash, refs);
  }
  refs.add(trackId);
  index.trackToCover.set(trackId, coverHash);
};

const removeCoverRef = (index: CoverRefIndex, trackId: TrackId): void => {
  const prevCoverHash = index.trackToCover.get(trackId);
  if (prevCoverHash === undefined) return;
  index.trackToCover.delete(trackId);
  const prevRefs = index.coverToTracks.get(prevCoverHash);
  if (prevRefs !== undefined) {
    prevRefs.delete(trackId);
    if (prevRefs.size === 0) {
      index.coverToTracks.delete(prevCoverHash);
    }
  }
};

const revisionMtime = (revision: AudioRevision): number => {
  if (typeof revision === "number") return revision;
  const sep = revision.indexOf(":");
  const parsed = Number(sep >= 0 ? revision.slice(0, sep) : revision);
  return Number.isFinite(parsed) ? parsed : 0;
};

const isRevisionStale = (
  storedRevision: AudioRevision | undefined,
  currentRevision: AudioRevision,
): boolean => {
  if (storedRevision === undefined) {
    return revisionMtime(currentRevision) > 0;
  }
  if (typeof storedRevision === typeof currentRevision) {
    return storedRevision !== currentRevision;
  }
  return revisionMtime(storedRevision) !== revisionMtime(currentRevision);
};

const isOpusStreamUrl = (streamUrl?: string): boolean =>
  streamUrl !== undefined && streamUrl.includes("format=opus");

const streamCacheKey = (trackId: TrackId, streamUrl?: string): string =>
  isOpusStreamUrl(streamUrl) ? `${trackId}${OPUS_KEY_SUFFIX}` : trackId;

const isOpusCacheKey = (cacheKey: string): boolean => cacheKey.endsWith(OPUS_KEY_SUFFIX);

const trackIdFromCacheKey = (cacheKey: string): TrackId =>
  (isOpusCacheKey(cacheKey) ? cacheKey.slice(0, -OPUS_KEY_SUFFIX.length) : cacheKey) as TrackId;

const storedRevisionOfEntry = (entry: {
  readonly cacheKey: string;
  readonly sizeBytes?: number;
  readonly updatedAtMs?: number;
  readonly audioRevision?: string;
}): AudioRevision | undefined => {
  if (entry.audioRevision !== undefined) return entry.audioRevision;
  if (
    !isOpusCacheKey(entry.cacheKey) &&
    entry.updatedAtMs !== undefined &&
    entry.sizeBytes !== undefined
  ) {
    return `${entry.updatedAtMs}:${entry.sizeBytes}`;
  }
  return entry.updatedAtMs;
};

const pinAudioRevisionOf = (meta: PinMetaEntry | null | undefined): AudioRevision | undefined =>
  meta?.audioRevision ?? meta?.audioUpdatedAtMs ?? meta?.updatedAtMs;

export const isPrivateOrLocalOrigin = (
  hostname = typeof location !== "undefined" ? location.hostname : undefined,
): boolean => {
  if (!hostname) return true;
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  const c = Number(ipv4[3]);
  const d = Number(ipv4[4]);
  if ([a, b, c, d].some((octet) => octet > 255)) return false;
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
};

type BrowserConnection = {
  readonly type?: string;
  readonly effectiveType?: string;
  readonly downlink?: number;
  readonly saveData?: boolean;
};

type BrowserNavigator = Navigator & {
  readonly connection?: BrowserConnection;
  readonly userAgentData?: { readonly mobile?: boolean };
};

const isMobileNavigator = (nav: BrowserNavigator) => {
  if (nav.userAgentData?.mobile === true) return true;
  const ua = typeof nav.userAgent === "string" ? nav.userAgent : "";
  return /Android|iPhone|iPad|iPod|Mobile|IEMobile|Opera Mini/iu.test(ua);
};

export const getNetworkProfile = () => {
  if (typeof navigator === "undefined") return "cellular" as const;
  const nav = navigator as BrowserNavigator;
  const connection = nav.connection;
  if (connection?.saveData === true) return "cellular" as const;
  if (
    connection?.type === "cellular" ||
    connection?.type === "bluetooth" ||
    connection?.type === "wimax" ||
    connection?.type === "none"
  ) {
    return "cellular" as const;
  }
  if (connection?.type === "wifi" || connection?.type === "ethernet") {
    return "lan-wifi" as const;
  }
  if (
    connection?.effectiveType === "slow-2g" ||
    connection?.effectiveType === "2g" ||
    connection?.effectiveType === "3g"
  ) {
    return "cellular" as const;
  }
  // Desktop Chrome, Firefox, and Safari omit connection or connection.type.
  if (isMobileNavigator(nav)) return "cellular" as const;
  return "lan-wifi" as const;
};

export interface NetworkContext {
  readonly profile: "lan-wifi" | "cellular";
  readonly effectiveType: string | undefined;
  readonly downlink: number | undefined;
  readonly saveData: boolean;
}

export const getNetworkContext = (): NetworkContext => {
  if (typeof navigator === "undefined") {
    return {
      profile: "cellular",
      effectiveType: undefined,
      downlink: undefined,
      saveData: false,
    };
  }
  const connection = (navigator as BrowserNavigator).connection;
  return {
    profile: getNetworkProfile(),
    effectiveType: connection?.effectiveType,
    downlink: connection?.downlink,
    saveData: connection?.saveData === true,
  };
};

export interface TrackPinEnvContext {
  readonly environmentId?: EnvironmentId;
  readonly rawTrackId?: TrackId;
}

const resolvePinTarget = (
  trackId: TrackId,
  envContext?: TrackPinEnvContext,
): {
  readonly environmentId: EnvironmentId | undefined;
  readonly rawTrackId: TrackId;
} => {
  if (envContext?.environmentId && envContext.environmentId !== LOCAL_ENVIRONMENT_ID) {
    return {
      environmentId: envContext.environmentId,
      rawTrackId: envContext.rawTrackId ?? trackId,
    };
  }
  const sep = trackId.indexOf(":");
  if (sep > 0 && sep < trackId.length - 1) {
    try {
      const parsed = parseTrackRef(trackId);
      if (getRemoteConnectionById(parsed.environmentId) !== null) {
        return {
          environmentId: parsed.environmentId,
          rawTrackId: parsed.trackId as TrackId,
        };
      }
    } catch {
      // Treat malformed scoped IDs as unparsed raw IDs.
    }
  }
  return {
    environmentId: envContext?.environmentId,
    rawTrackId: envContext?.rawTrackId ?? trackId,
  };
};

const resolveEnvFetchTarget = (
  path: string,
  envId?: EnvironmentId,
): {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly fetchFn: typeof globalThis.fetch;
} => {
  if (/^https?:\/\//iu.test(path)) {
    const conn = findRemoteConnectionForUrl(path);
    return {
      url: path,
      headers: conn?.token ? { Authorization: `Bearer ${conn.token}` } : {},
      fetchFn: getFetchForEnv(conn?.environmentId),
    };
  }
  if (envId && envId !== LOCAL_ENVIRONMENT_ID && getRemoteConnectionById(envId) !== null) {
    return {
      url: resolveEnvApiUrl(envId, path),
      headers: getAuthHeadersForEnv(envId),
      fetchFn: getFetchForEnv(envId),
    };
  }
  const primaryConn = getRemoteConnection();
  return {
    url: resolveRemoteApiUrl(path),
    headers: getAuthHeaders(),
    fetchFn: getFetchForEnv(primaryConn?.environmentId),
  };
};

type EnvFetchTarget = {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly fetchFn: typeof globalThis.fetch;
};

const fetchTarget = (
  target: EnvFetchTarget,
  options?: { readonly signal?: AbortSignal },
): Promise<Response> => {
  const fetchFn = target.fetchFn;
  const hasHeaders = Object.keys(target.headers).length > 0;
  if (options?.signal === undefined && !hasHeaders) {
    return fetchFn(target.url);
  }
  const init: RequestInit = {
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
    ...(hasHeaders ? { headers: target.headers } : {}),
  };
  return fetchFn(target.url, init);
};

const throwIfAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
};

const waitForAbortable = async <T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> => {
  if (signal === undefined) return promise;
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
};

const buildCacheMetaEntry = (
  base: {
    readonly cacheKey: string;
    readonly trackId: TrackId;
    readonly sizeBytes: number;
    readonly lastUsedAtMs: number;
  },
  extras?: {
    readonly updatedAtMs?: number | undefined;
    readonly audioRevision?: string | undefined;
  },
): CacheMetaEntry => ({
  ...base,
  ...(extras?.updatedAtMs !== undefined ? { updatedAtMs: extras.updatedAtMs } : {}),
  ...(extras?.audioRevision !== undefined ? { audioRevision: extras.audioRevision } : {}),
});

export class OpfsAudioCache {
  private static readonly INDEX_PERSIST_DEBOUNCE_MS = 300;
  private readonly records = new Map<string, CacheMetaEntry>();
  private readonly cachedTrackIds = new Set<TrackId>();
  private readonly trackIdRecordCounts = new Map<TrackId, number>();
  private cachedBytesTotal = 0;
  private readonly memoryFallback = new Map<string, ArrayBuffer>();
  private readonly inflight = new Map<string, Promise<ArrayBuffer>>();
  private readonly knownTrackRevisions = new Map<TrackId, AudioRevision>();
  private pinnedTrackIds: Set<TrackId> | null = null;
  private coverRefIndex: CoverRefIndex | null = null;
  private coverRefIndexPromise: Promise<CoverRefIndex> | null = null;
  private coverRefGeneration = 0;
  private readonly inflightCoverFetches = new Map<string, Promise<void>>();
  private pinMetaChannel: BroadcastChannel | null = null;
  private readonly maxCacheBytes: number;
  private dirPromise: Promise<FileSystemDirectoryHandle | null> | null = null;
  private storageMode: "opfs" | "memory" = "memory";
  private indexDirty = false;
  private indexTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(maxCacheBytes = WEB_TRANSIENT_CACHE_DEFAULT_BYTES) {
    this.maxCacheBytes = maxCacheBytes;
  }

  private incrementTrackId(trackId: TrackId): void {
    const next = (this.trackIdRecordCounts.get(trackId) ?? 0) + 1;
    this.trackIdRecordCounts.set(trackId, next);
    this.cachedTrackIds.add(trackId);
  }

  private decrementTrackId(trackId: TrackId): void {
    const next = (this.trackIdRecordCounts.get(trackId) ?? 0) - 1;
    if (next <= 0) {
      this.trackIdRecordCounts.delete(trackId);
      this.cachedTrackIds.delete(trackId);
    } else {
      this.trackIdRecordCounts.set(trackId, next);
    }
  }

  private setRecord(cacheKey: string, entry: CacheMetaEntry): void {
    const existing = this.records.get(cacheKey);
    if (existing !== undefined) {
      this.cachedBytesTotal -= existing.sizeBytes;
      if (existing.trackId !== entry.trackId) {
        this.decrementTrackId(existing.trackId);
        this.incrementTrackId(entry.trackId);
      }
    } else {
      this.incrementTrackId(entry.trackId);
    }
    this.records.set(cacheKey, entry);
    this.cachedBytesTotal += entry.sizeBytes;
  }

  private deleteRecord(cacheKey: string): boolean {
    const existing = this.records.get(cacheKey);
    if (existing === undefined) return false;
    this.records.delete(cacheKey);
    this.cachedBytesTotal = Math.max(0, this.cachedBytesTotal - existing.sizeBytes);
    this.decrementTrackId(existing.trackId);
    return true;
  }

  private clearRecords(): void {
    this.records.clear();
    this.cachedTrackIds.clear();
    this.trackIdRecordCounts.clear();
    this.cachedBytesTotal = 0;
  }

  private cancelIndexPersist(): void {
    if (this.indexTimer !== undefined) {
      clearTimeout(this.indexTimer);
      this.indexTimer = undefined;
    }
    this.indexDirty = false;
  }

  dispose(): void {
    this.disposed = true;
    this.cancelIndexPersist();
    this.closePinMetaChannel();
    this.invalidateCoverRefIndex();
  }

  private schedulePersistIndex(): void {
    if (this.disposed) return;
    this.indexDirty = true;
    if (this.indexTimer !== undefined) clearTimeout(this.indexTimer);
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      this.indexTimer = undefined;
      void this.flushIndex().catch(() => undefined);
    }, OpfsAudioCache.INDEX_PERSIST_DEBOUNCE_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.indexTimer = timer;
  }

  async flushIndex(): Promise<void> {
    if (this.indexTimer !== undefined) {
      clearTimeout(this.indexTimer);
      this.indexTimer = undefined;
    }
    if (this.disposed || !this.indexDirty) return;
    await this.serialize(async () => {
      if (this.disposed || !this.indexDirty) return;
      this.indexDirty = false;
      const dir = await this.getDirectory();
      if (dir === null || this.disposed) return;
      const persisted = await this.persistIndex(dir);
      if (!persisted && !this.disposed) this.indexDirty = true;
    });
  }

  private async evictStaleRecord(cacheKey: string): Promise<void> {
    const removed = this.deleteRecord(cacheKey);
    this.memoryFallback.delete(cacheKey);
    if (!removed) return;
    this.schedulePersistIndex();
    await this.flushIndex();
  }

  rememberTrackRevision(trackId: TrackId, revision: AudioRevision): void {
    this.knownTrackRevisions.set(trackId, revision);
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

  private fileNameFor(cacheKey: string): string {
    const trackId = trackIdFromCacheKey(cacheKey);
    const safeBase = trackId.replace(/[^a-zA-Z0-9_-]/gu, "_");
    return isOpusCacheKey(cacheKey) ? `${safeBase}${OPUS_FILE_EXT}` : `${safeBase}.bin`;
  }

  private async readIndexFile(
    dir: FileSystemDirectoryHandle,
  ): Promise<Map<string, CacheMetaEntry>> {
    const map = new Map<string, CacheMetaEntry>();
    try {
      const handle = await dir.getFileHandle(CACHE_INDEX_FILE);
      const file = await handle.getFile();
      const parsed = JSON.parse(await file.text()) as unknown;
      if (!Array.isArray(parsed)) return map;
      for (const item of parsed) {
        if (
          typeof item === "object" &&
          item !== null &&
          typeof (item as { cacheKey?: unknown }).cacheKey === "string" &&
          typeof (item as { trackId?: unknown }).trackId === "string" &&
          typeof (item as { sizeBytes?: unknown }).sizeBytes === "number" &&
          typeof (item as { lastUsedAtMs?: unknown }).lastUsedAtMs === "number"
        ) {
          const entry = item as CacheMetaEntry;
          map.set(
            this.fileNameFor(entry.cacheKey),
            buildCacheMetaEntry(
              {
                cacheKey: entry.cacheKey,
                trackId: entry.trackId,
                sizeBytes: entry.sizeBytes,
                lastUsedAtMs: entry.lastUsedAtMs,
              },
              {
                updatedAtMs:
                  typeof entry.updatedAtMs === "number" && Number.isFinite(entry.updatedAtMs)
                    ? entry.updatedAtMs
                    : undefined,
                audioRevision:
                  typeof entry.audioRevision === "string" && entry.audioRevision.length > 0
                    ? entry.audioRevision
                    : undefined,
              },
            ),
          );
        }
      }
    } catch {
      // Index file may not exist yet.
    }
    return map;
  }

  private async persistIndex(dir: FileSystemDirectoryHandle): Promise<boolean> {
    try {
      const handle = await dir.getFileHandle(CACHE_INDEX_FILE, { create: true });
      const writable = await handle.createWritable();
      await writable.write(JSON.stringify([...this.records.values()]));
      await writable.close();
      return true;
    } catch {
      // Ignore index write errors when OPFS is restricted.
      return false;
    }
  }

  async hydrate(): Promise<void> {
    const dir = await this.getDirectory();
    if (dir === null) return;
    const indexedByFileName = await this.readIndexFile(dir);
    let removedStale = false;
    const staleNames: Array<string> = [];
    const unindexed: Array<{
      readonly handle: FileSystemFileHandle;
      readonly trackId: TrackId;
      readonly cacheKey: string;
    }> = [];
    try {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind !== "file" || !name.endsWith(".bin")) continue;
        const indexed = indexedByFileName.get(name);
        const isOpus = name.endsWith(OPUS_FILE_EXT);
        const rawId = isOpus ? name.slice(0, -OPUS_FILE_EXT.length) : name.slice(0, -4);
        if (!indexed && rawId.length === 0) continue;
        const trackId = indexed?.trackId ?? (rawId as TrackId);
        const cacheKey = indexed?.cacheKey ?? (isOpus ? `${trackId}${OPUS_KEY_SUFFIX}` : trackId);
        if (this.records.has(cacheKey)) continue;
        if (indexed !== undefined) {
          const knownRevision = this.knownTrackRevisions.get(trackId);
          if (
            knownRevision !== undefined &&
            isRevisionStale(storedRevisionOfEntry(indexed), knownRevision)
          ) {
            staleNames.push(name);
            continue;
          }
          this.setRecord(
            cacheKey,
            buildCacheMetaEntry(
              {
                cacheKey,
                trackId,
                sizeBytes: indexed.sizeBytes,
                lastUsedAtMs: indexed.lastUsedAtMs,
              },
              {
                updatedAtMs: indexed.updatedAtMs,
                audioRevision: indexed.audioRevision,
              },
            ),
          );
        } else {
          unindexed.push({ handle: handle as FileSystemFileHandle, trackId, cacheKey });
        }
      }
    } catch {
      // Directory iteration unsupported or restricted.
    }
    for (const name of staleNames) {
      try {
        await dir.removeEntry(name);
        removedStale = true;
      } catch {
        // Entry may already be absent.
      }
    }
    if (unindexed.length > 0) {
      const sizes = new Array<{ readonly size: number; readonly lastModified: number } | null>(
        unindexed.length,
      ).fill(null);
      let cursor = 0;
      const workerCount = Math.min(16, unindexed.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < unindexed.length) {
            const index = cursor;
            cursor += 1;
            try {
              const file = await unindexed[index]!.handle.getFile();
              sizes[index] = { size: file.size, lastModified: file.lastModified };
            } catch {
              sizes[index] = null;
            }
          }
        }),
      );
      for (let i = 0; i < unindexed.length; i += 1) {
        const entry = unindexed[i]!;
        const meta = sizes[i];
        if (meta === null || meta === undefined || this.records.has(entry.cacheKey)) continue;
        this.setRecord(
          entry.cacheKey,
          buildCacheMetaEntry({
            cacheKey: entry.cacheKey,
            trackId: entry.trackId,
            sizeBytes: meta.size,
            lastUsedAtMs: meta.lastModified > 0 ? meta.lastModified : Date.now(),
          }),
        );
      }
    }
    await this.serialize(async () => {
      await this.trim();
      if (removedStale) {
        const persisted = await this.persistIndex(dir);
        if (persisted) this.indexDirty = false;
      }
    });
  }

  private writes = Promise.resolve();
  private serialize(task: () => Promise<void>) {
    const job = this.writes.then(task);
    this.writes = job.catch(() => undefined);
    return job;
  }
  private async trim(incoming = 0) {
    let bytes = this.getCachedBytes() + incoming;
    if (bytes <= this.maxCacheBytes) return;
    const expired: string[] = [];
    for (const entry of [...this.records.values()].sort(
      (a, b) => a.lastUsedAtMs - b.lastUsedAtMs,
    )) {
      if (bytes <= this.maxCacheBytes) break;
      expired.push(entry.cacheKey);
      bytes -= entry.sizeBytes;
    }
    if (expired.length) await this.evict(expired);
  }
  clear() {
    this.cancelIndexPersist();
    return this.serialize(() => this.removeAll());
  }
  private async removeAll() {
    this.cancelIndexPersist();
    this.clearRecords();
    this.memoryFallback.clear();
    this.invalidateCoverRefIndex();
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
      try {
        await dir.removeEntry(CACHE_INDEX_FILE);
      } catch {
        // Index file may already be absent.
      }
    } catch {
      // Directory iteration unsupported or restricted.
    }
  }

  getCachedCount(): number {
    return this.cachedTrackIds.size;
  }

  getCachedBytes(): number {
    return this.cachedBytesTotal;
  }

  getStorageMode(): "opfs" | "memory" {
    return this.storageMode;
  }

  isCached(trackId: TrackId, streamUrl?: string): boolean {
    if (isOpusStreamUrl(streamUrl)) {
      return this.records.has(trackId) || this.records.has(streamCacheKey(trackId, streamUrl));
    }
    return this.records.has(trackId);
  }

  async hasCachedTrack(trackId: TrackId, streamUrl?: string): Promise<boolean> {
    const knownRevision = this.knownTrackRevisions.get(trackId);
    try {
      const pin = await caches.match(pinKey(trackId), { cacheName: pinStore });
      if (pin) {
        if (knownRevision === undefined) return true;
        const pinMeta = await this.readPinMeta(trackId);
        if (!isRevisionStale(pinAudioRevisionOf(pinMeta), knownRevision)) return true;
      }
    } catch {
      // Cache Storage can be unavailable on insecure LAN origins.
    }
    const cacheKeys = isOpusStreamUrl(streamUrl)
      ? [trackId, streamCacheKey(trackId, streamUrl)]
      : [trackId];
    for (const cacheKey of cacheKeys) {
      const record = this.records.get(cacheKey);
      if (
        record !== undefined &&
        !(
          knownRevision !== undefined &&
          isRevisionStale(storedRevisionOfEntry(record), knownRevision)
        )
      ) {
        return true;
      }
      if (this.memoryFallback.has(cacheKey)) return true;
    }
    const dir = await this.getDirectory();
    if (dir === null) return false;
    for (const cacheKey of cacheKeys) {
      try {
        const handle = await dir.getFileHandle(this.fileNameFor(cacheKey));
        const file = await handle.getFile();
        if (file.size > 0 && file.size <= this.maxCacheBytes) return true;
      } catch {
        // Entry is absent or OPFS is restricted.
      }
    }
    return false;
  }

  getCachedTrackIds(): ReadonlySet<TrackId> {
    return this.cachedTrackIds;
  }

  async listPins() {
    let pinnedIds: Set<TrackId>;
    try {
      const entries = await (await caches.open(pinStore)).keys();
      pinnedIds = new Set(
        entries
          .map((entry) => new URL(entry.url).pathname)
          .filter((pathname) => pathname.startsWith(pinPrefix))
          .map((pathname) => decodeURIComponent(pathname.slice(pinPrefix.length)) as TrackId),
      );
    } catch {
      pinnedIds = new Set<TrackId>();
    }
    this.pinnedTrackIds = pinnedIds;
    return pinnedIds;
  }

  async readPinMeta(trackId: TrackId): Promise<PinMetaEntry | null> {
    try {
      const hit = await caches.match(pinMetaKey(trackId), { cacheName: pinMetaStore });
      if (!hit) return null;
      return (await hit.json()) as PinMetaEntry;
    } catch {
      return null;
    }
  }

  async inspectStalePins(
    tracks: ReadonlyArray<Track>,
    knownPinnedIds?: ReadonlySet<TrackId>,
  ): Promise<{
    readonly pinnedIds: ReadonlySet<TrackId>;
    readonly staleAudio: ReadonlyArray<Track>;
    readonly staleMetadata: ReadonlyArray<Track>;
  }> {
    const pinnedIds = knownPinnedIds ?? (await this.listPins());
    if (pinnedIds.size === 0 || tracks.length === 0) {
      return { pinnedIds, staleAudio: [], staleMetadata: [] };
    }
    const candidates = tracks.filter((track) => pinnedIds.has(track.id));
    if (candidates.length === 0) {
      return { pinnedIds, staleAudio: [], staleMetadata: [] };
    }
    const metas = new Array<PinMetaEntry | null>(candidates.length).fill(null);
    let cursor = 0;
    const workerCount = Math.min(12, candidates.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < candidates.length) {
          const index = cursor;
          cursor += 1;
          metas[index] = await this.readPinMeta(candidates[index]!.id);
        }
      }),
    );
    const staleAudio: Array<Track> = [];
    const staleMetadata: Array<Track> = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const track = candidates[i]!;
      const meta = metas[i] ?? null;
      const audioRev = audioRevisionOf(track);
      if (isRevisionStale(pinAudioRevisionOf(meta), audioRev)) {
        staleAudio.push(track);
      } else if (isRevisionStale(meta?.updatedAtMs, track.updatedAtMs)) {
        staleMetadata.push(track);
      }
    }
    return { pinnedIds, staleAudio, staleMetadata };
  }

  private readonly handlePinMetaChannelMessage = (): void => {
    this.invalidateCoverRefIndex();
  };

  private ensurePinMetaChannel(): BroadcastChannel | null {
    if (this.disposed) return null;
    if (this.pinMetaChannel !== null) return this.pinMetaChannel;
    if (typeof BroadcastChannel === "undefined") return null;
    try {
      const channel = new BroadcastChannel(PIN_META_CHANNEL);
      channel.addEventListener("message", this.handlePinMetaChannelMessage);
      (channel as unknown as { unref?: () => void }).unref?.();
      this.pinMetaChannel = channel;
      return channel;
    } catch {
      return null;
    }
  }

  private closePinMetaChannel(): void {
    if (this.pinMetaChannel === null) return;
    this.pinMetaChannel.removeEventListener("message", this.handlePinMetaChannelMessage);
    try {
      this.pinMetaChannel.close();
    } catch {
      // Ignore close errors from minimal mocks or already-closed channels.
    }
    this.pinMetaChannel = null;
  }

  private broadcastPinMetaChanged(): void {
    try {
      const channel = this.ensurePinMetaChannel();
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes only one argument
      channel?.postMessage({ type: "pin-meta-changed" });
    } catch {
      // Cross-tab notification is best-effort.
    }
  }

  private invalidateCoverRefIndex(): void {
    this.coverRefGeneration += 1;
    this.coverRefIndex = null;
    this.coverRefIndexPromise = null;
  }

  private updateCoverRefIndex(trackId: TrackId, nextCoverHash: string | undefined): void {
    this.coverRefGeneration += 1;
    if (this.coverRefIndex !== null) {
      const normalized = nextCoverHash && nextCoverHash.length > 0 ? nextCoverHash : undefined;
      if (this.coverRefIndex.trackToCover.get(trackId) === normalized) return;
      removeCoverRef(this.coverRefIndex, trackId);
      if (normalized !== undefined) {
        addCoverRef(this.coverRefIndex, trackId, normalized);
      }
      return;
    }
    if (this.coverRefIndexPromise !== null) {
      // An in-flight scan may reflect pre-mutation state, so force a rebuild.
      this.coverRefIndexPromise = null;
    }
  }

  private async buildCoverRefIndex(metaStorage: Cache): Promise<CoverRefIndex> {
    const entries = await metaStorage.keys();
    const metaPaths: Array<string> = [];
    for (const entry of entries) {
      const pathname = new URL(entry.url).pathname;
      if (pathname.startsWith(pinMetaPrefix)) {
        metaPaths.push(pathname);
      }
    }
    const index: CoverRefIndex = {
      coverToTracks: new Map(),
      trackToCover: new Map(),
    };
    if (metaPaths.length === 0) return index;
    let cursor = 0;
    const workerCount = Math.min(12, metaPaths.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < metaPaths.length) {
          const i = cursor;
          cursor += 1;
          const pathname = metaPaths[i]!;
          const other = await metaStorage.match(pathname);
          if (!other) continue;
          const parsed = (await other.json()) as PinMetaEntry;
          if (typeof parsed.coverHash === "string" && parsed.coverHash.length > 0) {
            const trackId = decodeURIComponent(pathname.slice(pinMetaPrefix.length)) as TrackId;
            addCoverRef(index, trackId, parsed.coverHash);
          }
        }
      }),
    );
    return index;
  }

  private async ensureCoverRefIndex(metaStorage: Cache): Promise<CoverRefIndex> {
    this.ensurePinMetaChannel();
    while (true) {
      if (this.coverRefIndex !== null) return this.coverRefIndex;
      if (this.coverRefIndexPromise !== null) {
        const pending = await this.coverRefIndexPromise;
        if (this.coverRefIndex === pending) return pending;
        continue;
      }
      const gen = this.coverRefGeneration;
      const buildPromise = this.buildCoverRefIndex(metaStorage);
      this.coverRefIndexPromise = buildPromise;
      try {
        const built = await buildPromise;
        if (this.coverRefGeneration === gen) {
          this.coverRefIndex = built;
          if (this.coverRefIndexPromise === buildPromise) {
            this.coverRefIndexPromise = null;
          }
          return built;
        }
        if (this.coverRefIndexPromise === buildPromise) {
          this.coverRefIndexPromise = null;
        }
      } catch (err) {
        if (this.coverRefIndexPromise === buildPromise) {
          this.coverRefIndexPromise = null;
        }
        this.invalidateCoverRefIndex();
        throw err;
      }
    }
  }

  async refreshPinnedMetadata(track: Track, envContext?: TrackPinEnvContext): Promise<void> {
    try {
      const metaStorage = await caches.open(pinMetaStore);
      const existingMeta = await this.readPinMeta(track.id);
      const oldCoverHash = existingMeta?.coverHash;
      await metaStorage.delete(pinLyricsKey(track.id));
      if (oldCoverHash && oldCoverHash !== track.coverHash) {
        await this.deleteCoverIfUnreferenced(metaStorage, oldCoverHash, track.id);
      }
      await this.syncPinnedMetaAssets(metaStorage, track, envContext);
    } catch {
      this.invalidateCoverRefIndex();
      // Optional lyrics/artwork refresh failures must not drop pinned audio.
    }
  }

  private async deleteCoverIfUnreferenced(
    metaStorage: Cache,
    coverHash: string,
    excludingTrackId?: TrackId,
  ): Promise<void> {
    const index = await this.ensureCoverRefIndex(metaStorage);
    const refs = index.coverToTracks.get(coverHash);
    let stillReferenced = false;
    if (refs !== undefined) {
      if (excludingTrackId === undefined) {
        stillReferenced = refs.size > 0;
      } else {
        stillReferenced = refs.size > 1 || (refs.size === 1 && !refs.has(excludingTrackId));
      }
    }
    if (!stillReferenced) {
      await metaStorage.delete(pinCoverKey(coverHash));
    }
  }

  private async syncPinnedMetaAssets(
    metaStorage: Cache,
    track: Track,
    envContext?: TrackPinEnvContext,
    signal?: AbortSignal,
  ): Promise<void> {
    const { environmentId, rawTrackId } = resolvePinTarget(track.id, envContext);
    throwIfAborted(signal);
    await metaStorage.put(
      pinMetaKey(track.id),
      Response.json({
        ...(track.coverHash ? { coverHash: track.coverHash } : {}),
        updatedAtMs: track.updatedAtMs,
        audioUpdatedAtMs: track.audioUpdatedAtMs ?? track.updatedAtMs,
        audioRevision: audioRevisionOf(track),
      }),
    );
    this.updateCoverRefIndex(track.id, track.coverHash);
    this.broadcastPinMetaChanged();
    if (track.hasLyrics) {
      const existingLyrics = await metaStorage.match(pinLyricsKey(track.id));
      if (!existingLyrics) {
        throwIfAborted(signal);
        const target = resolveEnvFetchTarget(
          `/api/tracks/${encodeURIComponent(rawTrackId)}/lyrics`,
          environmentId,
        );
        const lyricsRes = await fetchTarget(target, signal ? { signal } : undefined);
        if (lyricsRes.ok && !lyricsRes.redirected) {
          const lyricsJson = await lyricsRes.text();
          throwIfAborted(signal);
          await metaStorage.put(
            pinLyricsKey(track.id),
            new Response(lyricsJson, { headers: { "content-type": "application/json" } }),
          );
        }
      }
    }
    if (track.coverHash) {
      await this.ensurePinnedCover(
        metaStorage,
        pinCoverKey(track.coverHash),
        environmentId,
        signal,
      );
    }
  }

  private async ensurePinnedCover(
    metaStorage: Cache,
    coverPath: string,
    environmentId: EnvironmentId | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const pendingFetch = this.inflightCoverFetches.get(coverPath);
    if (pendingFetch !== undefined) {
      await waitForAbortable(pendingFetch, signal);
      return;
    }
    let fetchJob: Promise<void>;
    fetchJob = (async () => {
      const existingCover = await metaStorage.match(coverPath);
      if (existingCover) return;
      const target = resolveEnvFetchTarget(coverPath, environmentId);
      const coverRes = await fetchTarget(target);
      if (!coverRes.ok || coverRes.redirected) return;
      const coverBlob = await coverRes.blob();
      if (coverBlob.size === 0) return;
      await metaStorage.put(
        coverPath,
        new Response(coverBlob, {
          headers: { "content-type": coverRes.headers.get("content-type") ?? "image/png" },
        }),
      );
    })().finally(() => {
      if (this.inflightCoverFetches.get(coverPath) === fetchJob) {
        this.inflightCoverFetches.delete(coverPath);
      }
    });
    this.inflightCoverFetches.set(coverPath, fetchJob);
    await waitForAbortable(fetchJob, signal);
  }

  async evictStaleForTracks(tracks: ReadonlyArray<Track>): Promise<ReadonlySet<TrackId>> {
    const pinnedIds = this.pinnedTrackIds ?? (await this.listPins());
    if (this.records.size === 0 && pinnedIds.size === 0) {
      return new Set<TrackId>();
    }
    const byId = this.records.size > 0 ? new Map<TrackId, Track>() : null;
    for (const track of tracks) {
      const inRecords = this.cachedTrackIds.has(track.id);
      const isPinned = pinnedIds.has(track.id);
      if (!inRecords && !isPinned) continue;
      this.knownTrackRevisions.set(track.id, audioRevisionOf(track));
      if (inRecords) byId!.set(track.id, track);
    }
    const staleKeys: Array<string> = [];
    const evictedTrackIds = new Set<TrackId>();
    for (const record of this.records.values()) {
      const track = byId?.get(record.trackId);
      if (track === undefined) continue;
      const audioRev = audioRevisionOf(track);
      const staleByRevision = isRevisionStale(storedRevisionOfEntry(record), audioRev);
      const staleByLosslessSize =
        !isOpusCacheKey(record.cacheKey) &&
        record.audioRevision === undefined &&
        track.sizeBytes > 0 &&
        record.sizeBytes !== track.sizeBytes;
      if (staleByRevision || staleByLosslessSize) {
        staleKeys.push(record.cacheKey);
        evictedTrackIds.add(record.trackId);
      }
    }
    if (staleKeys.length > 0) {
      await this.serialize(() => this.evict(staleKeys));
    }
    return evictedTrackIds;
  }

  async setPinned(
    track: Track,
    pinned: boolean,
    envContext?: TrackPinEnvContext,
    options?: { readonly signal?: AbortSignal },
  ) {
    const signal = options?.signal;
    throwIfAborted(signal);
    const storage = await caches.open(pinStore);
    const key = pinKey(track.id);
    if (!pinned) {
      await storage.delete(key);
      this.pinnedTrackIds?.delete(track.id);
      try {
        const metaStorage = await caches.open(pinMetaStore);
        const metaHit = await metaStorage.match(pinMetaKey(track.id));
        const savedMeta = metaHit ? ((await metaHit.json()) as PinMetaEntry) : undefined;
        const coverHash = track.coverHash ?? savedMeta?.coverHash;
        await metaStorage.delete(pinLyricsKey(track.id));
        const deletedMeta = await metaStorage.delete(pinMetaKey(track.id));
        this.updateCoverRefIndex(track.id, undefined);
        if (deletedMeta !== false) {
          this.broadcastPinMetaChanged();
        }
        if (coverHash) {
          await this.deleteCoverIfUnreferenced(metaStorage, coverHash);
        }
      } catch {
        this.invalidateCoverRefIndex();
        // Metadata cleanup is best-effort when Cache Storage omits metadata APIs.
      }
      return;
    }
    const { environmentId, rawTrackId } = resolvePinTarget(track.id, envContext);
    const audioRev = audioRevisionOf(track);
    this.rememberTrackRevision(track.id, audioRev);
    const staleKeys: Array<string> = [];
    for (const cacheKey of [track.id, `${track.id}${OPUS_KEY_SUFFIX}`]) {
      const rec = this.records.get(cacheKey);
      if (rec !== undefined && isRevisionStale(storedRevisionOfEntry(rec), audioRev)) {
        staleKeys.push(cacheKey);
      }
    }
    if (staleKeys.length > 0) {
      await this.serialize(() => this.evict(staleKeys));
    }
    const existingPinMeta = await this.readPinMeta(track.id);
    const stalePinAudio = isRevisionStale(pinAudioRevisionOf(existingPinMeta), audioRev);
    const stalePinMeta = isRevisionStale(existingPinMeta?.updatedAtMs, track.updatedAtMs);
    if (stalePinAudio || stalePinMeta) {
      try {
        const metaStorage = await caches.open(pinMetaStore);
        await metaStorage.delete(pinLyricsKey(track.id));
      } catch {
        // Ignore cleanup errors on minimal Cache mocks.
      }
    }
    throwIfAborted(signal);
    const existing = await this.read(track.id);
    const matchesLosslessSize =
      existing !== null && (track.sizeBytes <= 0 || existing.byteLength === track.sizeBytes);
    const streamTarget = resolveEnvFetchTarget(
      `/api/tracks/${encodeURIComponent(rawTrackId)}/stream`,
      environmentId,
    );
    const response = matchesLosslessSize
      ? new Response(existing)
      : await fetchTarget(streamTarget, signal ? { signal } : undefined);
    if (response.status !== 200 || response.redirected) throw new Error("Stream unavailable");
    const blob = await response.blob();
    throwIfAborted(signal);
    if (!blob.size || (track.sizeBytes > 0 && blob.size !== track.sizeBytes))
      throw new Error("Incomplete stream");
    await storage.put(key, new Response(blob));
    if (signal?.aborted) {
      try {
        await storage.delete(key);
      } catch {
        // Abort cleanup is best-effort when Cache Storage omits delete.
      }
      this.pinnedTrackIds?.delete(track.id);
      throw new DOMException("Aborted", "AbortError");
    }
    this.pinnedTrackIds?.add(track.id);
    try {
      const metaStorage = await caches.open(pinMetaStore);
      await this.syncPinnedMetaAssets(
        metaStorage,
        track,
        {
          ...(environmentId === undefined ? {} : { environmentId }),
          rawTrackId,
        },
        signal,
      );
    } catch {
      this.invalidateCoverRefIndex();
      // Optional lyrics/artwork failures must not roll back pinned audio.
    }
    if (signal?.aborted) {
      try {
        await storage.delete(key);
      } catch {
        // Abort cleanup is best-effort when Cache Storage omits delete.
      }
      this.pinnedTrackIds?.delete(track.id);
      throw new DOMException("Aborted", "AbortError");
    }
  }

  async readPinnedLyrics(trackId: TrackId): Promise<LyricsDocument | null> {
    try {
      const hit = await caches.match(pinLyricsKey(trackId), { cacheName: pinMetaStore });
      if (!hit) return null;
      return (await hit.json()) as LyricsDocument;
    } catch {
      return null;
    }
  }

  private readMemoryKey(cacheKey: string): ArrayBuffer | null {
    const record = this.records.get(cacheKey);
    if (record !== undefined) {
      const knownRevision = this.knownTrackRevisions.get(record.trackId);
      if (
        knownRevision !== undefined &&
        isRevisionStale(storedRevisionOfEntry(record), knownRevision)
      ) {
        return null;
      }
      record.lastUsedAtMs = Date.now();
    }
    const memHit = this.memoryFallback.get(cacheKey);
    return memHit !== undefined ? memHit.slice(0) : null;
  }

  private async readOpfsFile(
    dir: FileSystemDirectoryHandle,
    cacheKey: string,
  ): Promise<ArrayBuffer | null> {
    const trackId = trackIdFromCacheKey(cacheKey);
    const existingRecord = this.records.get(cacheKey);
    const knownRevision = this.knownTrackRevisions.get(trackId);
    if (
      knownRevision !== undefined &&
      existingRecord !== undefined &&
      isRevisionStale(storedRevisionOfEntry(existingRecord), knownRevision)
    ) {
      await this.evictStaleRecord(cacheKey);
      return null;
    }
    try {
      const handle = await dir.getFileHandle(this.fileNameFor(cacheKey));
      const file = await handle.getFile();
      if (!file.size || file.size > this.maxCacheBytes) {
        await this.evictStaleRecord(cacheKey);
        return null;
      }
      const buffer = await file.arrayBuffer();

      if (existingRecord === undefined) {
        const indexedByFileName = await this.readIndexFile(dir);
        const indexed = indexedByFileName.get(this.fileNameFor(cacheKey));
        const indexedRevision = indexed ? storedRevisionOfEntry(indexed) : undefined;
        if (knownRevision !== undefined && isRevisionStale(indexedRevision, knownRevision)) {
          return null;
        }
        this.setRecord(
          cacheKey,
          buildCacheMetaEntry(
            {
              cacheKey,
              trackId: indexed?.trackId ?? trackId,
              sizeBytes: buffer.byteLength,
              lastUsedAtMs: Date.now(),
            },
            {
              updatedAtMs: indexed?.updatedAtMs,
              audioRevision: indexed?.audioRevision,
            },
          ),
        );
      }
      return buffer;
    } catch {
      // Missing or unreadable file: evict the stale index entry so callers fall back to network.
      await this.evictStaleRecord(cacheKey);
      return null;
    }
  }

  async read(trackId: TrackId, streamUrl?: string): Promise<ArrayBuffer | null> {
    const knownRevision = this.knownTrackRevisions.get(trackId);
    try {
      const pin = await caches.match(pinKey(trackId), { cacheName: pinStore });
      if (pin) {
        if (knownRevision !== undefined) {
          const pinMeta = await this.readPinMeta(trackId);
          if (!isRevisionStale(pinAudioRevisionOf(pinMeta), knownRevision)) {
            return await pin.arrayBuffer();
          }
        } else {
          return await pin.arrayBuffer();
        }
      }
    } catch {
      // Cache Storage can be unavailable on insecure LAN origins.
    }
    const losslessMem = this.readMemoryKey(trackId);
    if (losslessMem !== null) return losslessMem;
    const isOpus = isOpusStreamUrl(streamUrl);
    if (isOpus) {
      const opusMem = this.readMemoryKey(streamCacheKey(trackId, streamUrl));
      if (opusMem !== null) return opusMem;
    }
    const dir = await this.getDirectory();
    if (dir === null) return null;
    const losslessOpfs = await this.readOpfsFile(dir, trackId);
    if (losslessOpfs !== null) return losslessOpfs;
    if (isOpus) {
      return this.readOpfsFile(dir, streamCacheKey(trackId, streamUrl));
    }
    return null;
  }

  write(cacheKey: string, buffer: ArrayBuffer, revision?: AudioRevision) {
    return this.serialize(async () => {
      if (buffer.byteLength > this.maxCacheBytes) return;
      const toEvict: Array<string> = [];
      if (this.records.has(cacheKey)) toEvict.push(cacheKey);
      if (!isOpusCacheKey(cacheKey)) {
        const opusKey = `${cacheKey}${OPUS_KEY_SUFFIX}`;
        if (this.records.has(opusKey)) toEvict.push(opusKey);
      }
      if (toEvict.length > 0) await this.evict(toEvict);
      await this.trim(buffer.byteLength);
      await this.store(cacheKey, buffer, revision);
    });
  }
  private async store(cacheKey: string, buffer: ArrayBuffer, revision?: AudioRevision) {
    const trackId = trackIdFromCacheKey(cacheKey);
    const resolvedRevision = revision ?? this.knownTrackRevisions.get(trackId);
    const revisionMeta =
      resolvedRevision === undefined
        ? {}
        : typeof resolvedRevision === "string"
          ? { audioRevision: resolvedRevision, updatedAtMs: revisionMtime(resolvedRevision) }
          : { updatedAtMs: resolvedRevision };
    const dir = await this.getDirectory();
    if (dir !== null) {
      try {
        const handle = await dir.getFileHandle(this.fileNameFor(cacheKey), { create: true });
        const writable = await handle.createWritable();
        await writable.write(buffer);
        await writable.close();
        this.setRecord(cacheKey, {
          cacheKey,
          trackId,
          sizeBytes: buffer.byteLength,
          lastUsedAtMs: Date.now(),
          ...revisionMeta,
        });
        this.schedulePersistIndex();
        return;
      } catch {
        // Fall through to memory cache when OPFS write is restricted.
      }
    }

    this.memoryFallback.set(cacheKey, buffer.slice(0));
    this.setRecord(cacheKey, {
      cacheKey,
      trackId,
      sizeBytes: buffer.byteLength,
      lastUsedAtMs: Date.now(),
      ...revisionMeta,
    });
  }

  async evict(cacheKeys: ReadonlyArray<string>): Promise<void> {
    const dir = await this.getDirectory();
    let changed = false;
    for (const cacheKey of cacheKeys) {
      if (this.deleteRecord(cacheKey)) changed = true;
      this.memoryFallback.delete(cacheKey);
      if (dir !== null) {
        try {
          await dir.removeEntry(this.fileNameFor(cacheKey));
        } catch {
          // Entry may already be absent.
        }
      }
    }
    if (dir !== null && changed) {
      this.schedulePersistIndex();
    }
  }

  async fetchAndCache(
    trackId: TrackId,
    signal?: AbortSignal,
    streamUrl?: string,
    onTranscodeFallback?: () => void,
    revision?: AudioRevision,
  ): Promise<ArrayBuffer> {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const targetUrl = streamUrl ?? `/api/tracks/${encodeURIComponent(trackId)}/stream`;
    const existing = await this.read(trackId, targetUrl);
    if (existing !== null) return existing;
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const isOpusRequest = isOpusStreamUrl(targetUrl);
    const inflightKey = `${trackId}:${targetUrl}`;
    const pending = this.inflight.get(inflightKey);
    if (pending !== undefined && signal === undefined) {
      return pending.then((buf) => buf.slice(0));
    }

    const effectiveRevision = revision ?? this.knownTrackRevisions.get(trackId);
    const job = (async () => {
      const target = resolveEnvFetchTarget(targetUrl);
      const response = await fetchTarget(target, signal ? { signal } : undefined);
      if (!response.ok) {
        throw new Error(`Stream fetch failed (${response.status})`);
      }
      const transcodeFallback =
        isOpusRequest && response.headers.get("X-Grace-Transcode") === "fallback";
      if (transcodeFallback) {
        onTranscodeFallback?.();
      }
      const buffer = await response.arrayBuffer();
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const cacheKey =
        isOpusRequest && !transcodeFallback ? streamCacheKey(trackId, targetUrl) : trackId;
      void this.write(cacheKey, buffer, effectiveRevision).catch(() => undefined);
      return buffer;
    })();

    this.inflight.set(inflightKey, job);
    try {
      return await job;
    } finally {
      if (this.inflight.get(inflightKey) === job) {
        this.inflight.delete(inflightKey);
      }
    }
  }

  async lookAhead(
    track: Track,
    signal: AbortSignal,
    streamUrl?: string,
    onTranscodeFallback?: () => void,
  ) {
    const audioRev = audioRevisionOf(track);
    this.rememberTrackRevision(track.id, audioRev);
    if (getNetworkProfile() !== "lan-wifi") return null;
    const base = `/api/tracks/${encodeURIComponent(track.id)}/stream`;
    const targetUrl = streamUrl ?? base;
    const isOpus = isOpusStreamUrl(targetUrl);
    const budgetCap = Math.min(this.maxCacheBytes, DEFAULT_PREFETCH_BYTE_BUDGET);
    if (!isOpus) {
      if (!Number.isFinite(track.sizeBytes) || track.sizeBytes <= 0 || track.sizeBytes > budgetCap)
        return null;
    } else if (track.durationMs > 0) {
      const estimatedOpusBytes = (track.durationMs / 1_000) * 20_000;
      if (estimatedOpusBytes > budgetCap) return null;
    }
    const hit = await this.read(track.id, targetUrl);
    if (hit) return hit;
    if (signal.aborted || getNetworkProfile() !== "lan-wifi") return null;
    const target = resolveEnvFetchTarget(targetUrl);
    const response = await fetchTarget(target, { signal });
    const length = Number(response.headers.get("content-length"));
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    if (!isOpus && length !== track.sizeBytes) {
      await response.body?.cancel();
      return null;
    }
    if (isOpus && Number.isFinite(length) && length > budgetCap) {
      await response.body?.cancel();
      return null;
    }
    const raw = await response.arrayBuffer();
    if (signal.aborted || raw.byteLength === 0 || raw.byteLength > budgetCap) return null;
    if (!isOpus && raw.byteLength !== length) return null;
    if (isOpus && Number.isFinite(length) && length > 0 && raw.byteLength !== length) return null;
    const transcodeFallback = isOpus && response.headers.get("X-Grace-Transcode") === "fallback";
    if (transcodeFallback) {
      onTranscodeFallback?.();
    }
    const cacheKey = isOpus && !transcodeFallback ? streamCacheKey(track.id, targetUrl) : track.id;
    await this.write(cacheKey, raw, audioRev);
    return raw;
  }
}

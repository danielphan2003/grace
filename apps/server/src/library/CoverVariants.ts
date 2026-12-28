// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- spawns ffmpeg and manages bounded on-disk cover variant LRU cache; logs cache initialization failures outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { LOW_RES_COVER_MIN_PX } from "./artworkQuality.ts";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import * as HttpConditional from "../http/HttpConditional.ts";

const ALLOWED_COVER_WIDTHS = [128, 256, 512, 1024, 2048, 3000] as const;
export type CoverWidth = (typeof ALLOWED_COVER_WIDTHS)[number];
export type CoverFormat = "avif" | "webp" | "jpeg";
export const COVER_VARIANT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const COVER_VARIANT_MEMORY_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const COVER_VARIANT_FALLBACK_TTL_MS = 60 * 1_000;
const COVER_VARIANT_TOUCH_THROTTLE_MS = 5 * 60 * 1_000;
export const CANONICAL_COVER_OPTIMIZE_MIN_BYTES = 16 * 1024;
export const CANONICAL_COVER_MAX_WIDTH = 3000 as const;
export { LOW_RES_COVER_MIN_PX };

export interface CoverDimensions {
  readonly width: number;
  readonly height: number;
}

const readU16BE = (b: Uint8Array, i: number): number => ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
const readU16LE = (b: Uint8Array, i: number): number => (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
const readU24LE = (b: Uint8Array, i: number): number =>
  (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8) | ((b[i + 2] ?? 0) << 16);
const readU32BE = (b: Uint8Array, i: number): number =>
  (((b[i] ?? 0) << 24) | ((b[i + 1] ?? 0) << 16) | ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0)) >>> 0;

/**
 * Pure-TypeScript image dimension reader for PNG, JPEG, WebP (VP8/VP8L/VP8X),
 * and AVIF/HEIF (ISOBMFF `ispe` box). Returns undefined when unrecognized.
 */
export const readCoverDimensions = (bytes: Uint8Array): CoverDimensions | undefined => {
  const len = bytes.byteLength;
  if (len < 12) return undefined;

  // PNG: 8-byte signature + IHDR chunk width/height at offsets 16..23
  if (
    len >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const width = readU32BE(bytes, 16);
    const height = readU32BE(bytes, 20);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }

  // WebP: RIFF....WEBP + VP8X / VP8L / VP8
  if (
    len >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const c0 = bytes[12];
    const c1 = bytes[13];
    const c2 = bytes[14];
    const c3 = bytes[15];
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
      // VP8X: 24-bit width-1 at 24, height-1 at 27
      const width = readU24LE(bytes, 24) + 1;
      const height = readU24LE(bytes, 27) + 1;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c && bytes[20] === 0x2f) {
      // VP8L: 14-bit width-1 and height-1 packed at offset 21
      const b0 = bytes[21] ?? 0;
      const b1 = bytes[22] ?? 0;
      const b2 = bytes[23] ?? 0;
      const b3 = bytes[24] ?? 0;
      const width = (b0 | ((b1 & 0x3f) << 8)) + 1;
      const height = (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)) + 1;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (
      c0 === 0x56 &&
      c1 === 0x50 &&
      c2 === 0x38 &&
      c3 === 0x20 &&
      bytes[23] === 0x9d &&
      bytes[24] === 0x01 &&
      bytes[25] === 0x2a
    ) {
      // VP8 lossy keyframe header at 26..29
      const width = readU16LE(bytes, 26) & 0x3fff;
      const height = readU16LE(bytes, 28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
  }

  // JPEG: scan SOF0..SOF15 (excluding DHT=0xC4, JPG=0xC8, DAC=0xCC)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let pos = 2;
    while (pos + 4 <= len) {
      if (bytes[pos] !== 0xff) break;
      while (pos < len && bytes[pos] === 0xff) pos += 1;
      if (pos >= len) break;
      const marker = bytes[pos] ?? 0;
      pos += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 2 > len) break;
      const segLen = readU16BE(bytes, pos);
      if (segLen < 2 || pos + segLen > len) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = readU16BE(bytes, pos + 3);
        const width = readU16BE(bytes, pos + 5);
        return width > 0 && height > 0 ? { width, height } : undefined;
      }
      pos += segLen;
    }
  }

  // AVIF / HEIF (ISOBMFF): scan `ispe` (Image Spatial Extents) property box inside first 16 KiB.
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const limit = Math.min(len - 16, 16_384);
    let best: CoverDimensions | undefined;
    for (let i = 12; i <= limit; i += 1) {
      if (
        bytes[i] === 0x69 &&
        bytes[i + 1] === 0x73 &&
        bytes[i + 2] === 0x70 &&
        bytes[i + 3] === 0x65 &&
        i >= 4
      ) {
        const boxSize = readU32BE(bytes, i - 4);
        if (boxSize === 20 && i + 16 <= len) {
          const width = readU32BE(bytes, i + 8);
          const height = readU32BE(bytes, i + 12);
          if (width > 0 && height > 0 && width <= 16_384 && height <= 16_384) {
            if (best === undefined || width * height > best.width * best.height) {
              best = { width, height };
            }
          }
        }
      }
    }
    return best;
  }

  return undefined;
};
const COVER_FFMPEG_TIMEOUT_MS = 15_000;
const ORPHAN_TMP_MAX_AGE_MS = 60 * 60 * 1_000;
const FFMPEG_CONCURRENCY_LIMIT = 3;
const COVER_FFMPEG_CONCURRENCY_LIMIT = 6;
const FFPROBE_CONCURRENCY_LIMIT = 8;

export interface CoverVariantResult {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly isFallback: boolean;
}

interface CacheFileEntry {
  readonly size: number;
  readonly mtimeMs: number;
}

interface DirectoryCacheState {
  totalBytes: number;
  readonly files: Map<string, CacheFileEntry>;
  sortedByMtime: boolean;
  maxMtimeMs: number;
  initialized: boolean;
  initPromise: Promise<void> | undefined;
  evicting: Promise<void> | undefined;
  pendingEvictMaxBytes: number | undefined;
}

const MEMORY_CACHE_SUFFIX = NodeCrypto.randomBytes(6).toString("hex");
const inFlightVariants = new Map<
  string,
  Promise<Exit.Exit<Option.Option<CoverVariantResult>, unknown>>
>();
const dirCaches = new Map<string, DirectoryCacheState>();
interface VariantMemoryCacheEntry {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly isFallback: boolean;
  readonly expiresAtMs?: number | undefined;
}
const variantMemoryCache = new Map<string, VariantMemoryCacheEntry>();
let variantMemoryCacheBytes = 0;
const variantGenerations = new Map<string, number>();

export const getCoverVariantMemoryCacheStats = () => ({
  entries: variantMemoryCache.size,
  totalBytes: variantMemoryCacheBytes,
  maxBytes: COVER_VARIANT_MEMORY_CACHE_MAX_BYTES,
});

export const clearCoverVariantMemoryCache = (): void => {
  variantMemoryCache.clear();
  variantMemoryCacheBytes = 0;
};

export const createPermitPool = (limit: number) => {
  let active = 0;
  const waiters: Array<(() => void) | undefined> = [];
  let head = 0;
  const dequeue = (): (() => void) | undefined => {
    if (head >= waiters.length) return undefined;
    const next = waiters[head];
    waiters[head] = undefined;
    head += 1;
    if (head === waiters.length) {
      waiters.length = 0;
      head = 0;
    } else if (head >= 64 && head * 2 >= waiters.length) {
      waiters.splice(0, head);
      head = 0;
    }
    return next;
  };
  return async <A>(fn: () => Promise<A>): Promise<A> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    } else {
      active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = dequeue();
      if (next !== undefined) {
        next();
      } else {
        active -= 1;
      }
    }
  };
};

export const withFfmpegPermit = createPermitPool(FFMPEG_CONCURRENCY_LIMIT);
export const withCoverPermit = createPermitPool(COVER_FFMPEG_CONCURRENCY_LIMIT);
export const withFfprobePermit = createPermitPool(FFPROBE_CONCURRENCY_LIMIT);

export const resolveCacheRoot = (dbPath: string): string => {
  if (dbPath === ":memory:" || dbPath.startsWith("file::memory:")) {
    return NodePath.join(NodeOS.tmpdir(), `grace-cache-${MEMORY_CACHE_SUFFIX}`);
  }
  return NodePath.dirname(NodePath.resolve(dbPath));
};

const resolveCoverCacheDir = (dbPath: string): string =>
  NodePath.join(resolveCacheRoot(dbPath), "cover-variants");

const sanitizeSegment = (raw: string): string => raw.replace(/[^a-zA-Z0-9_-]/gu, "_");

const getVariantGeneration = (hashKey: string): number => variantGenerations.get(hashKey) ?? 0;

const variantKeyMatchesHash = (key: string, hashKey: string): boolean =>
  NodePath.basename(key).startsWith(`${hashKey}-`);

const getMemoryCachedVariant = (
  destPath: string,
  nowMs: number,
): VariantMemoryCacheEntry | undefined => {
  const hit = variantMemoryCache.get(destPath);
  if (hit === undefined) return undefined;
  if (hit.expiresAtMs !== undefined && nowMs >= hit.expiresAtMs) {
    variantMemoryCache.delete(destPath);
    variantMemoryCacheBytes = Math.max(0, variantMemoryCacheBytes - hit.bytes.byteLength);
    return undefined;
  }
  variantMemoryCache.delete(destPath);
  variantMemoryCache.set(destPath, hit);
  return hit;
};

const putMemoryCachedVariant = (destPath: string, entry: VariantMemoryCacheEntry): void => {
  const bytes = entry.bytes.byteLength;
  if (bytes > COVER_VARIANT_MEMORY_CACHE_MAX_BYTES) return;
  const existing = variantMemoryCache.get(destPath);
  if (existing !== undefined) {
    variantMemoryCache.delete(destPath);
    variantMemoryCacheBytes = Math.max(0, variantMemoryCacheBytes - existing.bytes.byteLength);
  }
  while (
    variantMemoryCache.size > 0 &&
    variantMemoryCacheBytes + bytes > COVER_VARIANT_MEMORY_CACHE_MAX_BYTES
  ) {
    const oldest = variantMemoryCache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = variantMemoryCache.get(oldest);
    variantMemoryCache.delete(oldest);
    if (evicted !== undefined) {
      variantMemoryCacheBytes = Math.max(0, variantMemoryCacheBytes - evicted.bytes.byteLength);
    }
  }
  variantMemoryCache.set(destPath, entry);
  variantMemoryCacheBytes += bytes;
};

export const invalidateCoverVariants = async (
  dbPath: string | undefined,
  hash: string,
): Promise<void> => {
  const hashKey = sanitizeSegment(hash);
  if (hashKey.length === 0) return;
  variantGenerations.set(hashKey, getVariantGeneration(hashKey) + 1);
  for (const key of variantMemoryCache.keys()) {
    if (!variantKeyMatchesHash(key, hashKey)) continue;
    const entry = variantMemoryCache.get(key);
    variantMemoryCache.delete(key);
    if (entry !== undefined) {
      variantMemoryCacheBytes = Math.max(0, variantMemoryCacheBytes - entry.bytes.byteLength);
    }
  }
  for (const key of inFlightVariants.keys()) {
    if (variantKeyMatchesHash(key, hashKey)) inFlightVariants.delete(key);
  }
  if (dbPath === undefined) return;
  const cacheDir = resolveCoverCacheDir(dbPath);
  const state = dirCaches.get(NodePath.resolve(cacheDir));
  const removals: Array<Promise<unknown>> = [];
  for (const width of ALLOWED_COVER_WIDTHS) {
    for (const format of ["avif", "webp", "jpeg"] as const) {
      const filePath = NodePath.resolve(variantFilePath(dbPath, hash, width, format));
      if (state !== undefined) {
        const existing = state.files.get(filePath);
        if (existing !== undefined) {
          state.files.delete(filePath);
          state.totalBytes = Math.max(0, state.totalBytes - existing.size);
        }
      }
      removals.push(NodeFSP.unlink(filePath).catch(() => undefined));
    }
  }
  await Promise.all(removals);
};

const variantFilePath = (
  dbPath: string,
  hash: string,
  width: CoverWidth,
  format: CoverFormat,
): string => {
  const ext = format === "avif" ? "avif" : format === "webp" ? "webp" : "jpg";
  return NodePath.join(resolveCoverCacheDir(dbPath), `${sanitizeSegment(hash)}-${width}.${ext}`);
};

export const parseCoverWidth = (raw: string | null | undefined): CoverWidth | undefined => {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  if (parsed <= 128) return 128;
  if (parsed <= 256) return 256;
  if (parsed <= 512) return 512;
  if (parsed <= 1024) return 1024;
  if (parsed <= 2048) return 2048;
  return 3000;
};

export interface ReplaceCanonicalCoverOptions {
  /** Allow a different image with the same resolution to replace the existing cover. */
  readonly allowEqual?: boolean;
  /** Allow an explicit manual selection to replace the cover with a smaller image. */
  readonly allowLower?: boolean;
  /** Replace when existing cover dimensions are unknown or not recorded. */
  readonly replaceUnknown?: boolean;
}

export const shouldReplaceCanonicalCover = (
  existing: { readonly width?: number; readonly height?: number } | undefined,
  sourceBytes: Uint8Array,
  options?: ReplaceCanonicalCoverOptions,
): boolean => {
  if (existing === undefined) return false;
  const existingMin = Math.min(existing.width ?? 0, existing.height ?? 0);
  if (existingMin <= 0) return options?.replaceUnknown === true;
  const source = readCoverDimensions(sourceBytes);
  if (source === undefined) return false;
  if (options?.allowLower === true) return true;
  const sourceMin = Math.min(source.width, source.height);
  return options?.allowEqual === true ? sourceMin >= existingMin : sourceMin > existingMin;
};

/**
 * Verify that an AVIF container has a valid ftyp header and at least one
 * non-empty mdat box so header-only ffmpeg glitches (e.g. 289-byte stubs)
 * are rejected before being stored or cached.
 */
export const isValidAvifPayload = (bytes: Uint8Array): boolean => {
  if (bytes.byteLength < 32) return false;
  const readFourCc = (offset: number): string =>
    String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
  const readUint32 = (offset: number): number =>
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0;

  let offset = 0;
  let hasFtyp = false;
  let hasNonEmptyMdat = false;
  while (offset + 8 <= bytes.byteLength) {
    const rawSize = readUint32(offset);
    const boxType = readFourCc(offset + 4);
    let headerSize = 8;
    let boxSize: number;
    if (rawSize === 0) {
      boxSize = bytes.byteLength - offset;
    } else if (rawSize === 1) {
      if (offset + 16 > bytes.byteLength) return false;
      headerSize = 16;
      const hi = readUint32(offset + 8);
      const lo = readUint32(offset + 12);
      boxSize = hi * 0x1_0000_0000 + lo;
    } else {
      boxSize = rawSize;
    }
    if (boxSize < headerSize || offset + boxSize > bytes.byteLength) return false;
    if (offset === 0 && boxType === "ftyp") hasFtyp = true;
    if (boxType === "mdat" && boxSize > headerSize) hasNonEmptyMdat = true;
    offset += boxSize;
  }
  return hasFtyp && hasNonEmptyMdat;
};

export const acceptsCoverFormat = (acceptHeader: string | undefined, mimeType: string): boolean =>
  HttpConditional.acceptsHeaderValue(acceptHeader, mimeType, false);

export const isValidWebpPayload = (bytes: Uint8Array): boolean =>
  bytes.byteLength > 12 &&
  bytes[0] === 0x52 &&
  bytes[1] === 0x49 &&
  bytes[2] === 0x46 &&
  bytes[3] === 0x46 &&
  bytes[8] === 0x57 &&
  bytes[9] === 0x45 &&
  bytes[10] === 0x42 &&
  bytes[11] === 0x50;

export const selectCoverFormat = (acceptHeader: string | undefined): CoverFormat => {
  if (acceptHeader === undefined) return "jpeg";
  if (acceptsCoverFormat(acceptHeader, "image/webp")) return "webp";
  if (acceptsCoverFormat(acceptHeader, "image/avif")) return "avif";
  return "jpeg";
};

export const isCanonicalCoverOptimizable = (mimeType: string, sizeBytes: number): boolean => {
  const normalized = mimeType.trim().toLowerCase();
  return (
    normalized !== "image/webp" &&
    normalized !== "image/avif" &&
    sizeBytes > CANONICAL_COVER_OPTIMIZE_MIN_BYTES
  );
};

export const coverVariantEtag = (
  hash: string,
  width?: CoverWidth,
  format?: CoverFormat,
  version = 0,
): string => {
  const versioned = version > 0 ? `${hash}-v${version}` : hash;
  return width !== undefined && format !== undefined
    ? `${versioned}-w${width}-${format}`
    : versioned;
};

export const coverVariantMimeType = (format: CoverFormat): string =>
  format === "avif" ? "image/avif" : format === "webp" ? "image/webp" : "image/jpeg";

const getDirCacheState = (dirPath: string): DirectoryCacheState => {
  const resolvedDir = NodePath.resolve(dirPath);
  let state = dirCaches.get(resolvedDir);
  if (state === undefined) {
    state = {
      totalBytes: 0,
      files: new Map<string, CacheFileEntry>(),
      sortedByMtime: true,
      maxMtimeMs: -Infinity,
      initialized: false,
      initPromise: undefined,
      evicting: undefined,
      pendingEvictMaxBytes: undefined,
    };
    dirCaches.set(resolvedDir, state);
  }
  return state;
};

const sortFilesByMtime = (state: DirectoryCacheState): void => {
  const sorted = [...state.files.entries()].sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
  state.files.clear();
  let maxMtimeMs = -Infinity;
  for (const [filePath, entry] of sorted) {
    state.files.set(filePath, entry);
    if (entry.mtimeMs > maxMtimeMs) maxMtimeMs = entry.mtimeMs;
  }
  state.maxMtimeMs = maxMtimeMs;
  state.sortedByMtime = true;
};

const runEvictionPass = (state: DirectoryCacheState, maxBytes: number): Promise<void> => {
  if (state.totalBytes <= maxBytes) {
    return Promise.resolve();
  }
  if (state.evicting !== undefined) {
    state.pendingEvictMaxBytes =
      state.pendingEvictMaxBytes === undefined
        ? maxBytes
        : Math.min(state.pendingEvictMaxBytes, maxBytes);
    return state.evicting;
  }

  const pass = (async () => {
    let targetMaxBytes: number | undefined = maxBytes;
    while (targetMaxBytes !== undefined) {
      const limit: number = targetMaxBytes;
      state.pendingEvictMaxBytes = undefined;
      if (state.totalBytes > limit) {
        if (!state.sortedByMtime) {
          sortFilesByMtime(state);
        }
        for (const [filePath, entry] of state.files) {
          if (state.totalBytes <= limit) break;
          if (!state.sortedByMtime) {
            state.pendingEvictMaxBytes =
              state.pendingEvictMaxBytes === undefined
                ? limit
                : Math.min(state.pendingEvictMaxBytes, limit);
            break;
          }
          await NodeFSP.unlink(filePath).catch(() => undefined);
          const current = state.files.get(filePath);
          if (current !== undefined && current === entry) {
            state.files.delete(filePath);
            state.totalBytes = Math.max(0, state.totalBytes - current.size);
          }
        }
        if (state.files.size === 0) {
          state.maxMtimeMs = -Infinity;
          state.sortedByMtime = true;
        }
      }
      targetMaxBytes = state.pendingEvictMaxBytes;
    }
  })().finally(() => {
    state.evicting = undefined;
  });

  state.evicting = pass;
  return pass;
};

const initializeDirectoryCache = (
  dirPath: string,
  maxBytes: number,
  nowMs: number,
): Promise<void> => {
  const state = getDirCacheState(dirPath);
  if (state.initialized) {
    return Promise.resolve();
  }
  if (state.initPromise !== undefined) {
    return state.initPromise;
  }

  const resolvedDir = NodePath.resolve(dirPath);
  const init = (async () => {
    let initFailed = false;
    try {
      const entries = await NodeFSP.readdir(resolvedDir, { withFileTypes: true });
      const regularFiles: Array<string> = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const fullPath = NodePath.join(resolvedDir, entry.name);
        if (entry.name.includes(".tmp-")) {
          try {
            const stat = await NodeFSP.stat(fullPath);
            if (nowMs - stat.mtimeMs >= ORPHAN_TMP_MAX_AGE_MS) {
              await NodeFSP.unlink(fullPath).catch(() => undefined);
            }
          } catch {
            // Ignore files removed concurrently.
          }
          continue;
        }
        regularFiles.push(fullPath);
      }

      const STAT_BATCH_SIZE = 16;
      for (let i = 0; i < regularFiles.length; i += STAT_BATCH_SIZE) {
        const batch = regularFiles.slice(i, i + STAT_BATCH_SIZE);
        const results = await Promise.all(
          batch.map(async (fullPath) => {
            try {
              const stat = await NodeFSP.stat(fullPath);
              return { fullPath, size: stat.size, mtimeMs: stat.mtimeMs };
            } catch {
              return undefined;
            }
          }),
        );
        for (const item of results) {
          if (item === undefined) continue;
          if (!state.files.has(item.fullPath)) {
            state.files.set(item.fullPath, { size: item.size, mtimeMs: item.mtimeMs });
            state.totalBytes += item.size;
          }
        }
      }
    } catch (error) {
      // ENOENT means the cache directory does not exist yet; other failures are surfaced.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        initFailed = true;
        console.error(`Failed to initialize cache directory ${resolvedDir}:`, error);
      }
    }

    if (!initFailed) {
      sortFilesByMtime(state);
      state.initialized = true;
      if (state.totalBytes > maxBytes) {
        await runEvictionPass(state, maxBytes);
      }
    }
  })().finally(() => {
    state.initPromise = undefined;
  });

  state.initPromise = init;
  return init;
};

export const recordCacheWrite = (
  dirPath: string,
  filePath: string,
  size: number,
  mtimeMs: number,
  maxBytes: number,
  nowMs: number,
): Promise<void> => {
  const state = getDirCacheState(dirPath);
  const resolvedFile = NodePath.resolve(filePath);
  const previous = state.files.get(resolvedFile);
  if (previous !== undefined) {
    state.totalBytes = Math.max(0, state.totalBytes - previous.size);
    state.files.delete(resolvedFile);
  }
  state.files.set(resolvedFile, { size, mtimeMs });
  state.totalBytes += size;
  if (!(mtimeMs >= state.maxMtimeMs)) {
    state.sortedByMtime = false;
  } else {
    state.maxMtimeMs = mtimeMs;
  }

  if (!state.initialized) {
    return initializeDirectoryCache(dirPath, maxBytes, nowMs);
  }
  if (state.totalBytes > maxBytes) {
    return runEvictionPass(state, maxBytes);
  }
  return Promise.resolve();
};

export const recordCacheTouch = (dirPath: string, filePath: string, mtimeMs: number): void => {
  const state = dirCaches.get(NodePath.resolve(dirPath));
  if (state === undefined) return;
  const resolvedFile = NodePath.resolve(filePath);
  const existing = state.files.get(resolvedFile);
  if (existing === undefined) return;
  state.files.delete(resolvedFile);
  state.files.set(resolvedFile, { size: existing.size, mtimeMs });
  if (!(mtimeMs >= state.maxMtimeMs)) {
    state.sortedByMtime = false;
  } else {
    state.maxMtimeMs = mtimeMs;
  }
};

const touchCachedVariant = (dirPath: string, filePath: string, nowMs: number): void => {
  const state = dirCaches.get(NodePath.resolve(dirPath));
  const resolvedFile = NodePath.resolve(filePath);
  const existing = state?.files.get(resolvedFile);
  const shouldTouchDisk =
    existing !== undefined && nowMs - existing.mtimeMs >= COVER_VARIANT_TOUCH_THROTTLE_MS;
  recordCacheTouch(dirPath, resolvedFile, nowMs);
  if (shouldTouchDisk) {
    const nowSec = nowMs / 1_000;
    void NodeFSP.utimes(resolvedFile, nowSec, nowSec).catch(() => undefined);
  }
};

export const evictDirectoryLru = async (
  dirPath: string,
  maxBytes: number,
  nowMs: number,
): Promise<void> => {
  const state = getDirCacheState(dirPath);
  if (!state.initialized) {
    await initializeDirectoryCache(dirPath, maxBytes, nowMs);
  }
  if (state.totalBytes > maxBytes) {
    await runEvictionPass(state, maxBytes);
  }
};

const ensureCacheInitialized = (cacheDir: string, nowMs: number): void => {
  const state = getDirCacheState(cacheDir);
  if (state.initialized || state.initPromise !== undefined) return;
  void initializeDirectoryCache(cacheDir, COVER_VARIANT_CACHE_MAX_BYTES, nowMs);
};

const spawnFfmpegToFile = (args: ReadonlyArray<string>): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const child = NodeChildProcess.spawn("ffmpeg", args, {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: COVER_FFMPEG_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    child.on("error", () => resolve(false));
    child.on("close", (code, signal) => resolve(code === 0 && signal === null));
  });

const buildCoverFfmpegArgs = (
  inPath: string,
  maxWidth: number,
  format: CoverFormat,
  outPath: string,
  crf = 26,
  avifEncoder: "libsvtav1" | "libaom-av1" = "libsvtav1",
): ReadonlyArray<string> => {
  if (format === "avif") {
    if (avifEncoder === "libsvtav1") {
      return [
        "-v",
        "error",
        "-y",
        "-i",
        inPath,
        "-vf",
        `scale='min(${maxWidth},iw)':'min(${maxWidth},ih)':force_original_aspect_ratio=decrease:flags=lanczos,scale='max(2,trunc(iw/2)*2)':'max(2,trunc(ih/2)*2)',format=yuv420p`,
        "-frames:v",
        "1",
        "-c:v",
        "libsvtav1",
        "-preset",
        "6",
        "-crf",
        String(crf),
        "-svtav1-params",
        "avif=1:lp=2:tune=0",
        "-f",
        "avif",
        outPath,
      ];
    }
    return [
      "-v",
      "error",
      "-y",
      "-i",
      inPath,
      "-vf",
      `scale='min(${maxWidth},iw)':'min(${maxWidth},ih)':force_original_aspect_ratio=decrease:flags=lanczos,format=yuv420p`,
      "-frames:v",
      "1",
      "-c:v",
      "libaom-av1",
      "-still-picture",
      "1",
      "-cpu-used",
      "6",
      "-crf",
      String(crf),
      "-threads",
      "2",
      "-f",
      "avif",
      outPath,
    ];
  }
  if (format === "webp") {
    return [
      "-v",
      "error",
      "-y",
      "-i",
      inPath,
      "-vf",
      `scale='min(${maxWidth},iw)':'min(${maxWidth},ih)':force_original_aspect_ratio=decrease:flags=lanczos`,
      "-frames:v",
      "1",
      "-c:v",
      "libwebp",
      "-quality",
      "82",
      "-compression_level",
      "4",
      "-f",
      "webp",
      outPath,
    ];
  }
  return [
    "-v",
    "error",
    "-y",
    "-i",
    inPath,
    "-vf",
    `scale='min(${maxWidth},iw)':'min(${maxWidth},ih)':force_original_aspect_ratio=decrease:flags=lanczos,format=yuv420p`,
    "-frames:v",
    "1",
    "-c:v",
    "mjpeg",
    "-q:v",
    "3",
    "-f",
    "image2",
    outPath,
  ];
};

interface BunImageInstance {
  resize(
    width: number,
    height?: number,
    options?: {
      readonly fit?: "fill" | "inside";
      readonly withoutEnlargement?: boolean;
    },
  ): BunImageInstance;
  webp(options?: { readonly quality?: number }): BunImageInstance;
  jpeg(options?: { readonly quality?: number }): BunImageInstance;
  bytes(): Promise<Uint8Array>;
}

interface BunImageConstructor {
  new (input: Uint8Array): BunImageInstance;
}

const getBunImageCtor = (): BunImageConstructor | undefined => {
  const candidate = (globalThis as { readonly Bun?: { readonly Image?: unknown } }).Bun?.Image;
  return typeof candidate === "function" ? (candidate as BunImageConstructor) : undefined;
};

const encodeCoverWithBunImage = async (
  sourceBytes: Uint8Array,
  sourceMimeType: string | undefined,
  maxWidth: number,
  format: CoverFormat,
  quality: number,
): Promise<Uint8Array | null> => {
  if (format === "avif") return null;
  if (sourceMimeType?.trim().toLowerCase() === "image/avif") return null;
  const BunImage = getBunImageCtor();
  if (BunImage === undefined) return null;
  try {
    const pipeline = new BunImage(sourceBytes).resize(maxWidth, maxWidth, {
      fit: "inside",
      withoutEnlargement: true,
    });
    const encoded =
      format === "webp"
        ? await pipeline.webp({ quality }).bytes()
        : await pipeline.jpeg({ quality }).bytes();
    if (encoded.byteLength === 0) return null;
    if (format === "webp" && !isValidWebpPayload(encoded)) return null;
    return encoded;
  } catch {
    return null;
  }
};

const encodeCoverToTmp = async (
  sourceBytes: Uint8Array,
  maxWidth: number,
  format: CoverFormat,
  tmpPath: string,
  crf = 26,
  sourceMimeType?: string,
  skipBunImage = false,
): Promise<Uint8Array | null> => {
  if (!skipBunImage) {
    const quality = crf <= 24 ? 84 : 82;
    const bunEncoded = await withCoverPermit(() =>
      encodeCoverWithBunImage(sourceBytes, sourceMimeType, maxWidth, format, quality),
    );
    if (bunEncoded !== null) {
      await NodeFSP.writeFile(tmpPath, bunEncoded);
      return bunEncoded;
    }
  }

  // ISOBMFF/AVIF inputs require a seekable file because ffmpeg's mov/mp4 demuxer
  // cannot seek back to container boxes over pipe:0.
  const inPath = `${tmpPath}.in`;
  await NodeFSP.writeFile(inPath, sourceBytes);
  try {
    const readValidOutput = async (): Promise<Uint8Array | null> => {
      const bytes = await NodeFSP.readFile(tmpPath).catch(() => null);
      if (bytes === null || bytes.byteLength === 0) return null;
      const out = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (format === "avif" && !isValidAvifPayload(out)) return null;
      return out;
    };

    const result = await withCoverPermit(async () => {
      if (format === "avif") {
        const svtOk = await spawnFfmpegToFile(
          buildCoverFfmpegArgs(inPath, maxWidth, "avif", tmpPath, crf, "libsvtav1"),
        );
        if (svtOk) {
          const valid = await readValidOutput();
          if (valid !== null) return valid;
        }
        await NodeFSP.unlink(tmpPath).catch(() => undefined);
        const aomOk = await spawnFfmpegToFile(
          buildCoverFfmpegArgs(inPath, maxWidth, "avif", tmpPath, crf, "libaom-av1"),
        );
        if (!aomOk) return null;
        return readValidOutput();
      }
      const ok = await spawnFfmpegToFile(
        buildCoverFfmpegArgs(inPath, maxWidth, format, tmpPath, crf),
      );
      if (!ok) return null;
      return readValidOutput();
    });

    if (result === null) {
      await NodeFSP.unlink(tmpPath).catch(() => undefined);
      return null;
    }
    return result;
  } finally {
    await NodeFSP.unlink(inPath).catch(() => undefined);
  }
};

export const optimizeCanonicalCover = async (
  sourceBytes: Uint8Array,
  sourceMimeType: string,
): Promise<{
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly optimized: boolean;
  readonly attempted: boolean;
}> => {
  const normalizedMime = sourceMimeType.trim().toLowerCase();
  if (
    normalizedMime === "image/webp" ||
    normalizedMime === "image/avif" ||
    sourceBytes.byteLength <= CANONICAL_COVER_OPTIMIZE_MIN_BYTES
  ) {
    return { data: sourceBytes, mimeType: sourceMimeType, optimized: false, attempted: true };
  }
  const bunEncoded = await withCoverPermit(() =>
    encodeCoverWithBunImage(sourceBytes, normalizedMime, CANONICAL_COVER_MAX_WIDTH, "webp", 82),
  );
  if (bunEncoded !== null) {
    if (bunEncoded.byteLength < sourceBytes.byteLength) {
      return { data: bunEncoded, mimeType: "image/webp", optimized: true, attempted: true };
    }
    return { data: sourceBytes, mimeType: sourceMimeType, optimized: false, attempted: true };
  }
  const tmpPath = NodePath.join(
    NodeOS.tmpdir(),
    `grace-canonical-${NodeCrypto.randomBytes(6).toString("hex")}.webp`,
  );
  try {
    const encoded = await encodeCoverToTmp(
      sourceBytes,
      CANONICAL_COVER_MAX_WIDTH,
      "webp",
      tmpPath,
      24,
      normalizedMime,
      true,
    );
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    if (encoded === null) {
      return { data: sourceBytes, mimeType: sourceMimeType, optimized: false, attempted: false };
    }
    if (encoded.byteLength < sourceBytes.byteLength) {
      return { data: encoded, mimeType: "image/webp", optimized: true, attempted: true };
    }
    return { data: sourceBytes, mimeType: sourceMimeType, optimized: false, attempted: true };
  } catch {
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    return { data: sourceBytes, mimeType: sourceMimeType, optimized: false, attempted: false };
  }
};

const runCoverTranscode = async (
  sourceBytes: Uint8Array,
  sourceMimeType: string,
  width: CoverWidth,
  format: CoverFormat,
  destPath: string,
  nowMs: number,
  isStale: () => boolean,
): Promise<Uint8Array | null> => {
  const dir = NodePath.dirname(destPath);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tmpPath = `${destPath}.tmp-${NodeCrypto.randomBytes(6).toString("hex")}`;

  try {
    const crf = width >= 2048 ? 26 : width >= 1024 ? 24 : 26;
    const bytes = await encodeCoverToTmp(sourceBytes, width, format, tmpPath, crf, sourceMimeType);
    if (bytes === null) {
      return null;
    }
    if (isStale()) {
      await NodeFSP.unlink(tmpPath).catch(() => undefined);
      return null;
    }

    await NodeFSP.rename(tmpPath, destPath);
    if (isStale()) {
      await NodeFSP.unlink(destPath).catch(() => undefined);
      return null;
    }
    void recordCacheWrite(
      dir,
      destPath,
      bytes.byteLength,
      nowMs,
      COVER_VARIANT_CACHE_MAX_BYTES,
      nowMs,
    );
    return bytes;
  } catch {
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    return null;
  }
};

const readCachedVariantBytes = async (
  destPath: string,
  nowMs: number,
): Promise<Uint8Array | undefined> => {
  try {
    const buf = await NodeFSP.readFile(destPath);
    touchCachedVariant(NodePath.dirname(destPath), destPath, nowMs);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch {
    return undefined;
  }
};

export const statCachedVariant = Effect.fn("CoverVariants.statCachedVariant")(function* (
  dbPath: string,
  hash: string,
  width: CoverWidth,
  format: CoverFormat,
) {
  const nowMs = yield* Clock.currentTimeMillis;
  ensureCacheInitialized(resolveCoverCacheDir(dbPath), nowMs);
  const destPath = variantFilePath(dbPath, hash, width, format);
  const cached = getMemoryCachedVariant(destPath, nowMs);
  if (cached !== undefined) {
    touchCachedVariant(NodePath.dirname(destPath), destPath, nowMs);
    return cached.bytes.byteLength;
  }
  return yield* Effect.promise(async () => {
    try {
      const info = await NodeFSP.stat(destPath);
      return info.isFile() ? info.size : undefined;
    } catch {
      return undefined;
    }
  });
});

export const getOrCreateVariant = Effect.fn("CoverVariants.getOrCreateVariant")(function* <
  E,
>(options: {
  readonly dbPath: string;
  readonly hash: string;
  readonly width: CoverWidth;
  readonly format: CoverFormat;
  readonly loadOriginal: Effect.Effect<
    Option.Option<{ readonly data: Uint8Array; readonly mimeType: string }>,
    E
  >;
}) {
  const nowMs = yield* Clock.currentTimeMillis;
  ensureCacheInitialized(resolveCoverCacheDir(options.dbPath), nowMs);
  const destPath = variantFilePath(options.dbPath, options.hash, options.width, options.format);
  const dirPath = NodePath.dirname(destPath);
  const hashKey = sanitizeSegment(options.hash);
  const generation = getVariantGeneration(hashKey);
  const isStale = () => getVariantGeneration(hashKey) !== generation;
  const memoryCached = getMemoryCachedVariant(destPath, nowMs);
  if (memoryCached !== undefined) {
    touchCachedVariant(dirPath, destPath, nowMs);
    return Option.some<CoverVariantResult>({
      bytes: memoryCached.bytes,
      contentType: memoryCached.contentType,
      isFallback: memoryCached.isFallback,
    });
  }
  const cached = yield* Effect.promise(() => readCachedVariantBytes(destPath, nowMs));
  if (cached !== undefined) {
    const contentType = coverVariantMimeType(options.format);
    if (!isStale()) {
      putMemoryCachedVariant(destPath, { bytes: cached, contentType, isFallback: false });
    }
    return Option.some<CoverVariantResult>({
      bytes: cached,
      contentType,
      isFallback: false,
    });
  }

  const exit = yield* Effect.promise(() => {
    const existing = inFlightVariants.get(destPath);
    if (existing !== undefined) {
      return existing as Promise<Exit.Exit<Option.Option<CoverVariantResult>, E>>;
    }
    let job: Promise<Exit.Exit<Option.Option<CoverVariantResult>, E>>;
    job = (async () => {
      const originalExit = await Effect.runPromiseExit(options.loadOriginal);
      if (Exit.isFailure(originalExit)) {
        return Exit.failCause(originalExit.cause);
      }
      const original = originalExit.value;
      if (Option.isNone(original)) {
        return Exit.succeed(Option.none<CoverVariantResult>());
      }
      // Canonical WebP/AVIF covers are already compressed; pass them through when the
      // requested tier does not require downscaling to avoid double-lossy re-encoding.
      const originalMime = original.value.mimeType.trim().toLowerCase();
      const originalDimensions = readCoverDimensions(original.value.data);
      const originalMinWidth =
        originalDimensions === undefined
          ? 1024
          : Math.min(originalDimensions.width, originalDimensions.height);
      if (
        options.width >= originalMinWidth &&
        ((options.format === "webp" &&
          originalMime === "image/webp" &&
          isValidWebpPayload(original.value.data)) ||
          (options.format === "avif" &&
            originalMime === "image/avif" &&
            isValidAvifPayload(original.value.data)))
      ) {
        const result: CoverVariantResult = {
          bytes: original.value.data,
          contentType: originalMime,
          isFallback: false,
        };
        if (!isStale()) {
          putMemoryCachedVariant(destPath, {
            bytes: result.bytes,
            contentType: result.contentType,
            isFallback: false,
          });
        }
        return Exit.succeed(Option.some(result));
      }
      const transcoded = await runCoverTranscode(
        original.value.data,
        original.value.mimeType,
        options.width,
        options.format,
        destPath,
        nowMs,
        isStale,
      );
      if (transcoded !== null) {
        const result: CoverVariantResult = {
          bytes: transcoded,
          contentType: coverVariantMimeType(options.format),
          isFallback: false,
        };
        if (!isStale()) {
          putMemoryCachedVariant(destPath, {
            bytes: result.bytes,
            contentType: result.contentType,
            isFallback: false,
          });
        }
        return Exit.succeed(Option.some(result));
      }
      const fallback: CoverVariantResult = {
        bytes: original.value.data,
        contentType: original.value.mimeType,
        isFallback: true,
      };
      if (!isStale()) {
        putMemoryCachedVariant(destPath, {
          bytes: fallback.bytes,
          contentType: fallback.contentType,
          isFallback: true,
          expiresAtMs: nowMs + COVER_VARIANT_FALLBACK_TTL_MS,
        });
      }
      return Exit.succeed(Option.some(fallback));
    })().finally(() => {
      if (inFlightVariants.get(destPath) === job) {
        inFlightVariants.delete(destPath);
      }
    });
    inFlightVariants.set(destPath, job);
    return job;
  });

  if (Exit.isFailure(exit)) {
    return yield* Effect.failCause(exit.cause);
  }
  return exit.value;
});

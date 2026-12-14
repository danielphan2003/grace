// @effect-diagnostics nodeBuiltinImport:off -- spawns ffmpeg and manages bounded on-disk cover variant LRU cache.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

const ALLOWED_COVER_WIDTHS = [128, 256, 512] as const;
export type CoverWidth = (typeof ALLOWED_COVER_WIDTHS)[number];
export type CoverFormat = "webp" | "jpeg";
export const COVER_VARIANT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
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

const createPermitPool = (limit: number) => {
  let active = 0;
  const waiters: Array<() => void> = [];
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
      const next = waiters.shift();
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

const variantFilePath = (
  dbPath: string,
  hash: string,
  width: CoverWidth,
  format: CoverFormat,
): string => {
  const ext = format === "webp" ? "webp" : "jpg";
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
  return 512;
};

export const selectCoverFormat = (acceptHeader: string | undefined): CoverFormat => {
  if (acceptHeader === undefined) return "jpeg";
  for (const part of acceptHeader.split(",")) {
    const segments = part
      .trim()
      .toLowerCase()
      .split(";")
      .map((s) => s.trim());
    if (segments[0] !== "image/webp") continue;
    const qParam = segments.slice(1).find((s) => s.startsWith("q="));
    if (qParam !== undefined) {
      const q = Number.parseFloat(qParam.slice(2));
      if (Number.isFinite(q) && q <= 0) continue;
    }
    return "webp";
  }
  return "jpeg";
};

export const coverVariantEtag = (hash: string, width?: CoverWidth, format?: CoverFormat): string =>
  width !== undefined && format !== undefined ? `${hash}-w${width}-${format}` : hash;

export const coverVariantMimeType = (format: CoverFormat): string =>
  format === "webp" ? "image/webp" : "image/jpeg";

const getDirCacheState = (dirPath: string): DirectoryCacheState => {
  const resolvedDir = NodePath.resolve(dirPath);
  let state = dirCaches.get(resolvedDir);
  if (state === undefined) {
    state = {
      totalBytes: 0,
      files: new Map<string, CacheFileEntry>(),
      initialized: false,
      initPromise: undefined,
      evicting: undefined,
      pendingEvictMaxBytes: undefined,
    };
    dirCaches.set(resolvedDir, state);
  }
  return state;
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
      const limit = targetMaxBytes;
      state.pendingEvictMaxBytes = undefined;
      if (state.totalBytes > limit) {
        const sorted = [...state.files.entries()].sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
        for (const [filePath, entry] of sorted) {
          if (state.totalBytes <= limit) break;
          await NodeFSP.unlink(filePath).catch(() => undefined);
          if (state.files.delete(filePath)) {
            state.totalBytes = Math.max(0, state.totalBytes - entry.size);
          }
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
    } catch {
      // Cache directory may not exist yet.
    }

    state.initialized = true;
    if (state.totalBytes > maxBytes) {
      await runEvictionPass(state, maxBytes);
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

const runFfmpegCoverTranscode = async (
  sourceBytes: Uint8Array,
  width: CoverWidth,
  format: CoverFormat,
  destPath: string,
  nowMs: number,
): Promise<Uint8Array | null> => {
  const dir = NodePath.dirname(destPath);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tmpPath = `${destPath}.tmp-${NodeCrypto.randomBytes(6).toString("hex")}`;

  const filter =
    format === "webp"
      ? `scale='min(${width},iw)':'min(${width},ih)':force_original_aspect_ratio=decrease`
      : `scale='min(${width},iw)':'min(${width},ih)':force_original_aspect_ratio=decrease,format=yuv420p`;

  const args =
    format === "webp"
      ? [
          "-v",
          "error",
          "-y",
          "-i",
          "pipe:0",
          "-vf",
          filter,
          "-frames:v",
          "1",
          "-c:v",
          "libwebp",
          "-quality",
          "82",
          "-f",
          "webp",
          tmpPath,
        ]
      : [
          "-v",
          "error",
          "-y",
          "-i",
          "pipe:0",
          "-vf",
          filter,
          "-frames:v",
          "1",
          "-c:v",
          "mjpeg",
          "-q:v",
          "4",
          "-f",
          "image2",
          tmpPath,
        ];

  try {
    const ok = await withCoverPermit(
      () =>
        new Promise<boolean>((resolve) => {
          const child = NodeChildProcess.spawn("ffmpeg", args, {
            stdio: ["pipe", "ignore", "ignore"],
            timeout: COVER_FFMPEG_TIMEOUT_MS,
            killSignal: "SIGKILL",
          });
          child.on("error", () => resolve(false));
          child.on("close", (code, signal) => resolve(code === 0 && signal === null));
          child.stdin.on("error", () => undefined);
          child.stdin.end(sourceBytes);
        }),
    );

    if (!ok) {
      await NodeFSP.unlink(tmpPath).catch(() => undefined);
      return null;
    }

    const bytes = await NodeFSP.readFile(tmpPath);
    if (bytes.byteLength === 0) {
      await NodeFSP.unlink(tmpPath).catch(() => undefined);
      return null;
    }

    await NodeFSP.rename(tmpPath, destPath);
    void recordCacheWrite(
      dir,
      destPath,
      bytes.byteLength,
      nowMs,
      COVER_VARIANT_CACHE_MAX_BYTES,
      nowMs,
    );
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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
    const nowSec = nowMs / 1_000;
    void NodeFSP.utimes(destPath, nowSec, nowSec).catch(() => undefined);
    recordCacheTouch(NodePath.dirname(destPath), destPath, nowMs);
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
  const cached = yield* Effect.promise(() => readCachedVariantBytes(destPath, nowMs));
  if (cached !== undefined) {
    return Option.some<CoverVariantResult>({
      bytes: cached,
      contentType: coverVariantMimeType(options.format),
      isFallback: false,
    });
  }

  const exit = yield* Effect.promise(() => {
    const existing = inFlightVariants.get(destPath);
    if (existing !== undefined) {
      return existing as Promise<Exit.Exit<Option.Option<CoverVariantResult>, E>>;
    }
    const job: Promise<Exit.Exit<Option.Option<CoverVariantResult>, E>> = (async () => {
      const originalExit = await Effect.runPromiseExit(options.loadOriginal);
      if (Exit.isFailure(originalExit)) {
        return Exit.failCause(originalExit.cause);
      }
      const original = originalExit.value;
      if (Option.isNone(original)) {
        return Exit.succeed(Option.none<CoverVariantResult>());
      }
      const transcoded = await runFfmpegCoverTranscode(
        original.value.data,
        options.width,
        options.format,
        destPath,
        nowMs,
      );
      if (transcoded !== null) {
        return Exit.succeed(
          Option.some<CoverVariantResult>({
            bytes: transcoded,
            contentType: coverVariantMimeType(options.format),
            isFallback: false,
          }),
        );
      }
      return Exit.succeed(
        Option.some<CoverVariantResult>({
          bytes: original.value.data,
          contentType: original.value.mimeType,
          isFallback: true,
        }),
      );
    })().finally(() => {
      inFlightVariants.delete(destPath);
    });
    inFlightVariants.set(destPath, job);
    return job;
  });

  if (Exit.isFailure(exit)) {
    return yield* Effect.failCause(exit.cause);
  }
  return exit.value;
});

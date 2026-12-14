// @effect-diagnostics nodeBuiltinImport:off -- spawns ffmpeg and manages bounded on-disk Opus/AAC transcode LRU cache.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { AudioCodec } from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as HttpConditional from "../http/HttpConditional.ts";
import * as CoverVariants from "./CoverVariants.ts";

class MediaFileNotFoundError extends Schema.TaggedError<MediaFileNotFoundError>()(
  "MediaFileNotFoundError",
  {
    path: Schema.String,
  },
) {
  override get message(): string {
    return "Requested media file could not be found.";
  }
}

class MediaFilePathViolationError extends Schema.TaggedError<MediaFilePathViolationError>()(
  "MediaFilePathViolationError",
  {
    path: Schema.String,
  },
) {
  override get message(): string {
    return "Requested media path resolves outside the configured music directory.";
  }
}

class MediaFileRangeError extends Schema.TaggedError<MediaFileRangeError>()("MediaFileRangeError", {
  sizeBytes: Schema.Int,
}) {
  override get message(): string {
    return "Requested byte range cannot be satisfied.";
  }
}

class MediaFileReadError extends Schema.TaggedError<MediaFileReadError>()("MediaFileReadError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to read media file.";
  }
}

export type MediaFileError =
  | MediaFileNotFoundError
  | MediaFilePathViolationError
  | MediaFileRangeError
  | MediaFileReadError;

export interface ByteRange {
  readonly start: number;
  readonly end: number;
}

const ALLOWED_TRANSCODE_BITRATES = [96, 128, 160, 192, 256, 320] as const;
export type OpusBitrate = (typeof ALLOWED_TRANSCODE_BITRATES)[number];
export type TranscodeFormat = "opus" | "aac";

export interface OpusTranscodeOptions {
  readonly format: TranscodeFormat;
  readonly bitrateKbps: OpusBitrate;
}

const STREAM_CACHE_CONTROL = "private, max-age=3600, must-revalidate";
const STREAM_FALLBACK_CACHE_CONTROL = "private, max-age=60";
const TRANSCODE_CACHE_MAX_BYTES = 512 * 1024 * 1024;
const OPUS_FFMPEG_TIMEOUT_MS = 60_000;
const inFlightTranscodes = new Map<string, Promise<boolean>>();

export const parseOpusTranscodeOptions = (
  rawFormat: string | null | undefined,
  rawBitrate: string | null | undefined,
): OpusTranscodeOptions | undefined => {
  if (rawFormat === null || rawFormat === undefined) return undefined;
  const normalized = rawFormat.trim().toLowerCase();
  const format: TranscodeFormat | undefined =
    normalized === "opus"
      ? "opus"
      : normalized === "aac" || normalized === "m4a"
        ? "aac"
        : undefined;
  if (format === undefined) return undefined;

  let bitrateKbps: OpusBitrate = format === "aac" ? 128 : 160;
  if (rawBitrate !== null && rawBitrate !== undefined && rawBitrate.trim().length > 0) {
    const parsed = Number.parseInt(rawBitrate.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      let best: OpusBitrate = bitrateKbps;
      let bestDiff = Number.POSITIVE_INFINITY;
      for (const candidate of ALLOWED_TRANSCODE_BITRATES) {
        const diff = Math.abs(candidate - parsed);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = candidate;
        }
      }
      bitrateKbps = best;
    }
  }

  return { format, bitrateKbps };
};

const parseSingleByteRange = (spec: string, sizeBytes: number): ByteRange | "invalid" => {
  const match = /^(\d*)-(\d*)$/iu.exec(spec.trim());
  if (match === null) return "invalid";
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart.length === 0 && rawEnd.length === 0) return "invalid";
  if (sizeBytes <= 0) return "invalid";

  if (rawStart.length === 0) {
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return "invalid";
    const start = Math.max(0, sizeBytes - suffixLength);
    return { start, end: sizeBytes - 1 };
  }

  const start = Number.parseInt(rawStart, 10);
  const end =
    rawEnd.length === 0 ? sizeBytes - 1 : Math.min(sizeBytes - 1, Number.parseInt(rawEnd, 10));
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start > end ||
    start >= sizeBytes
  ) {
    return "invalid";
  }
  return { start, end };
};

const parseByteRange = (
  header: string | undefined,
  sizeBytes: number,
): ByteRange | "invalid" | undefined => {
  if (header === undefined || header.trim().length === 0) return undefined;
  const trimmed = header.trim();
  if (!/^bytes=/iu.test(trimmed)) return "invalid";
  const specsRaw = trimmed.slice(6);
  const parts = specsRaw.split(",");
  if (parts.length === 1) {
    return parseSingleByteRange(parts[0] ?? "", sizeBytes);
  }
  // Multi-range requests: ignore Range and serve 200 OK if at least one range is satisfiable.
  let anySatisfiable = false;
  for (const part of parts) {
    const trimmedPart = part.trim();
    if (!/^(\d*)-(\d*)$/u.test(trimmedPart) || trimmedPart === "-") {
      return "invalid";
    }
    const parsed = parseSingleByteRange(trimmedPart, sizeBytes);
    if (parsed !== "invalid") {
      anySatisfiable = true;
    }
  }
  return anySatisfiable ? undefined : "invalid";
};

const CODEC_MIME: Readonly<Record<AudioCodec, string>> = {
  flac: "audio/flac",
  opus: "audio/ogg",
  aac: "audio/mp4",
  mp3: "audio/mpeg",
  alac: "audio/mp4",
  wav: "audio/wav",
};

interface BunLikeFile {
  slice(start?: number, end?: number): Blob;
  stream(): ReadableStream<Uint8Array>;
}

interface BunLikeGlobal {
  readonly file: (path: string) => BunLikeFile;
}

const getBunGlobal = (): BunLikeGlobal | undefined => {
  if (!("Bun" in globalThis)) return undefined;
  const candidate = (globalThis as { readonly Bun?: unknown }).Bun;
  if (typeof candidate === "object" && candidate !== null && "file" in candidate) {
    return candidate as BunLikeGlobal;
  }
  return undefined;
};

const sanitizeSegment = (raw: string): string => raw.replace(/[^a-zA-Z0-9_-]/gu, "_");

const checkCachedTranscode = async (cacheFilePath: string, nowMs: number): Promise<boolean> => {
  try {
    const info = await NodeFSP.stat(cacheFilePath);
    if (!info.isFile() || info.size <= 0) return false;
    const nowSec = nowMs / 1_000;
    void NodeFSP.utimes(cacheFilePath, nowSec, nowSec).catch(() => undefined);
    CoverVariants.recordCacheTouch(NodePath.dirname(cacheFilePath), cacheFilePath, nowMs);
    return true;
  } catch {
    return false;
  }
};

const runFfmpegTranscode = async (
  sourcePath: string,
  cacheFilePath: string,
  options: OpusTranscodeOptions,
  nowMs: number,
): Promise<boolean> => {
  const dir = NodePath.dirname(cacheFilePath);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tmpPath = `${cacheFilePath}.tmp-${NodeCrypto.randomBytes(6).toString("hex")}`;

  const ffmpegArgs =
    options.format === "aac"
      ? [
          "-v",
          "error",
          "-y",
          "-i",
          sourcePath,
          "-vn",
          "-c:a",
          "aac",
          "-profile:a",
          "aac_low",
          "-b:a",
          `${options.bitrateKbps}k`,
          "-movflags",
          "+faststart",
          "-f",
          "mp4",
          tmpPath,
        ]
      : [
          "-v",
          "error",
          "-y",
          "-i",
          sourcePath,
          "-vn",
          "-c:a",
          "libopus",
          "-b:a",
          `${options.bitrateKbps}k`,
          "-vbr",
          "on",
          "-application",
          "audio",
          "-f",
          "ogg",
          tmpPath,
        ];

  try {
    const ok = await CoverVariants.withFfmpegPermit(
      () =>
        new Promise<boolean>((resolve) => {
          const child = NodeChildProcess.spawn("ffmpeg", ffmpegArgs, {
            stdio: ["ignore", "ignore", "ignore"],
            timeout: OPUS_FFMPEG_TIMEOUT_MS,
            killSignal: "SIGKILL",
          });
          child.on("error", () => resolve(false));
          child.on("close", (code, signal) => resolve(code === 0 && signal === null));
        }),
    );

    if (!ok) {
      await NodeFSP.unlink(tmpPath).catch(() => undefined);
      return false;
    }

    const info = await NodeFSP.stat(tmpPath);
    if (!info.isFile() || info.size <= 0) {
      await NodeFSP.unlink(tmpPath).catch(() => undefined);
      return false;
    }

    await NodeFSP.rename(tmpPath, cacheFilePath);
    void CoverVariants.recordCacheWrite(
      dir,
      cacheFilePath,
      info.size,
      nowMs,
      TRANSCODE_CACHE_MAX_BYTES,
      nowMs,
    );
    return true;
  } catch {
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    return false;
  }
};

const isOpenFromStartRange = (header: string | undefined): boolean => {
  if (header === undefined) return true;
  const trimmed = header.trim().toLowerCase();
  return trimmed.length === 0 || trimmed === "bytes=0-";
};

const closeWriteStream = (stream: NodeFS.WriteStream): Promise<void> =>
  new Promise((resolve) => {
    if (stream.closed || stream.destroyed) {
      resolve();
      return;
    }
    const done = () => resolve();
    stream.once("close", done);
    stream.once("error", done);
    stream.end();
  });

const startLiveTranscode = (
  sourcePath: string,
  cacheFilePath: string,
  options: OpusTranscodeOptions,
  nowMs: number,
): Promise<ReadableStream<Uint8Array> | undefined> => {
  if (inFlightTranscodes.has(cacheFilePath)) {
    return Promise.resolve(undefined);
  }

  let resolveReady!: (stream: ReadableStream<Uint8Array> | undefined) => void;
  const readyPromise = new Promise<ReadableStream<Uint8Array> | undefined>((resolve) => {
    resolveReady = resolve;
  });

  const completionJob = CoverVariants.withFfmpegPermit(async (): Promise<boolean> => {
    const dir = NodePath.dirname(cacheFilePath);
    const tmpPath = `${cacheFilePath}.tmp-${NodeCrypto.randomBytes(6).toString("hex")}`;
    let resolvedReady = false;
    let clientCancelled = false;
    let writeFailed = false;
    let totalBytes = 0;

    const finishReady = (value: ReadableStream<Uint8Array> | undefined) => {
      if (!resolvedReady) {
        resolvedReady = true;
        resolveReady(value);
      }
    };

    try {
      await NodeFSP.mkdir(dir, { recursive: true });
      const fileWriter = NodeFS.createWriteStream(tmpPath);
      fileWriter.on("error", () => {
        writeFailed = true;
      });

      let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
      const readable = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
        cancel() {
          clientCancelled = true;
        },
      });

      const ffmpegArgs =
        options.format === "aac"
          ? [
              "-v",
              "error",
              "-y",
              "-i",
              sourcePath,
              "-vn",
              "-c:a",
              "aac",
              "-profile:a",
              "aac_low",
              "-b:a",
              `${options.bitrateKbps}k`,
              "-movflags",
              "frag_keyframe+empty_moov+default_base_moof",
              "-frag_duration",
              "500000",
              "-flush_packets",
              "1",
              "-f",
              "mp4",
              "pipe:1",
            ]
          : [
              "-v",
              "error",
              "-y",
              "-i",
              sourcePath,
              "-vn",
              "-c:a",
              "libopus",
              "-b:a",
              `${options.bitrateKbps}k`,
              "-vbr",
              "on",
              "-application",
              "audio",
              "-page_duration",
              "200000",
              "-flush_packets",
              "1",
              "-f",
              "ogg",
              "pipe:1",
            ];

      const exitOk = await new Promise<boolean>((resolveExit) => {
        const child = NodeChildProcess.spawn("ffmpeg", ffmpegArgs, {
          stdio: ["ignore", "pipe", "ignore"],
          timeout: OPUS_FFMPEG_TIMEOUT_MS,
          killSignal: "SIGKILL",
        });

        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.byteLength === 0) return;
          totalBytes += chunk.byteLength;
          if (!writeFailed) {
            fileWriter.write(chunk);
          }
          const copy = new Uint8Array(chunk.byteLength);
          copy.set(chunk);
          if (!clientCancelled && streamController !== undefined) {
            try {
              streamController.enqueue(copy);
            } catch {
              clientCancelled = true;
            }
          }
          if (!resolvedReady) {
            finishReady(readable);
          }
        });

        child.on("error", () => resolveExit(false));
        child.on("close", (code, signal) => resolveExit(code === 0 && signal === null));
      });

      await closeWriteStream(fileWriter);

      let committed = exitOk && !writeFailed && totalBytes > 0;
      if (committed) {
        try {
          await NodeFSP.rename(tmpPath, cacheFilePath);
          void CoverVariants.recordCacheWrite(
            dir,
            cacheFilePath,
            totalBytes,
            nowMs,
            TRANSCODE_CACHE_MAX_BYTES,
            nowMs,
          );
        } catch {
          committed = false;
        }
      }

      if (!committed) {
        await NodeFSP.unlink(tmpPath).catch(() => undefined);
      }

      if (!resolvedReady) {
        finishReady(undefined);
      } else if (!clientCancelled && streamController !== undefined) {
        try {
          if (committed) {
            streamController.close();
          } else {
            streamController.error(new Error("Live transcode ended prematurely."));
          }
        } catch {
          // Client already closed or errored the stream.
        }
      }

      return committed;
    } catch {
      await NodeFSP.unlink(tmpPath).catch(() => undefined);
      finishReady(undefined);
      return false;
    }
  }).finally(() => {
    inFlightTranscodes.delete(cacheFilePath);
  });

  inFlightTranscodes.set(cacheFilePath, completionJob);
  return readyPromise;
};

const ensureTranscode = async (
  sourcePath: string,
  cacheFilePath: string,
  options: OpusTranscodeOptions,
  nowMs: number,
): Promise<boolean> => {
  if (await checkCachedTranscode(cacheFilePath, nowMs)) {
    return true;
  }
  const existing = inFlightTranscodes.get(cacheFilePath);
  if (existing !== undefined) {
    return existing;
  }
  const job = runFfmpegTranscode(sourcePath, cacheFilePath, options, nowMs).finally(() => {
    inFlightTranscodes.delete(cacheFilePath);
  });
  inFlightTranscodes.set(cacheFilePath, job);
  return job;
};

export class MediaFiles extends Context.Service<
  MediaFiles,
  {
    readonly streamTrack: (input: {
      readonly trackId?: string | undefined;
      readonly relPath: string;
      readonly codec: AudioCodec;
      readonly rangeHeader: string | undefined;
      readonly etag: string;
      readonly mtimeMs?: number | undefined;
      readonly sizeBytes?: number | undefined;
      readonly ifNoneMatchHeader?: string | undefined;
      readonly ifRangeHeader?: string | undefined;
      readonly method?: string | undefined;
      readonly transcode?: OpusTranscodeOptions | undefined;
    }) => Effect.Effect<HttpServerResponse.HttpServerResponse, MediaFileError>;
    readonly prewarmTrack: (input: {
      readonly trackId: string;
      readonly relPath: string;
      readonly codec: AudioCodec;
      readonly mtimeMs?: number | undefined;
      readonly sizeBytes?: number | undefined;
      readonly transcode?: OpusTranscodeOptions | undefined;
    }) => Effect.Effect<boolean, MediaFileError>;
    readonly streamAudioFile: (input: {
      readonly absPath: string;
      readonly contentType: string;
      readonly rangeHeader: string | undefined;
      readonly etag: string;
      readonly cacheControl?: string | undefined;
      readonly ifNoneMatchHeader?: string | undefined;
      readonly ifRangeHeader?: string | undefined;
      readonly method?: string | undefined;
    }) => Effect.Effect<HttpServerResponse.HttpServerResponse, MediaFileError>;
  }
>()("@grace/server/library/MediaFiles") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const musicRoot = path.resolve(config.musicDir);
  const cacheRoot = CoverVariants.resolveCacheRoot(config.dbPath);
  const transcodeCacheDir = path.join(cacheRoot, "transcode-cache");
  const coverCacheDir = path.join(cacheRoot, "cover-variants");
  const initNowMs = yield* Clock.currentTimeMillis;
  void CoverVariants.evictDirectoryLru(transcodeCacheDir, TRANSCODE_CACHE_MAX_BYTES, initNowMs);
  void CoverVariants.evictDirectoryLru(
    coverCacheDir,
    CoverVariants.COVER_VARIANT_CACHE_MAX_BYTES,
    initNowMs,
  );

  const statRegularFile = Effect.fnUntraced(function* (absPath: string, displayPath: string) {
    const info = yield* fs
      .stat(absPath)
      .pipe(
        Effect.mapError((cause) =>
          cause.reason._tag === "NotFound"
            ? new MediaFileNotFoundError({ path: displayPath })
            : new MediaFileReadError({ cause }),
        ),
      );
    if (info.type !== "File") {
      return yield* new MediaFileNotFoundError({ path: displayPath });
    }
    return info;
  });

  // Untraced helper: called inside MediaFiles.streamAudioFile / MediaFiles.streamTrack spans.
  const serveStatedAudioFile = Effect.fnUntraced(function* (
    absPath: string,
    sizeBytes: number,
    input: {
      readonly contentType: string;
      readonly rangeHeader: string | undefined;
      readonly etag: string;
      readonly cacheControl: string;
      readonly ifNoneMatchHeader?: string | undefined;
      readonly ifRangeHeader?: string | undefined;
      readonly method?: string | undefined;
      readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
    },
  ) {
    if (HttpConditional.matchesIfNoneMatch(input.ifNoneMatchHeader, input.etag)) {
      return HttpConditional.notModifiedResponse(
        input.etag,
        input.cacheControl,
        input.extraHeaders?.vary,
      );
    }

    const effectiveRangeHeader = HttpConditional.matchesIfRange(input.ifRangeHeader, input.etag)
      ? input.rangeHeader
      : undefined;
    const parsedRange = parseByteRange(effectiveRangeHeader, sizeBytes);
    if (parsedRange === "invalid") {
      return yield* new MediaFileRangeError({ sizeBytes });
    }

    const baseHeaders: Record<string, string> = {
      ...input.extraHeaders,
      "content-type": input.contentType,
      "accept-ranges": "bytes",
      etag: HttpConditional.formatEtag(input.etag),
      "cache-control": input.cacheControl,
    };

    if (input.method === "HEAD") {
      if (parsedRange !== undefined) {
        const length = parsedRange.end - parsedRange.start + 1;
        return HttpServerResponse.empty({
          status: 206,
          headers: {
            ...baseHeaders,
            "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${sizeBytes}`,
            "content-length": String(length),
          },
        });
      }
      return HttpServerResponse.empty({
        status: 200,
        headers: {
          ...baseHeaders,
          "content-length": String(sizeBytes),
        },
      });
    }

    const bun = getBunGlobal();
    if (bun !== undefined) {
      if (parsedRange !== undefined) {
        const length = parsedRange.end - parsedRange.start + 1;
        const slice = bun.file(absPath).slice(parsedRange.start, parsedRange.end + 1);
        return HttpServerResponse.raw(slice, {
          status: 206,
          headers: {
            ...baseHeaders,
            "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${sizeBytes}`,
            "content-length": String(length),
          },
        });
      }
      // When the request carried a Range header that If-Range rejected, return a
      // ReadableStream so Bun.serve does not re-apply Range slicing automatically.
      const wholeBody =
        input.rangeHeader !== undefined
          ? bun.file(absPath).stream()
          : bun.file(absPath).slice(0, sizeBytes);
      return HttpServerResponse.raw(wholeBody, {
        status: 200,
        headers: {
          ...baseHeaders,
          "content-length": String(sizeBytes),
        },
      });
    }

    // Node fallback for Vitest runs.
    const bytes = yield* fs
      .readFile(absPath)
      .pipe(Effect.mapError((cause) => new MediaFileReadError({ cause })));
    if (parsedRange !== undefined) {
      const slice = bytes.subarray(parsedRange.start, parsedRange.end + 1);
      return HttpServerResponse.uint8Array(slice, {
        status: 206,
        headers: {
          ...baseHeaders,
          "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${sizeBytes}`,
          "content-length": String(slice.length),
        },
      });
    }
    return HttpServerResponse.uint8Array(bytes, {
      status: 200,
      headers: {
        ...baseHeaders,
        "content-length": String(bytes.length),
      },
    });
  });

  const streamAudioFile = Effect.fn("MediaFiles.streamAudioFile")(function* (input: {
    readonly absPath: string;
    readonly contentType: string;
    readonly rangeHeader: string | undefined;
    readonly etag: string;
    readonly cacheControl?: string | undefined;
    readonly ifNoneMatchHeader?: string | undefined;
    readonly ifRangeHeader?: string | undefined;
    readonly method?: string | undefined;
  }) {
    const info = yield* statRegularFile(input.absPath, input.absPath);
    return yield* serveStatedAudioFile(input.absPath, Number(info.size), {
      contentType: input.contentType,
      rangeHeader: input.rangeHeader,
      etag: input.etag,
      cacheControl: input.cacheControl ?? STREAM_CACHE_CONTROL,
      ifNoneMatchHeader: input.ifNoneMatchHeader,
      ifRangeHeader: input.ifRangeHeader,
      method: input.method,
    });
  });

  const streamTrack = Effect.fn("MediaFiles.streamTrack")(function* (input: {
    readonly trackId?: string | undefined;
    readonly relPath: string;
    readonly codec: AudioCodec;
    readonly rangeHeader: string | undefined;
    readonly etag: string;
    readonly mtimeMs?: number | undefined;
    readonly sizeBytes?: number | undefined;
    readonly ifNoneMatchHeader?: string | undefined;
    readonly ifRangeHeader?: string | undefined;
    readonly method?: string | undefined;
    readonly transcode?: OpusTranscodeOptions | undefined;
  }) {
    const resolved = path.resolve(musicRoot, input.relPath);
    const relative = path.relative(musicRoot, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return yield* new MediaFilePathViolationError({ path: input.relPath });
    }

    const info = yield* statRegularFile(resolved, input.relPath);
    const srcSizeBytes = input.sizeBytes ?? Number(info.size);
    const srcMtimeMs = input.mtimeMs ?? Option.getOrUndefined(info.mtime)?.getTime() ?? 0;

    let fallbackHeaders: Record<string, string> | undefined;

    if (input.transcode !== undefined && input.codec !== input.transcode.format) {
      const { format, bitrateKbps } = input.transcode;
      const transcodeContentType = format === "aac" ? "audio/mp4" : "audio/ogg";
      const transcodeExt = format === "aac" ? "m4a" : "ogg";
      const transcodeEtag =
        input.trackId !== undefined
          ? `${input.trackId}-${srcMtimeMs}-${srcSizeBytes}-${format}-${bitrateKbps}`
          : `${input.etag}-${format}-${bitrateKbps}`;

      if (HttpConditional.matchesIfNoneMatch(input.ifNoneMatchHeader, transcodeEtag)) {
        return HttpConditional.notModifiedResponse(transcodeEtag, STREAM_CACHE_CONTROL);
      }

      const keyPrefix = sanitizeSegment(input.trackId ?? input.etag);
      const cacheFilePath = path.join(
        transcodeCacheDir,
        `${keyPrefix}-${srcMtimeMs}-${srcSizeBytes}-${format}-${bitrateKbps}.${transcodeExt}`,
      );
      const nowMs = yield* Clock.currentTimeMillis;

      if (input.method === "HEAD") {
        const cached = yield* Effect.promise(() => checkCachedTranscode(cacheFilePath, nowMs));
        if (cached) {
          return yield* streamAudioFile({
            absPath: cacheFilePath,
            contentType: transcodeContentType,
            rangeHeader: input.rangeHeader,
            etag: transcodeEtag,
            cacheControl: STREAM_CACHE_CONTROL,
            ifNoneMatchHeader: input.ifNoneMatchHeader,
            ifRangeHeader: input.ifRangeHeader,
            method: input.method,
          });
        }
        return HttpServerResponse.empty({
          status: 200,
          headers: {
            "content-type": transcodeContentType,
            "accept-ranges": "bytes",
            etag: HttpConditional.formatEtag(transcodeEtag),
            "cache-control": STREAM_CACHE_CONTROL,
          },
        });
      }

      const cached = yield* Effect.promise(() => checkCachedTranscode(cacheFilePath, nowMs));
      if (cached) {
        return yield* streamAudioFile({
          absPath: cacheFilePath,
          contentType: transcodeContentType,
          rangeHeader: input.rangeHeader,
          etag: transcodeEtag,
          cacheControl: STREAM_CACHE_CONTROL,
          ifNoneMatchHeader: input.ifNoneMatchHeader,
          ifRangeHeader: input.ifRangeHeader,
          method: input.method,
        });
      }

      if (isOpenFromStartRange(input.rangeHeader) && !inFlightTranscodes.has(cacheFilePath)) {
        const liveStream = yield* Effect.promise(() =>
          startLiveTranscode(resolved, cacheFilePath, input.transcode!, nowMs),
        );
        if (liveStream !== undefined) {
          return HttpServerResponse.stream(
            Stream.fromReadableStream({
              evaluate: () => liveStream,
              onError: (cause) => new MediaFileReadError({ cause }),
            }),
            {
              status: 200,
              headers: {
                "content-type": transcodeContentType,
                "accept-ranges": "bytes",
                etag: HttpConditional.formatEtag(transcodeEtag),
                "cache-control": STREAM_CACHE_CONTROL,
              },
            },
          );
        }
        fallbackHeaders = {
          "x-grace-transcode": "fallback",
        };
      } else {
        const ready = yield* Effect.promise(() =>
          ensureTranscode(resolved, cacheFilePath, input.transcode!, nowMs),
        );
        if (ready) {
          return yield* streamAudioFile({
            absPath: cacheFilePath,
            contentType: transcodeContentType,
            rangeHeader: input.rangeHeader,
            etag: transcodeEtag,
            cacheControl: STREAM_CACHE_CONTROL,
            ifNoneMatchHeader: input.ifNoneMatchHeader,
            ifRangeHeader: input.ifRangeHeader,
            method: input.method,
          });
        }
        fallbackHeaders = {
          "x-grace-transcode": "fallback",
        };
      }
    }

    return yield* serveStatedAudioFile(resolved, Number(info.size), {
      contentType: CODEC_MIME[input.codec],
      rangeHeader: input.rangeHeader,
      etag: input.etag,
      cacheControl:
        fallbackHeaders !== undefined ? STREAM_FALLBACK_CACHE_CONTROL : STREAM_CACHE_CONTROL,
      ifNoneMatchHeader: input.ifNoneMatchHeader,
      ifRangeHeader: input.ifRangeHeader,
      method: input.method,
      extraHeaders: fallbackHeaders,
    });
  });

  const prewarmTrack = Effect.fn("MediaFiles.prewarmTrack")(function* (input: {
    readonly trackId: string;
    readonly relPath: string;
    readonly codec: AudioCodec;
    readonly mtimeMs?: number | undefined;
    readonly sizeBytes?: number | undefined;
    readonly transcode?: OpusTranscodeOptions | undefined;
  }) {
    if (input.transcode === undefined || input.codec === input.transcode.format) {
      return false;
    }
    const resolved = path.resolve(musicRoot, input.relPath);
    const relative = path.relative(musicRoot, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return yield* new MediaFilePathViolationError({ path: input.relPath });
    }
    const info = yield* statRegularFile(resolved, input.relPath);
    const srcSizeBytes = input.sizeBytes ?? Number(info.size);
    const srcMtimeMs = input.mtimeMs ?? Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
    const { format, bitrateKbps } = input.transcode;
    const transcodeExt = format === "aac" ? "m4a" : "ogg";
    const keyPrefix = sanitizeSegment(input.trackId);
    const cacheFilePath = path.join(
      transcodeCacheDir,
      `${keyPrefix}-${srcMtimeMs}-${srcSizeBytes}-${format}-${bitrateKbps}.${transcodeExt}`,
    );
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.promise(() =>
      ensureTranscode(resolved, cacheFilePath, input.transcode!, nowMs),
    );
  });

  return MediaFiles.of({ streamTrack, prewarmTrack, streamAudioFile });
});

export const layer = Layer.effect(MediaFiles, make);

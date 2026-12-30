// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- spawns ffmpeg and manages bounded on-disk Opus/AAC transcode LRU cache plus its abort-grace timer.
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
const DEFAULT_FFMPEG_BIN = "ffmpeg";
const DEFAULT_LIVE_ABORT_GRACE_MS = 1_500;
const LIVE_ABORT_GRACE_ENV = "GRACE_TRANSCODE_ABORT_GRACE_MS";
const SUBSCRIBER_CHUNK_BYTES = 64 * 1024;
const SUBSCRIBER_QUEUE_HIGH_WATER_MARK = 1;
const inFlightTranscodes = new Map<string, LiveTranscodeJob>();

const ffmpegBinary = (): string => process.env.GRACE_FFMPEG_BIN ?? DEFAULT_FFMPEG_BIN;

const liveTranscodeAbortGraceMs = (): number => {
  const raw = process.env[LIVE_ABORT_GRACE_ENV];
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_LIVE_ABORT_GRACE_MS;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_LIVE_ABORT_GRACE_MS;
  return parsed;
};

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

export const parseByteRange = (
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

const sanitizeSegment = (raw: string): string => raw.replace(/[^a-zA-Z0-9_-]/gu, "_");

const ffmpegTranscodeArgs = (
  sourcePath: string,
  options: OpusTranscodeOptions,
  outputArgs: ReadonlyArray<string>,
): Array<string> => [
  "-v",
  "error",
  "-y",
  "-i",
  sourcePath,
  "-vn",
  ...(options.format === "aac"
    ? ["-c:a", "aac", "-profile:a", "aac_low", "-b:a", `${options.bitrateKbps}k`]
    : [
        "-c:a",
        "libopus",
        "-b:a",
        `${options.bitrateKbps}k`,
        "-vbr",
        "on",
        "-application",
        "audio",
      ]),
  ...outputArgs,
];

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

const readFd = (fd: number, buffer: Buffer, length: number, position: number): Promise<number> =>
  new Promise((resolve, reject) => {
    NodeFS.read(fd, buffer, 0, length, position, (error, bytesRead) => {
      if (error !== null) reject(error);
      else resolve(bytesRead);
    });
  });

const closeSubscriberFd = (subscriber: TranscodeSubscriber): void => {
  if (subscriber.fd < 0) return;
  const fd = subscriber.fd;
  subscriber.fd = -1;
  try {
    NodeFS.closeSync(fd);
  } catch {
    // Descriptor already closed.
  }
};

const closeSubscriberFdIfIdle = (subscriber: TranscodeSubscriber): void => {
  if (!subscriber.reading) closeSubscriberFd(subscriber);
};

interface TranscodeSubscriber {
  readonly end: number | undefined;
  offset: number;
  fd: number;
  controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  readonly waiters: Set<() => void>;
  cancelled: boolean;
  done: boolean;
  pumping: boolean;
  reading: boolean;
}

const waitForSubscriberChange = (subscriber: TranscodeSubscriber): Promise<void> =>
  new Promise((resolve) => {
    subscriber.waiters.add(resolve);
  });

const notifySubscriber = (subscriber: TranscodeSubscriber): void => {
  if (subscriber.waiters.size === 0) return;
  const pending = [...subscriber.waiters];
  subscriber.waiters.clear();
  for (const resolve of pending) resolve();
};

const subscriberCanAcceptChunk = (subscriber: TranscodeSubscriber): boolean => {
  const desiredSize = subscriber.controller?.desiredSize;
  return desiredSize !== undefined && desiredSize !== null && desiredSize > 0;
};

type TranscodeJobState = "pending" | "running" | "committed" | "failed" | "aborted";

type AttachedSubscriber = {
  readonly subscriber: TranscodeSubscriber;
  readonly readable: ReadableStream<Uint8Array>;
};

class LiveTranscodeJob {
  readonly sourcePath: string;
  readonly cacheFilePath: string;
  readonly options: OpusTranscodeOptions;
  readonly nowMs: number;
  readonly owner: object;
  readonly dir: string;
  readonly tmpPath: string;
  state: TranscodeJobState = "pending";
  bytesWritten = 0;
  background: boolean;
  abortRequested = false;
  completion: Promise<boolean> = Promise.resolve(false);
  private writeFailed = false;
  private writeHandle: NodeFSP.FileHandle | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private pendingWriteBytes = 0;
  private child: NodeChildProcess.ChildProcess | undefined;
  private abortTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly subscribers = new Set<TranscodeSubscriber>();
  private readonly waiters = new Set<() => void>();
  private liveWaiters = 0;

  constructor(
    sourcePath: string,
    cacheFilePath: string,
    options: OpusTranscodeOptions,
    nowMs: number,
    background: boolean,
    owner: object,
  ) {
    this.sourcePath = sourcePath;
    this.cacheFilePath = cacheFilePath;
    this.options = options;
    this.nowMs = nowMs;
    this.background = background;
    this.owner = owner;
    this.dir = NodePath.dirname(cacheFilePath);
    this.tmpPath = `${cacheFilePath}.tmp-${NodeCrypto.randomBytes(6).toString("hex")}`;
  }

  begin(): void {
    this.completion = CoverVariants.withFfmpegPermit(() => this.run()).finally(() => {
      if (inFlightTranscodes.get(this.cacheFilePath) === this) {
        inFlightTranscodes.delete(this.cacheFilePath);
      }
    });
  }

  isTerminal(): boolean {
    return this.state === "committed" || this.state === "failed" || this.state === "aborted";
  }

  isCommitted(): boolean {
    return this.state === "committed";
  }

  markBackground(): void {
    this.background = true;
    this.clearAbortTimer();
  }

  retainLiveWaiter(): void {
    this.clearAbortTimer();
    this.liveWaiters += 1;
  }

  releaseLiveWaiter(): void {
    this.liveWaiters = Math.max(0, this.liveWaiters - 1);
    this.maybeAbort();
  }

  private clearAbortTimer(): void {
    if (this.abortTimer === undefined) return;
    clearTimeout(this.abortTimer);
    this.abortTimer = undefined;
  }

  waitForChange(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.add(resolve);
    });
  }

  async waitUntil(predicate: () => boolean): Promise<void> {
    while (!predicate()) {
      await this.waitForChange();
    }
  }

  private notifyAll(): void {
    if (this.waiters.size > 0) {
      const pending = [...this.waiters];
      this.waiters.clear();
      for (const resolve of pending) resolve();
    }
    for (const subscriber of this.subscribers) {
      notifySubscriber(subscriber);
    }
  }

  private maybeAbort(): void {
    if (this.abortRequested || this.background || this.isTerminal()) return;
    if (this.subscribers.size > 0 || this.liveWaiters > 0) {
      this.clearAbortTimer();
      return;
    }
    if (this.abortTimer !== undefined) return;
    const graceMs = liveTranscodeAbortGraceMs();
    if (graceMs <= 0) {
      this.abort();
      return;
    }
    const timer = setTimeout(() => {
      this.abortTimer = undefined;
      if (this.abortRequested || this.background || this.isTerminal()) return;
      if (this.subscribers.size > 0 || this.liveWaiters > 0) return;
      this.abort();
    }, graceMs);
    (timer as { unref?: () => void }).unref?.();
    this.abortTimer = timer;
  }

  abort(): void {
    this.clearAbortTimer();
    if (this.abortRequested || this.isTerminal()) return;
    this.abortRequested = true;
    if (inFlightTranscodes.get(this.cacheFilePath) === this) {
      inFlightTranscodes.delete(this.cacheFilePath);
    }
    if (this.state === "pending") {
      this.state = "aborted";
      this.notifyAll();
      return;
    }
    if (this.state === "running" && this.child !== undefined) {
      try {
        this.child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }
    for (const subscriber of this.subscribers) {
      this.failSubscriber(subscriber);
    }
    this.notifyAll();
  }

  attachSubscriber(start: number, end: number | undefined): AttachedSubscriber | undefined {
    if (this.state !== "running") return undefined;
    this.clearAbortTimer();
    let fd: number;
    try {
      fd = NodeFS.openSync(this.tmpPath, "r");
    } catch {
      return undefined;
    }
    const subscriber: TranscodeSubscriber = {
      end,
      offset: start,
      fd,
      controller: undefined,
      waiters: new Set(),
      cancelled: false,
      done: false,
      pumping: false,
      reading: false,
    };
    const readable = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          subscriber.controller = controller;
        },
        pull: () => {
          notifySubscriber(subscriber);
        },
        cancel: () => {
          this.cancelSubscriber(subscriber);
        },
      },
      new CountQueuingStrategy({ highWaterMark: SUBSCRIBER_QUEUE_HIGH_WATER_MARK }),
    );
    this.subscribers.add(subscriber);
    void this.pumpSubscriber(subscriber);
    return { subscriber, readable };
  }

  cancelSubscriber(subscriber: TranscodeSubscriber): void {
    if (subscriber.cancelled || subscriber.done) return;
    subscriber.cancelled = true;
    subscriber.done = true;
    this.subscribers.delete(subscriber);
    closeSubscriberFdIfIdle(subscriber);
    notifySubscriber(subscriber);
    this.maybeAbort();
  }

  private completeSubscriber(subscriber: TranscodeSubscriber): void {
    if (subscriber.done || subscriber.cancelled) return;
    subscriber.done = true;
    this.subscribers.delete(subscriber);
    closeSubscriberFdIfIdle(subscriber);
    notifySubscriber(subscriber);
    try {
      subscriber.controller?.close();
    } catch {
      // Stream already closed or cancelled.
    }
  }

  private failSubscriber(subscriber: TranscodeSubscriber): void {
    if (subscriber.done || subscriber.cancelled) return;
    subscriber.done = true;
    this.subscribers.delete(subscriber);
    closeSubscriberFdIfIdle(subscriber);
    notifySubscriber(subscriber);
    try {
      subscriber.controller?.error(new Error("Live transcode stream failed."));
    } catch {
      // Stream already closed or cancelled.
    }
  }

  private finishSubscriber(subscriber: TranscodeSubscriber): void {
    if (subscriber.done || subscriber.cancelled) return;
    if (this.state === "committed") {
      this.completeSubscriber(subscriber);
      return;
    }
    subscriber.done = true;
    this.subscribers.delete(subscriber);
    closeSubscriberFdIfIdle(subscriber);
    notifySubscriber(subscriber);
    try {
      subscriber.controller?.error(new Error("Live transcode ended prematurely."));
    } catch {
      // Stream already closed or cancelled.
    }
  }

  private async drainSubscriber(subscriber: TranscodeSubscriber, upper: number): Promise<void> {
    while (
      !subscriber.cancelled &&
      !subscriber.done &&
      subscriber.fd >= 0 &&
      subscriber.offset <= upper
    ) {
      if (!subscriberCanAcceptChunk(subscriber)) return;
      const controller = subscriber.controller;
      if (controller === undefined) return;
      const length = Math.min(SUBSCRIBER_CHUNK_BYTES, upper - subscriber.offset + 1);
      const buffer = Buffer.allocUnsafe(length);
      let bytesRead = 0;
      subscriber.reading = true;
      try {
        bytesRead = await readFd(subscriber.fd, buffer, length, subscriber.offset);
      } finally {
        subscriber.reading = false;
        if (subscriber.cancelled || subscriber.done) closeSubscriberFd(subscriber);
      }
      if (subscriber.cancelled || subscriber.done) return;
      if (bytesRead <= 0) return;
      subscriber.offset += bytesRead;
      const chunk = new Uint8Array(bytesRead);
      chunk.set(buffer.subarray(0, bytesRead));
      try {
        controller.enqueue(chunk);
      } catch {
        this.cancelSubscriber(subscriber);
        return;
      }
      if (subscriber.end !== undefined && subscriber.offset > subscriber.end) return;
    }
  }

  private async pumpSubscriber(subscriber: TranscodeSubscriber): Promise<void> {
    if (subscriber.pumping || subscriber.done || subscriber.cancelled) return;
    subscriber.pumping = true;
    try {
      while (!subscriber.cancelled && !subscriber.done) {
        if (subscriber.end !== undefined && subscriber.offset > subscriber.end) {
          this.completeSubscriber(subscriber);
          break;
        }
        const availableEnd = this.bytesWritten - 1;
        const upper =
          subscriber.end === undefined ? availableEnd : Math.min(subscriber.end, availableEnd);
        if (subscriber.offset <= upper) {
          if (!subscriberCanAcceptChunk(subscriber)) {
            await waitForSubscriberChange(subscriber);
            continue;
          }
          await this.drainSubscriber(subscriber, upper);
          if (subscriber.cancelled || subscriber.done) break;
          continue;
        }
        if (this.isTerminal()) {
          this.finishSubscriber(subscriber);
          break;
        }
        await waitForSubscriberChange(subscriber);
      }
    } catch {
      this.failSubscriber(subscriber);
    } finally {
      subscriber.pumping = false;
      if (subscriber.cancelled || subscriber.done) closeSubscriberFd(subscriber);
    }
  }

  private async cleanupTmp(): Promise<void> {
    await NodeFSP.unlink(this.tmpPath).catch(() => undefined);
  }

  private async run(): Promise<boolean> {
    if (this.abortRequested) {
      this.clearAbortTimer();
      this.state = "aborted";
      this.notifyAll();
      return false;
    }
    try {
      await NodeFSP.mkdir(this.dir, { recursive: true });
      if (this.abortRequested) {
        this.clearAbortTimer();
        this.state = "aborted";
        this.notifyAll();
        return false;
      }
      this.writeHandle = await NodeFSP.open(this.tmpPath, "w");
      this.state = "running";
      this.notifyAll();

      const ffmpegArgs = ffmpegTranscodeArgs(
        this.sourcePath,
        this.options,
        this.options.format === "aac"
          ? [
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
          : ["-page_duration", "200000", "-flush_packets", "1", "-f", "ogg", "pipe:1"],
      );

      const exitOk = await new Promise<boolean>((resolveExit) => {
        let settled = false;
        const settle = (ok: boolean) => {
          if (settled) return;
          settled = true;
          resolveExit(ok);
        };
        const child = NodeChildProcess.spawn(ffmpegBinary(), ffmpegArgs, {
          stdio: ["ignore", "pipe", "ignore"],
          timeout: OPUS_FFMPEG_TIMEOUT_MS,
          killSignal: "SIGKILL",
        });
        this.child = child;

        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.byteLength === 0 || this.abortRequested || this.writeFailed) return;
          const handle = this.writeHandle;
          if (handle === undefined) return;
          this.pendingWriteBytes += chunk.byteLength;
          if (this.pendingWriteBytes >= 4 * 1024 * 1024) {
            child.stdout.pause();
          }
          this.writeChain = this.writeChain.then(async () => {
            if (this.abortRequested || this.writeFailed || this.writeHandle !== handle) {
              this.pendingWriteBytes = Math.max(0, this.pendingWriteBytes - chunk.byteLength);
              return;
            }
            try {
              let offset = 0;
              while (offset < chunk.byteLength) {
                const { bytesWritten } = await handle.write(
                  chunk,
                  offset,
                  chunk.byteLength - offset,
                  this.bytesWritten,
                );
                if (bytesWritten <= 0) {
                  throw new Error("Short async transcode write");
                }
                offset += bytesWritten;
                this.bytesWritten += bytesWritten;
              }
              this.notifyAll();
            } catch {
              this.writeFailed = true;
              try {
                child.kill("SIGKILL");
              } catch {
                // Process already exited.
              }
            } finally {
              this.pendingWriteBytes = Math.max(0, this.pendingWriteBytes - chunk.byteLength);
              if (this.pendingWriteBytes < 1024 * 1024 && !this.abortRequested && !this.writeFailed) {
                child.stdout.resume();
              }
            }
          });
        });

        child.on("error", () => settle(false));
        child.on("close", (code, signal) => {
          settle(code === 0 && signal === null && !this.abortRequested && !this.writeFailed);
        });
      });

      this.child = undefined;
      await this.writeChain;
      if (this.writeHandle !== undefined) {
        try {
          await this.writeHandle.close();
        } catch {
          this.writeFailed = true;
        }
        this.writeHandle = undefined;
      }

      if (this.abortRequested) {
        this.clearAbortTimer();
        this.state = "aborted";
        await this.cleanupTmp();
        this.notifyAll();
        return false;
      }

      let committed = exitOk && !this.writeFailed && this.bytesWritten > 0;
      if (committed) {
        try {
          await NodeFSP.rename(this.tmpPath, this.cacheFilePath);
          void CoverVariants.recordCacheWrite(
            this.dir,
            this.cacheFilePath,
            this.bytesWritten,
            this.nowMs,
            TRANSCODE_CACHE_MAX_BYTES,
            this.nowMs,
          );
        } catch {
          committed = false;
        }
      }

      this.clearAbortTimer();
      if (committed) {
        this.state = "committed";
      } else {
        this.state = "failed";
        await this.cleanupTmp();
      }
      this.notifyAll();
      return committed;
    } catch {
      this.clearAbortTimer();
      await this.writeChain;
      if (this.writeHandle !== undefined) {
        try {
          await this.writeHandle.close();
        } catch {
          // Handle already closed.
        }
        this.writeHandle = undefined;
      }
      this.state = this.abortRequested ? "aborted" : "failed";
      await this.cleanupTmp();
      this.notifyAll();
      return false;
    }
  }
}

const hasCachedTranscodeSync = (cacheFilePath: string): boolean => {
  try {
    const info = NodeFS.statSync(cacheFilePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
};

const startTranscodeJob = (
  sourcePath: string,
  cacheFilePath: string,
  options: OpusTranscodeOptions,
  nowMs: number,
  background: boolean,
  owner: object,
): LiveTranscodeJob => {
  const job = new LiveTranscodeJob(sourcePath, cacheFilePath, options, nowMs, background, owner);
  inFlightTranscodes.set(cacheFilePath, job);
  job.begin();
  return job;
};

type LiveOpenResult =
  | { readonly kind: "cached" }
  | { readonly kind: "failed" }
  | {
      readonly kind: "stream";
      readonly readable: ReadableStream<Uint8Array>;
      readonly status: 200 | 206;
      readonly contentRange?: string;
      readonly contentLength?: string;
    };

const openLiveTranscode = async (input: {
  readonly sourcePath: string;
  readonly cacheFilePath: string;
  readonly options: OpusTranscodeOptions;
  readonly nowMs: number;
  readonly start: number;
  readonly end: number | undefined;
  readonly waitForBytes?: number | undefined;
  readonly owner: object;
}): Promise<LiveOpenResult> => {
  let job: LiveTranscodeJob;
  const existing = inFlightTranscodes.get(input.cacheFilePath);
  if (existing !== undefined && !existing.abortRequested && !existing.isTerminal()) {
    job = existing;
  } else if (hasCachedTranscodeSync(input.cacheFilePath)) {
    await checkCachedTranscode(input.cacheFilePath, input.nowMs);
    return { kind: "cached" };
  } else {
    job = startTranscodeJob(
      input.sourcePath,
      input.cacheFilePath,
      input.options,
      input.nowMs,
      false,
      input.owner,
    );
  }

  job.retainLiveWaiter();
  let waiterReleased = false;
  const releaseWaiter = () => {
    if (waiterReleased) return;
    waiterReleased = true;
    job.releaseLiveWaiter();
  };

  let attached: AttachedSubscriber | undefined;
  try {
    await job.waitUntil(() => job.state === "running" || job.isTerminal());
    if (job.isCommitted()) {
      releaseWaiter();
      await checkCachedTranscode(input.cacheFilePath, input.nowMs);
      return { kind: "cached" };
    }
    if (job.state !== "running") {
      releaseWaiter();
      return { kind: "failed" };
    }

    attached = job.attachSubscriber(input.start, input.end);
    if (attached === undefined) {
      releaseWaiter();
      return { kind: "failed" };
    }
    releaseWaiter();

    const needed =
      input.end === undefined ? Math.max(input.start + 1, input.waitForBytes ?? 0) : input.end + 1;
    await job.waitUntil(() => job.bytesWritten >= needed || job.isTerminal());
    if (job.isTerminal() && job.bytesWritten <= input.start) {
      job.cancelSubscriber(attached.subscriber);
      if (job.isCommitted()) {
        await checkCachedTranscode(input.cacheFilePath, input.nowMs);
        return { kind: "cached" };
      }
      return { kind: "failed" };
    }
    if (
      job.isTerminal() &&
      input.waitForBytes !== undefined &&
      job.bytesWritten < input.waitForBytes
    ) {
      job.cancelSubscriber(attached.subscriber);
      if (job.isCommitted()) {
        await checkCachedTranscode(input.cacheFilePath, input.nowMs);
        return { kind: "cached" };
      }
      return { kind: "failed" };
    }
    if (
      job.isTerminal() &&
      !job.isCommitted() &&
      (input.end !== undefined || input.waitForBytes !== undefined)
    ) {
      // Bounded and probed ranges have not sent headers yet; fall back to the
      // source file instead of advertising a range the failed transcode cannot fill.
      job.cancelSubscriber(attached.subscriber);
      return { kind: "failed" };
    }

    if (input.start === 0 && input.end === undefined) {
      return { kind: "stream", readable: attached.readable, status: 200 };
    }

    if (job.isTerminal() && job.isCommitted()) {
      const total = job.bytesWritten;
      const actualEnd = input.end === undefined ? total - 1 : Math.min(input.end, total - 1);
      return {
        kind: "stream",
        readable: attached.readable,
        status: 206,
        contentRange: `bytes ${input.start}-${actualEnd}/${total}`,
        contentLength: String(actualEnd - input.start + 1),
      };
    }

    if (job.isTerminal()) {
      const availableEnd =
        input.end === undefined ? job.bytesWritten - 1 : Math.min(input.end, job.bytesWritten - 1);
      return {
        kind: "stream",
        readable: attached.readable,
        status: 206,
        contentRange: `bytes ${input.start}-${availableEnd}/*`,
        contentLength: String(availableEnd - input.start + 1),
      };
    }

    if (input.end === undefined) {
      // RFC 9110 §14.4 requires last-pos in Content-Range for 206 responses;
      // wait for the transcode to finish so total/last-pos are exact.
      await job.waitUntil(() => job.isTerminal());
      if (!job.isCommitted() || job.bytesWritten <= input.start) {
        job.cancelSubscriber(attached.subscriber);
        return { kind: "failed" };
      }
      const total = job.bytesWritten;
      const actualEnd = total - 1;
      return {
        kind: "stream",
        readable: attached.readable,
        status: 206,
        contentRange: `bytes ${input.start}-${actualEnd}/${total}`,
        contentLength: String(actualEnd - input.start + 1),
      };
    }

    // Bounded live ranges wait until every requested byte exists or the job
    // terminates, so headers never advertise bytes the transcode cannot produce.
    return {
      kind: "stream",
      readable: attached.readable,
      status: 206,
      contentRange: `bytes ${input.start}-${input.end}/*`,
      contentLength: String(input.end - input.start + 1),
    };
  } catch {
    releaseWaiter();
    if (attached !== undefined) job.cancelSubscriber(attached.subscriber);
    return { kind: "failed" };
  }
};

const ensureTranscode = async (
  sourcePath: string,
  cacheFilePath: string,
  options: OpusTranscodeOptions,
  nowMs: number,
  owner: object,
): Promise<boolean> => {
  if (await checkCachedTranscode(cacheFilePath, nowMs)) {
    return true;
  }
  const existing = inFlightTranscodes.get(cacheFilePath);
  if (existing !== undefined && !existing.abortRequested && !existing.isTerminal()) {
    existing.markBackground();
    return existing.completion;
  }
  if (hasCachedTranscodeSync(cacheFilePath)) {
    return checkCachedTranscode(cacheFilePath, nowMs);
  }
  const job = startTranscodeJob(sourcePath, cacheFilePath, options, nowMs, true, owner);
  return job.completion;
};

export type LiveRange = { readonly start: number; readonly end: number | undefined };

export const parseLiveRange = (header: string | undefined): LiveRange | undefined => {
  if (header === undefined) return { start: 0, end: undefined };
  const trimmed = header.trim();
  if (trimmed.length === 0) return { start: 0, end: undefined };
  const match = /^bytes=(\d+)-(\d*)$/iu.exec(trimmed);
  if (match === null) return undefined;
  const start = Number.parseInt(match[1] ?? "", 10);
  const rawEnd = match[2] ?? "";
  const end = rawEnd.length === 0 ? undefined : Number.parseInt(rawEnd, 10);
  if (!Number.isSafeInteger(start) || start < 0) return undefined;
  if (end !== undefined && (!Number.isSafeInteger(end) || end < start)) return undefined;
  return { start, end };
};

type RangePlan =
  | { readonly kind: "live"; readonly start: number; readonly end: number | undefined }
  | { readonly kind: "multi"; readonly waitForBytes: number }
  | { readonly kind: "fallback" };

const classifyRangeHeader = (header: string | undefined): RangePlan => {
  const live = parseLiveRange(header);
  if (live !== undefined) return { kind: "live", start: live.start, end: live.end };
  if (header === undefined) return { kind: "fallback" };
  const trimmed = header.trim();
  if (!/^bytes=/iu.test(trimmed)) return { kind: "fallback" };
  const parts = trimmed.slice(6).split(",");
  if (parts.length < 2) return { kind: "fallback" };
  let guaranteedSatisfiable = false;
  let minStart: number | undefined;
  for (const part of parts) {
    const trimmedPart = part.trim();
    const match = /^(\d*)-(\d*)$/u.exec(trimmedPart);
    if (match === null || trimmedPart === "-") return { kind: "fallback" };
    const rawStart = match[1] ?? "";
    const rawEnd = match[2] ?? "";
    if (rawStart.length === 0) {
      const suffixLength = Number.parseInt(rawEnd, 10);
      if (Number.isFinite(suffixLength) && suffixLength > 0) guaranteedSatisfiable = true;
      continue;
    }
    const start = Number.parseInt(rawStart, 10);
    if (!Number.isFinite(start) || start < 0) continue;
    if (rawEnd.length > 0) {
      const end = Number.parseInt(rawEnd, 10);
      if (!Number.isFinite(end) || end < start) continue;
    }
    if (start === 0) {
      guaranteedSatisfiable = true;
    } else if (minStart === undefined || start < minStart) {
      minStart = start;
    }
  }
  if (guaranteedSatisfiable) return { kind: "multi", waitForBytes: 1 };
  if (minStart !== undefined) return { kind: "multi", waitForBytes: minStart + 1 };
  return { kind: "fallback" };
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
  const jobOwner = {};
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const job of inFlightTranscodes.values()) {
        if (job.owner === jobOwner) job.abort();
      }
    }),
  );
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

  // Untraced helper: called inside MediaFiles.streamTrack / MediaFiles.prewarmTrack spans.
  const resolveLibraryTrackFile = Effect.fnUntraced(function* (input: {
    readonly relPath: string;
    readonly mtimeMs?: number | undefined;
    readonly sizeBytes?: number | undefined;
  }) {
    const resolved = path.resolve(musicRoot, input.relPath);
    const relative = path.relative(musicRoot, resolved);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return yield* new MediaFilePathViolationError({ path: input.relPath });
    }
    const info = yield* statRegularFile(resolved, input.relPath);
    const [musicRootReal, resolvedReal] = yield* Effect.all([
      fs.realPath(musicRoot).pipe(Effect.mapError((cause) => new MediaFileReadError({ cause }))),
      fs.realPath(resolved).pipe(
        Effect.mapError((cause) =>
          cause.reason._tag === "NotFound"
            ? new MediaFileNotFoundError({ path: input.relPath })
            : new MediaFileReadError({ cause }),
        ),
      ),
    ]);
    const realRelative = path.relative(musicRootReal, resolvedReal);
    if (
      realRelative === ".." ||
      realRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(realRelative)
    ) {
      return yield* new MediaFilePathViolationError({ path: input.relPath });
    }
    const srcSizeBytes = input.sizeBytes ?? Number(info.size);
    const srcMtimeMs = input.mtimeMs ?? Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
    return { resolved: resolvedReal, infoSize: Number(info.size), srcSizeBytes, srcMtimeMs };
  });

  const transcodeCacheFilePath = (
    keyPrefix: string,
    srcMtimeMs: number,
    srcSizeBytes: number,
    options: OpusTranscodeOptions,
  ): string => {
    const transcodeExt = options.format === "aac" ? "m4a" : "ogg";
    return path.join(
      transcodeCacheDir,
      `${keyPrefix}-${srcMtimeMs}-${srcSizeBytes}-${options.format}-${options.bitrateKbps}.${transcodeExt}`,
    );
  };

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

    if (parsedRange !== undefined) {
      const length = parsedRange.end - parsedRange.start + 1;
      const slice = Bun.file(absPath).slice(parsedRange.start, parsedRange.end + 1);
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
        ? Bun.file(absPath).stream()
        : Bun.file(absPath).slice(0, sizeBytes);
    return HttpServerResponse.raw(wholeBody, {
      status: 200,
      headers: {
        ...baseHeaders,
        "content-length": String(sizeBytes),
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
    const { resolved, infoSize, srcSizeBytes, srcMtimeMs } = yield* resolveLibraryTrackFile(input);

    let fallbackHeaders: Record<string, string> | undefined;

    if (input.transcode !== undefined && input.codec !== input.transcode.format) {
      const { format, bitrateKbps } = input.transcode;
      const transcodeContentType = format === "aac" ? "audio/mp4" : "audio/ogg";
      const transcodeEtag =
        input.trackId !== undefined
          ? `${input.trackId}-${srcMtimeMs}-${srcSizeBytes}-${format}-${bitrateKbps}`
          : `${input.etag}-${format}-${bitrateKbps}`;

      if (HttpConditional.matchesIfNoneMatch(input.ifNoneMatchHeader, transcodeEtag)) {
        return HttpConditional.notModifiedResponse(transcodeEtag, STREAM_CACHE_CONTROL);
      }

      const cacheFilePath = transcodeCacheFilePath(
        sanitizeSegment(input.trackId ?? input.etag),
        srcMtimeMs,
        srcSizeBytes,
        input.transcode,
      );
      const nowMs = yield* Clock.currentTimeMillis;
      const serveCached = () =>
        streamAudioFile({
          absPath: cacheFilePath,
          contentType: transcodeContentType,
          rangeHeader: input.rangeHeader,
          etag: transcodeEtag,
          cacheControl: STREAM_CACHE_CONTROL,
          ifNoneMatchHeader: input.ifNoneMatchHeader,
          ifRangeHeader: input.ifRangeHeader,
          method: input.method,
        });

      if (input.method === "HEAD") {
        const cached = yield* Effect.promise(() => checkCachedTranscode(cacheFilePath, nowMs));
        if (cached) {
          return yield* serveCached();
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
        return yield* serveCached();
      }

      const effectiveRangeHeader = HttpConditional.matchesIfRange(
        input.ifRangeHeader,
        transcodeEtag,
      )
        ? input.rangeHeader
        : undefined;
      // Suffix ranges and invalid range headers still need the completed
      // transcode length for exact offsets or 416 Content-Range totals, so
      // they stay on the blocking cached path.
      const rangePlan = classifyRangeHeader(effectiveRangeHeader);
      if (rangePlan.kind !== "fallback") {
        const live = yield* Effect.promise(() =>
          openLiveTranscode({
            sourcePath: resolved,
            cacheFilePath,
            options: input.transcode!,
            nowMs,
            start: rangePlan.kind === "live" ? rangePlan.start : 0,
            end: rangePlan.kind === "live" ? rangePlan.end : undefined,
            waitForBytes: rangePlan.kind === "multi" ? rangePlan.waitForBytes : undefined,
            owner: jobOwner,
          }),
        );
        if (live.kind === "cached") {
          return yield* serveCached();
        }
        if (live.kind === "stream") {
          const headers: Record<string, string> = {
            "content-type": transcodeContentType,
            "accept-ranges": "bytes",
            etag: HttpConditional.formatEtag(transcodeEtag),
            "cache-control": STREAM_CACHE_CONTROL,
          };
          if (live.contentRange !== undefined) {
            headers["content-range"] = live.contentRange;
          }
          if (live.contentLength !== undefined) {
            headers["content-length"] = live.contentLength;
          }
          return HttpServerResponse.stream(
            Stream.fromReadableStream({
              evaluate: () => live.readable,
              onError: (cause) => new MediaFileReadError({ cause }),
            }),
            {
              status: live.status,
              headers,
            },
          );
        }
        fallbackHeaders = {
          "x-grace-transcode": "fallback",
        };
      } else {
        const ready = yield* Effect.promise(() =>
          ensureTranscode(resolved, cacheFilePath, input.transcode!, nowMs, jobOwner),
        );
        if (ready) {
          return yield* serveCached();
        }
        fallbackHeaders = {
          "x-grace-transcode": "fallback",
        };
      }
    }

    return yield* serveStatedAudioFile(resolved, infoSize, {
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
    const { resolved, srcSizeBytes, srcMtimeMs } = yield* resolveLibraryTrackFile(input);
    const cacheFilePath = transcodeCacheFilePath(
      sanitizeSegment(input.trackId),
      srcMtimeMs,
      srcSizeBytes,
      input.transcode,
    );
    const nowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.promise(() =>
      ensureTranscode(resolved, cacheFilePath, input.transcode!, nowMs, jobOwner),
    );
  });

  return MediaFiles.of({ streamTrack, prewarmTrack, streamAudioFile });
});

export const layer = Layer.effect(MediaFiles, make);

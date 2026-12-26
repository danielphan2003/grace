// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Manages the isolated alignment child worker process and idle VRAM teardown.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  type InstalledLyricsAlignmentAssets,
  ensureLyricsAlignmentAssets,
  readHostArchitecture,
  readHostPlatform,
  resolveInstalledAssets,
} from "./assets.ts";
import { type AudioClockHeader, type OffsetSummary, type ParsedLyricLine } from "./lyrics.ts";
import { type AlignedLyricLine, type SyncedLyricLine } from "./romanize.ts";
import { type AudioCppRuntime, resolveAudioCppRuntime } from "./runtime.ts";
import {
  ALIGNMENT_WORKER_PROTOCOL_VERSION,
  type WorkerRequest,
  type WorkerResponse,
  WorkerResponseSchema,
} from "./workerProtocol.ts";

const DEFAULT_IDLE_UNLOAD_MS = 120_000;
const decodeWorkerResponse = Schema.decodeUnknownSync(WorkerResponseSchema);

export class LyricsAlignmentUnsupportedError extends Schema.TaggedError<LyricsAlignmentUnsupportedError>()(
  "LyricsAlignmentUnsupportedError",
  {
    platform: Schema.String,
    architecture: Schema.String,
  },
) {
  override get message(): string {
    return `Lyrics alignment is only supported on desktop and server platforms (${this.platform}/${this.architecture} unsupported).`;
  }
}

export class LyricsAlignmentAssetsError extends Schema.TaggedError<LyricsAlignmentAssetsError>()(
  "LyricsAlignmentAssetsError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class LyricsAlignmentWorkerError extends Schema.TaggedError<LyricsAlignmentWorkerError>()(
  "LyricsAlignmentWorkerError",
  {
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export type LyricsAlignmentError =
  | LyricsAlignmentUnsupportedError
  | LyricsAlignmentAssetsError
  | LyricsAlignmentWorkerError;

export interface AlignTrackInput {
  readonly audioPath: string;
  readonly lines: ReadonlyArray<SyncedLyricLine>;
  readonly separateVocals?: boolean;
  readonly backend?: string;
  readonly threads?: number;
  readonly frame?: "audio" | "lyrics";
  readonly audioBiasMs?: number;
  readonly laterShiftMs?: number;
  readonly syllables?: boolean;
  readonly syllableShiftMs?: number;
  readonly splitLatinSyllablesForModel?: boolean;
  readonly alignmentMode?: "windowed" | "whole-then-windowed" | "whole";
  readonly starFrequency?: "segment" | "edges";
  readonly weightType?: string;
  readonly refineOutliers?: boolean;
  readonly outlierThresholdMs?: number;
  readonly engineVersion?: string;
  readonly windowPadBeforeMs?: number;
  readonly windowPadAfterMs?: number;
}

export interface AlignTrackResult {
  readonly elrc: string;
  readonly lines: ReadonlyArray<AlignedLyricLine>;
  readonly timingSource: "aligned";
  readonly engineVersion: string;
  readonly lyricsKey: string;
  readonly audioClock?: AudioClockHeader;
  readonly songOffset?: OffsetSummary;
  readonly lineOffset?: OffsetSummary;
  readonly alignerBackend: string;
  readonly separatorBackend?: string;
  readonly usedVocals: boolean;
  readonly alignedLineCount: number;
  readonly totalLineCount: number;
  readonly elapsedMs: number;
}

export interface MeasureOffsetInput {
  readonly audioPath: string;
  readonly lines: ReadonlyArray<ParsedLyricLine>;
  readonly separateVocals?: boolean;
  readonly backend?: string;
  readonly threads?: number;
  readonly audioBiasMs?: number;
}

export interface MeasureOffsetResult {
  readonly offset?: OffsetSummary;
  readonly alignerBackend: string;
  readonly separatorBackend?: string;
  readonly usedVocals: boolean;
  readonly elapsedMs: number;
}

export interface LyricsAlignmentConfig {
  readonly dataDir: string;
  readonly workerCommand?: { readonly command: string; readonly args: ReadonlyArray<string> };
  readonly idleUnloadMs?: number;
  readonly runtimeOverride?: AudioCppRuntime;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: string;
  readonly fetchFn?: typeof fetch;
}

export class LyricsAlignment extends Context.Service<
  LyricsAlignment,
  {
    readonly available: boolean;
    readonly status: Effect.Effect<
      {
        readonly supported: boolean;
        readonly runtime?: AudioCppRuntime;
        readonly assets?: InstalledLyricsAlignmentAssets;
        readonly workerRunning: boolean;
      },
      never
    >;
    readonly ensureAssets: (options?: {
      readonly includeVocalsSeparator?: boolean;
    }) => Effect.Effect<InstalledLyricsAlignmentAssets, LyricsAlignmentError>;
    readonly alignTrack: (
      input: AlignTrackInput,
    ) => Effect.Effect<AlignTrackResult, LyricsAlignmentError>;
    readonly measureOffset: (
      input: MeasureOffsetInput,
    ) => Effect.Effect<MeasureOffsetResult, LyricsAlignmentError>;
    readonly unload: Effect.Effect<void>;
  }
>()("@grace/lyrics-alignment/LyricsAlignmentService/LyricsAlignment") {}

const defaultWorkerCommand = (): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
} => {
  const execBase = NodePath.basename(process.execPath).toLowerCase();
  const isBunCli = execBase === "bun" || execBase === "bun.exe";
  if (!isBunCli) {
    // Compiled Bun AOT binary (`grace-bin _align-worker`).
    return { command: process.execPath, args: ["_align-worker"] };
  }
  const workerEntry = NodePath.resolve(import.meta.dirname, "worker.ts");
  return { command: process.execPath, args: [workerEntry] };
};

interface WorkerProcessHandle {
  readonly send: (request: WorkerRequest) => Promise<WorkerResponse>;
  readonly stop: () => Promise<void>;
  readonly alive: () => boolean;
}

const spawnWorkerProcess = (
  command: string,
  args: ReadonlyArray<string>,
  libraryDir: string,
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
): WorkerProcessHandle => {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (platform === "linux") {
    const existing = env.LD_LIBRARY_PATH ? env.LD_LIBRARY_PATH.split(":") : [];
    const additions = [libraryDir, "/usr/lib64", "/usr/lib"].filter(
      (dir) => !existing.includes(dir),
    );
    env.LD_LIBRARY_PATH = [...existing, ...additions].filter(Boolean).join(":");
  }

  const child = NodeChildProcess.spawn(command, [...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });

  const pending = new Map<
    string,
    { resolve: (res: WorkerResponse) => void; reject: (err: Error) => void }
  >();
  let isAlive = true;

  const failAll = (reason: string) => {
    isAlive = false;
    const err = new Error(reason);
    for (const waiter of pending.values()) {
      waiter.reject(err);
    }
    pending.clear();
  };

  const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    try {
      const response = decodeWorkerResponse(JSON.parse(trimmed));
      const waiter = pending.get(response.requestId);
      if (waiter !== undefined) {
        pending.delete(response.requestId);
        waiter.resolve(response);
      }
    } catch {
      // Ignore unexpected non-protocol stdout lines from native libraries.
    }
  });

  child.on("error", (error) => {
    failAll(`Alignment worker error: ${error.message}`);
  });
  child.on("exit", (code, signal) => {
    failAll(`Alignment worker exited (${signal ?? code ?? "unknown"})`);
  });

  const send = (request: WorkerRequest): Promise<WorkerResponse> => {
    if (!isAlive) {
      return Promise.reject(new Error("Alignment worker is not running"));
    }
    return new Promise<WorkerResponse>((resolve, reject) => {
      pending.set(request.requestId, { resolve, reject });
      child.stdin.write(`${JSON.stringify(request)}\n`, (error) => {
        if (error) {
          pending.delete(request.requestId);
          reject(error);
        }
      });
    });
  };

  const stop = async (): Promise<void> => {
    if (!isAlive) return;
    isAlive = false;
    try {
      await Promise.race([
        send({
          version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
          requestId: NodeCrypto.randomUUID(),
          type: "shutdown",
        }).catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
      ]);
    } finally {
      rl.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  };

  return { send, stop, alive: () => isAlive };
};

export const makeLyricsAlignmentLayer = (config: LyricsAlignmentConfig) =>
  Layer.effect(
    LyricsAlignment,
    Effect.gen(function* () {
      const platform = config.platform ?? readHostPlatform();
      const architecture = config.architecture ?? readHostArchitecture();
      const runtime = config.runtimeOverride ?? resolveAudioCppRuntime(platform, architecture);
      const permit = yield* Semaphore.make(1);
      const idleUnloadMs = config.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS;

      let worker: WorkerProcessHandle | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;

      const clearIdleTimer = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };

      const stopWorker = Effect.promise(async () => {
        clearIdleTimer();
        const current = worker;
        worker = undefined;
        await current?.stop();
      });

      const scheduleIdleUnload = () => {
        clearIdleTimer();
        if (idleUnloadMs <= 0) return;
        idleTimer = setTimeout(() => {
          const current = worker;
          worker = undefined;
          void current?.stop();
        }, idleUnloadMs);
        idleTimer.unref?.();
      };

      yield* Effect.addFinalizer(() => stopWorker);

      const ensureAssets = Effect.fn("LyricsAlignment.ensureAssets")(function* (options?: {
        readonly includeVocalsSeparator?: boolean;
      }) {
        if (runtime === undefined) {
          return yield* new LyricsAlignmentUnsupportedError({
            platform,
            architecture,
          });
        }
        return yield* Effect.tryPromise({
          try: () =>
            ensureLyricsAlignmentAssets({
              dataDir: config.dataDir,
              ...(options?.includeVocalsSeparator !== undefined
                ? { includeVocalsSeparator: options.includeVocalsSeparator }
                : {}),
              runtimeOverride: runtime,
              ...(config.fetchFn !== undefined ? { fetchFn: config.fetchFn } : {}),
            }),
          catch: (error) =>
            new LyricsAlignmentAssetsError({
              reason: error instanceof Error ? error.message : String(error),
            }),
        });
      });

      const alignTrack = Effect.fn("LyricsAlignment.alignTrack")(function* (
        input: AlignTrackInput,
      ) {
        if (runtime === undefined) {
          return yield* new LyricsAlignmentUnsupportedError({
            platform,
            architecture,
          });
        }
        const assets = yield* ensureAssets({
          includeVocalsSeparator: input.separateVocals === true,
        });

        return yield* permit.withPermits(1)(
          Effect.gen(function* () {
            clearIdleTimer();
            if (worker === undefined || !worker.alive()) {
              const cmd = config.workerCommand ?? defaultWorkerCommand();
              worker = spawnWorkerProcess(
                cmd.command,
                cmd.args,
                NodePath.dirname(assets.libraryPath),
                platform,
                process.env,
              );
            }
            const active = worker;
            const requestId = NodeCrypto.randomUUID();
            const threads =
              input.threads ??
              Math.max(1, Math.min(8, Math.floor(NodeOS.availableParallelism() / 2)));

            const response = yield* Effect.tryPromise({
              try: () =>
                active.send({
                  version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
                  requestId,
                  type: "alignTrack",
                  libraryPath: assets.libraryPath,
                  mmsModelPath: assets.mmsModelPath,
                  ...(input.separateVocals ? { htdemucsModelPath: assets.htdemucsModelPath } : {}),
                  audioPath: input.audioPath,
                  lines: [...input.lines],
                  backend: input.backend ?? runtime.backend,
                  threads,
                  ...(input.separateVocals !== undefined
                    ? { separateVocals: input.separateVocals }
                    : {}),
                  ...(input.frame !== undefined ? { frame: input.frame } : {}),
                  ...(input.audioBiasMs !== undefined ? { audioBiasMs: input.audioBiasMs } : {}),
                  ...(input.laterShiftMs !== undefined ? { laterShiftMs: input.laterShiftMs } : {}),
                  ...(input.syllables !== undefined ? { syllables: input.syllables } : {}),
                  ...(input.syllableShiftMs !== undefined
                    ? { syllableShiftMs: input.syllableShiftMs }
                    : {}),
                  ...(input.splitLatinSyllablesForModel !== undefined
                    ? { splitLatinSyllablesForModel: input.splitLatinSyllablesForModel }
                    : {}),
                  ...(input.alignmentMode !== undefined
                    ? { alignmentMode: input.alignmentMode }
                    : {}),
                  ...(input.starFrequency !== undefined
                    ? { starFrequency: input.starFrequency }
                    : {}),
                  ...(input.weightType !== undefined ? { weightType: input.weightType } : {}),
                  ...(input.refineOutliers !== undefined
                    ? { refineOutliers: input.refineOutliers }
                    : {}),
                  ...(input.outlierThresholdMs !== undefined
                    ? { outlierThresholdMs: input.outlierThresholdMs }
                    : {}),
                  ...(input.engineVersion !== undefined
                    ? { engineVersion: input.engineVersion }
                    : {}),
                  ...(input.windowPadBeforeMs !== undefined
                    ? { windowPadBeforeMs: input.windowPadBeforeMs }
                    : {}),
                  ...(input.windowPadAfterMs !== undefined
                    ? { windowPadAfterMs: input.windowPadAfterMs }
                    : {}),
                }),
              catch: (error) =>
                new LyricsAlignmentWorkerError({
                  reason: error instanceof Error ? error.message : String(error),
                }),
            });

            if (response.type === "error") {
              return yield* new LyricsAlignmentWorkerError({ reason: response.message });
            }
            if (response.type !== "aligned") {
              return yield* new LyricsAlignmentWorkerError({
                reason: `Unexpected worker response type: ${response.type}`,
              });
            }
            return {
              elrc: response.elrc,
              lines: response.lines,
              timingSource: response.timingSource,
              engineVersion: response.engineVersion,
              lyricsKey: response.lyricsKey,
              ...(response.audioClock !== undefined ? { audioClock: response.audioClock } : {}),
              ...(response.songOffset !== undefined ? { songOffset: response.songOffset } : {}),
              ...(response.lineOffset !== undefined ? { lineOffset: response.lineOffset } : {}),
              alignerBackend: response.alignerBackend,
              ...(response.separatorBackend !== undefined
                ? { separatorBackend: response.separatorBackend }
                : {}),
              usedVocals: response.usedVocals,
              alignedLineCount: response.alignedLineCount,
              totalLineCount: response.totalLineCount,
              elapsedMs: response.elapsedMs,
            } satisfies AlignTrackResult;
          }).pipe(Effect.ensuring(Effect.sync(scheduleIdleUnload))),
        );
      });

      const measureOffset = Effect.fn("LyricsAlignment.measureOffset")(function* (
        input: MeasureOffsetInput,
      ) {
        if (runtime === undefined) {
          return yield* new LyricsAlignmentUnsupportedError({
            platform,
            architecture,
          });
        }
        const assets = yield* ensureAssets({
          includeVocalsSeparator: input.separateVocals === true,
        });

        return yield* permit.withPermits(1)(
          Effect.gen(function* () {
            clearIdleTimer();
            if (worker === undefined || !worker.alive()) {
              const cmd = config.workerCommand ?? defaultWorkerCommand();
              worker = spawnWorkerProcess(
                cmd.command,
                cmd.args,
                NodePath.dirname(assets.libraryPath),
                platform,
                process.env,
              );
            }
            const active = worker;
            const requestId = NodeCrypto.randomUUID();
            const threads =
              input.threads ??
              Math.max(1, Math.min(8, Math.floor(NodeOS.availableParallelism() / 2)));

            const response = yield* Effect.tryPromise({
              try: () =>
                active.send({
                  version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
                  requestId,
                  type: "measureOffset",
                  libraryPath: assets.libraryPath,
                  mmsModelPath: assets.mmsModelPath,
                  ...(input.separateVocals ? { htdemucsModelPath: assets.htdemucsModelPath } : {}),
                  audioPath: input.audioPath,
                  lines: input.lines.map((line) => ({
                    startMs: line.startMs,
                    endMs: line.endMs,
                    text: line.text,
                    cues: [...line.cues],
                  })),
                  backend: input.backend ?? runtime.backend,
                  threads,
                  ...(input.separateVocals !== undefined
                    ? { separateVocals: input.separateVocals }
                    : {}),
                  ...(input.audioBiasMs !== undefined ? { audioBiasMs: input.audioBiasMs } : {}),
                }),
              catch: (error) =>
                new LyricsAlignmentWorkerError({
                  reason: error instanceof Error ? error.message : String(error),
                }),
            });

            if (response.type === "error") {
              return yield* new LyricsAlignmentWorkerError({ reason: response.message });
            }
            if (response.type !== "offset") {
              return yield* new LyricsAlignmentWorkerError({
                reason: `Unexpected worker response type: ${response.type}`,
              });
            }
            return {
              ...(response.offset !== undefined ? { offset: response.offset } : {}),
              alignerBackend: response.alignerBackend,
              ...(response.separatorBackend !== undefined
                ? { separatorBackend: response.separatorBackend }
                : {}),
              usedVocals: response.usedVocals,
              elapsedMs: response.elapsedMs,
            } satisfies MeasureOffsetResult;
          }).pipe(Effect.ensuring(Effect.sync(scheduleIdleUnload))),
        );
      });

      return LyricsAlignment.of({
        available: runtime !== undefined,
        status: Effect.sync(() => {
          const assets =
            runtime !== undefined ? resolveInstalledAssets(config.dataDir, runtime) : undefined;
          return {
            supported: runtime !== undefined,
            ...(runtime !== undefined ? { runtime } : {}),
            ...(assets !== undefined ? { assets } : {}),
            workerRunning: worker?.alive() ?? false,
          };
        }),
        ensureAssets,
        alignTrack,
        measureOffset,
        unload: permit.withPermits(1)(stopWorker),
      });
    }),
  );

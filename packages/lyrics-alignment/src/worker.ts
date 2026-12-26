// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Isolated Bun child-process worker executing libaudiocpp via bun:ffi.
import * as NodeReadline from "node:readline";
import * as Schema from "effect/Schema";

import {
  type AudioCppAlignerSession,
  type AudioCppFfiLibrary,
  type AudioCppSeparatorSession,
  bindAudioCppFfi,
} from "./audioCppFfi.ts";
import {
  HTDEMUCS_SAMPLE_RATE,
  MMS_SAMPLE_RATE,
  type PcmAudio,
  decodeAudioFileToPcm,
  resampleMonoLinear,
  sliceMonoAudioWindow,
} from "./audioDecode.ts";
import {
  type AlignedLyricLine,
  formatEnhancedLrc,
  mapAlignedWordsToLine,
  prepareAlignmentLine,
} from "./romanize.ts";
import {
  ALIGNMENT_WORKER_PROTOCOL_VERSION,
  type WorkerAlignTrackRequest,
  type WorkerRequest,
  WorkerRequestSchema,
  type WorkerResponse,
} from "./workerProtocol.ts";

const DEFAULT_PAD_BEFORE_MS = 1_500;
const DEFAULT_PAD_AFTER_MS = 2_000;
const MIN_WINDOW_MS = 250;

const decodeWorkerRequest = Schema.decodeUnknownSync(WorkerRequestSchema);

interface LoadedState {
  libraryPath: string;
  library: AudioCppFfiLibrary;
  alignerKey?: string;
  aligner?: AudioCppAlignerSession;
  separatorKey?: string;
  separator?: AudioCppSeparatorSession;
}

const writeResponse = (response: WorkerResponse): void => {
  process.stdout.write(`${JSON.stringify(response)}\n`);
};

export const createAlignmentWorkerEngine = (
  bindLibrary: (libraryPath: string) => AudioCppFfiLibrary = bindAudioCppFfi,
  decodeAudio: typeof decodeAudioFileToPcm = decodeAudioFileToPcm,
) => {
  let state: LoadedState | undefined;

  const disposeAll = (): void => {
    if (!state) return;
    state.aligner?.dispose();
    state.separator?.dispose();
    state.library.dispose();
    state = undefined;
  };

  const ensureLibrary = (libraryPath: string): LoadedState => {
    if (state && state.libraryPath === libraryPath) return state;
    disposeAll();
    state = { libraryPath, library: bindLibrary(libraryPath) };
    return state;
  };

  const ensureAligner = (
    loaded: LoadedState,
    modelPath: string,
    backend: string,
    threads: number,
  ): AudioCppAlignerSession => {
    const key = `${modelPath}|${backend}|${threads}`;
    if (loaded.aligner && loaded.alignerKey === key) return loaded.aligner;
    loaded.aligner?.dispose();
    loaded.aligner = loaded.library.loadAligner(modelPath, { backend, threads });
    loaded.alignerKey = key;
    return loaded.aligner;
  };

  const ensureSeparator = (
    loaded: LoadedState,
    modelPath: string,
    backend: string,
    threads: number,
  ): AudioCppSeparatorSession => {
    const key = `${modelPath}|${backend}|${threads}`;
    if (loaded.separator && loaded.separatorKey === key) return loaded.separator;
    loaded.separator?.dispose();
    loaded.separator = loaded.library.loadSeparator(modelPath, { backend, threads });
    loaded.separatorKey = key;
    return loaded.separator;
  };

  const handleAlignTrack = async (req: WorkerAlignTrackRequest): Promise<WorkerResponse> => {
    const startedAt = Date.now();
    const loaded = ensureLibrary(req.libraryPath);
    const aligner = ensureAligner(loaded, req.mmsModelPath, req.backend, req.threads);

    let usedVocals = false;
    let separatorBackend: string | undefined;
    let mono16k: PcmAudio;

    if (req.separateVocals && req.htdemucsModelPath !== undefined) {
      const separator = ensureSeparator(loaded, req.htdemucsModelPath, req.backend, req.threads);
      separatorBackend = separator.backend;
      const stereo44k = await decodeAudio(req.audioPath, {
        sampleRate: HTDEMUCS_SAMPLE_RATE,
        channels: 2,
      });
      const vocals = separator.separateVocals(stereo44k);
      mono16k = resampleMonoLinear(vocals, MMS_SAMPLE_RATE);
      usedVocals = true;
    } else {
      mono16k = await decodeAudio(req.audioPath, {
        sampleRate: MMS_SAMPLE_RATE,
        channels: 1,
      });
    }

    const padBeforeMs = req.windowPadBeforeMs ?? DEFAULT_PAD_BEFORE_MS;
    const padAfterMs = req.windowPadAfterMs ?? DEFAULT_PAD_AFTER_MS;
    const totalDurationMs = (mono16k.samples.length / mono16k.sampleRate) * 1000;

    const alignedLines: AlignedLyricLine[] = [];
    let alignedLineCount = 0;

    for (const line of req.lines) {
      const prepared = prepareAlignmentLine(line.text);
      if (!prepared.alignable) {
        alignedLines.push({
          startMs: line.startMs,
          endMs: line.endMs,
          text: line.text,
          words: [],
        });
        continue;
      }

      const winStart = Math.max(0, line.startMs - padBeforeMs);
      const winEnd = Math.min(totalDurationMs, Math.max(line.endMs, line.startMs) + padAfterMs);
      if (winEnd - winStart < MIN_WINDOW_MS) {
        alignedLines.push({
          startMs: line.startMs,
          endMs: line.endMs,
          text: line.text,
          words: [],
        });
        continue;
      }

      const { audio: windowAudio, actualStartMs } = sliceMonoAudioWindow(mono16k, winStart, winEnd);
      const rawWords = aligner.align({
        audio: windowAudio,
        text: prepared.romanizedText,
        language: prepared.language,
        preRomanized: true,
        starFrequency: "segment",
      });
      const mapped = mapAlignedWordsToLine(line, prepared, rawWords, actualStartMs);
      if (mapped.words.length > 0) alignedLineCount += 1;
      alignedLines.push(mapped);
    }

    return {
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: req.requestId,
      type: "aligned",
      elrc: formatEnhancedLrc(alignedLines),
      lines: alignedLines,
      timingSource: "aligned",
      alignerBackend: aligner.backend,
      ...(separatorBackend !== undefined ? { separatorBackend } : {}),
      usedVocals,
      alignedLineCount,
      totalLineCount: req.lines.length,
      elapsedMs: Date.now() - startedAt,
    };
  };

  const handleRequest = async (
    req: WorkerRequest,
  ): Promise<{
    readonly response: WorkerResponse;
    readonly shouldExit: boolean;
  }> => {
    switch (req.type) {
      case "health":
        return {
          shouldExit: false,
          response: {
            version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
            requestId: req.requestId,
            type: "health",
            ...(state?.library.abiVersion !== undefined
              ? { abiVersion: state.library.abiVersion }
              : {}),
            ...(state?.library.buildVersion !== undefined
              ? { buildVersion: state.library.buildVersion }
              : {}),
            ...(state?.aligner?.backend !== undefined
              ? { alignerBackend: state.aligner.backend }
              : {}),
            ...(state?.separator?.backend !== undefined
              ? { separatorBackend: state.separator.backend }
              : {}),
          },
        };
      case "alignTrack":
        return { shouldExit: false, response: await handleAlignTrack(req) };
      case "unload":
        disposeAll();
        return {
          shouldExit: false,
          response: {
            version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
            requestId: req.requestId,
            type: "ack",
          },
        };
      case "shutdown":
        disposeAll();
        return {
          shouldExit: true,
          response: {
            version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
            requestId: req.requestId,
            type: "ack",
          },
        };
    }
  };

  return { handleRequest, disposeAll };
};

export function startAlignmentWorker(): void {
  const engine = createAlignmentWorkerEngine();
  const rl = NodeReadline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  let queue: Promise<void> = Promise.resolve();

  rl.on("line", (rawLine) => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return;

    queue = queue.then(async () => {
      let requestId = "unknown";
      try {
        const parsed = JSON.parse(trimmed) as { requestId?: unknown };
        if (typeof parsed.requestId === "string") requestId = parsed.requestId;
        const req = decodeWorkerRequest(parsed);
        const { response, shouldExit } = await engine.handleRequest(req);
        writeResponse(response);
        if (shouldExit) {
          rl.close();
          process.exit(0);
        }
      } catch (error) {
        writeResponse({
          version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
          requestId,
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });
  });

  rl.on("close", () => {
    engine.disposeAll();
  });
}

if (import.meta.main) {
  startAlignmentWorker();
}

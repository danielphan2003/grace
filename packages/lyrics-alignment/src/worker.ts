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
  type AudioClockHeader,
  type OffsetSummary,
  type RenderedAlignedLine,
  lyricsKey,
  renderMusicAlignElrc,
  splitUnitIntoSyllables,
  summarizeOffset,
  timingKey,
} from "./lyrics.ts";
import {
  type AlignedLyricLine,
  type AlignedLyricWord,
  type LyricScript,
  type PreparedAlignmentLine,
  type RawAlignedWord,
  type SyncedLyricLine,
  mapAlignedWordsToLine,
  prepareAlignmentDocument,
} from "./romanize.ts";
import {
  ALIGNMENT_ENGINE_VERSION,
  ALIGNMENT_WORKER_PROTOCOL_VERSION,
  type WorkerAlignTrackRequest,
  type WorkerMeasureOffsetRequest,
  type WorkerRequest,
  WorkerRequestSchema,
  type WorkerResponse,
} from "./workerProtocol.ts";

const DEFAULT_AUDIO_BIAS_MS = 60;
const DEFAULT_LATIN_LATER_SHIFT_MS = 30;
const DEFAULT_LATIN_SYLLABLE_SHIFT_MS = 20;
const DEFAULT_OUTLIER_THRESHOLD_MS = 1_500;
const DEFAULT_WINDOW_PRE_PAD_MS = 250;
const DEFAULT_WINDOW_POST_PAD_MS = 100;
const DEFAULT_REFINE_PRE_PAD_MS = 250;
const DEFAULT_REFINE_POST_PAD_MS = 100;
const PASS1_LOW_CONFIDENCE_THRESHOLD = -1.5;
const SHIFTED_CONFIDENCE_MARGIN_CENTERED = 0.15;
const SHIFTED_CONFIDENCE_MARGIN_OFFSET = 0.05;
const MIN_WINDOW_MS = 250;

// Japanese and Chinese align per-mora/per-character with frequent sustained vowels and
// micro-pauses, where inter-token <star> ("segment") prevents 60-100ms onset compression.
// Latin and Korean align better with "edges" so unpenalized <star> cannot scatter words.
const defaultWindowStarFrequency = (script: LyricScript): "segment" | "edges" =>
  script === "ja" || script === "zh" ? "segment" : "edges";

// Session limits large enough for whole-song alignment of long/dense tracks.
const MMS_MAX_ALIGNMENT_CELLS = 250_000_000;
const MMS_MAX_TARGET_TOKENS = 16_384;
// Safe chunk trigger below the C++ hard cap.
const SAFE_CHUNK_CELL_BUDGET = 200_000_000;
const SAFE_CHUNK_TOKEN_BUDGET = 12_000;
const CHUNK_PAD_MS = 4_000;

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

const estimateLineTargetChars = (prepared: PreparedAlignmentLine): number => {
  let chars = 0;
  for (const w of prepared.words) {
    if (w.tokenCount > 0) {
      chars += w.romanized.replaceAll(" ", "").length + 1;
    }
  }
  return chars;
};

interface WholeTrackPassResult {
  readonly rawAlignedLines: Array<AlignedLyricLine>;
  readonly songOffset: OffsetSummary | undefined;
}

const alignLinesWholeOrChunked = (
  aligner: AudioCppAlignerSession,
  mono16k: PcmAudio,
  lines: ReadonlyArray<SyncedLyricLine>,
  preparedLines: ReadonlyArray<PreparedAlignmentLine>,
  language: string,
): WholeTrackPassResult => {
  const totalDurationMs = (mono16k.samples.length / mono16k.sampleRate) * 1000;
  const totalFrames = Math.ceil(mono16k.samples.length / 320);

  const alignableIndices: number[] = [];
  let totalTargetChars = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (preparedLines[i]!.alignable) {
      alignableIndices.push(i);
      totalTargetChars += estimateLineTargetChars(preparedLines[i]!);
    }
  }

  const rawAlignedLines: Array<AlignedLyricLine> = lines.map((line) => ({
    startMs: line.startMs,
    endMs: line.endMs,
    text: line.text,
    words: [],
    fallback: true,
  }));

  if (alignableIndices.length === 0 || totalDurationMs < MIN_WINDOW_MS) {
    return { rawAlignedLines, songOffset: undefined };
  }

  const estimatedCells = totalFrames * (2 * totalTargetChars + 1);
  const needsChunking =
    estimatedCells > SAFE_CHUNK_CELL_BUDGET || totalTargetChars > SAFE_CHUNK_TOKEN_BUDGET;

  const mapBatch = (
    indices: ReadonlyArray<number>,
    audio: PcmAudio,
    windowStartMs: number,
  ): void => {
    const tokensPerLine: number[] = [];
    const textParts: string[] = [];
    for (const idx of indices) {
      const prep = preparedLines[idx]!;
      const count = prep.words.reduce((sum, w) => sum + w.tokenCount, 0);
      tokensPerLine.push(count);
      textParts.push(prep.romanizedText);
    }
    const combinedText = textParts.join(" ");
    if (combinedText.length === 0) return;

    let rawWords: ReadonlyArray<RawAlignedWord>;
    try {
      rawWords = aligner.align({
        audio,
        text: combinedText,
        language,
        preRomanized: true,
        starFrequency: "segment",
      });
    } catch {
      return;
    }

    let cursor = 0;
    for (let i = 0; i < indices.length; i += 1) {
      const idx = indices[i]!;
      const tokenCount = tokensPerLine[i]!;
      const slice = rawWords.slice(cursor, cursor + tokenCount);
      cursor += tokenCount;
      rawAlignedLines[idx] = mapAlignedWordsToLine(
        lines[idx]!,
        preparedLines[idx]!,
        slice,
        windowStartMs,
      );
    }
  };

  if (!needsChunking) {
    mapBatch(alignableIndices, mono16k, 0);
  } else {
    // Partition lines into time-ordered blocks well under the DP cell budget.
    const blockCount = Math.max(
      2,
      Math.ceil(Math.sqrt(estimatedCells / (SAFE_CHUNK_CELL_BUDGET * 0.6))),
      Math.ceil(totalTargetChars / (SAFE_CHUNK_TOKEN_BUDGET * 0.6)),
    );
    const linesPerBlock = Math.ceil(alignableIndices.length / blockCount);
    for (let start = 0; start < alignableIndices.length; start += linesPerBlock) {
      const chunkIndices = alignableIndices.slice(start, start + linesPerBlock);
      const firstLine = lines[chunkIndices[0]!]!;
      const lastLine = lines[chunkIndices[chunkIndices.length - 1]!]!;
      const winStart = start === 0 ? 0 : Math.max(0, firstLine.startMs - CHUNK_PAD_MS);
      const winEnd =
        start + linesPerBlock >= alignableIndices.length
          ? totalDurationMs
          : Math.min(totalDurationMs, Math.max(lastLine.endMs, lastLine.startMs) + CHUNK_PAD_MS);
      if (winEnd - winStart < MIN_WINDOW_MS) continue;
      const { audio, actualStartMs } = sliceMonoAudioWindow(mono16k, winStart, winEnd);
      mapBatch(chunkIndices, audio, actualStartMs);
    }
  }

  const deltas: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const aligned = rawAlignedLines[i]!;
    if (!aligned.fallback && aligned.words.length > 0) {
      deltas.push(aligned.words[0]!.startMs - lines[i]!.startMs);
    }
  }
  const songOffset = summarizeOffset(deltas);

  return { rawAlignedLines, songOffset };
};

interface WindowedPassResult {
  readonly rawAlignedLines: Array<AlignedLyricLine>;
  readonly lineOffset: OffsetSummary | undefined;
  readonly fallbackCount: number;
  readonly alignableCount: number;
  readonly medianConfidence: number;
}

const lineExpectedEndMs = (lines: ReadonlyArray<SyncedLyricLine>, index: number): number => {
  const line = lines[index]!;
  const nextStart = index + 1 < lines.length ? lines[index + 1]!.startMs : undefined;
  const candidate = line.endMs > line.startMs ? line.endMs : (nextStart ?? line.startMs + 5_000);
  return candidate > line.startMs ? candidate : line.startMs + 500;
};

const computeLineConfidence = (line: AlignedLyricLine): number => {
  if (line.fallback || line.words.length === 0) return -1;
  let sum = 0;
  let count = 0;
  for (const w of line.words) {
    if (w.confidence !== undefined && Number.isFinite(w.confidence)) {
      sum += w.confidence;
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
};

const medianNumber = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return -1;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
};

const alignLinesWindowed = (
  aligner: AudioCppAlignerSession,
  mono16k: PcmAudio,
  lines: ReadonlyArray<SyncedLyricLine>,
  preparedLines: ReadonlyArray<PreparedAlignmentLine>,
  shiftMs: number,
  prePadMs: number,
  postPadMs: number,
  starFrequency: "segment" | "edges" = "edges",
): WindowedPassResult => {
  const totalDurationMs = (mono16k.samples.length / mono16k.sampleRate) * 1000;
  const rawAlignedLines: Array<AlignedLyricLine> = [];
  const deltas: number[] = [];
  const scores: number[] = [];
  let alignableCount = 0;
  let fallbackCount = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const prep = preparedLines[i]!;
    if (!prep.alignable) {
      rawAlignedLines.push({
        startMs: line.startMs,
        endMs: line.endMs,
        text: line.text,
        words: [],
        fallback: true,
      });
      continue;
    }

    alignableCount += 1;
    const expectedEnd = lineExpectedEndMs(lines, i);
    const winStart = Math.max(0, line.startMs + shiftMs - prePadMs);
    const winEnd = Math.min(totalDurationMs, expectedEnd + shiftMs + postPadMs);

    let aligned: AlignedLyricLine = {
      startMs: line.startMs,
      endMs: line.endMs,
      text: line.text,
      words: [],
      fallback: true,
    };

    if (winEnd - winStart >= MIN_WINDOW_MS) {
      const { audio, actualStartMs } = sliceMonoAudioWindow(mono16k, winStart, winEnd);
      try {
        const rawWords = aligner.align({
          audio,
          text: prep.romanizedText,
          language: prep.language,
          preRomanized: true,
          starFrequency,
        });
        aligned = mapAlignedWordsToLine(line, prep, rawWords, actualStartMs);
      } catch {
        // Keep fallback line when CTC path fails on the tight window.
      }
    }

    rawAlignedLines.push(aligned);
    if (aligned.fallback || aligned.words.length === 0) {
      fallbackCount += 1;
      scores.push(-20);
    } else {
      deltas.push(aligned.words[0]!.startMs - line.startMs);
      scores.push(computeLineConfidence(aligned));
    }
  }

  return {
    rawAlignedLines,
    lineOffset: summarizeOffset(deltas),
    fallbackCount,
    alignableCount,
    medianConfidence: medianNumber(scores),
  };
};

const tightenBoundaryLines = (
  aligner: AudioCppAlignerSession,
  mono16k: PcmAudio,
  lines: ReadonlyArray<SyncedLyricLine>,
  preparedLines: ReadonlyArray<PreparedAlignmentLine>,
  alignedLines: Array<AlignedLyricLine>,
  shiftMs: number,
  prePadMs: number,
  postPadMs: number,
  starFrequency: "segment" | "edges" = "edges",
): void => {
  const totalDurationMs = (mono16k.samples.length / mono16k.sampleRate) * 1000;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const prep = preparedLines[i]!;
    if (!prep.alignable) continue;

    const current = alignedLines[i]!;
    const expectedStart = line.startMs + shiftMs;
    const expectedEnd = lineExpectedEndMs(lines, i) + shiftMs;
    const tightStart = Math.max(0, expectedStart - prePadMs);
    const tightEnd = Math.min(totalDurationMs, expectedEnd + postPadMs);

    const needsTighten =
      current.fallback ||
      current.words.length === 0 ||
      current.words[0]!.startMs < tightStart ||
      current.words[current.words.length - 1]!.startMs > tightEnd;

    if (!needsTighten || tightEnd - tightStart < MIN_WINDOW_MS) continue;

    const { audio, actualStartMs } = sliceMonoAudioWindow(mono16k, tightStart, tightEnd);
    try {
      const rawWords = aligner.align({
        audio,
        text: prep.romanizedText,
        language: prep.language,
        preRomanized: true,
        starFrequency,
      });
      const refined = mapAlignedWordsToLine(line, prep, rawWords, actualStartMs);
      if (!refined.fallback && refined.words.length > 0) {
        alignedLines[i] = refined;
      }
    } catch {
      // Keep Pass 1 result if the tightened window fails to align.
    }
  }
};

const refineOutlierLines = (
  aligner: AudioCppAlignerSession,
  mono16k: PcmAudio,
  lines: ReadonlyArray<SyncedLyricLine>,
  preparedLines: ReadonlyArray<PreparedAlignmentLine>,
  alignedLines: Array<AlignedLyricLine>,
  shiftMs: number,
  options: {
    readonly thresholdMs: number;
    readonly prePadMs: number;
    readonly postPadMs: number;
    readonly starFrequency?: "segment" | "edges";
  },
): void => {
  const totalDurationMs = (mono16k.samples.length / mono16k.sampleRate) * 1000;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const prep = preparedLines[i]!;
    if (!prep.alignable) continue;

    const current = alignedLines[i]!;
    const expectedStart = line.startMs + shiftMs;
    const expectedEnd = Math.max(line.endMs, line.startMs + 500) + shiftMs;
    const lineDuration = Math.max(500, expectedEnd - expectedStart);

    const isOutlier =
      current.fallback ||
      current.words.length === 0 ||
      Math.abs(current.words[0]!.startMs - expectedStart) > options.thresholdMs ||
      current.words[current.words.length - 1]!.startMs - current.words[0]!.startMs >
        lineDuration * 2.5 + 1_000;

    if (!isOutlier) continue;

    const winStart = Math.max(0, expectedStart - options.prePadMs);
    const winEnd = Math.min(totalDurationMs, expectedEnd + options.postPadMs);
    if (winEnd - winStart < MIN_WINDOW_MS) continue;

    const { audio, actualStartMs } = sliceMonoAudioWindow(mono16k, winStart, winEnd);
    try {
      const rawWords = aligner.align({
        audio,
        text: prep.romanizedText,
        language: prep.language,
        preRomanized: true,
        starFrequency: options.starFrequency ?? "edges",
      });
      const refined = mapAlignedWordsToLine(line, prep, rawWords, actualStartMs);
      if (!refined.fallback && refined.words.length > 0) {
        alignedLines[i] = refined;
      }
    } catch {
      // Keep original alignment or fallback if tight-window retry fails.
    }
  }
};

const expandLineSyllables = (
  line: AlignedLyricLine,
  prepared: PreparedAlignmentLine,
  options: {
    readonly splitLatinSyllablesForModel: boolean;
    readonly syllableShiftMs: number;
  },
): ReadonlyArray<AlignedLyricWord> => {
  if (line.fallback || line.words.length === 0) return line.words;

  const trimmed = line.text.trim();

  if (options.splitLatinSyllablesForModel) {
    // Syllables were already aligned directly by MMS; apply syllableShiftMs to interior syllables.
    if (options.syllableShiftMs === 0) return line.words;
    const out: AlignedLyricWord[] = [];
    // Group syllables back by word boundaries (isWordStart) to clamp within each word's span.
    let wordStartIdx = 0;
    while (wordStartIdx < line.words.length) {
      let nextWordIdx = wordStartIdx + 1;
      while (
        nextWordIdx < line.words.length &&
        prepared.words[nextWordIdx]?.isWordStart === false
      ) {
        nextWordIdx += 1;
      }
      const low = line.words[wordStartIdx]!.startMs;
      const high =
        nextWordIdx < line.words.length
          ? line.words[nextWordIdx]!.startMs
          : Math.max(low, line.endMs);
      for (let i = wordStartIdx; i < nextWordIdx; i += 1) {
        const w = line.words[i]!;
        if (i === wordStartIdx) {
          out.push(w);
        } else {
          const shifted = Math.min(high, Math.max(low, w.startMs + options.syllableShiftMs));
          out.push({ ...w, startMs: shifted, endMs: Math.max(shifted, w.endMs) });
        }
      }
      wordStartIdx = nextWordIdx;
    }
    return out;
  }

  // Model aligned whole words; split Latin words into syllables proportionally within [startMs, endMs].
  const out: AlignedLyricWord[] = [];
  for (let i = 0; i < line.words.length; i += 1) {
    const word = line.words[i]!;
    const offset = word.offset;
    const endOffset = word.endOffset;
    if (offset === undefined || endOffset === undefined) {
      out.push(word);
      continue;
    }
    const spans = splitUnitIntoSyllables(trimmed, offset, endOffset);
    if (spans.length <= 1) {
      out.push(word);
      continue;
    }
    const nextWordStart =
      i + 1 < line.words.length ? line.words[i + 1]!.startMs : Math.max(word.endMs, line.endMs);
    const spanEndMs = Math.max(word.startMs, Math.min(nextWordStart, word.endMs));
    const totalChars = Math.max(1, endOffset - offset);
    let charCursor = 0;
    for (let s = 0; s < spans.length; s += 1) {
      const span = spans[s]!;
      const len = Math.max(1, span.end - span.offset);
      const frac = charCursor / totalChars;
      charCursor += len;
      const rawStart = Math.round(word.startMs + (spanEndMs - word.startMs) * frac);
      const startMs =
        s === 0
          ? word.startMs
          : Math.min(nextWordStart, Math.max(word.startMs, rawStart + options.syllableShiftMs));
      const nextFrac = Math.min(1, charCursor / totalChars);
      const endMs = Math.max(
        startMs,
        Math.round(word.startMs + (spanEndMs - word.startMs) * nextFrac),
      );
      out.push({
        text: span.text,
        startMs,
        endMs,
        offset: span.offset,
        endOffset: span.end,
        ...(word.confidence !== undefined ? { confidence: word.confidence } : {}),
      });
    }
  }
  return out;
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
    weightType?: string,
  ): AudioCppAlignerSession => {
    const key = `${modelPath}|${backend}|${threads}|${weightType ?? ""}`;
    if (loaded.aligner && loaded.alignerKey === key) return loaded.aligner;
    loaded.aligner?.dispose();
    const sessionOptions: Record<string, string> = {
      "mms_forced_aligner.max_alignment_cells": String(MMS_MAX_ALIGNMENT_CELLS),
      "mms_forced_aligner.max_target_tokens": String(MMS_MAX_TARGET_TOKENS),
    };
    if (weightType !== undefined && weightType.length > 0) {
      sessionOptions["mms_forced_aligner.weight_type"] = weightType;
    }
    loaded.aligner = loaded.library.loadAligner(modelPath, {
      backend,
      threads,
      sessionOptions,
    });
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

  const decodeTrackAudio = async (options: {
    readonly loaded: LoadedState;
    readonly audioPath: string;
    readonly separateVocals: boolean;
    readonly htdemucsModelPath?: string;
    readonly backend: string;
    readonly threads: number;
  }): Promise<{
    readonly mono16k: PcmAudio;
    readonly usedVocals: boolean;
    readonly separatorBackend?: string;
  }> => {
    if (options.separateVocals && options.htdemucsModelPath !== undefined) {
      const separator = ensureSeparator(
        options.loaded,
        options.htdemucsModelPath,
        options.backend,
        options.threads,
      );
      const stereo44k = await decodeAudio(options.audioPath, {
        sampleRate: HTDEMUCS_SAMPLE_RATE,
        channels: 2,
      });
      const mono16k = separator.separateVocalsMono
        ? separator.separateVocalsMono(stereo44k, MMS_SAMPLE_RATE)
        : resampleMonoLinear(separator.separateVocals(stereo44k), MMS_SAMPLE_RATE);
      return { mono16k, usedVocals: true, separatorBackend: separator.backend };
    }
    const mono16k = await decodeAudio(options.audioPath, {
      sampleRate: MMS_SAMPLE_RATE,
      channels: 1,
    });
    return { mono16k, usedVocals: false };
  };

  const handleAlignTrack = async (req: WorkerAlignTrackRequest): Promise<WorkerResponse> => {
    const startedAt = Date.now();
    const loaded = ensureLibrary(req.libraryPath);
    const resolvedWeightType =
      req.weightType ?? (req.mmsModelPath.toLowerCase().includes("f16") ? "f16" : undefined);
    const aligner = ensureAligner(
      loaded,
      req.mmsModelPath,
      req.backend,
      req.threads,
      resolvedWeightType,
    );

    const { mono16k, usedVocals, separatorBackend } = await decodeTrackAudio({
      loaded,
      audioPath: req.audioPath,
      separateVocals: req.separateVocals ?? false,
      ...(req.htdemucsModelPath !== undefined ? { htdemucsModelPath: req.htdemucsModelPath } : {}),
      backend: req.backend,
      threads: req.threads,
    });

    const splitLatinSyllablesForModel = req.splitLatinSyllablesForModel ?? false;
    const preparedDoc = prepareAlignmentDocument(req.lines, {
      splitLatinSyllables: splitLatinSyllablesForModel,
    });
    const script = preparedDoc.script;
    const alignmentMode = req.alignmentMode ?? "windowed";
    const windowPrePadMs = req.windowPadBeforeMs ?? DEFAULT_WINDOW_PRE_PAD_MS;
    const windowPostPadMs = req.windowPadAfterMs ?? DEFAULT_WINDOW_POST_PAD_MS;
    const windowedStarFrequency = req.starFrequency ?? defaultWindowStarFrequency(script);

    let rawAlignedLines: Array<AlignedLyricLine>;
    let songOffset: OffsetSummary | undefined;

    if (alignmentMode === "whole") {
      const whole = alignLinesWholeOrChunked(
        aligner,
        mono16k,
        req.lines,
        preparedDoc.lines,
        preparedDoc.language,
      );
      rawAlignedLines = whole.rawAlignedLines;
      songOffset = whole.songOffset;
      const refineOutliers = req.refineOutliers ?? true;
      if (refineOutliers) {
        const shiftMs =
          songOffset !== undefined &&
          !(script === "latin" && songOffset.p90Ms - songOffset.p10Ms >= 1_000)
            ? songOffset.offsetMs
            : 0;
        refineOutlierLines(
          aligner,
          mono16k,
          req.lines,
          preparedDoc.lines,
          rawAlignedLines,
          shiftMs,
          {
            thresholdMs: req.outlierThresholdMs ?? DEFAULT_OUTLIER_THRESHOLD_MS,
            prePadMs: req.windowPadBeforeMs ?? DEFAULT_REFINE_PRE_PAD_MS,
            postPadMs: req.windowPadAfterMs ?? DEFAULT_REFINE_POST_PAD_MS,
            starFrequency: windowedStarFrequency,
          },
        );
      }
    } else if (alignmentMode === "whole-then-windowed") {
      const whole = alignLinesWholeOrChunked(
        aligner,
        mono16k,
        req.lines,
        preparedDoc.lines,
        preparedDoc.language,
      );
      songOffset = whole.songOffset;
      const initialShift = songOffset?.offsetMs ?? 0;
      let best = alignLinesWindowed(
        aligner,
        mono16k,
        req.lines,
        preparedDoc.lines,
        initialShift,
        windowPrePadMs,
        windowPostPadMs,
        windowedStarFrequency,
      );
      if (
        best.lineOffset !== undefined &&
        Math.abs(best.lineOffset.offsetMs - initialShift) >= 40
      ) {
        best = alignLinesWindowed(
          aligner,
          mono16k,
          req.lines,
          preparedDoc.lines,
          best.lineOffset.offsetMs,
          windowPrePadMs,
          windowPostPadMs,
          windowedStarFrequency,
        );
      }
      if (
        script === "latin" &&
        songOffset !== undefined &&
        songOffset.p90Ms - songOffset.p10Ms >= 1_000
      ) {
        let alt = alignLinesWindowed(
          aligner,
          mono16k,
          req.lines,
          preparedDoc.lines,
          0,
          windowPrePadMs,
          windowPostPadMs,
          windowedStarFrequency,
        );
        if (alt.lineOffset !== undefined && Math.abs(alt.lineOffset.offsetMs) >= 40) {
          alt = alignLinesWindowed(
            aligner,
            mono16k,
            req.lines,
            preparedDoc.lines,
            alt.lineOffset.offsetMs,
            windowPrePadMs,
            windowPostPadMs,
            windowedStarFrequency,
          );
        }
        if (alt.medianConfidence + 0.05 >= best.medianConfidence) {
          best = alt;
        }
      }
      rawAlignedLines = best.rawAlignedLines;
    } else {
      // Fast per-line LRC-windowed pass first using starFrequency="edges" (prevents
      // unpenalized mid-line <star> drift). Escalates to whole-song offset discovery
      // when fallback rate is high, line clock is shifted/spread, or acoustic confidence drops.
      const pass1 = alignLinesWindowed(
        aligner,
        mono16k,
        req.lines,
        preparedDoc.lines,
        0,
        windowPrePadMs,
        windowPostPadMs,
        windowedStarFrequency,
      );
      const fallbackRatio =
        pass1.alignableCount > 0 ? pass1.fallbackCount / pass1.alignableCount : 0;
      const pass1Offset = pass1.lineOffset;
      const pass1Centered =
        fallbackRatio <= 0.2 && pass1Offset !== undefined && Math.abs(pass1Offset.offsetMs) < 220;
      const needsWholeSongOffset =
        !pass1Centered ||
        (script !== "latin" && pass1Offset.p90Ms - pass1Offset.p10Ms >= 1_000) ||
        (pass1.alignableCount > 0 && pass1.medianConfidence < PASS1_LOW_CONFIDENCE_THRESHOLD);

      if (needsWholeSongOffset) {
        const whole = alignLinesWholeOrChunked(
          aligner,
          mono16k,
          req.lines,
          preparedDoc.lines,
          preparedDoc.language,
        );
        songOffset = whole.songOffset;
        const targetShift = songOffset?.offsetMs ?? 0;
        let shifted = alignLinesWindowed(
          aligner,
          mono16k,
          req.lines,
          preparedDoc.lines,
          targetShift,
          windowPrePadMs,
          windowPostPadMs,
          windowedStarFrequency,
        );
        if (
          shifted.lineOffset !== undefined &&
          Math.abs(shifted.lineOffset.offsetMs - targetShift) >= 40
        ) {
          shifted = alignLinesWindowed(
            aligner,
            mono16k,
            req.lines,
            preparedDoc.lines,
            shifted.lineOffset.offsetMs,
            windowPrePadMs,
            windowPostPadMs,
            windowedStarFrequency,
          );
        }
        const confidenceMargin = pass1Centered
          ? SHIFTED_CONFIDENCE_MARGIN_CENTERED
          : SHIFTED_CONFIDENCE_MARGIN_OFFSET;
        if (pass1.medianConfidence + confidenceMargin >= shifted.medianConfidence) {
          rawAlignedLines = pass1.rawAlignedLines;
          if (pass1Offset !== undefined && Math.abs(pass1Offset.offsetMs) >= 40) {
            tightenBoundaryLines(
              aligner,
              mono16k,
              req.lines,
              preparedDoc.lines,
              rawAlignedLines,
              pass1Offset.offsetMs,
              windowPrePadMs,
              windowPostPadMs,
              windowedStarFrequency,
            );
          }
        } else {
          rawAlignedLines = shifted.rawAlignedLines;
        }
      } else {
        rawAlignedLines = pass1.rawAlignedLines;
        if (Math.abs(pass1Offset.offsetMs) >= 40) {
          tightenBoundaryLines(
            aligner,
            mono16k,
            req.lines,
            preparedDoc.lines,
            rawAlignedLines,
            pass1Offset.offsetMs,
            windowPrePadMs,
            windowPostPadMs,
            windowedStarFrequency,
          );
        }
      }
    }

    // Recompute local first-word offset after optional outlier refinement.
    const localDeltas: number[] = [];
    for (let i = 0; i < req.lines.length; i += 1) {
      const aligned = rawAlignedLines[i]!;
      if (!aligned.fallback && aligned.words.length > 0) {
        localDeltas.push(aligned.words[0]!.startMs - req.lines[i]!.startMs);
      }
    }
    const lineOffset = summarizeOffset(localDeltas);

    const frame = req.frame ?? "audio";
    const audioBiasMs = req.audioBiasMs ?? DEFAULT_AUDIO_BIAS_MS;
    const laterShiftMs =
      req.laterShiftMs ?? (script === "latin" ? DEFAULT_LATIN_LATER_SHIFT_MS : 0);
    const emitSyllables = req.syllables ?? true;
    const syllableShiftMs =
      req.syllableShiftMs ?? (script === "latin" ? DEFAULT_LATIN_SYLLABLE_SHIFT_MS : 0);

    const lineShiftMs =
      frame === "audio" ? (lineOffset?.offsetMs ?? songOffset?.offsetMs ?? 0) - audioBiasMs : 0;
    const backShiftMs =
      frame === "lyrics" ? (lineOffset?.offsetMs ?? songOffset?.offsetMs ?? 0) : 0;
    const audioClock: AudioClockHeader | undefined =
      frame === "audio" ? { source: timingKey(req.lines), shiftMs: lineShiftMs } : undefined;

    const finalLines: AlignedLyricLine[] = [];
    const renderedLines: RenderedAlignedLine[] = [];
    let alignedLineCount = 0;

    for (let i = 0; i < req.lines.length; i += 1) {
      const srcLine = req.lines[i]!;
      const prep = preparedDoc.lines[i]!;
      const raw = rawAlignedLines[i]!;

      const shiftedLineStart =
        frame === "audio" ? Math.max(0, srcLine.startMs + lineShiftMs) : srcLine.startMs;
      const shiftedLineEnd =
        frame === "audio" ? Math.max(shiftedLineStart, srcLine.endMs + lineShiftMs) : srcLine.endMs;

      if (raw.fallback || raw.words.length === 0) {
        finalLines.push({
          startMs: shiftedLineStart,
          endMs: shiftedLineEnd,
          text: srcLine.text,
          words: [],
          fallback: true,
        });
        renderedLines.push({
          startMs: shiftedLineStart,
          endMs: shiftedLineEnd,
          text: srcLine.text,
          units: [],
          fallback: true,
        });
        continue;
      }

      alignedLineCount += 1;

      // Apply laterShiftMs to words after the first word of a line, then clock bias/shift.
      const firstWordEndOffset = raw.words[0]!.endOffset ?? raw.words[0]!.text.length;
      const adjustedWords: AlignedLyricWord[] = [];
      for (let wordIdx = 0; wordIdx < raw.words.length; wordIdx += 1) {
        const w = raw.words[wordIdx]!;
        const isLaterWord =
          wordIdx > 0 && (w.offset === undefined ? true : w.offset >= firstWordEndOffset);
        const laterAdd = isLaterWord ? laterShiftMs : 0;
        const delta = frame === "audio" ? laterAdd - audioBiasMs : laterAdd - backShiftMs;
        const startMs = Math.max(0, w.startMs + delta);
        const endMs = Math.max(startMs, w.endMs + delta);
        adjustedWords.push({
          text: w.text,
          startMs,
          endMs,
          ...(w.offset !== undefined ? { offset: w.offset } : {}),
          ...(w.endOffset !== undefined ? { endOffset: w.endOffset } : {}),
          ...(w.confidence !== undefined ? { confidence: w.confidence } : {}),
        });
      }

      // Compute word-based closing cue BEFORE splitting Latin words into syllables.
      const wordStarts = adjustedWords
        .filter((_, idx) => !splitLatinSyllablesForModel || prep.words[idx]?.isWordStart !== false)
        .map((w) => w.startMs);
      const firstWordStart = wordStarts[0] ?? adjustedWords[0]!.startMs;
      const lastWordStart =
        wordStarts[wordStarts.length - 1] ?? adjustedWords[adjustedWords.length - 1]!.startMs;
      const meanWordGap =
        wordStarts.length > 1 ? (lastWordStart - firstWordStart) / (wordStarts.length - 1) : 400;

      const baseLine: AlignedLyricLine = {
        startMs: shiftedLineStart,
        endMs: shiftedLineEnd,
        text: srcLine.text,
        words: adjustedWords,
        fallback: false,
      };

      const finalWords =
        emitSyllables && script === "latin"
          ? expandLineSyllables(baseLine, prep, {
              splitLatinSyllablesForModel,
              syllableShiftMs,
            })
          : adjustedWords;

      const maxOnset = finalWords.reduce((max, w) => Math.max(max, w.startMs), 0);
      const closeMs = Math.min(
        shiftedLineEnd,
        lastWordStart + Math.max(400, Math.round(1.5 * meanWordGap)),
      );
      const cueEndMs = Math.max(maxOnset + 20, closeMs);

      finalLines.push({
        startMs: shiftedLineStart,
        endMs: shiftedLineEnd,
        text: srcLine.text,
        words: finalWords,
        fallback: false,
        cueEndMs,
      });

      const trimmedText = srcLine.text.trim();
      renderedLines.push({
        startMs: shiftedLineStart,
        endMs: shiftedLineEnd,
        text: trimmedText,
        units: finalWords
          .filter((w) => typeof w.offset === "number" && typeof w.endOffset === "number")
          .map((w) => ({
            offset: w.offset!,
            end: w.endOffset!,
            startMs: w.startMs,
          })),
        fallback: false,
        cueEndMs,
      });
    }

    const engineVersion = req.engineVersion ?? ALIGNMENT_ENGINE_VERSION;
    const key = lyricsKey(req.lines);
    const elrc = renderMusicAlignElrc(renderedLines, {
      version: engineVersion,
      key,
      ...(audioClock !== undefined ? { audioClock } : {}),
    });

    return {
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: req.requestId,
      type: "aligned",
      elrc,
      lines: finalLines,
      timingSource: "aligned",
      engineVersion,
      lyricsKey: key,
      ...(audioClock !== undefined ? { audioClock } : {}),
      ...(songOffset !== undefined ? { songOffset } : {}),
      ...(lineOffset !== undefined ? { lineOffset } : {}),
      alignerBackend: aligner.backend,
      ...(separatorBackend !== undefined ? { separatorBackend } : {}),
      usedVocals,
      alignedLineCount,
      totalLineCount: req.lines.length,
      elapsedMs: Date.now() - startedAt,
    };
  };

  const handleMeasureOffset = async (req: WorkerMeasureOffsetRequest): Promise<WorkerResponse> => {
    const startedAt = Date.now();
    const loaded = ensureLibrary(req.libraryPath);
    const resolvedWeightType =
      req.weightType ?? (req.mmsModelPath.toLowerCase().includes("f16") ? "f16" : undefined);
    const aligner = ensureAligner(
      loaded,
      req.mmsModelPath,
      req.backend,
      req.threads,
      resolvedWeightType,
    );

    const { mono16k, usedVocals, separatorBackend } = await decodeTrackAudio({
      loaded,
      audioPath: req.audioPath,
      separateVocals: req.separateVocals ?? false,
      ...(req.htdemucsModelPath !== undefined ? { htdemucsModelPath: req.htdemucsModelPath } : {}),
      backend: req.backend,
      threads: req.threads,
    });

    const plainLines: ReadonlyArray<SyncedLyricLine> = req.lines.map(
      ({ startMs, endMs, text }) => ({
        startMs,
        endMs,
        text,
      }),
    );
    const preparedDoc = prepareAlignmentDocument(plainLines, { splitLatinSyllables: false });
    const { songOffset } = alignLinesWholeOrChunked(
      aligner,
      mono16k,
      plainLines,
      preparedDoc.lines,
      preparedDoc.language,
    );

    const initialShift = songOffset?.offsetMs ?? 0;
    const measureStarFrequency = defaultWindowStarFrequency(preparedDoc.script);
    let windowed = alignLinesWindowed(
      aligner,
      mono16k,
      plainLines,
      preparedDoc.lines,
      initialShift,
      DEFAULT_WINDOW_PRE_PAD_MS,
      DEFAULT_WINDOW_POST_PAD_MS,
      measureStarFrequency,
    );
    if (
      windowed.lineOffset !== undefined &&
      Math.abs(windowed.lineOffset.offsetMs - initialShift) >= 40
    ) {
      windowed = alignLinesWindowed(
        aligner,
        mono16k,
        plainLines,
        preparedDoc.lines,
        windowed.lineOffset.offsetMs,
        DEFAULT_WINDOW_PRE_PAD_MS,
        DEFAULT_WINDOW_POST_PAD_MS,
        measureStarFrequency,
      );
    }
    const rawAlignedLines = windowed.rawAlignedLines;

    const audioBiasMs = req.audioBiasMs ?? DEFAULT_AUDIO_BIAS_MS;
    const deltas: number[] = [];

    for (let i = 0; i < req.lines.length; i += 1) {
      const refLine = req.lines[i]!;
      const got = rawAlignedLines[i]!;
      if (got.fallback || got.words.length === 0) continue;

      if (refLine.cues.length > 0) {
        for (const cue of refLine.cues) {
          const match = got.words.find(
            (w) =>
              w.offset !== undefined &&
              w.endOffset !== undefined &&
              cue.offset >= w.offset &&
              cue.offset < w.endOffset,
          );
          if (match !== undefined) {
            deltas.push(Math.max(0, match.startMs - audioBiasMs) - cue.startMs);
          }
        }
      } else {
        deltas.push(Math.max(0, got.words[0]!.startMs - audioBiasMs) - refLine.startMs);
      }
    }

    const offset = summarizeOffset(deltas);

    return {
      version: ALIGNMENT_WORKER_PROTOCOL_VERSION,
      requestId: req.requestId,
      type: "offset",
      ...(offset !== undefined ? { offset } : {}),
      alignerBackend: aligner.backend,
      ...(separatorBackend !== undefined ? { separatorBackend } : {}),
      usedVocals,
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
      case "measureOffset":
        return { shouldExit: false, response: await handleMeasureOffset(req) };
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

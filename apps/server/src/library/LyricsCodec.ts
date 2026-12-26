// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off -- Compact delta-tuple + raw-deflate codec for lyrics_cache BLOB storage.
import * as NodeZlib from "node:zlib";

import {
  type LyricLine,
  type LyricsDocument,
  type LyricsFormat,
  type LyricsTimingSource,
  type LyricVoice,
  type LyricWord,
  type LyricWordPart,
  TrackId,
} from "@grace/contracts";

const CODEC_VERSION = 1;
const VOICE_TO_CODE: Readonly<Record<LyricVoice, number>> = {
  lead: 0,
  duet: 1,
  background: 2,
};
const CODE_TO_VOICE: ReadonlyArray<LyricVoice> = ["lead", "duet", "background"];

type EncodedPart = readonly [deltaStartMs: number, durationMs: number, text: string];
type EncodedWord = readonly [
  deltaStartMs: number,
  durationMs: number,
  text: string,
  flags: number,
  romanization?: string | null,
  parts?: ReadonlyArray<EncodedPart>,
];
type EncodedLine = readonly [
  startMs: number,
  durationMs: number,
  text: string,
  voiceCode: number,
  words: ReadonlyArray<EncodedWord>,
  romanization?: string | null,
  translation?: string | null,
];
type EncodedDoc = readonly [
  version: number,
  format: LyricsFormat,
  language: string | null,
  lines: ReadonlyArray<EncodedLine>,
  timingSource?: LyricsTimingSource | null,
];

export const encodeCompactLyricsBlob = (doc: LyricsDocument): Uint8Array => {
  const lines: Array<EncodedLine> = [];
  for (const line of doc.lines) {
    let prevWordStart = line.startMs;
    const words: Array<EncodedWord> = [];
    for (const word of line.words) {
      const delta = word.startMs - prevWordStart;
      const dur = word.endMs - word.startMs;
      prevWordStart = word.startMs;
      // bit 0: hasSpaceBefore, bit 1: spaceBefore value
      const flags = word.spaceBefore === undefined ? 0 : word.spaceBefore ? 3 : 1;
      const hasParts = word.parts !== undefined && word.parts.length > 0;
      const hasRom = word.romanization !== undefined;
      if (hasParts) {
        let prevPartStart = word.startMs;
        const parts: Array<EncodedPart> = [];
        for (const p of word.parts!) {
          parts.push([p.startMs - prevPartStart, p.endMs - p.startMs, p.text]);
          prevPartStart = p.startMs;
        }
        words.push([delta, dur, word.text, flags, word.romanization ?? null, parts]);
      } else if (hasRom) {
        words.push([delta, dur, word.text, flags, word.romanization!]);
      } else {
        words.push([delta, dur, word.text, flags]);
      }
    }
    const voiceCode = VOICE_TO_CODE[line.voice];
    const dur = line.endMs - line.startMs;
    if (line.translation !== undefined) {
      lines.push([
        line.startMs,
        dur,
        line.text,
        voiceCode,
        words,
        line.romanization ?? null,
        line.translation,
      ]);
    } else if (line.romanization !== undefined) {
      lines.push([line.startMs, dur, line.text, voiceCode, words, line.romanization]);
    } else {
      lines.push([line.startMs, dur, line.text, voiceCode, words]);
    }
  }
  const payload: EncodedDoc =
    doc.timingSource !== undefined
      ? [CODEC_VERSION, doc.format, doc.language ?? null, lines, doc.timingSource]
      : [CODEC_VERSION, doc.format, doc.language ?? null, lines];
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  const compressed = NodeZlib.deflateRawSync(raw, { level: 6 });
  return new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);
};

export const searchableLyricsText = (doc: LyricsDocument): string =>
  doc.lines
    .map((line) =>
      [line.text, line.romanization ?? "", line.translation ?? ""].filter(Boolean).join(" "),
    )
    .join("\n");

export const decodeCompactLyricsBlob = (trackId: TrackId, blob: Uint8Array): LyricsDocument => {
  const inflated = NodeZlib.inflateRawSync(blob);
  const parsed = JSON.parse(inflated.toString("utf8")) as EncodedDoc;
  if (!Array.isArray(parsed) || parsed[0] !== CODEC_VERSION) {
    throw new Error("Unsupported compact lyrics blob version");
  }
  const format = parsed[1];
  const language = parsed[2];
  const rawLines = parsed[3];
  const lines: Array<LyricLine> = [];
  for (const rawLine of rawLines) {
    const lineStart = rawLine[0];
    const lineEnd = lineStart + rawLine[1];
    const text = rawLine[2];
    const voiceCode = rawLine[3];
    const voice = CODE_TO_VOICE[voiceCode];
    if (voice === undefined) {
      throw new Error(`Invalid compact lyrics voice code: ${voiceCode}`);
    }
    const rawWords = rawLine[4];
    const lineRom = rawLine[5];
    const lineTrans = rawLine[6];

    let prevWordStart = lineStart;
    const words: Array<LyricWord> = [];
    for (const rawWord of rawWords) {
      const startMs = prevWordStart + rawWord[0];
      const endMs = startMs + rawWord[1];
      prevWordStart = startMs;
      const flags = rawWord[3];
      const hasSpaceBefore = (flags & 1) !== 0;
      const spaceBefore = (flags & 2) !== 0;
      const wordRom = rawWord[4];
      const rawParts = rawWord[5];

      let parts: Array<LyricWordPart> | undefined;
      if (rawParts !== undefined && rawParts.length > 0) {
        let prevPartStart = startMs;
        parts = [];
        for (const p of rawParts) {
          const pStart = prevPartStart + p[0];
          const pEnd = pStart + p[1];
          prevPartStart = pStart;
          parts.push({ startMs: pStart, endMs: pEnd, text: p[2] });
        }
      }

      words.push({
        startMs,
        endMs,
        text: rawWord[2],
        ...(hasSpaceBefore ? { spaceBefore } : {}),
        ...(parts !== undefined ? { parts } : {}),
        ...(typeof wordRom === "string" ? { romanization: wordRom } : {}),
      });
    }

    lines.push({
      startMs: lineStart,
      endMs: lineEnd,
      text,
      voice,
      words,
      ...(typeof lineRom === "string" ? { romanization: lineRom } : {}),
      ...(typeof lineTrans === "string" ? { translation: lineTrans } : {}),
    });
  }

  const rawTimingSource = parsed[4];
  const timingSource: LyricsTimingSource | undefined =
    rawTimingSource === "provider" || rawTimingSource === "aligned" ? rawTimingSource : undefined;

  return {
    trackId: TrackId.make(trackId),
    format,
    ...(typeof language === "string" && language.length > 0 ? { language } : {}),
    ...(timingSource !== undefined ? { timingSource } : {}),
    lines,
  };
};

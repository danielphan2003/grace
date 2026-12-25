import type { LyricsDocument, LyricLine, LyricWord } from "@grace/contracts";

export interface ActiveLyricPosition {
  readonly lineIndex: number;
  readonly wordIndex: number;
  readonly partIndex: number;
  readonly wordProgress: number;
}

const findLastStartingAtOrBefore = <T extends { readonly startMs: number }>(
  items: ReadonlyArray<T>,
  positionMs: number,
): number => {
  let low = 0;
  let high = items.length - 1;
  let match = -1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const item = items[mid];
    if (item !== undefined && item.startMs <= positionMs) {
      match = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return match;
};

const computeWordProgress = (word: LyricWord, positionMs: number): number => {
  const span = word.endMs - word.startMs;
  if (span <= 0) return positionMs >= word.startMs ? 1 : 0;
  const raw = (positionMs - word.startMs) / span;
  if (raw <= 0) return 0;
  if (raw >= 1) return 1;
  return raw;
};

const findActiveWord = (
  line: LyricLine,
  positionMs: number,
): { index: number; partIndex: number; progress: number } => {
  if (line.words.length === 0) return { index: -1, partIndex: -1, progress: 0 };
  const idx = findLastStartingAtOrBefore(line.words, positionMs);
  if (idx < 0) return { index: -1, partIndex: -1, progress: 0 };
  const word = line.words[idx];
  if (word === undefined) return { index: -1, partIndex: -1, progress: 0 };
  const partIndex =
    word.parts && word.parts.length > 0 ? findLastStartingAtOrBefore(word.parts, positionMs) : -1;
  return { index: idx, partIndex, progress: computeWordProgress(word, positionMs) };
};

export const findActiveLyricPosition = (
  doc: LyricsDocument,
  positionMs: number,
): ActiveLyricPosition => {
  const lastStartedIndex = findLastStartingAtOrBefore(doc.lines, positionMs);
  if (lastStartedIndex < 0) {
    return { lineIndex: -1, wordIndex: -1, partIndex: -1, wordProgress: 0 };
  }
  let lineIndex = lastStartedIndex;
  let line = doc.lines[lineIndex];
  if (line === undefined || positionMs > line.endMs) {
    lineIndex = -1;
    line = undefined;
    for (let idx = lastStartedIndex - 1; idx >= 0; idx -= 1) {
      const candidate = doc.lines[idx];
      if (
        candidate !== undefined &&
        positionMs >= candidate.startMs &&
        positionMs <= candidate.endMs
      ) {
        lineIndex = idx;
        line = candidate;
        break;
      }
    }
  }
  if (line === undefined || lineIndex < 0) {
    return { lineIndex: -1, wordIndex: -1, partIndex: -1, wordProgress: 0 };
  }
  const { index, partIndex, progress } = findActiveWord(line, positionMs);
  return { lineIndex, wordIndex: index, partIndex, wordProgress: progress };
};

const INSTRUMENTAL_PATTERNS: ReadonlyArray<RegExp> = [
  /\binstrumental\b/iu,
  /(?:^|[\s([{\-–/（【])inst\.?(?:$|[\s)\]}\-–/）】])/iu,
  /\boff[\s-]*vocal\b/iu,
  /\b(?:karaoke|minus\s+one|backing\s+track)\b/iu,
  /[([（【]\s*mr\s*[)\]）】]/iu,
  /オフボーカル|オフボ|カラオケ|伴奏|纯音乐|純音樂|无人声|無人聲/u,
];

export const isLikelyInstrumentalTrack = (track: {
  readonly title: string;
  readonly album?: string;
}): boolean => {
  const title = track.title.trim();
  if (title.length > 0 && INSTRUMENTAL_PATTERNS.some((pattern) => pattern.test(title))) {
    return true;
  }
  return false;
};

const CJK_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

export const buildInitialLyricsQuery = (track: {
  readonly title: string;
  readonly artist: string;
}): string => {
  let title = track.title
    .replace(
      /\s*[([](?:feat|ft|with|prod|official|explicit|clean|lyric|audio|video|mv|m\/v)[^)\]]*[)\]]/giu,
      "",
    )
    .trim();
  if (CJK_SCRIPT_RE.test(title)) {
    const bare = title.replace(/\s*[(（[]([^)）\]]+)[)）\]]\s*$/u, "").trim();
    if (bare.length > 0) title = bare;
  }
  const clean = title.length > 0 ? title : track.title.trim();
  const artist = track.artist.trim();
  return [artist, clean]
    .filter((part) => part.length > 0)
    .join(" ")
    .trim();
};

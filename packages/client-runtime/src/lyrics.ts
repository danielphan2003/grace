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

const lyricMaxEndCache = new WeakMap<LyricsDocument, number>();

const getLyricMaxEnd = (doc: LyricsDocument): number => {
  const cached = lyricMaxEndCache.get(doc);
  if (cached !== undefined) return cached;
  const lines = doc.lines;
  let maxEnd = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < lines.length; i += 1) {
    const endMs = lines[i]!.endMs;
    if (endMs > maxEnd) maxEnd = endMs;
  }
  lyricMaxEndCache.set(doc, maxEnd);
  return maxEnd;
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
    if (lastStartedIndex === doc.lines.length - 1 && positionMs > getLyricMaxEnd(doc)) {
      return { lineIndex: -1, wordIndex: -1, partIndex: -1, wordProgress: 0 };
    }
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

const normalizeLocaleTag = (locale: string): string =>
  locale.trim().replace(/_/gu, "-").toLowerCase();

interface LocaleCandidates {
  readonly normalized: string;
  readonly candidates: ReadonlyArray<string>;
}

const localeCandidatesCache = new Map<string, LocaleCandidates>();

const expandLocaleCandidates = (locale: string): LocaleCandidates => {
  const cached = localeCandidatesCache.get(locale);
  if (cached !== undefined) return cached;
  const normalized = normalizeLocaleTag(locale);
  const candidates: Array<string> = [];
  if (normalized.length > 0) {
    const parts = normalized.split("-").filter((part) => part.length > 0);
    candidates.push(normalized);
    const base = parts[0] ?? "";

    if (base === "zh") {
      const regionOrScript = parts[1];
      if (regionOrScript === "cn" || regionOrScript === "sg") {
        candidates.push("zh-hans");
      } else if (regionOrScript === "tw" || regionOrScript === "hk" || regionOrScript === "mo") {
        candidates.push("zh-hant");
      } else if (regionOrScript === "hans") {
        candidates.push("zh-cn");
      } else if (regionOrScript === "hant") {
        candidates.push("zh-tw");
      }
    }

    if (parts.length > 2) {
      candidates.push(`${parts[0]}-${parts[1]}`);
    }
    if (base.length > 0 && base !== normalized) {
      candidates.push(base);
    }
  }
  const entry: LocaleCandidates = { normalized, candidates };
  if (localeCandidatesCache.size < 256) localeCandidatesCache.set(locale, entry);
  return entry;
};

/**
 * Returns the listener's preferred BCP-47 locales from the browser or runtime Intl environment.
 */
export const getPreferredTranslationLocales = (): ReadonlyArray<string> => {
  const nav = (
    globalThis as {
      readonly navigator?: {
        readonly languages?: ReadonlyArray<string>;
        readonly language?: string;
      };
    }
  ).navigator;
  if (nav?.languages && nav.languages.length > 0) {
    const filtered = nav.languages.filter(
      (tag) => typeof tag === "string" && tag.trim().length > 0,
    );
    if (filtered.length > 0) return filtered;
  }
  if (typeof nav?.language === "string" && nav.language.trim().length > 0) {
    return [nav.language];
  }
  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    if (typeof intlLocale === "string" && intlLocale.trim().length > 0) {
      return [intlLocale];
    }
  } catch {
    // Fall back to English when Intl locale resolution is unavailable.
  }
  return ["en"];
};

interface NormalizedTranslations {
  readonly map: Map<string, string>;
  readonly active: boolean;
}

const normalizedTranslationsCache = new WeakMap<object, NormalizedTranslations>();

const getNormalizedTranslations = (
  translations: Record<string, string>,
): NormalizedTranslations => {
  const cached = normalizedTranslationsCache.get(translations);
  if (cached !== undefined) return cached;
  const entries = Object.entries(translations);
  const map = new Map<string, string>();
  for (const [rawKey, value] of entries) {
    if (value.length === 0) continue;
    const key = normalizeLocaleTag(rawKey);
    if (!map.has(key)) map.set(key, value);
  }
  const normalized: NormalizedTranslations = { map, active: entries.length > 0 };
  normalizedTranslationsCache.set(translations, normalized);
  return normalized;
};

/**
 * Resolves the lyric line's translation matching the listener's preferred locales.
 * Falls back to untagged translations (`und`) or legacy single-string `translation` when
 * language-keyed `translations` are absent.
 */
export const resolveLyricTranslation = (
  line: Pick<LyricLine, "translation" | "translations">,
  preferredLocales?: ReadonlyArray<string>,
): string | undefined => {
  const map = line.translations;
  if (map !== undefined) {
    const normalized = getNormalizedTranslations(map);
    if (normalized.active) {
      const locales =
        preferredLocales !== undefined && preferredLocales.length > 0
          ? preferredLocales
          : getPreferredTranslationLocales();

      for (const locale of locales) {
        const entry = expandLocaleCandidates(locale);
        for (const candidate of entry.candidates) {
          const direct = normalized.map.get(candidate);
          if (direct !== undefined) return direct;
        }
        const base = entry.normalized.split("-")[0] ?? "";
        if (base.length > 0) {
          for (const [key, value] of normalized.map) {
            if (key === base || key.startsWith(`${base}-`)) return value;
          }
        }
      }
      return normalized.map.get("und");
    }
  }
  return line.translation;
};

import {
  LyricLine,
  LyricsDocument,
  type LyricsFormat,
  type LyricsTimingSource,
  type LyricVoice,
  type LyricWord,
  type LyricWordPart,
  type TrackId,
} from "@grace/contracts";
import {
  isJapaneseKanjiRomanizerAvailable,
  isJapaneseLyricDocument,
  romanizeLyricLines,
} from "./Romanizer.ts";

export interface LyricsParseOptions {
  readonly title?: string;
  readonly artist?: string;
  readonly artists?: ReadonlyArray<string>;
}

interface TimedToken {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly spaceBefore: boolean;
  readonly romanization?: string;
}

const decodeXmlEntities = (raw: string): string =>
  raw
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

const parseTimestampMs = (raw: string): number | undefined => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;

  if (trimmed.endsWith("ms")) {
    const ms = Number.parseFloat(trimmed.slice(0, -2));
    return Number.isFinite(ms) ? Math.round(ms) : undefined;
  }
  if (trimmed.endsWith("s")) {
    const secs = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(secs) ? Math.round(secs * 1_000) : undefined;
  }

  const parts = trimmed.split(":");
  if (parts.length === 2) {
    const minutes = Number.parseInt(parts[0] ?? "", 10);
    const seconds = Number.parseFloat(parts[1] ?? "");
    if (Number.isFinite(minutes) && Number.isFinite(seconds)) {
      return Math.round((minutes * 60 + seconds) * 1_000);
    }
  } else if (parts.length === 3) {
    const hours = Number.parseInt(parts[0] ?? "", 10);
    const minutes = Number.parseInt(parts[1] ?? "", 10);
    const seconds = Number.parseFloat(parts[2] ?? "");
    if (Number.isFinite(hours) && Number.isFinite(minutes) && Number.isFinite(seconds)) {
      return Math.round((hours * 3_600 + minutes * 60 + seconds) * 1_000);
    }
  }

  const plainSeconds = Number.parseFloat(trimmed);
  return Number.isFinite(plainSeconds) ? Math.round(plainSeconds * 1_000) : undefined;
};

const isJsWhitespace = (code: number): boolean => {
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true;
  if (code < 0xa0) return false;
  return (
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
};

export const readXmlAttr = (attrs: string, name: string): string | undefined => {
  const nameLen = name.length;
  let searchFrom = 0;
  while (searchFrom <= attrs.length - nameLen) {
    const idx = attrs.indexOf(name, searchFrom);
    if (idx === -1) return undefined;
    if (idx === 0 || isJsWhitespace(attrs.charCodeAt(idx - 1))) {
      let cursor = idx + nameLen;
      while (cursor < attrs.length && isJsWhitespace(attrs.charCodeAt(cursor))) {
        cursor += 1;
      }
      if (cursor < attrs.length && attrs.charCodeAt(cursor) === 0x3d /* = */) {
        cursor += 1;
        while (cursor < attrs.length && isJsWhitespace(attrs.charCodeAt(cursor))) {
          cursor += 1;
        }
        if (cursor < attrs.length && attrs.charCodeAt(cursor) === 0x22 /* " */) {
          const valueStart = cursor + 1;
          const valueEnd = attrs.indexOf('"', valueStart);
          if (valueEnd === -1) return undefined;
          const raw = attrs.slice(valueStart, valueEnd);
          return raw.includes("&") ? decodeXmlEntities(raw) : raw;
        }
      }
    }
    searchFrom = idx + 1;
  }
  return undefined;
};

const stripTags = (xml: string): string => decodeXmlEntities(xml.replace(/<[^>]+>/gu, ""));

const isRomanizationLang = (lang: string | undefined): boolean =>
  lang !== undefined && /(?:^|-)latn(?:$|-)/iu.test(lang.trim());

const isRomanizationType = (type: string | undefined): boolean => {
  if (type === undefined) return false;
  const normalized = type.trim().toLowerCase();
  return normalized === "pronunciation" || normalized === "transliteration";
};

const normalizeTranslationLangKey = (lang: string | undefined): string => {
  const trimmed = lang?.trim().replace(/_/gu, "-").toLowerCase() ?? "";
  return trimmed.length > 0 ? trimmed : "und";
};

const isEnglishLang = (lang: string | undefined): boolean =>
  lang !== undefined && /^en(?:$|-)/iu.test(lang.trim());

const selectLegacyTranslation = (
  translations: Readonly<Record<string, string>> | undefined,
): string | undefined => {
  if (translations === undefined) return undefined;
  if (translations.en !== undefined) return translations.en;
  for (const [lang, value] of Object.entries(translations)) {
    if (isEnglishLang(lang)) return value;
  }
  return translations.und;
};

const parseItunesAuxData = (
  xml: string,
): {
  readonly translationsByKey: Map<string, Record<string, string>>;
  readonly transliterations: Map<string, string>;
} => {
  const translationsByKey = new Map<string, Record<string, string>>();
  const transliterations = new Map<string, string>();
  const fallbackRomanizations = new Map<string, string>();

  const blockPattern =
    /<(?:[a-z0-9_-]+:)?(translation|transliteration)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?\1>)/giu;
  const textPattern =
    /<(?:[a-z0-9_-]+:)?text\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?text>)/giu;

  for (const block of xml.matchAll(blockPattern)) {
    const body = block[3];
    if (body === undefined) continue;
    const tagKind = (block[1] ?? "").toLowerCase();
    const blockAttrs = block[2] ?? "";
    const lang = readXmlAttr(blockAttrs, "xml:lang") ?? readXmlAttr(blockAttrs, "lang");
    const type = readXmlAttr(blockAttrs, "type");

    const isTransliterationTag = tagKind === "transliteration";
    const isRomanization =
      isTransliterationTag || isRomanizationLang(lang) || isRomanizationType(type);
    const romanTarget = isTransliterationTag ? transliterations : fallbackRomanizations;
    const langKey = normalizeTranslationLangKey(lang);

    for (const item of body.matchAll(textPattern)) {
      const textBody = item[2];
      if (textBody === undefined) continue;
      const attrs = item[1] ?? "";
      const key = readXmlAttr(attrs, "for");
      if (key === undefined) continue;
      const value = normalizeTokenText(stripTags(textBody));
      if (value.length === 0) continue;

      if (isRomanization) {
        if (!romanTarget.has(key)) romanTarget.set(key, value);
      } else {
        let map = translationsByKey.get(key);
        if (map === undefined) {
          map = {};
          translationsByKey.set(key, map);
        }
        if (map[langKey] === undefined) {
          map[langKey] = value;
        }
      }
    }
  }

  for (const [key, value] of fallbackRomanizations) {
    if (!transliterations.has(key)) transliterations.set(key, value);
  }

  return { translationsByKey, transliterations };
};

const resolveVoice = (attrs: string): LyricVoice => {
  const role = readXmlAttr(attrs, "ttm:role");
  if (role === "x-bg") return "background";
  const agent = readXmlAttr(attrs, "ttm:agent");
  if (agent === "v2") return "duet";
  return "lead";
};

const normalizeTokenText = (raw: string): string => raw.replace(/\s+/gu, " ").trim();
const CJK_TOKEN = /^[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+$/u;
const HAS_LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
const isCjkToken = (text: string): boolean => CJK_TOKEN.test(text);
const isPunctuationOnly = (text: string): boolean => !HAS_LETTER_OR_NUMBER.test(text);
const isOpeningBracket = (text: string): boolean =>
  [...text].every((char) => "([{'\"（［【〔〈《「『“‘".includes(char));
const isJoinablePunctuation = (text: string): boolean => /^[.'’‘‐‑–\-_/&]+$/u.test(text);
const isBreakAfterPunctuation = (text: string): boolean =>
  isPunctuationOnly(text) && !isJoinablePunctuation(text);

const tokensToText = (tokens: ReadonlyArray<TimedToken>): string =>
  tokens.map((token, index) => (index > 0 && token.spaceBefore ? " " : "") + token.text).join("");

const groupTokens = (input: ReadonlyArray<TimedToken>): Array<Array<TimedToken>> => {
  const groups: Array<Array<TimedToken>> = [];
  for (const raw of input) {
    const text = normalizeTokenText(raw.text);
    if (text.length === 0) continue;
    let token: TimedToken = { ...raw, text };
    const previousGroup = groups[groups.length - 1];
    const previousToken = previousGroup?.[previousGroup.length - 1];
    let joinPrevious = false;
    if (previousGroup !== undefined && previousToken !== undefined && !token.spaceBefore) {
      const previousCjk = isCjkToken(previousToken.text);
      const currentCjk = isCjkToken(token.text);
      const previousOpening = isOpeningBracket(previousToken.text);
      const currentOpening = isOpeningBracket(token.text);
      const previousBreak = isBreakAfterPunctuation(previousToken.text);
      if (previousCjk && currentCjk) {
        joinPrevious = false;
      } else if (previousCjk) {
        joinPrevious = isPunctuationOnly(token.text);
      } else if (currentCjk) {
        joinPrevious = previousGroup.every((item) => isPunctuationOnly(item.text));
      } else if (previousOpening) {
        joinPrevious = previousGroup.every((item) => isPunctuationOnly(item.text));
      } else if (previousBreak) {
        joinPrevious = false;
        if (!currentCjk) token = { ...token, spaceBefore: true };
      } else if (currentOpening) {
        joinPrevious = previousGroup.every((item) => isPunctuationOnly(item.text));
      } else {
        joinPrevious = true;
      }
    }
    if (joinPrevious) previousGroup!.push(token);
    else groups.push([token]);
  }

  const merged: Array<Array<TimedToken>> = [];
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index]!;
    const groupText = group.map((token) => token.text).join("");
    if (isPunctuationOnly(groupText)) {
      const next = groups[index + 1];
      if (isOpeningBracket(groupText) && next !== undefined) {
        next.unshift(...group);
        continue;
      }
      if (merged.length > 0) {
        merged[merged.length - 1]!.push(...group);
        continue;
      }
      if (next !== undefined) {
        next.unshift(...group);
        continue;
      }
    }
    merged.push(group);
  }
  return merged;
};

const wordFromTokens = (
  tokens: ReadonlyArray<TimedToken>,
  lineStartMs: number,
  lineEndMs: number,
): LyricWord => {
  const first = tokens[0]!;
  const last = tokens[tokens.length - 1]!;
  const startMs = first.startMs;
  const endMs = last.endMs >= startMs ? last.endMs : Math.max(lineEndMs, startMs);
  const text = tokensToText(tokens);
  const romanizations = tokens
    .map((token) => token.romanization)
    .filter((value): value is string => value !== undefined && value.length > 0);
  const canSplit = tokens.every(
    (token) => !isCjkToken(token.text) && !isPunctuationOnly(token.text),
  );
  const parts: Array<LyricWordPart> | undefined =
    tokens.length > 1 && canSplit
      ? tokens.map((token) => ({
          startMs: token.startMs,
          endMs: Math.max(token.endMs, token.startMs),
          text: token.text,
        }))
      : undefined;
  return {
    startMs,
    endMs,
    text,
    spaceBefore: first.spaceBefore,
    ...(parts !== undefined ? { parts } : {}),
    ...(romanizations.length > 0 ? { romanization: romanizations.join("") } : {}),
  };
};

const buildLine = (
  tokens: ReadonlyArray<TimedToken>,
  lineStartMs: number,
  lineEndMs: number,
): { readonly text: string; readonly words: Array<LyricWord> } => {
  const words = groupTokens(tokens).map((group) => wordFromTokens(group, lineStartMs, lineEndMs));
  if (words.length > 0) {
    const first = words[0]!;
    if (first.spaceBefore) words[0] = { ...first, spaceBefore: false };
    const text = words
      .map((word, index) => (index > 0 && word.spaceBefore ? " " : "") + word.text)
      .join("");
    return { text, words };
  }
  return { text: "", words };
};

const CJK_CREDIT_TERMS: ReadonlyArray<string> = [
  "音乐",
  "音樂",
  "制作",
  "製作",
  "混音",
  "母带",
  "母帶",
  "后期",
  "後期",
  "编曲",
  "編曲",
  "作词",
  "作詞",
  "作曲",
  "填詞",
  "填词",
  "谱曲",
  "譜曲",
  "词曲",
  "曲词",
  "演唱",
  "原唱",
  "翻唱",
  "翻譯",
  "翻译",
  "和声",
  "和聲",
  "合声",
  "合聲",
  "监制",
  "監製",
  "出品",
  "发行",
  "發行",
  "营销",
  "營銷",
  "推广",
  "推廣",
  "企划",
  "企劃",
  "策划",
  "策劃",
  "统筹",
  "統籌",
  "录音",
  "錄音",
  "笛子",
  "二胡",
  "琵琶",
  "古筝",
  "古箏",
  "吉他",
  "贝斯",
  "貝斯",
  "钢琴",
  "鋼琴",
  "键盘",
  "鍵盤",
  "弦乐",
  "弦樂",
  "版权",
  "版權",
  "声明",
  "聲明",
  "配音",
  "配唱",
  "童声",
  "童聲",
  "念白",
  "旁白",
  "工程师",
  "工程師",
  "工作室",
  "混音师",
  "混音師",
  "母带师",
  "母帶師",
  "总监",
  "總監",
  "视觉",
  "視覺",
  "设计",
  "設計",
  "美术",
  "美術",
  "摄影",
  "攝影",
  "文案",
  "宣发",
  "宣發",
  "艺人",
  "藝人",
  "经纪",
  "經紀",
  "唱片",
  "厂牌",
  "廠牌",
  "赞助",
  "贊助",
  "鸣谢",
  "鳴謝",
  "声音",
  "聲音",
  "特别",
  "特別",
  "感谢",
  "感謝",
];

const EN_CREDIT_ROLE =
  /^(?:(?:executive\s+|co-?|associate\s+|assistant\s+)?producers?|(?:lead\s+|backing\s+|background\s+)?vocals?|(?:mixing|mastering|recording|audio|sound|production)?\s*engineers?|songwriters?|lyricists?|composers?|arrangers?|publishers?|labels?|studios?|music\s+video\s+.*|credits?)\s*[:：]/i;
const EN_CREDIT_VERB =
  /^(?:written|produced|recorded|mixed|mastered|composed|arranged|engineered|performed|translated|adapted|directed|managed|released|published)\s+(?:by|at)\b/i;
const EN_COPYRIGHT =
  /^(?:all rights reserved\b|used by permission\b|[©℗]|\(c\)\s*\d{4}\b|\(p\)\s*\d{4}\b)/iu;

const collectArtistNames = (options: LyricsParseOptions | undefined): Array<string> => {
  if (options === undefined) return [];
  const names = new Set<string>();
  for (const artist of options.artists ?? []) {
    const trimmed = artist.trim();
    if (trimmed.length > 0) names.add(trimmed);
  }
  if (options.artist !== undefined) {
    for (const part of options.artist.split(/[;,]/u)) {
      const trimmed = part.trim();
      if (trimmed.length > 0) names.add(trimmed);
    }
  }
  return [...names];
};

const normalizeName = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

const editDistance = (left: string, right: string): number => {
  const a = [...left];
  const b = [...right];
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const saved = row[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + cost);
      previous = saved;
    }
  }
  return row[b.length]!;
};

const isCjkCopyright = (compact: string): boolean =>
  /版权声明|版權聲明|未经著作权人|未經著作權人|权利人书面许可|權利人書面許可/u.test(compact);

const isCjkCreditLine = (text: string): boolean => {
  const compact = text.replace(/\s+/gu, "");
  if (isCjkCopyright(compact)) return true;
  const colonIndex = compact.search(/[:：]/u);
  if (colonIndex <= 0) return false;
  const prefix = compact.slice(0, colonIndex);
  if (!/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(prefix)) return false;
  if (prefix.length > 18) return false;
  if (/^(?:作?[詞词]|作?[曲曲]|唄|呗|鼓)$/u.test(prefix)) return true;
  return CJK_CREDIT_TERMS.some((term) => prefix.includes(term));
};

const isEnglishCreditLine = (text: string): boolean => {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (EN_COPYRIGHT.test(trimmed)) return true;
  if (EN_CREDIT_ROLE.test(trimmed)) return true;
  if (EN_CREDIT_VERB.test(trimmed)) return true;
  if (/^credits$/iu.test(trimmed)) return true;
  return /\ball rights reserved\b|\bused by permission\b/iu.test(trimmed);
};

const isStrongCreditStart = (text: string): boolean => {
  const trimmed = text.trim();
  if (isCjkCopyright(trimmed.replace(/\s+/gu, ""))) return true;
  if (isEnglishCreditLine(trimmed)) return true;
  return /^credits$/iu.test(trimmed);
};

const isTitleArtistHeader = (
  text: string,
  index: number,
  options: LyricsParseOptions | undefined,
): boolean => {
  if (options === undefined || index > 2) return false;
  const title = options.title;
  if (title === undefined || title.trim().length === 0) return false;
  const artistNames = collectArtistNames(options)
    .map(normalizeName)
    .filter((name) => name.length >= 2);
  if (artistNames.length === 0) return false;
  const lineNorm = normalizeName(text);
  if (lineNorm.length === 0) return false;
  const titleNorm = normalizeName(title);
  if (titleNorm.length === 0) return false;
  const artistHit = artistNames.some((name) => lineNorm.includes(name));
  if (!artistHit) return false;
  if (index === 0 && /、/u.test(text) && lineNorm.length <= 80) return true;
  let remainder = lineNorm;
  for (const name of artistNames) {
    remainder = remainder.split(name).join("");
  }
  if (remainder.length === 0) return false;
  if (remainder.includes(titleNorm)) return true;
  if (titleNorm.includes(remainder) && remainder.length >= Math.max(2, titleNorm.length - 3)) {
    return true;
  }
  const maxDistance = Math.max(2, Math.floor(titleNorm.length * 0.16));
  return (
    Math.abs(remainder.length - titleNorm.length) <= maxDistance &&
    editDistance(remainder, titleNorm) <= maxDistance
  );
};

const HAN_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/u;
const ROMANIZABLE_SCRIPT_RE = /[\uac00-\ud7a3\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/u;

export const cleanLyricsDocument = (
  doc: LyricsDocument,
  options: LyricsParseOptions | undefined,
): LyricsDocument => {
  const lines = doc.lines;
  if (lines.length === 0) return doc;
  let end = lines.length;
  const tailStart = Math.max(1, Math.floor(lines.length * 0.5));
  for (let index = tailStart; index < lines.length; index += 1) {
    const line = lines[index];
    if (line !== undefined && (isStrongCreditStart(line.text) || isEnglishCreditLine(line.text))) {
      end = index;
      break;
    }
  }
  const filtered = lines.slice(0, end).filter((line, index) => {
    if (isTitleArtistHeader(line.text, index, options)) return false;
    if (isCjkCreditLine(line.text) || isEnglishCreditLine(line.text)) return false;
    return true;
  });
  const missingIndices: Array<number> = [];
  const missingTexts: Array<string> = [];
  for (let i = 0; i < filtered.length; i += 1) {
    const line = filtered[i]!;
    if (
      (line.romanization === undefined || line.romanization.length === 0) &&
      ROMANIZABLE_SCRIPT_RE.test(line.text)
    ) {
      missingIndices.push(i);
      missingTexts.push(line.text);
    }
  }
  if (missingIndices.length === 0) {
    return LyricsDocument.make({ ...doc, lines: filtered });
  }
  const allTexts = filtered.map((line) => line.text);
  const japaneseDoc = isJapaneseLyricDocument(allTexts, doc.language);
  const romanized =
    !japaneseDoc && isJapaneseLyricDocument(missingTexts, doc.language)
      ? (() => {
          const allRomanized = romanizeLyricLines(
            allTexts,
            doc.language !== undefined ? { language: doc.language } : undefined,
          );
          return missingIndices.map((idx) => allRomanized[idx]);
        })()
      : romanizeLyricLines(
          missingTexts,
          japaneseDoc
            ? { language: "ja" }
            : doc.language !== undefined
              ? { language: doc.language }
              : undefined,
        );
  const cleaned = filtered.slice();
  for (let j = 0; j < missingIndices.length; j += 1) {
    const fallbackRomanization = romanized[j];
    if (fallbackRomanization === undefined) continue;
    const idx = missingIndices[j]!;
    cleaned[idx] = LyricLine.make({
      ...cleaned[idx]!,
      romanization: fallbackRomanization,
    });
  }
  return LyricsDocument.make({
    ...doc,
    lines: cleaned,
  });
};

/**
 * Upgrades previously cached Japanese lyrics documents whose Kanji lines were
 * stored without romanization before server-side Kanji romanization was enabled.
 * Returns null if no lines can be upgraded.
 */
export const backfillMissingRomanizations = (doc: LyricsDocument): LyricsDocument | null => {
  if (!isJapaneseKanjiRomanizerAvailable() || doc.lines.length === 0) return null;
  const allTexts = doc.lines.map((line) => line.text);
  if (!isJapaneseLyricDocument(allTexts, doc.language)) return null;
  let hasMissingHan = false;
  const missingIndices: Array<number> = [];
  const missingTexts: Array<string> = [];
  for (let i = 0; i < doc.lines.length; i += 1) {
    const line = doc.lines[i]!;
    if (line.romanization !== undefined && line.romanization.length > 0) continue;
    if (!ROMANIZABLE_SCRIPT_RE.test(line.text)) continue;
    if (!hasMissingHan && HAN_CHAR_RE.test(line.text)) hasMissingHan = true;
    missingIndices.push(i);
    missingTexts.push(line.text);
  }
  if (!hasMissingHan) return null;

  const romanized = romanizeLyricLines(missingTexts, { language: "ja" });
  let changed = false;
  const updatedLines = doc.lines.slice();
  for (let j = 0; j < missingIndices.length; j += 1) {
    const next = romanized[j];
    if (next === undefined) continue;
    const idx = missingIndices[j]!;
    changed = true;
    updatedLines[idx] = LyricLine.make({
      ...updatedLines[idx]!,
      romanization: next,
    });
  }
  if (!changed) return null;
  return LyricsDocument.make({
    ...doc,
    lines: updatedLines,
  });
};

interface XmlSpanNode {
  readonly attrs: string;
  readonly inner: string;
  readonly start: number;
  readonly end: number;
}

const extractTopLevelSpans = (xml: string): ReadonlyArray<XmlSpanNode> => {
  const tokenPattern = /<(\/?)span\b([^>]*)>/gu;
  const spans: Array<XmlSpanNode> = [];
  let depth = 0;
  let openStart = 0;
  let openAttrs = "";
  let innerStart = 0;

  for (const match of xml.matchAll(tokenPattern)) {
    const idx = match.index ?? 0;
    const isClose = match[1] === "/";
    const attrs = match[2] ?? "";
    const full = match[0];
    const isSelfClosing = !isClose && /\/\s*$/u.test(attrs);

    if (isSelfClosing) {
      if (depth === 0) {
        spans.push({
          attrs: attrs.replace(/\/\s*$/u, ""),
          inner: "",
          start: idx,
          end: idx + full.length,
        });
      }
      continue;
    }

    if (!isClose) {
      if (depth === 0) {
        openStart = idx;
        openAttrs = attrs;
        innerStart = idx + full.length;
      }
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0) {
        spans.push({
          attrs: openAttrs,
          inner: xml.slice(innerStart, idx),
          start: openStart,
          end: idx + full.length,
        });
      }
    }
  }
  return spans;
};

const extractTimedTokens = (
  xml: string,
  fallbackStartMs: number,
  fallbackEndMs: number,
): Array<TimedToken> => {
  const tokens: Array<TimedToken> = [];
  let lastSpanEnd = 0;
  for (const span of extractTopLevelSpans(xml)) {
    const between = xml.slice(lastSpanEnd, span.start);
    const spaceBefore = /\s/u.test(between);
    lastSpanEnd = Math.max(lastSpanEnd, span.end);
    const spanRole = readXmlAttr(span.attrs, "ttm:role");
    if (spanRole === "x-roman" || spanRole === "x-translation") continue;
    const spanText = normalizeTokenText(stripTags(span.inner));
    if (spanText.length === 0) continue;
    const spanStart = parseTimestampMs(readXmlAttr(span.attrs, "begin") ?? "") ?? fallbackStartMs;
    const spanEnd = parseTimestampMs(readXmlAttr(span.attrs, "end") ?? "") ?? fallbackEndMs;
    const spanRomanization = readXmlAttr(span.attrs, "grace:romanization");
    tokens.push({
      startMs: spanStart,
      endMs: spanEnd,
      text: spanText,
      spaceBefore: tokens.length === 0 ? false : spaceBefore,
      ...(spanRomanization !== undefined ? { romanization: spanRomanization } : {}),
    });
  }
  return tokens;
};

const hasAlignedTtmlMetadata = (xml: string): boolean => {
  const ttOpen = /<tt\b[^>]*>/iu.exec(xml)?.[0] ?? "";
  const head = /<head\b[^>]*>[\s\S]*?<\/head>/iu.exec(xml)?.[0] ?? "";
  const header = `${ttOpen}\n${head}`;
  const attrVal = readXmlAttr(ttOpen, "grace:aligned") ?? readXmlAttr(head, "grace:aligned");
  if (attrVal !== undefined) {
    const normalized = attrVal.trim().toLowerCase();
    if (
      normalized.length > 0 &&
      normalized !== "false" &&
      normalized !== "0" &&
      normalized !== "no"
    ) {
      return true;
    }
  }
  if (/\bgrace:aligned\b/iu.test(head) && attrVal === undefined) return true;
  return /\bmusic-align\b/iu.test(header);
};

export const parseTtmlLyrics = (
  trackId: TrackId,
  xml: string,
  options?: LyricsParseOptions,
): LyricsDocument => {
  const langMatch = /<tt\b[^>]*\bxml:lang="([^"]+)"/u.exec(xml);
  const language = langMatch?.[1]?.trim();

  const { translationsByKey, transliterations } = parseItunesAuxData(xml);

  const lines: Array<LyricLine> = [];
  const pPattern = /<p\b([^>]*)>([\s\S]*?)<\/p>/gu;

  for (const match of xml.matchAll(pPattern)) {
    const attrs = match[1] ?? "";
    const inner = match[2] ?? "";
    const startMs = parseTimestampMs(readXmlAttr(attrs, "begin") ?? "") ?? 0;
    const endMs = parseTimestampMs(readXmlAttr(attrs, "end") ?? "") ?? startMs + 3_000;
    const itunesKey = readXmlAttr(attrs, "itunes:key");
    const voice = resolveVoice(attrs);

    const leadTokens: Array<TimedToken> = [];
    const bgLines: Array<LyricLine> = [];
    let inlineRomanization: string | undefined;
    const inlineTranslations: Record<string, string> = {};
    let lastSpanEnd = 0;
    let sawSpan = false;

    for (const span of extractTopLevelSpans(inner)) {
      const between = inner.slice(lastSpanEnd, span.start);
      const spaceBefore = /\s/u.test(between);
      lastSpanEnd = Math.max(lastSpanEnd, span.end);
      const spanAttrs = span.attrs;
      const spanRole = readXmlAttr(spanAttrs, "ttm:role");
      const spanText = normalizeTokenText(stripTags(span.inner));
      if (spanText.length === 0) continue;
      sawSpan = true;

      if (spanRole === "x-roman") {
        inlineRomanization =
          inlineRomanization !== undefined ? `${inlineRomanization} ${spanText}` : spanText;
        continue;
      }
      if (spanRole === "x-translation") {
        const spanLangKey = normalizeTranslationLangKey(
          readXmlAttr(spanAttrs, "xml:lang") ?? readXmlAttr(spanAttrs, "lang"),
        );
        const existing = inlineTranslations[spanLangKey];
        inlineTranslations[spanLangKey] =
          existing !== undefined ? `${existing} ${spanText}` : spanText;
        continue;
      }

      const explicitStart = parseTimestampMs(readXmlAttr(spanAttrs, "begin") ?? "");
      const explicitEnd = parseTimestampMs(readXmlAttr(spanAttrs, "end") ?? "");
      const spanRomanization = readXmlAttr(spanAttrs, "grace:romanization");

      if (spanRole === "x-bg") {
        const nestedTokens = extractTimedTokens(
          span.inner,
          explicitStart ?? startMs,
          explicitEnd ?? endMs,
        );
        if (nestedTokens.length > 0) {
          const bgStart = explicitStart ?? nestedTokens[0]!.startMs;
          const bgEnd = explicitEnd ?? nestedTokens[nestedTokens.length - 1]!.endMs;
          const builtBg = buildLine(nestedTokens, bgStart, bgEnd);
          if (builtBg.text.length > 0) {
            bgLines.push(
              LyricLine.make({
                startMs: bgStart,
                endMs: bgEnd,
                text: builtBg.text,
                voice: "background",
                words: builtBg.words,
              }),
            );
          }
        } else {
          const spanStart = explicitStart ?? startMs;
          const spanEnd = explicitEnd ?? endMs;
          bgLines.push(
            LyricLine.make({
              startMs: spanStart,
              endMs: spanEnd,
              text: spanText,
              voice: "background",
              words: [
                {
                  startMs: spanStart,
                  endMs: spanEnd,
                  text: spanText,
                  spaceBefore: false,
                  ...(spanRomanization !== undefined ? { romanization: spanRomanization } : {}),
                },
              ],
            }),
          );
        }
        continue;
      }

      const spanStart = explicitStart ?? startMs;
      const spanEnd = explicitEnd ?? endMs;
      leadTokens.push({
        startMs: spanStart,
        endMs: spanEnd,
        text: spanText,
        spaceBefore: leadTokens.length === 0 ? false : spaceBefore,
        ...(spanRomanization !== undefined ? { romanization: spanRomanization } : {}),
      });
    }

    const leadEndMs =
      leadTokens.length > 0 && bgLines.length > 0
        ? Math.max(startMs, leadTokens[leadTokens.length - 1]!.endMs)
        : endMs;
    const built = buildLine(leadTokens, startMs, leadEndMs);
    const fallbackText =
      leadTokens.length === 0 && bgLines.length === 0 && !sawSpan
        ? normalizeTokenText(stripTags(inner))
        : "";
    const lineText = built.text.length > 0 ? built.text : fallbackText;
    if (lineText.length === 0 && bgLines.length === 0) continue;

    const rawRomanization =
      inlineRomanization ??
      readXmlAttr(attrs, "grace:romanization") ??
      (itunesKey !== undefined ? transliterations.get(itunesKey) : undefined);
    const romanization =
      rawRomanization !== undefined &&
      rawRomanization.length > 0 &&
      normalizeName(rawRomanization) !== normalizeName(lineText)
        ? rawRomanization
        : undefined;
    const attrTranslation = readXmlAttr(attrs, "grace:translation");
    const keyedTranslations =
      itunesKey !== undefined ? translationsByKey.get(itunesKey) : undefined;
    const mergedTranslations: Record<string, string> = {
      ...keyedTranslations,
      ...(attrTranslation !== undefined && attrTranslation.length > 0
        ? { und: attrTranslation }
        : {}),
      ...inlineTranslations,
    };
    const hasTranslations = Object.keys(mergedTranslations).length > 0;
    const translation = selectLegacyTranslation(hasTranslations ? mergedTranslations : undefined);

    if (lineText.length > 0) {
      lines.push(
        LyricLine.make({
          startMs,
          endMs: leadEndMs,
          text: lineText,
          ...(romanization !== undefined && romanization.length > 0 ? { romanization } : {}),
          ...(translation !== undefined && translation.length > 0 ? { translation } : {}),
          ...(hasTranslations ? { translations: mergedTranslations } : {}),
          voice,
          words: built.words,
        }),
      );
    }
    for (const bg of bgLines) {
      lines.push(bg);
    }
  }

  const voiceRank = (voice: LyricVoice): number => (voice === "background" ? 1 : 0);
  lines.sort(
    (left, right) => left.startMs - right.startMs || voiceRank(left.voice) - voiceRank(right.voice),
  );

  const timingSource: LyricsTimingSource = hasAlignedTtmlMetadata(xml) ? "aligned" : "provider";

  return cleanLyricsDocument(
    LyricsDocument.make({
      trackId,
      format: "ttml",
      ...(language !== undefined && language.length > 0 ? { language } : {}),
      timingSource,
      lines,
    }),
    options,
  );
};

const parseLrcTimestampMs = (minutes: string, seconds: string, frac: string): number => {
  const min = Number.parseInt(minutes, 10);
  const sec = Number.parseInt(seconds, 10);
  const ms = frac.length === 0 ? 0 : Number.parseInt(frac.padEnd(3, "0").slice(0, 3), 10);
  return (min * 60 + sec) * 1_000 + ms;
};

export const parseLrcLyrics = (
  trackId: TrackId,
  content: string,
  format: "elrc" | "lrc",
  options?: LyricsParseOptions,
): LyricsDocument => {
  const rawLines = content.split(/\r?\n/u);
  let offsetMs = 0;
  let isMusicAlign = false;
  for (const rawLine of rawLines) {
    const trimmedLine = rawLine.replace(/^\uFEFF/u, "").trim();
    if (/^\[re:\s*music-align(?:\s|\])/iu.test(trimmedLine)) {
      isMusicAlign = true;
    }
    const offsetMatch = /^\[offset:\s*([+-]?\d+)\s*\]$/iu.exec(trimmedLine);
    if (offsetMatch !== null) {
      const parsed = Number.parseInt(offsetMatch[1] ?? "0", 10);
      if (Number.isFinite(parsed)) offsetMs = parsed;
    }
  }
  const applyOffset = (ms: number): number => Math.max(0, ms - offsetMs);

  const parsedEntries: Array<{
    readonly startMs: number;
    readonly explicitEndMs: number | undefined;
    readonly plainText: string;
    readonly tokens: Array<TimedToken>;
    readonly isBreak: boolean;
  }> = [];

  const leadingLineTagsPattern = /^((?:\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\])+)\s*(.*)$/u;
  const singleLineTagPattern = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/gu;
  const wordTagPattern = /<(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?>([^<]*)/gu;

  for (const rawLine of rawLines) {
    const lineMatch = leadingLineTagsPattern.exec(rawLine.trim());
    if (lineMatch === null) continue;
    const tagBlock = lineMatch[1] ?? "";
    const rest = lineMatch[2] ?? "";
    const startTimes: Array<number> = [];
    for (const tag of tagBlock.matchAll(singleLineTagPattern)) {
      startTimes.push(applyOffset(parseLrcTimestampMs(tag[1] ?? "0", tag[2] ?? "0", tag[3] ?? "")));
    }
    if (startTimes.length === 0) continue;

    const tokens: Array<TimedToken> = [];
    let pendingSpace = false;
    let sawWordTag = false;
    let trailingWordEndMs: number | undefined;

    for (const wordMatch of rest.matchAll(wordTagPattern)) {
      if (!sawWordTag) {
        pendingSpace = /\s/u.test(rest.slice(0, wordMatch.index ?? 0));
        sawWordTag = true;
      }
      const rawText = wordMatch[4] ?? "";
      const leadingSpace = /^\s/u.test(rawText);
      const trailingSpace = /\s$/u.test(rawText);
      const text = normalizeTokenText(rawText);
      const wordStart = applyOffset(
        parseLrcTimestampMs(wordMatch[1] ?? "0", wordMatch[2] ?? "0", wordMatch[3] ?? ""),
      );
      if (text.length > 0) {
        tokens.push({
          startMs: wordStart,
          endMs: wordStart,
          text,
          spaceBefore: tokens.length === 0 ? pendingSpace : pendingSpace || leadingSpace,
        });
        trailingWordEndMs = undefined;
      } else if (tokens.length > 0) {
        trailingWordEndMs = wordStart;
      }
      pendingSpace = trailingSpace || (text.length === 0 && /\s/u.test(rawText));
    }

    const plainText = normalizeTokenText(rest.replace(/<[^>]+>/gu, ""));
    if (tokens.length === 0 && plainText.length === 0) {
      for (const startMs of startTimes) {
        parsedEntries.push({
          startMs,
          explicitEndMs: undefined,
          plainText: "",
          tokens: [],
          isBreak: true,
        });
      }
      continue;
    }

    for (const startMs of startTimes) {
      const explicitEndMs =
        startTimes.length === 1 && trailingWordEndMs !== undefined && trailingWordEndMs >= startMs
          ? trailingWordEndMs
          : undefined;
      parsedEntries.push({
        startMs,
        explicitEndMs,
        plainText,
        tokens: startTimes.length === 1 ? tokens : [],
        isBreak: false,
      });
    }
  }

  parsedEntries.sort((left, right) => left.startMs - right.startMs);

  const lines: Array<LyricLine> = [];
  for (let idx = 0; idx < parsedEntries.length; idx += 1) {
    const entry = parsedEntries[idx]!;
    if (entry.isBreak) continue;
    let nextStart: number | undefined;
    for (let nextIdx = idx + 1; nextIdx < parsedEntries.length; nextIdx += 1) {
      const candidate = parsedEntries[nextIdx]!;
      if (candidate.startMs > entry.startMs) {
        nextStart = candidate.startMs;
        break;
      }
    }
    const inferredEnd =
      nextStart !== undefined && nextStart > entry.startMs ? nextStart : entry.startMs + 3_000;
    const lineEnd =
      entry.explicitEndMs !== undefined && entry.explicitEndMs >= entry.startMs
        ? entry.explicitEndMs
        : inferredEnd;
    const timedTokens = entry.tokens.map((token, tokenIndex) => {
      const nextToken = entry.tokens[tokenIndex + 1];
      const tokenEnd =
        nextToken !== undefined && nextToken.startMs >= token.startMs ? nextToken.startMs : lineEnd;
      return { ...token, endMs: Math.max(tokenEnd, token.startMs) };
    });
    const built = buildLine(timedTokens, entry.startMs, lineEnd);
    const text = built.text.length > 0 ? built.text : entry.plainText;
    lines.push(
      LyricLine.make({
        startMs: entry.startMs,
        endMs: lineEnd,
        text,
        voice: "lead",
        words: built.words,
      }),
    );
  }

  const isWordTimed = lines.some((line) => line.words.length > 0);
  const timingSource: LyricsTimingSource = isMusicAlign && isWordTimed ? "aligned" : "provider";

  return cleanLyricsDocument(
    LyricsDocument.make({
      trackId,
      format,
      timingSource,
      lines,
    }),
    options,
  );
};

const parsePlainLyrics = (
  trackId: TrackId,
  content: string,
  options?: LyricsParseOptions,
): LyricsDocument => {
  const lines = content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((text) =>
      LyricLine.make({
        startMs: 0,
        endMs: 0,
        text,
        voice: "lead",
        words: [],
      }),
    );

  return cleanLyricsDocument(
    LyricsDocument.make({
      trackId,
      format: "plain",
      lines,
    }),
    options,
  );
};

const looksLikeTtml = (content: string): boolean => {
  const trimmed = content.trimStart();
  return /^(?:<\?xml\b[^>]*>\s*)?<tt\b/iu.test(trimmed);
};

const looksLikeElrc = (content: string): boolean =>
  /<\d{1,2}:\d{2}(?:[.:]\d{1,3})?>/u.test(content);

const looksLikeLrc = (content: string): boolean =>
  /^\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/mu.test(content);

export const detectLyricsFormat = (content: string, hint?: string | null): LyricsFormat => {
  const normalizedHint = hint?.trim().toLowerCase().replace(/^\./u, "");
  if (normalizedHint === "ttml" || looksLikeTtml(content)) {
    return "ttml";
  }
  if (normalizedHint === "elrc" || looksLikeElrc(content)) return "elrc";
  if (normalizedHint === "lrc" || looksLikeLrc(content)) return "lrc";
  return "plain";
};

export const isPoisonedPlainLyricsDocument = (doc: LyricsDocument): boolean => {
  if (doc.format !== "plain" || doc.lines.length === 0) return false;
  const sample = doc.lines
    .slice(0, 6)
    .map((line) => line.text)
    .join("\n");
  return looksLikeTtml(sample) || looksLikeElrc(sample) || looksLikeLrc(sample);
};

export const hasWordTiming = (doc: LyricsDocument): boolean =>
  doc.lines.some((line) => line.words.length > 0);

export const parseLyricsByFormat = (
  trackId: TrackId,
  format: LyricsFormat,
  content: string,
  options?: LyricsParseOptions,
): LyricsDocument => {
  const effectiveFormat = format === "plain" ? detectLyricsFormat(content) : format;
  switch (effectiveFormat) {
    case "ttml":
      return parseTtmlLyrics(trackId, content, options);
    case "elrc":
    case "lrc":
      return parseLrcLyrics(trackId, content, effectiveFormat, options);
    case "plain":
      return parsePlainLyrics(trackId, content, options);
  }
};

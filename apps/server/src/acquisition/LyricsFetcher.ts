// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off nodeBuiltinImport:off globalConsole:off -- Pure TypeScript multi-source word- and line-synced lyrics fetcher for grace-acquisition that logs isolated provider failures.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import { charToPinyin } from "../scanner/Romanizer.ts";

export interface LyricsLookupResult {
  readonly level: "word" | "line" | "plain" | "none";
  readonly extension: ".ttml" | ".elrc" | ".lrc" | ".txt" | null;
  readonly content: string | null;
  readonly source: string | null;
}

export interface LyricsLookupOptions {
  readonly mode?: "parallel" | "sequential";
  readonly graceMs?: number;
  readonly totalBudgetMs?: number;
  readonly providerTimeoutMs?: number;
  readonly onUpgrade?: (result: LyricsLookupResult) => void;
  readonly signal?: AbortSignal;
}

export interface LyricsSearchCandidate {
  readonly id: string;
  readonly source: "amll" | "lrclib" | "netease" | "qq" | "unison" | "betterlyrics";
  readonly title: string;
  readonly artist: string;
  readonly album?: string;
  readonly durationMs?: number;
  readonly format: "ttml" | "elrc" | "lrc" | "plain";
  readonly extension: ".ttml" | ".elrc" | ".lrc" | ".txt";
  readonly syncLevel: "word" | "line" | "plain";
  readonly previewLines: ReadonlyArray<string>;
  readonly content: string;
}

interface ParsedCue {
  readonly start: number;
  readonly end: number;
  word: string;
}

interface ParsedLine {
  readonly start: number;
  end: number;
  text: string;
  readonly cues: Array<ParsedCue>;
  romanization?: string;
}

const UA = "Mozilla/5.0 (X11; Linux x86_64)";
const AMLL_URL = "https://raw.githubusercontent.com/Steve-xmh/amll-ttml-db/main/ncm-lyrics/";
const HTTP_TIMEOUT_MS = 8_000;
const BETTER_LYRICS_THROTTLE_MS = 4_000;
const PARALLEL_GRACE_MS = 400;
const PARALLEL_TOTAL_BUDGET_MS = 3_000;
const PARALLEL_PROVIDER_TIMEOUTS = {
  "netease-search": 2_000,
  "netease-lyrics": 2_000,
  amll: 1_500,
  lrclib: 2_000,
  unison: 2_000,
  betterlyrics: 1_500,
  qq: 2_000,
  kugou: 2_000,
  zing: 1_500,
  nhaccuatui: 2_000,
} as const;
const DEFAULT_MAX_CONCURRENT_LOOKUPS = 8;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 24;
const MAX_CONCURRENT_LOOKUPS_ENV = "GRACE_LYRICS_MAX_CONCURRENT_LOOKUPS";
const MAX_CONCURRENT_REQUESTS_ENV = "GRACE_LYRICS_MAX_CONCURRENT_REQUESTS";
const LOOKUP_DISABLED_ENV = "GRACE_LYRICS_LOOKUP_DISABLED";

const readPositiveIntEnv = (name: string, fallback: number): number => {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw.length === 0) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const readFlagEnv = (name: string): boolean => {
  const value = process.env[name]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
};

const lookupLimit = (): number =>
  readPositiveIntEnv(MAX_CONCURRENT_LOOKUPS_ENV, DEFAULT_MAX_CONCURRENT_LOOKUPS);
const requestLimit = (): number =>
  readPositiveIntEnv(MAX_CONCURRENT_REQUESTS_ENV, DEFAULT_MAX_CONCURRENT_REQUESTS);
const areLyricsProvidersDisabled = (): boolean => readFlagEnv(LOOKUP_DISABLED_ENV);

const VERSIONS = [
  "live",
  "remix",
  "instrumental",
  "acoustic",
  "cover",
  "karaoke",
  "sped",
  "slowed",
  "demo",
  "inst",
  "dj",
  "ver",
  "japanese",
  "english",
  "korean",
  "chinese",
  "spanish",
  "thai",
  "nightcore",
  "edit",
  "mashup",
] as const;

const CJK_VERSIONS = [
  "伴奏",
  "现场",
  "翻唱",
  "纯音乐",
  "片段",
  "试听",
  "日语",
  "英文",
  "韩语",
  "中文",
  "版",
] as const;

const CJK_RE = /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/u;
const HAN_RE = /[\u4e00-\u9fff]/u;
const TIMESTAMP_LINE_RE = /^\[\d+:\d+(?:[.:]\d+)?\]/mu;
const CREDIT_RE =
  /^\s*(作?词|作?曲|词曲|编曲|制作人?|监制|混音|缩混|母带|和声|合声|和音|合唱|吉他|贝斯|鼓|键盘|钢琴|弦乐|录音|人声|配唱|出品|发行|企划|统筹|音乐总监|原唱|bài hát|ca sĩ|sáng tác|nhạc sĩ|lời bài hát|lời|trình bày|thể hiện|hòa âm|phối khí|op|sp|lyrics?|lyricist|written|composed?r?|produced?r?|arranged?r?|mix(?:ed|ing)?|master(?:ed|ing)?|vocals?|recorded|publisher)[\u4e00-\u9fff]{0,3}(?: by)?\s*[:：]/iu;
const NOTICE_RE =
  /著作权|未经.*许可|版权|QQ音乐|酷狗|Kugou|\bby\s*[:：]|^[^：]*[A-Za-z][^：]*：|：[^：]*\S\/\S|^[\u4e00-\u9fff]{2,6}[A-Za-z][A-Za-z ]{2,30}[:：]/iu;
const VOICE_TAG_RE = /^[(（]\s*(?:男|女|合|合唱|男女|男女合)\s*[)）]$/u;
const SECTION_RE =
  /^\[(?:intro|verse|pre-?chorus|chorus|post-?chorus|bridge|outro|hook|refrain|interlude|break|instrumental)\b[^\]]*\]$/iu;
const CUES_RE = /\[\d+:\d+(?:[.:]\d+)?\]|<\d+:\d+(?:[.:]\d+)?>/gu;

export const pinyinVariants = (text: string): ReadonlySet<string> => {
  if (!text || !HAN_RE.test(text)) return new Set();
  const syllables: Array<string> = [];
  for (const ch of text) {
    if (HAN_RE.test(ch)) {
      const py = charToPinyin(ch);
      if (py.length > 0) syllables.push(py);
    } else if (/[A-Za-z0-9]/u.test(ch)) {
      syllables.push(ch.toLowerCase());
    }
  }
  if (syllables.length === 0) return new Set();
  const variants = new Set<string>([syllables.join("")]);
  if (syllables.length >= 2 && syllables.length <= 4) {
    variants.add(syllables.slice(1).join("") + syllables[0]!);
  }
  return variants;
};

const fold = (text: string): string =>
  (text || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

const norm = (text: string): string => fold(text).replace(/[^\p{L}\p{N}]+/gu, "");

const words = (text: string): Array<string> => fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];

export const cleanTitle = (rawTitle: string): string => {
  let title = rawTitle.replace(
    /\s*[([](?:feat|ft|with|prod|official|explicit|clean|lyric|audio|video|mv|m\/v)[^)\]]*[)\]]/giu,
    "",
  );
  if (CJK_RE.test(title)) {
    const stripped = title
      .replace(/\s*[([][^)\]\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]*[)\]]/gu, "")
      .trim();
    if (stripped.length > 0) title = stripped;
  }
  const beforeFeat = title.split(/\s+(?:feat\.?|ft\.?|featuring)\s+/iu)[0]?.trim() ?? "";
  return beforeFeat.length > 0 ? beforeFeat : title.trim() || rawTitle;
};

export const stripCjkSubtitle = (title: string): string => {
  if (!CJK_RE.test(title)) return title;
  const match = /\s*[(（[]([^)）\]]+)[)）\]]\s*$/u.exec(title);
  if (!match) return title;
  const inner = match[1] ?? "";
  const lower = inner.toLowerCase();
  if (CJK_VERSIONS.some((v) => inner.includes(v)) || VERSIONS.some((v) => lower.includes(v))) {
    return title;
  }
  const bare = title.slice(0, match.index).trim();
  return bare.length > 0 ? bare : title;
};

const artistMatches = (wantArtist: string, candidate: string): boolean => {
  const haveArtist = norm(candidate);
  if (!wantArtist || !haveArtist) return false;
  if (
    haveArtist === wantArtist ||
    (haveArtist.length >= 3 &&
      wantArtist.length >= 3 &&
      (wantArtist.includes(haveArtist) || haveArtist.includes(wantArtist)))
  ) {
    return true;
  }
  if (pinyinVariants(candidate).has(wantArtist)) return true;
  if (pinyinVariants(wantArtist).has(haveArtist)) return true;
  return false;
};

const artistMatchesCandidate = (
  artist: string,
  candidates: ReadonlyArray<string>,
  options: { readonly tokenOverlap: boolean },
): boolean => {
  const wantArtist = norm(artist);
  if (wantArtist.length === 0) return false;
  if (options.tokenOverlap) {
    const who = new Set(words(artist));
    if (words(candidates.join(" ")).some((w) => who.has(w))) return true;
  }
  return candidates.some((name) => artistMatches(wantArtist, name));
};

const matchTitleTokens = (
  candidateWords: ReadonlyArray<string>,
  wantedWords: ReadonlyArray<string>,
  options: { readonly versionMode: "none" | "exact" | "prefix"; readonly cjkTitle?: string },
): ReadonlyArray<string> | null => {
  if (wantedWords.length === 0 || candidateWords.length < wantedWords.length) return null;
  for (let i = 0; i < wantedWords.length; i++) {
    if (candidateWords[i] !== wantedWords[i]) return null;
  }
  const extra = candidateWords.slice(wantedWords.length);
  if (options.versionMode !== "none") {
    for (const w of extra) {
      if (
        VERSIONS.some(
          (v) =>
            (options.versionMode === "prefix" ? w.startsWith(v) : w === v) &&
            !wantedWords.includes(v),
        )
      ) {
        return null;
      }
    }
  }
  const cjkTitle = options.cjkTitle;
  if (cjkTitle !== undefined) {
    const extraJoined = extra.join("");
    if (CJK_VERSIONS.some((v) => extraJoined.includes(v) && !cjkTitle.includes(v))) return null;
  }
  return extra;
};

export const sameSong = (
  name: string,
  artists: ReadonlyArray<string>,
  lengthSec: number | null | undefined,
  title: string,
  artist: string,
  seconds: number,
): 0 | 1 | 2 => {
  const want = words(title);
  const extra = matchTitleTokens(words(name), want, {
    versionMode: "prefix",
    cjkTitle: title,
  });
  if (extra === null) return 0;

  const off =
    seconds > 0 && typeof lengthSec === "number" && lengthSec > 0
      ? Math.abs(lengthSec - seconds)
      : seconds <= 0
        ? 0
        : 99;
  if (off > 3) return 0;

  if (artistMatchesCandidate(artist, artists, { tokenOverlap: false })) {
    return 2;
  }
  const bare = words((name || "").replace(/\s*[(（[][^)）\]]*[)）\]]/gu, ""));
  const exactBare =
    bare.length === want.length && bare.every((token, index) => token === want[index]);
  return seconds > 0 && off <= 2 && exactBare ? 1 : 0;
};

const stamp = (ms: number): string => {
  const safe = Math.max(0, Math.round(ms));
  const mins = Math.floor(safe / 60_000);
  const secs = (safe % 60_000) / 1_000;
  return `${String(mins).padStart(2, "0")}:${secs.toFixed(2).padStart(5, "0")}`;
};

const parseStampMs = (mins: string, secs: string): number =>
  Number.parseInt(mins, 10) * 60_000 +
  Math.round(Number.parseFloat(secs.replace(":", ".")) * 1_000);

const parseTtmlClockMs = (raw: string | undefined): number => {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (trimmed.endsWith("ms")) return Math.round(Number.parseFloat(trimmed.slice(0, -2)) || 0);
  if (trimmed.endsWith("s"))
    return Math.round((Number.parseFloat(trimmed.slice(0, -1)) || 0) * 1_000);
  const parts = trimmed.split(":");
  if (parts.length === 3) {
    return Math.round(
      (Number.parseInt(parts[0]!, 10) * 3600 +
        Number.parseInt(parts[1]!, 10) * 60 +
        Number.parseFloat(parts[2]!)) *
        1_000,
    );
  }
  if (parts.length === 2) {
    return Math.round((Number.parseInt(parts[0]!, 10) * 60 + Number.parseFloat(parts[1]!)) * 1_000);
  }
  const numeric = Number.parseFloat(trimmed);
  return Number.isFinite(numeric) ? Math.round(numeric * 1_000) : 0;
};

const formatTtmlClock = (ms: number): string => {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const mins = Math.floor((safe % 3_600_000) / 60_000);
  const secs = (safe % 60_000) / 1_000;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${secs.toFixed(3).padStart(6, "0")}`;
};

const decodeXmlEntities = (value: string): string =>
  value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replace(/&#(\d+);/gu, (_, n: string) => String.fromCodePoint(Number.parseInt(n, 10)))
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replaceAll("&amp;", "&");

const parseSimpleLrc = (text: string): Array<ParsedLine> => {
  const out: Array<ParsedLine> = [];
  for (const rawLine of text.split(/\r?\n/u)) {
    const tagMatches = [...rawLine.matchAll(/\[(\d+):(\d+(?:[.:]\d+)?)\]/gu)];
    if (tagMatches.length === 0) continue;
    const body = rawLine.replace(/\[(\d+):(\d+(?:[.:]\d+)?)\]/gu, "").trim();
    if (!body) continue;
    for (const tag of tagMatches) {
      const start = parseStampMs(tag[1]!, tag[2]!);
      const cues: Array<ParsedCue> = [];
      const cueMatches = [...body.matchAll(/<(\d+):(\d+(?:[.:]\d+)?)>([^<]*)/gu)];
      if (cueMatches.length > 0) {
        for (let i = 0; i < cueMatches.length; i++) {
          const cur = cueMatches[i]!;
          const next = cueMatches[i + 1];
          const wordText = cur[3] ?? "";
          if (!wordText) continue;
          const cueStart = parseStampMs(cur[1]!, cur[2]!);
          const cueEnd = next ? parseStampMs(next[1]!, next[2]!) : cueStart + 400;
          cues.push({ start: cueStart, end: Math.max(cueStart, cueEnd), word: wordText });
        }
      }
      const plainText = body.replace(/<\d+:\d+(?:[.:]\d+)?>/gu, "").trim();
      if (plainText.length > 0) {
        out.push({ start, end: start + 5_000, text: plainText, cues });
      }
    }
  }
  out.sort((a, b) => a.start - b.start);
  for (let i = 0; i < out.length; i++) {
    const line = out[i]!;
    if (line.cues.length > 0) {
      line.end = Math.max(...line.cues.map((c) => c.end));
    } else if (i + 1 < out.length) {
      line.end = Math.max(line.start + 500, out[i + 1]!.start);
    }
  }
  return out;
};

const stripLeadingTimestampTags = (line: string): string => {
  let result = line;
  while (TIMESTAMP_LINE_RE.test(result)) {
    result = result.replace(TIMESTAMP_LINE_RE, "");
  }
  return result;
};

const realLines = (text: string | null | undefined): Array<string> =>
  (text ?? "").split(/\r?\n/u).filter((line) => {
    const stripped = stripLeadingTimestampTags(line).trim();
    return (
      stripped.length > 0 &&
      !stripped.startsWith("{") &&
      !/^\s*(?:\[[^\]]*\])?\s*(?:作词|作曲|编曲|制作|词|曲)\s*[:：]/u.test(line)
    );
  });

const extractTtmlLines = (xml: string): Array<ParsedLine> => {
  const out: Array<ParsedLine> = [];
  const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/giu;
  for (const match of xml.matchAll(pRe)) {
    const attrs = match[1] ?? "";
    const beginMatch = /\bbegin="([^"]+)"/iu.exec(attrs);
    if (!beginMatch) continue;
    const endMatch = /\bend="([^"]+)"/iu.exec(attrs);
    const start = parseTtmlClockMs(beginMatch[1]);
    const end = endMatch ? parseTtmlClockMs(endMatch[1]) : start + 5_000;
    const inner = (match[2] ?? "")
      .replace(/<span\b[^>]*ttm:role="x-(?:roman|translation)"[^>]*>[\s\S]*?<\/span>/giu, "")
      .replace(/<[^>]+>/gu, "");
    const text = decodeXmlEntities(inner).replace(/\s+/gu, " ").trim();
    if (text.length > 0) {
      out.push({ start, end, text, cues: [] });
    }
  }
  return out;
};

const ttmlHasWordTiming = (xml: string): boolean => {
  const spanRe = /<span\b([^>]*)>([\s\S]*?)<\/span>/giu;
  for (const match of xml.matchAll(spanRe)) {
    const attrs = match[1] ?? "";
    if (!/\bbegin="[^"]+"/iu.test(attrs) || !/\bend="[^"]+"/iu.test(attrs)) continue;
    const body = (match[2] ?? "").replace(/<[^>]+>/gu, "").trim();
    if (body.length > 0) return true;
  }
  return false;
};

const normalizeTtmlClockTimes = (xml: string): string =>
  xml.replace(/\b(begin|end|dur)="([^"]+)"/giu, (_, attr: string, value: string) => {
    const ms = parseTtmlClockMs(value);
    return `${attr}="${formatTtmlClock(ms)}"`;
  });

// Capped n-gram overlap with a containment shortcut, used for reference lyric agreement.
const matchingCharRatio = (a: string, b: string, mode: "contained" | "ratio"): number => {
  if (!a || !b) return 0;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  if (mode === "contained" && long.includes(short)) return 1;
  // Cap length to avoid O(n*m) blowup on full-song plain text comparisons.
  const maxLen = 1200;
  const s1 = short.slice(0, maxLen);
  const s2 = long.slice(0, maxLen);
  const bGrams = new Map<string, number>();
  const step = s1.length >= 6 ? 2 : 1;
  const total = Math.max(1, s1.length - step + 1);
  for (let i = 0; i <= s2.length - step; i++) {
    const g = s2.slice(i, i + step);
    bGrams.set(g, (bGrams.get(g) ?? 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i <= s1.length - step; i++) {
    const g = s1.slice(i, i + step);
    const count = bGrams.get(g) ?? 0;
    if (count > 0) {
      hits += 1;
      bGrams.set(g, count - 1);
    }
  }
  if (mode === "contained") return hits / total;
  return (2 * hits) / (total + Math.max(1, s2.length - step + 1));
};

type ReferenceLyrics = ReadonlyArray<ParsedLine> | string | null;
type ReferenceSource = ReferenceLyrics | (() => ReferenceLyrics);

const readReference = (source: ReferenceSource): ReferenceLyrics =>
  typeof source === "function" ? source() : source;

const isTimedReference = (ref: ReferenceLyrics): boolean =>
  Array.isArray(ref) && ref.some((line) => line.start > 0);

const agrees = (lines: ReadonlyArray<ParsedLine>, reference: ReferenceLyrics): boolean | null => {
  const ours = lines
    .map((line) => [line.start, norm(line.text)] as const)
    .filter(([, text]) => text.length > 0);
  if (!reference || ours.length === 0) return null;
  if (!Array.isArray(reference) || !isTimedReference(reference)) {
    const plainRef =
      typeof reference === "string" ? reference : reference.map((l) => l.text).join("\n");
    return matchingCharRatio(ours.map(([, t]) => t).join(""), norm(plainRef), "ratio") >= 0.55;
  }
  const theirs = reference
    .map((line) => [line.start, line.end, norm(line.text)] as const)
    .filter(([, , text]) => text.length > 0);
  let counted = 0;
  let hits = 0;
  const offsets: Array<number> = [];
  for (const [start, text] of ours) {
    if (text.length < 4) continue;
    counted += 1;
    const found = theirs.filter(
      ([s, e, t]) =>
        s - 2_000 <= start && start <= e + 2_000 && matchingCharRatio(text, t, "contained") >= 0.72,
    );
    if (found.length > 0) {
      hits += 1;
      for (const [s, , t] of found) {
        if (t.slice(0, 4) === text.slice(0, 4)) offsets.push(start - s);
      }
    }
  }
  if (counted === 0 || hits < 0.6 * counted) return false;
  offsets.sort((a, b) => a - b);
  return offsets.length === 0 || Math.abs(offsets[Math.floor(offsets.length / 2)]!) <= 1_500;
};

const accept = (
  lines: ReadonlyArray<ParsedLine> | null,
  match: 0 | 1 | 2,
  reference: ReferenceLyrics,
): ReadonlyArray<ParsedLine> | null => {
  if (!lines || lines.length === 0 || match === 0) return null;
  if (match === 1 && !isTimedReference(reference)) return null;
  const verdict = agrees(lines, reference);
  return verdict === true || (verdict === null && match === 2) ? lines : null;
};

const lyricLines = (lines: Array<ParsedLine>, title?: string): Array<ParsedLine> | null => {
  const out: Array<ParsedLine> = [];
  const name = norm(title ?? "");
  for (const line of lines) {
    const text = line.text.trim();
    if (
      norm(text).length === 0 ||
      CREDIT_RE.test(text) ||
      NOTICE_RE.test(text) ||
      VOICE_TAG_RE.test(text) ||
      line.end - line.start < 100
    ) {
      continue;
    }
    if (
      out.length === 0 &&
      line.start < 15_000 &&
      (text.includes(" - ") ||
        (name.length > 0 && text.includes("-") && norm(text.split("-")[0]!).startsWith(name)))
    ) {
      continue;
    }
    if (out.length === 0 && line.start < 5_000 && name.length > 0 && norm(text) === name) {
      continue;
    }
    out.push(line);
  }
  return out.length >= 5 && out.some((l) => l.cues.length > 0) ? out : null;
};

const finishLines = (lines: Array<ParsedLine>, title?: string): Array<ParsedLine> | null => {
  lines.sort((a, b) => a.start - b.start);
  for (const line of lines) {
    line.end = line.cues.length > 0 ? Math.max(...line.cues.map((c) => c.end)) : line.start + 5_000;
    line.text = line.text.replace(/\s+/gu, " ").trim();
  }
  return lyricLines(lines, title);
};

const toElrc = (lines: ReadonlyArray<ParsedLine>): string =>
  `${lines
    .map((line) => {
      const body = line.cues.map((c) => `<${stamp(c.start)}>${c.word}`).join("");
      return `[${stamp(line.start)}]${body}<${stamp(line.end)}>`;
    })
    .join("\n")}\n`;

const escapeXmlText = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const escapeXmlAttr = (value: string): string =>
  escapeXmlText(value).replaceAll('"', "&quot;").replaceAll("'", "&apos;");

const toTtml = (lines: ReadonlyArray<ParsedLine>): string => {
  const hasWordTiming = lines.some((line) => line.cues.length > 0);
  const timing = hasWordTiming ? "Word" : "Line";
  const bodyLines = lines.map((line) => {
    const roma = line.romanization?.trim() ?? "";
    const romaAttr = roma.length > 0 ? ` grace:romanization="${escapeXmlAttr(roma)}"` : "";
    if (line.cues.length === 0) {
      return `      <p begin="${formatTtmlClock(line.start)}" end="${formatTtmlClock(line.end)}"${romaAttr}>${escapeXmlText(line.text)}</p>`;
    }
    const spans = line.cues
      .map((cue) => {
        const leadingSpace = /^\s/u.test(cue.word) ? " " : "";
        const trailingSpace = /\s$/u.test(cue.word) ? " " : "";
        const trimmed = cue.word.trim();
        if (trimmed.length === 0) return " ";
        return `${leadingSpace}<span begin="${formatTtmlClock(cue.start)}" end="${formatTtmlClock(cue.end)}">${escapeXmlText(trimmed)}</span>${trailingSpace}`;
      })
      .join("")
      .trim();
    return `      <p begin="${formatTtmlClock(line.start)}" end="${formatTtmlClock(line.end)}"${romaAttr}>${spans}</p>`;
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" xmlns:grace="https://grace.c-137.me/ns/lyrics" itunes:timing="${timing}">`,
    "  <body>",
    "    <div>",
    ...bodyLines,
    "    </div>",
    "  </body>",
    "</tt>",
    "",
  ].join("\n");
};

const parseTimedRomanizationLines = (
  raw: string,
): Array<{ readonly start: number; readonly text: string }> => {
  const out: Array<{ readonly start: number; readonly text: string }> = [];
  for (const rawLine of raw.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("{")) continue;
    const msHead = /^\[(\d+),(\d+)\](.*)$/u.exec(trimmed);
    if (msHead) {
      const start = Number.parseInt(msHead[1]!, 10);
      const text = (msHead[3] ?? "")
        .replace(/\(\d+,\d+(?:,\d+)?\)/gu, "")
        .replace(/<\d+,\d+,\d+>/gu, "")
        .replace(/<\d+:\d+(?:[.:]\d+)?>/gu, "")
        .replace(/\s+/gu, " ")
        .trim();
      if (text.length > 0 && !CREDIT_RE.test(text) && !NOTICE_RE.test(text)) {
        out.push({ start, text });
      }
      continue;
    }
    const tagMatches = [...trimmed.matchAll(/\[(\d+):(\d+(?:[.:]\d+)?)\]/gu)];
    if (tagMatches.length === 0) continue;
    const body = trimmed
      .replace(/\[(\d+):(\d+(?:[.:]\d+)?)\]/gu, "")
      .replace(/<\d+:\d+(?:[.:]\d+)?>/gu, "")
      .replace(/\s+/gu, " ")
      .trim();
    if (body.length === 0 || CREDIT_RE.test(body) || NOTICE_RE.test(body)) continue;
    for (const tag of tagMatches) {
      out.push({ start: parseStampMs(tag[1]!, tag[2]!), text: body });
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out;
};

const attachLineRomanizations = (
  lines: ReadonlyArray<ParsedLine>,
  raw: string | undefined,
): boolean => {
  if (!raw || raw.trim().length === 0 || lines.length === 0) return false;
  const entries = parseTimedRomanizationLines(raw);
  if (entries.length === 0) return false;
  const used = new Set<number>();
  let attached = false;
  for (const line of lines) {
    if (line.romanization !== undefined && line.romanization.length > 0) continue;
    const lineNorm = norm(line.text);
    let bestIdx = -1;
    let bestDiff = 751;
    for (let i = 0; i < entries.length; i++) {
      if (used.has(i)) continue;
      const diff = Math.abs(entries[i]!.start - line.start);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) continue;
    const candidate = entries[bestIdx]!.text;
    const candNorm = norm(candidate);
    if (candNorm.length === 0 || candNorm === lineNorm) continue;
    line.romanization = candidate;
    used.add(bestIdx);
    attached = true;
  }
  return attached;
};

const extractTtmlTransliterationLines = (
  xml: string,
): Array<{ readonly start: number; readonly text: string; readonly romanization: string }> => {
  const translitByKey = new Map<string, string>();
  const fallbackByKey = new Map<string, string>();
  const blockRe =
    /<(?:[a-z0-9_-]+:)?(translation|transliteration)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?\1>)/giu;
  const textRe = /<(?:[a-z0-9_-]+:)?text\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[a-z0-9_-]+:)?text>)/giu;
  for (const block of xml.matchAll(blockRe)) {
    const body = block[3];
    if (!body) continue;
    const tagKind = (block[1] ?? "").toLowerCase();
    const blockAttrs = block[2] ?? "";
    const lang = /\b(?:xml:)?lang="([^"]+)"/iu.exec(blockAttrs)?.[1]?.trim();
    const type = /\btype="([^"]+)"/iu.exec(blockAttrs)?.[1]?.trim().toLowerCase();
    const isTranslit = tagKind === "transliteration";
    const isRoman =
      isTranslit ||
      (lang !== undefined && /(?:^|-)latn(?:$|-)/iu.test(lang)) ||
      type === "pronunciation" ||
      type === "transliteration";
    if (!isRoman) continue;
    const target = isTranslit ? translitByKey : fallbackByKey;
    for (const item of body.matchAll(textRe)) {
      const textBody = item[2];
      if (!textBody) continue;
      const key = /\bfor="([^"]+)"/iu.exec(item[1] ?? "")?.[1];
      if (!key) continue;
      const value = decodeXmlEntities(textBody.replace(/<[^>]+>/gu, ""))
        .replace(/\s+/gu, " ")
        .trim();
      if (value.length > 0 && !target.has(key)) {
        target.set(key, value);
      }
    }
  }
  for (const [key, value] of fallbackByKey) {
    if (!translitByKey.has(key)) translitByKey.set(key, value);
  }

  const out: Array<{
    readonly start: number;
    readonly text: string;
    readonly romanization: string;
  }> = [];
  for (const match of xml.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/giu)) {
    const attrs = match[1] ?? "";
    const inner = match[2] ?? "";
    const beginMatch = /\bbegin="([^"]+)"/iu.exec(attrs);
    if (!beginMatch) continue;
    const start = parseTtmlClockMs(beginMatch[1]);
    const key = /\bitunes:key="([^"]+)"/iu.exec(attrs)?.[1];
    const attrRoma = /\bgrace:romanization="([^"]+)"/iu.exec(attrs)?.[1];
    const inlineRomaMatches = [
      ...inner.matchAll(/<span\b[^>]*ttm:role="x-roman"[^>]*>([\s\S]*?)<\/span>/giu),
    ]
      .map((m) =>
        decodeXmlEntities((m[1] ?? "").replace(/<[^>]+>/gu, ""))
          .replace(/\s+/gu, " ")
          .trim(),
      )
      .filter((part) => part.length > 0);
    const inlineRoma = inlineRomaMatches.length > 0 ? inlineRomaMatches.join(" ") : undefined;
    const romanization =
      inlineRoma ??
      (attrRoma !== undefined ? decodeXmlEntities(attrRoma).trim() : undefined) ??
      (key !== undefined ? translitByKey.get(key) : undefined);
    if (!romanization || romanization.length === 0) continue;
    const text = decodeXmlEntities(
      inner
        .replace(/<span\b[^>]*ttm:role="x-(?:roman|translation)"[^>]*>[\s\S]*?<\/span>/giu, "")
        .replace(/<[^>]+>/gu, ""),
    )
      .replace(/\s+/gu, " ")
      .trim();
    if (text.length === 0 || norm(romanization) === norm(text)) continue;
    out.push({ start, text, romanization });
  }
  return out;
};

const attachTtmlTransliterations = (lines: ReadonlyArray<ParsedLine>, xml: string): boolean => {
  const entries = extractTtmlTransliterationLines(xml);
  if (entries.length === 0 || lines.length === 0) return false;
  const used = new Set<number>();
  let attached = false;
  for (const line of lines) {
    if (line.romanization !== undefined && line.romanization.length > 0) continue;
    const lineNorm = norm(line.text);
    let bestIdx = -1;
    let bestScore = -1;
    for (let i = 0; i < entries.length; i++) {
      if (used.has(i)) continue;
      const entry = entries[i]!;
      const diff = Math.abs(entry.start - line.start);
      if (diff > 1_200) continue;
      const overlap = matchingCharRatio(lineNorm, norm(entry.text), "contained");
      if (overlap < 0.55 && diff > 500) continue;
      const score = overlap * 2_000 - diff;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) continue;
    const roma = entries[bestIdx]!.romanization;
    if (norm(roma) === lineNorm) continue;
    line.romanization = roma;
    used.add(bestIdx);
    attached = true;
  }
  return attached;
};

const HOMOGLYPHS: Readonly<Record<string, string>> = {
  а: "a",
  е: "e",
  о: "o",
  р: "p",
  с: "c",
  у: "y",
  х: "x",
  і: "i",
  ѕ: "s",
  ј: "j",
  А: "A",
  В: "B",
  Е: "E",
  К: "K",
  М: "M",
  Н: "H",
  О: "O",
  Р: "P",
  С: "C",
  Т: "T",
  Х: "X",
};

const replaceHomoglyphs = (value: string): string =>
  value.replace(/[аеорсухіѕјАВЕКМНОРСТХ]/gu, (ch) => HOMOGLYPHS[ch] ?? ch);

export const unwatermark = (input: string): string => {
  let text = input.replace(
    /([A-Za-z])(?:<[\d:.]+>)? ?<[\d:.]+>([аеорсухіѕј])(?=[\s<,.!?]|$)/gmu,
    "$1$2",
  );
  text = text.replace(/[A-Za-z\u0400-\u04ff']+/gu, (token) =>
    /[A-Za-z]/u.test(token) ? replaceHomoglyphs(token) : token,
  );
  text = text.replace(
    /(?<=[A-Za-z]<\/span>)(<span[^>]*>)([аеорсухіѕјА-Я])(?=<\/span>)|(<span[^>]*>)([аеорсухіѕј])(?=<\/span><span[^>]*>[A-Za-z])/gu,
    (_, openA?: string, chA?: string, openB?: string, chB?: string) =>
      `${openA ?? openB ?? ""}${replaceHomoglyphs(chA ?? chB ?? "")}`,
  );
  return text
    .split(/(?<=\n)/u)
    .filter((line) => !SECTION_RE.test(line.replace(CUES_RE, "").trim()))
    .join("");
};

const SWEARS = [
  "fuck",
  "fucks",
  "fucked",
  "fucker",
  "fuckers",
  "fucking",
  "fuckin'",
  "motherfucker",
  "motherfuckers",
  "motherfucking",
  "motherfuckin'",
  "shit",
  "shits",
  "shitty",
  "bullshit",
  "bitch",
  "bitches",
  "bitchin'",
  "damn",
  "goddamn",
  "dick",
  "dicks",
  "cock",
  "pussy",
  "ass",
  "asshole",
  "bastard",
  "hell",
  "nigga",
  "niggas",
  "hoe",
  "hoes",
  "whore",
  "slut",
  "piss",
  "pissed",
  "crap",
  "cunt",
] as const;

const IN_WORD_SRC = String.raw`(?:<\d+:\d+(?:[.:]\d+)?>|<\/span><span\b[^>]*>)`;
const HIDDEN_RE = new RegExp(
  String.raw`[\p{L}\p{N}'’*](?:[\p{L}\p{N}'’*]|${IN_WORD_SRC}(?=[\p{L}\p{N}'’*]))*`,
  "gu",
);
const IN_WORD_RE = new RegExp(IN_WORD_SRC, "gu");
const IN_WORD_SPLIT_RE = new RegExp(`(${IN_WORD_SRC})`, "u");
const STAMP_RE = /[[<](\d+):(\d+(?:[.:]\d+)?)[\]>]|\bbegin="([^"]+)"/gu;
const JOIN_RE = new RegExp(
  String.raw`(?<=[A-Za-z\u00c0-\u024f'])(<\d+:\d+[.:]\d+>|<\/span><span\b[^>]*>)(?=[A-Za-z\u00c0-\u024f])`,
  "gu",
);

const collectStamps = (text: string): Array<readonly [number, number]> => {
  const out: Array<readonly [number, number]> = [];
  for (const m of text.matchAll(STAMP_RE)) {
    const ms = m[3] ? parseTtmlClockMs(m[3]) : parseStampMs(m[1]!, m[2]!);
    out.push([m.index ?? 0, ms]);
  }
  return out;
};

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const fillHiddenSpan = (span: string, fit: string): string => {
  const pieces = span.split(IN_WORD_SPLIT_RE);
  const chars = pieces.filter((_, i) => i % 2 === 0).join("");
  if (chars.length === fit.length) {
    let idx = 0;
    return pieces
      .map((piece, i) => {
        if (i % 2 === 1) return piece;
        let rebuilt = "";
        for (const ch of piece) {
          rebuilt += ch === "*" ? (fit[idx] ?? ch) : ch;
          idx += 1;
        }
        return rebuilt;
      })
      .join("");
  }
  const firstTextIdx = pieces.findIndex((p, i) => i % 2 === 0 && p.length > 0);
  return pieces.map((piece, i) => (i === firstTextIdx ? fit : i % 2 === 1 ? piece : "")).join("");
};

const FIX_SPACE_WORD_RE = /[A-Za-z\u00c0-\u024f']+/gu;
const EMPTY_FIX_SPACE_SET: ReadonlySet<string> = new Set();

interface FixSpaceTokenIndex {
  readonly words: ReadonlySet<string>;
  readonly pairs: ReadonlySet<string>;
}

const EMPTY_FIX_SPACE_INDEX: FixSpaceTokenIndex = {
  words: EMPTY_FIX_SPACE_SET,
  pairs: EMPTY_FIX_SPACE_SET,
};

const isFixSpaceWordChar = (code: number): boolean =>
  (code >= 0x41 && code <= 0x5a) ||
  (code >= 0x61 && code <= 0x7a) ||
  (code >= 0xc0 && code <= 0x24f) ||
  code === 0x27;

const tokenizeFixSpaceWords = (value: string): Array<string> =>
  (value.replaceAll("’", "'").match(FIX_SPACE_WORD_RE) ?? []).map((w) => w.toLowerCase());

const buildFixSpaceIndex = (
  tokenLines: ReadonlyArray<ReadonlyArray<string>>,
): FixSpaceTokenIndex => {
  const words = new Set<string>();
  const pairs = new Set<string>();
  let prev: string | undefined;
  for (const lineTokens of tokenLines) {
    for (const word of lineTokens) {
      words.add(word);
      if (prev !== undefined) {
        pairs.add(`${prev}\0${word}`);
      }
      prev = word;
    }
  }
  return { words, pairs };
};

export const uncensor = (text: string, reference: ReferenceLyrics): string => {
  if (!text.includes("*")) return text;
  const matches = [...text.matchAll(HIDDEN_RE)].filter((m) => {
    const raw = m[0];
    if (!raw.includes("*")) return false;
    const plain = raw.replace(IN_WORD_RE, "");
    return /\p{L}/u.test(plain) || (plain.match(/\*/gu)?.length ?? 0) >= 2;
  });
  if (matches.length === 0) return text;
  const stamps = collectStamps(text);
  const timed = isTimedReference(reference);
  const tokens = (chunk: string): Array<string> =>
    chunk
      .replace(/<[^>]*>|\[[^\]]*\]/gu, " ")
      .replaceAll("’", "'")
      .match(/[\p{L}\p{N}']+/gu) ?? [];

  let out = "";
  let last = 0;
  for (const m of matches) {
    const startPos = m.index ?? 0;
    const word = m[0].replace(IN_WORD_RE, "").replaceAll("’", "'");
    if (!/\p{L}/u.test(word) && !reference) continue;
    let ms: number | null = null;
    for (const [pos, t] of stamps) {
      if (pos < startPos) ms = t;
      else break;
    }
    let near = "";
    let chunk = "";
    if (reference) {
      if (timed && Array.isArray(reference) && ms !== null) {
        near = reference
          .filter((l) => l.start - 2_000 <= ms! && ms! <= l.end + 2_000)
          .map((l) => l.text)
          .join(" ");
        const shown = stamps.filter(([, t]) => Math.abs(t - ms!) <= 3_000).map(([p]) => p);
        if (shown.length > 0) {
          chunk = text.slice(shown[0]!, Math.max(shown.at(-1)!, startPos + m[0].length) + 80);
        }
      } else {
        near = typeof reference === "string" ? reference : reference.map((l) => l.text).join("\n");
      }
    }
    const seen = new Set(tokens(chunk).map((t) => t.toLowerCase()));
    const parts = word.split(/(\*+)/u).filter((p) => p.length > 0);
    const exactSrc = parts
      .map((p) => (p.startsWith("*") ? `[\\p{L}]{${p.length}}` : escapeRegex(p)))
      .join("");
    const looseSrc = parts.map((p) => (p.startsWith("*") ? "[\\p{L}]+" : escapeRegex(p))).join("");
    const droppedGSrc = exactSrc.replace(/in(?:g|')$/u, "in['g]");
    let fits = new Map<string, string>();
    for (const src of [exactSrc, looseSrc, droppedGSrc]) {
      const re = new RegExp(`^${src}$`, "iu");
      fits = new Map();
      for (const tok of tokens(near)) {
        const key = tok.toLowerCase();
        if (!seen.has(key) && re.test(tok)) fits.set(key, tok);
      }
      if (fits.size > 0) break;
    }
    if (fits.size !== 1 && /\p{L}/u.test(word)) {
      for (const src of [exactSrc, droppedGSrc]) {
        const re = new RegExp(`^${src}$`, "iu");
        const swear = SWEARS.find((w) => re.test(w));
        if (swear !== undefined) {
          fits = new Map([[swear, swear]]);
          break;
        }
      }
    }
    if (fits.size !== 1) continue;
    let fit = [...fits.values()][0]!;
    if (fit.length !== word.length && /^[A-Z]/u.test(word)) {
      fit = fit[0]!.toUpperCase() + fit.slice(1);
    }
    out += text.slice(last, startPos) + fillHiddenSpan(m[0], fit);
    last = startPos + m[0].length;
  }
  return out + text.slice(last);
};

export const fixSpaces = (text: string, reference: ReferenceLyrics): string => {
  if (!reference) return text;
  let stamps: Array<readonly [number, number]> | undefined;
  let stampIdx = 0;
  let currentMs: number | null = null;
  let timed = false;
  let refLines:
    | ReadonlyArray<{
        readonly start: number;
        readonly end: number;
        readonly tokens: ReadonlyArray<string>;
      }>
    | undefined;
  let globalIndex: FixSpaceTokenIndex | undefined;
  let cachedMs: number | undefined;
  let cachedActive: Array<number> = [];
  let cachedIndex: FixSpaceTokenIndex | undefined;
  let out = "";
  let last = 0;

  const getGlobalIndex = (): FixSpaceTokenIndex => {
    if (globalIndex === undefined) {
      if (typeof reference === "string") {
        globalIndex = buildFixSpaceIndex([tokenizeFixSpaceWords(reference)]);
      } else {
        globalIndex = buildFixSpaceIndex((refLines ?? []).map((line) => line.tokens));
      }
    }
    return globalIndex;
  };

  const getWindowIndex = (ms: number): FixSpaceTokenIndex => {
    if (cachedMs === ms && cachedIndex !== undefined) return cachedIndex;
    const lines = refLines!;
    const active: Array<number> = [];
    let sameWindow = cachedIndex !== undefined;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (line.start <= ms && ms <= line.end) {
        if (sameWindow && cachedActive[active.length] !== i) {
          sameWindow = false;
        }
        active.push(i);
      }
    }
    if (sameWindow && active.length === cachedActive.length && cachedIndex !== undefined) {
      cachedMs = ms;
      return cachedIndex;
    }
    cachedMs = ms;
    cachedActive = active;
    if (active.length === 0) {
      cachedIndex = EMPTY_FIX_SPACE_INDEX;
    } else {
      cachedIndex = buildFixSpaceIndex(active.map((i) => lines[i]!.tokens));
    }
    return cachedIndex;
  };

  for (const m of text.matchAll(JOIN_RE)) {
    const pos = m.index ?? 0;
    let leftStart = pos;
    while (leftStart > 0 && isFixSpaceWordChar(text.charCodeAt(leftStart - 1))) {
      leftStart -= 1;
    }
    if (leftStart === pos) continue;
    const rightStart = pos + m[0].length;
    let rightEnd = rightStart;
    while (rightEnd < text.length && isFixSpaceWordChar(text.charCodeAt(rightEnd))) {
      rightEnd += 1;
    }
    if (rightEnd === rightStart) continue;

    if (stamps === undefined) {
      stamps = collectStamps(text);
      timed = isTimedReference(reference);
      if (Array.isArray(reference)) {
        const tokenized: Array<{
          readonly start: number;
          readonly end: number;
          readonly tokens: ReadonlyArray<string>;
        }> = [];
        for (const line of reference) {
          const tokens = tokenizeFixSpaceWords(line.text);
          if (tokens.length > 0) {
            tokenized.push({
              start: line.start - 2_000,
              end: line.end + 2_000,
              tokens,
            });
          }
        }
        refLines = tokenized;
      }
    }

    while (stampIdx < stamps.length && stamps[stampIdx]![0] < pos) {
      currentMs = stamps[stampIdx]![1];
      stampIdx += 1;
    }

    const index =
      timed && refLines !== undefined && currentMs !== null
        ? getWindowIndex(currentMs)
        : getGlobalIndex();
    const a = text.slice(leftStart, pos).toLowerCase();
    const b = text.slice(rightStart, rightEnd).toLowerCase();
    if (index.words.has(a + b)) continue;
    if (!index.pairs.has(`${a}\0${b}`)) continue;
    const at = pos + (m[1]!.startsWith("</span>") ? "</span>".length : 0);
    out += `${text.slice(last, at)} `;
    last = at;
  }
  return last === 0 ? text : out + text.slice(last);
};

const repair = (text: string, reference: ReferenceLyrics): string =>
  unwatermark(fixSpaces(uncensor(text, reference), reference));

interface ConcurrencyWaiter {
  grant: () => void;
}

const createSemaphore = () => {
  let active = 0;
  const waiters: Array<ConcurrencyWaiter> = [];
  const drain = (getLimit: () => number): void => {
    while (active < getLimit() && waiters.length > 0) {
      const waiter = waiters.shift()!;
      waiter.grant();
    }
  };
  const acquire = (getLimit: () => number, signal?: AbortSignal): Promise<(() => void) | null> => {
    if (signal?.aborted) return Promise.resolve(null);
    drain(getLimit);
    if (active < getLimit()) {
      active += 1;
      let released = false;
      return Promise.resolve(() => {
        if (released) return;
        released = true;
        active -= 1;
        drain(getLimit);
      });
    }
    return new Promise<(() => void) | null>((resolve) => {
      let settled = false;
      const waiter: ConcurrencyWaiter = {
        grant: () => {},
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        signal?.removeEventListener("abort", onAbort);
        resolve(null);
      };
      waiter.grant = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        active += 1;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          active -= 1;
          drain(getLimit);
        });
      };
      waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };
  return { acquire };
};

const requestSemaphore = createSemaphore();
const lookupSemaphore = createSemaphore();

const createFetchSignal = (
  parent: AbortSignal | undefined,
  timeoutMs: number,
): { readonly signal: AbortSignal; readonly cleanup: () => void } => {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parent?.reason);
  if (parent !== undefined) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new Error(`lyrics request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  timer.unref?.();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
};

const fetchBuffer = async (
  url: string,
  options?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string | Uint8Array;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<{ readonly status: number; readonly data: Buffer; readonly headers: Headers }> => {
  const timed = createFetchSignal(options?.signal, options?.timeoutMs ?? HTTP_TIMEOUT_MS);
  let releaseSlot: (() => void) | null = null;
  try {
    releaseSlot = await requestSemaphore.acquire(requestLimit, timed.signal);
    if (releaseSlot === null) {
      throw timed.signal.reason instanceof Error
        ? timed.signal.reason
        : new Error("lyrics request aborted");
    }
    const response = await fetch(url, {
      method: options?.method ?? "GET",
      headers: { "user-agent": UA, ...options?.headers },
      ...(options?.body === undefined ? {} : { body: options.body }),
      signal: timed.signal,
    });
    const data = Buffer.from(await response.arrayBuffer());
    return { status: response.status, data, headers: response.headers };
  } finally {
    releaseSlot?.();
    timed.cleanup();
  }
};

const fetchJson = async <T>(
  url: string,
  options?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<T | null> => {
  const res = await fetchBuffer(url, options);
  if (res.status < 200 || res.status >= 300) return null;
  const raw =
    res.data[0] === 0x1f && res.data[1] === 0x8b ? NodeZlib.gunzipSync(res.data) : res.data;
  return JSON.parse(raw.toString("utf8")) as T;
};

// NetEase + AMLL TTML DB

interface NeteasePayload {
  readonly pureMusic?: boolean;
  readonly lrc?: { readonly lyric?: string };
  readonly yrc?: { readonly lyric?: string };
  readonly romalrc?: { readonly lyric?: string };
  readonly yromalrc?: { readonly lyric?: string };
}

const findNeteaseSongId = async (
  artist: string,
  title: string,
  seconds: number,
  signal?: AbortSignal,
): Promise<number | null> => {
  const body = new URLSearchParams({ s: `${artist} ${title}`, type: "1", limit: "10" }).toString();
  const payload = await fetchJson<{
    readonly result?: {
      readonly songs?: ReadonlyArray<{
        readonly id?: number;
        readonly name?: string;
        readonly duration?: number;
        readonly artists?: ReadonlyArray<{ readonly name?: string }>;
      }>;
    };
  }>("https://music.163.com/api/search/get", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      referer: "https://music.163.com/",
    },
    body,
    ...(signal === undefined ? {} : { signal }),
  });
  const songs = payload?.result?.songs ?? [];
  const want = words(title);
  let best: { readonly extraLen: number; readonly off: number; readonly id: number } | null = null;
  for (const song of songs) {
    if (typeof song.id !== "number") continue;
    const extra = matchTitleTokens(words(song.name ?? ""), want, { versionMode: "exact" });
    if (extra === null) continue;
    const off = seconds > 0 ? Math.abs((song.duration ?? 0) / 1000 - seconds) : 0;
    if (off > 4) continue;
    const artistNames = (song.artists ?? []).map((a) => a.name ?? "");
    const named = artistMatchesCandidate(artist, artistNames, { tokenOverlap: true });
    if (!named && !(seconds > 0 && off <= 2 && extra.length === 0)) continue;
    if (
      best === null ||
      extra.length < best.extraLen ||
      (extra.length === best.extraLen && off < best.off)
    ) {
      best = { extraLen: extra.length, off, id: song.id };
    }
  }
  return best?.id ?? null;
};

const parseYrc = (yrc: string): Array<ParsedLine> | null => {
  const lines: Array<ParsedLine> = [];
  for (const raw of yrc.split(/\r?\n/u)) {
    const head = /^\[(\d+),(\d+)\]/u.exec(raw);
    if (!head) continue;
    const start = Number.parseInt(head[1]!, 10);
    const lineDur = Number.parseInt(head[2]!, 10);
    const cues: Array<ParsedCue> = [];
    for (const c of raw.slice(head[0].length).matchAll(/\((\d+),(\d+),\d+\)([^(]*)/gu)) {
      const word = c[3] ?? "";
      if (!word) continue;
      const cueStart = Number.parseInt(c[1]!, 10);
      const cueDur = Number.parseInt(c[2]!, 10);
      cues.push({ start: cueStart, end: cueStart + Math.max(0, cueDur), word });
    }
    if (cues.length === 0) continue;
    const lastCue = cues.at(-1)!;
    const end = Math.max(start + lineDur, lastCue.end);
    lines.push({
      start,
      end,
      text: cues
        .map((c) => c.word)
        .join("")
        .replace(/\s+/gu, " ")
        .trim(),
      cues,
    });
  }
  return lines.length >= 5 ? lines : null;
};

// LRCLIB

const fetchLrclib = async (
  artist: string,
  title: string,
  album: string,
  seconds: number,
  signal?: AbortSignal,
): Promise<{ readonly synced: string | null; readonly plain: string | null }> => {
  const fetchOptions = signal === undefined ? undefined : { signal };
  if (seconds > 0) {
    const exactUrl = `https://lrclib.net/api/get?${new URLSearchParams({
      artist_name: artist,
      track_name: title,
      album_name: album,
      duration: String(Math.round(seconds)),
    }).toString()}`;
    const exact = await fetchJson<{
      readonly syncedLyrics?: string | null;
      readonly plainLyrics?: string | null;
    }>(exactUrl, fetchOptions);
    if (exact && (exact.syncedLyrics || exact.plainLyrics)) {
      return { synced: exact.syncedLyrics ?? null, plain: exact.plainLyrics ?? null };
    }
  }
  const searchUrl = `https://lrclib.net/api/search?${new URLSearchParams({
    artist_name: artist,
    track_name: title,
  }).toString()}`;
  const hits =
    (await fetchJson<
      ReadonlyArray<{
        readonly trackName?: string;
        readonly artistName?: string;
        readonly duration?: number;
        readonly instrumental?: boolean;
        readonly syncedLyrics?: string | null;
        readonly plainLyrics?: string | null;
      }>
    >(searchUrl, fetchOptions)) ?? [];
  const want = words(title);
  const good = hits.filter((h) => {
    if (matchTitleTokens(words(h.trackName ?? ""), want, { versionMode: "none" }) === null) {
      return false;
    }
    const hasArtist = artistMatchesCandidate(artist, [h.artistName ?? ""], {
      tokenOverlap: true,
    });
    if (!hasArtist || h.instrumental) return false;
    return seconds <= 0 || Math.abs((h.duration ?? 0) - seconds) <= 3;
  });
  good.sort((a, b) => {
    const aSync = a.syncedLyrics ? 0 : 1;
    const bSync = b.syncedLyrics ? 0 : 1;
    if (aSync !== bSync) return aSync - bSync;
    return Math.abs((a.duration ?? 0) - seconds) - Math.abs((b.duration ?? 0) - seconds);
  });
  const top = good[0];
  return { synced: top?.syncedLyrics ?? null, plain: top?.plainLyrics ?? null };
};

// Unison & Better Lyrics (Word/Syllable TTML)

const fetchUnison = async (
  artist: string,
  title: string,
  seconds: number,
  reference: ReferenceSource,
  isrc?: string,
  signal?: AbortSignal,
): Promise<string | null> => {
  const queries: Array<Record<string, string>> = [];
  if (isrc) queries.push({ isrc });
  queries.push({ song: title, artist });
  const fetchOptions = signal === undefined ? undefined : { signal };
  for (const query of queries) {
    const answer = await fetchJson<{
      readonly success?: boolean;
      readonly data?: {
        readonly format?: string;
        readonly syncType?: string;
        readonly lyrics?: string;
        readonly song?: string;
        readonly artist?: string;
      };
    }>(
      `https://unison.betterlyrics.org/lyrics?${new URLSearchParams(query).toString()}`,
      fetchOptions,
    );
    const data = answer?.success ? answer.data : undefined;
    if (!data || data.format !== "ttml" || data.syncType !== "richsync" || !data.lyrics) continue;
    const text = data.lyrics;
    if (!/\bitunes:timing="Word"/iu.test(text) && !ttmlHasWordTiming(text)) continue;
    const durMatch = /<body\b[^>]*\bdur="([^"]+)"/iu.exec(text);
    const lengthSec = durMatch ? parseTtmlClockMs(durMatch[1]) / 1_000 : null;
    if (seconds > 0 && lengthSec !== null && Math.abs(lengthSec - seconds) > 3) continue;
    const match: 0 | 1 | 2 =
      "isrc" in query
        ? 2
        : sameSong(data.song ?? "", [data.artist ?? ""], lengthSec, title, artist, seconds);
    if (accept(extractTtmlLines(text), match, readReference(reference))) {
      return normalizeTtmlClockTimes(text);
    }
  }
  return null;
};

let lastBetterLyricsAtMs = 0;

/** @internal */
export const resetBetterLyricsThrottleForTest = (): void => {
  lastBetterLyricsAtMs = 0;
};

interface BetterLyricsResult {
  readonly level: "word" | "line";
  readonly ttml: string;
}

const fetchBetterLyrics = async (
  artist: string,
  title: string,
  album: string,
  seconds: number,
  reference: ReferenceSource,
  options?: { readonly signal?: AbortSignal; readonly throttleMode?: "wait" | "skip" },
): Promise<BetterLyricsResult | null> => {
  if (!isTimedReference(readReference(reference)) || seconds <= 0) return null;
  const now = Date.now();
  if (options?.throttleMode === "skip") {
    if (now - lastBetterLyricsAtMs < BETTER_LYRICS_THROTTLE_MS) return null;
    lastBetterLyricsAtMs = now;
  } else {
    const wait = lastBetterLyricsAtMs + BETTER_LYRICS_THROTTLE_MS - now;
    if (wait > 0 && wait <= BETTER_LYRICS_THROTTLE_MS) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    lastBetterLyricsAtMs = Date.now();
  }
  const answer = await fetchJson<{ readonly ttml?: string }>(
    `https://api.betterlyrics.org/getLyrics?${new URLSearchParams({
      s: title,
      a: artist,
      al: album,
      d: String(Math.round(seconds)),
    }).toString()}`,
    options?.signal === undefined ? undefined : { signal: options.signal },
  );
  const text = answer?.ttml ?? "";
  if (!text) return null;
  const isWord = /\bitunes:timing="(?:Word|Syllable)"/iu.test(text) || ttmlHasWordTiming(text);
  const parsedLines = extractTtmlLines(text);
  const isLine = /\bitunes:timing="Line"/iu.test(text) || parsedLines.length >= 5;
  if (!isWord && !isLine) return null;
  const durMatch = /<body\b[^>]*\bdur="([^"]+)"/iu.exec(text);
  const lengthSec = durMatch ? parseTtmlClockMs(durMatch[1]) / 1_000 : null;
  if (lengthSec === null || Math.abs(lengthSec - seconds) > 3) return null;
  if (accept(parsedLines, 1, readReference(reference))) {
    return {
      level: isWord ? "word" : "line",
      ttml: normalizeTtmlClockTimes(
        text.replace(/itunes:timing="Syllable"/iu, 'itunes:timing="Word"'),
      ),
    };
  }
  return null;
};

// Kugou KRC (XOR + zlib, word-timed)

const KRC_KEY = Buffer.from([
  0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69,
]);

export const decryptKrc = (raw: Buffer): string => {
  const xored = Buffer.allocUnsafe(Math.max(0, raw.length - 4));
  for (let i = 4; i < raw.length; i++) {
    xored[i - 4] = raw[i]! ^ KRC_KEY[(i - 4) % 16]!;
  }
  return NodeZlib.inflateSync(xored).toString("utf8");
};

const parseKrcLanguageRomanizations = (text: string): ReadonlyArray<string> | null => {
  const match = /^\[language:([^\]]+)\]/mu.exec(text);
  if (!match?.[1]) return null;
  try {
    const decoded = JSON.parse(Buffer.from(match[1].trim(), "base64").toString("utf8")) as {
      readonly content?: ReadonlyArray<{
        readonly type?: number;
        readonly lyricContent?: ReadonlyArray<ReadonlyArray<string>>;
      }>;
    };
    const romaEntry = decoded.content?.find(
      (entry) => entry.type === 1 && Array.isArray(entry.lyricContent),
    );
    if (!romaEntry?.lyricContent) return null;
    return romaEntry.lyricContent.map((row) =>
      Array.isArray(row) ? row.join(" ").replace(/\s+/gu, " ").trim() : "",
    );
  } catch {
    return null;
  }
};

const parseKrc = (text: string): Array<ParsedLine> => {
  const krcRomanizations = parseKrcLanguageRomanizations(text);
  const lines: Array<ParsedLine> = [];
  let lineIndex = 0;
  for (const raw of text.split(/\r?\n/u)) {
    const head = /^\[(\d+),(\d+)\]/u.exec(raw);
    if (!head) continue;
    const currentIndex = lineIndex;
    lineIndex += 1;
    const start = Number.parseInt(head[1]!, 10);
    const cues: Array<ParsedCue> = [];
    for (const m of raw.slice(head[0].length).matchAll(/<(\d+),(\d+),\d+>([^<]*)/gu)) {
      const word = m[3] ?? "";
      if (!word) continue;
      const offset = Number.parseInt(m[1]!, 10);
      const dur = Number.parseInt(m[2]!, 10);
      cues.push({ start: start + offset, end: start + offset + dur, word });
    }
    if (cues.length > 0) {
      const lineText = cues.map((c) => c.word).join("");
      const candidateRoma = krcRomanizations?.[currentIndex];
      const romanization =
        candidateRoma !== undefined &&
        candidateRoma.length > 0 &&
        norm(candidateRoma) !== norm(lineText)
          ? candidateRoma
          : undefined;
      lines.push({
        start,
        end: 0,
        text: lineText,
        cues,
        ...(romanization !== undefined ? { romanization } : {}),
      });
    }
  }
  return lines;
};

const fetchKugou = async (
  artist: string,
  title: string,
  seconds: number,
  reference: ReferenceSource,
  signal?: AbortSignal,
): Promise<ReadonlyArray<ParsedLine> | null> => {
  const fetchOptions = signal === undefined ? undefined : { signal };
  const found = await fetchJson<{
    readonly data?: {
      readonly info?: ReadonlyArray<{
        readonly songname?: string;
        readonly singername?: string;
        readonly duration?: number;
        readonly hash?: string;
      }>;
    };
  }>(
    `http://mobilecdn.kugou.com/api/v3/search/song?${new URLSearchParams({
      format: "json",
      keyword: `${artist} ${title}`,
      page: "1",
      pagesize: "10",
      showtype: "1",
    }).toString()}`,
    fetchOptions,
  );
  for (const song of (found?.data?.info ?? []).slice(0, 10)) {
    if (!song.hash || !song.duration) continue;
    const match = sameSong(
      song.songname ?? "",
      (song.singername ?? "").split(/、|, /u),
      song.duration,
      title,
      artist,
      seconds,
    );
    if (match === 0) continue;
    const candResp = await fetchJson<{
      readonly candidates?: ReadonlyArray<{
        readonly id?: string;
        readonly accesskey?: string;
        readonly song?: string;
        readonly singer?: string;
        readonly duration?: number;
      }>;
    }>(
      `https://krcs.kugou.com/search?${new URLSearchParams({
        ver: "1",
        man: "yes",
        client: "mobi",
        keyword: "",
        duration: String(song.duration * 1000),
        hash: song.hash,
        album_audio_id: "",
      }).toString()}`,
      fetchOptions,
    );
    for (const cand of (candResp?.candidates ?? []).slice(0, 2)) {
      if (!cand.id || !cand.accesskey) continue;
      const cmatch = sameSong(
        cand.song || song.songname || "",
        [cand.singer ?? ""],
        (cand.duration ?? 0) / 1000,
        title,
        artist,
        seconds,
      );
      if (cmatch === 0) continue;
      const body = await fetchJson<{ readonly content?: string }>(
        `https://lyrics.kugou.com/download?${new URLSearchParams({
          ver: "1",
          client: "pc",
          id: cand.id,
          accesskey: cand.accesskey,
          fmt: "krc",
          charset: "utf8",
        }).toString()}`,
        fetchOptions,
      );
      if (!body?.content) continue;
      const decrypted = decryptKrc(Buffer.from(body.content, "base64"));
      const lines = accept(
        finishLines(parseKrc(decrypted), title),
        Math.min(match, cmatch) as 0 | 1 | 2,
        readReference(reference),
      );
      if (lines) return lines;
    }
  }
  return null;
};

// QQ Music QRC (custom Triple DES + zlib, word-timed)

const QRC_KEY = Buffer.from("!@#)(*$%123ZXC!@!@#)(NHL", "ascii");
const IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64,
  56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53,
  45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];
const FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37,
  5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2,
  42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];
const E_TBL = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19,
  20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];
const P_TBL = [
  16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13,
  30, 6, 22, 11, 4, 25,
];
const PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60,
  52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21,
  13, 5, 28, 20, 12, 4,
];
const PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52,
  31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const S_BOXES = [
  "14 4 13 1 2 15 11 8 3 10 6 12 5 9 0 7 0 15 7 4 14 2 13 1 10 6 12 11 9 5 3 8 4 1 14 8 13 6 2 11 15 12 9 7 3 10 5 0 15 12 8 2 4 9 1 7 5 11 3 14 10 0 6 13",
  "15 1 8 14 6 11 3 4 9 7 2 13 12 0 5 10 3 13 4 7 15 2 8 15 12 0 1 10 6 9 11 5 0 14 7 11 10 4 13 1 5 8 12 6 9 3 2 15 13 8 10 1 3 15 4 2 11 6 7 12 0 5 14 9",
  "10 0 9 14 6 3 15 5 1 13 12 7 11 4 2 8 13 7 0 9 3 4 6 10 2 8 5 14 12 11 15 1 13 6 4 9 8 15 3 0 11 1 2 12 5 10 14 7 1 10 13 0 6 9 8 7 4 15 14 3 11 5 2 12",
  "7 13 14 3 0 6 9 10 1 2 8 5 11 12 4 15 13 8 11 5 6 15 0 3 4 7 2 12 1 10 14 9 10 6 9 0 12 11 7 13 15 1 3 14 5 2 8 4 3 15 0 6 10 10 13 8 9 4 5 11 12 7 2 14",
  "2 12 4 1 7 10 11 6 8 5 3 15 13 0 14 9 14 11 2 12 4 7 13 1 5 0 15 10 3 9 8 6 4 2 1 11 10 13 7 8 15 9 12 5 6 3 0 14 11 8 12 7 1 14 2 13 6 15 0 9 10 4 5 3",
  "12 1 10 15 9 2 6 8 0 13 3 4 14 7 5 11 10 15 4 2 7 12 9 5 6 1 13 14 0 11 3 8 9 14 15 5 2 8 12 3 7 0 4 10 1 13 11 6 4 3 2 12 9 5 15 10 11 14 1 7 6 0 8 13",
  "4 11 2 14 15 0 8 13 3 12 9 7 5 10 6 1 13 0 11 7 4 9 1 10 14 3 5 12 2 15 8 6 1 4 11 13 12 3 7 14 10 15 6 8 0 5 9 2 6 11 13 8 1 4 10 7 9 5 0 15 14 2 3 12",
  "13 2 8 4 6 15 11 1 10 9 3 14 5 0 12 7 1 15 13 8 10 3 7 4 12 5 6 11 0 14 9 2 7 11 4 1 9 12 14 2 0 6 10 13 15 3 5 8 2 1 14 7 4 10 8 13 15 12 9 0 3 5 6 11",
].map((row) => row.split(" ").map((n) => Number.parseInt(n, 10)));

const permuteBig = (value: bigint, table: ReadonlyArray<number>, width: number): bigint => {
  let out = 0n;
  for (const pos of table) {
    out = (out << 1n) | ((value >> BigInt(width - pos)) & 1n);
  }
  return out;
};

const readQrcBlock = (buf: Buffer, offset: number): bigint => {
  const hi = buf.readUInt32LE(offset);
  const lo = buf.readUInt32LE(offset + 4);
  return (BigInt(hi) << 32n) | BigInt(lo);
};

const buildQrcSubkeys = (keyBuf: Buffer, offset: number): Array<bigint> => {
  const cd = permuteBig(readQrcBlock(keyBuf, offset), PC1, 64);
  let c = cd >> 28n;
  let d = cd & 0xfffffffn;
  const keys: Array<bigint> = [];
  for (const shift of SHIFTS) {
    const s = BigInt(shift);
    c = ((c << s) | (c >> (28n - s))) & 0xfffffffn;
    d = ((d << s) | (d >> (28n - s))) & 0xfffffffn;
    let key = permuteBig(c, PC2.slice(0, 24), 28);
    for (const pos of PC2.slice(24)) {
      key = (key << 1n) | (((d << 4n) >> BigInt(59 - pos)) & 1n);
    }
    keys.push(key);
  }
  return keys;
};

type QrcRoundKey = {
  readonly hi: number;
  readonly lo: number;
};

type BytePermuteTables = {
  readonly hi: ReadonlyArray<Uint32Array>;
  readonly lo: ReadonlyArray<Uint32Array>;
};

const buildBytePermuteTables = (table: ReadonlyArray<number>): BytePermuteTables => {
  const hi = Array.from({ length: 8 }, () => new Uint32Array(256));
  const lo = Array.from({ length: 8 }, () => new Uint32Array(256));
  for (let p = 0; p < 64; p++) {
    const src = table[p]! - 1;
    const byteIndex = src >> 3;
    const srcBit = 7 - (src & 7);
    const outBit = p < 32 ? 1 << (31 - p) : 1 << (31 - (p - 32));
    for (let v = 0; v < 256; v++) {
      if (((v >>> srcBit) & 1) === 0) continue;
      if (p < 32) hi[byteIndex]![v]! |= outBit;
      else lo[byteIndex]![v]! |= outBit;
    }
  }
  return { hi, lo };
};

const IP_TABLES = buildBytePermuteTables(IP);
const FP_TABLES = buildBytePermuteTables(FP);

const buildExpandTables = (): BytePermuteTables => {
  const hi = Array.from({ length: 4 }, () => new Uint32Array(256));
  const lo = Array.from({ length: 4 }, () => new Uint32Array(256));
  for (let q = 0; q < 48; q++) {
    const src = E_TBL[q]! - 1;
    const byteIndex = src >> 3;
    const srcBit = 7 - (src & 7);
    const outBit = q < 24 ? 1 << (23 - q) : 1 << (23 - (q - 24));
    for (let v = 0; v < 256; v++) {
      if (((v >>> srcBit) & 1) === 0) continue;
      if (q < 24) hi[byteIndex]![v]! |= outBit;
      else lo[byteIndex]![v]! |= outBit;
    }
  }
  return { hi, lo };
};

const EXPAND_TABLES = buildExpandTables();

// SP tables combine each S-box with P and are indexed directly by the 6-bit
// S-box input (row/column bit remapping is folded into the table build).
const SP_TABLES = S_BOXES.map((box, boxIndex) => {
  const table = new Uint32Array(64);
  const firstSource = boxIndex * 4 + 1;
  for (let six = 0; six < 64; six++) {
    const idx = (six & 0x20) | ((six & 1) << 4) | ((six >> 1) & 0xf);
    const sVal = box[idx]!;
    let out = 0;
    for (let q = 0; q < 32; q++) {
      const src = P_TBL[q]!;
      if (src < firstSource || src > firstSource + 3) continue;
      const bit = 3 - (src - firstSource);
      if (((sVal >>> bit) & 1) === 0) continue;
      out |= 1 << (31 - q);
    }
    table[six] = out >>> 0;
  }
  return table;
});

const SP0 = SP_TABLES[0]!;
const SP1 = SP_TABLES[1]!;
const SP2 = SP_TABLES[2]!;
const SP3 = SP_TABLES[3]!;
const SP4 = SP_TABLES[4]!;
const SP5 = SP_TABLES[5]!;
const SP6 = SP_TABLES[6]!;
const SP7 = SP_TABLES[7]!;

const IP_HI = IP_TABLES.hi;
const IP_LO = IP_TABLES.lo;
const FP_HI = FP_TABLES.hi;
const FP_LO = FP_TABLES.lo;
const E_HI = EXPAND_TABLES.hi;
const E_LO = EXPAND_TABLES.lo;

const toQrcRoundKey = (key: bigint): QrcRoundKey => ({
  hi: Number((key >> 24n) & 0xffffffn),
  lo: Number(key & 0xffffffn),
});

let cachedQrcKeys: readonly QrcRoundKey[] | null = null;
const getQrcRoundKeys = (): readonly QrcRoundKey[] => {
  if (cachedQrcKeys === null) {
    const k1 = buildQrcSubkeys(QRC_KEY, 0);
    const k2 = buildQrcSubkeys(QRC_KEY, 8);
    const k3 = buildQrcSubkeys(QRC_KEY, 16);
    // FP and IP are inverses, so the three chained DES passes collapse into
    // one IP, 48 rounds, and one FP.
    cachedQrcKeys = [...k3]
      .reverse()
      .concat(k2, [...k1].reverse())
      .map(toQrcRoundKey);
  }
  return cachedQrcKeys;
};

export const decryptQrcBytes = (hexText: string): Buffer => {
  const data = Buffer.from(hexText, "hex");
  const usable = data.length - (data.length % 8);
  const out = Buffer.allocUnsafe(usable);
  const keys = getQrcRoundKeys();
  for (let offset = 0; offset < usable; offset += 8) {
    const hiIn = data.readUInt32LE(offset);
    const loIn = data.readUInt32LE(offset + 4);
    const h0 = (hiIn >>> 24) & 0xff;
    const h1 = (hiIn >>> 16) & 0xff;
    const h2 = (hiIn >>> 8) & 0xff;
    const h3 = hiIn & 0xff;
    const l0 = (loIn >>> 24) & 0xff;
    const l1 = (loIn >>> 16) & 0xff;
    const l2 = (loIn >>> 8) & 0xff;
    const l3 = loIn & 0xff;
    let left =
      IP_HI[0]![h0]! ^
      IP_HI[1]![h1]! ^
      IP_HI[2]![h2]! ^
      IP_HI[3]![h3]! ^
      IP_HI[4]![l0]! ^
      IP_HI[5]![l1]! ^
      IP_HI[6]![l2]! ^
      IP_HI[7]![l3]!;
    let right =
      IP_LO[0]![h0]! ^
      IP_LO[1]![h1]! ^
      IP_LO[2]![h2]! ^
      IP_LO[3]![h3]! ^
      IP_LO[4]![l0]! ^
      IP_LO[5]![l1]! ^
      IP_LO[6]![l2]! ^
      IP_LO[7]![l3]!;
    for (let r = 0; r < keys.length; r++) {
      const key = keys[r]!;
      const r0 = (right >>> 24) & 0xff;
      const r1 = (right >>> 16) & 0xff;
      const r2 = (right >>> 8) & 0xff;
      const r3 = right & 0xff;
      const xHi = E_HI[0]![r0]! ^ E_HI[1]![r1]! ^ E_HI[2]![r2]! ^ E_HI[3]![r3]! ^ key.hi;
      const xLo = E_LO[0]![r0]! ^ E_LO[1]![r1]! ^ E_LO[2]![r2]! ^ E_LO[3]![r3]! ^ key.lo;
      const f =
        SP0[(xHi >>> 18) & 0x3f]! ^
        SP1[(xHi >>> 12) & 0x3f]! ^
        SP2[(xHi >>> 6) & 0x3f]! ^
        SP3[xHi & 0x3f]! ^
        SP4[(xLo >>> 18) & 0x3f]! ^
        SP5[(xLo >>> 12) & 0x3f]! ^
        SP6[(xLo >>> 6) & 0x3f]! ^
        SP7[xLo & 0x3f]!;
      const nextRight = left ^ f;
      left = right;
      right = nextRight;
      // Each DES pass ends with R||L before FP, so swap halves between the
      // chained passes instead of running IP/FP in between.
      if ((r & 15) === 15 && r + 1 < keys.length) {
        const swap = left;
        left = right;
        right = swap;
      }
    }
    const ph0 = (right >>> 24) & 0xff;
    const ph1 = (right >>> 16) & 0xff;
    const ph2 = (right >>> 8) & 0xff;
    const ph3 = right & 0xff;
    const pl0 = (left >>> 24) & 0xff;
    const pl1 = (left >>> 16) & 0xff;
    const pl2 = (left >>> 8) & 0xff;
    const pl3 = left & 0xff;
    const outHi =
      (FP_HI[0]![ph0]! ^
        FP_HI[1]![ph1]! ^
        FP_HI[2]![ph2]! ^
        FP_HI[3]![ph3]! ^
        FP_HI[4]![pl0]! ^
        FP_HI[5]![pl1]! ^
        FP_HI[6]![pl2]! ^
        FP_HI[7]![pl3]!) >>>
      0;
    const outLo =
      (FP_LO[0]![ph0]! ^
        FP_LO[1]![ph1]! ^
        FP_LO[2]![ph2]! ^
        FP_LO[3]![ph3]! ^
        FP_LO[4]![pl0]! ^
        FP_LO[5]![pl1]! ^
        FP_LO[6]![pl2]! ^
        FP_LO[7]![pl3]!) >>>
      0;
    out.writeUInt32LE(outHi, offset);
    out.writeUInt32LE(outLo, offset + 4);
  }
  return out;
};

export const decryptQrc = (hexText: string): string =>
  NodeZlib.inflateSync(decryptQrcBytes(hexText)).toString("utf8");

const parseQrc = (text: string): Array<ParsedLine> => {
  const lines: Array<ParsedLine> = [];
  for (const raw of text.split(/\r?\n/u)) {
    const head = /^\s*\[(\d+),(\d+)\]/u.exec(raw);
    if (!head) continue;
    const cues: Array<ParsedCue> = [];
    for (const m of raw
      .slice(head[0].length)
      .matchAll(/((?:(?!\(\d+,\d+\)).)*)\((\d+),(\d+)\)/gu)) {
      const word = m[1] ?? "";
      if (!word) continue;
      const start = Number.parseInt(m[2]!, 10);
      const dur = Number.parseInt(m[3]!, 10);
      cues.push({ start, end: start + dur, word });
    }
    if (cues.length > 0) {
      lines.push({
        start: Number.parseInt(head[1]!, 10),
        end: 0,
        text: cues.map((c) => c.word).join(""),
        cues,
      });
    }
  }
  return lines;
};

const fetchQq = async (
  artist: string,
  title: string,
  seconds: number,
  reference: ReferenceSource,
  signal?: AbortSignal,
): Promise<ReadonlyArray<ParsedLine> | null> => {
  const fetchOptions =
    signal === undefined
      ? { headers: { referer: "https://y.qq.com/" } }
      : { headers: { referer: "https://y.qq.com/" }, signal };
  const found = await fetchJson<{
    readonly data?: {
      readonly song?: {
        readonly list?: ReadonlyArray<{
          readonly songid?: number;
          readonly songname?: string;
          readonly interval?: number;
          readonly singer?: ReadonlyArray<{ readonly name?: string }>;
        }>;
      };
    };
  }>(
    `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?${new URLSearchParams({
      format: "json",
      p: "1",
      n: "10",
      w: `${artist} ${title}`,
    }).toString()}`,
    fetchOptions,
  );
  let tried = 0;
  for (const song of found?.data?.song?.list ?? []) {
    if (typeof song.songid !== "number") continue;
    const match = sameSong(
      song.songname ?? "",
      (song.singer ?? []).map((s) => s.name ?? ""),
      song.interval,
      title,
      artist,
      seconds,
    );
    if (match === 0 || tried >= 2) continue;
    tried += 1;
    const answer = await fetchJson<{
      readonly req?: {
        readonly data?: { readonly qrc?: number; readonly lyric?: string; readonly roma?: string };
      };
    }>("https://u.y.qq.com/cgi-bin/musicu.fcg", {
      method: "POST",
      headers: { referer: "https://y.qq.com/", "content-type": "application/json" },
      ...(signal === undefined ? {} : { signal }),
      body: JSON.stringify({
        comm: { ct: "19", cv: "1859", uin: "0" },
        req: {
          module: "music.musichallSong.PlayLyricInfo",
          method: "GetPlayLyricInfo",
          param: {
            songID: song.songid,
            qrc: 1,
            trans: 0,
            roma: 1,
            crypt: 1,
            type: 0,
            ct: 19,
            cv: 1859,
          },
        },
      }),
    });
    const data = answer?.req?.data;
    if (data?.qrc !== 1 || !data.lyric) continue;
    const content = decryptQrc(data.lyric);
    const lyricAttr = /LyricContent="([\s\S]*?)"\s*\/>/u.exec(content);
    const rawQrc = lyricAttr ? decodeXmlEntities(lyricAttr[1]!) : content;
    const parsed = parseQrc(rawQrc);
    if (data.roma && data.roma.length > 0) {
      try {
        const romaContent = decryptQrc(data.roma);
        const romaAttr = /LyricContent="([\s\S]*?)"\s*\/>/u.exec(romaContent);
        const rawRoma = romaAttr ? decodeXmlEntities(romaAttr[1]!) : romaContent;
        attachLineRomanizations(parsed, rawRoma);
      } catch {
        // Ignore malformed optional QQ romanization payloads.
      }
    }
    const lines = accept(finishLines(parsed, title), match, readReference(reference));
    if (lines) return lines;
  }
  return null;
};

// Zing MP3 (Vietnamese word-timed)

const ZING_KEY = "X5BM3w8N7MKozC0B85o4KMlzLZKhV00y";
const ZING_SECRET = "acOrvUS15XRW2o9JksiK1KgQ6Vbds8ZW";
const ZING_VERSION = "1.22.4";
const ZING_SIGNED = new Set(["ctime", "id", "type", "page", "count", "version"]);
let zingCookieHeader: string | null = null;

const zingApi = async <T>(
  path: string,
  params: Record<string, string>,
  signal?: AbortSignal,
): Promise<T | null> => {
  if (zingCookieHeader === null) {
    const landing = await fetchBuffer(
      "https://zingmp3.vn/",
      signal === undefined ? undefined : { signal },
    );
    const setCookies = landing.headers.getSetCookie?.() ?? [];
    const pairs = setCookies
      .map((entry) => entry.split(";")[0]?.trim() ?? "")
      .filter((p) => p.length > 0);
    zingCookieHeader = pairs.join("; ");
  }
  const allParams: Record<string, string> = {
    ...params,
    ctime: String(Math.floor(Date.now() / 1_000)),
    version: ZING_VERSION,
  };
  const signedPayload = Object.keys(allParams)
    .filter((k) => ZING_SIGNED.has(k) && allParams[k] !== "")
    .sort()
    .map((k) => `${k}=${allParams[k]!}`)
    .join("");
  const sha = NodeCrypto.createHash("sha256").update(signedPayload).digest("hex");
  allParams.sig = NodeCrypto.createHmac("sha512", ZING_SECRET)
    .update(path + sha)
    .digest("hex");
  allParams.apiKey = ZING_KEY;
  const answer = await fetchJson<{
    readonly err?: number;
    readonly data?: T;
  }>(`https://zingmp3.vn${path}?${new URLSearchParams(allParams).toString()}`, {
    headers: zingCookieHeader ? { cookie: zingCookieHeader } : {},
    ...(signal === undefined ? {} : { signal }),
  });
  if (!answer || answer.err !== 0) return null;
  return answer.data ?? null;
};

const fetchZing = async (
  artist: string,
  title: string,
  seconds: number,
  reference: ReferenceSource,
  signal?: AbortSignal,
): Promise<ReadonlyArray<ParsedLine> | null> => {
  const found = await zingApi<{
    readonly items?: ReadonlyArray<{
      readonly encodeId?: string;
      readonly title?: string;
      readonly artistsNames?: string;
      readonly duration?: number;
    }>;
  }>("/api/v2/search", { q: `${artist} ${title}`, type: "song", page: "1", count: "10" }, signal);
  let tried = 0;
  for (const song of (found?.items ?? []).slice(0, 10)) {
    if (!song.encodeId) continue;
    const match = sameSong(
      song.title ?? "",
      (song.artistsNames ?? "").split(/,\s*/u),
      song.duration,
      title,
      artist,
      seconds,
    );
    if (match === 0 || tried >= 2) continue;
    tried += 1;
    const lyricData = await zingApi<{
      readonly sentences?: ReadonlyArray<{
        readonly words?: ReadonlyArray<{
          readonly startTime?: number;
          readonly endTime?: number;
          readonly data?: string;
        }>;
      }>;
    }>("/api/v2/lyric/get/lyric", { id: song.encodeId }, signal);
    const lines: Array<ParsedLine> = [];
    for (const sentence of lyricData?.sentences ?? []) {
      const cues: Array<ParsedCue> = (sentence.words ?? [])
        .filter((w) => typeof w.data === "string" && w.data.trim().length > 0)
        .map((w) => ({
          start: w.startTime ?? 0,
          end: w.endTime ?? 0,
          word: w.data!,
        }));
      for (let i = 0; i + 1 < cues.length; i++) {
        cues[i]!.word = `${cues[i]!.word.trimEnd()} `;
      }
      if (cues.length > 0) {
        lines.push({
          start: cues[0]!.start,
          end: 0,
          text: cues.map((c) => c.word).join(""),
          cues,
        });
      }
    }
    const accepted = accept(finishLines(lines, title), match, readReference(reference));
    if (accepted) return accepted;
  }
  return null;
};

// NhacCuaTui (Vietnamese line-synced LRC, Nuxt + RC4)

const NCT_KEY = Buffer.from("Lyr1cjust4nct", "ascii");

const rc4 = (key: Buffer, data: Buffer): Buffer => {
  const box = new Uint8Array(256);
  for (let i = 0; i < 256; i++) box[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + box[i]! + key[i % key.length]!) & 0xff;
    const tmp = box[i]!;
    box[i] = box[j]!;
    box[j] = tmp;
  }
  const out = Buffer.allocUnsafe(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + box[i]!) & 0xff;
    const tmp = box[i]!;
    box[i] = box[j]!;
    box[j] = tmp;
    out[k] = data[k]! ^ box[(box[i]! + box[j]!) & 0xff]!;
  }
  return out;
};

const decodeNuxtData = (html: string): unknown => {
  const match = /<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/u.exec(html);
  if (!match) return {};
  const data = JSON.parse(match[1]!) as ReadonlyArray<unknown>;
  const resolve = (index: unknown, depth = 0): unknown => {
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      depth > 14 ||
      index >= data.length
    ) {
      return index;
    }
    const item = data[index];
    if (Array.isArray(item)) {
      if (item.length > 0 && typeof item[0] === "string") {
        return item.length > 1 ? resolve(item[1], depth + 1) : null;
      }
      return item.map((v) => resolve(v, depth + 1));
    }
    if (item !== null && typeof item === "object") {
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(item)) {
        obj[k] = resolve(v, depth + 1);
      }
      return obj;
    }
    return item;
  };
  return resolve(0);
};

const walkRecords = (node: unknown, out: Array<Record<string, unknown>>): void => {
  if (Array.isArray(node)) {
    for (const item of node) walkRecords(item, out);
  } else if (node !== null && typeof node === "object") {
    const rec = node as Record<string, unknown>;
    out.push(rec);
    for (const v of Object.values(rec)) walkRecords(v, out);
  }
};

const fetchNhacCuaTui = async (
  artist: string,
  title: string,
  seconds: number,
  signal?: AbortSignal,
): Promise<string | null> => {
  const fetchOptions = signal === undefined ? undefined : { signal };
  const searchPage = await fetchBuffer(
    `https://www.nhaccuatui.com/search?${new URLSearchParams({ key: `${artist} ${title}` }).toString()}`,
    fetchOptions,
  );
  if (searchPage.status !== 200) return null;
  const records: Array<Record<string, unknown>> = [];
  walkRecords(decodeNuxtData(searchPage.data.toString("utf8")), records);
  const seen = new Set<string>();
  for (const song of records) {
    if (
      typeof song.key !== "string" ||
      typeof song.name !== "string" ||
      typeof song.duration !== "number" ||
      typeof song.artistName !== "string" ||
      seen.has(song.key)
    ) {
      continue;
    }
    seen.add(song.key);
    const match = sameSong(
      song.name,
      song.artistName.split(/,\s*/u),
      song.duration,
      title,
      artist,
      seconds,
    );
    if (match !== 2) continue;
    const detailPage = await fetchBuffer(
      `https://www.nhaccuatui.com/song/${encodeURIComponent(song.key)}`,
      fetchOptions,
    );
    if (detailPage.status !== 200) continue;
    const detail = decodeNuxtData(detailPage.data.toString("utf8")) as {
      readonly data?: Record<string, { readonly LyricDetail?: { readonly timedLyric?: unknown } }>;
    };
    const timedUrl = detail?.data?.[`dataDetail:${song.key}`]?.LyricDetail?.timedLyric;
    if (typeof timedUrl !== "string" || !timedUrl.startsWith("https://")) continue;
    const hexBuf = await fetchBuffer(timedUrl, fetchOptions);
    if (hexBuf.status !== 200) continue;
    const text = rc4(NCT_KEY, Buffer.from(hexBuf.data.toString("utf8").trim(), "hex")).toString(
      "utf8",
    );
    const cleaned = text
      .split(/\r?\n/u)
      .filter((line) => !CREDIT_RE.test(stripLeadingTimestampTags(line)))
      .join("\n");
    if (TIMESTAMP_LINE_RE.test(cleaned)) return cleaned;
  }
  return null;
};

// Orchestrator

const safeRun = async <T>(provider: string, fn: () => Promise<T>): Promise<T | null> => {
  try {
    return await fn();
  } catch (error) {
    console.warn(
      `grace-acquisition: lyrics provider ${provider} failed: ${error instanceof Error ? error.message : "Unknown error"}`,
    );
    return null;
  }
};

const formatWordTimedResult = (
  lines: ReadonlyArray<ParsedLine>,
  source: string,
  reference: ReferenceLyrics,
  betterLineTtml: string | null,
): LyricsLookupResult => {
  const mutable = lines.map((line) => ({ ...line }));
  if (betterLineTtml !== null && !mutable.some((line) => line.romanization !== undefined)) {
    attachTtmlTransliterations(mutable, betterLineTtml);
  }
  const hasRomanization = mutable.some((line) => line.romanization !== undefined);
  const raw = hasRomanization ? toTtml(mutable) : toElrc(mutable);
  return {
    level: "word",
    extension: hasRomanization ? ".ttml" : ".elrc",
    content: repair(raw, reference),
    source,
  };
};

const NONE_LOOKUP_RESULT: LyricsLookupResult = {
  level: "none",
  extension: null,
  content: null,
  source: null,
};

const lyricsResultRank = (level: LyricsLookupResult["level"]): number => {
  if (level === "word") return 3;
  if (level === "line") return 2;
  if (level === "plain") return 1;
  return 0;
};

export const isBetterLyricsResult = (
  candidate: LyricsLookupResult,
  current: LyricsLookupResult,
): boolean => {
  const candidateRank = lyricsResultRank(candidate.level);
  const currentRank = lyricsResultRank(current.level);
  if (candidateRank !== currentRank) return candidateRank > currentRank;
  if (candidateRank !== 2) return false;
  if (candidate.extension === ".ttml" && current.extension !== ".ttml") return true;
  if (current.extension === ".ttml" && candidate.extension !== ".ttml") return false;
  if (candidate.extension === ".ttml" && current.extension === ".ttml") {
    return candidate.content !== current.content;
  }
  return false;
};

const resolveLookupMode = (options?: LyricsLookupOptions): "parallel" | "sequential" => {
  if (options?.mode !== undefined) return options.mode;
  return process.env.GRACE_LYRICS_LOOKUP_MODE?.trim().toLowerCase() === "sequential"
    ? "sequential"
    : "parallel";
};

interface ProviderTask<T> {
  readonly promise: Promise<T | null>;
  readonly cancel: () => void;
}

const startProviderTask = <T>(
  provider: string,
  timeoutMs: number,
  parentSignal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T | null>,
): ProviderTask<T> => {
  const controller = new AbortController();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settle: (value: T | null) => void = () => {};
  let resolveTask: (value: T | null) => void = () => {};
  const cleanup = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    parentSignal.removeEventListener("abort", onParentAbort);
  };
  const onParentAbort = () => {
    if (!controller.signal.aborted) controller.abort(parentSignal.reason);
    settle(null);
  };
  const promise = new Promise<T | null>((resolve) => {
    resolveTask = resolve;
  });
  settle = (value: T | null) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveTask(value);
  };
  if (parentSignal.aborted) {
    settle(null);
    return { promise, cancel: () => {} };
  }
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  timer = setTimeout(
    () => {
      if (!controller.signal.aborted) {
        controller.abort(new Error(`lyrics provider ${provider} timed out`));
      }
      settle(null);
    },
    Math.max(1, timeoutMs),
  );
  timer.unref?.();
  Promise.resolve()
    .then(() => {
      if (settled || controller.signal.aborted) return null;
      return run(controller.signal);
    })
    .then(
      (value) => settle(value),
      (error) => {
        if (!controller.signal.aborted && !parentSignal.aborted) {
          console.warn(
            `grace-acquisition: lyrics provider ${provider} failed: ${error instanceof Error ? error.message : "Unknown error"}`,
          );
        }
        settle(null);
      },
    );
  return {
    promise,
    cancel: () => {
      if (!settled && !controller.signal.aborted) {
        controller.abort(new Error("lyrics lookup stopped"));
      }
      settle(null);
    },
  };
};

const lookupBestLyricsOnceParallel = async (
  artist: string,
  title: string,
  album: string,
  seconds: number,
  isrc: string | undefined,
  options?: LyricsLookupOptions,
): Promise<LyricsLookupResult> => {
  const graceMs = Math.max(0, options?.graceMs ?? PARALLEL_GRACE_MS);
  const totalBudgetMs = Math.max(1, options?.totalBudgetMs ?? PARALLEL_TOTAL_BUDGET_MS);
  const providerTimeoutCap = options?.providerTimeoutMs;
  const timeoutFor = (provider: keyof typeof PARALLEL_PROVIDER_TIMEOUTS): number => {
    const base = PARALLEL_PROVIDER_TIMEOUTS[provider];
    return providerTimeoutCap === undefined ? base : Math.min(base, providerTimeoutCap);
  };
  const onUpgrade = options?.onUpgrade;
  const externalSignal = options?.signal;
  const releaseSession = await lookupSemaphore.acquire(lookupLimit, externalSignal);
  if (releaseSession === null) return NONE_LOOKUP_RESULT;
  let sessionReleased = false;
  const releaseSessionOnce = () => {
    if (sessionReleased) return;
    sessionReleased = true;
    releaseSession();
  };
  const budgetController = new AbortController();
  const budgetSignal = budgetController.signal;
  const onExternalAbort = () => budgetController.abort(externalSignal?.reason);
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) budgetController.abort(externalSignal.reason);
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  let changeWaiters: Array<() => void> = [];
  const notifyChange = (): void => {
    const waiters = changeWaiters;
    changeWaiters = [];
    for (const resolve of waiters) resolve();
  };
  const onBudgetAbort = () => notifyChange();
  budgetSignal.addEventListener("abort", onBudgetAbort, { once: true });
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  if (!budgetSignal.aborted) {
    budgetTimer = setTimeout(() => {
      budgetController.abort(new Error("lyrics lookup budget exceeded"));
      notifyChange();
    }, totalBudgetMs);
    budgetTimer.unref?.();
  }
  const waitForChange = (): Promise<void> =>
    new Promise((resolve) => {
      changeWaiters.push(resolve);
    });

  let finished = false;
  let lrclib: { readonly synced: string | null; readonly plain: string | null } = {
    synced: null,
    plain: null,
  };
  let lrclibDone = false;
  let netease: NeteasePayload | null = null;
  let neteaseDone = false;
  let nctLrc: string | null = null;
  let betterLineTtml: string | null = null;
  let reference: ReferenceLyrics = null;
  let referenceRank = 0;
  let wordTasksStarted = false;
  let betterLyricsStarted = false;
  let neteaseYrcRegistered = false;
  let deliveredResult: LyricsLookupResult | null = null;
  const pending = new Set<string>();
  const cancelables: Array<{ cancel: () => void }> = [];
  interface WordCandidate {
    readonly priority: number;
    readonly build: (reference: ReferenceLyrics) => LyricsLookupResult;
    readonly valid: (reference: ReferenceLyrics) => boolean;
  }
  let wordCandidates: Array<WordCandidate> = [];

  const selectReferenceState = (): {
    readonly reference: ReferenceLyrics;
    readonly rank: number;
  } => {
    const neteaseLrc = netease === null || netease.pureMusic ? "" : (netease.lrc?.lyric ?? "");
    for (const [candidate, rank] of [
      [lrclib.synced, 5],
      [neteaseLrc, 4],
    ] as const) {
      if (candidate && realLines(candidate).length >= 5 && TIMESTAMP_LINE_RE.test(candidate)) {
        return { reference: parseSimpleLrc(realLines(candidate).join("\n")), rank };
      }
    }
    if (nctLrc !== null) return { reference: parseSimpleLrc(nctLrc), rank: 3 };
    if (lrclib.plain && realLines(lrclib.plain).length >= 5) {
      return { reference: lrclib.plain, rank: 2 };
    }
    return { reference: null, rank: 0 };
  };

  const updateReference = (): boolean => {
    const next = selectReferenceState();
    if (next.rank <= referenceRank) return false;
    reference = next.reference;
    referenceRank = next.rank;
    return true;
  };

  const computeFallback = (): LyricsLookupResult | null => {
    const neteaseLrc = netease === null || netease.pureMusic ? "" : (netease.lrc?.lyric ?? "");
    if (betterLineTtml !== null) {
      return {
        level: "line",
        extension: ".ttml",
        content: repair(betterLineTtml, reference),
        source: "betterlyrics",
      };
    }
    if (lrclib.synced && realLines(lrclib.synced).length >= 5) {
      return {
        level: "line",
        extension: ".lrc",
        content: unwatermark(lrclib.synced),
        source: "lrclib",
      };
    }
    if (realLines(neteaseLrc).length >= 5 && TIMESTAMP_LINE_RE.test(neteaseLrc)) {
      const cleanedNeteaseLrc = `${realLines(neteaseLrc).join("\n")}\n`;
      if (netease?.romalrc?.lyric) {
        const parsedNeteaseLrc = parseSimpleLrc(cleanedNeteaseLrc);
        if (attachLineRomanizations(parsedNeteaseLrc, netease.romalrc.lyric)) {
          return {
            level: "line",
            extension: ".ttml",
            content: unwatermark(toTtml(parsedNeteaseLrc)),
            source: "netease",
          };
        }
      }
      return {
        level: "line",
        extension: ".lrc",
        content: unwatermark(cleanedNeteaseLrc),
        source: "netease",
      };
    }
    if (nctLrc !== null) {
      return {
        level: "line",
        extension: ".lrc",
        content: unwatermark(nctLrc),
        source: "nhaccuatui",
      };
    }
    if (lrclib.plain && realLines(lrclib.plain).length >= 5) {
      return {
        level: "plain",
        extension: ".txt",
        content: unwatermark(lrclib.plain),
        source: "lrclib",
      };
    }
    if (realLines(neteaseLrc).length >= 5) {
      const stripped = realLines(neteaseLrc)
        .map((line) => stripLeadingTimestampTags(line).trim())
        .join("\n");
      return {
        level: "plain",
        extension: ".txt",
        content: unwatermark(`${stripped}\n`),
        source: "netease",
      };
    }
    return null;
  };

  const selectBestWord = (): LyricsLookupResult | null => {
    if (wordCandidates.length === 0) return null;
    const valid = wordCandidates.filter((candidate) => candidate.valid(reference));
    if (valid.length !== wordCandidates.length) wordCandidates = valid;
    if (valid.length === 0) return null;
    let best = valid[0]!;
    for (let index = 1; index < valid.length; index += 1) {
      const candidate = valid[index]!;
      if (candidate.priority < best.priority) best = candidate;
    }
    return best.build(reference);
  };

  let wordTieTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleWordDecision = () => {
    if (finished || wordTieTimer !== undefined) return;
    wordTieTimer = setTimeout(() => {
      wordTieTimer = undefined;
      notifyChange();
    }, 0);
    wordTieTimer.unref?.();
  };

  const addWordCandidate = (
    priority: number,
    build: (reference: ReferenceLyrics) => LyricsLookupResult,
    valid: (reference: ReferenceLyrics) => boolean = () => true,
  ) => {
    if (finished) return;
    wordCandidates.push({ priority, build, valid });
    scheduleWordDecision();
  };

  const hasPendingWordSources = (): boolean => {
    for (const name of [
      "lrclib",
      "amll",
      "unison",
      "betterlyrics",
      "netease-search",
      "netease-lyrics",
      "qq",
      "kugou",
      "zing",
      "nhaccuatui",
    ]) {
      if (pending.has(name)) return true;
    }
    return false;
  };

  const hasPendingProviders = (): boolean => pending.size > 0;

  const clearGraceTimer = () => {
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
  };

  const cancelAllTasks = () => {
    for (const task of cancelables.splice(0)) task.cancel();
  };

  const cleanupSession = () => {
    if (finished) return;
    finished = true;
    clearGraceTimer();
    if (wordTieTimer !== undefined) {
      clearTimeout(wordTieTimer);
      wordTieTimer = undefined;
    }
    if (budgetTimer !== undefined) {
      clearTimeout(budgetTimer);
      budgetTimer = undefined;
    }
    externalSignal?.removeEventListener("abort", onExternalAbort);
    budgetSignal.removeEventListener("abort", onBudgetAbort);
    if (changeWaiters.length > 0) notifyChange();
    releaseSessionOnce();
  };

  const registerNeteaseYrc = () => {
    if (neteaseYrcRegistered || netease === null || !wordTasksStarted || finished) return;
    neteaseYrcRegistered = true;
    const yrcLines = parseYrc(netease.yrc?.lyric ?? "");
    if (yrcLines !== null) {
      attachLineRomanizations(yrcLines, netease.yromalrc?.lyric);
      attachLineRomanizations(yrcLines, netease.romalrc?.lyric);
      addWordCandidate(
        3,
        (currentReference) =>
          formatWordTimedResult(yrcLines, "netease", currentReference, betterLineTtml),
        (currentReference) => agrees(yrcLines, currentReference) !== false,
      );
    }
  };

  const maybeStartBetterLyrics = () => {
    if (betterLyricsStarted || !wordTasksStarted || finished) return;
    if (!isTimedReference(reference)) return;
    betterLyricsStarted = true;
    startTracked(
      "betterlyrics",
      (signal) =>
        fetchBetterLyrics(artist, title, album, seconds, () => reference, {
          signal,
          throttleMode: "skip",
        }),
      (res) => {
        if (res === null) return;
        if (res.level === "word") {
          const betterLines = extractTtmlLines(res.ttml);
          addWordCandidate(
            2,
            (currentReference) => ({
              level: "word",
              extension: ".ttml",
              content: repair(res.ttml, currentReference),
              source: "betterlyrics",
            }),
            (currentReference) => agrees(betterLines, currentReference) !== false,
          );
        } else {
          betterLineTtml = res.ttml;
          notifyChange();
        }
      },
    );
  };

  const launchWordTasks = () => {
    if (wordTasksStarted || finished) return;
    wordTasksStarted = true;
    startTracked(
      "unison",
      (signal) => fetchUnison(artist, title, seconds, () => reference, isrc, signal),
      (xml) => {
        if (xml) {
          const unisonLines = extractTtmlLines(xml);
          addWordCandidate(
            1,
            (currentReference) => ({
              level: "word",
              extension: ".ttml",
              content: repair(xml, currentReference),
              source: "unison",
            }),
            (currentReference) => agrees(unisonLines, currentReference) !== false,
          );
        }
      },
    );
    maybeStartBetterLyrics();
    startTracked(
      "qq",
      (signal) => fetchQq(artist, title, seconds, () => reference, signal),
      (lines) => {
        if (lines) {
          addWordCandidate(
            4,
            (currentReference) =>
              formatWordTimedResult(lines, "qq", currentReference, betterLineTtml),
            (currentReference) => agrees(lines, currentReference) !== false,
          );
        }
      },
    );
    startTracked(
      "kugou",
      (signal) => fetchKugou(artist, title, seconds, () => reference, signal),
      (lines) => {
        if (lines) {
          addWordCandidate(
            5,
            (currentReference) =>
              formatWordTimedResult(lines, "kugou", currentReference, betterLineTtml),
            (currentReference) => agrees(lines, currentReference) !== false,
          );
        }
      },
    );
    startTracked(
      "zing",
      (signal) => fetchZing(artist, title, seconds, () => reference, signal),
      (lines) => {
        if (lines) {
          addWordCandidate(
            6,
            (currentReference) =>
              formatWordTimedResult(lines, "zing", currentReference, betterLineTtml),
            (currentReference) => agrees(lines, currentReference) !== false,
          );
        }
      },
    );
    registerNeteaseYrc();
  };

  const refreshReference = () => {
    if (updateReference()) maybeStartBetterLyrics();
  };

  const maybeStartWordFanout = () => {
    if (wordTasksStarted || finished) return;
    refreshReference();
    if (Array.isArray(reference)) {
      launchWordTasks();
      return;
    }
    if (!lrclibDone || !neteaseDone) return;
    startTracked(
      "nhaccuatui",
      (signal) => fetchNhacCuaTui(artist, title, seconds, signal),
      (found) => {
        if (found && realLines(found).length >= 5) {
          nctLrc = `${realLines(found).join("\n")}\n`;
          refreshReference();
        }
      },
    );
    launchWordTasks();
  };

  const startTracked = <T>(
    name: keyof typeof PARALLEL_PROVIDER_TIMEOUTS,
    run: (signal: AbortSignal) => Promise<T | null>,
    onResult?: (value: T | null) => void,
  ): ProviderTask<T> => {
    const task = startProviderTask(name, timeoutFor(name), budgetSignal, run);
    cancelables.push(task);
    pending.add(name);
    void task.promise.then(
      (value) => {
        const index = cancelables.indexOf(task);
        if (index >= 0) cancelables.splice(index, 1);
        try {
          if (!finished) onResult?.(value);
        } catch (error) {
          console.warn(
            `grace-acquisition: lyrics provider ${name} result failed: ${error instanceof Error ? error.message : "Unknown error"}`,
          );
        } finally {
          pending.delete(name);
          notifyChange();
        }
      },
      (error) => {
        const index = cancelables.indexOf(task);
        if (index >= 0) cancelables.splice(index, 1);
        pending.delete(name);
        console.warn(
          `grace-acquisition: lyrics provider ${name} task failed: ${error instanceof Error ? error.message : "Unknown error"}`,
        );
        notifyChange();
      },
    );
    return task;
  };

  let initialResolved = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let graceDeadlineReached = false;
  let resolveInitial: (result: LyricsLookupResult) => void = () => {};
  const initialPromise = new Promise<LyricsLookupResult>((resolve) => {
    resolveInitial = resolve;
  });

  const finishWithoutUpgrade = (result: LyricsLookupResult) => {
    initialResolved = true;
    cancelAllTasks();
    cleanupSession();
    resolveInitial(result);
  };

  const emitUpgrade = (result: LyricsLookupResult) => {
    try {
      onUpgrade?.(result);
    } catch (error) {
      console.warn(
        `grace-acquisition: lyrics upgrade callback failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  };

  startTracked(
    "lrclib",
    (signal) => fetchLrclib(artist, title, album, seconds, signal),
    (result) => {
      lrclib = result ?? { synced: null, plain: null };
      lrclibDone = true;
      refreshReference();
      maybeStartWordFanout();
    },
  );

  startTracked(
    "netease-search",
    (signal) => findNeteaseSongId(artist, title, seconds, signal),
    (songId) => {
      if (songId === null) {
        netease = {};
        neteaseDone = true;
        refreshReference();
        maybeStartWordFanout();
        return;
      }
      startTracked(
        "netease-lyrics",
        (signal) =>
          fetchJson<NeteasePayload>(
            `https://music.163.com/api/song/lyric/v1?id=${songId}&lv=1&yv=1&tv=-1&rv=1`,
            { headers: { referer: "https://music.163.com/" }, signal },
          ),
        (payload) => {
          netease = payload ?? {};
          neteaseDone = true;
          refreshReference();
          maybeStartWordFanout();
          registerNeteaseYrc();
        },
      );
      startTracked(
        "amll",
        async (signal) => {
          const res = await fetchBuffer(`${AMLL_URL}${songId}.ttml`, { signal });
          if (res.status !== 200) return null;
          const xml = res.data.toString("utf8");
          return ttmlHasWordTiming(xml) ? normalizeTtmlClockTimes(xml) : null;
        },
        (amll) => {
          if (amll) {
            addWordCandidate(0, () => ({
              level: "word",
              extension: ".ttml",
              content: unwatermark(amll),
              source: "amll",
            }));
          }
        },
      );
    },
  );

  void (async () => {
    try {
      while (true) {
        if (finished) return;
        if (budgetSignal.aborted) {
          if (!initialResolved) {
            finishWithoutUpgrade(selectBestWord() ?? computeFallback() ?? NONE_LOOKUP_RESULT);
          } else {
            cancelAllTasks();
            cleanupSession();
          }
          return;
        }
        if (!initialResolved) {
          const word = selectBestWord();
          if (word !== null) {
            if (wordTieTimer !== undefined) {
              await waitForChange();
              continue;
            }
            finishWithoutUpgrade(word);
            return;
          }
          if (!wordTasksStarted) {
            if (!hasPendingProviders()) {
              maybeStartWordFanout();
              if (!wordTasksStarted) {
                finishWithoutUpgrade(computeFallback() ?? NONE_LOOKUP_RESULT);
                return;
              }
              continue;
            }
            await waitForChange();
            continue;
          }
          const fallback = computeFallback();
          if (fallback !== null) {
            const pendingWord = hasPendingWordSources();
            if (!pendingWord) {
              finishWithoutUpgrade(fallback);
              return;
            }
            if (!graceDeadlineReached) {
              if (graceTimer === undefined) {
                if (graceMs > 0) {
                  graceTimer = setTimeout(() => {
                    graceTimer = undefined;
                    graceDeadlineReached = true;
                    notifyChange();
                  }, graceMs);
                  graceTimer.unref?.();
                } else {
                  graceDeadlineReached = true;
                }
              }
              if (!graceDeadlineReached) {
                await waitForChange();
                continue;
              }
            }
            initialResolved = true;
            deliveredResult = fallback;
            const keepForUpgrade = onUpgrade !== undefined && pendingWord;
            if (!keepForUpgrade) {
              cancelAllTasks();
              cleanupSession();
            }
            resolveInitial(fallback);
            if (!keepForUpgrade) return;
            continue;
          }
          if (!hasPendingProviders()) {
            finishWithoutUpgrade(NONE_LOOKUP_RESULT);
            return;
          }
          await waitForChange();
          continue;
        }
        const word = selectBestWord();
        if (word !== null) {
          if (wordTieTimer !== undefined) {
            await waitForChange();
            continue;
          }
          if (deliveredResult === null || isBetterLyricsResult(word, deliveredResult)) {
            deliveredResult = word;
            emitUpgrade(word);
          }
          cancelAllTasks();
          cleanupSession();
          return;
        }
        const fallbackUpgrade = computeFallback();
        if (
          fallbackUpgrade !== null &&
          deliveredResult !== null &&
          isBetterLyricsResult(fallbackUpgrade, deliveredResult)
        ) {
          deliveredResult = fallbackUpgrade;
          emitUpgrade(fallbackUpgrade);
          continue;
        }
        if (!hasPendingWordSources()) {
          cancelAllTasks();
          cleanupSession();
          return;
        }
        await waitForChange();
      }
    } catch (error) {
      if (!initialResolved) {
        finishWithoutUpgrade(computeFallback() ?? NONE_LOOKUP_RESULT);
      } else {
        cancelAllTasks();
        cleanupSession();
      }
      console.warn(
        `grace-acquisition: lyrics lookup failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
    }
  })();

  return await initialPromise;
};

const lookupBestLyricsOnceSequential = async (
  artist: string,
  title: string,
  album: string,
  seconds: number,
  isrc?: string,
): Promise<LyricsLookupResult> => {
  const songId = await safeRun("netease-search", () => findNeteaseSongId(artist, title, seconds));
  let netease: NeteasePayload = {};
  if (songId !== null) {
    const neteasePromise = safeRun("netease-lyrics", () =>
      fetchJson<NeteasePayload>(
        `https://music.163.com/api/song/lyric/v1?id=${songId}&lv=1&yv=1&tv=-1&rv=1`,
        { headers: { referer: "https://music.163.com/" } },
      ),
    );
    const amllPromise = safeRun("amll", async () => {
      const res = await fetchBuffer(`${AMLL_URL}${songId}.ttml`);
      if (res.status !== 200) return null;
      const xml = res.data.toString("utf8");
      return ttmlHasWordTiming(xml) ? normalizeTtmlClockTimes(xml) : null;
    });
    const amll = await amllPromise;
    if (amll) {
      return { level: "word", extension: ".ttml", content: unwatermark(amll), source: "amll" };
    }
    netease = (await neteasePromise) ?? {};
  }

  const lrcRes = (await safeRun("lrclib", () => fetchLrclib(artist, title, album, seconds))) ?? {
    synced: null,
    plain: null,
  };
  const neteaseLrc = netease.pureMusic ? "" : (netease.lrc?.lyric ?? "");
  let reference: ReferenceLyrics = null;
  for (const candidate of [lrcRes.synced, neteaseLrc]) {
    if (candidate && realLines(candidate).length >= 5 && TIMESTAMP_LINE_RE.test(candidate)) {
      reference = parseSimpleLrc(realLines(candidate).join("\n"));
      break;
    }
  }

  let nctLrc: string | null = null;
  if (reference === null) {
    const foundNct = await safeRun("nhaccuatui", () => fetchNhacCuaTui(artist, title, seconds));
    if (foundNct && realLines(foundNct).length >= 5) {
      nctLrc = `${realLines(foundNct).join("\n")}\n`;
      reference = parseSimpleLrc(nctLrc);
    }
  }
  if (reference === null && lrcRes.plain && realLines(lrcRes.plain).length >= 5) {
    reference = lrcRes.plain;
  }

  // Word-timed TTML sources (Unison, Better Lyrics)
  const unisonXml = await safeRun("unison", () =>
    fetchUnison(artist, title, seconds, reference, isrc),
  );
  if (unisonXml) {
    return {
      level: "word",
      extension: ".ttml",
      content: repair(unisonXml, reference),
      source: "unison",
    };
  }
  const betterRes = await safeRun("betterlyrics", () =>
    fetchBetterLyrics(artist, title, album, seconds, reference),
  );
  if (betterRes?.level === "word") {
    return {
      level: "word",
      extension: ".ttml",
      content: repair(betterRes.ttml, reference),
      source: "betterlyrics",
    };
  }
  const betterLineTtml = betterRes?.level === "line" ? betterRes.ttml : null;

  // NetEase YRC
  const yrcLines = parseYrc(netease.yrc?.lyric ?? "");
  if (yrcLines !== null && agrees(yrcLines, reference) !== false) {
    attachLineRomanizations(yrcLines, netease.yromalrc?.lyric);
    attachLineRomanizations(yrcLines, netease.romalrc?.lyric);
    return formatWordTimedResult(yrcLines, "netease", reference, betterLineTtml);
  }

  // Word-timed ELRC/TTML sources (QQ, Kugou, Zing)
  const qqLines = await safeRun("qq", () => fetchQq(artist, title, seconds, reference));
  if (qqLines) {
    return formatWordTimedResult(qqLines, "qq", reference, betterLineTtml);
  }
  const kugouLines = await safeRun("kugou", () => fetchKugou(artist, title, seconds, reference));
  if (kugouLines) {
    return formatWordTimedResult(kugouLines, "kugou", reference, betterLineTtml);
  }
  const zingLines = await safeRun("zing", () => fetchZing(artist, title, seconds, reference));
  if (zingLines) {
    return formatWordTimedResult(zingLines, "zing", reference, betterLineTtml);
  }

  // Line-synced fallbacks (prefer line-timed TTML with native transliterations over plain LRC)
  if (betterLineTtml !== null) {
    return {
      level: "line",
      extension: ".ttml",
      content: repair(betterLineTtml, reference),
      source: "betterlyrics",
    };
  }
  if (lrcRes.synced && realLines(lrcRes.synced).length >= 5) {
    return {
      level: "line",
      extension: ".lrc",
      content: unwatermark(lrcRes.synced),
      source: "lrclib",
    };
  }
  if (realLines(neteaseLrc).length >= 5 && TIMESTAMP_LINE_RE.test(neteaseLrc)) {
    const cleanedNeteaseLrc = `${realLines(neteaseLrc).join("\n")}\n`;
    if (netease.romalrc?.lyric) {
      const parsedNeteaseLrc = parseSimpleLrc(cleanedNeteaseLrc);
      if (attachLineRomanizations(parsedNeteaseLrc, netease.romalrc.lyric)) {
        return {
          level: "line",
          extension: ".ttml",
          content: unwatermark(toTtml(parsedNeteaseLrc)),
          source: "netease",
        };
      }
    }
    return {
      level: "line",
      extension: ".lrc",
      content: unwatermark(cleanedNeteaseLrc),
      source: "netease",
    };
  }
  if (nctLrc) {
    return {
      level: "line",
      extension: ".lrc",
      content: unwatermark(nctLrc),
      source: "nhaccuatui",
    };
  }

  // Plain fallbacks
  if (lrcRes.plain && realLines(lrcRes.plain).length >= 5) {
    return {
      level: "plain",
      extension: ".txt",
      content: unwatermark(lrcRes.plain),
      source: "lrclib",
    };
  }
  if (realLines(neteaseLrc).length >= 5) {
    const stripped = realLines(neteaseLrc)
      .map((line) => stripLeadingTimestampTags(line).trim())
      .join("\n");
    return {
      level: "plain",
      extension: ".txt",
      content: unwatermark(`${stripped}\n`),
      source: "netease",
    };
  }

  return { level: "none", extension: null, content: null, source: null };
};

export const lookupBestLyrics = async (
  artist: string,
  title: string,
  album: string,
  seconds: number,
  isrc?: string,
  options?: LyricsLookupOptions,
): Promise<LyricsLookupResult> => {
  if (areLyricsProvidersDisabled()) return NONE_LOOKUP_RESULT;
  const cleaned = cleanTitle(title);
  const mode = resolveLookupMode(options);
  const parallelDeadline =
    Date.now() + Math.max(1, options?.totalBudgetMs ?? PARALLEL_TOTAL_BUDGET_MS);
  const lookupSequentialOnce = async (queryTitle: string): Promise<LyricsLookupResult> => {
    const release = await lookupSemaphore.acquire(lookupLimit, options?.signal);
    if (release === null) return NONE_LOOKUP_RESULT;
    try {
      if (options?.signal?.aborted) return NONE_LOOKUP_RESULT;
      return await lookupBestLyricsOnceSequential(artist, queryTitle, album, seconds, isrc);
    } finally {
      release();
    }
  };
  const lookupOnce =
    mode === "sequential"
      ? lookupSequentialOnce
      : (queryTitle: string) =>
          lookupBestLyricsOnceParallel(artist, queryTitle, album, seconds, isrc, {
            ...options,
            totalBudgetMs: Math.max(1, parallelDeadline - Date.now()),
          });
  const first = await lookupOnce(cleaned);
  if (first.level !== "none") return first;
  const bare = stripCjkSubtitle(cleaned);
  if (bare !== cleaned) {
    return lookupOnce(bare);
  }
  return first;
};

const previewLinesFromContent = (
  content: string,
  format: "ttml" | "elrc" | "lrc" | "plain",
): Array<string> => {
  if (format === "ttml") {
    const out: Array<string> = [];
    for (const m of content.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/giu)) {
      const text = decodeXmlEntities((m[1] ?? "").replace(/<[^>]+>/gu, " "))
        .replace(/\s+/gu, " ")
        .trim();
      if (
        text.length === 0 ||
        CREDIT_RE.test(text) ||
        NOTICE_RE.test(text) ||
        SECTION_RE.test(text)
      ) {
        continue;
      }
      out.push(text);
      if (out.length >= 3) break;
    }
    return out;
  }
  const out: Array<string> = [];
  for (const raw of content.split(/\r?\n/u)) {
    const line = raw.replace(CUES_RE, "").trim();
    if (line.length === 0 || line.startsWith("[") || line.startsWith("{")) continue;
    if (
      CREDIT_RE.test(line) ||
      NOTICE_RE.test(line) ||
      SECTION_RE.test(line) ||
      VOICE_TAG_RE.test(line)
    ) {
      continue;
    }
    out.push(line);
    if (out.length >= 3) break;
  }
  return out;
};

const makeCandidateId = (source: string, key: string, format: string): string =>
  NodeCrypto.createHash("sha256").update(`${source}:${key}:${format}`).digest("hex").slice(0, 16);

const searchLrclibCandidates = async (query: string): Promise<Array<LyricsSearchCandidate>> => {
  const url = `https://lrclib.net/api/search?${new URLSearchParams({ q: query }).toString()}`;
  const hits =
    (await fetchJson<
      ReadonlyArray<{
        readonly id?: number;
        readonly trackName?: string;
        readonly artistName?: string;
        readonly albumName?: string;
        readonly duration?: number;
        readonly instrumental?: boolean;
        readonly syncedLyrics?: string | null;
        readonly plainLyrics?: string | null;
      }>
    >(url)) ?? [];
  const results: Array<LyricsSearchCandidate> = [];
  for (const hit of hits) {
    if (hit.instrumental) continue;
    const title = (hit.trackName ?? "").trim();
    const artist = (hit.artistName ?? "").trim();
    if (title.length === 0) continue;
    const synced = hit.syncedLyrics ? unwatermark(hit.syncedLyrics).trim() : "";
    const plain = hit.plainLyrics ? unwatermark(hit.plainLyrics).trim() : "";
    const hasSynced = synced.length > 0 && realLines(synced).length >= 3;
    const hasPlain = plain.length > 0 && realLines(plain).length >= 3;
    if (!hasSynced && !hasPlain) continue;
    const format = hasSynced ? "lrc" : "plain";
    const extension = hasSynced ? ".lrc" : ".txt";
    const syncLevel = hasSynced ? "line" : "plain";
    const content = hasSynced ? `${synced}\n` : `${plain}\n`;
    const previewLines = previewLinesFromContent(content, format);
    if (previewLines.length === 0) continue;
    const durationMs =
      typeof hit.duration === "number" && Number.isFinite(hit.duration) && hit.duration > 0
        ? Math.round(hit.duration * 1000)
        : undefined;
    const album = (hit.albumName ?? "").trim();
    results.push({
      id: makeCandidateId(
        "lrclib",
        String(hit.id ?? `${artist}:${title}:${durationMs ?? 0}`),
        format,
      ),
      source: "lrclib",
      title,
      artist,
      ...(album.length > 0 ? { album } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      format,
      extension,
      syncLevel,
      previewLines,
      content,
    });
    if (results.length >= 8) break;
  }
  return results;
};

const buildSearchCandidate = (
  base: Omit<LyricsSearchCandidate, "album" | "durationMs">,
  album: string,
  durationMs: number | undefined,
): LyricsSearchCandidate => ({
  ...base,
  ...(album.length > 0 ? { album } : {}),
  ...(durationMs !== undefined ? { durationMs } : {}),
});

const searchNeteaseCandidates = async (query: string): Promise<Array<LyricsSearchCandidate>> => {
  const body = new URLSearchParams({ s: query, type: "1", limit: "6" }).toString();
  const payload = await fetchJson<{
    readonly result?: {
      readonly songs?: ReadonlyArray<{
        readonly id?: number;
        readonly name?: string;
        readonly duration?: number;
        readonly album?: { readonly name?: string };
        readonly artists?: ReadonlyArray<{ readonly name?: string }>;
      }>;
    };
  }>("https://music.163.com/api/search/get", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      referer: "https://music.163.com/",
    },
    body,
  });
  const songs = (payload?.result?.songs ?? []).slice(0, 4);
  const fetched = await Promise.all(
    songs.map(async (song): Promise<LyricsSearchCandidate | null> => {
      if (typeof song.id !== "number") return null;
      const title = (song.name ?? "").trim();
      if (title.length === 0) return null;
      if (/(?:伴奏|纯音乐|純音樂|\binstrumental\b|[(（[]\s*inst\.?\s*[)）\]])/iu.test(title)) {
        return null;
      }
      const artist = (song.artists ?? [])
        .map((a) => (a.name ?? "").trim())
        .filter((name) => name.length > 0)
        .join(", ");
      const album = (song.album?.name ?? "").trim();
      const durationMs =
        typeof song.duration === "number" && Number.isFinite(song.duration) && song.duration > 0
          ? Math.round(song.duration)
          : undefined;

      const [amllRes, netease] = await Promise.all([
        safeRun("netease-amll", async () => {
          const res = await fetchBuffer(`${AMLL_URL}${song.id}.ttml`);
          if (res.status !== 200) return null;
          const xml = res.data.toString("utf8");
          return ttmlHasWordTiming(xml) ? unwatermark(normalizeTtmlClockTimes(xml)) : null;
        }),
        safeRun("netease-lyrics", () =>
          fetchJson<NeteasePayload>(
            `https://music.163.com/api/song/lyric/v1?id=${song.id}&lv=1&yv=1&tv=-1&rv=1`,
            { headers: { referer: "https://music.163.com/" } },
          ),
        ),
      ]);

      if (amllRes) {
        const previewLines = previewLinesFromContent(amllRes, "ttml");
        if (previewLines.length > 0) {
          return buildSearchCandidate(
            {
              id: makeCandidateId("amll", String(song.id), "ttml"),
              source: "amll",
              title,
              artist,
              format: "ttml",
              extension: ".ttml",
              syncLevel: "word",
              previewLines,
              content: amllRes,
            },
            album,
            durationMs,
          );
        }
      }

      if (!netease || netease.pureMusic) return null;
      const yrcLines = parseYrc(netease.yrc?.lyric ?? "");
      if (yrcLines) {
        attachLineRomanizations(yrcLines, netease.yromalrc?.lyric);
        attachLineRomanizations(yrcLines, netease.romalrc?.lyric);
        const hasRomanization = yrcLines.some((line) => line.romanization !== undefined);
        const format = hasRomanization ? "ttml" : "elrc";
        const extension = hasRomanization ? ".ttml" : ".elrc";
        const cleaned = unwatermark(hasRomanization ? toTtml(yrcLines) : toElrc(yrcLines));
        const previewLines = previewLinesFromContent(cleaned, format);
        if (previewLines.length > 0) {
          return buildSearchCandidate(
            {
              id: makeCandidateId("netease", String(song.id), format),
              source: "netease",
              title,
              artist,
              format,
              extension,
              syncLevel: "word",
              previewLines,
              content: cleaned,
            },
            album,
            durationMs,
          );
        }
      }

      const lrcRaw = netease.lrc?.lyric ?? "";
      const lines = realLines(lrcRaw);
      if (lines.length < 3) return null;
      const isSynced = TIMESTAMP_LINE_RE.test(lrcRaw);
      if (isSynced && netease.romalrc?.lyric) {
        const parsedNeteaseLrc = parseSimpleLrc(`${lines.join("\n")}\n`);
        if (attachLineRomanizations(parsedNeteaseLrc, netease.romalrc.lyric)) {
          const content = unwatermark(toTtml(parsedNeteaseLrc));
          const previewLines = previewLinesFromContent(content, "ttml");
          if (previewLines.length > 0) {
            return buildSearchCandidate(
              {
                id: makeCandidateId("netease", String(song.id), "ttml-line"),
                source: "netease",
                title,
                artist,
                format: "ttml",
                extension: ".ttml",
                syncLevel: "line",
                previewLines,
                content,
              },
              album,
              durationMs,
            );
          }
        }
      }
      const content = isSynced
        ? unwatermark(`${lines.join("\n")}\n`)
        : unwatermark(
            `${lines.map((line) => line.replace(TIMESTAMP_LINE_RE, "").trim()).join("\n")}\n`,
          );
      const format = isSynced ? "lrc" : "plain";
      const extension = isSynced ? ".lrc" : ".txt";
      const syncLevel = isSynced ? "line" : "plain";
      const previewLines = previewLinesFromContent(content, format);
      if (previewLines.length === 0) return null;
      return buildSearchCandidate(
        {
          id: makeCandidateId("netease", String(song.id), format),
          source: "netease",
          title,
          artist,
          format,
          extension,
          syncLevel,
          previewLines,
          content,
        },
        album,
        durationMs,
      );
    }),
  );
  return fetched.filter((item): item is LyricsSearchCandidate => item !== null);
};

export const searchLyricsCandidates = async (input: {
  readonly query?: string;
  readonly title?: string;
  readonly artist?: string;
  readonly durationMs?: number;
}): Promise<{
  readonly query: string;
  readonly candidates: ReadonlyArray<LyricsSearchCandidate>;
}> => {
  const rawQuery = (input.query ?? "").trim();
  const cleanedTitle = input.title ? stripCjkSubtitle(cleanTitle(input.title)) : "";
  const artist = (input.artist ?? "").trim();
  const primaryQuery =
    rawQuery.length > 0
      ? rawQuery
      : [artist, cleanedTitle]
          .filter((part) => part.length > 0)
          .join(" ")
          .trim();

  if (primaryQuery.length === 0) {
    return { query: "", candidates: [] };
  }

  const runSearch = async (q: string): Promise<Array<LyricsSearchCandidate>> => {
    const [lrclib, netease] = await Promise.all([
      safeRun("lrclib-search", () => searchLrclibCandidates(q)),
      safeRun("netease-search", () => searchNeteaseCandidates(q)),
    ]);
    return [...(netease ?? []), ...(lrclib ?? [])];
  };

  let combined = await runSearch(primaryQuery);
  let effectiveQuery = primaryQuery;

  // When searching automatically with "artist title" misses providers (for example,
  // a romanized Chinese artist like "Weiyi Wang" vs native "王唯旖"), also query
  // with the cleaned title alone so users immediately see real matches.
  if (rawQuery.length === 0 && cleanedTitle.length > 0 && cleanedTitle !== primaryQuery) {
    if (combined.length === 0) {
      combined = await runSearch(cleanedTitle);
      if (combined.length > 0) effectiveQuery = cleanedTitle;
    } else if (!combined.some((item) => item.source === "lrclib")) {
      const titleLrclib =
        (await safeRun("lrclib-search", () => searchLrclibCandidates(cleanedTitle))) ?? [];
      if (titleLrclib.length > 0) {
        combined = [...combined, ...titleLrclib];
      }
    }
  }

  const deduped = new Map<string, LyricsSearchCandidate>();
  for (const item of combined) {
    const key = `${item.source}:${norm(item.artist)}:${norm(item.title)}:${item.syncLevel}:${Math.round((item.durationMs ?? 0) / 3000)}`;
    if (!deduped.has(key)) deduped.set(key, item);
  }

  const syncRank = (level: "word" | "line" | "plain"): number =>
    level === "word" ? 0 : level === "line" ? 1 : 2;
  const targetDurationMs =
    typeof input.durationMs === "number" && input.durationMs > 0 ? input.durationMs : 0;

  const sorted = [...deduped.values()].sort((a, b) => {
    const syncDiff = syncRank(a.syncLevel) - syncRank(b.syncLevel);
    if (syncDiff !== 0) return syncDiff;
    if (targetDurationMs > 0) {
      const diffA =
        a.durationMs !== undefined ? Math.abs(a.durationMs - targetDurationMs) : 600_000;
      const diffB =
        b.durationMs !== undefined ? Math.abs(b.durationMs - targetDurationMs) : 600_000;
      if (Math.abs(diffA - diffB) > 2_000) return diffA - diffB;
    }
    return a.title.localeCompare(b.title);
  });

  return { query: effectiveQuery, candidates: sorted.slice(0, 12) };
};

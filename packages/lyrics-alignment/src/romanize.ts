/**
 * Multilingual lyric line parsing, pre-romanization for Meta MMS forced alignment,
 * word-timestamp mapping, and Enhanced LRC (`.elrc`) rendering.
 */

export type LyricScript = "ja" | "ko" | "zh" | "latin";

export interface SyncedLyricLine {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface AlignedLyricWord {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly confidence?: number | undefined;
}

export interface AlignedLyricLine {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly words: ReadonlyArray<AlignedLyricWord>;
}

export interface RawAlignedWord {
  readonly word: string;
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly confidence?: number;
}

export interface PreparedAlignmentWord {
  readonly display: string;
  readonly romanized: string;
  /** Number of space-separated ASCII tokens emitted for this display word. */
  readonly tokenCount: number;
}

export interface PreparedAlignmentLine {
  readonly script: LyricScript;
  readonly language: string;
  readonly romanizedText: string;
  readonly words: ReadonlyArray<PreparedAlignmentWord>;
  readonly alignable: boolean;
}

const KANA_RE = /[\u3040-\u30ff]/u;
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/u;
const HAN_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3005]/u;
const LRC_STAMP_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/gu;
const ELRC_CUE_RE = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/gu;

export const detectLyricScript = (text: string): LyricScript => {
  if (KANA_RE.test(text)) return "ja";
  if (HANGUL_RE.test(text)) return "ko";
  if (HAN_RE.test(text)) return "zh";
  return "latin";
};

export const mmsLanguageCode = (script: LyricScript): string => {
  switch (script) {
    case "ja":
      return "jpn";
    case "ko":
      return "kor";
    case "zh":
      return "cmn";
    case "latin":
      return "eng";
  }
};

const SPECIAL_LATIN_MAP: Readonly<Record<string, string>> = {
  đ: "d",
  Đ: "d",
  ð: "d",
  Ð: "d",
  þ: "th",
  Þ: "th",
  ß: "ss",
  ø: "o",
  Ø: "o",
  ł: "l",
  Ł: "l",
  æ: "ae",
  Æ: "ae",
  œ: "oe",
  Œ: "oe",
};

export const romanizeLatinToken = (token: string): string => {
  let replaced = "";
  for (const ch of token) {
    replaced += SPECIAL_LATIN_MAP[ch] ?? ch;
  }
  return replaced
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’`]/gu, "'")
    .replace(/[^a-z0-9'\s]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
};

const HANGUL_BASE = 0xac00;
const HANGUL_LAST = 0xd7a3;
const HANGUL_INITIALS = [
  "g",
  "kk",
  "n",
  "d",
  "tt",
  "r",
  "m",
  "b",
  "pp",
  "s",
  "ss",
  "",
  "j",
  "jj",
  "ch",
  "k",
  "t",
  "p",
  "h",
] as const;
const HANGUL_MEDIALS = [
  "a",
  "ae",
  "ya",
  "yae",
  "eo",
  "e",
  "yeo",
  "ye",
  "o",
  "wa",
  "wae",
  "oe",
  "yo",
  "u",
  "wo",
  "we",
  "wi",
  "yu",
  "eu",
  "ui",
  "i",
] as const;
const HANGUL_FINALS = [
  "",
  "k",
  "k",
  "k",
  "n",
  "n",
  "n",
  "t",
  "l",
  "l",
  "l",
  "l",
  "l",
  "l",
  "l",
  "l",
  "m",
  "p",
  "p",
  "t",
  "t",
  "ng",
  "t",
  "t",
  "k",
  "t",
  "p",
  "t",
] as const;

export const romanizeHangul = (text: string): string => {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= HANGUL_BASE && code <= HANGUL_LAST) {
      const idx = code - HANGUL_BASE;
      const initial = Math.floor(idx / 588);
      const medial = Math.floor((idx % 588) / 28);
      const final = idx % 28;
      out +=
        (HANGUL_INITIALS[initial] ?? "") +
        (HANGUL_MEDIALS[medial] ?? "") +
        (HANGUL_FINALS[final] ?? "");
    } else {
      out += ch;
    }
  }
  return out;
};

const KATAKANA_DIGRAPHS: Readonly<Record<string, string>> = {
  キャ: "kya",
  キュ: "kyu",
  キョ: "kyo",
  ギャ: "gya",
  ギュ: "gyu",
  ギョ: "gyo",
  シャ: "sha",
  シュ: "shu",
  ショ: "sho",
  ジャ: "ja",
  ジュ: "ju",
  ジョ: "jo",
  チャ: "cha",
  チュ: "chu",
  チョ: "cho",
  ニャ: "nya",
  ニュ: "nyu",
  ニョ: "nyo",
  ヒャ: "hya",
  ヒュ: "hyu",
  ヒョ: "hyo",
  ビャ: "bya",
  ビュ: "byu",
  ビョ: "byo",
  ピャ: "pya",
  ピュ: "pyu",
  ピョ: "pyo",
  ミャ: "mya",
  ミュ: "myu",
  ミョ: "myo",
  リャ: "rya",
  リュ: "ryu",
  リョ: "ryo",
  ティ: "ti",
  ディ: "di",
  ファ: "fa",
  フィ: "fi",
  フェ: "fe",
  フォ: "fo",
  ウィ: "wi",
  ウェ: "we",
  ウォ: "wo",
  ヴァ: "va",
  ヴィ: "vi",
  ヴ: "vu",
  ヴェ: "ve",
  ヴォ: "vo",
};

const KATAKANA_MONOGRAPHS: Readonly<Record<string, string>> = {
  ア: "a",
  イ: "i",
  ウ: "u",
  エ: "e",
  オ: "o",
  カ: "ka",
  キ: "ki",
  ク: "ku",
  ケ: "ke",
  コ: "ko",
  ガ: "ga",
  ギ: "gi",
  グ: "gu",
  ゲ: "ge",
  ゴ: "go",
  サ: "sa",
  シ: "shi",
  ス: "su",
  セ: "se",
  ソ: "so",
  ザ: "za",
  ジ: "ji",
  ズ: "zu",
  ゼ: "ze",
  ゾ: "zo",
  タ: "ta",
  チ: "chi",
  ツ: "tsu",
  テ: "te",
  ト: "to",
  ダ: "da",
  ヂ: "ji",
  ヅ: "zu",
  デ: "de",
  ド: "do",
  ナ: "na",
  ニ: "ni",
  ヌ: "nu",
  ネ: "ne",
  ノ: "no",
  ハ: "ha",
  ヒ: "hi",
  フ: "fu",
  ヘ: "he",
  ホ: "ho",
  バ: "ba",
  ビ: "bi",
  ブ: "bu",
  ベ: "be",
  ボ: "bo",
  パ: "pa",
  ピ: "pi",
  プ: "pu",
  ペ: "pe",
  ポ: "po",
  マ: "ma",
  ミ: "mi",
  ム: "mu",
  メ: "me",
  モ: "mo",
  ヤ: "ya",
  ユ: "yu",
  ヨ: "yo",
  ラ: "ra",
  リ: "ri",
  ル: "ru",
  レ: "re",
  ロ: "ro",
  ワ: "wa",
  ヲ: "o",
  ン: "n",
  ァ: "a",
  ィ: "i",
  ゥ: "u",
  ェ: "e",
  ォ: "o",
  ャ: "ya",
  ュ: "yu",
  ョ: "yo",
  ヴ: "vu",
};

const toKatakana = (text: string): string => {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code >= 0x3041 && code <= 0x3096 ? String.fromCodePoint(code + 0x60) : ch;
  }
  return out;
};

export const romanizeKana = (text: string): string => {
  const kata = toKatakana(text);
  let out = "";
  for (let i = 0; i < kata.length; i += 1) {
    const ch = kata[i]!;
    if (ch === "ッ") {
      const nextPair = kata.slice(i + 1, i + 3);
      const nextRomaji = KATAKANA_DIGRAPHS[nextPair] ?? KATAKANA_MONOGRAPHS[kata[i + 1] ?? ""];
      if (nextRomaji && /^[bcdfghjklmnpqrstvwxyz]/u.test(nextRomaji)) {
        out += nextRomaji[0];
      }
      continue;
    }
    if (ch === "ー") {
      const last = out[out.length - 1];
      if (last && "aeiou".includes(last)) out += last;
      continue;
    }
    const pair = kata.slice(i, i + 2);
    const digraph = KATAKANA_DIGRAPHS[pair];
    if (digraph !== undefined) {
      out += digraph;
      i += 1;
      continue;
    }
    const mono = KATAKANA_MONOGRAPHS[ch];
    if (mono !== undefined) {
      out += mono;
      continue;
    }
    out += ch;
  }
  return out;
};

export const prepareAlignmentLine = (
  text: string,
  options?: {
    readonly romanizedTokens?: ReadonlyArray<{
      readonly display: string;
      readonly romanized: string;
    }>;
  },
): PreparedAlignmentLine => {
  const trimmed = text.trim();
  const script = detectLyricScript(trimmed);
  const language = mmsLanguageCode(script);

  if (trimmed.length === 0) {
    return { script, language, romanizedText: "", words: [], alignable: false };
  }

  if (options?.romanizedTokens !== undefined) {
    const words: PreparedAlignmentWord[] = [];
    for (const item of options.romanizedTokens) {
      const clean = romanizeLatinToken(item.romanized);
      const parts = clean.length > 0 ? clean.split(" ").filter(Boolean) : [];
      words.push({
        display: item.display,
        romanized: parts.join(" "),
        tokenCount: parts.length,
      });
    }
    const romanizedText = words
      .map((w) => w.romanized)
      .filter((w) => w.length > 0)
      .join(" ");
    return {
      script,
      language,
      romanizedText,
      words,
      alignable: romanizedText.length > 0,
    };
  }

  // Unromanized Han characters need an external reading provider (such as MeCab for Japanese).
  if (HAN_RE.test(trimmed)) {
    return { script, language, romanizedText: "", words: [], alignable: false };
  }

  const rawWords = trimmed.split(/\s+/u).filter(Boolean);
  const words: PreparedAlignmentWord[] = [];
  for (const raw of rawWords) {
    let romanizedRaw = raw;
    if (HANGUL_RE.test(romanizedRaw)) {
      romanizedRaw = romanizeHangul(romanizedRaw);
    }
    if (KANA_RE.test(romanizedRaw)) {
      romanizedRaw = romanizeKana(romanizedRaw);
    }
    const clean = romanizeLatinToken(romanizedRaw);
    const parts = clean.length > 0 ? clean.split(" ").filter(Boolean) : [];
    words.push({
      display: raw,
      romanized: parts.join(" "),
      tokenCount: parts.length,
    });
  }

  const romanizedText = words
    .map((w) => w.romanized)
    .filter((w) => w.length > 0)
    .join(" ");

  return {
    script,
    language,
    romanizedText,
    words,
    alignable: romanizedText.length > 0,
  };
};

export const mapAlignedWordsToLine = (
  line: SyncedLyricLine,
  prepared: PreparedAlignmentLine,
  aligned: ReadonlyArray<RawAlignedWord>,
  windowStartMs: number,
): AlignedLyricLine => {
  if (!prepared.alignable || aligned.length === 0) {
    return { startMs: line.startMs, endMs: line.endMs, text: line.text, words: [] };
  }

  const words: AlignedLyricWord[] = [];
  let cursor = 0;
  let lastEndMs = Math.max(0, Math.min(line.startMs, windowStartMs));

  for (const item of prepared.words) {
    if (item.tokenCount === 0) {
      // Attach punctuation-only tokens to the previous word's timestamp if present.
      const prev = words[words.length - 1];
      if (prev !== undefined) {
        words[words.length - 1] = {
          ...prev,
          text: `${prev.text} ${item.display}`,
        };
      }
      continue;
    }
    const slice = aligned.slice(cursor, cursor + item.tokenCount);
    cursor += item.tokenCount;
    if (slice.length === 0) break;

    const first = slice[0]!;
    const last = slice[slice.length - 1]!;
    const rawStartMs = Math.round(windowStartMs + first.startSeconds * 1000);
    const rawEndMs = Math.round(windowStartMs + last.endSeconds * 1000);
    const startMs = Math.max(lastEndMs, rawStartMs);
    const endMs = Math.max(startMs, rawEndMs);
    const confidences = slice
      .map((entry) => entry.confidence)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    const confidence =
      confidences.length > 0
        ? confidences.reduce((sum, value) => sum + value, 0) / confidences.length
        : undefined;

    words.push({
      text: item.display,
      startMs,
      endMs,
      ...(confidence !== undefined ? { confidence } : {}),
    });
    lastEndMs = startMs;
  }

  if (words.length === 0) {
    return { startMs: line.startMs, endMs: line.endMs, text: line.text, words: [] };
  }

  return {
    startMs: words[0]!.startMs,
    endMs: Math.max(line.endMs, words[words.length - 1]!.endMs),
    text: line.text,
    words,
  };
};

export const formatLrcTimestamp = (ms: number, brackets: "[]" | "<>" = "[]"): string => {
  const clamped = Math.max(0, Math.round(ms));
  const minutes = Math.floor(clamped / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const centiseconds = Math.floor((clamped % 1000) / 10);
  return `${brackets[0]}${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(centiseconds).padStart(2, "0")}${brackets[1]}`;
};

export const parseLineSyncedLrc = (
  source: string,
  fallbackDurationMs?: number,
): ReadonlyArray<SyncedLyricLine> => {
  const parsed: Array<{ startMs: number; text: string }> = [];
  for (const rawLine of source.split(/\r?\n/u)) {
    const stamps: number[] = [];
    for (const match of rawLine.matchAll(LRC_STAMP_RE)) {
      const minutes = Number.parseInt(match[1] ?? "0", 10);
      const seconds = Number.parseInt(match[2] ?? "0", 10);
      const fraction = (match[3] ?? "0").padEnd(3, "0").slice(0, 3);
      stamps.push((minutes * 60 + seconds) * 1000 + Number.parseInt(fraction, 10));
    }
    if (stamps.length === 0) continue;
    const body = rawLine.replace(LRC_STAMP_RE, "").replace(ELRC_CUE_RE, "").trim();
    if (body.length === 0) continue;
    for (const startMs of stamps) {
      parsed.push({ startMs, text: body });
    }
  }
  parsed.sort((a, b) => a.startMs - b.startMs);

  return parsed.map((line, index) => {
    const next = parsed[index + 1];
    const defaultEnd =
      fallbackDurationMs !== undefined && fallbackDurationMs > line.startMs
        ? Math.min(fallbackDurationMs, line.startMs + 8_000)
        : line.startMs + 5_000;
    const endMs = next !== undefined && next.startMs > line.startMs ? next.startMs : defaultEnd;
    return { startMs: line.startMs, endMs, text: line.text };
  });
};

export const formatEnhancedLrc = (lines: ReadonlyArray<AlignedLyricLine>): string => {
  const out: string[] = [];
  for (const line of lines) {
    const lineStamp = formatLrcTimestamp(line.startMs, "[]");
    if (line.words.length === 0) {
      out.push(`${lineStamp}${line.text}`);
      continue;
    }
    const body = line.words
      .map((word) => `${formatLrcTimestamp(word.startMs, "<>")}${word.text}`)
      .join(" ");
    out.push(`${lineStamp}${body}`);
  }
  return out.join("\n");
};

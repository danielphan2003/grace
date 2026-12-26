// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto SHA-1 for music-align lyric and timing keys.
import * as NodeCrypto from "node:crypto";

export interface ParsedLyricCue {
  readonly startMs: number;
  readonly offset: number;
  readonly text: string;
}

export interface ParsedLyricLine {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly cues: ReadonlyArray<ParsedLyricCue>;
}

export interface OffsetSummary {
  readonly offsetMs: number;
  readonly p10Ms: number;
  readonly p90Ms: number;
  readonly words: number;
}

export interface AudioClockHeader {
  readonly source: string;
  readonly shiftMs: number;
}

export interface RenderedAlignedUnit {
  readonly offset: number;
  readonly end: number;
  readonly startMs: number;
}

export interface RenderedAlignedLine {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly units: ReadonlyArray<RenderedAlignedUnit>;
  readonly fallback?: boolean;
  readonly cueEndMs?: number;
}

const LRC_STAMP_RE = /\[(\d{1,3}:\d{2}(?:[.:]\d{1,3})?)\]/gu;
const ELRC_CUE_RE = /<(\d{1,3}:\d{2}(?:[.:]\d{1,3})?)>/gu;
const TIME_RE = /^(\d+):(\d+)(?:[.:](\d+))?$/u;
const CJK_CHAR_RE =
  /[\u3040-\u30ff\u4e00-\u9fff\u3400-\u4dbf\u3005\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/u;

export const parseTimestampMs = (raw: string): number => {
  const stamp = raw.trim();
  if (stamp.endsWith("ms")) {
    return Math.round(Number.parseFloat(stamp.slice(0, -2)) || 0);
  }
  if (stamp.endsWith("s") && !stamp.includes(":")) {
    return Math.round((Number.parseFloat(stamp.slice(0, -1)) || 0) * 1000);
  }
  if (!stamp.includes(":")) {
    return Math.round((Number.parseFloat(stamp) || 0) * 1000);
  }
  const parts = stamp.split(":");
  if (parts.length === 3) {
    const hours = Number.parseInt(parts[0] ?? "0", 10);
    const minutes = Number.parseInt(parts[1] ?? "0", 10);
    const seconds = Number.parseFloat(parts[2] ?? "0");
    return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
  }
  const match = TIME_RE.exec(stamp);
  if (!match) return 0;
  const minutes = Number.parseInt(match[1] ?? "0", 10);
  const seconds = Number.parseInt(match[2] ?? "0", 10);
  const frac = (match[3] ?? "0").padEnd(3, "0").slice(0, 3);
  return (minutes * 60 + seconds) * 1000 + Number.parseInt(frac, 10);
};

export const formatLrcTimestampMs = (ms: number, brackets: "[]" | "<>" = "[]"): string => {
  const clamped = Math.max(0, Math.round(ms));
  const minutes = Math.floor(clamped / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const centiseconds = Math.floor((clamped % 1000) / 10);
  return `${brackets[0]}${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(centiseconds).padStart(2, "0")}${brackets[1]}`;
};

const decodeXmlEntities = (value: string): string =>
  value
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/gu, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

interface XmlElement {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: Array<XmlElement | string>;
}

const parseXmlAttrs = (rawAttrs: string): Record<string, string> => {
  const attrs: Record<string, string> = {};
  const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  for (const match of rawAttrs.matchAll(attrRe)) {
    const rawKey = match[1] ?? "";
    const localKey = rawKey.includes(":") ? rawKey.slice(rawKey.indexOf(":") + 1) : rawKey;
    const value = decodeXmlEntities(match[2] ?? match[3] ?? "");
    attrs[rawKey] = value;
    attrs[localKey] = value;
  }
  return attrs;
};

const parseSimpleXml = (source: string): XmlElement => {
  const root: XmlElement = { tag: "__root__", attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  const tokenRe =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[\s\S]*?>|<\/([^\s>]+)\s*>|<([^\s/>]+)([^>]*?)(\/?)>/gu;

  let lastIndex = 0;
  for (const match of source.matchAll(tokenRe)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      const text = decodeXmlEntities(source.slice(lastIndex, index));
      if (text.length > 0) {
        stack[stack.length - 1]!.children.push(text);
      }
    }
    lastIndex = index + match[0].length;

    const cdata = match[1];
    if (cdata !== undefined) {
      stack[stack.length - 1]!.children.push(cdata);
      continue;
    }

    const closingTag = match[2];
    if (closingTag !== undefined) {
      const localClose = closingTag.includes(":")
        ? closingTag.slice(closingTag.indexOf(":") + 1)
        : closingTag;
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i]!.tag === localClose) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const openTag = match[3];
    if (openTag !== undefined) {
      const localTag = openTag.includes(":") ? openTag.slice(openTag.indexOf(":") + 1) : openTag;
      const attrs = parseXmlAttrs(match[4] ?? "");
      const selfClosing = match[5] === "/";
      const el: XmlElement = { tag: localTag, attrs, children: [] };
      stack[stack.length - 1]!.children.push(el);
      if (!selfClosing) {
        stack.push(el);
      }
    }
  }
  if (lastIndex < source.length) {
    const trailing = decodeXmlEntities(source.slice(lastIndex));
    if (trailing.length > 0) {
      stack[stack.length - 1]!.children.push(trailing);
    }
  }
  return root;
};

const collectElementsByTag = (node: XmlElement, tag: string, out: XmlElement[]): void => {
  if (node.tag === tag) {
    out.push(node);
  }
  for (const child of node.children) {
    if (typeof child !== "string") {
      collectElementsByTag(child, tag, out);
    }
  }
};

const cueOffsetsFromPairs = (
  text: string,
  cues: ReadonlyArray<{ readonly startMs: number; readonly cueText: string }>,
): ReadonlyArray<ParsedLyricCue> => {
  const offsets: ParsedLyricCue[] = [];
  let cursor = 0;
  for (const { startMs, cueText } of cues) {
    const clean = cueText.trim();
    const pos = clean.length > 0 ? text.indexOf(clean, cursor) : -1;
    const offset = pos >= 0 ? pos : cursor;
    offsets.push({ startMs, offset, text: clean });
    cursor = offset + clean.length;
  }
  return offsets;
};

/**
 * Parses `.ttml`, `.elrc`, or `.lrc` lyrics matching `music-align`'s `parse_lyrics`.
 * Nested TTML spans keep their own timing; `x-bg`, `x-translation`, and `x-roman`
 * roles are excluded.
 */
export const parseLyrics = (
  source: string,
  format: "lrc" | "elrc" | "ttml",
  fallbackDurationMs?: number,
): ReadonlyArray<ParsedLyricLine> => {
  const rawLines: Array<{
    startMs: number;
    endMs: number | undefined;
    text: string;
    cues: ReadonlyArray<ParsedLyricCue>;
  }> = [];

  if (format === "ttml") {
    const root = parseSimpleXml(source);
    const paragraphs: XmlElement[] = [];
    collectElementsByTag(root, "p", paragraphs);
    let nextNodeId = 1;

    for (const p of paragraphs) {
      const beginAttr = p.attrs.begin;
      if (!beginAttr) continue;

      const parts: string[] = [];
      const marks: Array<{ readonly startMs: number; readonly rawOffset: number }> = [];
      const seen = new Set<number>();
      let cursor = 0;

      const emit = (value: string, timing?: { readonly startMs: number; readonly id: number }) => {
        parts.push(value);
        if (timing !== undefined && value.trim().length > 0 && !seen.has(timing.id)) {
          seen.add(timing.id);
          const leadingSpaces = value.length - value.trimStart().length;
          marks.push({ startMs: timing.startMs, rawOffset: cursor + leadingSpaces });
        }
        cursor += value.length;
      };

      const visit = (
        node: XmlElement,
        inherited?: { readonly startMs: number; readonly id: number },
      ) => {
        const role = node.attrs.role ?? "";
        if (role.includes("x-bg") || role.includes("x-translation") || role.includes("x-roman")) {
          return;
        }
        const timing = node.attrs.begin
          ? { startMs: parseTimestampMs(node.attrs.begin), id: nextNodeId++ }
          : inherited;
        for (const child of node.children) {
          if (typeof child === "string") {
            emit(child, timing);
          } else {
            visit(child, timing);
          }
        }
      };

      // A <p>'s line timestamp is not itself a word cue.
      for (const child of p.children) {
        if (typeof child === "string") {
          emit(child, undefined);
        } else {
          visit(child, undefined);
        }
      }

      const rawText = parts.join("");
      const text = rawText.replace(/\s+/gu, " ").trim();
      if (text.length === 0) continue;

      const cueOffsets = collapsedCueOffsets(rawText, marks);
      const cues: Array<{ startMs: number; offset: number; text: string }> = marks.map(
        (mark, i) => ({
          startMs: mark.startMs,
          offset: cueOffsets[i]!,
          text: "",
        }),
      );
      for (let i = 0; i < cues.length; i += 1) {
        const stop = i + 1 < cues.length ? cues[i + 1]!.offset : text.length;
        cues[i]!.text = text.slice(cues[i]!.offset, stop).trim();
      }
      rawLines.push({
        startMs: parseTimestampMs(beginAttr),
        endMs: p.attrs.end ? parseTimestampMs(p.attrs.end) : undefined,
        text,
        cues,
      });
    }
  } else {
    let offsetMs = 0;
    const splitLines = source.split(/\r?\n/u);
    for (const raw of splitLines) {
      const offsetMatch = /^\[offset:\s*([+-]?\d+)\s*\]$/iu.exec(
        raw.replace(/^\uFEFF/u, "").trim(),
      );
      if (offsetMatch) {
        const parsed = Number.parseInt(offsetMatch[1] ?? "0", 10);
        if (Number.isFinite(parsed)) offsetMs = parsed;
      }
    }
    const shift = (ms: number) => Math.max(0, ms - offsetMs);

    for (const raw of splitLines) {
      const stamps = [...raw.matchAll(LRC_STAMP_RE)].map((m) => m[1]!).filter(Boolean);
      if (stamps.length === 0) continue;
      const body = raw.replace(LRC_STAMP_RE, "");
      const marks = [...body.matchAll(ELRC_CUE_RE)];
      const plain = body.replace(ELRC_CUE_RE, "").trim();
      if (plain.length === 0) continue;

      const pairs: Array<{ readonly startMs: number; readonly cueText: string }> = [];
      for (let i = 0; i < marks.length; i += 1) {
        const mark = marks[i]!;
        const startIdx = (mark.index ?? 0) + mark[0].length;
        const stopIdx = i + 1 < marks.length ? (marks[i + 1]!.index ?? body.length) : body.length;
        const cueText = body.slice(startIdx, stopIdx);
        if (cueText.trim().length > 0) {
          pairs.push({ startMs: shift(parseTimestampMs(mark[1]!)), cueText });
        }
      }

      const cues = cueOffsetsFromPairs(plain, pairs);
      for (const stamp of stamps) {
        rawLines.push({
          startMs: shift(parseTimestampMs(stamp)),
          endMs: undefined,
          text: plain,
          cues,
        });
      }
    }
  }

  rawLines.sort((a, b) => a.startMs - b.startMs);

  return rawLines.map((line, index) => {
    const next = rawLines[index + 1];
    const defaultEnd =
      fallbackDurationMs !== undefined && fallbackDurationMs > line.startMs
        ? Math.min(fallbackDurationMs, line.startMs + 8_000)
        : line.startMs + 5_000;
    const endMs =
      line.endMs !== undefined
        ? line.endMs
        : next !== undefined && next.startMs > line.startMs
          ? next.startMs
          : defaultEnd;
    return {
      startMs: line.startMs,
      endMs: Math.max(line.startMs + 500, endMs),
      text: line.text,
      cues: line.cues,
    };
  });
};

const ENGLISH_ONSETS: ReadonlySet<string> = new Set([
  "bl",
  "br",
  "ch",
  "cl",
  "cr",
  "dr",
  "fl",
  "fr",
  "gl",
  "gr",
  "ph",
  "pl",
  "pr",
  "qu",
  "sc",
  "sch",
  "scr",
  "sh",
  "sk",
  "sl",
  "sm",
  "sn",
  "sp",
  "spl",
  "spr",
  "st",
  "str",
  "sw",
  "th",
  "thr",
  "tr",
  "tw",
  "wh",
  "wr",
]);

// Silent-e compound prefixes / suffixes where the written vowel 'e' is not pronounced
// as a separate syllable in sung English ("some|thing", "love|ly", "every|one").
const SILENT_E_COMPOUND_PREFIXES: ReadonlyArray<string> = [
  "some",
  "love",
  "life",
  "time",
  "name",
  "home",
  "make",
  "take",
  "give",
  "live",
  "come",
  "care",
  "hope",
  "safe",
  "nice",
  "wide",
  "side",
  "line",
  "fine",
  "lone",
  "more",
  "bare",
  "rare",
  "pure",
  "sure",
  "late",
  "hate",
  "fate",
  "wake",
  "fade",
  "save",
  "wave",
  "move",
  "rose",
  "close",
  "whole",
  "else",
  "grace",
  "peace",
  "place",
  "space",
  "voice",
  "house",
  "heart",
];

const SILENT_E_SUFFIXES: ReadonlyArray<string> = [
  "thing",
  "where",
  "body",
  "one",
  "time",
  "times",
  "how",
  "day",
  "days",
  "way",
  "ways",
  "more",
  "less",
  "ness",
  "ment",
  "ments",
  "ful",
  "ly",
  "ship",
  "work",
  "side",
  "light",
  "line",
  "land",
  "sick",
  "town",
  "ward",
  "wise",
  "self",
  "selves",
];

const isUnicodeWhitespaceCode = (code: number): boolean => {
  if (code <= 0x20) {
    return (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x0c ||
      code === 0x0b
    );
  }
  if (code < 0xa0) return false;
  if (code === 0xa0 || code === 0x1680 || code === 0x2028 || code === 0x2029) return true;
  if (code >= 0x2000 && code <= 0x200a) return true;
  return code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
};

const collapsedCueOffsets = (
  rawText: string,
  marks: ReadonlyArray<{ readonly startMs: number; readonly rawOffset: number }>,
): number[] => {
  const offsets = new Array<number>(marks.length);
  if (marks.length === 0) return offsets;

  let sorted = true;
  for (let i = 1; i < marks.length; i += 1) {
    if (marks[i]!.rawOffset < marks[i - 1]!.rawOffset) {
      sorted = false;
      break;
    }
  }
  const order = sorted
    ? null
    : Array.from({ length: marks.length }, (_, i) => i).sort(
        (a, b) => marks[a]!.rawOffset - marks[b]!.rawOffset,
      );

  let rawIdx = 0;
  let collapsedLen = 0;
  let seenNonWs = false;
  let inWs = false;
  const textLen = rawText.length;

  for (let k = 0; k < marks.length; k += 1) {
    const markIdx = order ? order[k]! : k;
    const target = Math.max(0, Math.min(marks[markIdx]!.rawOffset, textLen));
    while (rawIdx < target) {
      if (isUnicodeWhitespaceCode(rawText.charCodeAt(rawIdx))) {
        if (seenNonWs && !inWs) {
          collapsedLen += 1;
          inWs = true;
        }
      } else {
        seenNonWs = true;
        inWs = false;
        collapsedLen += 1;
      }
      rawIdx += 1;
    }
    offsets[markIdx] = collapsedLen;
  }

  return offsets;
};

const asciiWordLetters = (word: string): string => {
  let out = "";
  for (let i = 0; i < word.length; i += 1) {
    const code = word.charCodeAt(i);
    if (code < 0x80) {
      if (code >= 0x61 && code <= 0x7a) {
        out += word[i]!;
      } else if (code >= 0x41 && code <= 0x5a) {
        out += String.fromCharCode(code + 32);
      } else {
        out += " ";
      }
      continue;
    }
    const cp = word.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    if (cp > 0xffff) i += 1;
    const folded = ch.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
    const first = folded[0] ?? "";
    out += first >= "a" && first <= "z" ? first : " ";
  }
  return out;
};

const vowelGroups = (letters: string): Array<[number, number]> => {
  const groups: Array<[number, number]> = [];
  for (const match of letters.matchAll(/[aeiouy]+/gu)) {
    const start = match.index ?? 0;
    groups.push([start, start + match[0].length]);
  }
  return groups;
};

/**
 * Port of `music-align`'s `_onset_splits` with spoken silent-e compound handling
 * (`some|thing`, `love|ly`, `walked` vs `want|ed`, `lit|tle`, `laugh|ing`, `bet|ter`).
 */
export const onsetSplits = (word: string): ReadonlyArray<number> => {
  const letters = asciiWordLetters(word);
  const nuclei = vowelGroups(letters);
  if (nuclei.length <= 1) return [];

  const syllabicLe =
    letters.length > 3 &&
    letters.endsWith("le") &&
    !"aeiouy ".includes(letters[letters.length - 3] ?? " ");

  // Trailing silent 'e' (unless syllabic -le).
  const last = nuclei[nuclei.length - 1]!;
  if (nuclei.length > 1 && letters.slice(last[0]) === "e" && !syllabicLe) {
    nuclei.pop();
  }

  // Trailing non-syllabic '-ed' / '-es' when not preceded by t/d (for -ed) or sibilant (for -es).
  if (nuclei.length > 1) {
    const tail = nuclei[nuclei.length - 1]!;
    const suffix = letters.slice(tail[0]);
    const before = letters[tail[0] - 1] ?? "";
    if (suffix === "ed" && before !== "t" && before !== "d" && before !== " ") {
      nuclei.pop();
    } else if (
      suffix === "es" &&
      !"sxz".includes(before) &&
      !letters.slice(Math.max(0, tail[0] - 2), tail[0]).match(/^(ch|sh)$/u) &&
      before !== " "
    ) {
      nuclei.pop();
    }
  }

  // Merge medial silent 'e' at known compound boundaries ("some|thing", "love|ly").
  const compact = letters.replaceAll(" ", "");
  if (nuclei.length > 2 && compact === letters) {
    for (const prefix of SILENT_E_COMPOUND_PREFIXES) {
      if (letters.startsWith(prefix) && letters.length > prefix.length) {
        const rest = letters.slice(prefix.length);
        if (SILENT_E_SUFFIXES.some((sfx) => rest === sfx || rest.startsWith(sfx))) {
          const silentEIdx = prefix.length - 1;
          const groupIdx = nuclei.findIndex(([a, b]) => a === silentEIdx && b === silentEIdx + 1);
          if (groupIdx > 0 && groupIdx < nuclei.length - 1) {
            nuclei[groupIdx - 1] = [nuclei[groupIdx - 1]![0], nuclei[groupIdx]![1]];
            nuclei.splice(groupIdx, 1);
          }
          break;
        }
      }
    }
  }

  // Merge middle silent 'e' in "every*" ("ev|ery|one", "ev|ery|thing" -> 2 syllables in "every").
  if (letters.startsWith("every") && nuclei.length >= 2) {
    const second = nuclei[1]!;
    if (second[0] === 2 && second[1] === 3) {
      nuclei[0] = [nuclei[0]![0], second[1]];
      nuclei.splice(1, 1);
    }
  }

  if (nuclei.length <= 1) return [];

  const splits: number[] = [];
  for (let i = 0; i < nuclei.length - 1; i += 1) {
    const a = nuclei[i]![1];
    const b = nuclei[i + 1]![0];
    const cluster = letters.slice(a, b);
    let pos: number;
    if (cluster.includes(" ")) {
      pos = Math.max(a, b - 1);
    } else if (cluster.endsWith("gh")) {
      pos = b;
    } else if (syllabicLe && b === letters.length - 1) {
      pos = b - 2;
    } else if (cluster.length > 1 && cluster[cluster.length - 1] === cluster[cluster.length - 2]) {
      pos = b - 1;
    } else {
      pos = Math.max(a, b - 1);
      for (const n of [3, 2]) {
        if (n <= cluster.length) {
          const tail = cluster.slice(cluster.length - n);
          if (ENGLISH_ONSETS.has(tail) && !tail.startsWith("s")) {
            pos = b - n;
            break;
          }
        }
      }
    }
    if (pos > 0 && pos < word.length) {
      splits.push(pos);
    }
  }
  return splits;
};

export interface SyllableSpan {
  readonly offset: number;
  readonly end: number;
  readonly text: string;
  readonly isWordStart: boolean;
}

/**
 * Splits a Latin unit span `[offset, end)` into syllable spans using `onsetSplits`.
 * CJK units are returned unchanged (already single-character units).
 */
export const splitUnitIntoSyllables = (
  lineText: string,
  offset: number,
  end: number,
): ReadonlyArray<SyllableSpan> => {
  const value = lineText.slice(offset, end);
  if (CJK_CHAR_RE.test(value)) {
    return [{ offset, end, text: value, isWordStart: true }];
  }
  const positions = new Set<number>([offset, end]);
  const wordRe = /[\p{L}]+(?:['’][\p{L}]+)*/gu;
  for (const match of value.matchAll(wordRe)) {
    const word = match[0];
    const base = offset + (match.index ?? 0);
    for (const split of onsetSplits(word)) {
      positions.add(base + split);
    }
  }
  const sorted = [...positions].sort((a, b) => a - b);
  const spans: SyllableSpan[] = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (b > a) {
      spans.push({
        offset: a,
        end: b,
        text: lineText.slice(a, b),
        isWordStart: i === 0,
      });
    }
  }
  return spans;
};

export const lyricsKey = (lines: ReadonlyArray<{ readonly text: string }>): string =>
  NodeCrypto.createHash("sha1")
    .update(lines.map((line) => line.text.trim()).join("\n"), "utf8")
    .digest("hex");

export const timingKey = (lines: ReadonlyArray<{ readonly startMs: number }>): string =>
  NodeCrypto.createHash("sha1")
    .update(lines.map((line) => String(Math.round(line.startMs))).join("\n"), "utf8")
    .digest("hex");

const quantile = (ordered: ReadonlyArray<number>, q: number): number =>
  ordered[Math.min(ordered.length - 1, Math.floor((ordered.length - 1) * q))] ?? 0;

export const median = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0;
  const ordered = [...values].sort((a, b) => a - b);
  const mid = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 1 ? ordered[mid]! : (ordered[mid - 1]! + ordered[mid]!) / 2;
};

export const summarizeOffset = (deltas: ReadonlyArray<number>): OffsetSummary | undefined => {
  if (deltas.length === 0) return undefined;
  const ordered = [...deltas].sort((a, b) => a - b);
  return {
    offsetMs: Math.round(median(ordered)),
    p10Ms: Math.round(quantile(ordered, 0.1)),
    p90Ms: Math.round(quantile(ordered, 0.9)),
    words: ordered.length,
  };
};

/**
 * Renders Enhanced LRC matching `music-align` v2 (`alignment.py:render_elrc`):
 * `[re:music-align <version> <key>]`, optional `[music-align:audio <timingKey> <shiftMs>]`,
 * exact line text reconstructed from cues, closing `<>` cue, and fallback lines without word cues.
 */
export const renderMusicAlignElrc = (
  lines: ReadonlyArray<RenderedAlignedLine>,
  options: {
    readonly version: string;
    readonly key: string;
    readonly audioClock?: AudioClockHeader;
  },
): string => {
  const out: string[] = [`[re:music-align ${options.version} ${options.key}]`];
  if (options.audioClock !== undefined) {
    out.push(`[music-align:audio ${options.audioClock.source} ${options.audioClock.shiftMs}]`);
  }
  for (const line of lines) {
    const units = line.units.filter((u) => u.end > u.offset);
    if (line.fallback || units.length === 0) {
      out.push(`${formatLrcTimestampMs(line.startMs, "[]")}${line.text}`);
      continue;
    }
    const pieces: string[] = [];
    if (units[0]!.offset > 0) {
      pieces.push(line.text.slice(0, units[0]!.offset));
    }
    for (let i = 0; i < units.length; i += 1) {
      const unit = units[i]!;
      const stop = i + 1 < units.length ? units[i + 1]!.offset : line.text.length;
      pieces.push(
        `${formatLrcTimestampMs(unit.startMs, "<>")}${line.text.slice(unit.offset, stop)}`,
      );
    }
    if (line.cueEndMs !== undefined) {
      pieces.push(formatLrcTimestampMs(line.cueEndMs, "<>"));
    }
    out.push(`${formatLrcTimestampMs(line.startMs, "[]")}${pieces.join("")}`);
  }
  return `${out.join("\n")}\n`;
};

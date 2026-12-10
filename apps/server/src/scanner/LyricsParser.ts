import {
  LyricLine,
  LyricsDocument,
  type LyricsFormat,
  type LyricVoice,
  type LyricWord,
  type TrackId,
} from "@grace/contracts";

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

const readXmlAttr = (attrs: string, name: string): string | undefined => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*"([^"]*)"`, "u").exec(attrs);
  return match?.[1] !== undefined ? decodeXmlEntities(match[1]) : undefined;
};

const stripTags = (xml: string): string => decodeXmlEntities(xml.replace(/<[^>]+>/gu, ""));

const parseItunesAuxMap = (xml: string, sectionTag: string): Map<string, string> => {
  const result = new Map<string, string>();
  const sectionPattern = new RegExp(`<${sectionTag}[^>]*>([\\s\\S]*?)<\\/${sectionTag}>`, "gu");
  const textPattern = /<text\b([^>]*)>([\s\S]*?)<\/text>/gu;

  for (const section of xml.matchAll(sectionPattern)) {
    const body = section[1] ?? "";
    for (const item of body.matchAll(textPattern)) {
      const attrs = item[1] ?? "";
      const key = readXmlAttr(attrs, "for");
      if (key === undefined || result.has(key)) continue;
      const value = stripTags(item[2] ?? "").trim();
      if (value.length > 0) result.set(key, value);
    }
  }
  return result;
};

const resolveVoice = (attrs: string): LyricVoice => {
  const role = readXmlAttr(attrs, "ttm:role");
  if (role === "x-bg") return "background";
  const agent = readXmlAttr(attrs, "ttm:agent");
  if (agent === "v2") return "duet";
  return "lead";
};

export const parseTtmlLyrics = (trackId: TrackId, xml: string): LyricsDocument => {
  const langMatch = /<tt\b[^>]*\bxml:lang="([^"]+)"/u.exec(xml);
  const language = langMatch?.[1]?.trim();

  const translations = parseItunesAuxMap(xml, "itunes:translations");
  const transliterations = parseItunesAuxMap(xml, "itunes:transliterations");

  const lines: Array<LyricLine> = [];
  const pPattern = /<p\b([^>]*)>([\s\S]*?)<\/p>/gu;
  const spanPattern = /<span\b([^>]*)>([\s\S]*?)<\/span>/gu;

  for (const match of xml.matchAll(pPattern)) {
    const attrs = match[1] ?? "";
    const inner = match[2] ?? "";
    const startMs = parseTimestampMs(readXmlAttr(attrs, "begin") ?? "") ?? 0;
    const endMs = parseTimestampMs(readXmlAttr(attrs, "end") ?? "") ?? startMs + 3_000;
    const itunesKey = readXmlAttr(attrs, "itunes:key");
    const voice = resolveVoice(attrs);

    const words: Array<LyricWord> = [];
    const bgLines: Array<LyricLine> = [];
    const leadFragments: Array<string> = [];
    let inlineRomanization: string | undefined;
    let inlineTranslation: string | undefined;

    for (const span of inner.matchAll(spanPattern)) {
      const spanAttrs = span[1] ?? "";
      const spanRole = readXmlAttr(spanAttrs, "ttm:role");
      const spanText = stripTags(span[2] ?? "").trim();
      if (spanText.length === 0) continue;

      if (spanRole === "x-roman") {
        inlineRomanization =
          inlineRomanization !== undefined ? `${inlineRomanization} ${spanText}` : spanText;
        continue;
      }
      if (spanRole === "x-translation") {
        inlineTranslation =
          inlineTranslation !== undefined ? `${inlineTranslation} ${spanText}` : spanText;
        continue;
      }

      const spanStart = parseTimestampMs(readXmlAttr(spanAttrs, "begin") ?? "") ?? startMs;
      const spanEnd = parseTimestampMs(readXmlAttr(spanAttrs, "end") ?? "") ?? endMs;
      const spanRomanization = readXmlAttr(spanAttrs, "grace:romanization");

      if (spanRole === "x-bg") {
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
                ...(spanRomanization !== undefined ? { romanization: spanRomanization } : {}),
              },
            ],
          }),
        );
        continue;
      }

      leadFragments.push(spanText);
      words.push({
        startMs: spanStart,
        endMs: spanEnd,
        text: spanText,
        ...(spanRomanization !== undefined ? { romanization: spanRomanization } : {}),
      });
    }

    const lineText =
      leadFragments.length > 0
        ? leadFragments.join(" ")
        : stripTags(inner).replace(/\s+/gu, " ").trim();
    if (lineText.length === 0 && bgLines.length === 0) continue;

    const romanization =
      inlineRomanization ??
      readXmlAttr(attrs, "grace:romanization") ??
      (itunesKey !== undefined ? transliterations.get(itunesKey) : undefined);
    const translation =
      inlineTranslation ??
      readXmlAttr(attrs, "grace:translation") ??
      (itunesKey !== undefined ? translations.get(itunesKey) : undefined);

    if (lineText.length > 0) {
      lines.push(
        LyricLine.make({
          startMs,
          endMs,
          text: lineText,
          ...(romanization !== undefined && romanization.length > 0 ? { romanization } : {}),
          ...(translation !== undefined && translation.length > 0 ? { translation } : {}),
          voice,
          words,
        }),
      );
    }
    for (const bg of bgLines) {
      lines.push(bg);
    }
  }

  lines.sort((left, right) => left.startMs - right.startMs);

  return LyricsDocument.make({
    trackId,
    format: "ttml",
    ...(language !== undefined && language.length > 0 ? { language } : {}),
    lines,
  });
};

const parseLrcTimestampMs = (minutes: string, seconds: string, frac: string): number => {
  const min = Number.parseInt(minutes, 10);
  const sec = Number.parseInt(seconds, 10);
  const ms =
    frac.length === 2 ? Number.parseInt(frac, 10) * 10 : Number.parseInt(frac.slice(0, 3), 10);
  return (min * 60 + sec) * 1_000 + ms;
};

export const parseLrcLyrics = (
  trackId: TrackId,
  content: string,
  format: "elrc" | "lrc",
): LyricsDocument => {
  const rawLines = content.split(/\r?\n/u);
  const parsedEntries: Array<{
    readonly startMs: number;
    readonly text: string;
    readonly words: Array<{ readonly startMs: number; readonly text: string }>;
  }> = [];

  const lineTagPattern = /^\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]\s*(.*)$/u;
  const wordTagPattern = /<(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?>([^<]*)/gu;

  for (const rawLine of rawLines) {
    const lineMatch = lineTagPattern.exec(rawLine.trim());
    if (lineMatch === null) continue;
    const startMs = parseLrcTimestampMs(
      lineMatch[1] ?? "0",
      lineMatch[2] ?? "0",
      lineMatch[3] ?? "0",
    );
    const rest = lineMatch[4] ?? "";

    const words: Array<{ readonly startMs: number; readonly text: string }> = [];
    for (const wordMatch of rest.matchAll(wordTagPattern)) {
      const wordText = (wordMatch[4] ?? "").trim();
      if (wordText.length === 0) continue;
      const wordStart = parseLrcTimestampMs(
        wordMatch[1] ?? "0",
        wordMatch[2] ?? "0",
        wordMatch[3] ?? "0",
      );
      words.push({ startMs: wordStart, text: wordText });
    }

    const plainText = words.length > 0 ? words.map((word) => word.text).join(" ") : rest.trim();
    if (plainText.length === 0) continue;
    parsedEntries.push({ startMs, text: plainText, words });
  }

  parsedEntries.sort((left, right) => left.startMs - right.startMs);

  const lines: Array<LyricLine> = parsedEntries.map((entry, idx) => {
    const nextStart = parsedEntries[idx + 1]?.startMs;
    const lineEnd =
      nextStart !== undefined && nextStart > entry.startMs ? nextStart : entry.startMs + 3_000;
    const words: Array<LyricWord> = entry.words.map((word, wordIdx) => {
      const nextWordStart = entry.words[wordIdx + 1]?.startMs;
      const wordEnd =
        nextWordStart !== undefined && nextWordStart > word.startMs ? nextWordStart : lineEnd;
      return {
        startMs: word.startMs,
        endMs: wordEnd,
        text: word.text,
      };
    });
    return LyricLine.make({
      startMs: entry.startMs,
      endMs: lineEnd,
      text: entry.text,
      voice: "lead",
      words,
    });
  });

  return LyricsDocument.make({
    trackId,
    format,
    lines,
  });
};

const parsePlainLyrics = (trackId: TrackId, content: string): LyricsDocument => {
  const lines = content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((text, idx) =>
      LyricLine.make({
        startMs: idx * 3_000,
        endMs: (idx + 1) * 3_000,
        text,
        voice: "lead",
        words: [],
      }),
    );

  return LyricsDocument.make({
    trackId,
    format: "plain",
    lines,
  });
};

export const parseLyricsByFormat = (
  trackId: TrackId,
  format: LyricsFormat,
  content: string,
): LyricsDocument => {
  switch (format) {
    case "ttml":
      return parseTtmlLyrics(trackId, content);
    case "elrc":
    case "lrc":
      return parseLrcLyrics(trackId, content, format);
    case "plain":
      return parsePlainLyrics(trackId, content);
  }
};

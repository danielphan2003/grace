import { describe, expect, test } from "bun:test";

import * as SearchText from "./SearchText.ts";

const STROKE_FOLD_MAP: Readonly<Record<string, string>> = {
  đ: "d",
  ł: "l",
  ø: "o",
  ı: "i",
  ß: "ss",
};

const referenceFold = (input: string): string =>
  input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[đłøıß]/gu, (char) => STROKE_FOLD_MAP[char] ?? char)
    .replace(/[\u2018\u2019\u02bc\u2032]/gu, "'")
    .replace(/[\u201c\u201d]/gu, '"')
    .replace(/\s+/gu, " ")
    .trim();

const ASCII_SAMPLES = [
  "Bohemian Rhapsody",
  "  Grace   Note  ",
  "Don't Look Back",
  "Song (Official Video) [Remastered]",
  "A\tB\nC\r\nD",
  "UPPER lower 123",
  "  ",
  "plain",
];

const UNICODE_SAMPLES = [
  "Đêm Đông Hà Nội",
  "Café del Mar",
  "Łódź & Søren",
  "İstanbul Diyarbakır",
  "Große Straße",
  "Don’t Look ‘Back’",
  "  “Tau   Ceti”  ",
  "故梦",
  "夜に駆ける",
  "双笙 - 故梦",
  "한국어 노래",
  "Ελληνικά τραγούδια",
  "Привет мир",
  "e\u0301 combining",
  "a\u00a0b\u2003c",
  "emoji 🎵 test",
];

describe("@grace/server/library/SearchText", () => {
  test("matches the reference fold for 10,000 ASCII and Unicode strings", () => {
    for (let index = 0; index < 10_000; index += 1) {
      const source = index % 5 === 0 ? UNICODE_SAMPLES : ASCII_SAMPLES;
      const input = `${source[index % source.length]} ${index}`;
      expect(SearchText.foldSearchText(input)).toBe(referenceFold(input));
    }
  });

  test("matches the reference fold for every ASCII code point and whitespace edge cases", () => {
    const edgeInputs: string[] = [];
    for (let code = 0; code < 128; code += 1) {
      edgeInputs.push(String.fromCharCode(code));
      edgeInputs.push(`A${String.fromCharCode(code)}Z`);
    }
    edgeInputs.push("", " ", "  ", "\t\n", "a  b", " a\tb ", "a\x00b", "\x7f");
    for (const input of edgeInputs) {
      expect(SearchText.foldSearchText(input)).toBe(referenceFold(input));
    }
  });
});

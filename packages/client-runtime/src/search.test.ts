import { describe, expect, it } from "vite-plus/test";

import {
  buildFtsPrefixQuery,
  createTrackSearchIndex,
  foldSearchText,
  nextReconnectDelayMs,
  searchIndexRevision,
} from "./index.ts";

describe("@grace/client-runtime search and reconnect", () => {
  it("folds diacritics, stroke letters, and curly quotes consistently", () => {
    expect(foldSearchText("Café del Mar")).toBe("cafe del mar");
    expect(foldSearchText("Đêm Đông Hà Nội")).toBe("dem dong ha noi");
    expect(foldSearchText("Łódź & Søren")).toBe("lodz & soren");
    expect(foldSearchText("İstanbul Diyarbakır")).toBe("istanbul diyarbakir");
    expect(foldSearchText("Große Straße")).toBe("grosse strasse");
    expect(foldSearchText("Don’t Look ‘Back’")).toBe("don't look 'back'");
    expect(foldSearchText("  “Tau   Ceti”  ")).toBe('"tau ceti"');
  });

  it("builds safe FTS5 prefix queries from folded terms", () => {
    expect(buildFtsPrefixQuery("")).toBe("");
    expect(buildFtsPrefixQuery('   "" ---  ')).toBe("");
    expect(buildFtsPrefixQuery("Đêm Café")).toBe('"dem"* AND "cafe"*');
    expect(buildFtsPrefixQuery('O’Connor "Live"')).toBe('"o\'connor"* AND "live"*');
    expect(buildFtsPrefixQuery("星を聴く")).toBe('"星を聴く"*');
  });

  it("matches naive substring semantics across randomized and edge-case queries", () => {
    let seed = 0x1badb002;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const alphabet = ["a", "b", "c", "A", " ", "é", "Đ", "東", "'", '"', "1", "9", "-", "😀"];
    const randomText = (maxLength: number) => {
      const length = Math.floor(random() * (maxLength + 1));
      let text = "";
      for (let i = 0; i < length; i += 1) {
        text += alphabet[Math.floor(random() * alphabet.length)]!;
      }
      return text;
    };
    const haystacks = Array.from({ length: 80 }, () => randomText(24));
    const index = createTrackSearchIndex(haystacks);
    const expectedTerms = (terms: readonly string[]) => {
      const active = terms.filter((term) => term.length > 0);
      const matches: number[] = [];
      for (let i = 0; i < haystacks.length; i += 1) {
        if (active.every((term) => haystacks[i]!.includes(term))) matches.push(i);
      }
      return matches;
    };
    const expectedPhrase = (phrase: string) => {
      const matches: number[] = [];
      for (let i = 0; i < haystacks.length; i += 1) {
        if (haystacks[i]!.includes(phrase)) matches.push(i);
      }
      return matches;
    };

    for (let i = 0; i < 500; i += 1) {
      const phrase = randomText(8);
      expect(index.matchPhrase(phrase)).toEqual(expectedPhrase(phrase));
      const terms = Array.from({ length: 1 + Math.floor(random() * 3) }, () =>
        randomText(6).replace(/\s+/gu, ""),
      );
      expect(index.matchTerms(terms)).toEqual(expectedTerms(terms));
    }

    const edgeTerms = [
      [],
      [""],
      ["a"],
      ["A"],
      ["é"],
      ["東"],
      ["ab"],
      ["abc"],
      ["a", "b"],
      ["abc", "def"],
      ["long".repeat(20)],
    ];
    for (const terms of edgeTerms) {
      expect(index.matchTerms(terms)).toEqual(expectedTerms(terms));
    }
    const edgePhrases = [
      "",
      "a",
      " ",
      "   ",
      "a b",
      " a ",
      "a  b",
      "é",
      "東",
      "😀",
      "missing phrase",
      "long".repeat(20),
    ];
    for (const phrase of edgePhrases) {
      expect(index.matchPhrase(phrase)).toEqual(expectedPhrase(phrase));
    }
  });

  it("never misses matching substrings across unicode, whitespace, punctuation, and long text", () => {
    const samples = [
      "",
      "a",
      "ab",
      "abc",
      "café",
      "cafe\u0301",
      "Đêm Đông Hà Nội",
      "東京タワー",
      "don't look 'back'",
      "  “tau   ceti”  ",
      "a  b\tc\nd",
      "😀😀",
      "Straße",
      "İstanbul",
      "x".repeat(200),
      "zzz-999",
      "a1b2c3d4",
    ];
    const haystacks = samples.concat([
      "night drive",
      "alpha beta gamma",
      "đường phố",
      "夜に駆ける",
      "😀 é 東 mixed",
      "punctuation.,;:!?-_",
    ]);
    const index = createTrackSearchIndex(haystacks);
    const expectedPhrase = (phrase: string) => {
      const matches: number[] = [];
      for (let i = 0; i < haystacks.length; i += 1) {
        if (haystacks[i]!.includes(phrase)) matches.push(i);
      }
      return matches;
    };
    const expectedTerms = (terms: readonly string[]) => {
      const active = terms.filter((term) => term.length > 0);
      const matches: number[] = [];
      for (let i = 0; i < haystacks.length; i += 1) {
        if (active.every((term) => haystacks[i]!.includes(term))) matches.push(i);
      }
      return matches;
    };
    for (const haystack of haystacks) {
      const maxLength = Math.min(8, haystack.length);
      for (let start = 0; start < haystack.length; start += 1) {
        for (
          let length = 1;
          length <= maxLength && start + length <= haystack.length;
          length += 1
        ) {
          const phrase = haystack.slice(start, start + length);
          expect(index.matchPhrase(phrase), `phrase=${JSON.stringify(phrase)}`).toEqual(
            expectedPhrase(phrase),
          );
          expect(index.matchPhrase(phrase)).toContain(haystacks.indexOf(haystack));
          if (length >= 2) {
            const split = 1 + ((start + length) % (length - 1));
            const terms = [phrase.slice(0, split), phrase.slice(split)];
            expect(index.matchTerms(terms), `terms=${JSON.stringify(terms)}`).toEqual(
              expectedTerms(terms),
            );
          }
        }
      }
    }
    const empty = createTrackSearchIndex([]);
    expect(empty.matchTerms([])).toEqual([]);
    expect(empty.matchTerms(["abc"])).toEqual([]);
    expect(empty.matchPhrase("abc")).toEqual([]);
    expect(empty.matchPhrase("")).toEqual([]);
  });

  it("tracks in-place search index key and value mutations with a stable revision", () => {
    const searchIndex = new Map<unknown, string>([
      ["a", "alpha"],
      ["b", "beta"],
      ["c", "gamma"],
    ]);
    const initial = searchIndexRevision(searchIndex);
    expect(searchIndexRevision(searchIndex)).toBe(initial);

    searchIndex.set("b", "changed");
    const valueChanged = searchIndexRevision(searchIndex);
    expect(valueChanged).not.toBe(initial);
    expect(searchIndexRevision(searchIndex)).toBe(valueChanged);

    const keySwap = new Map<unknown, string>([
      ["a", "alpha"],
      ["b", "beta"],
    ]);
    const beforeKeySwap = searchIndexRevision(keySwap);
    keySwap.delete("b");
    keySwap.set("c", "beta");
    const afterKeySwap = searchIndexRevision(keySwap);
    expect(afterKeySwap).not.toBe(beforeKeySwap);

    keySwap.set("d", "delta");
    const afterGrowth = searchIndexRevision(keySwap);
    expect(afterGrowth).not.toBe(afterKeySwap);
    expect(searchIndexRevision(keySwap)).toBe(afterGrowth);
  });

  it("computes deterministic exponential backoff capped at 300000ms", () => {
    expect(nextReconnectDelayMs(0)).toBe(1_000);
    expect(nextReconnectDelayMs(-3)).toBe(1_000);
    expect(nextReconnectDelayMs(1)).toBe(2_000);
    expect(nextReconnectDelayMs(2)).toBe(4_000);
    expect(nextReconnectDelayMs(0, 1)).toBe(1_250);
    expect(nextReconnectDelayMs(0, 0.5)).toBe(1_125);
    expect(nextReconnectDelayMs(2, 2)).toBe(5_000);
    expect(nextReconnectDelayMs(12, 0)).toBe(300_000);
    expect(nextReconnectDelayMs(12, 1)).toBe(300_000);
    expect(nextReconnectDelayMs(Number.NaN, Number.NaN)).toBe(1_000);
  });
});

import { describe, expect, it } from "vite-plus/test";
import { collationSortKey, compareCollationText, createCollationSortKeys } from "./sortKeys.ts";
import { makeTrack } from "./test-utils.ts";

const makeRng = (seed: number) => {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const CORPUS_TOKENS = [
  "a",
  "A",
  "b",
  "B",
  "z",
  "Z",
  "0",
  "9",
  " ",
  "-",
  "_",
  "!",
  "~",
  ".",
  ",",
  "'",
  '"',
  "(",
  ")",
  "é",
  "É",
  "Å",
  "Œ",
  "ß",
  "東京",
  "😀",
  "\t",
  "\n",
] as const;

const makeRandomText = (random: () => number, maxTokens: number): string => {
  const count = Math.floor(random() * (maxTokens + 1));
  let text = "";
  for (let i = 0; i < count; i += 1) {
    text += CORPUS_TOKENS[Math.floor(random() * CORPUS_TOKENS.length)]!;
  }
  return text;
};

const referenceCollator = new Intl.Collator(undefined, { sensitivity: "variant" });

const compareSigns = (a: string, b: string): number => {
  const reference = referenceCollator.compare(a, b);
  return reference < 0 ? -1 : reference > 0 ? 1 : 0;
};

const compareOurSigns = (a: string, b: string): number => {
  const compared = compareCollationText(a, b);
  return compared < 0 ? -1 : compared > 0 ? 1 : 0;
};

const fakeJavaWeights = (char: string): readonly [number, number, number] => {
  const code = char.charCodeAt(0);
  if (code === 32) return [0, 1, 0];
  if (code === 45) return [0, 109, 1];
  if (code >= 65 && code <= 90) return [code - 65 + 100, 0, 1];
  if (code >= 97 && code <= 122) return [code - 97 + 100, 0, 0];
  return [code, 0, 0];
};

const compareWeightSequence = (a: ReadonlyArray<number>, b: ReadonlyArray<number>): number => {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
};

const makeFakeJavaCollator = (sensitivity: string) => ({
  compare: (a: string, b: string): number => {
    const level = sensitivity === "base" ? 0 : sensitivity === "accent" ? 1 : 2;
    const weightsFor = (text: string, column: number): Array<number> => {
      const out: Array<number> = [];
      for (let i = 0; i < text.length; i += 1) {
        const weights = fakeJavaWeights(text[i]!);
        if (column === 0 && weights[0] === 0) continue;
        out.push(weights[column]!);
      }
      return out;
    };
    for (let column = 0; column <= level; column += 1) {
      const compared = compareWeightSequence(weightsFor(a, column), weightsFor(b, column));
      if (compared !== 0) return compared;
    }
    return 0;
  },
});

describe("sortKeys", () => {
  it("matches Intl.Collator ordering across ASCII, punctuation, accented, CJK, and emoji corpora", () => {
    const random = makeRng(0x51a7c0de);
    const samples: Array<string> = [
      "",
      " ",
      "a",
      "A",
      "aa",
      "aA",
      "Aa",
      "A0",
      "a0",
      "a-b",
      "A_b",
      "Café Del Mar",
      "Cafe Del Mar",
      "café  del mar",
      "東京",
      "東京 Live",
      "Ångström",
      "Angstrom",
      "Œuvre",
      "Oeuvre",
      "Søren",
      "Soren",
      "😀",
    ];
    for (let i = 0; i < 600; i += 1) {
      samples.push(makeRandomText(random, 10));
    }

    for (let i = 0; i < 5000; i += 1) {
      const a = samples[Math.floor(random() * samples.length)]!;
      const b = samples[Math.floor(random() * samples.length)]!;
      expect(compareOurSigns(a, b)).toBe(compareSigns(a, b));
    }

    const ourSorted = [...samples].sort(compareCollationText);
    const referenceSorted = [...samples].sort((a, b) => referenceCollator.compare(a, b));
    expect(ourSorted).toEqual(referenceSorted);

    const asciiSamples = samples.filter((sample) =>
      [...sample].every((char) => {
        const code = char.charCodeAt(0);
        return code >= 32 && code <= 126;
      }),
    );
    expect(asciiSamples.length).toBeGreaterThan(100);
    for (const sample of asciiSamples) {
      expect(collationSortKey(sample)).not.toBeNull();
    }
    for (const sample of ["Café", "東京", "😀", "a\tb", "a\nb"]) {
      expect(collationSortKey(sample)).toBeNull();
    }
  });

  it("matches Intl.Collator for randomized track title comparisons and sorting", () => {
    const random = makeRng(0x7e57cafe);
    const tracks = Array.from({ length: 450 }, (_, index) =>
      makeTrack(`trk_${index}`, {
        title: makeRandomText(random, 8),
        artist: makeRandomText(random, 4),
      }),
    );
    for (let i = 0; i < 4000; i += 1) {
      const a = tracks[Math.floor(random() * tracks.length)]!;
      const b = tracks[Math.floor(random() * tracks.length)]!;
      const compared = compareCollationText(a.title, b.title);
      expect(compared < 0 ? -1 : compared > 0 ? 1 : 0).toBe(
        referenceCollator.compare(a.title, b.title) < 0
          ? -1
          : referenceCollator.compare(a.title, b.title) > 0
            ? 1
            : 0,
      );
    }
    const ourSorted = [...tracks].sort((a, b) => compareCollationText(a.title, b.title));
    const referenceSorted = [...tracks].sort((a, b) => referenceCollator.compare(a.title, b.title));
    expect(ourSorted.map((track) => track.id)).toEqual(referenceSorted.map((track) => track.id));
  });

  it("uses zero collator comparisons on ASCII paths and a single bounded fallback for non-ASCII", () => {
    let variantCompareCalls = 0;
    const keys = createCollationSortKeys({
      createCollator: (options) => {
        const inner = new Intl.Collator(undefined, options);
        return {
          compare: (a, b) => {
            if (options.sensitivity === "variant") variantCompareCalls += 1;
            return inner.compare(a, b);
          },
        };
      },
    });

    keys.compareText("a", "b");
    variantCompareCalls = 0;

    expect(keys.sortKey("Alpha")).not.toBeNull();
    keys.compareText("Alpha", "beta");
    keys.compareText("A0", "aa");
    keys.compareText("Alpha", "Alpha");
    keys.compareWithKeys("Alpha", keys.sortKey("Alpha"), "beta", keys.sortKey("beta"));
    const asciiTracks = Array.from({ length: 60 }, (_, index) =>
      makeTrack(`ascii_${index}`, {
        title: `Track ${index % 7} ${String.fromCharCode(65 + (index % 26))}`,
      }),
    );
    [...asciiTracks].sort(keys.compareTrackTitles);
    expect(variantCompareCalls).toBe(0);

    variantCompareCalls = 0;
    expect(keys.compareText("Café", "Cafe")).not.toBe(0);
    expect(variantCompareCalls).toBe(1);

    variantCompareCalls = 0;
    const accented = makeTrack("accented", { title: "Café" });
    const ascii = makeTrack("ascii", { title: "Cafe" });
    expect(keys.compareTrackTitles(accented, ascii)).not.toBe(0);
    expect(variantCompareCalls).toBe(1);

    variantCompareCalls = 0;
    keys.compareWithKeys("東京", null, "Tokyo", keys.sortKey("Tokyo"));
    expect(variantCompareCalls).toBe(1);

    expect(keys.sortKey("a".repeat(513))).toBeNull();
    expect(keys.compareTrackTitles(accented, accented)).toBe(0);
  });

  it("matches a Java-like collator with primary-ignorable space and hyphen characters", () => {
    const keys = createCollationSortKeys({
      createCollator: (options) => makeFakeJavaCollator(options.sensitivity ?? "variant"),
    });
    const reference = makeFakeJavaCollator("variant");
    const random = makeRng(0x4a44554b);
    const samples = ["", " ", "-", "a b", "ab", "a-b", "-Z=", "Z+z", "aA", "Aa", "aA b"];
    for (let i = 0; i < 300; i += 1) {
      let text = "";
      const tokens = 1 + Math.floor(random() * 7);
      for (let j = 0; j < tokens; j += 1) {
        text += " aAbBzZ09-_!".charAt(Math.floor(random() * 15));
      }
      samples.push(text);
    }
    for (let i = 0; i < 1500; i += 1) {
      const a = samples[Math.floor(random() * samples.length)]!;
      const b = samples[Math.floor(random() * samples.length)]!;
      const referenceValue = reference.compare(a, b);
      const expected = referenceValue < 0 ? -1 : referenceValue > 0 ? 1 : 0;
      const ourValue = keys.compareText(a, b);
      expect(ourValue < 0 ? -1 : ourValue > 0 ? 1 : 0).toBe(expected);
    }
    const key = keys.sortKey("a b");
    expect(key).not.toBeNull();
    expect(key!.length).toBe(10);
    expect(keys.compareWithKeys("a b", key, "ab", keys.sortKey("ab"))).toBe(
      reference.compare("a b", "ab"),
    );
  });

  it("falls back to localeCompare when Intl.Collator is unavailable and disables invalid tables", () => {
    const noCollator = createCollationSortKeys({ createCollator: () => null });
    expect(noCollator.sortKey("alpha")).toBeNull();
    expect(noCollator.compareText("alpha", "beta")).toBe("alpha".localeCompare("beta"));
    expect(noCollator.compareWithKeys("alpha", null, "beta", null)).toBe(
      "alpha".localeCompare("beta"),
    );

    const invalidCollator = createCollationSortKeys({
      createCollator: () => ({ compare: () => 0 }),
    });
    expect(invalidCollator.sortKey("alpha")).toBeNull();
    expect(invalidCollator.compareText("alpha", "beta")).toBe(0);
  });

  it("exports the singleton key builder for ASCII text", () => {
    expect(collationSortKey("Night Drive")).not.toBeNull();
    expect(compareCollationText("Night Drive", "Night Drive")).toBe(0);
  });
});

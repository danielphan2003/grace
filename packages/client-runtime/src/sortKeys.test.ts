import type { Track } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  collationSortKey,
  collationTrackSortKey,
  compareCollationText,
  compareCollationWithKeys,
  compareTrackTitleCollation,
  createCollationSortKeys,
  setCollationSortKeysEnabled,
} from "./sortKeys.ts";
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

const makeFakeJavaCollator = (sensitivity: string, contractCh = false) => ({
  compare: (a: string, b: string): number => {
    const level = sensitivity === "base" ? 0 : sensitivity === "accent" ? 1 : 2;
    const weightsFor = (text: string, column: number): Array<number> => {
      const out: Array<number> = [];
      for (let i = 0; i < text.length; i += 1) {
        const char = text[i]!;
        const next = text[i + 1];
        if (contractCh && (char === "c" || char === "C") && (next === "h" || next === "H")) {
          const weights: readonly [number, number, number] = [
            50,
            0,
            char === "c" && next === "h" ? 0 : 1,
          ];
          if (!(column === 0 && weights[0] === 0)) out.push(weights[column]!);
          i += 1;
          continue;
        }
        const weights = fakeJavaWeights(char);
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

const ASCII_TRICKY_TOKENS = [
  " ",
  "  ",
  "-",
  "--",
  "_",
  ".",
  ",",
  "'",
  '"',
  "(",
  ")",
  "[",
  "]",
  "!",
  "?",
  "~",
  "#",
  "+",
  "=",
  "<",
  ">",
  "/",
  "\\",
  "|",
  "0",
  "1",
  "9",
  "00",
  "09",
  "a",
  "A",
  "b",
  "B",
  "z",
  "Z",
  "aa",
  "aA",
  "Aa",
  "ab",
] as const;

const makeAsciiText = (random: () => number, maxTokens: number): string => {
  const count = Math.floor(random() * (maxTokens + 1));
  let text = "";
  for (let i = 0; i < count; i += 1) {
    if (random() < 0.5) {
      text += String.fromCharCode(32 + Math.floor(random() * 95));
    } else {
      text += ASCII_TRICKY_TOKENS[Math.floor(random() * ASCII_TRICKY_TOKENS.length)]!;
    }
  }
  return text;
};

const signOf = (value: number): number => (value < 0 ? -1 : value > 0 ? 1 : 0);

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

  it("matches Intl.Collator across a large randomized tricky-ASCII corpus and sorting", () => {
    const random = makeRng(0x0a5c11fa);
    const samples: Array<string> = [
      "",
      " ",
      "  ",
      "-",
      "--",
      "a",
      "A",
      "a b",
      "a  b",
      "a-b",
      "a--b",
      "-a",
      "a-",
      " - a",
      "aA",
      "Aa",
      "a0",
      "A0",
      "0a",
      "09",
      "z9",
      "Z0",
      "-Z=",
      "Z+z",
      "a!",
      "~a",
      "Night Drive",
      "Night Drive (Live)",
      "Night-Drive",
    ];
    for (let i = 0; i < 900; i += 1) {
      samples.push(makeAsciiText(random, 9));
    }
    const tracks = samples.map((title, index) => makeTrack(`trk_${index}`, { title }));

    for (let i = 0; i < 12_000; i += 1) {
      const a = samples[Math.floor(random() * samples.length)]!;
      const b = samples[Math.floor(random() * samples.length)]!;
      const expected = compareSigns(a, b);
      const aKey = collationSortKey(a);
      const bKey = collationSortKey(b);
      expect(aKey).not.toBeNull();
      expect(bKey).not.toBeNull();
      expect(compareOurSigns(a, b)).toBe(expected);
      expect(signOf(compareCollationWithKeys(a, aKey, b, bKey))).toBe(expected);
      expect(signOf(compareTrackTitleCollation({ title: a } as Track, { title: b } as Track))).toBe(
        expected,
      );
      if (expected === 0) {
        expect(aKey).toBe(bKey);
        expect(compareCollationWithKeys(a, aKey, b, bKey)).toBe(0);
      }
    }

    const ourSorted = [...samples].sort(compareCollationText);
    const referenceSorted = [...samples].sort((a, b) => referenceCollator.compare(a, b));
    expect(ourSorted).toEqual(referenceSorted);

    const ourTrackSorted = [...tracks].sort(compareTrackTitleCollation);
    const referenceTrackSorted = [...tracks].sort((a, b) =>
      referenceCollator.compare(a.title, b.title),
    );
    expect(ourTrackSorted.map((track) => track.id)).toEqual(
      referenceTrackSorted.map((track) => track.id),
    );
  });

  it("handles empty strings, ignorable runs, case ties, length limits, and surrogate fallbacks", () => {
    const edgeSamples = [
      "",
      " ",
      "  ",
      "   ",
      "-",
      "--",
      "---",
      " - ",
      "- -",
      "a",
      "A",
      "a ",
      " a",
      "a  ",
      "a  b",
      "a b",
      "a-b",
      "a - b",
      "-a",
      "a-",
      "--a--",
      "a-b-c",
      "ab",
      "aB",
      "Ab",
      "AB",
      "aA",
      "Aa",
      "a0",
      "A0",
      "0a",
      "09",
      "90",
      "a!",
      "a!!",
      "!a",
      "~a",
      "a~",
      "z9",
      "Z0",
      "-Z=",
      "Z+z",
      "c'h",
      "a_b",
      "A_b",
    ];
    for (const a of edgeSamples) {
      expect(collationSortKey(a)).not.toBeNull();
      for (const b of edgeSamples) {
        const expected = compareSigns(a, b);
        expect(compareOurSigns(a, b)).toBe(expected);
        expect(
          signOf(compareCollationWithKeys(a, collationSortKey(a), b, collationSortKey(b))),
        ).toBe(expected);
        expect(
          signOf(compareTrackTitleCollation({ title: a } as Track, { title: b } as Track)),
        ).toBe(expected);
      }
    }
    expect([...edgeSamples].sort(compareCollationText)).toEqual(
      [...edgeSamples].sort((a, b) => referenceCollator.compare(a, b)),
    );

    const maxKeyed = "A".repeat(512);
    const tooLong = "A".repeat(513);
    expect(collationSortKey(maxKeyed)).not.toBeNull();
    expect(collationSortKey(maxKeyed)!.length).toBeLessThanOrEqual(512 * 3 + 2);
    expect(collationSortKey(tooLong)).toBeNull();
    expect(compareOurSigns(maxKeyed, "a".repeat(512))).toBe(
      compareSigns(maxKeyed, "a".repeat(512)),
    );
    expect(compareOurSigns(tooLong, "A".repeat(512))).toBe(compareSigns(tooLong, "A".repeat(512)));
    for (const rising of ["A".repeat(511) + "é", "A".repeat(511) + "\ud800", "a\tb", "a\nb"]) {
      expect(collationSortKey(rising)).toBeNull();
      expect(compareOurSigns(rising, "A")).toBe(compareSigns(rising, "A"));
    }
  });

  it("bounds and caches runtime table verification once", () => {
    let compares = 0;
    const keys = createCollationSortKeys({
      createCollator: (options) => {
        const inner = new Intl.Collator(undefined, options);
        return {
          compare: (a, b) => {
            compares += 1;
            return inner.compare(a, b);
          },
        };
      },
    });
    expect(keys.sortKey("Alpha")).not.toBeNull();
    const coldCompares = compares;
    expect(coldCompares).toBeGreaterThan(0);
    expect(coldCompares).toBeLessThanOrEqual(4_000);

    keys.sortKey("Beta");
    keys.compareText("Alpha", "beta");
    keys.compareWithKeys("Alpha", keys.sortKey("Alpha"), "beta", keys.sortKey("beta"));
    keys.compareTrackTitles(makeTrack("a", { title: "Alpha" }), makeTrack("b", { title: "beta" }));
    expect(compares).toBe(coldCompares);
  });

  it("disables keys when verification detects a locale contraction", () => {
    const keys = createCollationSortKeys({
      createCollator: (options) => makeFakeJavaCollator(options.sensitivity ?? "variant", true),
    });
    const reference = makeFakeJavaCollator("variant", true);
    expect(keys.sortKey("alpha")).toBeNull();
    expect(signOf(keys.compareText("ch", "a"))).toBe(signOf(reference.compare("ch", "a")));
    expect(signOf(keys.compareText("ch", "h"))).toBe(signOf(reference.compare("ch", "h")));
  });

  it("supports a runtime kill switch and per-instance disable option with exact fallback", () => {
    const reference = new Intl.Collator(undefined, { sensitivity: "variant" });
    let variantCompares = 0;
    const keys = createCollationSortKeys({
      createCollator: (options) => {
        const inner = new Intl.Collator(undefined, options);
        return {
          compare: (a, b) => {
            if (options.sensitivity === "variant") variantCompares += 1;
            return inner.compare(a, b);
          },
        };
      },
    });
    const trackA = makeTrack("kill_a", { title: "Alpha" });
    const trackB = makeTrack("kill_b", { title: "beta" });
    const aKey = keys.sortKey("Alpha");
    const bKey = keys.sortKey("beta");
    expect(aKey).not.toBeNull();
    expect(bKey).not.toBeNull();
    expect(keys.sortKeyForTrack(trackA)).not.toBeNull();

    try {
      setCollationSortKeysEnabled(false);
      expect(keys.sortKey("Alpha")).toBeNull();
      expect(keys.sortKeyForTrack(trackA)).toBeNull();
      expect(collationSortKey("Alpha")).toBeNull();
      expect(collationTrackSortKey(trackA)).toBeNull();

      variantCompares = 0;
      expect(signOf(keys.compareText("Alpha", "beta"))).toBe(
        signOf(reference.compare("Alpha", "beta")),
      );
      expect(variantCompares).toBe(1);

      variantCompares = 0;
      expect(signOf(keys.compareWithKeys("Alpha", aKey, "beta", bKey))).toBe(
        signOf(reference.compare("Alpha", "beta")),
      );
      expect(variantCompares).toBe(1);

      variantCompares = 0;
      expect(signOf(keys.compareTrackTitles(trackA, trackB))).toBe(
        signOf(reference.compare("Alpha", "beta")),
      );
      expect(variantCompares).toBe(1);

      expect(signOf(compareCollationText("Alpha", "beta"))).toBe(
        signOf(reference.compare("Alpha", "beta")),
      );
      expect(signOf(compareCollationWithKeys("Alpha", aKey, "beta", bKey))).toBe(
        signOf(reference.compare("Alpha", "beta")),
      );
      expect(signOf(compareTrackTitleCollation(trackA, trackB))).toBe(
        signOf(reference.compare("Alpha", "beta")),
      );
    } finally {
      setCollationSortKeysEnabled(true);
    }

    expect(keys.sortKey("Alpha")).not.toBeNull();
    expect(compareOurSigns("Alpha", "beta")).toBe(compareSigns("Alpha", "beta"));

    let disabledCompares = 0;
    const disabled = createCollationSortKeys({
      enableSortKeys: false,
      createCollator: (options) => {
        const inner = new Intl.Collator(undefined, options);
        return {
          compare: (a, b) => {
            disabledCompares += 1;
            return inner.compare(a, b);
          },
        };
      },
    });
    expect(disabled.sortKey("Alpha")).toBeNull();
    expect(disabled.sortKeyForTrack(trackA)).toBeNull();
    disabledCompares = 0;
    expect(signOf(disabled.compareText("Alpha", "beta"))).toBe(
      signOf(reference.compare("Alpha", "beta")),
    );
    expect(disabledCompares).toBe(1);
    disabledCompares = 0;
    expect(signOf(disabled.compareWithKeys("Alpha", aKey, "beta", bKey))).toBe(
      signOf(reference.compare("Alpha", "beta")),
    );
    expect(disabledCompares).toBe(1);
  });

  it("exports the singleton key builder for ASCII text", () => {
    expect(collationSortKey("Night Drive")).not.toBeNull();
    expect(compareCollationText("Night Drive", "Night Drive")).toBe(0);
  });
});

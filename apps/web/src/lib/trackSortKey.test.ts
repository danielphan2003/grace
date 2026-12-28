import { describe, expect, it } from "vite-plus/test";
import { createAsciiSortKeys, sortRowsByKey } from "./trackSortKey.ts";

const enCollator = new Intl.Collator("en-US", { numeric: true, sensitivity: "base" });

interface SortRow {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
}

const idCompare = (a: SortRow, b: SortRow) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
const titleCompare = (a: SortRow, b: SortRow) =>
  enCollator.compare(a.title, b.title) || idCompare(a, b);
const artistCompare = (a: SortRow, b: SortRow) =>
  enCollator.compare(a.artist, b.artist) || enCollator.compare(a.title, b.title) || idCompare(a, b);

function makeRow(index: number, title: string, artist = "", prefix = "row"): SortRow {
  return {
    id: `${prefix}${String(index).padStart(5, "0")}`,
    title,
    artist,
  };
}

function expectFullSortParity(
  rows: ReadonlyArray<SortRow>,
  compare: (a: SortRow, b: SortRow) => number,
  keyFor: (row: SortRow) => string | null,
): void {
  const expected = [...rows].sort(compare);
  const actual = sortRowsByKey([...rows], compare, keyFor);
  expect(actual).toEqual(expected);
  expect(actual.map((row) => row.id)).toEqual(expected.map((row) => row.id));
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function randomText(
  random: () => number,
  alphabet: ReadonlyArray<string>,
  minLength: number,
  maxLength: number,
): string {
  const length = minLength + Math.floor(random() * (maxLength - minLength + 1));
  let value = "";
  for (let index = 0; index < length; index += 1) {
    value += alphabet[Math.floor(random() * alphabet.length)]!;
  }
  return value;
}

describe("trackSortKey", () => {
  it("matches reference ordering for tricky ASCII single and compound keys", () => {
    const keys = createAsciiSortKeys(enCollator);
    expect(keys.single("Track 10")).not.toBeNull();
    expect(keys.pair("Band 2", "Track 10")).not.toBeNull();

    const trickyValues = [
      "",
      " ",
      "  ",
      "a",
      "A",
      "aa",
      "ab",
      "a-b",
      "a b",
      "a_b",
      "a'b",
      'a"b',
      "a,b",
      "a.b",
      "a/b",
      "a:b",
      "a;b",
      "a(b)",
      "a[b]",
      "a!b",
      "a?b",
      "a&b",
      "a#b",
      "a%b",
      "a+b",
      "a<b",
      "a>b",
      "a|b",
      "a~b",
      "a$b",
      "a@b",
      "a*b",
      "a`b",
      "a^b",
      "a=b",
      "-a",
      "a-",
      " a",
      "a ",
      "_a",
      "a_",
      "0a",
      "a0",
      "Cafe",
      "cafe",
      "CAFE",
      "a1",
      "a01",
      "a10",
      "a2",
      "a02",
      "a9",
      "a000000000000001",
      "a123456789012345",
      "0",
      "00",
      "000",
      "01",
      "001",
      "1",
      "000000000000001",
      "10",
      "010",
      "2",
      "02",
      "9",
      "99",
      "100",
      "999999999999999",
      "ch",
      "cz",
      "cs",
      "dz",
      "dzs",
      "gy",
      "ly",
      "ny",
      "sz",
      "ty",
      "zs",
      "ll",
      "ij",
      "Ch",
      "cH",
      "CH",
      "DZ",
      "Dzs",
      "DZS",
      "a".repeat(256),
      "a".repeat(512),
    ];
    const singleRows = trickyValues.map((title, index) => makeRow(index, title));
    expectFullSortParity(singleRows, titleCompare, (row) => keys.single(row.title));

    const allPrintable = Array.from({ length: 95 }, (_, index) =>
      makeRow(index + trickyValues.length, String.fromCharCode(32 + index)),
    );
    expectFullSortParity(allPrintable, titleCompare, (row) => keys.single(row.title));

    const artists = [
      "",
      "A",
      "a",
      "A B",
      "A-B",
      "AB",
      "Band 2",
      "Band 02",
      "Band 10",
      "ch",
      "c",
      "h",
      "  Leading",
      "Trailing  ",
    ];
    const titles = [
      "",
      "Track 1",
      "Track 01",
      "Track 2",
      "Track 10",
      "a",
      "A",
      "a ",
      " a",
      "a-b",
      "ab",
      "10,000 Nights",
      "2 Hearts",
      "000",
      "0",
    ];
    const pairRows: SortRow[] = [];
    for (const artist of artists) {
      for (const title of titles) {
        pairRows.push(makeRow(pairRows.length, title, artist, "pair"));
      }
    }
    expectFullSortParity(pairRows, artistCompare, (row) => keys.pair(row.artist, row.title));
  });

  it("matches full reference sort across large randomized ASCII and mixed corpora", () => {
    const random = seededRandom(0x9e3779b9);
    const printableAscii = Array.from({ length: 95 }, (_, index) =>
      String.fromCharCode(32 + index),
    );
    const mixedAlphabet = [
      "a",
      "b",
      "c",
      "d",
      "e",
      "g",
      "h",
      "i",
      "l",
      "m",
      "n",
      "o",
      "r",
      "s",
      "t",
      "z",
      "A",
      "B",
      "C",
      "D",
      "E",
      "Z",
      " ",
      "-",
      "_",
      "'",
      '"',
      "(",
      ")",
      "[",
      "]",
      "!",
      "?",
      "/",
      "\\",
      "&",
      "#",
      "%",
      "+",
      "<",
      ">",
      "|",
      "~",
      "$",
      ",",
      ";",
      ":",
      ".",
      "@",
      "*",
      "`",
      "^",
      "=",
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "é",
      "É",
      "đ",
      "Đ",
      "ł",
      "Ł",
      "ö",
      "Ö",
      "ß",
      "æ",
      "Æ",
      "ø",
      "Ø",
      "İ",
      "ı",
      "東",
      "京",
      "夜",
      "😀",
    ];
    const asciiRows = Array.from({ length: 3000 }, (_, index) =>
      makeRow(
        index,
        randomText(random, printableAscii, 0, 32),
        randomText(random, printableAscii, 0, 24),
        "ascii",
      ),
    );
    const mixedRows = Array.from({ length: 1200 }, (_, index) =>
      makeRow(
        index,
        randomText(random, mixedAlphabet, 0, 40),
        randomText(random, mixedAlphabet, 0, 30),
        "mixed",
      ),
    );
    const specialRows: ReadonlyArray<SortRow> = [
      makeRow(0, "a".repeat(256), "Long", "special"),
      makeRow(1, "a".repeat(257), "Long", "special"),
      makeRow(2, "123456789012345", "Digits", "special"),
      makeRow(3, "1234567890123456", "Digits", "special"),
      makeRow(4, "000000000000001", "Digits", "special"),
      makeRow(5, "東京", "Aoi", "special"),
      makeRow(6, "Café", "Élodie", "special"),
      makeRow(7, "Line\nBreak", "Control", "special"),
    ];
    const rows = [...asciiRows, ...mixedRows, ...specialRows];
    const keys = createAsciiSortKeys(enCollator);
    expect(keys.enabled).toBe(true);
    expect(asciiRows.every((row) => keys.single(row.title) !== null)).toBe(true);
    expect(asciiRows.every((row) => keys.pair(row.artist, row.title) !== null)).toBe(true);
    expect(keys.single("123456789012345")).not.toBeNull();
    expect(keys.single("1234567890123456")).toBeNull();
    expect(keys.single("東京")).toBeNull();

    expectFullSortParity(rows, titleCompare, (row) => keys.single(row.title));
    expectFullSortParity(rows, artistCompare, (row) => keys.pair(row.artist, row.title));
    const titleFallback = {
      keyFor: (row: SortRow) => keys.singlePrefilter(row.title),
      compareKeys: keys.comparePrefilter,
    };
    const artistFallback = {
      keyFor: (row: SortRow) => keys.pairPrefilter(row.artist, row.title),
      compareKeys: keys.comparePrefilter,
    };
    expect(
      sortRowsByKey([...rows], titleCompare, (row) => keys.single(row.title), titleFallback).map(
        (row) => row.id,
      ),
    ).toEqual([...rows].sort(titleCompare).map((row) => row.id));
    expect(
      sortRowsByKey(
        [...rows],
        artistCompare,
        (row) => keys.pair(row.artist, row.title),
        artistFallback,
      ).map((row) => row.id),
    ).toEqual([...rows].sort(artistCompare).map((row) => row.id));
  });

  it("falls back to exact reference sorting when forced, unverified, or inverted", () => {
    const rows = [
      makeRow(0, "Track 10", "Band 2"),
      makeRow(1, "Track 2", "Band 02"),
      makeRow(2, "Track 02", "Band 2"),
      makeRow(3, "Café", "Élodie"),
      makeRow(4, "Cafe", "Elodie"),
      makeRow(5, "10,000 Nights", "Numbers Band"),
      makeRow(6, "2 Hearts", "Numbers Band"),
      makeRow(7, "a-b", "A-B"),
      makeRow(8, "ab", "AB"),
      makeRow(9, "a".repeat(257), "Long Artist"),
      makeRow(10, "東京", "Aoi"),
    ];

    const forced = createAsciiSortKeys(enCollator, { forceCollator: true });
    expect(forced.enabled).toBe(false);
    expect(forced.single("Track 2")).toBeNull();
    expect(forced.pair("Band 2", "Track 2")).toBeNull();
    expectFullSortParity(rows, titleCompare, (row) => forced.single(row.title));
    expectFullSortParity(rows, artistCompare, (row) => forced.pair(row.artist, row.title));

    const nonNumericCollator = new Intl.Collator("en-US", {
      numeric: false,
      sensitivity: "base",
    });
    const nonNumericCompare = (a: SortRow, b: SortRow) =>
      nonNumericCollator.compare(a.title, b.title) || idCompare(a, b);
    const nonNumericKeys = createAsciiSortKeys(nonNumericCollator);
    expect(nonNumericKeys.enabled).toBe(false);
    expect(nonNumericKeys.single("Track 2")).toBeNull();
    expectFullSortParity(rows, nonNumericCompare, (row) => nonNumericKeys.single(row.title));

    const contractingCollator = {
      compare(first: string, second: string) {
        const normalize = (value: string) => value.replaceAll("ch", "hz");
        return enCollator.compare(normalize(first), normalize(second));
      },
    } as unknown as Intl.Collator;
    const contractionCompare = (a: SortRow, b: SortRow) =>
      contractingCollator.compare(a.title, b.title) || idCompare(a, b);
    const contractionKeys = createAsciiSortKeys(contractingCollator);
    expect(contractionKeys.enabled).toBe(false);
    expect(contractionKeys.single("ch")).toBeNull();
    const contractionRows = [
      makeRow(0, "ch", "A"),
      makeRow(1, "h", "A"),
      makeRow(2, "i", "A"),
      makeRow(3, "ci", "A"),
      makeRow(4, "cz", "A"),
      makeRow(5, "c", "A"),
    ];
    expectFullSortParity(contractionRows, contractionCompare, (row) =>
      contractionKeys.single(row.title),
    );

    const czechCollator = new Intl.Collator("cs", { numeric: true, sensitivity: "base" });
    if (czechCollator.compare("ch", "h") > 0) {
      const czechKeys = createAsciiSortKeys(czechCollator);
      expect(czechKeys.enabled).toBe(false);
      expect(czechKeys.single("ch")).toBeNull();
      const czechCompare = (a: SortRow, b: SortRow) =>
        czechCollator.compare(a.title, b.title) || idCompare(a, b);
      expectFullSortParity(contractionRows, czechCompare, (row) => czechKeys.single(row.title));
    }

    const wrongKeys = (row: SortRow) => row.title.split("").reverse().join("");
    const titleRows = Array.from({ length: 120 }, (_, index) =>
      makeRow(index, `Item ${String.fromCharCode(65 + (index % 26))} ${index}`),
    );
    expectFullSortParity(titleRows, titleCompare, wrongKeys);
    const mixedWrongKeys = (row: SortRow) =>
      Number(row.id.slice(-2)) % 3 === 0 ? null : wrongKeys(row);
    expectFullSortParity(titleRows, titleCompare, mixedWrongKeys);
    expectFullSortParity(titleRows, titleCompare, () => "same-key");
  });

  it("keys only bounded ASCII values and rejects long, control, or non-ASCII values", () => {
    const keys = createAsciiSortKeys(enCollator);
    expect(keys.enabled).toBe(true);
    expect(keys.single("a".repeat(256))).not.toBeNull();
    expect(keys.single("a".repeat(257))).toBeNull();
    expect(keys.single("123456789012345")).not.toBeNull();
    expect(keys.single("1234567890123456")).toBeNull();
    expect(keys.single("Café")).toBeNull();
    expect(keys.single("Line\nBreak")).toBeNull();
    expect(keys.single("\0")).toBeNull();
    expect(keys.pair("Artist", "a".repeat(257))).toBeNull();
    expect(keys.pair("Artíst", "Title")).toBeNull();
    expect(keys.single("01")).toBe(keys.single("1"));
    expect(keys.single("010")).toBe(keys.single("10"));
    expect(keys.single("000000000000001")).toBe(keys.single("1"));
    expect(keys.single("Cafe")).toBe(keys.single("cafe"));
    expect(keys.singlePrefilter("Café")).not.toBeNull();
    expect(keys.singlePrefilter("Café")).toBe(keys.singlePrefilter("CAFÉ"));
    expect(keys.singlePrefilter("東京")).toBeNull();
    expect(keys.singlePrefilter("1234567890123456")).toBeNull();
    expect(keys.singlePrefilter("Track 00001 1234567890123456")).toBeNull();
    expect(keys.singlePrefilter("a".repeat(520))).toBeNull();
    expect(keys.singlePrefilter("Long Title Café")).not.toBeNull();
    expect(keys.singlePrefilter("Item 120 Café")).toBe(keys.singlePrefilter("Item 120 CAFÉ"));
    expect(keys.pairPrefilter("Band 2", "Café")).toBe(keys.pairPrefilter("Band 2", "CAFÉ"));
    expect(keys.pairPrefilter("Band 2 Élodie", "Café")).toBe(
      keys.pairPrefilter("Band 2 ÉLODIE", "Other"),
    );

    const rows = [
      makeRow(0, "01", "Band 01"),
      makeRow(1, "1", "Band 1"),
      makeRow(2, "010", "Band 010"),
      makeRow(3, "10", "Band 10"),
      makeRow(4, "a".repeat(256), "Long"),
      makeRow(5, "a".repeat(257), "Long"),
      makeRow(6, "123456789012345", "Digits"),
      makeRow(7, "1234567890123456", "Digits"),
      makeRow(8, "東京", "Aoi"),
      makeRow(9, "Cafe", "Café"),
    ];
    expectFullSortParity(rows, titleCompare, (row) => keys.single(row.title));
    expectFullSortParity(rows, artistCompare, (row) => keys.pair(row.artist, row.title));
  });

  it("is reentrant and independent across interleaved keyers", () => {
    const first = createAsciiSortKeys(enCollator);
    const second = createAsciiSortKeys(enCollator);
    const reference = createAsciiSortKeys(enCollator);
    const values = ["", "a", "ab", "Track 10", "0001", "x-y z", "ch", "a".repeat(256)];

    for (const value of values) {
      const expectedSingle = reference.single(value);
      const expectedPair = reference.pair(value, "Title 10");
      const expectedArtistPair = reference.pair("Artist 02", value);
      expect(first.single(value)).toBe(expectedSingle);
      expect(second.single(value)).toBe(expectedSingle);
      expect(first.single("Café")).toBeNull();
      expect(first.pair(value, "Title 10")).toBe(expectedPair);
      expect(second.pair("Artist 02", value)).toBe(expectedArtistPair);
      expect(first.single(value)).toBe(expectedSingle);
    }

    let reenteredSingle = false;
    const reentrantSingleValue = {
      length: 2,
      charCodeAt(index: number) {
        if (index === 1 && !reenteredSingle) {
          reenteredSingle = true;
          expect(first.single("xyzzy")).toBe(reference.single("xyzzy"));
          expect(first.pair("Artist", "Title 10")).toBe(reference.pair("Artist", "Title 10"));
        }
        return "ab".charCodeAt(index);
      },
    } as unknown as string;
    expect(first.single(reentrantSingleValue)).toBe(reference.single("ab"));
    expect(reenteredSingle).toBe(true);

    let reenteredPair = false;
    const reentrantPairValue = {
      length: 2,
      charCodeAt(index: number) {
        if (index === 1 && !reenteredPair) {
          reenteredPair = true;
          expect(first.pair("xyzzy", "quux")).toBe(reference.pair("xyzzy", "quux"));
        }
        return "ab".charCodeAt(index);
      },
    } as unknown as string;
    expect(first.pair(reentrantPairValue, "Title")).toBe(reference.pair("ab", "Title"));
    expect(reenteredPair).toBe(true);

    const nestedRows = Array.from({ length: 40 }, (_, index) =>
      makeRow(index, `Nested ${index % 7}`, `Artist ${index % 5}`),
    );
    expectFullSortParity(nestedRows, artistCompare, (row) => {
      const inner = makeRow(0, `${row.title} suffix`, row.artist);
      expect(first.pair(inner.artist, inner.title)).not.toBeNull();
      return second.pair(row.artist, row.title);
    });
  });

  it("verifies the table once and keeps key encoding off the collator", () => {
    let comparisons = 0;
    const countingCollator = {
      compare(first: string, second: string) {
        comparisons += 1;
        return enCollator.compare(first, second);
      },
    } as unknown as Intl.Collator;
    const keys = createAsciiSortKeys(countingCollator);
    expect(keys.enabled).toBe(true);
    const afterInitialization = comparisons;
    expect(afterInitialization).toBeGreaterThan(0);
    expect(afterInitialization).toBeLessThan(20000);
    for (let index = 0; index < 400; index += 1) {
      expect(keys.single(`Track ${index}`)).not.toBeNull();
      expect(keys.pair(`Artist ${index}`, `Title ${index}`)).not.toBeNull();
    }
    expect(keys.single("Café")).toBeNull();
    expect(keys.pair("Artíst", "Title")).toBeNull();
    expect(comparisons).toBe(afterInitialization);
  });

  it("partitions fallback rows and bounds reference comparisons deterministically", () => {
    const keys = createAsciiSortKeys(enCollator);
    expect(keys.enabled).toBe(true);
    const rows = Array.from({ length: 900 }, (_, index) => {
      const suffix = String(index).padStart(5, "0");
      switch (index % 6) {
        case 0:
          return makeRow(index, `Track ${index % 37} ${suffix}`, `Artist ${index % 19} ${suffix}`);
        case 1:
          return makeRow(
            index,
            `${String(index % 97).padStart(3, "0")} ${"9".repeat(15)} ${suffix}`,
            `Band ${index % 13} ${suffix}`,
          );
        case 2:
          return makeRow(index, `${"A".repeat(230)}${suffix}`, `Long ${index % 11} ${suffix}`);
        case 3:
          return makeRow(index, `Track ${suffix} Café`, `Band ${index % 13} ${suffix} Élodie`);
        case 4:
          return makeRow(
            index,
            `${suffix} Élodie ${"B".repeat(520)}`,
            `Overlong ${index % 7} ${suffix}`,
          );
        default:
          return makeRow(
            index,
            `${suffix} Café ${"8".repeat(16)}`,
            `Digits ${index % 5} ${suffix}`,
          );
      }
    });
    const configs = [
      {
        compare: titleCompare,
        keyFor: (row: SortRow, keyer: ReturnType<typeof createAsciiSortKeys>) =>
          keyer.single(row.title),
        prefilterKeyFor: (row: SortRow, keyer: ReturnType<typeof createAsciiSortKeys>) =>
          keyer.singlePrefilter(row.title),
      },
      {
        compare: artistCompare,
        keyFor: (row: SortRow, keyer: ReturnType<typeof createAsciiSortKeys>) =>
          keyer.pair(row.artist, row.title),
        prefilterKeyFor: (row: SortRow, keyer: ReturnType<typeof createAsciiSortKeys>) =>
          keyer.pairPrefilter(row.artist, row.title),
      },
    ];
    for (const config of configs) {
      let baselineCalls = 0;
      const baseline = [...rows].sort((first, second) => {
        baselineCalls += 1;
        return config.compare(first, second);
      });
      const fallbackCount = rows.filter((row) => config.keyFor(row, keys) === null).length;
      let actualCalls = 0;
      let keyCalls = 0;
      let prefilterCalls = 0;
      const actual = sortRowsByKey(
        [...rows],
        (first, second) => {
          actualCalls += 1;
          return config.compare(first, second);
        },
        (row) => {
          keyCalls += 1;
          return config.keyFor(row, keys);
        },
        {
          keyFor: (row) => {
            prefilterCalls += 1;
            return config.prefilterKeyFor(row, keys);
          },
          compareKeys: keys.comparePrefilter,
        },
      );
      expect(actual.map((row) => row.id)).toEqual(baseline.map((row) => row.id));
      expect(keyCalls).toBe(rows.length);
      expect(prefilterCalls).toBe(fallbackCount);
      expect(actualCalls).toBeLessThan(baselineCalls);
      expect(actualCalls).toBeLessThanOrEqual(Math.ceil(baselineCalls * 0.6));

      const fallbackRows = rows.filter((_, index) => index % 6 >= 3);
      expect(fallbackRows.every((row) => config.keyFor(row, keys) === null)).toBe(true);
      expect(fallbackRows.every((row) => config.prefilterKeyFor(row, keys) !== null)).toBe(true);
      let fallbackBaselineCalls = 0;
      const fallbackBaseline = [...fallbackRows].sort((first, second) => {
        fallbackBaselineCalls += 1;
        return config.compare(first, second);
      });
      let fallbackActualCalls = 0;
      let fallbackKeyCalls = 0;
      let fallbackPrefilterCalls = 0;
      const fallbackActual = sortRowsByKey(
        [...fallbackRows],
        (first, second) => {
          fallbackActualCalls += 1;
          return config.compare(first, second);
        },
        (row) => {
          fallbackKeyCalls += 1;
          return config.keyFor(row, keys);
        },
        {
          keyFor: (row) => {
            fallbackPrefilterCalls += 1;
            return config.prefilterKeyFor(row, keys);
          },
          compareKeys: keys.comparePrefilter,
        },
      );
      expect(fallbackActual.map((row) => row.id)).toEqual(fallbackBaseline.map((row) => row.id));
      expect(fallbackKeyCalls).toBe(fallbackRows.length);
      expect(fallbackPrefilterCalls).toBe(fallbackRows.length);
      expect(fallbackActualCalls).toBeLessThan(fallbackBaselineCalls);
      expect(fallbackActualCalls).toBeLessThanOrEqual(Math.ceil(fallbackBaselineCalls * 0.35));

      const opaqueRows = Array.from({ length: 120 }, (_, index) =>
        makeRow(index, `東京 ${index}`, `大阪 ${index}`),
      );
      let opaqueBaselineCalls = 0;
      const opaqueBaseline = [...opaqueRows].sort((first, second) => {
        opaqueBaselineCalls += 1;
        return config.compare(first, second);
      });
      let opaqueActualCalls = 0;
      let opaquePrefilterCalls = 0;
      const opaqueActual = sortRowsByKey(
        [...opaqueRows],
        (first, second) => {
          opaqueActualCalls += 1;
          return config.compare(first, second);
        },
        (row) => config.keyFor(row, keys),
        {
          keyFor: (row) => {
            opaquePrefilterCalls += 1;
            return config.prefilterKeyFor(row, keys);
          },
          compareKeys: keys.comparePrefilter,
        },
      );
      expect(opaqueActual.map((row) => row.id)).toEqual(opaqueBaseline.map((row) => row.id));
      expect(opaquePrefilterCalls).toBe(opaqueRows.length);
      expect(opaqueActualCalls).toBe(opaqueBaselineCalls);
    }
  });

  it("recomputes keys after row mutations and repeated sorts", () => {
    const keys = createAsciiSortKeys(enCollator);
    const rows: SortRow[] = [
      { id: "row00000", title: "Beta", artist: "B" },
      { id: "row00001", title: "Alpha", artist: "A" },
    ];
    const first = sortRowsByKey(rows, titleCompare, (row) => keys.single(row.title));
    expect(first.map((row) => row.id)).toEqual(["row00001", "row00000"]);
    Object.assign(first[0]!, { title: "Zulu" });
    const second = sortRowsByKey(first, titleCompare, (row) => keys.single(row.title));
    expect(second.map((row) => row.id)).toEqual(["row00000", "row00001"]);
    expect(second.map((row) => row.title)).toEqual(["Beta", "Zulu"]);
  });
});

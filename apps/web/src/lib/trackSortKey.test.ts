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
    expect(asciiRows.every((row) => keys.single(row.title) !== null)).toBe(true);
    expect(asciiRows.every((row) => keys.pair(row.artist, row.title) !== null)).toBe(true);
    expect(keys.single("1234567890123456")).toBeNull();
    expect(keys.single("東京")).toBeNull();

    expectFullSortParity(rows, titleCompare, (row) => keys.single(row.title));
    expectFullSortParity(rows, artistCompare, (row) => keys.pair(row.artist, row.title));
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
});

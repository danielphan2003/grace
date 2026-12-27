const PRINTABLE_ASCII_MIN = 32;
const PRINTABLE_ASCII_MAX = 126;
const ZERO_CODE = 48;
const NINE_CODE = 57;
const MAX_KEYED_LENGTH = 256;
const MAX_KEYED_DIGIT_RUN = 15;
const FIELD_SEPARATOR_CODE = 0;
const LOWERCASE_ALPHABET = "abcdefghijklmnopqrstuvwxyz";

interface AsciiSortKeyTable {
  readonly charCodes: Int32Array;
  readonly numericMarker: number;
}

function buildAsciiSortKeyTable(collator: Intl.Collator): AsciiSortKeyTable | null {
  const chars: string[] = [];
  for (let code = PRINTABLE_ASCII_MIN; code <= PRINTABLE_ASCII_MAX; code += 1) {
    chars.push(String.fromCharCode(code));
  }
  chars.sort((a, b) => collator.compare(a, b));
  const rankByCode = new Int32Array(128).fill(-1);
  let rank = -1;
  let previous = "";
  for (const char of chars) {
    if (previous === "" || collator.compare(previous, char) !== 0) rank += 1;
    rankByCode[char.charCodeAt(0)] = rank;
    previous = char;
  }
  const digitStart = rankByCode[ZERO_CODE]!;
  if (digitStart < 0) return null;
  for (let digit = 0; digit < 10; digit += 1) {
    if (rankByCode[ZERO_CODE + digit] !== digitStart + digit) return null;
  }
  const digitEnd = digitStart + 9;
  const charCodes = new Int32Array(128);
  for (let code = PRINTABLE_ASCII_MIN; code <= PRINTABLE_ASCII_MAX; code += 1) {
    if (code >= ZERO_CODE && code <= NINE_CODE) continue;
    const codeRank = rankByCode[code]!;
    if (codeRank < 0 || (codeRank >= digitStart && codeRank <= digitEnd)) return null;
    charCodes[code] = 2 * codeRank + 2;
  }
  const numericMarker = 2 * digitStart + 1;
  if (numericMarker <= FIELD_SEPARATOR_CODE) return null;
  return { charCodes, numericMarker };
}

function appendAsciiKey(value: string, out: number[], table: AsciiSortKeyTable): boolean {
  const length = value.length;
  if (length > MAX_KEYED_LENGTH) return false;
  let index = 0;
  while (index < length) {
    const code = value.charCodeAt(index);
    if (code < PRINTABLE_ASCII_MIN || code > PRINTABLE_ASCII_MAX) return false;
    if (code >= ZERO_CODE && code <= NINE_CODE) {
      let end = index + 1;
      while (end < length) {
        const next = value.charCodeAt(end);
        if (next < ZERO_CODE || next > NINE_CODE) break;
        end += 1;
      }
      if (end - index > MAX_KEYED_DIGIT_RUN) return false;
      let start = index;
      while (start < end - 1 && value.charCodeAt(start) === ZERO_CODE) start += 1;
      out.push(table.numericMarker, end - start);
      for (let digit = start; digit < end; digit += 1) {
        out.push(value.charCodeAt(digit));
      }
      index = end;
    } else {
      out.push(table.charCodes[code]!);
      index += 1;
    }
  }
  return true;
}

function encodeAsciiKey(value: string, table: AsciiSortKeyTable): number[] | null {
  const out: number[] = [];
  return appendAsciiKey(value, out, table) ? out : null;
}

function encodeAsciiPair(first: string, second: string, table: AsciiSortKeyTable): number[] | null {
  const out: number[] = [];
  if (!appendAsciiKey(first, out, table)) return null;
  out.push(FIELD_SEPARATOR_CODE);
  if (!appendAsciiKey(second, out, table)) return null;
  return out;
}

function compareEncodedKeys(first: readonly number[], second: readonly number[]): number {
  const length = Math.min(first.length, second.length);
  for (let index = 0; index < length; index += 1) {
    const a = first[index]!;
    const b = second[index]!;
    if (a !== b) return a < b ? -1 : 1;
  }
  if (first.length === second.length) return 0;
  return first.length < second.length ? -1 : 1;
}

const TRICKY_VERIFICATION_VALUES: ReadonlyArray<string> = [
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
  "a".repeat(MAX_KEYED_LENGTH),
];

const TRICKY_VERIFICATION_PAIRS: ReadonlyArray<
  readonly [firstArtist: string, firstTitle: string, secondArtist: string, secondTitle: string]
> = [
  ["A", "x", "a", "x"],
  ["A", "Title", "a", "another"],
  ["A", "x", "A B", "a"],
  ["A", "x", "A", "y"],
  ["", "b", "", "a"],
  ["a", "", "a", ""],
  ["a", "x", "a", "x "],
  ["a-b", "x", "ab", "y"],
  ["Band 2", "Track 10", "Band 02", "Track 2"],
  ["Band 2", "Track 2", "Band 2", "Track 10"],
  ["0", "alpha", "00", "beta"],
  ["a", "0", "a", "00"],
  ["a", "01", "a", "1"],
];

let cachedVerificationProbes: ReadonlyArray<string> | undefined;
function verificationProbes(): ReadonlyArray<string> {
  if (cachedVerificationProbes !== undefined) return cachedVerificationProbes;
  const probes = new Set<string>();
  for (let code = PRINTABLE_ASCII_MIN; code <= PRINTABLE_ASCII_MAX; code += 1) {
    probes.add(String.fromCharCode(code));
  }
  for (const first of LOWERCASE_ALPHABET) {
    for (const second of LOWERCASE_ALPHABET) {
      probes.add(first + second);
    }
  }
  for (const value of TRICKY_VERIFICATION_VALUES) probes.add(value);
  cachedVerificationProbes = [...probes];
  return cachedVerificationProbes;
}

function verifyAsciiSortKeyTable(collator: Intl.Collator, table: AsciiSortKeyTable): boolean {
  const entries: Array<{ readonly value: string; readonly key: number[] }> = [];
  for (const value of verificationProbes()) {
    const key = encodeAsciiKey(value, table);
    if (key === null) return false;
    entries.push({ value, key });
  }
  entries.sort((a, b) => compareEncodedKeys(a.key, b.key));
  for (let index = 1; index < entries.length; index += 1) {
    const previous = entries[index - 1]!;
    const current = entries[index]!;
    const expected = Math.sign(collator.compare(previous.value, current.value));
    const actual = Math.sign(compareEncodedKeys(previous.key, current.key));
    if (expected !== actual) return false;
  }
  for (const [firstArtist, firstTitle, secondArtist, secondTitle] of TRICKY_VERIFICATION_PAIRS) {
    const firstKey = encodeAsciiPair(firstArtist, firstTitle, table);
    const secondKey = encodeAsciiPair(secondArtist, secondTitle, table);
    if (firstKey === null || secondKey === null) return false;
    const expected = Math.sign(
      collator.compare(firstArtist, secondArtist) || collator.compare(firstTitle, secondTitle),
    );
    const actual = Math.sign(compareEncodedKeys(firstKey, secondKey));
    if (expected !== actual) return false;
  }
  return true;
}

interface KeyedSortEntry<T> {
  readonly item: T;
  readonly key: string | null;
}

export function sortRowsByKey<T>(
  rows: T[],
  compare: (a: T, b: T) => number,
  keyFor: (item: T) => string | null,
): T[] {
  const length = rows.length;
  if (length < 2) return rows;
  const entries = new Array<KeyedSortEntry<T>>(length);
  let keyedCount = 0;
  for (let index = 0; index < length; index += 1) {
    const item = rows[index]!;
    const key = keyFor(item);
    if (key !== null) keyedCount += 1;
    entries[index] = { item, key };
  }
  if (keyedCount === 0) return rows.sort(compare);
  entries.sort((a, b) => {
    if (a.key !== null && b.key !== null && a.key !== b.key) {
      return a.key < b.key ? -1 : 1;
    }
    return compare(a.item, b.item);
  });
  for (let index = 1; index < length; index += 1) {
    if (compare(entries[index - 1]!.item, entries[index]!.item) > 0) {
      return rows.sort(compare);
    }
  }
  for (let index = 0; index < length; index += 1) {
    rows[index] = entries[index]!.item;
  }
  return rows;
}

export function createAsciiSortKeys(
  collator: Intl.Collator,
  options: { readonly forceCollator?: boolean } = {},
) {
  const forceCollator = options.forceCollator === true;
  let initialized = false;
  let table: AsciiSortKeyTable | null = null;
  const tableFor = (): AsciiSortKeyTable | null => {
    if (forceCollator) return null;
    if (!initialized) {
      initialized = true;
      const candidate = buildAsciiSortKeyTable(collator);
      table = candidate !== null && verifyAsciiSortKeyTable(collator, candidate) ? candidate : null;
    }
    return table;
  };
  const single = (value: string): string | null => {
    const activeTable = tableFor();
    if (activeTable === null) return null;
    const out: number[] = [];
    if (!appendAsciiKey(value, out, activeTable)) return null;
    return String.fromCharCode.apply(null, out);
  };
  const pair = (first: string, second: string): string | null => {
    const activeTable = tableFor();
    if (activeTable === null) return null;
    const out: number[] = [];
    if (!appendAsciiKey(first, out, activeTable)) return null;
    out.push(FIELD_SEPARATOR_CODE);
    if (!appendAsciiKey(second, out, activeTable)) return null;
    return String.fromCharCode.apply(null, out);
  };
  return { single, pair };
}

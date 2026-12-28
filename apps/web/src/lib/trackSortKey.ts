const PRINTABLE_ASCII_MIN = 32;
const PRINTABLE_ASCII_MAX = 126;
const ZERO_CODE = 48;
const NINE_CODE = 57;
const MAX_KEYED_LENGTH = 256;
const MAX_KEYED_DIGIT_RUN = 15;
const MAX_PREFILTER_KEY_LENGTH = 16;
const MAX_PREFILTER_ARTIST_KEY_LENGTH = 64;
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

function appendAsciiPrefix(
  value: string,
  out: number[],
  table: AsciiSortKeyTable,
  maxCount: number,
  startCount = 0,
): number {
  const length = value.length;
  let count = startCount;
  let index = 0;
  while (index < length && count < maxCount) {
    const code = value.charCodeAt(index);
    if (code < PRINTABLE_ASCII_MIN || code > PRINTABLE_ASCII_MAX) return ~count;
    if (code >= ZERO_CODE && code <= NINE_CODE) {
      let end = index + 1;
      while (end < length && end - index <= MAX_KEYED_DIGIT_RUN) {
        const next = value.charCodeAt(end);
        if (next < ZERO_CODE || next > NINE_CODE) break;
        end += 1;
      }
      if (end - index > MAX_KEYED_DIGIT_RUN) break;
      let start = index;
      while (start < end - 1 && value.charCodeAt(start) === ZERO_CODE) start += 1;
      const significant = end - start;
      if (count + 2 + significant > maxCount) break;
      out[count] = table.numericMarker;
      count += 1;
      out[count] = significant;
      count += 1;
      for (let digit = start; digit < end; digit += 1) {
        out[count] = value.charCodeAt(digit);
        count += 1;
      }
      index = end;
    } else {
      out[count] = table.charCodes[code]!;
      count += 1;
      index += 1;
    }
  }
  if (index < length && count >= maxCount) {
    const code = value.charCodeAt(index);
    if (code < PRINTABLE_ASCII_MIN || code > PRINTABLE_ASCII_MAX) return ~count;
  }
  return count;
}

function comparePrefilterKeys(first: string, second: string): number | null {
  if (first === second) return null;
  if (first.length < second.length) {
    if (second.startsWith(first)) return null;
  } else if (first.startsWith(second)) {
    return null;
  }
  return first < second ? -1 : 1;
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
  readonly key: string;
  index?: number;
}

interface UnkeyedSortEntry<T> {
  readonly item: T;
  readonly prefilter: string | null;
  readonly index: number;
}

interface IndexedItem<T> {
  readonly item: T;
  readonly index: number;
}

interface FallbackKeyOptions<T> {
  readonly keyFor: (item: T) => string | null;
  readonly compareKeys: (first: string, second: string) => number | null;
}

function hasInversion<T>(
  entries: ReadonlyArray<IndexedItem<T>>,
  compare: (a: T, b: T) => number,
): boolean {
  for (let index = 1; index < entries.length; index += 1) {
    const previous = entries[index - 1]!;
    const current = entries[index]!;
    const result = compare(previous.item, current.item);
    if (result > 0 || (result === 0 && previous.index > current.index)) return true;
  }
  return false;
}

export function sortRowsByKey<T>(
  rows: T[],
  compare: (a: T, b: T) => number,
  keyFor: (item: T) => string | null,
  fallback?: FallbackKeyOptions<T>,
): T[] {
  const length = rows.length;
  if (length < 2) return rows;
  let keyed: KeyedSortEntry<T>[] | null = null;
  const unkeyedIndices: number[] = [];
  const prefilterIndices: number[] = [];
  const prefilterKeys: string[] = [];
  let keyedCount = 0;
  let unkeyedPrefixLength = 0;
  let sawKeyed = false;
  let sawUnkeyed = false;
  let hasPrefilter = false;
  for (let index = 0; index < length; index += 1) {
    const item = rows[index]!;
    const key = keyFor(item);
    if (key === null) {
      if (!sawUnkeyed) {
        sawUnkeyed = true;
        if (sawKeyed) {
          for (let prefixIndex = 0; prefixIndex < keyedCount; prefixIndex += 1) {
            keyed![prefixIndex]!.index = prefixIndex;
          }
        }
      }
      if (fallback !== undefined) {
        const prefilter = fallback.keyFor(item);
        if (prefilter !== null) {
          hasPrefilter = true;
          prefilterIndices.push(index);
          prefilterKeys.push(prefilter);
        }
      }
      if (sawKeyed) unkeyedIndices.push(index);
      else unkeyedPrefixLength += 1;
    } else {
      if (!sawKeyed) {
        sawKeyed = true;
        keyed = new Array<KeyedSortEntry<T>>(length);
        for (let prefixIndex = 0; prefixIndex < unkeyedPrefixLength; prefixIndex += 1) {
          unkeyedIndices.push(prefixIndex);
        }
      }
      keyed![keyedCount] = sawUnkeyed ? { item, key, index } : { item, key };
      keyedCount += 1;
    }
  }
  if (!sawKeyed) {
    if (fallback === undefined || !hasPrefilter) return rows.sort(compare);
    for (let index = 0; index < length; index += 1) unkeyedIndices.push(index);
  } else {
    const keyedEntries = keyed!;
    keyedEntries.length = keyedCount;
    keyedEntries.sort((a, b) => {
      if (a.key !== b.key) return a.key < b.key ? -1 : 1;
      return compare(a.item, b.item);
    });
    if (unkeyedIndices.length === 0) {
      for (let index = 1; index < keyedCount; index += 1) {
        if (compare(keyedEntries[index - 1]!.item, keyedEntries[index]!.item) > 0) {
          return rows.sort(compare);
        }
      }
      for (let index = 0; index < length; index += 1) rows[index] = keyedEntries[index]!.item;
      return rows;
    }
    for (let index = 1; index < keyedCount; index += 1) {
      const previous = keyedEntries[index - 1]!;
      const current = keyedEntries[index]!;
      const result = compare(previous.item, current.item);
      if (result > 0 || (result === 0 && previous.index! > current.index!)) {
        return rows.sort(compare);
      }
    }
  }
  const unkeyed = new Array<UnkeyedSortEntry<T>>(unkeyedIndices.length);
  let prefilterCursor = 0;
  for (let index = 0; index < unkeyedIndices.length; index += 1) {
    const rowIndex = unkeyedIndices[index]!;
    let prefilter: string | null = null;
    if (
      prefilterCursor < prefilterIndices.length &&
      prefilterIndices[prefilterCursor] === rowIndex
    ) {
      prefilter = prefilterKeys[prefilterCursor]!;
      prefilterCursor += 1;
    }
    unkeyed[index] = { item: rows[rowIndex]!, prefilter, index: rowIndex };
  }
  let usedPrefilter = false;
  unkeyed.sort((a, b) => {
    if (fallback !== undefined && a.prefilter !== null && b.prefilter !== null) {
      const order = fallback.compareKeys(a.prefilter, b.prefilter);
      if (order !== null && order !== 0) {
        usedPrefilter = true;
        return order;
      }
    }
    const result = compare(a.item, b.item);
    return result !== 0 ? result : a.index - b.index;
  });
  if (usedPrefilter && hasInversion(unkeyed, compare)) return rows.sort(compare);
  if (!sawKeyed) {
    for (let index = 0; index < length; index += 1) rows[index] = unkeyed[index]!.item;
    return rows;
  }
  const keyedEntries = keyed!;
  let keyedIndex = 0;
  let unkeyedIndex = 0;
  let outputIndex = 0;
  while (keyedIndex < keyedEntries.length && unkeyedIndex < unkeyed.length) {
    const keyedEntry = keyedEntries[keyedIndex]!;
    const unkeyedEntry = unkeyed[unkeyedIndex]!;
    const result = compare(keyedEntry.item, unkeyedEntry.item);
    if (result < 0 || (result === 0 && keyedEntry.index! < unkeyedEntry.index)) {
      rows[outputIndex] = keyedEntry.item;
      outputIndex += 1;
      keyedIndex += 1;
    } else {
      rows[outputIndex] = unkeyedEntry.item;
      outputIndex += 1;
      unkeyedIndex += 1;
    }
  }
  while (keyedIndex < keyedEntries.length) {
    rows[outputIndex] = keyedEntries[keyedIndex]!.item;
    outputIndex += 1;
    keyedIndex += 1;
  }
  while (unkeyedIndex < unkeyed.length) {
    rows[outputIndex] = unkeyed[unkeyedIndex]!.item;
    outputIndex += 1;
    unkeyedIndex += 1;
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
  const singlePrefilter = (value: string): string | null => {
    const activeTable = tableFor();
    if (activeTable === null) return null;
    const out: number[] = [];
    const raw = appendAsciiPrefix(value, out, activeTable, MAX_PREFILTER_KEY_LENGTH);
    if (raw >= 0) return null;
    const count = ~raw;
    if (count === 0) return null;
    out.length = count;
    return String.fromCharCode.apply(null, out);
  };
  const pairPrefilter = (first: string, second: string): string | null => {
    const activeTable = tableFor();
    if (activeTable === null) return null;
    const out: number[] = [];
    if (appendAsciiKey(first, out, activeTable)) {
      const artistCount = out.length;
      if (artistCount <= MAX_PREFILTER_ARTIST_KEY_LENGTH) {
        out.push(FIELD_SEPARATOR_CODE);
        const titleRaw = appendAsciiPrefix(
          second,
          out,
          activeTable,
          artistCount + 1 + MAX_PREFILTER_KEY_LENGTH,
          artistCount + 1,
        );
        const total = titleRaw < 0 ? ~titleRaw : artistCount + 1;
        out.length = total;
        return String.fromCharCode.apply(null, out);
      }
    }
    const artistRaw = appendAsciiPrefix(first, out, activeTable, MAX_PREFILTER_KEY_LENGTH);
    if (artistRaw >= 0) return null;
    const prefixCount = ~artistRaw;
    if (prefixCount === 0) return null;
    out.length = prefixCount;
    return String.fromCharCode.apply(null, out);
  };
  return {
    single,
    pair,
    singlePrefilter,
    pairPrefilter,
    comparePrefilter: comparePrefilterKeys,
    get enabled(): boolean {
      return tableFor() !== null;
    },
  };
}

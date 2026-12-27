const PRINTABLE_ASCII_MIN = 32;
const PRINTABLE_ASCII_MAX = 126;
const ZERO_CODE = 48;
const NINE_CODE = 57;
const MAX_KEYED_LENGTH = 256;
const MAX_KEYED_DIGIT_RUN = 15;
const FIELD_SEPARATOR_CODE = 0;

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
  for (let digit = 0; digit < 10; digit += 1) {
    if (rankByCode[ZERO_CODE + digit] !== digitStart + digit) return null;
  }
  const digitEnd = digitStart + 9;
  for (let code = PRINTABLE_ASCII_MIN; code <= PRINTABLE_ASCII_MAX; code += 1) {
    if (code >= ZERO_CODE && code <= NINE_CODE) continue;
    const codeRank = rankByCode[code]!;
    if (codeRank >= digitStart && codeRank <= digitEnd) return null;
  }
  const charCodes = new Int32Array(128);
  for (let code = PRINTABLE_ASCII_MIN; code <= PRINTABLE_ASCII_MAX; code += 1) {
    charCodes[code] = 2 * rankByCode[code]! + 2;
  }
  return { charCodes, numericMarker: 2 * digitStart + 1 };
}

function appendAsciiKey(
  value: string,
  out: number[],
  startCount: number,
  table: AsciiSortKeyTable,
): number {
  const length = value.length;
  if (length > MAX_KEYED_LENGTH) return -1;
  let count = startCount;
  let index = 0;
  while (index < length) {
    const code = value.charCodeAt(index);
    if (code < PRINTABLE_ASCII_MIN || code > PRINTABLE_ASCII_MAX) return -1;
    if (code >= ZERO_CODE && code <= NINE_CODE) {
      let end = index + 1;
      while (end < length) {
        const next = value.charCodeAt(end);
        if (next < ZERO_CODE || next > NINE_CODE) break;
        end += 1;
      }
      if (end - index > MAX_KEYED_DIGIT_RUN) return -1;
      let start = index;
      while (start < end - 1 && value.charCodeAt(start) === ZERO_CODE) start += 1;
      out[count] = table.numericMarker;
      count += 1;
      out[count] = end - start;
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
  return count;
}

interface KeyedSortEntry<T> {
  readonly item: T;
  readonly key: string | null;
}

export function sortRowsByKey<T>(
  rows: T[],
  compare: (a: T, b: T) => number,
  tie: (a: T, b: T) => number,
  keyFor: (item: T) => string | null,
): T[] {
  const length = rows.length;
  if (length < 2) return rows;
  const entries = new Array<KeyedSortEntry<T>>(length);
  for (let index = 0; index < length; index += 1) {
    const item = rows[index]!;
    entries[index] = { item, key: keyFor(item) };
  }
  entries.sort((a, b) => {
    if (a.key !== null && b.key !== null) {
      if (a.key !== b.key) return a.key < b.key ? -1 : 1;
      return tie(a.item, b.item);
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

export function createAsciiSortKeys(collator: Intl.Collator) {
  let table: AsciiSortKeyTable | null | undefined;
  const scratch: number[] = [];
  const tableFor = (): AsciiSortKeyTable | null => {
    if (table === undefined) table = buildAsciiSortKeyTable(collator);
    return table;
  };
  const keyFromScratch = (count: number): string => {
    scratch.length = count;
    return String.fromCharCode.apply(null, scratch);
  };
  const single = (value: string): string | null => {
    const activeTable = tableFor();
    if (activeTable === null) return null;
    const count = appendAsciiKey(value, scratch, 0, activeTable);
    if (count < 0) return null;
    return keyFromScratch(count);
  };
  const pair = (first: string, second: string): string | null => {
    const activeTable = tableFor();
    if (activeTable === null) return null;
    let count = appendAsciiKey(first, scratch, 0, activeTable);
    if (count < 0) return null;
    scratch[count] = FIELD_SEPARATOR_CODE;
    count += 1;
    count = appendAsciiKey(second, scratch, count, activeTable);
    if (count < 0) return null;
    return keyFromScratch(count);
  };
  return { single, pair };
}

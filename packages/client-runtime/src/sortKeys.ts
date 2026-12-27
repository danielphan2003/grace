import type { Track } from "@grace/contracts";

const PRINTABLE_ASCII_MIN = 32;
const PRINTABLE_ASCII_MAX = 126;
const MAX_KEYED_LENGTH = 512;

export interface CollatorLike {
  compare(a: string, b: string): number;
}

interface AsciiSortTable {
  readonly primaryRanks: Int32Array;
  readonly secondaryRanks: Int32Array;
  readonly tertiaryRanks: Int32Array;
  readonly includeSecondary: boolean;
}

export interface CollationSortKeys {
  readonly sortKey: (text: string) => string | null;
  readonly sortKeyForTrack: (track: Track) => string | null;
  readonly compareText: (a: string, b: string) => number;
  readonly compareWithKeys: (
    a: string,
    aKey: string | null,
    b: string,
    bKey: string | null,
  ) => number;
  readonly compareTrackTitles: (a: Track, b: Track) => number;
}

export interface CreateCollationSortKeysOptions {
  readonly createCollator?: (options: Intl.CollatorOptions) => CollatorLike | null;
  readonly enableSortKeys?: boolean;
}

let collationSortKeysEnabled = true;

export const setCollationSortKeysEnabled = (enabled: boolean): void => {
  collationSortKeysEnabled = enabled;
};

interface CachedTrackSortKey {
  readonly title: string;
  readonly key: string | null;
}

const defaultCreateCollator = (options: Intl.CollatorOptions): CollatorLike | null => {
  if (typeof Intl === "undefined" || typeof Intl.Collator !== "function") return null;
  try {
    return new Intl.Collator(undefined, options);
  } catch {
    return null;
  }
};

const compareKeyStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const buildAsciiSortTable = (
  variantCollator: CollatorLike,
  baseCollator: CollatorLike,
  accentCollator: CollatorLike,
): AsciiSortTable | null => {
  const chars: Array<string> = [];
  for (let code = PRINTABLE_ASCII_MIN; code <= PRINTABLE_ASCII_MAX; code += 1) {
    chars.push(String.fromCharCode(code));
  }
  chars.sort((a, b) => variantCollator.compare(a, b));

  const primaryRanks = new Int32Array(128);
  const ignorableChars: Array<string> = [];
  const normalChars: Array<string> = [];
  let primaryRank = 0;
  let previous = "";
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i]!;
    const ignorable = baseCollator.compare("", char) === 0;
    const samePrimary = i > 0 && baseCollator.compare(previous, char) === 0;
    if (!samePrimary && !ignorable) primaryRank += 1;
    primaryRanks[char.charCodeAt(0)] = ignorable ? 0 : primaryRank;
    if (ignorable) ignorableChars.push(char);
    else normalChars.push(char);
    if (
      i > 0 &&
      !ignorable &&
      baseCollator.compare(previous, char) === 0 &&
      accentCollator.compare(previous, char) !== 0
    ) {
      return null;
    }
    previous = char;
  }
  if (normalChars.length === 0 || primaryRank === 0) return null;

  const secondaryRanks = new Int32Array(128);
  const secondaryClassReps: Array<string> = [];
  for (let i = 0; i < ignorableChars.length; i += 1) {
    const char = ignorableChars[i]!;
    let found = false;
    for (let j = 0; j < secondaryClassReps.length; j += 1) {
      if (accentCollator.compare(secondaryClassReps[j]!, char) === 0) {
        found = true;
        break;
      }
    }
    if (!found) secondaryClassReps.push(char);
  }
  const baselineProbe = normalChars[0]!;
  const belowBaseline: Array<string> = [];
  const equalBaseline: Array<string> = [];
  const aboveBaseline: Array<string> = [];
  for (let i = 0; i < secondaryClassReps.length; i += 1) {
    const rep = secondaryClassReps[i]!;
    const relation = accentCollator.compare(`${rep}${baselineProbe}`, `${baselineProbe}${rep}`);
    if (relation < 0) belowBaseline.push(rep);
    else if (relation > 0) aboveBaseline.push(rep);
    else equalBaseline.push(rep);
  }
  belowBaseline.sort((a, b) => accentCollator.compare(a, b));
  aboveBaseline.sort((a, b) => accentCollator.compare(a, b));
  const secondaryRankByRep = new Map<string, number>();
  let secondaryRank = 0;
  for (let i = 0; i < belowBaseline.length; i += 1) {
    secondaryRank += 1;
    secondaryRankByRep.set(belowBaseline[i]!, secondaryRank);
  }
  secondaryRank += 1;
  const baselineSecondaryRank = secondaryRank;
  for (let i = 0; i < equalBaseline.length; i += 1) {
    secondaryRankByRep.set(equalBaseline[i]!, baselineSecondaryRank);
  }
  for (let i = 0; i < aboveBaseline.length; i += 1) {
    secondaryRank += 1;
    secondaryRankByRep.set(aboveBaseline[i]!, secondaryRank);
  }
  let allSecondaryEqual = true;
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i]!;
    const code = char.charCodeAt(0);
    if (primaryRanks[code]! > 0) {
      secondaryRanks[code] = baselineSecondaryRank;
    } else {
      let rank = baselineSecondaryRank;
      for (let j = 0; j < secondaryClassReps.length; j += 1) {
        const rep = secondaryClassReps[j]!;
        if (accentCollator.compare(rep, char) === 0) {
          rank = secondaryRankByRep.get(rep) ?? baselineSecondaryRank;
          break;
        }
      }
      secondaryRanks[code] = rank;
    }
    if (secondaryRanks[code] !== baselineSecondaryRank) allSecondaryEqual = false;
  }

  const tertiaryRanks = new Int32Array(128);
  previous = "";
  let tertiaryRank = 0;
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i]!;
    const samePrimarySecondary =
      i > 0 &&
      baseCollator.compare(previous, char) === 0 &&
      accentCollator.compare(previous, char) === 0;
    if (!samePrimarySecondary) {
      tertiaryRank = 1;
    } else if (variantCollator.compare(previous, char) !== 0) {
      tertiaryRank += 1;
    }
    tertiaryRanks[char.charCodeAt(0)] = tertiaryRank;
    previous = char;
  }

  return {
    primaryRanks,
    secondaryRanks,
    tertiaryRanks,
    includeSecondary: ignorableChars.length > 0 || !allSecondaryEqual,
  };
};

const keyFromTable = (text: string, table: AsciiSortTable): string | null => {
  const length = text.length;
  if (length > MAX_KEYED_LENGTH) return null;
  const levelCount = table.includeSecondary ? 3 : 2;
  const codes = new Array<number>(length * levelCount + levelCount - 1);
  let position = 0;
  for (let i = 0; i < length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < PRINTABLE_ASCII_MIN || code > PRINTABLE_ASCII_MAX) return null;
    const primaryRank = table.primaryRanks[code]!;
    if (primaryRank > 0) {
      codes[position] = primaryRank;
      position += 1;
    }
  }
  codes[position] = 0;
  position += 1;
  if (table.includeSecondary) {
    for (let i = 0; i < length; i += 1) {
      codes[position] = table.secondaryRanks[text.charCodeAt(i)]!;
      position += 1;
    }
    codes[position] = 0;
    position += 1;
  }
  for (let i = 0; i < length; i += 1) {
    codes[position] = table.tertiaryRanks[text.charCodeAt(i)]!;
    position += 1;
  }
  codes.length = position;
  return String.fromCharCode.apply(null, codes);
};

const VERIFY_TRICKY_STRINGS = [
  "a  b",
  "a   b",
  "a--b",
  "a - b",
  " - a",
  "--",
  "  ",
  "a_b",
  "A_b",
  "-Z=",
  "Z+z",
  "~a",
  "z9",
  "Z0",
  "A0",
  "a0",
  "aa",
  "aA",
  "Aa",
  "aab",
  "aaB",
  "aAb",
  "A0a",
  "aA0",
  "a-b-c",
  "a b-c",
  "a- b",
  "!a",
  "a!",
  "(a)",
  "[a]",
  "{a}",
  "'a'",
  '"a"',
  ".a",
  "a.",
  "/a",
  "a/",
  "+a",
  "a+",
  "=a",
  "a=",
  "a\\b",
  "ch",
  "Ch",
  "cH",
  "CH",
  "c'h",
  "C'H",
  "dz",
  "dzs",
  "DZS",
  "DZs",
  "dZs",
  "ll",
  "LL",
  "cs",
  "CS",
  "zs",
  "ZS",
  "gy",
  "GY",
  "ny",
  "NY",
  "sz",
  "SZ",
  "ty",
  "TY",
  "ij",
  "IJ",
  "ae",
  "AE",
  "oe",
  "OE",
  "ss",
  "SS",
  "th",
  "TH",
  "dd",
  "DD",
  "ff",
  "FF",
  "ng",
  "NG",
  "ph",
  "PH",
  "rh",
  "RH",
  "AA",
] as const;

const buildVerificationCorpus = (): Array<string> => {
  const corpus: Array<string> = [];
  const seen = new Set<string>();
  const add = (text: string): void => {
    if (seen.has(text)) return;
    seen.add(text);
    corpus.push(text);
  };
  add("");
  const chars: Array<string> = [];
  for (let code = PRINTABLE_ASCII_MIN; code <= PRINTABLE_ASCII_MAX; code += 1) {
    const char = String.fromCharCode(code);
    chars.push(char);
    add(char);
  }
  const lower = "abcdefghijklmnopqrstuvwxyz";
  const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (let i = 0; i < lower.length; i += 1) {
    for (let j = 0; j < lower.length; j += 1) {
      add(lower[i]! + lower[j]!);
    }
  }
  for (let i = 0; i < upper.length; i += 1) {
    for (let j = 0; j < upper.length; j += 1) {
      add(upper[i]! + upper[j]!);
    }
  }
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i]!;
    add(` ${char}`);
    add(`${char} `);
    add(`-${char}`);
    add(`${char}-`);
    add(`a${char}A`);
    add(`${char}0`);
    add(`0${char}`);
    add(`a ${char}-b`);
  }
  for (let i = 0; i < VERIFY_TRICKY_STRINGS.length; i += 1) {
    add(VERIFY_TRICKY_STRINGS[i]!);
  }
  return corpus;
};

const verifyAsciiSortTable = (collator: CollatorLike, table: AsciiSortTable): boolean => {
  const corpus = buildVerificationCorpus();
  const entries = new Array<{ readonly text: string; readonly key: string }>(corpus.length);
  for (let i = 0; i < corpus.length; i += 1) {
    const text = corpus[i]!;
    const key = keyFromTable(text, table);
    if (key === null) return false;
    entries[i] = { text, key };
  }
  entries.sort((a, b) => compareKeyStrings(a.key, b.key));
  for (let i = 1; i < entries.length; i += 1) {
    const previous = entries[i - 1]!;
    const current = entries[i]!;
    const keySign = compareKeyStrings(previous.key, current.key);
    const reference = collator.compare(previous.text, current.text);
    const referenceSign = reference < 0 ? -1 : reference > 0 ? 1 : 0;
    if (keySign !== referenceSign) return false;
  }
  return true;
};

export const createCollationSortKeys = (
  options?: CreateCollationSortKeysOptions,
): CollationSortKeys => {
  const createCollator = options?.createCollator ?? defaultCreateCollator;
  const instanceEnabled = options?.enableSortKeys !== false;
  let variantCollator: CollatorLike | null | undefined;
  let baseCollator: CollatorLike | null | undefined;
  let accentCollator: CollatorLike | null | undefined;
  let table: AsciiSortTable | null | undefined;
  const trackKeys = new WeakMap<Track, CachedTrackSortKey>();

  const getVariantCollator = (): CollatorLike | null => {
    if (variantCollator === undefined) {
      variantCollator = createCollator({ sensitivity: "variant" });
    }
    return variantCollator;
  };

  const getTable = (): AsciiSortTable | null => {
    if (!instanceEnabled || !collationSortKeysEnabled) return null;
    if (table !== undefined) return table;
    const variant = getVariantCollator();
    if (variant === null) {
      table = null;
      return null;
    }
    if (baseCollator === undefined) {
      baseCollator = createCollator({ sensitivity: "base" });
    }
    if (accentCollator === undefined) {
      accentCollator = createCollator({ sensitivity: "accent" });
    }
    if (baseCollator === null || accentCollator === null) {
      table = null;
      return null;
    }
    const built = buildAsciiSortTable(variant, baseCollator, accentCollator);
    table = built !== null && verifyAsciiSortTable(variant, built) ? built : null;
    return table;
  };

  const compareRaw = (a: string, b: string): number => {
    const collator = getVariantCollator();
    return collator !== null ? collator.compare(a, b) : a.localeCompare(b);
  };

  const sortKey = (text: string): string | null => {
    const activeTable = getTable();
    if (activeTable === null) return null;
    return keyFromTable(text, activeTable);
  };

  const sortKeyForTrack = (track: Track): string | null => {
    const activeTable = getTable();
    if (activeTable === null) return null;
    const cached = trackKeys.get(track);
    if (cached !== undefined && cached.title === track.title) return cached.key;
    const key = keyFromTable(track.title, activeTable);
    trackKeys.set(track, { title: track.title, key });
    return key;
  };

  const compareText = (a: string, b: string): number => {
    if (a === b) return 0;
    const activeTable = getTable();
    if (activeTable === null) return compareRaw(a, b);
    const aKey = keyFromTable(a, activeTable);
    if (aKey === null) return compareRaw(a, b);
    const bKey = keyFromTable(b, activeTable);
    if (bKey === null) return compareRaw(a, b);
    return compareKeyStrings(aKey, bKey);
  };

  const compareWithKeys = (
    a: string,
    aKey: string | null,
    b: string,
    bKey: string | null,
  ): number => {
    if (aKey !== null && bKey !== null && getTable() !== null) {
      return compareKeyStrings(aKey, bKey);
    }
    if (a === b) return 0;
    return compareRaw(a, b);
  };

  const compareTrackTitles = (a: Track, b: Track): number => {
    if (a.title === b.title) return 0;
    const activeTable = getTable();
    if (activeTable === null) return compareRaw(a.title, b.title);
    const aKey = sortKeyForTrack(a);
    if (aKey === null) return compareRaw(a.title, b.title);
    const bKey = sortKeyForTrack(b);
    if (bKey === null) return compareRaw(a.title, b.title);
    return compareKeyStrings(aKey, bKey);
  };

  return { sortKey, sortKeyForTrack, compareText, compareWithKeys, compareTrackTitles };
};

const defaultSortKeys = createCollationSortKeys();

export const collationSortKey = defaultSortKeys.sortKey;
export const collationTrackSortKey = defaultSortKeys.sortKeyForTrack;
export const compareCollationText = defaultSortKeys.compareText;
export const compareCollationWithKeys = defaultSortKeys.compareWithKeys;
export const compareTrackTitleCollation = defaultSortKeys.compareTrackTitles;

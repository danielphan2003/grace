const STROKE_FOLD_MAP: Readonly<Record<string, string>> = {
  đ: "d",
  ł: "l",
  ø: "o",
  ı: "i",
  ß: "ss",
};

const NON_ASCII_OR_QUOTE_RE = /[^\x20-\x7e]/u;
const MULTI_SPACE_RE = /\s{2,}/u;

export const foldSearchText = (input: string): string => {
  if (!NON_ASCII_OR_QUOTE_RE.test(input)) {
    const trimmed = input.trim();
    if (trimmed.length === 0) return "";
    const lower = trimmed.toLowerCase();
    return MULTI_SPACE_RE.test(lower) ? lower.replace(/\s+/gu, " ") : lower;
  }
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[đłøıß]/gu, (char) => STROKE_FOLD_MAP[char] ?? char)
    .replace(/[\u2018\u2019\u02bc\u2032]/gu, "'")
    .replace(/[\u201c\u201d]/gu, '"')
    .replace(/\s+/gu, " ")
    .trim();
};

const SEARCH_MASK_WORDS = 4;
const SEARCH_MASK_ASCII_LIMIT = 128;

const mixTrigram = (a: number, b: number, c: number): number => {
  let hash = (a * 961 + b * 31 + c + 0xc2b2ae35) | 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b);
  hash ^= hash >>> 16;
  return hash;
};

export interface TrackSearchIndex {
  readonly matchTerms: (terms: readonly string[]) => number[];
  readonly matchPhrase: (phrase: string) => number[];
}

interface SearchIndexSnapshot {
  keys: unknown[];
  values: string[];
  revision: number;
}

const searchIndexSnapshots = new WeakMap<ReadonlyMap<unknown, string>, SearchIndexSnapshot>();

export const searchIndexRevision = (searchIndex: ReadonlyMap<unknown, string>): number => {
  let snapshot = searchIndexSnapshots.get(searchIndex);
  if (snapshot === undefined) {
    const keys: unknown[] = [];
    const values: string[] = [];
    for (const [key, value] of searchIndex) {
      keys.push(key);
      values.push(value);
    }
    searchIndexSnapshots.set(searchIndex, { keys, values, revision: 0 });
    return 0;
  }
  if (snapshot.keys.length === searchIndex.size) {
    let index = 0;
    let unchanged = true;
    for (const [key, value] of searchIndex) {
      if (key !== snapshot.keys[index] || value !== snapshot.values[index]) {
        unchanged = false;
        break;
      }
      index += 1;
    }
    if (unchanged) return snapshot.revision;
  }
  snapshot.keys = [];
  snapshot.values = [];
  for (const [key, value] of searchIndex) {
    snapshot.keys.push(key);
    snapshot.values.push(value);
  }
  snapshot.revision += 1;
  return snapshot.revision;
};

export const createTrackSearchIndex = (haystacks: readonly string[]): TrackSearchIndex => {
  const count = haystacks.length;
  let charMask: Int32Array | null = null;
  let trigramBloom: Int32Array | null = null;

  const allIndices = (): number[] => {
    const indices = new Array<number>(count);
    for (let i = 0; i < count; i += 1) indices[i] = i;
    return indices;
  };

  const ensureCharMask = (): Int32Array => {
    if (charMask !== null) return charMask;
    const mask = new Int32Array(count * SEARCH_MASK_WORDS);
    for (let i = 0; i < count; i += 1) {
      const haystack = haystacks[i]!;
      const base = i * SEARCH_MASK_WORDS;
      for (let j = 0; j < haystack.length; j += 1) {
        const code = haystack.charCodeAt(j);
        if (code >= SEARCH_MASK_ASCII_LIMIT) continue;
        mask[base + (code >>> 5)]! |= 1 << (code & 31);
      }
    }
    charMask = mask;
    return mask;
  };

  const ensureTrigramBloom = (): Int32Array => {
    if (trigramBloom !== null) return trigramBloom;
    const bloom = new Int32Array(count * SEARCH_MASK_WORDS);
    for (let i = 0; i < count; i += 1) {
      const haystack = haystacks[i]!;
      if (haystack.length < 3) continue;
      const base = i * SEARCH_MASK_WORDS;
      let previous = haystack.charCodeAt(0);
      let current = haystack.charCodeAt(1);
      for (let j = 2; j < haystack.length; j += 1) {
        const next = haystack.charCodeAt(j);
        const hash = mixTrigram(previous, current, next);
        bloom[base + (hash >>> 30)]! |= 1 << (hash & 31);
        previous = current;
        current = next;
      }
    }
    trigramBloom = bloom;
    return bloom;
  };

  const matches = (
    haystack: string,
    terms: readonly string[],
    phrase: string | undefined,
  ): boolean => {
    if (phrase !== undefined) return haystack.includes(phrase);
    for (let i = 0; i < terms.length; i += 1) {
      if (!haystack.includes(terms[i]!)) return false;
    }
    return true;
  };

  const scanRaw = (terms: readonly string[], phrase: string | undefined): number[] => {
    const indices: number[] = [];
    if (terms.length === 1 && phrase === undefined) {
      const term = terms[0]!;
      for (let i = 0; i < count; i += 1) {
        if (haystacks[i]!.includes(term)) indices.push(i);
      }
      return indices;
    }
    if (phrase !== undefined) {
      for (let i = 0; i < count; i += 1) {
        if (haystacks[i]!.includes(phrase)) indices.push(i);
      }
      return indices;
    }
    for (let i = 0; i < count; i += 1) {
      if (matches(haystacks[i]!, terms, undefined)) indices.push(i);
    }
    return indices;
  };

  const collect = (terms: readonly string[], phrase: string | undefined): number[] => {
    if (terms.length === 0) {
      return phrase === undefined || phrase.length === 0 ? allIndices() : scanRaw(terms, phrase);
    }
    if (
      terms.length === 1 &&
      terms[0]!.length === 1 &&
      (phrase === undefined || phrase === terms[0])
    ) {
      const code = terms[0]!.charCodeAt(0);
      if (code < SEARCH_MASK_ASCII_LIMIT) {
        const mask = ensureCharMask();
        const word = code >>> 5;
        const bit = 1 << (code & 31);
        const indices: number[] = [];
        for (let i = 0; i < count; i += 1) {
          if ((mask[i * SEARCH_MASK_WORDS + word]! & bit) !== 0) indices.push(i);
        }
        return indices;
      }
    }

    const required = new Int32Array(SEARCH_MASK_WORDS);
    let hasTrigrams = false;
    for (let t = 0; t < terms.length; t += 1) {
      const term = terms[t]!;
      if (term.length < 3) continue;
      let previous = term.charCodeAt(0);
      let current = term.charCodeAt(1);
      for (let j = 2; j < term.length; j += 1) {
        const next = term.charCodeAt(j);
        const hash = mixTrigram(previous, current, next);
        required[hash >>> 30]! |= 1 << (hash & 31);
        previous = current;
        current = next;
        hasTrigrams = true;
      }
    }
    if (!hasTrigrams) return scanRaw(terms, phrase);

    const wordIndices: number[] = [];
    const wordMasks: number[] = [];
    for (let word = 0; word < SEARCH_MASK_WORDS; word += 1) {
      const mask = required[word]!;
      if (mask === 0) continue;
      wordIndices.push(word);
      wordMasks.push(mask);
    }
    const bloom = ensureTrigramBloom();
    const indices: number[] = [];
    const firstWord = wordIndices[0]!;
    const firstMask = wordMasks[0]!;
    const secondWord = wordIndices[1];
    const secondMask = wordMasks[1];
    if (secondWord === undefined) {
      for (let i = 0; i < count; i += 1) {
        if ((bloom[i * SEARCH_MASK_WORDS + firstWord]! & firstMask) !== firstMask) continue;
        if (matches(haystacks[i]!, terms, phrase)) indices.push(i);
      }
      return indices;
    }
    if (wordIndices.length === 2) {
      for (let i = 0; i < count; i += 1) {
        const base = i * SEARCH_MASK_WORDS;
        if ((bloom[base + firstWord]! & firstMask) !== firstMask) continue;
        if ((bloom[base + secondWord]! & secondMask!) !== secondMask) continue;
        if (matches(haystacks[i]!, terms, phrase)) indices.push(i);
      }
      return indices;
    }
    for (let i = 0; i < count; i += 1) {
      const base = i * SEARCH_MASK_WORDS;
      let possible = true;
      for (let k = 0; k < wordIndices.length; k += 1) {
        const word = wordIndices[k]!;
        const mask = wordMasks[k]!;
        if ((bloom[base + word]! & mask) !== mask) {
          possible = false;
          break;
        }
      }
      if (possible && matches(haystacks[i]!, terms, phrase)) indices.push(i);
    }
    return indices;
  };

  return {
    matchTerms: (terms) => {
      const active: string[] = [];
      for (let i = 0; i < terms.length; i += 1) {
        const term = terms[i]!;
        if (term.length > 0) active.push(term);
      }
      if (active.length === 0) return allIndices();
      return collect(active, undefined);
    },
    matchPhrase: (phrase) => {
      if (phrase.length === 0) return allIndices();
      const terms: string[] = [];
      const parts = phrase.split(/\s+/u);
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i]!;
        if (part.length > 0) terms.push(part);
      }
      if (terms.length === 0) return scanRaw(terms, phrase);
      return collect(terms, phrase);
    },
  };
};

export const buildFtsPrefixQuery = (query: string): string => {
  const folded = foldSearchText(query);
  if (folded.length === 0) return "";
  const tokens = folded
    .split(/\s+/u)
    .map((token) => token.replaceAll('"', "").trim())
    .filter((token) => token.length > 0 && /[\p{L}\p{N}]/u.test(token));
  if (tokens.length === 0) return "";
  return tokens.map((token) => `"${token}"*`).join(" AND ");
};

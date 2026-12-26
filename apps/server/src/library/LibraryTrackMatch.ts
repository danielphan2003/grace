import * as SearchText from "./SearchText.ts";

const normalize = SearchText.normalizeSongText;

export const LOSSLESS_CODECS: ReadonlySet<string> = new Set(["flac", "wav", "alac"]);

export const isLosslessCodec = (codec: string | undefined): boolean =>
  codec !== undefined && LOSSLESS_CODECS.has(codec.trim().toLowerCase());

export const isVirtualFilePath = (filePath: string | undefined): boolean =>
  filePath !== undefined && filePath.includes("://");

const PAREN_NOISE_RE =
  /[([{][^)\]}]*(?:official|lyric|audio|video|m\/?v|remaster|visualizer|hd|4k|hq|prod\.?|feat\.?|ft\.?|cung voi|with |taylor'?s version|from ["'“”]|ost|single version|album version|explicit|clean|radio edit|bonus track|special track)[^)\]}]*[)\]}]/giu;
const FEAT_TAIL_RE = /\s+(?:feat\.?|ft\.?|featuring|cung voi)\s+.*$/iu;
const ARTIST_SPLIT_RE = /\s*(?:,|&|\/|;|\bfeat\.?\b|\bft\.?\b|\bx\b|\bwith\b|·|、)\s*/iu;
const PAREN_ALIAS_RE = /\(([^)]+)\)/gu;
const TRAILING_PAREN_RE = /^(.*?)\s*[([]([^()[\]]+)[)\]]\s*$/u;
const SOLO_CREDIT_RE = /^(?:[\p{L}\p{N}.'&+\-\s]{1,40}\s+)?solo$/iu;
const VERSION_MARKER_RE =
  /\b(?:version|ver\.?|remix|mix|edit|acoustic|live|inst\.?|instrumental|reprise|demo|alt|alternate|slowed|slomo|sped|nightcore|english|eng|japanese|jpn|korean|kor|chinese|chn|twin|orchestra|piano|guitar|violin|cello|drum|sax|organ|synth|vocal|strings|brass|band|stripped|unplugged|a\s*cappella|acapella|karaoke|mashup|cover|dub|club|extended|short|tv\s*size|radio|mono|stereo|vip|bootleg|v\d+)\b/iu;

const SOLO_FALLBACK_DURATION_TOLERANCE_MS = 2_500;

export const cleanSongTitle = (folded: string): string =>
  SearchText.stripSongPunctuation(folded.replace(PAREN_NOISE_RE, " ").replace(FEAT_TAIL_RE, " "));

export const stripTrailingSoloCredit = (folded: string): string | null => {
  const match = TRAILING_PAREN_RE.exec(folded);
  if (match === null) return null;
  const tag = (match[2] ?? "").trim();
  if (!SOLO_CREDIT_RE.test(tag) || VERSION_MARKER_RE.test(tag)) return null;
  const base = SearchText.stripSongPunctuation(match[1] ?? "");
  const full = SearchText.stripSongPunctuation(folded);
  return base.length > 0 && base !== full ? base : null;
};

export const artistAliases = (raw: string | readonly string[]): string[] => {
  const out = new Set<string>();
  const items: string[] = [];
  if (typeof raw === "string") {
    items.push(raw);
  } else {
    for (const entry of raw) items.push(entry);
    if (raw.length > 1) items.push(raw.join(", "));
  }
  for (const item of items) {
    const full = normalize(item);
    if (full) out.add(full);
    for (const match of item.matchAll(PAREN_ALIAS_RE)) {
      const inner = normalize(match[1] ?? "");
      if (inner) out.add(inner);
    }
    const withoutParen = item.replace(/\([^)]*\)/gu, " ");
    const stripped = normalize(withoutParen);
    if (stripped) out.add(stripped);
    for (const part of withoutParen.split(ARTIST_SPLIT_RE)) {
      const token = normalize(part);
      if (token) out.add(token);
    }
  }
  return [...out];
};

export interface LibraryTrackCandidate {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly codec?: string | undefined;
  readonly filePath?: string | undefined;
}

export interface LibraryTrackQuery {
  readonly title: string;
  readonly artist: string | readonly string[];
  readonly album?: string | undefined;
  readonly durationMs?: number | undefined;
}

export interface LibraryTrackMatcherOptions {
  /**
   * When true, the conservative trailing member/solo credit fallback requires
   * candidate.codec to be a known lossless codec (flac, wav, alac). When false,
   * candidates whose codec is omitted (e.g. minimal fixtures) are still allowed
   * while any provided lossy codec is still rejected.
   */
  readonly requireLosslessCodecForSoloFallback?: boolean;
}

export interface LibraryTrackMatcher<T extends LibraryTrackCandidate> {
  readonly match: (query: LibraryTrackQuery) => T | undefined;
  readonly add: (rows: ReadonlyArray<T>) => void;
}

const indexKey = (artist: string, title: string): string => `${artist}\n${title}`;

interface IndexedTrack<T> {
  readonly row: T;
  readonly albumNorm: string;
}

export function createLibraryTrackMatcher<T extends LibraryTrackCandidate>(
  catalog: ReadonlyArray<T>,
  options: LibraryTrackMatcherOptions = {},
): LibraryTrackMatcher<T> {
  const requireLosslessCodec = options.requireLosslessCodecForSoloFallback ?? true;
  const exactIndex = new Map<string, IndexedTrack<T>[]>();
  const cleanIndex = new Map<string, IndexedTrack<T>[]>();
  const stringAliasCache = new Map<string, string[]>();
  const listAliasCache = new Map<string, string[]>();

  const cachedArtistAliases = (raw: string | readonly string[]): string[] => {
    if (typeof raw === "string") {
      const cached = stringAliasCache.get(raw);
      if (cached !== undefined) return cached;
      const aliases = artistAliases(raw);
      stringAliasCache.set(raw, aliases);
      return aliases;
    }
    const cacheKey = JSON.stringify(raw);
    const cached = listAliasCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const aliases = artistAliases(raw);
    listAliasCache.set(cacheKey, aliases);
    return aliases;
  };

  const addToIndex = (
    index: Map<string, IndexedTrack<T>[]>,
    key: string,
    entry: IndexedTrack<T>,
    ordered: boolean,
  ): void => {
    const group = index.get(key);
    if (group === undefined) {
      index.set(key, [entry]);
      return;
    }
    if (!ordered) {
      group.push(entry);
      return;
    }
    let position = group.length;
    while (position > 0 && group[position - 1]!.row.id > entry.row.id) position -= 1;
    group.splice(position, 0, entry);
  };

  const indexRow = (row: T, ordered: boolean): void => {
    const foldedTitle = SearchText.foldSearchText(row.title);
    const exactTitle = SearchText.stripSongPunctuation(foldedTitle);
    const cleanedTitle = cleanSongTitle(foldedTitle);
    const aliases = cachedArtistAliases(row.artist);
    const entry: IndexedTrack<T> = { row, albumNorm: normalize(row.album) };
    for (const alias of aliases) {
      if (exactTitle) {
        addToIndex(exactIndex, indexKey(alias, exactTitle), entry, ordered);
      }
      if (cleanedTitle) {
        addToIndex(cleanIndex, indexKey(alias, cleanedTitle), entry, ordered);
      }
    }
  };

  for (const row of catalog) indexRow(row, false);

  const add = (rows: ReadonlyArray<T>): void => {
    const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const row of sorted) indexRow(row, true);
  };

  const bestMatch = (
    index: ReadonlyMap<string, ReadonlyArray<IndexedTrack<T>>>,
    aliases: readonly string[],
    title: string,
    queryDurationMs: number | undefined,
    albumNorm: string,
    tolerance: { readonly cap: number; readonly floor: number; readonly ratio: number },
    penalty: number,
  ): T | undefined => {
    let best: T | undefined;
    let score = Infinity;
    const seen = aliases.length > 1 ? new Set<T>() : undefined;
    for (const alias of aliases) {
      for (const entry of index.get(indexKey(alias, title)) ?? []) {
        const { row } = entry;
        if (seen !== undefined) {
          if (seen.has(row)) continue;
          seen.add(row);
        }
        const diff =
          queryDurationMs && row.durationMs ? Math.abs(queryDurationMs - row.durationMs) : 0;
        const maxDiff = row.durationMs
          ? Math.min(
              tolerance.cap,
              Math.max(tolerance.floor, Math.round(row.durationMs * tolerance.ratio)),
            )
          : tolerance.floor;
        if (diff > maxDiff) continue;
        const rank = diff + (albumNorm && albumNorm !== entry.albumNorm ? 4_000 : 0) + penalty;
        if (rank < score) {
          best = row;
          score = rank;
        }
      }
    }
    return best;
  };

  const matchSoloCreditFallback = (
    foldedTitle: string,
    aliases: readonly string[],
    albumNorm: string,
    queryDurationMs: number | undefined,
  ): T | undefined => {
    if (!albumNorm || albumNorm === "on demand") return undefined;
    if (queryDurationMs === undefined || queryDurationMs <= 0) return undefined;
    const baseTitle = stripTrailingSoloCredit(foldedTitle);
    if (baseTitle === null) return undefined;

    const uniqueMatches = new Map<string, T>();
    const seen = aliases.length > 1 ? new Set<T>() : undefined;
    for (const alias of aliases) {
      for (const entry of exactIndex.get(indexKey(alias, baseTitle)) ?? []) {
        const { row } = entry;
        if (seen !== undefined) {
          if (seen.has(row)) continue;
          seen.add(row);
        }
        if (row.id.startsWith("od_") || isVirtualFilePath(row.filePath)) continue;
        if (row.codec !== undefined) {
          if (!isLosslessCodec(row.codec)) continue;
        } else if (requireLosslessCodec) {
          continue;
        }
        if (entry.albumNorm !== albumNorm) continue;
        if (row.durationMs <= 0) continue;
        if (Math.abs(queryDurationMs - row.durationMs) > SOLO_FALLBACK_DURATION_TOLERANCE_MS) {
          continue;
        }
        uniqueMatches.set(row.id, row);
        if (uniqueMatches.size > 1) return undefined;
      }
    }
    if (uniqueMatches.size !== 1) return undefined;
    return uniqueMatches.values().next().value;
  };

  const match = (query: LibraryTrackQuery): T | undefined => {
    const foldedTitle = SearchText.foldSearchText(query.title);
    const exactTitle = SearchText.stripSongPunctuation(foldedTitle);
    if (!exactTitle) return undefined;
    const aliases = cachedArtistAliases(query.artist);
    if (aliases.length === 0) return undefined;
    const albumNorm = query.album ? normalize(query.album) : "";

    // Pass 1: exact normalized title + any artist alias (proportional 4% tolerance, 5s..10s).
    const exactMatch = bestMatch(
      exactIndex,
      aliases,
      exactTitle,
      query.durationMs,
      albumNorm,
      { cap: 10_000, floor: 5_000, ratio: 0.04 },
      0,
    );
    if (exactMatch !== undefined) return exactMatch;

    // Pass 2: cleaned title (stripping official/remaster/feat/bonus-track noise) + tighter 3% tolerance (4s..6s).
    const cleanedTitle = cleanSongTitle(foldedTitle);
    if (cleanedTitle) {
      const cleanedMatch = bestMatch(
        cleanIndex,
        aliases,
        cleanedTitle,
        query.durationMs,
        albumNorm,
        { cap: 6_000, floor: 4_000, ratio: 0.03 },
        1_000,
      );
      if (cleanedMatch !== undefined) return cleanedMatch;
    }

    // Pass 3: conservative trailing member/solo credit fallback requiring matching artist + album,
    // tight duration match (<= 2.5s), and a unique lossless local candidate.
    return matchSoloCreditFallback(foldedTitle, aliases, albumNorm, query.durationMs);
  };

  return { match, add };
}

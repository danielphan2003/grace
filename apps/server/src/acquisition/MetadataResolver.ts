// @effect-diagnostics globalFetch:off globalConsole:off -- Pure TypeScript metadata resolver querying public iTunes, Deezer, and MusicBrainz APIs via standard fetch and logging provider failures.

import { artworkUrlResolutionPx } from "../library/artworkQuality.ts";

export type MetadataReleaseType = "album" | "ep" | "single" | "soundtrack" | "compilation";
export type MetadataCandidateSource = "itunes" | "deezer" | "musicbrainz" | "youtube";

export interface CompilationDetectionInput {
  readonly album?: string | null | undefined;
  readonly albumArtist?: string | null | undefined;
  readonly artist?: string | null | undefined;
  readonly compilationFlag?: boolean | null | undefined;
}

export interface CompilationDetectionResult {
  readonly isCompilation: boolean;
  readonly tier: "soundtrack_exempt" | "hard" | "soft" | "none";
  readonly reason: string | null;
}

export interface MetadataCandidate {
  readonly id: string;
  readonly source: MetadataCandidateSource;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly albumArtist: string;
  readonly releaseYear?: number | undefined;
  readonly trackNumber?: number | undefined;
  readonly discNumber?: number | undefined;
  readonly durationMs?: number | undefined;
  readonly releaseType: MetadataReleaseType;
  readonly isCompilation: boolean;
  readonly isDeluxe: boolean;
  readonly artworkUrl?: string | undefined;
  readonly artworkThumbUrl?: string | undefined;
  readonly score: number;
}

export interface MetadataLookupInput {
  readonly title?: string | undefined;
  readonly artist?: string | undefined;
  readonly album?: string | undefined;
  readonly albumArtist?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly query?: string | undefined;
  readonly limit?: number | undefined;
  readonly includeMusicBrainz?: boolean | undefined;
}

export interface MetadataLookupResult {
  readonly query: string;
  readonly currentLooksLikeCompilation: boolean;
  readonly compilationReason: string | null;
  readonly candidates: ReadonlyArray<MetadataCandidate>;
}

export interface MetadataResolverOptions {
  readonly fetchImpl?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly enrichDeezerAlbums?: boolean | undefined;
}

export interface CatalogSongCandidate {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly artworkUrl?: string;
  readonly artworkThumbUrl?: string;
  readonly releaseYear?: number;
}

// Tier 0: Cast recordings and soundtracks are real albums even under "Various Artists".
const SOUNDTRACK_RE =
  /soundtrack|original .*cast|cast recording|motion picture|\bost\b|\bscore\b|from the (?:series|film|movie)|music from/iu;

// Tier 1: Always a compilation (chart, radio, and label series).
const HARD_COMPILATION_RE =
  /\b(hitzone|now (?:that'?s|thats) what|now \d+|top \d+|\d+ hits|hits \d{4}|charts?|billboard|essentials|compilation|various|ministry of sound|kidz bop|bravo|ultratop|538|promo only|dj promo|club hits|chartbusters|power hits|new pop wonders|radio \d)\b/iu;

const VARIOUS_ARTISTS_RE = /\bvarious(?:\s+artists?)?\b|^v\.?a\.?$/iu;

// Tier 2: Soft compilation words, only flagged when albumArtist is missing or differs from artist.
const SOFT_COMPILATION_RE =
  /\b(hits|greatest|the best of|best of|collection|anthems|workout|party|playlist|mixtape|summer \d{4}|wonders)\b/iu;

// Release groups sometimes pollute artist tags with site/channel names.
const JUNK_ARTIST_RE =
  /(?:www\.|t\.me\b|https?:\/\/|\.(?:com|net|org|ru|info)\b|pmedia|^various(?:\s+artists?)?$|^v\.?a\.?$)/iu;

const RELEASE_SUFFIX_RE = /\s*-\s*(?:single|ep)\s*$/iu;

const DELUXE_EDITION_RE =
  /\b(deluxe|expanded|special|anniversary|collector'?s|super deluxe|bonus|edition|version|remaster(?:ed)?)\b/iu;

const HARD_VERSION_MISMATCH_TERMS: ReadonlyArray<RegExp> = [
  /\bslowed\b/iu,
  /\bsped\s*up\b|\bspeed\s*up\b/iu,
  /\bkaraoke\b/iu,
  /\binstrumental\b/iu,
  /\bnightcore\b/iu,
  /\b8d\b/iu,
  /\btribute\b/iu,
];

const SOFT_VERSION_MISMATCH_TERMS: ReadonlyArray<RegExp> = [
  /\blive\b/iu,
  /\bremix\b/iu,
  /\bacoustic\b/iu,
  /\breverb\b/iu,
  /\ba\s*capella\b|\bacapella\b/iu,
];

const FEAT_SPLIT_RE = /\s+(?:feat\.?|ft\.?|featuring|with|x)\s+|\s*[,;&/]\s*/iu;

const USER_AGENT = "Grace/1.0 (https://grace.c-137.me)";

export const stripReleaseSuffix = (album: string): string =>
  album.replace(RELEASE_SUFFIX_RE, "").replace(/\s+/gu, " ").trim();

const normalizeWords = (value: string | null | undefined): ReadonlyArray<string> => {
  if (!value) return [];
  const cleaned = value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/\([^)]*\b(?:feat\.?|ft\.?|featuring)\b[^)]*\)/giu, " ")
    .replace(/\[[^\]]*\b(?:feat\.?|ft\.?|featuring)\b[^\]]*\]/giu, " ")
    .toLowerCase()
    .replace(/&/gu, " and ")
    .replace(/['’]/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (cleaned.length === 0) return [];
  return cleaned.split(/\s+/u).filter((w) => w.length > 0);
};

const normalizeText = (value: string | null | undefined): string => normalizeWords(value).join(" ");

const extractPrimaryArtist = (artist: string | null | undefined): string => {
  if (!artist) return "";
  const cleaned = cleanArtistString(artist);
  const first = cleaned.split(FEAT_SPLIT_RE)[0]?.trim() ?? "";
  return first.length > 0 ? first : cleaned;
};

export const cleanArtistNames = (values: ReadonlyArray<string>): ReadonlyArray<string> => {
  const out: Array<string> = [];
  const seen = new Set<string>();
  for (const raw of values) {
    for (const piece of raw.split(";")) {
      const trimmed = piece.trim();
      if (trimmed.length === 0) continue;
      if (JUNK_ARTIST_RE.test(trimmed)) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
};

export const cleanArtistString = (artist: string): string => {
  const cleaned = cleanArtistNames([artist]);
  if (cleaned.length > 0) return cleaned.join(", ");
  return artist.trim();
};

const HAN_ONLY_RE = /^[\u3400-\u9fff]+$/u;

const hanCharacterOverlap = (a: string, b: string): number => {
  if (!HAN_ONLY_RE.test(a) || !HAN_ONLY_RE.test(b)) return 0;
  if (Math.abs(a.length - b.length) > 1) return 0;
  const counts = new Map<string, number>();
  for (const ch of a) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let shared = 0;
  for (const ch of b) {
    const remaining = counts.get(ch) ?? 0;
    if (remaining > 0) {
      shared += 1;
      counts.set(ch, remaining - 1);
    }
  }
  return shared / Math.max(a.length, b.length);
};

const isSameName = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const wa = normalizeWords(a);
  const wb = normalizeWords(b);
  if (wa.length === 0 || wb.length === 0) return false;
  const setA = new Set(wa);
  const setB = new Set(wb);
  let aInB = true;
  for (const w of setA) {
    if (!setB.has(w)) {
      aInB = false;
      break;
    }
  }
  if (aInB) return true;
  if (hanCharacterOverlap(wa.join(""), wb.join("")) >= 0.6) return true;
  for (const w of setB) {
    if (!setA.has(w)) return false;
  }
  return true;
};

const isSameArtist = (a: string | null | undefined, b: string | null | undefined): boolean => {
  if (isSameName(a, b)) return true;
  const pa = extractPrimaryArtist(a);
  const pb = extractPrimaryArtist(b);
  return pa.length > 0 && pb.length > 0 && isSameName(pa, pb);
};

const isSoundtrackAlbum = (album: string | null | undefined): boolean =>
  Boolean(album && SOUNDTRACK_RE.test(album));

export const detectCompilation = (input: CompilationDetectionInput): CompilationDetectionResult => {
  const album = (input.album ?? "").trim();
  const albumArtist = (input.albumArtist ?? "").trim();
  const artist = (input.artist ?? "").trim();

  if (album.length === 0) {
    return { isCompilation: true, tier: "hard", reason: "missing_album" };
  }

  // Tier 0: Soundtrack / original cast recordings are never flagged as compilations.
  if (SOUNDTRACK_RE.test(album)) {
    return { isCompilation: false, tier: "soundtrack_exempt", reason: null };
  }

  // Tier 1: Hard compilations (always compilation).
  if (input.compilationFlag === true) {
    return { isCompilation: true, tier: "hard", reason: "compilation_flag" };
  }
  if (HARD_COMPILATION_RE.test(album)) {
    return { isCompilation: true, tier: "hard", reason: "compilation_series" };
  }
  if (albumArtist.length > 0 && VARIOUS_ARTISTS_RE.test(albumArtist)) {
    return { isCompilation: true, tier: "hard", reason: "various_artists" };
  }

  // Tier 2: Soft compilation words only apply when albumArtist is missing or differs from artist.
  const isOwnArtistAlbum =
    artist.length > 0 && albumArtist.length > 0 && isSameArtist(albumArtist, artist);
  if (SOFT_COMPILATION_RE.test(album) && !isOwnArtistAlbum) {
    return { isCompilation: true, tier: "soft", reason: "soft_compilation_mismatch" };
  }

  return { isCompilation: false, tier: "none", reason: null };
};

const safeHttpsUrl = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
};

const upgradeItunesArtworkUrl = (rawUrl: string | undefined, size: number): string | undefined => {
  if (!rawUrl) return undefined;
  return rawUrl.replace(/\/\d+x\d+bb\./u, `/${size}x${size}bb.`);
};

const upgradeDeezerArtworkUrl = (rawUrl: string | undefined, size: number): string | undefined => {
  if (!rawUrl) return undefined;
  return rawUrl.replace(/\/\d+x\d+-/u, `/${size}x${size}-`);
};

const parseYear = (raw: unknown): number | undefined => {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1900 && raw <= 2100) {
    return raw;
  }
  if (typeof raw !== "string" || raw.length < 4) return undefined;
  const parsed = Number.parseInt(raw.slice(0, 4), 10);
  return Number.isInteger(parsed) && parsed >= 1900 && parsed <= 2100 ? parsed : undefined;
};

const hasUnrequestedModifier = (
  candidateText: string,
  referenceText: string,
  patterns: ReadonlyArray<RegExp>,
): boolean => {
  for (const re of patterns) {
    if (re.test(candidateText) && !re.test(referenceText)) {
      return true;
    }
  }
  return false;
};

const inferReleaseType = (params: {
  readonly rawAlbum: string;
  readonly isCompilation: boolean;
  readonly trackCount?: number | undefined;
  readonly explicitType?: string | undefined;
}): MetadataReleaseType => {
  if (isSoundtrackAlbum(params.rawAlbum)) return "soundtrack";
  if (params.isCompilation) return "compilation";
  const explicit = params.explicitType?.toLowerCase();
  if (explicit === "ep") return "ep";
  if (explicit === "single") return "single";
  if (explicit === "album") return "album";
  if (/\s*-\s*ep\s*$/iu.test(params.rawAlbum)) return "ep";
  if (/\s*-\s*single\s*$/iu.test(params.rawAlbum)) return "single";
  if (params.trackCount !== undefined && params.trackCount > 0 && params.trackCount <= 3) {
    return "single";
  }
  return "album";
};

const KANA_RE = /[\u3040-\u30ff\u31f0-\u31ff]/u;
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff]/u;
const HAN_RE = /[\u4e00-\u9fff]/u;
const NON_LATIN_RE = /[^\u0000-\u024f]/u;

export const inferItunesCountries = (text: string): ReadonlyArray<string | undefined> => {
  const countries: Array<string | undefined> = [undefined];
  const hasKana = KANA_RE.test(text);
  const hasHangul = HANGUL_RE.test(text);
  const hasHan = HAN_RE.test(text);
  if (hasKana) {
    countries.push("JP");
  }
  if (hasHangul) {
    countries.push("KR");
  }
  if (hasHan) {
    countries.push("TW");
    if (!hasKana) {
      countries.push("JP");
    }
  }
  return countries;
};

const computeCandidateScore = (
  candidate: Omit<MetadataCandidate, "score">,
  input: {
    readonly title: string;
    readonly artist: string;
    readonly query: string;
    readonly album?: string | undefined;
    readonly customQuery?: string | undefined;
    readonly hintTitle?: string | undefined;
    readonly hintArtist?: string | undefined;
    readonly providerRank?: number | undefined;
    readonly hasNonLatinQuery?: boolean | undefined;
    readonly durationMs?: number | undefined;
  },
): { readonly skip: boolean; readonly score: number } => {
  const referenceText = `${input.title} ${input.query}`.trim();
  const candidateText = `${candidate.title} ${candidate.album}`;

  if (hasUnrequestedModifier(candidateText, referenceText, HARD_VERSION_MISMATCH_TERMS)) {
    return { skip: true, score: -10_000 };
  }

  let score = 0;

  if (hasUnrequestedModifier(candidateText, referenceText, SOFT_VERSION_MISMATCH_TERMS)) {
    score -= 350;
  }

  if (candidate.isCompilation) {
    score -= 1_200;
  }

  // Title & artist relevance
  const normQueryTitle = normalizeText(input.title);
  const normCandTitle = normalizeText(candidate.title);
  if (normQueryTitle.length > 0 && normCandTitle.length > 0) {
    if (normCandTitle === normQueryTitle) {
      score += 220;
    } else if (isSameName(candidate.title, input.title)) {
      const hanOverlap = hanCharacterOverlap(
        normalizeWords(candidate.title).join(""),
        normalizeWords(input.title).join(""),
      );
      score += hanOverlap >= 0.6 ? 220 : 170;
    } else if (normCandTitle.includes(normQueryTitle) || normQueryTitle.includes(normCandTitle)) {
      score += 90;
    } else {
      score -= 180;
    }
  }

  const normQueryArtist = normalizeText(extractPrimaryArtist(input.artist));
  const normCandArtist = normalizeText(extractPrimaryArtist(candidate.artist));
  const normCandAlbumArtist = normalizeText(extractPrimaryArtist(candidate.albumArtist));
  if (normQueryArtist.length > 0) {
    if (
      isSameArtist(candidate.artist, input.artist) ||
      isSameArtist(candidate.albumArtist, input.artist)
    ) {
      score += 200;
    } else if (
      (normCandArtist.length > 0 &&
        (normCandArtist.includes(normQueryArtist) || normQueryArtist.includes(normCandArtist))) ||
      (normCandAlbumArtist.length > 0 &&
        (normCandAlbumArtist.includes(normQueryArtist) ||
          normQueryArtist.includes(normCandAlbumArtist)))
    ) {
      score += 110;
    } else {
      score -= 220;
    }
  }

  if (input.album && input.album.trim().length > 0 && candidate.album.trim().length > 0) {
    const queryAlbum = normalizeText(input.album);
    const candidateAlbum = normalizeText(candidate.album);
    if (queryAlbum === candidateAlbum) {
      score += 40;
    } else {
      const hanOverlap = hanCharacterOverlap(
        normalizeWords(candidate.album).join(""),
        normalizeWords(input.album).join(""),
      );
      if (isSameName(candidate.album, input.album) || hanOverlap >= 0.45) {
        score += 25;
      }
    }
  }

  // Custom query relevance: score candidates against user-entered query tokens
  // and preserve positive-only soft hints for the track's own artist/title.
  const customQuery = input.customQuery?.trim() ?? "";
  if (customQuery.length > 0) {
    const normCustom = normalizeText(customQuery);
    const normCandCombined = normalizeText(
      `${candidate.artist} ${candidate.title} ${candidate.album}`,
    );
    const normCandArtistTitle = normalizeText(`${candidate.artist} ${candidate.title}`);
    if (normCustom.length > 0) {
      if (normCandTitle === normCustom) {
        score += 180;
      } else if (
        normCandArtistTitle.includes(normCustom) ||
        normCustom.includes(normCandArtistTitle)
      ) {
        score += 140;
      } else {
        const queryTokens = normCustom.split(" ").filter((token) => token.length > 0);
        if (queryTokens.length > 0) {
          let matched = 0;
          for (const token of queryTokens) {
            if (normCandCombined.includes(token)) matched += 1;
          }
          if (matched === 0) {
            score -= 180;
          } else {
            score += Math.round((140 * matched) / queryTokens.length);
          }
        }
      }
    }
    if (
      input.hintArtist &&
      input.hintArtist.length > 0 &&
      (isSameArtist(candidate.artist, input.hintArtist) ||
        isSameArtist(candidate.albumArtist, input.hintArtist))
    ) {
      score += 130;
    }
    if (
      input.hintTitle &&
      input.hintTitle.length > 0 &&
      (normCandTitle === normalizeText(input.hintTitle) ||
        isSameName(candidate.title, input.hintTitle))
    ) {
      score += 70;
    }
  }

  // Cross-script queries (e.g. Japanese/Korean/Chinese track matched to romanized artist on Deezer)
  // benefit from trusting top provider-ranked hits so they aren't buried by unrelated US albums.
  if (input.hasNonLatinQuery && input.providerRank !== undefined && input.providerRank < 5) {
    const rankBoost =
      input.providerRank === 0
        ? 95
        : input.providerRank === 1
          ? 65
          : input.providerRank === 2
            ? 40
            : 20;
    score += rankBoost;
  }

  // Canonical albumArtist consistency (prefer releases credited to the song's artist, except soundtracks)
  if (
    candidate.releaseType !== "soundtrack" &&
    input.artist.length > 0 &&
    !isSameArtist(candidate.albumArtist, input.artist)
  ) {
    score -= 120;
  }

  // Duration closeness
  if (
    input.durationMs !== undefined &&
    input.durationMs > 0 &&
    candidate.durationMs !== undefined &&
    candidate.durationMs > 0
  ) {
    const diffSec = Math.abs(candidate.durationMs - input.durationMs) / 1000;
    if (diffSec <= 4) score += 90;
    else if (diffSec <= 10) score += 55;
    else if (diffSec <= 20) score += 20;
    else if (diffSec > 45) score -= 120;
    else if (diffSec > 25) score -= 50;
  }

  // Release hierarchy: studio Album / EP / Soundtrack > Single > Compilation
  switch (candidate.releaseType) {
    case "album":
      score += 180;
      break;
    case "ep":
      score += 165;
      break;
    case "soundtrack":
      score += 160;
      break;
    case "single":
      score += 75;
      break;
    case "compilation":
      score -= 500;
      break;
  }

  // Penalize albums that are just the track title when releaseType wasn't marked single
  if (
    candidate.releaseType === "album" &&
    normalizeText(candidate.album) === normalizeText(candidate.title)
  ) {
    score -= 20;
  }

  // Plain edition beats deluxe / expanded / anniversary / remastered
  if (candidate.isDeluxe) {
    score -= 45;
  } else {
    score += 25;
  }

  // Earlier release year wins tiebreaks (bounded contribution so it never overrides relevance)
  if (candidate.releaseYear !== undefined) {
    score += 20;
    // Small tiebreak so original releases beat later reissues without letting
    // unrelated decades-old albums outrank current exact matches.
    score += Math.max(0, Math.min(25, Math.round((2030 - candidate.releaseYear) * 0.4)));
  }

  // Official artwork bonus, preferring providers that can supply a genuinely high-res source.
  if (candidate.artworkUrl !== undefined) {
    score += 35;
    const artworkPx = artworkUrlResolutionPx(candidate.artworkUrl);
    if (artworkPx >= 2000) score += 30;
    else if (artworkPx >= 1000) score += 10;
  }

  // Slight preference for iTunes/Deezer over MusicBrainz (MB lacks direct official artwork here)
  if (candidate.source === "itunes") score += 12;
  else if (candidate.source === "deezer") score += 8;

  return { skip: false, score };
};

interface RawItunesItem {
  readonly trackId?: unknown;
  readonly trackName?: unknown;
  readonly artistName?: unknown;
  readonly collectionName?: unknown;
  readonly collectionArtistName?: unknown;
  readonly collectionType?: unknown;
  readonly trackCount?: unknown;
  readonly trackNumber?: unknown;
  readonly discNumber?: unknown;
  readonly trackTimeMillis?: unknown;
  readonly releaseDate?: unknown;
  readonly artworkUrl100?: unknown;
  readonly artworkUrl60?: unknown;
}

interface ParsedItunesItem {
  readonly trackId: number | string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly albumArtist: string;
  readonly releaseType: MetadataReleaseType;
  readonly isCompilation: boolean;
  readonly isDeluxe: boolean;
  readonly durationMs: number | undefined;
  readonly trackNumber: number | undefined;
  readonly discNumber: number | undefined;
  readonly releaseYear: number | undefined;
  readonly artworkUrl: string | undefined;
  readonly artworkThumbUrl: string | undefined;
}

const parseItunesItem = (
  item: RawItunesItem,
  options: {
    readonly defaultAlbum: string;
    readonly albumFallback: "title" | "Single";
    readonly thumbSize: number;
    readonly defaultDurationMs: number | undefined;
    readonly keepRawAlbumArtist: boolean;
  },
): ParsedItunesItem | null => {
  const trackId = item.trackId;
  const title = typeof item.trackName === "string" ? item.trackName.trim() : "";
  const rawArtist = typeof item.artistName === "string" ? item.artistName.trim() : "";
  if ((typeof trackId !== "number" && typeof trackId !== "string") || !title || !rawArtist) {
    return null;
  }
  const artist = cleanArtistString(rawArtist);
  const rawAlbum =
    typeof item.collectionName === "string" && item.collectionName.trim().length > 0
      ? item.collectionName.trim()
      : options.defaultAlbum;
  const rawAlbumArtist =
    typeof item.collectionArtistName === "string" && item.collectionArtistName.trim().length > 0
      ? item.collectionArtistName.trim()
      : artist;
  const albumArtist = options.keepRawAlbumArtist
    ? rawAlbumArtist
    : VARIOUS_ARTISTS_RE.test(rawAlbumArtist)
      ? rawAlbumArtist
      : cleanArtistString(rawAlbumArtist);
  const compilationFlag =
    typeof item.collectionType === "string" && item.collectionType.toLowerCase() === "compilation";
  const detection = detectCompilation({
    album: rawAlbum,
    albumArtist: rawAlbumArtist,
    artist,
    compilationFlag,
  });
  const trackCount =
    typeof item.trackCount === "number" && Number.isFinite(item.trackCount)
      ? Math.round(item.trackCount)
      : undefined;
  const releaseType = inferReleaseType({
    rawAlbum,
    isCompilation: detection.isCompilation,
    trackCount,
  });
  const album =
    stripReleaseSuffix(rawAlbum) || (options.albumFallback === "title" ? title : "Single");
  const rawArtwork = safeHttpsUrl(item.artworkUrl100) ?? safeHttpsUrl(item.artworkUrl60);
  const artworkUrl = upgradeItunesArtworkUrl(rawArtwork, 3000);
  const artworkThumbUrl = upgradeItunesArtworkUrl(rawArtwork, options.thumbSize);
  const durationMs =
    typeof item.trackTimeMillis === "number" && Number.isFinite(item.trackTimeMillis)
      ? Math.max(0, Math.round(item.trackTimeMillis))
      : options.defaultDurationMs;
  const trackNumber =
    typeof item.trackNumber === "number" &&
    Number.isInteger(item.trackNumber) &&
    item.trackNumber > 0
      ? item.trackNumber
      : undefined;
  const discNumber =
    typeof item.discNumber === "number" && Number.isInteger(item.discNumber) && item.discNumber > 0
      ? item.discNumber
      : undefined;
  const releaseYear = parseYear(item.releaseDate);
  return {
    trackId,
    title,
    artist,
    album,
    albumArtist,
    releaseType,
    isCompilation: detection.isCompilation,
    isDeluxe: DELUXE_EDITION_RE.test(rawAlbum),
    durationMs,
    trackNumber,
    discNumber,
    releaseYear,
    artworkUrl,
    artworkThumbUrl,
  };
};

const queryItunesCandidates = async (
  term: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  limit = 50,
  country?: string,
): Promise<ReadonlyArray<Omit<MetadataCandidate, "score">>> => {
  const endpoint = new URL("https://itunes.apple.com/search");
  endpoint.searchParams.set("media", "music");
  endpoint.searchParams.set("entity", "song");
  endpoint.searchParams.set("limit", String(limit));
  endpoint.searchParams.set("term", term);
  if (country) {
    endpoint.searchParams.set("country", country);
  }

  const response = await fetchImpl(endpoint, {
    headers: { accept: "application/json", "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });
  if (!response.ok) return [];
  const payload = (await response.json()) as { results?: ReadonlyArray<RawItunesItem> };
  const out: Array<Omit<MetadataCandidate, "score">> = [];

  for (const item of payload.results ?? []) {
    const parsed = parseItunesItem(item, {
      defaultAlbum: "",
      albumFallback: "title",
      thumbSize: 240,
      defaultDurationMs: undefined,
      keepRawAlbumArtist: false,
    });
    if (parsed === null) continue;
    out.push({
      id: `itunes:${String(parsed.trackId)}`,
      source: "itunes",
      title: parsed.title,
      artist: parsed.artist,
      album: parsed.album,
      albumArtist: parsed.albumArtist,
      ...(parsed.releaseYear !== undefined ? { releaseYear: parsed.releaseYear } : {}),
      ...(parsed.trackNumber !== undefined ? { trackNumber: parsed.trackNumber } : {}),
      ...(parsed.discNumber !== undefined ? { discNumber: parsed.discNumber } : {}),
      ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
      releaseType: parsed.releaseType,
      isCompilation: parsed.isCompilation,
      isDeluxe: parsed.isDeluxe,
      ...(parsed.artworkUrl !== undefined ? { artworkUrl: parsed.artworkUrl } : {}),
      ...(parsed.artworkThumbUrl !== undefined ? { artworkThumbUrl: parsed.artworkThumbUrl } : {}),
    });
  }

  return out;
};

interface RawDeezerTrack {
  readonly id?: unknown;
  readonly title?: unknown;
  readonly duration?: unknown;
  readonly track_position?: unknown;
  readonly disk_number?: unknown;
  readonly artist?: { readonly name?: unknown } | null;
  readonly album?: {
    readonly id?: unknown;
    readonly title?: unknown;
    readonly cover_xl?: unknown;
    readonly cover_big?: unknown;
    readonly cover_medium?: unknown;
    readonly record_type?: unknown;
    readonly release_date?: unknown;
  } | null;
}

interface DeezerAlbumDetail {
  readonly releaseYear?: number | undefined;
  readonly recordType?: string | undefined;
  readonly nbTracks?: number | undefined;
}

const fetchDeezerAlbumDetail = async (
  albumId: number,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<DeezerAlbumDetail | null> => {
  try {
    const response = await fetchImpl(`https://api.deezer.com/album/${albumId}`, {
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(Math.min(timeoutMs, 3_000)),
      redirect: "error",
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as {
      release_date?: unknown;
      record_type?: unknown;
      nb_tracks?: unknown;
    };
    return {
      releaseYear: parseYear(payload.release_date),
      recordType: typeof payload.record_type === "string" ? payload.record_type : undefined,
      nbTracks:
        typeof payload.nb_tracks === "number" && Number.isFinite(payload.nb_tracks)
          ? Math.round(payload.nb_tracks)
          : undefined,
    };
  } catch {
    return null;
  }
};

const queryDeezerCandidates = async (
  params: {
    readonly title: string;
    readonly artist: string;
    readonly query: string;
  },
  fetchImpl: typeof fetch,
  timeoutMs: number,
  enrichAlbums: boolean,
): Promise<ReadonlyArray<Omit<MetadataCandidate, "score">>> => {
  const buildSearchUrl = (q: string): URL => {
    const endpoint = new URL("https://api.deezer.com/search");
    endpoint.searchParams.set("limit", "25");
    endpoint.searchParams.set("q", q);
    return endpoint;
  };

  const primaryQuery =
    params.artist.length > 0 && params.title.length > 0
      ? `artist:"${params.artist.replaceAll('"', "")}" track:"${params.title.replaceAll('"', "")}"`
      : params.query;

  const fetchTrackList = async (q: string): Promise<ReadonlyArray<RawDeezerTrack>> => {
    const response = await fetchImpl(buildSearchUrl(q), {
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (!response.ok) return [];
    const payload = (await response.json()) as { data?: ReadonlyArray<RawDeezerTrack> };
    return Array.isArray(payload.data) ? payload.data : [];
  };

  let hits = await fetchTrackList(primaryQuery);
  if (hits.length === 0 && primaryQuery !== params.query && params.query.length > 0) {
    hits = await fetchTrackList(params.query);
  }

  // Enrich top unique non-compilation album IDs with release_date and record_type.
  const albumDetails = new Map<number, DeezerAlbumDetail>();
  if (enrichAlbums && hits.length > 0) {
    const albumIds: Array<number> = [];
    for (const hit of hits) {
      const albumId = hit.album?.id;
      const albumTitle = typeof hit.album?.title === "string" ? hit.album.title : "";
      const artistName = typeof hit.artist?.name === "string" ? hit.artist.name : "";
      if (
        typeof albumId === "number" &&
        Number.isInteger(albumId) &&
        !albumIds.includes(albumId) &&
        !detectCompilation({ album: albumTitle, albumArtist: artistName, artist: artistName })
          .isCompilation
      ) {
        albumIds.push(albumId);
        if (albumIds.length >= 4) break;
      }
    }
    const details = await Promise.all(
      albumIds.map(
        async (id) => [id, await fetchDeezerAlbumDetail(id, fetchImpl, timeoutMs)] as const,
      ),
    );
    for (const [id, detail] of details) {
      if (detail !== null) albumDetails.set(id, detail);
    }
  }

  const out: Array<Omit<MetadataCandidate, "score">> = [];
  for (const hit of hits) {
    const id = hit.id;
    const title = typeof hit.title === "string" ? hit.title.trim() : "";
    const rawArtist = typeof hit.artist?.name === "string" ? hit.artist.name.trim() : "";
    if ((typeof id !== "number" && typeof id !== "string") || !title || !rawArtist) {
      continue;
    }
    const artist = cleanArtistString(rawArtist);
    const rawAlbum = typeof hit.album?.title === "string" ? hit.album.title.trim() : "";
    const albumId = typeof hit.album?.id === "number" ? hit.album.id : undefined;
    const detail = albumId !== undefined ? albumDetails.get(albumId) : undefined;
    const recordType = (
      detail?.recordType ??
      (typeof hit.album?.record_type === "string" ? hit.album.record_type : undefined)
    )?.toLowerCase();
    const compilationFlag = recordType === "compile" || recordType === "compilation";

    const detection = detectCompilation({
      album: rawAlbum,
      albumArtist: artist,
      artist,
      compilationFlag,
    });

    const releaseType = inferReleaseType({
      rawAlbum,
      isCompilation: detection.isCompilation,
      trackCount: detail?.nbTracks,
      explicitType: recordType === "compile" ? "compilation" : recordType,
    });
    const album = stripReleaseSuffix(rawAlbum) || title;
    const rawCover = safeHttpsUrl(hit.album?.cover_xl) ?? safeHttpsUrl(hit.album?.cover_big);
    const artworkUrl = upgradeDeezerArtworkUrl(rawCover, 1000);
    const artworkThumbUrl =
      safeHttpsUrl(hit.album?.cover_medium) ?? upgradeDeezerArtworkUrl(rawCover, 250);
    const durationMs =
      typeof hit.duration === "number" && Number.isFinite(hit.duration) && hit.duration > 0
        ? Math.round(hit.duration * 1000)
        : undefined;
    const trackNumber =
      typeof hit.track_position === "number" &&
      Number.isInteger(hit.track_position) &&
      hit.track_position > 0
        ? hit.track_position
        : undefined;
    const discNumber =
      typeof hit.disk_number === "number" &&
      Number.isInteger(hit.disk_number) &&
      hit.disk_number > 0
        ? hit.disk_number
        : undefined;
    const releaseYear = detail?.releaseYear ?? parseYear(hit.album?.release_date);

    out.push({
      id: `deezer:${String(id)}`,
      source: "deezer",
      title,
      artist,
      album,
      albumArtist: artist,
      ...(releaseYear !== undefined ? { releaseYear } : {}),
      ...(trackNumber !== undefined ? { trackNumber } : {}),
      ...(discNumber !== undefined ? { discNumber } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      releaseType,
      isCompilation: detection.isCompilation,
      isDeluxe: DELUXE_EDITION_RE.test(rawAlbum),
      ...(artworkUrl !== undefined ? { artworkUrl } : {}),
      ...(artworkThumbUrl !== undefined ? { artworkThumbUrl } : {}),
    });
  }
  return out;
};

interface RawMusicBrainzRecording {
  readonly id?: unknown;
  readonly title?: unknown;
  readonly length?: unknown;
  readonly "artist-credit"?: ReadonlyArray<{
    readonly name?: unknown;
    readonly artist?: { readonly name?: unknown } | null;
  }>;
  readonly releases?: ReadonlyArray<{
    readonly id?: unknown;
    readonly title?: unknown;
    readonly date?: unknown;
    readonly "track-count"?: unknown;
    readonly "release-group"?: {
      readonly id?: unknown;
      readonly "primary-type"?: unknown;
      readonly "secondary-types"?: ReadonlyArray<unknown>;
    } | null;
  }>;
}

const queryMusicBrainzCandidates = async (
  params: {
    readonly title: string;
    readonly artist: string;
    readonly query: string;
  },
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<ReadonlyArray<Omit<MetadataCandidate, "score">>> => {
  const mbQuery =
    params.artist.length > 0 && params.title.length > 0
      ? `recording:"${params.title.replaceAll('"', "")}" AND artist:"${params.artist.replaceAll('"', "")}"`
      : params.query;
  if (mbQuery.length === 0) return [];

  const endpoint = new URL("https://musicbrainz.org/ws/2/recording/");
  endpoint.searchParams.set("query", mbQuery);
  endpoint.searchParams.set("fmt", "json");
  endpoint.searchParams.set("limit", "10");

  const response = await fetchImpl(endpoint, {
    headers: { accept: "application/json", "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(Math.min(timeoutMs, 4_500)),
    redirect: "error",
  });
  if (!response.ok) return [];
  const payload = (await response.json()) as {
    recordings?: ReadonlyArray<RawMusicBrainzRecording>;
  };

  const out: Array<Omit<MetadataCandidate, "score">> = [];
  for (const rec of payload.recordings ?? []) {
    const recId = typeof rec.id === "string" ? rec.id : "";
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const artistNames = (rec["artist-credit"] ?? [])
      .map((credit) =>
        typeof credit.name === "string"
          ? credit.name
          : typeof credit.artist?.name === "string"
            ? credit.artist.name
            : "",
      )
      .filter((name) => name.length > 0);
    const artist = cleanArtistString(artistNames.join(", "));
    if (!recId || !title || !artist) continue;

    const durationMs =
      typeof rec.length === "number" && Number.isFinite(rec.length) && rec.length > 0
        ? Math.round(rec.length)
        : undefined;

    for (const rel of rec.releases ?? []) {
      const relId = typeof rel.id === "string" ? rel.id : "";
      const rawAlbum = typeof rel.title === "string" ? rel.title.trim() : "";
      if (!relId || !rawAlbum) continue;
      const rg = rel["release-group"];
      const primaryType = typeof rg?.["primary-type"] === "string" ? rg["primary-type"] : undefined;
      const secondaryTypes = Array.isArray(rg?.["secondary-types"])
        ? rg["secondary-types"].filter((t): t is string => typeof t === "string")
        : [];
      const secondaryLower = secondaryTypes.map((t) => t.toLowerCase());
      const hasSoundtrackType = secondaryLower.includes("soundtrack");
      const compilationFlag = !hasSoundtrackType && secondaryLower.includes("compilation");

      const detection = detectCompilation({
        album: rawAlbum,
        albumArtist: artist,
        artist,
        compilationFlag,
      });
      const releaseType = hasSoundtrackType
        ? "soundtrack"
        : inferReleaseType({
            rawAlbum,
            isCompilation: detection.isCompilation,
            trackCount: typeof rel["track-count"] === "number" ? rel["track-count"] : undefined,
            explicitType: primaryType,
          });
      const releaseYear = parseYear(rel.date);

      out.push({
        id: `musicbrainz:${recId}:${relId}`,
        source: "musicbrainz",
        title,
        artist,
        album: stripReleaseSuffix(rawAlbum) || title,
        albumArtist: artist,
        ...(releaseYear !== undefined ? { releaseYear } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        releaseType,
        isCompilation: !hasSoundtrackType && detection.isCompilation,
        isDeluxe: DELUXE_EDITION_RE.test(rawAlbum),
      });
    }
  }
  return out;
};

const deduplicateCandidates = (
  scored: ReadonlyArray<MetadataCandidate>,
): ReadonlyArray<MetadataCandidate> => {
  const bestByKey = new Map<string, MetadataCandidate>();
  const alternateArtCountByBase = new Map<string, number>();
  for (const candidate of scored) {
    const key = [
      normalizeText(extractPrimaryArtist(candidate.albumArtist || candidate.artist)),
      normalizeText(candidate.album),
      normalizeText(candidate.title),
    ].join("::");
    const existing = bestByKey.get(key);
    if (existing === undefined) {
      bestByKey.set(key, candidate);
      continue;
    }
    // Preserve up to 2 alternate cover-art variants when the same source returns
    // distinct releases with different artwork for the same artist/album/title
    // (for example, re-uploads where one distributor cover is blurry/upscaled).
    if (
      existing.source === candidate.source &&
      existing.artworkUrl !== undefined &&
      candidate.artworkUrl !== undefined &&
      existing.artworkUrl !== candidate.artworkUrl
    ) {
      const artKey = `${key}::art::${candidate.artworkUrl}`;
      const existingArt = bestByKey.get(artKey);
      if (existingArt !== undefined) {
        if (candidate.score > existingArt.score) {
          bestByKey.set(artKey, candidate);
        }
        continue;
      }
      const altCount = alternateArtCountByBase.get(key) ?? 0;
      if (altCount < 2) {
        alternateArtCountByBase.set(key, altCount + 1);
        bestByKey.set(artKey, candidate);
        continue;
      }
    }
    const existingBetter =
      existing.score > candidate.score ||
      (existing.score === candidate.score &&
        ((existing.artworkUrl !== undefined && candidate.artworkUrl === undefined) ||
          (existing.releaseYear ?? 9999) < (candidate.releaseYear ?? 9999)));
    if (!existingBetter) {
      // Merge earliest releaseYear if the loser had an earlier valid year.
      const mergedYear =
        candidate.releaseYear !== undefined && existing.releaseYear !== undefined
          ? Math.min(candidate.releaseYear, existing.releaseYear)
          : (candidate.releaseYear ?? existing.releaseYear);
      bestByKey.set(key, {
        ...candidate,
        ...(mergedYear !== undefined ? { releaseYear: mergedYear } : {}),
        ...(candidate.artworkUrl === undefined && existing.artworkUrl !== undefined
          ? { artworkUrl: existing.artworkUrl, artworkThumbUrl: existing.artworkThumbUrl }
          : {}),
      });
    } else if (existing.artworkUrl === undefined && candidate.artworkUrl !== undefined) {
      bestByKey.set(key, {
        ...existing,
        artworkUrl: candidate.artworkUrl,
        artworkThumbUrl: candidate.artworkThumbUrl,
      });
    } else if (
      candidate.releaseYear !== undefined &&
      (existing.releaseYear === undefined || candidate.releaseYear < existing.releaseYear)
    ) {
      bestByKey.set(key, {
        ...existing,
        releaseYear: candidate.releaseYear,
      });
    }
  }
  return [...bestByKey.values()];
};

const releaseTypeRank = (type: MetadataReleaseType): number => {
  switch (type) {
    case "album":
      return 0;
    case "ep":
      return 1;
    case "soundtrack":
      return 1;
    case "single":
      return 2;
    case "compilation":
      return 3;
  }
};

const compareCandidates = (a: MetadataCandidate, b: MetadataCandidate): number => {
  if (a.isCompilation !== b.isCompilation) return a.isCompilation ? 1 : -1;
  if (Math.abs(b.score - a.score) >= 35) return b.score - a.score;
  const typeDiff = releaseTypeRank(a.releaseType) - releaseTypeRank(b.releaseType);
  if (typeDiff !== 0) return typeDiff;
  if (a.isDeluxe !== b.isDeluxe) return a.isDeluxe ? 1 : -1;
  const yearA = a.releaseYear ?? 9999;
  const yearB = b.releaseYear ?? 9999;
  if (yearA !== yearB) return yearA - yearB;
  if (b.score !== a.score) return b.score - a.score;
  if ((a.artworkUrl !== undefined) !== (b.artworkUrl !== undefined)) {
    return a.artworkUrl !== undefined ? -1 : 1;
  }
  return a.album.localeCompare(b.album);
};

export const resolveMetadataCandidates = async (
  input: MetadataLookupInput,
  options: MetadataResolverOptions = {},
): Promise<MetadataLookupResult> => {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const enrichDeezerAlbums = options.enrichDeezerAlbums ?? true;

  const cleanTitle = (input.title ?? "").trim();
  const cleanArtist = cleanArtistString(input.artist ?? "");
  const primaryArtist = extractPrimaryArtist(cleanArtist);
  const customQuery = (input.query ?? "").trim();
  const effectiveQuery =
    customQuery.length > 0 ? customQuery : [primaryArtist, cleanTitle].filter(Boolean).join(" ");

  const currentDetection = detectCompilation({
    album: input.album,
    albumArtist: input.albumArtist ?? cleanArtist,
    artist: cleanArtist,
  });

  if (effectiveQuery.length === 0) {
    return {
      query: "",
      currentLooksLikeCompilation: currentDetection.isCompilation,
      compilationReason: currentDetection.reason,
      candidates: [],
    };
  }

  const scriptProbe = `${effectiveQuery} ${cleanArtist} ${cleanTitle}`;
  const itunesCountries = inferItunesCountries(scriptProbe);
  const hasNonLatinQuery = NON_LATIN_RE.test(scriptProbe);

  const [itunesGroups, deezerRaw] = await Promise.all([
    Promise.all(
      itunesCountries.map((country) =>
        queryItunesCandidates(effectiveQuery, fetchImpl, timeoutMs, 50, country).catch(
          (error: unknown) => {
            console.warn(
              `grace-acquisition: iTunes metadata lookup failed${country ? ` (${country})` : ""}: ${error instanceof Error ? error.message : "Unknown error"}`,
            );
            return [] as ReadonlyArray<Omit<MetadataCandidate, "score">>;
          },
        ),
      ),
    ),
    queryDeezerCandidates(
      {
        title: customQuery.length > 0 ? "" : cleanTitle,
        artist: customQuery.length > 0 ? "" : primaryArtist,
        query: effectiveQuery,
      },
      fetchImpl,
      timeoutMs,
      enrichDeezerAlbums,
    ).catch((error: unknown) => {
      console.warn(
        `grace-acquisition: Deezer metadata lookup failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
      return [];
    }),
  ]);

  type RankedRawCandidate = {
    readonly raw: Omit<MetadataCandidate, "score">;
    readonly providerRank: number;
  };
  const combined: Array<RankedRawCandidate> = [];
  // Prefer regional storefront groups before default US so native-script hits get top providerRank.
  const orderedItunesGroups =
    itunesGroups.length > 1 ? [...itunesGroups.slice(1), itunesGroups[0]!] : itunesGroups;
  for (const group of orderedItunesGroups) {
    for (let i = 0; i < group.length; i += 1) {
      combined.push({ raw: group[i]!, providerRank: i });
    }
  }
  for (let i = 0; i < deezerRaw.length; i += 1) {
    combined.push({ raw: deezerRaw[i]!, providerRank: i });
  }

  const nonCompCount = combined.filter((entry) => !entry.raw.isCompilation).length;
  const shouldQueryMb =
    input.includeMusicBrainz === true || (input.includeMusicBrainz !== false && nonCompCount < 2);

  if (shouldQueryMb) {
    const mbRaw = await queryMusicBrainzCandidates(
      {
        title: customQuery.length > 0 ? "" : cleanTitle,
        artist: customQuery.length > 0 ? "" : primaryArtist,
        query: effectiveQuery,
      },
      fetchImpl,
      timeoutMs,
    ).catch((error: unknown) => {
      console.warn(
        `grace-acquisition: MusicBrainz metadata lookup failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      );
      return [];
    });
    for (let i = 0; i < mbRaw.length; i += 1) {
      combined.push({ raw: mbRaw[i]!, providerRank: i });
    }
  }

  const scored: Array<MetadataCandidate> = [];
  for (const { raw, providerRank } of combined) {
    if (raw.isCompilation) continue;
    const { skip, score } = computeCandidateScore(raw, {
      title: customQuery.length > 0 ? "" : cleanTitle,
      artist: customQuery.length > 0 ? "" : cleanArtist,
      query: effectiveQuery,
      ...(customQuery.length > 0 ? {} : { album: input.album }),
      ...(customQuery.length > 0
        ? { customQuery, hintTitle: cleanTitle, hintArtist: cleanArtist }
        : {}),
      providerRank,
      hasNonLatinQuery,
      durationMs: input.durationMs,
    });
    if (skip) continue;
    scored.push({ ...raw, score });
  }

  const deduped = deduplicateCandidates(scored);
  const ranked = [...deduped].sort(compareCandidates);
  const maxLimit = Math.max(1, Math.min(input.limit ?? 12, 25));

  return {
    query: effectiveQuery,
    currentLooksLikeCompilation: currentDetection.isCompilation,
    compilationReason: currentDetection.reason,
    candidates: ranked.slice(0, maxLimit),
  };
};

/**
 * Filter and rank iTunes song search items for catalog discovery so chart/radio
 * compilations are replaced by canonical artist releases whenever available.
 */
export const rankItunesCatalogResults = (
  items: ReadonlyArray<Record<string, unknown>>,
  query: string,
  limit = 8,
): ReadonlyArray<CatalogSongCandidate> => {
  interface GroupedEntry {
    readonly song: CatalogSongCandidate;
    readonly candidate: MetadataCandidate;
  }

  const groups = new Map<string, Array<GroupedEntry>>();
  const groupOrder: Array<string> = [];

  for (const item of items) {
    const parsed = parseItunesItem(item, {
      defaultAlbum: "Single",
      albumFallback: "Single",
      thumbSize: 120,
      defaultDurationMs: 0,
      keepRawAlbumArtist: true,
    });
    if (parsed === null) continue;
    const durationMs = parsed.durationMs ?? 0;
    const candidateBase: Omit<MetadataCandidate, "score"> = {
      id: `itunes:${String(parsed.trackId)}`,
      source: "itunes",
      title: parsed.title,
      artist: parsed.artist,
      album: parsed.album,
      albumArtist: parsed.albumArtist,
      ...(parsed.releaseYear !== undefined ? { releaseYear: parsed.releaseYear } : {}),
      durationMs,
      releaseType: parsed.releaseType,
      isCompilation: parsed.isCompilation,
      isDeluxe: parsed.isDeluxe,
      ...(parsed.artworkUrl !== undefined ? { artworkUrl: parsed.artworkUrl } : {}),
      ...(parsed.artworkThumbUrl !== undefined ? { artworkThumbUrl: parsed.artworkThumbUrl } : {}),
    };

    const { skip, score } = computeCandidateScore(candidateBase, {
      title: "",
      artist: "",
      query,
    });
    if (skip) continue;

    const dedupeKey = `${normalizeText(extractPrimaryArtist(parsed.artist))}::${normalizeText(parsed.title)}::${Math.round(durationMs / 4000)}`;
    let list = groups.get(dedupeKey);
    if (list === undefined) {
      list = [];
      groups.set(dedupeKey, list);
      groupOrder.push(dedupeKey);
    }
    list.push({
      song: {
        id: String(parsed.trackId),
        title: parsed.title,
        artist: parsed.artist,
        album: parsed.album,
        durationMs,
        ...(parsed.artworkUrl !== undefined ? { artworkUrl: parsed.artworkUrl } : {}),
        ...(parsed.artworkThumbUrl !== undefined
          ? { artworkThumbUrl: parsed.artworkThumbUrl }
          : {}),
        ...(parsed.releaseYear !== undefined ? { releaseYear: parsed.releaseYear } : {}),
      },
      candidate: { ...candidateBase, score },
    });
  }

  const picks: Array<{
    readonly order: number;
    readonly entry: GroupedEntry;
  }> = [];

  for (let i = 0; i < groupOrder.length; i += 1) {
    const entries = groups.get(groupOrder[i]!)!;
    const nonComp = entries.filter((e) => !e.candidate.isCompilation);
    const pool = nonComp.length > 0 ? nonComp : entries;
    const sorted = [...pool].sort((a, b) => compareCandidates(a.candidate, b.candidate));
    picks.push({ order: i, entry: sorted[0]! });
  }

  // Prefer non-compilation picks first while preserving iTunes relevance order within each tier.
  picks.sort((a, b) => {
    if (a.entry.candidate.isCompilation !== b.entry.candidate.isCompilation) {
      return a.entry.candidate.isCompilation ? 1 : -1;
    }
    return a.order - b.order;
  });

  return picks.slice(0, limit).map((p) => p.entry.song);
};

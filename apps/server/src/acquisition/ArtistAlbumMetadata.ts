// @effect-diagnostics globalFetch:off globalDate:off globalTimers:off -- Acquisition metadata aggregation uses web fetch with bounded AbortSignal timeouts outside the Effect server runtime.
import * as Predicate from "effect/Predicate";
import type { YoutubeMusicArtistProfile } from "@grace/providers/youtube";
import { inferItunesCountries } from "./MetadataResolver.ts";

export interface ExternalArtistTopSong {
  readonly title: string;
  readonly album?: string;
  readonly durationMs?: number;
  readonly coverUrl?: string;
}

export interface ExternalArtistRelease {
  readonly title: string;
  readonly year?: number;
  readonly type: "album" | "ep" | "single";
  readonly trackCount?: number;
  readonly coverUrl?: string;
}

export interface ExternalSimilarArtist {
  readonly name: string;
  readonly avatarUrl?: string;
}

export interface ExternalArtistMetadata {
  readonly name: string;
  readonly portraitUrl?: string;
  readonly bio?: string;
  readonly origin?: string;
  readonly activeSince?: string;
  readonly monthlyListeners?: string;
  readonly genres?: ReadonlyArray<string>;
  readonly topSongs: ReadonlyArray<ExternalArtistTopSong>;
  readonly discography: ReadonlyArray<ExternalArtistRelease>;
  readonly similarArtists: ReadonlyArray<ExternalSimilarArtist>;
  readonly fetchedAtMs: number;
  readonly enrichmentPending?: boolean;
}

export interface ExternalAlbumMetadata {
  readonly artist: string;
  readonly album: string;
  readonly releaseDate?: string;
  readonly label?: string;
  readonly note?: string;
  readonly coverUrl?: string;
  readonly fetchedAtMs: number;
  readonly enrichmentPending?: boolean;
}

export interface MetadataFetchDeps {
  readonly fetchImpl?: typeof fetch;
  readonly youtubeArtist?: (name: string) => Promise<YoutubeMusicArtistProfile | null>;
  readonly nowMs?: () => number;
  readonly enrichmentDeadlineMs?: number;
  readonly enrichmentProviderTimeoutMs?: number;
}

const METADATA_USER_AGENT = "GraceMusic/0.3 (https://c-137.me)";
const DEFAULT_TIMEOUT_MS = 4_500;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
export const METADATA_ENRICHMENT_DEADLINE_MS = 1_200;
export const METADATA_BACKGROUND_ENRICHMENT_DEADLINE_MS = 10_000;

export const parseMetadataEnrichmentDeadlineMs = (raw: string | undefined): number => {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) return METADATA_ENRICHMENT_DEADLINE_MS;
  if (!/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(trimmed)) {
    return METADATA_ENRICHMENT_DEADLINE_MS;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return METADATA_ENRICHMENT_DEADLINE_MS;
  if (parsed === 0) return Number.POSITIVE_INFINITY;
  if (parsed > MAX_TIMER_DELAY_MS) return METADATA_ENRICHMENT_DEADLINE_MS;
  return parsed;
};

const resolveEnrichmentDeadlineMs = (value: number | undefined): number => {
  if (value === undefined || Number.isNaN(value) || value < 0) {
    return METADATA_ENRICHMENT_DEADLINE_MS;
  }
  if (value === 0 || value === Number.POSITIVE_INFINITY) {
    return Number.POSITIVE_INFINITY;
  }
  if (!Number.isFinite(value)) return METADATA_ENRICHMENT_DEADLINE_MS;
  return Math.min(value, MAX_TIMER_DELAY_MS);
};

const resolveProviderTimeoutMs = (value: number | undefined): number => {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(value, MAX_TIMER_DELAY_MS);
};

interface EnrichmentFetchOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

const ALLOWED_EXTERNAL_IMAGE_HOSTS: ReadonlyArray<RegExp> = [
  /^is\d+-ssl\.mzstatic\.com$/u,
  /^i\.ytimg\.com$/u,
  /^lh3\.googleusercontent\.com$/u,
  /^yt3\.googleusercontent\.com$/u,
  /^yt3\.ggpht\.com$/u,
  /^(?:e-|c)?cdns?-images\.dzcdn\.net$/u,
  /^upload\.wikimedia\.org$/u,
  /^coverartarchive\.org$/u,
  /^(?:ia\d+\.us\.)?archive\.org$/u,
];

export const sanitizeExternalImageUrl = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (!ALLOWED_EXTERNAL_IMAGE_HOSTS.some((pattern) => pattern.test(parsed.hostname))) {
    return undefined;
  }
  return parsed.toString();
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  Predicate.isObject(value) ? value : undefined;

const trimString = (value: unknown, maxLength = 2000): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\s+/gu, " ");
  if (trimmed.length === 0) return undefined;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
};

const normalizeKey = (value: string): string =>
  value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .replace(/\((?:deluxe|expanded|remastered|special|bonus|anniversary)[^)]*\)/giu, "")
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, " ")
    .trim();

const parseYear = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1900 && value <= 2100) {
    return value;
  }
  if (typeof value !== "string") return undefined;
  const match = /\b(19\d{2}|20\d{2})\b/u.exec(value);
  if (!match) return undefined;
  const year = Number.parseInt(match[1]!, 10);
  return year >= 1900 && year <= 2100 ? year : undefined;
};

const fetchJson = async (
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  extraHeaders?: Record<string, string>,
  signal?: AbortSignal,
): Promise<unknown> => {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted.", "AbortError");
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, resolveProviderTimeoutMs(timeoutMs));
  const forwardAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", forwardAbort, { once: true });
  try {
    const response = await fetchImpl(url, {
      headers: {
        accept: "application/json",
        "user-agent": METADATA_USER_AGENT,
        ...extraHeaders,
      },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return await response.json();
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", forwardAbort);
  }
};

type DeadlineOutcome<T> =
  | { readonly status: "fulfilled"; readonly value: T }
  | { readonly status: "rejected" }
  | { readonly status: "timedOut" };

const settleWithDeadline = async <T>(
  promise: Promise<T>,
  deadlineMs: number,
  onTimeout: () => void,
): Promise<DeadlineOutcome<T>> => {
  const settled = new Promise<DeadlineOutcome<T>>((resolve) => {
    promise.then(
      (value) => resolve({ status: "fulfilled", value }),
      () => resolve({ status: "rejected" }),
    );
  });
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) return await settled;
  const effectiveDeadlineMs = Math.min(deadlineMs, MAX_TIMER_DELAY_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<DeadlineOutcome<T>>((resolve) => {
    timer = setTimeout(() => {
      onTimeout();
      resolve({ status: "timedOut" });
    }, effectiveDeadlineMs);
  });
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const upgradeItunesArtwork = (raw: unknown): string | undefined => {
  const url = sanitizeExternalImageUrl(raw);
  if (!url) return undefined;
  return url.replace(/\/\d+x\d+bb\.(jpg|png|webp)$/iu, "/600x600bb.$1");
};

const normalizeReleaseType = (
  rawType: string | undefined,
  title: string,
  trackCount?: number,
): "album" | "ep" | "single" => {
  const lowerType = (rawType ?? "").toLowerCase();
  const lowerTitle = title.toLowerCase();
  if (lowerType.includes("ep") || /\bep\b/u.test(lowerTitle)) return "ep";
  if (lowerType.includes("single") || /\bsingle\b/u.test(lowerTitle)) return "single";
  if (lowerType.includes("album")) return "album";
  if (trackCount !== undefined) {
    if (trackCount <= 2) return "single";
    if (trackCount <= 6) return "ep";
  }
  return "album";
};

interface DeezerArtistData {
  readonly name?: string;
  readonly portraitUrl?: string;
  readonly topSongs: ReadonlyArray<ExternalArtistTopSong>;
  readonly discography: ReadonlyArray<ExternalArtistRelease>;
  readonly similarArtists: ReadonlyArray<ExternalSimilarArtist>;
}

const fetchDeezerArtist = async (
  fetchImpl: typeof fetch,
  artistName: string,
): Promise<DeezerArtistData | null> => {
  const searchPayload = asRecord(
    await fetchJson(
      fetchImpl,
      `https://api.deezer.com/search/artist?q=${encodeURIComponent(artistName)}&limit=5`,
    ),
  );
  const candidates = Array.isArray(searchPayload?.data) ? searchPayload.data : [];
  const targetKey = normalizeKey(artistName);
  let matched: Record<string, unknown> | undefined;
  for (const raw of candidates) {
    const item = asRecord(raw);
    if (!item || typeof item.id !== "number") continue;
    if (!matched) matched = item;
    if (typeof item.name === "string" && normalizeKey(item.name) === targetKey) {
      matched = item;
      break;
    }
  }
  if (!matched || typeof matched.id !== "number") return null;

  const artistId = matched.id;
  const portraitUrl =
    sanitizeExternalImageUrl(matched.picture_xl) ??
    sanitizeExternalImageUrl(matched.picture_big) ??
    sanitizeExternalImageUrl(matched.picture_medium);

  const [topRes, albumsRes, relatedRes] = await Promise.allSettled([
    fetchJson(fetchImpl, `https://api.deezer.com/artist/${artistId}/top?limit=10`),
    fetchJson(fetchImpl, `https://api.deezer.com/artist/${artistId}/albums?limit=40`),
    fetchJson(fetchImpl, `https://api.deezer.com/artist/${artistId}/related?limit=12`),
  ]);

  const topSongs: ExternalArtistTopSong[] = [];
  if (topRes.status === "fulfilled") {
    const list = Array.isArray(asRecord(topRes.value)?.data)
      ? (asRecord(topRes.value)?.data as unknown[])
      : [];
    for (const raw of list) {
      const item = asRecord(raw);
      const title = trimString(item?.title, 200);
      if (!title) continue;
      const albumRec = asRecord(item?.album);
      const album = trimString(albumRec?.title, 200);
      const durationSec = typeof item?.duration === "number" ? item.duration : undefined;
      const durationMs =
        durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0
          ? Math.round(durationSec * 1000)
          : undefined;
      const coverUrl =
        sanitizeExternalImageUrl(albumRec?.cover_big) ??
        sanitizeExternalImageUrl(albumRec?.cover_medium);
      topSongs.push({
        title,
        ...(album ? { album } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(coverUrl ? { coverUrl } : {}),
      });
    }
  }

  const discography: ExternalArtistRelease[] = [];
  if (albumsRes.status === "fulfilled") {
    const list = Array.isArray(asRecord(albumsRes.value)?.data)
      ? (asRecord(albumsRes.value)?.data as unknown[])
      : [];
    for (const raw of list) {
      const item = asRecord(raw);
      const title = trimString(item?.title, 200);
      if (!title) continue;
      const year = parseYear(item?.release_date);
      const recordType = trimString(item?.record_type, 32);
      const type = normalizeReleaseType(recordType, title);
      const coverUrl =
        sanitizeExternalImageUrl(item?.cover_xl) ??
        sanitizeExternalImageUrl(item?.cover_big) ??
        sanitizeExternalImageUrl(item?.cover_medium);
      discography.push({
        title,
        ...(year !== undefined ? { year } : {}),
        type,
        ...(coverUrl ? { coverUrl } : {}),
      });
    }
  }

  const similarArtists: ExternalSimilarArtist[] = [];
  if (relatedRes.status === "fulfilled") {
    const list = Array.isArray(asRecord(relatedRes.value)?.data)
      ? (asRecord(relatedRes.value)?.data as unknown[])
      : [];
    for (const raw of list) {
      const item = asRecord(raw);
      const name = trimString(item?.name, 160);
      if (!name) continue;
      const avatarUrl =
        sanitizeExternalImageUrl(item?.picture_medium) ??
        sanitizeExternalImageUrl(item?.picture_big);
      similarArtists.push({
        name,
        ...(avatarUrl ? { avatarUrl } : {}),
      });
    }
  }

  const matchedName = trimString(matched.name, 160);
  return {
    ...(matchedName ? { name: matchedName } : {}),
    ...(portraitUrl ? { portraitUrl } : {}),
    topSongs,
    discography,
    similarArtists,
  };
};

interface MusicBrainzWikiData {
  readonly origin?: string;
  readonly activeSince?: string;
  readonly genres?: ReadonlyArray<string>;
  readonly bio?: string;
  readonly portraitUrl?: string;
}

const fetchWikipediaSummary = async (
  fetchImpl: typeof fetch,
  pageTitle: string,
  options: EnrichmentFetchOptions = {},
): Promise<{ readonly extract?: string; readonly imageUrl?: string } | null> => {
  const cleanTitle = pageTitle.trim().replace(/\s+/gu, "_");
  if (cleanTitle.length === 0) return null;
  const payload = asRecord(
    await fetchJson(
      fetchImpl,
      `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(cleanTitle)}`,
      options.timeoutMs,
      undefined,
      options.signal,
    ),
  );
  if (!payload) return null;
  const type = trimString(payload.type, 40);
  if (type === "disambiguation") return null;
  const extract = trimString(payload.extract, 1600);
  const originalImage = asRecord(payload.originalimage);
  const thumbnail = asRecord(payload.thumbnail);
  const imageUrl =
    sanitizeExternalImageUrl(originalImage?.source) ?? sanitizeExternalImageUrl(thumbnail?.source);
  if (!extract && !imageUrl) return null;
  return {
    ...(extract ? { extract } : {}),
    ...(imageUrl ? { imageUrl } : {}),
  };
};

const fetchMusicBrainzAndWikiArtist = async (
  fetchImpl: typeof fetch,
  artistName: string,
  options: EnrichmentFetchOptions = {},
): Promise<MusicBrainzWikiData | null> => {
  const mbSearch = asRecord(
    await fetchJson(
      fetchImpl,
      `https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(`artist:"${artistName}"`)}&fmt=json&limit=3`,
      options.timeoutMs,
      undefined,
      options.signal,
    ),
  );
  const artists = Array.isArray(mbSearch?.artists) ? mbSearch.artists : [];
  const targetKey = normalizeKey(artistName);
  let matched: Record<string, unknown> | undefined;
  for (const raw of artists) {
    const item = asRecord(raw);
    if (!item || typeof item.id !== "string") continue;
    if (!matched) matched = item;
    if (typeof item.name === "string" && normalizeKey(item.name) === targetKey) {
      matched = item;
      break;
    }
  }
  if (!matched || typeof matched.id !== "string") return null;

  const beginArea = trimString(asRecord(matched["begin-area"])?.name, 100);
  const area = trimString(asRecord(matched.area)?.name, 100);
  const origin =
    beginArea && area && beginArea.toLowerCase() !== area.toLowerCase()
      ? `${beginArea}, ${area}`
      : (beginArea ?? area);
  const lifeSpan = asRecord(matched["life-span"]);
  const beginYear = parseYear(lifeSpan?.begin);
  const activeSince = beginYear !== undefined ? `Since ${beginYear}` : undefined;

  const rawTags = Array.isArray(matched.tags) ? matched.tags : [];
  const genres = rawTags
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== undefined)
    .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
    .map((entry) => trimString(entry.name, 48))
    .filter((name): name is string => name !== undefined)
    .slice(0, 4)
    .map((g) => g.replace(/\b\w/gu, (ch) => ch.toUpperCase()));

  let wikiTitle: string | undefined;
  let wikidataId: string | undefined;
  const mbDetail = asRecord(
    await fetchJson(
      fetchImpl,
      `https://musicbrainz.org/ws/2/artist/${encodeURIComponent(matched.id)}?inc=url-rels&fmt=json`,
      options.timeoutMs,
      undefined,
      options.signal,
    ).catch(() => null),
  );
  const relations = Array.isArray(mbDetail?.relations) ? mbDetail.relations : [];
  for (const rawRel of relations) {
    const rel = asRecord(rawRel);
    const resource = trimString(asRecord(rel?.url)?.resource, 500);
    if (!resource) continue;
    if (resource.includes("en.wikipedia.org/wiki/")) {
      const part = resource.split("/wiki/")[1];
      if (part) {
        try {
          wikiTitle = decodeURIComponent(part);
        } catch {
          wikiTitle = part;
        }
      }
    } else if (resource.includes("wikidata.org/wiki/")) {
      const qidMatch = /(Q\d+)/u.exec(resource);
      if (qidMatch) wikidataId = qidMatch[1];
    }
  }

  if (!wikiTitle && wikidataId) {
    const wdPayload = asRecord(
      await fetchJson(
        fetchImpl,
        `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(wikidataId)}&props=sitelinks&sitefilter=enwiki&format=json`,
        options.timeoutMs,
        undefined,
        options.signal,
      ).catch(() => null),
    );
    const entities = asRecord(wdPayload?.entities);
    const entity = asRecord(entities?.[wikidataId]);
    const sitelinks = asRecord(entity?.sitelinks);
    wikiTitle = trimString(asRecord(sitelinks?.enwiki)?.title, 200);
  }

  const wiki = wikiTitle
    ? await fetchWikipediaSummary(fetchImpl, wikiTitle, options).catch(() => null)
    : null;

  return {
    ...(origin ? { origin } : {}),
    ...(activeSince ? { activeSince } : {}),
    ...(genres.length > 0 ? { genres } : {}),
    ...(wiki?.extract ? { bio: wiki.extract } : {}),
    ...(wiki?.imageUrl ? { portraitUrl: wiki.imageUrl } : {}),
  };
};

interface ItunesArtistData {
  readonly discography: ReadonlyArray<ExternalArtistRelease>;
  readonly genre?: string;
}

const fetchItunesArtistDiscography = async (
  fetchImpl: typeof fetch,
  artistName: string,
): Promise<ItunesArtistData | null> => {
  const countries = inferItunesCountries(artistName);
  const orderedCountries = countries.length > 1 ? [...countries.slice(1), countries[0]] : countries;
  const payloads = await Promise.all(
    orderedCountries.map((country) => {
      const countryParam = country ? `&country=${encodeURIComponent(country)}` : "";
      return fetchJson(
        fetchImpl,
        `https://itunes.apple.com/search?term=${encodeURIComponent(artistName)}&entity=album&limit=30${countryParam}`,
      ).catch(() => null);
    }),
  );
  const results: Array<unknown> = [];
  for (const rawPayload of payloads) {
    const payload = asRecord(rawPayload);
    if (Array.isArray(payload?.results)) {
      for (const item of payload.results) {
        results.push(item);
      }
    }
  }
  const targetKey = normalizeKey(artistName);
  const discography: ExternalArtistRelease[] = [];
  let primaryGenre: string | undefined;

  for (const raw of results) {
    const item = asRecord(raw);
    if (!item) continue;
    const itemArtist = trimString(item.artistName, 200);
    if (!itemArtist || normalizeKey(itemArtist) !== targetKey) continue;
    const rawTitle = trimString(item.collectionName, 200);
    if (!rawTitle) continue;
    const cleanTitle = rawTitle.replace(/\s*-\s*(Single|EP)$/iu, "").trim() || rawTitle;
    const year = parseYear(item.releaseDate);
    const trackCount =
      typeof item.trackCount === "number" &&
      Number.isInteger(item.trackCount) &&
      item.trackCount > 0
        ? item.trackCount
        : undefined;
    const type = normalizeReleaseType(
      /\s*-\s*EP$/iu.test(rawTitle)
        ? "ep"
        : /\s*-\s*Single$/iu.test(rawTitle)
          ? "single"
          : undefined,
      rawTitle,
      trackCount,
    );
    const coverUrl = upgradeItunesArtwork(item.artworkUrl100);
    if (!primaryGenre) {
      primaryGenre = trimString(item.primaryGenreName, 60);
    }
    discography.push({
      title: cleanTitle,
      ...(year !== undefined ? { year } : {}),
      type,
      ...(trackCount !== undefined ? { trackCount } : {}),
      ...(coverUrl ? { coverUrl } : {}),
    });
  }

  if (discography.length === 0 && !primaryGenre) return null;
  return {
    discography,
    ...(primaryGenre ? { genre: primaryGenre } : {}),
  };
};

export const fetchArtistMetadata = async (
  artistName: string,
  deps: MetadataFetchDeps = {},
): Promise<ExternalArtistMetadata> => {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowMs = (deps.nowMs ?? Date.now)();
  const cleanName = artistName.trim();
  const enrichmentDeadlineMs = resolveEnrichmentDeadlineMs(deps.enrichmentDeadlineMs);
  const enrichmentProviderTimeoutMs = resolveProviderTimeoutMs(deps.enrichmentProviderTimeoutMs);
  const enrichmentAbort = new AbortController();
  const enrichmentPromise = fetchMusicBrainzAndWikiArtist(fetchImpl, cleanName, {
    signal: enrichmentAbort.signal,
    timeoutMs: enrichmentProviderTimeoutMs,
  });
  const [primaryResults, enrichmentOutcome] = await Promise.all([
    Promise.allSettled([
      deps.youtubeArtist
        ? Promise.resolve().then(() => deps.youtubeArtist!(cleanName))
        : Promise.resolve(null),
      fetchDeezerArtist(fetchImpl, cleanName),
      fetchItunesArtistDiscography(fetchImpl, cleanName),
    ]),
    settleWithDeadline(enrichmentPromise, enrichmentDeadlineMs, () => enrichmentAbort.abort()),
  ]).finally(() => enrichmentAbort.abort());

  const [ytRes, deezerRes, itunesRes] = primaryResults;
  const yt = ytRes.status === "fulfilled" ? ytRes.value : null;
  const deezer = deezerRes.status === "fulfilled" ? deezerRes.value : null;
  const itunes = itunesRes.status === "fulfilled" ? itunesRes.value : null;
  const enrichmentPending = enrichmentOutcome.status !== "fulfilled";
  const mbWiki = enrichmentOutcome.status === "fulfilled" ? enrichmentOutcome.value : null;

  const portraitUrl =
    sanitizeExternalImageUrl(yt?.portraitUrl) ?? deezer?.portraitUrl ?? mbWiki?.portraitUrl;

  const rawBio = trimString(mbWiki?.bio, 1600) ?? trimString(yt?.bio, 1600);
  const bio = rawBio && !/^(?:n\/?a|none|null|unknown|-+)$/iu.test(rawBio) ? rawBio : undefined;
  const origin = mbWiki?.origin;
  const activeSince = mbWiki?.activeSince;
  const monthlyListeners = trimString(yt?.monthlyListeners, 80);

  const genreSet = new Set<string>();
  for (const g of mbWiki?.genres ?? []) genreSet.add(g);
  if (itunes?.genre) genreSet.add(itunes.genre);
  const genres = [...genreSet].slice(0, 4);

  // Merge top songs (YouTube Music first, then Deezer)
  const topSongMap = new Map<string, ExternalArtistTopSong>();
  const addTopSong = (song: ExternalArtistTopSong) => {
    const key = normalizeKey(song.title);
    if (!key) return;
    const cleanCover = sanitizeExternalImageUrl(song.coverUrl);
    const existing = topSongMap.get(key);
    if (!existing) {
      topSongMap.set(key, {
        title: song.title,
        ...(song.album !== undefined ? { album: song.album } : {}),
        ...(song.durationMs !== undefined ? { durationMs: song.durationMs } : {}),
        ...(cleanCover !== undefined ? { coverUrl: cleanCover } : {}),
      });
    } else {
      const mergedAlbum = existing.album ?? song.album;
      const mergedDuration = existing.durationMs ?? song.durationMs;
      const mergedCover = existing.coverUrl ?? cleanCover;
      topSongMap.set(key, {
        title: existing.title,
        ...(mergedAlbum !== undefined ? { album: mergedAlbum } : {}),
        ...(mergedDuration !== undefined ? { durationMs: mergedDuration } : {}),
        ...(mergedCover !== undefined ? { coverUrl: mergedCover } : {}),
      });
    }
  };
  for (const s of yt?.topSongs ?? []) addTopSong(s);
  for (const s of deezer?.topSongs ?? []) addTopSong(s);

  // Merge discography (iTunes + Deezer + YouTube Music)
  const releaseMap = new Map<string, ExternalArtistRelease>();
  const addRelease = (rel: ExternalArtistRelease) => {
    const key = normalizeKey(rel.title);
    if (!key) return;
    const cleanCover = sanitizeExternalImageUrl(rel.coverUrl);
    const existing = releaseMap.get(key);
    if (!existing) {
      releaseMap.set(key, {
        title: rel.title,
        type: rel.type,
        ...(rel.year !== undefined ? { year: rel.year } : {}),
        ...(rel.trackCount !== undefined ? { trackCount: rel.trackCount } : {}),
        ...(cleanCover !== undefined ? { coverUrl: cleanCover } : {}),
      });
    } else {
      const mergedYear = existing.year ?? rel.year;
      const mergedTrackCount = existing.trackCount ?? rel.trackCount;
      const mergedCover = existing.coverUrl ?? cleanCover;
      releaseMap.set(key, {
        title: existing.title,
        type: existing.type === "album" ? existing.type : rel.type,
        ...(mergedYear !== undefined ? { year: mergedYear } : {}),
        ...(mergedTrackCount !== undefined ? { trackCount: mergedTrackCount } : {}),
        ...(mergedCover !== undefined ? { coverUrl: mergedCover } : {}),
      });
    }
  };
  for (const r of itunes?.discography ?? []) addRelease(r);
  for (const r of deezer?.discography ?? []) addRelease(r);
  for (const r of yt?.discography ?? []) addRelease(r);

  const discography = [...releaseMap.values()].sort(
    (a, b) => (b.year ?? 0) - (a.year ?? 0) || a.title.localeCompare(b.title),
  );

  // Merge similar artists
  const similarMap = new Map<string, ExternalSimilarArtist>();
  const targetArtistKey = normalizeKey(cleanName);
  const addSimilar = (sim: ExternalSimilarArtist) => {
    const key = normalizeKey(sim.name);
    if (!key || key === targetArtistKey) return;
    const cleanAvatar = sanitizeExternalImageUrl(sim.avatarUrl);
    const existing = similarMap.get(key);
    if (!existing) {
      similarMap.set(key, {
        name: sim.name,
        ...(cleanAvatar ? { avatarUrl: cleanAvatar } : {}),
      });
    } else if (!existing.avatarUrl && cleanAvatar) {
      similarMap.set(key, { name: existing.name, avatarUrl: cleanAvatar });
    }
  };
  for (const a of yt?.similarArtists ?? []) addSimilar(a);
  for (const a of deezer?.similarArtists ?? []) addSimilar(a);

  return {
    name: cleanName,
    ...(portraitUrl ? { portraitUrl } : {}),
    ...(bio ? { bio } : {}),
    ...(origin ? { origin } : {}),
    ...(activeSince ? { activeSince } : {}),
    ...(monthlyListeners ? { monthlyListeners } : {}),
    ...(genres.length > 0 ? { genres } : {}),
    topSongs: [...topSongMap.values()].slice(0, 10),
    discography: discography.slice(0, 60),
    similarArtists: [...similarMap.values()].slice(0, 12),
    fetchedAtMs: nowMs,
    ...(enrichmentPending ? { enrichmentPending: true } : {}),
  };
};

interface AlbumSourceData {
  readonly releaseDate?: string;
  readonly label?: string;
  readonly note?: string;
  readonly coverUrl?: string;
}

const fetchMusicBrainzAlbum = async (
  fetchImpl: typeof fetch,
  artist: string,
  album: string,
  options: EnrichmentFetchOptions = {},
): Promise<AlbumSourceData | null> => {
  const query = `release:"${album}" AND artist:"${artist}"`;
  const payload = asRecord(
    await fetchJson(
      fetchImpl,
      `https://musicbrainz.org/ws/2/release/?query=${encodeURIComponent(query)}&fmt=json&limit=3`,
      options.timeoutMs,
      undefined,
      options.signal,
    ),
  );
  const releases = Array.isArray(payload?.releases) ? payload.releases : [];
  const first = asRecord(releases[0]);
  if (!first) return null;

  const releaseDate = trimString(first.date, 32);
  const labelInfo = Array.isArray(first["label-info"]) ? first["label-info"] : [];
  let label: string | undefined;
  for (const entry of labelInfo) {
    const name = trimString(asRecord(asRecord(entry)?.label)?.name, 120);
    if (name && name.toLowerCase() !== "[no label]") {
      label = name;
      break;
    }
  }
  return {
    ...(releaseDate ? { releaseDate } : {}),
    ...(label ? { label } : {}),
  };
};

const fetchItunesAlbum = async (
  fetchImpl: typeof fetch,
  artist: string,
  album: string,
): Promise<AlbumSourceData | null> => {
  const countries = inferItunesCountries(`${artist} ${album}`);
  const orderedCountries = countries.length > 1 ? [...countries.slice(1), countries[0]] : countries;
  const payloads = await Promise.all(
    orderedCountries.map((country) => {
      const countryParam = country ? `&country=${encodeURIComponent(country)}` : "";
      return fetchJson(
        fetchImpl,
        `https://itunes.apple.com/search?term=${encodeURIComponent(`${artist} ${album}`)}&entity=album&limit=5${countryParam}`,
      ).catch(() => null);
    }),
  );
  const results: Array<unknown> = [];
  for (const rawPayload of payloads) {
    const payload = asRecord(rawPayload);
    if (Array.isArray(payload?.results)) {
      for (const item of payload.results) {
        results.push(item);
      }
    }
  }
  const albumKey = normalizeKey(album);
  const artistKey = normalizeKey(artist);
  let matched: Record<string, unknown> | undefined;
  for (const raw of results) {
    const item = asRecord(raw);
    if (!item) continue;
    const itemAlbum = trimString(item.collectionName, 200);
    const itemArtist = trimString(item.artistName, 200);
    if (!itemAlbum || !itemArtist) continue;
    if (normalizeKey(itemAlbum) === albumKey && normalizeKey(itemArtist) === artistKey) {
      matched = item;
      break;
    }
    if (!matched && normalizeKey(itemAlbum) === albumKey) {
      matched = item;
    }
  }
  if (!matched) return null;
  const rawDate = trimString(matched.releaseDate, 32);
  const releaseDate = rawDate ? rawDate.slice(0, 10) : undefined;
  const copyright = trimString(matched.copyright, 160);
  const label = copyright
    ? copyright.replace(/^[℗©\s]*(?:\(?\b(?:19|20)\d{2}\)?[\s,-]*)+/u, "").trim() || undefined
    : undefined;
  const coverUrl = upgradeItunesArtwork(matched.artworkUrl100);
  return {
    ...(releaseDate ? { releaseDate } : {}),
    ...(label ? { label } : {}),
    ...(coverUrl ? { coverUrl } : {}),
  };
};

const fetchDeezerAlbum = async (
  fetchImpl: typeof fetch,
  artist: string,
  album: string,
): Promise<AlbumSourceData | null> => {
  const searchPayload = asRecord(
    await fetchJson(
      fetchImpl,
      `https://api.deezer.com/search/album?q=${encodeURIComponent(`artist:"${artist}" album:"${album}"`)}&limit=5`,
    ),
  );
  const list = Array.isArray(searchPayload?.data) ? searchPayload.data : [];
  const albumKey = normalizeKey(album);
  let matchedId: number | undefined;
  let coverUrl: string | undefined;
  for (const raw of list) {
    const item = asRecord(raw);
    if (!item || typeof item.id !== "number") continue;
    if (matchedId === undefined) {
      matchedId = item.id;
      coverUrl =
        sanitizeExternalImageUrl(item.cover_xl) ?? sanitizeExternalImageUrl(item.cover_big);
    }
    if (typeof item.title === "string" && normalizeKey(item.title) === albumKey) {
      matchedId = item.id;
      coverUrl =
        sanitizeExternalImageUrl(item.cover_xl) ?? sanitizeExternalImageUrl(item.cover_big);
      break;
    }
  }
  if (matchedId === undefined) return null;
  const detail = asRecord(
    await fetchJson(fetchImpl, `https://api.deezer.com/album/${matchedId}`).catch(() => null),
  );
  const releaseDate = trimString(detail?.release_date, 32);
  const label = trimString(detail?.label, 120);
  return {
    ...(releaseDate ? { releaseDate } : {}),
    ...(label ? { label } : {}),
    ...(coverUrl ? { coverUrl } : {}),
  };
};

const fetchWikipediaAlbumNote = async (
  fetchImpl: typeof fetch,
  artist: string,
  album: string,
  options: EnrichmentFetchOptions = {},
): Promise<string | null> => {
  const candidates = [`${album} (${artist} album)`, `${album} (album)`, album];
  const lowerArtist = artist.toLowerCase();
  for (const title of candidates) {
    const summary = await fetchWikipediaSummary(fetchImpl, title, options).catch(() => null);
    if (!summary?.extract) continue;
    const lower = summary.extract.toLowerCase();
    if (lower.includes(lowerArtist) || lower.includes("album") || lower.includes("ep")) {
      return summary.extract;
    }
  }
  return null;
};

export const fetchAlbumMetadata = async (
  artist: string,
  album: string,
  deps: MetadataFetchDeps = {},
): Promise<ExternalAlbumMetadata> => {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowMs = (deps.nowMs ?? Date.now)();
  const cleanArtist = artist.trim();
  const cleanAlbum = album.trim();
  const enrichmentDeadlineMs = resolveEnrichmentDeadlineMs(deps.enrichmentDeadlineMs);
  const enrichmentProviderTimeoutMs = resolveProviderTimeoutMs(deps.enrichmentProviderTimeoutMs);
  const enrichmentAbort = new AbortController();
  const enrichmentOptions: EnrichmentFetchOptions = {
    signal: enrichmentAbort.signal,
    timeoutMs: enrichmentProviderTimeoutMs,
  };
  const enrichmentPromise = Promise.allSettled([
    fetchMusicBrainzAlbum(fetchImpl, cleanArtist, cleanAlbum, enrichmentOptions),
    fetchWikipediaAlbumNote(fetchImpl, cleanArtist, cleanAlbum, enrichmentOptions),
  ]);
  const [primaryResults, enrichmentOutcome] = await Promise.all([
    Promise.allSettled([
      fetchItunesAlbum(fetchImpl, cleanArtist, cleanAlbum),
      fetchDeezerAlbum(fetchImpl, cleanArtist, cleanAlbum),
    ]),
    settleWithDeadline(enrichmentPromise, enrichmentDeadlineMs, () => enrichmentAbort.abort()),
  ]).finally(() => enrichmentAbort.abort());

  const [itunesRes, deezerRes] = primaryResults;
  const itunes = itunesRes.status === "fulfilled" ? itunesRes.value : null;
  const deezer = deezerRes.status === "fulfilled" ? deezerRes.value : null;
  let enrichmentPending = enrichmentOutcome.status !== "fulfilled";
  let mb: AlbumSourceData | null = null;
  let wikiNote: string | null = null;
  if (enrichmentOutcome.status === "fulfilled") {
    const [mbRes, wikiRes] = enrichmentOutcome.value;
    mb = mbRes.status === "fulfilled" ? mbRes.value : null;
    wikiNote = wikiRes.status === "fulfilled" ? wikiRes.value : null;
    if (mbRes.status === "rejected" || wikiRes.status === "rejected") enrichmentPending = true;
  }

  const releaseDate = mb?.releaseDate ?? deezer?.releaseDate ?? itunes?.releaseDate;
  const label = mb?.label ?? deezer?.label ?? itunes?.label;
  const note = trimString(wikiNote, 1200);
  const coverUrl = deezer?.coverUrl ?? itunes?.coverUrl;

  return {
    artist: cleanArtist,
    album: cleanAlbum,
    ...(releaseDate ? { releaseDate } : {}),
    ...(label ? { label } : {}),
    ...(note ? { note } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    fetchedAtMs: nowMs,
    ...(enrichmentPending ? { enrichmentPending: true } : {}),
  };
};

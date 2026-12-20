// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off nodeBuiltinImport:off -- Runs the isolated provider bridge and its bounded child processes outside the Effect server runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";

type YoutubeSearchResult = {
  readonly id: string;
  readonly title: string;
  readonly channel: string;
  readonly durationMs: number;
  readonly thumbnailUrl?: string;
  readonly webpageUrl: string;
};

type CatalogSong = {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly artworkUrl?: string;
  readonly artworkThumbUrl?: string;
  readonly releaseYear?: number;
};

type LyricsLookupResult = {
  readonly level: string;
  readonly extension: string | null;
  readonly content: string | null;
  readonly source: string | null;
};

const MAX_QUERY_LENGTH = 200;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const MAX_AUDIO_CACHE_BYTES = 96 * 1024 * 1024;
const AUDIO_CACHE_TTL_MS = 15 * 60_000;
const MAX_COVER_BYTES = 4 * 1024 * 1024;
const MAX_COVER_CACHE_BYTES = 32 * 1024 * 1024;
const COVER_CACHE_TTL_MS = 60 * 60_000;
const LYRICS_CACHE_TTL_MS = 30 * 60_000;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/u;
const SLUG = /^[A-Za-z0-9._-]{1,160}$/u;

const ALLOWED_COVER_HOSTS = [
  /^is\d+-ssl\.mzstatic\.com$/u,
  /^i\.ytimg\.com$/u,
  /^lh3\.googleusercontent\.com$/u,
];

const UNWANTED_YT_TOKENS = [
  "fancam",
  "choreography",
  "dance practice",
  "suit dance",
  "cover",
  "karaoke",
  "sped up",
  "slowed",
  "reverb",
  "8d",
  "reaction",
  "teaser",
  "preview",
  "1 hour",
  "nightcore",
  "live",
  "concert",
  "show!",
  "music bank",
  "musiccore",
  "inkigayo",
  "m countdown",
  "vietsub",
  "color coded",
  "lyrics",
];

type CachedAudio = {
  readonly data: Buffer;
  readonly contentType: string;
  readonly codec: string;
  readonly expiresAt: number;
};

type CachedCover = {
  readonly data: Buffer;
  readonly contentType: string;
  readonly expiresAt: number;
};

const youtubeAudioCache = new Map<string, CachedAudio>();
const youtubeAudioInflight = new Map<string, Promise<CachedAudio>>();
let youtubeAudioCacheBytes = 0;

const coverCache = new Map<string, CachedCover>();
let coverCacheBytes = 0;

const lyricsCache = new Map<
  string,
  { readonly result: LyricsLookupResult; readonly expiresAt: number }
>();

const config = {
  host: process.env.GRACE_ACQUISITION_HOST ?? "127.0.0.1",
  port: Number.parseInt(process.env.GRACE_ACQUISITION_PORT ?? "5031", 10),
  ytDlp: process.env.GRACE_YTDLP_PATH ?? "yt-dlp",
  pythonPath: process.env.GRACE_PYTHON_PATH ?? "python3",
  lyricsDir: process.env.GRACE_LYRICS_DIR ?? "",
  soulseekUrl: process.env.GRACE_SLSKR_URL ?? "http://127.0.0.1:5030",
  soulseekToken: process.env.GRACE_SLSKR_TOKEN ?? "",
};

const json = (response: NodeHttp.ServerResponse, body: unknown, status = 200): void => {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
};

const runBoundedBytes = async (
  executable: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  maxBytes: number,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(executable, [...args], {
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        PATH: process.env.PATH ?? "",
        ...(process.env.SSL_CERT_FILE === undefined
          ? {}
          : { SSL_CERT_FILE: process.env.SSL_CERT_FILE }),
        ...extraEnv,
      },
    });
    const chunks: Array<Uint8Array> = [];
    let outputBytes = 0;
    let settled = false;
    const finishError = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    };
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      finishError(new Error("provider timeout"));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Uint8Array) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > maxBytes) {
        child.kill("SIGKILL");
        finishError(new Error("provider output limit"));
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", (error) => {
      finishError(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error("provider command failed"));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });

const runBounded = async (
  executable: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<string> =>
  (await runBoundedBytes(executable, args, timeoutMs, MAX_OUTPUT_BYTES, extraEnv)).toString("utf8");

const safeHttpsUrl = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
};

const pickThumbnailUrl = (entry: Record<string, unknown>): string | undefined => {
  const direct = safeHttpsUrl(entry.thumbnail);
  if (direct !== undefined) return direct;
  if (!Array.isArray(entry.thumbnails)) return undefined;
  let fallback: string | undefined;
  let bestUrl: string | undefined;
  let bestWidth = Number.POSITIVE_INFINITY;
  for (const item of entry.thumbnails) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = item as { url?: unknown; width?: unknown };
    const url = safeHttpsUrl(candidate.url);
    if (url === undefined) continue;
    fallback = url;
    if (
      typeof candidate.width === "number" &&
      Number.isFinite(candidate.width) &&
      candidate.width >= 180 &&
      candidate.width < bestWidth
    ) {
      bestWidth = candidate.width;
      bestUrl = url;
    }
  }
  return bestUrl ?? fallback;
};

const normalizeMatchText = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const searchCatalog = async (query: string): Promise<ReadonlyArray<CatalogSong>> => {
  const endpoint = new URL("https://itunes.apple.com/search");
  endpoint.searchParams.set("media", "music");
  endpoint.searchParams.set("entity", "song");
  endpoint.searchParams.set("limit", "16");
  endpoint.searchParams.set("term", query);

  const response = await fetch(endpoint, {
    headers: { accept: "application/json", "user-agent": "Grace/1.0" },
    signal: AbortSignal.timeout(8_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("catalog search failed");
  const payload = (await response.json()) as {
    results?: ReadonlyArray<Record<string, unknown>>;
  };
  const seen = new Set<string>();
  const songs: Array<CatalogSong> = [];
  for (const item of payload.results ?? []) {
    const trackId = item.trackId;
    const title = typeof item.trackName === "string" ? item.trackName.trim() : "";
    const artist = typeof item.artistName === "string" ? item.artistName.trim() : "";
    if ((typeof trackId !== "number" && typeof trackId !== "string") || !title || !artist) {
      continue;
    }
    const album =
      typeof item.collectionName === "string" && item.collectionName.trim().length > 0
        ? item.collectionName.trim()
        : "Single";
    const durationMs =
      typeof item.trackTimeMillis === "number" && Number.isFinite(item.trackTimeMillis)
        ? Math.max(0, Math.round(item.trackTimeMillis))
        : 0;
    const dedupeKey = `${normalizeMatchText(artist)}::${normalizeMatchText(title)}::${Math.round(durationMs / 4000)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const rawArtwork = safeHttpsUrl(item.artworkUrl100) ?? safeHttpsUrl(item.artworkUrl60);
    const artworkUrl = rawArtwork?.replace(/\/\d+x\d+bb\./u, "/600x600bb.");
    const artworkThumbUrl = rawArtwork?.replace(/\/\d+x\d+bb\./u, "/120x120bb.");
    const releaseDate = typeof item.releaseDate === "string" ? item.releaseDate : "";
    const parsedYear = Number.parseInt(releaseDate.slice(0, 4), 10);

    songs.push({
      id: String(trackId),
      title,
      artist,
      album,
      durationMs,
      ...(artworkUrl === undefined ? {} : { artworkUrl }),
      ...(artworkThumbUrl === undefined ? {} : { artworkThumbUrl }),
      ...(Number.isFinite(parsedYear) && parsedYear >= 1900 ? { releaseYear: parsedYear } : {}),
    });
    if (songs.length >= 8) break;
  }
  return songs;
};

const searchYoutube = async (
  query: string,
  limit = 8,
): Promise<ReadonlyArray<YoutubeSearchResult>> => {
  const clamped = Math.max(1, Math.min(limit, 10));
  const output = await runBounded(
    config.ytDlp,
    [
      "--dump-single-json",
      "--flat-playlist",
      "--no-warnings",
      "--no-progress",
      "--ignore-errors",
      "--playlist-end",
      String(clamped),
      `ytsearch${clamped}:${query}`,
    ],
    12_000,
  );
  const payload = JSON.parse(output) as { entries?: ReadonlyArray<Record<string, unknown>> };
  return (payload.entries ?? [])
    .filter((entry) => typeof entry.id === "string" && YOUTUBE_ID.test(entry.id))
    .map((entry) => {
      const result: {
        id: string;
        title: string;
        channel: string;
        durationMs: number;
        thumbnailUrl?: string;
        webpageUrl: string;
      } = {
        id: entry.id as string,
        title: typeof entry.title === "string" ? entry.title : "Untitled",
        channel:
          typeof entry.channel === "string"
            ? entry.channel
            : typeof entry.uploader === "string"
              ? entry.uploader
              : "YouTube",
        durationMs:
          typeof entry.duration === "number" && Number.isFinite(entry.duration)
            ? Math.max(0, Math.round(entry.duration * 1000))
            : 0,
        webpageUrl: `https://www.youtube.com/watch?v=${entry.id as string}`,
      };
      const thumbnailUrl = pickThumbnailUrl(entry);
      if (thumbnailUrl !== undefined) {
        result.thumbnailUrl = thumbnailUrl;
      }
      return result;
    });
};

const scoreYoutubeCandidate = (
  candidate: YoutubeSearchResult,
  artist: string,
  title: string,
  durationMs: number,
): number => {
  let score = 0;
  const hayTitle = candidate.title.toLowerCase();
  const hayChannel = candidate.channel.toLowerCase();
  const wantedTitle = title.toLowerCase();
  const normArtist = normalizeMatchText(artist);
  const normTitle = normalizeMatchText(title);
  const normCandTitle = normalizeMatchText(candidate.title);
  const normCandChannel = normalizeMatchText(candidate.channel);

  if (normTitle.length > 0 && normCandTitle.includes(normTitle)) score += 35;
  if (
    normArtist.length > 0 &&
    (normCandTitle.includes(normArtist) || normCandChannel.includes(normArtist))
  ) {
    score += 25;
  }

  if (hayChannel.endsWith(" - topic") || hayChannel.endsWith(" topic")) score += 45;
  if (hayTitle.includes("official audio") || hayTitle.includes("(audio)")) score += 25;
  if (
    hayTitle.includes("[mv]") ||
    hayTitle.includes("official video") ||
    hayTitle.includes("music video")
  ) {
    score -= 8;
  }

  for (const token of UNWANTED_YT_TOKENS) {
    if ((hayTitle.includes(token) || hayChannel.includes(token)) && !wantedTitle.includes(token)) {
      score -= 35;
    }
  }

  if (durationMs > 0 && candidate.durationMs > 0) {
    const diffSec = Math.abs(candidate.durationMs - durationMs) / 1000;
    if (diffSec <= 4) score += 40;
    else if (diffSec <= 10) score += 25;
    else if (diffSec <= 20) score += 10;
    else if (diffSec > 60) score -= 50;
    else if (diffSec > 30) score -= 25;
  }

  return score;
};

const matchYoutubeForSong = async (
  artist: string,
  title: string,
  durationMs: number,
): Promise<{
  readonly best: YoutubeSearchResult | null;
  readonly candidates: ReadonlyArray<YoutubeSearchResult>;
}> => {
  const candidates = await searchYoutube(`${artist} ${title} audio`, 8);
  const ranked = [...candidates].sort(
    (a, b) =>
      scoreYoutubeCandidate(b, artist, title, durationMs) -
      scoreYoutubeCandidate(a, artist, title, durationMs),
  );
  return { best: ranked[0] ?? null, candidates: ranked };
};

const detectAudioFormat = (
  data: Buffer,
): { readonly contentType: string; readonly codec: string } => {
  if (
    data.byteLength >= 4 &&
    data[0] === 0x1a &&
    data[1] === 0x45 &&
    data[2] === 0xdf &&
    data[3] === 0xa3
  ) {
    return { contentType: "audio/webm", codec: "opus" };
  }
  if (
    data.byteLength >= 8 &&
    data[4] === 0x66 &&
    data[5] === 0x74 &&
    data[6] === 0x79 &&
    data[7] === 0x70
  ) {
    return { contentType: "audio/mp4", codec: "aac" };
  }
  if (
    data.byteLength >= 4 &&
    data[0] === 0x4f &&
    data[1] === 0x67 &&
    data[2] === 0x67 &&
    data[3] === 0x53
  ) {
    return { contentType: "audio/ogg", codec: "opus" };
  }
  return { contentType: "application/octet-stream", codec: "unknown" };
};

const evictExpiredAudio = (now: number): void => {
  for (const [key, entry] of youtubeAudioCache) {
    if (entry.expiresAt <= now) {
      youtubeAudioCache.delete(key);
      youtubeAudioCacheBytes -= entry.data.byteLength;
    }
  }
};

const cacheYoutubeAudio = (id: string, entry: CachedAudio): void => {
  const existing = youtubeAudioCache.get(id);
  if (existing !== undefined) {
    youtubeAudioCache.delete(id);
    youtubeAudioCacheBytes -= existing.data.byteLength;
  }
  evictExpiredAudio(Date.now());
  while (
    youtubeAudioCache.size > 0 &&
    youtubeAudioCacheBytes + entry.data.byteLength > MAX_AUDIO_CACHE_BYTES
  ) {
    const oldestKey = youtubeAudioCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = youtubeAudioCache.get(oldestKey);
    youtubeAudioCache.delete(oldestKey);
    if (oldest !== undefined) youtubeAudioCacheBytes -= oldest.data.byteLength;
  }
  if (entry.data.byteLength <= MAX_AUDIO_CACHE_BYTES) {
    youtubeAudioCache.set(id, entry);
    youtubeAudioCacheBytes += entry.data.byteLength;
  }
};

const downloadYoutubeAudio = async (id: string): Promise<CachedAudio> => {
  if (!YOUTUBE_ID.test(id)) throw new Error("invalid video id");
  const now = Date.now();
  const cached = youtubeAudioCache.get(id);
  if (cached !== undefined && cached.expiresAt > now) {
    youtubeAudioCache.delete(id);
    youtubeAudioCache.set(id, cached);
    return cached;
  }
  const inflight = youtubeAudioInflight.get(id);
  if (inflight !== undefined) return inflight;

  const job = (async (): Promise<CachedAudio> => {
    const data = await runBoundedBytes(
      config.ytDlp,
      [
        "--no-warnings",
        "--no-progress",
        "--no-playlist",
        "--format",
        "bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio",
        "-o",
        "-",
        `https://www.youtube.com/watch?v=${id}`,
      ],
      90_000,
      MAX_AUDIO_BYTES,
    );
    if (data.byteLength === 0) throw new Error("empty audio stream");
    const detected = detectAudioFormat(data);
    const entry: CachedAudio = {
      data,
      contentType: detected.contentType,
      codec: detected.codec,
      expiresAt: Date.now() + AUDIO_CACHE_TTL_MS,
    };
    cacheYoutubeAudio(id, entry);
    return entry;
  })();

  youtubeAudioInflight.set(id, job);
  try {
    return await job;
  } finally {
    youtubeAudioInflight.delete(id);
  }
};

const fetchCoverImage = async (rawUrl: string): Promise<CachedCover> => {
  const parsed = new URL(rawUrl);
  if (
    parsed.protocol !== "https:" ||
    !ALLOWED_COVER_HOSTS.some((pattern) => pattern.test(parsed.hostname))
  ) {
    throw new Error("disallowed cover host");
  }
  const href = parsed.href;
  const now = Date.now();
  const cached = coverCache.get(href);
  if (cached !== undefined && cached.expiresAt > now) {
    coverCache.delete(href);
    coverCache.set(href, cached);
    return cached;
  }

  const response = await fetch(href, {
    headers: { accept: "image/*" },
    signal: AbortSignal.timeout(8_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("cover fetch failed");
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.startsWith("image/")) throw new Error("invalid cover content type");
  const data = Buffer.from(await response.arrayBuffer());
  if (data.byteLength === 0 || data.byteLength > MAX_COVER_BYTES) {
    throw new Error("cover size out of bounds");
  }
  const entry: CachedCover = {
    data,
    contentType,
    expiresAt: now + COVER_CACHE_TTL_MS,
  };
  while (coverCache.size > 0 && coverCacheBytes + data.byteLength > MAX_COVER_CACHE_BYTES) {
    const oldestKey = coverCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = coverCache.get(oldestKey);
    coverCache.delete(oldestKey);
    if (oldest !== undefined) coverCacheBytes -= oldest.data.byteLength;
  }
  coverCache.set(href, entry);
  coverCacheBytes += data.byteLength;
  return entry;
};

const lookupLyricsViaLrclib = async (
  artist: string,
  title: string,
  album: string,
  durationSec: number,
): Promise<LyricsLookupResult> => {
  const endpoint = new URL("https://lrclib.net/api/get");
  endpoint.searchParams.set("artist_name", artist);
  endpoint.searchParams.set("track_name", title);
  if (album.length > 0) endpoint.searchParams.set("album_name", album);
  if (durationSec > 0) endpoint.searchParams.set("duration", String(Math.round(durationSec)));
  const response = await fetch(endpoint, {
    headers: { accept: "application/json", "user-agent": "Grace/1.0" },
    signal: AbortSignal.timeout(6_000),
    redirect: "error",
  });
  if (!response.ok) return { level: "none", extension: null, content: null, source: null };
  const payload = (await response.json()) as { syncedLyrics?: unknown; plainLyrics?: unknown };
  if (typeof payload.syncedLyrics === "string" && payload.syncedLyrics.trim().length > 0) {
    return { level: "line", extension: ".lrc", content: payload.syncedLyrics, source: "lrclib" };
  }
  if (typeof payload.plainLyrics === "string" && payload.plainLyrics.trim().length > 0) {
    return { level: "plain", extension: ".txt", content: payload.plainLyrics, source: "lrclib" };
  }
  return { level: "none", extension: null, content: null, source: null };
};

const lookupLyrics = async (
  artist: string,
  title: string,
  album: string,
  durationMs: number,
): Promise<LyricsLookupResult> => {
  const durationSec = durationMs > 0 ? Math.round(durationMs / 1000) : 0;
  const cacheKey = `${normalizeMatchText(artist)}::${normalizeMatchText(title)}::${Math.round(durationSec / 3)}`;
  const cached = lyricsCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > Date.now()) {
    return cached.result;
  }

  let result: LyricsLookupResult;
  if (config.lyricsDir.length > 0) {
    try {
      const output = await runBounded(
        config.pythonPath,
        [
          "-c",
          "import fetch_lyrics, json, sys; lvl, ext, txt, _, src = fetch_lyrics.best_text(sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])); print(json.dumps({'level': lvl, 'extension': ext, 'content': txt, 'source': src}))",
          artist,
          title,
          album,
          String(durationSec),
        ],
        15_000,
        { PYTHONPATH: config.lyricsDir },
      );
      const parsed = JSON.parse(output) as Partial<LyricsLookupResult>;
      result = {
        level: typeof parsed.level === "string" ? parsed.level : "none",
        extension: typeof parsed.extension === "string" ? parsed.extension : null,
        content: typeof parsed.content === "string" ? parsed.content : null,
        source: typeof parsed.source === "string" ? parsed.source : null,
      };
    } catch {
      result = await lookupLyricsViaLrclib(artist, title, album, durationSec).catch(() => ({
        level: "none",
        extension: null,
        content: null,
        source: null,
      }));
    }
  } else {
    result = await lookupLyricsViaLrclib(artist, title, album, durationSec).catch(() => ({
      level: "none",
      extension: null,
      content: null,
      source: null,
    }));
  }

  lyricsCache.set(cacheKey, { result, expiresAt: Date.now() + LYRICS_CACHE_TTL_MS });
  if (lyricsCache.size > 128) {
    const oldest = lyricsCache.keys().next().value;
    if (oldest !== undefined) lyricsCache.delete(oldest);
  }
  return result;
};

const parseByteRange = (
  header: string,
  total: number,
): { readonly start: number; readonly end: number } | "invalid" => {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (match === null) return "invalid";
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (startRaw.length === 0 && endRaw.length === 0) return "invalid";
  if (startRaw.length === 0) {
    const suffix = Number.parseInt(endRaw, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, total - suffix);
    return { start, end: total - 1 };
  }
  const start = Number.parseInt(startRaw, 10);
  const end = endRaw.length === 0 ? total - 1 : Math.min(total - 1, Number.parseInt(endRaw, 10));
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= total ||
    end < start
  ) {
    return "invalid";
  }
  return { start, end };
};

const readJsonBody = async (request: NodeHttp.IncomingMessage): Promise<unknown> => {
  const pieces: Array<Uint8Array> = [];
  let size = 0;
  for await (const part of request) {
    const chunk = part as Uint8Array;
    size += chunk.byteLength;
    if (size > 16 * 1024) throw new Error("request too large");
    pieces.push(chunk);
  }
  return JSON.parse(Buffer.concat(pieces).toString("utf8"));
};

const soulseek = async (path: string, init: RequestInit = {}): Promise<Response> =>
  fetch(new URL(path, config.soulseekUrl), {
    ...init,
    headers: {
      accept: "application/json",
      authorization: `Bearer ${config.soulseekToken}`,
      origin: config.soulseekUrl,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...init.headers,
    },
    signal: AbortSignal.timeout(8_000),
    redirect: "error",
  });

const server = NodeHttp.createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://acquisition.local");
  try {
    if (request.method === "GET" && url.pathname === "/health") {
      json(response, { status: "ok", service: "grace-acquisition" });
      return;
    }

    if (request.method === "GET" && url.pathname === "/catalog/search") {
      const query = (url.searchParams.get("q") ?? "").trim();
      if (query.length === 0 || query.length > MAX_QUERY_LENGTH) {
        json(response, { error: "invalid query" }, 400);
        return;
      }
      json(response, { query, results: await searchCatalog(query) });
      return;
    }

    if (request.method === "GET" && url.pathname === "/youtube/search") {
      const query = (url.searchParams.get("q") ?? "").trim();
      if (query.length === 0 || query.length > MAX_QUERY_LENGTH) {
        json(response, { error: "invalid query" }, 400);
        return;
      }
      json(response, { query, results: await searchYoutube(query) });
      return;
    }

    if (request.method === "GET" && url.pathname === "/youtube/match") {
      const artist = (url.searchParams.get("artist") ?? "").trim();
      const title = (url.searchParams.get("title") ?? "").trim();
      const durationMs = Number.parseInt(url.searchParams.get("durationMs") ?? "0", 10);
      if (title.length === 0 || artist.length + title.length > MAX_QUERY_LENGTH) {
        json(response, { error: "invalid match query" }, 400);
        return;
      }
      json(
        response,
        await matchYoutubeForSong(
          artist,
          title,
          Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0,
        ),
      );
      return;
    }

    if (request.method === "GET" && url.pathname === "/cover") {
      const target = (url.searchParams.get("url") ?? "").trim();
      if (target.length === 0 || target.length > 2048) {
        json(response, { error: "invalid cover url" }, 400);
        return;
      }
      const cover = await fetchCoverImage(target);
      response.writeHead(200, {
        "content-type": cover.contentType,
        "content-length": String(cover.data.byteLength),
        "cache-control": "public, max-age=86400",
        "x-content-type-options": "nosniff",
      });
      response.end(cover.data);
      return;
    }

    if (request.method === "GET" && url.pathname === "/lyrics") {
      const artist = (url.searchParams.get("artist") ?? "").trim();
      const title = (url.searchParams.get("title") ?? "").trim();
      const album = (url.searchParams.get("album") ?? "").trim();
      const durationMs = Number.parseInt(url.searchParams.get("durationMs") ?? "0", 10);
      if (
        artist.length === 0 ||
        title.length === 0 ||
        artist.length + title.length > MAX_QUERY_LENGTH
      ) {
        json(response, { error: "invalid lyrics query" }, 400);
        return;
      }
      json(
        response,
        await lookupLyrics(
          artist,
          title,
          album,
          Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0,
        ),
      );
      return;
    }

    const youtubeStream = /^\/youtube\/([A-Za-z0-9_-]{11})\/stream$/u.exec(url.pathname);
    if (request.method === "GET" && youtubeStream !== null) {
      const audio = await downloadYoutubeAudio(youtubeStream[1]!);
      const total = audio.data.byteLength;
      const baseHeaders: Record<string, string> = {
        "accept-ranges": "bytes",
        "cache-control": "private, no-store",
        "content-type": audio.contentType,
        "x-grace-audio-codec": audio.codec,
        "x-grace-audio-source": "youtube",
        "x-content-type-options": "nosniff",
      };
      const rangeHeader = request.headers.range;
      if (rangeHeader !== undefined) {
        const range = parseByteRange(rangeHeader, total);
        if (range === "invalid") {
          response.writeHead(416, {
            ...baseHeaders,
            "content-range": `bytes */${total}`,
          });
          response.end();
          return;
        }
        const slice = audio.data.subarray(range.start, range.end + 1);
        response.writeHead(206, {
          ...baseHeaders,
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${range.start}-${range.end}/${total}`,
        });
        response.end(slice);
        return;
      }
      response.writeHead(200, {
        ...baseHeaders,
        "content-length": String(total),
      });
      response.end(audio.data);
      return;
    }

    if (request.method === "POST" && url.pathname === "/soulseek/searches") {
      const body = (await readJsonBody(request)) as { query?: unknown };
      const query = typeof body.query === "string" ? body.query.trim() : "";
      if (query.length === 0 || query.length > MAX_QUERY_LENGTH) {
        json(response, { error: "invalid query" }, 400);
        return;
      }
      const upstream = await soulseek("/api/v0/searches", {
        method: "POST",
        body: JSON.stringify({ query, target: "global" }),
      });
      const payload: unknown = await upstream.json();
      json(response, payload, upstream.status);
      return;
    }

    const soulseekSearch = /^\/soulseek\/searches\/([A-Za-z0-9._-]{1,160})$/u.exec(url.pathname);
    if (request.method === "GET" && soulseekSearch !== null) {
      const upstream = await soulseek(`/api/v0/searches/${encodeURIComponent(soulseekSearch[1]!)}`);
      const payload: unknown = await upstream.json();
      json(response, payload, upstream.status);
      return;
    }

    if (request.method === "POST" && url.pathname === "/soulseek/transfers") {
      const body = (await readJsonBody(request)) as {
        peerUsername?: unknown;
        filename?: unknown;
      };
      if (
        typeof body.peerUsername !== "string" ||
        !SLUG.test(body.peerUsername) ||
        typeof body.filename !== "string" ||
        body.filename.length === 0 ||
        body.filename.length > 4096 ||
        body.filename.includes("\0")
      ) {
        json(response, { error: "invalid transfer target" }, 400);
        return;
      }
      const upstream = await soulseek("/api/v0/transfers", {
        method: "POST",
        body: JSON.stringify({
          direction: "download",
          peer_username: body.peerUsername,
          filename: body.filename,
        }),
      });
      const payload: unknown = await upstream.json();
      json(response, payload, upstream.status);
      return;
    }

    const transferId = /^\/soulseek\/transfers\/([A-Za-z0-9._-]{1,160})$/u.exec(url.pathname);
    if (request.method === "GET" && transferId !== null) {
      const upstream = await soulseek(`/api/v0/transfers/${encodeURIComponent(transferId[1]!)}`);
      const payload: unknown = await upstream.json();
      json(response, payload, upstream.status);
      return;
    }

    json(response, { error: "not found" }, 404);
  } catch (error) {
    if (!response.headersSent) {
      const message =
        error instanceof Error &&
        (error.message === "invalid video id" || error.message === "disallowed cover host")
          ? error.message
          : "provider unavailable";
      json(
        response,
        { error: message },
        message === "invalid video id" || message === "disallowed cover host" ? 400 : 502,
      );
    } else {
      response.destroy();
    }
  }
});

server.listen(config.port, config.host);

const shutdown = (): void => {
  server.close();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

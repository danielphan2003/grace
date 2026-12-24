// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off nodeBuiltinImport:off -- Runs the isolated provider bridge and its bounded child processes outside the Effect server runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { isSafePeerUsername } from "./LibraryImporterResolve.ts";
import { type LyricsLookupResult, lookupBestLyrics } from "./LyricsFetcher.ts";
import { rankItunesCatalogResults, resolveMetadataCandidates } from "./MetadataResolver.ts";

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

const ALLOWED_COVER_HOSTS = [
  /^is\d+-ssl\.mzstatic\.com$/u,
  /^i\.ytimg\.com$/u,
  /^lh3\.googleusercontent\.com$/u,
  /^(?:e-|c)?cdns?-images\.dzcdn\.net$/u,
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

type CachedDirectStream = {
  readonly url: string;
  readonly userAgent: string;
  readonly contentType: string;
  readonly codec: string;
  readonly contentLength?: number;
  readonly clientName: string;
  readonly expiresAt: number;
};

const DIRECT_URL_CACHE_TTL_MS = 45 * 60_000;
const VISITOR_DATA_TTL_MS = 30 * 60_000;
const YT_SEARCH_CACHE_TTL_MS = 10 * 60_000;

const youtubeAudioCache = new Map<string, CachedAudio>();
const youtubeAudioInflight = new Map<string, Promise<CachedAudio>>();
let youtubeAudioCacheBytes = 0;

const youtubeDirectUrlCache = new Map<string, CachedDirectStream>();
const youtubeDirectUrlInflight = new Map<string, Promise<CachedDirectStream | null>>();
const youtubeSearchCache = new Map<
  string,
  { readonly results: ReadonlyArray<YoutubeSearchResult>; readonly expiresAt: number }
>();
let cachedVisitorData: { readonly value: string; readonly expiresAt: number } | null = null;
let visitorDataInflight: Promise<string> | null = null;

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
  soulseekUrl: process.env.GRACE_SLSKR_URL ?? "http://127.0.0.1:5030",
  soulseekToken: process.env.GRACE_SLSKR_TOKEN ?? "",
  downloadsDir: process.env.GRACE_SLSKR_DOWNLOADS_DIR ?? "/downloads/complete",
};

const makePeerDownloadsReadable = async (peerUsername: string): Promise<void> => {
  if (!isSafePeerUsername(peerUsername)) {
    return;
  }
  const root = NodePath.join(config.downloadsDir, peerUsername);
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 8) return;
    await NodeFSP.chmod(dir, 0o755).catch(() => {});
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        await NodeFSP.chmod(full, 0o644).catch(() => {});
      }
    }
  };
  await walk(root, 0);
};

const isCompletedTransferState = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  const s = value.toLowerCase();
  return s === "succeeded" || s === "completed" || s === "complete";
};

const extractCompletedDownloadPeers = (payload: unknown): ReadonlySet<string> => {
  const peers = new Set<string>();
  const recordIfCompleted = (entry: unknown, fallbackPeer?: string): void => {
    if (typeof entry !== "object" || entry === null) return;
    const record = entry as {
      status?: unknown;
      state?: unknown;
      direction?: unknown;
      peer_username?: unknown;
      peerUsername?: unknown;
      username?: unknown;
    };
    if (typeof record.direction === "string" && record.direction.toLowerCase() !== "download") {
      return;
    }
    if (!isCompletedTransferState(record.status ?? record.state)) {
      return;
    }
    const peer =
      typeof record.peer_username === "string" && record.peer_username.length > 0
        ? record.peer_username
        : typeof record.peerUsername === "string" && record.peerUsername.length > 0
          ? record.peerUsername
          : typeof record.username === "string" && record.username.length > 0
            ? record.username
            : fallbackPeer;
    if (typeof peer === "string" && isSafePeerUsername(peer)) {
      peers.add(peer);
    }
  };

  const items = Array.isArray(payload)
    ? payload
    : typeof payload === "object" &&
        payload !== null &&
        Array.isArray((payload as { transfers?: unknown }).transfers)
      ? (payload as { transfers: ReadonlyArray<unknown> }).transfers
      : [];

  for (const entry of items) {
    if (typeof entry !== "object" || entry === null) continue;
    const group = entry as { username?: unknown; directories?: unknown };
    if (Array.isArray(group.directories)) {
      const groupUser = typeof group.username === "string" ? group.username : undefined;
      for (const dir of group.directories) {
        if (typeof dir !== "object" || dir === null) continue;
        const files = (dir as { files?: unknown }).files;
        if (!Array.isArray(files)) continue;
        for (const file of files) {
          recordIfCompleted(file, groupUser);
        }
      }
    } else {
      recordIfCompleted(entry);
    }
  }
  return peers;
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
  endpoint.searchParams.set("limit", "32");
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
  return rankItunesCatalogResults(payload.results ?? [], query, 8);
};

const parseDurationTextMs = (raw: string | undefined): number => {
  if (!raw) return 0;
  const parts = raw
    .trim()
    .split(":")
    .map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 2) return (parts[0]! * 60 + parts[1]!) * 1000;
  if (parts.length === 3) return (parts[0]! * 3600 + parts[1]! * 60 + parts[2]!) * 1000;
  return 0;
};

const extractTextFromRuns = (node: unknown): string => {
  if (typeof node !== "object" || node === null) return "";
  const rec = node as { simpleText?: unknown; runs?: ReadonlyArray<{ text?: unknown }> };
  if (typeof rec.simpleText === "string") return rec.simpleText;
  if (Array.isArray(rec.runs)) {
    return rec.runs
      .map((r) => (typeof r?.text === "string" ? r.text : ""))
      .join("")
      .trim();
  }
  return "";
};

const collectVideoRenderers = (
  node: unknown,
  out: Array<Record<string, unknown>>,
  limit: number,
): void => {
  if (out.length >= limit || node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (out.length >= limit) break;
      collectVideoRenderers(item, out, limit);
    }
    return;
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec.videoRenderer === "object" && rec.videoRenderer !== null) {
    out.push(rec.videoRenderer as Record<string, unknown>);
    return;
  }
  for (const value of Object.values(rec)) {
    if (out.length >= limit) break;
    if (typeof value === "object" && value !== null) {
      collectVideoRenderers(value, out, limit);
    }
  }
};

const searchYoutubeInnerTube = async (
  query: string,
  limit: number,
): Promise<ReadonlyArray<YoutubeSearchResult>> => {
  const response = await fetch("https://www.youtube.com/youtubei/v1/search?prettyPrint=false", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0",
      "x-youtube-client-name": "1",
      "x-youtube-client-version": "2.20260707.00.00",
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: "WEB",
          clientVersion: "2.20260707.00.00",
          hl: "en",
          gl: "US",
        },
      },
      query,
      params: "EgIQAQ%3D%3D",
    }),
    signal: AbortSignal.timeout(6_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("innertube search failed");
  const payload = (await response.json()) as {
    responseContext?: { visitorData?: unknown };
  };
  const searchVisitorData =
    typeof payload.responseContext?.visitorData === "string"
      ? payload.responseContext.visitorData
      : "";
  if (
    searchVisitorData.length > 0 &&
    (cachedVisitorData === null || cachedVisitorData.expiresAt <= Date.now())
  ) {
    cachedVisitorData = {
      value: searchVisitorData,
      expiresAt: Date.now() + VISITOR_DATA_TTL_MS,
    };
  }
  const renderers: Array<Record<string, unknown>> = [];
  collectVideoRenderers(payload, renderers, limit * 2);
  const seen = new Set<string>();
  const results: Array<YoutubeSearchResult> = [];
  for (const r of renderers) {
    const id = typeof r.videoId === "string" ? r.videoId : "";
    if (!YOUTUBE_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const title = extractTextFromRuns(r.title) || "Untitled";
    const channel =
      extractTextFromRuns(r.ownerText) || extractTextFromRuns(r.longBylineText) || "YouTube";
    const durationMs = parseDurationTextMs(extractTextFromRuns(r.lengthText));
    const thumbObj = r.thumbnail as
      | { thumbnails?: ReadonlyArray<Record<string, unknown>> }
      | undefined;
    const thumbnailUrl = pickThumbnailUrl({ thumbnails: thumbObj?.thumbnails });
    results.push({
      id,
      title,
      channel,
      durationMs,
      ...(thumbnailUrl === undefined ? {} : { thumbnailUrl }),
      webpageUrl: `https://www.youtube.com/watch?v=${id}`,
    });
    if (results.length >= limit) break;
  }
  return results;
};

const searchYoutube = async (
  query: string,
  limit = 8,
): Promise<ReadonlyArray<YoutubeSearchResult>> => {
  const clamped = Math.max(1, Math.min(limit, 10));
  const cacheKey = `${query.toLowerCase()}::${clamped}`;
  const now = Date.now();
  const cached = youtubeSearchCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > now) {
    return cached.results;
  }
  try {
    const fastResults = await searchYoutubeInnerTube(query, clamped);
    if (fastResults.length > 0) {
      if (youtubeSearchCache.size >= 128) {
        const oldest = youtubeSearchCache.keys().next().value;
        if (oldest !== undefined) youtubeSearchCache.delete(oldest);
      }
      youtubeSearchCache.set(cacheKey, {
        results: fastResults,
        expiresAt: now + YT_SEARCH_CACHE_TTL_MS,
      });
      return fastResults;
    }
  } catch {
    // Fall back to yt-dlp below.
  }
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
  const results = (payload.entries ?? [])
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
  if (results.length > 0) {
    youtubeSearchCache.set(cacheKey, {
      results,
      expiresAt: Date.now() + YT_SEARCH_CACHE_TTL_MS,
    });
  }
  return results;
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
  const best = ranked[0] ?? null;
  if (best !== null) {
    // Pre-resolve direct googlevideo.com URL so playback starts with near-zero TTFB.
    void resolveDirectYoutubeStream(best.id).catch(() => {});
  }
  return { best, candidates: ranked };
};

type InnerTubeClientProfile = {
  readonly name: string;
  readonly clientName: string;
  readonly clientVersion: string;
  readonly clientId: string;
  readonly userAgent: string;
  readonly clientContext: Readonly<Record<string, unknown>>;
};

// Tokenless high-speed clients modeled after Metrolist / InnerTubeX.
const INNERTUBE_PROFILES: ReadonlyArray<InnerTubeClientProfile> = [
  {
    name: "VISIONOS",
    clientName: "VISIONOS",
    clientVersion: "1.02",
    clientId: "101",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
    clientContext: {
      clientName: "VISIONOS",
      clientVersion: "1.02",
      osName: "visionOS",
      osVersion: "26.5.23O471",
      deviceMake: "Apple",
      deviceModel: "RealityDevice17,1",
      hl: "en",
      gl: "US",
    },
  },
  {
    name: "ANDROID_VR",
    clientName: "ANDROID_VR",
    clientVersion: "1.65.10",
    clientId: "28",
    userAgent:
      "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
    clientContext: {
      clientName: "ANDROID_VR",
      clientVersion: "1.65.10",
      osName: "Android",
      osVersion: "12L",
      deviceMake: "Oculus",
      deviceModel: "Quest 3",
      androidSdkVersion: 32,
      userAgent:
        "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
      hl: "en",
      gl: "US",
    },
  },
  {
    name: "IOS",
    clientName: "IOS",
    clientVersion: "20.10.4",
    clientId: "5",
    userAgent: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
    clientContext: {
      clientName: "IOS",
      clientVersion: "20.10.4",
      deviceMake: "Apple",
      deviceModel: "iPhone16,2",
      osName: "iPhone",
      osVersion: "18.3.2.22D82",
      hl: "en",
      gl: "US",
    },
  },
];

const getVisitorData = async (): Promise<string> => {
  const now = Date.now();
  if (cachedVisitorData !== null && cachedVisitorData.expiresAt > now) {
    return cachedVisitorData.value;
  }
  if (visitorDataInflight !== null) return visitorDataInflight;
  visitorDataInflight = (async (): Promise<string> => {
    try {
      const response = await fetch(
        "https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": INNERTUBE_PROFILES[1]!.userAgent,
            "x-youtube-client-name": INNERTUBE_PROFILES[1]!.clientId,
            "x-youtube-client-version": INNERTUBE_PROFILES[1]!.clientVersion,
          },
          body: JSON.stringify({
            context: {
              client: {
                clientName: INNERTUBE_PROFILES[1]!.clientName,
                clientVersion: INNERTUBE_PROFILES[1]!.clientVersion,
                hl: "en",
                gl: "US",
              },
            },
          }),
          signal: AbortSignal.timeout(5_000),
          redirect: "error",
        },
      );
      if (!response.ok) return "";
      const payload = (await response.json()) as {
        responseContext?: { visitorData?: unknown };
      };
      const value =
        typeof payload.responseContext?.visitorData === "string"
          ? payload.responseContext.visitorData
          : "";
      if (value.length > 0) {
        cachedVisitorData = { value, expiresAt: Date.now() + VISITOR_DATA_TTL_MS };
      }
      return value;
    } catch {
      return "";
    } finally {
      visitorDataInflight = null;
    }
  })();
  return visitorDataInflight;
};

const resolveDirectYoutubeStream = async (
  id: string,
  skipClients?: ReadonlySet<string>,
): Promise<CachedDirectStream | null> => {
  if (!YOUTUBE_ID.test(id)) return null;
  const now = Date.now();
  const cached = youtubeDirectUrlCache.get(id);
  if (
    cached !== undefined &&
    cached.expiresAt > now &&
    (skipClients === undefined || !skipClients.has(cached.clientName))
  ) {
    return cached;
  }
  if (skipClients === undefined) {
    const inflight = youtubeDirectUrlInflight.get(id);
    if (inflight !== undefined) return inflight;
  }

  const job = (async (): Promise<CachedDirectStream | null> => {
    const visitorData = await getVisitorData();
    for (const profile of INNERTUBE_PROFILES) {
      if (skipClients?.has(profile.name)) continue;
      try {
        const response = await fetch(
          "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "user-agent": profile.userAgent,
              "x-youtube-client-name": profile.clientId,
              "x-youtube-client-version": profile.clientVersion,
            },
            body: JSON.stringify({
              context: {
                client: {
                  ...profile.clientContext,
                  ...(visitorData.length > 0 ? { visitorData } : {}),
                },
              },
              videoId: id,
              contentCheckOk: true,
              racyCheckOk: true,
            }),
            signal: AbortSignal.timeout(6_000),
            redirect: "error",
          },
        );
        if (!response.ok) continue;
        const payload = (await response.json()) as {
          playabilityStatus?: { status?: string };
          streamingData?: {
            adaptiveFormats?: ReadonlyArray<{
              url?: unknown;
              mimeType?: unknown;
              bitrate?: unknown;
              contentLength?: unknown;
            }>;
          };
        };
        if (payload.playabilityStatus?.status !== "OK") continue;
        const formats = (payload.streamingData?.adaptiveFormats ?? [])
          .filter(
            (f) =>
              typeof f.url === "string" &&
              f.url.startsWith("https://") &&
              typeof f.mimeType === "string" &&
              f.mimeType.startsWith("audio/"),
          )
          .sort((a, b) => {
            const aOpus = (a.mimeType as string).includes("opus") ? 1 : 0;
            const bOpus = (b.mimeType as string).includes("opus") ? 1 : 0;
            if (bOpus !== aOpus) return bOpus - aOpus;
            const aRate = typeof a.bitrate === "number" ? a.bitrate : 0;
            const bRate = typeof b.bitrate === "number" ? b.bitrate : 0;
            return bRate - aRate;
          });
        const best = formats[0];
        if (best === undefined) continue;
        const rawMime = best.mimeType as string;
        const isWebm = rawMime.includes("webm");
        const contentType = isWebm
          ? "audio/webm"
          : rawMime.includes("mp4")
            ? "audio/mp4"
            : "audio/webm";
        const codec = rawMime.includes("opus")
          ? "opus"
          : rawMime.includes("mp4a")
            ? "aac"
            : isWebm
              ? "opus"
              : "aac";
        const parsedLen =
          typeof best.contentLength === "string"
            ? Number.parseInt(best.contentLength, 10)
            : typeof best.contentLength === "number"
              ? best.contentLength
              : Number.NaN;
        const entry: CachedDirectStream = {
          url: best.url as string,
          userAgent: profile.userAgent,
          contentType,
          codec,
          ...(Number.isFinite(parsedLen) && parsedLen > 0 ? { contentLength: parsedLen } : {}),
          clientName: profile.name,
          expiresAt: Date.now() + DIRECT_URL_CACHE_TTL_MS,
        };
        if (youtubeDirectUrlCache.size >= 128) {
          const oldest = youtubeDirectUrlCache.keys().next().value;
          if (oldest !== undefined) youtubeDirectUrlCache.delete(oldest);
        }
        youtubeDirectUrlCache.set(id, entry);
        return entry;
      } catch {
        continue;
      }
    }
    return null;
  })();

  if (skipClients === undefined) {
    youtubeDirectUrlInflight.set(id, job);
  }
  try {
    return await job;
  } finally {
    if (skipClients === undefined) {
      youtubeDirectUrlInflight.delete(id);
    }
  }
};

const YT_FIRST_CHUNK_BYTES = 512 * 1024;
const YT_STREAM_CHUNK_BYTES = 1024 * 1024;

const parseByteRangeHeader = (
  header: string | undefined,
  total: number,
):
  | { readonly kind: "full"; readonly start: number; readonly end: number }
  | { readonly kind: "partial"; readonly start: number; readonly end: number }
  | { readonly kind: "unsatisfiable" } => {
  if (header === undefined || header.trim().length === 0) {
    return { kind: "full", start: 0, end: total - 1 };
  }
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header.trim());
  if (match === null) {
    return { kind: "full", start: 0, end: total - 1 };
  }
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart.length === 0 && rawEnd.length > 0) {
    const suffix = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
    return { kind: "partial", start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number.parseInt(rawStart, 10);
  const end = rawEnd.length > 0 ? Math.min(Number.parseInt(rawEnd, 10), total - 1) : total - 1;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= total ||
    start > end
  ) {
    return { kind: "unsatisfiable" };
  }
  return { kind: "partial", start, end };
};

const pipeWebBodyToResponse = async (
  body: ReadableStream<Uint8Array>,
  response: NodeHttp.ServerResponse,
  signal: AbortSignal,
): Promise<boolean> => {
  const reader = body.getReader();
  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (!signal.aborted && !response.writableEnded) {
      const { done, value } = await reader.read();
      if (done) return true;
      if (value === undefined || value.byteLength === 0) continue;
      if (!response.write(value)) {
        await new Promise<void>((resolve) => {
          const onDone = (): void => {
            response.off("drain", onDone);
            response.off("close", onDone);
            signal.removeEventListener("abort", onDone);
            resolve();
          };
          response.once("drain", onDone);
          response.once("close", onDone);
          signal.addEventListener("abort", onDone, { once: true });
        });
      }
    }
    return !signal.aborted;
  } catch {
    return false;
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
};

const proxyDirectYoutubeStream = async (
  id: string,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
): Promise<boolean> => {
  const skipped = new Set<string>();
  const clientAbort = new AbortController();
  const onClientClose = (): void => {
    if (!response.writableEnded) {
      clientAbort.abort();
    }
  };
  response.once("close", onClientClose);

  try {
    for (let attempt = 0; attempt < INNERTUBE_PROFILES.length; attempt++) {
      if (clientAbort.signal.aborted) return true;
      const resolved = await resolveDirectYoutubeStream(id, skipped.size > 0 ? skipped : undefined);
      if (resolved === null) return false;

      const total = resolved.contentLength;
      if (total !== undefined && total > 0) {
        const range = parseByteRangeHeader(
          typeof request.headers.range === "string" ? request.headers.range : undefined,
          total,
        );
        if (range.kind === "unsatisfiable") {
          response.writeHead(416, {
            "content-range": `bytes */${total}`,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
          });
          response.end();
          return true;
        }

        const firstSliceEnd = Math.min(range.end, range.start + YT_FIRST_CHUNK_BYTES - 1);
        let firstUpstream: Response;
        try {
          firstUpstream = await fetch(resolved.url, {
            headers: {
              "user-agent": resolved.userAgent,
              accept: "*/*",
              range: `bytes=${range.start}-${firstSliceEnd}`,
            },
            signal: AbortSignal.any([clientAbort.signal, AbortSignal.timeout(15_000)]),
          });
        } catch {
          if (clientAbort.signal.aborted) return true;
          youtubeDirectUrlCache.delete(id);
          skipped.add(resolved.clientName);
          continue;
        }

        if (
          firstUpstream.status === 403 ||
          firstUpstream.status === 410 ||
          (firstUpstream.status !== 200 && firstUpstream.status !== 206) ||
          firstUpstream.body === null
        ) {
          void firstUpstream.body?.cancel().catch(() => {});
          youtubeDirectUrlCache.delete(id);
          skipped.add(resolved.clientName);
          continue;
        }

        const outHeaders: Record<string, string> = {
          "accept-ranges": "bytes",
          "cache-control": "private, no-store",
          "content-type": resolved.contentType,
          "content-length": String(range.end - range.start + 1),
          "x-grace-audio-codec": resolved.codec,
          "x-grace-audio-source": "youtube",
          "x-grace-youtube-client": resolved.clientName,
          "x-content-type-options": "nosniff",
        };
        if (range.kind === "partial") {
          outHeaders["content-range"] = `bytes ${range.start}-${range.end}/${total}`;
        }
        response.writeHead(range.kind === "partial" ? 206 : 200, outHeaders);

        const firstOk = await pipeWebBodyToResponse(
          firstUpstream.body,
          response,
          clientAbort.signal,
        );
        if (!firstOk) {
          if (!response.writableEnded) response.destroy();
          return true;
        }

        // Stream remaining bytes in bounded 1 MiB slices so googlevideo never throttles.
        let offset = firstSliceEnd + 1;
        while (offset <= range.end && !clientAbort.signal.aborted && !response.writableEnded) {
          const sliceEnd = Math.min(range.end, offset + YT_STREAM_CHUNK_BYTES - 1);
          try {
            const nextUpstream = await fetch(resolved.url, {
              headers: {
                "user-agent": resolved.userAgent,
                accept: "*/*",
                range: `bytes=${offset}-${sliceEnd}`,
              },
              signal: AbortSignal.any([clientAbort.signal, AbortSignal.timeout(15_000)]),
            });
            if (
              (nextUpstream.status !== 200 && nextUpstream.status !== 206) ||
              nextUpstream.body === null
            ) {
              void nextUpstream.body?.cancel().catch(() => {});
              response.destroy();
              return true;
            }
            const ok = await pipeWebBodyToResponse(nextUpstream.body, response, clientAbort.signal);
            if (!ok) {
              if (!response.writableEnded) response.destroy();
              return true;
            }
            offset = sliceEnd + 1;
          } catch {
            if (!response.writableEnded) response.destroy();
            return true;
          }
        }
        if (!response.writableEnded) response.end();
        return true;
      }

      // Fallback when InnerTube omitted contentLength: single request with forwarded Range.
      const headers: Record<string, string> = {
        "user-agent": resolved.userAgent,
        accept: "*/*",
      };
      if (typeof request.headers.range === "string") {
        headers.range = request.headers.range;
      }
      try {
        const upstream = await fetch(resolved.url, {
          headers,
          signal: AbortSignal.any([clientAbort.signal, AbortSignal.timeout(30_000)]),
        });
        if (
          upstream.status === 403 ||
          upstream.status === 410 ||
          (upstream.status !== 200 && upstream.status !== 206) ||
          upstream.body === null
        ) {
          void upstream.body?.cancel().catch(() => {});
          youtubeDirectUrlCache.delete(id);
          skipped.add(resolved.clientName);
          continue;
        }
        const outHeaders: Record<string, string> = {
          "accept-ranges": "bytes",
          "cache-control": "private, no-store",
          "content-type": resolved.contentType,
          "x-grace-audio-codec": resolved.codec,
          "x-grace-audio-source": "youtube",
          "x-grace-youtube-client": resolved.clientName,
          "x-content-type-options": "nosniff",
        };
        const contentLength = upstream.headers.get("content-length");
        if (contentLength !== null) outHeaders["content-length"] = contentLength;
        const contentRange = upstream.headers.get("content-range");
        if (contentRange !== null) outHeaders["content-range"] = contentRange;
        response.writeHead(upstream.status, outHeaders);
        await pipeWebBodyToResponse(upstream.body, response, clientAbort.signal);
        if (!response.writableEnded) response.end();
        return true;
      } catch {
        if (clientAbort.signal.aborted) return true;
        youtubeDirectUrlCache.delete(id);
        skipped.add(resolved.clientName);
      }
    }
    return false;
  } finally {
    response.off("close", onClientClose);
  }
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

  const result = await lookupBestLyrics(artist, title, album, durationSec).catch(
    (): LyricsLookupResult => ({
      level: "none",
      extension: null,
      content: null,
      source: null,
    }),
  );

  // Keep empty results on a short TTL so transient failures recover quickly.
  const cacheTtlMs = result.level === "none" ? 60_000 : LYRICS_CACHE_TTL_MS;
  lyricsCache.set(cacheKey, { result, expiresAt: Date.now() + cacheTtlMs });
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

    if (request.method === "POST" && url.pathname === "/metadata/candidates") {
      const body = (await readJsonBody(request)) as {
        title?: unknown;
        artist?: unknown;
        album?: unknown;
        albumArtist?: unknown;
        durationMs?: unknown;
        query?: unknown;
        limit?: unknown;
      };
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 200) : "";
      const artist = typeof body.artist === "string" ? body.artist.trim().slice(0, 200) : "";
      const album = typeof body.album === "string" ? body.album.trim().slice(0, 200) : "";
      const albumArtist =
        typeof body.albumArtist === "string" ? body.albumArtist.trim().slice(0, 200) : "";
      const query =
        typeof body.query === "string" ? body.query.trim().slice(0, MAX_QUERY_LENGTH) : "";
      const durationMs =
        typeof body.durationMs === "number" &&
        Number.isFinite(body.durationMs) &&
        body.durationMs > 0
          ? Math.round(body.durationMs)
          : undefined;
      const limit =
        typeof body.limit === "number" && Number.isInteger(body.limit) && body.limit > 0
          ? Math.min(body.limit, 25)
          : undefined;
      if (query.length === 0 && title.length === 0 && artist.length === 0) {
        json(response, { error: "invalid metadata query" }, 400);
        return;
      }
      const result = await resolveMetadataCandidates({
        ...(title ? { title } : {}),
        ...(artist ? { artist } : {}),
        ...(album ? { album } : {}),
        ...(albumArtist ? { albumArtist } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(query ? { query } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      json(response, result);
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
      const videoId = youtubeStream[1]!;
      const cachedFull = youtubeAudioCache.get(videoId);
      if (cachedFull === undefined || cachedFull.expiresAt <= Date.now()) {
        const streamed = await proxyDirectYoutubeStream(videoId, request, response);
        if (streamed) return;
      }
      const audio = await downloadYoutubeAudio(videoId);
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

    if (request.method === "GET" && url.pathname === "/soulseek/transfers") {
      const upstream = await soulseek("/api/v0/transfers");
      const payload: unknown = await upstream.json();
      for (const peer of extractCompletedDownloadPeers(payload)) {
        await makePeerDownloadsReadable(peer);
      }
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
        !isSafePeerUsername(body.peerUsername) ||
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
      if (typeof payload === "object" && payload !== null) {
        const record = payload as {
          status?: unknown;
          state?: unknown;
          peer_username?: unknown;
          peerUsername?: unknown;
          username?: unknown;
        };
        const peerName =
          typeof record.peer_username === "string"
            ? record.peer_username
            : typeof record.peerUsername === "string"
              ? record.peerUsername
              : typeof record.username === "string"
                ? record.username
                : body.peerUsername;
        if (isCompletedTransferState(record.status ?? record.state)) {
          await makePeerDownloadsReadable(peerName);
        }
      }
      json(response, payload, upstream.status);
      return;
    }

    const transferId = /^\/soulseek\/transfers\/([A-Za-z0-9._-]{1,160})$/u.exec(url.pathname);
    if (request.method === "GET" && transferId !== null) {
      const upstream = await soulseek(`/api/v0/transfers/${encodeURIComponent(transferId[1]!)}`);
      const payload: unknown = await upstream.json();
      if (typeof payload === "object" && payload !== null) {
        const record = payload as {
          status?: unknown;
          state?: unknown;
          peer_username?: unknown;
          peerUsername?: unknown;
          username?: unknown;
        };
        const peerName =
          typeof record.peer_username === "string"
            ? record.peer_username
            : typeof record.peerUsername === "string"
              ? record.peerUsername
              : typeof record.username === "string"
                ? record.username
                : undefined;
        if (
          isCompletedTransferState(record.status ?? record.state) &&
          typeof peerName === "string"
        ) {
          await makePeerDownloadsReadable(peerName);
        }
      }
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

export function startAcquisitionServer(): void {
  server.listen(config.port, config.host, () => {
    void getVisitorData().catch(() => {});
  });

  const shutdown = (): void => {
    server.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (import.meta.main) {
  startAcquisitionServer();
}

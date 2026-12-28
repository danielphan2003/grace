// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off nodeBuiltinImport:off globalConsole:off -- Runs the isolated provider bridge and its bounded child processes outside the Effect server runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  AcoustIdProvider,
  AcrCloudProvider,
  AuddProvider,
  ProviderRegistry,
  RecognitionRateLimitedError,
  RecognitionService,
  ShazamProvider,
  supportsAudio,
  type RemoteRecognitionCredentials,
} from "@grace/providers";
import { createSoulseekProvider } from "@grace/providers/soulseek";
import {
  createBgutilPotSession,
  MANAGED_TOOLS,
  ToolManager,
  type ManagedTool,
} from "@grace/providers/tools";
import {
  YoutubeVideoUnavailableError,
  type YoutubeProvider,
  type YoutubeSearchResult,
} from "@grace/providers/youtube";
import { defaultGraceDataDir } from "../cli/NodeConfig.ts";
import { asJsonRecord, isRequestBodyTooLargeError, readJsonBody } from "./LibraryImporter.ts";
import { isSafePeerUsername } from "./LibraryImporterResolve.ts";
import {
  type LyricsLookupResult,
  type LyricsSearchCandidate,
  isBetterLyricsResult,
  lookupBestLyrics,
  searchLyricsCandidates,
} from "./LyricsFetcher.ts";
import {
  type ExternalAlbumMetadata,
  type ExternalArtistMetadata,
  fetchAlbumMetadata,
  fetchArtistMetadata,
  METADATA_BACKGROUND_ENRICHMENT_DEADLINE_MS,
  parseMetadataEnrichmentDeadlineMs,
} from "./ArtistAlbumMetadata.ts";
import {
  inferItunesCountries,
  type MetadataLookupResult,
  rankItunesCatalogResults,
  resolveMetadataCandidates,
} from "./MetadataResolver.ts";

type CatalogSong = {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly artworkUrl?: string;
  readonly artworkThumbUrl?: string;
  readonly releaseYear?: number;
  readonly youtubeVideoId?: string;
};

class InvalidVideoIdError extends Schema.TaggedError<InvalidVideoIdError>()("InvalidVideoIdError", {
  videoId: Schema.String,
}) {
  override get message(): string {
    return "invalid video id";
  }
}

const CoverFetchFailureReason = Schema.Literals([
  "disallowed_host",
  "not_found",
  "too_large",
  "invalid_content_type",
  "empty_body",
  "upstream_failed",
]);
type CoverFetchFailureReason = typeof CoverFetchFailureReason.Type;

class CoverFetchError extends Schema.TaggedError<CoverFetchError>()("CoverFetchError", {
  reason: CoverFetchFailureReason,
}) {
  override get message(): string {
    return this.reason;
  }
}

const isInvalidVideoIdError = Schema.is(InvalidVideoIdError);
const isCoverFetchError = Schema.is(CoverFetchError);

const coverFetchErrorResponse = (
  reason: CoverFetchFailureReason,
): { readonly status: number; readonly error: string } => {
  switch (reason) {
    case "disallowed_host":
      return { status: 400, error: "disallowed cover host" };
    case "not_found":
      return { status: 404, error: "cover not found" };
    case "too_large":
      return { status: 413, error: "cover too large" };
    case "invalid_content_type":
      return { status: 415, error: "invalid cover content type" };
    case "empty_body":
    case "upstream_failed":
      return { status: 502, error: "provider unavailable" };
  }
};

const respondForAcquisitionError = (response: NodeHttp.ServerResponse, error: unknown): void => {
  if (error instanceof YoutubeVideoUnavailableError) {
    response.writeHead(410, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-grace-youtube-unplayable": "1",
      "x-content-type-options": "nosniff",
    });
    response.end(
      JSON.stringify({
        error: "video unavailable",
        permanent: true,
        reason: error.reason,
      }),
    );
    return;
  }
  if (isInvalidVideoIdError(error)) {
    json(response, { error: "invalid video id" }, 400);
    return;
  }
  if (isCoverFetchError(error)) {
    const mapped = coverFetchErrorResponse(error.reason);
    json(response, { error: mapped.error }, mapped.status);
    return;
  }
  if (isRequestBodyTooLargeError(error)) {
    json(response, { error: "payload too large" }, 413);
    return;
  }
  json(response, { error: "provider unavailable" }, 502);
};

const MAX_QUERY_LENGTH = 200;

const metadataEnrichmentDeadlineMs = (): number =>
  parseMetadataEnrichmentDeadlineMs(process.env.GRACE_METADATA_ENRICHMENT_DEADLINE_MS);
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const MAX_AUDIO_CACHE_BYTES = 96 * 1024 * 1024;
const MAX_DISK_AUDIO_CACHE_BYTES = 2 * 1024 * 1024 * 1024;
const DISK_AUDIO_CACHE_TTL_MS = 30 * 24 * 60 * 60_000;
const AUDIO_CACHE_TTL_MS = 15 * 60_000;
const YOUTUBE_AUDIO_CACHE_CONTROL = "private, max-age=86400";
const MAX_COVER_BYTES = 8 * 1024 * 1024;
const MAX_COVER_CACHE_BYTES = 32 * 1024 * 1024;
const COVER_CACHE_TTL_MS = 60 * 60_000;
const LYRICS_CACHE_TTL_MS = 30 * 60_000;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/u;
const DEFAULT_YOUTUBE_AUDIO_FORMAT = "bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio";

const ALLOWED_COVER_HOSTS = [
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
  "lyric video",
  "eng sub",
  "english sub",
  "sub espanol",
  "traducida",
  "han rom eng",
  "piano",
  "instrumental",
  "string version",
  "strings",
  "acoustic",
  "orchestral",
  "remix",
  "mashup",
  "tribute",
  "music box",
  "lullaby",
  "chiptune",
  "8 bit",
  "lo fi",
  "lofi",
  "rearrangement",
  "가사번역",
  "가사",
  "번역",
  "해석",
  "자막",
  "和訳",
  "歌詞",
  "中字",
];

const UNWANTED_YT_PENALTY = 80;
const MIN_AUTOMATIC_MATCH_SCORE = 20;

type CachedAudio = {
  readonly data: Buffer;
  readonly contentType: string;
  readonly codec: string;
  readonly itag?: string;
  readonly expiresAt: number;
};

type CachedDiskAudio = {
  readonly path: string;
  readonly size: number;
  readonly contentType: string;
  readonly codec: string;
  readonly itag?: string;
};

type CachedCover = {
  readonly data: Buffer;
  readonly contentType: string;
  readonly expiresAt: number;
};

const YT_SEARCH_CACHE_TTL_MS = 10 * 60_000;

const youtubeAudioCache = new Map<string, CachedAudio>();
const youtubeAudioInflight = new Map<string, Promise<CachedAudio>>();
const youtubeAudioInflightKey = (id: string, formatId?: string): string =>
  formatId === undefined ? id : `${id}:${formatId}`;
let youtubeAudioCacheBytes = 0;

const artistMetadataInflight = new Map<string, Promise<ExternalArtistMetadata>>();
const albumMetadataInflight = new Map<string, Promise<ExternalAlbumMetadata>>();
const coverInflight = new Map<string, Promise<CachedCover>>();

const runSingleFlight = async <T>(
  inflight: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
): Promise<T> => {
  const existing = inflight.get(key);
  if (existing !== undefined) return existing;
  const job = (async () => await load())();
  inflight.set(key, job);
  try {
    return await job;
  } finally {
    if (inflight.get(key) === job) {
      inflight.delete(key);
    }
  }
};

const youtubeSearchCache = new Map<
  string,
  { readonly results: ReadonlyArray<YoutubeSearchResult>; readonly expiresAt: number }
>();
const CATALOG_SEARCH_CACHE_TTL_MS = 10 * 60_000;
const METADATA_CANDIDATES_CACHE_TTL_MS = 10 * 60_000;
const MAX_CATALOG_SEARCH_CACHE_ENTRIES = 128;
const MAX_METADATA_CANDIDATES_CACHE_ENTRIES = 128;
const catalogSearchCache = new Map<
  string,
  { readonly results: ReadonlyArray<CatalogSong>; readonly expiresAt: number }
>();
const catalogSearchInflight = new Map<string, Promise<ReadonlyArray<CatalogSong>>>();
const metadataCandidatesCache = new Map<
  string,
  { readonly result: MetadataLookupResult; readonly expiresAt: number }
>();
const metadataCandidatesInflight = new Map<string, Promise<MetadataLookupResult>>();
const coverCache = new Map<string, CachedCover>();
let coverCacheBytes = 0;

const lyricsCache = new Map<
  string,
  { readonly result: LyricsLookupResult; readonly expiresAt: number; readonly token: symbol }
>();
const lyricsInflight = new Map<
  string,
  { readonly promise: Promise<LyricsLookupResult>; readonly listeners: Set<() => void> }
>();

/** @internal */
export const resetLyricsCacheForTest = (): void => {
  lyricsCache.clear();
  lyricsInflight.clear();
};

const setBoundedTtlEntry = <K, V extends { readonly expiresAt: number }>(
  cache: Map<K, V>,
  key: K,
  entry: V,
  now: number,
  maxEntries: number,
): void => {
  cache.delete(key);
  for (const [oldKey, oldEntry] of cache) {
    if (oldEntry.expiresAt <= now) cache.delete(oldKey);
  }
  while (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  cache.set(key, entry);
};

const setByteBoundedCacheEntry = <
  K,
  V extends { readonly data: { readonly byteLength: number }; readonly expiresAt: number },
>(
  cache: Map<K, V>,
  key: K,
  entry: V,
  currentBytes: number,
  maxBytes: number,
  now: number,
): number => {
  const existing = cache.get(key);
  if (existing !== undefined) {
    cache.delete(key);
    currentBytes -= existing.data.byteLength;
  }
  for (const [oldKey, oldEntry] of cache) {
    if (oldEntry.expiresAt > now) continue;
    cache.delete(oldKey);
    currentBytes -= oldEntry.data.byteLength;
  }
  while (cache.size > 0 && currentBytes + entry.data.byteLength > maxBytes) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldest !== undefined) currentBytes -= oldest.data.byteLength;
  }
  if (entry.data.byteLength <= maxBytes) {
    cache.set(key, entry);
    currentBytes += entry.data.byteLength;
  }
  return currentBytes;
};

const LYRICS_CANDIDATE_CACHE_TTL_MS = 15 * 60_000;
const MAX_LYRICS_CANDIDATE_CACHE = 256;
const lyricsCandidateCache = new Map<
  string,
  { readonly candidate: LyricsSearchCandidate; readonly expiresAt: number }
>();

const cacheLyricsCandidates = (candidates: ReadonlyArray<LyricsSearchCandidate>): void => {
  const now = Date.now();
  const expiresAt = now + LYRICS_CANDIDATE_CACHE_TTL_MS;
  for (const candidate of candidates) {
    setBoundedTtlEntry(
      lyricsCandidateCache,
      candidate.id,
      { candidate, expiresAt },
      now,
      MAX_LYRICS_CANDIDATE_CACHE,
    );
  }
};

const config = {
  host: process.env.GRACE_ACQUISITION_HOST ?? "127.0.0.1",
  port: Number.parseInt(process.env.GRACE_ACQUISITION_PORT ?? "5031", 10),
  downloadsDir: process.env.GRACE_SLSKR_DOWNLOADS_DIR ?? "/downloads/complete",
  youtubeCacheDir: process.env.GRACE_YOUTUBE_CACHE_DIR ?? "/tmp/grace-youtube-cache",
};

const tools = new ToolManager(process.env.GRACE_TOOLS_DATA_DIR?.trim() || defaultGraceDataDir());
// oxlint-disable-next-line grace/no-global-process-runtime -- Acquisition daemon selects managed tool release assets for the host architecture.
const HOST_ARCH = process.arch;

const resolveBgutilPot = async (): Promise<string | undefined> => {
  const managed = await tools.resolveExecutable("bgutil-pot");
  if (managed) return managed;
  const envPath = process.env.GRACE_BGUTIL_POT_PATH?.trim();
  if (envPath) {
    const resolved = NodePath.resolve(envPath);
    if ((await NodeFSP.stat(resolved).catch(() => null))?.isFile()) return resolved;
  }
  return Bun.which("bgutil-pot") ?? undefined;
};

let youtubeInstance: YoutubeProvider | undefined;
let youtubePromise: Promise<YoutubeProvider> | undefined;

const getYoutube = (): Promise<YoutubeProvider> => {
  if (youtubePromise !== undefined) return youtubePromise;
  youtubePromise = import("@grace/providers/youtube")
    .then((mod) => {
      const poTokenMinter = new mod.PoTokenMinter(async () => {
        const bgutilPot = await resolveBgutilPot();
        if (bgutilPot) {
          try {
            return await createBgutilPotSession(bgutilPot);
          } catch {
            // Fall through to the in-process BotGuard sandbox when bgutil-pot fails.
          }
        }
        return mod.initializeBotGuard(mod.timedYoutubeFetch);
      });
      const instance = new mod.YoutubeProvider(mod.timedYoutubeFetch, poTokenMinter);
      youtubeInstance = instance;
      void instance.tokens.start();
      return instance;
    })
    .catch((error) => {
      youtubePromise = undefined;
      throw error;
    });
  return youtubePromise;
};

const soulseek = createSoulseekProvider(process.env, config.downloadsDir);
const buildRecognitionProviders = (overrides?: RemoteRecognitionCredentials) => {
  const acrHost = overrides?.acrcloud?.host ?? process.env.GRACE_ACRCLOUD_HOST;
  const acrKey = overrides?.acrcloud?.accessKey ?? process.env.GRACE_ACRCLOUD_ACCESS_KEY;
  const acrSecret = overrides?.acrcloud?.accessSecret ?? process.env.GRACE_ACRCLOUD_ACCESS_SECRET;
  const auddToken = overrides?.audd?.token ?? process.env.GRACE_AUDD_TOKEN;
  const acoustToken = overrides?.acoustid?.token ?? process.env.GRACE_ACOUSTID_TOKEN;
  return [
    new ShazamProvider(),
    acrHost && acrKey && acrSecret
      ? new AcrCloudProvider(acrHost, acrKey, acrSecret)
      : new AcrCloudProvider(),
    new AuddProvider(auddToken),
    new AcoustIdProvider(acoustToken),
  ];
};
const recognitionProviders = buildRecognitionProviders();

const parseRemoteRecognitionCredentials = (
  raw: unknown,
): RemoteRecognitionCredentials | undefined => {
  if (!Predicate.isObject(raw)) return undefined;
  const obj = raw;
  const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  const acrRaw = Predicate.isObject(obj.acrcloud) ? obj.acrcloud : undefined;
  const acrHost = str(acrRaw?.host);
  const acrKey = str(acrRaw?.accessKey);
  const acrSecret = str(acrRaw?.accessSecret);
  const acrcloud =
    acrHost && acrKey && acrSecret
      ? { host: acrHost, accessKey: acrKey, accessSecret: acrSecret }
      : undefined;
  const auddRaw = Predicate.isObject(obj.audd) ? obj.audd : undefined;
  const auddToken = str(auddRaw?.token);
  const audd = auddToken ? { token: auddToken } : undefined;
  const acoustRaw = Predicate.isObject(obj.acoustid) ? obj.acoustid : undefined;
  const acoustToken = str(acoustRaw?.token);
  const acoustid = acoustToken ? { token: acoustToken } : undefined;
  if (!acrcloud && !audd && !acoustid) return undefined;
  return {
    ...(acrcloud ? { acrcloud } : {}),
    ...(audd ? { audd } : {}),
    ...(acoustid ? { acoustid } : {}),
  };
};

const recognitionForRequest = (
  overrides: RemoteRecognitionCredentials | undefined,
): RecognitionService => {
  if (!overrides) return recognition;
  return new RecognitionService(
    new ProviderRegistry("server", buildRecognitionProviders(overrides)),
  );
};
const recognition = new RecognitionService(new ProviderRegistry("server", recognitionProviders));

const optionalYtDlp = async () => {
  const managed = await tools.resolveExecutable("yt-dlp");
  if (managed) return managed;
  const path = process.env.GRACE_YTDLP_PATH?.trim();
  if (!path) return undefined;
  const executable = NodePath.resolve(path);
  return (await NodeFSP.stat(executable).catch(() => null))?.isFile() ? executable : undefined;
};

const PEER_READABLE_CACHE_LIMIT = 20_000;
const peerReadableDirMtimes = new Map<string, number>();
const peerReadableProcessedPaths = new Set<string>();

const setBoundedMapEntry = <K, V>(map: Map<K, V>, key: K, value: V): void => {
  map.delete(key);
  map.set(key, value);
  while (map.size > PEER_READABLE_CACHE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
};

const addBoundedSetEntry = <T>(set: Set<T>, value: T): void => {
  set.delete(value);
  set.add(value);
  while (set.size > PEER_READABLE_CACHE_LIMIT) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
};

const evictPeerReadableSubtree = (dir: string): void => {
  peerReadableDirMtimes.delete(dir);
  peerReadableProcessedPaths.delete(dir);
  const prefix = dir.endsWith(NodePath.sep) ? dir : dir + NodePath.sep;
  for (const key of peerReadableDirMtimes.keys()) {
    if (key.startsWith(prefix)) peerReadableDirMtimes.delete(key);
  }
  for (const key of peerReadableProcessedPaths) {
    if (key.startsWith(prefix)) peerReadableProcessedPaths.delete(key);
  }
};

const makePeerDownloadsReadable = async (peerUsername: string): Promise<void> => {
  if (!isSafePeerUsername(peerUsername)) {
    return;
  }
  const root = NodePath.join(config.downloadsDir, peerUsername);
  const rootStat = await NodeFSP.lstat(root).catch(() => null);
  if (rootStat === null || !rootStat.isDirectory()) {
    evictPeerReadableSubtree(root);
    return;
  }
  const walk = async (dir: string, depth: number, knownMtimeMs?: number): Promise<boolean> => {
    if (depth > 8) return true;
    let mtimeMs = knownMtimeMs;
    if (mtimeMs === undefined) {
      const stat = await NodeFSP.lstat(dir).catch(() => null);
      if (stat === null || !stat.isDirectory()) {
        evictPeerReadableSubtree(dir);
        return true;
      }
      mtimeMs = stat.mtimeMs;
    }
    if (peerReadableDirMtimes.get(dir) === mtimeMs) return true;
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => null);
    if (entries === null) {
      evictPeerReadableSubtree(dir);
      return false;
    }
    await NodeFSP.chmod(dir, 0o755).catch(() => {});
    let ok = true;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!(await walk(full, depth + 1))) ok = false;
      } else if (entry.isFile()) {
        if (peerReadableProcessedPaths.has(full)) continue;
        const chmodded = await NodeFSP.chmod(full, 0o644).then(
          () => true,
          () => false,
        );
        if (chmodded) addBoundedSetEntry(peerReadableProcessedPaths, full);
      }
    }
    if (ok) setBoundedMapEntry(peerReadableDirMtimes, dir, mtimeMs);
    else peerReadableDirMtimes.delete(dir);
    return ok;
  };

  const rootPrefix = root + NodePath.sep;
  const cachedDirs: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: root, depth: 0 },
  ];
  for (const dir of peerReadableDirMtimes.keys()) {
    if (dir === root || !dir.startsWith(rootPrefix)) continue;
    const rel = dir.slice(rootPrefix.length);
    const depth = rel.length === 0 ? 0 : rel.split(NodePath.sep).length;
    if (depth <= 8) cachedDirs.push({ dir, depth });
  }
  for (const { dir, depth } of cachedDirs) {
    await walk(dir, depth, dir === root ? rootStat.mtimeMs : undefined);
  }
};

const isCompletedTransferState = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  const s = value.toLowerCase();
  return s === "succeeded" || s === "completed" || s === "complete";
};

const transferPeerUsername = (
  record: {
    readonly peer_username?: unknown;
    readonly peerUsername?: unknown;
    readonly username?: unknown;
  },
  fallbackPeer?: string,
): string | undefined => {
  for (const value of [record.peer_username, record.peerUsername, record.username]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return fallbackPeer;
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
    const peer = transferPeerUsername(record, fallbackPeer);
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

const json = (
  response: NodeHttp.ServerResponse,
  body: unknown,
  status = 200,
  headers?: Readonly<Record<string, string>>,
): void => {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(JSON.stringify(body));
};

const reWarmPoTokens = (): void => {
  void getYoutube()
    .then((youtube) =>
      youtube.tokens.start().then(() => {
        if (!youtube.tokens.warm) return youtube.tokens.start();
        return undefined;
      }),
    )
    .catch(() => {});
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
        ...(process.env.NIX_LD === undefined ? {} : { NIX_LD: process.env.NIX_LD }),
        ...(process.env.NIX_LD_LIBRARY_PATH === undefined
          ? {}
          : { NIX_LD_LIBRARY_PATH: process.env.NIX_LD_LIBRARY_PATH }),
        ...(process.env.LD_LIBRARY_PATH === undefined
          ? {}
          : { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH }),
        ...(process.env.TMPDIR === undefined ? {} : { TMPDIR: process.env.TMPDIR }),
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

const normalizedTitleVariants = (title: string): ReadonlyArray<string> => {
  const whole = normalizeMatchText(title);
  const parts = title
    .split(/\s+[-–—|/]\s+/u)
    .flatMap((part) => part.split(/[()[\]{}]/u))
    .map(normalizeMatchText)
    .filter((part) => part.length >= 3);
  return [...new Set([whole, ...parts].filter((part) => part.length > 0))];
};

const parseYoutubeVideoQuery = (query: string): string | null => {
  const trimmed = query.trim();
  if (YOUTUBE_ID.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    const host = url.hostname
      .toLowerCase()
      .replace(/^www\./u, "")
      .replace(/^m\./u, "");
    if (host === "youtu.be") {
      const id = url.pathname.split("/").filter(Boolean)[0] ?? "";
      return YOUTUBE_ID.test(id) ? id : null;
    }
    if (host === "youtube.com" || host === "music.youtube.com" || host === "youtube-nocookie.com") {
      const candidate =
        url.searchParams.get("v") ??
        url.pathname.match(/\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})(?:\/|$)/u)?.[1] ??
        "";
      return YOUTUBE_ID.test(candidate) ? candidate : null;
    }
  } catch {
    return null;
  }
  return null;
};

const fetchYoutubeOEmbed = async (id: string): Promise<YoutubeSearchResult | null> => {
  const endpoint = new URL("https://www.youtube.com/oembed");
  endpoint.searchParams.set("url", `https://www.youtube.com/watch?v=${id}`);
  endpoint.searchParams.set("format", "json");
  const response = await fetch(endpoint, {
    headers: { accept: "application/json", "user-agent": "Grace/1.0" },
    signal: AbortSignal.timeout(8_000),
    redirect: "error",
  }).catch(() => null);
  if (!response?.ok) return null;
  const payload = (await response.json().catch(() => null)) as {
    readonly title?: unknown;
    readonly author_name?: unknown;
  } | null;
  const title = typeof payload?.title === "string" ? payload.title.trim() : "";
  if (!title) return null;
  const channel =
    typeof payload?.author_name === "string" && payload.author_name.trim().length > 0
      ? payload.author_name.trim()
      : "YouTube";
  return {
    id,
    title,
    channel,
    durationMs: 0,
    thumbnailUrl: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    webpageUrl: `https://www.youtube.com/watch?v=${id}`,
  };
};

const catalogSongFromYoutube = (result: YoutubeSearchResult): CatalogSong => {
  const featureMatch =
    /[([]\s*(?:feat\.?|ft\.?|featuring)\s+([^)\]]+)[)\]]/iu.exec(result.title)?.[1]?.trim() ?? "";
  const cleanTitle =
    result.title.replace(/\s*[([](?:feat\.?|ft\.?|featuring)[^)\]]*[)\]]/giu, "").trim() ||
    result.title.trim();
  const channelBase = result.channel.replace(/\s+-\s+topic$/iu, "").trim();
  const artist = featureMatch || channelBase || "YouTube";
  const album = channelBase && channelBase !== artist ? channelBase : "On Demand";
  const artworkUrl = `https://i.ytimg.com/vi/${result.id}/hqdefault.jpg`;
  return {
    id: `yt_${result.id}`,
    youtubeVideoId: result.id,
    title: cleanTitle,
    artist,
    album,
    durationMs: result.durationMs,
    artworkUrl,
    artworkThumbUrl: artworkUrl,
  };
};

const rankCatalogSongs = (
  songs: ReadonlyArray<CatalogSong>,
  query: string,
): ReadonlyArray<CatalogSong> => {
  const normalizedQuery = normalizeMatchText(query);
  const tokens = normalizedQuery.split(" ").filter(Boolean);
  const score = (song: CatalogSong): number => {
    const hay = normalizeMatchText(`${song.title} ${song.artist} ${song.album}`);
    let total = 0;
    for (const token of tokens) {
      if (hay.split(" ").some((part) => part.startsWith(token))) total += 4;
      else if (hay.includes(token)) total += 1;
    }
    if (normalizedQuery.length > 0 && hay.includes(normalizedQuery)) total += 12;
    const normalizedTitle = normalizeMatchText(song.title);
    if (
      normalizedTitle.length > 0 &&
      (normalizedTitle.includes(normalizedQuery) || normalizedQuery.includes(normalizedTitle))
    ) {
      total += 12;
    }
    return total;
  };
  return songs
    .map((song, index) => ({ song, index, score: score(song) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.song);
};

const searchItunesCatalog = async (query: string): Promise<ReadonlyArray<CatalogSong>> => {
  const countries = inferItunesCountries(query);
  const orderedCountries = countries.length > 1 ? [...countries.slice(1), countries[0]] : countries;
  const fetchStorefront = async (
    country: string | undefined,
  ): Promise<ReadonlyArray<Record<string, unknown>>> => {
    const endpoint = new URL("https://itunes.apple.com/search");
    endpoint.searchParams.set("media", "music");
    endpoint.searchParams.set("entity", "song");
    endpoint.searchParams.set("limit", "32");
    endpoint.searchParams.set("term", query);
    if (country) {
      endpoint.searchParams.set("country", country);
    }
    const response = await fetch(endpoint, {
      headers: { accept: "application/json", "user-agent": "Grace/1.0" },
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
    });
    if (!response.ok) throw new Error("catalog search failed");
    const payload = (await response.json()) as {
      results?: ReadonlyArray<Record<string, unknown>>;
    };
    return payload.results ?? [];
  };

  const settled = await Promise.allSettled(orderedCountries.map(fetchStorefront));
  const items: Array<Record<string, unknown>> = [];
  let succeeded = 0;
  for (const entry of settled) {
    if (entry.status === "fulfilled") {
      succeeded += 1;
      for (const item of entry.value) {
        items.push(item);
      }
    }
  }
  if (succeeded === 0) throw new Error("catalog search failed");
  return rankItunesCatalogResults(items, query, 8);
};

const parseYtDlpVideoEntry = (entry: Record<string, unknown>): YoutubeSearchResult | null => {
  if (typeof entry.id !== "string" || !YOUTUBE_ID.test(entry.id)) return null;
  const result: {
    id: string;
    title: string;
    channel: string;
    durationMs: number;
    thumbnailUrl?: string;
    webpageUrl: string;
  } = {
    id: entry.id,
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
    webpageUrl: `https://www.youtube.com/watch?v=${entry.id}`,
  };
  const thumbnailUrl = pickThumbnailUrl(entry);
  if (thumbnailUrl !== undefined) {
    result.thumbnailUrl = thumbnailUrl;
  }
  return result;
};

const lookupYoutubeVideoById = async (id: string): Promise<YoutubeSearchResult | null> => {
  const cacheKey = `id::${id}`;
  const now = Date.now();
  const cached = youtubeSearchCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > now) {
    return cached.results[0] ?? null;
  }
  const executable = await optionalYtDlp();
  if (!executable) {
    const fallback = await fetchYoutubeOEmbed(id);
    if (fallback) {
      setBoundedTtlEntry(
        youtubeSearchCache,
        cacheKey,
        { results: [fallback], expiresAt: now + YT_SEARCH_CACHE_TTL_MS },
        now,
        128,
      );
    }
    return fallback;
  }
  try {
    const output = await runBounded(
      executable,
      [
        "--dump-single-json",
        "--skip-download",
        "--no-playlist",
        "--no-warnings",
        "--no-progress",
        `https://www.youtube.com/watch?v=${id}`,
      ],
      12_000,
    );
    const payload = JSON.parse(output) as Record<string, unknown>;
    const parsed = parseYtDlpVideoEntry(payload);
    setBoundedTtlEntry(
      youtubeSearchCache,
      cacheKey,
      { results: parsed ? [parsed] : [], expiresAt: now + YT_SEARCH_CACHE_TTL_MS },
      now,
      128,
    );
    return parsed;
  } catch {
    return null;
  }
};

const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
};

const fetchCatalogSearch = async (query: string): Promise<ReadonlyArray<CatalogSong>> => {
  const videoId = parseYoutubeVideoQuery(query);
  if (videoId !== null) {
    const video = await lookupYoutubeVideoById(videoId);
    return video ? [catalogSongFromYoutube(video)] : [];
  }
  const [itunesResult, youtubeResult] = await Promise.allSettled([
    searchItunesCatalog(query),
    searchYoutube(query, 8),
  ]);
  if (itunesResult.status === "rejected" && youtubeResult.status === "rejected") {
    throw new Error("catalog search failed");
  }
  const songs: Array<CatalogSong> = [];
  if (itunesResult.status === "fulfilled") songs.push(...itunesResult.value);
  if (youtubeResult.status === "fulfilled") {
    for (const result of youtubeResult.value) {
      const candidate = catalogSongFromYoutube(result);
      const duplicate = songs.some((existing) => {
        const a = normalizeMatchText(`${existing.title} ${existing.artist}`);
        const b = normalizeMatchText(`${candidate.title} ${candidate.artist}`);
        return a.length > 0 && a === b;
      });
      if (!duplicate) songs.push(candidate);
    }
  }
  return rankCatalogSongs(songs, query).slice(0, 12);
};

const searchCatalog = async (query: string): Promise<ReadonlyArray<CatalogSong>> => {
  const cacheKey = query;
  const now = Date.now();
  const cached = catalogSearchCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > now) {
    return cached.results;
  }
  return runSingleFlight(catalogSearchInflight, cacheKey, async () => {
    const innerNow = Date.now();
    const innerCached = catalogSearchCache.get(cacheKey);
    if (innerCached !== undefined && innerCached.expiresAt > innerNow) {
      return innerCached.results;
    }
    const results = deepFreeze(await fetchCatalogSearch(query));
    const finishedAt = Date.now();
    setBoundedTtlEntry(
      catalogSearchCache,
      cacheKey,
      { results, expiresAt: finishedAt + CATALOG_SEARCH_CACHE_TTL_MS },
      finishedAt,
      MAX_CATALOG_SEARCH_CACHE_ENTRIES,
    );
    return results;
  });
};

type MetadataCandidatesRequest = {
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly albumArtist: string;
  readonly durationMs: number | undefined;
  readonly query: string;
  readonly limit: number | undefined;
};

const augmentMetadataCandidatesWithYoutube = async (
  input: MetadataCandidatesRequest,
  result: MetadataLookupResult,
): Promise<MetadataLookupResult> => {
  const hasArtworkCandidate = result.candidates.some((c) => Boolean(c.artworkUrl));
  if (hasArtworkCandidate || result.query.length === 0) return result;
  const ytLimit = Math.max(1, Math.min(input.limit ?? 5, 5));
  const ytResults = await searchYoutube(result.query, ytLimit).catch(() => []);
  const existingIds = new Set(result.candidates.map((c) => c.id));
  const ytCandidates = [];
  for (const item of ytResults) {
    if (!YOUTUBE_ID.test(item.id) || existingIds.has(`youtube:${item.id}`)) continue;
    const cleanChannel =
      item.channel.replace(/\s+-\s+Topic$/iu, "").trim() || input.artist || "YouTube";
    const thumb = `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`;
    const score = Math.max(0.1, 0.5 - ytCandidates.length * 0.05);
    ytCandidates.push({
      id: `youtube:${item.id}`,
      source: "youtube" as const,
      title: item.title.trim() || input.title || result.query,
      artist: cleanChannel,
      album: input.album || item.title.trim() || input.title || result.query,
      albumArtist: cleanChannel,
      ...(Number.isFinite(item.durationMs) && item.durationMs > 0
        ? { durationMs: Math.round(item.durationMs) }
        : {}),
      releaseType: "single" as const,
      isCompilation: false,
      isDeluxe: false,
      artworkUrl: thumb,
      artworkThumbUrl: thumb,
      score,
    });
  }
  if (ytCandidates.length === 0) return result;
  const maxLimit = Math.max(1, Math.min(input.limit ?? 12, 25));
  return {
    ...result,
    candidates: [...result.candidates, ...ytCandidates].slice(0, maxLimit),
  };
};

const lookupMetadataCandidates = async (
  input: MetadataCandidatesRequest,
): Promise<MetadataLookupResult> => {
  const cacheKey = JSON.stringify([
    input.title,
    input.artist,
    input.album,
    input.albumArtist,
    input.durationMs ?? null,
    input.query,
    input.limit ?? null,
  ]);
  const now = Date.now();
  const cached = metadataCandidatesCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > now) {
    return cached.result;
  }
  return runSingleFlight(metadataCandidatesInflight, cacheKey, async () => {
    const innerNow = Date.now();
    const innerCached = metadataCandidatesCache.get(cacheKey);
    if (innerCached !== undefined && innerCached.expiresAt > innerNow) {
      return innerCached.result;
    }
    const resolved = await resolveMetadataCandidates({
      ...(input.title ? { title: input.title } : {}),
      ...(input.artist ? { artist: input.artist } : {}),
      ...(input.album ? { album: input.album } : {}),
      ...(input.albumArtist ? { albumArtist: input.albumArtist } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.query ? { query: input.query } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    const result = deepFreeze(await augmentMetadataCandidatesWithYoutube(input, resolved));
    const finishedAt = Date.now();
    setBoundedTtlEntry(
      metadataCandidatesCache,
      cacheKey,
      { result, expiresAt: finishedAt + METADATA_CANDIDATES_CACHE_TTL_MS },
      finishedAt,
      MAX_METADATA_CANDIDATES_CACHE_ENTRIES,
    );
    return result;
  });
};

export const resetAcquisitionSearchCachesForTest = (): void => {
  catalogSearchCache.clear();
  catalogSearchInflight.clear();
  metadataCandidatesCache.clear();
  metadataCandidatesInflight.clear();
  youtubeSearchCache.clear();
};

const searchYoutube = async (
  query: string,
  limit = 8,
): Promise<ReadonlyArray<YoutubeSearchResult>> => {
  const videoId = parseYoutubeVideoQuery(query);
  if (videoId !== null) {
    const video = await lookupYoutubeVideoById(videoId);
    return video ? [video] : [];
  }
  const clamped = Math.max(1, Math.min(limit, 10));
  const cacheKey = `${query.toLowerCase()}::${clamped}`;
  const now = Date.now();
  const cached = youtubeSearchCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > now) {
    return cached.results;
  }
  try {
    const youtube = await getYoutube();
    const fastResults = await youtube.search(query, clamped);
    if (fastResults.length > 0) {
      setBoundedTtlEntry(
        youtubeSearchCache,
        cacheKey,
        { results: fastResults, expiresAt: now + YT_SEARCH_CACHE_TTL_MS },
        now,
        128,
      );
      return fastResults;
    }
  } catch {
    if (!(await optionalYtDlp())) throw new Error("Search unavailable");
  }
  const executable = await optionalYtDlp();
  if (!executable) return [];
  const output = await runBounded(
    executable,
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
    .map(parseYtDlpVideoEntry)
    .filter((entry): entry is YoutubeSearchResult => entry !== null);
  if (results.length > 0) {
    const finishedAt = Date.now();
    setBoundedTtlEntry(
      youtubeSearchCache,
      cacheKey,
      { results, expiresAt: finishedAt + YT_SEARCH_CACHE_TTL_MS },
      finishedAt,
      128,
    );
  }
  return results;
};

const hasNormalizedPhrase = (haystack: string, phrase: string): boolean =>
  haystack.length > 0 && phrase.length > 0 && ` ${haystack} `.includes(` ${phrase} `);

export const primaryArtistCredit = (artist: string): string => {
  const trimmed = artist.trim();
  if (trimmed.length === 0) return "";
  const primary = trimmed
    .split(/\s*(?:,|;|\b(?:feat\.?|ft\.?|featuring|cùng với)\b)\s*/iu)[0]
    ?.trim();
  return primary && primary.length > 0 ? primary : trimmed;
};

export const buildYoutubeMatchQueries = (artist: string, title: string): ReadonlyArray<string> => {
  const trimmedArtist = artist.trim();
  const trimmedTitle = title.trim();
  if (trimmedTitle.length === 0) return [];
  const primaryArtist = primaryArtistCredit(trimmedArtist);
  const queries: string[] = [];
  const pushUnique = (query: string) => {
    const normalized = query.replace(/\s+/gu, " ").trim();
    if (normalized.length > 0 && !queries.includes(normalized)) {
      queries.push(normalized);
    }
  };

  if (trimmedArtist.length > 0) {
    pushUnique(`${trimmedArtist} ${trimmedTitle} audio`);
    if (primaryArtist.toLowerCase() !== trimmedArtist.toLowerCase()) {
      pushUnique(`${primaryArtist} ${trimmedTitle}`);
      pushUnique(`${primaryArtist} ${trimmedTitle} audio`);
    } else {
      pushUnique(`${trimmedArtist} ${trimmedTitle}`);
    }
  } else {
    pushUnique(`${trimmedTitle} audio`);
    pushUnique(trimmedTitle);
  }
  return queries;
};

export const isYoutubeDurationMismatch = (
  candidateDurationMs: number,
  expectedDurationMs: number,
): boolean => {
  if (candidateDurationMs <= 0 || expectedDurationMs <= 0) return false;
  if (
    expectedDurationMs >= 60_000 &&
    candidateDurationMs < expectedDurationMs * 0.35 &&
    expectedDurationMs - candidateDurationMs >= 30_000
  ) {
    return true;
  }
  return expectedDurationMs >= 60_000 && candidateDurationMs > expectedDurationMs * 2 + 120_000;
};

export const scoreYoutubeCandidate = (
  candidate: YoutubeSearchResult,
  artist: string,
  title: string,
  durationMs: number,
): number => {
  let score = 0;
  const hayTitle = candidate.title.toLowerCase();
  const hayChannel = candidate.channel.toLowerCase();
  const normArtist = normalizeMatchText(artist);
  const normPrimaryArtist = normalizeMatchText(primaryArtistCredit(artist));
  const normTitle = normalizeMatchText(title);
  const normCandTitle = normalizeMatchText(candidate.title);
  const normCandChannel = normalizeMatchText(candidate.channel);
  const normWanted = [normTitle, normArtist].filter(Boolean).join(" ");

  if (normTitle.length > 0) {
    const titleVariants = normalizedTitleVariants(title);
    if (titleVariants.some((variant) => normCandTitle.includes(variant))) {
      score += 60;
    } else {
      const titleTokens = normTitle.split(" ").filter((token) => token.length >= 2);
      if (titleTokens.length > 0) {
        const matchedTokens = titleTokens.filter((token) =>
          hasNormalizedPhrase(normCandTitle, token),
        ).length;
        const overlap = matchedTokens / titleTokens.length;
        if (overlap >= 0.75) score += 40;
        else if (overlap >= 0.5) score += 15;
        else score -= 50;
      }
    }
  }
  if (
    (normArtist.length > 0 &&
      (normCandTitle.includes(normArtist) || normCandChannel.includes(normArtist))) ||
    (normPrimaryArtist.length > 0 &&
      (normCandTitle.includes(normPrimaryArtist) || normCandChannel.includes(normPrimaryArtist)))
  ) {
    score += 25;
  }
  if (
    (normArtist.length > 0 && normCandChannel === normArtist) ||
    (normPrimaryArtist.length > 0 && normCandChannel === normPrimaryArtist)
  ) {
    score += 40;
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
    const normToken = normalizeMatchText(token);
    if (
      (hasNormalizedPhrase(normCandTitle, normToken) ||
        hasNormalizedPhrase(normCandChannel, normToken)) &&
      !hasNormalizedPhrase(normWanted, normToken)
    ) {
      score -= UNWANTED_YT_PENALTY;
    }
  }

  if (durationMs > 0 && candidate.durationMs > 0) {
    if (isYoutubeDurationMismatch(candidate.durationMs, durationMs)) {
      score -= 250;
    } else {
      const diffSec = Math.abs(candidate.durationMs - durationMs) / 1000;
      if (diffSec <= 4) score += 40;
      else if (diffSec <= 10) score += 25;
      else if (diffSec <= 20) score += 10;
      else if (diffSec > 60) score -= 50;
      else if (diffSec > 30) score -= 25;
    }
  } else if (durationMs > 0) {
    score -= 15;
  }

  return score;
};

export const matchYoutubeForSongWithSearch = async (
  artist: string,
  title: string,
  durationMs: number,
  searchFn: (query: string, limit: number) => Promise<ReadonlyArray<YoutubeSearchResult>>,
): Promise<{
  readonly best: YoutubeSearchResult | null;
  readonly candidates: ReadonlyArray<YoutubeSearchResult>;
}> => {
  const queries = buildYoutubeMatchQueries(artist, title);
  const byId = new Map<string, YoutubeSearchResult>();
  let bestPlausibleScore = Number.NEGATIVE_INFINITY;
  const earlyStopThreshold = durationMs > 0 ? 150 : 85;

  for (const query of queries) {
    const results = await searchFn(query, 8);
    for (const candidate of results) {
      if (!byId.has(candidate.id)) {
        byId.set(candidate.id, candidate);
      }
      if (isYoutubeDurationMismatch(candidate.durationMs, durationMs)) continue;
      const candidateScore = scoreYoutubeCandidate(candidate, artist, title, durationMs);
      if (candidateScore > bestPlausibleScore) {
        bestPlausibleScore = candidateScore;
      }
    }
    // Stop early only after a strong, duration-plausible title + artist match.
    if (bestPlausibleScore >= earlyStopThreshold) break;
  }

  const scored = [...byId.values()]
    .map((candidate) => ({
      candidate,
      score: scoreYoutubeCandidate(candidate, artist, title, durationMs),
    }))
    .sort((a, b) => b.score - a.score);
  const ranked = scored.map((entry) => entry.candidate);
  const plausible = scored
    .filter(
      (entry) =>
        !isYoutubeDurationMismatch(entry.candidate.durationMs, durationMs) &&
        entry.score >= MIN_AUTOMATIC_MATCH_SCORE,
    )
    .map((entry) => entry.candidate);
  return { best: plausible[0] ?? null, candidates: ranked };
};

const matchYoutubeForSong = async (
  artist: string,
  title: string,
  durationMs: number,
): Promise<{
  readonly best: YoutubeSearchResult | null;
  readonly candidates: ReadonlyArray<YoutubeSearchResult>;
}> => {
  const { best, candidates: ranked } = await matchYoutubeForSongWithSearch(
    artist,
    title,
    durationMs,
    searchYoutube,
  );
  if (best !== null) {
    void getYoutube()
      .then((youtube) => {
        youtube.prefetch([best.id]);
      })
      .catch(() => {});
    prefetchYoutubeAudio(best.id);
  }
  return { best, candidates: ranked };
};

const YT_FIRST_CHUNK_BYTES = 512 * 1024;
const YT_STREAM_CHUNK_BYTES = 1024 * 1024;
const YT_RANGE_PROBE_BYTES = 64 * 1024;

type ParsedByteRange =
  | { readonly kind: "full"; readonly start: number; readonly end: number }
  | { readonly kind: "partial"; readonly start: number; readonly end: number }
  | { readonly kind: "invalid" };

const parseByteRange = (
  header: string | undefined,
  total: number,
  options: { readonly caseInsensitive: boolean; readonly treatMalformedAsFull: boolean },
): ParsedByteRange => {
  const full = { kind: "full", start: 0, end: total - 1 } as const;
  if (header === undefined || header.trim().length === 0) {
    return options.treatMalformedAsFull ? full : { kind: "invalid" };
  }
  const pattern = options.caseInsensitive ? /^bytes=(\d*)-(\d*)$/iu : /^bytes=(\d*)-(\d*)$/u;
  const match = pattern.exec(header.trim());
  if (match === null) {
    return options.treatMalformedAsFull ? full : { kind: "invalid" };
  }
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (startRaw.length === 0 && endRaw.length === 0) return { kind: "invalid" };
  if (startRaw.length === 0 && endRaw.length > 0) {
    const suffix = Number.parseInt(endRaw, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: "invalid" };
    return { kind: "partial", start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number.parseInt(startRaw, 10);
  const end = endRaw.length > 0 ? Math.min(Number.parseInt(endRaw, 10), total - 1) : total - 1;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= total ||
    start > end
  ) {
    return { kind: "invalid" };
  }
  return { kind: "partial", start, end };
};

const youtubeAudioBaseHeaders = (contentType: string, codec: string): Record<string, string> => ({
  "accept-ranges": "bytes",
  "cache-control": YOUTUBE_AUDIO_CACHE_CONTROL,
  "content-type": contentType,
  "x-grace-audio-codec": codec,
  "x-grace-audio-source": "youtube",
  "x-content-type-options": "nosniff",
});

const serveBufferedYoutubeAudio = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  audio: CachedAudio,
): void => {
  const total = audio.data.byteLength;
  const baseHeaders = youtubeAudioBaseHeaders(audio.contentType, audio.codec);
  const rangeHeader = request.headers.range;
  if (rangeHeader !== undefined) {
    const range = parseByteRange(rangeHeader, total, {
      caseInsensitive: false,
      treatMalformedAsFull: false,
    });
    if (range.kind === "invalid") {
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
};

const serveDiskYoutubeAudio = (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  audio: CachedDiskAudio,
): Promise<void> =>
  new Promise((resolve) => {
    const total = audio.size;
    const baseHeaders = youtubeAudioBaseHeaders(audio.contentType, audio.codec);
    const rangeHeader = request.headers.range;
    let status: 200 | 206 = 200;
    let start = 0;
    let end = total - 1;
    if (rangeHeader !== undefined) {
      const range = parseByteRange(rangeHeader, total, {
        caseInsensitive: false,
        treatMalformedAsFull: false,
      });
      if (range.kind === "invalid") {
        response.writeHead(416, {
          ...baseHeaders,
          "content-range": `bytes */${total}`,
        });
        response.end();
        resolve();
        return;
      }
      status = 206;
      start = range.start;
      end = range.end;
    }
    if (response.destroyed) {
      resolve();
      return;
    }
    const contentLength = end - start + 1;
    response.writeHead(status, {
      ...baseHeaders,
      "content-length": String(contentLength),
      ...(status === 206 ? { "content-range": `bytes ${start}-${end}/${total}` } : {}),
    });
    const stream = NodeFS.createReadStream(audio.path, { start, end });
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      response.off("close", onClose);
      response.off("finish", onFinish);
      stream.off("error", onError);
      stream.destroy();
      resolve();
    };
    const onClose = () => finish();
    const onFinish = () => finish();
    const onError = () => {
      if (!response.destroyed) response.destroy();
      finish();
    };
    stream.once("error", onError);
    response.once("close", onClose);
    response.once("finish", onFinish);
    stream.pipe(response);
  });

const waitForResponseDrain = (
  response: NodeHttp.ServerResponse,
  signal: AbortSignal,
): Promise<void> =>
  new Promise<void>((resolve) => {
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

const pipeWebBodyToResponse = async (
  body: ReadableStream<Uint8Array>,
  response: NodeHttp.ServerResponse,
  signal: AbortSignal,
): Promise<{ readonly ok: boolean; readonly bytesWritten: number }> => {
  const reader = body.getReader();
  let bytesWritten = 0;
  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (!signal.aborted && !response.writableEnded) {
      const { done, value } = await reader.read();
      if (done) return { ok: !signal.aborted && !response.destroyed, bytesWritten };
      if (value === undefined || value.byteLength === 0) continue;
      const accepted = response.write(value);
      bytesWritten += value.byteLength;
      if (!accepted) {
        await waitForResponseDrain(response, signal);
        if (signal.aborted || response.destroyed) return { ok: false, bytesWritten };
      }
    }
    return { ok: !signal.aborted && !response.destroyed && !response.writableEnded, bytesWritten };
  } catch {
    return { ok: false, bytesWritten };
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
};

const writeBufferToResponse = async (
  data: Uint8Array,
  response: NodeHttp.ServerResponse,
  signal: AbortSignal,
): Promise<boolean> => {
  if (data.byteLength === 0) return !signal.aborted && !response.destroyed;
  if (signal.aborted || response.destroyed || response.writableEnded) return false;
  if (!response.write(data)) {
    await waitForResponseDrain(response, signal);
  }
  return !signal.aborted && !response.destroyed;
};

export const proxyDirectYoutubeStream = async (
  id: string,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  deps: {
    readonly getYoutube?: () => Promise<YoutubeProvider>;
    readonly fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
    readonly cacheDir?: string;
    readonly download?: (id: string, cacheDir: string, formatId: string) => Promise<CachedAudio>;
  } = {},
): Promise<boolean> => {
  const fetchFn = deps.fetch ?? fetch;
  const cacheDir = deps.cacheDir ?? config.youtubeCacheDir;
  const skipped = new Set<string>();
  const clientAbort = new AbortController();
  const onClientClose = (): void => {
    if (!response.writableEnded) {
      clientAbort.abort();
    }
  };
  response.once("close", onClientClose);

  try {
    let youtube: YoutubeProvider;
    try {
      youtube = await (deps.getYoutube ?? getYoutube)();
    } catch {
      return clientAbort.signal.aborted;
    }
    while (!clientAbort.signal.aborted) {
      let resolved: Awaited<ReturnType<YoutubeProvider["stream"]>>;
      try {
        resolved = await youtube.stream(id, skipped);
      } catch (error) {
        if (error instanceof YoutubeVideoUnavailableError) throw error;
        return clientAbort.signal.aborted;
      }
      if (clientAbort.signal.aborted) return true;
      if (resolved === null) return false;
      const hybridDownload =
        resolved.itag !== undefined && resolved.itag.length > 0 ? deps.download : undefined;

      const total = resolved.contentLength;
      if (total !== undefined && total > 0) {
        const range = parseByteRange(
          typeof request.headers.range === "string" ? request.headers.range : undefined,
          total,
          { caseInsensitive: true, treatMalformedAsFull: true },
        );
        if (range.kind === "invalid") {
          response.writeHead(416, {
            "content-range": `bytes */${total}`,
            "cache-control": YOUTUBE_AUDIO_CACHE_CONTROL,
            "x-content-type-options": "nosniff",
          });
          response.end();
          return true;
        }

        const firstSliceEnd = Math.min(range.end, range.start + YT_FIRST_CHUNK_BYTES - 1);

        const attemptAbort = new AbortController();
        const attemptSignal = AbortSignal.any([
          clientAbort.signal,
          attemptAbort.signal,
          AbortSignal.timeout(15_000),
        ]);
        const fetchHeaders = {
          "user-agent": resolved.userAgent,
          accept: "*/*",
        };
        const firstSlicePromise = fetchFn(resolved.url, {
          redirect: "error",
          headers: {
            ...fetchHeaders,
            range: `bytes=${range.start}-${firstSliceEnd}`,
          },
          signal: attemptSignal,
        }).then(
          (res) => ({ ok: true as const, response: res }),
          () => ({ ok: false as const }),
        );
        const cancelFirstSlice = async (): Promise<void> => {
          attemptAbort.abort();
          const stale = await firstSlicePromise;
          if (stale.ok) {
            await stale.response.body?.cancel().catch(() => {});
          }
        };

        // googlevideo client URLs can be capped to a leading window (the iOS client stops at
        // 1 MiB). Without a matching background download, probe the tail before committing to
        // a URL that would truncate mid-response. With a background download, serve the first
        // chunk immediately and continue from the downloaded file once the direct URL stops.
        const probeStart = Math.max(range.start, range.end - YT_RANGE_PROBE_BYTES + 1);
        if (probeStart > firstSliceEnd && hybridDownload === undefined) {
          let probeOk = false;
          try {
            const probe = await fetchFn(resolved.url, {
              redirect: "error",
              headers: {
                ...fetchHeaders,
                range: `bytes=${probeStart}-${range.end}`,
              },
              signal: attemptSignal,
            });
            const probeRange = (probe.headers.get("content-range") ?? "").toLowerCase();
            probeOk =
              probe.status === 206 &&
              probe.body !== null &&
              probeRange.startsWith(`bytes ${probeStart}-`);
            void probe.body?.cancel().catch(() => {});
          } catch {
            if (clientAbort.signal.aborted) {
              void cancelFirstSlice();
              return true;
            }
          }
          if (!probeOk) {
            await cancelFirstSlice();
            if (clientAbort.signal.aborted) return true;
            skipped.add(resolved.clientName);
            continue;
          }
        }

        const firstResult = await firstSlicePromise;
        if (!firstResult.ok) {
          if (clientAbort.signal.aborted) return true;
          skipped.add(resolved.clientName);
          continue;
        }
        const firstUpstream = firstResult.response;

        if (
          firstUpstream.status === 403 ||
          firstUpstream.status === 410 ||
          (firstUpstream.status !== 200 && firstUpstream.status !== 206) ||
          firstUpstream.body === null
        ) {
          void firstUpstream.body?.cancel().catch(() => {});
          skipped.add(resolved.clientName);
          continue;
        }

        const outHeaders: Record<string, string> = {
          "accept-ranges": "bytes",
          "cache-control": YOUTUBE_AUDIO_CACHE_CONTROL,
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
        let localPromise: Promise<CachedAudio> | undefined;
        if (hybridDownload !== undefined && resolved.itag !== undefined) {
          localPromise = hybridDownload(id, cacheDir, resolved.itag);
          void localPromise.catch(() => {});
        }

        response.writeHead(range.kind === "partial" ? 206 : 200, outHeaders);

        const firstPiped = await pipeWebBodyToResponse(
          firstUpstream.body,
          response,
          clientAbort.signal,
        );
        if (clientAbort.signal.aborted || response.destroyed) return true;
        if (!firstPiped.ok && localPromise === undefined) {
          if (!response.writableEnded) response.destroy();
          return true;
        }
        let offset = range.start + firstPiped.bytesWritten;
        let useLocal = !firstPiped.ok || firstPiped.bytesWritten === 0;
        if (useLocal && localPromise === undefined) {
          if (!response.writableEnded) response.destroy();
          return true;
        }

        // Stream bounded direct slices; when the direct URL stops (capped or transient
        // failure), continue from the background yt-dlp download of the same itag.
        while (offset <= range.end && !clientAbort.signal.aborted && !response.writableEnded) {
          if (!useLocal) {
            const sliceStart = offset;
            const sliceEnd = Math.min(range.end, sliceStart + YT_STREAM_CHUNK_BYTES - 1);
            let fallback = false;
            try {
              const fetchSlice = () =>
                fetchFn(resolved.url, {
                  redirect: "error",
                  headers: {
                    "user-agent": resolved.userAgent,
                    accept: "*/*",
                    range: `bytes=${sliceStart}-${sliceEnd}`,
                  },
                  signal: AbortSignal.any([clientAbort.signal, AbortSignal.timeout(15_000)]),
                });
              let nextUpstream = await fetchSlice();
              if (
                (nextUpstream.status !== 200 && nextUpstream.status !== 206) ||
                nextUpstream.body === null
              ) {
                void nextUpstream.body?.cancel().catch(() => {});
                // Retry the same format once for a transient googlevideo blip.
                nextUpstream = await fetchSlice();
              }
              if (
                (nextUpstream.status !== 200 && nextUpstream.status !== 206) ||
                nextUpstream.body === null
              ) {
                void nextUpstream.body?.cancel().catch(() => {});
                fallback = true;
              } else {
                const piped = await pipeWebBodyToResponse(
                  nextUpstream.body,
                  response,
                  clientAbort.signal,
                );
                offset += piped.bytesWritten;
                const expected = sliceEnd - sliceStart + 1;
                if (piped.ok && piped.bytesWritten === expected) {
                  offset = sliceEnd + 1;
                } else {
                  fallback = true;
                }
              }
            } catch {
              fallback = true;
            }
            if (clientAbort.signal.aborted || response.destroyed) return true;
            if (fallback) {
              if (localPromise === undefined) {
                if (!response.writableEnded) response.destroy();
                return true;
              }
              useLocal = true;
            }
          }

          if (useLocal) {
            if (localPromise === undefined) {
              if (!response.writableEnded) response.destroy();
              return true;
            }
            let local: CachedAudio;
            try {
              local = await localPromise;
            } catch {
              if (!response.writableEnded) response.destroy();
              return true;
            }
            if (clientAbort.signal.aborted || response.destroyed || response.writableEnded) {
              return true;
            }
            if (
              (resolved.itag !== undefined &&
                local.itag !== undefined &&
                local.itag !== resolved.itag) ||
              local.data.byteLength !== total
            ) {
              if (!response.writableEnded) response.destroy();
              return true;
            }
            const written = await writeBufferToResponse(
              local.data.subarray(offset, range.end + 1),
              response,
              clientAbort.signal,
            );
            if (!written) {
              if (!response.writableEnded) response.destroy();
              return true;
            }
            offset = range.end + 1;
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
        const upstream = await fetchFn(resolved.url, {
          redirect: "error",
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
          skipped.add(resolved.clientName);
          continue;
        }
        const outHeaders: Record<string, string> = {
          "accept-ranges": "bytes",
          "cache-control": YOUTUBE_AUDIO_CACHE_CONTROL,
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
        const piped = await pipeWebBodyToResponse(upstream.body, response, clientAbort.signal);
        if (!piped.ok) {
          if (!response.writableEnded) response.destroy();
          return true;
        }
        if (!response.writableEnded) response.end();
        return true;
      } catch {
        if (clientAbort.signal.aborted) return true;
        skipped.add(resolved.clientName);
      }
    }
    return true;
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

const cacheYoutubeAudio = (id: string, entry: CachedAudio): void => {
  youtubeAudioCacheBytes = setByteBoundedCacheEntry(
    youtubeAudioCache,
    id,
    entry,
    youtubeAudioCacheBytes,
    MAX_AUDIO_CACHE_BYTES,
    Date.now(),
  );
};

const AUDIO_FORMAT_PROBE_BYTES = 16;

const diskYoutubeCachePaths = (id: string, cacheDir = config.youtubeCacheDir) => ({
  audio: NodePath.join(cacheDir, `${id}.audio`),
  meta: NodePath.join(cacheDir, `${id}.json`),
});

const DISK_AUDIO_CACHE_RECONCILE_INTERVAL_MS = 5 * 60_000;
let diskYoutubeCacheEstimatedBytes = 0;
let diskYoutubeCacheLastPruneAt = 0;
let diskYoutubeCacheInitialized = false;
let diskYoutubeCacheOps: Promise<void> = Promise.resolve();

const enqueueDiskYoutubeCacheOp = (op: () => Promise<void>): Promise<void> => {
  const next = diskYoutubeCacheOps.then(op);
  diskYoutubeCacheOps = next.catch(() => {});
  return next;
};

const pruneDiskYoutubeCache = async (
  now: number,
  cacheDir = config.youtubeCacheDir,
): Promise<void> => {
  const entries = await NodeFSP.readdir(cacheDir, { withFileTypes: true }).catch(() => null);
  if (entries === null) {
    diskYoutubeCacheEstimatedBytes = 0;
    diskYoutubeCacheLastPruneAt = now;
    diskYoutubeCacheInitialized = true;
    return;
  }
  const files: Array<{ readonly path: string; readonly mtimeMs: number; readonly size: number }> =
    [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".audio")) continue;
    const filePath = NodePath.join(cacheDir, entry.name);
    const stat = await NodeFSP.stat(filePath).catch(() => null);
    if (stat === null) continue;
    files.push({ path: filePath, mtimeMs: stat.mtimeMs, size: stat.size });
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files) {
    const expired = now - file.mtimeMs > DISK_AUDIO_CACHE_TTL_MS;
    if (!expired && total <= MAX_DISK_AUDIO_CACHE_BYTES) continue;
    const removed = await NodeFSP.rm(file.path, { force: true }).then(
      () => true,
      () => false,
    );
    if (!removed) continue;
    await NodeFSP.rm(file.path.replace(/\.audio$/u, ".json"), { force: true }).catch(() => {});
    total -= file.size;
  }
  diskYoutubeCacheEstimatedBytes = Math.max(0, total);
  diskYoutubeCacheLastPruneAt = now;
  diskYoutubeCacheInitialized = true;
};

const readAudioFormatHeader = async (filePath: string): Promise<Buffer> => {
  const handle = await NodeFSP.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(AUDIO_FORMAT_PROBE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, AUDIO_FORMAT_PROBE_BYTES, 0);
    return bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => {});
  }
};

export const statDiskYoutubeAudio = async (
  id: string,
  cacheDir = config.youtubeCacheDir,
): Promise<CachedDiskAudio | null> => {
  if (!YOUTUBE_ID.test(id)) return null;
  const paths = diskYoutubeCachePaths(id, cacheDir);
  try {
    const stat = await NodeFSP.stat(paths.audio);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_AUDIO_BYTES) return null;
    const metaRaw = await NodeFSP.readFile(paths.meta, "utf8").catch(() => "");
    let meta: Record<string, unknown> = {};
    if (metaRaw.length > 0) {
      try {
        const parsed: unknown = JSON.parse(metaRaw);
        if (Predicate.isObject(parsed)) {
          meta = parsed;
        }
      } catch {
        meta = {};
      }
    }
    const cachedAt =
      typeof meta.cachedAt === "number" && Number.isFinite(meta.cachedAt)
        ? meta.cachedAt
        : stat.mtimeMs;
    if (Date.now() - cachedAt > DISK_AUDIO_CACHE_TTL_MS) {
      const removed = await NodeFSP.rm(paths.audio, { force: true }).then(
        () => true,
        () => false,
      );
      await NodeFSP.rm(paths.meta, { force: true }).catch(() => {});
      if (removed && diskYoutubeCacheInitialized) {
        diskYoutubeCacheEstimatedBytes = Math.max(0, diskYoutubeCacheEstimatedBytes - stat.size);
      }
      return null;
    }
    const metaContentType =
      typeof meta.contentType === "string" && meta.contentType.length > 0
        ? meta.contentType
        : undefined;
    const metaCodec =
      typeof meta.codec === "string" && meta.codec.length > 0 ? meta.codec : undefined;
    const metaItag = typeof meta.itag === "string" && meta.itag.length > 0 ? meta.itag : undefined;
    let detected: { readonly contentType: string; readonly codec: string } | undefined;
    if (metaContentType === undefined || metaCodec === undefined) {
      const header = await readAudioFormatHeader(paths.audio);
      if (header.byteLength === 0) return null;
      detected = detectAudioFormat(header);
    }
    return {
      path: paths.audio,
      size: stat.size,
      contentType: metaContentType ?? detected?.contentType ?? "application/octet-stream",
      codec: metaCodec ?? detected?.codec ?? "unknown",
      ...(metaItag !== undefined ? { itag: metaItag } : {}),
    };
  } catch {
    return null;
  }
};

const readDiskYoutubeAudio = async (
  id: string,
  cacheDir = config.youtubeCacheDir,
): Promise<CachedAudio | null> => {
  const disk = await statDiskYoutubeAudio(id, cacheDir);
  if (disk === null) return null;
  try {
    const data = await NodeFSP.readFile(disk.path);
    if (data.byteLength === 0) return null;
    const entry: CachedAudio = {
      data,
      contentType: disk.contentType,
      codec: disk.codec,
      ...(disk.itag !== undefined ? { itag: disk.itag } : {}),
      expiresAt: Date.now() + AUDIO_CACHE_TTL_MS,
    };
    cacheYoutubeAudio(id, entry);
    return entry;
  } catch {
    return null;
  }
};

const writeDiskYoutubeAudio = async (
  id: string,
  entry: CachedAudio,
  cacheDir = config.youtubeCacheDir,
): Promise<void> => {
  if (!YOUTUBE_ID.test(id)) return;
  try {
    await NodeFSP.mkdir(cacheDir, { recursive: true, mode: 0o700 });
    const paths = diskYoutubeCachePaths(id, cacheDir);
    if (entry.itag !== undefined) {
      const existingRaw = await NodeFSP.readFile(paths.meta, "utf8").catch(() => "");
      if (existingRaw.length > 0) {
        try {
          const existing: unknown = JSON.parse(existingRaw);
          if (
            Predicate.isObject(existing) &&
            typeof existing.itag === "string" &&
            existing.itag !== entry.itag
          ) {
            return;
          }
        } catch {
          // Replace corrupt metadata with the newly downloaded format.
        }
      }
    }
    const suffix = `${process.pid}.${Date.now()}.part`;
    const tmpAudio = `${paths.audio}.${suffix}`;
    const tmpMeta = `${paths.meta}.${suffix}`;
    await NodeFSP.writeFile(tmpAudio, entry.data, { mode: 0o600 });
    await NodeFSP.writeFile(
      tmpMeta,
      JSON.stringify({
        contentType: entry.contentType,
        codec: entry.codec,
        ...(entry.itag !== undefined ? { itag: entry.itag } : {}),
        cachedAt: Date.now(),
      }),
      { mode: 0o600 },
    );
    await NodeFSP.rename(tmpAudio, paths.audio);
    await NodeFSP.rename(tmpMeta, paths.meta);
    const writtenBytes = entry.data.byteLength;
    await enqueueDiskYoutubeCacheOp(async () => {
      const now = Date.now();
      if (!diskYoutubeCacheInitialized) {
        await pruneDiskYoutubeCache(now, cacheDir);
        return;
      }
      diskYoutubeCacheEstimatedBytes += writtenBytes;
      if (
        diskYoutubeCacheEstimatedBytes > MAX_DISK_AUDIO_CACHE_BYTES ||
        now - diskYoutubeCacheLastPruneAt >= DISK_AUDIO_CACHE_RECONCILE_INTERVAL_MS
      ) {
        await pruneDiskYoutubeCache(now, cacheDir);
      }
    });
  } catch {
    // Disk cache is an optimization; streaming still works without it.
  }
};

const prefetchYoutubeAudio = (id: string, cacheDir = config.youtubeCacheDir): void => {
  if (!YOUTUBE_ID.test(id)) return;
  void downloadYoutubeAudio(id, cacheDir).catch(() => {});
};

const downloadYoutubeAudio = async (
  id: string,
  cacheDir = config.youtubeCacheDir,
  formatId?: string,
): Promise<CachedAudio> => {
  if (!YOUTUBE_ID.test(id)) throw new InvalidVideoIdError({ videoId: id });
  const now = Date.now();
  const formatMatches = (entry: { readonly itag?: string }): boolean =>
    formatId === undefined || entry.itag === formatId;
  const cached = youtubeAudioCache.get(id);
  if (cached !== undefined && cached.expiresAt > now && formatMatches(cached)) {
    youtubeAudioCache.delete(id);
    youtubeAudioCache.set(id, cached);
    return cached;
  }
  const fromDisk = await readDiskYoutubeAudio(id, cacheDir);
  if (fromDisk !== null && formatMatches(fromDisk)) return fromDisk;
  const inflightKey = youtubeAudioInflightKey(id, formatId);
  const inflight = youtubeAudioInflight.get(inflightKey);
  if (inflight !== undefined) return inflight;

  const job = (async (): Promise<CachedAudio> => {
    const downloadViaSabr = () =>
      getYoutube()
        .then((youtube) => youtube.download(id, MAX_AUDIO_BYTES))
        .then((bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));

    const executable = await optionalYtDlp();
    const downloadViaYtDlp = async (): Promise<Buffer> => {
      if (executable === undefined) throw new Error("yt-dlp unavailable");
      return runBoundedBytes(
        executable,
        [
          "--no-warnings",
          "--no-progress",
          "--no-playlist",
          "--format",
          formatId ?? DEFAULT_YOUTUBE_AUDIO_FORMAT,
          "-o",
          "-",
          `https://www.youtube.com/watch?v=${id}`,
        ],
        90_000,
        MAX_AUDIO_BYTES,
      );
    };
    const downloadViaYtDlpWithRetries = async (): Promise<Buffer> => {
      let lastError: unknown;
      const attempts = formatId !== undefined ? 3 : 2;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          return await downloadViaYtDlp();
        } catch (error) {
          lastError = error;
          if (attempt + 1 < attempts) {
            await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
          }
        }
      }
      throw lastError instanceof Error ? lastError : new Error("yt-dlp download failed");
    };
    const data =
      formatId !== undefined
        ? await downloadViaYtDlpWithRetries()
        : executable !== undefined
          ? await downloadViaYtDlpWithRetries().catch(async () => downloadViaSabr())
          : await downloadViaSabr();
    if (data.byteLength === 0) throw new Error("empty audio stream");
    const detected = detectAudioFormat(data);
    const entry: CachedAudio = {
      data,
      contentType: detected.contentType,
      codec: detected.codec,
      ...(formatId !== undefined ? { itag: formatId } : {}),
      expiresAt: Date.now() + AUDIO_CACHE_TTL_MS,
    };
    const existingCached = youtubeAudioCache.get(id);
    if (formatMatches(existingCached ?? {})) {
      cacheYoutubeAudio(id, entry);
    }
    await writeDiskYoutubeAudio(id, entry, cacheDir);
    return entry;
  })();

  youtubeAudioInflight.set(inflightKey, job);
  try {
    return await job;
  } finally {
    youtubeAudioInflight.delete(inflightKey);
  }
};

const ALLOWED_COVER_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/avif",
]);

const fetchCoverImage = async (rawUrl: string): Promise<CachedCover> => {
  const parsed = new URL(rawUrl);
  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    !ALLOWED_COVER_HOSTS.some((pattern) => pattern.test(parsed.hostname))
  ) {
    throw new CoverFetchError({ reason: "disallowed_host" });
  }
  const href = parsed.href;
  const now = Date.now();
  const cached = coverCache.get(href);
  if (cached !== undefined && cached.expiresAt > now) {
    coverCache.delete(href);
    coverCache.set(href, cached);
    return cached;
  }

  return runSingleFlight(coverInflight, href, async () => {
    const response = await fetch(href, {
      headers: { accept: "image/*" },
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
    });
    if (!response.ok) {
      if (response.status === 404 || response.status === 410) {
        throw new CoverFetchError({ reason: "not_found" });
      }
      throw new CoverFetchError({ reason: "upstream_failed" });
    }
    const rawContentType = response.headers.get("content-type") ?? "";
    const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!ALLOWED_COVER_MIME_TYPES.has(mediaType)) {
      throw new CoverFetchError({ reason: "invalid_content_type" });
    }
    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredBytes) && declaredBytes > MAX_COVER_BYTES) {
        throw new CoverFetchError({ reason: "too_large" });
      }
    }
    const contentType = mediaType === "image/jpg" ? "image/jpeg" : mediaType;
    const data = Buffer.from(await response.arrayBuffer());
    if (data.byteLength === 0) {
      throw new CoverFetchError({ reason: "empty_body" });
    }
    if (data.byteLength > MAX_COVER_BYTES) {
      throw new CoverFetchError({ reason: "too_large" });
    }
    const settledAt = Date.now();
    const entry: CachedCover = {
      data,
      contentType,
      expiresAt: settledAt + COVER_CACHE_TTL_MS,
    };
    coverCacheBytes = setByteBoundedCacheEntry(
      coverCache,
      href,
      entry,
      coverCacheBytes,
      MAX_COVER_CACHE_BYTES,
      settledAt,
    );
    return entry;
  });
};

export const lookupLyrics = async (
  artist: string,
  title: string,
  album: string,
  durationMs: number,
  options?: { readonly onUpgradeApplied?: () => void },
): Promise<LyricsLookupResult> => {
  const durationSec = durationMs > 0 ? Math.round(durationMs / 1000) : 0;
  const cacheKey = `${normalizeMatchText(artist)}::${normalizeMatchText(title)}::${Math.round(durationSec / 3)}`;
  const cached = lyricsCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > Date.now()) {
    return cached.result;
  }

  const existingFlight = lyricsInflight.get(cacheKey);
  if (existingFlight !== undefined) {
    if (options?.onUpgradeApplied) existingFlight.listeners.add(options.onUpgradeApplied);
    return existingFlight.promise;
  }

  const token = Symbol("lyrics-lookup");
  const listeners = new Set<() => void>();
  if (options?.onUpgradeApplied) listeners.add(options.onUpgradeApplied);
  const notifyUpgradeApplied = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        console.warn(
          `grace-acquisition: lyrics upgrade listener failed: ${error instanceof Error ? error.message : "Unknown error"}`,
        );
      }
    }
  };

  let initialSettled = false;
  let pendingUpgrade: LyricsLookupResult | null = null;

  const applyUpgrade = (upgraded: LyricsLookupResult) => {
    if (!initialSettled) {
      if (pendingUpgrade === null || isBetterLyricsResult(upgraded, pendingUpgrade)) {
        pendingUpgrade = upgraded;
      }
      return;
    }
    const now = Date.now();
    const current = lyricsCache.get(cacheKey);
    if (current === undefined || current.expiresAt <= now) return;
    if (current.token !== token) return;
    if (!isBetterLyricsResult(upgraded, current.result)) return;
    setBoundedTtlEntry(
      lyricsCache,
      cacheKey,
      { result: upgraded, expiresAt: now + LYRICS_CACHE_TTL_MS, token },
      now,
      128,
    );
    notifyUpgradeApplied();
  };

  let promise!: Promise<LyricsLookupResult>;
  promise = (async (): Promise<LyricsLookupResult> => {
    try {
      const result = await lookupBestLyrics(artist, title, album, durationSec, undefined, {
        onUpgrade: applyUpgrade,
      }).catch((): LyricsLookupResult => ({
        level: "none",
        extension: null,
        content: null,
        source: null,
      }));

      const finishedAt = Date.now();
      const existingEntry = lyricsCache.get(cacheKey);
      const hasNewerEntry =
        existingEntry !== undefined &&
        existingEntry.expiresAt > finishedAt &&
        existingEntry.token !== token;
      if (!hasNewerEntry) {
        let toCache = result;
        let didUpgrade = false;
        if (pendingUpgrade !== null && isBetterLyricsResult(pendingUpgrade, toCache)) {
          toCache = pendingUpgrade;
          didUpgrade = true;
        }
        // Keep empty results on a short TTL so transient failures recover quickly.
        const cacheTtlMs = toCache.level === "none" ? 60_000 : LYRICS_CACHE_TTL_MS;
        setBoundedTtlEntry(
          lyricsCache,
          cacheKey,
          { result: toCache, expiresAt: finishedAt + cacheTtlMs, token },
          finishedAt,
          128,
        );
        if (didUpgrade) {
          pendingUpgrade = null;
          notifyUpgradeApplied();
        }
      }
      return result;
    } finally {
      initialSettled = true;
      if (lyricsInflight.get(cacheKey)?.promise === promise) {
        lyricsInflight.delete(cacheKey);
      }
    }
  })();
  lyricsInflight.set(cacheKey, { promise, listeners });
  return promise;
};

const handleAcquisitionRequest = async (
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
  cacheDir: string,
): Promise<void> => {
  const url = new URL(request.url ?? "/", "http://acquisition.local");
  try {
    if (request.method === "GET" && url.pathname === "/health") {
      json(response, { status: "ok", service: "grace-acquisition" });
      return;
    }

    if (request.method === "GET" && url.pathname === "/providers/status") {
      const hasFfmpeg = Boolean(Bun.which("ffmpeg"));
      const youtube = await getYoutube();
      const registry = new ProviderRegistry(
        "server",
        soulseek
          ? [youtube, soulseek, ...recognitionProviders]
          : [youtube, ...recognitionProviders],
      );
      json(response, {
        providers: registry.status(),
        recognitionAvailable: recognition.available,
        toolsAvailable: {
          songrec: hasFfmpeg && Boolean(Bun.which("songrec")),
          fpcalc: hasFfmpeg && Boolean(Bun.which("fpcalc")),
        },
        soulseekMode: soulseek?.mode ?? "disabled",
        tools: await tools.status(),
        ytDlpConfigured: !!(await optionalYtDlp()),
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/tools/status") {
      json(response, { tools: await tools.status() });
      return;
    }

    const toolAction = /^\/tools\/([a-z0-9-]+)\/(update|rollback)$/u.exec(url.pathname);
    if (request.method === "POST" && toolAction !== null) {
      const candidate = toolAction[1]!;
      const action = toolAction[2]!;
      if (!(MANAGED_TOOLS as ReadonlyArray<string>).includes(candidate)) {
        json(response, { error: "unknown tool" }, 404);
        return;
      }
      const toolId = candidate as ManagedTool;
      if (action === "update") {
        const result = await tools.checkAndUpdate(toolId, HOST_ARCH);
        if (toolId === "bgutil-pot" && result.updated) {
          reWarmPoTokens();
        }
        json(response, { ...result, tools: await tools.status() });
        return;
      }
      await tools.rollback(toolId);
      if (toolId === "bgutil-pot") {
        reWarmPoTokens();
      }
      json(response, { toolId, rolledBack: true, tools: await tools.status() });
      return;
    }

    if (request.method === "POST" && url.pathname === "/recognition/identify") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(request, 7.5 * 1024 * 1024);
      } catch (err) {
        if (isRequestBodyTooLargeError(err)) {
          json(response, { error: "payload too large" }, 413);
        } else {
          json(response, { error: "invalid json" }, 400);
        }
        return;
      }
      const body = asJsonRecord(rawBody);
      if (body === null) {
        json(response, { error: "invalid json" }, 400);
        return;
      }
      const activeRecognition = recognitionForRequest(
        parseRemoteRecognitionCredentials(body.providers),
      );
      if (!activeRecognition.available) {
        json(response, { error: "recognition unavailable" }, 503);
        return;
      }
      const rawBase64 = typeof body.audioBase64 === "string" ? body.audioBase64 : "";
      const rawMime = typeof body.mimeType === "string" ? body.mimeType : "";
      const mime = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
      if (!supportsAudio(mime)) {
        json(response, { error: "unsupported audio format" }, 415);
        return;
      }
      const audio = Buffer.from(rawBase64, "base64");
      if (audio.length > 5 * 1024 * 1024) {
        json(response, { error: "payload too large" }, 413);
        return;
      }
      if (!audio.length || audio.toString("base64") !== rawBase64) {
        json(response, { error: "invalid audio clip" }, 400);
        return;
      }
      try {
        const song = await activeRecognition.identify(audio, mime);
        json(response, { song });
      } catch (error) {
        if (error instanceof RecognitionRateLimitedError) {
          json(
            response,
            { error: "recognition rate limited", retryAfterSec: error.retryAfterSec },
            429,
            { "retry-after": String(error.retryAfterSec) },
          );
          return;
        }
        json(response, { error: "recognition unavailable" }, 503);
      }
      return;
    }

    if (request.method === "GET" && url.pathname === "/artist/metadata") {
      const name = url.searchParams.get("name")?.trim() ?? "";
      if (name.length === 0 || name.length > MAX_QUERY_LENGTH) {
        json(response, { error: "invalid artist name" }, 400);
        return;
      }
      const fullEnrichment = url.searchParams.get("enrichment") === "full";
      const metadata = await runSingleFlight(
        artistMetadataInflight,
        fullEnrichment ? `full:${name}` : name,
        () =>
          fetchArtistMetadata(name, {
            youtubeArtist: (artistName) =>
              getYoutube().then((provider) => provider.getMusicArtistProfile(artistName)),
            ...(fullEnrichment
              ? {
                  enrichmentDeadlineMs: METADATA_BACKGROUND_ENRICHMENT_DEADLINE_MS,
                  enrichmentProviderTimeoutMs: METADATA_BACKGROUND_ENRICHMENT_DEADLINE_MS,
                }
              : { enrichmentDeadlineMs: metadataEnrichmentDeadlineMs() }),
          }),
      );
      json(response, metadata, 200);
      return;
    }

    if (request.method === "GET" && url.pathname === "/album/metadata") {
      const artist = url.searchParams.get("artist")?.trim() ?? "";
      const album = url.searchParams.get("album")?.trim() ?? "";
      if (
        artist.length === 0 ||
        album.length === 0 ||
        artist.length > MAX_QUERY_LENGTH ||
        album.length > MAX_QUERY_LENGTH
      ) {
        json(response, { error: "invalid artist or album" }, 400);
        return;
      }
      const fullEnrichment = url.searchParams.get("enrichment") === "full";
      const key = JSON.stringify([artist, album, fullEnrichment]);
      const enrichmentOptions = fullEnrichment
        ? {
            enrichmentDeadlineMs: METADATA_BACKGROUND_ENRICHMENT_DEADLINE_MS,
            enrichmentProviderTimeoutMs: METADATA_BACKGROUND_ENRICHMENT_DEADLINE_MS,
          }
        : { enrichmentDeadlineMs: metadataEnrichmentDeadlineMs() };
      const metadata = await runSingleFlight(albumMetadataInflight, key, () =>
        fetchAlbumMetadata(artist, album, enrichmentOptions),
      );
      json(response, metadata, 200);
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
      const body = asJsonRecord(await readJsonBody(request));
      if (body === null) {
        json(response, { error: "invalid metadata query" }, 400);
        return;
      }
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
      const result = await lookupMetadataCandidates({
        title,
        artist,
        album,
        albumArtist,
        durationMs,
        query,
        limit,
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

    if (request.method === "POST" && url.pathname === "/lyrics/candidates") {
      const rawBody = await readJsonBody(request);
      const body = Predicate.isObject(rawBody) ? rawBody : {};
      const query = typeof body.query === "string" ? body.query.trim() : "";
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const artist = typeof body.artist === "string" ? body.artist.trim() : "";
      const durationMs =
        typeof body.durationMs === "number" && Number.isFinite(body.durationMs)
          ? Math.max(0, Math.round(body.durationMs))
          : 0;
      if (
        (query.length === 0 && title.length === 0) ||
        query.length > MAX_QUERY_LENGTH ||
        artist.length + title.length > MAX_QUERY_LENGTH
      ) {
        json(response, { error: "invalid lyrics search query" }, 400);
        return;
      }
      const found = await searchLyricsCandidates({
        ...(query.length > 0 ? { query } : {}),
        ...(title.length > 0 ? { title } : {}),
        ...(artist.length > 0 ? { artist } : {}),
        ...(durationMs > 0 ? { durationMs } : {}),
      });
      cacheLyricsCandidates(found.candidates);
      json(response, {
        query: found.query,
        candidates: found.candidates.map(
          ({ content: _content, extension: _extension, ...summary }) => summary,
        ),
      });
      return;
    }

    const lyricsCandidateMatch = /^\/lyrics\/candidate\/([a-f0-9]{16})$/u.exec(url.pathname);
    if (request.method === "GET" && lyricsCandidateMatch !== null) {
      const candidateId = lyricsCandidateMatch[1]!;
      const entry = lyricsCandidateCache.get(candidateId);
      if (!entry || entry.expiresAt <= Date.now()) {
        lyricsCandidateCache.delete(candidateId);
        json(response, { error: "lyrics candidate expired" }, 404);
        return;
      }
      json(response, {
        id: entry.candidate.id,
        source: entry.candidate.source,
        format: entry.candidate.format,
        extension: entry.candidate.extension,
        content: entry.candidate.content,
      });
      return;
    }

    const youtubeStream = /^\/youtube\/([A-Za-z0-9_-]{11})\/stream$/u.exec(url.pathname);
    if (request.method === "GET" && youtubeStream !== null) {
      const videoId = youtubeStream[1]!;
      let cachedFull = youtubeAudioCache.get(videoId);
      if (cachedFull !== undefined && cachedFull.expiresAt <= Date.now()) {
        youtubeAudioCache.delete(videoId);
        youtubeAudioCacheBytes -= cachedFull.data.byteLength;
        cachedFull = undefined;
      }
      if (cachedFull !== undefined) {
        serveBufferedYoutubeAudio(request, response, cachedFull);
        return;
      }
      const diskAudio = await statDiskYoutubeAudio(videoId, cacheDir);
      if (diskAudio !== null) {
        await serveDiskYoutubeAudio(request, response, diskAudio);
        return;
      }
      const inflightAudio = youtubeAudioInflight.get(videoId);
      if (inflightAudio !== undefined) {
        const audio = await inflightAudio;
        serveBufferedYoutubeAudio(request, response, audio);
        return;
      }
      const ytDlpAvailable = (await optionalYtDlp()) !== undefined;
      const streamed = await proxyDirectYoutubeStream(videoId, request, response, {
        cacheDir,
        ...(ytDlpAvailable ? { download: downloadYoutubeAudio } : {}),
      });
      if (streamed) {
        // Direct streaming already starts a format-matched background download when
        // yt-dlp is available. A generic prefetch here can race a partial prewarm range
        // with a different codec/container and poison the fallback cache.
        if (!ytDlpAvailable) prefetchYoutubeAudio(videoId, cacheDir);
        return;
      }
      const audio = await downloadYoutubeAudio(videoId, cacheDir);
      serveBufferedYoutubeAudio(request, response, audio);
      return;
    }

    if (!soulseek) {
      if (url.pathname.startsWith("/soulseek/"))
        json(response, { error: "Soulseek disabled" }, 503);
      else json(response, { error: "not found" }, 404);
      return;
    }

    if (request.method === "POST" && url.pathname === "/soulseek/searches") {
      const body = asJsonRecord(await readJsonBody(request));
      if (body === null) {
        json(response, { error: "invalid query" }, 400);
        return;
      }
      const query = typeof body.query === "string" ? body.query.trim() : "";
      if (query.length === 0 || query.length > MAX_QUERY_LENGTH) {
        json(response, { error: "invalid query" }, 400);
        return;
      }
      const upstream = await soulseek.search(query);
      const payload: unknown = await upstream.json();
      json(response, payload, upstream.status);
      return;
    }

    const soulseekSearch = /^\/soulseek\/searches\/([A-Za-z0-9._-]{1,160})$/u.exec(url.pathname);
    if (request.method === "GET" && soulseekSearch !== null) {
      const upstream = await soulseek.searchStatus(soulseekSearch[1]!);
      const payload: unknown = await upstream.json();
      json(response, payload, upstream.status);
      return;
    }

    if (request.method === "GET" && url.pathname === "/soulseek/transfers") {
      const upstream = await soulseek.status();
      const payload: unknown = await upstream.json();
      for (const peer of extractCompletedDownloadPeers(payload)) {
        await makePeerDownloadsReadable(peer);
      }
      json(response, payload, upstream.status);
      return;
    }

    if (request.method === "POST" && url.pathname === "/soulseek/transfers") {
      const body = asJsonRecord(await readJsonBody(request));
      if (body === null) {
        json(response, { error: "invalid transfer target" }, 400);
        return;
      }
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
      const upstream = await soulseek.download(body.peerUsername, body.filename);
      const payload: unknown = await upstream.json();
      if (typeof payload === "object" && payload !== null) {
        const record = payload as {
          status?: unknown;
          state?: unknown;
          peer_username?: unknown;
          peerUsername?: unknown;
          username?: unknown;
        };
        const peerName = transferPeerUsername(record, body.peerUsername);
        if (isCompletedTransferState(record.status ?? record.state) && peerName !== undefined) {
          await makePeerDownloadsReadable(peerName);
        }
      }
      json(response, payload, upstream.status);
      return;
    }

    const transferId = /^\/soulseek\/transfers\/([A-Za-z0-9._-]{1,160})$/u.exec(url.pathname);
    if (request.method === "GET" && transferId !== null) {
      const upstream = await soulseek.status(transferId[1]!);
      const payload: unknown = await upstream.json();
      if (typeof payload === "object" && payload !== null) {
        const record = payload as {
          status?: unknown;
          state?: unknown;
          peer_username?: unknown;
          peerUsername?: unknown;
          username?: unknown;
        };
        const peerName = transferPeerUsername(record);
        if (isCompletedTransferState(record.status ?? record.state) && peerName !== undefined) {
          await makePeerDownloadsReadable(peerName);
        }
      }
      json(response, payload, upstream.status);
      return;
    }

    json(response, { error: "not found" }, 404);
  } catch (error) {
    if (!response.headersSent) {
      respondForAcquisitionError(response, error);
    } else {
      response.destroy();
    }
  }
};

export const createAcquisitionServer = (
  options: { readonly youtubeCacheDir?: string } = {},
): NodeHttp.Server => {
  const cacheDir = options.youtubeCacheDir ?? config.youtubeCacheDir;
  return NodeHttp.createServer((request, response) => {
    void handleAcquisitionRequest(request, response, cacheDir).catch(() => {
      if (!response.destroyed) response.destroy();
    });
  });
};

const server = createAcquisitionServer();

const TOOL_UPDATE_INTERVAL_MS = 24 * 60 * 60_000;

export function startAcquisitionServer(): void {
  let toolUpdateTimer: ReturnType<typeof setInterval> | undefined;
  const runAutoToolUpdate = (): void => {
    void tools
      .updateAll(HOST_ARCH)
      .then((results) => {
        for (const item of results) {
          if (item.ok && item.updated) {
            console.log(`grace-acquisition: updated ${item.toolId} to ${item.version}`);
            if (item.toolId === "bgutil-pot") {
              reWarmPoTokens();
            }
          } else if (!item.ok) {
            console.warn(`grace-acquisition: ${item.toolId} update skipped: ${item.error}`);
          }
        }
      })
      .catch(() => {});
  };

  server.listen(config.port, config.host, () => {
    if (process.env.GRACE_AUTO_UPDATE_TOOLS !== "false") {
      runAutoToolUpdate();
      toolUpdateTimer = setInterval(runAutoToolUpdate, TOOL_UPDATE_INTERVAL_MS);
      toolUpdateTimer.unref?.();
    }
  });

  const shutdown = (): void => {
    if (toolUpdateTimer) clearInterval(toolUpdateTimer);
    youtubeInstance?.tokens.dispose();
    soulseek?.dispose();
    server.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (import.meta.main) {
  startAcquisitionServer();
}

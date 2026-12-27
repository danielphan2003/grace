// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off globalConsole:off -- Background Soulseek quality-ranking and auto-download orchestrator; logs sanitized job failure causes outside the Effect runtime.
import type { Track } from "@grace/contracts";

export type UpgradeStatus =
  | "searching"
  | "downloading"
  | "importing"
  | "ready"
  | "no_match"
  | "failed";

export interface UpgradeRequest {
  readonly trackId: string;
  readonly artist: string;
  readonly title: string;
  readonly album: string;
  readonly durationMs: number;
  readonly artworkUrl?: string;
  readonly searchQuery?: string;
}

export interface UpgradeJob {
  readonly trackId: string;
  readonly artist: string;
  readonly title: string;
  readonly album: string;
  readonly durationMs: number;
  readonly status: UpgradeStatus;
  readonly selectedCodec?: string;
  readonly selectedBitrateKbps?: number;
  readonly selectedFilename?: string;
  readonly peerUsername?: string;
  readonly transferStatus?: string;
  readonly bytesTransferred?: number;
  readonly totalBytes?: number;
  readonly progress?: number;
  readonly candidateIndex?: number;
  readonly candidateCount?: number;
  readonly relativePath?: string;
  readonly upgradedTrack?: Track;
  readonly verifiedQualityScore?: number;
  readonly verifiedLossless?: boolean;
  readonly error?: string;
  readonly updatedAtMs: number;
}

export interface PeerReputation {
  readonly measured_bytes_per_sec: number | null;
  readonly success_count: number;
  readonly failure_count: number;
  readonly timeout_count: number;
  readonly cooldown_until: number;
}

type PeerOutcome = "success" | "failure" | "timeout" | "rejected";

export interface PeerHistory {
  readonly load: () => Promise<ReadonlyMap<string, PeerReputation>>;
  readonly record: (username: string, outcome: PeerOutcome, bytesPerSec?: number) => Promise<void>;
}

export interface UpgradeManagerTiming {
  readonly peers?: PeerHistory;
  readonly searchPollMs?: number;
  readonly transferPollMs?: number;
  readonly stallZeroBytesTimeoutMs?: number;
  readonly stallActiveTimeoutMs?: number;
  readonly maxTransferDurationMs?: number;
  readonly albumConcurrency?: number | undefined;
  readonly onJobUpdated?: (job: UpgradeJob) => void;
  readonly onExistingLibraryMatch?: (
    existingTrack: Track,
    virtualTrackId: string,
  ) => Promise<Track | null>;
}

const DEFAULT_ALBUM_CONCURRENCY = 4;
const MAX_ALBUM_CONCURRENCY = 8;

const resolveAlbumConcurrency = (configured: number | undefined): number => {
  if (configured === undefined || !Number.isFinite(configured)) return DEFAULT_ALBUM_CONCURRENCY;
  return Math.max(1, Math.min(Math.floor(configured), MAX_ALBUM_CONCURRENCY));
};

interface SoulseekTransferPayload {
  readonly id?: string | number;
  readonly status?: string;
  readonly state?: string;
  readonly direction?: string;
  readonly peer_username?: string;
  readonly peerUsername?: string;
  readonly username?: string;
  readonly filename?: string;
  readonly size?: number | null;
  readonly bytes_transferred?: number | null;
  readonly bytesTransferred?: number | null;
  readonly bitrate?: number | null;
  readonly bitRate?: number | null;
  readonly length?: number | null;
  readonly created_at?: string | number | null;
  readonly requestedAt?: string | number | null;
  readonly enqueuedAt?: string | number | null;
  readonly started_at?: string | number | null;
  readonly startedAt?: string | number | null;
  readonly updated_at?: string | number | null;
  readonly endedAt?: string | number | null;
}

const normalizeSlskPath = (raw: string): string => raw.replace(/\\/gu, "/").trim().toLowerCase();

const resolveBitrate = (payload: {
  readonly bitrate?: number | null;
  readonly bitRate?: number | null;
}): number | undefined => {
  if (typeof payload.bitrate === "number") return payload.bitrate;
  if (typeof payload.bitRate === "number") return payload.bitRate;
  return undefined;
};

const parseOptionalTimestampMs = (raw: string | number | null | undefined): number | null => {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1_000_000_000_000 ? raw : raw * 1000;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric > 0) {
        return numeric > 1_000_000_000_000 ? numeric : numeric * 1000;
      }
      return null;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};

interface SoulseekResult {
  readonly username?: string;
  readonly filename?: string;
  readonly size?: number;
  readonly bitrate?: number;
  readonly bitRate?: number | null;
  readonly length?: number | null;
  readonly hasFreeUploadSlot?: boolean;
  readonly uploadSpeed?: number;
  readonly queueLength?: number;
}

interface SoulseekPeerResponse extends SoulseekResult {
  readonly files?: ReadonlyArray<SoulseekResult>;
}

export const flattenSoulseekPollPayload = (payload: {
  readonly results?: ReadonlyArray<SoulseekResult>;
  readonly responses?: ReadonlyArray<SoulseekPeerResponse>;
}): ReadonlyArray<SoulseekResult> => {
  const out: Array<SoulseekResult> = [];
  if (Array.isArray(payload.results)) {
    for (const item of payload.results) {
      out.push(item);
    }
  }
  if (Array.isArray(payload.responses)) {
    for (const peer of payload.responses) {
      if (!peer.username || !Array.isArray(peer.files)) continue;
      for (const file of peer.files) {
        const kbps = resolveBitrate(file);
        out.push({
          ...file,
          username: file.username ?? peer.username,
          ...(kbps === undefined ? {} : { bitrate: kbps }),
          ...(peer.uploadSpeed === undefined
            ? {}
            : { uploadSpeed: file.uploadSpeed ?? peer.uploadSpeed }),
          ...(peer.queueLength === undefined
            ? {}
            : { queueLength: file.queueLength ?? peer.queueLength }),
          ...(peer.hasFreeUploadSlot === undefined
            ? {}
            : { hasFreeUploadSlot: file.hasFreeUploadSlot ?? peer.hasFreeUploadSlot }),
        });
      }
    }
  }
  return out;
};

const SUPPORTED_EXT_TIERS: Readonly<
  Record<string, { readonly tier: number; readonly codec: string }>
> = {
  ".flac": { tier: 1000, codec: "flac" },
  ".wav": { tier: 920, codec: "wav" },
  ".m4a": { tier: 420, codec: "aac" },
  ".opus": { tier: 440, codec: "opus" },
  ".ogg": { tier: 410, codec: "ogg" },
  ".mp3": { tier: 400, codec: "mp3" },
};

const UNWANTED_TOKENS = [
  "karaoke",
  "instrumental",
  "acapella",
  "a capella",
  "cover",
  "live",
  "remix",
  "sped up",
  "slowed",
  "reverb",
  "nightcore",
  "demo",
  "8d",
  "ringtone",
];

const normalize = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const tokensOf = (value: string): ReadonlyArray<string> =>
  normalize(value)
    .split(" ")
    .filter((token) => token.length >= 2);

const hasNormalizedPhrase = (haystack: string, phrase: string): boolean =>
  haystack.length > 0 && phrase.length > 0 && ` ${haystack} `.includes(` ${phrase} `);

const extensionOf = (filename: string): string => {
  const normalized = filename.replaceAll("\\", "/");
  const dot = normalized.lastIndexOf(".");
  if (dot < 0) return "";
  return normalized.slice(dot).toLowerCase();
};

const directoryOf = (result: SoulseekResult) => {
  const path = normalizeSlskPath(result.filename ?? "");
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
};

const directoryKey = (result: SoulseekResult) =>
  `${result.username?.toLowerCase()}\0${directoryOf(result)}`;

interface AlbumMatches {
  readonly tracks: ReadonlyMap<string, ReadonlyArray<SoulseekResult>>;
  readonly coverage: ReadonlyMap<string, number>;
}

// Assign each remote file to at most one title. A suffix match on its own
// could replace "Love" with "Endless Love" or count one file twice.
const matchAlbum = (
  results: ReadonlyArray<SoulseekResult>,
  artist: string,
  album: string,
  titles: ReadonlyArray<string>,
): AlbumMatches => {
  const wanted = new Set<string>();
  const ambiguous = new Set<string>();
  for (const title of titles.map(normalize).filter(Boolean)) {
    if (wanted.has(title)) ambiguous.add(title);
    wanted.add(title);
  }
  const artistName = normalize(artist);
  const albumName = normalize(album);
  const tracks = new Map<string, Array<SoulseekResult>>();
  const directories = new Map<string, Set<string>>();
  for (const result of results) {
    if (!result.username || !result.filename || !SUPPORTED_EXT_TIERS[extensionOf(result.filename)])
      continue;
    const directory = normalize(directoryOf(result));
    const stem = normalize(baseFilenameOf(result.filename).replace(/\.[^.]+$/u, ""));
    const numbered = stem.replace(/^\d{1,3} /u, "");
    const artistPrefix = artistName + " ";
    const named = numbered.startsWith(artistPrefix)
      ? numbered.slice(artistPrefix.length)
      : numbered;
    const title = [stem, numbered, named].find((t) => wanted.has(t));
    if (
      !title ||
      ambiguous.has(title) ||
      !(
        numbered.startsWith(artistPrefix) ||
        (artistName && (" " + directory + " ").includes(" " + artistName + " ")) ||
        (albumName && (" " + directory + " ").includes(" " + albumName + " "))
      )
    )
      continue;
    const matches = tracks.get(title) ?? [];
    matches.push(result);
    tracks.set(title, matches);
    if (!directory) continue;
    const key = directoryKey(result);
    const found = directories.get(key) ?? new Set<string>();
    found.add(title);
    directories.set(key, found);
  }
  const coverage = new Map<string, number>();
  if (wanted.size > 1) {
    for (const [key, found] of directories) coverage.set(key, found.size / wanted.size);
  }
  return { tracks, coverage };
};

interface RankingContext {
  readonly album?: string;
  readonly titles?: ReadonlyArray<string>;
  readonly matches?: AlbumMatches;
  readonly peers?: ReadonlyMap<string, PeerReputation>;
  readonly preferredDirectory?: string;
}

const peerScore = (result: SoulseekResult, history?: PeerReputation): number => {
  const advertised = Math.max(0, result.uploadSpeed ?? 0);
  const observed = history?.measured_bytes_per_sec;
  const speed = observed ?? advertised;
  // Unproven advertisements get limited weight. Penalize large discrepancies
  // as well as slow absolute speeds, even when a peer claims a fast link.
  const speedScore =
    observed == null
      ? Math.min(30, 5 * Math.log2(1 + speed / 100_000))
      : Math.min(120, Math.max(-120, 35 * Math.log2(Math.max(1, speed) / 250_000))) -
        (advertised > observed * 4 ? 40 : 0);
  if (!history) return speedScore;
  const losses = history.failure_count + 2 * history.timeout_count;
  return (
    speedScore + (30 * history.success_count - 200 * losses) / (history.success_count + losses + 2)
  );
};

const scoreSoulseekCandidate = (
  result: SoulseekResult,
  artist: string,
  title: string,
  durationMs: number,
  context: RankingContext = {},
  coverage = 0,
): { readonly score: number; readonly codec: string } | null => {
  if (!result.username || !result.filename) return null;
  const ext = extensionOf(result.filename);
  const info = SUPPORTED_EXT_TIERS[ext];
  if (info === undefined) return null;

  const history = context.peers?.get(result.username.toLowerCase());
  if (history && history.cooldown_until > Date.now()) return null;
  const normalizedPath = normalize(result.filename);
  const wantedTitle = normalize(title);
  const titleTokens = tokensOf(title);
  if (titleTokens.length === 0 && !context.titles && !context.matches) return null;

  const matchedTitleTokens = titleTokens.filter((token) => normalizedPath.includes(token));
  if (matchedTitleTokens.length < Math.ceil(titleTokens.length * 0.6)) return null;

  const wantedContext = [wantedTitle, normalize(artist), normalize(context.album ?? "")]
    .filter(Boolean)
    .join(" ");
  for (const bad of UNWANTED_TOKENS) {
    if (hasNormalizedPhrase(normalizedPath, bad) && !hasNormalizedPhrase(wantedContext, bad)) {
      return null;
    }
  }

  const targetSec = durationMs > 0 ? durationMs / 1000 : 0;
  let durationScore = 0;
  if (targetSec > 0 && typeof result.length === "number" && result.length > 0) {
    const diff = Math.abs(result.length - targetSec);
    if (diff > 20) return null;
    if (diff <= 3) durationScore = 80;
    else if (diff <= 8) durationScore = 50;
    else durationScore = 20;
  }

  const artistTokens = tokensOf(artist);
  const artistMatches = artistTokens.filter((token) => normalizedPath.includes(token)).length;
  const artistScore = artistTokens.length > 0 && artistMatches > 0 ? 60 : 0;

  const kbps = Math.max(0, resolveBitrate(result) ?? 0);
  let qualityScore = info.tier;
  if (info.tier >= 900) {
    // Prefer higher bit-depth / sample-rate lossless files (moderately larger size) without favoring bloated rips.
    const sizeMb = typeof result.size === "number" ? result.size / 1_000_000 : 0;
    if (sizeMb >= 25 && sizeMb <= 140) qualityScore += 40;
    else if (sizeMb >= 10 && sizeMb < 25) qualityScore += 20;
    qualityScore += Math.min(30, kbps / 32);
  } else {
    qualityScore += Math.min(320, kbps);
  }

  const slotScore =
    result.hasFreeUploadSlot === true
      ? 50
      : result.queueLength !== undefined && result.queueLength <= 2
        ? 25
        : 0;
  const album = normalize(context.album ?? "");
  const albumScore = album && normalize(directoryOf(result)).includes(album) ? 35 : 0;
  const continuity = context.preferredDirectory === directoryKey(result) ? 100 : 0;
  return {
    score:
      qualityScore +
      durationScore +
      artistScore +
      slotScore +
      peerScore(result, history) +
      albumScore +
      coverage * 160 +
      continuity,
    codec: info.codec,
  };
};

export const rankSoulseekCandidates = (
  results: ReadonlyArray<SoulseekResult>,
  artist: string,
  title: string,
  durationMs: number,
  context: RankingContext = {},
): ReadonlyArray<{
  readonly result: SoulseekResult;
  readonly score: number;
  readonly codec: string;
}> => {
  const scored: Array<{
    readonly result: SoulseekResult;
    readonly score: number;
    readonly codec: string;
  }> = [];
  const matches =
    context.matches ??
    (context.titles ? matchAlbum(results, artist, context.album ?? "", context.titles) : undefined);
  const candidates = matches ? (matches.tracks.get(normalize(title)) ?? []) : results;
  for (const result of candidates) {
    const coverage = matches?.coverage.get(directoryKey(result)) ?? 0;
    const verdict = scoreSoulseekCandidate(result, artist, title, durationMs, context, coverage);
    if (verdict !== null) {
      scored.push({ result, score: verdict.score, codec: verdict.codec });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
};

const SEARCH_INITIAL_POLL_MS = 100;
const TRANSFER_INITIAL_POLL_MS = 100;

const isTransferCompleted = (status: string | undefined): boolean => {
  const s = status?.toLowerCase() ?? "";
  return s === "completed" || s === "complete" || s === "succeeded";
};

const isTransferTerminalFailure = (status: string | undefined): boolean => {
  const s = status?.toLowerCase() ?? "";
  return (
    s.includes("fail") ||
    s.includes("abort") ||
    s.includes("cancel") ||
    s.includes("denied") ||
    s.includes("error") ||
    s.includes("reject") ||
    s.includes("timeout") ||
    s.includes("timed out")
  );
};

const extractTransferBytes = (
  payload: SoulseekTransferPayload,
  fallbackSize?: number,
): {
  readonly bytesTransferred: number;
  readonly totalBytes?: number;
  readonly progress?: number;
} => {
  const rawTransferred =
    typeof payload.bytes_transferred === "number" && Number.isFinite(payload.bytes_transferred)
      ? payload.bytes_transferred
      : typeof payload.bytesTransferred === "number" && Number.isFinite(payload.bytesTransferred)
        ? payload.bytesTransferred
        : 0;
  const bytesTransferred = Math.max(0, Math.round(rawTransferred));
  const rawTotal =
    typeof payload.size === "number" && Number.isFinite(payload.size) && payload.size > 0
      ? payload.size
      : typeof fallbackSize === "number" && Number.isFinite(fallbackSize) && fallbackSize > 0
        ? fallbackSize
        : undefined;
  const totalBytes = rawTotal === undefined ? undefined : Math.round(rawTotal);
  const progress =
    totalBytes !== undefined && totalBytes > 0
      ? Math.max(0, Math.min(1, bytesTransferred / totalBytes))
      : undefined;
  return {
    bytesTransferred,
    ...(totalBytes === undefined ? {} : { totalBytes }),
    ...(progress === undefined ? {} : { progress }),
  };
};

// Transfer timestamps exclude time spent in the queue. Fall back to our
// observation window when the backend only supplies byte counters.
const observedSpeed = (payload: SoulseekTransferPayload, bytes: number, elapsedMs: number) => {
  const start = parseOptionalTimestampMs(payload.started_at ?? payload.startedAt);
  const end = parseOptionalTimestampMs(payload.updated_at ?? payload.endedAt);
  const duration = start !== null && end !== null && end > start ? end - start : elapsedMs;
  return duration > 0 && bytes > 0 ? (bytes * 1000) / duration : undefined;
};

const normalizeTransferEntry = (
  raw: SoulseekTransferPayload,
  fallbackPeer?: string,
): SoulseekTransferPayload | null => {
  if (typeof raw.direction === "string" && raw.direction.toLowerCase() !== "download") {
    return null;
  }
  const status = raw.status ?? raw.state;
  const peerUsername = raw.peer_username ?? raw.peerUsername ?? raw.username ?? fallbackPeer;
  const bytesTransferred = raw.bytes_transferred ?? raw.bytesTransferred;
  const createdAt = raw.created_at ?? raw.enqueuedAt ?? raw.requestedAt;
  const startedAt = raw.started_at ?? raw.startedAt;
  const updatedAt = raw.updated_at ?? raw.endedAt;
  const bitrate = resolveBitrate(raw);
  return {
    ...raw,
    ...(status === undefined ? {} : { status }),
    ...(peerUsername === undefined ? {} : { peer_username: peerUsername }),
    ...(bytesTransferred === undefined ? {} : { bytes_transferred: bytesTransferred }),
    ...(createdAt === undefined ? {} : { created_at: createdAt }),
    ...(startedAt === undefined ? {} : { started_at: startedAt }),
    ...(updatedAt === undefined ? {} : { updated_at: updatedAt }),
    ...(bitrate === undefined ? {} : { bitrate }),
  };
};

export const extractTransfersList = (payload: unknown): ReadonlyArray<SoulseekTransferPayload> => {
  const rawItems: ReadonlyArray<unknown> = Array.isArray(payload)
    ? payload
    : typeof payload === "object" && payload !== null
      ? Array.isArray((payload as { transfers?: unknown }).transfers)
        ? (payload as { transfers: ReadonlyArray<unknown> }).transfers
        : []
      : [];

  const out: Array<SoulseekTransferPayload> = [];
  for (const item of rawItems) {
    if (typeof item !== "object" || item === null) continue;
    const group = item as { username?: unknown; directories?: unknown };
    if (Array.isArray(group.directories)) {
      const groupUser =
        typeof group.username === "string" && group.username.length > 0
          ? group.username
          : undefined;
      for (const dir of group.directories) {
        if (typeof dir !== "object" || dir === null) continue;
        const files = (dir as { files?: unknown }).files;
        if (!Array.isArray(files)) continue;
        for (const file of files) {
          if (typeof file !== "object" || file === null) continue;
          const normalized = normalizeTransferEntry(file as SoulseekTransferPayload, groupUser);
          if (normalized !== null) out.push(normalized);
        }
      }
      continue;
    }
    const normalized = normalizeTransferEntry(item as SoulseekTransferPayload);
    if (normalized !== null) out.push(normalized);
  }
  return out;
};

const baseFilenameOf = (filename: string): string =>
  (filename.replaceAll("\\", "/").split("/").at(-1) ?? filename).trim().toLowerCase();

interface AlbumSearch {
  readonly matches: AlbumMatches;
  preferredDirectory?: string;
}

interface LibraryUpgrade {
  readonly filePath: string;
  readonly search: AlbumSearch;
}

export class UpgradeManager {
  private readonly peers: PeerHistory | undefined;
  private readonly jobs = new Map<string, UpgradeJob>();
  private readonly inflight = new Map<string, Promise<UpgradeJob>>();
  private readonly acquisitionBaseUrl: string;
  private readonly importerBaseUrl: string;
  private readonly onImported: (
    relativePath: string,
    virtualTrackId: string,
    artworkUrl?: string,
  ) => Promise<Track | null>;
  private readonly findExistingLibraryMatch: (
    artist: string,
    title: string,
    durationMs: number,
    album?: string,
  ) => Promise<Track | null>;
  private readonly onExistingLibraryMatch:
    | ((existingTrack: Track, virtualTrackId: string) => Promise<Track | null>)
    | undefined;
  private readonly searchPollMs: number;
  private readonly transferPollMs: number;
  private readonly stallZeroBytesTimeoutMs: number;
  private readonly stallActiveTimeoutMs: number;
  private readonly maxTransferDurationMs: number;
  private readonly albumConcurrency: number;
  private readonly onJobUpdated: ((job: UpgradeJob) => void) | undefined;
  private readonly lifecycle = new AbortController();

  constructor(
    acquisitionBaseUrl: string,
    importerBaseUrl: string,
    onImported: (
      relativePath: string,
      virtualTrackId: string,
      artworkUrl?: string,
    ) => Promise<Track | null>,
    findExistingLibraryMatch: (
      artist: string,
      title: string,
      durationMs: number,
      album?: string,
    ) => Promise<Track | null>,
    timing: UpgradeManagerTiming = {},
  ) {
    this.peers = timing.peers;
    this.acquisitionBaseUrl = acquisitionBaseUrl;
    this.importerBaseUrl = importerBaseUrl;
    this.onImported = onImported;
    this.findExistingLibraryMatch = findExistingLibraryMatch;
    this.onExistingLibraryMatch = timing.onExistingLibraryMatch;
    this.searchPollMs = timing.searchPollMs ?? 1_500;
    this.transferPollMs = timing.transferPollMs ?? 2_000;
    this.stallZeroBytesTimeoutMs = timing.stallZeroBytesTimeoutMs ?? 30_000;
    this.stallActiveTimeoutMs = timing.stallActiveTimeoutMs ?? 45_000;
    this.maxTransferDurationMs = timing.maxTransferDurationMs ?? 360_000;
    this.albumConcurrency = resolveAlbumConcurrency(timing.albumConcurrency);
    this.onJobUpdated = timing.onJobUpdated;
  }

  get(trackId: string): UpgradeJob | undefined {
    return this.jobs.get(trackId);
  }

  shutdown(): void {
    this.lifecycle.abort();
  }

  private requestSignal(timeoutMs: number): AbortSignal {
    return AbortSignal.any([this.lifecycle.signal, AbortSignal.timeout(timeoutMs)]);
  }

  private assertActive(): void {
    if (this.lifecycle.signal.aborted) {
      throw new Error("Upgrade cancelled");
    }
  }

  private sleep(ms: number): Promise<void> {
    const signal = this.lifecycle.signal;
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async upgradeAlbum(
    tracks: ReadonlyArray<{ readonly request: UpgradeRequest; readonly filePath: string }>,
    titles: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<UpgradeJob>> {
    const first = tracks[0]?.request;
    if (!first || this.lifecycle.signal.aborted) return [];
    let results: ReadonlyArray<SoulseekResult>;
    try {
      results = await this.search(`${first.artist} ${first.album}`);
    } catch (error) {
      if (this.lifecycle.signal.aborted) return [];
      throw error;
    }
    if (this.lifecycle.signal.aborted) return [];
    const search: AlbumSearch = { matches: matchAlbum(results, first.artist, first.album, titles) };
    const seenTrackIds = new Set<string>();
    const runnable: Array<{ readonly request: UpgradeRequest; readonly filePath: string }> = [];
    for (const track of tracks) {
      if (seenTrackIds.has(track.request.trackId) || this.inflight.has(track.request.trackId)) {
        continue;
      }
      seenTrackIds.add(track.request.trackId);
      runnable.push(track);
    }
    const jobs: Array<UpgradeJob | undefined> = new Array<UpgradeJob | undefined>(runnable.length);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < runnable.length) {
        if (this.lifecycle.signal.aborted) return;
        const index = nextIndex;
        nextIndex += 1;
        const { request, filePath } = runnable[index]!;
        const started = this.startJob(request, { filePath, search });
        try {
          jobs[index] = (await this.inflight.get(request.trackId)) ?? started;
        } catch {
          jobs[index] = this.jobs.get(request.trackId) ?? started;
        }
      }
    };
    const workerCount = Math.min(this.albumConcurrency, runnable.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return jobs.filter((job): job is UpgradeJob => job !== undefined);
  }

  start(req: UpgradeRequest): UpgradeJob {
    return this.startJob(req);
  }

  private startJob(req: UpgradeRequest, library?: LibraryUpgrade): UpgradeJob {
    const existing = this.jobs.get(req.trackId);
    if (
      existing !== undefined &&
      (existing.status === "searching" ||
        existing.status === "downloading" ||
        existing.status === "importing" ||
        (existing.status === "ready" && !library))
    ) {
      return existing;
    }

    const initial: UpgradeJob = {
      ...req,
      status: "searching",
      updatedAtMs: Date.now(),
    };
    this.setJob(initial);
    const promise = this.run(req, library)
      .then(() => this.jobs.get(req.trackId) ?? initial)
      .finally(() => {
        if (this.inflight.get(req.trackId) === promise) {
          this.inflight.delete(req.trackId);
        }
      });
    this.inflight.set(req.trackId, promise);
    return initial;
  }

  startAndWait(req: UpgradeRequest): Promise<UpgradeJob> {
    const running = this.inflight.get(req.trackId);
    if (running !== undefined) return running;
    const job = this.start(req);
    return this.inflight.get(req.trackId) ?? Promise.resolve(job);
  }

  private setJob(job: UpgradeJob): void {
    // Delete-then-set keeps Map iteration in LRU recency order.
    this.jobs.delete(job.trackId);
    this.jobs.set(job.trackId, job);
    if (this.jobs.size > 64) {
      let evictKey: string | undefined;
      for (const [key, value] of this.jobs) {
        if (value.status === "ready" || value.status === "failed" || value.status === "no_match") {
          evictKey = key;
          break;
        }
      }
      if (evictKey === undefined) {
        evictKey = this.jobs.keys().next().value;
      }
      if (evictKey !== undefined) this.jobs.delete(evictKey);
    }
  }

  private update(trackId: string, patch: Partial<UpgradeJob>): void {
    const current = this.jobs.get(trackId);
    if (current === undefined) return;
    const next = { ...current, ...patch, updatedAtMs: Date.now() };
    if (next.status === "ready") delete next.error;
    this.setJob(next);
    this.onJobUpdated?.(next);
  }

  private async search(
    query: string,
    req?: UpgradeRequest,
  ): Promise<ReadonlyArray<SoulseekResult>> {
    const searchResponse = await fetch(new URL("/soulseek/searches", this.acquisitionBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
      signal: this.requestSignal(10_000),
      redirect: "error",
    });
    if (!searchResponse.ok) {
      throw new Error("Soulseek search unavailable");
    }
    const searchPayload = (await searchResponse.json()) as { id?: string };
    if (!searchPayload.id) {
      throw new Error("Soulseek search did not start");
    }

    let results: ReadonlyArray<SoulseekResult> = [];
    const searchStartedAtMs = Date.now();
    const searchBudgetMs = this.searchPollMs * 7;

    for (let attempt = 0; ; attempt++) {
      this.assertActive();
      if (attempt > 0) {
        const remainingMs = searchBudgetMs - (Date.now() - searchStartedAtMs);
        if (remainingMs <= 0) break;
        await this.sleep(
          Math.min(this.searchPollMs, SEARCH_INITIAL_POLL_MS * 2 ** (attempt - 1), remainingMs),
        );
        this.assertActive();
      }
      const pollResponse = await fetch(
        new URL(
          `/soulseek/searches/${encodeURIComponent(searchPayload.id)}`,
          this.acquisitionBaseUrl,
        ),
        { signal: this.requestSignal(8_000), redirect: "error" },
      );
      if (!pollResponse.ok) continue;
      const pollPayload = (await pollResponse.json()) as {
        results?: ReadonlyArray<SoulseekResult>;
        responses?: ReadonlyArray<SoulseekPeerResponse>;
        isComplete?: boolean;
        status?: string;
        state?: string;
      };
      results = flattenSoulseekPollPayload(pollPayload);
      const hasStrongLossless =
        req &&
        rankSoulseekCandidates(results, req.artist, req.title, req.durationMs).some(
          (c) => c.codec === "flac" && c.score >= 1080,
        );
      const stateText = (pollPayload.state ?? pollPayload.status ?? "").toLowerCase();
      const complete =
        pollPayload.isComplete === true || stateText === "completed" || stateText === "complete";
      if (complete || (hasStrongLossless && Date.now() - searchStartedAtMs >= this.searchPollMs)) {
        break;
      }
    }

    return results;
  }

  private async run(req: UpgradeRequest, library?: LibraryUpgrade): Promise<void> {
    try {
      if (!library) {
        const existingTrack = await this.findExistingLibraryMatch(
          req.artist,
          req.title,
          req.durationMs,
          req.album,
        );
        if (existingTrack !== null) {
          const resolvedTrack =
            this.onExistingLibraryMatch !== undefined
              ? ((await this.onExistingLibraryMatch(existingTrack, req.trackId)) ?? existingTrack)
              : existingTrack;
          this.update(req.trackId, {
            status: "ready",
            selectedCodec: resolvedTrack.codec,
            ...(resolvedTrack.bitrateKbps === undefined
              ? {}
              : { selectedBitrateKbps: resolvedTrack.bitrateKbps }),
            upgradedTrack: resolvedTrack,
          });
          return;
        }

        const reusedTrack = await this.tryImportExistingTransfer(req);
        if (reusedTrack) {
          return;
        }
        if (this.jobs.get(req.trackId)?.status !== "searching") {
          this.update(req.trackId, { status: "searching" });
        }
      }
      const searchQuery = req.searchQuery?.trim() || `${req.artist} ${req.title}`;
      const results = library ? [] : await this.search(searchQuery, req);
      const ranked = rankSoulseekCandidates(results, req.artist, req.title, req.durationMs, {
        album: req.album,
        ...(library
          ? {
              matches: library.search.matches,
              preferredDirectory: library.search.preferredDirectory ?? "",
            }
          : {}),
        ...(this.peers ? { peers: await this.peers.load() } : {}),
      });
      if (ranked.length === 0) {
        this.update(req.trackId, {
          status: "no_match",
          error: "No matching audio found on Soulseek",
        });
        return;
      }

      const seenPeers = new Set<string>();
      const candidates = ranked
        .filter(({ result }) => {
          const key = result.username!.toLowerCase();
          if (seenPeers.has(key)) return false;
          seenPeers.add(key);
          return true;
        })
        .slice(0, 5);
      type WatchedTransfer = {
        readonly candidateIndex: number;
        readonly codec: string;
        readonly bitrate?: number;
        transferId: string;
        readonly triedTransferIds: Set<string>;
        peer: string;
        filename: string;
        readonly expectedSize?: number;
        status: string;
        bytesTransferred: number;
        totalBytes?: number;
        progress?: number;
        readonly startedAtMs: number;
        lastByteIncreaseAtMs: number;
        maxBytesSeen: number;
        consecutivePollFailures: number;
        completed: boolean;
        speed: number | undefined;
        terminal: boolean;
      };

      const watched: Array<WatchedTransfer> = [];
      const activeTransferIds = new Set<string>();
      let nextCandidateIdx = 0;
      const poolStartedAtMs = Date.now();
      let lastCandidateEnqueuedAtMs = poolStartedAtMs;
      let transferPollAttempt = 0;
      let downloadedAny = false;

      const enqueueNextCandidate = async (): Promise<WatchedTransfer | null> => {
        while (nextCandidateIdx < candidates.length) {
          const candidateIdx = nextCandidateIdx;
          nextCandidateIdx += 1;
          const candidate = candidates[candidateIdx]!;
          const peer = candidate.result.username!;
          const filename = candidate.result.filename!;
          const expectedSize =
            typeof candidate.result.size === "number" && candidate.result.size > 0
              ? candidate.result.size
              : undefined;

          if (watched.length === 0) {
            this.update(req.trackId, {
              status: "downloading",
              selectedCodec: candidate.codec,
              ...(candidate.result.bitrate === undefined
                ? {}
                : { selectedBitrateKbps: candidate.result.bitrate }),
              selectedFilename: filename.split(/[\\/]/u).at(-1) ?? filename,
              peerUsername: peer,
              transferStatus: "queued",
              bytesTransferred: 0,
              ...(expectedSize === undefined ? {} : { totalBytes: Math.round(expectedSize) }),
              progress: 0,
              candidateIndex: candidateIdx + 1,
              candidateCount: candidates.length,
            });
          }

          let transferResponse: Response;
          try {
            transferResponse = await fetch(
              new URL("/soulseek/transfers", this.acquisitionBaseUrl),
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ peerUsername: peer, filename }),
                signal: this.requestSignal(10_000),
                redirect: "error",
              },
            );
          } catch (error) {
            if (this.lifecycle.signal.aborted) throw error;
            await this.peers?.record(
              peer,
              error instanceof Error && error.name === "TimeoutError" ? "timeout" : "failure",
            );
            continue;
          }
          if (!transferResponse.ok) {
            await this.peers?.record(peer, "failure");
            continue;
          }
          const transferPayload = (await transferResponse.json()) as SoulseekTransferPayload;
          if (transferPayload.id === undefined || transferPayload.id === null) {
            await this.peers?.record(peer, "failure");
            continue;
          }
          const transferId = String(transferPayload.id);
          if (activeTransferIds.has(transferId)) continue;
          activeTransferIds.add(transferId);

          const initialStatus = transferPayload.status ?? transferPayload.state ?? "queued";
          if (isTransferTerminalFailure(initialStatus)) {
            await this.peers?.record(
              peer,
              /timeout|timed out/iu.test(initialStatus) ? "timeout" : "failure",
            );
            continue;
          }
          const metrics = extractTransferBytes(transferPayload, expectedSize);
          const now = Date.now();
          const entry: WatchedTransfer = {
            candidateIndex: candidateIdx + 1,
            codec: candidate.codec,
            ...(candidate.result.bitrate === undefined
              ? {}
              : { bitrate: candidate.result.bitrate }),
            transferId,
            triedTransferIds: new Set<string>([transferId]),
            peer: transferPayload.peer_username ?? transferPayload.peerUsername ?? peer,
            filename: transferPayload.filename ?? filename,
            ...(expectedSize === undefined ? {} : { expectedSize }),
            status: initialStatus,
            bytesTransferred: metrics.bytesTransferred,
            ...(metrics.totalBytes === undefined ? {} : { totalBytes: metrics.totalBytes }),
            ...(metrics.progress === undefined ? {} : { progress: metrics.progress }),
            startedAtMs: now,
            lastByteIncreaseAtMs: now,
            maxBytesSeen: metrics.bytesTransferred,
            consecutivePollFailures: 0,
            completed: isTransferCompleted(initialStatus),
            speed: observedSpeed(transferPayload, metrics.bytesTransferred, 0),
            terminal: false,
          };
          watched.push(entry);
          lastCandidateEnqueuedAtMs = now;
          return entry;
        }
        return null;
      };

      const reportLeadTransfer = (): void => {
        const active = watched.filter((w) => !w.terminal);
        if (active.length === 0) return;
        let lead = active[0]!;
        for (let i = 1; i < active.length; i++) {
          const item = active[i]!;
          const itemProgress = item.progress ?? 0;
          const leadProgress = lead.progress ?? 0;
          if (itemProgress > leadProgress) {
            lead = item;
          } else if (itemProgress === leadProgress) {
            if (item.bytesTransferred > lead.bytesTransferred) {
              lead = item;
            } else if (
              item.bytesTransferred === lead.bytesTransferred &&
              item.candidateIndex > lead.candidateIndex
            ) {
              lead = item;
            }
          }
        }
        this.update(req.trackId, {
          status: "downloading",
          selectedCodec: lead.codec,
          ...(lead.bitrate === undefined ? {} : { selectedBitrateKbps: lead.bitrate }),
          selectedFilename: lead.filename.split(/[\\/]/u).at(-1) ?? lead.filename,
          peerUsername: lead.peer,
          transferStatus: lead.status,
          bytesTransferred: lead.bytesTransferred,
          ...(lead.totalBytes === undefined ? {} : { totalBytes: lead.totalBytes }),
          ...(lead.progress === undefined ? {} : { progress: lead.progress }),
          candidateIndex: lead.candidateIndex,
          candidateCount: candidates.length,
        });
      };

      const trackTransferProgress = (
        item: WatchedTransfer,
        payload: SoulseekTransferPayload,
        options: { readonly alwaysTouchStall: boolean; readonly speedBasis: "max" | "transferred" },
      ): { readonly statusText: string; readonly completed: boolean } => {
        const statusText = payload.status ?? payload.state ?? "downloading";
        const metrics = extractTransferBytes(payload, item.expectedSize);
        if (metrics.bytesTransferred > item.maxBytesSeen) {
          item.maxBytesSeen = metrics.bytesTransferred;
          if (!options.alwaysTouchStall) item.lastByteIncreaseAtMs = Date.now();
        }
        if (options.alwaysTouchStall) item.lastByteIncreaseAtMs = Date.now();
        item.status = statusText;
        item.bytesTransferred = metrics.bytesTransferred;
        if (metrics.totalBytes !== undefined) item.totalBytes = metrics.totalBytes;
        if (metrics.progress !== undefined) item.progress = metrics.progress;
        const completed = isTransferCompleted(statusText);
        if (completed) {
          item.completed = true;
          item.speed = observedSpeed(
            payload,
            options.speedBasis === "max" ? item.maxBytesSeen : item.bytesTransferred,
            Date.now() - item.startedAtMs,
          );
        }
        return { statusText, completed };
      };

      await enqueueNextCandidate();

      while (true) {
        this.assertActive();
        const readyToImport = watched.find((w) => w.completed && !w.terminal);
        if (readyToImport !== undefined) {
          downloadedAny = true;
          const imported = await this.importCompletedTransfer(
            req,
            readyToImport.transferId,
            readyToImport.peer,
            readyToImport.filename,
            readyToImport.codec,
            readyToImport.bitrate,
            { library, speed: readyToImport.speed },
          );
          if (imported) {
            return;
          }
          readyToImport.terminal = true;
          continue;
        }

        let active = watched.filter((w) => !w.terminal);
        const anyBytesMoving = active.some((w) => w.maxBytesSeen > 0);
        const shouldAddBackup =
          nextCandidateIdx < candidates.length &&
          (active.length === 0 ||
            (!anyBytesMoving &&
              Date.now() - lastCandidateEnqueuedAtMs >= this.stallZeroBytesTimeoutMs));

        if (shouldAddBackup) {
          const added = await enqueueNextCandidate();
          if (added !== null) {
            reportLeadTransfer();
            if (added.completed) continue;
          }
          active = watched.filter((w) => !w.terminal);
        }

        if (active.length === 0 && nextCandidateIdx >= candidates.length) {
          break;
        }
        if (Date.now() - poolStartedAtMs >= this.maxTransferDurationMs) {
          for (const item of active) await this.peers?.record(item.peer, "timeout");
          break;
        }

        await this.sleep(
          Math.min(this.transferPollMs, TRANSFER_INITIAL_POLL_MS * 2 ** transferPollAttempt),
        );
        this.assertActive();
        transferPollAttempt += 1;

        let cachedTransfersList: ReadonlyArray<SoulseekTransferPayload> | null | undefined;
        const getTransfersList =
          async (): Promise<ReadonlyArray<SoulseekTransferPayload> | null> => {
            if (cachedTransfersList !== undefined) return cachedTransfersList;
            cachedTransfersList = await this.fetchTransfersList();
            return cachedTransfersList;
          };

        let foundCompletion = false;
        for (const item of active) {
          let statusPayload: SoulseekTransferPayload | null = null;
          try {
            const statusResponse = await fetch(
              new URL(
                `/soulseek/transfers/${encodeURIComponent(item.transferId)}`,
                this.acquisitionBaseUrl,
              ),
              { signal: this.requestSignal(8_000), redirect: "error" },
            );
            if (statusResponse.ok) {
              const parsed: unknown = await statusResponse.json();
              statusPayload =
                typeof parsed === "object" && parsed !== null
                  ? (parsed as SoulseekTransferPayload)
                  : null;
            }
          } catch (error) {
            if (this.lifecycle.signal.aborted) throw error;
            statusPayload = null;
          }

          let terminalOrFailed = false;
          if (statusPayload === null) {
            item.consecutivePollFailures += 1;
            const activeStalled =
              item.maxBytesSeen > 0 &&
              Date.now() - item.lastByteIncreaseAtMs >= this.stallActiveTimeoutMs;
            if (item.consecutivePollFailures >= 3 || activeStalled) {
              terminalOrFailed = true;
            }
          } else {
            item.consecutivePollFailures = 0;
            const progressUpdate = trackTransferProgress(item, statusPayload, {
              alwaysTouchStall: false,
              speedBasis: "max",
            });
            if (progressUpdate.completed) {
              foundCompletion = true;
              break;
            }
            const activeStalled =
              item.maxBytesSeen > 0 &&
              Date.now() - item.lastByteIncreaseAtMs >= this.stallActiveTimeoutMs;
            terminalOrFailed =
              isTransferTerminalFailure(progressUpdate.statusText) || activeStalled;
          }

          if (terminalOrFailed) {
            const list = await getTransfersList();
            const replacement =
              list === null
                ? null
                : this.selectReplacementTransfer(
                    list,
                    item.transferId,
                    item.triedTransferIds,
                    item.startedAtMs,
                    item.peer,
                    item.filename,
                  );
            if (replacement !== null) {
              item.transferId = String(replacement.id);
              item.triedTransferIds.add(item.transferId);
              activeTransferIds.add(item.transferId);
              item.consecutivePollFailures = 0;
              item.peer = replacement.peer_username ?? replacement.peerUsername ?? item.peer;
              item.filename = replacement.filename ?? item.filename;
              const progressUpdate = trackTransferProgress(item, replacement, {
                alwaysTouchStall: true,
                speedBasis: "transferred",
              });
              if (progressUpdate.completed) {
                foundCompletion = true;
                break;
              }
            } else {
              item.terminal = true;
              const timedOut =
                /timeout|timed out/iu.test(item.status) || !isTransferTerminalFailure(item.status);
              await this.peers?.record(item.peer, timedOut ? "timeout" : "failure");
            }
          }
        }

        if (!foundCompletion) {
          reportLeadTransfer();
        }
      }

      this.update(req.trackId, {
        status: "failed",
        error: downloadedAny
          ? (this.jobs.get(req.trackId)?.error ??
            "Downloaded from Soulseek, but library import failed")
          : "Could not complete download from Soulseek peers",
      });
    } catch (error) {
      if (this.lifecycle.signal.aborted) {
        this.update(req.trackId, { status: "failed", error: "Upgrade cancelled" });
        return;
      }
      console.error(
        "UpgradeManager job failed",
        req.trackId,
        error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      );
      this.update(req.trackId, { status: "failed", error: "Auto-upgrade failed" });
    }
  }

  private async fetchTransfersList(): Promise<ReadonlyArray<SoulseekTransferPayload> | null> {
    try {
      const response = await fetch(new URL("/soulseek/transfers", this.acquisitionBaseUrl), {
        signal: this.requestSignal(6_000),
        redirect: "error",
      });
      if (!response.ok) return null;
      return extractTransfersList(await response.json());
    } catch (error) {
      if (this.lifecycle.signal.aborted) throw error;
      return null;
    }
  }

  private async importCompletedTransfer(
    req: UpgradeRequest,
    transferId: string | undefined,
    peer: string,
    filename: string,
    codec: string,
    bitrate: number | undefined,
    options?: { readonly library: LibraryUpgrade | undefined; readonly speed: number | undefined },
  ): Promise<boolean> {
    const { library, speed } = options ?? {};
    // Ensure AcquisitionServer has marked this peer's completed files readable before importing.
    if (transferId !== undefined) {
      await fetch(
        new URL(`/soulseek/transfers/${encodeURIComponent(transferId)}`, this.acquisitionBaseUrl),
        { signal: this.requestSignal(6_000), redirect: "error" },
      ).catch((error: unknown) => {
        if (this.lifecycle.signal.aborted) throw error;
      });
    }
    this.assertActive();

    this.update(req.trackId, {
      status: "importing",
      selectedCodec: codec,
      ...(bitrate === undefined ? {} : { selectedBitrateKbps: bitrate }),
      selectedFilename: filename.split(/[\\/]/u).at(-1) ?? filename,
      peerUsername: peer,
      progress: 1,
      transferStatus: "completed",
    });

    const importResponse = await fetch(
      new URL(library ? "/upgrade" : "/import", this.importerBaseUrl),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peerUsername: peer,
          filename,
          title: req.title,
          artist: req.artist,
          ...(library ? { relativePath: library.filePath } : { verifyAudio: true }),
        }),
        signal: this.requestSignal(30_000),
        redirect: "error",
      },
    ).catch((error: unknown) => {
      if (this.lifecycle.signal.aborted) throw error;
      return null;
    });
    this.assertActive();
    const importPayload = (await importResponse?.json().catch(() => null)) as
      | {
          relativePath?: unknown;
          status?: string;
          reason?: string;
          quality?: { codec: string; bitrateKbps: number; score: number; lossless: boolean };
        }
      | null
      | undefined;
    if (importPayload?.status === "rejected" || importPayload?.status === "skipped") {
      if (importPayload.status === "rejected") await this.peers?.record(peer, "rejected", speed);
      this.update(req.trackId, {
        error: importPayload.reason ?? "Verification failed",
        ...(importPayload.quality ? { verifiedQualityScore: importPayload.quality.score } : {}),
      });
      return false;
    }
    if (!importResponse?.ok || !importPayload) return false;
    if (library) {
      const quality = importPayload.quality;
      if (importPayload.status !== "upgraded" || !quality) return false;
      if (options) await this.peers?.record(peer, "success", speed);
      library.search.preferredDirectory = directoryKey({ username: peer, filename });
      this.update(req.trackId, {
        status: "ready",
        ...(typeof importPayload.relativePath === "string" && importPayload.relativePath.length > 0
          ? { relativePath: importPayload.relativePath }
          : {}),
        selectedCodec: quality.codec,
        selectedBitrateKbps: quality.bitrateKbps,
        verifiedQualityScore: quality.score,
        verifiedLossless: quality.lossless,
      });
      return true;
    }
    if (typeof importPayload.relativePath !== "string" || importPayload.relativePath.length === 0) {
      return false;
    }

    const track = await this.onImported(importPayload.relativePath, req.trackId, req.artworkUrl);
    if (track === null) return false;
    if (options) await this.peers?.record(peer, "success", speed);

    this.update(req.trackId, {
      status: "ready",
      relativePath: importPayload.relativePath,
      selectedCodec: track.codec,
      ...(track.bitrateKbps === undefined ? {} : { selectedBitrateKbps: track.bitrateKbps }),
      upgradedTrack: track,
    });
    return true;
  }

  private async tryImportExistingTransfer(req: UpgradeRequest): Promise<boolean> {
    const titleTokens = tokensOf(req.title);
    const artistTokens = tokensOf(req.artist);
    const hasDistinctiveTitle =
      titleTokens.length >= 2 || titleTokens.some((token) => !/^\d+$/u.test(token));
    if (!hasDistinctiveTitle || artistTokens.length === 0) {
      return false;
    }

    const list = await this.fetchTransfersList();
    if (list === null || list.length === 0) return false;

    const candidates: Array<{
      readonly item: SoulseekTransferPayload;
      readonly peer: string;
      readonly filename: string;
      readonly score: number;
      readonly codec: string;
      readonly bitrate?: number;
      readonly timestampMs: number;
    }> = [];
    const seen = new Set<string>();

    const peers = await this.peers?.load();
    for (const item of list) {
      if (!isTransferCompleted(item.status)) continue;
      const peer = item.peer_username ?? item.peerUsername;
      const filename = item.filename;
      if (!peer || !filename) continue;
      const bytes = item.bytes_transferred ?? item.bytesTransferred ?? 0;
      const size = typeof item.size === "number" && item.size > 0 ? item.size : undefined;
      if (bytes <= 0 || (size !== undefined && bytes < size)) continue;

      const normalizedPath = normalize(filename);
      const artistMatches = artistTokens.filter((token) => normalizedPath.includes(token)).length;
      if (artistMatches < Math.ceil(artistTokens.length * 0.6)) continue;

      const bitrate = resolveBitrate(item);
      const verdict = scoreSoulseekCandidate(
        {
          username: peer,
          filename,
          ...(size === undefined ? {} : { size }),
          ...(bitrate === undefined ? {} : { bitrate }),
          ...(typeof item.length === "number" ? { length: item.length } : {}),
        },
        req.artist,
        req.title,
        req.durationMs,
        { album: req.album, ...(peers ? { peers } : {}) },
      );
      if (verdict === null || (verdict.codec !== "flac" && verdict.codec !== "wav")) {
        continue;
      }

      const key = `${peer.toLowerCase()}\0${normalizeSlskPath(filename)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const timestampMs =
        parseOptionalTimestampMs(item.updated_at) ??
        parseOptionalTimestampMs(item.started_at) ??
        parseOptionalTimestampMs(item.created_at) ??
        0;
      candidates.push({
        item,
        peer,
        filename,
        score: verdict.score,
        codec: verdict.codec,
        ...(bitrate === undefined ? {} : { bitrate }),
        timestampMs,
      });
    }

    candidates.sort((a, b) => b.score - a.score || b.timestampMs - a.timestampMs);

    const triedPeers = new Set<string>();
    for (const candidate of candidates) {
      if (triedPeers.size >= 2) break;
      if (triedPeers.has(candidate.peer.toLowerCase())) continue;
      triedPeers.add(candidate.peer.toLowerCase());
      const transferId =
        candidate.item.id !== undefined && candidate.item.id !== null
          ? String(candidate.item.id)
          : undefined;
      const track = await this.importCompletedTransfer(
        req,
        transferId,
        candidate.peer,
        candidate.filename,
        candidate.codec,
        candidate.bitrate,
      );
      if (track) return true;
    }
    return false;
  }

  private selectReplacementTransfer(
    list: ReadonlyArray<SoulseekTransferPayload>,
    currentId: string,
    triedTransferIds: ReadonlySet<string>,
    startedAtMs: number,
    peer: string,
    filename: string,
  ): SoulseekTransferPayload | null {
    const targetPath = normalizeSlskPath(filename);
    const targetBase = baseFilenameOf(filename);
    const targetPeer = peer.toLowerCase();
    const currentNumericId = /^\d+$/u.test(currentId) ? Number(currentId) : null;
    let bestActive: SoulseekTransferPayload | null = null;
    for (const item of list) {
      if (item.id === undefined || item.id === null) continue;
      const itemId = String(item.id);
      if (itemId === currentId || triedTransferIds.has(itemId)) continue;
      if (typeof item.filename !== "string") continue;

      const itemPeer = (item.peer_username ?? item.peerUsername ?? "").toLowerCase();
      // Require the same peer AND either exact normalized path or exact basename match so
      // generic filenames (e.g. 01.flac) from unrelated peers are never adopted.
      if (itemPeer !== targetPeer) continue;
      const pathMatches =
        normalizeSlskPath(item.filename) === targetPath ||
        baseFilenameOf(item.filename) === targetBase;
      if (!pathMatches) continue;

      // Ignore older historical transfers created before this candidate started.
      if (
        currentNumericId !== null &&
        /^\d+$/u.test(itemId) &&
        Number(itemId) <= currentNumericId
      ) {
        continue;
      }
      const itemTs =
        parseOptionalTimestampMs(item.updated_at) ??
        parseOptionalTimestampMs(item.started_at) ??
        parseOptionalTimestampMs(item.created_at);
      if (itemTs !== null && itemTs < startedAtMs - 10_000) {
        continue;
      }

      if (isTransferCompleted(item.status)) {
        return item;
      }
      if (!isTransferTerminalFailure(item.status)) {
        const itemBytes = item.bytes_transferred ?? item.bytesTransferred ?? 0;
        const bestBytes = bestActive?.bytes_transferred ?? bestActive?.bytesTransferred ?? -1;
        if (bestActive === null || itemBytes > bestBytes) {
          bestActive = item;
        }
      }
    }
    return bestActive;
  }
}

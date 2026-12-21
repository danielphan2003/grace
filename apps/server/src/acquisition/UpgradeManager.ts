// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off -- Background Soulseek quality-ranking and auto-download orchestrator.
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
  readonly upgradedTrack?: Track;
  readonly error?: string;
  readonly updatedAtMs: number;
}

export interface UpgradeManagerTiming {
  readonly searchPollMs?: number;
  readonly transferPollMs?: number;
  readonly stallZeroBytesTimeoutMs?: number;
  readonly stallActiveTimeoutMs?: number;
  readonly maxTransferDurationMs?: number;
  readonly onJobUpdated?: (job: UpgradeJob) => void;
}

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
  readonly reason?: string | null;
  readonly created_at?: string | number | null;
  readonly requestedAt?: string | number | null;
  readonly enqueuedAt?: string | number | null;
  readonly started_at?: string | number | null;
  readonly startedAt?: string | number | null;
  readonly updated_at?: string | number | null;
  readonly endedAt?: string | number | null;
}

const normalizeSlskPath = (raw: string): string => raw.replace(/\\/gu, "/").trim().toLowerCase();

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
}

interface SoulseekPeerResponse {
  readonly username?: string;
  readonly hasFreeUploadSlot?: boolean;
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
        const kbps =
          typeof file.bitrate === "number"
            ? file.bitrate
            : typeof file.bitRate === "number"
              ? file.bitRate
              : undefined;
        out.push({
          ...file,
          username: file.username ?? peer.username,
          ...(kbps === undefined ? {} : { bitrate: kbps }),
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

const extensionOf = (filename: string): string => {
  const normalized = filename.replaceAll("\\", "/");
  const dot = normalized.lastIndexOf(".");
  if (dot < 0) return "";
  return normalized.slice(dot).toLowerCase();
};

const scoreSoulseekCandidate = (
  result: SoulseekResult,
  artist: string,
  title: string,
  durationMs: number,
): { readonly score: number; readonly codec: string } | null => {
  if (!result.username || !result.filename) return null;
  const ext = extensionOf(result.filename);
  const info = SUPPORTED_EXT_TIERS[ext];
  if (info === undefined) return null;

  const normalizedPath = normalize(result.filename);
  const wantedTitle = normalize(title);
  const titleTokens = tokensOf(title);
  if (titleTokens.length === 0) return null;

  const matchedTitleTokens = titleTokens.filter((token) => normalizedPath.includes(token));
  if (matchedTitleTokens.length < Math.ceil(titleTokens.length * 0.6)) return null;

  for (const bad of UNWANTED_TOKENS) {
    if (normalizedPath.includes(bad) && !wantedTitle.includes(bad)) {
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

  let qualityScore = info.tier;
  if (info.tier >= 900) {
    // Prefer higher bit-depth / sample-rate lossless files (moderately larger size) without favoring bloated rips.
    const sizeMb = typeof result.size === "number" ? result.size / 1_000_000 : 0;
    if (sizeMb >= 25 && sizeMb <= 140) qualityScore += 40;
    else if (sizeMb >= 10 && sizeMb < 25) qualityScore += 20;
  } else {
    const kbps = typeof result.bitrate === "number" && result.bitrate > 0 ? result.bitrate : 128;
    qualityScore += Math.min(320, kbps);
  }

  const slotScore = result.hasFreeUploadSlot === true ? 50 : 0;

  return { score: qualityScore + durationScore + artistScore + slotScore, codec: info.codec };
};

export const rankSoulseekCandidates = (
  results: ReadonlyArray<SoulseekResult>,
  artist: string,
  title: string,
  durationMs: number,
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
  for (const result of results) {
    const verdict = scoreSoulseekCandidate(result, artist, title, durationMs);
    if (verdict !== null) {
      scored.push({ result, score: verdict.score, codec: verdict.codec });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
    s.includes("timeout")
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
  const bitrate =
    typeof raw.bitrate === "number"
      ? raw.bitrate
      : typeof raw.bitRate === "number"
        ? raw.bitRate
        : undefined;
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
        : Array.isArray((payload as { items?: unknown }).items)
          ? (payload as { items: ReadonlyArray<unknown> }).items
          : Array.isArray((payload as { downloads?: unknown }).downloads)
            ? (payload as { downloads: ReadonlyArray<unknown> }).downloads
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

export class UpgradeManager {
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
  ) => Promise<Track | null>;
  private readonly searchPollMs: number;
  private readonly transferPollMs: number;
  private readonly stallZeroBytesTimeoutMs: number;
  private readonly stallActiveTimeoutMs: number;
  private readonly maxTransferDurationMs: number;
  private readonly onJobUpdated: ((job: UpgradeJob) => void) | undefined;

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
    ) => Promise<Track | null>,
    timing: UpgradeManagerTiming = {},
  ) {
    this.acquisitionBaseUrl = acquisitionBaseUrl;
    this.importerBaseUrl = importerBaseUrl;
    this.onImported = onImported;
    this.findExistingLibraryMatch = findExistingLibraryMatch;
    this.searchPollMs = timing.searchPollMs ?? 1_500;
    this.transferPollMs = timing.transferPollMs ?? 2_000;
    this.stallZeroBytesTimeoutMs = timing.stallZeroBytesTimeoutMs ?? 30_000;
    this.stallActiveTimeoutMs = timing.stallActiveTimeoutMs ?? 45_000;
    this.maxTransferDurationMs = timing.maxTransferDurationMs ?? 360_000;
    this.onJobUpdated = timing.onJobUpdated;
  }

  get(trackId: string): UpgradeJob | undefined {
    return this.jobs.get(trackId);
  }

  start(req: UpgradeRequest): UpgradeJob {
    const existing = this.jobs.get(req.trackId);
    if (
      existing !== undefined &&
      (existing.status === "searching" ||
        existing.status === "downloading" ||
        existing.status === "importing" ||
        existing.status === "ready")
    ) {
      return existing;
    }

    const initial: UpgradeJob = {
      ...req,
      status: "searching",
      updatedAtMs: Date.now(),
    };
    this.setJob(initial);
    const promise = this.run(req)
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
    this.setJob(next);
    this.onJobUpdated?.(next);
  }

  private async run(req: UpgradeRequest): Promise<void> {
    try {
      const existingTrack = await this.findExistingLibraryMatch(
        req.artist,
        req.title,
        req.durationMs,
      );
      if (existingTrack !== null) {
        this.update(req.trackId, {
          status: "ready",
          selectedCodec: existingTrack.codec,
          ...(existingTrack.bitrateKbps === undefined
            ? {}
            : { selectedBitrateKbps: existingTrack.bitrateKbps }),
          upgradedTrack: existingTrack,
        });
        return;
      }

      const reusedTrack = await this.tryImportExistingTransfer(req);
      if (reusedTrack !== null) {
        return;
      }
      if (this.jobs.get(req.trackId)?.status !== "searching") {
        this.update(req.trackId, { status: "searching" });
      }

      const searchResponse = await fetch(new URL("/soulseek/searches", this.acquisitionBaseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: `${req.artist} ${req.title}` }),
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      });
      if (!searchResponse.ok) {
        this.update(req.trackId, { status: "failed", error: "Soulseek search unavailable" });
        return;
      }
      const searchPayload = (await searchResponse.json()) as { id?: string };
      if (!searchPayload.id) {
        this.update(req.trackId, { status: "failed", error: "Soulseek search did not start" });
        return;
      }

      let ranked: ReadonlyArray<{
        readonly result: SoulseekResult;
        readonly score: number;
        readonly codec: string;
      }> = [];

      for (let attempt = 0; attempt < 8; attempt++) {
        await sleep(this.searchPollMs);
        const pollResponse = await fetch(
          new URL(
            `/soulseek/searches/${encodeURIComponent(searchPayload.id)}`,
            this.acquisitionBaseUrl,
          ),
          { signal: AbortSignal.timeout(8_000), redirect: "error" },
        );
        if (!pollResponse.ok) continue;
        const pollPayload = (await pollResponse.json()) as {
          results?: ReadonlyArray<SoulseekResult>;
          responses?: ReadonlyArray<SoulseekPeerResponse>;
          isComplete?: boolean;
          status?: string;
          state?: string;
        };
        const flattened = flattenSoulseekPollPayload(pollPayload);
        ranked = rankSoulseekCandidates(flattened, req.artist, req.title, req.durationMs);
        const hasStrongLossless = ranked.some((c) => c.score >= 1080);
        const stateText = (pollPayload.state ?? pollPayload.status ?? "").toLowerCase();
        const complete =
          pollPayload.isComplete === true || stateText === "completed" || stateText === "complete";
        if (complete || (hasStrongLossless && attempt >= 1)) {
          break;
        }
      }

      if (ranked.length === 0) {
        this.update(req.trackId, {
          status: "no_match",
          error: "No matching audio found on Soulseek",
        });
        return;
      }

      const candidates = ranked.slice(0, 5);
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
        terminal: boolean;
      };

      const watched: Array<WatchedTransfer> = [];
      const activeTransferIds = new Set<string>();
      let nextCandidateIdx = 0;
      const poolStartedAtMs = Date.now();
      let lastCandidateEnqueuedAtMs = poolStartedAtMs;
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
                signal: AbortSignal.timeout(10_000),
                redirect: "error",
              },
            );
          } catch {
            continue;
          }
          if (!transferResponse.ok) continue;
          const transferPayload = (await transferResponse.json()) as SoulseekTransferPayload;
          if (transferPayload.id === undefined || transferPayload.id === null) continue;
          const transferId = String(transferPayload.id);
          if (activeTransferIds.has(transferId)) continue;
          activeTransferIds.add(transferId);

          const initialStatus = transferPayload.status ?? transferPayload.state ?? "queued";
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

      await enqueueNextCandidate();

      while (true) {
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
          );
          if (imported !== null) {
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
          break;
        }

        await sleep(this.transferPollMs);

        let cachedTransfersList: ReadonlyArray<SoulseekTransferPayload> | null | undefined;
        const getTransfersList =
          async (): Promise<ReadonlyArray<SoulseekTransferPayload> | null> => {
            if (cachedTransfersList !== undefined) return cachedTransfersList;
            cachedTransfersList = await this.fetchTransfersList();
            return cachedTransfersList;
          };

        let foundCompletion = false;
        for (const item of active) {
          let statusResponse: Response | null = null;
          try {
            statusResponse = await fetch(
              new URL(
                `/soulseek/transfers/${encodeURIComponent(item.transferId)}`,
                this.acquisitionBaseUrl,
              ),
              { signal: AbortSignal.timeout(8_000), redirect: "error" },
            );
          } catch {
            statusResponse = null;
          }

          let terminalOrFailed = false;
          if (statusResponse === null || !statusResponse.ok) {
            item.consecutivePollFailures += 1;
            const activeStalled =
              item.maxBytesSeen > 0 &&
              Date.now() - item.lastByteIncreaseAtMs >= this.stallActiveTimeoutMs;
            if (item.consecutivePollFailures >= 3 || activeStalled) {
              terminalOrFailed = true;
            }
          } else {
            item.consecutivePollFailures = 0;
            const statusPayload = (await statusResponse.json()) as SoulseekTransferPayload;
            const statusText = statusPayload.status ?? statusPayload.state ?? "downloading";
            const metrics = extractTransferBytes(statusPayload, item.expectedSize);
            if (metrics.bytesTransferred > item.maxBytesSeen) {
              item.maxBytesSeen = metrics.bytesTransferred;
              item.lastByteIncreaseAtMs = Date.now();
            }
            item.status = statusText;
            item.bytesTransferred = metrics.bytesTransferred;
            if (metrics.totalBytes !== undefined) item.totalBytes = metrics.totalBytes;
            if (metrics.progress !== undefined) item.progress = metrics.progress;

            if (isTransferCompleted(statusText)) {
              item.completed = true;
              foundCompletion = true;
              break;
            }
            const activeStalled =
              item.maxBytesSeen > 0 &&
              Date.now() - item.lastByteIncreaseAtMs >= this.stallActiveTimeoutMs;
            terminalOrFailed = isTransferTerminalFailure(statusText) || activeStalled;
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
              const repStatus = replacement.status ?? replacement.state ?? "downloading";
              const repMetrics = extractTransferBytes(replacement, item.expectedSize);
              if (repMetrics.bytesTransferred > item.maxBytesSeen) {
                item.maxBytesSeen = repMetrics.bytesTransferred;
              }
              item.lastByteIncreaseAtMs = Date.now();
              item.status = repStatus;
              item.bytesTransferred = repMetrics.bytesTransferred;
              if (repMetrics.totalBytes !== undefined) item.totalBytes = repMetrics.totalBytes;
              if (repMetrics.progress !== undefined) item.progress = repMetrics.progress;
              if (isTransferCompleted(repStatus)) {
                item.completed = true;
                foundCompletion = true;
                break;
              }
            } else {
              item.terminal = true;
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
          ? "Downloaded from Soulseek, but library import failed"
          : "Could not complete download from Soulseek peers",
      });
    } catch {
      this.update(req.trackId, { status: "failed", error: "Auto-upgrade failed" });
    }
  }

  private async fetchTransfersList(): Promise<ReadonlyArray<SoulseekTransferPayload> | null> {
    try {
      const response = await fetch(new URL("/soulseek/transfers", this.acquisitionBaseUrl), {
        signal: AbortSignal.timeout(6_000),
        redirect: "error",
      });
      if (!response.ok) return null;
      return extractTransfersList(await response.json());
    } catch {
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
  ): Promise<Track | null> {
    // Ensure AcquisitionServer has marked this peer's completed files readable before importing.
    if (transferId !== undefined) {
      await fetch(
        new URL(`/soulseek/transfers/${encodeURIComponent(transferId)}`, this.acquisitionBaseUrl),
        { signal: AbortSignal.timeout(6_000), redirect: "error" },
      ).catch(() => {});
    }

    this.update(req.trackId, {
      status: "importing",
      selectedCodec: codec,
      ...(bitrate === undefined ? {} : { selectedBitrateKbps: bitrate }),
      selectedFilename: filename.split(/[\\/]/u).at(-1) ?? filename,
      peerUsername: peer,
      progress: 1,
      transferStatus: "completed",
    });

    const importResponse = await fetch(new URL("/import", this.importerBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        peerUsername: peer,
        filename,
        title: req.title,
        artist: req.artist,
      }),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    }).catch(() => null);
    if (importResponse === null || !importResponse.ok) return null;

    const importPayload = (await importResponse.json().catch(() => null)) as {
      relativePath?: unknown;
    } | null;
    if (
      importPayload === null ||
      typeof importPayload.relativePath !== "string" ||
      importPayload.relativePath.length === 0
    ) {
      return null;
    }

    const track = await this.onImported(importPayload.relativePath, req.trackId, req.artworkUrl);
    if (track === null) return null;

    this.update(req.trackId, {
      status: "ready",
      selectedCodec: track.codec,
      ...(track.bitrateKbps === undefined ? {} : { selectedBitrateKbps: track.bitrateKbps }),
      upgradedTrack: track,
    });
    return track;
  }

  private async tryImportExistingTransfer(req: UpgradeRequest): Promise<Track | null> {
    const titleTokens = tokensOf(req.title);
    const artistTokens = tokensOf(req.artist);
    const hasDistinctiveTitle =
      titleTokens.length >= 2 || titleTokens.some((token) => !/^\d+$/u.test(token));
    if (!hasDistinctiveTitle || artistTokens.length === 0) {
      return null;
    }

    const list = await this.fetchTransfersList();
    if (list === null || list.length === 0) return null;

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

      const bitrate =
        typeof item.bitrate === "number"
          ? item.bitrate
          : typeof item.bitRate === "number"
            ? item.bitRate
            : undefined;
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

    for (const candidate of candidates.slice(0, 2)) {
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
      if (track !== null) {
        return track;
      }
    }
    return null;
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

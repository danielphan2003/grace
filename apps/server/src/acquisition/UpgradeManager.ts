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
  readonly peer_username?: string;
  readonly peerUsername?: string;
  readonly filename?: string;
  readonly size?: number | null;
  readonly bytes_transferred?: number | null;
  readonly bytesTransferred?: number | null;
  readonly reason?: string | null;
  readonly created_at?: string | number | null;
  readonly started_at?: string | number | null;
  readonly updated_at?: string | number | null;
}

const normalizeSlskPath = (raw: string): string => raw.replace(/\\/gu, "/").trim().toLowerCase();

const parseOptionalTimestampMs = (raw: string | number | null | undefined): number | null => {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1_000_000_000_000 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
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

const extractTransfersList = (payload: unknown): ReadonlyArray<SoulseekTransferPayload> => {
  if (Array.isArray(payload)) return payload as ReadonlyArray<SoulseekTransferPayload>;
  if (typeof payload === "object" && payload !== null) {
    const rec = payload as {
      transfers?: unknown;
      items?: unknown;
      downloads?: unknown;
    };
    if (Array.isArray(rec.transfers))
      return rec.transfers as ReadonlyArray<SoulseekTransferPayload>;
    if (Array.isArray(rec.items)) return rec.items as ReadonlyArray<SoulseekTransferPayload>;
    if (Array.isArray(rec.downloads))
      return rec.downloads as ReadonlyArray<SoulseekTransferPayload>;
  }
  return [];
};

const baseFilenameOf = (filename: string): string =>
  (filename.replaceAll("\\", "/").split("/").at(-1) ?? filename).trim().toLowerCase();

export class UpgradeManager {
  private readonly jobs = new Map<string, UpgradeJob>();
  private readonly acquisitionBaseUrl: string;
  private readonly importerBaseUrl: string;
  private readonly onImported: (
    relativePath: string,
    virtualTrackId: string,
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
    onImported: (relativePath: string, virtualTrackId: string) => Promise<Track | null>,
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
    this.stallZeroBytesTimeoutMs = timing.stallZeroBytesTimeoutMs ?? 36_000;
    this.stallActiveTimeoutMs = timing.stallActiveTimeoutMs ?? 45_000;
    this.maxTransferDurationMs = timing.maxTransferDurationMs ?? 300_000;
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
    void this.run(req);
    return initial;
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
      let downloadedAny = false;
      for (let candidateIdx = 0; candidateIdx < candidates.length; candidateIdx++) {
        const candidate = candidates[candidateIdx]!;
        let peer = candidate.result.username!;
        let filename = candidate.result.filename!;
        const expectedSize =
          typeof candidate.result.size === "number" && candidate.result.size > 0
            ? candidate.result.size
            : undefined;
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

        const transferResponse = await fetch(
          new URL("/soulseek/transfers", this.acquisitionBaseUrl),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ peerUsername: peer, filename }),
            signal: AbortSignal.timeout(10_000),
            redirect: "error",
          },
        );
        if (!transferResponse.ok) continue;
        const transferPayload = (await transferResponse.json()) as SoulseekTransferPayload;
        if (transferPayload.id === undefined || transferPayload.id === null) continue;

        let activeTransferId = String(transferPayload.id);
        const triedTransferIds = new Set<string>([activeTransferId]);
        let completed = isTransferCompleted(transferPayload.status);
        const startedAtMs = Date.now();
        let lastByteIncreaseAtMs = startedAtMs;
        let maxBytesSeen = 0;
        let consecutivePollFailures = 0;

        while (!completed) {
          const now = Date.now();
          if (now - startedAtMs >= this.maxTransferDurationMs) {
            break;
          }
          await sleep(this.transferPollMs);
          const statusResponse = await fetch(
            new URL(
              `/soulseek/transfers/${encodeURIComponent(activeTransferId)}`,
              this.acquisitionBaseUrl,
            ),
            { signal: AbortSignal.timeout(8_000), redirect: "error" },
          );
          let terminalOrFailed = false;
          if (!statusResponse.ok) {
            consecutivePollFailures += 1;
            if (consecutivePollFailures < 3) {
              const elapsedSinceProgress = Date.now() - lastByteIncreaseAtMs;
              const pollStalled =
                maxBytesSeen === 0
                  ? elapsedSinceProgress >= this.stallZeroBytesTimeoutMs
                  : elapsedSinceProgress >= this.stallActiveTimeoutMs;
              if (!pollStalled) continue;
            }
            terminalOrFailed = true;
          } else {
            consecutivePollFailures = 0;
            const statusPayload = (await statusResponse.json()) as SoulseekTransferPayload;
            const metrics = extractTransferBytes(statusPayload, expectedSize);
            if (metrics.bytesTransferred > maxBytesSeen) {
              maxBytesSeen = metrics.bytesTransferred;
              lastByteIncreaseAtMs = Date.now();
            }
            this.update(req.trackId, {
              transferStatus: statusPayload.status ?? "downloading",
              bytesTransferred: metrics.bytesTransferred,
              ...(metrics.totalBytes === undefined ? {} : { totalBytes: metrics.totalBytes }),
              ...(metrics.progress === undefined ? {} : { progress: metrics.progress }),
            });

            if (isTransferCompleted(statusPayload.status)) {
              completed = true;
              break;
            }
            terminalOrFailed = isTransferTerminalFailure(statusPayload.status);
          }

          const elapsedSinceProgress = Date.now() - lastByteIncreaseAtMs;
          const stalled =
            maxBytesSeen === 0
              ? elapsedSinceProgress >= this.stallZeroBytesTimeoutMs
              : elapsedSinceProgress >= this.stallActiveTimeoutMs;

          if (terminalOrFailed || stalled) {
            // Check whether slskr auto-retried or already completed a matching transfer under a newer ID.
            const replacement = await this.findReplacementTransfer(
              activeTransferId,
              triedTransferIds,
              startedAtMs,
              peer,
              filename,
            );
            if (replacement !== null) {
              activeTransferId = String(replacement.id);
              triedTransferIds.add(activeTransferId);
              consecutivePollFailures = 0;
              peer = replacement.peer_username ?? replacement.peerUsername ?? peer;
              filename = replacement.filename ?? filename;
              const repMetrics = extractTransferBytes(replacement, expectedSize);
              if (repMetrics.bytesTransferred > maxBytesSeen) {
                maxBytesSeen = repMetrics.bytesTransferred;
              }
              lastByteIncreaseAtMs = Date.now();
              this.update(req.trackId, {
                peerUsername: peer,
                selectedFilename: filename.split(/[\\/]/u).at(-1) ?? filename,
                transferStatus: replacement.status ?? "downloading",
                bytesTransferred: repMetrics.bytesTransferred,
                ...(repMetrics.totalBytes === undefined
                  ? {}
                  : { totalBytes: repMetrics.totalBytes }),
                ...(repMetrics.progress === undefined ? {} : { progress: repMetrics.progress }),
              });
              if (isTransferCompleted(replacement.status)) {
                completed = true;
                break;
              }
              continue;
            }
            break;
          }
        }

        if (!completed) continue;
        downloadedAny = true;

        this.update(req.trackId, { status: "importing", progress: 1, transferStatus: "completed" });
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
        });
        if (!importResponse.ok) continue;
        const importPayload = (await importResponse.json()) as { relativePath?: unknown };
        if (
          typeof importPayload.relativePath !== "string" ||
          importPayload.relativePath.length === 0
        ) {
          continue;
        }
        const track = await this.onImported(importPayload.relativePath, req.trackId);
        if (track !== null) {
          this.update(req.trackId, {
            status: "ready",
            selectedCodec: track.codec,
            ...(track.bitrateKbps === undefined ? {} : { selectedBitrateKbps: track.bitrateKbps }),
            upgradedTrack: track,
          });
          return;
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

  private async findReplacementTransfer(
    currentId: string,
    triedTransferIds: ReadonlySet<string>,
    startedAtMs: number,
    peer: string,
    filename: string,
  ): Promise<SoulseekTransferPayload | null> {
    try {
      const response = await fetch(new URL("/soulseek/transfers", this.acquisitionBaseUrl), {
        signal: AbortSignal.timeout(6_000),
        redirect: "error",
      });
      if (!response.ok) return null;
      const list = extractTransfersList(await response.json());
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
    } catch {
      return null;
    }
  }
}

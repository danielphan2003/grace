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
  readonly upgradedTrack?: Track;
  readonly error?: string;
  readonly updatedAtMs: number;
}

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

  constructor(
    acquisitionBaseUrl: string,
    importerBaseUrl: string,
    onImported: (relativePath: string, virtualTrackId: string) => Promise<Track | null>,
    findExistingLibraryMatch: (
      artist: string,
      title: string,
      durationMs: number,
    ) => Promise<Track | null>,
  ) {
    this.acquisitionBaseUrl = acquisitionBaseUrl;
    this.importerBaseUrl = importerBaseUrl;
    this.onImported = onImported;
    this.findExistingLibraryMatch = findExistingLibraryMatch;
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
    this.jobs.set(job.trackId, job);
    if (this.jobs.size > 64) {
      const oldest = this.jobs.keys().next().value;
      if (oldest !== undefined) this.jobs.delete(oldest);
    }
  }

  private update(trackId: string, patch: Partial<UpgradeJob>): void {
    const current = this.jobs.get(trackId);
    if (current === undefined) return;
    this.setJob({ ...current, ...patch, updatedAtMs: Date.now() });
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
        await sleep(1_500);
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

      let downloadedAny = false;
      for (const candidate of ranked.slice(0, 3)) {
        const peer = candidate.result.username!;
        const filename = candidate.result.filename!;
        this.update(req.trackId, {
          status: "downloading",
          selectedCodec: candidate.codec,
          ...(candidate.result.bitrate === undefined
            ? {}
            : { selectedBitrateKbps: candidate.result.bitrate }),
          selectedFilename: filename.split(/[\\/]/u).at(-1) ?? filename,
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
        const transferPayload = (await transferResponse.json()) as {
          id?: string | number;
          status?: string;
        };
        if (transferPayload.id === undefined || transferPayload.id === null) continue;

        let completed = isTransferCompleted(transferPayload.status);
        for (let tick = 0; tick < 45 && !completed; tick++) {
          await sleep(2_000);
          const statusResponse = await fetch(
            new URL(
              `/soulseek/transfers/${encodeURIComponent(String(transferPayload.id))}`,
              this.acquisitionBaseUrl,
            ),
            { signal: AbortSignal.timeout(8_000), redirect: "error" },
          );
          if (!statusResponse.ok) continue;
          const statusPayload = (await statusResponse.json()) as { status?: string };
          if (isTransferCompleted(statusPayload.status)) {
            completed = true;
            break;
          }
          if (isTransferTerminalFailure(statusPayload.status)) {
            break;
          }
        }

        if (!completed) continue;
        downloadedAny = true;

        this.update(req.trackId, { status: "importing" });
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
}

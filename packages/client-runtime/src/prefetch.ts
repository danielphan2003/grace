import type { Track, TrackId } from "@grace/contracts";

export type NetworkProfile = "lan-wifi" | "cellular";
export type StreamQuality = "lossless" | "opus-320";

export interface CachedTrackEntry {
  readonly trackId: TrackId;
  readonly sizeBytes: number;
  readonly lastUsedAtMs: number;
  readonly pinned: boolean;
}

export interface PrefetchTarget {
  readonly trackId: TrackId;
  readonly quality: StreamQuality;
  readonly estimatedBytes: number;
}

export interface PrefetchPlan {
  readonly targets: ReadonlyArray<PrefetchTarget>;
  readonly evictTrackIds: ReadonlyArray<TrackId>;
  readonly projectedCacheBytes: number;
}

export interface PrefetchPlanInput {
  readonly queue: ReadonlyArray<Track>;
  readonly currentIndex: number;
  readonly network: NetworkProfile;
  readonly cached: ReadonlyArray<CachedTrackEntry>;
  readonly maxCacheBytes: number;
  readonly lookaheadCount?: number;
  readonly allowCellularPrefetch?: boolean;
  readonly maxPrefetchBytes?: number;
}

const OPUS_320_BYTES_PER_SECOND = 40_000;

export const estimateTrackBytes = (track: Track, quality: StreamQuality): number => {
  if (quality === "lossless") return track.sizeBytes;
  const seconds = Math.max(1, Math.ceil(track.durationMs / 1_000));
  return Math.min(track.sizeBytes, seconds * OPUS_320_BYTES_PER_SECOND);
};

export const planLookaheadPrefetch = (input: PrefetchPlanInput): PrefetchPlan => {
  const quality: StreamQuality = input.network === "lan-wifi" ? "lossless" : "opus-320";
  const cellularAllowed = input.allowCellularPrefetch === true;
  const defaultLookahead = input.network === "lan-wifi" || cellularAllowed ? 1 : 0;
  const lookahead = input.lookaheadCount ?? defaultLookahead;
  const prefetchBudget =
    input.maxPrefetchBytes ?? (input.network === "lan-wifi" ? 50_000_000 : 20_000_000);

  const cachedIds = new Set(input.cached.map((entry) => entry.trackId));
  let totalCachedBytes = 0;
  for (const entry of input.cached) {
    totalCachedBytes += entry.sizeBytes;
  }

  const upcoming: Array<PrefetchTarget> = [];
  const protectedIds = new Set<TrackId>();
  const currentTrack = input.queue[input.currentIndex];
  if (currentTrack !== undefined) {
    protectedIds.add(currentTrack.id);
  }

  for (let offset = 1; offset <= lookahead; offset += 1) {
    const candidate = input.queue[input.currentIndex + offset];
    if (candidate === undefined) break;
    protectedIds.add(candidate.id);
    if (cachedIds.has(candidate.id)) continue;
    upcoming.push({
      trackId: candidate.id,
      quality,
      estimatedBytes: estimateTrackBytes(candidate, quality),
    });
  }

  const evictable = input.cached
    .filter((entry) => !entry.pinned && !protectedIds.has(entry.trackId))
    .sort((left, right) => left.lastUsedAtMs - right.lastUsedAtMs);

  const evictTrackIds: Array<TrackId> = [];
  const targets: Array<PrefetchTarget> = [];
  let evictCursor = 0;

  let plannedBytes = 0;
  for (const target of upcoming) {
    if (target.estimatedBytes > input.maxCacheBytes) continue;
    if (plannedBytes + target.estimatedBytes > prefetchBudget) break;

    let scanCursor = evictCursor;
    let scanBytes = totalCachedBytes;
    const victims: Array<CachedTrackEntry> = [];
    while (
      scanBytes + target.estimatedBytes > input.maxCacheBytes &&
      scanCursor < evictable.length
    ) {
      const victim = evictable[scanCursor];
      if (victim === undefined) break;
      scanCursor += 1;
      victims.push(victim);
      scanBytes -= victim.sizeBytes;
    }
    if (scanBytes + target.estimatedBytes > input.maxCacheBytes) continue;

    for (const victim of victims) evictTrackIds.push(victim.trackId);
    evictCursor = scanCursor;
    totalCachedBytes = scanBytes + target.estimatedBytes;
    targets.push(target);
    plannedBytes += target.estimatedBytes;
  }

  return {
    targets,
    evictTrackIds,
    projectedCacheBytes: totalCachedBytes,
  };
};

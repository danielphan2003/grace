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

class EvictionHeap {
  private readonly items: Array<number>;
  private readonly entries: ReadonlyArray<CachedTrackEntry>;

  constructor(entries: ReadonlyArray<CachedTrackEntry>, items: Array<number>) {
    this.entries = entries;
    this.items = items;
    for (let i = (items.length >>> 1) - 1; i >= 0; i -= 1) {
      this.siftDown(i);
    }
  }

  get size(): number {
    return this.items.length;
  }

  pop(): CachedTrackEntry | undefined {
    const items = this.items;
    if (items.length === 0) return undefined;
    const topIndex = items[0]!;
    const last = items.pop()!;
    if (items.length > 0) {
      items[0] = last;
      this.siftDown(0);
    }
    return this.entries[topIndex]!;
  }

  private before(leftIndex: number, rightIndex: number): boolean {
    const left = this.entries[leftIndex]!;
    const right = this.entries[rightIndex]!;
    return (
      left.lastUsedAtMs < right.lastUsedAtMs ||
      (left.lastUsedAtMs === right.lastUsedAtMs && leftIndex < rightIndex)
    );
  }

  private siftDown(startIndex: number): void {
    const items = this.items;
    let index = startIndex;
    while (true) {
      const left = index * 2 + 1;
      const right = left + 1;
      let smallest = index;
      if (left < items.length && this.before(items[left]!, items[smallest]!)) {
        smallest = left;
      }
      if (right < items.length && this.before(items[right]!, items[smallest]!)) {
        smallest = right;
      }
      if (smallest === index) return;
      const tmp = items[index]!;
      items[index] = items[smallest]!;
      items[smallest] = tmp;
      index = smallest;
    }
  }
}

export const planLookaheadPrefetch = (input: PrefetchPlanInput): PrefetchPlan => {
  const quality: StreamQuality = input.network === "lan-wifi" ? "lossless" : "opus-320";
  const cellularAllowed = input.allowCellularPrefetch === true;
  const defaultLookahead = input.network === "lan-wifi" || cellularAllowed ? 1 : 0;
  const lookahead = input.lookaheadCount ?? defaultLookahead;
  const prefetchBudget =
    input.maxPrefetchBytes ?? (input.network === "lan-wifi" ? 50_000_000 : 20_000_000);

  const protectedIds = new Set<TrackId>();
  const currentTrack = input.queue[input.currentIndex];
  if (currentTrack !== undefined) {
    protectedIds.add(currentTrack.id);
  }

  const candidates: Array<Track> = [];
  for (let offset = 1; offset <= lookahead; offset += 1) {
    const candidate = input.queue[input.currentIndex + offset];
    if (candidate === undefined) break;
    protectedIds.add(candidate.id);
    candidates.push(candidate);
  }

  let totalCachedBytes = 0;
  if (candidates.length === 0) {
    for (let i = 0; i < input.cached.length; i += 1) {
      totalCachedBytes += input.cached[i]!.sizeBytes;
    }
    return {
      targets: [],
      evictTrackIds: [],
      projectedCacheBytes: totalCachedBytes,
    };
  }

  const candidateIds = new Set<TrackId>();
  for (let i = 0; i < candidates.length; i += 1) {
    candidateIds.add(candidates[i]!.id);
  }
  const cachedCandidateIds = new Set<TrackId>();
  const useCandidateSet = candidates.length > 8;
  for (let i = 0; i < input.cached.length; i += 1) {
    const entry = input.cached[i]!;
    totalCachedBytes += entry.sizeBytes;
    let matches = false;
    if (useCandidateSet) {
      matches = candidateIds.has(entry.trackId);
    } else {
      for (let c = 0; c < candidates.length; c += 1) {
        if (candidates[c]!.id === entry.trackId) {
          matches = true;
          break;
        }
      }
    }
    if (matches) cachedCandidateIds.add(entry.trackId);
  }

  const upcoming: Array<PrefetchTarget> = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    if (cachedCandidateIds.has(candidate.id)) continue;
    upcoming.push({
      trackId: candidate.id,
      quality,
      estimatedBytes: estimateTrackBytes(candidate, quality),
    });
  }

  if (upcoming.length === 0) {
    return {
      targets: [],
      evictTrackIds: [],
      projectedCacheBytes: totalCachedBytes,
    };
  }

  let evictionHeap: EvictionHeap | null = null;
  let remainingEvictableBytes = -1;
  let nextSingleVictimIndex = -1;
  const evictedIndices = new Set<number>();

  const scanEvictableState = (): void => {
    let oldestIndex = -1;
    let oldestLastUsedAtMs = Number.POSITIVE_INFINITY;
    let evictableBytes = 0;
    for (let i = 0; i < input.cached.length; i += 1) {
      const entry = input.cached[i]!;
      if (entry.pinned || protectedIds.has(entry.trackId)) continue;
      evictableBytes += entry.sizeBytes;
      if (
        entry.lastUsedAtMs < oldestLastUsedAtMs ||
        (entry.lastUsedAtMs === oldestLastUsedAtMs && (oldestIndex < 0 || i < oldestIndex))
      ) {
        oldestLastUsedAtMs = entry.lastUsedAtMs;
        oldestIndex = i;
      }
    }
    remainingEvictableBytes = evictableBytes;
    nextSingleVictimIndex = oldestIndex;
  };

  const buildEvictionHeap = (): EvictionHeap => {
    if (evictionHeap !== null) return evictionHeap;
    const items: Array<number> = [];
    for (let i = 0; i < input.cached.length; i += 1) {
      const entry = input.cached[i]!;
      if (entry.pinned || protectedIds.has(entry.trackId)) continue;
      if (evictedIndices.has(i)) continue;
      items.push(i);
    }
    evictionHeap = new EvictionHeap(input.cached, items);
    return evictionHeap;
  };

  const popEvictableVictim = (): CachedTrackEntry | undefined => {
    if (remainingEvictableBytes < 0) scanEvictableState();
    if (evictionHeap === null && nextSingleVictimIndex >= 0) {
      const index = nextSingleVictimIndex;
      nextSingleVictimIndex = -1;
      evictedIndices.add(index);
      const entry = input.cached[index]!;
      remainingEvictableBytes -= entry.sizeBytes;
      return entry;
    }
    const heap = buildEvictionHeap();
    const victim = heap.pop();
    if (victim === undefined) return undefined;
    remainingEvictableBytes -= victim.sizeBytes;
    return victim;
  };

  const evictTrackIds: Array<TrackId> = [];
  const targets: Array<PrefetchTarget> = [];
  let plannedBytes = 0;

  for (const target of upcoming) {
    if (target.estimatedBytes > input.maxCacheBytes) continue;
    if (plannedBytes + target.estimatedBytes > prefetchBudget) break;

    let scanBytes = totalCachedBytes;
    const victims: Array<CachedTrackEntry> = [];
    if (scanBytes + target.estimatedBytes > input.maxCacheBytes) {
      if (remainingEvictableBytes < 0) scanEvictableState();
      if (
        totalCachedBytes - remainingEvictableBytes + target.estimatedBytes >
        input.maxCacheBytes
      ) {
        continue;
      }
      while (scanBytes + target.estimatedBytes > input.maxCacheBytes) {
        const victim = popEvictableVictim();
        if (victim === undefined) break;
        victims.push(victim);
        scanBytes -= victim.sizeBytes;
      }
    }
    if (scanBytes + target.estimatedBytes > input.maxCacheBytes) continue;

    for (const victim of victims) evictTrackIds.push(victim.trackId);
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

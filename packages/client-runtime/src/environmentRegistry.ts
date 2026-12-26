import type {
  EnvironmentCapabilities,
  EnvironmentFeatures,
  MusicMemory,
  Track,
  TrackId,
} from "@grace/contracts";
import {
  encodeTrackRef,
  LOCAL_ENVIRONMENT_ID,
  parseTrackRef,
  type EnvironmentConnectionStatus,
  type EnvironmentId,
  type EnvironmentKind,
} from "./environments.ts";
import { isOnDemandTrackId } from "./parsers.ts";
import { foldSearchText } from "./search.ts";

export interface EnvironmentSummary {
  readonly id: EnvironmentId;
  readonly name: string;
  readonly kind: EnvironmentKind;
  readonly serverUrl?: string;
  readonly isRelayed?: boolean;
  readonly relayUrl?: string;
  readonly status: EnvironmentConnectionStatus;
  readonly capabilities: EnvironmentCapabilities;
  readonly trackCount: number;
  readonly isPrimary: boolean;
  readonly error: string | null;
}

export interface TrackOrigin {
  readonly environmentId: EnvironmentId;
  readonly rawTrackId: TrackId;
  readonly scopedTrackId: TrackId;
}

export interface EnvironmentLibrarySlice {
  readonly environmentId: EnvironmentId;
  readonly status: EnvironmentConnectionStatus;
  readonly tracks: ReadonlyArray<Track>;
  readonly favoriteIds?: ReadonlySet<TrackId>;
  readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
  readonly memories?: ReadonlyArray<MusicMemory>;
}

export interface MergedEnvironmentLibrary {
  readonly tracks: ReadonlyArray<Track>;
  readonly trackOrigins: ReadonlyMap<TrackId, TrackOrigin>;
  readonly trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>;
  readonly unavailableTrackIds: ReadonlySet<TrackId>;
  readonly localDuplicateMap: ReadonlyMap<TrackId, TrackId>;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
  readonly memories: ReadonlyArray<MusicMemory>;
}

export interface MergeEnvironmentLibrariesOptions {
  readonly primaryRemoteEnvId?: EnvironmentId | null;
  readonly pinnedTrackIds?: ReadonlySet<TrackId>;
}

const LOCAL_DUPLICATE_DURATION_TOLERANCE_MS = 2_500;

interface CachedNormalizedTrackKey {
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly key: string;
}

const normalizedTrackKeyCache = new WeakMap<object, CachedNormalizedTrackKey>();

const normalizedTrackKey = (track: Track): string => {
  const cached = normalizedTrackKeyCache.get(track);
  if (
    cached !== undefined &&
    cached.title === track.title &&
    cached.artist === track.artist &&
    cached.album === track.album
  ) {
    return cached.key;
  }
  const key = `${foldSearchText(track.title)}\0${foldSearchText(track.artist)}\0${foldSearchText(track.album)}`;
  normalizedTrackKeyCache.set(track, {
    title: track.title,
    artist: track.artist,
    album: track.album,
    key,
  });
  return key;
};

const isRemoteStatusUnavailable = (status: EnvironmentConnectionStatus): boolean =>
  status === "offline" || status === "auth-required" || status === "error";

export function scopedTrackIdForEnvironment(
  envId: EnvironmentId,
  rawTrackId: TrackId,
  primaryRemoteEnvId: EnvironmentId | null,
): TrackId {
  if (
    envId === LOCAL_ENVIRONMENT_ID ||
    envId === primaryRemoteEnvId ||
    isOnDemandTrackId(rawTrackId)
  ) {
    return rawTrackId;
  }
  return encodeTrackRef(envId, rawTrackId) as TrackId;
}

export function resolveTrackOrigin(
  trackId: TrackId,
  trackOrigins: ReadonlyMap<TrackId, TrackOrigin>,
  primaryRemoteEnvId: EnvironmentId | null,
): TrackOrigin {
  const known = trackOrigins.get(trackId);
  if (known) return known;

  if (trackId.startsWith("local_")) {
    return {
      environmentId: LOCAL_ENVIRONMENT_ID,
      rawTrackId: trackId,
      scopedTrackId: trackId,
    };
  }

  const sep = trackId.indexOf(":");
  if (sep > 0 && sep < trackId.length - 1) {
    try {
      const parsed = parseTrackRef(trackId);
      return {
        environmentId: parsed.environmentId,
        rawTrackId: parsed.trackId as TrackId,
        scopedTrackId: trackId,
      };
    } catch {
      // Raw ID containing an unparseable colon falls back to primary/local below.
    }
  }

  return {
    environmentId: primaryRemoteEnvId ?? LOCAL_ENVIRONMENT_ID,
    rawTrackId: trackId,
    scopedTrackId: trackId,
  };
}

export function defaultRemoteCapabilities(
  envId: EnvironmentId,
  name: string,
): EnvironmentCapabilities {
  return {
    environmentId: envId,
    name,
    kind: "remote",
    version: "1",
    features: {
      streaming: true,
      transcode: true,
      liveSync: true,
      acquisition: true,
      sonicRadio: true,
      scan: true,
      openSubsonic: true,
    },
  };
}

export function mergeEnvironmentLibraries(
  slices: ReadonlyArray<EnvironmentLibrarySlice>,
  options?: MergeEnvironmentLibrariesOptions,
): MergedEnvironmentLibrary {
  const primaryRemoteEnvId = options?.primaryRemoteEnvId ?? null;
  const pinnedTrackIds = options?.pinnedTrackIds ?? new Set<TrackId>();

  const localIndex = new Map<
    string,
    Array<{ readonly id: TrackId; readonly durationMs: number }>
  >();
  const hasRemoteTracks = slices.some(
    (slice) => slice.environmentId !== LOCAL_ENVIRONMENT_ID && slice.tracks.length > 0,
  );
  if (hasRemoteTracks) {
    for (const slice of slices) {
      if (slice.environmentId !== LOCAL_ENVIRONMENT_ID) continue;
      for (const track of slice.tracks) {
        const key = normalizedTrackKey(track);
        const bucket = localIndex.get(key);
        const entry = { id: track.id, durationMs: track.durationMs };
        if (bucket) {
          bucket.push(entry);
        } else {
          localIndex.set(key, [entry]);
        }
      }
    }
  }

  const tracks: Array<Track> = [];
  const seenTrackIds = new Set<TrackId>();
  const trackOrigins = new Map<TrackId, TrackOrigin>();
  const trackEnvironments = new Map<TrackId, EnvironmentId>();
  const unavailableTrackIds = new Set<TrackId>();
  const localDuplicateMap = new Map<TrackId, TrackId>();
  const favoriteIds = new Set<TrackId>();
  const favoriteAddedAtMs = new Map<TrackId, number>();
  const memories: Array<MusicMemory> = [];

  for (const slice of slices) {
    const envId = slice.environmentId;
    const isRemote = envId !== LOCAL_ENVIRONMENT_ID;
    const envUnavailable = isRemote && isRemoteStatusUnavailable(slice.status);

    for (const track of slice.tracks) {
      const rawTrackId = track.id;
      const scopedTrackId = scopedTrackIdForEnvironment(envId, rawTrackId, primaryRemoteEnvId);
      if (seenTrackIds.has(scopedTrackId)) continue;
      seenTrackIds.add(scopedTrackId);

      const scopedTrack = scopedTrackId === rawTrackId ? track : { ...track, id: scopedTrackId };
      tracks.push(scopedTrack);
      trackOrigins.set(scopedTrackId, {
        environmentId: envId,
        rawTrackId,
        scopedTrackId,
      });
      trackEnvironments.set(scopedTrackId, envId);

      if (isRemote) {
        if (localIndex.size > 0) {
          const candidates = localIndex.get(normalizedTrackKey(track));
          if (candidates) {
            for (const candidate of candidates) {
              if (
                Math.abs(track.durationMs - candidate.durationMs) <=
                LOCAL_DUPLICATE_DURATION_TOLERANCE_MS
              ) {
                localDuplicateMap.set(scopedTrackId, candidate.id);
                break;
              }
            }
          }
        }

        if (
          envUnavailable &&
          !pinnedTrackIds.has(scopedTrackId) &&
          !localDuplicateMap.has(scopedTrackId)
        ) {
          unavailableTrackIds.add(scopedTrackId);
        }
      }
    }

    if (slice.favoriteIds) {
      for (const rawFavId of slice.favoriteIds) {
        const scopedFavId = scopedTrackIdForEnvironment(envId, rawFavId, primaryRemoteEnvId);
        favoriteIds.add(scopedFavId);
      }
    }

    if (slice.favoriteAddedAtMs) {
      for (const [rawFavId, ts] of slice.favoriteAddedAtMs) {
        if (ts <= 0) continue;
        const scopedFavId = scopedTrackIdForEnvironment(envId, rawFavId, primaryRemoteEnvId);
        const prev = favoriteAddedAtMs.get(scopedFavId) ?? 0;
        if (ts > prev) {
          favoriteAddedAtMs.set(scopedFavId, ts);
        }
      }
    }

    if (slice.memories) {
      for (const memory of slice.memories) {
        if (memory.trackId !== undefined) {
          const scopedMemTrackId = scopedTrackIdForEnvironment(
            envId,
            memory.trackId,
            primaryRemoteEnvId,
          );
          memories.push(
            scopedMemTrackId === memory.trackId ? memory : { ...memory, trackId: scopedMemTrackId },
          );
        } else {
          memories.push(memory);
        }
      }
    }
  }

  return {
    tracks,
    trackOrigins,
    trackEnvironments,
    unavailableTrackIds,
    localDuplicateMap,
    favoriteIds,
    favoriteAddedAtMs,
    memories,
  };
}

export function filterTracksByEnvironment(
  tracks: ReadonlyArray<Track>,
  trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>,
  filter: "all" | EnvironmentId,
): ReadonlyArray<Track> {
  if (filter === "all") return tracks;
  return tracks.filter((track) => trackEnvironments.get(track.id) === filter);
}

export function selectEnvironmentForCapability(
  environments: ReadonlyArray<EnvironmentSummary>,
  feature: keyof EnvironmentFeatures,
): EnvironmentSummary | null {
  let firstConnected: EnvironmentSummary | null = null;
  for (const env of environments) {
    if (env.status !== "connected" || !env.capabilities.features[feature]) continue;
    if (env.isPrimary) return env;
    if (firstConnected === null) firstConnected = env;
  }
  return firstConnected;
}

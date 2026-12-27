// @effect-diagnostics globalDate:off -- shared Grace store helpers stamp timestamps for On Demand virtual tracks.
import * as Predicate from "effect/Predicate";
import type { GraceApiClient } from "./api.ts";
import { GraceHttpError } from "./httpClient.ts";
import type { GraceRpcClient, GraceWebSocketLike } from "./rpcClient.ts";
import type {
  EnvironmentCapabilities,
  EnvironmentFeatures,
  LibraryPlaylist,
  LibraryStats,
  LyricsDocument,
  MusicMemory,
  PlaybackMlSettings,
  PlaybackPlatform,
  Track,
  TrackId,
} from "@grace/contracts";
import type { DomainRepeatMode, ShuffleConfig } from "@grace/domain";
import type { EnvironmentSummary } from "./environmentRegistry.ts";
import {
  normalizeServerUrl,
  scopedStorageKey,
  type EnvironmentConnectionStatus,
  type EnvironmentId,
  type LinkedEnvironmentConfig,
} from "./environments.ts";
import type {
  GraceAudioHost,
  GraceAudioSnapshot,
  GraceFetchFn,
  GraceOfflineHost,
  GraceStorageHost,
  ReplayGainMode,
} from "./host.ts";
import {
  isOnDemandTrackId,
  parseTrack,
  type LyricsDisplayPrefs,
  type OnDemandCatalogSong,
  type OnDemandEntry,
} from "./parsers.ts";
import { STORAGE_FAVORITE_TIMESTAMPS } from "./prefs.ts";
import { foldSearchText } from "./search.ts";

export const DEFAULT_GRACE_SERVER_URL = "https://grace.c-137.me";

export const normalizeGraceServerUrl = (url: string): string => {
  const trimmed = normalizeServerUrl(url);
  if (trimmed.toLowerCase() === "https://music.c-137.me") {
    return DEFAULT_GRACE_SERVER_URL;
  }
  return trimmed;
};

export const STORAGE_CONNECTION = "grace.connection.v1";
export const STORAGE_CATALOG = "grace.catalog.v1";
export const STORAGE_CURSOR = "grace.cursor.v1";
export const STORAGE_FAVORITES = "grace.favorites.v1";
export const STORAGE_MEMORIES = "grace.memories.v1";
export const STORAGE_REPLAY_GAIN = "grace.replayGain.v1";
export const STORAGE_CELLULAR_LOSSLESS = "grace.cellular.lossless.v1";
export const STORAGE_PLAYBACK = "grace.playback.v1";
export const STORAGE_RECENT = "grace.recent.v1";
export const STORAGE_PIN_REVISIONS = "grace.pinRevisions.v1";
export const STORAGE_PENDING_FAVORITES = "grace.pendingFavorites.v1";
export const STORAGE_PENDING_PLAYS = "grace.pendingPlays.v1";

export const SCOPED_REMOTE_STORAGE_SUFFIXES = [
  "catalog.v1",
  "cursor.v1",
  "favorites.v1",
  "favoriteTimestamps.v1",
  "memories.v1",
] as const;

type ScopedRemoteStorageSuffix = (typeof SCOPED_REMOTE_STORAGE_SUFFIXES)[number];

export const sessionStorageKey = (
  envId: EnvironmentId,
  isPrimary: boolean,
  suffix: ScopedRemoteStorageSuffix,
): string => {
  if (!isPrimary) return scopedStorageKey(envId, suffix);
  switch (suffix) {
    case "catalog.v1":
      return STORAGE_CATALOG;
    case "cursor.v1":
      return STORAGE_CURSOR;
    case "favorites.v1":
      return STORAGE_FAVORITES;
    case "favoriteTimestamps.v1":
      return STORAGE_FAVORITE_TIMESTAMPS;
    case "memories.v1":
      return STORAGE_MEMORIES;
  }
};

export interface OnDemandUpgradeJobFields {
  readonly status: OnDemandEntry["upgradeStatus"];
  readonly codec?: string;
  readonly filename?: string;
  readonly transferStatus?: string;
  readonly bytesTransferred?: number;
  readonly totalBytes?: number;
  readonly progress?: number;
  readonly candidateIndex?: number;
  readonly candidateCount?: number;
  readonly track?: Track;
  readonly error?: string;
}

export const onDemandUpgradeEntryFields = (
  job: OnDemandUpgradeJobFields,
): Partial<OnDemandEntry> & Pick<OnDemandEntry, "upgradeStatus"> => ({
  upgradeStatus: job.status,
  ...(job.codec ? { upgradeCodec: job.codec } : {}),
  ...(job.filename ? { upgradeFilename: job.filename } : {}),
  ...(job.transferStatus ? { upgradeTransferStatus: job.transferStatus } : {}),
  ...(job.bytesTransferred !== undefined ? { upgradeBytesTransferred: job.bytesTransferred } : {}),
  ...(job.totalBytes !== undefined ? { upgradeTotalBytes: job.totalBytes } : {}),
  ...(job.progress !== undefined ? { upgradeProgress: job.progress } : {}),
  ...(job.candidateIndex !== undefined ? { upgradeAttempt: job.candidateIndex } : {}),
  ...(job.candidateCount !== undefined ? { upgradeTotalAttempts: job.candidateCount } : {}),
  ...(job.track ? { upgradedTrack: job.track } : {}),
  ...(job.error ? { upgradeError: job.error } : {}),
});

export const PROVISIONAL_PRIMARY_ENV_ID = "remote_primary";
export const PROVISIONAL_ENV_PREFIX = "remote_provisional_";

export interface PendingPlayEvent {
  readonly trackId: TrackId;
  readonly positionMs: number;
  readonly playedAtMs?: number;
  readonly playId?: string;
}

export const MAX_PENDING_PLAYS = 100;

export interface ServerProbeResult {
  readonly serverUrl: string;
  readonly name: string;
  readonly environmentId?: EnvironmentId;
  readonly capabilities: EnvironmentCapabilities;
  readonly reachable: boolean;
}

export interface RemoteEnvSession {
  config: LinkedEnvironmentConfig;
  fetch: GraceFetchFn;
  readonly api: GraceApiClient;
  status: EnvironmentConnectionStatus;
  capabilities: EnvironmentCapabilities;
  capabilitiesProbed: boolean;
  customName: boolean;
  error: string | null;
  tracks: ReadonlyArray<Track>;
  syncCursor: number;
  playlists: readonly LibraryPlaylist[];
  favoriteIds: Set<TrackId>;
  favoriteAddedAtMs: Map<TrackId, number>;
  memories: ReadonlyArray<MusicMemory>;
  stats: LibraryStats | null;
  ws: GraceWebSocketLike | null;
  rpc: GraceRpcClient | null;
  rpcSupported: boolean | null;
  wsConnectPromise: Promise<void> | null;
  liveGeneration: number;
  wsReconnectTimer: unknown;
  wsAttempt: number;
}

export interface GraceClientSnapshot {
  readonly connected: boolean;
  readonly serverUrl: string;
  readonly syncStatus: "idle" | "syncing" | "live" | "offline" | "error";
  readonly statusMessage: string | null;
  readonly tracks: ReadonlyArray<Track>;
  readonly stats: LibraryStats | null;
  readonly playlists: readonly LibraryPlaylist[];
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
  readonly recentTrackIds: ReadonlyArray<TrackId>;
  readonly memories: ReadonlyArray<MusicMemory>;
  readonly pinnedTrackIds: ReadonlySet<TrackId>;
  readonly pinningTrackIds: ReadonlySet<TrackId>;
  readonly queue: ReadonlyArray<Track>;
  readonly queueIndex: number;
  readonly queueSourceLabel: string;
  readonly currentTrack: Track | null;
  readonly audio: GraceAudioSnapshot;
  readonly shuffle: boolean;
  readonly shuffleBypassedTiering: boolean;
  readonly shuffleConfig: ShuffleConfig;
  readonly mlSettings: PlaybackMlSettings;
  readonly telemetryRevision: number;
  readonly repeatMode: DomainRepeatMode;
  readonly replayGainMode: ReplayGainMode;
  readonly cellularLossless: boolean;
  readonly onDemand: Readonly<Record<string, OnDemandEntry>>;
  readonly onDemandQuery: string;
  readonly onDemandResults: ReadonlyArray<OnDemandCatalogSong>;
  readonly onDemandSearching: boolean;
  readonly lyrics: LyricsDocument | null;
  readonly lyricsStatus: "idle" | "loading" | "ready" | "absent" | "error";
  readonly lyricsOffsetMs: number;
  readonly lyricsPrefs: LyricsDisplayPrefs;
  readonly searchIndex: ReadonlyMap<TrackId, string>;
  readonly environments: ReadonlyArray<EnvironmentSummary>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentFilter: "all" | EnvironmentId;
  readonly effectiveCapabilities: EnvironmentFeatures;
  readonly trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>;
  readonly unavailableTrackIds: ReadonlySet<TrackId>;
  readonly localTrackCount: number;
}

export interface GraceClientStoreOptions {
  readonly storage: GraceStorageHost;
  readonly fetch: GraceFetchFn;
  readonly audio: GraceAudioHost;
  readonly offline?: GraceOfflineHost;
  readonly isNetworkMetered?: () => boolean;
  readonly createWebSocket?: (url: string) => GraceWebSocketLike;
  readonly defaultServerUrl?: string;
  /** Grace period before closing LiveSync WebSockets after app backgrounding (default 15_000ms). */
  readonly liveHiddenGraceMs?: number;
  /** Client platform label for cross-platform skip intelligence telemetry (default "mobile"). */
  readonly platform?: PlaybackPlatform;
  /**
   * Maximum concurrent offline outbox replay requests (default 16, clamped to 1..16).
   * Set to 1 for serial replay.
   */
  readonly offlineReplayConcurrency?: number;
  /**
   * Kill switch for concurrent offline outbox replay. "serial" overrides
   * offlineReplayConcurrency and replays the outbox in FIFO order with one request at a time.
   */
  readonly offlineReplayMode?: "concurrent" | "serial";
}

export const normalizeOnDemandId = (id: string): TrackId =>
  (isOnDemandTrackId(id) ? id : `od_${id}`) as TrackId;

export const youtubeVideoIdForCatalogSong = (song: OnDemandCatalogSong): string | undefined =>
  song.youtubeVideoId ?? (song.id.startsWith("yt_") ? song.id.slice(3) : undefined);

export const youtubeVideoIdForRawId = (rawId: string): string | undefined => {
  const raw = rawId.startsWith("od_") ? rawId.slice(3) : rawId;
  return raw.startsWith("yt_") ? raw.slice(3) : undefined;
};

export const makeVirtualTrack = (song: OnDemandCatalogSong): Track => ({
  id: normalizeOnDemandId(song.id),
  title: song.title,
  artist: song.artist,
  album: song.album,
  durationMs: song.durationMs,
  codec: "opus",
  sizeBytes: 0,
  hasLyrics: true,
  updatedAtMs: Date.now(),
  ...(song.artworkUrl ? { coverHash: song.artworkUrl } : {}),
});

const trackTitleCollator =
  typeof Intl !== "undefined" && typeof Intl.Collator === "function"
    ? new Intl.Collator(undefined, { sensitivity: "variant" })
    : null;

export const compareTrackTitles = (a: Track, b: Track): number =>
  trackTitleCollator
    ? trackTitleCollator.compare(a.title, b.title)
    : a.title.localeCompare(b.title);

export const EMPTY_TRACK_ID_SET: ReadonlySet<TrackId> = new Set();

export const indexTracks = (
  tracks: ReadonlyArray<Track>,
  prevIndex?: ReadonlyMap<TrackId, string>,
  prevTracksById?: ReadonlyMap<TrackId, Track>,
): ReadonlyMap<TrackId, string> => {
  const map = new Map<TrackId, string>();
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    if (prevIndex && prevTracksById) {
      const prevTrack = prevTracksById.get(track.id);
      if (
        prevTrack !== undefined &&
        (prevTrack === track ||
          (prevTrack.title === track.title &&
            prevTrack.artist === track.artist &&
            prevTrack.album === track.album))
      ) {
        const prevFolded = prevIndex.get(track.id);
        if (prevFolded !== undefined) {
          map.set(track.id, prevFolded);
          continue;
        }
      }
    }
    map.set(track.id, foldSearchText(`${track.title} ${track.artist} ${track.album}`));
  }
  return map;
};

export const readJson = <T>(storage: GraceStorageHost, key: string): T | null => {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

export const displayNameForServerUrl = (serverUrl: string): string => {
  const withoutScheme = serverUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u, "");
  const hostPort = withoutScheme.split("/")[0] ?? "";
  const host = hostPort.replace(/:\d+$/u, "").trim();
  return host.length > 0 ? host : "Grace";
};

export const isProvisionalEnvId = (envId: EnvironmentId): boolean =>
  envId === PROVISIONAL_PRIMARY_ENV_ID || envId.startsWith(PROVISIONAL_ENV_PREFIX);

export const isAuthError = (error: unknown): boolean => {
  if (error instanceof GraceHttpError && (error.status === 401 || error.status === 403)) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(401|403|unauthorized|invalid token|expired token)\b/iu.test(msg);
};

export const parseCachedTracks = (raw: unknown): Array<Track> => {
  const out: Array<Track> = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    try {
      out.push(parseTrack(item));
    } catch {
      // Ignore stale cached tracks.
    }
  }
  return out;
};

export const readFavoriteTimestampsByKey = (
  storage: GraceStorageHost,
  key: string,
): Map<TrackId, number> => {
  const raw = readJson<unknown>(storage, key);
  const map = new Map<TrackId, number>();
  if (Predicate.isObject(raw)) {
    for (const [trackId, val] of Object.entries(raw)) {
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        map.set(trackId as TrackId, Math.round(val));
      }
    }
  }
  return map;
};

export const writeFavoriteTimestampsByKey = (
  storage: GraceStorageHost,
  key: string,
  timestamps: ReadonlyMap<TrackId, number>,
): void => {
  try {
    if (timestamps.size === 0) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(Object.fromEntries(timestamps)));
    }
  } catch {
    // Ignore storage write failures in private browsing.
  }
};

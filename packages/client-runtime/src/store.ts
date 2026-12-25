// @effect-diagnostics globalTimers:off globalDate:off -- shared Grace reactive client store managing multi-environment sync, playback, On Demand, lyrics, and offline pins.
import type {
  ApplyTrackLyricsRequest,
  ApplyTrackLyricsResponse,
  ApplyTrackMetadataRequest,
  ApplyTrackMetadataResponse,
  EnvironmentCapabilities,
  EnvironmentFeatures,
  LibraryPlaylist,
  LibraryStats,
  ListeningStatsRange,
  ListeningStatsResponse,
  LyricsDocument,
  MusicMemory,
  PlaybackMlSettings,
  PlaybackOutcome,
  PlaybackPlatform,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  PlaybackSkipSource,
  PlaybackTrigger,
  ProviderEnvironmentUpdate,
  ProviderSettingsResponse,
  ScanSummary,
  Track,
  TrackId,
  TrackLyricsCandidatesRequest,
  TrackLyricsCandidatesResponse,
  TrackMetadataCandidatesRequest,
  TrackMetadataCandidatesResponse,
} from "@grace/contracts";
import {
  applyTieredShuffle,
  shouldKeepLiveConnection,
  type DomainRepeatMode,
  type ShuffleConfig,
  type SkipFrequencyReport,
  type TrackSkipPrediction,
  type TrackSuggestion,
} from "@grace/domain";
import { GraceApiClient, type SimilarTracksResponse } from "./api.ts";
import { PlaybackClock, type PlaybackClockSnapshot } from "./clock.ts";
import {
  defaultRemoteCapabilities,
  filterTracksByEnvironment,
  mergeEnvironmentLibraries,
  resolveTrackOrigin,
  scopedTrackIdForEnvironment,
  selectEnvironmentForCapability,
  type EnvironmentLibrarySlice,
  type EnvironmentSummary,
  type TrackOrigin,
} from "./environmentRegistry.ts";
import {
  LOCAL_ENVIRONMENT_CAPABILITIES,
  LOCAL_ENVIRONMENT_ID,
  mergeEnvironmentCapabilities,
  normalizeServerUrl,
  readEnvironmentFilter,
  readLinkedEnvironments,
  removeLinkedEnvironment,
  scopedStorageKey,
  STORAGE_KEY_LINKED_ENVIRONMENTS,
  writeEnvironmentFilter,
  writeLinkedEnvironments,
  type EnvironmentConnectionStatus,
  type EnvironmentId,
  type LinkedEnvironmentConfig,
} from "./environments.ts";
import type {
  GraceAudioHost,
  GraceAudioSnapshot,
  GraceAudioTrackRef,
  GraceConnectionConfig,
  GraceFetchFn,
  GraceHttpHost,
  GraceOfflineHost,
  GraceStorageHost,
  ReplayGainMode,
} from "./host.ts";

declare function setTimeout(callback: () => void, ms: number): unknown;
declare function clearTimeout(handle: unknown): void;
declare function setInterval(callback: () => void, ms: number): unknown;
declare function clearInterval(handle: unknown): void;

import {
  audioRevisionOf,
  isOnDemandTrackId,
  type LyricsDisplayPrefs,
  type OnDemandCatalogSong,
  type OnDemandEntry,
  parseEnvironmentCapabilities,
  parseMusicMemory,
  parseTrack,
  parseWsServerMessage,
} from "./parsers.ts";
import {
  clampLyricsOffsetMs,
  readStoredFavoriteTimestamps,
  readStoredLyricsPrefs,
  readStoredShuffleConfig,
  shuffleTracksWithConfig,
  STORAGE_FAVORITE_TIMESTAMPS,
  writeStoredFavoriteTimestamps,
  writeStoredLyricsPrefs,
  writeStoredShuffleConfig,
} from "./prefs.ts";
import { nextReconnectDelayMs } from "./reconnect.ts";
import {
  buildRelayVirtualServerUrl,
  createRelayGraceFetch,
  createRelayWebSocket,
  normalizeRelayConfig,
  type RelayConfig,
} from "./relayTransport.ts";
import { foldSearchText } from "./search.ts";
import {
  PlaybackTelemetryEngine,
  type FederatedSyncResult,
  type PlaybackMlStatus,
} from "./telemetry.ts";

const DEFAULT_GRACE_SERVER_URL = "https://grace.c-137.me";

const normalizeGraceServerUrl = (url: string): string => {
  const trimmed = normalizeServerUrl(url);
  if (trimmed.toLowerCase() === "https://music.c-137.me") {
    return DEFAULT_GRACE_SERVER_URL;
  }
  return trimmed;
};

const STORAGE_CONNECTION = "grace.connection.v1";
const STORAGE_CATALOG = "grace.catalog.v1";
const STORAGE_CURSOR = "grace.cursor.v1";
const STORAGE_FAVORITES = "grace.favorites.v1";
const STORAGE_MEMORIES = "grace.memories.v1";
const STORAGE_REPLAY_GAIN = "grace.replayGain.v1";
const STORAGE_CELLULAR_LOSSLESS = "grace.cellular.lossless.v1";
const STORAGE_PLAYBACK = "grace.playback.v1";
const STORAGE_RECENT = "grace.recent.v1";
const STORAGE_PIN_REVISIONS = "grace.pinRevisions.v1";
const STORAGE_PENDING_FAVORITES = "grace.pendingFavorites.v1";
const STORAGE_PENDING_PLAYS = "grace.pendingPlays.v1";

const PROVISIONAL_PRIMARY_ENV_ID = "remote_primary";
const PROVISIONAL_ENV_PREFIX = "remote_provisional_";

interface PendingPlayEvent {
  readonly trackId: TrackId;
  readonly positionMs: number;
}

const MAX_PENDING_PLAYS = 100;

export interface ServerProbeResult {
  readonly serverUrl: string;
  readonly name: string;
  readonly environmentId?: EnvironmentId;
  readonly capabilities: EnvironmentCapabilities;
  readonly reachable: boolean;
}

interface RemoteEnvSession {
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
  ws: ReturnType<NonNullable<GraceClientStoreOptions["createWebSocket"]>> | null;
  wsConnectPromise: Promise<void> | null;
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
  readonly createWebSocket?: (url: string) => {
    addEventListener: (
      type: "message" | "close" | "error",
      listener: (event: { readonly data?: unknown }) => void,
    ) => void;
    close: () => void;
  };
  readonly defaultServerUrl?: string;
  /** Grace period before closing LiveSync WebSockets after app backgrounding (default 15_000ms). */
  readonly liveHiddenGraceMs?: number;
  /** Client platform label for cross-platform skip intelligence telemetry (default "mobile"). */
  readonly platform?: PlaybackPlatform;
}

const normalizeOnDemandId = (id: string): TrackId =>
  (isOnDemandTrackId(id) ? id : `od_${id}`) as TrackId;

const youtubeVideoIdForCatalogSong = (song: OnDemandCatalogSong): string | undefined =>
  song.youtubeVideoId ?? (song.id.startsWith("yt_") ? song.id.slice(3) : undefined);

const youtubeVideoIdForRawId = (rawId: string): string | undefined => {
  const raw = rawId.startsWith("od_") ? rawId.slice(3) : rawId;
  return raw.startsWith("yt_") ? raw.slice(3) : undefined;
};

const makeVirtualTrack = (song: OnDemandCatalogSong): Track => ({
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

const compareTrackTitles = (a: Track, b: Track): number =>
  trackTitleCollator
    ? trackTitleCollator.compare(a.title, b.title)
    : a.title.localeCompare(b.title);

const EMPTY_TRACK_ID_SET: ReadonlySet<TrackId> = new Set();

const isRemoteEnvUnavailable = (status: EnvironmentConnectionStatus): boolean =>
  status === "offline" || status === "auth-required" || status === "error";

const indexTracks = (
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

const readJson = <T>(storage: GraceStorageHost, key: string): T | null => {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

const displayNameForServerUrl = (serverUrl: string): string => {
  const withoutScheme = serverUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u, "");
  const hostPort = withoutScheme.split("/")[0] ?? "";
  const host = hostPort.replace(/:\d+$/u, "").trim();
  return host.length > 0 ? host : "Grace";
};

const isProvisionalEnvId = (envId: EnvironmentId): boolean =>
  envId === PROVISIONAL_PRIMARY_ENV_ID || envId.startsWith(PROVISIONAL_ENV_PREFIX);

const isAuthError = (error: unknown): boolean => {
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(401|403|unauthorized|invalid token|expired token)\b/iu.test(msg);
};

const parseCachedTracks = (raw: unknown): Array<Track> => {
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

const readFavoriteTimestampsByKey = (
  storage: GraceStorageHost,
  key: string,
): Map<TrackId, number> => {
  const raw = readJson<Record<string, unknown>>(storage, key);
  const map = new Map<TrackId, number>();
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [trackId, val] of Object.entries(raw)) {
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        map.set(trackId as TrackId, Math.round(val));
      }
    }
  }
  return map;
};

const writeFavoriteTimestampsByKey = (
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

export class GraceClientStore {
  readonly api: GraceApiClient;
  readonly clock: PlaybackClock;

  private readonly storage: GraceStorageHost;
  private readonly fetchFn: GraceFetchFn;
  private readonly audio: GraceAudioHost;
  private readonly offline: GraceOfflineHost | undefined;
  private readonly isNetworkMetered: (() => boolean) | undefined;
  private readonly createWebSocket: GraceClientStoreOptions["createWebSocket"];
  private readonly defaultServerUrl: string;
  private readonly liveHiddenGraceMs: number;

  private connection: GraceConnectionConfig | null = null;
  private primaryRemoteEnvId: EnvironmentId | null = null;
  private remoteSessions = new Map<EnvironmentId, RemoteEnvSession>();
  private syncingEnvIds = new Set<EnvironmentId>();

  private localTracks: ReadonlyArray<Track> = [];
  private localFavoriteIds = new Set<TrackId>();
  private localFavoriteAddedAtMs = new Map<TrackId, number>();
  private localTrackUriResolver: ((trackId: TrackId) => string | null) | null = null;
  private localCoverUriResolver: ((trackId: TrackId) => string | null) | null = null;

  private trackOrigins: ReadonlyMap<TrackId, TrackOrigin> = new Map();
  private localDuplicateMap: ReadonlyMap<TrackId, TrackId> = new Map();
  private onDemandOrigins = new Map<TrackId, EnvironmentId>();
  private cachedTrackIndexKey: {
    readonly localTracks: ReadonlyArray<Track>;
    readonly primaryRemoteEnvId: EnvironmentId | null;
    readonly sessionSig: ReadonlyArray<readonly [EnvironmentId, ReadonlyArray<Track>]>;
    readonly sortedTracks: ReadonlyArray<Track>;
    readonly tracksById: ReadonlyMap<TrackId, Track>;
    readonly searchIndex: ReadonlyMap<TrackId, string>;
    readonly trackOrigins: ReadonlyMap<TrackId, TrackOrigin>;
    readonly trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>;
    readonly localDuplicateMap: ReadonlyMap<TrackId, TrackId>;
  } | null = null;

  private listeners = new Set<() => void>();
  private state: GraceClientSnapshot;
  private latestAudioPositionMs: number;
  private latestAudioAnchorNowMs: number;
  private playbackRate = 1;
  private appVisible = true;
  private lyricsVisible = false;
  private loadedLyricsTrackId: TrackId | null = null;
  private liveHiddenTimer: unknown = undefined;
  private disconnectedForBackground = false;
  private unsubAudio: (() => void) | null = null;
  private unsubRemote: (() => void) | null = null;
  private upgradeTimers = new Map<string, unknown>();
  private disposed = false;
  private lastRecordedTrackId: string | null = null;
  private pendingTrackGuard: {
    readonly trackId: string;
    readonly previousTrackId: string | null;
    readonly untilMs: number;
  } | null = null;
  private shuffleSeed = 1;
  private unshuffledQueue: ReadonlyArray<Track> = [];
  private prewarmedUrls = new Set<string>();
  private nativeQueueLoaded = false;
  private pinRevisions: Record<string, string> = {};
  private pendingFavorites: Record<string, boolean> = {};
  private pendingPlays: Array<PendingPlayEvent> = [];
  private queueRevision = 0;
  private queueMembershipRevision = 0;
  private pushQueueTimer: unknown = undefined;
  private pushQueueStateTimer: unknown = undefined;
  private inFlightQueuePushCount = 0;
  private inFlightQueueStatePushCount = 0;
  private applyingRemoteQueue = false;
  private upgradeRequestGen = new Map<string, number>();
  private readonly telemetry: PlaybackTelemetryEngine;
  private lastKnownVolume: number | null = null;
  private pendingSkipSource: PlaybackSkipSource | null = null;
  private telemetrySyncInFlight: Promise<boolean> | null = null;
  private telemetryFlushTimer: unknown = undefined;

  constructor(options: GraceClientStoreOptions) {
    this.storage = options.storage;
    this.fetchFn = options.fetch;
    this.audio = options.audio;
    this.offline = options.offline;
    this.isNetworkMetered = options.isNetworkMetered;
    this.createWebSocket = options.createWebSocket;
    this.defaultServerUrl = options.defaultServerUrl
      ? normalizeGraceServerUrl(options.defaultServerUrl)
      : DEFAULT_GRACE_SERVER_URL;
    this.liveHiddenGraceMs = options.liveHiddenGraceMs ?? 15_000;

    const httpHost: GraceHttpHost = {
      getConnection: () => this.connection,
      fetch: (input, init) => {
        const primary = this.primaryRemoteEnvId
          ? this.remoteSessions.get(this.primaryRemoteEnvId)
          : undefined;
        return (primary?.fetch ?? this.fetchFn)(input, init);
      },
    };
    this.api = new GraceApiClient(httpHost);

    // Migrate legacy single-server connection if multi-env config does not exist yet.
    let linkedEnvs = [...readLinkedEnvironments(this.storage)];
    const savedConnection = readJson<GraceConnectionConfig>(this.storage, STORAGE_CONNECTION);
    if (linkedEnvs.length === 0 && savedConnection?.serverUrl && savedConnection.token) {
      const normalizedServer = normalizeGraceServerUrl(savedConnection.serverUrl);
      if (normalizedServer !== savedConnection.serverUrl) {
        this.storage.setItem(
          STORAGE_CONNECTION,
          JSON.stringify({ ...savedConnection, serverUrl: normalizedServer }),
        );
      }
      const migrated: LinkedEnvironmentConfig = {
        id: PROVISIONAL_PRIMARY_ENV_ID,
        name: displayNameForServerUrl(normalizedServer),
        serverUrl: normalizedServer,
        authKind: "bearer",
        token: savedConnection.token,
        addedAtMs: Date.now(),
      };
      linkedEnvs = [migrated];
      writeLinkedEnvironments(this.storage, linkedEnvs);
    }

    this.primaryRemoteEnvId = linkedEnvs[0]?.id ?? null;

    for (const envConfig of linkedEnvs) {
      const normalizedServer = normalizeGraceServerUrl(envConfig.serverUrl);
      const config: LinkedEnvironmentConfig =
        normalizedServer === envConfig.serverUrl
          ? envConfig
          : { ...envConfig, serverUrl: normalizedServer };
      const isPrimary = config.id === this.primaryRemoteEnvId;
      const session = this.createRemoteSession(config, isPrimary, {
        customName: !isProvisionalEnvId(config.id),
      });
      this.remoteSessions.set(config.id, session);
    }

    this.syncPrimaryConnectionState();

    // Load locally stored favorites for on-device tracks.
    const savedLocalFavs = readJson<ReadonlyArray<string>>(
      this.storage,
      scopedStorageKey(LOCAL_ENVIRONMENT_ID, "favorites.v1"),
    );
    if (Array.isArray(savedLocalFavs)) {
      for (const id of savedLocalFavs) {
        if (typeof id === "string" && id.length > 0) {
          this.localFavoriteIds.add(id as TrackId);
        }
      }
    }
    this.localFavoriteAddedAtMs = readFavoriteTimestampsByKey(
      this.storage,
      scopedStorageKey(LOCAL_ENVIRONMENT_ID, "favoriteTimestamps.v1"),
    );

    const savedShuffleConfig = readStoredShuffleConfig(this.storage);
    const savedRecent = readJson<ReadonlyArray<string>>(this.storage, STORAGE_RECENT) ?? [];
    const savedLyricsPrefs = readStoredLyricsPrefs(this.storage);
    const savedRg = this.storage.getItem(STORAGE_REPLAY_GAIN);
    const replayGainMode: ReplayGainMode =
      savedRg === "album" || savedRg === "off" ? savedRg : "track";
    const cellularLossless = this.storage.getItem(STORAGE_CELLULAR_LOSSLESS) === "1";

    const savedPinRevs = readJson<Record<string, unknown>>(this.storage, STORAGE_PIN_REVISIONS);
    if (savedPinRevs && typeof savedPinRevs === "object") {
      for (const [key, value] of Object.entries(savedPinRevs)) {
        if (typeof value === "string") this.pinRevisions[key] = value;
      }
    }
    const savedPendingFavs = readJson<Record<string, unknown>>(
      this.storage,
      STORAGE_PENDING_FAVORITES,
    );
    if (savedPendingFavs && typeof savedPendingFavs === "object") {
      for (const [key, value] of Object.entries(savedPendingFavs)) {
        if (typeof value === "boolean") this.pendingFavorites[key] = value;
      }
    }
    const savedPendingPlays = readJson<ReadonlyArray<unknown>>(this.storage, STORAGE_PENDING_PLAYS);
    if (Array.isArray(savedPendingPlays)) {
      for (const item of savedPendingPlays) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as { trackId?: unknown }).trackId === "string" &&
          typeof (item as { positionMs?: unknown }).positionMs === "number"
        ) {
          this.pendingPlays.push({
            trackId: (item as { trackId: TrackId }).trackId,
            positionMs: Math.max(0, Math.round((item as { positionMs: number }).positionMs)),
          });
        }
      }
    }

    const pinned = new Set<TrackId>(
      (this.offline?.listPinnedTrackIds() ?? []) as ReadonlyArray<TrackId>,
    );

    const savedFilter = readEnvironmentFilter(this.storage);
    const initialFilter =
      savedFilter === "all" ||
      savedFilter === LOCAL_ENVIRONMENT_ID ||
      this.remoteSessions.has(savedFilter)
        ? savedFilter
        : "all";

    const initialMerged = this.buildMergedSnapshotFields(pinned);
    const savedTracks = initialMerged.tracks;
    this.telemetry = new PlaybackTelemetryEngine({
      storage: this.storage,
      platform: options.platform ?? "mobile",
      favoriteIds: initialMerged.favoriteIds,
      favoriteAddedAtMs: initialMerged.favoriteAddedAtMs,
    });

    const savedPlayback = readJson<{
      readonly queueIds?: ReadonlyArray<string>;
      readonly queueIndex?: number;
      readonly queueSourceLabel?: string;
      readonly shuffle?: boolean;
      readonly repeatMode?: DomainRepeatMode;
      readonly lyricsOffsetMs?: number;
      readonly queueRevision?: number;
      readonly queueMembershipRevision?: number;
    }>(this.storage, STORAGE_PLAYBACK);
    if (
      typeof savedPlayback?.queueRevision === "number" &&
      Number.isFinite(savedPlayback.queueRevision) &&
      savedPlayback.queueRevision > 0
    ) {
      this.queueRevision = Math.round(savedPlayback.queueRevision);
    }
    if (
      typeof savedPlayback?.queueMembershipRevision === "number" &&
      Number.isFinite(savedPlayback.queueMembershipRevision) &&
      savedPlayback.queueMembershipRevision > 0
    ) {
      this.queueMembershipRevision = Math.round(savedPlayback.queueMembershipRevision);
    }

    const trackById = new Map<string, Track>();
    for (const track of savedTracks) trackById.set(track.id, track);
    const restoredQueue: Array<Track> = [];
    if (Array.isArray(savedPlayback?.queueIds)) {
      for (const id of savedPlayback.queueIds) {
        const found = trackById.get(id);
        if (found) restoredQueue.push(found);
      }
    }
    const restoredIndex =
      restoredQueue.length > 0 &&
      typeof savedPlayback?.queueIndex === "number" &&
      savedPlayback.queueIndex >= 0 &&
      savedPlayback.queueIndex < restoredQueue.length
        ? savedPlayback.queueIndex
        : restoredQueue.length > 0
          ? 0
          : -1;
    const restoredRepeat: DomainRepeatMode =
      savedPlayback?.repeatMode === "all" || savedPlayback?.repeatMode === "one"
        ? savedPlayback.repeatMode
        : "off";
    const restoredShuffle = savedPlayback?.shuffle === true;
    const restoredLyricsOffsetMs =
      typeof savedPlayback?.lyricsOffsetMs === "number" &&
      Number.isFinite(savedPlayback.lyricsOffsetMs)
        ? clampLyricsOffsetMs(savedPlayback.lyricsOffsetMs)
        : 0;
    this.unshuffledQueue = restoredQueue;

    const initialAudio = this.audio.getSnapshot();
    const hasLiveNativePlayback =
      typeof initialAudio.activeTrackId === "string" && initialAudio.activeTrackId.length > 0;
    let initialQueue: ReadonlyArray<Track> = restoredQueue;
    let initialIndex = restoredIndex;
    const initialOnDemand: Record<string, OnDemandEntry> = {};
    if (hasLiveNativePlayback && initialAudio.activeTrackId) {
      const liveNativeQueue = this.audio.getLiveQueue?.() ?? [];
      if (liveNativeQueue.length > 0) {
        const rebuilt: Array<Track> = [];
        for (const item of liveNativeQueue) {
          const existing = trackById.get(item.id);
          if (existing) {
            rebuilt.push(existing);
          } else {
            const isOd = isOnDemandTrackId(item.id);
            const fallbackTrack: Track = {
              id: item.id as TrackId,
              title: item.title,
              artist: item.artist,
              album: item.album,
              durationMs: item.durationMs,
              codec: isOd ? "opus" : "flac",
              sizeBytes: 0,
              hasLyrics: true,
              updatedAtMs: Date.now(),
              ...(isOd && item.coverUrl ? { coverHash: item.coverUrl } : {}),
            };
            rebuilt.push(fallbackTrack);
            if (isOd) {
              const ytMatch = /\/api\/discovery\/youtube\/([^/]+)\/stream/u.exec(item.streamUrl);
              const youtubeVideoId = ytMatch?.[1]
                ? decodeURIComponent(ytMatch[1])
                : item.id.startsWith("yt_")
                  ? item.id.slice(3)
                  : undefined;
              initialOnDemand[item.id] = {
                trackId: item.id as TrackId,
                artist: item.artist,
                title: item.title,
                album: item.album,
                durationMs: item.durationMs,
                ...(item.coverUrl ? { artworkUrl: item.coverUrl } : {}),
                ...(youtubeVideoId ? { youtubeVideoId } : {}),
                youtubeCandidates: [],
                streamCodec: "YouTube",
                upgradeStatus: "no_match",
              };
            }
          }
        }
        initialQueue = rebuilt;
        const idxByNative =
          initialAudio.currentIndex >= 0 &&
          initialAudio.currentIndex < rebuilt.length &&
          rebuilt[initialAudio.currentIndex]?.id === initialAudio.activeTrackId
            ? initialAudio.currentIndex
            : rebuilt.findIndex((t) => t.id === initialAudio.activeTrackId);
        initialIndex = idxByNative >= 0 ? idxByNative : 0;
        this.nativeQueueLoaded = true;
      } else {
        const liveIdx = restoredQueue.findIndex((t) => t.id === initialAudio.activeTrackId);
        if (liveIdx >= 0) {
          initialIndex = liveIdx;
          this.nativeQueueLoaded =
            initialAudio.currentIndex < 0 || initialAudio.currentIndex === liveIdx;
        } else {
          const liveTrack = trackById.get(initialAudio.activeTrackId);
          if (liveTrack) {
            initialQueue = [liveTrack];
            initialIndex = 0;
          }
        }
      }
    }
    this.unshuffledQueue = initialQueue;
    const initialCurrentTrack = initialIndex >= 0 ? (initialQueue[initialIndex] ?? null) : null;

    this.state = {
      connected: this.hasAnyRemoteConnection(),
      serverUrl: this.connection?.serverUrl ?? this.defaultServerUrl,
      syncStatus: "idle",
      statusMessage: null,
      tracks: savedTracks,
      stats: initialMerged.stats,
      playlists: initialMerged.playlists,
      favoriteIds: initialMerged.favoriteIds,
      favoriteAddedAtMs: initialMerged.favoriteAddedAtMs,
      recentTrackIds: savedRecent as ReadonlyArray<TrackId>,
      memories: initialMerged.memories,
      pinnedTrackIds: pinned,
      pinningTrackIds: new Set(),
      queue: initialQueue,
      queueIndex: initialIndex,
      queueSourceLabel: savedPlayback?.queueSourceLabel ?? "",
      currentTrack: initialCurrentTrack,
      audio: initialAudio,
      shuffle: restoredShuffle,
      shuffleBypassedTiering: false,
      shuffleConfig: savedShuffleConfig,
      mlSettings: this.telemetry.getSettings(),
      telemetryRevision: this.telemetry.getRevision(),
      repeatMode: restoredRepeat,
      replayGainMode,
      cellularLossless,
      onDemand: initialOnDemand,
      onDemandQuery: "",
      onDemandResults: [],
      onDemandSearching: false,
      lyrics: null,
      lyricsStatus: "idle",
      lyricsOffsetMs: restoredLyricsOffsetMs,
      lyricsPrefs: savedLyricsPrefs,
      searchIndex: initialMerged.searchIndex,
      environments: initialMerged.environments,
      primaryEnvironmentId: this.primaryRemoteEnvId,
      environmentFilter: initialFilter,
      effectiveCapabilities: initialMerged.effectiveCapabilities,
      trackEnvironments: initialMerged.trackEnvironments,
      unavailableTrackIds: initialMerged.unavailableTrackIds,
      localTrackCount: this.localTracks.length,
    };

    this.latestAudioPositionMs = initialAudio.positionMs;
    this.latestAudioAnchorNowMs = Date.now();
    this.clock = new PlaybackClock(() => ({
      isPlaying: this.state.audio.isPlaying,
      appVisible: this.appVisible,
      positionMs: this.getInterpolatedPositionMs(),
      playbackRate: this.playbackRate,
      lyrics: this.state.lyrics,
      lyricsOffsetMs: this.state.lyricsOffsetMs,
    }));

    this.audio.setReplayGainMode(replayGainMode);
    this.audio.setRepeatMode?.(restoredRepeat);
    if (hasLiveNativePlayback) {
      if (initialCurrentTrack) {
        this.maybeLoadLyricsForTrack(initialCurrentTrack);
        if (initialAudio.isPlaying) {
          this.beginTelemetryForTrack(
            initialCurrentTrack,
            "auto_queue",
            initialQueue.length,
            initialIndex,
          );
        }
      }
      if (initialIndex !== restoredIndex) {
        this.persistPlayback();
      }
      if (initialAudio.isPlaying) {
        this.prewarmAdjacentTracks();
      }
    } else if (restoredQueue.length > 0 && restoredIndex >= 0 && this.hasAnyRemoteConnection()) {
      this.audio.setQueue(
        restoredQueue.map((t) => this.toAudioTrackRef(t)),
        restoredIndex,
        0,
        false,
      );
      this.nativeQueueLoaded = true;
      const current = restoredQueue[restoredIndex];
      if (current) this.maybeLoadLyricsForTrack(current);
    }
    this.unsubAudio = this.audio.subscribe((audioSnapshot) => {
      this.handleAudioSnapshot(audioSnapshot);
    });
    this.unsubRemote =
      this.audio.subscribeRemoteCommand?.((command) => {
        if (command === "next") this.next("notification");
        else if (command === "previous") this.previous("notification");
        else if (command === "volumeNext") this.next("volume_key");
        else if (command === "volumePrevious") this.previous("volume_key");
        else if (command === "toggleFavorite" && this.state.currentTrack) {
          void this.toggleFavorite(this.state.currentTrack.id);
        }
      }) ?? null;
  }

  private createRemoteSession(
    config: LinkedEnvironmentConfig,
    isPrimary: boolean,
    opts?: { readonly customName?: boolean; readonly capabilitiesProbed?: boolean },
  ): RemoteEnvSession {
    const catalogKey = isPrimary ? STORAGE_CATALOG : scopedStorageKey(config.id, "catalog.v1");
    const cursorKey = isPrimary ? STORAGE_CURSOR : scopedStorageKey(config.id, "cursor.v1");
    const favoritesKey = isPrimary
      ? STORAGE_FAVORITES
      : scopedStorageKey(config.id, "favorites.v1");

    const savedTracks = parseCachedTracks(
      readJson<ReadonlyArray<unknown>>(this.storage, catalogKey),
    );
    const savedCursor = readJson<number>(this.storage, cursorKey);
    const syncCursor =
      typeof savedCursor === "number" && Number.isInteger(savedCursor) && savedCursor >= 0
        ? savedCursor
        : 0;
    const savedFavs = readJson<ReadonlyArray<string>>(this.storage, favoritesKey) ?? [];
    const savedFavTimestamps = isPrimary
      ? readStoredFavoriteTimestamps(this.storage)
      : readFavoriteTimestampsByKey(
          this.storage,
          scopedStorageKey(config.id, "favoriteTimestamps.v1"),
        );
    const memoriesKey = isPrimary ? STORAGE_MEMORIES : scopedStorageKey(config.id, "memories.v1");
    const savedMemoriesRaw = readJson<ReadonlyArray<unknown>>(this.storage, memoriesKey);
    const savedMemories: Array<MusicMemory> = [];
    if (Array.isArray(savedMemoriesRaw)) {
      for (const item of savedMemoriesRaw) {
        try {
          savedMemories.push(parseMusicMemory(item));
        } catch {
          // Drop corrupted cached memory entry.
        }
      }
      savedMemories.sort((a, b) => b.heardAtMs - a.heardAtMs);
    }

    const normalizedRelay = config.relay ? normalizeRelayConfig(config.relay) : undefined;
    const sessionFetch = normalizedRelay
      ? createRelayGraceFetch(normalizedRelay, this.fetchFn)
      : this.fetchFn;

    const session: RemoteEnvSession = {
      config: normalizedRelay ? { ...config, relay: normalizedRelay } : config,
      fetch: sessionFetch,
      api: new GraceApiClient({
        getConnection: () =>
          session.config.token
            ? { serverUrl: session.config.serverUrl, token: session.config.token }
            : null,
        fetch: (input, init) => session.fetch(input, init),
      }),
      status: config.token ? "connecting" : "auth-required",
      capabilities: config.lastCapabilities ?? defaultRemoteCapabilities(config.id, config.name),
      capabilitiesProbed: opts?.capabilitiesProbed ?? config.lastCapabilities !== undefined,
      customName: opts?.customName ?? false,
      error: null,
      tracks: savedTracks,
      syncCursor,
      playlists: [],
      favoriteIds: new Set(savedFavs as ReadonlyArray<TrackId>),
      favoriteAddedAtMs: savedFavTimestamps,
      memories: savedMemories,
      stats: null,
      ws: null,
      wsConnectPromise: null,
      wsReconnectTimer: undefined,
      wsAttempt: 0,
    };
    return session;
  }

  private hasAnyRemoteConnection(): boolean {
    for (const session of this.remoteSessions.values()) {
      if (session.config.token) return true;
    }
    return false;
  }

  private syncPrimaryConnectionState(): void {
    const primary = this.primaryRemoteEnvId
      ? this.remoteSessions.get(this.primaryRemoteEnvId)
      : undefined;
    if (primary?.config.token) {
      this.connection = {
        serverUrl: primary.config.serverUrl,
        token: primary.config.token,
      };
      this.storage.setItem(STORAGE_CONNECTION, JSON.stringify(this.connection));
    } else {
      this.connection = null;
      this.storage.removeItem(STORAGE_CONNECTION);
    }
  }

  private persistLinkedEnvironments(): void {
    const configs = [...this.remoteSessions.values()].map((s) => s.config);
    if (configs.length === 0) {
      this.storage.removeItem(STORAGE_KEY_LINKED_ENVIRONMENTS);
    } else {
      writeLinkedEnvironments(this.storage, configs);
    }
  }

  private persistSessionCatalogAndCursor(
    envId: EnvironmentId,
    session: RemoteEnvSession,
    catalogChanged = true,
  ): void {
    const isPrimary = envId === this.primaryRemoteEnvId;
    const cursorKey = isPrimary ? STORAGE_CURSOR : scopedStorageKey(envId, "cursor.v1");
    this.storage.setItem(cursorKey, String(session.syncCursor));
    if (catalogChanged) {
      const catalogKey = isPrimary ? STORAGE_CATALOG : scopedStorageKey(envId, "catalog.v1");
      this.storage.setItem(catalogKey, JSON.stringify(session.tracks));
    }
  }

  private persistSessionMemories(envId: EnvironmentId, session: RemoteEnvSession): void {
    const isPrimary = envId === this.primaryRemoteEnvId;
    const memoriesKey = isPrimary ? STORAGE_MEMORIES : scopedStorageKey(envId, "memories.v1");
    this.storage.setItem(memoriesKey, JSON.stringify(session.memories));
  }

  private persistSessionFavorites(envId: EnvironmentId, session: RemoteEnvSession): void {
    const isPrimary = envId === this.primaryRemoteEnvId;
    const favoritesKey = isPrimary ? STORAGE_FAVORITES : scopedStorageKey(envId, "favorites.v1");
    this.storage.setItem(favoritesKey, JSON.stringify([...session.favoriteIds]));
    if (isPrimary) {
      writeStoredFavoriteTimestamps(this.storage, session.favoriteAddedAtMs);
    } else {
      writeFavoriteTimestampsByKey(
        this.storage,
        scopedStorageKey(envId, "favoriteTimestamps.v1"),
        session.favoriteAddedAtMs,
      );
    }
  }

  private computeAggregateSyncStatus(): GraceClientSnapshot["syncStatus"] {
    if (this.syncingEnvIds.size > 0) return "syncing";
    for (const session of this.remoteSessions.values()) {
      if (session.ws !== null) return "live";
    }
    if (this.remoteSessions.size === 0) return "idle";
    let allUnavailable = true;
    for (const session of this.remoteSessions.values()) {
      if (session.status === "error") return "error";
      if (session.status !== "offline" && session.status !== "auth-required") {
        allUnavailable = false;
      }
    }
    return allUnavailable ? "offline" : "idle";
  }

  private computeAggregateStats(): LibraryStats | null {
    const primary = this.primaryRemoteEnvId
      ? this.remoteSessions.get(this.primaryRemoteEnvId)
      : undefined;
    const withStats = [...this.remoteSessions.values()].filter((s) => s.stats !== null);
    if (withStats.length === 0) return null;
    if (withStats.length === 1) return withStats[0]!.stats;
    let trackCount = 0;
    let albumCount = 0;
    let artistCount = 0;
    let memoryCount = 0;
    for (const session of withStats) {
      const s = session.stats!;
      trackCount += s.trackCount;
      albumCount += s.albumCount;
      artistCount += s.artistCount;
      memoryCount += s.memoryCount;
    }
    const syncCursor = primary?.stats?.syncCursor ?? withStats[0]!.stats!.syncCursor;
    return { trackCount, albumCount, artistCount, memoryCount, syncCursor };
  }

  private buildMergedSnapshotFields(pinnedTrackIds: ReadonlySet<TrackId>): {
    readonly tracks: ReadonlyArray<Track>;
    readonly searchIndex: ReadonlyMap<TrackId, string>;
    readonly playlists: readonly LibraryPlaylist[];
    readonly favoriteIds: ReadonlySet<TrackId>;
    readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
    readonly memories: ReadonlyArray<MusicMemory>;
    readonly environments: ReadonlyArray<EnvironmentSummary>;
    readonly effectiveCapabilities: EnvironmentFeatures;
    readonly trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>;
    readonly unavailableTrackIds: ReadonlySet<TrackId>;
    readonly stats: LibraryStats | null;
  } {
    const currentSig: Array<readonly [EnvironmentId, ReadonlyArray<Track>]> = [];
    for (const session of this.remoteSessions.values()) {
      currentSig.push([session.config.id, session.tracks]);
    }

    const prevCache = this.cachedTrackIndexKey;
    const canReuseTrackTable =
      prevCache !== null &&
      prevCache.localTracks === this.localTracks &&
      prevCache.primaryRemoteEnvId === this.primaryRemoteEnvId &&
      prevCache.sessionSig.length === currentSig.length &&
      prevCache.sessionSig.every(
        (entry, idx) => entry[0] === currentSig[idx]![0] && entry[1] === currentSig[idx]![1],
      );

    let sortedTracks: ReadonlyArray<Track>;
    let searchIndex: ReadonlyMap<TrackId, string>;
    let baseTrackOrigins: ReadonlyMap<TrackId, TrackOrigin>;
    let trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>;
    let localDuplicateMap: ReadonlyMap<TrackId, TrackId>;

    if (canReuseTrackTable) {
      sortedTracks = prevCache.sortedTracks;
      searchIndex = prevCache.searchIndex;
      baseTrackOrigins = prevCache.trackOrigins;
      trackEnvironments = prevCache.trackEnvironments;
      localDuplicateMap = prevCache.localDuplicateMap;
    } else {
      const trackSlices: Array<EnvironmentLibrarySlice> = [
        {
          environmentId: LOCAL_ENVIRONMENT_ID,
          status: "local",
          tracks: this.localTracks,
        },
      ];
      for (const session of this.remoteSessions.values()) {
        trackSlices.push({
          environmentId: session.config.id,
          status: "connected",
          tracks: session.tracks,
        });
      }
      const mergedTracks = mergeEnvironmentLibraries(trackSlices, {
        primaryRemoteEnvId: this.primaryRemoteEnvId,
        pinnedTrackIds: EMPTY_TRACK_ID_SET,
      });
      sortedTracks = [...mergedTracks.tracks].sort(compareTrackTitles);
      const tracksById = new Map<TrackId, Track>();
      for (let i = 0; i < sortedTracks.length; i += 1) {
        const t = sortedTracks[i]!;
        tracksById.set(t.id, t);
      }
      searchIndex = indexTracks(sortedTracks, prevCache?.searchIndex, prevCache?.tracksById);
      baseTrackOrigins = mergedTracks.trackOrigins;
      trackEnvironments = mergedTracks.trackEnvironments;
      localDuplicateMap = mergedTracks.localDuplicateMap;
      this.cachedTrackIndexKey = {
        localTracks: this.localTracks,
        primaryRemoteEnvId: this.primaryRemoteEnvId,
        sessionSig: currentSig,
        sortedTracks,
        tracksById,
        searchIndex,
        trackOrigins: baseTrackOrigins,
        trackEnvironments,
        localDuplicateMap,
      };
    }

    let unavailableTrackIds: ReadonlySet<TrackId> = EMPTY_TRACK_ID_SET;
    let hasAnyUnavailableEnv = false;
    for (const session of this.remoteSessions.values()) {
      if (isRemoteEnvUnavailable(session.status)) {
        hasAnyUnavailableEnv = true;
        break;
      }
    }
    if (hasAnyUnavailableEnv) {
      const nextUnavailable = new Set<TrackId>();
      for (const session of this.remoteSessions.values()) {
        if (!isRemoteEnvUnavailable(session.status)) continue;
        const envId = session.config.id;
        for (let i = 0; i < session.tracks.length; i += 1) {
          const scopedId = scopedTrackIdForEnvironment(
            envId,
            session.tracks[i]!.id,
            this.primaryRemoteEnvId,
          );
          if (!pinnedTrackIds.has(scopedId) && !localDuplicateMap.has(scopedId)) {
            nextUnavailable.add(scopedId);
          }
        }
      }
      unavailableTrackIds = nextUnavailable;
    }

    const mergedFavs = new Set<TrackId>();
    const favoriteAddedAtMs = new Map<TrackId, number>();
    const memories: Array<MusicMemory> = [];

    for (const rawFavId of this.localFavoriteIds) {
      mergedFavs.add(
        scopedTrackIdForEnvironment(LOCAL_ENVIRONMENT_ID, rawFavId, this.primaryRemoteEnvId),
      );
    }
    for (const [rawFavId, ts] of this.localFavoriteAddedAtMs) {
      if (ts <= 0) continue;
      const scopedId = scopedTrackIdForEnvironment(
        LOCAL_ENVIRONMENT_ID,
        rawFavId,
        this.primaryRemoteEnvId,
      );
      const prev = favoriteAddedAtMs.get(scopedId) ?? 0;
      if (ts > prev) favoriteAddedAtMs.set(scopedId, ts);
    }

    for (const session of this.remoteSessions.values()) {
      const envId = session.config.id;
      for (const rawFavId of session.favoriteIds) {
        mergedFavs.add(scopedTrackIdForEnvironment(envId, rawFavId, this.primaryRemoteEnvId));
      }
      for (const [rawFavId, ts] of session.favoriteAddedAtMs) {
        if (ts <= 0) continue;
        const scopedId = scopedTrackIdForEnvironment(envId, rawFavId, this.primaryRemoteEnvId);
        const prev = favoriteAddedAtMs.get(scopedId) ?? 0;
        if (ts > prev) favoriteAddedAtMs.set(scopedId, ts);
      }
      for (const memory of session.memories) {
        if (memory.trackId !== undefined) {
          const scopedMemTrackId = scopedTrackIdForEnvironment(
            envId,
            memory.trackId,
            this.primaryRemoteEnvId,
          );
          memories.push(
            scopedMemTrackId === memory.trackId ? memory : { ...memory, trackId: scopedMemTrackId },
          );
        } else {
          memories.push(memory);
        }
      }
    }

    for (const [trackId, shouldFav] of Object.entries(this.pendingFavorites)) {
      if (shouldFav) mergedFavs.add(trackId as TrackId);
      else mergedFavs.delete(trackId as TrackId);
    }

    if (this.onDemandOrigins.size > 0) {
      const combinedOrigins = new Map(baseTrackOrigins);
      for (const [odId, envId] of this.onDemandOrigins) {
        if (!combinedOrigins.has(odId)) {
          combinedOrigins.set(odId, {
            environmentId: envId,
            rawTrackId: odId,
            scopedTrackId: odId,
          });
        }
      }
      this.trackOrigins = combinedOrigins;
    } else {
      this.trackOrigins = baseTrackOrigins;
    }
    this.localDuplicateMap = localDuplicateMap;

    const environments: Array<EnvironmentSummary> = [
      {
        id: LOCAL_ENVIRONMENT_ID,
        name: "Local",
        kind: "local",
        isRelayed: false,
        status: "local",
        capabilities: LOCAL_ENVIRONMENT_CAPABILITIES,
        trackCount: this.localTracks.length,
        isPrimary: false,
        error: null,
      },
    ];
    const activeCaps: Array<EnvironmentCapabilities> = [LOCAL_ENVIRONMENT_CAPABILITIES];
    for (const session of this.remoteSessions.values()) {
      const summary: EnvironmentSummary = {
        id: session.config.id,
        name: session.config.name,
        kind: session.capabilities.kind,
        serverUrl: session.config.serverUrl,
        isRelayed: Boolean(session.config.relay),
        ...(session.config.relay ? { relayUrl: session.config.relay.relayUrl } : {}),
        status: session.status,
        capabilities: session.capabilities,
        trackCount: session.tracks.length,
        isPrimary: session.config.id === this.primaryRemoteEnvId,
        error: session.error,
      };
      environments.push(summary);
      if (session.status === "connected") {
        activeCaps.push(session.capabilities);
      }
    }

    return {
      tracks: sortedTracks,
      searchIndex,
      playlists: [...this.remoteSessions.values()].flatMap((session) =>
        session.playlists.map((list) => ({
          ...list,
          trackIds: list.trackIds.map((id) =>
            scopedTrackIdForEnvironment(session.config.id, id, this.primaryRemoteEnvId),
          ),
        })),
      ),
      favoriteIds: mergedFavs,
      favoriteAddedAtMs,
      memories,
      environments,
      effectiveCapabilities: mergeEnvironmentCapabilities(activeCaps),
      trackEnvironments,
      unavailableTrackIds,
      stats: this.computeAggregateStats(),
    };
  }

  private emitMergedState(extra?: Partial<GraceClientSnapshot>): void {
    const merged = this.buildMergedSnapshotFields(this.state.pinnedTrackIds);
    this.emit({
      connected: this.hasAnyRemoteConnection(),
      serverUrl: this.connection?.serverUrl ?? this.defaultServerUrl,
      primaryEnvironmentId: this.primaryRemoteEnvId,
      localTrackCount: this.localTracks.length,
      syncStatus: this.computeAggregateSyncStatus(),
      ...merged,
      ...extra,
    });
  }

  private allocateProvisionalEnvId(): EnvironmentId {
    if (!this.remoteSessions.has(PROVISIONAL_PRIMARY_ENV_ID)) {
      return PROVISIONAL_PRIMARY_ENV_ID;
    }
    let idx = 2;
    while (this.remoteSessions.has(`${PROVISIONAL_ENV_PREFIX}${idx}`)) {
      idx += 1;
    }
    return `${PROVISIONAL_ENV_PREFIX}${idx}`;
  }

  private upgradeEnvironmentId(
    oldId: EnvironmentId,
    realId: EnvironmentId,
    realName: string,
    caps: EnvironmentCapabilities,
  ): EnvironmentId {
    if (oldId === realId) return oldId;
    const session = this.remoteSessions.get(oldId);
    if (!session) return oldId;
    if (this.remoteSessions.has(realId)) {
      // Another session already owns realId; keep oldId distinct to avoid overwriting.
      session.config = { ...session.config, lastCapabilities: caps };
      this.persistLinkedEnvironments();
      return oldId;
    }

    const wasPrimary = this.primaryRemoteEnvId === oldId;
    const nextName = session.customName ? session.config.name : realName || session.config.name;
    session.config = {
      ...session.config,
      id: realId,
      name: nextName,
      lastCapabilities: caps,
    };

    const nextSessions = new Map<EnvironmentId, RemoteEnvSession>();
    for (const [id, entry] of this.remoteSessions) {
      if (id === oldId) {
        nextSessions.set(realId, session);
      } else {
        nextSessions.set(id, entry);
      }
    }
    this.remoteSessions = nextSessions;

    if (wasPrimary) {
      this.primaryRemoteEnvId = realId;
    } else {
      for (const suffix of ["catalog.v1", "cursor.v1", "favorites.v1", "favoriteTimestamps.v1"]) {
        const oldKey = scopedStorageKey(oldId, suffix);
        const val = this.storage.getItem(oldKey);
        if (val !== null) {
          this.storage.setItem(scopedStorageKey(realId, suffix), val);
          this.storage.removeItem(oldKey);
        }
      }
    }

    for (const [odId, envId] of this.onDemandOrigins) {
      if (envId === oldId) this.onDemandOrigins.set(odId, realId);
    }

    if (this.syncingEnvIds.has(oldId)) {
      this.syncingEnvIds.delete(oldId);
      this.syncingEnvIds.add(realId);
    }

    if (this.state.environmentFilter === oldId) {
      writeEnvironmentFilter(this.storage, realId);
      this.state = { ...this.state, environmentFilter: realId };
    }

    this.persistLinkedEnvironments();
    this.syncPrimaryConnectionState();
    return realId;
  }

  getSnapshot = (): GraceClientSnapshot => this.state;

  getLinkedEnvironments(): ReadonlyArray<LinkedEnvironmentConfig> {
    return [...this.remoteSessions.values()].map((session) => session.config);
  }

  getClockSnapshot = (): PlaybackClockSnapshot => this.clock.getClockSnapshot();

  isAppVisible = (): boolean => this.appVisible;

  setPlaybackRate(rate: number): void {
    const clean = Number.isFinite(rate) ? Math.max(0.25, Math.min(4, rate)) : 1;
    if (clean === this.playbackRate) return;
    this.latestAudioPositionMs = this.getInterpolatedPositionMs();
    this.latestAudioAnchorNowMs = Date.now();
    this.playbackRate = clean;
    this.clock.refresh();
  }

  setAppVisible(visible: boolean): void {
    if (this.appVisible === visible || this.disposed) return;
    this.appVisible = visible;
    clearTimeout(this.liveHiddenTimer);
    this.liveHiddenTimer = undefined;

    if (!visible) {
      // Halt PlaybackClock wakeups immediately and stop any background WS reconnect timers.
      this.clock.refresh();
      for (const session of this.remoteSessions.values()) {
        clearTimeout(session.wsReconnectTimer);
        session.wsReconnectTimer = undefined;
      }
      if (this.hasAnyRemoteConnection()) {
        const teardown = () => {
          this.liveHiddenTimer = undefined;
          if (this.appVisible || this.disposed) return;
          let hadLive = false;
          for (const session of this.remoteSessions.values()) {
            if (session.ws !== null || session.wsReconnectTimer !== undefined) {
              hadLive = true;
            }
          }
          if (hadLive) {
            this.disconnectedForBackground = true;
            this.disconnectLive();
          }
        };
        if (this.liveHiddenGraceMs <= 0) {
          teardown();
        } else {
          this.liveHiddenTimer = setTimeout(teardown, this.liveHiddenGraceMs);
        }
      }
      return;
    }

    // Returning to foreground: snap anchor to live audio snapshot, resume clock, reconnect LiveSync,
    // and load any lyrics that were deferred while backgrounded.
    const liveAudio = this.audio.getSnapshot();
    this.latestAudioPositionMs = liveAudio.positionMs;
    this.latestAudioAnchorNowMs = Date.now();
    this.clock.refresh();

    if (this.hasAnyRemoteConnection()) {
      const shouldCatchUpSync = this.disconnectedForBackground;
      this.disconnectedForBackground = false;
      for (const [envId, session] of this.remoteSessions) {
        if (!session.ws && session.config.token && this.createWebSocket) {
          void this.connectLiveForEnvironment(envId);
        }
      }
      if (shouldCatchUpSync) {
        void this.syncAll();
      }
    }

    if (this.lyricsVisible && this.state.currentTrack) {
      this.maybeLoadLyricsForTrack(this.state.currentTrack);
    }
  }

  setLyricsVisible(visible: boolean): void {
    if (this.lyricsVisible === visible) return;
    this.lyricsVisible = visible;
    if (visible && this.appVisible && this.state.currentTrack) {
      this.maybeLoadLyricsForTrack(this.state.currentTrack);
    }
  }

  private getInterpolatedPositionMs(): number {
    const base = Math.max(0, this.latestAudioPositionMs);
    if (!this.state.audio.isPlaying || this.state.audio.isBuffering) {
      return base;
    }
    const elapsedMs = Math.max(0, Date.now() - this.latestAudioAnchorNowMs);
    const interpolated = base + elapsedMs * this.playbackRate;
    const durationMs =
      this.state.audio.durationMs > 0
        ? this.state.audio.durationMs
        : (this.state.currentTrack?.durationMs ?? 0);
    return durationMs > 0 ? Math.min(durationMs, interpolated) : interpolated;
  }

  private maybeLoadLyricsForTrack(track: Track): void {
    if (this.loadedLyricsTrackId === track.id && this.state.lyricsStatus !== "idle") {
      return;
    }
    if (!this.appVisible || !this.lyricsVisible) {
      if (this.loadedLyricsTrackId !== track.id) {
        this.loadedLyricsTrackId = null;
        if (this.state.lyrics !== null || this.state.lyricsStatus !== "idle") {
          this.emit({ lyrics: null, lyricsStatus: "idle" });
        }
      }
      return;
    }
    void this.loadLyricsForTrack(track);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  dispose(): void {
    this.disposed = true;
    this.clock.dispose();
    this.unsubAudio?.();
    this.unsubRemote?.();
    clearTimeout(this.liveHiddenTimer);
    this.liveHiddenTimer = undefined;
    this.disconnectLive();
    clearTimeout(this.pushQueueTimer);
    this.pushQueueTimer = undefined;
    clearTimeout(this.pushQueueStateTimer);
    this.pushQueueStateTimer = undefined;
    clearTimeout(this.telemetryFlushTimer);
    this.telemetryFlushTimer = undefined;
    for (const timer of this.upgradeTimers.values()) clearInterval(timer);
    this.upgradeTimers.clear();
  }

  private emit(patch: Partial<GraceClientSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
    this.clock.refresh();
  }

  private handleAudioSnapshot(snapshot: GraceAudioSnapshot): void {
    this.latestAudioPositionMs = snapshot.positionMs;
    this.latestAudioAnchorNowMs = Date.now();
    this.telemetry.updatePosition(snapshot.positionMs);
    const prevAudio = this.state.audio;
    const prevTrackId = this.state.currentTrack?.id ?? null;
    let nextIndex = this.state.queueIndex;
    let nextTrack = this.state.currentTrack;
    const hadPendingGuard = this.pendingTrackGuard !== null;

    if (this.pendingTrackGuard) {
      if (
        snapshot.activeTrackId === this.pendingTrackGuard.trackId ||
        (snapshot.activeTrackId !== null &&
          this.pendingTrackGuard.previousTrackId !== null &&
          snapshot.activeTrackId !== this.pendingTrackGuard.previousTrackId)
      ) {
        this.pendingTrackGuard = null;
      } else if (Date.now() < this.pendingTrackGuard.untilMs) {
        const guarded: GraceAudioSnapshot = {
          ...snapshot,
          activeTrackId: this.pendingTrackGuard.trackId,
          currentIndex: this.state.queueIndex,
        };
        const guardedDiscreteChanged =
          guarded.isPlaying !== prevAudio.isPlaying ||
          guarded.isBuffering !== prevAudio.isBuffering ||
          guarded.durationMs !== prevAudio.durationMs ||
          guarded.currentIndex !== prevAudio.currentIndex ||
          guarded.activeTrackId !== prevAudio.activeTrackId ||
          guarded.error !== prevAudio.error ||
          (!guarded.isPlaying && guarded.positionMs !== prevAudio.positionMs);
        if (guardedDiscreteChanged) {
          this.emit({ audio: guarded });
        } else {
          this.clock.refresh();
        }
        return;
      } else {
        this.pendingTrackGuard = null;
      }
    }

    if (snapshot.activeTrackId && snapshot.activeTrackId !== prevTrackId) {
      const idx = this.state.queue.findIndex((t) => t.id === snapshot.activeTrackId);
      if (idx >= 0) {
        nextIndex = idx;
        nextTrack = this.state.queue[idx] ?? null;
      }
    } else if (
      snapshot.currentIndex >= 0 &&
      snapshot.currentIndex < this.state.queue.length &&
      snapshot.currentIndex !== this.state.queueIndex
    ) {
      nextIndex = snapshot.currentIndex;
      nextTrack = this.state.queue[snapshot.currentIndex] ?? null;
    }

    const trackChanged = (nextTrack?.id ?? null) !== prevTrackId;
    const playingChanged = snapshot.isPlaying !== prevAudio.isPlaying;
    const discreteAudioChanged =
      hadPendingGuard ||
      trackChanged ||
      nextIndex !== this.state.queueIndex ||
      playingChanged ||
      snapshot.isBuffering !== prevAudio.isBuffering ||
      snapshot.durationMs !== prevAudio.durationMs ||
      snapshot.currentIndex !== prevAudio.currentIndex ||
      snapshot.activeTrackId !== prevAudio.activeTrackId ||
      snapshot.error !== prevAudio.error ||
      (!snapshot.isPlaying && snapshot.positionMs !== prevAudio.positionMs);
    if (discreteAudioChanged) {
      this.emit({
        audio: snapshot,
        queueIndex: nextIndex,
        currentTrack: nextTrack,
      });
    } else {
      this.clock.refresh();
    }

    if (trackChanged && nextTrack) {
      if (prevTrackId && this.telemetry.getActiveTrackId() === prevTrackId) {
        const source = this.pendingSkipSource ?? "auto";
        this.finishActiveTelemetry(source, undefined, prevAudio.positionMs);
      }
      this.pendingSkipSource = null;
      if (this.telemetry.getActiveTrackId() !== nextTrack.id) {
        const autoTrigger: PlaybackTrigger =
          this.state.repeatMode === "one"
            ? "auto_repeat"
            : this.state.shuffle
              ? this.state.shuffleBypassedTiering || this.state.shuffleConfig.mode !== "tiered"
                ? "auto_shuffle"
                : "auto_tiered_shuffle"
              : "auto_queue";
        const autoSkip = this.telemetry.evaluateAutoSkip(nextTrack, autoTrigger, {
          queueLength: this.state.queue.length,
          favoriteIds: this.state.favoriteIds,
          favoriteAddedAtMs: this.state.favoriteAddedAtMs,
        });
        const hasAnotherTrack = nextIndex + 1 < this.state.queue.length;
        if (autoSkip.shouldAutoSkip && hasAnotherTrack) {
          this.beginTelemetryForTrack(nextTrack, autoTrigger, this.state.queue.length, nextIndex);
          this.finishActiveTelemetry("auto", "skipped", 0);
          this.pendingSkipSource = "auto";
          this.audio.next();
          return;
        }
        this.beginTelemetryForTrack(nextTrack, autoTrigger, this.state.queue.length, nextIndex);
      }
      this.persistPlayback();
      this.maybeLoadLyricsForTrack(nextTrack);
      if (snapshot.isPlaying) {
        this.prewarmAdjacentTracks();
      }
      this.schedulePushQueueState();
    } else if (playingChanged) {
      if (snapshot.isPlaying && nextTrack && this.telemetry.getActiveTrackId() !== nextTrack.id) {
        this.beginTelemetryForTrack(
          nextTrack,
          "manual_pick",
          this.state.queue.length,
          this.state.queueIndex,
        );
      }
      if (snapshot.isPlaying) {
        this.prewarmAdjacentTracks();
      }
      this.schedulePushQueueState();
    }
    if (
      snapshot.isPlaying &&
      nextTrack &&
      !isOnDemandTrackId(nextTrack.id) &&
      snapshot.positionMs >= 5_000 &&
      this.lastRecordedTrackId !== nextTrack.id
    ) {
      this.lastRecordedTrackId = nextTrack.id;
      void this.recordPlayWithReplay(nextTrack.id, snapshot.positionMs);
    }
  }

  clearStatusMessage(): void {
    if (this.state.statusMessage !== null) {
      this.emit({ statusMessage: null });
    }
  }

  private persistPlayback(): void {
    this.storage.setItem(
      STORAGE_PLAYBACK,
      JSON.stringify({
        queueIds: this.state.queue
          .filter((t) => !isOnDemandTrackId(t.id))
          .slice(0, 200)
          .map((t) => t.id),
        queueIndex: this.state.queueIndex,
        queueSourceLabel: this.state.queueSourceLabel,
        shuffle: this.state.shuffle,
        repeatMode: this.state.repeatMode,
        lyricsOffsetMs: this.state.lyricsOffsetMs,
        queueRevision: this.queueRevision,
        queueMembershipRevision: this.queueMembershipRevision,
      }),
    );
  }

  setLocalTracks(
    tracks: ReadonlyArray<Track>,
    localUriResolver?: (trackId: TrackId) => string | null,
  ): void {
    this.localTracks = tracks;
    if (localUriResolver !== undefined) {
      this.localTrackUriResolver = localUriResolver;
    }
    this.emitMergedState();
  }

  setLocalCoverResolver(resolver: (trackId: TrackId) => string | null): void {
    this.localCoverUriResolver = resolver;
  }

  getTrackOrigin(trackId: TrackId): TrackOrigin {
    return resolveTrackOrigin(trackId, this.trackOrigins, this.primaryRemoteEnvId);
  }

  getApiForTrack(trackId: TrackId): GraceApiClient | null {
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) return null;
    return this.remoteSessions.get(origin.environmentId)?.api ?? null;
  }

  getApiForCapability(feature: keyof EnvironmentFeatures): GraceApiClient | null {
    const selected = selectEnvironmentForCapability(this.state.environments, feature);
    if (selected) {
      return this.remoteSessions.get(selected.id)?.api ?? null;
    }
    // Fall back to primary or first unprobed remote session when capabilities have not been probed yet.
    if (this.primaryRemoteEnvId) {
      const primary = this.remoteSessions.get(this.primaryRemoteEnvId);
      if (
        primary &&
        primary.config.token &&
        !primary.capabilitiesProbed &&
        primary.status !== "offline" &&
        primary.status !== "auth-required" &&
        primary.status !== "error"
      ) {
        return primary.api;
      }
    }
    for (const session of this.remoteSessions.values()) {
      if (
        session.config.token &&
        !session.capabilitiesProbed &&
        session.status !== "offline" &&
        session.status !== "auth-required" &&
        session.status !== "error"
      ) {
        return session.api;
      }
    }
    return null;
  }

  private getCapabilitySessionAndApi(
    feature: keyof EnvironmentFeatures,
  ): { readonly envId: EnvironmentId; readonly api: GraceApiClient } | null {
    const selected = selectEnvironmentForCapability(this.state.environments, feature);
    if (selected) {
      const session = this.remoteSessions.get(selected.id);
      if (session) return { envId: selected.id, api: session.api };
    }
    if (this.primaryRemoteEnvId) {
      const primary = this.remoteSessions.get(this.primaryRemoteEnvId);
      if (
        primary &&
        primary.config.token &&
        !primary.capabilitiesProbed &&
        primary.status !== "offline" &&
        primary.status !== "auth-required" &&
        primary.status !== "error"
      ) {
        return { envId: this.primaryRemoteEnvId, api: primary.api };
      }
    }
    for (const session of this.remoteSessions.values()) {
      if (
        session.config.token &&
        !session.capabilitiesProbed &&
        session.status !== "offline" &&
        session.status !== "auth-required" &&
        session.status !== "error"
      ) {
        return { envId: session.config.id, api: session.api };
      }
    }
    return null;
  }

  async probeServer(serverUrl: string, relay?: RelayConfig): Promise<ServerProbeResult> {
    const normalizedRelay = relay !== undefined ? normalizeRelayConfig(relay) : undefined;
    const rawClean = normalizeGraceServerUrl(serverUrl);
    const cleanUrl =
      rawClean.length > 0
        ? rawClean
        : normalizedRelay
          ? buildRelayVirtualServerUrl(normalizedRelay.nodeId)
          : "";
    const fallbackName = displayNameForServerUrl(cleanUrl);
    const fallbackId = PROVISIONAL_PRIMARY_ENV_ID;
    if (relay !== undefined && !normalizedRelay) {
      return {
        serverUrl: cleanUrl,
        name: fallbackName,
        capabilities: defaultRemoteCapabilities(fallbackId, fallbackName),
        reachable: false,
      };
    }
    const fetchToUse = normalizedRelay
      ? createRelayGraceFetch(normalizedRelay, this.fetchFn)
      : this.fetchFn;
    try {
      const res = await fetchToUse(`${cleanUrl}/api/capabilities`);
      const reachable = res.ok || res.status === 401 || res.status === 403 || res.status === 404;
      if (res.ok) {
        try {
          const raw = await res.json();
          const caps = parseEnvironmentCapabilities(raw);
          return {
            serverUrl: cleanUrl,
            name: caps.name,
            environmentId: caps.environmentId,
            capabilities: caps,
            reachable: true,
          };
        } catch {
          // Server returned non-standard capabilities payload; treat as legacy server.
        }
      }
      return {
        serverUrl: cleanUrl,
        name: fallbackName,
        capabilities: defaultRemoteCapabilities(fallbackId, fallbackName),
        reachable,
      };
    } catch {
      return {
        serverUrl: cleanUrl,
        name: fallbackName,
        capabilities: defaultRemoteCapabilities(fallbackId, fallbackName),
        reachable: false,
      };
    }
  }

  async addEnvironment(
    serverUrl: string,
    token: string,
    opts?: {
      readonly name?: string;
      readonly environmentId?: EnvironmentId;
      readonly capabilities?: EnvironmentCapabilities;
      readonly relay?: RelayConfig;
    },
  ): Promise<EnvironmentSummary> {
    const normalizedRelay =
      opts?.relay !== undefined ? normalizeRelayConfig(opts.relay) : undefined;
    if (opts?.relay !== undefined && !normalizedRelay) {
      throw new Error("Invalid relay configuration.");
    }
    const rawClean = normalizeGraceServerUrl(serverUrl);
    const cleanUrl =
      rawClean.length > 0
        ? rawClean
        : normalizedRelay
          ? buildRelayVirtualServerUrl(normalizedRelay.nodeId)
          : "";
    const cleanToken = token.trim();
    if (!cleanUrl || !cleanToken) {
      throw new Error("Enter both server URL and API token.");
    }

    let existingSession: RemoteEnvSession | undefined;
    for (const session of this.remoteSessions.values()) {
      if (
        normalizeGraceServerUrl(session.config.serverUrl) === cleanUrl ||
        (opts?.environmentId !== undefined && session.config.id === opts.environmentId) ||
        (normalizedRelay !== undefined &&
          session.config.relay?.relayUrl === normalizedRelay.relayUrl &&
          session.config.relay?.nodeId === normalizedRelay.nodeId)
      ) {
        existingSession = session;
        break;
      }
    }

    let envId: EnvironmentId;
    if (existingSession) {
      envId = existingSession.config.id;
      const nextCaps = opts?.capabilities ?? existingSession.capabilities;
      const nextRelay =
        normalizedRelay ??
        (cleanUrl === normalizeGraceServerUrl(existingSession.config.serverUrl)
          ? existingSession.config.relay
          : undefined);
      const { relay: _prevRelay, ...baseExisting } = existingSession.config;
      existingSession.config = {
        ...baseExisting,
        serverUrl: cleanUrl,
        token: cleanToken,
        name: opts?.name ?? existingSession.config.name,
        ...(nextRelay ? { relay: nextRelay } : {}),
        ...(opts?.capabilities ? { lastCapabilities: opts.capabilities } : {}),
      };
      existingSession.fetch = nextRelay
        ? createRelayGraceFetch(nextRelay, this.fetchFn)
        : this.fetchFn;
      existingSession.capabilities = nextCaps;
      if (opts?.capabilities) existingSession.capabilitiesProbed = true;
      if (opts?.name) existingSession.customName = true;
      existingSession.status = "connecting";
      existingSession.error = null;
    } else {
      let probe: ServerProbeResult | null = null;
      if (!opts?.environmentId && !opts?.capabilities) {
        probe = await this.probeServer(cleanUrl, normalizedRelay).catch(() => null);
      }
      envId =
        opts?.environmentId ??
        opts?.capabilities?.environmentId ??
        probe?.environmentId ??
        this.allocateProvisionalEnvId();
      const name =
        opts?.name ?? opts?.capabilities?.name ?? probe?.name ?? displayNameForServerUrl(cleanUrl);
      const capabilities =
        opts?.capabilities ?? probe?.capabilities ?? defaultRemoteCapabilities(envId, name);
      const config: LinkedEnvironmentConfig = {
        id: envId,
        name,
        serverUrl: cleanUrl,
        authKind: "bearer",
        token: cleanToken,
        ...(normalizedRelay ? { relay: normalizedRelay } : {}),
        ...(opts?.capabilities || probe?.environmentId ? { lastCapabilities: capabilities } : {}),
        addedAtMs: Date.now(),
      };
      if (this.primaryRemoteEnvId === null) {
        this.primaryRemoteEnvId = envId;
      }
      const session = this.createRemoteSession(config, envId === this.primaryRemoteEnvId, {
        customName: Boolean(opts?.name),
        capabilitiesProbed: Boolean(opts?.capabilities || probe?.environmentId),
      });
      session.capabilities = capabilities;
      this.remoteSessions.set(envId, session);
    }

    this.syncPrimaryConnectionState();
    this.persistLinkedEnvironments();
    this.emitMergedState({ statusMessage: null });

    await this.syncEnvironment(envId);

    const resolvedSession =
      this.remoteSessions.get(envId) ??
      [...this.remoteSessions.values()].find(
        (s) => normalizeGraceServerUrl(s.config.serverUrl) === cleanUrl,
      );
    const resolvedId = resolvedSession?.config.id ?? envId;
    if (this.createWebSocket && !this.disposed) {
      void this.connectLiveForEnvironment(resolvedId);
    }
    const summary = this.state.environments.find((e) => e.id === resolvedId);
    if (summary) return summary;
    return {
      id: resolvedId,
      name: resolvedSession?.config.name ?? displayNameForServerUrl(cleanUrl),
      kind: resolvedSession?.capabilities.kind ?? "remote",
      serverUrl: cleanUrl,
      isRelayed: Boolean(resolvedSession?.config.relay),
      ...(resolvedSession?.config.relay ? { relayUrl: resolvedSession.config.relay.relayUrl } : {}),
      status: resolvedSession?.status ?? "connecting",
      capabilities:
        resolvedSession?.capabilities ??
        defaultRemoteCapabilities(resolvedId, displayNameForServerUrl(cleanUrl)),
      trackCount: resolvedSession?.tracks.length ?? 0,
      isPrimary: resolvedId === this.primaryRemoteEnvId,
      error: resolvedSession?.error ?? null,
    };
  }

  async addEnvironmentWithPairCode(
    serverUrl: string,
    code: string,
    label?: string,
    relay?: RelayConfig,
  ): Promise<EnvironmentSummary> {
    const normalizedRelay = relay !== undefined ? normalizeRelayConfig(relay) : undefined;
    if (relay !== undefined && !normalizedRelay) {
      throw new Error("Invalid relay configuration.");
    }
    const rawClean = normalizeGraceServerUrl(serverUrl);
    const cleanUrl =
      rawClean.length > 0
        ? rawClean
        : normalizedRelay
          ? buildRelayVirtualServerUrl(normalizedRelay.nodeId)
          : "";
    const pairApi = normalizedRelay
      ? new GraceApiClient({
          getConnection: () => null,
          fetch: createRelayGraceFetch(normalizedRelay, this.fetchFn),
        })
      : this.api;
    const res = await pairApi.exchangePairingCode(cleanUrl, code.trim(), label ?? "Grace");
    return this.addEnvironment(
      cleanUrl,
      res.token,
      normalizedRelay ? { relay: normalizedRelay } : undefined,
    );
  }

  removeEnvironment(envId: EnvironmentId): void {
    if (envId === LOCAL_ENVIRONMENT_ID) return;
    const session = this.remoteSessions.get(envId);
    if (!session) return;

    if (session.config.token) {
      void session.api.logout();
    }
    this.disconnectLiveForEnvironment(envId);
    this.remoteSessions.delete(envId);

    const wasPrimary = this.primaryRemoteEnvId === envId;
    if (wasPrimary) {
      this.storage.removeItem(STORAGE_CATALOG);
      this.storage.removeItem(STORAGE_CURSOR);
      this.storage.removeItem(STORAGE_FAVORITES);
      this.storage.removeItem(STORAGE_FAVORITE_TIMESTAMPS);
      const nextPrimary = this.remoteSessions.keys().next().value ?? null;
      this.primaryRemoteEnvId = nextPrimary;
      if (nextPrimary !== null) {
        const promoted = this.remoteSessions.get(nextPrimary);
        if (promoted) {
          this.persistSessionCatalogAndCursor(nextPrimary, promoted);
          this.persistSessionFavorites(nextPrimary, promoted);
        }
      }
    }

    for (const suffix of ["catalog.v1", "cursor.v1", "favorites.v1", "favoriteTimestamps.v1"]) {
      this.storage.removeItem(scopedStorageKey(envId, suffix));
    }

    const updatedConfigs = removeLinkedEnvironment(
      [...this.remoteSessions.values()].map((s) => s.config),
      envId,
    );
    if (updatedConfigs.length === 0) {
      this.storage.removeItem(STORAGE_KEY_LINKED_ENVIRONMENTS);
    } else {
      writeLinkedEnvironments(this.storage, updatedConfigs);
    }

    for (const [odId, ownerId] of this.onDemandOrigins) {
      if (ownerId === envId) this.onDemandOrigins.delete(odId);
    }

    this.syncPrimaryConnectionState();

    const nextFilter =
      this.state.environmentFilter === envId ? "all" : this.state.environmentFilter;
    if (nextFilter !== this.state.environmentFilter) {
      writeEnvironmentFilter(this.storage, nextFilter);
    }

    // Drop tracks belonging to the removed environment from the active queue.
    const nextQueue = this.state.queue.filter(
      (t) => this.getTrackOrigin(t.id).environmentId !== envId,
    );
    if (nextQueue.length !== this.state.queue.length) {
      this.unshuffledQueue = this.unshuffledQueue.filter(
        (t) => this.getTrackOrigin(t.id).environmentId !== envId,
      );
      if (nextQueue.length === 0) {
        this.nativeQueueLoaded = false;
        this.audio.pause();
        this.audio.setQueue([], 0, 0, false);
        this.emitMergedState({
          environmentFilter: nextFilter,
          queue: [],
          queueIndex: -1,
          queueSourceLabel: "",
          currentTrack: null,
          lyrics: null,
          lyricsStatus: "idle",
        });
        this.persistPlayback();
        return;
      }
      const nextIndex = Math.min(this.state.queueIndex, nextQueue.length - 1);
      const nextCurrent = nextQueue[nextIndex] ?? null;
      this.emitMergedState({
        environmentFilter: nextFilter,
        queue: nextQueue,
        queueIndex: nextIndex,
        currentTrack: nextCurrent,
      });
      this.persistPlayback();
      return;
    }

    this.emitMergedState({ environmentFilter: nextFilter });
  }

  renameEnvironment(envId: EnvironmentId, name: string): void {
    const trimmed = name.trim();
    if (!trimmed) return;
    const session = this.remoteSessions.get(envId);
    if (!session) return;
    session.config = { ...session.config, name: trimmed };
    session.customName = true;
    this.persistLinkedEnvironments();
    this.emitMergedState();
  }

  setEnvironmentFilter(filter: "all" | EnvironmentId): void {
    const nextFilter =
      filter === "all" || filter === LOCAL_ENVIRONMENT_ID || this.remoteSessions.has(filter)
        ? filter
        : "all";
    writeEnvironmentFilter(this.storage, nextFilter);
    this.emit({ environmentFilter: nextFilter });
  }

  setConnection(config: GraceConnectionConfig): void {
    const cleanUrl = normalizeGraceServerUrl(config.serverUrl);
    const cleanToken = config.token.trim();

    if (this.primaryRemoteEnvId) {
      const existing = this.remoteSessions.get(this.primaryRemoteEnvId);
      if (existing) {
        existing.config = {
          ...existing.config,
          serverUrl: cleanUrl,
          token: cleanToken,
          ...(normalizeGraceServerUrl(existing.config.serverUrl) !== cleanUrl &&
          !existing.customName
            ? { name: displayNameForServerUrl(cleanUrl) }
            : {}),
        };
        existing.status = cleanToken ? "connecting" : "auth-required";
        existing.error = null;
      }
    } else {
      const envId = this.allocateProvisionalEnvId();
      const name = displayNameForServerUrl(cleanUrl);
      const linked: LinkedEnvironmentConfig = {
        id: envId,
        name,
        serverUrl: cleanUrl,
        authKind: "bearer",
        token: cleanToken,
        addedAtMs: Date.now(),
      };
      this.primaryRemoteEnvId = envId;
      this.remoteSessions.set(
        envId,
        this.createRemoteSession(linked, true, { customName: false, capabilitiesProbed: false }),
      );
    }

    this.syncPrimaryConnectionState();
    this.persistLinkedEnvironments();
    this.emitMergedState({ statusMessage: null });
    void this.syncAll();
    void this.connectLive();
  }

  async connect(serverUrl: string, token: string): Promise<void> {
    await this.connectWithToken(serverUrl, token);
  }

  async pairWithCode(
    serverUrl: string,
    pairingCode: string,
    deviceName: string,
    pkce?: { readonly codeVerifier?: string; readonly state?: string },
  ): Promise<void> {
    this.emit({ statusMessage: "Pairing with Grace..." });
    const cleanUrl = normalizeGraceServerUrl(serverUrl);
    try {
      const res = await this.api.exchangePairingCode(
        cleanUrl,
        pairingCode.trim(),
        deviceName,
        pkce,
      );
      this.setConnection({ serverUrl: cleanUrl, token: res.token });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Could not pair with Grace.";
      this.emit({ statusMessage: msg });
      throw error;
    }
  }

  async connectWithToken(serverUrl: string, token: string): Promise<void> {
    const cleanUrl = normalizeGraceServerUrl(serverUrl);
    const cleanToken = token.trim();
    if (!cleanUrl || !cleanToken) {
      throw new Error("Enter both server URL and API token.");
    }
    this.emit({ statusMessage: "Verifying connection..." });
    const probeApi = new GraceApiClient({
      getConnection: () => ({ serverUrl: cleanUrl, token: cleanToken }),
      fetch: this.fetchFn,
    });
    try {
      await probeApi.getStats();
      this.setConnection({ serverUrl: cleanUrl, token: cleanToken });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Could not connect to Grace.";
      this.emit({ statusMessage: msg });
      throw error;
    }
  }

  disconnect(): void {
    for (const [envId, session] of this.remoteSessions) {
      if (session.config.token) {
        void session.api.logout();
      }
      this.disconnectLiveForEnvironment(envId);
      for (const suffix of ["catalog.v1", "cursor.v1", "favorites.v1", "favoriteTimestamps.v1"]) {
        this.storage.removeItem(scopedStorageKey(envId, suffix));
      }
    }

    clearTimeout(this.pushQueueTimer);
    this.pushQueueTimer = undefined;
    clearTimeout(this.pushQueueStateTimer);
    this.pushQueueStateTimer = undefined;
    this.remoteSessions.clear();
    this.syncingEnvIds.clear();
    this.onDemandOrigins.clear();
    this.primaryRemoteEnvId = null;
    this.connection = null;
    this.queueRevision = 0;
    this.queueMembershipRevision = 0;
    this.prewarmedUrls.clear();
    this.pinRevisions = {};
    this.pendingFavorites = {};
    this.pendingPlays = [];

    this.storage.removeItem(STORAGE_CONNECTION);
    this.storage.removeItem(STORAGE_KEY_LINKED_ENVIRONMENTS);
    this.storage.removeItem(STORAGE_CATALOG);
    this.storage.removeItem(STORAGE_CURSOR);
    this.storage.removeItem(STORAGE_FAVORITES);
    this.storage.removeItem(STORAGE_FAVORITE_TIMESTAMPS);
    this.storage.removeItem(STORAGE_RECENT);
    this.storage.removeItem(STORAGE_PIN_REVISIONS);
    this.storage.removeItem(STORAGE_PENDING_FAVORITES);
    this.storage.removeItem(STORAGE_PENDING_PLAYS);
    this.audio.clearAuth?.();
    void this.offline?.clearAllPins?.();

    const nextFilter =
      this.state.environmentFilter === LOCAL_ENVIRONMENT_ID ? LOCAL_ENVIRONMENT_ID : "all";
    writeEnvironmentFilter(this.storage, nextFilter);

    // Keep local tracks and any local queue items intact when disconnecting remote servers.
    const localQueue = this.state.queue.filter(
      (t) => this.getTrackOrigin(t.id).environmentId === LOCAL_ENVIRONMENT_ID,
    );
    if (localQueue.length === 0) {
      this.unshuffledQueue = [];
      this.nativeQueueLoaded = false;
      this.storage.removeItem(STORAGE_PLAYBACK);
      this.audio.pause();
      this.audio.setQueue([], 0, 0, false);
    } else {
      this.unshuffledQueue = this.unshuffledQueue.filter(
        (t) => this.getTrackOrigin(t.id).environmentId === LOCAL_ENVIRONMENT_ID,
      );
    }

    const nextIndex =
      localQueue.length > 0
        ? Math.max(0, Math.min(this.state.queueIndex, localQueue.length - 1))
        : -1;
    const nextCurrent = nextIndex >= 0 ? (localQueue[nextIndex] ?? null) : null;

    this.emitMergedState({
      environmentFilter: nextFilter,
      recentTrackIds: [],
      pinnedTrackIds: new Set(),
      pinningTrackIds: new Set(),
      queue: localQueue,
      queueIndex: nextIndex,
      queueSourceLabel: localQueue.length > 0 ? this.state.queueSourceLabel : "",
      currentTrack: nextCurrent,
      lyrics: null,
      lyricsStatus: "idle",
      statusMessage: null,
    });
  }

  private getRemoteCoverUrl(track: Track | null, width = 512): string | null {
    if (!track) return null;
    const origin = this.getTrackOrigin(track.id);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) return null;
    const api = this.getApiForTrack(track.id);
    if (!api) return null;

    if (isOnDemandTrackId(origin.rawTrackId)) {
      const hash = track.coverHash;
      if (hash && !/^(https?:\/\/|\/)/iu.test(hash)) {
        return api.coverUrl(hash, width);
      }
      const entry = this.state.onDemand[track.id] ?? this.state.onDemand[origin.rawTrackId];
      const rawUrl = entry?.artworkUrl ?? hash;
      return api.onDemandCoverUrl(rawUrl);
    }
    return api.coverUrl(track.coverHash, width);
  }

  getCoverUrlForTrack(track: Track, width = 512): string | null {
    const origin = this.getTrackOrigin(track.id);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      return (
        this.localCoverUriResolver?.(origin.rawTrackId) ??
        this.offline?.getLocalCoverUri?.(track.id) ??
        null
      );
    }
    const localCover = this.offline?.getLocalCoverUri?.(track.id) ?? null;
    if (localCover) {
      return track.coverHash && !localCover.includes("?")
        ? `${localCover}?v=${encodeURIComponent(track.coverHash)}`
        : localCover;
    }
    const customCover = this.localCoverUriResolver?.(track.id) ?? null;
    if (customCover) return customCover;

    const remoteCover = this.getRemoteCoverUrl(track, width);
    if (remoteCover) return remoteCover;

    const localDupId = this.localDuplicateMap.get(track.id);
    return localDupId ? (this.localCoverUriResolver?.(localDupId) ?? null) : null;
  }

  getTrackCoverUrl(track: Track | null, width = 512): string | null {
    if (!track) return null;
    return this.getCoverUrlForTrack(track, width);
  }

  getAuthHeaderForTrack(track: Track): string | null {
    const api = this.getApiForTrack(track.id);
    return api?.getAuthHeader() ?? null;
  }

  getCandidateCoverUrlForTrack(trackId: TrackId, artworkUrl: string | undefined): string | null {
    if (!artworkUrl) return null;
    const api = this.getApiForTrack(trackId);
    return api?.onDemandCoverUrl(artworkUrl) ?? null;
  }

  async fetchTrackMetadataCandidates(
    trackId: TrackId,
    options?: TrackMetadataCandidatesRequest,
  ): Promise<TrackMetadataCandidatesResponse> {
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      throw new Error("Metadata refetch is only available for server library tracks");
    }
    const session = this.remoteSessions.get(origin.environmentId);
    if (!session) {
      throw new Error("Server environment not found for this track");
    }
    return session.api.fetchTrackMetadataCandidates(origin.rawTrackId, options);
  }

  async fetchTrackLyricsCandidates(
    trackId: TrackId,
    options?: TrackLyricsCandidatesRequest,
  ): Promise<TrackLyricsCandidatesResponse> {
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      throw new Error("Lyrics search requires a connected server");
    }
    const session = this.remoteSessions.get(origin.environmentId);
    if (!session) {
      throw new Error("Server environment not found for this track");
    }
    return session.api.fetchTrackLyricsCandidates(origin.rawTrackId, options);
  }

  async applyTrackLyrics(
    trackId: TrackId,
    input: ApplyTrackLyricsRequest,
  ): Promise<ApplyTrackLyricsResponse> {
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      throw new Error("Lyrics search requires a connected server");
    }
    const session = this.remoteSessions.get(origin.environmentId);
    if (!session) {
      throw new Error("Server environment not found for this track");
    }
    const response = await session.api.applyTrackLyrics(origin.rawTrackId, input);
    if (response.cursor !== undefined && response.cursor > session.syncCursor) {
      session.syncCursor = response.cursor;
    }
    if (this.state.pinnedTrackIds.has(trackId)) {
      this.offline?.saveLocalLyrics?.(trackId, JSON.stringify(response.lyrics));
    }
    if (this.state.currentTrack?.id === trackId) {
      this.loadedLyricsTrackId = trackId;
      this.emit({
        lyrics: response.lyrics,
        lyricsStatus: response.lyrics.lines.length > 0 ? "ready" : "absent",
      });
    }
    return response;
  }

  async applyTrackMetadata(
    trackId: TrackId,
    input: ApplyTrackMetadataRequest,
  ): Promise<ApplyTrackMetadataResponse> {
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      throw new Error("Metadata refetch is only available for server library tracks");
    }
    const session = this.remoteSessions.get(origin.environmentId);
    if (!session) {
      throw new Error("Server environment not found for this track");
    }
    const response = await session.api.applyTrackMetadata(origin.rawTrackId, input);
    const updatedRaw = response.track;
    const scopedId = scopedTrackIdForEnvironment(
      origin.environmentId,
      updatedRaw.id,
      this.primaryRemoteEnvId,
    );
    const scopedTrack: Track =
      scopedId === updatedRaw.id ? updatedRaw : { ...updatedRaw, id: scopedId };

    const existingIdx = session.tracks.findIndex((t) => t.id === updatedRaw.id);
    if (existingIdx >= 0) {
      const nextTracks = [...session.tracks];
      nextTracks[existingIdx] = updatedRaw;
      nextTracks.sort(compareTrackTitles);
      session.tracks = nextTracks;
    } else {
      session.tracks = [...session.tracks, updatedRaw].sort(compareTrackTitles);
    }
    if (response.cursor > session.syncCursor) {
      session.syncCursor = response.cursor;
    }
    this.persistSessionCatalogAndCursor(origin.environmentId, session);

    if (this.offline && this.state.pinnedTrackIds.has(scopedTrack.id) && this.offline.pinCover) {
      const remoteCover = this.getRemoteCoverUrl(scopedTrack, 512);
      if (remoteCover) {
        await this.offline
          .pinCover(scopedTrack.id, remoteCover, session.api.getAuthHeader() ?? "")
          .catch(() => {});
      }
    }

    const replaceTrack = (list: ReadonlyArray<Track>): ReadonlyArray<Track> => {
      let changed = false;
      const next = list.map((item) => {
        if (item.id !== scopedTrack.id) return item;
        changed = true;
        return scopedTrack;
      });
      return changed ? next : list;
    };

    const nextQueue = replaceTrack(this.state.queue);
    this.unshuffledQueue = replaceTrack(this.unshuffledQueue);
    const nextCurrentTrack =
      this.state.currentTrack?.id === scopedTrack.id ? scopedTrack : this.state.currentTrack;

    this.emitMergedState({
      ...(nextQueue !== this.state.queue ? { queue: nextQueue } : {}),
      ...(nextCurrentTrack !== this.state.currentTrack ? { currentTrack: nextCurrentTrack } : {}),
    });

    void this.syncEnvironment(origin.environmentId);
    return { ...response, track: scopedTrack };
  }

  getStreamUrlForTrack(track: Track): string | null {
    const origin = this.getTrackOrigin(track.id);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      return (
        this.localTrackUriResolver?.(origin.rawTrackId) ??
        this.offline?.getLocalAudioUri(origin.rawTrackId) ??
        null
      );
    }

    const localDupId = this.localDuplicateMap.get(track.id);
    if (localDupId !== undefined) {
      const localDupUri =
        this.localTrackUriResolver?.(localDupId) ??
        this.offline?.getLocalAudioUri(localDupId) ??
        null;
      if (localDupUri) return localDupUri;
    }

    const pinnedUri = this.offline?.getLocalAudioUri(track.id) ?? null;
    if (pinnedUri) return pinnedUri;

    const api = this.getApiForTrack(track.id);
    if (!api) return null;

    if (isOnDemandTrackId(origin.rawTrackId)) {
      const entry = this.state.onDemand[track.id] ?? this.state.onDemand[origin.rawTrackId];
      const ytId = entry?.youtubeVideoId ?? youtubeVideoIdForRawId(origin.rawTrackId) ?? "";
      return ytId ? api.onDemandStreamUrl(ytId) : api.streamUrl(origin.rawTrackId);
    }
    if (this.shouldUseMeteredOpus(track)) {
      return api.streamUrl(origin.rawTrackId, "opus", 128);
    }
    return api.streamUrl(origin.rawTrackId);
  }

  isTrackStreamingOpus(track: Track): boolean {
    if (this.getTrackOrigin(track.id).environmentId === LOCAL_ENVIRONMENT_ID) return false;
    if (this.localDuplicateMap.has(track.id)) return false;
    if (this.offline?.isTrackPinned(track.id)) return false;
    return this.shouldUseMeteredOpus(track);
  }

  private shouldUseMeteredOpus(track: Track): boolean {
    if (this.state.cellularLossless) return false;
    if (!(this.isNetworkMetered?.() ?? false)) return false;
    const origin = this.getTrackOrigin(track.id);
    return !isOnDemandTrackId(origin.rawTrackId);
  }

  buildAudioTrackRef(
    track: Track,
    options?: { readonly forceLossless?: boolean },
  ): GraceAudioTrackRef {
    const origin = this.getTrackOrigin(track.id);
    let streamUrl: string;
    if (options?.forceLossless) {
      const api = this.getApiForTrack(track.id);
      if (!api) {
        streamUrl = this.getStreamUrlForTrack(track) ?? "";
      } else if (isOnDemandTrackId(origin.rawTrackId)) {
        const entry = this.state.onDemand[track.id] ?? this.state.onDemand[origin.rawTrackId];
        const ytId = entry?.youtubeVideoId ?? youtubeVideoIdForRawId(origin.rawTrackId) ?? "";
        streamUrl = ytId ? api.onDemandStreamUrl(ytId) : api.streamUrl(origin.rawTrackId);
      } else {
        streamUrl = api.streamUrl(origin.rawTrackId);
      }
    } else {
      streamUrl = this.getStreamUrlForTrack(track) ?? "";
    }

    let replayGainDb: number | null = null;
    let replayGainPeak: number | null = null;
    if (this.state.replayGainMode === "track") {
      replayGainDb = track.replayGainTrackDb ?? track.replayGainAlbumDb ?? null;
      replayGainPeak = track.replayGainTrackPeak ?? track.replayGainAlbumPeak ?? null;
    } else if (this.state.replayGainMode === "album") {
      replayGainDb = track.replayGainAlbumDb ?? track.replayGainTrackDb ?? null;
      replayGainPeak = track.replayGainAlbumPeak ?? track.replayGainTrackPeak ?? null;
    }
    return {
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationMs: track.durationMs,
      streamUrl,
      coverUrl: this.getCoverUrlForTrack(track, 512),
      authHeader: this.getAuthHeaderForTrack(track),
      replayGainDb,
      replayGainPeak,
      isFavorite: this.state.favoriteIds.has(track.id),
    };
  }

  private toAudioTrackRef(
    track: Track,
    options?: { readonly forceLossless?: boolean },
  ): GraceAudioTrackRef {
    return this.buildAudioTrackRef(track, options);
  }

  private prewarmSingleTrack(track: Track | undefined): void {
    if (!track) return;
    const origin = this.getTrackOrigin(track.id);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) return;
    if (isOnDemandTrackId(origin.rawTrackId)) return;
    if (this.localDuplicateMap.has(track.id)) return;
    if (this.offline?.isTrackPinned(track.id)) return;

    const api = this.getApiForTrack(track.id);
    if (!api) return;

    const format = this.shouldUseMeteredOpus(track) ? "opus" : undefined;
    const url = api.streamUrl(origin.rawTrackId, format, 128);
    if (this.prewarmedUrls.has(url)) return;
    this.prewarmedUrls.add(url);
    if (this.prewarmedUrls.size > 24) {
      const oldest = this.prewarmedUrls.values().next().value;
      if (oldest !== undefined) this.prewarmedUrls.delete(oldest);
    }
    void api.prewarmTrack(origin.rawTrackId, format, 128).catch(() => {
      this.prewarmedUrls.delete(url);
    });
    this.audio.prewarmUrl?.(url, api.getAuthHeader() ?? "");
  }

  private prewarmAdjacentTracks(): void {
    if (!this.hasAnyRemoteConnection() || this.disposed) return;
    const len = this.state.queue.length;
    if (len <= 1 || this.state.queueIndex < 0) return;

    let nextIndex = -1;
    if (this.state.queueIndex + 1 < len) {
      nextIndex = this.state.queueIndex + 1;
    } else if (this.state.repeatMode === "all") {
      nextIndex = 0;
    }

    let prevIndex = -1;
    if (this.state.queueIndex > 0) {
      prevIndex = this.state.queueIndex - 1;
    } else if (this.state.repeatMode === "all") {
      prevIndex = len - 1;
    }

    if (nextIndex >= 0) {
      this.prewarmSingleTrack(this.state.queue[nextIndex]);
    }
    if (this.appVisible && prevIndex >= 0 && prevIndex !== nextIndex) {
      this.prewarmSingleTrack(this.state.queue[prevIndex]);
    }
  }

  private persistPinRevisions(): void {
    this.storage.setItem(STORAGE_PIN_REVISIONS, JSON.stringify(this.pinRevisions));
  }

  private persistPendingFavorites(): void {
    this.storage.setItem(STORAGE_PENDING_FAVORITES, JSON.stringify(this.pendingFavorites));
  }

  private persistPendingPlays(): void {
    this.storage.setItem(STORAGE_PENDING_PLAYS, JSON.stringify(this.pendingPlays));
  }

  async recordPlay(trackId: TrackId, positionMs: number): Promise<void> {
    await this.recordPlayWithReplay(trackId, positionMs);
  }

  private async recordPlayWithReplay(trackId: TrackId, positionMs: number): Promise<void> {
    const cleanPos = Math.max(0, Math.round(positionMs));
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) return;
    const api = this.getApiForTrack(trackId);
    if (!api) return;
    try {
      await api.recordPlay(origin.rawTrackId, cleanPos);
    } catch {
      this.pendingPlays.push({ trackId, positionMs: cleanPos });
      if (this.pendingPlays.length > MAX_PENDING_PLAYS) {
        this.pendingPlays = this.pendingPlays.slice(-MAX_PENDING_PLAYS);
      }
      this.persistPendingPlays();
    }
  }

  private async flushOfflineReplayQueue(targetEnvId?: EnvironmentId): Promise<void> {
    const favEntries = Object.entries(this.pendingFavorites);
    for (const [trackId, favorite] of favEntries) {
      const origin = this.getTrackOrigin(trackId as TrackId);
      if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
        delete this.pendingFavorites[trackId];
        this.persistPendingFavorites();
        continue;
      }
      if (targetEnvId !== undefined && origin.environmentId !== targetEnvId) continue;
      const api = this.getApiForTrack(trackId as TrackId);
      if (!api) continue;
      try {
        await api.setFavorite(origin.rawTrackId, favorite);
        delete this.pendingFavorites[trackId];
        this.persistPendingFavorites();
      } catch {
        // Keep failed mutations queued for the next reconnect.
      }
    }

    const remainingPlays: Array<PendingPlayEvent> = [];
    let blocked = false;
    for (const play of this.pendingPlays) {
      const origin = this.getTrackOrigin(play.trackId);
      if (origin.environmentId === LOCAL_ENVIRONMENT_ID) continue;
      if (targetEnvId !== undefined && origin.environmentId !== targetEnvId) {
        remainingPlays.push(play);
        continue;
      }
      if (blocked) {
        remainingPlays.push(play);
        continue;
      }
      const api = this.getApiForTrack(play.trackId);
      if (!api) {
        remainingPlays.push(play);
        continue;
      }
      try {
        await api.recordPlay(origin.rawTrackId, play.positionMs);
      } catch {
        blocked = true;
        remainingPlays.push(play);
      }
    }
    if (remainingPlays.length !== this.pendingPlays.length) {
      this.pendingPlays = remainingPlays;
      this.persistPendingPlays();
    }
  }

  private mergePendingFavoritesForEnv(
    envId: EnvironmentId,
    serverFavs: ReadonlyArray<TrackId>,
  ): Set<TrackId> {
    const added: Array<TrackId> = [];
    const removed = new Set<TrackId>();
    for (const [scopedId, favorite] of Object.entries(this.pendingFavorites)) {
      const origin = this.getTrackOrigin(scopedId as TrackId);
      if (origin.environmentId !== envId) continue;
      if (favorite) added.push(origin.rawTrackId);
      else removed.add(origin.rawTrackId);
    }
    const merged = new Set<TrackId>(added);
    for (const id of serverFavs) {
      if (!removed.has(id)) merged.add(id);
    }
    return merged;
  }

  private async pinTrackAssets(track: Track): Promise<void> {
    if (!this.offline) return;
    const origin = this.getTrackOrigin(track.id);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) return;
    const api = this.getApiForTrack(track.id);
    if (!api) return;

    await this.offline.pinTrack(this.toAudioTrackRef(track, { forceLossless: true }));
    const remoteCover = this.getRemoteCoverUrl(track, 512);
    const sidecars: Array<Promise<unknown>> = [];
    if (remoteCover && this.offline.pinCover) {
      sidecars.push(
        this.offline.pinCover(track.id, remoteCover, api.getAuthHeader() ?? "").catch(() => {}),
      );
    }
    if (this.offline.saveLocalLyrics) {
      const saveLocalLyrics = this.offline.saveLocalLyrics;
      sidecars.push(
        (isOnDemandTrackId(origin.rawTrackId)
          ? api.getOnDemandLyrics({
              trackId: origin.rawTrackId,
              artist: track.artist,
              title: track.title,
              album: track.album,
              durationMs: track.durationMs,
            })
          : api.getLyrics(origin.rawTrackId)
        )
          .then((doc) => {
            if (doc) saveLocalLyrics(track.id, JSON.stringify(doc));
          })
          .catch(() => {
            // Best-effort offline lyrics cache.
          }),
      );
    }
    if (sidecars.length > 0) {
      await Promise.allSettled(sidecars);
    }
    this.pinRevisions[track.id] = audioRevisionOf(track);
    this.persistPinRevisions();
  }

  private async reconcilePinRevisions(
    envId: EnvironmentId,
    rawById: ReadonlyMap<TrackId, Track>,
  ): Promise<void> {
    if (!this.offline || this.state.pinnedTrackIds.size === 0) return;
    const pinnedSnapshot = [...this.state.pinnedTrackIds];
    const removedIds: Array<TrackId> = [];
    let revChanged = false;

    for (const scopedId of pinnedSnapshot) {
      const origin = this.getTrackOrigin(scopedId);
      if (origin.environmentId !== envId) continue;

      const rawTrack = rawById.get(origin.rawTrackId);
      if (!rawTrack) {
        if (!isOnDemandTrackId(origin.rawTrackId)) {
          await this.offline.unpinTrack(scopedId).catch(() => {});
          removedIds.push(scopedId);
          delete this.pinRevisions[scopedId];
          revChanged = true;
        }
        continue;
      }
      const scopedTrack = scopedId === rawTrack.id ? rawTrack : { ...rawTrack, id: scopedId };
      const expectedRev = audioRevisionOf(scopedTrack);
      const recordedRev = this.pinRevisions[scopedId];
      if (!recordedRev) {
        this.pinRevisions[scopedId] = expectedRev;
        revChanged = true;
      } else if (recordedRev !== expectedRev && !this.state.pinningTrackIds.has(scopedId)) {
        try {
          await this.pinTrackAssets(scopedTrack);
        } catch {
          // Retry on next sync.
        }
      }
    }

    if (revChanged) this.persistPinRevisions();
    if (removedIds.length > 0) {
      const nextPinned = new Set(this.state.pinnedTrackIds);
      for (const id of removedIds) nextPinned.delete(id);
      this.emit({ pinnedTrackIds: nextPinned });
    }
  }

  private schedulePushQueue(): void {
    const primarySession = this.primaryRemoteEnvId
      ? this.remoteSessions.get(this.primaryRemoteEnvId)
      : undefined;
    if (!primarySession?.config.token || this.applyingRemoteQueue || this.disposed) return;

    clearTimeout(this.pushQueueTimer);
    clearTimeout(this.pushQueueStateTimer);
    this.pushQueueStateTimer = undefined;
    this.pushQueueTimer = setTimeout(() => {
      this.pushQueueTimer = undefined;
      const primary = this.primaryRemoteEnvId
        ? this.remoteSessions.get(this.primaryRemoteEnvId)
        : undefined;
      if (!primary?.config.token || this.applyingRemoteQueue || this.disposed) return;

      const trackIds: Array<TrackId> = [];
      let mappedIndex = -1;
      for (let i = 0; i < this.state.queue.length; i += 1) {
        const track = this.state.queue[i]!;
        const origin = this.getTrackOrigin(track.id);
        if (origin.environmentId !== this.primaryRemoteEnvId) continue;
        if (
          isOnDemandTrackId(origin.rawTrackId) &&
          !primary.tracks.some((t) => t.id === origin.rawTrackId)
        ) {
          continue;
        }
        if (i === this.state.queueIndex) {
          mappedIndex = trackIds.length;
        }
        trackIds.push(origin.rawTrackId);
      }
      this.inFlightQueuePushCount += 1;
      void primary.api
        .putQueue({
          trackIds,
          currentIndex: mappedIndex,
          positionMs: Math.max(0, Math.round(this.latestAudioPositionMs)),
          isPlaying: this.state.audio.isPlaying,
        })
        .then((saved) => {
          this.queueRevision = Math.max(this.queueRevision, saved.revision);
          this.queueMembershipRevision = Math.max(
            this.queueMembershipRevision,
            saved.membershipRevision ?? saved.revision,
          );
        })
        .catch(() => {})
        .finally(() => {
          this.inFlightQueuePushCount = Math.max(0, this.inFlightQueuePushCount - 1);
        });
    }, 300);
  }

  private schedulePushQueueState(): void {
    const primarySession = this.primaryRemoteEnvId
      ? this.remoteSessions.get(this.primaryRemoteEnvId)
      : undefined;
    if (
      !primarySession?.config.token ||
      this.applyingRemoteQueue ||
      this.disposed ||
      this.queueRevision <= 0 ||
      this.pushQueueTimer !== undefined
    ) {
      return;
    }
    clearTimeout(this.pushQueueStateTimer);
    this.pushQueueStateTimer = setTimeout(() => {
      this.pushQueueStateTimer = undefined;
      const primary = this.primaryRemoteEnvId
        ? this.remoteSessions.get(this.primaryRemoteEnvId)
        : undefined;
      if (
        !primary?.config.token ||
        this.applyingRemoteQueue ||
        this.disposed ||
        this.queueRevision <= 0
      ) {
        return;
      }
      this.inFlightQueueStatePushCount += 1;
      void primary.api
        .patchQueueState({
          baseRevision: this.queueRevision,
          currentIndex: this.state.queueIndex,
          positionMs: Math.max(0, Math.round(this.latestAudioPositionMs)),
          isPlaying: this.state.audio.isPlaying,
        })
        .then((saved) => {
          this.queueRevision = Math.max(this.queueRevision, saved.revision);
          this.queueMembershipRevision = Math.max(
            this.queueMembershipRevision,
            saved.membershipRevision,
          );
        })
        .catch(() => {})
        .finally(() => {
          this.inFlightQueueStatePushCount = Math.max(0, this.inFlightQueueStatePushCount - 1);
        });
    }, 1_000);
  }

  private applyRemoteQueue(
    remote: PlaybackQueueState,
    trackLookup?: ReadonlyMap<TrackId, Track>,
  ): void {
    if (remote.revision <= this.queueRevision) return;
    this.queueRevision = remote.revision;
    this.queueMembershipRevision = remote.membershipRevision ?? remote.revision;

    if (this.inFlightQueuePushCount > 0 || this.pushQueueTimer !== undefined) {
      return;
    }

    const lookup = trackLookup ?? new Map(this.state.tracks.map((t) => [t.id, t]));
    const resolved: Array<Track> = [];
    for (const id of remote.trackIds) {
      const found = lookup.get(id);
      if (found) resolved.push(found);
    }

    this.applyingRemoteQueue = true;
    try {
      const current = this.state.currentTrack;
      const hasActiveGuard =
        this.pendingTrackGuard !== null && Date.now() < this.pendingTrackGuard.untilMs;
      const isActivelyPlaying =
        this.state.audio.isPlaying || this.state.audio.isBuffering || hasActiveGuard;
      if (isActivelyPlaying && current) {
        const activeIdx = resolved.findIndex((t) => t.id === current.id);
        if (activeIdx >= 0) {
          this.unshuffledQueue = resolved;
          const sameTrackSet =
            this.state.shuffle &&
            this.state.queue.length === resolved.length &&
            this.state.queue.every((t) => resolved.some((r) => r.id === t.id));
          if (!sameTrackSet) {
            this.emit({
              queue: resolved,
              queueIndex: activeIdx,
              shuffle: false,
            });
            this.syncUpcomingAudioQueue(resolved, activeIdx);
          }
          this.persistPlayback();
          this.prewarmAdjacentTracks();
        }
        return;
      }

      if (resolved.length === 0) {
        this.unshuffledQueue = [];
        this.nativeQueueLoaded = false;
        this.audio.setQueue([], 0, 0, false);
        this.emit({
          queue: [],
          queueIndex: -1,
          currentTrack: null,
          shuffle: false,
          lyrics: null,
          lyricsStatus: "idle",
        });
        this.persistPlayback();
        return;
      }

      const clampedIndex =
        remote.currentIndex >= 0 && remote.currentIndex < resolved.length ? remote.currentIndex : 0;
      const nextTrack = resolved[clampedIndex] ?? null;
      const prevTrackId = this.state.currentTrack?.id ?? null;
      this.unshuffledQueue = resolved;
      this.emit({
        queue: resolved,
        queueIndex: clampedIndex,
        currentTrack: nextTrack,
        shuffle: false,
      });
      this.audio.setQueue(
        resolved.map((t) => this.toAudioTrackRef(t)),
        clampedIndex,
        Math.max(0, remote.positionMs),
        false,
      );
      this.nativeQueueLoaded = true;
      this.persistPlayback();
      if (nextTrack && nextTrack.id !== prevTrackId) {
        if (prevTrackId && this.telemetry.getActiveTrackId() === prevTrackId) {
          this.finishActiveTelemetry("other_device", undefined, this.getInterpolatedPositionMs());
        }
        this.maybeLoadLyricsForTrack(nextTrack);
      }
    } finally {
      this.applyingRemoteQueue = false;
    }
  }

  private applyRemoteQueueState(patch: PlaybackQueueStatePatch): void {
    if (patch.revision <= this.queueRevision) return;
    if (patch.membershipRevision !== this.queueMembershipRevision) {
      if (this.inFlightQueuePushCount > 0 || this.pushQueueTimer !== undefined) {
        return;
      }
      const primary = this.primaryRemoteEnvId
        ? this.remoteSessions.get(this.primaryRemoteEnvId)
        : undefined;
      if (!primary) return;
      void primary.api
        .getQueue()
        .then((remote) => this.applyRemoteQueue(remote))
        .catch(() => {});
      return;
    }
    this.queueRevision = patch.revision;
    const hasActiveGuard =
      this.pendingTrackGuard !== null && Date.now() < this.pendingTrackGuard.untilMs;
    if (
      this.state.audio.isPlaying ||
      this.state.audio.isBuffering ||
      hasActiveGuard ||
      this.inFlightQueueStatePushCount > 0 ||
      this.inFlightQueuePushCount > 0 ||
      this.pushQueueStateTimer !== undefined ||
      this.pushQueueTimer !== undefined
    ) {
      return;
    }
    if (patch.currentIndex < 0 || patch.currentIndex >= this.state.queue.length) return;

    this.applyingRemoteQueue = true;
    try {
      const nextTrack = this.state.queue[patch.currentIndex] ?? null;
      const prevTrackId = this.state.currentTrack?.id ?? null;
      this.emit({
        queueIndex: patch.currentIndex,
        currentTrack: nextTrack,
      });
      if (this.audio.seekToIndex && this.nativeQueueLoaded) {
        this.audio.seekToIndex(patch.currentIndex, Math.max(0, patch.positionMs), false);
      } else {
        this.audio.setQueue(
          this.state.queue.map((t) => this.toAudioTrackRef(t)),
          patch.currentIndex,
          Math.max(0, patch.positionMs),
          false,
        );
        this.nativeQueueLoaded = true;
      }
      this.persistPlayback();
      if (nextTrack && nextTrack.id !== prevTrackId) {
        if (prevTrackId && this.telemetry.getActiveTrackId() === prevTrackId) {
          this.finishActiveTelemetry("other_device", undefined, this.getInterpolatedPositionMs());
        }
        this.maybeLoadLyricsForTrack(nextTrack);
      }
    } finally {
      this.applyingRemoteQueue = false;
    }
  }

  async syncEnvironment(envId: EnvironmentId): Promise<void> {
    if (envId === LOCAL_ENVIRONMENT_ID) return;
    let activeEnvId = envId;
    const session = this.remoteSessions.get(activeEnvId);
    if (!session) return;

    if (!session.config.token) {
      session.status = "auth-required";
      session.error = "Authentication required";
      this.emitMergedState();
      return;
    }

    this.syncingEnvIds.add(activeEnvId);
    session.error = null;
    this.emit({ syncStatus: "syncing" });

    try {
      try {
        const caps = await session.api.getCapabilities();
        session.capabilities = caps;
        session.capabilitiesProbed = true;
        if (caps.environmentId !== activeEnvId && isProvisionalEnvId(activeEnvId)) {
          activeEnvId = this.upgradeEnvironmentId(activeEnvId, caps.environmentId, caps.name, caps);
        } else {
          session.config = { ...session.config, lastCapabilities: caps };
          this.persistLinkedEnvironments();
        }
      } catch (capError) {
        const msg = capError instanceof Error ? capError.message : "";
        if (msg.includes("404") || msg.includes("Invalid capabilities payload")) {
          const fallbackCaps =
            session.config.lastCapabilities ??
            defaultRemoteCapabilities(activeEnvId, session.config.name);
          session.capabilities = fallbackCaps;
          session.capabilitiesProbed = true;
        }
      }

      await this.flushOfflineReplayQueue(activeEnvId);

      let byId: Map<TrackId, Track> | null = null;
      const prevCursor = session.syncCursor;
      let cursor = prevCursor;
      let hasMore = true;
      let pages = 0;
      let catalogChanged = false;
      while (hasMore && pages < 500) {
        const pageLimit = 1000;
        const delta = await session.api.syncDelta(cursor, pageLimit);
        if (delta.upsertedTracks.length > 0 || delta.removedTrackIds.length > 0) {
          if (byId === null) {
            byId = new Map<TrackId, Track>();
            for (let i = 0; i < session.tracks.length; i += 1) {
              const track = session.tracks[i]!;
              byId.set(track.id, track);
            }
          }
          for (const track of delta.upsertedTracks) byId.set(track.id, track);
          for (const removedId of delta.removedTrackIds) byId.delete(removedId);
          catalogChanged = true;
        }
        cursor = delta.cursor;
        hasMore = delta.hasMore;
        pages += 1;
      }

      const isPrimary = activeEnvId === this.primaryRemoteEnvId;
      const [serverFavoritesPayload, history, stats, remoteQueue, serverMemories] =
        await Promise.all([
          session.api.getFavoritesWithTimestamps().catch(() => ({
            trackIds: [...session.favoriteIds],
            favoritedAtMs: Object.fromEntries(session.favoriteAddedAtMs.entries()),
          })),
          isPrimary
            ? session.api.getHistory(24).catch(() => ({ entries: [] }))
            : Promise.resolve({ entries: [] }),
          session.api.getStats().catch(() => session.stats),
          isPrimary ? session.api.getQueue().catch(() => null) : Promise.resolve(null),
          session.api.getMemories().catch(() => null),
        ]);

      const mergedFavorites = this.mergePendingFavoritesForEnv(
        activeEnvId,
        serverFavoritesPayload.trackIds,
      );
      const nextFavTimestamps = new Map<TrackId, number>();
      for (const id of mergedFavorites) {
        const serverTs = serverFavoritesPayload.favoritedAtMs[id];
        const existingTs = session.favoriteAddedAtMs.get(id);
        if (typeof serverTs === "number" && serverTs > 0) {
          nextFavTimestamps.set(id, serverTs);
        } else if (existingTs !== undefined && existingTs > 0) {
          nextFavTimestamps.set(id, existingTs);
        }
      }

      if (catalogChanged && byId !== null) {
        session.tracks = [...byId.values()].sort(compareTrackTitles);
      }
      session.syncCursor = cursor;
      session.favoriteIds = mergedFavorites;
      session.favoriteAddedAtMs = nextFavTimestamps;
      if (serverMemories !== null) {
        session.memories = [...serverMemories].sort((a, b) => b.heardAtMs - a.heardAtMs);
      }
      session.stats = stats;
      session.status = "connected";
      session.error = null;

      if (catalogChanged || cursor !== prevCursor) {
        this.persistSessionCatalogAndCursor(activeEnvId, session, catalogChanged);
      }
      this.persistSessionFavorites(activeEnvId, session);
      if (serverMemories !== null) {
        this.persistSessionMemories(activeEnvId, session);
      }

      const recentIds = isPrimary ? history.entries.map((e) => e.trackId) : [];
      if (recentIds.length > 0) {
        this.storage.setItem(STORAGE_RECENT, JSON.stringify(recentIds));
      }

      this.syncingEnvIds.delete(activeEnvId);
      this.emitMergedState({
        ...(recentIds.length > 0 ? { recentTrackIds: recentIds } : {}),
        statusMessage: null,
      });

      const getRawById = (): ReadonlyMap<TrackId, Track> => {
        if (byId !== null) return byId;
        const cachedById = this.cachedTrackIndexKey?.tracksById;
        if (
          isPrimary &&
          this.remoteSessions.size === 1 &&
          this.localTracks.length === 0 &&
          cachedById &&
          cachedById.size === session.tracks.length
        ) {
          return cachedById;
        }
        const built = new Map<TrackId, Track>();
        for (let i = 0; i < session.tracks.length; i += 1) {
          const track = session.tracks[i]!;
          built.set(track.id, track);
        }
        byId = built;
        return built;
      };

      if (remoteQueue) {
        this.applyRemoteQueue(remoteQueue, getRawById());
      }
      if (isPrimary) {
        void this.syncPlaybackTelemetry(true);
      }
      if (this.offline && this.state.pinnedTrackIds.size > 0) {
        void this.reconcilePinRevisions(activeEnvId, getRawById());
      }

      if (!session.ws && this.createWebSocket && !this.disposed) {
        void this.connectLiveForEnvironment(activeEnvId);
      }
    } catch (error) {
      this.syncingEnvIds.delete(activeEnvId);
      const msg = error instanceof Error ? error.message : "Sync failed";
      session.status = isAuthError(error) ? "auth-required" : "offline";
      session.error = msg;
      this.emitMergedState({ statusMessage: msg });
      if (!session.ws && !session.wsReconnectTimer && this.createWebSocket && !this.disposed) {
        this.scheduleLiveReconnect(activeEnvId);
      }
    }
  }

  async syncAll(): Promise<void> {
    const envIds = [...this.remoteSessions.keys()];
    if (envIds.length === 0) return;
    await Promise.all(envIds.map((envId) => this.syncEnvironment(envId)));
  }

  private scheduleLiveReconnect(envId: EnvironmentId): void {
    const session = this.remoteSessions.get(envId);
    if (
      !session ||
      !shouldKeepLiveConnection({
        appVisible: this.appVisible,
        authenticated: Boolean(session.config.token),
      }) ||
      !this.createWebSocket ||
      this.disposed
    ) {
      return;
    }
    if (session.wsReconnectTimer) return;
    const delay = Math.min(nextReconnectDelayMs(session.wsAttempt), 15_000);
    session.wsAttempt += 1;
    session.wsReconnectTimer = setTimeout(() => {
      session.wsReconnectTimer = undefined;
      if (!this.appVisible || this.disposed) return;
      void this.connectLiveForEnvironment(envId);
    }, delay);
  }

  private async connectLiveForEnvironment(envId: EnvironmentId): Promise<void> {
    const session = this.remoteSessions.get(envId);
    if (!session) return;
    if (session.wsConnectPromise) return session.wsConnectPromise;
    if (
      !shouldKeepLiveConnection({
        appVisible: this.appVisible,
        authenticated: Boolean(session.config.token),
      }) ||
      !this.createWebSocket ||
      this.disposed
    ) {
      return;
    }

    const wasOffline = session.status === "offline" || session.status === "error";
    this.disconnectLiveForEnvironment(envId);

    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        const ticket = await session.api.requestWsTicket();
        if (this.disposed || !this.appVisible || !this.remoteSessions.has(envId)) return;

        const ws = session.config.relay
          ? createRelayWebSocket(session.config.relay, this.createWebSocket!, { ticket })
          : this.createWebSocket!(session.api.wsUrl(ticket));
        session.ws = ws;
        session.wsAttempt = 0;
        session.status = "connected";
        session.error = null;
        this.emitMergedState();

        if (wasOffline) {
          void this.syncEnvironment(session.config.id);
        }

        ws.addEventListener("message", (event) => {
          try {
            const msg = parseWsServerMessage(JSON.parse(String(event.data)));
            const activeId = session.config.id;
            if (msg._tag === "Hello") {
              session.playlists = msg.playlists ?? [];
              if (msg.capabilities) {
                session.capabilities = msg.capabilities;
                session.capabilitiesProbed = true;
                if (msg.capabilities.environmentId !== activeId && isProvisionalEnvId(activeId)) {
                  this.upgradeEnvironmentId(
                    activeId,
                    msg.capabilities.environmentId,
                    msg.capabilities.name,
                    msg.capabilities,
                  );
                } else {
                  session.config = { ...session.config, lastCapabilities: msg.capabilities };
                  this.persistLinkedEnvironments();
                }
                this.emitMergedState();
              } else if (
                msg.environmentId &&
                msg.environmentId !== activeId &&
                isProvisionalEnvId(activeId)
              ) {
                this.upgradeEnvironmentId(
                  activeId,
                  msg.environmentId,
                  session.config.name,
                  session.capabilities,
                );
                this.emitMergedState();
              }
              if (session.config.id === this.primaryRemoteEnvId) {
                this.applyRemoteQueue(msg.queue);
              }
            } else if (msg._tag === "LibraryUpdated") {
              void this.syncEnvironment(session.config.id);
            } else if (msg._tag === "PlaylistsUpdated") {
              session.playlists = msg.playlists;
              this.emitMergedState();
            } else if (msg._tag === "FavoritesUpdated") {
              if (msg.favoritedAtMs) {
                for (const id of msg.trackIds) {
                  const ts = msg.favoritedAtMs[id];
                  if (ts !== undefined) session.favoriteAddedAtMs.set(id, ts);
                }
              }
              const merged = this.mergePendingFavoritesForEnv(session.config.id, msg.trackIds);
              session.favoriteIds = merged;
              this.persistSessionFavorites(session.config.id, session);
              this.emitMergedState();
            } else if (msg._tag === "FavoriteToggled") {
              const nextIds = new Set(session.favoriteIds);
              if (msg.favorite) {
                nextIds.add(msg.trackId);
                if (msg.updatedAtMs > 0) {
                  session.favoriteAddedAtMs.set(msg.trackId, msg.updatedAtMs);
                }
              } else {
                nextIds.delete(msg.trackId);
                session.favoriteAddedAtMs.delete(msg.trackId);
              }
              session.favoriteIds = this.mergePendingFavoritesForEnv(session.config.id, [
                ...nextIds,
              ]);
              this.persistSessionFavorites(session.config.id, session);
              this.emitMergedState();
            } else if (msg._tag === "MemoryRecorded") {
              session.memories = [
                msg.memory,
                ...session.memories.filter((m) => m.id !== msg.memory.id),
              ].sort((a, b) => b.heardAtMs - a.heardAtMs);
              this.persistSessionMemories(session.config.id, session);
              this.emitMergedState();
            } else if (msg._tag === "MemoryDeleted") {
              const nextMemories = session.memories.filter((m) => m.id !== msg.memoryId);
              if (nextMemories.length !== session.memories.length) {
                session.memories = nextMemories;
                this.persistSessionMemories(session.config.id, session);
                this.emitMergedState();
              }
            } else if (msg._tag === "MemoriesUpdated") {
              session.memories = [...msg.memories].sort((a, b) => b.heardAtMs - a.heardAtMs);
              this.persistSessionMemories(session.config.id, session);
              this.emitMergedState();
            } else if (msg._tag === "QueueUpdated") {
              if (session.config.id === this.primaryRemoteEnvId) {
                this.applyRemoteQueue(msg.queue);
              }
            } else if (msg._tag === "QueueStateUpdated") {
              if (session.config.id === this.primaryRemoteEnvId) {
                this.applyRemoteQueueState(msg.state);
              }
            }
          } catch {
            // Ignore malformed WS frame.
          }
        });

        const onDisconnect = () => {
          if (session.ws !== ws || this.disposed) return;
          session.ws = null;
          session.status = "offline";
          this.emitMergedState();
          this.scheduleLiveReconnect(session.config.id);
        };
        ws.addEventListener("close", onDisconnect);
        ws.addEventListener("error", onDisconnect);
      } catch (error) {
        session.status = isAuthError(error) ? "auth-required" : "offline";
        this.emitMergedState();
        this.scheduleLiveReconnect(session.config.id);
      } finally {
        if (session.wsConnectPromise === run) {
          session.wsConnectPromise = null;
        }
      }
    })();
    session.wsConnectPromise = run;
    return run;
  }

  async connectLive(): Promise<void> {
    if (!this.createWebSocket || this.disposed) return;
    const envIds = [...this.remoteSessions.keys()];
    await Promise.all(envIds.map((envId) => this.connectLiveForEnvironment(envId)));
  }

  private disconnectLiveForEnvironment(envId: EnvironmentId): void {
    const session = this.remoteSessions.get(envId);
    if (!session) return;
    clearTimeout(session.wsReconnectTimer);
    session.wsReconnectTimer = undefined;
    if (session.ws) {
      const active = session.ws;
      session.ws = null;
      try {
        active.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  disconnectLive(): void {
    for (const envId of this.remoteSessions.keys()) {
      this.disconnectLiveForEnvironment(envId);
    }
  }

  recordVolumeSample(volume: number): void {
    if (!Number.isFinite(volume)) return;
    const clamped = Math.max(0, Math.min(1, volume));
    this.lastKnownVolume = clamped;
    this.telemetry.recordVolumeSample(clamped, this.getInterpolatedPositionMs());
  }

  getSkipFrequencyReport(): SkipFrequencyReport {
    return this.telemetry.getFrequencyReport({
      queueLength: this.state.queue.length,
      favoriteIds: this.state.favoriteIds,
    });
  }

  predictTrackSkip(track: Track): TrackSkipPrediction {
    return this.telemetry.predictTrack(track, {
      queueLength: this.state.queue.length,
      favoriteIds: this.state.favoriteIds,
      favoriteAddedAtMs: this.state.favoriteAddedAtMs,
    });
  }

  getMlStatus(): PlaybackMlStatus {
    return this.telemetry.getMlStatus();
  }

  setMlSettings(patch: Partial<PlaybackMlSettings>): void {
    const next = this.telemetry.setSettings(patch);
    const shouldUpdateShuffle =
      patch.smartShuffle !== undefined &&
      (this.state.shuffleConfig.smartSkipAvoidance !== false) !== next.smartShuffle;
    if (shouldUpdateShuffle) {
      this.updateShuffleConfig({
        ...this.state.shuffleConfig,
        smartSkipAvoidance: next.smartShuffle,
      });
    }
    this.emit({
      mlSettings: next,
      telemetryRevision: this.telemetry.getRevision(),
    });
  }

  resetLocalMlData(): void {
    this.telemetry.resetLocalData();
    this.emit({ telemetryRevision: this.telemetry.getRevision() });
  }

  getSuggestions(limit = 8): ReadonlyArray<TrackSuggestion<Track>> {
    const exclude = new Set<TrackId>();
    if (this.state.currentTrack) exclude.add(this.state.currentTrack.id);
    return this.telemetry.suggestTracks(this.state.tracks, {
      limit,
      excludeTrackIds: exclude,
      favoriteIds: this.state.favoriteIds,
      favoriteAddedAtMs: this.state.favoriteAddedAtMs,
    });
  }

  playSuggestions(startIndex = 0): void {
    const suggestions = this.getSuggestions(25);
    if (suggestions.length === 0) return;
    const tracks = suggestions.map((s) => s.track);
    const safeIdx = Math.max(0, Math.min(startIndex, tracks.length - 1));
    this.playQueue(tracks, safeIdx, "Suggested for Now", true);
  }

  async syncFederatedMl(): Promise<FederatedSyncResult> {
    const mode = this.telemetry.getSettings().federatedPrivacyMode;
    const primaryEnvId = this.primaryRemoteEnvId;
    const primary = primaryEnvId ? this.remoteSessions.get(primaryEnvId) : undefined;
    if (mode === "local_only" || !primary || !primary.config.token) {
      return {
        privacyMode: mode,
        pulled: false,
        uploaded: false,
        round: this.telemetry.getMlStatus().federatedRound,
      };
    }
    const result = await this.telemetry.syncFederatedModel(primary.api);
    if (result.pulled || result.uploaded) {
      this.emit({ telemetryRevision: this.telemetry.getRevision() });
    }
    return result;
  }

  async hydrateMlPriors(): Promise<boolean> {
    const primaryEnvId = this.primaryRemoteEnvId;
    const primary = primaryEnvId ? this.remoteSessions.get(primaryEnvId) : undefined;
    if (!primary || !primary.config.token) return false;
    const updated = await this.telemetry.hydrateFromHistoryPriors(
      primary.api,
      this.state.favoriteIds,
      this.state.favoriteAddedAtMs,
    );
    if (updated) {
      this.emit({ telemetryRevision: this.telemetry.getRevision() });
    }
    return updated;
  }

  async syncPlaybackTelemetry(_includeTaste = true): Promise<boolean> {
    if (this.telemetrySyncInFlight) return this.telemetrySyncInFlight;
    const promise = Promise.all([
      this.hydrateMlPriors().catch(() => false),
      this.syncFederatedMl()
        .then((res) => res.pulled || res.uploaded)
        .catch(() => false),
    ])
      .then(([hydrated, synced]) => hydrated || synced)
      .finally(() => {
        if (this.telemetrySyncInFlight === promise) {
          this.telemetrySyncInFlight = null;
        }
      });
    this.telemetrySyncInFlight = promise;
    return promise;
  }

  private scheduleTelemetryFlush(): void {
    if (
      this.disposed ||
      !this.hasAnyRemoteConnection() ||
      this.telemetry.getSettings().federatedPrivacyMode === "local_only"
    ) {
      return;
    }
    if (this.telemetryFlushTimer !== undefined) return;
    this.telemetryFlushTimer = setTimeout(() => {
      this.telemetryFlushTimer = undefined;
      if (!this.disposed) {
        void this.syncPlaybackTelemetry(false);
      }
    }, 3_000);
  }

  private beginTelemetryForTrack(
    track: Track,
    trigger: PlaybackTrigger,
    queueLength: number,
    queueIndex: number,
  ): void {
    this.telemetry.beginTrack({
      track,
      trigger,
      queueLength,
      queueIndex,
      initialVolume: this.lastKnownVolume,
    });
  }

  private finishActiveTelemetry(
    skipSource: PlaybackSkipSource,
    outcome?: PlaybackOutcome,
    endedPositionMs?: number,
  ): void {
    const activeId = this.telemetry.getActiveTrackId();
    if (!activeId) return;
    const current = this.state.currentTrack;
    const pos = endedPositionMs ?? this.getInterpolatedPositionMs();
    const ev = this.telemetry.finishTrack({
      ...(outcome !== undefined ? { outcome } : {}),
      skipSource,
      endedPositionMs: pos,
      lyrics: current && current.id === activeId ? this.state.lyrics : null,
      isFavorite: this.state.favoriteIds.has(activeId),
      favoriteAddedAtMs: this.state.favoriteAddedAtMs.get(activeId),
    });
    if (ev !== null) {
      this.emit({ telemetryRevision: this.telemetry.getRevision() });
      this.scheduleTelemetryFlush();
    }
  }

  private shuffleTracksWithConfig(
    tracks: ReadonlyArray<Track>,
    seed: number,
    options?: { readonly ignoreTiering?: boolean },
  ): ReadonlyArray<Track> {
    const ignoreTiering = options?.ignoreTiering === true;
    const useSmartShuffle =
      !ignoreTiering &&
      this.state.mlSettings.smartShuffle &&
      this.state.shuffleConfig.smartSkipAvoidance !== false;
    const scores = useSmartShuffle
      ? this.telemetry.scoreTracksForShuffle(tracks, {
          favoriteIds: this.state.favoriteIds,
          favoriteAddedAtMs: this.state.favoriteAddedAtMs,
        })
      : null;
    return shuffleTracksWithConfig(tracks, {
      config: this.state.shuffleConfig,
      favoriteIds: this.state.favoriteIds,
      favoriteAddedAtMs: this.state.favoriteAddedAtMs,
      seed,
      nowMs: Date.now(),
      ignoreTiering,
      ...(scores
        ? {
            skipScoreByTrackId: scores.skipScoreByTrackId,
            shuffleScoreByTrackId: scores.shuffleScoreByTrackId,
            tasteBoostByTrackId: scores.tasteBoostByTrackId,
          }
        : {}),
    });
  }

  playTrack(track: Track, sourceLabel = "Library", autoPlay = true): void {
    this.playQueue([track], 0, sourceLabel, autoPlay);
  }

  playTracks(
    tracks: ReadonlyArray<Track>,
    startIndex = 0,
    sourceLabel = "Library",
    autoPlay = true,
  ): void {
    this.playQueue(tracks, startIndex, sourceLabel, autoPlay);
  }

  playQueue(
    tracks: ReadonlyArray<Track>,
    startIndex: number,
    sourceLabel = "Library",
    autoPlay = true,
    options?: { readonly trigger?: PlaybackTrigger },
  ): void {
    if (tracks.length === 0) return;
    if (this.telemetry.getActiveTrackId() !== null) {
      this.finishActiveTelemetry("in_app");
    }
    const clampedIndex = Math.max(0, Math.min(tracks.length - 1, startIndex));
    this.unshuffledQueue = tracks;
    let effectiveQueue = tracks;
    let effectiveIndex = clampedIndex;

    if (this.state.shuffle && tracks.length > 1) {
      const anchor = tracks[clampedIndex]!;
      const rest = tracks.filter((_, i) => i !== clampedIndex);
      const shuffledRest = this.shuffleTracksWithConfig(rest, this.shuffleSeed);
      effectiveQueue = [anchor, ...shuffledRest];
      effectiveIndex = 0;
    }

    const currentTrack = effectiveQueue[effectiveIndex] ?? null;
    this.lastRecordedTrackId = null;
    this.pendingSkipSource = null;
    this.pendingTrackGuard = currentTrack
      ? {
          trackId: currentTrack.id,
          previousTrackId: this.state.currentTrack?.id ?? null,
          untilMs: Date.now() + 1_500,
        }
      : null;
    this.emit({
      queue: effectiveQueue,
      queueIndex: effectiveIndex,
      queueSourceLabel: sourceLabel,
      currentTrack,
      shuffleBypassedTiering: false,
    });

    if (currentTrack && autoPlay) {
      const trigger: PlaybackTrigger =
        options?.trigger ??
        (sourceLabel.startsWith("Radio")
          ? "auto_queue"
          : sourceLabel === "Search" || sourceLabel === "On Demand"
            ? "manual_search"
            : "manual_pick");
      this.beginTelemetryForTrack(currentTrack, trigger, effectiveQueue.length, effectiveIndex);
    }

    const refs = effectiveQueue.map((t) => this.toAudioTrackRef(t));
    this.audio.setQueue(refs, effectiveIndex, 0, autoPlay);
    this.nativeQueueLoaded = true;
    this.persistPlayback();
    this.schedulePushQueue();
    if (autoPlay) this.prewarmAdjacentTracks();
    if (currentTrack) {
      this.maybeLoadLyricsForTrack(currentTrack);
    }
  }

  playShuffledQueue(
    tracks: ReadonlyArray<Track>,
    sourceLabel = "Library",
    autoPlay = true,
    options?: { readonly ignoreTiering?: boolean },
  ): void {
    if (tracks.length === 0) return;
    if (this.telemetry.getActiveTrackId() !== null) {
      this.finishActiveTelemetry("in_app");
    }
    const ignoreTiering = options?.ignoreTiering === true;
    this.shuffleSeed += 1;
    this.unshuffledQueue = tracks;
    const effectiveQueue = this.shuffleTracksWithConfig(tracks, this.shuffleSeed, {
      ignoreTiering,
    });
    const currentTrack = effectiveQueue[0] ?? null;
    this.lastRecordedTrackId = null;
    this.pendingSkipSource = null;
    this.pendingTrackGuard = currentTrack
      ? {
          trackId: currentTrack.id,
          previousTrackId: this.state.currentTrack?.id ?? null,
          untilMs: Date.now() + 1_500,
        }
      : null;
    this.emit({
      shuffle: true,
      shuffleBypassedTiering: ignoreTiering,
      queue: effectiveQueue,
      queueIndex: 0,
      queueSourceLabel: sourceLabel,
      currentTrack,
      ...(ignoreTiering ? { statusMessage: "Shuffled without tiering" } : {}),
    });

    if (currentTrack && autoPlay) {
      const trigger: PlaybackTrigger =
        ignoreTiering || this.state.shuffleConfig.mode !== "tiered"
          ? "auto_shuffle"
          : "auto_tiered_shuffle";
      this.beginTelemetryForTrack(currentTrack, trigger, effectiveQueue.length, 0);
    }

    const refs = effectiveQueue.map((t) => this.toAudioTrackRef(t));
    this.audio.setQueue(refs, 0, 0, autoPlay);
    this.nativeQueueLoaded = true;
    this.persistPlayback();
    this.schedulePushQueue();
    if (autoPlay) this.prewarmAdjacentTracks();
    if (currentTrack) {
      this.maybeLoadLyricsForTrack(currentTrack);
    }
  }

  private syncUpcomingAudioQueue(queue: ReadonlyArray<Track>, currentIndex: number): void {
    const refs = queue.map((t) => this.toAudioTrackRef(t));
    if (this.audio.updateUpcomingQueue) {
      this.audio.updateUpcomingQueue(refs, currentIndex);
      this.nativeQueueLoaded = true;
    } else {
      this.audio.setQueue(
        refs,
        currentIndex,
        this.latestAudioPositionMs,
        this.state.audio.isPlaying,
      );
      this.nativeQueueLoaded = true;
    }
  }

  playNext(track: Track): void {
    if (this.state.queue.length === 0 || this.state.queueIndex < 0) {
      this.playQueue([track], 0, "Up Next", true);
      return;
    }
    const insertAt = this.state.queueIndex + 1;
    const nextQueue = [
      ...this.state.queue.slice(0, insertAt),
      track,
      ...this.state.queue.slice(insertAt),
    ];
    this.unshuffledQueue = [...this.unshuffledQueue, track];
    this.emit({ queue: nextQueue });
    this.syncUpcomingAudioQueue(nextQueue, this.state.queueIndex);
    this.persistPlayback();
    this.schedulePushQueue();
    if (this.state.audio.isPlaying) this.prewarmAdjacentTracks();
  }

  addToQueue(track: Track): void {
    if (this.state.queue.length === 0 || this.state.queueIndex < 0) {
      this.playQueue([track], 0, "Queue", true);
      return;
    }
    const nextQueue = [...this.state.queue, track];
    this.unshuffledQueue = [...this.unshuffledQueue, track];
    this.emit({ queue: nextQueue });
    this.syncUpcomingAudioQueue(nextQueue, this.state.queueIndex);
    this.persistPlayback();
    this.schedulePushQueue();
    if (this.state.audio.isPlaying) this.prewarmAdjacentTracks();
  }

  jumpToQueueIndex(index: number, skipSource: PlaybackSkipSource = "in_app"): void {
    if (index < 0 || index >= this.state.queue.length) return;
    const currentTrack = this.state.queue[index] ?? null;
    if (this.telemetry.getActiveTrackId() !== null) {
      this.finishActiveTelemetry(skipSource);
    }
    this.pendingSkipSource = null;
    this.pendingTrackGuard = currentTrack
      ? {
          trackId: currentTrack.id,
          previousTrackId: this.state.currentTrack?.id ?? null,
          untilMs: Date.now() + 1_500,
        }
      : null;
    this.emit({ queueIndex: index, currentTrack });
    if (currentTrack) {
      this.beginTelemetryForTrack(currentTrack, "manual_pick", this.state.queue.length, index);
    }
    if (this.audio.seekToIndex && this.nativeQueueLoaded) {
      this.audio.seekToIndex(index, 0, true);
    } else {
      this.audio.setQueue(
        this.state.queue.map((t) => this.toAudioTrackRef(t)),
        index,
        0,
        true,
      );
      this.nativeQueueLoaded = true;
    }
    this.persistPlayback();
    this.schedulePushQueueState();
    this.prewarmAdjacentTracks();
    if (currentTrack) this.maybeLoadLyricsForTrack(currentTrack);
  }

  removeFromQueue(index: number): void {
    if (index < 0 || index >= this.state.queue.length) return;
    const removed = this.state.queue[index];
    const nextQueue = this.state.queue.filter((_, i) => i !== index);
    if (removed) {
      this.unshuffledQueue = this.unshuffledQueue.filter((t) => t.id !== removed.id);
    }
    if (nextQueue.length === 0) {
      this.clearQueue();
      return;
    }
    if (index === this.state.queueIndex) {
      const nextIndex = Math.min(index, nextQueue.length - 1);
      const nextTrack = nextQueue[nextIndex] ?? null;
      this.emit({ queue: nextQueue, queueIndex: nextIndex, currentTrack: nextTrack });
      this.audio.setQueue(
        nextQueue.map((t) => this.toAudioTrackRef(t)),
        nextIndex,
        0,
        this.state.audio.isPlaying,
      );
      if (nextTrack) this.maybeLoadLyricsForTrack(nextTrack);
    } else {
      const nextIndex =
        index < this.state.queueIndex ? this.state.queueIndex - 1 : this.state.queueIndex;
      this.emit({ queue: nextQueue, queueIndex: nextIndex });
      this.syncUpcomingAudioQueue(nextQueue, nextIndex);
    }
    this.persistPlayback();
    this.schedulePushQueue();
    if (this.state.audio.isPlaying) this.prewarmAdjacentTracks();
  }

  moveQueueItem(fromIndex: number, toIndex: number): void {
    const len = this.state.queue.length;
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      fromIndex >= len ||
      toIndex < 0 ||
      toIndex >= len
    ) {
      return;
    }
    const nextQueue = [...this.state.queue];
    const [moved] = nextQueue.splice(fromIndex, 1);
    if (!moved) return;
    nextQueue.splice(toIndex, 0, moved);
    let nextCurrentIndex = this.state.queueIndex;
    if (fromIndex === nextCurrentIndex) {
      nextCurrentIndex = toIndex;
    } else if (fromIndex < nextCurrentIndex && toIndex >= nextCurrentIndex) {
      nextCurrentIndex -= 1;
    } else if (fromIndex > nextCurrentIndex && toIndex <= nextCurrentIndex) {
      nextCurrentIndex += 1;
    }
    this.emit({ queue: nextQueue, queueIndex: nextCurrentIndex });
    this.syncUpcomingAudioQueue(nextQueue, nextCurrentIndex);
    this.persistPlayback();
    this.schedulePushQueue();
    if (this.state.audio.isPlaying) this.prewarmAdjacentTracks();
  }

  async loadMemories(): Promise<void> {
    if (this.remoteSessions.size === 0) return;
    let updated = false;
    await Promise.all(
      [...this.remoteSessions.values()].map(async (session) => {
        if (!session.config.token) return;
        try {
          session.memories = [...(await session.api.getMemories())].sort(
            (a, b) => b.heardAtMs - a.heardAtMs,
          );
          this.persistSessionMemories(session.config.id, session);
          updated = true;
        } catch {
          // Keep cached memories when offline.
        }
      }),
    );
    if (updated) {
      this.emitMergedState();
    }
  }

  async saveMemory(track: Track, placeLabel: string, note: string): Promise<boolean> {
    const origin = this.getTrackOrigin(track.id);
    const targetEnvId =
      origin.environmentId === LOCAL_ENVIRONMENT_ID
        ? this.primaryRemoteEnvId
        : origin.environmentId;
    if (!targetEnvId) return false;
    const session = this.remoteSessions.get(targetEnvId);
    if (!session?.config.token) return false;

    try {
      const place = placeLabel.trim();
      const trimmedNote = note.trim();
      const includeTrackId =
        origin.environmentId !== LOCAL_ENVIRONMENT_ID && !isOnDemandTrackId(origin.rawTrackId);
      const created = await session.api.createMemory({
        ...(includeTrackId ? { trackId: origin.rawTrackId } : {}),
        recognizedTitle: track.title,
        recognizedArtist: track.artist,
        ...(place.length > 0 ? { placeLabel: place } : {}),
        ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
        source: "playback",
      });
      session.memories = [created, ...session.memories.filter((m) => m.id !== created.id)].sort(
        (a, b) => b.heardAtMs - a.heardAtMs,
      );
      this.persistSessionMemories(targetEnvId, session);
      this.emitMergedState();
      return true;
    } catch (error) {
      this.emit({
        statusMessage: error instanceof Error ? error.message : "Could not save memory",
      });
      return false;
    }
  }

  async deleteMemory(id: MusicMemory["id"]): Promise<void> {
    let ownerSession: RemoteEnvSession | undefined;
    for (const session of this.remoteSessions.values()) {
      if (session.memories.some((m) => m.id === id)) {
        ownerSession = session;
        break;
      }
    }
    if (!ownerSession && this.primaryRemoteEnvId) {
      ownerSession = this.remoteSessions.get(this.primaryRemoteEnvId);
    }
    if (!ownerSession) return;

    const prevSessionMemories = ownerSession.memories;
    ownerSession.memories = prevSessionMemories.filter((m) => m.id !== id);
    this.persistSessionMemories(ownerSession.config.id, ownerSession);
    this.emitMergedState();
    try {
      await ownerSession.api.deleteMemory(id);
    } catch {
      ownerSession.memories = prevSessionMemories;
      this.persistSessionMemories(ownerSession.config.id, ownerSession);
      this.emitMergedState();
    }
  }

  async loadSimilarTracks(trackId: TrackId, limit = 25): Promise<SimilarTracksResponse> {
    const origin = this.getTrackOrigin(trackId);
    const owningSession =
      origin.environmentId !== LOCAL_ENVIRONMENT_ID
        ? this.remoteSessions.get(origin.environmentId)
        : undefined;

    if (
      owningSession &&
      owningSession.config.token &&
      (owningSession.capabilities.features.sonicRadio || !owningSession.capabilitiesProbed)
    ) {
      const res = await owningSession.api.getSimilarTracks(origin.rawTrackId, limit);
      const scopedTracks: Array<Track> = [];
      for (const t of res.tracks) {
        const scopedId = scopedTrackIdForEnvironment(
          origin.environmentId,
          t.id,
          this.primaryRemoteEnvId,
        );
        scopedTracks.push(scopedId === t.id ? t : { ...t, id: scopedId });
      }
      return {
        source: res.source,
        tracks: scopedTracks,
      };
    }

    const cap = this.getCapabilitySessionAndApi("sonicRadio");
    if (!cap) return { source: "fallback", tracks: [] };
    const res = await cap.api.getSimilarTracks(origin.rawTrackId, limit);
    const scopedTracks: Array<Track> = [];
    for (const t of res.tracks) {
      const scopedId = scopedTrackIdForEnvironment(cap.envId, t.id, this.primaryRemoteEnvId);
      scopedTracks.push(scopedId === t.id ? t : { ...t, id: scopedId });
    }
    return {
      source: res.source,
      tracks: scopedTracks,
    };
  }

  async startSonicRadio(seed: Track): Promise<void> {
    const origin = this.getTrackOrigin(seed.id);
    const offlineFallback = () => {
      const localSuggestions = this.telemetry
        .suggestTracks(this.state.tracks, {
          limit: 24,
          excludeTrackIds: new Set([seed.id]),
          favoriteIds: this.state.favoriteIds,
        })
        .map((s) => s.track);
      this.playQueue([seed, ...localSuggestions], 0, `Radio · ${seed.title}`, true);
    };
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID || isOnDemandTrackId(origin.rawTrackId)) {
      offlineFallback();
      return;
    }
    try {
      const res = await this.loadSimilarTracks(seed.id, 25);
      const candidates = res.tracks.filter((t) => t.id !== seed.id);
      const reranked = this.telemetry.rerankRadioCandidates(seed, candidates, {
        favoriteIds: this.state.favoriteIds,
        favoriteAddedAtMs: this.state.favoriteAddedAtMs,
      });
      const unique = [seed, ...reranked];
      this.playQueue(unique, 0, `Radio · ${seed.title}`, true);
    } catch {
      offlineFallback();
    }
  }

  async loadListeningStats(
    range: ListeningStatsRange = "30d",
    tzOffsetMin = 0,
  ): Promise<ListeningStatsResponse | null> {
    const api = this.getApiForCapability("streaming") ?? (this.connection ? this.api : null);
    if (!api) return null;
    return api.getListeningStats(range, tzOffsetMin);
  }

  async triggerScan(): Promise<ScanSummary | null> {
    const cap = this.getCapabilitySessionAndApi("scan");
    if (!cap) return null;
    const summary = await cap.api.triggerScan();
    void this.syncEnvironment(cap.envId);
    return summary;
  }

  async clearOfflinePins(): Promise<void> {
    await this.offline?.clearAllPins?.();
    this.pinRevisions = {};
    this.storage.removeItem(STORAGE_PIN_REVISIONS);
    this.emit({ pinnedTrackIds: new Set(), pinningTrackIds: new Set() });
    this.emitMergedState();
  }

  async clearStreamCache(): Promise<void> {
    this.prewarmedUrls.clear();
    await this.audio.clearStreamCache?.();
  }

  clearQueue(): void {
    this.unshuffledQueue = [];
    this.prewarmedUrls.clear();
    this.nativeQueueLoaded = false;
    this.audio.pause();
    this.audio.setQueue([], 0, 0, false);
    this.emit({
      queue: [],
      queueIndex: -1,
      queueSourceLabel: "",
      currentTrack: null,
      lyrics: null,
      lyricsStatus: "idle",
    });
    this.persistPlayback();
    this.schedulePushQueue();
  }

  togglePlayPause(): void {
    if (this.state.audio.isPlaying) {
      this.audio.pause();
    } else if (this.state.currentTrack) {
      this.audio.play();
    } else if (this.state.tracks.length > 0) {
      const visible = filterTracksByEnvironment(
        this.state.tracks,
        this.state.trackEnvironments,
        this.state.environmentFilter,
      );
      const target = visible.length > 0 ? visible : this.state.tracks;
      this.playQueue(target, 0, "Songs", true);
    }
  }

  seek(positionMs: number): void {
    const cleanPos = Math.max(0, Math.round(positionMs));
    this.latestAudioPositionMs = cleanPos;
    this.audio.seek(cleanPos);
    this.clock.refresh();
    this.schedulePushQueueState();
  }

  next(skipSource: PlaybackSkipSource = "in_app"): void {
    if (this.state.queue.length === 0) return;
    if (this.state.queueIndex + 1 < this.state.queue.length) {
      const target = this.state.queue[this.state.queueIndex + 1];
      if (this.telemetry.getActiveTrackId() !== null) {
        this.finishActiveTelemetry(skipSource);
      }
      this.pendingSkipSource = skipSource;
      if (target) {
        this.pendingTrackGuard = {
          trackId: target.id,
          previousTrackId: this.state.currentTrack?.id ?? null,
          untilMs: Date.now() + 1_500,
        };
      }
      this.audio.next();
    } else if (this.state.repeatMode === "all" && this.state.queue.length > 0) {
      this.jumpToQueueIndex(0, skipSource);
    }
  }

  previous(skipSource: PlaybackSkipSource = "in_app"): void {
    if (this.latestAudioPositionMs > 3_000) {
      const current = this.state.currentTrack;
      if (current && this.latestAudioPositionMs > 15_000) {
        this.finishActiveTelemetry(skipSource);
        this.beginTelemetryForTrack(
          current,
          "manual_replay",
          this.state.queue.length,
          this.state.queueIndex,
        );
      }
      this.audio.seek(0);
    } else if (this.state.queueIndex > 0) {
      const target = this.state.queue[this.state.queueIndex - 1];
      if (this.telemetry.getActiveTrackId() !== null) {
        this.finishActiveTelemetry(skipSource);
      }
      this.pendingSkipSource = skipSource;
      if (target) {
        this.pendingTrackGuard = {
          trackId: target.id,
          previousTrackId: this.state.currentTrack?.id ?? null,
          untilMs: Date.now() + 1_500,
        };
      }
      this.audio.previous();
    } else if (this.state.repeatMode === "all" && this.state.queue.length > 1) {
      this.jumpToQueueIndex(this.state.queue.length - 1, skipSource);
    } else {
      this.audio.seek(0);
    }
  }

  toggleShuffle(options?: { readonly ignoreTiering?: boolean }): void {
    const ignoreTiering = options?.ignoreTiering === true;
    const nextShuffle = ignoreTiering ? true : !this.state.shuffle;
    this.shuffleSeed += 1;
    const current = this.state.currentTrack;
    if (!current || this.state.queue.length <= 1) {
      this.emit({
        shuffle: nextShuffle,
        shuffleBypassedTiering: ignoreTiering,
        ...(ignoreTiering ? { statusMessage: "Shuffled without tiering" } : {}),
      });
      return;
    }
    let nextQueue: ReadonlyArray<Track>;
    let nextIndex: number;
    if (nextShuffle) {
      const base =
        ignoreTiering && this.unshuffledQueue.length > 0 ? this.unshuffledQueue : this.state.queue;
      const rest = base.filter((t) => t.id !== current.id);
      nextQueue = [
        current,
        ...this.shuffleTracksWithConfig(rest, this.shuffleSeed, { ignoreTiering }),
      ];
      nextIndex = 0;
    } else {
      const base = this.unshuffledQueue.length > 0 ? this.unshuffledQueue : this.state.queue;
      nextQueue = base;
      nextIndex = Math.max(
        0,
        base.findIndex((t) => t.id === current.id),
      );
    }
    this.emit({
      shuffle: nextShuffle,
      shuffleBypassedTiering: ignoreTiering,
      queue: nextQueue,
      queueIndex: nextIndex,
      ...(ignoreTiering ? { statusMessage: "Shuffled without tiering" } : {}),
    });
    this.syncUpcomingAudioQueue(nextQueue, nextIndex);
    this.persistPlayback();
    this.schedulePushQueue();
    if (this.state.audio.isPlaying) this.prewarmAdjacentTracks();
  }

  updateShuffleConfig(config: ShuffleConfig): void {
    const sanitized = writeStoredShuffleConfig(this.storage, config);
    const current = this.state.currentTrack;
    if (this.state.shuffle && current && this.state.queue.length > 1) {
      this.shuffleSeed += 1;
      const base = this.unshuffledQueue.length > 0 ? this.unshuffledQueue : this.state.queue;
      const rest = base.filter((t) => t.id !== current.id);
      const scores =
        sanitized.smartSkipAvoidance !== false && this.state.mlSettings.smartShuffle
          ? this.telemetry.scoreTracksForShuffle(rest, {
              favoriteIds: this.state.favoriteIds,
              favoriteAddedAtMs: this.state.favoriteAddedAtMs,
            })
          : null;
      const nextQueue = [
        current,
        ...applyTieredShuffle(rest, {
          config: sanitized,
          favoriteIds: this.state.favoriteIds,
          favoriteAddedAtMs: this.state.favoriteAddedAtMs,
          seed: this.shuffleSeed,
          nowMs: Date.now(),
          ...(scores
            ? {
                skipScoreByTrackId: scores.skipScoreByTrackId,
                shuffleScoreByTrackId: scores.shuffleScoreByTrackId,
                tasteBoostByTrackId: scores.tasteBoostByTrackId,
              }
            : {}),
        }),
      ];
      this.emit({
        shuffleConfig: sanitized,
        shuffleBypassedTiering: false,
        queue: nextQueue,
        queueIndex: 0,
      });
      this.syncUpcomingAudioQueue(nextQueue, 0);
      this.persistPlayback();
      this.schedulePushQueue();
      if (this.state.audio.isPlaying) this.prewarmAdjacentTracks();
      return;
    }
    this.emit({ shuffleConfig: sanitized, shuffleBypassedTiering: false });
  }

  cycleRepeatMode(): void {
    const next: DomainRepeatMode =
      this.state.repeatMode === "off" ? "all" : this.state.repeatMode === "all" ? "one" : "off";
    this.audio.setRepeatMode?.(next);
    this.emit({ repeatMode: next });
    this.persistPlayback();
    if (this.state.audio.isPlaying) this.prewarmAdjacentTracks();
  }

  setReplayGainMode(mode: ReplayGainMode): void {
    this.storage.setItem(STORAGE_REPLAY_GAIN, mode);
    this.emit({ replayGainMode: mode });
    this.audio.setReplayGainMode(mode);
    if (this.state.queue.length > 0 && this.state.queueIndex >= 0) {
      this.syncUpcomingAudioQueue(this.state.queue, this.state.queueIndex);
    }
  }

  setCellularLossless(enabled: boolean): void {
    this.storage.setItem(STORAGE_CELLULAR_LOSSLESS, enabled ? "1" : "0");
    this.prewarmedUrls.clear();
    this.emit({ cellularLossless: enabled });
    if (this.state.queue.length > 0 && this.state.queueIndex >= 0) {
      this.syncUpcomingAudioQueue(this.state.queue, this.state.queueIndex);
      if (this.state.audio.isPlaying) this.prewarmAdjacentTracks();
    }
  }

  async toggleFavorite(trackId: TrackId): Promise<void> {
    if (isOnDemandTrackId(trackId)) {
      const entry = this.state.onDemand[trackId];
      if (entry && !this.state.favoriteIds.has(trackId)) {
        await this.toggleOnDemandFavorite({
          id: trackId,
          title: entry.title,
          artist: entry.artist,
          album: entry.album,
          durationMs: entry.durationMs,
          ...(entry.artworkUrl ? { artworkUrl: entry.artworkUrl } : {}),
        });
        return;
      }
    }

    const origin = this.getTrackOrigin(trackId);
    const shouldFavorite = !this.state.favoriteIds.has(trackId);
    const now = Date.now();
    this.audio.updateTrackFavorite?.(trackId, shouldFavorite);

    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      if (shouldFavorite) {
        this.localFavoriteIds.add(origin.rawTrackId);
        this.localFavoriteAddedAtMs.set(origin.rawTrackId, now);
      } else {
        this.localFavoriteIds.delete(origin.rawTrackId);
        this.localFavoriteAddedAtMs.delete(origin.rawTrackId);
      }
      this.storage.setItem(
        scopedStorageKey(LOCAL_ENVIRONMENT_ID, "favorites.v1"),
        JSON.stringify([...this.localFavoriteIds]),
      );
      writeFavoriteTimestampsByKey(
        this.storage,
        scopedStorageKey(LOCAL_ENVIRONMENT_ID, "favoriteTimestamps.v1"),
        this.localFavoriteAddedAtMs,
      );
      this.emitMergedState();
      return;
    }

    const session = this.remoteSessions.get(origin.environmentId);
    if (session) {
      if (shouldFavorite) {
        session.favoriteIds.add(origin.rawTrackId);
        session.favoriteAddedAtMs.set(origin.rawTrackId, now);
      } else {
        session.favoriteIds.delete(origin.rawTrackId);
        session.favoriteAddedAtMs.delete(origin.rawTrackId);
      }
      this.persistSessionFavorites(origin.environmentId, session);
    }
    this.emitMergedState();

    const api = session?.api;
    if (!api) return;
    try {
      await api.setFavorite(origin.rawTrackId, shouldFavorite);
      if (trackId in this.pendingFavorites) {
        delete this.pendingFavorites[trackId];
        this.persistPendingFavorites();
      }
    } catch {
      this.pendingFavorites[trackId] = shouldFavorite;
      this.persistPendingFavorites();
    }
  }

  async getProviderSettings(): Promise<ProviderSettingsResponse> {
    const api = this.getApiForCapability("streaming");
    if (!api) throw new Error("Connect to a Grace server first");
    return api.getProviderSettings();
  }

  async updateProviderEnvironment(
    providerId: string,
    update: ProviderEnvironmentUpdate,
  ): Promise<ProviderSettingsResponse> {
    const api = this.getApiForCapability("streaming");
    if (!api) throw new Error("Connect to a Grace server first");
    return api.updateProviderEnvironment(providerId, update);
  }

  async searchLibraryTracks(query: string): Promise<ReadonlyArray<Track>> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const results: Array<Track> = [];
    const seen = new Set<string>();
    for (const [envId, session] of this.remoteSessions) {
      if (!session.config.token) continue;
      const rows = await session.api.searchTracks(trimmed).catch(() => null);
      if (rows === null) continue;
      for (const row of rows) {
        const scopedId = scopedTrackIdForEnvironment(envId, row.id, this.primaryRemoteEnvId);
        const scopedTrack = scopedId === row.id ? row : { ...row, id: scopedId };
        if (seen.has(scopedTrack.id)) continue;
        seen.add(scopedTrack.id);
        results.push(scopedTrack);
      }
    }
    return results;
  }

  async searchOnDemand(query: string): Promise<void> {
    const trimmed = query.trim();
    this.emit({ onDemandQuery: query, onDemandSearching: trimmed.length > 0 });
    if (!trimmed) {
      this.emit({ onDemandResults: [], onDemandSearching: false });
      return;
    }
    const cap = this.getCapabilitySessionAndApi("acquisition");
    if (!cap) {
      this.emit({
        onDemandSearching: false,
        statusMessage: "No connected server supports On Demand search",
      });
      return;
    }
    try {
      const results = await cap.api.searchOnDemand(trimmed);
      if (this.state.onDemandQuery.trim() !== trimmed) return;
      this.emit({ onDemandResults: results, onDemandSearching: false });
    } catch (error) {
      this.emit({
        onDemandSearching: false,
        statusMessage: error instanceof Error ? error.message : "On Demand search failed",
      });
    }
  }

  ensureOnDemandEntry(song: OnDemandCatalogSong): Track {
    const odId = normalizeOnDemandId(song.id);
    if (!this.onDemandOrigins.has(odId)) {
      const cap = this.getCapabilitySessionAndApi("acquisition");
      if (cap) this.onDemandOrigins.set(odId, cap.envId);
    }
    const existing = this.state.onDemand[odId];
    if (existing?.upgradedTrack) return existing.upgradedTrack;
    const virtual = makeVirtualTrack(song);
    if (!existing) {
      const directYoutubeId = youtubeVideoIdForCatalogSong(song);
      const entry: OnDemandEntry = {
        trackId: odId,
        artist: song.artist,
        title: song.title,
        album: song.album,
        durationMs: song.durationMs,
        ...(song.artworkUrl || song.artworkThumbUrl
          ? { artworkUrl: song.artworkUrl ?? song.artworkThumbUrl }
          : {}),
        ...(directYoutubeId ? { youtubeVideoId: directYoutubeId } : {}),
        youtubeCandidates: [],
        streamCodec: "YouTube",
        upgradeStatus: "searching",
      };
      this.emit({ onDemand: { ...this.state.onDemand, [odId]: entry } });
    }
    return virtual;
  }

  private getAcquisitionSessionAndApi(
    trackId?: TrackId,
  ): { readonly envId: EnvironmentId; readonly api: GraceApiClient } | null {
    const cap = this.getCapabilitySessionAndApi("acquisition");
    if (cap) return cap;
    if (trackId !== undefined) {
      const origin = this.getTrackOrigin(trackId);
      if (origin.environmentId !== LOCAL_ENVIRONMENT_ID) {
        const session = this.remoteSessions.get(origin.environmentId);
        if (session?.config.token) {
          return { envId: origin.environmentId, api: session.api };
        }
      }
    }
    return null;
  }

  async playOnDemand(song: OnDemandCatalogSong): Promise<void> {
    const cap = this.getAcquisitionSessionAndApi();
    if (!cap) {
      this.emit({ statusMessage: "No connected server supports On Demand playback" });
      return;
    }
    const odId = normalizeOnDemandId(song.id);
    this.onDemandOrigins.set(odId, cap.envId);
    const track = this.ensureOnDemandEntry(song);
    if (!isOnDemandTrackId(track.id)) {
      this.playQueue([track], 0, "Library", true);
      return;
    }
    const directVideoId = youtubeVideoIdForCatalogSong(song);
    if (directVideoId) {
      const prev = this.state.onDemand[odId];
      const updatedEntry: OnDemandEntry = {
        ...(prev ?? {
          trackId: odId,
          artist: song.artist,
          title: song.title,
          album: song.album,
          durationMs: song.durationMs,
          streamCodec: "YouTube",
          upgradeStatus: "searching" as const,
        }),
        youtubeVideoId: directVideoId,
        youtubeCandidates:
          prev?.youtubeCandidates.length === 0 ? [] : (prev?.youtubeCandidates ?? []),
      };
      this.emit({
        onDemand: { ...this.state.onDemand, [odId]: updatedEntry },
        statusMessage: null,
      });
      this.playQueue([track], 0, "On Demand", true);
      void this.startUpgradePolling(song, odId);
      return;
    }
    this.emit({ statusMessage: `Matching ${song.title}...` });
    try {
      const match = await cap.api.matchOnDemandYoutube(song.artist, song.title, song.durationMs);
      const videoId = match.best?.id;
      if (!videoId) {
        this.emit({ statusMessage: "No playable audio stream found" });
        return;
      }
      const prev = this.state.onDemand[odId];
      const updatedEntry: OnDemandEntry = {
        ...(prev ?? {
          trackId: odId,
          artist: song.artist,
          title: song.title,
          album: song.album,
          durationMs: song.durationMs,
          streamCodec: "YouTube",
          upgradeStatus: "searching" as const,
        }),
        youtubeVideoId: videoId,
        youtubeCandidates: match.candidates,
      };
      this.emit({
        onDemand: { ...this.state.onDemand, [odId]: updatedEntry },
        statusMessage: null,
      });
      this.playQueue([track], 0, "On Demand", true);
      void this.startUpgradePolling(song, odId);
    } catch (error) {
      this.emit({
        statusMessage: error instanceof Error ? error.message : "On Demand playback failed",
      });
    }
  }

  async toggleOnDemandFavorite(song: OnDemandCatalogSong): Promise<void> {
    const cap = this.getAcquisitionSessionAndApi();
    const track = this.ensureOnDemandEntry(song);
    const odId = track.id;
    if (cap) this.onDemandOrigins.set(odId, cap.envId);
    if (!isOnDemandTrackId(odId)) {
      await this.toggleFavorite(odId);
      return;
    }
    if (this.state.favoriteIds.has(odId)) {
      await this.toggleFavorite(odId);
      return;
    }
    if (!cap) return;

    const session = this.remoteSessions.get(cap.envId);
    if (session) {
      session.favoriteIds.add(odId);
      session.favoriteAddedAtMs.set(odId, Date.now());
      this.persistSessionFavorites(cap.envId, session);
    }
    this.emitMergedState();

    try {
      let videoId = this.state.onDemand[odId]?.youtubeVideoId ?? youtubeVideoIdForCatalogSong(song);
      if (!videoId) {
        const match = await cap.api.matchOnDemandYoutube(song.artist, song.title, song.durationMs);
        videoId = match.best?.id;
        if (videoId) {
          const prev = this.state.onDemand[odId];
          if (prev) {
            this.emit({
              onDemand: {
                ...this.state.onDemand,
                [odId]: {
                  ...prev,
                  youtubeVideoId: videoId,
                  youtubeCandidates: match.candidates,
                },
              },
            });
          }
        }
      }
      if (videoId) {
        await cap.api.saveOnDemandTrack({
          trackId: odId,
          title: song.title,
          artist: song.artist,
          album: song.album,
          durationMs: song.durationMs,
          youtubeVideoId: videoId,
          ...(song.artworkUrl || song.artworkThumbUrl
            ? { artworkUrl: song.artworkUrl ?? song.artworkThumbUrl }
            : {}),
          favorite: true,
        });
        void this.syncEnvironment(cap.envId);
      }
      void this.startUpgradePolling(song, odId);
    } catch {
      // Keep optimistic favorite.
    }
  }

  private stopUpgradePolling(odId: string): void {
    const existingTimer = this.upgradeTimers.get(odId);
    if (existingTimer) clearInterval(existingTimer);
    this.upgradeTimers.delete(odId);
  }

  private nextUpgradeGen(odId: string): number {
    const next = (this.upgradeRequestGen.get(odId) ?? 0) + 1;
    this.upgradeRequestGen.set(odId, next);
    return next;
  }

  private ensureUpgradePolling(odId: TrackId): void {
    if (this.upgradeTimers.has(odId) || this.disposed) return;
    const cap = this.getAcquisitionSessionAndApi(odId);
    if (!cap) return;
    const pollGen = this.upgradeRequestGen.get(odId) ?? 0;
    let consecutiveErrors = 0;
    const timer = setInterval(() => {
      if (this.disposed || (this.upgradeRequestGen.get(odId) ?? 0) !== pollGen) {
        this.stopUpgradePolling(odId);
        return;
      }
      void cap.api
        .getOnDemandUpgradeStatus(odId)
        .then((job) => {
          if ((this.upgradeRequestGen.get(odId) ?? 0) !== pollGen) return;
          consecutiveErrors = 0;
          if (job === null) {
            this.stopUpgradePolling(odId);
            const existing = this.state.onDemand[odId];
            if (existing && existing.upgradeStatus !== "ready") {
              this.applyUpgradeJob(odId, { status: "no_match" }, cap.envId);
            }
            return;
          }
          this.applyUpgradeJob(odId, job, cap.envId);
          if (job.status === "ready" || job.status === "failed" || job.status === "no_match") {
            this.stopUpgradePolling(odId);
          }
        })
        .catch(() => {
          consecutiveErrors += 1;
          if (consecutiveErrors >= 5) {
            this.stopUpgradePolling(odId);
          }
        });
    }, 2_000);
    this.upgradeTimers.set(odId, timer);
  }

  private async startUpgradePolling(
    song: OnDemandCatalogSong,
    odId: TrackId,
    requestGen?: number,
    searchQuery?: string,
  ): Promise<void> {
    if (this.upgradeTimers.has(odId)) return;
    const cap = this.getAcquisitionSessionAndApi(odId);
    if (!cap) return;
    this.onDemandOrigins.set(odId, cap.envId);
    const gen = requestGen ?? this.nextUpgradeGen(odId);
    try {
      const trimmedQuery = searchQuery?.trim() ?? "";
      const initial = await cap.api.startOnDemandUpgrade({
        trackId: odId,
        artist: song.artist,
        title: song.title,
        album: song.album,
        durationMs: song.durationMs,
        ...(song.artworkUrl ? { artworkUrl: song.artworkUrl } : {}),
        ...(trimmedQuery.length > 0 ? { searchQuery: trimmedQuery } : {}),
      });
      if ((this.upgradeRequestGen.get(odId) ?? 0) !== gen) return;
      this.applyUpgradeJob(odId, initial, cap.envId);
      if (
        initial.status === "ready" ||
        initial.status === "failed" ||
        initial.status === "no_match"
      ) {
        return;
      }
    } catch {
      if ((this.upgradeRequestGen.get(odId) ?? 0) === gen) {
        this.applyUpgradeJob(
          odId,
          {
            status: "failed",
            error: "Could not start lossless upgrade",
          },
          cap.envId,
        );
      }
      return;
    }

    if ((this.upgradeRequestGen.get(odId) ?? 0) === gen) {
      this.ensureUpgradePolling(odId);
    }
  }

  private scopeUpgradedTrack(track: Track, ownerEnvId: EnvironmentId): Track {
    const scopedUpgradedId = scopedTrackIdForEnvironment(
      ownerEnvId,
      track.id,
      this.primaryRemoteEnvId,
    );
    return scopedUpgradedId === track.id ? track : { ...track, id: scopedUpgradedId };
  }

  private replaceNonPlayingQueuedTrack(previousId: TrackId, replacement: Track): boolean {
    if (!isOnDemandTrackId(previousId) || replacement.id === previousId) return false;
    let changed = false;
    const nextQueue = this.state.queue.map((item, idx) => {
      if (item.id === previousId && idx !== this.state.queueIndex) {
        changed = true;
        return replacement;
      }
      return item;
    });
    if (!changed) return false;
    if (this.state.currentTrack?.id !== previousId) {
      this.unshuffledQueue = this.unshuffledQueue.map((item) =>
        item.id === previousId ? replacement : item,
      );
    }
    this.emit({ queue: nextQueue });
    this.syncUpcomingAudioQueue(nextQueue, this.state.queueIndex);
    this.persistPlayback();
    this.schedulePushQueue();
    return true;
  }

  async replaceQueuedTrack(previousId: TrackId, replacement: Track): Promise<boolean> {
    if (!isOnDemandTrackId(previousId) || replacement.id === previousId) return false;
    const isCurrent = this.state.currentTrack?.id === previousId;
    const hasInQueue = this.state.queue.some((item) => item.id === previousId);
    if (!isCurrent && !hasInQueue) return false;

    const nextQueue = this.state.queue.map((item) => (item.id === previousId ? replacement : item));
    this.unshuffledQueue = this.unshuffledQueue.map((item) =>
      item.id === previousId ? replacement : item,
    );
    const nextCurrentTrack = isCurrent ? replacement : this.state.currentTrack;
    this.emit({ queue: nextQueue, currentTrack: nextCurrentTrack });

    if (isCurrent) {
      const targetIndex =
        this.state.queueIndex >= 0 && this.state.queueIndex < nextQueue.length
          ? this.state.queueIndex
          : Math.max(
              0,
              nextQueue.findIndex((item) => item.id === replacement.id),
            );
      const maxPos =
        replacement.durationMs > 500 ? replacement.durationMs - 500 : this.latestAudioPositionMs;
      const positionMs = Math.max(0, Math.min(this.latestAudioPositionMs, maxPos));
      const refs = nextQueue.map((t) => this.toAudioTrackRef(t));
      this.audio.setQueue(refs, targetIndex, positionMs, this.state.audio.isPlaying);
      this.nativeQueueLoaded = true;
      void this.loadLyricsForTrack(replacement);
    } else {
      this.syncUpcomingAudioQueue(nextQueue, this.state.queueIndex);
    }
    this.persistPlayback();
    this.schedulePushQueue();
    return true;
  }

  async switchOnDemandToLibrary(trackId: TrackId): Promise<boolean> {
    const entry = this.state.onDemand[trackId];
    if (entry?.upgradedTrack === undefined) return false;
    return this.replaceQueuedTrack(trackId, entry.upgradedTrack);
  }

  private applyUpgradeJob(
    trackId: string,
    job: {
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
    },
    ownerEnvId?: EnvironmentId,
  ): void {
    const existing = this.state.onDemand[trackId];
    if (!existing) return;
    const targetEnvId = ownerEnvId ?? this.getTrackOrigin(trackId as TrackId).environmentId;
    const upgradedTrack = job.track ? this.scopeUpgradedTrack(job.track, targetEnvId) : undefined;
    const updated: OnDemandEntry = {
      ...existing,
      upgradeStatus: job.status,
      ...(job.codec ? { upgradeCodec: job.codec } : {}),
      ...(job.filename ? { upgradeFilename: job.filename } : {}),
      ...(job.transferStatus ? { upgradeTransferStatus: job.transferStatus } : {}),
      ...(job.bytesTransferred !== undefined
        ? { upgradeBytesTransferred: job.bytesTransferred }
        : {}),
      ...(job.totalBytes !== undefined ? { upgradeTotalBytes: job.totalBytes } : {}),
      ...(job.progress !== undefined ? { upgradeProgress: job.progress } : {}),
      ...(job.candidateIndex !== undefined ? { upgradeAttempt: job.candidateIndex } : {}),
      ...(job.candidateCount !== undefined ? { upgradeTotalAttempts: job.candidateCount } : {}),
      ...(upgradedTrack ? { upgradedTrack } : {}),
      ...(job.error ? { upgradeError: job.error } : {}),
    };
    this.emit({ onDemand: { ...this.state.onDemand, [trackId]: updated } });
    if (job.status === "ready" && upgradedTrack) {
      const oldId = trackId as TrackId;
      this.replaceNonPlayingQueuedTrack(oldId, upgradedTrack);
      if (this.offline && this.state.pinnedTrackIds.has(oldId) && upgradedTrack.id !== oldId) {
        void this.pinTrack(upgradedTrack)
          .then(() => {
            if (this.state.pinnedTrackIds.has(upgradedTrack.id)) {
              return this.unpinTrack(oldId);
            }
            return undefined;
          })
          .catch(() => {});
      }
      if (targetEnvId !== LOCAL_ENVIRONMENT_ID) {
        void this.syncEnvironment(targetEnvId);
      } else {
        void this.syncAll();
      }
    }
  }

  async searchOnDemandYoutubeCandidates(trackId: TrackId, query: string): Promise<void> {
    if (!isOnDemandTrackId(trackId)) return;
    const trimmed = query.trim();
    if (!trimmed) return;
    const cap = this.getAcquisitionSessionAndApi(trackId);
    if (!cap) return;
    this.onDemandOrigins.set(trackId, cap.envId);
    const results = await cap.api.searchOnDemandYoutube(trimmed).catch(() => null);
    if (results === null) return;
    const current = this.state.onDemand[trackId];
    if (!current) return;
    this.emit({
      onDemand: {
        ...this.state.onDemand,
        [trackId]: { ...current, youtubeCandidates: results },
      },
    });
  }

  async loadOnDemandCandidates(track: Track): Promise<void> {
    if (!isOnDemandTrackId(track.id)) return;
    const cap = this.getAcquisitionSessionAndApi(track.id);
    if (!cap) return;
    const odId = track.id;
    this.onDemandOrigins.set(odId, cap.envId);
    const existing = this.state.onDemand[odId];
    const baseEntry: OnDemandEntry = existing ?? {
      trackId: odId,
      artist: track.artist,
      title: track.title,
      album: track.album,
      durationMs: track.durationMs,
      ...(track.coverHash ? { artworkUrl: track.coverHash } : {}),
      ...(youtubeVideoIdForRawId(odId) ? { youtubeVideoId: youtubeVideoIdForRawId(odId)! } : {}),
      youtubeCandidates: [],
      streamCodec: "YouTube",
      upgradeStatus: "no_match",
    };
    if (!existing) {
      this.emit({ onDemand: { ...this.state.onDemand, [odId]: baseEntry } });
    }

    const requestGen = this.upgradeRequestGen.get(odId) ?? 0;
    const [matchResult, upgradeResult] = await Promise.all([
      cap.api.matchOnDemandYoutube(track.artist, track.title, track.durationMs).catch(() => null),
      cap.api.getOnDemandUpgradeStatus(odId).catch(() => null),
    ]);

    const current = this.state.onDemand[odId] ?? baseEntry;
    const upgradeFresh = (this.upgradeRequestGen.get(odId) ?? 0) === requestGen;
    const scopedUpgradeTrack =
      upgradeFresh && upgradeResult?.track
        ? this.scopeUpgradedTrack(upgradeResult.track, cap.envId)
        : undefined;
    const nextEntry: OnDemandEntry = {
      ...current,
      ...(matchResult
        ? {
            youtubeCandidates: matchResult.candidates,
            ...(current.youtubeVideoId
              ? {}
              : matchResult.best?.id
                ? { youtubeVideoId: matchResult.best.id }
                : {}),
          }
        : {}),
      ...(upgradeFresh
        ? upgradeResult
          ? {
              upgradeStatus: upgradeResult.status,
              ...(upgradeResult.codec ? { upgradeCodec: upgradeResult.codec } : {}),
              ...(upgradeResult.filename ? { upgradeFilename: upgradeResult.filename } : {}),
              ...(upgradeResult.transferStatus
                ? { upgradeTransferStatus: upgradeResult.transferStatus }
                : {}),
              ...(upgradeResult.bytesTransferred !== undefined
                ? { upgradeBytesTransferred: upgradeResult.bytesTransferred }
                : {}),
              ...(upgradeResult.totalBytes !== undefined
                ? { upgradeTotalBytes: upgradeResult.totalBytes }
                : {}),
              ...(upgradeResult.progress !== undefined
                ? { upgradeProgress: upgradeResult.progress }
                : {}),
              ...(upgradeResult.candidateIndex !== undefined
                ? { upgradeAttempt: upgradeResult.candidateIndex }
                : {}),
              ...(upgradeResult.candidateCount !== undefined
                ? { upgradeTotalAttempts: upgradeResult.candidateCount }
                : {}),
              ...(scopedUpgradeTrack ? { upgradedTrack: scopedUpgradeTrack } : {}),
              ...(upgradeResult.error ? { upgradeError: upgradeResult.error } : {}),
            }
          : current.upgradeStatus === "searching" ||
              current.upgradeStatus === "downloading" ||
              current.upgradeStatus === "importing"
            ? { upgradeStatus: "no_match" as const }
            : {}
        : {}),
    };
    this.emit({ onDemand: { ...this.state.onDemand, [odId]: nextEntry } });

    if (upgradeFresh && upgradeResult?.status === "ready" && scopedUpgradeTrack) {
      this.replaceNonPlayingQueuedTrack(odId, scopedUpgradeTrack);
    }

    if (
      upgradeFresh &&
      upgradeResult &&
      (upgradeResult.status === "searching" ||
        upgradeResult.status === "downloading" ||
        upgradeResult.status === "importing")
    ) {
      this.ensureUpgradePolling(odId);
    }
  }

  async selectOnDemandCandidate(trackId: TrackId, videoId: string): Promise<void> {
    const existing = this.state.onDemand[trackId];
    const candidate = existing?.youtubeCandidates.find((item) => item.id === videoId);
    const queueTrack =
      this.state.queue.find((t) => t.id === trackId) ??
      this.state.tracks.find((t) => t.id === trackId);
    const updatedEntry: OnDemandEntry = existing
      ? {
          ...existing,
          youtubeVideoId: videoId,
          ...(candidate && candidate.durationMs > 0 ? { durationMs: candidate.durationMs } : {}),
        }
      : {
          trackId,
          artist: queueTrack?.artist ?? "",
          title: queueTrack?.title ?? "",
          album: queueTrack?.album ?? "",
          durationMs:
            candidate && candidate.durationMs > 0
              ? candidate.durationMs
              : (queueTrack?.durationMs ?? 0),
          ...(queueTrack?.coverHash ? { artworkUrl: queueTrack.coverHash } : {}),
          youtubeVideoId: videoId,
          youtubeCandidates: [],
          streamCodec: "YouTube",
          upgradeStatus: "no_match",
        };
    this.emit({ onDemand: { ...this.state.onDemand, [trackId]: updatedEntry } });

    const inQueueIdx = this.state.queue.findIndex((t) => t.id === trackId);
    if (inQueueIdx >= 0) {
      const refs = this.state.queue.map((t) => this.toAudioTrackRef(t));
      if (inQueueIdx === this.state.queueIndex) {
        this.audio.setQueue(
          refs,
          this.state.queueIndex,
          this.latestAudioPositionMs,
          this.state.audio.isPlaying,
        );
      } else {
        this.syncUpcomingAudioQueue(this.state.queue, this.state.queueIndex);
      }
    }

    const isSaved =
      this.state.favoriteIds.has(trackId) || this.state.tracks.some((t) => t.id === trackId);
    const cap = this.getAcquisitionSessionAndApi(trackId);
    if (cap && isSaved) {
      await cap.api
        .saveOnDemandTrack({
          trackId,
          title: updatedEntry.title,
          artist: updatedEntry.artist,
          album: updatedEntry.album,
          durationMs: updatedEntry.durationMs,
          youtubeVideoId: videoId,
          ...(updatedEntry.artworkUrl ? { artworkUrl: updatedEntry.artworkUrl } : {}),
          favorite: this.state.favoriteIds.has(trackId),
        })
        .catch(() => {});
    }
  }

  async startOnDemandUpgrade(track: Track): Promise<void> {
    await this.retryOnDemandUpgrade(track);
  }

  async retryOnDemandUpgrade(track: Track, searchQuery?: string): Promise<void> {
    if (!isOnDemandTrackId(track.id)) return;
    const cap = this.getAcquisitionSessionAndApi(track.id);
    if (!cap) return;
    const odId = track.id;
    this.onDemandOrigins.set(odId, cap.envId);
    this.stopUpgradePolling(odId);
    const gen = this.nextUpgradeGen(odId);
    const prev = this.state.onDemand[odId];
    const nextEntry: OnDemandEntry = {
      trackId: odId,
      artist: prev?.artist ?? track.artist,
      title: prev?.title ?? track.title,
      album: prev?.album ?? track.album,
      durationMs: prev?.durationMs ?? track.durationMs,
      ...(prev?.artworkUrl
        ? { artworkUrl: prev.artworkUrl }
        : track.coverHash
          ? { artworkUrl: track.coverHash }
          : {}),
      ...(prev?.youtubeVideoId ? { youtubeVideoId: prev.youtubeVideoId } : {}),
      youtubeCandidates: prev?.youtubeCandidates ?? [],
      streamCodec: prev?.streamCodec ?? "YouTube",
      upgradeStatus: "searching",
    };
    this.emit({ onDemand: { ...this.state.onDemand, [odId]: nextEntry } });
    await this.startUpgradePolling(
      {
        id: odId,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
        ...(track.coverHash ? { artworkUrl: track.coverHash } : {}),
      },
      odId,
      gen,
      searchQuery,
    );
  }

  private readLocalLyrics(trackId: string): LyricsDocument | null {
    const raw = this.offline?.getLocalLyrics?.(trackId);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as LyricsDocument;
    } catch {
      return null;
    }
  }

  async fetchLyrics(track: Track): Promise<void> {
    await this.loadLyricsForTrack(track);
  }

  async loadLyricsForTrack(track: Track): Promise<void> {
    this.loadedLyricsTrackId = track.id;
    const origin = this.getTrackOrigin(track.id);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      const localDoc = this.readLocalLyrics(origin.rawTrackId) ?? this.readLocalLyrics(track.id);
      if (localDoc) {
        this.emit({
          lyrics: localDoc,
          lyricsStatus: localDoc.lines.length > 0 ? "ready" : "absent",
        });
      } else {
        this.emit({ lyrics: null, lyricsStatus: "absent" });
      }
      return;
    }

    const session = this.remoteSessions.get(origin.environmentId);
    if (session?.status === "offline" || this.state.syncStatus === "offline") {
      const localDoc = this.readLocalLyrics(track.id);
      if (localDoc) {
        this.emit({
          lyrics: localDoc,
          lyricsStatus: localDoc.lines.length > 0 ? "ready" : "absent",
        });
        return;
      }
    }

    const api = session?.api;
    if (!api) {
      this.emit({ lyrics: null, lyricsStatus: "absent" });
      return;
    }

    this.emit({ lyrics: null, lyricsStatus: "loading" });
    try {
      let doc: LyricsDocument | null = null;
      if (isOnDemandTrackId(origin.rawTrackId)) {
        doc = await api.getOnDemandLyrics({
          trackId: origin.rawTrackId,
          artist: track.artist,
          title: track.title,
          album: track.album,
          durationMs: track.durationMs,
        });
      } else {
        doc = await api.getLyrics(origin.rawTrackId);
      }
      if (this.state.currentTrack?.id !== track.id) return;
      if (doc && this.state.pinnedTrackIds.has(track.id)) {
        this.offline?.saveLocalLyrics?.(track.id, JSON.stringify(doc));
      }
      this.emit({
        lyrics: doc,
        lyricsStatus: doc && doc.lines.length > 0 ? "ready" : "absent",
      });
    } catch {
      if (this.state.currentTrack?.id !== track.id) return;
      const localDoc = this.readLocalLyrics(track.id);
      if (localDoc) {
        this.emit({
          lyrics: localDoc,
          lyricsStatus: localDoc.lines.length > 0 ? "ready" : "absent",
        });
        return;
      }
      this.emit({ lyrics: null, lyricsStatus: "error" });
    }
  }

  updateLyricsPrefs(patch: Partial<LyricsDisplayPrefs>): void {
    const next = { ...this.state.lyricsPrefs, ...patch };
    writeStoredLyricsPrefs(this.storage, next);
    this.emit({ lyricsPrefs: next });
  }

  setLyricsOffsetMs(offsetMs: number): void {
    this.emit({ lyricsOffsetMs: clampLyricsOffsetMs(offsetMs) });
    this.persistPlayback();
  }

  async pinTrack(track: Track): Promise<void> {
    if (!this.offline) return;
    if (this.getTrackOrigin(track.id).environmentId === LOCAL_ENVIRONMENT_ID) return;
    if (this.state.pinnedTrackIds.has(track.id) || this.state.pinningTrackIds.has(track.id)) {
      return;
    }
    const pinning = new Set(this.state.pinningTrackIds);
    pinning.add(track.id);
    this.emit({ pinningTrackIds: pinning });
    try {
      await this.pinTrackAssets(track);
      const nextPinned = new Set(this.state.pinnedTrackIds);
      nextPinned.add(track.id);
      const nextPinning = new Set(this.state.pinningTrackIds);
      nextPinning.delete(track.id);
      let nextUnavailable = this.state.unavailableTrackIds;
      if (nextUnavailable.has(track.id)) {
        const copy = new Set(nextUnavailable);
        copy.delete(track.id);
        nextUnavailable = copy;
      }
      this.emit({
        pinnedTrackIds: nextPinned,
        pinningTrackIds: nextPinning,
        ...(nextUnavailable !== this.state.unavailableTrackIds
          ? { unavailableTrackIds: nextUnavailable }
          : {}),
      });
    } catch (error) {
      const nextPinning = new Set(this.state.pinningTrackIds);
      nextPinning.delete(track.id);
      this.emit({
        pinningTrackIds: nextPinning,
        statusMessage: error instanceof Error ? error.message : "Download failed",
      });
    }
  }

  async unpinTrack(trackId: TrackId): Promise<void> {
    if (!this.offline || !this.state.pinnedTrackIds.has(trackId)) return;
    await this.offline.unpinTrack(trackId);
    const next = new Set(this.state.pinnedTrackIds);
    next.delete(trackId);
    delete this.pinRevisions[trackId];
    this.persistPinRevisions();
    let nextUnavailable = this.state.unavailableTrackIds;
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId !== LOCAL_ENVIRONMENT_ID) {
      const session = this.remoteSessions.get(origin.environmentId);
      if (
        session &&
        isRemoteEnvUnavailable(session.status) &&
        !this.localDuplicateMap.has(trackId) &&
        !nextUnavailable.has(trackId)
      ) {
        const copy = new Set(nextUnavailable);
        copy.add(trackId);
        nextUnavailable = copy;
      }
    }
    this.emit({
      pinnedTrackIds: next,
      ...(nextUnavailable !== this.state.unavailableTrackIds
        ? { unavailableTrackIds: nextUnavailable }
        : {}),
    });
  }

  async togglePinTrack(track: Track): Promise<void> {
    if (!this.offline) return;
    if (this.state.pinnedTrackIds.has(track.id)) {
      await this.unpinTrack(track.id);
      return;
    }
    await this.pinTrack(track);
  }
}

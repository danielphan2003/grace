// @effect-diagnostics globalTimers:off globalDate:off globalRandom:off -- shared Grace reactive client store managing multi-environment sync, playback, On Demand, lyrics, and offline pins.
import * as Predicate from "effect/Predicate";
import type {
  AlbumMetadataResponse,
  ApplyTrackLyricsRequest,
  ApplyTrackLyricsResponse,
  ApplyTrackMetadataRequest,
  ApplyTrackMetadataResponse,
  ArtistDetailResponse,
  CoverUpgradeStatus,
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
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  PlaybackSkipSource,
  PlaybackTelemetryEvent,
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
  WsServerMessage,
} from "@grace/contracts";
import {
  applyTieredShuffle,
  shouldKeepLiveConnection,
  type DomainRepeatMode,
  type ShuffleConfig,
  type ShuffleScoreVectors,
  type SkipFrequencyReport,
  type TrackSkipPrediction,
  type TrackSuggestion,
} from "@grace/domain";
import { GraceApiClient, GraceHttpError, type SimilarTracksResponse } from "./api.ts";
import { CatalogPersistence } from "./catalogPersistence.ts";
import { isYoutubeDurationMismatch } from "./youtubeDuration.ts";
import { createGraceRpcClient, type GraceRpcClient } from "./rpcClient.ts";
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
  isRemoteEnvUnavailable,
  LOCAL_ENVIRONMENT_CAPABILITIES,
  LOCAL_ENVIRONMENT_ID,
  mergeEnvironmentCapabilities,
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
  GraceAbortSignal,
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

import {
  audioRevisionOf,
  isInvalidCapabilitiesError,
  isOnDemandTrackId,
  type LyricsDisplayPrefs,
  type OnDemandCatalogSong,
  type OnDemandEntry,
  parseEnvironmentCapabilities,
  parseLyricsDocument,
  parseMusicMemory,
  parseWsServerMessage,
} from "./parsers.ts";
import {
  clampLyricsOffsetMs,
  readStoredLyricsPrefs,
  readStoredShuffleConfig,
  shuffleTracksWithConfig,
  STORAGE_FAVORITE_TIMESTAMPS,
  writeStoredLyricsPrefs,
  writeStoredShuffleConfig,
} from "./prefs.ts";
import {
  encodeFavoriteJournalEntry,
  favoriteJournalStorageKey,
  favoriteSnapshotStorageKey,
  FAVORITE_JOURNAL_CHECKPOINT_BYTES,
  FAVORITE_JOURNAL_CHECKPOINT_ENTRIES,
  FAVORITE_JOURNAL_COMPACT_BYTES,
  FAVORITE_JOURNAL_COMPACT_DELAY_MS,
  FAVORITE_JOURNAL_COMPACT_ENTRIES,
  pruneFavoriteJournalEntries,
  readFavoriteJournal,
  readFavoriteJournalMeta,
  readFavoriteSnapshot,
  removeFavoriteJournal,
  removeStaleFavoriteJournal,
  replayFavoriteJournal,
  writeFavoriteJournalEntry,
  writeFavoriteJournalMeta,
  writeFavoriteSnapshot,
  type FavoriteJournalRecord,
  type FavoriteJournalReplace,
} from "./favoritePersistence.ts";
import {
  MAP_DELETED,
  mapWithChanges,
  orderedSetAdd,
  orderedSetDelete,
  rawFavoriteIdForSessionScoped,
  StoreFavoriteSet,
} from "./favoriteSet.ts";
import { nextReconnectDelayMs } from "./reconnect.ts";
import { foldSearchText } from "./search.ts";
import { collationTrackSortKey } from "./sortKeys.ts";
import {
  buildRelayVirtualServerUrl,
  createRelayGraceFetch,
  createRelayWebSocket,
  normalizeRelayConfig,
  type RelayConfig,
} from "./relayTransport.ts";
import {
  PlaybackTelemetryEngine,
  type FederatedSyncResult,
  type PlaybackMlStatus,
} from "./telemetry.ts";

import {
  DEFAULT_GRACE_SERVER_URL,
  EMPTY_TRACK_ID_SET,
  MAX_PENDING_PLAYS,
  PROVISIONAL_ENV_PREFIX,
  PROVISIONAL_PRIMARY_ENV_ID,
  SCOPED_REMOTE_STORAGE_SUFFIXES,
  STORAGE_CATALOG,
  STORAGE_CELLULAR_LOSSLESS,
  STORAGE_CONNECTION,
  STORAGE_CURSOR,
  STORAGE_FAVORITES,
  STORAGE_MEMORIES,
  STORAGE_PENDING_FAVORITES,
  STORAGE_PENDING_PLAYS,
  STORAGE_PIN_REVISIONS,
  STORAGE_PLAYBACK,
  STORAGE_RECENT,
  STORAGE_REPLAY_GAIN,
  compareTrackTitles,
  displayNameForServerUrl,
  indexTracks,
  isAuthError,
  isProvisionalEnvId,
  makeVirtualTrack,
  normalizeGraceServerUrl,
  normalizeOnDemandId,
  onDemandUpgradeEntryFields,
  readFavoriteTimestampsByKey,
  readJson,
  sessionStorageKey,
  youtubeVideoIdForCatalogSong,
  youtubeVideoIdForRawId,
  type GraceClientSnapshot,
  type GraceClientStoreOptions,
  type OnDemandUpgradeJobFields,
  type PendingPlayEvent,
  type RemoteEnvSession,
  type ServerProbeResult,
} from "./storeSupport.ts";
export type {
  GraceClientSnapshot,
  GraceClientStoreOptions,
  ServerProbeResult,
} from "./storeSupport.ts";

const CATALOG_PERSIST_DEBOUNCE_MS = 250;
const PIN_REVISIONS_FLUSH_DEBOUNCE_MS = 500;
const TRACK_DELTA_FULL_REBUILD_THRESHOLD = 1024;
const DEFAULT_OFFLINE_REPLAY_CONCURRENCY = 16;
const MAX_OFFLINE_REPLAY_CONCURRENCY = 16;

const normalizeOfflineReplayConcurrency = (
  concurrency: number | undefined,
  mode: "concurrent" | "serial" | undefined,
): number => {
  if (mode === "serial") return 1;
  if (concurrency === undefined || Number.isNaN(concurrency)) {
    return DEFAULT_OFFLINE_REPLAY_CONCURRENCY;
  }
  if (!Number.isFinite(concurrency)) {
    return concurrency > 0 ? MAX_OFFLINE_REPLAY_CONCURRENCY : 1;
  }
  return Math.max(1, Math.min(MAX_OFFLINE_REPLAY_CONCURRENCY, Math.floor(concurrency)));
};

let clientPlayIdSeq = 0;

const randomClientPlaySuffix = (): string => {
  try {
    const maybeCrypto = (
      globalThis as {
        readonly crypto?: { readonly getRandomValues?: (arr: Uint32Array) => Uint32Array };
      }
    ).crypto;
    if (typeof maybeCrypto?.getRandomValues === "function") {
      const buf = new Uint32Array(1);
      maybeCrypto.getRandomValues(buf);
      return (buf[0]! ^ clientPlayIdSeq).toString(36);
    }
  } catch {
    // Fall back to the monotonic sequence below.
  }
  return "";
};

const makeClientPlayId = (playedAtMs: number): string => {
  clientPlayIdSeq += 1;
  return `play_${playedAtMs.toString(36)}_${clientPlayIdSeq.toString(36)}_${randomClientPlaySuffix()}`;
};

const makeFallbackPlayId = (trackId: TrackId, playedAtMs: number, positionMs: number): string =>
  `legacy_${trackId}_${playedAtMs.toString(36)}_${positionMs.toString(36)}`;

const runWithConcurrency = async <T>(
  items: ReadonlyArray<T>,
  concurrency: number,
  run: (item: T) => Promise<void>,
  shouldCancel?: () => boolean,
): Promise<void> => {
  let next = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const worker = async (): Promise<void> => {
    while (true) {
      if (shouldCancel?.()) return;
      const index = next;
      next += 1;
      if (index >= items.length) return;
      await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
};

interface KeyedTrackSortEntry {
  readonly track: Track;
  readonly key: string | null;
}

const compareKeyedTracks = (
  a: Track,
  aKey: string | null,
  b: Track,
  bKey: string | null,
): number => {
  if (aKey !== null && bKey !== null) {
    if (aKey !== bKey) return aKey < bKey ? -1 : 1;
  } else {
    const byTitle = compareTrackTitles(a, b);
    if (byTitle !== 0) return byTitle;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

const sortTracksForCatalog = (tracks: ReadonlyArray<Track>): Array<Track> => {
  const entries = new Array<KeyedTrackSortEntry>(tracks.length);
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    entries[i] = { track, key: collationTrackSortKey(track) };
  }
  entries.sort((a, b) => compareKeyedTracks(a.track, a.key, b.track, b.key));
  const sorted = new Array<Track>(entries.length);
  for (let i = 0; i < entries.length; i += 1) sorted[i] = entries[i]!.track;
  return sorted;
};

const compareTracksForSort = (a: Track, b: Track): number => {
  const byTitle = compareTrackTitles(a, b);
  if (byTitle !== 0) return byTitle;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

const findTrackInsertionIndex = (tracks: ReadonlyArray<Track>, track: Track): number => {
  let low = 0;
  let high = tracks.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareTracksForSort(tracks[mid]!, track) <= 0) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
};

const isTracksSorted = (tracks: ReadonlyArray<Track>): boolean => {
  if (tracks.length < 2) return true;
  let previous = tracks[0]!;
  let previousKey = collationTrackSortKey(previous);
  for (let i = 1; i < tracks.length; i += 1) {
    const current = tracks[i]!;
    const currentKey = collationTrackSortKey(current);
    const compared = compareKeyedTracks(previous, previousKey, current, currentKey);
    if (compared > 0) return false;
    previous = current;
    previousKey = currentKey;
  }
  return true;
};

const sameMusicMemories = (
  left: ReadonlyArray<MusicMemory>,
  right: ReadonlyArray<MusicMemory>,
): boolean => {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.id !== b.id ||
      a.userId !== b.userId ||
      a.trackId !== b.trackId ||
      a.recognizedTitle !== b.recognizedTitle ||
      a.recognizedArtist !== b.recognizedArtist ||
      a.heardAtMs !== b.heardAtMs ||
      a.placeLabel !== b.placeLabel ||
      a.note !== b.note ||
      a.source !== b.source
    ) {
      return false;
    }
  }
  return true;
};

interface SessionTrackState {
  tracks: ReadonlyArray<Track>;
  readonly byId: Map<TrackId, Track>;
  sorted: boolean;
}

interface TrackDeltaHint {
  readonly upsertedTracks: ReadonlyMap<TrackId, Track>;
  readonly removedTrackIds: ReadonlySet<TrackId>;
}

interface MergedFavorites {
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
}

interface LoadedFavoriteScope {
  readonly favoriteIds: ReadonlyArray<TrackId>;
  readonly favoriteAddedAtMs: Map<TrackId, number>;
  readonly snapshotPresent: boolean;
  readonly snapshotCorrupt: boolean;
  readonly legacyPresent: boolean;
  readonly journalEpoch: number;
  readonly journalBaseSeq: number;
  readonly journalEntries: number;
  readonly journalBytes: number;
  readonly journalMaxSeq: number;
  readonly journalCorrupt: boolean;
  readonly journalBaselineCorrupt: boolean;
  readonly journalOverflow: boolean;
  readonly journalStaleEpoch: boolean;
}

interface FavoritePersistenceState {
  epoch: number;
  baseSeq: number;
  seq: number;
  totalEntries: number;
  totalBytes: number;
  compactionAttempted: boolean;
  readonly pendingEntries: Array<{ seq: number | null; payload: string }>;
  dirty: boolean;
  compactionTimer: unknown;
  legacyUnmigrated: boolean;
}

interface FavoritePersistenceScope {
  envId: EnvironmentId;
  readonly local: boolean;
  isPrimary: boolean;
  favoriteIds: Set<TrackId>;
  order: ReadonlySet<TrackId>;
  favoriteAddedAtMs: Map<TrackId, number>;
  readonly state: FavoritePersistenceState;
}

function hasSession(
  session: RemoteEnvSession | undefined,
): session is RemoteEnvSession & { config: { authKind: "cookie" } | { token: string } } {
  return session?.config.authKind === "cookie" || Boolean(session?.config.token);
}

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
    readonly tracksById: Map<TrackId, Track>;
    readonly searchIndex: Map<TrackId, string>;
    readonly trackOrigins: Map<TrackId, TrackOrigin>;
    readonly trackEnvironments: Map<TrackId, EnvironmentId>;
    readonly localDuplicateMap: Map<TrackId, TrackId>;
  } | null = null;
  private sessionTrackStates = new WeakMap<RemoteEnvSession, SessionTrackState>();
  private favoritesVersion = 0;
  private cachedFavoritesKey: string | null = null;
  private cachedFavorites: MergedFavorites | null = null;
  private cachedMemoriesInputs: Array<readonly [EnvironmentId, ReadonlyArray<MusicMemory>]> | null =
    null;
  private cachedMemoriesPrimary: EnvironmentId | null = null;
  private cachedMemoriesValue: ReadonlyArray<MusicMemory> | null = null;
  private cachedPlaylistsInputs: Array<
    readonly [EnvironmentId, readonly LibraryPlaylist[]]
  > | null = null;
  private cachedPlaylistsPrimary: EnvironmentId | null = null;
  private cachedPlaylistsValue: readonly LibraryPlaylist[] | null = null;
  private pendingCatalogEnvIds = new Set<EnvironmentId>();
  private catalogPersistences = new Map<EnvironmentId, CatalogPersistence>();
  private catalogFlushTimer: unknown = undefined;
  private favoriteScopes = new Map<EnvironmentId, FavoritePersistenceScope>();
  private unavailableTracksCache: {
    readonly primaryRemoteEnvId: EnvironmentId | null;
    readonly pinnedTrackIds: ReadonlySet<TrackId>;
    readonly localDuplicateMap: ReadonlyMap<TrackId, TrackId>;
    readonly unavailableSessions: ReadonlyArray<
      readonly [EnvironmentId, EnvironmentConnectionStatus, ReadonlyArray<Track>]
    >;
    readonly unavailableTrackIds: ReadonlySet<TrackId>;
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
  private autoPlayIntent = false;
  private pendingTrackGuard: {
    readonly trackId: string;
    readonly previousTrackId: string | null;
    readonly untilMs: number;
  } | null = null;
  private shuffleSeed = (Date.now() ^ Math.floor(Math.random() * 0x100000000)) >>> 0 || 1;
  private unshuffledQueue: ReadonlyArray<Track> = [];
  private prewarmedUrls = new Set<string>();
  private nativeQueueLoaded = false;
  private pinRevisions: Record<string, string> = {};
  private pinRevisionsFlushTimer: unknown = undefined;
  private pinRevisionsDirty = false;
  private pendingFavorites: Record<string, boolean> = {};
  private pendingPlays: Array<PendingPlayEvent> = [];
  private readonly offlineReplayConcurrency: number;
  private offlineReplayChain: Promise<void> = Promise.resolve();
  private readonly favoriteMutationChains = new Map<string, Promise<void>>();
  private readonly playMutationChains = new Map<string, Promise<void>>();
  private queueRevision = 0;
  private queueMembershipRevision = 0;
  private lastPersistedPositionMs = -1;
  private lastPositionPersistAtMs = 0;
  private pendingPlaybackRestore: {
    readonly queueIds: ReadonlyArray<string>;
    readonly queueIndex?: number;
    readonly currentTrackId?: string | null;
    readonly queueSourceLabel?: string;
    readonly positionMs?: number;
    readonly shuffle?: boolean;
    readonly repeatMode?: DomainRepeatMode;
    readonly lyricsOffsetMs?: number;
    readonly hasUnresolvedIds: boolean;
    readonly needsNativeLoad: boolean;
  } | null = null;
  private pushQueueTimer: unknown = undefined;
  private pushQueueStateTimer: unknown = undefined;
  private inFlightQueuePushCount = 0;
  private inFlightQueueStatePushCount = 0;
  private deferredRemoteQueue: {
    readonly remote: PlaybackQueueState;
    readonly trackLookup?: ReadonlyMap<TrackId, Track>;
  } | null = null;
  private deferredRemoteQueueState: PlaybackQueueStatePatch | null = null;
  private applyingRemoteQueue = false;
  private upgradeRequestGen = new Map<string, number>();
  private readonly telemetry: PlaybackTelemetryEngine;
  private lastKnownVolume: number | null = null;
  private pendingSkipSource: PlaybackSkipSource | null = null;
  private pendingNavDirection: "next" | "previous" | null = null;
  private telemetrySyncInFlight: Promise<boolean> | null = null;
  private telemetryFlushTimer: unknown = undefined;
  private cachedSuggestionsState: {
    readonly tracks: ReadonlyArray<Track>;
    readonly favoriteIds: ReadonlySet<TrackId>;
    readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
    readonly telemetryRevision: number;
    readonly mlSettings: PlaybackMlSettings;
    readonly limit: number;
    readonly suggestions: ReadonlyArray<TrackSuggestion<Track>>;
  } | null = null;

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
    this.offlineReplayConcurrency = normalizeOfflineReplayConcurrency(
      options.offlineReplayConcurrency,
      options.offlineReplayMode,
    );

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
    let linkedEnvs: Array<RemoteEnvSession["config"]> = [...readLinkedEnvironments(this.storage)];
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
      writeLinkedEnvironments(this.storage, [migrated]);
    }

    if (linkedEnvs.length === 0 && options.hostedOrigin) {
      linkedEnvs.push({
        id: "__grace_cookie__",
        name: "This server",
        serverUrl: options.hostedOrigin,
        authKind: "cookie",
        addedAtMs: Date.now(),
      });
    }
    this.primaryRemoteEnvId = linkedEnvs[0]?.id ?? null;

    for (const envConfig of linkedEnvs) {
      const normalizedServer =
        envConfig.authKind === "cookie"
          ? envConfig.serverUrl
          : normalizeGraceServerUrl(envConfig.serverUrl);
      const config: RemoteEnvSession["config"] =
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

    const localLoaded = this.loadFavoriteScope(
      LOCAL_ENVIRONMENT_ID,
      false,
      scopedStorageKey(LOCAL_ENVIRONMENT_ID, "favorites.v1"),
      scopedStorageKey(LOCAL_ENVIRONMENT_ID, "favoriteTimestamps.v1"),
    );
    this.localFavoriteIds = new Set(localLoaded.favoriteIds);
    this.localFavoriteAddedAtMs = localLoaded.favoriteAddedAtMs;
    const localScope = this.createFavoriteScope(
      LOCAL_ENVIRONMENT_ID,
      false,
      true,
      this.localFavoriteIds,
      this.localFavoriteAddedAtMs,
      localLoaded,
    );
    this.favoriteScopes.set(LOCAL_ENVIRONMENT_ID, localScope);
    this.initializeFavoritePersistence(localScope, localLoaded);

    const savedShuffleConfig = readStoredShuffleConfig(this.storage);
    const savedRecentRaw = readJson<unknown>(this.storage, STORAGE_RECENT);
    const savedRecent: Array<TrackId> = Array.isArray(savedRecentRaw)
      ? savedRecentRaw.filter((id): id is TrackId => typeof id === "string" && id.length > 0)
      : [];
    const savedLyricsPrefs = readStoredLyricsPrefs(this.storage);
    const savedRg = this.storage.getItem(STORAGE_REPLAY_GAIN);
    const replayGainMode: ReplayGainMode =
      savedRg === "album" || savedRg === "off" ? savedRg : "track";
    const cellularLossless = this.storage.getItem(STORAGE_CELLULAR_LOSSLESS) === "1";

    const savedPinRevs = readJson<unknown>(this.storage, STORAGE_PIN_REVISIONS);
    if (Predicate.isObject(savedPinRevs)) {
      for (const [key, value] of Object.entries(savedPinRevs)) {
        if (typeof value === "string") this.pinRevisions[key] = value;
      }
    }
    const savedPendingFavs = readJson<unknown>(this.storage, STORAGE_PENDING_FAVORITES);
    if (Predicate.isObject(savedPendingFavs)) {
      for (const [key, value] of Object.entries(savedPendingFavs)) {
        if (typeof value === "boolean") this.pendingFavorites[key] = value;
      }
    }
    const savedPendingPlays = readJson<unknown>(this.storage, STORAGE_PENDING_PLAYS);
    if (Array.isArray(savedPendingPlays)) {
      for (const item of savedPendingPlays) {
        if (
          Predicate.isObject(item) &&
          typeof item.trackId === "string" &&
          item.trackId.length > 0 &&
          typeof item.positionMs === "number" &&
          Number.isFinite(item.positionMs)
        ) {
          const playedAtMs =
            typeof item.playedAtMs === "number" && Number.isFinite(item.playedAtMs)
              ? Math.max(0, Math.round(item.playedAtMs))
              : undefined;
          const playId =
            typeof item.playId === "string" && item.playId.length > 0 ? item.playId : undefined;
          this.pendingPlays.push({
            trackId: item.trackId as TrackId,
            positionMs: Math.max(0, Math.round(item.positionMs)),
            ...(playedAtMs !== undefined ? { playedAtMs } : {}),
            ...(playId !== undefined ? { playId } : {}),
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
      readonly currentTrackId?: string | null;
      readonly queueSourceLabel?: string;
      readonly positionMs?: number;
      readonly updatedAtMs?: number;
      readonly shuffle?: boolean;
      readonly repeatMode?: DomainRepeatMode;
      readonly lyricsOffsetMs?: number;
      readonly queueRevision?: number;
      readonly queueMembershipRevision?: number;
      readonly currentTrack?: Track;
    }>(this.storage, STORAGE_PLAYBACK);
    const savedCheckpoint = readJson<{
      readonly trackId?: string;
      readonly positionMs?: number;
      readonly updatedAtMs?: number;
    }>(this.storage, "grace.playback.checkpoint.v1");
    const actualSavedPositionMs =
      typeof savedPlayback?.positionMs === "number" &&
      Number.isFinite(savedPlayback.positionMs) &&
      savedPlayback.positionMs >= 0
        ? Math.round(savedPlayback.positionMs)
        : -1;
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
    if (
      savedPlayback?.currentTrack &&
      typeof savedPlayback.currentTrack.id === "string" &&
      savedPlayback.currentTrack.id.length > 0 &&
      !trackById.has(savedPlayback.currentTrack.id)
    ) {
      trackById.set(savedPlayback.currentTrack.id, savedPlayback.currentTrack);
    }
    const savedQueueIds = Array.isArray(savedPlayback?.queueIds) ? savedPlayback.queueIds : [];
    const resolvedSaved = this.resolveSavedPlayback(
      {
        queueIds: savedQueueIds,
        ...(savedPlayback?.queueIndex !== undefined
          ? { queueIndex: savedPlayback.queueIndex }
          : {}),
        ...(savedPlayback?.currentTrackId !== undefined
          ? { currentTrackId: savedPlayback.currentTrackId }
          : {}),
        ...(savedPlayback?.positionMs !== undefined
          ? { positionMs: savedPlayback.positionMs }
          : {}),
      },
      trackById,
    );
    const restoredQueue = resolvedSaved.queue;
    const restoredIndex = resolvedSaved.index;
    const restoredTrackId =
      restoredQueue[restoredIndex]?.id ?? savedPlayback?.currentTrackId ?? null;
    const checkpointMatches =
      savedCheckpoint !== null &&
      typeof savedCheckpoint.trackId === "string" &&
      savedCheckpoint.trackId === restoredTrackId &&
      typeof savedCheckpoint.positionMs === "number" &&
      Number.isFinite(savedCheckpoint.positionMs) &&
      savedCheckpoint.positionMs >= 0 &&
      typeof savedCheckpoint.updatedAtMs === "number" &&
      Number.isFinite(savedCheckpoint.updatedAtMs) &&
      savedCheckpoint.updatedAtMs >= (savedPlayback?.updatedAtMs ?? 0);
    const restoredPositionMs = checkpointMatches
      ? Math.round(savedCheckpoint.positionMs!)
      : resolvedSaved.positionMs;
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
    const coldRestoredPositionMs =
      !hasLiveNativePlayback && restoredPositionMs > 0 ? restoredPositionMs : 0;
    const stateInitialAudio =
      coldRestoredPositionMs > 0
        ? { ...initialAudio, positionMs: coldRestoredPositionMs }
        : initialAudio;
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
      recentTrackIds: savedRecent,
      memories: initialMerged.memories,
      pinnedTrackIds: pinned,
      pinningTrackIds: new Set(),
      queue: initialQueue,
      queueIndex: initialIndex,
      queueSourceLabel: savedPlayback?.queueSourceLabel ?? "",
      currentTrack: initialCurrentTrack,
      audio: stateInitialAudio,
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

    this.latestAudioPositionMs = stateInitialAudio.positionMs;
    this.lastPersistedPositionMs = actualSavedPositionMs;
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
      this.autoPlayIntent =
        initialAudio.isPlaying ||
        initialAudio.isBuffering ||
        this.isRetryAudioError(initialAudio.error);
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
      if (initialIndex !== restoredIndex && !resolvedSaved.hasUnresolvedIds) {
        this.persistPlayback();
      }
      if (initialAudio.isPlaying) {
        this.prewarmAdjacentTracks();
      }
    } else {
      const canLoadNow =
        restoredQueue.length > 0 && restoredIndex >= 0 && this.canLoadRestoredQueue(restoredQueue);
      if (canLoadNow) {
        this.audio.setQueue(
          restoredQueue.map((t) => this.buildAudioTrackRef(t)),
          restoredIndex,
          coldRestoredPositionMs,
          false,
        );
        this.nativeQueueLoaded = true;
        const current = restoredQueue[restoredIndex];
        if (current) this.maybeLoadLyricsForTrack(current);
      }
      if (savedQueueIds.length > 0 && (resolvedSaved.hasUnresolvedIds || !canLoadNow)) {
        this.pendingPlaybackRestore = {
          queueIds: savedQueueIds,
          ...(savedPlayback?.queueIndex !== undefined
            ? { queueIndex: savedPlayback.queueIndex }
            : {}),
          ...(savedPlayback?.currentTrackId !== undefined
            ? { currentTrackId: savedPlayback.currentTrackId }
            : {}),
          ...(savedPlayback?.queueSourceLabel !== undefined
            ? { queueSourceLabel: savedPlayback.queueSourceLabel }
            : {}),
          ...(checkpointMatches || savedPlayback?.positionMs !== undefined
            ? { positionMs: checkpointMatches ? restoredPositionMs : savedPlayback!.positionMs }
            : {}),
          ...(savedPlayback?.shuffle !== undefined ? { shuffle: savedPlayback.shuffle } : {}),
          ...(savedPlayback?.repeatMode !== undefined
            ? { repeatMode: savedPlayback.repeatMode }
            : {}),
          ...(savedPlayback?.lyricsOffsetMs !== undefined
            ? { lyricsOffsetMs: savedPlayback.lyricsOffsetMs }
            : {}),
          hasUnresolvedIds: resolvedSaved.hasUnresolvedIds,
          needsNativeLoad: !canLoadNow,
        };
      }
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
    config: RemoteEnvSession["config"],
    isPrimary: boolean,
    opts?: { readonly customName?: boolean; readonly capabilitiesProbed?: boolean },
  ): RemoteEnvSession {
    const catalogKey = sessionStorageKey(config.id, isPrimary, "catalog.v1");
    const cursorKey = sessionStorageKey(config.id, isPrimary, "cursor.v1");
    const favoritesKey = sessionStorageKey(config.id, isPrimary, "favorites.v1");
    const favoriteTimestampsKey = sessionStorageKey(config.id, isPrimary, "favoriteTimestamps.v1");

    const restoredCatalog = CatalogPersistence.restore(
      this.storage,
      catalogKey,
      cursorKey,
      isPrimary,
    );
    const savedTracks = restoredCatalog.tracks;
    const syncCursor = restoredCatalog.cursor;
    this.catalogPersistences.set(config.id, restoredCatalog.persistence);
    const loadedFavorites = this.loadFavoriteScope(
      config.id,
      isPrimary,
      favoritesKey,
      favoriteTimestampsKey,
    );
    const memoriesKey = sessionStorageKey(config.id, isPrimary, "memories.v1");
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
          hasSession(session)
            ? { serverUrl: session.config.serverUrl, token: session.config.token ?? "" }
            : null,
        fetch: (input, init) => session.fetch(input, init),
      }),
      status: config.authKind === "cookie" || config.token ? "connecting" : "auth-required",
      capabilities: config.lastCapabilities ?? defaultRemoteCapabilities(config.id, config.name),
      capabilitiesProbed: opts?.capabilitiesProbed ?? config.lastCapabilities !== undefined,
      customName: opts?.customName ?? false,
      error: null,
      tracks: savedTracks,
      syncCursor,
      playlists: [],
      favoriteIds: new Set(loadedFavorites.favoriteIds),
      favoriteAddedAtMs: loadedFavorites.favoriteAddedAtMs,
      memories: savedMemories,
      stats: null,
      ws: null,
      rpc: null,
      rpcSupported: null,
      wsConnectPromise: null,
      liveGeneration: 0,
      wsReconnectTimer: undefined,
      wsAttempt: 0,
    };
    const favoriteScope = this.createFavoriteScope(
      config.id,
      isPrimary,
      false,
      session.favoriteIds,
      session.favoriteAddedAtMs,
      loadedFavorites,
    );
    this.favoriteScopes.set(config.id, favoriteScope);
    this.initializeFavoritePersistence(favoriteScope, loadedFavorites);
    return session;
  }

  private hasAnyRemoteConnection(): boolean {
    for (const session of this.remoteSessions.values()) {
      if (hasSession(session)) return true;
    }
    return false;
  }

  private syncPrimaryConnectionState(): void {
    const primary = this.primaryRemoteEnvId
      ? this.remoteSessions.get(this.primaryRemoteEnvId)
      : undefined;
    if (hasSession(primary)) {
      this.connection = {
        serverUrl: primary.config.serverUrl,
        token: primary.config.token ?? "",
      };
      if (primary.config.authKind === "cookie") this.storage.removeItem(STORAGE_CONNECTION);
      else this.storage.setItem(STORAGE_CONNECTION, JSON.stringify(this.connection));
    } else {
      this.connection = null;
      this.storage.removeItem(STORAGE_CONNECTION);
    }
  }

  private persistLinkedEnvironments(): void {
    const configs = this.getLinkedEnvironments();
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
    trackDelta?: TrackDeltaHint,
  ): void {
    const isPrimary = envId === this.primaryRemoteEnvId;
    let persistence = this.catalogPersistences.get(envId);
    if (!persistence) {
      persistence = CatalogPersistence.restore(
        this.storage,
        sessionStorageKey(envId, isPrimary, "catalog.v1"),
        sessionStorageKey(envId, isPrimary, "cursor.v1"),
        isPrimary,
      ).persistence;
      this.catalogPersistences.set(envId, persistence);
    }
    if (!isPrimary) {
      try {
        this.storage.setItem(
          sessionStorageKey(envId, false, "cursor.v1"),
          String(session.syncCursor),
        );
      } catch {
        // Ignore storage write failures in private browsing.
      }
      if (catalogChanged) {
        persistence.markCatalogChanged(session.syncCursor);
        this.scheduleSessionCatalogPersist(envId);
      }
      return;
    }
    if (catalogChanged) {
      persistence.markCatalogChanged(session.syncCursor, trackDelta);
      this.scheduleSessionCatalogPersist(envId);
      return;
    }
    persistence.markCursorOnly(session.syncCursor);
  }

  private scheduleSessionCatalogPersist(envId: EnvironmentId): void {
    this.pendingCatalogEnvIds.add(envId);
    if (this.catalogFlushTimer !== undefined) return;
    this.catalogFlushTimer = setTimeout(() => {
      this.catalogFlushTimer = undefined;
      this.flushPendingCatalogPersistence();
    }, CATALOG_PERSIST_DEBOUNCE_MS);
  }

  private flushPendingCatalogPersistence(): void {
    if (this.catalogFlushTimer !== undefined) {
      clearTimeout(this.catalogFlushTimer);
      this.catalogFlushTimer = undefined;
    }
    const envIds = new Set(this.pendingCatalogEnvIds);
    this.pendingCatalogEnvIds.clear();
    for (const [envId, persistence] of this.catalogPersistences) {
      if (persistence.hasPendingCatalogChanges()) envIds.add(envId);
    }
    if (envIds.size === 0) return;
    for (const envId of envIds) {
      const session = this.remoteSessions.get(envId);
      const persistence = this.catalogPersistences.get(envId);
      if (!session || !persistence) continue;
      persistence.flush(session.tracks, session.syncCursor);
    }
  }

  private clearPendingCatalogPersistence(): void {
    if (this.catalogFlushTimer !== undefined) {
      clearTimeout(this.catalogFlushTimer);
      this.catalogFlushTimer = undefined;
    }
    this.pendingCatalogEnvIds.clear();
    for (const persistence of this.catalogPersistences.values()) persistence.clearPending();
  }

  private loadFavoriteScope(
    envId: EnvironmentId,
    isPrimary: boolean,
    legacyFavoritesKey: string,
    legacyTimestampsKey: string,
  ): LoadedFavoriteScope {
    let legacyFavoriteIds: ReadonlyArray<TrackId> | null = null;
    try {
      const raw = this.storage.getItem(legacyFavoritesKey);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          const ids: Array<TrackId> = [];
          for (const id of parsed) {
            if (typeof id === "string" && id.length > 0) ids.push(id as TrackId);
          }
          legacyFavoriteIds = ids;
        }
      }
    } catch {
      legacyFavoriteIds = null;
    }
    const snapshot = readFavoriteSnapshot(
      this.storage,
      favoriteSnapshotStorageKey(envId, isPrimary),
    );
    const useSnapshot = snapshot.present && !snapshot.corrupt;
    const baseFavoriteIds: ReadonlyArray<TrackId> = useSnapshot
      ? snapshot.favoriteIds
      : (legacyFavoriteIds ?? []);
    const baseTimestamps = new Map<TrackId, number>();
    if (useSnapshot && snapshot.hasTimestamps) {
      for (const [id, ts] of snapshot.favoriteAddedAtMs) baseTimestamps.set(id, ts);
    } else {
      const legacyTimestamps = readFavoriteTimestampsByKey(this.storage, legacyTimestampsKey);
      for (const rawId of baseFavoriteIds) {
        const ts = legacyTimestamps.get(rawId);
        if (ts !== undefined && ts > 0) baseTimestamps.set(rawId, ts);
      }
    }
    const journalEpoch = useSnapshot ? snapshot.journalEpoch : 0;
    const journal = readFavoriteJournal(
      this.storage,
      favoriteJournalStorageKey(envId, isPrimary),
      journalEpoch,
    );
    const replayed = replayFavoriteJournal(journal.entries, baseFavoriteIds, baseTimestamps);
    return {
      favoriteIds: [...replayed.favoriteIds],
      favoriteAddedAtMs: replayed.favoriteAddedAtMs,
      snapshotPresent: snapshot.present,
      snapshotCorrupt: snapshot.corrupt,
      legacyPresent: legacyFavoriteIds !== null,
      journalEpoch,
      journalBaseSeq: journal.baseSeq,
      journalEntries: journal.entries.length,
      journalBytes: journal.bytes,
      journalMaxSeq: journal.maxSeq,
      journalCorrupt: journal.corrupt && !journal.overflow,
      journalBaselineCorrupt: journal.baselineCorrupt && !journal.overflow,
      journalOverflow: journal.overflow,
      journalStaleEpoch: journal.staleEpoch,
    };
  }

  private createFavoriteScope(
    envId: EnvironmentId,
    isPrimary: boolean,
    local: boolean,
    favoriteIds: Set<TrackId>,
    favoriteAddedAtMs: Map<TrackId, number>,
    loaded: LoadedFavoriteScope,
  ): FavoritePersistenceScope {
    return {
      envId,
      local,
      isPrimary,
      favoriteIds,
      order: new Set(favoriteIds),
      favoriteAddedAtMs,
      state: {
        epoch: loaded.journalEpoch,
        baseSeq: loaded.journalBaseSeq,
        seq: loaded.journalMaxSeq,
        totalEntries: loaded.journalEntries,
        totalBytes: loaded.journalBytes,
        compactionAttempted: false,
        pendingEntries: [],
        dirty: loaded.journalCorrupt || loaded.snapshotCorrupt,
        compactionTimer: undefined,
        legacyUnmigrated:
          loaded.legacyPresent && !(loaded.snapshotPresent && !loaded.snapshotCorrupt),
      },
    };
  }

  private legacyFavoriteStorageKeysFor(
    envId: EnvironmentId,
    isPrimary: boolean,
    local: boolean,
  ): { readonly favoritesKey: string; readonly timestampsKey: string } {
    const primary = !local && isPrimary;
    return {
      favoritesKey: sessionStorageKey(envId, primary, "favorites.v1"),
      timestampsKey: sessionStorageKey(envId, primary, "favoriteTimestamps.v1"),
    };
  }

  private cleanupLegacyFavoriteKeys(scope: FavoritePersistenceScope): void {
    const legacy = this.legacyFavoriteStorageKeysFor(scope.envId, scope.isPrimary, scope.local);
    try {
      this.storage.removeItem(legacy.favoritesKey);
    } catch {
      // Best-effort cleanup after a durable snapshot.
    }
    try {
      this.storage.removeItem(legacy.timestampsKey);
    } catch {
      // Best-effort cleanup after a durable snapshot.
    }
  }

  private initializeFavoritePersistence(
    scope: FavoritePersistenceScope,
    loaded: LoadedFavoriteScope,
  ): void {
    if (loaded.journalOverflow || loaded.journalBaselineCorrupt) return;
    if (loaded.journalStaleEpoch) {
      removeStaleFavoriteJournal(
        this.storage,
        favoriteJournalStorageKey(scope.envId, scope.isPrimary),
      );
    }
    const needsMigration = !loaded.snapshotPresent && loaded.legacyPresent;
    const needsRepair = loaded.snapshotCorrupt || loaded.journalCorrupt;
    if (needsMigration || needsRepair) {
      scope.state.dirty = true;
      if (!this.compactFavoriteScope(scope)) this.scheduleFavoriteCompaction(scope);
      return;
    }
    if (loaded.snapshotPresent && !loaded.snapshotCorrupt) this.cleanupLegacyFavoriteKeys(scope);
    if (loaded.journalEntries > 0) this.scheduleFavoriteCompaction(scope);
  }

  private clearFavoriteCompactionTimer(state: FavoritePersistenceState): void {
    if (state.compactionTimer === undefined) return;
    clearTimeout(state.compactionTimer);
    state.compactionTimer = undefined;
  }

  private flushPendingFavoriteJournalEntries(scope: FavoritePersistenceScope): boolean {
    const journalKey = favoriteJournalStorageKey(scope.envId, scope.isPrimary);
    const state = scope.state;
    while (state.pendingEntries.length > 0) {
      const pending = state.pendingEntries[0]!;
      let seq = pending.seq;
      if (seq === null) {
        const nextSeq = state.seq + 1;
        if (
          !writeFavoriteJournalMeta(this.storage, journalKey, state.epoch, nextSeq, state.baseSeq)
        ) {
          state.dirty = true;
          return false;
        }
        state.seq = nextSeq;
        seq = nextSeq;
        pending.seq = nextSeq;
      }
      if (!writeFavoriteJournalEntry(this.storage, journalKey, seq, pending.payload)) {
        state.dirty = true;
        return false;
      }
      state.pendingEntries.shift();
    }
    state.dirty = false;
    return true;
  }

  private favoriteReplaceRecord(scope: FavoritePersistenceScope): FavoriteJournalReplace {
    const replaceFavoriteIds: Array<TrackId> = [];
    for (const id of scope.favoriteIds) replaceFavoriteIds.push(id);
    const replaceFavoriteAddedAtMs = new Map<TrackId, number>();
    for (const [id, ts] of scope.favoriteAddedAtMs) {
      if (Number.isFinite(ts) && ts > 0) replaceFavoriteAddedAtMs.set(id, ts);
    }
    return { replaceFavoriteIds, replaceFavoriteAddedAtMs };
  }

  private checkpointFavoriteJournal(scope: FavoritePersistenceScope): boolean {
    const journalKey = favoriteJournalStorageKey(scope.envId, scope.isPrimary);
    const state = scope.state;
    const previousBaseSeq = state.baseSeq > 0 ? state.baseSeq : 1;
    state.pendingEntries.push({
      seq: null,
      payload: encodeFavoriteJournalEntry(this.favoriteReplaceRecord(scope)),
    });
    if (!this.flushPendingFavoriteJournalEntries(scope)) return false;
    const checkpointSeq = state.seq;
    if (
      !writeFavoriteJournalMeta(this.storage, journalKey, state.epoch, state.seq, checkpointSeq)
    ) {
      return false;
    }
    state.baseSeq = checkpointSeq;
    state.totalEntries = 0;
    state.totalBytes = 0;
    state.compactionAttempted = false;
    pruneFavoriteJournalEntries(this.storage, journalKey, previousBaseSeq, checkpointSeq);
    return true;
  }

  private appendFavoriteJournalEntry(
    scope: FavoritePersistenceScope,
    entry: FavoriteJournalRecord,
  ): void {
    const state = scope.state;
    const payload = encodeFavoriteJournalEntry(entry);
    state.pendingEntries.push({ seq: null, payload });
    state.totalEntries += 1;
    state.totalBytes += payload.length;
    const flushed = this.flushPendingFavoriteJournalEntries(scope);
    if (!flushed) {
      if (!state.compactionAttempted) {
        state.compactionAttempted = true;
        if (this.compactFavoriteScope(scope)) return;
        if (this.checkpointFavoriteJournal(scope)) {
          this.scheduleFavoriteCompaction(scope);
          return;
        }
      }
      this.scheduleFavoriteCompaction(scope);
      return;
    }
    if (
      state.totalEntries >= FAVORITE_JOURNAL_CHECKPOINT_ENTRIES ||
      state.totalBytes >= FAVORITE_JOURNAL_CHECKPOINT_BYTES
    ) {
      if (this.compactFavoriteScope(scope)) return;
      if (this.checkpointFavoriteJournal(scope)) {
        this.scheduleFavoriteCompaction(scope);
        return;
      }
      this.scheduleFavoriteCompaction(scope);
      return;
    }
    if (
      (state.totalEntries >= FAVORITE_JOURNAL_COMPACT_ENTRIES ||
        state.totalBytes >= FAVORITE_JOURNAL_COMPACT_BYTES) &&
      !state.compactionAttempted
    ) {
      if (this.compactFavoriteScope(scope)) return;
      state.compactionAttempted = true;
    }
    this.scheduleFavoriteCompaction(scope);
  }

  private appendFavoriteToggle(
    envId: EnvironmentId,
    rawTrackId: TrackId,
    favorite: boolean,
    updatedAtMs: number,
  ): void {
    const scope = this.favoriteScopes.get(envId);
    if (!scope) return;
    this.appendFavoriteJournalEntry(scope, { trackId: rawTrackId, favorite, updatedAtMs });
  }

  private replaceSessionFavoriteIds(session: RemoteEnvSession, next: Set<TrackId>): void {
    session.favoriteIds = next;
    const scope = this.favoriteScopes.get(session.config.id);
    if (scope) {
      scope.favoriteIds = next;
      scope.order = new Set(next);
    }
  }

  private addSessionFavorite(session: RemoteEnvSession, rawId: TrackId): boolean {
    if (session.favoriteIds.has(rawId)) return false;
    session.favoriteIds.add(rawId);
    const scope = this.favoriteScopes.get(session.config.id);
    if (scope) scope.order = orderedSetAdd(scope.order, rawId);
    return true;
  }

  private deleteSessionFavorite(session: RemoteEnvSession, rawId: TrackId): boolean {
    if (!session.favoriteIds.delete(rawId)) return false;
    const scope = this.favoriteScopes.get(session.config.id);
    if (scope) scope.order = orderedSetDelete(scope.order, rawId);
    return true;
  }

  private addLocalFavorite(rawId: TrackId): void {
    this.localFavoriteIds.add(rawId);
    const scope = this.favoriteScopes.get(LOCAL_ENVIRONMENT_ID);
    if (scope) scope.order = orderedSetAdd(scope.order, rawId);
  }

  private deleteLocalFavorite(rawId: TrackId): void {
    this.localFavoriteIds.delete(rawId);
    const scope = this.favoriteScopes.get(LOCAL_ENVIRONMENT_ID);
    if (scope) scope.order = orderedSetDelete(scope.order, rawId);
  }

  private replaceSessionFavoriteTimestamps(
    session: RemoteEnvSession,
    next: Map<TrackId, number>,
  ): void {
    session.favoriteAddedAtMs = next;
    const scope = this.favoriteScopes.get(session.config.id);
    if (scope) scope.favoriteAddedAtMs = next;
  }

  private favoriteSetsOrderEqual(left: ReadonlySet<TrackId>, right: ReadonlySet<TrackId>): boolean {
    if (left === right) return true;
    if (left.size !== right.size) return false;
    const leftIter = left.values();
    const rightIter = right.values();
    while (true) {
      const l = leftIter.next();
      const r = rightIter.next();
      if (l.done === true || r.done === true) return l.done === r.done;
      if (l.value !== r.value) return false;
    }
  }

  private compactFavoriteScope(scope: FavoritePersistenceScope): boolean {
    const state = scope.state;
    const nextEpoch = state.epoch + 1;
    const replace = this.favoriteReplaceRecord(scope);
    if (
      !writeFavoriteSnapshot(
        this.storage,
        favoriteSnapshotStorageKey(scope.envId, scope.isPrimary),
        replace.replaceFavoriteIds,
        replace.replaceFavoriteAddedAtMs,
        nextEpoch,
      )
    ) {
      return false;
    }
    const oldMaxSeq = state.seq;
    const oldBaseSeq = state.baseSeq > 0 ? state.baseSeq : 1;
    state.epoch = nextEpoch;
    state.baseSeq = 0;
    state.seq = 0;
    state.totalEntries = 0;
    state.totalBytes = 0;
    state.compactionAttempted = false;
    state.pendingEntries.length = 0;
    state.dirty = false;
    state.legacyUnmigrated = false;
    this.clearFavoriteCompactionTimer(state);
    removeFavoriteJournal(
      this.storage,
      favoriteJournalStorageKey(scope.envId, scope.isPrimary),
      oldBaseSeq,
      oldMaxSeq,
    );
    this.cleanupLegacyFavoriteKeys(scope);
    return true;
  }

  private writeFavoriteSnapshotForScope(scope: FavoritePersistenceScope): void {
    if (this.compactFavoriteScope(scope)) return;
    scope.state.dirty = true;
    this.appendFavoriteJournalEntry(scope, this.favoriteReplaceRecord(scope));
  }

  private scheduleFavoriteCompaction(scope: FavoritePersistenceScope): void {
    const state = scope.state;
    this.clearFavoriteCompactionTimer(state);
    if (this.disposed) return;
    const timer = setTimeout(() => {
      if (state.compactionTimer !== timer) return;
      state.compactionTimer = undefined;
      if (this.disposed) return;
      if (this.favoriteScopes.get(scope.envId) !== scope) return;
      if (!scope.local && !this.remoteSessions.has(scope.envId)) return;
      const journalKey = favoriteJournalStorageKey(scope.envId, scope.isPrimary);
      const markerMatches = (
        marker: { readonly epoch: number; readonly baseSeq: number; readonly seq: number } | null,
      ): boolean => {
        if (marker === null) return state.seq === 0 || state.dirty;
        return (
          marker.epoch === state.epoch &&
          marker.baseSeq === state.baseSeq &&
          marker.seq === state.seq
        );
      };
      const markerBefore = readFavoriteJournalMeta(this.storage, journalKey);
      if (!markerMatches(markerBefore)) return;
      if (state.pendingEntries.length > 0) {
        this.flushPendingFavoriteJournalEntries(scope);
      }
      const marker = readFavoriteJournalMeta(this.storage, journalKey);
      if (!markerMatches(marker)) return;
      if (state.pendingEntries.length > 0 || state.totalEntries > 0 || state.dirty) {
        if (!this.compactFavoriteScope(scope)) state.compactionAttempted = true;
      }
    }, FAVORITE_JOURNAL_COMPACT_DELAY_MS);
    state.compactionTimer = timer;
    const unref = (timer as { readonly unref?: () => void }).unref;
    if (typeof unref === "function") unref.call(timer);
  }

  private removeFavoriteScope(scope: FavoritePersistenceScope): void {
    const state = scope.state;
    this.clearFavoriteCompactionTimer(state);
    removeFavoriteJournal(
      this.storage,
      favoriteJournalStorageKey(scope.envId, scope.isPrimary),
      state.baseSeq > 0 ? state.baseSeq : 1,
      state.seq,
    );
    try {
      this.storage.removeItem(favoriteSnapshotStorageKey(scope.envId, scope.isPrimary));
    } catch {
      // Best-effort cleanup when unlinking or logging out.
    }
    this.cleanupLegacyFavoriteKeys(scope);
  }

  private retargetFavoriteScope(
    scope: FavoritePersistenceScope,
    newEnvId: EnvironmentId,
    newIsPrimary: boolean,
  ): boolean {
    const oldEnvId = scope.envId;
    const oldIsPrimary = scope.isPrimary;
    if (oldEnvId === newEnvId && oldIsPrimary === newIsPrimary) return true;
    const state = scope.state;
    this.clearFavoriteCompactionTimer(state);
    const oldSnapshotKey = favoriteSnapshotStorageKey(oldEnvId, oldIsPrimary);
    const oldJournalKey = favoriteJournalStorageKey(oldEnvId, oldIsPrimary);
    const oldLegacy = this.legacyFavoriteStorageKeysFor(oldEnvId, oldIsPrimary, scope.local);
    const oldMaxSeq = state.seq;
    const oldBaseSeq = state.baseSeq > 0 ? state.baseSeq : 1;
    const nextEpoch = state.epoch + 1;
    const replace = this.favoriteReplaceRecord(scope);
    if (
      !writeFavoriteSnapshot(
        this.storage,
        favoriteSnapshotStorageKey(newEnvId, newIsPrimary),
        replace.replaceFavoriteIds,
        replace.replaceFavoriteAddedAtMs,
        nextEpoch,
      )
    ) {
      state.dirty = true;
      return false;
    }
    scope.envId = newEnvId;
    scope.isPrimary = newIsPrimary;
    state.epoch = nextEpoch;
    state.baseSeq = 0;
    state.seq = 0;
    state.totalEntries = 0;
    state.totalBytes = 0;
    state.compactionAttempted = false;
    state.pendingEntries.length = 0;
    state.dirty = false;
    state.legacyUnmigrated = false;
    removeFavoriteJournal(this.storage, oldJournalKey, oldBaseSeq, oldMaxSeq);
    removeStaleFavoriteJournal(this.storage, favoriteJournalStorageKey(newEnvId, newIsPrimary));
    try {
      this.storage.removeItem(oldSnapshotKey);
    } catch {
      // Best-effort cleanup after moving the snapshot.
    }
    try {
      this.storage.removeItem(oldLegacy.favoritesKey);
    } catch {
      // Best-effort cleanup after moving the snapshot.
    }
    try {
      this.storage.removeItem(oldLegacy.timestampsKey);
    } catch {
      // Best-effort cleanup after moving the snapshot.
    }
    return true;
  }

  private clearPendingFavoritesPersistence(): void {
    for (const scope of this.favoriteScopes.values()) {
      this.clearFavoriteCompactionTimer(scope.state);
    }
  }

  private flushPendingFavoritesPersistence(): void {
    for (const scope of this.favoriteScopes.values()) {
      const state = scope.state;
      if (state.pendingEntries.length > 0) {
        this.flushPendingFavoriteJournalEntries(scope);
      }
      if (state.pendingEntries.length > 0 || state.dirty || state.legacyUnmigrated) {
        if (!this.compactFavoriteScope(scope)) state.compactionAttempted = true;
      }
    }
  }

  private persistSessionMemories(envId: EnvironmentId, session: RemoteEnvSession): void {
    const isPrimary = envId === this.primaryRemoteEnvId;
    this.storage.setItem(
      sessionStorageKey(envId, isPrimary, "memories.v1"),
      JSON.stringify(session.memories),
    );
  }

  private persistSessionFavoritesSnapshot(envId: EnvironmentId): void {
    const scope = this.favoriteScopes.get(envId);
    if (!scope) return;
    this.writeFavoriteSnapshotForScope(scope);
  }

  flushPersistence(): void {
    if (
      this.pendingPlaybackRestore === null &&
      this.state.queue.length > 0 &&
      Math.max(0, Math.round(this.latestAudioPositionMs)) !== this.lastPersistedPositionMs
    ) {
      this.persistPlayback();
    }
    this.flushPendingCatalogPersistence();
    this.flushPendingFavoritesPersistence();
    this.telemetry.flush();
  }

  private computeAggregateSyncStatus(): GraceClientSnapshot["syncStatus"] {
    if (this.syncingEnvIds.size > 0) return "syncing";
    for (const session of this.remoteSessions.values()) {
      if (this.hasLiveConnection(session)) return "live";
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

  private getSessionTrackState(session: RemoteEnvSession): SessionTrackState {
    const cached = this.sessionTrackStates.get(session);
    if (cached !== undefined && cached.tracks === session.tracks) return cached;
    const byId = new Map<TrackId, Track>();
    for (let i = 0; i < session.tracks.length; i += 1) {
      const track = session.tracks[i]!;
      byId.set(track.id, track);
    }
    const state: SessionTrackState = {
      tracks: session.tracks,
      byId,
      sorted: isTracksSorted(session.tracks),
    };
    this.sessionTrackStates.set(session, state);
    return state;
  }

  private ensureSessionTrackStateSorted(session: RemoteEnvSession): SessionTrackState {
    const state = this.getSessionTrackState(session);
    if (state.sorted) return state;
    const sorted = sortTracksForCatalog(state.tracks);
    state.tracks = sorted;
    state.sorted = true;
    session.tracks = sorted;
    return state;
  }

  private applySessionTrackDelta(
    session: RemoteEnvSession,
    pendingUpserts: ReadonlyMap<TrackId, Track>,
    pendingRemovals: ReadonlySet<TrackId>,
  ): TrackDeltaHint | null {
    const state = this.ensureSessionTrackStateSorted(session);
    const byId = state.byId;
    const oldTracks = state.tracks;
    let existingRemovals = 0;
    for (const id of pendingRemovals) {
      if (byId.has(id)) existingRemovals += 1;
    }
    if (existingRemovals === 0 && pendingUpserts.size === 0) return null;

    const changeCount = existingRemovals + pendingUpserts.size;
    let nextTracks: Array<Track>;
    if (changeCount > TRACK_DELTA_FULL_REBUILD_THRESHOLD) {
      for (const id of pendingRemovals) byId.delete(id);
      for (const [id, track] of pendingUpserts) byId.set(id, track);
      nextTracks = sortTracksForCatalog([...byId.values()]);
    } else {
      const skipIds = new Set<TrackId>();
      for (const id of pendingRemovals) {
        if (byId.has(id)) skipIds.add(id);
      }
      for (const id of pendingUpserts.keys()) {
        if (byId.has(id)) skipIds.add(id);
      }
      nextTracks = [];
      for (let i = 0; i < oldTracks.length; i += 1) {
        const track = oldTracks[i]!;
        if (!skipIds.has(track.id)) nextTracks.push(track);
      }
      for (const id of pendingRemovals) byId.delete(id);
      for (const [id, track] of pendingUpserts) {
        byId.set(id, track);
        const insertAt = findTrackInsertionIndex(nextTracks, track);
        nextTracks.splice(insertAt, 0, track);
      }
    }
    state.tracks = nextTracks;
    state.sorted = true;
    session.tracks = nextTracks;
    return { upsertedTracks: pendingUpserts, removedTrackIds: pendingRemovals };
  }

  private favoritesCacheKey(): string {
    const envIds: Array<string> = [];
    for (const envId of this.remoteSessions.keys()) envIds.push(envId);
    return `${this.favoritesVersion}|${this.primaryRemoteEnvId ?? ""}|${envIds.join("\u0000")}`;
  }

  private computeMergedFavorites(): MergedFavorites {
    const mergedFavs = new Set<TrackId>();
    const favoriteAddedAtMs = new Map<TrackId, number>();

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
    }

    for (const [trackId, shouldFav] of Object.entries(this.pendingFavorites)) {
      if (shouldFav) mergedFavs.add(trackId as TrackId);
      else mergedFavs.delete(trackId as TrackId);
    }
    return { favoriteIds: mergedFavs, favoriteAddedAtMs };
  }

  private mergedFavoritePresent(scopedId: TrackId): boolean {
    let present = this.localFavoriteIds.has(scopedId);
    if (!present) {
      for (const session of this.remoteSessions.values()) {
        const rawId = rawFavoriteIdForSessionScoped(
          scopedId,
          session.config.id,
          this.primaryRemoteEnvId,
        );
        if (rawId !== null && session.favoriteIds.has(rawId)) {
          present = true;
          break;
        }
      }
    }
    const pending = this.pendingFavorites[scopedId];
    if (pending === true) return true;
    if (pending === false) return false;
    return present;
  }

  private mergedFavoriteTimestamp(scopedId: TrackId): number {
    let latest = 0;
    const localTs = this.localFavoriteAddedAtMs.get(scopedId);
    if (localTs !== undefined && localTs > latest) latest = localTs;
    for (const session of this.remoteSessions.values()) {
      const rawId = rawFavoriteIdForSessionScoped(
        scopedId,
        session.config.id,
        this.primaryRemoteEnvId,
      );
      if (rawId === null) continue;
      const ts = session.favoriteAddedAtMs.get(rawId);
      if (ts !== undefined && ts > latest) latest = ts;
    }
    return latest > 0 ? latest : 0;
  }

  private buildStoreFavoriteSet(size: number): ReadonlySet<TrackId> {
    const sections: Array<{ readonly id: EnvironmentId; readonly order: ReadonlySet<TrackId> }> =
      [];
    for (const [envId, session] of this.remoteSessions) {
      const scope = this.favoriteScopes.get(envId);
      sections.push({ id: envId, order: scope?.order ?? new Set(session.favoriteIds) });
    }
    const localScope = this.favoriteScopes.get(LOCAL_ENVIRONMENT_ID);
    const localOrder = localScope?.order ?? new Set(this.localFavoriteIds);
    return new StoreFavoriteSet({
      primaryRemoteEnvId: this.primaryRemoteEnvId,
      localOrder,
      sections,
      pendingFavorites: this.pendingFavorites,
      size,
    });
  }

  private applyIncrementalFavoriteChange(scopedId: TrackId, emit = true): boolean {
    const cached = this.cachedFavorites;
    if (cached === null || this.cachedFavoritesKey !== this.favoritesCacheKey()) return false;
    const previousPresent = cached.favoriteIds.has(scopedId);
    const present = this.mergedFavoritePresent(scopedId);
    const nextSize = cached.favoriteIds.size + (present ? 1 : 0) - (previousPresent ? 1 : 0);
    const nextFavoriteIds = this.buildStoreFavoriteSet(nextSize);
    const nextTimestamp = this.mergedFavoriteTimestamp(scopedId);
    const previousTimestamp = cached.favoriteAddedAtMs.get(scopedId);
    let nextFavoriteAddedAtMs = cached.favoriteAddedAtMs;
    if (nextTimestamp > 0 && previousTimestamp !== nextTimestamp) {
      nextFavoriteAddedAtMs = mapWithChanges(
        cached.favoriteAddedAtMs,
        new Map<TrackId, number>([[scopedId, nextTimestamp]]),
      );
    } else if (nextTimestamp <= 0 && cached.favoriteAddedAtMs.has(scopedId)) {
      nextFavoriteAddedAtMs = mapWithChanges(
        cached.favoriteAddedAtMs,
        new Map<TrackId, number | typeof MAP_DELETED>([[scopedId, MAP_DELETED]]),
      );
    }
    this.favoritesVersion += 1;
    const next: MergedFavorites = {
      favoriteIds: nextFavoriteIds,
      favoriteAddedAtMs: nextFavoriteAddedAtMs,
    };
    this.cachedFavorites = next;
    this.cachedFavoritesKey = this.favoritesCacheKey();
    if (emit) {
      this.emit({
        favoriteIds: next.favoriteIds,
        favoriteAddedAtMs: next.favoriteAddedAtMs,
      });
    }
    return true;
  }

  private markFavoritesChangedAndEmitAll(): void {
    this.favoritesVersion += 1;
    const merged = this.computeMergedFavorites();
    this.cachedFavorites = merged;
    this.cachedFavoritesKey = this.favoritesCacheKey();
    this.emit({
      favoriteIds: merged.favoriteIds,
      favoriteAddedAtMs: merged.favoriteAddedAtMs,
    });
  }

  private getMergedFavorites(): MergedFavorites {
    const key = this.favoritesCacheKey();
    if (this.cachedFavorites !== null && this.cachedFavoritesKey === key) {
      return this.cachedFavorites;
    }
    const merged = this.computeMergedFavorites();
    this.cachedFavorites = merged;
    this.cachedFavoritesKey = key;
    return merged;
  }

  private getMergedMemories(): ReadonlyArray<MusicMemory> {
    const sessions = [...this.remoteSessions.values()];
    const inputs = sessions.map((session) => [session.config.id, session.memories] as const);
    let reusable =
      this.cachedMemoriesValue !== null &&
      this.cachedMemoriesPrimary === this.primaryRemoteEnvId &&
      this.cachedMemoriesInputs !== null &&
      this.cachedMemoriesInputs.length === inputs.length;
    if (reusable) {
      for (let i = 0; i < inputs.length; i += 1) {
        const cached = this.cachedMemoriesInputs![i]!;
        const next = inputs[i]!;
        if (cached[0] !== next[0] || cached[1] !== next[1]) {
          reusable = false;
          break;
        }
      }
    }
    if (reusable) return this.cachedMemoriesValue!;
    const memories: Array<MusicMemory> = [];
    for (const session of sessions) {
      const envId = session.config.id;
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
    this.cachedMemoriesInputs = inputs;
    this.cachedMemoriesPrimary = this.primaryRemoteEnvId;
    this.cachedMemoriesValue = memories;
    return memories;
  }

  private getMergedPlaylists(): readonly LibraryPlaylist[] {
    const sessions = [...this.remoteSessions.values()];
    const inputs = sessions.map((session) => [session.config.id, session.playlists] as const);
    let reusable =
      this.cachedPlaylistsValue !== null &&
      this.cachedPlaylistsPrimary === this.primaryRemoteEnvId &&
      this.cachedPlaylistsInputs !== null &&
      this.cachedPlaylistsInputs.length === inputs.length;
    if (reusable) {
      for (let i = 0; i < inputs.length; i += 1) {
        const cached = this.cachedPlaylistsInputs![i]!;
        const next = inputs[i]!;
        if (cached[0] !== next[0] || cached[1] !== next[1]) {
          reusable = false;
          break;
        }
      }
    }
    if (reusable) return this.cachedPlaylistsValue!;
    const playlists: Array<LibraryPlaylist> = [];
    for (const session of sessions) {
      for (const list of session.playlists) {
        playlists.push({
          ...list,
          trackIds: list.trackIds.map((id) =>
            scopedTrackIdForEnvironment(session.config.id, id, this.primaryRemoteEnvId),
          ),
        });
      }
    }
    this.cachedPlaylistsInputs = inputs;
    this.cachedPlaylistsPrimary = this.primaryRemoteEnvId;
    this.cachedPlaylistsValue = playlists;
    return playlists;
  }

  private getCurrentTracksById(): ReadonlyMap<TrackId, Track> {
    const cache = this.cachedTrackIndexKey;
    if (cache !== null && cache.sortedTracks === this.state.tracks) return cache.tracksById;
    const byId = new Map<TrackId, Track>();
    for (let i = 0; i < this.state.tracks.length; i += 1) {
      const track = this.state.tracks[i]!;
      byId.set(track.id, track);
    }
    return byId;
  }

  private buildMergedSnapshotFields(
    pinnedTrackIds: ReadonlySet<TrackId>,
    trackDelta?: TrackDeltaHint,
  ): {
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

    const singlePrimarySession =
      this.localTracks.length === 0 &&
      this.remoteSessions.size === 1 &&
      this.primaryRemoteEnvId !== null &&
      currentSig.length === 1 &&
      currentSig[0]![0] === this.primaryRemoteEnvId;
    const canIncrementTrackTable =
      !canReuseTrackTable &&
      trackDelta !== undefined &&
      singlePrimarySession &&
      prevCache !== null &&
      prevCache.localTracks === this.localTracks &&
      prevCache.primaryRemoteEnvId === this.primaryRemoteEnvId &&
      prevCache.sessionSig.length === 1 &&
      prevCache.sessionSig[0]![0] === currentSig[0]![0];

    let sortedTracks: ReadonlyArray<Track>;
    let searchIndex: Map<TrackId, string>;
    let baseTrackOrigins: Map<TrackId, TrackOrigin>;
    let trackEnvironments: Map<TrackId, EnvironmentId>;
    let localDuplicateMap: Map<TrackId, TrackId>;

    if (canReuseTrackTable) {
      sortedTracks = prevCache.sortedTracks;
      searchIndex = prevCache.searchIndex;
      baseTrackOrigins = prevCache.trackOrigins;
      trackEnvironments = prevCache.trackEnvironments;
      localDuplicateMap = prevCache.localDuplicateMap;
    } else if (canIncrementTrackTable) {
      const sessionId = currentSig[0]![0];
      const session = this.remoteSessions.get(sessionId)!;
      const previous = prevCache!;
      const delta = trackDelta!;
      sortedTracks = session.tracks;
      const tracksById = previous.tracksById;
      const mutableSearchIndex = previous.searchIndex;
      const mutableTrackOrigins = previous.trackOrigins;
      const mutableTrackEnvironments = previous.trackEnvironments;
      for (const id of delta.removedTrackIds) {
        tracksById.delete(id);
        mutableSearchIndex.delete(id);
        mutableTrackOrigins.delete(id);
        mutableTrackEnvironments.delete(id);
      }
      for (const [id, track] of delta.upsertedTracks) {
        const prevTrack = tracksById.get(id);
        tracksById.set(id, track);
        if (
          prevTrack === undefined ||
          prevTrack.title !== track.title ||
          prevTrack.artist !== track.artist ||
          prevTrack.album !== track.album
        ) {
          mutableSearchIndex.set(
            id,
            foldSearchText(`${track.title} ${track.artist} ${track.album}`),
          );
        }
        mutableTrackOrigins.set(id, {
          environmentId: sessionId,
          rawTrackId: id,
          scopedTrackId: id,
        });
        mutableTrackEnvironments.set(id, sessionId);
      }
      searchIndex = mutableSearchIndex;
      baseTrackOrigins = mutableTrackOrigins;
      trackEnvironments = mutableTrackEnvironments;
      localDuplicateMap = previous.localDuplicateMap;
      this.cachedTrackIndexKey = {
        localTracks: this.localTracks,
        primaryRemoteEnvId: this.primaryRemoteEnvId,
        sessionSig: currentSig,
        sortedTracks,
        tracksById,
        searchIndex: mutableSearchIndex,
        trackOrigins: mutableTrackOrigins,
        trackEnvironments: mutableTrackEnvironments,
        localDuplicateMap,
      };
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
      if (isTracksSorted(mergedTracks.tracks)) {
        sortedTracks = mergedTracks.tracks;
      } else {
        sortedTracks = sortTracksForCatalog(mergedTracks.tracks);
      }
      const tracksById = new Map<TrackId, Track>();
      for (let i = 0; i < sortedTracks.length; i += 1) {
        const t = sortedTracks[i]!;
        tracksById.set(t.id, t);
      }
      const nextSearchIndex = new Map<TrackId, string>(
        indexTracks(sortedTracks, prevCache?.searchIndex, prevCache?.tracksById),
      );
      baseTrackOrigins = new Map(mergedTracks.trackOrigins);
      trackEnvironments = new Map(mergedTracks.trackEnvironments);
      localDuplicateMap = new Map(mergedTracks.localDuplicateMap);
      searchIndex = nextSearchIndex;
      this.cachedTrackIndexKey = {
        localTracks: this.localTracks,
        primaryRemoteEnvId: this.primaryRemoteEnvId,
        sessionSig: currentSig,
        sortedTracks,
        tracksById,
        searchIndex: nextSearchIndex,
        trackOrigins: baseTrackOrigins,
        trackEnvironments,
        localDuplicateMap,
      };
    }

    let unavailableTrackIds: ReadonlySet<TrackId> = EMPTY_TRACK_ID_SET;
    const unavailableSessions: Array<
      readonly [EnvironmentId, EnvironmentConnectionStatus, ReadonlyArray<Track>]
    > = [];
    for (const session of this.remoteSessions.values()) {
      if (isRemoteEnvUnavailable(session.status)) {
        unavailableSessions.push([session.config.id, session.status, session.tracks]);
      }
    }
    if (unavailableSessions.length > 0) {
      const cached = this.unavailableTracksCache;
      if (
        cached !== null &&
        cached.primaryRemoteEnvId === this.primaryRemoteEnvId &&
        cached.pinnedTrackIds === pinnedTrackIds &&
        cached.localDuplicateMap === localDuplicateMap &&
        cached.unavailableSessions.length === unavailableSessions.length &&
        cached.unavailableSessions.every((entry, idx) => {
          const current = unavailableSessions[idx]!;
          return entry[0] === current[0] && entry[1] === current[1] && entry[2] === current[2];
        })
      ) {
        unavailableTrackIds = cached.unavailableTrackIds;
      } else {
        const nextUnavailable = new Set<TrackId>();
        for (const [envId, _status, tracks] of unavailableSessions) {
          for (let i = 0; i < tracks.length; i += 1) {
            const scopedId = scopedTrackIdForEnvironment(
              envId,
              tracks[i]!.id,
              this.primaryRemoteEnvId,
            );
            if (!pinnedTrackIds.has(scopedId) && !localDuplicateMap.has(scopedId)) {
              nextUnavailable.add(scopedId);
            }
          }
        }
        unavailableTrackIds = nextUnavailable;
        this.unavailableTracksCache = {
          primaryRemoteEnvId: this.primaryRemoteEnvId,
          pinnedTrackIds,
          localDuplicateMap,
          unavailableSessions,
          unavailableTrackIds,
        };
      }
    }

    const mergedFavorites = this.getMergedFavorites();
    const memories = this.getMergedMemories();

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
      playlists: this.getMergedPlaylists(),
      favoriteIds: mergedFavorites.favoriteIds,
      favoriteAddedAtMs: mergedFavorites.favoriteAddedAtMs,
      memories,
      environments,
      effectiveCapabilities: mergeEnvironmentCapabilities(activeCaps),
      trackEnvironments,
      unavailableTrackIds,
      stats: this.computeAggregateStats(),
    };
  }

  private emitMergedState(extra?: Partial<GraceClientSnapshot>, trackDelta?: TrackDeltaHint): void {
    const merged = this.buildMergedSnapshotFields(this.state.pinnedTrackIds, trackDelta);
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

    if (this.pendingCatalogEnvIds.delete(oldId)) this.pendingCatalogEnvIds.add(realId);
    const favoriteScope = this.favoriteScopes.get(oldId);
    if (wasPrimary) {
      this.primaryRemoteEnvId = realId;
    } else {
      for (const suffix of SCOPED_REMOTE_STORAGE_SUFFIXES) {
        const oldKey = scopedStorageKey(oldId, suffix);
        const val = this.storage.getItem(oldKey);
        if (val !== null) {
          this.storage.setItem(scopedStorageKey(realId, suffix), val);
          this.storage.removeItem(oldKey);
        }
      }
    }
    if (favoriteScope) {
      if (wasPrimary) {
        favoriteScope.envId = realId;
      } else if (this.retargetFavoriteScope(favoriteScope, realId, false)) {
        this.cleanupLegacyFavoriteKeys(favoriteScope);
      }
      this.favoriteScopes.delete(oldId);
      this.favoriteScopes.set(realId, favoriteScope);
    }

    const oldPersistence = this.catalogPersistences.get(oldId);
    if (oldPersistence) {
      this.catalogPersistences.delete(oldId);
      if (!wasPrimary) {
        oldPersistence.retarget(
          sessionStorageKey(realId, false, "catalog.v1"),
          sessionStorageKey(realId, false, "cursor.v1"),
          false,
        );
      }
      this.catalogPersistences.set(realId, oldPersistence);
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
    return [...this.remoteSessions.values()]
      .map((session) => session.config)
      .filter((config) => config.authKind === "bearer");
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
    this.flushPinRevisions();
    clearTimeout(this.liveHiddenTimer);
    this.liveHiddenTimer = undefined;

    if (!visible) {
      this.flushPersistence();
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
            if (this.hasLiveConnection(session) || session.wsReconnectTimer !== undefined) {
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

    this.offline?.refreshLocalState?.();
    const currentTrack = this.state.currentTrack;
    if (currentTrack && this.state.pinnedTrackIds.has(currentTrack.id)) {
      this.offline?.revalidateLocalTrack?.(currentTrack.id);
    }

    const liveAudio = this.audio.getSnapshot();
    this.latestAudioPositionMs = liveAudio.positionMs;
    this.latestAudioAnchorNowMs = Date.now();
    this.clock.refresh();

    if (this.hasAnyRemoteConnection()) {
      const shouldCatchUpSync = this.disconnectedForBackground;
      this.disconnectedForBackground = false;
      for (const [envId, session] of this.remoteSessions) {
        if (!this.hasLiveConnection(session) && hasSession(session) && this.createWebSocket) {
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
    this.flushPersistence();
    this.clearPendingFavoritesPersistence();
    this.flushPinRevisions();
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
    for (const timer of this.upgradeTimers.values()) clearTimeout(timer);
    this.upgradeTimers.clear();
  }

  private emit(patch: Partial<GraceClientSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
    this.clock.refresh();
  }

  private handleAudioSnapshot(snapshot: GraceAudioSnapshot): void {
    const prevAudio = this.state.audio;
    const prevIndex = this.state.queueIndex;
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
          positionMs: prevAudio.positionMs,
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

    if (snapshot.isPlaying) {
      this.pendingPlaybackRestore = null;
    }
    this.latestAudioPositionMs = snapshot.positionMs;
    this.latestAudioAnchorNowMs = Date.now();
    this.telemetry.updatePosition(snapshot.positionMs);

    if (snapshot.activeTrackId && snapshot.activeTrackId !== prevTrackId) {
      const idx =
        snapshot.currentIndex >= 0 &&
        snapshot.currentIndex < this.state.queue.length &&
        this.state.queue[snapshot.currentIndex]?.id === snapshot.activeTrackId
          ? snapshot.currentIndex
          : this.state.queue.findIndex((t) => t.id === snapshot.activeTrackId);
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
    if (
      snapshot.error !== null &&
      (snapshot.error !== prevAudio.error || trackChanged) &&
      nextTrack &&
      this.state.pinnedTrackIds.has(nextTrack.id)
    ) {
      this.offline?.invalidateLocalAudioUri?.(nextTrack.id);
    }

    const playingChanged = snapshot.isPlaying !== prevAudio.isPlaying;
    if (snapshot.isPlaying) {
      this.autoPlayIntent = true;
    } else if (!snapshot.isBuffering && !this.isRetryAudioError(snapshot.error)) {
      this.autoPlayIntent = false;
    }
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
      if (this.state.pinnedTrackIds.has(nextTrack.id)) {
        this.offline?.revalidateLocalTrack?.(nextTrack.id);
      }
      const navSource = this.pendingSkipSource;
      const navDirection = this.pendingNavDirection;
      this.pendingSkipSource = null;
      this.pendingNavDirection = null;
      if (prevTrackId && this.telemetry.getActiveTrackId() === prevTrackId) {
        const source = navSource ?? "auto";
        this.finishActiveTelemetry(source, undefined, prevAudio.positionMs);
      }
      if (this.telemetry.getActiveTrackId() !== nextTrack.id) {
        const isManualNavigation =
          navDirection === "previous" || (navSource !== null && navSource !== "auto");
        const movedForward =
          nextIndex > prevIndex ||
          (this.state.repeatMode === "all" &&
            prevIndex === this.state.queue.length - 1 &&
            nextIndex === 0);
        const isNaturalForwardAdvance = !isManualNavigation && movedForward;
        const nextTrigger: PlaybackTrigger =
          navDirection === "previous"
            ? "manual_replay"
            : this.state.repeatMode === "one"
              ? "auto_repeat"
              : this.state.shuffle
                ? this.state.shuffleBypassedTiering || this.state.shuffleConfig.mode !== "tiered"
                  ? "auto_shuffle"
                  : "auto_tiered_shuffle"
                : "auto_queue";
        if (isNaturalForwardAdvance) {
          const autoSkip = this.telemetry.evaluateAutoSkip(nextTrack, nextTrigger, {
            queueLength: this.state.queue.length,
            favoriteIds: this.state.favoriteIds,
            favoriteAddedAtMs: this.state.favoriteAddedAtMs,
          });
          const hasAnotherTrack = nextIndex + 1 < this.state.queue.length;
          if (autoSkip.shouldAutoSkip && hasAnotherTrack) {
            this.beginTelemetryForTrack(nextTrack, nextTrigger, this.state.queue.length, nextIndex);
            this.finishActiveTelemetry("auto", "skipped", 0);
            this.pendingSkipSource = "auto";
            this.pendingNavDirection = null;
            this.audio.next();
            return;
          }
        }
        this.beginTelemetryForTrack(nextTrack, nextTrigger, this.state.queue.length, nextIndex);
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
      } else {
        this.persistPlayback();
      }
      this.schedulePushQueueState();
    }
    if (
      snapshot.isPlaying &&
      nextTrack &&
      Math.abs(Math.round(snapshot.positionMs) - this.lastPersistedPositionMs) >= 1_000 &&
      Date.now() - this.lastPositionPersistAtMs >= 5_000
    ) {
      this.persistPlayback();
    } else if (
      !snapshot.isPlaying &&
      !trackChanged &&
      !playingChanged &&
      nextTrack &&
      this.pendingPlaybackRestore === null &&
      Math.max(0, Math.round(snapshot.positionMs)) !== this.lastPersistedPositionMs
    ) {
      this.persistPlayback();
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

  private resolveSavedPlayback(
    saved: {
      readonly queueIds: ReadonlyArray<string>;
      readonly queueIndex?: number;
      readonly currentTrackId?: string | null;
      readonly positionMs?: number;
    },
    trackById: ReadonlyMap<string, Track>,
  ): {
    readonly queue: Array<Track>;
    readonly index: number;
    readonly positionMs: number;
    readonly hasUnresolvedIds: boolean;
  } {
    const queue: Array<Track> = [];
    const savedIds = saved.queueIds;
    const savedIndex =
      typeof saved.queueIndex === "number" &&
      Number.isInteger(saved.queueIndex) &&
      saved.queueIndex >= 0 &&
      saved.queueIndex < savedIds.length
        ? saved.queueIndex
        : -1;
    const targetTrackId =
      saved.currentTrackId === null
        ? undefined
        : typeof saved.currentTrackId === "string" && saved.currentTrackId.length > 0
          ? saved.currentTrackId
          : savedIndex >= 0
            ? savedIds[savedIndex]
            : undefined;
    let index = -1;
    let exactMatch = false;
    let hasUnresolvedIds = false;
    for (let i = 0; i < savedIds.length; i += 1) {
      const id = savedIds[i]!;
      const found = trackById.get(id);
      if (!found) {
        hasUnresolvedIds = true;
        continue;
      }
      if (i === savedIndex && (targetTrackId === undefined || id === targetTrackId)) {
        index = queue.length;
        exactMatch = true;
      }
      queue.push(found);
    }
    if (index < 0 && targetTrackId !== undefined) {
      const byId = queue.findIndex((t) => t.id === targetTrackId);
      if (byId >= 0) {
        index = byId;
        exactMatch = true;
      }
    }
    if (index < 0 && queue.length > 0) {
      index = 0;
      exactMatch = false;
    }
    const rawPos =
      exactMatch &&
      typeof saved.positionMs === "number" &&
      Number.isFinite(saved.positionMs) &&
      saved.positionMs > 0
        ? Math.round(saved.positionMs)
        : 0;
    const trackDurationMs = index >= 0 ? (queue[index]?.durationMs ?? 0) : 0;
    const positionMs =
      rawPos > 0 && trackDurationMs > 0 ? Math.min(rawPos, trackDurationMs) : rawPos;
    return { queue, index, positionMs, hasUnresolvedIds };
  }

  private canLoadRestoredQueue(queue: ReadonlyArray<Track>): boolean {
    if (queue.length === 0) return false;
    return queue.every((track) => {
      const origin = this.getTrackOrigin(track.id);
      if (origin.environmentId !== LOCAL_ENVIRONMENT_ID) return this.hasAnyRemoteConnection();
      return this.localTrackUriResolver !== null && this.localTrackUriResolver(track.id) !== null;
    });
  }

  private persistPlayback(): void {
    const queueIds = this.state.queue.map((track) => track.id);
    const persistedQueueIndex =
      this.state.queueIndex >= 0 && this.state.queueIndex < queueIds.length
        ? this.state.queueIndex
        : -1;
    const currentTrackId =
      persistedQueueIndex >= 0 ? (queueIds[persistedQueueIndex] ?? null) : null;
    const activeTrack = this.state.currentTrack;
    const positionMs =
      currentTrackId !== null && activeTrack?.id === currentTrackId
        ? Math.max(0, Math.round(this.latestAudioPositionMs))
        : 0;
    this.lastPersistedPositionMs = positionMs;
    this.lastPositionPersistAtMs = Date.now();
    this.storage.setItem(
      STORAGE_PLAYBACK,
      JSON.stringify({
        queueIds,
        queueIndex: persistedQueueIndex,
        currentTrackId,
        ...(activeTrack?.id === currentTrackId ? { currentTrack: activeTrack } : {}),
        queueSourceLabel: this.state.queueSourceLabel,
        positionMs,
        updatedAtMs: Date.now(),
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
    this.resolvePendingPlaybackRestore();
  }

  private resolvePendingPlaybackRestore(): void {
    const pending = this.pendingPlaybackRestore;
    if (!pending || this.disposed) return;
    const liveAudio = this.audio.getSnapshot();
    if (liveAudio.isPlaying) {
      this.pendingPlaybackRestore = null;
      return;
    }
    const trackById = new Map<string, Track>();
    for (const track of this.state.tracks) trackById.set(track.id, track);
    const resolved = this.resolveSavedPlayback(
      {
        queueIds: pending.queueIds,
        ...(pending.queueIndex !== undefined ? { queueIndex: pending.queueIndex } : {}),
        ...(pending.currentTrackId !== undefined ? { currentTrackId: pending.currentTrackId } : {}),
        ...(pending.positionMs !== undefined ? { positionMs: pending.positionMs } : {}),
      },
      trackById,
    );
    if (resolved.queue.length === 0 || resolved.index < 0) return;
    const canLoad = this.canLoadRestoredQueue(resolved.queue);
    const shouldUpdateQueue =
      resolved.queue.length > this.state.queue.length ||
      (this.state.queue.length === 0 && resolved.queue.length > 0);
    if (shouldUpdateQueue || (pending.needsNativeLoad && canLoad)) {
      const currentTrack = resolved.queue[resolved.index] ?? null;
      this.unshuffledQueue = resolved.queue;
      this.latestAudioPositionMs = resolved.positionMs;
      this.latestAudioAnchorNowMs = Date.now();
      this.emit({
        queue: resolved.queue,
        queueIndex: resolved.index,
        queueSourceLabel: pending.queueSourceLabel ?? "",
        currentTrack,
        audio:
          resolved.positionMs > 0
            ? { ...this.state.audio, positionMs: resolved.positionMs }
            : this.state.audio,
        shuffle: pending.shuffle === true,
        repeatMode:
          pending.repeatMode === "all" || pending.repeatMode === "one" ? pending.repeatMode : "off",
        lyricsOffsetMs:
          typeof pending.lyricsOffsetMs === "number" && Number.isFinite(pending.lyricsOffsetMs)
            ? clampLyricsOffsetMs(pending.lyricsOffsetMs)
            : 0,
      });
      if (canLoad) {
        this.audio.setQueue(
          resolved.queue.map((t) => this.buildAudioTrackRef(t)),
          resolved.index,
          resolved.positionMs,
          false,
        );
        this.nativeQueueLoaded = true;
        if (currentTrack) this.maybeLoadLyricsForTrack(currentTrack);
      }
    }
    if (!resolved.hasUnresolvedIds && canLoad) {
      this.pendingPlaybackRestore = null;
    } else {
      this.pendingPlaybackRestore = {
        ...pending,
        hasUnresolvedIds: resolved.hasUnresolvedIds,
        needsNativeLoad: !canLoad,
      };
    }
  }

  setLocalCoverResolver(resolver: (trackId: TrackId) => string | null): void {
    this.localCoverUriResolver = resolver;
  }

  getTrackOrigin(trackId: TrackId): TrackOrigin {
    return resolveTrackOrigin(trackId, this.trackOrigins, this.primaryRemoteEnvId);
  }

  getApiForTrack(trackId: TrackId): GraceApiClient | null {
    return this.getApiForOrigin(this.getTrackOrigin(trackId));
  }

  private getApiForOrigin(origin: TrackOrigin): GraceApiClient | null {
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) return null;
    return this.remoteSessions.get(origin.environmentId)?.api ?? null;
  }

  private selectUnprobedCapabilitySession(): {
    readonly envId: EnvironmentId;
    readonly session: RemoteEnvSession;
  } | null {
    const isCandidate = (session: RemoteEnvSession): boolean =>
      hasSession(session) && !session.capabilitiesProbed && !isRemoteEnvUnavailable(session.status);
    if (this.primaryRemoteEnvId) {
      const primary = this.remoteSessions.get(this.primaryRemoteEnvId);
      if (primary && isCandidate(primary)) {
        return { envId: this.primaryRemoteEnvId, session: primary };
      }
    }
    for (const session of this.remoteSessions.values()) {
      if (isCandidate(session)) {
        return { envId: session.config.id, session };
      }
    }
    return null;
  }

  getApiForCapability(feature: keyof EnvironmentFeatures): GraceApiClient | null {
    const selected = selectEnvironmentForCapability(this.state.environments, feature);
    if (selected) {
      return this.remoteSessions.get(selected.id)?.api ?? null;
    }
    // Fall back to primary or first unprobed remote session when capabilities have not been probed yet.
    return this.selectUnprobedCapabilitySession()?.session.api ?? null;
  }

  private getCapabilitySessionAndApi(
    feature: keyof EnvironmentFeatures,
  ): { readonly envId: EnvironmentId; readonly api: GraceApiClient } | null {
    const selected = selectEnvironmentForCapability(this.state.environments, feature);
    if (selected) {
      const session = this.remoteSessions.get(selected.id);
      if (session) return { envId: selected.id, api: session.api };
    }
    const fallback = this.selectUnprobedCapabilitySession();
    return fallback ? { envId: fallback.envId, api: fallback.session.api } : null;
  }

  private resolveServerTarget(
    serverUrl: string,
    relay: RelayConfig | undefined,
  ): {
    readonly cleanUrl: string;
    readonly normalizedRelay: RelayConfig | undefined;
    readonly invalidRelay: boolean;
  } {
    const normalizedRelay = relay !== undefined ? normalizeRelayConfig(relay) : undefined;
    const rawClean = normalizeGraceServerUrl(serverUrl);
    const cleanUrl =
      rawClean.length > 0
        ? rawClean
        : normalizedRelay
          ? buildRelayVirtualServerUrl(normalizedRelay.nodeId)
          : "";
    return {
      cleanUrl,
      normalizedRelay,
      invalidRelay: relay !== undefined && normalizedRelay === undefined,
    };
  }

  async probeServer(serverUrl: string, relay?: RelayConfig): Promise<ServerProbeResult> {
    const target = this.resolveServerTarget(serverUrl, relay);
    const { cleanUrl, normalizedRelay } = target;
    const fallbackName = displayNameForServerUrl(cleanUrl);
    const fallbackId = PROVISIONAL_PRIMARY_ENV_ID;
    if (target.invalidRelay) {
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
        } catch (error) {
          if (!isInvalidCapabilitiesError(error) && !(error instanceof SyntaxError)) {
            throw error;
          }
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
    const target = this.resolveServerTarget(serverUrl, opts?.relay);
    if (target.invalidRelay) {
      throw new Error("Invalid relay configuration.");
    }
    const { cleanUrl, normalizedRelay } = target;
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
        authKind: "bearer",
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
      await this.connectLiveForEnvironment(resolvedId);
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
    const target = this.resolveServerTarget(serverUrl, relay);
    if (target.invalidRelay) {
      throw new Error("Invalid relay configuration.");
    }
    const { cleanUrl, normalizedRelay } = target;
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
    const favoriteScope = this.favoriteScopes.get(envId);
    if (favoriteScope) {
      this.removeFavoriteScope(favoriteScope);
      this.favoriteScopes.delete(envId);
    }
    const persistence = this.catalogPersistences.get(envId);
    if (persistence) {
      persistence.removePersistedData();
      this.catalogPersistences.delete(envId);
    }
    this.pendingCatalogEnvIds.delete(envId);
    if (this.pendingCatalogEnvIds.size === 0 && this.catalogFlushTimer !== undefined) {
      clearTimeout(this.catalogFlushTimer);
      this.catalogFlushTimer = undefined;
    }
    let pendingFavoritesChanged = false;
    for (const key of Object.keys(this.pendingFavorites)) {
      const origin = this.getTrackOrigin(key as TrackId);
      if (origin.environmentId !== envId) continue;
      delete this.pendingFavorites[key];
      pendingFavoritesChanged = true;
    }
    if (pendingFavoritesChanged) this.persistPendingFavorites();

    const wasPrimary = this.primaryRemoteEnvId === envId;
    if (wasPrimary) {
      this.storage.removeItem(STORAGE_CATALOG);
      this.storage.removeItem(STORAGE_CURSOR);
      this.storage.removeItem(STORAGE_FAVORITES);
      this.storage.removeItem(STORAGE_FAVORITE_TIMESTAMPS);
      this.storage.removeItem(STORAGE_MEMORIES);
      const nextPrimary = this.remoteSessions.keys().next().value ?? null;
      this.primaryRemoteEnvId = nextPrimary;
      if (nextPrimary !== null) {
        const promoted = this.remoteSessions.get(nextPrimary);
        if (promoted) {
          this.catalogPersistences.set(
            nextPrimary,
            CatalogPersistence.restore(
              this.storage,
              sessionStorageKey(nextPrimary, true, "catalog.v1"),
              sessionStorageKey(nextPrimary, true, "cursor.v1"),
              true,
            ).persistence,
          );
          this.persistSessionCatalogAndCursor(nextPrimary, promoted);
          this.flushPendingCatalogPersistence();
          const promotedScope = this.favoriteScopes.get(nextPrimary);
          if (promotedScope) {
            this.retargetFavoriteScope(promotedScope, nextPrimary, true);
          }
          this.persistSessionMemories(nextPrimary, promoted);
        }
      }
    }

    for (const suffix of SCOPED_REMOTE_STORAGE_SUFFIXES) {
      this.storage.removeItem(scopedStorageKey(envId, suffix));
    }

    const updatedConfigs = removeLinkedEnvironment(this.getLinkedEnvironments(), envId);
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
        this.autoPlayIntent = false;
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
          authKind: "bearer",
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
      this.catalogPersistences.get(envId)?.removePersistedData();
      const scope = this.favoriteScopes.get(envId);
      if (scope) {
        this.removeFavoriteScope(scope);
        this.favoriteScopes.delete(envId);
      }
      for (const suffix of SCOPED_REMOTE_STORAGE_SUFFIXES) {
        this.storage.removeItem(scopedStorageKey(envId, suffix));
      }
    }

    clearTimeout(this.pushQueueTimer);
    this.pushQueueTimer = undefined;
    clearTimeout(this.pushQueueStateTimer);
    this.pushQueueStateTimer = undefined;
    clearTimeout(this.telemetryFlushTimer);
    this.telemetryFlushTimer = undefined;
    clearTimeout(this.liveHiddenTimer);
    this.liveHiddenTimer = undefined;
    this.clearPendingCatalogPersistence();
    this.clearPendingFavoritesPersistence();
    this.remoteSessions.clear();
    this.catalogPersistences.clear();
    this.syncingEnvIds.clear();
    this.onDemandOrigins.clear();
    this.primaryRemoteEnvId = null;
    this.favoritesVersion += 1;
    this.cachedFavorites = null;
    this.cachedFavoritesKey = null;
    this.connection = null;
    this.queueRevision = 0;
    this.queueMembershipRevision = 0;
    this.deferredRemoteQueue = null;
    this.deferredRemoteQueueState = null;
    this.prewarmedUrls.clear();
    this.flushPinRevisions();
    this.pinRevisions = {};
    this.pinRevisionsDirty = false;
    this.pendingFavorites = {};
    this.pendingPlays = [];

    this.storage.removeItem(STORAGE_CONNECTION);
    this.storage.removeItem(STORAGE_KEY_LINKED_ENVIRONMENTS);
    this.storage.removeItem(STORAGE_CATALOG);
    this.storage.removeItem(STORAGE_CURSOR);
    this.storage.removeItem(STORAGE_FAVORITES);
    this.storage.removeItem(STORAGE_FAVORITE_TIMESTAMPS);
    this.storage.removeItem(STORAGE_MEMORIES);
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
      this.pendingPlaybackRestore = null;
      this.unshuffledQueue = [];
      this.nativeQueueLoaded = false;
      this.storage.removeItem(STORAGE_PLAYBACK);
      this.audio.pause();
      this.autoPlayIntent = false;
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
    this.telemetry.flush();
  }

  private getRemoteCoverUrl(track: Track | null, width = 512): string | null {
    if (!track) return null;
    const origin = this.getTrackOrigin(track.id);
    const api = this.getApiForOrigin(origin);
    return this.remoteCoverUrlForTrackWithOrigin(track, width, origin, api);
  }

  private remoteCoverUrlForTrackWithOrigin(
    track: Track,
    width: number,
    origin: TrackOrigin,
    api: GraceApiClient | null,
  ): string | null {
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) return null;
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

  private coverUrlForTrackWithOrigin(
    track: Track,
    width: number,
    origin: TrackOrigin,
    api: GraceApiClient | null,
  ): string | null {
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      return (
        this.localCoverUriResolver?.(origin.rawTrackId) ??
        (this.state.pinnedTrackIds.has(track.id)
          ? (this.offline?.getLocalCoverUri?.(track.id) ?? null)
          : null) ??
        null
      );
    }
    const localCover = this.state.pinnedTrackIds.has(track.id)
      ? (this.offline?.getLocalCoverUri?.(track.id) ?? null)
      : null;
    if (localCover) {
      return track.coverHash && !localCover.includes("?")
        ? `${localCover}?v=${encodeURIComponent(track.coverHash)}`
        : localCover;
    }
    const customCover = this.localCoverUriResolver?.(track.id) ?? null;
    if (customCover) return customCover;

    const remoteCover = this.remoteCoverUrlForTrackWithOrigin(track, width, origin, api);
    if (remoteCover) return remoteCover;

    const localDupId = this.localDuplicateMap.get(track.id);
    return localDupId ? (this.localCoverUriResolver?.(localDupId) ?? null) : null;
  }

  getCoverUrlForTrack(track: Track, width = 512): string | null {
    const origin = this.getTrackOrigin(track.id);
    const api = this.getApiForOrigin(origin);
    return this.coverUrlForTrackWithOrigin(track, width, origin, api);
  }

  getAuthHeaderForTrack(track: Track): string | null {
    const api = this.getApiForOrigin(this.getTrackOrigin(track.id));
    return api?.getAuthHeader() ?? null;
  }

  getCandidateCoverUrlForTrack(trackId: TrackId, artworkUrl: string | undefined): string | null {
    if (!artworkUrl) return null;
    const api = this.getApiForTrack(trackId);
    return api?.onDemandCoverUrl(artworkUrl) ?? null;
  }

  async getArtistDetail(
    name: string,
    signal?: GraceAbortSignal,
  ): Promise<ArtistDetailResponse | null> {
    const session =
      (this.primaryRemoteEnvId ? this.remoteSessions.get(this.primaryRemoteEnvId) : undefined) ??
      this.remoteSessions.values().next().value;
    if (!session) return null;
    try {
      const response = await session.api.getArtistDetail(name, signal);
      if (!response) return null;
      const envId = session.config.id;
      const topSongs = response.topSongs.map((song) => {
        if (!song.libraryTrackId) return song;
        const scopedId = scopedTrackIdForEnvironment(
          envId,
          song.libraryTrackId,
          this.primaryRemoteEnvId,
        );
        return scopedId === song.libraryTrackId ? song : { ...song, libraryTrackId: scopedId };
      });
      return { ...response, topSongs };
    } catch {
      return null;
    }
  }

  async getAlbumMetadata(
    artist: string,
    album: string,
    signal?: GraceAbortSignal,
  ): Promise<AlbumMetadataResponse | null> {
    const session =
      (this.primaryRemoteEnvId ? this.remoteSessions.get(this.primaryRemoteEnvId) : undefined) ??
      this.remoteSessions.values().next().value;
    if (!session) return null;
    try {
      return await session.api.getAlbumMetadata(artist, album, signal);
    } catch {
      return null;
    }
  }

  async fetchTrackMetadataCandidates(
    trackId: TrackId,
    options?: TrackMetadataCandidatesRequest,
    signal?: GraceAbortSignal,
  ): Promise<TrackMetadataCandidatesResponse> {
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      throw new Error("Metadata refetch is only available for server library tracks");
    }
    const session = this.remoteSessions.get(origin.environmentId);
    if (!session) {
      throw new Error("Server environment not found for this track");
    }
    return session.api.fetchTrackMetadataCandidates(origin.rawTrackId, options, signal);
  }

  async fetchTrackLyricsCandidates(
    trackId: TrackId,
    options?: TrackLyricsCandidatesRequest,
    signal?: GraceAbortSignal,
  ): Promise<TrackLyricsCandidatesResponse> {
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      throw new Error("Lyrics search requires a connected server");
    }
    const session = this.remoteSessions.get(origin.environmentId);
    if (!session) {
      throw new Error("Server environment not found for this track");
    }
    return session.api.fetchTrackLyricsCandidates(origin.rawTrackId, options, signal);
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

    const trackState = this.ensureSessionTrackStateSorted(session);
    const nextTracks: Array<Track> = [];
    for (let i = 0; i < trackState.tracks.length; i += 1) {
      const track = trackState.tracks[i]!;
      if (track.id !== updatedRaw.id) nextTracks.push(track);
    }
    const insertAt = findTrackInsertionIndex(nextTracks, updatedRaw);
    nextTracks.splice(insertAt, 0, updatedRaw);
    trackState.tracks = nextTracks;
    trackState.sorted = true;
    trackState.byId.set(updatedRaw.id, updatedRaw);
    session.tracks = nextTracks;
    if (response.cursor > session.syncCursor) {
      session.syncCursor = response.cursor;
    }
    this.persistSessionCatalogAndCursor(origin.environmentId, session, true, {
      upsertedTracks: new Map<TrackId, Track>([[updatedRaw.id, updatedRaw]]),
      removedTrackIds: new Set<TrackId>(),
    });

    if (this.offline && this.state.pinnedTrackIds.has(scopedTrack.id) && this.offline.pinCover) {
      const remoteCover = this.getRemoteCoverUrl(scopedTrack, 1024);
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
    const queueChanged = nextQueue !== this.state.queue;
    this.unshuffledQueue = replaceTrack(this.unshuffledQueue);
    const nextCurrentTrack =
      this.state.currentTrack?.id === scopedTrack.id ? scopedTrack : this.state.currentTrack;

    this.emitMergedState(
      {
        ...(queueChanged ? { queue: nextQueue } : {}),
        ...(nextCurrentTrack !== this.state.currentTrack ? { currentTrack: nextCurrentTrack } : {}),
      },
      {
        upsertedTracks: new Map<TrackId, Track>([[updatedRaw.id, updatedRaw]]),
        removedTrackIds: new Set<TrackId>(),
      },
    );

    if (
      queueChanged &&
      this.nativeQueueLoaded &&
      this.state.queueIndex >= 0 &&
      this.state.queueIndex < nextQueue.length &&
      this.audio.updateUpcomingQueue
    ) {
      this.syncUpcomingAudioQueue(nextQueue, this.state.queueIndex);
    }

    void this.syncEnvironment(origin.environmentId);
    return { ...response, track: scopedTrack };
  }

  private streamUrlForTrackWithOrigin(
    track: Track,
    origin: TrackOrigin,
    api: GraceApiClient | null,
  ): string | null {
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      return (
        this.localTrackUriResolver?.(origin.rawTrackId) ??
        (this.state.pinnedTrackIds.has(track.id)
          ? (this.offline?.getLocalAudioUri(origin.rawTrackId) ?? null)
          : null) ??
        null
      );
    }

    const localDupId = this.localDuplicateMap.get(track.id);
    if (localDupId !== undefined) {
      const localDupUri =
        this.localTrackUriResolver?.(localDupId) ??
        (this.state.pinnedTrackIds.has(localDupId)
          ? (this.offline?.getLocalAudioUri(localDupId) ?? null)
          : null) ??
        null;
      if (localDupUri) return localDupUri;
    }

    const pinnedUri = this.state.pinnedTrackIds.has(track.id)
      ? (this.offline?.getLocalAudioUri(track.id) ?? null)
      : null;
    if (pinnedUri) return pinnedUri;

    if (!api) return null;

    if (isOnDemandTrackId(origin.rawTrackId)) {
      return this.onDemandStreamUrlFor(api, track, origin);
    }
    if (this.shouldUseMeteredOpusForOrigin(origin)) {
      return api.streamUrl(origin.rawTrackId, "opus", 128);
    }
    return api.streamUrl(origin.rawTrackId);
  }

  getStreamUrlForTrack(track: Track): string | null {
    const origin = this.getTrackOrigin(track.id);
    const api = this.getApiForOrigin(origin);
    return this.streamUrlForTrackWithOrigin(track, origin, api);
  }

  isTrackStreamingOpus(track: Track): boolean {
    if (this.getTrackOrigin(track.id).environmentId === LOCAL_ENVIRONMENT_ID) return false;
    if (this.localDuplicateMap.has(track.id)) return false;
    if (this.state.pinnedTrackIds.has(track.id)) return false;
    return this.shouldUseMeteredOpus(track);
  }

  private onDemandStreamUrlFor(api: GraceApiClient, track: Track, origin: TrackOrigin): string {
    const entry = this.state.onDemand[track.id] ?? this.state.onDemand[origin.rawTrackId];
    if (entry?.youtubeVideoId) {
      return api.onDemandStreamUrl(entry.youtubeVideoId);
    }
    const cache = this.cachedTrackIndexKey;
    const isInTracks =
      cache !== null && cache.sortedTracks === this.state.tracks
        ? cache.tracksById.has(track.id)
        : this.state.tracks.some((t) => t.id === track.id);
    const isSavedInLibrary = isInTracks || this.state.favoriteIds.has(track.id);
    if (isSavedInLibrary) {
      return api.streamUrl(origin.rawTrackId);
    }
    const ytId = youtubeVideoIdForRawId(origin.rawTrackId) ?? "";
    return ytId ? api.onDemandStreamUrl(ytId) : api.streamUrl(origin.rawTrackId);
  }

  private shouldUseMeteredOpusForOrigin(origin: TrackOrigin): boolean {
    if (this.state.cellularLossless) return false;
    if (!(this.isNetworkMetered?.() ?? false)) return false;
    return !isOnDemandTrackId(origin.rawTrackId);
  }

  private shouldUseMeteredOpus(track: Track): boolean {
    return this.shouldUseMeteredOpusForOrigin(this.getTrackOrigin(track.id));
  }

  buildAudioTrackRef(
    track: Track,
    options?: { readonly forceLossless?: boolean },
  ): GraceAudioTrackRef {
    const primaryEnvId = this.primaryRemoteEnvId;
    const primarySession =
      primaryEnvId !== null && this.remoteSessions.size === 1
        ? this.remoteSessions.get(primaryEnvId)
        : undefined;
    const primaryOrigin = primarySession !== undefined ? this.getTrackOrigin(track.id) : null;
    let streamUrl: string;
    let coverUrl: string | null;
    let authHeader: string | null;
    if (
      primarySession !== undefined &&
      primaryOrigin !== null &&
      primaryOrigin.environmentId === primaryEnvId &&
      primaryOrigin.rawTrackId === track.id &&
      !isOnDemandTrackId(primaryOrigin.rawTrackId) &&
      !this.localDuplicateMap.has(track.id) &&
      !this.state.pinnedTrackIds.has(track.id)
    ) {
      const api = primarySession.api;
      if (options?.forceLossless) {
        streamUrl = api.streamUrl(primaryOrigin.rawTrackId);
      } else if (this.shouldUseMeteredOpusForOrigin(primaryOrigin)) {
        streamUrl = api.streamUrl(primaryOrigin.rawTrackId, "opus", 128);
      } else {
        streamUrl = api.streamUrl(primaryOrigin.rawTrackId);
      }
      const customCover = this.localCoverUriResolver?.(track.id) ?? null;
      coverUrl = customCover ? customCover : api.coverUrl(track.coverHash, 512);
      authHeader = api.getAuthHeader();
    } else {
      const origin = primaryOrigin ?? this.getTrackOrigin(track.id);
      const api = this.getApiForOrigin(origin);
      if (options?.forceLossless) {
        if (!api) {
          streamUrl = this.streamUrlForTrackWithOrigin(track, origin, api) ?? "";
        } else if (isOnDemandTrackId(origin.rawTrackId)) {
          streamUrl = this.onDemandStreamUrlFor(api, track, origin);
        } else {
          streamUrl = api.streamUrl(origin.rawTrackId);
        }
      } else {
        streamUrl = this.streamUrlForTrackWithOrigin(track, origin, api) ?? "";
      }
      coverUrl = this.coverUrlForTrackWithOrigin(track, 512, origin, api);
      authHeader = api?.getAuthHeader() ?? null;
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
      coverUrl,
      authHeader,
      replayGainDb,
      replayGainPeak,
      isFavorite: this.state.favoriteIds.has(track.id),
    };
  }

  private prewarmSingleTrack(track: Track | undefined): void {
    if (!track) return;
    const origin = this.getTrackOrigin(track.id);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) return;
    if (isOnDemandTrackId(origin.rawTrackId)) return;
    if (this.localDuplicateMap.has(track.id)) return;
    if (this.state.pinnedTrackIds.has(track.id)) return;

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
    this.pinRevisionsDirty = true;
    if (this.pinRevisionsFlushTimer !== undefined) return;
    this.pinRevisionsFlushTimer = setTimeout(() => {
      this.pinRevisionsFlushTimer = undefined;
      this.flushPinRevisions();
    }, PIN_REVISIONS_FLUSH_DEBOUNCE_MS);
  }

  private flushPinRevisions(): void {
    if (this.pinRevisionsFlushTimer !== undefined) {
      clearTimeout(this.pinRevisionsFlushTimer);
      this.pinRevisionsFlushTimer = undefined;
    }
    if (!this.pinRevisionsDirty) return;
    this.pinRevisionsDirty = false;
    this.storage.setItem(STORAGE_PIN_REVISIONS, JSON.stringify(this.pinRevisions));
  }

  private persistPinRevisionsNow(): void {
    this.pinRevisionsDirty = true;
    this.flushPinRevisions();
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

  private enqueueMutation(
    key: string,
    chains: Map<string, Promise<void>>,
    run: () => Promise<void>,
  ): Promise<void> {
    const previous = chains.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    chains.set(key, settled);
    void settled.then(() => {
      if (chains.get(key) === settled) chains.delete(key);
    });
    return next;
  }

  private async recordPlayWithReplay(trackId: TrackId, positionMs: number): Promise<void> {
    const cleanPos = Math.max(0, Math.round(positionMs));
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) return;
    const api = this.getApiForTrack(trackId);
    if (!api) return;
    const playedAtMs = Date.now();
    const playId = makeClientPlayId(playedAtMs);
    try {
      await this.enqueueMutation(`play:${trackId}`, this.playMutationChains, () =>
        api.recordPlay(origin.rawTrackId, cleanPos, playedAtMs, playId),
      );
    } catch {
      this.pendingPlays.push({ trackId, positionMs: cleanPos, playedAtMs, playId });
      if (this.pendingPlays.length > MAX_PENDING_PLAYS) {
        this.pendingPlays = this.pendingPlays.slice(-MAX_PENDING_PLAYS);
      }
      this.persistPendingPlays();
    }
  }

  private async flushOfflineReplayQueue(targetEnvId?: EnvironmentId): Promise<void> {
    const previous = this.offlineReplayChain;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.offlineReplayChain = previous.then(() => gate);
    await previous;
    try {
      if (this.disposed) return;
      await this.flushOfflineReplayQueueNow(targetEnvId);
    } finally {
      release();
    }
  }

  private async flushOfflineReplayQueueNow(targetEnvId?: EnvironmentId): Promise<void> {
    const favEntries = Object.entries(this.pendingFavorites);
    let favoritesChanged = false;
    const replayableFavorites: Array<{
      readonly trackId: TrackId;
      readonly favorite: boolean;
      readonly rawTrackId: TrackId;
      readonly api: GraceApiClient;
    }> = [];
    for (const [key, favorite] of favEntries) {
      const trackId = key as TrackId;
      const origin = this.getTrackOrigin(trackId);
      if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
        if (this.pendingFavorites[key] === favorite) {
          delete this.pendingFavorites[key];
          this.favoritesVersion += 1;
          favoritesChanged = true;
        }
        continue;
      }
      if (targetEnvId !== undefined && origin.environmentId !== targetEnvId) continue;
      const api = this.getApiForTrack(trackId);
      if (!api) continue;
      replayableFavorites.push({ trackId, favorite, rawTrackId: origin.rawTrackId, api });
    }
    try {
      await runWithConcurrency(
        replayableFavorites,
        this.offlineReplayConcurrency,
        async (entry) => {
          try {
            await this.enqueueMutation(
              `favorite:${entry.trackId}`,
              this.favoriteMutationChains,
              async () => {
                await entry.api.setFavorite(entry.rawTrackId, entry.favorite);
              },
            );
            if (this.pendingFavorites[entry.trackId] === entry.favorite) {
              delete this.pendingFavorites[entry.trackId];
              this.favoritesVersion += 1;
              favoritesChanged = true;
            }
          } catch {
            // Keep failed mutations queued for the next reconnect.
          }
        },
        () => this.disposed,
      );
    } finally {
      if (favoritesChanged) this.persistPendingFavorites();
    }

    if (this.disposed) return;
    const originalSnapshot = [...this.pendingPlays];
    if (originalSnapshot.length === 0) return;
    const fallbackBaseMs = Date.now();
    let legacyNormalized = false;
    const playsSnapshot: Array<PendingPlayEvent> = [];
    for (let index = 0; index < originalSnapshot.length; index += 1) {
      const play = originalSnapshot[index]!;
      if (play.playedAtMs !== undefined) {
        playsSnapshot.push(play);
      } else {
        legacyNormalized = true;
        playsSnapshot.push({
          ...play,
          playedAtMs: Math.max(0, fallbackBaseMs - (originalSnapshot.length - index)),
        });
      }
    }
    if (legacyNormalized) {
      // Persist assigned legacy timestamps before replay so retries keep the same order.
      this.pendingPlays = [...playsSnapshot];
      this.persistPendingPlays();
    }
    const remainingFlags = new Array<boolean>(playsSnapshot.length).fill(true);
    let playsChanged = false;
    const eligibleIndices: Array<number> = [];
    for (let i = 0; i < playsSnapshot.length; i += 1) {
      const play = playsSnapshot[i]!;
      const origin = this.getTrackOrigin(play.trackId);
      if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
        remainingFlags[i] = false;
        playsChanged = true;
        continue;
      }
      if (targetEnvId !== undefined && origin.environmentId !== targetEnvId) continue;
      const api = this.getApiForTrack(play.trackId);
      if (!api) continue;
      eligibleIndices.push(i);
    }
    const attemptPlay = async (index: number): Promise<boolean> => {
      const play = playsSnapshot[index]!;
      const origin = this.getTrackOrigin(play.trackId);
      if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
        remainingFlags[index] = false;
        playsChanged = true;
        return true;
      }
      if (targetEnvId !== undefined && origin.environmentId !== targetEnvId) return false;
      const api = this.getApiForTrack(play.trackId);
      if (!api) return false;
      const playedAtMs = play.playedAtMs ?? 0;
      const playId = play.playId ?? makeFallbackPlayId(play.trackId, playedAtMs, play.positionMs);
      try {
        await this.enqueueMutation(`play:${play.trackId}`, this.playMutationChains, () =>
          api.recordPlay(origin.rawTrackId, play.positionMs, playedAtMs, playId),
        );
        remainingFlags[index] = false;
        playsChanged = true;
        return true;
      } catch {
        return false;
      }
    };
    try {
      if (this.offlineReplayConcurrency <= 1) {
        const blockedTracks = new Set<TrackId>();
        for (const index of eligibleIndices) {
          if (this.disposed) break;
          const trackId = playsSnapshot[index]!.trackId;
          if (blockedTracks.has(trackId)) continue;
          const succeeded = await attemptPlay(index);
          if (!succeeded) blockedTracks.add(trackId);
        }
      } else {
        const groupsByTrack = new Map<TrackId, Array<number>>();
        for (const index of eligibleIndices) {
          const trackId = playsSnapshot[index]!.trackId;
          const group = groupsByTrack.get(trackId) ?? [];
          group.push(index);
          groupsByTrack.set(trackId, group);
        }
        const groups = [...groupsByTrack.values()];
        await runWithConcurrency(
          groups,
          this.offlineReplayConcurrency,
          async (group) => {
            for (const index of group) {
              if (this.disposed) return;
              const succeeded = await attemptPlay(index);
              if (!succeeded) return;
            }
          },
          () => this.disposed,
        );
      }
    } finally {
      const remainingPlays: Array<PendingPlayEvent> = [];
      const snapshotSet = new Set(playsSnapshot);
      for (let i = 0; i < playsSnapshot.length; i += 1) {
        if (remainingFlags[i]) remainingPlays.push(playsSnapshot[i]!);
      }
      for (const live of this.pendingPlays) {
        if (!snapshotSet.has(live)) remainingPlays.push(live);
      }
      if (playsChanged || remainingPlays.length !== this.pendingPlays.length) {
        this.pendingPlays = remainingPlays;
        this.persistPendingPlays();
      }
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

    await this.offline.pinTrack(this.buildAudioTrackRef(track, { forceLossless: true }));
    const remoteCover = this.getRemoteCoverUrl(track, 1024);
    const sidecars: Array<Promise<unknown>> = [];
    if (remoteCover && this.offline.pinCover) {
      sidecars.push(
        this.offline.pinCover(track.id, remoteCover, api.getAuthHeader() ?? "").catch(() => {}),
      );
    }
    if (this.offline.saveLocalLyrics) {
      const saveLocalLyrics = this.offline.saveLocalLyrics;
      sidecars.push(
        this.fetchLyricsDocument(api, origin, track)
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
          try {
            await this.offline.unpinTrack(scopedId);
          } catch {
            // Keep the pin tracked so the next sync retries the unpin.
            continue;
          }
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

  private mapLocalQueueToRemote(
    primary: RemoteEnvSession,
    queue: ReadonlyArray<Track>,
    queueIndex: number,
  ): { readonly trackIds: Array<TrackId>; readonly mappedIndex: number } {
    const trackIds: Array<TrackId> = [];
    let mappedIndex = -1;
    let primaryTrackIds: ReadonlySet<TrackId> | ReadonlyMap<TrackId, Track> | null = null;
    for (let i = 0; i < queue.length; i += 1) {
      const track = queue[i]!;
      const origin = this.getTrackOrigin(track.id);
      if (origin.environmentId !== this.primaryRemoteEnvId) continue;
      if (isOnDemandTrackId(origin.rawTrackId)) {
        if (primaryTrackIds === null) {
          const cachedPrimary = this.sessionTrackStates.get(primary);
          if (cachedPrimary !== undefined && cachedPrimary.tracks === primary.tracks) {
            primaryTrackIds = cachedPrimary.byId;
          } else {
            const idSet = new Set<TrackId>();
            for (let j = 0; j < primary.tracks.length; j += 1) {
              idSet.add(primary.tracks[j]!.id);
            }
            primaryTrackIds = idSet;
          }
        }
        if (!primaryTrackIds.has(origin.rawTrackId)) continue;
      }
      if (i === queueIndex) {
        mappedIndex = trackIds.length;
      }
      trackIds.push(origin.rawTrackId);
    }
    return { trackIds, mappedIndex };
  }

  private schedulePushQueue(): void {
    const primarySession = this.primaryRemoteEnvId
      ? this.remoteSessions.get(this.primaryRemoteEnvId)
      : undefined;
    if (!hasSession(primarySession) || this.applyingRemoteQueue || this.disposed) return;

    clearTimeout(this.pushQueueTimer);
    clearTimeout(this.pushQueueStateTimer);
    this.pushQueueStateTimer = undefined;
    this.pushQueueTimer = setTimeout(() => {
      this.pushQueueTimer = undefined;
      const primary = this.primaryRemoteEnvId
        ? this.remoteSessions.get(this.primaryRemoteEnvId)
        : undefined;
      if (!hasSession(primary) || this.applyingRemoteQueue || this.disposed) {
        this.flushDeferredRemoteQueueState();
        return;
      }

      const { trackIds, mappedIndex } = this.mapLocalQueueToRemote(
        primary,
        this.state.queue,
        this.state.queueIndex,
      );
      this.inFlightQueuePushCount += 1;
      void primary.api
        .putQueue({
          trackIds,
          currentIndex: mappedIndex,
          positionMs: Math.max(0, Math.round(this.latestAudioPositionMs)),
          isPlaying: this.state.audio.isPlaying,
        })
        .then((saved) => {
          const prevRev = this.queueRevision;
          const prevMemRev = this.queueMembershipRevision;
          this.queueRevision = Math.max(this.queueRevision, saved.revision);
          this.queueMembershipRevision = Math.max(
            this.queueMembershipRevision,
            saved.membershipRevision ?? saved.revision,
          );
          if (
            !this.disposed &&
            this.pendingPlaybackRestore === null &&
            (this.queueRevision !== prevRev || this.queueMembershipRevision !== prevMemRev)
          ) {
            this.persistPlayback();
          }
        })
        .catch((error) => {
          this.emit({
            statusMessage: error instanceof Error ? error.message : "Could not sync playback queue",
          });
        })
        .finally(() => {
          this.inFlightQueuePushCount = Math.max(0, this.inFlightQueuePushCount - 1);
          this.flushDeferredRemoteQueueState();
        });
    }, 300);
  }

  private schedulePushQueueState(): void {
    const primarySession = this.primaryRemoteEnvId
      ? this.remoteSessions.get(this.primaryRemoteEnvId)
      : undefined;
    if (
      !hasSession(primarySession) ||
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
        !hasSession(primary) ||
        this.applyingRemoteQueue ||
        this.disposed ||
        this.queueRevision <= 0
      ) {
        this.flushDeferredRemoteQueueState();
        return;
      }
      const { mappedIndex } = this.mapLocalQueueToRemote(
        primary,
        this.state.queue,
        this.state.queueIndex,
      );
      if (this.state.queueIndex >= 0 && mappedIndex < 0) {
        this.flushDeferredRemoteQueueState();
        return;
      }
      this.inFlightQueueStatePushCount += 1;
      void primary.api
        .patchQueueState({
          baseRevision: this.queueRevision,
          currentIndex: mappedIndex,
          positionMs: Math.max(0, Math.round(this.latestAudioPositionMs)),
          isPlaying: this.state.audio.isPlaying,
        })
        .then((saved) => {
          const prevRev = this.queueRevision;
          const prevMemRev = this.queueMembershipRevision;
          this.queueRevision = Math.max(this.queueRevision, saved.revision);
          this.queueMembershipRevision = Math.max(
            this.queueMembershipRevision,
            saved.membershipRevision,
          );
          if (
            !this.disposed &&
            this.pendingPlaybackRestore === null &&
            (this.queueRevision !== prevRev || this.queueMembershipRevision !== prevMemRev)
          ) {
            this.persistPlayback();
          }
        })
        .catch((error) => {
          this.emit({
            statusMessage: error instanceof Error ? error.message : "Could not sync playback queue",
          });
        })
        .finally(() => {
          this.inFlightQueueStatePushCount = Math.max(0, this.inFlightQueueStatePushCount - 1);
          this.flushDeferredRemoteQueueState();
        });
    }, 1_000);
  }

  private deferRemoteQueue(
    remote: PlaybackQueueState,
    trackLookup?: ReadonlyMap<TrackId, Track>,
  ): void {
    if (
      this.deferredRemoteQueue === null ||
      remote.revision > this.deferredRemoteQueue.remote.revision
    ) {
      this.deferredRemoteQueue = trackLookup !== undefined ? { remote, trackLookup } : { remote };
    }
  }

  private deferRemoteQueueState(patch: PlaybackQueueStatePatch): void {
    if (
      this.deferredRemoteQueueState === null ||
      patch.revision > this.deferredRemoteQueueState.revision
    ) {
      this.deferredRemoteQueueState = patch;
    }
  }

  private flushDeferredRemoteQueueState(): void {
    if (
      this.applyingRemoteQueue ||
      this.inFlightQueuePushCount > 0 ||
      this.pushQueueTimer !== undefined ||
      this.inFlightQueueStatePushCount > 0 ||
      this.pushQueueStateTimer !== undefined
    ) {
      return;
    }
    const deferredQueue = this.deferredRemoteQueue;
    if (deferredQueue !== null) {
      this.deferredRemoteQueue = null;
      this.applyRemoteQueue(deferredQueue.remote, deferredQueue.trackLookup);
    }
    const deferredState = this.deferredRemoteQueueState;
    if (deferredState !== null) {
      this.deferredRemoteQueueState = null;
      this.applyRemoteQueueState(deferredState);
    }
  }

  private isRetryAudioError(err: string | null | undefined): boolean {
    return (
      err === "Reconnecting..." ||
      err === "Waiting for connection..." ||
      err === "Retrying playback..."
    );
  }

  private isAudioSessionActive(): boolean {
    const hasActiveGuard =
      this.pendingTrackGuard !== null && Date.now() < this.pendingTrackGuard.untilMs;
    return (
      this.state.audio.isPlaying ||
      this.state.audio.isBuffering ||
      hasActiveGuard ||
      this.isRetryAudioError(this.state.audio.error)
    );
  }

  private applyRemoteQueue(
    remote: PlaybackQueueState,
    trackLookup?: ReadonlyMap<TrackId, Track>,
  ): void {
    if (remote.revision <= this.queueRevision) return;
    if (this.inFlightQueuePushCount > 0 || this.pushQueueTimer !== undefined) {
      this.deferRemoteQueue(remote, trackLookup);
      return;
    }
    this.queueRevision = remote.revision;
    this.queueMembershipRevision = remote.membershipRevision ?? remote.revision;

    const lookup = trackLookup ?? this.getCurrentTracksById();
    const resolved: Array<Track> = [];
    let resolvedCurrentIndex = -1;
    for (let i = 0; i < remote.trackIds.length; i += 1) {
      const id = remote.trackIds[i]!;
      const found = lookup.get(id);
      if (!found) continue;
      if (i === remote.currentIndex) {
        resolvedCurrentIndex = resolved.length;
      }
      resolved.push(found);
    }

    this.applyingRemoteQueue = true;
    try {
      this.pendingPlaybackRestore = null;
      const current = this.state.currentTrack;
      const isActivelyPlaying = this.isAudioSessionActive();
      if (isActivelyPlaying && current) {
        const activeIdx = resolved.findIndex((t) => t.id === current.id);
        if (activeIdx >= 0) {
          this.unshuffledQueue = resolved;
          let sameTrackSet = false;
          if (this.state.shuffle && this.state.queue.length === resolved.length) {
            const counts = new Map<TrackId, number>();
            for (let i = 0; i < resolved.length; i += 1) {
              const id = resolved[i]!.id;
              counts.set(id, (counts.get(id) ?? 0) + 1);
            }
            sameTrackSet = true;
            for (let i = 0; i < this.state.queue.length; i += 1) {
              const id = this.state.queue[i]!.id;
              const remaining = counts.get(id);
              if (remaining === undefined || remaining <= 0) {
                sameTrackSet = false;
                break;
              }
              if (remaining === 1) counts.delete(id);
              else counts.set(id, remaining - 1);
            }
          }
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
        this.autoPlayIntent = false;
        this.latestAudioPositionMs = 0;
        this.latestAudioAnchorNowMs = Date.now();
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
        resolvedCurrentIndex >= 0 && resolvedCurrentIndex < resolved.length
          ? resolvedCurrentIndex
          : 0;
      const nextTrack = resolved[clampedIndex] ?? null;
      const prevTrackId = this.state.currentTrack?.id ?? null;
      this.unshuffledQueue = resolved;
      this.emit({
        queue: resolved,
        queueIndex: clampedIndex,
        currentTrack: nextTrack,
        shuffle: false,
      });
      const nextPos = Math.max(0, Math.round(remote.positionMs));
      this.autoPlayIntent = false;
      this.latestAudioPositionMs = nextPos;
      this.latestAudioAnchorNowMs = Date.now();
      this.audio.setQueue(
        resolved.map((t) => this.buildAudioTrackRef(t)),
        clampedIndex,
        nextPos,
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
        this.deferRemoteQueueState(patch);
        return;
      }
      const primary = this.primaryRemoteEnvId
        ? this.remoteSessions.get(this.primaryRemoteEnvId)
        : undefined;
      if (!primary) return;
      void primary.api
        .getQueue()
        .then((remote) => this.applyRemoteQueue(remote))
        .catch((error) => {
          this.emit({
            statusMessage:
              error instanceof Error ? error.message : "Could not refresh playback queue",
          });
        });
      return;
    }
    if (
      this.inFlightQueueStatePushCount > 0 ||
      this.inFlightQueuePushCount > 0 ||
      this.pushQueueStateTimer !== undefined ||
      this.pushQueueTimer !== undefined
    ) {
      this.deferRemoteQueueState(patch);
      return;
    }
    this.queueRevision = patch.revision;
    if (this.isAudioSessionActive()) {
      return;
    }
    if (patch.currentIndex < 0 || patch.currentIndex >= this.state.queue.length) return;

    this.applyingRemoteQueue = true;
    try {
      this.pendingPlaybackRestore = null;
      const nextTrack = this.state.queue[patch.currentIndex] ?? null;
      const prevTrackId = this.state.currentTrack?.id ?? null;
      this.emit({
        queueIndex: patch.currentIndex,
        currentTrack: nextTrack,
      });
      const nextPos = Math.max(0, Math.round(patch.positionMs));
      this.autoPlayIntent = false;
      this.latestAudioPositionMs = nextPos;
      this.latestAudioAnchorNowMs = Date.now();
      if (this.audio.seekToIndex && this.nativeQueueLoaded) {
        this.audio.seekToIndex(patch.currentIndex, nextPos, false);
      } else {
        this.audio.setQueue(
          this.state.queue.map((t) => this.buildAudioTrackRef(t)),
          patch.currentIndex,
          nextPos,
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

    if (!hasSession(session)) {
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
        if (
          (capError instanceof GraceHttpError && capError.status === 404) ||
          isInvalidCapabilitiesError(capError)
        ) {
          const fallbackCaps =
            session.config.lastCapabilities ??
            defaultRemoteCapabilities(activeEnvId, session.config.name);
          session.capabilities = fallbackCaps;
          session.capabilitiesProbed = true;
        } else {
          throw capError;
        }
      }

      await this.flushOfflineReplayQueue(activeEnvId);

      const pendingUpserts = new Map<TrackId, Track>();
      const pendingRemovals = new Set<TrackId>();
      const prevCursor = session.syncCursor;
      let cursor = prevCursor;
      let hasMore = true;
      let pages = 0;
      let deltaTouchedCatalog = false;
      while (hasMore && pages < 500) {
        const pageLimit = 1000;
        const delta = await session.api.syncDelta(cursor, pageLimit);
        if (delta.upsertedTracks.length > 0 || delta.removedTrackIds.length > 0) {
          deltaTouchedCatalog = true;
          for (const track of delta.upsertedTracks) {
            pendingRemovals.delete(track.id);
            pendingUpserts.set(track.id, track);
          }
          for (const removedId of delta.removedTrackIds) {
            pendingUpserts.delete(removedId);
            pendingRemovals.add(removedId);
          }
        }
        cursor = delta.cursor;
        hasMore = delta.hasMore;
        pages += 1;
      }

      const trackDelta = deltaTouchedCatalog
        ? this.applySessionTrackDelta(session, pendingUpserts, pendingRemovals)
        : null;
      const catalogChanged = trackDelta !== null;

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

      const serverIds = serverFavoritesPayload.trackIds;
      let nextFavoriteIds = session.favoriteIds;
      let favoritesChanged = false;
      if (Object.keys(this.pendingFavorites).length === 0) {
        let same = serverIds.length === session.favoriteIds.size;
        if (same) {
          for (let i = 0; i < serverIds.length; i += 1) {
            if (!session.favoriteIds.has(serverIds[i]!)) {
              same = false;
              break;
            }
          }
        }
        if (!same) {
          nextFavoriteIds = new Set(serverIds);
          favoritesChanged = true;
        }
      } else {
        const merged = this.mergePendingFavoritesForEnv(activeEnvId, serverIds);
        let same = merged.size === session.favoriteIds.size;
        if (same) {
          for (const id of merged) {
            if (!session.favoriteIds.has(id)) {
              same = false;
              break;
            }
          }
        }
        if (!same) {
          nextFavoriteIds = merged;
          favoritesChanged = true;
        }
      }

      const serverTs = serverFavoritesPayload.favoritedAtMs;
      let nextFavTimestamps = session.favoriteAddedAtMs;
      let timestampsChanged = favoritesChanged;
      if (favoritesChanged) {
        const built = new Map<TrackId, number>();
        for (const id of nextFavoriteIds) {
          const server = serverTs[id];
          const existing = session.favoriteAddedAtMs.get(id);
          if (typeof server === "number" && server > 0) {
            built.set(id, server);
          } else if (existing !== undefined && existing > 0) {
            built.set(id, existing);
          }
        }
        nextFavTimestamps = built;
      } else {
        let serverTsHasKeys = false;
        for (const key in serverTs) {
          if (serverTs[key] !== undefined) {
            serverTsHasKeys = true;
            break;
          }
        }
        if (session.favoriteAddedAtMs.size > 0) {
          for (const [id, existing] of session.favoriteAddedAtMs) {
            if (!nextFavoriteIds.has(id)) {
              timestampsChanged = true;
              break;
            }
            if (serverTsHasKeys) {
              const server = serverTs[id];
              if (typeof server === "number" && server > 0 && server !== existing) {
                timestampsChanged = true;
                break;
              }
            }
          }
          if (!timestampsChanged && serverTsHasKeys) {
            for (const id of nextFavoriteIds) {
              if (session.favoriteAddedAtMs.has(id)) continue;
              const server = serverTs[id];
              if (typeof server === "number" && server > 0) {
                timestampsChanged = true;
                break;
              }
            }
          }
        } else if (serverTsHasKeys) {
          for (const id of nextFavoriteIds) {
            const server = serverTs[id];
            if (typeof server === "number" && server > 0) {
              timestampsChanged = true;
              break;
            }
          }
        }
        if (timestampsChanged) {
          const built = new Map<TrackId, number>();
          for (const id of nextFavoriteIds) {
            const server = serverTs[id];
            const existing = session.favoriteAddedAtMs.get(id);
            if (typeof server === "number" && server > 0) {
              built.set(id, server);
            } else if (existing !== undefined && existing > 0) {
              built.set(id, existing);
            }
          }
          nextFavTimestamps = built;
        }
      }

      session.syncCursor = cursor;
      if (favoritesChanged) {
        this.replaceSessionFavoriteIds(session, nextFavoriteIds);
      }
      if (timestampsChanged) {
        this.replaceSessionFavoriteTimestamps(session, nextFavTimestamps);
      }
      if (favoritesChanged || timestampsChanged) {
        this.favoritesVersion += 1;
        this.telemetry.invalidateSuggestionCache();
        this.persistSessionFavoritesSnapshot(activeEnvId);
      }
      if (serverMemories !== null) {
        const sortedMemories = [...serverMemories].sort((a, b) => b.heardAtMs - a.heardAtMs);
        if (!sameMusicMemories(session.memories, sortedMemories)) {
          session.memories = sortedMemories;
          this.persistSessionMemories(activeEnvId, session);
        }
      }
      session.stats = stats;
      session.status = "connected";
      session.error = null;

      if (catalogChanged || cursor !== prevCursor) {
        this.persistSessionCatalogAndCursor(
          activeEnvId,
          session,
          catalogChanged,
          trackDelta ?? undefined,
        );
      }

      const recentIds = isPrimary ? history.entries.map((e) => e.trackId) : [];
      if (recentIds.length > 0) {
        this.storage.setItem(STORAGE_RECENT, JSON.stringify(recentIds));
      }

      this.syncingEnvIds.delete(activeEnvId);
      this.emitMergedState(
        {
          ...(recentIds.length > 0 ? { recentTrackIds: recentIds } : {}),
          statusMessage: null,
        },
        trackDelta ?? undefined,
      );

      const getRawById = (): ReadonlyMap<TrackId, Track> => this.getSessionTrackState(session).byId;

      if (catalogChanged && this.state.queue.length > 0) {
        const rawById = getRawById();
        const refreshList = (list: ReadonlyArray<Track>): ReadonlyArray<Track> => {
          let changed = false;
          const next = list.map((item) => {
            const itemOrigin = this.getTrackOrigin(item.id);
            if (itemOrigin.environmentId !== activeEnvId) return item;
            const latestRaw = rawById.get(itemOrigin.rawTrackId);
            if (!latestRaw) return item;
            if (
              item.title === latestRaw.title &&
              item.artist === latestRaw.artist &&
              item.album === latestRaw.album &&
              item.coverHash === latestRaw.coverHash &&
              item.durationMs === latestRaw.durationMs
            ) {
              return item;
            }
            changed = true;
            return item.id === latestRaw.id ? latestRaw : { ...latestRaw, id: item.id };
          });
          return changed ? next : list;
        };
        const refreshedQueue = refreshList(this.state.queue);
        if (refreshedQueue !== this.state.queue) {
          this.unshuffledQueue = refreshList(this.unshuffledQueue);
          const refreshedCurrent =
            this.state.queueIndex >= 0 && this.state.queueIndex < refreshedQueue.length
              ? (refreshedQueue[this.state.queueIndex] ?? this.state.currentTrack)
              : this.state.currentTrack;
          this.emit({
            queue: refreshedQueue,
            ...(refreshedCurrent !== this.state.currentTrack
              ? { currentTrack: refreshedCurrent }
              : {}),
          });
          if (
            this.nativeQueueLoaded &&
            this.state.queueIndex >= 0 &&
            this.state.queueIndex < refreshedQueue.length &&
            this.audio.updateUpcomingQueue
          ) {
            this.syncUpcomingAudioQueue(refreshedQueue, this.state.queueIndex);
          }
        }
      }

      if (remoteQueue) {
        this.applyRemoteQueue(remoteQueue, getRawById());
      }
      this.resolvePendingPlaybackRestore();
      if (isPrimary) {
        void this.syncPlaybackTelemetry();
      }
      if (this.offline && this.state.pinnedTrackIds.size > 0) {
        await this.reconcilePinRevisions(activeEnvId, getRawById());
      }

      if (!this.hasLiveConnection(session) && this.createWebSocket && !this.disposed) {
        void this.connectLiveForEnvironment(activeEnvId);
      }
    } catch (error) {
      this.syncingEnvIds.delete(activeEnvId);
      if (
        session.config.authKind === "cookie" &&
        (isAuthError(error) || (error instanceof GraceHttpError && error.status === 404))
      ) {
        this.disconnectLiveForEnvironment(activeEnvId);
        this.remoteSessions.delete(activeEnvId);
        if (this.primaryRemoteEnvId === activeEnvId) this.primaryRemoteEnvId = null;
        this.syncPrimaryConnectionState();
        this.emitMergedState({ statusMessage: null });
        return;
      }
      const msg = error instanceof Error ? error.message : "Sync failed";
      session.status = isAuthError(error) ? "auth-required" : "offline";
      session.error = msg;
      this.emitMergedState({ statusMessage: msg });
      if (
        !this.hasLiveConnection(session) &&
        !session.wsReconnectTimer &&
        this.createWebSocket &&
        !this.disposed
      ) {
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
        authenticated: hasSession(session),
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

  private hasLiveConnection(session: RemoteEnvSession): boolean {
    return session.ws !== null || session.rpc !== null;
  }

  private handleLiveMessage(session: RemoteEnvSession, msg: WsServerMessage): void {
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
      if (msg.favoritedAtMs !== undefined) {
        const entries = Object.entries(msg.favoritedAtMs);
        if (entries.length > 0) {
          const nextTimestamps = new Map<TrackId, number>();
          for (const [id, ts] of entries) {
            if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
              nextTimestamps.set(id as TrackId, Math.round(ts));
            }
          }
          this.replaceSessionFavoriteTimestamps(session, nextTimestamps);
        }
      }
      const nextIds =
        Object.keys(this.pendingFavorites).length === 0
          ? new Set(msg.trackIds)
          : this.mergePendingFavoritesForEnv(session.config.id, msg.trackIds);
      this.replaceSessionFavoriteIds(session, nextIds);
      this.persistSessionFavoritesSnapshot(session.config.id);
      this.telemetry.invalidateSuggestionCache();
      this.markFavoritesChangedAndEmitAll();
    } else if (msg._tag === "FavoriteToggled") {
      const pending = Object.keys(this.pendingFavorites).length > 0;
      if (!pending) {
        if (msg.favorite) {
          this.addSessionFavorite(session, msg.trackId);
          if (msg.updatedAtMs > 0) {
            session.favoriteAddedAtMs.set(msg.trackId, msg.updatedAtMs);
          }
        } else {
          this.deleteSessionFavorite(session, msg.trackId);
          session.favoriteAddedAtMs.delete(msg.trackId);
        }
        this.appendFavoriteToggle(session.config.id, msg.trackId, msg.favorite, msg.updatedAtMs);
      } else {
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
        const merged = this.mergePendingFavoritesForEnv(session.config.id, [...nextIds]);
        this.replaceSessionFavoriteIds(session, merged);
        this.appendFavoriteToggle(session.config.id, msg.trackId, msg.favorite, msg.updatedAtMs);
        if (!this.favoriteSetsOrderEqual(merged, nextIds)) {
          const scope = this.favoriteScopes.get(session.config.id);
          if (scope) {
            this.appendFavoriteJournalEntry(scope, this.favoriteReplaceRecord(scope));
          }
        }
      }
      const scopedFavoriteId = scopedTrackIdForEnvironment(
        session.config.id,
        msg.trackId,
        this.primaryRemoteEnvId,
      );
      this.telemetry.invalidateSuggestionCache();
      if (pending || !this.applyIncrementalFavoriteChange(scopedFavoriteId)) {
        this.markFavoritesChangedAndEmitAll();
      }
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
  }

  private async openLegacyLiveForSession(
    session: RemoteEnvSession,
    wasOffline: boolean,
    generation?: number,
  ): Promise<void> {
    const createWebSocket = this.createWebSocket;
    if (!createWebSocket) return;
    const gen = generation ?? (session.liveGeneration += 1);
    if (session.liveGeneration !== gen) return;
    try {
      const ticket = await session.api.requestWsTicket();
      if (
        this.disposed ||
        !this.appVisible ||
        !this.remoteSessions.has(session.config.id) ||
        session.liveGeneration !== gen
      ) {
        return;
      }
      const ws = session.config.relay
        ? createRelayWebSocket(session.config.relay, createWebSocket, { ticket })
        : createWebSocket(session.api.wsUrl(ticket));
      if (session.liveGeneration !== gen) {
        try {
          ws.close();
        } catch {
          // Ignore close errors.
        }
        return;
      }
      if (session.ws !== null) {
        const previous = session.ws;
        session.ws = null;
        try {
          previous.close();
        } catch {
          // Ignore close errors.
        }
      }
      session.ws = ws;
      session.wsAttempt = 0;
      session.status = "connected";
      session.error = null;
      this.emitMergedState();
      if (wasOffline) {
        void this.syncEnvironment(session.config.id);
      }
      ws.addEventListener("message", (event) => {
        if (session.ws !== ws || session.liveGeneration !== gen || this.disposed) return;
        try {
          this.handleLiveMessage(session, parseWsServerMessage(JSON.parse(String(event.data))));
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
      if (session.liveGeneration !== gen || this.disposed) return;
      session.status = isAuthError(error) ? "auth-required" : "offline";
      this.emitMergedState();
      this.scheduleLiveReconnect(session.config.id);
    }
  }

  private handleRpcDisconnect(
    session: RemoteEnvSession,
    rpc: GraceRpcClient,
    wasOffline: boolean,
  ): void {
    if (session.rpc !== rpc) return;
    const confirmed = session.rpcSupported === true;
    session.rpc = null;
    session.api.attachRpcClient(null);
    rpc.close();
    if (this.disposed) return;
    if (!confirmed) {
      void this.openLegacyLiveForSession(session, wasOffline);
      return;
    }
    session.status = "offline";
    this.emitMergedState();
    this.scheduleLiveReconnect(session.config.id);
  }

  private async connectLiveForEnvironment(envId: EnvironmentId): Promise<void> {
    const session = this.remoteSessions.get(envId);
    if (!session) return;
    if (session.wsConnectPromise) return session.wsConnectPromise;
    const createWebSocket = this.createWebSocket;
    if (
      !shouldKeepLiveConnection({
        appVisible: this.appVisible,
        authenticated: hasSession(session),
      }) ||
      !createWebSocket ||
      this.disposed
    ) {
      return;
    }

    const wasOffline = session.status === "offline" || session.status === "error";
    this.disconnectLiveForEnvironment(envId);
    const generation = session.liveGeneration;

    let run: Promise<void> | null = null;
    run = (async () => {
      let attemptedRpc: GraceRpcClient | null = null;
      try {
        if (session.config.relay === undefined && session.rpcSupported !== false) {
          const ticket = await session.api.requestWsTicket();
          if (
            this.disposed ||
            !this.appVisible ||
            !this.remoteSessions.has(session.config.id) ||
            session.liveGeneration !== generation
          ) {
            return;
          }
          const rpcUrl = session.api.rpcUrl(ticket);
          const rpc = createGraceRpcClient({
            url: rpcUrl,
            createWebSocket: (url) => createWebSocket(url),
            onOpen: () => {
              if (session.rpc !== rpc || this.disposed || session.liveGeneration !== generation)
                return;
              session.wsAttempt = 0;
              session.status = "connected";
              session.error = null;
              session.api.attachRpcClient(rpc);
              this.emitMergedState();
              if (wasOffline) {
                void this.syncEnvironment(session.config.id);
              }
            },
            onDisconnect: () => {
              this.handleRpcDisconnect(session, rpc, wasOffline);
            },
          });
          attemptedRpc = rpc;
          session.rpc = rpc;
          try {
            await rpc.connect();
          } catch {
            if (session.rpc === rpc) {
              session.rpc = null;
              session.api.attachRpcClient(null);
              rpc.close();
            }
            if (session.liveGeneration === generation && !this.disposed) {
              await this.openLegacyLiveForSession(session, wasOffline, generation);
            }
            return;
          }
          if (session.rpc !== rpc || session.liveGeneration !== generation) {
            rpc.close();
            return;
          }
          rpc.subscribeSync(
            (msg) => {
              if (session.rpc !== rpc || session.liveGeneration !== generation || this.disposed)
                return;
              session.rpcSupported = true;
              try {
                this.handleLiveMessage(session, msg);
              } catch {
                // Ignore malformed RPC frame.
              }
            },
            () => {
              this.handleRpcDisconnect(session, rpc, wasOffline);
            },
          );
          return;
        }
        await this.openLegacyLiveForSession(session, wasOffline, generation);
      } catch (error) {
        if (attemptedRpc !== null && session.rpc === attemptedRpc) {
          session.rpc = null;
          session.api.attachRpcClient(null);
          attemptedRpc.close();
        }
        if (session.liveGeneration !== generation || this.disposed) return;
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
    session.liveGeneration += 1;
    clearTimeout(session.wsReconnectTimer);
    session.wsReconnectTimer = undefined;
    if (session.rpc) {
      const rpc = session.rpc;
      session.rpc = null;
      session.api.attachRpcClient(null);
      rpc.close();
    }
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
    clearTimeout(this.telemetryFlushTimer);
    this.telemetryFlushTimer = undefined;
    this.telemetry.resetLocalData();
    this.emit({ telemetryRevision: this.telemetry.getRevision() });
  }

  getOnDevicePlaybackHistory(): ReadonlyArray<PlaybackTelemetryEvent> {
    return this.telemetry.getEvents().filter((event) => {
      if (!event.trackId || event.playedMs <= 0) return false;
      const origin = this.getTrackOrigin(event.trackId);
      return origin.environmentId === LOCAL_ENVIRONMENT_ID || isOnDemandTrackId(origin.rawTrackId);
    });
  }

  getSuggestions(limit = 8): ReadonlyArray<TrackSuggestion<Track>> {
    const { tracks, favoriteIds, favoriteAddedAtMs, mlSettings } = this.state;
    const telemetryRevision = this.telemetry.getRevision();
    const cached = this.cachedSuggestionsState;
    let ranked: ReadonlyArray<TrackSuggestion<Track>>;
    if (
      cached !== null &&
      cached.tracks === tracks &&
      cached.favoriteIds === favoriteIds &&
      cached.favoriteAddedAtMs === favoriteAddedAtMs &&
      cached.telemetryRevision === telemetryRevision &&
      cached.mlSettings === mlSettings &&
      cached.limit === limit
    ) {
      ranked = cached.suggestions;
    } else {
      ranked = this.telemetry.suggestTracks(tracks, {
        limit: limit + 1,
        favoriteIds,
        favoriteAddedAtMs,
      });
      this.cachedSuggestionsState = {
        tracks,
        favoriteIds,
        favoriteAddedAtMs,
        telemetryRevision,
        mlSettings,
        limit,
        suggestions: ranked,
      };
    }
    const currentTrackId = this.state.currentTrack?.id ?? null;
    if (currentTrackId === null) {
      return ranked.length <= limit ? ranked : ranked.slice(0, limit);
    }
    const filtered: Array<TrackSuggestion<Track>> = [];
    for (let i = 0; i < ranked.length && filtered.length < limit; i += 1) {
      const suggestion = ranked[i]!;
      if (suggestion.track.id === currentTrackId) continue;
      filtered.push(suggestion);
    }
    return filtered;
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
    if (mode === "local_only" || !primary || !hasSession(primary)) {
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
    if (!primary || !hasSession(primary)) return false;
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

  async syncPlaybackTelemetry(): Promise<boolean> {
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
        void this.syncPlaybackTelemetry();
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

  private scoresForShuffle(
    tracks: ReadonlyArray<Track>,
    config: ShuffleConfig,
    ignoreTiering: boolean,
  ): ShuffleScoreVectors | null {
    const useSmartShuffle =
      !ignoreTiering && this.state.mlSettings.smartShuffle && config.smartSkipAvoidance !== false;
    return useSmartShuffle
      ? this.telemetry.scoreShuffleVectors(tracks, {
          favoriteIds: this.state.favoriteIds,
          favoriteAddedAtMs: this.state.favoriteAddedAtMs,
        })
      : null;
  }

  private shuffleTrackOptions(
    tracks: ReadonlyArray<Track>,
    seed: number,
    config: ShuffleConfig,
    ignoreTiering: boolean,
  ) {
    const scores = this.scoresForShuffle(tracks, config, ignoreTiering);
    return {
      config,
      favoriteIds: this.state.favoriteIds,
      favoriteAddedAtMs: this.state.favoriteAddedAtMs,
      seed,
      nowMs: Date.now(),
      ignoreTiering,
      ...(scores ? { scoreVectors: scores } : {}),
    };
  }

  private shuffleTracksWithConfig(
    tracks: ReadonlyArray<Track>,
    seed: number,
    options?: { readonly ignoreTiering?: boolean },
  ): ReadonlyArray<Track> {
    const ignoreTiering = options?.ignoreTiering === true;
    return shuffleTracksWithConfig(
      tracks,
      this.shuffleTrackOptions(tracks, seed, this.state.shuffleConfig, ignoreTiering),
    );
  }

  private createPendingTrackGuard(track: Track): {
    readonly trackId: string;
    readonly previousTrackId: string | null;
    readonly untilMs: number;
  } {
    return {
      trackId: track.id,
      previousTrackId: this.state.currentTrack?.id ?? null,
      untilMs: Date.now() + 1_500,
    };
  }

  private startQueuePlayback(params: {
    readonly effectiveQueue: ReadonlyArray<Track>;
    readonly effectiveIndex: number;
    readonly sourceLabel: string;
    readonly autoPlay: boolean;
    readonly trigger: PlaybackTrigger;
    readonly emitPatch: Partial<GraceClientSnapshot>;
  }): void {
    const { effectiveQueue, effectiveIndex, sourceLabel, autoPlay, trigger, emitPatch } = params;
    const currentTrack = effectiveQueue[effectiveIndex] ?? null;
    this.autoPlayIntent = autoPlay;
    this.lastRecordedTrackId = null;
    this.pendingSkipSource = null;
    this.pendingNavDirection = null;
    this.pendingTrackGuard = currentTrack ? this.createPendingTrackGuard(currentTrack) : null;
    this.emit({
      ...emitPatch,
      queue: effectiveQueue,
      queueIndex: effectiveIndex,
      queueSourceLabel: sourceLabel,
      currentTrack,
    });
    if (currentTrack && autoPlay) {
      this.beginTelemetryForTrack(currentTrack, trigger, effectiveQueue.length, effectiveIndex);
    }
    const refs = effectiveQueue.map((t) => this.buildAudioTrackRef(t));
    this.pendingPlaybackRestore = null;
    this.latestAudioPositionMs = 0;
    this.latestAudioAnchorNowMs = Date.now();
    this.audio.setQueue(refs, effectiveIndex, 0, autoPlay);
    this.nativeQueueLoaded = true;
    this.persistPlayback();
    this.schedulePushQueue();
    if (autoPlay) this.prewarmAdjacentTracks();
    if (currentTrack) {
      this.maybeLoadLyricsForTrack(currentTrack);
    }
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
      this.shuffleSeed = (this.shuffleSeed + 1) >>> 0;
      const anchor = tracks[clampedIndex]!;
      const rest = tracks.filter((_, i) => i !== clampedIndex);
      const shuffledRest = this.shuffleTracksWithConfig(rest, this.shuffleSeed);
      effectiveQueue = [anchor, ...shuffledRest];
      effectiveIndex = 0;
    }

    const trigger: PlaybackTrigger =
      options?.trigger ??
      (sourceLabel.startsWith("Radio")
        ? "auto_queue"
        : sourceLabel === "Search" || sourceLabel === "On Demand"
          ? "manual_search"
          : "manual_pick");
    this.startQueuePlayback({
      effectiveQueue,
      effectiveIndex,
      sourceLabel,
      autoPlay,
      trigger,
      emitPatch: { shuffleBypassedTiering: false },
    });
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
    const trigger: PlaybackTrigger =
      ignoreTiering || this.state.shuffleConfig.mode !== "tiered"
        ? "auto_shuffle"
        : "auto_tiered_shuffle";
    this.startQueuePlayback({
      effectiveQueue,
      effectiveIndex: 0,
      sourceLabel,
      autoPlay,
      trigger,
      emitPatch: {
        shuffle: true,
        shuffleBypassedTiering: ignoreTiering,
        ...(ignoreTiering ? { statusMessage: "Shuffled without tiering" } : {}),
      },
    });
  }

  private syncUpcomingAudioQueue(queue: ReadonlyArray<Track>, currentIndex: number): void {
    const refs = queue.map((t) => this.buildAudioTrackRef(t));
    if (this.audio.updateUpcomingQueue) {
      this.audio.updateUpcomingQueue(refs, currentIndex);
      this.nativeQueueLoaded = true;
    } else {
      this.audio.setQueue(refs, currentIndex, this.latestAudioPositionMs, this.autoPlayIntent);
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
    this.pendingNavDirection = null;
    this.autoPlayIntent = true;
    this.pendingTrackGuard = currentTrack ? this.createPendingTrackGuard(currentTrack) : null;
    this.emit({ queueIndex: index, currentTrack });
    if (currentTrack) {
      this.beginTelemetryForTrack(currentTrack, "manual_pick", this.state.queue.length, index);
    }
    this.pendingPlaybackRestore = null;
    this.latestAudioPositionMs = 0;
    this.latestAudioAnchorNowMs = Date.now();
    if (this.audio.seekToIndex && this.nativeQueueLoaded) {
      this.audio.seekToIndex(index, 0, true);
    } else {
      this.audio.setQueue(
        this.state.queue.map((t) => this.buildAudioTrackRef(t)),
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
      const unshuffledIdx =
        !this.state.shuffle && this.unshuffledQueue[index]?.id === removed.id
          ? index
          : this.unshuffledQueue.findIndex((t) => t.id === removed.id);
      if (unshuffledIdx >= 0) {
        this.unshuffledQueue = this.unshuffledQueue.filter((_, i) => i !== unshuffledIdx);
      }
    }
    if (nextQueue.length === 0) {
      this.clearQueue();
      return;
    }
    if (index === this.state.queueIndex) {
      this.pendingPlaybackRestore = null;
      const nextIndex = Math.min(index, nextQueue.length - 1);
      const nextTrack = nextQueue[nextIndex] ?? null;
      this.emit({ queue: nextQueue, queueIndex: nextIndex, currentTrack: nextTrack });
      this.latestAudioPositionMs = 0;
      this.latestAudioAnchorNowMs = Date.now();
      this.audio.setQueue(
        nextQueue.map((t) => this.buildAudioTrackRef(t)),
        nextIndex,
        0,
        this.autoPlayIntent,
      );
      if (nextTrack) this.maybeLoadLyricsForTrack(nextTrack);
    } else {
      this.pendingPlaybackRestore = null;
      const nextIndex =
        index < this.state.queueIndex ? this.state.queueIndex - 1 : this.state.queueIndex;
      this.emit({ queue: nextQueue, queueIndex: nextIndex });
      this.syncUpcomingAudioQueue(nextQueue, nextIndex);
    }
    this.persistPlayback();
    this.schedulePushQueue();
    if (this.state.audio.isPlaying) this.prewarmAdjacentTracks();
  }

  clearUpcomingQueue(): void {
    const { queue, queueIndex } = this.state;
    if (queueIndex < 0 || queueIndex + 1 >= queue.length) return;
    const nextQueue = queue.slice(0, queueIndex + 1);
    const keptCounts = new Map<TrackId, number>();
    for (const track of nextQueue) {
      keptCounts.set(track.id, (keptCounts.get(track.id) ?? 0) + 1);
    }
    this.unshuffledQueue = this.unshuffledQueue.filter((track) => {
      const remaining = keptCounts.get(track.id) ?? 0;
      if (remaining <= 0) return false;
      keptCounts.set(track.id, remaining - 1);
      return true;
    });
    this.emit({ queue: nextQueue });
    this.syncUpcomingAudioQueue(nextQueue, queueIndex);
    this.persistPlayback();
    this.schedulePushQueue();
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
        if (!hasSession(session)) return;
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
    if (!hasSession(session)) return false;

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

    let envId: EnvironmentId;
    let api: GraceApiClient;
    if (
      owningSession &&
      hasSession(owningSession) &&
      (owningSession.capabilities.features.sonicRadio || !owningSession.capabilitiesProbed)
    ) {
      envId = origin.environmentId;
      api = owningSession.api;
    } else {
      const cap = this.getCapabilitySessionAndApi("sonicRadio");
      if (!cap) return { source: "fallback", tracks: [] };
      envId = cap.envId;
      api = cap.api;
    }
    const res = await api.getSimilarTracks(origin.rawTrackId, limit);
    const scopedTracks: Array<Track> = [];
    for (const t of res.tracks) {
      const scopedId = scopedTrackIdForEnvironment(envId, t.id, this.primaryRemoteEnvId);
      scopedTracks.push(scopedId === t.id ? t : { ...t, id: scopedId });
    }
    return { source: res.source, tracks: scopedTracks };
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

  async getCoverUpgradeStatus(): Promise<CoverUpgradeStatus | null> {
    const api = this.getApiForCapability("streaming") ?? (this.connection ? this.api : null);
    if (!api) return null;
    return api.getCoverUpgradeStatus();
  }

  async triggerCoverUpgrade(): Promise<CoverUpgradeStatus | null> {
    const api = this.getApiForCapability("streaming") ?? (this.connection ? this.api : null);
    if (!api) return null;
    return api.triggerCoverUpgrade();
  }

  async clearOfflinePins(): Promise<void> {
    await this.offline?.clearAllPins?.();
    this.flushPinRevisions();
    this.pinRevisions = {};
    this.pinRevisionsDirty = false;
    this.storage.removeItem(STORAGE_PIN_REVISIONS);
    this.emit({ pinnedTrackIds: new Set(), pinningTrackIds: new Set() });
    this.emitMergedState();
  }

  async clearStreamCache(): Promise<void> {
    this.prewarmedUrls.clear();
    await this.audio.clearStreamCache?.();
  }

  clearQueue(): void {
    if (this.telemetry.getActiveTrackId() !== null) {
      this.finishActiveTelemetry("in_app");
    }
    this.autoPlayIntent = false;
    this.pendingPlaybackRestore = null;
    this.unshuffledQueue = [];
    this.prewarmedUrls.clear();
    this.nativeQueueLoaded = false;
    this.latestAudioPositionMs = 0;
    this.latestAudioAnchorNowMs = Date.now();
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
      this.autoPlayIntent = false;
      this.audio.pause();
      return;
    }
    if (this.pendingPlaybackRestore !== null) {
      this.resolvePendingPlaybackRestore();
      const pending = this.pendingPlaybackRestore;
      if (pending !== null) {
        const targetId =
          pending.currentTrackId ??
          (pending.queueIndex !== undefined ? pending.queueIds[pending.queueIndex] : undefined);
        if (
          (pending.needsNativeLoad && !this.nativeQueueLoaded) ||
          !this.state.currentTrack ||
          (targetId !== undefined && this.state.currentTrack.id !== targetId)
        ) {
          return;
        }
      }
    }
    if (this.state.currentTrack) {
      this.autoPlayIntent = true;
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
    this.persistPlayback();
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
      this.pendingNavDirection = "next";
      if (target) {
        this.pendingTrackGuard = this.createPendingTrackGuard(target);
      }
      this.audio.next();
    } else if (this.state.repeatMode === "all") {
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
      this.pendingNavDirection = "previous";
      if (target) {
        this.pendingTrackGuard = this.createPendingTrackGuard(target);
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
      const anchorIdx =
        ignoreTiering && this.unshuffledQueue.length > 0
          ? base.findIndex((t) => t.id === current.id)
          : this.state.queueIndex;
      const rest = anchorIdx >= 0 ? base.filter((_, i) => i !== anchorIdx) : base;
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
      const nextQueue = [
        current,
        ...applyTieredShuffle(
          rest,
          this.shuffleTrackOptions(rest, this.shuffleSeed, sanitized, false),
        ),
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
        this.addLocalFavorite(origin.rawTrackId);
        this.localFavoriteAddedAtMs.set(origin.rawTrackId, now);
      } else {
        this.deleteLocalFavorite(origin.rawTrackId);
        this.localFavoriteAddedAtMs.delete(origin.rawTrackId);
      }
      this.appendFavoriteToggle(LOCAL_ENVIRONMENT_ID, origin.rawTrackId, shouldFavorite, now);
      this.telemetry.invalidateSuggestionCache();
      if (!this.applyIncrementalFavoriteChange(origin.rawTrackId)) {
        this.markFavoritesChangedAndEmitAll();
      }
      return;
    }

    const session = this.remoteSessions.get(origin.environmentId);
    if (session) {
      if (shouldFavorite) {
        this.addSessionFavorite(session, origin.rawTrackId);
        session.favoriteAddedAtMs.set(origin.rawTrackId, now);
      } else {
        this.deleteSessionFavorite(session, origin.rawTrackId);
        session.favoriteAddedAtMs.delete(origin.rawTrackId);
      }
      this.appendFavoriteToggle(origin.environmentId, origin.rawTrackId, shouldFavorite, now);
    }
    const scopedFavoriteId = scopedTrackIdForEnvironment(
      origin.environmentId,
      origin.rawTrackId,
      this.primaryRemoteEnvId,
    );
    this.telemetry.invalidateSuggestionCache();
    if (!this.applyIncrementalFavoriteChange(scopedFavoriteId)) {
      this.markFavoritesChangedAndEmitAll();
    }

    const api = session?.api;
    if (!api) return;
    try {
      await this.enqueueMutation(`favorite:${trackId}`, this.favoriteMutationChains, async () => {
        await api.setFavorite(origin.rawTrackId, shouldFavorite);
      });
      if (trackId in this.pendingFavorites) {
        delete this.pendingFavorites[trackId];
        this.favoritesVersion += 1;
        this.persistPendingFavorites();
      }
    } catch {
      this.pendingFavorites[trackId] = shouldFavorite;
      this.favoritesVersion += 1;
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
      if (!hasSession(session)) continue;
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
        if (hasSession(session)) {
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
        youtubeCandidates: prev?.youtubeCandidates ?? [],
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
    const hadFavorite = session?.favoriteIds.has(odId) ?? false;
    const prevAddedAtMs = session?.favoriteAddedAtMs.get(odId);
    const revertOptimisticFavorite = () => {
      if (!session) return;
      if (hadFavorite) {
        this.addSessionFavorite(session, odId);
        if (prevAddedAtMs !== undefined) session.favoriteAddedAtMs.set(odId, prevAddedAtMs);
      } else {
        this.deleteSessionFavorite(session, odId);
        session.favoriteAddedAtMs.delete(odId);
      }
      this.appendFavoriteToggle(
        cap.envId,
        odId,
        hadFavorite,
        hadFavorite ? (prevAddedAtMs ?? 0) : 0,
      );
      this.telemetry.invalidateSuggestionCache();
      if (!this.applyIncrementalFavoriteChange(odId)) {
        this.markFavoritesChangedAndEmitAll();
      }
    };
    if (session) {
      this.addSessionFavorite(session, odId);
      const nowMs = Date.now();
      session.favoriteAddedAtMs.set(odId, nowMs);
      this.appendFavoriteToggle(cap.envId, odId, true, nowMs);
      this.telemetry.invalidateSuggestionCache();
      if (!this.applyIncrementalFavoriteChange(odId)) {
        this.markFavoritesChangedAndEmitAll();
      }
    } else {
      this.telemetry.invalidateSuggestionCache();
      this.markFavoritesChangedAndEmitAll();
    }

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
      } else {
        revertOptimisticFavorite();
        this.emit({ statusMessage: "No playable audio stream found" });
      }
      void this.startUpgradePolling(song, odId);
    } catch (error) {
      revertOptimisticFavorite();
      this.emit({
        statusMessage: error instanceof Error ? error.message : "Could not save favorite",
      });
    }
  }

  private stopUpgradePolling(odId: string): void {
    const existingTimer = this.upgradeTimers.get(odId);
    if (existingTimer) clearTimeout(existingTimer);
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
    let delayMs = 200;
    const arm = (): void => {
      const timer = setTimeout(() => {
        if (this.upgradeTimers.get(odId) !== timer) return;
        if (this.disposed || (this.upgradeRequestGen.get(odId) ?? 0) !== pollGen) {
          this.stopUpgradePolling(odId);
          return;
        }
        void cap.api
          .getOnDemandUpgradeStatus(odId)
          .then((job) => {
            if (this.upgradeTimers.get(odId) !== timer) return;
            if (this.disposed || (this.upgradeRequestGen.get(odId) ?? 0) !== pollGen) {
              this.stopUpgradePolling(odId);
              return;
            }
            consecutiveErrors = 0;
            if (job === null) {
              this.stopUpgradePolling(odId);
              const existing = this.state.onDemand[odId];
              if (existing && existing.upgradeStatus !== "ready") {
                void this.applyUpgradeJob(odId, { status: "no_match" }, cap.envId);
              }
              return;
            }
            void this.applyUpgradeJob(odId, job, cap.envId);
            if (job.status === "ready" || job.status === "failed" || job.status === "no_match") {
              this.stopUpgradePolling(odId);
              return;
            }
            delayMs = Math.min(2_000, delayMs * 2);
            arm();
          })
          .catch(() => {
            if (this.upgradeTimers.get(odId) !== timer) return;
            if (this.disposed || (this.upgradeRequestGen.get(odId) ?? 0) !== pollGen) {
              this.stopUpgradePolling(odId);
              return;
            }
            consecutiveErrors += 1;
            if (consecutiveErrors >= 5) {
              this.stopUpgradePolling(odId);
              return;
            }
            delayMs = Math.min(2_000, delayMs * 2);
            arm();
          });
      }, delayMs);
      this.upgradeTimers.set(odId, timer);
    };
    arm();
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
      await this.applyUpgradeJob(odId, initial, cap.envId);
      if (
        initial.status === "ready" ||
        initial.status === "failed" ||
        initial.status === "no_match"
      ) {
        return;
      }
    } catch {
      if ((this.upgradeRequestGen.get(odId) ?? 0) === gen) {
        void this.applyUpgradeJob(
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
      this.latestAudioPositionMs = positionMs;
      this.latestAudioAnchorNowMs = Date.now();
      const refs = nextQueue.map((t) => this.buildAudioTrackRef(t));
      this.audio.setQueue(refs, targetIndex, positionMs, this.autoPlayIntent);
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
    job: OnDemandUpgradeJobFields,
    ownerEnvId?: EnvironmentId,
  ): Promise<void> | null {
    const existing = this.state.onDemand[trackId];
    if (!existing) return null;
    const targetEnvId = ownerEnvId ?? this.getTrackOrigin(trackId as TrackId).environmentId;
    const upgradedTrack = job.track ? this.scopeUpgradedTrack(job.track, targetEnvId) : undefined;
    const updated: OnDemandEntry = {
      ...existing,
      ...onDemandUpgradeEntryFields(job),
      ...(upgradedTrack ? { upgradedTrack } : {}),
    };
    this.emit({ onDemand: { ...this.state.onDemand, [trackId]: updated } });
    if (job.status === "ready" && upgradedTrack) {
      const oldId = trackId as TrackId;
      this.replaceNonPlayingQueuedTrack(oldId, upgradedTrack);
      let pinMigration: Promise<void> | null = null;
      if (this.offline && this.state.pinnedTrackIds.has(oldId) && upgradedTrack.id !== oldId) {
        pinMigration = this.pinTrack(upgradedTrack)
          .then(async () => {
            if (this.state.pinnedTrackIds.has(upgradedTrack.id)) {
              await this.unpinTrack(oldId);
            }
          })
          .catch((error) => {
            this.emit({
              statusMessage:
                error instanceof Error ? error.message : "Could not transfer offline pin",
            });
          });
      }
      if (targetEnvId !== LOCAL_ENVIRONMENT_ID) {
        void this.syncEnvironment(targetEnvId);
      } else {
        void this.syncAll();
      }
      return pinMigration;
    }
    return null;
  }

  async searchOnDemandYoutubeCandidates(trackId: TrackId, query: string): Promise<void> {
    if (!isOnDemandTrackId(trackId)) return;
    const trimmed = query.trim();
    if (!trimmed) return;
    const cap = this.getAcquisitionSessionAndApi(trackId);
    if (!cap) return;
    this.onDemandOrigins.set(trackId, cap.envId);
    try {
      const results = await cap.api.searchOnDemandYoutube(trimmed);
      const current = this.state.onDemand[trackId];
      if (!current) return;
      this.emit({
        onDemand: {
          ...this.state.onDemand,
          [trackId]: { ...current, youtubeCandidates: results },
        },
      });
    } catch (error) {
      this.emit({
        statusMessage: error instanceof Error ? error.message : "On Demand candidate search failed",
      });
    }
  }

  async loadOnDemandCandidates(track: Track): Promise<void> {
    if (!isOnDemandTrackId(track.id)) return;
    const cap = this.getAcquisitionSessionAndApi(track.id);
    if (!cap) return;
    const odId = track.id;
    this.onDemandOrigins.set(odId, cap.envId);
    const existing = this.state.onDemand[odId];
    const rawVideoId = youtubeVideoIdForRawId(odId);
    const baseEntry: OnDemandEntry = existing ?? {
      trackId: odId,
      artist: track.artist,
      title: track.title,
      album: track.album,
      durationMs: track.durationMs,
      ...(track.coverHash ? { artworkUrl: track.coverHash } : {}),
      ...(rawVideoId ? { youtubeVideoId: rawVideoId } : {}),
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
              ...onDemandUpgradeEntryFields(upgradeResult),
              ...(scopedUpgradeTrack ? { upgradedTrack: scopedUpgradeTrack } : {}),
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

  async selectOnDemandCandidate(trackId: TrackId, videoId: string): Promise<string | null> {
    const existing = this.state.onDemand[trackId];
    const candidate = existing?.youtubeCandidates.find((item) => item.id === videoId);
    const queueTrack =
      this.state.queue.find((t) => t.id === trackId) ??
      this.state.tracks.find((t) => t.id === trackId);
    const expectedDurationMs =
      (existing?.durationMs ?? 0) > 0 ? (existing?.durationMs ?? 0) : (queueTrack?.durationMs ?? 0);
    if (candidate && isYoutubeDurationMismatch(candidate.durationMs, expectedDurationMs)) {
      return "This video's duration does not match the track.";
    }
    const nextDurationMs =
      expectedDurationMs > 0
        ? expectedDurationMs
        : candidate && candidate.durationMs > 0
          ? candidate.durationMs
          : 0;
    const updatedEntry: OnDemandEntry = existing
      ? {
          ...existing,
          youtubeVideoId: videoId,
          durationMs: nextDurationMs,
        }
      : {
          trackId,
          artist: queueTrack?.artist ?? "",
          title: queueTrack?.title ?? "",
          album: queueTrack?.album ?? "",
          durationMs: nextDurationMs,
          ...(queueTrack?.coverHash ? { artworkUrl: queueTrack.coverHash } : {}),
          youtubeVideoId: videoId,
          youtubeCandidates: [],
          streamCodec: "YouTube",
          upgradeStatus: "no_match",
        };
    const isSaved =
      this.state.favoriteIds.has(trackId) || this.state.tracks.some((t) => t.id === trackId);
    const cap = this.getAcquisitionSessionAndApi(trackId);
    if (cap && isSaved) {
      try {
        await cap.api.saveOnDemandTrack({
          trackId: this.getTrackOrigin(trackId).rawTrackId,
          title: updatedEntry.title,
          artist: updatedEntry.artist,
          album: updatedEntry.album,
          durationMs: updatedEntry.durationMs,
          youtubeVideoId: videoId,
          ...(updatedEntry.artworkUrl ? { artworkUrl: updatedEntry.artworkUrl } : {}),
          favorite: this.state.favoriteIds.has(trackId),
        });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Could not save On Demand candidate";
        this.emit({ statusMessage: message });
        return message;
      }
    }

    const wasPinned = this.state.pinnedTrackIds.has(trackId);
    try {
      if (wasPinned) await this.unpinTrack(trackId);
      await this.audio.invalidateTrackCache?.(trackId);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not replace cached audio";
      this.emit({ statusMessage: message });
      return message;
    }
    this.emit({ onDemand: { ...this.state.onDemand, [trackId]: updatedEntry } });

    if (this.state.queue.some((track) => track.id === trackId)) {
      if (this.state.queue[this.state.queueIndex]?.id === trackId) {
        this.audio.setQueue(
          this.state.queue.map((track) => this.buildAudioTrackRef(track)),
          this.state.queueIndex,
          this.latestAudioPositionMs,
          this.autoPlayIntent || Boolean(this.state.audio.error),
        );
      } else {
        this.syncUpcomingAudioQueue(this.state.queue, this.state.queueIndex);
      }
    }
    if (wasPinned && queueTrack) await this.pinTrack(queueTrack);
    return null;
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

  private fetchLyricsDocument(
    api: GraceApiClient,
    origin: TrackOrigin,
    track: Track,
  ): Promise<LyricsDocument | null> {
    return isOnDemandTrackId(origin.rawTrackId)
      ? api.getOnDemandLyrics({
          trackId: origin.rawTrackId,
          artist: track.artist,
          title: track.title,
          album: track.album,
          durationMs: track.durationMs,
        })
      : api.getLyrics(origin.rawTrackId);
  }

  private emitLyricsResult(doc: LyricsDocument | null): void {
    this.emit({ lyrics: doc, lyricsStatus: doc && doc.lines.length > 0 ? "ready" : "absent" });
  }

  private readLocalLyrics(trackId: string): LyricsDocument | null {
    const raw = this.offline?.getLocalLyrics?.(trackId);
    if (!raw) return null;
    try {
      return parseLyricsDocument(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  }

  async loadLyricsForTrack(track: Track): Promise<void> {
    this.loadedLyricsTrackId = track.id;
    const origin = this.getTrackOrigin(track.id);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      const localDoc = this.readLocalLyrics(origin.rawTrackId) ?? this.readLocalLyrics(track.id);
      this.emitLyricsResult(localDoc);
      return;
    }

    const session = this.remoteSessions.get(origin.environmentId);
    if (session?.status === "offline" || this.state.syncStatus === "offline") {
      const localDoc = this.readLocalLyrics(track.id);
      if (localDoc) {
        this.emitLyricsResult(localDoc);
        return;
      }
    }

    const api = session?.api;
    if (!api) {
      this.emitLyricsResult(null);
      return;
    }

    this.emit({ lyrics: null, lyricsStatus: "loading" });
    try {
      const doc = await this.fetchLyricsDocument(api, origin, track);
      if (this.state.currentTrack?.id !== track.id) return;
      if (doc && this.state.pinnedTrackIds.has(track.id)) {
        this.offline?.saveLocalLyrics?.(track.id, JSON.stringify(doc));
      }
      this.emitLyricsResult(doc);
    } catch {
      if (this.state.currentTrack?.id !== track.id) return;
      const localDoc = this.readLocalLyrics(track.id);
      if (localDoc) {
        this.emitLyricsResult(localDoc);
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
    this.persistPinRevisionsNow();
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

  async unpinTracks(
    trackIds: ReadonlyArray<TrackId>,
    shouldContinue?: () => boolean,
  ): Promise<{
    readonly unpinnedIds: ReadonlyArray<TrackId>;
    readonly failedIds: ReadonlyArray<TrackId>;
    readonly skippedIds: ReadonlyArray<TrackId>;
    readonly cancelled: boolean;
  }> {
    if (!this.offline || trackIds.length === 0) {
      return { unpinnedIds: [], failedIds: [], skippedIds: [], cancelled: false };
    }
    const attempted = new Set<TrackId>();
    const unpinnedIds: Array<TrackId> = [];
    const failedIds: Array<TrackId> = [];
    const skippedIds: Array<TrackId> = [];
    let cancelled = false;

    for (const trackId of trackIds) {
      if (shouldContinue && !shouldContinue()) {
        cancelled = true;
        break;
      }
      if (attempted.has(trackId)) continue;
      attempted.add(trackId);
      if (!this.state.pinnedTrackIds.has(trackId)) {
        skippedIds.push(trackId);
        continue;
      }
      try {
        await this.offline.unpinTrack(trackId);
        unpinnedIds.push(trackId);
      } catch {
        failedIds.push(trackId);
      }
    }

    if (unpinnedIds.length > 0) {
      const nextPinned = new Set(this.state.pinnedTrackIds);
      let nextUnavailableCopy: Set<TrackId> | null = null;
      for (const trackId of unpinnedIds) {
        nextPinned.delete(trackId);
        delete this.pinRevisions[trackId];
        const origin = this.getTrackOrigin(trackId);
        if (origin.environmentId !== LOCAL_ENVIRONMENT_ID) {
          const session = this.remoteSessions.get(origin.environmentId);
          if (
            session &&
            isRemoteEnvUnavailable(session.status) &&
            !this.localDuplicateMap.has(trackId) &&
            !(nextUnavailableCopy ?? this.state.unavailableTrackIds).has(trackId)
          ) {
            if (nextUnavailableCopy === null) {
              nextUnavailableCopy = new Set(this.state.unavailableTrackIds);
            }
            nextUnavailableCopy.add(trackId);
          }
        }
      }
      this.persistPinRevisionsNow();
      this.emit({
        pinnedTrackIds: nextPinned,
        ...(nextUnavailableCopy !== null ? { unavailableTrackIds: nextUnavailableCopy } : {}),
      });
    }

    return { unpinnedIds, failedIds, skippedIds, cancelled };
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

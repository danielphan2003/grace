// @effect-diagnostics globalFetch:off globalTimers:off globalDate:off -- browser external store coordinating Web Audio, OPFS, multi-environment WebSocket sync, real queue, favorites, and sleep timer.
import {
  audioRevisionOf,
  isInt,
  parsePlaybackQueueState,
  PlaybackClock,
  parseFavoriteMutationResponse,
} from "@grace/client-runtime";
import { isNonEmptyString } from "@grace/contracts";
import * as Predicate from "effect/Predicate";
import { Catalog } from "./Catalog.ts";
import type { CatalogDeltaHint } from "./Catalog.ts";

import { LiveSync } from "./LiveSync.ts";
import {
  clampLyricsOffsetMs,
  defaultRemoteCapabilities,
  foldSearchText,
  IDLE_OFFLINE_PROGRESS,
  isOnDemandTrackId,
  isUnupgradedOnDemandId,
  LOCAL_ENVIRONMENT_CAPABILITIES,
  LOCAL_ENVIRONMENT_ID,
  mergeEnvironmentCapabilities,
  mergeEnvironmentLibraries,
  OFFLINE_POLICIES,
  PlaybackTelemetryEngine,
  readEnvironmentFilter,
  readStoredFavoriteTimestamps,
  readStoredLyricsPrefs,
  readStoredShuffleConfig,
  resolveTrackOrigin,
  scopedStorageKey,
  scopedTrackIdForEnvironment,
  selectEnvironmentForCapability,
  shuffleTracksWithConfig,
  writeEnvironmentFilter,
  writeStoredFavoriteTimestamps,
  writeStoredLyricsPrefs,
  writeStoredShuffleConfig,
  type EnvironmentCapabilities,
  type EnvironmentConnectionStatus,
  type EnvironmentFeatures,
  type EnvironmentId,
  type EnvironmentLibrarySlice,
  type EnvironmentSummary,
  type GraceApiClient,
  type LyricsDisplayPrefs,
  type OfflinePolicy,
  type OfflineProgress,
  type OnDemandCatalogSong,
  type OnDemandEntry,
  type OnDemandUpgradeJobResponse,
  type ProviderEnvironmentUpdate,
  type ProviderSettingsResponse,
  type OnDemandYoutubeCandidate,
  type PlaybackMlStatus,
  type FederatedSyncResult,
  type RelayConfig,
  type TrackOrigin,
} from "@grace/client-runtime";
import {
  browserStorageHost,
  createEnvApiClient,
  fetchWithEnvAuth,
  fetchWithRemoteAuth,
  resolveCoverArtSrc,
  resolveCoverArtSrcForMediaSession,
  webApiClient,
} from "./webHost.ts";
import {
  isLocalCoverHash,
  isLocalTrackId,
  localLibrary,
  pickLocalDirectoryFiles,
  type LocalFileInput,
} from "./LocalLibrary.ts";
import {
  connectWithBearerToken,
  connectWithPairCode as exchangePairCode,
  DEFAULT_REMOTE_CAPABILITIES,
  disconnectRemote as clearRemoteConnection,
  getAuthHeadersForEnv,
  getFetchForEnv,
  getRemoteConnectionById,
  getRemoteConnections,
  hasRemoteConnection,
  LOCAL_ONLY_CAPABILITIES,
  parsePairingLink,
  pollPairingCode,
  probeServer,
  removeRemoteConnection,
  renameRemoteConnection,
  requestPairingCode,
  resolveEnvApiUrl,
  resolveEnvWsUrl,
  toEnvironmentCapabilities,
  toRemoteEnvCapabilities,
  updateRemoteConnectionCapabilities,
  type RemoteEnvCapabilities,
  type RemoteEnvConnection,
  type ServerProbeResult,
} from "./webAuth.ts";

export {
  OFFLINE_POLICIES,
  type EnvironmentCapabilities,
  type EnvironmentConnectionStatus,
  type EnvironmentFeatures,
  type EnvironmentId,
  type EnvironmentSummary,
  type LyricsDisplayPrefs,
  type OfflinePolicy,
  type OfflineProgress,
  type OnDemandCatalogSong,
  type OnDemandEntry,
  type OnDemandYoutubeCandidate,
  type RemoteEnvCapabilities,
  type RemoteEnvConnection,
  type ServerProbeResult,
};
import type {
  ApplyTrackLyricsRequest,
  ApplyTrackLyricsResponse,
  ApplyTrackMetadataRequest,
  ApplyTrackMetadataResponse,
  CoverUpgradeStatus,
  LibraryPlaylist,
  CreateMusicMemoryInput,
  LibraryStats,
  ListeningHistoryEntry,
  LyricsDocument,
  MemoryId,
  MusicMemory,
  PlaybackMlSettings,
  PlaybackOutcome,
  PlaybackPlatform,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  PlaybackSkipSource,
  PlaybackTrigger,
  ScanSummary,
  SimilarTracksSource,
  Track,
  TrackId,
  TrackLyricsCandidatesRequest,
  TrackLyricsCandidatesResponse,
  TrackMetadataCandidatesRequest,
  TrackMetadataCandidatesResponse,
} from "@grace/contracts";
import {
  createPlaybackState,
  reducePlayback,
  type PlaybackCommand,
  type DomainRepeatMode,
  type ShuffleConfig,
  type SkipFrequencyReport,
  type TrackSkipPrediction,
  type TrackSuggestion,
  WEB_TRANSIENT_CACHE_DEFAULT_BYTES,
} from "@grace/domain";

import {
  currentWebStorage,
  encodeFavoriteJournalEntry,
  FAVORITE_JOURNAL_CHECKPOINT_ENTRIES,
  FAVORITE_JOURNAL_COMPACT_DELAY_MS,
  FAVORITE_JOURNAL_COMPACT_ENTRIES,
  favoriteJournalStorageKey,
  favoriteSnapshotStorageKey,
  pruneFavoriteJournalEntries,
  readFavoriteJournal,
  readFavoriteJournalMeta,
  readFavoriteSnapshot,
  removeFavoriteJournal,
  replayFavoriteJournal,
  writeFavoriteJournalEntry,
  writeFavoriteJournalMeta,
  writeFavoriteSnapshot,
  type FavoriteJournalRecord,
  type FavoriteJournalReplace,
  type FavoriteStorage,
} from "./FavoritePersistence.ts";
import {
  emptyOrderedSet,
  MultiSessionFavoriteSet,
  orderedSetAdd,
  orderedSetDelete,
  rawFavoriteIdForSessionScoped,
  SingleSessionFavoriteSet,
  type MultiSessionFavoriteSection,
} from "./FavoriteSet.ts";
import { LruCache } from "../lib/lruCache.ts";
import { getNetworkContext, getNetworkProfile, OpfsAudioCache } from "./OpfsCache.ts";
import { type AudioEngineSnapshot, type ReplayGainMode, WebAudioEngine } from "./WebAudioEngine.ts";

type SleepTimerMode = "off" | "end-of-track" | "countdown";

const detectWebPlatform = (): PlaybackPlatform => {
  if (typeof window === "undefined") return "web";
  const win = window as unknown as Record<string, unknown>;
  if ("__TAURI__" in win || "__TAURI_INTERNALS__" in win || "electron" in win) {
    return "desktop";
  }
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent ?? "";
    if (/Electron|Tauri/iu.test(ua)) return "desktop";
    if (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches &&
      !/Android|iPhone|iPad|iPod|Mobile/iu.test(ua)
    ) {
      return "desktop";
    }
  }
  return "web";
};

const COOKIE_ENV_ID: EnvironmentId = "__grace_cookie__";
const SLEEP_TIMER_STORAGE_KEY = "grace.sleepTimer.v1";
const CELLULAR_LOSSLESS_STORAGE_KEY = "grace.cellularLossless.v1";
const OFFLINE_POLICY_STORAGE_KEY = "grace.offlinePolicy.v1";
const POLICY_PINS_STORAGE_KEY = "grace.policyPins.v1";
const SYNC_STATE_STORAGE_KEY = "grace.syncState.v1";
const PENDING_FAVORITES_STORAGE_KEY = "grace.pendingFavorites.v1";
const PENDING_REPINS_STORAGE_KEY = "grace.pendingRepins.v1";

export const WEB_OFFLINE_PIN_CONCURRENCY = 6;
const MAX_WEB_OFFLINE_PIN_CONCURRENCY = 16;

const normalizeOfflinePinConcurrency = (value: number | undefined): number => {
  if (value === undefined || Number.isNaN(value)) return WEB_OFFLINE_PIN_CONCURRENCY;
  if (!Number.isFinite(value)) return value > 0 ? MAX_WEB_OFFLINE_PIN_CONCURRENCY : 1;
  return Math.max(1, Math.min(MAX_WEB_OFFLINE_PIN_CONCURRENCY, Math.floor(value)));
};

const runBoundedOfflinePinPool = async <T>(
  items: ReadonlyArray<T>,
  concurrency: number,
  shouldContinue: () => boolean,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> => {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (shouldContinue()) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      try {
        await worker(items[index]!, index);
      } catch {
        // Each worker handles its own track error; keep sibling workers running.
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
};

export interface GracePlayerStoreOptions {
  readonly offlinePinConcurrency?: number;
}

interface InFlightPinOperation {
  readonly controller: AbortController;
  readonly done: Promise<void>;
  readonly resolveDone: () => void;
  readonly detach: () => void;
  succeeded: boolean;
}

interface PendingFavoriteMutation {
  readonly favorited: boolean;
  readonly updatedAtMs: number;
}

const syncStateKeyForSession = (envId: EnvironmentId, isPrimary: boolean): string =>
  isPrimary ? SYNC_STATE_STORAGE_KEY : scopedStorageKey(envId, "syncState.v1");

const trackIdFromStreamUrl = (streamUrl: string): string | null => {
  try {
    const url = new URL(streamUrl, "http://grace.local");
    const match = /^\/api\/tracks\/([^/]+)\/stream$/u.exec(url.pathname);
    return match === null ? null : decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
};

const pendingFavoritesKeyForSession = (envId: EnvironmentId, isPrimary: boolean): string =>
  isPrimary ? PENDING_FAVORITES_STORAGE_KEY : scopedStorageKey(envId, "pendingFavorites.v1");

const readPersistedPendingFavorites = (
  storageKey = PENDING_FAVORITES_STORAGE_KEY,
): Map<TrackId, PendingFavoriteMutation> => {
  const map = new Map<TrackId, PendingFavoriteMutation>();
  try {
    if (typeof localStorage === "undefined") return map;
    const raw = localStorage.getItem(storageKey);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as unknown;
    if (!Predicate.isObject(parsed)) return map;
    for (const [trackId, value] of Object.entries(parsed)) {
      if (
        isNonEmptyString(trackId) &&
        Predicate.isObject(value) &&
        typeof value.favorited === "boolean" &&
        typeof value.updatedAtMs === "number" &&
        Number.isFinite(value.updatedAtMs)
      ) {
        map.set(trackId as TrackId, {
          favorited: value.favorited,
          updatedAtMs: value.updatedAtMs,
        });
      }
    }
  } catch {
    // Storage can be disabled in private browsing.
  }
  return map;
};

const writePersistedPendingFavorites = (
  pending: ReadonlyMap<TrackId, PendingFavoriteMutation>,
  storageKey = PENDING_FAVORITES_STORAGE_KEY,
): void => {
  try {
    if (typeof localStorage === "undefined") return;
    if (pending.size === 0) {
      localStorage.removeItem(storageKey);
    } else {
      localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(pending)));
    }
  } catch {
    // Storage can be disabled in private browsing.
  }
};

const readPersistedPendingRepins = (): Set<TrackId> => {
  const set = new Set<TrackId>();
  try {
    if (typeof localStorage === "undefined") return set;
    const raw = localStorage.getItem(PENDING_REPINS_STORAGE_KEY);
    if (!raw) return set;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return set;
    for (const id of parsed) {
      if (isNonEmptyString(id)) {
        set.add(id as TrackId);
      }
    }
  } catch {
    // Storage can be disabled in private browsing.
  }
  return set;
};

const writePersistedPendingRepins = (pending: ReadonlySet<TrackId>): void => {
  try {
    if (typeof localStorage === "undefined") return;
    if (pending.size === 0) {
      localStorage.removeItem(PENDING_REPINS_STORAGE_KEY);
    } else {
      localStorage.setItem(PENDING_REPINS_STORAGE_KEY, JSON.stringify([...pending]));
    }
  } catch {
    // Storage can be disabled in private browsing.
  }
};

const readPersistedCellularLossless = (): boolean => {
  try {
    if (typeof localStorage === "undefined") return false;
    return localStorage.getItem(CELLULAR_LOSSLESS_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
};

const writePersistedCellularLossless = (enabled: boolean): void => {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(CELLULAR_LOSSLESS_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // Storage can be disabled in private browsing.
  }
};

const readPersistedOfflinePolicy = (): OfflinePolicy => {
  try {
    if (typeof localStorage === "undefined") return "custom";
    const raw = localStorage.getItem(OFFLINE_POLICY_STORAGE_KEY);
    if (raw === "favorites" || raw === "favorites_recent" || raw === "recent" || raw === "custom") {
      return raw;
    }
    return "custom";
  } catch {
    return "custom";
  }
};

const writePersistedOfflinePolicy = (policy: OfflinePolicy): void => {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(OFFLINE_POLICY_STORAGE_KEY, policy);
  } catch {
    // Storage can be disabled in private browsing.
  }
};

const readPersistedPolicyPins = (): Set<TrackId> => {
  const set = new Set<TrackId>();
  try {
    if (typeof localStorage === "undefined") return set;
    const raw = localStorage.getItem(POLICY_PINS_STORAGE_KEY);
    if (!raw) return set;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return set;
    for (const id of parsed) {
      if (isNonEmptyString(id)) set.add(id as TrackId);
    }
  } catch {
    // Storage can be disabled in private browsing.
  }
  return set;
};

const OFFLINE_RECONCILE_BATCH_SIZE = 32;

const writePersistedPolicyPins = (pins: ReadonlySet<TrackId>): void => {
  try {
    if (typeof localStorage === "undefined") return;
    if (pins.size === 0) localStorage.removeItem(POLICY_PINS_STORAGE_KEY);
    else localStorage.setItem(POLICY_PINS_STORAGE_KEY, JSON.stringify([...pins]));
  } catch {
    // Storage can be disabled in private browsing.
  }
};

const LYRICS_CACHE_MAX_ENTRIES = 128;

const tracksByIdCache = new WeakMap<ReadonlyArray<Track>, ReadonlyMap<TrackId, Track>>();

export const tracksByIdFor = (tracks: ReadonlyArray<Track>): ReadonlyMap<TrackId, Track> => {
  const cached = tracksByIdCache.get(tracks);
  if (cached !== undefined) return cached;
  const byId = new Map<TrackId, Track>();
  for (const track of tracks) byId.set(track.id, track);
  tracksByIdCache.set(tracks, byId);
  return byId;
};

export const computeDesiredPolicyPins = (
  policy: OfflinePolicy,
  tracks: ReadonlyArray<Track>,
  favoriteIds: ReadonlySet<TrackId>,
  recentTrackIds: ReadonlyArray<TrackId>,
  recentLimit = 25,
  trackLookup?: ReadonlyMap<TrackId, unknown>,
): Set<TrackId> => {
  if (policy === "custom") return new Set();
  const valid = trackLookup
    ? null
    : new Set(
        tracks
          .filter((t) => !isLocalTrackId(t.id) && !isUnupgradedOnDemandId(t.id))
          .map((t) => t.id),
      );
  const isValid = (id: TrackId): boolean =>
    trackLookup !== undefined
      ? trackLookup.has(id) && !isLocalTrackId(id) && !isUnupgradedOnDemandId(id)
      : valid!.has(id);
  const desired = new Set<TrackId>();
  if (policy === "favorites" || policy === "favorites_recent") {
    for (const id of favoriteIds) {
      if (isValid(id)) desired.add(id);
    }
  }
  if (policy === "recent" || policy === "favorites_recent") {
    let added = 0;
    for (const id of recentTrackIds) {
      if (added >= recentLimit) break;
      if (isValid(id)) {
        desired.add(id);
        added += 1;
      }
    }
  }
  return desired;
};

interface PersistedSyncState {
  readonly cursor: number;
  readonly legacyFavoriteIds: ReadonlyArray<TrackId> | null;
  readonly recentHistory: ReadonlyArray<{
    readonly trackId: TrackId;
    readonly lastPositionMs: number;
  }>;
}

interface PersistedSyncStateWrite {
  readonly cursor: number;
  readonly favoriteIds?: ReadonlyArray<TrackId>;
  readonly recentHistory: ReadonlyArray<{
    readonly trackId: TrackId;
    readonly lastPositionMs: number;
  }>;
}

const readPersistedSyncState = (storageKey = SYNC_STATE_STORAGE_KEY): PersistedSyncState | null => {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      !Predicate.isObject(parsed) ||
      typeof parsed.cursor !== "number" ||
      !Number.isInteger(parsed.cursor) ||
      parsed.cursor < 0 ||
      !Array.isArray(parsed.recentHistory)
    ) {
      return null;
    }
    const hasLegacyFavoriteIds = Object.hasOwn(parsed, "favoriteIds");
    if (
      hasLegacyFavoriteIds &&
      (!Array.isArray(parsed.favoriteIds) || !parsed.favoriteIds.every(isNonEmptyString))
    ) {
      return null;
    }
    const recentHistory: Array<{ trackId: TrackId; lastPositionMs: number }> = [];
    for (const item of parsed.recentHistory) {
      if (
        Predicate.isObject(item) &&
        isNonEmptyString(item.trackId) &&
        typeof item.lastPositionMs === "number" &&
        Number.isFinite(item.lastPositionMs)
      ) {
        recentHistory.push({
          trackId: item.trackId as TrackId,
          lastPositionMs: item.lastPositionMs,
        });
      }
    }
    return {
      cursor: parsed.cursor,
      legacyFavoriteIds: hasLegacyFavoriteIds
        ? (parsed.favoriteIds as unknown as ReadonlyArray<TrackId>)
        : null,
      recentHistory,
    };
  } catch {
    return null;
  }
};

const writePersistedSyncState = (
  value: PersistedSyncStateWrite,
  storageKey = SYNC_STATE_STORAGE_KEY,
): void => {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    // Storage can be disabled in private browsing.
  }
};

const removeStorageKey = (storageKey: string): void => {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(storageKey);
  } catch {
    // Storage can be disabled in private browsing.
  }
};

interface LoadedSessionFavorites {
  readonly favoriteIds: ReadonlyArray<TrackId>;
  readonly favoriteAddedAtMs: Map<TrackId, number>;
  readonly snapshotPresent: boolean;
  readonly snapshotCorrupt: boolean;
  readonly legacyFavoriteIds: ReadonlyArray<TrackId> | null;
  readonly journalEpoch: number;
  readonly journalBaseSeq: number;
  readonly journalCorrupt: boolean;
  readonly journalBaselineCorrupt: boolean;
  readonly journalOverflow: boolean;
  readonly journalEntries: number;
  readonly journalMaxSeq: number;
}

const loadPersistedSessionFavorites = (
  envId: EnvironmentId,
  isPrimary: boolean,
  persistedSync: PersistedSyncState | null,
  legacyTimestamps: ReadonlyMap<TrackId, number>,
  primaryRemoteEnvId: EnvironmentId | null,
): LoadedSessionFavorites => {
  const storage = currentWebStorage();
  const snapshot = readFavoriteSnapshot(storage, favoriteSnapshotStorageKey(envId, isPrimary));
  const useSnapshot = snapshot.present && !snapshot.corrupt;
  const baseFavoriteIds: ReadonlyArray<TrackId> = useSnapshot
    ? snapshot.favoriteIds
    : (persistedSync?.legacyFavoriteIds ?? []);
  const baseTimestamps = new Map<TrackId, number>();
  if (useSnapshot && snapshot.hasTimestamps) {
    for (const [id, ts] of snapshot.favoriteAddedAtMs) baseTimestamps.set(id, ts);
  } else {
    for (const rawId of baseFavoriteIds) {
      const scopedId = scopedTrackIdForEnvironment(envId, rawId, primaryRemoteEnvId);
      const ts = legacyTimestamps.get(scopedId);
      if (ts !== undefined && ts > 0) baseTimestamps.set(rawId, ts);
    }
  }
  const journalEpoch = useSnapshot ? snapshot.journalEpoch : 0;
  const journal = readFavoriteJournal(
    storage,
    favoriteJournalStorageKey(envId, isPrimary),
    journalEpoch,
  );
  const replayed = replayFavoriteJournal(journal.entries, baseFavoriteIds, baseTimestamps);
  return {
    favoriteIds: [...replayed.favoriteIds],
    favoriteAddedAtMs: replayed.favoriteAddedAtMs,
    snapshotPresent: snapshot.present,
    snapshotCorrupt: snapshot.corrupt,
    legacyFavoriteIds: persistedSync?.legacyFavoriteIds ?? null,
    journalEpoch,
    journalBaseSeq: journal.baseSeq,
    journalCorrupt: journal.corrupt && !journal.overflow,
    journalBaselineCorrupt: journal.baselineCorrupt && !journal.overflow,
    journalOverflow: journal.overflow,
    journalEntries: journal.entries.length,
    journalMaxSeq: journal.maxSeq,
  };
};

const mergeInitialFavoriteTimestamps = (
  legacyTimestamps: ReadonlyMap<TrackId, number>,
  loaded: LoadedSessionFavorites,
): Map<TrackId, number> => {
  const merged = new Map<TrackId, number>(legacyTimestamps);
  const loadedHasFavorites =
    (loaded.snapshotPresent && !loaded.snapshotCorrupt) ||
    loaded.journalEntries > 0 ||
    loaded.legacyFavoriteIds !== null;
  if (!loadedHasFavorites) return merged;
  for (const key of merged.keys()) {
    if (isLocalTrackId(key) || key.includes(":")) continue;
    merged.delete(key);
  }
  for (const [id, ts] of loaded.favoriteAddedAtMs) merged.set(id, ts);
  return merged;
};

interface FavoritePersistenceState {
  epoch: number;
  baseSeq: number;
  seq: number;
  totalEntries: number;
  compactionAttempted: boolean;
  readonly pendingEntries: Array<{ seq: number | null; payload: string }>;
  dirty: boolean;
  compactionTimer: ReturnType<typeof setTimeout> | null;
  compactionTimerStorage: FavoriteStorage | null;
  legacyUnmigratedIds: ReadonlyArray<TrackId> | null;
}

interface SessionFavoriteState {
  order: ReadonlySet<TrackId>;
  readonly persistence: FavoritePersistenceState;
}

const createFavoritePersistenceState = (
  loaded?: LoadedSessionFavorites,
): FavoritePersistenceState => ({
  epoch: loaded?.journalEpoch ?? 0,
  baseSeq: loaded?.journalBaseSeq ?? 0,
  seq: loaded?.journalMaxSeq ?? 0,
  totalEntries: loaded?.journalEntries ?? 0,
  compactionAttempted: false,
  pendingEntries: [],
  dirty: loaded?.journalCorrupt ?? false,
  compactionTimer: null,
  compactionTimerStorage: null,
  legacyUnmigratedIds:
    loaded !== undefined && !loaded.snapshotPresent && loaded.legacyFavoriteIds !== null
      ? loaded.legacyFavoriteIds
      : null,
});

const EMPTY_TRACK_ID_SET: ReadonlySet<TrackId> = new Set();

const trackIdSetsEqual = (a: ReadonlySet<TrackId>, b: ReadonlySet<TrackId>): boolean => {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
};

const favoriteTimestampsEqual = (
  a: ReadonlyMap<TrackId, number>,
  b: ReadonlyMap<TrackId, number>,
): boolean => {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [id, ts] of a) {
    if (b.get(id) !== ts) return false;
  }
  return true;
};

const computeUnavailableTrackIds = (
  baseUnavailable: ReadonlySet<TrackId>,
  pinned: ReadonlySet<TrackId>,
): ReadonlySet<TrackId> => {
  if (baseUnavailable.size === 0 || pinned.size === 0) return baseUnavailable;
  if (pinned.size <= baseUnavailable.size) {
    let next: Set<TrackId> | null = null;
    for (const id of pinned) {
      if (baseUnavailable.has(id)) {
        if (next === null) next = new Set(baseUnavailable);
        next.delete(id);
      }
    }
    return next ?? baseUnavailable;
  }
  const next = new Set<TrackId>();
  for (const id of baseUnavailable) {
    if (!pinned.has(id)) next.add(id);
  }
  return next.size === baseUnavailable.size ? baseUnavailable : next;
};

const MAP_DELETED = Symbol("map-deleted");
type MapChange<V> = V | typeof MAP_DELETED;
// Overlay snapshots keep published maps immutable while making incremental edits O(delta).
// Collapsing bounds lookup chain depth and materializing bounds long-lived delta size.
const MAP_FLATTEN_DEPTH = 24;

class ImmutableDeltaMap<K, V> implements ReadonlyMap<K, V> {
  readonly size: number;
  readonly depth: number;
  readonly base: ReadonlyMap<K, V>;
  readonly changes: ReadonlyMap<K, MapChange<V>>;
  constructor(
    base: ReadonlyMap<K, V>,
    changes: ReadonlyMap<K, MapChange<V>>,
    depth: number,
    size: number,
  ) {
    this.base = base;
    this.changes = changes;
    this.depth = depth;
    this.size = size;
  }

  get(key: K): V | undefined {
    let node: ReadonlyMap<K, V> | ImmutableDeltaMap<K, V> = this;
    while (node instanceof ImmutableDeltaMap) {
      if (node.changes.has(key)) {
        const value = node.changes.get(key)!;
        return value === MAP_DELETED ? undefined : (value as V);
      }
      node = node.base;
    }
    return node.get(key);
  }

  has(key: K): boolean {
    let node: ReadonlyMap<K, V> | ImmutableDeltaMap<K, V> = this;
    while (node instanceof ImmutableDeltaMap) {
      if (node.changes.has(key)) return node.changes.get(key) !== MAP_DELETED;
      node = node.base;
    }
    return node.has(key);
  }

  private materialize(): Map<K, V> {
    const chain: Array<ReadonlyMap<K, MapChange<V>>> = [];
    let node: ReadonlyMap<K, V> | ImmutableDeltaMap<K, V> = this;
    while (node instanceof ImmutableDeltaMap) {
      chain.push(node.changes);
      node = node.base;
    }
    const result = new Map<K, V>(node);
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      for (const [key, value] of chain[index]!) {
        if (value === MAP_DELETED) result.delete(key);
        else result.set(key, value as V);
      }
    }
    return result;
  }

  entries(): MapIterator<[K, V]> {
    return this.materialize().entries();
  }

  keys(): MapIterator<K> {
    return this.materialize().keys();
  }

  values(): MapIterator<V> {
    return this.materialize().values();
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.materialize().entries();
  }

  forEach(callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.materialize()) {
      callbackfn.call(thisArg, value, key, this);
    }
  }
}

const mapWithChanges = <K, V>(
  base: ReadonlyMap<K, V>,
  changes: ReadonlyMap<K, MapChange<V>> | null,
): ReadonlyMap<K, V> => {
  if (changes === null || changes.size === 0) return base;
  let root: ReadonlyMap<K, V> = base;
  let net: ReadonlyMap<K, MapChange<V>> = changes;
  if (base instanceof ImmutableDeltaMap && base.depth >= MAP_FLATTEN_DEPTH) {
    // Collapse the overlay chain into one delta relative to the root instead of copying
    // the whole map. This keeps lookup depth bounded and edit cost amortized O(1).
    const chain: Array<ReadonlyMap<K, MapChange<V>>> = [changes];
    let node: ReadonlyMap<K, V> | ImmutableDeltaMap<K, V> = base;
    while (node instanceof ImmutableDeltaMap) {
      chain.push(node.changes);
      node = node.base;
    }
    root = node;
    const combined = new Map<K, MapChange<V>>();
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      for (const [key, value] of chain[index]!) combined.set(key, value);
    }
    net = combined;
  }
  let size = root.size;
  for (const [key, value] of net) {
    const existed = root.has(key);
    if (value === MAP_DELETED) {
      if (existed) size -= 1;
    } else if (!existed) {
      size += 1;
    }
  }
  if (net.size >= Math.max(64, root.size >> 2)) {
    const flattened = new Map<K, V>(root);
    for (const [key, value] of net) {
      if (value === MAP_DELETED) flattened.delete(key);
      else flattened.set(key, value as V);
    }
    return flattened;
  }
  const depth = root instanceof ImmutableDeltaMap ? root.depth + 1 : 1;
  return new ImmutableDeltaMap(root, net, depth, size);
};

const buildTrackIndexes = (
  tracks: ReadonlyArray<Track>,
  prevTracks?: ReadonlyArray<Track>,
  prevSearchIndex?: ReadonlyMap<TrackId, string>,
  prevTracksById?: ReadonlyMap<TrackId, Track>,
): {
  readonly searchIndex: ReadonlyMap<TrackId, string>;
  readonly tracksById: ReadonlyMap<TrackId, Track>;
} => {
  if (
    prevTracks &&
    prevSearchIndex &&
    prevTracksById &&
    tracks.length === prevTracks.length &&
    prevSearchIndex.size === prevTracks.length &&
    prevTracksById.size === prevTracks.length
  ) {
    let searchIndex: Map<TrackId, string> | null = null;
    let tracksById: Map<TrackId, Track> | null = null;
    let samePositions = true;
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i]!;
      const prevTrack = prevTracks[i]!;
      if (track === prevTrack) continue;
      if (track.id !== prevTrack.id) {
        samePositions = false;
        break;
      }
      if (tracksById === null) tracksById = new Map(prevTracksById);
      tracksById.set(track.id, track);
      if (
        prevTrack.title !== track.title ||
        prevTrack.album !== track.album ||
        prevTrack.artist !== track.artist
      ) {
        if (searchIndex === null) searchIndex = new Map(prevSearchIndex);
        searchIndex.set(track.id, foldSearchText(`${track.title} ${track.album} ${track.artist}`));
      }
    }
    if (samePositions) {
      return {
        searchIndex: searchIndex ?? prevSearchIndex,
        tracksById: tracksById ?? prevTracksById,
      };
    }
  }

  const searchIndex = new Map<TrackId, string>();
  const tracksById = new Map<TrackId, Track>();
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i]!;
    tracksById.set(track.id, track);
    if (prevSearchIndex && prevTracksById) {
      const prevTrack = prevTracksById.get(track.id);
      if (
        prevTrack !== undefined &&
        (prevTrack === track ||
          (prevTrack.title === track.title &&
            prevTrack.album === track.album &&
            prevTrack.artist === track.artist))
      ) {
        const prevFolded = prevSearchIndex.get(track.id);
        if (prevFolded !== undefined) {
          searchIndex.set(track.id, prevFolded);
          continue;
        }
      }
    }
    searchIndex.set(track.id, foldSearchText(`${track.title} ${track.album} ${track.artist}`));
  }
  return { searchIndex, tracksById };
};

interface PersistedSleepTimer {
  readonly mode: SleepTimerMode;
  readonly minutes: number | null;
  readonly deadlineMs: number | null;
}

const readPersistedSleepTimer = (): PersistedSleepTimer | null => {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(SLEEP_TIMER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedSleepTimer>;
    if (parsed.mode === "end-of-track") {
      return { mode: "end-of-track", minutes: null, deadlineMs: null };
    }
    if (
      parsed.mode === "countdown" &&
      typeof parsed.deadlineMs === "number" &&
      Number.isFinite(parsed.deadlineMs)
    ) {
      return {
        mode: "countdown",
        minutes:
          typeof parsed.minutes === "number" && Number.isFinite(parsed.minutes)
            ? parsed.minutes
            : null,
        deadlineMs: parsed.deadlineMs,
      };
    }
    return null;
  } catch {
    return null;
  }
};

const writePersistedSleepTimer = (value: PersistedSleepTimer | null): void => {
  try {
    if (typeof localStorage === "undefined") return;
    if (value === null) {
      localStorage.removeItem(SLEEP_TIMER_STORAGE_KEY);
    } else {
      localStorage.setItem(SLEEP_TIMER_STORAGE_KEY, JSON.stringify(value));
    }
  } catch {
    // Storage can be disabled in private browsing.
  }
};

interface CatalogMergeDeltaHint extends CatalogDeltaHint {
  readonly environmentId: EnvironmentId;
}

interface WebRemoteSession {
  id: EnvironmentId;
  readonly isCookieSession: boolean;
  isPrimary: boolean;
  serverUrl: string;
  name: string;
  relay?: RelayConfig;
  status: EnvironmentConnectionStatus;
  wsStatus: "connecting" | "live" | "offline";
  capabilities: EnvironmentCapabilities;
  remoteCapabilities: RemoteEnvCapabilities;
  capabilitiesProbed: boolean;
  error: string | null;
  tracks: ReadonlyArray<Track>;
  stats: LibraryStats | null;
  playlists: readonly LibraryPlaylist[];
  favoriteIds: Set<TrackId>;
  favoriteAddedAtMs: Map<TrackId, number>;
  pendingFavorites: Map<TrackId, PendingFavoriteMutation>;
  readonly favoriteSeqByTrack: Map<TrackId, number>;
  readonly favoriteQueueByTrack: Map<TrackId, Promise<void>>;
  replayFavoritesInFlight: Promise<boolean> | null;
  memories: ReadonlyArray<MusicMemory>;
  memoriesLoaded: boolean;
  historyEntries: ReadonlyArray<ListeningHistoryEntry>;
  readonly historyPositions: Map<TrackId, number>;
  userSyncCursor: number;
  catalog: Catalog;
  sync: LiveSync;
  api: GraceApiClient;
}

export interface GracePlayerState {
  readonly tracks: ReadonlyArray<Track>;
  readonly onDemand: Readonly<Record<string, OnDemandEntry>>;

  readonly stats: LibraryStats | null;
  readonly isScanning: boolean;
  readonly lastScan: ScanSummary | null;
  readonly queue: ReadonlyArray<Track>;
  readonly queueIndex: number;
  readonly queueSourceLabel: string;
  readonly currentTrack: Track | null;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
  readonly recentTrackIds: ReadonlyArray<TrackId>;
  readonly memories: ReadonlyArray<MusicMemory>;
  readonly lyrics: LyricsDocument | null;
  readonly lyricsStatus: "idle" | "loading" | "ready" | "absent" | "error";
  readonly lyricsOffsetMs: number;
  readonly lyricsPrefs: LyricsDisplayPrefs;
  /** Snapshot captured on non-position audio transitions; live UI reads PlaybackClock instead. */
  readonly audio: AudioEngineSnapshot;
  readonly shuffle: boolean;
  readonly shuffleBypassedTiering: boolean;
  readonly shuffleConfig: ShuffleConfig;
  readonly mlSettings: PlaybackMlSettings;
  readonly telemetryRevision: number;
  readonly repeatMode: DomainRepeatMode;
  readonly sleepTimerMode: SleepTimerMode;
  readonly sleepTimerMinutes: number | null;
  readonly sleepDeadlineMs: number | null;
  readonly pinned: ReadonlySet<TrackId>;
  readonly pinning: ReadonlySet<TrackId>;
  readonly cachedTrackCount: number;
  readonly cachedBytes: number;
  readonly cachedTrackIds: ReadonlySet<TrackId>;
  readonly cacheStorageMode: "opfs" | "memory";
  readonly wsStatus: "connecting" | "live" | "offline";
  readonly queueRevision: number;
  readonly statusMessage: string | null;
  readonly cellularLossless: boolean;
  readonly offlinePolicy: OfflinePolicy;
  readonly offlineProgress: OfflineProgress;
  readonly searchIndex: ReadonlyMap<TrackId, string>;
  readonly localTrackCount: number;
  readonly remoteStatus: "unlinked" | "connecting" | "connected" | "auth_error";
  readonly remoteName: string | null;
  readonly remoteServerUrl: string;
  readonly remoteCapabilities: RemoteEnvCapabilities;
  readonly environments: ReadonlyArray<EnvironmentSummary>;
  readonly environmentFilter: "all" | EnvironmentId;
  readonly effectiveCapabilities: EnvironmentFeatures;
  readonly trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>;
  readonly unavailableTrackIds: ReadonlySet<TrackId>;
  readonly pairingSession: {
    readonly serverUrl: string;
    readonly code: string;
    readonly secret: string;
    readonly expiresAtMs: number;
    readonly relay?: RelayConfig;
  } | null;
}

export class GracePlayerStore {
  private readonly listeners = new Set<() => void>();
  private readonly offlinePinConcurrency: number;
  private readonly cache = new OpfsAudioCache(WEB_TRANSIENT_CACHE_DEFAULT_BYTES);
  private readonly engine: WebAudioEngine;
  private readonly telemetry: PlaybackTelemetryEngine;
  private telemetrySyncInFlight: Promise<boolean> | null = null;
  private telemetryFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly upgradePolls = new Map<string, number>();
  private readonly onDemandEnvByTrackId = new Map<TrackId, EnvironmentId>();
  private readonly lyricsCache = new LruCache<
    TrackId,
    { readonly updatedAtMs: number; readonly doc: LyricsDocument | null }
  >(LYRICS_CACHE_MAX_ENTRIES);
  private lyricsFetchInFlight: {
    readonly trackId: TrackId;
    readonly updatedAtMs: number;
    readonly promise: Promise<void>;
  } | null = null;

  private readonly clock = new PlaybackClock(() => ({
    isPlaying: this.state.audio.isPlaying,
    appVisible: !document.hidden,
    positionMs: this.engine.getPositionMs(),
    playbackRate: this.state.audio.playbackRate,
    lyricsOffsetMs: this.state.lyricsOffsetMs,
    lyrics: this.state.lyrics,
  }));
  readonly getClockSnapshot = this.clock.getClockSnapshot;
  readonly timeline = this.clock.subscribeClock("timeline");
  readonly miniClock = this.clock.subscribeClock("mini");
  readonly lyricsClock = this.clock.subscribeClock("lyrics");

  private readonly sessions = new Map<EnvironmentId, WebRemoteSession>();
  private trackOrigins: ReadonlyMap<TrackId, TrackOrigin> = new Map();
  private localDuplicateMap: ReadonlyMap<TrackId, TrackId> = new Map();
  private memoryEnvironments = new Map<MemoryId, EnvironmentId>();
  private sleepTimeout: ReturnType<typeof setTimeout> | null = null;
  private statusMessageTimer: ReturnType<typeof setTimeout> | null = null;
  private unshuffledQueue: ReadonlyArray<Track> | null = null;
  private pendingRemoteQueue: PlaybackQueueState | null = null;
  private pendingRepinIds = readPersistedPendingRepins();
  private queueSyncInFlight: Promise<void> | null = null;
  private pendingQueueSyncRevision = 0;
  private revisionReconcileChain: Promise<void> = Promise.resolve();
  private remotePosition = 0;
  private shuffleSalt = 17;
  private queueMembershipRevision = 0;
  private syncedQueueTrackIds: ReadonlyArray<TrackId> = [];
  private lyricsVisible = false;
  private memoriesLoaded = false;
  private initialized = false;
  private remoteExplicitlyUnlinked = false;
  private localTracks: ReadonlyArray<Track> = [];
  private localFavoriteIds = new Set<TrackId>();
  private localFavoriteAddedAtMs = new Map<TrackId, number>();
  private localMemories: ReadonlyArray<MusicMemory> = [];
  private localHistoryEntries: ReadonlyArray<ListeningHistoryEntry> = [];
  private readonly historyPositions = new Map<TrackId, number>();
  private pairingPollTimer: ReturnType<typeof setInterval> | null = null;
  private pairingPollGeneration = 0;
  private cachedCatalogMergeState: {
    readonly localTracks: ReadonlyArray<Track>;
    readonly primaryRemoteEnvId: EnvironmentId | null;
    readonly sessionSig: ReadonlyArray<
      readonly [EnvironmentId, EnvironmentConnectionStatus, ReadonlyArray<Track>]
    >;
    readonly tracks: ReadonlyArray<Track>;
    readonly trackOrigins: ReadonlyMap<TrackId, TrackOrigin>;
    readonly trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>;
    readonly localDuplicateMap: ReadonlyMap<TrackId, TrackId>;
    readonly baseUnavailableTrackIds: ReadonlySet<TrackId>;
    readonly searchIndex: ReadonlyMap<TrackId, string>;
    readonly tracksById: ReadonlyMap<TrackId, Track>;
  } | null = null;
  private favoritesRevision = 0;
  private favoritesForceFullRebuild = false;
  private readonly sessionFavoriteStates = new WeakMap<WebRemoteSession, SessionFavoriteState>();
  private localFavoriteOrder: ReadonlySet<TrackId> = emptyOrderedSet<TrackId>();
  private virtualOnDemandFavoriteIds: ReadonlyArray<TrackId> = [];
  private cachedFavoritesState: {
    revision: number;
    readonly primaryRemoteEnvId: EnvironmentId | null;
    readonly localFavoriteIds: ReadonlySet<TrackId>;
    readonly localFavoriteIdsSize: number;
    readonly localFavoriteAddedAtMs: ReadonlyMap<TrackId, number>;
    readonly localFavoriteAddedAtMsSize: number;
    readonly sessions: ReadonlyArray<{
      readonly id: EnvironmentId;
      readonly favoriteIds: ReadonlySet<TrackId>;
      readonly favoriteIdsSize: number;
      readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
      readonly favoriteAddedAtMsSize: number;
      readonly pendingFavorites: ReadonlyMap<TrackId, PendingFavoriteMutation>;
      readonly pendingFavoritesSize: number;
    }>;
    favoriteIds: ReadonlySet<TrackId>;
    favoriteIdsSize: number;
    favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
  } | null = null;
  private cachedUnavailableState: {
    readonly base: ReadonlySet<TrackId>;
    readonly pinned: ReadonlySet<TrackId>;
    readonly unavailableTrackIds: ReadonlySet<TrackId>;
  } | null = null;
  private lastPersistedFavoriteTimestamps: ReadonlyMap<TrackId, number> | null = null;
  private skipNextLegacyFavoriteTimestampPersist = false;
  private cachedSuggestionsState: {
    readonly tracks: ReadonlyArray<Track>;
    readonly favoriteIds: ReadonlySet<TrackId>;
    readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
    readonly telemetryRevision: number;
    readonly mlSettings: PlaybackMlSettings;
    readonly limit: number;
    readonly suggestions: ReadonlyArray<TrackSuggestion<Track>>;
  } | null = null;
  private state: GracePlayerState;

  constructor(options: GracePlayerStoreOptions = {}) {
    this.offlinePinConcurrency = normalizeOfflinePinConcurrency(options.offlinePinConcurrency);
    this.engine = new WebAudioEngine(
      this.cache,
      (audio) => this.updateAudioSnapshot(audio),
      () => this.handleTrackEnded(),
      (track) => this.resolveStreamUrl(track),
      () => {
        if (getNetworkProfile() === "cellular" && !this.state.cellularLossless) {
          this.setState({
            statusMessage: "Opus transcode unavailable; streaming lossless",
          });
        }
      },
      {
        hasLocalAudio: (track) => isLocalTrackId(track.id) || this.localDuplicateMap.has(track.id),
        readLocalAudio: (track) => {
          const localId = this.localDuplicateMap.get(track.id) ?? track.id;
          return localLibrary.readAudioBlob(localId);
        },
        fetchStream: (track, streamUrl) => {
          if (track.id.startsWith("od_") || track.id.startsWith("yt_")) {
            return fetchWithRemoteAuth(streamUrl);
          }
          const origin = this.getTrackOrigin(track.id);
          return fetchWithEnvAuth(origin.environmentId, streamUrl);
        },
        issueStreamTicket: async (track, streamUrl) => {
          const origin = this.getTrackOrigin(track.id);
          if (origin.environmentId === LOCAL_ENVIRONMENT_ID) return null;
          const conn = getRemoteConnectionById(origin.environmentId);
          if (conn === null || conn.relay !== undefined) return null;
          const trackId = trackIdFromStreamUrl(streamUrl);
          if (trackId === null) return null;
          try {
            const res = await fetchWithEnvAuth(origin.environmentId, "/api/auth/stream-ticket", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ trackId }),
            });
            if (!res.ok) return null;
            const raw: unknown = await res.json();
            return Predicate.isObject(raw) && isNonEmptyString(raw.ticket) && isInt(raw.expiresAtMs)
              ? { ticket: raw.ticket, expiresAtMs: raw.expiresAtMs }
              : null;
          } catch {
            return null;
          }
        },
        resolveCoverUrl: (track) => {
          const origin = this.getTrackOrigin(track.id);
          const envId = this.localDuplicateMap.has(track.id)
            ? LOCAL_ENVIRONMENT_ID
            : origin.environmentId;
          return resolveCoverArtSrcForMediaSession(track.coverHash, envId);
        },
      },
    );

    const initialConnections = getRemoteConnections();
    const initialPrimary = initialConnections[0] ?? null;
    const initialFilter = readEnvironmentFilter(browserStorageHost);
    const validFilter =
      initialFilter === "all" ||
      initialFilter === LOCAL_ENVIRONMENT_ID ||
      initialConnections.some((conn) => conn.environmentId === initialFilter)
        ? initialFilter
        : "all";

    const persistedPrimarySync = readPersistedSyncState(SYNC_STATE_STORAGE_KEY);
    const persistedPrimaryPendingFavs = readPersistedPendingFavorites(
      PENDING_FAVORITES_STORAGE_KEY,
    );
    if (persistedPrimarySync !== null) {
      for (const item of persistedPrimarySync.recentHistory) {
        this.historyPositions.set(item.trackId, item.lastPositionMs);
      }
    }

    const initialEnvironments: Array<EnvironmentSummary> = [
      {
        id: LOCAL_ENVIRONMENT_ID,
        name: "Local",
        kind: "local",
        isRelayed: false,
        status: "local",
        capabilities: LOCAL_ENVIRONMENT_CAPABILITIES,
        trackCount: 0,
        isPrimary: true,
        error: null,
      },
    ];
    for (const [idx, conn] of initialConnections.entries()) {
      const envId = conn.environmentId ?? `remote_${idx}`;
      const caps =
        conn.envCapabilities ?? toEnvironmentCapabilities(envId, conn.name, conn.capabilities);
      const summary: EnvironmentSummary =
        conn.relay !== undefined
          ? {
              id: envId,
              name: conn.name,
              kind: caps.kind,
              serverUrl: conn.serverUrl,
              isRelayed: true,
              relayUrl: conn.relay.relayUrl,
              status: "connecting",
              capabilities: caps,
              trackCount: 0,
              isPrimary: idx === 0,
              error: null,
            }
          : {
              id: envId,
              name: conn.name,
              kind: caps.kind,
              serverUrl: conn.serverUrl,
              isRelayed: false,
              status: "connecting",
              capabilities: caps,
              trackCount: 0,
              isPrimary: idx === 0,
              error: null,
            };
      initialEnvironments.push(summary);
    }

    const legacyFavoriteTimestamps = readStoredFavoriteTimestamps(browserStorageHost);
    const primaryEnvIdForHydration =
      initialPrimary !== null ? (initialPrimary.environmentId ?? "remote_primary") : COOKIE_ENV_ID;
    const loadedPrimaryFavorites = loadPersistedSessionFavorites(
      primaryEnvIdForHydration,
      true,
      persistedPrimarySync,
      legacyFavoriteTimestamps,
      primaryEnvIdForHydration,
    );
    const initialFavIds = new Set<TrackId>();
    const pendingAddedFavorites: Array<readonly [TrackId, number]> = [];
    const pendingRemovedFavorites = new Set<TrackId>();
    for (const [trackId, mut] of persistedPrimaryPendingFavs) {
      if (mut.favorited) {
        if (!isLocalTrackId(trackId)) pendingAddedFavorites.push([trackId, mut.updatedAtMs]);
      } else {
        pendingRemovedFavorites.add(trackId);
      }
    }
    pendingAddedFavorites.sort((a, b) => b[1] - a[1]);
    for (const [trackId] of pendingAddedFavorites) initialFavIds.add(trackId);
    for (const trackId of loadedPrimaryFavorites.favoriteIds) {
      if (!pendingRemovedFavorites.has(trackId)) initialFavIds.add(trackId);
    }

    const initialFavTimestamps = mergeInitialFavoriteTimestamps(
      legacyFavoriteTimestamps,
      loadedPrimaryFavorites,
    );
    this.lastPersistedFavoriteTimestamps = initialFavTimestamps;
    this.telemetry = new PlaybackTelemetryEngine({
      storage: browserStorageHost,
      platform: detectWebPlatform(),
      favoriteIds: initialFavIds,
      favoriteAddedAtMs: initialFavTimestamps,
    });

    this.state = {
      tracks: [],
      onDemand: {},
      stats: null,
      isScanning: false,
      lastScan: null,
      queue: [],
      queueIndex: -1,
      queueSourceLabel: "Library",
      currentTrack: null,
      favoriteIds: initialFavIds,
      favoriteAddedAtMs: initialFavTimestamps,
      recentTrackIds: persistedPrimarySync?.recentHistory.map((item) => item.trackId) ?? [],
      memories: [],
      lyrics: null,
      lyricsStatus: "idle",
      lyricsOffsetMs: 0,
      lyricsPrefs: readStoredLyricsPrefs(browserStorageHost),
      audio: this.engine.getSnapshot(),
      shuffle: false,
      shuffleBypassedTiering: false,
      shuffleConfig: readStoredShuffleConfig(browserStorageHost),
      mlSettings: this.telemetry.getSettings(),
      telemetryRevision: this.telemetry.getRevision(),
      repeatMode: "off",
      sleepTimerMode: "off",
      sleepTimerMinutes: null,
      sleepDeadlineMs: null,
      pinned: new Set(),
      pinning: new Set(),
      cachedTrackCount: 0,
      cachedBytes: 0,
      cachedTrackIds: new Set<TrackId>(),
      cacheStorageMode: this.cache.getStorageMode(),
      wsStatus: initialPrimary !== null ? "connecting" : "offline",
      queueRevision: 0,
      statusMessage: null,
      cellularLossless: readPersistedCellularLossless(),
      offlinePolicy: readPersistedOfflinePolicy(),
      offlineProgress: IDLE_OFFLINE_PROGRESS,
      searchIndex: new Map<TrackId, string>(),
      localTrackCount: 0,
      remoteStatus: initialPrimary !== null ? "connecting" : "unlinked",
      remoteName: initialPrimary?.name ?? null,
      remoteServerUrl: initialPrimary?.serverUrl ?? "",
      remoteCapabilities: initialPrimary?.capabilities ?? LOCAL_ONLY_CAPABILITIES,
      environments: initialEnvironments,
      environmentFilter: validFilter,
      effectiveCapabilities: mergeEnvironmentCapabilities([]),
      trackEnvironments: new Map<TrackId, EnvironmentId>(),
      unavailableTrackIds: new Set<TrackId>(),
      pairingSession: null,
    };

    this.registerInitialSessions();
    this.primeFavoritesCache();
  }

  private registerInitialSessions(): void {
    const storedConnections = getRemoteConnections();
    if (storedConnections.length > 0) {
      for (let i = 0; i < storedConnections.length; i += 1) {
        const conn = storedConnections[i]!;
        this.createRemoteSession({
          kind: "bearer",
          connection: conn,
          isPrimary: i === 0,
        });
      }
    } else if (!this.remoteExplicitlyUnlinked) {
      this.createRemoteSession({ kind: "cookie" });
    }
  }

  private get catalog(): Catalog | undefined {
    return this.getPrimaryRemoteSession()?.catalog;
  }

  private get userSyncCursor(): number {
    return this.getPrimaryRemoteSession()?.userSyncCursor ?? 0;
  }

  private getPrimaryRemoteSession(): WebRemoteSession | null {
    for (const session of this.sessions.values()) {
      if (session.isPrimary) return session;
    }
    return this.sessions.values().next().value ?? null;
  }

  private getPrimaryRemoteEnvId(): EnvironmentId | null {
    return this.getPrimaryRemoteSession()?.id ?? null;
  }

  private getTrackOrigin(trackId: TrackId): TrackOrigin {
    return resolveTrackOrigin(trackId, this.trackOrigins, this.getPrimaryRemoteEnvId());
  }

  getTrackEnvironmentId(trackId: TrackId): EnvironmentId {
    return this.state.trackEnvironments.get(trackId) ?? this.getTrackOrigin(trackId).environmentId;
  }

  getMemoryEnvironmentId(memoryId: MemoryId): EnvironmentId {
    const known = this.memoryEnvironments.get(memoryId);
    if (known !== undefined) return known;
    if (memoryId.startsWith("local_mem_")) return LOCAL_ENVIRONMENT_ID;
    return this.getPrimaryRemoteEnvId() ?? LOCAL_ENVIRONMENT_ID;
  }

  getEnvIdForCapability(feature: keyof EnvironmentFeatures): EnvironmentId | null {
    return selectEnvironmentForCapability(this.state.environments, feature)?.id ?? null;
  }

  getRecognitionTarget() {
    const id = this.getEnvIdForCapability("recognition");
    const session = id && this.sessions.get(id);
    if (!session) return null;
    return {
      id: session.id,
      api: session.api,
      scopeTrack: (track: Track) => ({
        ...track,
        id: scopedTrackIdForEnvironment(session.id, track.id, this.getPrimaryRemoteEnvId()),
      }),
    };
  }

  getImportTarget() {
    const session = this.getPrimaryRemoteSession();
    if (!session) return null;
    return { id: session.id, api: session.api, playlists: session.playlists };
  }

  getApiForCapability(feature: keyof EnvironmentFeatures): GraceApiClient {
    const envId = this.getEnvIdForCapability(feature);
    if (envId !== null) {
      const session = this.sessions.get(envId);
      if (session !== undefined) return session.api;
    }
    const primary = this.getPrimaryRemoteSession();
    return primary?.api ?? webApiClient;
  }

  private getSessionOverlayFavorites(session: WebRemoteSession): Set<TrackId> {
    const added = [...session.pendingFavorites.entries()]
      .filter(([trackId, mutation]) => mutation.favorited && !isLocalTrackId(trackId))
      .sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs)
      .map(([trackId]) => trackId);
    const removed = new Set<TrackId>();
    for (const [trackId, mutation] of session.pendingFavorites) {
      if (!mutation.favorited) removed.add(trackId);
    }
    const merged = new Set<TrackId>(added);
    for (const id of session.favoriteIds) {
      if (!removed.has(id)) merged.add(id);
    }
    return merged;
  }

  private persistSessionSyncState(session: WebRemoteSession): void {
    const syncKey = syncStateKeyForSession(session.id, session.isPrimary);
    const legacyFavoriteIds =
      this.sessionFavoriteStates.get(session)?.persistence.legacyUnmigratedIds ?? null;
    const recentHistory = session.historyEntries.map((entry) => ({
      trackId: entry.trackId,
      lastPositionMs: session.historyPositions.get(entry.trackId) ?? entry.lastPositionMs,
    }));
    writePersistedSyncState(
      legacyFavoriteIds !== null
        ? {
            cursor: session.userSyncCursor,
            favoriteIds: legacyFavoriteIds,
            recentHistory,
          }
        : {
            cursor: session.userSyncCursor,
            recentHistory,
          },
      syncKey,
    );
  }

  private persistSessionPendingFavorites(session: WebRemoteSession): void {
    const key = pendingFavoritesKeyForSession(session.id, session.isPrimary);
    writePersistedPendingFavorites(session.pendingFavorites, key);
  }

  private createRemoteSession(
    options:
      | { readonly kind: "cookie" }
      | {
          readonly kind: "bearer";
          readonly connection: RemoteEnvConnection;
          readonly isPrimary: boolean;
        },
  ): WebRemoteSession {
    const isCookieSession = options.kind === "cookie";
    const envId: EnvironmentId = isCookieSession
      ? COOKIE_ENV_ID
      : (options.connection.environmentId ?? "remote_primary");
    const isPrimary = isCookieSession ? true : options.isPrimary;
    const name = isCookieSession ? "This server" : options.connection.name;
    const serverUrl = isCookieSession ? "" : options.connection.serverUrl;
    const capabilities = isCookieSession
      ? defaultRemoteCapabilities(envId, name)
      : (options.connection.envCapabilities ??
        toEnvironmentCapabilities(envId, name, options.connection.capabilities));
    const remoteCapabilities = isCookieSession
      ? { ...DEFAULT_REMOTE_CAPABILITIES }
      : (options.connection.capabilities ?? { ...DEFAULT_REMOTE_CAPABILITIES });

    const persistedSync = readPersistedSyncState(syncStateKeyForSession(envId, isPrimary));
    const pendingFavorites = readPersistedPendingFavorites(
      pendingFavoritesKeyForSession(envId, isPrimary),
    );
    const legacyFavoriteTimestamps = readStoredFavoriteTimestamps(browserStorageHost);
    const primaryRemoteEnvIdForHydration = isPrimary
      ? envId
      : (this.getPrimaryRemoteEnvId() ?? envId);
    const loadedFavorites = loadPersistedSessionFavorites(
      envId,
      isPrimary,
      persistedSync,
      legacyFavoriteTimestamps,
      primaryRemoteEnvIdForHydration,
    );
    const historyPositions = new Map<TrackId, number>();
    const historyEntries: Array<ListeningHistoryEntry> = [];
    if (persistedSync !== null) {
      for (const item of persistedSync.recentHistory) {
        historyPositions.set(item.trackId, item.lastPositionMs);
        historyEntries.push({
          trackId: item.trackId,
          lastPlayedAtMs: 0,
          lastPositionMs: item.lastPositionMs,
          playCount: 1,
        });
      }
    }

    const session: WebRemoteSession = {
      id: envId,
      isCookieSession,
      isPrimary,
      serverUrl,
      name,
      ...(isCookieSession || options.connection.relay === undefined
        ? {}
        : { relay: options.connection.relay }),
      status: isCookieSession ? "connecting" : "connecting",
      wsStatus: "connecting",
      capabilities,
      remoteCapabilities,
      capabilitiesProbed: isCookieSession
        ? false
        : options.connection.envCapabilities !== undefined,
      error: null,
      tracks: [],
      stats: null,
      playlists: [],
      favoriteIds: new Set<TrackId>(loadedFavorites.favoriteIds),
      favoriteAddedAtMs: new Map<TrackId, number>(loadedFavorites.favoriteAddedAtMs),
      pendingFavorites,
      favoriteSeqByTrack: new Map<TrackId, number>(),
      favoriteQueueByTrack: new Map<TrackId, Promise<void>>(),
      replayFavoritesInFlight: null,
      memories: [],
      memoriesLoaded: false,
      historyEntries,
      historyPositions,
      userSyncCursor: persistedSync?.cursor ?? 0,
      api: isCookieSession ? webApiClient : createEnvApiClient(envId),
      catalog: undefined as unknown as Catalog,
      sync: undefined as unknown as LiveSync,
    };

    session.catalog = new Catalog(
      (tracks, stats, delta) => {
        session.tracks = tracks;
        if (stats !== null) {
          session.stats = stats;
        }
        this.recomputeMergedState(
          session.isPrimary && stats !== null
            ? { stats, statusMessage: null }
            : { statusMessage: null },
          delta === undefined
            ? undefined
            : {
                environmentId: session.id,
                upserted: delta.upserted,
                removedIds: delta.removedIds,
              },
        );
        if (session.isPrimary && this.pendingRemoteQueue && this.state.tracks.length > 0) {
          const pending = this.pendingRemoteQueue;
          this.pendingRemoteQueue = null;
          if (pending.revision >= this.state.queueRevision) {
            this.applyRemoteQueue(pending, this.state.tracks, true);
          }
        }
      },
      {
        envId: session.id,
        isPrimary: session.isPrimary,
        getAuthHeaders: () => (session.isCookieSession ? {} : getAuthHeadersForEnv(session.id)),
        resolveApiUrl: (path) =>
          session.isCookieSession ? path : resolveEnvApiUrl(session.id, path),
        getFetch: () => (session.isCookieSession ? globalThis.fetch : getFetchForEnv(session.id)),
      },
    );

    session.sync = new LiveSync({
      hasConnection: () => !session.isCookieSession && getRemoteConnectionById(session.id) !== null,
      getAuthHeaders: () => (session.isCookieSession ? {} : getAuthHeadersForEnv(session.id)),
      getFetch: () => (session.isCookieSession ? globalThis.fetch : getFetchForEnv(session.id)),
      getRelayConfig: () =>
        session.isCookieSession
          ? undefined
          : (getRemoteConnectionById(session.id)?.relay ?? session.relay),
      resolveApiUrl: (path) =>
        session.isCookieSession ? path : resolveEnvApiUrl(session.id, path),
      resolveWsUrl: (ticket) => {
        if (session.isCookieSession) {
          const url = new URL("/api/ws", location.href);
          url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
          if (ticket) url.searchParams.set("ticket", ticket);
          return url.href;
        }
        return resolveEnvWsUrl(session.id, ticket);
      },
      onEnvironmentId: (nextId) => {
        if (session.isCookieSession) return;
        this.maybeUpgradeSessionId(session, nextId, session.name, session.capabilities);
      },
      onCapabilities: (caps, nextEnvId) => {
        this.applySessionCapabilities(session, caps, nextEnvId);
      },
      status: (wsStatus) => {
        session.wsStatus = wsStatus;
        if (wsStatus === "offline" && session.status === "connected") {
          session.status = "offline";
          this.recomputeMergedState();
        } else {
          this.setState({ wsStatus: this.computeGlobalWsStatus() });
        }
      },
      onAuthState: (authState) => this.handleSessionAuthState(session, authState),
      isPlaying: () => this.state.audio.isPlaying,
      getCursor: async () => {
        await session.catalog.ready();
        return Math.min(session.catalog.getCursor(), session.userSyncCursor);
      },
      onCursor: async (cursor) => {
        const nextCursor = cursor === 0 ? 0 : Math.max(session.userSyncCursor, cursor);
        const changed = nextCursor !== session.userSyncCursor;
        session.userSyncCursor = nextCursor;
        if (changed) this.persistSessionSyncState(session);
        if (cursor === 0) {
          await session.catalog.resetCursor();
        } else {
          await session.catalog.advanceCursor(session.userSyncCursor);
        }
      },
      library: () => this.refreshSessionLibrary(session),
      libraryDelta: (upserted, removedIds, cursor, options) =>
        session.catalog.applyDelta(upserted, removedIds, cursor, options),
      flushLibrary: () => session.catalog.flushPersist(),
      playlists: (playlists) => {
        session.playlists = playlists;
        this.recomputeMergedState();
      },
      favorites: (trackIds, favoritedAtMs) =>
        this.applySessionFavorites(session, trackIds, favoritedAtMs),
      favoriteToggled: (trackId, favorite, updatedAtMs) => {
        if (session.pendingFavorites.has(trackId)) return;
        this.applySessionFavoriteDelta(session, trackId, favorite, updatedAtMs);
      },
      hasPendingFavorites: () => session.pendingFavorites.size > 0,
      replayPendingFavorites: () => this.replaySessionPendingFavorites(session),
      historyEntry: (entry) => this.applySessionHistoryEntries(session, [entry]),
      historyEntries: (entries) => this.applySessionHistoryEntries(session, entries),
      replaceHistory: (entries) => this.applySessionHistorySnapshot(session, entries),
      memoryRecorded: (memory) => {
        session.memories = [memory, ...session.memories.filter((m) => m.id !== memory.id)].sort(
          (a, b) => b.heardAtMs - a.heardAtMs,
        );
        this.recomputeMergedState();
      },
      memoryDeleted: (memoryId) => {
        const nextMemories = session.memories.filter((m) => m.id !== memoryId);
        if (nextMemories.length !== session.memories.length) {
          session.memories = nextMemories;
          this.recomputeMergedState();
        }
      },
      memoriesUpdated: (memories) => {
        session.memories = [...memories].sort((a, b) => b.heardAtMs - a.heardAtMs);
        session.memoriesLoaded = true;
        this.recomputeMergedState();
      },
      queue: (queue, force) => {
        if (session.isPrimary) {
          this.applyRemoteQueue(queue, undefined, force);
        }
      },
      queueState: (patch) => {
        if (session.isPrimary) {
          this.applyRemoteQueueStatePatch(patch);
        }
      },
    });

    this.sessions.set(session.id, session);
    this.initializeSessionFavoritesPersistence(session, loadedFavorites);
    return session;
  }

  private maybeUpgradeSessionId(
    session: WebRemoteSession,
    candidateId: EnvironmentId,
    name: string,
    caps: EnvironmentCapabilities,
  ): void {
    const trimmed = candidateId.trim();
    if (!trimmed || trimmed === LOCAL_ENVIRONMENT_ID || session.isCookieSession) return;
    if (trimmed === session.id) return;
    if (this.sessions.has(trimmed)) return;

    const oldId = session.id;
    this.sessions.delete(oldId);
    session.id = trimmed;
    session.api = createEnvApiClient(trimmed);
    session.capabilities = { ...caps, environmentId: trimmed, name };
    this.sessions.set(trimmed, session);
    updateRemoteConnectionCapabilities(oldId, trimmed, name, session.capabilities);
    session.catalog.rebindEnvId(trimmed, session.isPrimary);
    if (this.state.environmentFilter === oldId) {
      writeEnvironmentFilter(browserStorageHost, trimmed);
      this.state = { ...this.state, environmentFilter: trimmed };
    }
    this.recomputeMergedState();
  }

  private applySessionCapabilities(
    session: WebRemoteSession,
    caps: EnvironmentCapabilities,
    explicitEnvId?: EnvironmentId,
  ): void {
    const resolvedId = explicitEnvId?.trim() || caps.environmentId || session.id;
    const resolvedName = caps.name.trim() || session.name;
    session.name = resolvedName;
    session.remoteCapabilities = toRemoteEnvCapabilities(caps, session.remoteCapabilities);
    session.capabilitiesProbed = true;
    if (!session.isCookieSession && resolvedId !== session.id && !this.sessions.has(resolvedId)) {
      this.maybeUpgradeSessionId(session, resolvedId, resolvedName, caps);
    } else {
      session.capabilities = { ...caps, environmentId: session.id, name: resolvedName };
      if (!session.isCookieSession) {
        updateRemoteConnectionCapabilities(
          session.id,
          session.id,
          resolvedName,
          session.capabilities,
        );
      }
      this.recomputeMergedState();
    }
  }

  private async probeSessionCapabilities(session: WebRemoteSession): Promise<void> {
    if (session.isCookieSession || session.capabilitiesProbed) return;
    try {
      const probe = await probeServer(session.serverUrl, session.relay);
      if (!this.sessions.has(session.id)) return;
      if (probe.reachable && probe.envCapabilities !== undefined) {
        this.applySessionCapabilities(session, probe.envCapabilities, probe.environmentId);
      } else {
        session.capabilitiesProbed = true;
      }
    } catch {
      // Capabilities can also arrive via WS Hello or remain conservative defaults.
    }
  }

  private computeGlobalWsStatus(): "connecting" | "live" | "offline" {
    let anyConnecting = false;
    for (const session of this.sessions.values()) {
      if (session.wsStatus === "live") return "live";
      if (session.wsStatus === "connecting") anyConnecting = true;
    }
    return anyConnecting ? "connecting" : "offline";
  }

  private buildEnvironmentSummaries(): ReadonlyArray<EnvironmentSummary> {
    const list: Array<EnvironmentSummary> = [
      {
        id: LOCAL_ENVIRONMENT_ID,
        name: "Local",
        kind: "local",
        isRelayed: false,
        status: "local",
        capabilities: LOCAL_ENVIRONMENT_CAPABILITIES,
        trackCount: this.localTracks.length,
        isPrimary: true,
        error: null,
      },
    ];
    for (const session of this.sessions.values()) {
      if (session.isCookieSession && session.status !== "connected") continue;
      const conn = session.isCookieSession ? null : getRemoteConnectionById(session.id);
      const relay = conn?.relay ?? session.relay;
      list.push({
        id: session.id,
        name: session.name,
        kind: session.capabilities.kind,
        ...(session.serverUrl ? { serverUrl: session.serverUrl } : {}),
        isRelayed: Boolean(relay),
        ...(relay !== undefined ? { relayUrl: relay.relayUrl } : {}),
        status: session.status,
        capabilities: session.capabilities,
        trackCount: session.tracks.length,
        isPrimary: session.isPrimary,
        error: session.error,
      });
    }
    return list;
  }

  private computeMergedRemoteCapabilities(): RemoteEnvCapabilities {
    let anyConnected = false;
    const merged: {
      library: boolean;
      scan: boolean;
      onDemand: boolean;
      sonicRadio: boolean;
      devicePairing: boolean;
      memories: boolean;
      stats: boolean;
    } = {
      library: false,
      scan: false,
      onDemand: false,
      sonicRadio: false,
      devicePairing: false,
      memories: false,
      stats: false,
    };

    for (const session of this.sessions.values()) {
      if (session.status !== "connected") continue;
      anyConnected = true;
      const caps = session.remoteCapabilities;
      merged.library = merged.library || caps.library;
      merged.scan = merged.scan || caps.scan;
      merged.onDemand = merged.onDemand || caps.onDemand;
      merged.sonicRadio = merged.sonicRadio || caps.sonicRadio;
      merged.devicePairing = merged.devicePairing || caps.devicePairing;
      merged.memories = merged.memories || caps.memories;
      merged.stats = merged.stats || caps.stats;
    }

    if (anyConnected) return merged;

    const primary = this.getPrimaryRemoteSession();
    if (primary !== null && !primary.isCookieSession && primary.status === "connecting") {
      return primary.remoteCapabilities;
    }
    return LOCAL_ONLY_CAPABILITIES;
  }

  private computeLegacyRemoteStatus(
    primary: WebRemoteSession | null,
  ): "unlinked" | "connecting" | "connected" | "auth_error" {
    if (primary === null) return "unlinked";
    const anyConnected = [...this.sessions.values()].some((s) => s.status === "connected");
    if (anyConnected) return "connected";
    if (primary.status === "auth-required") return "auth_error";
    if (primary.status === "connecting" || primary.status === "offline") {
      return primary.isCookieSession ? "unlinked" : "connecting";
    }
    return "unlinked";
  }

  private isAppVisible(): boolean {
    return typeof document === "undefined" || !document.hidden;
  }

  private canFetchLyricsRemotely(): boolean {
    return this.lyricsVisible && this.isAppVisible();
  }

  setLyricsVisible(visible: boolean): void {
    this.lyricsVisible = visible;
    if (visible && this.isAppVisible() && this.state.lyricsStatus === "idle") {
      this.ensureLyricsLoaded();
    }
  }

  ensureLyricsLoaded(): void {
    const track = this.state.currentTrack;
    if (track === null || this.state.lyricsStatus !== "idle") return;
    void this.loadLyricsFor(track, false, true);
  }

  retryLyrics(): void {
    const track = this.state.currentTrack;
    if (track === null || this.state.lyricsStatus === "loading") return;
    this.lyricsCache.delete(track.id);
    void this.loadLyricsFor(track, true, true);
  }

  async fetchLyrics(trackId: TrackId): Promise<LyricsDocument | null> {
    if (isLocalTrackId(trackId)) {
      return localLibrary.readLyrics(trackId).catch(() => null);
    }
    const localDupId = this.localDuplicateMap.get(trackId);
    if (localDupId !== undefined) {
      const localDoc = await localLibrary.readLyrics(localDupId).catch(() => null);
      if (localDoc !== null) return localDoc;
    }
    const origin = this.getTrackOrigin(trackId);
    const session = this.sessions.get(origin.environmentId);
    const api = session?.api ?? this.getPrimaryRemoteSession()?.api ?? webApiClient;
    return api.getLyrics(origin.rawTrackId);
  }

  resolveStreamUrl(track: Track): string {
    this.cache.rememberTrackRevision(track.id, audioRevisionOf(track));
    if (track.id.startsWith("od_")) {
      const videoId = this.state.onDemand[track.id]?.youtubeVideoId;
      const path = videoId
        ? `/api/discovery/youtube/${encodeURIComponent(videoId)}/stream`
        : `/api/tracks/${encodeURIComponent(track.id)}/stream`;
      const envId =
        this.onDemandEnvByTrackId.get(track.id) ??
        this.getEnvIdForCapability("acquisition") ??
        this.getPrimaryRemoteEnvId();
      return envId && getRemoteConnectionById(envId) !== null
        ? resolveEnvApiUrl(envId, path)
        : path;
    }
    if (track.id.startsWith("yt_")) {
      const path = `/api/discovery/youtube/${encodeURIComponent(track.id.slice(3))}/stream`;
      const envId = this.getEnvIdForCapability("acquisition") ?? this.getPrimaryRemoteEnvId();
      return envId && getRemoteConnectionById(envId) !== null
        ? resolveEnvApiUrl(envId, path)
        : path;
    }
    const origin = this.getTrackOrigin(track.id);
    const base = `/api/tracks/${encodeURIComponent(origin.rawTrackId)}/stream`;
    const path =
      getNetworkProfile() === "cellular" &&
      !this.state.cellularLossless &&
      !this.state.pinned.has(track.id) &&
      !this.cache.isCached(track.id)
        ? `${base}?format=opus&bitrate=160`
        : base;
    if (
      origin.environmentId !== LOCAL_ENVIRONMENT_ID &&
      getRemoteConnectionById(origin.environmentId) !== null
    ) {
      return resolveEnvApiUrl(origin.environmentId, path);
    }
    return path;
  }

  private readonly policyManagedPinIds = readPersistedPolicyPins();
  private policyReconcileEpoch = 0;
  private policyReconcileChain: Promise<void> = Promise.resolve();
  private policyReconcileAbort: AbortController | null = null;

  private beginInFlightPin(trackId: TrackId, parentSignal?: AbortSignal): InFlightPinOperation {
    const controller = new AbortController();
    let detach = () => {};
    if (parentSignal !== undefined) {
      const abortFromParent = () => controller.abort(parentSignal.reason);
      if (parentSignal.aborted) controller.abort(parentSignal.reason);
      else {
        parentSignal.addEventListener("abort", abortFromParent, { once: true });
        detach = () => parentSignal.removeEventListener("abort", abortFromParent);
      }
    }
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const operation: InFlightPinOperation = {
      controller,
      done,
      resolveDone,
      detach,
      succeeded: false,
    };
    this.inFlightPinIds.add(trackId);
    this.inFlightPinOps.set(trackId, operation);
    return operation;
  }

  private endInFlightPin(trackId: TrackId, operation: InFlightPinOperation): void {
    operation.detach();
    if (this.inFlightPinOps.get(trackId) === operation) {
      this.inFlightPinOps.delete(trackId);
    }
    this.inFlightPinIds.delete(trackId);
    operation.resolveDone();
  }

  setCellularLossless(enabled: boolean): void {
    writePersistedCellularLossless(enabled);
    this.engine.invalidateLookahead();
    this.setState({ cellularLossless: enabled });
    if (enabled && this.pendingRepinIds.size > 0) {
      void this.processPendingRepins();
    }
  }

  setOfflinePolicy(policy: OfflinePolicy): void {
    const same = this.state.offlinePolicy === policy;
    writePersistedOfflinePolicy(policy);
    if (policy === "custom") {
      this.policyReconcileEpoch += 1;
      this.policyReconcileAbort?.abort();
      this.policyReconcileAbort = null;
      this.policyManagedPinIds.clear();
      writePersistedPolicyPins(this.policyManagedPinIds);
      this.setState({ offlinePolicy: policy, offlineProgress: IDLE_OFFLINE_PROGRESS });
      return;
    }
    if (!same) this.setState({ offlinePolicy: policy });
    void this.reconcileOfflinePolicy();
  }

  private reconcileOfflinePolicy(): Promise<void> {
    if (this.state.offlinePolicy === "custom") return Promise.resolve();
    const epoch = ++this.policyReconcileEpoch;
    this.policyReconcileAbort?.abort();
    const controller = new AbortController();
    this.policyReconcileAbort = controller;
    const job = this.policyReconcileChain.then(() => {
      if (epoch !== this.policyReconcileEpoch || controller.signal.aborted) return;
      return this.reconcileOfflinePolicyBody(epoch, controller);
    });
    this.policyReconcileChain = job.catch(() => undefined);
    return job;
  }

  private async reconcileOfflinePolicyBody(
    epoch: number,
    abortController?: AbortController,
  ): Promise<void> {
    const policy = this.state.offlinePolicy;
    if (policy === "custom" || epoch !== this.policyReconcileEpoch) return;
    const controller = abortController ?? new AbortController();
    if (abortController === undefined) this.policyReconcileAbort = controller;
    const signal = controller.signal;
    const isCanceled = (): boolean =>
      epoch !== this.policyReconcileEpoch || this.state.offlinePolicy !== policy || signal.aborted;
    const byId = tracksByIdFor(this.state.tracks);
    const desired = computeDesiredPolicyPins(
      policy,
      this.state.tracks,
      this.state.favoriteIds,
      this.state.recentTrackIds,
      25,
      this.state.searchIndex,
    );

    let managedChanged = false;
    const pendingUnpins: Array<TrackId> = [];
    const flushUnpins = (allowPersist: boolean): void => {
      if (pendingUnpins.length > 0) {
        const nextPinned = new Set(this.state.pinned);
        for (const unpinId of pendingUnpins) nextPinned.delete(unpinId);
        pendingUnpins.length = 0;
        this.setState({ pinned: nextPinned });
      }
      if (allowPersist && managedChanged && this.state.offlinePolicy !== "custom") {
        writePersistedPolicyPins(this.policyManagedPinIds);
        managedChanged = false;
      }
    };
    for (const id of this.policyManagedPinIds) {
      if (isCanceled()) {
        flushUnpins(true);
        return;
      }
      if (!desired.has(id)) {
        this.policyManagedPinIds.delete(id);
        managedChanged = true;
        if (this.state.pinned.has(id)) {
          const track = byId.get(id);
          if (track) {
            const origin = this.getTrackOrigin(track.id);
            await this.cache
              .setPinned(track, false, {
                environmentId: origin.environmentId,
                rawTrackId: origin.rawTrackId,
              })
              .catch(() => undefined);
            pendingUnpins.push(id);
            if (pendingUnpins.length >= OFFLINE_RECONCILE_BATCH_SIZE) {
              flushUnpins(false);
            }
          }
        }
      }
    }
    flushUnpins(true);

    const total = desired.size;
    let completed = 0;
    const pending: Array<Track> = [];
    for (const id of desired) {
      if (this.state.pinned.has(id)) {
        completed += 1;
      } else {
        const track = byId.get(id);
        if (track) pending.push(track);
      }
    }
    if (pending.length === 0) {
      this.setState({
        offlineProgress: { active: false, completed, total, currentTitle: "", failed: 0 },
      });
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      this.setState({
        offlineProgress: {
          active: false,
          completed,
          total,
          currentTitle: "",
          failed: pending.length,
        },
      });
      return;
    }

    let failed = 0;
    this.setState({
      offlineProgress: {
        active: true,
        completed,
        total,
        currentTitle: pending[0]!.title,
        failed: 0,
      },
    });
    const results = new Array<"pinned" | "alreadyPinned" | "failed" | undefined>(
      pending.length,
    ).fill(undefined);
    const unflushedSuccesses = new Set<number>();
    let managedDirty = false;
    let lastFlushedTitle = pending[0]!.title;
    const flushPins = (
      progress?: (lastTitle: string) => OfflineProgress,
      allowPersist = true,
    ): void => {
      const patch: {
        pinned?: ReadonlySet<TrackId>;
        offlineProgress?: OfflineProgress;
      } = {};
      if (unflushedSuccesses.size > 0) {
        const nextPinned = new Set(this.state.pinned);
        const indices = [...unflushedSuccesses].sort((a, b) => a - b);
        for (const index of indices) {
          if (results[index] !== "pinned") continue;
          const track = pending[index]!;
          nextPinned.add(track.id);
          if (this.state.offlinePolicy !== "custom") {
            this.policyManagedPinIds.add(track.id);
            managedDirty = true;
          }
          lastFlushedTitle = track.title;
        }
        unflushedSuccesses.clear();
        patch.pinned = nextPinned;
      }
      if (allowPersist && managedDirty && this.state.offlinePolicy !== "custom") {
        writePersistedPolicyPins(this.policyManagedPinIds);
        managedDirty = false;
      }
      if (progress !== undefined) {
        patch.offlineProgress = progress(lastFlushedTitle);
      }
      if (patch.pinned !== undefined || patch.offlineProgress !== undefined) {
        this.setState(patch);
      }
    };
    const recordSuccess = (index: number, managed: boolean): void => {
      if (results[index] !== undefined) return;
      results[index] = managed ? "pinned" : "alreadyPinned";
      completed += 1;
      if (!managed) return;
      unflushedSuccesses.add(index);
      if (unflushedSuccesses.size >= OFFLINE_RECONCILE_BATCH_SIZE && completed + failed < total) {
        flushPins((title) => ({
          active: true,
          completed,
          total,
          currentTitle: title,
          failed,
        }));
      }
    };
    const recordFailure = (index: number): void => {
      if (results[index] !== undefined) return;
      results[index] = "failed";
      failed += 1;
    };

    await runBoundedOfflinePinPool(
      pending,
      this.offlinePinConcurrency,
      () => !isCanceled(),
      async (track, index) => {
        if (isCanceled()) return;
        if (this.state.pinned.has(track.id)) {
          recordSuccess(index, false);
          return;
        }
        if (this.state.pinning.has(track.id) || this.inFlightPinIds.has(track.id)) {
          return;
        }
        const operation = this.beginInFlightPin(track.id, signal);
        try {
          const origin = this.getTrackOrigin(track.id);
          await this.cache.setPinned(
            track,
            true,
            {
              environmentId: origin.environmentId,
              rawTrackId: origin.rawTrackId,
            },
            { signal: operation.controller.signal },
          );
          if (isCanceled() || operation.controller.signal.aborted) return;
          operation.succeeded = true;
          recordSuccess(index, true);
        } catch {
          if (isCanceled() || operation.controller.signal.aborted) return;
          recordFailure(index);
        } finally {
          this.endInFlightPin(track.id, operation);
        }
      },
    );
    if (!isCanceled()) {
      flushPins(() => ({ active: false, completed, total, currentTitle: "", failed }));
    } else {
      flushPins(undefined, true);
    }
  }

  clearError(): void {
    this.engine.clearError();
    this.setState({ statusMessage: null });
  }

  refreshMediaSessionArtwork(): void {
    this.engine.refreshMediaSession();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (!this.initialized) {
      this.initialized = true;
      this.bootstrap();
    }
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): GracePlayerState => this.state;

  private setState(patch: Partial<GracePlayerState>): void {
    this.state = { ...this.state, ...patch };
    if ("statusMessage" in patch) {
      if (this.statusMessageTimer !== null) {
        clearTimeout(this.statusMessageTimer);
        this.statusMessageTimer = null;
      }
      const message = this.state.statusMessage;
      if (message !== null && !message.endsWith("...")) {
        this.statusMessageTimer = setTimeout(() => {
          this.statusMessageTimer = null;
          this.setState({ statusMessage: null });
        }, 4500);
      }
    }
    if ("lyrics" in patch || "lyricsOffsetMs" in patch) this.clock.refresh();
    for (const listener of this.listeners) {
      listener();
    }
  }

  private bootstrap(): void {
    this.engine.registerMediaSessionHandlers({
      onPlay: () => {
        if (!this.state.audio.isPlaying) this.togglePlay();
      },
      onPause: () => {
        if (this.state.audio.isPlaying) this.togglePlay();
      },
      onPrev: () => this.playPrevious("media_key"),
      onNext: () => this.advanceNext("media_key"),
      onSeek: (ms) => this.seekTo(ms),
    });
    this.restoreSleepTimer();
    void this.hydrateLocalLibrary();
    void this.hydrateCache();

    if (this.sessions.size === 0 && !this.remoteExplicitlyUnlinked) {
      this.registerInitialSessions();
    }
    let hasBearerSessions = false;
    for (const session of this.sessions.values()) {
      session.catalog.restore();
      session.sync.reconcile();
      if (!session.isCookieSession) {
        hasBearerSessions = true;
        void this.probeSessionCapabilities(session);
      }
    }
    if (hasBearerSessions) {
      this.recomputeMergedState();
    }
    void this.syncPlaybackTelemetry(true);

    const handleWakeup = () => {
      if (
        !this.checkSleepTimerExpiry() &&
        typeof document !== "undefined" &&
        !document.hidden &&
        this.state.sleepTimerMode === "countdown" &&
        this.state.sleepDeadlineMs !== null
      ) {
        this.armSleepTimeout(Math.max(0, this.state.sleepDeadlineMs - Date.now()));
      }
      this.clock.refresh();
      for (const session of this.sessions.values()) {
        session.sync.reconcile();
        if (session.pendingFavorites.size > 0) {
          void this.replaySessionPendingFavorites(session);
        }
      }
      if (this.lyricsVisible && this.isAppVisible() && this.state.lyricsStatus === "idle") {
        this.ensureLyricsLoaded();
      }
      if (this.pendingRepinIds.size > 0) {
        void this.processPendingRepins();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
          for (const session of this.sessions.values()) {
            void session.catalog.flushPersist();
          }
          this.flushFavoritePersistence();
          void this.cache.flushIndex();
          void localLibrary.flushMeta();
        }
        handleWakeup();
      });
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleWakeup);
      window.addEventListener("pageshow", handleWakeup);
      window.addEventListener("pagehide", () => {
        for (const session of this.sessions.values()) {
          void session.catalog.flushPersist();
        }
        this.flushFavoritePersistence();
        void this.cache.flushIndex();
        void localLibrary.flushMeta();
      });
      window.addEventListener("online", handleWakeup);
    }
    if (typeof navigator !== "undefined") {
      const conn = (
        navigator as Navigator & {
          readonly connection?: {
            readonly addEventListener?: (type: string, listener: () => void) => void;
          };
        }
      ).connection;
      conn?.addEventListener?.("change", () => {
        if (this.pendingRepinIds.size > 0) {
          void this.processPendingRepins();
        }
      });
    }
  }

  private hydrateCache(): Promise<void> {
    const job = this.revisionReconcileChain.then(async () => {
      await this.cache.hydrate();
      const pinned = await this.cache.listPins();
      this.setState({
        pinned,
        cachedTrackCount: this.cache.getCachedCount(),
        cachedBytes: this.cache.getCachedBytes(),
        cachedTrackIds: this.cache.getCachedTrackIds(),
        cacheStorageMode: this.cache.getStorageMode(),
      });
      if (this.state.tracks.length > 0) {
        await this.reconcileCachedRevisionsBody(this.state.tracks, pinned);
      }
    });
    this.revisionReconcileChain = job.catch(() => undefined);
    return job;
  }

  private reconcileCachedRevisions(tracks: ReadonlyArray<Track>): Promise<void> {
    const job = this.revisionReconcileChain.then(() => this.reconcileCachedRevisionsBody(tracks));
    this.revisionReconcileChain = job.catch(() => undefined);
    return job;
  }

  private isMeteredOrSaveData(): boolean {
    if (typeof navigator !== "undefined") {
      const conn = (
        navigator as Navigator & { readonly connection?: { readonly saveData?: boolean } }
      ).connection;
      if (conn?.saveData === true) return true;
    }
    return getNetworkProfile() === "cellular" && !this.state.cellularLossless;
  }

  private processPendingRepins(): Promise<void> {
    const job = this.revisionReconcileChain.then(() =>
      this.processPendingRepinsBody(this.state.tracks),
    );
    this.revisionReconcileChain = job.catch(() => undefined);
    return job;
  }

  private async processPendingRepinsBody(tracks: ReadonlyArray<Track>): Promise<void> {
    if (this.pendingRepinIds.size === 0 || tracks.length === 0) return;
    const online = typeof navigator === "undefined" || navigator.onLine !== false;
    if (!online || this.isMeteredOrSaveData()) return;

    const trackById = new Map(tracks.map((track) => [track.id, track]));
    const pendingPinAdds: Array<TrackId> = [];
    const pendingPinAddSet = new Set<TrackId>();
    let pendingChanged = false;
    const flushRepins = (persist: boolean): void => {
      if (pendingPinAdds.length > 0) {
        const pinnedAfterRepin = new Set(this.state.pinned);
        for (const pinId of pendingPinAdds) pinnedAfterRepin.add(pinId);
        pendingPinAdds.length = 0;
        pendingPinAddSet.clear();
        this.setState({ pinned: pinnedAfterRepin });
      }
      if (persist && pendingChanged) {
        writePersistedPendingRepins(this.pendingRepinIds);
        pendingChanged = false;
      }
    };
    try {
      for (const trackId of Array.from(this.pendingRepinIds)) {
        const track = trackById.get(trackId);
        if (
          track === undefined ||
          this.state.pinned.has(trackId) ||
          pendingPinAddSet.has(trackId)
        ) {
          this.pendingRepinIds.delete(trackId);
          pendingChanged = true;
          continue;
        }
        const stillOnline = typeof navigator === "undefined" || navigator.onLine !== false;
        if (!stillOnline || this.isMeteredOrSaveData()) break;
        if (this.state.pinning.has(track.id) || this.inFlightPinIds.has(track.id)) continue;

        const operation = this.beginInFlightPin(track.id);
        try {
          const origin = this.getTrackOrigin(track.id);
          await this.cache.setPinned(
            track,
            true,
            {
              environmentId: origin.environmentId,
              rawTrackId: origin.rawTrackId,
            },
            { signal: operation.controller.signal },
          );
          if (operation.controller.signal.aborted) continue;
          operation.succeeded = true;
          this.reconciledPinSignatures.delete(track.id);
          this.pendingRepinIds.delete(track.id);
          pendingChanged = true;
          pendingPinAdds.push(track.id);
          pendingPinAddSet.add(track.id);
          if (pendingPinAdds.length >= OFFLINE_RECONCILE_BATCH_SIZE) {
            flushRepins(false);
          }
          if (
            this.state.currentTrack?.id === track.id &&
            track.hasLyrics &&
            (this.canFetchLyricsRemotely() || this.state.lyricsStatus !== "idle")
          ) {
            void this.loadLyricsFor(track, false, this.canFetchLyricsRemotely());
          }
        } catch {
          // Offline or stream unavailable; retain pending repin intent.
        } finally {
          this.endInFlightPin(track.id, operation);
        }
      }
    } finally {
      flushRepins(true);
    }
  }

  private readonly reconciledPinSignatures = new Map<TrackId, string>();
  private readonly inFlightPinIds = new Set<TrackId>();
  private readonly inFlightPinOps = new Map<TrackId, InFlightPinOperation>();

  private pinRevisionSignature(track: Track, online: boolean): string {
    return `${online ? 1 : 0}:${track.updatedAtMs}:${track.audioUpdatedAtMs ?? ""}:${track.coverHash ?? ""}:${track.hasLyrics ? 1 : 0}`;
  }

  private async reconcileCachedRevisionsBody(
    tracks: ReadonlyArray<Track>,
    preloadedPinnedIds?: ReadonlySet<TrackId>,
  ): Promise<void> {
    const evictedTrackIds = await this.cache.evictStaleForTracks(tracks);
    if (evictedTrackIds.size > 0) {
      for (const id of evictedTrackIds) {
        this.lyricsCache.delete(id);
      }
      this.engine.invalidateLookahead();
      this.setState({
        cachedTrackCount: this.cache.getCachedCount(),
        cachedBytes: this.cache.getCachedBytes(),
        cachedTrackIds: this.cache.getCachedTrackIds(),
        cacheStorageMode: this.cache.getStorageMode(),
      });
    }

    const online = typeof navigator === "undefined" || navigator.onLine !== false;
    const pinnedIds = preloadedPinnedIds ?? (await this.cache.listPins());
    for (const trackId of this.reconciledPinSignatures.keys()) {
      if (!pinnedIds.has(trackId)) {
        this.reconciledPinSignatures.delete(trackId);
      }
    }

    const changedPinnedTracks: Array<Track> = [];
    if (pinnedIds.size > 0) {
      for (const track of tracks) {
        if (!pinnedIds.has(track.id)) continue;
        if (
          this.reconciledPinSignatures.get(track.id) !== this.pinRevisionSignature(track, online)
        ) {
          changedPinnedTracks.push(track);
        }
      }
    }

    const { staleMetadata: staleMetaTracks, staleAudio: stalePinnedTracks } =
      changedPinnedTracks.length > 0
        ? await this.cache.inspectStalePins(changedPinnedTracks, pinnedIds)
        : { staleMetadata: [] as ReadonlyArray<Track>, staleAudio: [] as ReadonlyArray<Track> };

    for (const track of staleMetaTracks) {
      this.lyricsCache.delete(track.id);
      if (online) {
        const origin = this.getTrackOrigin(track.id);
        await this.cache.refreshPinnedMetadata(track, {
          environmentId: origin.environmentId,
          rawTrackId: origin.rawTrackId,
        });
      }
      if (this.state.currentTrack?.id === track.id) {
        if (this.canFetchLyricsRemotely()) {
          void this.loadLyricsFor(track, false, true);
        } else if (this.state.audio.isPlaying || this.state.lyricsStatus !== "idle") {
          this.setState({ lyrics: null, lyricsStatus: "idle" });
          void this.loadLyricsFor(track, false, false);
        } else {
          this.setState({ lyrics: null, lyricsStatus: "idle" });
        }
      }
    }

    if (stalePinnedTracks.length > 0) {
      this.engine.invalidateLookahead();
      const pendingEvicts: Array<TrackId> = [];
      const flushEvicts = (): void => {
        if (pendingEvicts.length === 0) return;
        const pinnedAfterEvict = new Set(this.state.pinned);
        for (const evictId of pendingEvicts) pinnedAfterEvict.delete(evictId);
        pendingEvicts.length = 0;
        this.setState({ pinned: pinnedAfterEvict });
      };
      try {
        for (const track of stalePinnedTracks) {
          this.lyricsCache.delete(track.id);
          this.reconciledPinSignatures.delete(track.id);
          const origin = this.getTrackOrigin(track.id);
          await this.cache.setPinned(track, false, {
            environmentId: origin.environmentId,
            rawTrackId: origin.rawTrackId,
          });
          pendingEvicts.push(track.id);
          this.pendingRepinIds.add(track.id);
          if (pendingEvicts.length >= OFFLINE_RECONCILE_BATCH_SIZE) {
            flushEvicts();
          }
        }
      } finally {
        flushEvicts();
        writePersistedPendingRepins(this.pendingRepinIds);
      }
    }

    const staleAudioIds = new Set(stalePinnedTracks.map((track) => track.id));
    const deferredMetaIds = online ? null : new Set(staleMetaTracks.map((track) => track.id));
    for (const track of changedPinnedTracks) {
      if (staleAudioIds.has(track.id) || deferredMetaIds?.has(track.id)) continue;
      this.reconciledPinSignatures.set(track.id, this.pinRevisionSignature(track, online));
    }

    await this.processPendingRepinsBody(tracks);
  }

  private async setTrackPinned(track: Track, shouldPin: boolean): Promise<void> {
    if (this.state.pinning.has(track.id)) return;
    let forceCacheUnpin = false;
    const inFlight = this.inFlightPinOps.get(track.id);
    if (inFlight !== undefined) {
      if (shouldPin) {
        await inFlight.done;
        if (inFlight.succeeded || this.state.pinned.has(track.id)) return;
        if (this.state.pinning.has(track.id) || this.inFlightPinIds.has(track.id)) return;
      } else {
        inFlight.controller.abort();
        await inFlight.done;
        if (this.state.pinning.has(track.id)) return;
        forceCacheUnpin = true;
      }
    }
    if (this.pendingRepinIds.delete(track.id)) {
      writePersistedPendingRepins(this.pendingRepinIds);
    }
    const alreadyPinned = this.state.pinned.has(track.id);
    if (shouldPin === alreadyPinned && !forceCacheUnpin) return;
    const remove = !shouldPin;
    this.setState({ pinning: new Set(this.state.pinning).add(track.id) });
    try {
      const origin = this.getTrackOrigin(track.id);
      await this.cache.setPinned(track, shouldPin, {
        environmentId: origin.environmentId,
        rawTrackId: origin.rawTrackId,
      });
      this.reconciledPinSignatures.delete(track.id);
      const pinned = new Set(this.state.pinned);
      if (remove) {
        pinned.delete(track.id);
        if (this.policyManagedPinIds.delete(track.id)) {
          writePersistedPolicyPins(this.policyManagedPinIds);
        }
      } else {
        pinned.add(track.id);
      }
      this.setState({ pinned });
      if (alreadyPinned || shouldPin) this.recomputeMergedState();
      if (
        shouldPin &&
        this.state.currentTrack?.id === track.id &&
        track.hasLyrics &&
        !this.state.lyrics
      ) {
        void this.loadLyricsFor(track, false, false);
      }
    } catch {
      this.setState({
        statusMessage: remove
          ? "Could not remove pin."
          : "Could not pin song. Check your connection and available storage.",
      });
    } finally {
      const pinning = new Set(this.state.pinning);
      pinning.delete(track.id);
      this.setState({ pinning });
    }
  }

  async togglePin(track: Track) {
    await this.setTrackPinned(track, !this.state.pinned.has(track.id));
  }

  async pinTrack(track: Track): Promise<void> {
    await this.setTrackPinned(track, true);
  }

  async unpinTrack(track: Track): Promise<void> {
    await this.setTrackPinned(track, false);
  }

  async clearOfflineCache(): Promise<void> {
    this.engine.invalidateLookahead();
    await this.cache.clear();
    this.setState({
      cachedTrackCount: this.cache.getCachedCount(),
      cachedBytes: this.cache.getCachedBytes(),
      cachedTrackIds: this.cache.getCachedTrackIds(),
      cacheStorageMode: this.cache.getStorageMode(),
      statusMessage: "Streaming cache cleared.",
    });
  }

  private applyRemoteQueue(
    remoteQueue: PlaybackQueueState,
    tracksOverride?: ReadonlyArray<Track>,
    forceApply = false,
  ): void {
    if (!forceApply && remoteQueue.revision <= this.state.queueRevision) return;
    this.pendingRemoteQueue = null;
    this.queueMembershipRevision = remoteQueue.membershipRevision ?? remoteQueue.revision;
    this.syncedQueueTrackIds = [...remoteQueue.trackIds];

    const libraryTracks = tracksOverride ?? this.state.tracks;
    if (libraryTracks.length === 0) {
      if (remoteQueue.trackIds.length > 0) {
        this.pendingRemoteQueue = remoteQueue;
      } else if (this.state.queue.length > 0 || this.state.currentTrack !== null) {
        this.engine.reset();
        this.remotePosition = 0;
        this.unshuffledQueue = null;
        this.setState({
          queue: [],
          queueIndex: -1,
          currentTrack: null,
          lyrics: null,
          lyricsStatus: "idle",
          queueRevision: remoteQueue.revision,
          shuffle: false,
        });
        return;
      }
      this.setState({ queueRevision: remoteQueue.revision });
      return;
    }

    const cachedCatalog = this.cachedCatalogMergeState;
    const trackById =
      cachedCatalog !== null && cachedCatalog.tracks === libraryTracks
        ? cachedCatalog.tracksById
        : new Map(libraryTracks.map((track) => [track.id, track]));
    const resolvedTracks: Array<Track> = [];
    let mappedIndex = -1;
    for (let i = 0; i < remoteQueue.trackIds.length; i += 1) {
      const track = trackById.get(remoteQueue.trackIds[i]!);
      if (track === undefined) continue;
      if (i === remoteQueue.currentIndex) {
        mappedIndex = resolvedTracks.length;
      }
      resolvedTracks.push(track);
    }

    const selectedSurvived = mappedIndex >= 0;
    const nextIdx = selectedSurvived ? mappedIndex : 0;

    if (
      resolvedTracks.length > 0 &&
      nextIdx === this.state.queueIndex &&
      resolvedTracks.length === this.state.queue.length &&
      resolvedTracks.every((t, i) => t.id === this.state.queue[i]?.id)
    ) {
      if (
        !this.state.audio.isPlaying &&
        !this.state.audio.isLoading &&
        this.state.currentTrack !== null
      ) {
        const nextTrack = this.state.currentTrack;
        const restoredPosition =
          !selectedSurvived ||
          (nextTrack.durationMs > 0 && remoteQueue.positionMs >= nextTrack.durationMs)
            ? 0
            : remoteQueue.positionMs;
        if (!this.engine.getLoadedTrackId()) {
          if (this.remotePosition !== restoredPosition) {
            this.remotePosition = restoredPosition;
            this.engine.reset(nextTrack, restoredPosition);
          }
        } else if (this.engine.getPositionMs() !== restoredPosition) {
          this.engine.seekTo(restoredPosition);
        }
      }
      this.setState({ queueRevision: remoteQueue.revision });
      return;
    }
    if (
      (this.state.audio.isPlaying || this.state.audio.isLoading) &&
      this.state.currentTrack !== null
    ) {
      const activeIdx =
        selectedSurvived && resolvedTracks[nextIdx]?.id === this.state.currentTrack.id
          ? nextIdx
          : resolvedTracks[this.state.queueIndex]?.id === this.state.currentTrack.id
            ? this.state.queueIndex
            : resolvedTracks.findIndex((t) => t.id === this.state.currentTrack?.id);
      if (resolvedTracks.length > 0 && activeIdx >= 0) {
        const membershipChanged =
          resolvedTracks.length !== this.state.queue.length ||
          resolvedTracks.some((t, i) => t.id !== this.state.queue[i]?.id);
        if (membershipChanged) {
          this.unshuffledQueue = null;
        }
        this.setState({
          queue: resolvedTracks,
          queueIndex: activeIdx,
          queueRevision: remoteQueue.revision,
          ...(membershipChanged ? { shuffle: false } : {}),
        });
        this.engine.reconcileTracks(
          this.state.currentTrack,
          this.getNextUpcomingTrack(resolvedTracks, activeIdx),
        );
      } else {
        this.setState({ queueRevision: remoteQueue.revision });
      }
      return;
    }
    this.engine.invalidateLookahead();

    if (resolvedTracks.length === 0) {
      if (!remoteQueue.trackIds.length) {
        this.engine.reset();
        this.remotePosition = 0;
        this.unshuffledQueue = null;
        this.setState({
          queue: [],
          queueIndex: -1,
          currentTrack: null,
          lyrics: null,
          lyricsStatus: "idle",
          queueRevision: remoteQueue.revision,
          shuffle: false,
        });
        return;
      }
      this.pendingRemoteQueue = remoteQueue;
      this.setState({ queueRevision: remoteQueue.revision });
      return;
    }

    const nextTrack = resolvedTracks[nextIdx] ?? null;
    const restoredPosition =
      !selectedSurvived || nextTrack === null || remoteQueue.positionMs >= nextTrack.durationMs
        ? 0
        : remoteQueue.positionMs;
    const trackChanged = nextTrack?.id !== this.state.currentTrack?.id;
    const membershipChanged =
      resolvedTracks.length !== this.state.queue.length ||
      resolvedTracks.some((t, i) => t.id !== this.state.queue[i]?.id);
    if (membershipChanged) {
      this.unshuffledQueue = null;
    }

    this.setState({
      queue: resolvedTracks,
      queueIndex: nextIdx,
      currentTrack: nextTrack,
      queueSourceLabel: "Synced queue",
      queueRevision: remoteQueue.revision,
      ...(membershipChanged ? { shuffle: false } : {}),
      ...(trackChanged
        ? {
            lyrics: null,
            lyricsStatus: "idle",
            lyricsOffsetMs: 0,
          }
        : {}),
    });

    if (trackChanged && nextTrack !== null) {
      if (this.telemetry.getActiveTrackId() !== null) {
        this.finishActiveTelemetry("other_device");
      }
      this.engine.reset(nextTrack, restoredPosition);
      this.remotePosition = restoredPosition;
    } else if (!trackChanged && nextTrack !== null) {
      if (!this.engine.getLoadedTrackId()) {
        if (this.remotePosition !== restoredPosition) {
          this.remotePosition = restoredPosition;
          this.engine.reset(nextTrack, restoredPosition);
        }
      } else if (this.engine.getPositionMs() !== restoredPosition) {
        this.engine.seekTo(restoredPosition);
      }
    } else if (!selectedSurvived && !this.engine.getLoadedTrackId()) {
      this.remotePosition = 0;
    }
  }

  private applyRemoteQueueStatePatch(patch: PlaybackQueueStatePatch): void {
    if (patch.revision <= this.state.queueRevision) return;
    if (
      this.queueMembershipRevision > 0 &&
      patch.membershipRevision === this.queueMembershipRevision
    ) {
      this.applyRemoteQueue({
        userId: patch.userId,
        trackIds: this.syncedQueueTrackIds,
        currentIndex: patch.currentIndex,
        positionMs: patch.positionMs,
        isPlaying: patch.isPlaying,
        revision: patch.revision,
        membershipRevision: patch.membershipRevision,
        updatedAtMs: patch.updatedAtMs,
      });
      return;
    }
    void this.syncQueueFromServer(patch.revision);
  }

  private async syncQueueFromServer(minRevision = 0): Promise<void> {
    const primary = this.getPrimaryRemoteSession();
    if (primary === null) return;
    if (this.queueSyncInFlight !== null) {
      this.pendingQueueSyncRevision = Math.max(this.pendingQueueSyncRevision, minRevision);
      return this.queueSyncInFlight;
    }
    this.pendingQueueSyncRevision = minRevision;
    const run = (async () => {
      try {
        while (true) {
          const targetRev = this.pendingQueueSyncRevision;
          const res = await fetchWithEnvAuth(
            primary.isCookieSession ? undefined : primary.id,
            "/api/queue",
          );
          if (!res.ok) return;
          const raw = (await res.json()) as unknown;
          const queue = parsePlaybackQueueState(raw);
          this.applyRemoteQueue(queue);
          if (this.pendingQueueSyncRevision <= Math.max(targetRev, queue.revision)) {
            break;
          }
        }
      } catch {
        // Non-fatal while offline; next Hello or sync will reconcile.
      }
    })();
    this.queueSyncInFlight = run;
    try {
      await run;
    } finally {
      if (this.queueSyncInFlight === run) {
        this.queueSyncInFlight = null;
      }
    }
  }

  private isQueueMembershipSynced(): boolean {
    if (this.queueMembershipRevision <= 0) return false;
    if (this.state.queue.length !== this.syncedQueueTrackIds.length) return false;
    for (let i = 0; i < this.state.queue.length; i += 1) {
      if (this.state.queue[i]!.id !== this.syncedQueueTrackIds[i]) {
        return false;
      }
    }
    return true;
  }

  private syncQueueToServer(index: number, isPlaying: boolean) {
    const primary = this.getPrimaryRemoteSession();
    if (
      this.remoteExplicitlyUnlinked ||
      primary === null ||
      !primary.capabilities.features.liveSync ||
      this.state.queue.some(
        (track) =>
          isOnDemandTrackId(track.id) ||
          isLocalTrackId(track.id) ||
          this.getTrackOrigin(track.id).environmentId !== primary.id,
      )
    ) {
      return;
    }
    const positionMs = this.engine.getPositionMs();
    if (this.isQueueMembershipSynced()) {
      primary.sync.publish({
        _tag: "UpdatePlaybackState",
        input: {
          baseRevision: this.queueMembershipRevision,
          currentIndex: index,
          positionMs,
          isPlaying,
        },
      });
      return;
    }
    primary.sync.publish({
      _tag: "UpdateQueue",
      input: {
        trackIds: this.state.queue.map((t) => t.id),
        currentIndex: index,
        positionMs,
        isPlaying,
      },
    });
  }

  private updateAudioSnapshot(audio: AudioEngineSnapshot) {
    // Ignore playing position ticks so PlaybackClock drives periodic UI ticks without store churn.
    const { positionMs: _positionMs, ...fields } = audio;
    if (
      (!audio.isPlaying && this.state.audio.positionMs !== audio.positionMs) ||
      this.state.cachedBytes !== this.cache.getCachedBytes() ||
      Object.entries(fields).some(
        ([key, value]) => this.state.audio[key as keyof AudioEngineSnapshot] !== value,
      )
    ) {
      this.setState({
        audio,
        cachedTrackCount: this.cache.getCachedCount(),
        cachedBytes: this.cache.getCachedBytes(),
        cachedTrackIds: this.cache.getCachedTrackIds(),
        cacheStorageMode: this.cache.getStorageMode(),
      });
    }
    if (audio.isPlaying) {
      this.telemetry.updatePosition(audio.positionMs);
      this.checkSleepTimerExpiry();
    }
    this.clock.refresh();
  }

  resumeRecent(tracks: readonly Track[], index: number) {
    const track = tracks[index];
    if (!track) return;
    if (this.state.currentTrack?.id === track.id) {
      this.togglePlay();
      return;
    }
    const position = this.historyPositions.get(track.id) ?? 0;
    void this.playFromList(
      tracks,
      index,
      "Recently played",
      false,
      position < track.durationMs ? position : 0,
    );
  }

  private recomputeRecentTrackIds(): ReadonlyArray<TrackId> {
    const primaryEnvId = this.getPrimaryRemoteEnvId();
    const combined: Array<{
      readonly scopedTrackId: TrackId;
      readonly lastPlayedAtMs: number;
      readonly lastPositionMs: number;
    }> = [];

    for (const entry of this.localHistoryEntries) {
      combined.push({
        scopedTrackId: entry.trackId,
        lastPlayedAtMs: entry.lastPlayedAtMs,
        lastPositionMs: entry.lastPositionMs,
      });
    }
    for (const session of this.sessions.values()) {
      for (const entry of session.historyEntries) {
        const scopedTrackId = scopedTrackIdForEnvironment(session.id, entry.trackId, primaryEnvId);
        const pos = session.historyPositions.get(entry.trackId) ?? entry.lastPositionMs;
        this.historyPositions.set(scopedTrackId, pos);
        combined.push({
          scopedTrackId,
          lastPlayedAtMs: entry.lastPlayedAtMs,
          lastPositionMs: pos,
        });
      }
    }

    combined.sort((a, b) => b.lastPlayedAtMs - a.lastPlayedAtMs);
    const seen = new Set<TrackId>();
    const recent: Array<TrackId> = [];
    for (const item of combined) {
      if (!seen.has(item.scopedTrackId)) {
        seen.add(item.scopedTrackId);
        recent.push(item.scopedTrackId);
        if (recent.length >= 24) break;
      }
    }
    return recent;
  }

  private applySessionHistorySnapshot(
    session: WebRemoteSession,
    entries: ReadonlyArray<ListeningHistoryEntry>,
  ): void {
    session.historyEntries = entries.slice(0, 24);
    for (const entry of session.historyEntries) {
      session.historyPositions.set(entry.trackId, entry.lastPositionMs);
    }
    this.setState({ recentTrackIds: this.recomputeRecentTrackIds() });
    this.persistSessionSyncState(session);
  }

  private applySessionHistoryEntries(
    session: WebRemoteSession,
    entries: ReadonlyArray<ListeningHistoryEntry>,
  ): void {
    if (entries.length === 0) return;
    for (const entry of entries) {
      session.historyPositions.set(entry.trackId, entry.lastPositionMs);
    }
    const mergedRemote: Array<ListeningHistoryEntry> = [];
    const seen = new Set<TrackId>();
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      if (!seen.has(entry.trackId)) {
        seen.add(entry.trackId);
        mergedRemote.push(entry);
      }
    }
    for (const entry of session.historyEntries) {
      if (mergedRemote.length >= 24) break;
      if (!seen.has(entry.trackId)) {
        seen.add(entry.trackId);
        mergedRemote.push(entry);
      }
    }
    session.historyEntries = mergedRemote;
    this.setState({ recentTrackIds: this.recomputeRecentTrackIds() });
    this.persistSessionSyncState(session);
  }

  private applySessionFavorites(
    session: WebRemoteSession,
    trackIds: ReadonlyArray<TrackId>,
    favoritedAtMs?: Readonly<Record<string, number>>,
  ): void {
    session.favoriteIds = new Set(trackIds.filter((id) => !isLocalTrackId(id)));
    const sessionState = this.ensureSessionFavoriteState(session);
    sessionState.order = new Set(session.favoriteIds);
    if (favoritedAtMs !== undefined) {
      const entries = Object.entries(favoritedAtMs);
      if (entries.length > 0) {
        const nextTimestamps = new Map<TrackId, number>();
        for (const [id, ts] of entries) {
          const trackId = id as TrackId;
          if (!isLocalTrackId(trackId) && Number.isFinite(ts) && ts > 0) {
            nextTimestamps.set(trackId, Math.round(ts));
          }
        }
        session.favoriteAddedAtMs = nextTimestamps;
      }
    } else {
      const primaryEnvId = this.getPrimaryRemoteEnvId();
      for (const [scopedId, ts] of this.state.favoriteAddedAtMs) {
        if (isLocalTrackId(scopedId)) continue;
        const origin = resolveTrackOrigin(scopedId, this.trackOrigins, primaryEnvId);
        if (
          origin.environmentId === session.id &&
          !session.favoriteAddedAtMs.has(origin.rawTrackId)
        ) {
          session.favoriteAddedAtMs.set(origin.rawTrackId, ts);
        }
      }
    }
    for (const id of session.favoriteIds) {
      if (!isOnDemandTrackId(id)) continue;
      this.virtualOnDemandFavoriteIds = this.virtualOnDemandFavoriteIds.filter(
        (virtualId) => virtualId !== id,
      );
    }
    this.invalidateFavoritesForRebuild();
    if (this.compactSessionFavorites(session)) {
      this.skipNextLegacyFavoriteTimestampPersist = true;
    } else {
      const persist = this.ensureSessionFavoriteState(session).persistence;
      persist.dirty = true;
      const favoriteIds: Array<TrackId> = [];
      for (const id of session.favoriteIds) {
        if (!isLocalTrackId(id)) favoriteIds.push(id);
      }
      const favoriteAddedAtMs = new Map<TrackId, number>();
      for (const [id, ts] of session.favoriteAddedAtMs) {
        if (!isLocalTrackId(id) && ts > 0) favoriteAddedAtMs.set(id, ts);
      }
      this.appendFavoriteJournalEntry(session, {
        replaceFavoriteIds: favoriteIds,
        replaceFavoriteAddedAtMs: favoriteAddedAtMs,
      });
    }
    this.recomputeFavoritesOnly();
  }

  private applySessionFavoritesSnapshot(
    session: WebRemoteSession,
    serverIds: ReadonlyArray<TrackId>,
    seqSnapshot: ReadonlyMap<TrackId, number>,
    favoritedAtMs?: Readonly<Record<string, number>>,
  ): void {
    const merged = new Set<TrackId>(serverIds);
    for (const [rawId, seq] of session.favoriteSeqByTrack) {
      if (seqSnapshot.get(rawId) !== seq) {
        if (session.favoriteIds.has(rawId)) merged.add(rawId);
        else merged.delete(rawId);
      }
    }
    this.applySessionFavorites(session, [...merged], favoritedAtMs);
  }

  private applySessionFavoriteDelta(
    session: WebRemoteSession,
    trackId: TrackId,
    favorite: boolean,
    updatedAtMs: number,
  ): void {
    const primaryRemoteEnvId = this.getPrimaryRemoteEnvId();
    const scopedId = scopedTrackIdForEnvironment(session.id, trackId, primaryRemoteEnvId);
    const membership = this.captureMergedFavoriteMembership(scopedId);
    if (favorite) {
      this.addSessionFavoriteId(session, trackId);
      if (updatedAtMs > 0) {
        session.favoriteAddedAtMs.set(trackId, updatedAtMs);
      }
    } else {
      this.deleteSessionFavoriteId(session, trackId);
      session.favoriteAddedAtMs.delete(trackId);
    }
    if (favorite) {
      this.removeVirtualOnDemandFavoriteIfPresent(trackId);
    }
    this.applyMergedFavoriteMembershipChange(membership);
    this.appendFavoriteJournalEntry(session, {
      trackId,
      favorite,
      updatedAtMs,
    });
    this.syncMergedFavoriteTimestamp(scopedId);
    this.bumpFavoritesRevisionIncremental();
    this.recomputeFavoritesOnly();
  }

  private enqueueSessionFavoriteMutation(
    session: WebRemoteSession,
    rawTrackId: TrackId,
    task: () => Promise<void>,
  ): Promise<void> {
    const prev = session.favoriteQueueByTrack.get(rawTrackId) ?? Promise.resolve();
    const run = prev.then(task);
    const tail = run
      .catch(() => undefined)
      .finally(() => {
        if (session.favoriteQueueByTrack.get(rawTrackId) === tail) {
          session.favoriteQueueByTrack.delete(rawTrackId);
        }
      });
    session.favoriteQueueByTrack.set(rawTrackId, tail);
    return run;
  }

  async replaySessionPendingFavorites(session: WebRemoteSession): Promise<boolean> {
    if (session.replayFavoritesInFlight !== null) {
      return session.replayFavoritesInFlight;
    }
    if (
      session.pendingFavorites.size === 0 ||
      (typeof navigator !== "undefined" && navigator.onLine === false)
    ) {
      return false;
    }
    const run = (async () => {
      let replayedAny = false;
      let appliedServerResult = false;
      const entries = [...session.pendingFavorites.entries()].sort(
        (a, b) => a[1].updatedAtMs - b[1].updatedAtMs,
      );
      for (const [rawTrackId, mutation] of entries) {
        const seq = session.favoriteSeqByTrack.get(rawTrackId) ?? 0;
        let networkFailed = false;
        await this.enqueueSessionFavoriteMutation(session, rawTrackId, async () => {
          if ((session.favoriteSeqByTrack.get(rawTrackId) ?? 0) !== seq) {
            return;
          }
          const current = session.pendingFavorites.get(rawTrackId);
          if (
            current === undefined ||
            current.updatedAtMs !== mutation.updatedAtMs ||
            current.favorited !== mutation.favorited
          ) {
            return;
          }
          try {
            if (
              isLocalTrackId(rawTrackId) ||
              (isOnDemandTrackId(rawTrackId) && !session.tracks.some((t) => t.id === rawTrackId))
            ) {
              this.deleteSessionPendingFavorite(session, rawTrackId);
              this.persistSessionPendingFavorites(session);
              return;
            }
            const res = await fetchWithEnvAuth(
              session.isCookieSession ? undefined : session.id,
              `/api/tracks/${encodeURIComponent(rawTrackId)}/favorite?delta=1`,
              {
                method: mutation.favorited ? "PUT" : "DELETE",
              },
            );
            if ((session.favoriteSeqByTrack.get(rawTrackId) ?? 0) !== seq) {
              return;
            }
            if (!res.ok) {
              if (res.status === 400 || res.status === 404) {
                this.deleteSessionPendingFavorite(session, rawTrackId);
                this.persistSessionPendingFavorites(session);
              }
              return;
            }
            const latest = session.pendingFavorites.get(rawTrackId);
            if (
              latest !== undefined &&
              latest.updatedAtMs === mutation.updatedAtMs &&
              latest.favorited === mutation.favorited
            ) {
              this.deleteSessionPendingFavorite(session, rawTrackId);
              this.persistSessionPendingFavorites(session);
            }
            replayedAny = true;
            try {
              const payload = await res.json();
              const parsed = parseFavoriteMutationResponse(payload);
              if ((session.favoriteSeqByTrack.get(rawTrackId) ?? 0) === seq) {
                if (parsed.kind === "snapshot") {
                  this.applySessionFavorites(session, parsed.trackIds, parsed.favoritedAtMs);
                } else {
                  this.applySessionFavoriteDelta(
                    session,
                    parsed.trackId,
                    parsed.favorite,
                    parsed.updatedAtMs,
                  );
                }
                appliedServerResult = true;
              }
            } catch {
              // Empty or non-JSON 2xx body; refreshFavorites fallback below handles sync.
            }
          } catch {
            networkFailed = true;
          }
        });
        if (networkFailed) break;
      }
      if (replayedAny && !appliedServerResult) {
        try {
          const seqSnapshot = new Map(session.favoriteSeqByTrack);
          const { trackIds, favoritedAtMs } = await session.api.getFavoritesWithTimestamps();
          this.applySessionFavoritesSnapshot(session, trackIds, seqSnapshot, favoritedAtMs);
        } catch {
          // Non-fatal while offline.
        }
      }
      return replayedAny;
    })();
    session.replayFavoritesInFlight = run;
    try {
      return await run;
    } finally {
      if (session.replayFavoritesInFlight === run) {
        session.replayFavoritesInFlight = null;
      }
    }
  }

  async replayPendingFavorites(): Promise<boolean> {
    let any = false;
    for (const session of this.sessions.values()) {
      if (await this.replaySessionPendingFavorites(session)) {
        any = true;
      }
    }
    return any;
  }

  async refreshHistory(): Promise<void> {
    const primary = this.getPrimaryRemoteSession();
    if (primary === null) return;
    try {
      const { entries } = await primary.api.getHistory(24);
      this.applySessionHistorySnapshot(primary, entries);
    } catch {
      // Non-fatal while offline.
    }
  }

  private recordPlay(trackId: TrackId, positionMs: number): void {
    const pos = Math.max(0, Math.floor(positionMs));
    this.historyPositions.set(trackId, pos);
    if (isLocalTrackId(trackId)) {
      const nowMs = Date.now();
      const existing = this.localHistoryEntries.find((entry) => entry.trackId === trackId);
      const entry: ListeningHistoryEntry = {
        trackId,
        lastPlayedAtMs: nowMs,
        lastPositionMs: pos,
        playCount: (existing?.playCount ?? 0) + 1,
      };
      this.localHistoryEntries = [
        entry,
        ...this.localHistoryEntries.filter((item) => item.trackId !== trackId),
      ].slice(0, 48);
      this.setState({ recentTrackIds: this.recomputeRecentTrackIds() });
      void localLibrary.recordLocalPlay(trackId, pos, nowMs).catch(() => undefined);
      return;
    }

    const origin = this.getTrackOrigin(trackId);
    const session = this.sessions.get(origin.environmentId);
    if (session !== undefined) {
      session.historyPositions.set(origin.rawTrackId, pos);
      session.historyEntries = [
        {
          trackId: origin.rawTrackId,
          lastPlayedAtMs: Date.now(),
          lastPositionMs: pos,
          playCount: 1,
        },
        ...session.historyEntries.filter((entry) => entry.trackId !== origin.rawTrackId),
      ].slice(0, 24);
      this.persistSessionSyncState(session);
      this.setState({ recentTrackIds: this.recomputeRecentTrackIds() });
      if (!this.remoteExplicitlyUnlinked) {
        void session.api.recordPlay(origin.rawTrackId, pos).catch(() => undefined);
      }
      return;
    }

    const nextRecent: Array<TrackId> = [
      trackId,
      ...this.state.recentTrackIds.filter((id) => id !== trackId),
    ].slice(0, 24);
    this.setState({ recentTrackIds: nextRecent });
  }

  async refreshFavorites(envId?: EnvironmentId): Promise<void> {
    if (this.remoteExplicitlyUnlinked) return;
    const targets = envId
      ? [this.sessions.get(envId)].filter((s): s is WebRemoteSession => s !== undefined)
      : [...this.sessions.values()];
    for (const session of targets) {
      await this.replaySessionPendingFavorites(session);
      try {
        const seqSnapshot = new Map(session.favoriteSeqByTrack);
        const { trackIds, favoritedAtMs } = await session.api.getFavoritesWithTimestamps();
        this.applySessionFavoritesSnapshot(session, trackIds, seqSnapshot, favoritedAtMs);
      } catch {
        // Non-fatal while offline.
      }
    }
  }

  async toggleFavorite(trackId: TrackId): Promise<void> {
    if (isLocalTrackId(trackId)) {
      const shouldFavorite = !this.localFavoriteIds.has(trackId);
      const nowMs = Date.now();
      const membership = this.captureMergedFavoriteMembership(trackId);
      if (shouldFavorite) {
        this.localFavoriteIds.add(trackId);
        this.localFavoriteAddedAtMs.set(trackId, nowMs);
        this.localFavoriteOrder = orderedSetAdd(this.localFavoriteOrder, trackId);
      } else {
        this.localFavoriteIds.delete(trackId);
        this.localFavoriteAddedAtMs.delete(trackId);
        this.localFavoriteOrder = orderedSetDelete(this.localFavoriteOrder, trackId);
      }
      this.applyMergedFavoriteMembershipChange(membership);
      this.syncMergedFavoriteTimestamp(trackId);
      this.bumpFavoritesRevisionIncremental();
      this.recomputeFavoritesOnly();
      await localLibrary.setLocalFavorite(trackId, shouldFavorite, nowMs).catch(() => undefined);
      return;
    }

    if (isOnDemandTrackId(trackId)) {
      const entry = this.state.onDemand[trackId];
      if (entry?.upgradedTrack !== undefined) {
        await this.toggleFavorite(entry.upgradedTrack.id);
        return;
      }
      const inLibrary = this.state.tracks.some((t) => t.id === trackId);
      const shouldFavorite = !this.state.favoriteIds.has(trackId);
      const acqEnvId =
        this.onDemandEnvByTrackId.get(trackId) ??
        this.getEnvIdForCapability("acquisition") ??
        this.getPrimaryRemoteEnvId();
      const acqSession =
        (acqEnvId ? this.sessions.get(acqEnvId) : null) ?? this.getPrimaryRemoteSession();
      if (!inLibrary) {
        if (!shouldFavorite) {
          const next = new Set(this.state.favoriteIds);
          next.delete(trackId);
          if (acqSession !== null) this.deleteSessionPendingFavorite(acqSession, trackId);
          if (acqSession) this.persistSessionPendingFavorites(acqSession);
          this.virtualOnDemandFavoriteIds = this.virtualOnDemandFavoriteIds.filter(
            (virtualId) => virtualId !== trackId,
          );
          this.publishDirectFavoriteIds(next);
          return;
        }
        const next = new Set<TrackId>([trackId, ...this.state.favoriteIds]);
        if (acqSession !== null) this.deleteSessionPendingFavorite(acqSession, trackId);
        if (acqSession) this.persistSessionPendingFavorites(acqSession);
        if (!this.virtualOnDemandFavoriteIds.includes(trackId)) {
          this.virtualOnDemandFavoriteIds = [trackId, ...this.virtualOnDemandFavoriteIds];
        }
        this.publishDirectFavoriteIds(next);
        if (entry?.youtubeVideoId !== undefined && acqSession !== null) {
          try {
            const trackIds = await acqSession.api.saveOnDemandTrack({
              trackId,
              title: entry.title,
              artist: entry.artist,
              album: entry.album,
              durationMs: entry.durationMs,
              youtubeVideoId: entry.youtubeVideoId,
              ...(entry.artworkUrl === undefined ? {} : { artworkUrl: entry.artworkUrl }),
              favorite: true,
            });
            if (trackIds !== null) {
              this.applySessionFavorites(acqSession, trackIds);
            }
            void this.refreshSessionLibrary(acqSession);
          } catch {
            // Keep optimistic favorite until network recovers or upgrade finishes.
          }
        }
        return;
      }
    }

    const origin = this.getTrackOrigin(trackId);
    const session = this.sessions.get(origin.environmentId) ?? this.getPrimaryRemoteSession();
    if (session === null) return;
    const rawTrackId = origin.rawTrackId;
    const shouldFavorite = !this.state.favoriteIds.has(trackId);
    const primaryRemoteEnvId = this.getPrimaryRemoteEnvId();
    const scopedId = scopedTrackIdForEnvironment(session.id, rawTrackId, primaryRemoteEnvId);
    const membership = this.captureMergedFavoriteMembership(scopedId);

    if (shouldFavorite) this.addSessionFavoriteId(session, rawTrackId);
    else this.deleteSessionFavoriteId(session, rawTrackId);

    const seq = (session.favoriteSeqByTrack.get(rawTrackId) ?? 0) + 1;
    session.favoriteSeqByTrack.set(rawTrackId, seq);
    const updatedAtMs = Date.now();
    session.pendingFavorites.set(rawTrackId, { favorited: shouldFavorite, updatedAtMs });
    this.persistSessionPendingFavorites(session);
    if (shouldFavorite) {
      session.favoriteAddedAtMs.set(rawTrackId, updatedAtMs);
    } else {
      session.favoriteAddedAtMs.delete(rawTrackId);
    }
    this.applyMergedFavoriteMembershipChange(membership);
    this.appendFavoriteJournalEntry(session, {
      trackId: rawTrackId,
      favorite: shouldFavorite,
      updatedAtMs,
    });
    this.syncMergedFavoriteTimestamp(scopedId);
    this.bumpFavoritesRevisionIncremental();
    this.recomputeFavoritesOnly();

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return;
    }

    await this.enqueueSessionFavoriteMutation(session, rawTrackId, async () => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return;
      }
      try {
        const res = await fetchWithEnvAuth(
          session.isCookieSession ? undefined : session.id,
          `/api/tracks/${encodeURIComponent(rawTrackId)}/favorite?delta=1`,
          {
            method: shouldFavorite ? "PUT" : "DELETE",
          },
        );
        if ((session.favoriteSeqByTrack.get(rawTrackId) ?? 0) !== seq) {
          return;
        }
        if (res.ok) {
          this.deleteSessionPendingFavorite(session, rawTrackId);
          this.persistSessionPendingFavorites(session);
          try {
            const payload = await res.json();
            const parsed = parseFavoriteMutationResponse(payload);
            if ((session.favoriteSeqByTrack.get(rawTrackId) ?? 0) === seq) {
              if (parsed.kind === "snapshot") {
                this.applySessionFavorites(session, parsed.trackIds, parsed.favoritedAtMs);
              } else {
                this.applySessionFavoriteDelta(
                  session,
                  parsed.trackId,
                  parsed.favorite,
                  parsed.updatedAtMs,
                );
              }
            }
          } catch {
            // Empty 2xx body; optimistic state already matches.
          }
        } else if (res.status === 400 || res.status === 404) {
          this.deleteSessionPendingFavorite(session, rawTrackId);
          this.persistSessionPendingFavorites(session);
        }
      } catch {
        // Optimistic state and pending mutation stay intact offline.
      }
    });
  }

  private orderedSessions(): ReadonlyArray<WebRemoteSession> {
    const primarySession = this.getPrimaryRemoteSession();
    const ordered: Array<WebRemoteSession> = [];
    if (primarySession !== null) ordered.push(primarySession);
    for (const session of this.sessions.values()) {
      if (session !== primarySession) ordered.push(session);
    }
    return ordered;
  }

  private ensureSessionFavoriteState(session: WebRemoteSession): SessionFavoriteState {
    const existing = this.sessionFavoriteStates.get(session);
    if (existing !== undefined) return existing;
    const created: SessionFavoriteState = {
      order: new Set<TrackId>(session.favoriteIds),
      persistence: createFavoritePersistenceState(),
    };
    this.sessionFavoriteStates.set(session, created);
    return created;
  }

  private addSessionFavoriteId(session: WebRemoteSession, rawId: TrackId): boolean {
    if (session.favoriteIds.has(rawId)) return false;
    session.favoriteIds.add(rawId);
    const state = this.ensureSessionFavoriteState(session);
    state.order = orderedSetAdd(state.order, rawId);
    return true;
  }

  private deleteSessionFavoriteId(session: WebRemoteSession, rawId: TrackId): boolean {
    if (!session.favoriteIds.delete(rawId)) return false;
    const state = this.ensureSessionFavoriteState(session);
    state.order = orderedSetDelete(state.order, rawId);
    return true;
  }

  private deleteSessionPendingFavorite(session: WebRemoteSession, rawId: TrackId): boolean {
    const primaryRemoteEnvId = this.getPrimaryRemoteEnvId();
    const scopedId = scopedTrackIdForEnvironment(session.id, rawId, primaryRemoteEnvId);
    const membership = this.captureMergedFavoriteMembership(scopedId);
    const deleted = session.pendingFavorites.delete(rawId);
    if (!deleted) return false;
    this.applyMergedFavoriteMembershipChange(membership);
    this.bumpFavoritesRevisionIncremental();
    return true;
  }

  private removeVirtualOnDemandFavoriteIfPresent(trackId: TrackId): void {
    if (!this.virtualOnDemandFavoriteIds.includes(trackId)) return;
    this.virtualOnDemandFavoriteIds = this.virtualOnDemandFavoriteIds.filter(
      (id) => id !== trackId,
    );
  }

  private initializeSessionFavoritesPersistence(
    session: WebRemoteSession,
    loaded: LoadedSessionFavorites,
  ): void {
    const state: SessionFavoriteState = {
      order: new Set<TrackId>(session.favoriteIds),
      persistence: createFavoritePersistenceState(loaded),
    };
    this.sessionFavoriteStates.set(session, state);
    const storage = currentWebStorage();
    const needsMigration = !loaded.snapshotPresent && loaded.legacyFavoriteIds !== null;
    const needsRepair = loaded.snapshotCorrupt || loaded.journalCorrupt;
    if (loaded.journalOverflow || loaded.journalBaselineCorrupt) {
      return;
    }
    if (needsMigration || needsRepair) {
      const compacted = this.compactSessionFavorites(session, storage);
      if (!compacted) {
        this.scheduleFavoriteJournalCompaction(session);
      } else if (needsMigration) {
        this.persistSessionSyncState(session);
      }
    } else if (loaded.journalEntries > 0) {
      this.scheduleFavoriteJournalCompaction(session);
    }
  }

  private clearFavoriteCompactionTimer(persist: FavoritePersistenceState): void {
    if (persist.compactionTimer === null) return;
    clearTimeout(persist.compactionTimer);
    persist.compactionTimer = null;
    persist.compactionTimerStorage = null;
  }

  private flushPendingFavoriteJournalEntries(
    session: WebRemoteSession,
    storage: FavoriteStorage,
    persist: FavoritePersistenceState,
  ): boolean {
    const journalKey = favoriteJournalStorageKey(session.id, session.isPrimary);
    while (persist.pendingEntries.length > 0) {
      const pending = persist.pendingEntries[0]!;
      let seq = pending.seq;
      if (seq === null) {
        const nextSeq = persist.seq + 1;
        if (
          !writeFavoriteJournalMeta(storage, journalKey, persist.epoch, nextSeq, persist.baseSeq)
        ) {
          persist.dirty = true;
          return false;
        }
        persist.seq = nextSeq;
        seq = nextSeq;
        pending.seq = nextSeq;
      }
      if (!writeFavoriteJournalEntry(storage, journalKey, seq, pending.payload)) {
        persist.dirty = true;
        return false;
      }
      persist.pendingEntries.shift();
    }
    persist.dirty = false;
    return true;
  }

  private favoriteSessionReplaceRecord(session: WebRemoteSession): FavoriteJournalReplace {
    const favoriteIds: Array<TrackId> = [];
    for (const id of session.favoriteIds) {
      if (!isLocalTrackId(id)) favoriteIds.push(id);
    }
    const favoriteAddedAtMs = new Map<TrackId, number>();
    for (const [id, ts] of session.favoriteAddedAtMs) {
      if (!isLocalTrackId(id) && ts > 0) favoriteAddedAtMs.set(id, ts);
    }
    return {
      replaceFavoriteIds: favoriteIds,
      replaceFavoriteAddedAtMs: favoriteAddedAtMs,
    };
  }

  private checkpointFavoriteJournal(
    session: WebRemoteSession,
    storage: FavoriteStorage,
    persist: FavoritePersistenceState,
  ): boolean {
    const journalKey = favoriteJournalStorageKey(session.id, session.isPrimary);
    const previousBaseSeq = persist.baseSeq > 0 ? persist.baseSeq : 1;
    persist.pendingEntries.push({
      seq: null,
      payload: encodeFavoriteJournalEntry(this.favoriteSessionReplaceRecord(session)),
    });
    if (!this.flushPendingFavoriteJournalEntries(session, storage, persist)) {
      return false;
    }
    const checkpointSeq = persist.seq;
    if (!writeFavoriteJournalMeta(storage, journalKey, persist.epoch, persist.seq, checkpointSeq)) {
      return false;
    }
    persist.baseSeq = checkpointSeq;
    persist.totalEntries = 0;
    persist.compactionAttempted = false;
    pruneFavoriteJournalEntries(storage, journalKey, previousBaseSeq, checkpointSeq);
    return true;
  }

  private appendFavoriteJournalEntry(
    session: WebRemoteSession,
    entry: FavoriteJournalRecord,
  ): void {
    const storage = currentWebStorage();
    if (storage === null) return;
    const persist = this.ensureSessionFavoriteState(session).persistence;
    persist.pendingEntries.push({
      seq: null,
      payload: encodeFavoriteJournalEntry(entry),
    });
    persist.totalEntries += 1;
    const flushed = this.flushPendingFavoriteJournalEntries(session, storage, persist);
    if (!flushed) {
      if (!persist.compactionAttempted) {
        persist.compactionAttempted = true;
        if (this.compactSessionFavorites(session, storage)) return;
        if (this.checkpointFavoriteJournal(session, storage, persist)) {
          this.scheduleFavoriteJournalCompaction(session);
          return;
        }
      }
      this.scheduleFavoriteJournalCompaction(session);
      return;
    }
    if (persist.totalEntries >= FAVORITE_JOURNAL_CHECKPOINT_ENTRIES) {
      if (this.compactSessionFavorites(session, storage)) return;
      if (this.checkpointFavoriteJournal(session, storage, persist)) {
        this.scheduleFavoriteJournalCompaction(session);
        return;
      }
      this.scheduleFavoriteJournalCompaction(session);
      return;
    }
    if (persist.totalEntries >= FAVORITE_JOURNAL_COMPACT_ENTRIES && !persist.compactionAttempted) {
      if (this.compactSessionFavorites(session, storage)) return;
      persist.compactionAttempted = true;
    }
    this.scheduleFavoriteJournalCompaction(session);
  }

  private compactSessionFavorites(
    session: WebRemoteSession,
    storageOverride?: FavoriteStorage | null,
  ): boolean {
    const storage = storageOverride === undefined ? currentWebStorage() : storageOverride;
    if (storage === null) return false;
    const persist = this.ensureSessionFavoriteState(session).persistence;
    const nextEpoch = persist.epoch + 1;
    const replace = this.favoriteSessionReplaceRecord(session);
    const snapshotKey = favoriteSnapshotStorageKey(session.id, session.isPrimary);
    if (
      !writeFavoriteSnapshot(
        storage,
        snapshotKey,
        replace.replaceFavoriteIds,
        replace.replaceFavoriteAddedAtMs,
        nextEpoch,
      )
    ) {
      return false;
    }
    const oldMaxSeq = persist.seq;
    const oldBaseSeq = persist.baseSeq > 0 ? persist.baseSeq : 1;
    persist.epoch = nextEpoch;
    persist.baseSeq = 0;
    persist.seq = 0;
    persist.totalEntries = 0;
    persist.compactionAttempted = false;
    persist.pendingEntries.length = 0;
    persist.dirty = false;
    persist.legacyUnmigratedIds = null;
    this.clearFavoriteCompactionTimer(persist);
    removeFavoriteJournal(
      storage,
      favoriteJournalStorageKey(session.id, session.isPrimary),
      oldBaseSeq,
      oldMaxSeq,
    );
    return true;
  }

  private scheduleFavoriteJournalCompaction(session: WebRemoteSession): void {
    const state = this.sessionFavoriteStates.get(session);
    if (state === undefined) return;
    const persist = state.persistence;
    this.clearFavoriteCompactionTimer(persist);
    const scheduledStorage = currentWebStorage();
    if (scheduledStorage === null) return;
    persist.compactionTimerStorage = scheduledStorage;
    const timer = setTimeout(() => {
      if (persist.compactionTimer !== timer) return;
      persist.compactionTimer = null;
      const currentStorage = currentWebStorage();
      if (currentStorage === null || currentStorage !== persist.compactionTimerStorage) return;
      if (this.sessions.get(session.id) !== session) return;
      const journalKey = favoriteJournalStorageKey(session.id, session.isPrimary);
      const markerMatches = (
        marker: { readonly epoch: number; readonly baseSeq: number; readonly seq: number } | null,
      ): boolean => {
        if (marker === null) return persist.seq === 0 || persist.dirty;
        return (
          marker.epoch === persist.epoch &&
          marker.baseSeq === persist.baseSeq &&
          marker.seq === persist.seq
        );
      };
      const markerBefore = readFavoriteJournalMeta(currentStorage, journalKey);
      if (!markerMatches(markerBefore)) return;
      if (persist.pendingEntries.length > 0) {
        this.flushPendingFavoriteJournalEntries(session, currentStorage, persist);
      }
      const marker = readFavoriteJournalMeta(currentStorage, journalKey);
      if (!markerMatches(marker)) return;
      if (persist.pendingEntries.length > 0 || persist.totalEntries > 0 || persist.dirty) {
        if (!this.compactSessionFavorites(session, currentStorage)) {
          persist.compactionAttempted = true;
        }
      }
    }, FAVORITE_JOURNAL_COMPACT_DELAY_MS);
    persist.compactionTimer = timer;
    const unref = (timer as unknown as { readonly unref?: () => void }).unref;
    if (typeof unref === "function") unref.call(timer);
  }

  private removeSessionFavoritePersistence(session: WebRemoteSession): void {
    const state = this.sessionFavoriteStates.get(session);
    if (state !== undefined) {
      this.clearFavoriteCompactionTimer(state.persistence);
      removeFavoriteJournal(
        currentWebStorage(),
        favoriteJournalStorageKey(session.id, session.isPrimary),
        state.persistence.baseSeq > 0 ? state.persistence.baseSeq : 1,
        state.persistence.seq,
      );
      this.sessionFavoriteStates.delete(session);
    }
    removeStorageKey(favoriteSnapshotStorageKey(session.id, session.isPrimary));
  }

  private flushFavoritePersistence(): void {
    const storage = currentWebStorage();
    if (storage === null) return;
    for (const session of this.sessions.values()) {
      const state = this.sessionFavoriteStates.get(session);
      if (state === undefined) continue;
      const persist = state.persistence;
      if (persist.pendingEntries.length > 0) {
        this.flushPendingFavoriteJournalEntries(session, storage, persist);
      }
      if (
        persist.pendingEntries.length > 0 ||
        persist.dirty ||
        persist.legacyUnmigratedIds !== null
      ) {
        if (!this.compactSessionFavorites(session, storage)) {
          persist.compactionAttempted = true;
        }
      }
    }
  }

  private primeFavoritesCache(): void {
    if (this.sessions.size !== 1) return;
    const session = this.sessions.values().next().value;
    if (session === undefined || !this.sessionFavoriteStates.has(session)) return;
    const primaryRemoteEnvId = this.getPrimaryRemoteEnvId();
    this.cachedFavoritesState = {
      revision: this.favoritesRevision,
      primaryRemoteEnvId,
      localFavoriteIds: this.localFavoriteIds,
      localFavoriteIdsSize: this.localFavoriteIds.size,
      localFavoriteAddedAtMs: this.localFavoriteAddedAtMs,
      localFavoriteAddedAtMsSize: this.localFavoriteAddedAtMs.size,
      sessions: this.currentFavoriteSessionSignature(),
      favoriteIds: this.state.favoriteIds,
      favoriteIdsSize: this.state.favoriteIds.size,
      favoriteAddedAtMs: this.state.favoriteAddedAtMs,
    };
  }

  private publishDirectFavoriteIds(next: ReadonlySet<TrackId>): void {
    this.setState({ favoriteIds: next });
    const cached = this.cachedFavoritesState;
    if (cached === null && this.sessions.size > 1) return;
    this.favoritesRevision += 1;
    if (this.favoritesForceFullRebuild) return;
    this.cachedFavoritesState = {
      revision: this.favoritesRevision,
      primaryRemoteEnvId: this.getPrimaryRemoteEnvId(),
      localFavoriteIds: this.localFavoriteIds,
      localFavoriteIdsSize: this.localFavoriteIds.size,
      localFavoriteAddedAtMs: this.localFavoriteAddedAtMs,
      localFavoriteAddedAtMsSize: this.localFavoriteAddedAtMs.size,
      sessions: this.currentFavoriteSessionSignature(),
      favoriteIds: next,
      favoriteIdsSize: next.size,
      favoriteAddedAtMs: cached?.favoriteAddedAtMs ?? this.state.favoriteAddedAtMs,
    };
  }

  private markFavoritesChanged(): void {
    this.invalidateFavoritesForRebuild();
  }

  private invalidateFavoritesForRebuild(): void {
    this.favoritesRevision += 1;
    this.favoritesForceFullRebuild = true;
  }

  private bumpFavoritesRevisionIncremental(): void {
    this.favoritesRevision += 1;
  }

  private currentFavoriteSessionSignature(): ReadonlyArray<{
    readonly id: EnvironmentId;
    readonly favoriteIds: ReadonlySet<TrackId>;
    readonly favoriteIdsSize: number;
    readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
    readonly favoriteAddedAtMsSize: number;
    readonly pendingFavorites: ReadonlyMap<TrackId, PendingFavoriteMutation>;
    readonly pendingFavoritesSize: number;
  }> {
    return this.orderedSessions().map((session) => ({
      id: session.id,
      favoriteIds: session.favoriteIds,
      favoriteIdsSize: session.favoriteIds.size,
      favoriteAddedAtMs: session.favoriteAddedAtMs,
      favoriteAddedAtMsSize: session.favoriteAddedAtMs.size,
      pendingFavorites: session.pendingFavorites,
      pendingFavoritesSize: session.pendingFavorites.size,
    }));
  }

  private favoriteCacheTopologyMatches(primaryRemoteEnvId: EnvironmentId | null): boolean {
    const cached = this.cachedFavoritesState;
    if (cached === null || cached.primaryRemoteEnvId !== primaryRemoteEnvId) return false;
    if (
      cached.localFavoriteIds !== this.localFavoriteIds ||
      cached.localFavoriteAddedAtMs !== this.localFavoriteAddedAtMs
    ) {
      return false;
    }
    const sessions = this.orderedSessions();
    if (cached.sessions.length !== sessions.length) return false;
    for (let index = 0; index < sessions.length; index += 1) {
      const entry = cached.sessions[index]!;
      const session = sessions[index]!;
      if (
        entry.id !== session.id ||
        entry.favoriteIds !== session.favoriteIds ||
        entry.favoriteAddedAtMs !== session.favoriteAddedAtMs ||
        entry.pendingFavorites !== session.pendingFavorites
      ) {
        return false;
      }
    }
    return true;
  }

  private currentScopedFavoritePresent(
    scopedId: TrackId,
    primaryRemoteEnvId: EnvironmentId | null,
  ): boolean {
    if (this.localFavoriteIds.has(scopedId)) return true;
    for (const session of this.sessions.values()) {
      const rawId = rawFavoriteIdForSessionScoped(scopedId, session.id, primaryRemoteEnvId);
      if (rawId === null) continue;
      const pending = session.pendingFavorites.get(rawId);
      if (pending !== undefined && !pending.favorited) continue;
      if (pending !== undefined && pending.favorited && !isLocalTrackId(rawId)) return true;
      const state = this.ensureSessionFavoriteState(session);
      if (state.order.has(rawId)) return true;
    }
    return (
      this.virtualOnDemandFavoriteIds.includes(scopedId) &&
      this.state.onDemand[scopedId] !== undefined
    );
  }

  private captureMergedFavoriteMembership(
    scopedId: TrackId,
  ): { readonly scopedId: TrackId; readonly before: boolean } | null {
    const primaryRemoteEnvId = this.getPrimaryRemoteEnvId();
    if (
      this.cachedFavoritesState === null ||
      this.favoritesForceFullRebuild ||
      !this.favoriteCacheTopologyMatches(primaryRemoteEnvId)
    ) {
      return null;
    }
    return {
      scopedId,
      before: this.currentScopedFavoritePresent(scopedId, primaryRemoteEnvId),
    };
  }

  private applyMergedFavoriteMembershipChange(
    captured: { readonly scopedId: TrackId; readonly before: boolean } | null,
  ): void {
    if (captured === null) return;
    const cached = this.cachedFavoritesState;
    if (cached === null) return;
    const primaryRemoteEnvId = this.getPrimaryRemoteEnvId();
    if (!this.favoriteCacheTopologyMatches(primaryRemoteEnvId)) return;
    const after = this.currentScopedFavoritePresent(captured.scopedId, primaryRemoteEnvId);
    if (after === captured.before) return;
    cached.favoriteIdsSize += after ? 1 : -1;
  }

  private favoritePendingSnapshot(session: WebRemoteSession): {
    readonly pendingAdded: ReadonlyArray<TrackId>;
    readonly pendingRemoved: ReadonlySet<TrackId>;
    readonly pendingAddedSet: ReadonlySet<TrackId>;
  } {
    if (session.pendingFavorites.size === 0) {
      return {
        pendingAdded: [],
        pendingRemoved: EMPTY_TRACK_ID_SET,
        pendingAddedSet: EMPTY_TRACK_ID_SET,
      };
    }
    const addedEntries: Array<{ readonly trackId: TrackId; readonly updatedAtMs: number }> = [];
    const pendingRemoved = new Set<TrackId>();
    for (const [trackId, mutation] of session.pendingFavorites) {
      if (mutation.favorited) {
        if (!isLocalTrackId(trackId)) {
          addedEntries.push({ trackId, updatedAtMs: mutation.updatedAtMs });
        }
      } else {
        pendingRemoved.add(trackId);
      }
    }
    addedEntries.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    const pendingAdded = addedEntries.map((entry) => entry.trackId);
    return {
      pendingAdded,
      pendingRemoved,
      pendingAddedSet: new Set(pendingAdded),
    };
  }

  private buildMultiSessionFavoriteSections(): ReadonlyArray<MultiSessionFavoriteSection> {
    const sections: Array<MultiSessionFavoriteSection> = [];
    for (const session of this.orderedSessions()) {
      const state = this.ensureSessionFavoriteState(session);
      const pending = this.favoritePendingSnapshot(session);
      sections.push({
        id: session.id,
        order: state.order,
        pendingAdded: pending.pendingAdded,
        pendingRemoved: pending.pendingRemoved,
        pendingAddedSet: pending.pendingAddedSet,
      });
    }
    return sections;
  }

  private syncMergedFavoriteTimestamp(scopedId: TrackId): void {
    const cached = this.cachedFavoritesState;
    const primaryRemoteEnvId = this.getPrimaryRemoteEnvId();
    if (
      cached === null ||
      cached.primaryRemoteEnvId !== primaryRemoteEnvId ||
      this.favoritesForceFullRebuild ||
      !this.favoriteCacheTopologyMatches(primaryRemoteEnvId)
    ) {
      this.favoritesForceFullRebuild = true;
      return;
    }
    let nextValue = 0;
    const localTs = this.localFavoriteAddedAtMs.get(scopedId);
    if (localTs !== undefined && localTs > 0) nextValue = localTs;
    for (const session of this.sessions.values()) {
      const rawId = rawFavoriteIdForSessionScoped(scopedId, session.id, primaryRemoteEnvId);
      if (rawId === null) continue;
      const sessionTs = session.favoriteAddedAtMs.get(rawId);
      if (sessionTs !== undefined && sessionTs > nextValue) nextValue = sessionTs;
    }
    const hasPrev = cached.favoriteAddedAtMs.has(scopedId);
    const prevValue = cached.favoriteAddedAtMs.get(scopedId);
    if (nextValue > 0 ? prevValue === nextValue : !hasPrev) return;
    const nextMap = mapWithChanges(
      cached.favoriteAddedAtMs,
      new Map<TrackId, MapChange<number>>([[scopedId, nextValue > 0 ? nextValue : MAP_DELETED]]),
    );
    cached.favoriteAddedAtMs = nextMap;
    this.lastPersistedFavoriteTimestamps = nextMap;
  }

  private computeMergedFavorites(primaryRemoteEnvId: EnvironmentId | null): {
    readonly favoriteIds: ReadonlySet<TrackId>;
    readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
  } {
    const currentSessionSignature = this.currentFavoriteSessionSignature();
    const cached = this.cachedFavoritesState;
    const cacheMatchesSources =
      cached !== null &&
      cached.localFavoriteIds === this.localFavoriteIds &&
      cached.localFavoriteIdsSize === this.localFavoriteIds.size &&
      cached.localFavoriteAddedAtMs === this.localFavoriteAddedAtMs &&
      cached.localFavoriteAddedAtMsSize === this.localFavoriteAddedAtMs.size &&
      cached.sessions.length === currentSessionSignature.length &&
      cached.sessions.every((entry, idx) => {
        const current = currentSessionSignature[idx]!;
        return (
          entry.id === current.id &&
          entry.favoriteIds === current.favoriteIds &&
          entry.favoriteIdsSize === current.favoriteIdsSize &&
          entry.favoriteAddedAtMs === current.favoriteAddedAtMs &&
          entry.favoriteAddedAtMsSize === current.favoriteAddedAtMsSize &&
          entry.pendingFavorites === current.pendingFavorites &&
          entry.pendingFavoritesSize === current.pendingFavoritesSize
        );
      });
    if (
      cached !== null &&
      cached.revision === this.favoritesRevision &&
      cached.primaryRemoteEnvId === primaryRemoteEnvId &&
      !this.favoritesForceFullRebuild &&
      cacheMatchesSources
    ) {
      return {
        favoriteIds: cached.favoriteIds,
        favoriteAddedAtMs: cached.favoriteAddedAtMs,
      };
    }
    if (
      !this.favoritesForceFullRebuild &&
      cached !== null &&
      cached.primaryRemoteEnvId === primaryRemoteEnvId &&
      cached.revision !== this.favoritesRevision &&
      this.favoriteCacheTopologyMatches(primaryRemoteEnvId)
    ) {
      const virtualIds = this.virtualOnDemandFavoriteIds.filter(
        (id) => this.state.onDemand[id] !== undefined,
      );
      let view: ReadonlySet<TrackId>;
      if (this.sessions.size === 1) {
        const session = this.sessions.values().next().value!;
        const sessionState = this.ensureSessionFavoriteState(session);
        const pending = this.favoritePendingSnapshot(session);
        view = new SingleSessionFavoriteSet({
          localOrder: this.localFavoriteOrder,
          sessionOrder: sessionState.order,
          pendingAdded: pending.pendingAdded,
          pendingRemoved: pending.pendingRemoved,
          virtualIds,
          size: cached.favoriteIdsSize,
        });
      } else {
        view = new MultiSessionFavoriteSet({
          primaryRemoteEnvId,
          localOrder: this.localFavoriteOrder,
          sections: this.buildMultiSessionFavoriteSections(),
          virtualIds,
          size: cached.favoriteIdsSize,
        });
      }
      this.cachedFavoritesState = {
        revision: this.favoritesRevision,
        primaryRemoteEnvId,
        localFavoriteIds: this.localFavoriteIds,
        localFavoriteIdsSize: this.localFavoriteIds.size,
        localFavoriteAddedAtMs: this.localFavoriteAddedAtMs,
        localFavoriteAddedAtMsSize: this.localFavoriteAddedAtMs.size,
        sessions: currentSessionSignature,
        favoriteIds: view,
        favoriteIdsSize: cached.favoriteIdsSize,
        favoriteAddedAtMs: cached.favoriteAddedAtMs,
      };
      return { favoriteIds: view, favoriteAddedAtMs: cached.favoriteAddedAtMs };
    }
    const orderedSessions = this.orderedSessions();
    const favoriteIds = new Set<TrackId>();
    const favoriteAddedAtMs = new Map<TrackId, number>();
    for (const rawFavId of this.localFavoriteIds) {
      favoriteIds.add(
        scopedTrackIdForEnvironment(LOCAL_ENVIRONMENT_ID, rawFavId, primaryRemoteEnvId),
      );
    }
    for (const [rawFavId, ts] of this.localFavoriteAddedAtMs) {
      if (ts <= 0) continue;
      const scoped = scopedTrackIdForEnvironment(
        LOCAL_ENVIRONMENT_ID,
        rawFavId,
        primaryRemoteEnvId,
      );
      const prev = favoriteAddedAtMs.get(scoped) ?? 0;
      if (ts > prev) favoriteAddedAtMs.set(scoped, ts);
    }
    for (const session of orderedSessions) {
      for (const rawFavId of this.getSessionOverlayFavorites(session)) {
        favoriteIds.add(scopedTrackIdForEnvironment(session.id, rawFavId, primaryRemoteEnvId));
      }
      for (const [rawFavId, ts] of session.favoriteAddedAtMs) {
        if (ts <= 0) continue;
        const scoped = scopedTrackIdForEnvironment(session.id, rawFavId, primaryRemoteEnvId);
        const prev = favoriteAddedAtMs.get(scoped) ?? 0;
        if (ts > prev) favoriteAddedAtMs.set(scoped, ts);
      }
    }
    this.localFavoriteOrder = new Set<TrackId>(this.localFavoriteIds);
    const virtualIds: Array<TrackId> = [];
    for (const session of orderedSessions) {
      const state = this.ensureSessionFavoriteState(session);
      state.order = new Set<TrackId>(session.favoriteIds);
    }
    // Preserve unsaved virtual On-Demand optimistic favorites when not in catalog yet.
    for (const existingFav of this.state.favoriteIds) {
      if (isOnDemandTrackId(existingFav) && this.state.onDemand[existingFav] !== undefined) {
        virtualIds.push(existingFav);
        favoriteIds.add(existingFav);
      }
    }
    this.virtualOnDemandFavoriteIds = virtualIds;
    this.cachedFavoritesState = {
      revision: this.favoritesRevision,
      primaryRemoteEnvId,
      localFavoriteIds: this.localFavoriteIds,
      localFavoriteIdsSize: this.localFavoriteIds.size,
      localFavoriteAddedAtMs: this.localFavoriteAddedAtMs,
      localFavoriteAddedAtMsSize: this.localFavoriteAddedAtMs.size,
      sessions: this.currentFavoriteSessionSignature(),
      favoriteIds,
      favoriteIdsSize: favoriteIds.size,
      favoriteAddedAtMs,
    };
    this.favoritesForceFullRebuild = false;
    return { favoriteIds, favoriteAddedAtMs };
  }

  private computeMergedMemories(): ReadonlyArray<MusicMemory> {
    const primaryRemoteEnvId = this.getPrimaryRemoteEnvId();
    const memories: Array<MusicMemory> = [...this.localMemories];
    for (const session of this.orderedSessions()) {
      for (const memory of session.memories) {
        if (memory.trackId === undefined) {
          memories.push(memory);
          continue;
        }
        const scoped = scopedTrackIdForEnvironment(session.id, memory.trackId, primaryRemoteEnvId);
        memories.push(scoped === memory.trackId ? memory : { ...memory, trackId: scoped });
      }
    }
    return memories;
  }

  private persistFavoriteTimestampsIfChanged(
    timestamps: ReadonlyMap<TrackId, number>,
  ): ReadonlyMap<TrackId, number> {
    if (this.lastPersistedFavoriteTimestamps === timestamps) return timestamps;
    if (this.skipNextLegacyFavoriteTimestampPersist) {
      this.skipNextLegacyFavoriteTimestampPersist = false;
      this.lastPersistedFavoriteTimestamps = timestamps;
      return timestamps;
    }
    if (
      this.lastPersistedFavoriteTimestamps !== null &&
      favoriteTimestampsEqual(this.lastPersistedFavoriteTimestamps, timestamps)
    ) {
      this.lastPersistedFavoriteTimestamps = timestamps;
      return timestamps;
    }
    writeStoredFavoriteTimestamps(browserStorageHost, timestamps);
    this.lastPersistedFavoriteTimestamps = timestamps;
    return timestamps;
  }

  private recomputeFavoritesOnly(extraPatch: Partial<GracePlayerState> = {}): void {
    const primaryRemoteEnvId = this.getPrimaryRemoteEnvId();
    const merged = this.computeMergedFavorites(primaryRemoteEnvId);
    const favoriteAddedAtMs = this.persistFavoriteTimestampsIfChanged(merged.favoriteAddedAtMs);
    this.setState({
      favoriteIds: merged.favoriteIds,
      favoriteAddedAtMs,
      ...extraPatch,
    });
    if (this.state.offlinePolicy !== "custom") {
      void this.reconcileOfflinePolicy();
    }
  }

  private recomputeMergedState(
    extraPatch: Partial<GracePlayerState> = {},
    catalogDelta?: CatalogMergeDeltaHint,
  ): void {
    const primaryRemoteEnvId = this.getPrimaryRemoteEnvId();
    const primarySession = this.getPrimaryRemoteSession();
    const orderedSessions = this.orderedSessions();
    const sessionSig = orderedSessions.map(
      (session) => [session.id, session.status, session.tracks] as const,
    );
    const cached = this.cachedCatalogMergeState;
    const canReuseCatalog =
      cached !== null &&
      cached.localTracks === this.localTracks &&
      cached.primaryRemoteEnvId === primaryRemoteEnvId &&
      cached.sessionSig.length === sessionSig.length &&
      cached.sessionSig.every(
        (entry, idx) =>
          entry[0] === sessionSig[idx]![0] &&
          entry[1] === sessionSig[idx]![1] &&
          entry[2] === sessionSig[idx]![2],
      );
    const canIncrementCatalog =
      !canReuseCatalog &&
      cached !== null &&
      catalogDelta !== undefined &&
      primarySession !== null &&
      primaryRemoteEnvId === primarySession.id &&
      primarySession.status === "connected" &&
      catalogDelta.environmentId === primarySession.id &&
      this.sessions.size === 1 &&
      this.localTracks.length === 0 &&
      cached.localTracks === this.localTracks &&
      cached.primaryRemoteEnvId === primaryRemoteEnvId &&
      cached.sessionSig.length === 1 &&
      cached.sessionSig[0]![0] === primarySession.id &&
      cached.sessionSig[0]![1] === "connected" &&
      cached.sessionSig[0]![2] !== primarySession.tracks &&
      cached.tracks.length === cached.sessionSig[0]![2].length &&
      cached.tracksById.size === cached.tracks.length &&
      cached.searchIndex.size === cached.tracks.length &&
      cached.trackOrigins.size === cached.tracks.length &&
      cached.trackEnvironments.size === cached.tracks.length &&
      cached.baseUnavailableTrackIds.size === 0 &&
      cached.localDuplicateMap.size === 0;

    let finalTracks: ReadonlyArray<Track>;
    let trackOrigins: ReadonlyMap<TrackId, TrackOrigin>;
    let trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>;
    let localDuplicateMap: ReadonlyMap<TrackId, TrackId>;
    let baseUnavailableTrackIds: ReadonlySet<TrackId>;
    let searchIndex: ReadonlyMap<TrackId, string>;
    let tracksById: ReadonlyMap<TrackId, Track>;
    let mergedFavorites: {
      readonly favoriteIds: ReadonlySet<TrackId>;
      readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
    };
    let mergedMemories: ReadonlyArray<MusicMemory>;

    if (canReuseCatalog) {
      finalTracks = cached.tracks;
      trackOrigins = cached.trackOrigins;
      trackEnvironments = cached.trackEnvironments;
      localDuplicateMap = cached.localDuplicateMap;
      baseUnavailableTrackIds = cached.baseUnavailableTrackIds;
      searchIndex = cached.searchIndex;
      tracksById = cached.tracksById;
      mergedFavorites = this.computeMergedFavorites(primaryRemoteEnvId);
      mergedMemories = this.computeMergedMemories();
    } else if (canIncrementCatalog) {
      const delta = catalogDelta;
      const sessionId = primarySession.id;
      finalTracks = primarySession.tracks;
      localDuplicateMap = cached.localDuplicateMap;
      baseUnavailableTrackIds = cached.baseUnavailableTrackIds;
      // Copy-on-write snapshots: overlays keep previously published maps immutable while
      // making each delta O(delta); unchanged maps keep their identity.
      let tracksByIdChanges: Map<TrackId, MapChange<Track>> | null = null;
      let searchIndexChanges: Map<TrackId, MapChange<string>> | null = null;
      let trackOriginsChanges: Map<TrackId, MapChange<TrackOrigin>> | null = null;
      let trackEnvironmentsChanges: Map<TrackId, MapChange<EnvironmentId>> | null = null;
      const hasCurrent = <K, V>(
        base: ReadonlyMap<K, V>,
        changes: ReadonlyMap<K, MapChange<V>> | null,
        key: K,
      ): boolean => {
        if (changes !== null && changes.has(key)) return changes.get(key) !== MAP_DELETED;
        return base.has(key);
      };
      const getCurrent = <K, V>(
        base: ReadonlyMap<K, V>,
        changes: ReadonlyMap<K, MapChange<V>> | null,
        key: K,
      ): V | undefined => {
        if (changes !== null && changes.has(key)) {
          const value = changes.get(key)!;
          return value === MAP_DELETED ? undefined : (value as V);
        }
        return base.get(key);
      };
      for (const id of delta.removedIds) {
        if (hasCurrent(cached.tracksById, tracksByIdChanges, id)) {
          (tracksByIdChanges ??= new Map()).set(id, MAP_DELETED);
        }
        if (hasCurrent(cached.searchIndex, searchIndexChanges, id)) {
          (searchIndexChanges ??= new Map()).set(id, MAP_DELETED);
        }
        if (hasCurrent(cached.trackOrigins, trackOriginsChanges, id)) {
          (trackOriginsChanges ??= new Map()).set(id, MAP_DELETED);
        }
        if (hasCurrent(cached.trackEnvironments, trackEnvironmentsChanges, id)) {
          (trackEnvironmentsChanges ??= new Map()).set(id, MAP_DELETED);
        }
      }
      for (const track of delta.upserted) {
        const previous = getCurrent(cached.tracksById, tracksByIdChanges, track.id);
        if (previous !== track) {
          (tracksByIdChanges ??= new Map()).set(track.id, track);
        }
        if (
          previous === undefined ||
          previous.title !== track.title ||
          previous.album !== track.album ||
          previous.artist !== track.artist
        ) {
          (searchIndexChanges ??= new Map()).set(
            track.id,
            foldSearchText(`${track.title} ${track.album} ${track.artist}`),
          );
        }
        if (!hasCurrent(cached.trackOrigins, trackOriginsChanges, track.id)) {
          (trackOriginsChanges ??= new Map()).set(track.id, {
            environmentId: sessionId,
            rawTrackId: track.id,
            scopedTrackId: track.id,
          });
        }
        if (
          getCurrent(cached.trackEnvironments, trackEnvironmentsChanges, track.id) !== sessionId
        ) {
          (trackEnvironmentsChanges ??= new Map()).set(track.id, sessionId);
        }
      }
      tracksById = mapWithChanges(cached.tracksById, tracksByIdChanges);
      searchIndex = mapWithChanges(cached.searchIndex, searchIndexChanges);
      trackOrigins = mapWithChanges(cached.trackOrigins, trackOriginsChanges);
      trackEnvironments = mapWithChanges(cached.trackEnvironments, trackEnvironmentsChanges);
      mergedFavorites = this.computeMergedFavorites(primaryRemoteEnvId);
      mergedMemories = this.computeMergedMemories();
      this.cachedCatalogMergeState = {
        localTracks: this.localTracks,
        primaryRemoteEnvId,
        sessionSig,
        tracks: finalTracks,
        trackOrigins,
        trackEnvironments,
        localDuplicateMap,
        baseUnavailableTrackIds,
        searchIndex,
        tracksById,
      };
    } else {
      const slices: Array<EnvironmentLibrarySlice> = [
        {
          environmentId: LOCAL_ENVIRONMENT_ID,
          status: "local",
          tracks: this.localTracks,
          memories: this.localMemories,
        },
      ];
      if (primarySession !== null) {
        slices.push({
          environmentId: primarySession.id,
          status: primarySession.status,
          tracks: primarySession.tracks,
          memories: primarySession.memories,
        });
      }
      for (const session of this.sessions.values()) {
        if (session === primarySession) continue;
        slices.push({
          environmentId: session.id,
          status: session.status,
          tracks: session.tracks,
          memories: session.memories,
        });
      }
      const merged = mergeEnvironmentLibraries(slices, {
        primaryRemoteEnvId,
        pinnedTrackIds: EMPTY_TRACK_ID_SET,
      });
      finalTracks = merged.tracks;
      trackOrigins = new Map(merged.trackOrigins);
      trackEnvironments = new Map(merged.trackEnvironments);
      localDuplicateMap = new Map(merged.localDuplicateMap);
      baseUnavailableTrackIds = new Set(merged.unavailableTrackIds);
      mergedFavorites = this.computeMergedFavorites(primaryRemoteEnvId);
      mergedMemories = merged.memories;
      const indexes = buildTrackIndexes(
        finalTracks,
        cached?.tracks,
        cached?.searchIndex,
        cached?.tracksById,
      );
      searchIndex = indexes.searchIndex;
      tracksById = indexes.tracksById;
      this.cachedCatalogMergeState = {
        localTracks: this.localTracks,
        primaryRemoteEnvId,
        sessionSig,
        tracks: finalTracks,
        trackOrigins,
        trackEnvironments,
        localDuplicateMap,
        baseUnavailableTrackIds,
        searchIndex,
        tracksById,
      };
    }

    let unavailableTrackIds: ReadonlySet<TrackId>;
    const cachedUnavail = this.cachedUnavailableState;
    if (
      cachedUnavail !== null &&
      cachedUnavail.base === baseUnavailableTrackIds &&
      cachedUnavail.pinned === this.state.pinned
    ) {
      unavailableTrackIds = cachedUnavail.unavailableTrackIds;
    } else {
      const computed = computeUnavailableTrackIds(baseUnavailableTrackIds, this.state.pinned);
      unavailableTrackIds =
        cachedUnavail !== null && trackIdSetsEqual(cachedUnavail.unavailableTrackIds, computed)
          ? cachedUnavail.unavailableTrackIds
          : computed;
      this.cachedUnavailableState = {
        base: baseUnavailableTrackIds,
        pinned: this.state.pinned,
        unavailableTrackIds,
      };
    }

    this.trackOrigins = trackOrigins;
    this.localDuplicateMap = localDuplicateMap;

    const mergedFavIds = mergedFavorites.favoriteIds;
    const mergedFavTimestamps = this.persistFavoriteTimestampsIfChanged(
      mergedFavorites.favoriteAddedAtMs,
    );

    const memoryEnvs = new Map<MemoryId, EnvironmentId>();
    for (const mem of this.localMemories) {
      memoryEnvs.set(mem.id, LOCAL_ENVIRONMENT_ID);
    }
    for (const session of this.sessions.values()) {
      for (const mem of session.memories) {
        memoryEnvs.set(mem.id, session.id);
      }
    }
    this.memoryEnvironments = memoryEnvs;

    const environments = this.buildEnvironmentSummaries();
    const connectedCaps = environments
      .filter((env) => env.status === "connected")
      .map((env) => env.capabilities);
    const effectiveCapabilities = mergeEnvironmentCapabilities(connectedCaps);
    const remoteCapabilities = this.computeMergedRemoteCapabilities();
    const remoteStatus = this.computeLegacyRemoteStatus(primarySession);
    const wsStatus = this.computeGlobalWsStatus();

    const currentFilter = this.state.environmentFilter;
    const validFilter =
      currentFilter === "all" ||
      currentFilter === LOCAL_ENVIRONMENT_ID ||
      this.sessions.has(currentFilter)
        ? currentFilter
        : "all";

    this.setState({
      tracks: finalTracks,
      localTrackCount: this.localTracks.length,
      searchIndex,
      favoriteIds: mergedFavIds,
      favoriteAddedAtMs: mergedFavTimestamps,
      memories: mergedMemories,
      recentTrackIds: this.recomputeRecentTrackIds(),
      environments,
      environmentFilter: validFilter,
      effectiveCapabilities,
      trackEnvironments,
      unavailableTrackIds,
      remoteCapabilities,
      remoteStatus,
      remoteName:
        primarySession !== null && !primarySession.isCookieSession
          ? primarySession.name
          : remoteStatus === "connected"
            ? (primarySession?.name ?? "This server")
            : null,
      remoteServerUrl:
        primarySession !== null && !primarySession.isCookieSession ? primarySession.serverUrl : "",
      wsStatus,
      ...extraPatch,
    });

    if (!canReuseCatalog) {
      this.reconcileQueueWithCatalog(tracksById);
      void this.reconcileCachedRevisions(finalTracks);
    }
    if (this.state.offlinePolicy !== "custom") {
      void this.reconcileOfflinePolicy();
    }
  }

  private reconcileQueueWithCatalog(trackById: ReadonlyMap<TrackId, Track>): void {
    const queue = this.state.queue;
    if (queue.length === 0) {
      if (this.unshuffledQueue !== null && this.unshuffledQueue.length > 0) {
        const nextUnshuffled = this.unshuffledQueue
          .map((track) => trackById.get(track.id))
          .filter((track): track is Track => track !== undefined);
        this.unshuffledQueue = nextUnshuffled.length > 0 ? nextUnshuffled : null;
      }
      return;
    }

    const nextQueue: Array<Track> = [];
    let mappedIndex = -1;
    let queueChanged = false;

    for (let i = 0; i < queue.length; i += 1) {
      const existing = queue[i]!;
      const updated = trackById.get(existing.id);
      if (updated === undefined) {
        queueChanged = true;
        continue;
      }
      if (i === this.state.queueIndex) {
        mappedIndex = nextQueue.length;
      }
      if (updated !== existing) {
        queueChanged = true;
      }
      nextQueue.push(updated);
    }

    if (this.unshuffledQueue !== null) {
      const nextUnshuffled = this.unshuffledQueue
        .map((track) => trackById.get(track.id))
        .filter((track): track is Track => track !== undefined);
      this.unshuffledQueue = nextUnshuffled.length > 0 ? nextUnshuffled : null;
    }

    const previousCurrent = this.state.currentTrack;
    const activeRemoved = this.state.queueIndex >= 0 && mappedIndex === -1;

    if (nextQueue.length === 0) {
      this.engine.reset();
      this.remotePosition = 0;
      this.unshuffledQueue = null;
      this.setState({
        queue: [],
        queueIndex: -1,
        currentTrack: null,
        lyrics: null,
        lyricsStatus: "idle",
        lyricsOffsetMs: 0,
        shuffle: false,
      });
      return;
    }

    if (activeRemoved) {
      const fallbackIndex = Math.min(this.state.queueIndex, nextQueue.length - 1);
      const fallbackTrack = nextQueue[fallbackIndex] ?? null;
      this.remotePosition = 0;
      this.engine.reset(fallbackTrack ?? undefined, 0);
      this.setState({
        queue: nextQueue,
        queueIndex: fallbackTrack !== null ? fallbackIndex : -1,
        currentTrack: fallbackTrack,
        lyrics: null,
        lyricsStatus: "idle",
        lyricsOffsetMs: 0,
      });
      return;
    }

    const nextIndex = mappedIndex >= 0 ? mappedIndex : this.state.queueIndex;
    const nextCurrent = nextIndex >= 0 ? (nextQueue[nextIndex] ?? null) : null;
    const nextUpcoming = this.getNextUpcomingTrack(nextQueue, nextIndex);

    if (!queueChanged && nextIndex === this.state.queueIndex && nextCurrent === previousCurrent) {
      return;
    }

    const sameTrackRevisionChanged =
      nextCurrent !== null &&
      previousCurrent !== null &&
      nextCurrent.id === previousCurrent.id &&
      nextCurrent.updatedAtMs !== previousCurrent.updatedAtMs;

    this.setState({
      queue: nextQueue,
      queueIndex: nextIndex,
      currentTrack: nextCurrent,
      ...(sameTrackRevisionChanged ? { lyrics: null, lyricsStatus: "idle" as const } : {}),
    });

    const currentAudioInvalidated = this.engine.reconcileTracks(
      nextCurrent ?? undefined,
      nextUpcoming,
    );
    if (currentAudioInvalidated) {
      this.remotePosition = this.engine.getPositionMs();
    }
    if (sameTrackRevisionChanged && nextCurrent !== null) {
      this.lyricsCache.delete(nextCurrent.id);
      if (this.canFetchLyricsRemotely()) {
        void this.loadLyricsFor(nextCurrent, false, true);
      } else {
        void this.loadLyricsFor(nextCurrent, false, false);
      }
    }
  }

  private async refreshSessionLibrary(session: WebRemoteSession): Promise<void> {
    if (this.remoteExplicitlyUnlinked) return;
    try {
      await session.catalog.refresh();
      if (session.error !== null && session.status === "offline") {
        session.error = null;
        this.recomputeMergedState();
      }
    } catch {
      if (hasRemoteConnection() || session.status === "connected") {
        this.setState({ statusMessage: "Server unreachable. Only cached songs can play." });
      }
    }
  }

  private async refreshLibrary() {
    if (this.remoteExplicitlyUnlinked) return;
    await Promise.all([...this.sessions.values()].map((s) => this.refreshSessionLibrary(s)));
  }

  async syncEnvironment(envId: EnvironmentId): Promise<void> {
    if (envId === LOCAL_ENVIRONMENT_ID) {
      await this.hydrateLocalLibrary();
      return;
    }
    const session = this.sessions.get(envId);
    if (session === undefined) return;
    session.sync.reconcile();
    await this.refreshSessionLibrary(session);
  }

  async syncAllEnvironments(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((envId) => this.syncEnvironment(envId)));
  }

  setEnvironmentFilter(filter: "all" | EnvironmentId): void {
    const valid =
      filter === "all" || filter === LOCAL_ENVIRONMENT_ID || this.sessions.has(filter)
        ? filter
        : "all";
    writeEnvironmentFilter(browserStorageHost, valid);
    this.setState({ environmentFilter: valid });
  }

  async triggerScan(envId?: EnvironmentId): Promise<void> {
    if (this.state.isScanning) return;
    const targetEnvId = envId ?? this.getEnvIdForCapability("scan");
    const session =
      (targetEnvId ? this.sessions.get(targetEnvId) : null) ?? this.getPrimaryRemoteSession();
    const api = session?.api ?? webApiClient;
    this.setState({ isScanning: true, statusMessage: "Scanning music library..." });
    try {
      const summary = await api.triggerScan();
      this.setState({
        isScanning: false,
        lastScan: summary,
        statusMessage: `Indexed ${summary.indexedTracks} tracks (${summary.skippedUnchanged} unchanged).`,
      });
      if (session !== null) {
        await this.refreshSessionLibrary(session);
      } else {
        await this.refreshLibrary();
      }
    } catch {
      this.setState({ isScanning: false, statusMessage: "Scan request failed." });
    }
  }

  private async loadLyricsFor(track: Track, force = false, allowNetwork = true): Promise<void> {
    if (isLocalTrackId(track.id)) {
      const doc = await localLibrary.readLyrics(track.id).catch(() => null);
      if (this.state.currentTrack?.id === track.id) {
        this.setState({ lyrics: doc, lyricsStatus: doc !== null ? "ready" : "absent" });
      }
      return;
    }
    const localDupId = this.localDuplicateMap.get(track.id);
    if (localDupId !== undefined) {
      const localDoc = await localLibrary.readLyrics(localDupId).catch(() => null);
      if (localDoc !== null) {
        if (this.state.currentTrack?.id === track.id) {
          this.setState({ lyrics: localDoc, lyricsStatus: "ready" });
        }
        return;
      }
    }
    if (!track.hasLyrics) {
      this.lyricsCache.set(track.id, { updatedAtMs: track.updatedAtMs, doc: null });
      if (this.state.currentTrack?.id === track.id) {
        this.setState({ lyrics: null, lyricsStatus: "absent" });
      }
      return;
    }
    if (!force) {
      const cached = this.lyricsCache.get(track.id);
      if (cached !== undefined && cached.updatedAtMs === track.updatedAtMs) {
        if (this.state.currentTrack?.id === track.id) {
          this.setState({
            lyrics: cached.doc,
            lyricsStatus: cached.doc !== null ? "ready" : "absent",
          });
        }
        return;
      }
    }
    const pinnedLyrics = await this.cache.readPinnedLyrics(track.id);
    if (
      this.state.currentTrack?.id === track.id &&
      this.state.currentTrack.updatedAtMs !== track.updatedAtMs
    ) {
      return;
    }
    if (pinnedLyrics !== null) {
      const existingCached = this.lyricsCache.get(track.id);
      if (existingCached === undefined || existingCached.updatedAtMs <= track.updatedAtMs) {
        this.lyricsCache.set(track.id, { updatedAtMs: track.updatedAtMs, doc: pinnedLyrics });
      }
      if (
        this.state.currentTrack?.id === track.id &&
        this.state.currentTrack.updatedAtMs === track.updatedAtMs
      ) {
        this.setState({ lyrics: pinnedLyrics, lyricsStatus: "ready" });
      }
      return;
    }
    if (!allowNetwork) {
      return;
    }
    if (
      !force &&
      this.lyricsFetchInFlight !== null &&
      this.lyricsFetchInFlight.trackId === track.id &&
      this.lyricsFetchInFlight.updatedAtMs === track.updatedAtMs
    ) {
      return this.lyricsFetchInFlight.promise;
    }

    if (
      this.state.currentTrack?.id === track.id &&
      this.state.currentTrack.updatedAtMs === track.updatedAtMs
    ) {
      this.setState({ lyrics: null, lyricsStatus: "loading" });
    }

    const request = (async () => {
      const isCurrentRevision = () =>
        this.state.currentTrack?.id === track.id &&
        this.state.currentTrack.updatedAtMs === track.updatedAtMs;
      const storeInCache = (doc: LyricsDocument | null) => {
        const existingCached = this.lyricsCache.get(track.id);
        if (existingCached === undefined || existingCached.updatedAtMs <= track.updatedAtMs) {
          this.lyricsCache.set(track.id, { updatedAtMs: track.updatedAtMs, doc });
        }
      };
      try {
        const onDemandEntry = this.state.onDemand[track.id];
        let doc: LyricsDocument | null;
        if (onDemandEntry !== undefined) {
          const acqEnvId =
            this.onDemandEnvByTrackId.get(track.id) ?? this.getEnvIdForCapability("acquisition");
          const api =
            (acqEnvId ? this.sessions.get(acqEnvId)?.api : undefined) ??
            this.getApiForCapability("acquisition");
          doc = await api.getOnDemandLyrics({
            trackId: track.id,
            artist: onDemandEntry.artist,
            title: onDemandEntry.title,
            album: onDemandEntry.album,
            durationMs: onDemandEntry.durationMs,
          });
        } else {
          const origin = this.getTrackOrigin(track.id);
          const api =
            this.sessions.get(origin.environmentId)?.api ??
            this.getPrimaryRemoteSession()?.api ??
            webApiClient;
          doc = await api.getLyrics(origin.rawTrackId);
        }
        if (doc === null) {
          storeInCache(null);
          if (isCurrentRevision()) {
            this.setState({ lyrics: null, lyricsStatus: "absent" });
          }
          return;
        }
        storeInCache(doc);
        if (isCurrentRevision()) {
          this.setState({ lyrics: doc, lyricsStatus: "ready" });
        }
      } catch {
        if (isCurrentRevision()) {
          this.setState({ lyrics: null, lyricsStatus: "error" });
        }
      }
    })();

    const tracker = { trackId: track.id, updatedAtMs: track.updatedAtMs, promise: request };
    this.lyricsFetchInFlight = tracker;
    try {
      await request;
    } finally {
      if (this.lyricsFetchInFlight === tracker) {
        this.lyricsFetchInFlight = null;
      }
    }
  }

  private getNextUpcomingTrack(
    queue: ReadonlyArray<Track> = this.state.queue,
    index = this.state.queueIndex,
    repeatMode = this.state.repeatMode,
    sleepTimerMode = this.state.sleepTimerMode,
  ): Track | undefined {
    if (
      repeatMode === "one" ||
      sleepTimerMode === "end-of-track" ||
      index < 0 ||
      index >= queue.length
    ) {
      return undefined;
    }
    if (index + 1 < queue.length) {
      return queue[index + 1];
    }
    if (repeatMode === "all" && queue.length > 0) {
      return queue[0];
    }
    return undefined;
  }

  private queueTrackAtOffset(
    queue: ReadonlyArray<Track>,
    index: number,
    offset: number,
  ): Track | undefined {
    if (queue.length === 0) return undefined;
    const target = index + offset;
    if (target >= 0 && target < queue.length) return queue[target];
    if (this.state.repeatMode === "all" && queue.length > 1) {
      return queue[((target % queue.length) + queue.length) % queue.length];
    }
    return undefined;
  }

  private prewarmAdjacentMedia(index: number): void {
    const queue = this.state.queue;
    const current = queue[index];
    const nextOne = this.getNextUpcomingTrack(queue, index);
    if (nextOne === undefined) return;
    const neighbors = [
      nextOne,
      this.queueTrackAtOffset(queue, index, 2),
      this.queueTrackAtOffset(queue, index, 3),
      this.queueTrackAtOffset(queue, index, -1),
    ];
    const network = getNetworkContext();
    if (
      typeof Image !== "undefined" &&
      typeof navigator !== "undefined" &&
      navigator.onLine !== false &&
      network.profile === "lan-wifi" &&
      !network.saveData &&
      nextOne.coverHash &&
      !isLocalCoverHash(nextOne.coverHash)
    ) {
      const neighborEnvId = this.getTrackEnvironmentId(nextOne.id);
      const resolved = resolveCoverArtSrc(nextOne.coverHash, 1024, neighborEnvId);
      if (resolved !== undefined) {
        const img = new Image();
        img.decoding = "async";
        img.src = resolved;
      }
    }
    if (
      !this.remoteExplicitlyUnlinked &&
      typeof navigator !== "undefined" &&
      navigator.onLine !== false &&
      network.profile === "cellular" &&
      !network.saveData &&
      !this.state.cellularLossless
    ) {
      for (const next of neighbors.slice(0, 2)) {
        if (
          next &&
          next.id !== current?.id &&
          !isLocalTrackId(next.id) &&
          !this.localDuplicateMap.has(next.id) &&
          !this.state.pinned.has(next.id) &&
          !this.cache.isCached(next.id)
        ) {
          const origin = this.getTrackOrigin(next.id);
          const api = this.sessions.get(origin.environmentId)?.api;
          if (api) {
            void api.prewarmTrack(origin.rawTrackId, "opus", 160);
          }
        }
      }
    }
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
    this.setState({
      mlSettings: next,
      telemetryRevision: this.telemetry.getRevision(),
    });
  }

  resetLocalMlData(): void {
    this.telemetry.resetLocalData();
    this.setState({ telemetryRevision: this.telemetry.getRevision() });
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

  async playSuggestions(startIndex = 0): Promise<void> {
    const suggestions = this.getSuggestions(25);
    if (suggestions.length === 0) return;
    const tracks = suggestions.map((s) => s.track);
    const safeIdx = Math.max(0, Math.min(startIndex, tracks.length - 1));
    await this.playFromList(tracks, safeIdx, "Suggested for Now", false);
  }

  async syncFederatedMl(): Promise<FederatedSyncResult> {
    const mode = this.telemetry.getSettings().federatedPrivacyMode;
    const primary = this.remoteExplicitlyUnlinked ? null : this.getPrimaryRemoteSession();
    if (mode === "local_only" || !primary) {
      return {
        privacyMode: mode,
        pulled: false,
        uploaded: false,
        round: this.telemetry.getMlStatus().federatedRound,
      };
    }
    const result = await this.telemetry.syncFederatedModel(primary.api);
    if (result.pulled || result.uploaded) {
      this.setState({ telemetryRevision: this.telemetry.getRevision() });
    }
    return result;
  }

  async hydrateMlPriors(): Promise<boolean> {
    const primary = this.remoteExplicitlyUnlinked ? null : this.getPrimaryRemoteSession();
    if (!primary) return false;
    const updated = await this.telemetry.hydrateFromHistoryPriors(
      primary.api,
      this.state.favoriteIds,
      this.state.favoriteAddedAtMs,
    );
    if (updated) {
      this.setState({ telemetryRevision: this.telemetry.getRevision() });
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
      this.remoteExplicitlyUnlinked ||
      this.telemetryFlushTimer !== null ||
      this.telemetry.getSettings().federatedPrivacyMode === "local_only"
    ) {
      return;
    }
    this.telemetryFlushTimer = setTimeout(() => {
      this.telemetryFlushTimer = null;
      void this.syncPlaybackTelemetry(false);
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
      initialVolume: this.state.audio.volume,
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
    const pos = endedPositionMs ?? this.engine.getPositionMs();
    const ev = this.telemetry.finishTrack({
      ...(outcome !== undefined ? { outcome } : {}),
      skipSource,
      endedPositionMs: pos,
      lyrics: current && current.id === activeId ? this.state.lyrics : null,
      isFavorite: this.state.favoriteIds.has(activeId),
      favoriteAddedAtMs: this.state.favoriteAddedAtMs.get(activeId),
    });
    if (ev !== null) {
      this.setState({ telemetryRevision: this.telemetry.getRevision() });
      this.scheduleTelemetryFlush();
    }
  }

  async playQueueAt(
    index: number,
    positionMs = 0,
    options?: {
      readonly trigger?: PlaybackTrigger;
      readonly skipSource?: PlaybackSkipSource;
      readonly isNaturalEnd?: boolean;
      readonly userGesture?: boolean;
    },
  ): Promise<void> {
    const track = this.state.queue[index];
    if (track === undefined) return;
    if (this.telemetry.getActiveTrackId() !== null) {
      this.finishActiveTelemetry(
        options?.isNaturalEnd ? "none" : (options?.skipSource ?? "in_app"),
        options?.isNaturalEnd ? "completed" : undefined,
      );
    }

    const trigger: PlaybackTrigger =
      options?.trigger ??
      (options?.isNaturalEnd
        ? this.state.repeatMode === "one"
          ? "auto_repeat"
          : this.state.shuffle
            ? this.state.shuffleBypassedTiering || this.state.shuffleConfig.mode !== "tiered"
              ? "auto_shuffle"
              : "auto_tiered_shuffle"
            : "auto_queue"
        : "manual_pick");

    if (options?.isNaturalEnd && index + 1 < this.state.queue.length) {
      const autoSkip = this.telemetry.evaluateAutoSkip(track, trigger, {
        queueLength: this.state.queue.length,
        favoriteIds: this.state.favoriteIds,
        favoriteAddedAtMs: this.state.favoriteAddedAtMs,
      });
      if (autoSkip.shouldAutoSkip) {
        this.beginTelemetryForTrack(track, trigger, this.state.queue.length, index);
        this.finishActiveTelemetry("auto", "skipped", 0);
        await this.playQueueAt(index + 1, 0, { isNaturalEnd: true, trigger });
        return;
      }
    }

    this.remotePosition = 0;
    const nextTrack = this.getNextUpcomingTrack(this.state.queue, index);

    this.setState({
      queueIndex: index,
      currentTrack: track,
      lyrics: null,
      lyricsStatus: "idle",
      lyricsOffsetMs: 0,
    });

    this.beginTelemetryForTrack(track, trigger, this.state.queue.length, index);

    void this.loadLyricsFor(track, false, this.canFetchLyricsRemotely());
    const userGesture = options?.userGesture ?? options?.isNaturalEnd !== true;
    await this.engine.loadAndPlay(track, nextTrack, positionMs, { userGesture });
    if (this.state.currentTrack?.id !== track.id || !this.state.audio.isPlaying) return;
    this.prewarmAdjacentMedia(index);
    this.recordPlay(track.id, positionMs);
    if (this.state.offlinePolicy !== "custom") {
      void this.reconcileOfflinePolicy();
    }
    this.syncQueueToServer(index, true);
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

  async playFromList(
    list: ReadonlyArray<Track>,
    startIndex: number,
    sourceLabel = "Library",
    forceShuffle = false,
    positionMs = 0,
    options?: {
      readonly ignoreTiering?: boolean;
      readonly trigger?: PlaybackTrigger;
      readonly userGesture?: boolean;
    },
  ): Promise<void> {
    if (list.length === 0) return;
    const ignoreTiering = options?.ignoreTiering === true;
    const clampedIndex = Math.max(0, Math.min(list.length - 1, startIndex));
    const shouldShuffle = forceShuffle || ignoreTiering || this.state.shuffle;

    if (shouldShuffle) {
      this.shuffleSalt += 31;
      const chosen = list[clampedIndex]!;
      const rest = list.filter((_, i) => i !== clampedIndex);
      const shuffledRest = this.shuffleTracksWithConfig(rest, this.shuffleSalt, { ignoreTiering });
      const nextQueue =
        ignoreTiering && forceShuffle
          ? this.shuffleTracksWithConfig(list, this.shuffleSalt, { ignoreTiering: true })
          : [chosen, ...shuffledRest];
      this.unshuffledQueue = [...list];
      this.setState({
        queue: nextQueue,
        queueIndex: 0,
        queueSourceLabel: sourceLabel,
        shuffle: true,
        shuffleBypassedTiering: ignoreTiering,
        ...(ignoreTiering ? { statusMessage: "Shuffled without tiering" } : {}),
      });
      const trigger: PlaybackTrigger =
        options?.trigger ??
        (ignoreTiering || this.state.shuffleConfig.mode !== "tiered"
          ? "auto_shuffle"
          : "auto_tiered_shuffle");
      await this.playQueueAt(0, positionMs, {
        trigger,
        ...(options?.userGesture !== undefined ? { userGesture: options.userGesture } : {}),
      });
      return;
    }

    this.unshuffledQueue = null;
    this.setState({
      queue: [...list],
      queueIndex: clampedIndex,
      queueSourceLabel: sourceLabel,
      shuffleBypassedTiering: false,
    });
    const trigger: PlaybackTrigger =
      options?.trigger ??
      (sourceLabel.startsWith("Radio")
        ? "auto_queue"
        : sourceLabel === "On Demand"
          ? "manual_search"
          : "manual_pick");
    await this.playQueueAt(clampedIndex, positionMs, {
      trigger,
      ...(options?.userGesture !== undefined ? { userGesture: options.userGesture } : {}),
    });
  }

  async searchOnDemand(
    query: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<OnDemandCatalogSong>> {
    return this.getApiForCapability("acquisition").searchOnDemand(query, signal);
  }

  async getProviderSettings(): Promise<ProviderSettingsResponse> {
    return this.getApiForCapability("streaming").getProviderSettings();
  }

  async updateProviderEnvironment(
    providerId: string,
    update: ProviderEnvironmentUpdate,
  ): Promise<ProviderSettingsResponse> {
    return this.getApiForCapability("streaming").updateProviderEnvironment(providerId, update);
  }

  async getCoverUpgradeStatus(): Promise<CoverUpgradeStatus> {
    return this.getApiForCapability("streaming").getCoverUpgradeStatus();
  }

  async triggerCoverUpgrade(): Promise<CoverUpgradeStatus> {
    return this.getApiForCapability("streaming").triggerCoverUpgrade();
  }

  async searchLibraryTracks(query: string): Promise<ReadonlyArray<Track>> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const primaryEnvId = this.getPrimaryRemoteEnvId();
    const results: Array<Track> = [];
    const seen = new Set<string>();
    for (const session of this.sessions.values()) {
      const rows = await session.api.searchTracks(trimmed).catch(() => null);
      if (rows === null) continue;
      for (const row of rows) {
        const scopedId = scopedTrackIdForEnvironment(session.id, row.id, primaryEnvId);
        const scopedTrack = scopedId === row.id ? row : { ...row, id: scopedId };
        if (seen.has(scopedTrack.id)) continue;
        seen.add(scopedTrack.id);
        results.push(scopedTrack);
      }
    }
    return results;
  }

  getOnDemandCoverUrl(trackId: string | undefined): string | undefined {
    if (trackId === undefined) return undefined;
    const raw = this.state.onDemand[trackId]?.artworkUrl;
    if (!raw) return undefined;
    const path = `/api/discovery/cover?url=${encodeURIComponent(raw)}`;
    const envId =
      this.onDemandEnvByTrackId.get(trackId as TrackId) ??
      this.getEnvIdForCapability("acquisition") ??
      this.getPrimaryRemoteEnvId();
    return envId && getRemoteConnectionById(envId) !== null ? resolveEnvApiUrl(envId, path) : path;
  }

  getCandidateCoverUrl(trackId: TrackId, artworkUrl: string | undefined): string | undefined {
    if (!artworkUrl) return undefined;
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) return undefined;
    const path = `/api/discovery/cover?url=${encodeURIComponent(artworkUrl)}`;
    return getRemoteConnectionById(origin.environmentId) !== null
      ? resolveEnvApiUrl(origin.environmentId, path)
      : path;
  }

  async fetchTrackMetadataCandidates(
    trackId: TrackId,
    options?: TrackMetadataCandidatesRequest,
    signal?: AbortSignal,
  ): Promise<TrackMetadataCandidatesResponse> {
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      throw new Error("Metadata refetch is only available for server library tracks.");
    }
    const session = this.sessions.get(origin.environmentId) ?? this.getPrimaryRemoteSession();
    const api = session?.api ?? webApiClient;
    return api.fetchTrackMetadataCandidates(origin.rawTrackId, options, signal);
  }

  async fetchTrackLyricsCandidates(
    trackId: TrackId,
    options?: TrackLyricsCandidatesRequest,
    signal?: AbortSignal,
  ): Promise<TrackLyricsCandidatesResponse> {
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      throw new Error("Lyrics search requires a connected server.");
    }
    const session = this.sessions.get(origin.environmentId) ?? this.getPrimaryRemoteSession();
    const api = session?.api ?? webApiClient;
    return api.fetchTrackLyricsCandidates(origin.rawTrackId, options, signal);
  }

  async applyTrackLyrics(
    trackId: TrackId,
    input: ApplyTrackLyricsRequest,
  ): Promise<ApplyTrackLyricsResponse> {
    const origin = this.getTrackOrigin(trackId);
    if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
      throw new Error("Lyrics search requires a connected server.");
    }
    const session = this.sessions.get(origin.environmentId) ?? this.getPrimaryRemoteSession();
    const api = session?.api ?? webApiClient;
    const response = await api.applyTrackLyrics(origin.rawTrackId, input);
    if (this.state.currentTrack?.id === trackId) {
      this.setState({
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
      throw new Error("Metadata refetch is only available for server library tracks.");
    }
    const session = this.sessions.get(origin.environmentId) ?? this.getPrimaryRemoteSession();
    const api = session?.api ?? webApiClient;
    const response = await api.applyTrackMetadata(origin.rawTrackId, input);
    const updatedRaw = response.track;
    const primaryEnvId = this.getPrimaryRemoteEnvId();
    const scopedId = scopedTrackIdForEnvironment(origin.environmentId, updatedRaw.id, primaryEnvId);
    const scopedTrack: Track =
      scopedId === updatedRaw.id ? updatedRaw : { ...updatedRaw, id: scopedId };

    if (session) {
      await session.catalog.applyDelta([updatedRaw], [], response.cursor);
      void this.refreshSessionLibrary(session);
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
    if (this.unshuffledQueue) {
      this.unshuffledQueue = [...replaceTrack(this.unshuffledQueue)];
    }
    const nextCurrent =
      this.state.currentTrack?.id === scopedTrack.id ? scopedTrack : this.state.currentTrack;

    this.recomputeMergedState({
      ...(nextQueue !== this.state.queue ? { queue: nextQueue } : {}),
      ...(nextCurrent !== this.state.currentTrack ? { currentTrack: nextCurrent } : {}),
      statusMessage: response.retaggedOnDisk
        ? "Song info and audio tags updated."
        : "Song info updated in library.",
    });

    return { ...response, track: scopedTrack };
  }

  private updateOnDemand(trackId: TrackId, patch: Partial<OnDemandEntry>): void {
    const existing = this.state.onDemand[trackId];
    if (existing === undefined) return;
    this.setState({
      onDemand: {
        ...this.state.onDemand,
        [trackId]: { ...existing, ...patch },
      },
    });
  }

  ensureOnDemandEntry(song: OnDemandCatalogSong): Track {
    const trackId = `od_${song.id}` as TrackId;
    const acqEnvId = this.getEnvIdForCapability("acquisition");
    if (acqEnvId !== null && !this.onDemandEnvByTrackId.has(trackId)) {
      this.onDemandEnvByTrackId.set(trackId, acqEnvId);
    }
    const track: Track = {
      id: trackId,
      title: song.title,
      artist: song.artist,
      artists: [song.artist],
      album: song.album,
      durationMs: song.durationMs,
      sizeBytes: 0,
      sampleRateHz: 48_000,
      bitrateKbps: 160,
      codec: "opus",
      hasLyrics: true,
      updatedAtMs: 0,
    };
    const existing = this.state.onDemand[trackId];
    if (existing === undefined) {
      const entry: OnDemandEntry = {
        trackId,
        artist: song.artist,
        title: song.title,
        album: song.album,
        durationMs: song.durationMs,
        ...(song.artworkUrl === undefined ? {} : { artworkUrl: song.artworkUrl }),
        youtubeCandidates: [],
        streamCodec: "opus",
        upgradeStatus: "searching",
      };
      this.setState({
        onDemand: { ...this.state.onDemand, [trackId]: entry },
      });
    }
    return track;
  }

  async toggleOnDemandFavorite(song: OnDemandCatalogSong): Promise<void> {
    const track = this.ensureOnDemandEntry(song);
    const trackId = track.id;
    const entry = this.state.onDemand[trackId];
    if (entry?.upgradedTrack !== undefined) {
      await this.toggleFavorite(entry.upgradedTrack.id);
      return;
    }
    if (this.state.favoriteIds.has(trackId)) {
      await this.toggleFavorite(trackId);
      return;
    }
    const acqEnvId =
      this.onDemandEnvByTrackId.get(trackId) ??
      this.getEnvIdForCapability("acquisition") ??
      this.getPrimaryRemoteEnvId();
    if (acqEnvId !== null) this.onDemandEnvByTrackId.set(trackId, acqEnvId);
    const acqSession =
      (acqEnvId ? this.sessions.get(acqEnvId) : null) ?? this.getPrimaryRemoteSession();
    const api = acqSession?.api ?? this.getApiForCapability("acquisition");

    const next = new Set(this.state.favoriteIds);
    next.add(trackId);
    if (!this.virtualOnDemandFavoriteIds.includes(trackId)) {
      this.virtualOnDemandFavoriteIds = [...this.virtualOnDemandFavoriteIds, trackId];
    }
    this.publishDirectFavoriteIds(next);

    let videoId = entry?.youtubeVideoId;
    if (!videoId) {
      try {
        const match = await api.matchOnDemandYoutube(song.artist, song.title, song.durationMs);
        videoId = match.best?.id ?? match.candidates[0]?.id;
        this.updateOnDemand(trackId, {
          ...(videoId === undefined ? {} : { youtubeVideoId: videoId }),
          youtubeCandidates: match.candidates,
        });
      } catch {
        // Best-effort match.
      }
    }

    if (videoId && acqSession !== null) {
      try {
        const trackIds = await api.saveOnDemandTrack({
          trackId,
          title: song.title,
          artist: song.artist,
          album: song.album,
          durationMs: song.durationMs,
          youtubeVideoId: videoId,
          ...(song.artworkUrl === undefined ? {} : { artworkUrl: song.artworkUrl }),
          favorite: true,
        });
        if (trackIds !== null) {
          this.applySessionFavorites(acqSession, trackIds);
        }
        void this.refreshSessionLibrary(acqSession);
      } catch {
        // Optimistic favorite remains.
      }
    }

    const latestEntry = this.state.onDemand[trackId];
    if (latestEntry !== undefined) {
      void this.startOnDemandUpgrade(latestEntry);
    }
  }

  async playOnDemand(song: OnDemandCatalogSong): Promise<void> {
    const trackId = `od_${song.id}` as TrackId;
    const acqEnvId = this.getEnvIdForCapability("acquisition") ?? this.getPrimaryRemoteEnvId();
    if (acqEnvId !== null) {
      this.onDemandEnvByTrackId.set(trackId, acqEnvId);
    }
    const api =
      (acqEnvId ? this.sessions.get(acqEnvId)?.api : undefined) ??
      this.getApiForCapability("acquisition");

    const track: Track = {
      id: trackId,
      title: song.title,
      artist: song.artist,
      artists: [song.artist],
      album: song.album,
      durationMs: song.durationMs,
      sizeBytes: 0,
      sampleRateHz: 48_000,
      bitrateKbps: 160,
      codec: "opus",
      hasLyrics: true,
      updatedAtMs: 0,
    };

    const existing = this.state.onDemand[trackId];
    const entry: OnDemandEntry = {
      trackId,
      artist: song.artist,
      title: song.title,
      album: song.album,
      durationMs: song.durationMs,
      ...(song.artworkUrl === undefined ? {} : { artworkUrl: song.artworkUrl }),
      ...(existing?.youtubeVideoId === undefined
        ? {}
        : { youtubeVideoId: existing.youtubeVideoId }),
      youtubeCandidates: existing?.youtubeCandidates ?? [],
      streamCodec: existing?.streamCodec ?? "opus",
      upgradeStatus: existing?.upgradeStatus ?? "searching",
      ...(existing?.upgradeCodec === undefined ? {} : { upgradeCodec: existing.upgradeCodec }),
      ...(existing?.upgradeFilename === undefined
        ? {}
        : { upgradeFilename: existing.upgradeFilename }),
      ...(existing?.upgradedTrack === undefined ? {} : { upgradedTrack: existing.upgradedTrack }),
    };

    this.setState({
      onDemand: { ...this.state.onDemand, [trackId]: entry },
      statusMessage: `Matching ${song.title}...`,
    });

    void this.loadLyricsFor(track, false, true);
    void this.startOnDemandUpgrade(entry);

    let videoId = entry.youtubeVideoId;
    if (!videoId) {
      try {
        const match = await api.matchOnDemandYoutube(song.artist, song.title, song.durationMs);
        videoId = match.best?.id ?? match.candidates[0]?.id;
        this.updateOnDemand(trackId, {
          ...(videoId === undefined ? {} : { youtubeVideoId: videoId }),
          youtubeCandidates: match.candidates,
        });
      } catch {
        this.setState({ statusMessage: `Could not find audio for ${song.title}` });
        return;
      }
    }

    if (!videoId) {
      this.setState({ statusMessage: `No YouTube audio match found for ${song.title}` });
      return;
    }

    this.setState({ statusMessage: null });
    await this.playFromList([track], 0, "On Demand");
  }

  private async startOnDemandUpgrade(entry: OnDemandEntry): Promise<void> {
    if (entry.upgradeStatus === "ready" && entry.upgradedTrack !== undefined) return;
    const acqEnvId =
      this.onDemandEnvByTrackId.get(entry.trackId) ??
      this.getEnvIdForCapability("acquisition") ??
      this.getPrimaryRemoteEnvId();
    if (acqEnvId !== null) this.onDemandEnvByTrackId.set(entry.trackId, acqEnvId);
    const api =
      (acqEnvId ? this.sessions.get(acqEnvId)?.api : undefined) ??
      this.getApiForCapability("acquisition");
    try {
      const job = await api.startOnDemandUpgrade({
        trackId: entry.trackId,
        artist: entry.artist,
        title: entry.title,
        album: entry.album,
        durationMs: entry.durationMs,
        ...(entry.artworkUrl === undefined ? {} : { artworkUrl: entry.artworkUrl }),
      });
      this.applyUpgradeJob(entry.trackId, job);
      if (
        job.status === "searching" ||
        job.status === "downloading" ||
        job.status === "importing"
      ) {
        this.scheduleUpgradePoll(entry.trackId);
      }
    } catch {
      // Background upgrade is best-effort.
    }
  }

  private scheduleUpgradePoll(trackId: TrackId): void {
    if (typeof window === "undefined" || this.upgradePolls.has(trackId)) return;
    const acqEnvId =
      this.onDemandEnvByTrackId.get(trackId) ??
      this.getEnvIdForCapability("acquisition") ??
      this.getPrimaryRemoteEnvId();
    const api =
      (acqEnvId ? this.sessions.get(acqEnvId)?.api : undefined) ??
      this.getApiForCapability("acquisition");
    let delayMs = 200;
    const arm = (): void => {
      const timer = window.setTimeout(() => {
        if (this.upgradePolls.get(trackId) !== timer) return;
        void (async () => {
          try {
            const job = await api.getOnDemandUpgradeStatus(trackId);
            if (this.upgradePolls.get(trackId) !== timer) return;
            if (job === null) {
              this.stopUpgradePoll(trackId);
              return;
            }
            this.applyUpgradeJob(trackId, job);
            if (
              job.status !== "searching" &&
              job.status !== "downloading" &&
              job.status !== "importing"
            ) {
              this.stopUpgradePoll(trackId);
              return;
            }
            delayMs = Math.min(3_000, delayMs * 2);
            arm();
          } catch {
            if (this.upgradePolls.get(trackId) === timer) {
              this.stopUpgradePoll(trackId);
            }
          }
        })();
      }, delayMs);
      this.upgradePolls.set(trackId, timer);
    };
    arm();
  }

  private stopUpgradePoll(trackId: TrackId): void {
    const timer = this.upgradePolls.get(trackId);
    if (timer !== undefined && typeof window !== "undefined") {
      window.clearTimeout(timer);
      this.upgradePolls.delete(trackId);
    }
  }

  private applyUpgradeJob(trackId: TrackId, job: OnDemandUpgradeJobResponse): void {
    const prev = this.state.onDemand[trackId];
    if (prev === undefined) return;
    const acqEnvId = this.onDemandEnvByTrackId.get(trackId) ?? this.getPrimaryRemoteEnvId();
    const primaryEnvId = this.getPrimaryRemoteEnvId();
    const rawUpgradedTrack = job.track;
    const upgradedTrack =
      rawUpgradedTrack !== undefined && acqEnvId !== null
        ? {
            ...rawUpgradedTrack,
            id: scopedTrackIdForEnvironment(acqEnvId, rawUpgradedTrack.id, primaryEnvId),
          }
        : rawUpgradedTrack;

    const becameReady = prev.upgradeStatus !== "ready" && job.status === "ready";
    this.updateOnDemand(trackId, {
      upgradeStatus: job.status,
      ...(job.codec === undefined ? {} : { upgradeCodec: job.codec }),
      ...(job.filename === undefined ? {} : { upgradeFilename: job.filename }),
      ...(upgradedTrack === undefined ? {} : { upgradedTrack }),
      ...(job.error === undefined ? {} : { upgradeError: job.error }),
    });
    if (becameReady && upgradedTrack !== undefined) {
      const codecLabel = upgradedTrack.codec.trim().toUpperCase();
      if (this.state.currentTrack?.id !== trackId) {
        void this.replaceQueuedTrack(trackId, upgradedTrack);
      } else if (
        this.state.queue.some((item, idx) => item.id === trackId && idx !== this.state.queueIndex)
      ) {
        const nextQueue = this.state.queue.map((item, idx) =>
          item.id === trackId && idx !== this.state.queueIndex ? upgradedTrack : item,
        );
        this.setState({ queue: nextQueue });
        this.engine.reconcileTracks(
          this.state.currentTrack ?? undefined,
          this.getNextUpcomingTrack(nextQueue, this.state.queueIndex),
        );
        this.syncQueueToServer(this.state.queueIndex, this.state.audio.isPlaying);
      }
      if (this.state.favoriteIds.has(trackId)) {
        const wasSavedVirtual = this.state.tracks.some((t) => t.id === trackId);
        if (wasSavedVirtual) {
          void this.refreshFavorites(acqEnvId ?? undefined);
        } else {
          const nextFavs = new Set(this.state.favoriteIds);
          nextFavs.delete(trackId);
          this.virtualOnDemandFavoriteIds = this.virtualOnDemandFavoriteIds.filter(
            (virtualId) => virtualId !== trackId,
          );
          this.publishDirectFavoriteIds(nextFavs);
          if (!nextFavs.has(upgradedTrack.id)) {
            void this.toggleFavorite(upgradedTrack.id);
          }
        }
      }
      this.setState({
        statusMessage: `${upgradedTrack.title} (${codecLabel}) is now in your library`,
      });
    }
  }

  async selectOnDemandYoutubeMatch(trackId: TrackId, videoId: string): Promise<void> {
    const entry = this.state.onDemand[trackId];
    if (entry === undefined || entry.youtubeVideoId === videoId) return;
    this.updateOnDemand(trackId, { youtubeVideoId: videoId });
    await this.cache.evict([trackId]).catch(() => undefined);
    const isCurrent = this.state.currentTrack?.id === trackId;
    if (isCurrent && this.state.queueIndex >= 0) {
      const positionMs = this.engine.getPositionMs();
      await this.playQueueAt(this.state.queueIndex, positionMs);
    }
  }

  async switchOnDemandToLibrary(trackId: TrackId): Promise<boolean> {
    const entry = this.state.onDemand[trackId];
    if (entry?.upgradedTrack === undefined) return false;
    const replaced = await this.replaceQueuedTrack(trackId, entry.upgradedTrack);
    if (replaced) {
      const codecLabel = entry.upgradedTrack.codec.trim().toUpperCase();
      this.setState({ statusMessage: `Switched to ${codecLabel} from your library` });
    }
    return replaced;
  }

  async replaceQueuedTrack(previousId: TrackId, replacement: Track): Promise<boolean> {
    if (!isOnDemandTrackId(previousId)) return false;
    const matchingIndexes = this.state.queue.flatMap((track, index) =>
      track.id === previousId ? [index] : [],
    );
    const isCurrent = this.state.currentTrack?.id === previousId;
    if (matchingIndexes.length === 0 && !isCurrent) return false;

    const queue = this.state.queue.map((track) => (track.id === previousId ? replacement : track));
    this.unshuffledQueue =
      this.unshuffledQueue?.map((track) => (track.id === previousId ? replacement : track)) ?? null;
    const currentQueueIndex = isCurrent
      ? Math.max(0, matchingIndexes.includes(this.state.queueIndex) ? this.state.queueIndex : 0)
      : -1;
    const currentTrack = isCurrent ? replacement : this.state.currentTrack;
    this.setState({ queue, currentTrack });

    if (isCurrent) {
      const positionMs = Math.min(
        this.engine.getPositionMs(),
        Math.max(0, replacement.durationMs - 500),
      );
      if (this.state.audio.isPlaying || this.state.audio.isLoading) {
        await this.playQueueAt(currentQueueIndex, positionMs, { userGesture: false });
      } else {
        this.remotePosition = positionMs;
        this.engine.reset(replacement, positionMs);
        this.syncQueueToServer(currentQueueIndex, false);
      }
    } else {
      this.engine.reconcileTracks(
        this.state.currentTrack ?? undefined,
        this.getNextUpcomingTrack(queue, this.state.queueIndex),
      );
      this.syncQueueToServer(this.state.queueIndex, this.state.audio.isPlaying);
    }
    return true;
  }

  playShuffleAll(options?: { readonly ignoreTiering?: boolean }): void {
    if (this.state.tracks.length === 0) return;
    const ignoreTiering = options?.ignoreTiering === true;
    this.shuffleSalt += 19;
    const shuffled = this.shuffleTracksWithConfig(this.state.tracks, this.shuffleSalt, {
      ignoreTiering,
    });
    this.unshuffledQueue = [...this.state.tracks];
    this.setState({
      queue: shuffled,
      queueIndex: 0,
      queueSourceLabel: ignoreTiering
        ? "All songs (Shuffled · no tiering)"
        : "All songs (Shuffled)",
      shuffle: true,
      shuffleBypassedTiering: ignoreTiering,
      ...(ignoreTiering ? { statusMessage: "Shuffled without tiering" } : {}),
    });
    const trigger: PlaybackTrigger =
      ignoreTiering || this.state.shuffleConfig.mode !== "tiered"
        ? "auto_shuffle"
        : "auto_tiered_shuffle";
    void this.playQueueAt(0, 0, { trigger });
  }

  private transition(command: PlaybackCommand) {
    const { queue, queueIndex, repeatMode, shuffle, audio } = this.state;
    const current = {
      ...createPlaybackState(queue.map((t) => t.id)),
      currentIndex: queueIndex,
      repeatMode,
      shuffle,
      positionMs: this.engine.getPositionMs(),
      durationMs: audio.durationMs,
      playbackRate: audio.playbackRate,
      unshuffledQueue: this.unshuffledQueue?.map((t) => t.id) ?? null,
    };
    return reducePlayback(current, command);
  }

  private edit(command: PlaybackCommand, extra?: Track) {
    const next = this.transition(command);
    const byId = new Map<TrackId, Track>();
    for (const track of this.unshuffledQueue ?? []) byId.set(track.id, track);
    for (const track of this.state.queue) byId.set(track.id, track);
    if (extra) byId.set(extra.id, extra);

    const nextQueue = next.queue
      .map((id) => byId.get(id))
      .filter((t): t is Track => t !== undefined);
    const targetCurrentId = next.queue[next.currentIndex];
    let nextIndex = -1;
    if (nextQueue.length > 0) {
      if (
        next.currentIndex >= 0 &&
        next.currentIndex < nextQueue.length &&
        nextQueue[next.currentIndex]?.id === targetCurrentId
      ) {
        nextIndex = next.currentIndex;
      } else {
        const resolvedIndex =
          targetCurrentId !== undefined ? nextQueue.findIndex((t) => t.id === targetCurrentId) : -1;
        nextIndex =
          resolvedIndex >= 0
            ? resolvedIndex
            : Math.max(0, Math.min(nextQueue.length - 1, next.currentIndex));
      }
    }

    const nextUnshuffled =
      next.unshuffledQueue?.map((id) => byId.get(id)).filter((t): t is Track => t !== undefined) ??
      null;
    this.unshuffledQueue =
      nextUnshuffled !== null && nextUnshuffled.length > 0 ? nextUnshuffled : null;
    this.setState({
      queue: nextQueue,
      queueIndex: nextIndex,
      shuffle: next.shuffle,
    });
    if (!nextQueue.length) {
      this.clearQueue();
      return;
    }
    const nextTrack = nextQueue[nextIndex];
    if (!this.state.currentTrack || nextTrack?.id !== this.state.currentTrack.id) {
      if (nextTrack === undefined) return;
      if (
        this.state.currentTrack === null ||
        this.state.audio.isPlaying ||
        this.state.audio.isLoading
      ) {
        void this.playQueueAt(nextIndex);
      } else {
        this.remotePosition = 0;
        this.setState({
          currentTrack: nextTrack,
          lyrics: null,
          lyricsStatus: "idle",
          lyricsOffsetMs: 0,
        });
        this.engine.reset(nextTrack, 0);
        this.syncQueueToServer(nextIndex, false);
      }
    } else {
      this.engine.reconcileTracks(
        this.state.currentTrack,
        this.getNextUpcomingTrack(nextQueue, nextIndex),
      );
      this.syncQueueToServer(nextIndex, this.state.audio.isPlaying);
    }
  }

  playNext(track: Track) {
    this.edit({ _tag: "InsertNext", trackId: track.id }, track);
  }
  addToQueue(track: Track) {
    this.edit({ _tag: "AppendQueue", trackId: track.id }, track);
  }
  addTracksToQueue(tracks: readonly Track[], playFirst = false) {
    if (playFirst || !this.state.queue.length) {
      void this.playFromList(tracks, 0, "Selection");
      return;
    }
    const nextQueue = [...this.state.queue, ...tracks];
    this.setState({ queue: nextQueue });
    if (this.unshuffledQueue) this.unshuffledQueue = [...this.unshuffledQueue, ...tracks];
    if (this.state.currentTrack !== null) {
      this.engine.reconcileTracks(
        this.state.currentTrack,
        this.getNextUpcomingTrack(nextQueue, this.state.queueIndex),
      );
    }
    this.syncQueueToServer(this.state.queueIndex, this.state.audio.isPlaying);
  }
  removeFromQueue(index: number) {
    if (this.unshuffledQueue) {
      const removed = this.state.queue[index];
      const i = this.unshuffledQueue.findIndex((t) => t.id === removed?.id);
      this.unshuffledQueue = this.unshuffledQueue.filter((_, idx) => idx !== i);
    }
    this.edit({ _tag: "RemoveQueueItem", index });
  }
  moveQueueItem(fromIndex: number, toIndex: number) {
    this.edit({ _tag: "MoveQueueItem", fromIndex, toIndex });
  }
  clearQueue() {
    this.engine.reset();
    this.unshuffledQueue = null;
    this.setState({
      queue: [],
      queueIndex: -1,
      currentTrack: null,
      lyrics: null,
      lyricsStatus: "idle",
      shuffle: false,
    });
    this.syncQueueToServer(-1, false);
  }
  toggleShuffle(options?: { readonly ignoreTiering?: boolean }) {
    const ignoreTiering = options?.ignoreTiering === true;
    if (!this.state.queue.length) {
      this.setState({
        shuffle: ignoreTiering ? true : !this.state.shuffle,
        shuffleBypassedTiering: ignoreTiering,
        ...(ignoreTiering ? { statusMessage: "Shuffled without tiering" } : {}),
      });
      return;
    }
    const current = this.state.queue[this.state.queueIndex] ?? this.state.currentTrack;
    if (ignoreTiering) {
      if (current && this.state.queue.length > 1) {
        this.shuffleSalt += 1;
        const base =
          this.unshuffledQueue !== null && this.unshuffledQueue.length > 0
            ? this.unshuffledQueue
            : this.state.queue;
        this.unshuffledQueue = [...base];
        const rest = base.filter((t) => t.id !== current.id);
        const nextQueue = [
          current,
          ...this.shuffleTracksWithConfig(rest, this.shuffleSalt, { ignoreTiering: true }),
        ];
        this.setState({
          queue: nextQueue,
          queueIndex: 0,
          shuffle: true,
          shuffleBypassedTiering: true,
          statusMessage: "Shuffled without tiering",
        });
        this.engine.reconcileTracks(current, this.getNextUpcomingTrack(nextQueue, 0));
        this.syncQueueToServer(0, this.state.audio.isPlaying);
        return;
      }
      this.setState({
        shuffle: true,
        shuffleBypassedTiering: true,
        statusMessage: "Shuffled without tiering",
      });
      return;
    }
    if (!this.state.shuffle) {
      if (current && this.state.queue.length > 1) {
        this.shuffleSalt += 1;
        this.unshuffledQueue = [...this.state.queue];
        const rest = this.state.queue.filter((_, idx) => idx !== this.state.queueIndex);
        const nextQueue = [current, ...this.shuffleTracksWithConfig(rest, this.shuffleSalt)];
        this.setState({
          queue: nextQueue,
          queueIndex: 0,
          shuffle: true,
          shuffleBypassedTiering: false,
        });
        this.engine.reconcileTracks(current, this.getNextUpcomingTrack(nextQueue, 0));
        this.syncQueueToServer(0, this.state.audio.isPlaying);
        return;
      }
    }
    this.setState({ shuffleBypassedTiering: false });
    this.edit({ _tag: "ToggleShuffle", seed: ++this.shuffleSalt });
  }

  updateShuffleConfig(config: ShuffleConfig): void {
    const sanitized = writeStoredShuffleConfig(browserStorageHost, config);
    const current = this.state.currentTrack;
    if (this.state.shuffle && current && this.state.queue.length > 1) {
      this.shuffleSalt += 1;
      const base =
        this.unshuffledQueue !== null && this.unshuffledQueue.length > 0
          ? this.unshuffledQueue
          : this.state.queue;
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
        ...shuffleTracksWithConfig(rest, {
          config: sanitized,
          favoriteIds: this.state.favoriteIds,
          favoriteAddedAtMs: this.state.favoriteAddedAtMs,
          seed: this.shuffleSalt,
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
      this.setState({
        shuffleConfig: sanitized,
        shuffleBypassedTiering: false,
        queue: nextQueue,
        queueIndex: 0,
      });
      this.engine.reconcileTracks(current, this.getNextUpcomingTrack(nextQueue, 0));
      this.syncQueueToServer(0, this.state.audio.isPlaying);
      return;
    }
    this.setState({ shuffleConfig: sanitized, shuffleBypassedTiering: false });
  }
  cycleRepeatMode() {
    const repeatMode = this.transition({ _tag: "CycleRepeatMode" }).repeatMode;
    this.setState({ repeatMode });
    if (this.state.currentTrack !== null) {
      this.engine.reconcileTracks(
        this.state.currentTrack,
        this.getNextUpcomingTrack(this.state.queue, this.state.queueIndex, repeatMode),
      );
    }
  }

  togglePlay(): void {
    if (this.state.currentTrack === null) {
      if (this.state.tracks.length > 0) {
        void this.playFromList(this.state.tracks, 0, "Library");
      }
      return;
    }
    if (this.state.audio.isPlaying || this.state.audio.isLoading) {
      if (this.checkSleepTimerExpiry()) return;
      this.engine.pause();
      this.remotePosition = this.engine.getPositionMs();
      this.syncQueueToServer(this.state.queueIndex, false);
    } else {
      if (
        this.state.sleepTimerMode === "countdown" &&
        this.state.sleepDeadlineMs !== null &&
        Date.now() >= this.state.sleepDeadlineMs
      ) {
        this.clearSleepTimer();
      }
      if (this.engine.getLoadedTrackId() === this.state.currentTrack.id) {
        this.engine.resume({ userGesture: true });
        this.syncQueueToServer(this.state.queueIndex, true);
      } else {
        void this.playQueueAt(Math.max(0, this.state.queueIndex), this.remotePosition);
      }
    }
  }

  private handleTrackEnded(): void {
    this.finishActiveTelemetry(
      "none",
      "completed",
      this.state.currentTrack?.durationMs ?? this.engine.getPositionMs(),
    );
    if (this.checkSleepTimerExpiry()) return;
    if (this.state.sleepTimerMode === "end-of-track") {
      this.clearSleepTimer();
      this.engine.pause();
      if (this.state.queueIndex >= 0) {
        this.syncQueueToServer(this.state.queueIndex, false);
      }
      this.setState({ statusMessage: "Sleep timer finished after track." });
      return;
    }
    if (this.state.repeatMode === "off" && this.state.queueIndex === this.state.queue.length - 1)
      this.syncQueueToServer(this.state.queueIndex, false);
    else this.advanceNext("auto", true);
  }

  advanceNext(skipSource: PlaybackSkipSource = "in_app", isNaturalEnd = false) {
    const next = this.transition({ _tag: "Next" });
    if (next.status === "buffering") {
      void this.playQueueAt(next.currentIndex, 0, { skipSource, isNaturalEnd });
    }
  }
  playPrevious(skipSource: PlaybackSkipSource = "in_app") {
    const pos = this.engine.getPositionMs();
    const next = this.transition({ _tag: "Previous" });
    if (next.currentIndex === this.state.queueIndex) {
      if (this.state.currentTrack && pos > 15_000) {
        this.finishActiveTelemetry(skipSource);
        this.beginTelemetryForTrack(
          this.state.currentTrack,
          "manual_replay",
          this.state.queue.length,
          this.state.queueIndex,
        );
      }
      this.seekTo(next.positionMs);
    } else {
      void this.playQueueAt(next.currentIndex, 0, { skipSource });
    }
  }
  seekTo(positionMs: number) {
    const target = this.transition({ _tag: "Seek", positionMs }).positionMs;
    if (!this.engine.getLoadedTrackId()) this.remotePosition = target;
    this.engine.seekTo(target);
  }

  setVolume(volume: number): void {
    this.engine.setVolume(volume);
    this.telemetry.recordVolumeSample(volume, this.engine.getPositionMs());
  }

  setPlaybackRate(rate: number): void {
    this.engine.setPlaybackRate(this.transition({ _tag: "SetPlaybackRate", rate }).playbackRate);
  }

  setReplayGainMode(mode: ReplayGainMode): void {
    this.engine.setReplayGainMode(mode);
  }

  adjustLyricsOffset(deltaMs: number): void {
    const nextOffset = deltaMs === 0 ? 0 : clampLyricsOffsetMs(this.state.lyricsOffsetMs + deltaMs);
    this.setState({ lyricsOffsetMs: nextOffset });
  }

  updateLyricsPrefs(patch: Partial<LyricsDisplayPrefs>): void {
    const next = { ...this.state.lyricsPrefs, ...patch };
    writeStoredLyricsPrefs(browserStorageHost, next);
    this.setState({
      lyricsPrefs: next,
    });
  }

  private armSleepTimeout(delayMs: number): void {
    if (this.sleepTimeout !== null) {
      clearTimeout(this.sleepTimeout);
      this.sleepTimeout = null;
    }
    this.sleepTimeout = setTimeout(
      () => {
        this.fireCountdownSleepTimer();
      },
      Math.max(0, delayMs),
    );
  }

  private fireCountdownSleepTimer(): void {
    this.clearSleepTimer();
    const wasPlaying = this.state.audio.isPlaying || this.state.audio.isLoading;
    this.engine.pause();
    if (wasPlaying && this.state.queueIndex >= 0) {
      this.syncQueueToServer(this.state.queueIndex, false);
    }
    this.setState({ statusMessage: "Sleep timer paused playback." });
  }

  private checkSleepTimerExpiry(): boolean {
    if (this.state.sleepTimerMode !== "countdown" || this.state.sleepDeadlineMs === null) {
      return false;
    }
    if (Date.now() >= this.state.sleepDeadlineMs) {
      this.fireCountdownSleepTimer();
      return true;
    }
    return false;
  }

  private restoreSleepTimer(): void {
    const persisted = readPersistedSleepTimer();
    if (!persisted) return;
    if (persisted.mode === "end-of-track") {
      this.engine.invalidateLookahead();
      this.setState({
        sleepTimerMode: "end-of-track",
        sleepTimerMinutes: null,
        sleepDeadlineMs: null,
      });
      return;
    }
    if (persisted.mode === "countdown" && persisted.deadlineMs !== null) {
      const remainingMs = persisted.deadlineMs - Date.now();
      if (remainingMs <= 0) {
        this.clearSleepTimer();
        return;
      }
      const minutes = persisted.minutes ?? Math.max(1, Math.ceil(remainingMs / 60_000));
      this.setState({
        sleepTimerMode: "countdown",
        sleepTimerMinutes: minutes,
        sleepDeadlineMs: persisted.deadlineMs,
      });
      this.armSleepTimeout(remainingMs);
    }
  }

  private resetSleepTimerState(): void {
    if (this.sleepTimeout !== null) {
      clearTimeout(this.sleepTimeout);
      this.sleepTimeout = null;
    }
    writePersistedSleepTimer(null);
    this.setState({
      sleepTimerMode: "off",
      sleepTimerMinutes: null,
      sleepDeadlineMs: null,
    });
  }

  clearSleepTimer(): void {
    this.resetSleepTimerState();
    if (this.state.currentTrack !== null) {
      this.engine.reconcileTracks(this.state.currentTrack, this.getNextUpcomingTrack());
    }
  }

  setSleepTimer(setting: number | "end-of-track" | null): void {
    this.resetSleepTimerState();
    if (setting === null) {
      if (this.state.currentTrack !== null) {
        this.engine.reconcileTracks(this.state.currentTrack, this.getNextUpcomingTrack());
      }
      return;
    }
    if (setting === "end-of-track") {
      writePersistedSleepTimer({ mode: "end-of-track", minutes: null, deadlineMs: null });
      this.setState({
        sleepTimerMode: "end-of-track",
        sleepTimerMinutes: null,
        sleepDeadlineMs: null,
      });
      if (this.state.currentTrack !== null) {
        this.engine.reconcileTracks(this.state.currentTrack, this.getNextUpcomingTrack());
      }
      return;
    }
    const minutes = Math.max(1, setting);
    const durationMs = minutes * 60_000;
    const deadlineMs = Date.now() + durationMs;
    writePersistedSleepTimer({ mode: "countdown", minutes, deadlineMs });
    this.setState({
      sleepTimerMode: "countdown",
      sleepTimerMinutes: minutes,
      sleepDeadlineMs: deadlineMs,
    });
    if (this.state.currentTrack !== null) {
      this.engine.reconcileTracks(this.state.currentTrack, this.getNextUpcomingTrack());
    }
    this.armSleepTimeout(durationMs);
  }

  dismissStatusMessage(): void {
    this.setState({ statusMessage: null });
  }

  reportStatusMessage(statusMessage: string): void {
    this.setState({ statusMessage });
  }

  private parseMusicMemory(raw: unknown): MusicMemory | null {
    if (
      !Predicate.isObject(raw) ||
      !isNonEmptyString(raw.id) ||
      !isNonEmptyString(raw.userId) ||
      !isNonEmptyString(raw.recognizedTitle) ||
      !isNonEmptyString(raw.recognizedArtist) ||
      !isInt(raw.heardAtMs) ||
      (raw.source !== "listen" && raw.source !== "playback")
    ) {
      return null;
    }
    return {
      id: raw.id as MemoryId,
      userId: raw.userId as MusicMemory["userId"],
      ...(isNonEmptyString(raw.trackId) ? { trackId: raw.trackId as TrackId } : {}),
      recognizedTitle: raw.recognizedTitle,
      recognizedArtist: raw.recognizedArtist,
      heardAtMs: raw.heardAtMs,
      ...(isNonEmptyString(raw.placeLabel) ? { placeLabel: raw.placeLabel } : {}),
      ...(typeof raw.note === "string" && raw.note.length > 0 ? { note: raw.note } : {}),
      source: raw.source,
    };
  }

  ensureMemoriesLoaded(): void {
    const anyUnloaded = [...this.sessions.values()].some((s) => !s.memoriesLoaded);
    if (this.memoriesLoaded && !anyUnloaded) return;
    void this.loadMemories();
  }

  private async loadMemoriesForSession(session: WebRemoteSession): Promise<void> {
    try {
      const rawMemories = await session.api.getMemories();
      const memories: Array<MusicMemory> = [];
      for (const item of rawMemories) {
        const parsed = this.parseMusicMemory(item);
        if (parsed !== null) memories.push(parsed);
      }
      session.memories = memories;
      session.memoriesLoaded = true;
    } catch {
      // Keep previously loaded memories for this session when offline.
    }
  }

  async loadMemories(): Promise<void> {
    const localMemories = await localLibrary.loadLocalMemories().catch(() => []);
    this.localMemories = localMemories;
    if (this.remoteExplicitlyUnlinked) {
      this.memoriesLoaded = true;
      this.recomputeMergedState();
      return;
    }
    await Promise.all([...this.sessions.values()].map((s) => this.loadMemoriesForSession(s)));
    this.memoriesLoaded = true;
    this.recomputeMergedState();
  }

  async saveMemory(input: CreateMusicMemoryInput): Promise<MusicMemory | null> {
    const origin = input.trackId !== undefined ? this.getTrackOrigin(input.trackId) : null;
    const isLocalTarget =
      this.remoteExplicitlyUnlinked ||
      (input.trackId !== undefined && isLocalTrackId(input.trackId)) ||
      (origin !== null && origin.environmentId === LOCAL_ENVIRONMENT_ID) ||
      (this.initialized && this.state.remoteStatus === "unlinked");

    if (isLocalTarget) {
      try {
        const localSaved = await localLibrary.saveLocalMemory(input);
        this.localMemories = [localSaved, ...this.localMemories];
        this.recomputeMergedState({
          statusMessage: `Saved local memory for ${localSaved.recognizedTitle}.`,
        });
        return localSaved;
      } catch {
        this.setState({ statusMessage: "Could not save memory." });
        return null;
      }
    }

    const session =
      (origin !== null ? this.sessions.get(origin.environmentId) : null) ??
      this.getPrimaryRemoteSession();
    if (session === null) {
      this.setState({ statusMessage: "Could not save memory." });
      return null;
    }
    try {
      const payload: CreateMusicMemoryInput =
        origin !== null ? { ...input, trackId: origin.rawTrackId } : input;
      const created = this.parseMusicMemory(await session.api.createMemory(payload));
      if (created === null) {
        this.setState({ statusMessage: "Could not save memory." });
        return null;
      }
      session.memories = [created, ...session.memories.filter((m) => m.id !== created.id)];
      this.recomputeMergedState({
        statusMessage: `Saved memory for ${created.recognizedTitle}.`,
      });
      const scopedMem =
        created.trackId !== undefined
          ? {
              ...created,
              trackId: scopedTrackIdForEnvironment(
                session.id,
                created.trackId,
                this.getPrimaryRemoteEnvId(),
              ),
            }
          : created;
      return scopedMem;
    } catch {
      this.setState({ statusMessage: "Could not save memory." });
      return null;
    }
  }

  async deleteMemory(id: MemoryId): Promise<boolean> {
    if (id.startsWith("local_mem_")) {
      const removed = await localLibrary.deleteLocalMemory(id).catch(() => false);
      if (removed) {
        this.localMemories = this.localMemories.filter((m) => m.id !== id);
        this.recomputeMergedState({ statusMessage: "Memory deleted." });
      }
      return removed;
    }
    const envId = this.memoryEnvironments.get(id) ?? this.getPrimaryRemoteEnvId();
    const session = (envId ? this.sessions.get(envId) : null) ?? this.getPrimaryRemoteSession();
    const api = session?.api ?? webApiClient;
    try {
      await api.deleteMemory(id);
      if (session !== null) {
        session.memories = session.memories.filter((m) => m.id !== id);
      }
      this.recomputeMergedState({ statusMessage: "Memory deleted." });
      return true;
    } catch {
      this.setState({ statusMessage: "Could not delete memory." });
      return false;
    }
  }

  async startSonicRadio(seed: Track): Promise<void> {
    this.setState({ statusMessage: `Tuning sonic radio for ${seed.title}...` });
    const origin = this.getTrackOrigin(seed.id);
    const seedSession = this.sessions.get(origin.environmentId);
    const capableEnvId =
      seedSession !== undefined &&
      seedSession.status === "connected" &&
      seedSession.capabilities.features.sonicRadio
        ? seedSession.id
        : this.getEnvIdForCapability("sonicRadio");
    const targetSession =
      (capableEnvId ? this.sessions.get(capableEnvId) : null) ?? this.getPrimaryRemoteSession();
    if (targetSession === null) {
      const offlineTracks = this.telemetry
        .suggestTracks(this.state.tracks, {
          limit: 24,
          excludeTrackIds: new Set([seed.id]),
          favoriteIds: this.state.favoriteIds,
        })
        .map((s) => s.track);
      if (offlineTracks.length === 0) {
        this.setState({ statusMessage: "No local tracks available for offline radio." });
        return;
      }
      const radioList: ReadonlyArray<Track> = [seed, ...offlineTracks];
      const label = `On-device radio: ${seed.title}`;
      this.setState({
        shuffle: false,
        statusMessage: `On-device ML queued ${offlineTracks.length} songs.`,
      });
      await this.playFromList(radioList, 0, label, false);
      return;
    }
    const seedRawId = targetSession.id === origin.environmentId ? origin.rawTrackId : seed.id;
    const primaryEnvId = this.getPrimaryRemoteEnvId();
    try {
      const response = await targetSession.api.getSimilarTracks(seedRawId, 25);
      const source: SimilarTracksSource = response.source;
      const byId = tracksByIdFor(this.state.tracks);
      const similar: Array<Track> = [];
      const seen = new Set<TrackId>([seed.id]);
      for (const parsed of response.tracks) {
        const scopedId = scopedTrackIdForEnvironment(targetSession.id, parsed.id, primaryEnvId);
        if (seen.has(scopedId)) continue;
        seen.add(scopedId);
        const scopedTrack = scopedId === parsed.id ? parsed : { ...parsed, id: scopedId };
        similar.push(byId.get(scopedId) ?? scopedTrack);
      }
      if (similar.length === 0) {
        this.setState({ statusMessage: "No similar songs found yet." });
        return;
      }

      const reranked = this.telemetry.rerankRadioCandidates(seed, similar, {
        favoriteIds: this.state.favoriteIds,
        favoriteAddedAtMs: this.state.favoriteAddedAtMs,
      });
      const radioList: ReadonlyArray<Track> = [seed, ...reranked];
      const label = `Sonic radio: ${seed.title}`;
      const noun = reranked.length === 1 ? "song" : "songs";
      const statusText =
        source === "audiomuse"
          ? `Sonic radio queued ${reranked.length} ${noun} (ML ranked).`
          : `Queued ${reranked.length} similar ${noun}.`;

      if (this.state.currentTrack?.id === seed.id && this.state.audio.isPlaying) {
        this.unshuffledQueue = null;
        this.setState({
          queue: radioList,
          queueIndex: 0,
          queueSourceLabel: label,
          shuffle: false,
          statusMessage: statusText,
        });
        this.engine.reconcileTracks(seed, radioList[1]);
        this.syncQueueToServer(0, true);
        return;
      }

      this.setState({ shuffle: false, statusMessage: statusText });
      await this.playFromList(radioList, 0, label, false);
    } catch {
      this.setState({ statusMessage: "Sonic radio requires a connection to Grace." });
    }
  }

  private async hydrateLocalLibrary(): Promise<void> {
    const [localTracks, localFavs, localMemories, localHistory] = await Promise.all([
      localLibrary.loadTracks().catch(() => []),
      localLibrary.loadLocalFavorites().catch(() => ({
        trackIds: [] as ReadonlyArray<TrackId>,
        addedAtMs: new Map<TrackId, number>(),
      })),
      localLibrary.loadLocalMemories().catch(() => []),
      localLibrary.loadLocalHistory().catch(() => []),
    ]);

    if (
      localTracks.length === 0 &&
      localFavs.trackIds.length === 0 &&
      localMemories.length === 0 &&
      localHistory.length === 0
    ) {
      return;
    }

    this.localTracks = localTracks;
    this.localFavoriteIds = new Set(localFavs.trackIds);
    this.localFavoriteAddedAtMs = new Map(localFavs.addedAtMs);
    this.localFavoriteOrder = new Set<TrackId>(this.localFavoriteIds);
    this.markFavoritesChanged();
    this.localMemories = localMemories;
    this.localHistoryEntries = localHistory;
    for (const entry of localHistory) {
      if (!this.historyPositions.has(entry.trackId)) {
        this.historyPositions.set(entry.trackId, entry.lastPositionMs);
      }
    }

    this.recomputeMergedState();
  }

  private handleSessionAuthState(
    session: WebRemoteSession,
    authState: "authenticated" | "unlinked" | "auth_error",
  ): void {
    if (!this.sessions.has(session.id)) return;
    const conn = session.isCookieSession ? null : getRemoteConnectionById(session.id);

    if (authState === "authenticated") {
      this.remoteExplicitlyUnlinked = false;
      session.status = "connected";
      session.wsStatus = "live";
      session.error = null;
      if (conn !== null) {
        session.name = conn.name;
        session.serverUrl = conn.serverUrl;
      }
      this.recomputeMergedState();
      return;
    }

    if (authState === "auth_error") {
      session.status = "auth-required";
      session.wsStatus = "offline";
      session.error = `Session expired on ${session.name}. Reconnect in Settings.`;
      this.recomputeMergedState({
        statusMessage: `Session expired for ${session.name}. Reconnect in Settings.`,
      });
      return;
    }

    // Cookie session received 401/unlinked on a public/static visit: settle quietly to local-only.
    if (session.isCookieSession) {
      session.sync.dispose();
      this.sessions.delete(session.id);
      this.remoteExplicitlyUnlinked = true;
      this.recomputeMergedState();
      return;
    }

    session.status = "offline";
    session.wsStatus = "offline";
    this.recomputeMergedState();
  }

  async importLocalFiles(input: FileList | ReadonlyArray<File | LocalFileInput>): Promise<number> {
    this.setState({ statusMessage: "Importing local music..." });
    try {
      const result = await localLibrary.importFiles(input);
      this.localTracks = await localLibrary.loadTracks();
      const count = result.importedTracks.length;
      const summary =
        count > 0
          ? `Added ${count} ${count === 1 ? "song" : "songs"} to local library.`
          : result.updatedLyricsCount > 0
            ? `Added lyrics for ${result.updatedLyricsCount} ${result.updatedLyricsCount === 1 ? "song" : "songs"}.`
            : "No supported audio files found.";
      this.recomputeMergedState({ statusMessage: summary });
      return count;
    } catch (err) {
      this.setState({
        statusMessage: err instanceof Error ? err.message : "Could not import local audio.",
      });
      return 0;
    }
  }

  async pickLocalFolder(): Promise<number> {
    try {
      const files = await pickLocalDirectoryFiles();
      if (files === null) return 0;
      if (files.length === 0) {
        this.setState({ statusMessage: "No audio files found in that folder." });
        return 0;
      }
      return await this.importLocalFiles(files);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return 0;
      }
      this.setState({
        statusMessage: err instanceof Error ? err.message : "Could not open folder.",
      });
      return 0;
    }
  }

  async removeLocalTrack(trackId: TrackId): Promise<void> {
    if (!isLocalTrackId(trackId)) return;
    await localLibrary.removeTrack(trackId);
    const membership = this.captureMergedFavoriteMembership(trackId);
    if (this.localFavoriteIds.delete(trackId)) {
      this.localFavoriteAddedAtMs.delete(trackId);
      this.localFavoriteOrder = orderedSetDelete(this.localFavoriteOrder, trackId);
      this.applyMergedFavoriteMembershipChange(membership);
      this.syncMergedFavoriteTimestamp(trackId);
      this.bumpFavoritesRevisionIncremental();
      await localLibrary.setLocalFavorite(trackId, false).catch(() => undefined);
    }
    this.localTracks = await localLibrary.loadTracks();
    this.recomputeMergedState({ statusMessage: "Removed from local library." });
  }

  probeRemoteServer(rawServerUrl?: string, relay?: RelayConfig): Promise<ServerProbeResult> {
    return probeServer(rawServerUrl, relay);
  }

  async connectWithPairCode(
    rawServerUrl: string | undefined,
    code: string,
    relay?: RelayConfig,
  ): Promise<void> {
    const conn = await exchangePairCode(rawServerUrl, code, undefined, relay);
    this.handleRemoteConnected(conn);
  }

  async connectWithPairingLink(rawLink: string): Promise<void> {
    const parsed = parsePairingLink(rawLink);
    if (parsed === null) {
      throw new Error("Enter a valid Grace pairing link.");
    }
    await this.connectWithPairCode(parsed.serverUrl, parsed.code, parsed.relay);
  }

  applyCompletedPairConnection(connection: RemoteEnvConnection): void {
    this.handleRemoteConnected(connection);
  }

  async connectWithToken(
    rawServerUrl: string | undefined,
    token: string,
    relay?: RelayConfig,
  ): Promise<void> {
    const conn = await connectWithBearerToken(rawServerUrl, token, relay);
    this.handleRemoteConnected(conn);
  }

  private stopPairingPoll(): void {
    this.pairingPollGeneration += 1;
    if (this.pairingPollTimer !== null) {
      clearInterval(this.pairingPollTimer);
      this.pairingPollTimer = null;
    }
  }

  cancelPairingCode(): void {
    this.stopPairingPoll();
    if (this.state.pairingSession !== null) {
      this.setState({ pairingSession: null });
    }
  }

  async connectWithPairingCode(rawServerUrl?: string, relay?: RelayConfig): Promise<void> {
    this.stopPairingPoll();
    const challenge = await requestPairingCode(rawServerUrl, undefined, relay);
    const generation = this.pairingPollGeneration;
    this.setState({ pairingSession: challenge });

    const runPoll = async () => {
      if (this.pairingPollGeneration !== generation) return;
      if (Date.now() >= challenge.expiresAtMs) {
        this.stopPairingPoll();
        this.setState({ pairingSession: null, statusMessage: "Pairing code expired." });
        return;
      }
      try {
        const res = await pollPairingCode(challenge.serverUrl, challenge.secret, challenge.relay);
        if (this.pairingPollGeneration !== generation) return;
        if (res.status === "approved") {
          this.stopPairingPoll();
          this.setState({ pairingSession: null });
          this.handleRemoteConnected(res.connection);
        } else if (res.status === "expired") {
          this.stopPairingPoll();
          this.setState({ pairingSession: null, statusMessage: "Pairing code expired." });
        }
      } catch {
        // Retry on next poll interval.
      }
    };

    this.pairingPollTimer = setInterval(() => {
      void runPoll();
    }, 2_000);
  }

  private handleRemoteConnected(connection: RemoteEnvConnection): void {
    this.stopPairingPoll();
    this.remoteExplicitlyUnlinked = false;

    const cookieSession = this.sessions.get(COOKIE_ENV_ID);
    if (cookieSession !== undefined) {
      cookieSession.sync.dispose();
      this.sessions.delete(COOKIE_ENV_ID);
    }

    const storedConnections = getRemoteConnections();
    const targetId = connection.environmentId ?? "remote_primary";
    const isPrimary =
      storedConnections.length === 0 || storedConnections[0]?.environmentId === targetId;

    const existing = this.sessions.get(targetId);
    let session: WebRemoteSession;
    if (existing !== undefined) {
      existing.isPrimary = isPrimary;
      existing.serverUrl = connection.serverUrl;
      existing.name = connection.name;
      if (connection.relay !== undefined) {
        existing.relay = connection.relay;
      } else {
        delete existing.relay;
      }
      existing.status = "connecting";
      existing.wsStatus = "connecting";
      existing.error = null;
      existing.userSyncCursor = 0;
      if (connection.envCapabilities !== undefined) {
        existing.capabilities = connection.envCapabilities;
        existing.capabilitiesProbed = true;
      }
      if (connection.capabilities !== undefined) {
        existing.remoteCapabilities = connection.capabilities;
      }
      session = existing;
      session.catalog.rebindEnvId(session.id, isPrimary);
      void session.catalog.resetCursor();
    } else {
      session = this.createRemoteSession({
        kind: "bearer",
        connection,
        isPrimary,
      });
      session.userSyncCursor = 0;
      session.catalog.restore();
    }

    // Re-sync isPrimary flag across all sessions cleanly.
    const primaryConnId = storedConnections[0]?.environmentId ?? targetId;
    for (const s of this.sessions.values()) {
      const nextPrimary = s.id === primaryConnId;
      if (s.isPrimary !== nextPrimary) {
        s.isPrimary = nextPrimary;
        s.catalog.rebindEnvId(s.id, nextPrimary);
      }
    }

    this.recomputeMergedState({
      pairingSession: null,
      statusMessage: `Connected to ${connection.name}.`,
    });
    session.sync.resetForEnvironmentChange(true);
    void this.probeSessionCapabilities(session);
    void this.refreshSessionLibrary(session);
    void this.loadMemoriesForSession(session).then(() => this.recomputeMergedState());
  }

  renameEnvironment(envId: EnvironmentId, newName: string): void {
    const trimmed = newName.trim();
    if (!trimmed || envId === LOCAL_ENVIRONMENT_ID) return;
    renameRemoteConnection(envId, trimmed);
    const session = this.sessions.get(envId);
    if (session !== undefined) {
      session.name = trimmed;
      session.capabilities = { ...session.capabilities, name: trimmed };
      this.recomputeMergedState({ statusMessage: `Renamed to ${trimmed}.` });
    }
  }

  removeEnvironment(envId: EnvironmentId): void {
    if (envId === LOCAL_ENVIRONMENT_ID) return;
    const session = this.sessions.get(envId);
    removeRemoteConnection(envId);

    const prevPrimaryId = this.getPrimaryRemoteEnvId();

    if (session !== undefined) {
      const removedName = session.name;
      session.sync.dispose();
      void session.catalog.resetCursor();
      removeStorageKey(syncStateKeyForSession(session.id, session.isPrimary));
      removeStorageKey(pendingFavoritesKeyForSession(session.id, session.isPrimary));
      this.removeSessionFavoritePersistence(session);
      this.sessions.delete(envId);

      // Remove queued/current tracks belonging exclusively to the removed environment.
      const prevQueue = this.state.queue;
      const nextQueue = prevQueue.filter((t) => this.getTrackOrigin(t.id).environmentId !== envId);
      const removedCurrent =
        this.state.currentTrack !== null &&
        this.getTrackOrigin(this.state.currentTrack.id).environmentId === envId;

      if (removedCurrent) {
        this.engine.reset();
        this.remotePosition = 0;
        this.unshuffledQueue = null;
        this.setState({
          queue: nextQueue,
          queueIndex: nextQueue.length > 0 ? 0 : -1,
          currentTrack: nextQueue[0] ?? null,
          lyrics: null,
          lyricsStatus: "idle",
          lyricsOffsetMs: 0,
          shuffle: false,
        });
      } else if (nextQueue.length !== prevQueue.length) {
        const currentId = this.state.currentTrack?.id;
        const nextIndex = currentId ? nextQueue.findIndex((t) => t.id === currentId) : -1;
        this.setState({ queue: nextQueue, queueIndex: nextIndex });
      }

      if (prevPrimaryId === envId) {
        this.queueMembershipRevision = 0;
        this.syncedQueueTrackIds = [];
        this.pendingRemoteQueue = null;
      }

      const remainingConnections = getRemoteConnections();
      const nextPrimaryId =
        remainingConnections[0]?.environmentId ?? this.sessions.keys().next().value ?? null;

      for (const s of this.sessions.values()) {
        const shouldBePrimary = s.id === nextPrimaryId;
        if (s.isPrimary !== shouldBePrimary) {
          s.isPrimary = shouldBePrimary;
          s.catalog.rebindEnvId(s.id, shouldBePrimary);
        }
      }

      // Update any queued tracks from a newly promoted session to match its new unscoped IDs.
      if (
        nextPrimaryId !== null &&
        nextPrimaryId !== prevPrimaryId &&
        this.state.queue.length > 0
      ) {
        const remapTrack = (track: Track): Track => {
          const origin = this.getTrackOrigin(track.id);
          if (origin.environmentId !== nextPrimaryId) return track;
          const nextId = scopedTrackIdForEnvironment(
            nextPrimaryId,
            origin.rawTrackId,
            nextPrimaryId,
          );
          return nextId === track.id ? track : { ...track, id: nextId };
        };
        const remappedQueue = this.state.queue.map(remapTrack);
        const remappedCurrent =
          this.state.currentTrack !== null ? remapTrack(this.state.currentTrack) : null;
        this.unshuffledQueue = this.unshuffledQueue?.map(remapTrack) ?? null;
        this.setState({ queue: remappedQueue, currentTrack: remappedCurrent });
      }

      if (this.sessions.size === 0) {
        this.remoteExplicitlyUnlinked = true;
      }
      if (this.state.environmentFilter === envId) {
        writeEnvironmentFilter(browserStorageHost, "all");
      }

      this.recomputeMergedState({
        stats: this.sessions.size === 0 ? null : this.state.stats,
        statusMessage: `Removed ${removedName}.`,
      });
    }
  }

  disconnectRemote(envId?: EnvironmentId): void {
    if (envId !== undefined) {
      this.removeEnvironment(envId);
      return;
    }
    this.stopPairingPoll();
    clearRemoteConnection();
    this.remoteExplicitlyUnlinked = true;
    this.queueMembershipRevision = 0;
    this.syncedQueueTrackIds = [];
    this.pendingRemoteQueue = null;

    for (const session of this.sessions.values()) {
      if (session.pendingFavorites.size > 0) {
        session.pendingFavorites.clear();
        this.markFavoritesChanged();
      }
      this.persistSessionPendingFavorites(session);
      session.sync.dispose();
      void session.catalog.resetCursor();
      removeStorageKey(syncStateKeyForSession(session.id, session.isPrimary));
      removeStorageKey(pendingFavoritesKeyForSession(session.id, session.isPrimary));
      this.removeSessionFavoritePersistence(session);
    }
    this.sessions.clear();
    this.onDemandEnvByTrackId.clear();

    const prevFilter = this.state.environmentFilter;
    if (prevFilter !== "all" && prevFilter !== LOCAL_ENVIRONMENT_ID) {
      writeEnvironmentFilter(browserStorageHost, "all");
    }

    this.recomputeMergedState({
      stats: null,
      pairingSession: null,
      remoteStatus: "unlinked",
      remoteName: null,
      remoteServerUrl: "",
      remoteCapabilities: LOCAL_ONLY_CAPABILITIES,
      wsStatus: "offline",
      environmentFilter: prevFilter === LOCAL_ENVIRONMENT_ID ? LOCAL_ENVIRONMENT_ID : "all",
      statusMessage: "Disconnected from remote server.",
    });
  }
}

export const gracePlayerStore = new GracePlayerStore();

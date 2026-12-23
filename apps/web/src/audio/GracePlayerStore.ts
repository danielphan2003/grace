// @effect-diagnostics globalFetch:off globalTimers:off globalDate:off -- browser external store coordinating Web Audio, OPFS, WebSocket sync, real queue, favorites, and sleep timer.
import { audioRevisionOf, Catalog, isInt, isNonEmptyString, isRecord } from "./Catalog.ts";
import { PlaybackClock } from "./PlaybackClock.ts";
import { LiveSync, parsePlaybackQueueState } from "./LiveSync.ts";
import {
  clampLyricsOffsetMs,
  foldSearchText,
  IDLE_OFFLINE_PROGRESS,
  isOnDemandTrackId,
  OFFLINE_POLICIES,
  readStoredFavoriteTimestamps,
  readStoredLyricsPrefs,
  readStoredShuffleConfig,
  shuffleTracksWithConfig,
  writeStoredFavoriteTimestamps,
  writeStoredLyricsPrefs,
  writeStoredShuffleConfig,
  type LyricsDisplayPrefs,
  type OfflinePolicy,
  type OfflineProgress,
  type OnDemandCatalogSong,
  type OnDemandEntry,
  type OnDemandUpgradeJobResponse,
  type OnDemandYoutubeCandidate,
} from "@grace/client-runtime";
import {
  browserStorageHost,
  fetchWithRemoteAuth,
  resolveCoverArtSrc,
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
  getRemoteConnection,
  hasRemoteConnection,
  LOCAL_ONLY_CAPABILITIES,
  pollPairingCode,
  probeServer,
  requestPairingCode,
  resolveRemoteApiUrl,
  type RemoteEnvCapabilities,
  type RemoteEnvConnection,
  type ServerProbeResult,
} from "./webAuth.ts";

export {
  OFFLINE_POLICIES,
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
  CreateMusicMemoryInput,
  LibraryStats,
  ListeningHistoryEntry,
  LyricsDocument,
  MemoryId,
  MusicMemory,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  ScanSummary,
  SimilarTracksSource,
  Track,
  TrackId,
} from "@grace/contracts";
import {
  createPlaybackState,
  reducePlayback,
  type PlaybackCommand,
  type DomainRepeatMode,
  type ShuffleConfig,
  WEB_TRANSIENT_CACHE_DEFAULT_BYTES,
} from "@grace/domain";

import { getNetworkProfile, OpfsAudioCache } from "./OpfsCache.ts";
import { type AudioEngineSnapshot, type ReplayGainMode, WebAudioEngine } from "./WebAudioEngine.ts";

type SleepTimerMode = "off" | "end-of-track" | "countdown";

const SLEEP_TIMER_STORAGE_KEY = "grace.sleepTimer.v1";
const CELLULAR_LOSSLESS_STORAGE_KEY = "grace.cellularLossless.v1";
const OFFLINE_POLICY_STORAGE_KEY = "grace.offlinePolicy.v1";
const POLICY_PINS_STORAGE_KEY = "grace.policyPins.v1";
const SYNC_STATE_STORAGE_KEY = "grace.syncState.v1";
const PENDING_FAVORITES_STORAGE_KEY = "grace.pendingFavorites.v1";
const PENDING_REPINS_STORAGE_KEY = "grace.pendingRepins.v1";

interface PendingFavoriteMutation {
  readonly favorited: boolean;
  readonly updatedAtMs: number;
}

const readPersistedPendingFavorites = (): Map<TrackId, PendingFavoriteMutation> => {
  const map = new Map<TrackId, PendingFavoriteMutation>();
  try {
    if (typeof localStorage === "undefined") return map;
    const raw = localStorage.getItem(PENDING_FAVORITES_STORAGE_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return map;
    for (const [trackId, value] of Object.entries(parsed)) {
      if (
        isNonEmptyString(trackId) &&
        isRecord(value) &&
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
): void => {
  try {
    if (typeof localStorage === "undefined") return;
    if (pending.size === 0) {
      localStorage.removeItem(PENDING_FAVORITES_STORAGE_KEY);
    } else {
      localStorage.setItem(
        PENDING_FAVORITES_STORAGE_KEY,
        JSON.stringify(Object.fromEntries(pending)),
      );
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

const writePersistedPolicyPins = (pins: ReadonlySet<TrackId>): void => {
  try {
    if (typeof localStorage === "undefined") return;
    if (pins.size === 0) localStorage.removeItem(POLICY_PINS_STORAGE_KEY);
    else localStorage.setItem(POLICY_PINS_STORAGE_KEY, JSON.stringify([...pins]));
  } catch {
    // Storage can be disabled in private browsing.
  }
};

export const computeDesiredPolicyPins = (
  policy: OfflinePolicy,
  tracks: ReadonlyArray<Track>,
  favoriteIds: ReadonlySet<TrackId>,
  recentTrackIds: ReadonlyArray<TrackId>,
  recentLimit = 25,
): Set<TrackId> => {
  if (policy === "custom") return new Set();
  const valid = new Set(tracks.filter((t) => !isLocalTrackId(t.id)).map((t) => t.id));
  const desired = new Set<TrackId>();
  if (policy === "favorites" || policy === "favorites_recent") {
    for (const id of favoriteIds) {
      if (valid.has(id)) desired.add(id);
    }
  }
  if (policy === "recent" || policy === "favorites_recent") {
    let added = 0;
    for (const id of recentTrackIds) {
      if (added >= recentLimit) break;
      if (valid.has(id)) {
        desired.add(id);
        added += 1;
      }
    }
  }
  return desired;
};

interface PersistedSyncState {
  readonly cursor: number;
  readonly favoriteIds: ReadonlyArray<TrackId>;
  readonly recentHistory: ReadonlyArray<{
    readonly trackId: TrackId;
    readonly lastPositionMs: number;
  }>;
}

const readPersistedSyncState = (): PersistedSyncState | null => {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(SYNC_STATE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (
      !isRecord(parsed) ||
      typeof parsed.cursor !== "number" ||
      !Number.isInteger(parsed.cursor) ||
      parsed.cursor < 0 ||
      !Array.isArray(parsed.favoriteIds) ||
      !parsed.favoriteIds.every(isNonEmptyString) ||
      !Array.isArray(parsed.recentHistory)
    ) {
      return null;
    }
    const recentHistory: Array<{ trackId: TrackId; lastPositionMs: number }> = [];
    for (const item of parsed.recentHistory) {
      if (
        isRecord(item) &&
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
      favoriteIds: parsed.favoriteIds as unknown as ReadonlyArray<TrackId>,
      recentHistory,
    };
  } catch {
    return null;
  }
};

const writePersistedSyncState = (value: PersistedSyncState): void => {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(SYNC_STATE_STORAGE_KEY, JSON.stringify(value));
  } catch {
    // Storage can be disabled in private browsing.
  }
};

const buildSearchIndex = (tracks: ReadonlyArray<Track>): ReadonlyMap<TrackId, string> => {
  const index = new Map<TrackId, string>();
  for (const track of tracks) {
    index.set(track.id, foldSearchText(`${track.title} ${track.album} ${track.artist}`));
  }
  return index;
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
  readonly shuffleConfig: ShuffleConfig;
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
  readonly pairingSession: {
    readonly serverUrl: string;
    readonly code: string;
    readonly secret: string;
    readonly expiresAtMs: number;
  } | null;
}

export class GracePlayerStore {
  private readonly listeners = new Set<() => void>();
  private readonly cache = new OpfsAudioCache(WEB_TRANSIENT_CACHE_DEFAULT_BYTES);
  private readonly engine: WebAudioEngine;
  private readonly upgradePolls = new Map<string, number>();
  private readonly lyricsCache = new Map<
    TrackId,
    { readonly updatedAtMs: number; readonly doc: LyricsDocument | null }
  >();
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
  private readonly sync = new LiveSync({
    status: (wsStatus) => this.setState({ wsStatus }),
    onAuthState: (authState) => this.handleSyncAuthState(authState),
    isPlaying: () => this.state.audio.isPlaying,
    getCursor: async () => {
      await this.catalog.ready();
      return Math.min(this.catalog.getCursor(), this.userSyncCursor);
    },
    onCursor: async (cursor) => {
      this.userSyncCursor = cursor === 0 ? 0 : Math.max(this.userSyncCursor, cursor);
      this.persistSyncState();
      if (cursor === 0) {
        await this.catalog.resetCursor();
      } else {
        await this.catalog.advanceCursor(this.userSyncCursor);
      }
    },
    library: () => this.refreshLibrary(),
    libraryDelta: (upserted, removedIds, cursor) =>
      this.catalog.applyDelta(upserted, removedIds, cursor),
    flushLibrary: () => this.catalog.flushPersist(),
    favorites: (trackIds, favoritedAtMs) => this.applyFavorites(trackIds, favoritedAtMs),
    hasPendingFavorites: () => this.pendingFavorites.size > 0,
    replayPendingFavorites: () => this.replayPendingFavorites(),
    historyEntry: (entry) => this.applyHistoryEntry(entry),
    historyEntries: (entries) => this.applyHistoryEntries(entries),
    replaceHistory: (entries) => this.applyHistorySnapshot(entries),
    queue: (queue, force) => this.applyRemoteQueue(queue, undefined, force),
    queueState: (patch) => this.applyRemoteQueueStatePatch(patch),
  });
  private sleepTimeout: ReturnType<typeof setTimeout> | null = null;
  private statusMessageTimer: ReturnType<typeof setTimeout> | null = null;
  private unshuffledQueue: ReadonlyArray<Track> | null = null;
  private pendingRemoteQueue: PlaybackQueueState | null = null;
  private pendingFavorites = new Map<TrackId, PendingFavoriteMutation>();
  private readonly favoriteSeqByTrack = new Map<TrackId, number>();
  private readonly favoriteQueueByTrack = new Map<TrackId, Promise<void>>();
  private pendingRepinIds = readPersistedPendingRepins();
  private replayFavoritesInFlight: Promise<boolean> | null = null;
  private queueSyncInFlight: Promise<void> | null = null;
  private pendingQueueSyncRevision = 0;
  private revisionReconcileChain: Promise<void> = Promise.resolve();
  private remotePosition = 0;
  private shuffleSalt = 17;
  private userSyncCursor = 0;
  private queueMembershipRevision = 0;
  private syncedQueueTrackIds: ReadonlyArray<TrackId> = [];
  private lyricsVisible = false;
  private memoriesLoaded = false;
  private initialized = false;
  private remoteExplicitlyUnlinked = false;
  private localTracks: ReadonlyArray<Track> = [];
  private remoteTracks: ReadonlyArray<Track> = [];
  private remoteFavoriteIds = new Set<TrackId>();
  private remoteFavoriteAddedAtMs = new Map<TrackId, number>();
  private localFavoriteIds = new Set<TrackId>();
  private localFavoriteAddedAtMs = new Map<TrackId, number>();
  private localMemories: ReadonlyArray<MusicMemory> = [];
  private remoteMemories: ReadonlyArray<MusicMemory> = [];
  private localHistoryEntries: ReadonlyArray<ListeningHistoryEntry> = [];
  private remoteHistoryEntries: ReadonlyArray<ListeningHistoryEntry> = [];
  private pairingPollTimer: ReturnType<typeof setInterval> | null = null;
  private pairingPollGeneration = 0;
  private state: GracePlayerState;
  constructor() {
    this.engine = new WebAudioEngine(
      this.cache,
      (audio) => this.updateAudioSnapshot(audio),
      () => this.handleTrackEnded(),
      (track) => this.resolveStreamUrl(track),
      (track) => this.resolveLookaheadUrl(track),
      () => {
        if (getNetworkProfile() === "cellular" && !this.state.cellularLossless) {
          this.setState({
            statusMessage: "Opus transcode unavailable; streaming lossless",
          });
        }
      },
      {
        readLocalAudio: (track) => localLibrary.readAudioBlob(track.id),
        resolveCoverUrl: (track) => resolveCoverArtSrc(track.coverHash, 512),
      },
    );

    const persistedSync = readPersistedSyncState();
    this.pendingFavorites = readPersistedPendingFavorites();
    if (persistedSync !== null) {
      this.userSyncCursor = persistedSync.cursor;
      this.historyPositions = new Map(
        persistedSync.recentHistory.map((item) => [item.trackId, item.lastPositionMs]),
      );
      this.remoteFavoriteIds = new Set(persistedSync.favoriteIds);
    }

    const initialRemoteConn = getRemoteConnection();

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
      favoriteIds: this.overlayPendingFavorites(persistedSync?.favoriteIds ?? []),
      favoriteAddedAtMs: readStoredFavoriteTimestamps(browserStorageHost),
      recentTrackIds: persistedSync?.recentHistory.map((item) => item.trackId) ?? [],
      memories: [],
      lyrics: null,
      lyricsStatus: "idle",
      lyricsOffsetMs: 0,
      lyricsPrefs: readStoredLyricsPrefs(browserStorageHost),
      audio: this.engine.getSnapshot(),
      shuffle: false,
      shuffleConfig: readStoredShuffleConfig(browserStorageHost),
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
      wsStatus: initialRemoteConn !== null ? "connecting" : "offline",
      queueRevision: 0,
      statusMessage: null,
      cellularLossless: readPersistedCellularLossless(),
      offlinePolicy: readPersistedOfflinePolicy(),
      offlineProgress: IDLE_OFFLINE_PROGRESS,
      searchIndex: new Map<TrackId, string>(),
      localTrackCount: 0,
      remoteStatus: initialRemoteConn !== null ? "connecting" : "unlinked",
      remoteName: initialRemoteConn?.name ?? null,
      remoteServerUrl: initialRemoteConn?.serverUrl ?? "",
      remoteCapabilities: initialRemoteConn?.capabilities ?? LOCAL_ONLY_CAPABILITIES,
      pairingSession: null,
    };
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

  resolveStreamUrl(track: Track): string {
    this.cache.rememberTrackRevision(track.id, audioRevisionOf(track));
    if (track.id.startsWith("od_")) {
      const videoId = this.state.onDemand[track.id]?.youtubeVideoId;
      if (videoId) {
        return `/api/discovery/youtube/${encodeURIComponent(videoId)}/stream`;
      }
      return `/api/tracks/${encodeURIComponent(track.id)}/stream`;
    }
    if (track.id.startsWith("yt_")) {
      return `/api/discovery/youtube/${encodeURIComponent(track.id.slice(3))}/stream`;
    }
    const base = `/api/tracks/${encodeURIComponent(track.id)}/stream`;
    if (
      getNetworkProfile() === "cellular" &&
      !this.state.cellularLossless &&
      !this.state.pinned.has(track.id) &&
      !this.cache.isCached(track.id)
    ) {
      return `${base}?format=opus&bitrate=160`;
    }
    return base;
  }

  resolveLookaheadUrl(track: Track): string {
    return this.resolveStreamUrl(track);
  }

  private readonly policyManagedPinIds = readPersistedPolicyPins();
  private policyReconcileEpoch = 0;
  private policyReconcileChain: Promise<void> = Promise.resolve();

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
    const job = this.policyReconcileChain.then(() => this.reconcileOfflinePolicyBody(epoch));
    this.policyReconcileChain = job.catch(() => undefined);
    return job;
  }

  private async reconcileOfflinePolicyBody(epoch: number): Promise<void> {
    const policy = this.state.offlinePolicy;
    if (policy === "custom" || epoch !== this.policyReconcileEpoch) return;
    const byId = new Map(this.state.tracks.map((t) => [t.id, t]));
    const desired = computeDesiredPolicyPins(
      policy,
      this.state.tracks,
      this.state.favoriteIds,
      this.state.recentTrackIds,
    );

    let managedChanged = false;
    for (const id of this.policyManagedPinIds) {
      if (epoch !== this.policyReconcileEpoch) return;
      if (!desired.has(id)) {
        this.policyManagedPinIds.delete(id);
        managedChanged = true;
        if (this.state.pinned.has(id)) {
          const track = byId.get(id);
          if (track) {
            await this.cache.setPinned(track, false).catch(() => undefined);
            const nextPinned = new Set(this.state.pinned);
            nextPinned.delete(id);
            this.setState({ pinned: nextPinned });
          }
        }
      }
    }
    if (managedChanged) writePersistedPolicyPins(this.policyManagedPinIds);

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
    for (const track of pending) {
      if (epoch !== this.policyReconcileEpoch || this.state.offlinePolicy !== policy) return;
      if (this.state.pinned.has(track.id) || this.state.pinning.has(track.id)) continue;
      this.setState({
        pinning: new Set(this.state.pinning).add(track.id),
        offlineProgress: {
          active: true,
          completed,
          total,
          currentTitle: track.title,
          failed,
        },
      });
      try {
        await this.cache.setPinned(track, true);
        const nextPinned = new Set(this.state.pinned);
        nextPinned.add(track.id);
        this.policyManagedPinIds.add(track.id);
        writePersistedPolicyPins(this.policyManagedPinIds);
        completed += 1;
        this.setState({
          pinned: nextPinned,
          offlineProgress: {
            active: completed + failed < total,
            completed,
            total,
            currentTitle: track.title,
            failed,
          },
        });
      } catch {
        failed += 1;
        this.setState({
          offlineProgress: {
            active: false,
            completed,
            total,
            currentTitle: track.title,
            failed,
          },
        });
        break;
      } finally {
        const nextPinning = new Set(this.state.pinning);
        nextPinning.delete(track.id);
        this.setState({ pinning: nextPinning });
      }
    }
    if (epoch === this.policyReconcileEpoch && this.state.offlinePolicy === policy) {
      this.setState({
        offlineProgress: { active: false, completed, total, currentTitle: "", failed },
      });
    }
  }

  clearError(): void {
    this.engine.clearError();
    this.setState({ statusMessage: null });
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
      onPrev: () => this.playPrevious(),
      onNext: () => this.advanceNext(),
      onSeek: (ms) => this.seekTo(ms),
    });
    this.restoreSleepTimer();
    void this.hydrateLocalLibrary();
    this.catalog.restore();
    void this.hydrateCache();
    this.sync.reconcile();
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
      this.sync.reconcile();
      if (this.lyricsVisible && this.isAppVisible() && this.state.lyricsStatus === "idle") {
        this.ensureLyricsLoaded();
      }
      if (this.pendingFavorites.size > 0) {
        void this.replayPendingFavorites();
      }
      if (this.pendingRepinIds.size > 0) {
        void this.processPendingRepins();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
          void this.catalog.flushPersist();
        }
        handleWakeup();
      });
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleWakeup);
      window.addEventListener("pageshow", handleWakeup);
      window.addEventListener("pagehide", () => {
        void this.catalog.flushPersist();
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
    let pendingChanged = false;
    for (const trackId of Array.from(this.pendingRepinIds)) {
      const track = trackById.get(trackId);
      if (track === undefined || this.state.pinned.has(trackId)) {
        this.pendingRepinIds.delete(trackId);
        pendingChanged = true;
        continue;
      }
      const stillOnline = typeof navigator === "undefined" || navigator.onLine !== false;
      if (!stillOnline || this.isMeteredOrSaveData()) break;

      this.setState({ pinning: new Set(this.state.pinning).add(track.id) });
      try {
        await this.cache.setPinned(track, true);
        this.reconciledPinSignatures.delete(track.id);
        this.pendingRepinIds.delete(track.id);
        pendingChanged = true;
        const pinnedAfterRepin = new Set(this.state.pinned);
        pinnedAfterRepin.add(track.id);
        this.setState({ pinned: pinnedAfterRepin });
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
        const pinning = new Set(this.state.pinning);
        pinning.delete(track.id);
        this.setState({ pinning });
      }
    }
    if (pendingChanged) {
      writePersistedPendingRepins(this.pendingRepinIds);
    }
  }

  private readonly reconciledPinSignatures = new Map<TrackId, string>();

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
        await this.cache.refreshPinnedMetadata(track);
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
      for (const track of stalePinnedTracks) {
        this.lyricsCache.delete(track.id);
        this.reconciledPinSignatures.delete(track.id);
        await this.cache.setPinned(track, false);
        const pinnedAfterEvict = new Set(this.state.pinned);
        pinnedAfterEvict.delete(track.id);
        this.setState({ pinned: pinnedAfterEvict });
        this.pendingRepinIds.add(track.id);
      }
      writePersistedPendingRepins(this.pendingRepinIds);
    }

    const staleAudioIds = new Set(stalePinnedTracks.map((track) => track.id));
    const deferredMetaIds = online ? null : new Set(staleMetaTracks.map((track) => track.id));
    for (const track of changedPinnedTracks) {
      if (staleAudioIds.has(track.id) || deferredMetaIds?.has(track.id)) continue;
      this.reconciledPinSignatures.set(track.id, this.pinRevisionSignature(track, online));
    }

    await this.processPendingRepinsBody(tracks);
  }

  async togglePin(track: Track) {
    if (this.state.pinning.has(track.id)) return;
    if (this.pendingRepinIds.delete(track.id)) {
      writePersistedPendingRepins(this.pendingRepinIds);
    }
    const remove = this.state.pinned.has(track.id);
    this.setState({ pinning: new Set(this.state.pinning).add(track.id) });
    try {
      await this.cache.setPinned(track, !remove);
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
      if (
        !remove &&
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

    const trackById = new Map(libraryTracks.map((track) => [track.id, track]));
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
    if (this.queueSyncInFlight !== null) {
      this.pendingQueueSyncRevision = Math.max(this.pendingQueueSyncRevision, minRevision);
      return this.queueSyncInFlight;
    }
    this.pendingQueueSyncRevision = minRevision;
    const run = (async () => {
      try {
        while (true) {
          const targetRev = this.pendingQueueSyncRevision;
          const res = await fetchWithRemoteAuth("/api/queue");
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
    if (
      this.remoteExplicitlyUnlinked ||
      this.state.queue.some((track) => isOnDemandTrackId(track.id) || isLocalTrackId(track.id))
    ) {
      return;
    }
    const positionMs = this.engine.getPositionMs();
    if (this.isQueueMembershipSynced()) {
      this.sync.publish({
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
    this.sync.publish({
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
      this.checkSleepTimerExpiry();
    }
    this.clock.refresh();
  }

  private historyPositions = new Map<TrackId, number>();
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
  private persistSyncState(): void {
    writePersistedSyncState({
      cursor: this.userSyncCursor,
      favoriteIds: [...this.remoteFavoriteIds].filter((id) => !isLocalTrackId(id)),
      recentHistory: this.remoteHistoryEntries.map((entry) => ({
        trackId: entry.trackId,
        lastPositionMs: this.historyPositions.get(entry.trackId) ?? entry.lastPositionMs,
      })),
    });
  }

  private recomputeRecentTrackIds(): ReadonlyArray<TrackId> {
    const combined = [...this.localHistoryEntries, ...this.remoteHistoryEntries].sort(
      (a, b) => b.lastPlayedAtMs - a.lastPlayedAtMs,
    );
    const seen = new Set<TrackId>();
    const recent: Array<TrackId> = [];
    for (const entry of combined) {
      if (!seen.has(entry.trackId)) {
        seen.add(entry.trackId);
        recent.push(entry.trackId);
        if (recent.length >= 24) break;
      }
    }
    return recent;
  }

  private applyHistorySnapshot(entries: ReadonlyArray<ListeningHistoryEntry>): void {
    this.remoteHistoryEntries = entries.slice(0, 24);
    for (const entry of this.remoteHistoryEntries) {
      this.historyPositions.set(entry.trackId, entry.lastPositionMs);
    }
    for (const entry of this.localHistoryEntries) {
      this.historyPositions.set(entry.trackId, entry.lastPositionMs);
    }
    this.setState({ recentTrackIds: this.recomputeRecentTrackIds() });
    this.persistSyncState();
  }

  private applyHistoryEntry(entry: ListeningHistoryEntry): void {
    this.applyHistoryEntries([entry]);
  }

  private applyHistoryEntries(entries: ReadonlyArray<ListeningHistoryEntry>): void {
    if (entries.length === 0) return;
    const remoteById = new Map<TrackId, ListeningHistoryEntry>();
    for (const entry of entries) {
      this.historyPositions.set(entry.trackId, entry.lastPositionMs);
      remoteById.set(entry.trackId, entry);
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
    for (const entry of this.remoteHistoryEntries) {
      if (mergedRemote.length >= 24) break;
      if (!seen.has(entry.trackId)) {
        seen.add(entry.trackId);
        mergedRemote.push(entry);
      }
    }
    this.remoteHistoryEntries = mergedRemote;
    this.setState({ recentTrackIds: this.recomputeRecentTrackIds() });
    this.persistSyncState();
  }

  private recomputeMergedFavorites(
    remoteIdsInput?: ReadonlySet<TrackId>,
    remoteAddedInput?: ReadonlyMap<TrackId, number>,
  ): {
    readonly favoriteIds: Set<TrackId>;
    readonly favoriteAddedAtMs: Map<TrackId, number>;
  } {
    const remoteIds = remoteIdsInput ?? this.remoteFavoriteIds;
    const overlaidRemote = this.overlayPendingFavorites(remoteIds);
    const favoriteIds = new Set<TrackId>(this.localFavoriteIds);
    for (const id of overlaidRemote) {
      if (!isLocalTrackId(id)) favoriteIds.add(id);
    }

    const addedSource = remoteAddedInput ?? this.remoteFavoriteAddedAtMs;
    const favoriteAddedAtMs = new Map<TrackId, number>();
    for (const [id, ts] of this.localFavoriteAddedAtMs) {
      if (favoriteIds.has(id)) favoriteAddedAtMs.set(id, ts);
    }
    for (const [id, ts] of addedSource) {
      if (favoriteIds.has(id) && !isLocalTrackId(id)) favoriteAddedAtMs.set(id, ts);
    }
    for (const [id, mutation] of this.pendingFavorites) {
      if (mutation.favorited && favoriteIds.has(id) && !favoriteAddedAtMs.has(id)) {
        favoriteAddedAtMs.set(id, mutation.updatedAtMs);
      }
    }
    return { favoriteIds, favoriteAddedAtMs };
  }

  private applyFavorites(
    trackIds: ReadonlyArray<TrackId>,
    favoritedAtMs?: Readonly<Record<string, number>>,
  ): void {
    this.remoteFavoriteIds = new Set(trackIds.filter((id) => !isLocalTrackId(id)));
    if (favoritedAtMs !== undefined) {
      const entries = Object.entries(favoritedAtMs);
      if (entries.length > 0) {
        const nextRemoteTimestamps = new Map<TrackId, number>();
        for (const [id, ts] of entries) {
          const trackId = id as TrackId;
          if (!isLocalTrackId(trackId) && Number.isFinite(ts) && ts > 0) {
            nextRemoteTimestamps.set(trackId, Math.round(ts));
          }
        }
        this.remoteFavoriteAddedAtMs = nextRemoteTimestamps;
      }
    } else {
      for (const [id, ts] of this.state.favoriteAddedAtMs) {
        if (!isLocalTrackId(id) && !this.remoteFavoriteAddedAtMs.has(id)) {
          this.remoteFavoriteAddedAtMs.set(id, ts);
        }
      }
    }
    const { favoriteIds, favoriteAddedAtMs } = this.recomputeMergedFavorites();
    writeStoredFavoriteTimestamps(browserStorageHost, favoriteAddedAtMs);
    this.setState({ favoriteIds, favoriteAddedAtMs });
    this.persistSyncState();
  }

  private overlayPendingFavorites(serverIds: Iterable<TrackId>): Set<TrackId> {
    const added = [...this.pendingFavorites.entries()]
      .filter(([trackId, mutation]) => mutation.favorited && !isLocalTrackId(trackId))
      .sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs)
      .map(([trackId]) => trackId);
    const removed = new Set<TrackId>();
    for (const [trackId, mutation] of this.pendingFavorites) {
      if (!mutation.favorited) removed.add(trackId);
    }
    const merged = new Set<TrackId>(added);
    for (const id of serverIds) {
      if (!removed.has(id)) merged.add(id);
    }
    return merged;
  }

  private persistPendingFavorites(): void {
    writePersistedPendingFavorites(this.pendingFavorites);
  }

  private enqueueFavoriteMutation(trackId: TrackId, task: () => Promise<void>): Promise<void> {
    const prev = this.favoriteQueueByTrack.get(trackId) ?? Promise.resolve();
    const run = prev.then(task);
    const tail = run
      .catch(() => undefined)
      .finally(() => {
        if (this.favoriteQueueByTrack.get(trackId) === tail) {
          this.favoriteQueueByTrack.delete(trackId);
        }
      });
    this.favoriteQueueByTrack.set(trackId, tail);
    return run;
  }

  private applyFavoritesSnapshot(
    serverIds: ReadonlyArray<TrackId>,
    seqSnapshot: ReadonlyMap<TrackId, number>,
    favoritedAtMs?: Readonly<Record<string, number>>,
  ): void {
    const merged = new Set<TrackId>(serverIds);
    for (const [trackId, seq] of this.favoriteSeqByTrack) {
      if (seqSnapshot.get(trackId) !== seq) {
        if (this.state.favoriteIds.has(trackId)) merged.add(trackId);
        else merged.delete(trackId);
      }
    }
    this.applyFavorites([...merged], favoritedAtMs);
  }

  async replayPendingFavorites(): Promise<boolean> {
    if (this.replayFavoritesInFlight !== null) {
      return this.replayFavoritesInFlight;
    }
    if (
      this.pendingFavorites.size === 0 ||
      (typeof navigator !== "undefined" && navigator.onLine === false)
    ) {
      return false;
    }
    const run = (async () => {
      let replayedAny = false;
      let appliedServerList = false;
      const entries = [...this.pendingFavorites.entries()].sort(
        (a, b) => a[1].updatedAtMs - b[1].updatedAtMs,
      );
      for (const [trackId, mutation] of entries) {
        const seq = this.favoriteSeqByTrack.get(trackId) ?? 0;
        let networkFailed = false;
        await this.enqueueFavoriteMutation(trackId, async () => {
          if ((this.favoriteSeqByTrack.get(trackId) ?? 0) !== seq) {
            return;
          }
          const current = this.pendingFavorites.get(trackId);
          if (
            current === undefined ||
            current.updatedAtMs !== mutation.updatedAtMs ||
            current.favorited !== mutation.favorited
          ) {
            return;
          }
          try {
            if (
              isLocalTrackId(trackId) ||
              (isOnDemandTrackId(trackId) && !this.state.tracks.some((t) => t.id === trackId))
            ) {
              this.pendingFavorites.delete(trackId);
              this.persistPendingFavorites();
              return;
            }
            const res = await fetchWithRemoteAuth(
              `/api/tracks/${encodeURIComponent(trackId)}/favorite`,
              {
                method: mutation.favorited ? "PUT" : "DELETE",
              },
            );
            if ((this.favoriteSeqByTrack.get(trackId) ?? 0) !== seq) {
              return;
            }
            if (!res.ok) {
              if (res.status === 400 || res.status === 404) {
                this.pendingFavorites.delete(trackId);
                this.persistPendingFavorites();
              }
              return;
            }
            const latest = this.pendingFavorites.get(trackId);
            if (
              latest !== undefined &&
              latest.updatedAtMs === mutation.updatedAtMs &&
              latest.favorited === mutation.favorited
            ) {
              this.pendingFavorites.delete(trackId);
              this.persistPendingFavorites();
            }
            replayedAny = true;
            try {
              const payload = (await res.json()) as { readonly trackIds?: ReadonlyArray<TrackId> };
              if (
                (this.favoriteSeqByTrack.get(trackId) ?? 0) === seq &&
                Array.isArray(payload.trackIds)
              ) {
                this.applyFavorites(payload.trackIds);
                appliedServerList = true;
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
      if (replayedAny && !appliedServerList) {
        try {
          const seqSnapshot = new Map(this.favoriteSeqByTrack);
          const { trackIds, favoritedAtMs } = await webApiClient.getFavoritesWithTimestamps();
          this.applyFavoritesSnapshot(trackIds, seqSnapshot, favoritedAtMs);
        } catch {
          // Non-fatal while offline.
        }
      }
      return replayedAny;
    })();
    this.replayFavoritesInFlight = run;
    try {
      return await run;
    } finally {
      if (this.replayFavoritesInFlight === run) {
        this.replayFavoritesInFlight = null;
      }
    }
  }

  async refreshHistory(): Promise<void> {
    try {
      const { entries } = await webApiClient.getHistory(24);
      this.historyPositions = new Map(
        entries.map((entry) => [entry.trackId, entry.lastPositionMs]),
      );
      this.setState({ recentTrackIds: entries.map((entry) => entry.trackId) });
      this.persistSyncState();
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
    const nextRecent: Array<TrackId> = [
      trackId,
      ...this.state.recentTrackIds.filter((id) => id !== trackId),
    ].slice(0, 24);
    this.remoteHistoryEntries = [
      { trackId, lastPlayedAtMs: Date.now(), lastPositionMs: pos, playCount: 1 },
      ...this.remoteHistoryEntries.filter((entry) => entry.trackId !== trackId),
    ].slice(0, 24);
    this.setState({ recentTrackIds: nextRecent });
    this.persistSyncState();
    if (!this.remoteExplicitlyUnlinked) {
      void webApiClient.recordPlay(trackId, pos).catch(() => undefined);
    }
  }

  async refreshFavorites(): Promise<void> {
    if (this.remoteExplicitlyUnlinked) return;
    await this.replayPendingFavorites();
    try {
      const seqSnapshot = new Map(this.favoriteSeqByTrack);
      const { trackIds, favoritedAtMs } = await webApiClient.getFavoritesWithTimestamps();
      this.applyFavoritesSnapshot(trackIds, seqSnapshot, favoritedAtMs);
    } catch {
      // Non-fatal while offline.
    }
  }

  async toggleFavorite(trackId: TrackId): Promise<void> {
    if (isLocalTrackId(trackId)) {
      const shouldFavorite = !this.localFavoriteIds.has(trackId);
      const nowMs = Date.now();
      if (shouldFavorite) {
        this.localFavoriteIds.add(trackId);
        this.localFavoriteAddedAtMs.set(trackId, nowMs);
      } else {
        this.localFavoriteIds.delete(trackId);
        this.localFavoriteAddedAtMs.delete(trackId);
      }
      const { favoriteIds, favoriteAddedAtMs } = this.recomputeMergedFavorites();
      this.setState({ favoriteIds, favoriteAddedAtMs });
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
      if (!inLibrary) {
        if (!shouldFavorite) {
          const next = new Set(this.state.favoriteIds);
          next.delete(trackId);
          this.pendingFavorites.delete(trackId);
          this.persistPendingFavorites();
          this.setState({ favoriteIds: next });
          return;
        }
        const next = new Set<TrackId>([trackId, ...this.state.favoriteIds]);
        this.pendingFavorites.delete(trackId);
        this.persistPendingFavorites();
        this.setState({ favoriteIds: next });
        if (entry?.youtubeVideoId !== undefined) {
          try {
            const trackIds = await webApiClient.saveOnDemandTrack({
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
              this.applyFavorites(trackIds);
            }
            void this.refreshLibrary();
          } catch {
            // Keep optimistic favorite until network recovers or upgrade finishes.
          }
        }
        return;
      }
    }
    const shouldFavorite = !this.state.favoriteIds.has(trackId);
    const next = shouldFavorite
      ? new Set<TrackId>([trackId, ...this.state.favoriteIds])
      : new Set<TrackId>(this.state.favoriteIds);
    if (!shouldFavorite) {
      next.delete(trackId);
    }
    if (shouldFavorite) this.remoteFavoriteIds.add(trackId);
    else this.remoteFavoriteIds.delete(trackId);
    const seq = (this.favoriteSeqByTrack.get(trackId) ?? 0) + 1;
    this.favoriteSeqByTrack.set(trackId, seq);
    const updatedAtMs = Date.now();
    this.pendingFavorites.set(trackId, { favorited: shouldFavorite, updatedAtMs });
    this.persistPendingFavorites();
    const nextTimestamps = new Map(this.state.favoriteAddedAtMs);
    if (shouldFavorite) {
      nextTimestamps.set(trackId, updatedAtMs);
      this.remoteFavoriteAddedAtMs.set(trackId, updatedAtMs);
    } else {
      nextTimestamps.delete(trackId);
      this.remoteFavoriteAddedAtMs.delete(trackId);
    }
    writeStoredFavoriteTimestamps(browserStorageHost, nextTimestamps);
    this.setState({ favoriteIds: next, favoriteAddedAtMs: nextTimestamps });
    this.persistSyncState();
    if (this.state.offlinePolicy !== "custom") {
      void this.reconcileOfflinePolicy();
    }

    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return;
    }

    await this.enqueueFavoriteMutation(trackId, async () => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        return;
      }
      try {
        const res = await fetchWithRemoteAuth(
          `/api/tracks/${encodeURIComponent(trackId)}/favorite`,
          {
            method: shouldFavorite ? "PUT" : "DELETE",
          },
        );
        if (this.favoriteSeqByTrack.get(trackId) !== seq) {
          return;
        }
        if (res.ok) {
          this.pendingFavorites.delete(trackId);
          this.persistPendingFavorites();
          try {
            const payload = (await res.json()) as { readonly trackIds?: ReadonlyArray<TrackId> };
            if (this.favoriteSeqByTrack.get(trackId) === seq && payload.trackIds !== undefined) {
              this.applyFavorites(payload.trackIds);
            }
          } catch {
            // Empty 2xx body; optimistic state already matches.
          }
        } else if (res.status === 400 || res.status === 404) {
          this.pendingFavorites.delete(trackId);
          this.persistPendingFavorites();
        }
      } catch {
        // Optimistic state and pending mutation stay intact offline.
      }
    });
  }

  private readonly catalog = new Catalog((tracks, stats) => {
    this.remoteTracks = tracks;
    this.publishMergedTracks(
      stats !== null ? { stats, statusMessage: null } : { statusMessage: null },
    );
    if (this.pendingRemoteQueue && this.state.tracks.length > 0) {
      const pending = this.pendingRemoteQueue;
      this.pendingRemoteQueue = null;
      if (pending.revision >= this.state.queueRevision) {
        this.applyRemoteQueue(pending, this.state.tracks, true);
      }
    }
  });

  private publishMergedTracks(extraPatch: Partial<GracePlayerState> = {}): void {
    const merged = [...this.localTracks, ...this.remoteTracks];
    const searchIndex = buildSearchIndex(merged);
    this.setState({
      tracks: merged,
      localTrackCount: this.localTracks.length,
      searchIndex,
      ...extraPatch,
    });
    this.reconcileQueueWithCatalog(merged);
    void this.reconcileCachedRevisions(merged);
    if (this.state.offlinePolicy !== "custom") {
      void this.reconcileOfflinePolicy();
    }
  }

  private reconcileQueueWithCatalog(tracks: ReadonlyArray<Track>): void {
    const queue = this.state.queue;
    if (queue.length === 0) {
      if (this.unshuffledQueue !== null && this.unshuffledQueue.length > 0) {
        const trackById = new Map(tracks.map((track) => [track.id, track]));
        const nextUnshuffled = this.unshuffledQueue
          .map((track) => trackById.get(track.id))
          .filter((track): track is Track => track !== undefined);
        this.unshuffledQueue = nextUnshuffled.length > 0 ? nextUnshuffled : null;
      }
      return;
    }

    const trackById = new Map(tracks.map((track) => [track.id, track]));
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
  private async refreshLibrary() {
    if (this.remoteExplicitlyUnlinked) return;
    try {
      await this.catalog.refresh();
    } catch {
      if (hasRemoteConnection() || this.state.remoteStatus === "connected") {
        this.setState({ statusMessage: "Server unreachable. Only cached songs can play." });
      }
    }
  }

  async triggerScan(): Promise<void> {
    if (this.state.isScanning) return;
    this.setState({ isScanning: true, statusMessage: "Scanning music library..." });
    try {
      const summary = await webApiClient.triggerScan();
      this.setState({
        isScanning: false,
        lastScan: summary,
        statusMessage: `Indexed ${summary.indexedTracks} tracks (${summary.skippedUnchanged} unchanged).`,
      });
      await this.refreshLibrary();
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
        const doc =
          onDemandEntry !== undefined
            ? await webApiClient.getOnDemandLyrics({
                trackId: track.id,
                artist: onDemandEntry.artist,
                title: onDemandEntry.title,
                album: onDemandEntry.album,
                durationMs: onDemandEntry.durationMs,
              })
            : await webApiClient.getLyrics(track.id);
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
    const neighbors = [
      this.queueTrackAtOffset(queue, index, 1),
      this.queueTrackAtOffset(queue, index, 2),
      this.queueTrackAtOffset(queue, index, 3),
      this.queueTrackAtOffset(queue, index, -1),
    ];
    if (typeof Image !== "undefined") {
      const seen = new Set<string>();
      for (const neighbor of neighbors) {
        if (
          neighbor?.coverHash &&
          !isLocalCoverHash(neighbor.coverHash) &&
          !seen.has(neighbor.coverHash)
        ) {
          seen.add(neighbor.coverHash);
          const resolved = resolveCoverArtSrc(neighbor.coverHash, 1024);
          if (resolved !== undefined) {
            const img = new Image();
            img.decoding = "async";
            img.src = resolved;
          }
        }
      }
    }
    if (
      !this.remoteExplicitlyUnlinked &&
      typeof navigator !== "undefined" &&
      navigator.onLine !== false &&
      getNetworkProfile() === "cellular" &&
      !this.state.cellularLossless
    ) {
      for (const next of neighbors.slice(0, 2)) {
        if (
          next &&
          next.id !== current?.id &&
          !isLocalTrackId(next.id) &&
          !this.state.pinned.has(next.id) &&
          !this.cache.isCached(next.id)
        ) {
          void webApiClient.prewarmTrack(next.id, "opus", 160);
        }
      }
    }
  }

  async playQueueAt(index: number, positionMs = 0): Promise<void> {
    const track = this.state.queue[index];
    if (track === undefined) return;
    this.remotePosition = 0;
    const nextTrack = this.getNextUpcomingTrack(this.state.queue, index);

    this.setState({
      queueIndex: index,
      currentTrack: track,
      lyrics: null,
      lyricsStatus: "idle",
      lyricsOffsetMs: 0,
    });

    void this.loadLyricsFor(track, false, this.canFetchLyricsRemotely());
    await this.engine.loadAndPlay(track, nextTrack, positionMs);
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
  ): ReadonlyArray<Track> {
    return shuffleTracksWithConfig(tracks, {
      config: this.state.shuffleConfig,
      favoriteIds: this.state.favoriteIds,
      favoriteAddedAtMs: this.state.favoriteAddedAtMs,
      seed,
      nowMs: Date.now(),
    });
  }

  async playFromList(
    list: ReadonlyArray<Track>,
    startIndex: number,
    sourceLabel = "Library",
    forceShuffle = false,
    positionMs = 0,
  ): Promise<void> {
    if (list.length === 0) return;
    const clampedIndex = Math.max(0, Math.min(list.length - 1, startIndex));
    const shouldShuffle = forceShuffle || this.state.shuffle;

    if (shouldShuffle) {
      this.shuffleSalt += 31;
      const chosen = list[clampedIndex]!;
      const rest = list.filter((_, i) => i !== clampedIndex);
      const shuffledRest = this.shuffleTracksWithConfig(rest, this.shuffleSalt);
      this.unshuffledQueue = [...list];
      this.setState({
        queue: [chosen, ...shuffledRest],
        queueIndex: 0,
        queueSourceLabel: sourceLabel,
        shuffle: true,
      });
      await this.playQueueAt(0, positionMs);
      return;
    }

    this.unshuffledQueue = null;
    this.setState({
      queue: [...list],
      queueIndex: clampedIndex,
      queueSourceLabel: sourceLabel,
    });
    await this.playQueueAt(clampedIndex, positionMs);
  }

  getOnDemandCoverUrl(trackId: string | undefined): string | undefined {
    if (trackId === undefined) return undefined;
    const raw = this.state.onDemand[trackId]?.artworkUrl;
    return raw
      ? resolveRemoteApiUrl(`/api/discovery/cover?url=${encodeURIComponent(raw)}`)
      : undefined;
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
    // Optimistically show favorited immediately while resolving YouTube match if needed.
    const next = new Set(this.state.favoriteIds);
    next.add(trackId);
    this.setState({ favoriteIds: next });

    let videoId = entry?.youtubeVideoId;
    if (!videoId) {
      try {
        const match = await webApiClient.matchOnDemandYoutube(
          song.artist,
          song.title,
          song.durationMs,
        );
        videoId = match.best?.id ?? match.candidates[0]?.id;
        this.updateOnDemand(trackId, {
          ...(videoId === undefined ? {} : { youtubeVideoId: videoId }),
          youtubeCandidates: match.candidates,
        });
      } catch {
        // Best-effort match.
      }
    }

    if (videoId) {
      try {
        const trackIds = await webApiClient.saveOnDemandTrack({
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
          this.applyFavorites(trackIds);
        }
        void this.refreshLibrary();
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

    // Prefetch synced lyrics from the existing lyrics pipeline in parallel.
    void this.loadLyricsFor(track, false, true);

    // Kick off automatic Soulseek search + highest-quality download on the server.
    void this.startOnDemandUpgrade(entry);

    // Match best YouTube audio stream if we don't already have one.
    let videoId = entry.youtubeVideoId;
    if (!videoId) {
      try {
        const match = await webApiClient.matchOnDemandYoutube(
          song.artist,
          song.title,
          song.durationMs,
        );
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
    try {
      const job = await webApiClient.startOnDemandUpgrade({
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
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const job = await webApiClient.getOnDemandUpgradeStatus(trackId);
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
          }
        } catch {
          this.stopUpgradePoll(trackId);
        }
      })();
    }, 3_000);
    this.upgradePolls.set(trackId, timer);
  }

  private stopUpgradePoll(trackId: TrackId): void {
    const timer = this.upgradePolls.get(trackId);
    if (timer !== undefined && typeof window !== "undefined") {
      window.clearInterval(timer);
      this.upgradePolls.delete(trackId);
    }
  }

  private applyUpgradeJob(trackId: TrackId, job: OnDemandUpgradeJobResponse): void {
    const prev = this.state.onDemand[trackId];
    if (prev === undefined) return;
    const becameReady = prev.upgradeStatus !== "ready" && job.status === "ready";
    this.updateOnDemand(trackId, {
      upgradeStatus: job.status,
      ...(job.codec === undefined ? {} : { upgradeCodec: job.codec }),
      ...(job.filename === undefined ? {} : { upgradeFilename: job.filename }),
      ...(job.track === undefined ? {} : { upgradedTrack: job.track }),
      ...(job.error === undefined ? {} : { upgradeError: job.error }),
    });
    if (becameReady && job.track !== undefined) {
      const upgradedTrack = job.track;
      const codecLabel = upgradedTrack.codec.trim().toUpperCase();
      if (this.state.favoriteIds.has(trackId)) {
        const wasSavedVirtual = this.state.tracks.some((t) => t.id === trackId);
        if (wasSavedVirtual) {
          // Server already transferred favorite_tracks with the original created_at_ms;
          // avoid PUT /favorite here so chronological order is preserved.
          void this.refreshFavorites();
        } else {
          const nextFavs = new Set(this.state.favoriteIds);
          nextFavs.delete(trackId);
          this.setState({ favoriteIds: nextFavs });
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
        await this.playQueueAt(currentQueueIndex, positionMs);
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

  playShuffleAll(): void {
    if (this.state.tracks.length === 0) return;
    this.shuffleSalt += 19;
    const shuffled = this.shuffleTracksWithConfig(this.state.tracks, this.shuffleSalt);
    this.unshuffledQueue = [...this.state.tracks];
    this.setState({
      queue: shuffled,
      queueIndex: 0,
      queueSourceLabel: "All songs (Shuffled)",
      shuffle: true,
    });
    void this.playQueueAt(0);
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
    for (const track of this.state.tracks) byId.set(track.id, track);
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
  toggleShuffle() {
    if (!this.state.queue.length) {
      this.setState({ shuffle: !this.state.shuffle });
      return;
    }
    if (!this.state.shuffle && this.state.shuffleConfig.mode === "tiered") {
      const current = this.state.queue[this.state.queueIndex] ?? this.state.currentTrack;
      if (current && this.state.queue.length > 1) {
        this.shuffleSalt += 1;
        this.unshuffledQueue = [...this.state.queue];
        const rest = this.state.queue.filter((_, idx) => idx !== this.state.queueIndex);
        const nextQueue = [current, ...this.shuffleTracksWithConfig(rest, this.shuffleSalt)];
        this.setState({ queue: nextQueue, queueIndex: 0, shuffle: true });
        this.engine.reconcileTracks(current, this.getNextUpcomingTrack(nextQueue, 0));
        this.syncQueueToServer(0, this.state.audio.isPlaying);
        return;
      }
    }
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
      const nextQueue = [
        current,
        ...shuffleTracksWithConfig(rest, {
          config: sanitized,
          favoriteIds: this.state.favoriteIds,
          favoriteAddedAtMs: this.state.favoriteAddedAtMs,
          seed: this.shuffleSalt,
          nowMs: Date.now(),
        }),
      ];
      this.setState({ shuffleConfig: sanitized, queue: nextQueue, queueIndex: 0 });
      this.engine.reconcileTracks(current, this.getNextUpcomingTrack(nextQueue, 0));
      this.syncQueueToServer(0, this.state.audio.isPlaying);
      return;
    }
    this.setState({ shuffleConfig: sanitized });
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
        this.engine.resume();
        this.syncQueueToServer(this.state.queueIndex, true);
      } else {
        void this.playQueueAt(Math.max(0, this.state.queueIndex), this.remotePosition);
      }
    }
  }

  private handleTrackEnded(): void {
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
    else this.advanceNext();
  }

  advanceNext() {
    const next = this.transition({ _tag: "Next" });
    if (next.status === "buffering") void this.playQueueAt(next.currentIndex);
  }
  playPrevious() {
    const next = this.transition({ _tag: "Previous" });
    if (next.currentIndex === this.state.queueIndex) this.seekTo(next.positionMs);
    else void this.playQueueAt(next.currentIndex);
  }
  seekTo(positionMs: number) {
    const target = this.transition({ _tag: "Seek", positionMs }).positionMs;
    if (!this.engine.getLoadedTrackId()) this.remotePosition = target;
    this.engine.seekTo(target);
  }

  setVolume(volume: number): void {
    this.engine.setVolume(volume);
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
      !isRecord(raw) ||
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
    if (this.memoriesLoaded) return;
    void this.loadMemories();
  }

  async loadMemories(): Promise<void> {
    const localMemories = await localLibrary.loadLocalMemories().catch(() => []);
    this.localMemories = localMemories;
    if (this.remoteExplicitlyUnlinked) {
      this.memoriesLoaded = true;
      this.setState({ memories: [...this.localMemories] });
      return;
    }
    try {
      const rawMemories = await webApiClient.getMemories();
      const memories: Array<MusicMemory> = [];
      for (const item of rawMemories) {
        const parsed = this.parseMusicMemory(item);
        if (parsed !== null) memories.push(parsed);
      }
      this.remoteMemories = memories;
      this.memoriesLoaded = true;
      const seen = new Set<MemoryId>();
      const combined: Array<MusicMemory> = [];
      for (const item of [...this.localMemories, ...this.remoteMemories]) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          combined.push(item);
        }
      }
      this.setState({ memories: combined });
    } catch {
      this.setState({ memories: [...this.localMemories, ...this.remoteMemories] });
    }
  }

  async saveMemory(input: CreateMusicMemoryInput): Promise<MusicMemory | null> {
    if (
      this.remoteExplicitlyUnlinked ||
      (input.trackId !== undefined && isLocalTrackId(input.trackId)) ||
      (this.initialized && this.state.remoteStatus === "unlinked")
    ) {
      try {
        const localSaved = await localLibrary.saveLocalMemory(input);
        this.localMemories = [localSaved, ...this.localMemories];
        this.setState({
          memories: [localSaved, ...this.state.memories.filter((m) => m.id !== localSaved.id)],
          statusMessage: `Saved local memory for ${localSaved.recognizedTitle}.`,
        });
        return localSaved;
      } catch {
        this.setState({ statusMessage: "Could not save memory." });
        return null;
      }
    }
    try {
      const created = this.parseMusicMemory(await webApiClient.createMemory(input));
      if (created === null) {
        this.setState({ statusMessage: "Could not save memory." });
        return null;
      }
      this.remoteMemories = [created, ...this.remoteMemories.filter((m) => m.id !== created.id)];
      this.setState({
        memories: [created, ...this.state.memories.filter((m) => m.id !== created.id)],
        statusMessage: `Saved memory for ${created.recognizedTitle}.`,
      });
      return created;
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
        this.setState({
          memories: this.state.memories.filter((m) => m.id !== id),
          statusMessage: "Memory deleted.",
        });
      }
      return removed;
    }
    try {
      await webApiClient.deleteMemory(id);
      this.remoteMemories = this.remoteMemories.filter((m) => m.id !== id);
      this.setState({
        memories: this.state.memories.filter((m) => m.id !== id),
        statusMessage: "Memory deleted.",
      });
      return true;
    } catch {
      this.setState({ statusMessage: "Could not delete memory." });
      return false;
    }
  }

  async startSonicRadio(seed: Track): Promise<void> {
    this.setState({ statusMessage: `Tuning sonic radio for ${seed.title}...` });
    try {
      const response = await webApiClient.getSimilarTracks(seed.id, 25);
      const source: SimilarTracksSource = response.source;
      const byId = new Map(this.state.tracks.map((t) => [t.id, t]));
      const similar: Array<Track> = [];
      const seen = new Set<TrackId>([seed.id]);
      for (const parsed of response.tracks) {
        if (seen.has(parsed.id)) continue;
        seen.add(parsed.id);
        similar.push(byId.get(parsed.id) ?? parsed);
      }
      if (similar.length === 0) {
        this.setState({ statusMessage: "No similar songs found yet." });
        return;
      }

      const radioList: ReadonlyArray<Track> = [seed, ...similar];
      const label = `Sonic radio: ${seed.title}`;
      const noun = similar.length === 1 ? "song" : "songs";
      const statusText =
        source === "audiomuse"
          ? `Sonic radio queued ${similar.length} ${noun}.`
          : `Queued ${similar.length} similar ${noun}.`;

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
    this.localMemories = localMemories;
    this.localHistoryEntries = localHistory;
    for (const entry of localHistory) {
      if (!this.historyPositions.has(entry.trackId)) {
        this.historyPositions.set(entry.trackId, entry.lastPositionMs);
      }
    }

    const { favoriteIds, favoriteAddedAtMs } = this.recomputeMergedFavorites();
    const seenMemIds = new Set<MemoryId>();
    const combinedMemories: Array<MusicMemory> = [];
    for (const item of [...this.localMemories, ...this.remoteMemories]) {
      if (!seenMemIds.has(item.id)) {
        seenMemIds.add(item.id);
        combinedMemories.push(item);
      }
    }
    const merged = [...this.localTracks, ...this.remoteTracks];
    this.setState({
      tracks: merged,
      localTrackCount: this.localTracks.length,
      searchIndex: buildSearchIndex(merged),
      favoriteIds,
      favoriteAddedAtMs,
      memories: combinedMemories,
      recentTrackIds: this.recomputeRecentTrackIds(),
    });
  }

  private handleSyncAuthState(authState: "authenticated" | "unlinked" | "auth_error"): void {
    const conn = getRemoteConnection();
    if (authState === "authenticated") {
      this.remoteExplicitlyUnlinked = false;
      this.setState({
        remoteStatus: "connected",
        remoteName: conn?.name ?? this.state.remoteName ?? "This server",
        remoteServerUrl: conn?.serverUrl ?? "",
        remoteCapabilities: conn?.capabilities ?? DEFAULT_REMOTE_CAPABILITIES,
      });
      return;
    }

    if (authState === "auth_error") {
      this.remoteExplicitlyUnlinked = false;
      this.setState({
        remoteStatus: "auth_error",
        wsStatus: "offline",
        statusMessage: "Remote server session expired. Reconnect in Settings.",
      });
      return;
    }

    // Unlinked cookie-less static/public visit: settle quietly in local-only mode.
    this.remoteExplicitlyUnlinked = true;
    this.setState({
      remoteStatus: "unlinked",
      remoteName: null,
      remoteServerUrl: "",
      remoteCapabilities: LOCAL_ONLY_CAPABILITIES,
      wsStatus: "offline",
    });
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
      this.publishMergedTracks({ statusMessage: summary });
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
    if (this.localFavoriteIds.delete(trackId)) {
      this.localFavoriteAddedAtMs.delete(trackId);
      await localLibrary.setLocalFavorite(trackId, false).catch(() => undefined);
    }
    this.localTracks = await localLibrary.loadTracks();
    const { favoriteIds, favoriteAddedAtMs } = this.recomputeMergedFavorites();
    this.publishMergedTracks({
      favoriteIds,
      favoriteAddedAtMs,
      statusMessage: "Removed from local library.",
    });
  }

  probeRemoteServer(rawServerUrl?: string): Promise<ServerProbeResult> {
    return probeServer(rawServerUrl);
  }

  async connectWithPairCode(rawServerUrl: string | undefined, code: string): Promise<void> {
    const conn = await exchangePairCode(rawServerUrl, code);
    this.handleRemoteConnected(conn);
  }

  applyCompletedPairConnection(connection: RemoteEnvConnection): void {
    this.handleRemoteConnected(connection);
  }

  async connectWithToken(rawServerUrl: string | undefined, token: string): Promise<void> {
    const conn = await connectWithBearerToken(rawServerUrl, token);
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

  async connectWithPairingCode(rawServerUrl?: string): Promise<void> {
    this.stopPairingPoll();
    const challenge = await requestPairingCode(rawServerUrl);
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
        const res = await pollPairingCode(challenge.serverUrl, challenge.secret);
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
    this.userSyncCursor = 0;
    this.setState({
      pairingSession: null,
      remoteStatus: "connecting",
      remoteName: connection.name,
      remoteServerUrl: connection.serverUrl,
      remoteCapabilities: connection.capabilities ?? DEFAULT_REMOTE_CAPABILITIES,
      wsStatus: "connecting",
      statusMessage: `Connected to ${connection.name}.`,
    });
    this.sync.resetForEnvironmentChange(true);
    void this.refreshLibrary();
    void this.loadMemories();
  }

  disconnectRemote(): void {
    this.stopPairingPoll();
    clearRemoteConnection();
    this.remoteExplicitlyUnlinked = true;
    this.userSyncCursor = 0;
    this.queueMembershipRevision = 0;
    this.syncedQueueTrackIds = [];
    this.pendingRemoteQueue = null;
    this.pendingFavorites.clear();
    this.persistPendingFavorites();
    this.remoteTracks = [];
    this.remoteFavoriteIds.clear();
    this.remoteFavoriteAddedAtMs.clear();
    this.remoteMemories = [];
    this.remoteHistoryEntries = [];
    this.sync.resetForEnvironmentChange(false);
    void this.catalog.resetCursor();

    const { favoriteIds, favoriteAddedAtMs } = this.recomputeMergedFavorites();
    this.setState({
      stats: null,
      pairingSession: null,
      remoteStatus: "unlinked",
      remoteName: null,
      remoteServerUrl: "",
      remoteCapabilities: LOCAL_ONLY_CAPABILITIES,
      wsStatus: "offline",
      favoriteIds,
      favoriteAddedAtMs,
      memories: [...this.localMemories],
      recentTrackIds: this.recomputeRecentTrackIds(),
      statusMessage: "Disconnected from remote server.",
    });
    this.persistSyncState();
    this.publishMergedTracks();
  }
}

export const gracePlayerStore = new GracePlayerStore();

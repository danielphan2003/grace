// @effect-diagnostics globalFetch:off globalTimers:off globalDate:off -- browser host wiring and UI state over the shared client store.
import {
  GraceClientStore,
  OFFLINE_POLICIES,
  LOCAL_ENVIRONMENT_ID,
  selectEnvironmentForCapability,
  scopedTrackIdForEnvironment,
  type EnvironmentId,
  type EnvironmentFeatures,
  type GraceFetchFn,
  type GraceClientSnapshot,
  type OfflinePolicy,
  type RelayConfig,
  type GraceClientStoreOptions,
  type GraceStorageHost,
} from "@grace/client-runtime";
import type {
  Track,
  TrackId,
  MemoryId,
  PlaybackSkipSource,
  PlaybackTrigger,
} from "@grace/contracts";
import { createWebAudioHost, type WebAudioHost } from "./WebAudioHost.ts";
import { createWebOfflineHost, type WebOfflineHost } from "./WebOfflineHost.ts";
import { webRuntimeStorage } from "./webRuntimeStorage.ts";
import { OpfsAudioCache, getNetworkProfile } from "./OpfsCache.ts";
import {
  localLibrary,
  isLocalTrackId,
  pickLocalDirectoryFiles,
  type LocalFileInput,
} from "./LocalLibrary.ts";
import {
  LOCAL_ONLY_CAPABILITIES,
  toRemoteEnvCapabilities,
  getFetchForEnv,
  getRemoteConnections,
  connectWithPairCode as exchangePairCode,
  connectWithBearerToken,
  parsePairingLink,
  requestPairingCode,
  pollPairingCode,
  disconnectRemote as clearRemoteConnection,
  browserStorageHost,
  refreshRemoteConnections,
  type RemoteEnvConnection,
} from "./webAuth.ts";
import {
  fetchWithRemoteAuth,
  fetchWithEnvAuth,
  resolveCoverArtSrcForMediaSession,
} from "./webHost.ts";
import type { GracePlayerState } from "./GracePlayerState.ts";
export type { GracePlayerState } from "./GracePlayerState.ts";
export { OFFLINE_POLICIES };
export type {
  EnvironmentCapabilities,
  EnvironmentConnectionStatus,
  EnvironmentFeatures,
  EnvironmentId,
  EnvironmentSummary,
  LyricsDisplayPrefs,
  OfflinePolicy,
  OfflineProgress,
  OnDemandCatalogSong,
  OnDemandEntry,
  OnDemandYoutubeCandidate,
} from "@grace/client-runtime";
export type { RemoteEnvCapabilities, RemoteEnvConnection, ServerProbeResult } from "./webAuth.ts";
export interface GracePlayerStoreOptions {
  readonly storage?: GraceStorageHost;
}

export { computeDesiredPolicyPins } from "./WebOfflinePolicy.ts";
import { WebOfflinePolicy } from "./WebOfflinePolicy.ts";
export class GracePlayerStore {
  private readonly storage: GraceStorageHost;
  private readonly defaultStorage: GraceStorageHost = {
    getItem: (key) =>
      this.isConnectionKey(key) ? browserStorageHost.getItem(key) : webRuntimeStorage.getItem(key),
    setItem: (key, value) => {
      if (this.isConnectionKey(key)) {
        browserStorageHost.setItem(key, value);
        refreshRemoteConnections();
      } else webRuntimeStorage.setItem(key, value);
    },
    removeItem: (key) => {
      if (this.isConnectionKey(key)) {
        browserStorageHost.removeItem(key);
        refreshRemoteConnections();
      } else webRuntimeStorage.removeItem(key);
    },
    listKeys: () => webRuntimeStorage.listKeys(),
  };
  private isConnectionKey(key: string) {
    return key === "grace.environments.v1" || key === "grace.connection.v1";
  }
  private readonly cache = new OpfsAudioCache();
  private readonly audio: WebAudioHost;
  private readonly offline: WebOfflineHost;
  readonly runtime: GraceClientStore;
  private readonly cleanups: Array<() => void> = [];
  private state: GracePlayerState;
  private listeners = new Set<() => void>();
  private initialized = false;
  private statusMessage: string | null = null;
  private pairingSession: GracePlayerState["pairingSession"] = null;
  private sleepTimerMode: GracePlayerState["sleepTimerMode"] = "off";
  private sleepTimerMinutes: number | null = null;
  private sleepDeadlineMs: number | null = null;
  private sleepTimeout: ReturnType<typeof setTimeout> | undefined;
  private readonly policy: WebOfflinePolicy;
  private localTracks: ReadonlyArray<Track> = [];
  private localMemories: ReadonlyArray<import("@grace/contracts").MusicMemory> = [];
  private localHistory: ReadonlyArray<import("@grace/contracts").ListeningHistoryEntry> = [];
  private isScanning = false;
  private lastScan: import("@grace/contracts").ScanSummary | null = null;

  constructor(options: GracePlayerStoreOptions = {}) {
    this.storage = options.storage ?? this.defaultStorage;
    const trackById = (id: string) => this.runtime?.getSnapshot().tracks.find((t) => t.id === id);
    this.offline = createWebOfflineHost({
      cache: this.cache,
      fetchFn: (url, init) => fetchWithRemoteAuth(String(url), init),
      getTrackById: trackById,
      onChange: () => {
        if (this.state) this.publish();
      },
    });
    this.audio = createWebAudioHost({
      cache: this.cache,
      getTrackById: trackById,
      hasLocalAudio: (track) => isLocalTrackId(track.id),
      readLocalAudio: (track) => localLibrary.readAudioBlob(track.id),
      resolveCoverUrl: (track) =>
        this.runtime
          ? resolveCoverArtSrcForMediaSession(track.coverHash, this.getTrackEnvironmentId(track.id))
          : undefined,
      fetchStream: (track, url) => fetchWithEnvAuth(this.getTrackEnvironmentId(track.id), url),
      issueStreamTicket: async (track, streamUrl) => {
        const origin = this.runtime.getTrackOrigin(track.id);
        const match = new URL(streamUrl, location.origin).pathname.match(
          /^\/api\/tracks\/([^/]+)\/stream$/u,
        );
        if (!match || origin.environmentId === LOCAL_ENVIRONMENT_ID) return null;
        try {
          const response = await fetchWithEnvAuth(origin.environmentId, "/api/auth/stream-ticket", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ trackId: decodeURIComponent(match[1]!) }),
          });
          if (!response.ok) return null;
          const value: unknown = await response.json();
          return value &&
            typeof value === "object" &&
            "ticket" in value &&
            typeof value.ticket === "string" &&
            "expiresAtMs" in value &&
            typeof value.expiresAtMs === "number"
            ? { ticket: value.ticket, expiresAtMs: value.expiresAtMs }
            : null;
        } catch {
          return null;
        }
      },
      onSleepTimerEnded: () => this.clearSleepTimer(),
      onOpusFallback: () =>
        this.reportStatusMessage("Opus transcode unavailable; streaming lossless"),
    });
    const fetch: GraceFetchFn = async (url, init) => {
      const connection = getRemoteConnections().find((conn) =>
        url.startsWith(conn.serverUrl + "/"),
      );
      const response = await getFetchForEnv(connection?.environmentId)(url, {
        ...init,
        signal: (init?.signal as AbortSignal | undefined) ?? null,
        credentials: connection ? "omit" : "same-origin",
      });
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key] = value;
      });
      return {
        ok: response.ok,
        status: response.status,
        headers,
        json: () => response.json(),
        text: () => response.text(),
      };
    };
    getRemoteConnections();
    this.runtime = new GraceClientStore({
      storage: this.storage,
      fetch,
      audio: this.audio,
      offline: this.offline,
      platform: "web",
      ...(typeof location !== "undefined" ? { hostedOrigin: location.origin } : {}),
      isNetworkMetered: () => getNetworkProfile() === "cellular",
      createWebSocket: (url) =>
        new WebSocket(url) as unknown as ReturnType<
          NonNullable<GraceClientStoreOptions["createWebSocket"]>
        >,
    });
    this.policy = new WebOfflinePolicy(
      this.storage,
      () => this.runtime.getSnapshot(),
      (track) => this.runtime.pinTrack(track),
      (id) => this.runtime.unpinTrack(id),
      () => {
        if (this.state) this.publish();
      },
    );
    this.state = this.project(this.runtime.getSnapshot());
    this.cleanups.push(this.runtime.subscribe(() => this.publish()));
    this.cleanups.push(
      this.audio.subscribeEngine((audio) => {
        const previous = this.state.audio;
        if (
          audio.volume !== previous.volume ||
          audio.playbackRate !== previous.playbackRate ||
          audio.replayGainMode !== previous.replayGainMode ||
          audio.appliedGainDb !== previous.appliedGainDb ||
          audio.errorMessage !== previous.errorMessage
        )
          this.publish();
      }),
    );
    this.restoreSleepTimer();
  }

  private project(snapshot: GraceClientSnapshot): GracePlayerState {
    const primary = snapshot.environments.find(
      (env) => env.isPrimary && env.id !== LOCAL_ENVIRONMENT_ID,
    );
    return {
      ...snapshot,
      memories: [...this.localMemories, ...snapshot.memories].sort(
        (a, b) => b.heardAtMs - a.heardAtMs,
      ),
      recentTrackIds: [
        ...new Set([
          ...this.localHistory.map((entry) => entry.trackId),
          ...snapshot.recentTrackIds,
        ]),
      ],
      audio: {
        ...this.audio.getEngineSnapshot(),
        durationMs:
          this.audio.getEngineSnapshot().durationMs ||
          snapshot.audio.durationMs ||
          snapshot.currentTrack?.durationMs ||
          0,
      },
      isScanning: this.isScanning,
      lastScan: this.lastScan,
      sleepTimerMode: this.sleepTimerMode,
      sleepTimerMinutes: this.sleepTimerMinutes,
      sleepDeadlineMs: this.sleepDeadlineMs,
      pinned: snapshot.pinnedTrackIds,
      pinning: snapshot.pinningTrackIds,
      cachedTrackCount: this.offline.getCachedCount(),
      cachedBytes: this.offline.getCachedBytes(),
      cachedTrackIds: this.offline.getCachedTrackIds(),
      cacheStorageMode: this.offline.getStorageMode(),
      wsStatus:
        snapshot.syncStatus === "live"
          ? "live"
          : snapshot.syncStatus === "syncing"
            ? "connecting"
            : "offline",

      statusMessage: this.statusMessage ?? snapshot.statusMessage,
      offlinePolicy: this.policy.getSnapshot().policy,
      offlineProgress: this.policy.getSnapshot().progress,
      remoteStatus: !primary
        ? "unlinked"
        : primary.status === "auth-required"
          ? "auth_error"
          : primary.status === "connected"
            ? "connected"
            : "connecting",
      remoteName: primary?.name ?? null,
      remoteServerUrl: primary?.serverUrl ?? "",
      remoteCapabilities: primary
        ? toRemoteEnvCapabilities({
            ...primary.capabilities,
            features: snapshot.effectiveCapabilities,
          })
        : { ...LOCAL_ONLY_CAPABILITIES },
      pairingSession: this.pairingSession,
    };
  }
  private publish() {
    const previous = this.state;
    this.state = this.project(this.runtime.getSnapshot());
    const current = this.state.currentTrack;
    if (
      current &&
      isLocalTrackId(current.id) &&
      this.state.audio.isPlaying &&
      (previous?.currentTrack?.id !== current.id || !previous.audio.isPlaying)
    ) {
      void localLibrary.recordLocalPlay(current.id, this.audio.getPositionMs()).then(async () => {
        this.localHistory = await localLibrary.loadLocalHistory();
        this.publish();
      });
    }
    for (const listener of this.listeners) listener();
    if (this.initialized) this.policy.reconcile();
  }
  dispose() {
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    clearTimeout(this.sleepTimeout);
    clearInterval(this.pairingPollTimer);
    this.runtime.dispose();
    this.cache.dispose();
    this.listeners.clear();
  }
  private async bootstrap() {
    await Promise.all([webRuntimeStorage.hydrate(), this.offline.hydrate()]);
    this.localTracks = await localLibrary.loadTracks();
    this.runtime.setLocalTracks(
      this.localTracks,
      (id) => "grace-local://" + encodeURIComponent(id),
    );
    this.runtime.setLocalCoverResolver((id) => {
      const track = this.localTracks.find((track) => track.id === id);
      return localLibrary.getCoverObjectUrl(track?.coverHash) ?? null;
    });
    this.runtime.setAppVisible(!document.hidden);
    const onVisibility = () => {
      this.runtime.setAppVisible(!document.hidden);
      if (document.hidden) void webRuntimeStorage.flush();
      else if (this.sleepDeadlineMs !== null && this.sleepDeadlineMs <= Date.now())
        this.finishSleepTimer();
    };
    const onPageHide = () => {
      void webRuntimeStorage.flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    const onOnline = () => this.policy.reconcile(true);
    window.addEventListener("online", onOnline);
    this.cleanups.push(
      () => document.removeEventListener("visibilitychange", onVisibility),
      () => window.removeEventListener("pagehide", onPageHide),
      () => window.removeEventListener("online", onOnline),
    );
    const [favorites, memories, history] = await Promise.all([
      localLibrary.loadLocalFavorites(),
      localLibrary.loadLocalMemories(),
      localLibrary.loadLocalHistory(),
    ]);
    this.localMemories = memories;
    this.localHistory = history;
    if (this.storage.getItem("grace.web.localFavoritesImported.v1") !== "true") {
      for (const id of favorites.trackIds)
        if (!this.runtime.getSnapshot().favoriteIds.has(id)) await this.runtime.toggleFavorite(id);
      this.storage.setItem("grace.web.localFavoritesImported.v1", "true");
    }
    await Promise.all(
      this.runtime
        .getSnapshot()
        .tracks.filter((track) => isLocalTrackId(track.id))
        .map(async (track) => {
          const lyrics = await localLibrary.readLyrics(track.id);
          if (lyrics) this.offline.saveLocalLyrics?.(track.id, JSON.stringify(lyrics));
        }),
    );
    this.publish();
    await this.runtime.syncAll();
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (!this.initialized) {
      this.initialized = true;
      void this.bootstrap().catch((error) => this.reportStatusMessage(String(error)));
    }
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.state;
  getClockSnapshot = () => this.runtime.getClockSnapshot();
  readonly timeline = (listener: () => void) =>
    this.runtime.clock.subscribeClock("timeline")(listener);
  readonly miniClock = (listener: () => void) =>
    this.runtime.clock.subscribeClock("mini")(listener);
  readonly lyricsClock = (listener: () => void) =>
    this.runtime.clock.subscribeClock("lyrics")(listener);
  flushPersistence = (...args: Parameters<GraceClientStore["flushPersistence"]>) =>
    this.runtime.flushPersistence(...args);
  getLinkedEnvironments = (...args: Parameters<GraceClientStore["getLinkedEnvironments"]>) =>
    this.runtime.getLinkedEnvironments(...args);
  setLyricsVisible = (...args: Parameters<GraceClientStore["setLyricsVisible"]>) =>
    this.runtime.setLyricsVisible(...args);
  clearStatusMessage = (...args: Parameters<GraceClientStore["clearStatusMessage"]>) =>
    this.runtime.clearStatusMessage(...args);
  getTrackOrigin = (...args: Parameters<GraceClientStore["getTrackOrigin"]>) =>
    this.runtime.getTrackOrigin(...args);
  getApiForTrack = (...args: Parameters<GraceClientStore["getApiForTrack"]>) =>
    this.runtime.getApiForTrack(...args);
  getApiForCapability = (feature: keyof EnvironmentFeatures) =>
    this.runtime.getApiForCapability(feature) ?? this.runtime.api;
  probeServer = (...args: Parameters<GraceClientStore["probeServer"]>) =>
    this.runtime.probeServer(...args);
  addEnvironment = (...args: Parameters<GraceClientStore["addEnvironment"]>) =>
    this.runtime.addEnvironment(...args);
  addEnvironmentWithPairCode = (
    ...args: Parameters<GraceClientStore["addEnvironmentWithPairCode"]>
  ) => this.runtime.addEnvironmentWithPairCode(...args);
  removeEnvironment = (...args: Parameters<GraceClientStore["removeEnvironment"]>) =>
    this.runtime.removeEnvironment(...args);
  renameEnvironment = (...args: Parameters<GraceClientStore["renameEnvironment"]>) =>
    this.runtime.renameEnvironment(...args);
  setEnvironmentFilter = (...args: Parameters<GraceClientStore["setEnvironmentFilter"]>) =>
    this.runtime.setEnvironmentFilter(...args);
  setConnection = (...args: Parameters<GraceClientStore["setConnection"]>) =>
    this.runtime.setConnection(...args);
  pairWithCode = (...args: Parameters<GraceClientStore["pairWithCode"]>) =>
    this.runtime.pairWithCode(...args);
  getCoverUrlForTrack = (...args: Parameters<GraceClientStore["getCoverUrlForTrack"]>) =>
    this.runtime.getCoverUrlForTrack(...args);
  getAuthHeaderForTrack = (...args: Parameters<GraceClientStore["getAuthHeaderForTrack"]>) =>
    this.runtime.getAuthHeaderForTrack(...args);
  getCandidateCoverUrlForTrack = (
    ...args: Parameters<GraceClientStore["getCandidateCoverUrlForTrack"]>
  ) => this.runtime.getCandidateCoverUrlForTrack(...args);
  getArtistDetail = (...args: Parameters<GraceClientStore["getArtistDetail"]>) =>
    this.runtime.getArtistDetail(...args);
  getAlbumMetadata = (...args: Parameters<GraceClientStore["getAlbumMetadata"]>) =>
    this.runtime.getAlbumMetadata(...args);
  applyTrackLyrics = (...args: Parameters<GraceClientStore["applyTrackLyrics"]>) =>
    this.runtime.applyTrackLyrics(...args);
  applyTrackMetadata = (...args: Parameters<GraceClientStore["applyTrackMetadata"]>) =>
    this.runtime.applyTrackMetadata(...args);
  getStreamUrlForTrack = (...args: Parameters<GraceClientStore["getStreamUrlForTrack"]>) =>
    this.runtime.getStreamUrlForTrack(...args);
  isTrackStreamingOpus = (...args: Parameters<GraceClientStore["isTrackStreamingOpus"]>) =>
    this.runtime.isTrackStreamingOpus(...args);
  buildAudioTrackRef = (...args: Parameters<GraceClientStore["buildAudioTrackRef"]>) =>
    this.runtime.buildAudioTrackRef(...args);
  recordPlay = (...args: Parameters<GraceClientStore["recordPlay"]>) =>
    this.runtime.recordPlay(...args);
  syncEnvironment = (...args: Parameters<GraceClientStore["syncEnvironment"]>) =>
    this.runtime.syncEnvironment(...args);
  connectLive = (...args: Parameters<GraceClientStore["connectLive"]>) =>
    this.runtime.connectLive(...args);
  disconnectLive = (...args: Parameters<GraceClientStore["disconnectLive"]>) =>
    this.runtime.disconnectLive(...args);
  recordVolumeSample = (...args: Parameters<GraceClientStore["recordVolumeSample"]>) =>
    this.runtime.recordVolumeSample(...args);
  getSkipFrequencyReport = (...args: Parameters<GraceClientStore["getSkipFrequencyReport"]>) =>
    this.runtime.getSkipFrequencyReport(...args);
  predictTrackSkip = (...args: Parameters<GraceClientStore["predictTrackSkip"]>) =>
    this.runtime.predictTrackSkip(...args);
  getMlStatus = (...args: Parameters<GraceClientStore["getMlStatus"]>) =>
    this.runtime.getMlStatus(...args);
  setMlSettings = (...args: Parameters<GraceClientStore["setMlSettings"]>) =>
    this.runtime.setMlSettings(...args);
  resetLocalMlData = (...args: Parameters<GraceClientStore["resetLocalMlData"]>) =>
    this.runtime.resetLocalMlData(...args);
  getSuggestions = (...args: Parameters<GraceClientStore["getSuggestions"]>) =>
    this.runtime.getSuggestions(...args);
  playSuggestions = (...args: Parameters<GraceClientStore["playSuggestions"]>) =>
    this.runtime.playSuggestions(...args);
  syncFederatedMl = (...args: Parameters<GraceClientStore["syncFederatedMl"]>) =>
    this.runtime.syncFederatedMl(...args);
  hydrateMlPriors = (...args: Parameters<GraceClientStore["hydrateMlPriors"]>) =>
    this.runtime.hydrateMlPriors(...args);
  syncPlaybackTelemetry = (...args: Parameters<GraceClientStore["syncPlaybackTelemetry"]>) =>
    this.runtime.syncPlaybackTelemetry(...args);
  playShuffledQueue = (...args: Parameters<GraceClientStore["playShuffledQueue"]>) =>
    this.runtime.playShuffledQueue(...args);
  playNext = (...args: Parameters<GraceClientStore["playNext"]>) => this.runtime.playNext(...args);
  jumpToQueueIndex = (...args: Parameters<GraceClientStore["jumpToQueueIndex"]>) =>
    this.runtime.jumpToQueueIndex(...args);
  removeFromQueue = (...args: Parameters<GraceClientStore["removeFromQueue"]>) =>
    this.runtime.removeFromQueue(...args);
  clearUpcomingQueue = (...args: Parameters<GraceClientStore["clearUpcomingQueue"]>) =>
    this.runtime.clearUpcomingQueue(...args);
  moveQueueItem = (...args: Parameters<GraceClientStore["moveQueueItem"]>) =>
    this.runtime.moveQueueItem(...args);
  loadMemories = (...args: Parameters<GraceClientStore["loadMemories"]>) =>
    this.runtime.loadMemories(...args);
  async deleteMemory(id: MemoryId) {
    if (!id.startsWith("local_mem_")) return this.runtime.deleteMemory(id);
    const removed = await localLibrary.deleteLocalMemory(id);
    this.localMemories = await localLibrary.loadLocalMemories();
    this.publish();
    return removed;
  }
  loadSimilarTracks = (...args: Parameters<GraceClientStore["loadSimilarTracks"]>) =>
    this.runtime.loadSimilarTracks(...args);
  startSonicRadio = (...args: Parameters<GraceClientStore["startSonicRadio"]>) =>
    this.runtime.startSonicRadio(...args);
  loadListeningStats = (...args: Parameters<GraceClientStore["loadListeningStats"]>) =>
    this.runtime.loadListeningStats(...args);
  async triggerScan() {
    this.isScanning = true;
    this.publish();
    try {
      this.lastScan = await this.runtime.triggerScan();
      return this.lastScan;
    } finally {
      this.isScanning = false;
      this.publish();
    }
  }
  getCoverUpgradeStatus = (...args: Parameters<GraceClientStore["getCoverUpgradeStatus"]>) =>
    this.runtime.getCoverUpgradeStatus(...args);
  triggerCoverUpgrade = (...args: Parameters<GraceClientStore["triggerCoverUpgrade"]>) =>
    this.runtime.triggerCoverUpgrade(...args);
  clearOfflinePins = (...args: Parameters<GraceClientStore["clearOfflinePins"]>) =>
    this.runtime.clearOfflinePins(...args);
  clearStreamCache = (...args: Parameters<GraceClientStore["clearStreamCache"]>) =>
    this.runtime.clearStreamCache(...args);
  clearQueue = (...args: Parameters<GraceClientStore["clearQueue"]>) =>
    this.runtime.clearQueue(...args);
  togglePlayPause = (...args: Parameters<GraceClientStore["togglePlayPause"]>) =>
    this.runtime.togglePlayPause(...args);
  seek = (...args: Parameters<GraceClientStore["seek"]>) => this.runtime.seek(...args);
  next = (...args: Parameters<GraceClientStore["next"]>) => this.runtime.next(...args);
  previous = (...args: Parameters<GraceClientStore["previous"]>) => this.runtime.previous(...args);
  toggleShuffle = (...args: Parameters<GraceClientStore["toggleShuffle"]>) =>
    this.runtime.toggleShuffle(...args);
  updateShuffleConfig = (...args: Parameters<GraceClientStore["updateShuffleConfig"]>) =>
    this.runtime.updateShuffleConfig(...args);
  cycleRepeatMode = (...args: Parameters<GraceClientStore["cycleRepeatMode"]>) =>
    this.runtime.cycleRepeatMode(...args);
  setReplayGainMode = (...args: Parameters<GraceClientStore["setReplayGainMode"]>) =>
    this.runtime.setReplayGainMode(...args);
  setCellularLossless = (...args: Parameters<GraceClientStore["setCellularLossless"]>) =>
    this.runtime.setCellularLossless(...args);
  async toggleFavorite(id: TrackId) {
    await this.runtime.toggleFavorite(id);
    if (isLocalTrackId(id))
      await localLibrary.setLocalFavorite(id, this.runtime.getSnapshot().favoriteIds.has(id));
  }
  getProviderSettings = (...args: Parameters<GraceClientStore["getProviderSettings"]>) =>
    this.runtime.getProviderSettings(...args);
  updateProviderEnvironment = (
    ...args: Parameters<GraceClientStore["updateProviderEnvironment"]>
  ) => this.runtime.updateProviderEnvironment(...args);
  searchLibraryTracks = (...args: Parameters<GraceClientStore["searchLibraryTracks"]>) =>
    this.runtime.searchLibraryTracks(...args);
  ensureOnDemandEntry = (...args: Parameters<GraceClientStore["ensureOnDemandEntry"]>) =>
    this.runtime.ensureOnDemandEntry(...args);
  playOnDemand = (...args: Parameters<GraceClientStore["playOnDemand"]>) =>
    this.runtime.playOnDemand(...args);
  toggleOnDemandFavorite = (...args: Parameters<GraceClientStore["toggleOnDemandFavorite"]>) =>
    this.runtime.toggleOnDemandFavorite(...args);
  replaceQueuedTrack = (...args: Parameters<GraceClientStore["replaceQueuedTrack"]>) =>
    this.runtime.replaceQueuedTrack(...args);
  switchOnDemandToLibrary = (...args: Parameters<GraceClientStore["switchOnDemandToLibrary"]>) =>
    this.runtime.switchOnDemandToLibrary(...args);
  searchOnDemandYoutubeCandidates = (
    ...args: Parameters<GraceClientStore["searchOnDemandYoutubeCandidates"]>
  ) => this.runtime.searchOnDemandYoutubeCandidates(...args);
  loadOnDemandCandidates = (...args: Parameters<GraceClientStore["loadOnDemandCandidates"]>) =>
    this.runtime.loadOnDemandCandidates(...args);
  selectOnDemandCandidate = (...args: Parameters<GraceClientStore["selectOnDemandCandidate"]>) =>
    this.runtime.selectOnDemandCandidate(...args);
  retryOnDemandUpgrade = (...args: Parameters<GraceClientStore["retryOnDemandUpgrade"]>) =>
    this.runtime.retryOnDemandUpgrade(...args);
  loadLyricsForTrack = (...args: Parameters<GraceClientStore["loadLyricsForTrack"]>) =>
    this.runtime.loadLyricsForTrack(...args);
  updateLyricsPrefs = (...args: Parameters<GraceClientStore["updateLyricsPrefs"]>) =>
    this.runtime.updateLyricsPrefs(...args);
  setLyricsOffsetMs = (...args: Parameters<GraceClientStore["setLyricsOffsetMs"]>) =>
    this.runtime.setLyricsOffsetMs(...args);
  pinTrack = (...args: Parameters<GraceClientStore["pinTrack"]>) => this.runtime.pinTrack(...args);
  unpinTracks = (...args: Parameters<GraceClientStore["unpinTracks"]>) =>
    this.runtime.unpinTracks(...args);
  togglePinTrack = (...args: Parameters<GraceClientStore["togglePinTrack"]>) =>
    this.runtime.togglePinTrack(...args);
  syncAllEnvironments = () => this.runtime.syncAll();
  togglePlay = () => this.runtime.togglePlayPause();
  playPrevious = (source?: PlaybackSkipSource) => this.runtime.previous(source);
  advanceNext = (source?: PlaybackSkipSource) => this.runtime.next(source);
  seekTo = (position: number) => this.runtime.seek(position);
  playFromList = (
    tracks: readonly Track[],
    index: number,
    label = "Library",
    forceShuffle = false,
    positionMs = 0,
    options?: { ignoreTiering?: boolean; trigger?: PlaybackTrigger; userGesture?: boolean },
  ) => {
    if (forceShuffle) this.runtime.playShuffledQueue(tracks, label, true, options);
    else this.runtime.playQueue(tracks, index, label, true, options);
    if (positionMs > 0) this.runtime.seek(positionMs);
  };
  playShuffleAll = () => this.runtime.playShuffledQueue(this.state.tracks, "Library");
  playQueueAt = (index: number, positionMs = 0) => {
    this.runtime.jumpToQueueIndex(index);
    if (positionMs > 0) this.runtime.seek(positionMs);
  };
  addToQueue = (track: Track) => this.runtime.addToQueue(track);
  addTracksToQueue = (tracks: readonly Track[], playFirst = false) => {
    if (playFirst || this.state.queue.length === 0) this.runtime.playQueue(tracks, 0, "Queue");
    else for (const track of tracks) this.runtime.addToQueue(track);
  };
  togglePin = (track: Track) => {
    this.policy.userPin(track.id);
    return this.runtime.togglePinTrack(track);
  };
  unpinTrack = (track: Track) => this.runtime.unpinTrack(track.id);
  clearOfflineCache = () => this.runtime.clearStreamCache();
  retryLyrics = () => {
    if (this.state.currentTrack) return this.runtime.loadLyricsForTrack(this.state.currentTrack);
  };
  ensureLyricsLoaded = () => this.retryLyrics();
  ensureMemoriesLoaded = () => this.runtime.loadMemories();
  adjustLyricsOffset = (delta: number) =>
    this.runtime.setLyricsOffsetMs(delta === 0 ? 0 : this.state.lyricsOffsetMs + delta);
  selectOnDemandYoutubeMatch = (trackId: TrackId, videoId: string) =>
    this.runtime.selectOnDemandCandidate(trackId, videoId);
  setVolume = (volume: number) => {
    this.audio.setVolume(volume);
    this.runtime.recordVolumeSample(volume);
  };
  setPlaybackRate = (rate: number) => {
    const clean = Number.isFinite(rate) ? Math.max(0.5, Math.min(2, rate)) : 1;
    this.runtime.setPlaybackRate(clean);
    this.audio.setPlaybackRate(clean);
  };
  clearError = () => this.audio.clearError();
  refreshMediaSessionArtwork = () => this.audio.refreshMediaSessionArtwork();
  dismissStatusMessage = () => {
    this.statusMessage = null;
    this.runtime.clearStatusMessage();
    this.publish();
  };
  reportStatusMessage = (message: string) => {
    this.statusMessage = message;
    this.publish();
  };
  getTrackEnvironmentId = (id: TrackId) => this.runtime.getTrackOrigin(id).environmentId;
  getMemoryEnvironmentId = (id: MemoryId) =>
    id.startsWith("local_mem_")
      ? LOCAL_ENVIRONMENT_ID
      : (this.state.environments.find((env) => id.startsWith(env.id + ":"))?.id ??
        this.runtime.getSnapshot().primaryEnvironmentId ??
        LOCAL_ENVIRONMENT_ID);
  getEnvIdForCapability = (feature: keyof EnvironmentFeatures) =>
    selectEnvironmentForCapability(this.state.environments, feature)?.id ?? null;
  searchOnDemand = async (query: string, signal?: AbortSignal) => {
    await this.runtime.searchOnDemand(query);
    if (signal?.aborted) return [];
    return this.runtime.getSnapshot().onDemandResults;
  };
  fetchTrackMetadataCandidates = (
    ...args: Parameters<GraceClientStore["fetchTrackMetadataCandidates"]>
  ) => this.runtime.fetchTrackMetadataCandidates(...args);
  fetchTrackLyricsCandidates = (
    ...args: Parameters<GraceClientStore["fetchTrackLyricsCandidates"]>
  ) => this.runtime.fetchTrackLyricsCandidates(...args);
  async saveMemory(input: import("@grace/contracts").CreateMusicMemoryInput) {
    if (input.trackId && isLocalTrackId(input.trackId)) {
      const saved = await localLibrary.saveLocalMemory(input);
      this.localMemories = await localLibrary.loadLocalMemories();
      this.publish();
      return saved;
    }
    const track =
      this.state.tracks.find((track) => track.id === input.trackId) ?? this.state.currentTrack;
    if (!track) return null;
    const saved = await this.runtime.saveMemory(track, input.placeLabel ?? "", input.note ?? "");
    return saved ? (this.runtime.getSnapshot().memories[0] ?? null) : null;
  }
  getRecognitionTarget = () => {
    const id = this.getEnvIdForCapability("recognition");
    const api = this.runtime.getApiForCapability("recognition");
    return id && api
      ? {
          id,
          api,
          scopeTrack: (track: Track) => ({
            ...track,
            id: scopedTrackIdForEnvironment(
              id,
              track.id,
              this.runtime.getSnapshot().primaryEnvironmentId,
            ),
          }),
        }
      : null;
  };
  getImportTarget = () => {
    const snapshot = this.runtime.getSnapshot();
    return snapshot.primaryEnvironmentId
      ? { id: snapshot.primaryEnvironmentId, api: this.runtime.api, playlists: snapshot.playlists }
      : null;
  };
  resumeRecent = async (tracks: readonly Track[], index: number) => {
    const track = tracks[index];
    if (!track) return;
    if (track.id === this.state.currentTrack?.id) {
      this.togglePlay();
      return;
    }
    let position =
      this.localHistory.find((entry) => entry.trackId === track.id)?.lastPositionMs ?? 0;
    if (!isLocalTrackId(track.id)) {
      try {
        const origin = this.runtime.getTrackOrigin(track.id);
        const history = await this.runtime.getApiForTrack(track.id)?.getHistory(48);
        position =
          history?.entries.find((entry) => entry.trackId === origin.rawTrackId)?.lastPositionMs ??
          0;
      } catch {
        /* Play from the start when history is unavailable. */
      }
    }
    this.runtime.playQueue(tracks, index, "Recently played");
    if (position > 0) this.runtime.seek(position);
  };
  async importLocalFiles(input: FileList | ReadonlyArray<File | LocalFileInput>) {
    const result = await localLibrary.importFiles(input);
    this.localTracks = await localLibrary.loadTracks();
    await Promise.all(
      result.importedTracks.map(async (track) => {
        const lyrics = await localLibrary.readLyrics(track.id);
        if (lyrics) this.offline.saveLocalLyrics?.(track.id, JSON.stringify(lyrics));
      }),
    );
    this.runtime.setLocalTracks(
      this.localTracks,
      (id) => "grace-local://" + encodeURIComponent(id),
    );
    return result.importedTracks.length;
  }
  async pickLocalFolder() {
    const files = await pickLocalDirectoryFiles();
    return files ? this.importLocalFiles(files) : 0;
  }
  async removeLocalTrack(id: TrackId) {
    await localLibrary.removeTrack(id);
    this.localTracks = await localLibrary.loadTracks();
    this.runtime.setLocalTracks(
      await localLibrary.loadTracks(),
      (id) => "grace-local://" + encodeURIComponent(id),
    );
  }
  refreshFavorites = (envId?: EnvironmentId) =>
    envId ? this.runtime.syncEnvironment(envId) : this.runtime.syncAll();
  refreshHistory = () => this.runtime.syncAll();
  async connectWithPairCode(serverUrl: string | undefined, code: string, relay?: RelayConfig) {
    const connection = await exchangePairCode(serverUrl, code, undefined, relay);
    await this.applyCompletedPairConnection(connection);
  }
  async connectWithPairingLink(link: string) {
    const parsed = parsePairingLink(link);
    if (!parsed) throw new Error("Enter a valid Grace pairing link.");
    await this.connectWithPairCode(parsed.serverUrl, parsed.code, parsed.relay);
  }
  async connectWithToken(serverUrl: string | undefined, token: string, relay?: RelayConfig) {
    const connection = await connectWithBearerToken(serverUrl, token, relay);
    await this.applyCompletedPairConnection(connection);
  }
  async applyCompletedPairConnection(connection: RemoteEnvConnection) {
    await this.runtime.addEnvironment(connection.serverUrl, connection.token, {
      ...(connection.environmentId ? { environmentId: connection.environmentId } : {}),
      name: connection.name,
      ...(connection.relay ? { relay: connection.relay } : {}),
    });
  }
  probeRemoteServer = (...args: Parameters<GraceClientStore["probeServer"]>) =>
    this.runtime.probeServer(...args);
  private pairingPollTimer: ReturnType<typeof setInterval> | undefined;
  cancelPairingCode() {
    clearInterval(this.pairingPollTimer);
    this.pairingSession = null;
    this.publish();
  }
  async connectWithPairingCode(serverUrl?: string, relay?: RelayConfig) {
    this.cancelPairingCode();
    const challenge = await requestPairingCode(serverUrl, undefined, relay);
    this.pairingSession = challenge;
    this.publish();
    this.pairingPollTimer = setInterval(() => {
      void (async () => {
        if (this.pairingSession !== challenge) return;
        if (Date.now() >= challenge.expiresAtMs) {
          this.cancelPairingCode();
          this.reportStatusMessage("Pairing code expired.");
          return;
        }
        const result = await pollPairingCode(
          challenge.serverUrl,
          challenge.secret,
          challenge.relay,
        );
        if (this.pairingSession !== challenge) return;
        if (result.status === "approved") {
          this.cancelPairingCode();
          await this.applyCompletedPairConnection(result.connection);
        } else if (result.status === "expired") this.cancelPairingCode();
      })().catch(() => undefined);
    }, 2000);
  }
  disconnectRemote(envId?: EnvironmentId) {
    if (envId) this.runtime.removeEnvironment(envId);
    else this.runtime.disconnect();
    clearRemoteConnection(envId);
  }
  getOnDemandCoverUrl = (trackId: string | undefined) =>
    trackId
      ? (this.runtime.getCandidateCoverUrlForTrack(
          trackId as TrackId,
          this.state.onDemand[trackId]?.artworkUrl,
        ) ?? undefined)
      : undefined;
  setOfflinePolicy(policy: OfflinePolicy) {
    this.policy.setPolicy(policy);
  }
  clearSleepTimer() {
    clearTimeout(this.sleepTimeout);
    this.audio.setStopAtEndOfTrack(false);
    this.sleepTimerMode = "off";
    this.sleepTimerMinutes = null;
    this.sleepDeadlineMs = null;
    this.storage.removeItem("grace.sleepTimer.v1");
    this.publish();
  }
  setSleepTimer(setting: number | "end-of-track" | null) {
    this.clearSleepTimer();
    if (setting === null) return;
    if (setting === "end-of-track") {
      this.sleepTimerMode = setting;
      this.audio.setStopAtEndOfTrack(true);
    } else {
      this.sleepTimerMode = "countdown";
      setting = Number.isFinite(setting) ? Math.max(1, setting) : 1;
      this.sleepTimerMinutes = setting;
      this.sleepDeadlineMs = Date.now() + setting * 60000;
      this.sleepTimeout = setTimeout(() => this.finishSleepTimer(), setting * 60000);
    }
    this.storage.setItem(
      "grace.sleepTimer.v1",
      JSON.stringify({
        mode: this.sleepTimerMode,
        minutes: this.sleepTimerMinutes,
        deadlineMs: this.sleepDeadlineMs,
      }),
    );
    this.publish();
  }
  private finishSleepTimer() {
    if (this.runtime.getSnapshot().audio.isPlaying) this.runtime.togglePlayPause();
    this.clearSleepTimer();
  }
  private restoreSleepTimer() {
    try {
      const saved: unknown = JSON.parse(this.storage.getItem("grace.sleepTimer.v1") ?? "null");
      if (!saved || typeof saved !== "object") return;
      if ("mode" in saved && saved.mode === "end-of-track") {
        this.setSleepTimer("end-of-track");
        return;
      }
      if (
        "deadlineMs" in saved &&
        typeof saved.deadlineMs === "number" &&
        Number.isFinite(saved.deadlineMs) &&
        saved.deadlineMs > Date.now()
      ) {
        this.sleepTimerMode = "countdown";
        this.sleepDeadlineMs = saved.deadlineMs;
        this.sleepTimerMinutes =
          "minutes" in saved && typeof saved.minutes === "number"
            ? saved.minutes
            : Math.ceil((saved.deadlineMs - Date.now()) / 60000);
        this.sleepTimeout = setTimeout(
          () => this.finishSleepTimer(),
          saved.deadlineMs - Date.now(),
        );
        this.publish();
      }
    } catch {
      /* Invalid optional sleep preferences use defaults. */
    }
  }
}
export const gracePlayerStore = new GracePlayerStore();

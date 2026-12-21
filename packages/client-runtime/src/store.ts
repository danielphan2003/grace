// @effect-diagnostics globalTimers:off globalDate:off -- shared Grace reactive client store managing playback, sync, On Demand, lyrics, and offline pins.
import type {
  LibraryStats,
  LyricsDocument,
  MusicMemory,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  Track,
  TrackId,
} from "@grace/contracts";
import {
  applyTieredShuffle,
  DEFAULT_SHUFFLE_CONFIG,
  deterministicShuffle,
  type DomainRepeatMode,
  sanitizeShuffleConfig,
  type ShuffleConfig,
} from "@grace/domain";
import { GraceApiClient } from "./api.ts";
import { PlaybackClock, type PlaybackClockSnapshot } from "./clock.ts";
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
  DEFAULT_LYRICS_PREFS,
  isOnDemandTrackId,
  type LyricsDisplayPrefs,
  type OnDemandCatalogSong,
  type OnDemandEntry,
  parseTrack,
  parseWsServerMessage,
} from "./parsers.ts";
import { nextReconnectDelayMs } from "./reconnect.ts";
import { foldSearchText } from "./search.ts";

const DEFAULT_GRACE_SERVER_URL = "https://grace.c-137.me";

const normalizeGraceServerUrl = (url: string): string => {
  const trimmed = url.trim().replace(/\/+$/u, "");
  if (trimmed.toLowerCase() === "https://music.c-137.me") {
    return DEFAULT_GRACE_SERVER_URL;
  }
  return trimmed;
};
const STORAGE_CONNECTION = "grace.connection.v1";
const STORAGE_CATALOG = "grace.catalog.v1";
const STORAGE_CURSOR = "grace.cursor.v1";
const STORAGE_FAVORITES = "grace.favorites.v1";
const STORAGE_FAVORITE_TIMESTAMPS = "grace.favoriteTimestamps.v1";
const STORAGE_LYRICS_PREFS = "grace.lyricsPrefs.v1";
const STORAGE_SHUFFLE_CONFIG = "grace.shuffleConfig.v1";
const STORAGE_REPLAY_GAIN = "grace.replayGain.v1";
const STORAGE_CELLULAR_LOSSLESS = "grace.cellular.lossless.v1";
const STORAGE_PLAYBACK = "grace.playback.v1";
const STORAGE_RECENT = "grace.recent.v1";
const STORAGE_PIN_REVISIONS = "grace.pinRevisions.v1";
const STORAGE_PENDING_FAVORITES = "grace.pendingFavorites.v1";
const STORAGE_PENDING_PLAYS = "grace.pendingPlays.v1";

interface PendingPlayEvent {
  readonly trackId: TrackId;
  readonly positionMs: number;
}

const MAX_PENDING_PLAYS = 100;

export interface GraceClientSnapshot {
  readonly connected: boolean;
  readonly serverUrl: string;
  readonly syncStatus: "idle" | "syncing" | "live" | "offline" | "error";
  readonly statusMessage: string | null;
  readonly tracks: ReadonlyArray<Track>;
  readonly stats: LibraryStats | null;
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
  readonly shuffleConfig: ShuffleConfig;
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
}

const normalizeOnDemandId = (id: string): TrackId =>
  (isOnDemandTrackId(id) ? id : `od_${id}`) as TrackId;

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

const indexTracks = (tracks: ReadonlyArray<Track>): ReadonlyMap<TrackId, string> => {
  const map = new Map<TrackId, string>();
  for (const track of tracks) {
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

export class GraceClientStore {
  readonly api: GraceApiClient;
  readonly clock: PlaybackClock;

  private readonly storage: GraceStorageHost;
  private readonly audio: GraceAudioHost;
  private readonly offline: GraceOfflineHost | undefined;
  private readonly isNetworkMetered: (() => boolean) | undefined;
  private readonly createWebSocket: GraceClientStoreOptions["createWebSocket"];
  private connection: GraceConnectionConfig | null = null;
  private syncCursor = 0;
  private listeners = new Set<() => void>();
  private state: GraceClientSnapshot;
  private unsubAudio: (() => void) | null = null;
  private unsubRemote: (() => void) | null = null;
  private upgradeTimers = new Map<string, unknown>();
  private ws: ReturnType<NonNullable<GraceClientStoreOptions["createWebSocket"]>> | null = null;
  private wsReconnectTimer: unknown;
  private wsAttempt = 0;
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

  constructor(options: GraceClientStoreOptions) {
    this.storage = options.storage;
    this.audio = options.audio;
    this.offline = options.offline;
    this.isNetworkMetered = options.isNetworkMetered;
    this.createWebSocket = options.createWebSocket;

    const savedConnection = readJson<GraceConnectionConfig>(this.storage, STORAGE_CONNECTION);
    if (savedConnection && savedConnection.serverUrl && savedConnection.token) {
      const normalizedServer = normalizeGraceServerUrl(savedConnection.serverUrl);
      this.connection = { ...savedConnection, serverUrl: normalizedServer };
      if (normalizedServer !== savedConnection.serverUrl) {
        this.storage.setItem(STORAGE_CONNECTION, JSON.stringify(this.connection));
      }
    }

    const httpHost: GraceHttpHost = {
      getConnection: () => this.connection,
      fetch: options.fetch,
    };
    this.api = new GraceApiClient(httpHost);

    const savedTracksRaw = readJson<ReadonlyArray<unknown>>(this.storage, STORAGE_CATALOG);
    const savedTracks: Array<Track> = [];
    if (Array.isArray(savedTracksRaw)) {
      for (const raw of savedTracksRaw) {
        try {
          savedTracks.push(parseTrack(raw));
        } catch {
          // Ignore stale cached tracks.
        }
      }
    }
    const savedCursor = readJson<number>(this.storage, STORAGE_CURSOR);
    if (typeof savedCursor === "number" && Number.isInteger(savedCursor) && savedCursor >= 0) {
      this.syncCursor = savedCursor;
    }

    const savedFavs = readJson<ReadonlyArray<string>>(this.storage, STORAGE_FAVORITES) ?? [];
    const savedFavTimestampsRaw =
      readJson<Record<string, unknown>>(this.storage, STORAGE_FAVORITE_TIMESTAMPS) ?? {};
    const savedFavTimestamps = new Map<TrackId, number>();
    for (const [key, val] of Object.entries(savedFavTimestampsRaw)) {
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        savedFavTimestamps.set(key as TrackId, Math.round(val));
      }
    }
    const savedShuffleConfig = sanitizeShuffleConfig(
      readJson<unknown>(this.storage, STORAGE_SHUFFLE_CONFIG),
    );
    const savedRecent = readJson<ReadonlyArray<string>>(this.storage, STORAGE_RECENT) ?? [];
    const savedLyricsPrefs = readJson<Partial<LyricsDisplayPrefs>>(
      this.storage,
      STORAGE_LYRICS_PREFS,
    );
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
        ? Math.max(-10_000, Math.min(10_000, Math.round(savedPlayback.lyricsOffsetMs)))
        : 0;
    this.unshuffledQueue = restoredQueue;

    const pinned = new Set<TrackId>(
      (this.offline?.listPinnedTrackIds() ?? []) as ReadonlyArray<TrackId>,
    );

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
      connected: this.connection !== null,
      serverUrl:
        this.connection?.serverUrl ??
        (options.defaultServerUrl
          ? normalizeGraceServerUrl(options.defaultServerUrl)
          : DEFAULT_GRACE_SERVER_URL),
      syncStatus: "idle",
      statusMessage: null,
      tracks: savedTracks,
      stats: null,
      favoriteIds: new Set(savedFavs as ReadonlyArray<TrackId>),
      favoriteAddedAtMs: savedFavTimestamps,
      recentTrackIds: savedRecent as ReadonlyArray<TrackId>,
      memories: [],
      pinnedTrackIds: pinned,
      pinningTrackIds: new Set(),
      queue: initialQueue,
      queueIndex: initialIndex,
      queueSourceLabel: savedPlayback?.queueSourceLabel ?? "",
      currentTrack: initialCurrentTrack,
      audio: initialAudio,
      shuffle: restoredShuffle,
      shuffleConfig: savedShuffleConfig,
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
      lyricsPrefs: { ...DEFAULT_LYRICS_PREFS, ...savedLyricsPrefs },
      searchIndex: indexTracks(savedTracks),
    };

    this.clock = new PlaybackClock(() => ({
      isPlaying: this.state.audio.isPlaying,
      appVisible: true,
      positionMs: this.state.audio.positionMs,
      playbackRate: 1,
      lyrics: this.state.lyrics,
      lyricsOffsetMs: this.state.lyricsOffsetMs,
    }));

    this.audio.setReplayGainMode(replayGainMode);
    this.audio.setRepeatMode?.(restoredRepeat);
    if (hasLiveNativePlayback) {
      // Native playback service is already alive in this process (e.g. after Activity recreation
      // or swipe-from-Recents): reattach seamlessly without clobbering or pausing live audio.
      if (initialCurrentTrack) {
        void this.loadLyricsForTrack(initialCurrentTrack);
      }
      if (initialIndex !== restoredIndex) {
        this.persistPlayback();
      }
      if (initialAudio.isPlaying) {
        this.prewarmAdjacentTracks();
      }
    } else if (restoredQueue.length > 0 && restoredIndex >= 0 && this.connection !== null) {
      this.audio.setQueue(
        restoredQueue.map((t) => this.toAudioTrackRef(t)),
        restoredIndex,
        0,
        false,
      );
      this.nativeQueueLoaded = true;
      const current = restoredQueue[restoredIndex];
      if (current) void this.loadLyricsForTrack(current);
    }
    this.unsubAudio = this.audio.subscribe((audioSnapshot) => {
      this.handleAudioSnapshot(audioSnapshot);
    });
    this.unsubRemote =
      this.audio.subscribeRemoteCommand?.((command) => {
        if (command === "next") this.next();
        else if (command === "previous") this.previous();
        else if (command === "toggleFavorite" && this.state.currentTrack) {
          void this.toggleFavorite(this.state.currentTrack.id);
        }
      }) ?? null;
  }

  getSnapshot = (): GraceClientSnapshot => this.state;

  getClockSnapshot = (): PlaybackClockSnapshot => this.clock.getClockSnapshot();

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
    this.disconnectLive();
    clearTimeout(this.pushQueueTimer);
    this.pushQueueTimer = undefined;
    clearTimeout(this.pushQueueStateTimer);
    this.pushQueueStateTimer = undefined;
    for (const timer of this.upgradeTimers.values()) clearInterval(timer);
    this.upgradeTimers.clear();
  }

  private emit(patch: Partial<GraceClientSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
    this.clock.refresh();
  }

  private handleAudioSnapshot(snapshot: GraceAudioSnapshot): void {
    const prevTrackId = this.state.currentTrack?.id ?? null;
    let nextIndex = this.state.queueIndex;
    let nextTrack = this.state.currentTrack;

    if (this.pendingTrackGuard) {
      if (
        snapshot.activeTrackId === this.pendingTrackGuard.trackId ||
        (snapshot.activeTrackId !== null &&
          this.pendingTrackGuard.previousTrackId !== null &&
          snapshot.activeTrackId !== this.pendingTrackGuard.previousTrackId)
      ) {
        this.pendingTrackGuard = null;
      } else if (Date.now() < this.pendingTrackGuard.untilMs) {
        // Ignore stale in-flight ticks from the previous track while native ExoPlayer switches queues.
        this.emit({
          audio: {
            ...snapshot,
            activeTrackId: this.pendingTrackGuard.trackId,
            currentIndex: this.state.queueIndex,
          },
        });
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
    const playingChanged = snapshot.isPlaying !== this.state.audio.isPlaying;
    this.emit({
      audio: snapshot,
      queueIndex: nextIndex,
      currentTrack: nextTrack,
    });

    if (trackChanged && nextTrack) {
      this.persistPlayback();
      void this.loadLyricsForTrack(nextTrack);
      if (snapshot.isPlaying) {
        this.prewarmAdjacentTracks();
      }
      this.schedulePushQueueState();
    } else if (playingChanged) {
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

  setConnection(config: GraceConnectionConfig): void {
    const normalized: GraceConnectionConfig = {
      ...config,
      serverUrl: normalizeGraceServerUrl(config.serverUrl),
    };
    this.connection = normalized;
    this.storage.setItem(STORAGE_CONNECTION, JSON.stringify(normalized));
    this.emit({ connected: true, serverUrl: normalized.serverUrl, statusMessage: null });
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
    const prev = this.connection;
    this.connection = { serverUrl: cleanUrl, token: cleanToken };
    try {
      await this.api.getStats();
      this.setConnection({ serverUrl: cleanUrl, token: cleanToken });
    } catch (error) {
      this.connection = prev;
      const msg = error instanceof Error ? error.message : "Could not connect to Grace.";
      this.emit({ statusMessage: msg });
      throw error;
    }
  }

  disconnect(): void {
    const hadConnection = this.connection !== null;
    if (hadConnection) {
      void this.api.logout();
    }
    this.disconnectLive();
    clearTimeout(this.pushQueueTimer);
    this.pushQueueTimer = undefined;
    clearTimeout(this.pushQueueStateTimer);
    this.pushQueueStateTimer = undefined;
    this.connection = null;
    this.syncCursor = 0;
    this.queueRevision = 0;
    this.queueMembershipRevision = 0;
    this.prewarmedUrls.clear();
    this.nativeQueueLoaded = false;
    this.pinRevisions = {};
    this.pendingFavorites = {};
    this.pendingPlays = [];
    this.unshuffledQueue = [];
    this.storage.removeItem(STORAGE_CONNECTION);
    this.storage.removeItem(STORAGE_CATALOG);
    this.storage.removeItem(STORAGE_CURSOR);
    this.storage.removeItem(STORAGE_FAVORITES);
    this.storage.removeItem(STORAGE_FAVORITE_TIMESTAMPS);
    this.storage.removeItem(STORAGE_PLAYBACK);
    this.storage.removeItem(STORAGE_RECENT);
    this.storage.removeItem(STORAGE_PIN_REVISIONS);
    this.storage.removeItem(STORAGE_PENDING_FAVORITES);
    this.storage.removeItem(STORAGE_PENDING_PLAYS);
    this.audio.pause();
    this.audio.setQueue([], 0, 0, false);
    this.audio.clearAuth?.();
    void this.offline?.clearAllPins?.();
    this.emit({
      connected: false,
      syncStatus: "idle",
      tracks: [],
      favoriteIds: new Set(),
      favoriteAddedAtMs: new Map(),
      recentTrackIds: [],
      pinnedTrackIds: new Set(),
      pinningTrackIds: new Set(),
      queue: [],
      queueIndex: -1,
      queueSourceLabel: "",
      currentTrack: null,
      lyrics: null,
      lyricsStatus: "idle",
      searchIndex: new Map(),
      statusMessage: null,
    });
  }

  private getRemoteCoverUrl(track: Track | null, width = 512): string | null {
    if (!track) return null;
    if (isOnDemandTrackId(track.id)) {
      const hash = track.coverHash;
      if (hash && !/^(https?:\/\/|\/)/iu.test(hash)) {
        return this.api.coverUrl(hash, width);
      }
      const entry = this.state.onDemand[track.id];
      const rawUrl = entry?.artworkUrl ?? hash;
      return this.api.onDemandCoverUrl(rawUrl);
    }
    return this.api.coverUrl(track.coverHash, width);
  }

  getTrackCoverUrl(track: Track | null, width = 512): string | null {
    if (!track) return null;
    const localCover = this.offline?.getLocalCoverUri?.(track.id) ?? null;
    if (localCover) return localCover;
    return this.getRemoteCoverUrl(track, width);
  }

  isTrackStreamingOpus(track: Track): boolean {
    if (this.offline?.isTrackPinned(track.id)) return false;
    return this.shouldUseMeteredOpus(track);
  }

  private shouldUseMeteredOpus(track: Track): boolean {
    if (this.state.cellularLossless) return false;
    if (!(this.isNetworkMetered?.() ?? false)) return false;
    return !isOnDemandTrackId(track.id);
  }

  private toAudioTrackRef(
    track: Track,
    options?: { readonly forceLossless?: boolean },
  ): GraceAudioTrackRef {
    const localUri = options?.forceLossless
      ? null
      : (this.offline?.getLocalAudioUri(track.id) ?? null);
    let streamUrl: string;
    if (localUri) {
      streamUrl = localUri;
    } else if (isOnDemandTrackId(track.id)) {
      const entry = this.state.onDemand[track.id];
      const ytId = entry?.youtubeVideoId ?? (track.id.startsWith("yt_") ? track.id.slice(3) : "");
      streamUrl = ytId ? this.api.onDemandStreamUrl(ytId) : this.api.streamUrl(track.id);
    } else if (!options?.forceLossless && this.shouldUseMeteredOpus(track)) {
      streamUrl = this.api.streamUrl(track.id, "opus", 128);
    } else {
      streamUrl = this.api.streamUrl(track.id);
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
      coverUrl: this.getTrackCoverUrl(track, 512),
      authHeader: this.api.getAuthHeader(),
      replayGainDb,
      replayGainPeak,
      isFavorite: this.state.favoriteIds.has(track.id),
    };
  }

  private prewarmSingleTrack(track: Track | undefined): void {
    if (!track || isOnDemandTrackId(track.id)) return;
    if (this.offline?.isTrackPinned(track.id)) return;

    const format = this.shouldUseMeteredOpus(track) ? "opus" : undefined;
    const url = this.api.streamUrl(track.id, format, 128);
    if (this.prewarmedUrls.has(url)) return;
    this.prewarmedUrls.add(url);
    if (this.prewarmedUrls.size > 24) {
      const oldest = this.prewarmedUrls.values().next().value;
      if (oldest !== undefined) this.prewarmedUrls.delete(oldest);
    }
    void this.api.prewarmTrack(track.id, format, 128).catch(() => {
      this.prewarmedUrls.delete(url);
    });
    this.audio.prewarmUrl?.(url, this.api.getAuthHeader() ?? "");
  }

  private prewarmAdjacentTracks(): void {
    if (!this.connection || this.disposed) return;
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
    if (prevIndex >= 0 && prevIndex !== nextIndex) {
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

  private async recordPlayWithReplay(trackId: TrackId, positionMs: number): Promise<void> {
    const cleanPos = Math.max(0, Math.round(positionMs));
    try {
      await this.api.recordPlay(trackId, cleanPos);
    } catch {
      this.pendingPlays.push({ trackId, positionMs: cleanPos });
      if (this.pendingPlays.length > MAX_PENDING_PLAYS) {
        this.pendingPlays = this.pendingPlays.slice(-MAX_PENDING_PLAYS);
      }
      this.persistPendingPlays();
    }
  }

  private async flushOfflineReplayQueue(): Promise<void> {
    const favEntries = Object.entries(this.pendingFavorites);
    for (const [trackId, favorite] of favEntries) {
      try {
        await this.api.setFavorite(trackId as TrackId, favorite);
        delete this.pendingFavorites[trackId];
        this.persistPendingFavorites();
      } catch {
        // Keep failed mutations queued for the next reconnect.
      }
    }

    while (this.pendingPlays.length > 0) {
      const nextPlay = this.pendingPlays[0]!;
      try {
        await this.api.recordPlay(nextPlay.trackId, nextPlay.positionMs);
        this.pendingPlays.shift();
        this.persistPendingPlays();
      } catch {
        break;
      }
    }
  }

  private mergePendingFavorites(serverFavs: ReadonlyArray<TrackId>): Set<TrackId> {
    const added: Array<TrackId> = [];
    const removed = new Set<TrackId>();
    for (const [trackId, favorite] of Object.entries(this.pendingFavorites)) {
      if (favorite) added.push(trackId as TrackId);
      else removed.add(trackId as TrackId);
    }
    const merged = new Set<TrackId>(added);
    for (const id of serverFavs) {
      if (!removed.has(id)) merged.add(id);
    }
    return merged;
  }

  private async pinTrackAssets(track: Track): Promise<void> {
    if (!this.offline) return;
    await this.offline.pinTrack(this.toAudioTrackRef(track, { forceLossless: true }));
    const remoteCover = this.getRemoteCoverUrl(track, 512);
    const sidecars: Array<Promise<unknown>> = [];
    if (remoteCover && this.offline.pinCover) {
      sidecars.push(
        this.offline
          .pinCover(track.id, remoteCover, this.api.getAuthHeader() ?? "")
          .catch(() => {}),
      );
    }
    if (this.offline.saveLocalLyrics) {
      const saveLocalLyrics = this.offline.saveLocalLyrics;
      sidecars.push(
        (isOnDemandTrackId(track.id)
          ? this.api.getOnDemandLyrics({
              trackId: track.id,
              artist: track.artist,
              title: track.title,
              album: track.album,
              durationMs: track.durationMs,
            })
          : this.api.getLyrics(track.id)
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

  private async reconcilePinRevisions(byId: ReadonlyMap<TrackId, Track>): Promise<void> {
    if (!this.offline || this.state.pinnedTrackIds.size === 0) return;
    const pinnedSnapshot = [...this.state.pinnedTrackIds];
    const removedIds: Array<TrackId> = [];
    let revChanged = false;

    for (const id of pinnedSnapshot) {
      const track = byId.get(id);
      if (!track) {
        if (!isOnDemandTrackId(id)) {
          await this.offline.unpinTrack(id).catch(() => {});
          removedIds.push(id);
          delete this.pinRevisions[id];
          revChanged = true;
        }
        continue;
      }
      const expectedRev = audioRevisionOf(track);
      const recordedRev = this.pinRevisions[id];
      if (!recordedRev) {
        this.pinRevisions[id] = expectedRev;
        revChanged = true;
      } else if (recordedRev !== expectedRev && !this.state.pinningTrackIds.has(id)) {
        try {
          await this.pinTrackAssets(track);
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
    if (!this.connection || this.applyingRemoteQueue || this.disposed) return;
    clearTimeout(this.pushQueueTimer);
    clearTimeout(this.pushQueueStateTimer);
    this.pushQueueStateTimer = undefined;
    this.pushQueueTimer = setTimeout(() => {
      this.pushQueueTimer = undefined;
      if (!this.connection || this.applyingRemoteQueue || this.disposed) return;
      const trackIds: Array<TrackId> = [];
      let mappedIndex = -1;
      for (let i = 0; i < this.state.queue.length; i += 1) {
        const track = this.state.queue[i]!;
        if (isOnDemandTrackId(track.id) && !this.state.tracks.some((t) => t.id === track.id)) {
          continue;
        }
        if (i === this.state.queueIndex) {
          mappedIndex = trackIds.length;
        }
        trackIds.push(track.id);
      }
      this.inFlightQueuePushCount += 1;
      void this.api
        .putQueue({
          trackIds,
          currentIndex: mappedIndex,
          positionMs: Math.max(0, Math.round(this.state.audio.positionMs)),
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
    if (
      !this.connection ||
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
      if (
        !this.connection ||
        this.applyingRemoteQueue ||
        this.disposed ||
        this.queueRevision <= 0
      ) {
        return;
      }
      this.inFlightQueueStatePushCount += 1;
      void this.api
        .patchQueueState({
          baseRevision: this.queueRevision,
          currentIndex: this.state.queueIndex,
          positionMs: Math.max(0, Math.round(this.state.audio.positionMs)),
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
        void this.loadLyricsForTrack(nextTrack);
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
      void this.api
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
        void this.loadLyricsForTrack(nextTrack);
      }
    } finally {
      this.applyingRemoteQueue = false;
    }
  }

  async syncAll(): Promise<void> {
    if (!this.connection) return;
    this.emit({ syncStatus: "syncing" });
    try {
      await this.flushOfflineReplayQueue();

      const byId = new Map<TrackId, Track>();
      for (const track of this.state.tracks) byId.set(track.id, track);

      let cursor = this.syncCursor;
      let hasMore = true;
      let pages = 0;
      while (hasMore && pages < 50) {
        const delta = await this.api.syncDelta(cursor, 200);
        for (const track of delta.upsertedTracks) byId.set(track.id, track);
        for (const removedId of delta.removedTrackIds) byId.delete(removedId);
        cursor = delta.cursor;
        hasMore = delta.hasMore;
        pages += 1;
      }

      const [serverFavoritesPayload, history, stats, remoteQueue] = await Promise.all([
        this.api.getFavoritesWithTimestamps().catch(() => ({
          trackIds: [...this.state.favoriteIds],
          favoritedAtMs: Object.fromEntries(this.state.favoriteAddedAtMs.entries()),
        })),
        this.api.getHistory(24).catch(() => ({ entries: [] })),
        this.api.getStats().catch(() => this.state.stats),
        this.api.getQueue().catch(() => null),
      ]);

      const mergedFavorites = this.mergePendingFavorites(serverFavoritesPayload.trackIds);
      const nextFavTimestamps = new Map<TrackId, number>();
      for (const id of mergedFavorites) {
        const serverTs = serverFavoritesPayload.favoritedAtMs[id];
        const existingTs = this.state.favoriteAddedAtMs.get(id);
        if (typeof serverTs === "number" && serverTs > 0) {
          nextFavTimestamps.set(id, serverTs);
        } else if (existingTs !== undefined && existingTs > 0) {
          nextFavTimestamps.set(id, existingTs);
        }
      }
      const tracks = [...byId.values()].sort((a, b) => a.title.localeCompare(b.title));
      const recentIds = history.entries.map((e) => e.trackId);
      this.syncCursor = cursor;
      this.storage.setItem(STORAGE_CURSOR, String(cursor));
      this.storage.setItem(STORAGE_CATALOG, JSON.stringify(tracks));
      this.storage.setItem(STORAGE_FAVORITES, JSON.stringify([...mergedFavorites]));
      this.storage.setItem(
        STORAGE_FAVORITE_TIMESTAMPS,
        JSON.stringify(Object.fromEntries(nextFavTimestamps.entries())),
      );
      if (recentIds.length > 0) {
        this.storage.setItem(STORAGE_RECENT, JSON.stringify(recentIds));
      }

      this.emit({
        tracks,
        stats,
        favoriteIds: mergedFavorites,
        favoriteAddedAtMs: nextFavTimestamps,
        recentTrackIds: recentIds.length > 0 ? recentIds : this.state.recentTrackIds,
        searchIndex: indexTracks(tracks),
        syncStatus: this.ws ? "live" : "idle",
        statusMessage: null,
      });

      if (remoteQueue) {
        this.applyRemoteQueue(remoteQueue, byId);
      }
      void this.reconcilePinRevisions(byId);

      if (!this.ws && this.createWebSocket && !this.disposed) {
        void this.connectLive();
      }
    } catch (error) {
      this.emit({
        syncStatus: "offline",
        statusMessage: error instanceof Error ? error.message : "Sync failed",
      });
      if (!this.ws && !this.wsReconnectTimer && this.createWebSocket && !this.disposed) {
        this.scheduleLiveReconnect();
      }
    }
  }

  private scheduleLiveReconnect(): void {
    if (!this.connection || !this.createWebSocket || this.disposed || this.wsReconnectTimer) {
      return;
    }
    const delay = Math.min(nextReconnectDelayMs(this.wsAttempt), 15_000);
    this.wsAttempt += 1;
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = undefined;
      void this.connectLive();
    }, delay);
  }

  async connectLive(): Promise<void> {
    if (!this.connection || !this.createWebSocket || this.disposed) return;
    const wasOffline = this.state.syncStatus === "offline" || this.state.syncStatus === "error";
    this.disconnectLive();
    try {
      const ticket = await this.api.requestWsTicket();
      if (this.disposed) return;
      const ws = this.createWebSocket(this.api.wsUrl(ticket));
      this.ws = ws;
      this.wsAttempt = 0;
      this.emit({ syncStatus: "live" });
      if (wasOffline) {
        void this.syncAll();
      }
      ws.addEventListener("message", (event) => {
        try {
          const msg = parseWsServerMessage(JSON.parse(String(event.data)));
          if (msg._tag === "Hello") {
            this.applyRemoteQueue(msg.queue);
          } else if (msg._tag === "LibraryUpdated") {
            void this.syncAll();
          } else if (msg._tag === "FavoritesUpdated") {
            const merged = this.mergePendingFavorites(msg.trackIds);
            this.storage.setItem(STORAGE_FAVORITES, JSON.stringify([...merged]));
            this.emit({ favoriteIds: merged });
          } else if (msg._tag === "QueueUpdated") {
            this.applyRemoteQueue(msg.queue);
          } else if (msg._tag === "QueueStateUpdated") {
            this.applyRemoteQueueState(msg.state);
          }
        } catch {
          // Ignore malformed WS frame.
        }
      });
      const onDisconnect = () => {
        if (this.ws !== ws || this.disposed) return;
        this.ws = null;
        this.emit({ syncStatus: "offline" });
        this.scheduleLiveReconnect();
      };
      ws.addEventListener("close", onDisconnect);
      ws.addEventListener("error", onDisconnect);
    } catch {
      this.emit({ syncStatus: "offline" });
      this.scheduleLiveReconnect();
    }
  }

  disconnectLive(): void {
    clearTimeout(this.wsReconnectTimer);
    this.wsReconnectTimer = undefined;
    if (this.ws) {
      const active = this.ws;
      this.ws = null;
      try {
        active.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  private shuffleTracksWithConfig(
    tracks: ReadonlyArray<Track>,
    seed: number,
  ): ReadonlyArray<Track> {
    if (tracks.length <= 1) return tracks;
    if (this.state.shuffleConfig.mode === "tiered") {
      return applyTieredShuffle(tracks, {
        config: this.state.shuffleConfig,
        favoriteIds: this.state.favoriteIds,
        favoriteAddedAtMs: this.state.favoriteAddedAtMs,
        seed,
        nowMs: Date.now(),
      });
    }
    return deterministicShuffle(tracks, seed);
  }

  playQueue(
    tracks: ReadonlyArray<Track>,
    startIndex: number,
    sourceLabel = "Library",
    autoPlay = true,
  ): void {
    if (tracks.length === 0) return;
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
    });

    const refs = effectiveQueue.map((t) => this.toAudioTrackRef(t));
    this.audio.setQueue(refs, effectiveIndex, 0, autoPlay);
    this.nativeQueueLoaded = true;
    this.persistPlayback();
    this.schedulePushQueue();
    if (autoPlay) this.prewarmAdjacentTracks();
    if (currentTrack) {
      void this.loadLyricsForTrack(currentTrack);
    }
  }

  playShuffledQueue(tracks: ReadonlyArray<Track>, sourceLabel = "Library", autoPlay = true): void {
    if (tracks.length === 0) return;
    this.shuffleSeed += 1;
    this.unshuffledQueue = tracks;
    const effectiveQueue = this.shuffleTracksWithConfig(tracks, this.shuffleSeed);
    const currentTrack = effectiveQueue[0] ?? null;
    this.lastRecordedTrackId = null;
    this.pendingTrackGuard = currentTrack
      ? {
          trackId: currentTrack.id,
          previousTrackId: this.state.currentTrack?.id ?? null,
          untilMs: Date.now() + 1_500,
        }
      : null;
    this.emit({
      shuffle: true,
      queue: effectiveQueue,
      queueIndex: 0,
      queueSourceLabel: sourceLabel,
      currentTrack,
    });

    const refs = effectiveQueue.map((t) => this.toAudioTrackRef(t));
    this.audio.setQueue(refs, 0, 0, autoPlay);
    this.nativeQueueLoaded = true;
    this.persistPlayback();
    this.schedulePushQueue();
    if (autoPlay) this.prewarmAdjacentTracks();
    if (currentTrack) {
      void this.loadLyricsForTrack(currentTrack);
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
        this.state.audio.positionMs,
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

  jumpToQueueIndex(index: number): void {
    if (index < 0 || index >= this.state.queue.length) return;
    const currentTrack = this.state.queue[index] ?? null;
    this.pendingTrackGuard = currentTrack
      ? {
          trackId: currentTrack.id,
          previousTrackId: this.state.currentTrack?.id ?? null,
          untilMs: Date.now() + 1_500,
        }
      : null;
    this.emit({ queueIndex: index, currentTrack });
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
    if (currentTrack) void this.loadLyricsForTrack(currentTrack);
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
      if (nextTrack) void this.loadLyricsForTrack(nextTrack);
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
    if (!this.connection) return;
    try {
      const memories = await this.api.getMemories();
      this.emit({ memories });
    } catch {
      // Keep cached memories when offline.
    }
  }

  async saveMemory(track: Track, placeLabel: string, note: string): Promise<boolean> {
    if (!this.connection) return false;
    try {
      const place = placeLabel.trim();
      const trimmedNote = note.trim();
      const created = await this.api.createMemory({
        ...(isOnDemandTrackId(track.id) ? {} : { trackId: track.id }),
        recognizedTitle: track.title,
        recognizedArtist: track.artist,
        ...(place.length > 0 ? { placeLabel: place } : {}),
        ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
        source: "playback",
      });
      this.emit({ memories: [created, ...this.state.memories] });
      return true;
    } catch (error) {
      this.emit({
        statusMessage: error instanceof Error ? error.message : "Could not save memory",
      });
      return false;
    }
  }

  async deleteMemory(id: MusicMemory["id"]): Promise<void> {
    if (!this.connection) return;
    const prev = this.state.memories;
    this.emit({ memories: prev.filter((m) => m.id !== id) });
    try {
      await this.api.deleteMemory(id);
    } catch {
      this.emit({ memories: prev });
    }
  }

  async startSonicRadio(seed: Track): Promise<void> {
    if (!this.connection || isOnDemandTrackId(seed.id)) {
      this.playQueue([seed], 0, "Radio", true);
      return;
    }
    try {
      const res = await this.api.getSimilarTracks(seed.id, 25);
      const unique = [seed, ...res.tracks.filter((t) => t.id !== seed.id)];
      this.playQueue(unique, 0, `Radio · ${seed.title}`, true);
    } catch {
      this.playQueue([seed], 0, `Radio · ${seed.title}`, true);
    }
  }

  async clearOfflinePins(): Promise<void> {
    await this.offline?.clearAllPins?.();
    this.pinRevisions = {};
    this.storage.removeItem(STORAGE_PIN_REVISIONS);
    this.emit({ pinnedTrackIds: new Set(), pinningTrackIds: new Set() });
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
      this.playQueue(this.state.tracks, 0, "Songs", true);
    }
  }

  seek(positionMs: number): void {
    this.audio.seek(Math.max(0, Math.round(positionMs)));
    this.schedulePushQueueState();
  }

  next(): void {
    if (this.state.queue.length === 0) return;
    if (this.state.queueIndex + 1 < this.state.queue.length) {
      const target = this.state.queue[this.state.queueIndex + 1];
      if (target) {
        this.pendingTrackGuard = {
          trackId: target.id,
          previousTrackId: this.state.currentTrack?.id ?? null,
          untilMs: Date.now() + 1_500,
        };
      }
      this.audio.next();
    } else if (this.state.repeatMode === "all" && this.state.queue.length > 0) {
      this.jumpToQueueIndex(0);
    }
  }

  previous(): void {
    if (this.state.audio.positionMs > 3_000) {
      this.audio.seek(0);
    } else if (this.state.queueIndex > 0) {
      const target = this.state.queue[this.state.queueIndex - 1];
      if (target) {
        this.pendingTrackGuard = {
          trackId: target.id,
          previousTrackId: this.state.currentTrack?.id ?? null,
          untilMs: Date.now() + 1_500,
        };
      }
      this.audio.previous();
    } else if (this.state.repeatMode === "all" && this.state.queue.length > 1) {
      this.jumpToQueueIndex(this.state.queue.length - 1);
    } else {
      this.audio.seek(0);
    }
  }

  toggleShuffle(): void {
    const nextShuffle = !this.state.shuffle;
    this.shuffleSeed += 1;
    const current = this.state.currentTrack;
    if (!current || this.state.queue.length <= 1) {
      this.emit({ shuffle: nextShuffle });
      return;
    }
    let nextQueue: ReadonlyArray<Track>;
    let nextIndex: number;
    if (nextShuffle) {
      const rest = this.state.queue.filter((t) => t.id !== current.id);
      nextQueue = [current, ...this.shuffleTracksWithConfig(rest, this.shuffleSeed)];
      nextIndex = 0;
    } else {
      const base = this.unshuffledQueue.length > 0 ? this.unshuffledQueue : this.state.queue;
      nextQueue = base;
      nextIndex = Math.max(
        0,
        base.findIndex((t) => t.id === current.id),
      );
    }
    this.emit({ shuffle: nextShuffle, queue: nextQueue, queueIndex: nextIndex });
    this.syncUpcomingAudioQueue(nextQueue, nextIndex);
    this.persistPlayback();
    this.schedulePushQueue();
    if (this.state.audio.isPlaying) this.prewarmAdjacentTracks();
  }

  updateShuffleConfig(config: ShuffleConfig): void {
    const sanitized = sanitizeShuffleConfig(config ?? DEFAULT_SHUFFLE_CONFIG);
    this.storage.setItem(STORAGE_SHUFFLE_CONFIG, JSON.stringify(sanitized));
    const current = this.state.currentTrack;
    if (this.state.shuffle && current && this.state.queue.length > 1) {
      this.shuffleSeed += 1;
      const base = this.unshuffledQueue.length > 0 ? this.unshuffledQueue : this.state.queue;
      const rest = base.filter((t) => t.id !== current.id);
      const nextQueue = [
        current,
        ...applyTieredShuffle(rest, {
          config: sanitized,
          favoriteIds: this.state.favoriteIds,
          favoriteAddedAtMs: this.state.favoriteAddedAtMs,
          seed: this.shuffleSeed,
          nowMs: Date.now(),
        }),
      ];
      this.emit({ shuffleConfig: sanitized, queue: nextQueue, queueIndex: 0 });
      this.syncUpcomingAudioQueue(nextQueue, 0);
      this.persistPlayback();
      this.schedulePushQueue();
      if (this.state.audio.isPlaying) this.prewarmAdjacentTracks();
      return;
    }
    this.emit({ shuffleConfig: sanitized });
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
    const shouldFavorite = !this.state.favoriteIds.has(trackId);
    const next = shouldFavorite
      ? new Set<TrackId>([trackId, ...this.state.favoriteIds])
      : new Set<TrackId>(this.state.favoriteIds);
    if (!shouldFavorite) next.delete(trackId);
    const nextTimestamps = new Map(this.state.favoriteAddedAtMs);
    if (shouldFavorite) nextTimestamps.set(trackId, Date.now());
    else nextTimestamps.delete(trackId);

    this.storage.setItem(STORAGE_FAVORITES, JSON.stringify([...next]));
    this.storage.setItem(
      STORAGE_FAVORITE_TIMESTAMPS,
      JSON.stringify(Object.fromEntries(nextTimestamps.entries())),
    );
    this.audio.updateTrackFavorite?.(trackId, shouldFavorite);
    this.emit({ favoriteIds: next, favoriteAddedAtMs: nextTimestamps });

    try {
      await this.api.setFavorite(trackId, shouldFavorite);
      if (trackId in this.pendingFavorites) {
        delete this.pendingFavorites[trackId];
        this.persistPendingFavorites();
      }
    } catch {
      this.pendingFavorites[trackId] = shouldFavorite;
      this.persistPendingFavorites();
    }
  }

  async searchOnDemand(query: string): Promise<void> {
    const trimmed = query.trim();
    this.emit({ onDemandQuery: query, onDemandSearching: trimmed.length > 0 });
    if (!trimmed) {
      this.emit({ onDemandResults: [], onDemandSearching: false });
      return;
    }
    try {
      const results = await this.api.searchOnDemand(trimmed);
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
    const existing = this.state.onDemand[odId];
    if (existing?.upgradedTrack) return existing.upgradedTrack;
    const virtual = makeVirtualTrack(song);
    if (!existing) {
      const entry: OnDemandEntry = {
        trackId: odId,
        artist: song.artist,
        title: song.title,
        album: song.album,
        durationMs: song.durationMs,
        ...(song.artworkUrl || song.artworkThumbUrl
          ? { artworkUrl: song.artworkUrl ?? song.artworkThumbUrl }
          : {}),
        youtubeCandidates: [],
        streamCodec: "YouTube",
        upgradeStatus: "searching",
      };
      this.emit({ onDemand: { ...this.state.onDemand, [odId]: entry } });
    }
    return virtual;
  }

  async playOnDemand(song: OnDemandCatalogSong): Promise<void> {
    const track = this.ensureOnDemandEntry(song);
    const odId = track.id;
    if (!isOnDemandTrackId(odId)) {
      this.playQueue([track], 0, "Library", true);
      return;
    }
    this.emit({ statusMessage: `Matching ${song.title}...` });
    try {
      const match = await this.api.matchOnDemandYoutube(song.artist, song.title, song.durationMs);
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
    const track = this.ensureOnDemandEntry(song);
    const odId = track.id;
    if (!isOnDemandTrackId(odId)) {
      await this.toggleFavorite(odId);
      return;
    }
    if (this.state.favoriteIds.has(odId)) {
      await this.toggleFavorite(odId);
      return;
    }
    const nextFavs = new Set<TrackId>([odId, ...this.state.favoriteIds]);
    this.storage.setItem(STORAGE_FAVORITES, JSON.stringify([...nextFavs]));
    this.emit({ favoriteIds: nextFavs });

    try {
      let videoId = this.state.onDemand[odId]?.youtubeVideoId;
      if (!videoId) {
        const match = await this.api.matchOnDemandYoutube(song.artist, song.title, song.durationMs);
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
        await this.api.saveOnDemandTrack({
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
        void this.syncAll();
      }
      void this.startUpgradePolling(song, odId);
    } catch {
      // Keep local optimistic favorite.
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
    const pollGen = this.upgradeRequestGen.get(odId) ?? 0;
    let consecutiveErrors = 0;
    const timer = setInterval(() => {
      if (this.disposed || (this.upgradeRequestGen.get(odId) ?? 0) !== pollGen) {
        this.stopUpgradePolling(odId);
        return;
      }
      void this.api
        .getOnDemandUpgradeStatus(odId)
        .then((job) => {
          if ((this.upgradeRequestGen.get(odId) ?? 0) !== pollGen) return;
          consecutiveErrors = 0;
          if (job === null) {
            // Job no longer exists on server (e.g. after server restart).
            this.stopUpgradePolling(odId);
            const existing = this.state.onDemand[odId];
            if (existing && existing.upgradeStatus !== "ready") {
              this.applyUpgradeJob(odId, { status: "no_match" });
            }
            return;
          }
          this.applyUpgradeJob(odId, job);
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
  ): Promise<void> {
    if (this.upgradeTimers.has(odId)) return;
    const gen = requestGen ?? this.nextUpgradeGen(odId);
    try {
      const initial = await this.api.startOnDemandUpgrade({
        trackId: odId,
        artist: song.artist,
        title: song.title,
        album: song.album,
        durationMs: song.durationMs,
        ...(song.artworkUrl ? { artworkUrl: song.artworkUrl } : {}),
      });
      if ((this.upgradeRequestGen.get(odId) ?? 0) !== gen) return;
      this.applyUpgradeJob(odId, initial);
      if (
        initial.status === "ready" ||
        initial.status === "failed" ||
        initial.status === "no_match"
      ) {
        return;
      }
    } catch {
      if ((this.upgradeRequestGen.get(odId) ?? 0) === gen) {
        this.applyUpgradeJob(odId, {
          status: "failed",
          error: "Could not start lossless upgrade",
        });
      }
      return;
    }

    if ((this.upgradeRequestGen.get(odId) ?? 0) === gen) {
      this.ensureUpgradePolling(odId);
    }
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
  ): void {
    const existing = this.state.onDemand[trackId];
    if (!existing) return;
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
      ...(job.track ? { upgradedTrack: job.track } : {}),
      ...(job.error ? { upgradeError: job.error } : {}),
    };
    this.emit({ onDemand: { ...this.state.onDemand, [trackId]: updated } });
    if (job.status === "ready" && job.track) {
      const upgradedTrack = job.track;
      const oldId = trackId as TrackId;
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
      void this.syncAll();
    }
  }

  async loadOnDemandCandidates(track: Track): Promise<void> {
    if (!this.connection || !isOnDemandTrackId(track.id)) return;
    const odId = track.id;
    const existing = this.state.onDemand[odId];
    const baseEntry: OnDemandEntry = existing ?? {
      trackId: odId,
      artist: track.artist,
      title: track.title,
      album: track.album,
      durationMs: track.durationMs,
      ...(track.coverHash ? { artworkUrl: track.coverHash } : {}),
      ...(odId.startsWith("yt_") ? { youtubeVideoId: odId.slice(3) } : {}),
      youtubeCandidates: [],
      streamCodec: "YouTube",
      upgradeStatus: "no_match",
    };
    if (!existing) {
      this.emit({ onDemand: { ...this.state.onDemand, [odId]: baseEntry } });
    }

    const requestGen = this.upgradeRequestGen.get(odId) ?? 0;
    const [matchResult, upgradeResult] = await Promise.all([
      this.api.matchOnDemandYoutube(track.artist, track.title, track.durationMs).catch(() => null),
      this.api.getOnDemandUpgradeStatus(odId).catch(() => null),
    ]);

    const current = this.state.onDemand[odId] ?? baseEntry;
    const upgradeFresh = (this.upgradeRequestGen.get(odId) ?? 0) === requestGen;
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
              ...(upgradeResult.track ? { upgradedTrack: upgradeResult.track } : {}),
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
    const queueTrack =
      this.state.queue.find((t) => t.id === trackId) ??
      this.state.tracks.find((t) => t.id === trackId);
    const updatedEntry: OnDemandEntry = existing
      ? { ...existing, youtubeVideoId: videoId }
      : {
          trackId,
          artist: queueTrack?.artist ?? "",
          title: queueTrack?.title ?? "",
          album: queueTrack?.album ?? "",
          durationMs: queueTrack?.durationMs ?? 0,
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
          this.state.audio.positionMs,
          this.state.audio.isPlaying,
        );
      } else {
        this.syncUpcomingAudioQueue(this.state.queue, this.state.queueIndex);
      }
    }

    const isSaved =
      this.state.favoriteIds.has(trackId) || this.state.tracks.some((t) => t.id === trackId);
    if (this.connection && isSaved) {
      await this.api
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

  async retryOnDemandUpgrade(track: Track): Promise<void> {
    if (!this.connection || !isOnDemandTrackId(track.id)) return;
    const odId = track.id;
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

  async loadLyricsForTrack(track: Track): Promise<void> {
    if (this.state.syncStatus === "offline") {
      const localDoc = this.readLocalLyrics(track.id);
      if (localDoc) {
        this.emit({
          lyrics: localDoc,
          lyricsStatus: localDoc.lines.length > 0 ? "ready" : "absent",
        });
        return;
      }
    }

    this.emit({ lyrics: null, lyricsStatus: "loading" });
    try {
      let doc: LyricsDocument | null = null;
      if (isOnDemandTrackId(track.id)) {
        doc = await this.api.getOnDemandLyrics({
          trackId: track.id,
          artist: track.artist,
          title: track.title,
          album: track.album,
          durationMs: track.durationMs,
        });
      } else {
        doc = await this.api.getLyrics(track.id);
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
    this.storage.setItem(STORAGE_LYRICS_PREFS, JSON.stringify(next));
    this.emit({ lyricsPrefs: next });
  }

  setLyricsOffsetMs(offsetMs: number): void {
    this.emit({ lyricsOffsetMs: Math.max(-10_000, Math.min(10_000, Math.round(offsetMs))) });
    this.persistPlayback();
  }

  async pinTrack(track: Track): Promise<void> {
    if (!this.offline) return;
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
      this.emit({ pinnedTrackIds: nextPinned, pinningTrackIds: nextPinning });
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
    this.emit({ pinnedTrackIds: next });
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

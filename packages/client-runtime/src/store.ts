// @effect-diagnostics globalTimers:off globalDate:off -- shared Grace reactive client store managing playback, sync, On Demand, lyrics, and offline pins.
import type { LibraryStats, LyricsDocument, MusicMemory, Track, TrackId } from "@grace/contracts";
import { deterministicShuffle, type DomainRepeatMode } from "@grace/domain";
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
  DEFAULT_LYRICS_PREFS,
  isOnDemandTrackId,
  type LyricsDisplayPrefs,
  type OnDemandCatalogSong,
  type OnDemandEntry,
  parseTrack,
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
const STORAGE_LYRICS_PREFS = "grace.lyricsPrefs.v1";
const STORAGE_REPLAY_GAIN = "grace.replayGain.v1";
const STORAGE_PLAYBACK = "grace.playback.v1";
const STORAGE_RECENT = "grace.recent.v1";

export interface GraceClientSnapshot {
  readonly connected: boolean;
  readonly serverUrl: string;
  readonly syncStatus: "idle" | "syncing" | "live" | "offline" | "error";
  readonly statusMessage: string | null;
  readonly tracks: ReadonlyArray<Track>;
  readonly stats: LibraryStats | null;
  readonly favoriteIds: ReadonlySet<TrackId>;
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
  readonly repeatMode: DomainRepeatMode;
  readonly replayGainMode: ReplayGainMode;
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
  private pendingTrackGuard: { readonly trackId: string; readonly untilMs: number } | null = null;
  private shuffleSeed = 1;
  private unshuffledQueue: ReadonlyArray<Track> = [];

  constructor(options: GraceClientStoreOptions) {
    this.storage = options.storage;
    this.audio = options.audio;
    this.offline = options.offline;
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
    const savedRecent = readJson<ReadonlyArray<string>>(this.storage, STORAGE_RECENT) ?? [];
    const savedLyricsPrefs = readJson<Partial<LyricsDisplayPrefs>>(
      this.storage,
      STORAGE_LYRICS_PREFS,
    );
    const savedRg = this.storage.getItem(STORAGE_REPLAY_GAIN);
    const replayGainMode: ReplayGainMode =
      savedRg === "album" || savedRg === "off" ? savedRg : "track";

    const savedPlayback = readJson<{
      readonly queueIds?: ReadonlyArray<string>;
      readonly queueIndex?: number;
      readonly queueSourceLabel?: string;
      readonly shuffle?: boolean;
      readonly repeatMode?: DomainRepeatMode;
      readonly lyricsOffsetMs?: number;
    }>(this.storage, STORAGE_PLAYBACK);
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
      recentTrackIds: savedRecent as ReadonlyArray<TrackId>,
      memories: [],
      pinnedTrackIds: pinned,
      pinningTrackIds: new Set(),
      queue: restoredQueue,
      queueIndex: restoredIndex,
      queueSourceLabel: savedPlayback?.queueSourceLabel ?? "",
      currentTrack: restoredIndex >= 0 ? (restoredQueue[restoredIndex] ?? null) : null,
      audio: this.audio.getSnapshot(),
      shuffle: restoredShuffle,
      repeatMode: restoredRepeat,
      replayGainMode,
      onDemand: {},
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
    if (restoredQueue.length > 0 && restoredIndex >= 0 && this.connection !== null) {
      this.audio.setQueue(
        restoredQueue.map((t) => this.toAudioTrackRef(t)),
        restoredIndex,
        0,
        false,
      );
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
      if (snapshot.activeTrackId === this.pendingTrackGuard.trackId) {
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
    this.emit({
      audio: snapshot,
      queueIndex: nextIndex,
      currentTrack: nextTrack,
    });

    if (trackChanged && nextTrack) {
      this.persistPlayback();
      void this.loadLyricsForTrack(nextTrack);
    }
    if (
      snapshot.isPlaying &&
      nextTrack &&
      !isOnDemandTrackId(nextTrack.id) &&
      snapshot.positionMs >= 5_000 &&
      this.lastRecordedTrackId !== nextTrack.id
    ) {
      this.lastRecordedTrackId = nextTrack.id;
      void this.api.recordPlay(nextTrack.id, snapshot.positionMs);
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
    this.connection = null;
    this.syncCursor = 0;
    this.unshuffledQueue = [];
    this.storage.removeItem(STORAGE_CONNECTION);
    this.storage.removeItem(STORAGE_CATALOG);
    this.storage.removeItem(STORAGE_CURSOR);
    this.storage.removeItem(STORAGE_FAVORITES);
    this.storage.removeItem(STORAGE_PLAYBACK);
    this.storage.removeItem(STORAGE_RECENT);
    this.audio.pause();
    this.audio.setQueue([], 0, 0, false);
    this.audio.clearAuth?.();
    void this.offline?.clearAllPins?.();
    this.emit({
      connected: false,
      syncStatus: "idle",
      tracks: [],
      favoriteIds: new Set(),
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

  getTrackCoverUrl(track: Track | null, width = 512): string | null {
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

  private toAudioTrackRef(track: Track): GraceAudioTrackRef {
    const localUri = this.offline?.getLocalAudioUri(track.id) ?? null;
    let streamUrl: string;
    if (localUri) {
      streamUrl = localUri;
    } else if (isOnDemandTrackId(track.id)) {
      const entry = this.state.onDemand[track.id];
      const ytId = entry?.youtubeVideoId ?? (track.id.startsWith("yt_") ? track.id.slice(3) : "");
      streamUrl = ytId ? this.api.onDemandStreamUrl(ytId) : this.api.streamUrl(track.id);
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

  async syncAll(): Promise<void> {
    if (!this.connection) return;
    this.emit({ syncStatus: "syncing" });
    try {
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

      const [favorites, history, stats] = await Promise.all([
        this.api.getFavorites().catch(() => [...this.state.favoriteIds]),
        this.api.getHistory(24).catch(() => ({ entries: [] })),
        this.api.getStats().catch(() => this.state.stats),
      ]);

      const tracks = [...byId.values()].sort((a, b) => a.title.localeCompare(b.title));
      const recentIds = history.entries.map((e) => e.trackId);
      this.syncCursor = cursor;
      this.storage.setItem(STORAGE_CURSOR, String(cursor));
      this.storage.setItem(STORAGE_CATALOG, JSON.stringify(tracks));
      this.storage.setItem(STORAGE_FAVORITES, JSON.stringify(favorites));
      if (recentIds.length > 0) {
        this.storage.setItem(STORAGE_RECENT, JSON.stringify(recentIds));
      }

      this.emit({
        tracks,
        stats,
        favoriteIds: new Set(favorites),
        recentTrackIds: recentIds.length > 0 ? recentIds : this.state.recentTrackIds,
        searchIndex: indexTracks(tracks),
        syncStatus: this.ws ? "live" : "idle",
        statusMessage: null,
      });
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
          const parsed = JSON.parse(String(event.data)) as { _tag?: string; trackIds?: TrackId[] };
          if (parsed._tag === "LibraryUpdated") {
            void this.syncAll();
          } else if (parsed._tag === "FavoritesUpdated" && Array.isArray(parsed.trackIds)) {
            this.storage.setItem(STORAGE_FAVORITES, JSON.stringify(parsed.trackIds));
            this.emit({ favoriteIds: new Set(parsed.trackIds) });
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
      const shuffledRest = deterministicShuffle(rest, this.shuffleSeed);
      effectiveQueue = [anchor, ...shuffledRest];
      effectiveIndex = 0;
    }

    const currentTrack = effectiveQueue[effectiveIndex] ?? null;
    this.lastRecordedTrackId = null;
    this.pendingTrackGuard = currentTrack
      ? { trackId: currentTrack.id, untilMs: Date.now() + 1_500 }
      : null;
    this.emit({
      queue: effectiveQueue,
      queueIndex: effectiveIndex,
      queueSourceLabel: sourceLabel,
      currentTrack,
    });

    const refs = effectiveQueue.map((t) => this.toAudioTrackRef(t));
    this.audio.setQueue(refs, effectiveIndex, 0, autoPlay);
    this.persistPlayback();
    if (currentTrack) {
      void this.loadLyricsForTrack(currentTrack);
    }
  }

  private syncUpcomingAudioQueue(queue: ReadonlyArray<Track>, currentIndex: number): void {
    const refs = queue.map((t) => this.toAudioTrackRef(t));
    if (this.audio.updateUpcomingQueue) {
      this.audio.updateUpcomingQueue(refs, currentIndex);
    } else {
      this.audio.setQueue(
        refs,
        currentIndex,
        this.state.audio.positionMs,
        this.state.audio.isPlaying,
      );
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
  }

  jumpToQueueIndex(index: number): void {
    if (index < 0 || index >= this.state.queue.length) return;
    const currentTrack = this.state.queue[index] ?? null;
    this.pendingTrackGuard = currentTrack
      ? { trackId: currentTrack.id, untilMs: Date.now() + 1_500 }
      : null;
    this.emit({ queueIndex: index, currentTrack });
    this.audio.setQueue(
      this.state.queue.map((t) => this.toAudioTrackRef(t)),
      index,
      0,
      true,
    );
    this.persistPlayback();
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
    this.emit({ pinnedTrackIds: new Set(), pinningTrackIds: new Set() });
  }

  clearQueue(): void {
    this.unshuffledQueue = [];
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
  }

  next(): void {
    if (this.state.queue.length === 0) return;
    if (this.state.queueIndex + 1 < this.state.queue.length) {
      this.audio.next();
    } else if (this.state.repeatMode === "all") {
      this.playQueue(this.state.queue, 0, this.state.queueSourceLabel, true);
    }
  }

  previous(): void {
    if (this.state.audio.positionMs > 3_000) {
      this.audio.seek(0);
    } else if (this.state.queueIndex > 0) {
      this.audio.previous();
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
      nextQueue = [current, ...deterministicShuffle(rest, this.shuffleSeed)];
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
  }

  cycleRepeatMode(): void {
    const next: DomainRepeatMode =
      this.state.repeatMode === "off" ? "all" : this.state.repeatMode === "all" ? "one" : "off";
    this.audio.setRepeatMode?.(next);
    this.emit({ repeatMode: next });
    this.persistPlayback();
  }

  setReplayGainMode(mode: ReplayGainMode): void {
    this.storage.setItem(STORAGE_REPLAY_GAIN, mode);
    this.emit({ replayGainMode: mode });
    this.audio.setReplayGainMode(mode);
    if (this.state.queue.length > 0 && this.state.queueIndex >= 0) {
      this.syncUpcomingAudioQueue(this.state.queue, this.state.queueIndex);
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
    const next = new Set(this.state.favoriteIds);
    const shouldFavorite = !next.has(trackId);
    if (shouldFavorite) next.add(trackId);
    else next.delete(trackId);

    this.storage.setItem(STORAGE_FAVORITES, JSON.stringify([...next]));
    this.audio.updateTrackFavorite?.(trackId, shouldFavorite);
    this.emit({ favoriteIds: next });

    try {
      await this.api.setFavorite(trackId, shouldFavorite);
    } catch {
      // Keep optimistic state if temporarily offline.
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
    const nextFavs = new Set(this.state.favoriteIds);
    nextFavs.add(odId);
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

  private async startUpgradePolling(song: OnDemandCatalogSong, odId: TrackId): Promise<void> {
    if (this.upgradeTimers.has(odId)) return;
    try {
      const initial = await this.api.startOnDemandUpgrade({
        trackId: odId,
        artist: song.artist,
        title: song.title,
        album: song.album,
        durationMs: song.durationMs,
      });
      this.applyUpgradeJob(odId, initial);
      if (
        initial.status === "ready" ||
        initial.status === "failed" ||
        initial.status === "no_match"
      ) {
        return;
      }
    } catch {
      return;
    }

    const timer = setInterval(() => {
      void this.api
        .getOnDemandUpgradeStatus(odId)
        .then((job) => {
          this.applyUpgradeJob(odId, job);
          if (job.status === "ready" || job.status === "failed" || job.status === "no_match") {
            const existingTimer = this.upgradeTimers.get(odId);
            if (existingTimer) clearInterval(existingTimer);
            this.upgradeTimers.delete(odId);
          }
        })
        .catch(() => {});
    }, 3_000);
    this.upgradeTimers.set(odId, timer);
  }

  private applyUpgradeJob(
    trackId: string,
    job: {
      readonly status: OnDemandEntry["upgradeStatus"];
      readonly codec?: string;
      readonly filename?: string;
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
      ...(job.track ? { upgradedTrack: job.track } : {}),
      ...(job.error ? { upgradeError: job.error } : {}),
    };
    this.emit({ onDemand: { ...this.state.onDemand, [trackId]: updated } });
    if (job.status === "ready" && job.track) {
      void this.syncAll();
    }
  }

  async loadLyricsForTrack(track: Track): Promise<void> {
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
      this.emit({
        lyrics: doc,
        lyricsStatus: doc && doc.lines.length > 0 ? "ready" : "absent",
      });
    } catch {
      if (this.state.currentTrack?.id !== track.id) return;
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

  async togglePinTrack(track: Track): Promise<void> {
    if (!this.offline) return;
    if (this.state.pinnedTrackIds.has(track.id)) {
      await this.offline.unpinTrack(track.id);
      const next = new Set(this.state.pinnedTrackIds);
      next.delete(track.id);
      this.emit({ pinnedTrackIds: next });
      return;
    }
    const pinning = new Set(this.state.pinningTrackIds);
    pinning.add(track.id);
    this.emit({ pinningTrackIds: pinning });
    try {
      await this.offline.pinTrack(this.toAudioTrackRef(track));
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
}

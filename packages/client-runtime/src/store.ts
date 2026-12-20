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

const STORAGE_CONNECTION = "grace.connection.v1";
const STORAGE_CATALOG = "grace.catalog.v1";
const STORAGE_CURSOR = "grace.cursor.v1";
const STORAGE_FAVORITES = "grace.favorites.v1";
const STORAGE_LYRICS_PREFS = "grace.lyricsPrefs.v1";
const STORAGE_REPLAY_GAIN = "grace.replayGain.v1";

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

const makeVirtualTrack = (song: OnDemandCatalogSong): Track => ({
  id: song.id as TrackId,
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
  private shuffleSeed = 1;
  private unshuffledQueue: ReadonlyArray<Track> = [];

  constructor(options: GraceClientStoreOptions) {
    this.storage = options.storage;
    this.audio = options.audio;
    this.offline = options.offline;
    this.createWebSocket = options.createWebSocket;

    const savedConnection = readJson<GraceConnectionConfig>(this.storage, STORAGE_CONNECTION);
    if (savedConnection && savedConnection.serverUrl && savedConnection.token) {
      this.connection = savedConnection;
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
    const savedLyricsPrefs = readJson<Partial<LyricsDisplayPrefs>>(
      this.storage,
      STORAGE_LYRICS_PREFS,
    );
    const savedRg = this.storage.getItem(STORAGE_REPLAY_GAIN);
    const replayGainMode: ReplayGainMode =
      savedRg === "album" || savedRg === "off" ? savedRg : "track";

    const pinned = new Set<TrackId>(
      (this.offline?.listPinnedTrackIds() ?? []) as ReadonlyArray<TrackId>,
    );

    this.state = {
      connected: this.connection !== null,
      serverUrl: this.connection?.serverUrl ?? options.defaultServerUrl ?? "https://grace.c-137.me",
      syncStatus: "idle",
      statusMessage: null,
      tracks: savedTracks,
      stats: null,
      favoriteIds: new Set(savedFavs as ReadonlyArray<TrackId>),
      recentTrackIds: [],
      memories: [],
      pinnedTrackIds: pinned,
      pinningTrackIds: new Set(),
      queue: [],
      queueIndex: -1,
      queueSourceLabel: "",
      currentTrack: null,
      audio: this.audio.getSnapshot(),
      shuffle: false,
      repeatMode: "off",
      replayGainMode,
      onDemand: {},
      onDemandQuery: "",
      onDemandResults: [],
      onDemandSearching: false,
      lyrics: null,
      lyricsStatus: "idle",
      lyricsOffsetMs: 0,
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

  setConnection(config: GraceConnectionConfig): void {
    this.connection = config;
    this.storage.setItem(STORAGE_CONNECTION, JSON.stringify(config));
    this.emit({ connected: true, serverUrl: config.serverUrl, statusMessage: null });
    void this.syncAll();
    void this.connectLive();
  }

  async pairWithCode(serverUrl: string, pairingCode: string, deviceName: string): Promise<void> {
    this.emit({ statusMessage: "Pairing with Grace..." });
    const cleanUrl = serverUrl.trim();
    const res = await this.api.exchangePairingCode(cleanUrl, pairingCode.trim(), deviceName);
    this.setConnection({ serverUrl: cleanUrl, token: res.token });
  }

  disconnect(): void {
    this.disconnectLive();
    this.connection = null;
    this.syncCursor = 0;
    this.storage.removeItem(STORAGE_CONNECTION);
    this.storage.removeItem(STORAGE_CATALOG);
    this.storage.removeItem(STORAGE_CURSOR);
    this.storage.removeItem(STORAGE_FAVORITES);
    this.audio.pause();
    this.emit({
      connected: false,
      syncStatus: "idle",
      tracks: [],
      favoriteIds: new Set(),
      recentTrackIds: [],
      queue: [],
      queueIndex: -1,
      currentTrack: null,
      searchIndex: new Map(),
      statusMessage: null,
    });
  }

  getTrackCoverUrl(track: Track | null, width = 512): string | null {
    if (!track) return null;
    if (isOnDemandTrackId(track.id)) {
      const entry = this.state.onDemand[track.id];
      const rawUrl = entry?.artworkUrl ?? track.coverHash;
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
    return {
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      durationMs: track.durationMs,
      streamUrl,
      coverUrl: this.getTrackCoverUrl(track, 512),
      authHeader: this.api.getAuthHeader(),
      replayGainDb: track.replayGainTrackDb ?? track.replayGainAlbumDb ?? null,
      replayGainPeak: track.replayGainTrackPeak ?? track.replayGainAlbumPeak ?? null,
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
      this.syncCursor = cursor;
      this.storage.setItem(STORAGE_CURSOR, String(cursor));
      this.storage.setItem(STORAGE_CATALOG, JSON.stringify(tracks));
      this.storage.setItem(STORAGE_FAVORITES, JSON.stringify(favorites));

      this.emit({
        tracks,
        stats,
        favoriteIds: new Set(favorites),
        recentTrackIds: history.entries.map((e) => e.trackId),
        searchIndex: indexTracks(tracks),
        syncStatus: this.ws ? "live" : "idle",
        statusMessage: null,
      });
    } catch (error) {
      this.emit({
        syncStatus: "offline",
        statusMessage: error instanceof Error ? error.message : "Sync failed",
      });
    }
  }

  async connectLive(): Promise<void> {
    if (!this.connection || !this.createWebSocket || this.disposed) return;
    this.disconnectLive();
    try {
      const ticket = await this.api.requestWsTicket();
      if (this.disposed) return;
      const ws = this.createWebSocket(this.api.wsUrl(ticket));
      this.ws = ws;
      this.wsAttempt = 0;
      this.emit({ syncStatus: "live" });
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
      const scheduleReconnect = () => {
        if (this.ws !== ws || this.disposed) return;
        this.ws = null;
        this.emit({ syncStatus: "offline" });
        const delay = nextReconnectDelayMs(this.wsAttempt);
        this.wsAttempt += 1;
        this.wsReconnectTimer = setTimeout(() => {
          void this.connectLive();
        }, delay);
      };
      ws.addEventListener("close", scheduleReconnect);
      ws.addEventListener("error", scheduleReconnect);
    } catch {
      this.emit({ syncStatus: "offline" });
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
    this.emit({
      queue: effectiveQueue,
      queueIndex: effectiveIndex,
      queueSourceLabel: sourceLabel,
      currentTrack,
    });

    const refs = effectiveQueue.map((t) => this.toAudioTrackRef(t));
    this.audio.setQueue(refs, effectiveIndex, 0, autoPlay);
    if (currentTrack) {
      void this.loadLyricsForTrack(currentTrack);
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
    this.emit({ queue: nextQueue });
    this.audio.setQueue(
      nextQueue.map((t) => this.toAudioTrackRef(t)),
      this.state.queueIndex,
      this.state.audio.positionMs,
      this.state.audio.isPlaying,
    );
  }

  addToQueue(track: Track): void {
    if (this.state.queue.length === 0 || this.state.queueIndex < 0) {
      this.playQueue([track], 0, "Queue", true);
      return;
    }
    const nextQueue = [...this.state.queue, track];
    this.emit({ queue: nextQueue });
    this.audio.setQueue(
      nextQueue.map((t) => this.toAudioTrackRef(t)),
      this.state.queueIndex,
      this.state.audio.positionMs,
      this.state.audio.isPlaying,
    );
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
    this.audio.setQueue(
      nextQueue.map((t) => this.toAudioTrackRef(t)),
      nextIndex,
      this.state.audio.positionMs,
      this.state.audio.isPlaying,
    );
  }

  cycleRepeatMode(): void {
    const next: DomainRepeatMode =
      this.state.repeatMode === "off" ? "all" : this.state.repeatMode === "all" ? "one" : "off";
    this.emit({ repeatMode: next });
  }

  setReplayGainMode(mode: ReplayGainMode): void {
    this.storage.setItem(STORAGE_REPLAY_GAIN, mode);
    this.audio.setReplayGainMode(mode);
    this.emit({ replayGainMode: mode });
  }

  async toggleFavorite(trackId: TrackId): Promise<void> {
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
    const existing = this.state.onDemand[song.id];
    if (existing?.upgradedTrack) return existing.upgradedTrack;
    const virtual = makeVirtualTrack(song);
    if (!existing) {
      const entry: OnDemandEntry = {
        trackId: virtual.id,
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
      this.emit({ onDemand: { ...this.state.onDemand, [song.id]: entry } });
    }
    return virtual;
  }

  async playOnDemand(song: OnDemandCatalogSong): Promise<void> {
    const track = this.ensureOnDemandEntry(song);
    if (!isOnDemandTrackId(track.id)) {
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
      const prev = this.state.onDemand[song.id];
      const updatedEntry: OnDemandEntry = {
        ...(prev ?? {
          trackId: track.id,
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
        onDemand: { ...this.state.onDemand, [song.id]: updatedEntry },
        statusMessage: null,
      });
      this.playQueue([track], 0, "On Demand", true);
      void this.startUpgradePolling(song);
    } catch (error) {
      this.emit({
        statusMessage: error instanceof Error ? error.message : "On Demand playback failed",
      });
    }
  }

  async toggleOnDemandFavorite(song: OnDemandCatalogSong): Promise<void> {
    const track = this.ensureOnDemandEntry(song);
    if (!isOnDemandTrackId(track.id)) {
      await this.toggleFavorite(track.id);
      return;
    }
    if (this.state.favoriteIds.has(track.id)) {
      await this.toggleFavorite(track.id);
      return;
    }
    const nextFavs = new Set(this.state.favoriteIds);
    nextFavs.add(track.id);
    this.storage.setItem(STORAGE_FAVORITES, JSON.stringify([...nextFavs]));
    this.emit({ favoriteIds: nextFavs });

    try {
      let videoId = this.state.onDemand[song.id]?.youtubeVideoId;
      if (!videoId) {
        const match = await this.api.matchOnDemandYoutube(song.artist, song.title, song.durationMs);
        videoId = match.best?.id;
        if (videoId) {
          const prev = this.state.onDemand[song.id];
          if (prev) {
            this.emit({
              onDemand: {
                ...this.state.onDemand,
                [song.id]: {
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
          trackId: song.id,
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
      void this.startUpgradePolling(song);
    } catch {
      // Keep local optimistic favorite.
    }
  }

  private async startUpgradePolling(song: OnDemandCatalogSong): Promise<void> {
    if (this.upgradeTimers.has(song.id)) return;
    try {
      const initial = await this.api.startOnDemandUpgrade({
        trackId: song.id,
        artist: song.artist,
        title: song.title,
        album: song.album,
        durationMs: song.durationMs,
      });
      this.applyUpgradeJob(song.id, initial);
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
        .getOnDemandUpgradeStatus(song.id)
        .then((job) => {
          this.applyUpgradeJob(song.id, job);
          if (job.status === "ready" || job.status === "failed" || job.status === "no_match") {
            const existingTimer = this.upgradeTimers.get(song.id);
            if (existingTimer) clearInterval(existingTimer);
            this.upgradeTimers.delete(song.id);
          }
        })
        .catch(() => {});
    }, 3_000);
    this.upgradeTimers.set(song.id, timer);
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

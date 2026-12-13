// @effect-diagnostics globalFetch:off globalTimers:off -- mobile external store coordinating Nitro audio, Nitro SQLite store, WebSocket sync, sleep timer, and karaoke clock.
import {
  DEFAULT_GRACE_THEME_ID,
  findActiveLyricPosition,
  type GraceAppearanceMode,
  type GraceMobileThemeId,
  type NetworkProfile,
  type SongArtworkPalette,
  type CachedTrackEntry,
  planLookaheadPrefetch,
} from "@grace/client-runtime";
import { type Track, TrackId, type LyricsDocument } from "@grace/contracts";
import { PlaybackQueue, toAudioQueueItem } from "./PlaybackQueue.ts";
import { DEFAULT_PREFETCH_BYTE_BUDGET } from "@grace/domain";
import type {
  AudioPlaybackSnapshot,
  AudioQueueItem,
  ReplayGainMode,
} from "@grace/mobile-audio-native";
import {
  DEFAULT_SERVER_URL,
  META_APPEARANCE_MODE,
  META_THEME_ID,
  META_MATCH_SONG_COLORS,
  META_LYRICS_PREFS,
  META_LYRICS_OFFSET_PREFIX,
  META_CELLULAR_PREFETCH,
  DEFAULT_MAX_CACHE_BYTES,
  EMPTY_LYRIC,
  DEFAULT_LYRICS_PREFS,
  INITIAL_PLAYBACK,
  sanitizeErrorMessage,
  normalizeServerUrl,
  toTrackIdSet,
  type MobileGraceState,
  type MobileGraceDeps,
  type MobileLyricsPrefs,
  type RuntimeContext,
} from "./MobileState.ts";
import { hydrateLibrary } from "./LocalLibrary.ts";
import { MobileAuth } from "./MobileAuth.ts";
import { MobileSync } from "./MobileSync.ts";
import { PlaybackClock } from "./PlaybackClock.ts";
export type {
  MobileGraceState,
  MobileGraceDeps,
  MobileConnectionState,
  MobileRepeatMode,
  MobileSleepTimerMode,
  MobileLyricsPrefs,
  MobileWsStatus,
  MobileWebSocketLike,
  MaterialYouPalettes,
  MobilePlaybackClock,
} from "./MobileState.ts";
export class MobileGraceController {
  private readonly listeners = new Set<() => void>();
  private readonly deps: MobileGraceDeps;
  private loadRevision = 0;
  private initialized = false;
  private disposed = false;
  private appVisible = true;
  private unsubscribeAudio: (() => void) | null = null;
  private unsubscribeRemoteAction: (() => void) | null = null;
  private sleepTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private sleepFinishCurrentTrack = false;
  private readonly playbackQueue: PlaybackQueue;
  private readonly songPaletteCache = new Map<string, SongArtworkPalette>();
  private state: MobileGraceState;

  private readonly auth: MobileAuth;
  private readonly sync: MobileSync;
  private readonly clock: PlaybackClock;
  constructor(deps: MobileGraceDeps) {
    this.deps = deps;

    const owner = this;
    const context: RuntimeContext = {
      deps,
      get state() {
        return owner.state;
      },
      get disposed() {
        return owner.disposed;
      },
      get appVisible() {
        return owner.appVisible;
      },
      setState: (patch) => this.setState(patch),
      readLocalTracks: (q) => this.readLocalTracks(q),
      persistQueueState: (...args) => this.persistQueueState(...args),
    };
    this.playbackQueue = new PlaybackQueue(context);
    this.sync = new MobileSync(context);
    this.auth = new MobileAuth(context, this.sync);
    this.clock = new PlaybackClock(context);
    this.state = {
      serverUrl: DEFAULT_SERVER_URL,
      authToken: "",
      connectionState: "unauthenticated",
      wsStatus: "disconnected",
      appearanceMode: "system",
      themeId: DEFAULT_GRACE_THEME_ID,
      matchSongColors: false,
      materialYouPalettes: null,
      songPalette: null,
      network: "lan-wifi",
      cellularPrefetchEnabled: false,
      query: "",
      tracks: [],
      queue: [],
      queueSourceLabel: "Library",
      favoriteIds: new Set<TrackId>(),
      cachedTrackIds: new Set<TrackId>(),
      pinnedTrackIds: new Set<TrackId>(),
      recentTrackIds: [],
      recentSearches: [],
      trackCount: 0,
      syncCursor: 0,
      isSyncing: false,
      currentIndex: -1,
      currentTrack: null,
      lyrics: null,
      activeLyric: EMPTY_LYRIC,
      lyricsOffsetMs: 0,
      lyricsPrefs: DEFAULT_LYRICS_PREFS,
      playback: INITIAL_PLAYBACK,
      playbackRate: 1,
      shuffle: false,
      repeatMode: "off",
      replayGainMode: "track",
      sleepTimerMode: "off",
      sleepTimerMinutes: null,
      statusMessage: null,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (!this.initialized) {
      this.initialize();
    }
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): MobileGraceState => this.state;

  subscribeClock = (...args: Parameters<PlaybackClock["subscribeClock"]>) =>
    this.clock.subscribeClock(...args);
  getClockSnapshot = () => this.clock.getClockSnapshot();
  sampleKaraokeClock() {
    return this.clock.sampleKaraokeClock();
  }
  handleAppStateChange(nextState: string) {
    this.appVisible = nextState === "active";
    this.clock.refresh();
    if (!this.appVisible) {
      this.sync.suspend();
      return;
    }
    if (this.state.authToken.trim() || this.state.connectionState === "online") {
      void this.connectWebSocket();
      void this.syncLibrary({ silent: true });
    }
  }
  probeServer(...args: Parameters<MobileAuth["probeServer"]>) {
    return this.auth.probeServer(...args);
  }
  createPkceLoginRequest(...args: Parameters<MobileAuth["createPkceLoginRequest"]>) {
    return this.auth.createPkceLoginRequest(...args);
  }
  completeAuthCallbackUrl(...args: Parameters<MobileAuth["completeAuthCallbackUrl"]>) {
    return this.auth.completeAuthCallbackUrl(...args);
  }
  signOut(...args: Parameters<MobileAuth["signOut"]>) {
    return this.auth.signOut(...args);
  }
  connectWebSocket(...args: Parameters<MobileSync["connectWebSocket"]>) {
    return this.sync.connectWebSocket(...args);
  }
  disconnectWebSocket(...args: Parameters<MobileSync["disconnectWebSocket"]>) {
    return this.sync.disconnectWebSocket(...args);
  }
  toggleFavorite(...args: Parameters<MobileSync["toggleFavorite"]>) {
    return this.sync.toggleFavorite(...args);
  }
  setServerUrl(...args: Parameters<MobileAuth["setServerUrl"]>) {
    return this.auth.setServerUrl(...args);
  }
  setAuthToken(...args: Parameters<MobileAuth["setAuthToken"]>) {
    return this.auth.setAuthToken(...args);
  }
  getMobileLoginUrl(...args: Parameters<MobileAuth["getMobileLoginUrl"]>) {
    return this.auth.getMobileLoginUrl(...args);
  }
  exchangeMobileLoginCode(...args: Parameters<MobileAuth["exchangeMobileLoginCode"]>) {
    return this.auth.exchangeMobileLoginCode(...args);
  }
  syncLibrary(...args: Parameters<MobileSync["syncLibrary"]>) {
    return this.sync.syncLibrary(...args);
  }
  private setState(patch: Partial<MobileGraceState>): void {
    if (this.disposed) return;
    const changedTrack =
      patch.currentTrack !== undefined && patch.currentTrack?.id !== this.state.currentTrack?.id;
    this.state = { ...this.state, ...(changedTrack ? { songPalette: null } : {}), ...patch };
    if (patch.lyrics !== undefined || patch.lyricsOffsetMs !== undefined) this.clock.refresh();

    for (const listener of this.listeners) {
      listener();
    }
  }

  initialize(): void {
    if (this.initialized) return;
    this.initialized = true;
    this.disposed = false;
    try {
      const restored = hydrateLibrary(this.deps, () => this.readLocalTracks(""));
      const {
        authToken: savedAuthToken,
        cellularPrefetchEnabled: savedCellularPrefetch,
        currentTrack,
      } = restored;
      this.deps.audio.setAuthHeader(
        savedAuthToken.trim().length > 0 ? `Bearer ${savedAuthToken.trim()}` : "",
      );
      this.deps.audio.configurePrefetch(
        this.deps.maxCacheBytes,
        this.resolveLookaheadCount(this.state.network, savedCellularPrefetch),
        this.state.network === "lan-wifi" ? "lossless" : "opus-320",
        savedCellularPrefetch,
      );
      this.deps.audio.setReplayGain(this.state.replayGainMode, 0);
      this.unsubscribeAudio = this.deps.audio.onStateChange((nextSnapshot) =>
        this.handlePlaybackSnapshot(nextSnapshot),
      );
      this.unsubscribeRemoteAction = this.deps.audio.onRemoteAction((action) =>
        this.handleRemoteAction(action),
      );
      this.setState({
        ...restored,
        lyricsOffsetMs:
          currentTrack !== null ? this.loadSavedTrackLyricsOffset(currentTrack.id) : 0,
      });
      if (currentTrack !== null) {
        this.setState({ lyrics: this.readCachedLyricsSync(currentTrack) });
        void this.loadSongArtworkPalette(currentTrack);
      }
    } catch (error) {
      this.setState({
        statusMessage: sanitizeErrorMessage(error, "Could not open local native store."),
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.sync.suspend();
    this.clock.stop();
    if (this.sleepTimeoutId !== null) {
      clearTimeout(this.sleepTimeoutId);
      this.sleepTimeoutId = null;
    }
    this.unsubscribeAudio?.();
    this.unsubscribeAudio = null;
    this.unsubscribeRemoteAction?.();
    this.unsubscribeRemoteAction = null;
    this.deps.store.close();
  }

  private readLocalTracks(query: string): ReadonlyArray<Track> {
    const raw = this.deps.store.searchTracksJson(
      query,
      query.trim() ? 200 : Math.max(1, this.deps.store.getTrackCount()),
    );
    return JSON.parse(raw) as ReadonlyArray<Track>;
  }

  private activeQueueList(): ReadonlyArray<Track> {
    return this.state.queue.length > 0 ? this.state.queue : this.state.tracks;
  }

  private refreshCachedTrackIds(): ReadonlySet<TrackId> {
    try {
      const next = toTrackIdSet(this.deps.audio.getCachedTrackIds());
      this.setState({ cachedTrackIds: next });
      return next;
    } catch {
      return this.state.cachedTrackIds;
    }
  }

  private refreshPinnedTrackIds(): ReadonlySet<TrackId> {
    try {
      const next = toTrackIdSet(this.deps.store.getPinnedTrackIds());
      this.setState({ pinnedTrackIds: next });
      return next;
    } catch {
      return this.state.pinnedTrackIds;
    }
  }

  private persistQueueState(
    queue: ReadonlyArray<Track>,
    currentIndex: number,
    queueSourceLabel: string,
  ): void {
    try {
      this.deps.store.saveQueueStateJson(
        JSON.stringify({
          queue,
          currentIndex,
          queueSourceLabel,
        }),
      );
    } catch {
      // Ignore if store has not opened or is already closed.
    }
  }

  private handleRemoteAction(action: string): void {
    if (action === "favorite") {
      if (this.state.currentTrack !== null) {
        this.toggleFavorite(this.state.currentTrack.id);
      }
      return;
    }
    if (action === "shuffle") {
      this.toggleShuffle();
      return;
    }
    if (action === "repeat") {
      this.cycleRepeatMode();
    }
  }

  private readCachedLyricsSync(track: Track): LyricsDocument | null {
    if (!track.hasLyrics) return null;
    try {
      const cached = this.deps.store.getLyricsJson(track.id);
      if (cached === undefined) return null;
      return JSON.parse(cached) as LyricsDocument;
    } catch {
      return null;
    }
  }

  private handlePlaybackSnapshot(snapshot: AudioPlaybackSnapshot): void {
    const posMs = this.deps.audio.getPlaybackClockMs();
    const activeIndex = Math.floor(snapshot.currentIndex);
    const activeList = this.activeQueueList();
    const nextTrack =
      activeIndex >= 0 && activeIndex < activeList.length
        ? (activeList[activeIndex] ?? null)
        : this.state.currentTrack;

    const indexChanged = activeIndex !== this.state.currentIndex;
    const trackChanged = nextTrack !== null && nextTrack.id !== this.state.currentTrack?.id;
    const prevPlayback = this.state.playback;
    const rootPlaybackChanged =
      snapshot.state !== prevPlayback.state ||
      snapshot.durationMs !== prevPlayback.durationMs ||
      snapshot.cacheUsedBytes !== prevPlayback.cacheUsedBytes ||
      snapshot.errorMessage !== prevPlayback.errorMessage ||
      Math.abs(snapshot.bufferedMs - prevPlayback.bufferedMs) >= 2_000;

    let sleepTriggered = false;
    if (trackChanged && this.state.sleepTimerMode === "end-of-track") {
      this.deps.audio.pause();
      sleepTriggered = true;
    }

    const nextLyricsOffsetMs =
      trackChanged && nextTrack !== null
        ? this.loadSavedTrackLyricsOffset(nextTrack.id)
        : this.state.lyricsOffsetMs;
    const nextLyrics =
      trackChanged && nextTrack !== null ? this.readCachedLyricsSync(nextTrack) : this.state.lyrics;

    const activeLyric =
      this.appVisible && nextLyrics !== null
        ? findActiveLyricPosition(nextLyrics, Math.max(0, posMs + nextLyricsOffsetMs))
        : EMPTY_LYRIC;

    if (rootPlaybackChanged || indexChanged || trackChanged || sleepTriggered) {
      this.setState({
        playback: { ...snapshot, positionMs: posMs },
        currentIndex: activeIndex,
        currentTrack: nextTrack,
        activeLyric,
        ...(trackChanged ? { lyrics: nextLyrics, lyricsOffsetMs: nextLyricsOffsetMs } : {}),
        ...(sleepTriggered
          ? {
              sleepTimerMode: "off" as const,
              sleepTimerMinutes: null,
              statusMessage: "Sleep timer paused playback.",
            }
          : {}),
      });
    }
    this.clock.emitClock(posMs, activeLyric, true);

    if (indexChanged && this.state.queue.length > 0) {
      this.persistQueueState(this.state.queue, activeIndex, this.state.queueSourceLabel);
    }
    if (trackChanged && nextTrack !== null) {
      if (!sleepTriggered) this.sync.recordLocalPlay(nextTrack.id, posMs);
      if (nextLyrics === null && nextTrack.hasLyrics) {
        void this.loadLyrics(nextTrack);
      }
      void this.loadSongArtworkPalette(nextTrack);
    }
    this.clock.refresh();
  }

  private resolveLookaheadCount(network: NetworkProfile, cellularPrefetch: boolean): number {
    if (network === "lan-wifi") return 1;
    if (network === "cellular") return cellularPrefetch ? 1 : 0;
    return 0;
  }

  private loadSavedTrackLyricsOffset(trackId: string): number {
    try {
      const raw = this.deps.store.getMeta(`${META_LYRICS_OFFSET_PREFIX}${trackId}`);
      if (raw === undefined) return 0;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? Math.max(-5_000, Math.min(5_000, Math.round(parsed))) : 0;
    } catch {
      return 0;
    }
  }

  private persistTrackLyricsOffset(trackId: string, offsetMs: number): void {
    try {
      this.deps.store.setMeta(`${META_LYRICS_OFFSET_PREFIX}${trackId}`, String(offsetMs));
    } catch {
      // Ignore if store has not opened yet.
    }
  }

  setLyricsOffsetMs(offsetMs: number): void {
    const clamped = Number.isFinite(offsetMs)
      ? Math.max(-5_000, Math.min(5_000, Math.round(offsetMs)))
      : 0;
    if (this.state.currentTrack !== null) {
      this.persistTrackLyricsOffset(this.state.currentTrack.id, clamped);
    }
    const posMs = this.deps.audio.getPlaybackClockMs();
    const activeLyric =
      this.state.lyrics !== null
        ? findActiveLyricPosition(this.state.lyrics, Math.max(0, posMs + clamped))
        : EMPTY_LYRIC;
    this.setState({ lyricsOffsetMs: clamped, activeLyric });
    this.clock.emitClock(posMs, activeLyric, true);
  }

  adjustLyricsOffset(deltaMs: number): void {
    const nextOffset =
      deltaMs === 0 ? 0 : Math.max(-5_000, Math.min(5_000, this.state.lyricsOffsetMs + deltaMs));
    this.setLyricsOffsetMs(nextOffset);
  }

  updateLyricsPrefs(patch: Partial<MobileLyricsPrefs>): void {
    const next: MobileLyricsPrefs = { ...this.state.lyricsPrefs, ...patch };
    this.setState({ lyricsPrefs: next });
    try {
      this.deps.store.setMeta(META_LYRICS_PREFS, JSON.stringify(next));
    } catch {
      // Ignore if store has not opened yet.
    }
  }

  setAppearanceMode(mode: GraceAppearanceMode): void {
    this.setState({ appearanceMode: mode });
    try {
      this.deps.store.setMeta(META_APPEARANCE_MODE, mode);
    } catch {
      // Ignore if store has not opened yet.
    }
  }

  setThemeId(themeId: GraceMobileThemeId): void {
    this.setState({ themeId });
    try {
      this.deps.store.setMeta(META_THEME_ID, themeId);
    } catch {
      // Ignore if store has not opened yet.
    }
  }

  setMatchSongColors(enabled: boolean): void {
    this.setState({ matchSongColors: enabled });
    try {
      this.deps.store.setMeta(META_MATCH_SONG_COLORS, enabled ? "1" : "0");
    } catch {
      // Ignore if store has not opened yet.
    }
    if (enabled && this.state.currentTrack !== null && this.state.songPalette === null) {
      void this.loadSongArtworkPalette(this.state.currentTrack);
    }
  }

  setPredictiveBackMode(mode: "system" | "card" | "none"): void {
    try {
      this.deps.audio.setPredictiveBackMode(mode);
    } catch {
      // Ignore on environments without native predictive back bridge.
    }
  }

  onPredictiveBackEvent(
    listener: (phase: string, progress: number, edge: number) => void,
  ): () => void {
    try {
      return this.deps.audio.onPredictiveBackEvent(listener);
    } catch {
      return () => undefined;
    }
  }

  private async loadSongArtworkPalette(track: Track): Promise<void> {
    const hash = track.coverHash?.trim();
    if (hash === undefined || hash.length === 0) {
      if (this.state.currentTrack?.id === track.id) {
        this.setState({ songPalette: null });
      }
      return;
    }
    const cached = this.songPaletteCache.get(hash);
    if (cached !== undefined) {
      if (this.state.currentTrack?.id === track.id) {
        this.setState({ songPalette: cached });
      }
      return;
    }
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    if (baseUrl.length === 0) return;
    const coverUrl = `${baseUrl}/api/covers/${encodeURIComponent(hash)}`;
    const authHeader =
      this.state.authToken.trim().length > 0 ? `Bearer ${this.state.authToken.trim()}` : "";
    try {
      const raw = await this.deps.audio.extractArtworkPaletteJson(coverUrl, authHeader);
      if (raw.length === 0) return;
      const parsed = JSON.parse(raw) as SongArtworkPalette;
      this.songPaletteCache.set(hash, parsed);
      if (this.state.currentTrack?.id === track.id) {
        this.setState({ songPalette: parsed });
      }
    } catch {
      // Fall back cleanly to deterministic cover palette.
    }
  }

  setSystemBarsStyle(isDark: boolean): void {
    try {
      this.deps.audio.setSystemBarsStyle(isDark);
    } catch {
      // Ignore on environments without native window bars.
    }
  }

  setSleepTimer(
    setting: number | "end-of-track" | null,
    options?: { readonly finishCurrentTrack?: boolean },
  ): void {
    if (this.sleepTimeoutId !== null) {
      clearTimeout(this.sleepTimeoutId);
      this.sleepTimeoutId = null;
    }
    this.sleepFinishCurrentTrack = options?.finishCurrentTrack === true;
    if (setting === null) {
      this.setState({ sleepTimerMode: "off", sleepTimerMinutes: null });
      return;
    }
    if (setting === "end-of-track") {
      this.setState({
        sleepTimerMode: "end-of-track",
        sleepTimerMinutes: null,
        statusMessage: "Sleep timer set for end of track.",
      });
      return;
    }
    const minutes = Math.max(1, Math.round(setting));
    const ms = minutes * 60_000;
    this.sleepTimeoutId = setTimeout(() => {
      this.sleepTimeoutId = null;
      if (this.sleepFinishCurrentTrack && this.state.playback.state === "playing") {
        this.setState({
          sleepTimerMode: "end-of-track",
          sleepTimerMinutes: null,
        });
        return;
      }
      this.deps.audio.pause();
      this.setState({
        sleepTimerMode: "off",
        sleepTimerMinutes: null,
        statusMessage: "Sleep timer paused playback.",
      });
    }, ms);
    this.setState({
      sleepTimerMode: "timed",
      sleepTimerMinutes: minutes,
      statusMessage: this.sleepFinishCurrentTrack
        ? `Sleep timer set for ${minutes} min (finish current track).`
        : `Sleep timer set for ${minutes} min.`,
    });
  }

  dismissStatusMessage(): void {
    this.setState({ statusMessage: null });
  }

  setNetworkProfile(network: NetworkProfile): void {
    this.deps.audio.configurePrefetch(
      this.deps.maxCacheBytes,
      this.resolveLookaheadCount(network, this.state.cellularPrefetchEnabled),
      network === "lan-wifi" ? "lossless" : "opus-320",
      this.state.cellularPrefetchEnabled,
    );
    this.setState({ network });
  }

  setCellularPrefetchEnabled(enabled: boolean): void {
    this.deps.audio.configurePrefetch(
      this.deps.maxCacheBytes,
      this.resolveLookaheadCount(this.state.network, enabled),
      this.state.network === "lan-wifi" ? "lossless" : "opus-320",
      enabled,
    );
    this.setState({ cellularPrefetchEnabled: enabled });
    try {
      this.deps.store.setMeta(META_CELLULAR_PREFETCH, enabled ? "1" : "0");
    } catch {
      // Ignore if store has not opened yet.
    }
  }

  queryLocalTracks(query: string): ReadonlyArray<Track> {
    return this.readLocalTracks(query);
  }

  searchLocal(query: string): void {
    const tracks = this.readLocalTracks(query);
    this.setState({ query, tracks });
  }

  recordRecentSearch(query: string): void {
    const trimmed = query.trim();
    if (trimmed.length === 0) return;
    this.deps.store.recordRecentSearch(trimmed);
    this.setState({ recentSearches: this.deps.store.getRecentSearches(12) });
  }

  clearRecentSearches(): void {
    this.deps.store.clearRecentSearches();
    this.setState({ recentSearches: [] });
  }

  async loadLyrics(track: Track): Promise<void> {
    if (!track.hasLyrics) {
      this.setState({ lyrics: null, activeLyric: EMPTY_LYRIC });
      return;
    }

    const cached = this.deps.store.getLyricsJson(track.id);
    if (cached !== undefined) {
      const doc = JSON.parse(cached) as LyricsDocument;
      const posMs = this.deps.audio.getPlaybackClockMs();
      this.setState({
        lyrics: doc,
        activeLyric: findActiveLyricPosition(doc, Math.max(0, posMs + this.state.lyricsOffsetMs)),
      });
      return;
    }

    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    try {
      const res = await this.deps.fetcher(
        `${baseUrl}/api/tracks/${encodeURIComponent(track.id)}/lyrics`,
        { headers: this.sync.authHeaders() },
      );
      if (!res.ok) return;
      const raw = await res.text();
      this.deps.store.saveLyricsJson(track.id, raw);
      const doc = JSON.parse(raw) as LyricsDocument;
      if (this.state.currentTrack?.id === track.id) {
        const posMs = this.deps.audio.getPlaybackClockMs();
        this.setState({
          lyrics: doc,
          activeLyric: findActiveLyricPosition(doc, Math.max(0, posMs + this.state.lyricsOffsetMs)),
        });
      }
    } catch {
      // Lyrics fetch failure is non-fatal.
    }
  }

  private buildCachedEntries(list: ReadonlyArray<Track>): ReadonlyArray<CachedTrackEntry> {
    const cachedIds = this.refreshCachedTrackIds();
    const byId = new Map<TrackId, Track>();
    for (const track of this.state.tracks) byId.set(track.id, track);
    for (const track of list) byId.set(track.id, track);

    const entries: Array<CachedTrackEntry> = [];
    let order = 0;
    for (const trackId of cachedIds) {
      order += 1;
      const match = byId.get(trackId);
      entries.push({
        trackId,
        sizeBytes: match?.sizeBytes ?? 0,
        lastUsedAtMs: order,
        pinned: this.state.pinnedTrackIds.has(trackId),
      });
    }
    return entries;
  }

  async resumeRecent(tracks: readonly Track[]) {
    const track = tracks[0];
    if (!track) return;
    const position = this.sync.historyPositions.get(track.id) ?? 0;
    await this.playFromList(
      tracks,
      0,
      "Recently played",
      false,
      position < track.durationMs - 3000 ? position : 0,
    );
  }

  async playFromList(
    list: ReadonlyArray<Track>,
    startIndex: number,
    sourceLabel = "Library",
    shuffle = false,
    positionMs = 0,
  ): Promise<void> {
    if (!list[startIndex]) return;
    const loaded = this.playbackQueue.load(list, startIndex, shuffle);
    list = loaded.queue;
    startIndex = loaded.currentIndex;
    const track = list[startIndex];
    if (track === undefined) return;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    const items = list.map((item) => toAudioQueueItem(baseUrl, item));
    const nextQueue = list;

    const cachedLyrics = this.readCachedLyricsSync(track);
    const savedOffsetMs = this.loadSavedTrackLyricsOffset(track.id);
    this.setState({
      queue: nextQueue,
      shuffle,
      queueSourceLabel: sourceLabel,
      currentIndex: startIndex,
      currentTrack: track,
      lyrics: cachedLyrics,
      activeLyric:
        cachedLyrics !== null
          ? findActiveLyricPosition(cachedLyrics, Math.max(0, savedOffsetMs))
          : EMPTY_LYRIC,
      lyricsOffsetMs: savedOffsetMs,
    });
    this.persistQueueState(nextQueue, startIndex, sourceLabel);

    if (cachedLyrics === null && track.hasLyrics) {
      void this.loadLyrics(track);
    }
    void this.loadSongArtworkPalette(track);

    const revision = ++this.loadRevision;
    await this.deps.audio.loadQueue(items, startIndex);
    if (this.disposed || revision !== this.loadRevision) return;
    this.sync.recordLocalPlay(track.id, positionMs);
    if (positionMs > 0) this.deps.audio.seekTo(positionMs);
    this.deps.audio.play();

    const plan = planLookaheadPrefetch({
      queue: list,
      currentIndex: startIndex,
      network: this.state.network,
      cached: this.buildCachedEntries(list),
      maxCacheBytes: this.deps.maxCacheBytes,
      allowCellularPrefetch: this.state.cellularPrefetchEnabled,
      maxPrefetchBytes: DEFAULT_PREFETCH_BYTE_BUDGET,
    });
    // SimpleCache evicts by actual span bytes. evictTrack also removes a pin.
    const prefetchItems = plan.targets
      .map((target) => {
        const match = list.find((candidate) => candidate.id === target.trackId);
        return match !== undefined ? toAudioQueueItem(baseUrl, match) : undefined;
      })
      .filter((item): item is AudioQueueItem => item !== undefined);

    if (prefetchItems.length > 0) {
      await this.deps.audio.prefetchTracks(prefetchItems);
    }
    this.refreshCachedTrackIds();
  }

  async playTrackAt(index: number): Promise<void> {
    await this.playFromList(this.state.tracks, index, "Library");
  }

  async playShuffledList(list: readonly Track[], sourceLabel = "Shuffled") {
    await this.playFromList(list, 0, sourceLabel, true);
  }

  async playShuffleAll(): Promise<void> {
    await this.playShuffledList(this.state.tracks, "Shuffled library");
  }

  jumpToQueueIndex(index: number): void {
    const list = this.activeQueueList();
    const target = list[index];
    if (target === undefined) return;
    if (this.state.playback.state === "idle" && this.state.queue.length > 0) {
      void this.playFromList(this.state.queue, index, this.state.queueSourceLabel);
      return;
    }
    this.deps.audio.skipToIndex(index);
  }

  async playNextInQueue(track: Track) {
    if (!this.state.queue.length) return this.playFromList([track], 0, "Queue");
    return this.playbackQueue.add(track, true);
  }
  async addToQueue(track: Track) {
    if (!this.state.queue.length) return this.playFromList([track], 0, "Queue");
    return this.playbackQueue.add(track, false);
  }
  async removeQueueItem(index: number) {
    const previous = this.state.currentTrack;
    await this.playbackQueue.remove(index);
    const next = this.state.currentTrack;
    if (next?.id === previous?.id) return;
    const lyrics = next ? this.readCachedLyricsSync(next) : null;
    this.setState({
      lyrics,
      lyricsOffsetMs: next ? this.loadSavedTrackLyricsOffset(next.id) : 0,
      activeLyric: EMPTY_LYRIC,
    });
    if (next) {
      void this.loadSongArtworkPalette(next);
      if (!lyrics && next.hasLyrics) void this.loadLyrics(next);
    }
  }
  async moveQueueItem(fromIndex: number, toIndex: number) {
    return this.playbackQueue.move(fromIndex, toIndex);
  }

  async pinTrack(track: Track): Promise<void> {
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    try {
      await this.deps.audio.pinTracks([toAudioQueueItem(baseUrl, track)]);
    } catch {
      this.setState({
        statusMessage: "Download failed. Check your connection and available storage.",
      });
      return;
    }
    if (this.disposed) return;
    this.deps.store.setTrackPinned(track.id, true);
    this.refreshPinnedTrackIds();
    this.refreshCachedTrackIds();
    this.setState({ statusMessage: `Pinned "${track.title}" for offline playback.` });
  }

  unpinTrack(trackId: TrackId): void {
    this.deps.store.setTrackPinned(trackId, false);
    this.deps.audio.evictTrack(trackId);
    this.refreshPinnedTrackIds();
    this.refreshCachedTrackIds();
  }

  clearOfflineCache(): void {
    this.deps.audio.clearCache();
    this.refreshCachedTrackIds();
    this.setState({
      playback: { ...this.state.playback, cacheUsedBytes: 0 },
      statusMessage: "Temporary audio cleared. Pinned songs kept.",
    });
  }

  togglePlay(): void {
    if (this.state.currentTrack === null) {
      if (this.state.tracks.length > 0) {
        void this.playTrackAt(0);
      }
      return;
    }
    if (this.state.playback.state === "idle" && this.state.queue.length > 0) {
      const startIndex = Math.max(0, this.state.currentIndex);
      void this.playFromList(this.state.queue, startIndex, this.state.queueSourceLabel);
      return;
    }
    const command = this.state.playback.state === "playing" ? "Pause" : "Play";
    const next = this.playbackQueue.transition({ _tag: command });
    if (command === "Pause") this.deps.audio.pause();
    else if (next.status === "playing") {
      if (this.state.playback.state === "ended") this.deps.audio.seekTo(next.positionMs);
      this.deps.audio.play();
    }
  }

  playNext() {
    this.advance("Next");
  }
  playPrevious() {
    this.advance("Previous");
  }
  private advance(direction: "Next" | "Previous") {
    if (!this.state.queue.length) return;
    const next = this.playbackQueue.transition({ _tag: direction });
    if (next.currentIndex !== this.state.currentIndex) this.jumpToQueueIndex(next.currentIndex);
    else if (direction === "Previous" || this.state.repeatMode !== "off") this.seekTo(0);
  }
  toggleShuffle() {
    this.playbackQueue.toggleShuffle();
  }
  cycleRepeatMode() {
    const { repeatMode } = this.playbackQueue.transition({ _tag: "CycleRepeatMode" });
    this.deps.audio.setRepeatMode(repeatMode);
    this.setState({ repeatMode });
  }

  seekTo(positionMs: number): void {
    const { positionMs: clamped } = this.playbackQueue.transition({ _tag: "Seek", positionMs });
    this.deps.audio.seekTo(clamped);
    const activeLyric =
      this.state.lyrics !== null
        ? findActiveLyricPosition(
            this.state.lyrics,
            Math.max(0, clamped + this.state.lyricsOffsetMs),
          )
        : EMPTY_LYRIC;
    this.setState({
      playback: { ...this.state.playback, positionMs: clamped },
      activeLyric,
    });
    this.clock.emitClock(clamped, activeLyric, true);
  }

  previewPlaybackRate(rate: number): void {
    const { playbackRate: clamped } = this.playbackQueue.transition({
      _tag: "SetPlaybackRate",
      rate,
    });
    this.deps.audio.setPlaybackRate(clamped);
  }

  setPlaybackRate(rate: number): void {
    const { playbackRate: clamped } = this.playbackQueue.transition({
      _tag: "SetPlaybackRate",
      rate,
    });
    this.deps.audio.setPlaybackRate(clamped);
    this.setState({ playbackRate: clamped });
    this.clock.refresh();
  }

  setReplayGainMode(mode: ReplayGainMode): void {
    this.deps.audio.setReplayGain(mode, 0);
    this.setState({ replayGainMode: mode });
  }

  cycleReplayGain(): void {
    const order: ReadonlyArray<ReplayGainMode> = ["track", "album", "off"];
    const next = order[(order.indexOf(this.state.replayGainMode) + 1) % order.length] ?? "track";
    this.setReplayGainMode(next);
  }
}

export const createMobileGraceController = (
  deps: Pick<MobileGraceDeps, "audio" | "store"> &
    Partial<Omit<MobileGraceDeps, "audio" | "store">>,
): MobileGraceController =>
  new MobileGraceController({
    audio: deps.audio,
    store: deps.store,
    fetcher: deps.fetcher ?? fetch,
    dbPath: deps.dbPath ?? "grace-mobile.sqlite",
    maxCacheBytes: deps.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES,
    enableAnimationClock: deps.enableAnimationClock ?? true,
    ...(deps.createWebSocket !== undefined ? { createWebSocket: deps.createWebSocket } : {}),
  });

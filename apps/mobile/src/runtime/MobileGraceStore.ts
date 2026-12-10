// @effect-diagnostics globalFetch:off globalTimers:off -- mobile external store coordinating Nitro audio, Nitro SQLite store, sleep timer, and karaoke clock.
import {
  type ActiveLyricPosition,
  DEFAULT_GRACE_THEME_ID,
  findActiveLyricPosition,
  type GraceAppearanceMode,
  type GraceThemeId,
  isGraceAppearanceMode,
  isGraceThemeId,
  type NetworkProfile,
  planLookaheadPrefetch,
} from "@grace/client-runtime";
import type { LyricsDocument, SyncDeltaResponse, Track, TrackId } from "@grace/contracts";
import type {
  AudioPlaybackSnapshot,
  AudioQueueItem,
  GraceAudio,
  ReplayGainMode,
} from "@grace/mobile-audio-native";
import type { GraceStore } from "@grace/mobile-store-native";

export type MobileRepeatMode = "off" | "all" | "one";
export type MobileSleepTimerMode = "off" | "timed" | "end-of-track";

export interface MobileLyricsPrefs {
  readonly showRomanization: boolean;
  readonly showTranslation: boolean;
  readonly showBackgroundVoices: boolean;
}

export interface MobileGraceState {
  readonly serverUrl: string;
  readonly authToken: string;
  readonly appearanceMode: GraceAppearanceMode;
  readonly themeId: GraceThemeId;
  readonly network: NetworkProfile;
  readonly query: string;
  readonly tracks: ReadonlyArray<Track>;
  readonly queue: ReadonlyArray<Track>;
  readonly queueSourceLabel: string;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly trackCount: number;
  readonly syncCursor: number;
  readonly isSyncing: boolean;
  readonly currentIndex: number;
  readonly currentTrack: Track | null;
  readonly lyrics: LyricsDocument | null;
  readonly activeLyric: ActiveLyricPosition;
  readonly lyricsOffsetMs: number;
  readonly lyricsPrefs: MobileLyricsPrefs;
  readonly playback: AudioPlaybackSnapshot;
  readonly shuffle: boolean;
  readonly repeatMode: MobileRepeatMode;
  readonly replayGainMode: ReplayGainMode;
  readonly sleepTimerMode: MobileSleepTimerMode;
  readonly sleepTimerMinutes: number | null;
  readonly statusMessage: string | null;
}

export interface MobileGraceDeps {
  readonly audio: GraceAudio;
  readonly store: GraceStore;
  readonly fetcher: typeof fetch;
  readonly dbPath: string;
  readonly maxCacheBytes: number;
  readonly enableAnimationClock: boolean;
}

const DEFAULT_SERVER_URL = "https://grace.c-137.me";
const META_SERVER_URL = "server_url";
const META_AUTH_TOKEN = "auth_token";
const META_APPEARANCE_MODE = "appearance_mode";
const META_THEME_ID = "theme_id";
const META_LYRICS_PREFS = "lyrics_prefs";
const DEFAULT_MAX_CACHE_BYTES = 512 * 1024 * 1024;
const EMPTY_LYRIC: ActiveLyricPosition = { lineIndex: -1, wordIndex: -1, wordProgress: 0 };

const DEFAULT_LYRICS_PREFS: MobileLyricsPrefs = {
  showRomanization: true,
  showTranslation: true,
  showBackgroundVoices: true,
};

const sanitizeErrorMessage = (error: unknown, fallback: string): string => {
  if (!(error instanceof Error)) return fallback;
  const firstLine = error.message.split("\n")[0]?.trim() ?? "";
  if (firstLine.length === 0) return fallback;
  return firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine;
};

const INITIAL_PLAYBACK: AudioPlaybackSnapshot = {
  state: "idle",
  currentIndex: -1,
  positionMs: 0,
  durationMs: 0,
  bufferedMs: 0,
  cacheUsedBytes: 0,
};

const normalizeServerUrl = (raw: string): string => raw.trim().replace(/\/+$/u, "");

const toAudioQueueItem = (serverUrl: string, track: Track): AudioQueueItem => ({
  trackId: track.id,
  streamUrl: `${serverUrl}/api/tracks/${encodeURIComponent(track.id)}/stream`,
  title: track.title,
  artist: track.artist,
  album: track.album,
  durationMs: track.durationMs,
  sizeBytes: track.sizeBytes,
  ...(track.replayGainTrackDb !== undefined ? { replayGainTrackDb: track.replayGainTrackDb } : {}),
  ...(track.replayGainAlbumDb !== undefined ? { replayGainAlbumDb: track.replayGainAlbumDb } : {}),
  ...(track.coverHash !== undefined
    ? { artworkUrl: `${serverUrl}/api/covers/${encodeURIComponent(track.coverHash)}` }
    : {}),
});

const parseLyricsPrefs = (raw: string | undefined): MobileLyricsPrefs => {
  if (raw === undefined) return DEFAULT_LYRICS_PREFS;
  try {
    const parsed = JSON.parse(raw) as Partial<MobileLyricsPrefs>;
    return {
      showRomanization:
        typeof parsed.showRomanization === "boolean"
          ? parsed.showRomanization
          : DEFAULT_LYRICS_PREFS.showRomanization,
      showTranslation:
        typeof parsed.showTranslation === "boolean"
          ? parsed.showTranslation
          : DEFAULT_LYRICS_PREFS.showTranslation,
      showBackgroundVoices:
        typeof parsed.showBackgroundVoices === "boolean"
          ? parsed.showBackgroundVoices
          : DEFAULT_LYRICS_PREFS.showBackgroundVoices,
    };
  } catch {
    return DEFAULT_LYRICS_PREFS;
  }
};

export class MobileGraceController {
  private readonly listeners = new Set<() => void>();
  private readonly deps: MobileGraceDeps;
  private initialized = false;
  private unsubscribeAudio: (() => void) | null = null;
  private rafId: number | null = null;
  private sleepTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private shuffleStep = 1;
  private state: MobileGraceState;

  constructor(deps: MobileGraceDeps) {
    this.deps = deps;
    this.state = {
      serverUrl: DEFAULT_SERVER_URL,
      authToken: "",
      appearanceMode: "system",
      themeId: DEFAULT_GRACE_THEME_ID,
      network: "lan-wifi",
      query: "",
      tracks: [],
      queue: [],
      queueSourceLabel: "Library",
      favoriteIds: new Set<TrackId>(),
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

  private setState(patch: Partial<MobileGraceState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  initialize(): void {
    if (this.initialized) return;
    this.initialized = true;
    try {
      this.deps.store.open(this.deps.dbPath);
      const savedServerUrl = this.deps.store.getMeta(META_SERVER_URL);
      const savedAuthToken = this.deps.store.getMeta(META_AUTH_TOKEN) ?? "";
      const savedMode = this.deps.store.getMeta(META_APPEARANCE_MODE);
      const savedThemeId = this.deps.store.getMeta(META_THEME_ID);
      const savedLyricsPrefs = parseLyricsPrefs(this.deps.store.getMeta(META_LYRICS_PREFS));
      const appearanceMode: GraceAppearanceMode = isGraceAppearanceMode(savedMode)
        ? savedMode
        : "system";
      const themeId: GraceThemeId = isGraceThemeId(savedThemeId)
        ? savedThemeId
        : DEFAULT_GRACE_THEME_ID;
      const serverUrl =
        savedServerUrl !== undefined && savedServerUrl.trim().length > 0
          ? savedServerUrl.trim()
          : DEFAULT_SERVER_URL;
      const cursor = this.deps.store.getSyncCursor();
      const tracks = this.readLocalTracks("");
      const trackCount = this.deps.store.getTrackCount();
      this.deps.audio.setAuthHeader(
        savedAuthToken.trim().length > 0 ? `Bearer ${savedAuthToken.trim()}` : "",
      );
      this.deps.audio.configurePrefetch(
        this.deps.maxCacheBytes,
        this.state.network === "lan-wifi" ? 2 : 1,
        this.state.network === "lan-wifi" ? "lossless" : "opus-320",
      );
      this.deps.audio.setReplayGain(this.state.replayGainMode, 0);
      this.unsubscribeAudio = this.deps.audio.onStateChange((snapshot) =>
        this.handlePlaybackSnapshot(snapshot),
      );
      this.setState({
        serverUrl,
        authToken: savedAuthToken,
        appearanceMode,
        themeId,
        lyricsPrefs: savedLyricsPrefs,
        tracks,
        trackCount,
        syncCursor: cursor,
        playback: this.deps.audio.getSnapshot(),
      });
    } catch (error) {
      this.setState({
        statusMessage: sanitizeErrorMessage(error, "Could not open local native store."),
      });
    }
  }

  dispose(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.sleepTimeoutId !== null) {
      clearTimeout(this.sleepTimeoutId);
      this.sleepTimeoutId = null;
    }
    this.unsubscribeAudio?.();
    this.unsubscribeAudio = null;
    this.deps.store.close();
  }

  private readLocalTracks(query: string): ReadonlyArray<Track> {
    const raw = this.deps.store.searchTracksJson(query, 200);
    return JSON.parse(raw) as ReadonlyArray<Track>;
  }

  private activeQueueList(): ReadonlyArray<Track> {
    return this.state.queue.length > 0 ? this.state.queue : this.state.tracks;
  }

  private handlePlaybackSnapshot(snapshot: AudioPlaybackSnapshot): void {
    const posMs = this.deps.audio.getPlaybackClockMs();
    const activeIndex = Math.floor(snapshot.currentIndex);
    const activeList = this.activeQueueList();
    const nextTrack =
      activeIndex >= 0 && activeIndex < activeList.length
        ? (activeList[activeIndex] ?? null)
        : this.state.currentTrack;

    const trackChanged = nextTrack !== null && nextTrack.id !== this.state.currentTrack?.id;
    if (trackChanged && this.state.sleepTimerMode === "end-of-track") {
      this.deps.audio.pause();
      this.setState({
        sleepTimerMode: "off",
        sleepTimerMinutes: null,
        statusMessage: "Sleep timer paused playback.",
      });
    }

    const activeLyric =
      !trackChanged && this.state.lyrics !== null
        ? findActiveLyricPosition(this.state.lyrics, Math.max(0, posMs + this.state.lyricsOffsetMs))
        : EMPTY_LYRIC;

    this.setState({
      playback: { ...snapshot, positionMs: posMs },
      currentIndex: activeIndex,
      currentTrack: nextTrack,
      activeLyric,
    });

    if (trackChanged && nextTrack !== null) {
      void this.loadLyrics(nextTrack);
    }
    this.ensureKaraokeClock(snapshot.state === "playing");
  }

  private ensureKaraokeClock(running: boolean): void {
    if (!this.deps.enableAnimationClock || typeof requestAnimationFrame !== "function") return;
    if (!running) {
      if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      return;
    }
    if (this.rafId !== null) return;

    const tick = () => {
      if (this.state.playback.state !== "playing") {
        this.rafId = null;
        return;
      }
      this.sampleKaraokeClock();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  // Direct synchronous JSI clock read for 120 fps karaoke highlighting.
  sampleKaraokeClock(): ActiveLyricPosition {
    const posMs = this.deps.audio.getPlaybackClockMs();
    const activeLyric =
      this.state.lyrics !== null
        ? findActiveLyricPosition(this.state.lyrics, Math.max(0, posMs + this.state.lyricsOffsetMs))
        : EMPTY_LYRIC;
    this.setState({
      playback: { ...this.state.playback, positionMs: posMs },
      activeLyric,
    });
    return activeLyric;
  }

  private authHeaders(): Record<string, string> {
    const token = this.state.authToken.trim();
    return token.length > 0 ? { Authorization: `Bearer ${token}` } : {};
  }

  toggleFavorite(trackId: TrackId): void {
    const next = new Set(this.state.favoriteIds);
    const shouldFav = !next.has(trackId);
    if (shouldFav) {
      next.add(trackId);
    } else {
      next.delete(trackId);
    }
    this.setState({ favoriteIds: next });
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    void this.deps
      .fetcher(`${baseUrl}/api/tracks/${encodeURIComponent(trackId)}/favorite`, {
        method: shouldFav ? "PUT" : "DELETE",
        headers: this.authHeaders(),
      })
      .catch(() => {
        // Optimistic favorite state survives offline.
      });
  }

  adjustLyricsOffset(deltaMs: number): void {
    const nextOffset =
      deltaMs === 0 ? 0 : Math.max(-5_000, Math.min(5_000, this.state.lyricsOffsetMs + deltaMs));
    this.state = { ...this.state, lyricsOffsetMs: nextOffset };
    this.sampleKaraokeClock();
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

  setServerUrl(url: string): void {
    this.setState({ serverUrl: url });
    try {
      this.deps.store.setMeta(META_SERVER_URL, url.trim());
    } catch {
      // Ignore if store has not opened yet.
    }
  }

  setAuthToken(token: string): void {
    const trimmed = token.trim();
    this.setState({ authToken: token });
    this.deps.audio.setAuthHeader(trimmed.length > 0 ? `Bearer ${trimmed}` : "");
    try {
      this.deps.store.setMeta(META_AUTH_TOKEN, trimmed);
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

  setThemeId(themeId: GraceThemeId): void {
    this.setState({ themeId });
    try {
      this.deps.store.setMeta(META_THEME_ID, themeId);
    } catch {
      // Ignore if store has not opened yet.
    }
  }

  setSleepTimer(setting: number | "end-of-track" | null): void {
    if (this.sleepTimeoutId !== null) {
      clearTimeout(this.sleepTimeoutId);
      this.sleepTimeoutId = null;
    }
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
    const minutes = Math.max(1, setting);
    const ms = minutes * 60_000;
    this.sleepTimeoutId = setTimeout(() => {
      this.sleepTimeoutId = null;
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
      statusMessage: `Sleep timer set for ${minutes} min.`,
    });
  }

  dismissStatusMessage(): void {
    this.setState({ statusMessage: null });
  }

  getMobileLoginUrl(): string {
    return `${normalizeServerUrl(this.state.serverUrl)}/api/auth/mobile-login`;
  }

  async exchangeMobileLoginCode(code: string): Promise<boolean> {
    const trimmed = code.trim();
    if (trimmed.length === 0) return false;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    this.setState({ statusMessage: "Signing in with Authelia..." });
    try {
      const res = await this.deps.fetcher(`${baseUrl}/api/auth/mobile-exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: trimmed, label: "Grace Android" }),
      });
      if (!res.ok) {
        this.setState({ statusMessage: `Sign-in failed (${res.status}). Try again.` });
        return false;
      }
      const data = (await res.json()) as {
        readonly token?: string;
        readonly user?: { readonly displayName?: string };
      };
      if (typeof data.token !== "string" || data.token.length === 0) {
        this.setState({ statusMessage: "Sign-in response missing token." });
        return false;
      }
      this.setAuthToken(data.token);
      this.setState({
        statusMessage: `Signed in${data.user?.displayName ? ` as ${data.user.displayName}` : ""}. Syncing library...`,
      });
      await this.syncLibrary();
      return true;
    } catch (error) {
      this.setState({
        statusMessage: sanitizeErrorMessage(error, "Could not complete sign-in."),
      });
      return false;
    }
  }

  setNetworkProfile(network: NetworkProfile): void {
    this.deps.audio.configurePrefetch(
      this.deps.maxCacheBytes,
      network === "lan-wifi" ? 2 : 1,
      network === "lan-wifi" ? "lossless" : "opus-320",
    );
    this.setState({ network });
  }

  searchLocal(query: string): void {
    const tracks = this.readLocalTracks(query);
    this.setState({ query, tracks });
  }

  async syncLibrary(): Promise<void> {
    if (this.state.isSyncing) return;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    this.setState({ isSyncing: true, statusMessage: "Syncing library deltas..." });

    try {
      let cursor = this.deps.store.getSyncCursor();
      let hasMore = true;
      let totalUpserted = 0;
      let totalRemoved = 0;

      while (hasMore) {
        const res = await this.deps.fetcher(`${baseUrl}/api/sync?cursor=${cursor}&limit=200`, {
          headers: this.authHeaders(),
        });
        if (!res.ok) {
          throw new Error(`Sync failed (${res.status})`);
        }
        const delta = (await res.json()) as SyncDeltaResponse;
        if (delta.upsertedTracks.length > 0) {
          totalUpserted += this.deps.store.upsertTracksJson(JSON.stringify(delta.upsertedTracks));
        }
        if (delta.removedTrackIds.length > 0) {
          totalRemoved += this.deps.store.removeTrackIds([...delta.removedTrackIds]);
        }
        cursor = delta.cursor;
        this.deps.store.setSyncCursor(cursor);
        hasMore = delta.hasMore;
      }

      let favoriteIds = this.state.favoriteIds;
      try {
        const favRes = await this.deps.fetcher(`${baseUrl}/api/favorites`, {
          headers: this.authHeaders(),
        });
        if (favRes.ok) {
          const favJson = (await favRes.json()) as { readonly trackIds?: ReadonlyArray<TrackId> };
          if (Array.isArray(favJson.trackIds)) {
            favoriteIds = new Set(favJson.trackIds);
          }
        }
      } catch {
        // Non-fatal if favorites endpoint is temporarily unreachable.
      }

      const tracks = this.readLocalTracks(this.state.query);
      const trackCount = this.deps.store.getTrackCount();
      this.setState({
        isSyncing: false,
        tracks,
        favoriteIds,
        trackCount,
        syncCursor: cursor,
        statusMessage: `Synced ${totalUpserted} updated, ${totalRemoved} removed (${trackCount} local).`,
      });
    } catch (error) {
      this.setState({
        isSyncing: false,
        statusMessage: sanitizeErrorMessage(error, "Library sync failed."),
      });
    }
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
        { headers: this.authHeaders() },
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

  async playFromList(
    list: ReadonlyArray<Track>,
    startIndex: number,
    sourceLabel = "Library",
  ): Promise<void> {
    const track = list[startIndex];
    if (track === undefined) return;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    const items = list.map((item) => toAudioQueueItem(baseUrl, item));

    this.setState({
      queue: [...list],
      queueSourceLabel: sourceLabel,
      currentIndex: startIndex,
      currentTrack: track,
      lyrics: null,
      activeLyric: EMPTY_LYRIC,
      lyricsOffsetMs: 0,
    });

    await this.deps.audio.loadQueue(items, startIndex);
    this.deps.audio.play();
    void this.loadLyrics(track);

    const plan = planLookaheadPrefetch({
      queue: list,
      currentIndex: startIndex,
      network: this.state.network,
      cached: [],
      maxCacheBytes: this.deps.maxCacheBytes,
    });
    const prefetchItems = plan.targets
      .map((target) => {
        const match = list.find((candidate) => candidate.id === target.trackId);
        return match !== undefined ? toAudioQueueItem(baseUrl, match) : undefined;
      })
      .filter((item): item is AudioQueueItem => item !== undefined);

    if (prefetchItems.length > 0) {
      void this.deps.audio.prefetchTracks(prefetchItems);
    }
  }

  async playTrackAt(index: number): Promise<void> {
    await this.playFromList(this.state.tracks, index, "Library");
  }

  async playShuffledList(list: ReadonlyArray<Track>, sourceLabel = "Shuffled"): Promise<void> {
    if (list.length === 0) return;
    const copy = [...list];
    this.shuffleStep += 1;
    let seed = (this.shuffleStep * 2654435761 + list.length * 1013904223) >>> 0;
    for (let i = copy.length - 1; i > 0; i -= 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      const tmp = copy[i];
      const swap = copy[j];
      if (tmp !== undefined && swap !== undefined) {
        copy[i] = swap;
        copy[j] = tmp;
      }
    }
    this.setState({ shuffle: true });
    await this.playFromList(copy, 0, sourceLabel);
  }

  async playShuffleAll(): Promise<void> {
    await this.playShuffledList(this.state.tracks, "Shuffled library");
  }

  jumpToQueueIndex(index: number): void {
    const list = this.activeQueueList();
    const target = list[index];
    if (target === undefined) return;
    this.deps.audio.skipToIndex(index);
  }

  playNextInQueue(track: Track): void {
    const list = this.activeQueueList();
    if (list.length === 0) {
      void this.playFromList([track], 0, "Queue");
      return;
    }
    const insertAt = Math.min(list.length, Math.max(0, this.state.currentIndex + 1));
    const nextQueue = [...list.slice(0, insertAt), track, ...list.slice(insertAt)];
    this.setState({
      queue: nextQueue,
      statusMessage: `Playing "${track.title}" next.`,
    });
  }

  addToQueue(track: Track): void {
    const list = this.activeQueueList();
    if (list.length === 0) {
      void this.playFromList([track], 0, "Queue");
      return;
    }
    this.setState({
      queue: [...list, track],
      statusMessage: `Added "${track.title}" to queue.`,
    });
  }

  togglePlay(): void {
    if (this.state.currentTrack === null) {
      if (this.state.tracks.length > 0) {
        void this.playTrackAt(0);
      }
      return;
    }
    if (this.state.playback.state === "playing") {
      this.deps.audio.pause();
    } else {
      this.deps.audio.play();
    }
  }

  playNext(): void {
    const count = this.activeQueueList().length;
    if (count === 0) return;
    if (this.state.repeatMode === "one" && this.state.currentIndex >= 0) {
      this.seekTo(0);
      return;
    }
    if (this.state.shuffle && count > 1) {
      this.shuffleStep += 1;
      let candidate = (this.state.currentIndex + this.shuffleStep * 7 + 3) % count;
      if (candidate === this.state.currentIndex) {
        candidate = (candidate + 1) % count;
      }
      this.deps.audio.skipToIndex(candidate);
      return;
    }
    const next = this.state.currentIndex + 1;
    if (next >= 0 && next < count) {
      this.deps.audio.skipToIndex(next);
    } else if (this.state.repeatMode === "all") {
      this.deps.audio.skipToIndex(0);
    }
  }

  toggleShuffle(): void {
    this.setState({ shuffle: !this.state.shuffle });
  }

  cycleRepeatMode(): void {
    const order: ReadonlyArray<MobileRepeatMode> = ["off", "all", "one"];
    const next = order[(order.indexOf(this.state.repeatMode) + 1) % order.length] ?? "off";
    this.setState({ repeatMode: next });
  }

  playPrevious(): void {
    const prev = this.state.currentIndex - 1;
    if (prev >= 0) {
      this.deps.audio.skipToIndex(prev);
    }
  }

  seekTo(positionMs: number): void {
    const clamped = Math.max(0, positionMs);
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
  });

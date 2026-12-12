// @effect-diagnostics globalFetch:off globalTimers:off -- mobile external store coordinating Nitro audio, Nitro SQLite store, WebSocket sync, sleep timer, and karaoke clock.
import {
  type ActiveLyricPosition,
  type CachedTrackEntry,
  DEFAULT_GRACE_THEME_ID,
  findActiveLyricPosition,
  type GraceAppearanceMode,
  type GraceMobileThemeId,
  type GraceThemeTokens,
  isGraceAppearanceMode,
  isGraceMobileThemeId,
  type NetworkProfile,
  nextReconnectDelayMs,
  planLookaheadPrefetch,
  type SongArtworkPalette,
} from "@grace/client-runtime";
import {
  type LyricsDocument,
  type PlaybackQueueState,
  type SyncDeltaResponse,
  type Track,
  TrackId,
  type WsServerMessage,
} from "@grace/contracts";
import type {
  AudioPlaybackSnapshot,
  AudioQueueItem,
  GraceAudio,
  ReplayGainMode,
} from "@grace/mobile-audio-native";
import type { GraceStore } from "@grace/mobile-store-native";

export type MobileRepeatMode = "off" | "all" | "one";
export type MobileSleepTimerMode = "off" | "timed" | "end-of-track";
export type MobileConnectionState =
  | "unauthenticated"
  | "connecting"
  | "online"
  | "auth-expired"
  | "offline";
export type MobileWsStatus = "disconnected" | "connecting" | "live";

export interface MobileLyricsPrefs {
  readonly showRomanization: boolean;
  readonly showTranslation: boolean;
  readonly showBackgroundVoices: boolean;
}

export interface MobileWebSocketLike {
  readonly readyState: number;
  addEventListener(type: "open" | "error" | "close", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}

export interface MaterialYouPalettes {
  readonly light: GraceThemeTokens;
  readonly dark: GraceThemeTokens;
}

export interface MobilePlaybackClock {
  readonly positionMs: number;
  readonly activeLyric: ActiveLyricPosition;
}

export interface MobileGraceState {
  readonly serverUrl: string;
  readonly authToken: string;
  readonly connectionState: MobileConnectionState;
  readonly wsStatus: MobileWsStatus;
  readonly appearanceMode: GraceAppearanceMode;
  readonly themeId: GraceMobileThemeId;
  readonly matchSongColors: boolean;
  readonly materialYouPalettes: MaterialYouPalettes | null;
  readonly songPalette: SongArtworkPalette | null;
  readonly network: NetworkProfile;
  readonly query: string;
  readonly tracks: ReadonlyArray<Track>;
  readonly queue: ReadonlyArray<Track>;
  readonly queueSourceLabel: string;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly cachedTrackIds: ReadonlySet<TrackId>;
  readonly pinnedTrackIds: ReadonlySet<TrackId>;
  readonly recentSearches: ReadonlyArray<string>;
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
  readonly playbackRate: number;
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
  readonly createWebSocket?: (url: string) => MobileWebSocketLike;
}

interface PendingPkceChallenge {
  readonly state: string;
  readonly codeVerifier: string;
}

interface PersistedQueueSnapshot {
  readonly queue?: ReadonlyArray<Track>;
  readonly currentIndex?: number;
  readonly queueSourceLabel?: string;
}

interface PendingFavoriteOp {
  readonly trackId: string;
  readonly isFavorite: boolean;
}

const DEFAULT_SERVER_URL = "https://grace.c-137.me";
const META_SERVER_URL = "server_url";
const META_AUTH_TOKEN = "auth_token";
const META_APPEARANCE_MODE = "appearance_mode";
const META_THEME_ID = "theme_id";
const META_MATCH_SONG_COLORS = "match_song_colors";
const META_LYRICS_PREFS = "lyrics_prefs";
const META_LYRICS_OFFSET_PREFIX = "lyrics_offset:";
const DEFAULT_MAX_CACHE_BYTES = 512 * 1024 * 1024;
const EMPTY_LYRIC: ActiveLyricPosition = { lineIndex: -1, wordIndex: -1, wordProgress: 0 };
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const DEFAULT_LYRICS_PREFS: MobileLyricsPrefs = {
  showRomanization: true,
  showTranslation: true,
  showBackgroundVoices: true,
};

const sanitizeErrorMessage = (error: unknown, fallback: string): string => {
  if (!(error instanceof Error)) return fallback;
  const firstLine = error.message.split("\n")[0]?.trim() ?? "";
  if (firstLine.length === 0) return fallback;
  if (/CLEARTEXT communication/iu.test(firstLine)) {
    return "HTTPS is required for remote servers.";
  }
  if (/Unable to resolve host|UnknownHostException/iu.test(firstLine)) {
    return "Server host could not be reached. Check the URL.";
  }
  if (/Failed to connect|ConnectException|ECONNREFUSED|Network request failed/iu.test(firstLine)) {
    return "Could not connect to the Grace server.";
  }
  if (/SocketTimeoutException|timed out/iu.test(firstLine)) {
    return "Connection to the Grace server timed out.";
  }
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

const toWsUrl = (baseUrl: string, ticket: string): string => {
  const wsBase = baseUrl.replace(/^http:/iu, "ws:").replace(/^https:/iu, "wss:");
  return `${wsBase}/api/ws?ticket=${encodeURIComponent(ticket)}`;
};

const toBase64Url = (base64: string): string =>
  base64.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");

const bytesToBase64Url = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >> 18) & 63] ?? "";
    out += BASE64_ALPHABET[(triple >> 12) & 63] ?? "";
    if (i + 1 < bytes.length) {
      out += BASE64_ALPHABET[(triple >> 6) & 63] ?? "";
    }
    if (i + 2 < bytes.length) {
      out += BASE64_ALPHABET[triple & 63] ?? "";
    }
  }
  return toBase64Url(out);
};

const toTrackIdSet = (ids: ReadonlyArray<string>): ReadonlySet<TrackId> => {
  const result = new Set<TrackId>();
  for (const id of ids) {
    if (id.length > 0) {
      result.add(TrackId.make(id));
    }
  }
  return result;
};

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

const parsePersistedQueue = (
  raw: string | undefined,
): {
  readonly queue: ReadonlyArray<Track>;
  readonly currentIndex: number;
  readonly queueSourceLabel: string;
} | null => {
  if (raw === undefined || raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as PersistedQueueSnapshot;
    if (!Array.isArray(parsed.queue) || parsed.queue.length === 0) return null;
    const rawIndex =
      typeof parsed.currentIndex === "number" && Number.isFinite(parsed.currentIndex)
        ? Math.floor(parsed.currentIndex)
        : 0;
    const currentIndex =
      rawIndex >= 0 && rawIndex < parsed.queue.length ? rawIndex : parsed.queue.length > 0 ? 0 : -1;
    const queueSourceLabel =
      typeof parsed.queueSourceLabel === "string" && parsed.queueSourceLabel.trim().length > 0
        ? parsed.queueSourceLabel
        : "Queue";
    return {
      queue: parsed.queue,
      currentIndex,
      queueSourceLabel,
    };
  } catch {
    return null;
  }
};

const parseCallbackUri = (
  rawUrl: string,
): { readonly kind: "auth-callback" | "pair"; readonly params: Record<string, string> } | null => {
  const trimmed = rawUrl.trim();
  const [withoutHash] = trimmed.split("#", 1);
  if (withoutHash === undefined) return null;
  const qIndex = withoutHash.indexOf("?");
  const base = qIndex === -1 ? withoutHash : withoutHash.slice(0, qIndex);
  const query = qIndex === -1 ? "" : withoutHash.slice(qIndex + 1);
  let kind: "auth-callback" | "pair" | null = null;
  if (/^grace:\/\/auth\/callback\/?$/iu.test(base)) {
    kind = "auth-callback";
  } else if (/^grace:\/\/pair\/?$/iu.test(base)) {
    kind = "pair";
  } else {
    return null;
  }
  const params: Record<string, string> = {};
  if (query.length > 0) {
    for (const part of query.split("&")) {
      if (part.length === 0) continue;
      const eqIndex = part.indexOf("=");
      const rawKey = eqIndex === -1 ? part : part.slice(0, eqIndex);
      const rawVal = eqIndex === -1 ? "" : part.slice(eqIndex + 1);
      try {
        const key = decodeURIComponent(rawKey.replace(/\+/gu, " "));
        const val = decodeURIComponent(rawVal.replace(/\+/gu, " "));
        params[key] = val;
      } catch {
        // Ignore malformed percent-encoding in callback parameters.
      }
    }
  }
  return { kind, params };
};

export class MobileGraceController {
  private readonly listeners = new Set<() => void>();
  private readonly clockListeners = new Set<() => void>();
  private clockState: MobilePlaybackClock = { positionMs: 0, activeLyric: EMPTY_LYRIC };
  private readonly deps: MobileGraceDeps;
  private readonly pendingFavoriteRequests = new Set<Promise<void>>();
  private initialized = false;
  private disposed = false;
  private unsubscribeAudio: (() => void) | null = null;
  private unsubscribeRemoteAction: (() => void) | null = null;
  private clockTimerId: ReturnType<typeof setInterval> | null = null;
  private sleepTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private sleepFinishCurrentTrack = false;
  private wsReconnectTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private ws: MobileWebSocketLike | null = null;
  private wsReconnectAttempt = 0;
  private wsSuspended = false;
  private pendingPkce: PendingPkceChallenge | null = null;
  private shuffleStep = 1;
  private readonly songPaletteCache = new Map<string, SongArtworkPalette>();
  private state: MobileGraceState;

  constructor(deps: MobileGraceDeps) {
    this.deps = deps;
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
      query: "",
      tracks: [],
      queue: [],
      queueSourceLabel: "Library",
      favoriteIds: new Set<TrackId>(),
      cachedTrackIds: new Set<TrackId>(),
      pinnedTrackIds: new Set<TrackId>(),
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

  subscribeClock = (listener: () => void): (() => void) => {
    this.clockListeners.add(listener);
    this.ensureKaraokeClock(this.state.playback.state === "playing");
    return () => {
      this.clockListeners.delete(listener);
      if (this.clockListeners.size === 0) this.stopKaraokeClock();
    };
  };

  getClockSnapshot = (): MobilePlaybackClock => this.clockState;

  private emitClock(positionMs: number, activeLyric: ActiveLyricPosition, force = false): void {
    const prev = this.clockState;
    const lyricChanged =
      prev.activeLyric.lineIndex !== activeLyric.lineIndex ||
      prev.activeLyric.wordIndex !== activeLyric.wordIndex;
    const posChangedEnough = Math.abs(positionMs - prev.positionMs) >= 60;
    if (!force && !lyricChanged && !posChangedEnough) {
      return;
    }
    this.clockState = { positionMs, activeLyric };
    for (const listener of this.clockListeners) {
      listener();
    }
  }

  private setState(patch: Partial<MobileGraceState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  initialize(): void {
    if (this.initialized) return;
    this.initialized = true;
    this.disposed = false;
    try {
      this.deps.store.open(this.deps.dbPath);
      const savedServerUrl = this.deps.store.getMeta(META_SERVER_URL);
      const savedAuthToken = this.deps.store.getMeta(META_AUTH_TOKEN) ?? "";
      const savedMode = this.deps.store.getMeta(META_APPEARANCE_MODE);
      const savedThemeId = this.deps.store.getMeta(META_THEME_ID);
      const savedMatchSongColors = this.deps.store.getMeta(META_MATCH_SONG_COLORS) === "1";
      const savedLyricsPrefs = parseLyricsPrefs(this.deps.store.getMeta(META_LYRICS_PREFS));
      const appearanceMode: GraceAppearanceMode = isGraceAppearanceMode(savedMode)
        ? savedMode
        : "system";
      const themeId: GraceMobileThemeId = isGraceMobileThemeId(savedThemeId)
        ? savedThemeId
        : DEFAULT_GRACE_THEME_ID;
      let materialYouPalettes: MaterialYouPalettes | null = null;
      try {
        const rawMy = this.deps.audio.getMaterialYouPaletteJson();
        if (rawMy.length > 0) {
          const parsedMy = JSON.parse(rawMy) as {
            readonly supported?: boolean;
            readonly light?: GraceThemeTokens;
            readonly dark?: GraceThemeTokens;
          };
          if (
            parsedMy.supported === true &&
            parsedMy.light !== undefined &&
            parsedMy.dark !== undefined
          ) {
            materialYouPalettes = { light: parsedMy.light, dark: parsedMy.dark };
          }
        }
      } catch {
        // Material You is unavailable on non-Android or older API levels.
      }
      const serverUrl =
        savedServerUrl !== undefined && savedServerUrl.trim().length > 0
          ? savedServerUrl.trim()
          : DEFAULT_SERVER_URL;
      const cursor = this.deps.store.getSyncCursor();
      const tracks = this.readLocalTracks("");
      const trackCount = this.deps.store.getTrackCount();
      const favoriteIds = toTrackIdSet(this.deps.store.getFavoriteIds());
      const pinnedTrackIds = toTrackIdSet(this.deps.store.getPinnedTrackIds());
      const recentSearches = this.deps.store.getRecentSearches(12);
      const cachedTrackIds = toTrackIdSet(this.deps.audio.getCachedTrackIds());
      const snapshot = this.deps.audio.getSnapshot();
      const persistedQueue = parsePersistedQueue(this.deps.store.getQueueStateJson());

      const restoredQueue = persistedQueue?.queue ?? [];
      const liveIndex = Math.floor(snapshot.currentIndex);
      const currentIndex =
        snapshot.state !== "idle" && liveIndex >= 0 && liveIndex < restoredQueue.length
          ? liveIndex
          : (persistedQueue?.currentIndex ?? -1);
      const currentTrack =
        currentIndex >= 0 && currentIndex < restoredQueue.length
          ? (restoredQueue[currentIndex] ?? null)
          : null;

      this.deps.audio.setAuthHeader(
        savedAuthToken.trim().length > 0 ? `Bearer ${savedAuthToken.trim()}` : "",
      );
      this.deps.audio.configurePrefetch(
        this.deps.maxCacheBytes,
        this.state.network === "lan-wifi" ? 2 : 1,
        this.state.network === "lan-wifi" ? "lossless" : "opus-320",
      );
      this.deps.audio.setReplayGain(this.state.replayGainMode, 0);
      this.unsubscribeAudio = this.deps.audio.onStateChange((nextSnapshot) =>
        this.handlePlaybackSnapshot(nextSnapshot),
      );
      this.unsubscribeRemoteAction = this.deps.audio.onRemoteAction((action) =>
        this.handleRemoteAction(action),
      );
      this.setState({
        serverUrl,
        authToken: savedAuthToken,
        connectionState: savedAuthToken.trim().length > 0 ? "connecting" : "unauthenticated",
        appearanceMode,
        themeId,
        matchSongColors: savedMatchSongColors,
        materialYouPalettes,
        lyricsPrefs: savedLyricsPrefs,
        tracks,
        queue: restoredQueue,
        queueSourceLabel: persistedQueue?.queueSourceLabel ?? "Library",
        favoriteIds,
        cachedTrackIds,
        pinnedTrackIds,
        recentSearches,
        trackCount,
        syncCursor: cursor,
        currentIndex,
        currentTrack,
        lyricsOffsetMs:
          currentTrack !== null ? this.loadSavedTrackLyricsOffset(currentTrack.id) : 0,
        playback: snapshot,
      });
      if (currentTrack !== null) {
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
    this.disconnectWebSocket();
    this.stopKaraokeClock();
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
    const raw = this.deps.store.searchTracksJson(query, 200);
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
      nextLyrics !== null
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
    this.emitClock(posMs, activeLyric, true);

    if (indexChanged && this.state.queue.length > 0) {
      this.persistQueueState(this.state.queue, activeIndex, this.state.queueSourceLabel);
    }
    if (trackChanged && nextTrack !== null) {
      if (nextLyrics === null && nextTrack.hasLyrics) {
        void this.loadLyrics(nextTrack);
      }
      void this.loadSongArtworkPalette(nextTrack);
    }
    this.ensureKaraokeClock(snapshot.state === "playing");
  }

  private ensureKaraokeClock(running: boolean): void {
    if (!this.deps.enableAnimationClock || !running || this.clockListeners.size === 0) {
      this.stopKaraokeClock();
      return;
    }
    if (this.clockTimerId !== null) return;
    this.clockTimerId = setInterval(() => {
      if (this.state.playback.state !== "playing") {
        this.stopKaraokeClock();
        return;
      }
      this.sampleKaraokeClock();
    }, 100);
  }

  private stopKaraokeClock(): void {
    if (this.clockTimerId !== null) {
      clearInterval(this.clockTimerId);
      this.clockTimerId = null;
    }
  }

  // Direct synchronous JSI clock read routed exclusively to clock subscribers so playback never re-renders the root app tree.
  sampleKaraokeClock(): ActiveLyricPosition {
    const posMs = this.deps.audio.getPlaybackClockMs();
    const activeLyric =
      this.state.lyrics !== null
        ? findActiveLyricPosition(this.state.lyrics, Math.max(0, posMs + this.state.lyricsOffsetMs))
        : EMPTY_LYRIC;
    this.state = {
      ...this.state,
      playback: { ...this.state.playback, positionMs: posMs },
      activeLyric,
    };
    this.emitClock(posMs, activeLyric);
    return activeLyric;
  }

  private authHeaders(): Record<string, string> {
    const token = this.state.authToken.trim();
    return token.length > 0 ? { Authorization: `Bearer ${token}` } : {};
  }

  async probeServer(options?: { readonly notify?: boolean }): Promise<boolean> {
    const notify = options?.notify === true;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    if (baseUrl.length === 0) {
      this.setState({
        connectionState: "offline",
        ...(notify ? { statusMessage: "Enter a server URL first." } : {}),
      });
      return false;
    }
    try {
      const healthRes = await this.deps.fetcher(`${baseUrl}/api/health`, {
        method: "GET",
        cache: "no-store",
      });
      if (!healthRes.ok) {
        this.setState({
          connectionState: "offline",
          ...(notify ? { statusMessage: `Server returned HTTP ${healthRes.status}.` } : {}),
        });
        return false;
      }
      if (this.state.authToken.trim().length > 0) {
        this.setState({
          connectionState: "online",
          ...(notify ? { statusMessage: "Connected to Grace server." } : {}),
        });
        return true;
      }
      try {
        const meRes = await this.deps.fetcher(`${baseUrl}/api/me`, {
          method: "GET",
          cache: "no-store",
        });
        this.setState({
          connectionState: meRes.ok ? "online" : "unauthenticated",
          ...(notify
            ? {
                statusMessage: meRes.ok
                  ? "Connected to Grace server."
                  : "Server reachable. Sign in to sync.",
              }
            : {}),
        });
      } catch {
        this.setState({
          connectionState: "unauthenticated",
          ...(notify ? { statusMessage: "Server reachable. Sign in to sync." } : {}),
        });
      }
      return true;
    } catch (error) {
      this.setState({
        connectionState: "offline",
        ...(notify
          ? { statusMessage: sanitizeErrorMessage(error, "Could not connect to the Grace server.") }
          : {}),
      });
      return false;
    }
  }

  async createPkceLoginRequest(): Promise<{
    readonly url: string;
    readonly state: string;
    readonly codeVerifier: string;
  }> {
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    let codeVerifier = "";
    let state = "";
    let codeChallenge = "";

    try {
      const expoCrypto = await import("expo-crypto");
      codeVerifier = bytesToBase64Url(expoCrypto.getRandomBytes(32));
      state = bytesToBase64Url(expoCrypto.getRandomBytes(16));
      const challengeBase64 = await expoCrypto.digestStringAsync(
        expoCrypto.CryptoDigestAlgorithm.SHA256,
        codeVerifier,
        { encoding: expoCrypto.CryptoEncoding.BASE64 },
      );
      codeChallenge = toBase64Url(challengeBase64);
    } catch {
      const webCrypto = globalThis.crypto;
      if (
        webCrypto === undefined ||
        typeof webCrypto.getRandomValues !== "function" ||
        webCrypto.subtle === undefined
      ) {
        throw new Error("Cryptographic random and SHA-256 support unavailable.");
      }
      const verifierBytes = new Uint8Array(32);
      webCrypto.getRandomValues(verifierBytes);
      const stateBytes = new Uint8Array(16);
      webCrypto.getRandomValues(stateBytes);
      codeVerifier = bytesToBase64Url(verifierBytes);
      state = bytesToBase64Url(stateBytes);
      const digest = await webCrypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(codeVerifier),
      );
      codeChallenge = bytesToBase64Url(new Uint8Array(digest));
    }

    this.pendingPkce = { state, codeVerifier };
    const url = `${baseUrl}/api/auth/mobile-login?code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&state=${encodeURIComponent(state)}`;
    return { url, state, codeVerifier };
  }

  async completeAuthCallbackUrl(url: string): Promise<boolean> {
    const parsed = parseCallbackUri(url);
    if (parsed === null) return false;
    const code = parsed.params.code?.trim() ?? "";
    if (code.length === 0) return false;

    if (parsed.kind === "pair") {
      const server = parsed.params.server?.trim() ?? "";
      if (server.length > 0 && /^https?:\/\//iu.test(server)) {
        this.setServerUrl(normalizeServerUrl(server));
      }
      this.pendingPkce = null;
      return this.exchangeMobileLoginCode(code);
    }

    const callbackState = parsed.params.state?.trim();
    const pending = this.pendingPkce;
    this.pendingPkce = null;
    if (pending !== null) {
      if (callbackState !== pending.state) {
        this.setState({ statusMessage: "Sign-in state mismatch. Try again." });
        return false;
      }
      return this.exchangeMobileLoginCode(code, {
        codeVerifier: pending.codeVerifier,
        state: pending.state,
      });
    }

    return this.exchangeMobileLoginCode(
      code,
      callbackState !== undefined && callbackState.length > 0
        ? { state: callbackState }
        : undefined,
    );
  }

  async signOut(): Promise<void> {
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    if (this.state.authToken.trim().length > 0) {
      try {
        await this.deps.fetcher(`${baseUrl}/api/auth/logout`, {
          method: "POST",
          headers: this.authHeaders(),
        });
      } catch {
        // Network errors during sign-out should not block local credential removal.
      }
    }
    this.pendingPkce = null;
    this.disconnectWebSocket();
    this.setAuthToken("");
    this.setState({
      connectionState: "unauthenticated",
      statusMessage: "Signed out.",
    });
  }

  private scheduleWsReconnect(): void {
    if (
      this.disposed ||
      this.wsSuspended ||
      this.state.connectionState === "auth-expired" ||
      this.state.authToken.trim().length === 0
    ) {
      return;
    }
    if (this.wsReconnectTimeoutId !== null) {
      clearTimeout(this.wsReconnectTimeoutId);
    }
    const delayMs = nextReconnectDelayMs(this.wsReconnectAttempt);
    this.wsReconnectAttempt += 1;
    this.wsReconnectTimeoutId = setTimeout(() => {
      this.wsReconnectTimeoutId = null;
      void this.connectWebSocket();
    }, delayMs);
  }

  private applyRemoteQueue(queueState: PlaybackQueueState): void {
    if (this.state.playback.state === "playing") return;
    const byId = new Map<string, Track>();
    for (const track of this.state.queue) byId.set(track.id, track);
    for (const track of this.state.tracks) byId.set(track.id, track);
    const missing = queueState.trackIds.some((id) => !byId.has(id));
    if (missing) {
      for (const track of JSON.parse(
        this.deps.store.searchTracksJson("", 1000),
      ) as ReadonlyArray<Track>) {
        byId.set(track.id, track);
      }
    }
    const resolved: Array<Track> = [];
    for (const id of queueState.trackIds) {
      const match = byId.get(id);
      if (match !== undefined) resolved.push(match);
    }
    const nextIndex =
      queueState.currentIndex >= 0 && queueState.currentIndex < resolved.length
        ? queueState.currentIndex
        : resolved.length > 0
          ? 0
          : -1;
    const nextTrack = nextIndex >= 0 ? (resolved[nextIndex] ?? null) : null;
    this.setState({
      queue: resolved,
      queueSourceLabel: "Synced queue",
      currentIndex: nextIndex,
      currentTrack: nextTrack,
    });
    this.persistQueueState(resolved, nextIndex, "Synced queue");
  }

  private handleWsMessage(rawData: unknown): void {
    if (typeof rawData !== "string") return;
    let message: WsServerMessage;
    try {
      message = JSON.parse(rawData) as WsServerMessage;
    } catch {
      return;
    }
    if (message._tag === "Hello") {
      this.wsReconnectAttempt = 0;
      this.setState({ wsStatus: "live", connectionState: "online" });
      if (message.syncCursor > this.state.syncCursor) {
        void this.syncLibrary({ silent: true });
      }
      if (this.state.queue.length === 0 && message.queue.trackIds.length > 0) {
        this.applyRemoteQueue(message.queue);
      }
      return;
    }
    if (message._tag === "LibraryUpdated") {
      void this.syncLibrary({ silent: true });
      return;
    }
    if (message._tag === "FavoritesUpdated") {
      const favoriteIds = toTrackIdSet(message.trackIds);
      try {
        this.deps.store.setFavoriteIds([...favoriteIds]);
      } catch {
        // Ignore if store is closed.
      }
      this.setState({ favoriteIds });
      return;
    }
    if (message._tag === "QueueUpdated") {
      this.applyRemoteQueue(message.queue);
    }
  }

  async connectWebSocket(): Promise<void> {
    if (this.disposed || this.wsSuspended) return;
    if (
      this.ws !== null &&
      (this.state.wsStatus === "connecting" || this.state.wsStatus === "live")
    ) {
      return;
    }
    if (this.state.authToken.trim().length === 0 && this.state.connectionState !== "online") {
      this.setState({ wsStatus: "disconnected" });
      return;
    }
    if (this.wsReconnectTimeoutId !== null) {
      clearTimeout(this.wsReconnectTimeoutId);
      this.wsReconnectTimeoutId = null;
    }

    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    this.setState({ wsStatus: "connecting" });

    try {
      const res = await this.deps.fetcher(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: this.authHeaders(),
      });
      if (res.status === 401) {
        this.setState({
          wsStatus: "disconnected",
          connectionState: "auth-expired",
        });
        return;
      }
      if (!res.ok) {
        this.setState({ wsStatus: "disconnected" });
        this.scheduleWsReconnect();
        return;
      }
      const data = (await res.json()) as { readonly ticket?: string };
      if (typeof data.ticket !== "string" || data.ticket.length === 0) {
        this.setState({ wsStatus: "disconnected" });
        this.scheduleWsReconnect();
        return;
      }
      if (this.disposed || this.wsSuspended) {
        this.setState({ wsStatus: "disconnected" });
        return;
      }
      const wsUrl = toWsUrl(baseUrl, data.ticket);
      const socket = this.deps.createWebSocket
        ? this.deps.createWebSocket(wsUrl)
        : typeof WebSocket === "function"
          ? (new WebSocket(wsUrl) as unknown as MobileWebSocketLike)
          : null;
      if (socket === null) {
        this.setState({ wsStatus: "disconnected" });
        return;
      }
      this.ws = socket;
      socket.addEventListener("open", () => {
        if (this.ws !== socket) return;
        this.wsReconnectAttempt = 0;
        this.setState({ wsStatus: "live", connectionState: "online" });
      });
      socket.addEventListener("message", (event) => {
        if (this.ws !== socket) return;
        this.handleWsMessage(event.data);
      });
      socket.addEventListener("error", () => {
        // Close handler manages state transitions and backoff reconnects.
      });
      socket.addEventListener("close", () => {
        if (this.ws !== socket) return;
        this.ws = null;
        this.setState({ wsStatus: "disconnected" });
        this.scheduleWsReconnect();
      });
    } catch {
      this.setState({ wsStatus: "disconnected" });
      this.scheduleWsReconnect();
    }
  }

  disconnectWebSocket(): void {
    if (this.wsReconnectTimeoutId !== null) {
      clearTimeout(this.wsReconnectTimeoutId);
      this.wsReconnectTimeoutId = null;
    }
    this.wsReconnectAttempt = 0;
    const socket = this.ws;
    this.ws = null;
    if (socket !== null) {
      try {
        socket.close();
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }
    if (this.state.wsStatus !== "disconnected") {
      this.setState({ wsStatus: "disconnected" });
    }
  }

  handleAppStateChange(nextState: string): void {
    if (nextState === "background") {
      this.wsSuspended = true;
      this.stopKaraokeClock();
      this.disconnectWebSocket();
      return;
    }
    if (nextState === "active") {
      const wasSuspended = this.wsSuspended;
      this.wsSuspended = false;
      this.ensureKaraokeClock(this.state.playback.state === "playing");
      if (this.state.authToken.trim().length > 0 || this.state.connectionState === "online") {
        if (wasSuspended || this.state.wsStatus === "disconnected") {
          void this.connectWebSocket();
        }
        void this.syncLibrary({ silent: true });
      }
    }
  }

  toggleFavorite(trackId: TrackId): void {
    const next = new Set(this.state.favoriteIds);
    const shouldFav = !next.has(trackId);
    if (shouldFav) {
      next.add(trackId);
    } else {
      next.delete(trackId);
    }
    try {
      this.deps.store.setFavoriteIds([...next]);
    } catch {
      // Ignore if store has not opened yet.
    }
    this.setState({ favoriteIds: next });
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    const req = this.deps
      .fetcher(`${baseUrl}/api/tracks/${encodeURIComponent(trackId)}/favorite`, {
        method: shouldFav ? "PUT" : "DELETE",
        headers: this.authHeaders(),
      })
      .then((res) => {
        if (!res.ok) {
          try {
            this.deps.store.enqueueFavoriteOp(trackId, shouldFav);
          } catch {
            // Ignore if store is closed.
          }
        }
      })
      .catch(() => {
        try {
          this.deps.store.enqueueFavoriteOp(trackId, shouldFav);
        } catch {
          // Ignore if store is closed.
        }
      })
      .finally(() => {
        this.pendingFavoriteRequests.delete(req);
      });
    this.pendingFavoriteRequests.add(req);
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
    this.emitClock(posMs, activeLyric, true);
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
    const nextConnection: MobileConnectionState =
      trimmed.length === 0
        ? "unauthenticated"
        : this.state.connectionState === "unauthenticated" ||
            this.state.connectionState === "auth-expired"
          ? "connecting"
          : this.state.connectionState;
    this.setState({ authToken: token, connectionState: nextConnection });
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

  getMobileLoginUrl(): string {
    return `${normalizeServerUrl(this.state.serverUrl)}/api/auth/mobile-login`;
  }

  async exchangeMobileLoginCode(
    code: string,
    pkce?: { readonly codeVerifier?: string; readonly state?: string },
  ): Promise<boolean> {
    const trimmed = code.trim();
    if (trimmed.length === 0) return false;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    this.setState({ connectionState: "connecting", statusMessage: "Signing in with Authelia..." });
    try {
      const res = await this.deps.fetcher(`${baseUrl}/api/auth/mobile-exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: trimmed,
          label: "Grace Android",
          ...(pkce?.codeVerifier !== undefined ? { codeVerifier: pkce.codeVerifier } : {}),
          ...(pkce?.state !== undefined ? { state: pkce.state } : {}),
        }),
      });
      if (!res.ok) {
        this.setState({
          connectionState:
            this.state.authToken.trim().length > 0 ? "auth-expired" : "unauthenticated",
          statusMessage: `Sign-in failed (${res.status}). Try again.`,
        });
        return false;
      }
      const data = (await res.json()) as {
        readonly token?: string;
        readonly user?: { readonly displayName?: string };
      };
      if (typeof data.token !== "string" || data.token.length === 0) {
        this.setState({
          connectionState: "unauthenticated",
          statusMessage: "Sign-in response missing token.",
        });
        return false;
      }
      this.setAuthToken(data.token);
      this.setState({
        connectionState: "online",
        statusMessage: `Signed in${data.user?.displayName ? ` as ${data.user.displayName}` : ""}. Syncing library...`,
      });
      await this.syncLibrary();
      await this.connectWebSocket();
      return true;
    } catch (error) {
      this.setState({
        connectionState: "offline",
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

  private async flushPendingFavoriteOps(baseUrl: string): Promise<void> {
    const raw = this.deps.store.getPendingFavoriteOpsJson();
    let ops: ReadonlyArray<PendingFavoriteOp>;
    try {
      ops = JSON.parse(raw) as ReadonlyArray<PendingFavoriteOp>;
    } catch {
      return;
    }
    if (!Array.isArray(ops) || ops.length === 0) return;
    let allFlushed = true;
    for (const op of ops) {
      try {
        const res = await this.deps.fetcher(
          `${baseUrl}/api/tracks/${encodeURIComponent(op.trackId)}/favorite`,
          {
            method: op.isFavorite ? "PUT" : "DELETE",
            headers: this.authHeaders(),
          },
        );
        if (!res.ok) {
          allFlushed = false;
          break;
        }
      } catch {
        allFlushed = false;
        break;
      }
    }
    if (allFlushed) {
      this.deps.store.clearPendingFavoriteOps();
    }
  }

  async syncLibrary(options?: { readonly silent?: boolean }): Promise<void> {
    if (this.state.isSyncing) return;
    const silent = options?.silent === true;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    this.setState(
      silent ? { isSyncing: true } : { isSyncing: true, statusMessage: "Syncing library..." },
    );

    try {
      if (this.pendingFavoriteRequests.size > 0) {
        await Promise.all(this.pendingFavoriteRequests);
      }

      let cursor = this.deps.store.getSyncCursor();
      let hasMore = true;
      let totalUpserted = 0;
      let totalRemoved = 0;
      let didResetForRegression = false;

      while (hasMore) {
        const res = await this.deps.fetcher(`${baseUrl}/api/sync?cursor=${cursor}&limit=200`, {
          headers: this.authHeaders(),
        });
        if (res.status === 401) {
          this.setState({
            isSyncing: false,
            connectionState: "auth-expired",
            statusMessage: "Session expired. Please sign in again.",
          });
          return;
        }
        if (!res.ok) {
          throw new Error(`Sync failed (${res.status})`);
        }
        const delta = (await res.json()) as SyncDeltaResponse;
        if (
          !didResetForRegression &&
          delta.serverMaxCursor !== undefined &&
          delta.serverMaxCursor < cursor
        ) {
          didResetForRegression = true;
          cursor = 0;
          this.deps.store.setSyncCursor(0);
          totalUpserted = 0;
          totalRemoved = 0;
          hasMore = true;
          continue;
        }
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

      await this.flushPendingFavoriteOps(baseUrl);

      let favoriteIds = this.state.favoriteIds;
      try {
        const favRes = await this.deps.fetcher(`${baseUrl}/api/favorites`, {
          headers: this.authHeaders(),
        });
        if (favRes.ok) {
          const favJson = (await favRes.json()) as { readonly trackIds?: ReadonlyArray<TrackId> };
          if (Array.isArray(favJson.trackIds)) {
            favoriteIds = toTrackIdSet(favJson.trackIds);
            this.deps.store.setFavoriteIds([...favoriteIds]);
          }
        }
      } catch {
        // Non-fatal if favorites endpoint is temporarily unreachable.
      }

      const tracks = this.readLocalTracks(this.state.query);
      const trackCount = this.deps.store.getTrackCount();
      this.setState({
        isSyncing: false,
        connectionState: "online",
        tracks,
        favoriteIds,
        trackCount,
        syncCursor: cursor,
        ...(silent
          ? {}
          : {
              statusMessage: `Synced ${totalUpserted} updated, ${totalRemoved} removed (${trackCount} local).`,
            }),
      });
    } catch (error) {
      this.setState({
        isSyncing: false,
        connectionState: this.state.connectionState === "auth-expired" ? "auth-expired" : "offline",
        ...(silent ? {} : { statusMessage: sanitizeErrorMessage(error, "Library sync failed.") }),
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

  async playFromList(
    list: ReadonlyArray<Track>,
    startIndex: number,
    sourceLabel = "Library",
  ): Promise<void> {
    const track = list[startIndex];
    if (track === undefined) return;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    const items = list.map((item) => toAudioQueueItem(baseUrl, item));
    const nextQueue = [...list];

    const cachedLyrics = this.readCachedLyricsSync(track);
    const savedOffsetMs = this.loadSavedTrackLyricsOffset(track.id);
    this.setState({
      queue: nextQueue,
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

    await this.deps.audio.loadQueue(items, startIndex);
    this.deps.audio.play();

    const plan = planLookaheadPrefetch({
      queue: list,
      currentIndex: startIndex,
      network: this.state.network,
      cached: this.buildCachedEntries(list),
      maxCacheBytes: this.deps.maxCacheBytes,
    });
    for (const evictId of plan.evictTrackIds) {
      this.deps.audio.evictTrack(evictId);
    }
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
    if (this.state.playback.state === "idle" && this.state.queue.length > 0) {
      void this.playFromList(this.state.queue, index, this.state.queueSourceLabel);
      return;
    }
    this.deps.audio.skipToIndex(index);
  }

  async playNextInQueue(track: Track): Promise<void> {
    if (this.state.queue.length === 0) {
      await this.playFromList([track], 0, "Queue");
      return;
    }
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    const insertAt =
      this.state.currentIndex >= 0 && this.state.currentIndex < this.state.queue.length
        ? this.state.currentIndex + 1
        : this.state.queue.length;
    const nextQueue = [
      ...this.state.queue.slice(0, insertAt),
      track,
      ...this.state.queue.slice(insertAt),
    ];
    this.setState({
      queue: nextQueue,
      statusMessage: `Playing "${track.title}" next.`,
    });
    this.persistQueueState(nextQueue, this.state.currentIndex, this.state.queueSourceLabel);
    await this.deps.audio.insertNext([toAudioQueueItem(baseUrl, track)]);
  }

  async addToQueue(track: Track): Promise<void> {
    if (this.state.queue.length === 0) {
      await this.playFromList([track], 0, "Queue");
      return;
    }
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    const nextQueue = [...this.state.queue, track];
    this.setState({
      queue: nextQueue,
      statusMessage: `Added "${track.title}" to queue.`,
    });
    this.persistQueueState(nextQueue, this.state.currentIndex, this.state.queueSourceLabel);
    await this.deps.audio.appendQueue([toAudioQueueItem(baseUrl, track)]);
  }

  async removeQueueItem(index: number): Promise<void> {
    if (index < 0 || index >= this.state.queue.length) return;
    const nextQueue = [...this.state.queue.slice(0, index), ...this.state.queue.slice(index + 1)];
    let nextIndex = this.state.currentIndex;
    if (nextQueue.length === 0) {
      nextIndex = -1;
    } else if (index < nextIndex) {
      nextIndex -= 1;
    } else if (index === nextIndex) {
      nextIndex = Math.min(index, nextQueue.length - 1);
    }
    const nextTrack =
      nextIndex >= 0 && nextIndex < nextQueue.length ? (nextQueue[nextIndex] ?? null) : null;
    this.setState({
      queue: nextQueue,
      currentIndex: nextIndex,
      currentTrack: nextTrack,
    });
    this.persistQueueState(nextQueue, nextIndex, this.state.queueSourceLabel);
    await this.deps.audio.removeQueueItem(index);
  }

  async moveQueueItem(fromIndex: number, toIndex: number): Promise<void> {
    if (
      fromIndex < 0 ||
      fromIndex >= this.state.queue.length ||
      toIndex < 0 ||
      toIndex >= this.state.queue.length ||
      fromIndex === toIndex
    ) {
      return;
    }
    const nextQueue = [...this.state.queue];
    const [moved] = nextQueue.splice(fromIndex, 1);
    if (moved === undefined) return;
    nextQueue.splice(toIndex, 0, moved);

    let nextIndex = this.state.currentIndex;
    if (nextIndex === fromIndex) {
      nextIndex = toIndex;
    } else if (fromIndex < nextIndex && toIndex >= nextIndex) {
      nextIndex -= 1;
    } else if (fromIndex > nextIndex && toIndex <= nextIndex) {
      nextIndex += 1;
    }
    const nextTrack =
      nextIndex >= 0 && nextIndex < nextQueue.length ? (nextQueue[nextIndex] ?? null) : null;
    this.setState({
      queue: nextQueue,
      currentIndex: nextIndex,
      currentTrack: nextTrack,
    });
    this.persistQueueState(nextQueue, nextIndex, this.state.queueSourceLabel);
    await this.deps.audio.moveQueueItem(fromIndex, toIndex);
  }

  async pinTrack(track: Track): Promise<void> {
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    await this.deps.audio.pinTracks([toAudioQueueItem(baseUrl, track)]);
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
    this.setState({ statusMessage: "Cleared offline audio cache." });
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
    if (this.state.playback.state === "playing") {
      this.deps.audio.pause();
    } else {
      if (this.state.playback.state === "ended") {
        this.deps.audio.seekTo(0);
      }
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
    this.deps.audio.setRepeatMode(next);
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
    this.emitClock(clamped, activeLyric, true);
  }

  previewPlaybackRate(rate: number): void {
    const clamped = Number.isFinite(rate) ? Math.max(0.5, Math.min(2.0, rate)) : 1;
    this.deps.audio.setPlaybackRate(clamped);
  }

  setPlaybackRate(rate: number): void {
    const clamped = Number.isFinite(rate) ? Math.max(0.5, Math.min(2.0, rate)) : 1;
    this.deps.audio.setPlaybackRate(clamped);
    this.setState({ playbackRate: clamped });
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

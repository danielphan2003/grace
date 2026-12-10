// @effect-diagnostics globalFetch:off globalTimers:off -- mobile external store coordinating Nitro audio, Nitro SQLite store, and karaoke clock.
import {
  type ActiveLyricPosition,
  findActiveLyricPosition,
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

import type { MobileAppearanceMode } from "../theme.ts";

export type MobileRepeatMode = "off" | "all" | "one";

export interface MobileGraceState {
  readonly serverUrl: string;
  readonly authToken: string;
  readonly appearanceMode: MobileAppearanceMode;
  readonly network: NetworkProfile;
  readonly query: string;
  readonly tracks: ReadonlyArray<Track>;
  readonly queue: ReadonlyArray<Track>;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly trackCount: number;
  readonly syncCursor: number;
  readonly isSyncing: boolean;
  readonly currentIndex: number;
  readonly currentTrack: Track | null;
  readonly lyrics: LyricsDocument | null;
  readonly activeLyric: ActiveLyricPosition;
  readonly lyricsOffsetMs: number;
  readonly playback: AudioPlaybackSnapshot;
  readonly shuffle: boolean;
  readonly repeatMode: MobileRepeatMode;
  readonly replayGainMode: ReplayGainMode;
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
const DEFAULT_MAX_CACHE_BYTES = 512 * 1024 * 1024;
const EMPTY_LYRIC: ActiveLyricPosition = { lineIndex: -1, wordIndex: -1, wordProgress: 0 };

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

export class MobileGraceController {
  private readonly listeners = new Set<() => void>();
  private readonly deps: MobileGraceDeps;
  private initialized = false;
  private unsubscribeAudio: (() => void) | null = null;
  private rafId: number | null = null;
  private shuffleStep = 1;
  private state: MobileGraceState;

  constructor(deps: MobileGraceDeps) {
    this.deps = deps;
    this.state = {
      serverUrl: DEFAULT_SERVER_URL,
      authToken: "",
      appearanceMode: "system",
      network: "lan-wifi",
      query: "",
      tracks: [],
      queue: [],
      favoriteIds: new Set<TrackId>(),
      trackCount: 0,
      syncCursor: 0,
      isSyncing: false,
      currentIndex: -1,
      currentTrack: null,
      lyrics: null,
      activeLyric: EMPTY_LYRIC,
      lyricsOffsetMs: 0,
      playback: INITIAL_PLAYBACK,
      shuffle: false,
      repeatMode: "off",
      replayGainMode: "track",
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
      const appearanceMode: MobileAppearanceMode =
        savedMode === "light" || savedMode === "dark" || savedMode === "system"
          ? savedMode
          : "system";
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
    this.unsubscribeAudio?.();
    this.unsubscribeAudio = null;
    this.deps.store.close();
  }

  private readLocalTracks(query: string): ReadonlyArray<Track> {
    const raw = this.deps.store.searchTracksJson(query, 200);
    return JSON.parse(raw) as ReadonlyArray<Track>;
  }

  private handlePlaybackSnapshot(snapshot: AudioPlaybackSnapshot): void {
    const posMs = this.deps.audio.getPlaybackClockMs();
    const activeIndex = Math.floor(snapshot.currentIndex);
    const nextTrack =
      activeIndex >= 0 && activeIndex < this.state.tracks.length
        ? (this.state.tracks[activeIndex] ?? null)
        : this.state.currentTrack;

    const trackChanged = nextTrack !== null && nextTrack.id !== this.state.currentTrack?.id;
    const activeLyric =
      !trackChanged && this.state.lyrics !== null
        ? findActiveLyricPosition(this.state.lyrics, posMs)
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

  setAppearanceMode(mode: MobileAppearanceMode): void {
    this.setState({ appearanceMode: mode });
    try {
      this.deps.store.setMeta(META_APPEARANCE_MODE, mode);
    } catch {
      // Ignore if store has not opened yet.
    }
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
        activeLyric: findActiveLyricPosition(doc, posMs),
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
          activeLyric: findActiveLyricPosition(doc, posMs),
        });
      }
    } catch {
      // Lyrics fetch failure is non-fatal.
    }
  }

  async playTrackAt(index: number): Promise<void> {
    const track = this.state.tracks[index];
    if (track === undefined) return;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    const items = this.state.tracks.map((item) => toAudioQueueItem(baseUrl, item));

    this.setState({
      queue: [...this.state.tracks],
      currentIndex: index,
      currentTrack: track,
      lyrics: null,
      activeLyric: EMPTY_LYRIC,
      lyricsOffsetMs: 0,
    });

    await this.deps.audio.loadQueue(items, index);
    this.deps.audio.play();
    void this.loadLyrics(track);

    const plan = planLookaheadPrefetch({
      queue: this.state.tracks,
      currentIndex: index,
      network: this.state.network,
      cached: [],
      maxCacheBytes: this.deps.maxCacheBytes,
    });
    const prefetchItems = plan.targets
      .map((target) => {
        const match = this.state.tracks.find((candidate) => candidate.id === target.trackId);
        return match !== undefined ? toAudioQueueItem(baseUrl, match) : undefined;
      })
      .filter((item): item is AudioQueueItem => item !== undefined);

    if (prefetchItems.length > 0) {
      void this.deps.audio.prefetchTracks(prefetchItems);
    }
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
    const count = this.state.tracks.length;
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
        ? findActiveLyricPosition(this.state.lyrics, clamped)
        : EMPTY_LYRIC;
    this.setState({
      playback: { ...this.state.playback, positionMs: clamped },
      activeLyric,
    });
  }

  cycleReplayGain(): void {
    const order: ReadonlyArray<ReplayGainMode> = ["track", "album", "off"];
    const next = order[(order.indexOf(this.state.replayGainMode) + 1) % order.length] ?? "track";
    this.deps.audio.setReplayGain(next, 0);
    this.setState({ replayGainMode: next });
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

// @effect-diagnostics globalFetch:off globalTimers:off globalDate:off -- browser external store coordinating Web Audio, OPFS, WebSocket sync, real queue, favorites, and sleep timer.
import { findActiveLyricPosition, type ActiveLyricPosition } from "@grace/client-runtime";
import type {
  LibraryStats,
  LyricsDocument,
  PlaybackQueueState,
  ScanSummary,
  Track,
  TrackId,
} from "@grace/contracts";

import { OpfsAudioCache } from "./OpfsCache.ts";
import { type AudioEngineSnapshot, type ReplayGainMode, WebAudioEngine } from "./WebAudioEngine.ts";

export type RepeatMode = "off" | "all" | "one";
export type SleepTimerMode = "off" | "end-of-track" | "countdown";

export interface LyricsDisplayPrefs {
  readonly fontSizePx: number;
  readonly showRomanization: boolean;
  readonly showTranslation: boolean;
  readonly showBackgroundVoices: boolean;
  readonly centerText: boolean;
  readonly autoScroll: boolean;
}

export interface GracePlayerState {
  readonly tracks: ReadonlyArray<Track>;
  readonly query: string;
  readonly stats: LibraryStats | null;
  readonly isScanning: boolean;
  readonly lastScan: ScanSummary | null;
  readonly queue: ReadonlyArray<Track>;
  readonly queueIndex: number;
  readonly queueSourceLabel: string;
  readonly currentTrack: Track | null;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly lyrics: LyricsDocument | null;
  readonly activeLyric: ActiveLyricPosition;
  readonly lyricsOffsetMs: number;
  readonly lyricsPrefs: LyricsDisplayPrefs;
  readonly audio: AudioEngineSnapshot;
  readonly shuffle: boolean;
  readonly repeatMode: RepeatMode;
  readonly sleepTimerMode: SleepTimerMode;
  readonly sleepTimerRemainingMs: number | null;
  readonly cachedTrackCount: number;
  readonly cachedBytes: number;
  readonly cachedTrackIds: ReadonlySet<TrackId>;
  readonly cacheStorageMode: "opfs" | "memory";
  readonly wsStatus: "connecting" | "live" | "offline";
  readonly queueRevision: number;
  readonly statusMessage: string | null;
}

const EMPTY_LYRIC_POS: ActiveLyricPosition = {
  lineIndex: -1,
  wordIndex: -1,
  wordProgress: 0,
};

const DEFAULT_LYRICS_PREFS: LyricsDisplayPrefs = {
  fontSizePx: 26,
  showRomanization: true,
  showTranslation: true,
  showBackgroundVoices: true,
  centerText: false,
  autoScroll: true,
};

const deterministicShuffle = <T>(items: ReadonlyArray<T>, seed: number): Array<T> => {
  const result = [...items];
  let state = (seed | 1) >>> 0;
  for (let i = result.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = result[i]!;
    result[i] = result[j]!;
    result[j] = tmp;
  }
  return result;
};

class GracePlayerStore {
  private readonly listeners = new Set<() => void>();
  private readonly cache = new OpfsAudioCache();
  private readonly engine: WebAudioEngine;
  private readonly lyricsCache = new Map<TrackId, LyricsDocument | null>();

  private ws: WebSocket | null = null;
  private rafId: number | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepInterval: ReturnType<typeof setInterval> | null = null;
  private sleepDeadlineMs: number | null = null;
  private unshuffledQueue: ReadonlyArray<Track> | null = null;
  private pendingRemoteQueue: PlaybackQueueState | null = null;
  private shuffleSalt = 17;
  private initialized = false;
  private state: GracePlayerState;

  constructor() {
    this.engine = new WebAudioEngine(
      this.cache,
      (audio) => this.updateAudioSnapshot(audio),
      () => this.handleTrackEnded(),
    );

    this.state = {
      tracks: [],
      query: "",
      stats: null,
      isScanning: false,
      lastScan: null,
      queue: [],
      queueIndex: -1,
      queueSourceLabel: "Library",
      currentTrack: null,
      favoriteIds: new Set<TrackId>(),
      lyrics: null,
      activeLyric: EMPTY_LYRIC_POS,
      lyricsOffsetMs: 0,
      lyricsPrefs: DEFAULT_LYRICS_PREFS,
      audio: this.engine.getSnapshot(),
      shuffle: false,
      repeatMode: "off",
      sleepTimerMode: "off",
      sleepTimerRemainingMs: null,
      cachedTrackCount: 0,
      cachedBytes: 0,
      cachedTrackIds: new Set<TrackId>(),
      cacheStorageMode: this.cache.getStorageMode(),
      wsStatus: "connecting",
      queueRevision: 0,
      statusMessage: null,
    };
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
    for (const listener of this.listeners) {
      listener();
    }
  }

  private bootstrap(): void {
    this.engine.registerMediaSessionHandlers({
      onPlay: () => this.togglePlay(),
      onPause: () => this.togglePlay(),
      onPrev: () => this.playPrevious(),
      onNext: () => this.advanceNext(),
      onSeek: (ms) => this.seekTo(ms),
    });
    void this.hydrateCache();
    void this.refreshLibrary("");
    void this.refreshFavorites();
    this.connectWebSocket();
  }

  private async hydrateCache(): Promise<void> {
    await this.cache.hydrate();
    this.setState({
      cachedTrackCount: this.cache.getCachedCount(),
      cachedBytes: this.cache.getCachedBytes(),
      cachedTrackIds: this.cache.getCachedTrackIds(),
      cacheStorageMode: this.cache.getStorageMode(),
    });
  }

  async clearOfflineCache(): Promise<void> {
    await this.cache.clear();
    this.setState({
      cachedTrackCount: this.cache.getCachedCount(),
      cachedBytes: this.cache.getCachedBytes(),
      cachedTrackIds: this.cache.getCachedTrackIds(),
      cacheStorageMode: this.cache.getStorageMode(),
      statusMessage: "Offline audio cache cleared.",
    });
  }

  private applyRemoteQueue(
    remoteQueue: PlaybackQueueState,
    tracksOverride?: ReadonlyArray<Track>,
    forceApply = false,
  ): void {
    if (!forceApply && remoteQueue.revision <= this.state.queueRevision) return;

    const libraryTracks = tracksOverride ?? this.state.tracks;
    if (libraryTracks.length === 0) {
      if (remoteQueue.trackIds.length > 0) {
        this.pendingRemoteQueue = remoteQueue;
      }
      this.setState({ queueRevision: remoteQueue.revision });
      return;
    }

    const trackById = new Map(libraryTracks.map((track) => [track.id, track]));
    const resolvedTracks = remoteQueue.trackIds
      .map((id) => trackById.get(id))
      .filter((track): track is Track => track !== undefined);

    if (this.state.audio.isPlaying && this.state.currentTrack !== null) {
      const activeIdx = resolvedTracks.findIndex((t) => t.id === this.state.currentTrack?.id);
      if (resolvedTracks.length > 0 && activeIdx >= 0) {
        this.setState({
          queue: resolvedTracks,
          queueIndex: activeIdx,
          queueRevision: remoteQueue.revision,
        });
      } else {
        this.setState({ queueRevision: remoteQueue.revision });
      }
      return;
    }

    if (resolvedTracks.length === 0) {
      this.setState({
        ...(remoteQueue.trackIds.length === 0 && this.state.currentTrack === null
          ? { queue: [], queueIndex: -1 }
          : {}),
        queueRevision: remoteQueue.revision,
      });
      return;
    }

    const nextIdx = Math.max(0, Math.min(resolvedTracks.length - 1, remoteQueue.currentIndex));
    const nextTrack = resolvedTracks[nextIdx] ?? null;
    const trackChanged = nextTrack?.id !== this.state.currentTrack?.id;
    this.unshuffledQueue = null;

    this.setState({
      queue: resolvedTracks,
      queueIndex: nextIdx,
      currentTrack: nextTrack,
      queueSourceLabel: "Synced queue",
      queueRevision: remoteQueue.revision,
      ...(trackChanged
        ? {
            lyrics: null,
            activeLyric: EMPTY_LYRIC_POS,
            lyricsOffsetMs: 0,
          }
        : {}),
    });

    if (trackChanged && nextTrack !== null) {
      void this.loadLyricsFor(nextTrack);
    }
  }

  private connectWebSocket(): void {
    if (typeof window === "undefined" || typeof WebSocket === "undefined") return;
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${protocol}//${window.location.host}/api/ws`;

    try {
      const socket = new WebSocket(url);
      this.ws = socket;

      socket.addEventListener("open", () => {
        this.reconnectAttempt = 0;
        this.setState({ wsStatus: "live" });
      });

      socket.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        try {
          const parsed = JSON.parse(event.data) as {
            readonly _tag?: string;
            readonly type?: string;
            readonly queue?: PlaybackQueueState;
            readonly trackIds?: ReadonlyArray<TrackId>;
          };
          if (parsed._tag === "Hello" && parsed.queue !== undefined) {
            this.applyRemoteQueue(parsed.queue);
          } else if (parsed._tag === "QueueUpdated" && parsed.queue !== undefined) {
            this.applyRemoteQueue(parsed.queue);
          } else if (parsed._tag === "LibraryUpdated") {
            void this.refreshLibrary(this.state.query);
          } else if (parsed.type === "FavoritesUpdated" || parsed._tag === "FavoritesUpdated") {
            if (Array.isArray(parsed.trackIds)) {
              this.setState({ favoriteIds: new Set(parsed.trackIds) });
            } else {
              void this.refreshFavorites();
            }
          }
        } catch {
          // Ignore malformed server frames.
        }
      });

      socket.addEventListener("close", () => {
        this.ws = null;
        this.setState({ wsStatus: "offline" });
        this.scheduleReconnect();
      });

      socket.addEventListener("error", () => {
        socket.close();
      });
    } catch {
      this.setState({ wsStatus: "offline" });
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const baseMs = Math.min(300_000, 1_000 * 2 ** Math.min(this.reconnectAttempt, 8));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWebSocket();
    }, baseMs);
  }

  private syncQueueToServer(index: number, isPlaying: boolean): void {
    const trackIds = this.state.queue.map((track) => track.id);
    const payload = {
      trackIds,
      currentIndex: Math.max(0, index),
      positionMs: this.engine.getPositionMs(),
      isPlaying,
    };

    if (this.ws !== null && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ _tag: "UpdateQueue", input: payload }));
      return;
    }

    void fetch("/api/queue", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  private computeLyricAt(posMs: number): ActiveLyricPosition {
    if (this.state.lyrics === null) return EMPTY_LYRIC_POS;
    return findActiveLyricPosition(
      this.state.lyrics,
      Math.max(0, posMs + this.state.lyricsOffsetMs),
    );
  }

  private ensureKaraokeLoop(): void {
    if (!this.state.audio.isPlaying) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      return;
    }
    if (this.rafId !== null) return;

    const tick = () => {
      if (!this.state.audio.isPlaying) {
        this.rafId = null;
        return;
      }
      const posMs = this.engine.getPositionMs();
      this.setState({
        audio: { ...this.state.audio, positionMs: posMs },
        activeLyric: this.computeLyricAt(posMs),
      });
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private updateAudioSnapshot(audio: AudioEngineSnapshot): void {
    this.setState({
      audio,
      activeLyric: this.computeLyricAt(audio.positionMs),
      cachedTrackCount: this.cache.getCachedCount(),
      cachedBytes: this.cache.getCachedBytes(),
      cachedTrackIds: this.cache.getCachedTrackIds(),
      cacheStorageMode: this.cache.getStorageMode(),
    });
    this.ensureKaraokeLoop();
  }

  async refreshFavorites(): Promise<void> {
    try {
      const res = await fetch("/api/favorites");
      if (!res.ok) return;
      const payload = (await res.json()) as { readonly trackIds?: ReadonlyArray<TrackId> };
      if (payload.trackIds !== undefined) {
        this.setState({ favoriteIds: new Set(payload.trackIds) });
      }
    } catch {
      // Non-fatal while offline.
    }
  }

  async toggleFavorite(trackId: TrackId): Promise<void> {
    const next = new Set(this.state.favoriteIds);
    const shouldFavorite = !next.has(trackId);
    if (shouldFavorite) {
      next.add(trackId);
    } else {
      next.delete(trackId);
    }
    this.setState({ favoriteIds: next });

    try {
      const res = await fetch(`/api/tracks/${encodeURIComponent(trackId)}/favorite`, {
        method: shouldFavorite ? "PUT" : "DELETE",
      });
      if (res.ok) {
        const payload = (await res.json()) as { readonly trackIds?: ReadonlyArray<TrackId> };
        if (payload.trackIds !== undefined) {
          this.setState({ favoriteIds: new Set(payload.trackIds) });
        }
      }
    } catch {
      // Optimistic state stays intact offline.
    }
  }

  async refreshLibrary(query: string): Promise<void> {
    this.setState({ query });
    try {
      const [tracksRes, statsRes] = await Promise.all([
        fetch(`/api/tracks?q=${encodeURIComponent(query)}&limit=200`),
        fetch("/api/stats"),
      ]);
      const tracksJson = tracksRes.ok
        ? ((await tracksRes.json()) as { readonly tracks: ReadonlyArray<Track> })
        : { tracks: [] };
      const statsJson = statsRes.ok ? ((await statsRes.json()) as LibraryStats) : null;
      this.setState({
        tracks: tracksJson.tracks,
        stats: statsJson,
        statusMessage: null,
      });
      if (this.pendingRemoteQueue !== null) {
        const pending = this.pendingRemoteQueue;
        this.pendingRemoteQueue = null;
        this.applyRemoteQueue(pending, tracksJson.tracks, true);
      }
    } catch {
      this.setState({ statusMessage: "Server unreachable. Cached playback remains available." });
    }
  }

  async triggerScan(): Promise<void> {
    if (this.state.isScanning) return;
    this.setState({ isScanning: true, statusMessage: "Scanning music library..." });
    try {
      const res = await fetch("/api/scan", { method: "POST" });
      if (!res.ok) {
        this.setState({
          isScanning: false,
          statusMessage: `Scan failed (${res.status}).`,
        });
        return;
      }
      const summary = (await res.json()) as ScanSummary;
      this.setState({
        isScanning: false,
        lastScan: summary,
        statusMessage: `Indexed ${summary.indexedTracks} tracks (${summary.skippedUnchanged} unchanged).`,
      });
      await this.refreshLibrary(this.state.query);
    } catch {
      this.setState({ isScanning: false, statusMessage: "Scan request failed." });
    }
  }

  private async loadLyricsFor(track: Track): Promise<void> {
    if (!track.hasLyrics) {
      this.setState({ lyrics: null, activeLyric: EMPTY_LYRIC_POS });
      return;
    }
    const cached = this.lyricsCache.get(track.id);
    if (cached !== undefined) {
      const posMs = this.engine.getPositionMs();
      this.setState({
        lyrics: cached,
        activeLyric:
          cached !== null
            ? findActiveLyricPosition(cached, Math.max(0, posMs + this.state.lyricsOffsetMs))
            : EMPTY_LYRIC_POS,
      });
      return;
    }
    try {
      const res = await fetch(`/api/tracks/${encodeURIComponent(track.id)}/lyrics`);
      if (!res.ok) {
        this.lyricsCache.set(track.id, null);
        return;
      }
      const doc = (await res.json()) as LyricsDocument;
      this.lyricsCache.set(track.id, doc);
      if (this.state.currentTrack?.id === track.id) {
        const posMs = this.engine.getPositionMs();
        this.setState({
          lyrics: doc,
          activeLyric: findActiveLyricPosition(doc, Math.max(0, posMs + this.state.lyricsOffsetMs)),
        });
      }
    } catch {
      // Lyrics are optional; playback continues uninterrupted.
    }
  }

  async playQueueAt(index: number): Promise<void> {
    const track = this.state.queue[index];
    if (track === undefined) return;
    const nextTrack = this.state.queue[index + 1];

    this.setState({
      queueIndex: index,
      currentTrack: track,
      lyrics: null,
      activeLyric: EMPTY_LYRIC_POS,
      lyricsOffsetMs: 0,
    });

    void this.loadLyricsFor(track);
    void this.cache.prefetchQueue(this.state.queue, index, () => {
      this.setState({
        cachedTrackCount: this.cache.getCachedCount(),
        cachedBytes: this.cache.getCachedBytes(),
        cachedTrackIds: this.cache.getCachedTrackIds(),
        cacheStorageMode: this.cache.getStorageMode(),
      });
    });

    await this.engine.loadAndPlay(track, nextTrack, 0);
    this.syncQueueToServer(index, true);
  }

  async playFromList(
    list: ReadonlyArray<Track>,
    startIndex: number,
    sourceLabel = "Library",
    forceShuffle = false,
  ): Promise<void> {
    if (list.length === 0) return;
    const clampedIndex = Math.max(0, Math.min(list.length - 1, startIndex));
    const shouldShuffle = forceShuffle || this.state.shuffle;

    if (shouldShuffle) {
      this.shuffleSalt += 31;
      const chosen = list[clampedIndex]!;
      const rest = list.filter((_, i) => i !== clampedIndex);
      const shuffledRest = deterministicShuffle(rest, this.shuffleSalt);
      this.unshuffledQueue = [...list];
      this.setState({
        queue: [chosen, ...shuffledRest],
        queueIndex: 0,
        queueSourceLabel: sourceLabel,
        shuffle: true,
      });
      await this.playQueueAt(0);
      return;
    }

    this.unshuffledQueue = null;
    this.setState({
      queue: [...list],
      queueIndex: clampedIndex,
      queueSourceLabel: sourceLabel,
    });
    await this.playQueueAt(clampedIndex);
  }

  playTrackById(trackId: TrackId, list?: ReadonlyArray<Track>, sourceLabel = "Library"): void {
    const source = list ?? this.state.tracks;
    const idx = source.findIndex((t) => t.id === trackId);
    if (idx >= 0) {
      void this.playFromList(source, idx, sourceLabel);
    }
  }

  playShuffleAll(): void {
    if (this.state.tracks.length === 0) return;
    this.shuffleSalt += 19;
    const shuffled = deterministicShuffle(this.state.tracks, this.shuffleSalt);
    this.unshuffledQueue = [...this.state.tracks];
    this.setState({
      queue: shuffled,
      queueIndex: 0,
      queueSourceLabel: "All songs (Shuffled)",
      shuffle: true,
    });
    void this.playQueueAt(0);
  }

  playRandomAlbum(): void {
    if (this.state.tracks.length === 0) return;
    const byAlbum = new Map<string, Array<Track>>();
    for (const track of this.state.tracks) {
      const key = `${track.album}::${track.artist}`;
      const list = byAlbum.get(key) ?? [];
      list.push(track);
      byAlbum.set(key, list);
    }
    const albums = Array.from(byAlbum.values());
    if (albums.length === 0) return;
    this.shuffleSalt += 13;
    const currentAlbum = this.state.currentTrack?.album;
    const candidates =
      albums.length > 1 && currentAlbum !== undefined
        ? albums.filter((a) => a[0]?.album !== currentAlbum)
        : albums;
    const chosen = candidates[this.shuffleSalt % candidates.length] ?? albums[0]!;
    void this.playFromList(chosen, 0, chosen[0]?.album ?? "Random album", false);
  }

  playFavorites(): void {
    const favs = this.state.tracks.filter((t) => this.state.favoriteIds.has(t.id));
    if (favs.length > 0) {
      void this.playFromList(favs, 0, "Favorite tracks");
    } else if (this.state.tracks.length > 0) {
      void this.playFromList(this.state.tracks, 0, "Library");
    }
  }

  playNext(track: Track): void {
    if (this.state.queue.length === 0 || this.state.queueIndex < 0) {
      void this.playFromList([track], 0, "Queue");
      return;
    }
    const insertAt = this.state.queueIndex + 1;
    const nextQueue = [
      ...this.state.queue.slice(0, insertAt),
      track,
      ...this.state.queue.slice(insertAt),
    ];
    this.setState({
      queue: nextQueue,
      statusMessage: `Playing "${track.title}" next.`,
    });
    this.syncQueueToServer(this.state.queueIndex, this.state.audio.isPlaying);
  }

  addToQueue(track: Track): void {
    if (this.state.queue.length === 0 || this.state.queueIndex < 0) {
      void this.playFromList([track], 0, "Queue");
      return;
    }
    this.setState({
      queue: [...this.state.queue, track],
      statusMessage: `Added "${track.title}" to queue.`,
    });
    this.syncQueueToServer(this.state.queueIndex, this.state.audio.isPlaying);
  }

  addTracksToQueue(tracks: ReadonlyArray<Track>, playFirst = false): void {
    if (tracks.length === 0) return;
    if (playFirst || this.state.queue.length === 0) {
      void this.playFromList(tracks, 0, "Selection");
      return;
    }
    this.setState({
      queue: [...this.state.queue, ...tracks],
      statusMessage: `Added ${tracks.length} tracks to queue.`,
    });
    this.syncQueueToServer(this.state.queueIndex, this.state.audio.isPlaying);
  }

  removeFromQueue(index: number): void {
    if (index < 0 || index >= this.state.queue.length) return;
    const nextQueue = this.state.queue.filter((_, i) => i !== index);
    if (nextQueue.length === 0) {
      this.clearQueue();
      return;
    }
    if (index < this.state.queueIndex) {
      this.setState({ queue: nextQueue, queueIndex: this.state.queueIndex - 1 });
    } else if (index === this.state.queueIndex) {
      const nextIdx = Math.min(index, nextQueue.length - 1);
      this.setState({ queue: nextQueue, queueIndex: nextIdx });
      void this.playQueueAt(nextIdx);
    } else {
      this.setState({ queue: nextQueue });
    }
    this.syncQueueToServer(this.state.queueIndex, this.state.audio.isPlaying);
  }

  moveQueueItem(fromIndex: number, toIndex: number): void {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= this.state.queue.length ||
      toIndex >= this.state.queue.length
    ) {
      return;
    }
    const nextQueue = [...this.state.queue];
    const [moved] = nextQueue.splice(fromIndex, 1);
    if (moved === undefined) return;
    nextQueue.splice(toIndex, 0, moved);

    let nextActive = this.state.queueIndex;
    if (fromIndex === this.state.queueIndex) {
      nextActive = toIndex;
    } else if (fromIndex < this.state.queueIndex && toIndex >= this.state.queueIndex) {
      nextActive -= 1;
    } else if (fromIndex > this.state.queueIndex && toIndex <= this.state.queueIndex) {
      nextActive += 1;
    }

    this.setState({ queue: nextQueue, queueIndex: nextActive });
    this.syncQueueToServer(nextActive, this.state.audio.isPlaying);
  }

  clearQueue(): void {
    this.engine.pause();
    this.unshuffledQueue = null;
    this.setState({
      queue: [],
      queueIndex: -1,
      currentTrack: null,
      lyrics: null,
      activeLyric: EMPTY_LYRIC_POS,
    });
  }

  toggleShuffle(): void {
    const nextShuffle = !this.state.shuffle;
    if (this.state.queue.length <= 1 || this.state.queueIndex < 0) {
      this.setState({ shuffle: nextShuffle });
      return;
    }

    const current = this.state.queue[this.state.queueIndex]!;
    if (nextShuffle) {
      this.unshuffledQueue = [...this.state.queue];
      this.shuffleSalt += 29;
      const others = this.state.queue.filter((_, idx) => idx !== this.state.queueIndex);
      const shuffled = [current, ...deterministicShuffle(others, this.shuffleSalt)];
      this.setState({
        shuffle: true,
        queue: shuffled,
        queueIndex: 0,
      });
      this.syncQueueToServer(0, this.state.audio.isPlaying);
      return;
    }

    // Restore original order keeping the currently playing track active.
    const restored = this.unshuffledQueue ?? this.state.queue;
    const restoredIdx = Math.max(
      0,
      restored.findIndex((t) => t.id === current.id),
    );
    this.unshuffledQueue = null;
    this.setState({
      shuffle: false,
      queue: [...restored],
      queueIndex: restoredIdx,
    });
    this.syncQueueToServer(restoredIdx, this.state.audio.isPlaying);
  }

  cycleRepeatMode(): void {
    const order: ReadonlyArray<RepeatMode> = ["off", "all", "one"];
    const next = order[(order.indexOf(this.state.repeatMode) + 1) % order.length] ?? "off";
    this.setState({ repeatMode: next });
  }

  togglePlay(): void {
    if (this.state.currentTrack === null) {
      if (this.state.tracks.length > 0) {
        void this.playFromList(this.state.tracks, 0, "Library");
      }
      return;
    }
    if (this.state.audio.isPlaying) {
      this.engine.pause();
      this.syncQueueToServer(this.state.queueIndex, false);
    } else if (this.engine.getLoadedTrackId() === this.state.currentTrack.id) {
      this.engine.resume();
      this.syncQueueToServer(this.state.queueIndex, true);
    } else {
      void this.playQueueAt(Math.max(0, this.state.queueIndex));
    }
  }

  private handleTrackEnded(): void {
    if (this.state.sleepTimerMode === "end-of-track") {
      this.clearSleepTimer();
      this.engine.pause();
      this.setState({ statusMessage: "Sleep timer finished after track." });
      return;
    }
    this.advanceNext();
  }

  advanceNext(): void {
    const count = this.state.queue.length;
    if (count === 0) return;

    if (this.state.repeatMode === "one" && this.state.queueIndex >= 0) {
      this.seekTo(0);
      if (!this.state.audio.isPlaying) {
        this.engine.resume();
      }
      return;
    }

    const nextIndex = this.state.queueIndex + 1;
    if (nextIndex >= 0 && nextIndex < count) {
      void this.playQueueAt(nextIndex);
      return;
    }

    if (this.state.repeatMode === "all" && count > 0) {
      void this.playQueueAt(0);
    }
  }

  playPrevious(): void {
    if (this.engine.getPositionMs() > 3_000) {
      this.seekTo(0);
      return;
    }
    const prevIndex = this.state.queueIndex - 1;
    if (prevIndex >= 0) {
      void this.playQueueAt(prevIndex);
    } else if (this.state.repeatMode === "all" && this.state.queue.length > 0) {
      void this.playQueueAt(this.state.queue.length - 1);
    }
  }

  seekTo(positionMs: number): void {
    this.engine.seekTo(positionMs);
  }

  setVolume(volume: number): void {
    this.engine.setVolume(volume);
  }

  setPlaybackRate(rate: number): void {
    this.engine.setPlaybackRate(rate);
  }

  setReplayGainMode(mode: ReplayGainMode): void {
    this.engine.setReplayGainMode(mode);
  }

  adjustLyricsOffset(deltaMs: number): void {
    const nextOffset =
      deltaMs === 0 ? 0 : Math.max(-5_000, Math.min(5_000, this.state.lyricsOffsetMs + deltaMs));
    this.state = { ...this.state, lyricsOffsetMs: nextOffset };
    const posMs = this.engine.getPositionMs();
    this.setState({ activeLyric: this.computeLyricAt(posMs) });
  }

  updateLyricsPrefs(patch: Partial<LyricsDisplayPrefs>): void {
    this.setState({
      lyricsPrefs: { ...this.state.lyricsPrefs, ...patch },
    });
  }

  clearSleepTimer(): void {
    if (this.sleepInterval !== null) {
      clearInterval(this.sleepInterval);
      this.sleepInterval = null;
    }
    this.sleepDeadlineMs = null;
    this.setState({
      sleepTimerMode: "off",
      sleepTimerRemainingMs: null,
    });
  }

  setSleepTimer(setting: number | "end-of-track" | null): void {
    this.clearSleepTimer();
    if (setting === null) return;
    if (setting === "end-of-track") {
      this.setState({
        sleepTimerMode: "end-of-track",
        sleepTimerRemainingMs: null,
      });
      return;
    }
    const durationMs = Math.max(1, setting) * 60_000;
    this.sleepDeadlineMs = Date.now() + durationMs;
    this.setState({
      sleepTimerMode: "countdown",
      sleepTimerRemainingMs: durationMs,
    });
    this.sleepInterval = setInterval(() => {
      if (this.sleepDeadlineMs === null) {
        this.clearSleepTimer();
        return;
      }
      const remaining = this.sleepDeadlineMs - Date.now();
      if (remaining <= 0) {
        this.clearSleepTimer();
        this.engine.pause();
        this.setState({ statusMessage: "Sleep timer paused playback." });
      } else {
        this.setState({ sleepTimerRemainingMs: remaining });
      }
    }, 1_000);
  }

  dismissStatusMessage(): void {
    this.setState({ statusMessage: null });
  }
}

export const gracePlayerStore = new GracePlayerStore();

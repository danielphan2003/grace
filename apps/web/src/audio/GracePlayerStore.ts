// @effect-diagnostics globalFetch:off globalTimers:off -- browser external store coordinating Web Audio, OPFS, and WebSocket sync.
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

export interface GracePlayerState {
  readonly tracks: ReadonlyArray<Track>;
  readonly query: string;
  readonly stats: LibraryStats | null;
  readonly isScanning: boolean;
  readonly lastScan: ScanSummary | null;
  readonly currentIndex: number;
  readonly currentTrack: Track | null;
  readonly lyrics: LyricsDocument | null;
  readonly activeLyric: ActiveLyricPosition;
  readonly audio: AudioEngineSnapshot;
  readonly shuffle: boolean;
  readonly repeatMode: RepeatMode;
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

class GracePlayerStore {
  private readonly listeners = new Set<() => void>();
  private readonly cache = new OpfsAudioCache();
  private readonly engine: WebAudioEngine;
  private readonly lyricsCache = new Map<TrackId, LyricsDocument | null>();

  private ws: WebSocket | null = null;
  private rafId: number | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private initialized = false;
  private shuffleStep = 1;
  private state: GracePlayerState;

  constructor() {
    this.engine = new WebAudioEngine(
      this.cache,
      (audio) => this.updateAudioSnapshot(audio),
      () => this.advanceNext(),
    );

    this.state = {
      tracks: [],
      query: "",
      stats: null,
      isScanning: false,
      lastScan: null,
      currentIndex: -1,
      currentTrack: null,
      lyrics: null,
      activeLyric: EMPTY_LYRIC_POS,
      audio: this.engine.getSnapshot(),
      shuffle: false,
      repeatMode: "off",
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
    void this.refreshLibrary("");
    this.connectWebSocket();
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
            readonly queue?: PlaybackQueueState;
          };
          if (parsed._tag === "Hello" && parsed.queue !== undefined) {
            this.setState({ queueRevision: parsed.queue.revision });
          } else if (parsed._tag === "QueueUpdated" && parsed.queue !== undefined) {
            this.setState({ queueRevision: parsed.queue.revision });
          } else if (parsed._tag === "LibraryUpdated") {
            void this.refreshLibrary(this.state.query);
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
    const trackIds = this.state.tracks.map((track) => track.id);
    const payload = {
      trackIds,
      currentIndex: index,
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
      const activeLyric =
        this.state.lyrics !== null
          ? findActiveLyricPosition(this.state.lyrics, posMs)
          : EMPTY_LYRIC_POS;
      this.setState({
        audio: { ...this.state.audio, positionMs: posMs },
        activeLyric,
      });
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private updateAudioSnapshot(audio: AudioEngineSnapshot): void {
    const activeLyric =
      this.state.lyrics !== null
        ? findActiveLyricPosition(this.state.lyrics, audio.positionMs)
        : EMPTY_LYRIC_POS;
    this.setState({
      audio,
      activeLyric,
      cachedTrackCount: this.cache.getCachedCount(),
      cachedBytes: this.cache.getCachedBytes(),
      cachedTrackIds: this.cache.getCachedTrackIds(),
      cacheStorageMode: this.cache.getStorageMode(),
    });
    this.ensureKaraokeLoop();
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
        activeLyric: cached !== null ? findActiveLyricPosition(cached, posMs) : EMPTY_LYRIC_POS,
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
          activeLyric: findActiveLyricPosition(doc, posMs),
        });
      }
    } catch {
      // Lyrics are optional; playback continues uninterrupted.
    }
  }

  async playTrackAt(index: number): Promise<void> {
    const track = this.state.tracks[index];
    if (track === undefined) return;
    const nextTrack = this.state.tracks[index + 1];

    this.setState({
      currentIndex: index,
      currentTrack: track,
      lyrics: null,
      activeLyric: EMPTY_LYRIC_POS,
    });

    void this.loadLyricsFor(track);
    void this.cache.prefetchQueue(this.state.tracks, index, () => {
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

  togglePlay(): void {
    if (this.state.currentTrack === null) {
      if (this.state.tracks.length > 0) {
        void this.playTrackAt(0);
      }
      return;
    }
    if (this.state.audio.isPlaying) {
      this.engine.pause();
      this.syncQueueToServer(this.state.currentIndex, false);
    } else {
      this.engine.resume();
      this.syncQueueToServer(this.state.currentIndex, true);
    }
  }

  advanceNext(): void {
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
      void this.playTrackAt(candidate);
      return;
    }

    const nextIndex = this.state.currentIndex + 1;
    if (nextIndex >= 0 && nextIndex < count) {
      void this.playTrackAt(nextIndex);
      return;
    }

    if (this.state.repeatMode === "all" && count > 0) {
      void this.playTrackAt(0);
    }
  }

  playTrackById(trackId: TrackId): void {
    const idx = this.state.tracks.findIndex((t) => t.id === trackId);
    if (idx >= 0) {
      void this.playTrackAt(idx);
    }
  }

  playShuffled(): void {
    const count = this.state.tracks.length;
    if (count === 0) return;
    this.shuffleStep += 1;
    this.setState({ shuffle: true });
    const startIdx = (this.shuffleStep * 5 + 1) % count;
    void this.playTrackAt(startIdx);
  }

  toggleShuffle(): void {
    this.setState({ shuffle: !this.state.shuffle });
  }

  cycleRepeatMode(): void {
    const order: ReadonlyArray<RepeatMode> = ["off", "all", "one"];
    const next = order[(order.indexOf(this.state.repeatMode) + 1) % order.length] ?? "off";
    this.setState({ repeatMode: next });
  }

  playPrevious(): void {
    if (this.engine.getPositionMs() > 3_000) {
      this.seekTo(0);
      return;
    }
    const prevIndex = this.state.currentIndex - 1;
    if (prevIndex >= 0) {
      void this.playTrackAt(prevIndex);
    }
  }

  seekTo(positionMs: number): void {
    this.engine.seekTo(positionMs);
  }

  setVolume(volume: number): void {
    this.engine.setVolume(volume);
  }

  setReplayGainMode(mode: ReplayGainMode): void {
    this.engine.setReplayGainMode(mode);
  }
}

export const gracePlayerStore = new GracePlayerStore();

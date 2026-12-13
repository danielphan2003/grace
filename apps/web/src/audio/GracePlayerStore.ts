// @effect-diagnostics globalFetch:off globalTimers:off globalDate:off -- browser external store coordinating Web Audio, OPFS, WebSocket sync, real queue, favorites, and sleep timer.
import { Catalog } from "./Catalog.ts";
import { PlaybackClock } from "./PlaybackClock.ts";
import { LiveSync } from "./LiveSync.ts";
import {
  type LibraryStats,
  ListeningHistoryResponse,
  type LyricsDocument,
  type PlaybackQueueState,
  type ScanSummary,
  type Track,
  type TrackId,
} from "@grace/contracts";
import {
  createPlaybackState,
  reducePlayback,
  type PlaybackCommand,
  type DomainRepeatMode,
  deterministicShuffle,
  WEB_TRANSIENT_CACHE_DEFAULT_BYTES,
} from "@grace/domain";

import { OpfsAudioCache } from "./OpfsCache.ts";
import { type AudioEngineSnapshot, type ReplayGainMode, WebAudioEngine } from "./WebAudioEngine.ts";

type SleepTimerMode = "off" | "end-of-track" | "countdown";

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

  readonly stats: LibraryStats | null;
  readonly isScanning: boolean;
  readonly lastScan: ScanSummary | null;
  readonly queue: ReadonlyArray<Track>;
  readonly queueIndex: number;
  readonly queueSourceLabel: string;
  readonly currentTrack: Track | null;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly recentTrackIds: ReadonlyArray<TrackId>;
  readonly lyrics: LyricsDocument | null;
  readonly lyricsOffsetMs: number;
  readonly lyricsPrefs: LyricsDisplayPrefs;
  readonly audio: AudioEngineSnapshot;
  readonly shuffle: boolean;
  readonly repeatMode: DomainRepeatMode;
  readonly sleepTimerMode: SleepTimerMode;
  readonly sleepDeadlineMs: number | null;
  readonly pinned: ReadonlySet<TrackId>;
  readonly pinning: ReadonlySet<TrackId>;
  readonly cachedTrackCount: number;
  readonly cachedBytes: number;
  readonly cachedTrackIds: ReadonlySet<TrackId>;
  readonly cacheStorageMode: "opfs" | "memory";
  readonly wsStatus: "connecting" | "live" | "offline";
  readonly queueRevision: number;
  readonly statusMessage: string | null;
}

const DEFAULT_LYRICS_PREFS: LyricsDisplayPrefs = {
  fontSizePx: 26,
  showRomanization: true,
  showTranslation: true,
  showBackgroundVoices: true,
  centerText: false,
  autoScroll: true,
};

class GracePlayerStore {
  private readonly listeners = new Set<() => void>();
  private readonly cache = new OpfsAudioCache(WEB_TRANSIENT_CACHE_DEFAULT_BYTES);
  private readonly engine: WebAudioEngine;
  private readonly lyricsCache = new Map<TrackId, LyricsDocument | null>();

  private readonly clock = new PlaybackClock(() => ({
    isPlaying: this.state.audio.isPlaying,
    appVisible: !document.hidden,
    positionMs: this.engine.getPositionMs(),
    playbackRate: this.state.audio.playbackRate,
    lyricsOffsetMs: this.state.lyricsOffsetMs,
    lyrics: this.state.lyrics,
  }));
  readonly getClockSnapshot = this.clock.getClockSnapshot;
  readonly timeline = this.clock.subscribeClock("timeline");
  readonly miniClock = this.clock.subscribeClock("mini");
  readonly lyricsClock = this.clock.subscribeClock("lyrics");
  private readonly sync = new LiveSync({
    status: (wsStatus) => this.setState({ wsStatus }),
    library: () => this.refreshLibrary(),
    favorites: () => this.refreshFavorites(),
    history: () => this.refreshHistory(),
    queue: (queue) => this.applyRemoteQueue(queue),
  });
  private sleepTimeout: ReturnType<typeof setTimeout> | null = null;
  private unshuffledQueue: ReadonlyArray<Track> | null = null;
  private pendingRemoteQueue: PlaybackQueueState | null = null;
  private remotePosition = 0;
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

      stats: null,
      isScanning: false,
      lastScan: null,
      queue: [],
      queueIndex: -1,
      queueSourceLabel: "Library",
      currentTrack: null,
      favoriteIds: new Set<TrackId>(),
      recentTrackIds: [],
      lyrics: null,
      lyricsOffsetMs: 0,
      lyricsPrefs: DEFAULT_LYRICS_PREFS,
      audio: this.engine.getSnapshot(),
      shuffle: false,
      repeatMode: "off",
      sleepTimerMode: "off",
      sleepDeadlineMs: null,
      pinned: new Set(),
      pinning: new Set(),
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
    if ("lyrics" in patch || "lyricsOffsetMs" in patch) this.clock.refresh();
    for (const listener of this.listeners) {
      listener();
    }
  }

  private bootstrap(): void {
    this.engine.registerMediaSessionHandlers({
      onPlay: () => {
        if (!this.state.audio.isPlaying) this.togglePlay();
      },
      onPause: () => {
        if (this.state.audio.isPlaying) this.togglePlay();
      },
      onPrev: () => this.playPrevious(),
      onNext: () => this.advanceNext(),
      onSeek: (ms) => this.seekTo(ms),
    });
    this.catalog.restore();
    void this.hydrateCache();
    void this.cache.listPins().then((pinned) => this.setState({ pinned }));
    this.sync.reconcile();
    document.addEventListener("visibilitychange", () => {
      this.clock.refresh();
      this.sync.reconcile();
    });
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

  async togglePin(track: Track) {
    if (this.state.pinning.has(track.id)) return;
    const remove = this.state.pinned.has(track.id);
    this.setState({ pinning: new Set(this.state.pinning).add(track.id) });
    try {
      await this.cache.setPinned(track, !remove);
      const pinned = new Set(this.state.pinned);
      if (remove) pinned.delete(track.id);
      else pinned.add(track.id);
      this.setState({ pinned });
    } catch {
      this.setState({
        statusMessage: remove
          ? "Could not remove pin."
          : "Could not pin song. Check your connection and available storage.",
      });
    } finally {
      const pinning = new Set(this.state.pinning);
      pinning.delete(track.id);
      this.setState({ pinning });
    }
  }

  async clearOfflineCache(): Promise<void> {
    this.engine.invalidateLookahead();
    await this.cache.clear();
    this.setState({
      cachedTrackCount: this.cache.getCachedCount(),
      cachedBytes: this.cache.getCachedBytes(),
      cachedTrackIds: this.cache.getCachedTrackIds(),
      cacheStorageMode: this.cache.getStorageMode(),
      statusMessage: "Streaming cache cleared.",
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

    if (
      remoteQueue.currentIndex === this.state.queueIndex &&
      remoteQueue.trackIds.length === this.state.queue.length &&
      remoteQueue.trackIds.every((id, i) => id === this.state.queue[i]?.id)
    ) {
      this.setState({ queueRevision: remoteQueue.revision });
      return;
    }
    this.engine.invalidateLookahead();
    if (
      (this.state.audio.isPlaying || this.state.audio.isLoading) &&
      this.state.currentTrack !== null
    ) {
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
      if (!remoteQueue.trackIds.length) {
        this.engine.reset();
        this.setState({
          queue: [],
          queueIndex: -1,
          currentTrack: null,
          lyrics: null,
          queueRevision: remoteQueue.revision,
        });
        return;
      }
      this.pendingRemoteQueue = remoteQueue;
      this.setState({ queueRevision: remoteQueue.revision });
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
            lyricsOffsetMs: 0,
          }
        : {}),
    });

    if (trackChanged && nextTrack !== null) {
      this.engine.reset(
        nextTrack,
        remoteQueue.positionMs >= nextTrack.durationMs ? 0 : remoteQueue.positionMs,
      );
      this.remotePosition =
        remoteQueue.positionMs >= nextTrack.durationMs ? 0 : remoteQueue.positionMs;
      void this.loadLyricsFor(nextTrack);
    }
  }

  private syncQueueToServer(index: number, isPlaying: boolean) {
    this.sync.publish({
      trackIds: this.state.queue.map((t) => t.id),
      currentIndex: index,
      positionMs: this.engine.getPositionMs(),
      isPlaying,
    });
  }

  private updateAudioSnapshot(audio: AudioEngineSnapshot) {
    const { positionMs: _positionMs, ...fields } = audio;
    if (
      this.state.cachedBytes !== this.cache.getCachedBytes() ||
      Object.entries(fields).some(
        ([key, value]) => this.state.audio[key as keyof AudioEngineSnapshot] !== value,
      )
    ) {
      this.setState({
        audio,
        cachedTrackCount: this.cache.getCachedCount(),
        cachedBytes: this.cache.getCachedBytes(),
        cachedTrackIds: this.cache.getCachedTrackIds(),
        cacheStorageMode: this.cache.getStorageMode(),
      });
    }
    this.clock.refresh();
  }

  private historyPositions = new Map<TrackId, number>();
  resumeRecent(tracks: readonly Track[], index: number) {
    const track = tracks[index];
    if (!track) return;
    if (this.state.currentTrack?.id === track.id) {
      this.togglePlay();
      return;
    }
    const position = this.historyPositions.get(track.id) ?? 0;
    void this.playFromList(
      tracks,
      index,
      "Recently played",
      false,
      position < track.durationMs ? position : 0,
    );
  }
  async refreshHistory(): Promise<void> {
    try {
      const res = await fetch("/api/history?limit=24");
      if (!res.ok) return;
      const { entries } = ListeningHistoryResponse.make(await res.json());
      this.historyPositions = new Map(
        entries.map((entry) => [entry.trackId, entry.lastPositionMs]),
      );
      this.setState({ recentTrackIds: entries.map((entry) => entry.trackId) });
    } catch {
      // Non-fatal while offline.
    }
  }

  private recordPlay(trackId: TrackId, positionMs: number): void {
    const nextRecent: Array<TrackId> = [
      trackId,
      ...this.state.recentTrackIds.filter((id) => id !== trackId),
    ].slice(0, 24);
    this.setState({ recentTrackIds: nextRecent });
    void fetch("/api/history/play", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ trackId, positionMs: Math.max(0, Math.floor(positionMs)) }),
    }).catch(() => undefined);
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

  private readonly catalog = new Catalog((tracks, stats) => {
    this.setState({ tracks, stats, statusMessage: null });
    if (this.pendingRemoteQueue && tracks.length) {
      const pending = this.pendingRemoteQueue;
      this.pendingRemoteQueue = null;
      this.applyRemoteQueue(pending, tracks, true);
    }
  });
  private async refreshLibrary() {
    try {
      await this.catalog.refresh();
    } catch {
      this.setState({ statusMessage: "Server unreachable. Only cached songs can play." });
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
      await this.refreshLibrary();
    } catch {
      this.setState({ isScanning: false, statusMessage: "Scan request failed." });
    }
  }

  private async loadLyricsFor(track: Track): Promise<void> {
    if (!track.hasLyrics) return;
    const cached = this.lyricsCache.get(track.id);
    if (cached !== undefined) {
      this.setState({ lyrics: cached });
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
        this.setState({ lyrics: doc });
      }
    } catch {
      // Lyrics are optional; playback continues uninterrupted.
    }
  }

  async playQueueAt(index: number, positionMs = 0): Promise<void> {
    const track = this.state.queue[index];
    if (track === undefined) return;
    this.remotePosition = 0;
    const nextTrack =
      this.state.repeatMode === "one" || this.state.sleepTimerMode === "end-of-track"
        ? undefined
        : this.state.queue[index + 1];

    this.setState({
      queueIndex: index,
      currentTrack: track,
      lyrics: null,
      lyricsOffsetMs: 0,
    });

    void this.loadLyricsFor(track);
    await this.engine.loadAndPlay(track, nextTrack, positionMs);
    if (this.state.currentTrack?.id !== track.id || !this.state.audio.isPlaying) return;
    this.recordPlay(track.id, positionMs);
    this.syncQueueToServer(index, true);
  }

  async playFromList(
    list: ReadonlyArray<Track>,
    startIndex: number,
    sourceLabel = "Library",
    forceShuffle = false,
    positionMs = 0,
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
      await this.playQueueAt(0, positionMs);
      return;
    }

    this.unshuffledQueue = null;
    this.setState({
      queue: [...list],
      queueIndex: clampedIndex,
      queueSourceLabel: sourceLabel,
    });
    await this.playQueueAt(clampedIndex, positionMs);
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

  private transition(command: PlaybackCommand) {
    const { queue, queueIndex, repeatMode, shuffle, audio } = this.state;
    const current = {
      ...createPlaybackState(queue.map((t) => t.id)),
      currentIndex: queueIndex,
      repeatMode,
      shuffle,
      positionMs: this.engine.getPositionMs(),
      durationMs: audio.durationMs,
      playbackRate: audio.playbackRate,
      unshuffledQueue: this.unshuffledQueue?.map((t) => t.id) ?? null,
    };
    return reducePlayback(current, command);
  }

  private edit(command: PlaybackCommand, extra?: Track) {
    this.engine.invalidateLookahead();
    const next = this.transition(command);
    const tracks = new Map(this.state.queue.map((t) => [t.id, t]));
    if (extra) tracks.set(extra.id, extra);
    const resolve = (id: TrackId) => tracks.get(id)!;
    this.unshuffledQueue = next.unshuffledQueue?.map(resolve) ?? null;
    this.setState({
      queue: next.queue.map(resolve),
      queueIndex: next.currentIndex,
      shuffle: next.shuffle,
    });
    if (!next.queue.length) {
      this.clearQueue();
      return;
    }
    if (!this.state.currentTrack || next.queue[next.currentIndex] !== this.state.currentTrack.id) {
      void this.playQueueAt(next.currentIndex);
    } else this.syncQueueToServer(next.currentIndex, this.state.audio.isPlaying);
  }

  playNext(track: Track) {
    this.edit({ _tag: "InsertNext", trackId: track.id }, track);
  }
  addToQueue(track: Track) {
    this.edit({ _tag: "AppendQueue", trackId: track.id }, track);
  }
  addTracksToQueue(tracks: readonly Track[], playFirst = false) {
    if (playFirst || !this.state.queue.length) {
      void this.playFromList(tracks, 0, "Selection");
      return;
    }
    this.setState({ queue: [...this.state.queue, ...tracks] });
    if (this.unshuffledQueue) this.unshuffledQueue = [...this.unshuffledQueue, ...tracks];
    this.syncQueueToServer(this.state.queueIndex, this.state.audio.isPlaying);
  }
  removeFromQueue(index: number) {
    if (this.unshuffledQueue) {
      const removed = this.state.queue[index];
      const i = this.unshuffledQueue.findIndex((t) => t.id === removed?.id);
      this.unshuffledQueue = this.unshuffledQueue.filter((_, idx) => idx !== i);
    }
    this.edit({ _tag: "RemoveQueueItem", index });
  }
  moveQueueItem(fromIndex: number, toIndex: number) {
    this.edit({ _tag: "MoveQueueItem", fromIndex, toIndex });
  }
  clearQueue() {
    this.engine.reset();
    this.unshuffledQueue = null;
    this.setState({ queue: [], queueIndex: -1, currentTrack: null, lyrics: null, shuffle: false });
    this.syncQueueToServer(-1, false);
  }
  toggleShuffle() {
    if (!this.state.queue.length) {
      this.setState({ shuffle: !this.state.shuffle });
      return;
    }
    this.edit({ _tag: "ToggleShuffle", seed: ++this.shuffleSalt });
  }
  cycleRepeatMode() {
    this.engine.invalidateLookahead();
    this.setState({ repeatMode: this.transition({ _tag: "CycleRepeatMode" }).repeatMode });
  }

  togglePlay(): void {
    if (this.state.currentTrack === null) {
      if (this.state.tracks.length > 0) {
        void this.playFromList(this.state.tracks, 0, "Library");
      }
      return;
    }
    if (this.state.audio.isPlaying || this.state.audio.isLoading) {
      this.engine.pause();
      this.syncQueueToServer(this.state.queueIndex, false);
    } else if (this.engine.getLoadedTrackId() === this.state.currentTrack.id) {
      this.engine.resume();
      this.syncQueueToServer(this.state.queueIndex, true);
    } else {
      void this.playQueueAt(Math.max(0, this.state.queueIndex), this.remotePosition);
    }
  }

  private handleTrackEnded(): void {
    if (this.state.sleepTimerMode === "end-of-track") {
      this.clearSleepTimer();
      this.engine.pause();
      this.setState({ statusMessage: "Sleep timer finished after track." });
      return;
    }
    if (this.state.repeatMode === "off" && this.state.queueIndex === this.state.queue.length - 1)
      this.syncQueueToServer(this.state.queueIndex, false);
    else this.advanceNext();
  }

  advanceNext() {
    const next = this.transition({ _tag: "Next" });
    if (next.status === "buffering") void this.playQueueAt(next.currentIndex);
  }
  playPrevious() {
    const next = this.transition({ _tag: "Previous" });
    if (next.currentIndex === this.state.queueIndex) this.seekTo(next.positionMs);
    else void this.playQueueAt(next.currentIndex);
  }
  seekTo(positionMs: number) {
    const target = this.transition({ _tag: "Seek", positionMs }).positionMs;
    if (!this.engine.getLoadedTrackId()) this.remotePosition = target;
    this.engine.seekTo(target);
  }

  setVolume(volume: number): void {
    this.engine.setVolume(volume);
  }

  setPlaybackRate(rate: number): void {
    this.engine.setPlaybackRate(this.transition({ _tag: "SetPlaybackRate", rate }).playbackRate);
  }

  setReplayGainMode(mode: ReplayGainMode): void {
    this.engine.setReplayGainMode(mode);
  }

  adjustLyricsOffset(deltaMs: number): void {
    const nextOffset =
      deltaMs === 0 ? 0 : Math.max(-5_000, Math.min(5_000, this.state.lyricsOffsetMs + deltaMs));
    this.setState({ lyricsOffsetMs: nextOffset });
  }

  updateLyricsPrefs(patch: Partial<LyricsDisplayPrefs>): void {
    this.setState({
      lyricsPrefs: { ...this.state.lyricsPrefs, ...patch },
    });
  }

  clearSleepTimer(): void {
    if (this.sleepTimeout !== null) {
      clearTimeout(this.sleepTimeout);
      this.sleepTimeout = null;
    }
    this.setState({
      sleepTimerMode: "off",
      sleepDeadlineMs: null,
    });
  }

  setSleepTimer(setting: number | "end-of-track" | null): void {
    this.clearSleepTimer();
    if (setting === null) return;
    if (setting === "end-of-track") {
      this.engine.invalidateLookahead();
      this.setState({
        sleepTimerMode: "end-of-track",
        sleepDeadlineMs: null,
      });
      return;
    }
    const durationMs = Math.max(1, setting) * 60_000;
    this.setState({
      sleepTimerMode: "countdown",
      sleepDeadlineMs: Date.now() + durationMs,
    });
    this.sleepTimeout = setTimeout(() => {
      this.clearSleepTimer();
      this.engine.pause();
      this.setState({ statusMessage: "Sleep timer paused playback." });
    }, durationMs);
  }

  dismissStatusMessage(): void {
    this.setState({ statusMessage: null });
  }
}

export const gracePlayerStore = new GracePlayerStore();

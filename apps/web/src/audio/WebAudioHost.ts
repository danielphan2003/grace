// @effect-diagnostics globalFetch:off -- browser WebAudioEngine adapter implementing @grace/client-runtime GraceAudioHost.
import type {
  GraceAudioHost,
  GraceAudioSnapshot,
  GraceAudioTrackRef,
  ReplayGainMode,
} from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import type { OpfsAudioCache } from "./OpfsCache.ts";
import { WebAudioEngine, type AudioEngineSnapshot } from "./WebAudioEngine.ts";
import { decodeOpfsPinUri } from "./WebOfflineHost.ts";

export interface WebAudioHostOptions {
  readonly cache: OpfsAudioCache;
  readonly onOpusFallback?: () => void;
  readonly onSleepTimerEnded?: () => void;
  readonly hasLocalAudio?: (track: Track) => boolean;
  readonly readLocalAudio?: (track: Track) => Promise<Blob | null>;
  readonly fetchStream?: (track: Track, streamUrl: string) => Promise<Response>;
  readonly issueStreamTicket?: (
    track: Track,
    streamUrl: string,
  ) => Promise<{ readonly ticket: string; readonly expiresAtMs: number } | null>;
  readonly resolveCoverUrl?: (track: Track) => string | undefined;
  readonly getTrackById?: (trackId: string) => Track | undefined;
}

export interface WebAudioHost extends GraceAudioHost {
  readonly getEngine: () => WebAudioEngine;
  readonly getEngineSnapshot: () => AudioEngineSnapshot;
  readonly getPositionMs: () => number;
  readonly setStopAtEndOfTrack: (enabled: boolean) => void;
  readonly setVolume: (volume: number) => void;
  readonly setPlaybackRate: (rate: number) => void;
  readonly clearError: () => void;
  readonly refreshMediaSessionArtwork: () => void;
  readonly reconcileTracks: (
    currentTrack: Track | undefined,
    nextTrack: Track | undefined,
  ) => boolean;
  readonly subscribeEngine: (listener: (snapshot: AudioEngineSnapshot) => void) => () => void;
}

const PIN_STORE = "grace-pins-v1";
const pinKey = (id: string) => `/.grace/pins/${encodeURIComponent(id)}`;

const toTrack = (
  ref: GraceAudioTrackRef,
  getTrackById?: (trackId: string) => Track | undefined,
): Track => {
  const existing = getTrackById?.(ref.id);
  if (existing !== undefined) return existing;
  return {
    id: ref.id as TrackId,
    title: ref.title || "Untitled",
    artist: ref.artist || "Unknown Artist",
    album: ref.album || "Unknown Album",
    durationMs: Math.max(0, Math.round(ref.durationMs)),
    codec: "flac",
    sizeBytes: 0,
    hasLyrics: false,
    updatedAtMs: 0,
    ...(ref.replayGainDb !== null ? { replayGainTrackDb: ref.replayGainDb } : {}),
    ...(ref.replayGainPeak !== null ? { replayGainTrackPeak: ref.replayGainPeak } : {}),
  };
};

/**
 * Adapts `WebAudioEngine` (single-track + next-track lookahead) to the queue-based
 * `GraceAudioHost` contract expected by `@grace/client-runtime`'s `GraceClientStore`.
 */
export const createWebAudioHost = (options: WebAudioHostOptions): WebAudioHost => {
  let queue: ReadonlyArray<GraceAudioTrackRef> = [];
  let refsById = new Map<string, GraceAudioTrackRef>();
  let currentIndex = -1;
  let stopAtEndOfTrack = false;
  let repeatMode: "off" | "all" | "one" = "off";
  const listeners = new Set<(snapshot: GraceAudioSnapshot) => void>();
  const engineListeners = new Set<(snapshot: AudioEngineSnapshot) => void>();
  const remoteListeners = new Set<
    (command: "next" | "previous" | "toggleFavorite" | "volumeNext" | "volumePrevious") => void
  >();

  let lastEngineSnapshot: AudioEngineSnapshot;

  const currentRef = (): GraceAudioTrackRef | undefined =>
    currentIndex >= 0 && currentIndex < queue.length ? queue[currentIndex] : undefined;

  const nextRef = (): GraceAudioTrackRef | undefined => {
    if (stopAtEndOfTrack || queue.length === 0 || currentIndex < 0) return undefined;
    if (repeatMode === "one") return queue[currentIndex];
    if (currentIndex + 1 < queue.length) return queue[currentIndex + 1];
    if (repeatMode === "all" && queue.length > 0) return queue[0];
    return undefined;
  };

  const toGraceSnapshot = (eng: AudioEngineSnapshot): GraceAudioSnapshot => {
    const active = currentRef();
    return {
      isPlaying: eng.isPlaying,
      isBuffering: eng.isLoading,
      positionMs: eng.positionMs,
      durationMs: eng.durationMs > 0 ? eng.durationMs : (active?.durationMs ?? 0),
      currentIndex,
      activeTrackId: active?.id ?? null,
      error: eng.errorMessage,
    };
  };

  const emitSnapshot = (eng: AudioEngineSnapshot): void => {
    lastEngineSnapshot = eng;
    const snap = toGraceSnapshot(eng);
    for (const listener of listeners) listener(snap);
    for (const listener of engineListeners) listener(eng);
  };

  const emitRemoteCommand = (
    command: "next" | "previous" | "toggleFavorite" | "volumeNext" | "volumePrevious",
  ): void => {
    for (const listener of remoteListeners) listener(command);
  };

  const rebuildRefMap = (nextQueue: ReadonlyArray<GraceAudioTrackRef>): void => {
    const map = new Map<string, GraceAudioTrackRef>();
    for (const item of nextQueue) map.set(item.id, item);
    refsById = map;
  };

  const resolveRefForTrack = (track: Track): GraceAudioTrackRef | undefined =>
    refsById.get(track.id);

  const loadCurrent = (startPositionMs: number, autoPlay: boolean): void => {
    const active = currentRef();
    if (active === undefined) {
      engine.reset(undefined, 0);
      emitSnapshot(engine.getSnapshot());
      return;
    }
    const track = toTrack(active, options.getTrackById);
    const upcoming = nextRef();
    const upcomingTrack = upcoming ? toTrack(upcoming, options.getTrackById) : undefined;
    if (!autoPlay) {
      engine.reset(track, startPositionMs);
      emitSnapshot(engine.getSnapshot());
      return;
    }
    void engine.loadAndPlay(track, upcomingTrack, startPositionMs, { userGesture: true });
  };

  const handleTrackEnded = (): void => {
    if (queue.length === 0 || currentIndex < 0) return;
    if (stopAtEndOfTrack) {
      engine.pause();
      emitSnapshot(engine.getSnapshot());
      options.onSleepTimerEnded?.();
      return;
    }
    if (repeatMode === "one") {
      loadCurrent(0, true);
      return;
    }
    if (currentIndex + 1 < queue.length) {
      currentIndex += 1;
      loadCurrent(0, true);
      return;
    }
    if (repeatMode === "all") {
      currentIndex = 0;
      loadCurrent(0, true);
      return;
    }
    emitSnapshot(engine.getSnapshot());
  };

  const engine = new WebAudioEngine(
    options.cache,
    (eng) => emitSnapshot(eng),
    () => handleTrackEnded(),
    (track) => {
      const ref = resolveRefForTrack(track);
      if (ref?.streamUrl && !ref.streamUrl.startsWith("grace-opfs://")) {
        return ref.streamUrl;
      }
      return `/api/tracks/${encodeURIComponent(track.id)}/stream`;
    },
    () => options.onOpusFallback?.(),
    {
      hasLocalAudio: (track) => {
        const ref = resolveRefForTrack(track);
        if (ref !== undefined && decodeOpfsPinUri(ref.streamUrl) !== null) return true;
        return (
          ref?.streamUrl.startsWith("grace-local://") || (options.hasLocalAudio?.(track) ?? false)
        );
      },
      readLocalAudio: async (track) => {
        const ref = resolveRefForTrack(track);
        const pinnedId = ref !== undefined ? decodeOpfsPinUri(ref.streamUrl) : null;
        if (
          pinnedId !== null &&
          typeof caches !== "undefined" &&
          typeof caches.open === "function"
        ) {
          try {
            const store = await caches.open(PIN_STORE);
            const hit = await store.match(pinKey(pinnedId));
            if (hit) return await hit.blob();
          } catch {
            // Fall through to caller-provided local audio reader.
          }
        }
        const localTrack = ref?.streamUrl.startsWith("grace-local://")
          ? {
              ...track,
              id: decodeURIComponent(ref.streamUrl.slice("grace-local://".length)) as TrackId,
            }
          : track;
        return (await options.readLocalAudio?.(localTrack)) ?? null;
      },
      fetchStream: (track, streamUrl) => {
        const ref = resolveRefForTrack(track);
        if (ref?.authHeader && !options.fetchStream) {
          return globalThis.fetch(streamUrl, {
            headers: { Authorization: ref.authHeader },
          });
        }
        return options.fetchStream
          ? options.fetchStream(track, streamUrl)
          : globalThis.fetch(streamUrl);
      },
      ...(options.issueStreamTicket ? { issueStreamTicket: options.issueStreamTicket } : {}),
      resolveCoverUrl: (track) => {
        const ref = resolveRefForTrack(track);
        if (ref?.coverUrl) return ref.coverUrl;
        return options.resolveCoverUrl?.(track);
      },
    },
  );

  lastEngineSnapshot = engine.getSnapshot();

  const wireMediaSession = (): void => {
    engine.registerMediaSessionHandlers({
      onPlay: () => engine.resume({ userGesture: true }),
      onPause: () => engine.pause(),
      onPrev: () => {
        if (remoteListeners.size > 0) emitRemoteCommand("previous");
        else host.previous();
      },
      onNext: () => {
        if (remoteListeners.size > 0) emitRemoteCommand("next");
        else host.next();
      },
      onSeek: (ms) => engine.seekTo(ms),
    });
  };

  wireMediaSession();

  const host: WebAudioHost = {
    setStopAtEndOfTrack(enabled) {
      stopAtEndOfTrack = enabled;
      const active = currentRef();
      const next = nextRef();
      engine.reconcileTracks(
        active ? toTrack(active, options.getTrackById) : undefined,
        next ? toTrack(next, options.getTrackById) : undefined,
      );
    },
    getEngine: () => engine,
    getEngineSnapshot: () => lastEngineSnapshot,
    getPositionMs: () => engine.getPositionMs(),
    setVolume: (volume: number) => engine.setVolume(volume),
    setPlaybackRate: (rate: number) => engine.setPlaybackRate(rate),
    clearError: () => engine.clearError(),
    refreshMediaSessionArtwork: () => engine.refreshMediaSession(),
    reconcileTracks: (currentTrack, nextTrack) => engine.reconcileTracks(currentTrack, nextTrack),
    subscribeEngine(listener) {
      engineListeners.add(listener);
      return () => engineListeners.delete(listener);
    },

    setQueue(tracks, startIndex, startPositionMs, autoPlay) {
      queue = tracks.slice();
      rebuildRefMap(queue);
      currentIndex = queue.length === 0 ? -1 : Math.max(0, Math.min(startIndex, queue.length - 1));
      loadCurrent(startPositionMs, autoPlay);
    },

    updateUpcomingQueue(tracks, nextCurrentIndex) {
      queue = tracks.slice();
      rebuildRefMap(queue);
      currentIndex =
        queue.length === 0 ? -1 : Math.max(0, Math.min(nextCurrentIndex, queue.length - 1));
      const active = currentRef();
      const upcoming = nextRef();
      engine.reconcileTracks(
        active ? toTrack(active, options.getTrackById) : undefined,
        upcoming ? toTrack(upcoming, options.getTrackById) : undefined,
      );
      emitSnapshot(engine.getSnapshot());
    },

    seekToIndex(index, positionMs, autoPlay) {
      if (queue.length === 0) return;
      currentIndex = Math.max(0, Math.min(index, queue.length - 1));
      loadCurrent(positionMs, autoPlay);
    },

    play() {
      if (engine.getLoadedTrackId() === null && currentRef() !== undefined) {
        loadCurrent(engine.getPositionMs(), true);
        return;
      }
      engine.resume({ userGesture: true });
    },

    pause() {
      engine.pause();
    },

    seek(positionMs) {
      engine.seekTo(positionMs);
    },

    next() {
      if (queue.length === 0 || currentIndex < 0) return;
      if (currentIndex + 1 < queue.length) {
        currentIndex += 1;
        loadCurrent(0, true);
      } else if (repeatMode === "all") {
        currentIndex = 0;
        loadCurrent(0, true);
      }
    },

    previous() {
      if (queue.length === 0 || currentIndex < 0) return;
      if (engine.getPositionMs() > 3_000) {
        engine.seekTo(0);
        return;
      }
      if (currentIndex > 0) {
        currentIndex -= 1;
        loadCurrent(0, true);
      } else if (repeatMode === "all") {
        currentIndex = queue.length - 1;
        loadCurrent(0, true);
      } else {
        engine.seekTo(0);
      }
    },

    setReplayGainMode(mode: ReplayGainMode) {
      engine.setReplayGainMode(mode);
    },

    setRepeatMode(mode) {
      repeatMode = mode;
      const active = currentRef();
      const upcoming = nextRef();
      engine.reconcileTracks(
        active ? toTrack(active, options.getTrackById) : undefined,
        upcoming ? toTrack(upcoming, options.getTrackById) : undefined,
      );
    },

    updateTrackFavorite(trackId, favorite) {
      const idx = queue.findIndex((item) => item.id === trackId);
      if (idx < 0) return;
      const updated = queue.slice();
      const prev = updated[idx];
      if (prev === undefined) return;
      const next = { ...prev, isFavorite: favorite };
      updated[idx] = next;
      queue = updated;
      refsById.set(trackId, next);
    },

    invalidateTrackCache: async (trackId) => {
      engine.invalidateLookahead();
      await options.cache.evict([trackId, trackId + ":opus160"]);
    },

    clearStreamCache: async () => {
      options.cache.clear();
    },

    clearAuth: () => {
      engine.reset(undefined, 0);
      queue = [];
      refsById.clear();
      currentIndex = -1;
      emitSnapshot(engine.getSnapshot());
    },

    getSnapshot: () => toGraceSnapshot(lastEngineSnapshot),

    getLiveQueue: () => queue,

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    subscribeRemoteCommand(listener) {
      remoteListeners.add(listener);
      wireMediaSession();
      return () => remoteListeners.delete(listener);
    },
  };

  return host;
};

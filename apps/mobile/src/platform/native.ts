import type {
  GraceAudioHost,
  GraceAudioSnapshot,
  GraceAudioTrackRef,
  GraceOfflineHost,
  GraceStorageHost,
} from "@grace/client-runtime";
import { GraceAudio, type GraceAudioState, type GraceAudioTrack } from "app-graceaudio";
import { GracePlatform } from "app-graceplatform";
import { WebSocket as NitroWebSocket } from "nitro-networking";

let platformInstance: GracePlatform | null = null;
let audioInstance: GraceAudio | null = null;

export function gracePlatform(): GracePlatform {
  if (platformInstance === null) {
    platformInstance = new GracePlatform();
  }
  return platformInstance;
}

export function graceAudio(): GraceAudio {
  if (audioInstance === null) {
    audioInstance = new GraceAudio();
  }
  return audioInstance;
}

export function createNativeStorageHost(): GraceStorageHost {
  const p = gracePlatform();
  return {
    getItem: (key) => p.getItem(key) ?? null,
    setItem: (key, value) => p.setItem(key, value),
    removeItem: (key) => p.removeItem(key),
  };
}

const MAX_COVER_URI_CACHE_ENTRIES = 2048;

export function createNativeOfflineHost(): GraceOfflineHost {
  const p = gracePlatform();
  const coverUriCache = new Map<string, string | null>();
  const invalidateCoverUri = (trackId: string) => {
    coverUriCache.delete(trackId);
  };
  return {
    isTrackPinned: (trackId) => p.getLocalAudioUri(trackId) !== undefined,
    getLocalAudioUri: (trackId) => p.getLocalAudioUri(trackId) ?? null,
    getLocalCoverUri: (trackId) => {
      if (coverUriCache.has(trackId)) return coverUriCache.get(trackId) ?? null;
      const uri = p.getLocalCoverUri(trackId) ?? null;
      if (coverUriCache.size >= MAX_COVER_URI_CACHE_ENTRIES) {
        const oldest = coverUriCache.keys().next().value;
        if (oldest !== undefined) coverUriCache.delete(oldest);
      }
      coverUriCache.set(trackId, uri);
      return uri;
    },
    pinCover: async (trackId, url, authHeader) => {
      try {
        await p.pinCover(trackId, url, authHeader);
      } finally {
        invalidateCoverUri(trackId);
      }
    },
    getLocalLyrics: (trackId) => p.getLocalLyrics(trackId) ?? null,
    saveLocalLyrics: (trackId, json) => p.saveLocalLyrics(trackId, json),
    pinTrack: async (track) => {
      try {
        await p.pinTrack(track.id, track.streamUrl, track.authHeader ?? "");
      } finally {
        invalidateCoverUri(track.id);
      }
    },
    unpinTrack: async (trackId) => {
      try {
        await p.unpinTrack(trackId);
      } finally {
        invalidateCoverUri(trackId);
      }
    },
    clearAllPins: async () => {
      try {
        await p.clearOfflineFiles();
      } finally {
        coverUriCache.clear();
      }
    },
    listPinnedTrackIds: () => p.listPinnedTrackIds(),
  };
}

export function createNitroWebSocket(url: string) {
  const socket = new NitroWebSocket(url);
  const subscriptions: Array<{ remove: () => void }> = [];
  const errorListeners = new Set<(event: { readonly data?: unknown }) => void>();
  let readyState = 0;
  const failSend = (error: unknown) => {
    if (readyState === 3) return;
    readyState = 3;
    console.error("WebSocket send failed", error);
    for (const listener of errorListeners) listener({});
    socket.close();
  };
  subscriptions.push(
    socket.addOnOpenedListener(() => {
      readyState = 1;
    }),
    socket.addOnClosedListener(() => {
      readyState = 3;
    }),
    socket.addOnErrorListener(() => {
      readyState = 3;
    }),
  );
  return {
    get readyState(): number {
      return readyState;
    },
    addEventListener: (
      type: "message" | "close" | "error" | "open",
      listener: (event: { readonly data?: unknown }) => void,
    ) => {
      if (type === "message") {
        subscriptions.push(
          socket.addOnMessageReceivedListener((data) => {
            listener({ data });
          }),
        );
      } else if (type === "open") {
        subscriptions.push(
          socket.addOnOpenedListener(() => {
            readyState = 1;
            listener({});
          }),
        );
      } else if (type === "close") {
        subscriptions.push(
          socket.addOnClosedListener(() => {
            readyState = 3;
            listener({});
          }),
        );
      } else {
        errorListeners.add(listener);
        const subscription = socket.addOnErrorListener(() => {
          readyState = 3;
          listener({});
        });
        subscriptions.push({
          remove: () => {
            errorListeners.delete(listener);
            subscription.remove();
          },
        });
      }
    },
    send: (data: string | Uint8Array) => {
      if (typeof data === "string") {
        void socket.send(data).catch(failSend);
        return;
      }
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      void socket.send(copy.buffer).catch(failSend);
    },
    close: () => {
      readyState = 3;
      for (const sub of subscriptions) sub.remove();
      subscriptions.length = 0;
      socket.close();
    },
  };
}

function toAudioSnapshot(state: GraceAudioState): GraceAudioSnapshot {
  return {
    isPlaying: state.isPlaying,
    isBuffering: state.isBuffering,
    positionMs: state.positionMs,
    durationMs: state.durationMs,
    currentIndex: Math.round(state.currentIndex),
    activeTrackId: state.activeTrackId.length > 0 ? state.activeTrackId : null,
    error: state.error.length > 0 ? state.error : null,
  };
}

function toNativeTrack(track: GraceAudioTrackRef): GraceAudioTrack {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationMs: track.durationMs,
    streamUrl: track.streamUrl,
    coverUrl: track.coverUrl ?? "",
    authHeader: track.authHeader ?? "",
    replayGainDb: track.replayGainDb ?? -999,
    replayGainPeak: track.replayGainPeak ?? 0,
    isFavorite: track.isFavorite,
  };
}

function fromNativeTrack(track: GraceAudioTrack): GraceAudioTrackRef {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationMs: track.durationMs,
    streamUrl: track.streamUrl,
    coverUrl: track.coverUrl.length > 0 ? track.coverUrl : null,
    authHeader: track.authHeader.length > 0 ? track.authHeader : null,
    replayGainDb: track.replayGainDb <= -500 ? null : track.replayGainDb,
    replayGainPeak: track.replayGainPeak > 0 ? track.replayGainPeak : null,
    isFavorite: track.isFavorite,
  };
}

export function createNativeAudioHost(): GraceAudioHost {
  const native = graceAudio();
  const stateListeners = new Set<(snapshot: GraceAudioSnapshot) => void>();
  const remoteListeners = new Set<
    (command: "next" | "previous" | "toggleFavorite" | "volumeNext" | "volumePrevious") => void
  >();

  native.setStateListener((state) => {
    const snapshot = toAudioSnapshot(state);
    for (const listener of stateListeners) listener(snapshot);
  });

  native.setRemoteCommandListener((command) => {
    if (
      command === "next" ||
      command === "previous" ||
      command === "toggleFavorite" ||
      command === "volumeNext" ||
      command === "volumePrevious"
    ) {
      for (const listener of remoteListeners) listener(command);
    }
  });

  return {
    setQueue: (tracks, startIndex, startPositionMs, autoPlay) => {
      native.setQueue(tracks.map(toNativeTrack), startIndex, startPositionMs, autoPlay);
    },
    updateUpcomingQueue: (tracks, currentIndex) => {
      native.updateUpcomingQueue(tracks.map(toNativeTrack), currentIndex);
    },
    seekToIndex: (index, positionMs, autoPlay) => {
      native.seekToIndex(index, positionMs, autoPlay);
    },
    play: () => native.play(),
    pause: () => native.pause(),
    seek: (positionMs) => native.seek(positionMs),
    next: () => native.next(),
    previous: () => native.previous(),
    setReplayGainMode: (mode) => native.setReplayGainMode(mode),
    setRepeatMode: (mode) => native.setRepeatMode(mode),
    updateTrackFavorite: (trackId, favorite) => native.updateTrackFavorite(trackId, favorite),
    prewarmUrl: (url, authHeader) => native.prewarmUrl(url, authHeader),
    clearStreamCache: () => native.clearStreamCache(),
    clearAuth: () => native.clearAuth(),
    getSnapshot: () => toAudioSnapshot(native.getState()),
    getLiveQueue: () => native.getLiveQueue().map(fromNativeTrack),
    subscribe: (listener) => {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    subscribeRemoteCommand: (listener) => {
      remoteListeners.add(listener);
      return () => {
        remoteListeners.delete(listener);
      };
    },
  };
}

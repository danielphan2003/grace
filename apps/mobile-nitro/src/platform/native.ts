import type {
  GraceAudioHost,
  GraceAudioSnapshot,
  GraceAudioTrackRef,
  GraceOfflineHost,
  GraceStorageHost,
} from "@grace/client-runtime";
import { GraceAudio, type GraceAudioState, type GraceAudioTrack } from "app-graceaudio";
import { GracePlatform } from "app-graceplatform";

let platformInstance: GracePlatform | null = null;
let audioInstance: GraceAudio | null = null;

export function gracePlatform(): GracePlatform {
  if (platformInstance === null) {
    platformInstance = new GracePlatform();
  }
  return platformInstance;
}

function graceAudio(): GraceAudio {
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

export function createNativeOfflineHost(): GraceOfflineHost {
  const p = gracePlatform();
  return {
    isTrackPinned: (trackId) => p.getLocalAudioUri(trackId) !== undefined,
    getLocalAudioUri: (trackId) => p.getLocalAudioUri(trackId) ?? null,
    pinTrack: async (track) => {
      await p.pinTrack(track.id, track.streamUrl, track.authHeader ?? "");
    },
    unpinTrack: async (trackId) => {
      await p.unpinTrack(trackId);
    },
    listPinnedTrackIds: () => p.listPinnedTrackIds(),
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

export function createNativeAudioHost(): GraceAudioHost {
  const native = graceAudio();
  const stateListeners = new Set<(snapshot: GraceAudioSnapshot) => void>();
  const remoteListeners = new Set<(command: "next" | "previous" | "toggleFavorite") => void>();

  native.setStateListener((state) => {
    const snapshot = toAudioSnapshot(state);
    for (const listener of stateListeners) listener(snapshot);
  });

  native.setRemoteCommandListener((command) => {
    if (command === "next" || command === "previous" || command === "toggleFavorite") {
      for (const listener of remoteListeners) listener(command);
    }
  });

  return {
    setQueue: (tracks, startIndex, startPositionMs, autoPlay) => {
      native.setQueue(tracks.map(toNativeTrack), startIndex, startPositionMs, autoPlay);
    },
    play: () => native.play(),
    pause: () => native.pause(),
    seek: (positionMs) => native.seek(positionMs),
    next: () => native.next(),
    previous: () => native.previous(),
    setReplayGainMode: (mode) => native.setReplayGainMode(mode),
    updateTrackFavorite: (trackId, favorite) => native.updateTrackFavorite(trackId, favorite),
    getSnapshot: () => toAudioSnapshot(native.getState()),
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

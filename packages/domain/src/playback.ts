import type { TrackId } from "@grace/contracts";

export type PlaybackStatus = "idle" | "playing" | "paused" | "buffering" | "ended";
export type DomainRepeatMode = "off" | "all" | "one";

export interface PlaybackState {
  readonly queue: readonly TrackId[];
  readonly unshuffledQueue: readonly TrackId[] | null;
  readonly currentIndex: number;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly status: PlaybackStatus;
  readonly shuffle: boolean;
  readonly repeatMode: DomainRepeatMode;
  readonly playbackRate: number;
}

export type PlaybackCommand =
  | { readonly _tag: "Load"; readonly trackId: TrackId }
  | {
      readonly _tag: "LoadQueue";
      readonly queue: readonly TrackId[];
      readonly startIndex: number;
      readonly shuffle?: boolean;
    }
  | { readonly _tag: "Play" }
  | { readonly _tag: "Pause" }
  | { readonly _tag: "Seek"; readonly positionMs: number }
  | { readonly _tag: "Next" }
  | { readonly _tag: "Previous" }
  | { readonly _tag: "InsertNext"; readonly trackId: TrackId }
  | { readonly _tag: "AppendQueue"; readonly trackId: TrackId }
  | { readonly _tag: "RemoveQueueItem"; readonly index: number }
  | { readonly _tag: "MoveQueueItem"; readonly fromIndex: number; readonly toIndex: number }
  | { readonly _tag: "ToggleShuffle"; readonly seed: number }
  | { readonly _tag: "CycleRepeatMode" }
  | { readonly _tag: "SetPlaybackRate"; readonly rate: number };

export const deterministicShuffle = <T>(items: readonly T[], seed: number): Array<T> => {
  const result = [...items];
  // Mulberry32: full 32-bit mixing (no even/odd seed collapse) and unbiased float scaling.
  let state = seed >>> 0;
  const nextUnit = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextUnit() * (i + 1));
    const tmp = result[i]!;
    result[i] = result[j]!;
    result[j] = tmp;
  }
  return result;
};

export const createPlaybackState = (queue: readonly TrackId[] = []): PlaybackState => ({
  queue,
  unshuffledQueue: null,
  currentIndex: queue.length > 0 ? 0 : -1,
  positionMs: 0,
  durationMs: 0,
  status: "idle",
  shuffle: false,
  repeatMode: "off",
  playbackRate: 1,
});

const clampPosition = (positionMs: number, durationMs: number) =>
  Math.max(0, Math.min(positionMs, durationMs > 0 ? durationMs : positionMs));

const nextRepeatMode = (mode: DomainRepeatMode): DomainRepeatMode =>
  mode === "off" ? "all" : mode === "all" ? "one" : "off";

const withSingleTrackQueue = (state: PlaybackState, trackId: TrackId): PlaybackState => ({
  ...state,
  queue: [trackId],
  currentIndex: 0,
  positionMs: 0,
  durationMs: 0,
  status: "buffering",
});

export const reducePlayback = (state: PlaybackState, command: PlaybackCommand): PlaybackState => {
  switch (command._tag) {
    case "Load": {
      const currentIndex = state.queue.indexOf(command.trackId);
      return {
        ...state,
        currentIndex: currentIndex >= 0 ? currentIndex : state.currentIndex,
        positionMs: 0,
        durationMs: 0,
        status: "buffering",
      };
    }
    case "LoadQueue": {
      const safeIndex =
        command.queue.length === 0
          ? -1
          : Math.max(0, Math.min(command.queue.length - 1, Math.floor(command.startIndex)));
      return {
        ...state,
        queue: command.queue,
        unshuffledQueue: null,
        currentIndex: safeIndex,
        positionMs: 0,
        durationMs: 0,
        status: safeIndex >= 0 ? "buffering" : "idle",
        shuffle: command.shuffle === true,
      };
    }
    case "Play":
      if (state.currentIndex < 0) return state;
      return {
        ...state,
        positionMs: state.status === "ended" ? 0 : state.positionMs,
        status: "playing",
      };
    case "Pause":
      return state.status === "playing" || state.status === "buffering"
        ? { ...state, status: "paused" }
        : state;
    case "Seek":
      return { ...state, positionMs: clampPosition(command.positionMs, state.durationMs) };
    case "Next": {
      if (state.queue.length === 0 || state.currentIndex < 0) return state;
      if (state.repeatMode === "one") {
        return { ...state, positionMs: 0, status: "buffering" };
      }
      if (state.currentIndex + 1 < state.queue.length) {
        return {
          ...state,
          currentIndex: state.currentIndex + 1,
          positionMs: 0,
          durationMs: 0,
          status: "buffering",
        };
      }
      if (state.repeatMode === "all") {
        return {
          ...state,
          currentIndex: 0,
          positionMs: 0,
          durationMs: 0,
          status: "buffering",
        };
      }
      return state;
    }
    case "Previous": {
      if (state.queue.length === 0 || state.currentIndex < 0) return state;
      if (state.positionMs > 3_000) return { ...state, positionMs: 0 };
      if (state.currentIndex > 0) {
        return {
          ...state,
          currentIndex: state.currentIndex - 1,
          positionMs: 0,
          durationMs: 0,
          status: "buffering",
        };
      }
      if (state.repeatMode === "all" && state.queue.length > 1) {
        return {
          ...state,
          currentIndex: state.queue.length - 1,
          positionMs: 0,
          durationMs: 0,
          status: "buffering",
        };
      }
      return { ...state, positionMs: 0 };
    }
    case "InsertNext": {
      if (state.queue.length === 0) {
        return withSingleTrackQueue(state, command.trackId);
      }
      const insertAt =
        state.currentIndex >= 0 ? Math.min(state.queue.length, state.currentIndex + 1) : 0;
      const nextQueue = [
        ...state.queue.slice(0, insertAt),
        command.trackId,
        ...state.queue.slice(insertAt),
      ];
      return {
        ...state,
        queue: nextQueue,
        unshuffledQueue:
          state.unshuffledQueue !== null ? [...state.unshuffledQueue, command.trackId] : null,
      };
    }
    case "AppendQueue": {
      if (state.queue.length === 0) {
        return withSingleTrackQueue(state, command.trackId);
      }
      return {
        ...state,
        queue: [...state.queue, command.trackId],
        unshuffledQueue:
          state.unshuffledQueue !== null ? [...state.unshuffledQueue, command.trackId] : null,
      };
    }
    case "RemoveQueueItem": {
      if (command.index < 0 || command.index >= state.queue.length) return state;
      const removedId = state.queue[command.index]!;
      const nextQueue = state.queue.filter((_, idx) => idx !== command.index);
      if (nextQueue.length === 0) {
        return {
          ...state,
          queue: [],
          unshuffledQueue: null,
          currentIndex: -1,
          positionMs: 0,
          durationMs: 0,
          status: "idle",
        };
      }
      const nextIndex =
        command.index < state.currentIndex
          ? state.currentIndex - 1
          : Math.min(state.currentIndex, nextQueue.length - 1);
      return {
        ...state,
        queue: nextQueue,
        unshuffledQueue:
          state.unshuffledQueue !== null
            ? state.unshuffledQueue.filter((id) => id !== removedId)
            : null,
        currentIndex: nextIndex,
      };
    }
    case "MoveQueueItem": {
      const { fromIndex, toIndex } = command;
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= state.queue.length ||
        toIndex >= state.queue.length
      ) {
        return state;
      }
      const nextQueue = [...state.queue];
      const [moved] = nextQueue.splice(fromIndex, 1);
      if (moved === undefined) return state;
      nextQueue.splice(toIndex, 0, moved);
      let nextIndex = state.currentIndex;
      if (state.currentIndex === fromIndex) {
        nextIndex = toIndex;
      } else if (fromIndex < state.currentIndex && toIndex >= state.currentIndex) {
        nextIndex = state.currentIndex - 1;
      } else if (fromIndex > state.currentIndex && toIndex <= state.currentIndex) {
        nextIndex = state.currentIndex + 1;
      }
      return {
        ...state,
        queue: nextQueue,
        currentIndex: nextIndex,
      };
    }
    case "ToggleShuffle": {
      if (state.queue.length <= 1) {
        return { ...state, shuffle: !state.shuffle };
      }
      const currentId = state.currentIndex >= 0 ? state.queue[state.currentIndex] : undefined;
      if (!state.shuffle) {
        const rest = state.queue.filter((_, idx) => idx !== state.currentIndex);
        const shuffledRest = deterministicShuffle(rest, command.seed);
        const nextQueue = currentId !== undefined ? [currentId, ...shuffledRest] : shuffledRest;
        return {
          ...state,
          queue: nextQueue,
          unshuffledQueue: state.queue,
          currentIndex: currentId !== undefined ? 0 : state.currentIndex,
          shuffle: true,
        };
      }
      const restored = state.unshuffledQueue ?? state.queue;
      const restoredIndex = currentId !== undefined ? restored.indexOf(currentId) : 0;
      return {
        ...state,
        queue: restored,
        unshuffledQueue: null,
        currentIndex: restoredIndex >= 0 ? restoredIndex : 0,
        shuffle: false,
      };
    }
    case "CycleRepeatMode":
      return {
        ...state,
        repeatMode: nextRepeatMode(state.repeatMode),
      };
    case "SetPlaybackRate": {
      const clamped = Number.isFinite(command.rate)
        ? Math.max(0.5, Math.min(2, Math.round(command.rate * 20) / 20))
        : 1;
      return { ...state, playbackRate: clamped };
    }
  }
};

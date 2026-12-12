import type { TrackId } from "@grace/contracts";

export interface PlaybackState {
  readonly queue: readonly TrackId[];
  readonly currentIndex: number;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly status: "idle" | "playing" | "paused" | "buffering";
}

export type PlaybackCommand =
  | { readonly _tag: "Load"; readonly trackId: TrackId }
  | { readonly _tag: "Play" }
  | { readonly _tag: "Pause" }
  | { readonly _tag: "Seek"; readonly positionMs: number }
  | { readonly _tag: "Next" }
  | { readonly _tag: "Previous" };

export const createPlaybackState = (queue: readonly TrackId[] = []): PlaybackState => ({
  queue,
  currentIndex: queue.length > 0 ? 0 : -1,
  positionMs: 0,
  durationMs: 0,
  status: "idle",
});

const clampPosition = (positionMs: number, durationMs: number) =>
  Math.max(0, Math.min(positionMs, durationMs > 0 ? durationMs : positionMs));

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
    case "Play":
      return state.currentIndex >= 0 ? { ...state, status: "playing" } : state;
    case "Pause":
      return state.status === "playing" || state.status === "buffering"
        ? { ...state, status: "paused" }
        : state;
    case "Seek":
      return { ...state, positionMs: clampPosition(command.positionMs, state.durationMs) };
    case "Next": {
      const nextIndex = Math.min(state.currentIndex + 1, state.queue.length - 1);
      return nextIndex === state.currentIndex
        ? state
        : { ...state, currentIndex: nextIndex, positionMs: 0, durationMs: 0, status: "buffering" };
    }
    case "Previous": {
      if (state.positionMs > 3_000) return { ...state, positionMs: 0 };
      const previousIndex = Math.max(state.currentIndex - 1, 0);
      return previousIndex === state.currentIndex
        ? { ...state, positionMs: 0 }
        : {
            ...state,
            currentIndex: previousIndex,
            positionMs: 0,
            durationMs: 0,
            status: "buffering",
          };
    }
  }
};

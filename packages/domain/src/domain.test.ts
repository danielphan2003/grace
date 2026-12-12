import { describe, expect, it } from "@effect/vitest";
import { SyncCursor, TrackId } from "@grace/contracts";

import {
  acknowledgeOperation,
  appendPendingOperation,
  applyEvents,
  createPlaybackState,
  reducePlayback,
  type SyncCheckpoint,
} from "./index.ts";

const first = TrackId.make("track:first");
const second = TrackId.make("track:second");

describe("playback domain", () => {
  it("keeps transport transitions deterministic", () => {
    const initial = createPlaybackState([first, second]);
    const playing = reducePlayback(initial, { _tag: "Play" });
    const next = reducePlayback(playing, { _tag: "Next" });

    expect(playing.status).toBe("playing");
    expect(next.currentIndex).toBe(1);
    expect(next.status).toBe("buffering");
  });

  it("restarts the current track before moving backward", () => {
    const state = {
      ...createPlaybackState([first, second]),
      currentIndex: 1,
      positionMs: 4_000,
    };

    expect(reducePlayback(state, { _tag: "Previous" }).positionMs).toBe(0);
    expect(reducePlayback({ ...state, positionMs: 1_000 }, { _tag: "Previous" }).currentIndex).toBe(
      0,
    );
  });
});

describe("sync domain", () => {
  it("tracks pending operations and advances by event cursor", () => {
    const checkpoint: SyncCheckpoint = { cursor: SyncCursor.make(4), pendingOperations: [] };
    const pending = appendPendingOperation(checkpoint, "op-1");
    const advanced = applyEvents(pending, [
      { _tag: "TrackUpserted", cursor: SyncCursor.make(7), trackId: first },
    ]);

    expect(advanced.cursor).toBe(7);
    expect(acknowledgeOperation(advanced, "op-1").pendingOperations).toEqual([]);
  });
});

import { type LyricsDocument, SyncCursor, TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  WEB_DECODED_PCM_CAP_DESKTOP_BYTES,
  WEB_DECODED_PCM_CAP_MOBILE_BYTES,
  WEB_TRANSIENT_CACHE_DEFAULT_BYTES,
} from "./battery.ts";
import {
  acknowledgeOperation,
  appendPendingOperation,
  applyEvents,
  computeNextClockWakeupMs,
  createPlaybackState,
  reducePlayback,
  shouldKeepLiveConnection,
  type SyncCheckpoint,
} from "./index.ts";

const t1 = TrackId.make("track-1");
const t2 = TrackId.make("track-2");
const t3 = TrackId.make("track-3");

const SAMPLE_LYRICS: LyricsDocument = {
  trackId: t1,
  format: "ttml",
  lines: [
    {
      startMs: 1_000,
      endMs: 2_200,
      text: "quiet morning",
      voice: "lead",
      words: [
        { startMs: 1_000, endMs: 1_400, text: "quiet" },
        { startMs: 1_450, endMs: 2_200, text: "morning" },
      ],
    },
    {
      startMs: 5_000,
      endMs: 6_000,
      text: "clear skies",
      voice: "lead",
      words: [],
    },
  ],
};

describe("@grace/domain playback state machine", () => {
  it("handles play, pause, seek, repeat, and previous restart thresholds", () => {
    let state = createPlaybackState([t1, t2, t3]);
    state = reducePlayback(state, { _tag: "Play" });
    expect(state.status).toBe("playing");

    state = reducePlayback(state, { _tag: "Next" });
    expect(state.currentIndex).toBe(1);
    expect(state.status).toBe("buffering");

    state = reducePlayback(state, { _tag: "Seek", positionMs: 4_500 });
    expect(state.positionMs).toBe(4_500);

    // Above 3s threshold restarts the current track.
    state = reducePlayback(state, { _tag: "Previous" });
    expect(state.currentIndex).toBe(1);
    expect(state.positionMs).toBe(0);

    // At 0ms steps back to the previous track.
    state = reducePlayback(state, { _tag: "Previous" });
    expect(state.currentIndex).toBe(0);

    // Repeat all wraps at queue boundaries.
    state = reducePlayback(state, { _tag: "CycleRepeatMode" });
    expect(state.repeatMode).toBe("all");
    state = reducePlayback(state, { _tag: "Previous" });
    expect(state.currentIndex).toBe(2);
    state = reducePlayback(state, { _tag: "Next" });
    expect(state.currentIndex).toBe(0);

    // Repeat one keeps current index and restarts.
    state = reducePlayback(state, { _tag: "CycleRepeatMode" });
    expect(state.repeatMode).toBe("one");
    state = reducePlayback(state, { _tag: "Next" });
    expect(state.currentIndex).toBe(0);
    expect(state.positionMs).toBe(0);
  });

  it("supports queue editing and reversible deterministic shuffle", () => {
    let state = createPlaybackState([t1, t2]);
    state = reducePlayback(state, { _tag: "InsertNext", trackId: t3 });
    expect(state.queue).toEqual([t1, t3, t2]);

    state = reducePlayback(state, { _tag: "MoveQueueItem", fromIndex: 2, toIndex: 1 });
    expect(state.queue).toEqual([t1, t2, t3]);

    state = reducePlayback(state, { _tag: "ToggleShuffle", seed: 42 });
    expect(state.shuffle).toBe(true);
    expect(state.queue[0]).toBe(t1);
    expect(state.currentIndex).toBe(0);

    state = reducePlayback(state, { _tag: "ToggleShuffle", seed: 42 });
    expect(state.shuffle).toBe(false);
    expect(state.queue).toEqual([t1, t2, t3]);
    expect(state.currentIndex).toBe(0);

    state = reducePlayback(state, { _tag: "RemoveQueueItem", index: 1 });
    expect(state.queue).toEqual([t1, t3]);
  });
});

describe("@grace/domain sync checkpoint", () => {
  it("tracks pending mutation IDs and advances cursor monotonically", () => {
    let checkpoint: SyncCheckpoint = {
      cursor: SyncCursor.make(2),
      pendingOperations: [],
    };
    checkpoint = appendPendingOperation(checkpoint, "op-1");
    checkpoint = appendPendingOperation(checkpoint, "op-1");
    expect(checkpoint.pendingOperations).toEqual(["op-1"]);

    checkpoint = applyEvents(checkpoint, [
      { _tag: "TrackUpserted", cursor: SyncCursor.make(1), trackId: t1 },
      { _tag: "FavoriteChanged", cursor: SyncCursor.make(5), trackId: t2, favorite: true },
    ]);
    expect(checkpoint.cursor).toBe(5);

    checkpoint = acknowledgeOperation(checkpoint, "op-1");
    expect(checkpoint.pendingOperations).toEqual([]);
  });
});

describe("@grace/domain battery clock & live connection policy", () => {
  it("schedules zero wakeups when paused, backgrounded, or idle", () => {
    expect(
      computeNextClockWakeupMs({
        isPlaying: false,
        appVisible: true,
        demand: "lyrics",
        positionMs: 1_100,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: SAMPLE_LYRICS,
      }),
    ).toBeNull();

    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: false,
        demand: "lyrics",
        positionMs: 1_100,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: SAMPLE_LYRICS,
      }),
    ).toBeNull();

    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "none",
        positionMs: 1_100,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: SAMPLE_LYRICS,
      }),
    ).toBeNull();
  });

  it("quantizes mini-player to 0.5Hz, timeline to 1Hz, and lyrics to next cue boundary", () => {
    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "mini",
        positionMs: 12_340,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: SAMPLE_LYRICS,
      }),
    ).toBe(2_000);

    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "timeline",
        positionMs: 12_300,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: SAMPLE_LYRICS,
      }),
    ).toBe(700);

    // At 1100ms, next word boundary is 1400ms (300ms away at 1x, 150ms away at 2x).
    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "lyrics",
        positionMs: 1_100,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: SAMPLE_LYRICS,
      }),
    ).toBe(300);

    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "lyrics",
        positionMs: 1_100,
        playbackRate: 2,
        lyricsOffsetMs: 0,
        lyrics: SAMPLE_LYRICS,
      }),
    ).toBe(150);

    // Between distant lines (2400ms -> 5000ms), caps sleep at 1000ms.
    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "lyrics",
        positionMs: 2_400,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: SAMPLE_LYRICS,
      }),
    ).toBe(1_000);

    // Near-cue wakeup floor is clamped at 100ms to avoid >10Hz timer wakeups.
    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "lyrics",
        positionMs: 1_380,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: SAMPLE_LYRICS,
      }),
    ).toBe(100);

    // lyrics-line skips word/part boundaries (1_400, 1_450) and sleeps toward line end (2_200, clamped to 1_000).
    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "lyrics-line",
        positionMs: 1_100,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: SAMPLE_LYRICS,
      }),
    ).toBe(1_000);
    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "lyrics-line",
        positionMs: 1_600,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: SAMPLE_LYRICS,
      }),
    ).toBe(600);

    // Absent, empty, or plain unsynced lyrics never schedule karaoke wakeups.
    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "lyrics",
        positionMs: 1_100,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: null,
      }),
    ).toBeNull();
    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "lyrics",
        positionMs: 1_100,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: { ...SAMPLE_LYRICS, lines: [] },
      }),
    ).toBeNull();
    expect(
      computeNextClockWakeupMs({
        isPlaying: true,
        appVisible: true,
        demand: "lyrics",
        positionMs: 1_100,
        playbackRate: 1,
        lyricsOffsetMs: 0,
        lyrics: {
          ...SAMPLE_LYRICS,
          format: "plain",
          lines: [
            {
              startMs: 0,
              endMs: 0,
              text: "Unsynced line",
              voice: "lead",
              words: [],
            },
          ],
        },
      }),
    ).toBeNull();
  });

  it("exports device-class-aware decoded PCM ceilings and transient cache default", () => {
    expect(WEB_DECODED_PCM_CAP_MOBILE_BYTES).toBe(48 * 1024 * 1024);
    expect(WEB_DECODED_PCM_CAP_DESKTOP_BYTES).toBe(160 * 1024 * 1024);
    expect(WEB_TRANSIENT_CACHE_DEFAULT_BYTES).toBe(64 * 1024 * 1024);
  });

  it("closes live WebSocket when app is hidden or unauthenticated", () => {
    expect(shouldKeepLiveConnection({ appVisible: true, authenticated: true })).toBe(true);
    expect(shouldKeepLiveConnection({ appVisible: false, authenticated: true })).toBe(false);
    expect(shouldKeepLiveConnection({ appVisible: true, authenticated: false })).toBe(false);
  });
});

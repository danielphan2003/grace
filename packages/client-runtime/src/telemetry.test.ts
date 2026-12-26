import { describe, expect, it, vi } from "vite-plus/test";
import { PlaybackTelemetryEngine, STORAGE_PLAYBACK_TELEMETRY } from "./telemetry.ts";
import { makeStorage, makeTrack } from "./test-utils.ts";

describe("PlaybackTelemetryEngine persistence", () => {
  it("coalesces event writes and flushes all events on reload", () => {
    vi.useFakeTimers();
    try {
      const storage = makeStorage();
      const engine = new PlaybackTelemetryEngine({
        storage,
        platform: "mobile",
      });
      const track = makeTrack("trk_telemetry_1");
      for (let i = 0; i < 50; i += 1) {
        const base = 1_700_000_000_000 + i * 300_000;
        engine.beginTrack({
          track,
          trigger: "manual_pick",
          queueLength: 1,
          queueIndex: 0,
          nowMs: base,
        });
        engine.finishTrack({
          outcome: "completed",
          endedPositionMs: track.durationMs,
          nowMs: base + track.durationMs,
        });
      }
      expect(engine.getEvents()).toHaveLength(50);
      expect(storage.data.has(STORAGE_PLAYBACK_TELEMETRY)).toBe(false);

      engine.flush();
      const raw = storage.getItem(STORAGE_PLAYBACK_TELEMETRY);
      expect(raw).toBeTruthy();
      expect(JSON.parse(raw ?? "[]")).toHaveLength(50);

      const reloaded = new PlaybackTelemetryEngine({
        storage,
        platform: "mobile",
      });
      expect(reloaded.getEvents()).toHaveLength(50);
      reloaded.resetLocalData();
      expect(storage.getItem(STORAGE_PLAYBACK_TELEMETRY)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a pending idle timer on resetLocalData without resurrecting events", async () => {
    vi.useFakeTimers();
    try {
      const storage = makeStorage();
      const engine = new PlaybackTelemetryEngine({
        storage,
        platform: "mobile",
      });
      const track = makeTrack("trk_telemetry_reset");
      engine.beginTrack({
        track,
        trigger: "manual_pick",
        queueLength: 1,
        queueIndex: 0,
        nowMs: 1_700_000_000_000,
      });
      engine.finishTrack({
        outcome: "completed",
        endedPositionMs: track.durationMs,
        nowMs: 1_700_000_200_000,
      });
      expect(engine.getEvents()).toHaveLength(1);
      expect(storage.getItem(STORAGE_PLAYBACK_TELEMETRY)).toBeNull();
      engine.resetLocalData();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(storage.getItem(STORAGE_PLAYBACK_TELEMETRY)).toBeNull();
      expect(engine.getEvents()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes pending events when the idle timer elapses", async () => {
    vi.useFakeTimers();
    try {
      const storage = makeStorage();
      const engine = new PlaybackTelemetryEngine({
        storage,
        platform: "web",
      });
      const track = makeTrack("trk_telemetry_2");
      engine.beginTrack({
        track,
        trigger: "manual_pick",
        queueLength: 1,
        queueIndex: 0,
        nowMs: 1_700_000_000_000,
      });
      engine.finishTrack({
        outcome: "completed",
        endedPositionMs: track.durationMs,
        nowMs: 1_700_000_200_000,
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(storage.getItem(STORAGE_PLAYBACK_TELEMETRY)).toContain("trk_telemetry_2");
      engine.resetLocalData();
    } finally {
      vi.useRealTimers();
    }
  });
});

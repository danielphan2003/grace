import { describe, expect, it, vi } from "vite-plus/test";
import type { GraceAudioTrackRef } from "@grace/client-runtime";
import { OpfsAudioCache } from "./OpfsCache.ts";
import { createWebAudioHost } from "./WebAudioHost.ts";

const makeRef = (id: string, isFavorite = false): GraceAudioTrackRef => ({
  id,
  title: `Track ${id}`,
  artist: "Artist",
  album: "Album",
  durationMs: 120_000,
  streamUrl: `https://example.test/api/tracks/${id}/stream`,
  coverUrl: null,
  authHeader: "Bearer tok",
  replayGainDb: -2,
  replayGainPeak: 0.9,
  isFavorite,
});

describe("WebAudioHost", () => {
  it("tracks queue state, updates favorites, handles seek/repeat/clearAuth, and emits snapshots", () => {
    const cache = new OpfsAudioCache(1024 * 1024);
    const host = createWebAudioHost({ cache });
    const snapshots: Array<{ activeTrackId: string | null; currentIndex: number }> = [];
    const unsub = host.subscribe((snap) => {
      snapshots.push({ activeTrackId: snap.activeTrackId, currentIndex: snap.currentIndex });
    });

    host.setQueue([makeRef("t1"), makeRef("t2")], 0, 5_000, false);
    expect(host.getSnapshot().activeTrackId).toBe("t1");
    expect(host.getSnapshot().currentIndex).toBe(0);
    expect(host.getLiveQueue?.().length).toBe(2);

    host.updateTrackFavorite?.("t2", true);
    expect(host.getLiveQueue?.()[1]?.isFavorite).toBe(true);

    host.updateUpcomingQueue?.([makeRef("t1"), makeRef("t3"), makeRef("t4")], 0);
    expect(host.getLiveQueue?.().map((t) => t.id)).toEqual(["t1", "t3", "t4"]);

    host.seekToIndex?.(2, 0, false);
    expect(host.getSnapshot().activeTrackId).toBe("t4");
    expect(host.getSnapshot().currentIndex).toBe(2);

    host.setReplayGainMode("album");
    expect(host.getEngineSnapshot().replayGainMode).toBe("album");

    host.setVolume(0.5);
    expect(host.getEngineSnapshot().volume).toBe(0.5);

    host.setPlaybackRate(1.25);
    expect(host.getEngineSnapshot().playbackRate).toBe(1.25);

    host.clearAuth?.();
    expect(host.getSnapshot().activeTrackId).toBeNull();
    expect(host.getLiveQueue?.()).toEqual([]);

    unsub();
    expect(snapshots.length).toBeGreaterThan(0);
  });

  it("dispatches MediaSession next/previous to remote command subscribers", () => {
    const handlers = new Map<string, () => void>();
    vi.stubGlobal("navigator", {
      mediaSession: {
        metadata: null,
        playbackState: "none",
        setActionHandler: (action: string, cb: () => void) => {
          handlers.set(action, cb);
        },
      },
    });

    const host = createWebAudioHost({ cache: new OpfsAudioCache(1024 * 1024) });
    const received: Array<string> = [];
    const unsub = host.subscribeRemoteCommand?.((cmd) => received.push(cmd));

    handlers.get("nexttrack")?.();
    handlers.get("previoustrack")?.();
    expect(received).toEqual(["next", "previous"]);

    unsub?.();
    vi.unstubAllGlobals();
  });
  it("discards cached bytes for a track before replacing its source", async () => {
    const cache = new OpfsAudioCache(1024 * 1024);
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    await cache.write("source-test", bytes);
    expect(await cache.read("source-test" as import("@grace/contracts").TrackId)).toEqual(bytes);
    const host = createWebAudioHost({ cache });
    await host.invalidateTrackCache?.("source-test");
    expect(await cache.read("source-test" as import("@grace/contracts").TrackId)).toBeNull();
    cache.dispose();
  });
});

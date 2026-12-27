import type { GraceAudioTrackRef } from "@grace/client-runtime";
import { describe, expect, it } from "vite-plus/test";

import { createNativeOfflineHost, type NativeOfflinePlatform } from "./offlineHost.ts";

function makePlatform(initialPinned: Array<string>) {
  const pinned = new Set(initialPinned);
  let getLocalAudioUriCalls = 0;
  let listPinnedCalls = 0;
  const platform: NativeOfflinePlatform = {
    getLocalAudioUri: (trackId) => {
      getLocalAudioUriCalls += 1;
      return pinned.has(trackId) ? `file:///offline/${trackId}.audio` : undefined;
    },
    pinTrack: async (trackId) => {
      pinned.add(trackId);
      return `file:///offline/${trackId}.audio`;
    },
    unpinTrack: async (trackId) => {
      pinned.delete(trackId);
    },
    clearOfflineFiles: async () => {
      pinned.clear();
    },
    getLocalCoverUri: (trackId) =>
      pinned.has(trackId) ? `file:///covers/${trackId}.cover` : undefined,
    pinCover: async (trackId) => `file:///covers/${trackId}.cover`,
    getLocalLyrics: (trackId) => (pinned.has(trackId) ? "[]" : undefined),
    saveLocalLyrics: () => {},
    listPinnedTrackIds: () => {
      listPinnedCalls += 1;
      return [...pinned];
    },
  };
  return {
    platform,
    pinned,
    getGetLocalAudioUriCalls: () => getLocalAudioUriCalls,
    getListPinnedCalls: () => listPinnedCalls,
  };
}

function makeTrack(id: string): GraceAudioTrackRef {
  return {
    id,
    title: id,
    artist: "Artist",
    album: "Album",
    durationMs: 180_000,
    streamUrl: `https://grace.test/stream/${id}`,
    coverUrl: null,
    authHeader: "Bearer token",
    replayGainDb: null,
    replayGainPeak: null,
    isFavorite: false,
  };
}

describe("native offline host pinned-set gating", () => {
  it("skips synchronous JNI getLocalAudioUri calls for non-pinned queue tracks", () => {
    const mock = makePlatform(["trk_pinned"]);
    const host = createNativeOfflineHost(mock.platform);
    for (let i = 0; i < 50_000; i += 1) {
      expect(host.getLocalAudioUri(`trk_${i}`)).toBeNull();
      expect(host.isTrackPinned(`trk_${i}`)).toBe(false);
    }
    expect(mock.getGetLocalAudioUriCalls()).toBe(0);
    expect(mock.getListPinnedCalls()).toBe(1);

    expect(host.getLocalAudioUri("trk_pinned")).toBe("file:///offline/trk_pinned.audio");
    expect(mock.getGetLocalAudioUriCalls()).toBe(1);
    expect(host.isTrackPinned("trk_pinned")).toBe(true);
  });

  it("tracks pin, unpin, clear, and list refreshes in the in-memory set", async () => {
    const mock = makePlatform([]);
    const host = createNativeOfflineHost(mock.platform);
    expect(host.getLocalAudioUri("trk_new")).toBeNull();

    await host.pinTrack(makeTrack("trk_new"));
    expect(host.isTrackPinned("trk_new")).toBe(true);
    expect(host.getLocalAudioUri("trk_new")).toBe("file:///offline/trk_new.audio");
    expect(mock.getGetLocalAudioUriCalls()).toBe(1);

    await host.unpinTrack("trk_new");
    expect(host.isTrackPinned("trk_new")).toBe(false);
    expect(host.getLocalAudioUri("trk_new")).toBeNull();
    expect(mock.getGetLocalAudioUriCalls()).toBe(1);

    mock.pinned.add("trk_external");
    expect(host.listPinnedTrackIds()).toEqual(["trk_external"]);
    expect(host.isTrackPinned("trk_external")).toBe(true);

    await host.clearAllPins?.();
    expect(host.isTrackPinned("trk_external")).toBe(false);
  });

  it("drops a pinned id from the cache when the native file disappeared", () => {
    const mock = makePlatform(["trk_gone"]);
    const host = createNativeOfflineHost(mock.platform);
    expect(host.isTrackPinned("trk_gone")).toBe(true);
    mock.pinned.delete("trk_gone");
    expect(host.getLocalAudioUri("trk_gone")).toBeNull();
    expect(mock.getGetLocalAudioUriCalls()).toBe(1);
    expect(host.getLocalAudioUri("trk_gone")).toBeNull();
    expect(mock.getGetLocalAudioUriCalls()).toBe(1);
  });

  it("updates the fast-path set immediately for pin -> lookup -> unpin -> lookup", async () => {
    const mock = makePlatform(["trk_existing"]);
    const host = createNativeOfflineHost(mock.platform);
    expect(host.isTrackPinned("trk_existing")).toBe(true);
    expect(mock.getListPinnedCalls()).toBe(1);

    await host.pinTrack(makeTrack("trk_new"));
    expect(mock.getListPinnedCalls()).toBe(1);
    expect(host.isTrackPinned("trk_new")).toBe(true);
    expect(host.getLocalAudioUri("trk_new")).toBe("file:///offline/trk_new.audio");
    expect(mock.getGetLocalAudioUriCalls()).toBe(1);

    await host.unpinTrack("trk_new");
    expect(mock.getListPinnedCalls()).toBe(1);
    expect(host.isTrackPinned("trk_new")).toBe(false);
    expect(host.getLocalAudioUri("trk_new")).toBeNull();
    expect(mock.getGetLocalAudioUriCalls()).toBe(1);
    expect(host.getLocalAudioUri("trk_existing")).toBe("file:///offline/trk_existing.audio");
    expect(mock.getGetLocalAudioUriCalls()).toBe(2);

    await host.clearAllPins?.();
    expect(host.isTrackPinned("trk_existing")).toBe(false);
    expect(host.getLocalAudioUri("trk_existing")).toBeNull();
    expect(mock.getGetLocalAudioUriCalls()).toBe(2);
  });

  it("never returns stale null when a track is pinned before the cache was loaded", async () => {
    const mock = makePlatform([]);
    const host = createNativeOfflineHost(mock.platform);
    await host.pinTrack(makeTrack("trk_fresh"));
    expect(mock.getListPinnedCalls()).toBe(1);
    expect(host.isTrackPinned("trk_fresh")).toBe(true);
    expect(host.getLocalAudioUri("trk_fresh")).toBe("file:///offline/trk_fresh.audio");
    expect(mock.getGetLocalAudioUriCalls()).toBe(1);

    await host.unpinTrack("trk_fresh");
    expect(host.isTrackPinned("trk_fresh")).toBe(false);
    expect(host.getLocalAudioUri("trk_fresh")).toBeNull();
    expect(mock.getGetLocalAudioUriCalls()).toBe(1);
  });

  it("drops a pinned id from the fast-path set after a local playback failure", () => {
    const mock = makePlatform(["trk_bad"]);
    const host = createNativeOfflineHost(mock.platform);
    expect(host.getLocalAudioUri("trk_bad")).toBe("file:///offline/trk_bad.audio");
    expect(mock.getGetLocalAudioUriCalls()).toBe(1);

    host.invalidateLocalAudioUri?.("trk_bad");
    expect(host.isTrackPinned("trk_bad")).toBe(false);
    expect(host.getLocalAudioUri("trk_bad")).toBeNull();
    expect(mock.getGetLocalAudioUriCalls()).toBe(1);
  });

  it("does not cache a failed pin or unpin", async () => {
    const mock = makePlatform(["trk_keep"]);
    const host = createNativeOfflineHost(mock.platform);
    expect(host.isTrackPinned("trk_keep")).toBe(true);
    const failingPlatform: NativeOfflinePlatform = {
      ...mock.platform,
      pinTrack: async () => {
        throw new Error("download failed");
      },
      unpinTrack: async () => {
        throw new Error("unpin failed");
      },
    };
    const failingHost = createNativeOfflineHost(failingPlatform);
    await expect(failingHost.pinTrack(makeTrack("trk_failed"))).rejects.toThrow("download failed");
    expect(failingHost.isTrackPinned("trk_failed")).toBe(false);
    await expect(failingHost.unpinTrack("trk_keep")).rejects.toThrow("unpin failed");
    expect(failingHost.isTrackPinned("trk_keep")).toBe(true);
  });
});

import { describe, expect, it, vi } from "vite-plus/test";
import type { GraceAudioTrackRef } from "@grace/client-runtime";
import { OpfsAudioCache } from "./OpfsCache.ts";
import { createWebOfflineHost, decodeOpfsPinUri, encodeOpfsPinUri } from "./WebOfflineHost.ts";

const makeRef = (
  id: string,
  streamUrl = `https://example.test/api/tracks/${id}/stream`,
): GraceAudioTrackRef => ({
  id,
  title: `Track ${id}`,
  artist: "Artist",
  album: "Album",
  durationMs: 180_000,
  streamUrl,
  coverUrl: null,
  authHeader: "Bearer tok",
  replayGainDb: null,
  replayGainPeak: null,
  isFavorite: false,
});

describe("WebOfflineHost", () => {
  it("round-trips OPFS pin URIs", () => {
    const uri = encodeOpfsPinUri("env1:track/123");
    expect(decodeOpfsPinUri(uri)).toBe("env1:track/123");
    expect(decodeOpfsPinUri("https://example.test/stream")).toBeNull();
  });

  it("pins, tracks, clears, and saves lyrics through GraceOfflineHost", async () => {
    const cache = new OpfsAudioCache(1024 * 1024);
    const cacheStore = new Map<string, Response>();
    vi.stubGlobal("caches", {
      open: async () => ({
        put: async (key: string, value: Response) => {
          cacheStore.set(key, value);
        },
        match: async (key: string) => cacheStore.get(key) ?? undefined,
        delete: async (key: string) => cacheStore.delete(key),
        keys: async () => Array.from(cacheStore.keys()).map((url) => ({ url })),
      }),
    });

    const onChange = vi.fn();
    const host = createWebOfflineHost({
      cache,
      onChange,
      fetchFn: async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
    });

    expect(host.isTrackPinned("t1")).toBe(false);
    expect(host.getLocalAudioUri("t1")).toBeNull();

    await host.pinTrack(makeRef("t1"));
    expect(host.isTrackPinned("t1")).toBe(true);
    expect(host.getLocalAudioUri("t1")).toBe(encodeOpfsPinUri("t1"));
    expect(host.listPinnedTrackIds()).toEqual(["t1"]);

    host.saveLocalLyrics?.("t1", '{"lines":[]}');
    expect(host.getLocalLyrics?.("t1")).toBe('{"lines":[]}');

    await host.unpinTrack("t1");
    expect(host.isTrackPinned("t1")).toBe(false);
    expect(host.getLocalLyrics?.("t1")).toBeNull();

    await host.pinTrack(makeRef("t2"));
    await host.clearAllPins?.();
    expect(host.listPinnedTrackIds()).toEqual([]);
    expect(onChange).toHaveBeenCalled();

    vi.unstubAllGlobals();
  });
});

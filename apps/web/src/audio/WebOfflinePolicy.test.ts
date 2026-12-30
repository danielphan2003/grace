import { expect, it, vi } from "vite-plus/test";
import type { Track, TrackId } from "@grace/contracts";
import { WebOfflinePolicy } from "./WebOfflinePolicy.ts";
const track = (id: string): Track => ({
  id: id as TrackId,
  title: id,
  artist: "Artist",
  album: "Album",
  durationMs: 1,
  codec: "flac",
  sizeBytes: 1,
  hasLyrics: false,
  updatedAtMs: 0,
});
it("keeps manually pinned songs when changing automatic offline policy", async () => {
  const a = track("a"),
    b = track("b"),
    manual = track("manual");
  const pins = new Set<TrackId>([manual.id]);
  const data = new Map<string, string>();
  let favorites = new Set([a.id]);
  const pin = vi.fn(async (track: Track) => {
    pins.add(track.id);
  });
  const unpin = vi.fn(async (id: TrackId) => {
    pins.delete(id);
  });
  const policy = new WebOfflinePolicy(
    {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => {
        data.set(key, value);
      },
      removeItem: (key) => {
        data.delete(key);
      },
    },
    () => ({
      tracks: [a, b, manual],
      favoriteIds: favorites,
      recentTrackIds: [],
      pinnedTrackIds: pins,
    }),
    pin,
    unpin,
    () => undefined,
  );
  policy.setPolicy("favorites");
  await vi.waitFor(() => expect(policy.getSnapshot().progress.active).toBe(false));
  expect(pins).toEqual(new Set([manual.id, a.id]));
  favorites = new Set([b.id]);
  policy.reconcile();
  await vi.waitFor(() => expect(policy.getSnapshot().progress.active).toBe(false));
  expect(pins).toEqual(new Set([manual.id, b.id]));
  expect(unpin).toHaveBeenCalledWith(a.id);
});

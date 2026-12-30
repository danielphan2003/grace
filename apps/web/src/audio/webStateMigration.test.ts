import { expect, it } from "vite-plus/test";
import type { Track, TrackId } from "@grace/contracts";
import type { GraceStorageHost } from "@grace/client-runtime";
import { migrateWebState } from "./webStateMigration.ts";
it("imports cached catalog deltas and pending favorites", async () => {
  const values = new Map<string, string>([
    ["grace.pendingFavorites.v1", JSON.stringify({ a: { favorited: true, updatedAtMs: 1 } })],
  ]);
  const storage: GraceStorageHost = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
  const track: Track = {
    id: "a" as TrackId,
    title: "A",
    artist: "Artist",
    album: "Album",
    durationMs: 1000,
    codec: "flac",
    sizeBytes: 4,
    hasLyrics: false,
    updatedAtMs: 0,
  };
  const entries = new Map([
    [
      "/.grace/catalog",
      {
        fromCursor: 0,
        cursor: 1,
        hasMore: false,
        upsertedTracks: [track],
        removedTrackIds: [],
        snapshotGeneration: "one",
      },
    ],
    [
      "/.grace/catalog.delta",
      {
        version: 1,
        generation: "one",
        deltas: [
          { cursor: 2, upsertedTracks: [{ ...track, title: "Updated" }], removedTrackIds: [] },
        ],
      },
    ],
  ]);
  const cache = {
    match: async (key: string) => (entries.has(key) ? Response.json(entries.get(key)) : undefined),
  } as unknown as Cache;
  await migrateWebState(storage, [{ id: "home" }], cache);
  expect(JSON.parse(storage.getItem("grace.catalog.v1")!)[0].title).toBe("Updated");
  expect(storage.getItem("grace.cursor.v1")).toBe("2");
  expect(JSON.parse(storage.getItem("grace.pendingFavorites.v1")!)).toEqual({ a: true });
});

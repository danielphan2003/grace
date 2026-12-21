import type { MemoryId, MusicMemory, Track, TrackId, UserId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  buildTrackMenuActions,
  chunkPairs,
  filterAndSortTracks,
  filterMemories,
  groupAlbums,
} from "./libraryList.logic.ts";

function makeTrack(overrides: Omit<Partial<Track>, "id"> & { readonly id: string }): Track {
  return {
    title: "Track",
    artist: "Artist",
    album: "Album",
    durationMs: 180_000,
    sizeBytes: 4_000_000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 1_000,
    ...overrides,
    id: overrides.id as TrackId,
  };
}

describe("libraryList.logic", () => {
  const tracks = [
    makeTrack({ id: "t1", title: "Zebra", artist: "Beta", album: "First", updatedAtMs: 100 }),
    makeTrack({ id: "t2", title: "Alpha", artist: "Alpha", album: "First", updatedAtMs: 300 }),
    makeTrack({ id: "t3", title: "Middle", artist: "Gamma", album: "Second", updatedAtMs: 200 }),
  ];

  it("filters by Favorites, Offline, and query, and sorts predictably", () => {
    const favorites = new Set<string>(["t1", "t3"]);
    const pinned = new Set<string>(["t2"]);

    // Favorites Newest/Oldest follows favoriteIds recency (index 0 = most recently favorited),
    // even when t1 was scanned into the library earlier than t3.
    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: favorites,
        pinnedTrackIds: pinned,
        filter: "Favorites",
        sort: "Newest",
        query: "",
      }).map((t) => t.id),
    ).toEqual(["t1", "t3"]);

    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: favorites,
        pinnedTrackIds: pinned,
        filter: "Favorites",
        sort: "Oldest",
        query: "",
      }).map((t) => t.id),
    ).toEqual(["t3", "t1"]);

    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: favorites,
        pinnedTrackIds: pinned,
        filter: "Offline",
        sort: "Title",
        query: "",
      }).map((t) => t.id),
    ).toEqual(["t2"]);

    expect(
      filterAndSortTracks({
        tracks,
        favoriteIds: favorites,
        pinnedTrackIds: pinned,
        filter: "Songs",
        sort: "Artist",
        query: "alp",
      }).map((t) => t.id),
    ).toEqual(["t2"]);
  });

  it("groups albums and chunks pairs for 2-column grid", () => {
    const albums = groupAlbums(tracks, "", "Title");
    expect(albums).toHaveLength(3);
    expect(albums[0]?.album).toBe("First");
    const pairs = chunkPairs(albums);
    expect(pairs).toHaveLength(2);
    expect(pairs[1]?.[1]).toBeNull();
  });

  it("filters listening memories across title, artist, place, and note", () => {
    const memories: MusicMemory[] = [
      {
        id: "m1" as MemoryId,
        userId: "u1" as UserId,
        recognizedTitle: "Night Drive",
        recognizedArtist: "Chromatics",
        heardAtMs: 1_000,
        placeLabel: "Tokyo Station",
        note: "Rainy evening",
        source: "playback",
      },
    ];
    expect(filterMemories(memories, "tokyo")).toHaveLength(1);
    expect(filterMemories(memories, "rainy")).toHaveLength(1);
    expect(filterMemories(memories, "nomatch")).toHaveLength(0);
  });

  it("builds track context menu actions matching current state", () => {
    const actions = buildTrackMenuActions({
      isFavorite: true,
      isPinned: false,
      hasAlbum: true,
      hasArtist: false,
      includeQueueActions: true,
    });
    expect(actions.map((a) => a.id)).toEqual([
      "play_next",
      "add_queue",
      "favorite",
      "pin",
      "radio",
      "memory",
      "album",
    ]);
    expect(actions.find((a) => a.id === "favorite")?.title).toBe("Remove from favorites");
  });

  it("matches diacritics and accents across tracks, albums, and memories", () => {
    const accented = makeTrack({
      id: "t_fr",
      title: "L'Étoile du Café d'Orléans",
      artist: "Céline",
      album: "Nocturne Électrique",
    });
    expect(
      filterAndSortTracks({
        tracks: [...tracks, accented],
        favoriteIds: new Set(),
        pinnedTrackIds: new Set(),
        filter: "Songs",
        sort: "Newest",
        query: "etoile",
      }).map((t) => t.id),
    ).toEqual(["t_fr"]);
    expect(groupAlbums([accented], "electrique", "Title")).toHaveLength(1);
    expect(
      filterMemories(
        [
          {
            id: "m2" as MemoryId,
            userId: "u1" as UserId,
            recognizedTitle: "L'Étoile",
            recognizedArtist: "Céline",
            heardAtMs: 1_000,
            placeLabel: "Café d'Orléans",
            source: "playback",
          },
        ],
        "cafe dorleans",
      ),
    ).toHaveLength(0);
    expect(
      filterMemories(
        [
          {
            id: "m2" as MemoryId,
            userId: "u1" as UserId,
            recognizedTitle: "L'Étoile",
            recognizedArtist: "Céline",
            heardAtMs: 1_000,
            placeLabel: "Café d'Orléans",
            source: "playback",
          },
        ],
        "cafe d'orleans",
      ),
    ).toHaveLength(1);
  });
});

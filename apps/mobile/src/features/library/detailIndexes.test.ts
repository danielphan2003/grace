import type { MemoryId, MusicMemory, Track, TrackId, UserId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  albumTracksFor,
  artistTracksFor,
  getAlbumTracksIndex,
  getArtistTracksIndex,
  getMemoriesByIdIndex,
  getTracksByIdIndex,
  memoryById,
  trackById,
} from "./detailIndexes.ts";
import { filterAlbumTracks } from "./libraryList.logic.ts";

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

describe("detailIndexes", () => {
  const tracks: Track[] = [
    makeTrack({
      id: "t1",
      title: "Unicode one",
      album: "  Sÿmphony 星 ",
      artist: " Björk ",
    }),
    makeTrack({
      id: "t2",
      title: "Unicode two",
      album: "SÿMPHONY 星",
      artist: "björk",
    }),
    makeTrack({
      id: "t3",
      title: "Multi artist",
      album: "Sÿmphony 星",
      artist: "Björk & Thom",
    }),
    makeTrack({
      id: "t4",
      title: "Blank metadata",
      album: "",
      artist: "",
    }),
    makeTrack({
      id: "t5",
      title: "Whitespace metadata",
      album: "   ",
      artist: "   ",
    }),
    makeTrack({
      id: "t1",
      title: "Duplicate id",
      album: "Other",
      artist: "Björk",
    }),
    makeTrack({
      id: "t6",
      title: "Accented album",
      album: "Été",
      artist: "Björk",
    }),
  ];

  const memories: MusicMemory[] = [
    {
      id: "m1" as MemoryId,
      userId: "u1" as UserId,
      recognizedTitle: "星を聴く",
      recognizedArtist: "Björk",
      heardAtMs: 1_000,
      source: "playback",
    },
    {
      id: "m2" as MemoryId,
      userId: "u1" as UserId,
      recognizedTitle: "Été",
      recognizedArtist: "Björk & Thom",
      heardAtMs: 2_000,
      source: "listen",
    },
    {
      id: "m1" as MemoryId,
      userId: "u1" as UserId,
      recognizedTitle: "Duplicate memory id",
      recognizedArtist: "Other",
      heardAtMs: 3_000,
      source: "playback",
    },
  ];

  it("matches album linear scans across Unicode, defaults, and duplicate albums", () => {
    const queries: ReadonlyArray<readonly [string, string]> = [
      ["Sÿmphony 星", "Björk"],
      ["  Sÿmphony 星 ", " BJÖRK "],
      ["Sÿmphony 星", "Björk & Thom"],
      ["", ""],
      ["Singles", "Unknown artist"],
      ["Été", "Björk"],
      ["Other", "Björk"],
      ["Missing", "Nobody"],
    ];
    for (const [album, artist] of queries) {
      expect(albumTracksFor(tracks, album, artist).map((t) => `${t.id}:${t.title}`)).toEqual(
        filterAlbumTracks(tracks, album, artist).map((t) => `${t.id}:${t.title}`),
      );
    }
    expect(getAlbumTracksIndex(tracks)).toBe(getAlbumTracksIndex(tracks));
  });

  it("indexes split credited artists as well as the display credit", () => {
    const splitTrack = makeTrack({
      id: "t7",
      title: "Collaboration",
      artist: "tlinh, 2pillz",
      artists: ["tlinh", "2pillz"],
    });
    const rows = [...tracks, splitTrack];
    expect(artistTracksFor(rows, "tlinh").map((t) => t.id)).toContain("t7");
    expect(artistTracksFor(rows, "2pillz").map((t) => t.id)).toContain("t7");
    expect(artistTracksFor(rows, "tlinh, 2pillz").map((t) => t.id)).toContain("t7");
    expect(artistTracksFor(rows, "Tlinh").map((t) => t.id)).toContain("t7");
  });

  it("matches artist linear scans across case, whitespace, and multi-artist names", () => {
    const queries = ["Björk", " björk ", "Björk & Thom", "", "   ", "Unknown artist", "Nobody"];
    for (const artist of queries) {
      const key = artist.trim().toLowerCase();
      expect(artistTracksFor(tracks, artist).map((t) => `${t.id}:${t.title}`)).toEqual(
        tracks
          .filter((t) => t.artist.trim().toLowerCase() === key)
          .map((t) => `${t.id}:${t.title}`),
      );
    }
    expect(getArtistTracksIndex(tracks)).toBe(getArtistTracksIndex(tracks));
  });

  it("matches first-match track and memory lookups including duplicates", () => {
    for (const id of ["t1", "t2", "t3", "t4", "t5", "t6", "missing"]) {
      expect(trackById(tracks, id)).toBe(tracks.find((t) => t.id === id) ?? null);
    }
    expect(trackById(tracks, undefined)).toBeNull();
    for (const id of ["m1", "m2", "missing"]) {
      expect(memoryById(memories, id)).toBe(memories.find((m) => m.id === id) ?? null);
    }
    expect(getTracksByIdIndex(tracks)).toBe(getTracksByIdIndex(tracks));
    expect(getMemoriesByIdIndex(memories)).toBe(getMemoriesByIdIndex(memories));
  });
});

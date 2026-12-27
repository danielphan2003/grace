import type { MemoryId, MusicMemory, Track, TrackId, UserId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  albumDetailTracksFor,
  albumTracksFor,
  artistTracksFor,
  getAlbumTracksIndex,
  getArtistTracksIndex,
  getMemoriesByIdIndex,
  getTracksByIdIndex,
  memoryById,
  trackById,
  tracksByIds,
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

  it("preserves artist bucket ordering for multi-artist, duplicate-id, and blank-artist tracks", () => {
    const rows: Track[] = [
      makeTrack({
        id: "a1",
        title: "First",
        artist: "Björk",
        artists: ["BJÖRK", " Björk ", "Thom"],
      }),
      makeTrack({
        id: "a2",
        title: "Second",
        artist: "Thom",
        artists: ["Björk", "thom"],
      }),
      makeTrack({
        id: "a1",
        title: "Duplicate id second",
        artist: "Thom",
        artists: ["Björk"],
      }),
      makeTrack({
        id: "blank1",
        title: "Blank one",
        artist: "   ",
        artists: ["", "  ", "Guest"],
      }),
      makeTrack({
        id: "blank2",
        title: "Blank two",
        artist: "",
        artists: [],
      }),
    ];
    const index = getArtistTracksIndex(rows);
    expect((index.get("björk") ?? []).map((t) => `${t.id}:${t.title}`)).toEqual([
      "a1:First",
      "a2:Second",
      "a1:Duplicate id second",
    ]);
    expect((index.get("thom") ?? []).map((t) => `${t.id}:${t.title}`)).toEqual([
      "a1:First",
      "a2:Second",
      "a1:Duplicate id second",
    ]);
    expect((index.get("guest") ?? []).map((t) => `${t.id}:${t.title}`)).toEqual([
      "blank1:Blank one",
    ]);
    expect((index.get("") ?? []).map((t) => `${t.id}:${t.title}`)).toEqual([
      "blank1:Blank one",
      "blank2:Blank two",
    ]);
    for (const artist of ["Björk", "Thom", "Guest", "", "   "]) {
      const key = artist.trim().toLowerCase();
      const expected = rows.filter((t) => {
        const keys = new Set<string>([t.artist.trim().toLowerCase()]);
        for (const credit of t.artists ?? []) {
          const creditKey = credit.trim().toLowerCase();
          if (creditKey.length > 0) keys.add(creditKey);
        }
        return keys.has(key);
      });
      expect(artistTracksFor(rows, artist)).toEqual(expected);
    }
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

  it("caches lazy album and artist buckets per key with stable identity", () => {
    const albumBucket = albumTracksFor(tracks, "Sÿmphony 星", "Björk");
    expect(albumTracksFor(tracks, "  sÿMPHONY 星 ", " BJÖRK ")).toBe(albumBucket);
    expect(albumTracksFor(tracks, "Missing", "Nobody")).toBe(
      albumTracksFor(tracks, "Missing", "Nobody"),
    );
    const artistBucket = artistTracksFor(tracks, "Björk");
    expect(artistTracksFor(tracks, " björk ")).toBe(artistBucket);
    expect(artistTracksFor(tracks, "Nobody")).toBe(artistTracksFor(tracks, "Nobody"));

    for (const [key, bucket] of getAlbumTracksIndex(tracks)) {
      const separator = key.indexOf("\0");
      expect(albumTracksFor(tracks, key.slice(0, separator), key.slice(separator + 1))).toEqual(
        bucket,
      );
    }
    for (const [key, bucket] of getArtistTracksIndex(tracks)) {
      expect(artistTracksFor(tracks, key)).toEqual(bucket);
    }
  });

  it("matches individual lookups in a single pass for album detail", () => {
    const queries: ReadonlyArray<readonly [string, string, string | undefined]> = [
      ["Sÿmphony 星", "Björk", "t1"],
      ["Sÿmphony 星", "Björk", "t6"],
      ["Sÿmphony 星", "Björk", "missing"],
      ["Sÿmphony 星", "Björk", undefined],
      ["", "", "t4"],
      ["Missing", "Nobody", "t1"],
    ];
    for (const [album, artist, seedTrackId] of queries) {
      const rows = tracks.slice();
      const result = albumDetailTracksFor(rows, album, artist, seedTrackId);
      expect(result.albumTracks).toEqual(albumTracksFor(rows, album, artist));
      expect(result.artistTracks).toEqual(artistTracksFor(rows, artist));
      expect(result.seed).toBe(seedTrackId ? trackById(rows, seedTrackId) : null);
      expect(albumTracksFor(rows, album, artist)).toBe(result.albumTracks);
      expect(artistTracksFor(rows, artist)).toBe(result.artistTracks);
      if (seedTrackId) {
        expect(trackById(rows, seedTrackId)).toBe(result.seed);
      }
    }
  });

  it("batch-resolves track ids with first-match semantics", () => {
    const found = tracksByIds(tracks, ["t1", "t2", "t1", "missing", "", "t6"]);
    expect(found.size).toBe(3);
    for (const id of ["t1", "t2", "t6"]) {
      expect(found.get(id)).toBe(trackById(tracks, id));
    }
    expect(found.has("missing")).toBe(false);
    expect(found.has("")).toBe(false);
    expect(tracksByIds(tracks, [])).toEqual(new Map());
    expect(tracksByIds(tracks, ["missing"])).toEqual(new Map());
  });
});

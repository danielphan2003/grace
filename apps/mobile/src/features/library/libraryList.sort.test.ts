import type { Track, TrackId } from "@grace/contracts";
import { foldSearchText, setCollationSortKeysEnabled } from "@grace/client-runtime";
import { describe, expect, it } from "vite-plus/test";
import { filterAndSortTracks, groupAlbums } from "./libraryList.logic.ts";

const referenceCollator = new Intl.Collator(undefined, { sensitivity: "variant" });

const makeRng = (seed: number) => {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const makeTrack = (
  id: string,
  overrides: { readonly title: string; readonly artist: string; readonly album: string },
): Track => ({
  id: id as TrackId,
  title: overrides.title,
  artist: overrides.artist,
  album: overrides.album,
  durationMs: 180_000,
  sizeBytes: 4_000_000,
  codec: "flac",
  hasLyrics: false,
  updatedAtMs: 1_000,
});

const TOKENS = [
  "a",
  "A",
  "b",
  "B",
  "z",
  "Z",
  "0",
  "9",
  " ",
  "-",
  "_",
  "!",
  "~",
  "é",
  "É",
  "Å",
  "Œ",
  "東京",
  "😀",
] as const;

const randomText = (random: () => number, maxTokens: number): string => {
  const count = 1 + Math.floor(random() * maxTokens);
  let text = "";
  for (let i = 0; i < count; i += 1) {
    text += TOKENS[Math.floor(random() * TOKENS.length)]!;
  }
  return text;
};

describe("mobile library collation sorting", () => {
  it("matches Intl.Collator for Title and Artist track sorts with mixed Unicode titles", () => {
    const random = makeRng(0x30f7c011);
    const tracks = Array.from({ length: 320 }, (_, index) =>
      makeTrack(`t_${index}`, {
        title: randomText(random, 5),
        artist: randomText(random, 3),
        album: randomText(random, 3),
      }),
    );
    const common = {
      tracks,
      favoriteIds: new Set<string>(),
      pinnedTrackIds: new Set<string>(),
      filter: "Songs" as const,
      query: "",
    };

    const titleSorted = filterAndSortTracks({ ...common, sort: "Title" });
    const referenceTitleSorted = [...tracks].sort((a, b) =>
      referenceCollator.compare(a.title, b.title),
    );
    expect(titleSorted.map((track) => track.id)).toEqual(
      referenceTitleSorted.map((track) => track.id),
    );

    const artistSorted = filterAndSortTracks({ ...common, sort: "Artist" });
    const referenceArtistSorted = [...tracks].sort((a, b) => {
      const byArtist = referenceCollator.compare(a.artist, b.artist);
      return byArtist !== 0 ? byArtist : referenceCollator.compare(a.title, b.title);
    });
    expect(artistSorted.map((track) => track.id)).toEqual(
      referenceArtistSorted.map((track) => track.id),
    );
  });

  it("matches Intl.Collator for album group sorting by Title and Artist", () => {
    const random = makeRng(0x0a1b0c1d);
    const tracks = Array.from({ length: 180 }, (_, index) =>
      makeTrack(`album_t_${index}`, {
        title: `Song ${index}`,
        artist: randomText(random, 3),
        album: randomText(random, 4),
      }),
    );

    const byTitle = groupAlbums(tracks, "", "Title");
    const referenceTitle = [...byTitle].sort((a, b) => referenceCollator.compare(a.album, b.album));
    expect(byTitle.map((album) => album.key)).toEqual(referenceTitle.map((album) => album.key));

    const byArtist = groupAlbums(tracks, "", "Artist");
    const referenceArtist = [...byArtist].sort((a, b) =>
      referenceCollator.compare(a.artist, b.artist),
    );
    expect(byArtist.map((album) => album.key)).toEqual(referenceArtist.map((album) => album.key));
  });

  it("matches Intl.Collator for large tricky ASCII track, album, search, and fallback sorts", () => {
    const random = makeRng(0x172c0de5);
    const asciiTokens = [
      " ",
      "  ",
      "-",
      "--",
      "_",
      ".",
      ",",
      "'",
      '"',
      "(",
      ")",
      "!",
      "?",
      "~",
      "#",
      "+",
      "=",
      "/",
      "\\",
      "0",
      "1",
      "9",
      "00",
      "a",
      "A",
      "b",
      "B",
      "z",
      "Z",
      "aa",
      "aA",
      "Aa",
      "ab",
      "a-b",
      "a b",
    ] as const;
    const randomAscii = (maxTokens: number): string => {
      const count = Math.floor(random() * (maxTokens + 1));
      let text = "";
      for (let i = 0; i < count; i += 1) {
        text += asciiTokens[Math.floor(random() * asciiTokens.length)]!;
      }
      return text;
    };
    const tracks: Array<Track> = [
      makeTrack("edge_1", { title: " a-b ", artist: "A", album: "B" }),
      makeTrack("edge_2", { title: "A_b", artist: "a", album: "b" }),
      makeTrack("edge_3", { title: "A".repeat(513), artist: "Z", album: "!" }),
      makeTrack("edge_4", { title: "a  b", artist: "Z", album: "?" }),
      makeTrack("edge_5", { title: "a-b", artist: "Z", album: "0" }),
      makeTrack("edge_6", { title: "aA", artist: "Z", album: "A0" }),
      makeTrack("edge_7", { title: "Aa", artist: "Z", album: "a0" }),
    ];
    for (let i = 0; i < 320; i += 1) {
      tracks.push(
        makeTrack(`tricky_${i}`, {
          title: randomAscii(6),
          artist: randomAscii(3),
          album: randomAscii(3),
        }),
      );
    }
    const common = {
      tracks,
      favoriteIds: new Set<string>(),
      pinnedTrackIds: new Set<string>(),
      filter: "Songs" as const,
      query: "",
    };

    const titleSorted = filterAndSortTracks({ ...common, sort: "Title" });
    const referenceTitleSorted = [...tracks].sort((a, b) =>
      referenceCollator.compare(a.title, b.title),
    );
    expect(titleSorted.map((track) => track.id)).toEqual(
      referenceTitleSorted.map((track) => track.id),
    );

    const artistSorted = filterAndSortTracks({ ...common, sort: "Artist" });
    const referenceArtistSorted = [...tracks].sort((a, b) => {
      const byArtist = referenceCollator.compare(a.artist, b.artist);
      return byArtist !== 0 ? byArtist : referenceCollator.compare(a.title, b.title);
    });
    expect(artistSorted.map((track) => track.id)).toEqual(
      referenceArtistSorted.map((track) => track.id),
    );

    const query = "a";
    const foldedQuery = foldSearchText(query);
    const expectedSearchIds = referenceTitleSorted
      .filter(
        (track) =>
          foldSearchText(track.title).includes(foldedQuery) ||
          foldSearchText(track.artist).includes(foldedQuery) ||
          foldSearchText(track.album).includes(foldedQuery),
      )
      .map((track) => track.id);
    const alreadySortedSearch = filterAndSortTracks({
      ...common,
      tracks: referenceTitleSorted,
      sort: "Title",
      query,
      alreadySortedByTitle: true,
    });
    expect(alreadySortedSearch.map((track) => track.id)).toEqual(expectedSearchIds);

    const byTitle = groupAlbums(tracks, "", "Title");
    const referenceByTitle = [...byTitle].sort((a, b) =>
      referenceCollator.compare(a.album, b.album),
    );
    expect(byTitle.map((album) => album.key)).toEqual(referenceByTitle.map((album) => album.key));

    const byArtist = groupAlbums(tracks, "", "Artist");
    const referenceByArtist = [...byArtist].sort((a, b) =>
      referenceCollator.compare(a.artist, b.artist),
    );
    expect(byArtist.map((album) => album.key)).toEqual(referenceByArtist.map((album) => album.key));

    try {
      setCollationSortKeysEnabled(false);
      const fallbackTitle = filterAndSortTracks({ ...common, sort: "Title" });
      expect(fallbackTitle.map((track) => track.id)).toEqual(
        referenceTitleSorted.map((track) => track.id),
      );
      const fallbackArtist = filterAndSortTracks({ ...common, sort: "Artist" });
      expect(fallbackArtist.map((track) => track.id)).toEqual(
        referenceArtistSorted.map((track) => track.id),
      );
      const fallbackAlbums = groupAlbums([...tracks], "", "Title");
      expect(fallbackAlbums.map((album) => album.key)).toEqual(
        referenceByTitle.map((album) => album.key),
      );
    } finally {
      setCollationSortKeysEnabled(true);
    }
  });
});

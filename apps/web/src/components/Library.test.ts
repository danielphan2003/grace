import { describe, expect, it } from "vite-plus/test";
import { filterTracksByEnvironment, foldSearchText } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import type { GracePlayerState } from "../audio/GracePlayerStore.ts";
import {
  formatTrackArtist,
  libraryRows,
  trackArtists,
  type Props,
  type Sort,
  type Filter,
} from "./Library.tsx";

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const albumKey = (track: Track) => track.artist + "\0" + track.album;
const tie = (a: Track, b: Track) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
const newest = (a: Track, b: Track) => b.updatedAtMs - a.updatedAtMs || tie(a, b);
const favoriteRankDiff = (order: ReadonlyMap<TrackId, number>, a: Track, b: Track) =>
  (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER);

function referenceLibraryRows(
  { state, tab, sort, group, query, lyricMatches }: Props,
  searching: boolean,
): Track[] {
  const {
    tracks,
    favoriteIds,
    pinned,
    recentTrackIds,
    searchIndex,
    environmentFilter,
    trackEnvironments,
  } = state;
  const envTracks = group
    ? tracks
    : filterTracksByEnvironment(tracks, trackEnvironments, environmentFilter);
  if (group?.kind === "album") {
    const key = albumKey(group.track);
    return tracks
      .filter((t) => albumKey(t) === key)
      .sort(
        (a, b) =>
          (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
          (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
          tie(a, b),
      );
  }
  if (searching && !query.trim()) {
    const byId = new Map(envTracks.map((t) => [t.id, t]));
    return recentTrackIds.map((id) => byId.get(id)).filter((t) => t !== undefined);
  }
  const albums = !searching && !group && tab === "Albums";
  let rows: Track[];
  if (group) {
    const targetArtist = (
      group.artist ??
      trackArtists(group.track)[0] ??
      group.track.artist
    ).toLowerCase();
    rows = tracks.filter((t) =>
      trackArtists(t).some((artist) => artist.toLowerCase() === targetArtist),
    );
  } else if (searching) {
    const terms = query.trim().normalize("NFC").toLowerCase().split(/\s+/u);
    rows = envTracks.filter((t) => {
      const text = [t.title, t.album, formatTrackArtist(t), ...trackArtists(t)]
        .join(" ")
        .normalize("NFC")
        .toLowerCase();
      const folded = searchIndex.get(t.id) || foldSearchText(text);
      return terms.every((term) => (foldSearchText(term) === term ? folded : text).includes(term));
    });
    const seen = new Set(rows.map((t) => t.id));
    const byId = new Map(envTracks.map((t) => [t.id, t]));
    for (const match of lyricMatches ?? []) {
      const track = byId.get(match.id) ?? match;
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      rows.push(track);
    }
  } else if (albums) {
    const byAlbum = new Map<string, Track>();
    for (const track of envTracks) {
      const key = albumKey(track);
      const existing = byAlbum.get(key);
      if (!existing || newest(track, existing) < 0) byAlbum.set(key, track);
    }
    rows = [...byAlbum.values()];
  } else if (tab === "Songs") rows = [...envTracks];
  else if (tab === "Memories") rows = [];
  else if (tab === "Offline") {
    rows = envTracks.filter((t) => pinned.has(t.id) || state.pinning.has(t.id));
  } else rows = envTracks.filter((t) => favoriteIds.has(t.id));
  const isFavoritesTab = !searching && !group && tab === "Favorites";
  const favoriteOrder = isFavoritesTab
    ? new Map([...favoriteIds].map((id, idx) => [id, idx]))
    : null;
  const title = albums ? "album" : "title";
  return rows.sort((a, b) => {
    if (sort === "Newest") {
      if (favoriteOrder) {
        const diff = favoriteRankDiff(favoriteOrder, a, b);
        if (diff !== 0) return diff;
      }
      return newest(a, b);
    }
    if (sort === "Oldest") {
      if (favoriteOrder) {
        const diff = favoriteRankDiff(favoriteOrder, a, b);
        if (diff !== 0) return -diff;
      }
      return a.updatedAtMs - b.updatedAtMs || tie(a, b);
    }
    const artist = sort === "Artist" ? collator.compare(a.artist, b.artist) : 0;
    return artist || collator.compare(a[title], b[title]) || tie(a, b);
  });
}

const tid = (id: string) => id as TrackId;

interface TrackSeed {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly artists?: ReadonlyArray<string>;
  readonly discNumber?: number;
  readonly trackNumber?: number;
  readonly durationMs?: number;
  readonly updatedAtMs?: number;
}

function makeTrack(seed: TrackSeed): Track {
  return {
    id: tid(seed.id),
    title: seed.title,
    artist: seed.artist,
    album: seed.album,
    durationMs: seed.durationMs ?? 180_000,
    sizeBytes: 4_000_000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: seed.updatedAtMs ?? 1_000,
    ...(seed.artists === undefined ? {} : { artists: [...seed.artists] }),
    ...(seed.discNumber === undefined ? {} : { discNumber: seed.discNumber }),
    ...(seed.trackNumber === undefined ? {} : { trackNumber: seed.trackNumber }),
  };
}

const trackSeeds: ReadonlyArray<TrackSeed> = [
  { id: "t01", title: "Café del Mar", artist: "Élodie", album: "Sunset", updatedAtMs: 900 },
  { id: "t02", title: "Cafe Noir", artist: "Elodie", album: "Night", updatedAtMs: 900 },
  { id: "t03", title: "Đêm Đông Hà Nội", artist: "Minh", album: "Việt Nam", updatedAtMs: 500 },
  { id: "t04", title: "Dem Dong", artist: "Minh", album: "Viet Nam", updatedAtMs: 500 },
  { id: "t05", title: "Łódź & Søren", artist: "Łukasz", album: "Polar", updatedAtMs: 1200 },
  { id: "t06", title: "İstanbul Diyarbakır", artist: "Deniz", album: "Anadolu", updatedAtMs: 1100 },
  { id: "t07", title: "Große Straße", artist: "Hans", album: "Straßen", updatedAtMs: 700 },
  { id: "t08", title: "東京", artist: "Aoi", album: "夜", updatedAtMs: 800 },
  { id: "t09", title: "夜に駆ける", artist: "YOASOBI", album: "夜", updatedAtMs: 800 },
  {
    id: "t10",
    title: "Track 10",
    artist: "Alpha; Beta",
    album: "Numbers",
    trackNumber: 10,
    updatedAtMs: 300,
  },
  {
    id: "t11",
    title: "Track 2",
    artist: "Alpha; Beta",
    artists: ["Alpha", "Beta"],
    album: "Numbers",
    trackNumber: 2,
    updatedAtMs: 300,
  },
  {
    id: "t12",
    title: "Track 1",
    artist: "Alpha",
    album: "Numbers",
    discNumber: 1,
    trackNumber: 1,
    updatedAtMs: 400,
  },
  {
    id: "t13",
    title: "Don’t Look ‘Back’",
    artist: "Quotes",
    album: "Punctuation",
    updatedAtMs: 600,
  },
  {
    id: "t14",
    title: "  “Tau   Ceti”  ",
    artist: "Spaces",
    album: "Punctuation",
    updatedAtMs: 600,
  },
  {
    id: "t15",
    title: "Été",
    artist: "Céline",
    album: "Saison",
    discNumber: 2,
    trackNumber: 1,
    updatedAtMs: 200,
  },
  {
    id: "t16",
    title: "Ete",
    artist: "Celine",
    album: "Saison",
    discNumber: 1,
    trackNumber: 2,
    updatedAtMs: 200,
  },
  {
    id: "t17",
    title: "10,000 Nights",
    artist: "Numbers Band",
    album: "Counting",
    updatedAtMs: 1000,
  },
  {
    id: "t18",
    title: "2 Hearts",
    artist: "Numbers Band",
    album: "Counting",
    updatedAtMs: 1000,
  },
  { id: "t19", title: "Café", artist: "Solo", album: "Café", updatedAtMs: 1500 },
  { id: "t20", title: "cafe", artist: "solo", album: "cafe", updatedAtMs: 1500 },
  { id: "t21", title: "Cafe", artist: "Two; Three", album: "Shared", updatedAtMs: 1300 },
  { id: "t22", title: "Empty Album", artist: "Unknown", album: "No Track", updatedAtMs: 0 },
];

const sampleTracks: ReadonlyArray<Track> = trackSeeds.map(makeTrack);

const trackEnvironments = new Map<TrackId, string>([
  [tid("t01"), "env_a"],
  [tid("t02"), "env_b"],
  [tid("t03"), "env_a"],
  [tid("t04"), "env_b"],
  [tid("t05"), "env_b"],
  [tid("t08"), "env_a"],
  [tid("t10"), "env_b"],
  [tid("t19"), "env_a"],
  [tid("t20"), "env_b"],
]);

function buildSearchIndex(tracks: ReadonlyArray<Track>): Map<TrackId, string> {
  return new Map(
    tracks.map((track) => [
      track.id,
      foldSearchText(`${track.title} ${track.artist} ${track.album}`),
    ]),
  );
}

function makeState(
  overrides: Partial<GracePlayerState> = {},
  tracks: ReadonlyArray<Track> = sampleTracks,
): GracePlayerState {
  return {
    tracks,
    favoriteIds: new Set<TrackId>([tid("t01"), tid("t05"), tid("t03"), tid("t19")]),
    favoriteAddedAtMs: new Map<TrackId, number>([
      [tid("t01"), 100],
      [tid("t05"), 200],
    ]),
    pinned: new Set<TrackId>([tid("t02"), tid("t08")]),
    pinning: new Set<TrackId>([tid("t11")]),
    recentTrackIds: [tid("t03"), tid("t01"), tid("missing"), tid("t03"), tid("t20")],
    searchIndex: buildSearchIndex(tracks),
    environmentFilter: "all",
    trackEnvironments: trackEnvironments as unknown as ReadonlyMap<TrackId, never>,
    ...overrides,
  } as unknown as GracePlayerState;
}

function propsFor(state: GracePlayerState, overrides: Partial<Props> = {}): Props {
  return {
    state,
    mobile: false,
    hidden: false,
    tab: "Songs",
    sort: "Newest",
    group: null,
    search: false,
    query: "",
    lyricMatches: [],
    selection: [],
    positions: new Map(),
    input: { current: null },
    settingsButton: { current: null },
    back: () => {},
    onSearch: () => {},
    onFilter: () => {},
    onQuery: () => {},
    onAlbum: () => {},
    toggle: () => {},
    onSettings: () => {},
    onConnectServer: () => {},
    onOfflinePolicy: () => {},
    onSort: () => {},
    onSong: () => {},
    onMemory: () => {},
    ...overrides,
  };
}

function expectEquivalent(props: Props, searching: boolean): void {
  const expected = referenceLibraryRows(props, searching);
  const actual = libraryRows(props, searching);
  expect(actual).toEqual(expected);
  expect(actual.map((track) => track.id)).toEqual(expected.map((track) => track.id));
}

const allSorts: ReadonlyArray<Sort> = ["Newest", "Oldest", "Title", "Artist"];
const allTabs: ReadonlyArray<Filter> = ["Favorites", "Albums", "Songs", "Offline", "Memories"];

describe("libraryRows differential equivalence", () => {
  it("matches reference across every sort, tab, environment and favorite order", () => {
    const favoriteOrders: ReadonlyArray<ReadonlySet<TrackId>> = [
      new Set<TrackId>(),
      new Set<TrackId>([tid("t19"), tid("t05"), tid("t01")]),
      new Set<TrackId>([tid("t01"), tid("t05"), tid("t19")]),
      new Set<TrackId>(sampleTracks.map((track) => track.id)),
      new Set<TrackId>([tid("missing"), tid("t02")]),
    ];
    for (const sort of allSorts) {
      for (const tab of allTabs) {
        for (const environmentFilter of ["all", "env_a", "env_b"] as const) {
          for (const favoriteIds of favoriteOrders) {
            const state = makeState({
              favoriteIds,
              environmentFilter,
              favoriteAddedAtMs: new Map<TrackId, number>([[tid("t01"), 999]]),
            });
            expectEquivalent(propsFor(state, { sort, tab }), false);
          }
        }
      }
    }
  });

  it("matches reference for favorite toggles, timestamps, pins and environment changes", () => {
    const states: ReadonlyArray<GracePlayerState> = [
      makeState({ favoriteIds: new Set<TrackId>([tid("t03"), tid("t01")]) }),
      makeState({
        favoriteIds: new Set<TrackId>([tid("t01"), tid("t03")]),
        favoriteAddedAtMs: new Map<TrackId, number>([
          [tid("t01"), 1],
          [tid("t03"), 2],
        ]),
      }),
      makeState({
        favoriteIds: new Set<TrackId>([tid("t01"), tid("t03")]),
        favoriteAddedAtMs: new Map<TrackId, number>([
          [tid("t03"), 999],
          [tid("t01"), 5],
        ]),
      }),
      makeState({
        pinned: new Set<TrackId>([tid("t10"), tid("t12")]),
        pinning: new Set<TrackId>([tid("t15")]),
        environmentFilter: "env_b",
      }),
      makeState({
        pinned: new Set<TrackId>(),
        pinning: new Set<TrackId>(),
        environmentFilter: "env_a",
      }),
    ];
    for (const state of states) {
      for (const sort of allSorts) {
        for (const tab of allTabs) {
          expectEquivalent(propsFor(state, { sort, tab }), false);
        }
      }
    }
  });

  it("matches reference for album and artist group views", () => {
    const state = makeState();
    const albumTrack = sampleTracks.find((track) => track.id === tid("t12"))!;
    const discTrack = sampleTracks.find((track) => track.id === tid("t16"))!;
    const artistTrack = sampleTracks.find((track) => track.id === tid("t10"))!;
    const multiArtistTrack = sampleTracks.find((track) => track.id === tid("t21"))!;
    const missingAlbumTrack = makeTrack({
      id: "t99",
      title: "No Such Album",
      artist: "Nobody",
      album: "Missing",
    });
    const groups: ReadonlyArray<Props["group"]> = [
      { kind: "album", track: albumTrack },
      { kind: "album", track: discTrack },
      { kind: "album", track: missingAlbumTrack },
      { kind: "artist", track: artistTrack, artist: "Alpha" },
      { kind: "artist", track: artistTrack },
      { kind: "artist", track: multiArtistTrack, artist: "Three" },
      { kind: "artist", track: missingAlbumTrack },
    ];
    for (const group of groups) {
      for (const sort of allSorts) {
        for (const query of ["", "cafe"]) {
          expectEquivalent(propsFor(state, { group, sort, query }), false);
        }
      }
    }
  });

  it("matches reference for search queries with diacritics, CJK, numeric and multi-term text", () => {
    const queries = [
      "cafe",
      "café",
      "CAFÉ",
      "Cafe del",
      "del mar",
      "đêm",
      "Đêm Đông",
      "dem dong",
      "Hà Nội",
      "lodz",
      "Łódź",
      "soren",
      "Søren",
      "istanbul",
      "İstanbul",
      "grosse strasse",
      "Große Straße",
      "東京",
      "夜",
      "track 2",
      "track 10",
      "10,000",
      "alpha beta",
      "alpha; beta",
      "don't look",
      "Don’t Look ‘Back’",
      "tau ceti",
      "“Tau Ceti”",
      "two three",
      "two, three",
      "café cafe",
      "no such match",
      "  café   del  ",
      "ÉTÉ",
      "ete",
    ];
    for (const sort of allSorts) {
      for (const environmentFilter of ["all", "env_a", "env_b"] as const) {
        const state = makeState({ environmentFilter });
        for (const query of queries) {
          for (const tab of ["Songs", "Favorites", "Albums"] as const) {
            expectEquivalent(propsFor(state, { sort, tab, query, search: true }), true);
            expectEquivalent(propsFor(state, { sort, tab, query, search: false }), true);
          }
        }
      }
    }
  });

  it("matches reference when searchIndex entries are missing or empty", () => {
    const partialIndex = new Map<TrackId, string>();
    for (const track of sampleTracks) {
      if (track.id === tid("t01") || track.id === tid("t08")) continue;
      if (track.id === tid("t03")) {
        partialIndex.set(track.id, "");
        continue;
      }
      partialIndex.set(track.id, foldSearchText(`${track.title} ${track.artist} ${track.album}`));
    }
    const state = makeState({ searchIndex: partialIndex });
    for (const sort of allSorts) {
      for (const query of ["cafe", "café", "đêm", "dem", "東京", "café 東京", "cafe dong"]) {
        expectEquivalent(propsFor(state, { sort, query, search: true }), true);
      }
    }
  });

  it("invalidates cached search when searchIndex mutates in place with same tracks, map, and size", () => {
    const tracks = [
      makeTrack({
        id: "in1",
        title: "Zeta Night",
        artist: "Alpha",
        album: "First",
        updatedAtMs: 100,
      }),
      makeTrack({
        id: "in2",
        title: "Omega Dawn",
        artist: "Beta",
        album: "Second",
        updatedAtMs: 200,
      }),
      makeTrack({
        id: "in3",
        title: "Tokyo Rain",
        artist: "Gamma",
        album: "Third",
        updatedAtMs: 300,
      }),
    ];
    const searchIndex = buildSearchIndex(tracks);
    const state = makeState({ searchIndex }, tracks);
    for (const sort of allSorts) {
      const props = propsFor(state, { sort, query: "zeta", search: true });
      expect(libraryRows(props, true)).toEqual(referenceLibraryRows(props, true));
      expect(libraryRows(props, true)).toEqual(referenceLibraryRows(props, true));
    }

    searchIndex.set(tid("in1"), foldSearchText("omega 東京"));
    searchIndex.set(tid("in2"), "");
    for (const sort of allSorts) {
      for (const query of ["zeta", "omega", "東京", "tokyo"]) {
        expectEquivalent(propsFor(state, { sort, query, search: true }), true);
      }
    }

    const swapped = searchIndex.get(tid("in3"));
    searchIndex.delete(tid("in3"));
    searchIndex.set(tid("ghost"), swapped ?? "");
    for (const sort of allSorts) {
      for (const query of ["tokyo", "rain gamma", "omega", "dawn", "東京"]) {
        expectEquivalent(propsFor(state, { sort, query, search: true }), true);
      }
    }
  });

  it("matches reference for lyricMatches deduplication, fallback and sorted placement", () => {
    const existing = sampleTracks.find((track) => track.id === tid("t02"))!;
    const duplicate = sampleTracks.find((track) => track.id === tid("t01"))!;
    const outside = makeTrack({
      id: "outside",
      title: "Aaa Lyric Match",
      artist: "Zed",
      album: "Outside",
      updatedAtMs: 99_999,
    });
    const outsideTwo = makeTrack({
      id: "outside2",
      title: "ZZZ Lyric Match",
      artist: "Aaa",
      album: "Outside",
      updatedAtMs: 1,
    });
    const lyricMatches = [outside, existing, duplicate, outsideTwo, outside];
    const state = makeState();
    for (const sort of allSorts) {
      for (const environmentFilter of ["all", "env_a"] as const) {
        const scoped = makeState({ environmentFilter });
        for (const query of ["cafe", "track", "nomatch"]) {
          expectEquivalent(propsFor(scoped, { sort, query, search: true, lyricMatches }), true);
        }
        expectEquivalent(propsFor(state, { sort, query: "cafe", search: true }), true);
      }
    }
  });

  it("matches reference for empty-query recent search and unmatched groups", () => {
    for (const environmentFilter of ["all", "env_a", "env_b"] as const) {
      const scoped = makeState({ environmentFilter });
      for (const sort of allSorts) {
        for (const query of ["", "   ", "\t\n"]) {
          expectEquivalent(
            propsFor(scoped, { sort, query, search: true, lyricMatches: [sampleTracks[0]!] }),
            true,
          );
        }
      }
    }
    const emptyState = makeState({}, []);
    for (const sort of allSorts) {
      for (const tab of allTabs) {
        expectEquivalent(propsFor(emptyState, { sort, tab }), false);
      }
      expectEquivalent(propsFor(emptyState, { sort, query: "cafe", search: true }), true);
      expectEquivalent(
        propsFor(emptyState, {
          sort,
          group: { kind: "artist", track: sampleTracks[0]! },
        }),
        false,
      );
      expectEquivalent(
        propsFor(emptyState, {
          sort,
          group: { kind: "album", track: sampleTracks[0]! },
        }),
        false,
      );
    }
  });

  it("matches reference across randomized sort corpora and ASCII key fallbacks", () => {
    let seed = 0x9e3779b9;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const randomText = (alphabet: ReadonlyArray<string>, maxLength: number) => {
      const length = Math.floor(random() * (maxLength + 1));
      let text = "";
      for (let index = 0; index < length; index += 1) {
        text += alphabet[Math.floor(random() * alphabet.length)]!;
      }
      return text;
    };
    const printableAscii = Array.from({ length: 95 }, (_, index) =>
      String.fromCharCode(32 + index),
    );
    const mixedAlphabet = [
      "a",
      "b",
      "c",
      "d",
      "e",
      "g",
      "h",
      "i",
      "l",
      "m",
      "n",
      "o",
      "r",
      "s",
      "t",
      "z",
      "A",
      "B",
      "C",
      "D",
      "E",
      "Z",
      " ",
      "-",
      "_",
      "'",
      '"',
      "(",
      ")",
      "[",
      "]",
      "!",
      "?",
      "/",
      "\\",
      "&",
      "#",
      "%",
      "+",
      "<",
      ">",
      "|",
      "~",
      "$",
      ",",
      ";",
      ":",
      ".",
      "@",
      "*",
      "`",
      "^",
      "=",
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "é",
      "É",
      "đ",
      "Đ",
      "ł",
      "Ł",
      "ö",
      "Ö",
      "ß",
      "æ",
      "Æ",
      "ø",
      "Ø",
      "İ",
      "ı",
      "東",
      "京",
      "夜",
      "😀",
    ];
    const longDigits = "1234567890".repeat(2);
    const longTitle = "Long ".repeat(60);
    const fixedSeeds: ReadonlyArray<TrackSeed> = [
      { id: "s01", title: "", artist: "", album: "" },
      { id: "s02", title: "Track 02", artist: "Band 2", album: "Album 02" },
      { id: "s03", title: "Track 2", artist: "Band 02", album: "Album 2" },
      { id: "s04", title: "Track 002", artist: "Band 2", album: "Album 002" },
      { id: "s05", title: "Track 10", artist: "Band 10", album: "Album 10" },
      { id: "s06", title: "a-b", artist: "A-B", album: "Punctuation" },
      { id: "s07", title: "ab", artist: "AB", album: "Punctuation" },
      { id: "s08", title: "a b", artist: "A B", album: "Punctuation" },
      { id: "s09", title: "a_b", artist: "A_B", album: "Punctuation" },
      { id: "s10", title: "a'b", artist: "A'B", album: "Punctuation" },
      { id: "s11", title: 'a"b', artist: 'A"B', album: "Punctuation" },
      { id: "s12", title: "a,b", artist: "A,B", album: "Punctuation" },
      { id: "s13", title: "Straße", artist: "Weiß", album: "ß" },
      { id: "s14", title: "Strasse", artist: "Weiss", album: "ss" },
      { id: "s15", title: "Æther", artist: "Œuvre", album: "Ångström" },
      { id: "s16", title: "Aether", artist: "Oeuvre", album: "Angstrom" },
      { id: "s17", title: "Đêm", artist: "Łukasz", album: "Việt" },
      { id: "s18", title: "Dem", artist: "Lukasz", album: "Viet" },
      { id: "s19", title: "Café", artist: "Élodie", album: "Saison" },
      { id: "s20", title: "Cafe", artist: "Elodie", album: "Saison" },
      { id: "s21", title: "東京", artist: "Aoi", album: "夜" },
      { id: "s22", title: "夜に駆ける", artist: "YOASOBI", album: "夜" },
      { id: "s23", title: `Track ${longDigits}`, artist: `Band ${longDigits}`, album: longTitle },
      { id: "s24", title: "Track 123456789012345", artist: "Band 123456789012345", album: "Album" },
      { id: "s25", title: longTitle, artist: "Long Artist ".repeat(30), album: "Long Album" },
      { id: "s26", title: "same", artist: "same", album: "same" },
      { id: "s27", title: "SAME", artist: "SAME", album: "SAME" },
      { id: "s28", title: "0000", artist: "0", album: "000" },
      { id: "s29", title: "0", artist: "00", album: "0" },
      { id: "s30", title: "Later Take", artist: "Dup", album: "Same Album", updatedAtMs: 5000 },
      { id: "s31", title: "Earlier Take", artist: "Dup", album: "Same Album", updatedAtMs: 10 },
    ];
    const tracks: Track[] = [
      ...fixedSeeds.map(makeTrack),
      ...Array.from({ length: 180 }, (_, index) =>
        makeTrack({
          id: `a${String(index).padStart(3, "0")}`,
          title: randomText(printableAscii, 16),
          artist: randomText(printableAscii, 14),
          album: randomText(printableAscii, 12),
          updatedAtMs: Math.floor(random() * 20),
        }),
      ),
      ...Array.from({ length: 30 }, (_, index) =>
        makeTrack({
          id: `m${String(index).padStart(3, "0")}`,
          title: randomText(mixedAlphabet, 20),
          artist: randomText(mixedAlphabet, 18),
          album: randomText(mixedAlphabet, 14),
          updatedAtMs: Math.floor(random() * 20),
        }),
      ),
    ];
    const favoriteIds = new Set(tracks.map((track) => track.id));
    const state = makeState({ favoriteIds }, tracks);
    for (const sort of ["Title", "Artist"] as const) {
      for (const tab of ["Songs", "Albums", "Favorites"] as const) {
        expectEquivalent(propsFor(state, { sort, tab }), false);
      }
      expectEquivalent(propsFor(state, { sort, query: "a", search: true }), true);
      expectEquivalent(
        propsFor(state, { sort, query: "track", search: true, lyricMatches: [tracks[0]!] }),
        true,
      );
    }
  });

  it("matches reference when every row takes the collator fallback path", () => {
    const tracks: Track[] = Array.from({ length: 90 }, (_, index) => {
      const suffix = String(index).padStart(4, "0");
      const title =
        index % 4 === 0
          ? `東京 ${suffix}`
          : index % 4 === 1
            ? `${"A".repeat(520)}${suffix}`
            : index % 4 === 2
              ? `${"8".repeat(16)}-${suffix}`
              : `Track ${suffix} Café`;
      const artist =
        index % 3 === 0
          ? `Élodie ${suffix}`
          : index % 3 === 1
            ? `${"B".repeat(300)}${suffix}`
            : `Band ${suffix} Élodie`;
      const album = index % 2 === 0 ? `夜 ${suffix}` : `${"C".repeat(300)}${suffix}`;
      return makeTrack({ id: `fallback-${suffix}`, title, artist, album });
    });
    const state = makeState({ favoriteIds: new Set(tracks.map((track) => track.id)) }, tracks);
    for (const sort of ["Title", "Artist"] as const) {
      for (const tab of ["Songs", "Albums", "Favorites"] as const) {
        expectEquivalent(propsFor(state, { sort, tab }), false);
      }
      expectEquivalent(propsFor(state, { sort, query: "track", search: true }), true);
    }
  });
});

describe("libraryRows cache behavior", () => {
  it("reuses sorted rows for identical inputs and invalidates on identity changes", () => {
    const state = makeState();
    const props = propsFor(state, { tab: "Songs", sort: "Title" });
    const first = libraryRows(props, false);
    const second = libraryRows(props, false);
    expect(second).toBe(first);
    expect(first).toEqual(referenceLibraryRows(props, false));

    const artistProps = propsFor(state, { tab: "Songs", sort: "Artist" });
    const artistRows = libraryRows(artistProps, false);
    expect(artistRows).not.toBe(first);
    expect(artistRows).toEqual(referenceLibraryRows(artistProps, false));

    const searchProps = propsFor(state, {
      tab: "Songs",
      sort: "Title",
      query: "cafe",
      search: true,
    });
    const searchRows = libraryRows(searchProps, true);
    expect(searchRows).toEqual(referenceLibraryRows(searchProps, true));
    expect(libraryRows(props, false)).toBe(first);
    expect(libraryRows(props, false).map((track) => track.id)).toEqual(
      referenceLibraryRows(props, false).map((track) => track.id),
    );

    const nextTracks = [...sampleTracks];
    const nextState = makeState({}, nextTracks);
    const nextProps = propsFor(nextState, { tab: "Songs", sort: "Title" });
    expect(libraryRows(nextProps, false)).not.toBe(first);
    expect(libraryRows(nextProps, false)).toEqual(referenceLibraryRows(nextProps, false));
  });

  it("caches favorites by set identity and invalidates when favorite order changes", () => {
    const state = makeState();
    const props = propsFor(state, { tab: "Favorites", sort: "Newest" });
    const first = libraryRows(props, false);
    expect(libraryRows(props, false)).toBe(first);
    expect(first).toEqual(referenceLibraryRows(props, false));

    const reordered = makeState({
      favoriteIds: new Set<TrackId>([tid("t19"), tid("t03"), tid("t05"), tid("t01")]),
    });
    const reorderedProps = propsFor(reordered, { tab: "Favorites", sort: "Newest" });
    const reorderedRows = libraryRows(reorderedProps, false);
    expect(reorderedRows).not.toBe(first);
    expect(reorderedRows).toEqual(referenceLibraryRows(reorderedProps, false));
  });

  it("caches album and artist group rows and search recent maps", () => {
    const state = makeState();
    const albumTrack = sampleTracks.find((track) => track.id === tid("t12"))!;
    const albumProps = propsFor(state, {
      group: { kind: "album", track: albumTrack },
    });
    const albumFirst = libraryRows(albumProps, false);
    expect(libraryRows(albumProps, false)).toBe(albumFirst);
    expect(albumFirst).toEqual(referenceLibraryRows(albumProps, false));

    const artistProps = propsFor(state, {
      group: { kind: "artist", track: albumTrack, artist: "Alpha" },
      sort: "Title",
    });
    const artistFirst = libraryRows(artistProps, false);
    expect(libraryRows(artistProps, false)).toBe(artistFirst);
    expect(artistFirst).toEqual(referenceLibraryRows(artistProps, false));

    const recentProps = propsFor(state, { query: "  ", search: true, sort: "Title" });
    const recentFirst = libraryRows(recentProps, true);
    expect(libraryRows(recentProps, true)).toEqual(recentFirst);
    expect(recentFirst).toEqual(referenceLibraryRows(recentProps, true));
  });

  it("caches local search matches across async lyric arrivals and preserves ordering, folding, env filter, and dedup", () => {
    let titleReads = 0;
    const countedTracks = sampleTracks.map((track) => {
      const { title } = track;
      const copy = Object.assign({}, track);
      Object.defineProperty(copy, "title", {
        enumerable: true,
        configurable: true,
        get() {
          titleReads += 1;
          return title;
        },
      });
      return copy;
    });
    const state = makeState({ environmentFilter: "env_a" }, countedTracks);
    const baseProps = propsFor(state, {
      tab: "Songs",
      sort: "Title",
      query: "cafe",
      search: true,
      lyricMatches: [],
    });

    const initial = libraryRows(baseProps, true);
    expect(libraryRows(baseProps, true)).toBe(initial);
    const readsAfterInitial = titleReads;

    const paddedProps = propsFor(state, {
      tab: "Songs",
      sort: "Title",
      query: "  cafe  ",
      search: true,
      lyricMatches: [],
    });
    expect(libraryRows(paddedProps, true)).toBe(initial);
    expect(titleReads).toBe(readsAfterInitial);

    const lyricExtra = makeTrack({
      id: "lyric-extra",
      title: "Alpha Lyric",
      artist: "Zed",
      album: "Outside",
      updatedAtMs: 500,
    });
    const duplicateLocal = countedTracks.find((track) => track.id === tid("t01"))!;
    const withLyricsProps = propsFor(state, {
      tab: "Songs",
      sort: "Title",
      query: "cafe",
      search: true,
      lyricMatches: [duplicateLocal, lyricExtra, lyricExtra],
    });
    const withLyrics = libraryRows(withLyricsProps, true);
    // Check titleReads only for libraryRows, before calling referenceLibraryRows.
    const readsAfterLyricMerge = titleReads;
    const expectedIdsWithLyrics = referenceLibraryRows(withLyricsProps, true).map((t) => t.id);
    expect(withLyrics.map((track) => track.id)).toEqual(expectedIdsWithLyrics);
    expect(withLyrics.filter((track) => track.id === lyricExtra.id)).toHaveLength(1);
    expect(withLyrics.filter((track) => track.id === duplicateLocal.id)).toHaveLength(1);
    expect(readsAfterLyricMerge).toBe(readsAfterInitial + 1);
    expect(libraryRows(baseProps, true)).toEqual(referenceLibraryRows(baseProps, true));

    const artistSortProps = propsFor(state, {
      tab: "Songs",
      sort: "Artist",
      query: "cafe",
      search: true,
      lyricMatches: [lyricExtra],
    });
    expect(libraryRows(artistSortProps, true)).toEqual(referenceLibraryRows(artistSortProps, true));

    const updatedIndex = new Map(state.searchIndex);
    updatedIndex.set(tid("t08"), foldSearchText("cafe tokyo"));
    const reindexedState = makeState(
      { environmentFilter: "env_a", searchIndex: updatedIndex },
      countedTracks,
    );
    const reindexedProps = propsFor(reindexedState, {
      tab: "Songs",
      sort: "Title",
      query: "cafe",
      search: true,
    });
    expect(libraryRows(reindexedProps, true)).toEqual(referenceLibraryRows(reindexedProps, true));
    expect(libraryRows(reindexedProps, true).some((track) => track.id === tid("t08"))).toBe(true);
  });

  it("matches reference across randomized catalogs, queries, and index mutations", () => {
    let seed = 0x51ea5eed;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const alphabet = [
      "a",
      "b",
      "c",
      "d",
      "e",
      "g",
      "h",
      "i",
      "m",
      "n",
      "r",
      "t",
      " ",
      "\t",
      "\n",
      "é",
      "\u0301",
      "Đ",
      "Ł",
      "ß",
      "İ",
      "東",
      "'",
      "’",
      "“",
      "-",
      ".",
      ",",
      "_",
      ":",
      "1",
      "9",
      "😀",
    ];
    const randomText = (maxLength: number) => {
      const length = Math.floor(random() * (maxLength + 1));
      let text = "";
      for (let i = 0; i < length; i += 1) {
        text += alphabet[Math.floor(random() * alphabet.length)]!;
      }
      return text;
    };
    let tracks: ReadonlyArray<Track> = Array.from({ length: 36 }, (_, index) =>
      makeTrack({
        id: `r${index}`,
        title: randomText(14),
        artist: randomText(10),
        album: randomText(12),
        updatedAtMs: Math.floor(random() * 5000),
      }),
    );
    const buildRandomIndex = (catalog: ReadonlyArray<Track>) => {
      const index = new Map<TrackId, string>();
      for (let i = 0; i < catalog.length; i += 1) {
        const track = catalog[i]!;
        if (i % 9 === 0) continue;
        if (i % 13 === 0) {
          index.set(track.id, "");
          continue;
        }
        index.set(
          track.id,
          foldSearchText(
            i % 11 === 0
              ? `${track.title} ${track.artist} ${track.album} café 東京`
              : `${track.title} ${track.artist} ${track.album}`,
          ),
        );
      }
      return index;
    };
    let searchIndex = buildRandomIndex(tracks);
    const queries = [
      "",
      "   ",
      "\t\n",
      "a",
      "A",
      "ab",
      "a b",
      "a  b",
      "a\tb",
      "a\n\nb",
      "é",
      "é\u0301",
      "Đ",
      "Ł",
      "ß",
      "İstanbul",
      "東",
      "😀",
      "é 東",
      "Don’t café",
      "don't",
      "--",
      "a a a a",
      "aa bb",
      "zzz",
      "missing query",
      "a".repeat(40),
      "a".repeat(120),
      "東京 café",
      ...Array.from({ length: 32 }, () => randomText(12)),
    ];
    const assertParity = () => {
      for (const sort of allSorts) {
        for (const query of queries) {
          const state = makeState({ searchIndex }, tracks);
          const props = propsFor(state, { sort, query, search: true });
          const actual = libraryRows(props, true);
          const expected = referenceLibraryRows(props, true);
          expect(actual.map((track) => track.id)).toEqual(expected.map((track) => track.id));
        }
      }
    };

    assertParity();
    searchIndex.set(tid("r1"), foldSearchText("cafe 東 night"));
    assertParity();
    searchIndex.set(tid("r1"), foldSearchText("zzz no match"));
    assertParity();
    const swappedValue = searchIndex.get(tid("r4"));
    searchIndex.delete(tid("r1"));
    searchIndex.set(tid("r0"), swappedValue ?? "");
    assertParity();

    tracks = tracks.map((track, index) =>
      index % 4 === 0
        ? makeTrack({
            id: track.id,
            title: `${track.title} night`,
            artist: track.artist,
            album: track.album,
            updatedAtMs: track.updatedAtMs,
          })
        : track,
    );
    searchIndex = buildRandomIndex(tracks);
    assertParity();

    const mutableIndex = new Map(searchIndex);
    mutableIndex.set(tid("r1"), foldSearchText("cafe 東"));
    tracks = [...tracks];
    searchIndex = mutableIndex;
    assertParity();

    searchIndex.set(tid("r1"), foldSearchText("café 東京"));
    assertParity();

    tracks = [
      ...tracks,
      makeTrack({ id: "r36", title: "Night Dream", artist: "Artist 1999", album: "Late" }),
    ];
    searchIndex = buildRandomIndex(tracks);
    assertParity();

    tracks = tracks.slice(0, 20);
    searchIndex = buildRandomIndex(tracks);
    assertParity();
  });
});

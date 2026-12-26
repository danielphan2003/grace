import { describe, expect, it } from "bun:test";

import {
  cleanArtistNames,
  cleanArtistString,
  detectCompilation,
  inferItunesCountries,
  rankItunesCatalogResults,
  resolveMetadataCandidates,
  stripReleaseSuffix,
} from "./MetadataResolver.ts";

describe("@grace/server/acquisition/MetadataResolver", () => {
  describe("3-tier compilation detection", () => {
    it("flags Tier 1 hard compilations (chart/radio/label series, VA, explicit flag)", () => {
      const hardCases = [
        { album: "Now That's What I Call Music! 119", artist: "Dua Lipa", albumArtist: "Dua Lipa" },
        { album: "538 Hitzone 83", artist: "The Weeknd", albumArtist: "Various Artists" },
        {
          album: "Promo Only Mainstream Radio",
          artist: "Taylor Swift",
          albumArtist: "Taylor Swift",
        },
        { album: "Bravo Hits 120", artist: "Coldplay", albumArtist: "Coldplay" },
        { album: "Ultratop 50", artist: "Stromae", albumArtist: "Stromae" },
        {
          album: "Ministry of Sound Anthems",
          artist: "Calvin Harris",
          albumArtist: "Calvin Harris",
        },
        { album: "Kidz Bop 40", artist: "Kidz Bop Kids", albumArtist: "Kidz Bop Kids" },
        { album: "Radio 1 Live Lounge", artist: "Adele", albumArtist: "Adele" },
        { album: "Top 40 Pop", artist: "Rihanna", albumArtist: "Rihanna" },
        { album: "Billboard Hot 100", artist: "Bruno Mars", albumArtist: "Bruno Mars" },
        { album: "Club Hits Vol. 2", artist: "Avicii", albumArtist: "Avicii" },
        { album: "Normal Album Name", artist: "Drake", albumArtist: "Various Artists" },
        { album: "Normal Album Name", artist: "Drake", albumArtist: "VA" },
        {
          album: "Some Album",
          artist: "Taylor Swift",
          albumArtist: "Taylor Swift",
          compilationFlag: true,
        },
        { album: "", artist: "Taylor Swift", albumArtist: "Taylor Swift" },
      ];

      for (const tc of hardCases) {
        const res = detectCompilation(tc);
        expect(res.isCompilation).toBe(true);
        expect(res.tier).toBe("hard");
      }
    });

    it("applies Tier 2 soft compilation words only when albumArtist is missing or differs from artist", () => {
      // Artist's own album carrying soft compilation words is preserved.
      expect(
        detectCompilation({
          album: "I met you when I was 18. (the playlist)",
          artist: "Lauv",
          albumArtist: "Lauv",
        }),
      ).toEqual({ isCompilation: false, tier: "none", reason: null });

      expect(
        detectCompilation({
          album: "Summer 2024",
          artist: "SZA",
          albumArtist: "SZA",
        }).isCompilation,
      ).toBe(false);

      // Same album names flagged when albumArtist is missing or different.
      expect(
        detectCompilation({
          album: "Summer 2024",
          artist: "SZA",
          albumArtist: "",
        }),
      ).toEqual({
        isCompilation: true,
        tier: "soft",
        reason: "soft_compilation_mismatch",
      });

      expect(
        detectCompilation({
          album: "Ultimate Workout Hits",
          artist: "Dua Lipa",
          albumArtist: "Fitness Collective",
        }),
      ).toEqual({
        isCompilation: true,
        tier: "soft",
        reason: "soft_compilation_mismatch",
      });

      expect(
        detectCompilation({
          album: "Best of Pop",
          artist: "Ariana Grande",
          albumArtist: undefined,
        }).isCompilation,
      ).toBe(true);
    });

    it("exempts soundtracks and cast recordings even under Various Artists or compilation flags", () => {
      const soundtracks = [
        {
          album:
            "Spider-Man: Into the Spider-Verse (Soundtrack From & Inspired by the Motion Picture)",
          artist: "Post Malone",
          albumArtist: "Various Artists",
          compilationFlag: true,
        },
        {
          album: "Hamilton (Original Broadway Cast Recording)",
          artist: "Lin-Manuel Miranda",
          albumArtist: "Various Artists",
        },
        {
          album: "Interstellar (Original Motion Picture Score)",
          artist: "Hans Zimmer",
          albumArtist: "Various Artists",
        },
        {
          album: "Arcane League of Legends (Music from the Series)",
          artist: "Imagine Dragons",
          albumArtist: "VA",
        },
        {
          album: "Your Name. OST",
          artist: "RADWIMPS",
          albumArtist: "Various Artists",
        },
      ];

      for (const tc of soundtracks) {
        const res = detectCompilation(tc);
        expect(res.isCompilation).toBe(false);
        expect(res.tier).toBe("soundtrack_exempt");
      }
    });
  });

  describe("string cleaning helpers", () => {
    it("strips - Single and - EP suffixes cleanly", () => {
      expect(stripReleaseSuffix("Blinding Lights - Single")).toBe("Blinding Lights");
      expect(stripReleaseSuffix("Don't Smile at Me - EP")).toBe("Don't Smile at Me");
      expect(stripReleaseSuffix("After Hours")).toBe("After Hours");
    });

    it("cleans junk release-group artists", () => {
      expect(cleanArtistNames(["Taylor Swift", "pmedia_music", "www.t.me/music", "VA"])).toEqual([
        "Taylor Swift",
      ]);
      expect(cleanArtistString("Dua Lipa; pmedia; https://example.ru")).toBe("Dua Lipa");
    });
  });

  describe("candidate resolution and ranking", () => {
    it("ranks canonical studio album above singles, deluxe editions, and filters compilations and slowed versions", async () => {
      let musicBrainzRequested = false;
      const mockFetch = (async (input: string | URL) => {
        const url = String(input);
        if (url.startsWith("https://musicbrainz.org/ws/2/recording/")) {
          musicBrainzRequested = true;
        }
        if (url.startsWith("https://itunes.apple.com/search")) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  trackId: 101,
                  trackName: "Blinding Lights",
                  artistName: "The Weeknd",
                  collectionName: "538 Hitzone 94",
                  collectionArtistName: "Various Artists",
                  collectionType: "Compilation",
                  trackCount: 40,
                  trackTimeMillis: 200040,
                  releaseDate: "2020-04-01T07:00:00Z",
                  artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/comp/100x100bb.jpg",
                },
                {
                  trackId: 102,
                  trackName: "Blinding Lights (Slowed + Reverb)",
                  artistName: "The Weeknd",
                  collectionName: "Blinding Lights (Slowed) - Single",
                  collectionArtistName: "The Weeknd",
                  trackCount: 1,
                  trackTimeMillis: 230000,
                  releaseDate: "2020-02-01T07:00:00Z",
                  artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/slow/100x100bb.jpg",
                },
                {
                  trackId: 103,
                  trackName: "Blinding Lights",
                  artistName: "The Weeknd",
                  collectionName: "Blinding Lights - Single",
                  collectionArtistName: "The Weeknd",
                  trackCount: 1,
                  trackNumber: 1,
                  discNumber: 1,
                  trackTimeMillis: 200040,
                  releaseDate: "2019-11-29T08:00:00Z",
                  artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/single/100x100bb.jpg",
                },
                {
                  trackId: 104,
                  trackName: "Blinding Lights",
                  artistName: "The Weeknd",
                  collectionName: "After Hours (Deluxe)",
                  collectionArtistName: "The Weeknd",
                  trackCount: 18,
                  trackNumber: 9,
                  discNumber: 1,
                  trackTimeMillis: 200040,
                  releaseDate: "2020-03-30T07:00:00Z",
                  artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/deluxe/100x100bb.jpg",
                },
                {
                  trackId: 105,
                  trackName: "Blinding Lights",
                  artistName: "The Weeknd",
                  collectionName: "After Hours",
                  collectionArtistName: "The Weeknd",
                  trackCount: 14,
                  trackNumber: 9,
                  discNumber: 1,
                  trackTimeMillis: 200040,
                  releaseDate: "2020-03-20T07:00:00Z",
                  artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/album/100x100bb.jpg",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.startsWith("https://api.deezer.com/search")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 9001,
                  title: "Blinding Lights",
                  duration: 200,
                  track_position: 9,
                  disk_number: 1,
                  artist: { name: "The Weeknd" },
                  album: {
                    id: 5001,
                    title: "After Hours",
                    cover_xl:
                      "https://e-cdns-images.dzcdn.net/images/cover/abc/1000x1000-000000-80-0-0.jpg",
                    cover_medium:
                      "https://e-cdns-images.dzcdn.net/images/cover/abc/250x250-000000-80-0-0.jpg",
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.startsWith("https://api.deezer.com/album/5001")) {
          return new Response(
            JSON.stringify({
              release_date: "2020-03-20",
              record_type: "album",
              nb_tracks: 14,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ recordings: [] }), { status: 200 });
      }) as unknown as typeof fetch;

      const result = await resolveMetadataCandidates(
        {
          title: "Blinding Lights",
          artist: "The Weeknd",
          album: "538 Hitzone 94",
          albumArtist: "Various Artists",
          durationMs: 200_000,
          includeMusicBrainz: true,
        },
        { fetchImpl: mockFetch },
      );

      expect(musicBrainzRequested).toBe(true);
      expect(result.currentLooksLikeCompilation).toBe(true);
      expect(result.candidates.length).toBe(3);
      // Plain studio album must rank #1, with 1200x1200bb official artwork.
      expect(result.candidates[0]?.album).toBe("After Hours");
      expect(result.candidates[0]?.releaseType).toBe("album");
      expect(result.candidates[0]?.isDeluxe).toBe(false);
      expect(result.candidates[0]?.artworkUrl).toContain("1200x1200bb");
      // Deluxe album ranks after plain studio album, and single ranks after studio albums.
      expect(result.candidates[1]?.album).toBe("After Hours (Deluxe)");
      expect(result.candidates[2]?.album).toBe("Blinding Lights");
      expect(result.candidates[2]?.releaseType).toBe("single");
      // Compilation and slowed remix were filtered out.
      expect(result.candidates.some((c) => c.album.includes("Hitzone"))).toBe(false);
      expect(result.candidates.some((c) => c.title.includes("Slowed"))).toBe(false);
    });

    it("falls back to Deezer and MusicBrainz when iTunes returns nothing", async () => {
      const mockFetch = (async (input: string | URL) => {
        const url = String(input);
        if (url.startsWith("https://itunes.apple.com/search")) {
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        if (url.startsWith("https://api.deezer.com/search")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 777,
                  title: "Midnight City",
                  duration: 243,
                  artist: { name: "M83" },
                  album: {
                    id: 888,
                    title: "Hurry Up, We're Dreaming",
                    cover_xl:
                      "https://cdn-images.dzcdn.net/images/cover/xyz/500x500-000000-80-0-0.jpg",
                    cover_medium:
                      "https://cdn-images.dzcdn.net/images/cover/xyz/250x250-000000-80-0-0.jpg",
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.startsWith("https://api.deezer.com/album/888")) {
          return new Response(
            JSON.stringify({ release_date: "2011-10-18", record_type: "album", nb_tracks: 22 }),
            { status: 200 },
          );
        }
        if (url.startsWith("https://musicbrainz.org/ws/2/recording/")) {
          return new Response(
            JSON.stringify({
              recordings: [
                {
                  id: "mb-rec-1",
                  title: "Midnight City",
                  length: 243000,
                  "artist-credit": [{ name: "M83" }],
                  releases: [
                    {
                      id: "mb-rel-1",
                      title: "Hurry Up, We're Dreaming (Deluxe Edition)",
                      date: "2011-10-17",
                      "release-group": { "primary-type": "Album", "secondary-types": [] },
                    },
                    {
                      id: "mb-rel-comp",
                      title: "Indie Essentials",
                      date: "2015-01-01",
                      "release-group": {
                        "primary-type": "Album",
                        "secondary-types": ["Compilation"],
                      },
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 404 });
      }) as unknown as typeof fetch;

      const result = await resolveMetadataCandidates(
        { title: "Midnight City", artist: "M83", includeMusicBrainz: true },
        { fetchImpl: mockFetch },
      );

      const deezer = result.candidates.find((c) => c.source === "deezer");
      const musicBrainz = result.candidates.find((c) => c.source === "musicbrainz");
      expect(result.candidates.length).toBe(2);
      expect(deezer?.album).toBe("Hurry Up, We're Dreaming");
      expect(deezer?.releaseYear).toBe(2011);
      expect(deezer?.artworkUrl).toContain("1000x1000-");
      expect(musicBrainz?.album).toBe("Hurry Up, We're Dreaming (Deluxe Edition)");
    });

    it("ranks catalog search results to replace compilations with canonical releases", () => {
      const songs = rankItunesCatalogResults(
        [
          {
            trackId: 1,
            trackName: "Levitating",
            artistName: "Dua Lipa",
            collectionName: "Now That's What I Call Music! 108",
            collectionArtistName: "Various Artists",
            collectionType: "Compilation",
            trackTimeMillis: 203064,
            releaseDate: "2021-03-01T08:00:00Z",
            artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/now/100x100bb.jpg",
          },
          {
            trackId: 2,
            trackName: "Levitating",
            artistName: "Dua Lipa",
            collectionName: "Future Nostalgia",
            collectionArtistName: "Dua Lipa",
            trackCount: 11,
            trackTimeMillis: 203064,
            releaseDate: "2020-03-27T07:00:00Z",
            artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/fn/100x100bb.jpg",
          },
        ],
        "Dua Lipa Levitating",
      );

      expect(songs.length).toBe(1);
      expect(songs[0]?.id).toBe("2");
      expect(songs[0]?.album).toBe("Future Nostalgia");
      expect(songs[0]?.artworkUrl).toContain("1200x1200bb");
    });

    it("queries regional iTunes storefronts for CJK scripts and keeps custom-query relevance above old unrelated albums", async () => {
      expect(inferItunesCountries("The Weeknd Blinding Lights")).toEqual([undefined]);
      expect(inferItunesCountries("さらさ Thinking of You")).toEqual([undefined, "JP"]);
      expect(inferItunesCountries("小时姑娘 爱殇")).toEqual([undefined, "TW", "JP"]);
      expect(inferItunesCountries("아이유 밤편지")).toEqual([undefined, "KR"]);

      const requestedItunesCountries: Array<string | null> = [];
      const mockFetch = (async (input: string | URL) => {
        const url = new URL(String(input));
        if (url.hostname === "itunes.apple.com") {
          const country = url.searchParams.get("country");
          requestedItunesCountries.push(country);
          if (country === "JP") {
            return new Response(
              JSON.stringify({
                results: [
                  {
                    trackId: 160001,
                    trackName: "Thinking of You",
                    artistName: "さらさ",
                    collectionName: "Thinking of You - Single",
                    collectionArtistName: "さらさ",
                    trackCount: 1,
                    trackTimeMillis: 245000,
                    releaseDate: "2021-10-20T07:00:00Z",
                    artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/jp/100x100bb.jpg",
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              results: [
                {
                  trackId: 90001,
                  trackName: "Thinking of You",
                  artistName: "Eddie Fisher",
                  collectionName: "Eddie Fisher Sings",
                  collectionArtistName: "Eddie Fisher",
                  trackCount: 12,
                  trackTimeMillis: 175000,
                  releaseDate: "1952-01-01T08:00:00Z",
                  artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/us/100x100bb.jpg",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: [], recordings: [] }), { status: 200 });
      }) as unknown as typeof fetch;

      const autoResult = await resolveMetadataCandidates(
        {
          title: "Thinking of You",
          artist: "さらさ",
          durationMs: 245000,
        },
        { fetchImpl: mockFetch, enrichDeezerAlbums: false },
      );

      expect(requestedItunesCountries).toContain("JP");
      expect(autoResult.candidates[0]?.artist).toBe("さらさ");
      expect(autoResult.candidates[0]?.artworkUrl).toContain("1200x1200bb");

      const customResult = await resolveMetadataCandidates(
        {
          title: "Thinking of You",
          artist: "さらさ",
          query: "thinking of You",
          durationMs: 245000,
        },
        { fetchImpl: mockFetch, enrichDeezerAlbums: false },
      );

      expect(customResult.candidates[0]?.artist).toBe("さらさ");
      expect(customResult.candidates[0]?.title).toBe("Thinking of You");
    });

    it("preserves distinct same-source cover art variants for identically named releases", async () => {
      const mockFetch = (async (input: string | URL) => {
        const url = new URL(String(input));
        if (url.hostname === "itunes.apple.com") {
          return new Response(
            JSON.stringify({
              results: [
                {
                  trackId: 1690630851,
                  trackName: "Đừng Ai Nhắc Về Anh Ấy",
                  artistName: "Trà My Idol",
                  collectionName: "Đừng Ai Nhắc Về Anh Ấy - Single",
                  collectionArtistName: "Trà My Idol",
                  trackCount: 1,
                  releaseDate: "2017-01-01T12:00:00Z",
                  artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/a/100x100bb.jpg",
                },
                {
                  trackId: 1590524818,
                  trackName: "Đừng Ai Nhắc Về Anh Ấy",
                  artistName: "Trà My Idol",
                  collectionName: "Đừng Ai Nhắc Về Anh Ấy - Single",
                  collectionArtistName: "Trà My Idol",
                  trackCount: 1,
                  releaseDate: "2017-01-01T12:00:00Z",
                  artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/b/100x100bb.jpg",
                },
                {
                  trackId: 1639634634,
                  trackName: "Đừng Ai Nhắc Về Anh Ấy",
                  artistName: "Trà My Idol",
                  collectionName: "Đừng Ai Nhắc Về Anh Ấy - Single",
                  collectionArtistName: "Trà My Idol",
                  trackCount: 1,
                  releaseDate: "2017-01-01T12:00:00Z",
                  artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/c/100x100bb.jpg",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ data: [], recordings: [] }), { status: 200 });
      }) as unknown as typeof fetch;

      const result = await resolveMetadataCandidates(
        { title: "Đừng Ai Nhắc Về Anh Ấy", artist: "Trà My Idol" },
        { fetchImpl: mockFetch, enrichDeezerAlbums: false },
      );

      expect(result.candidates.length).toBe(3);
      expect(new Set(result.candidates.map((c) => c.artworkUrl)).size).toBe(3);
    });
  });
});

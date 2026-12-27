import { describe, expect, it } from "vite-plus/test";
import { LyricsDocument, TrackId } from "@grace/contracts";

import {
  buildInitialLyricsQuery,
  clampLyricsOffsetMs,
  findActiveLyricPosition,
  formatBytes,
  formatLyricsOffsetMs,
  generateWaveformBars,
  GraceApiClient,
  isLikelyInstrumentalTrack,
  parseAlbumMetadataResponse,
  parseApplyTrackLyricsResponse,
  parseApplyTrackMetadataResponse,
  parseArtistDetailResponse,
  parseMetadataCandidate,
  parseTrackLyricsCandidatesResponse,
  parseTrackMetadataCandidatesResponse,
  planLookaheadPrefetch,
  readStoredShuffleConfig,
  resolveEffectiveArtworkStyle,
  resolveLyricTranslation,
  shuffleTracksWithConfig,
  STORAGE_SHUFFLE_CONFIG,
  writeStoredShuffleConfig,
} from "./index.ts";
import { parseLyricsDocument } from "./parsers.ts";
import { makeStorage, makeTrack } from "./test-utils.ts";

describe("@grace/client-runtime", () => {
  it("tracks active karaoke line and word progress accurately", () => {
    const doc = LyricsDocument.make({
      trackId: TrackId.make("trk_01"),
      format: "ttml",
      language: "ja",
      lines: [
        {
          startMs: 1_000,
          endMs: 3_000,
          text: "星を聴く",
          romanization: "hoshi o kiku",
          voice: "lead",
          words: [
            {
              startMs: 1_000,
              endMs: 2_000,
              text: "星を",
              romanization: "hoshi o",
              parts: [
                { startMs: 1_000, endMs: 1_400, text: "星" },
                { startMs: 1_400, endMs: 2_000, text: "を" },
              ],
            },
            { startMs: 2_000, endMs: 3_000, text: "聴く", romanization: "kiku" },
          ],
        },
      ],
    });

    expect(findActiveLyricPosition(doc, 500)).toEqual({
      lineIndex: -1,
      wordIndex: -1,
      partIndex: -1,
      wordProgress: 0,
    });
    expect(findActiveLyricPosition(doc, 1_200)).toEqual({
      lineIndex: 0,
      wordIndex: 0,
      partIndex: 0,
      wordProgress: 0.2,
    });
    expect(findActiveLyricPosition(doc, 1_500)).toEqual({
      lineIndex: 0,
      wordIndex: 0,
      partIndex: 1,
      wordProgress: 0.5,
    });
    expect(findActiveLyricPosition(doc, 2_250)).toEqual({
      lineIndex: 0,
      wordIndex: 1,
      partIndex: -1,
      wordProgress: 0.25,
    });
    expect(findActiveLyricPosition(doc, 3_500)).toEqual({
      lineIndex: -1,
      wordIndex: -1,
      partIndex: -1,
      wordProgress: 0,
    });

    const overlappingDoc = LyricsDocument.make({
      trackId: TrackId.make("trk_overlap"),
      format: "ttml",
      lines: [
        {
          startMs: 10_000,
          endMs: 18_000,
          text: "Long lead line",
          voice: "lead",
          words: [
            { startMs: 10_000, endMs: 12_000, text: "Long" },
            { startMs: 12_000, endMs: 18_000, text: "line" },
          ],
        },
        {
          startMs: 11_000,
          endMs: 12_000,
          text: "(echo)",
          voice: "background",
          words: [{ startMs: 11_000, endMs: 12_000, text: "(echo)" }],
        },
      ],
    });
    expect(findActiveLyricPosition(overlappingDoc, 11_500).lineIndex).toBe(1);
    expect(findActiveLyricPosition(overlappingDoc, 13_000)).toMatchObject({
      lineIndex: 0,
      wordIndex: 1,
    });

    const longLines = Array.from({ length: 50_000 }, (_, i) => ({
      startMs: i * 1_000,
      endMs: i * 1_000 + 800,
      text: `Line ${i}`,
      voice: "lead" as const,
      words: [],
    }));
    const longDoc = LyricsDocument.make({
      trackId: TrackId.make("trk_long"),
      format: "lrc",
      lines: longLines,
    });
    expect(findActiveLyricPosition(longDoc, 50_000 * 1_000 + 5_000).lineIndex).toBe(-1);
    expect(findActiveLyricPosition(longDoc, 49_999 * 1_000 + 400).lineIndex).toBe(49_999);
    expect(findActiveLyricPosition(longDoc, 50_000 * 1_000 + 5_000).lineIndex).toBe(-1);
  });

  it("detects instrumental tracks and builds clean initial lyrics search queries", () => {
    expect(isLikelyInstrumentalTrack({ title: "Future is Yours (Instrumental)" })).toBe(true);
    expect(isLikelyInstrumentalTrack({ title: "My Love (Duet Ver.) [Inst.]" })).toBe(true);
    expect(isLikelyInstrumentalTrack({ title: "一愛難求 (伴奏版)" })).toBe(true);
    expect(isLikelyInstrumentalTrack({ title: "Track (Off Vocal)" })).toBe(true);
    expect(isLikelyInstrumentalTrack({ title: "Love Options (MR)" })).toBe(true);
    expect(isLikelyInstrumentalTrack({ title: "无情画(愿为你放下万千的荣华)" })).toBe(false);
    expect(isLikelyInstrumentalTrack({ title: "Love Options" })).toBe(false);
    expect(isLikelyInstrumentalTrack({ title: "Instant Crush" })).toBe(false);

    expect(
      buildInitialLyricsQuery({
        title: "无情画(愿为你放下万千的荣华)",
        artist: "Weiyi Wang",
      }),
    ).toBe("Weiyi Wang 无情画");
    expect(
      buildInitialLyricsQuery({
        title: "What Love Is (Official Lyric Video)",
        artist: "Zimmer90",
      }),
    ).toBe("Zimmer90 What Love Is");

    const parsed = parseTrackLyricsCandidatesResponse({
      trackId: "od_1743928248",
      query: "无情画",
      candidates: [
        {
          id: "0123456789abcdef",
          source: "lrclib",
          title: "无情画",
          artist: "王唯旖",
          durationMs: 255000,
          format: "lrc",
          syncLevel: "line",
          previewLines: ["愿为你放下万千的荣华"],
        },
      ],
    });
    expect(parsed.candidates).toHaveLength(1);
    expect(parsed.candidates[0]?.syncLevel).toBe("line");

    const applied = parseApplyTrackLyricsResponse({
      lyrics: {
        trackId: "od_1743928248",
        format: "lrc",
        lines: [{ startMs: 0, endMs: 2000, text: "无情画", voice: "lead", words: [] }],
      },
      cursor: 42,
    });
    expect(applied.lyrics.lines).toHaveLength(1);
    expect(applied.cursor).toBe(42);
  });

  it("plans lossless lookahead on Wi-Fi and evicts oldest unpinned entries within cache budget", () => {
    const queue = [
      makeTrack("t1", { sizeBytes: 30_000_000 }),
      makeTrack("t2", { sizeBytes: 30_000_000 }),
      makeTrack("t3", { sizeBytes: 30_000_000 }),
    ];

    const plan = planLookaheadPrefetch({
      queue,
      currentIndex: 0,
      network: "lan-wifi",
      maxCacheBytes: 100_000_000,
      cached: [
        { trackId: TrackId.make("pinned"), sizeBytes: 20_000_000, lastUsedAtMs: 1, pinned: true },
        { trackId: TrackId.make("old"), sizeBytes: 30_000_000, lastUsedAtMs: 2, pinned: false },
        { trackId: TrackId.make("t1"), sizeBytes: 30_000_000, lastUsedAtMs: 10, pinned: false },
      ],
    });

    expect(plan.evictTrackIds).toEqual([TrackId.make("old")]);
    expect(plan.targets).toEqual([
      { trackId: TrackId.make("t2"), quality: "lossless", estimatedBytes: 30_000_000 },
    ]);
    expect(plan.projectedCacheBytes).toBe(80_000_000);
  });

  it("does not prefetch on cellular unless the listener opts in", () => {
    const queue = [
      makeTrack("t1", { sizeBytes: 30_000_000, durationMs: 100_000 }),
      makeTrack("t2", { sizeBytes: 30_000_000, durationMs: 100_000 }),
      makeTrack("t3", { sizeBytes: 30_000_000, durationMs: 100_000 }),
    ];

    const plan = planLookaheadPrefetch({
      queue,
      currentIndex: 0,
      network: "cellular",
      maxCacheBytes: 50_000_000,
      cached: [],
    });

    expect(plan.targets).toEqual([]);

    const optedIn = planLookaheadPrefetch({
      queue,
      currentIndex: 0,
      network: "cellular",
      allowCellularPrefetch: true,
      maxCacheBytes: 50_000_000,
      cached: [],
    });

    expect(optedIn.targets).toEqual([
      { trackId: TrackId.make("t2"), quality: "opus-320", estimatedBytes: 4_000_000 },
    ]);
  });

  it("evicts only the oldest unpinned victims lazily and keeps large caches fast when no eviction is needed", () => {
    const cached = Array.from({ length: 50_000 }, (_, i) => ({
      trackId: TrackId.make(`cached_${i}`),
      sizeBytes: 30_000_000,
      lastUsedAtMs: i < 3 ? 1 : 1_000 + i,
      pinned: i === 0,
    }));
    const queue = [
      makeTrack("current"),
      makeTrack("next", { sizeBytes: 40_000_000 }),
      makeTrack("later"),
    ];
    const plan = planLookaheadPrefetch({
      queue,
      currentIndex: 0,
      network: "lan-wifi",
      cached,
      maxCacheBytes: 50_000 * 30_000_000,
    });
    // cached_0 is pinned, cached_1 and cached_2 tie at lastUsedAtMs=1 and evict in input order.
    expect(plan.evictTrackIds).toEqual([TrackId.make("cached_1"), TrackId.make("cached_2")]);
    expect(plan.targets).toEqual([
      { trackId: TrackId.make("next"), quality: "lossless", estimatedBytes: 40_000_000 },
    ]);
    expect(plan.projectedCacheBytes).toBe(50_000 * 30_000_000 - 20_000_000);

    const noLookahead = planLookaheadPrefetch({
      queue: [makeTrack("current")],
      currentIndex: 0,
      network: "cellular",
      cached,
      maxCacheBytes: 50_000 * 30_000_000,
    });
    expect(noLookahead.targets).toEqual([]);
    expect(noLookahead.evictTrackIds).toEqual([]);
    expect(noLookahead.projectedCacheBytes).toBe(50_000 * 30_000_000);
  });

  it("formats byte counts using binary IEC units (B, KiB, MiB, GiB)", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-10)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1 KiB");
    expect(formatBytes(512 * 1024)).toBe("512 KiB");
    expect(formatBytes(64 * 1024 * 1024)).toBe("64.0 MiB");
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe("2.5 GiB");
  });

  it("generates deterministic musical waveform bars within [0.16, 1]", () => {
    const a = generateWaveformBars("track-1:180000", 64);
    const b = generateWaveformBars("track-1:180000", 64);
    const c = generateWaveformBars("track-2:180000", 64);
    expect(a).toHaveLength(64);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect(a.every((bar) => bar >= 0.16 && bar <= 1)).toBe(true);
    expect(generateWaveformBars("track-1", 0)).toEqual([]);
  });

  it("resolves auto artwork style deterministically per album and falls back to normal without art", () => {
    expect(
      resolveEffectiveArtworkStyle("normal", {
        album: "A",
        artist: "B",
        title: "C",
        hasArtwork: true,
      }),
    ).toBe("normal");
    expect(
      resolveEffectiveArtworkStyle("immersive", {
        album: "A",
        artist: "B",
        title: "C",
        hasArtwork: false,
      }),
    ).toBe("immersive");
    expect(
      resolveEffectiveArtworkStyle("auto", {
        album: "Same Album",
        artist: "Artist",
        title: "Song 1",
        hasArtwork: false,
      }),
    ).toBe("normal");
    const first = resolveEffectiveArtworkStyle("auto", {
      album: "Same Album",
      artist: "Artist",
      title: "Song 1",
      hasArtwork: true,
    });
    const second = resolveEffectiveArtworkStyle("auto", {
      album: "Same Album",
      artist: "Artist",
      title: "Song 2",
      hasArtwork: true,
    });
    expect(first).toBe("normal");
    expect(second).toBe("normal");
    expect(
      resolveEffectiveArtworkStyle("auto", {
        album: "Ocean of Stars",
        artist: "Artist",
        title: "Song 1",
        hasArtwork: true,
      }),
    ).toBe("immersive");
  });

  it("clamps and formats lyrics timing offsets consistently", () => {
    expect(clampLyricsOffsetMs(15_000)).toBe(10_000);
    expect(clampLyricsOffsetMs(-15_000)).toBe(-10_000);
    expect(clampLyricsOffsetMs(Number.NaN)).toBe(0);
    expect(formatLyricsOffsetMs(0)).toBe("0 ms");
    expect(formatLyricsOffsetMs(200)).toBe("+200 ms");
    expect(formatLyricsOffsetMs(-300)).toBe("-300 ms");
  });

  it("persists shuffle config and applies tiered shuffle rules", () => {
    const storage = makeStorage();
    const expected = {
      mode: "tiered" as const,
      tiers: [
        {
          id: "fav_recent",
          source: "favorites" as const,
          order: "recent" as const,
          withinWeeks: 1,
        },
        { id: "lib_all", source: "library" as const, order: "random" as const, withinWeeks: null },
      ],
    };
    const saved = writeStoredShuffleConfig(storage, expected);
    expect(saved).toEqual(expected);
    expect(JSON.parse(storage.data.get(STORAGE_SHUFFLE_CONFIG) ?? "")).toEqual(expected);
    expect(readStoredShuffleConfig(storage)).toEqual(expected);

    const nowMs = 1_796_880_000_000;
    const tLib = makeTrack("lib", { sizeBytes: 1_000 });
    const tFav = makeTrack("fav", { sizeBytes: 1_000 });
    const ordered = shuffleTracksWithConfig([tLib, tFav], {
      config: saved,
      favoriteIds: new Set([tFav.id]),
      favoriteAddedAtMs: new Map([[tFav.id, nowMs - 1_000]]),
      seed: 42,
      nowMs,
    });
    expect(ordered[0]?.id).toBe(tFav.id);
  });

  it("parses and requests track metadata candidates and apply responses", async () => {
    const candidatePayload = {
      id: "itunes:123",
      source: "itunes",
      title: "Midnight City",
      artist: "M83",
      album: "Hurry Up, We're Dreaming",
      albumArtist: "M83",
      releaseYear: 2011,
      trackNumber: 2,
      discNumber: 1,
      durationMs: 243_000,
      releaseType: "album",
      isCompilation: false,
      isDeluxe: false,
      artworkUrl: "https://is1-ssl.mzstatic.com/image/thumb/x/1200x1200bb.jpg",
      artworkThumbUrl: "https://is1-ssl.mzstatic.com/image/thumb/x/200x200bb.jpg",
      score: 94.5,
    };
    const parsedCandidate = parseMetadataCandidate(candidatePayload);
    expect(parsedCandidate.album).toBe("Hurry Up, We're Dreaming");
    const parsedYoutubeCandidate = parseMetadataCandidate({
      ...candidatePayload,
      id: "youtube:dQw4w9WgXcQ",
      source: "youtube",
      artworkUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
      artworkThumbUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    });
    expect(parsedYoutubeCandidate.source).toBe("youtube");

    const candidatesPayload = {
      trackId: "trk_meta_1",
      query: "M83 Midnight City",
      current: {
        title: "Midnight City",
        artist: "M83",
        album: "Now That's What I Call Music! 41",
        isCompilation: true,
        compilationReason: "compilation-title-tier1",
      },
      candidates: [candidatePayload],
    };
    const parsedCandidates = parseTrackMetadataCandidatesResponse(candidatesPayload);
    expect(parsedCandidates.current.isCompilation).toBe(true);
    expect(parsedCandidates.candidates).toHaveLength(1);

    const updatedTrack = makeTrack("trk_meta_1", { sizeBytes: 12_345_678 });
    const applyPayload = {
      track: {
        ...updatedTrack,
        title: "Midnight City",
        artist: "M83",
        album: "Hurry Up, We're Dreaming",
      },
      cursor: 12,
      retaggedOnDisk: true,
      formatStatus: "retagged",
      metadataVerifiedAt: 1_796_880_123_000,
      metadataSource: "manual:itunes",
    };
    const parsedApply = parseApplyTrackMetadataResponse(applyPayload);
    expect(parsedApply.retaggedOnDisk).toBe(true);
    expect(parsedApply.formatStatus).toBe("retagged");

    const requests: Array<{
      url: string;
      method: string | undefined;
      body: unknown;
      headers: Record<string, string> | undefined;
    }> = [];
    const api = new GraceApiClient({
      getConnection: () => ({ serverUrl: "https://music.example.test", token: "tok_test" }),
      fetch: async (url, init) => {
        requests.push({
          url,
          method: init?.method,
          body: init?.body,
          headers: init?.headers,
        });
        if (url.endsWith("/metadata/candidates")) {
          return {
            ok: true,
            status: 200,
            json: async () => candidatesPayload,
            text: async () => JSON.stringify(candidatesPayload),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => applyPayload,
          text: async () => JSON.stringify(applyPayload),
        };
      },
    });

    const fetched = await api.fetchTrackMetadataCandidates("trk_meta_1", { query: "M83 Midnight" });
    expect(fetched.candidates[0]?.id).toBe("itunes:123");

    const applied = await api.applyTrackMetadata("trk_meta_1", {
      title: "Midnight City",
      artist: "M83",
      album: "Hurry Up, We're Dreaming",
      source: "manual:itunes",
    });
    expect(applied.track.album).toBe("Hurry Up, We're Dreaming");
    const expectedHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer tok_test",
    };
    expect(requests).toEqual([
      {
        url: "https://music.example.test/api/tracks/trk_meta_1/metadata/candidates",
        method: "POST",
        body: JSON.stringify({ query: "M83 Midnight" }),
        headers: expectedHeaders,
      },
      {
        url: "https://music.example.test/api/tracks/trk_meta_1/metadata/apply",
        method: "POST",
        body: JSON.stringify({
          title: "Midnight City",
          artist: "M83",
          album: "Hurry Up, We're Dreaming",
          source: "manual:itunes",
        }),
        headers: expectedHeaders,
      },
    ]);
  });

  it("resolves lyric translations by preferred locale without leaking unrelated languages", () => {
    const zhOnly = {
      translations: { zh: "如果我离开三个月" },
    };
    expect(resolveLyricTranslation(zhOnly, ["en-US"])).toBeUndefined();
    expect(resolveLyricTranslation(zhOnly, ["vi-VN"])).toBeUndefined();
    expect(resolveLyricTranslation(zhOnly, ["zh-CN"])).toBe("如果我离开三个月");
    expect(resolveLyricTranslation(zhOnly, ["zh-TW"])).toBe("如果我离开三个月");

    const multiLang = {
      translation: "Tell me your wish",
      translations: {
        en: "Tell me your wish",
        "zh-hans": "说出你的愿望",
        "zh-hant": "說出你的願望",
        vi: "Hãy nói điều ước của bạn",
      },
    };
    expect(resolveLyricTranslation(multiLang, ["en-US"])).toBe("Tell me your wish");
    expect(resolveLyricTranslation(multiLang, ["zh-CN"])).toBe("说出你的愿望");
    expect(resolveLyricTranslation(multiLang, ["zh-TW"])).toBe("說出你的願望");
    expect(resolveLyricTranslation(multiLang, ["vi-VN"])).toBe("Hãy nói điều ước của bạn");
    expect(resolveLyricTranslation(multiLang, ["ja-JP"])).toBeUndefined();

    expect(resolveLyricTranslation({ translations: { und: "Untagged line" } }, ["en-US"])).toBe(
      "Untagged line",
    );
    expect(resolveLyricTranslation({ translation: "Legacy line" }, ["en-US"])).toBe("Legacy line");
  });

  it("preserves timingSource when parsing lyrics documents", () => {
    const aligned = parseLyricsDocument({
      trackId: "trk_01",
      format: "elrc",
      timingSource: "aligned",
      lines: [{ startMs: 0, endMs: 1_000, text: "hello", words: [] }],
    });
    expect(aligned.timingSource).toBe("aligned");

    const provider = parseLyricsDocument({
      trackId: "trk_02",
      format: "ttml",
      timingSource: "provider",
      lines: [{ startMs: 0, endMs: 1_000, text: "hello", words: [] }],
    });
    expect(provider.timingSource).toBe("provider");

    const omitted = parseLyricsDocument({
      trackId: "trk_03",
      format: "lrc",
      timingSource: null,
      lines: [{ startMs: 0, endMs: 1_000, text: "hello", words: [] }],
    });
    expect(omitted.timingSource).toBeUndefined();

    expect(() =>
      parseLyricsDocument({
        trackId: "trk_04",
        format: "elrc",
        timingSource: "invalid",
        lines: [],
      }),
    ).toThrow("Invalid lyrics document");
  });

  it("requests sync events at the server page limit by default and forwards playedAtMs", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const api = new GraceApiClient({
      getConnection: () => ({ serverUrl: "https://music.example.test", token: "tok_test" }),
      fetch: async (url, init) => {
        requests.push({
          url,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        if (url.includes("/api/sync/events")) {
          const body = {
            fromCursor: 5,
            cursor: 5,
            serverMaxCursor: 5,
            hasMore: false,
            events: [],
          };
          return {
            ok: true,
            status: 200,
            json: async () => body,
            text: async () => JSON.stringify(body),
          };
        }
        const body = {
          trackId: "trk_01",
          lastPlayedAtMs: 123_456,
          lastPositionMs: 1000,
          playCount: 1,
        };
        return {
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      },
    });
    const events = await api.syncEvents(5);
    expect(events.events).toEqual([]);
    await api.recordPlay(TrackId.make("trk_01"), 1000, 123_456);
    expect(requests.map((request) => request.url)).toEqual([
      "https://music.example.test/api/sync/events?cursor=5&limit=2000",
      "https://music.example.test/api/history/play",
    ]);
    expect(requests[1]?.body).toEqual({
      trackId: "trk_01",
      positionMs: 1000,
      playedAtMs: 123_456,
    });
  });

  it("parses artist detail and album metadata responses and degrades cleanly on errors", async () => {
    const artistPayload = {
      name: "Nadia Vance",
      bio: "Composer and producer.",
      topSongs: [{ title: "Glass Meridian", inLibrary: true, libraryTrackId: "trk_1" }],
      discography: [{ title: "Glass Meridian", year: 2024, type: "album", inLibrary: true }],
      similarArtists: [{ name: "Ryuji Sato", inLibrary: false }],
    };
    const albumPayload = {
      artist: "Nadia Vance",
      album: "Glass Meridian",
      releaseDate: "2024-10-18",
      label: "4AD",
    };

    expect(parseArtistDetailResponse(artistPayload).name).toBe("Nadia Vance");
    expect(parseAlbumMetadataResponse(albumPayload).label).toBe("4AD");

    const client = new GraceApiClient({
      getConnection: () => ({ serverUrl: "https://music.example.test", token: "tok_123" }),
      fetch: async (url) => {
        if (url.includes("/api/artists/")) {
          return {
            ok: true,
            status: 200,
            json: async () => artistPayload,
            text: async () => JSON.stringify(artistPayload),
          };
        }
        if (url.includes("/api/albums/metadata")) {
          return {
            ok: true,
            status: 200,
            json: async () => albumPayload,
            text: async () => JSON.stringify(albumPayload),
          };
        }
        throw new Error("offline");
      },
    });

    const artist = await client.getArtistDetail("Nadia Vance");
    expect(artist?.discography[0]?.title).toBe("Glass Meridian");
    const album = await client.getAlbumMetadata("Nadia Vance", "Glass Meridian");
    expect(album?.releaseDate).toBe("2024-10-18");

    const offlineClient = new GraceApiClient({
      getConnection: () => ({ serverUrl: "https://music.example.test", token: "tok_123" }),
      fetch: async () => {
        throw new Error("network down");
      },
    });
    expect(await offlineClient.getArtistDetail("Nadia Vance")).toBeNull();
    expect(await offlineClient.getAlbumMetadata("Nadia Vance", "Glass Meridian")).toBeNull();
  });
});

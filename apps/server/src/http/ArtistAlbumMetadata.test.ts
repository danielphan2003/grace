// @effect-diagnostics effectFnOpportunity:off -- Route tests issue concrete HTTP requests against the wired GraceHttpApi routes.
import { decodeAlbumMetadataResponse, decodeArtistDetailResponse } from "@grace/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as HttpRouter from "effect/http/HttpRouter";

import {
  fetchAlbumMetadata,
  fetchArtistMetadata,
  parseMetadataEnrichmentDeadlineMs,
  sanitizeExternalImageUrl,
} from "../acquisition/ArtistAlbumMetadata.ts";
import { getAlbumMetadata, getArtistDetail } from "./GraceOperations.ts";
import * as MetadataRefresh from "./MetadataRefresh.ts";
import {
  closeLoopbackServer,
  makeTestHttpLayer,
  makeTestServicesLayer,
  serverUrl,
  startLoopbackServer,
} from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";

type WebHandler = Pick<ReturnType<typeof HttpRouter.toWebHandler>, "handler">;

const webRequest = (
  webHandler: WebHandler,
  path: string,
  init?: RequestInit,
): Effect.Effect<Response> =>
  Effect.promise(() =>
    webHandler.handler(new Request(`http://grace.local${path}`, init), undefined as never),
  );

const responseJson = (response: Response): Effect.Effect<unknown> =>
  Effect.promise(() => response.json());

describe("Artist and Album metadata aggregation and routes", () => {
  it("sanitizes external image URLs against trusted hosts only", () => {
    expect(sanitizeExternalImageUrl("https://is1-ssl.mzstatic.com/image/thumb/a.jpg")).toBe(
      "https://is1-ssl.mzstatic.com/image/thumb/a.jpg",
    );
    expect(sanitizeExternalImageUrl("https://cdns-images.dzcdn.net/images/artist/1.jpg")).toBe(
      "https://cdns-images.dzcdn.net/images/artist/1.jpg",
    );
    expect(sanitizeExternalImageUrl("https://lh3.googleusercontent.com/portrait=w600")).toBe(
      "https://lh3.googleusercontent.com/portrait=w600",
    );
    expect(
      sanitizeExternalImageUrl("http://is1-ssl.mzstatic.com/image/thumb/a.jpg"),
    ).toBeUndefined();
    expect(sanitizeExternalImageUrl("https://evil.example.com/ssrf.jpg")).toBeUndefined();
    expect(sanitizeExternalImageUrl("http://127.0.0.1:8080/internal")).toBeUndefined();
  });

  it("does not fall back to a generic Wikipedia article when MusicBrainz has no artist match", async () => {
    const requestedUrls: Array<string> = [];
    const fakeFetch = (async (input: string | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.startsWith("https://musicbrainz.org/ws/2/artist/")) {
        return new Response(JSON.stringify({ artists: [] }), { status: 200 });
      }
      if (url.includes("wikipedia.org")) {
        return new Response(JSON.stringify({ extract: "June is the sixth month of the year." }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const metadata = await fetchArtistMetadata("june", { fetchImpl: fakeFetch });
    expect(metadata.bio).toBeUndefined();
    expect(requestedUrls.some((url) => url.includes("wikipedia.org"))).toBe(false);
  });

  it("still merges MusicBrainz biography, origin, and genres when enrichment is fast", async () => {
    const fakeFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith("https://musicbrainz.org/ws/2/artist/?")) {
        return new Response(
          JSON.stringify({
            artists: [
              {
                id: "mb-daft-punk",
                name: "Daft Punk",
                "begin-area": { name: "Paris" },
                area: { name: "Île-de-France" },
                "life-span": { begin: "1993" },
                tags: [
                  { name: "electronic", count: 8 },
                  { name: "house", count: 4 },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://musicbrainz.org/ws/2/artist/mb-daft-punk")) {
        return new Response(
          JSON.stringify({
            relations: [{ url: { resource: "https://en.wikipedia.org/wiki/Daft_Punk" } }],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://en.wikipedia.org/api/rest_v1/page/summary/Daft_Punk")) {
        return new Response(
          JSON.stringify({
            type: "standard",
            extract: "Daft Punk were a French electronic music duo.",
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://musicbrainz.org/ws/2/release/?")) {
        return new Response(
          JSON.stringify({
            releases: [
              {
                date: "2013-05-17",
                "label-info": [{ label: { name: "Columbia" } }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://en.wikipedia.org/api/rest_v1/page/summary/")) {
        return new Response(
          JSON.stringify({
            type: "standard",
            extract: "Random Access Memories is the fourth studio album by Daft Punk.",
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const artist = await fetchArtistMetadata("Daft Punk", { fetchImpl: fakeFetch });
    expect(artist.bio).toBe("Daft Punk were a French electronic music duo.");
    expect(artist.origin).toBe("Paris, Île-de-France");
    expect(artist.activeSince).toBe("Since 1993");
    expect(artist.genres).toEqual(["Electronic", "House"]);
    expect(artist.enrichmentPending).toBeUndefined();

    const album = await fetchAlbumMetadata("Daft Punk", "Random Access Memories", {
      fetchImpl: fakeFetch,
    });
    expect(album.releaseDate).toBe("2013-05-17");
    expect(album.label).toBe("Columbia");
    expect(album.note).toContain("fourth studio album");
    expect(album.enrichmentPending).toBeUndefined();
  });

  it("returns primary artist metadata within the deadline when MusicBrainz hangs for 8s", async () => {
    let mbAborted = false;
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://musicbrainz.org/")) {
        // MusicBrainz hangs past the enrichment deadline until the request is aborted.
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal ?? undefined;
          const onAbort = () => {
            mbAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          };
          if (signal === undefined) reject(new Error("missing abort signal"));
          else if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (url.startsWith("https://api.deezer.com/search/artist")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 7,
                name: "Daft Punk",
                picture_xl: "https://e-cdns-images.dzcdn.net/images/artist/daft.jpg",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.deezer.com/artist/7/top?limit=10") {
        return new Response(
          JSON.stringify({
            data: [
              { title: "Get Lucky", duration: 369, album: { title: "Random Access Memories" } },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.deezer.com/artist/7/albums?limit=40") {
        return new Response(
          JSON.stringify({
            data: [
              { title: "Random Access Memories", release_date: "2013-05-17", record_type: "album" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.deezer.com/artist/7/related?limit=12") {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const metadata = await fetchArtistMetadata("Daft Punk", {
      fetchImpl: fakeFetch,
      enrichmentDeadlineMs: 25,
    });
    expect(metadata.name).toBe("Daft Punk");
    expect(metadata.portraitUrl).toBe("https://e-cdns-images.dzcdn.net/images/artist/daft.jpg");
    expect(metadata.topSongs.map((song) => song.title)).toEqual(["Get Lucky"]);
    expect(metadata.bio).toBeUndefined();
    expect(metadata.origin).toBeUndefined();
    expect(metadata.enrichmentPending).toBe(true);
    expect(mbAborted).toBe(true);
  });

  it("returns primary album metadata within the deadline when MusicBrainz hangs for 8s", async () => {
    let mbAborted = false;
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://musicbrainz.org/")) {
        // MusicBrainz hangs past the enrichment deadline until the request is aborted.
        return await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal ?? undefined;
          const onAbort = () => {
            mbAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          };
          if (signal === undefined) reject(new Error("missing abort signal"));
          else if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (url.startsWith("https://api.deezer.com/search/album")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 99,
                title: "Random Access Memories",
                cover_xl: "https://e-cdns-images.dzcdn.net/images/cover/ram-xl.jpg",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.deezer.com/album/99") {
        return new Response(JSON.stringify({ release_date: "2013-05-17", label: "Columbia" }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const album = await fetchAlbumMetadata("Daft Punk", "Random Access Memories", {
      fetchImpl: fakeFetch,
      enrichmentDeadlineMs: 25,
    });
    expect(album.releaseDate).toBe("2013-05-17");
    expect(album.label).toBe("Columbia");
    expect(album.coverUrl).toBe("https://e-cdns-images.dzcdn.net/images/cover/ram-xl.jpg");
    expect(album.note).toBeUndefined();
    expect(album.enrichmentPending).toBe(true);
    expect(mbAborted).toBe(true);
  });

  it("aggregates artist and album metadata with graceful partial degradation", async () => {
    const fakeFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith("https://api.deezer.com/search/artist")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 42,
                name: "Nadia Vance",
                picture_xl: "https://e-cdns-images.dzcdn.net/images/artist/nadia-xl.jpg",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.deezer.com/artist/42/top?limit=10") {
        return new Response(
          JSON.stringify({
            data: [
              {
                title: "Glass Meridian",
                duration: 278,
                album: {
                  title: "Glass Meridian",
                  cover_big: "https://e-cdns-images.dzcdn.net/images/cover/gm.jpg",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.deezer.com/artist/42/albums?limit=40") {
        return new Response(
          JSON.stringify({
            data: [
              {
                title: "Glass Meridian",
                release_date: "2024-10-18",
                record_type: "album",
                cover_xl: "https://e-cdns-images.dzcdn.net/images/cover/gm-xl.jpg",
              },
              {
                title: "Winter Tape",
                release_date: "2021-12-01",
                record_type: "ep",
                cover_xl: "https://e-cdns-images.dzcdn.net/images/cover/wt-xl.jpg",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.deezer.com/artist/42/related?limit=12") {
        return new Response(
          JSON.stringify({
            data: [
              {
                name: "Ryuji Sato",
                picture_medium: "https://e-cdns-images.dzcdn.net/images/artist/ryuji.jpg",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://musicbrainz.org/ws/2/artist/")) {
        // Simulate MusicBrainz partial outage to verify graceful degradation.
        return new Response("service unavailable", { status: 503 });
      }
      if (url.startsWith("https://itunes.apple.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                artistName: "Nadia Vance",
                collectionName: "Glass Meridian",
                releaseDate: "2024-10-18T07:00:00Z",
                trackCount: 11,
                primaryGenreName: "Ambient",
                copyright: "℗ 2024 4AD",
                artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/gm/100x100bb.jpg",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://en.wikipedia.org/api/rest_v1/page/summary/")) {
        return new Response(
          JSON.stringify({
            type: "standard",
            extract: "Glass Meridian is the fourth studio album by Nadia Vance.",
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const artist = await fetchArtistMetadata("Nadia Vance", {
      fetchImpl: fakeFetch,
      youtubeArtist: async () => ({
        name: "Nadia Vance",
        portraitUrl: "https://lh3.googleusercontent.com/nadia-portrait=w1200",
        monthlyListeners: "1.4M monthly listeners",
        topSongs: [],
        discography: [],
        similarArtists: [],
      }),
      nowMs: () => 1_796_880_000_000,
    });

    expect(artist.name).toBe("Nadia Vance");
    expect(artist.portraitUrl).toBe("https://lh3.googleusercontent.com/nadia-portrait=w1200");
    expect(artist.monthlyListeners).toBe("1.4M monthly listeners");
    expect(artist.genres).toEqual(["Ambient"]);
    expect(artist.topSongs).toHaveLength(1);
    expect(artist.discography.map((d) => d.title)).toEqual(["Glass Meridian", "Winter Tape"]);
    expect(artist.discography[0]?.trackCount).toBe(11);
    expect(artist.similarArtists.map((s) => s.name)).toEqual(["Ryuji Sato"]);

    const album = await fetchAlbumMetadata("Nadia Vance", "Glass Meridian", {
      fetchImpl: fakeFetch,
      nowMs: () => 1_796_880_000_000,
    });
    expect(album.releaseDate).toBe("2024-10-18");
    expect(album.label).toBe("4AD");
    expect(album.note).toContain("fourth studio album");
    expect(album.coverUrl).toBe("https://is1-ssl.mzstatic.com/image/thumb/gm/600x600bb.jpg");
  });

  it.effect(
    "serves GET /api/artists/:name and GET /api/albums/metadata with SQLite caching and local library merge",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => {
          let artistHits = 0;
          let albumHits = 0;
          return startLoopbackServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (url.pathname === "/artist/metadata") {
              artistHits += 1;
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  name: url.searchParams.get("name") ?? "Erid Ensemble",
                  portraitUrl: "https://lh3.googleusercontent.com/erid=w800",
                  bio: "Chamber acoustic ensemble.",
                  origin: "Kyoto, Japan",
                  activeSince: "Since 2018",
                  monthlyListeners: "420K monthly listeners",
                  genres: ["Chamber", "Ambient"],
                  topSongs: [
                    { title: "Grace Note", album: "Tau Ceti Sessions", durationMs: 245_000 },
                    { title: "External Song", album: "Other Album", durationMs: 200_000 },
                  ],
                  discography: [
                    {
                      title: "Tau Ceti Sessions",
                      year: 2024,
                      type: "album",
                      trackCount: 8,
                    },
                    {
                      title: "Orbit EP",
                      year: 2022,
                      type: "ep",
                      trackCount: 4,
                    },
                  ],
                  similarArtists: [{ name: "Sora Takahashi" }, { name: "erid ensemble" }],
                  fetchedAtMs: 1_796_880_000_000,
                }),
              );
              return;
            }
            if (url.pathname === "/album/metadata") {
              albumHits += 1;
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  artist: url.searchParams.get("artist") ?? "Erid Ensemble",
                  album: url.searchParams.get("album") ?? "Tau Ceti Sessions",
                  releaseDate: "2024-06-14",
                  label: "Tau Records",
                  note: "Recorded live in Kyoto.",
                  fetchedAtMs: 1_796_880_000_000,
                }),
              );
              return;
            }
            res.writeHead(404);
            res.end();
          }).then((server) => ({
            server,
            getArtistHits: () => artistHits,
            getAlbumHits: () => albumHits,
          }));
        }),
        ({ server, getArtistHits, getAlbumHits }) =>
          Effect.acquireUseRelease(
            Effect.sync(() =>
              HttpRouter.toWebHandler(
                makeTestHttpLayer({
                  acquisitionUrl: Option.some(serverUrl(server)),
                }),
              ),
            ),
            (webHandler) =>
              Effect.gen(function* () {
                // Scan fixture tracks so "Erid Ensemble" / "Grace Note" / "Tau Ceti Sessions" are in library.
                const scanRes = yield* webRequest(webHandler, "/api/scan", { method: "POST" });
                expect(scanRes.status).toBe(200);

                const firstArtistRes = yield* webRequest(
                  webHandler,
                  `/api/artists/${encodeURIComponent("Erid Ensemble")}`,
                );
                expect(firstArtistRes.status).toBe(200);
                const firstArtist = yield* decodeArtistDetailResponse(
                  yield* responseJson(firstArtistRes),
                );
                expect(firstArtist.name).toBe("Erid Ensemble");
                expect(firstArtist.bio).toBe("Chamber acoustic ensemble.");
                expect(firstArtist.topSongs[0]?.inLibrary).toBe(true);
                expect(firstArtist.topSongs[0]?.libraryTrackId).toBeDefined();
                expect(firstArtist.topSongs[1]?.inLibrary).toBe(false);
                const tauAlbum = firstArtist.discography.find(
                  (d) => d.title === "Tau Ceti Sessions",
                );
                const orbitEp = firstArtist.discography.find((d) => d.title === "Orbit EP");
                expect(tauAlbum?.inLibrary).toBe(true);
                expect(orbitEp?.inLibrary).toBe(false);
                expect(firstArtist.similarArtists).toEqual([
                  { name: "Sora Takahashi", inLibrary: false },
                  { name: "erid ensemble", inLibrary: true },
                ]);
                expect(getArtistHits()).toBe(1);

                // Second request hits SQLite cache without calling acquisition again.
                const secondArtistRes = yield* webRequest(
                  webHandler,
                  `/api/artists/${encodeURIComponent("Erid Ensemble")}`,
                );
                expect(secondArtistRes.status).toBe(200);
                expect(getArtistHits()).toBe(1);

                const firstAlbumRes = yield* webRequest(
                  webHandler,
                  `/api/albums/metadata?artist=${encodeURIComponent("Erid Ensemble")}&album=${encodeURIComponent("Tau Ceti Sessions")}`,
                );
                expect(firstAlbumRes.status).toBe(200);
                const firstAlbum = yield* decodeAlbumMetadataResponse(
                  yield* responseJson(firstAlbumRes),
                );
                expect(firstAlbum.releaseDate).toBe("2024-06-14");
                expect(firstAlbum.label).toBe("Tau Records");
                expect(firstAlbum.note).toBe("Recorded live in Kyoto.");
                expect(getAlbumHits()).toBe(1);

                // Second album request hits SQLite cache.
                const secondAlbumRes = yield* webRequest(
                  webHandler,
                  `/api/albums/metadata?artist=${encodeURIComponent("Erid Ensemble")}&album=${encodeURIComponent("Tau Ceti Sessions")}`,
                );
                expect(secondAlbumRes.status).toBe(200);
                expect(getAlbumHits()).toBe(1);
              }),
            (webHandler) => Effect.promise(() => webHandler.dispose()),
          ),
        ({ server }) => Effect.promise(() => closeLoopbackServer(server)),
      ),
  );

  it.effect(
    "returns cached partial metadata and refreshes enriched metadata once in the background",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(async () => {
          let artistHits = 0;
          let fullArtistHits = 0;
          let albumHits = 0;
          let fullAlbumHits = 0;
          let releaseArtist!: () => void;
          let markArtistStarted!: () => void;
          let releaseAlbum!: () => void;
          let markAlbumStarted!: () => void;
          const artistGate = new Promise<void>((resolve) => {
            releaseArtist = resolve;
          });
          const artistStarted = new Promise<void>((resolve) => {
            markArtistStarted = resolve;
          });
          const albumGate = new Promise<void>((resolve) => {
            releaseAlbum = resolve;
          });
          const albumStarted = new Promise<void>((resolve) => {
            markAlbumStarted = resolve;
          });
          const server = await startLoopbackServer(async (req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (url.pathname === "/artist/metadata") {
              const full = url.searchParams.get("enrichment") === "full";
              if (full) {
                fullArtistHits += 1;
                markArtistStarted();
                await artistGate;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    name: url.searchParams.get("name") ?? "Erid Ensemble",
                    portraitUrl: "https://lh3.googleusercontent.com/erid=w800",
                    bio: "Background enrichment bio.",
                    origin: "Kyoto, Japan",
                    genres: ["Chamber", "Ambient"],
                    topSongs: [],
                    discography: [],
                    similarArtists: [],
                    fetchedAtMs: 1_796_880_000_000,
                  }),
                );
                return;
              }
              artistHits += 1;
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  name: url.searchParams.get("name") ?? "Erid Ensemble",
                  portraitUrl: "https://lh3.googleusercontent.com/erid=w800",
                  topSongs: [{ title: "Grace Note", album: "Tau Ceti Sessions" }],
                  discography: [{ title: "Tau Ceti Sessions", type: "album" }],
                  similarArtists: [],
                  fetchedAtMs: 1_796_880_000_000,
                  enrichmentPending: true,
                }),
              );
              return;
            }
            if (url.pathname === "/album/metadata") {
              const full = url.searchParams.get("enrichment") === "full";
              if (full) {
                fullAlbumHits += 1;
                markAlbumStarted();
                await albumGate;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    artist: url.searchParams.get("artist") ?? "Erid Ensemble",
                    album: url.searchParams.get("album") ?? "Tau Ceti Sessions",
                    releaseDate: "2024-06-14",
                    label: "Tau Records",
                    note: "Background album note.",
                    fetchedAtMs: 1_796_880_000_000,
                  }),
                );
                return;
              }
              albumHits += 1;
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  artist: url.searchParams.get("artist") ?? "Erid Ensemble",
                  album: url.searchParams.get("album") ?? "Tau Ceti Sessions",
                  releaseDate: "2024-06-14",
                  label: "Tau Records",
                  fetchedAtMs: 1_796_880_000_000,
                  enrichmentPending: true,
                }),
              );
              return;
            }
            res.writeHead(404);
            res.end();
          });
          return {
            server,
            getArtistHits: () => artistHits,
            getFullArtistHits: () => fullArtistHits,
            getAlbumHits: () => albumHits,
            getFullAlbumHits: () => fullAlbumHits,
            artistStarted,
            albumStarted,
            releaseArtist: () => releaseArtist(),
            releaseAlbum: () => releaseAlbum(),
          };
        }),
        (fixture) => {
          const layer = makeTestServicesLayer({
            acquisitionUrl: Option.some(serverUrl(fixture.server)),
          });
          return Effect.gen(function* () {
            const metadataRefresh = yield* MetadataRefresh.MetadataRefresh;
            const firstArtist = yield* getArtistDetail("Erid Ensemble");
            expect(firstArtist.bio).toBeUndefined();
            expect(firstArtist.portraitUrl).toBe("https://lh3.googleusercontent.com/erid=w800");
            yield* Effect.promise(() => fixture.artistStarted);
            for (let i = 0; i < 3; i += 1) {
              const duplicate = yield* getArtistDetail("Erid Ensemble");
              expect(duplicate.bio).toBeUndefined();
            }
            expect(fixture.getArtistHits()).toBe(1);
            expect(fixture.getFullArtistHits()).toBe(1);
            fixture.releaseArtist();
            yield* metadataRefresh.drain;
            const refreshed = yield* getArtistDetail("Erid Ensemble");
            expect(refreshed.bio).toBe("Background enrichment bio.");
            expect(refreshed.origin).toBe("Kyoto, Japan");
            expect(refreshed.genres).toEqual(["Chamber", "Ambient"]);
            expect(fixture.getArtistHits()).toBe(1);
            expect(fixture.getFullArtistHits()).toBe(1);

            const firstAlbum = yield* getAlbumMetadata("Erid Ensemble", "Tau Ceti Sessions");
            expect(firstAlbum.note).toBeUndefined();
            yield* Effect.promise(() => fixture.albumStarted);
            const duplicateAlbum = yield* getAlbumMetadata("Erid Ensemble", "Tau Ceti Sessions");
            expect(duplicateAlbum.note).toBeUndefined();
            expect(fixture.getAlbumHits()).toBe(1);
            expect(fixture.getFullAlbumHits()).toBe(1);
            fixture.releaseAlbum();
            yield* metadataRefresh.drain;
            const refreshedAlbum = yield* getAlbumMetadata("Erid Ensemble", "Tau Ceti Sessions");
            expect(refreshedAlbum.note).toBe("Background album note.");
            expect(fixture.getAlbumHits()).toBe(1);
            expect(fixture.getFullAlbumHits()).toBe(1);
          }).pipe(Effect.provide(layer));
        },
        (fixture) => Effect.promise(() => closeLoopbackServer(fixture.server)),
      ),
  );

  it.effect("bounds concurrent background metadata refreshes", () =>
    Effect.acquireUseRelease(
      Effect.promise(async () => {
        let artistHits = 0;
        let fullHits = 0;
        let releaseAll!: () => void;
        let markFourStarted!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseAll = resolve;
        });
        const fourStarted = new Promise<void>((resolve) => {
          markFourStarted = resolve;
        });
        const server = await startLoopbackServer(async (req, res) => {
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          if (url.pathname !== "/artist/metadata") {
            res.writeHead(404);
            res.end();
            return;
          }
          const name = url.searchParams.get("name") ?? "Artist";
          if (url.searchParams.get("enrichment") === "full") {
            fullHits += 1;
            if (fullHits === 4) markFourStarted();
            await gate;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                name,
                bio: "Enriched.",
                topSongs: [],
                discography: [],
                similarArtists: [],
                fetchedAtMs: 1_796_880_000_000,
              }),
            );
            return;
          }
          artistHits += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              name,
              topSongs: [],
              discography: [],
              similarArtists: [],
              fetchedAtMs: 1_796_880_000_000,
              enrichmentPending: true,
            }),
          );
        });
        return {
          server,
          fourStarted,
          releaseAll: () => releaseAll(),
          getArtistHits: () => artistHits,
          getFullHits: () => fullHits,
        };
      }),
      (fixture) => {
        const layer = makeTestServicesLayer({
          acquisitionUrl: Option.some(serverUrl(fixture.server)),
        });
        return Effect.gen(function* () {
          const metadataRefresh = yield* MetadataRefresh.MetadataRefresh;
          for (let i = 0; i < 6; i += 1) {
            const artist = yield* getArtistDetail(`Artist ${i}`);
            expect(artist.name).toBe(`Artist ${i}`);
          }
          yield* Effect.promise(() => fixture.fourStarted);
          expect(fixture.getArtistHits()).toBe(6);
          expect(fixture.getFullHits()).toBe(4);
          fixture.releaseAll();
          yield* metadataRefresh.drain;
          expect(fixture.getFullHits()).toBe(4);
        }).pipe(Effect.provide(layer));
      },
      (fixture) => Effect.promise(() => closeLoopbackServer(fixture.server)),
    ),
  );

  it.effect("aborts an in-flight background metadata refresh on layer shutdown", () =>
    Effect.gen(function* () {
      let markStarted = () => {};
      const fullStarted = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let markAborted = () => {};
      const requestAborted = new Promise<void>((resolve) => {
        markAborted = resolve;
      });
      let releaseFull = () => {};
      const gate = new Promise<void>((resolve) => {
        releaseFull = resolve;
      });
      const server = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startLoopbackServer(async (req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (url.pathname !== "/artist/metadata") {
              res.writeHead(404);
              res.end();
              return;
            }
            const name = url.searchParams.get("name") ?? "Shutdown Artist";
            if (url.searchParams.get("enrichment") === "full") {
              res.once("close", () => {
                if (!res.writableEnded) markAborted();
              });
              markStarted();
              await gate;
              if (!res.destroyed && !res.writableEnded) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    name,
                    bio: "Late bio",
                    topSongs: [],
                    discography: [],
                    similarArtists: [],
                    fetchedAtMs: 1_796_880_000_000,
                  }),
                );
              }
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                name,
                topSongs: [],
                discography: [],
                similarArtists: [],
                fetchedAtMs: 1_796_880_000_000,
                enrichmentPending: true,
              }),
            );
          }),
        ),
        (instance) =>
          Effect.promise(() => {
            releaseFull();
            return closeLoopbackServer(instance);
          }),
      );
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void).pipe(Effect.ignore));
      const layer = makeTestServicesLayer({
        acquisitionUrl: Option.some(serverUrl(server)),
      });
      const context = yield* Layer.buildWithScope(layer, scope);
      const metadataRefresh = Context.get(context, MetadataRefresh.MetadataRefresh);
      const artist = yield* Effect.provide(getArtistDetail("Shutdown Artist"), context);
      expect(artist.bio).toBeUndefined();
      yield* Effect.promise(() => fullStarted);
      yield* Scope.close(scope, Exit.void);
      yield* Effect.promise(() => requestAborted);
      expect(yield* metadataRefresh.schedule("after-shutdown", Effect.void)).toBe(false);
      yield* metadataRefresh.drain;
    }),
  );

  it("validates metadata enrichment deadline configuration", () => {
    expect(parseMetadataEnrichmentDeadlineMs(undefined)).toBe(1_200);
    expect(parseMetadataEnrichmentDeadlineMs("  ")).toBe(1_200);
    expect(parseMetadataEnrichmentDeadlineMs("0")).toBe(Number.POSITIVE_INFINITY);
    expect(parseMetadataEnrichmentDeadlineMs(" 0.0 ")).toBe(Number.POSITIVE_INFINITY);
    expect(parseMetadataEnrichmentDeadlineMs("250")).toBe(250);
    expect(parseMetadataEnrichmentDeadlineMs("1.5e3")).toBe(1_500);
    expect(parseMetadataEnrichmentDeadlineMs("-5")).toBe(1_200);
    expect(parseMetadataEnrichmentDeadlineMs("NaN")).toBe(1_200);
    expect(parseMetadataEnrichmentDeadlineMs("Infinity")).toBe(1_200);
    expect(parseMetadataEnrichmentDeadlineMs("0x10")).toBe(1_200);
    expect(parseMetadataEnrichmentDeadlineMs("99999999999")).toBe(1_200);
  });

  it("degrades safely when primary or enrichment fetches fail or throw", async () => {
    const okEmpty = (async () =>
      new Response(JSON.stringify({}), { status: 200 })) as unknown as typeof fetch;
    const syncThrowingYoutube = await fetchArtistMetadata("Sync Artist", {
      fetchImpl: okEmpty,
      youtubeArtist: () => {
        throw new Error("sync youtube failure");
      },
    });
    expect(syncThrowingYoutube.name).toBe("Sync Artist");

    const rejectingMusicBrainz = (async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith("https://musicbrainz.org/")) throw new Error("network down");
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;
    const failedArtist = await fetchArtistMetadata("Reject Artist", {
      fetchImpl: rejectingMusicBrainz,
      enrichmentDeadlineMs: Number.NaN,
      enrichmentProviderTimeoutMs: Number.NaN,
    });
    expect(failedArtist.enrichmentPending).toBe(true);
    const failedAlbum = await fetchAlbumMetadata("Reject Artist", "Reject Album", {
      fetchImpl: rejectingMusicBrainz,
    });
    expect(failedAlbum.enrichmentPending).toBe(true);
  });

  it("aborts enrichment at the deadline and stops sequential provider calls", async () => {
    let musicBrainzCalls = 0;
    const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith("https://musicbrainz.org/")) {
        return new Response("not found", { status: 404 });
      }
      musicBrainzCalls += 1;
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal ?? undefined;
        const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (signal === undefined) reject(new Error("missing abort signal"));
        else if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
    }) as typeof fetch;
    const metadata = await fetchArtistMetadata("Deadline Artist", {
      fetchImpl: fakeFetch,
      enrichmentDeadlineMs: 25,
      enrichmentProviderTimeoutMs: 1_000,
    });
    expect(metadata.enrichmentPending).toBe(true);
    expect(musicBrainzCalls).toBe(1);
  });

  it.effect(
    "preserves cached metadata and backs off when background refresh stays pending or fails",
    () =>
      Effect.gen(function* () {
        const t0 = 1_800_000_000_000;
        let fullHits = 0;
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startLoopbackServer((req, res) => {
              const url = new URL(req.url ?? "/", "http://127.0.0.1");
              if (url.pathname !== "/artist/metadata") {
                res.writeHead(404);
                res.end();
                return;
              }
              const name = url.searchParams.get("name") ?? "Backoff Artist";
              if (url.searchParams.get("enrichment") === "full") {
                fullHits += 1;
                if (fullHits === 3) {
                  res.writeHead(500, { "content-type": "application/json" });
                  res.end(JSON.stringify({ error: "upstream down" }));
                  return;
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    name,
                    ...(fullHits >= 4 ? { bio: "Recovered bio" } : { enrichmentPending: true }),
                    topSongs: [],
                    discography: [],
                    similarArtists: [],
                    fetchedAtMs: t0,
                  }),
                );
                return;
              }
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  name,
                  portraitUrl: "https://lh3.googleusercontent.com/backoff=w800",
                  topSongs: [],
                  discography: [],
                  similarArtists: [],
                  fetchedAtMs: t0,
                  enrichmentPending: true,
                }),
              );
            }),
          ),
          (instance) => Effect.promise(() => closeLoopbackServer(instance)),
        );
        const layer = makeTestServicesLayer({
          acquisitionUrl: Option.some(serverUrl(server)),
        });
        yield* Effect.gen(function* () {
          const metadataRefresh = yield* MetadataRefresh.MetadataRefresh;
          yield* TestClock.setTime(t0);
          expect((yield* getArtistDetail("Backoff Artist")).bio).toBeUndefined();
          yield* metadataRefresh.drain;
          expect(fullHits).toBe(1);

          yield* TestClock.setTime(t0 + 30_000);
          expect((yield* getArtistDetail("Backoff Artist")).bio).toBeUndefined();
          expect(fullHits).toBe(1);

          yield* TestClock.setTime(t0 + 61_000);
          expect((yield* getArtistDetail("Backoff Artist")).bio).toBeUndefined();
          yield* metadataRefresh.drain;
          expect(fullHits).toBe(2);

          yield* TestClock.setTime(t0 + 100_000);
          expect((yield* getArtistDetail("Backoff Artist")).bio).toBeUndefined();
          expect(fullHits).toBe(2);

          yield* TestClock.setTime(t0 + 122_000);
          expect((yield* getArtistDetail("Backoff Artist")).bio).toBeUndefined();
          yield* metadataRefresh.drain;
          expect(fullHits).toBe(3);

          yield* TestClock.setTime(t0 + 160_000);
          expect((yield* getArtistDetail("Backoff Artist")).bio).toBeUndefined();
          expect(fullHits).toBe(3);

          yield* TestClock.setTime(t0 + 183_000);
          expect((yield* getArtistDetail("Backoff Artist")).bio).toBeUndefined();
          yield* metadataRefresh.drain;
          expect(fullHits).toBe(4);
          expect((yield* getArtistDetail("Backoff Artist")).bio).toBe("Recovered bio");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("does not let stale concurrent artist responses overwrite newer cache", () =>
    Effect.gen(function* () {
      const t0 = 1_800_000_000_000;
      let calls = 0;
      let releaseFirst = () => {};
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let markFirstStarted = () => {};
      const firstStarted = new Promise<void>((resolve) => {
        markFirstStarted = resolve;
      });
      const server = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startLoopbackServer(async (req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (url.pathname !== "/artist/metadata") {
              res.writeHead(404);
              res.end();
              return;
            }
            calls += 1;
            const call = calls;
            if (call === 1) {
              markFirstStarted();
              await firstGate;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                name: url.searchParams.get("name") ?? "Stale Race",
                bio: call === 1 ? "Stale bio" : "Fresh bio",
                topSongs: [],
                discography: [],
                similarArtists: [],
                fetchedAtMs: t0,
              }),
            );
          }),
        ),
        (instance) =>
          Effect.promise(() => {
            releaseFirst();
            return closeLoopbackServer(instance);
          }),
      );
      const layer = makeTestServicesLayer({
        acquisitionUrl: Option.some(serverUrl(server)),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(t0);
        const firstFiber = yield* Effect.forkChild(getArtistDetail("Stale Race"));
        yield* Effect.promise(() => firstStarted);
        const second = yield* getArtistDetail("Stale Race");
        releaseFirst();
        expect(second.bio).toBe("Fresh bio");
        const first = yield* Fiber.join(firstFiber);
        expect(first.bio).toBe("Stale bio");
        const third = yield* getArtistDetail("Stale Race");
        expect(third.bio).toBe("Fresh bio");
        expect(calls).toBe(2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not let stale concurrent album responses overwrite newer cache", () =>
    Effect.gen(function* () {
      const t0 = 1_800_000_000_000;
      let calls = 0;
      let releaseFirst = () => {};
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let markFirstStarted = () => {};
      const firstStarted = new Promise<void>((resolve) => {
        markFirstStarted = resolve;
      });
      const server = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startLoopbackServer(async (req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (url.pathname !== "/album/metadata") {
              res.writeHead(404);
              res.end();
              return;
            }
            calls += 1;
            const call = calls;
            if (call === 1) {
              markFirstStarted();
              await firstGate;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                artist: url.searchParams.get("artist") ?? "Stale Artist",
                album: url.searchParams.get("album") ?? "Stale Album",
                note: call === 1 ? "Stale note" : "Fresh note",
                fetchedAtMs: t0,
              }),
            );
          }),
        ),
        (instance) =>
          Effect.promise(() => {
            releaseFirst();
            return closeLoopbackServer(instance);
          }),
      );
      const layer = makeTestServicesLayer({
        acquisitionUrl: Option.some(serverUrl(server)),
      });
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(t0);
        const firstFiber = yield* Effect.forkChild(getAlbumMetadata("Stale Artist", "Stale Album"));
        yield* Effect.promise(() => firstStarted);
        const second = yield* getAlbumMetadata("Stale Artist", "Stale Album");
        releaseFirst();
        expect(second.note).toBe("Fresh note");
        const first = yield* Fiber.join(firstFiber);
        expect(first.note).toBe("Stale note");
        const third = yield* getAlbumMetadata("Stale Artist", "Stale Album");
        expect(third.note).toBe("Fresh note");
        expect(calls).toBe(2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("degrades gracefully to local library tracks when acquisition is unavailable", () =>
    Effect.acquireUseRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          makeTestHttpLayer({
            acquisitionUrl: Option.none(),
          }),
        ),
      ),
      (webHandler) =>
        Effect.gen(function* () {
          const scanRes = yield* webRequest(webHandler, "/api/scan", { method: "POST" });
          expect(scanRes.status).toBe(200);

          const artistRes = yield* webRequest(
            webHandler,
            `/api/artists/${encodeURIComponent("Erid Ensemble")}`,
          );
          expect(artistRes.status).toBe(200);
          const artist = yield* decodeArtistDetailResponse(yield* responseJson(artistRes));
          expect(artist.name).toBe("Erid Ensemble");
          expect(artist.topSongs.length).toBeGreaterThan(0);
          expect(artist.topSongs.every((s) => s.inLibrary)).toBe(true);
          expect(artist.discography.length).toBeGreaterThan(0);
          expect(artist.discography.every((d) => d.inLibrary)).toBe(true);
          expect(artist.similarArtists).toEqual([]);

          const albumRes = yield* webRequest(
            webHandler,
            `/api/albums/metadata?artist=${encodeURIComponent("Erid Ensemble")}&album=${encodeURIComponent("Tau Ceti Sessions")}`,
          );
          expect(albumRes.status).toBe(200);
          const album = yield* decodeAlbumMetadataResponse(yield* responseJson(albumRes));
          expect(album.artist).toBe("Erid Ensemble");
          expect(album.album).toBe("Tau Ceti Sessions");
          expect(album.note).toBeUndefined();
        }),
      (webHandler) => Effect.promise(() => webHandler.dispose()),
    ),
  );
});

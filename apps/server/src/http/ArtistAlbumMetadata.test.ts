// @effect-diagnostics effectFnOpportunity:off -- Route tests issue concrete HTTP requests against the wired GraceHttpApi routes.
import { decodeAlbumMetadataResponse, decodeArtistDetailResponse } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";

import {
  fetchAlbumMetadata,
  fetchArtistMetadata,
  sanitizeExternalImageUrl,
} from "../acquisition/ArtistAlbumMetadata.ts";
import {
  closeLoopbackServer,
  makeTestHttpLayer,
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
        return new Response(
          JSON.stringify({ extract: "June is the sixth month of the year." }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const metadata = await fetchArtistMetadata("june", { fetchImpl: fakeFetch });
    expect(metadata.bio).toBeUndefined();
    expect(requestedUrls.some((url) => url.includes("wikipedia.org"))).toBe(false);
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

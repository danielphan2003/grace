// @effect-diagnostics effectFnOpportunity:off -- HTTP route tests issue concrete requests against the wired GraceHttpApi routes.
import {
  FavoriteMutationResponse,
  FavoritesResponse,
  decodeLyricsDocument,
  decodeMusicMemory,
  decodePlaybackQueueState,
  decodeScanSummary,
  decodeSyncDeltaResponse,
  decodeSyncEventsResponse,
  decodeTrackSearchResponse,
  decodeUserIdentity,
} from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { sanitizeApiRequestUrl } from "./Routes.ts";
import {
  closeLoopbackServer,
  makeTestHttpLayer,
  serverUrl,
  startLoopbackServer,
} from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";

type WebHandler = Pick<ReturnType<typeof HttpRouter.toWebHandler>, "handler">;

const adminHeaders = {
  "remote-user": "danie",
  "remote-name": "Daniel",
  "remote-groups": "admins",
};

const memberHeaders = {
  "remote-user": "katt",
  "remote-name": "Katt",
  "remote-groups": "music",
};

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

const decodeObjectRecord = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));
const decodeFavoriteMutation = Schema.decodeUnknownEffect(FavoriteMutationResponse);
const decodeFavoritesResponse = Schema.decodeUnknownEffect(FavoritesResponse);
const decodeFavoritesResponseOption = Schema.decodeUnknownOption(FavoritesResponse);
const LegacyFavoriteSyncEvent = Schema.TaggedStruct("FavoritesChanged", {
  cursor: Schema.Int,
  userId: Schema.NonEmptyString,
  trackIds: Schema.Array(Schema.NonEmptyString),
});
const decodeLegacyFavoriteSyncEventOption = Schema.decodeUnknownOption(LegacyFavoriteSyncEvent);

const responseRecord = (response: Response) =>
  Effect.flatMap(responseJson(response), decodeObjectRecord);

describe("GraceHttpApi routes", () => {
  it.effect("serves representative endpoints with conditional status and legacy error shapes", () =>
    Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(makeTestHttpLayer())),
      (webHandler) =>
        Effect.gen(function* () {
          const healthRes = yield* webRequest(webHandler, "/api/health");
          expect(healthRes.status).toBe(200);
          expect(yield* responseRecord(healthRes)).toMatchObject({
            status: "ok",
            service: "grace",
            fts5Enabled: true,
          });

          const meRes = yield* webRequest(webHandler, "/api/me");
          expect(meRes.status).toBe(200);
          const me = yield* decodeUserIdentity(yield* responseJson(meRes));
          expect(me.username).toBe("danie");

          const scanRes = yield* webRequest(webHandler, "/api/scan", { method: "POST" });
          expect(scanRes.status).toBe(200);
          const scan = yield* decodeScanSummary(yield* responseJson(scanRes));
          expect(scan.indexedTracks).toBe(2);

          const searchRes = yield* webRequest(webHandler, "/api/tracks?q=Grace");
          expect(searchRes.status).toBe(200);
          const search = yield* decodeTrackSearchResponse(yield* responseJson(searchRes));
          expect(search.tracks).toHaveLength(1);
          const trackId = search.tracks[0]?.id ?? "";
          expect(trackId.length).toBeGreaterThan(0);

          // Non-contract query values keep the legacy parseInt fallback instead of failing schema decoding.
          const invalidLimitRes = yield* webRequest(webHandler, "/api/tracks?limit=not-a-number");
          expect(invalidLimitRes.status).toBe(200);
          const allTracks = yield* decodeTrackSearchResponse(yield* responseJson(invalidLimitRes));
          expect(allTracks.tracks).toHaveLength(2);

          // Required discovery query parameters keep their legacy JSON error shape when missing.
          const discoveryMissingQuery = yield* webRequest(
            webHandler,
            "/api/discovery/catalog/search",
          );
          expect(discoveryMissingQuery.status).toBe(400);
          expect(yield* responseJson(discoveryMissingQuery)).toEqual({ error: "invalid query" });

          const lyricsRes = yield* webRequest(webHandler, `/api/tracks/${trackId}/lyrics`);
          expect(lyricsRes.status).toBe(200);
          const lyrics = yield* decodeLyricsDocument(yield* responseJson(lyricsRes));
          expect(lyrics.lines.length).toBeGreaterThan(0);

          const createMemoryRes = yield* webRequest(webHandler, "/api/memories", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              recognizedTitle: "Grace Note",
              recognizedArtist: "Erid Ensemble",
              placeLabel: "Route test",
            }),
          });
          expect(createMemoryRes.status).toBe(201);
          const memory = yield* decodeMusicMemory(yield* responseJson(createMemoryRes));
          const deleteMemoryRes = yield* webRequest(webHandler, `/api/memories/${memory.id}`, {
            method: "DELETE",
          });
          expect(deleteMemoryRes.status).toBe(204);
          const missingMemoryRes = yield* webRequest(webHandler, `/api/memories/${memory.id}`, {
            method: "DELETE",
          });
          expect(missingMemoryRes.status).toBe(404);
          expect(yield* responseJson(missingMemoryRes)).toEqual({ error: "memory not found" });

          const malformedQueueRes = yield* webRequest(webHandler, "/api/queue", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: "{",
          });
          expect(malformedQueueRes.status).toBe(400);
          expect(yield* responseJson(malformedQueueRes)).toEqual({ error: "invalid json body" });

          const putQueueRes = yield* webRequest(webHandler, "/api/queue", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              trackIds: [trackId],
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
            }),
          });
          expect(putQueueRes.status).toBe(200);
          const queue = yield* decodePlaybackQueueState(yield* responseJson(putQueueRes));
          expect(queue.revision).toBe(1);

          const conflictRes = yield* webRequest(webHandler, "/api/queue/state", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              baseRevision: 99,
              currentIndex: 0,
              positionMs: 5,
              isPlaying: true,
            }),
          });
          expect(conflictRes.status).toBe(409);
          const conflictBody = yield* responseRecord(conflictRes);
          expect(Object.keys(conflictBody).sort()).toEqual(["error", "queue"]);
          expect(conflictBody.error).toBe("queue revision mismatch");
          expect(conflictBody.queue).toMatchObject({ revision: 1 });

          const providersRes = yield* webRequest(webHandler, "/api/providers");
          expect(providersRes.status).toBe(200);
          expect(yield* responseRecord(providersRes)).toMatchObject({
            providers: expect.any(Array),
          });

          const legacyWsRes = yield* webRequest(webHandler, "/api/ws");
          expect(legacyWsRes.status).toBe(426);
          expect(yield* responseJson(legacyWsRes)).toEqual({
            error: "websocket upgrade required",
          });
        }),
      (webHandler) => Effect.promise(() => webHandler.dispose()),
    ),
  );

  it.effect("scopes API query sanitization to routes that accept each parameter", () =>
    Effect.sync(() => {
      const sanitize = (path: string) =>
        sanitizeApiRequestUrl(HttpServerRequest.fromWeb(new Request(`http://grace.local${path}`)));

      expect(sanitize("/api/stats?format=aac&foo=1&foo=2")).toBeUndefined();
      expect(sanitize("/api/tracks?format=aac&range=bad&foo=1&foo=2")).toBeUndefined();

      expect(sanitize("/api/tracks?limit=bad&foo=1&foo=2")).toBe("/api/tracks?foo=1&foo=2");
      expect(sanitize("/api/tracks/trk_1/stream?format=mp3&bitrate=128")).toBe(
        "/api/tracks/trk_1/stream?bitrate=128",
      );
      expect(sanitize("/api/tracks/trk_1/stream?format=aac&bitrate=128")).toBeUndefined();
      expect(sanitize("/api/history/stats?range=bad&tzOffsetMin=abc")).toBe("/api/history/stats");
      expect(sanitize("/api/covers/abc?w=bad")).toBe("/api/covers/abc");
      expect(sanitize("/api/discovery/youtube/match?title=Note&durationMs=bad")).toBe(
        "/api/discovery/youtube/match?title=Note",
      );
      expect(sanitize("/api/discovery/lyrics")).toBe("/api/discovery/lyrics?artist=&title=");
      expect(sanitize("/api/sync/events?cursor=bad&favorites=delta")).toBe(
        "/api/sync/events?favorites=delta",
      );
      expect(sanitize("/api/sync/events?cursor=1&favorites=delta&foo=1")).toBeUndefined();
      expect(sanitize("/api/tracks/trk_1/favorite?delta=1&foo=2")).toBeUndefined();
    }),
  );

  it.effect(
    "keeps legacy full favorite responses and serves opt-in compact toggle and sync event deltas",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(makeTestHttpLayer())),
        (webHandler) =>
          Effect.gen(function* () {
            const scanRes = yield* webRequest(webHandler, "/api/scan", { method: "POST" });
            expect(scanRes.status).toBe(200);
            yield* decodeScanSummary(yield* responseJson(scanRes));
            const searchRes = yield* webRequest(webHandler, "/api/tracks?q=Grace");
            const search = yield* decodeTrackSearchResponse(yield* responseJson(searchRes));
            const trackId = search.tracks[0]?.id;
            expect(trackId).toBeDefined();
            if (trackId === undefined) return;

            const legacyPut = yield* webRequest(webHandler, `/api/tracks/${trackId}/favorite`, {
              method: "PUT",
            });
            expect(legacyPut.status).toBe(200);
            const legacyBody = yield* decodeFavoriteMutation(yield* responseJson(legacyPut));
            expect("trackIds" in legacyBody && legacyBody.trackIds).toContain(trackId);

            const deltaDelete = yield* webRequest(
              webHandler,
              `/api/tracks/${trackId}/favorite?delta=1`,
              { method: "DELETE" },
            );
            expect(deltaDelete.status).toBe(200);
            const deltaBytes = (yield* Effect.promise(() => deltaDelete.clone().text())).length;
            expect(deltaBytes).toBeLessThan(160);
            const deltaBody = yield* decodeFavoriteMutation(yield* responseJson(deltaDelete));
            expect("trackId" in deltaBody && deltaBody.trackId).toBe(trackId);
            expect("favorite" in deltaBody && deltaBody.favorite).toBe(false);
            expect("trackIds" in deltaBody).toBe(false);

            const deltaPut = yield* webRequest(
              webHandler,
              `/api/tracks/${trackId}/favorite?delta=1`,
              { method: "PUT" },
            );
            expect(deltaPut.status).toBe(200);
            const deltaPutBody = yield* decodeFavoriteMutation(yield* responseJson(deltaPut));
            expect("favorite" in deltaPutBody && deltaPutBody.favorite).toBe(true);

            const favoritesRes = yield* webRequest(webHandler, "/api/favorites");
            expect(favoritesRes.status).toBe(200);
            const favorites = yield* decodeFavoritesResponse(yield* responseJson(favoritesRes));
            expect(favorites.trackIds).toContain(trackId);
            expect(favorites.favoritedAtMs[trackId]).toBeGreaterThan(0);

            const deltaEventsRes = yield* webRequest(
              webHandler,
              "/api/sync/events?cursor=0&favorites=delta",
            );
            expect(deltaEventsRes.status).toBe(200);
            const deltaEvents = yield* decodeSyncEventsResponse(
              yield* responseJson(deltaEventsRes),
            );
            const toggleEvents = deltaEvents.events.filter(
              (event) => event._tag === "FavoriteToggled",
            );
            expect(toggleEvents.length).toBeGreaterThan(0);
            expect(deltaEvents.events.some((event) => event._tag === "FavoritesChanged")).toBe(
              false,
            );

            const legacyEventsRes = yield* webRequest(webHandler, "/api/sync/events?cursor=0");
            expect(legacyEventsRes.status).toBe(200);
            const legacyEvents = yield* decodeSyncEventsResponse(
              yield* responseJson(legacyEventsRes),
            );
            expect(legacyEvents.events.some((event) => event._tag === "FavoritesChanged")).toBe(
              true,
            );
            expect(legacyEvents.events.some((event) => event._tag === "FavoriteToggled")).toBe(
              false,
            );

            const missingDelta = yield* webRequest(
              webHandler,
              "/api/tracks/trk_missing/favorite?delta=1",
              { method: "PUT" },
            );
            expect(missingDelta.status).toBe(404);
            expect(yield* responseJson(missingDelta)).toEqual({ error: "track not found" });
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ),
  );

  it.effect(
    "keeps legacy favorite routes and default sync snapshots compatible while isolating delta caches",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(makeTestHttpLayer())),
        (webHandler) =>
          Effect.gen(function* () {
            const scanRes = yield* webRequest(webHandler, "/api/scan", { method: "POST" });
            expect(scanRes.status).toBe(200);
            const searchRes = yield* webRequest(webHandler, "/api/tracks?q=Grace");
            const search = yield* decodeTrackSearchResponse(yield* responseJson(searchRes));
            const trackId = search.tracks[0]?.id;
            expect(trackId).toBeDefined();
            if (trackId === undefined) return;

            const scanDeltaRes = yield* webRequest(webHandler, "/api/sync?cursor=0&limit=2000");
            const scanDelta = yield* decodeSyncDeltaResponse(yield* responseJson(scanDeltaRes));
            const startCursor = scanDelta.serverMaxCursor ?? scanDelta.cursor;

            const legacyPut = yield* webRequest(webHandler, `/api/tracks/${trackId}/favorite`, {
              method: "PUT",
            });
            expect(legacyPut.status).toBe(200);
            const legacyPutText = yield* Effect.promise(() => legacyPut.clone().text());
            const legacyPutBody = yield* decodeFavoritesResponse(yield* responseJson(legacyPut));
            expect(Object.keys(legacyPutBody).sort()).toEqual(["favoritedAtMs", "trackIds"]);
            expect(legacyPutBody.trackIds).toContain(trackId);

            const favoritesRes = yield* webRequest(webHandler, "/api/favorites");
            const favoritesText = yield* Effect.promise(() => favoritesRes.clone().text());
            const favoritesBody = yield* decodeFavoritesResponse(yield* responseJson(favoritesRes));
            expect(legacyPutBody).toEqual(favoritesBody);
            expect(legacyPutText).toBe(favoritesText);

            const legacyDelete = yield* webRequest(
              webHandler,
              `/api/tracks/${trackId}/favorite?delta=0`,
              { method: "DELETE" },
            );
            expect(legacyDelete.status).toBe(200);
            const legacyDeleteBody = yield* decodeFavoritesResponse(
              yield* responseJson(legacyDelete),
            );
            expect(legacyDeleteBody.trackIds).not.toContain(trackId);

            const compactPut = yield* webRequest(
              webHandler,
              `/api/tracks/${trackId}/favorite?delta=1`,
              { method: "PUT" },
            );
            expect(compactPut.status).toBe(200);
            const compactBody = yield* decodeFavoriteMutation(yield* responseJson(compactPut));
            expect(compactBody).toMatchObject({ trackId, favorite: true });
            expect("trackIds" in compactBody).toBe(false);
            expect(Option.isNone(decodeFavoritesResponseOption(compactBody))).toBe(true);

            const snapshotRes = yield* webRequest(
              webHandler,
              `/api/sync/events?cursor=${startCursor}&limit=200`,
            );
            expect(snapshotRes.status).toBe(200);
            const snapshotText = yield* Effect.promise(() => snapshotRes.clone().text());
            const snapshotEtag = snapshotRes.headers.get("etag") ?? "";
            expect(snapshotEtag.length).toBeGreaterThan(0);
            const snapshotFeed = yield* decodeSyncEventsResponse(yield* responseJson(snapshotRes));
            expect(snapshotFeed.events.map((event) => event._tag)).toEqual(["FavoritesChanged"]);
            const snapshotFavoriteEvent = snapshotFeed.events[0];
            if (snapshotFavoriteEvent?._tag === "FavoritesChanged") {
              expect(snapshotFavoriteEvent.trackIds).toContain(trackId);
              expect(
                Option.isSome(decodeLegacyFavoriteSyncEventOption(snapshotFavoriteEvent)),
              ).toBe(true);
            }

            const explicitSnapshotRes = yield* webRequest(
              webHandler,
              `/api/sync/events?cursor=${startCursor}&limit=200&favorites=snapshot`,
            );
            expect(explicitSnapshotRes.headers.get("etag")).toBe(snapshotEtag);
            expect(yield* Effect.promise(() => explicitSnapshotRes.clone().text())).toBe(
              snapshotText,
            );
            const unknownModeRes = yield* webRequest(
              webHandler,
              `/api/sync/events?cursor=${startCursor}&limit=200&favorites=other`,
            );
            expect(unknownModeRes.headers.get("etag")).toBe(snapshotEtag);

            const deltaFeedRes = yield* webRequest(
              webHandler,
              `/api/sync/events?cursor=${startCursor}&limit=200&favorites=delta`,
            );
            expect(deltaFeedRes.status).toBe(200);
            const deltaFeedEtag = deltaFeedRes.headers.get("etag") ?? "";
            expect(deltaFeedEtag.length).toBeGreaterThan(0);
            expect(deltaFeedEtag).not.toBe(snapshotEtag);
            const deltaFeedText = yield* Effect.promise(() => deltaFeedRes.clone().text());
            const deltaFeed = yield* decodeSyncEventsResponse(yield* responseJson(deltaFeedRes));
            expect(deltaFeed.events.map((event) => event._tag)).toEqual(["FavoriteToggled"]);

            const snapshotWarm = yield* webRequest(
              webHandler,
              `/api/sync/events?cursor=${startCursor}&limit=200`,
              { headers: { "if-none-match": snapshotEtag } },
            );
            expect(snapshotWarm.status).toBe(304);
            const deltaWithSnapshotEtag = yield* webRequest(
              webHandler,
              `/api/sync/events?cursor=${startCursor}&limit=200&favorites=delta`,
              { headers: { "if-none-match": snapshotEtag } },
            );
            expect(deltaWithSnapshotEtag.status).toBe(200);
            expect(yield* Effect.promise(() => deltaWithSnapshotEtag.clone().text())).toBe(
              deltaFeedText,
            );
            const snapshotWithDeltaEtag = yield* webRequest(
              webHandler,
              `/api/sync/events?cursor=${startCursor}&limit=200`,
              { headers: { "if-none-match": deltaFeedEtag } },
            );
            expect(snapshotWithDeltaEtag.status).toBe(200);
            expect(yield* Effect.promise(() => snapshotWithDeltaEtag.clone().text())).toBe(
              snapshotText,
            );
            const deltaWarm = yield* webRequest(
              webHandler,
              `/api/sync/events?cursor=${startCursor}&limit=200&favorites=delta`,
              { headers: { "if-none-match": deltaFeedEtag } },
            );
            expect(deltaWarm.status).toBe(304);

            const secondDeltaPut = yield* webRequest(
              webHandler,
              `/api/tracks/${trackId}/favorite?delta=1`,
              { method: "PUT" },
            );
            expect(secondDeltaPut.status).toBe(200);
            const snapshotAfterToggle = yield* webRequest(
              webHandler,
              `/api/sync/events?cursor=${startCursor}&limit=200`,
              { headers: { "if-none-match": snapshotEtag } },
            );
            expect(snapshotAfterToggle.status).toBe(200);
            expect(snapshotAfterToggle.headers.get("etag")).not.toBe(snapshotEtag);
            const deltaAfterToggle = yield* webRequest(
              webHandler,
              `/api/sync/events?cursor=${startCursor}&limit=200&favorites=delta`,
              { headers: { "if-none-match": deltaFeedEtag } },
            );
            expect(deltaAfterToggle.status).toBe(200);
            expect(deltaAfterToggle.headers.get("etag")).not.toBe(deltaFeedEtag);
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      ),
  );

  it.effect("maps GraceHttp* errors without tagged-error leakage", () =>
    Effect.acquireUseRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          makeTestHttpLayer({ trustProxyAuth: true, devUser: Option.none() }),
        ),
      ),
      (webHandler) =>
        Effect.gen(function* () {
          const unauthenticated = yield* webRequest(webHandler, "/api/me");
          expect(unauthenticated.status).toBe(401);
          expect(yield* responseJson(unauthenticated)).toEqual({ error: "unauthorized" });

          const unauthenticatedStats = yield* webRequest(webHandler, "/api/stats");
          expect(unauthenticatedStats.status).toBe(401);
          expect(yield* responseJson(unauthenticatedStats)).toEqual({ error: "unauthorized" });

          const memberProviders = yield* webRequest(webHandler, "/api/providers", {
            headers: memberHeaders,
          });
          expect(memberProviders.status).toBe(403);
          expect(yield* responseJson(memberProviders)).toEqual({ error: "forbidden" });

          const memberScan = yield* webRequest(webHandler, "/api/scan", {
            method: "POST",
            headers: memberHeaders,
          });
          expect(memberScan.status).toBe(403);
          expect(yield* responseJson(memberScan)).toEqual({ error: "forbidden" });

          const missingToken = yield* webRequest(webHandler, "/api/tokens/tok_missing", {
            method: "DELETE",
            headers: adminHeaders,
          });
          expect(missingToken.status).toBe(404);
          expect(yield* responseJson(missingToken)).toEqual({ error: "token not found" });

          const missingFavorite = yield* webRequest(
            webHandler,
            "/api/tracks/trk_missing/favorite",
            {
              method: "PUT",
              headers: adminHeaders,
            },
          );
          expect(missingFavorite.status).toBe(404);
          expect(yield* responseJson(missingFavorite)).toEqual({ error: "track not found" });
        }),
      (webHandler) => Effect.promise(() => webHandler.dispose()),
    ),
  );

  it.effect(
    "auto-heals permanently unplayable youtube:// tracks on stream and returns 410 when no replacement works",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(async () => {
          const requestedStreams: string[] = [];
          const acqServer = await startLoopbackServer((req, res) => {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            if (url.pathname === "/youtube/match") {
              const title = url.searchParams.get("title") ?? "";
              if (title === "MIMI") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    best: { id: "H8esUZUbEPk", durationMs: 208000 },
                    candidates: [
                      { id: "w-h_zEFQII8", durationMs: 0 },
                      { id: "H8esUZUbEPk", durationMs: 208000 },
                    ],
                  }),
                );
                return;
              }
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ best: null, candidates: [] }));
              return;
            }
            if (url.pathname === "/youtube/w-h_zEFQII8/stream") {
              requestedStreams.push("w-h_zEFQII8");
              res.writeHead(410, {
                "content-type": "application/json",
                "x-grace-youtube-unplayable": "1",
              });
              res.end(JSON.stringify({ error: "video unavailable", permanent: true }));
              return;
            }
            if (url.pathname === "/youtube/H8esUZUbEPk/stream") {
              requestedStreams.push("H8esUZUbEPk");
              res.writeHead(200, {
                "content-type": "audio/mp4",
                "x-grace-audio-codec": "aac",
              });
              res.end(Buffer.from("healed-audio"));
              return;
            }
            if (url.pathname === "/youtube/DeadVideo01/stream") {
              requestedStreams.push("DeadVideo01");
              res.writeHead(410, {
                "content-type": "application/json",
                "x-grace-youtube-unplayable": "1",
              });
              res.end(JSON.stringify({ error: "video unavailable", permanent: true }));
              return;
            }
            res.writeHead(404);
            res.end();
          });
          const webHandler = HttpRouter.toWebHandler(
            makeTestHttpLayer({ acquisitionUrl: Option.some(serverUrl(acqServer)) }),
          );
          return { acqServer, webHandler, requestedStreams };
        }),
        ({ webHandler, requestedStreams }) =>
          Effect.gen(function* () {
            const saveHealable = yield* webRequest(webHandler, "/api/discovery/save", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                trackId: "od_yt_w-h_zEFQII8",
                youtubeVideoId: "w-h_zEFQII8",
                title: "MIMI",
                artist: "youra, Cosmic Boy",
                album: "GAUSSIAN",
                durationMs: 0,
              }),
            });
            expect(saveHealable.status).toBe(200);

            const healedStream = yield* webRequest(
              webHandler,
              "/api/tracks/od_yt_w-h_zEFQII8/stream",
            );
            expect(healedStream.status).toBe(200);
            expect(yield* Effect.promise(() => healedStream.text())).toBe("healed-audio");

            // Second request streams the persisted replacement directly without hitting the broken ID again.
            requestedStreams.length = 0;
            const secondStream = yield* webRequest(
              webHandler,
              "/api/tracks/od_yt_w-h_zEFQII8/stream",
            );
            expect(secondStream.status).toBe(200);
            expect(requestedStreams).toEqual(["H8esUZUbEPk"]);

            const saveUnhealable = yield* webRequest(webHandler, "/api/discovery/save", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                trackId: "od_yt_DeadVideo01",
                youtubeVideoId: "DeadVideo01",
                title: "Completely Missing",
                artist: "Nobody",
                album: "Void",
                durationMs: 0,
              }),
            });
            expect(saveUnhealable.status).toBe(200);

            const deadStream = yield* webRequest(
              webHandler,
              "/api/tracks/od_yt_DeadVideo01/stream",
            );
            expect(deadStream.status).toBe(410);
            expect(deadStream.headers.get("cache-control")).toBe("no-store");
          }),
        ({ acqServer, webHandler }) =>
          Effect.promise(async () => {
            await webHandler.dispose();
            await closeLoopbackServer(acqServer);
          }),
      ),
  );
});

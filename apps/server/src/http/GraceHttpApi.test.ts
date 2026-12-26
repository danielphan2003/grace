// @effect-diagnostics effectFnOpportunity:off -- HTTP route tests issue concrete requests against the wired GraceHttpApi routes.
import {
  decodeLyricsDocument,
  decodeMusicMemory,
  decodePlaybackQueueState,
  decodeScanSummary,
  decodeTrackSearchResponse,
  decodeUserIdentity,
} from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { sanitizeApiRequestUrl } from "./Routes.ts";
import { makeTestHttpLayer } from "../testing/app.testkit.ts";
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
    }),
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
});

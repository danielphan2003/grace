// @effect-diagnostics nodeBuiltinImport:off -- copies fixture tracks into an isolated temp directory to test scan invalidation.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  decodeLibraryStats,
  decodeListeningStatsResponse,
  decodeScanSummary,
  decodeSyncDeltaResponse,
  decodeSyncEventsResponse,
  decodeTrackSearchResponse,
} from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import { FIXTURES_TRACKS_DIR, makeTestHttpLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as LibraryStore from "../library/LibraryStore.ts";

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

const kattHeaders = {
  "remote-user": "katt",
  "remote-name": "Katt",
  "remote-groups": "music",
};

describe("Conditional JSON response caches", () => {
  it.effect(
    "short-circuits 304 responses and invalidates after recordPlay, sync writes, track upserts, limit changes, and cross-user access",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-conditional-"));
          for (const name of NodeFS.readdirSync(FIXTURES_TRACKS_DIR)) {
            const source = NodePath.join(FIXTURES_TRACKS_DIR, name);
            if (NodeFS.statSync(source).isFile()) {
              NodeFS.copyFileSync(source, NodePath.join(dir, name));
            }
          }
          return { dir, webHandler: HttpRouter.toWebHandler(makeTestHttpLayer({ musicDir: dir })) };
        }),
        ({ dir, webHandler }) =>
          Effect.gen(function* () {
            const scanRes = yield* webRequest(webHandler, "/api/scan", { method: "POST" });
            expect(scanRes.status).toBe(200);
            const scan = yield* decodeScanSummary(yield* responseJson(scanRes));
            expect(scan.indexedTracks).toBeGreaterThanOrEqual(1);

            const tracksRes = yield* webRequest(webHandler, "/api/tracks");
            const tracks = yield* decodeTrackSearchResponse(yield* responseJson(tracksRes));
            const track = tracks.tracks[0]!;

            const statsPath = "/api/history/stats?range=all&tzOffsetMin=0";
            const statsWarm = yield* webRequest(webHandler, statsPath);
            expect(statsWarm.status).toBe(200);
            expect(statsWarm.headers.get("cache-control")).toBe("private, no-cache");
            const statsWarmEtag = statsWarm.headers.get("etag") ?? "";
            expect(statsWarmEtag.length).toBeGreaterThan(0);
            expect(
              (yield* decodeListeningStatsResponse(yield* responseJson(statsWarm))).totalPlays,
            ).toBe(0);
            const stats304 = yield* webRequest(webHandler, statsPath, {
              headers: { "if-none-match": statsWarmEtag },
            });
            expect(stats304.status).toBe(304);
            expect(stats304.headers.get("etag")).toBe(statsWarmEtag);
            expect(stats304.headers.get("cache-control")).toBe("private, no-cache");
            yield* Effect.promise(() => stats304.arrayBuffer());

            const playRes = yield* webRequest(webHandler, "/api/history/play", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ trackId: track.id, positionMs: 0 }),
            });
            expect(playRes.status).toBe(200);
            const statsAfterPlay = yield* webRequest(webHandler, statsPath, {
              headers: { "if-none-match": statsWarmEtag },
            });
            expect(statsAfterPlay.status).toBe(200);
            const statsAfterPlayEtag = statsAfterPlay.headers.get("etag") ?? "";
            expect(statsAfterPlayEtag).not.toBe(statsWarmEtag);
            expect(
              (yield* decodeListeningStatsResponse(yield* responseJson(statsAfterPlay))).totalPlays,
            ).toBe(1);
            expect(
              (yield* webRequest(webHandler, statsPath, {
                headers: { "if-none-match": statsAfterPlayEtag },
              })).status,
            ).toBe(304);

            const priorsPath = "/api/history/ml-priors?tzOffsetMin=0";
            const priorsWarm = yield* webRequest(webHandler, priorsPath);
            expect(priorsWarm.status).toBe(200);
            const priorsEtag = priorsWarm.headers.get("etag") ?? "";
            expect(priorsEtag.length).toBeGreaterThan(0);
            yield* Effect.promise(() => priorsWarm.arrayBuffer());
            const priors304 = yield* webRequest(webHandler, priorsPath, {
              headers: { "if-none-match": priorsEtag },
            });
            expect(priors304.status).toBe(304);
            expect(priors304.headers.get("etag")).toBe(priorsEtag);
            yield* Effect.promise(() => priors304.arrayBuffer());
            const priorsTz = yield* webRequest(
              webHandler,
              "/api/history/ml-priors?tzOffsetMin=60",
              {
                headers: { "if-none-match": priorsEtag },
              },
            );
            expect(priorsTz.status).toBe(200);
            yield* Effect.promise(() => priorsTz.arrayBuffer());

            const playRes2 = yield* webRequest(webHandler, "/api/history/play", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ trackId: track.id, positionMs: 0 }),
            });
            expect(playRes2.status).toBe(200);
            const priorsAfterPlay = yield* webRequest(webHandler, priorsPath, {
              headers: { "if-none-match": priorsEtag },
            });
            expect(priorsAfterPlay.status).toBe(200);
            const priorsAfterPlayEtag = priorsAfterPlay.headers.get("etag") ?? "";
            expect(priorsAfterPlayEtag).not.toBe(priorsEtag);
            yield* Effect.promise(() => priorsAfterPlay.arrayBuffer());
            expect(
              (yield* webRequest(webHandler, priorsPath, {
                headers: { "if-none-match": priorsAfterPlayEtag },
              })).status,
            ).toBe(304);

            const generalStatsPath = "/api/stats";
            const generalWarm = yield* webRequest(webHandler, generalStatsPath);
            expect(generalWarm.status).toBe(200);
            const generalEtag = generalWarm.headers.get("etag") ?? "";
            const generalBody = yield* decodeLibraryStats(yield* responseJson(generalWarm));
            expect(
              (yield* webRequest(webHandler, generalStatsPath, {
                headers: { "if-none-match": generalEtag },
              })).status,
            ).toBe(304);
            const queueRes = yield* webRequest(webHandler, "/api/queue", {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                trackIds: [track.id],
                currentIndex: 0,
                positionMs: 1_000,
                isPlaying: true,
              }),
            });
            expect(queueRes.status).toBe(200);
            const generalAfterSync = yield* webRequest(webHandler, generalStatsPath, {
              headers: { "if-none-match": generalEtag },
            });
            expect(generalAfterSync.status).toBe(200);
            const generalAfterSyncEtag = generalAfterSync.headers.get("etag") ?? "";
            expect(generalAfterSyncEtag).not.toBe(generalEtag);
            const generalAfterBody = yield* decodeLibraryStats(
              yield* responseJson(generalAfterSync),
            );
            expect(generalAfterBody.syncCursor).toBeGreaterThan(generalBody.syncCursor);

            const syncPath = "/api/sync?cursor=0&limit=10";
            const syncWarm = yield* webRequest(webHandler, syncPath);
            expect(syncWarm.status).toBe(200);
            const syncEtag = syncWarm.headers.get("etag") ?? "";
            yield* Effect.promise(() => syncWarm.arrayBuffer());
            expect(
              (yield* webRequest(webHandler, syncPath, {
                headers: { "if-none-match": syncEtag },
              })).status,
            ).toBe(304);
            const favoriteRes = yield* webRequest(webHandler, `/api/tracks/${track.id}/favorite`, {
              method: "PUT",
            });
            expect(favoriteRes.status).toBe(200);
            const syncAfterWrite = yield* webRequest(webHandler, syncPath, {
              headers: { "if-none-match": syncEtag },
            });
            expect(syncAfterWrite.status).toBe(200);
            expect(syncAfterWrite.headers.get("etag")).not.toBe(syncEtag);
            yield* Effect.promise(() => syncAfterWrite.arrayBuffer());

            const eventsPath = "/api/sync/events?cursor=0&limit=10";
            const eventsWarm = yield* webRequest(webHandler, eventsPath);
            expect(eventsWarm.status).toBe(200);
            const eventsEtag = eventsWarm.headers.get("etag") ?? "";
            yield* Effect.promise(() => eventsWarm.arrayBuffer());
            expect(
              (yield* webRequest(webHandler, eventsPath, {
                headers: { "if-none-match": eventsEtag },
              })).status,
            ).toBe(304);
            const favoriteOffRes = yield* webRequest(
              webHandler,
              `/api/tracks/${track.id}/favorite`,
              { method: "DELETE" },
            );
            expect(favoriteOffRes.status).toBe(200);
            const eventsAfterWrite = yield* webRequest(webHandler, eventsPath, {
              headers: { "if-none-match": eventsEtag },
            });
            expect(eventsAfterWrite.status).toBe(200);
            expect(eventsAfterWrite.headers.get("etag")).not.toBe(eventsEtag);
            yield* Effect.promise(() => eventsAfterWrite.arrayBuffer());

            const syncLimit1 = yield* webRequest(webHandler, "/api/sync?cursor=0&limit=1");
            const syncLimit1Etag = syncLimit1.headers.get("etag") ?? "";
            yield* Effect.promise(() => syncLimit1.arrayBuffer());
            const syncLimit10 = yield* webRequest(webHandler, "/api/sync?cursor=0&limit=10");
            const syncLimit10Etag = syncLimit10.headers.get("etag") ?? "";
            yield* Effect.promise(() => syncLimit10.arrayBuffer());
            expect(syncLimit1Etag).not.toBe(syncLimit10Etag);
            const syncCrossLimit = yield* webRequest(webHandler, "/api/sync?cursor=0&limit=1", {
              headers: { "if-none-match": syncLimit10Etag },
            });
            expect(syncCrossLimit.status).toBe(200);
            yield* Effect.promise(() => syncCrossLimit.arrayBuffer());

            const eventsLimit1 = yield* webRequest(webHandler, "/api/sync/events?cursor=0&limit=1");
            const eventsLimit1Etag = eventsLimit1.headers.get("etag") ?? "";
            yield* Effect.promise(() => eventsLimit1.arrayBuffer());
            const eventsLimit10 = yield* webRequest(
              webHandler,
              "/api/sync/events?cursor=0&limit=10",
            );
            const eventsLimit10Etag = eventsLimit10.headers.get("etag") ?? "";
            yield* Effect.promise(() => eventsLimit10.arrayBuffer());
            expect(eventsLimit1Etag).not.toBe(eventsLimit10Etag);
            const eventsCrossLimit = yield* webRequest(
              webHandler,
              "/api/sync/events?cursor=0&limit=1",
              { headers: { "if-none-match": eventsLimit10Etag } },
            );
            expect(eventsCrossLimit.status).toBe(200);
            yield* Effect.promise(() => eventsCrossLimit.arrayBuffer());

            const statsBeforeUpsert = yield* webRequest(webHandler, generalStatsPath);
            const statsBeforeUpsertEtag = statsBeforeUpsert.headers.get("etag") ?? "";
            yield* Effect.promise(() => statsBeforeUpsert.arrayBuffer());
            const syncBeforeUpsert = yield* webRequest(webHandler, "/api/sync?cursor=0&limit=100");
            const syncBeforeUpsertEtag = syncBeforeUpsert.headers.get("etag") ?? "";
            yield* Effect.promise(() => syncBeforeUpsert.arrayBuffer());
            const flacPath = NodePath.join(dir, "01-grace-note.flac");
            const touched = new Date(2_000_000_000_000);
            NodeFS.utimesSync(flacPath, touched, touched);
            const rescanRes = yield* webRequest(webHandler, "/api/scan", { method: "POST" });
            expect(rescanRes.status).toBe(200);
            const rescan = yield* decodeScanSummary(yield* responseJson(rescanRes));
            expect(rescan.indexedTracks).toBeGreaterThanOrEqual(1);
            const statsAfterUpsert = yield* webRequest(webHandler, generalStatsPath, {
              headers: { "if-none-match": statsBeforeUpsertEtag },
            });
            expect(statsAfterUpsert.status).toBe(200);
            expect(statsAfterUpsert.headers.get("etag")).not.toBe(statsBeforeUpsertEtag);
            yield* Effect.promise(() => statsAfterUpsert.arrayBuffer());
            const syncAfterUpsert = yield* webRequest(webHandler, "/api/sync?cursor=0&limit=100", {
              headers: { "if-none-match": syncBeforeUpsertEtag },
            });
            expect(syncAfterUpsert.status).toBe(200);
            expect(syncAfterUpsert.headers.get("etag")).not.toBe(syncBeforeUpsertEtag);
            const syncAfterUpsertBody = yield* decodeSyncDeltaResponse(
              yield* responseJson(syncAfterUpsert),
            );
            expect(syncAfterUpsertBody.upsertedTracks.length).toBeGreaterThanOrEqual(1);

            const danieStatsRes = yield* webRequest(webHandler, statsPath);
            const danieStatsEtag = danieStatsRes.headers.get("etag") ?? "";
            const danieStatsBody = yield* decodeListeningStatsResponse(
              yield* responseJson(danieStatsRes),
            );
            expect(danieStatsBody.totalPlays).toBe(2);
            const kattStatsRes = yield* webRequest(webHandler, statsPath, {
              headers: kattHeaders,
            });
            expect(kattStatsRes.status).toBe(200);
            const kattStatsEtag = kattStatsRes.headers.get("etag") ?? "";
            expect(kattStatsEtag).not.toBe(danieStatsEtag);
            const kattStatsBody = yield* decodeListeningStatsResponse(
              yield* responseJson(kattStatsRes),
            );
            expect(kattStatsBody.totalPlays).toBe(0);
            const kattCross = yield* webRequest(webHandler, statsPath, {
              headers: { ...kattHeaders, "if-none-match": danieStatsEtag },
            });
            expect(kattCross.status).toBe(200);
            expect(
              (yield* decodeListeningStatsResponse(yield* responseJson(kattCross))).totalPlays,
            ).toBe(0);
            expect(
              (yield* webRequest(webHandler, statsPath, {
                headers: { ...kattHeaders, "if-none-match": kattStatsEtag },
              })).status,
            ).toBe(304);

            const daniePriorsRes = yield* webRequest(webHandler, priorsPath);
            const daniePriorsEtag = daniePriorsRes.headers.get("etag") ?? "";
            yield* Effect.promise(() => daniePriorsRes.arrayBuffer());
            const kattPriorsRes = yield* webRequest(webHandler, priorsPath, {
              headers: kattHeaders,
            });
            const kattPriorsEtag = kattPriorsRes.headers.get("etag") ?? "";
            expect(kattPriorsEtag).not.toBe(daniePriorsEtag);
            yield* Effect.promise(() => kattPriorsRes.arrayBuffer());
            const kattPriorsCross = yield* webRequest(webHandler, priorsPath, {
              headers: { ...kattHeaders, "if-none-match": daniePriorsEtag },
            });
            expect(kattPriorsCross.status).toBe(200);
            yield* Effect.promise(() => kattPriorsCross.arrayBuffer());
            expect(
              (yield* webRequest(webHandler, priorsPath, {
                headers: { ...kattHeaders, "if-none-match": kattPriorsEtag },
              })).status,
            ).toBe(304);

            const danieSyncRes = yield* webRequest(webHandler, syncPath);
            const danieSyncEtag = danieSyncRes.headers.get("etag") ?? "";
            yield* Effect.promise(() => danieSyncRes.arrayBuffer());
            const kattSyncRes = yield* webRequest(webHandler, syncPath, {
              headers: kattHeaders,
            });
            const kattSyncEtag = kattSyncRes.headers.get("etag") ?? "";
            expect(kattSyncEtag).not.toBe(danieSyncEtag);
            yield* Effect.promise(() => kattSyncRes.arrayBuffer());
            const kattSyncCross = yield* webRequest(webHandler, syncPath, {
              headers: { ...kattHeaders, "if-none-match": danieSyncEtag },
            });
            expect(kattSyncCross.status).toBe(200);
            yield* Effect.promise(() => kattSyncCross.arrayBuffer());
            expect(
              (yield* webRequest(webHandler, syncPath, {
                headers: { ...kattHeaders, "if-none-match": kattSyncEtag },
              })).status,
            ).toBe(304);

            const danieEventsRes = yield* webRequest(webHandler, eventsPath);
            const danieEventsEtag = danieEventsRes.headers.get("etag") ?? "";
            yield* Effect.promise(() => danieEventsRes.arrayBuffer());
            const kattEventsRes = yield* webRequest(webHandler, eventsPath, {
              headers: kattHeaders,
            });
            const kattEventsEtag = kattEventsRes.headers.get("etag") ?? "";
            expect(kattEventsEtag).not.toBe(danieEventsEtag);
            const kattEventsBody = yield* decodeSyncEventsResponse(
              yield* responseJson(kattEventsRes),
            );
            expect(
              kattEventsBody.events.every(
                (event) => event._tag === "TrackUpserted" || event._tag === "TrackRemoved",
              ),
            ).toBe(true);
            const kattEventsCross = yield* webRequest(webHandler, eventsPath, {
              headers: { ...kattHeaders, "if-none-match": danieEventsEtag },
            });
            expect(kattEventsCross.status).toBe(200);
            yield* Effect.promise(() => kattEventsCross.arrayBuffer());
            expect(
              (yield* webRequest(webHandler, eventsPath, {
                headers: { ...kattHeaders, "if-none-match": kattEventsEtag },
              })).status,
            ).toBe(304);
          }),
        ({ dir, webHandler }) =>
          Effect.promise(() => webHandler.dispose()).pipe(
            Effect.ensuring(
              Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
            ),
          ),
      ),
  );

  it.effect("preserves fallback cover etag and cache-control headers on 200 and 304", () => {
    const hash = "fallbackcache0000000001";
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const seededHttpLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        yield* store.upsertCover({
          hash,
          mimeType: "image/jpeg",
          data: bytes,
          sizeBytes: bytes.byteLength,
        });
      }),
    ).pipe(Layer.provideMerge(makeTestHttpLayer()));
    return Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(seededHttpLayer)),
      (webHandler) =>
        Effect.gen(function* () {
          const path = `/api/covers/${hash}?w=128`;
          const res = yield* webRequest(webHandler, path, {
            headers: { accept: "image/webp" },
          });
          expect(res.status).toBe(200);
          expect(res.headers.get("etag")).toBe(`"${hash}"`);
          expect(res.headers.get("cache-control")).toBe("private, max-age=60");
          expect(res.headers.get("content-type")).toBe("image/jpeg");
          expect(new Uint8Array(yield* Effect.promise(() => res.arrayBuffer()))).toEqual(bytes);
          const notMod = yield* webRequest(webHandler, path, {
            headers: { accept: "image/webp", "if-none-match": `"${hash}"` },
          });
          expect(notMod.status).toBe(304);
          expect(notMod.headers.get("etag")).toBe(`"${hash}"`);
          expect(notMod.headers.get("cache-control")).toBe("private, max-age=60");
          yield* Effect.promise(() => notMod.arrayBuffer());
        }),
      (webHandler) => Effect.promise(() => webHandler.dispose()),
    );
  });
});

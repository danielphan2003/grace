// @effect-diagnostics nodeBuiltinImport:off -- copies fixture tracks into an isolated temp directory and mocks child process spawns to test cache invalidation.
import { spyOn } from "bun:test";
import * as NodeChildProcess from "node:child_process";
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
  Track,
  TrackId,
} from "@grace/contracts";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Main from "../Main.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import {
  bunSqliteDriver,
  FIXTURES_TRACKS_DIR,
  makeTestConfigLayer,
  makeTestHttpLayer,
} from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as CoverVariants from "../library/CoverVariants.ts";
import * as LibraryStore from "../library/LibraryStore.ts";

type WebHandler = Pick<ReturnType<typeof HttpRouter.toWebHandler>, "handler">;

const makeSpySqlClient = (base: SqlClient.SqlClient, queries: string[]): SqlClient.SqlClient => {
  const recordTemplate = (strings: TemplateStringsArray) => {
    queries.push(strings.join("?").replace(/\s+/gu, " ").trim());
  };
  return new Proxy(base, {
    apply(target, thisArg, argArray) {
      if (Array.isArray(argArray[0]) && "raw" in argArray[0]) {
        recordTemplate(argArray[0] as TemplateStringsArray);
      }
      return Reflect.apply(target, thisArg, argArray);
    },
    get(target, prop, receiver) {
      if (prop === "unsafe") {
        return (sql: string, params?: ReadonlyArray<unknown>) => {
          queries.push(sql.replace(/\s+/gu, " ").trim());
          return target.unsafe(sql, params as ReadonlyArray<never>);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
};

const makeSpiedHttpLayer = (
  queries: string[],
  options?: Parameters<typeof makeTestConfigLayer>[0],
  seed?: Effect.Effect<void, never, LibraryStore.LibraryStore | SqlClient.SqlClient>,
) => {
  const baseSqlite = Sqlite.makeLayer(bunSqliteDriver, {
    filename: ":memory:",
    backgroundMaintenance: false,
  });
  const spySqlite = Layer.effectContext(
    Effect.gen(function* () {
      const db = yield* Sqlite.Database;
      const baseWriter = yield* SqlClient.SqlClient;
      const baseReader = yield* Sqlite.ReadOnlySql;
      return Context.empty().pipe(
        Context.add(Sqlite.Database, db),
        Context.add(SqlClient.SqlClient, makeSpySqlClient(baseWriter, queries)),
        Context.add(Sqlite.ReadOnlySql, makeSpySqlClient(baseReader, queries)),
      );
    }),
  ).pipe(Layer.provide(baseSqlite));
  const routerLayer =
    seed === undefined
      ? Main.router
      : Layer.effectDiscard(seed).pipe(Layer.provideMerge(Main.router));
  return routerLayer.pipe(
    Layer.provideMerge(spySqlite),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(makeTestConfigLayer(options)),
    Layer.provideMerge(Layer.merge(HttpServer.layerServices, BunServices.layer)),
  );
};

const countMatching = (queries: readonly string[], needle: string) =>
  queries.filter((query) => query.includes(needle)).length;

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
            const touchedSec = 2_000_000_000;
            NodeFS.utimesSync(flacPath, touchedSec, touchedSec);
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

  it.effect(
    "caches favorites, queue, memories, history, ml-priors, and Subsonic catalog payloads with 304 parity and invalidation",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-payload-cache-"));
          for (const name of NodeFS.readdirSync(FIXTURES_TRACKS_DIR)) {
            const source = NodePath.join(FIXTURES_TRACKS_DIR, name);
            if (NodeFS.statSync(source).isFile()) {
              NodeFS.copyFileSync(source, NodePath.join(dir, name));
            }
          }
          const queries: string[] = [];
          const webHandler = HttpRouter.toWebHandler(
            makeSpiedHttpLayer(queries, { musicDir: dir }),
          );
          return { dir, queries, webHandler };
        }),
        ({ dir, queries, webHandler }) =>
          Effect.gen(function* () {
            const drain = (response: Response) => Effect.promise(() => response.arrayBuffer());
            const scanRes = yield* webRequest(webHandler, "/api/scan", { method: "POST" });
            expect(scanRes.status).toBe(200);
            yield* drain(scanRes);
            const tracksRes = yield* webRequest(webHandler, "/api/tracks");
            const tracks = yield* decodeTrackSearchResponse(yield* responseJson(tracksRes));
            const track = tracks.tracks[0]!;

            // Favorites: warm hit, 304 parity, favorite mutation, cross-user isolation.
            queries.length = 0;
            const favWarm = yield* webRequest(webHandler, "/api/favorites");
            expect(favWarm.status).toBe(200);
            const favEtag = favWarm.headers.get("etag") ?? "";
            expect(favEtag).toContain("favorites-");
            yield* drain(favWarm);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(1);
            const favHit = yield* webRequest(webHandler, "/api/favorites");
            expect(favHit.status).toBe(200);
            expect(favHit.headers.get("etag")).toBe(favEtag);
            yield* drain(favHit);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(1);
            const fav304 = yield* webRequest(webHandler, "/api/favorites", {
              headers: { "if-none-match": favEtag },
            });
            expect(fav304.status).toBe(304);
            expect(fav304.headers.get("etag")).toBe(favEtag);
            expect((yield* drain(fav304)).byteLength).toBe(0);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(1);

            const putFav = yield* webRequest(webHandler, `/api/tracks/${track.id}/favorite`, {
              method: "PUT",
            });
            expect(putFav.status).toBe(200);
            yield* drain(putFav);
            queries.length = 0;
            const favAfter = yield* webRequest(webHandler, "/api/favorites", {
              headers: { "if-none-match": favEtag },
            });
            expect(favAfter.status).toBe(200);
            const favAfterEtag = favAfter.headers.get("etag") ?? "";
            expect(favAfterEtag).not.toBe(favEtag);
            expect(
              ((yield* responseJson(favAfter)) as { readonly trackIds: ReadonlyArray<string> })
                .trackIds,
            ).toContain(track.id);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(1);
            const favAfter304 = yield* webRequest(webHandler, "/api/favorites", {
              headers: { "if-none-match": favAfterEtag },
            });
            expect(favAfter304.status).toBe(304);
            yield* drain(favAfter304);

            queries.length = 0;
            const kattFav = yield* webRequest(webHandler, "/api/favorites", {
              headers: kattHeaders,
            });
            expect(kattFav.status).toBe(200);
            const kattFavEtag = kattFav.headers.get("etag") ?? "";
            expect(kattFavEtag).not.toBe(favAfterEtag);
            expect(
              ((yield* responseJson(kattFav)) as { readonly trackIds: ReadonlyArray<string> })
                .trackIds,
            ).toEqual([]);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(1);
            queries.length = 0;
            const danieFavHit = yield* webRequest(webHandler, "/api/favorites");
            expect(danieFavHit.headers.get("etag")).toBe(favAfterEtag);
            yield* drain(danieFavHit);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(0);

            // Queue: warm hit, 304 parity, queue mutation, cross-user isolation.
            queries.length = 0;
            const queueWarm = yield* webRequest(webHandler, "/api/queue");
            expect(queueWarm.status).toBe(200);
            const queueEtag = queueWarm.headers.get("etag") ?? "";
            yield* drain(queueWarm);
            expect(countMatching(queries, "FROM playback_queues")).toBe(1);
            const queueHit = yield* webRequest(webHandler, "/api/queue");
            expect(queueHit.status).toBe(200);
            expect(queueHit.headers.get("etag")).toBe(queueEtag);
            yield* drain(queueHit);
            expect(countMatching(queries, "FROM playback_queues")).toBe(1);
            const queue304 = yield* webRequest(webHandler, "/api/queue", {
              headers: { "if-none-match": queueEtag },
            });
            expect(queue304.status).toBe(304);
            yield* drain(queue304);
            expect(countMatching(queries, "FROM playback_queues")).toBe(1);

            const putQueue = yield* webRequest(webHandler, "/api/queue", {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                trackIds: [track.id],
                currentIndex: 0,
                positionMs: 1_000,
                isPlaying: true,
              }),
            });
            expect(putQueue.status).toBe(200);
            yield* drain(putQueue);
            queries.length = 0;
            const queueAfter = yield* webRequest(webHandler, "/api/queue", {
              headers: { "if-none-match": queueEtag },
            });
            expect(queueAfter.status).toBe(200);
            const queueAfterEtag = queueAfter.headers.get("etag") ?? "";
            expect(queueAfterEtag).not.toBe(queueEtag);
            yield* drain(queueAfter);
            expect(countMatching(queries, "FROM playback_queues")).toBe(1);
            queries.length = 0;
            const kattQueue = yield* webRequest(webHandler, "/api/queue", {
              headers: kattHeaders,
            });
            expect(kattQueue.status).toBe(200);
            expect(kattQueue.headers.get("etag")).not.toBe(queueAfterEtag);
            yield* drain(kattQueue);
            expect(countMatching(queries, "FROM playback_queues")).toBe(1);

            // Memories: warm hit, 304 parity, create/delete invalidation.
            queries.length = 0;
            const memWarm = yield* webRequest(webHandler, "/api/memories");
            expect(memWarm.status).toBe(200);
            const memEtag = memWarm.headers.get("etag") ?? "";
            yield* drain(memWarm);
            expect(countMatching(queries, "FROM music_memories")).toBe(1);
            const memHit = yield* webRequest(webHandler, "/api/memories");
            expect(memHit.status).toBe(200);
            expect(memHit.headers.get("etag")).toBe(memEtag);
            yield* drain(memHit);
            expect(countMatching(queries, "FROM music_memories")).toBe(1);
            const mem304 = yield* webRequest(webHandler, "/api/memories", {
              headers: { "if-none-match": memEtag },
            });
            expect(mem304.status).toBe(304);
            yield* drain(mem304);
            expect(countMatching(queries, "FROM music_memories")).toBe(1);

            const createMem = yield* webRequest(webHandler, "/api/memories", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                recognizedTitle: "Grace Note",
                recognizedArtist: "Erid Ensemble",
                placeLabel: "Cache test",
              }),
            });
            expect(createMem.status).toBe(201);
            const createdMem = (yield* responseJson(createMem)) as { readonly id: string };
            queries.length = 0;
            const memAfter = yield* webRequest(webHandler, "/api/memories", {
              headers: { "if-none-match": memEtag },
            });
            expect(memAfter.status).toBe(200);
            const memAfterEtag = memAfter.headers.get("etag") ?? "";
            expect(memAfterEtag).not.toBe(memEtag);
            expect(
              ((yield* responseJson(memAfter)) as { readonly memories: ReadonlyArray<unknown> })
                .memories,
            ).toHaveLength(1);
            expect(countMatching(queries, "FROM music_memories")).toBe(1);
            const deleteMem = yield* webRequest(webHandler, `/api/memories/${createdMem.id}`, {
              method: "DELETE",
            });
            expect(deleteMem.status).toBe(204);
            yield* drain(deleteMem);
            queries.length = 0;
            const memAfterDelete = yield* webRequest(webHandler, "/api/memories", {
              headers: { "if-none-match": memAfterEtag },
            });
            expect(memAfterDelete.status).toBe(200);
            expect(memAfterDelete.headers.get("etag")).not.toBe(memAfterEtag);
            expect(
              (
                (yield* responseJson(memAfterDelete)) as {
                  readonly memories: ReadonlyArray<unknown>;
                }
              ).memories,
            ).toHaveLength(0);
            expect(countMatching(queries, "FROM music_memories")).toBe(1);

            // History list: limit key separation and 304 parity.
            queries.length = 0;
            const histWarm = yield* webRequest(webHandler, "/api/history?limit=1");
            expect(histWarm.status).toBe(200);
            const histEtag = histWarm.headers.get("etag") ?? "";
            yield* drain(histWarm);
            expect(countMatching(queries, "FROM listening_history")).toBe(1);
            const histHit = yield* webRequest(webHandler, "/api/history?limit=1");
            expect(histHit.status).toBe(200);
            expect(histHit.headers.get("etag")).toBe(histEtag);
            yield* drain(histHit);
            expect(countMatching(queries, "FROM listening_history")).toBe(1);
            const hist304 = yield* webRequest(webHandler, "/api/history?limit=1", {
              headers: { "if-none-match": histEtag },
            });
            expect(hist304.status).toBe(304);
            yield* drain(hist304);
            expect(countMatching(queries, "FROM listening_history")).toBe(1);
            const histLimit10 = yield* webRequest(webHandler, "/api/history?limit=10");
            expect(histLimit10.status).toBe(200);
            expect(histLimit10.headers.get("etag")).not.toBe(histEtag);
            yield* drain(histLimit10);
            expect(countMatching(queries, "FROM listening_history")).toBe(2);

            // ML priors: payload cache hit, 304 parity, tz key separation, play invalidation.
            const priorsPath = "/api/history/ml-priors?tzOffsetMin=0";
            queries.length = 0;
            const priorsWarm = yield* webRequest(webHandler, priorsPath);
            expect(priorsWarm.status).toBe(200);
            const priorsEtag = priorsWarm.headers.get("etag") ?? "";
            yield* drain(priorsWarm);
            expect(countMatching(queries, "FROM play_events p")).toBe(1);
            const priorsHit = yield* webRequest(webHandler, priorsPath);
            expect(priorsHit.status).toBe(200);
            expect(priorsHit.headers.get("etag")).toBe(priorsEtag);
            yield* drain(priorsHit);
            expect(countMatching(queries, "FROM play_events p")).toBe(1);
            const priors304 = yield* webRequest(webHandler, priorsPath, {
              headers: { "if-none-match": priorsEtag },
            });
            expect(priors304.status).toBe(304);
            yield* drain(priors304);
            expect(countMatching(queries, "FROM play_events p")).toBe(1);
            queries.length = 0;
            const priorsTz = yield* webRequest(webHandler, "/api/history/ml-priors?tzOffsetMin=60");
            expect(priorsTz.status).toBe(200);
            const priorsTzEtag = priorsTz.headers.get("etag") ?? "";
            expect(priorsTzEtag).not.toBe(priorsEtag);
            yield* drain(priorsTz);
            expect(countMatching(queries, "FROM play_events p")).toBe(1);
            const priorsTzHit = yield* webRequest(
              webHandler,
              "/api/history/ml-priors?tzOffsetMin=60",
            );
            expect(priorsTzHit.headers.get("etag")).toBe(priorsTzEtag);
            yield* drain(priorsTzHit);
            expect(countMatching(queries, "FROM play_events p")).toBe(1);

            const playRes = yield* webRequest(webHandler, "/api/history/play", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ trackId: track.id, positionMs: 0 }),
            });
            expect(playRes.status).toBe(200);
            yield* drain(playRes);
            queries.length = 0;
            const priorsAfterPlay = yield* webRequest(webHandler, priorsPath, {
              headers: { "if-none-match": priorsEtag },
            });
            expect(priorsAfterPlay.status).toBe(200);
            expect(priorsAfterPlay.headers.get("etag")).not.toBe(priorsEtag);
            yield* drain(priorsAfterPlay);
            expect(countMatching(queries, "FROM play_events p")).toBe(1);
            const histAfterPlay = yield* webRequest(webHandler, "/api/history?limit=1", {
              headers: { "if-none-match": histEtag },
            });
            expect(histAfterPlay.status).toBe(200);
            expect(histAfterPlay.headers.get("etag")).not.toBe(histEtag);
            yield* drain(histAfterPlay);
            expect(countMatching(queries, "FROM listening_history")).toBe(1);

            // Subsonic getArtists: cached payload, 304 parity, format key separation.
            queries.length = 0;
            const artistsWarm = yield* webRequest(webHandler, "/rest/getArtists?f=json");
            expect(artistsWarm.status).toBe(200);
            const artistsEtag = artistsWarm.headers.get("etag") ?? "";
            yield* drain(artistsWarm);
            expect(countMatching(queries, "FROM artist_summary")).toBe(1);
            const artistsHit = yield* webRequest(webHandler, "/rest/getArtists?f=json");
            expect(artistsHit.status).toBe(200);
            expect(artistsHit.headers.get("etag")).toBe(artistsEtag);
            yield* drain(artistsHit);
            expect(countMatching(queries, "FROM artist_summary")).toBe(1);
            const artists304 = yield* webRequest(webHandler, "/rest/getArtists?f=json", {
              headers: { "if-none-match": artistsEtag },
            });
            expect(artists304.status).toBe(304);
            yield* drain(artists304);
            expect(countMatching(queries, "FROM artist_summary")).toBe(1);
            queries.length = 0;
            const artistsXml = yield* webRequest(webHandler, "/rest/getArtists?f=xml");
            expect(artistsXml.status).toBe(200);
            expect(artistsXml.headers.get("etag")).not.toBe(artistsEtag);
            yield* drain(artistsXml);
            expect(countMatching(queries, "FROM artist_summary")).toBe(1);

            // Subsonic getAlbumList2: cached payload, 304 parity, size/offset key separation.
            const albumPath = "/rest/getAlbumList2?f=json&size=1&offset=0";
            queries.length = 0;
            const albumWarm = yield* webRequest(webHandler, albumPath);
            expect(albumWarm.status).toBe(200);
            const albumEtag = albumWarm.headers.get("etag") ?? "";
            yield* drain(albumWarm);
            expect(countMatching(queries, "FROM album_summary")).toBe(1);
            const albumHit = yield* webRequest(webHandler, albumPath);
            expect(albumHit.status).toBe(200);
            expect(albumHit.headers.get("etag")).toBe(albumEtag);
            yield* drain(albumHit);
            expect(countMatching(queries, "FROM album_summary")).toBe(1);
            const album304 = yield* webRequest(webHandler, albumPath, {
              headers: { "if-none-match": albumEtag },
            });
            expect(album304.status).toBe(304);
            yield* drain(album304);
            expect(countMatching(queries, "FROM album_summary")).toBe(1);
            queries.length = 0;
            const albumOther = yield* webRequest(
              webHandler,
              "/rest/getAlbumList2?f=json&size=2&offset=0",
            );
            expect(albumOther.status).toBe(200);
            yield* drain(albumOther);
            expect(countMatching(queries, "FROM album_summary")).toBe(1);
            const albumOtherHit = yield* webRequest(
              webHandler,
              "/rest/getAlbumList2?f=json&size=2&offset=0",
            );
            expect(albumOtherHit.status).toBe(200);
            yield* drain(albumOtherHit);
            expect(countMatching(queries, "FROM album_summary")).toBe(1);

            // Track mutation (rescan) invalidates catalog-derived artist and album caches.
            const flacPath = NodePath.join(dir, "01-grace-note.flac");
            const touchedSec = 2_000_000_000;
            NodeFS.utimesSync(flacPath, touchedSec, touchedSec);
            const rescanRes = yield* webRequest(webHandler, "/api/scan", { method: "POST" });
            expect(rescanRes.status).toBe(200);
            yield* drain(rescanRes);
            queries.length = 0;
            const artistsAfter = yield* webRequest(webHandler, "/rest/getArtists?f=json");
            expect(artistsAfter.status).toBe(200);
            yield* drain(artistsAfter);
            expect(countMatching(queries, "FROM artist_summary")).toBe(1);
            const albumsAfter = yield* webRequest(webHandler, albumPath);
            expect(albumsAfter.status).toBe(200);
            yield* drain(albumsAfter);
            expect(countMatching(queries, "FROM album_summary")).toBe(1);
          }),
        ({ dir, webHandler }) =>
          Effect.promise(() => webHandler.dispose()).pipe(
            Effect.ensuring(
              Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
            ),
          ),
      ),
  );

  it.effect(
    "caches >4MB ml-priors payloads across warm requests and 304s with play invalidation",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const queries: string[] = [];
          const longName = "x".repeat(10_000);
          const trackId = TrackId.make("trk_ml_priors_cache");
          const seed = Effect.gen(function* () {
            const store = yield* LibraryStore.LibraryStore;
            const sql = yield* SqlClient.SqlClient;
            const user = yield* store.upsertUser({
              username: "danie",
              displayName: "danie",
              role: "admin",
            });
            yield* store.upsertTrack({
              track: Track.make({
                id: trackId,
                title: "Cache Track",
                artist: "Cache Artist",
                album: "Cache Album",
                durationMs: 180_000,
                sizeBytes: 1_000,
                codec: "flac",
                hasLyrics: false,
                updatedAtMs: 1,
              }),
              filePath: "priors/cache.flac",
            });
            for (let i = 0; i < 500; i += 1) {
              yield* sql`
                INSERT INTO play_events (user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source)
                VALUES (${user.id}, NULL, 't', ${`Artist ${i} ${longName}`}, 'a', 0, ${1_700_000_000_000 + i}, 0, 'grace')
              `;
            }
          }).pipe(Effect.orDie);
          const webHandler = HttpRouter.toWebHandler(makeSpiedHttpLayer(queries, {}, seed));
          return { queries, webHandler, trackId };
        }),
        ({ queries, webHandler, trackId }) =>
          Effect.gen(function* () {
            const originalStringify = JSON.stringify;
            let stringifyCalls = 0;
            JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
              stringifyCalls += 1;
              return originalStringify(...args);
            }) as typeof JSON.stringify;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                JSON.stringify = originalStringify;
              }),
            );
            const drain = (response: Response) =>
              Effect.promise(async () => new Uint8Array(await response.arrayBuffer()));
            const priorsPath = "/api/history/ml-priors?tzOffsetMin=0";
            const minBytes = 4 * 1024 * 1024;

            queries.length = 0;
            stringifyCalls = 0;
            const cold = yield* webRequest(webHandler, priorsPath);
            expect(cold.status).toBe(200);
            const coldEtag = cold.headers.get("etag") ?? "";
            expect(coldEtag.length).toBeGreaterThan(0);
            const coldBytes = yield* drain(cold);
            expect(coldBytes.byteLength).toBeGreaterThan(minBytes);
            expect(countMatching(queries, "FROM play_events p")).toBe(1);
            expect(stringifyCalls).toBeGreaterThan(0);

            queries.length = 0;
            stringifyCalls = 0;
            const warm = yield* webRequest(webHandler, priorsPath);
            expect(warm.status).toBe(200);
            expect(warm.headers.get("etag")).toBe(coldEtag);
            const warmBytes = yield* drain(warm);
            expect(warmBytes).toEqual(coldBytes);
            expect(countMatching(queries, "FROM play_events p")).toBe(0);
            expect(stringifyCalls).toBe(0);

            queries.length = 0;
            stringifyCalls = 0;
            const notMod = yield* webRequest(webHandler, priorsPath, {
              headers: { "if-none-match": coldEtag },
            });
            expect(notMod.status).toBe(304);
            expect(notMod.headers.get("etag")).toBe(coldEtag);
            expect((yield* drain(notMod)).byteLength).toBe(0);
            expect(countMatching(queries, "FROM play_events p")).toBe(0);
            expect(stringifyCalls).toBe(0);

            const playRes = yield* webRequest(webHandler, "/api/history/play", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                trackId,
                positionMs: 0,
                playedAtMs: 1_700_000_001_000,
              }),
            });
            expect(playRes.status).toBe(200);
            yield* drain(playRes);

            queries.length = 0;
            stringifyCalls = 0;
            const afterPlay = yield* webRequest(webHandler, priorsPath, {
              headers: { "if-none-match": coldEtag },
            });
            expect(afterPlay.status).toBe(200);
            const afterPlayEtag = afterPlay.headers.get("etag") ?? "";
            expect(afterPlayEtag).not.toBe(coldEtag);
            const afterPlayBytes = yield* drain(afterPlay);
            expect(afterPlayBytes.byteLength).toBeGreaterThan(minBytes);
            expect(countMatching(queries, "FROM play_events p")).toBe(1);
            expect(stringifyCalls).toBeGreaterThan(0);
            expect(
              (JSON.parse(new TextDecoder().decode(afterPlayBytes)) as { totalPlays: number })
                .totalPlays,
            ).toBe(501);

            queries.length = 0;
            stringifyCalls = 0;
            const afterPlay304 = yield* webRequest(webHandler, priorsPath, {
              headers: { "if-none-match": afterPlayEtag },
            });
            expect(afterPlay304.status).toBe(304);
            yield* drain(afterPlay304);
            expect(countMatching(queries, "FROM play_events p")).toBe(0);
            expect(stringifyCalls).toBe(0);
          }),
        ({ webHandler }) => Effect.promise(() => webHandler.dispose()),
      ),
  );

  it.effect(
    "caches >4MB favorites payloads across warm requests and 304s with toggle invalidation",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const queries: string[] = [];
          const trackCount = 100_000;
          const seed = Effect.gen(function* () {
            const store = yield* LibraryStore.LibraryStore;
            const sql = yield* SqlClient.SqlClient;
            const user = yield* store.upsertUser({
              username: "danie",
              displayName: "danie",
              role: "admin",
            });
            const chunkSize = 1_000;
            for (let offset = 0; offset < trackCount; offset += chunkSize) {
              const start = offset;
              const end = offset + chunkSize - 1;
              yield* sql`
                WITH RECURSIVE n(i) AS (
                  SELECT ${start}
                  UNION ALL
                  SELECT i + 1 FROM n WHERE i < ${end}
                )
                INSERT INTO tracks (
                  id, title, artist, album, duration_ms, size_bytes, codec,
                  has_lyrics, file_path, updated_at_ms, mtime_ms
                )
                SELECT
                  'trk_bulk_' || i,
                  'Bulk Title ' || i,
                  'Bulk Artist',
                  'Bulk Album',
                  180000,
                  1000000,
                  'flac',
                  0,
                  '/bulk/' || i || '.flac',
                  1,
                  0
                FROM n
              `;
            }
            yield* sql`
              INSERT OR IGNORE INTO favorite_tracks (user_id, track_id, created_at_ms)
              SELECT ${user.id}, id, 1796880000000 + CAST(substr(id, 10) AS INTEGER)
              FROM tracks
              WHERE id LIKE 'trk_bulk_%'
            `;
          }).pipe(Effect.orDie);
          const webHandler = HttpRouter.toWebHandler(makeSpiedHttpLayer(queries, {}, seed));
          return { queries, webHandler };
        }),
        ({ queries, webHandler }) =>
          Effect.gen(function* () {
            const originalStringify = JSON.stringify;
            let stringifyCalls = 0;
            JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
              stringifyCalls += 1;
              return originalStringify(...args);
            }) as typeof JSON.stringify;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                JSON.stringify = originalStringify;
              }),
            );
            const drain = (response: Response) =>
              Effect.promise(async () => new Uint8Array(await response.arrayBuffer()));
            const minBytes = 4 * 1024 * 1024;

            queries.length = 0;
            stringifyCalls = 0;
            const cold = yield* webRequest(webHandler, "/api/favorites");
            expect(cold.status).toBe(200);
            const coldEtag = cold.headers.get("etag") ?? "";
            expect(coldEtag).toContain("favorites-");
            const coldBytes = yield* drain(cold);
            expect(coldBytes.byteLength).toBeGreaterThan(minBytes);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(1);
            expect(stringifyCalls).toBeGreaterThan(0);

            queries.length = 0;
            stringifyCalls = 0;
            const warm = yield* webRequest(webHandler, "/api/favorites");
            expect(warm.status).toBe(200);
            expect(warm.headers.get("etag")).toBe(coldEtag);
            const warmBytes = yield* drain(warm);
            expect(warmBytes).toEqual(coldBytes);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(0);
            expect(stringifyCalls).toBe(0);

            queries.length = 0;
            stringifyCalls = 0;
            const notMod = yield* webRequest(webHandler, "/api/favorites", {
              headers: { "if-none-match": coldEtag },
            });
            expect(notMod.status).toBe(304);
            expect(notMod.headers.get("etag")).toBe(coldEtag);
            expect((yield* drain(notMod)).byteLength).toBe(0);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(0);
            expect(stringifyCalls).toBe(0);

            const toggleRes = yield* webRequest(
              webHandler,
              "/api/tracks/trk_bulk_0/favorite?delta=1",
              { method: "DELETE" },
            );
            expect(toggleRes.status).toBe(200);
            yield* drain(toggleRes);

            queries.length = 0;
            stringifyCalls = 0;
            const afterToggle = yield* webRequest(webHandler, "/api/favorites", {
              headers: { "if-none-match": coldEtag },
            });
            expect(afterToggle.status).toBe(200);
            const afterEtag = afterToggle.headers.get("etag") ?? "";
            expect(afterEtag).not.toBe(coldEtag);
            const afterBytes = yield* drain(afterToggle);
            expect(afterBytes.byteLength).toBeGreaterThan(minBytes);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(1);
            expect(stringifyCalls).toBeGreaterThan(0);
            const body = JSON.parse(new TextDecoder().decode(afterBytes)) as {
              readonly trackIds: ReadonlyArray<string>;
              readonly favoritedAtMs: Readonly<Record<string, number>>;
            };
            expect(body.trackIds).toHaveLength(99_999);
            expect(body.trackIds).not.toContain("trk_bulk_0");
            expect(body.trackIds).toContain("trk_bulk_1");

            queries.length = 0;
            stringifyCalls = 0;
            const afterWarm = yield* webRequest(webHandler, "/api/favorites");
            expect(afterWarm.status).toBe(200);
            expect(afterWarm.headers.get("etag")).toBe(afterEtag);
            yield* drain(afterWarm);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(0);
            expect(stringifyCalls).toBe(0);

            queries.length = 0;
            stringifyCalls = 0;
            const after304 = yield* webRequest(webHandler, "/api/favorites", {
              headers: { "if-none-match": afterEtag },
            });
            expect(after304.status).toBe(304);
            expect(after304.headers.get("etag")).toBe(afterEtag);
            expect((yield* drain(after304)).byteLength).toBe(0);
            expect(countMatching(queries, "FROM favorite_tracks")).toBe(0);
            expect(stringifyCalls).toBe(0);
          }),
        ({ webHandler }) => Effect.promise(() => webHandler.dispose()),
      ),
  );

  it.effect(
    "serves 304 for cached failed-transcode cover fallback without rerunning ffmpeg",
    () => {
      const hash = "fallbackcacherevalidate0001";
      const bytes = new Uint8Array(64).fill(0x41);
      bytes.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 0);
      const seededHttpLayer = Layer.effectDiscard(
        Effect.gen(function* () {
          const store = yield* LibraryStore.LibraryStore;
          yield* store.upsertCover({
            hash,
            mimeType: "image/webp",
            data: bytes,
            sizeBytes: bytes.byteLength,
          });
        }),
      ).pipe(Layer.provideMerge(makeTestHttpLayer()));
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          CoverVariants.clearCoverVariantMemoryCache();
          const bunGlobal = (globalThis as { Bun?: { Image?: unknown } }).Bun;
          const originalImage = bunGlobal?.Image;
          let spawnCalls = 0;
          class FailingBunImage {
            resize() {
              return this;
            }
            webp() {
              return this;
            }
            jpeg() {
              return this;
            }
            async bytes(): Promise<Uint8Array> {
              throw new Error("decode failed");
            }
          }
          if (bunGlobal !== undefined) {
            bunGlobal.Image = FailingBunImage;
          }
          const spawnSpy = spyOn(NodeChildProcess, "spawn").mockImplementation((() => {
            spawnCalls += 1;
            const child = {
              on(event: string, listener: (...args: Array<unknown>) => void) {
                if (event === "close") {
                  queueMicrotask(() => listener(1, null));
                }
                return child;
              },
            };
            return child as unknown as ReturnType<typeof NodeChildProcess.spawn>;
          }) as typeof NodeChildProcess.spawn);
          const webHandler = HttpRouter.toWebHandler(seededHttpLayer);
          return {
            webHandler,
            spawnCalls: () => spawnCalls,
            restore: () => {
              spawnSpy.mockRestore();
              if (bunGlobal !== undefined) {
                bunGlobal.Image = originalImage;
              }
              CoverVariants.clearCoverVariantMemoryCache();
            },
          };
        }),
        (state) =>
          Effect.gen(function* () {
            const path = `/api/covers/${hash}?w=128`;
            const res = yield* webRequest(state.webHandler, path, {
              headers: { accept: "image/webp" },
            });
            expect(res.status).toBe(200);
            expect(res.headers.get("etag")).toBe(`"${hash}"`);
            expect(res.headers.get("cache-control")).toBe("private, max-age=60");
            expect(new Uint8Array(yield* Effect.promise(() => res.arrayBuffer()))).toEqual(bytes);
            expect(state.spawnCalls()).toBe(1);

            const notMod = yield* webRequest(state.webHandler, path, {
              headers: { accept: "image/webp", "if-none-match": `"${hash}"` },
            });
            expect(notMod.status).toBe(304);
            expect(notMod.headers.get("etag")).toBe(`"${hash}"`);
            expect(notMod.headers.get("cache-control")).toBe("private, max-age=60");
            yield* Effect.promise(() => notMod.arrayBuffer());
            expect(state.spawnCalls()).toBe(1);
          }),
        (state) =>
          Effect.promise(() => state.webHandler.dispose()).pipe(
            Effect.ensuring(Effect.sync(() => state.restore())),
          ),
      );
    },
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

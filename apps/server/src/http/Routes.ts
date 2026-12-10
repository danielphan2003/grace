import { HealthResponse, TrackSearchResponse } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";

const runtimeKind = (): "bun" | "node" => ("Bun" in globalThis ? "bun" : "node");

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });

const apiRoutes = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const db = yield* Sqlite.Database;
  const store = yield* LibraryStore.LibraryStore;

  const health = Effect.gen(function* () {
    const [dbStatus, libStats] = yield* Effect.all([db.status(), store.stats()]);
    return json(
      HealthResponse.make({
        status: "ok",
        service: "grace-server",
        version: config.version,
        runtime: runtimeKind(),
        sqliteWal: dbStatus.sqliteWal,
        fts5Enabled: dbStatus.fts5Enabled,
        incrementalVacuumEnabled: dbStatus.incrementalVacuumEnabled,
        syncCursor: libStats.syncCursor,
      }),
    );
  }).pipe(
    Effect.catchTags({
      DatabaseStatusError: () => Effect.succeed(json({ error: "database unavailable" }, 503)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const stats = store.stats().pipe(
    Effect.map((payload) => json(payload)),
    Effect.catchTags({
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const searchTracks = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, "http://grace.local");
    const query = url.searchParams.get("q") ?? "";
    const tracks = yield* store.searchTracks(query);
    return json(TrackSearchResponse.make({ query, tracks }));
  }).pipe(
    Effect.catchTags({
      LibraryStoreError: () => Effect.succeed(json({ error: "search unavailable" }, 503)),
    }),
  );

  return [
    HttpRouter.route("GET", "/api/health", health),
    HttpRouter.route("GET", "/api/stats", stats),
    HttpRouter.route("GET", "/api/tracks", searchTracks),
  ];
});

export const layer = HttpRouter.addAll(apiRoutes);

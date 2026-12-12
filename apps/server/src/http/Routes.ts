import {
  decodeMobileExchangeRequest,
  decodeMutationEnvelope,
  decodeRecordPlayInput,
  decodeUpdatePlaybackQueueInput,
  HealthResponse,
  ListeningHistoryResponse,
  MobilePairResponse,
  TrackId,
  TrackSearchResponse,
  WsClientMessage,
  WsServerMessage,
  WsTicketResponse,
} from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AuthService from "../auth/AuthService.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as MediaFiles from "../library/MediaFiles.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import * as HttpConditional from "./HttpConditional.ts";

const runtimeKind = (): "bun" | "node" => ("Bun" in globalThis ? "bun" : "node");

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });

const encodeWsServerMessage = Schema.encodeEffect(Schema.fromJsonString(WsServerMessage));
const decodeWsClientMessageJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WsClientMessage),
);
const CreateTokenBody = Schema.Struct({
  label: Schema.optional(Schema.String),
});
const decodeCreateTokenBody = Schema.decodeUnknownEffect(CreateTokenBody);
const textDecoder = new TextDecoder("utf-8");

const resolveRequestOrigin = (request: HttpServerRequest.HttpServerRequest): string => {
  const forwardedProto = HttpConditional.readHeaderValue(request.headers, "x-forwarded-proto")
    ?.split(",")[0]
    ?.trim();
  const forwardedHost = HttpConditional.readHeaderValue(request.headers, "x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  const hostHeader = HttpConditional.readHeaderValue(request.headers, "host");
  const url = new URL(request.url, "http://grace.local");
  const proto =
    forwardedProto !== undefined && forwardedProto.length > 0
      ? forwardedProto
      : url.protocol.replace(/:$/u, "");
  const host =
    forwardedHost !== undefined && forwardedHost.length > 0
      ? forwardedHost
      : hostHeader !== undefined && hostHeader.length > 0
        ? hostHeader
        : url.host;
  return `${proto}://${host}`;
};

const STATIC_MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

const apiRoutes = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const db = yield* Sqlite.Database;
  const store = yield* LibraryStore.LibraryStore;
  const scanner = yield* LibraryScanner.LibraryScanner;
  const media = yield* MediaFiles.MediaFiles;
  const auth = yield* AuthService.AuthService;
  const hub = yield* SyncHub.SyncHub;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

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

  const me = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    return json(user);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const stats = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const payload = yield* store.stats();
    return json(payload);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
    }),
  );

  const searchTracks = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const query = url.searchParams.get("q") ?? "";
    const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
    const tracks = yield* store.searchTracks(query, Number.isFinite(limitParam) ? limitParam : 50);
    return json(TrackSearchResponse.make({ query, tracks }));
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "search unavailable" }, 503)),
    }),
  );

  const syncDelta = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const cursor = Number.parseInt(url.searchParams.get("cursor") ?? "0", 10);
    const limit = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
    const delta = yield* store.syncDelta(
      Number.isFinite(cursor) ? cursor : 0,
      Number.isFinite(limit) ? limit : 100,
    );
    return json(delta);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "sync unavailable" }, 503)),
    }),
  );

  const syncEvents = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const cursor = Number.parseInt(url.searchParams.get("cursor") ?? "0", 10);
    const limit = Number.parseInt(url.searchParams.get("limit") ?? "100", 10);
    const feed = yield* store.listSyncEvents(
      user.id,
      Number.isFinite(cursor) ? cursor : 0,
      Number.isFinite(limit) ? limit : 100,
    );
    return json(feed);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "sync unavailable" }, 503)),
    }),
  );

  const postMutation = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const envelope = yield* decodeMutationEnvelope(rawBody);
    const result = yield* store.applyMutation(user.id, envelope);
    if (result.receipt.applied) {
      if (result.favoriteTrackIds !== undefined) {
        yield* hub.publishFavorites(user.id, result.favoriteTrackIds);
      }
      if (result.queue !== undefined) {
        yield* hub.publishQueue(result.queue);
      }
      if (result.historyEntry !== undefined) {
        yield* hub.publishHistory(user.id, result.historyEntry);
      }
    }
    return json(result.receipt);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid mutation envelope" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "mutation failed" }, 503)),
    }),
  );

  const getHistory = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const limit = Number.parseInt(url.searchParams.get("limit") ?? "24", 10);
    const entries = yield* store.listHistory(user.id, Number.isFinite(limit) ? limit : 24);
    return json(ListeningHistoryResponse.make({ entries }));
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "history unavailable" }, 503)),
    }),
  );

  const postHistoryPlay = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const input = yield* decodeRecordPlayInput(rawBody);
    const recorded = yield* store.recordPlay(user.id, input);
    yield* hub.publishHistory(user.id, recorded.entry);
    return json(recorded.entry);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid history payload" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "history unavailable" }, 503)),
    }),
  );

  const triggerScan = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    yield* auth.requireAdmin(user);
    const summary = yield* scanner.scanNow();
    if (summary.indexedTracks > 0 || summary.removedTracks > 0) {
      yield* hub.publishLibrary(summary.syncCursor);
    }
    return json(summary);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      ForbiddenError: () => Effect.succeed(json({ error: "forbidden" }, 403)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
      LibraryScanError: () => Effect.succeed(json({ error: "scan failed" }, 500)),
    }),
  );

  const streamTrack = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = params.id;
    if (rawId === undefined || rawId.length === 0) {
      return json({ error: "missing track id" }, 400);
    }
    const found = yield* store.getTrackFile(TrackId.make(rawId));
    if (Option.isNone(found)) {
      return json({ error: "track not found" }, 404);
    }
    const rangeHeader = HttpConditional.readHeaderValue(request.headers, "range");
    const ifNoneMatchHeader = HttpConditional.readHeaderValue(request.headers, "if-none-match");
    const ifRangeHeader = HttpConditional.readHeaderValue(request.headers, "if-range");
    return yield* media.streamTrack({
      relPath: found.value.filePath,
      codec: found.value.track.codec,
      rangeHeader,
      etag: `${found.value.track.id}-${found.value.mtimeMs}`,
      ifNoneMatchHeader,
      ifRangeHeader,
      method: request.method,
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "library unavailable" }, 503)),
      MediaFileNotFoundError: () => Effect.succeed(json({ error: "media file not found" }, 404)),
      MediaFilePathViolationError: () => Effect.succeed(json({ error: "forbidden path" }, 403)),
      MediaFileRangeError: ({ sizeBytes }) =>
        Effect.succeed(
          HttpServerResponse.empty({
            status: 416,
            headers: { "content-range": `bytes */${sizeBytes}` },
          }),
        ),
      MediaFileReadError: () => Effect.succeed(json({ error: "media read failed" }, 500)),
    }),
  );

  const trackLyrics = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = params.id;
    if (rawId === undefined || rawId.length === 0) {
      return json({ error: "missing track id" }, 400);
    }
    const doc = yield* store.getLyrics(TrackId.make(rawId));
    if (Option.isNone(doc)) {
      return json({ error: "lyrics not found" }, 404);
    }
    return json(doc.value);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "lyrics unavailable" }, 503)),
    }),
  );

  const coverAsset = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const hash = params.hash;
    if (hash === undefined || hash.length === 0) {
      return json({ error: "missing cover hash" }, 400);
    }
    const cover = yield* store.getCover(hash);
    if (Option.isNone(cover)) {
      return json({ error: "cover not found" }, 404);
    }
    return HttpConditional.respondWithConditionalBytes(request, {
      data: cover.value.data,
      contentType: cover.value.mimeType,
      etag: cover.value.hash,
      cacheControl: "private, max-age=31536000, immutable",
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "cover unavailable" }, 503)),
    }),
  );

  const getQueue = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const queue = yield* store.getQueue(user.id);
    return json(queue);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "queue unavailable" }, 503)),
    }),
  );

  const putQueue = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json;
    const input = yield* decodeUpdatePlaybackQueueInput(rawBody);
    const saved = yield* store.saveQueue(user.id, input);
    yield* hub.publishQueue(saved);
    return json(saved);
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid queue payload" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "queue unavailable" }, 503)),
    }),
  );

  const liveWs = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, "http://grace.local");
    const user = url.searchParams.has("ticket")
      ? yield* auth.consumeWsTicket(url.searchParams.get("ticket") ?? "")
      : yield* auth.authenticateRequest(request);
    const [libStats, queue] = yield* Effect.all([store.stats(), store.getQueue(user.id)]);
    const socket = yield* request.upgrade;

    yield* Effect.scoped(
      Effect.gen(function* () {
        const { write } = yield* socket.writer;
        const { pull } = yield* socket.reader;
        const send = (message: WsServerMessage) =>
          encodeWsServerMessage(message).pipe(
            Effect.flatMap((encoded) => write(encoded)),
            Effect.ignore,
          );

        yield* send(
          WsServerMessage.cases.Hello.make({
            user,
            syncCursor: libStats.syncCursor,
            queue,
          }),
        );

        yield* hub.streamForUser(user.id).pipe(Stream.runForEach(send), Effect.forkScoped);

        const handleFrame = Effect.fnUntraced(function* (raw: string | Uint8Array) {
          const text = typeof raw === "string" ? raw : textDecoder.decode(raw);
          const parsed = yield* decodeWsClientMessageJson(text);
          if (parsed._tag === "Ping") {
            const now = yield* Clock.currentTimeMillis;
            yield* send(WsServerMessage.cases.Pong.make({ serverTimeMs: now }));
            return;
          }
          const saved = yield* store.saveQueue(user.id, parsed.input);
          yield* hub.publishQueue(saved);
        });

        yield* pull.pipe(
          Effect.flatMap((batch) =>
            Effect.forEach(batch, (chunk) => handleFrame(chunk).pipe(Effect.ignore), {
              discard: true,
            }),
          ),
          Effect.forever,
          Effect.ignore,
        );
      }).pipe(Effect.ignore),
    );

    return HttpServerResponse.empty();
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      HttpServerError: () => Effect.succeed(json({ error: "websocket upgrade required" }, 426)),
      LibraryStoreError: () => Effect.succeed(json({ error: "sync unavailable" }, 503)),
    }),
  );

  const getFavorites = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const trackIds = yield* store.listFavorites(user.id);
    return json({ trackIds });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "favorites unavailable" }, 503)),
    }),
  );

  const toggleTrackFavorite = Effect.fn("Routes.toggleTrackFavorite")(
    function* (favorite: boolean) {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const user = yield* auth.authenticateRequest(request);
      const params = yield* HttpRouter.params;
      const rawId = params.id;
      if (rawId === undefined || rawId.length === 0) {
        return json({ error: "missing track id" }, 400);
      }
      const trackIds = yield* store.setFavorite(user.id, TrackId.make(rawId), favorite);
      yield* hub.publishFavorites(user.id, trackIds);
      return json({ trackIds });
    },
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "favorites unavailable" }, 503)),
    }),
  );

  const listTokens = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const tokens = yield* store.listApiTokens(user.id);
    return json({ tokens });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "tokens unavailable" }, 503)),
    }),
  );

  const createToken = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => ({})));
    const parsed = yield* decodeCreateTokenBody(rawBody);
    const created = yield* auth.createApiToken(user, parsed.label ?? "Mobile device");
    return json(
      {
        token: created.token,
        id: created.record.id,
        label: created.record.label,
        createdAtMs: created.record.createdAtMs,
      },
      201,
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      SchemaError: () => Effect.succeed(json({ error: "invalid token request" }, 400)),
      LibraryStoreError: () => Effect.succeed(json({ error: "tokens unavailable" }, 503)),
    }),
  );

  const deleteToken = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const params = yield* HttpRouter.params;
    const rawId = params.id;
    if (rawId === undefined || rawId.length === 0) {
      return json({ error: "missing token id" }, 400);
    }
    const deleted = yield* store.revokeApiToken(user.id, rawId);
    if (!deleted) {
      return json({ error: "token not found" }, 404);
    }
    return json({ revoked: true, id: rawId });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "tokens unavailable" }, 503)),
    }),
  );

  const mobileLogin = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const url = new URL(request.url, "http://grace.local");
    const codeChallenge = url.searchParams.get("code_challenge")?.trim();
    const codeChallengeMethod = url.searchParams.get("code_challenge_method")?.trim();
    const state = url.searchParams.get("state")?.trim();
    if (
      codeChallengeMethod !== undefined &&
      codeChallengeMethod.length > 0 &&
      codeChallengeMethod !== "S256"
    ) {
      return json({ error: "unsupported code_challenge_method" }, 400);
    }
    if (
      codeChallengeMethod !== undefined &&
      codeChallengeMethod.length > 0 &&
      (codeChallenge === undefined || codeChallenge.length === 0)
    ) {
      return json({ error: "missing code_challenge" }, 400);
    }
    const issued = yield* auth.issueMobileLoginCode(user, {
      codeChallenge,
      codeChallengeMethod,
      state,
    });
    const callbackParams = new URLSearchParams({ code: issued.code });
    if (state !== undefined && state.length > 0) {
      callbackParams.set("state", state);
    }
    const callbackUrl = `grace://auth/callback?${callbackParams.toString()}`;
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="0;url=${callbackUrl}" />
  <title>Sign in to Grace</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #000; color: #f4f4f6; font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif; padding: 24px; }
    .card { max-width: 360px; width: 100%; background: #141418; border: 1px solid rgba(255,255,255,0.1); border-radius: 16px; padding: 24px; text-align: center; }
    h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
    p { margin: 0 0 20px; font-size: 14px; color: #a1a1aa; }
    a { display: inline-block; background: #1f5e5b; color: #f8f7f4; text-decoration: none; font-weight: 600; font-size: 14px; padding: 12px 20px; border-radius: 999px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Signed in as ${user.displayName.replace(/[<>&"']/gu, "")}</h1>
    <p>Returning to the Grace app...</p>
    <a href="${callbackUrl}">Open Grace</a>
  </div>
  <script>window.location.replace("${callbackUrl}");</script>
</body>
</html>`;
    return HttpServerResponse.text(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const mobileExchange = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rawBody = yield* request.json;
    const parsed = yield* decodeMobileExchangeRequest(rawBody);
    const result = yield* auth.exchangeMobileLoginCode(
      parsed.code,
      parsed.label ?? "Android phone",
      {
        codeVerifier: parsed.codeVerifier,
        state: parsed.state,
      },
    );
    return json({
      token: result.token,
      id: result.record.id,
      label: result.record.label,
      user: result.user,
    });
  }).pipe(
    Effect.catchTags({
      HttpServerError: () => Effect.succeed(json({ error: "invalid json body" }, 400)),
      SchemaError: () => Effect.succeed(json({ error: "invalid exchange payload" }, 400)),
      UnauthorizedError: () => Effect.succeed(json({ error: "invalid or expired code" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const logout = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* auth.authenticateRequest(request);
    const authHeader = HttpConditional.readHeaderValue(request.headers, "authorization");
    if (authHeader !== undefined && /^bearer\s+/iu.test(authHeader)) {
      const rawToken = authHeader.replace(/^bearer\s+/iu, "").trim();
      if (rawToken.length > 0) {
        yield* auth.revokePresentingToken(rawToken);
      }
    }
    return json({ ok: true });
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const wsTicket = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const issued = yield* auth.issueWsTicket(user);
    return json(WsTicketResponse.make(issued));
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const mobilePair = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const user = yield* auth.authenticateRequest(request);
    const issued = yield* auth.issueMobileLoginCode(user);
    const origin = resolveRequestOrigin(request);
    const pairUri = `grace://pair?server=${encodeURIComponent(origin)}&code=${encodeURIComponent(issued.code)}`;
    return json(
      MobilePairResponse.make({
        code: issued.code,
        expiresAtMs: issued.expiresAtMs,
        pairUri,
      }),
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(json({ error: "unauthorized" }, 401)),
      LibraryStoreError: () => Effect.succeed(json({ error: "auth unavailable" }, 503)),
    }),
  );

  const routes = [
    HttpRouter.route("GET", "/api/health", health),
    HttpRouter.route("GET", "/api/me", me),
    HttpRouter.route("GET", "/api/auth/mobile-login", mobileLogin),
    HttpRouter.route("POST", "/api/auth/mobile-exchange", mobileExchange),
    HttpRouter.route("POST", "/api/auth/logout", logout),
    HttpRouter.route("POST", "/api/auth/ws-ticket", wsTicket),
    HttpRouter.route("POST", "/api/auth/pair", mobilePair),
    HttpRouter.route("GET", "/api/tokens", listTokens),
    HttpRouter.route("POST", "/api/tokens", createToken),
    HttpRouter.route("DELETE", "/api/tokens/:id", deleteToken),
    HttpRouter.route("GET", "/api/stats", stats),
    HttpRouter.route("GET", "/api/tracks", searchTracks),
    HttpRouter.route("GET", "/api/tracks/:id/stream", streamTrack),
    HttpRouter.route("GET", "/api/tracks/:id/lyrics", trackLyrics),
    HttpRouter.route("GET", "/api/favorites", getFavorites),
    HttpRouter.route("PUT", "/api/tracks/:id/favorite", toggleTrackFavorite(true)),
    HttpRouter.route("DELETE", "/api/tracks/:id/favorite", toggleTrackFavorite(false)),
    HttpRouter.route("GET", "/api/covers/:hash", coverAsset),
    HttpRouter.route("GET", "/api/sync", syncDelta),
    HttpRouter.route("GET", "/api/sync/events", syncEvents),
    HttpRouter.route("POST", "/api/mutations", postMutation),
    HttpRouter.route("GET", "/api/history", getHistory),
    HttpRouter.route("POST", "/api/history/play", postHistoryPlay),
    HttpRouter.route("POST", "/api/scan", triggerScan),
    HttpRouter.route("GET", "/api/queue", getQueue),
    HttpRouter.route("PUT", "/api/queue", putQueue),
    HttpRouter.route("GET", "/api/ws", liveWs),
  ];

  if (Option.isSome(config.webDistDir)) {
    const webRoot = path.resolve(config.webDistDir.value);
    const serveStatic = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = new URL(request.url, "http://grace.local");
      const rawPath = url.pathname === "/" ? "/index.html" : url.pathname;
      const relPath = rawPath.replace(/^\/+/u, "");
      const candidate = path.resolve(webRoot, relPath);
      const relative = path.relative(webRoot, candidate);
      if (relative.startsWith("..") || path.isAbsolute(relative)) {
        return json({ error: "forbidden" }, 403);
      }

      const targetPath = (yield* fs.exists(candidate))
        ? candidate
        : path.join(webRoot, "index.html");
      if (!(yield* fs.exists(targetPath))) {
        return json({ error: "not found" }, 404);
      }
      const bytes = yield* fs.readFile(targetPath);
      const ext = path.extname(targetPath).toLowerCase();
      return HttpServerResponse.uint8Array(bytes, {
        status: 200,
        headers: {
          "content-type": STATIC_MIME[ext] ?? "application/octet-stream",
          "cache-control":
            ext === ".html" || targetPath.endsWith("sw.js")
              ? "no-cache"
              : "public, max-age=31536000, immutable",
        },
      });
    }).pipe(
      Effect.catchTags({
        PlatformError: () => Effect.succeed(json({ error: "asset read failed" }, 500)),
      }),
    );

    routes.push(HttpRouter.route("GET", "/", serveStatic));
    routes.push(HttpRouter.route("GET", "/*", serveStatic));
  }

  return routes;
});

export const layer = HttpRouter.addAll(apiRoutes);

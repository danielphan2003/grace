// @effect-diagnostics effectFnOpportunity:off -- RPC handler closures are built per authenticated connection.
import {
  GraceRpcConflictError,
  GraceRpcNotFoundError,
  GraceRpcServiceUnavailableError,
  GraceWsRpcGroup,
  OnDemandCatalogSearchResponse,
  OnDemandMatchResponse,
  OnDemandYoutubeSearchResponse,
  WsServerMessage,
  type EnvironmentCapabilities,
  type GraceRpcError,
  type UserIdentity,
} from "@grace/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import * as CoverUpgrader from "../acquisition/CoverUpgrader.ts";
import * as LosslessUpgrader from "../acquisition/LosslessUpgrader.ts";
import * as LyricsEnricher from "../acquisition/LyricsEnricher.ts";
import * as AuthService from "../auth/AuthService.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as AudioMuseClient from "../library/AudioMuseClient.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import {
  OperationUpstreamResponseError,
  applyTrackLyrics,
  applyTrackMetadata,
  createMemory,
  deleteMemory,
  discoveryCatalogSearch,
  discoveryLyrics,
  discoveryYoutubeMatch,
  discoveryYoutubeSearch,
  getCoverUpgradeStatus,
  getOnDemandUpgradeStatus,
  getPlaybackQueue,
  listMemories,
  listProviders,
  loadLibraryStats,
  postMutation,
  putPlaybackQueue,
  recordPlay,
  saveOnDemandTrack,
  scanLibrary,
  searchTracks,
  setTrackFavorite,
  setTrackFavoriteDelta,
  similarTracks,
  startOnDemandUpgrade,
  trackLyrics,
  trackLyricsCandidates,
  trackMetadataCandidates,
  triggerCoverUpgrade,
  updatePlaybackState,
  updateProviderEnvironment,
  type AcquisitionJsonResult,
} from "./GraceOperations.ts";
import { httpUnauthorized, httpUnavailable, httpUpgradeRequired } from "./HttpErrors.ts";
import * as HttpConditional from "./HttpConditional.ts";
import { toGraceRpcError } from "./RpcErrors.ts";

type RpcServiceUnion =
  | AuthService.AuthService
  | LibraryStore.LibraryStore
  | SyncHub.SyncHub
  | AudioMuseClient.AudioMuseClient
  | LibraryScanner.LibraryScanner
  | LyricsEnricher.LyricsEnricher
  | LosslessUpgrader.LosslessUpgrader
  | CoverUpgrader.CoverUpgrader
  | ServerConfig.ServerConfig;

const decodeDiscoverCatalogSearch = Schema.decodeUnknownOption(OnDemandCatalogSearchResponse);
const decodeDiscoverYoutubeSearch = Schema.decodeUnknownOption(OnDemandYoutubeSearchResponse);
const decodeDiscoverYoutubeMatch = Schema.decodeUnknownOption(OnDemandMatchResponse);

const decodeAcquisitionPayload = <A>(
  result: AcquisitionJsonResult,
  decode: (input: unknown) => Option.Option<A>,
): Effect.Effect<A, GraceRpcError> => {
  if (!result.ok) {
    return Effect.fail(
      toGraceRpcError(
        new OperationUpstreamResponseError({
          status: result.status,
          payload: result.payload,
        }),
      ),
    );
  }
  const decoded = decode(result.payload);
  if (Option.isNone(decoded)) {
    return Effect.fail(new GraceRpcServiceUnavailableError({ error: "invalid provider response" }));
  }
  return Effect.succeed(decoded.value);
};

const makeRpcHandlers = (
  user: UserIdentity,
  capabilities: EnvironmentCapabilities,
  servicesContext: Context.Context<RpcServiceUnion>,
  store: LibraryStore.LibraryStore["Service"],
  hub: SyncHub.SyncHub["Service"],
) => {
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideContext(effect, servicesContext);

  return {
    "sync.subscribe": () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const liveStream = yield* hub.subscribeMessagesForUser(user.id);
          const [syncCursor, queue, playlists] = yield* Effect.all([
            store.getUserSyncCursor(user.id),
            store.getQueue(user.id),
            store.listPlaylists(user.id),
          ]);
          const hello = WsServerMessage.cases.Hello.make({
            playlists,
            user,
            syncCursor,
            queue,
            environmentId: store.environmentId,
            capabilities,
          });
          const events = liveStream.pipe(Stream.mapError(toGraceRpcError));
          return Stream.concat(Stream.make(hello), events);
        }).pipe(Effect.mapError(toGraceRpcError)),
      ),

    "metadata.candidates": (payload: {
      readonly trackId: Parameters<typeof trackMetadataCandidates>[0];
      readonly query?: string;
      readonly title?: string;
      readonly artist?: string;
      readonly album?: string;
      readonly limit?: number;
    }) =>
      provide(
        trackMetadataCandidates(payload.trackId, payload).pipe(Effect.mapError(toGraceRpcError)),
      ),

    "metadata.apply": (
      payload: Parameters<typeof applyTrackMetadata>[2] & {
        readonly trackId: Parameters<typeof applyTrackMetadata>[1];
      },
    ) =>
      provide(
        applyTrackMetadata(user, payload.trackId, payload).pipe(Effect.mapError(toGraceRpcError)),
      ),

    "lyrics.get": (payload: { readonly trackId: Parameters<typeof trackLyrics>[0] }) =>
      provide(trackLyrics(payload.trackId).pipe(Effect.mapError(toGraceRpcError))),

    "lyrics.candidates": (
      payload: Parameters<typeof trackLyricsCandidates>[1] & {
        readonly trackId: Parameters<typeof trackLyricsCandidates>[0];
      },
    ) =>
      provide(
        trackLyricsCandidates(payload.trackId, payload).pipe(Effect.mapError(toGraceRpcError)),
      ),

    "lyrics.apply": (
      payload: Parameters<typeof applyTrackLyrics>[1] & {
        readonly trackId: Parameters<typeof applyTrackLyrics>[0];
      },
    ) => provide(applyTrackLyrics(payload.trackId, payload).pipe(Effect.mapError(toGraceRpcError))),

    "library.search": (payload: { readonly query: string; readonly limit?: number }) =>
      provide(searchTracks(payload.query, payload.limit).pipe(Effect.mapError(toGraceRpcError))),

    "library.stats": () =>
      provide(
        loadLibraryStats(user.id).pipe(
          Effect.map(({ stats }) => stats),
          Effect.mapError(toGraceRpcError),
        ),
      ),

    "library.coverUpgradeStatus": () =>
      provide(getCoverUpgradeStatus(user).pipe(Effect.mapError(toGraceRpcError))),

    "library.triggerCoverUpgrade": () =>
      provide(triggerCoverUpgrade(user).pipe(Effect.mapError(toGraceRpcError))),

    "library.similar": (payload: {
      readonly trackId: Parameters<typeof similarTracks>[1];
      readonly limit?: number;
    }) =>
      provide(
        similarTracks(user.id, payload.trackId, payload.limit ?? 25).pipe(
          Effect.mapError(toGraceRpcError),
        ),
      ),

    "library.scan": () => provide(scanLibrary(user).pipe(Effect.mapError(toGraceRpcError))),

    "library.setFavorite": (payload: {
      readonly trackId: Parameters<typeof setTrackFavorite>[1];
      readonly favorite: boolean;
      readonly delta?: boolean;
    }) =>
      provide(
        Effect.gen(function* () {
          if (payload.delta === true) {
            return yield* setTrackFavoriteDelta(user.id, payload.trackId, payload.favorite);
          }
          return yield* setTrackFavorite(user.id, payload.trackId, payload.favorite);
        }).pipe(Effect.mapError(toGraceRpcError)),
      ),

    "library.postMutation": (payload: Parameters<typeof postMutation>[1]) =>
      provide(postMutation(user.id, payload).pipe(Effect.mapError(toGraceRpcError))),

    "playback.getQueue": () =>
      provide(getPlaybackQueue(user.id).pipe(Effect.mapError(toGraceRpcError))),

    "playback.putQueue": (payload: Parameters<typeof putPlaybackQueue>[1]) =>
      provide(putPlaybackQueue(user.id, payload).pipe(Effect.mapError(toGraceRpcError))),

    "playback.updateState": (payload: Parameters<typeof updatePlaybackState>[1]) =>
      provide(
        updatePlaybackState(user.id, payload).pipe(
          Effect.flatMap((res) =>
            res.applied
              ? Effect.succeed(res.statePatch)
              : Effect.fail(new GraceRpcConflictError({ error: "queue revision mismatch" })),
          ),
          Effect.mapError(toGraceRpcError),
        ),
      ),

    "playback.recordPlay": (payload: Parameters<typeof recordPlay>[1]) =>
      provide(recordPlay(user.id, payload).pipe(Effect.mapError(toGraceRpcError))),

    "memories.list": () => provide(listMemories(user.id).pipe(Effect.mapError(toGraceRpcError))),

    "memories.create": (payload: Parameters<typeof createMemory>[1]) =>
      provide(createMemory(user.id, payload).pipe(Effect.mapError(toGraceRpcError))),

    "memories.delete": (payload: { readonly id: Parameters<typeof deleteMemory>[1] }) =>
      provide(
        deleteMemory(user.id, payload.id).pipe(
          Effect.flatMap((deleted) =>
            deleted
              ? Effect.void
              : Effect.fail(new GraceRpcNotFoundError({ error: "memory not found" })),
          ),
          Effect.mapError(toGraceRpcError),
        ),
      ),

    "discovery.catalogSearch": (payload: { readonly query: string }) =>
      provide(
        Effect.gen(function* () {
          const result = yield* discoveryCatalogSearch(payload.query);
          return yield* decodeAcquisitionPayload(result, (input) =>
            decodeDiscoverCatalogSearch(input),
          );
        }).pipe(Effect.mapError(toGraceRpcError)),
      ),

    "discovery.youtubeSearch": (payload: { readonly query: string }) =>
      provide(
        Effect.gen(function* () {
          const result = yield* discoveryYoutubeSearch(payload.query);
          return yield* decodeAcquisitionPayload(result, (input) =>
            decodeDiscoverYoutubeSearch(input),
          );
        }).pipe(Effect.mapError(toGraceRpcError)),
      ),

    "discovery.youtubeMatch": (payload: {
      readonly artist: string;
      readonly title: string;
      readonly durationMs?: number;
    }) =>
      provide(
        Effect.gen(function* () {
          const result = yield* discoveryYoutubeMatch(
            payload.artist,
            payload.title,
            String(payload.durationMs ?? 0),
          );
          return yield* decodeAcquisitionPayload(result, (input) =>
            decodeDiscoverYoutubeMatch(input),
          );
        }).pipe(Effect.mapError(toGraceRpcError)),
      ),

    "discovery.lyrics": (payload: {
      readonly trackId?: string;
      readonly artist: string;
      readonly title: string;
      readonly album?: string;
      readonly durationMs?: number;
    }) =>
      provide(
        discoveryLyrics({
          trackId: payload.trackId,
          artist: payload.artist,
          title: payload.title,
          album: payload.album,
          durationMs: payload.durationMs !== undefined ? String(payload.durationMs) : undefined,
        }).pipe(
          Effect.catchTags({
            GraceOperationNotFoundError: () => Effect.succeed(null),
          }),
          Effect.mapError(toGraceRpcError),
        ),
      ),

    "discovery.saveOnDemand": (payload: Parameters<typeof saveOnDemandTrack>[1]) =>
      provide(saveOnDemandTrack(user.id, payload).pipe(Effect.mapError(toGraceRpcError))),

    "discovery.startUpgrade": (payload: Parameters<typeof startOnDemandUpgrade>[0]) =>
      provide(startOnDemandUpgrade(payload).pipe(Effect.mapError(toGraceRpcError))),

    "discovery.getUpgradeStatus": (payload: { readonly trackId: string }) =>
      provide(
        getOnDemandUpgradeStatus(payload.trackId).pipe(
          Effect.catchTags({
            GraceOperationNotFoundError: () => Effect.succeed(null),
          }),
          Effect.mapError(toGraceRpcError),
        ),
      ),

    "providers.list": () => provide(listProviders(user).pipe(Effect.mapError(toGraceRpcError))),

    "providers.updateEnvironment": (payload: {
      readonly providerId: Parameters<typeof updateProviderEnvironment>[1];
      readonly update: Parameters<typeof updateProviderEnvironment>[2];
    }) =>
      provide(
        updateProviderEnvironment(user, payload.providerId, payload.update).pipe(
          Effect.mapError(toGraceRpcError),
        ),
      ),
  };
};

const isWebSocketUpgradeRequest = (request: HttpServerRequest.HttpServerRequest): boolean => {
  const upgrade = HttpConditional.readHeaderValue(request.headers, "upgrade");
  if (upgrade?.toLowerCase() !== "websocket") return false;
  const connection = HttpConditional.readHeaderValue(request.headers, "connection");
  if (
    connection === undefined ||
    !connection.split(",").some((token) => token.trim().toLowerCase() === "upgrade")
  ) {
    return false;
  }
  const key = HttpConditional.readHeaderValue(request.headers, "sec-websocket-key");
  return key !== undefined && key.length > 0;
};

export const makeRpcRoutes = Effect.fn("GraceRpcRoutes.makeRoutes")(function* (
  capabilities: EnvironmentCapabilities,
) {
  const auth = yield* AuthService.AuthService;
  const store = yield* LibraryStore.LibraryStore;
  const hub = yield* SyncHub.SyncHub;
  const servicesContext = yield* Effect.context<RpcServiceUnion>();

  const routeHandler = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, "http://grace.local");
    let user: UserIdentity;
    if (url.searchParams.has("ticket")) {
      if (!isWebSocketUpgradeRequest(request)) {
        return httpUpgradeRequired();
      }
      user = yield* auth.consumeWsTicket(url.searchParams.get("ticket") ?? "");
    } else {
      user = yield* auth.authenticateRequest(request);
      if (!isWebSocketUpgradeRequest(request)) {
        return httpUpgradeRequired();
      }
    }
    const handlersContext = yield* GraceWsRpcGroup.toHandlers(
      makeRpcHandlers(user, capabilities, servicesContext, store, hub),
    );
    const httpEffect = yield* RpcServer.toHttpEffectWebsocket(GraceWsRpcGroup, {
      disableTracing: true,
      disableFatalDefects: true,
    }).pipe(
      Effect.provide(handlersContext),
      Effect.provideService(RpcSerialization.RpcSerialization, RpcSerialization.json),
    );
    return yield* httpEffect.pipe(
      Effect.catchDefect((defect) =>
        HttpServerError.isHttpServerError(defect)
          ? Effect.succeed(httpUpgradeRequired())
          : Effect.die(defect),
      ),
    );
  }).pipe(
    Effect.catchTags({
      UnauthorizedError: () => Effect.succeed(httpUnauthorized()),
      LibraryStoreError: () => Effect.succeed(httpUnavailable("sync unavailable")),
    }),
  );

  return [HttpRouter.route("GET", "/api/rpc", routeHandler)];
});

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpClient from "effect/http/HttpClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSchema from "effect/rpc/RpcSchema";

import {
  ApiTokenItem,
  CreateTokenInput,
  CreateTokenResponse,
  decodeAlbumMetadataResponse,
  decodeArtistDetailResponse,
  decodeEnvironmentCapabilities,
  decodeHealthResponse,
  decodeLyricsDocument,
  decodeMutationEnvelope,
  decodeMobileExchangeRequest,
  decodeMobilePairResponse,
  decodeSyncDeltaResponse,
  decodeSyncEvent,
  decodeTrack,
  decodeWsServerMessage,
  decodeWsTicketResponse,
  DeviceCodeApproveInput,
  DeviceCodeCreateResponse,
  DeviceCodePollInput,
  DeviceCodePollResponse,
  DiscoveryLyricsResponse,
  EnvironmentCapabilities,
  FavoriteMutationResponse,
  FavoritesResponse,
  HistoryExportResponse,
  LogoutResponse,
  MemoryId,
  MetadataCandidate,
  MobileExchangeInput,
  MobileExchangeResponse,
  MutationResponse,
  OnDemandCatalogSearchResponse,
  OnDemandCatalogSong,
  OnDemandMatchResponse,
  OnDemandUpgradeJobResponse,
  OnDemandUpgradeStatus,
  OnDemandYoutubeCandidate,
  OnDemandYoutubeSearchResponse,
  PairCodeResponse,
  PrewarmResponse,
  QueueStatePatchResponse,
  RevokeTokenResponse,
  SaveOnDemandPayload,
  SaveOnDemandResponse,
  SoulseekImportRequest,
  SoulseekImportResponse,
  SoulseekSearchRequest,
  SoulseekSearchResponse,
  SoulseekTransferRequest,
  SoulseekTransferResponse,
  StartOnDemandUpgradePayload,
  StreamTicketRequest,
  StreamTicketResponse,
  TokensResponse,
  TrackId,
  WsTicketResponse,
} from "./index.ts";
import {
  GraceHttpApi,
  GraceHttpBadRequestError,
  isGraceHttpCommonError,
  GraceHttpConflictError,
  GraceHttpTooManyRequestsError,
} from "./httpApi.ts";
import {
  GraceRpcBadRequestError,
  GraceRpcConflictError,
  GraceRpcError,
  GraceRpcForbiddenError,
  GraceRpcInternalError,
  GraceRpcNotFoundError,
  GraceRpcServiceUnavailableError,
  GraceRpcUnauthorizedError,
  GraceWsRpcGroup,
} from "./rpc.ts";

const decodeApiTokenItem = Schema.decodeUnknownSync(ApiTokenItem);
const decodeCreateTokenInput = Schema.decodeUnknownSync(CreateTokenInput);
const decodeCreateTokenResponse = Schema.decodeUnknownSync(CreateTokenResponse);
const decodeDeviceCodeApproveInput = Schema.decodeUnknownSync(DeviceCodeApproveInput);
const decodeDeviceCodeCreateResponse = Schema.decodeUnknownSync(DeviceCodeCreateResponse);
const decodeDeviceCodePollInput = Schema.decodeUnknownSync(DeviceCodePollInput);
const decodeDeviceCodePollResponse = Schema.decodeUnknownSync(DeviceCodePollResponse);
const decodeDiscoveryLyricsResponse = Schema.decodeUnknownSync(DiscoveryLyricsResponse);
const decodeEnvironmentCapabilitiesSchema = Schema.decodeSync(EnvironmentCapabilities);
const decodeFavoritesResponse = Schema.decodeUnknownSync(FavoritesResponse);
const decodeFavoriteMutationResponse = Schema.decodeUnknownSync(FavoriteMutationResponse);
const decodeLegacySetFavoritePayload = Schema.decodeUnknownSync(
  Schema.Struct({ trackId: TrackId, favorite: Schema.Boolean }),
);
const decodeGraceHttpBadRequestError = Schema.decodeUnknownSync(GraceHttpBadRequestError);
const decodeGraceHttpConflictError = Schema.decodeUnknownSync(GraceHttpConflictError);
const decodeGraceHttpTooManyRequestsError = Schema.decodeUnknownSync(GraceHttpTooManyRequestsError);
const decodeGraceRpcError = Schema.decodeUnknownSync(GraceRpcError);
const decodeHistoryExportResponse = Schema.decodeUnknownSync(HistoryExportResponse);
const decodeLogoutResponse = Schema.decodeUnknownSync(LogoutResponse);
const decodeMobileExchangeInput = Schema.decodeUnknownSync(MobileExchangeInput);
const decodeMobileExchangeResponse = Schema.decodeUnknownSync(MobileExchangeResponse);
const decodeMetadataCandidate = Schema.decodeSync(MetadataCandidate);
const decodeMutationResponse = Schema.decodeUnknownSync(MutationResponse);
const decodeOnDemandCatalogSearchResponse = Schema.decodeUnknownSync(OnDemandCatalogSearchResponse);
const decodeOnDemandCatalogSong = Schema.decodeUnknownSync(OnDemandCatalogSong);
const decodeOnDemandMatchResponse = Schema.decodeUnknownSync(OnDemandMatchResponse);
const decodeOnDemandUpgradeJobResponse = Schema.decodeUnknownSync(OnDemandUpgradeJobResponse);
const decodeOnDemandUpgradeStatus = Schema.decodeUnknownSync(OnDemandUpgradeStatus);
const decodeOnDemandYoutubeCandidate = Schema.decodeUnknownSync(OnDemandYoutubeCandidate);
const decodeOnDemandYoutubeSearchResponse = Schema.decodeUnknownSync(OnDemandYoutubeSearchResponse);
const decodePairCodeResponse = Schema.decodeUnknownSync(PairCodeResponse);
const decodePrewarmResponse = Schema.decodeUnknownSync(PrewarmResponse);
const decodeQueueStatePatchResponse = Schema.decodeUnknownSync(QueueStatePatchResponse);
const decodeRevokeTokenResponse = Schema.decodeUnknownSync(RevokeTokenResponse);
const decodeSaveOnDemandPayload = Schema.decodeUnknownSync(SaveOnDemandPayload);
const decodeSaveOnDemandResponse = Schema.decodeUnknownSync(SaveOnDemandResponse);
const decodeSoulseekImportRequest = Schema.decodeUnknownSync(SoulseekImportRequest);
const decodeSoulseekImportResponse = Schema.decodeUnknownSync(SoulseekImportResponse);
const decodeSoulseekSearchRequest = Schema.decodeUnknownSync(SoulseekSearchRequest);
const decodeSoulseekSearchResponse = Schema.decodeUnknownSync(SoulseekSearchResponse);
const decodeSoulseekTransferRequest = Schema.decodeUnknownSync(SoulseekTransferRequest);
const decodeSoulseekTransferResponse = Schema.decodeUnknownSync(SoulseekTransferResponse);
const decodeStartOnDemandUpgradePayload = Schema.decodeUnknownSync(StartOnDemandUpgradePayload);
const decodeTokensResponse = Schema.decodeUnknownSync(TokensResponse);
const decodeWireStreamTicketRequest = Schema.decodeUnknownSync(StreamTicketRequest);
const decodeWireStreamTicketResponse = Schema.decodeUnknownSync(StreamTicketResponse);
const decodeWireWsTicketResponse = Schema.decodeUnknownSync(WsTicketResponse);
const encodeGraceHttpBadRequestError = Schema.encodeSync(GraceHttpBadRequestError);
const encodeGraceRpcError = Schema.encodeSync(GraceRpcError);
const encodeMutationResponse = Schema.encodeSync(MutationResponse);
const encodeOnDemandUpgradeJobResponse = Schema.encodeSync(OnDemandUpgradeJobResponse);
const encodePrewarmResponse = Schema.encodeSync(PrewarmResponse);
const encodeSaveOnDemandPayload = Schema.encodeSync(SaveOnDemandPayload);
const encodeStartOnDemandUpgradePayload = Schema.encodeSync(StartOnDemandUpgradePayload);

type GraceWsRpc = RpcGroup.Rpcs<typeof GraceWsRpcGroup>;
const rpcRequest = <Tag extends GraceWsRpc["_tag"]>(tag: Tag) => {
  const request = GraceWsRpcGroup.requests.get(tag);
  if (request === undefined) throw new Error(`Missing RPC method: ${tag}`);
  return request as Extract<GraceWsRpc, { readonly _tag: Tag }>;
};

const syncSubscribeRequest = rpcRequest("sync.subscribe");
const decodeRpcSubscribeElement = Schema.decodeUnknownSync(
  syncSubscribeRequest.successSchema.success,
);
const decodeRpcSubscribeError = Schema.decodeUnknownSync(syncSubscribeRequest.successSchema.error);
const decodeRpcMetadataCandidatesPayload = Schema.decodeUnknownSync(
  rpcRequest("metadata.candidates").payloadSchema,
);
const decodeRpcMetadataApplyPayload = Schema.decodeUnknownSync(
  rpcRequest("metadata.apply").payloadSchema,
);
const decodeRpcMetadataApplySuccess = Schema.decodeUnknownSync(
  rpcRequest("metadata.apply").successSchema,
);
const decodeRpcLyricsGetPayload = Schema.decodeUnknownSync(rpcRequest("lyrics.get").payloadSchema);
const decodeRpcLyricsGetSuccess = Schema.decodeUnknownSync(rpcRequest("lyrics.get").successSchema);
const decodeRpcSetFavoritePayload = Schema.decodeUnknownSync(
  rpcRequest("library.setFavorite").payloadSchema,
);
const decodeRpcSetFavoriteSuccess = Schema.decodeUnknownSync(
  rpcRequest("library.setFavorite").successSchema,
);
const decodeRpcPlaybackUpdateStatePayload = Schema.decodeUnknownSync(
  rpcRequest("playback.updateState").payloadSchema,
);
const decodeRpcPlaybackUpdateStateSuccess = Schema.decodeUnknownSync(
  rpcRequest("playback.updateState").successSchema,
);
const decodeRpcMemoriesDeletePayload = Schema.decodeUnknownSync(
  rpcRequest("memories.delete").payloadSchema,
);
const decodeRpcStartUpgradePayload = Schema.decodeUnknownSync(
  rpcRequest("discovery.startUpgrade").payloadSchema,
);
const decodeRpcStartUpgradeSuccess = Schema.decodeUnknownSync(
  rpcRequest("discovery.startUpgrade").successSchema,
);
const decodeRpcGetUpgradeStatusSuccess = Schema.decodeUnknownSync(
  rpcRequest("discovery.getUpgradeStatus").successSchema,
);
const decodeRpcUpdateEnvironmentPayload = Schema.decodeUnknownSync(
  rpcRequest("providers.updateEnvironment").payloadSchema,
);
const decodeRpcUpdateEnvironmentSuccess = Schema.decodeUnknownSync(
  rpcRequest("providers.updateEnvironment").successSchema,
);

describe("@grace/contracts", () => {
  it.effect("decodes valid track, health, and karaoke lyrics payloads", () =>
    Effect.gen(function* () {
      const track = yield* decodeTrack({
        id: "trk_01",
        title: "Grace Note",
        artist: "Erid Ensemble",
        album: "Tau Ceti Sessions",
        trackNumber: 1,
        durationMs: 245_000,
        sizeBytes: 31_457_280,
        sampleRateHz: 44_100,
        bitDepth: 16,
        codec: "flac",
        replayGainTrackDb: -6.2,
        hasLyrics: true,
        updatedAtMs: 1_796_880_000_000,
      });

      expect(track.id).toBe(TrackId.make("trk_01"));
      expect(track.codec).toBe("flac");

      const health = yield* decodeHealthResponse({
        status: "ok",
        service: "grace",
        version: "0.1.0",
        runtime: "bun",
        sqliteWal: true,
        fts5Enabled: true,
        incrementalVacuumEnabled: true,
        syncCursor: 4,
      });

      expect(health.sqliteWal).toBe(true);
      expect(health.fts5Enabled).toBe(true);

      const lyrics = yield* decodeLyricsDocument({
        trackId: "trk_01",
        format: "ttml",
        language: "ja",
        timingSource: "aligned",
        lines: [
          {
            startMs: 500,
            endMs: 2_500,
            text: "星を聴く",
            romanization: "hoshi o kiku",
            translation: "listening to the stars",
            voice: "lead",
            words: [
              { startMs: 500, endMs: 1_200, text: "星を", romanization: "hoshi o" },
              { startMs: 1_200, endMs: 2_500, text: "聴く", romanization: "kiku" },
            ],
          },
        ],
      });

      expect(lyrics.lines).toHaveLength(1);
      expect(lyrics.lines[0]?.words).toHaveLength(2);
      expect(lyrics.timingSource).toBe("aligned");

      const providerLyrics = yield* decodeLyricsDocument({
        trackId: "trk_02",
        format: "lrc",
        timingSource: "provider",
        lines: [{ startMs: 0, endMs: 1_000, text: "line", voice: "lead", words: [] }],
      });
      expect(providerLyrics.timingSource).toBe("provider");

      const invalidTimingSource = yield* Effect.exit(
        decodeLyricsDocument({
          trackId: "trk_03",
          format: "elrc",
          timingSource: "unknown",
          lines: [],
        }),
      );
      expect(invalidTimingSource._tag).toBe("Failure");

      const favMsg = yield* decodeWsServerMessage({
        _tag: "FavoritesUpdated",
        trackIds: ["trk_01"],
      });
      expect(favMsg._tag).toBe("FavoritesUpdated");

      const delta = yield* decodeSyncDeltaResponse({
        fromCursor: 0,
        cursor: 2,
        hasMore: false,
        upsertedTracks: [],
        removedTrackIds: [],
        serverMaxCursor: 5,
      });
      expect(delta.serverMaxCursor).toBe(5);

      const exchange = yield* decodeMobileExchangeRequest({
        code: "abc",
        codeVerifier: "verifier_123",
        state: "state_xyz",
      });
      expect(exchange.codeVerifier).toBe("verifier_123");
      expect(exchange.state).toBe("state_xyz");

      const wsTicket = yield* decodeWsTicketResponse({
        ticket: "tkt_123",
        expiresAtMs: 1_796_880_060_000,
      });
      expect(wsTicket.ticket).toBe("tkt_123");

      const pair = yield* decodeMobilePairResponse({
        code: "pair_123",
        expiresAtMs: 1_796_880_120_000,
        pairUri: "grace://pair?server=https%3A%2F%2Fgrace.c-137.me&code=pair_123",
      });
      expect(pair.code).toBe("pair_123");
    }),
  );

  it.effect("decodes versioned mutations and durable library events", () =>
    Effect.gen(function* () {
      const mutation = yield* decodeMutationEnvelope({
        version: 1,
        mutationId: "mutation-01",
        userId: "user-01",
        issuedAtMs: 1_796_880_000_000,
        mutation: {
          _tag: "Queue",
          mutation: {
            _tag: "ReplaceQueue",
            input: {
              trackIds: ["trk_01", "trk_02"],
              currentIndex: 0,
              positionMs: 12_500,
              isPlaying: true,
            },
          },
        },
      });

      expect(mutation.version).toBe(1);
      expect(mutation.mutation._tag).toBe("Queue");

      const favoriteMutation = yield* decodeMutationEnvelope({
        version: 1,
        mutationId: "mutation-02",
        userId: "user-01",
        issuedAtMs: 1_796_880_000_001,
        mutation: {
          _tag: "Favorite",
          mutation: {
            _tag: "SetFavorite",
            trackId: "trk_02",
            favorite: true,
          },
        },
      });
      expect(favoriteMutation.mutation._tag).toBe("Favorite");

      const favoriteEvent = yield* decodeSyncEvent({
        _tag: "FavoritesChanged",
        cursor: 7,
        userId: "user-01",
        trackIds: ["trk_01", "trk_02"],
      });
      expect(favoriteEvent.cursor).toBe(7);
      if (favoriteEvent._tag === "FavoritesChanged") {
        expect(favoriteEvent.trackIds).toEqual([TrackId.make("trk_01"), TrackId.make("trk_02")]);
      }

      const favoriteToggleEvent = yield* decodeSyncEvent({
        _tag: "FavoriteToggled",
        cursor: 7,
        userId: "user-01",
        trackId: "trk_01",
        favorite: false,
        updatedAtMs: 1_796_880_000_000,
      });
      expect(favoriteToggleEvent.cursor).toBe(7);
      if (favoriteToggleEvent._tag === "FavoriteToggled") {
        expect(favoriteToggleEvent.trackId).toBe(TrackId.make("trk_01"));
        expect(favoriteToggleEvent.favorite).toBe(false);
      }

      const queueEvent = yield* decodeSyncEvent({
        _tag: "QueueChanged",
        cursor: 8,
        queue: {
          userId: "user-01",
          trackIds: ["trk_01"],
          currentIndex: 0,
          positionMs: 12_500,
          isPlaying: true,
          revision: 3,
          updatedAtMs: 1_796_880_000_000,
        },
      });
      if (queueEvent._tag === "QueueChanged") {
        expect(queueEvent.queue.revision).toBe(3);
      }
    }),
  );

  it.effect("decodes EnvironmentCapabilities and Hello frames with and without capabilities", () =>
    Effect.gen(function* () {
      const capabilities = yield* decodeEnvironmentCapabilities({
        environmentId: "env_1234",
        name: "supercomputer",
        kind: "remote",
        version: "0.1.0",
        features: {
          streaming: true,
          transcode: true,
          liveSync: true,
          acquisition: true,
          sonicRadio: false,
          scan: true,
          openSubsonic: true,
        },
      });
      expect(capabilities.environmentId).toBe("env_1234");
      expect(capabilities.kind).toBe("remote");
      expect(capabilities.features.acquisition).toBe(true);
      expect(capabilities.features.sonicRadio).toBe(false);
      expect(capabilities.relay).toBeUndefined();

      const relayedCapabilities = yield* decodeEnvironmentCapabilities({
        environmentId: "env_relay",
        name: "supercomputer (relayed)",
        kind: "remote",
        version: "0.1.0",
        features: {
          streaming: true,
          transcode: true,
          liveSync: true,
          acquisition: true,
          sonicRadio: false,
          scan: true,
          openSubsonic: true,
        },
        relay: {
          relayUrl: "https://relay.c-137.me",
          nodeId: "node_supercomputer",
        },
      });
      expect(relayedCapabilities.relay).toEqual({
        relayUrl: "https://relay.c-137.me",
        nodeId: "node_supercomputer",
      });

      const baseHelloPayload = {
        _tag: "Hello",
        user: {
          id: "usr_01",
          username: "danie",
          displayName: "Daniel",
          role: "admin",
        },
        syncCursor: 4,
        queue: {
          userId: "usr_01",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 1_796_880_000_000,
        },
      };

      const legacyHello = yield* decodeWsServerMessage(baseHelloPayload);
      expect(legacyHello._tag).toBe("Hello");
      if (legacyHello._tag === "Hello") {
        expect(legacyHello.environmentId).toBeUndefined();
        expect(legacyHello.capabilities).toBeUndefined();
      }

      const fullHello = yield* decodeWsServerMessage({
        ...baseHelloPayload,
        environmentId: "env_1234",
        capabilities,
      });
      expect(fullHello._tag).toBe("Hello");
      if (fullHello._tag === "Hello") {
        expect(fullHello.environmentId).toBe("env_1234");
        expect(fullHello.capabilities?.name).toBe("supercomputer");
      }
    }),
  );

  it("decodes older server payloads and normalizes metadata candidates", () => {
    const legacyFavorites = decodeFavoritesResponse({ trackIds: ["trk_01"] });
    expect(legacyFavorites.favoritedAtMs).toEqual({});
    expect(() =>
      decodeFavoritesResponse({ trackId: "trk_01", favorite: true, updatedAtMs: 1 }),
    ).toThrow();
    expect(
      decodeLegacySetFavoritePayload({
        trackId: "trk_01",
        favorite: true,
        delta: true,
      }),
    ).toEqual({ trackId: TrackId.make("trk_01"), favorite: true });
    expect(decodeRpcSetFavoritePayload({ trackId: "trk_01", favorite: false })).toEqual({
      trackId: TrackId.make("trk_01"),
      favorite: false,
    });
    const legacyRpcResponse = decodeRpcSetFavoriteSuccess({
      trackIds: ["trk_01"],
      favoritedAtMs: { trk_01: 1_796_880_000_000 },
    });
    expect("trackIds" in legacyRpcResponse && legacyRpcResponse.trackIds).toEqual([
      TrackId.make("trk_01"),
    ]);

    const legacyCapabilities = decodeEnvironmentCapabilitiesSchema({
      environmentId: "env_legacy",
      name: "Legacy",
      kind: "remote",
      version: "1",
      features: { streaming: true },
    });
    expect(legacyCapabilities.features.streaming).toBe(true);
    expect(legacyCapabilities.features.transcode).toBe(false);
    expect(legacyCapabilities.features.liveSync).toBe(false);
    expect(legacyCapabilities.features.acquisition).toBe(false);
    expect(legacyCapabilities.features.sonicRadio).toBe(false);
    expect(legacyCapabilities.features.scan).toBe(false);
    expect(legacyCapabilities.features.openSubsonic).toBe(false);

    const candidate = decodeMetadataCandidate({
      id: "itunes:1",
      source: "itunes",
      title: "Song",
      artist: "Artist",
      album: "",
      albumArtist: "",
      durationMs: 0,
      releaseType: "single",
      isCompilation: false,
      isDeluxe: false,
      artworkUrl: "",
      artworkThumbUrl: "",
      score: 1,
    });
    expect(candidate.album).toBe("Single");
    expect(candidate.albumArtist).toBe("Artist");
    expect(candidate.durationMs).toBeUndefined();
    expect(candidate.artworkUrl).toBeUndefined();
    expect(candidate.artworkThumbUrl).toBeUndefined();
  });
});

describe("GraceHttpApi", () => {
  it("builds typed URLs for every GraceHttpApi group", () => {
    const urls = HttpApiClient.urlBuilder(GraceHttpApi, {
      baseUrl: "https://grace.c-137.me",
    });

    expect(urls.system.health()).toBe("https://grace.c-137.me/api/health");
    expect(urls.system.capabilities()).toBe("https://grace.c-137.me/api/capabilities");
    expect(urls.system.me()).toBe("https://grace.c-137.me/api/me");
    expect(urls.system.stats()).toBe("https://grace.c-137.me/api/stats");
    expect(urls.system.scan()).toBe("https://grace.c-137.me/api/scan");

    expect(
      urls.auth.mobileLogin({
        query: { code_challenge: "challenge", code_challenge_method: "S256", state: "xyz" },
      }),
    ).toBe(
      "https://grace.c-137.me/api/auth/mobile-login?code_challenge=challenge&code_challenge_method=S256&state=xyz",
    );
    expect(urls.auth.mobileExchange()).toBe("https://grace.c-137.me/api/auth/mobile-exchange");
    expect(urls.auth.logout()).toBe("https://grace.c-137.me/api/auth/logout");
    expect(urls.auth.wsTicket()).toBe("https://grace.c-137.me/api/auth/ws-ticket");
    expect(urls.auth.streamTicket()).toBe("https://grace.c-137.me/api/auth/stream-ticket");
    expect(urls.auth.pair()).toBe("https://grace.c-137.me/api/auth/pair");
    expect(urls.auth.deviceCode()).toBe("https://grace.c-137.me/api/auth/device-code");
    expect(urls.auth.deviceCodeApprove()).toBe(
      "https://grace.c-137.me/api/auth/device-code/approve",
    );
    expect(urls.auth.deviceCodePoll()).toBe("https://grace.c-137.me/api/auth/device-code/poll");
    expect(urls.auth.tokens()).toBe("https://grace.c-137.me/api/tokens");
    expect(urls.auth.createToken()).toBe("https://grace.c-137.me/api/tokens");
    expect(urls.auth.revokeToken({ params: { id: "tok_123" } })).toBe(
      "https://grace.c-137.me/api/tokens/tok_123",
    );

    expect(urls.library.tracks({ query: { q: "grace note", limit: 50 } })).toBe(
      "https://grace.c-137.me/api/tracks?q=grace+note&limit=50",
    );
    expect(
      urls.library.prewarmTrack({
        params: { id: TrackId.make("trk_01") },
        query: { format: "opus", bitrate: 128 },
      }),
    ).toBe("https://grace.c-137.me/api/tracks/trk_01/prewarm?format=opus&bitrate=128");
    expect(urls.library.lyrics({ params: { id: TrackId.make("trk_01") } })).toBe(
      "https://grace.c-137.me/api/tracks/trk_01/lyrics",
    );
    expect(urls.library.lyricsCandidates({ params: { id: TrackId.make("trk_01") } })).toBe(
      "https://grace.c-137.me/api/tracks/trk_01/lyrics/candidates",
    );
    expect(urls.library.applyLyrics({ params: { id: TrackId.make("trk_01") } })).toBe(
      "https://grace.c-137.me/api/tracks/trk_01/lyrics/apply",
    );
    expect(
      urls.library.similarTracks({ params: { id: TrackId.make("trk_01") }, query: { limit: 25 } }),
    ).toBe("https://grace.c-137.me/api/tracks/trk_01/similar?limit=25");
    expect(urls.library.metadataCandidates({ params: { id: TrackId.make("trk_01") } })).toBe(
      "https://grace.c-137.me/api/tracks/trk_01/metadata/candidates",
    );
    expect(urls.library.applyMetadata({ params: { id: TrackId.make("trk_01") } })).toBe(
      "https://grace.c-137.me/api/tracks/trk_01/metadata/apply",
    );
    expect(urls.library.favorites()).toBe("https://grace.c-137.me/api/favorites");
    expect(
      urls.library.setFavorite({
        params: { id: TrackId.make("trk_01") },
        query: {},
      }),
    ).toBe("https://grace.c-137.me/api/tracks/trk_01/favorite");
    expect(
      urls.library.setFavorite({
        params: { id: TrackId.make("trk_01") },
        query: { delta: "1" },
      }),
    ).toBe("https://grace.c-137.me/api/tracks/trk_01/favorite?delta=1");
    expect(
      urls.library.unsetFavorite({
        params: { id: TrackId.make("trk_01") },
        query: {},
      }),
    ).toBe("https://grace.c-137.me/api/tracks/trk_01/favorite");
    expect(
      urls.library.unsetFavorite({
        params: { id: TrackId.make("trk_01") },
        query: { delta: "1" },
      }),
    ).toBe("https://grace.c-137.me/api/tracks/trk_01/favorite?delta=1");
    expect(urls.library.previewYoutubeMusicImport()).toBe(
      "https://grace.c-137.me/api/library/import/ytmusic/preview",
    );
    expect(urls.library.commitYoutubeMusicImport()).toBe(
      "https://grace.c-137.me/api/library/import/ytmusic/commit",
    );

    expect(urls.sync.delta({ query: { cursor: 4, limit: 200 } })).toBe(
      "https://grace.c-137.me/api/sync?cursor=4&limit=200",
    );
    expect(urls.sync.events({ query: { cursor: 4, limit: 200 } })).toBe(
      "https://grace.c-137.me/api/sync/events?cursor=4&limit=200",
    );
    expect(urls.sync.events({ query: { cursor: 4, limit: 200, favorites: "delta" } })).toBe(
      "https://grace.c-137.me/api/sync/events?cursor=4&limit=200&favorites=delta",
    );
    expect(urls.sync.mutations()).toBe("https://grace.c-137.me/api/mutations");
    expect(urls.sync.ws({ query: { ticket: "tkt_123" } })).toBe(
      "https://grace.c-137.me/api/ws?ticket=tkt_123",
    );

    expect(urls.playback.queue()).toBe("https://grace.c-137.me/api/queue");
    expect(urls.playback.putQueue()).toBe("https://grace.c-137.me/api/queue");
    expect(urls.playback.queueState()).toBe("https://grace.c-137.me/api/queue/state");
    expect(urls.playback.history({ query: { limit: 24 } })).toBe(
      "https://grace.c-137.me/api/history?limit=24",
    );
    expect(urls.playback.historyStats({ query: { range: "30d", tzOffsetMin: -420 } })).toBe(
      "https://grace.c-137.me/api/history/stats?range=30d&tzOffsetMin=-420",
    );
    expect(urls.playback.historyExport({ query: { limit: 10000 } })).toBe(
      "https://grace.c-137.me/api/history/export?limit=10000",
    );
    expect(urls.playback.historyMlPriors({ query: { tzOffsetMin: 60 } })).toBe(
      "https://grace.c-137.me/api/history/ml-priors?tzOffsetMin=60",
    );
    expect(urls.playback.recordPlay()).toBe("https://grace.c-137.me/api/history/play");
    expect(urls.playback.federatedModel()).toBe("https://grace.c-137.me/api/ml/federated/model");
    expect(urls.playback.submitFederatedModelUpdate()).toBe(
      "https://grace.c-137.me/api/ml/federated/update",
    );

    expect(urls.memories.list()).toBe("https://grace.c-137.me/api/memories");
    expect(urls.memories.create()).toBe("https://grace.c-137.me/api/memories");
    expect(urls.memories.delete({ params: { id: MemoryId.make("mem_01") } })).toBe(
      "https://grace.c-137.me/api/memories/mem_01",
    );
    expect(urls.memories.previewShazamImport()).toBe(
      "https://grace.c-137.me/api/memories/import/shazam/preview",
    );
    expect(urls.memories.commitShazamImport()).toBe(
      "https://grace.c-137.me/api/memories/import/shazam/commit",
    );
    expect(urls.memories.identify()).toBe("https://grace.c-137.me/api/recognition/identify");

    expect(urls.discovery.catalogSearch({ query: { q: "grace note" } })).toBe(
      "https://grace.c-137.me/api/discovery/catalog/search?q=grace+note",
    );
    expect(urls.discovery.youtubeSearch({ query: { q: "grace note" } })).toBe(
      "https://grace.c-137.me/api/discovery/youtube/search?q=grace+note",
    );
    expect(
      urls.discovery.youtubeMatch({
        query: { artist: "Erid Ensemble", title: "Grace Note", durationMs: 245000 },
      }),
    ).toBe(
      "https://grace.c-137.me/api/discovery/youtube/match?artist=Erid+Ensemble&title=Grace+Note&durationMs=245000",
    );
    expect(
      urls.discovery.lyrics({
        query: {
          trackId: "od_01",
          artist: "Erid Ensemble",
          title: "Grace Note",
          album: "Tau Ceti Sessions",
          durationMs: 245000,
        },
      }),
    ).toBe(
      "https://grace.c-137.me/api/discovery/lyrics?trackId=od_01&artist=Erid+Ensemble&title=Grace+Note&album=Tau+Ceti+Sessions&durationMs=245000",
    );
    expect(urls.discovery.save()).toBe("https://grace.c-137.me/api/discovery/save");
    expect(urls.discovery.startUpgrade()).toBe("https://grace.c-137.me/api/discovery/upgrade");
    expect(urls.discovery.upgradeStatus({ params: { trackId: TrackId.make("od_abc123") } })).toBe(
      "https://grace.c-137.me/api/discovery/upgrade/od_abc123",
    );
    expect(urls.discovery.soulseekSearch()).toBe(
      "https://grace.c-137.me/api/discovery/soulseek/searches",
    );
    expect(urls.discovery.soulseekSearchStatus({ params: { id: "search-1" } })).toBe(
      "https://grace.c-137.me/api/discovery/soulseek/searches/search-1",
    );
    expect(urls.discovery.soulseekTransfer()).toBe(
      "https://grace.c-137.me/api/discovery/soulseek/transfers",
    );
    expect(urls.discovery.soulseekTransferStatus({ params: { id: "transfer-1" } })).toBe(
      "https://grace.c-137.me/api/discovery/soulseek/transfers/transfer-1",
    );
    expect(urls.discovery.soulseekImport()).toBe(
      "https://grace.c-137.me/api/discovery/soulseek/import",
    );

    expect(urls.providers.list()).toBe("https://grace.c-137.me/api/providers");
    expect(urls.providers.updateEnvironment({ params: { id: "youtube" } })).toBe(
      "https://grace.c-137.me/api/providers/youtube/environment",
    );

    expect(urls.media.streamTrack({ params: { id: TrackId.make("trk_01") }, query: {} })).toBe(
      "https://grace.c-137.me/api/tracks/trk_01/stream",
    );
    expect(
      urls.media.streamTrack({
        params: { id: TrackId.make("trk_01") },
        query: { format: "opus", bitrate: 160 },
      }),
    ).toBe("https://grace.c-137.me/api/tracks/trk_01/stream?format=opus&bitrate=160");
    expect(
      urls.media.streamTrack({
        params: { id: TrackId.make("trk_01") },
        query: { ticket: "st_123" },
      }),
    ).toBe("https://grace.c-137.me/api/tracks/trk_01/stream?ticket=st_123");
    expect(urls.media.cover({ params: { hash: "coverhash01" }, query: { w: 512 } })).toBe(
      "https://grace.c-137.me/api/covers/coverhash01?w=512",
    );
    expect(
      urls.media.generatedCover({
        query: {
          album: "Tau Ceti Sessions",
          artist: "Erid Ensemble",
          title: "Grace Note",
          w: 720,
        },
      }),
    ).toBe(
      "https://grace.c-137.me/api/covers/generated?album=Tau+Ceti+Sessions&artist=Erid+Ensemble&title=Grace+Note&w=720",
    );
    expect(urls.media.youtubeStream({ params: { id: "dQw4w9WgXcQ" } })).toBe(
      "https://grace.c-137.me/api/discovery/youtube/dQw4w9WgXcQ/stream",
    );
    expect(
      urls.media.discoveryCover({
        query: { url: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" },
      }),
    ).toBe(
      "https://grace.c-137.me/api/discovery/cover?url=https%3A%2F%2Fi.ytimg.com%2Fvi%2FdQw4w9WgXcQ%2Fhqdefault.jpg",
    );
  });

  it("decodes typed errors and reflects endpoint statuses", () => {
    expect(GraceHttpApi.identifier).toBe("grace");
    expect(Object.keys(GraceHttpApi.groups)).toEqual([
      "system",
      "auth",
      "library",
      "sync",
      "playback",
      "memories",
      "discovery",
      "providers",
      "media",
    ]);

    const badRequest = decodeGraceHttpBadRequestError({
      _tag: "GraceHttpBadRequestError",
      error: "invalid query",
    });
    expect(badRequest).toBeInstanceOf(GraceHttpBadRequestError);
    expect(badRequest.message).toBe("invalid query");
    expect(encodeGraceHttpBadRequestError(badRequest)).toEqual({
      _tag: "GraceHttpBadRequestError",
      error: "invalid query",
    });

    const conflict = decodeGraceHttpConflictError({
      _tag: "GraceHttpConflictError",
      error: "queue revision mismatch",
      queue: {
        userId: "usr_01",
        trackIds: ["trk_01"],
        currentIndex: 0,
        positionMs: 1_200,
        isPlaying: true,
        revision: 2,
        updatedAtMs: 1_796_880_000_000,
      },
    });
    expect(conflict.queue?.revision).toBe(2);

    const rateLimited = decodeGraceHttpTooManyRequestsError({
      _tag: "GraceHttpTooManyRequestsError",
      error: "recognition rate limited",
      retryAfterSec: 5,
    });
    expect(rateLimited.retryAfterSec).toBe(5);
    expect(isGraceHttpCommonError(badRequest)).toBe(true);
    expect(isGraceHttpCommonError(conflict)).toBe(true);
    expect(isGraceHttpCommonError(rateLimited)).toBe(true);

    const statuses = new Map<string, { success: Array<number>; error: Array<number> }>();
    HttpApi.reflect(GraceHttpApi, {
      onGroup() {},
      onEndpoint({ group, endpoint, successes, errors }) {
        statuses.set(`${group.identifier}.${endpoint.identifier}`, {
          success: [...successes.keys()],
          error: [...errors.keys()],
        });
      },
    });

    expect(statuses.get("auth.createToken")?.success).toContain(201);
    expect(statuses.get("library.prewarmTrack")?.success).toContain(202);
    expect(statuses.get("auth.deviceCodePoll")?.success).toEqual([200, 410]);
    expect(statuses.get("memories.create")?.success).toContain(201);
    expect(statuses.get("memories.delete")?.success).toEqual([204]);
    expect(statuses.get("playback.queueState")?.error).toContain(409);
    expect(statuses.get("library.applyLyrics")?.error).toContain(422);
    expect(statuses.get("auth.deviceCode")?.error).toContain(429);
    expect(statuses.get("library.lyricsCandidates")?.error).toContain(502);
    expect(statuses.get("providers.list")?.error).toContain(403);
  });

  it.effect("builds typed HttpApi group clients", () =>
    Effect.gen(function* () {
      const httpClient = HttpClient.make(() => Effect.die("unexpected HTTP call"));
      const systemClient = yield* HttpApiClient.group(GraceHttpApi, {
        group: "system",
        httpClient,
        baseUrl: "https://grace.c-137.me",
      });
      const libraryClient = yield* HttpApiClient.group(GraceHttpApi, {
        group: "library",
        httpClient,
        baseUrl: "https://grace.c-137.me",
      });
      const mediaClient = yield* HttpApiClient.group(GraceHttpApi, {
        group: "media",
        httpClient,
        baseUrl: "https://grace.c-137.me",
      });

      expect(typeof systemClient.health).toBe("function");
      expect(typeof libraryClient.tracks).toBe("function");
      expect(typeof mediaClient.streamTrack).toBe("function");
    }),
  );
});

describe("Grace consolidated wire schemas", () => {
  const sampleTrack = {
    id: "trk_01",
    title: "Grace Note",
    artist: "Erid Ensemble",
    album: "Tau Ceti Sessions",
    durationMs: 245_000,
    sizeBytes: 31_457_280,
    codec: "flac" as const,
    hasLyrics: true,
    updatedAtMs: 1_796_880_000_000,
  };
  const sampleJob = {
    trackId: "od_abc123",
    artist: "Erid Ensemble",
    title: "Grace Note",
    album: "Tau Ceti Sessions",
    durationMs: 245_000,
    status: "ready" as const,
    selectedCodec: "flac",
    selectedBitrateKbps: 1_411,
    selectedFilename: "Grace Note.flac",
    peerUsername: "peer-1",
    transferStatus: "completed",
    bytesTransferred: 31_457_280,
    totalBytes: 31_457_280,
    progress: 1,
    candidateIndex: 1,
    candidateCount: 3,
    upgradedTrack: sampleTrack,
    verifiedQualityScore: 1_150,
    verifiedLossless: true,
    updatedAtMs: 1_796_880_000_000,
  };

  it("decodes on-demand discovery payloads with server field names", () => {
    const song = decodeOnDemandCatalogSong({
      id: "yt_dQw4w9WgXcQ",
      title: "Grace Note",
      artist: "Erid Ensemble",
      album: "Tau Ceti Sessions",
      durationMs: 245_000,
      artworkUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
      artworkThumbUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg",
      youtubeVideoId: "dQw4w9WgXcQ",
    });
    expect(song.youtubeVideoId).toBe("dQw4w9WgXcQ");
    expect(decodeOnDemandCatalogSearchResponse({ results: [song] }).results).toHaveLength(1);

    const candidate = decodeOnDemandYoutubeCandidate({
      id: "dQw4w9WgXcQ",
      title: "Grace Note",
      channel: "Erid Ensemble - Topic",
      durationMs: 245_000,
      thumbnailUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
    });
    expect(candidate.channel).toBe("Erid Ensemble - Topic");
    expect(decodeOnDemandYoutubeSearchResponse({ results: [candidate] }).results).toHaveLength(1);
    expect(decodeOnDemandMatchResponse({ best: candidate, candidates: [candidate] }).best?.id).toBe(
      "dQw4w9WgXcQ",
    );

    expect(decodeOnDemandUpgradeStatus("no_match")).toBe("no_match");
    expect(() => decodeOnDemandUpgradeStatus("unknown")).toThrow();

    const job = decodeOnDemandUpgradeJobResponse(sampleJob);
    expect(job.status).toBe("ready");
    expect(job.selectedCodec).toBe("flac");
    expect(job.upgradedTrack?.id).toBe(TrackId.make("trk_01"));
    expect(encodeOnDemandUpgradeJobResponse(job)).toMatchObject({
      trackId: "od_abc123",
      selectedCodec: "flac",
      selectedFilename: "Grace Note.flac",
      status: "ready",
    });

    const savePayload = decodeSaveOnDemandPayload({
      trackId: "od_abc123",
      title: "Grace Note",
      artist: "Erid Ensemble",
      album: "Tau Ceti Sessions",
      durationMs: 245_000,
      youtubeVideoId: "dQw4w9WgXcQ",
      artworkUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
      favorite: true,
    });
    expect(encodeSaveOnDemandPayload(savePayload).favorite).toBe(true);
    expect(
      decodeSaveOnDemandResponse({
        track: sampleTrack,
        trackIds: ["trk_01"],
      }).trackIds,
    ).toEqual([TrackId.make("trk_01")]);

    const upgradePayload = decodeStartOnDemandUpgradePayload({
      trackId: "od_abc123",
      artist: "Erid Ensemble",
      title: "Grace Note",
      album: "Tau Ceti Sessions",
      durationMs: 245_000,
      artworkUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
      searchQuery: "Erid Ensemble Grace Note",
    });
    expect(encodeStartOnDemandUpgradePayload(upgradePayload).searchQuery).toBe(
      "Erid Ensemble Grace Note",
    );

    const lyrics = decodeDiscoveryLyricsResponse({
      trackId: "od_abc123",
      format: "lrc",
      lines: [],
    });
    expect(lyrics.trackId).toBe(TrackId.make("od_abc123"));
  });

  it("decodes favorites, playback, auth, token, and history responses", () => {
    const favorites = decodeFavoritesResponse({
      trackIds: ["trk_01", "trk_02"],
      favoritedAtMs: { trk_01: 1_796_880_000_000 },
    });
    expect(favorites.trackIds).toEqual([TrackId.make("trk_01"), TrackId.make("trk_02")]);
    expect(favorites.favoritedAtMs.trk_01).toBe(1_796_880_000_000);

    const fullMutation = decodeFavoriteMutationResponse({
      trackIds: ["trk_01"],
      favoritedAtMs: { trk_01: 1_796_880_000_000 },
    });
    expect("trackIds" in fullMutation && fullMutation.trackIds).toEqual([TrackId.make("trk_01")]);
    const deltaMutation = decodeFavoriteMutationResponse({
      trackId: "trk_01",
      favorite: true,
      updatedAtMs: 1_796_880_000_000,
    });
    expect("trackId" in deltaMutation && deltaMutation.trackId).toBe(TrackId.make("trk_01"));
    expect("favorite" in deltaMutation && deltaMutation.favorite).toBe(true);

    const prewarm = decodePrewarmResponse({
      accepted: true,
      trackId: "trk_01",
    });
    expect(encodePrewarmResponse(prewarm)).toEqual({
      accepted: true,
      trackId: "trk_01",
    });

    const receipt = decodeMutationResponse({
      mutationId: "mutation-01",
      applied: true,
      cursor: 8,
      queueRevision: 3,
      queueMembershipRevision: 2,
    });
    expect(receipt.cursor).toBe(8);
    expect(encodeMutationResponse(receipt).mutationId).toBe("mutation-01");

    const patch = decodeQueueStatePatchResponse({
      userId: "usr_01",
      currentIndex: 0,
      positionMs: 1_200,
      isPlaying: true,
      revision: 2,
      membershipRevision: 2,
      updatedAtMs: 1_796_880_000_000,
    });
    expect(patch.membershipRevision).toBe(2);

    const token = decodeApiTokenItem({
      id: "tok_123",
      label: "Pixel 9",
      createdAtMs: 1_796_880_000_000,
      lastUsedAtMs: null,
    });
    expect(token.lastUsedAtMs).toBeNull();
    expect(decodeTokensResponse({ tokens: [token] }).tokens).toHaveLength(1);
    expect(decodeCreateTokenInput({})).toEqual({});
    expect(decodeCreateTokenInput({ label: "Pixel 9" }).label).toBe("Pixel 9");
    expect(
      decodeCreateTokenResponse({
        token: "grc_123",
        id: "tok_123",
        label: "Pixel 9",
        createdAtMs: 1_796_880_000_000,
      }).token,
    ).toBe("grc_123");
    expect(decodeRevokeTokenResponse({ revoked: true, id: "tok_123" }).id).toBe("tok_123");
    expect(decodeLogoutResponse({ ok: true }).ok).toBe(true);

    expect(
      decodePairCodeResponse({
        code: "pair_123",
        expiresAtMs: 1_796_880_120_000,
        pairUri: "grace://pair?server=https%3A%2F%2Fgrace.c-137.me&code=pair_123",
      }).code,
    ).toBe("pair_123");
    const exchangeInput = decodeMobileExchangeInput({
      code: "pair_123",
      label: "Pixel 9",
      codeVerifier: "verifier",
      state: "state",
    });
    expect(exchangeInput.codeVerifier).toBe("verifier");
    expect(
      decodeMobileExchangeResponse({
        token: "grc_123",
        id: "tok_123",
        label: "Pixel 9",
        user: { id: "usr_01", username: "danie", displayName: "Daniel", role: "admin" },
      }).user.username,
    ).toBe("danie");

    expect(
      decodeDeviceCodeCreateResponse({
        code: "ABC-DEF",
        secret: "secret_123",
        expiresAtMs: 1_796_880_000_000,
      }).secret,
    ).toBe("secret_123");
    expect(decodeDeviceCodeApproveInput({ code: "ABC-DEF" }).code).toBe("ABC-DEF");
    expect(decodeDeviceCodePollInput({ secret: "secret_123" }).secret).toBe("secret_123");
    expect(
      decodeDeviceCodePollResponse({
        status: "approved",
        token: "grc_123",
        id: "tok_123",
        label: "Pixel 9",
        user: { id: "usr_01", username: "danie", displayName: "Daniel", role: "admin" },
      }).status,
    ).toBe("approved");
    expect(decodeDeviceCodePollResponse({ status: "expired" }).status).toBe("expired");
    expect(
      decodeWireWsTicketResponse({
        ticket: "tkt_123",
        expiresAtMs: 1_796_880_060_000,
      }).ticket,
    ).toBe("tkt_123");
    expect(decodeWireStreamTicketRequest({ trackId: "trk_01" }).trackId).toBe("trk_01");
    expect(
      decodeWireStreamTicketResponse({
        ticket: "st_123",
        expiresAtMs: 1_796_880_060_000,
      }).ticket,
    ).toBe("st_123");

    const exported = decodeHistoryExportResponse({
      format: "listenbrainz",
      exportedAtMs: 1_796_880_000_000,
      username: "danie",
      count: 1,
      listens: [
        {
          listened_at: 1_796_879_000,
          track_metadata: {
            artist_name: "Erid Ensemble",
            track_name: "Grace Note",
            release_name: "Tau Ceti Sessions",
            additional_info: {
              duration_ms: 245_000,
              media_player: "Grace",
              grace_track_id: "trk_01",
              grace_source: "grace",
            },
          },
        },
      ],
    });
    expect(exported.listens[0]?.track_metadata.additional_info.grace_track_id).toBe(
      TrackId.make("trk_01"),
    );
  });

  it("decodes Soulseek search, transfer, and import payloads", () => {
    expect(decodeSoulseekSearchRequest({ query: "Grace Note" }).query).toBe("Grace Note");
    const search = decodeSoulseekSearchResponse({
      id: "search-1",
      isComplete: true,
      status: "complete",
      results: [
        {
          username: "peer-1",
          filename: "/music/Erid Ensemble/Grace Note.flac",
          size: 31_457_280,
          bitrate: 1_411,
          durationMs: 245_000,
          slotsFree: true,
          uploadSpeed: 1_000_000,
          queueLength: 0,
        },
      ],
      responses: [
        {
          username: "peer-2",
          uploadSpeed: 500_000,
          queueLength: 1,
          files: [{ filename: "/music/Erid Ensemble/Grace Note.flac", size: 31_457_280 }],
        },
      ],
    });
    expect(search.results?.[0]?.bitrate).toBe(1_411);
    expect(search.responses?.[0]?.files?.[0]?.size).toBe(31_457_280);
    expect(() => decodeSoulseekSearchRequest({ query: "" })).toThrow();

    expect(
      decodeSoulseekTransferRequest({
        peerUsername: "peer-1",
        filename: "/music/Erid Ensemble/Grace Note.flac",
      }).peerUsername,
    ).toBe("peer-1");
    const transfer = decodeSoulseekTransferResponse({
      id: 241,
      status: "completed",
      peer_username: "peer-1",
      filename: "/music/Erid Ensemble/Grace Note.flac",
      size: 31_457_280,
      bytes_transferred: 31_457_280,
      bitrate: 1_411,
      startedAt: 1_796_880_000_000,
      endedAt: null,
    });
    expect(transfer.id).toBe(241);
    expect(transfer.endedAt).toBeNull();

    const importRequest = decodeSoulseekImportRequest({
      peerUsername: "peer-1",
      filename: "/music/Erid Ensemble/Grace Note.flac",
      title: "Grace Note",
      artist: "Erid Ensemble",
      verifyAudio: true,
    });
    expect(importRequest.verifyAudio).toBe(true);
    const imported = decodeSoulseekImportResponse({
      status: "imported",
      title: "Grace Note",
      artist: "Erid Ensemble",
      replayGainApplied: true,
      relativePath: "Grace Inbox/Erid Ensemble/Grace Note.flac",
      indexedTracks: 1,
      upgradedTrack: sampleTrack,
      metadataCleaned: false,
    });
    expect(imported.indexedTracks).toBe(1);
    expect(imported.upgradedTrack.id).toBe(TrackId.make("trk_01"));
  });
});

describe("GraceWsRpcGroup", () => {
  const expectedMethods = [
    "sync.subscribe",
    "metadata.candidates",
    "metadata.apply",
    "lyrics.get",
    "lyrics.candidates",
    "lyrics.apply",
    "library.search",
    "library.stats",
    "library.coverUpgradeStatus",
    "library.triggerCoverUpgrade",
    "library.similar",
    "library.scan",
    "library.setFavorite",
    "library.postMutation",
    "playback.getQueue",
    "playback.putQueue",
    "playback.updateState",
    "playback.recordPlay",
    "memories.list",
    "memories.create",
    "memories.delete",
    "discovery.catalogSearch",
    "discovery.youtubeSearch",
    "discovery.youtubeMatch",
    "discovery.lyrics",
    "discovery.saveOnDemand",
    "discovery.startUpgrade",
    "discovery.getUpgradeStatus",
    "providers.list",
    "providers.updateEnvironment",
  ] as const;

  it("registers every GraceWsRpcGroup method", () => {
    expect(GraceWsRpcGroup.requests.size).toBe(expectedMethods.length);
    for (const method of expectedMethods) {
      expect(GraceWsRpcGroup.requests.has(method)).toBe(true);
    }
  });

  it("models sync.subscribe as a streaming RPC with WsServerMessage elements", () => {
    const subscribe = rpcRequest("sync.subscribe");
    expect(RpcSchema.isStreamSchema(subscribe.successSchema)).toBe(true);
    if (!RpcSchema.isStreamSchema(subscribe.successSchema)) {
      throw new Error("sync.subscribe is not a streaming RPC");
    }
    const hello = decodeRpcSubscribeElement({
      _tag: "Hello",
      user: { id: "usr_01", username: "danie", displayName: "Daniel", role: "admin" },
      syncCursor: 4,
      queue: {
        userId: "usr_01",
        trackIds: [],
        currentIndex: -1,
        positionMs: 0,
        isPlaying: false,
        revision: 1,
        updatedAtMs: 1_796_880_000_000,
      },
    });
    expect(hello._tag).toBe("Hello");

    const streamError = decodeRpcSubscribeError({
      _tag: "GraceRpcNotFoundError",
      error: "missing",
    });
    expect(streamError).toBeInstanceOf(GraceRpcNotFoundError);
    expect(streamError.message).toBe("missing");
  });

  it("round-trips typed RPC errors and representative payloads", () => {
    const errors = [
      new GraceRpcBadRequestError({ error: "bad" }),
      new GraceRpcUnauthorizedError({ error: "unauthorized" }),
      new GraceRpcForbiddenError({ error: "forbidden" }),
      new GraceRpcNotFoundError({ error: "missing" }),
      new GraceRpcConflictError({ error: "conflict" }),
      new GraceRpcServiceUnavailableError({ error: "unavailable" }),
      new GraceRpcInternalError({ error: "internal" }),
    ];
    for (const error of errors) {
      const encoded = encodeGraceRpcError(error);
      expect(encoded._tag).toBe(error._tag);
      const decoded = decodeGraceRpcError(encoded);
      expect(decoded._tag).toBe(error._tag);
      expect(decoded.message).toBe(error.message);
    }

    expect(
      decodeRpcMetadataCandidatesPayload({
        trackId: "trk_01",
        title: "Grace Note",
        artist: "Erid Ensemble",
      }).trackId,
    ).toBe("trk_01");

    const metadataApplyPayload = decodeRpcMetadataApplyPayload({
      trackId: "trk_01",
      album: "Tau Ceti Sessions",
      title: "Grace Note",
      artist: "Erid Ensemble",
      source: "manual",
    });
    expect(metadataApplyPayload.album).toBe("Tau Ceti Sessions");
    expect(
      decodeRpcMetadataApplySuccess({
        track: {
          id: "trk_01",
          title: "Grace Note",
          artist: "Erid Ensemble",
          album: "Tau Ceti Sessions",
          durationMs: 245_000,
          sizeBytes: 31_457_280,
          codec: "flac",
          hasLyrics: true,
          updatedAtMs: 1_796_880_000_000,
        },
        cursor: 9,
        retaggedOnDisk: true,
        formatStatus: "retagged",
        metadataSource: "manual",
      }).cursor,
    ).toBe(9);

    expect(decodeRpcLyricsGetPayload({ trackId: "trk_01" })).toEqual({
      trackId: TrackId.make("trk_01"),
    });
    expect(decodeRpcLyricsGetSuccess(null)).toBeNull();

    expect(decodeRpcSetFavoritePayload({ trackId: "trk_01", favorite: true }).favorite).toBe(true);
    expect(
      decodeRpcSetFavoritePayload({ trackId: "trk_01", favorite: true, delta: true }).delta,
    ).toBe(true);
    const fullSetFavorite = decodeRpcSetFavoriteSuccess({
      trackIds: ["trk_01"],
      favoritedAtMs: { trk_01: 1_796_880_000_000 },
    });
    expect("trackIds" in fullSetFavorite && fullSetFavorite.trackIds).toEqual([
      TrackId.make("trk_01"),
    ]);
    const deltaSetFavorite = decodeRpcSetFavoriteSuccess({
      trackId: "trk_01",
      favorite: true,
      updatedAtMs: 1_796_880_000_000,
    });
    expect("trackId" in deltaSetFavorite && deltaSetFavorite.trackId).toBe(TrackId.make("trk_01"));

    expect(
      decodeRpcPlaybackUpdateStatePayload({
        baseRevision: 1,
        currentIndex: 0,
        positionMs: 1_200,
        isPlaying: true,
      }).baseRevision,
    ).toBe(1);
    expect(
      decodeRpcPlaybackUpdateStateSuccess({
        userId: "usr_01",
        currentIndex: 0,
        positionMs: 1_200,
        isPlaying: true,
        revision: 2,
        membershipRevision: 2,
        updatedAtMs: 1_796_880_000_000,
      }).revision,
    ).toBe(2);

    expect(decodeRpcMemoriesDeletePayload({ id: "mem_01" })).toEqual({
      id: MemoryId.make("mem_01"),
    });

    const upgradePayload = decodeRpcStartUpgradePayload({
      trackId: "od_abc123",
      artist: "Erid Ensemble",
      title: "Grace Note",
      album: "Tau Ceti Sessions",
      durationMs: 245_000,
      searchQuery: "Erid Ensemble Grace Note",
    });
    expect(upgradePayload.trackId).toBe("od_abc123");
    expect(
      decodeRpcStartUpgradeSuccess({
        trackId: "od_abc123",
        artist: "Erid Ensemble",
        title: "Grace Note",
        album: "Tau Ceti Sessions",
        durationMs: 245_000,
        status: "downloading",
        selectedCodec: "flac",
        selectedFilename: "Grace Note.flac",
        transferStatus: "transferring",
        bytesTransferred: 1_048_576,
        totalBytes: 31_457_280,
        progress: 0.033,
        candidateIndex: 1,
        candidateCount: 3,
        updatedAtMs: 1_796_880_000_000,
      }).selectedCodec,
    ).toBe("flac");

    expect(decodeRpcGetUpgradeStatusSuccess(null)).toBeNull();

    const environmentPayload = decodeRpcUpdateEnvironmentPayload({
      providerId: "youtube",
      update: {
        environment: [{ name: "YOUTUBE_API_KEY", value: "key" }],
        remove: ["OLD_KEY"],
      },
    });
    expect(environmentPayload.providerId).toBe("youtube");
    expect(
      decodeRpcUpdateEnvironmentSuccess({
        providers: [
          {
            id: "youtube",
            name: "YouTube",
            description: "YouTube acquisition",
            capabilities: ["search", "stream"],
            supportedEnvironments: ["server"],
            health: { state: "ready" },
            environment: [
              {
                name: "YOUTUBE_API_KEY",
                label: "API key",
                description: "YouTube API key",
                value: "key",
                sensitive: true,
                configured: true,
                source: "stored",
              },
            ],
          },
        ],
      }).providers[0]?.id,
    ).toBe("youtube");
  });

  it.effect("decodes artist detail and album metadata responses", () =>
    Effect.gen(function* () {
      const artist = yield* decodeArtistDetailResponse({
        name: "Nadia Vance",
        portraitUrl: "https://lh3.googleusercontent.com/nadia=w1200",
        bio: "Kyoto-born composer.",
        origin: "Kyoto & Berlin",
        activeSince: "Since 2016",
        monthlyListeners: "1.4M monthly listeners",
        genres: ["Ambient", "Modern Classical"],
        topSongs: [
          {
            title: "Glass Meridian",
            album: "Glass Meridian",
            durationMs: 278_000,
            inLibrary: true,
            libraryTrackId: "trk_01",
          },
        ],
        discography: [
          {
            title: "Glass Meridian",
            year: 2024,
            type: "album",
            trackCount: 11,
            inLibrary: true,
            libraryAlbumKey: "Glass Meridian",
          },
          {
            title: "Winter Tape",
            year: 2021,
            type: "ep",
            trackCount: 4,
            inLibrary: false,
          },
        ],
        similarArtists: [{ name: "Ryuji Sato", inLibrary: false }],
        fetchedAtMs: 1_796_880_000_000,
      });
      expect(artist.discography).toHaveLength(2);
      expect(artist.topSongs[0]?.libraryTrackId).toBe(TrackId.make("trk_01"));

      const album = yield* decodeAlbumMetadataResponse({
        artist: "Nadia Vance",
        album: "Glass Meridian",
        releaseDate: "2024-10-18",
        label: "4AD",
        note: "Recorded across two winters.",
        fetchedAtMs: 1_796_880_000_000,
      });
      expect(album.label).toBe("4AD");
    }),
  );
});

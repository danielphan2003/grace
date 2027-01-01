import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";

import {
  AlbumMetadataResponse,
  ApplyTrackLyricsRequest,
  ApplyTrackLyricsResponse,
  ApplyTrackMetadataRequest,
  ApplyTrackMetadataResponse,
  CoverUpgradeStatus,
  ArtistDetailResponse,
  CreateMusicMemoryInput,
  DeviceCodeApproveResponse,
  DeviceCodePollResponse,
  DeviceCodeRequest,
  EnvironmentCapabilities,
  FederatedGlobalModelResponse,
  FederatedModelUpdateInput,
  HealthResponse,
  HistoryMlPriorsResponse,
  IdentifySongInput,
  IdentifySongResponse,
  LibraryStats,
  ListeningHistoryEntry,
  ListeningHistoryResponse,
  ListeningStatsRange,
  ListeningStatsResponse,
  LyricsDocument,
  MemoryId,
  MusicMemoriesResponse,
  MusicMemory,
  MutationEnvelope,
  PlaybackQueueState,
  ProviderEnvironmentUpdate,
  ProviderSettingsResponse,
  RecordPlayInput,
  ScanSummary,
  ShazamImportInput,
  ShazamImportReport,
  SimilarTracksResponse,
  SyncDeltaResponse,
  SyncEventsResponse,
  TrackId,
  TrackLyricsCandidatesRequest,
  TrackLyricsCandidatesResponse,
  TrackMetadataCandidatesRequest,
  TrackMetadataCandidatesResponse,
  TrackSearchResponse,
  UpdatePlaybackQueueInput,
  UpdatePlaybackStateInput,
  UserIdentity,
  StreamTicketRequest,
  StreamTicketResponse,
  WsTicketResponse,
  YoutubeMusicCommit,
  YoutubeMusicInput,
  YoutubeMusicReport,
} from "./core.ts";
import {
  CreateTokenInput,
  CreateTokenResponse,
  DeviceCodeApproveInput,
  DeviceCodeCreateResponse,
  DeviceCodePollInput,
  DiscoveryLyricsResponse,
  FavoriteMutationResponse,
  FavoritesResponse,
  HistoryExportResponse,
  LogoutResponse,
  MobileExchangeInput,
  MobileExchangeResponse,
  MutationResponse,
  OnDemandCatalogSearchResponse,
  OnDemandMatchResponse,
  OnDemandUpgradeJobResponse,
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
  TokensResponse,
} from "./wire.ts";

export class GraceHttpBadRequestError extends Schema.TaggedError<GraceHttpBadRequestError>()(
  "GraceHttpBadRequestError",
  { error: Schema.String },
  { httpApiStatus: 400 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpUnauthorizedError extends Schema.TaggedError<GraceHttpUnauthorizedError>()(
  "GraceHttpUnauthorizedError",
  { error: Schema.String },
  { httpApiStatus: 401 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpForbiddenError extends Schema.TaggedError<GraceHttpForbiddenError>()(
  "GraceHttpForbiddenError",
  { error: Schema.String },
  { httpApiStatus: 403 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpNotFoundError extends Schema.TaggedError<GraceHttpNotFoundError>()(
  "GraceHttpNotFoundError",
  { error: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpConflictError extends Schema.TaggedError<GraceHttpConflictError>()(
  "GraceHttpConflictError",
  {
    error: Schema.String,
    queue: Schema.optionalKey(PlaybackQueueState),
  },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpPayloadTooLargeError extends Schema.TaggedError<GraceHttpPayloadTooLargeError>()(
  "GraceHttpPayloadTooLargeError",
  { error: Schema.String },
  { httpApiStatus: 413 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpUnsupportedMediaTypeError extends Schema.TaggedError<GraceHttpUnsupportedMediaTypeError>()(
  "GraceHttpUnsupportedMediaTypeError",
  { error: Schema.String },
  { httpApiStatus: 415 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpUnprocessableEntityError extends Schema.TaggedError<GraceHttpUnprocessableEntityError>()(
  "GraceHttpUnprocessableEntityError",
  { error: Schema.String },
  { httpApiStatus: 422 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpUpgradeRequiredError extends Schema.TaggedError<GraceHttpUpgradeRequiredError>()(
  "GraceHttpUpgradeRequiredError",
  { error: Schema.String },
  { httpApiStatus: 426 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpTooManyRequestsError extends Schema.TaggedError<GraceHttpTooManyRequestsError>()(
  "GraceHttpTooManyRequestsError",
  {
    error: Schema.String,
    retryAfterSec: Schema.optionalKey(Schema.Int),
  },
  { httpApiStatus: 429 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpInternalError extends Schema.TaggedError<GraceHttpInternalError>()(
  "GraceHttpInternalError",
  { error: Schema.String },
  { httpApiStatus: 500 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpBadGatewayError extends Schema.TaggedError<GraceHttpBadGatewayError>()(
  "GraceHttpBadGatewayError",
  { error: Schema.String },
  { httpApiStatus: 502 },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceHttpServiceUnavailableError extends Schema.TaggedError<GraceHttpServiceUnavailableError>()(
  "GraceHttpServiceUnavailableError",
  { error: Schema.String },
  { httpApiStatus: 503 },
) {
  override get message(): string {
    return this.error;
  }
}

export const GraceHttpCommonError = Schema.Union([
  GraceHttpBadRequestError,
  GraceHttpUnauthorizedError,
  GraceHttpForbiddenError,
  GraceHttpNotFoundError,
  GraceHttpConflictError,
  GraceHttpPayloadTooLargeError,
  GraceHttpUnsupportedMediaTypeError,
  GraceHttpUnprocessableEntityError,
  GraceHttpUpgradeRequiredError,
  GraceHttpTooManyRequestsError,
  GraceHttpInternalError,
  GraceHttpBadGatewayError,
  GraceHttpServiceUnavailableError,
]);
export type GraceHttpCommonError = typeof GraceHttpCommonError.Type;
export const isGraceHttpCommonError = Schema.is(GraceHttpCommonError);

const AuthReadErrors = [GraceHttpUnauthorizedError, GraceHttpServiceUnavailableError] as const;
const BodyErrors = [
  GraceHttpBadRequestError,
  GraceHttpUnauthorizedError,
  GraceHttpServiceUnavailableError,
] as const;
const AdminErrors = [
  GraceHttpUnauthorizedError,
  GraceHttpForbiddenError,
  GraceHttpServiceUnavailableError,
] as const;

export class GraceSystemHttpApi extends HttpApiGroup.make("system")
  .add(
    HttpApiEndpoint.get("health", "/api/health", {
      success: HealthResponse,
      error: [GraceHttpServiceUnavailableError],
    }),
  )
  .add(
    HttpApiEndpoint.get("capabilities", "/api/capabilities", {
      success: EnvironmentCapabilities,
    }),
  )
  .add(
    HttpApiEndpoint.get("me", "/api/me", {
      success: UserIdentity,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("stats", "/api/stats", {
      success: LibraryStats,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("scan", "/api/scan", {
      success: ScanSummary,
      error: [...AdminErrors, GraceHttpInternalError],
    }),
  ) {}

export class GraceAuthHttpApi extends HttpApiGroup.make("auth")
  .add(
    HttpApiEndpoint.get("mobileLogin", "/api/auth/mobile-login", {
      query: {
        code_challenge: Schema.optionalKey(Schema.String),
        code_challenge_method: Schema.optionalKey(Schema.String),
        state: Schema.optionalKey(Schema.String),
      },
      success: Schema.String.pipe(
        HttpApiSchema.asText({ contentType: "text/html; charset=utf-8" }),
      ),
      error: BodyErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("mobileExchange", "/api/auth/mobile-exchange", {
      payload: MobileExchangeInput,
      success: MobileExchangeResponse,
      error: [...BodyErrors, GraceHttpTooManyRequestsError],
    }),
  )
  .add(
    HttpApiEndpoint.post("logout", "/api/auth/logout", {
      success: LogoutResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("wsTicket", "/api/auth/ws-ticket", {
      success: WsTicketResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("streamTicket", "/api/auth/stream-ticket", {
      payload: StreamTicketRequest,
      success: StreamTicketResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("pair", "/api/auth/pair", {
      success: PairCodeResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("deviceCode", "/api/auth/device-code", {
      payload: DeviceCodeRequest,
      success: DeviceCodeCreateResponse,
      error: [
        GraceHttpBadRequestError,
        GraceHttpTooManyRequestsError,
        GraceHttpServiceUnavailableError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("deviceCodeApprove", "/api/auth/device-code/approve", {
      payload: DeviceCodeApproveInput,
      success: DeviceCodeApproveResponse,
      error: [
        GraceHttpBadRequestError,
        GraceHttpUnauthorizedError,
        GraceHttpTooManyRequestsError,
        GraceHttpServiceUnavailableError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("deviceCodePoll", "/api/auth/device-code/poll", {
      payload: DeviceCodePollInput,
      success: [DeviceCodePollResponse, DeviceCodePollResponse.pipe(HttpApiSchema.status(410))],
      error: [GraceHttpBadRequestError, GraceHttpServiceUnavailableError],
    }),
  )
  .add(
    HttpApiEndpoint.get("tokens", "/api/tokens", {
      success: TokensResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("createToken", "/api/tokens", {
      payload: CreateTokenInput,
      success: CreateTokenResponse.pipe(HttpApiSchema.status(201)),
      error: BodyErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("revokeToken", "/api/tokens/:id", {
      params: { id: Schema.NonEmptyString },
      success: RevokeTokenResponse,
      error: [...BodyErrors, GraceHttpNotFoundError],
    }),
  ) {}

export class GraceLibraryHttpApi extends HttpApiGroup.make("library")
  .add(
    HttpApiEndpoint.get("tracks", "/api/tracks", {
      query: {
        q: Schema.optionalKey(Schema.String),
        limit: Schema.optionalKey(Schema.Int),
      },
      success: TrackSearchResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("prewarmTrack", "/api/tracks/:id/prewarm", {
      params: { id: TrackId },
      query: {
        format: Schema.optionalKey(Schema.Literals(["opus", "aac", "m4a"])),
        bitrate: Schema.optionalKey(Schema.Int),
      },
      success: PrewarmResponse.pipe(HttpApiSchema.status(202)),
      error: [...AuthReadErrors, GraceHttpNotFoundError],
    }),
  )
  .add(
    HttpApiEndpoint.get("lyrics", "/api/tracks/:id/lyrics", {
      params: { id: TrackId },
      success: LyricsDocument,
      error: [...AuthReadErrors, GraceHttpNotFoundError],
    }),
  )
  .add(
    HttpApiEndpoint.post("lyricsCandidates", "/api/tracks/:id/lyrics/candidates", {
      params: { id: TrackId },
      payload: TrackLyricsCandidatesRequest,
      success: TrackLyricsCandidatesResponse,
      error: [...BodyErrors, GraceHttpBadGatewayError],
    }),
  )
  .add(
    HttpApiEndpoint.post("applyLyrics", "/api/tracks/:id/lyrics/apply", {
      params: { id: TrackId },
      payload: ApplyTrackLyricsRequest,
      success: ApplyTrackLyricsResponse,
      error: [
        ...BodyErrors,
        GraceHttpNotFoundError,
        GraceHttpUnprocessableEntityError,
        GraceHttpBadGatewayError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.get("similarTracks", "/api/tracks/:id/similar", {
      params: { id: TrackId },
      query: {
        limit: Schema.optionalKey(Schema.Int),
      },
      success: SimilarTracksResponse,
      error: [...AuthReadErrors, GraceHttpNotFoundError],
    }),
  )
  .add(
    HttpApiEndpoint.post("metadataCandidates", "/api/tracks/:id/metadata/candidates", {
      params: { id: TrackId },
      payload: TrackMetadataCandidatesRequest,
      success: TrackMetadataCandidatesResponse,
      error: [...BodyErrors, GraceHttpNotFoundError, GraceHttpBadGatewayError],
    }),
  )
  .add(
    HttpApiEndpoint.post("applyMetadata", "/api/tracks/:id/metadata/apply", {
      params: { id: TrackId },
      payload: ApplyTrackMetadataRequest,
      success: ApplyTrackMetadataResponse,
      error: [
        ...BodyErrors,
        GraceHttpForbiddenError,
        GraceHttpNotFoundError,
        GraceHttpInternalError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.get("coverUpgradeStatus", "/api/library/cover-upgrades", {
      success: CoverUpgradeStatus,
      error: [...AuthReadErrors, GraceHttpForbiddenError],
    }),
  )
  .add(
    HttpApiEndpoint.post("triggerCoverUpgrade", "/api/library/cover-upgrades/run", {
      success: CoverUpgradeStatus,
      error: [...AuthReadErrors, GraceHttpForbiddenError],
    }),
  )
  .add(
    HttpApiEndpoint.get("favorites", "/api/favorites", {
      success: FavoritesResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("setFavorite", "/api/tracks/:id/favorite", {
      params: { id: TrackId },
      query: {
        delta: Schema.optionalKey(Schema.String),
      },
      success: FavoriteMutationResponse,
      error: [...AuthReadErrors, GraceHttpNotFoundError],
    }),
  )
  .add(
    HttpApiEndpoint.delete("unsetFavorite", "/api/tracks/:id/favorite", {
      params: { id: TrackId },
      query: {
        delta: Schema.optionalKey(Schema.String),
      },
      success: FavoriteMutationResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("previewYoutubeMusicImport", "/api/library/import/ytmusic/preview", {
      payload: YoutubeMusicInput,
      success: YoutubeMusicReport,
      error: BodyErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("commitYoutubeMusicImport", "/api/library/import/ytmusic/commit", {
      payload: YoutubeMusicCommit,
      success: YoutubeMusicReport,
      error: BodyErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("artistDetail", "/api/artists/:name", {
      params: { name: Schema.NonEmptyString },
      success: ArtistDetailResponse,
      error: [...BodyErrors, GraceHttpBadGatewayError],
    }),
  )
  .add(
    HttpApiEndpoint.get("albumMetadata", "/api/albums/metadata", {
      query: {
        artist: Schema.NonEmptyString,
        album: Schema.NonEmptyString,
      },
      success: AlbumMetadataResponse,
      error: [...BodyErrors, GraceHttpBadGatewayError],
    }),
  ) {}

export class GraceSyncHttpApi extends HttpApiGroup.make("sync")
  .add(
    HttpApiEndpoint.get("delta", "/api/sync", {
      query: {
        cursor: Schema.optionalKey(Schema.Int),
        limit: Schema.optionalKey(Schema.Int),
      },
      success: SyncDeltaResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("events", "/api/sync/events", {
      query: {
        cursor: Schema.optionalKey(Schema.Int),
        limit: Schema.optionalKey(Schema.Int),
        favorites: Schema.optionalKey(Schema.String),
      },
      success: SyncEventsResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("mutations", "/api/mutations", {
      payload: MutationEnvelope,
      success: MutationResponse,
      error: BodyErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("ws", "/api/ws", {
      query: {
        ticket: Schema.optionalKey(Schema.String),
      },
      success: HttpApiSchema.Empty(101),
      error: [...AuthReadErrors, GraceHttpUpgradeRequiredError],
    }),
  ) {}

export class GracePlaybackHttpApi extends HttpApiGroup.make("playback")
  .add(
    HttpApiEndpoint.get("queue", "/api/queue", {
      success: PlaybackQueueState,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("putQueue", "/api/queue", {
      payload: UpdatePlaybackQueueInput,
      success: PlaybackQueueState,
      error: BodyErrors,
    }),
  )
  .add(
    HttpApiEndpoint.patch("queueState", "/api/queue/state", {
      payload: UpdatePlaybackStateInput,
      success: QueueStatePatchResponse,
      error: [...BodyErrors, GraceHttpConflictError],
    }),
  )
  .add(
    HttpApiEndpoint.get("history", "/api/history", {
      query: {
        limit: Schema.optionalKey(Schema.Int),
      },
      success: ListeningHistoryResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("historyStats", "/api/history/stats", {
      query: {
        range: Schema.optionalKey(ListeningStatsRange),
        tzOffsetMin: Schema.optionalKey(Schema.Int),
      },
      success: ListeningStatsResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("historyExport", "/api/history/export", {
      query: {
        limit: Schema.optionalKey(Schema.Int),
        offset: Schema.optionalKey(Schema.Int),
        beforeMs: Schema.optionalKey(Schema.Int),
      },
      success: HistoryExportResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("historyMlPriors", "/api/history/ml-priors", {
      query: {
        tzOffsetMin: Schema.optionalKey(Schema.Int),
      },
      success: HistoryMlPriorsResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("recordPlay", "/api/history/play", {
      payload: RecordPlayInput,
      success: ListeningHistoryEntry,
      error: BodyErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("federatedModel", "/api/ml/federated/model", {
      success: FederatedGlobalModelResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("submitFederatedModelUpdate", "/api/ml/federated/update", {
      payload: FederatedModelUpdateInput,
      success: FederatedGlobalModelResponse,
      error: BodyErrors,
    }),
  ) {}

export class GraceMemoriesHttpApi extends HttpApiGroup.make("memories")
  .add(
    HttpApiEndpoint.get("list", "/api/memories", {
      success: MusicMemoriesResponse,
      error: AuthReadErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("create", "/api/memories", {
      payload: CreateMusicMemoryInput,
      success: MusicMemory.pipe(HttpApiSchema.status(201)),
      error: BodyErrors,
    }),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/api/memories/:id", {
      params: { id: MemoryId },
      success: HttpApiSchema.NoContent,
      error: [...BodyErrors, GraceHttpNotFoundError],
    }),
  )
  .add(
    HttpApiEndpoint.post("previewShazamImport", "/api/memories/import/shazam/preview", {
      payload: ShazamImportInput,
      success: ShazamImportReport,
      error: [
        GraceHttpBadRequestError,
        GraceHttpUnauthorizedError,
        GraceHttpPayloadTooLargeError,
        GraceHttpServiceUnavailableError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("commitShazamImport", "/api/memories/import/shazam/commit", {
      payload: ShazamImportInput,
      success: ShazamImportReport,
      error: [
        GraceHttpBadRequestError,
        GraceHttpUnauthorizedError,
        GraceHttpPayloadTooLargeError,
        GraceHttpServiceUnavailableError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("identify", "/api/recognition/identify", {
      payload: IdentifySongInput,
      success: IdentifySongResponse,
      error: [
        GraceHttpBadRequestError,
        GraceHttpUnauthorizedError,
        GraceHttpPayloadTooLargeError,
        GraceHttpUnsupportedMediaTypeError,
        GraceHttpTooManyRequestsError,
        GraceHttpServiceUnavailableError,
      ],
    }),
  ) {}

export class GraceDiscoveryHttpApi extends HttpApiGroup.make("discovery")
  .add(
    HttpApiEndpoint.get("catalogSearch", "/api/discovery/catalog/search", {
      query: {
        q: Schema.String,
      },
      success: OnDemandCatalogSearchResponse,
      error: [...BodyErrors, GraceHttpBadGatewayError],
    }),
  )
  .add(
    HttpApiEndpoint.get("youtubeSearch", "/api/discovery/youtube/search", {
      query: {
        q: Schema.String,
      },
      success: OnDemandYoutubeSearchResponse,
      error: [...BodyErrors, GraceHttpBadGatewayError],
    }),
  )
  .add(
    HttpApiEndpoint.get("youtubeMatch", "/api/discovery/youtube/match", {
      query: {
        artist: Schema.optionalKey(Schema.String),
        title: Schema.String,
        durationMs: Schema.optionalKey(Schema.Int),
      },
      success: OnDemandMatchResponse,
      error: [...BodyErrors, GraceHttpBadGatewayError],
    }),
  )
  .add(
    HttpApiEndpoint.get("lyrics", "/api/discovery/lyrics", {
      query: {
        trackId: Schema.optionalKey(Schema.String),
        artist: Schema.String,
        title: Schema.String,
        album: Schema.optionalKey(Schema.String),
        durationMs: Schema.optionalKey(Schema.Int),
      },
      success: DiscoveryLyricsResponse,
      error: [...BodyErrors, GraceHttpNotFoundError, GraceHttpBadGatewayError],
    }),
  )
  .add(
    HttpApiEndpoint.post("save", "/api/discovery/save", {
      payload: SaveOnDemandPayload,
      success: SaveOnDemandResponse,
      error: BodyErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("startUpgrade", "/api/discovery/upgrade", {
      payload: StartOnDemandUpgradePayload,
      success: OnDemandUpgradeJobResponse,
      error: BodyErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("upgradeStatus", "/api/discovery/upgrade/:trackId", {
      params: { trackId: TrackId },
      success: OnDemandUpgradeJobResponse,
      error: [...AuthReadErrors, GraceHttpNotFoundError],
    }),
  )
  .add(
    HttpApiEndpoint.post("soulseekSearch", "/api/discovery/soulseek/searches", {
      payload: SoulseekSearchRequest,
      success: SoulseekSearchResponse,
      error: [...BodyErrors, GraceHttpTooManyRequestsError],
    }),
  )
  .add(
    HttpApiEndpoint.get("soulseekSearchStatus", "/api/discovery/soulseek/searches/:id", {
      params: { id: Schema.NonEmptyString },
      success: SoulseekSearchResponse,
      error: [...BodyErrors, GraceHttpNotFoundError],
    }),
  )
  .add(
    HttpApiEndpoint.post("soulseekTransfer", "/api/discovery/soulseek/transfers", {
      payload: SoulseekTransferRequest,
      success: SoulseekTransferResponse,
      error: [...BodyErrors, GraceHttpTooManyRequestsError],
    }),
  )
  .add(
    HttpApiEndpoint.get("soulseekTransferStatus", "/api/discovery/soulseek/transfers/:id", {
      params: { id: Schema.NonEmptyString },
      success: SoulseekTransferResponse,
      error: [...BodyErrors, GraceHttpNotFoundError],
    }),
  )
  .add(
    HttpApiEndpoint.post("soulseekImport", "/api/discovery/soulseek/import", {
      payload: SoulseekImportRequest,
      success: SoulseekImportResponse,
      error: [
        ...BodyErrors,
        GraceHttpNotFoundError,
        GraceHttpInternalError,
        GraceHttpBadGatewayError,
      ],
    }),
  ) {}

export class GraceProvidersHttpApi extends HttpApiGroup.make("providers")
  .add(
    HttpApiEndpoint.get("list", "/api/providers", {
      success: ProviderSettingsResponse,
      error: AdminErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("updateEnvironment", "/api/providers/:id/environment", {
      params: { id: Schema.NonEmptyString },
      payload: ProviderEnvironmentUpdate,
      success: ProviderSettingsResponse,
      error: [...AdminErrors, GraceHttpBadRequestError, GraceHttpNotFoundError],
    }),
  ) {}

export class GraceMediaHttpApi extends HttpApiGroup.make("media")
  .add(
    HttpApiEndpoint.get("streamTrack", "/api/tracks/:id/stream", {
      params: { id: TrackId },
      query: {
        format: Schema.optionalKey(Schema.Literals(["opus", "aac", "m4a"])),
        bitrate: Schema.optionalKey(Schema.Int),
        ticket: Schema.optionalKey(Schema.String),
      },
      success: HttpApiSchema.StreamUint8Array({
        contentType: [
          "audio/flac",
          "audio/x-flac",
          "audio/mpeg",
          "audio/mp4",
          "audio/ogg",
          "audio/opus",
          "audio/aac",
          "audio/wav",
          "application/octet-stream",
        ],
      }),
      error: [
        GraceHttpUnauthorizedError,
        GraceHttpForbiddenError,
        GraceHttpNotFoundError,
        GraceHttpInternalError,
        GraceHttpServiceUnavailableError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.get("cover", "/api/covers/:hash", {
      params: { hash: Schema.NonEmptyString },
      query: {
        w: Schema.optionalKey(Schema.Int),
      },
      success: HttpApiSchema.StreamUint8Array({
        contentType: ["image/avif", "image/webp", "image/jpeg", "image/png"],
      }),
      error: [GraceHttpUnauthorizedError, GraceHttpNotFoundError, GraceHttpServiceUnavailableError],
    }),
  )
  .add(
    HttpApiEndpoint.get("generatedCover", "/api/covers/generated", {
      query: {
        album: Schema.optionalKey(Schema.String),
        artist: Schema.optionalKey(Schema.String),
        title: Schema.optionalKey(Schema.String),
        w: Schema.optionalKey(Schema.Int),
      },
      success: HttpApiSchema.StreamUint8Array({
        contentType: "image/svg+xml",
      }),
      error: [GraceHttpUnauthorizedError],
    }),
  )
  .add(
    HttpApiEndpoint.get("youtubeStream", "/api/discovery/youtube/:id/stream", {
      params: { id: Schema.NonEmptyString },
      success: HttpApiSchema.StreamUint8Array({
        contentType: [
          "audio/mpeg",
          "audio/mp4",
          "audio/ogg",
          "audio/opus",
          "audio/webm",
          "audio/aac",
          "audio/flac",
          "application/octet-stream",
        ],
      }),
      error: [
        GraceHttpBadRequestError,
        GraceHttpUnauthorizedError,
        GraceHttpBadGatewayError,
        GraceHttpServiceUnavailableError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.get("discoveryCover", "/api/discovery/cover", {
      query: {
        url: Schema.String,
      },
      success: HttpApiSchema.StreamUint8Array({
        contentType: ["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"],
      }),
      error: [
        GraceHttpBadRequestError,
        GraceHttpUnauthorizedError,
        GraceHttpNotFoundError,
        GraceHttpBadGatewayError,
        GraceHttpServiceUnavailableError,
      ],
    }),
  ) {}

export class GraceHttpApi extends HttpApi.make("grace")
  .add(GraceSystemHttpApi)
  .add(GraceAuthHttpApi)
  .add(GraceLibraryHttpApi)
  .add(GraceSyncHttpApi)
  .add(GracePlaybackHttpApi)
  .add(GraceMemoriesHttpApi)
  .add(GraceDiscoveryHttpApi)
  .add(GraceProvidersHttpApi)
  .add(GraceMediaHttpApi) {}

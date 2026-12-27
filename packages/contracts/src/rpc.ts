import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  ApplyTrackLyricsRequest,
  ApplyTrackLyricsResponse,
  ApplyTrackMetadataRequest,
  ApplyTrackMetadataResponse,
  CoverUpgradeStatus,
  CreateMusicMemoryInput,
  LibraryStats,
  ListeningHistoryEntry,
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
  SimilarTracksResponse,
  TrackId,
  TrackLyricsCandidatesRequest,
  TrackLyricsCandidatesResponse,
  TrackMetadataCandidatesRequest,
  TrackMetadataCandidatesResponse,
  TrackSearchResponse,
  UpdatePlaybackQueueInput,
  UpdatePlaybackStateInput,
  WsServerMessage,
} from "./core.ts";
import {
  DiscoveryLyricsResponse,
  FavoriteMutationResponse as WireFavoriteMutationResponse,
  MutationResponse,
  OnDemandCatalogSearchResponse,
  OnDemandMatchResponse,
  OnDemandUpgradeJobResponse,
  OnDemandYoutubeSearchResponse,
  QueueStatePatchResponse,
  SaveOnDemandPayload,
  SaveOnDemandResponse,
  StartOnDemandUpgradePayload,
} from "./wire.ts";

export class GraceRpcBadRequestError extends Schema.TaggedError<GraceRpcBadRequestError>()(
  "GraceRpcBadRequestError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceRpcUnauthorizedError extends Schema.TaggedError<GraceRpcUnauthorizedError>()(
  "GraceRpcUnauthorizedError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceRpcForbiddenError extends Schema.TaggedError<GraceRpcForbiddenError>()(
  "GraceRpcForbiddenError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceRpcNotFoundError extends Schema.TaggedError<GraceRpcNotFoundError>()(
  "GraceRpcNotFoundError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceRpcConflictError extends Schema.TaggedError<GraceRpcConflictError>()(
  "GraceRpcConflictError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceRpcServiceUnavailableError extends Schema.TaggedError<GraceRpcServiceUnavailableError>()(
  "GraceRpcServiceUnavailableError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export class GraceRpcInternalError extends Schema.TaggedError<GraceRpcInternalError>()(
  "GraceRpcInternalError",
  { error: Schema.String },
) {
  override get message(): string {
    return this.error;
  }
}

export const GraceRpcError = Schema.Union([
  GraceRpcBadRequestError,
  GraceRpcUnauthorizedError,
  GraceRpcForbiddenError,
  GraceRpcNotFoundError,
  GraceRpcConflictError,
  GraceRpcServiceUnavailableError,
  GraceRpcInternalError,
]);
export type GraceRpcError = typeof GraceRpcError.Type;

const Natural = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

const TrackIdPayload = Schema.Struct({ trackId: TrackId });
const MemoryIdPayload = Schema.Struct({ id: MemoryId });
const MetadataCandidatesPayload = Schema.Struct({
  trackId: TrackId,
  ...TrackMetadataCandidatesRequest.fields,
});
const MetadataApplyPayload = Schema.Struct({
  trackId: TrackId,
  ...ApplyTrackMetadataRequest.fields,
});
const LyricsCandidatesPayload = Schema.Struct({
  trackId: TrackId,
  ...TrackLyricsCandidatesRequest.fields,
});
const LyricsApplyPayload = Schema.Struct({
  trackId: TrackId,
  ...ApplyTrackLyricsRequest.fields,
});
const LibrarySearchPayload = Schema.Struct({
  query: Schema.String,
  limit: Schema.optionalKey(Schema.Int),
});
const LibrarySimilarPayload = Schema.Struct({
  trackId: TrackId,
  limit: Schema.optionalKey(Schema.Int),
});
const LibrarySetFavoritePayload = Schema.Struct({
  trackId: TrackId,
  favorite: Schema.Boolean,
  delta: Schema.optionalKey(Schema.Boolean),
});
const DiscoverySearchPayload = Schema.Struct({ query: Schema.NonEmptyString });
const DiscoveryYoutubeMatchPayload = Schema.Struct({
  artist: Schema.String,
  title: Schema.NonEmptyString,
  durationMs: Schema.optionalKey(Natural),
});
const DiscoveryLyricsPayload = Schema.Struct({
  trackId: Schema.optionalKey(Schema.String),
  artist: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  album: Schema.optionalKey(Schema.String),
  durationMs: Schema.optionalKey(Natural),
});
const ProvidersUpdateEnvironmentPayload = Schema.Struct({
  providerId: Schema.NonEmptyString,
  update: ProviderEnvironmentUpdate,
});

const GraceSyncSubscribeRpc = Rpc.make("sync.subscribe", {
  success: WsServerMessage,
  error: GraceRpcError,
  stream: true,
});

const GraceMetadataCandidatesRpc = Rpc.make("metadata.candidates", {
  payload: MetadataCandidatesPayload,
  success: TrackMetadataCandidatesResponse,
  error: GraceRpcError,
});

const GraceMetadataApplyRpc = Rpc.make("metadata.apply", {
  payload: MetadataApplyPayload,
  success: ApplyTrackMetadataResponse,
  error: GraceRpcError,
});

const GraceLyricsGetRpc = Rpc.make("lyrics.get", {
  payload: TrackIdPayload,
  success: Schema.NullOr(LyricsDocument),
  error: GraceRpcError,
});

const GraceLyricsCandidatesRpc = Rpc.make("lyrics.candidates", {
  payload: LyricsCandidatesPayload,
  success: TrackLyricsCandidatesResponse,
  error: GraceRpcError,
});

const GraceLyricsApplyRpc = Rpc.make("lyrics.apply", {
  payload: LyricsApplyPayload,
  success: ApplyTrackLyricsResponse,
  error: GraceRpcError,
});

const GraceLibrarySearchRpc = Rpc.make("library.search", {
  payload: LibrarySearchPayload,
  success: TrackSearchResponse,
  error: GraceRpcError,
});

const GraceLibraryStatsRpc = Rpc.make("library.stats", {
  success: LibraryStats,
  error: GraceRpcError,
});

const GraceLibraryCoverUpgradeStatusRpc = Rpc.make("library.coverUpgradeStatus", {
  success: CoverUpgradeStatus,
  error: GraceRpcError,
});

const GraceLibraryTriggerCoverUpgradeRpc = Rpc.make("library.triggerCoverUpgrade", {
  success: CoverUpgradeStatus,
  error: GraceRpcError,
});

const GraceLibrarySimilarRpc = Rpc.make("library.similar", {
  payload: LibrarySimilarPayload,
  success: SimilarTracksResponse,
  error: GraceRpcError,
});

const GraceLibraryScanRpc = Rpc.make("library.scan", {
  success: ScanSummary,
  error: GraceRpcError,
});

const GraceLibrarySetFavoriteRpc = Rpc.make("library.setFavorite", {
  payload: LibrarySetFavoritePayload,
  success: WireFavoriteMutationResponse,
  error: GraceRpcError,
});

const GraceLibraryPostMutationRpc = Rpc.make("library.postMutation", {
  payload: MutationEnvelope,
  success: MutationResponse,
  error: GraceRpcError,
});

const GracePlaybackGetQueueRpc = Rpc.make("playback.getQueue", {
  success: PlaybackQueueState,
  error: GraceRpcError,
});

const GracePlaybackPutQueueRpc = Rpc.make("playback.putQueue", {
  payload: UpdatePlaybackQueueInput,
  success: PlaybackQueueState,
  error: GraceRpcError,
});

const GracePlaybackUpdateStateRpc = Rpc.make("playback.updateState", {
  payload: UpdatePlaybackStateInput,
  success: QueueStatePatchResponse,
  error: GraceRpcError,
});

const GracePlaybackRecordPlayRpc = Rpc.make("playback.recordPlay", {
  payload: RecordPlayInput,
  success: ListeningHistoryEntry,
  error: GraceRpcError,
});

const GraceMemoriesListRpc = Rpc.make("memories.list", {
  success: MusicMemoriesResponse,
  error: GraceRpcError,
});

const GraceMemoriesCreateRpc = Rpc.make("memories.create", {
  payload: CreateMusicMemoryInput,
  success: MusicMemory,
  error: GraceRpcError,
});

const GraceMemoriesDeleteRpc = Rpc.make("memories.delete", {
  payload: MemoryIdPayload,
  success: Schema.Void,
  error: GraceRpcError,
});

const GraceDiscoveryCatalogSearchRpc = Rpc.make("discovery.catalogSearch", {
  payload: DiscoverySearchPayload,
  success: OnDemandCatalogSearchResponse,
  error: GraceRpcError,
});

const GraceDiscoveryYoutubeSearchRpc = Rpc.make("discovery.youtubeSearch", {
  payload: DiscoverySearchPayload,
  success: OnDemandYoutubeSearchResponse,
  error: GraceRpcError,
});

const GraceDiscoveryYoutubeMatchRpc = Rpc.make("discovery.youtubeMatch", {
  payload: DiscoveryYoutubeMatchPayload,
  success: OnDemandMatchResponse,
  error: GraceRpcError,
});

const GraceDiscoveryLyricsRpc = Rpc.make("discovery.lyrics", {
  payload: DiscoveryLyricsPayload,
  success: Schema.NullOr(DiscoveryLyricsResponse),
  error: GraceRpcError,
});

const GraceDiscoverySaveOnDemandRpc = Rpc.make("discovery.saveOnDemand", {
  payload: SaveOnDemandPayload,
  success: SaveOnDemandResponse,
  error: GraceRpcError,
});

const GraceDiscoveryStartUpgradeRpc = Rpc.make("discovery.startUpgrade", {
  payload: StartOnDemandUpgradePayload,
  success: OnDemandUpgradeJobResponse,
  error: GraceRpcError,
});

const GraceDiscoveryGetUpgradeStatusRpc = Rpc.make("discovery.getUpgradeStatus", {
  payload: TrackIdPayload,
  success: Schema.NullOr(OnDemandUpgradeJobResponse),
  error: GraceRpcError,
});

const GraceProvidersListRpc = Rpc.make("providers.list", {
  success: ProviderSettingsResponse,
  error: GraceRpcError,
});

const GraceProvidersUpdateEnvironmentRpc = Rpc.make("providers.updateEnvironment", {
  payload: ProvidersUpdateEnvironmentPayload,
  success: ProviderSettingsResponse,
  error: GraceRpcError,
});

export const GraceWsRpcGroup = RpcGroup.make(
  GraceSyncSubscribeRpc,
  GraceMetadataCandidatesRpc,
  GraceMetadataApplyRpc,
  GraceLyricsGetRpc,
  GraceLyricsCandidatesRpc,
  GraceLyricsApplyRpc,
  GraceLibrarySearchRpc,
  GraceLibraryStatsRpc,
  GraceLibraryCoverUpgradeStatusRpc,
  GraceLibraryTriggerCoverUpgradeRpc,
  GraceLibrarySimilarRpc,
  GraceLibraryScanRpc,
  GraceLibrarySetFavoriteRpc,
  GraceLibraryPostMutationRpc,
  GracePlaybackGetQueueRpc,
  GracePlaybackPutQueueRpc,
  GracePlaybackUpdateStateRpc,
  GracePlaybackRecordPlayRpc,
  GraceMemoriesListRpc,
  GraceMemoriesCreateRpc,
  GraceMemoriesDeleteRpc,
  GraceDiscoveryCatalogSearchRpc,
  GraceDiscoveryYoutubeSearchRpc,
  GraceDiscoveryYoutubeMatchRpc,
  GraceDiscoveryLyricsRpc,
  GraceDiscoverySaveOnDemandRpc,
  GraceDiscoveryStartUpgradeRpc,
  GraceDiscoveryGetUpgradeStatusRpc,
  GraceProvidersListRpc,
  GraceProvidersUpdateEnvironmentRpc,
);

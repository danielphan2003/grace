import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  DeviceCodeApproveRequest,
  DeviceCodePollRequest,
  DeviceCodeResponse,
  LyricsDocument,
  MobileExchangeRequest,
  MobilePairResponse,
  MutationReceipt,
  PlayEventSource,
  PlaybackQueueStatePatch,
  Track,
  TrackId,
  UserIdentity,
} from "./core.ts";

const Natural = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));

export const OnDemandCatalogSong = Schema.Struct({
  id: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  artist: Schema.NonEmptyString,
  album: Schema.String,
  durationMs: Natural,
  artworkUrl: Schema.optionalKey(Schema.NonEmptyString),
  artworkThumbUrl: Schema.optionalKey(Schema.NonEmptyString),
  youtubeVideoId: Schema.optionalKey(Schema.NonEmptyString),
});
export interface OnDemandCatalogSong extends Schema.Schema.Type<typeof OnDemandCatalogSong> {}

export const OnDemandYoutubeCandidate = Schema.Struct({
  id: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  channel: Schema.String,
  durationMs: Natural,
  thumbnailUrl: Schema.optionalKey(Schema.NonEmptyString),
});
export interface OnDemandYoutubeCandidate extends Schema.Schema.Type<
  typeof OnDemandYoutubeCandidate
> {}

export const OnDemandCatalogSearchResponse = Schema.Struct({
  results: Schema.Array(OnDemandCatalogSong),
});
export interface OnDemandCatalogSearchResponse extends Schema.Schema.Type<
  typeof OnDemandCatalogSearchResponse
> {}

export const OnDemandYoutubeSearchResponse = Schema.Struct({
  results: Schema.Array(OnDemandYoutubeCandidate),
});
export interface OnDemandYoutubeSearchResponse extends Schema.Schema.Type<
  typeof OnDemandYoutubeSearchResponse
> {}

export const OnDemandMatchResponse = Schema.Struct({
  best: Schema.NullOr(OnDemandYoutubeCandidate),
  candidates: Schema.Array(OnDemandYoutubeCandidate),
});
export interface OnDemandMatchResponse extends Schema.Schema.Type<typeof OnDemandMatchResponse> {}

export const OnDemandUpgradeStatus = Schema.Literals([
  "searching",
  "downloading",
  "importing",
  "ready",
  "no_match",
  "failed",
]);
export type OnDemandUpgradeStatus = typeof OnDemandUpgradeStatus.Type;

/** Wire shape returned by /api/discovery/upgrade and /api/discovery/upgrade/:trackId. */
export const OnDemandUpgradeJobResponse = Schema.Struct({
  trackId: Schema.NonEmptyString,
  artist: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  album: Schema.String,
  durationMs: Natural,
  status: OnDemandUpgradeStatus,
  selectedCodec: Schema.optionalKey(Schema.String),
  selectedBitrateKbps: Schema.optionalKey(Schema.Int),
  selectedFilename: Schema.optionalKey(Schema.String),
  peerUsername: Schema.optionalKey(Schema.String),
  transferStatus: Schema.optionalKey(Schema.String),
  bytesTransferred: Schema.optionalKey(Natural),
  totalBytes: Schema.optionalKey(Natural),
  progress: Schema.optionalKey(Schema.Finite),
  candidateIndex: Schema.optionalKey(Schema.Int),
  candidateCount: Schema.optionalKey(Schema.Int),
  upgradedTrack: Schema.optionalKey(Track),
  verifiedQualityScore: Schema.optionalKey(Schema.Finite),
  verifiedLossless: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.String),
  updatedAtMs: Schema.Int,
});
export interface OnDemandUpgradeJobResponse extends Schema.Schema.Type<
  typeof OnDemandUpgradeJobResponse
> {}

export const SaveOnDemandPayload = Schema.Struct({
  trackId: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  artist: Schema.NonEmptyString,
  album: Schema.String,
  durationMs: Natural,
  youtubeVideoId: Schema.NonEmptyString,
  artworkUrl: Schema.optionalKey(Schema.String),
  favorite: Schema.optionalKey(Schema.Boolean),
});
export interface SaveOnDemandPayload extends Schema.Schema.Type<typeof SaveOnDemandPayload> {}

export const SaveOnDemandResponse = Schema.Struct({
  track: Track,
  trackIds: Schema.optionalKey(Schema.Array(TrackId)),
});
export interface SaveOnDemandResponse extends Schema.Schema.Type<typeof SaveOnDemandResponse> {}

export const StartOnDemandUpgradePayload = Schema.Struct({
  trackId: Schema.NonEmptyString,
  artist: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  album: Schema.String,
  durationMs: Natural,
  artworkUrl: Schema.optionalKey(Schema.String),
  searchQuery: Schema.optionalKey(Schema.String),
});
export interface StartOnDemandUpgradePayload extends Schema.Schema.Type<
  typeof StartOnDemandUpgradePayload
> {}

export const DiscoveryLyricsResponse = LyricsDocument;
export type DiscoveryLyricsResponse = typeof DiscoveryLyricsResponse.Type;

export const FavoritesResponse = Schema.Struct({
  trackIds: Schema.Array(TrackId),
  favoritedAtMs: Schema.Record(Schema.String, Schema.Int).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
});
export interface FavoritesResponse extends Schema.Schema.Type<typeof FavoritesResponse> {}

export const FavoriteToggleResponse = Schema.Struct({
  trackId: TrackId,
  favorite: Schema.Boolean,
  updatedAtMs: Schema.Int,
});
export interface FavoriteToggleResponse extends Schema.Schema.Type<typeof FavoriteToggleResponse> {}

export const FavoriteMutationResponse = Schema.Union([FavoritesResponse, FavoriteToggleResponse]);
export type FavoriteMutationResponse = typeof FavoriteMutationResponse.Type;

export const PrewarmResponse = Schema.Struct({
  accepted: Schema.Literal(true),
  trackId: TrackId,
});
export interface PrewarmResponse extends Schema.Schema.Type<typeof PrewarmResponse> {}

export const MutationResponse = MutationReceipt;
export type MutationResponse = typeof MutationResponse.Type;

export const QueueStatePatchResponse = PlaybackQueueStatePatch;
export type QueueStatePatchResponse = typeof QueueStatePatchResponse.Type;

export const ApiTokenItem = Schema.Struct({
  id: Schema.NonEmptyString,
  label: Schema.String,
  createdAtMs: Schema.Int,
  lastUsedAtMs: Schema.NullOr(Schema.Int),
});
export interface ApiTokenItem extends Schema.Schema.Type<typeof ApiTokenItem> {}

export const TokensResponse = Schema.Struct({
  tokens: Schema.Array(ApiTokenItem),
});
export interface TokensResponse extends Schema.Schema.Type<typeof TokensResponse> {}

export const CreateTokenInput = Schema.Struct({
  label: Schema.optionalKey(Schema.String),
});
export interface CreateTokenInput extends Schema.Schema.Type<typeof CreateTokenInput> {}

export const CreateTokenResponse = Schema.Struct({
  token: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  label: Schema.String,
  createdAtMs: Schema.Int,
});
export interface CreateTokenResponse extends Schema.Schema.Type<typeof CreateTokenResponse> {}

export const RevokeTokenResponse = Schema.Struct({
  revoked: Schema.Literal(true),
  id: Schema.NonEmptyString,
});
export interface RevokeTokenResponse extends Schema.Schema.Type<typeof RevokeTokenResponse> {}

export const LogoutResponse = Schema.Struct({
  ok: Schema.Literal(true),
});
export interface LogoutResponse extends Schema.Schema.Type<typeof LogoutResponse> {}

export const PairCodeResponse = MobilePairResponse;
export type PairCodeResponse = typeof PairCodeResponse.Type;

export const MobileExchangeInput = MobileExchangeRequest;
export type MobileExchangeInput = typeof MobileExchangeInput.Type;

export const MobileExchangeResponse = Schema.Struct({
  token: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  label: Schema.String,
  user: UserIdentity,
});
export interface MobileExchangeResponse extends Schema.Schema.Type<typeof MobileExchangeResponse> {}

export const DeviceCodeCreateResponse = DeviceCodeResponse;
export type DeviceCodeCreateResponse = typeof DeviceCodeCreateResponse.Type;

export const DeviceCodeApproveInput = DeviceCodeApproveRequest;
export type DeviceCodeApproveInput = typeof DeviceCodeApproveInput.Type;

export const DeviceCodePollInput = DeviceCodePollRequest;
export type DeviceCodePollInput = typeof DeviceCodePollInput.Type;

export const HistoryExportListen = Schema.Struct({
  listened_at: Natural,
  track_metadata: Schema.Struct({
    artist_name: Schema.String,
    track_name: Schema.String,
    release_name: Schema.String,
    additional_info: Schema.Struct({
      duration_ms: Natural,
      media_player: Schema.Literal("Grace"),
      grace_track_id: Schema.optionalKey(TrackId),
      grace_source: PlayEventSource,
    }),
  }),
});
export interface HistoryExportListen extends Schema.Schema.Type<typeof HistoryExportListen> {}

export const HistoryExportResponse = Schema.Struct({
  format: Schema.Literal("listenbrainz"),
  exportedAtMs: Schema.Int,
  username: Schema.NonEmptyString,
  count: Natural,
  listens: Schema.Array(HistoryExportListen),
});
export interface HistoryExportResponse extends Schema.Schema.Type<typeof HistoryExportResponse> {}

export const SoulseekSearchRequest = Schema.Struct({
  query: Schema.NonEmptyString,
});
export interface SoulseekSearchRequest extends Schema.Schema.Type<typeof SoulseekSearchRequest> {}

export const SoulseekSearchResult = Schema.Struct({
  username: Schema.optionalKey(Schema.String),
  filename: Schema.optionalKey(Schema.String),
  size: Schema.optionalKey(Schema.Finite),
  bitrate: Schema.optionalKey(Schema.Finite),
  bitRate: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  length: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  durationMs: Schema.optionalKey(Schema.Finite),
  hasFreeUploadSlot: Schema.optionalKey(Schema.Boolean),
  slotsFree: Schema.optionalKey(Schema.Boolean),
  uploadSpeed: Schema.optionalKey(Schema.Finite),
  queueLength: Schema.optionalKey(Schema.Finite),
});
export interface SoulseekSearchResult extends Schema.Schema.Type<typeof SoulseekSearchResult> {}

export const SoulseekPeerResponse = Schema.Struct({
  username: Schema.optionalKey(Schema.String),
  uploadSpeed: Schema.optionalKey(Schema.Finite),
  queueLength: Schema.optionalKey(Schema.Finite),
  hasFreeUploadSlot: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(Schema.Array(SoulseekSearchResult)),
});
export interface SoulseekPeerResponse extends Schema.Schema.Type<typeof SoulseekPeerResponse> {}

export const SoulseekSearchResponse = Schema.Struct({
  id: Schema.NonEmptyString,
  isComplete: Schema.optionalKey(Schema.Boolean),
  status: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
  results: Schema.optionalKey(Schema.Array(SoulseekSearchResult)),
  responses: Schema.optionalKey(Schema.Array(SoulseekPeerResponse)),
});
export interface SoulseekSearchResponse extends Schema.Schema.Type<typeof SoulseekSearchResponse> {}

export const SoulseekTransferRequest = Schema.Struct({
  peerUsername: Schema.NonEmptyString,
  filename: Schema.NonEmptyString,
});
export interface SoulseekTransferRequest extends Schema.Schema.Type<
  typeof SoulseekTransferRequest
> {}

const SoulseekTransferId = Schema.Union([Schema.String, Schema.Int]);
const SoulseekTimestamp = Schema.NullOr(Schema.Union([Schema.String, Schema.Int]));

export const SoulseekTransferResponse = Schema.Struct({
  id: Schema.optionalKey(SoulseekTransferId),
  status: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(Schema.String),
  peer_username: Schema.optionalKey(Schema.String),
  peerUsername: Schema.optionalKey(Schema.String),
  username: Schema.optionalKey(Schema.String),
  filename: Schema.optionalKey(Schema.String),
  size: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  bytes_transferred: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  bytesTransferred: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  bitrate: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  bitRate: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  length: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  created_at: Schema.optionalKey(SoulseekTimestamp),
  requestedAt: Schema.optionalKey(SoulseekTimestamp),
  enqueuedAt: Schema.optionalKey(SoulseekTimestamp),
  started_at: Schema.optionalKey(SoulseekTimestamp),
  startedAt: Schema.optionalKey(SoulseekTimestamp),
  updated_at: Schema.optionalKey(SoulseekTimestamp),
  endedAt: Schema.optionalKey(SoulseekTimestamp),
});
export interface SoulseekTransferResponse extends Schema.Schema.Type<
  typeof SoulseekTransferResponse
> {}

export const SoulseekImportRequest = Schema.Struct({
  peerUsername: Schema.NonEmptyString,
  filename: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  artist: Schema.NonEmptyString,
  verifyAudio: Schema.optionalKey(Schema.Boolean),
});
export interface SoulseekImportRequest extends Schema.Schema.Type<typeof SoulseekImportRequest> {}

export const SoulseekImportResponse = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  artist: Schema.optionalKey(Schema.String),
  replayGainApplied: Schema.optionalKey(Schema.Boolean),
  relativePath: Schema.optionalKey(Schema.String),
  indexedTracks: Natural,
  upgradedTrack: Track,
  metadataCleaned: Schema.Boolean,
});
export interface SoulseekImportResponse extends Schema.Schema.Type<typeof SoulseekImportResponse> {}

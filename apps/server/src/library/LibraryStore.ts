// @effect-diagnostics nodeBuiltinImport:off -- External cover file storage on disk alongside the SQLite database.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  LibraryPlaylist,
  type YoutubeMusicExport,
  type YoutubeMusicCommit,
  type YoutubeMusicReport,
  AudioCodec,
  FederatedGlobalModelResponse,
  isNonEmptyString,
  isNonNegativeSafeInt,
  isNullOrFinite,
  isNullOrSafeInt,
  isNullOrString,
  type FederatedModelUpdateInput,
  FederatedModelWeights,
  HistoryMlArtistPrior,
  HistoryMlPriorsResponse,
  HistoryMlTrackPrior,
  LibraryStats,
  ListeningHistoryEntry,
  type ListeningStatsRange,
  ListeningStatsResponse,
  LyricsDocument,
  LyricsFormat,
  MemoryId,
  MemorySource,
  type ShazamImportReport,
  MusicMemory,
  type MutationEnvelope,
  MutationReceipt,
  PlayEventEntry,
  PlayEventSource,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  type RecordPlayInput,
  SyncCursor,
  SyncDeltaResponse,
  SyncEvent,
  SyncEventsResponse,
  TopAlbumStat,
  TopArtistStat,
  TopTrackStat,
  Track,
  TrackId,
  type UpdatePlaybackQueueInput,
  type UpdatePlaybackStateInput,
  UserId,
  UserIdentity,
  UserRole,
} from "@grace/contracts";
import {
  aggregateFederatedUpdate,
  createDefaultFederatedWeights,
  DAYPARTS,
  decomposeLocalTime,
  FEDERATED_MODEL_VERSION,
  isCompatibleFederatedWeights,
} from "../../../../packages/domain/src/playbackMl.ts";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as CoverVariants from "./CoverVariants.ts";
import * as LyricsCodec from "./LyricsCodec.ts";
import * as YoutubeMusicImport from "./YoutubeMusicImport.ts";
import * as SearchText from "./SearchText.ts";
import * as ShazamImport from "./ShazamImport.ts";
import { normalizeArtists } from "../scanner/FlacParser.ts";

export class LibraryStoreError extends Schema.TaggedError<LibraryStoreError>()(
  "LibraryStoreError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Library store operation failed: ${this.operation}.`;
  }
}

const MetadataCacheRow = Schema.Struct({
  cache_key: Schema.String,
  payload_json: Schema.String,
  fetched_at_ms: Schema.Number,
  expires_at_ms: Schema.Number,
});
const decodeMetadataCacheRows = Schema.decodeUnknownEffect(Schema.Array(MetadataCacheRow));

export interface UpsertTrackInput {
  readonly track: Track;
  readonly filePath: string;
  readonly mtimeMs?: number | undefined;
  readonly sourceFingerprint?: string | undefined;
}

export interface TrackFileRecord {
  readonly track: Track;
  readonly filePath: string;
  readonly mtimeMs: number;
}

export interface TrackIndexEntry {
  readonly id: TrackId;
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
  readonly sourceFingerprint: string | undefined;
  readonly audioUpdatedAtMs: number | undefined;
}

export type UpdatePlaybackStateResult =
  | {
      readonly applied: true;
      readonly statePatch: PlaybackQueueStatePatch;
      readonly cursor: SyncCursor;
    }
  | {
      readonly applied: false;
      readonly queue: PlaybackQueueState;
      readonly statePatch: PlaybackQueueStatePatch;
      readonly cursor: SyncCursor;
    };

export interface CoverAsset {
  readonly hash: string;
  readonly mimeType: string;
  readonly data: Uint8Array;
  readonly sizeBytes: number;
  readonly optimizeAttempted?: boolean;
}

export interface CoverMeta {
  readonly hash: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly optimizeAttempted: boolean;
  readonly version: number;
  readonly width?: number;
  readonly height?: number;
}

export interface CoverOptimizationCandidate {
  readonly hash: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly optimizeAttempts: number;
  readonly version: number;
}

export interface CoverOptimizationGuard {
  readonly expectedVersion: number;
  readonly expectedMimeType: string;
  readonly expectedSizeBytes: number;
}

export interface CompactStorageSummary {
  readonly compressedLyrics: number;
  readonly externalizedCovers: number;
}

export interface CoverCacheStats {
  readonly metaEntries: number;
  readonly bytesEntries: number;
  readonly bytesTotal: number;
  readonly maxBytes: number;
}

export interface UserRecord extends UserIdentity {
  readonly subsonicPassword: string | undefined;
}

export interface ApiTokenSummary {
  readonly id: string;
  readonly label: string;
  readonly createdAtMs: number;
  readonly lastUsedAtMs: number | null;
}

export interface MetadataCacheEntry {
  readonly cacheKey: string;
  readonly payloadJson: string;
  readonly fetchedAtMs: number;
  readonly expiresAtMs: number;
}

export interface AlbumSummary {
  readonly name: string;
  readonly artist: string;
  readonly trackCount: number;
  readonly durationMs: number;
  readonly coverHash: string | undefined;
}

export interface ArtistSummary {
  readonly name: string;
  readonly albumCount: number;
  readonly trackCount: number;
  readonly coverHash: string | undefined;
}

export interface MobileAuthCodeRecord {
  readonly user: UserIdentity;
  readonly codeChallenge: string | undefined;
  readonly state: string | undefined;
  readonly expiresAtMs: number;
}

export type DevicePairPollResult =
  | { readonly status: "pending"; readonly expiresAtMs: number }
  | { readonly status: "approved"; readonly user: UserIdentity; readonly label: string }
  | { readonly status: "expired" };

export interface RecordPlayOptions {
  readonly preservePosition?: boolean | undefined;
  readonly source?: PlayEventSource | undefined;
}

interface RecordPlayBatchOptions extends RecordPlayOptions {
  /** If any track is missing, return an empty batch without writing any plays. */
  readonly requireAllTracks?: boolean;
}

export interface UserTasteProfile {
  readonly favoriteTrackIds: ReadonlySet<string>;
  readonly trackPlayCounts: ReadonlyMap<string, number>;
  readonly artistPlayCounts: ReadonlyMap<string, number>;
  readonly recentlyPlayedTrackIds: ReadonlySet<string>;
}

interface CachedTasteProfile {
  readonly profile: UserTasteProfile;
  readonly recentCutoffMs: number;
  readonly minRecentPlayedAtMs: number | null;
}

export interface AppliedMutationResult {
  readonly receipt: MutationReceipt;
  readonly favoriteDelta?:
    | {
        readonly trackId: TrackId;
        readonly favorite: boolean;
        readonly updatedAtMs: number;
      }
    | undefined;
  readonly queue?: PlaybackQueueState | undefined;
  readonly queueStatePatch?: PlaybackQueueStatePatch | undefined;
  readonly historyEntry?: ListeningHistoryEntry | undefined;
}

interface FavoriteToggleResult {
  readonly trackId: TrackId;
  readonly favorite: boolean;
  readonly updatedAtMs: number;
  readonly cursor: SyncCursor;
}

export interface BatchTrackUpsertItem {
  readonly input: UpsertTrackInput;
  readonly lyrics?:
    | {
        readonly doc: LyricsDocument;
        readonly sourceMtimeMs: number;
      }
    | undefined;
}

export interface TrackMetadataVerification {
  readonly metadataVerifiedAt: number | null;
  readonly metadataSource: string | null;
}

export interface ApplyTrackMetadataUpdateInput {
  readonly id: TrackId;
  readonly title: string;
  readonly artist: string;
  readonly artists: ReadonlyArray<string>;
  readonly album: string;
  readonly trackNumber?: number | undefined;
  readonly discNumber?: number | undefined;
  readonly coverHash?: string | undefined;
  readonly verifiedAtMs: number | null;
  readonly source: string;
  readonly updatedAtMs: number;
}

interface SetTrackMetadataVerificationInput {
  readonly verifiedAtMs: number | null;
  readonly source: string;
}

interface ProviderEnvironmentEntry {
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
}

interface UpsertUserInput {
  readonly username: string;
  readonly displayName: string;
  readonly role: UserRole;
  readonly subsonicPassword?: string | undefined;
}

interface CreateApiTokenInput {
  readonly id: string;
  readonly userId: UserId;
  readonly label: string;
  readonly tokenHash: string;
}

interface CreateMobileAuthCodeInput {
  readonly codeHash: string;
  readonly user: UserIdentity;
  readonly codeChallenge?: string | undefined;
  readonly state?: string | undefined;
  readonly expiresAtMs: number;
  readonly createdAtMs: number;
}

interface CreateDevicePairCodeInput {
  readonly secretHash: string;
  readonly codeHash: string;
  readonly label: string;
  readonly expiresAtMs: number;
  readonly createdAtMs: number;
}

interface ApproveDevicePairCodeInput {
  readonly codeHash: string;
  readonly user: UserIdentity;
  readonly nowMs: number;
}

interface CreateWsTicketInput {
  readonly ticketHash: string;
  readonly user: UserIdentity;
  readonly expiresAtMs: number;
  readonly nowMs: number;
}

interface CreateStreamTicketInput {
  readonly ticketHash: string;
  readonly user: UserIdentity;
  readonly trackId: TrackId;
  readonly expiresAtMs: number;
  readonly nowMs: number;
}

export class LibraryStore extends Context.Service<
  LibraryStore,
  {
    readonly environmentId: string;
    readonly upsertTrack: (input: UpsertTrackInput) => Effect.Effect<SyncCursor, LibraryStoreError>;
    readonly upsertTrackBatch: (
      items: ReadonlyArray<BatchTrackUpsertItem>,
    ) => Effect.Effect<SyncCursor, LibraryStoreError>;
    readonly searchTracks: (
      query: string,
      limit?: number,
      offset?: number,
    ) => Effect.Effect<ReadonlyArray<Track>, LibraryStoreError>;
    readonly getTrack: (id: TrackId) => Effect.Effect<Option.Option<Track>, LibraryStoreError>;
    readonly getTracksByIds: (
      ids: ReadonlyArray<TrackId>,
    ) => Effect.Effect<ReadonlyArray<Track>, LibraryStoreError>;
    readonly getTrackFile: (
      id: TrackId,
    ) => Effect.Effect<Option.Option<TrackFileRecord>, LibraryStoreError>;
    readonly getTrackMetadataVerification: (
      id: TrackId,
    ) => Effect.Effect<Option.Option<TrackMetadataVerification>, LibraryStoreError>;
    readonly setTrackMetadataVerification: (
      id: TrackId,
      input: SetTrackMetadataVerificationInput,
    ) => Effect.Effect<void, LibraryStoreError>;
    readonly applyTrackMetadataUpdate: (
      input: ApplyTrackMetadataUpdateInput,
    ) => Effect.Effect<
      Option.Option<{ readonly track: Track; readonly cursor: SyncCursor }>,
      LibraryStoreError
    >;
    readonly updateTrackCover: (
      id: TrackId,
      coverHash: string,
      updatedAtMs: number,
    ) => Effect.Effect<Option.Option<SyncCursor>, LibraryStoreError>;
    readonly listTrackIndex: () => Effect.Effect<ReadonlyArray<TrackIndexEntry>, LibraryStoreError>;
    readonly listIgnoredTrackPaths: () => Effect.Effect<
      ReadonlyMap<string, string>,
      LibraryStoreError
    >;
    readonly getTrackIndexByFilePath: (
      filePath: string,
    ) => Effect.Effect<Option.Option<TrackIndexEntry>, LibraryStoreError>;
    readonly listTrackIndexByFilePathPrefix: (
      prefix: string,
    ) => Effect.Effect<ReadonlyArray<TrackIndexEntry>, LibraryStoreError>;
    readonly removeTrackById: (id: TrackId) => Effect.Effect<SyncCursor, LibraryStoreError>;
    readonly removeTrackBatch: (
      ids: ReadonlyArray<TrackId>,
    ) => Effect.Effect<SyncCursor, LibraryStoreError>;
    readonly transferFavoritesAndRemoveTrack: (
      fromTrackId: TrackId,
      toTrackId: TrackId,
    ) => Effect.Effect<
      {
        readonly cursor: SyncCursor;
        readonly updatedFavorites: ReadonlyArray<{
          readonly userId: UserId;
          readonly trackIds: ReadonlyArray<TrackId>;
        }>;
        readonly updatedPlaylists: ReadonlyArray<{
          readonly userId: UserId;
          readonly playlists: ReadonlyArray<LibraryPlaylist>;
        }>;
        readonly updatedQueues: ReadonlyArray<PlaybackQueueState>;
      },
      LibraryStoreError
    >;
    readonly upsertLyrics: (
      doc: LyricsDocument,
      sourceMtimeMs: number,
    ) => Effect.Effect<void, LibraryStoreError>;
    readonly listProviderEnvironment: () => Effect.Effect<
      ReadonlyArray<{
        readonly providerId: string;
        readonly name: string;
        readonly value: string;
        readonly sensitive: boolean;
      }>,
      LibraryStoreError
    >;
    readonly replaceProviderEnvironment: (
      providerId: string,
      entries: ReadonlyArray<ProviderEnvironmentEntry>,
    ) => Effect.Effect<void, LibraryStoreError>;
    readonly upsertLyricsAndMarkTrack: (
      doc: LyricsDocument,
      sourceMtimeMs: number,
    ) => Effect.Effect<SyncCursor, LibraryStoreError>;
    readonly listTracksMissingLyrics: (
      limit: number,
      options?: {
        readonly excludeTrackIds?: ReadonlyArray<TrackId>;
      },
    ) => Effect.Effect<
      ReadonlyArray<{
        readonly track: Track;
        readonly filePath: string;
        readonly mtimeMs: number;
      }>,
      LibraryStoreError
    >;
    readonly getLyrics: (
      trackId: TrackId,
    ) => Effect.Effect<Option.Option<LyricsDocument>, LibraryStoreError>;
    readonly getLyricsEntry: (
      trackId: TrackId,
    ) => Effect.Effect<
      Option.Option<{ readonly doc: LyricsDocument; readonly sourceMtimeMs: number }>,
      LibraryStoreError
    >;
    readonly upsertCover: (cover: CoverAsset) => Effect.Effect<void, LibraryStoreError>;
    readonly replaceCover: (
      cover: CoverAsset,
      guard?: CoverOptimizationGuard,
    ) => Effect.Effect<boolean, LibraryStoreError>;
    readonly setCoverDimensions: (
      hash: string,
      width: number,
      height: number,
    ) => Effect.Effect<void, LibraryStoreError>;
    readonly setCoverDimensionsBatch: (
      entries: ReadonlyArray<{
        readonly hash: string;
        readonly width: number;
        readonly height: number;
      }>,
    ) => Effect.Effect<void, LibraryStoreError>;
    readonly readCoverHeader: (
      hash: string,
      maxBytes?: number,
    ) => Effect.Effect<Option.Option<Uint8Array>, LibraryStoreError>;
    readonly markCoverOptimizeAttempted: (
      hash: string,
      expectedVersion?: number,
    ) => Effect.Effect<boolean, LibraryStoreError>;
    readonly recordCoverOptimizeFailure: (
      hash: string,
      nowMs: number,
      maxAttempts: number,
      backoffMs: number,
      expectedVersion?: number,
    ) => Effect.Effect<boolean, LibraryStoreError>;
    readonly listOptimizableCoverHashes: (
      minBytes: number,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<string>, LibraryStoreError>;
    readonly getPendingCoverOptimization: (
      hash: string,
      minBytes: number,
      nowMs: number,
      maxAttempts: number,
    ) => Effect.Effect<Option.Option<CoverOptimizationCandidate>, LibraryStoreError>;
    readonly listPendingCoverOptimizations: (
      minBytes: number,
      limit: number,
      nowMs: number,
      maxAttempts: number,
    ) => Effect.Effect<ReadonlyArray<CoverOptimizationCandidate>, LibraryStoreError>;
    readonly deleteOrphanedCovers: () => Effect.Effect<number, LibraryStoreError>;
    readonly propagateAlbumCovers: () => Effect.Effect<
      { readonly updatedTracks: number; readonly cursor: SyncCursor },
      LibraryStoreError
    >;
    readonly reclaimFreeSpace: () => Effect.Effect<void, LibraryStoreError>;
    readonly compactStorage: () => Effect.Effect<CompactStorageSummary, LibraryStoreError>;
    readonly getCover: (
      hash: string,
    ) => Effect.Effect<Option.Option<CoverAsset>, LibraryStoreError>;
    readonly getCoverMeta: (
      hash: string,
    ) => Effect.Effect<Option.Option<CoverMeta>, LibraryStoreError>;
    readonly getCoverCacheStats: () => Effect.Effect<CoverCacheStats>;
    readonly getStatsGeneration: () => Effect.Effect<number>;
    readonly getCatalogGeneration: () => number;
    readonly getFavoritesGeneration: () => number;
    readonly getMemoryGeneration: () => number;
    readonly getQueueGeneration: () => number;
    readonly getMaxPlayEventId: () => Effect.Effect<number, LibraryStoreError>;
    readonly getGlobalSyncCursor: () => Effect.Effect<SyncCursor, LibraryStoreError>;
    readonly syncDelta: (
      fromCursor: number,
      limit?: number,
      userId?: UserId,
    ) => Effect.Effect<SyncDeltaResponse, LibraryStoreError>;
    readonly listArtists: () => Effect.Effect<ReadonlyArray<ArtistSummary>, LibraryStoreError>;
    readonly findExistingArtists: (
      names: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlySet<string>, LibraryStoreError>;
    readonly listAlbums: (
      artist?: string,
      limit?: number,
      offset?: number,
    ) => Effect.Effect<ReadonlyArray<AlbumSummary>, LibraryStoreError>;
    readonly findTrackByTitleArtist: (
      title: string,
      artist: string,
    ) => Effect.Effect<Option.Option<Track>, LibraryStoreError>;
    readonly listTracksByAlbum: (
      album: string,
      artist?: string,
    ) => Effect.Effect<ReadonlyArray<Track>, LibraryStoreError>;
    readonly listTracksByArtist: (
      artist: string,
    ) => Effect.Effect<ReadonlyArray<Track>, LibraryStoreError>;
    readonly getArtistMetadataCache: (
      cacheKey: string,
    ) => Effect.Effect<Option.Option<MetadataCacheEntry>, LibraryStoreError>;
    readonly setArtistMetadataCache: (
      entry: MetadataCacheEntry,
    ) => Effect.Effect<void, LibraryStoreError>;
    readonly getAlbumMetadataCache: (
      cacheKey: string,
    ) => Effect.Effect<Option.Option<MetadataCacheEntry>, LibraryStoreError>;
    readonly setAlbumMetadataCache: (
      entry: MetadataCacheEntry,
    ) => Effect.Effect<void, LibraryStoreError>;
    readonly upsertUser: (input: UpsertUserInput) => Effect.Effect<UserRecord, LibraryStoreError>;
    readonly getUserMutationEpoch: () => number;
    readonly getApiTokenMutationEpoch: () => number;
    readonly getUserByUsername: (
      username: string,
    ) => Effect.Effect<Option.Option<UserRecord>, LibraryStoreError>;
    readonly getQueue: (userId: UserId) => Effect.Effect<PlaybackQueueState, LibraryStoreError>;
    readonly saveQueue: (
      userId: UserId,
      input: UpdatePlaybackQueueInput,
    ) => Effect.Effect<PlaybackQueueState, LibraryStoreError>;
    readonly updatePlaybackState: (
      userId: UserId,
      input: UpdatePlaybackStateInput,
    ) => Effect.Effect<UpdatePlaybackStateResult, LibraryStoreError>;
    readonly listPlaylists: (
      userId: UserId,
    ) => Effect.Effect<readonly LibraryPlaylist[], LibraryStoreError>;
    readonly importYoutubeMusic: (
      userId: UserId,
      data: YoutubeMusicExport,
      options?: YoutubeMusicCommit,
      importOptions?: { readonly acquisitionAvailable?: boolean },
    ) => Effect.Effect<
      {
        report: YoutubeMusicReport;
        favorites?: { trackIds: readonly TrackId[]; favoritedAtMs: Record<string, number> };
        playlists?: readonly LibraryPlaylist[];
        libraryCursor?: SyncCursor;
        createdTracks?: readonly Track[];
      },
      LibraryStoreError
    >;
    readonly listFavorites: (
      userId: UserId,
    ) => Effect.Effect<ReadonlyArray<TrackId>, LibraryStoreError>;
    readonly listFavoriteEntries: (
      userId: UserId,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly trackId: TrackId; readonly createdAtMs: number }>,
      LibraryStoreError
    >;
    readonly setFavorite: (
      userId: UserId,
      trackId: TrackId,
      favorite: boolean,
    ) => Effect.Effect<FavoriteToggleResult, LibraryStoreError>;
    readonly createApiToken: (
      input: CreateApiTokenInput,
    ) => Effect.Effect<ApiTokenSummary, LibraryStoreError>;
    readonly listApiTokens: (
      userId: UserId,
    ) => Effect.Effect<ReadonlyArray<ApiTokenSummary>, LibraryStoreError>;
    readonly revokeApiToken: (
      userId: UserId,
      tokenId: string,
    ) => Effect.Effect<boolean, LibraryStoreError>;
    readonly findUserByTokenHash: (
      tokenHash: string,
    ) => Effect.Effect<Option.Option<UserIdentity>, LibraryStoreError>;
    readonly revokeApiTokenByHash: (tokenHash: string) => Effect.Effect<boolean, LibraryStoreError>;
    readonly createMobileAuthCode: (
      input: CreateMobileAuthCodeInput,
    ) => Effect.Effect<void, LibraryStoreError>;
    readonly consumeMobileAuthCode: (
      codeHash: string,
      nowMs: number,
    ) => Effect.Effect<Option.Option<MobileAuthCodeRecord>, LibraryStoreError>;
    readonly createDevicePairCode: (
      input: CreateDevicePairCodeInput,
    ) => Effect.Effect<void, LibraryStoreError>;
    readonly approveDevicePairCode: (
      input: ApproveDevicePairCodeInput,
    ) => Effect.Effect<Option.Option<{ readonly label: string }>, LibraryStoreError>;
    readonly pollDevicePairCode: (
      secretHash: string,
      nowMs: number,
    ) => Effect.Effect<DevicePairPollResult, LibraryStoreError>;
    readonly createWsTicket: (input: CreateWsTicketInput) => Effect.Effect<void, LibraryStoreError>;
    readonly consumeWsTicket: (
      ticketHash: string,
      nowMs: number,
    ) => Effect.Effect<Option.Option<UserIdentity>, LibraryStoreError>;
    readonly createStreamTicket: (
      input: CreateStreamTicketInput,
    ) => Effect.Effect<void, LibraryStoreError>;
    readonly resolveStreamTicket: (
      ticketHash: string,
      trackId: TrackId,
      nowMs: number,
    ) => Effect.Effect<Option.Option<UserIdentity>, LibraryStoreError>;
    readonly deleteExpiredStreamTickets: (
      nowMs: number,
      limit?: number,
    ) => Effect.Effect<number, LibraryStoreError>;
    readonly matchSong: (
      artist: string,
      title: string,
    ) => Effect.Effect<Option.Option<Track>, LibraryStoreError>;
    readonly importShazam: (
      userId: UserId,
      data: ReturnType<typeof ShazamImport.parseShazam>,
      commit: boolean,
    ) => Effect.Effect<ShazamImportReport, LibraryStoreError>;
    readonly recordMemory: (memory: MusicMemory) => Effect.Effect<SyncCursor, LibraryStoreError>;
    readonly listMemories: (
      userId: string,
    ) => Effect.Effect<ReadonlyArray<MusicMemory>, LibraryStoreError>;
    readonly findRecentListenMemory: (
      userId: string,
      title: string,
      artist: string,
      sinceMs: number,
      untilMs?: number,
    ) => Effect.Effect<Option.Option<MusicMemory>, LibraryStoreError>;
    readonly deleteMemory: (
      userId: string,
      memoryId: MemoryId,
    ) => Effect.Effect<boolean, LibraryStoreError>;
    readonly recordPlay: (
      userId: UserId,
      input: RecordPlayInput,
      options?: RecordPlayOptions,
    ) => Effect.Effect<
      {
        readonly entry: ListeningHistoryEntry;
        readonly cursor: SyncCursor;
        readonly deduped?: boolean;
      },
      LibraryStoreError
    >;
    readonly recordPlayBatch: (
      userId: UserId,
      inputs: ReadonlyArray<RecordPlayInput>,
      options?: RecordPlayBatchOptions,
    ) => Effect.Effect<
      {
        readonly entries: ReadonlyArray<ListeningHistoryEntry>;
        readonly cursor: SyncCursor;
      },
      LibraryStoreError
    >;
    readonly listHistory: (
      userId: UserId,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<ListeningHistoryEntry>, LibraryStoreError>;
    readonly getListeningStats: (
      userId: UserId,
      range?: ListeningStatsRange,
      tzOffsetMin?: number,
    ) => Effect.Effect<ListeningStatsResponse, LibraryStoreError>;
    readonly exportPlayEvents: (
      userId: UserId,
      limit?: number,
      offset?: number,
      beforeMs?: number,
    ) => Effect.Effect<ReadonlyArray<PlayEventEntry>, LibraryStoreError>;
    readonly getHistoryMlPriors: (
      userId: UserId,
      tzOffsetMin?: number,
    ) => Effect.Effect<HistoryMlPriorsResponse, LibraryStoreError>;
    readonly getFederatedModel: () => Effect.Effect<
      FederatedGlobalModelResponse,
      LibraryStoreError
    >;
    readonly submitFederatedModelUpdate: (
      input: FederatedModelUpdateInput,
    ) => Effect.Effect<FederatedGlobalModelResponse, LibraryStoreError>;
    readonly getUserTasteProfile: (
      userId: UserId,
      recentWindowMs?: number,
    ) => Effect.Effect<UserTasteProfile, LibraryStoreError>;
    readonly applyMutation: (
      userId: UserId,
      envelope: MutationEnvelope,
    ) => Effect.Effect<AppliedMutationResult, LibraryStoreError>;
    readonly listSyncEvents: (
      userId: UserId,
      fromCursor: number,
      limit?: number,
      options?: { readonly favoriteEvents?: "snapshot" | "delta" | undefined },
    ) => Effect.Effect<SyncEventsResponse, LibraryStoreError>;
    readonly getUserSyncCursor: (userId: UserId) => Effect.Effect<SyncCursor, LibraryStoreError>;
    readonly stats: (capturedCursor?: SyncCursor) => Effect.Effect<LibraryStats, LibraryStoreError>;
  }
>()("@grace/server/library/LibraryStore") {}

const TrackRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  artist: Schema.String,
  artists_json: Schema.NullOr(Schema.String),
  album: Schema.String,
  track_number: Schema.NullOr(Schema.Int),
  disc_number: Schema.NullOr(Schema.Int),
  duration_ms: Schema.Int,
  size_bytes: Schema.Int,
  sample_rate_hz: Schema.NullOr(Schema.Int),
  bit_depth: Schema.NullOr(Schema.Int),
  bitrate_kbps: Schema.NullOr(Schema.Int),
  codec: AudioCodec,
  replay_gain_track_db: Schema.NullOr(Schema.Finite),
  replay_gain_album_db: Schema.NullOr(Schema.Finite),
  replay_gain_track_peak: Schema.NullOr(Schema.Finite),
  replay_gain_album_peak: Schema.NullOr(Schema.Finite),
  has_lyrics: Schema.Int,
  lyrics_format: Schema.NullOr(LyricsFormat),
  cover_hash: Schema.NullOr(Schema.String),
  updated_at_ms: Schema.Int,
  audio_updated_at_ms: Schema.NullOr(Schema.Int),
});
type TrackRow = typeof TrackRow.Type;
const isNonEmptyStringArray = (value: unknown): value is Array<string> =>
  Array.isArray(value) && value.every(isNonEmptyString);

const AUDIO_CODEC_SET: ReadonlySet<string> = new Set(AudioCodec.literals);
const LYRICS_FORMAT_SET: ReadonlySet<string> = new Set(LyricsFormat.literals);
const PLAY_EVENT_SOURCE_SET: ReadonlySet<string> = new Set(PlayEventSource.literals);
const MEMORY_SOURCE_SET: ReadonlySet<string> = new Set(MemorySource.literals);

const makeBulkRowDecoder =
  <T>(name: string, isValidRow: (row: unknown) => row is T) =>
  (rows: unknown): Effect.Effect<ReadonlyArray<T>, LibraryStoreError> =>
    Effect.try({
      try: () => {
        if (!Array.isArray(rows)) {
          throw new TypeError(`Invalid ${name} result: expected an array of rows.`);
        }
        for (let i = 0; i < rows.length; i += 1) {
          if (!isValidRow(rows[i])) {
            throw new TypeError(`Invalid ${name} row at index ${i}.`);
          }
        }
        return rows as ReadonlyArray<T>;
      },
      catch: (cause) =>
        new LibraryStoreError({
          operation: `decode${name}s`,
          cause,
        }),
    });

const isTrackRowFields = (row: Record<string, unknown>): boolean =>
  typeof row.id === "string" &&
  typeof row.title === "string" &&
  typeof row.artist === "string" &&
  isNullOrString(row.artists_json) &&
  typeof row.album === "string" &&
  isNullOrSafeInt(row.track_number) &&
  isNullOrSafeInt(row.disc_number) &&
  Number.isSafeInteger(row.duration_ms) &&
  Number.isSafeInteger(row.size_bytes) &&
  isNullOrSafeInt(row.sample_rate_hz) &&
  isNullOrSafeInt(row.bit_depth) &&
  isNullOrSafeInt(row.bitrate_kbps) &&
  typeof row.codec === "string" &&
  AUDIO_CODEC_SET.has(row.codec) &&
  isNullOrFinite(row.replay_gain_track_db) &&
  isNullOrFinite(row.replay_gain_album_db) &&
  isNullOrFinite(row.replay_gain_track_peak) &&
  isNullOrFinite(row.replay_gain_album_peak) &&
  Number.isSafeInteger(row.has_lyrics) &&
  (row.lyrics_format === null ||
    (typeof row.lyrics_format === "string" && LYRICS_FORMAT_SET.has(row.lyrics_format))) &&
  isNullOrString(row.cover_hash) &&
  Number.isSafeInteger(row.updated_at_ms) &&
  isNullOrSafeInt(row.audio_updated_at_ms);

const isTrackRow = (row: unknown): row is TrackRow =>
  Predicate.isObject(row) && isTrackRowFields(row);
export const decodeTrackRows = makeBulkRowDecoder("TrackRow", isTrackRow);

const TrackFileRow = TrackRow.pipe(
  Schema.fieldsAssign({
    file_path: Schema.String,
    mtime_ms: Schema.Int,
  }),
);
const isTrackFileRow = (row: unknown): row is typeof TrackFileRow.Type =>
  Predicate.isObject(row) &&
  isTrackRowFields(row) &&
  typeof row.file_path === "string" &&
  Number.isSafeInteger(row.mtime_ms);
export const decodeTrackFileRows = makeBulkRowDecoder("TrackFileRow", isTrackFileRow);

const TrackIndexRow = Schema.Struct({
  id: Schema.NonEmptyString,
  file_path: Schema.String,
  mtime_ms: Schema.Int,
  size_bytes: Schema.Int,
  source_fingerprint: Schema.NullOr(Schema.String),
  audio_updated_at_ms: Schema.NullOr(Schema.Int),
});
const isTrackIndexRow = (row: unknown): row is typeof TrackIndexRow.Type =>
  Predicate.isObject(row) &&
  typeof row.id === "string" &&
  row.id.length > 0 &&
  typeof row.file_path === "string" &&
  Number.isSafeInteger(row.mtime_ms) &&
  Number.isSafeInteger(row.size_bytes) &&
  isNullOrString(row.source_fingerprint) &&
  isNullOrSafeInt(row.audio_updated_at_ms);
export const decodeTrackIndexRows = makeBulkRowDecoder("TrackIndexRow", isTrackIndexRow);

const TrackMetadataVerificationRow = Schema.Struct({
  metadata_verified_at: Schema.NullOr(Schema.Int),
  metadata_source: Schema.NullOr(Schema.String),
});
const decodeTrackMetadataVerificationRows = Schema.decodeUnknownEffect(
  Schema.Array(TrackMetadataVerificationRow),
);

const LyricsCacheRow = Schema.Struct({
  document_json: Schema.String,
  document_zblob: Schema.optional(Schema.NullOr(Schema.Uint8Array)),
  source_mtime_ms: Schema.optional(Schema.Number),
});
const decodeLyricsCacheRows = Schema.decodeUnknownEffect(Schema.Array(LyricsCacheRow));
const LegacyLyricsRow = Schema.Struct({
  track_id: Schema.String,
  document_json: Schema.String,
});
const decodeLegacyLyricsRows = Schema.decodeUnknownEffect(Schema.Array(LegacyLyricsRow));
const decodeLyricsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(LyricsDocument));

const EMPTY_BLOB = new Uint8Array(0);
const KNOWN_COVER_EXTS = [".avif", ".webp", ".jpg", ".png", ".gif"] as const;

const coverFileExt = (mimeType: string): string => {
  switch (mimeType.toLowerCase()) {
    case "image/avif":
      return ".avif";
    case "image/webp":
      return ".webp";
    case "image/png":
      return ".png";
    case "image/gif":
      return ".gif";
    default:
      return ".jpg";
  }
};

const safeCoverHash = (hash: string): string => hash.replace(/[^a-zA-Z0-9_-]/g, "");

const coverFilePath = (dir: string, hash: string, mimeType: string): string =>
  NodePath.join(dir, `${safeCoverHash(hash)}${coverFileExt(mimeType)}`);

const pruneAlternateCoverFiles = (dir: string, hash: string, mimeType: string): void => {
  const safe = safeCoverHash(hash);
  if (safe.length === 0) return;
  const ext = coverFileExt(mimeType);
  for (const candidateExt of KNOWN_COVER_EXTS) {
    if (candidateExt === ext) continue;
    const stale = NodePath.join(dir, `${safe}${candidateExt}`);
    try {
      NodeFS.unlinkSync(stale);
    } catch {
      // Ignore missing alternate-extension files.
    }
  }
};

const writeCoverFile = (
  dir: string,
  hash: string,
  mimeType: string,
  data: Uint8Array,
  overwrite: boolean,
  pruneAlternates = overwrite,
): void => {
  const safe = safeCoverHash(hash);
  if (safe.length === 0) return;
  NodeFS.mkdirSync(dir, { recursive: true });
  const target = coverFilePath(dir, safe, mimeType);
  if (!overwrite && NodeFS.existsSync(target)) {
    return;
  }
  const tmp = `${target}.${process.pid}.${SecureRandom.uuidV4Unsafe()}.tmp`;
  try {
    NodeFS.writeFileSync(tmp, data);
    NodeFS.renameSync(tmp, target);
  } catch (error) {
    try {
      NodeFS.unlinkSync(tmp);
    } catch {
      // Ignore cleanup failures for a temp file that was never renamed.
    }
    throw error;
  }
  if (pruneAlternates) {
    pruneAlternateCoverFiles(dir, safe, mimeType);
  }
};

const readCoverFile = (dir: string, hash: string, mimeType: string): Uint8Array | undefined => {
  const safe = safeCoverHash(hash);
  if (safe.length === 0) return undefined;
  const primary = coverFilePath(dir, safe, mimeType);
  try {
    const buf = NodeFS.readFileSync(primary);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch {
    // Fall through to check alternate extensions.
  }
  const primaryExt = coverFileExt(mimeType);
  for (const ext of KNOWN_COVER_EXTS) {
    if (ext === primaryExt) continue;
    try {
      const buf = NodeFS.readFileSync(NodePath.join(dir, `${safe}${ext}`));
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch {
      // Continue searching known cover extensions.
    }
  }
  return undefined;
};

const COVER_HEADER_DEFAULT_BYTES = 16_384;

const readCoverHeaderFromPath = (filePath: string, maxBytes: number): Uint8Array | undefined => {
  let fd: number | undefined;
  try {
    fd = NodeFS.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const bytesRead = NodeFS.readSync(fd, buf, offset, maxBytes - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, offset);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
};

const readCoverHeaderFile = (
  dir: string,
  hash: string,
  mimeType: string,
  maxBytes: number,
): Uint8Array | undefined => {
  const safe = safeCoverHash(hash);
  if (safe.length === 0 || maxBytes <= 0) return undefined;
  const primary = coverFilePath(dir, safe, mimeType);
  const primaryData = readCoverHeaderFromPath(primary, maxBytes);
  if (primaryData !== undefined) return primaryData;
  const primaryExt = coverFileExt(mimeType);
  for (const ext of KNOWN_COVER_EXTS) {
    if (ext === primaryExt) continue;
    const data = readCoverHeaderFromPath(NodePath.join(dir, `${safe}${ext}`), maxBytes);
    if (data !== undefined) return data;
  }
  return undefined;
};

const deleteCoverFiles = (dir: string, hash: string): void => {
  const safe = safeCoverHash(hash);
  if (safe.length === 0) return;
  for (const ext of KNOWN_COVER_EXTS) {
    try {
      NodeFS.unlinkSync(NodePath.join(dir, `${safe}${ext}`));
    } catch {
      // Ignore ENOENT.
    }
  }
};

const PlaylistsJson = Schema.fromJsonString(Schema.Array(LibraryPlaylist));
const decodePlaylists = Schema.decodeUnknownEffect(PlaylistsJson);
const encodePlaylists = Schema.encodeEffect(PlaylistsJson);
const TrackIdArrayJson = Schema.fromJsonString(Schema.Array(TrackId));
const decodeTrackIdsJson = Schema.decodeUnknownEffect(TrackIdArrayJson);
const encodeTrackIdsJson = Schema.encodeEffect(TrackIdArrayJson);
const FavoriteToggledPayload = Schema.Struct({
  favorite: Schema.Boolean,
  updatedAtMs: Schema.Int,
});
const encodeFavoriteToggledPayload = Schema.encodeEffect(
  Schema.fromJsonString(FavoriteToggledPayload),
);
const encodeStringArrayJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const CoverRow = Schema.Struct({
  hash: Schema.String,
  mime_type: Schema.String,
  data: Schema.Uint8Array,
  size_bytes: Schema.Int,
});
const decodeCoverRows = Schema.decodeUnknownEffect(Schema.Array(CoverRow));

const CoverMetaRow = Schema.Struct({
  hash: Schema.String,
  mime_type: Schema.String,
  size_bytes: Schema.Int,
  optimize_attempted: Schema.Int,
  content_version: Schema.Int,
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
});
const decodeCoverMetaRows = Schema.decodeUnknownEffect(Schema.Array(CoverMetaRow));

const CoverOptimizationCandidateRow = Schema.Struct({
  hash: Schema.String,
  mime_type: Schema.String,
  size_bytes: Schema.Int,
  optimize_attempts: Schema.Int,
  content_version: Schema.Int,
});
const decodeCoverOptimizationCandidateRows = Schema.decodeUnknownEffect(
  Schema.Array(CoverOptimizationCandidateRow),
);

const SyncEventRow = Schema.Struct({
  cursor: Schema.Int,
  event_tag: Schema.String,
  entity_id: Schema.String,
});
const isSyncEventRow = (row: unknown): row is typeof SyncEventRow.Type =>
  Predicate.isObject(row) &&
  Number.isSafeInteger(row.cursor) &&
  typeof row.event_tag === "string" &&
  typeof row.entity_id === "string";
export const decodeSyncEventRows = makeBulkRowDecoder("SyncEventRow", isSyncEventRow);

const UserRow = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  display_name: Schema.String,
  role: UserRole,
  subsonic_password: Schema.NullOr(Schema.String),
});
const decodeUserRows = Schema.decodeUnknownEffect(Schema.Array(UserRow));

const ApiTokenRow = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  created_at_ms: Schema.Int,
  last_used_at_ms: Schema.NullOr(Schema.Int),
});
const decodeApiTokenRows = Schema.decodeUnknownEffect(Schema.Array(ApiTokenRow));

const TokenUserRow = Schema.Struct({
  token_id: Schema.String,
  id: Schema.String,
  username: Schema.String,
  display_name: Schema.String,
  role: UserRole,
});
const decodeTokenUserRows = Schema.decodeUnknownEffect(Schema.Array(TokenUserRow));

const QueueRow = Schema.Struct({
  user_id: Schema.String,
  track_ids_json: Schema.String,
  current_index: Schema.Int,
  position_ms: Schema.Int,
  is_playing: Schema.Int,
  revision: Schema.Int,
  membership_revision: Schema.Int,
  updated_at_ms: Schema.Int,
});
const decodeQueueRows = Schema.decodeUnknownEffect(Schema.Array(QueueRow));

const QueueStateRow = Schema.Struct({
  user_id: Schema.String,
  current_index: Schema.Int,
  position_ms: Schema.Int,
  is_playing: Schema.Int,
  revision: Schema.Int,
  membership_revision: Schema.Int,
  updated_at_ms: Schema.Int,
});
const decodeQueueStateRows = Schema.decodeUnknownEffect(Schema.Array(QueueStateRow));

const QueueRevisionRow = Schema.Struct({
  revision: Schema.Int,
  membership_revision: Schema.Int,
});
const decodeSavedQueueRevision = Schema.decodeUnknownEffect(Schema.Tuple([QueueRevisionRow]));
const decodeQueueRevisionRows = Schema.decodeUnknownEffect(Schema.Array(QueueRevisionRow));

const ArtistRow = Schema.Struct({
  name: Schema.String,
  album_count: Schema.Int,
  track_count: Schema.Int,
  cover_hash: Schema.NullOr(Schema.String),
});
const decodeArtistRows = Schema.decodeUnknownEffect(Schema.Array(ArtistRow));

const LowerArtistNameRow = Schema.Struct({
  lower_name: Schema.String,
});
const decodeLowerArtistNameRows = Schema.decodeUnknownEffect(Schema.Array(LowerArtistNameRow));

const AlbumRow = Schema.Struct({
  name: Schema.String,
  artist: Schema.String,
  track_count: Schema.Int,
  duration_ms: Schema.Int,
  cover_hash: Schema.NullOr(Schema.String),
});
const decodeAlbumRows = Schema.decodeUnknownEffect(Schema.Array(AlbumRow));

const TrackGroupRow = Schema.Struct({
  artist: Schema.String,
  album: Schema.String,
});
const decodeTrackGroupRows = Schema.decodeUnknownEffect(Schema.Array(TrackGroupRow));

const TrackGroupWithIdRow = Schema.Struct({
  id: Schema.String,
  artist: Schema.String,
  album: Schema.String,
});
const decodeTrackGroupWithIdRows = Schema.decodeUnknownEffect(Schema.Array(TrackGroupWithIdRow));

const TrackArtistWithIdRow = Schema.Struct({
  track_id: Schema.String,
  artist: Schema.String,
});
const decodeTrackArtistWithIdRows = Schema.decodeUnknownEffect(Schema.Array(TrackArtistWithIdRow));

const TrackArtistIdRow = Schema.Struct({
  id: Schema.String,
  artist: Schema.String,
});
const decodeTrackArtistIdRows = Schema.decodeUnknownEffect(Schema.Array(TrackArtistIdRow));

const CatalogRevisionRow = Schema.Struct({
  revision: Schema.Int,
});
const decodeCatalogRevisionRows = Schema.decodeUnknownEffect(Schema.Array(CatalogRevisionRow));

const AlbumSummaryGroupedRow = Schema.Struct({
  artist: Schema.String,
  album: Schema.String,
  track_count: Schema.Int,
  duration_ms: Schema.Int,
  cover_hash: Schema.NullOr(Schema.String),
});
const decodeAlbumSummaryGroupedRows = Schema.decodeUnknownEffect(
  Schema.Array(AlbumSummaryGroupedRow),
);

const ArtistSummaryGroupedRow = Schema.Struct({
  artist: Schema.String,
  album_count: Schema.Int,
  track_count: Schema.Int,
  cover_hash: Schema.NullOr(Schema.String),
});
const decodeArtistSummaryGroupedRows = Schema.decodeUnknownEffect(
  Schema.Array(ArtistSummaryGroupedRow),
);

const AlbumSummaryAggRow = Schema.Struct({
  track_count: Schema.Int,
  duration_ms: Schema.Int,
  cover_hash: Schema.NullOr(Schema.String),
});
const decodeAlbumSummaryAggRows = Schema.decodeUnknownEffect(Schema.Array(AlbumSummaryAggRow));

const PropagateCoverRow = Schema.Struct({
  id: Schema.String,
  target_cover_hash: Schema.NullOr(Schema.String),
});
const decodePropagateCoverRows = Schema.decodeUnknownEffect(Schema.Array(PropagateCoverRow));

const ArtistSummaryAggRow = Schema.Struct({
  album_count: Schema.Int,
  track_count: Schema.Int,
  cover_hash: Schema.NullOr(Schema.String),
});
const decodeArtistSummaryAggRows = Schema.decodeUnknownEffect(Schema.Array(ArtistSummaryAggRow));

const MemoryRow = Schema.Struct({
  id: Schema.String,
  user_id: Schema.String,
  track_id: Schema.NullOr(Schema.String),
  recognized_title: Schema.String,
  recognized_artist: Schema.String,
  heard_at_ms: Schema.Int,
  place_label: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  source: MemorySource,
});
type MemoryRow = typeof MemoryRow.Type;
const isMemoryRow = (row: unknown): row is MemoryRow =>
  Predicate.isObject(row) &&
  isNonEmptyString(row.id) &&
  isNonEmptyString(row.user_id) &&
  (row.track_id === null || isNonEmptyString(row.track_id)) &&
  isNonEmptyString(row.recognized_title) &&
  isNonEmptyString(row.recognized_artist) &&
  Number.isSafeInteger(row.heard_at_ms) &&
  (row.place_label === null || isNonEmptyString(row.place_label)) &&
  isNullOrString(row.note) &&
  typeof row.source === "string" &&
  MEMORY_SOURCE_SET.has(row.source);
export const decodeMemoryRows = makeBulkRowDecoder("MemoryRow", isMemoryRow);

// MemoryRow validation covers the MusicMemory contract, so construct the plain object directly.
const rowToMusicMemory = (row: MemoryRow): MusicMemory => ({
  id: row.id as MemoryId,
  userId: row.user_id as UserId,
  ...(row.track_id !== null ? { trackId: row.track_id as TrackId } : {}),
  recognizedTitle: row.recognized_title,
  recognizedArtist: row.recognized_artist,
  heardAtMs: row.heard_at_ms,
  ...(row.place_label !== null ? { placeLabel: row.place_label } : {}),
  ...(row.note !== null ? { note: row.note } : {}),
  source: row.source,
});

const CatalogStatsRow = Schema.Struct({
  track_count: Schema.Int,
  album_count: Schema.Int,
  artist_count: Schema.Int,
});
const decodeCatalogStatsRows = Schema.decodeUnknownEffect(Schema.Array(CatalogStatsRow));

const MemoryCountRow = Schema.Struct({
  memory_count: Schema.Int,
});
const decodeMemoryCountRows = Schema.decodeUnknownEffect(Schema.Array(MemoryCountRow));

const CursorRow = Schema.Struct({
  cursor: Schema.Int,
});
const decodeCursorRows = Schema.decodeUnknownEffect(Schema.Array(CursorRow));

const MobileAuthCodeRow = Schema.Struct({
  user_id: Schema.String,
  username: Schema.NullOr(Schema.String),
  display_name: Schema.String,
  role: UserRole,
  code_challenge: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  expires_at_ms: Schema.Int,
});
const decodeMobileAuthCodeRows = Schema.decodeUnknownEffect(Schema.Array(MobileAuthCodeRow));

const DevicePairLabelRow = Schema.Struct({
  label: Schema.String,
});
const decodeDevicePairLabelRows = Schema.decodeUnknownEffect(Schema.Array(DevicePairLabelRow));

const DevicePairPollRow = Schema.Struct({
  status: Schema.String,
  label: Schema.String,
  user_id: Schema.NullOr(Schema.String),
  username: Schema.NullOr(Schema.String),
  display_name: Schema.NullOr(Schema.String),
  role: Schema.NullOr(UserRole),
  expires_at_ms: Schema.Int,
});
const decodeDevicePairPollRows = Schema.decodeUnknownEffect(Schema.Array(DevicePairPollRow));

const WsTicketRow = Schema.Struct({
  user_id: Schema.String,
  username: Schema.NullOr(Schema.String),
  display_name: Schema.String,
  role: UserRole,
  expires_at_ms: Schema.Int,
});
const decodeWsTicketRows = Schema.decodeUnknownEffect(Schema.Array(WsTicketRow));

const StreamTicketRow = Schema.Struct({
  user_id: Schema.String,
  username: Schema.NullOr(Schema.String),
  display_name: Schema.String,
  role: UserRole,
  expires_at_ms: Schema.Int,
});
const decodeStreamTicketRows = Schema.decodeUnknownEffect(Schema.Array(StreamTicketRow));

const HistoryRow = Schema.Struct({
  track_id: Schema.String,
  last_played_at_ms: Schema.Int,
  last_position_ms: Schema.Int,
  play_count: Schema.Int,
});
const decodeHistoryRows = Schema.decodeUnknownEffect(Schema.Array(HistoryRow));

const PlayStatsScanRow = Schema.Struct({
  track_id: Schema.NullOr(Schema.String),
  title: Schema.String,
  artist: Schema.String,
  album: Schema.String,
  duration_ms: Schema.Int,
});
const isPlayStatsScanRow = (row: unknown): row is typeof PlayStatsScanRow.Type =>
  Predicate.isObject(row) &&
  isNullOrString(row.track_id) &&
  typeof row.title === "string" &&
  typeof row.artist === "string" &&
  typeof row.album === "string" &&
  Number.isSafeInteger(row.duration_ms);
export const decodePlayStatsScanRows = makeBulkRowDecoder("PlayStatsScanRow", isPlayStatsScanRow);

const PlayStatsEventRow = Schema.Struct({
  id: Schema.Int,
  track_id: Schema.NullOr(Schema.String),
  title: Schema.String,
  artist: Schema.String,
  album: Schema.String,
  duration_ms: Schema.Int,
  played_at_ms: Schema.Int,
  source: PlayEventSource,
});
const isPlayStatsEventRow = (row: unknown): row is typeof PlayStatsEventRow.Type =>
  Predicate.isObject(row) &&
  Number.isSafeInteger(row.id) &&
  isNullOrString(row.track_id) &&
  typeof row.title === "string" &&
  typeof row.artist === "string" &&
  typeof row.album === "string" &&
  Number.isSafeInteger(row.duration_ms) &&
  Number.isSafeInteger(row.played_at_ms) &&
  typeof row.source === "string" &&
  PLAY_EVENT_SOURCE_SET.has(row.source);
const decodePlayStatsEventRows = makeBulkRowDecoder("PlayStatsEventRow", isPlayStatsEventRow);

const TrackStatsMetaRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  artist: Schema.String,
  album: Schema.String,
  cover_hash: Schema.NullOr(Schema.String),
});
const isTrackStatsMetaRow = (row: unknown): row is typeof TrackStatsMetaRow.Type =>
  Predicate.isObject(row) &&
  typeof row.id === "string" &&
  typeof row.title === "string" &&
  typeof row.artist === "string" &&
  typeof row.album === "string" &&
  isNullOrString(row.cover_hash);
export const decodeTrackStatsMetaRows = makeBulkRowDecoder(
  "TrackStatsMetaRow",
  isTrackStatsMetaRow,
);

const ArtistCoverRow = Schema.Struct({
  artist: Schema.String,
  cover_hash: Schema.NullOr(Schema.String),
});
const isArtistCoverRow = (row: unknown): row is typeof ArtistCoverRow.Type =>
  Predicate.isObject(row) && typeof row.artist === "string" && isNullOrString(row.cover_hash);
export const decodeArtistCoverRows = makeBulkRowDecoder("ArtistCoverRow", isArtistCoverRow);

const AlbumCoverRow = Schema.Struct({
  artist: Schema.String,
  album: Schema.String,
  cover_hash: Schema.NullOr(Schema.String),
});
const isAlbumCoverRow = (row: unknown): row is typeof AlbumCoverRow.Type =>
  Predicate.isObject(row) &&
  typeof row.artist === "string" &&
  typeof row.album === "string" &&
  isNullOrString(row.cover_hash);
export const decodeAlbumCoverRows = makeBulkRowDecoder("AlbumCoverRow", isAlbumCoverRow);

const STATS_FULL_TRACK_SCAN_THRESHOLD = 2000;

// Matches SQLite TRIM(x): strips leading/trailing ASCII space (U+0020) only.
const sqliteTrim = (value: string): string => {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 32) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 32) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
};

// Matches SQLite default LOWER(x): lowercases ASCII A-Z only.
const sqliteAsciiLower = (value: string): string => {
  let firstUpper = -1;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      firstUpper = i;
      break;
    }
  }
  if (firstUpper === -1) return value;
  let out = value.slice(0, firstUpper);
  for (let i = firstUpper; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : value[i]!;
  }
  return out;
};

const compareBinary = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Stable bounded top-K selection matching Array.from(iterable).sort(compare).slice(0, k).
export const topK = <T>(
  iterable: Iterable<T>,
  k: number,
  compare: (a: T, b: T) => number,
): Array<T> => {
  if (k <= 0) return [];
  const out: Array<T> = [];
  for (const item of iterable) {
    if (out.length === k && compare(item, out[k - 1]!) >= 0) {
      continue;
    }
    let pos = out.length;
    if (pos < k) {
      out.push(item);
    } else {
      pos = k - 1;
    }
    while (pos > 0 && compare(item, out[pos - 1]!) < 0) {
      out[pos] = out[pos - 1]!;
      pos -= 1;
    }
    out[pos] = item;
  }
  return out;
};

const PlayEventRow = Schema.Struct({
  id: Schema.Int,
  track_id: Schema.NullOr(Schema.NonEmptyString),
  title: Schema.String,
  artist: Schema.String,
  album: Schema.String,
  cover_hash: Schema.NullOr(Schema.String),
  played_at_ms: Schema.Int,
  duration_ms: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  source: PlayEventSource,
});
const isPlayEventRow = (row: unknown): row is typeof PlayEventRow.Type =>
  Predicate.isObject(row) &&
  Number.isSafeInteger(row.id) &&
  (row.track_id === null || (typeof row.track_id === "string" && row.track_id.length > 0)) &&
  typeof row.title === "string" &&
  typeof row.artist === "string" &&
  typeof row.album === "string" &&
  isNullOrString(row.cover_hash) &&
  Number.isSafeInteger(row.played_at_ms) &&
  isNonNegativeSafeInt(row.duration_ms) &&
  typeof row.source === "string" &&
  PLAY_EVENT_SOURCE_SET.has(row.source);
export const decodePlayEventRows = makeBulkRowDecoder("PlayEventRow", isPlayEventRow);

export const rowToPlayEventEntry = (row: typeof PlayEventRow.Type): PlayEventEntry => ({
  id: row.id,
  ...(row.track_id !== null ? { trackId: row.track_id as TrackId } : {}),
  title: row.title,
  artist: row.artist,
  album: row.album,
  ...(row.cover_hash !== null ? { coverHash: row.cover_hash } : {}),
  playedAtMs: row.played_at_ms,
  durationMs: row.duration_ms,
  source: row.source,
});

const DayBucketRow = Schema.Struct({
  day_bucket: Schema.Int,
});
const decodeDayBucketRows = Schema.decodeUnknownEffect(Schema.Array(DayBucketRow));

const AppliedMutationRow = Schema.Struct({
  result_cursor: Schema.Int,
});
const decodeAppliedMutationRows = Schema.decodeUnknownEffect(Schema.Array(AppliedMutationRow));

const FullSyncEventRow = Schema.Struct({
  cursor: Schema.Int,
  event_tag: Schema.String,
  entity_id: Schema.String,
  user_id: Schema.NullOr(Schema.String),
  payload_json: Schema.NullOr(Schema.String),
});
const isFullSyncEventRow = (row: unknown): row is typeof FullSyncEventRow.Type =>
  Predicate.isObject(row) &&
  Number.isSafeInteger(row.cursor) &&
  typeof row.event_tag === "string" &&
  typeof row.entity_id === "string" &&
  isNullOrString(row.user_id) &&
  isNullOrString(row.payload_json);
export const decodeFullSyncEventRows = makeBulkRowDecoder("FullSyncEventRow", isFullSyncEventRow);

const parseJsonPayload = (payload: string, label: string): unknown => {
  try {
    return JSON.parse(payload);
  } catch (cause) {
    throw new TypeError(`Invalid ${label} JSON payload.`, { cause });
  }
};

const tryDecodePayload = <T>(
  label: string,
  payload: string,
  parse: (payload: string) => T,
): Effect.Effect<T, LibraryStoreError> =>
  Effect.try({
    try: () => parse(payload),
    catch: (cause) => new LibraryStoreError({ operation: `decode${label}`, cause }),
  });

const parsePlaybackQueueStatePayload = (payload: string): PlaybackQueueState => {
  const parsed = parseJsonPayload(payload, "QueueChanged");
  if (!Predicate.isObject(parsed)) {
    throw new TypeError("Invalid QueueChanged payload: expected an object.");
  }
  const {
    userId,
    trackIds,
    currentIndex,
    positionMs,
    isPlaying,
    revision,
    membershipRevision,
    updatedAtMs,
  } = parsed;
  if (
    !isNonEmptyString(userId) ||
    !isNonEmptyStringArray(trackIds) ||
    typeof currentIndex !== "number" ||
    !Number.isSafeInteger(currentIndex) ||
    currentIndex < -1 ||
    typeof positionMs !== "number" ||
    !Number.isSafeInteger(positionMs) ||
    positionMs < 0 ||
    typeof isPlaying !== "boolean" ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    (membershipRevision !== undefined &&
      (typeof membershipRevision !== "number" ||
        !Number.isSafeInteger(membershipRevision) ||
        membershipRevision < 0)) ||
    typeof updatedAtMs !== "number" ||
    !Number.isSafeInteger(updatedAtMs)
  ) {
    throw new TypeError("Invalid QueueChanged payload.");
  }
  return {
    userId: userId as UserId,
    trackIds: trackIds as Array<TrackId>,
    currentIndex,
    positionMs,
    isPlaying,
    revision,
    ...(membershipRevision !== undefined
      ? { membershipRevision: membershipRevision as number }
      : {}),
    updatedAtMs,
  };
};

const parsePlaybackQueueStatePatchPayload = (payload: string): PlaybackQueueStatePatch => {
  const parsed = parseJsonPayload(payload, "QueueStateChanged");
  if (!Predicate.isObject(parsed)) {
    throw new TypeError("Invalid QueueStateChanged payload: expected an object.");
  }
  const { userId, currentIndex, positionMs, isPlaying, revision, membershipRevision, updatedAtMs } =
    parsed;
  if (
    !isNonEmptyString(userId) ||
    typeof currentIndex !== "number" ||
    !Number.isSafeInteger(currentIndex) ||
    currentIndex < -1 ||
    typeof positionMs !== "number" ||
    !Number.isSafeInteger(positionMs) ||
    positionMs < 0 ||
    typeof isPlaying !== "boolean" ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    typeof membershipRevision !== "number" ||
    !Number.isSafeInteger(membershipRevision) ||
    membershipRevision < 0 ||
    typeof updatedAtMs !== "number" ||
    !Number.isSafeInteger(updatedAtMs)
  ) {
    throw new TypeError("Invalid QueueStateChanged payload.");
  }
  return {
    userId: userId as UserId,
    currentIndex,
    positionMs,
    isPlaying,
    revision,
    membershipRevision,
    updatedAtMs,
  };
};

const parseListeningHistoryEntryPayload = (payload: string): ListeningHistoryEntry => {
  const parsed = parseJsonPayload(payload, "HistoryChanged");
  if (!Predicate.isObject(parsed)) {
    throw new TypeError("Invalid HistoryChanged payload: expected an object.");
  }
  const { trackId, lastPlayedAtMs, lastPositionMs, playCount } = parsed;
  if (
    !isNonEmptyString(trackId) ||
    typeof lastPlayedAtMs !== "number" ||
    !Number.isSafeInteger(lastPlayedAtMs) ||
    typeof lastPositionMs !== "number" ||
    !Number.isSafeInteger(lastPositionMs) ||
    lastPositionMs < 0 ||
    typeof playCount !== "number" ||
    !Number.isSafeInteger(playCount) ||
    playCount < 1
  ) {
    throw new TypeError("Invalid HistoryChanged payload.");
  }
  return {
    trackId: trackId as TrackId,
    lastPlayedAtMs,
    lastPositionMs,
    playCount,
  };
};

const parseLibraryPlaylistsPayload = (payload: string): ReadonlyArray<LibraryPlaylist> => {
  const parsed = parseJsonPayload(payload, "PlaylistsChanged");
  if (!Array.isArray(parsed)) {
    throw new TypeError("Invalid PlaylistsChanged payload: expected an array.");
  }
  const playlists: Array<LibraryPlaylist> = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!Predicate.isObject(item)) {
      throw new TypeError(`Invalid PlaylistsChanged payload at index ${i}.`);
    }
    const { name, trackIds, description, createdAtMs, copyOf } = item;
    if (
      !isNonEmptyString(name) ||
      !isNonEmptyStringArray(trackIds) ||
      (description !== undefined && typeof description !== "string") ||
      (createdAtMs !== undefined &&
        (typeof createdAtMs !== "number" || !Number.isSafeInteger(createdAtMs))) ||
      (copyOf !== undefined && typeof copyOf !== "string")
    ) {
      throw new TypeError(`Invalid PlaylistsChanged payload at index ${i}.`);
    }
    playlists.push({
      name,
      trackIds: trackIds as Array<TrackId>,
      ...(description !== undefined ? { description } : {}),
      ...(createdAtMs !== undefined ? { createdAtMs: createdAtMs as number } : {}),
      ...(copyOf !== undefined ? { copyOf } : {}),
    });
  }
  return playlists;
};

const parseTrackIdArrayPayload = (payload: string): ReadonlyArray<TrackId> => {
  const parsed = parseJsonPayload(payload, "TrackIds");
  if (!isNonEmptyStringArray(parsed)) {
    throw new TypeError("Invalid TrackIds payload.");
  }
  return parsed as Array<TrackId>;
};

const parseFavoriteToggledPayload = (
  payload: string,
): { readonly favorite: boolean; readonly updatedAtMs: number } => {
  const parsed = parseJsonPayload(payload, "FavoriteToggled");
  if (!Predicate.isObject(parsed)) {
    throw new TypeError("Invalid FavoriteToggled payload: expected an object.");
  }
  const { favorite, updatedAtMs } = parsed;
  if (
    typeof favorite !== "boolean" ||
    typeof updatedAtMs !== "number" ||
    !Number.isSafeInteger(updatedAtMs)
  ) {
    throw new TypeError("Invalid FavoriteToggled payload.");
  }
  return { favorite, updatedAtMs };
};

const decodeQueuePayload = (payload: string) =>
  tryDecodePayload("QueueChangedPayload", payload, parsePlaybackQueueStatePayload);
const decodeQueueStatePatchPayload = (payload: string) =>
  tryDecodePayload("QueueStateChangedPayload", payload, parsePlaybackQueueStatePatchPayload);
const decodeHistoryEntryPayload = (payload: string) =>
  tryDecodePayload("HistoryChangedPayload", payload, parseListeningHistoryEntryPayload);
const decodePlaylistsPayload = (payload: string) =>
  tryDecodePayload("PlaylistsChangedPayload", payload, parseLibraryPlaylistsPayload);
const decodeTrackIdsPayload = (payload: string) =>
  tryDecodePayload("TrackIdsPayload", payload, parseTrackIdArrayPayload);
const decodeFavoriteToggledPayload = (payload: string) =>
  tryDecodePayload("FavoriteToggledPayload", payload, parseFavoriteToggledPayload);

const encodeQueueJson = Schema.encodeEffect(Schema.fromJsonString(PlaybackQueueState));
const encodeQueueStatePatchJson = Schema.encodeEffect(
  Schema.fromJsonString(PlaybackQueueStatePatch),
);
const encodeHistoryEntryJson = Schema.encodeEffect(Schema.fromJsonString(ListeningHistoryEntry));

const FEDERATED_MODEL_ID = "playback_suite";

const FederatedModelRow = Schema.Struct({
  model_version: Schema.Int,
  round: Schema.Int,
  total_samples: Schema.Int,
  contributor_updates: Schema.Int,
  weights_json: Schema.String,
  updated_at_ms: Schema.Int,
});
const decodeFederatedModelRows = Schema.decodeUnknownEffect(Schema.Array(FederatedModelRow));

const FederatedWeightsJson = Schema.fromJsonString(FederatedModelWeights);
const decodeFederatedWeightsJson = Schema.decodeUnknownEffect(FederatedWeightsJson);
const encodeFederatedWeightsJson = Schema.encodeEffect(FederatedWeightsJson);

const TrackArtistNameRow = Schema.Struct({
  artist: Schema.String,
});
const decodeTrackArtistNameRows = Schema.decodeUnknownEffect(Schema.Array(TrackArtistNameRow));

const parseStoredArtists = (artistsJson: string | null, fallbackArtist: string): Array<string> => {
  if (artistsJson !== null && artistsJson.length > 0) {
    try {
      const parsed: unknown = JSON.parse(artistsJson);
      if (Array.isArray(parsed)) {
        const clean = parsed.filter(
          (v): v is string => typeof v === "string" && v.trim().length > 0,
        );
        if (clean.length > 0) return clean;
      }
    } catch {
      // Fall back to normalizing fallbackArtist below.
    }
  }
  const normalized = normalizeArtists([fallbackArtist]);
  return normalized.length > 0 ? [...normalized] : [fallbackArtist];
};

// TrackRow has already been validated by decodeTrackRows at the SQL boundary; construct a plain
// typed Track object directly to avoid a second full Effect Schema decode pass per row.
const rowToTrack = (row: TrackRow): Track => {
  const artists = parseStoredArtists(row.artists_json, row.artist);
  return {
    id: row.id as TrackId,
    title: row.title,
    artist: row.artist,
    ...(artists.length > 0 ? { artists } : {}),
    album: row.album,
    ...(row.track_number !== null ? { trackNumber: row.track_number } : {}),
    ...(row.disc_number !== null ? { discNumber: row.disc_number } : {}),
    durationMs: row.duration_ms,
    sizeBytes: row.size_bytes,
    ...(row.sample_rate_hz !== null ? { sampleRateHz: row.sample_rate_hz } : {}),
    ...(row.bit_depth !== null ? { bitDepth: row.bit_depth } : {}),
    ...(row.bitrate_kbps !== null ? { bitrateKbps: row.bitrate_kbps } : {}),
    codec: row.codec,
    ...(row.replay_gain_track_db !== null ? { replayGainTrackDb: row.replay_gain_track_db } : {}),
    ...(row.replay_gain_album_db !== null ? { replayGainAlbumDb: row.replay_gain_album_db } : {}),
    ...(row.replay_gain_track_peak !== null
      ? { replayGainTrackPeak: row.replay_gain_track_peak }
      : {}),
    ...(row.replay_gain_album_peak !== null
      ? { replayGainAlbumPeak: row.replay_gain_album_peak }
      : {}),
    hasLyrics: row.has_lyrics === 1,
    ...(row.lyrics_format !== null ? { lyricsFormat: row.lyrics_format } : {}),
    ...(row.cover_hash !== null ? { coverHash: row.cover_hash } : {}),
    updatedAtMs: row.updated_at_ms,
    ...(row.audio_updated_at_ms !== null ? { audioUpdatedAtMs: row.audio_updated_at_ms } : {}),
  } as Track;
};

export const SEARCH_RESULT_CACHE_MAX_ENTRIES = 128;
export const FAVORITE_TOGGLE_COMPACTION_THRESHOLD = 64;

const freezeSearchTracks = (tracks: Array<Track>): ReadonlyArray<Track> => {
  for (const track of tracks) {
    if (track.artists !== undefined) Object.freeze(track.artists);
    Object.freeze(track);
  }
  return Object.freeze(tracks);
};

const storeError =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new LibraryStoreError({ operation, cause })));

const TRACK_COLUMNS = `
  id, title, artist, artists_json, album, track_number, disc_number, duration_ms, size_bytes,
  sample_rate_hz, bit_depth, bitrate_kbps, codec, replay_gain_track_db,
  replay_gain_album_db, replay_gain_track_peak, replay_gain_album_peak,
  has_lyrics, lyrics_format, cover_hash, updated_at_ms, audio_updated_at_ms
`;

const TRACK_COLUMNS_PREFIXED = TRACK_COLUMNS.split(",")
  .map((column) => `t.${column.trim()}`)
  .join(", ");

const PLAY_EVENT_SELECT = `
  p.id,
  p.track_id,
  COALESCE(t.title, p.title) AS title,
  COALESCE(t.artist, p.artist) AS artist,
  COALESCE(t.album, p.album) AS album,
  t.cover_hash,
  p.played_at_ms,
  p.duration_ms,
  p.source
`;

const clampLimit = (limit: number, max: number): number => Math.max(1, Math.min(limit, max));

const clampOffset = (offset: number): number => Math.max(0, Math.floor(offset));

const chunked = <T>(items: ReadonlyArray<T>, size: number): Array<Array<T>> => {
  const chunks: Array<Array<T>> = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
};

interface TrackArtistLookup {
  get(id: string): string | undefined;
}

interface CompactTrackArtistMap extends TrackArtistLookup {
  readonly arena: Uint8Array;
  readonly offsets: Uint32Array;
  readonly artistIndexes: Uint32Array;
  readonly artistNames: ReadonlyArray<string>;
  readonly artistNameBytes: number;
  readonly table: Int32Array;
}

const UTF8_ENCODER = new TextEncoder();

const stringHash = (value: string): number => {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
};

const utf8ByteLength = (value: string): number => {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

const nextPowerOfTwo = (value: number): number => {
  let result = 1;
  while (result < value) result *= 2;
  return result;
};

const compactMapHasString = (map: CompactTrackArtistMap, index: number, value: string): boolean => {
  const start = map.offsets[index]!;
  const end = map.offsets[index + 1]!;
  const byteLength = end - start;
  if (byteLength === value.length) {
    // UTF-8 byte length equals UTF-16 length only for ASCII ids.
    for (let i = 0; i < value.length; i += 1) {
      if (map.arena[start + i] !== value.charCodeAt(i)) return false;
    }
    return true;
  }
  const encoded = UTF8_ENCODER.encode(value);
  if (encoded.length !== byteLength) return false;
  for (let i = 0; i < byteLength; i += 1) {
    if (map.arena[start + i] !== encoded[i]) return false;
  }
  return true;
};

const lookupCompactTrackArtist = (map: CompactTrackArtistMap, id: string): string | undefined => {
  const mask = map.table.length - 1;
  let slot = stringHash(id) & mask;
  while (true) {
    const entry = map.table[slot]!;
    if (entry === 0) return undefined;
    const index = entry - 1;
    if (compactMapHasString(map, index, id)) {
      return map.artistNames[map.artistIndexes[index]!];
    }
    slot = (slot + 1) & mask;
  }
};

const buildCompactTrackArtistMap = (
  rows: ReadonlyArray<{ readonly id: string; readonly artist: string }>,
): CompactTrackArtistMap => {
  const count = rows.length;
  const offsets = new Uint32Array(count + 1);
  const hashes = new Int32Array(count);
  let totalBytes = 0;
  for (let i = 0; i < count; i += 1) {
    const id = rows[i]!.id;
    offsets[i] = totalBytes;
    let hash = 2166136261;
    let bytes = 0;
    for (let j = 0; j < id.length; j += 1) {
      const code = id.charCodeAt(j);
      hash ^= code;
      hash = Math.imul(hash, 16777619);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && j + 1 < id.length) {
        const next = id.charCodeAt(j + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          j += 1;
          hash ^= next;
          hash = Math.imul(hash, 16777619);
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    hashes[i] = hash >>> 0;
    totalBytes += bytes;
  }
  offsets[count] = totalBytes;
  const arena = new Uint8Array(totalBytes);
  const artistIndexes = new Uint32Array(count);
  const artistNames: Array<string> = [];
  const artistByName = new Map<string, number>();
  const tableSize = nextPowerOfTwo(Math.max(2, count * 2));
  const table = new Int32Array(tableSize);
  const mask = tableSize - 1;
  let artistNameBytes = 0;
  let used = 0;
  for (let i = 0; i < count; i += 1) {
    const row = rows[i]!;
    const encoded = UTF8_ENCODER.encodeInto(row.id, arena.subarray(used));
    used += encoded.written;
    let artistIndex = artistByName.get(row.artist);
    if (artistIndex === undefined) {
      artistIndex = artistNames.length;
      artistNames.push(row.artist);
      artistByName.set(row.artist, artistIndex);
      artistNameBytes += utf8ByteLength(row.artist);
    }
    artistIndexes[i] = artistIndex;
    let slot = hashes[i]! & mask;
    while (table[slot] !== 0) slot = (slot + 1) & mask;
    table[slot] = i + 1;
  }
  const map: CompactTrackArtistMap = {
    arena,
    offsets,
    artistIndexes,
    artistNames,
    artistNameBytes,
    table,
    get(id) {
      return lookupCompactTrackArtist(map, id);
    },
  };
  return map;
};

// Keep every multi-row statement well below SQLite's bind parameter limit.
const ID_QUERY_CHUNK = 500;
// Bounded LRU for small artist lookups; larger lookups use a compact catalog map.
const MAX_CACHED_TRACK_ARTISTS = 4096;
const MAX_RETAINED_COMPACT_TRACK_ARTISTS = 200_000;
const MAX_RETAINED_COMPACT_ARTIST_BYTES = 8 * 1024 * 1024;
const MAX_RETAINED_COMPACT_ARTIST_NAME_BYTES = 2 * 1024 * 1024;
const TRACK_UPSERT_CHUNK = 128; // 27 columns
const TRACK_ARTIST_INSERT_CHUNK = 250; // 3 columns
const LYRICS_UPSERT_CHUNK = 100; // 7 columns
const SYNC_EVENT_CHUNK = 100; // 5 columns
const PLAY_EVENT_CHUNK = 100; // 9 columns
const HISTORY_UPSERT_CHUNK = 150; // 5 columns
const ALBUM_SUMMARY_CHUNK = 100; // 2 predicate / 5 upsert columns
const ARTIST_SUMMARY_CHUNK = 150; // 4 columns
const COVER_UPDATE_CHUNK = 150; // 5 predicate / CASE params per row

const readCacheEntry = <A>(cache: Map<string, A>, key: string): A | undefined => {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
};

const writeCacheEntry = <A>(
  cache: Map<string, A>,
  key: string,
  value: A,
  maxEntries: number,
): void => {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  cache.set(key, value);
};

const escapeLikePattern = (value: string): string =>
  value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");

const incrementLastCodeUnit = (value: string): string | undefined => {
  if (value.length === 0) return undefined;
  const last = value.charCodeAt(value.length - 1);
  if (last >= 0xffff) return undefined;
  return `${value.slice(0, -1)}${String.fromCharCode(last + 1)}`;
};

const makeUserIdentity = (
  userId: string,
  username: string | null,
  displayName: string,
  role: UserRole,
): UserIdentity =>
  UserIdentity.make({
    id: UserId.make(userId),
    username: username ?? (userId.replace(/^usr_/u, "") || userId),
    displayName,
    role,
  });

const TOKEN_TOUCH_INTERVAL_MS = 5 * 60 * 1_000;
const MAX_TOKEN_TOUCH_CACHE = 4096;
export const STREAM_TICKET_CLEANUP_BATCH_SIZE = 500;
const COVER_META_CACHE_MAX_ENTRIES = 4096;
const COVER_BYTES_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const MAX_STATS_CACHE_ENTRIES = 64;
const MAX_STATS_ACCUMULATOR_ENTRIES = 16;
const STATS_TOP_K = 10;
const MAX_TASTE_PROFILE_CACHE_ENTRIES = 16;

const make = Effect.gen(function* () {
  const writer = yield* SqlClient.SqlClient;
  const reader = yield* Sqlite.ReadOnlySql;
  const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const dbPath = Option.isSome(configOpt) ? configOpt.value.dbPath : undefined;
  const coversDir =
    dbPath !== undefined && dbPath !== ":memory:" && !dbPath.startsWith("file::memory:")
      ? NodePath.join(NodePath.dirname(dbPath), "covers")
      : undefined;
  const coverWriteSemaphore = yield* Semaphore.make(1);
  const envMetaRows = yield* reader<{ readonly value: string }>`
    SELECT value FROM server_meta WHERE key = 'environment_id'
  `;
  let environmentId = envMetaRows[0]?.value?.trim();
  if (environmentId === undefined || environmentId.length === 0) {
    const candidate = `env_${SecureRandom.uuidV4Unsafe()}`;
    yield* writer`
      INSERT OR IGNORE INTO server_meta (key, value)
      VALUES ('environment_id', ${candidate})
    `;
    const confirmedEnvRows = yield* writer<{ readonly value: string }>`
      SELECT value FROM server_meta WHERE key = 'environment_id'
    `;
    environmentId = confirmedEnvRows[0]?.value?.trim() || candidate;
  }
  let cachedCatalogCounts:
    | {
        readonly trackCount: number;
        readonly albumCount: number;
        readonly artistCount: number;
      }
    | undefined = undefined;
  let catalogCountsGeneration = 0;
  let searchGeneration = 0;
  const searchResultCache = new Map<string, ReadonlyArray<Track>>();
  let cachedSongCatalog: Map<string, TrackId> | undefined = undefined;
  let cachedSongCatalogGen = -1;
  let cachedKnownArtistNames:
    | { readonly generation: number; readonly names: ReadonlySet<string> }
    | undefined = undefined;
  // Shared by priors and taste. Small lookups use a bounded LRU; larger lookups use a
  // compact UTF-8 id arena plus open-addressed hash table to keep retained memory low.
  // Both clear on catalog generation bumps. Track writes also bump catalog_revision via
  // SQLite triggers, so direct SQL writes invalidate these caches and priors/taste too.
  const cachedTrackArtists = new Map<string, string | null>();
  let cachedTrackArtistsGeneration = -1;
  let cachedTrackArtistMap:
    | { readonly generation: number; readonly artists: CompactTrackArtistMap }
    | undefined = undefined;
  let observedCatalogRevision: number | undefined = undefined;
  let cachedMemoryCount: number | undefined = undefined;
  let memoryCountGeneration = 0;
  let userMutationEpoch = 0;
  let apiTokenMutationEpoch = 0;
  const tokenLastTouchAt = new Map<string, number>();
  let coverCacheGeneration = 0;
  const coverMetaCache = new Map<string, CoverMeta | null>();
  const coverBytesCache = new Map<string, CoverAsset>();
  let coverBytesTotalBytes = 0;
  let statsGeneration = 0;
  let favoritesGeneration = 0;
  let queueGeneration = 0;
  const cachedListeningStats = new Map<string, ListeningStatsResponse>();
  interface StatsTrackVariantAgg {
    readonly artist: string;
    readonly album: string;
    playCount: number;
    durationMs: number;
  }
  interface StatsTrackAgg {
    readonly trackId: string;
    title: string;
    artist: string;
    album: string;
    primaryPlayedAtMs: number;
    primaryId: number;
    playCount: number;
    durationMs: number;
    variants: Map<string, StatsTrackVariantAgg> | null;
  }
  interface StatsNullTrackAgg {
    readonly key: string;
    readonly title: string;
    readonly artist: string;
    album: string;
    primaryPlayedAtMs: number;
    primaryId: number;
    playCount: number;
    durationMs: number;
    albumVariants: Map<string, { playCount: number; durationMs: number }> | null;
  }
  interface StatsArtistAgg {
    readonly artist: string;
    playCount: number;
    durationMs: number;
    readonly uniqueTrackKeys: Set<string>;
  }
  interface StatsAlbumAgg {
    readonly artist: string;
    readonly album: string;
    playCount: number;
    durationMs: number;
  }
  interface StatsArtistContribution {
    readonly artist: string;
    readonly playCount: number;
    readonly durationMs: number;
    readonly uniqueTrackKey: string;
  }
  interface StatsAlbumContribution {
    readonly artist: string;
    readonly album: string;
    readonly playCount: number;
    readonly durationMs: number;
  }
  interface StatsResolvedTrack {
    readonly key: string;
    readonly trackId: string | null;
    readonly tieKey: string;
    readonly title: string;
    readonly artist: string;
    readonly album: string;
    readonly coverHash: string | null;
    readonly playCount: number;
    readonly durationMs: number;
    readonly artistContribs: ReadonlyArray<StatsArtistContribution>;
    readonly albumContribs: ReadonlyArray<StatsAlbumContribution>;
  }
  interface StatsRecentEvent {
    readonly id: number;
    readonly trackId: string | null;
    readonly title: string;
    readonly artist: string;
    readonly album: string;
    readonly durationMs: number;
    readonly playedAtMs: number;
    readonly source: PlayEventSource;
  }
  interface ListeningStatsAccumulator {
    readonly userId: string;
    readonly range: ListeningStatsRange;
    readonly tzOffsetMin: number;
    sinceMs: number;
    lastProcessedId: number;
    dirty: boolean;
    minPlayedAtMs: number | null;
    totalPlays: number;
    totalDurationMs: number;
    readonly uniqueArtistKeys: Set<string>;
    readonly byTrackId: Map<string, StatsTrackAgg>;
    readonly nullTracks: Map<string, StatsNullTrackAgg>;
    readonly trackMetaById: Map<string, typeof TrackStatsMetaRow.Type | null>;
    readonly resolvedTracks: Map<string, StatsResolvedTrack>;
    readonly artistAggMap: Map<string, StatsArtistAgg>;
    readonly albumAggMap: Map<string, StatsAlbumAgg>;
    readonly recentTail: Array<StatsRecentEvent>;
    topTracks: Array<StatsResolvedTrack>;
    topArtists: Array<StatsArtistAgg>;
    topAlbums: Array<StatsAlbumAgg>;
    needsTopKRecompute: boolean;
  }
  const cachedListeningStatsAccumulators = new Map<string, ListeningStatsAccumulator>();
  const MAX_HISTORY_ML_PRIOR_CACHE_ENTRIES = 16;
  interface HistoryMlTrackAcc {
    plays: number;
    firstPlayedAtMs: number;
    lastPlayedAtMs: number;
    daypartPlays: number[];
    recentExposure: number;
    recentMomentum: number;
  }
  interface HistoryMlArtistAcc {
    readonly artist: string;
    plays: number;
    lastPlayedAtMs: number;
  }
  interface HistoryMlTailEvent {
    readonly trackId: string | null;
    readonly artistKey: string | null;
    readonly playedAtMs: number;
  }
  interface HistoryMlGapEvent {
    readonly trackId: string | null;
    readonly artistKey: string | null;
  }
  interface HistoryMlGapRecord {
    readonly gapHours: number;
    readonly onsetTs: number;
    readonly preSilenceEvents: ReadonlyArray<HistoryMlGapEvent>;
  }
  interface HistoryMlPriorsCacheEntry {
    dirty: boolean;
    lastPlayEventId: number;
    totalPlays: number;
    earliestPlayAtMs: number | null;
    latestPlayAtMs: number | null;
    daypartPlays: number[];
    dayOfWeekPlays: number[];
    quarterPlays: number[];
    trackMap: Map<string, HistoryMlTrackAcc>;
    artistMap: Map<string, HistoryMlArtistAcc>;
    dayLongestGap: Map<string, HistoryMlGapRecord>;
    recentTail: HistoryMlTailEvent[];
    response: HistoryMlPriorsResponse;
  }
  const cachedHistoryMlPriors = new Map<string, HistoryMlPriorsCacheEntry>();
  let tasteProfileGeneration = 0;
  const cachedTasteProfiles = new Map<string, CachedTasteProfile>();

  const invalidateTasteProfiles = () => {
    tasteProfileGeneration += 1;
    cachedTasteProfiles.clear();
  };

  const invalidateStats = () => {
    statsGeneration += 1;
    cachedListeningStats.clear();
    cachedListeningStatsAccumulators.clear();
    for (const entry of cachedHistoryMlPriors.values()) {
      entry.dirty = true;
    }
    invalidateTasteProfiles();
  };

  const invalidatePlayStats = () => {
    statsGeneration += 1;
    cachedListeningStats.clear();
    for (const accumulator of cachedListeningStatsAccumulators.values()) {
      accumulator.dirty = true;
    }
    for (const entry of cachedHistoryMlPriors.values()) {
      entry.dirty = true;
    }
    invalidateTasteProfiles();
  };

  const invalidateSearchResults = () => {
    searchGeneration += 1;
    searchResultCache.clear();
  };

  const invalidateCatalogCounts = () => {
    catalogCountsGeneration += 1;
    invalidateSearchResults();
    cachedCatalogCounts = undefined;
    cachedSongCatalog = undefined;
    cachedSongCatalogGen = -1;
    cachedTrackArtists.clear();
    cachedTrackArtistsGeneration = -1;
    cachedTrackArtistMap = undefined;
    observedCatalogRevision = undefined;
    cachedHistoryMlPriors.clear();
    invalidateStats();
  };

  const invalidateMemoryCount = () => {
    memoryCountGeneration += 1;
    cachedMemoryCount = undefined;
  };

  const getCachedCoverMeta = (hash: string): CoverMeta | null | undefined => {
    const hit = coverMetaCache.get(hash);
    if (hit === undefined) return undefined;
    coverMetaCache.delete(hash);
    coverMetaCache.set(hash, hit);
    return hit;
  };

  const putCachedCoverMeta = (hash: string, meta: CoverMeta | null): void => {
    const existing = coverMetaCache.get(hash);
    if (existing !== undefined) coverMetaCache.delete(hash);
    while (coverMetaCache.size >= COVER_META_CACHE_MAX_ENTRIES) {
      const oldest = coverMetaCache.keys().next().value;
      if (oldest === undefined) break;
      coverMetaCache.delete(oldest);
    }
    coverMetaCache.set(hash, meta);
  };

  const getCachedCover = (hash: string): CoverAsset | undefined => {
    const hit = coverBytesCache.get(hash);
    if (hit === undefined) return undefined;
    coverBytesCache.delete(hash);
    coverBytesCache.set(hash, hit);
    return hit;
  };

  const putCachedCover = (hash: string, cover: CoverAsset): void => {
    const bytes = cover.data.byteLength;
    if (bytes > COVER_BYTES_CACHE_MAX_BYTES) return;
    const existing = coverBytesCache.get(hash);
    if (existing !== undefined) {
      coverBytesCache.delete(hash);
      coverBytesTotalBytes = Math.max(0, coverBytesTotalBytes - existing.data.byteLength);
    }
    while (coverBytesCache.size > 0 && coverBytesTotalBytes + bytes > COVER_BYTES_CACHE_MAX_BYTES) {
      const oldest = coverBytesCache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = coverBytesCache.get(oldest);
      coverBytesCache.delete(oldest);
      if (evicted !== undefined) {
        coverBytesTotalBytes = Math.max(0, coverBytesTotalBytes - evicted.data.byteLength);
      }
    }
    coverBytesCache.set(hash, cover);
    coverBytesTotalBytes += bytes;
  };

  const invalidateCoverCaches = Effect.fn("LibraryStore.invalidateCoverCaches")(function* (
    hash: string,
  ) {
    coverCacheGeneration += 1;
    coverMetaCache.delete(hash);
    const cached = coverBytesCache.get(hash);
    if (cached !== undefined) {
      coverBytesCache.delete(hash);
      coverBytesTotalBytes = Math.max(0, coverBytesTotalBytes - cached.data.byteLength);
    }
    yield* Effect.promise(() => CoverVariants.invalidateCoverVariants(dbPath, hash));
  });

  const recordTokenTouch = (tokenId: string, nowMs: number) => {
    if (tokenLastTouchAt.has(tokenId)) {
      tokenLastTouchAt.delete(tokenId);
    } else if (tokenLastTouchAt.size >= MAX_TOKEN_TOUCH_CACHE) {
      const oldest = tokenLastTouchAt.keys().next().value;
      if (oldest !== undefined) {
        tokenLastTouchAt.delete(oldest);
      }
    }
    tokenLastTouchAt.set(tokenId, nowMs);
  };

  // Per-group summary maintenance helper; callers upsertTrackBatch, removeTrackBatch, and
  // applyTrackMetadataUpdate already run inside Effect.fn spans.
  const refreshAlbumSummary = Effect.fnUntraced(function* (artist: string, album: string) {
    const rows = yield* writer`
      SELECT
        COUNT(*) AS track_count,
        COALESCE(SUM(duration_ms), 0) AS duration_ms,
        MIN(CASE WHEN cover_inherited = 0 THEN cover_hash END) AS cover_hash
      FROM tracks
      WHERE artist = ${artist} AND album = ${album}
    `.pipe(Effect.flatMap(decodeAlbumSummaryAggRows));
    const agg = rows[0];
    if (agg === undefined || agg.track_count === 0) {
      yield* writer`DELETE FROM album_summary WHERE artist = ${artist} AND album = ${album}`;
    } else {
      yield* writer`
        INSERT INTO album_summary (artist, album, track_count, duration_ms, cover_hash)
        VALUES (${artist}, ${album}, ${agg.track_count}, ${agg.duration_ms}, ${agg.cover_hash})
        ON CONFLICT(artist, album) DO UPDATE SET
          track_count = excluded.track_count,
          duration_ms = excluded.duration_ms,
          cover_hash = excluded.cover_hash
      `;
    }
  });

  // Per-artist summary maintenance helper; callers upsertTrackBatch, removeTrackBatch, and
  // applyTrackMetadataUpdate already run inside Effect.fn spans.
  const refreshArtistSummary = Effect.fnUntraced(function* (artist: string) {
    const rows = yield* writer`
      SELECT
        COUNT(DISTINCT t.album) AS album_count,
        COUNT(*) AS track_count,
        MIN(t.cover_hash) AS cover_hash
      FROM track_artists ta
      INNER JOIN tracks t ON t.id = ta.track_id
      WHERE ta.artist = ${artist}
    `.pipe(Effect.flatMap(decodeArtistSummaryAggRows));
    const agg = rows[0];
    if (agg === undefined || agg.track_count === 0) {
      yield* writer`DELETE FROM artist_summary WHERE artist = ${artist}`;
    } else {
      yield* writer`
        INSERT INTO artist_summary (artist, album_count, track_count, cover_hash)
        VALUES (${artist}, ${agg.album_count}, ${agg.track_count}, ${agg.cover_hash})
        ON CONFLICT(artist) DO UPDATE SET
          album_count = excluded.album_count,
          track_count = excluded.track_count,
          cover_hash = excluded.cover_hash
      `;
    }
  });

  // Batched summary maintenance helpers; callers upsertTrackBatch, removeTrackBatch, and
  // propagateAlbumCovers run inside Effect.fn spans.
  const refreshAlbumSummaries = Effect.fnUntraced(function* (
    pairs: ReadonlyArray<readonly [artist: string, album: string]>,
  ) {
    if (pairs.length === 0) return;
    const found = new Map<string, typeof AlbumSummaryGroupedRow.Type>();
    for (const chunk of chunked(pairs, ALBUM_SUMMARY_CHUNK)) {
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => "(?, ?)").join(", ");
      const params: Array<unknown> = [];
      for (const [artist, album] of chunk) params.push(artist, album);
      const rows = yield* writer
        .unsafe(
          `SELECT
             artist,
             album,
             COUNT(*) AS track_count,
             COALESCE(SUM(duration_ms), 0) AS duration_ms,
             MIN(CASE WHEN cover_inherited = 0 THEN cover_hash END) AS cover_hash
           FROM tracks
           WHERE (artist, album) IN (VALUES ${placeholders})
           GROUP BY artist, album`,
          params,
        )
        .pipe(Effect.flatMap(decodeAlbumSummaryGroupedRows));
      for (const row of rows) found.set(`${row.artist}\0${row.album}`, row);
    }
    const toUpsert: Array<{
      readonly artist: string;
      readonly album: string;
      readonly track_count: number;
      readonly duration_ms: number;
      readonly cover_hash: string | null;
    }> = [];
    const toDelete: Array<{ readonly artist: string; readonly album: string }> = [];
    for (const [artist, album] of pairs) {
      const agg = found.get(`${artist}\0${album}`);
      if (agg === undefined || agg.track_count === 0) {
        toDelete.push({ artist, album });
      } else {
        toUpsert.push({
          artist,
          album,
          track_count: agg.track_count,
          duration_ms: agg.duration_ms,
          cover_hash: agg.cover_hash,
        });
      }
    }
    for (const chunk of chunked(toUpsert, ALBUM_SUMMARY_CHUNK)) {
      if (!Arr.isArrayNonEmpty(chunk)) continue;
      yield* writer`
        INSERT INTO album_summary ${writer.insert(chunk)}
        ON CONFLICT(artist, album) DO UPDATE SET
          track_count = excluded.track_count,
          duration_ms = excluded.duration_ms,
          cover_hash = excluded.cover_hash
      `;
    }
    for (const chunk of chunked(toDelete, ALBUM_SUMMARY_CHUNK)) {
      if (chunk.length === 0) continue;
      const clauses = chunk.map(() => "(artist = ? AND album = ?)").join(" OR ");
      const params: Array<unknown> = [];
      for (const item of chunk) params.push(item.artist, item.album);
      yield* writer.unsafe(`DELETE FROM album_summary WHERE ${clauses}`, params);
    }
  });

  // Batched summary maintenance helper; callers upsertTrackBatch, removeTrackBatch, and
  // propagateAlbumCovers run inside Effect.fn spans.
  const refreshArtistSummaries = Effect.fnUntraced(function* (artists: ReadonlyArray<string>) {
    if (artists.length === 0) return;
    const found = new Map<string, typeof ArtistSummaryGroupedRow.Type>();
    for (const chunk of chunked(artists, ID_QUERY_CHUNK)) {
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = yield* writer
        .unsafe(
          `SELECT
             ta.artist AS artist,
             COUNT(DISTINCT t.album) AS album_count,
             COUNT(*) AS track_count,
             MIN(t.cover_hash) AS cover_hash
           FROM track_artists ta
           INNER JOIN tracks t ON t.id = ta.track_id
           WHERE ta.artist IN (${placeholders})
           GROUP BY ta.artist`,
          chunk,
        )
        .pipe(Effect.flatMap(decodeArtistSummaryGroupedRows));
      for (const row of rows) found.set(row.artist, row);
    }
    const toUpsert: Array<{
      readonly artist: string;
      readonly album_count: number;
      readonly track_count: number;
      readonly cover_hash: string | null;
    }> = [];
    const toDelete: Array<string> = [];
    for (const artist of artists) {
      const agg = found.get(artist);
      if (agg === undefined || agg.track_count === 0) {
        toDelete.push(artist);
      } else {
        toUpsert.push({
          artist,
          album_count: agg.album_count,
          track_count: agg.track_count,
          cover_hash: agg.cover_hash,
        });
      }
    }
    for (const chunk of chunked(toUpsert, ARTIST_SUMMARY_CHUNK)) {
      if (!Arr.isArrayNonEmpty(chunk)) continue;
      yield* writer`
        INSERT INTO artist_summary ${writer.insert(chunk)}
        ON CONFLICT(artist) DO UPDATE SET
          album_count = excluded.album_count,
          track_count = excluded.track_count,
          cover_hash = excluded.cover_hash
      `;
    }
    for (const chunk of chunked(toDelete, ID_QUERY_CHUNK)) {
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => "?").join(", ");
      yield* writer.unsafe(`DELETE FROM artist_summary WHERE artist IN (${placeholders})`, chunk);
    }
  });

  // Batched track sync event writer; callers upsertTrackBatch, removeTrackBatch, and
  // propagateAlbumCovers run inside Effect.fn spans.
  const writeTrackSyncEventsTx = Effect.fnUntraced(function* (
    tag: "TrackUpserted" | "TrackRemoved",
    entityIds: ReadonlyArray<string>,
    now: number,
  ) {
    if (entityIds.length === 0) return 0;
    for (const chunk of chunked(entityIds, ID_QUERY_CHUNK)) {
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => "?").join(", ");
      yield* writer.unsafe(
        `DELETE FROM sync_events INDEXED BY idx_sync_events_entity
         WHERE entity_id IN (${placeholders})
           AND event_tag IN ('TrackUpserted', 'TrackRemoved')`,
        chunk,
      );
    }
    let latest = 0;
    for (const chunk of chunked(entityIds, SYNC_EVENT_CHUNK)) {
      const syncRows = chunk.map((entityId) => ({
        event_tag: tag,
        entity_id: entityId,
        created_at_ms: now,
      }));
      if (!Arr.isArrayNonEmpty(syncRows)) continue;
      const rows = yield* writer`
        INSERT INTO sync_events ${writer.insert(syncRows)}
        RETURNING cursor
      `.pipe(Effect.flatMap(decodeCursorRows));
      for (const row of rows) {
        if (row.cursor > latest) latest = row.cursor;
      }
    }
    return latest;
  });

  const normalizeArtistLookupKey = (value: string): string => value.trim().toLowerCase();

  const addPlainArtistNames = (target: Set<string>, values: ReadonlyArray<string>) => {
    for (const raw of values) {
      for (const part of raw.split(";")) {
        const trimmed = part.trim();
        if (trimmed.length === 0) continue;
        if (/[&,]/u.test(trimmed) || /\b(?:feat\.?|ft\.?|featuring)\b/iu.test(trimmed)) continue;
        target.add(normalizeArtistLookupKey(trimmed));
      }
    }
  };

  const loadKnownArtistNames = Effect.fnUntraced(function* () {
    const generation = catalogCountsGeneration;
    if (cachedKnownArtistNames !== undefined && cachedKnownArtistNames.generation === generation) {
      return new Set(cachedKnownArtistNames.names);
    }
    const rows = yield* reader`
      SELECT DISTINCT artist FROM track_artists
    `.pipe(
      Effect.flatMap(decodeTrackArtistNameRows),
      Effect.orElseSucceed(() => []),
    );
    const names = new Set(rows.map((row) => normalizeArtistLookupKey(row.artist)).filter(Boolean));
    if (catalogCountsGeneration === generation) {
      cachedKnownArtistNames = { generation, names };
    }
    return new Set(names);
  });

  // Untraced helper: internal revision read covered by getHistoryMlPriors/getUserTasteProfile spans.
  const readCatalogRevision = Effect.fnUntraced(function* () {
    const rows = yield* reader`SELECT revision FROM catalog_revision WHERE id = 1`.pipe(
      Effect.flatMap(decodeCatalogRevisionRows),
    );
    return rows[0]?.revision ?? 0;
  });

  const noteCatalogRevision = (revision: number): boolean => {
    if (observedCatalogRevision === undefined) {
      observedCatalogRevision = revision;
      return false;
    }
    if (observedCatalogRevision === revision) return false;
    invalidateCatalogCounts();
    observedCatalogRevision = revision;
    return true;
  };

  // Untraced helper: internal revision sync covered by getHistoryMlPriors/getUserTasteProfile spans.
  const syncCatalogRevision = Effect.fnUntraced(function* () {
    const revision = yield* readCatalogRevision();
    noteCatalogRevision(revision);
    return revision;
  });

  const getCachedTrackArtist = (id: string, generation: number): string | null | undefined => {
    if (cachedTrackArtistsGeneration !== generation) return undefined;
    const artist = cachedTrackArtists.get(id);
    if (artist === undefined) return undefined;
    cachedTrackArtists.delete(id);
    cachedTrackArtists.set(id, artist);
    return artist;
  };

  const putCachedTrackArtist = (id: string, artist: string | null, generation: number): void => {
    if (catalogCountsGeneration !== generation) return;
    if (cachedTrackArtistsGeneration !== generation) {
      cachedTrackArtists.clear();
      cachedTrackArtistsGeneration = generation;
    }
    cachedTrackArtists.delete(id);
    cachedTrackArtists.set(id, artist);
    while (cachedTrackArtists.size > MAX_CACHED_TRACK_ARTISTS) {
      const oldest = cachedTrackArtists.keys().next().value;
      if (oldest === undefined) break;
      cachedTrackArtists.delete(oldest);
    }
  };

  // Untraced helper: internal artist lookup covered by getHistoryMlPriors/getUserTasteProfile spans.
  const loadTrackArtistSnapshotForRows = Effect.fnUntraced(function* (
    rows: ReadonlyArray<{ readonly track_id: string | null }>,
  ) {
    const generation = catalogCountsGeneration;
    const trackIds = new Set<string>();
    let largeLookup = false;
    for (const row of rows) {
      if (row.track_id === null) continue;
      trackIds.add(row.track_id);
      if (trackIds.size > MAX_CACHED_TRACK_ARTISTS) {
        largeLookup = true;
        break;
      }
    }
    if (largeLookup) {
      if (cachedTrackArtistMap !== undefined && cachedTrackArtistMap.generation === generation) {
        return cachedTrackArtistMap;
      }
      const artistRows = yield* reader<{ readonly id: string; readonly artist: string }>`
        SELECT id, artist FROM tracks
      `;
      const snapshot = {
        generation,
        artists: buildCompactTrackArtistMap(artistRows),
      };
      if (
        catalogCountsGeneration === generation &&
        artistRows.length <= MAX_RETAINED_COMPACT_TRACK_ARTISTS &&
        snapshot.artists.arena.byteLength <= MAX_RETAINED_COMPACT_ARTIST_BYTES &&
        snapshot.artists.artistNameBytes <= MAX_RETAINED_COMPACT_ARTIST_NAME_BYTES
      ) {
        cachedTrackArtistMap = snapshot;
      }
      return snapshot;
    }

    if (cachedTrackArtistMap !== undefined && cachedTrackArtistMap.generation === generation) {
      const artists = new Map<string, string>();
      for (const id of trackIds) {
        const artist = cachedTrackArtistMap.artists.get(id);
        if (artist !== undefined) artists.set(id, artist);
      }
      return { generation, artists };
    }
    if (cachedTrackArtistsGeneration !== generation) {
      cachedTrackArtists.clear();
      cachedTrackArtistsGeneration = generation;
    }
    const artists = new Map<string, string>();
    const missing = new Set<string>();
    for (const id of trackIds) {
      const cached = getCachedTrackArtist(id, generation);
      if (cached !== undefined) {
        if (cached !== null) artists.set(id, cached);
      } else {
        missing.add(id);
      }
    }
    if (missing.size === 0) {
      return { generation, artists };
    }
    const fetched: Array<readonly [string, string]> = [];
    const absent: string[] = [];
    for (const chunk of chunked([...missing], ID_QUERY_CHUNK)) {
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => "?").join(", ");
      const chunkRows = yield* reader
        .unsafe(`SELECT id, artist FROM tracks WHERE id IN (${placeholders})`, chunk)
        .pipe(Effect.flatMap(decodeTrackArtistIdRows));
      const foundIds = new Set<string>();
      for (const row of chunkRows) {
        foundIds.add(row.id);
        artists.set(row.id, row.artist);
        fetched.push([row.id, row.artist]);
      }
      for (const id of chunk) {
        if (!foundIds.has(id)) absent.push(id);
      }
    }
    if (catalogCountsGeneration === generation) {
      for (const [id, artist] of fetched) {
        putCachedTrackArtist(id, artist, generation);
      }
      for (const id of absent) {
        putCachedTrackArtist(id, null, generation);
      }
    }
    return { generation, artists };
  });

  // Untraced helper: if a catalog mutation races with the lookup, retry once.
  const loadConsistentTrackArtistSnapshotForRows = Effect.fnUntraced(function* (
    rows: ReadonlyArray<{ readonly track_id: string | null }>,
  ) {
    const snapshot = yield* loadTrackArtistSnapshotForRows(rows);
    if (snapshot.generation === catalogCountsGeneration) {
      return snapshot;
    }
    return yield* loadTrackArtistSnapshotForRows(rows);
  });

  const resolveTrackArtists = (
    artist: string,
    artists: ReadonlyArray<string> | undefined,
    knownArtists?: ReadonlySet<string>,
  ) => {
    const normalized = normalizeArtists(
      artists !== undefined && artists.length > 0 ? artists : [artist],
      knownArtists !== undefined ? { knownArtists } : undefined,
    );
    const trackArtistList = normalized.length > 0 ? normalized : [artist];
    return {
      trackArtistList,
      artistsJson: encodeStringArrayJson(trackArtistList),
      displayArtist: trackArtistList.join(", "),
    };
  };

  // Untraced helper: called inside upsertTrackBatch and applyTrackMetadataUpdate writer transactions.
  const replaceTrackArtists = Effect.fnUntraced(function* (
    trackId: TrackId,
    trackArtistList: ReadonlyArray<string>,
  ) {
    yield* writer`DELETE FROM track_artists WHERE track_id = ${trackId}`;
    for (const [index, artist] of trackArtistList.entries()) {
      yield* writer`
        INSERT OR IGNORE INTO track_artists (track_id, artist, position)
        VALUES (${trackId}, ${artist}, ${index})
      `;
    }
  });

  // Untraced helper: called inside upsertTrackBatch, upsertLyrics, and upsertLyricsAndMarkTrack spans.
  const upsertLyricsCacheTx = Effect.fnUntraced(function* (
    doc: LyricsDocument,
    lyricsBlob: Uint8Array,
    lyricsText: string,
    sourceMtimeMs: number,
  ) {
    yield* writer`
      INSERT INTO lyrics_cache (track_id, format, language, document_json, document_zblob, lyrics_text, source_mtime_ms)
      VALUES (${doc.trackId}, ${doc.format}, ${doc.language ?? null}, '', ${lyricsBlob}, ${lyricsText}, ${sourceMtimeMs})
      ON CONFLICT(track_id) DO UPDATE SET
        format = excluded.format,
        language = excluded.language,
        document_json = excluded.document_json,
        document_zblob = excluded.document_zblob,
        lyrics_text = excluded.lyrics_text,
        source_mtime_ms = excluded.source_mtime_ms
    `;
  });

  // Untraced helper: called inside track mutation writer transactions.
  const writeTrackSyncEvent = Effect.fnUntraced(function* (
    tag: "TrackUpserted" | "TrackRemoved",
    entityId: string,
    now: number,
  ) {
    yield* writer`
      DELETE FROM sync_events
      WHERE entity_id = ${entityId}
        AND event_tag IN ('TrackUpserted', 'TrackRemoved')
    `;
    const cursorRows = yield* writer`
      INSERT INTO sync_events (event_tag, entity_id, created_at_ms)
      VALUES (${tag}, ${entityId}, ${now})
      RETURNING cursor
    `.pipe(Effect.flatMap(decodeCursorRows));
    return cursorRows[0]?.cursor;
  });

  // Untraced helper: called inside queue operations on the provided connection.
  const readQueueRow = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, userId: UserId) {
    const rows = yield* sql`
      SELECT user_id, track_ids_json, current_index, position_ms, is_playing, revision, membership_revision, updated_at_ms
      FROM playback_queues
      WHERE user_id = ${userId}
      LIMIT 1
    `.pipe(Effect.flatMap(decodeQueueRows));
    return rows[0];
  });

  // Untraced helper: reads playback queue state without loading track_ids_json.
  const readQueueStateRow = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, userId: UserId) {
    const rows = yield* sql`
      SELECT user_id, current_index, position_ms, is_playing, revision, membership_revision, updated_at_ms
      FROM playback_queues
      WHERE user_id = ${userId}
      LIMIT 1
    `.pipe(Effect.flatMap(decodeQueueStateRows));
    return rows[0];
  });

  // Untraced helper: called inside writer transactions and read queries.
  const readMaxSyncCursor = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    userId?: UserId,
  ) {
    const maxRows =
      userId !== undefined
        ? yield* sql`
            SELECT COALESCE(MAX(cursor), 0) AS cursor
            FROM (
              SELECT MAX(cursor) AS cursor FROM sync_events WHERE user_id IS NULL
              UNION ALL
              SELECT MAX(cursor) AS cursor FROM sync_events WHERE user_id = ${userId}
            )
          `.pipe(Effect.flatMap(decodeCursorRows))
        : yield* sql`
            SELECT COALESCE(MAX(cursor), 0) AS cursor FROM sync_events
          `.pipe(Effect.flatMap(decodeCursorRows));
    return maxRows[0]?.cursor ?? 0;
  });

  // Untraced helper: called inside favorite mutation writer transactions.
  const readFavoriteRows = Effect.fnUntraced(function* (userId: UserId) {
    return yield* writer<{ readonly track_id: string; readonly created_at_ms: number }>`
      SELECT track_id, created_at_ms
      FROM favorite_tracks
      WHERE user_id = ${userId}
      ORDER BY created_at_ms DESC
    `;
  });

  // Untraced helper: called inside bulk favorite snapshots (import/transfer).
  const writeFavoritesChangedEvent = Effect.fnUntraced(function* (
    userId: UserId,
    trackIds: ReadonlyArray<TrackId>,
    now: number,
  ) {
    const payload = yield* encodeTrackIdsJson(trackIds);
    yield* writer`
      DELETE FROM sync_events
      WHERE user_id = ${userId}
        AND event_tag IN ('FavoritesChanged', 'FavoriteToggled')
    `;
    const cursorRows = yield* writer`
      INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
      VALUES ('FavoritesChanged', ${userId}, ${userId}, ${payload}, ${now})
      RETURNING cursor
    `.pipe(Effect.flatMap(decodeCursorRows));
    return cursorRows[0]?.cursor ?? 0;
  });

  // Untraced helper: called inside single-track favorite toggle writer transactions.
  const writeFavoriteToggledEvent = Effect.fnUntraced(function* (
    userId: UserId,
    trackId: TrackId,
    favorite: boolean,
    updatedAtMs: number,
    now: number,
  ) {
    const payload = yield* encodeFavoriteToggledPayload({ favorite, updatedAtMs });
    yield* writer`
      DELETE FROM sync_events
      WHERE user_id = ${userId}
        AND event_tag = 'FavoriteToggled'
        AND entity_id = ${trackId}
    `;
    const cursorRows = yield* writer`
      INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
      VALUES ('FavoriteToggled', ${trackId}, ${userId}, ${payload}, ${now})
      RETURNING cursor
    `.pipe(Effect.flatMap(decodeCursorRows));
    const insertedCursor = cursorRows[0]?.cursor ?? 0;
    // Count compact rows through idx_sync_events_user_tag_entity so toggles stay O(1)
    // and only pay one snapshot rewrite per threshold of distinct toggled tracks.
    const compactRows = yield* writer<{ readonly cnt: number }>`
      SELECT COUNT(*) AS cnt
      FROM sync_events
      WHERE user_id = ${userId}
        AND event_tag = 'FavoriteToggled'
    `;
    if (Number(compactRows[0]?.cnt ?? 0) < FAVORITE_TOGGLE_COMPACTION_THRESHOLD) {
      return insertedCursor;
    }
    const favoriteRows = yield* readFavoriteRows(userId);
    const trackIds = favoriteRows.map((row) => TrackId.make(row.track_id));
    return yield* writeFavoritesChangedEvent(userId, trackIds, now);
  });

  // Untraced helper: called inside setFavorite and applyMutation writer transactions.
  const setFavoriteTrackTx = Effect.fnUntraced(function* (
    userId: UserId,
    trackId: TrackId,
    favorite: boolean,
    now: number,
  ) {
    if (favorite) {
      const inserted = yield* writer<{ readonly created_at_ms: number }>`
        INSERT INTO favorite_tracks (user_id, track_id, created_at_ms)
        VALUES (${userId}, ${trackId}, ${now})
        ON CONFLICT(user_id, track_id) DO UPDATE SET created_at_ms = favorite_tracks.created_at_ms
        RETURNING created_at_ms
      `;
      const createdAtMs = Number(inserted[0]?.created_at_ms);
      return Number.isFinite(createdAtMs) ? createdAtMs : now;
    }
    yield* writer`
      DELETE FROM favorite_tracks
      WHERE user_id = ${userId} AND track_id = ${trackId}
    `;
    return now;
  });

  // Untraced helper: startup repair for lyrics rows written without lyrics_text.
  const repairLyricsSearchText = Effect.fnUntraced(function* () {
    const rows = yield* writer<{
      readonly rowid: number;
      readonly track_id: string;
      readonly document_json: string;
      readonly document_zblob: Uint8Array | null;
    }>`
      SELECT rowid, track_id, document_json, document_zblob
      FROM lyrics_cache
      WHERE lyrics_text IS NULL
    `;
    for (const row of rows) {
      const blob = row.document_zblob;
      const result = blob
        ? yield* Effect.result(
            Effect.try(() => LyricsCodec.decodeCompactLyricsBlob(TrackId.make(row.track_id), blob)),
          )
        : yield* Effect.result(decodeLyricsJson(row.document_json));
      let lyricsText = "";
      if (result._tag === "Failure") {
        yield* Effect.logWarning("Skipping undecodable lyrics row during search backfill").pipe(
          Effect.annotateLogs({ trackId: row.track_id, error: String(result.failure) }),
        );
      } else {
        lyricsText = SearchText.foldSearchText(LyricsCodec.searchableLyricsText(result.success));
      }
      yield* writer`UPDATE lyrics_cache SET lyrics_text = ${lyricsText} WHERE rowid = ${row.rowid}`;
    }
  });
  yield* writer.withTransaction(repairLyricsSearchText());

  const upsertTrackBatch = Effect.fn("LibraryStore.upsertTrackBatch")(function* (
    items: ReadonlyArray<BatchTrackUpsertItem>,
  ) {
    if (items.length === 0) {
      return (yield* stats()).syncCursor;
    }
    const now = yield* Clock.currentTimeMillis;
    // Keep the last write for repeated track IDs in one batch.
    const dedupedItems = new Map<string, BatchTrackUpsertItem>();
    for (const item of items) {
      const id = item.input.track.id;
      dedupedItems.delete(id);
      dedupedItems.set(id, item);
    }
    const knownArtists = yield* loadKnownArtistNames();
    for (const item of dedupedItems.values()) {
      const { track } = item.input;
      addPlainArtistNames(knownArtists, track.artists ?? []);
      addPlainArtistNames(knownArtists, [track.artist]);
    }
    const prepared = yield* Effect.forEach([...dedupedItems.values()], (item) =>
      Effect.gen(function* () {
        const lyrics = item.lyrics;
        const lyricsBlob =
          lyrics !== undefined
            ? yield* Effect.try(() => LyricsCodec.encodeCompactLyricsBlob(lyrics.doc))
            : undefined;
        const lyricsText =
          lyrics !== undefined
            ? SearchText.foldSearchText(LyricsCodec.searchableLyricsText(lyrics.doc))
            : undefined;
        const { track } = item.input;
        const { trackArtistList, artistsJson, displayArtist } = resolveTrackArtists(
          track.artist,
          track.artists,
          knownArtists,
        );
        return {
          input: item.input,
          lyrics,
          lyricsBlob,
          lyricsText,
          searchText: SearchText.foldSearchText(`${track.title} ${displayArtist} ${track.album}`),
          trackArtistList,
          artistsJson,
          displayArtist,
        };
      }),
    );
    for (const entry of prepared) {
      for (const artist of entry.trackArtistList) {
        const key = normalizeArtistLookupKey(artist);
        if (key.length > 0) knownArtists.add(key);
      }
    }
    const ids = prepared.map((entry) => entry.input.track.id as string);

    const cursor = yield* writer.withTransaction(
      Effect.gen(function* () {
        const prevTracks = new Map<string, { readonly artist: string; readonly album: string }>();
        for (const chunk of chunked(ids, ID_QUERY_CHUNK)) {
          if (chunk.length === 0) continue;
          const placeholders = chunk.map(() => "?").join(", ");
          const rows = yield* writer
            .unsafe(`SELECT id, artist, album FROM tracks WHERE id IN (${placeholders})`, chunk)
            .pipe(Effect.flatMap(decodeTrackGroupWithIdRows));
          for (const row of rows) {
            prevTracks.set(row.id, { artist: row.artist, album: row.album });
          }
        }
        const prevArtistsByTrack = new Map<string, string[]>();
        for (const chunk of chunked(ids, ID_QUERY_CHUNK)) {
          if (chunk.length === 0) continue;
          const placeholders = chunk.map(() => "?").join(", ");
          const rows = yield* writer
            .unsafe(
              `SELECT track_id, artist FROM track_artists WHERE track_id IN (${placeholders})`,
              chunk,
            )
            .pipe(Effect.flatMap(decodeTrackArtistWithIdRows));
          for (const row of rows) {
            const list = prevArtistsByTrack.get(row.track_id);
            if (list === undefined) prevArtistsByTrack.set(row.track_id, [row.artist]);
            else list.push(row.artist);
          }
        }

        const trackRows = prepared.map((entry) => {
          const { track, filePath, mtimeMs = 0, sourceFingerprint = undefined } = entry.input;
          return {
            id: track.id,
            title: track.title,
            artist: entry.displayArtist,
            artists_json: entry.artistsJson,
            album: track.album,
            track_number: track.trackNumber ?? null,
            disc_number: track.discNumber ?? null,
            duration_ms: track.durationMs,
            size_bytes: track.sizeBytes,
            sample_rate_hz: track.sampleRateHz ?? null,
            bit_depth: track.bitDepth ?? null,
            bitrate_kbps: track.bitrateKbps ?? null,
            codec: track.codec,
            replay_gain_track_db: track.replayGainTrackDb ?? null,
            replay_gain_album_db: track.replayGainAlbumDb ?? null,
            replay_gain_track_peak: track.replayGainTrackPeak ?? null,
            replay_gain_album_peak: track.replayGainAlbumPeak ?? null,
            has_lyrics: track.hasLyrics ? 1 : 0,
            lyrics_format: track.lyricsFormat ?? null,
            cover_hash: track.coverHash ?? null,
            cover_inherited: 0,
            file_path: filePath,
            mtime_ms: mtimeMs,
            source_fingerprint: sourceFingerprint ?? null,
            updated_at_ms: track.updatedAtMs,
            audio_updated_at_ms: track.audioUpdatedAtMs ?? null,
            search_text: entry.searchText,
          };
        });
        for (const chunk of chunked(trackRows, TRACK_UPSERT_CHUNK)) {
          if (!Arr.isArrayNonEmpty(chunk)) continue;
          yield* writer`
            INSERT INTO tracks ${writer.insert(chunk)}
            ON CONFLICT(id) DO UPDATE SET
              title = excluded.title,
              artist = excluded.artist,
              artists_json = excluded.artists_json,
              album = excluded.album,
              track_number = excluded.track_number,
              disc_number = excluded.disc_number,
              duration_ms = excluded.duration_ms,
              size_bytes = excluded.size_bytes,
              sample_rate_hz = excluded.sample_rate_hz,
              bit_depth = excluded.bit_depth,
              bitrate_kbps = excluded.bitrate_kbps,
              codec = excluded.codec,
              replay_gain_track_db = excluded.replay_gain_track_db,
              replay_gain_album_db = excluded.replay_gain_album_db,
              replay_gain_track_peak = excluded.replay_gain_track_peak,
              replay_gain_album_peak = excluded.replay_gain_album_peak,
              has_lyrics = excluded.has_lyrics,
              lyrics_format = excluded.lyrics_format,
              cover_hash = excluded.cover_hash,
              cover_inherited = 0,
              file_path = excluded.file_path,
              mtime_ms = excluded.mtime_ms,
              source_fingerprint = excluded.source_fingerprint,
              updated_at_ms = excluded.updated_at_ms,
              audio_updated_at_ms = excluded.audio_updated_at_ms,
              search_text = excluded.search_text
          `;
        }

        for (const chunk of chunked(ids, ID_QUERY_CHUNK)) {
          if (chunk.length === 0) continue;
          const placeholders = chunk.map(() => "?").join(", ");
          yield* writer.unsafe(
            `DELETE FROM track_artists WHERE track_id IN (${placeholders})`,
            chunk,
          );
        }
        const trackArtistRows: Array<{
          readonly track_id: string;
          readonly artist: string;
          readonly position: number;
        }> = [];
        for (const entry of prepared) {
          for (const [position, artist] of entry.trackArtistList.entries()) {
            trackArtistRows.push({
              track_id: entry.input.track.id,
              artist,
              position,
            });
          }
        }
        for (const chunk of chunked(trackArtistRows, TRACK_ARTIST_INSERT_CHUNK)) {
          if (!Arr.isArrayNonEmpty(chunk)) continue;
          yield* writer`INSERT OR IGNORE INTO track_artists ${writer.insert(chunk)}`;
        }

        const lyricsDeleteIds: Array<string> = [];
        const lyricsRows: Array<{
          readonly track_id: string;
          readonly format: string;
          readonly language: string | null;
          readonly document_json: string;
          readonly document_zblob: Uint8Array;
          readonly lyrics_text: string;
          readonly source_mtime_ms: number;
        }> = [];
        for (const entry of prepared) {
          const { track } = entry.input;
          if (!track.hasLyrics) {
            lyricsDeleteIds.push(track.id);
          } else if (
            entry.lyrics !== undefined &&
            entry.lyricsBlob !== undefined &&
            entry.lyricsText !== undefined
          ) {
            lyricsRows.push({
              track_id: entry.lyrics.doc.trackId,
              format: entry.lyrics.doc.format,
              language: entry.lyrics.doc.language ?? null,
              document_json: "",
              document_zblob: entry.lyricsBlob,
              lyrics_text: entry.lyricsText,
              source_mtime_ms: entry.lyrics.sourceMtimeMs,
            });
          }
        }
        for (const chunk of chunked(lyricsDeleteIds, ID_QUERY_CHUNK)) {
          if (chunk.length === 0) continue;
          const placeholders = chunk.map(() => "?").join(", ");
          yield* writer.unsafe(
            `DELETE FROM lyrics_cache WHERE track_id IN (${placeholders})`,
            chunk,
          );
        }
        for (const chunk of chunked(lyricsRows, LYRICS_UPSERT_CHUNK)) {
          if (!Arr.isArrayNonEmpty(chunk)) continue;
          yield* writer`
            INSERT INTO lyrics_cache ${writer.insert(chunk)}
            ON CONFLICT(track_id) DO UPDATE SET
              format = excluded.format,
              language = excluded.language,
              document_json = excluded.document_json,
              document_zblob = excluded.document_zblob,
              lyrics_text = excluded.lyrics_text,
              source_mtime_ms = excluded.source_mtime_ms
          `;
        }

        const dirtyAlbums = new Map<string, readonly [artist: string, album: string]>();
        const dirtyArtists = new Set<string>();
        for (const entry of prepared) {
          const { track } = entry.input;
          const prev = prevTracks.get(track.id);
          const prevArtistRows = prevArtistsByTrack.get(track.id) ?? [];
          dirtyAlbums.set(`${entry.displayArtist}\0${track.album}`, [
            entry.displayArtist,
            track.album,
          ]);
          for (const artist of entry.trackArtistList) dirtyArtists.add(artist);
          if (
            prev !== undefined &&
            (prev.artist !== entry.displayArtist || prev.album !== track.album)
          ) {
            dirtyAlbums.set(`${prev.artist}\0${prev.album}`, [prev.artist, prev.album]);
          }
          for (const prevArtist of prevArtistRows) dirtyArtists.add(prevArtist);
          if (prev !== undefined && prev.artist !== entry.displayArtist) {
            dirtyArtists.add(prev.artist);
          }
        }

        const latest = yield* writeTrackSyncEventsTx("TrackUpserted", ids, now);
        yield* refreshAlbumSummaries([...dirtyAlbums.values()]);
        yield* refreshArtistSummaries([...dirtyArtists]);

        return SyncCursor.make(latest);
      }),
    );
    invalidateCatalogCounts();
    cachedKnownArtistNames = { generation: catalogCountsGeneration, names: knownArtists };
    return cursor;
  }, storeError("LibraryStore.upsertTrackBatch"));

  const upsertTrack = Effect.fn("LibraryStore.upsertTrack")(function* (input: UpsertTrackInput) {
    return yield* upsertTrackBatch([{ input }]);
  }, storeError("LibraryStore.upsertTrack"));

  const searchTracks = Effect.fn("LibraryStore.searchTracks")(function* (
    query: string,
    limit = 50,
    offset = 0,
  ) {
    const clampedLimit = clampLimit(limit, 500);
    const safeOffset = clampOffset(offset);
    const ftsQuery = SearchText.buildFtsPrefixQuery(query);
    const generation = searchGeneration;
    const cacheKey = `${generation}\0${clampedLimit}\0${safeOffset}\0${ftsQuery}`;
    const cached = searchResultCache.get(cacheKey);
    if (cached !== undefined) {
      searchResultCache.delete(cacheKey);
      searchResultCache.set(cacheKey, cached);
      return cached;
    }
    const cacheResult = (tracks: Array<Track>): ReadonlyArray<Track> => {
      const frozen = freezeSearchTracks(tracks);
      if (searchGeneration === generation) {
        searchResultCache.delete(cacheKey);
        while (searchResultCache.size >= SEARCH_RESULT_CACHE_MAX_ENTRIES) {
          const oldestKey = searchResultCache.keys().next().value;
          if (oldestKey === undefined) break;
          searchResultCache.delete(oldestKey);
        }
        searchResultCache.set(cacheKey, frozen);
      }
      return frozen;
    };

    if (ftsQuery.length === 0) {
      const rows = yield* reader
        .unsafe(
          `SELECT ${TRACK_COLUMNS} FROM tracks ORDER BY artist ASC, album ASC, disc_number ASC, track_number ASC, title ASC LIMIT ? OFFSET ?`,
          [clampedLimit, safeOffset],
        )
        .pipe(Effect.flatMap(decodeTrackRows));
      return cacheResult(rows.map(rowToTrack));
    }

    const targetCount = safeOffset + clampedLimit;
    const metadataRows = yield* reader
      .unsafe(
        `SELECT ${TRACK_COLUMNS_PREFIXED}
      FROM (
        SELECT rowid, bm25(tracks_fts) AS rank
        FROM tracks_fts
        WHERE tracks_fts MATCH ?
        ORDER BY rank ASC
        LIMIT ?
      ) m
      JOIN tracks t ON t.rowid = m.rowid
      ORDER BY m.rank ASC, t.title ASC`,
        [ftsQuery, targetCount],
      )
      .pipe(Effect.flatMap(decodeTrackRows));

    const ordered: Array<Track> = [];
    const seen = new Set<string>();
    for (const row of metadataRows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      ordered.push(rowToTrack(row));
    }
    if (ordered.length >= targetCount) {
      return cacheResult(ordered.slice(safeOffset, targetCount));
    }

    const lyricsRows = yield* reader
      .unsafe(
        `SELECT ${TRACK_COLUMNS_PREFIXED}
      FROM (
        SELECT lc.track_id AS track_id, bm25(lyrics_fts) AS rank
        FROM lyrics_fts
        JOIN lyrics_cache lc ON lc.rowid = lyrics_fts.rowid
        WHERE lyrics_fts MATCH ?
        ORDER BY rank ASC
        LIMIT ?
      ) m
      JOIN tracks t ON t.id = m.track_id
      ORDER BY m.rank ASC, t.title ASC`,
        [ftsQuery, targetCount],
      )
      .pipe(Effect.flatMap(decodeTrackRows));

    for (const row of lyricsRows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      ordered.push(rowToTrack(row));
      if (ordered.length >= targetCount) break;
    }
    return cacheResult(ordered.slice(safeOffset, targetCount));
  }, storeError("LibraryStore.searchTracks"));

  const getTrack = Effect.fn("LibraryStore.getTrack")(function* (id: TrackId) {
    const rows = yield* reader
      .unsafe(`SELECT ${TRACK_COLUMNS} FROM tracks WHERE id = ? LIMIT 1`, [id])
      .pipe(Effect.flatMap(decodeTrackRows));
    const row = rows[0];
    if (row === undefined) return Option.none();
    return Option.some(rowToTrack(row));
  }, storeError("LibraryStore.getTrack"));

  const getTracksByIds = Effect.fn("LibraryStore.getTracksByIds")(function* (
    ids: ReadonlyArray<TrackId>,
  ) {
    if (ids.length === 0) return [];
    const uniqueIds = [...new Set(ids)];
    const byId = new Map<string, Track>();
    for (let i = 0; i < uniqueIds.length; i += 500) {
      const chunk = uniqueIds.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = yield* reader
        .unsafe(`SELECT ${TRACK_COLUMNS} FROM tracks WHERE id IN (${placeholders})`, chunk)
        .pipe(Effect.flatMap(decodeTrackRows));
      for (const row of rows) {
        const track = rowToTrack(row);
        byId.set(track.id, track);
      }
    }
    return ids.flatMap((id) => {
      const track = byId.get(id);
      return track !== undefined ? [track] : [];
    });
  }, storeError("LibraryStore.getTracksByIds"));

  const getTrackFile = Effect.fn("LibraryStore.getTrackFile")(function* (id: TrackId) {
    const rows = yield* reader
      .unsafe(`SELECT ${TRACK_COLUMNS}, file_path, mtime_ms FROM tracks WHERE id = ? LIMIT 1`, [id])
      .pipe(Effect.flatMap(decodeTrackFileRows));
    const row = rows[0];
    if (row === undefined) return Option.none();
    const track = rowToTrack(row);
    return Option.some({
      track,
      filePath: row.file_path,
      mtimeMs: row.mtime_ms,
    });
  }, storeError("LibraryStore.getTrackFile"));

  const getTrackMetadataVerification = Effect.fn("LibraryStore.getTrackMetadataVerification")(
    function* (id: TrackId) {
      const rows = yield* reader`
        SELECT metadata_verified_at, metadata_source FROM tracks WHERE id = ${id} LIMIT 1
      `.pipe(Effect.flatMap(decodeTrackMetadataVerificationRows));
      const row = rows[0];
      if (row === undefined) return Option.none();
      return Option.some({
        metadataVerifiedAt: row.metadata_verified_at,
        metadataSource: row.metadata_source,
      });
    },
    storeError("LibraryStore.getTrackMetadataVerification"),
  );

  const setTrackMetadataVerification = Effect.fn("LibraryStore.setTrackMetadataVerification")(
    function* (id: TrackId, input: SetTrackMetadataVerificationInput) {
      yield* writer`
        UPDATE tracks
        SET metadata_verified_at = ${input.verifiedAtMs},
            metadata_source = ${input.source}
        WHERE id = ${id}
      `;
    },
    storeError("LibraryStore.setTrackMetadataVerification"),
  );

  const applyTrackMetadataUpdate = Effect.fn("LibraryStore.applyTrackMetadataUpdate")(function* (
    input: ApplyTrackMetadataUpdateInput,
  ) {
    const knownArtists = yield* loadKnownArtistNames();
    addPlainArtistNames(knownArtists, input.artists ?? []);
    addPlainArtistNames(knownArtists, [input.artist]);
    const { trackArtistList, artistsJson, displayArtist } = resolveTrackArtists(
      input.artist,
      input.artists,
      knownArtists,
    );
    const searchText = SearchText.foldSearchText(`${input.title} ${displayArtist} ${input.album}`);
    const now = yield* Clock.currentTimeMillis;

    const result = yield* writer.withTransaction(
      Effect.gen(function* () {
        const prevRows = yield* writer`
          SELECT artist, album FROM tracks WHERE id = ${input.id} LIMIT 1
        `.pipe(Effect.flatMap(decodeTrackGroupRows));
        const prev = prevRows[0];
        if (prev === undefined)
          return Option.none<{ readonly track: Track; readonly cursor: SyncCursor }>();

        const prevArtistRows = yield* writer`
          SELECT artist FROM track_artists WHERE track_id = ${input.id}
        `.pipe(Effect.flatMap(decodeTrackArtistNameRows));

        if (input.coverHash !== undefined) {
          yield* writer`
            UPDATE tracks
            SET title = ${input.title},
                artist = ${displayArtist},
                artists_json = ${artistsJson},
                album = ${input.album},
                track_number = COALESCE(${input.trackNumber ?? null}, track_number),
                disc_number = COALESCE(${input.discNumber ?? null}, disc_number),
                cover_hash = ${input.coverHash},
                cover_inherited = 0,
                updated_at_ms = ${input.updatedAtMs},
                metadata_verified_at = ${input.verifiedAtMs},
                metadata_source = ${input.source},
                search_text = ${searchText}
            WHERE id = ${input.id}
          `;
        } else {
          yield* writer`
            UPDATE tracks
            SET title = ${input.title},
                artist = ${displayArtist},
                artists_json = ${artistsJson},
                album = ${input.album},
                track_number = COALESCE(${input.trackNumber ?? null}, track_number),
                disc_number = COALESCE(${input.discNumber ?? null}, disc_number),
                updated_at_ms = ${input.updatedAtMs},
                metadata_verified_at = ${input.verifiedAtMs},
                metadata_source = ${input.source},
                search_text = ${searchText}
            WHERE id = ${input.id}
          `;
        }

        yield* replaceTrackArtists(input.id, trackArtistList);

        yield* refreshAlbumSummary(displayArtist, input.album);
        if (prev.artist !== displayArtist || prev.album !== input.album) {
          yield* refreshAlbumSummary(prev.artist, prev.album);
        }
        const dirtyArtists = new Set<string>(trackArtistList);
        for (const prevArtist of prevArtistRows) dirtyArtists.add(prevArtist.artist);
        dirtyArtists.add(prev.artist);
        for (const artist of dirtyArtists) {
          yield* refreshArtistSummary(artist);
        }

        const cursor = SyncCursor.make(
          (yield* writeTrackSyncEvent("TrackUpserted", input.id, now)) ?? 0,
        );

        const updatedRows = yield* writer
          .unsafe(`SELECT ${TRACK_COLUMNS} FROM tracks WHERE id = ? LIMIT 1`, [input.id])
          .pipe(Effect.flatMap(decodeTrackRows));
        const updatedRow = updatedRows[0];
        if (updatedRow === undefined) {
          throw new Error("Updated track row is missing");
        }
        return Option.some({ track: rowToTrack(updatedRow), cursor });
      }),
    );

    if (Option.isSome(result)) {
      invalidateCatalogCounts();
    }
    return result;
  }, storeError("LibraryStore.applyTrackMetadataUpdate"));

  const updateTrackCover = Effect.fn("LibraryStore.updateTrackCover")(function* (
    id: TrackId,
    coverHash: string,
    updatedAtMs: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const cursorOpt = yield* writer.withTransaction(
      Effect.gen(function* () {
        const prevRows = yield* writer`
          SELECT artist, album FROM tracks WHERE id = ${id} LIMIT 1
        `.pipe(Effect.flatMap(decodeTrackGroupRows));
        const prev = prevRows[0];
        if (prev === undefined) return Option.none<SyncCursor>();

        yield* writer`
          UPDATE tracks
          SET cover_hash = ${coverHash},
              cover_inherited = 0,
              updated_at_ms = ${updatedAtMs}
          WHERE id = ${id}
        `;
        yield* refreshAlbumSummary(prev.artist, prev.album);
        const cursor = SyncCursor.make((yield* writeTrackSyncEvent("TrackUpserted", id, now)) ?? 0);
        return Option.some(cursor);
      }),
    );
    if (Option.isSome(cursorOpt)) {
      invalidateCatalogCounts();
    }
    return cursorOpt;
  }, storeError("LibraryStore.updateTrackCover"));

  const rowToTrackIndexEntry = (row: typeof TrackIndexRow.Type): TrackIndexEntry => ({
    id: row.id as TrackId,
    filePath: row.file_path,
    mtimeMs: row.mtime_ms,
    sizeBytes: row.size_bytes,
    sourceFingerprint: row.source_fingerprint ?? undefined,
    audioUpdatedAtMs: row.audio_updated_at_ms ?? undefined,
  });

  const listTrackIndex = Effect.fn("LibraryStore.listTrackIndex")(function* () {
    const rows = yield* reader`
        SELECT id, file_path, mtime_ms, size_bytes, source_fingerprint, audio_updated_at_ms FROM tracks
      `.pipe(Effect.flatMap(decodeTrackIndexRows));
    return rows.map(rowToTrackIndexEntry);
  }, storeError("LibraryStore.listTrackIndex"));

  const listIgnoredTrackPaths = Effect.fn("LibraryStore.listIgnoredTrackPaths")(function* () {
    const rows = (yield* reader.unsafe(
      `SELECT path, target_track_id FROM ignored_track_paths`,
    )) as unknown as ReadonlyArray<{ readonly path: string; readonly target_track_id: string }>;
    return new Map(rows.map((row) => [row.path, row.target_track_id]));
  }, storeError("LibraryStore.listIgnoredTrackPaths"));

  const getTrackIndexByFilePath = Effect.fn("LibraryStore.getTrackIndexByFilePath")(function* (
    filePath: string,
  ) {
    const rows = yield* reader
      .unsafe(
        `SELECT id, file_path, mtime_ms, size_bytes, source_fingerprint, audio_updated_at_ms FROM tracks WHERE file_path = ? LIMIT 1`,
        [filePath],
      )
      .pipe(Effect.flatMap(decodeTrackIndexRows));
    const row = rows[0];
    return row === undefined
      ? Option.none<TrackIndexEntry>()
      : Option.some(rowToTrackIndexEntry(row));
  }, storeError("LibraryStore.getTrackIndexByFilePath"));

  const listTrackIndexByFilePathPrefix = Effect.fn("LibraryStore.listTrackIndexByFilePathPrefix")(
    function* (prefix: string) {
      if (prefix.length === 0) {
        return yield* listTrackIndex();
      }
      const pattern = `${escapeLikePattern(prefix)}%`;
      const upperBound = incrementLastCodeUnit(prefix);
      const rows =
        upperBound !== undefined
          ? yield* reader
              .unsafe(
                `SELECT id, file_path, mtime_ms, size_bytes, source_fingerprint, audio_updated_at_ms FROM tracks WHERE file_path >= ? AND file_path < ? AND file_path LIKE ? ESCAPE '\\' ORDER BY file_path ASC`,
                [prefix, upperBound, pattern],
              )
              .pipe(Effect.flatMap(decodeTrackIndexRows))
          : yield* reader
              .unsafe(
                `SELECT id, file_path, mtime_ms, size_bytes, source_fingerprint, audio_updated_at_ms FROM tracks WHERE file_path LIKE ? ESCAPE '\\' ORDER BY file_path ASC`,
                [pattern],
              )
              .pipe(Effect.flatMap(decodeTrackIndexRows));
      return rows.map(rowToTrackIndexEntry);
    },
    storeError("LibraryStore.listTrackIndexByFilePathPrefix"),
  );

  const removeTrackBatch = Effect.fn("LibraryStore.removeTrackBatch")(function* (
    ids: ReadonlyArray<TrackId>,
  ) {
    if (ids.length === 0) {
      return (yield* stats()).syncCursor;
    }
    const now = yield* Clock.currentTimeMillis;
    const dedupedIds = new Map<string, TrackId>();
    for (const id of ids) {
      dedupedIds.delete(id);
      dedupedIds.set(id, id);
    }
    const uniqueIds = [...dedupedIds.values()];
    const cursor = yield* writer.withTransaction(
      Effect.gen(function* () {
        const prevTracks = new Map<string, { readonly artist: string; readonly album: string }>();
        for (const chunk of chunked(uniqueIds, ID_QUERY_CHUNK)) {
          if (chunk.length === 0) continue;
          const placeholders = chunk.map(() => "?").join(", ");
          const rows = yield* writer
            .unsafe(`SELECT id, artist, album FROM tracks WHERE id IN (${placeholders})`, chunk)
            .pipe(Effect.flatMap(decodeTrackGroupWithIdRows));
          for (const row of rows) {
            prevTracks.set(row.id, { artist: row.artist, album: row.album });
          }
        }
        const prevArtistsByTrack = new Map<string, string[]>();
        for (const chunk of chunked(uniqueIds, ID_QUERY_CHUNK)) {
          if (chunk.length === 0) continue;
          const placeholders = chunk.map(() => "?").join(", ");
          const rows = yield* writer
            .unsafe(
              `SELECT track_id, artist FROM track_artists WHERE track_id IN (${placeholders})`,
              chunk,
            )
            .pipe(Effect.flatMap(decodeTrackArtistWithIdRows));
          for (const row of rows) {
            const list = prevArtistsByTrack.get(row.track_id);
            if (list === undefined) prevArtistsByTrack.set(row.track_id, [row.artist]);
            else list.push(row.artist);
          }
        }

        for (const chunk of chunked(uniqueIds, ID_QUERY_CHUNK)) {
          if (chunk.length === 0) continue;
          const placeholders = chunk.map(() => "?").join(", ");
          yield* writer.unsafe(`DELETE FROM tracks WHERE id IN (${placeholders})`, chunk);
        }

        const dirtyAlbums = new Map<string, readonly [artist: string, album: string]>();
        const dirtyArtists = new Set<string>();
        for (const id of uniqueIds) {
          const prev = prevTracks.get(id);
          if (prev !== undefined) {
            dirtyAlbums.set(`${prev.artist}\0${prev.album}`, [prev.artist, prev.album]);
            dirtyArtists.add(prev.artist);
          }
          for (const prevArtist of prevArtistsByTrack.get(id) ?? []) {
            dirtyArtists.add(prevArtist);
          }
        }

        const latest = yield* writeTrackSyncEventsTx("TrackRemoved", uniqueIds, now);
        yield* refreshAlbumSummaries([...dirtyAlbums.values()]);
        yield* refreshArtistSummaries([...dirtyArtists]);

        return SyncCursor.make(latest);
      }),
    );
    invalidateCatalogCounts();
    favoritesGeneration += 1;
    return cursor;
  }, storeError("LibraryStore.removeTrackBatch"));

  const removeTrackById = Effect.fn("LibraryStore.removeTrackById")(function* (id: TrackId) {
    return yield* removeTrackBatch([id]);
  }, storeError("LibraryStore.removeTrackById"));

  const upsertLyrics = Effect.fn("LibraryStore.upsertLyrics")(function* (
    doc: LyricsDocument,
    sourceMtimeMs: number,
  ) {
    const encoded = yield* Effect.try(() => LyricsCodec.encodeCompactLyricsBlob(doc));
    const lyricsText = SearchText.foldSearchText(LyricsCodec.searchableLyricsText(doc));
    yield* upsertLyricsCacheTx(doc, encoded, lyricsText, sourceMtimeMs);
    invalidateSearchResults();
  }, storeError("LibraryStore.upsertLyrics"));

  const listProviderEnvironment = Effect.fn("LibraryStore.listProviderEnvironment")(function* () {
    const rows = yield* reader<{
      readonly provider_id: string;
      readonly name: string;
      readonly value: string;
      readonly sensitive: number;
    }>`
        SELECT provider_id, name, value, sensitive
        FROM provider_environment
        ORDER BY provider_id ASC, name ASC
      `;
    return rows.map((row) => ({
      providerId: row.provider_id,
      name: row.name,
      value: row.value,
      sensitive: row.sensitive === 1,
    }));
  }, storeError("LibraryStore.listProviderEnvironment"));

  const replaceProviderEnvironment = Effect.fn("LibraryStore.replaceProviderEnvironment")(
    function* (providerId: string, entries: ReadonlyArray<ProviderEnvironmentEntry>) {
      const now = yield* Clock.currentTimeMillis;
      yield* writer.withTransaction(
        Effect.gen(function* () {
          yield* writer`DELETE FROM provider_environment WHERE provider_id = ${providerId}`;
          for (const entry of entries) {
            yield* writer`
              INSERT INTO provider_environment (provider_id, name, value, sensitive, updated_at_ms)
              VALUES (${providerId}, ${entry.name}, ${entry.value}, ${entry.sensitive ? 1 : 0}, ${now})
            `;
          }
        }),
      );
    },
    storeError("LibraryStore.replaceProviderEnvironment"),
  );

  const upsertLyricsAndMarkTrack = Effect.fn("LibraryStore.upsertLyricsAndMarkTrack")(function* (
    doc: LyricsDocument,
    sourceMtimeMs: number,
  ) {
    const encoded = yield* Effect.try(() => LyricsCodec.encodeCompactLyricsBlob(doc));
    const lyricsText = SearchText.foldSearchText(LyricsCodec.searchableLyricsText(doc));
    const now = yield* Clock.currentTimeMillis;
    const cursor = yield* writer.withTransaction(
      Effect.gen(function* () {
        yield* upsertLyricsCacheTx(doc, encoded, lyricsText, sourceMtimeMs);
        yield* writer`
          UPDATE tracks
          SET has_lyrics = 1, lyrics_format = ${doc.format}, updated_at_ms = ${now}
          WHERE id = ${doc.trackId}
        `;
        return (yield* writeTrackSyncEvent("TrackUpserted", doc.trackId, now)) ?? 0;
      }),
    );
    invalidateSearchResults();
    return SyncCursor.make(cursor);
  }, storeError("LibraryStore.upsertLyricsAndMarkTrack"));

  const listTracksMissingLyrics = Effect.fn("LibraryStore.listTracksMissingLyrics")(function* (
    limit: number,
    options?: { readonly excludeTrackIds?: ReadonlyArray<TrackId> },
  ) {
    const safeLimit = clampLimit(Math.floor(limit), 200);
    const excluded = new Set<string>(options?.excludeTrackIds ?? []);
    const pageSize = Math.max(safeLimit, 64);
    const collected: Array<typeof TrackFileRow.Type> = [];
    let cursorUpdatedAtMs: number | undefined;
    let cursorRowId: number | undefined;
    while (collected.length < safeLimit) {
      const page = yield* (
        cursorUpdatedAtMs === undefined
          ? reader.unsafe(
              `SELECT ${TRACK_COLUMNS}, file_path, mtime_ms, rowid AS cursor_rowid
               FROM tracks
               WHERE has_lyrics = 0 AND file_path NOT LIKE 'youtube://%'
               ORDER BY updated_at_ms DESC, rowid ASC
               LIMIT ?`,
              [pageSize],
            )
          : reader.unsafe(
              `SELECT ${TRACK_COLUMNS}, file_path, mtime_ms, rowid AS cursor_rowid
               FROM tracks
               WHERE has_lyrics = 0 AND file_path NOT LIKE 'youtube://%'
                 AND (updated_at_ms < ? OR (updated_at_ms = ? AND rowid > ?))
               ORDER BY updated_at_ms DESC, rowid ASC
               LIMIT ?`,
              [cursorUpdatedAtMs, cursorUpdatedAtMs, cursorRowId, pageSize],
            )
      ).pipe(Effect.flatMap(decodeTrackFileRows));
      if (page.length === 0) break;
      for (const row of page) {
        if (!excluded.has(row.id)) {
          collected.push(row);
          if (collected.length >= safeLimit) break;
        }
      }
      const last = page[page.length - 1];
      if (last === undefined || page.length < pageSize) break;
      cursorUpdatedAtMs = last.updated_at_ms;
      cursorRowId = (last as typeof last & { readonly cursor_rowid: number }).cursor_rowid;
    }
    return collected.map((row) => ({
      track: rowToTrack(row),
      filePath: row.file_path,
      mtimeMs: row.mtime_ms,
    }));
  }, storeError("LibraryStore.listTracksMissingLyrics"));

  const decodeLyricsRow = (trackId: TrackId, row: typeof LyricsCacheRow.Type) => {
    const blob = row.document_zblob;
    return blob !== undefined && blob !== null && blob.byteLength > 0
      ? Effect.try(() => LyricsCodec.decodeCompactLyricsBlob(trackId, blob))
      : decodeLyricsJson(row.document_json);
  };

  const getLyrics = Effect.fn("LibraryStore.getLyrics")(function* (trackId: TrackId) {
    const rows = yield* reader`
        SELECT document_json, document_zblob FROM lyrics_cache WHERE track_id = ${trackId} LIMIT 1
      `.pipe(Effect.flatMap(decodeLyricsCacheRows));
    const row = rows[0];
    if (row === undefined) return Option.none();
    return Option.some(yield* decodeLyricsRow(trackId, row));
  }, storeError("LibraryStore.getLyrics"));

  const getLyricsEntry = Effect.fn("LibraryStore.getLyricsEntry")(function* (trackId: TrackId) {
    const rows = yield* reader`
        SELECT document_json, document_zblob, source_mtime_ms FROM lyrics_cache WHERE track_id = ${trackId} LIMIT 1
      `.pipe(Effect.flatMap(decodeLyricsCacheRows));
    const row = rows[0];
    if (row === undefined) return Option.none();
    return Option.some({
      doc: yield* decodeLyricsRow(trackId, row),
      sourceMtimeMs: row.source_mtime_ms ?? 0,
    });
  }, storeError("LibraryStore.getLyricsEntry"));

  const upsertCover = Effect.fn("LibraryStore.upsertCover")(function* (cover: CoverAsset) {
    yield* coverWriteSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const optimizeAttempted = cover.optimizeAttempted ? 1 : 0;
        const dims = CoverVariants.readCoverDimensions(cover.data);
        const width = dims?.width ?? null;
        const height = dims?.height ?? null;
        if (coversDir !== undefined) {
          yield* Effect.try(() =>
            writeCoverFile(coversDir, cover.hash, cover.mimeType, cover.data, false),
          );
          yield* writer`
            INSERT INTO covers (hash, mime_type, data, size_bytes, optimize_attempted, width, height)
            VALUES (${cover.hash}, ${cover.mimeType}, ${EMPTY_BLOB}, ${cover.sizeBytes}, ${optimizeAttempted}, ${width}, ${height})
            ON CONFLICT(hash) DO NOTHING
          `;
          yield* invalidateCoverCaches(cover.hash);
          return;
        }
        yield* writer`
            INSERT INTO covers (hash, mime_type, data, size_bytes, optimize_attempted, width, height)
            VALUES (${cover.hash}, ${cover.mimeType}, ${cover.data}, ${cover.sizeBytes}, ${optimizeAttempted}, ${width}, ${height})
            ON CONFLICT(hash) DO NOTHING
          `;
        yield* invalidateCoverCaches(cover.hash);
      }),
    );
  }, storeError("LibraryStore.upsertCover"));

  const replaceCover = Effect.fn("LibraryStore.replaceCover")(function* (
    cover: CoverAsset,
    guard?: CoverOptimizationGuard,
  ) {
    return yield* coverWriteSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const optimizeAttempted = cover.optimizeAttempted ? 1 : 0;
        const dims = CoverVariants.readCoverDimensions(cover.data);
        const width = dims?.width ?? null;
        const height = dims?.height ?? null;
        const existingRows = yield* writer<{
          readonly hash: string;
          readonly mime_type: string;
          readonly content_version: number;
          readonly optimize_attempted: number;
          readonly size_bytes: number;
        }>`
          SELECT
            hash,
            mime_type,
            CAST(COALESCE(content_version, 0) AS INTEGER) AS content_version,
            CAST(COALESCE(optimize_attempted, 0) AS INTEGER) AS optimize_attempted,
            CAST(COALESCE(size_bytes, 0) AS INTEGER) AS size_bytes
          FROM covers
          WHERE hash = ${cover.hash}
          LIMIT 1
        `;
        const existing = existingRows[0];
        if (existing === undefined) return false;
        if (
          guard !== undefined &&
          (existing.content_version !== guard.expectedVersion ||
            existing.mime_type !== guard.expectedMimeType ||
            existing.size_bytes !== guard.expectedSizeBytes ||
            existing.optimize_attempted !== 0)
        ) {
          return false;
        }
        const storedData = coversDir !== undefined ? EMPTY_BLOB : cover.data;
        const runUpdate = () =>
          guard === undefined
            ? writer<{ readonly hash: string }>`
                UPDATE covers
                SET mime_type = ${cover.mimeType},
                    data = ${storedData},
                    size_bytes = ${cover.sizeBytes},
                    optimize_attempted = ${optimizeAttempted},
                    optimize_attempts = 0,
                    optimize_next_attempt_at = 0,
                    content_version = CAST(COALESCE(content_version, 0) AS INTEGER) + 1,
                    width = ${width},
                    height = ${height}
                WHERE hash = ${cover.hash}
                RETURNING hash
              `
            : writer<{ readonly hash: string }>`
                UPDATE covers
                SET mime_type = ${cover.mimeType},
                    data = ${storedData},
                    size_bytes = ${cover.sizeBytes},
                    optimize_attempted = ${optimizeAttempted},
                    optimize_attempts = 0,
                    optimize_next_attempt_at = 0,
                    content_version = CAST(COALESCE(content_version, 0) AS INTEGER) + 1,
                    width = ${width},
                    height = ${height}
                WHERE hash = ${cover.hash}
                  AND CAST(COALESCE(content_version, 0) AS INTEGER) = ${guard.expectedVersion}
                  AND mime_type = ${guard.expectedMimeType}
                  AND CAST(COALESCE(size_bytes, 0) AS INTEGER) = ${guard.expectedSizeBytes}
                  AND optimize_attempted = 0
                RETURNING hash
              `;

        if (coversDir !== undefined) {
          const dir = coversDir;
          const safe = safeCoverHash(cover.hash);
          if (safe.length === 0) return false;
          const target = coverFilePath(dir, cover.hash, cover.mimeType);
          const backup = `${target}.${process.pid}.${SecureRandom.uuidV4Unsafe()}.bak`;
          let backedUp = false;
          yield* Effect.try(() => {
            NodeFS.mkdirSync(dir, { recursive: true });
            if (NodeFS.existsSync(target)) {
              NodeFS.renameSync(target, backup);
              backedUp = true;
            }
            try {
              writeCoverFile(dir, cover.hash, cover.mimeType, cover.data, true, false);
            } catch (error) {
              if (backedUp) {
                try {
                  NodeFS.renameSync(backup, target);
                } catch {
                  // Keep the original write error if restoring the backup fails.
                }
              }
              throw error;
            }
          });
          const rollbackFile = () => {
            try {
              NodeFS.unlinkSync(target);
            } catch {
              // Ignore a missing replacement file during rollback.
            }
            if (backedUp) {
              try {
                NodeFS.renameSync(backup, target);
              } catch {
                // Preserve the original failure when rollback cannot restore the file.
              }
            }
          };
          const updatedRows = yield* runUpdate().pipe(
            Effect.catchCause((cause) =>
              Effect.sync(rollbackFile).pipe(Effect.andThen(Effect.failCause(cause))),
            ),
          );
          if (updatedRows.length === 0) {
            yield* Effect.sync(rollbackFile);
            return false;
          }
          yield* Effect.sync(() => {
            if (backedUp) {
              try {
                NodeFS.unlinkSync(backup);
              } catch {
                // Ignore backup cleanup failures after the database commit.
              }
            }
            pruneAlternateCoverFiles(dir, cover.hash, cover.mimeType);
          });
          yield* invalidateCoverCaches(cover.hash);
          return true;
        }
        const updatedRows = yield* runUpdate();
        if (updatedRows.length === 0) return false;
        yield* invalidateCoverCaches(cover.hash);
        return true;
      }),
    );
  }, storeError("LibraryStore.replaceCover"));

  const setCoverDimensions = Effect.fn("LibraryStore.setCoverDimensions")(function* (
    hash: string,
    width: number,
    height: number,
  ) {
    yield* writer`
      UPDATE covers
      SET width = ${width}, height = ${height}
      WHERE hash = ${hash}
    `;
    coverMetaCache.delete(hash);
  }, storeError("LibraryStore.setCoverDimensions"));

  const setCoverDimensionsBatch = Effect.fn("LibraryStore.setCoverDimensionsBatch")(function* (
    entries: ReadonlyArray<{
      readonly hash: string;
      readonly width: number;
      readonly height: number;
    }>,
  ) {
    if (entries.length === 0) return;
    yield* writer.withTransaction(
      Effect.gen(function* () {
        for (const entry of entries) {
          yield* writer`
            UPDATE covers
            SET width = ${entry.width}, height = ${entry.height}
            WHERE hash = ${entry.hash}
          `;
        }
      }),
    );
    for (const entry of entries) {
      coverMetaCache.delete(entry.hash);
    }
  }, storeError("LibraryStore.setCoverDimensionsBatch"));

  const readCoverHeader = Effect.fn("LibraryStore.readCoverHeader")(function* (
    hash: string,
    maxBytes = COVER_HEADER_DEFAULT_BYTES,
  ) {
    const safeMaxBytes = Math.max(0, Math.floor(maxBytes));
    if (safeMaxBytes === 0) return Option.none();
    const rows = yield* reader<{
      readonly mime_type: string;
      readonly data_len: number;
      readonly header: Uint8Array | null;
    }>`
      SELECT
        mime_type,
        length(data) AS data_len,
        substr(data, 1, ${safeMaxBytes}) AS header
      FROM covers
      WHERE hash = ${hash}
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) return Option.none();
    if (row.data_len > 0 && row.header !== null) {
      return Option.some(row.header);
    }
    if (coversDir === undefined) {
      return Option.none();
    }
    const header = yield* Effect.sync(() =>
      readCoverHeaderFile(coversDir, hash, row.mime_type, safeMaxBytes),
    );
    return header === undefined ? Option.none() : Option.some(header);
  }, storeError("LibraryStore.readCoverHeader"));

  const markCoverOptimizeAttempted = Effect.fn("LibraryStore.markCoverOptimizeAttempted")(
    function* (hash: string, expectedVersion?: number) {
      const rows =
        expectedVersion === undefined
          ? yield* writer<{ readonly hash: string }>`
              UPDATE covers
              SET optimize_attempted = 1
              WHERE hash = ${hash} AND optimize_attempted = 0
              RETURNING hash
            `
          : yield* writer<{ readonly hash: string }>`
              UPDATE covers
              SET optimize_attempted = 1
              WHERE hash = ${hash}
                AND optimize_attempted = 0
                AND CAST(COALESCE(content_version, 0) AS INTEGER) = ${expectedVersion}
              RETURNING hash
            `;
      coverMetaCache.delete(hash);
      return rows.length > 0;
    },
    storeError("LibraryStore.markCoverOptimizeAttempted"),
  );

  const recordCoverOptimizeFailure = Effect.fn("LibraryStore.recordCoverOptimizeFailure")(
    function* (
      hash: string,
      nowMs: number,
      maxAttempts: number,
      backoffMs: number,
      expectedVersion?: number,
    ) {
      const nextAttemptAt = nowMs + Math.max(0, backoffMs);
      const rows =
        expectedVersion === undefined
          ? yield* writer<{ readonly hash: string }>`
              UPDATE covers
              SET optimize_attempts = MAX(0, COALESCE(optimize_attempts, 0)) + 1,
                  optimize_next_attempt_at = CASE
                    WHEN MAX(0, COALESCE(optimize_attempts, 0)) + 1 >= ${maxAttempts} THEN 0
                    ELSE ${nextAttemptAt}
                  END,
                  optimize_attempted = CASE
                    WHEN MAX(0, COALESCE(optimize_attempts, 0)) + 1 >= ${maxAttempts} THEN 1
                    ELSE COALESCE(optimize_attempted, 0)
                  END
              WHERE hash = ${hash} AND optimize_attempted = 0
              RETURNING hash
            `
          : yield* writer<{ readonly hash: string }>`
              UPDATE covers
              SET optimize_attempts = MAX(0, COALESCE(optimize_attempts, 0)) + 1,
                  optimize_next_attempt_at = CASE
                    WHEN MAX(0, COALESCE(optimize_attempts, 0)) + 1 >= ${maxAttempts} THEN 0
                    ELSE ${nextAttemptAt}
                  END,
                  optimize_attempted = CASE
                    WHEN MAX(0, COALESCE(optimize_attempts, 0)) + 1 >= ${maxAttempts} THEN 1
                    ELSE COALESCE(optimize_attempted, 0)
                  END
              WHERE hash = ${hash}
                AND optimize_attempted = 0
                AND CAST(COALESCE(content_version, 0) AS INTEGER) = ${expectedVersion}
              RETURNING hash
            `;
      coverMetaCache.delete(hash);
      return rows.length > 0;
    },
    storeError("LibraryStore.recordCoverOptimizeFailure"),
  );

  const listOptimizableCoverHashes = Effect.fn("LibraryStore.listOptimizableCoverHashes")(
    function* (minBytes: number, limit = 250) {
      const safeLimit = clampLimit(limit, 2000);
      const rows = yield* reader<{ readonly hash: string }>`
          SELECT hash FROM covers
          WHERE mime_type NOT IN ('image/webp', 'image/avif')
            AND size_bytes > ${minBytes}
            AND optimize_attempted = 0
          ORDER BY size_bytes DESC, hash ASC
          LIMIT ${safeLimit}
        `;
      return rows.map((row) => row.hash);
    },
    storeError("LibraryStore.listOptimizableCoverHashes"),
  );

  const getPendingCoverOptimization = Effect.fn("LibraryStore.getPendingCoverOptimization")(
    function* (hash: string, minBytes: number, nowMs: number, maxAttempts: number) {
      const rows = yield* reader`
          SELECT
            hash,
            mime_type,
            CAST(COALESCE(size_bytes, 0) AS INTEGER) AS size_bytes,
            CAST(COALESCE(optimize_attempts, 0) AS INTEGER) AS optimize_attempts,
            CAST(COALESCE(content_version, 0) AS INTEGER) AS content_version
          FROM covers
          WHERE hash = ${hash}
            AND LOWER(TRIM(mime_type)) NOT IN ('image/webp', 'image/avif')
            AND size_bytes > ${minBytes}
            AND optimize_attempted = 0
            AND optimize_attempts >= 0
            AND optimize_attempts < ${maxAttempts}
            AND optimize_next_attempt_at <= ${nowMs}
          LIMIT 1
        `.pipe(Effect.flatMap(decodeCoverOptimizationCandidateRows));
      const row = rows[0];
      if (row === undefined) return Option.none<CoverOptimizationCandidate>();
      return Option.some({
        hash: row.hash,
        mimeType: row.mime_type,
        sizeBytes: row.size_bytes,
        optimizeAttempts: row.optimize_attempts,
        version: row.content_version,
      });
    },
    storeError("LibraryStore.getPendingCoverOptimization"),
  );

  const listPendingCoverOptimizations = Effect.fn("LibraryStore.listPendingCoverOptimizations")(
    function* (minBytes: number, limit: number, nowMs: number, maxAttempts: number) {
      const safeLimit = clampLimit(limit, 2000);
      const rows = yield* reader`
          SELECT
            hash,
            mime_type,
            CAST(COALESCE(size_bytes, 0) AS INTEGER) AS size_bytes,
            CAST(COALESCE(optimize_attempts, 0) AS INTEGER) AS optimize_attempts,
            CAST(COALESCE(content_version, 0) AS INTEGER) AS content_version
          FROM covers
          WHERE LOWER(TRIM(mime_type)) NOT IN ('image/webp', 'image/avif')
            AND size_bytes > ${minBytes}
            AND optimize_attempted = 0
            AND optimize_attempts >= 0
            AND optimize_attempts < ${maxAttempts}
            AND optimize_next_attempt_at <= ${nowMs}
          ORDER BY size_bytes DESC, hash ASC
          LIMIT ${safeLimit}
        `.pipe(Effect.flatMap(decodeCoverOptimizationCandidateRows));
      return rows.map((row) => ({
        hash: row.hash,
        mimeType: row.mime_type,
        sizeBytes: row.size_bytes,
        optimizeAttempts: row.optimize_attempts,
        version: row.content_version,
      }));
    },
    storeError("LibraryStore.listPendingCoverOptimizations"),
  );

  const deleteOrphanedCovers = Effect.fn("LibraryStore.deleteOrphanedCovers")(function* () {
    return yield* coverWriteSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const orphans = yield* writer<{ readonly hash: string }>`
          DELETE FROM covers
          WHERE NOT EXISTS (
            SELECT 1 FROM tracks t WHERE t.cover_hash = covers.hash
          )
          RETURNING hash
        `;
        if (orphans.length === 0) return 0;
        if (coversDir !== undefined) {
          yield* Effect.sync(() => {
            for (const orphan of orphans) {
              deleteCoverFiles(coversDir, orphan.hash);
            }
          });
        }
        yield* Effect.forEach(orphans, (orphan) => invalidateCoverCaches(orphan.hash), {
          discard: true,
        });
        return orphans.length;
      }),
    );
  }, storeError("LibraryStore.deleteOrphanedCovers"));

  const propagateAlbumCovers = Effect.fn("LibraryStore.propagateAlbumCovers")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const result = yield* writer.withTransaction(
      Effect.gen(function* () {
        const candidates = yield* writer`
          SELECT
            t.id,
            CASE
              WHEN LOWER(TRIM(t.album)) IN ('', 'unknown album', 'singles', 'single') THEN NULL
              ELSE a.cover_hash
            END AS target_cover_hash
          FROM tracks t
          LEFT JOIN album_summary a ON a.artist = t.artist AND a.album = t.album
          WHERE (t.cover_hash IS NULL OR t.cover_inherited = 1)
            AND t.cover_hash IS NOT (
              CASE
                WHEN LOWER(TRIM(t.album)) IN ('', 'unknown album', 'singles', 'single') THEN NULL
                ELSE a.cover_hash
              END
            )
          ORDER BY t.id ASC
        `.pipe(Effect.flatMap(decodePropagateCoverRows));
        if (candidates.length === 0) {
          return { updatedTracks: 0, cursor: SyncCursor.make(0) };
        }
        for (const chunk of chunked(candidates, COVER_UPDATE_CHUNK)) {
          if (chunk.length === 0) continue;
          const idPlaceholders = chunk.map(() => "?").join(", ");
          const hashCases = chunk.map(() => "WHEN ? THEN ?").join(" ");
          const inheritedCases = chunk.map(() => "WHEN ? THEN ?").join(" ");
          const params: Array<unknown> = [];
          for (const row of chunk) params.push(row.id, row.target_cover_hash);
          for (const row of chunk) {
            params.push(row.id, row.target_cover_hash !== null ? 1 : 0);
          }
          params.push(now);
          for (const row of chunk) params.push(row.id);
          yield* writer.unsafe(
            `UPDATE tracks
             SET cover_hash = CASE id ${hashCases} ELSE cover_hash END,
                 cover_inherited = CASE id ${inheritedCases} ELSE cover_inherited END,
                 updated_at_ms = ?
             WHERE id IN (${idPlaceholders})`,
            params,
          );
        }
        const latestCursor = SyncCursor.make(
          (yield* writeTrackSyncEventsTx(
            "TrackUpserted",
            candidates.map((row) => row.id),
            now,
          )) ?? 0,
        );
        return { updatedTracks: candidates.length, cursor: latestCursor };
      }),
    );
    return result;
  }, storeError("LibraryStore.propagateAlbumCovers"));

  const reclaimFreeSpace = Effect.fn("LibraryStore.reclaimFreeSpace")(function* () {
    yield* writer`PRAGMA incremental_vacuum`;
  }, storeError("LibraryStore.reclaimFreeSpace"));

  const compactStorage = Effect.fn("LibraryStore.compactStorage")(function* () {
    let compressedLyrics = 0;
    while (true) {
      const legacyRows = yield* reader`
        SELECT track_id, document_json
        FROM lyrics_cache
        WHERE document_zblob IS NULL AND length(document_json) > 0
        LIMIT 100
      `.pipe(Effect.flatMap(decodeLegacyLyricsRows));
      if (legacyRows.length === 0) break;
      const encodedBatch: Array<{ readonly trackId: string; readonly blob: Uint8Array }> = [];
      for (const row of legacyRows) {
        const doc = yield* decodeLyricsJson(row.document_json);
        const blob = yield* Effect.try(() => LyricsCodec.encodeCompactLyricsBlob(doc));
        encodedBatch.push({ trackId: row.track_id, blob });
      }
      yield* writer.withTransaction(
        Effect.gen(function* () {
          for (const item of encodedBatch) {
            yield* writer`
              UPDATE lyrics_cache
              SET document_zblob = ${item.blob}, document_json = ''
              WHERE track_id = ${item.trackId}
            `;
          }
        }),
      );
      compressedLyrics += encodedBatch.length;
    }

    let externalizedCovers = 0;
    if (coversDir !== undefined) {
      while (true) {
        const legacyCovers = yield* reader`
          SELECT hash, mime_type, data, size_bytes
          FROM covers
          WHERE length(data) > 0
          LIMIT 50
        `.pipe(Effect.flatMap(decodeCoverRows));
        if (legacyCovers.length === 0) break;
        yield* Effect.try(() => {
          for (const row of legacyCovers) {
            writeCoverFile(coversDir, row.hash, row.mime_type, row.data, true);
          }
        });
        yield* writer.withTransaction(
          Effect.gen(function* () {
            for (const row of legacyCovers) {
              const sizeBytes = row.size_bytes > 0 ? row.size_bytes : row.data.byteLength;
              yield* writer`
                UPDATE covers
                SET data = ${EMPTY_BLOB}, size_bytes = ${sizeBytes}
                WHERE hash = ${row.hash}
              `;
            }
          }),
        );
        for (const row of legacyCovers) {
          yield* invalidateCoverCaches(row.hash);
        }
        externalizedCovers += legacyCovers.length;
      }
    }

    if (compressedLyrics > 0 || externalizedCovers > 0) {
      yield* writer`PRAGMA incremental_vacuum`;
      yield* writer`PRAGMA wal_checkpoint(TRUNCATE)`;
    }
    return { compressedLyrics, externalizedCovers };
  }, storeError("LibraryStore.compactStorage"));

  const getCover = Effect.fn("LibraryStore.getCover")(function* (hash: string) {
    const cached = getCachedCover(hash);
    if (cached !== undefined) {
      return Option.some(cached);
    }
    const generation = coverCacheGeneration;
    const rows = yield* reader`
        SELECT hash, mime_type, data, size_bytes FROM covers WHERE hash = ${hash} LIMIT 1
      `.pipe(Effect.flatMap(decodeCoverRows));
    const row = rows[0];
    if (row === undefined) return Option.none();
    if (row.data.byteLength > 0) {
      const cover: CoverAsset = {
        hash: row.hash,
        mimeType: row.mime_type,
        data: row.data,
        sizeBytes: row.size_bytes > 0 ? row.size_bytes : row.data.byteLength,
      };
      if (coverCacheGeneration === generation) {
        putCachedCover(hash, cover);
      }
      return Option.some(cover);
    }
    if (coversDir === undefined) {
      return Option.none();
    }
    const fileData = yield* Effect.sync(() => readCoverFile(coversDir, row.hash, row.mime_type));
    if (fileData === undefined) {
      return Option.none();
    }
    const cover: CoverAsset = {
      hash: row.hash,
      mimeType: row.mime_type,
      data: fileData,
      sizeBytes: fileData.byteLength,
    };
    if (coverCacheGeneration === generation) {
      putCachedCover(hash, cover);
    }
    return Option.some(cover);
  }, storeError("LibraryStore.getCover"));

  const getCoverMeta = Effect.fn("LibraryStore.getCoverMeta")(function* (hash: string) {
    const cached = getCachedCoverMeta(hash);
    if (cached !== undefined) {
      return cached === null ? Option.none() : Option.some(cached);
    }
    const generation = coverCacheGeneration;
    const rows = yield* reader`
        SELECT
          hash,
          mime_type,
          CASE
            WHEN CAST(COALESCE(size_bytes, 0) AS INTEGER) > 0
              THEN CAST(COALESCE(size_bytes, 0) AS INTEGER)
            ELSE length(data)
          END AS size_bytes,
          CAST(COALESCE(optimize_attempted, 0) AS INTEGER) AS optimize_attempted,
          CAST(COALESCE(content_version, 0) AS INTEGER) AS content_version,
          width,
          height
        FROM covers
        WHERE hash = ${hash}
        LIMIT 1
      `.pipe(Effect.flatMap(decodeCoverMetaRows));
    const row = rows[0];
    if (row === undefined) {
      if (coverCacheGeneration === generation) {
        putCachedCoverMeta(hash, null);
      }
      return Option.none();
    }
    const meta: CoverMeta = {
      hash: row.hash,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      optimizeAttempted: row.optimize_attempted === 1,
      version: row.content_version,
      ...(row.width !== null && row.width > 0 ? { width: row.width } : {}),
      ...(row.height !== null && row.height > 0 ? { height: row.height } : {}),
    };
    if (coverCacheGeneration === generation) {
      putCachedCoverMeta(hash, meta);
    }
    return Option.some(meta);
  }, storeError("LibraryStore.getCoverMeta"));

  const getCoverCacheStats = () =>
    Effect.sync((): CoverCacheStats => ({
      metaEntries: coverMetaCache.size,
      bytesEntries: coverBytesCache.size,
      bytesTotal: coverBytesTotalBytes,
      maxBytes: COVER_BYTES_CACHE_MAX_BYTES,
    }));

  const getStatsGeneration = () => Effect.sync(() => statsGeneration);

  const getMaxPlayEventId = Effect.fn("LibraryStore.getMaxPlayEventId")(function* () {
    const rows = yield* reader<{ readonly max_id: number }>`
      SELECT COALESCE(MAX(id), 0) AS max_id FROM play_events
    `;
    return rows[0]?.max_id ?? 0;
  }, storeError("LibraryStore.getMaxPlayEventId"));

  const getGlobalSyncCursor = Effect.fn("LibraryStore.getGlobalSyncCursor")(function* () {
    return SyncCursor.make(yield* readMaxSyncCursor(reader));
  }, storeError("LibraryStore.getGlobalSyncCursor"));

  const syncDelta = Effect.fn("LibraryStore.syncDelta")(function* (
    fromCursor: number,
    limit = 100,
    userId?: UserId,
  ) {
    const safeFrom = clampOffset(fromCursor);
    const clampedLimit = clampLimit(limit, 2000);
    // Capture the upper cursor boundary first and constrain the event page to
    // cursor <= boundary so concurrent inserts after the boundary can never be
    // skipped when a cold-start client advances to serverMaxCursor.
    const boundary = yield* readMaxSyncCursor(reader, userId);
    const serverMaxCursor = boundary as SyncCursor;

    const eventRows =
      boundary <= safeFrom
        ? []
        : yield* reader`
            SELECT cursor, event_tag, entity_id
            FROM (
              SELECT cursor, event_tag, entity_id
              FROM sync_events
              WHERE event_tag = 'TrackUpserted'
                AND cursor > ${safeFrom}
                AND cursor <= ${boundary}
              ORDER BY cursor ASC
              LIMIT ${clampedLimit + 1}
            )
            UNION ALL
            SELECT cursor, event_tag, entity_id
            FROM (
              SELECT cursor, event_tag, entity_id
              FROM sync_events
              WHERE event_tag = 'TrackRemoved'
                AND cursor > ${safeFrom}
                AND cursor <= ${boundary}
              ORDER BY cursor ASC
              LIMIT ${clampedLimit + 1}
            )
            ORDER BY cursor ASC
            LIMIT ${clampedLimit + 1}
          `.pipe(Effect.flatMap(decodeSyncEventRows));

    const hasMore = eventRows.length > clampedLimit;
    const page = hasMore ? eventRows.slice(0, clampedLimit) : eventRows;
    const latestTagByTrack = new Map<string, string>();
    let cursor = safeFrom;

    for (const row of page) {
      cursor = row.cursor;
      latestTagByTrack.set(row.entity_id, row.event_tag);
    }

    const upsertedIds: Array<string> = [];
    const removedTrackIds: Array<TrackId> = [];
    for (const [entityId, tag] of latestTagByTrack.entries()) {
      if (tag === "TrackRemoved") {
        removedTrackIds.push(entityId as TrackId);
      } else {
        upsertedIds.push(entityId);
      }
    }

    const upsertedTracks: Array<Track> =
      upsertedIds.length === 0
        ? []
        : yield* Effect.gen(function* () {
            const placeholders = upsertedIds.map(() => "?").join(", ");
            const rows = yield* reader
              .unsafe(
                `SELECT ${TRACK_COLUMNS} FROM tracks WHERE id IN (${placeholders})`,
                upsertedIds,
              )
              .pipe(Effect.flatMap(decodeTrackRows));
            const tracks = rows.map(rowToTrack);
            const byId = new Map<string, Track>(tracks.map((track) => [track.id, track]));
            return upsertedIds.flatMap((id) => {
              const track = byId.get(id);
              return track !== undefined ? [track] : [];
            });
          });

    return {
      fromCursor: safeFrom as SyncCursor,
      cursor: cursor as SyncCursor,
      hasMore,
      upsertedTracks,
      removedTrackIds,
      serverMaxCursor,
    } satisfies SyncDeltaResponse;
  }, storeError("LibraryStore.syncDelta"));

  const listArtists = Effect.fn("LibraryStore.listArtists")(function* () {
    const rows = yield* reader`
        SELECT
          artist AS name,
          album_count,
          track_count,
          cover_hash
        FROM artist_summary
        ORDER BY artist ASC
      `.pipe(Effect.flatMap(decodeArtistRows));
    return rows.map((row) => ({
      name: row.name,
      albumCount: row.album_count,
      trackCount: row.track_count,
      coverHash: row.cover_hash ?? undefined,
    }));
  }, storeError("LibraryStore.listArtists"));

  const findExistingArtists = Effect.fn("LibraryStore.findExistingArtists")(function* (
    names: ReadonlyArray<string>,
  ) {
    const normalized = Array.from(
      new Set(names.map((name) => name.trim().toLowerCase()).filter((name) => name.length > 0)),
    );
    const existing = new Set<string>();
    if (normalized.length === 0) return existing;
    for (const chunk of chunked(normalized, ID_QUERY_CHUNK)) {
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = yield* reader
        .unsafe(
          `SELECT DISTINCT LOWER(artist) AS lower_name FROM artist_summary WHERE LOWER(artist) IN (${placeholders})`,
          chunk,
        )
        .pipe(Effect.flatMap(decodeLowerArtistNameRows));
      for (const row of rows) {
        existing.add(row.lower_name);
      }
    }
    return existing;
  }, storeError("LibraryStore.findExistingArtists"));

  const listAlbums = Effect.fn("LibraryStore.listAlbums")(function* (
    artist?: string,
    limit = 100,
    offset = 0,
  ) {
    const clampedLimit = clampLimit(limit, 500);
    const safeOffset = clampOffset(offset);
    const rows =
      artist !== undefined && artist.length > 0
        ? yield* reader`
              SELECT name, artist, track_count, duration_ms, cover_hash
              FROM (
                SELECT
                  a.album AS name,
                  a.artist,
                  a.track_count,
                  a.duration_ms,
                  a.cover_hash
                FROM album_summary a
                WHERE a.artist = ${artist}
                UNION
                SELECT
                  a.album AS name,
                  a.artist,
                  a.track_count,
                  a.duration_ms,
                  a.cover_hash
                FROM track_artists ta
                INNER JOIN tracks t ON t.id = ta.track_id
                INNER JOIN album_summary a
                  ON a.artist = t.artist AND a.album = t.album
                WHERE ta.artist = ${artist}
              )
              ORDER BY name ASC
              LIMIT ${clampedLimit}
              OFFSET ${safeOffset}
            `.pipe(Effect.flatMap(decodeAlbumRows))
        : yield* reader`
              SELECT
                album AS name,
                artist,
                track_count,
                duration_ms,
                cover_hash
              FROM album_summary
              ORDER BY album ASC, artist ASC
              LIMIT ${clampedLimit}
              OFFSET ${safeOffset}
            `.pipe(Effect.flatMap(decodeAlbumRows));
    return rows.map((row) => ({
      name: row.name,
      artist: row.artist,
      trackCount: row.track_count,
      durationMs: row.duration_ms,
      coverHash: row.cover_hash ?? undefined,
    }));
  }, storeError("LibraryStore.listAlbums"));

  const findTrackByTitleArtist = Effect.fn("LibraryStore.findTrackByTitleArtist")(function* (
    title: string,
    artist: string,
  ) {
    const rows = yield* reader
      .unsafe(
        `SELECT ${TRACK_COLUMNS} FROM tracks WHERE LOWER(title) = LOWER(?) AND LOWER(artist) = LOWER(?) LIMIT 1`,
        [title, artist],
      )
      .pipe(Effect.flatMap(decodeTrackRows));
    const row = rows[0];
    if (row === undefined) return Option.none();
    return Option.some(rowToTrack(row));
  }, storeError("LibraryStore.findTrackByTitleArtist"));

  const listTracksByAlbum = Effect.fn("LibraryStore.listTracksByAlbum")(function* (
    album: string,
    artist?: string,
  ) {
    const rows =
      artist !== undefined && artist.length > 0
        ? yield* reader
            .unsafe(
              `SELECT ${TRACK_COLUMNS} FROM tracks WHERE album = ? AND artist = ? ORDER BY disc_number ASC, track_number ASC, title ASC`,
              [album, artist],
            )
            .pipe(Effect.flatMap(decodeTrackRows))
        : yield* reader
            .unsafe(
              `SELECT ${TRACK_COLUMNS} FROM tracks WHERE album = ? ORDER BY disc_number ASC, track_number ASC, title ASC`,
              [album],
            )
            .pipe(Effect.flatMap(decodeTrackRows));
    return rows.map(rowToTrack);
  }, storeError("LibraryStore.listTracksByAlbum"));

  const listTracksByArtist = Effect.fn("LibraryStore.listTracksByArtist")(function* (
    artist: string,
  ) {
    const target = artist.trim().toLowerCase();
    if (target.length === 0) return [];
    const rows = yield* reader
      .unsafe(
        `SELECT ${TRACK_COLUMNS} FROM (
           SELECT id AS matched_id FROM tracks WHERE LOWER(artist) = ?
           UNION
           SELECT track_id AS matched_id FROM track_artists WHERE LOWER(artist) = ?
         ) matched
         CROSS JOIN tracks ON tracks.id = matched.matched_id
         ORDER BY album ASC, disc_number ASC, track_number ASC, title ASC`,
        [target, target],
      )
      .pipe(Effect.flatMap(decodeTrackRows));
    return rows.map(rowToTrack);
  }, storeError("LibraryStore.listTracksByArtist"));

  const getArtistMetadataCache = Effect.fn("LibraryStore.getArtistMetadataCache")(function* (
    cacheKey: string,
  ) {
    const rows = yield* reader`
      SELECT cache_key, payload_json, fetched_at_ms, expires_at_ms
      FROM artist_metadata_cache
      WHERE cache_key = ${cacheKey}
      LIMIT 1
    `.pipe(Effect.flatMap(decodeMetadataCacheRows));
    const row = rows[0];
    if (row === undefined) return Option.none();
    return Option.some({
      cacheKey: row.cache_key,
      payloadJson: row.payload_json,
      fetchedAtMs: row.fetched_at_ms,
      expiresAtMs: row.expires_at_ms,
    });
  }, storeError("LibraryStore.getArtistMetadataCache"));

  const setArtistMetadataCache = Effect.fn("LibraryStore.setArtistMetadataCache")(function* (
    entry: MetadataCacheEntry,
  ) {
    yield* writer`
      INSERT INTO artist_metadata_cache (cache_key, payload_json, fetched_at_ms, expires_at_ms)
      VALUES (${entry.cacheKey}, ${entry.payloadJson}, ${entry.fetchedAtMs}, ${entry.expiresAtMs})
      ON CONFLICT(cache_key) DO UPDATE SET
        payload_json = excluded.payload_json,
        fetched_at_ms = excluded.fetched_at_ms,
        expires_at_ms = excluded.expires_at_ms
    `;
  }, storeError("LibraryStore.setArtistMetadataCache"));

  const getAlbumMetadataCache = Effect.fn("LibraryStore.getAlbumMetadataCache")(function* (
    cacheKey: string,
  ) {
    const rows = yield* reader`
      SELECT cache_key, payload_json, fetched_at_ms, expires_at_ms
      FROM album_metadata_cache
      WHERE cache_key = ${cacheKey}
      LIMIT 1
    `.pipe(Effect.flatMap(decodeMetadataCacheRows));
    const row = rows[0];
    if (row === undefined) return Option.none();
    return Option.some({
      cacheKey: row.cache_key,
      payloadJson: row.payload_json,
      fetchedAtMs: row.fetched_at_ms,
      expiresAtMs: row.expires_at_ms,
    });
  }, storeError("LibraryStore.getAlbumMetadataCache"));

  const setAlbumMetadataCache = Effect.fn("LibraryStore.setAlbumMetadataCache")(function* (
    entry: MetadataCacheEntry,
  ) {
    yield* writer`
      INSERT INTO album_metadata_cache (cache_key, payload_json, fetched_at_ms, expires_at_ms)
      VALUES (${entry.cacheKey}, ${entry.payloadJson}, ${entry.fetchedAtMs}, ${entry.expiresAtMs})
      ON CONFLICT(cache_key) DO UPDATE SET
        payload_json = excluded.payload_json,
        fetched_at_ms = excluded.fetched_at_ms,
        expires_at_ms = excluded.expires_at_ms
    `;
  }, storeError("LibraryStore.setAlbumMetadataCache"));

  const upsertUser = Effect.fn("LibraryStore.upsertUser")(function* (input: UpsertUserInput) {
    const now = yield* Clock.currentTimeMillis;
    const id = UserId.make(`usr_${input.username.toLowerCase()}`);
    yield* writer`
        INSERT INTO users (id, username, display_name, role, subsonic_password, created_at_ms)
        VALUES (${id}, ${input.username}, ${input.displayName}, ${input.role}, ${input.subsonicPassword ?? null}, ${now})
        ON CONFLICT(username) DO UPDATE SET
          display_name = excluded.display_name,
          role = excluded.role,
          subsonic_password = COALESCE(excluded.subsonic_password, users.subsonic_password)
      `;
    const rows = yield* writer`
        SELECT id, username, display_name, role, subsonic_password
        FROM users
        WHERE username = ${input.username}
        LIMIT 1
      `.pipe(Effect.flatMap(decodeUserRows));
    const row = rows[0];
    if (row === undefined) {
      throw new Error("Upserted user row is missing");
    }
    userMutationEpoch += 1;
    return {
      id: UserId.make(row.id),
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      subsonicPassword: row.subsonic_password ?? undefined,
    };
  }, storeError("LibraryStore.upsertUser"));

  const getUserByUsername = Effect.fn("LibraryStore.getUserByUsername")(function* (
    username: string,
  ) {
    const rows = yield* reader`
        SELECT id, username, display_name, role, subsonic_password
        FROM users
        WHERE username = ${username}
        LIMIT 1
      `.pipe(Effect.flatMap(decodeUserRows));
    const row = rows[0];
    if (row === undefined) return Option.none();
    return Option.some({
      id: UserId.make(row.id),
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      subsonicPassword: row.subsonic_password ?? undefined,
    });
  }, storeError("LibraryStore.getUserByUsername"));

  const defaultQueueState = (userId: UserId): PlaybackQueueState =>
    PlaybackQueueState.make({
      userId,
      trackIds: [],
      currentIndex: -1,
      positionMs: 0,
      isPlaying: false,
      revision: 0,
      membershipRevision: 0,
      updatedAtMs: 0,
    });

  const toQueueStatePatch = (queue: PlaybackQueueState): PlaybackQueueStatePatch =>
    PlaybackQueueStatePatch.make({
      userId: queue.userId,
      currentIndex: queue.currentIndex,
      positionMs: queue.positionMs,
      isPlaying: queue.isPlaying,
      revision: queue.revision,
      membershipRevision: queue.membershipRevision ?? queue.revision,
      updatedAtMs: queue.updatedAtMs,
    });

  const queueRowToState = Effect.fnUntraced(function* (row: typeof QueueRow.Type) {
    const trackIds = yield* decodeTrackIdsJson(row.track_ids_json);
    return PlaybackQueueState.make({
      userId: UserId.make(row.user_id),
      trackIds,
      currentIndex: row.current_index,
      positionMs: row.position_ms,
      isPlaying: row.is_playing === 1,
      revision: row.revision,
      membershipRevision: row.membership_revision,
      updatedAtMs: row.updated_at_ms,
    });
  });

  const replaceQueueTx = Effect.fnUntraced(function* (
    userId: UserId,
    input: UpdatePlaybackQueueInput,
    now: number,
  ) {
    const encodedIds = yield* encodeTrackIdsJson(input.trackIds);
    const [saved] = yield* writer`
      INSERT INTO playback_queues (
        user_id, track_ids_json, current_index, position_ms, is_playing, revision, membership_revision, updated_at_ms
      ) VALUES (
        ${userId}, ${encodedIds}, ${input.currentIndex}, ${input.positionMs},
        ${input.isPlaying ? 1 : 0}, 1, 1, ${now}
      )
      ON CONFLICT(user_id) DO UPDATE SET
        track_ids_json = excluded.track_ids_json,
        current_index = excluded.current_index,
        position_ms = excluded.position_ms,
        is_playing = excluded.is_playing,
        revision = playback_queues.revision + 1,
        membership_revision = CASE
          WHEN playback_queues.track_ids_json = excluded.track_ids_json THEN playback_queues.membership_revision
          ELSE playback_queues.revision + 1
        END,
        updated_at_ms = excluded.updated_at_ms
      RETURNING revision, membership_revision
    `.pipe(Effect.flatMap(decodeSavedQueueRevision));
    const nextQueue = PlaybackQueueState.make({
      userId,
      trackIds: input.trackIds,
      currentIndex: input.currentIndex,
      positionMs: input.positionMs,
      isPlaying: input.isPlaying,
      revision: saved.revision,
      membershipRevision: saved.membership_revision,
      updatedAtMs: now,
    });
    const payload = yield* encodeQueueJson(nextQueue);
    yield* writer`
      DELETE FROM sync_events
      WHERE user_id = ${userId}
        AND event_tag IN ('QueueChanged', 'QueueStateChanged')
    `;
    const cursorRows = yield* writer`
      INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
      VALUES ('QueueChanged', ${userId}, ${userId}, ${payload}, ${now})
      RETURNING cursor
    `.pipe(Effect.flatMap(decodeCursorRows));
    return {
      queue: nextQueue,
      cursor: SyncCursor.make(cursorRows[0]?.cursor ?? 0),
    };
  });

  const updatePlaybackStateTx = Effect.fnUntraced(function* (
    userId: UserId,
    input: UpdatePlaybackStateInput,
    now: number,
  ) {
    const stateRow = yield* readQueueStateRow(writer, userId);
    if (
      stateRow === undefined ||
      (stateRow.membership_revision !== input.baseRevision &&
        stateRow.revision !== input.baseRevision)
    ) {
      const fullRow = stateRow !== undefined ? yield* readQueueRow(writer, userId) : undefined;
      const existingOrDefault =
        fullRow !== undefined ? yield* queueRowToState(fullRow) : defaultQueueState(userId);
      const maxCursor = yield* readMaxSyncCursor(writer, userId);
      return {
        applied: false,
        queue: existingOrDefault,
        statePatch: toQueueStatePatch(existingOrDefault),
        cursor: SyncCursor.make(maxCursor),
      } satisfies UpdatePlaybackStateResult;
    }

    const fullRow = yield* readQueueRow(writer, userId);
    const existingCount =
      fullRow !== undefined ? (yield* decodeTrackIdsJson(fullRow.track_ids_json)).length : 0;
    const boundedIndex =
      existingCount === 0
        ? -1
        : input.currentIndex >= 0 && input.currentIndex < existingCount
          ? input.currentIndex
          : stateRow.current_index >= 0 && stateRow.current_index < existingCount
            ? stateRow.current_index
            : 0;
    const nextRevision = stateRow.revision + 1;
    yield* writer`
      UPDATE playback_queues
      SET
        current_index = ${boundedIndex},
        position_ms = ${input.positionMs},
        is_playing = ${input.isPlaying ? 1 : 0},
        revision = ${nextRevision},
        updated_at_ms = ${now}
      WHERE user_id = ${userId}
    `;
    const statePatch = PlaybackQueueStatePatch.make({
      userId: UserId.make(stateRow.user_id),
      currentIndex: boundedIndex,
      positionMs: input.positionMs,
      isPlaying: input.isPlaying,
      revision: nextRevision,
      membershipRevision: stateRow.membership_revision,
      updatedAtMs: now,
    });
    const payload = yield* encodeQueueStatePatchJson(statePatch);
    yield* writer`
      DELETE FROM sync_events
      WHERE user_id = ${userId}
        AND event_tag = 'QueueStateChanged'
    `;
    const cursorRows = yield* writer`
      INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
      VALUES ('QueueStateChanged', ${userId}, ${userId}, ${payload}, ${now})
      RETURNING cursor
    `.pipe(Effect.flatMap(decodeCursorRows));
    return {
      applied: true,
      statePatch,
      cursor: SyncCursor.make(cursorRows[0]?.cursor ?? 0),
    } satisfies UpdatePlaybackStateResult;
  });

  const getQueue = Effect.fn("LibraryStore.getQueue")(function* (userId: UserId) {
    const row = yield* readQueueRow(reader, userId);
    if (row === undefined) {
      return defaultQueueState(userId);
    }
    return yield* queueRowToState(row);
  }, storeError("LibraryStore.getQueue"));

  const saveQueue = Effect.fn("LibraryStore.saveQueue")(function* (
    userId: UserId,
    input: UpdatePlaybackQueueInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const saved = yield* writer.withTransaction(replaceQueueTx(userId, input, now));
    queueGeneration += 1;
    return saved.queue;
  }, storeError("LibraryStore.saveQueue"));

  const updatePlaybackState = Effect.fn("LibraryStore.updatePlaybackState")(function* (
    userId: UserId,
    input: UpdatePlaybackStateInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const result = yield* writer.withTransaction(updatePlaybackStateTx(userId, input, now));
    if (result.applied) {
      queueGeneration += 1;
    }
    return result;
  }, storeError("LibraryStore.updatePlaybackState"));

  const songCatalog = Effect.fn("LibraryStore.songCatalog")(function* (
    sql: SqlClient.SqlClient,
    cacheable = sql === reader,
  ) {
    if (
      cacheable &&
      cachedSongCatalog !== undefined &&
      cachedSongCatalogGen === catalogCountsGeneration
    ) {
      return cachedSongCatalog;
    }
    const generationBefore = catalogCountsGeneration;
    const rows = yield* sql<{
      id: string;
      artist: string;
      title: string;
    }>`SELECT id, artist, title FROM tracks ORDER BY id`;
    const catalog = new Map<string, TrackId>();
    for (const row of rows) {
      const key = ShazamImport.songKey(row.artist, row.title);
      if (!catalog.has(key)) catalog.set(key, TrackId.make(row.id));
    }
    if (cacheable && catalogCountsGeneration === generationBefore) {
      cachedSongCatalog = catalog;
      cachedSongCatalogGen = generationBefore;
    }
    return catalog;
  });

  const matchSong = Effect.fn("LibraryStore.matchSong")(function* (artist: string, title: string) {
    const fastRows = yield* reader
      .unsafe(
        `SELECT ${TRACK_COLUMNS}
         FROM tracks
         WHERE LOWER(title) = LOWER(?) AND LOWER(artist) = LOWER(?)
         ORDER BY id ASC
         LIMIT 1`,
        [title, artist],
      )
      .pipe(Effect.flatMap(decodeTrackRows));
    const fastRow = fastRows[0];
    if (fastRow !== undefined) {
      return Option.some(rowToTrack(fastRow));
    }
    const catalog = yield* songCatalog(reader);
    const id = catalog.get(ShazamImport.songKey(artist, title));
    return id ? yield* getTrack(id) : Option.none<Track>();
  }, storeError("LibraryStore.matchSong"));

  const SHAZAM_INSERT_CHUNK_SIZE = 100;

  const importShazam = Effect.fn("LibraryStore.importShazam")(function* (
    userId: UserId,
    data: ReturnType<typeof ShazamImport.parseShazam>,
    commit: boolean,
  ) {
    const sql = commit ? writer : reader;
    const run = Effect.gen(function* () {
      const catalog = yield* songCatalog(sql, !commit);
      const rows = yield* sql<{
        id: string;
      }>`SELECT id FROM music_memories WHERE user_id = ${userId}`;
      const known = new Set(rows.map((row) => row.id));
      const now = yield* Clock.currentTimeMillis;
      let existing = 0;
      let imported = 0;
      let matched = 0;
      let withLocation = 0;
      const toInsert: Array<{
        readonly id: MemoryId;
        readonly user_id: UserId;
        readonly track_id: TrackId | null;
        readonly recognized_title: string;
        readonly recognized_artist: string;
        readonly heard_at_ms: number;
        readonly place_label: string | null;
        readonly source: "listen";
      }> = [];
      for (const listen of data.listens) {
        const id = ShazamImport.memoryId(userId, listen);
        const trackId = catalog.get(listen.key);
        if (trackId) matched++;
        if (listen.placeLabel) withLocation++;
        if (known.has(id)) {
          existing++;
          continue;
        }
        if (!commit) continue;
        toInsert.push({
          id,
          user_id: userId,
          track_id: trackId ?? null,
          recognized_title: listen.title,
          recognized_artist: listen.artist,
          heard_at_ms: listen.heardAtMs,
          place_label: listen.placeLabel ?? null,
          source: "listen",
        });
      }
      if (commit && toInsert.length > 0) {
        for (let i = 0; i < toInsert.length; i += SHAZAM_INSERT_CHUNK_SIZE) {
          const memoryBatch = toInsert.slice(i, i + SHAZAM_INSERT_CHUNK_SIZE);
          if (!Arr.isArrayNonEmpty(memoryBatch)) continue;
          const insertedRows = yield* writer<{ readonly id: string }>`
            INSERT INTO music_memories ${writer.insert(memoryBatch)}
            ON CONFLICT(id) DO NOTHING
            RETURNING id
          `;
          existing += memoryBatch.length - insertedRows.length;
          if (insertedRows.length === 0) continue;
          imported += insertedRows.length;
          const syncBatch = insertedRows.map((row) => ({
            event_tag: "MemoryRecorded",
            entity_id: row.id,
            user_id: userId,
            created_at_ms: now,
          }));
          if (!Arr.isArrayNonEmpty(syncBatch)) continue;
          yield* writer`INSERT INTO sync_events ${writer.insert(syncBatch)}`;
        }
      }
      return {
        rows: data.rows,
        invalid: data.invalid,
        duplicates: data.duplicates,
        matched,
        withLocation,
        existing,
        pending: data.listens.length - existing - imported,
        imported,
      };
    });
    const report = yield* commit ? writer.withTransaction(run) : run;
    if (report.imported) invalidateMemoryCount();
    return report;
  }, storeError("LibraryStore.importShazam"));

  const recordMemory = Effect.fn("LibraryStore.recordMemory")(function* (memory: MusicMemory) {
    const now = yield* Clock.currentTimeMillis;
    const cursor = yield* writer.withTransaction(
      Effect.gen(function* () {
        yield* writer`
            INSERT INTO music_memories (
              id, user_id, track_id, recognized_title, recognized_artist,
              heard_at_ms, place_label, note, source
            ) VALUES (
              ${memory.id}, ${memory.userId}, ${memory.trackId ?? null},
              ${memory.recognizedTitle}, ${memory.recognizedArtist},
              ${memory.heardAtMs}, ${memory.placeLabel ?? null},
              ${memory.note ?? null}, ${memory.source}
            )
            ON CONFLICT(id) DO UPDATE SET
              track_id = excluded.track_id,
              recognized_title = excluded.recognized_title,
              recognized_artist = excluded.recognized_artist,
              heard_at_ms = excluded.heard_at_ms,
              place_label = excluded.place_label,
              note = excluded.note,
              source = excluded.source
          `;
        const cursorRows = yield* writer`
            INSERT INTO sync_events (event_tag, entity_id, user_id, created_at_ms)
            VALUES ('MemoryRecorded', ${memory.id}, ${memory.userId}, ${now})
            RETURNING cursor
          `.pipe(Effect.flatMap(decodeCursorRows));
        return SyncCursor.make(cursorRows[0]?.cursor ?? 0);
      }),
    );
    invalidateMemoryCount();
    return cursor;
  }, storeError("LibraryStore.recordMemory"));

  const listMemories = Effect.fn("LibraryStore.listMemories")(function* (userId: string) {
    const rows = yield* reader`
        SELECT
          id, user_id, track_id, recognized_title, recognized_artist,
          heard_at_ms, place_label, note, source
        FROM music_memories
        WHERE user_id = ${userId}
        ORDER BY heard_at_ms DESC
      `.pipe(Effect.flatMap(decodeMemoryRows));
    return rows.map(rowToMusicMemory);
  }, storeError("LibraryStore.listMemories"));

  const findRecentListenMemory = Effect.fn("LibraryStore.findRecentListenMemory")(function* (
    userId: string,
    title: string,
    artist: string,
    sinceMs: number,
    untilMs = Number.MAX_SAFE_INTEGER,
  ) {
    const rows = yield* reader`
        SELECT
          id, user_id, track_id, recognized_title, recognized_artist,
          heard_at_ms, place_label, note, source
        FROM music_memories
        WHERE user_id = ${userId}
          AND heard_at_ms >= ${sinceMs}
          AND heard_at_ms <= ${untilMs}
          AND source = 'listen'
        ORDER BY heard_at_ms DESC
      `.pipe(Effect.flatMap(decodeMemoryRows));
    const targetTitle = title.toLowerCase();
    const targetArtist = artist.toLowerCase();
    for (const row of rows) {
      if (
        row.recognized_title.toLowerCase() !== targetTitle ||
        row.recognized_artist.toLowerCase() !== targetArtist
      ) {
        continue;
      }
      return Option.some(rowToMusicMemory(row));
    }
    return Option.none<MusicMemory>();
  }, storeError("LibraryStore.findRecentListenMemory"));

  const deleteMemory = Effect.fn("LibraryStore.deleteMemory")(function* (
    userId: string,
    memoryId: MemoryId,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const deleted = yield* writer.withTransaction(
      Effect.gen(function* () {
        const existing = yield* writer<{ readonly id: string }>`
          SELECT id FROM music_memories WHERE id = ${memoryId} AND user_id = ${userId} LIMIT 1
        `;
        if (existing.length === 0) return false;
        yield* writer`
          DELETE FROM music_memories WHERE id = ${memoryId} AND user_id = ${userId}
        `;
        yield* writer`
          DELETE FROM sync_events
          WHERE entity_id = ${memoryId} AND (user_id = ${userId} OR user_id IS NULL)
            AND event_tag IN ('MemoryRecorded', 'MemoryDeleted')
        `;
        yield* writer`
          INSERT INTO sync_events (event_tag, entity_id, user_id, created_at_ms)
          VALUES ('MemoryDeleted', ${memoryId}, ${userId}, ${now})
        `;
        return true;
      }),
    );
    if (!deleted) return false;
    invalidateMemoryCount();
    return true;
  }, storeError("LibraryStore.deleteMemory"));

  // The metadata key and sync snapshot are both scoped to the authenticated user.
  const readPlaylists = Effect.fn("LibraryStore.readPlaylists")(function* (
    sql: SqlClient.SqlClient,
    userId: UserId,
  ) {
    const [row] = yield* sql<{
      value: string;
    }>`SELECT value FROM server_meta WHERE key = ${"playlists:" + userId}`;
    return row ? yield* decodePlaylists(row.value) : [];
  });

  const listPlaylists = Effect.fn("LibraryStore.listPlaylists")(function* (userId: UserId) {
    return yield* readPlaylists(reader, userId);
  }, storeError("LibraryStore.listPlaylists"));

  const importYoutubeMusic = Effect.fn("LibraryStore.importYoutubeMusic")(function* (
    userId: UserId,
    data: YoutubeMusicExport,
    options?: YoutubeMusicCommit,
    importOptions?: { readonly acquisitionAvailable?: boolean },
  ) {
    const now = yield* Clock.currentTimeMillis;
    const acquisitionAvailable = importOptions?.acquisitionAvailable ?? false;
    let libraryCursor: SyncCursor | undefined;
    const createdTracks: Track[] = [];
    const sql = options ? writer : reader;
    const run = Effect.gen(function* () {
      const catalog: Array<YoutubeMusicImport.CatalogRow> = [
        ...(yield* sql<YoutubeMusicImport.CatalogRow>`
          SELECT id, title, artist, album, duration_ms, file_path, codec FROM tracks ORDER BY id
        `),
      ];
      let matcher: YoutubeMusicImport.YoutubeMusicMatcher | undefined;
      if (options?.queueMissingForAcquisition && acquisitionAvailable) {
        matcher = YoutubeMusicImport.createMatcher(catalog);
        const missingSpecs = YoutubeMusicImport.collectMissingTracksToCreate(
          data,
          catalog,
          options,
          matcher,
        );
        if (missingSpecs.length > 0) {
          const batchItems: BatchTrackUpsertItem[] = [];
          const createdCatalogRows: YoutubeMusicImport.CatalogRow[] = [];
          for (const spec of missingSpecs) {
            const track = Track.make({
              id: spec.trackId,
              title: spec.title,
              artist: spec.artist,
              artists: [...spec.artists],
              album: spec.album,
              durationMs: spec.durationMs,
              sizeBytes: 0,
              bitrateKbps: 160,
              codec: "opus",
              hasLyrics: true,
              updatedAtMs: now,
            });
            createdTracks.push(track);
            batchItems.push({
              input: {
                track,
                filePath: `youtube://${spec.videoId}`,
                mtimeMs: now,
              },
            });
            createdCatalogRows.push({
              id: spec.trackId,
              title: spec.title,
              artist: spec.artist,
              album: spec.album,
              duration_ms: spec.durationMs,
              file_path: `youtube://${spec.videoId}`,
              codec: "opus",
            });
          }
          libraryCursor = yield* upsertTrackBatch(batchItems);
          matcher.add(createdCatalogRows);
          catalog.push(...createdCatalogRows);
        }
      }
      const existing = yield* readPlaylists(sql, userId);
      const { report, favorites, playlists, plays } = YoutubeMusicImport.planImport(
        data,
        catalog,
        existing,
        options,
        {
          acquisitionAvailable,
          ...(createdTracks.length > 0 ? { createdTracks: createdTracks.length } : {}),
        },
        matcher,
      );
      if (!options) return { report };
      let snapshot;
      if (favorites.size) {
        const rows = yield* writer<{ track_id: string; created_at_ms: number }>`
          SELECT track_id, created_at_ms FROM favorite_tracks WHERE user_id = ${userId}
        `;
        const current = new Map(rows.map((row) => [row.track_id, row.created_at_ms]));
        // Preserve native favorites added after this export's activity window.
        let maxPlayAtMs = -Infinity;
        for (const play of data.playHistory ?? []) {
          if (play.playedAtMs > maxPlayAtMs) maxPlayAtMs = play.playedAtMs;
        }
        let maxFavoriteTs = -Infinity;
        for (const ts of favorites.values()) {
          if (ts > maxFavoriteTs) maxFavoriteTs = ts;
        }
        const exportedAtMs = Date.parse(data.exportedAt);
        const activityCeilingMs =
          Number.isFinite(maxPlayAtMs) && Number.isFinite(exportedAtMs)
            ? Math.min(exportedAtMs, maxPlayAtMs)
            : exportedAtMs;
        const importCeilingMs = Math.max(
          Number.isFinite(maxFavoriteTs) ? maxFavoriteTs : -Infinity,
          Number.isFinite(activityCeilingMs) ? activityCeilingMs : -Infinity,
        );
        if (Number.isFinite(importCeilingMs)) {
          for (const [id] of favorites) {
            const existingTime = current.get(id);
            if (existingTime !== undefined && existingTime > importCeilingMs) {
              favorites.delete(id);
            }
          }
        }
        // Undated CSV rows use the upload time as their base. A retry must not redate them.
        const isTakeoutPayload =
          !("source" in options.payload) || options.payload.source === "ytmusic-takeout-bundle";
        const undated =
          isTakeoutPayload && data.likedTracks.every((t) => t.addedAtMs === undefined);
        let previous = Infinity;
        const unchanged =
          favorites.size === 0 ||
          [...favorites].every(([id, timestamp]) => {
            const existingTime = current.get(id);
            if (existingTime === undefined || existingTime >= previous) return false;
            previous = existingTime;
            return undated || existingTime === timestamp;
          });
        if (unchanged) favorites.clear();
      }
      if (favorites.size) {
        const entries = Array.from(favorites, ([track_id, created_at_ms]) => ({
          user_id: userId,
          track_id,
          created_at_ms,
        }));
        for (let i = 0; i < entries.length; i += 250) {
          const batch = entries.slice(i, i + 250);
          if (!Arr.isArrayNonEmpty(batch)) continue;
          yield* writer`
            INSERT INTO favorite_tracks ${writer.insert(batch)}
            ON CONFLICT(user_id, track_id) DO UPDATE SET created_at_ms = excluded.created_at_ms
          `;
        }
        const rows = yield* readFavoriteRows(userId);
        const trackIds = rows.map((row) => TrackId.make(row.track_id));
        snapshot = {
          trackIds,
          favoritedAtMs: Object.fromEntries(rows.map((row) => [row.track_id, row.created_at_ms])),
        };
        yield* writeFavoritesChangedEvent(userId, trackIds, now);
      }
      let insertedPlays = 0;
      if (plays.length > 0) {
        let minPlayedAtMs = Infinity;
        let maxPlayedAtMs = -Infinity;
        for (const play of plays) {
          if (play.playedAtMs < minPlayedAtMs) minPlayedAtMs = play.playedAtMs;
          if (play.playedAtMs > maxPlayedAtMs) maxPlayedAtMs = play.playedAtMs;
        }
        const existingRows = yield* writer<{
          played_at_ms: number;
          track_id: string | null;
          title: string;
        }>`
          SELECT played_at_ms, track_id, title
          FROM play_events
          WHERE user_id = ${userId}
            AND played_at_ms >= ${minPlayedAtMs}
            AND played_at_ms <= ${maxPlayedAtMs}
        `;
        const existingKeys = new Set<string>();
        for (const row of existingRows) {
          existingKeys.add(`${row.played_at_ms}\0${row.title.toLowerCase()}`);
          if (row.track_id !== null) {
            existingKeys.add(`${row.played_at_ms}\0id:${row.track_id}`);
          }
        }
        const newPlays: Array<{
          readonly user_id: UserId;
          readonly track_id: TrackId | null;
          readonly title: string;
          readonly artist: string;
          readonly album: string;
          readonly duration_ms: number;
          readonly played_at_ms: number;
          readonly position_ms: number;
          readonly source: PlayEventSource;
        }> = [];
        const matchedRollup = new Map<TrackId, { count: number; maxPlayedAtMs: number }>();
        for (const play of plays) {
          const titleKey = `${play.playedAtMs}\0${play.title.toLowerCase()}`;
          const idKey = play.trackId ? `${play.playedAtMs}\0id:${play.trackId}` : null;
          if (existingKeys.has(titleKey) || (idKey && existingKeys.has(idKey))) continue;
          existingKeys.add(titleKey);
          if (idKey) existingKeys.add(idKey);
          newPlays.push({
            user_id: userId,
            track_id: play.trackId,
            title: play.title,
            artist: play.artist,
            album: play.album,
            duration_ms: play.durationMs,
            played_at_ms: play.playedAtMs,
            position_ms: 0,
            source: "ytmusic_takeout",
          });
          if (play.trackId) {
            const agg = matchedRollup.get(play.trackId);
            if (agg) {
              agg.count += 1;
              if (play.playedAtMs > agg.maxPlayedAtMs) agg.maxPlayedAtMs = play.playedAtMs;
            } else {
              matchedRollup.set(play.trackId, { count: 1, maxPlayedAtMs: play.playedAtMs });
            }
          }
        }
        insertedPlays = newPlays.length;
        for (let i = 0; i < newPlays.length; i += 400) {
          const batch = newPlays.slice(i, i + 400);
          if (!Arr.isArrayNonEmpty(batch)) continue;
          yield* writer`INSERT INTO play_events ${writer.insert(batch)}`;
        }
        const historyRows = Array.from(matchedRollup, ([track_id, agg]) => ({
          user_id: userId,
          track_id,
          last_played_at_ms: agg.maxPlayedAtMs,
          last_position_ms: 0,
          play_count: agg.count,
        }));
        for (let i = 0; i < historyRows.length; i += 250) {
          const batch = historyRows.slice(i, i + 250);
          if (!Arr.isArrayNonEmpty(batch)) continue;
          yield* writer`
            INSERT INTO listening_history ${writer.insert(batch)}
            ON CONFLICT(user_id, track_id) DO UPDATE SET
              last_played_at_ms = CASE
                WHEN excluded.last_played_at_ms >= listening_history.last_played_at_ms
                  THEN excluded.last_played_at_ms
                ELSE listening_history.last_played_at_ms
              END,
              play_count = listening_history.play_count + excluded.play_count
          `;
        }
      }
      const payload = yield* encodePlaylists(playlists);
      const changed = payload !== (yield* encodePlaylists(existing));
      if (changed) {
        yield* writer`INSERT INTO server_meta (key, value) VALUES (${"playlists:" + userId}, ${payload})
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
        yield* writer`DELETE FROM sync_events WHERE user_id = ${userId} AND event_tag = 'PlaylistsChanged'`;
        yield* writer`INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
          VALUES ('PlaylistsChanged', ${userId}, ${userId}, ${payload}, ${now})`;
      }
      const finalReport: YoutubeMusicReport = report.playHistory
        ? { ...report, playHistory: { ...report.playHistory, inserted: insertedPlays } }
        : report;
      return {
        report: finalReport,
        ...(snapshot && { favorites: snapshot }),
        ...(changed && { playlists }),
        ...(libraryCursor !== undefined && { libraryCursor }),
        ...(createdTracks.length > 0 && { createdTracks }),
      };
    });
    if (!options) return yield* run;
    const result = yield* writer.withTransaction(run);
    if (result.createdTracks !== undefined && result.createdTracks.length > 0) {
      invalidateCatalogCounts();
    } else {
      if ((result.report.playHistory?.inserted ?? 0) > 0) {
        invalidatePlayStats();
      }
      if (result.favorites !== undefined) {
        invalidateTasteProfiles();
      }
    }
    if (result.favorites !== undefined) {
      favoritesGeneration += 1;
    }
    return result;
  }, storeError("LibraryStore.importYoutubeMusic"));

  const listFavorites = Effect.fn("LibraryStore.listFavorites")(function* (userId: UserId) {
    const rows = yield* reader<{ readonly track_id: string }>`
      SELECT track_id
      FROM favorite_tracks
      WHERE user_id = ${userId}
      ORDER BY created_at_ms DESC
    `;
    return rows.map((row) => TrackId.make(row.track_id));
  }, storeError("LibraryStore.listFavorites"));

  const listFavoriteEntries = Effect.fn("LibraryStore.listFavoriteEntries")(function* (
    userId: UserId,
  ) {
    const rows = yield* reader<{ readonly track_id: string; readonly created_at_ms: number }>`
      SELECT track_id, created_at_ms
      FROM favorite_tracks
      WHERE user_id = ${userId}
      ORDER BY created_at_ms DESC
    `;
    return rows.map((row) => ({
      trackId: TrackId.make(row.track_id),
      createdAtMs: Number(row.created_at_ms) || 0,
    }));
  }, storeError("LibraryStore.listFavoriteEntries"));

  const setFavorite = Effect.fn("LibraryStore.setFavorite")(function* (
    userId: UserId,
    trackId: TrackId,
    favorite: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const result = yield* writer.withTransaction(
      Effect.gen(function* () {
        const updatedAtMs = yield* setFavoriteTrackTx(userId, trackId, favorite, now);
        const cursor = yield* writeFavoriteToggledEvent(
          userId,
          trackId,
          favorite,
          updatedAtMs,
          now,
        );
        return {
          trackId,
          favorite,
          updatedAtMs,
          cursor: SyncCursor.make(cursor),
        } satisfies FavoriteToggleResult;
      }),
    );
    invalidateTasteProfiles();
    favoritesGeneration += 1;
    return result;
  }, storeError("LibraryStore.setFavorite"));

  const transferFavoritesAndRemoveTrack = Effect.fn("LibraryStore.transferFavoritesAndRemoveTrack")(
    function* (fromTrackId: TrackId, toTrackId: TrackId) {
      const now = yield* Clock.currentTimeMillis;
      const result = yield* writer.withTransaction(
        Effect.gen(function* () {
          const userRows = yield* writer<{ readonly user_id: string }>`
          SELECT user_id
          FROM favorite_tracks
          WHERE track_id = ${fromTrackId}
        `;
          if (userRows.length > 0) {
            yield* writer`
            INSERT INTO favorite_tracks (user_id, track_id, created_at_ms)
            SELECT user_id, ${toTrackId}, created_at_ms
            FROM favorite_tracks
            WHERE track_id = ${fromTrackId}
            ON CONFLICT(user_id, track_id) DO NOTHING
          `;
          }

          // Reassign historical play_events to the upgraded track.
          yield* writer`
            UPDATE play_events
            SET track_id = ${toTrackId}
            WHERE track_id = ${fromTrackId}
          `;

          // Merge listening_history rollups from the virtual track into the upgraded track.
          const historyRows = yield* writer<{
            readonly user_id: string;
            readonly last_played_at_ms: number;
            readonly last_position_ms: number;
            readonly play_count: number;
          }>`
            SELECT user_id, last_played_at_ms, last_position_ms, play_count
            FROM listening_history
            WHERE track_id = ${fromTrackId}
          `;
          for (const row of historyRows) {
            yield* writer`
              INSERT INTO listening_history (
                user_id, track_id, last_played_at_ms, last_position_ms, play_count
              )
              VALUES (
                ${row.user_id}, ${toTrackId}, ${row.last_played_at_ms}, ${row.last_position_ms}, ${row.play_count}
              )
              ON CONFLICT(user_id, track_id) DO UPDATE SET
                last_played_at_ms = CASE
                  WHEN excluded.last_played_at_ms >= listening_history.last_played_at_ms
                    THEN excluded.last_played_at_ms
                  ELSE listening_history.last_played_at_ms
                END,
                last_position_ms = CASE
                  WHEN excluded.last_played_at_ms >= listening_history.last_played_at_ms
                    THEN excluded.last_position_ms
                  ELSE listening_history.last_position_ms
                END,
                play_count = listening_history.play_count + excluded.play_count
            `;
          }
          if (historyRows.length > 0) {
            yield* writer`DELETE FROM listening_history WHERE track_id = ${fromTrackId}`;
          }

          // Rewrite user playlists that reference the virtual track, deduplicating in place.
          const playlistMetaRows = yield* writer<{ readonly key: string; readonly value: string }>`
            SELECT key, value
            FROM server_meta
            WHERE key LIKE 'playlists:%'
          `;
          const changedPlaylists: Array<{
            readonly userId: UserId;
            readonly playlists: ReadonlyArray<LibraryPlaylist>;
          }> = [];
          for (const metaRow of playlistMetaRows) {
            if (!metaRow.value.includes(fromTrackId)) continue;
            const parsed = yield* decodePlaylists(metaRow.value);
            let playlistModified = false;
            const rewritten: LibraryPlaylist[] = [];
            for (const playlist of parsed) {
              if (!playlist.trackIds.includes(fromTrackId)) {
                rewritten.push(playlist);
                continue;
              }
              playlistModified = true;
              const nextTrackIds: TrackId[] = [];
              const seen = new Set<TrackId>();
              for (const id of playlist.trackIds) {
                const mapped = id === fromTrackId ? toTrackId : id;
                if (seen.has(mapped)) continue;
                seen.add(mapped);
                nextTrackIds.push(mapped);
              }
              rewritten.push({ ...playlist, trackIds: nextTrackIds });
            }
            if (!playlistModified) continue;
            const playlistUserId = UserId.make(metaRow.key.slice("playlists:".length));
            const encoded = yield* encodePlaylists(rewritten);
            yield* writer`
              INSERT INTO server_meta (key, value)
              VALUES (${metaRow.key}, ${encoded})
              ON CONFLICT(key) DO UPDATE SET value = excluded.value
            `;
            yield* writer`
              DELETE FROM sync_events
              WHERE user_id = ${playlistUserId}
                AND event_tag = 'PlaylistsChanged'
            `;
            yield* writer`
              INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
              VALUES ('PlaylistsChanged', ${playlistUserId}, ${playlistUserId}, ${encoded}, ${now})
            `;
            changedPlaylists.push({ userId: playlistUserId, playlists: rewritten });
          }

          // Rewrite playback queues that reference the replaced virtual track so clients
          // never keep requesting a deleted track id and skipping on 404 responses.
          const queueRows = yield* writer<typeof QueueRow.Type>`
            SELECT
              user_id, track_ids_json, current_index, position_ms, is_playing,
              revision, membership_revision, updated_at_ms
            FROM playback_queues
          `;
          const updatedQueues: Array<PlaybackQueueState> = [];
          for (const queueRow of queueRows) {
            const ids = yield* decodeTrackIdsJson(queueRow.track_ids_json);
            if (!ids.includes(fromTrackId)) continue;
            const currentId = ids[queueRow.current_index];
            const nextTrackIds: TrackId[] = [];
            const seen = new Set<TrackId>();
            for (const id of ids) {
              const mapped = id === fromTrackId ? toTrackId : id;
              if (seen.has(mapped)) continue;
              seen.add(mapped);
              nextTrackIds.push(mapped);
            }
            const mappedCurrentId = currentId === fromTrackId ? toTrackId : currentId;
            const nextCurrentIndex =
              nextTrackIds.length === 0
                ? -1
                : queueRow.current_index < 0
                  ? -1
                  : Math.max(0, nextTrackIds.indexOf(mappedCurrentId ?? toTrackId));
            const encodedIds = yield* encodeTrackIdsJson(nextTrackIds);
            const nextRevision = queueRow.revision + 1;
            const nextMembershipRevision = queueRow.membership_revision + 1;
            const queueUserId = UserId.make(queueRow.user_id);
            yield* writer`
              UPDATE playback_queues
              SET
                track_ids_json = ${encodedIds},
                current_index = ${nextCurrentIndex},
                revision = ${nextRevision},
                membership_revision = ${nextMembershipRevision},
                updated_at_ms = ${now}
              WHERE user_id = ${queueUserId}
            `;
            const nextQueue = PlaybackQueueState.make({
              userId: queueUserId,
              trackIds: nextTrackIds,
              currentIndex: nextCurrentIndex,
              positionMs: queueRow.position_ms,
              isPlaying: queueRow.is_playing === 1,
              revision: nextRevision,
              membershipRevision: nextMembershipRevision,
              updatedAtMs: now,
            });
            const payload = yield* encodeQueueJson(nextQueue);
            yield* writer`
              DELETE FROM sync_events
              WHERE user_id = ${queueUserId}
                AND event_tag IN ('QueueChanged', 'QueueStateChanged')
            `;
            yield* writer`
              INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
              VALUES ('QueueChanged', ${queueUserId}, ${queueUserId}, ${payload}, ${now})
            `;
            updatedQueues.push(nextQueue);
          }

          const affectedUsers = userRows.map((row) => UserId.make(row.user_id));
          const cursor = yield* removeTrackBatch([fromTrackId]);
          const updatedFavorites: Array<{
            readonly userId: UserId;
            readonly trackIds: ReadonlyArray<TrackId>;
          }> = [];
          for (const userId of affectedUsers) {
            const list = (yield* readFavoriteRows(userId)).map((row) => TrackId.make(row.track_id));
            yield* writeFavoritesChangedEvent(userId, list, now);
            updatedFavorites.push({ userId, trackIds: list });
          }
          return {
            cursor,
            updatedFavorites,
            updatedPlaylists: changedPlaylists,
            updatedQueues,
          };
        }),
      );
      invalidateCatalogCounts();
      if (result.updatedFavorites.length > 0) {
        favoritesGeneration += 1;
      }
      return result;
    },
    storeError("LibraryStore.transferFavoritesAndRemoveTrack"),
  );

  const createApiToken = Effect.fn("LibraryStore.createApiToken")(function* (
    input: CreateApiTokenInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* writer`
      INSERT INTO api_tokens (id, user_id, label, token_hash, created_at_ms, last_used_at_ms)
      VALUES (${input.id}, ${input.userId}, ${input.label}, ${input.tokenHash}, ${now}, NULL)
    `;
    apiTokenMutationEpoch += 1;
    return {
      id: input.id,
      label: input.label,
      createdAtMs: now,
      lastUsedAtMs: null,
    } satisfies ApiTokenSummary;
  }, storeError("LibraryStore.createApiToken"));

  const listApiTokens = Effect.fn("LibraryStore.listApiTokens")(function* (userId: UserId) {
    const rows = yield* reader`
      SELECT id, label, created_at_ms, last_used_at_ms
      FROM api_tokens
      WHERE user_id = ${userId}
      ORDER BY created_at_ms DESC
    `.pipe(Effect.flatMap(decodeApiTokenRows));
    return rows.map((row) => ({
      id: row.id,
      label: row.label,
      createdAtMs: row.created_at_ms,
      lastUsedAtMs: row.last_used_at_ms,
    }));
  }, storeError("LibraryStore.listApiTokens"));

  const revokeApiToken = Effect.fn("LibraryStore.revokeApiToken")(function* (
    userId: UserId,
    tokenId: string,
  ) {
    const existing = yield* reader<{ readonly id: string }>`
      SELECT id FROM api_tokens WHERE id = ${tokenId} AND user_id = ${userId} LIMIT 1
    `;
    if (existing.length === 0) return false;
    yield* writer`
      DELETE FROM api_tokens WHERE id = ${tokenId} AND user_id = ${userId}
    `;
    tokenLastTouchAt.delete(tokenId);
    apiTokenMutationEpoch += 1;
    return true;
  }, storeError("LibraryStore.revokeApiToken"));

  const findUserByTokenHash = Effect.fn("LibraryStore.findUserByTokenHash")(function* (
    tokenHash: string,
  ) {
    const rows = yield* reader`
      SELECT t.id AS token_id, u.id, u.username, u.display_name, u.role
      FROM api_tokens t
      JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ${tokenHash}
      LIMIT 1
    `.pipe(Effect.flatMap(decodeTokenUserRows));
    const row = rows[0];
    if (row === undefined) return Option.none<UserIdentity>();
    const now = yield* Clock.currentTimeMillis;
    const lastTouched = tokenLastTouchAt.get(row.token_id);
    if (lastTouched === undefined || now - lastTouched >= TOKEN_TOUCH_INTERVAL_MS) {
      recordTokenTouch(row.token_id, now);
      yield* writer`
        UPDATE api_tokens SET last_used_at_ms = ${now} WHERE id = ${row.token_id}
      `;
    }
    return Option.some(makeUserIdentity(row.id, row.username, row.display_name, row.role));
  }, storeError("LibraryStore.findUserByTokenHash"));

  const revokeApiTokenByHash = Effect.fn("LibraryStore.revokeApiTokenByHash")(function* (
    tokenHash: string,
  ) {
    const existing = yield* reader<{ readonly id: string }>`
      SELECT id FROM api_tokens WHERE token_hash = ${tokenHash} LIMIT 1
    `;
    if (existing.length === 0) return false;
    yield* writer`DELETE FROM api_tokens WHERE token_hash = ${tokenHash}`;
    for (const row of existing) {
      tokenLastTouchAt.delete(row.id);
    }
    apiTokenMutationEpoch += 1;
    return true;
  }, storeError("LibraryStore.revokeApiTokenByHash"));

  const createMobileAuthCode = Effect.fn("LibraryStore.createMobileAuthCode")(function* (
    input: CreateMobileAuthCodeInput,
  ) {
    yield* writer.withTransaction(
      Effect.gen(function* () {
        yield* writer`DELETE FROM mobile_auth_codes WHERE expires_at_ms <= ${input.createdAtMs}`;
        yield* writer`
          INSERT INTO mobile_auth_codes (
            code_hash, user_id, display_name, role, code_challenge, state, expires_at_ms, created_at_ms
          ) VALUES (
            ${input.codeHash},
            ${input.user.id},
            ${input.user.displayName},
            ${input.user.role},
            ${input.codeChallenge ?? null},
            ${input.state ?? null},
            ${input.expiresAtMs},
            ${input.createdAtMs}
          )
        `;
      }),
    );
  }, storeError("LibraryStore.createMobileAuthCode"));

  const consumeMobileAuthCode = Effect.fn("LibraryStore.consumeMobileAuthCode")(function* (
    codeHash: string,
    nowMs: number,
  ) {
    return yield* writer.withTransaction(
      Effect.gen(function* () {
        const rows = yield* writer`
          SELECT
            c.user_id,
            u.username,
            c.display_name,
            c.role,
            c.code_challenge,
            c.state,
            c.expires_at_ms
          FROM mobile_auth_codes c
          LEFT JOIN users u ON u.id = c.user_id
          WHERE c.code_hash = ${codeHash}
          LIMIT 1
        `.pipe(Effect.flatMap(decodeMobileAuthCodeRows));
        yield* writer`
          DELETE FROM mobile_auth_codes WHERE code_hash = ${codeHash} OR expires_at_ms <= ${nowMs}
        `;
        const row = rows[0];
        if (row === undefined || row.expires_at_ms <= nowMs) {
          return Option.none<MobileAuthCodeRecord>();
        }
        return Option.some({
          user: makeUserIdentity(row.user_id, row.username, row.display_name, row.role),
          codeChallenge: row.code_challenge ?? undefined,
          state: row.state ?? undefined,
          expiresAtMs: row.expires_at_ms,
        });
      }),
    );
  }, storeError("LibraryStore.consumeMobileAuthCode"));

  const createDevicePairCode = Effect.fn("LibraryStore.createDevicePairCode")(function* (
    input: CreateDevicePairCodeInput,
  ) {
    yield* writer.withTransaction(
      Effect.gen(function* () {
        yield* writer`DELETE FROM device_pair_codes WHERE expires_at_ms <= ${input.createdAtMs}`;
        yield* writer`
          INSERT INTO device_pair_codes (
            secret_hash, code_hash, label, status, expires_at_ms, created_at_ms
          ) VALUES (
            ${input.secretHash},
            ${input.codeHash},
            ${input.label},
            'pending',
            ${input.expiresAtMs},
            ${input.createdAtMs}
          )
        `;
      }),
    );
  }, storeError("LibraryStore.createDevicePairCode"));

  const approveDevicePairCode = Effect.fn("LibraryStore.approveDevicePairCode")(function* (
    input: ApproveDevicePairCodeInput,
  ) {
    return yield* writer.withTransaction(
      Effect.gen(function* () {
        yield* writer`DELETE FROM device_pair_codes WHERE expires_at_ms <= ${input.nowMs}`;
        const rows = yield* writer`
          SELECT label
          FROM device_pair_codes
          WHERE code_hash = ${input.codeHash}
            AND status = 'pending'
            AND expires_at_ms > ${input.nowMs}
          LIMIT 1
        `.pipe(Effect.flatMap(decodeDevicePairLabelRows));
        const row = rows[0];
        if (row === undefined) {
          return Option.none<{ readonly label: string }>();
        }
        yield* writer`
          UPDATE device_pair_codes
          SET status = 'approved',
              user_id = ${input.user.id},
              display_name = ${input.user.displayName},
              role = ${input.user.role}
          WHERE code_hash = ${input.codeHash}
            AND status = 'pending'
        `;
        return Option.some({ label: row.label });
      }),
    );
  }, storeError("LibraryStore.approveDevicePairCode"));

  const pollDevicePairCode = Effect.fn("LibraryStore.pollDevicePairCode")(function* (
    secretHash: string,
    nowMs: number,
  ) {
    return yield* writer.withTransaction(
      Effect.gen(function* () {
        yield* writer`DELETE FROM device_pair_codes WHERE expires_at_ms <= ${nowMs}`;
        const rows = yield* writer`
          SELECT
            d.status,
            d.label,
            d.user_id,
            u.username,
            d.display_name,
            d.role,
            d.expires_at_ms
          FROM device_pair_codes d
          LEFT JOIN users u ON u.id = d.user_id
          WHERE d.secret_hash = ${secretHash}
          LIMIT 1
        `.pipe(Effect.flatMap(decodeDevicePairPollRows));
        const row = rows[0];
        if (row === undefined || row.expires_at_ms <= nowMs) {
          return { status: "expired" } as const;
        }
        if (
          row.status === "approved" &&
          row.user_id !== null &&
          row.display_name !== null &&
          row.role !== null
        ) {
          yield* writer`DELETE FROM device_pair_codes WHERE secret_hash = ${secretHash}`;
          return {
            status: "approved",
            label: row.label,
            user: makeUserIdentity(row.user_id, row.username, row.display_name, row.role),
          } as const;
        }
        return {
          status: "pending",
          expiresAtMs: row.expires_at_ms,
        } as const;
      }),
    );
  }, storeError("LibraryStore.pollDevicePairCode"));

  // Untraced helper: called inside stream/WS ticket writer transactions and periodic cleanup.
  // Bounded so a cleanup never holds the writer for more than one index batch.
  const deleteExpiredStreamTicketsTx = Effect.fnUntraced(function* (nowMs: number, limit: number) {
    const deleted = yield* writer<{ readonly ticket_hash: string }>`
      DELETE FROM stream_tickets
      WHERE rowid IN (
        SELECT rowid
        FROM stream_tickets
        WHERE expires_at_ms <= ${nowMs}
        ORDER BY expires_at_ms
        LIMIT ${limit}
      )
      RETURNING ticket_hash
    `;
    return deleted.length;
  });

  const createWsTicket = Effect.fn("LibraryStore.createWsTicket")(function* (
    input: CreateWsTicketInput,
  ) {
    yield* writer.withTransaction(
      Effect.gen(function* () {
        yield* writer`DELETE FROM ws_tickets WHERE expires_at_ms <= ${input.nowMs}`;
        yield* deleteExpiredStreamTicketsTx(input.nowMs, STREAM_TICKET_CLEANUP_BATCH_SIZE);
        yield* writer`
          INSERT INTO ws_tickets (ticket_hash, user_id, display_name, role, expires_at_ms)
          VALUES (${input.ticketHash}, ${input.user.id}, ${input.user.displayName}, ${input.user.role}, ${input.expiresAtMs})
        `;
      }),
    );
  }, storeError("LibraryStore.createWsTicket"));

  const consumeWsTicket = Effect.fn("LibraryStore.consumeWsTicket")(function* (
    ticketHash: string,
    nowMs: number,
  ) {
    return yield* writer.withTransaction(
      Effect.gen(function* () {
        const rows = yield* writer`
          SELECT t.user_id, u.username, t.display_name, t.role, t.expires_at_ms
          FROM ws_tickets t
          LEFT JOIN users u ON u.id = t.user_id
          WHERE t.ticket_hash = ${ticketHash}
          LIMIT 1
        `.pipe(Effect.flatMap(decodeWsTicketRows));
        yield* writer`
          DELETE FROM ws_tickets WHERE ticket_hash = ${ticketHash} OR expires_at_ms <= ${nowMs}
        `;
        yield* deleteExpiredStreamTicketsTx(nowMs, STREAM_TICKET_CLEANUP_BATCH_SIZE);
        const row = rows[0];
        if (row === undefined || row.expires_at_ms <= nowMs) {
          return Option.none<UserIdentity>();
        }
        return Option.some(makeUserIdentity(row.user_id, row.username, row.display_name, row.role));
      }),
    );
  }, storeError("LibraryStore.consumeWsTicket"));

  const createStreamTicket = Effect.fn("LibraryStore.createStreamTicket")(function* (
    input: CreateStreamTicketInput,
  ) {
    yield* writer.withTransaction(
      Effect.gen(function* () {
        yield* deleteExpiredStreamTicketsTx(input.nowMs, STREAM_TICKET_CLEANUP_BATCH_SIZE);
        yield* writer`
          INSERT INTO stream_tickets (ticket_hash, user_id, display_name, role, track_id, expires_at_ms)
          VALUES (${input.ticketHash}, ${input.user.id}, ${input.user.displayName}, ${input.user.role}, ${input.trackId}, ${input.expiresAtMs})
        `;
      }),
    );
  }, storeError("LibraryStore.createStreamTicket"));

  const deleteExpiredStreamTickets = Effect.fn("LibraryStore.deleteExpiredStreamTickets")(
    function* (nowMs: number, limit: number = STREAM_TICKET_CLEANUP_BATCH_SIZE) {
      return yield* deleteExpiredStreamTicketsTx(nowMs, Math.max(1, Math.floor(limit)));
    },
    storeError("LibraryStore.deleteExpiredStreamTickets"),
  );

  const resolveStreamTicket = Effect.fn("LibraryStore.resolveStreamTicket")(function* (
    ticketHash: string,
    trackId: TrackId,
    nowMs: number,
  ) {
    // Read-only connection: range requests resolve tickets while scans/imports/plays hold the writer.
    // Expired rows are rejected here and pruned by ticket write paths and periodic maintenance.
    const rows = yield* reader`
      SELECT t.user_id, u.username, t.display_name, t.role, t.expires_at_ms
      FROM stream_tickets t
      LEFT JOIN users u ON u.id = t.user_id
      WHERE t.ticket_hash = ${ticketHash} AND t.track_id = ${trackId}
      LIMIT 1
    `.pipe(Effect.flatMap(decodeStreamTicketRows));
    const row = rows[0];
    if (row === undefined || row.expires_at_ms <= nowMs) {
      return Option.none<UserIdentity>();
    }
    return Option.some(makeUserIdentity(row.user_id, row.username, row.display_name, row.role));
  }, storeError("LibraryStore.resolveStreamTicket"));

  const insertPlayEventTx = Effect.fnUntraced(function* (
    userId: UserId,
    trackId: TrackId,
    playedAtMs: number,
    positionMs: number,
    source: PlayEventSource,
  ) {
    yield* writer`
      INSERT INTO play_events (
        user_id, track_id, title, artist, album, duration_ms, played_at_ms, position_ms, source
      )
      SELECT
        ${userId},
        ${trackId},
        COALESCE(t.title, ''),
        COALESCE(t.artist, ''),
        COALESCE(t.album, ''),
        COALESCE(t.duration_ms, 0),
        ${playedAtMs},
        ${positionMs},
        ${source}
      FROM (SELECT 1) AS anchor
      LEFT JOIN tracks t ON t.id = ${trackId}
    `;
  });

  // Untraced helper: called inside recordPlay and applyMutation writer transactions.
  const recordPlayTx = Effect.fnUntraced(function* (
    userId: UserId,
    trackId: TrackId,
    playedAtMs: number,
    positionMs: number,
    source: PlayEventSource,
    preservePosition: boolean,
    now: number,
    dedupeKey?: string,
  ) {
    if (dedupeKey !== undefined) {
      const existing = yield* writer`
        SELECT result_cursor
        FROM applied_mutations
        WHERE mutation_id = ${dedupeKey} AND user_id = ${userId}
        LIMIT 1
      `.pipe(Effect.flatMap(decodeAppliedMutationRows));
      if (existing[0] !== undefined) {
        const historyRows = yield* writer`
          SELECT track_id, last_played_at_ms, last_position_ms, play_count
          FROM listening_history
          WHERE user_id = ${userId} AND track_id = ${trackId}
          LIMIT 1
        `.pipe(Effect.flatMap(decodeHistoryRows));
        const row = historyRows[0];
        return {
          entry: ListeningHistoryEntry.make({
            trackId: TrackId.make(row?.track_id ?? trackId),
            lastPlayedAtMs: row?.last_played_at_ms ?? playedAtMs,
            lastPositionMs: row?.last_position_ms ?? positionMs,
            playCount: row?.play_count ?? 1,
          }),
          cursor: SyncCursor.make(existing[0].result_cursor),
          deduped: true,
        };
      }
    }
    const rows = yield* writer`
      INSERT INTO listening_history (
        user_id, track_id, last_played_at_ms, last_position_ms, play_count
      ) VALUES (
        ${userId}, ${trackId}, ${playedAtMs}, ${positionMs}, 1
      )
      ON CONFLICT(user_id, track_id) DO UPDATE SET
        last_played_at_ms = CASE
          WHEN excluded.last_played_at_ms >= listening_history.last_played_at_ms
            THEN excluded.last_played_at_ms
          ELSE listening_history.last_played_at_ms
        END,
        last_position_ms = CASE
          WHEN ${preservePosition ? 1 : 0} = 1
            THEN listening_history.last_position_ms
          ELSE excluded.last_position_ms
        END,
        play_count = listening_history.play_count + 1
      RETURNING track_id, last_played_at_ms, last_position_ms, play_count
    `.pipe(Effect.flatMap(decodeHistoryRows));
    yield* insertPlayEventTx(userId, trackId, playedAtMs, positionMs, source);
    const row = rows[0];
    const entry = ListeningHistoryEntry.make({
      trackId: TrackId.make(row?.track_id ?? trackId),
      lastPlayedAtMs: row?.last_played_at_ms ?? playedAtMs,
      lastPositionMs: row?.last_position_ms ?? positionMs,
      playCount: row?.play_count ?? 1,
    });
    const payload = yield* encodeHistoryEntryJson(entry);
    yield* writer`
      DELETE FROM sync_events
      WHERE user_id = ${userId}
        AND event_tag = 'HistoryChanged'
        AND entity_id = ${entry.trackId}
    `;
    const cursorRows = yield* writer`
      INSERT INTO sync_events (event_tag, entity_id, user_id, payload_json, created_at_ms)
      VALUES ('HistoryChanged', ${entry.trackId}, ${userId}, ${payload}, ${now})
      RETURNING cursor
    `.pipe(Effect.flatMap(decodeCursorRows));
    const cursor = SyncCursor.make(cursorRows[0]?.cursor ?? 0);
    if (dedupeKey !== undefined) {
      yield* writer`
        INSERT INTO applied_mutations (mutation_id, user_id, result_cursor, created_at_ms)
        VALUES (${dedupeKey}, ${userId}, ${cursor}, ${now})
      `;
    }
    return {
      entry,
      cursor,
      deduped: false,
    };
  });

  const recordPlay = Effect.fn("LibraryStore.recordPlay")(function* (
    userId: UserId,
    input: RecordPlayInput,
    options?: RecordPlayOptions,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const dedupeKey =
      input.clientPlayId !== undefined ? `play:${userId}:${input.clientPlayId}` : undefined;
    const result = yield* writer.withTransaction(
      recordPlayTx(
        userId,
        input.trackId,
        input.playedAtMs ?? now,
        Math.max(0, Math.floor(input.positionMs)),
        options?.source ?? "grace",
        options?.preservePosition === true,
        now,
        dedupeKey,
      ),
    );
    invalidatePlayStats();
    return result;
  }, storeError("LibraryStore.recordPlay"));

  const recordPlayBatch = Effect.fn("LibraryStore.recordPlayBatch")(function* (
    userId: UserId,
    inputs: ReadonlyArray<RecordPlayInput>,
    options?: RecordPlayBatchOptions,
  ) {
    if (inputs.length === 0) {
      return { entries: [], cursor: SyncCursor.make(0) };
    }
    const now = yield* Clock.currentTimeMillis;
    const source = options?.source ?? "grace";
    const preservePosition = options?.preservePosition === true;
    const uniqueTrackIds = [...new Set(inputs.map((input) => input.trackId))];
    const tracks = yield* getTracksByIds(uniqueTrackIds);
    if (options?.requireAllTracks && tracks.length !== uniqueTrackIds.length) {
      return { entries: [], cursor: SyncCursor.make(0) };
    }
    const trackById = new Map(tracks.map((track) => [track.id, track]));
    const prepared = inputs.map((input) => ({
      trackId: input.trackId,
      playedAtMs: input.playedAtMs ?? now,
      positionMs: Math.max(0, Math.floor(input.positionMs)),
    }));

    const result = yield* writer.withTransaction(
      Effect.gen(function* () {
        const existing = new Map<
          string,
          {
            readonly lastPlayedAtMs: number;
            readonly lastPositionMs: number;
            readonly playCount: number;
          }
        >();
        for (const chunk of chunked(uniqueTrackIds, ID_QUERY_CHUNK)) {
          if (chunk.length === 0) continue;
          const placeholders = chunk.map(() => "?").join(", ");
          const rows = yield* writer
            .unsafe(
              `SELECT track_id, last_played_at_ms, last_position_ms, play_count
               FROM listening_history
               WHERE user_id = ? AND track_id IN (${placeholders})`,
              [userId, ...chunk],
            )
            .pipe(Effect.flatMap(decodeHistoryRows));
          for (const row of rows) {
            existing.set(row.track_id, {
              lastPlayedAtMs: row.last_played_at_ms,
              lastPositionMs: row.last_position_ms,
              playCount: row.play_count,
            });
          }
        }

        const state = new Map(existing);
        const entries: Array<ListeningHistoryEntry> = [];
        const playEventRows: Array<{
          readonly user_id: UserId;
          readonly track_id: TrackId;
          readonly title: string;
          readonly artist: string;
          readonly album: string;
          readonly duration_ms: number;
          readonly played_at_ms: number;
          readonly position_ms: number;
          readonly source: PlayEventSource;
        }> = [];
        for (const item of prepared) {
          const prev = state.get(item.trackId);
          const next =
            prev === undefined
              ? {
                  lastPlayedAtMs: item.playedAtMs,
                  lastPositionMs: item.positionMs,
                  playCount: 1,
                }
              : {
                  lastPlayedAtMs:
                    item.playedAtMs >= prev.lastPlayedAtMs ? item.playedAtMs : prev.lastPlayedAtMs,
                  lastPositionMs: preservePosition ? prev.lastPositionMs : item.positionMs,
                  playCount: prev.playCount + 1,
                };
          state.set(item.trackId, next);
          entries.push(
            ListeningHistoryEntry.make({
              trackId: item.trackId,
              lastPlayedAtMs: next.lastPlayedAtMs,
              lastPositionMs: next.lastPositionMs,
              playCount: next.playCount,
            }),
          );
          const track = trackById.get(item.trackId);
          playEventRows.push({
            user_id: userId,
            track_id: item.trackId,
            title: track?.title ?? "",
            artist: track?.artist ?? "",
            album: track?.album ?? "",
            duration_ms: track?.durationMs ?? 0,
            played_at_ms: item.playedAtMs,
            position_ms: item.positionMs,
            source,
          });
        }

        const deltaCounts = new Map<string, number>();
        for (const item of prepared) {
          deltaCounts.set(item.trackId, (deltaCounts.get(item.trackId) ?? 0) + 1);
        }
        const lastOccurrenceOrder: Array<string> = [];
        const seen = new Set<string>();
        for (let index = prepared.length - 1; index >= 0; index -= 1) {
          const trackId = prepared[index]!.trackId;
          if (seen.has(trackId)) continue;
          seen.add(trackId);
          lastOccurrenceOrder.push(trackId);
        }
        lastOccurrenceOrder.reverse();

        for (const chunk of chunked(playEventRows, PLAY_EVENT_CHUNK)) {
          if (!Arr.isArrayNonEmpty(chunk)) continue;
          yield* writer`INSERT INTO play_events ${writer.insert(chunk)}`;
        }

        const historyRows = lastOccurrenceOrder.map((trackId) => {
          const final = state.get(trackId)!;
          return {
            user_id: userId,
            track_id: trackId,
            last_played_at_ms: final.lastPlayedAtMs,
            last_position_ms: final.lastPositionMs,
            play_count: deltaCounts.get(trackId) ?? 0,
          };
        });
        for (const chunk of chunked(historyRows, HISTORY_UPSERT_CHUNK)) {
          if (!Arr.isArrayNonEmpty(chunk)) continue;
          yield* writer`
            INSERT INTO listening_history ${writer.insert(chunk)}
            ON CONFLICT(user_id, track_id) DO UPDATE SET
              last_played_at_ms = CASE
                WHEN excluded.last_played_at_ms >= listening_history.last_played_at_ms
                  THEN excluded.last_played_at_ms
                ELSE listening_history.last_played_at_ms
              END,
              last_position_ms = CASE
                WHEN ${preservePosition ? 1 : 0} = 1
                  THEN listening_history.last_position_ms
                ELSE excluded.last_position_ms
              END,
              play_count = listening_history.play_count + excluded.play_count
          `;
        }

        for (const chunk of chunked(lastOccurrenceOrder, ID_QUERY_CHUNK)) {
          if (chunk.length === 0) continue;
          const placeholders = chunk.map(() => "?").join(", ");
          yield* writer.unsafe(
            `DELETE FROM sync_events
             WHERE user_id = ?
               AND event_tag = 'HistoryChanged'
               AND entity_id IN (${placeholders})`,
            [userId, ...chunk],
          );
        }
        const syncRows: Array<{
          readonly event_tag: "HistoryChanged";
          readonly entity_id: string;
          readonly user_id: UserId;
          readonly payload_json: string;
          readonly created_at_ms: number;
        }> = [];
        for (const trackId of lastOccurrenceOrder) {
          const final = state.get(trackId)!;
          const entry = ListeningHistoryEntry.make({
            trackId: TrackId.make(trackId),
            lastPlayedAtMs: final.lastPlayedAtMs,
            lastPositionMs: final.lastPositionMs,
            playCount: final.playCount,
          });
          const payload = yield* encodeHistoryEntryJson(entry);
          syncRows.push({
            event_tag: "HistoryChanged",
            entity_id: trackId,
            user_id: userId,
            payload_json: payload,
            created_at_ms: now,
          });
        }
        let latest = 0;
        for (const chunk of chunked(syncRows, SYNC_EVENT_CHUNK)) {
          if (!Arr.isArrayNonEmpty(chunk)) continue;
          const rows = yield* writer`
            INSERT INTO sync_events ${writer.insert(chunk)}
            RETURNING cursor
          `.pipe(Effect.flatMap(decodeCursorRows));
          for (const row of rows) {
            if (row.cursor > latest) latest = row.cursor;
          }
        }
        return { entries, cursor: SyncCursor.make(latest) };
      }),
    );
    invalidatePlayStats();
    return result;
  }, storeError("LibraryStore.recordPlayBatch"));

  const listHistory = Effect.fn("LibraryStore.listHistory")(function* (userId: UserId, limit = 24) {
    const clampedLimit = clampLimit(limit, 100);
    const rows = yield* reader`
      SELECT track_id, last_played_at_ms, last_position_ms, play_count
      FROM listening_history
      WHERE user_id = ${userId}
      ORDER BY last_played_at_ms DESC
      LIMIT ${clampedLimit}
    `.pipe(Effect.flatMap(decodeHistoryRows));
    return rows.map((row) =>
      ListeningHistoryEntry.make({
        trackId: TrackId.make(row.track_id),
        lastPlayedAtMs: row.last_played_at_ms,
        lastPositionMs: row.last_position_ms,
        playCount: row.play_count,
      }),
    );
  }, storeError("LibraryStore.listHistory"));

  const statsTrackCompare = (a: StatsResolvedTrack, b: StatsResolvedTrack): number =>
    b.playCount - a.playCount ||
    b.durationMs - a.durationMs ||
    compareBinary(a.title, b.title) ||
    compareBinary(a.artist, b.artist) ||
    compareBinary(a.album, b.album) ||
    compareBinary(a.tieKey, b.tieKey);

  const statsArtistCompare = (a: StatsArtistAgg, b: StatsArtistAgg): number =>
    b.playCount - a.playCount || b.durationMs - a.durationMs || compareBinary(a.artist, b.artist);

  const statsAlbumCompare = (a: StatsAlbumAgg, b: StatsAlbumAgg): number =>
    b.playCount - a.playCount ||
    b.durationMs - a.durationMs ||
    compareBinary(a.album, b.album) ||
    compareBinary(a.artist, b.artist);

  const removeStatsTopK = <T>(list: Array<T>, predicate: (entry: T) => boolean): boolean => {
    const index = list.findIndex(predicate);
    if (index === -1) return false;
    list.splice(index, 1);
    return true;
  };

  const insertStatsTopK = <T>(list: Array<T>, entry: T, compare: (a: T, b: T) => number): void => {
    if (list.length >= STATS_TOP_K) {
      if (compare(entry, list[STATS_TOP_K - 1]!) >= 0) return;
      list[STATS_TOP_K - 1] = entry;
      let pos = STATS_TOP_K - 1;
      while (pos > 0 && compare(entry, list[pos - 1]!) < 0) {
        list[pos] = list[pos - 1]!;
        pos -= 1;
      }
      list[pos] = entry;
      return;
    }
    list.push(entry);
    let pos = list.length - 1;
    while (pos > 0 && compare(entry, list[pos - 1]!) < 0) {
      list[pos] = list[pos - 1]!;
      pos -= 1;
    }
    list[pos] = entry;
  };

  const compareStatsRecent = (a: StatsRecentEvent, b: StatsRecentEvent): number =>
    b.playedAtMs - a.playedAtMs || b.id - a.id;

  const shouldInsertStatsRecent = (
    tail: ReadonlyArray<StatsRecentEvent>,
    playedAtMs: number,
    id: number,
  ): boolean => {
    if (tail.length < 25) return true;
    const worst = tail[24]!;
    return playedAtMs > worst.playedAtMs || (playedAtMs === worst.playedAtMs && id > worst.id);
  };

  const insertStatsRecent = (tail: Array<StatsRecentEvent>, event: StatsRecentEvent): void => {
    if (tail.length >= 25) {
      tail[24] = event;
    } else {
      tail.push(event);
    }
    let pos = tail.length - 1;
    while (pos > 0 && compareStatsRecent(tail[pos]!, tail[pos - 1]!) < 0) {
      const prev = tail[pos - 1]!;
      tail[pos - 1] = tail[pos]!;
      tail[pos] = prev;
      pos -= 1;
    }
  };

  const createListeningStatsAccumulator = (
    userId: string,
    range: ListeningStatsRange,
    tzOffsetMin: number,
    sinceMs: number,
  ): ListeningStatsAccumulator => ({
    userId,
    range,
    tzOffsetMin,
    sinceMs,
    lastProcessedId: 0,
    dirty: false,
    minPlayedAtMs: null,
    totalPlays: 0,
    totalDurationMs: 0,
    uniqueArtistKeys: new Set(),
    byTrackId: new Map(),
    nullTracks: new Map(),
    trackMetaById: new Map(),
    resolvedTracks: new Map(),
    artistAggMap: new Map(),
    albumAggMap: new Map(),
    recentTail: [],
    topTracks: [],
    topArtists: [],
    topAlbums: [],
    needsTopKRecompute: false,
  });

  const foldListeningStatsRawEvent = (
    acc: ListeningStatsAccumulator,
    row: typeof PlayStatsEventRow.Type,
  ): void => {
    acc.totalPlays += 1;
    acc.totalDurationMs += row.duration_ms;
    if (acc.minPlayedAtMs === null || row.played_at_ms < acc.minPlayedAtMs) {
      acc.minPlayedAtMs = row.played_at_ms;
    }
    const trimmedArtist = sqliteTrim(row.artist);
    if (trimmedArtist !== "") {
      acc.uniqueArtistKeys.add(sqliteAsciiLower(trimmedArtist));
    }
    if (row.track_id !== null) {
      let agg = acc.byTrackId.get(row.track_id);
      if (agg === undefined) {
        agg = {
          trackId: row.track_id,
          title: row.title,
          artist: row.artist,
          album: row.album,
          primaryPlayedAtMs: row.played_at_ms,
          primaryId: row.id,
          playCount: 1,
          durationMs: row.duration_ms,
          variants: null,
        };
        acc.byTrackId.set(row.track_id, agg);
      } else {
        if (agg.variants === null && (row.artist !== agg.artist || row.album !== agg.album)) {
          agg.variants = new Map([
            [
              `${agg.artist}\0${agg.album}`,
              {
                artist: agg.artist,
                album: agg.album,
                playCount: agg.playCount,
                durationMs: agg.durationMs,
              },
            ],
          ]);
        }
        if (
          row.played_at_ms > agg.primaryPlayedAtMs ||
          (row.played_at_ms === agg.primaryPlayedAtMs && row.id < agg.primaryId)
        ) {
          agg.title = row.title;
          agg.artist = row.artist;
          agg.album = row.album;
          agg.primaryPlayedAtMs = row.played_at_ms;
          agg.primaryId = row.id;
        }
        agg.playCount += 1;
        agg.durationMs += row.duration_ms;
        if (agg.variants !== null) {
          const variantKey = `${row.artist}\0${row.album}`;
          const variant = agg.variants.get(variantKey);
          if (variant === undefined) {
            agg.variants.set(variantKey, {
              artist: row.artist,
              album: row.album,
              playCount: 1,
              durationMs: row.duration_ms,
            });
          } else {
            variant.playCount += 1;
            variant.durationMs += row.duration_ms;
          }
        }
      }
    } else {
      const nullKey = `${row.artist}\0${row.title}`;
      let agg = acc.nullTracks.get(nullKey);
      if (agg === undefined) {
        agg = {
          key: nullKey,
          title: row.title,
          artist: row.artist,
          album: row.album,
          primaryPlayedAtMs: row.played_at_ms,
          primaryId: row.id,
          playCount: 1,
          durationMs: row.duration_ms,
          albumVariants: null,
        };
        acc.nullTracks.set(nullKey, agg);
      } else {
        if (agg.albumVariants === null && row.album !== agg.album) {
          agg.albumVariants = new Map([
            [agg.album, { playCount: agg.playCount, durationMs: agg.durationMs }],
          ]);
        }
        if (
          row.played_at_ms > agg.primaryPlayedAtMs ||
          (row.played_at_ms === agg.primaryPlayedAtMs && row.id < agg.primaryId)
        ) {
          agg.album = row.album;
          agg.primaryPlayedAtMs = row.played_at_ms;
          agg.primaryId = row.id;
        }
        agg.playCount += 1;
        agg.durationMs += row.duration_ms;
        if (agg.albumVariants !== null) {
          const albumVariant = agg.albumVariants.get(row.album);
          if (albumVariant === undefined) {
            agg.albumVariants.set(row.album, { playCount: 1, durationMs: row.duration_ms });
          } else {
            albumVariant.playCount += 1;
            albumVariant.durationMs += row.duration_ms;
          }
        }
      }
    }
    if (shouldInsertStatsRecent(acc.recentTail, row.played_at_ms, row.id)) {
      insertStatsRecent(acc.recentTail, {
        id: row.id,
        trackId: row.track_id,
        title: row.title,
        artist: row.artist,
        album: row.album,
        durationMs: row.duration_ms,
        playedAtMs: row.played_at_ms,
        source: row.source,
      });
    }
  };

  const resolveStatsTrack = (
    acc: ListeningStatsAccumulator,
    agg: StatsTrackAgg,
  ): StatsResolvedTrack => {
    const meta = acc.trackMetaById.get(agg.trackId) ?? null;
    if (meta !== null) {
      const artistContribs: Array<StatsArtistContribution> = [];
      const albumContribs: Array<StatsAlbumContribution> = [];
      if (sqliteTrim(meta.artist) !== "") {
        artistContribs.push({
          artist: meta.artist,
          playCount: agg.playCount,
          durationMs: agg.durationMs,
          uniqueTrackKey: agg.trackId,
        });
      }
      if (sqliteTrim(meta.album) !== "") {
        albumContribs.push({
          artist: meta.artist,
          album: meta.album,
          playCount: agg.playCount,
          durationMs: agg.durationMs,
        });
      }
      return {
        key: `t:${agg.trackId}`,
        trackId: agg.trackId,
        tieKey: `0:${agg.trackId}`,
        title: meta.title,
        artist: meta.artist,
        album: meta.album,
        coverHash: meta.cover_hash,
        playCount: agg.playCount,
        durationMs: agg.durationMs,
        artistContribs,
        albumContribs,
      };
    }
    const artistContribs: Array<StatsArtistContribution> = [];
    const albumContribs: Array<StatsAlbumContribution> = [];
    if (agg.variants === null) {
      if (sqliteTrim(agg.artist) !== "") {
        artistContribs.push({
          artist: agg.artist,
          playCount: agg.playCount,
          durationMs: agg.durationMs,
          uniqueTrackKey: agg.trackId,
        });
      }
      if (sqliteTrim(agg.album) !== "") {
        albumContribs.push({
          artist: agg.artist,
          album: agg.album,
          playCount: agg.playCount,
          durationMs: agg.durationMs,
        });
      }
    } else {
      for (const variant of agg.variants.values()) {
        if (sqliteTrim(variant.artist) !== "") {
          artistContribs.push({
            artist: variant.artist,
            playCount: variant.playCount,
            durationMs: variant.durationMs,
            uniqueTrackKey: agg.trackId,
          });
        }
        if (sqliteTrim(variant.album) !== "") {
          albumContribs.push({
            artist: variant.artist,
            album: variant.album,
            playCount: variant.playCount,
            durationMs: variant.durationMs,
          });
        }
      }
    }
    return {
      key: `t:${agg.trackId}`,
      trackId: agg.trackId,
      tieKey: `0:${agg.trackId}`,
      title: agg.title,
      artist: agg.artist,
      album: agg.album,
      coverHash: null,
      playCount: agg.playCount,
      durationMs: agg.durationMs,
      artistContribs,
      albumContribs,
    };
  };

  const resolveStatsNullTrack = (agg: StatsNullTrackAgg): StatsResolvedTrack => {
    const artistContribs: Array<StatsArtistContribution> = [];
    const albumContribs: Array<StatsAlbumContribution> = [];
    if (sqliteTrim(agg.artist) !== "") {
      artistContribs.push({
        artist: agg.artist,
        playCount: agg.playCount,
        durationMs: agg.durationMs,
        uniqueTrackKey: agg.title,
      });
    }
    if (agg.albumVariants === null) {
      if (sqliteTrim(agg.album) !== "") {
        albumContribs.push({
          artist: agg.artist,
          album: agg.album,
          playCount: agg.playCount,
          durationMs: agg.durationMs,
        });
      }
    } else {
      for (const [album, variant] of agg.albumVariants) {
        if (sqliteTrim(album) !== "") {
          albumContribs.push({
            artist: agg.artist,
            album,
            playCount: variant.playCount,
            durationMs: variant.durationMs,
          });
        }
      }
    }
    return {
      key: `n:${agg.key}`,
      trackId: null,
      tieKey: `1:${agg.key}`,
      title: agg.title,
      artist: agg.artist,
      album: agg.album,
      coverHash: null,
      playCount: agg.playCount,
      durationMs: agg.durationMs,
      artistContribs,
      albumContribs,
    };
  };

  const rebuildResolvedAndAggregates = (acc: ListeningStatsAccumulator): void => {
    acc.resolvedTracks.clear();
    acc.artistAggMap.clear();
    acc.albumAggMap.clear();
    const addResolved = (resolved: StatsResolvedTrack): void => {
      acc.resolvedTracks.set(resolved.key, resolved);
      for (const c of resolved.artistContribs) {
        let agg = acc.artistAggMap.get(c.artist);
        if (agg === undefined) {
          agg = { artist: c.artist, playCount: 0, durationMs: 0, uniqueTrackKeys: new Set() };
          acc.artistAggMap.set(c.artist, agg);
        }
        agg.playCount += c.playCount;
        agg.durationMs += c.durationMs;
        agg.uniqueTrackKeys.add(c.uniqueTrackKey);
      }
      for (const c of resolved.albumContribs) {
        const key = `${c.artist}\0${c.album}`;
        let agg = acc.albumAggMap.get(key);
        if (agg === undefined) {
          agg = { artist: c.artist, album: c.album, playCount: 0, durationMs: 0 };
          acc.albumAggMap.set(key, agg);
        }
        agg.playCount += c.playCount;
        agg.durationMs += c.durationMs;
      }
    };
    for (const track of acc.byTrackId.values()) {
      addResolved(resolveStatsTrack(acc, track));
    }
    for (const nullTrack of acc.nullTracks.values()) {
      addResolved(resolveStatsNullTrack(nullTrack));
    }
    acc.topTracks = topK(acc.resolvedTracks.values(), STATS_TOP_K, statsTrackCompare);
    acc.topArtists = topK(acc.artistAggMap.values(), STATS_TOP_K, statsArtistCompare);
    acc.topAlbums = topK(acc.albumAggMap.values(), STATS_TOP_K, statsAlbumCompare);
    acc.needsTopKRecompute = false;
  };

  const replaceResolvedTrack = (
    acc: ListeningStatsAccumulator,
    resolvedKey: string,
    newResolved: StatsResolvedTrack,
    changedArtistKeys: Set<string>,
    changedAlbumKeys: Set<string>,
  ): void => {
    const old = acc.resolvedTracks.get(resolvedKey);
    const netArtist = new Map<string, { playCount: number; durationMs: number }>();
    const netAlbum = new Map<string, { playCount: number; durationMs: number }>();
    const addNet = (
      target: Map<string, { playCount: number; durationMs: number }>,
      key: string,
      playCount: number,
      durationMs: number,
    ): void => {
      const current = target.get(key);
      if (current === undefined) {
        target.set(key, { playCount, durationMs });
      } else {
        current.playCount += playCount;
        current.durationMs += durationMs;
      }
    };
    if (old !== undefined) {
      removeStatsTopK(acc.topTracks, (entry) => entry.key === old.key);
      for (const c of old.artistContribs) {
        changedArtistKeys.add(c.artist);
        addNet(netArtist, c.artist, -c.playCount, -c.durationMs);
        const agg = acc.artistAggMap.get(c.artist);
        if (agg !== undefined) {
          agg.playCount -= c.playCount;
          agg.durationMs -= c.durationMs;
          agg.uniqueTrackKeys.delete(c.uniqueTrackKey);
        }
      }
      for (const c of old.albumContribs) {
        const key = `${c.artist}\0${c.album}`;
        changedAlbumKeys.add(key);
        addNet(netAlbum, key, -c.playCount, -c.durationMs);
        const agg = acc.albumAggMap.get(key);
        if (agg !== undefined) {
          agg.playCount -= c.playCount;
          agg.durationMs -= c.durationMs;
        }
      }
      if (
        old.title !== newResolved.title ||
        old.artist !== newResolved.artist ||
        old.album !== newResolved.album ||
        old.trackId !== newResolved.trackId ||
        newResolved.playCount < old.playCount ||
        newResolved.durationMs < old.durationMs
      ) {
        acc.needsTopKRecompute = true;
      }
    }
    acc.resolvedTracks.set(resolvedKey, newResolved);
    for (const c of newResolved.artistContribs) {
      changedArtistKeys.add(c.artist);
      addNet(netArtist, c.artist, c.playCount, c.durationMs);
      let agg = acc.artistAggMap.get(c.artist);
      if (agg === undefined) {
        agg = { artist: c.artist, playCount: 0, durationMs: 0, uniqueTrackKeys: new Set() };
        acc.artistAggMap.set(c.artist, agg);
      }
      agg.playCount += c.playCount;
      agg.durationMs += c.durationMs;
      agg.uniqueTrackKeys.add(c.uniqueTrackKey);
    }
    for (const c of newResolved.albumContribs) {
      const key = `${c.artist}\0${c.album}`;
      changedAlbumKeys.add(key);
      addNet(netAlbum, key, c.playCount, c.durationMs);
      let agg = acc.albumAggMap.get(key);
      if (agg === undefined) {
        agg = { artist: c.artist, album: c.album, playCount: 0, durationMs: 0 };
        acc.albumAggMap.set(key, agg);
      }
      agg.playCount += c.playCount;
      agg.durationMs += c.durationMs;
    }
    for (const [key, delta] of netArtist) {
      if (delta.playCount < 0 || delta.durationMs < 0) {
        acc.needsTopKRecompute = true;
      }
      const agg = acc.artistAggMap.get(key);
      if (
        agg !== undefined &&
        agg.playCount === 0 &&
        agg.durationMs === 0 &&
        agg.uniqueTrackKeys.size === 0
      ) {
        acc.artistAggMap.delete(key);
        acc.needsTopKRecompute = true;
      }
    }
    for (const [key, delta] of netAlbum) {
      if (delta.playCount < 0 || delta.durationMs < 0) {
        acc.needsTopKRecompute = true;
      }
      const agg = acc.albumAggMap.get(key);
      if (agg !== undefined && agg.playCount === 0 && agg.durationMs === 0) {
        acc.albumAggMap.delete(key);
        acc.needsTopKRecompute = true;
      }
    }
    if (!acc.needsTopKRecompute) {
      insertStatsTopK(acc.topTracks, newResolved, statsTrackCompare);
    }
  };

  const refreshTopKAfterDelta = (
    acc: ListeningStatsAccumulator,
    changedArtistKeys: ReadonlySet<string>,
    changedAlbumKeys: ReadonlySet<string>,
  ): void => {
    if (acc.needsTopKRecompute) {
      acc.topTracks = topK(acc.resolvedTracks.values(), STATS_TOP_K, statsTrackCompare);
      acc.topArtists = topK(acc.artistAggMap.values(), STATS_TOP_K, statsArtistCompare);
      acc.topAlbums = topK(acc.albumAggMap.values(), STATS_TOP_K, statsAlbumCompare);
      acc.needsTopKRecompute = false;
      return;
    }
    for (const key of changedArtistKeys) {
      removeStatsTopK(acc.topArtists, (entry) => entry.artist === key);
      const agg = acc.artistAggMap.get(key);
      if (agg !== undefined) {
        insertStatsTopK(acc.topArtists, agg, statsArtistCompare);
      }
    }
    for (const key of changedAlbumKeys) {
      removeStatsTopK(acc.topAlbums, (entry) => `${entry.artist}\0${entry.album}` === key);
      const agg = acc.albumAggMap.get(key);
      if (agg !== undefined) {
        insertStatsTopK(acc.topAlbums, agg, statsAlbumCompare);
      }
    }
  };

  const applyListeningStatsDelta = (
    acc: ListeningStatsAccumulator,
    rows: ReadonlyArray<typeof PlayStatsEventRow.Type>,
    newSinceMs: number,
    metaUpdates: ReadonlyMap<string, typeof TrackStatsMetaRow.Type | null>,
    newLastProcessedId: number,
  ): void => {
    for (const [id, meta] of metaUpdates) {
      acc.trackMetaById.set(id, meta);
    }
    const affectedTracks = new Set<string>();
    const affectedNullTracks = new Set<string>();
    for (const row of rows) {
      if (row.played_at_ms < newSinceMs) continue;
      foldListeningStatsRawEvent(acc, row);
      if (row.track_id !== null) {
        affectedTracks.add(row.track_id);
      } else {
        affectedNullTracks.add(`${row.artist}\0${row.title}`);
      }
    }
    acc.lastProcessedId = Math.max(acc.lastProcessedId, newLastProcessedId);
    acc.sinceMs = newSinceMs;
    if (affectedTracks.size === 0 && affectedNullTracks.size === 0) {
      return;
    }
    const changedArtistKeys = new Set<string>();
    const changedAlbumKeys = new Set<string>();
    for (const trackId of affectedTracks) {
      const agg = acc.byTrackId.get(trackId);
      if (agg === undefined) continue;
      replaceResolvedTrack(
        acc,
        `t:${trackId}`,
        resolveStatsTrack(acc, agg),
        changedArtistKeys,
        changedAlbumKeys,
      );
    }
    for (const nullKey of affectedNullTracks) {
      const agg = acc.nullTracks.get(nullKey);
      if (agg === undefined) continue;
      replaceResolvedTrack(
        acc,
        `n:${nullKey}`,
        resolveStatsNullTrack(agg),
        changedArtistKeys,
        changedAlbumKeys,
      );
    }
    refreshTopKAfterDelta(acc, changedArtistKeys, changedAlbumKeys);
  };

  // Untraced helper: called inside getListeningStats while its span is active.
  const loadStatsTrackMetas = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
    const result = new Map<string, typeof TrackStatsMetaRow.Type | null>();
    if (ids.length === 0) return result;
    if (ids.length < STATS_FULL_TRACK_SCAN_THRESHOLD) {
      for (const chunk of chunked(ids, ID_QUERY_CHUNK)) {
        const placeholders = chunk.map(() => "?").join(", ");
        const metaRows = yield* reader
          .unsafe(
            `SELECT id, title, artist, album, cover_hash FROM tracks WHERE id IN (${placeholders})`,
            chunk,
          )
          .pipe(Effect.flatMap(decodeTrackStatsMetaRows));
        for (const meta of metaRows) {
          result.set(meta.id, meta);
        }
      }
      for (const id of ids) {
        if (!result.has(id)) result.set(id, null);
      }
    } else {
      const idSet = new Set(ids);
      for (const id of ids) {
        result.set(id, null);
      }
      const metaRows = yield* reader`
        SELECT id, title, artist, album, cover_hash FROM tracks
      `.pipe(Effect.flatMap(decodeTrackStatsMetaRows));
      for (const meta of metaRows) {
        if (idSet.has(meta.id)) {
          result.set(meta.id, meta);
        }
      }
    }
    return result;
  });

  // Untraced helper: called inside getListeningStats while its span is active.
  const buildListeningStatsResponse = Effect.fnUntraced(function* (
    acc: ListeningStatsAccumulator,
    range: ListeningStatsRange,
    tzOffsetMs: number,
    todayBucket: number,
    dayMs: number,
  ) {
    const totalPlays = acc.totalPlays;
    const totalDurationMs = acc.totalDurationMs;
    let uniqueTracks = acc.byTrackId.size;
    for (const nullKey of acc.nullTracks.keys()) {
      if (!acc.byTrackId.has(nullKey)) uniqueTracks += 1;
    }
    const uniqueArtists = acc.uniqueArtistKeys.size;
    const topTracksResolved = acc.topTracks.slice();
    const topArtistsResolved = acc.topArtists.map((row) => ({
      artist: row.artist,
      playCount: row.playCount,
      durationMs: row.durationMs,
      uniqueTracks: row.uniqueTrackKeys.size,
    }));
    const topAlbumsResolved = acc.topAlbums.map((row) => ({
      artist: row.artist,
      album: row.album,
      playCount: row.playCount,
      durationMs: row.durationMs,
    }));
    const recentPlays = acc.recentTail.map((event) => {
      const meta = event.trackId !== null ? (acc.trackMetaById.get(event.trackId) ?? null) : null;
      return rowToPlayEventEntry({
        id: event.id,
        track_id: event.trackId,
        title: meta !== null ? meta.title : event.title,
        artist: meta !== null ? meta.artist : event.artist,
        album: meta !== null ? meta.album : event.album,
        cover_hash: meta !== null ? meta.cover_hash : null,
        played_at_ms: event.playedAtMs,
        duration_ms: event.durationMs,
        source: event.source,
      });
    });

    const artistCoverByName = new Map<string, string | null>();
    if (topArtistsResolved.length > 0) {
      const placeholders = topArtistsResolved.map(() => "?").join(", ");
      const artistCoverRows = yield* reader
        .unsafe(
          `SELECT artist, cover_hash FROM artist_summary WHERE artist IN (${placeholders})`,
          topArtistsResolved.map((entry) => entry.artist),
        )
        .pipe(Effect.flatMap(decodeArtistCoverRows));
      for (const row of artistCoverRows) {
        artistCoverByName.set(row.artist, row.cover_hash);
      }
    }

    const albumCoverByKey = new Map<string, string | null>();
    if (topAlbumsResolved.length > 0) {
      const clauses = topAlbumsResolved.map(() => "(artist = ? AND album = ?)").join(" OR ");
      const params: Array<string> = [];
      for (const entry of topAlbumsResolved) {
        params.push(entry.artist, entry.album);
      }
      const albumCoverRows = yield* reader
        .unsafe(`SELECT artist, album, cover_hash FROM album_summary WHERE ${clauses}`, params)
        .pipe(Effect.flatMap(decodeAlbumCoverRows));
      for (const row of albumCoverRows) {
        albumCoverByKey.set(`${row.artist}\0${row.album}`, row.cover_hash);
      }
    }

    const dayRows = yield* reader
      .unsafe(
        `WITH RECURSIVE
          latest AS (
            SELECT CAST((played_at_ms + ?) / ? AS INTEGER) AS bucket
            FROM play_events
            WHERE user_id = ? AND played_at_ms > 0
            ORDER BY played_at_ms DESC
            LIMIT 1
          ),
          streak(bucket, n) AS (
            SELECT bucket, 1
            FROM latest
            WHERE bucket >= ?
            UNION ALL
            SELECT s.bucket - 1, s.n + 1
            FROM streak s
            WHERE s.n < 366
              AND s.bucket > 0
              AND EXISTS (
                SELECT 1
                FROM play_events p
                WHERE p.user_id = ?
                  AND p.played_at_ms >= CASE WHEN s.bucket = 1 THEN 1 ELSE MAX(1, (s.bucket - 1) * ? - ?) END
                  AND p.played_at_ms < s.bucket * ? - ?
                  AND CAST((p.played_at_ms + ?) / ? AS INTEGER) = s.bucket - 1
              )
          )
        SELECT COALESCE(MAX(n), 0) AS day_bucket FROM streak`,
        [
          tzOffsetMs,
          dayMs,
          acc.userId,
          todayBucket - 1,
          acc.userId,
          dayMs,
          tzOffsetMs,
          dayMs,
          tzOffsetMs,
          tzOffsetMs,
          dayMs,
        ],
      )
      .pipe(Effect.flatMap(decodeDayBucketRows));

    const streakDays = dayRows[0]?.day_bucket ?? 0;

    return ListeningStatsResponse.make({
      range,
      totalPlays,
      totalDurationMs,
      uniqueTracks,
      uniqueArtists,
      streakDays,
      topTracks: topTracksResolved.map((row) =>
        TopTrackStat.make({
          ...(row.trackId !== null ? { trackId: TrackId.make(row.trackId) } : {}),
          title: row.title,
          artist: row.artist,
          album: row.album,
          ...(row.coverHash !== null ? { coverHash: row.coverHash } : {}),
          playCount: row.playCount,
          durationMs: row.durationMs,
        }),
      ),
      topArtists: topArtistsResolved.map((row) => {
        const coverHash = artistCoverByName.get(row.artist) ?? null;
        return TopArtistStat.make({
          artist: row.artist,
          ...(coverHash !== null ? { coverHash } : {}),
          playCount: row.playCount,
          durationMs: row.durationMs,
          uniqueTracks: row.uniqueTracks,
        });
      }),
      topAlbums: topAlbumsResolved.map((row) => {
        const coverHash = albumCoverByKey.get(`${row.artist}\0${row.album}`) ?? null;
        return TopAlbumStat.make({
          album: row.album,
          artist: row.artist,
          ...(coverHash !== null ? { coverHash } : {}),
          playCount: row.playCount,
          durationMs: row.durationMs,
        });
      }),
      recentPlays,
    });
  });

  const getListeningStats = Effect.fn("LibraryStore.getListeningStats")(function* (
    userId: UserId,
    range: ListeningStatsRange = "30d",
    tzOffsetMin = 0,
  ) {
    const dayMs = 86_400_000;
    const clampedTzMin = Math.max(-840, Math.min(840, Math.trunc(tzOffsetMin)));
    const tzOffsetMs = clampedTzMin * 60_000;
    const accumulatorKey = `${userId}\0${range}\0${clampedTzMin}`;
    let attempt = 0;
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      const todayBucket = Math.floor((now + tzOffsetMs) / dayMs);
      const timeBucket = range === "all" ? todayBucket : Math.floor(now / 60_000);
      const cacheKey = `${userId}\0${range}\0${clampedTzMin}\0${timeBucket}`;
      const cached = readCacheEntry(cachedListeningStats, cacheKey);
      if (cached !== undefined) {
        return cached;
      }
      const sinceMs =
        range === "7d"
          ? now - 7 * dayMs
          : range === "30d"
            ? now - 30 * dayMs
            : range === "90d"
              ? now - 90 * dayMs
              : range === "365d"
                ? now - 365 * dayMs
                : 0;

      const existing = cachedListeningStatsAccumulators.get(accumulatorKey);
      let canUseAccumulator = existing !== undefined;
      if (existing !== undefined) {
        if (sinceMs < existing.sinceMs) {
          canUseAccumulator = false;
        } else if (
          sinceMs > existing.sinceMs &&
          existing.minPlayedAtMs !== null &&
          existing.minPlayedAtMs < sinceMs
        ) {
          canUseAccumulator = false;
        }
      }

      if (canUseAccumulator && existing !== undefined) {
        readCacheEntry(cachedListeningStatsAccumulators, accumulatorKey);
        if (!existing.dirty) {
          const generation = statsGeneration;
          if (sinceMs > existing.sinceMs) {
            existing.sinceMs = sinceMs;
          }
          const response = yield* buildListeningStatsResponse(
            existing,
            range,
            tzOffsetMs,
            todayBucket,
            dayMs,
          );
          if (generation === statsGeneration) {
            writeCacheEntry(cachedListeningStats, cacheKey, response, MAX_STATS_CACHE_ENTRIES);
          }
          return response;
        }

        const generation = statsGeneration;
        const startLastId = existing.lastProcessedId;
        const deltaRows = yield* reader<typeof PlayStatsEventRow.Type>`
          SELECT p.id, p.track_id, p.title, p.artist, p.album, p.duration_ms, p.played_at_ms, p.source
          FROM play_events p NOT INDEXED
          WHERE p.user_id = ${userId} AND p.id > ${startLastId}
          ORDER BY p.id ASC
        `.pipe(Effect.flatMap(decodePlayStatsEventRows));
        const maxDeltaId = deltaRows.length > 0 ? deltaRows[deltaRows.length - 1]!.id : startLastId;
        const unknownTrackIds = new Set<string>();
        for (const row of deltaRows) {
          if (
            row.played_at_ms >= sinceMs &&
            row.track_id !== null &&
            !existing.trackMetaById.has(row.track_id)
          ) {
            unknownTrackIds.add(row.track_id);
          }
        }
        const loadedMeta = yield* loadStatsTrackMetas([...unknownTrackIds]);
        if (
          generation !== statsGeneration ||
          cachedListeningStatsAccumulators.get(accumulatorKey) !== existing ||
          existing.lastProcessedId !== startLastId
        ) {
          attempt += 1;
          if (attempt < 3) continue;
        } else {
          applyListeningStatsDelta(existing, deltaRows, sinceMs, loadedMeta, maxDeltaId);
          existing.dirty = false;
          const response = yield* buildListeningStatsResponse(
            existing,
            range,
            tzOffsetMs,
            todayBucket,
            dayMs,
          );
          if (generation === statsGeneration) {
            writeCacheEntry(cachedListeningStats, cacheKey, response, MAX_STATS_CACHE_ENTRIES);
          }
          return response;
        }
      }

      const generation = statsGeneration;
      const acc = createListeningStatsAccumulator(userId, range, clampedTzMin, sinceMs);
      const eventRows = yield* reader<typeof PlayStatsEventRow.Type>`
        SELECT p.id, p.track_id, p.title, p.artist, p.album, p.duration_ms, p.played_at_ms, p.source
        FROM play_events p
        WHERE p.user_id = ${userId} AND p.played_at_ms >= ${sinceMs}
      `.pipe(Effect.flatMap(decodePlayStatsEventRows));
      for (const row of eventRows) {
        foldListeningStatsRawEvent(acc, row);
      }
      const loadedMeta = yield* loadStatsTrackMetas([...acc.byTrackId.keys()]);
      for (const [id, meta] of loadedMeta) {
        acc.trackMetaById.set(id, meta);
      }
      const maxIdRows = yield* reader<{ readonly max_id: number }>`
        SELECT COALESCE(MAX(id), 0) AS max_id FROM play_events WHERE user_id = ${userId}
      `;
      let maxId = maxIdRows[0]?.max_id ?? 0;
      for (const row of eventRows) {
        if (row.id > maxId) maxId = row.id;
      }
      acc.lastProcessedId = maxId;
      rebuildResolvedAndAggregates(acc);
      const response = yield* buildListeningStatsResponse(
        acc,
        range,
        tzOffsetMs,
        todayBucket,
        dayMs,
      );
      if (generation === statsGeneration) {
        writeCacheEntry(
          cachedListeningStatsAccumulators,
          accumulatorKey,
          acc,
          MAX_STATS_ACCUMULATOR_ENTRIES,
        );
        writeCacheEntry(cachedListeningStats, cacheKey, response, MAX_STATS_CACHE_ENTRIES);
      }
      return response;
    }
  }, storeError("LibraryStore.getListeningStats"));

  const decodeStoredFederatedModel = Effect.fn("LibraryStore.decodeStoredFederatedModel")(
    function* (rows: ReadonlyArray<typeof FederatedModelRow.Type>, fallbackNowMs: number) {
      const row = rows[0];
      if (row !== undefined && row.model_version === FEDERATED_MODEL_VERSION) {
        const parsed = yield* decodeFederatedWeightsJson(row.weights_json).pipe(Effect.option);
        if (Option.isSome(parsed) && isCompatibleFederatedWeights(parsed.value)) {
          return FederatedGlobalModelResponse.make({
            modelVersion: row.model_version,
            round: row.round,
            totalSamples: row.total_samples,
            contributorUpdates: row.contributor_updates,
            updatedAtMs: row.updated_at_ms,
            weights: parsed.value,
          });
        }
      }
      return FederatedGlobalModelResponse.make({
        modelVersion: FEDERATED_MODEL_VERSION,
        round: 0,
        totalSamples: 0,
        contributorUpdates: 0,
        updatedAtMs: fallbackNowMs,
        weights: createDefaultFederatedWeights(),
      });
    },
  );

  const getFederatedModel = Effect.fn("LibraryStore.getFederatedModel")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* reader`
      SELECT model_version, round, total_samples, contributor_updates, weights_json, updated_at_ms
      FROM federated_ml_models
      WHERE model_id = ${FEDERATED_MODEL_ID}
      LIMIT 1
    `.pipe(Effect.flatMap(decodeFederatedModelRows));
    return yield* decodeStoredFederatedModel(rows, now);
  }, storeError("LibraryStore.getFederatedModel"));

  const submitFederatedModelUpdate = Effect.fn("LibraryStore.submitFederatedModelUpdate")(
    function* (input: FederatedModelUpdateInput) {
      const now = yield* Clock.currentTimeMillis;
      return yield* writer.withTransaction(
        Effect.gen(function* () {
          const rows = yield* writer`
            SELECT model_version, round, total_samples, contributor_updates, weights_json, updated_at_ms
            FROM federated_ml_models
            WHERE model_id = ${FEDERATED_MODEL_ID}
            LIMIT 1
          `.pipe(Effect.flatMap(decodeFederatedModelRows));
          const current = yield* decodeStoredFederatedModel(rows, now);

          if (
            input.modelVersion !== FEDERATED_MODEL_VERSION ||
            !isCompatibleFederatedWeights(input.delta)
          ) {
            return FederatedGlobalModelResponse.make({
              ...current,
              accepted: false,
            });
          }

          const existingReceipt = yield* writer<{ readonly update_id: string }>`
            SELECT update_id FROM federated_ml_receipts WHERE update_id = ${input.updateId} LIMIT 1
          `;
          if (existingReceipt.length > 0) {
            return FederatedGlobalModelResponse.make({
              ...current,
              accepted: false,
            });
          }

          const next = aggregateFederatedUpdate(current, input, now);
          const weightsJson = yield* encodeFederatedWeightsJson(next.weights);

          yield* writer`
            INSERT INTO federated_ml_models (
              model_id, model_version, round, total_samples, contributor_updates, weights_json, updated_at_ms
            )
            VALUES (
              ${FEDERATED_MODEL_ID},
              ${next.modelVersion},
              ${next.round},
              ${next.totalSamples},
              ${next.contributorUpdates},
              ${weightsJson},
              ${next.updatedAtMs}
            )
            ON CONFLICT(model_id) DO UPDATE SET
              model_version = excluded.model_version,
              round = excluded.round,
              total_samples = excluded.total_samples,
              contributor_updates = excluded.contributor_updates,
              weights_json = excluded.weights_json,
              updated_at_ms = excluded.updated_at_ms
          `;

          yield* writer`
            INSERT OR IGNORE INTO federated_ml_receipts (update_id, round, accepted_at_ms)
            VALUES (${input.updateId}, ${next.round}, ${now})
          `;

          yield* writer`
            DELETE FROM federated_ml_receipts
            WHERE update_id NOT IN (
              SELECT update_id FROM federated_ml_receipts ORDER BY accepted_at_ms DESC LIMIT 2000
            )
          `;

          return FederatedGlobalModelResponse.make({
            ...next,
            accepted: true,
          });
        }),
      );
    },
    storeError("LibraryStore.submitFederatedModelUpdate"),
  );

  const getUserTasteProfile = Effect.fn("LibraryStore.getUserTasteProfile")(function* (
    userId: UserId,
    recentWindowMs = 6 * 3_600_000,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const normalizedWindowMs = Math.max(0, recentWindowMs);
    const recentCutoffMs = now - normalizedWindowMs;
    const cacheKey = `${userId}\0${normalizedWindowMs}`;
    let revision = yield* syncCatalogRevision();
    const cached = readCacheEntry(cachedTasteProfiles, cacheKey);
    if (
      cached !== undefined &&
      recentCutoffMs >= cached.recentCutoffMs &&
      (cached.minRecentPlayedAtMs === null || recentCutoffMs <= cached.minRecentPlayedAtMs)
    ) {
      return cached.profile;
    }
    if (cached !== undefined) {
      cachedTasteProfiles.delete(cacheKey);
    }
    // Untraced helper: internal snapshot read covered by getUserTasteProfile span.
    const readTasteInputs = Effect.fnUntraced(function* (expectedRevision: number) {
      const generation = tasteProfileGeneration;
      const favRows = yield* reader<{ readonly track_id: string }>`
        SELECT track_id FROM favorite_tracks WHERE user_id = ${userId}
      `;
      const histRows = yield* reader<{
        readonly track_id: string;
        readonly play_count: number;
      }>`
        SELECT h.track_id, h.play_count
        FROM listening_history h
        WHERE h.user_id = ${userId} AND h.play_count > 0
      `;
      const recentRows = yield* reader<{
        readonly track_id: string;
        readonly played_at_ms: number;
      }>`
        SELECT track_id, played_at_ms
        FROM play_events INDEXED BY idx_play_events_user_played_at
        WHERE user_id = ${userId}
          AND track_id IS NOT NULL
          AND played_at_ms >= ${recentCutoffMs}
      `;
      const artistSnapshot =
        histRows.length > 0 ? yield* loadConsistentTrackArtistSnapshotForRows(histRows) : undefined;
      const revisionAfter = yield* readCatalogRevision();
      if (revisionAfter !== expectedRevision) {
        noteCatalogRevision(revisionAfter);
      }
      const consistent =
        revisionAfter === expectedRevision &&
        generation === tasteProfileGeneration &&
        (artistSnapshot === undefined || artistSnapshot.generation === catalogCountsGeneration);
      return { favRows, histRows, recentRows, artistSnapshot, revisionAfter, consistent };
    });
    let inputs = yield* readTasteInputs(revision);
    if (!inputs.consistent) {
      revision = inputs.revisionAfter;
      inputs = yield* readTasteInputs(revision);
    }
    const { favRows, histRows, recentRows } = inputs;
    const artistById = inputs.artistSnapshot?.artists;

    const favoriteTrackIds = new Set(favRows.map((row) => row.track_id));
    const trackPlayCounts = new Map<string, number>();
    const artistPlayCounts = new Map<string, number>();
    for (const row of histRows) {
      trackPlayCounts.set(row.track_id, row.play_count);
      // Missing tracks have no map entry and add no artist, matching LEFT JOIN tracks.
      const artistKey = artistById?.get(row.track_id)?.trim().toLowerCase();
      if (artistKey !== undefined && artistKey.length > 0) {
        artistPlayCounts.set(artistKey, (artistPlayCounts.get(artistKey) ?? 0) + row.play_count);
      }
    }
    const recentlyPlayedTrackIds = new Set<string>();
    let minRecentPlayedAtMs: number | null = null;
    for (const row of recentRows) {
      recentlyPlayedTrackIds.add(row.track_id);
      if (minRecentPlayedAtMs === null || row.played_at_ms < minRecentPlayedAtMs) {
        minRecentPlayedAtMs = row.played_at_ms;
      }
    }

    const profile: UserTasteProfile = {
      favoriteTrackIds,
      trackPlayCounts,
      artistPlayCounts,
      recentlyPlayedTrackIds,
    };
    if (inputs.consistent) {
      writeCacheEntry(
        cachedTasteProfiles,
        cacheKey,
        { profile, recentCutoffMs, minRecentPlayedAtMs },
        MAX_TASTE_PROFILE_CACHE_ENTRIES,
      );
    }
    return profile;
  }, storeError("LibraryStore.getUserTasteProfile"));

  const exportPlayEvents = Effect.fn("LibraryStore.exportPlayEvents")(function* (
    userId: UserId,
    limit = 10_000,
    offset = 0,
    beforeMs = Number.MAX_SAFE_INTEGER,
  ) {
    const clampedLimit = clampLimit(limit, 100_000);
    const rows = yield* reader
      .unsafe(
        `SELECT ${PLAY_EVENT_SELECT}
      FROM play_events p
      LEFT JOIN tracks t ON t.id = p.track_id
      WHERE p.user_id = ? AND p.played_at_ms <= ?
      ORDER BY p.played_at_ms DESC, p.id DESC
      LIMIT ? OFFSET ?`,
        [userId, beforeMs, clampedLimit, Math.max(0, Math.trunc(offset))],
      )
      .pipe(Effect.flatMap(decodePlayEventRows));
    return rows.map(rowToPlayEventEntry);
  }, storeError("LibraryStore.exportPlayEvents"));

  const HISTORY_ML_MS_PER_HOUR = 3_600_000;
  const HISTORY_ML_MS_PER_DAY = 86_400_000;
  const HISTORY_ML_PRE_SILENCE_WINDOW_MS = 90 * 60_000;
  const HISTORY_ML_EXPOSURE_TAU_HOURS = 36;
  const HISTORY_ML_MOMENTUM_TAU_HOURS = 30 * 24;
  const HISTORY_ML_SILENCE_AGE_TAU_DAYS = 60;
  const HISTORY_ML_DAYPART_INDEX = new Map<string, number>(DAYPARTS.map((d, i) => [d, i]));
  const roundHistoryMl3 = (v: number): number => Math.round(v * 1000) / 1000;

  interface HistoryMlPlayEventRow {
    readonly id: number;
    readonly track_id: string | null;
    readonly artist: string;
    readonly played_at_ms: number;
  }

  const createEmptyHistoryMlAcc = (): HistoryMlPriorsCacheEntry => ({
    dirty: false,
    lastPlayEventId: 0,
    totalPlays: 0,
    earliestPlayAtMs: null,
    latestPlayAtMs: null,
    daypartPlays: new Array<number>(DAYPARTS.length).fill(0),
    dayOfWeekPlays: new Array<number>(7).fill(0),
    quarterPlays: new Array<number>(4).fill(0),
    trackMap: new Map(),
    artistMap: new Map(),
    dayLongestGap: new Map(),
    recentTail: [],
    response: {
      totalPlays: 0,
      earliestPlayAtMs: null,
      latestPlayAtMs: null,
      daypartPlays: new Array<number>(DAYPARTS.length).fill(0),
      dayOfWeekPlays: new Array<number>(7).fill(0),
      quarterPlays: new Array<number>(4).fill(0),
      tracks: [],
      artists: [],
    },
  });

  const foldHistoryMlEvent = (
    acc: HistoryMlPriorsCacheEntry,
    row: HistoryMlPlayEventRow,
    clampedTz: number,
    artistById: TrackArtistLookup | undefined,
  ): void => {
    const ts = row.played_at_ms;
    // Check gap from the prior latest play before mutating recentTail so pre-silence
    // attribution uses the exact 90-minute window ending at the gap onset.
    if (acc.latestPlayAtMs !== null) {
      const prevTs = acc.latestPlayAtMs;
      const gapHours = (ts - prevTs) / HISTORY_ML_MS_PER_HOUR;
      if (gapHours >= 5 && gapHours <= 16) {
        // Shift by 6h so late-night gaps stay grouped with the evening that preceded them.
        const shifted = decomposeLocalTime(prevTs - 6 * HISTORY_ML_MS_PER_HOUR, clampedTz);
        const dayKey = `${shifted.year}-${shifted.month}-${shifted.dayOfMonth}`;
        const prevGap = acc.dayLongestGap.get(dayKey);
        if (!prevGap || gapHours > prevGap.gapHours) {
          const preSilenceEvents: Array<HistoryMlGapEvent> = [];
          for (let j = acc.recentTail.length - 1; j >= 0; j -= 1) {
            const tailEvent = acc.recentTail[j]!;
            if (prevTs - tailEvent.playedAtMs > HISTORY_ML_PRE_SILENCE_WINDOW_MS) break;
            preSilenceEvents.push({
              trackId: tailEvent.trackId,
              artistKey: tailEvent.artistKey,
            });
          }
          acc.dayLongestGap.set(dayKey, { gapHours, onsetTs: prevTs, preSilenceEvents });
        }
      }
    }

    const local = decomposeLocalTime(ts, clampedTz);
    const dpIdx = HISTORY_ML_DAYPART_INDEX.get(local.daypart) ?? 0;
    acc.daypartPlays[dpIdx] = (acc.daypartPlays[dpIdx] ?? 0) + 1;
    acc.dayOfWeekPlays[local.dayOfWeek] = (acc.dayOfWeekPlays[local.dayOfWeek] ?? 0) + 1;
    acc.quarterPlays[local.quarter - 1] = (acc.quarterPlays[local.quarter - 1] ?? 0) + 1;

    if (row.track_id !== null) {
      let entry = acc.trackMap.get(row.track_id);
      if (!entry) {
        entry = {
          plays: 0,
          firstPlayedAtMs: ts,
          lastPlayedAtMs: ts,
          daypartPlays: new Array<number>(DAYPARTS.length).fill(0),
          recentExposure: 0,
          recentMomentum: 0,
        };
        acc.trackMap.set(row.track_id, entry);
      }
      const dtHours =
        entry.plays > 0 && ts > entry.lastPlayedAtMs
          ? (ts - entry.lastPlayedAtMs) / HISTORY_ML_MS_PER_HOUR
          : 0;
      entry.recentExposure =
        entry.plays > 0
          ? entry.recentExposure * Math.exp(-dtHours / HISTORY_ML_EXPOSURE_TAU_HOURS) + 1
          : 1;
      entry.recentMomentum =
        entry.plays > 0
          ? entry.recentMomentum * Math.exp(-dtHours / HISTORY_ML_MOMENTUM_TAU_HOURS) + 1
          : 1;
      entry.plays += 1;
      if (ts < entry.firstPlayedAtMs) entry.firstPlayedAtMs = ts;
      if (ts > entry.lastPlayedAtMs) entry.lastPlayedAtMs = ts;
      entry.daypartPlays[dpIdx] = (entry.daypartPlays[dpIdx] ?? 0) + 1;
    }

    // Missing track ids are deleted tracks: fall back to the event snapshot artist, matching
    // LEFT JOIN COALESCE(t.artist, p.artist). Existing-track ids are always in the map at
    // the current catalog generation, and racing snapshots are retried before folding.
    const artist =
      (row.track_id !== null ? artistById?.get(row.track_id) : undefined) ?? row.artist;
    const trimmedArtist = artist.trim();
    const artistKey = trimmedArtist.length > 0 ? trimmedArtist.toLowerCase() : null;
    if (artistKey !== null) {
      const existing = acc.artistMap.get(artistKey);
      if (existing) {
        existing.plays += 1;
        if (ts > existing.lastPlayedAtMs) existing.lastPlayedAtMs = ts;
      } else {
        acc.artistMap.set(artistKey, {
          artist: trimmedArtist,
          plays: 1,
          lastPlayedAtMs: ts,
        });
      }
    }

    acc.totalPlays += 1;
    if (acc.earliestPlayAtMs === null) acc.earliestPlayAtMs = ts;
    acc.latestPlayAtMs = ts;
    if (row.id > acc.lastPlayEventId) acc.lastPlayEventId = row.id;

    acc.recentTail.push({ trackId: row.track_id, artistKey, playedAtMs: ts });
    let pruneCount = 0;
    while (
      pruneCount < acc.recentTail.length &&
      ts - acc.recentTail[pruneCount]!.playedAtMs > HISTORY_ML_PRE_SILENCE_WINDOW_MS
    ) {
      pruneCount += 1;
    }
    if (pruneCount > 0) {
      acc.recentTail.splice(0, pruneCount);
    }
  };

  const buildHistoryMlPriorsResponse = (
    acc: HistoryMlPriorsCacheEntry,
    clampedTz: number,
  ): HistoryMlPriorsResponse => {
    const refTs = acc.latestPlayAtMs ?? 0;
    const silenceOnsetByHour = new Array<number>(24).fill(0);
    const trackPreSilence = new Map<string, number>();
    const artistPreSilence = new Map<string, number>();
    let silenceGapWeight = 0;
    let totalPreSilencePlays = 0;

    for (const gap of acc.dayLongestGap.values()) {
      const ageDays = refTs > gap.onsetTs ? (refTs - gap.onsetTs) / HISTORY_ML_MS_PER_DAY : 0;
      const weight = Math.exp(-ageDays / HISTORY_ML_SILENCE_AGE_TAU_DAYS);
      const localOnset = decomposeLocalTime(gap.onsetTs, clampedTz);
      const h = ((localOnset.hour % 24) + 24) % 24;
      silenceOnsetByHour[h] = (silenceOnsetByHour[h] ?? 0) + 0.6 * weight;
      silenceOnsetByHour[(h + 23) % 24] = (silenceOnsetByHour[(h + 23) % 24] ?? 0) + 0.2 * weight;
      silenceOnsetByHour[(h + 1) % 24] = (silenceOnsetByHour[(h + 1) % 24] ?? 0) + 0.2 * weight;
      silenceGapWeight += weight;

      for (const ev of gap.preSilenceEvents) {
        if (ev.trackId !== null) {
          trackPreSilence.set(ev.trackId, (trackPreSilence.get(ev.trackId) ?? 0) + weight);
        }
        if (ev.artistKey !== null) {
          artistPreSilence.set(ev.artistKey, (artistPreSilence.get(ev.artistKey) ?? 0) + weight);
        }
        totalPreSilencePlays += weight;
      }
    }

    const tracks: Array<HistoryMlTrackPrior> = [];
    for (const [trackId, stat] of acc.trackMap) {
      const tailHours =
        refTs > stat.lastPlayedAtMs ? (refTs - stat.lastPlayedAtMs) / HISTORY_ML_MS_PER_HOUR : 0;
      const decayedExposure =
        stat.recentExposure * Math.exp(-tailHours / HISTORY_ML_EXPOSURE_TAU_HOURS);
      const decayedMomentum =
        stat.recentMomentum * Math.exp(-tailHours / HISTORY_ML_MOMENTUM_TAU_HOURS);
      const preSilencePlays = trackPreSilence.get(trackId) ?? 0;
      const item: {
        trackId: TrackId;
        plays: number;
        firstPlayedAtMs: number;
        lastPlayedAtMs: number;
        daypartPlays: number[];
        recentExposure?: number;
        recentMomentum?: number;
        preSilencePlays?: number;
      } = {
        trackId: trackId as TrackId,
        plays: stat.plays,
        firstPlayedAtMs: stat.firstPlayedAtMs,
        lastPlayedAtMs: stat.lastPlayedAtMs,
        daypartPlays: stat.daypartPlays.slice(),
      };
      if (decayedExposure >= 0.005) item.recentExposure = roundHistoryMl3(decayedExposure);
      if (decayedMomentum >= 0.005) item.recentMomentum = roundHistoryMl3(decayedMomentum);
      if (preSilencePlays >= 0.005) item.preSilencePlays = roundHistoryMl3(preSilencePlays);
      tracks.push(item);
    }
    tracks.sort((a, b) => b.plays - a.plays || b.lastPlayedAtMs - a.lastPlayedAtMs);

    const sortedArtists = Array.from(acc.artistMap, ([artistKey, stat]) => ({ artistKey, stat }))
      .sort((a, b) => b.stat.plays - a.stat.plays || b.stat.lastPlayedAtMs - a.stat.lastPlayedAtMs)
      .slice(0, 500);
    const artists: Array<HistoryMlArtistPrior> = [];
    for (const { artistKey, stat } of sortedArtists) {
      const preSilencePlays = artistPreSilence.get(artistKey) ?? 0;
      const item: {
        artist: string;
        plays: number;
        lastPlayedAtMs: number;
        preSilencePlays?: number;
      } = {
        artist: stat.artist,
        plays: stat.plays,
        lastPlayedAtMs: stat.lastPlayedAtMs,
      };
      if (preSilencePlays >= 0.005) item.preSilencePlays = roundHistoryMl3(preSilencePlays);
      artists.push(item);
    }

    return {
      totalPlays: acc.totalPlays,
      earliestPlayAtMs: acc.earliestPlayAtMs,
      latestPlayAtMs: acc.latestPlayAtMs,
      daypartPlays: acc.daypartPlays.slice(),
      dayOfWeekPlays: acc.dayOfWeekPlays.slice(),
      quarterPlays: acc.quarterPlays.slice(),
      tracks,
      artists,
      ...(silenceGapWeight > 0
        ? {
            silenceOnsetByHour: silenceOnsetByHour.map(roundHistoryMl3),
            silenceGapWeight: roundHistoryMl3(silenceGapWeight),
            totalPreSilencePlays: roundHistoryMl3(totalPreSilencePlays),
          }
        : {}),
    };
  };

  const getHistoryMlPriors = Effect.fn("LibraryStore.getHistoryMlPriors")(function* (
    userId: UserId,
    tzOffsetMin = 0,
  ) {
    const clampedTz = Math.max(-840, Math.min(840, Math.trunc(tzOffsetMin)));
    const cacheKey = `${userId}\0${clampedTz}`;
    let revision = yield* syncCatalogRevision();
    const existing = readCacheEntry(cachedHistoryMlPriors, cacheKey);
    if (existing !== undefined && !existing.dirty) {
      return existing.response;
    }

    if (existing !== undefined && existing.dirty) {
      const generation = statsGeneration;
      // NOT INDEXED forces a rowid range seek on INTEGER PRIMARY KEY even before ANALYZE.
      const deltaRows = yield* reader<HistoryMlPlayEventRow>`
        SELECT
          p.id,
          p.track_id,
          p.artist,
          p.played_at_ms
        FROM play_events p NOT INDEXED
        WHERE p.user_id = ${userId} AND p.id > ${existing.lastPlayEventId} AND p.played_at_ms > 0
        ORDER BY p.id ASC
      `;
      if (generation === statsGeneration) {
        if (deltaRows.length === 0) {
          existing.dirty = false;
          return existing.response;
        }
        let monotonic = true;
        let prevTs = existing.latestPlayAtMs;
        for (const row of deltaRows) {
          if (prevTs !== null && row.played_at_ms < prevTs) {
            monotonic = false;
            break;
          }
          prevTs = row.played_at_ms;
        }
        if (monotonic) {
          const artistSnapshot = yield* loadConsistentTrackArtistSnapshotForRows(deltaRows);
          const revisionAfter = yield* readCatalogRevision();
          if (revisionAfter !== revision) {
            noteCatalogRevision(revisionAfter);
            revision = revisionAfter;
          } else if (
            generation === statsGeneration &&
            (artistSnapshot === undefined || artistSnapshot.generation === catalogCountsGeneration)
          ) {
            for (const row of deltaRows) {
              foldHistoryMlEvent(existing, row, clampedTz, artistSnapshot?.artists);
            }
            existing.response = buildHistoryMlPriorsResponse(existing, clampedTz);
            existing.dirty = false;
            return existing.response;
          }
        }
      }
    }

    // Untraced helper: internal snapshot read covered by getHistoryMlPriors span.
    const readColdHistoryMlInput = Effect.fnUntraced(function* (expectedRevision: number) {
      const generation = statsGeneration;
      const rows = yield* reader<HistoryMlPlayEventRow>`
        SELECT
          p.id,
          p.track_id,
          p.artist,
          p.played_at_ms
        FROM play_events p
        WHERE p.user_id = ${userId} AND p.played_at_ms > 0
        ORDER BY p.played_at_ms ASC, p.id ASC
      `;
      const artistSnapshot =
        rows.length > 0 ? yield* loadConsistentTrackArtistSnapshotForRows(rows) : undefined;
      const revisionAfter = yield* readCatalogRevision();
      if (revisionAfter !== expectedRevision) {
        noteCatalogRevision(revisionAfter);
      }
      const consistent =
        revisionAfter === expectedRevision &&
        generation === statsGeneration &&
        (artistSnapshot === undefined || artistSnapshot.generation === catalogCountsGeneration);
      return { rows, artistSnapshot, revisionAfter, consistent };
    });
    let cold = yield* readColdHistoryMlInput(revision);
    if (!cold.consistent) {
      revision = cold.revisionAfter;
      cold = yield* readColdHistoryMlInput(revision);
    }

    const acc = createEmptyHistoryMlAcc();
    const artistById = cold.artistSnapshot?.artists;
    for (const row of cold.rows) {
      foldHistoryMlEvent(acc, row, clampedTz, artistById);
    }
    const response = buildHistoryMlPriorsResponse(acc, clampedTz);
    acc.response = response;
    if (cold.consistent) {
      writeCacheEntry(cachedHistoryMlPriors, cacheKey, acc, MAX_HISTORY_ML_PRIOR_CACHE_ENTRIES);
    }
    return response;
  }, storeError("LibraryStore.getHistoryMlPriors"));

  const applyMutation = Effect.fn("LibraryStore.applyMutation")(function* (
    userId: UserId,
    envelope: MutationEnvelope,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const applied = yield* writer.withTransaction(
      Effect.gen(function* () {
        const existing = yield* writer`
          SELECT result_cursor
          FROM applied_mutations
          WHERE mutation_id = ${envelope.mutationId} AND user_id = ${userId}
          LIMIT 1
        `.pipe(Effect.flatMap(decodeAppliedMutationRows));
        if (existing[0] !== undefined) {
          let queueRevision: number | undefined;
          let queueMembershipRevision: number | undefined;
          if (envelope.mutation._tag === "Queue") {
            const qRows = yield* writer`
              SELECT revision, membership_revision
              FROM playback_queues
              WHERE user_id = ${userId}
              LIMIT 1
            `.pipe(Effect.flatMap(decodeQueueRevisionRows));
            const qRow = qRows[0];
            queueRevision = qRow?.revision ?? 0;
            queueMembershipRevision =
              qRow !== undefined
                ? qRow.membership_revision > 0
                  ? qRow.membership_revision
                  : qRow.revision
                : 0;
          }
          return {
            receipt: MutationReceipt.make({
              mutationId: envelope.mutationId,
              applied: false,
              cursor: SyncCursor.make(existing[0].result_cursor),
              ...(queueRevision !== undefined ? { queueRevision } : {}),
              ...(queueMembershipRevision !== undefined ? { queueMembershipRevision } : {}),
            }),
          } satisfies AppliedMutationResult;
        }

        if (envelope.mutation._tag === "Favorite") {
          const { trackId, favorite } = envelope.mutation.mutation;
          const updatedAtMs = yield* setFavoriteTrackTx(userId, trackId, favorite, now);
          const cursorValue = yield* writeFavoriteToggledEvent(
            userId,
            trackId,
            favorite,
            updatedAtMs,
            now,
          );
          const cursor = SyncCursor.make(cursorValue);
          yield* writer`
            INSERT INTO applied_mutations (mutation_id, user_id, result_cursor, created_at_ms)
            VALUES (${envelope.mutationId}, ${userId}, ${cursor}, ${now})
          `;
          return {
            receipt: MutationReceipt.make({
              mutationId: envelope.mutationId,
              applied: true,
              cursor,
            }),
            favoriteDelta: {
              trackId,
              favorite,
              updatedAtMs,
            },
          } satisfies AppliedMutationResult;
        }

        if (envelope.mutation._tag === "Queue") {
          const queueMutation = envelope.mutation.mutation;
          if (queueMutation._tag === "UpdatePlaybackState") {
            const result = yield* updatePlaybackStateTx(userId, queueMutation.input, now);
            yield* writer`
              INSERT INTO applied_mutations (mutation_id, user_id, result_cursor, created_at_ms)
              VALUES (${envelope.mutationId}, ${userId}, ${result.cursor}, ${now})
            `;
            return {
              receipt: MutationReceipt.make({
                mutationId: envelope.mutationId,
                applied: result.applied,
                cursor: result.cursor,
                queueRevision: result.statePatch.revision,
                queueMembershipRevision: result.statePatch.membershipRevision,
              }),
              ...(result.applied
                ? { queueStatePatch: result.statePatch }
                : { queue: result.queue }),
            } satisfies AppliedMutationResult;
          }
          const result = yield* replaceQueueTx(userId, queueMutation.input, now);
          yield* writer`
            INSERT INTO applied_mutations (mutation_id, user_id, result_cursor, created_at_ms)
            VALUES (${envelope.mutationId}, ${userId}, ${result.cursor}, ${now})
          `;
          return {
            receipt: MutationReceipt.make({
              mutationId: envelope.mutationId,
              applied: true,
              cursor: result.cursor,
              queueRevision: result.queue.revision,
              queueMembershipRevision: result.queue.membershipRevision ?? result.queue.revision,
            }),
            queue: result.queue,
          } satisfies AppliedMutationResult;
        }

        const histInput = envelope.mutation.mutation.input;
        const { entry, cursor } = yield* recordPlayTx(
          userId,
          histInput.trackId,
          histInput.playedAtMs ?? now,
          Math.max(0, Math.floor(histInput.positionMs)),
          "grace",
          false,
          now,
        );
        yield* writer`
          INSERT INTO applied_mutations (mutation_id, user_id, result_cursor, created_at_ms)
          VALUES (${envelope.mutationId}, ${userId}, ${cursor}, ${now})
        `;
        return {
          receipt: MutationReceipt.make({
            mutationId: envelope.mutationId,
            applied: true,
            cursor,
          }),
          historyEntry: entry,
        } satisfies AppliedMutationResult;
      }),
    );
    if (applied.receipt.applied) {
      if (applied.historyEntry !== undefined) {
        invalidatePlayStats();
      } else if (envelope.mutation._tag === "Favorite") {
        invalidateTasteProfiles();
        favoritesGeneration += 1;
      } else if (envelope.mutation._tag === "Queue") {
        queueGeneration += 1;
      }
    }
    return applied;
  }, storeError("LibraryStore.applyMutation"));

  const getUserSyncCursor = Effect.fn("LibraryStore.getUserSyncCursor")(function* (userId: UserId) {
    return SyncCursor.make(yield* readMaxSyncCursor(reader, userId));
  }, storeError("LibraryStore.getUserSyncCursor"));

  const listSyncEvents = Effect.fn("LibraryStore.listSyncEvents")(function* (
    userId: UserId,
    fromCursor: number,
    limit = 100,
    options?: { readonly favoriteEvents?: "snapshot" | "delta" | undefined },
  ) {
    const safeFrom = clampOffset(fromCursor);
    const clampedLimit = clampLimit(limit, 2000);
    const favoriteEventsMode = options?.favoriteEvents ?? "snapshot";
    const serverMaxCursor = SyncCursor.make(yield* readMaxSyncCursor(reader, userId));
    const rows = yield* reader`
      SELECT cursor, event_tag, entity_id, user_id, payload_json
      FROM (
        SELECT cursor, event_tag, entity_id, user_id, payload_json
        FROM sync_events INDEXED BY idx_sync_events_user_cursor_order
        WHERE user_id IS NULL
          AND cursor > ${safeFrom}
          AND cursor <= ${serverMaxCursor}
        ORDER BY cursor ASC
        LIMIT ${clampedLimit + 1}
      )
      UNION ALL
      SELECT cursor, event_tag, entity_id, user_id, payload_json
      FROM (
        SELECT cursor, event_tag, entity_id, user_id, payload_json
        FROM sync_events
        WHERE user_id = ${userId}
          AND cursor > ${safeFrom}
          AND cursor <= ${serverMaxCursor}
        ORDER BY cursor ASC
        LIMIT ${clampedLimit + 1}
      )
      ORDER BY cursor ASC
      LIMIT ${clampedLimit + 1}
    `.pipe(Effect.flatMap(decodeFullSyncEventRows));

    const hasMore = rows.length > clampedLimit;
    const page = hasMore ? rows.slice(0, clampedLimit) : rows;
    let cursor = safeFrom;

    const latestTrackEventById = new Map<
      string,
      { readonly cursor: number; readonly tag: string }
    >();
    const latestMemoryEventById = new Map<
      string,
      { readonly cursor: number; readonly tag: string }
    >();
    const pendingQueueByUser = new Map<
      string,
      | {
          readonly kind: "full";
          readonly cursor: SyncCursor;
          readonly queue: PlaybackQueueState;
        }
      | {
          readonly kind: "patch";
          readonly cursor: SyncCursor;
          readonly state: PlaybackQueueStatePatch;
        }
    >();
    const queueEventByCursor = new Map<number, SyncEvent>();
    const latestFavoriteEventByUser = new Map<
      string,
      {
        readonly cursor: number;
        readonly tag: "FavoritesChanged" | "FavoriteToggled";
        readonly payloadJson: string | null;
      }
    >();
    const latestFavoriteCursorByUser = new Map<string, number>();
    const latestHistoryCursorByUserTrack = new Map<string, number>();
    for (const row of page) {
      cursor = row.cursor;
      if (row.event_tag === "TrackUpserted" || row.event_tag === "TrackRemoved") {
        latestTrackEventById.set(row.entity_id, { cursor: row.cursor, tag: row.event_tag });
      } else if (row.event_tag === "MemoryRecorded" || row.event_tag === "MemoryDeleted") {
        latestMemoryEventById.set(row.entity_id, { cursor: row.cursor, tag: row.event_tag });
      } else if (row.event_tag === "QueueChanged" && row.payload_json !== null) {
        const eventUserId = row.user_id ?? userId;
        const queue = yield* decodeQueuePayload(row.payload_json);
        pendingQueueByUser.set(eventUserId, {
          kind: "full",
          cursor: SyncCursor.make(row.cursor),
          queue,
        });
      } else if (row.event_tag === "QueueStateChanged" && row.payload_json !== null) {
        const eventUserId = row.user_id ?? userId;
        const state = yield* decodeQueueStatePatchPayload(row.payload_json);
        const evCursor = SyncCursor.make(row.cursor);
        const prev = pendingQueueByUser.get(eventUserId);
        if (prev?.kind === "full") {
          const prevMembership = prev.queue.membershipRevision ?? prev.queue.revision;
          if (prevMembership === state.membershipRevision) {
            pendingQueueByUser.set(eventUserId, {
              kind: "full",
              cursor: evCursor,
              queue: {
                userId: prev.queue.userId,
                trackIds: prev.queue.trackIds,
                currentIndex: state.currentIndex,
                positionMs: state.positionMs,
                isPlaying: state.isPlaying,
                revision: state.revision,
                membershipRevision: state.membershipRevision,
                updatedAtMs: state.updatedAtMs,
              },
            });
          } else {
            queueEventByCursor.set(prev.cursor, {
              _tag: "QueueChanged",
              cursor: prev.cursor,
              queue: prev.queue,
            });
            pendingQueueByUser.set(eventUserId, {
              kind: "patch",
              cursor: evCursor,
              state,
            });
          }
        } else {
          pendingQueueByUser.set(eventUserId, {
            kind: "patch",
            cursor: evCursor,
            state,
          });
        }
      } else if (row.event_tag === "FavoritesChanged" || row.event_tag === "FavoriteToggled") {
        latestFavoriteEventByUser.set(row.user_id ?? userId, {
          cursor: row.cursor,
          tag: row.event_tag,
          payloadJson: row.payload_json,
        });
      } else if (row.event_tag === "HistoryChanged" && row.payload_json !== null) {
        const eventUserId = row.user_id ?? userId;
        latestHistoryCursorByUserTrack.set(`${eventUserId}\0${row.entity_id}`, row.cursor);
      }
    }

    for (const pending of pendingQueueByUser.values()) {
      if (pending.kind === "full") {
        queueEventByCursor.set(pending.cursor, {
          _tag: "QueueChanged",
          cursor: pending.cursor,
          queue: pending.queue,
        });
      } else {
        queueEventByCursor.set(pending.cursor, {
          _tag: "QueueStateChanged",
          cursor: pending.cursor,
          state: pending.state,
        });
      }
    }

    const trackUpsertIds: Array<string> = [];
    for (const [trackId, info] of latestTrackEventById.entries()) {
      if (info.tag === "TrackUpserted") {
        trackUpsertIds.push(trackId);
      }
    }

    const tracksById = new Map<string, Track>();
    if (trackUpsertIds.length > 0) {
      const placeholders = trackUpsertIds.map(() => "?").join(", ");
      const trackRows = yield* reader
        .unsafe(`SELECT ${TRACK_COLUMNS} FROM tracks WHERE id IN (${placeholders})`, trackUpsertIds)
        .pipe(Effect.flatMap(decodeTrackRows));
      const decodedTracks = trackRows.map(rowToTrack);
      for (const track of decodedTracks) {
        tracksById.set(track.id, track);
      }
    }

    const memoryRecordIds: Array<string> = [];
    for (const [memoryId, info] of latestMemoryEventById.entries()) {
      if (info.tag === "MemoryRecorded") {
        memoryRecordIds.push(memoryId);
      }
    }

    const memoriesById = new Map<string, MusicMemory>();
    if (memoryRecordIds.length > 0) {
      const placeholders = memoryRecordIds.map(() => "?").join(", ");
      const memoryRows = yield* reader
        .unsafe(
          `SELECT id, user_id, track_id, recognized_title, recognized_artist, heard_at_ms, place_label, note, source
           FROM music_memories
           WHERE user_id = ? AND id IN (${placeholders})`,
          [userId, ...memoryRecordIds],
        )
        .pipe(Effect.flatMap(decodeMemoryRows));
      for (const mRow of memoryRows) {
        const memory = rowToMusicMemory(mRow);
        memoriesById.set(memory.id, memory);
      }
    }

    const events: Array<SyncEvent> = [];
    for (const row of page) {
      const evCursor = SyncCursor.make(row.cursor);
      if (row.event_tag === "TrackUpserted") {
        if (latestTrackEventById.get(row.entity_id)?.cursor === row.cursor) {
          const track = tracksById.get(row.entity_id);
          if (track !== undefined) {
            events.push({ _tag: "TrackUpserted", cursor: evCursor, track });
          }
        }
      } else if (row.event_tag === "TrackRemoved") {
        if (latestTrackEventById.get(row.entity_id)?.cursor === row.cursor) {
          events.push({
            _tag: "TrackRemoved",
            cursor: evCursor,
            trackId: row.entity_id as TrackId,
          });
        }
      } else if (row.event_tag === "MemoryRecorded") {
        if (latestMemoryEventById.get(row.entity_id)?.cursor === row.cursor) {
          const memory = memoriesById.get(row.entity_id);
          if (memory !== undefined) {
            events.push({ _tag: "MemoryRecorded", cursor: evCursor, memory });
          }
        }
      } else if (row.event_tag === "MemoryDeleted") {
        if (latestMemoryEventById.get(row.entity_id)?.cursor === row.cursor) {
          events.push({
            _tag: "MemoryDeleted",
            cursor: evCursor,
            memoryId: row.entity_id as MemoryId,
          });
        }
      } else if (row.event_tag === "PlaylistsChanged" && row.payload_json !== null) {
        events.push({
          _tag: "PlaylistsChanged",
          cursor: evCursor,
          userId,
          playlists: yield* decodePlaylistsPayload(row.payload_json),
        });
      } else if (row.event_tag === "FavoritesChanged" || row.event_tag === "FavoriteToggled") {
        const eventUserId = row.user_id ?? userId;
        if (favoriteEventsMode === "snapshot") {
          const latest = latestFavoriteEventByUser.get(eventUserId);
          if (latest?.cursor === row.cursor) {
            let latestFavoriteCursor = latestFavoriteCursorByUser.get(eventUserId);
            if (latestFavoriteCursor === undefined) {
              const latestRows = yield* reader<{ readonly cursor: number }>`
                SELECT COALESCE(MAX(cursor), 0) AS cursor
                FROM sync_events
                WHERE user_id = ${eventUserId}
                  AND event_tag IN ('FavoritesChanged', 'FavoriteToggled')
              `.pipe(Effect.flatMap(decodeCursorRows));
              latestFavoriteCursor = latestRows[0]?.cursor ?? 0;
              latestFavoriteCursorByUser.set(eventUserId, latestFavoriteCursor);
            }
            if (latestFavoriteCursor === row.cursor) {
              if (latest.tag === "FavoritesChanged") {
                if (latest.payloadJson !== null) {
                  const trackIds = yield* decodeTrackIdsPayload(latest.payloadJson);
                  events.push({
                    _tag: "FavoritesChanged",
                    cursor: evCursor,
                    userId: eventUserId as UserId,
                    trackIds,
                  });
                }
              } else {
                const favoriteRows = yield* reader<{ readonly track_id: string }>`
                  SELECT track_id
                  FROM favorite_tracks
                  WHERE user_id = ${eventUserId}
                  ORDER BY created_at_ms DESC
                `;
                events.push({
                  _tag: "FavoritesChanged",
                  cursor: evCursor,
                  userId: eventUserId as UserId,
                  trackIds: favoriteRows.map((favoriteRow) => TrackId.make(favoriteRow.track_id)),
                });
              }
            }
          }
        } else if (row.event_tag === "FavoritesChanged") {
          if (row.payload_json !== null) {
            const trackIds = yield* decodeTrackIdsPayload(row.payload_json);
            events.push({
              _tag: "FavoritesChanged",
              cursor: evCursor,
              userId: eventUserId as UserId,
              trackIds,
            });
          }
        } else {
          if (row.entity_id.length === 0 || row.payload_json === null) {
            return yield* new LibraryStoreError({
              operation: "decodeFavoriteToggledPayload",
              cause: new TypeError("Invalid FavoriteToggled payload."),
            });
          }
          const payload = yield* decodeFavoriteToggledPayload(row.payload_json);
          events.push({
            _tag: "FavoriteToggled",
            cursor: evCursor,
            userId: eventUserId as UserId,
            trackId: row.entity_id as TrackId,
            favorite: payload.favorite,
            updatedAtMs: payload.updatedAtMs,
          });
        }
      } else if (row.event_tag === "QueueChanged" || row.event_tag === "QueueStateChanged") {
        const queueEvent = queueEventByCursor.get(row.cursor);
        if (queueEvent !== undefined) {
          events.push(queueEvent);
        }
      } else if (row.event_tag === "HistoryChanged" && row.payload_json !== null) {
        const eventUserId = row.user_id ?? userId;
        if (latestHistoryCursorByUserTrack.get(`${eventUserId}\0${row.entity_id}`) === row.cursor) {
          const entry = yield* decodeHistoryEntryPayload(row.payload_json);
          events.push({
            _tag: "HistoryChanged",
            cursor: evCursor,
            userId: eventUserId as UserId,
            entry,
          });
        }
      }
    }

    return {
      fromCursor: SyncCursor.make(safeFrom),
      cursor: SyncCursor.make(cursor),
      serverMaxCursor,
      hasMore,
      events,
    };
  }, storeError("LibraryStore.listSyncEvents"));

  const stats = Effect.fn("LibraryStore.stats")(function* (capturedCursor?: SyncCursor) {
    let catalogCounts = cachedCatalogCounts;
    if (catalogCounts === undefined) {
      const generationBefore = catalogCountsGeneration;
      const rows = yield* reader`
        SELECT
          (SELECT count(*) FROM tracks) AS track_count,
          count(DISTINCT album) AS album_count,
          count(DISTINCT artist) AS artist_count
        FROM album_summary
      `.pipe(Effect.flatMap(decodeCatalogStatsRows));
      const row = rows[0];
      catalogCounts = {
        trackCount: row?.track_count ?? 0,
        albumCount: row?.album_count ?? 0,
        artistCount: row?.artist_count ?? 0,
      };
      if (catalogCountsGeneration === generationBefore) {
        cachedCatalogCounts = catalogCounts;
      }
    }
    let memoryCount = cachedMemoryCount;
    if (memoryCount === undefined) {
      const generationBefore = memoryCountGeneration;
      const rows = yield* reader`
        SELECT count(*) AS memory_count FROM music_memories
      `.pipe(Effect.flatMap(decodeMemoryCountRows));
      memoryCount = rows[0]?.memory_count ?? 0;
      if (memoryCountGeneration === generationBefore) {
        cachedMemoryCount = memoryCount;
      }
    }
    const syncCursor = capturedCursor ?? SyncCursor.make(yield* readMaxSyncCursor(reader));
    return LibraryStats.make({
      trackCount: catalogCounts.trackCount,
      albumCount: catalogCounts.albumCount,
      artistCount: catalogCounts.artistCount,
      memoryCount,
      syncCursor,
    });
  }, storeError("LibraryStore.stats"));

  return LibraryStore.of({
    environmentId,
    upsertTrack,
    upsertTrackBatch,
    searchTracks,
    getTrack,
    getTracksByIds,
    getTrackFile,
    getTrackMetadataVerification,
    setTrackMetadataVerification,
    applyTrackMetadataUpdate,
    updateTrackCover,
    listTrackIndex,
    listIgnoredTrackPaths,
    getTrackIndexByFilePath,
    listTrackIndexByFilePathPrefix,
    removeTrackById,
    removeTrackBatch,
    transferFavoritesAndRemoveTrack,
    upsertLyrics,
    listProviderEnvironment,
    replaceProviderEnvironment,
    upsertLyricsAndMarkTrack,
    listTracksMissingLyrics,
    getLyrics,
    getLyricsEntry,
    upsertCover,
    replaceCover,
    setCoverDimensions,
    setCoverDimensionsBatch,
    readCoverHeader,
    markCoverOptimizeAttempted,
    recordCoverOptimizeFailure,
    listOptimizableCoverHashes,
    getPendingCoverOptimization,
    listPendingCoverOptimizations,
    deleteOrphanedCovers,
    propagateAlbumCovers,
    reclaimFreeSpace,
    compactStorage,
    getCover,
    getCoverMeta,
    getCoverCacheStats,
    getStatsGeneration,
    getCatalogGeneration: () => catalogCountsGeneration,
    getFavoritesGeneration: () => favoritesGeneration,
    getMemoryGeneration: () => memoryCountGeneration,
    getQueueGeneration: () => queueGeneration,
    getMaxPlayEventId,
    getGlobalSyncCursor,
    syncDelta,
    listArtists,
    findExistingArtists,
    listAlbums,
    findTrackByTitleArtist,
    listTracksByAlbum,
    listTracksByArtist,
    getArtistMetadataCache,
    setArtistMetadataCache,
    getAlbumMetadataCache,
    setAlbumMetadataCache,
    upsertUser,
    getUserMutationEpoch: () => userMutationEpoch,
    getApiTokenMutationEpoch: () => apiTokenMutationEpoch,
    getUserByUsername,
    getQueue,
    saveQueue,
    updatePlaybackState,
    listPlaylists,
    importYoutubeMusic,
    listFavorites,
    listFavoriteEntries,
    setFavorite,
    createApiToken,
    listApiTokens,
    revokeApiToken,
    findUserByTokenHash,
    revokeApiTokenByHash,
    createMobileAuthCode,
    consumeMobileAuthCode,
    createDevicePairCode,
    approveDevicePairCode,
    pollDevicePairCode,
    createWsTicket,
    consumeWsTicket,
    createStreamTicket,
    resolveStreamTicket,
    deleteExpiredStreamTickets,
    matchSong,
    importShazam,
    recordMemory,
    listMemories,
    findRecentListenMemory,
    deleteMemory,
    recordPlay,
    recordPlayBatch,
    listHistory,
    getListeningStats,
    exportPlayEvents,
    getHistoryMlPriors,
    getFederatedModel,
    submitFederatedModelUpdate,
    getUserTasteProfile,
    applyMutation,
    listSyncEvents,
    getUserSyncCursor,
    stats,
  });
});

export const layer = Layer.effect(LibraryStore, make);

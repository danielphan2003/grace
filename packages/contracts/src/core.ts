import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

export * from "./youtubeMusic.ts";
export const TrackId = Schema.NonEmptyString.pipe(Schema.brand("TrackId"));
export type TrackId = typeof TrackId.Type;

export const AlbumId = Schema.NonEmptyString.pipe(Schema.brand("AlbumId"));
export type AlbumId = typeof AlbumId.Type;

export const ArtistId = Schema.NonEmptyString.pipe(Schema.brand("ArtistId"));
export type ArtistId = typeof ArtistId.Type;

export const UserId = Schema.NonEmptyString.pipe(Schema.brand("UserId"));
export type UserId = typeof UserId.Type;

export const MemoryId = Schema.NonEmptyString.pipe(Schema.brand("MemoryId"));
export type MemoryId = typeof MemoryId.Type;

export const SyncCursor = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));
export type SyncCursor = typeof SyncCursor.Type;

export const AudioCodec = Schema.Literals(["flac", "opus", "aac", "mp3", "alac", "wav"]);
export type AudioCodec = typeof AudioCodec.Type;

export const LyricsFormat = Schema.Literals(["ttml", "elrc", "lrc", "plain"]);
export type LyricsFormat = typeof LyricsFormat.Type;

export const LyricsTimingSource = Schema.Literals(["provider", "aligned"]);
export type LyricsTimingSource = typeof LyricsTimingSource.Type;

export const Track = Schema.Struct({
  id: TrackId,
  title: Schema.NonEmptyString,
  artist: Schema.NonEmptyString,
  artists: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  album: Schema.NonEmptyString,
  trackNumber: Schema.optionalKey(Schema.Int),
  discNumber: Schema.optionalKey(Schema.Int),
  durationMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  sizeBytes: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  sampleRateHz: Schema.optionalKey(Schema.Int),
  bitDepth: Schema.optionalKey(Schema.Int),
  bitrateKbps: Schema.optionalKey(Schema.Int),
  codec: AudioCodec,
  replayGainTrackDb: Schema.optionalKey(Schema.Finite),
  replayGainAlbumDb: Schema.optionalKey(Schema.Finite),
  replayGainTrackPeak: Schema.optionalKey(Schema.Finite),
  replayGainAlbumPeak: Schema.optionalKey(Schema.Finite),
  hasLyrics: Schema.Boolean,
  lyricsFormat: Schema.optionalKey(LyricsFormat),
  coverHash: Schema.optionalKey(Schema.NonEmptyString),
  updatedAtMs: Schema.Int,
  audioUpdatedAtMs: Schema.optionalKey(Schema.Int),
});
export interface Track extends Schema.Schema.Type<typeof Track> {}

export const LyricWordPart = Schema.Struct({
  startMs: Schema.Int,
  endMs: Schema.Int,
  text: Schema.String,
});
export interface LyricWordPart extends Schema.Schema.Type<typeof LyricWordPart> {}

export const LyricWord = Schema.Struct({
  startMs: Schema.Int,
  endMs: Schema.Int,
  text: Schema.String,
  spaceBefore: Schema.optionalKey(Schema.Boolean),
  parts: Schema.optionalKey(Schema.Array(LyricWordPart)),
  romanization: Schema.optionalKey(Schema.String),
});
export interface LyricWord extends Schema.Schema.Type<typeof LyricWord> {}

export const LyricVoice = Schema.Literals(["lead", "duet", "background"]);
export type LyricVoice = typeof LyricVoice.Type;

export const LyricLine = Schema.Struct({
  startMs: Schema.Int,
  endMs: Schema.Int,
  text: Schema.String,
  romanization: Schema.optionalKey(Schema.String),
  translation: Schema.optionalKey(Schema.String),
  translations: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  voice: LyricVoice,
  words: Schema.Array(LyricWord),
});
export interface LyricLine extends Schema.Schema.Type<typeof LyricLine> {}

export const LyricsDocument = Schema.Struct({
  trackId: TrackId,
  format: LyricsFormat,
  language: Schema.optionalKey(Schema.NonEmptyString),
  timingSource: Schema.optionalKey(LyricsTimingSource),
  lines: Schema.Array(LyricLine),
});
export interface LyricsDocument extends Schema.Schema.Type<typeof LyricsDocument> {}

export const MemorySource = Schema.Literals(["listen", "playback"]);
export type MemorySource = typeof MemorySource.Type;

export const MusicMemory = Schema.Struct({
  id: MemoryId,
  userId: UserId,
  trackId: Schema.optionalKey(TrackId),
  recognizedTitle: Schema.NonEmptyString,
  recognizedArtist: Schema.NonEmptyString,
  heardAtMs: Schema.Int,
  placeLabel: Schema.optionalKey(Schema.NonEmptyString),
  note: Schema.optionalKey(Schema.String),
  source: MemorySource,
});
export interface MusicMemory extends Schema.Schema.Type<typeof MusicMemory> {}

export const CreateMusicMemoryInput = Schema.Struct({
  trackId: Schema.optionalKey(TrackId),
  recognizedTitle: Schema.NonEmptyString,
  recognizedArtist: Schema.NonEmptyString,
  heardAtMs: Schema.optionalKey(Schema.Int),
  placeLabel: Schema.optionalKey(Schema.NonEmptyString),
  note: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(MemorySource),
});
export interface CreateMusicMemoryInput extends Schema.Schema.Type<typeof CreateMusicMemoryInput> {}

export const ShazamImportInput = Schema.Struct({
  csv: Schema.NonEmptyString,
});
export interface ShazamImportInput extends Schema.Schema.Type<typeof ShazamImportInput> {}

export const ShazamImportReport = Schema.Struct({
  rows: Schema.Int,
  invalid: Schema.Int,
  duplicates: Schema.Int,
  matched: Schema.Int,
  withLocation: Schema.Int,
  existing: Schema.Int,
  pending: Schema.Int,
  imported: Schema.Int,
});
export interface ShazamImportReport extends Schema.Schema.Type<typeof ShazamImportReport> {}

export const IdentifySongInput = Schema.Struct({
  audioBase64: Schema.NonEmptyString,
  mimeType: Schema.NonEmptyString,
  saveMemory: Schema.optionalKey(Schema.Boolean),
});
export interface IdentifySongInput extends Schema.Schema.Type<typeof IdentifySongInput> {}

export const IdentifySongResponse = Schema.Struct({
  song: Schema.NullOr(
    Schema.Struct({
      title: Schema.NonEmptyString,
      artist: Schema.NonEmptyString,
      providerId: Schema.NonEmptyString,
      album: Schema.optionalKey(Schema.String),
      durationMs: Schema.optionalKey(Schema.Int),
      artworkUrl: Schema.optionalKey(Schema.String),
      isrc: Schema.optionalKey(Schema.String),
      confidence: Schema.optionalKey(Schema.Number),
      externalId: Schema.optionalKey(Schema.String),
    }),
  ),
  track: Schema.optionalKey(Track),
  memory: Schema.optionalKey(MusicMemory),
});
export interface IdentifySongResponse extends Schema.Schema.Type<typeof IdentifySongResponse> {}

export const MusicMemoriesResponse = Schema.Struct({
  memories: Schema.Array(MusicMemory),
});
export interface MusicMemoriesResponse extends Schema.Schema.Type<typeof MusicMemoriesResponse> {}

export const SimilarTracksSource = Schema.Literals(["audiomuse", "fallback"]);
export type SimilarTracksSource = typeof SimilarTracksSource.Type;

export const SimilarTracksResponse = Schema.Struct({
  seedTrackId: TrackId,
  source: SimilarTracksSource,
  tracks: Schema.Array(Track),
});
export interface SimilarTracksResponse extends Schema.Schema.Type<typeof SimilarTracksResponse> {}

export const ArtistReleaseType = Schema.Literals(["album", "ep", "single"]);
export type ArtistReleaseType = typeof ArtistReleaseType.Type;

export const ArtistTopSong = Schema.Struct({
  title: Schema.NonEmptyString,
  album: Schema.optionalKey(Schema.String),
  durationMs: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
  coverUrl: Schema.optionalKey(Schema.String),
  inLibrary: Schema.Boolean,
  libraryTrackId: Schema.optionalKey(TrackId),
});
export interface ArtistTopSong extends Schema.Schema.Type<typeof ArtistTopSong> {}

export const ArtistDiscographyRelease = Schema.Struct({
  title: Schema.NonEmptyString,
  year: Schema.optionalKey(Schema.Int),
  type: ArtistReleaseType,
  trackCount: Schema.optionalKey(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
  coverUrl: Schema.optionalKey(Schema.String),
  inLibrary: Schema.Boolean,
  libraryAlbumKey: Schema.optionalKey(Schema.String),
});
export interface ArtistDiscographyRelease extends Schema.Schema.Type<
  typeof ArtistDiscographyRelease
> {}

export const SimilarArtistSummary = Schema.Struct({
  name: Schema.NonEmptyString,
  avatarUrl: Schema.optionalKey(Schema.String),
  inLibrary: Schema.Boolean,
});
export interface SimilarArtistSummary extends Schema.Schema.Type<typeof SimilarArtistSummary> {}

export const ArtistDetailResponse = Schema.Struct({
  name: Schema.NonEmptyString,
  portraitUrl: Schema.optionalKey(Schema.String),
  bio: Schema.optionalKey(Schema.String),
  origin: Schema.optionalKey(Schema.String),
  activeSince: Schema.optionalKey(Schema.String),
  monthlyListeners: Schema.optionalKey(Schema.String),
  genres: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  topSongs: Schema.Array(ArtistTopSong),
  discography: Schema.Array(ArtistDiscographyRelease),
  similarArtists: Schema.Array(SimilarArtistSummary),
  fetchedAtMs: Schema.optionalKey(Schema.Int),
});
export interface ArtistDetailResponse extends Schema.Schema.Type<typeof ArtistDetailResponse> {}

export const AlbumMetadataResponse = Schema.Struct({
  artist: Schema.NonEmptyString,
  album: Schema.NonEmptyString,
  releaseDate: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  coverUrl: Schema.optionalKey(Schema.String),
  fetchedAtMs: Schema.optionalKey(Schema.Int),
});
export interface AlbumMetadataResponse extends Schema.Schema.Type<typeof AlbumMetadataResponse> {}

export const MetadataReleaseType = Schema.Literals([
  "album",
  "ep",
  "single",
  "soundtrack",
  "compilation",
]);
export type MetadataReleaseType = typeof MetadataReleaseType.Type;

export const MetadataCandidateSource = Schema.Literals([
  "itunes",
  "deezer",
  "musicbrainz",
  "youtube",
]);
export type MetadataCandidateSource = typeof MetadataCandidateSource.Type;

const RawMetadataCandidate = Schema.Struct({
  id: Schema.NonEmptyString,
  source: MetadataCandidateSource,
  title: Schema.NonEmptyString,
  artist: Schema.NonEmptyString,
  album: Schema.String,
  albumArtist: Schema.String,
  releaseYear: Schema.optionalKey(Schema.Int),
  trackNumber: Schema.optionalKey(Schema.Int),
  discNumber: Schema.optionalKey(Schema.Int),
  durationMs: Schema.optionalKey(Schema.Int),
  releaseType: MetadataReleaseType,
  isCompilation: Schema.Boolean,
  isDeluxe: Schema.Boolean,
  artworkUrl: Schema.optionalKey(Schema.String),
  artworkThumbUrl: Schema.optionalKey(Schema.String),
  score: Schema.Finite,
});

const NormalizedMetadataCandidate = Schema.Struct({
  id: Schema.NonEmptyString,
  source: MetadataCandidateSource,
  title: Schema.NonEmptyString,
  artist: Schema.NonEmptyString,
  album: Schema.NonEmptyString,
  albumArtist: Schema.NonEmptyString,
  releaseYear: Schema.optionalKey(Schema.Int),
  trackNumber: Schema.optionalKey(Schema.Int),
  discNumber: Schema.optionalKey(Schema.Int),
  durationMs: Schema.optionalKey(Schema.Int),
  releaseType: MetadataReleaseType,
  isCompilation: Schema.Boolean,
  isDeluxe: Schema.Boolean,
  artworkUrl: Schema.optionalKey(Schema.NonEmptyString),
  artworkThumbUrl: Schema.optionalKey(Schema.NonEmptyString),
  score: Schema.Finite,
});

export const MetadataCandidate = RawMetadataCandidate.pipe(
  Schema.decodeTo(NormalizedMetadataCandidate, {
    decode: SchemaGetter.transform((raw) => {
      const { durationMs, artworkUrl, artworkThumbUrl, ...rest } = raw;
      return {
        ...rest,
        album: raw.album.trim().length > 0 ? raw.album : "Single",
        albumArtist: raw.albumArtist.trim().length > 0 ? raw.albumArtist : raw.artist,
        ...(durationMs !== undefined && durationMs > 0 ? { durationMs } : {}),
        ...(artworkUrl !== undefined && artworkUrl.length > 0 ? { artworkUrl } : {}),
        ...(artworkThumbUrl !== undefined && artworkThumbUrl.length > 0 ? { artworkThumbUrl } : {}),
      };
    }),
    encode: SchemaGetter.passthrough(),
  }),
);
export interface MetadataCandidate extends Schema.Schema.Type<typeof MetadataCandidate> {}

export const TrackMetadataCurrent = Schema.Struct({
  title: Schema.NonEmptyString,
  artist: Schema.NonEmptyString,
  album: Schema.NonEmptyString,
  trackNumber: Schema.optionalKey(Schema.Int),
  discNumber: Schema.optionalKey(Schema.Int),
  coverHash: Schema.optionalKey(Schema.NonEmptyString),
  coverWidth: Schema.optionalKey(Schema.Int),
  coverHeight: Schema.optionalKey(Schema.Int),
  isCompilation: Schema.Boolean,
  compilationReason: Schema.optionalKey(Schema.NonEmptyString),
  metadataVerifiedAt: Schema.optionalKey(Schema.Int),
  metadataSource: Schema.optionalKey(Schema.NonEmptyString),
});
export interface TrackMetadataCurrent extends Schema.Schema.Type<typeof TrackMetadataCurrent> {}

export const CoverUpgradeStatus = Schema.Struct({
  lowResCount: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  upgradedCount: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  running: Schema.Boolean,
  lastRunAtMs: Schema.optionalKey(Schema.Int),
});
export interface CoverUpgradeStatus extends Schema.Schema.Type<typeof CoverUpgradeStatus> {}

export const TrackMetadataCandidatesRequest = Schema.Struct({
  query: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  artist: Schema.optionalKey(Schema.String),
  album: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Int),
});
export interface TrackMetadataCandidatesRequest extends Schema.Schema.Type<
  typeof TrackMetadataCandidatesRequest
> {}

export const TrackMetadataCandidatesResponse = Schema.Struct({
  trackId: TrackId,
  query: Schema.String,
  current: TrackMetadataCurrent,
  candidates: Schema.Array(MetadataCandidate),
});
export interface TrackMetadataCandidatesResponse extends Schema.Schema.Type<
  typeof TrackMetadataCandidatesResponse
> {}

export const ApplyTrackMetadataRequest = Schema.Struct({
  title: Schema.optionalKey(Schema.NonEmptyString),
  artist: Schema.optionalKey(Schema.NonEmptyString),
  album: Schema.NonEmptyString,
  albumArtist: Schema.optionalKey(Schema.NonEmptyString),
  releaseYear: Schema.optionalKey(Schema.Int),
  trackNumber: Schema.optionalKey(Schema.Int),
  discNumber: Schema.optionalKey(Schema.Int),
  artworkUrl: Schema.optionalKey(Schema.NonEmptyString),
  source: Schema.optionalKey(Schema.NonEmptyString),
});
export interface ApplyTrackMetadataRequest extends Schema.Schema.Type<
  typeof ApplyTrackMetadataRequest
> {}

export const RetagFormatStatus = Schema.Literals([
  "retagged",
  "unsupported_format",
  "virtual_track",
  "importer_unavailable",
]);
export type RetagFormatStatus = typeof RetagFormatStatus.Type;

export const ApplyTrackMetadataResponse = Schema.Struct({
  track: Track,
  cursor: SyncCursor,
  retaggedOnDisk: Schema.Boolean,
  formatStatus: RetagFormatStatus,
  metadataVerifiedAt: Schema.optionalKey(Schema.Int),
  metadataSource: Schema.NonEmptyString,
});
export interface ApplyTrackMetadataResponse extends Schema.Schema.Type<
  typeof ApplyTrackMetadataResponse
> {}

export const LyricsCandidateSource = Schema.Literals([
  "amll",
  "lrclib",
  "netease",
  "qq",
  "unison",
  "betterlyrics",
]);
export type LyricsCandidateSource = typeof LyricsCandidateSource.Type;

export const LyricsSyncLevel = Schema.Literals(["word", "line", "plain"]);
export type LyricsSyncLevel = typeof LyricsSyncLevel.Type;

export const LyricsCandidate = Schema.Struct({
  id: Schema.NonEmptyString,
  source: LyricsCandidateSource,
  title: Schema.NonEmptyString,
  artist: Schema.String,
  album: Schema.optionalKey(Schema.String),
  durationMs: Schema.optionalKey(Schema.Int),
  format: LyricsFormat,
  syncLevel: LyricsSyncLevel,
  previewLines: Schema.Array(Schema.String),
});
export interface LyricsCandidate extends Schema.Schema.Type<typeof LyricsCandidate> {}

export const TrackLyricsCandidatesRequest = Schema.Struct({
  query: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  artist: Schema.optionalKey(Schema.String),
  album: Schema.optionalKey(Schema.String),
  durationMs: Schema.optionalKey(Schema.Int),
});
export interface TrackLyricsCandidatesRequest extends Schema.Schema.Type<
  typeof TrackLyricsCandidatesRequest
> {}

export const TrackLyricsCandidatesResponse = Schema.Struct({
  trackId: TrackId,
  query: Schema.String,
  candidates: Schema.Array(LyricsCandidate),
});
export interface TrackLyricsCandidatesResponse extends Schema.Schema.Type<
  typeof TrackLyricsCandidatesResponse
> {}

export const ApplyTrackLyricsRequest = Schema.Struct({
  candidateId: Schema.optionalKey(Schema.NonEmptyString),
  content: Schema.optionalKey(Schema.NonEmptyString),
  format: Schema.optionalKey(LyricsFormat),
  title: Schema.optionalKey(Schema.String),
  artist: Schema.optionalKey(Schema.String),
});
export interface ApplyTrackLyricsRequest extends Schema.Schema.Type<
  typeof ApplyTrackLyricsRequest
> {}

export const ApplyTrackLyricsResponse = Schema.Struct({
  lyrics: LyricsDocument,
  cursor: Schema.optionalKey(SyncCursor),
});
export interface ApplyTrackLyricsResponse extends Schema.Schema.Type<
  typeof ApplyTrackLyricsResponse
> {}

export const UserRole = Schema.Literals(["admin", "member"]);
export type UserRole = typeof UserRole.Type;

export const UserIdentity = Schema.Struct({
  id: UserId,
  username: Schema.NonEmptyString,
  displayName: Schema.NonEmptyString,
  role: UserRole,
});
export interface UserIdentity extends Schema.Schema.Type<typeof UserIdentity> {}

export const PlaybackQueueState = Schema.Struct({
  userId: UserId,
  trackIds: Schema.Array(TrackId),
  currentIndex: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(-1))),
  positionMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  isPlaying: Schema.Boolean,
  revision: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  membershipRevision: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  updatedAtMs: Schema.Int,
});
export interface PlaybackQueueState extends Schema.Schema.Type<typeof PlaybackQueueState> {}

export const UpdatePlaybackQueueInput = Schema.Struct({
  trackIds: Schema.Array(TrackId),
  currentIndex: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(-1))),
  positionMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  isPlaying: Schema.Boolean,
});
export interface UpdatePlaybackQueueInput extends Schema.Schema.Type<
  typeof UpdatePlaybackQueueInput
> {}

export const UpdatePlaybackStateInput = Schema.Struct({
  baseRevision: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  currentIndex: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(-1))),
  positionMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  isPlaying: Schema.Boolean,
});
export interface UpdatePlaybackStateInput extends Schema.Schema.Type<
  typeof UpdatePlaybackStateInput
> {}

export const PlaybackQueueStatePatch = Schema.Struct({
  userId: UserId,
  currentIndex: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(-1))),
  positionMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  isPlaying: Schema.Boolean,
  revision: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  membershipRevision: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  updatedAtMs: Schema.Int,
});
export interface PlaybackQueueStatePatch extends Schema.Schema.Type<
  typeof PlaybackQueueStatePatch
> {}

export const LibraryStats = Schema.Struct({
  trackCount: Schema.Int,
  albumCount: Schema.Int,
  artistCount: Schema.Int,
  memoryCount: Schema.Int,
  syncCursor: SyncCursor,
});
export interface LibraryStats extends Schema.Schema.Type<typeof LibraryStats> {}

export const ScanSummary = Schema.Struct({
  scannedFiles: Schema.Int,
  indexedTracks: Schema.Int,
  skippedUnchanged: Schema.Int,
  removedTracks: Schema.Int,
  lyricsIndexed: Schema.Int,
  coversExtracted: Schema.Int,
  syncCursor: SyncCursor,
});
export interface ScanSummary extends Schema.Schema.Type<typeof ScanSummary> {}

export const HealthResponse = Schema.Struct({
  status: Schema.Literal("ok"),
  service: Schema.Literal("grace"),
  version: Schema.NonEmptyString,
  runtime: Schema.Literals(["bun", "node"]),
  sqliteWal: Schema.Boolean,
  fts5Enabled: Schema.Boolean,
  incrementalVacuumEnabled: Schema.Boolean,
  syncCursor: SyncCursor,
});
export interface HealthResponse extends Schema.Schema.Type<typeof HealthResponse> {}

const FeatureFlag = Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false)));

export const EnvironmentFeatures = Schema.Struct({
  streaming: FeatureFlag,
  transcode: FeatureFlag,
  liveSync: FeatureFlag,
  acquisition: FeatureFlag,
  recognition: Schema.optionalKey(Schema.Boolean),
  sonicRadio: FeatureFlag,
  scan: FeatureFlag,
  openSubsonic: FeatureFlag,
});
export interface EnvironmentFeatures extends Schema.Schema.Type<typeof EnvironmentFeatures> {}

export const RelayEndpointInfo = Schema.Struct({
  relayUrl: Schema.String,
  nodeId: Schema.String,
});
export interface RelayEndpointInfo extends Schema.Schema.Type<typeof RelayEndpointInfo> {}

export const EnvironmentCapabilities = Schema.Struct({
  environmentId: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["local", "remote", "desktop"]),
  version: Schema.String,
  features: EnvironmentFeatures,
  relay: Schema.optional(RelayEndpointInfo),
});
export interface EnvironmentCapabilities extends Schema.Schema.Type<
  typeof EnvironmentCapabilities
> {}

export const ProviderEnvironmentVariable = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  description: Schema.String,
  value: Schema.String,
  sensitive: Schema.Boolean,
  configured: Schema.Boolean,
  source: Schema.Literals(["stored", "server", "none"]),
});
export interface ProviderEnvironmentVariable extends Schema.Schema.Type<
  typeof ProviderEnvironmentVariable
> {}

export const ProviderSetting = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  capabilities: Schema.Array(Schema.String),
  supportedEnvironments: Schema.Array(Schema.String),
  health: Schema.Struct({ state: Schema.String }),
  environment: Schema.Array(ProviderEnvironmentVariable),
});
export interface ProviderSetting extends Schema.Schema.Type<typeof ProviderSetting> {}

export const ProviderSettingsResponse = Schema.Struct({
  providers: Schema.Array(ProviderSetting),
});
export interface ProviderSettingsResponse extends Schema.Schema.Type<
  typeof ProviderSettingsResponse
> {}

export const ProviderEnvironmentUpdate = Schema.Struct({
  environment: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      value: Schema.optionalKey(Schema.String),
    }),
  ),
  remove: Schema.optionalKey(Schema.Array(Schema.String)),
});
export interface ProviderEnvironmentUpdate extends Schema.Schema.Type<
  typeof ProviderEnvironmentUpdate
> {}

export const TrackSearchResponse = Schema.Struct({
  query: Schema.String,
  tracks: Schema.Array(Track),
});
export interface TrackSearchResponse extends Schema.Schema.Type<typeof TrackSearchResponse> {}

export const SyncDeltaResponse = Schema.Struct({
  fromCursor: SyncCursor,
  cursor: SyncCursor,
  hasMore: Schema.Boolean,
  upsertedTracks: Schema.Array(Track),
  removedTrackIds: Schema.Array(TrackId),
  serverMaxCursor: Schema.optional(Schema.Number),
});
export interface SyncDeltaResponse extends Schema.Schema.Type<typeof SyncDeltaResponse> {}

export const MobileExchangeRequest = Schema.Struct({
  code: Schema.String,
  label: Schema.optional(Schema.String),
  codeVerifier: Schema.optional(Schema.String),
  state: Schema.optional(Schema.String),
});
export interface MobileExchangeRequest extends Schema.Schema.Type<typeof MobileExchangeRequest> {}

export const WsTicketResponse = Schema.Struct({
  ticket: Schema.NonEmptyString,
  expiresAtMs: Schema.Int,
});
export interface WsTicketResponse extends Schema.Schema.Type<typeof WsTicketResponse> {}

export const StreamTicketRequest = Schema.Struct({
  trackId: TrackId,
});
export interface StreamTicketRequest extends Schema.Schema.Type<typeof StreamTicketRequest> {}

export const StreamTicketResponse = Schema.Struct({
  ticket: Schema.NonEmptyString,
  expiresAtMs: Schema.Int,
});
export interface StreamTicketResponse extends Schema.Schema.Type<typeof StreamTicketResponse> {}

export const MobilePairResponse = Schema.Struct({
  code: Schema.NonEmptyString,
  expiresAtMs: Schema.Int,
  pairUri: Schema.NonEmptyString,
});
export interface MobilePairResponse extends Schema.Schema.Type<typeof MobilePairResponse> {}

export const DeviceCodeRequest = Schema.Struct({
  label: Schema.optional(Schema.String),
});
export interface DeviceCodeRequest extends Schema.Schema.Type<typeof DeviceCodeRequest> {}

export const DeviceCodeResponse = Schema.Struct({
  code: Schema.NonEmptyString,
  secret: Schema.NonEmptyString,
  expiresAtMs: Schema.Int,
});
export interface DeviceCodeResponse extends Schema.Schema.Type<typeof DeviceCodeResponse> {}

export const DeviceCodeApproveRequest = Schema.Struct({
  code: Schema.String,
});
export interface DeviceCodeApproveRequest extends Schema.Schema.Type<
  typeof DeviceCodeApproveRequest
> {}

export const DeviceCodeApproveResponse = Schema.Struct({
  ok: Schema.Boolean,
  label: Schema.NonEmptyString,
});
export interface DeviceCodeApproveResponse extends Schema.Schema.Type<
  typeof DeviceCodeApproveResponse
> {}

export const DeviceCodePollRequest = Schema.Struct({
  secret: Schema.String,
});
export interface DeviceCodePollRequest extends Schema.Schema.Type<typeof DeviceCodePollRequest> {}

export const DeviceCodePollResponse = Schema.Struct({
  status: Schema.Literals(["pending", "approved", "expired"]),
  expiresAtMs: Schema.optional(Schema.Int),
  token: Schema.optional(Schema.NonEmptyString),
  id: Schema.optional(Schema.NonEmptyString),
  label: Schema.optional(Schema.NonEmptyString),
  user: Schema.optional(UserIdentity),
});
export interface DeviceCodePollResponse extends Schema.Schema.Type<typeof DeviceCodePollResponse> {}

export const ListeningHistoryEntry = Schema.Struct({
  trackId: TrackId,
  lastPlayedAtMs: Schema.Int,
  lastPositionMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  playCount: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
});
export interface ListeningHistoryEntry extends Schema.Schema.Type<typeof ListeningHistoryEntry> {}

export const ListeningHistoryResponse = Schema.Struct({
  entries: Schema.Array(ListeningHistoryEntry),
});
export interface ListeningHistoryResponse extends Schema.Schema.Type<
  typeof ListeningHistoryResponse
> {}

export const RecordPlayInput = Schema.Struct({
  trackId: TrackId,
  positionMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  playedAtMs: Schema.optionalKey(Schema.Int),
  /** Optional client-generated idempotency key for offline outbox replay. */
  clientPlayId: Schema.optionalKey(Schema.NonEmptyString),
});
export interface RecordPlayInput extends Schema.Schema.Type<typeof RecordPlayInput> {}

export const ListeningStatsRange = Schema.Literals(["7d", "30d", "90d", "365d", "all"]);
export type ListeningStatsRange = typeof ListeningStatsRange.Type;

export const PlayEventSource = Schema.Literals([
  "grace",
  "subsonic",
  "backfill",
  "ytmusic_takeout",
]);
export type PlayEventSource = typeof PlayEventSource.Type;

export const TopTrackStat = Schema.Struct({
  trackId: Schema.optionalKey(TrackId),
  title: Schema.String,
  artist: Schema.String,
  album: Schema.String,
  coverHash: Schema.optionalKey(Schema.String),
  playCount: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
  durationMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
});
export interface TopTrackStat extends Schema.Schema.Type<typeof TopTrackStat> {}

export const TopArtistStat = Schema.Struct({
  artist: Schema.String,
  coverHash: Schema.optionalKey(Schema.String),
  playCount: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
  durationMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  uniqueTracks: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
});
export interface TopArtistStat extends Schema.Schema.Type<typeof TopArtistStat> {}

export const TopAlbumStat = Schema.Struct({
  album: Schema.String,
  artist: Schema.String,
  coverHash: Schema.optionalKey(Schema.String),
  playCount: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
  durationMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
});
export interface TopAlbumStat extends Schema.Schema.Type<typeof TopAlbumStat> {}

export const PlayEventEntry = Schema.Struct({
  id: Schema.Int,
  trackId: Schema.optionalKey(TrackId),
  title: Schema.String,
  artist: Schema.String,
  album: Schema.String,
  coverHash: Schema.optionalKey(Schema.String),
  playedAtMs: Schema.Int,
  durationMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  source: PlayEventSource,
});
export interface PlayEventEntry extends Schema.Schema.Type<typeof PlayEventEntry> {}

export const ListeningStatsResponse = Schema.Struct({
  range: ListeningStatsRange,
  totalPlays: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  totalDurationMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  uniqueTracks: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  uniqueArtists: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  streakDays: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  topTracks: Schema.Array(TopTrackStat),
  topArtists: Schema.Array(TopArtistStat),
  topAlbums: Schema.Array(TopAlbumStat),
  recentPlays: Schema.Array(PlayEventEntry),
});
export interface ListeningStatsResponse extends Schema.Schema.Type<typeof ListeningStatsResponse> {}

export const HistoryMlTrackPrior = Schema.Struct({
  trackId: TrackId,
  plays: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
  firstPlayedAtMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  lastPlayedAtMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Play counts per daypart in DAYPARTS order (8 buckets). */
  daypartPlays: Schema.Array(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
  /** Short-term 36h EWMA exposure evaluated at `latestPlayAtMs` for passive overplay pacing. */
  recentExposure: Schema.optional(
    Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  /** 30-day EWMA play momentum evaluated at `latestPlayAtMs`. */
  recentMomentum: Schema.optional(
    Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  /** Recency-weighted plays in the 90 minutes preceding a personal daily silence gap. */
  preSilencePlays: Schema.optional(
    Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
});
export interface HistoryMlTrackPrior extends Schema.Schema.Type<typeof HistoryMlTrackPrior> {}

export const HistoryMlArtistPrior = Schema.Struct({
  artist: Schema.String,
  plays: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
  lastPlayedAtMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Recency-weighted plays in the 90 minutes preceding a personal daily silence gap. */
  preSilencePlays: Schema.optional(
    Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
});
export interface HistoryMlArtistPrior extends Schema.Schema.Type<typeof HistoryMlArtistPrior> {}

export const HistoryMlPriorsResponse = Schema.Struct({
  totalPlays: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  earliestPlayAtMs: Schema.NullOr(Schema.Int),
  latestPlayAtMs: Schema.NullOr(Schema.Int),
  daypartPlays: Schema.Array(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
  dayOfWeekPlays: Schema.Array(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
  quarterPlays: Schema.Array(Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
  tracks: Schema.Array(HistoryMlTrackPrior),
  artists: Schema.Array(HistoryMlArtistPrior),
  /** 24-bin recency-weighted local-hour density of daily silence-gap onsets (learned, never hardcoded). */
  silenceOnsetByHour: Schema.optional(
    Schema.Array(Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))),
  ),
  /** Sum of recency weights across observed daily silence gaps (confidence gate). */
  silenceGapWeight: Schema.optional(
    Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  /** Sum of recency-weighted plays in the 90m window before daily silence gaps. */
  totalPreSilencePlays: Schema.optional(
    Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
});
export interface HistoryMlPriorsResponse extends Schema.Schema.Type<
  typeof HistoryMlPriorsResponse
> {}

export const PlaybackPlatform = Schema.Literals(["web", "desktop", "mobile"]);
export type PlaybackPlatform = typeof PlaybackPlatform.Type;

export const PlaybackOutcome = Schema.Literals(["completed", "skipped", "switched", "interrupted"]);
export type PlaybackOutcome = typeof PlaybackOutcome.Type;

export const PlaybackSongZone = Schema.Literals(["opening", "early", "middle", "late", "ending"]);
export type PlaybackSongZone = typeof PlaybackSongZone.Type;

export const PlaybackAudioFlow = Schema.Literals([
  "silent",
  "intro",
  "verse",
  "chorus",
  "climax",
  "outro",
  "instrumental",
  "unknown",
]);
export type PlaybackAudioFlow = typeof PlaybackAudioFlow.Type;

export const PlaybackSkipSource = Schema.Literals([
  "none",
  "in_app",
  "notification",
  "lockscreen",
  "volume_key",
  "media_key",
  "other_device",
  "auto",
  "unknown",
]);
export type PlaybackSkipSource = typeof PlaybackSkipSource.Type;

export const PlaybackTrigger = Schema.Literals([
  "manual_pick",
  "manual_search",
  "manual_replay",
  "auto_queue",
  "auto_shuffle",
  "auto_tiered_shuffle",
  "auto_repeat",
  "unknown",
]);
export type PlaybackTrigger = typeof PlaybackTrigger.Type;

export const PlaybackTelemetryEvent = Schema.Struct({
  eventId: Schema.NonEmptyString,
  trackId: Schema.optionalKey(TrackId),
  title: Schema.String,
  artist: Schema.String,
  album: Schema.String,
  durationMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  startedAtMs: Schema.Int,
  endedAtMs: Schema.Int,
  tzOffsetMin: Schema.Int,
  playedMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  endedPositionMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  completionRatio: Schema.Finite,
  songZone: PlaybackSongZone,
  audioFlow: PlaybackAudioFlow,
  outcome: PlaybackOutcome,
  skipSource: PlaybackSkipSource,
  playTrigger: PlaybackTrigger,
  platform: PlaybackPlatform,
  queueLength: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  queueIndex: Schema.Int,
  sessionSkipStreak: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  sessionTrackIndex: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  inactivityGapMs: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  volumeStart: Schema.optionalKey(Schema.Finite),
  volumeEnd: Schema.optionalKey(Schema.Finite),
  volumeDelta: Schema.optionalKey(Schema.Finite),
  volumeFluctuation: Schema.optionalKey(Schema.Finite),
  volumeDeltaOpening: Schema.optionalKey(Schema.Finite),
  volumeDeltaClimax: Schema.optionalKey(Schema.Finite),
  volumeArtifactCount: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  audioMuseAffinity: Schema.optionalKey(Schema.Finite),
});
/**
 * Local-only playback learning observation stored strictly on-device.
 * Never transmitted to the Grace server; only clipped, differentially-private
 * federated parameter deltas leave the device when federated learning is enabled.
 */
export interface PlaybackTelemetryEvent extends Schema.Schema.Type<typeof PlaybackTelemetryEvent> {}

export const FederatedPrivacyMode = Schema.Literals(["local_only", "dp_balanced", "dp_strict"]);
export type FederatedPrivacyMode = typeof FederatedPrivacyMode.Type;

export const FederatedModelWeights = Schema.Struct({
  modelVersion: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
  skipWeights: Schema.Array(Schema.Finite),
  skipBias: Schema.Finite,
  shuffleWeights: Schema.Array(Schema.Finite),
  shuffleBias: Schema.Finite,
  suggestionWeights: Schema.Array(Schema.Finite),
  suggestionBias: Schema.Finite,
  zoneSkipLogits: Schema.Array(Schema.Finite),
  flowSkipLogits: Schema.Array(Schema.Finite),
});
export interface FederatedModelWeights extends Schema.Schema.Type<typeof FederatedModelWeights> {}

export const FederatedModelUpdateInput = Schema.Struct({
  updateId: Schema.NonEmptyString,
  modelVersion: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
  baseRound: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  sampleCount: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
  clipNorm: Schema.Finite,
  dpEpsilon: Schema.Finite,
  delta: FederatedModelWeights,
});
export interface FederatedModelUpdateInput extends Schema.Schema.Type<
  typeof FederatedModelUpdateInput
> {}

export const FederatedGlobalModelResponse = Schema.Struct({
  modelVersion: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1))),
  round: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  totalSamples: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  contributorUpdates: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  updatedAtMs: Schema.Int,
  weights: FederatedModelWeights,
  accepted: Schema.optionalKey(Schema.Boolean),
});
export interface FederatedGlobalModelResponse extends Schema.Schema.Type<
  typeof FederatedGlobalModelResponse
> {}

export const PlaybackMlSettings = Schema.Struct({
  smartShuffle: Schema.Boolean,
  smartSuggestions: Schema.Boolean,
  autoSkipHighRisk: Schema.Boolean,
  autoSkipThreshold: Schema.Finite,
  federatedPrivacyMode: FederatedPrivacyMode,
});
export interface PlaybackMlSettings extends Schema.Schema.Type<typeof PlaybackMlSettings> {}

export const FavoriteMutation = Schema.TaggedUnion({
  SetFavorite: {
    trackId: TrackId,
    favorite: Schema.Boolean,
  },
});
export type FavoriteMutation = typeof FavoriteMutation.Type;

export const QueueMutation = Schema.TaggedUnion({
  ReplaceQueue: {
    input: UpdatePlaybackQueueInput,
  },
  UpdatePlaybackState: {
    input: UpdatePlaybackStateInput,
  },
});
export type QueueMutation = typeof QueueMutation.Type;

export const HistoryMutation = Schema.TaggedUnion({
  RecordPlay: {
    input: RecordPlayInput,
  },
});
export type HistoryMutation = typeof HistoryMutation.Type;

export const SyncMutation = Schema.TaggedUnion({
  Favorite: {
    mutation: FavoriteMutation,
  },
  Queue: {
    mutation: QueueMutation,
  },
  History: {
    mutation: HistoryMutation,
  },
});
export type SyncMutation = typeof SyncMutation.Type;

export const MutationEnvelope = Schema.Struct({
  version: Schema.Literal(1),
  mutationId: Schema.NonEmptyString,
  userId: UserId,
  issuedAtMs: Schema.Int,
  mutation: SyncMutation,
});
export interface MutationEnvelope extends Schema.Schema.Type<typeof MutationEnvelope> {}

export const MutationReceipt = Schema.Struct({
  mutationId: Schema.NonEmptyString,
  applied: Schema.Boolean,
  cursor: SyncCursor,
  queueRevision: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  queueMembershipRevision: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
});
export interface MutationReceipt extends Schema.Schema.Type<typeof MutationReceipt> {}

export const LibraryPlaylist = Schema.Struct({
  name: Schema.NonEmptyString,
  trackIds: Schema.Array(TrackId),
  description: Schema.optionalKey(Schema.String),
  createdAtMs: Schema.optionalKey(Schema.Int),
  copyOf: Schema.optionalKey(Schema.String),
});
export interface LibraryPlaylist extends Schema.Schema.Type<typeof LibraryPlaylist> {}

export const SyncEvent = Schema.TaggedUnion({
  TrackUpserted: {
    cursor: SyncCursor,
    track: Track,
  },
  TrackRemoved: {
    cursor: SyncCursor,
    trackId: TrackId,
  },
  MemoryRecorded: {
    cursor: SyncCursor,
    memory: MusicMemory,
  },
  MemoryDeleted: {
    cursor: SyncCursor,
    memoryId: MemoryId,
  },
  PlaylistsChanged: {
    cursor: SyncCursor,
    userId: UserId,
    playlists: Schema.Array(LibraryPlaylist),
  },
  FavoritesChanged: {
    cursor: SyncCursor,
    userId: UserId,
    trackIds: Schema.Array(TrackId),
  },
  FavoriteToggled: {
    cursor: SyncCursor,
    userId: UserId,
    trackId: TrackId,
    favorite: Schema.Boolean,
    updatedAtMs: Schema.Int,
  },
  QueueChanged: {
    cursor: SyncCursor,
    queue: PlaybackQueueState,
  },
  QueueStateChanged: {
    cursor: SyncCursor,
    state: PlaybackQueueStatePatch,
  },
  HistoryChanged: {
    cursor: SyncCursor,
    userId: UserId,
    entry: ListeningHistoryEntry,
  },
});
export type SyncEvent = typeof SyncEvent.Type;

export const SyncEventsResponse = Schema.Struct({
  fromCursor: SyncCursor,
  cursor: SyncCursor,
  serverMaxCursor: SyncCursor,
  hasMore: Schema.Boolean,
  events: Schema.Array(SyncEvent),
});
export interface SyncEventsResponse extends Schema.Schema.Type<typeof SyncEventsResponse> {}

export const WsServerMessage = Schema.TaggedUnion({
  Hello: {
    playlists: Schema.optionalKey(Schema.Array(LibraryPlaylist)),
    user: UserIdentity,
    syncCursor: SyncCursor,
    queue: PlaybackQueueState,
    environmentId: Schema.optional(Schema.String),
    capabilities: Schema.optional(EnvironmentCapabilities),
  },
  QueueUpdated: {
    queue: PlaybackQueueState,
  },
  QueueStateUpdated: {
    state: PlaybackQueueStatePatch,
  },
  LibraryUpdated: {
    syncCursor: SyncCursor,
  },
  PlaylistsUpdated: { playlists: Schema.Array(LibraryPlaylist) },
  FavoritesUpdated: {
    favoritedAtMs: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int)),
    trackIds: Schema.Array(TrackId),
  },
  FavoriteToggled: {
    trackId: TrackId,
    favorite: Schema.Boolean,
    updatedAtMs: Schema.Int,
  },
  HistoryUpdated: {
    entry: ListeningHistoryEntry,
  },
  MemoryRecorded: {
    memory: MusicMemory,
  },
  MemoryDeleted: {
    memoryId: MemoryId,
  },
  MemoriesUpdated: {
    memories: Schema.Array(MusicMemory),
  },
  Pong: {
    serverTimeMs: Schema.Int,
  },
});
export type WsServerMessage = typeof WsServerMessage.Type;

export const WsClientMessage = Schema.TaggedUnion({
  Ping: {},
  UpdateQueue: {
    input: UpdatePlaybackQueueInput,
  },
  UpdatePlaybackState: {
    input: UpdatePlaybackStateInput,
  },
});
export type WsClientMessage = typeof WsClientMessage.Type;

export const decodeTrack = Schema.decodeUnknownEffect(Track);
export const decodeHealthResponse = Schema.decodeUnknownEffect(HealthResponse);
export const decodeEnvironmentCapabilities = Schema.decodeUnknownEffect(EnvironmentCapabilities);
export const decodeProviderSettingsResponse = Schema.decodeUnknownEffect(ProviderSettingsResponse);
export const decodeProviderEnvironmentUpdate =
  Schema.decodeUnknownEffect(ProviderEnvironmentUpdate);
export const decodeLibraryStats = Schema.decodeUnknownEffect(LibraryStats);
export const decodeLyricsDocument = Schema.decodeUnknownEffect(LyricsDocument);
export const decodeMusicMemory = Schema.decodeUnknownEffect(MusicMemory);
export const decodeCreateMusicMemoryInput = Schema.decodeUnknownEffect(CreateMusicMemoryInput);
export const decodeMusicMemoriesResponse = Schema.decodeUnknownEffect(MusicMemoriesResponse);
export const decodeSimilarTracksResponse = Schema.decodeUnknownEffect(SimilarTracksResponse);
export const decodeArtistDetailResponse = Schema.decodeUnknownEffect(ArtistDetailResponse);
export const decodeAlbumMetadataResponse = Schema.decodeUnknownEffect(AlbumMetadataResponse);
export const decodeTrackMetadataCandidatesRequest = Schema.decodeUnknownEffect(
  TrackMetadataCandidatesRequest,
);
export const decodeTrackMetadataCandidatesResponse = Schema.decodeUnknownEffect(
  TrackMetadataCandidatesResponse,
);
export const decodeApplyTrackMetadataRequest =
  Schema.decodeUnknownEffect(ApplyTrackMetadataRequest);
export const decodeApplyTrackMetadataResponse = Schema.decodeUnknownEffect(
  ApplyTrackMetadataResponse,
);
export const decodeTrackLyricsCandidatesRequest = Schema.decodeUnknownEffect(
  TrackLyricsCandidatesRequest,
);
export const decodeTrackLyricsCandidatesResponse = Schema.decodeUnknownEffect(
  TrackLyricsCandidatesResponse,
);
export const decodeApplyTrackLyricsRequest = Schema.decodeUnknownEffect(ApplyTrackLyricsRequest);
export const decodeApplyTrackLyricsResponse = Schema.decodeUnknownEffect(ApplyTrackLyricsResponse);
export const decodePlaybackQueueState = Schema.decodeUnknownEffect(PlaybackQueueState);
export const decodePlaybackQueueStatePatch = Schema.decodeUnknownEffect(PlaybackQueueStatePatch);
export const decodeUpdatePlaybackQueueInput = Schema.decodeUnknownEffect(UpdatePlaybackQueueInput);
export const decodeUpdatePlaybackStateInput = Schema.decodeUnknownEffect(UpdatePlaybackStateInput);
export const decodeScanSummary = Schema.decodeUnknownEffect(ScanSummary);
export const decodeSyncDeltaResponse = Schema.decodeUnknownEffect(SyncDeltaResponse);
export const decodeRecordPlayInput = Schema.decodeUnknownEffect(RecordPlayInput);
export const decodeListeningHistoryResponse = Schema.decodeUnknownEffect(ListeningHistoryResponse);
export const decodeListeningStatsResponse = Schema.decodeUnknownEffect(ListeningStatsResponse);
export const decodeHistoryMlPriorsResponse = Schema.decodeUnknownEffect(HistoryMlPriorsResponse);
export const decodePlaybackTelemetryEvent = Schema.decodeUnknownEffect(PlaybackTelemetryEvent);
export const decodeFederatedModelWeights = Schema.decodeUnknownEffect(FederatedModelWeights);
export const decodeFederatedModelUpdateInput =
  Schema.decodeUnknownEffect(FederatedModelUpdateInput);
export const decodeFederatedGlobalModelResponse = Schema.decodeUnknownEffect(
  FederatedGlobalModelResponse,
);
export const decodePlaybackMlSettings = Schema.decodeUnknownEffect(PlaybackMlSettings);
export const decodeFavoriteMutation = Schema.decodeUnknownEffect(FavoriteMutation);
export const decodeQueueMutation = Schema.decodeUnknownEffect(QueueMutation);
export const decodeSyncMutation = Schema.decodeUnknownEffect(SyncMutation);
export const decodeMutationEnvelope = Schema.decodeUnknownEffect(MutationEnvelope);
export const decodeMutationReceipt = Schema.decodeUnknownEffect(MutationReceipt);
export const decodeSyncEvent = Schema.decodeUnknownEffect(SyncEvent);
export const decodeSyncEventsResponse = Schema.decodeUnknownEffect(SyncEventsResponse);
export const decodeTrackSearchResponse = Schema.decodeUnknownEffect(TrackSearchResponse);
export const decodeUserIdentity = Schema.decodeUnknownEffect(UserIdentity);
export const decodeMobileExchangeRequest = Schema.decodeUnknownEffect(MobileExchangeRequest);
export const decodeMobilePairResponse = Schema.decodeUnknownEffect(MobilePairResponse);
export const decodeDeviceCodeRequest = Schema.decodeUnknownEffect(DeviceCodeRequest);
export const decodeDeviceCodeResponse = Schema.decodeUnknownEffect(DeviceCodeResponse);
export const decodeDeviceCodeApproveRequest = Schema.decodeUnknownEffect(DeviceCodeApproveRequest);
export const decodeDeviceCodeApproveResponse =
  Schema.decodeUnknownEffect(DeviceCodeApproveResponse);
export const decodeDeviceCodePollRequest = Schema.decodeUnknownEffect(DeviceCodePollRequest);
export const decodeDeviceCodePollResponse = Schema.decodeUnknownEffect(DeviceCodePollResponse);
export const decodeWsTicketResponse = Schema.decodeUnknownEffect(WsTicketResponse);
export const decodeStreamTicketRequest = Schema.decodeUnknownEffect(StreamTicketRequest);
export const decodeStreamTicketResponse = Schema.decodeUnknownEffect(StreamTicketResponse);
export const decodeWsClientMessage = Schema.decodeUnknownEffect(WsClientMessage);
export const decodeWsServerMessage = Schema.decodeUnknownEffect(WsServerMessage);

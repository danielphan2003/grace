import * as Schema from "effect/Schema";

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

export const Track = Schema.Struct({
  id: TrackId,
  title: Schema.NonEmptyString,
  artist: Schema.NonEmptyString,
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
  hasLyrics: Schema.Boolean,
  coverHash: Schema.optionalKey(Schema.NonEmptyString),
  updatedAtMs: Schema.Int,
});
export interface Track extends Schema.Schema.Type<typeof Track> {}

export const LyricWord = Schema.Struct({
  startMs: Schema.Int,
  endMs: Schema.Int,
  text: Schema.String,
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
  voice: LyricVoice,
  words: Schema.Array(LyricWord),
});
export interface LyricLine extends Schema.Schema.Type<typeof LyricLine> {}

export const LyricsDocument = Schema.Struct({
  trackId: TrackId,
  format: Schema.Literals(["ttml", "elrc", "lrc", "plain"]),
  language: Schema.optionalKey(Schema.NonEmptyString),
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

export const LibraryStats = Schema.Struct({
  trackCount: Schema.Int,
  albumCount: Schema.Int,
  artistCount: Schema.Int,
  memoryCount: Schema.Int,
  syncCursor: SyncCursor,
});
export interface LibraryStats extends Schema.Schema.Type<typeof LibraryStats> {}

export const HealthResponse = Schema.Struct({
  status: Schema.Literal("ok"),
  service: Schema.Literal("grace-server"),
  version: Schema.NonEmptyString,
  runtime: Schema.Literals(["bun", "node"]),
  sqliteWal: Schema.Boolean,
  fts5Enabled: Schema.Boolean,
  incrementalVacuumEnabled: Schema.Boolean,
  syncCursor: SyncCursor,
});
export interface HealthResponse extends Schema.Schema.Type<typeof HealthResponse> {}

export const TrackSearchResponse = Schema.Struct({
  query: Schema.String,
  tracks: Schema.Array(Track),
});
export interface TrackSearchResponse extends Schema.Schema.Type<typeof TrackSearchResponse> {}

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
});
export type SyncEvent = typeof SyncEvent.Type;

export const decodeTrack = Schema.decodeUnknownEffect(Track);
export const decodeHealthResponse = Schema.decodeUnknownEffect(HealthResponse);
export const decodeLibraryStats = Schema.decodeUnknownEffect(LibraryStats);
export const decodeLyricsDocument = Schema.decodeUnknownEffect(LyricsDocument);
export const decodeMusicMemory = Schema.decodeUnknownEffect(MusicMemory);
export const decodeSyncEvent = Schema.decodeUnknownEffect(SyncEvent);

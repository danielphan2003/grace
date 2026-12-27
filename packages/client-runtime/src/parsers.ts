import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  AlbumMetadataResponse as AlbumMetadataResponseSchema,
  ApplyTrackLyricsResponse as ApplyTrackLyricsResponseSchema,
  ApplyTrackMetadataResponse as ApplyTrackMetadataResponseSchema,
  ArtistDetailResponse as ArtistDetailResponseSchema,
  AudioCodec,
  EnvironmentCapabilities as EnvironmentCapabilitiesSchema,
  HistoryMlPriorsResponse as HistoryMlPriorsResponseSchema,
  LibraryStats as LibraryStatsSchema,
  LyricsCandidate as LyricsCandidateSchema,
  LyricsDocument as LyricsDocumentSchema,
  LyricsFormat as LyricsFormatSchema,
  LyricsTimingSource as LyricsTimingSourceSchema,
  LyricVoice as LyricVoiceSchema,
  MemorySource,
  MetadataCandidate as MetadataCandidateSchema,
  PlaybackQueueState as PlaybackQueueStateSchema,
  PlaybackQueueStatePatch as PlaybackQueueStatePatchSchema,
  ProviderSettingsResponse as ProviderSettingsResponseSchema,
  SyncEventsResponse as SyncEventsResponseSchema,
  TrackLyricsCandidatesResponse as TrackLyricsCandidatesResponseSchema,
  TrackMetadataCandidatesResponse as TrackMetadataCandidatesResponseSchema,
  WsServerMessage as WsServerMessageSchema,
  isFiniteNumber,
  isNonEmptyString,
  isNonNegativeFinite,
  isNonNegativeSafeInt,
  isSafeInt,
} from "@grace/contracts";
import type {
  AlbumMetadataResponse,
  ApplyTrackLyricsResponse,
  ApplyTrackMetadataResponse,
  ArtistDetailResponse,
  EnvironmentCapabilities,
  HistoryMlArtistPrior,
  HistoryMlPriorsResponse,
  HistoryMlTrackPrior,
  LibraryPlaylist,
  LibraryStats,
  ListeningHistoryEntry,
  ListeningHistoryResponse,
  LyricLine,
  LyricVoice,
  LyricWord,
  LyricWordPart,
  LyricsCandidate,
  LyricsDocument,
  LyricsFormat,
  LyricsTimingSource,
  MemoryId,
  MetadataCandidate,
  MusicMemory,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  ProviderSettingsResponse,
  SyncDeltaResponse,
  SyncEvent,
  SyncEventsResponse,
  Track,
  TrackId,
  TrackLyricsCandidatesResponse,
  TrackMetadataCandidatesResponse,
  UserId,
  WsServerMessage,
} from "@grace/contracts";

export class InvalidCapabilitiesError extends Schema.TaggedError<InvalidCapabilitiesError>()(
  "InvalidCapabilitiesError",
  {},
) {
  override get message(): string {
    return "Invalid capabilities payload";
  }
}

export const isInvalidCapabilitiesError = Schema.is(InvalidCapabilitiesError);

export const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);

export const isSyncCursor = (value: unknown): value is number => isInt(value) && value >= 0;

export const audioRevisionOf = (track: Track): string =>
  `${track.audioUpdatedAtMs ?? track.updatedAtMs}:${track.sizeBytes}`;

export const isOnDemandTrackId = (id: string): boolean =>
  id.startsWith("od_") || id.startsWith("yt_");

export const isUnupgradedOnDemandId = (id: string): boolean => {
  const sep = id.indexOf("::");
  const raw = sep >= 0 ? id.slice(sep + 2) : id;
  return isOnDemandTrackId(raw);
};

export type OfflinePolicy = "favorites" | "favorites_recent" | "recent" | "custom";

export const OFFLINE_POLICIES: ReadonlyArray<{
  readonly id: OfflinePolicy;
  readonly label: string;
  readonly summary: string;
}> = [
  {
    id: "favorites",
    label: "Only favorites",
    summary: "Keep all favorite songs downloaded",
  },
  {
    id: "favorites_recent",
    label: "Favorites & recent",
    summary: "Keep favorites and recent plays offline",
  },
  {
    id: "recent",
    label: "Only recent",
    summary: "Keep your 25 most recent plays offline",
  },
  {
    id: "custom",
    label: "Custom",
    summary: "Only songs you pin manually",
  },
];

export interface LyricsDisplayPrefs {
  readonly fontSizePx: number;
  readonly showRomanization: boolean;
  readonly showTranslation: boolean;
  readonly showBackgroundVoices: boolean;
  readonly centerText: boolean;
  readonly autoScroll: boolean;
  readonly syllableSync: boolean;
}

export const DEFAULT_LYRICS_PREFS: LyricsDisplayPrefs = {
  fontSizePx: 26,
  showRomanization: true,
  showTranslation: true,
  showBackgroundVoices: true,
  centerText: false,
  autoScroll: true,
  syllableSync: true,
};

export function parseLyricsPrefs(raw: unknown): LyricsDisplayPrefs {
  if (!Predicate.isObject(raw)) return DEFAULT_LYRICS_PREFS;
  const flag = (key: Exclude<keyof LyricsDisplayPrefs, "fontSizePx">) =>
    typeof raw[key] === "boolean" ? raw[key] : DEFAULT_LYRICS_PREFS[key];
  return {
    fontSizePx:
      isInt(raw.fontSizePx) && raw.fontSizePx >= 16 && raw.fontSizePx <= 34
        ? raw.fontSizePx
        : DEFAULT_LYRICS_PREFS.fontSizePx,
    showRomanization: flag("showRomanization"),
    showTranslation: flag("showTranslation"),
    showBackgroundVoices: flag("showBackgroundVoices"),
    centerText: flag("centerText"),
    autoScroll: flag("autoScroll"),
    syllableSync: flag("syllableSync"),
  };
}

export interface OfflineProgress {
  readonly active: boolean;
  readonly completed: number;
  readonly total: number;
  readonly currentTitle: string;
  readonly failed: number;
}

export const IDLE_OFFLINE_PROGRESS: OfflineProgress = {
  active: false,
  completed: 0,
  total: 0,
  currentTitle: "",
  failed: 0,
};

export interface OnDemandYoutubeCandidate {
  readonly id: string;
  readonly title: string;
  readonly channel: string;
  readonly durationMs: number;
  readonly thumbnailUrl?: string;
}

export interface OnDemandCatalogSong {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly artworkUrl?: string;
  readonly artworkThumbUrl?: string;
  readonly youtubeVideoId?: string;
}

export type OnDemandUpgradeStatus =
  | "searching"
  | "downloading"
  | "importing"
  | "ready"
  | "no_match"
  | "failed";

export interface OnDemandEntry {
  readonly trackId: TrackId;
  readonly artist: string;
  readonly title: string;
  readonly album: string;
  readonly durationMs: number;
  readonly artworkUrl?: string;
  readonly youtubeVideoId?: string;
  readonly youtubeCandidates: ReadonlyArray<OnDemandYoutubeCandidate>;
  readonly streamCodec: string;
  readonly upgradeStatus: OnDemandUpgradeStatus;
  readonly upgradeCodec?: string;
  readonly upgradeFilename?: string;
  readonly upgradeTransferStatus?: string;
  readonly upgradeBytesTransferred?: number;
  readonly upgradeTotalBytes?: number;
  readonly upgradeProgress?: number;
  readonly upgradeAttempt?: number;
  readonly upgradeTotalAttempts?: number;
  readonly upgradedTrack?: Track;
  readonly upgradeError?: string;
}

const decodeSyncCache = new WeakMap<object, (input: unknown) => unknown>();

const decodeSync = <A, I>(
  schema: Schema.ConstraintCodec<A, I, never, never>,
  raw: unknown,
  message: string,
): A => {
  let decode = decodeSyncCache.get(schema);
  if (decode === undefined) {
    decode = Schema.decodeUnknownSync(schema);
    decodeSyncCache.set(schema, decode);
  }
  try {
    return decode(raw) as A;
  } catch {
    throw new Error(message);
  }
};

const decodeNonNegativeIntArray = (raw: unknown): Array<number> | null => {
  if (!Array.isArray(raw)) return null;
  const out = new Array<number>(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const value = raw[i];
    if (!isNonNegativeSafeInt(value)) return null;
    out[i] = value;
  }
  return out;
};

const decodeNonNegativeFiniteArray = (raw: unknown): Array<number> | null => {
  if (!Array.isArray(raw)) return null;
  const out = new Array<number>(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const value = raw[i];
    if (!isNonNegativeFinite(value)) return null;
    out[i] = value;
  }
  return out;
};

const AUDIO_CODEC_SET: ReadonlySet<string> = new Set(AudioCodec.literals);
const LYRICS_FORMAT_SET: ReadonlySet<string> = new Set(LyricsFormatSchema.literals);
const MEMORY_SOURCE_SET: ReadonlySet<string> = new Set(MemorySource.literals);
const LYRICS_TIMING_SOURCE_SET: ReadonlySet<string> = new Set(LyricsTimingSourceSchema.literals);
const LYRIC_VOICE_SET: ReadonlySet<string> = new Set(LyricVoiceSchema.literals);

const isAudioCodec = (value: unknown): value is Track["codec"] =>
  typeof value === "string" && AUDIO_CODEC_SET.has(value);

const isLyricsFormat = (value: unknown): value is NonNullable<Track["lyricsFormat"]> =>
  typeof value === "string" && LYRICS_FORMAT_SET.has(value);

const isMemorySource = (value: unknown): value is MusicMemory["source"] =>
  typeof value === "string" && MEMORY_SOURCE_SET.has(value);

const decodeTrackFast = (raw: unknown): Track | null => {
  if (!Predicate.isObject(raw)) return null;
  const id = raw.id;
  const title = raw.title;
  const artist = raw.artist;
  const album = raw.album;
  const durationMs = raw.durationMs;
  const sizeBytes = raw.sizeBytes;
  const codec = raw.codec;
  const hasLyrics = raw.hasLyrics;
  const updatedAtMs = raw.updatedAtMs;
  if (
    !isNonEmptyString(id) ||
    !isNonEmptyString(title) ||
    !isNonEmptyString(artist) ||
    !isNonEmptyString(album) ||
    !isNonNegativeSafeInt(durationMs) ||
    !isNonNegativeSafeInt(sizeBytes) ||
    !isAudioCodec(codec) ||
    typeof hasLyrics !== "boolean" ||
    !isSafeInt(updatedAtMs)
  ) {
    return null;
  }

  let artists: Array<string> | undefined;
  const rawArtists = raw.artists;
  const hasArtists = rawArtists !== undefined || "artists" in raw;
  if (hasArtists) {
    if (!Array.isArray(rawArtists)) return null;
    artists = new Array<string>(rawArtists.length);
    for (let i = 0; i < rawArtists.length; i += 1) {
      const item = rawArtists[i];
      if (!isNonEmptyString(item)) return null;
      artists[i] = item;
    }
  }

  const rawTrackNumber = raw.trackNumber;
  const hasTrackNumber = rawTrackNumber !== undefined || "trackNumber" in raw;
  if (hasTrackNumber && !isSafeInt(rawTrackNumber)) return null;

  const rawDiscNumber = raw.discNumber;
  const hasDiscNumber = rawDiscNumber !== undefined || "discNumber" in raw;
  if (hasDiscNumber && !isSafeInt(rawDiscNumber)) return null;

  const rawSampleRateHz = raw.sampleRateHz;
  const hasSampleRateHz = rawSampleRateHz !== undefined || "sampleRateHz" in raw;
  if (hasSampleRateHz && !isSafeInt(rawSampleRateHz)) return null;

  const rawBitDepth = raw.bitDepth;
  const hasBitDepth = rawBitDepth !== undefined || "bitDepth" in raw;
  if (hasBitDepth && !isSafeInt(rawBitDepth)) return null;

  const rawBitrateKbps = raw.bitrateKbps;
  const hasBitrateKbps = rawBitrateKbps !== undefined || "bitrateKbps" in raw;
  if (hasBitrateKbps && !isSafeInt(rawBitrateKbps)) return null;

  const rawReplayGainTrackDb = raw.replayGainTrackDb;
  const hasReplayGainTrackDb = rawReplayGainTrackDb !== undefined || "replayGainTrackDb" in raw;
  if (hasReplayGainTrackDb && !isFiniteNumber(rawReplayGainTrackDb)) return null;

  const rawReplayGainAlbumDb = raw.replayGainAlbumDb;
  const hasReplayGainAlbumDb = rawReplayGainAlbumDb !== undefined || "replayGainAlbumDb" in raw;
  if (hasReplayGainAlbumDb && !isFiniteNumber(rawReplayGainAlbumDb)) return null;

  const rawReplayGainTrackPeak = raw.replayGainTrackPeak;
  const hasReplayGainTrackPeak =
    rawReplayGainTrackPeak !== undefined || "replayGainTrackPeak" in raw;
  if (hasReplayGainTrackPeak && !isFiniteNumber(rawReplayGainTrackPeak)) return null;

  const rawReplayGainAlbumPeak = raw.replayGainAlbumPeak;
  const hasReplayGainAlbumPeak =
    rawReplayGainAlbumPeak !== undefined || "replayGainAlbumPeak" in raw;
  if (hasReplayGainAlbumPeak && !isFiniteNumber(rawReplayGainAlbumPeak)) return null;

  const rawLyricsFormat = raw.lyricsFormat;
  const hasLyricsFormat = rawLyricsFormat !== undefined || "lyricsFormat" in raw;
  if (hasLyricsFormat && !isLyricsFormat(rawLyricsFormat)) return null;

  const rawCoverHash = raw.coverHash;
  const hasCoverHash = rawCoverHash !== undefined || "coverHash" in raw;
  if (hasCoverHash && !isNonEmptyString(rawCoverHash)) return null;

  const rawAudioUpdatedAtMs = raw.audioUpdatedAtMs;
  const hasAudioUpdatedAtMs = rawAudioUpdatedAtMs !== undefined || "audioUpdatedAtMs" in raw;
  if (hasAudioUpdatedAtMs && !isSafeInt(rawAudioUpdatedAtMs)) return null;

  const out: Record<string, unknown> = {
    id: id as TrackId,
    title,
    artist,
  };
  if (hasArtists) out.artists = artists;
  out.album = album;
  if (hasTrackNumber) out.trackNumber = rawTrackNumber;
  if (hasDiscNumber) out.discNumber = rawDiscNumber;
  out.durationMs = durationMs;
  out.sizeBytes = sizeBytes;
  if (hasSampleRateHz) out.sampleRateHz = rawSampleRateHz;
  if (hasBitDepth) out.bitDepth = rawBitDepth;
  if (hasBitrateKbps) out.bitrateKbps = rawBitrateKbps;
  out.codec = codec;
  if (hasReplayGainTrackDb) out.replayGainTrackDb = rawReplayGainTrackDb;
  if (hasReplayGainAlbumDb) out.replayGainAlbumDb = rawReplayGainAlbumDb;
  if (hasReplayGainTrackPeak) out.replayGainTrackPeak = rawReplayGainTrackPeak;
  if (hasReplayGainAlbumPeak) out.replayGainAlbumPeak = rawReplayGainAlbumPeak;
  out.hasLyrics = hasLyrics;
  if (hasLyricsFormat) out.lyricsFormat = rawLyricsFormat;
  if (hasCoverHash) out.coverHash = rawCoverHash;
  out.updatedAtMs = updatedAtMs;
  if (hasAudioUpdatedAtMs) out.audioUpdatedAtMs = rawAudioUpdatedAtMs;
  return out as unknown as Track;
};

const decodeMusicMemoryFast = (raw: unknown): MusicMemory | null => {
  if (!Predicate.isObject(raw)) return null;
  const id = raw.id;
  const userId = raw.userId;
  const recognizedTitle = raw.recognizedTitle;
  const recognizedArtist = raw.recognizedArtist;
  const heardAtMs = raw.heardAtMs;
  const source = raw.source;
  if (
    !isNonEmptyString(id) ||
    !isNonEmptyString(userId) ||
    !isNonEmptyString(recognizedTitle) ||
    !isNonEmptyString(recognizedArtist) ||
    !isSafeInt(heardAtMs) ||
    !isMemorySource(source)
  ) {
    return null;
  }

  const rawTrackId = raw.trackId;
  const keepTrackId = rawTrackId !== "" && (rawTrackId !== undefined || "trackId" in raw);
  if (keepTrackId && !isNonEmptyString(rawTrackId)) return null;

  const rawPlaceLabel = raw.placeLabel;
  const keepPlaceLabel =
    rawPlaceLabel !== "" && (rawPlaceLabel !== undefined || "placeLabel" in raw);
  if (keepPlaceLabel && !isNonEmptyString(rawPlaceLabel)) return null;

  const rawNote = raw.note;
  const keepNote = rawNote !== "" && (rawNote !== undefined || "note" in raw);
  if (keepNote && typeof rawNote !== "string") return null;

  const out: Record<string, unknown> = {
    id: id as MemoryId,
    userId: userId as UserId,
  };
  if (keepTrackId) out.trackId = rawTrackId as TrackId;
  out.recognizedTitle = recognizedTitle;
  out.recognizedArtist = recognizedArtist;
  out.heardAtMs = heardAtMs;
  if (keepPlaceLabel) out.placeLabel = rawPlaceLabel;
  if (keepNote) out.note = rawNote;
  out.source = source;
  return out as unknown as MusicMemory;
};

const decodeListeningHistoryEntryFast = (raw: unknown): ListeningHistoryEntry | null => {
  if (!Predicate.isObject(raw)) return null;
  const trackId = raw.trackId;
  const lastPlayedAtMs = raw.lastPlayedAtMs;
  const lastPositionMs = raw.lastPositionMs;
  const playCount = raw.playCount;
  if (
    !isNonEmptyString(trackId) ||
    !isSafeInt(lastPlayedAtMs) ||
    !isNonNegativeSafeInt(lastPositionMs) ||
    !isSafeInt(playCount) ||
    playCount < 1
  ) {
    return null;
  }
  return {
    trackId: trackId as TrackId,
    lastPlayedAtMs,
    lastPositionMs,
    playCount,
  };
};

export const parseTrack = (raw: unknown): Track => {
  const track = decodeTrackFast(raw);
  if (track === null) throw new Error("Invalid track payload");
  return track;
};

export const parseLibraryStats = (raw: unknown): LibraryStats =>
  decodeSync(LibraryStatsSchema, raw, "Invalid library stats payload");

export const parseSyncDeltaResponse = (raw: unknown): SyncDeltaResponse => {
  if (!Predicate.isObject(raw)) throw new Error("Invalid sync delta payload");
  const fromCursor = raw.fromCursor;
  const cursor = raw.cursor;
  const hasMore = raw.hasMore;
  const rawUpserted = raw.upsertedTracks;
  const rawRemoved = raw.removedTrackIds;
  if (
    !isNonNegativeSafeInt(fromCursor) ||
    !isNonNegativeSafeInt(cursor) ||
    typeof hasMore !== "boolean" ||
    !Array.isArray(rawUpserted) ||
    !Array.isArray(rawRemoved)
  ) {
    throw new Error("Invalid sync delta payload");
  }

  const rawServerMaxCursor = raw.serverMaxCursor;
  const hasServerMaxCursor = rawServerMaxCursor !== undefined || "serverMaxCursor" in raw;
  if (
    hasServerMaxCursor &&
    rawServerMaxCursor !== undefined &&
    typeof rawServerMaxCursor !== "number"
  ) {
    throw new Error("Invalid sync delta payload");
  }

  const upsertedTracks = new Array<Track>(rawUpserted.length);
  for (let i = 0; i < rawUpserted.length; i += 1) {
    const track = decodeTrackFast(rawUpserted[i]);
    if (track === null) throw new Error("Invalid sync delta payload");
    upsertedTracks[i] = track;
  }

  const removedTrackIds = new Array<TrackId>(rawRemoved.length);
  for (let i = 0; i < rawRemoved.length; i += 1) {
    const id = rawRemoved[i];
    if (!isNonEmptyString(id)) throw new Error("Invalid sync delta payload");
    removedTrackIds[i] = id as TrackId;
  }

  const out: {
    fromCursor: number;
    cursor: number;
    hasMore: boolean;
    upsertedTracks: Array<Track>;
    removedTrackIds: Array<TrackId>;
    serverMaxCursor?: number | undefined;
  } = {
    fromCursor,
    cursor,
    hasMore,
    upsertedTracks,
    removedTrackIds,
  };
  if (hasServerMaxCursor) {
    out.serverMaxCursor = rawServerMaxCursor;
  }
  return out;
};

const isLyricsTimingSource = (value: unknown): value is LyricsTimingSource =>
  typeof value === "string" && LYRICS_TIMING_SOURCE_SET.has(value);

const isLyricVoice = (value: unknown): value is LyricVoice =>
  typeof value === "string" && LYRIC_VOICE_SET.has(value);

const decodeTrackIdArrayFast = (raw: unknown): Array<TrackId> | null => {
  if (!Array.isArray(raw)) return null;
  const out = new Array<TrackId>(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const id = raw[i];
    if (!isNonEmptyString(id)) return null;
    out[i] = id as TrackId;
  }
  return out;
};

const decodePlaybackQueueStateFast = (raw: unknown): PlaybackQueueState | null => {
  if (!Predicate.isObject(raw)) return null;
  const userId = raw.userId;
  const trackIds = decodeTrackIdArrayFast(raw.trackIds);
  const currentIndex = raw.currentIndex;
  const positionMs = raw.positionMs;
  const isPlaying = raw.isPlaying;
  const revision = raw.revision;
  const updatedAtMs = raw.updatedAtMs;
  if (
    !isNonEmptyString(userId) ||
    trackIds === null ||
    !isSafeInt(currentIndex) ||
    currentIndex < -1 ||
    !isNonNegativeSafeInt(positionMs) ||
    typeof isPlaying !== "boolean" ||
    !isNonNegativeSafeInt(revision) ||
    !isSafeInt(updatedAtMs)
  ) {
    return null;
  }
  const rawMembershipRevision = raw.membershipRevision;
  const hasMembershipRevision = rawMembershipRevision !== undefined || "membershipRevision" in raw;
  if (hasMembershipRevision && !isNonNegativeSafeInt(rawMembershipRevision)) return null;

  const out: Record<string, unknown> = {
    userId: userId as UserId,
    trackIds,
    currentIndex,
    positionMs,
    isPlaying,
    revision,
  };
  if (hasMembershipRevision) {
    out.membershipRevision = rawMembershipRevision;
  }
  out.updatedAtMs = updatedAtMs;
  return out as unknown as PlaybackQueueState;
};

const decodePlaybackQueueStatePatchFast = (raw: unknown): PlaybackQueueStatePatch | null => {
  if (!Predicate.isObject(raw)) return null;
  const userId = raw.userId;
  const currentIndex = raw.currentIndex;
  const positionMs = raw.positionMs;
  const isPlaying = raw.isPlaying;
  const revision = raw.revision;
  const membershipRevision = raw.membershipRevision;
  const updatedAtMs = raw.updatedAtMs;
  if (
    !isNonEmptyString(userId) ||
    !isSafeInt(currentIndex) ||
    currentIndex < -1 ||
    !isNonNegativeSafeInt(positionMs) ||
    typeof isPlaying !== "boolean" ||
    !isNonNegativeSafeInt(revision) ||
    !isNonNegativeSafeInt(membershipRevision) ||
    !isSafeInt(updatedAtMs)
  ) {
    return null;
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

const decodeLibraryPlaylistFast = (raw: unknown): LibraryPlaylist | null => {
  if (!Predicate.isObject(raw)) return null;
  const name = raw.name;
  const trackIds = decodeTrackIdArrayFast(raw.trackIds);
  if (!isNonEmptyString(name) || trackIds === null) return null;

  const rawDescription = raw.description;
  const hasDescription = rawDescription !== undefined || "description" in raw;
  if (hasDescription && typeof rawDescription !== "string") return null;

  const rawCreatedAtMs = raw.createdAtMs;
  const hasCreatedAtMs = rawCreatedAtMs !== undefined || "createdAtMs" in raw;
  if (hasCreatedAtMs && !isSafeInt(rawCreatedAtMs)) return null;

  const rawCopyOf = raw.copyOf;
  const hasCopyOf = rawCopyOf !== undefined || "copyOf" in raw;
  if (hasCopyOf && typeof rawCopyOf !== "string") return null;

  const out: Record<string, unknown> = { name, trackIds };
  if (hasDescription) out.description = rawDescription;
  if (hasCreatedAtMs) out.createdAtMs = rawCreatedAtMs;
  if (hasCopyOf) out.copyOf = rawCopyOf;
  return out as unknown as LibraryPlaylist;
};

const decodeLyricWordPartFast = (raw: unknown): LyricWordPart | null => {
  if (!Predicate.isObject(raw)) return null;
  const startMs = raw.startMs;
  const endMs = raw.endMs;
  const text = raw.text;
  if (!isSafeInt(startMs) || !isSafeInt(endMs) || typeof text !== "string") return null;
  return { startMs, endMs, text };
};

const decodeLyricWordFast = (raw: unknown): LyricWord | null => {
  if (!Predicate.isObject(raw)) return null;
  const startMs = raw.startMs;
  const endMs = raw.endMs;
  const text = raw.text;
  if (!isSafeInt(startMs) || !isSafeInt(endMs) || typeof text !== "string") return null;

  const rawSpaceBefore = raw.spaceBefore;
  const hasSpaceBefore = rawSpaceBefore !== undefined || "spaceBefore" in raw;
  if (hasSpaceBefore && typeof rawSpaceBefore !== "boolean") return null;

  let parts: Array<LyricWordPart> | undefined;
  const rawParts = raw.parts;
  const hasParts = rawParts !== undefined || "parts" in raw;
  if (hasParts) {
    if (!Array.isArray(rawParts)) return null;
    parts = new Array<LyricWordPart>(rawParts.length);
    for (let i = 0; i < rawParts.length; i += 1) {
      const part = decodeLyricWordPartFast(rawParts[i]);
      if (part === null) return null;
      parts[i] = part;
    }
  }

  const rawRomanization = raw.romanization;
  const hasRomanization = rawRomanization !== undefined || "romanization" in raw;
  if (hasRomanization && typeof rawRomanization !== "string") return null;

  const out: Record<string, unknown> = { startMs, endMs, text };
  if (hasSpaceBefore) out.spaceBefore = rawSpaceBefore;
  if (hasParts) out.parts = parts;
  if (hasRomanization) out.romanization = rawRomanization;
  return out as unknown as LyricWord;
};

const decodeStringRecordFast = (raw: unknown): Record<string, string> | null => {
  if (!Predicate.isObject(raw)) return null;
  if (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null) {
    return null;
  }
  const keys = Object.keys(raw);
  const out: Record<string, string> = {};
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (key === "__proto__") return null;
    const value = raw[key];
    if (typeof value !== "string") return null;
    out[key] = value;
  }
  return out;
};

const decodeLyricsDocumentFast = (raw: unknown): LyricsDocument | null => {
  if (!Predicate.isObject(raw)) return null;
  const trackId = raw.trackId;
  const format = raw.format === "synced" ? "lrc" : raw.format;
  if (!isNonEmptyString(trackId) || !isLyricsFormat(format)) return null;

  const rawLanguage = raw.language;
  const keepLanguage = isNonEmptyString(rawLanguage);

  const rawTimingSource = raw.timingSource;
  const keepTimingSource = rawTimingSource !== null && rawTimingSource !== undefined;
  if (keepTimingSource && !isLyricsTimingSource(rawTimingSource)) return null;

  const rawLines = Array.isArray(raw.lines) ? raw.lines : [];
  const lines = new Array<LyricLine>(rawLines.length);
  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i];
    if (!Predicate.isObject(rawLine)) return null;
    const next = rawLines[i + 1];
    const nextStartMs = Predicate.isObject(next) && isInt(next.startMs) ? next.startMs : undefined;
    const startMs = isInt(rawLine.startMs) ? rawLine.startMs : 0;
    const endMs = isInt(rawLine.endMs) ? rawLine.endMs : (nextStartMs ?? startMs);
    const text = rawLine.text;
    const voice = isNonEmptyString(rawLine.voice) ? rawLine.voice : "lead";
    if (
      !isSafeInt(startMs) ||
      !isSafeInt(endMs) ||
      typeof text !== "string" ||
      !isLyricVoice(voice)
    ) {
      return null;
    }

    const rawRomanization = rawLine.romanization;
    const hasRomanization = rawRomanization !== undefined || "romanization" in rawLine;
    if (hasRomanization && typeof rawRomanization !== "string") return null;

    const rawTranslation = rawLine.translation;
    const hasTranslation = rawTranslation !== undefined || "translation" in rawLine;
    if (hasTranslation && typeof rawTranslation !== "string") return null;

    let translations: Record<string, string> | undefined;
    const rawTranslations = rawLine.translations;
    const hasTranslations = rawTranslations !== undefined || "translations" in rawLine;
    if (hasTranslations) {
      const decoded = decodeStringRecordFast(rawTranslations);
      if (decoded === null) return null;
      translations = decoded;
    }

    const rawWords = Array.isArray(rawLine.words) ? rawLine.words : [];
    const words = new Array<LyricWord>(rawWords.length);
    for (let j = 0; j < rawWords.length; j += 1) {
      const word = decodeLyricWordFast(rawWords[j]);
      if (word === null) return null;
      words[j] = word;
    }

    const lineOut: Record<string, unknown> = { startMs, endMs, text };
    if (hasRomanization) lineOut.romanization = rawRomanization;
    if (hasTranslation) lineOut.translation = rawTranslation;
    if (hasTranslations) lineOut.translations = translations;
    lineOut.voice = voice;
    lineOut.words = words;
    lines[i] = lineOut as unknown as LyricLine;
  }

  const out: Record<string, unknown> = {
    trackId: trackId as TrackId,
    format: format as LyricsFormat,
  };
  if (keepLanguage) out.language = rawLanguage;
  if (keepTimingSource) out.timingSource = rawTimingSource;
  out.lines = lines;
  return out as unknown as LyricsDocument;
};

const decodeSyncEventFast = (raw: unknown): SyncEvent | null => {
  if (!Predicate.isObject(raw)) return null;
  const tag = raw._tag;
  const cursor = raw.cursor;
  if (!isNonNegativeSafeInt(cursor)) return null;

  switch (tag) {
    case "TrackUpserted": {
      const track = decodeTrackFast(raw.track);
      if (track === null) return null;
      return { _tag: "TrackUpserted", cursor, track };
    }
    case "TrackRemoved": {
      if (!isNonEmptyString(raw.trackId)) return null;
      return { _tag: "TrackRemoved", cursor, trackId: raw.trackId as TrackId };
    }
    case "MemoryRecorded": {
      const rawMemory = raw.memory;
      if (
        !Predicate.isObject(rawMemory) ||
        rawMemory.trackId === "" ||
        rawMemory.placeLabel === "" ||
        rawMemory.note === ""
      ) {
        return null;
      }
      const memory = decodeMusicMemoryFast(rawMemory);
      if (memory === null) return null;
      return { _tag: "MemoryRecorded", cursor, memory };
    }
    case "MemoryDeleted": {
      if (!isNonEmptyString(raw.memoryId)) return null;
      return { _tag: "MemoryDeleted", cursor, memoryId: raw.memoryId as MemoryId };
    }
    case "PlaylistsChanged": {
      if (!isNonEmptyString(raw.userId) || !Array.isArray(raw.playlists)) return null;
      const playlists = new Array<LibraryPlaylist>(raw.playlists.length);
      for (let i = 0; i < raw.playlists.length; i += 1) {
        const playlist = decodeLibraryPlaylistFast(raw.playlists[i]);
        if (playlist === null) return null;
        playlists[i] = playlist;
      }
      return {
        _tag: "PlaylistsChanged",
        cursor,
        userId: raw.userId as UserId,
        playlists,
      };
    }
    case "FavoritesChanged": {
      if (!isNonEmptyString(raw.userId)) return null;
      const trackIds = decodeTrackIdArrayFast(raw.trackIds);
      if (trackIds === null) return null;
      return {
        _tag: "FavoritesChanged",
        cursor,
        userId: raw.userId as UserId,
        trackIds,
      };
    }
    case "FavoriteToggled": {
      if (
        !isNonEmptyString(raw.userId) ||
        !isNonEmptyString(raw.trackId) ||
        typeof raw.favorite !== "boolean" ||
        !isSafeInt(raw.updatedAtMs)
      ) {
        return null;
      }
      return {
        _tag: "FavoriteToggled",
        cursor,
        userId: raw.userId as UserId,
        trackId: raw.trackId as TrackId,
        favorite: raw.favorite,
        updatedAtMs: raw.updatedAtMs,
      };
    }
    case "QueueChanged": {
      const queue = decodePlaybackQueueStateFast(raw.queue);
      if (queue === null) return null;
      return { _tag: "QueueChanged", cursor, queue };
    }
    case "QueueStateChanged": {
      const state = decodePlaybackQueueStatePatchFast(raw.state);
      if (state === null) return null;
      return { _tag: "QueueStateChanged", cursor, state };
    }
    case "HistoryChanged": {
      if (!isNonEmptyString(raw.userId)) return null;
      const entry = decodeListeningHistoryEntryFast(raw.entry);
      if (entry === null) return null;
      return {
        _tag: "HistoryChanged",
        cursor,
        userId: raw.userId as UserId,
        entry,
      };
    }
    default:
      return null;
  }
};

const decodeSyncEventsResponseFast = (raw: unknown): SyncEventsResponse | null => {
  if (!Predicate.isObject(raw)) return null;
  const fromCursor = raw.fromCursor;
  const cursor = raw.cursor;
  const serverMaxCursor = raw.serverMaxCursor;
  const hasMore = raw.hasMore;
  const rawEvents = raw.events;
  if (
    !isNonNegativeSafeInt(fromCursor) ||
    !isNonNegativeSafeInt(cursor) ||
    !isNonNegativeSafeInt(serverMaxCursor) ||
    typeof hasMore !== "boolean" ||
    !Array.isArray(rawEvents)
  ) {
    return null;
  }
  const events = new Array<SyncEvent>(rawEvents.length);
  for (let i = 0; i < rawEvents.length; i += 1) {
    const event = decodeSyncEventFast(rawEvents[i]);
    if (event === null) return null;
    events[i] = event;
  }
  return { fromCursor, cursor, serverMaxCursor, hasMore, events };
};

const decodeHistoryMlTrackPriorFast = (raw: unknown): HistoryMlTrackPrior | null => {
  if (!Predicate.isObject(raw)) return null;
  const trackId = raw.trackId;
  const plays = raw.plays;
  const firstPlayedAtMs = raw.firstPlayedAtMs;
  const lastPlayedAtMs = raw.lastPlayedAtMs;
  const daypartPlays = decodeNonNegativeIntArray(raw.daypartPlays);
  if (
    !isNonEmptyString(trackId) ||
    !isSafeInt(plays) ||
    plays < 1 ||
    !isNonNegativeSafeInt(firstPlayedAtMs) ||
    !isNonNegativeSafeInt(lastPlayedAtMs) ||
    daypartPlays === null
  ) {
    return null;
  }
  const out: Record<string, unknown> = {
    trackId,
    plays,
    firstPlayedAtMs,
    lastPlayedAtMs,
    daypartPlays,
  };
  for (const key of ["recentExposure", "recentMomentum", "preSilencePlays"] as const) {
    const value = raw[key];
    const present = value !== undefined || key in raw;
    if (!present) continue;
    if (value !== undefined && !isNonNegativeFinite(value)) return null;
    out[key] = value;
  }
  return out as unknown as HistoryMlTrackPrior;
};

const decodeHistoryMlArtistPriorFast = (raw: unknown): HistoryMlArtistPrior | null => {
  if (!Predicate.isObject(raw)) return null;
  const artist = raw.artist;
  const plays = raw.plays;
  const lastPlayedAtMs = raw.lastPlayedAtMs;
  if (
    typeof artist !== "string" ||
    !isSafeInt(plays) ||
    plays < 1 ||
    !isNonNegativeSafeInt(lastPlayedAtMs)
  ) {
    return null;
  }
  const out: Record<string, unknown> = { artist, plays, lastPlayedAtMs };
  const preSilencePlays = raw.preSilencePlays;
  const hasPreSilencePlays = preSilencePlays !== undefined || "preSilencePlays" in raw;
  if (hasPreSilencePlays) {
    if (preSilencePlays !== undefined && !isNonNegativeFinite(preSilencePlays)) return null;
    out.preSilencePlays = preSilencePlays;
  }
  return out as unknown as HistoryMlArtistPrior;
};

const decodeHistoryMlPriorsResponseFast = (raw: unknown): HistoryMlPriorsResponse | null => {
  if (!Predicate.isObject(raw)) return null;
  const totalPlays = raw.totalPlays;
  const earliestPlayAtMs = raw.earliestPlayAtMs;
  const latestPlayAtMs = raw.latestPlayAtMs;
  const daypartPlays = decodeNonNegativeIntArray(raw.daypartPlays);
  const dayOfWeekPlays = decodeNonNegativeIntArray(raw.dayOfWeekPlays);
  const quarterPlays = decodeNonNegativeIntArray(raw.quarterPlays);
  const rawTracks = raw.tracks;
  const rawArtists = raw.artists;
  if (
    !isNonNegativeSafeInt(totalPlays) ||
    (earliestPlayAtMs !== null && !isSafeInt(earliestPlayAtMs)) ||
    (latestPlayAtMs !== null && !isSafeInt(latestPlayAtMs)) ||
    daypartPlays === null ||
    dayOfWeekPlays === null ||
    quarterPlays === null ||
    !Array.isArray(rawTracks) ||
    !Array.isArray(rawArtists)
  ) {
    return null;
  }
  const tracks = new Array<HistoryMlTrackPrior>(rawTracks.length);
  for (let i = 0; i < rawTracks.length; i += 1) {
    const track = decodeHistoryMlTrackPriorFast(rawTracks[i]);
    if (track === null) return null;
    tracks[i] = track;
  }
  const artists = new Array<HistoryMlArtistPrior>(rawArtists.length);
  for (let i = 0; i < rawArtists.length; i += 1) {
    const artist = decodeHistoryMlArtistPriorFast(rawArtists[i]);
    if (artist === null) return null;
    artists[i] = artist;
  }
  const out: Record<string, unknown> = {
    totalPlays,
    earliestPlayAtMs,
    latestPlayAtMs,
    daypartPlays,
    dayOfWeekPlays,
    quarterPlays,
    tracks,
    artists,
  };
  const silenceOnsetByHour = raw.silenceOnsetByHour;
  const hasSilenceOnsetByHour = silenceOnsetByHour !== undefined || "silenceOnsetByHour" in raw;
  if (hasSilenceOnsetByHour) {
    if (silenceOnsetByHour !== undefined) {
      const decoded = decodeNonNegativeFiniteArray(silenceOnsetByHour);
      if (decoded === null) return null;
      out.silenceOnsetByHour = decoded;
    } else {
      out.silenceOnsetByHour = undefined;
    }
  }
  for (const key of ["silenceGapWeight", "totalPreSilencePlays"] as const) {
    const value = raw[key];
    const present = value !== undefined || key in raw;
    if (!present) continue;
    if (value !== undefined && !isNonNegativeFinite(value)) return null;
    out[key] = value;
  }
  return out as unknown as HistoryMlPriorsResponse;
};

export const parseHistoryMlPriorsResponse = (raw: unknown): HistoryMlPriorsResponse =>
  decodeHistoryMlPriorsResponseFast(raw) ??
  decodeSync(HistoryMlPriorsResponseSchema, raw, "Invalid history ML priors payload");

export const parsePlaybackQueueState = (raw: unknown): PlaybackQueueState =>
  decodePlaybackQueueStateFast(raw) ??
  decodeSync(PlaybackQueueStateSchema, raw, "Invalid queue state");

export const parsePlaybackQueueStatePatch = (raw: unknown): PlaybackQueueStatePatch =>
  decodeSync(PlaybackQueueStatePatchSchema, raw, "Invalid queue state patch");

export const parseMusicMemory = (raw: unknown): MusicMemory => {
  const memory = decodeMusicMemoryFast(raw);
  if (memory === null) throw new Error("Invalid memory payload");
  return memory;
};

export const parseListeningHistoryEntry = (raw: unknown): ListeningHistoryEntry => {
  const entry = decodeListeningHistoryEntryFast(raw);
  if (entry === null) throw new Error("Invalid history entry");
  return entry;
};

export const parseListeningHistoryResponse = (raw: unknown): ListeningHistoryResponse => {
  if (!Predicate.isObject(raw) || !Array.isArray(raw.entries)) {
    throw new Error("Invalid listening history response");
  }
  const rawEntries = raw.entries;
  const entries = new Array<ListeningHistoryEntry>(rawEntries.length);
  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = decodeListeningHistoryEntryFast(rawEntries[i]);
    if (entry === null) throw new Error("Invalid listening history response");
    entries[i] = entry;
  }
  return { entries };
};

export interface FavoritesResponse {
  readonly trackIds: ReadonlyArray<TrackId>;
  readonly favoritedAtMs: Readonly<Record<string, number>>;
}

export const sanitizeFavoriteTimestamps = (raw: unknown): Record<string, number> => {
  const favoritedAtMs: Record<string, number> = {};
  if (Predicate.isObject(raw)) {
    for (const [key, value] of Object.entries(raw)) {
      if (
        isNonEmptyString(key) &&
        typeof value === "number" &&
        Number.isFinite(value) &&
        value > 0
      ) {
        favoritedAtMs[key] = Math.round(value);
      }
    }
  }
  return favoritedAtMs;
};

export const parseFavoritesWithTimestamps = (raw: unknown): FavoritesResponse => {
  if (!Predicate.isObject(raw) || !Array.isArray(raw.trackIds)) {
    throw new Error("Invalid favorites response");
  }
  const rawIds = raw.trackIds;
  const trackIds = new Array<TrackId>(rawIds.length);
  for (let i = 0; i < rawIds.length; i += 1) {
    const id = rawIds[i];
    if (!isNonEmptyString(id)) throw new Error("Invalid favorites response");
    trackIds[i] = id as TrackId;
  }
  const favoritedAtMs = sanitizeFavoriteTimestamps(raw.favoritedAtMs);
  for (const key of Object.keys(favoritedAtMs)) {
    if (!isSafeInt(favoritedAtMs[key])) throw new Error("Invalid favorites response");
  }
  return { trackIds, favoritedAtMs };
};

export type FavoriteMutationResult =
  | {
      readonly kind: "delta";
      readonly trackId: TrackId;
      readonly favorite: boolean;
      readonly updatedAtMs: number;
    }
  | {
      readonly kind: "snapshot";
      readonly trackIds: ReadonlyArray<TrackId>;
      readonly favoritedAtMs: Readonly<Record<string, number>>;
    };

export const parseFavoriteMutationResponse = (raw: unknown): FavoriteMutationResult => {
  if (Predicate.isObject(raw) && Array.isArray(raw.trackIds)) {
    const snapshot = parseFavoritesWithTimestamps(raw);
    return { kind: "snapshot", ...snapshot };
  }
  if (
    Predicate.isObject(raw) &&
    isNonEmptyString(raw.trackId) &&
    typeof raw.favorite === "boolean" &&
    isSafeInt(raw.updatedAtMs)
  ) {
    return {
      kind: "delta",
      trackId: raw.trackId as TrackId,
      favorite: raw.favorite,
      updatedAtMs: raw.updatedAtMs,
    };
  }
  throw new Error("Invalid favorite mutation response");
};

const normalizeLyricsDocumentRaw = (raw: unknown): unknown => {
  if (!Predicate.isObject(raw)) return raw;
  const lines = Array.isArray(raw.lines) ? raw.lines : [];
  const normalizedLines = lines.map((line, index) => {
    if (!Predicate.isObject(line)) return line;
    const next = lines[index + 1];
    const nextStartMs = Predicate.isObject(next) && isInt(next.startMs) ? next.startMs : undefined;
    const startMs = isInt(line.startMs) ? line.startMs : 0;
    const normalizedLine: Record<string, unknown> = Object.assign({}, line);
    normalizedLine.startMs = startMs;
    normalizedLine.endMs = isInt(line.endMs) ? line.endMs : (nextStartMs ?? startMs);
    normalizedLine.voice = isNonEmptyString(line.voice) ? line.voice : "lead";
    normalizedLine.words = Array.isArray(line.words) ? line.words : [];
    return normalizedLine;
  });
  const format = raw.format === "synced" ? "lrc" : raw.format;
  const normalized: Record<string, unknown> = { ...raw, format, lines: normalizedLines };
  if (!isNonEmptyString(raw.language)) delete normalized.language;
  if (raw.timingSource === null || raw.timingSource === undefined) {
    delete normalized.timingSource;
  }
  return normalized;
};

export const parseLyricsDocument = (raw: unknown): LyricsDocument =>
  decodeLyricsDocumentFast(raw) ??
  decodeSync(LyricsDocumentSchema, normalizeLyricsDocumentRaw(raw), "Invalid lyrics document");

export const parseProviderSettingsResponse = (raw: unknown): ProviderSettingsResponse =>
  decodeSync(ProviderSettingsResponseSchema, raw, "Invalid provider settings payload");

const decodeEnvironmentCapabilities = Schema.decodeUnknownSync(EnvironmentCapabilitiesSchema);
const decodeWsServerMessage = Schema.decodeUnknownSync(WsServerMessageSchema);

export const parseEnvironmentCapabilities = (raw: unknown): EnvironmentCapabilities => {
  if (!Predicate.isObject(raw)) throw new InvalidCapabilitiesError();
  if (
    !isNonEmptyString(raw.environmentId) ||
    !isNonEmptyString(raw.name) ||
    !isNonEmptyString(raw.version) ||
    !Predicate.isObject(raw.features)
  ) {
    throw new InvalidCapabilitiesError();
  }
  if (raw.relay !== undefined) {
    if (
      !Predicate.isObject(raw.relay) ||
      !isNonEmptyString(raw.relay.relayUrl) ||
      !isNonEmptyString(raw.relay.nodeId)
    ) {
      throw new InvalidCapabilitiesError();
    }
  }
  let decoded: EnvironmentCapabilities;
  try {
    decoded = decodeEnvironmentCapabilities(raw);
  } catch {
    throw new InvalidCapabilitiesError();
  }
  const normalizedFeatures: EnvironmentCapabilities["features"] = {
    streaming: decoded.features.streaming,
    transcode: decoded.features.transcode,
    liveSync: decoded.features.liveSync,
    acquisition: decoded.features.acquisition,
    sonicRadio: decoded.features.sonicRadio,
    ...(decoded.features.recognition !== undefined
      ? { recognition: decoded.features.recognition }
      : {}),
    scan: decoded.features.scan,
    openSubsonic: decoded.features.openSubsonic,
  };
  return {
    environmentId: decoded.environmentId,
    name: decoded.name,
    kind: decoded.kind,
    version: decoded.version,
    features: normalizedFeatures,
    ...(decoded.relay !== undefined
      ? { relay: { relayUrl: decoded.relay.relayUrl, nodeId: decoded.relay.nodeId } }
      : {}),
  };
};

export const parseWsServerMessage = (raw: unknown): WsServerMessage => {
  if (!Predicate.isObject(raw) || typeof raw._tag !== "string") {
    throw new Error("Invalid WS message");
  }
  if (raw._tag === "Hello") {
    if (raw.environmentId !== undefined && !isNonEmptyString(raw.environmentId)) {
      throw new Error("Invalid Hello frame");
    }
    if (raw.capabilities !== undefined) {
      parseEnvironmentCapabilities(raw.capabilities);
    }
  }
  try {
    const decoded = decodeWsServerMessage(raw);
    if (decoded._tag === "Hello" && decoded.capabilities !== undefined) {
      const capabilities = parseEnvironmentCapabilities(decoded.capabilities);
      return {
        ...decoded,
        capabilities,
      };
    }
    return decoded;
  } catch {
    if (raw._tag === "Hello") throw new Error("Invalid Hello frame");
    if (raw._tag === "FavoritesUpdated") throw new Error("Invalid FavoritesUpdated frame");
    if (raw._tag === "FavoriteToggled") throw new Error("Invalid FavoriteToggled frame");
    if (raw._tag === "LibraryUpdated") throw new Error("Invalid LibraryUpdated frame");
    if (raw._tag === "MemoryDeleted") throw new Error("Invalid MemoryDeleted frame");
    if (raw._tag === "MemoriesUpdated") throw new Error("Invalid MemoriesUpdated frame");
    if (raw._tag === "Pong") throw new Error("Invalid Pong frame");
    throw new Error("Unknown WS message tag");
  }
};

export const parseSyncEventsResponse = (raw: unknown): SyncEventsResponse =>
  decodeSyncEventsResponseFast(raw) ??
  decodeSync(SyncEventsResponseSchema, raw, "Invalid sync events response");

const normalizeMetadataCandidateRaw = (raw: unknown): unknown => {
  if (!Predicate.isObject(raw)) return raw;
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (
      (key === "artworkUrl" || key === "artworkThumbUrl") &&
      (typeof value !== "string" || value.length === 0)
    ) {
      continue;
    }
    if (key === "durationMs" && typeof value === "number" && value <= 0) continue;
    normalized[key] = value;
  }
  if (typeof normalized.album === "string" && normalized.album.trim().length === 0) {
    normalized.album = "Single";
  }
  if (typeof normalized.albumArtist === "string" && normalized.albumArtist.trim().length === 0) {
    normalized.albumArtist = typeof normalized.artist === "string" ? normalized.artist : "";
  }
  return normalized;
};

export const parseMetadataCandidate = (raw: unknown): MetadataCandidate =>
  decodeSync(
    MetadataCandidateSchema,
    normalizeMetadataCandidateRaw(raw),
    "Invalid metadata candidate payload",
  );

const normalizeMetadataCandidatesRaw = (raw: unknown): unknown => {
  if (!Predicate.isObject(raw)) return raw;
  const current = Predicate.isObject(raw.current)
    ? (() => {
        const normalizedCurrent: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(raw.current)) {
          if (value === undefined) continue;
          if (
            (key === "coverHash" || key === "compilationReason" || key === "metadataSource") &&
            value === ""
          ) {
            continue;
          }
          normalizedCurrent[key] = value;
        }
        return normalizedCurrent;
      })()
    : raw.current;
  return {
    ...raw,
    ...(current !== undefined ? { current } : {}),
    ...(Array.isArray(raw.candidates)
      ? { candidates: raw.candidates.map(normalizeMetadataCandidateRaw) }
      : {}),
  };
};

export const parseTrackMetadataCandidatesResponse = (
  raw: unknown,
): TrackMetadataCandidatesResponse =>
  decodeSync(
    TrackMetadataCandidatesResponseSchema,
    normalizeMetadataCandidatesRaw(raw),
    "Invalid track metadata candidates response",
  );

export const parseApplyTrackMetadataResponse = (raw: unknown): ApplyTrackMetadataResponse =>
  decodeSync(ApplyTrackMetadataResponseSchema, raw, "Invalid apply track metadata response");

export const parseLyricsCandidate = (raw: unknown): LyricsCandidate =>
  decodeSync(LyricsCandidateSchema, raw, "Invalid lyrics candidate payload");

const normalizeLyricsCandidatesRaw = (raw: unknown): unknown => {
  if (!Predicate.isObject(raw) || !Array.isArray(raw.candidates)) return raw;
  return {
    ...raw,
    candidates: raw.candidates.map((candidate) => {
      if (!Predicate.isObject(candidate)) return candidate;
      const normalized: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(candidate)) {
        if ((key === "album" || key === "durationMs") && value === undefined) continue;
        if (key === "album" && value === "") continue;
        if (key === "durationMs" && isInt(value) && value <= 0) continue;
        normalized[key] = value;
      }
      return normalized;
    }),
  };
};

export const parseTrackLyricsCandidatesResponse = (raw: unknown): TrackLyricsCandidatesResponse =>
  decodeSync(
    TrackLyricsCandidatesResponseSchema,
    normalizeLyricsCandidatesRaw(raw),
    "Invalid track lyrics candidates response",
  );

export const parseApplyTrackLyricsResponse = (raw: unknown): ApplyTrackLyricsResponse =>
  decodeSync(ApplyTrackLyricsResponseSchema, raw, "Invalid apply track lyrics response");

export const parseArtistDetailResponse = (raw: unknown): ArtistDetailResponse =>
  decodeSync(ArtistDetailResponseSchema, raw, "Invalid artist detail response");

export const parseAlbumMetadataResponse = (raw: unknown): AlbumMetadataResponse =>
  decodeSync(AlbumMetadataResponseSchema, raw, "Invalid album metadata response");

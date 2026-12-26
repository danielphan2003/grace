import * as Schema from "effect/Schema";
import {
  AlbumMetadataResponse as AlbumMetadataResponseSchema,
  ApplyTrackLyricsResponse as ApplyTrackLyricsResponseSchema,
  ApplyTrackMetadataResponse as ApplyTrackMetadataResponseSchema,
  ArtistDetailResponse as ArtistDetailResponseSchema,
  EnvironmentCapabilities as EnvironmentCapabilitiesSchema,
  LibraryStats as LibraryStatsSchema,
  LyricsCandidate as LyricsCandidateSchema,
  LyricsDocument as LyricsDocumentSchema,
  MetadataCandidate as MetadataCandidateSchema,
  PlaybackQueueState as PlaybackQueueStateSchema,
  PlaybackQueueStatePatch as PlaybackQueueStatePatchSchema,
  ProviderSettingsResponse as ProviderSettingsResponseSchema,
  SyncEventsResponse as SyncEventsResponseSchema,
  TrackLyricsCandidatesResponse as TrackLyricsCandidatesResponseSchema,
  TrackMetadataCandidatesResponse as TrackMetadataCandidatesResponseSchema,
  WsServerMessage as WsServerMessageSchema,
} from "@grace/contracts";
import type {
  AlbumMetadataResponse,
  ApplyTrackLyricsResponse,
  ApplyTrackMetadataResponse,
  ArtistDetailResponse,
  EnvironmentCapabilities,
  LibraryStats,
  ListeningHistoryEntry,
  ListeningHistoryResponse,
  LyricsCandidate,
  LyricsDocument,
  MemoryId,
  MetadataCandidate,
  MusicMemory,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  ProviderSettingsResponse,
  SyncDeltaResponse,
  SyncEventsResponse,
  Track,
  TrackId,
  TrackLyricsCandidatesResponse,
  TrackMetadataCandidatesResponse,
  UserId,
  WsServerMessage,
} from "@grace/contracts";

export class InvalidCapabilitiesError extends Error {
  constructor() {
    super("Invalid capabilities payload");
    this.name = "InvalidCapabilitiesError";
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

export const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);

export const isSyncCursor = (value: unknown): value is number => isInt(value) && value >= 0;

export const audioRevisionOf = (track: Track): string =>
  `${track.audioUpdatedAtMs ?? track.updatedAtMs}:${track.sizeBytes}`;

export const isOnDemandTrackId = (id: string): boolean =>
  id.startsWith("od_") || id.startsWith("yt_");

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
  if (!isRecord(raw)) return DEFAULT_LYRICS_PREFS;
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

const decodeSync = <A, I>(
  schema: Schema.ConstraintCodec<A, I, never, never>,
  raw: unknown,
  message: string,
): A => {
  try {
    return Schema.decodeUnknownSync(schema)(raw);
  } catch {
    throw new Error(message);
  }
};

const isSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isAudioCodec = (value: unknown): value is Track["codec"] => {
  switch (value) {
    case "flac":
    case "opus":
    case "aac":
    case "mp3":
    case "alac":
    case "wav":
      return true;
    default:
      return false;
  }
};

const isLyricsFormat = (value: unknown): value is NonNullable<Track["lyricsFormat"]> => {
  switch (value) {
    case "ttml":
    case "elrc":
    case "lrc":
    case "plain":
      return true;
    default:
      return false;
  }
};

const isMemorySource = (value: unknown): value is MusicMemory["source"] =>
  value === "listen" || value === "playback";

const decodeTrackFast = (raw: unknown): Track | null => {
  if (!isRecord(raw)) return null;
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
    !isNonNegativeInt(durationMs) ||
    !isNonNegativeInt(sizeBytes) ||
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
  if (!isRecord(raw)) return null;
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
  if (!isRecord(raw)) return null;
  const trackId = raw.trackId;
  const lastPlayedAtMs = raw.lastPlayedAtMs;
  const lastPositionMs = raw.lastPositionMs;
  const playCount = raw.playCount;
  if (
    !isNonEmptyString(trackId) ||
    !isSafeInt(lastPlayedAtMs) ||
    !isNonNegativeInt(lastPositionMs) ||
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
  if (!isRecord(raw)) throw new Error("Invalid sync delta payload");
  const fromCursor = raw.fromCursor;
  const cursor = raw.cursor;
  const hasMore = raw.hasMore;
  const rawUpserted = raw.upsertedTracks;
  const rawRemoved = raw.removedTrackIds;
  if (
    !isNonNegativeInt(fromCursor) ||
    !isNonNegativeInt(cursor) ||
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

export const parsePlaybackQueueState = (raw: unknown): PlaybackQueueState =>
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
  if (!isRecord(raw) || !Array.isArray(raw.entries)) {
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
  if (isRecord(raw)) {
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
  if (!isRecord(raw) || !Array.isArray(raw.trackIds)) {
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

const normalizeLyricsDocumentRaw = (raw: unknown): unknown => {
  if (!isRecord(raw)) return raw;
  const lines = Array.isArray(raw.lines) ? raw.lines : [];
  const normalizedLines = lines.map((line, index) => {
    if (!isRecord(line)) return line;
    const next = lines[index + 1];
    const nextStartMs = isRecord(next) && isInt(next.startMs) ? next.startMs : undefined;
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
  decodeSync(LyricsDocumentSchema, normalizeLyricsDocumentRaw(raw), "Invalid lyrics document");

export const parseProviderSettingsResponse = (raw: unknown): ProviderSettingsResponse =>
  decodeSync(ProviderSettingsResponseSchema, raw, "Invalid provider settings payload");

const decodeEnvironmentCapabilities = Schema.decodeUnknownSync(EnvironmentCapabilitiesSchema);
const decodeWsServerMessage = Schema.decodeUnknownSync(WsServerMessageSchema);

export const parseEnvironmentCapabilities = (raw: unknown): EnvironmentCapabilities => {
  if (!isRecord(raw)) throw new InvalidCapabilitiesError();
  if (
    !isNonEmptyString(raw.environmentId) ||
    !isNonEmptyString(raw.name) ||
    !isNonEmptyString(raw.version) ||
    !isRecord(raw.features)
  ) {
    throw new InvalidCapabilitiesError();
  }
  if (raw.relay !== undefined) {
    if (
      !isRecord(raw.relay) ||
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
  if (!isRecord(raw) || typeof raw._tag !== "string") {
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
  decodeSync(SyncEventsResponseSchema, raw, "Invalid sync events response");

const normalizeMetadataCandidateRaw = (raw: unknown): unknown => {
  if (!isRecord(raw)) return raw;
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
  if (!isRecord(raw)) return raw;
  const current = isRecord(raw.current)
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
  if (!isRecord(raw) || !Array.isArray(raw.candidates)) return raw;
  return {
    ...raw,
    candidates: raw.candidates.map((candidate) => {
      if (!isRecord(candidate)) return candidate;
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

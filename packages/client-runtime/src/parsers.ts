import type {
  ApplyTrackLyricsResponse,
  ApplyTrackMetadataResponse,
  EnvironmentCapabilities,
  HistoryMlPriorsResponse,
  IdentifySongResponse,
  LibraryStats,
  ListeningHistoryEntry,
  ListeningHistoryResponse,
  ListeningStatsResponse,
  LyricsCandidate,
  LyricsCandidateSource,
  LyricsDocument,
  LyricsFormat,
  LyricsSyncLevel,
  MemoryId,
  MetadataCandidate,
  MetadataCandidateSource,
  MetadataReleaseType,
  MusicMemory,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  ProviderEnvironmentVariable,
  ProviderSetting,
  ProviderSettingsResponse,
  RetagFormatStatus,
  ScanSummary,
  ShazamImportReport,
  SyncDeltaResponse,
  SyncEventsResponse,
  Track,
  TrackId,
  TrackLyricsCandidatesResponse,
  TrackMetadataCandidatesResponse,
  TrackMetadataCurrent,
  WsServerMessage,
  YoutubeMusicReport,
} from "@grace/contracts";

export class InvalidCapabilitiesError extends Error {
  constructor() {
    super("Invalid capabilities payload");
    this.name = "InvalidCapabilitiesError";
  }
}

const AUDIO_CODECS = new Set(["flac", "opus", "aac", "mp3", "alac", "wav"]);
const LYRICS_FORMATS = new Set(["ttml", "elrc", "lrc", "plain"]);
const LYRIC_VOICES = new Set(["lead", "duet", "background"]);
const LISTENING_STATS_RANGES = new Set(["7d", "30d", "90d", "365d", "all"]);
const PLAY_EVENT_SOURCES = new Set(["grace", "subsonic", "backfill", "ytmusic_takeout"]);

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

export const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);

const isNonNegativeInt = (value: unknown): value is number => isInt(value) && value >= 0;

const isNonNegativeIntArray = (value: unknown): boolean =>
  Array.isArray(value) && value.every(isNonNegativeInt);

const isOptionalNonNegativeFinite = (value: unknown): boolean =>
  value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);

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

export const parseTrack = (raw: unknown): Track => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.title) ||
    !isNonEmptyString(raw.artist) ||
    !isNonEmptyString(raw.album) ||
    !isSyncCursor(raw.durationMs) ||
    !isSyncCursor(raw.sizeBytes) ||
    typeof raw.codec !== "string" ||
    !AUDIO_CODECS.has(raw.codec) ||
    typeof raw.hasLyrics !== "boolean" ||
    !isInt(raw.updatedAtMs) ||
    (raw.audioUpdatedAtMs !== undefined && !isInt(raw.audioUpdatedAtMs)) ||
    (raw.artists !== undefined &&
      (!Array.isArray(raw.artists) || !raw.artists.every(isNonEmptyString))) ||
    (raw.trackNumber !== undefined && !isInt(raw.trackNumber)) ||
    (raw.discNumber !== undefined && !isInt(raw.discNumber)) ||
    (raw.sampleRateHz !== undefined && !isInt(raw.sampleRateHz)) ||
    (raw.bitDepth !== undefined && !isInt(raw.bitDepth)) ||
    (raw.bitrateKbps !== undefined && !isInt(raw.bitrateKbps)) ||
    (raw.replayGainTrackDb !== undefined &&
      (typeof raw.replayGainTrackDb !== "number" || !Number.isFinite(raw.replayGainTrackDb))) ||
    (raw.replayGainAlbumDb !== undefined &&
      (typeof raw.replayGainAlbumDb !== "number" || !Number.isFinite(raw.replayGainAlbumDb))) ||
    (raw.replayGainTrackPeak !== undefined &&
      (typeof raw.replayGainTrackPeak !== "number" || !Number.isFinite(raw.replayGainTrackPeak))) ||
    (raw.replayGainAlbumPeak !== undefined &&
      (typeof raw.replayGainAlbumPeak !== "number" || !Number.isFinite(raw.replayGainAlbumPeak))) ||
    (raw.lyricsFormat !== undefined &&
      (typeof raw.lyricsFormat !== "string" || !LYRICS_FORMATS.has(raw.lyricsFormat))) ||
    (raw.coverHash !== undefined && !isNonEmptyString(raw.coverHash))
  ) {
    throw new Error("Invalid track payload");
  }
  return raw as unknown as Track;
};

export const parseLibraryStats = (raw: unknown): LibraryStats => {
  if (
    !isRecord(raw) ||
    !isInt(raw.trackCount) ||
    !isInt(raw.albumCount) ||
    !isInt(raw.artistCount) ||
    !isInt(raw.memoryCount) ||
    !isSyncCursor(raw.syncCursor)
  ) {
    throw new Error("Invalid library stats payload");
  }
  return raw as unknown as LibraryStats;
};

export const parseSyncDeltaResponse = (raw: unknown): SyncDeltaResponse => {
  if (
    !isRecord(raw) ||
    !isSyncCursor(raw.fromCursor) ||
    !isSyncCursor(raw.cursor) ||
    typeof raw.hasMore !== "boolean" ||
    !Array.isArray(raw.upsertedTracks) ||
    !Array.isArray(raw.removedTrackIds) ||
    !raw.removedTrackIds.every(isNonEmptyString) ||
    (raw.serverMaxCursor !== undefined && !isSyncCursor(raw.serverMaxCursor))
  ) {
    throw new Error("Invalid sync delta payload");
  }
  for (const track of raw.upsertedTracks) {
    parseTrack(track);
  }
  return raw as unknown as SyncDeltaResponse;
};

const isValidQueueCore = (raw: Record<string, unknown>): boolean =>
  isNonEmptyString(raw.userId) &&
  isInt(raw.currentIndex) &&
  raw.currentIndex >= -1 &&
  isInt(raw.positionMs) &&
  raw.positionMs >= 0 &&
  typeof raw.isPlaying === "boolean" &&
  isSyncCursor(raw.revision) &&
  isInt(raw.updatedAtMs);

export const parsePlaybackQueueState = (raw: unknown): PlaybackQueueState => {
  if (
    !isRecord(raw) ||
    !isValidQueueCore(raw) ||
    !Array.isArray(raw.trackIds) ||
    !raw.trackIds.every(isNonEmptyString) ||
    (raw.membershipRevision !== undefined && !isSyncCursor(raw.membershipRevision))
  ) {
    throw new Error("Invalid queue state");
  }
  return raw as unknown as PlaybackQueueState;
};

export const parsePlaybackQueueStatePatch = (raw: unknown): PlaybackQueueStatePatch => {
  if (!isRecord(raw) || !isValidQueueCore(raw) || !isSyncCursor(raw.membershipRevision)) {
    throw new Error("Invalid queue state patch");
  }
  return raw as unknown as PlaybackQueueStatePatch;
};

export const parseMusicMemory = (raw: unknown): MusicMemory => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.userId) ||
    !isNonEmptyString(raw.recognizedTitle) ||
    !isNonEmptyString(raw.recognizedArtist) ||
    !isInt(raw.heardAtMs) ||
    (raw.source !== "listen" && raw.source !== "playback")
  ) {
    throw new Error("Invalid memory payload");
  }
  return {
    id: raw.id as MemoryId,
    userId: raw.userId as MusicMemory["userId"],
    ...(isNonEmptyString(raw.trackId) ? { trackId: raw.trackId as TrackId } : {}),
    recognizedTitle: raw.recognizedTitle,
    recognizedArtist: raw.recognizedArtist,
    heardAtMs: raw.heardAtMs,
    ...(isNonEmptyString(raw.placeLabel) ? { placeLabel: raw.placeLabel } : {}),
    ...(typeof raw.note === "string" && raw.note.length > 0 ? { note: raw.note } : {}),
    source: raw.source,
  };
};

export const parseListeningHistoryEntry = (raw: unknown): ListeningHistoryEntry => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.trackId) ||
    !isInt(raw.lastPlayedAtMs) ||
    !isInt(raw.lastPositionMs) ||
    raw.lastPositionMs < 0 ||
    !isInt(raw.playCount) ||
    raw.playCount < 1
  ) {
    throw new Error("Invalid history entry");
  }
  return raw as unknown as ListeningHistoryEntry;
};

export const parseListeningHistoryResponse = (raw: unknown): ListeningHistoryResponse => {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) {
    throw new Error("Invalid listening history response");
  }
  for (const entry of raw.entries) {
    parseListeningHistoryEntry(entry);
  }
  return raw as unknown as ListeningHistoryResponse;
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
  if (!isRecord(raw) || !Array.isArray(raw.trackIds) || !raw.trackIds.every(isNonEmptyString)) {
    throw new Error("Invalid favorites response");
  }
  return {
    trackIds: raw.trackIds as unknown as ReadonlyArray<TrackId>,
    favoritedAtMs: sanitizeFavoriteTimestamps(raw.favoritedAtMs),
  };
};

export const parseLyricsDocument = (raw: unknown): LyricsDocument => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.trackId) ||
    typeof raw.format !== "string" ||
    (!LYRICS_FORMATS.has(raw.format) && raw.format !== "synced") ||
    (raw.language !== undefined && !isNonEmptyString(raw.language)) ||
    !Array.isArray(raw.lines)
  ) {
    throw new Error("Invalid lyrics document");
  }
  for (const line of raw.lines) {
    if (
      !isRecord(line) ||
      !isInt(line.startMs) ||
      typeof line.text !== "string" ||
      (line.endMs !== undefined && !isInt(line.endMs)) ||
      (line.romanization !== undefined && typeof line.romanization !== "string") ||
      (line.translation !== undefined && typeof line.translation !== "string") ||
      (line.voice !== undefined &&
        (typeof line.voice !== "string" || !LYRIC_VOICES.has(line.voice))) ||
      (line.words !== undefined && !Array.isArray(line.words))
    ) {
      throw new Error("Invalid lyrics document");
    }
    const words = Array.isArray(line.words) ? line.words : [];
    for (const word of words) {
      if (
        !isRecord(word) ||
        !isInt(word.startMs) ||
        !isInt(word.endMs) ||
        typeof word.text !== "string" ||
        (word.spaceBefore !== undefined && typeof word.spaceBefore !== "boolean") ||
        (word.romanization !== undefined && typeof word.romanization !== "string")
      ) {
        throw new Error("Invalid lyrics document");
      }
      if (word.parts !== undefined) {
        if (!Array.isArray(word.parts)) throw new Error("Invalid lyrics document");
        for (const part of word.parts) {
          if (
            !isRecord(part) ||
            !isInt(part.startMs) ||
            !isInt(part.endMs) ||
            typeof part.text !== "string"
          ) {
            throw new Error("Invalid lyrics document");
          }
        }
      }
    }
  }
  return raw as unknown as LyricsDocument;
};

export const parseShazamImportReport = (raw: unknown): ShazamImportReport => {
  if (
    !isRecord(raw) ||
    !isInt(raw.rows) ||
    !isInt(raw.invalid) ||
    !isInt(raw.duplicates) ||
    !isInt(raw.matched) ||
    !isInt(raw.withLocation) ||
    !isInt(raw.existing) ||
    !isInt(raw.pending) ||
    !isInt(raw.imported)
  ) {
    throw new Error("Invalid Shazam import report");
  }
  return raw as unknown as ShazamImportReport;
};

export const parseIdentifySongResponse = (raw: unknown): IdentifySongResponse => {
  if (!isRecord(raw)) throw new Error("Invalid recognition response");
  if (raw.song !== null) {
    if (
      !isRecord(raw.song) ||
      !isNonEmptyString(raw.song.title) ||
      !isNonEmptyString(raw.song.artist) ||
      !isNonEmptyString(raw.song.providerId) ||
      (raw.song.album !== undefined && typeof raw.song.album !== "string") ||
      (raw.song.durationMs !== undefined && !isInt(raw.song.durationMs)) ||
      (raw.song.artworkUrl !== undefined && typeof raw.song.artworkUrl !== "string") ||
      (raw.song.isrc !== undefined && typeof raw.song.isrc !== "string") ||
      (raw.song.confidence !== undefined &&
        (typeof raw.song.confidence !== "number" || !Number.isFinite(raw.song.confidence))) ||
      (raw.song.externalId !== undefined && typeof raw.song.externalId !== "string")
    ) {
      throw new Error("Invalid recognition response");
    }
  }
  if (raw.track !== undefined) parseTrack(raw.track);
  if (raw.memory !== undefined) parseMusicMemory(raw.memory);
  return raw as unknown as IdentifySongResponse;
};

export const parseScanSummary = (raw: unknown): ScanSummary => {
  if (
    !isRecord(raw) ||
    !isInt(raw.scannedFiles) ||
    !isInt(raw.indexedTracks) ||
    !isInt(raw.skippedUnchanged) ||
    !isInt(raw.removedTracks) ||
    !isInt(raw.lyricsIndexed) ||
    !isInt(raw.coversExtracted) ||
    !isSyncCursor(raw.syncCursor)
  ) {
    throw new Error("Invalid scan summary");
  }
  return raw as unknown as ScanSummary;
};

export const parseListeningStatsResponse = (raw: unknown): ListeningStatsResponse => {
  if (
    !isRecord(raw) ||
    typeof raw.range !== "string" ||
    !LISTENING_STATS_RANGES.has(raw.range) ||
    !isNonNegativeInt(raw.totalPlays) ||
    !isNonNegativeInt(raw.totalDurationMs) ||
    !isNonNegativeInt(raw.uniqueTracks) ||
    !isNonNegativeInt(raw.uniqueArtists) ||
    !isNonNegativeInt(raw.streakDays) ||
    !Array.isArray(raw.topTracks) ||
    !Array.isArray(raw.topArtists) ||
    !Array.isArray(raw.topAlbums) ||
    !Array.isArray(raw.recentPlays)
  ) {
    throw new Error("Invalid listening stats response");
  }
  for (const item of raw.topTracks) {
    if (
      !isRecord(item) ||
      typeof item.title !== "string" ||
      typeof item.artist !== "string" ||
      typeof item.album !== "string" ||
      !isInt(item.playCount) ||
      item.playCount < 1 ||
      !isNonNegativeInt(item.durationMs) ||
      (item.trackId !== undefined && !isNonEmptyString(item.trackId)) ||
      (item.coverHash !== undefined && typeof item.coverHash !== "string")
    ) {
      throw new Error("Invalid listening stats response");
    }
  }
  for (const item of raw.topArtists) {
    if (
      !isRecord(item) ||
      typeof item.artist !== "string" ||
      !isInt(item.playCount) ||
      item.playCount < 1 ||
      !isNonNegativeInt(item.durationMs) ||
      !isInt(item.uniqueTracks) ||
      item.uniqueTracks < 1 ||
      (item.coverHash !== undefined && typeof item.coverHash !== "string")
    ) {
      throw new Error("Invalid listening stats response");
    }
  }
  for (const item of raw.topAlbums) {
    if (
      !isRecord(item) ||
      typeof item.album !== "string" ||
      typeof item.artist !== "string" ||
      !isInt(item.playCount) ||
      item.playCount < 1 ||
      !isNonNegativeInt(item.durationMs) ||
      (item.coverHash !== undefined && typeof item.coverHash !== "string")
    ) {
      throw new Error("Invalid listening stats response");
    }
  }
  for (const item of raw.recentPlays) {
    if (
      !isRecord(item) ||
      !isInt(item.id) ||
      typeof item.title !== "string" ||
      typeof item.artist !== "string" ||
      typeof item.album !== "string" ||
      !isInt(item.playedAtMs) ||
      !isNonNegativeInt(item.durationMs) ||
      typeof item.source !== "string" ||
      !PLAY_EVENT_SOURCES.has(item.source) ||
      (item.trackId !== undefined && !isNonEmptyString(item.trackId)) ||
      (item.coverHash !== undefined && typeof item.coverHash !== "string")
    ) {
      throw new Error("Invalid listening stats response");
    }
  }
  return raw as unknown as ListeningStatsResponse;
};

export const parseHistoryMlPriorsResponse = (raw: unknown): HistoryMlPriorsResponse => {
  if (
    !isRecord(raw) ||
    !isNonNegativeInt(raw.totalPlays) ||
    !(raw.earliestPlayAtMs === null || isInt(raw.earliestPlayAtMs)) ||
    !(raw.latestPlayAtMs === null || isInt(raw.latestPlayAtMs)) ||
    !isNonNegativeIntArray(raw.daypartPlays) ||
    !isNonNegativeIntArray(raw.dayOfWeekPlays) ||
    !isNonNegativeIntArray(raw.quarterPlays) ||
    !Array.isArray(raw.tracks) ||
    !Array.isArray(raw.artists) ||
    (raw.silenceOnsetByHour !== undefined &&
      (!Array.isArray(raw.silenceOnsetByHour) ||
        !raw.silenceOnsetByHour.every(
          (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
        ))) ||
    !isOptionalNonNegativeFinite(raw.silenceGapWeight) ||
    !isOptionalNonNegativeFinite(raw.totalPreSilencePlays)
  ) {
    throw new Error("Invalid history ML priors response");
  }
  for (const track of raw.tracks) {
    if (
      !isRecord(track) ||
      !isNonEmptyString(track.trackId) ||
      !isInt(track.plays) ||
      track.plays < 1 ||
      !isNonNegativeInt(track.firstPlayedAtMs) ||
      !isNonNegativeInt(track.lastPlayedAtMs) ||
      !isNonNegativeIntArray(track.daypartPlays) ||
      !isOptionalNonNegativeFinite(track.recentExposure) ||
      !isOptionalNonNegativeFinite(track.recentMomentum) ||
      !isOptionalNonNegativeFinite(track.preSilencePlays)
    ) {
      throw new Error("Invalid history ML priors response");
    }
  }
  for (const artist of raw.artists) {
    if (
      !isRecord(artist) ||
      typeof artist.artist !== "string" ||
      !isInt(artist.plays) ||
      artist.plays < 1 ||
      !isNonNegativeInt(artist.lastPlayedAtMs) ||
      !isOptionalNonNegativeFinite(artist.preSilencePlays)
    ) {
      throw new Error("Invalid history ML priors response");
    }
  }
  return raw as unknown as HistoryMlPriorsResponse;
};

const isValidYoutubeMusicCounts = (raw: Record<string, unknown>): boolean =>
  isNonNegativeInt(raw.matched) &&
  isNonNegativeInt(raw.unmatched) &&
  (raw.importableMissing === undefined || isNonNegativeInt(raw.importableMissing));

const isValidYoutubeMusicTrack = (raw: unknown): boolean =>
  isRecord(raw) &&
  isNonEmptyString(raw.title) &&
  Array.isArray(raw.artists) &&
  raw.artists.every(isNonEmptyString) &&
  (raw.videoId === undefined || isNonEmptyString(raw.videoId)) &&
  (raw.album === undefined || typeof raw.album === "string") &&
  (raw.durationMs === undefined || isNonNegativeInt(raw.durationMs)) &&
  (raw.addedAtMs === undefined || isNonNegativeInt(raw.addedAtMs)) &&
  isNonNegativeInt(raw.orderIndex);

export const parseYoutubeMusicReport = (raw: unknown): YoutubeMusicReport => {
  if (
    !isRecord(raw) ||
    !isRecord(raw.likedTracks) ||
    !isValidYoutubeMusicCounts(raw.likedTracks) ||
    !Array.isArray(raw.playlists) ||
    !raw.playlists.every(
      (playlist) =>
        isRecord(playlist) &&
        isValidYoutubeMusicCounts(playlist) &&
        isNonEmptyString(playlist.id) &&
        isNonEmptyString(playlist.name) &&
        typeof playlist.collision === "boolean",
    ) ||
    !Array.isArray(raw.unmatchedTracks) ||
    !raw.unmatchedTracks.every(isValidYoutubeMusicTrack) ||
    (raw.acquisitionCandidates !== undefined &&
      (!Array.isArray(raw.acquisitionCandidates) ||
        !raw.acquisitionCandidates.every(isValidYoutubeMusicTrack))) ||
    (raw.acquisitionAvailable !== undefined && typeof raw.acquisitionAvailable !== "boolean") ||
    (raw.createdTracks !== undefined && !isNonNegativeInt(raw.createdTracks))
  ) {
    throw new Error("Invalid YouTube Music import report");
  }
  if (raw.playHistory !== undefined) {
    if (
      !isRecord(raw.playHistory) ||
      !isNonNegativeInt(raw.playHistory.matched) ||
      !isNonNegativeInt(raw.playHistory.unmatched) ||
      !isNonNegativeInt(raw.playHistory.inserted) ||
      (raw.playHistory.earliestAtMs !== undefined &&
        !isNonNegativeInt(raw.playHistory.earliestAtMs)) ||
      (raw.playHistory.latestAtMs !== undefined && !isNonNegativeInt(raw.playHistory.latestAtMs))
    ) {
      throw new Error("Invalid YouTube Music import report");
    }
  }
  return raw as unknown as YoutubeMusicReport;
};

const parseProviderEnvironmentVariable = (raw: unknown): ProviderEnvironmentVariable => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.name) ||
    !isNonEmptyString(raw.label) ||
    !isNonEmptyString(raw.description) ||
    typeof raw.value !== "string" ||
    typeof raw.sensitive !== "boolean" ||
    typeof raw.configured !== "boolean" ||
    (raw.source !== "stored" && raw.source !== "server" && raw.source !== "none")
  ) {
    throw new Error("Invalid provider environment variable payload");
  }
  return {
    name: raw.name,
    label: raw.label,
    description: raw.description,
    value: raw.value,
    sensitive: raw.sensitive,
    configured: raw.configured,
    source: raw.source,
  };
};

const parseProviderSetting = (raw: unknown): ProviderSetting => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.name) ||
    !isNonEmptyString(raw.description) ||
    !Array.isArray(raw.capabilities) ||
    !raw.capabilities.every(isNonEmptyString) ||
    !Array.isArray(raw.supportedEnvironments) ||
    !raw.supportedEnvironments.every(isNonEmptyString) ||
    !isRecord(raw.health) ||
    !isNonEmptyString(raw.health.state) ||
    !Array.isArray(raw.environment)
  ) {
    throw new Error("Invalid provider settings payload");
  }
  return {
    id: raw.id,
    name: raw.name,
    description: raw.description,
    capabilities: raw.capabilities,
    supportedEnvironments: raw.supportedEnvironments,
    health: { state: raw.health.state },
    environment: raw.environment.map(parseProviderEnvironmentVariable),
  };
};

export const parseProviderSettingsResponse = (raw: unknown): ProviderSettingsResponse => {
  if (!isRecord(raw) || !Array.isArray(raw.providers)) {
    throw new Error("Invalid provider settings payload");
  }
  return { providers: raw.providers.map(parseProviderSetting) };
};

export const parseEnvironmentCapabilities = (raw: unknown): EnvironmentCapabilities => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.environmentId) ||
    !isNonEmptyString(raw.name) ||
    (raw.kind !== "local" && raw.kind !== "remote" && raw.kind !== "desktop") ||
    !isNonEmptyString(raw.version) ||
    !isRecord(raw.features) ||
    typeof raw.features.streaming !== "boolean" ||
    typeof raw.features.transcode !== "boolean" ||
    typeof raw.features.liveSync !== "boolean" ||
    typeof raw.features.acquisition !== "boolean" ||
    typeof raw.features.sonicRadio !== "boolean" ||
    typeof raw.features.scan !== "boolean" ||
    typeof raw.features.openSubsonic !== "boolean" ||
    (raw.features.recognition !== undefined && typeof raw.features.recognition !== "boolean")
  ) {
    throw new InvalidCapabilitiesError();
  }
  let relay: { readonly relayUrl: string; readonly nodeId: string } | undefined;
  if (raw.relay !== undefined) {
    if (
      !isRecord(raw.relay) ||
      !isNonEmptyString(raw.relay.relayUrl) ||
      !isNonEmptyString(raw.relay.nodeId)
    ) {
      throw new InvalidCapabilitiesError();
    }
    relay = {
      relayUrl: raw.relay.relayUrl,
      nodeId: raw.relay.nodeId,
    };
  }
  return {
    environmentId: raw.environmentId,
    name: raw.name,
    kind: raw.kind,
    version: raw.version,
    features: {
      streaming: raw.features.streaming,
      transcode: raw.features.transcode,
      liveSync: raw.features.liveSync,
      acquisition: raw.features.acquisition,
      sonicRadio: raw.features.sonicRadio,
      ...(typeof raw.features.recognition === "boolean" && {
        recognition: raw.features.recognition,
      }),
      scan: raw.features.scan,
      openSubsonic: raw.features.openSubsonic,
    },
    ...(relay !== undefined ? { relay } : {}),
  };
};

function checkPlaylists(value: unknown) {
  if (
    !Array.isArray(value) ||
    !value.every(
      (p) =>
        isRecord(p) &&
        isNonEmptyString(p.name) &&
        Array.isArray(p.trackIds) &&
        p.trackIds.every(isNonEmptyString),
    )
  )
    throw new Error("Invalid playlists");
}

export const parseWsServerMessage = (raw: unknown): WsServerMessage => {
  if (!isRecord(raw) || typeof raw._tag !== "string") {
    throw new Error("Invalid WS message");
  }
  switch (raw._tag) {
    case "Hello": {
      if (raw.playlists !== undefined) checkPlaylists(raw.playlists);
      if (
        !isRecord(raw.user) ||
        !isNonEmptyString(raw.user.id) ||
        !isNonEmptyString(raw.user.username) ||
        !isNonEmptyString(raw.user.displayName) ||
        (raw.user.role !== "admin" && raw.user.role !== "member") ||
        !isSyncCursor(raw.syncCursor)
      ) {
        throw new Error("Invalid Hello frame");
      }
      if (raw.environmentId !== undefined && !isNonEmptyString(raw.environmentId)) {
        throw new Error("Invalid Hello frame");
      }
      const capabilities =
        raw.capabilities !== undefined ? parseEnvironmentCapabilities(raw.capabilities) : undefined;
      parsePlaybackQueueState(raw.queue);
      return {
        ...raw,
        ...(capabilities !== undefined ? { capabilities } : {}),
      } as unknown as WsServerMessage;
    }
    case "QueueUpdated":
      parsePlaybackQueueState(raw.queue);
      return raw as unknown as WsServerMessage;
    case "QueueStateUpdated":
      parsePlaybackQueueStatePatch(raw.state);
      return raw as unknown as WsServerMessage;
    case "LibraryUpdated":
      if (!isSyncCursor(raw.syncCursor)) throw new Error("Invalid LibraryUpdated frame");
      return raw as unknown as WsServerMessage;
    case "PlaylistsUpdated":
      checkPlaylists(raw.playlists);
      return raw as unknown as WsServerMessage;
    case "FavoritesUpdated":
      if (
        raw.favoritedAtMs !== undefined &&
        (!isRecord(raw.favoritedAtMs) || !Object.values(raw.favoritedAtMs).every(isInt))
      )
        throw new Error("Invalid favorites timestamps");
      if (!Array.isArray(raw.trackIds) || !raw.trackIds.every(isNonEmptyString)) {
        throw new Error("Invalid FavoritesUpdated frame");
      }
      return raw as unknown as WsServerMessage;
    case "FavoriteToggled":
      if (
        !isNonEmptyString(raw.trackId) ||
        typeof raw.favorite !== "boolean" ||
        !isInt(raw.updatedAtMs)
      ) {
        throw new Error("Invalid FavoriteToggled frame");
      }
      return raw as unknown as WsServerMessage;
    case "HistoryUpdated":
      parseListeningHistoryEntry(raw.entry);
      return raw as unknown as WsServerMessage;
    case "MemoryRecorded":
      parseMusicMemory(raw.memory);
      return raw as unknown as WsServerMessage;
    case "MemoryDeleted":
      if (!isNonEmptyString(raw.memoryId)) throw new Error("Invalid MemoryDeleted frame");
      return raw as unknown as WsServerMessage;
    case "MemoriesUpdated":
      if (!Array.isArray(raw.memories)) throw new Error("Invalid MemoriesUpdated frame");
      for (const memory of raw.memories) {
        parseMusicMemory(memory);
      }
      return raw as unknown as WsServerMessage;
    case "Pong":
      if (!isInt(raw.serverTimeMs)) throw new Error("Invalid Pong frame");
      return raw as unknown as WsServerMessage;
    default:
      throw new Error("Unknown WS message tag");
  }
};

export const parseSyncEventsResponse = (raw: unknown): SyncEventsResponse => {
  if (
    !isRecord(raw) ||
    !isSyncCursor(raw.fromCursor) ||
    !isSyncCursor(raw.cursor) ||
    !isSyncCursor(raw.serverMaxCursor) ||
    typeof raw.hasMore !== "boolean" ||
    !Array.isArray(raw.events)
  ) {
    throw new Error("Invalid sync events response");
  }
  for (const event of raw.events) {
    if (!isRecord(event) || !isSyncCursor(event.cursor) || typeof event._tag !== "string") {
      throw new Error("Invalid sync event");
    }
    switch (event._tag) {
      case "TrackUpserted":
        parseTrack(event.track);
        break;
      case "TrackRemoved":
        if (!isNonEmptyString(event.trackId)) throw new Error("Invalid TrackRemoved");
        break;
      case "MemoryRecorded":
        parseMusicMemory(event.memory);
        break;
      case "MemoryDeleted":
        if (!isNonEmptyString(event.memoryId)) throw new Error("Invalid MemoryDeleted");
        break;
      case "PlaylistsChanged":
        if (!isNonEmptyString(event.userId)) throw new Error("Invalid PlaylistsChanged");
        checkPlaylists(event.playlists);
        break;
      case "FavoritesChanged":
        if (
          !isNonEmptyString(event.userId) ||
          !Array.isArray(event.trackIds) ||
          !event.trackIds.every(isNonEmptyString)
        ) {
          throw new Error("Invalid FavoritesChanged");
        }
        break;
      case "QueueChanged":
        parsePlaybackQueueState(event.queue);
        break;
      case "QueueStateChanged":
        parsePlaybackQueueStatePatch(event.state);
        break;
      case "HistoryChanged":
        if (!isNonEmptyString(event.userId)) throw new Error("Invalid HistoryChanged");
        parseListeningHistoryEntry(event.entry);
        break;
      default:
        throw new Error("Unknown sync event tag");
    }
  }
  return raw as unknown as SyncEventsResponse;
};

const METADATA_RELEASE_TYPES = new Set<MetadataReleaseType>([
  "album",
  "ep",
  "single",
  "soundtrack",
  "compilation",
]);

const METADATA_CANDIDATE_SOURCES = new Set<MetadataCandidateSource>([
  "itunes",
  "deezer",
  "musicbrainz",
  "youtube",
]);

const RETAG_FORMAT_STATUSES = new Set<RetagFormatStatus>([
  "retagged",
  "unsupported_format",
  "virtual_track",
  "importer_unavailable",
]);

export const parseMetadataCandidate = (raw: unknown): MetadataCandidate => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.id) ||
    typeof raw.source !== "string" ||
    !METADATA_CANDIDATE_SOURCES.has(raw.source as MetadataCandidateSource) ||
    !isNonEmptyString(raw.title) ||
    !isNonEmptyString(raw.artist) ||
    !isNonEmptyString(raw.album) ||
    !isNonEmptyString(raw.albumArtist) ||
    typeof raw.releaseType !== "string" ||
    !METADATA_RELEASE_TYPES.has(raw.releaseType as MetadataReleaseType) ||
    typeof raw.isCompilation !== "boolean" ||
    typeof raw.isDeluxe !== "boolean" ||
    typeof raw.score !== "number" ||
    !Number.isFinite(raw.score)
  ) {
    throw new Error("Invalid metadata candidate payload");
  }
  return {
    id: raw.id,
    source: raw.source as MetadataCandidateSource,
    title: raw.title,
    artist: raw.artist,
    album: raw.album,
    albumArtist: raw.albumArtist,
    ...(isInt(raw.releaseYear) ? { releaseYear: raw.releaseYear } : {}),
    ...(isInt(raw.trackNumber) ? { trackNumber: raw.trackNumber } : {}),
    ...(isInt(raw.discNumber) ? { discNumber: raw.discNumber } : {}),
    ...(isInt(raw.durationMs) ? { durationMs: raw.durationMs } : {}),
    releaseType: raw.releaseType as MetadataReleaseType,
    isCompilation: raw.isCompilation,
    isDeluxe: raw.isDeluxe,
    ...(isNonEmptyString(raw.artworkUrl) ? { artworkUrl: raw.artworkUrl } : {}),
    ...(isNonEmptyString(raw.artworkThumbUrl) ? { artworkThumbUrl: raw.artworkThumbUrl } : {}),
    score: raw.score,
  };
};

export const parseTrackMetadataCandidatesResponse = (
  raw: unknown,
): TrackMetadataCandidatesResponse => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.trackId) ||
    typeof raw.query !== "string" ||
    !isRecord(raw.current) ||
    !isNonEmptyString(raw.current.title) ||
    !isNonEmptyString(raw.current.artist) ||
    !isNonEmptyString(raw.current.album) ||
    typeof raw.current.isCompilation !== "boolean" ||
    !Array.isArray(raw.candidates)
  ) {
    throw new Error("Invalid track metadata candidates response");
  }
  const current: TrackMetadataCurrent = {
    title: raw.current.title,
    artist: raw.current.artist,
    album: raw.current.album,
    ...(isInt(raw.current.trackNumber) ? { trackNumber: raw.current.trackNumber } : {}),
    ...(isInt(raw.current.discNumber) ? { discNumber: raw.current.discNumber } : {}),
    ...(isNonEmptyString(raw.current.coverHash) ? { coverHash: raw.current.coverHash } : {}),
    isCompilation: raw.current.isCompilation,
    ...(isNonEmptyString(raw.current.compilationReason)
      ? { compilationReason: raw.current.compilationReason }
      : {}),
    ...(isInt(raw.current.metadataVerifiedAt)
      ? { metadataVerifiedAt: raw.current.metadataVerifiedAt }
      : {}),
    ...(isNonEmptyString(raw.current.metadataSource)
      ? { metadataSource: raw.current.metadataSource }
      : {}),
  };
  return {
    trackId: raw.trackId as TrackId,
    query: raw.query,
    current,
    candidates: raw.candidates.map(parseMetadataCandidate),
  };
};

export const parseApplyTrackMetadataResponse = (raw: unknown): ApplyTrackMetadataResponse => {
  if (
    !isRecord(raw) ||
    !isSyncCursor(raw.cursor) ||
    typeof raw.retaggedOnDisk !== "boolean" ||
    typeof raw.formatStatus !== "string" ||
    !RETAG_FORMAT_STATUSES.has(raw.formatStatus as RetagFormatStatus) ||
    !isNonEmptyString(raw.metadataSource)
  ) {
    throw new Error("Invalid apply track metadata response");
  }
  const track = parseTrack(raw.track);
  return {
    track,
    cursor: raw.cursor as ApplyTrackMetadataResponse["cursor"],
    retaggedOnDisk: raw.retaggedOnDisk,
    formatStatus: raw.formatStatus as RetagFormatStatus,
    ...(isInt(raw.metadataVerifiedAt) ? { metadataVerifiedAt: raw.metadataVerifiedAt } : {}),
    metadataSource: raw.metadataSource,
  };
};

const LYRICS_CANDIDATE_SOURCES = new Set<LyricsCandidateSource>([
  "amll",
  "lrclib",
  "netease",
  "qq",
  "unison",
  "betterlyrics",
]);

const LYRICS_SYNC_LEVELS = new Set<LyricsSyncLevel>(["word", "line", "plain"]);

export const parseLyricsCandidate = (raw: unknown): LyricsCandidate => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.id) ||
    typeof raw.source !== "string" ||
    !LYRICS_CANDIDATE_SOURCES.has(raw.source as LyricsCandidateSource) ||
    !isNonEmptyString(raw.title) ||
    typeof raw.artist !== "string" ||
    typeof raw.format !== "string" ||
    !LYRICS_FORMATS.has(raw.format) ||
    typeof raw.syncLevel !== "string" ||
    !LYRICS_SYNC_LEVELS.has(raw.syncLevel as LyricsSyncLevel) ||
    !Array.isArray(raw.previewLines) ||
    !raw.previewLines.every((line) => typeof line === "string")
  ) {
    throw new Error("Invalid lyrics candidate payload");
  }
  return {
    id: raw.id,
    source: raw.source as LyricsCandidateSource,
    title: raw.title,
    artist: raw.artist,
    ...(typeof raw.album === "string" && raw.album.length > 0 ? { album: raw.album } : {}),
    ...(isInt(raw.durationMs) && raw.durationMs > 0 ? { durationMs: raw.durationMs } : {}),
    format: raw.format as LyricsFormat,
    syncLevel: raw.syncLevel as LyricsSyncLevel,
    previewLines: raw.previewLines as ReadonlyArray<string>,
  };
};

export const parseTrackLyricsCandidatesResponse = (raw: unknown): TrackLyricsCandidatesResponse => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.trackId) ||
    typeof raw.query !== "string" ||
    !Array.isArray(raw.candidates)
  ) {
    throw new Error("Invalid track lyrics candidates response");
  }
  return {
    trackId: raw.trackId as TrackId,
    query: raw.query,
    candidates: raw.candidates.map(parseLyricsCandidate),
  };
};

export const parseApplyTrackLyricsResponse = (raw: unknown): ApplyTrackLyricsResponse => {
  if (!isRecord(raw)) {
    throw new Error("Invalid apply track lyrics response");
  }
  const lyrics = parseLyricsDocument(raw.lyrics);
  if (isSyncCursor(raw.cursor)) {
    return {
      lyrics,
      cursor: raw.cursor as NonNullable<ApplyTrackLyricsResponse["cursor"]>,
    };
  }
  return { lyrics };
};

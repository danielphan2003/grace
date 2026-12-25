import type {
  ApplyTrackLyricsResponse,
  ApplyTrackMetadataResponse,
  EnvironmentCapabilities,
  LibraryStats,
  ListeningHistoryEntry,
  ListeningHistoryResponse,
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
  SyncDeltaResponse,
  SyncEventsResponse,
  Track,
  TrackId,
  TrackLyricsCandidatesResponse,
  TrackMetadataCandidatesResponse,
  TrackMetadataCurrent,
  WsServerMessage,
} from "@grace/contracts";

const AUDIO_CODECS = new Set(["flac", "opus", "aac", "mp3", "alac", "wav"]);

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
    (raw.audioUpdatedAtMs !== undefined && !isInt(raw.audioUpdatedAtMs))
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

export const parsePlaybackQueueState = (raw: unknown): PlaybackQueueState => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.userId) ||
    !Array.isArray(raw.trackIds) ||
    !raw.trackIds.every(isNonEmptyString) ||
    !isInt(raw.currentIndex) ||
    raw.currentIndex < -1 ||
    !isInt(raw.positionMs) ||
    raw.positionMs < 0 ||
    typeof raw.isPlaying !== "boolean" ||
    !isSyncCursor(raw.revision) ||
    (raw.membershipRevision !== undefined && !isSyncCursor(raw.membershipRevision)) ||
    !isInt(raw.updatedAtMs)
  ) {
    throw new Error("Invalid queue state");
  }
  return raw as unknown as PlaybackQueueState;
};

export const parsePlaybackQueueStatePatch = (raw: unknown): PlaybackQueueStatePatch => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.userId) ||
    !isInt(raw.currentIndex) ||
    raw.currentIndex < -1 ||
    !isInt(raw.positionMs) ||
    raw.positionMs < 0 ||
    typeof raw.isPlaying !== "boolean" ||
    !isSyncCursor(raw.revision) ||
    !isSyncCursor(raw.membershipRevision) ||
    !isInt(raw.updatedAtMs)
  ) {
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

export const parseFavoritesWithTimestamps = (raw: unknown): FavoritesResponse => {
  if (!isRecord(raw) || !Array.isArray(raw.trackIds) || !raw.trackIds.every(isNonEmptyString)) {
    throw new Error("Invalid favorites response");
  }
  const favoritedAtMs: Record<string, number> = {};
  if (isRecord(raw.favoritedAtMs)) {
    for (const [key, value] of Object.entries(raw.favoritedAtMs)) {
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
  return {
    trackIds: raw.trackIds as unknown as ReadonlyArray<TrackId>,
    favoritedAtMs,
  };
};

export const parseFavoritesResponse = (raw: unknown): ReadonlyArray<TrackId> =>
  parseFavoritesWithTimestamps(raw).trackIds;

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
    typeof raw.features.openSubsonic !== "boolean"
  ) {
    throw new Error("Invalid capabilities payload");
  }
  let relay: { readonly relayUrl: string; readonly nodeId: string } | undefined;
  if (raw.relay !== undefined) {
    if (
      !isRecord(raw.relay) ||
      !isNonEmptyString(raw.relay.relayUrl) ||
      !isNonEmptyString(raw.relay.nodeId)
    ) {
      throw new Error("Invalid capabilities payload");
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
    case "Hello":
      if (raw.playlists !== undefined) checkPlaylists(raw.playlists);
      if (!isRecord(raw.user) || !isNonEmptyString(raw.user.id) || !isSyncCursor(raw.syncCursor)) {
        throw new Error("Invalid Hello frame");
      }
      if (raw.environmentId !== undefined && !isNonEmptyString(raw.environmentId)) {
        throw new Error("Invalid Hello frame");
      }
      if (raw.capabilities !== undefined) {
        parseEnvironmentCapabilities(raw.capabilities);
      }
      parsePlaybackQueueState(raw.queue);
      return raw as unknown as WsServerMessage;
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

const LYRICS_FORMATS = new Set<LyricsFormat>(["ttml", "elrc", "lrc", "plain"]);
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
    !LYRICS_FORMATS.has(raw.format as LyricsFormat) ||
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
  if (!isRecord(raw) || !isRecord(raw.lyrics) || !Array.isArray(raw.lyrics.lines)) {
    throw new Error("Invalid apply track lyrics response");
  }
  const lyrics = raw.lyrics as unknown as LyricsDocument;
  if (isSyncCursor(raw.cursor)) {
    return {
      lyrics,
      cursor: raw.cursor as NonNullable<ApplyTrackLyricsResponse["cursor"]>,
    };
  }
  return { lyrics };
};

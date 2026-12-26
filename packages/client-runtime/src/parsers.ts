import * as Schema from "effect/Schema";
import {
  AlbumMetadataResponse as AlbumMetadataResponseSchema,
  ApplyTrackLyricsResponse as ApplyTrackLyricsResponseSchema,
  ApplyTrackMetadataResponse as ApplyTrackMetadataResponseSchema,
  ArtistDetailResponse as ArtistDetailResponseSchema,
  EnvironmentCapabilities as EnvironmentCapabilitiesSchema,
  FavoritesResponse as FavoritesResponseSchema,
  LibraryStats as LibraryStatsSchema,
  ListeningHistoryEntry as ListeningHistoryEntrySchema,
  ListeningHistoryResponse as ListeningHistoryResponseSchema,
  LyricsCandidate as LyricsCandidateSchema,
  LyricsDocument as LyricsDocumentSchema,
  MetadataCandidate as MetadataCandidateSchema,
  MusicMemory as MusicMemorySchema,
  PlaybackQueueState as PlaybackQueueStateSchema,
  PlaybackQueueStatePatch as PlaybackQueueStatePatchSchema,
  ProviderSettingsResponse as ProviderSettingsResponseSchema,
  SyncDeltaResponse as SyncDeltaResponseSchema,
  SyncEventsResponse as SyncEventsResponseSchema,
  Track as TrackSchema,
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

export const parseTrack = (raw: unknown): Track =>
  decodeSync(TrackSchema, raw, "Invalid track payload");

export const parseLibraryStats = (raw: unknown): LibraryStats =>
  decodeSync(LibraryStatsSchema, raw, "Invalid library stats payload");

export const parseSyncDeltaResponse = (raw: unknown): SyncDeltaResponse =>
  decodeSync(SyncDeltaResponseSchema, raw, "Invalid sync delta payload");

export const parsePlaybackQueueState = (raw: unknown): PlaybackQueueState =>
  decodeSync(PlaybackQueueStateSchema, raw, "Invalid queue state");

export const parsePlaybackQueueStatePatch = (raw: unknown): PlaybackQueueStatePatch =>
  decodeSync(PlaybackQueueStatePatchSchema, raw, "Invalid queue state patch");

const normalizeMusicMemoryRaw = (raw: unknown): unknown => {
  if (!isRecord(raw)) return raw;
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((key === "trackId" || key === "placeLabel" || key === "note") && value === "") {
      continue;
    }
    normalized[key] = value;
  }
  return normalized;
};

export const parseMusicMemory = (raw: unknown): MusicMemory =>
  decodeSync(MusicMemorySchema, normalizeMusicMemoryRaw(raw), "Invalid memory payload");

export const parseListeningHistoryEntry = (raw: unknown): ListeningHistoryEntry =>
  decodeSync(ListeningHistoryEntrySchema, raw, "Invalid history entry");

export const parseListeningHistoryResponse = (raw: unknown): ListeningHistoryResponse =>
  decodeSync(ListeningHistoryResponseSchema, raw, "Invalid listening history response");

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
  const normalized = isRecord(raw)
    ? {
        trackIds: raw.trackIds,
        favoritedAtMs: sanitizeFavoriteTimestamps(raw.favoritedAtMs),
      }
    : raw;
  const decoded = decodeSync(FavoritesResponseSchema, normalized, "Invalid favorites response");
  return {
    trackIds: decoded.trackIds,
    favoritedAtMs: sanitizeFavoriteTimestamps(decoded.favoritedAtMs),
  };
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

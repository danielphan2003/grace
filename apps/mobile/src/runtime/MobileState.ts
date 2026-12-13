// @effect-diagnostics globalFetch:off globalTimers:off -- mobile external store coordinating Nitro audio, Nitro SQLite store, WebSocket sync, sleep timer, and karaoke clock.
import {
  type ActiveLyricPosition,
  type GraceAppearanceMode,
  type GraceMobileThemeId,
  type GraceThemeTokens,
  type NetworkProfile,
  type SongArtworkPalette,
} from "@grace/client-runtime";
import { type LyricsDocument, type Track, TrackId } from "@grace/contracts";
import { MOBILE_TRANSIENT_CACHE_DEFAULT_BYTES } from "@grace/domain";
import type { AudioPlaybackSnapshot, GraceAudio, ReplayGainMode } from "@grace/mobile-audio-native";
import type { GraceStore } from "@grace/mobile-store-native";

export type MobileRepeatMode = "off" | "all" | "one";
export type MobileSleepTimerMode = "off" | "timed" | "end-of-track";
export type MobileConnectionState =
  | "unauthenticated"
  | "connecting"
  | "online"
  | "auth-expired"
  | "offline";
export type MobileWsStatus = "disconnected" | "connecting" | "live";

export interface MobileLyricsPrefs {
  readonly showRomanization: boolean;
  readonly showTranslation: boolean;
  readonly showBackgroundVoices: boolean;
}

export interface MobileWebSocketLike {
  readonly readyState: number;
  addEventListener(type: "open" | "error" | "close", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}

export interface MaterialYouPalettes {
  readonly light: GraceThemeTokens;
  readonly dark: GraceThemeTokens;
}

export interface MobilePlaybackClock {
  readonly positionMs: number;
  readonly activeLyric: ActiveLyricPosition;
}

export interface MobileGraceState {
  readonly serverUrl: string;
  readonly authToken: string;
  readonly connectionState: MobileConnectionState;
  readonly wsStatus: MobileWsStatus;
  readonly appearanceMode: GraceAppearanceMode;
  readonly themeId: GraceMobileThemeId;
  readonly matchSongColors: boolean;
  readonly materialYouPalettes: MaterialYouPalettes | null;
  readonly songPalette: SongArtworkPalette | null;
  readonly network: NetworkProfile;
  readonly cellularPrefetchEnabled: boolean;
  readonly query: string;
  readonly tracks: ReadonlyArray<Track>;
  readonly queue: ReadonlyArray<Track>;
  readonly queueSourceLabel: string;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly cachedTrackIds: ReadonlySet<TrackId>;
  readonly pinnedTrackIds: ReadonlySet<TrackId>;
  readonly recentTrackIds: ReadonlyArray<TrackId>;
  readonly recentSearches: ReadonlyArray<string>;
  readonly trackCount: number;
  readonly syncCursor: number;
  readonly isSyncing: boolean;
  readonly currentIndex: number;
  readonly currentTrack: Track | null;
  readonly lyrics: LyricsDocument | null;
  readonly activeLyric: ActiveLyricPosition;
  readonly lyricsOffsetMs: number;
  readonly lyricsPrefs: MobileLyricsPrefs;
  readonly playback: AudioPlaybackSnapshot;
  readonly playbackRate: number;
  readonly shuffle: boolean;
  readonly repeatMode: MobileRepeatMode;
  readonly replayGainMode: ReplayGainMode;
  readonly sleepTimerMode: MobileSleepTimerMode;
  readonly sleepTimerMinutes: number | null;
  readonly statusMessage: string | null;
}

export interface MobileGraceDeps {
  readonly audio: GraceAudio;
  readonly store: GraceStore;
  readonly fetcher: typeof fetch;
  readonly dbPath: string;
  readonly maxCacheBytes: number;
  readonly enableAnimationClock: boolean;
  readonly createWebSocket?: (url: string) => MobileWebSocketLike;
}
export const DEFAULT_SERVER_URL = "https://grace.c-137.me";
export const META_SERVER_URL = "server_url";
export const META_AUTH_TOKEN = "auth_token";
export const META_APPEARANCE_MODE = "appearance_mode";
export const META_THEME_ID = "theme_id";
export const META_MATCH_SONG_COLORS = "match_song_colors";
export const META_LYRICS_PREFS = "lyrics_prefs";
export const META_LYRICS_OFFSET_PREFIX = "lyrics_offset:";
export const META_RECENT_TRACK_IDS = "recent_track_ids_json";
export const META_CELLULAR_PREFETCH = "cellular_prefetch_enabled";
export const DEFAULT_MAX_CACHE_BYTES = MOBILE_TRANSIENT_CACHE_DEFAULT_BYTES;
export const MAX_RECENT_TRACKS = 24;
export const EMPTY_LYRIC: ActiveLyricPosition = { lineIndex: -1, wordIndex: -1, wordProgress: 0 };
export const DEFAULT_LYRICS_PREFS: MobileLyricsPrefs = {
  showRomanization: true,
  showTranslation: true,
  showBackgroundVoices: true,
};

export const sanitizeErrorMessage = (error: unknown, fallback: string): string => {
  if (!(error instanceof Error)) return fallback;
  const firstLine = error.message.split("\n")[0]?.trim() ?? "";
  if (firstLine.length === 0) return fallback;
  if (/CLEARTEXT communication/iu.test(firstLine)) {
    return "HTTPS is required for remote servers.";
  }
  if (/Unable to resolve host|UnknownHostException/iu.test(firstLine)) {
    return "Server host could not be reached. Check the URL.";
  }
  if (/Failed to connect|ConnectException|ECONNREFUSED|Network request failed/iu.test(firstLine)) {
    return "Could not connect to the Grace server.";
  }
  if (/SocketTimeoutException|timed out/iu.test(firstLine)) {
    return "Connection to the Grace server timed out.";
  }
  return firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine;
};

export const INITIAL_PLAYBACK: AudioPlaybackSnapshot = {
  state: "idle",
  currentIndex: -1,
  positionMs: 0,
  durationMs: 0,
  bufferedMs: 0,
  cacheUsedBytes: 0,
};

export const normalizeServerUrl = (raw: string): string => raw.trim().replace(/\/+$/u, "");

export const toTrackIdSet = (ids: ReadonlyArray<string>): ReadonlySet<TrackId> => {
  const result = new Set<TrackId>();
  for (const id of ids) {
    if (id.length > 0) {
      result.add(TrackId.make(id));
    }
  }
  return result;
};

export interface RuntimeContext {
  readonly deps: MobileGraceDeps;
  readonly state: MobileGraceState;
  readonly disposed: boolean;
  readonly appVisible: boolean;
  setState(patch: Partial<MobileGraceState>): void;
  readLocalTracks(query: string): readonly Track[];
  persistQueueState(queue: readonly Track[], index: number, label: string): void;
}

import {
  DEFAULT_GRACE_THEME_ID,
  isGraceAppearanceMode,
  isGraceMobileThemeId,
  type GraceThemeTokens,
  type GraceAppearanceMode,
  type GraceMobileThemeId,
} from "@grace/client-runtime";
import { TrackId, type Track } from "@grace/contracts";
import {
  DEFAULT_SERVER_URL,
  META_SERVER_URL,
  META_AUTH_TOKEN,
  META_APPEARANCE_MODE,
  META_THEME_ID,
  META_MATCH_SONG_COLORS,
  META_LYRICS_PREFS,
  META_CELLULAR_PREFETCH,
  META_RECENT_TRACK_IDS,
  MAX_RECENT_TRACKS,
  DEFAULT_LYRICS_PREFS,
  toTrackIdSet,
  type MobileGraceState,
  type MobileGraceDeps,
  type MaterialYouPalettes,
  type MobileLyricsPrefs,
} from "./MobileState.ts";
interface PersistedQueueSnapshot {
  readonly queue?: ReadonlyArray<Track>;
  readonly currentIndex?: number;
  readonly queueSourceLabel?: string;
}

const parseLyricsPrefs = (raw: string | undefined): MobileLyricsPrefs => {
  if (raw === undefined) return DEFAULT_LYRICS_PREFS;
  try {
    const parsed = JSON.parse(raw) as Partial<MobileLyricsPrefs>;
    return {
      showRomanization:
        typeof parsed.showRomanization === "boolean"
          ? parsed.showRomanization
          : DEFAULT_LYRICS_PREFS.showRomanization,
      showTranslation:
        typeof parsed.showTranslation === "boolean"
          ? parsed.showTranslation
          : DEFAULT_LYRICS_PREFS.showTranslation,
      showBackgroundVoices:
        typeof parsed.showBackgroundVoices === "boolean"
          ? parsed.showBackgroundVoices
          : DEFAULT_LYRICS_PREFS.showBackgroundVoices,
    };
  } catch {
    return DEFAULT_LYRICS_PREFS;
  }
};

const parsePersistedQueue = (
  raw: string | undefined,
): {
  readonly queue: ReadonlyArray<Track>;
  readonly currentIndex: number;
  readonly queueSourceLabel: string;
} | null => {
  if (raw === undefined || raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as PersistedQueueSnapshot;
    if (!Array.isArray(parsed.queue) || parsed.queue.length === 0) return null;
    const rawIndex =
      typeof parsed.currentIndex === "number" && Number.isFinite(parsed.currentIndex)
        ? Math.floor(parsed.currentIndex)
        : 0;
    const currentIndex =
      rawIndex >= 0 && rawIndex < parsed.queue.length ? rawIndex : parsed.queue.length > 0 ? 0 : -1;
    const queueSourceLabel =
      typeof parsed.queueSourceLabel === "string" && parsed.queueSourceLabel.trim().length > 0
        ? parsed.queueSourceLabel
        : "Queue";
    return {
      queue: parsed.queue,
      currentIndex,
      queueSourceLabel,
    };
  } catch {
    return null;
  }
};

export function hydrateLibrary(deps: MobileGraceDeps, readTracks: () => readonly Track[]) {
  deps.store.open(deps.dbPath);
  const savedServerUrl = deps.store.getMeta(META_SERVER_URL);
  const savedAuthToken = deps.store.getMeta(META_AUTH_TOKEN) ?? "";
  const savedMode = deps.store.getMeta(META_APPEARANCE_MODE);
  const savedThemeId = deps.store.getMeta(META_THEME_ID);
  const savedMatchSongColors = deps.store.getMeta(META_MATCH_SONG_COLORS) === "1";
  const savedCellularPrefetch = deps.store.getMeta(META_CELLULAR_PREFETCH) === "1";
  const savedLyricsPrefs = parseLyricsPrefs(deps.store.getMeta(META_LYRICS_PREFS));
  let recentTrackIds: ReadonlyArray<TrackId> = [];
  try {
    const rawRecent = deps.store.getMeta(META_RECENT_TRACK_IDS);
    if (rawRecent !== undefined) {
      const parsedRecent = JSON.parse(rawRecent) as ReadonlyArray<string>;
      if (Array.isArray(parsedRecent)) {
        recentTrackIds = parsedRecent
          .filter((id) => typeof id === "string" && id.length > 0)
          .slice(0, MAX_RECENT_TRACKS)
          .map((id) => TrackId.make(id));
      }
    }
  } catch {
    recentTrackIds = [];
  }
  const appearanceMode: GraceAppearanceMode = isGraceAppearanceMode(savedMode)
    ? savedMode
    : "system";
  const themeId: GraceMobileThemeId = isGraceMobileThemeId(savedThemeId)
    ? savedThemeId
    : DEFAULT_GRACE_THEME_ID;
  let materialYouPalettes: MaterialYouPalettes | null = null;
  try {
    const rawMy = deps.audio.getMaterialYouPaletteJson();
    if (rawMy.length > 0) {
      const parsedMy = JSON.parse(rawMy) as {
        readonly supported?: boolean;
        readonly light?: GraceThemeTokens;
        readonly dark?: GraceThemeTokens;
      };
      if (
        parsedMy.supported === true &&
        parsedMy.light !== undefined &&
        parsedMy.dark !== undefined
      ) {
        materialYouPalettes = { light: parsedMy.light, dark: parsedMy.dark };
      }
    }
  } catch {
    // Material You is unavailable on non-Android or older API levels.
  }
  const serverUrl =
    savedServerUrl !== undefined && savedServerUrl.trim().length > 0
      ? savedServerUrl.trim()
      : DEFAULT_SERVER_URL;
  const cursor = deps.store.getSyncCursor();
  const tracks = readTracks();
  const trackCount = deps.store.getTrackCount();
  const favoriteIds = toTrackIdSet(deps.store.getFavoriteIds());
  const pinnedTrackIds = toTrackIdSet(deps.store.getPinnedTrackIds());
  const recentSearches = deps.store.getRecentSearches(12);
  const cachedTrackIds = toTrackIdSet(deps.audio.getCachedTrackIds());
  const snapshot = deps.audio.getSnapshot();
  const persistedQueue = parsePersistedQueue(deps.store.getQueueStateJson());

  const restoredQueue = persistedQueue?.queue ?? [];
  const liveIndex = Math.floor(snapshot.currentIndex);
  const currentIndex =
    snapshot.state !== "idle" && liveIndex >= 0 && liveIndex < restoredQueue.length
      ? liveIndex
      : (persistedQueue?.currentIndex ?? -1);
  const currentTrack =
    currentIndex >= 0 && currentIndex < restoredQueue.length
      ? (restoredQueue[currentIndex] ?? null)
      : null;

  return {
    serverUrl,
    authToken: savedAuthToken,
    connectionState: savedAuthToken.trim().length > 0 ? "connecting" : "unauthenticated",
    appearanceMode,
    themeId,
    matchSongColors: savedMatchSongColors,
    cellularPrefetchEnabled: savedCellularPrefetch,
    materialYouPalettes,
    lyricsPrefs: savedLyricsPrefs,
    tracks,
    queue: restoredQueue,
    queueSourceLabel: persistedQueue?.queueSourceLabel ?? "Library",
    favoriteIds,
    cachedTrackIds,
    pinnedTrackIds,
    recentTrackIds,
    recentSearches,
    trackCount,
    syncCursor: cursor,
    currentIndex,
    currentTrack,
    playback: snapshot,
  } satisfies Partial<MobileGraceState>;
}

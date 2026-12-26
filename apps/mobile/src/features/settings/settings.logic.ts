import {
  ARTWORK_POSITION_OPTIONS,
  LYRICS_SIZE_OPTIONS,
  resolveShufflePreset,
  SEEKBAR_STYLE_OPTIONS,
  shufflePresetLabel,
  type ArtworkStylePref,
  type EnvironmentConnectionStatus,
  type EnvironmentSummary,
  type GraceClientSnapshot,
  type LyricsDisplayPrefs,
  type SeekbarStylePref,
} from "@grace/client-runtime";
import type {
  LibraryStats,
  PlaybackMlSettings,
  TopTrackStat,
  Track,
  TrackId,
} from "@grace/contracts";
import type { ShuffleConfig } from "@grace/domain";
import type { GraceAppearancePref } from "../../ui/theme.ts";

export interface SnapshotTrackFields {
  readonly currentTrack: Track | null;
  readonly queue: ReadonlyArray<Track>;
  readonly tracks: ReadonlyArray<Track>;
}

export function selectSnapshotTrackFields(state: GraceClientSnapshot): SnapshotTrackFields {
  return {
    currentTrack: state.currentTrack,
    queue: state.queue,
    tracks: state.tracks,
  };
}

export function findTrackInSnapshot(
  state: Pick<GraceClientSnapshot, "currentTrack" | "queue" | "tracks">,
  trackId: string,
): Track | null {
  return (
    (state.currentTrack?.id === trackId ? state.currentTrack : null) ??
    state.queue.find((track) => track.id === trackId) ??
    state.tracks.find((track) => track.id === trackId) ??
    null
  );
}

export interface LibrarySummary {
  readonly totalSongs: number;
  readonly totalAlbums: number;
  readonly totalArtists: number;
  readonly totalHours: number;
}

export function summarizeLibraryStats(
  tracks: ReadonlyArray<Track>,
  stats: LibraryStats | null,
): LibrarySummary {
  const totalSongs = stats?.trackCount ?? tracks.length;
  const totalAlbums = stats?.albumCount ?? new Set(tracks.map((track) => track.album)).size;
  const totalArtists = stats?.artistCount ?? new Set(tracks.map((track) => track.artist)).size;
  const totalHours = Math.round(
    tracks.reduce((sum, track) => sum + Math.max(0, track.durationMs), 0) / 3_600_000,
  );
  return { totalSongs, totalAlbums, totalArtists, totalHours };
}

export function buildTopTrackLookup(
  tracks: ReadonlyArray<Track>,
  topTracks: ReadonlyArray<Pick<TopTrackStat, "trackId">>,
  limit = 5,
): ReadonlyMap<TrackId, Track> {
  const wanted = new Set<TrackId>();
  for (const item of topTracks.slice(0, limit)) {
    if (item.trackId !== undefined) wanted.add(item.trackId);
  }
  const lookup = new Map<TrackId, Track>();
  if (wanted.size === 0) return lookup;
  for (const track of tracks) {
    if (wanted.has(track.id)) lookup.set(track.id, track);
  }
  return lookup;
}

export interface ListeningStatsSelection {
  readonly tracks: ReadonlyArray<Track>;
  readonly libraryStats: LibraryStats | null;
  readonly favoriteCount: number;
  readonly pinnedCount: number;
  readonly memoryCount: number;
  readonly telemetryRevision: number;
  readonly queueLength: number;
  readonly environments: ReadonlyArray<EnvironmentSummary>;
}

export function selectListeningStatsState(state: GraceClientSnapshot): ListeningStatsSelection {
  return {
    tracks: state.tracks,
    libraryStats: state.stats,
    favoriteCount: state.favoriteIds.size,
    pinnedCount: state.pinnedTrackIds.size,
    memoryCount: state.memories.length,
    telemetryRevision: state.telemetryRevision,
    queueLength: state.queue.length,
    environments: state.environments,
  };
}

export const STREAM_QUALITY_OPTIONS = [
  { lossless: false, label: "Auto" },
  { lossless: true, label: "Lossless" },
] as const;

export const APPEARANCE_OPTIONS: ReadonlyArray<{
  readonly pref: GraceAppearancePref;
  readonly label: string;
}> = [
  { pref: "system", label: "System" },
  { pref: "light", label: "Light" },
  { pref: "dark", label: "Dark" },
];

// Older versions saved arbitrary sizes. Select the closest preset without modifying storage.
export function lyricsSizeIndex(fontSizePx: number): number {
  return LYRICS_SIZE_OPTIONS.reduce(
    (nearest, option, index) =>
      Math.abs(option.px - fontSizePx) < Math.abs(LYRICS_SIZE_OPTIONS[nearest]!.px - fontSizePx)
        ? index
        : nearest,
    1,
  );
}

function lyricsSizeLabel(fontSizePx: number): string {
  return LYRICS_SIZE_OPTIONS[lyricsSizeIndex(fontSizePx)]!.label;
}

function formatLyricsSummary(prefs: LyricsDisplayPrefs, nonSyllableSync: string): string {
  const sync = prefs.syllableSync ? "Syllables" : nonSyllableSync;
  return `${sync} · ${lyricsSizeLabel(prefs.fontSizePx)}`;
}

export function summarizeLyricsPrefs(prefs: LyricsDisplayPrefs): string {
  return `${formatLyricsSummary(prefs, "Line by line")} · ${prefs.centerText ? "Center" : "Left"}`;
}

export function summarizeAppearance(appearance: GraceAppearancePref): string {
  return APPEARANCE_OPTIONS.find((option) => option.pref === appearance)!.label;
}

export function formatSpeedLabel(speed: number): string {
  const rounded = Math.round(speed * 100) / 100;
  return `${rounded}x`;
}

export function formatSleepSummary(minutes: number): string {
  if (minutes === 0) return "Off";
  if (minutes < 0) return "End of song";
  return `${minutes} min`;
}

export type SettingsSectionId = "listening" | "library" | "connections" | "system";

export interface SettingsSearchEntry {
  readonly id: string;
  readonly section: SettingsSectionId;
  readonly title: string;
  readonly detail?: string;
  readonly keywords: string;
}

export function formatServerHost(serverUrl: string): string {
  const trimmed = serverUrl.trim();
  if (!trimmed) return "Not paired";
  try {
    const parsed = new URL(trimmed);
    return parsed.host || trimmed;
  } catch {
    return trimmed.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  }
}

export function isRemoteEnvironment(env: EnvironmentSummary): boolean {
  return env.kind !== "local";
}

export function isDesktopEnvironment(env: EnvironmentSummary): boolean {
  return env.kind === "desktop" || env.capabilities.kind === "desktop";
}

export function formatEnvironmentTags(env: EnvironmentSummary): ReadonlyArray<string> {
  const tags: string[] = [];
  if (isDesktopEnvironment(env)) {
    tags.push("Desktop");
  }
  if (env.isRelayed) {
    tags.push("E2EE Relay");
  }
  return tags;
}

export function formatEnvironmentTitle(env: EnvironmentSummary): string {
  return env.isPrimary ? `${env.name} (Primary)` : env.name;
}

export function formatEnvironmentSubtitle(env: EnvironmentSummary): string {
  const host = env.isRelayed
    ? `Relay ${formatServerHost(env.relayUrl ?? env.serverUrl ?? "")}`
    : formatServerHost(env.serverUrl ?? "");
  const statusText = formatEnvironmentStatus(env.status, env.error);
  const trackSummary = `${env.trackCount} ${env.trackCount === 1 ? "song" : "songs"}`;
  return `${host} · ${statusText} · ${trackSummary}`;
}

export function formatEnvironmentsSummary(environments: ReadonlyArray<EnvironmentSummary>): string {
  const remotes = environments.filter(isRemoteEnvironment);
  const local = environments.find((env) => env.kind === "local");
  const hasLocal = (local?.trackCount ?? 0) > 0;
  if (remotes.length === 0) {
    return hasLocal ? "Local library only" : "No servers linked";
  }
  const first = remotes[0]!;
  if (remotes.length === 1) {
    return hasLocal ? `${first.name} · Local` : first.name;
  }
  return hasLocal
    ? `${first.name} +${remotes.length - 1} · Local`
    : `${first.name} +${remotes.length - 1} servers`;
}

export function formatEnvironmentStatus(
  status: EnvironmentConnectionStatus,
  error?: string | null,
): string {
  switch (status) {
    case "connected":
      return "Connected";
    case "connecting":
      return "Connecting...";
    case "offline":
      return "Offline";
    case "auth-required":
      return "Sign-in required";
    case "error": {
      const msg = error?.trim();
      return msg ? `Error · ${msg}` : "Connection error";
    }
    case "local":
      return "On device";
  }
}

export function formatLocalFolderLabel(treeUri: string): string {
  const trimmed = treeUri.trim();
  if (!trimmed) return "Music folder";
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    decoded = trimmed;
  }
  const treeIdx = decoded.lastIndexOf("/tree/");
  let segment = treeIdx >= 0 ? decoded.slice(treeIdx + 6) : decoded;
  const docIdx = segment.indexOf("/document/");
  if (docIdx >= 0) {
    segment = segment.slice(0, docIdx);
  }
  segment = segment.replace(/^primary:/u, "Internal Storage/");
  const colonIdx = segment.indexOf(":");
  if (colonIdx > 0) {
    segment = `${segment.slice(0, colonIdx)}/${segment.slice(colonIdx + 1)}`;
  }
  segment = segment.replace(/\/+$/u, "");
  return segment || "Music folder";
}

export function summarizePlaybackBrief(cellularLossless: boolean, speed = 1): string {
  const quality = STREAM_QUALITY_OPTIONS[cellularLossless ? 1 : 0].label;
  return Math.abs(speed - 1) >= 0.01 ? `${quality} · ${formatSpeedLabel(speed)}` : quality;
}

export function summarizeNowPlayingBrief(
  artworkStyle: ArtworkStylePref,
  seekbarStyle: SeekbarStylePref,
): string {
  const position = ARTWORK_POSITION_OPTIONS.find((option) => option.style === artworkStyle)!.label;
  const seekbar = SEEKBAR_STYLE_OPTIONS.find((option) => option.style === seekbarStyle)!.label;
  return `${position} · ${seekbar}`;
}

export function summarizeIntelligenceBrief(
  shuffleConfig: ShuffleConfig,
  mlSettings: Pick<PlaybackMlSettings, "smartShuffle" | "smartSuggestions">,
): string {
  const preset = resolveShufflePreset(shuffleConfig, mlSettings);
  const label = shufflePresetLabel(preset);
  return mlSettings.smartSuggestions ? label : `${label} · Suggestions off`;
}

export function summarizeLyricsBrief(prefs: LyricsDisplayPrefs): string {
  return formatLyricsSummary(prefs, "Line");
}

export interface InternalAudioCaptureStatus {
  readonly supported: boolean;
  readonly allowed: boolean;
  readonly shizukuInstalled: boolean;
  readonly shizukuRunning: boolean;
  readonly shizukuAuthorized: boolean;
  readonly packageName: string;
  readonly adbCommand: string;
}

export interface ShizukuGrantResult {
  readonly ok: boolean;
  readonly allowed: boolean;
  readonly message: string;
}

const DEFAULT_GRACE_PACKAGE = "me.c137.grace";
export const DEFAULT_ADB_PROJECT_MEDIA_COMMAND = `adb shell appops set ${DEFAULT_GRACE_PACKAGE} PROJECT_MEDIA allow`;

export function parseInternalAudioCaptureStatus(raw: string): InternalAudioCaptureStatus {
  const fallback: InternalAudioCaptureStatus = {
    supported: true,
    allowed: false,
    shizukuInstalled: false,
    shizukuRunning: false,
    shizukuAuthorized: false,
    packageName: DEFAULT_GRACE_PACKAGE,
    adbCommand: DEFAULT_ADB_PROJECT_MEDIA_COMMAND,
  };
  if (!raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const packageName =
      typeof parsed.packageName === "string" && parsed.packageName.trim().length > 0
        ? parsed.packageName.trim()
        : DEFAULT_GRACE_PACKAGE;
    const adbCommand =
      typeof parsed.adbCommand === "string" && parsed.adbCommand.trim().length > 0
        ? parsed.adbCommand.trim()
        : `adb shell appops set ${packageName} PROJECT_MEDIA allow`;
    return {
      supported: typeof parsed.supported === "boolean" ? parsed.supported : true,
      allowed: parsed.allowed === true,
      shizukuInstalled: parsed.shizukuInstalled === true,
      shizukuRunning: parsed.shizukuRunning === true,
      shizukuAuthorized: parsed.shizukuAuthorized === true,
      packageName,
      adbCommand,
    };
  } catch {
    return fallback;
  }
}

export function parseShizukuGrantResult(raw: string): ShizukuGrantResult {
  if (!raw.trim()) {
    return {
      ok: false,
      allowed: false,
      message: "Could not complete Shizuku permission grant.",
    };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      ok: parsed.ok === true,
      allowed: parsed.allowed === true,
      message:
        typeof parsed.message === "string" && parsed.message.trim().length > 0
          ? parsed.message.trim()
          : parsed.ok === true
            ? "Granted via Shizuku."
            : "Could not complete Shizuku permission grant.",
    };
  } catch {
    return {
      ok: false,
      allowed: false,
      message: "Could not read Shizuku permission result.",
    };
  }
}

export function formatInternalAudioCaptureState(status: InternalAudioCaptureStatus): string {
  return status.allowed ? "Enabled" : "Prompting";
}

export interface ProviderStatusInput {
  readonly health: { readonly state: string };
  readonly environment: ReadonlyArray<{ readonly configured: boolean }>;
}

export function summarizeProviderHealth(provider: ProviderStatusInput): string {
  if (provider.health.state === "ready") return "Ready";
  if (
    provider.environment.length > 0 &&
    !provider.environment.every((variable) => variable.configured)
  ) {
    return "Needs key";
  }
  return "Disabled";
}

export function summarizeRecognitionBrief(status: InternalAudioCaptureStatus | null): string {
  if (status === null || !status.supported) {
    return "Server providers";
  }
  return status.allowed ? "Instant capture" : "Capture prompts";
}

export function filterSettingsEntries<T extends SettingsSearchEntry>(
  entries: ReadonlyArray<T>,
  query: string,
): ReadonlyArray<T> {
  const needle = query.trim().toLowerCase();
  if (!needle) return entries;
  return entries.filter((entry) => {
    const haystack = `${entry.title} ${entry.detail ?? ""} ${entry.keywords}`.toLowerCase();
    return haystack.includes(needle);
  });
}

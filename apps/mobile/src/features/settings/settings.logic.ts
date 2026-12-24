import {
  ARTWORK_POSITION_OPTIONS,
  LYRICS_ALIGNMENT_OPTIONS,
  LYRICS_SIZE_OPTIONS,
  resolveShufflePreset,
  SEEKBAR_STYLE_OPTIONS,
  SHUFFLE_PRESET_OPTIONS,
  shufflePresetLabel,
  shufflePresetToSettings,
  SLEEP_OPTIONS,
  SPEED_STEPS,
  summarizeShuffleConfig,
  summarizeShufflePreset,
  type ArtworkStylePref,
  type EnvironmentConnectionStatus,
  type EnvironmentFeatures,
  type EnvironmentSummary,
  type LyricsDisplayPrefs,
  type SeekbarStylePref,
  type ShufflePreset,
} from "@grace/client-runtime";
import type { PlaybackMlSettings } from "@grace/contracts";
import type { ShuffleConfig } from "@grace/domain";
import type { GraceAppearancePref } from "../../ui/theme.ts";

export {
  ARTWORK_POSITION_OPTIONS,
  LYRICS_ALIGNMENT_OPTIONS,
  LYRICS_SIZE_OPTIONS,
  resolveShufflePreset,
  SEEKBAR_STYLE_OPTIONS,
  SHUFFLE_PRESET_OPTIONS,
  shufflePresetLabel,
  shufflePresetToSettings,
  SLEEP_OPTIONS,
  SPEED_STEPS,
  summarizeShuffleConfig,
  summarizeShufflePreset,
  type ShufflePreset,
};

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

export function summarizeLyricsPrefs(prefs: LyricsDisplayPrefs): string {
  const sync = prefs.syllableSync ? "Syllables" : "Line by line";
  const size = LYRICS_SIZE_OPTIONS[lyricsSizeIndex(prefs.fontSizePx)]!.label;
  return `${sync} · ${size} · ${prefs.centerText ? "Center" : "Left"}`;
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

export type SettingsSectionId = "listening" | "appearance" | "connections";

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
  const capText = formatCapabilitySummary(env.capabilities.features);
  const trackSummary = `${env.trackCount} ${env.trackCount === 1 ? "song" : "songs"}`;
  return `${host} · ${statusText} · ${trackSummary}\n${capText}`;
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

export function formatCapabilitySummary(features: EnvironmentFeatures): string {
  const parts: string[] = [];
  if (features.streaming) parts.push("Streaming");
  if (features.acquisition) parts.push("On Demand");
  if (features.sonicRadio) parts.push("Radio");
  if (features.scan) parts.push("Scan");
  return parts.length > 0 ? parts.join(" · ") : "Basic";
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
  const sync = prefs.syllableSync ? "Syllables" : "Line";
  const size = LYRICS_SIZE_OPTIONS[lyricsSizeIndex(prefs.fontSizePx)]!.label;
  return `${sync} · ${size}`;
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

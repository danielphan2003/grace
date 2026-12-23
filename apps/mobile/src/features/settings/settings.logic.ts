import {
  appendTierRule,
  ARTWORK_POSITION_OPTIONS,
  describeShuffleTier,
  LYRICS_ALIGNMENT_OPTIONS,
  LYRICS_SIZE_OPTIONS,
  moveTierRule,
  removeTierRule,
  SEEKBAR_STYLE_OPTIONS,
  SHUFFLE_MODE_OPTIONS,
  SHUFFLE_ORDER_OPTIONS,
  SHUFFLE_SOURCE_OPTIONS,
  SHUFFLE_WINDOW_OPTIONS,
  SLEEP_OPTIONS,
  SPEED_STEPS,
  summarizeShuffleConfig,
  updateTierRule,
  type ArtworkStylePref,
  type LyricsDisplayPrefs,
} from "@grace/client-runtime";
import type { ShuffleMode } from "@grace/domain";
import type { GraceAppearancePref } from "../../ui/theme.ts";

export {
  appendTierRule,
  ARTWORK_POSITION_OPTIONS,
  describeShuffleTier,
  LYRICS_ALIGNMENT_OPTIONS,
  LYRICS_SIZE_OPTIONS,
  moveTierRule,
  removeTierRule,
  SEEKBAR_STYLE_OPTIONS,
  SHUFFLE_MODE_OPTIONS,
  SHUFFLE_ORDER_OPTIONS,
  SHUFFLE_SOURCE_OPTIONS,
  SHUFFLE_WINDOW_OPTIONS,
  SLEEP_OPTIONS,
  SPEED_STEPS,
  summarizeShuffleConfig,
  updateTierRule,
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

export function summarizePlaybackSettings(
  cellularLossless: boolean,
  shuffleMode: ShuffleMode,
  artworkStyle: ArtworkStylePref,
): string {
  const quality = STREAM_QUALITY_OPTIONS[cellularLossless ? 1 : 0].label;
  const shuffle = SHUFFLE_MODE_OPTIONS.find((option) => option.mode === shuffleMode)!.label;
  const position = ARTWORK_POSITION_OPTIONS.find((option) => option.style === artworkStyle)!.label;
  return `${quality} · ${shuffle} shuffle\nArtwork position · ${position}`;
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

export type SettingsSectionId = "all" | "experience" | "library" | "server";

export interface SettingsSearchEntry {
  readonly id: string;
  readonly section: Exclude<SettingsSectionId, "all">;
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

export function summarizePlaybackBrief(
  cellularLossless: boolean,
  artworkStyle: ArtworkStylePref,
): string {
  const quality = STREAM_QUALITY_OPTIONS[cellularLossless ? 1 : 0].label;
  const position = ARTWORK_POSITION_OPTIONS.find((option) => option.style === artworkStyle)!.label;
  return `${quality} · ${position}`;
}

export function summarizeLyricsBrief(prefs: LyricsDisplayPrefs): string {
  const sync = prefs.syllableSync ? "Syllables" : "Line";
  const size = LYRICS_SIZE_OPTIONS[lyricsSizeIndex(prefs.fontSizePx)]!.label;
  return `${sync} · ${size}`;
}

export function filterSettingsEntries<T extends SettingsSearchEntry>(
  entries: ReadonlyArray<T>,
  query: string,
  section: SettingsSectionId,
): ReadonlyArray<T> {
  const needle = query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (section !== "all" && entry.section !== section) return false;
    if (!needle) return true;
    const haystack = `${entry.title} ${entry.detail ?? ""} ${entry.keywords}`.toLowerCase();
    return haystack.includes(needle);
  });
}

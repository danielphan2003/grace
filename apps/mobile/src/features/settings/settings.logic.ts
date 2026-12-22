import type { LyricsDisplayPrefs } from "@grace/client-runtime";
import {
  DEFAULT_SHUFFLE_TIERS,
  type ShuffleConfig,
  type ShuffleMode,
  type ShuffleTierOrder,
  type ShuffleTierRule,
  type ShuffleTierSource,
} from "@grace/domain";
import type { ArtworkStylePref, SeekbarStylePref } from "../../state/graceStore.ts";
import type { GraceAppearancePref } from "../../ui/theme.ts";

export const SPEED_STEPS = [0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2] as const;

export const SHUFFLE_MODE_OPTIONS: ReadonlyArray<{
  readonly mode: ShuffleMode;
  readonly label: string;
}> = [
  { mode: "classic", label: "Classic" },
  { mode: "tiered", label: "Tiered" },
];

export const SHUFFLE_SOURCE_OPTIONS: ReadonlyArray<{
  readonly source: ShuffleTierSource;
  readonly label: string;
}> = [
  { source: "favorites", label: "Favorites" },
  { source: "library", label: "Library" },
];

export const SHUFFLE_ORDER_OPTIONS: ReadonlyArray<{
  readonly order: ShuffleTierOrder;
  readonly label: string;
}> = [
  { order: "random", label: "Random" },
  { order: "recent", label: "Recent first" },
];

export const SHUFFLE_WINDOW_OPTIONS: ReadonlyArray<{
  readonly weeks: number | null;
  readonly label: string;
  readonly shortLabel: string;
}> = [
  { weeks: 1, label: "1 week", shortLabel: "1w" },
  { weeks: 2, label: "2 weeks", shortLabel: "2w" },
  { weeks: 4, label: "4 weeks", shortLabel: "4w" },
  { weeks: 8, label: "8 weeks", shortLabel: "8w" },
  { weeks: null, label: "All time", shortLabel: "All" },
];

export function describeShuffleTier(tier: ShuffleTierRule): string {
  const sourceLabel = tier.source === "favorites" ? "favorites" : "library";
  const base =
    tier.order === "recent"
      ? `Chronological ${sourceLabel} · recent first`
      : `Randomized ${sourceLabel}`;
  if (tier.withinWeeks === null) {
    return base;
  }
  const unit = tier.withinWeeks === 1 ? "ISO week" : "ISO weeks";
  return tier.order === "recent"
    ? `${base} (${tier.withinWeeks} ${unit})`
    : `${base} · within ${tier.withinWeeks} ${unit}`;
}

export function summarizeShuffleConfig(config: ShuffleConfig): string {
  if (config.mode === "classic") {
    return "Uniform random order across the whole queue";
  }
  const tiers = config.tiers.length > 0 ? config.tiers : DEFAULT_SHUFFLE_TIERS;
  const labels = tiers.map((tier) => {
    const src = tier.source === "favorites" ? "Favorites" : "Library";
    const ord = tier.order === "recent" ? "Recent" : "Random";
    const win = tier.withinWeeks !== null ? ` (${tier.withinWeeks}w)` : "";
    return `${ord} ${src}${win}`;
  });
  return `${tiers.length} ${tiers.length === 1 ? "tier" : "tiers"} · ${labels.join(" · ")}`;
}

export function updateTierRule(
  tiers: ReadonlyArray<ShuffleTierRule>,
  index: number,
  patch: Partial<Omit<ShuffleTierRule, "id">>,
): ReadonlyArray<ShuffleTierRule> {
  if (index < 0 || index >= tiers.length) return [...tiers];
  return tiers.map((tier, idx) => {
    if (idx !== index) return tier;
    const nextSource = patch.source ?? tier.source;
    const nextWithinWeeks =
      patch.withinWeeks !== undefined
        ? patch.withinWeeks
        : nextSource === "library" && patch.source === "library"
          ? null
          : tier.withinWeeks;
    return {
      ...tier,
      ...patch,
      source: nextSource,
      withinWeeks: nextWithinWeeks,
    };
  });
}

export function moveTierRule(
  tiers: ReadonlyArray<ShuffleTierRule>,
  index: number,
  direction: -1 | 1,
): ReadonlyArray<ShuffleTierRule> {
  const target = index + direction;
  if (index < 0 || index >= tiers.length || target < 0 || target >= tiers.length) {
    return [...tiers];
  }
  const next = [...tiers];
  const current = next[index]!;
  next[index] = next[target]!;
  next[target] = current;
  return next;
}

export function removeTierRule(
  tiers: ReadonlyArray<ShuffleTierRule>,
  index: number,
): ReadonlyArray<ShuffleTierRule> {
  if (tiers.length <= 1 || index < 0 || index >= tiers.length) {
    return [...tiers];
  }
  return tiers.filter((_, idx) => idx !== index);
}

export function appendTierRule(
  tiers: ReadonlyArray<ShuffleTierRule>,
): ReadonlyArray<ShuffleTierRule> {
  const usedIds = new Set(tiers.map((tier) => tier.id));
  let suffix = tiers.length + 1;
  let id = `tier_${suffix}`;
  while (usedIds.has(id)) {
    suffix += 1;
    id = `tier_${suffix}`;
  }

  let nextRule: ShuffleTierRule;
  if (!tiers.some((tier) => tier.source === "favorites")) {
    nextRule = { id, source: "favorites", order: "random", withinWeeks: 1 };
  } else if (!tiers.some((tier) => tier.source === "library")) {
    nextRule = { id, source: "library", order: "random", withinWeeks: null };
  } else {
    nextRule = { id, source: "favorites", order: "random", withinWeeks: 4 };
  }
  return [...tiers, nextRule];
}

export const SLEEP_OPTIONS: ReadonlyArray<{ readonly minutes: number; readonly label: string }> = [
  { minutes: 0, label: "None" },
  { minutes: 15, label: "15m" },
  { minutes: 30, label: "30m" },
  { minutes: 45, label: "45m" },
  { minutes: 60, label: "60m" },
  { minutes: -1, label: "End" },
];

export const STREAM_QUALITY_OPTIONS = [
  { lossless: false, label: "Auto" },
  { lossless: true, label: "Lossless" },
] as const;

export const LYRICS_SIZE_OPTIONS = [
  { px: 22, label: "Compact" },
  { px: 26, label: "Standard" },
  { px: 30, label: "Large" },
] as const;

export const LYRICS_ALIGNMENT_OPTIONS = [
  { center: false, label: "Left" },
  { center: true, label: "Center" },
] as const;

export const APPEARANCE_OPTIONS: ReadonlyArray<{
  readonly pref: GraceAppearancePref;
  readonly label: string;
}> = [
  { pref: "system", label: "System" },
  { pref: "light", label: "Light" },
  { pref: "dark", label: "Dark" },
];

export const ARTWORK_POSITION_OPTIONS: ReadonlyArray<{
  readonly style: ArtworkStylePref;
  readonly label: string;
}> = [
  { style: "normal", label: "Normal" },
  { style: "immersive", label: "Immersive" },
  { style: "auto", label: "Auto" },
];

export const SEEKBAR_STYLE_OPTIONS: ReadonlyArray<{
  readonly style: SeekbarStylePref;
  readonly label: string;
}> = [
  { style: "waveform", label: "Waveform" },
  { style: "normal", label: "Normal" },
  { style: "standard", label: "Standard" },
  { style: "wavy", label: "Wavy" },
  { style: "slim", label: "Slim" },
  { style: "liquid", label: "Liquid" },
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

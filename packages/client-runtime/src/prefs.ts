import type { FederatedPrivacyMode, PlaybackMlSettings, Track, TrackId } from "@grace/contracts";
import * as Predicate from "effect/Predicate";
import {
  applyTieredShuffle,
  DEFAULT_PLAYBACK_ML_SETTINGS,
  DEFAULT_SHUFFLE_TIERS,
  deterministicShuffle,
  sanitizeShuffleConfig,
  type ShuffleConfig,
  type ShuffleScoreVectors,
} from "@grace/domain";
import { fnv1a32 } from "./format.ts";
import type { GraceStorageHost } from "./host.ts";
import {
  type LyricsDisplayPrefs,
  parseLyricsPrefs,
  sanitizeFavoriteTimestamps,
} from "./parsers.ts";

export type ArtworkStylePref = "normal" | "immersive" | "auto";
export type EffectiveArtworkStyle = "normal" | "immersive";
export type SeekbarStylePref = "waveform" | "normal" | "standard" | "wavy" | "slim" | "liquid";

export const STORAGE_FAVORITE_TIMESTAMPS = "grace.favoriteTimestamps.v1";
export const STORAGE_LYRICS_PREFS = "grace.lyricsPrefs.v1";
export const STORAGE_SHUFFLE_CONFIG = "grace.shuffleConfig.v1";
export const STORAGE_ML_SETTINGS = "grace.mlSettings.v1";
export const STORAGE_ARTWORK_STYLE = "grace.player.artwork_style.v1";
export const STORAGE_SEEKBAR_STYLE = "grace.player.seekbar_style.v1";
export const STORAGE_TAP_ARTWORK_SEEK = "grace.player.tap_artwork_seek.v1";

export const LYRICS_OFFSET_MIN_MS = -10_000;
export const LYRICS_OFFSET_MAX_MS = 10_000;
export const LYRICS_OFFSET_STEP_MS = 100;

export const SPEED_STEPS = [0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2] as const;

export type ShufflePreset = "smart" | "recent_favorites" | "random";

export const SHUFFLE_PRESET_OPTIONS: ReadonlyArray<{
  readonly preset: ShufflePreset;
  readonly label: string;
  readonly summary: string;
}> = [
  {
    preset: "smart",
    label: "Smart",
    summary: "On-device ML ranks tracks by taste, context, and skip risk",
  },
  {
    preset: "recent_favorites",
    label: "Recent favorites",
    summary: "Plays recently favorited songs first, then shuffles the rest",
  },
  {
    preset: "random",
    label: "Random",
    summary: "Pure uniform shuffle across the whole queue",
  },
];

export function resolveShufflePreset(
  config: ShuffleConfig,
  mlSettings?: Pick<PlaybackMlSettings, "smartShuffle">,
): ShufflePreset {
  if (config.mode === "tiered") return "recent_favorites";
  if (config.smartSkipAvoidance !== false && mlSettings?.smartShuffle !== false) {
    return "smart";
  }
  return "random";
}

export function shufflePresetToSettings(preset: ShufflePreset): {
  readonly shuffleConfig: ShuffleConfig;
  readonly smartShuffle: boolean;
} {
  switch (preset) {
    case "smart":
      return {
        shuffleConfig: {
          mode: "classic",
          tiers: DEFAULT_SHUFFLE_TIERS,
          smartSkipAvoidance: true,
        },
        smartShuffle: true,
      };
    case "recent_favorites":
      return {
        shuffleConfig: {
          mode: "tiered",
          tiers: DEFAULT_SHUFFLE_TIERS,
          smartSkipAvoidance: false,
        },
        smartShuffle: false,
      };
    case "random":
      return {
        shuffleConfig: {
          mode: "classic",
          tiers: DEFAULT_SHUFFLE_TIERS,
          smartSkipAvoidance: false,
        },
        smartShuffle: false,
      };
  }
}

export function shufflePresetLabel(preset: ShufflePreset): string {
  return SHUFFLE_PRESET_OPTIONS.find((option) => option.preset === preset)!.label;
}

export function summarizeShufflePreset(preset: ShufflePreset): string {
  return SHUFFLE_PRESET_OPTIONS.find((option) => option.preset === preset)!.summary;
}

export const SLEEP_OPTIONS: ReadonlyArray<{ readonly minutes: number; readonly label: string }> = [
  { minutes: 0, label: "None" },
  { minutes: 15, label: "15m" },
  { minutes: 30, label: "30m" },
  { minutes: 45, label: "45m" },
  { minutes: 60, label: "60m" },
  { minutes: -1, label: "End" },
];

export const LYRICS_SIZE_OPTIONS = [
  { px: 22, label: "Compact" },
  { px: 26, label: "Standard" },
  { px: 30, label: "Large" },
] as const;

export const LYRICS_ALIGNMENT_OPTIONS = [
  { center: false, label: "Left" },
  { center: true, label: "Center" },
] as const;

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

export function parseArtworkStylePref(raw: string | null | undefined): ArtworkStylePref {
  if (raw === "auto" || raw === "random") return "auto";
  return raw === "immersive" ? "immersive" : "normal";
}

function isSeekbarStylePref(value: unknown): value is SeekbarStylePref {
  return (
    value === "waveform" ||
    value === "normal" ||
    value === "standard" ||
    value === "wavy" ||
    value === "slim" ||
    value === "liquid"
  );
}

export function parseSeekbarStylePref(raw: string | null | undefined): SeekbarStylePref {
  return isSeekbarStylePref(raw) ? raw : "waveform";
}

/**
 * Resolves the active Now Playing artwork mode. In `auto` mode, computes a
 * zero-salt deterministic FNV-1a hash of the album (falling back to artist or
 * title) so tracks on the same album keep a stable layout across restarts and
 * upgrades, and falls back to `normal` when no artwork is available.
 */
export function resolveEffectiveArtworkStyle(
  pref: ArtworkStylePref,
  track: {
    readonly album: string;
    readonly artist: string;
    readonly title: string;
    readonly hasArtwork: boolean;
  },
): EffectiveArtworkStyle {
  if (pref === "normal" || pref === "immersive") return pref;
  if (!track.hasArtwork) return "normal";
  const key =
    track.album.trim().toLowerCase() ||
    track.artist.trim().toLowerCase() ||
    track.title.trim().toLowerCase();
  return (fnv1a32(key) & 1) === 1 ? "immersive" : "normal";
}

export function summarizeShuffleConfig(
  config: ShuffleConfig,
  mlSettings?: Pick<PlaybackMlSettings, "smartShuffle">,
): string {
  return summarizeShufflePreset(resolveShufflePreset(config, mlSettings));
}

export function clampLyricsOffsetMs(offsetMs: number): number {
  if (!Number.isFinite(offsetMs)) return 0;
  return Math.max(LYRICS_OFFSET_MIN_MS, Math.min(LYRICS_OFFSET_MAX_MS, Math.round(offsetMs)));
}

export function formatLyricsOffsetMs(offsetMs: number): string {
  const clamped = clampLyricsOffsetMs(offsetMs);
  if (clamped > 0) return `+${clamped} ms`;
  if (clamped < 0) return `-${Math.abs(clamped)} ms`;
  return "0 ms";
}

export function shuffleTracksWithConfig<T extends Track>(
  tracks: ReadonlyArray<T>,
  options: {
    readonly config: ShuffleConfig;
    readonly favoriteIds: ReadonlySet<TrackId>;
    readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
    readonly seed: number;
    readonly nowMs: number;
    readonly ignoreTiering?: boolean;
    readonly skipScoreByTrackId?: ReadonlyMap<TrackId, number>;
    readonly shuffleScoreByTrackId?: ReadonlyMap<TrackId, number>;
    readonly tasteBoostByTrackId?: ReadonlyMap<TrackId, number>;
    readonly scoreVectors?: ShuffleScoreVectors;
    readonly skipScores?: Float64Array;
    readonly shuffleScores?: Float64Array;
    readonly tasteBoosts?: Float64Array;
  },
): ReadonlyArray<T> {
  if (tracks.length <= 1) return tracks;
  if (options.ignoreTiering === true) {
    return deterministicShuffle(tracks, options.seed);
  }
  return applyTieredShuffle(tracks, options);
}

export function readJsonFromStorage(storage: GraceStorageHost, key: string): unknown {
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function readStoredShuffleConfig(storage: GraceStorageHost): ShuffleConfig {
  return sanitizeShuffleConfig(readJsonFromStorage(storage, STORAGE_SHUFFLE_CONFIG));
}

export function writeStoredShuffleConfig(
  storage: GraceStorageHost,
  config: ShuffleConfig,
): ShuffleConfig {
  const sanitized = sanitizeShuffleConfig(config);
  try {
    storage.setItem(STORAGE_SHUFFLE_CONFIG, JSON.stringify(sanitized));
  } catch {
    // Ignore storage write failures in private browsing.
  }
  return sanitized;
}

export function readStoredFavoriteTimestamps(storage: GraceStorageHost): Map<TrackId, number> {
  const raw = readJsonFromStorage(storage, STORAGE_FAVORITE_TIMESTAMPS);
  const sanitized = sanitizeFavoriteTimestamps(raw);
  const map = new Map<TrackId, number>();
  for (const [key, value] of Object.entries(sanitized)) {
    map.set(key as TrackId, value);
  }
  return map;
}

export function writeStoredFavoriteTimestamps(
  storage: GraceStorageHost,
  timestamps: ReadonlyMap<TrackId, number>,
): void {
  try {
    if (timestamps.size === 0) {
      storage.removeItem(STORAGE_FAVORITE_TIMESTAMPS);
    } else {
      storage.setItem(STORAGE_FAVORITE_TIMESTAMPS, JSON.stringify(Object.fromEntries(timestamps)));
    }
  } catch {
    // Ignore storage write failures in private browsing.
  }
}

export function readStoredLyricsPrefs(storage: GraceStorageHost): LyricsDisplayPrefs {
  return parseLyricsPrefs(readJsonFromStorage(storage, STORAGE_LYRICS_PREFS));
}

export function writeStoredLyricsPrefs(storage: GraceStorageHost, prefs: LyricsDisplayPrefs): void {
  try {
    storage.setItem(STORAGE_LYRICS_PREFS, JSON.stringify(prefs));
  } catch {
    // Ignore storage write failures in private browsing.
  }
}

function sanitizeFederatedPrivacyMode(value: unknown): FederatedPrivacyMode {
  if (value === "local_only" || value === "dp_strict" || value === "dp_balanced") {
    return value;
  }
  return DEFAULT_PLAYBACK_ML_SETTINGS.federatedPrivacyMode;
}

export function sanitizeMlSettings(raw: unknown): PlaybackMlSettings {
  if (!Predicate.isObject(raw)) {
    return DEFAULT_PLAYBACK_ML_SETTINGS;
  }
  const rec = raw;
  const threshold =
    typeof rec.autoSkipThreshold === "number" && Number.isFinite(rec.autoSkipThreshold)
      ? Math.max(0.65, Math.min(0.96, rec.autoSkipThreshold))
      : DEFAULT_PLAYBACK_ML_SETTINGS.autoSkipThreshold;
  return {
    smartShuffle:
      typeof rec.smartShuffle === "boolean"
        ? rec.smartShuffle
        : DEFAULT_PLAYBACK_ML_SETTINGS.smartShuffle,
    smartSuggestions:
      typeof rec.smartSuggestions === "boolean"
        ? rec.smartSuggestions
        : DEFAULT_PLAYBACK_ML_SETTINGS.smartSuggestions,
    autoSkipHighRisk:
      typeof rec.autoSkipHighRisk === "boolean"
        ? rec.autoSkipHighRisk
        : DEFAULT_PLAYBACK_ML_SETTINGS.autoSkipHighRisk,
    autoSkipThreshold: threshold,
    federatedPrivacyMode: sanitizeFederatedPrivacyMode(rec.federatedPrivacyMode),
  };
}

export function readStoredMlSettings(storage: GraceStorageHost): PlaybackMlSettings {
  return sanitizeMlSettings(readJsonFromStorage(storage, STORAGE_ML_SETTINGS));
}

export function writeStoredMlSettings(
  storage: GraceStorageHost,
  settings: PlaybackMlSettings,
): PlaybackMlSettings {
  const sanitized = sanitizeMlSettings(settings);
  try {
    storage.setItem(STORAGE_ML_SETTINGS, JSON.stringify(sanitized));
  } catch {
    // Ignore storage write failures in private browsing.
  }
  return sanitized;
}

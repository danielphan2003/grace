import type { ReplayGainMode } from "@grace/client-runtime";
import type { ArtworkStylePref, SeekbarStylePref } from "../../state/graceStore.ts";
import type { GraceAppearancePref } from "../../ui/theme.ts";

const SPEED_STEPS = [0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2] as const;

export const SLEEP_OPTIONS: ReadonlyArray<{ readonly minutes: number; readonly label: string }> = [
  { minutes: 0, label: "None" },
  { minutes: 15, label: "15m" },
  { minutes: 30, label: "30m" },
  { minutes: 45, label: "45m" },
  { minutes: 60, label: "60m" },
  { minutes: -1, label: "End" },
];

export const REPLAYGAIN_OPTIONS: ReadonlyArray<{
  readonly mode: ReplayGainMode;
  readonly label: string;
}> = [
  { mode: "off", label: "Off" },
  { mode: "track", label: "Track" },
  { mode: "album", label: "Album" },
];

export const APPEARANCE_OPTIONS: ReadonlyArray<{
  readonly pref: GraceAppearancePref;
  readonly label: string;
}> = [
  { pref: "system", label: "Auto" },
  { pref: "light", label: "Light" },
  { pref: "dark", label: "Dark" },
];

export const ARTWORK_STYLE_OPTIONS: ReadonlyArray<{
  readonly style: ArtworkStylePref;
  readonly label: string;
}> = [
  { style: "normal", label: "Normal" },
  { style: "immersive", label: "Immersive" },
  { style: "random", label: "Random" },
];

export const SEEKBAR_STYLE_OPTIONS: ReadonlyArray<{
  readonly style: SeekbarStylePref;
  readonly label: string;
}> = [
  { style: "normal", label: "Normal" },
  { style: "standard", label: "Standard" },
  { style: "wavy", label: "Wavy" },
  { style: "slim", label: "Slim" },
  { style: "liquid", label: "Liquid" },
];

export function stepPlaybackSpeed(current: number, direction: -1 | 1): number {
  let nearestIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < SPEED_STEPS.length; i++) {
    const dist = Math.abs(SPEED_STEPS[i]! - current);
    if (dist < bestDist) {
      bestDist = dist;
      nearestIdx = i;
    }
  }
  const nextIdx = Math.max(0, Math.min(SPEED_STEPS.length - 1, nearestIdx + direction));
  return SPEED_STEPS[nextIdx]!;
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

import { useColorScheme } from "nitro-ui-renderer";

export interface GracePalette {
  readonly isDark: boolean;
  readonly bg: string;
  readonly bgGradientTop: string;
  readonly bgGradientBottom: string;
  readonly surface: string;
  readonly surfaceElevated: string;
  readonly border: string;
  readonly ink: string;
  readonly inkMuted: string;
  readonly inkDim: string;
  readonly accent: string;
  readonly onAccent: string;
  readonly accentSoft: string;
  readonly heart: string;
  readonly danger: string;
}

export function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) {
    r = c;
    g = x;
  } else if (hue < 120) {
    r = x;
    g = c;
  } else if (hue < 180) {
    g = c;
    b = x;
  } else if (hue < 240) {
    g = x;
    b = c;
  } else if (hue < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  const toByte = (v: number) =>
    Math.max(0, Math.min(255, Math.round((v + m) * 255)))
      .toString(16)
      .padStart(2, "0");
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

function buildGracePalette(isDark: boolean, hue: number | null): GracePalette {
  const h = hue ?? 235;
  const hasHue = hue !== null;
  if (isDark) {
    return {
      isDark: true,
      bg: hasHue ? hslToHex(h, 0.24, 0.07) : "#09090B",
      bgGradientTop: hasHue ? hslToHex(h, 0.36, 0.16) : "#14141B",
      bgGradientBottom: hasHue ? hslToHex(h, 0.22, 0.05) : "#09090B",
      surface: hasHue ? hslToHex(h, 0.2, 0.11) : "#141418",
      surfaceElevated: hasHue ? hslToHex(h, 0.22, 0.15) : "#1E1E24",
      border: hasHue ? hslToHex(h, 0.18, 0.2) : "#27272A",
      ink: "#F4F4F5",
      inkMuted: "#A1A1AA",
      inkDim: "#71717A",
      accent: hasHue ? hslToHex(h, 0.72, 0.68) : "#818CF8",
      onAccent: "#09090B",
      accentSoft: hasHue ? hslToHex(h, 0.35, 0.2) : "#232542",
      heart: "#FB7185",
      danger: "#F87171",
    };
  }
  return {
    isDark: false,
    bg: hasHue ? hslToHex(h, 0.22, 0.96) : "#FAFAFA",
    bgGradientTop: hasHue ? hslToHex(h, 0.35, 0.9) : "#EEF2FF",
    bgGradientBottom: hasHue ? hslToHex(h, 0.18, 0.97) : "#FAFAFA",
    surface: hasHue ? hslToHex(h, 0.2, 0.93) : "#F4F4F5",
    surfaceElevated: "#FFFFFF",
    border: hasHue ? hslToHex(h, 0.16, 0.85) : "#E4E4E7",
    ink: "#18181B",
    inkMuted: "#52525B",
    inkDim: "#71717A",
    accent: hasHue ? hslToHex(h, 0.68, 0.45) : "#4F46E5",
    onAccent: "#FFFFFF",
    accentSoft: hasHue ? hslToHex(h, 0.45, 0.88) : "#E0E7FF",
    heart: "#E11D48",
    danger: "#DC2626",
  };
}

export function useGracePalette(hue: number | null): GracePalette {
  const scheme = useColorScheme();
  return buildGracePalette(scheme !== "light", hue);
}

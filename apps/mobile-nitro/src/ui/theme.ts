import { useColorScheme } from "nitro-ui-renderer";

const DEFAULT_GRACE_HUE = 165;
export const CONTENT_GUTTER = 20;
export const CONTROL_GUTTER = 12;
export const CONTROL_SIZE = 48;

export type GraceAppearancePref = "system" | "light" | "dark";

export interface GracePalette {
  readonly isDark: boolean;
  readonly hue: number;
  readonly base: string;
  readonly panel: string;
  readonly panelSoft: string;
  readonly ink: string;
  readonly quiet: string;
  readonly softer: string;
  readonly accent: string;
  readonly tint: string;
  readonly onPrimary: string;
  readonly secondaryContainer: string;
  readonly secondaryContainerSoft: string;
  readonly onSecondaryContainer: string;
  readonly glass: string;
  readonly glassStrong: string;
  readonly glassBorder: string;
  readonly hairline: string;
  readonly outline: string;
  readonly hazeTop: string;
  readonly pillProgress: string;
  readonly scrim: string;
  readonly danger: string;
  readonly brandIndigo: string;
  readonly brandCoral: string;
  readonly brandSky: string;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function hslToRgb(h: number, s: number, l: number): readonly [number, number, number] {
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
  return [
    Math.round(clamp01(r + m) * 255),
    Math.round(clamp01(g + m) * 255),
    Math.round(clamp01(b + m) * 255),
  ] as const;
}

function rgbToHex(r: number, g: number, b: number, alpha?: number): string {
  const hex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, "0");
  if (alpha === undefined) return `#${hex(r)}${hex(g)}${hex(b)}`;
  return `#${hex(r)}${hex(g)}${hex(b)}${hex(clamp01(alpha) * 255)}`;
}

export function hslToHex(h: number, s: number, l: number, alpha?: number): string {
  const [r, g, b] = hslToRgb(h, s, l);
  return rgbToHex(r, g, b, alpha);
}

function mixRgb(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  fraction: number,
  alpha?: number,
): string {
  const t = clamp01(fraction);
  return rgbToHex(
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
    alpha,
  );
}

/**
 * Exact HSL palette from Grace ("The Next Sleeve": Theme.kt + apps/web/src/styles.css).
 */
function buildGracePalette(isDark: boolean, hue: number | null): GracePalette {
  const h = hue !== null && Number.isFinite(hue) ? ((hue % 360) + 360) % 360 : DEFAULT_GRACE_HUE;

  if (isDark) {
    const panelRgb = hslToRgb(h, 0.22, 0.14);
    const tintRgb = hslToRgb(h, 0.65, 0.76);
    const inkRgb = hslToRgb(h, 0.32, 0.975);
    const quietRgb = hslToRgb(h, 0.18, 0.78);
    const baseRgb = hslToRgb(h, 0.25, 0.084);
    const secondaryRgb = [
      panelRgb[0] + (tintRgb[0] - panelRgb[0]) * 0.19,
      panelRgb[1] + (tintRgb[1] - panelRgb[1]) * 0.19,
      panelRgb[2] + (tintRgb[2] - panelRgb[2]) * 0.19,
    ] as const;

    return {
      isDark: true,
      hue: h,
      base: rgbToHex(...baseRgb),
      panel: rgbToHex(...panelRgb),
      panelSoft: rgbToHex(...panelRgb, 0.58),
      ink: rgbToHex(...inkRgb),
      quiet: rgbToHex(...quietRgb),
      softer: hslToHex(h, 0.15, 0.62),
      accent: hslToHex(h, 0.63, 0.792),
      tint: rgbToHex(...tintRgb),
      onPrimary: hslToHex(h, 0.65, 0.1),
      secondaryContainer: rgbToHex(...secondaryRgb),
      secondaryContainerSoft: rgbToHex(...secondaryRgb, 0.42),
      onSecondaryContainer: rgbToHex(...inkRgb),
      glass: rgbToHex(...panelRgb, 0.88),
      glassStrong: rgbToHex(...panelRgb, 0.96),
      glassBorder: "#FFFFFF1E",
      hairline: "#FFFFFF14",
      outline: rgbToHex(...quietRgb, 0.26),
      hazeTop: mixRgb(baseRgb, tintRgb, 0.14),
      pillProgress: rgbToHex(...tintRgb, 0.18),
      scrim: "#0000004D",
      danger: "#F87171",
      brandIndigo: "#1C2556",
      brandCoral: "#FFAD88",
      brandSky: "#A3B8FF",
    };
  }

  const panelRgb = hslToRgb(h, 0.2, 0.918);
  const tintRgb = hslToRgb(h, 0.65, 0.735);
  const inkRgb = hslToRgb(h, 0.27, 0.089);
  const quietRgb = hslToRgb(h, 0.14, 0.265);
  const baseRgb = hslToRgb(h, 0.19, 0.97);
  const secondaryRgb = [
    panelRgb[0] + (tintRgb[0] - panelRgb[0]) * 0.37,
    panelRgb[1] + (tintRgb[1] - panelRgb[1]) * 0.37,
    panelRgb[2] + (tintRgb[2] - panelRgb[2]) * 0.37,
  ] as const;

  return {
    isDark: false,
    hue: h,
    base: rgbToHex(...baseRgb),
    panel: rgbToHex(...panelRgb),
    panelSoft: rgbToHex(...panelRgb, 0.62),
    ink: rgbToHex(...inkRgb),
    quiet: rgbToHex(...quietRgb),
    softer: hslToHex(h, 0.12, 0.44),
    accent: hslToHex(h, 0.66, 0.22),
    tint: rgbToHex(...tintRgb),
    onPrimary: hslToHex(h, 0.65, 0.1),
    secondaryContainer: rgbToHex(...secondaryRgb),
    secondaryContainerSoft: rgbToHex(...secondaryRgb, 0.48),
    onSecondaryContainer: rgbToHex(...inkRgb),
    glass: "#FFFFFFE8",
    glassStrong: "#FFFFFFF8",
    glassBorder: "#00000016",
    hairline: "#00000014",
    outline: rgbToHex(...quietRgb, 0.24),
    hazeTop: mixRgb(baseRgb, tintRgb, 0.16),
    pillProgress: rgbToHex(...tintRgb, 0.26),
    scrim: "#00000036",
    danger: "#DC2626",
    brandIndigo: "#1C2556",
    brandCoral: "#FFAD88",
    brandSky: "#A3B8FF",
  };
}

export function useGracePalette(
  hue: number | null,
  appearance: GraceAppearancePref = "system",
): GracePalette {
  const systemScheme = useColorScheme();
  const isDark =
    appearance === "dark" ? true : appearance === "light" ? false : systemScheme !== "light";
  return buildGracePalette(isDark, hue);
}

import { useEffect, useState } from "react";
import { useColorScheme, useRootContext } from "nitro-ui-renderer";

const DEFAULT_GRACE_HUE = 165;
export const CONTENT_GUTTER = 20;
export const CONTROL_GUTTER = 12;
export const CONTROL_SIZE = 48;
export const MINI_HEIGHT = 68;

export type GraceAppearancePref = "system" | "light" | "dark";

export interface GracePalette {
  readonly isDark: boolean;
  readonly hue: number;
  readonly base: string;
  readonly panel: string;
  readonly panelSoft: string;
  readonly panelInput: string;
  readonly ink: string;
  readonly quiet: string;
  readonly softer: string;
  readonly accent: string;
  readonly tint: string;
  readonly onPrimary: string;
  readonly primarySoft: string;
  readonly secondaryContainer: string;
  readonly secondaryContainerSoft: string;
  readonly onSecondaryContainer: string;
  readonly glass: string;
  readonly glassStrong: string;
  readonly glassBorder: string;
  readonly glassRim: string;
  readonly glassSheenStart: string;
  readonly glassSheenEnd: string;
  readonly glassShadow: string;
  readonly hairline: string;
  readonly outline: string;
  readonly outlineVariant: string;
  readonly hazeTop: string;
  readonly hazeStrongTop: string;
  readonly hazeBottom: string;
  readonly hazeStrongBottom: string;
  readonly pillProgress: string;
  readonly scrim: string;
  readonly danger: string;
  readonly errorContainer: string;
  readonly onErrorContainer: string;
  readonly brandIndigo: string;
  readonly brandCoral: string;
  readonly brandSky: string;
  readonly brandSun: string;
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

function hslToHex(h: number, s: number, l: number, alpha?: number): string {
  const [r, g, b] = hslToRgb(h, s, l);
  return rgbToHex(r, g, b, alpha);
}

/**
 * Exact HSL palette from Jetpack Compose Theme.kt (`GraceTheme`).
 */
function buildGracePalette(isDark: boolean, hue: number | null): GracePalette {
  const h = hue !== null && Number.isFinite(hue) ? ((hue % 360) + 360) % 360 : DEFAULT_GRACE_HUE;

  if (isDark) {
    const panelRgb = hslToRgb(h, 0.22, 0.14);
    const tintRgb = hslToRgb(h, 0.65, 0.76);
    const primaryRgb = hslToRgb(h, 0.63, 0.792);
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
      panelInput: rgbToHex(...panelRgb, 0.64),
      ink: rgbToHex(...inkRgb),
      quiet: rgbToHex(...quietRgb),
      softer: hslToHex(h, 0.15, 0.62),
      accent: rgbToHex(...primaryRgb),
      tint: rgbToHex(...tintRgb),
      onPrimary: hslToHex(h, 0.65, 0.1),
      primarySoft: rgbToHex(...primaryRgb, 0.15),
      secondaryContainer: rgbToHex(...secondaryRgb),
      secondaryContainerSoft: rgbToHex(...secondaryRgb, 0.42),
      onSecondaryContainer: rgbToHex(...inkRgb),
      glass: rgbToHex(...secondaryRgb, 0.86),
      glassStrong: rgbToHex(...secondaryRgb, 0.93),
      glassBorder: "#FFFFFF24",
      glassRim: "#FFFFFF40",
      glassSheenStart: "#FFFFFF1C",
      glassSheenEnd: "#FFFFFF0B",
      glassShadow: "#00000059",
      hairline: rgbToHex(...inkRgb, 0.1),
      outline: rgbToHex(...quietRgb, 0.26),
      outlineVariant: rgbToHex(...quietRgb, 0.18),
      hazeTop: rgbToHex(...tintRgb, 0.13),
      hazeStrongTop: rgbToHex(...tintRgb, 0.24),
      hazeBottom: rgbToHex(...tintRgb, 0.06),
      hazeStrongBottom: rgbToHex(...tintRgb, 0.15),
      pillProgress: rgbToHex(...primaryRgb, 0.1),
      scrim: "#00000066",
      danger: "#F87171",
      errorContainer: "#7F1D1DE6",
      onErrorContainer: "#FEE2E2",
      brandIndigo: "#1C2556",
      brandCoral: "#FFAD88",
      brandSky: "#A3B8FF",
      brandSun: "#FFE5AC",
    };
  }

  const panelRgb = hslToRgb(h, 0.2, 0.918);
  const tintRgb = hslToRgb(h, 0.65, 0.735);
  const primaryRgb = hslToRgb(h, 0.66, 0.22);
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
    panelSoft: rgbToHex(...panelRgb, 0.68),
    panelInput: rgbToHex(...panelRgb, 0.72),
    ink: rgbToHex(...inkRgb),
    quiet: rgbToHex(...quietRgb),
    softer: hslToHex(h, 0.12, 0.44),
    accent: rgbToHex(...primaryRgb),
    tint: rgbToHex(...tintRgb),
    onPrimary: hslToHex(h, 0.65, 0.1),
    primarySoft: rgbToHex(...primaryRgb, 0.15),
    secondaryContainer: rgbToHex(...secondaryRgb),
    secondaryContainerSoft: rgbToHex(...secondaryRgb, 0.48),
    onSecondaryContainer: rgbToHex(...inkRgb),
    glass: rgbToHex(...secondaryRgb, 0.88),
    glassStrong: rgbToHex(...secondaryRgb, 0.94),
    glassBorder: "#FFFFFF75",
    glassRim: "#FFFFFFA8",
    glassSheenStart: "#FFFFFF36",
    glassSheenEnd: "#FFFFFF14",
    glassShadow: "#00000028",
    hairline: rgbToHex(...inkRgb, 0.1),
    outline: rgbToHex(...quietRgb, 0.24),
    outlineVariant: rgbToHex(...quietRgb, 0.16),
    hazeTop: rgbToHex(...tintRgb, 0.2),
    hazeStrongTop: rgbToHex(...tintRgb, 0.34),
    hazeBottom: rgbToHex(...tintRgb, 0.09),
    hazeStrongBottom: rgbToHex(...tintRgb, 0.22),
    pillProgress: rgbToHex(...primaryRgb, 0.16),
    scrim: "#00000048",
    danger: "#DC2626",
    errorContainer: "#FEE2E2E6",
    onErrorContainer: "#7F1D1D",
    brandIndigo: "#1C2556",
    brandCoral: "#FFAD88",
    brandSky: "#A3B8FF",
    brandSun: "#FFE5AC",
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

export function useScreenSize(): { readonly width: number; readonly height: number } {
  const vc = useRootContext();
  const [size, setSize] = useState<{ readonly width: number; readonly height: number }>(() => {
    const frame = vc.view.getFrame();
    return {
      width: frame.width > 0 ? frame.width : 412,
      height: frame.height > 0 ? frame.height : 915,
    };
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- observes root ViewController size changes for responsive grid and player artwork dimensions
  useEffect(() => {
    const sub = vc.addOnSizeChangedListener((next) => {
      if (next.width > 0 && next.height > 0) {
        setSize({ width: next.width, height: next.height });
      }
    });
    return () => sub.remove();
  }, [vc]);

  return size;
}

export type GraceAppearanceMode = "system" | "light" | "dark";
export type GraceResolvedAppearance = "light" | "dark";
export type GraceThemeId = "grace" | "t3-code" | "t3-chat" | "iris" | "ocean" | "grove" | "ember";
export type GraceMobileThemeId = GraceThemeId | "material-you";

export type GraceUniwindThemeName =
  | GraceResolvedAppearance
  | `${Exclude<GraceThemeId, "t3-code">}-${GraceResolvedAppearance}`
  | `dynamic-${GraceResolvedAppearance}`;

export interface SongArtworkPalette {
  readonly backdropTopHex: string;
  readonly backdropMidHex: string;
  readonly backdropBottomHex: string;
  readonly accentHex: string;
  readonly accentOnHex: string;
  readonly surfaceHex: string;
  readonly elevatedHex: string;
  readonly groupedCardHex: string;
  readonly lightAccentHex: string;
  readonly lightCanvasHex: string;
  readonly lightSurfaceHex: string;
}

export interface GraceThemeTokens {
  readonly canvas: string;
  readonly sidebar: string;
  readonly deck: string;
  readonly surface: string;
  readonly elevated: string;
  readonly card: string;
  readonly hover: string;
  readonly active: string;
  readonly border: string;
  readonly borderStrong: string;
  readonly ink: string;
  readonly inkSecondary: string;
  readonly inkMuted: string;
  readonly live: string;
  readonly accent: string;
  readonly accentSoft: string;
  readonly scrubberTrack: string;
  readonly scrubberFill: string;
}

export interface GraceThemePreset {
  readonly id: GraceThemeId;
  readonly label: string;
  readonly light: GraceThemeTokens;
  readonly dark: GraceThemeTokens;
}

export const DEFAULT_GRACE_THEME_ID: GraceThemeId = "grace";

/**
 * Single source of truth for Grace's built-in palettes,
 * shared by both web (CSS custom properties) and mobile (Uniwind + native sRGB).
 */
export const GRACE_BUILT_IN_THEMES: ReadonlyArray<GraceThemePreset> = [
  {
    id: "grace",
    label: "Grace",
    light: {
      canvas: "#f8f7f4",
      sidebar: "#f2f0ea",
      deck: "#f8f7f4",
      surface: "#efece6",
      elevated: "#ffffff",
      card: "#efece6",
      hover: "rgb(20 20 19 / 5%)",
      active: "rgb(31 94 91 / 12%)",
      border: "#e3dfd6",
      borderStrong: "#d2cdc2",
      ink: "#141413",
      inkSecondary: "#5a5853",
      inkMuted: "#8a867e",
      live: "#1f5e5b",
      accent: "#1f5e5b",
      accentSoft: "rgb(31 94 91 / 13%)",
      scrubberTrack: "rgb(20 20 19 / 14%)",
      scrubberFill: "#141413",
    },
    dark: {
      canvas: "#000000",
      sidebar: "#0b0c0d",
      deck: "#090a0b",
      surface: "#121316",
      elevated: "#181a1e",
      card: "#111214",
      hover: "rgb(255 255 255 / 5%)",
      active: "rgb(126 200 190 / 16%)",
      border: "rgb(255 255 255 / 8%)",
      borderStrong: "rgb(255 255 255 / 14%)",
      ink: "#f3f2ee",
      inkSecondary: "#9d9b95",
      inkMuted: "#6b6964",
      live: "#7ec8be",
      accent: "#7ec8be",
      accentSoft: "rgb(126 200 190 / 18%)",
      scrubberTrack: "rgb(255 255 255 / 16%)",
      scrubberFill: "#f3f2ee",
    },
  },
  {
    id: "t3-code",
    label: "T3 Code",
    light: {
      canvas: "#fcfcfc",
      sidebar: "#fafafa",
      deck: "#fcfcfc",
      surface: "#f4f4f5",
      elevated: "#ffffff",
      card: "#ffffff",
      hover: "rgb(24 24 27 / 5%)",
      active: "color-mix(in oklch, oklch(0.488 0.217 264) 12%, transparent)",
      border: "#e4e4e7",
      borderStrong: "#d4d4d8",
      ink: "#18181b",
      inkSecondary: "#52525b",
      inkMuted: "#71717a",
      live: "#16a34a",
      accent: "oklch(0.488 0.217 264)",
      accentSoft: "color-mix(in oklch, oklch(0.488 0.217 264) 14%, transparent)",
      scrubberTrack: "rgb(24 24 27 / 14%)",
      scrubberFill: "#18181b",
    },
    dark: {
      canvas: "#000000",
      sidebar: "color-mix(in srgb, #0a0a0a 97%, #ffffff)",
      deck: "color-mix(in srgb, #0a0a0a 97%, #ffffff)",
      surface: "rgb(255 255 255 / 4%)",
      elevated: "color-mix(in srgb, #0a0a0a 96%, #ffffff)",
      card: "color-mix(in srgb, #0a0a0a 97%, #ffffff)",
      hover: "rgb(255 255 255 / 5%)",
      active: "rgb(255 255 255 / 9%)",
      border: "rgb(255 255 255 / 8%)",
      borderStrong: "rgb(255 255 255 / 13%)",
      ink: "#f5f5f5",
      inkSecondary: "#a3a3a3",
      inkMuted: "#737373",
      live: "#22c55e",
      accent: "oklch(0.571 0.21 264)",
      accentSoft: "color-mix(in oklch, oklch(0.571 0.21 264) 22%, transparent)",
      scrubberTrack: "rgb(255 255 255 / 16%)",
      scrubberFill: "#ffffff",
    },
  },
  {
    id: "t3-chat",
    label: "T3 Chat",
    light: {
      canvas: "oklch(0.982 0.010 325.65)",
      sidebar: "oklch(0.945 0.022 322.59)",
      deck: "oklch(0.972 0.013 321.89)",
      surface: "oklch(0.955 0.018 322.5)",
      elevated: "oklch(0.988 0.005 325.62)",
      card: "oklch(0.988 0.005 325.62)",
      hover: "color-mix(in oklch, oklch(0.326 0.116 325) 6%, transparent)",
      active: "color-mix(in oklch, oklch(0.592 0.218 0.58) 14%, transparent)",
      border: "oklch(0.915 0.021 328.1)",
      borderStrong: "oklch(0.86 0.026 328.1)",
      ink: "oklch(0.326 0.116 325.04)",
      inkSecondary: "oklch(0.45 0.09 328)",
      inkMuted: "oklch(0.52 0.08 335)",
      live: "#16a34a",
      accent: "oklch(0.592 0.218 0.58)",
      accentSoft: "color-mix(in oklch, oklch(0.592 0.218 0.58) 15%, transparent)",
      scrubberTrack: "color-mix(in oklch, oklch(0.326 0.116 325) 16%, transparent)",
      scrubberFill: "oklch(0.46 0.18 355)",
    },
    dark: {
      canvas: "oklch(0.205 0.020 307.47)",
      sidebar: "oklch(0.175 0.019 322.16)",
      deck: "oklch(0.185 0.019 315)",
      surface: "oklch(0.25 0.020 311.8)",
      elevated: "oklch(0.235 0.022 309.53)",
      card: "oklch(0.24 0.020 311.8)",
      hover: "oklch(0.265 0.024 328)",
      active: "oklch(0.295 0.032 332)",
      border: "oklch(0.30 0.018 308)",
      borderStrong: "oklch(0.36 0.022 310)",
      ink: "oklch(0.981 0.004 301.43)",
      inkSecondary: "oklch(0.82 0.024 328)",
      inkMuted: "oklch(0.66 0.022 320)",
      live: "#22c55e",
      accent: "oklch(0.66 0.19 354)",
      accentSoft: "color-mix(in oklch, oklch(0.66 0.19 354) 22%, transparent)",
      scrubberTrack: "rgb(255 255 255 / 16%)",
      scrubberFill: "oklch(0.98 0.004 301)",
    },
  },
  {
    id: "iris",
    label: "Iris",
    light: {
      canvas: "oklch(0.977 0.004 303.23)",
      sidebar: "oklch(0.941 0.015 300.47)",
      deck: "oklch(0.962 0.008 302)",
      surface: "oklch(0.935 0.012 302)",
      elevated: "oklch(0.985 0.003 303)",
      card: "oklch(0.985 0.003 303)",
      hover: "oklch(0.893 0.030 299.7 / 45%)",
      active: "oklch(0.860 0.041 299.36 / 55%)",
      border: "oklch(0.870 0.018 303.86)",
      borderStrong: "oklch(0.81 0.024 303.86)",
      ink: "oklch(0.222 0.035 328.98)",
      inkSecondary: "oklch(0.42 0.024 315)",
      inkMuted: "oklch(0.543 0.019 325.65)",
      live: "#16a34a",
      accent: "oklch(0.525 0.154 294.18)",
      accentSoft: "color-mix(in oklch, oklch(0.525 0.154 294.18) 15%, transparent)",
      scrubberTrack: "oklch(0.222 0.035 328.98 / 15%)",
      scrubberFill: "oklch(0.525 0.154 294.18)",
    },
    dark: {
      canvas: "oklch(0.20 0.028 293.74)",
      sidebar: "oklch(0.235 0.038 294.14)",
      deck: "oklch(0.185 0.026 293.74)",
      surface: "oklch(0.275 0.036 295)",
      elevated: "oklch(0.25 0.032 295)",
      card: "oklch(0.255 0.032 295)",
      hover: "oklch(0.305 0.048 294.23)",
      active: "oklch(0.345 0.062 294.22)",
      border: "oklch(0.35 0.042 295.89)",
      borderStrong: "oklch(0.42 0.05 295.89)",
      ink: "oklch(0.990 0.008 325.64)",
      inkSecondary: "oklch(0.78 0.020 302)",
      inkMuted: "oklch(0.640 0.016 304.17)",
      live: "#22c55e",
      accent: "oklch(0.70 0.165 293.93)",
      accentSoft: "color-mix(in oklch, oklch(0.70 0.165 293.93) 22%, transparent)",
      scrubberTrack: "rgb(255 255 255 / 16%)",
      scrubberFill: "#ffffff",
    },
  },
  {
    id: "ocean",
    label: "Ocean",
    light: {
      canvas: "oklch(0.974 0.003 241.6)",
      sidebar: "oklch(0.939 0.012 241.73)",
      deck: "oklch(0.96 0.006 242)",
      surface: "oklch(0.93 0.012 242)",
      elevated: "oklch(0.985 0.002 242)",
      card: "oklch(0.985 0.002 242)",
      hover: "oklch(0.891 0.025 241.93 / 45%)",
      active: "oklch(0.858 0.033 242.09 / 55%)",
      border: "oklch(0.868 0.013 252.36)",
      borderStrong: "oklch(0.80 0.018 252.36)",
      ink: "oklch(0.222 0.035 328.98)",
      inkSecondary: "oklch(0.42 0.020 250)",
      inkMuted: "oklch(0.542 0.017 323.53)",
      live: "#16a34a",
      accent: "oklch(0.537 0.120 247.01)",
      accentSoft: "color-mix(in oklch, oklch(0.537 0.120 247.01) 15%, transparent)",
      scrubberTrack: "oklch(0.222 0.035 250 / 15%)",
      scrubberFill: "oklch(0.537 0.120 247.01)",
    },
    dark: {
      canvas: "oklch(0.215 0.022 250.57)",
      sidebar: "oklch(0.25 0.028 247.27)",
      deck: "oklch(0.195 0.022 250.57)",
      surface: "oklch(0.29 0.026 250)",
      elevated: "oklch(0.26 0.026 250)",
      card: "oklch(0.265 0.025 250)",
      hover: "oklch(0.32 0.038 245.04)",
      active: "oklch(0.365 0.046 244.18)",
      border: "oklch(0.38 0.034 245.44)",
      borderStrong: "oklch(0.45 0.04 245.44)",
      ink: "oklch(0.990 0.008 325.64)",
      inkSecondary: "oklch(0.79 0.016 250)",
      inkMuted: "oklch(0.652 0.011 273.31)",
      live: "#22c55e",
      accent: "oklch(0.759 0.106 241.55)",
      accentSoft: "color-mix(in oklch, oklch(0.759 0.106 241.55) 22%, transparent)",
      scrubberTrack: "rgb(255 255 255 / 16%)",
      scrubberFill: "#ffffff",
    },
  },
  {
    id: "grove",
    label: "Grove",
    light: {
      canvas: "oklch(0.972 0.005 157.15)",
      sidebar: "oklch(0.936 0.015 163.55)",
      deck: "oklch(0.958 0.008 160)",
      surface: "oklch(0.93 0.014 162)",
      elevated: "oklch(0.985 0.004 157)",
      card: "oklch(0.985 0.004 157)",
      hover: "oklch(0.887 0.027 164.98 / 45%)",
      active: "oklch(0.853 0.036 165.16 / 55%)",
      border: "oklch(0.865 0.013 167.26)",
      borderStrong: "oklch(0.80 0.018 167.26)",
      ink: "oklch(0.222 0.035 328.98)",
      inkSecondary: "oklch(0.42 0.02 162)",
      inkMuted: "oklch(0.540 0.015 326.18)",
      live: "#16a34a",
      accent: "oklch(0.523 0.112 158.09)",
      accentSoft: "color-mix(in oklch, oklch(0.523 0.112 158.09) 15%, transparent)",
      scrubberTrack: "oklch(0.222 0.035 162 / 15%)",
      scrubberFill: "oklch(0.523 0.112 158.09)",
    },
    dark: {
      canvas: "oklch(0.225 0.020 162.75)",
      sidebar: "oklch(0.265 0.028 160.94)",
      deck: "oklch(0.205 0.020 162.75)",
      surface: "oklch(0.305 0.026 162)",
      elevated: "oklch(0.275 0.026 162)",
      card: "oklch(0.28 0.024 162)",
      hover: "oklch(0.34 0.040 159.69)",
      active: "oklch(0.385 0.050 159.17)",
      border: "oklch(0.39 0.036 160.97)",
      borderStrong: "oklch(0.46 0.042 160.97)",
      ink: "oklch(0.990 0.008 325.64)",
      inkSecondary: "oklch(0.80 0.016 165)",
      inkMuted: "oklch(0.667 0.004 187.29)",
      live: "#22c55e",
      accent: "oklch(0.796 0.133 157.32)",
      accentSoft: "color-mix(in oklch, oklch(0.796 0.133 157.32) 22%, transparent)",
      scrubberTrack: "rgb(255 255 255 / 16%)",
      scrubberFill: "#ffffff",
    },
  },
  {
    id: "ember",
    label: "Ember",
    light: {
      canvas: "oklch(0.977 0.003 60.73)",
      sidebar: "oklch(0.942 0.012 50.79)",
      deck: "oklch(0.962 0.006 55)",
      surface: "oklch(0.935 0.012 52)",
      elevated: "oklch(0.986 0.002 60)",
      card: "oklch(0.986 0.002 60)",
      hover: "oklch(0.895 0.024 49.07 / 45%)",
      active: "oklch(0.863 0.033 48.59 / 55%)",
      border: "oklch(0.871 0.013 39.43)",
      borderStrong: "oklch(0.80 0.018 39.43)",
      ink: "oklch(0.222 0.035 328.98)",
      inkSecondary: "oklch(0.42 0.02 48)",
      inkMuted: "oklch(0.543 0.017 331.96)",
      live: "#16a34a",
      accent: "oklch(0.553 0.129 44.66)",
      accentSoft: "color-mix(in oklch, oklch(0.553 0.129 44.66) 15%, transparent)",
      scrubberTrack: "oklch(0.222 0.035 48 / 15%)",
      scrubberFill: "oklch(0.553 0.129 44.66)",
    },
    dark: {
      canvas: "oklch(0.22 0.018 42.04)",
      sidebar: "oklch(0.26 0.026 46.88)",
      deck: "oklch(0.20 0.018 42.04)",
      surface: "oklch(0.30 0.024 44)",
      elevated: "oklch(0.27 0.024 44)",
      card: "oklch(0.275 0.022 44)",
      hover: "oklch(0.33 0.038 49.39)",
      active: "oklch(0.375 0.046 50.20)",
      border: "oklch(0.38 0.034 48.81)",
      borderStrong: "oklch(0.45 0.040 48.81)",
      ink: "oklch(0.990 0.008 325.64)",
      inkSecondary: "oklch(0.80 0.015 48)",
      inkMuted: "oklch(0.654 0.010 13.29)",
      live: "#22c55e",
      accent: "oklch(0.762 0.124 52.08)",
      accentSoft: "color-mix(in oklch, oklch(0.762 0.124 52.08) 22%, transparent)",
      scrubberTrack: "rgb(255 255 255 / 16%)",
      scrubberFill: "#ffffff",
    },
  },
];

export const GRACE_EXTRA_UNIWIND_THEMES: ReadonlyArray<
  Exclude<GraceUniwindThemeName, "light" | "dark">
> = [
  ...GRACE_BUILT_IN_THEMES.flatMap((theme) =>
    theme.id === "t3-code" ? [] : ([`${theme.id}-light`, `${theme.id}-dark`] as const),
  ),
  "dynamic-light",
  "dynamic-dark",
];

export const isGraceThemeId = (value: unknown): value is GraceThemeId =>
  typeof value === "string" && GRACE_BUILT_IN_THEMES.some((theme) => theme.id === value);

export const isGraceMobileThemeId = (value: unknown): value is GraceMobileThemeId =>
  value === "material-you" || isGraceThemeId(value);

export const isGraceAppearanceMode = (value: unknown): value is GraceAppearanceMode =>
  value === "system" || value === "light" || value === "dark";

export const getUniwindThemeName = (
  themeId: GraceThemeId,
  appearance: GraceResolvedAppearance,
): GraceUniwindThemeName => (themeId === "t3-code" ? appearance : `${themeId}-${appearance}`);

type RgbaTuple = readonly [r: number, g: number, b: number, a: number];

const clampByte = (value: number): number => Math.round(Math.min(255, Math.max(0, value)));

const linearToSrgbByte = (value: number): number => {
  const clamped = Math.min(1, Math.max(0, value));
  const converted = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return clampByte(converted * 255);
};

const oklchToRgba = (
  lightness: number,
  chroma: number,
  hueDeg: number,
  alpha: number,
): RgbaTuple => {
  const rad = (hueDeg * Math.PI) / 180;
  const a = chroma * Math.cos(rad);
  const b = chroma * Math.sin(rad);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const red = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const green = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const blue = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return [linearToSrgbByte(red), linearToSrgbByte(green), linearToSrgbByte(blue), alpha];
};

const parseAlpha = (raw: string | undefined): number => {
  if (raw === undefined) return 1;
  const trimmed = raw.trim();
  if (trimmed.endsWith("%")) {
    return Math.min(1, Math.max(0, Number(trimmed.slice(0, -1)) / 100));
  }
  return Math.min(1, Math.max(0, Number(trimmed)));
};

const parseCssColorToRgba = (value: string): RgbaTuple | null => {
  const trimmed = value.trim();
  if (trimmed === "transparent") return [0, 0, 0, 0];

  const hexMatch = /^#([0-9a-f]{6})$/iu.exec(trimmed);
  if (hexMatch?.[1] !== undefined) {
    const hex = hexMatch[1];
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
      1,
    ];
  }

  const rgbSpaceMatch = /^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/iu.exec(
    trimmed,
  );
  if (rgbSpaceMatch !== null) {
    return [
      clampByte(Number(rgbSpaceMatch[1])),
      clampByte(Number(rgbSpaceMatch[2])),
      clampByte(Number(rgbSpaceMatch[3])),
      parseAlpha(rgbSpaceMatch[4]),
    ];
  }

  const oklchMatch =
    /^oklch\(\s*([\d.]+)\s+([\d.]+)\s+(-?[\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/iu.exec(trimmed);
  if (oklchMatch !== null) {
    return oklchToRgba(
      Number(oklchMatch[1]),
      Number(oklchMatch[2]),
      Number(oklchMatch[3]),
      parseAlpha(oklchMatch[4]),
    );
  }

  const mixMatch =
    /^color-mix\(\s*in\s+(?:srgb|oklch)\s*,\s*(.+?)\s+([\d.]+)%\s*,\s*(.+?)\s*\)$/iu.exec(trimmed);
  if (mixMatch?.[1] !== undefined && mixMatch[2] !== undefined && mixMatch[3] !== undefined) {
    const c1 = parseCssColorToRgba(mixMatch[1]);
    const c2 = parseCssColorToRgba(mixMatch[3]);
    const weight = Math.min(1, Math.max(0, Number(mixMatch[2]) / 100));
    if (c1 !== null && c2 !== null) {
      if (mixMatch[3].trim() === "transparent") {
        return [c1[0], c1[1], c1[2], c1[3] * weight];
      }
      return [
        clampByte(c1[0] * weight + c2[0] * (1 - weight)),
        clampByte(c1[1] * weight + c2[1] * (1 - weight)),
        clampByte(c1[2] * weight + c2[2] * (1 - weight)),
        c1[3] * weight + c2[3] * (1 - weight),
      ];
    }
  }

  return null;
};

const rgbaToCss = ([r, g, b, a]: RgbaTuple): string => {
  if (a >= 0.999) {
    const hex = (n: number) => n.toString(16).padStart(2, "0");
    return `#${hex(r)}${hex(g)}${hex(b)}`;
  }
  const alphaStr = Number(a.toFixed(3)).toString();
  return `rgba(${r}, ${g}, ${b}, ${alphaStr})`;
};

/** React Native does not accept OKLCH or color-mix() values, so palettes cross to native as sRGB/rgba. */
export const themeColorToNativeColor = (value: string): string => {
  const parsed = parseCssColorToRgba(value);
  return parsed === null ? value : rgbaToCss(parsed);
};

export const getThemePreset = (themeId: GraceThemeId): GraceThemePreset =>
  GRACE_BUILT_IN_THEMES.find((theme) => theme.id === themeId) ?? GRACE_BUILT_IN_THEMES[0]!;

export const getNativeThemeTokens = (
  themeId: GraceThemeId,
  appearance: GraceResolvedAppearance,
): GraceThemeTokens => {
  const preset = getThemePreset(themeId);
  const raw = appearance === "dark" ? preset.dark : preset.light;
  return {
    canvas: themeColorToNativeColor(raw.canvas),
    sidebar: themeColorToNativeColor(raw.sidebar),
    deck: themeColorToNativeColor(raw.deck),
    surface: themeColorToNativeColor(raw.surface),
    elevated: themeColorToNativeColor(raw.elevated),
    card: themeColorToNativeColor(raw.card),
    hover: themeColorToNativeColor(raw.hover),
    active: themeColorToNativeColor(raw.active),
    border: themeColorToNativeColor(raw.border),
    borderStrong: themeColorToNativeColor(raw.borderStrong),
    ink: themeColorToNativeColor(raw.ink),
    inkSecondary: themeColorToNativeColor(raw.inkSecondary),
    inkMuted: themeColorToNativeColor(raw.inkMuted),
    live: themeColorToNativeColor(raw.live),
    accent: themeColorToNativeColor(raw.accent),
    accentSoft: themeColorToNativeColor(raw.accentSoft),
    scrubberTrack: themeColorToNativeColor(raw.scrubberTrack),
    scrubberFill: themeColorToNativeColor(raw.scrubberFill),
  };
};

const mixHexColors = (aHex: string, bHex: string, weightA: number): string => {
  const a = parseCssColorToRgba(aHex);
  const b = parseCssColorToRgba(bHex);
  if (a === null || b === null) return aHex;
  const w = Math.min(1, Math.max(0, weightA));
  return rgbaToCss([
    clampByte(a[0] * w + b[0] * (1 - w)),
    clampByte(a[1] * w + b[1] * (1 - w)),
    clampByte(a[2] * w + b[2] * (1 - w)),
    1,
  ]);
};

const hexWithAlpha = (hex: string, alpha: number): string => {
  const parsed = parseCssColorToRgba(hex);
  if (parsed === null) return hex;
  return rgbaToCss([parsed[0], parsed[1], parsed[2], Math.min(1, Math.max(0, alpha))]);
};

export const buildSongTintedThemeTokens = (
  base: GraceThemeTokens,
  song: SongArtworkPalette,
  appearance: GraceResolvedAppearance,
): GraceThemeTokens => {
  if (appearance === "dark") {
    const canvas = mixHexColors(song.backdropBottomHex, "#07080a", 0.55);
    const surface = mixHexColors(song.surfaceHex, "#121316", 0.6);
    const elevated = mixHexColors(song.elevatedHex, "#181a1e", 0.65);
    const card = mixHexColors(song.groupedCardHex, "#15171b", 0.68);
    return {
      ...base,
      canvas,
      sidebar: surface,
      deck: mixHexColors(song.backdropBottomHex, "#0b0c0e", 0.62),
      surface,
      elevated,
      card,
      hover: hexWithAlpha(song.accentHex, 0.1),
      active: hexWithAlpha(song.accentHex, 0.18),
      border: hexWithAlpha(song.accentHex, 0.14),
      borderStrong: hexWithAlpha(song.accentHex, 0.24),
      accent: song.accentHex,
      accentSoft: hexWithAlpha(song.accentHex, 0.2),
      scrubberFill: song.accentHex,
    };
  }

  const canvas = mixHexColors(song.lightCanvasHex, "#fbfbfb", 0.58);
  const surface = mixHexColors(song.lightSurfaceHex, "#f2f3f5", 0.58);
  const elevated = mixHexColors(song.lightCanvasHex, "#ffffff", 0.35);
  return {
    ...base,
    canvas,
    sidebar: surface,
    deck: mixHexColors(song.lightCanvasHex, "#f8f8fa", 0.55),
    surface,
    elevated,
    card: elevated,
    hover: hexWithAlpha(song.lightAccentHex, 0.08),
    active: hexWithAlpha(song.lightAccentHex, 0.14),
    border: hexWithAlpha(song.lightAccentHex, 0.16),
    borderStrong: hexWithAlpha(song.lightAccentHex, 0.26),
    accent: song.lightAccentHex,
    accentSoft: hexWithAlpha(song.lightAccentHex, 0.14),
    scrubberFill: song.lightAccentHex,
  };
};

export const tokensToUniwindVariables = (
  tokens: GraceThemeTokens,
  groupedCardColor?: string,
): Record<string, string> => ({
  "--color-canvas": tokens.canvas,
  "--color-sidebar": tokens.sidebar,
  "--color-deck": tokens.deck,
  "--color-surface": tokens.surface,
  "--color-elevated": tokens.elevated,
  "--color-card": tokens.card,
  "--color-grouped-card": groupedCardColor ?? tokens.card,
  "--color-hover": tokens.hover,
  "--color-active": tokens.active,
  "--color-edge": tokens.border,
  "--color-edge-strong": tokens.borderStrong,
  "--color-ink": tokens.ink,
  "--color-ink-secondary": tokens.inkSecondary,
  "--color-ink-muted": tokens.inkMuted,
  "--color-live": tokens.live,
  "--color-accent": tokens.accent,
  "--color-accent-soft": tokens.accentSoft,
  "--color-scrubber-track": tokens.scrubberTrack,
  "--color-scrubber-fill": tokens.scrubberFill,
});

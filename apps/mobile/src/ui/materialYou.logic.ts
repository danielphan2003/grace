export interface MaterialYouPalette {
  readonly primary: string;
  readonly onPrimary: string;
  readonly primaryContainer: string;
  readonly onPrimaryContainer: string;
  readonly secondary: string;
  readonly onSecondary: string;
  readonly secondaryContainer: string;
  readonly onSecondaryContainer: string;
  readonly tertiary: string;
  readonly tertiaryContainer: string;
  readonly onTertiaryContainer: string;
  readonly surface: string;
  readonly onSurface: string;
  readonly onSurfaceVariant: string;
  readonly surfaceContainerLowest: string;
  readonly surfaceContainerLow: string;
  readonly surfaceContainer: string;
  readonly surfaceContainerHigh: string;
  readonly surfaceContainerHighest: string;
  readonly outline: string;
  readonly outlineVariant: string;
  readonly error: string;
  readonly errorContainer: string;
  readonly onErrorContainer: string;
}

export interface MaterialYouPalettes {
  readonly light: MaterialYouPalette;
  readonly dark: MaterialYouPalette;
}

export interface GraceTheme {
  readonly dark: boolean;
  readonly screen: string;
  readonly surfaceContainerLowest: string;
  readonly surfaceContainerLow: string;
  readonly surfaceContainer: string;
  readonly surfaceContainerHigh: string;
  readonly surfaceContainerHighest: string;
  readonly groupedCard: string;
  readonly primary: string;
  readonly onPrimary: string;
  readonly primaryContainer: string;
  readonly onPrimaryContainer: string;
  readonly secondary: string;
  readonly onSecondary: string;
  readonly secondaryContainer: string;
  readonly onSecondaryContainer: string;
  readonly tertiary: string;
  readonly tertiaryContainer: string;
  readonly onTertiaryContainer: string;
  readonly foreground: string;
  readonly muted: string;
  readonly tertiaryText: string;
  readonly outline: string;
  readonly outlineVariant: string;
  readonly separator: string;
  readonly subtle: string;
  readonly danger: string;
  readonly errorContainer: string;
  readonly onErrorContainer: string;
  readonly scrim: string;
}

/** Fallback Material 3 Expressive palettes when Android 12+ dynamic color is unavailable. */
export const FALLBACK_M3E_PALETTES: MaterialYouPalettes = {
  light: {
    primary: "#006A60",
    onPrimary: "#FFFFFF",
    primaryContainer: "#9EF2E4",
    onPrimaryContainer: "#00201C",
    secondary: "#4A635F",
    onSecondary: "#FFFFFF",
    secondaryContainer: "#CCE8E2",
    onSecondaryContainer: "#05201C",
    tertiary: "#456179",
    tertiaryContainer: "#CCE5FF",
    onTertiaryContainer: "#001E31",
    surface: "#F4FBF8",
    onSurface: "#161D1B",
    onSurfaceVariant: "#3F4946",
    surfaceContainerLowest: "#FFFFFF",
    surfaceContainerLow: "#EFF5F2",
    surfaceContainer: "#E9EFEC",
    surfaceContainerHigh: "#E3EAE7",
    surfaceContainerHighest: "#DDE4E1",
    outline: "#6F7976",
    outlineVariant: "#BEC9C5",
    error: "#BA1A1A",
    errorContainer: "#FFDAD6",
    onErrorContainer: "#410002",
  },
  dark: {
    primary: "#82D5C8",
    onPrimary: "#003731",
    primaryContainer: "#005048",
    onPrimaryContainer: "#9EF2E4",
    secondary: "#B1CCC6",
    onSecondary: "#1C3531",
    secondaryContainer: "#334B47",
    onSecondaryContainer: "#CCE8E2",
    tertiary: "#ADC9E6",
    tertiaryContainer: "#2D4961",
    onTertiaryContainer: "#CCE5FF",
    surface: "#0E1513",
    onSurface: "#DDE4E1",
    onSurfaceVariant: "#BEC9C5",
    surfaceContainerLowest: "#090F0E",
    surfaceContainerLow: "#161D1B",
    surfaceContainer: "#1A211F",
    surfaceContainerHigh: "#252B2A",
    surfaceContainerHighest: "#303634",
    outline: "#899390",
    outlineVariant: "#3F4946",
    error: "#FFB4AB",
    errorContainer: "#93000A",
    onErrorContainer: "#FFDAD6",
  },
};

const REQUIRED_KEYS: ReadonlyArray<keyof MaterialYouPalette> = [
  "primary",
  "onPrimary",
  "primaryContainer",
  "onPrimaryContainer",
  "secondary",
  "onSecondary",
  "secondaryContainer",
  "onSecondaryContainer",
  "tertiary",
  "tertiaryContainer",
  "onTertiaryContainer",
  "surface",
  "onSurface",
  "onSurfaceVariant",
  "surfaceContainerLowest",
  "surfaceContainerLow",
  "surfaceContainer",
  "surfaceContainerHigh",
  "surfaceContainerHighest",
  "outline",
  "outlineVariant",
  "error",
  "errorContainer",
  "onErrorContainer",
];

function isValidPalette(candidate: unknown): candidate is MaterialYouPalette {
  if (typeof candidate !== "object" || candidate === null) return false;
  const record = candidate as Record<string, unknown>;
  return REQUIRED_KEYS.every((key) => typeof record[key] === "string" && record[key].length > 0);
}

export function parseMaterialYouPalettes(raw: string): MaterialYouPalettes | null {
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as { readonly light?: unknown; readonly dark?: unknown };
    if (!isValidPalette(parsed.light) || !isValidPalette(parsed.dark)) {
      return null;
    }
    return { light: parsed.light, dark: parsed.dark };
  } catch {
    return null;
  }
}

export function colorWithAlpha(hex: string, alpha: number): string {
  const clean = hex.trim().replace(/^#/, "");
  const rgb = clean.length >= 6 ? clean.slice(0, 6) : "000000";
  const clamped = Math.max(0, Math.min(1, alpha));
  const a = Math.round(clamped * 255)
    .toString(16)
    .padStart(2, "0");
  return `#${rgb}${a}`;
}

export const DEFAULT_GRACE_HUE = 165;

const EDITION_HUES = [173, 232, 347, 222, 13, 6] as const;

/** Deterministic fallback hue matching GraceArtworkRenderer.kt sleeve editions. */
export function coverArtHue(album: string, artist = "", title = ""): number {
  const input = `${album}\u0000${artist}\u0000${album.length === 0 ? title : ""}`;
  let seed = 2166136261 | 0;
  for (let i = 0; i < input.length; i++) {
    seed = Math.imul(seed ^ input.charCodeAt(i), 16777619);
  }
  const index = ((seed ^ (seed >>> 3)) >>> 0) % EDITION_HUES.length;
  return EDITION_HUES[index] ?? DEFAULT_GRACE_HUE;
}

function toHexByte(v: number): string {
  return Math.round(Math.max(0, Math.min(255, v)))
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();
}

export function hslToHex(hue: number, saturation: number, lightness: number): string {
  const h = ((hue % 360) + 360) % 360;
  const s = Math.max(0, Math.min(1, saturation));
  const l = Math.max(0, Math.min(1, lightness));
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return `#${toHexByte((r + m) * 255)}${toHexByte((g + m) * 255)}${toHexByte((b + m) * 255)}`;
}

function parseRgb(hex: string): readonly [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  const rgb = clean.length >= 6 ? clean.slice(0, 6) : "000000";
  return [
    Number.parseInt(rgb.slice(0, 2), 16) || 0,
    Number.parseInt(rgb.slice(2, 4), 16) || 0,
    Number.parseInt(rgb.slice(4, 6), 16) || 0,
  ];
}

function linearChannel(byte: number): number {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseRgb(hex);
  return 0.2126 * linearChannel(r) + 0.7152 * linearChannel(g) + 0.0722 * linearChannel(b);
}

export function contrastRatio(hexA: string, hexB: string): number {
  const a = relativeLuminance(hexA);
  const b = relativeLuminance(hexB);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function lerpHex(fromHex: string, toHex: string, fraction: number): string {
  const t = Math.max(0, Math.min(1, fraction));
  const [r1, g1, b1] = parseRgb(fromHex);
  const [r2, g2, b2] = parseRgb(toHex);
  return `#${toHexByte(r1 + (r2 - r1) * t)}${toHexByte(g1 + (g2 - g1) * t)}${toHexByte(b1 + (b2 - b1) * t)}`;
}

/**
 * Artwork-driven Grace palette matching OG Theme.kt trackColors(dark, hue).
 * Produces rich velvet dark surfaces or soft paper light surfaces harmonized
 * with the active track's artwork hue while preserving M3E tonal hierarchy.
 */
export function buildArtworkPalette(dark: boolean, hue: number): MaterialYouPalette {
  const h = ((hue % 360) + 360) % 360;
  const tone = (s: number, l: number) => hslToHex(h, s, l);

  const base = dark ? tone(0.25, 0.084) : tone(0.19, 0.97);
  const quiet = dark ? tone(0.18, 0.78) : tone(0.14, 0.265);
  const ink = dark ? tone(0.32, 0.975) : tone(0.27, 0.089);
  const panel = dark ? tone(0.22, 0.14) : tone(0.2, 0.918);
  const accent = dark ? tone(0.63, 0.792) : tone(0.66, 0.22);
  const tint = tone(0.65, dark ? 0.76 : 0.735);

  // Equal HSL lightness can give very different contrast across artwork hues.
  // Check the final rounded, blended color that Android will actually draw.
  function contrastingTone(
    start: number,
    limit: number,
    minimum: number,
    colorAt: (lightness: number) => string,
  ) {
    let lightness = start;
    let color = colorAt(lightness);
    while (lightness !== limit && contrastRatio(color, base) < minimum) {
      lightness = dark ? Math.min(limit, lightness + 0.005) : Math.max(limit, lightness - 0.005);
      color = colorAt(lightness);
    }
    return { color, lightness };
  }

  const secondaryContainer = dark
    ? contrastingTone(0.24, 0.36, 2, (l) => lerpHex(tone(0.24, l), accent, 0.08)).color
    : contrastingTone(0.84, 0.76, 1.35, (l) => lerpHex(tone(0.26, l), tint, 0.1)).color;
  const high = dark
    ? contrastingTone(0.175, 0.24, 1.45, (l) => tone(0.22, l))
    : contrastingTone(0.892, 0.86, 1.15, (l) => tone(0.2, l));

  return {
    primary: accent,
    onPrimary: dark ? base : "#FFFFFF",
    primaryContainer: tint,
    onPrimaryContainer: tone(0.58, 0.095),
    secondary: accent,
    onSecondary: dark ? base : "#FFFFFF",
    secondaryContainer,
    onSecondaryContainer: ink,
    tertiary: accent,
    tertiaryContainer: secondaryContainer,
    onTertiaryContainer: ink,
    surface: base,
    onSurface: ink,
    onSurfaceVariant: quiet,
    surfaceContainerLowest: dark ? tone(0.25, 0.062) : "#FFFFFF",
    surfaceContainerLow: dark ? tone(0.23, 0.112) : tone(0.19, 0.946),
    surfaceContainer: panel,
    surfaceContainerHigh: high.color,
    surfaceContainerHighest: dark
      ? tone(0.21, high.lightness + 0.035)
      : tone(0.2, high.lightness - 0.032),
    outline: quiet,
    outlineVariant: dark ? tone(0.18, 0.26) : tone(0.16, 0.78),
    error: dark ? "#FFB4AB" : "#BA1A1A",
    errorContainer: dark ? "#93000A" : "#FFDAD6",
    onErrorContainer: dark ? "#FFDAD6" : "#410002",
  };
}

export function buildGraceTheme(palette: MaterialYouPalette, dark: boolean): GraceTheme {
  return {
    dark,
    screen: palette.surface,
    surfaceContainerLowest: palette.surfaceContainerLowest,
    surfaceContainerLow: palette.surfaceContainerLow,
    surfaceContainer: palette.surfaceContainer,
    surfaceContainerHigh: palette.surfaceContainerHigh,
    surfaceContainerHighest: palette.surfaceContainerHighest,
    groupedCard: palette.surfaceContainer,
    primary: palette.primary,
    onPrimary: palette.onPrimary,
    primaryContainer: palette.primaryContainer,
    onPrimaryContainer: palette.onPrimaryContainer,
    secondary: palette.secondary,
    onSecondary: palette.onSecondary,
    secondaryContainer: palette.secondaryContainer,
    onSecondaryContainer: palette.onSecondaryContainer,
    tertiary: palette.tertiary,
    tertiaryContainer: palette.tertiaryContainer,
    onTertiaryContainer: palette.onTertiaryContainer,
    foreground: palette.onSurface,
    muted: palette.onSurfaceVariant,
    tertiaryText: colorWithAlpha(palette.onSurfaceVariant, 0.62),
    outline: palette.outline,
    outlineVariant: palette.outlineVariant,
    separator: colorWithAlpha(palette.outlineVariant, dark ? 0.34 : 0.45),
    subtle: colorWithAlpha(palette.onSurface, dark ? 0.08 : 0.05),
    danger: palette.error,
    errorContainer: palette.errorContainer,
    onErrorContainer: palette.onErrorContainer,
    scrim: dark ? "#000000A6" : "#00000059",
  };
}

export function buildAndroidNavigationConfigJson(theme: GraceTheme): string {
  return JSON.stringify({
    dark: theme.dark,
    screenBg: theme.screen,
    headerBg: theme.surfaceContainerLow,
    headerFg: theme.foreground,
    headerMuted: theme.muted,
    subtleBg: theme.surfaceContainerHigh,
    borderColor: theme.outlineVariant,
    dockedContainer: theme.surfaceContainer,
    dockedIndicator: theme.secondaryContainer,
    dockedSelected: theme.onSecondaryContainer,
    dockedUnselected: theme.muted,
    actionBg: theme.primary,
    actionFg: theme.onPrimary,
    primary: theme.primary,
    onPrimary: theme.onPrimary,
    primaryContainer: theme.primaryContainer,
    onPrimaryContainer: theme.onPrimaryContainer,
    secondaryContainer: theme.secondaryContainer,
    onSecondaryContainer: theme.onSecondaryContainer,
    surface: theme.screen,
    surfaceContainerLow: theme.surfaceContainerLow,
    surfaceContainerHigh: theme.surfaceContainerHigh,
    onSurface: theme.foreground,
    onSurfaceVariant: theme.muted,
    outline: theme.outline,
    outlineVariant: theme.outlineVariant,
    error: theme.danger,
    hasConnections: true,
  });
}

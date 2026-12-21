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
    separator: colorWithAlpha(palette.outlineVariant, dark ? 0.3 : 0.42),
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
    headerBg: theme.screen,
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
    hasConnections: true,
  });
}

export type MobileAppearanceMode = "system" | "light" | "dark";

export interface MobileThemePalette {
  readonly isDark: boolean;
  readonly screen: string;
  readonly card: string;
  readonly groupedCard: string;
  readonly subtle: string;
  readonly rowActive: string;
  readonly foreground: string;
  readonly foregroundSecondary: string;
  readonly foregroundMuted: string;
  readonly border: string;
  readonly separator: string;
  readonly primary: string;
  readonly primaryForeground: string;
  readonly primarySoft: string;
  readonly prominentAction: string;
  readonly prominentActionForeground: string;
  readonly danger: string;
  readonly success: string;
  readonly miniPlayerBg: string;
  readonly miniPlayerFill: string;
  readonly sheetBackdrop: string;
}

// Reuses T3 Code's exact mobile light & dark theme tokens.
export const T3_LIGHT_PALETTE: MobileThemePalette = {
  isDark: false,
  screen: "#fcfcfc",
  card: "#ffffff",
  groupedCard: "#f4f4f5",
  subtle: "#fafafa",
  rowActive: "#f4f4f5",
  foreground: "#27272a",
  foregroundSecondary: "#52525b",
  foregroundMuted: "#6f6f79",
  border: "#e4e4e7",
  separator: "rgba(228, 228, 231, 0.7)",
  primary: "#1b4ed8",
  primaryForeground: "#ffffff",
  primarySoft: "rgba(27, 78, 216, 0.1)",
  prominentAction: "#27272a",
  prominentActionForeground: "#fcfcfc",
  danger: "#dc2626",
  success: "#16a34a",
  miniPlayerBg: "#ffffff",
  miniPlayerFill: "rgba(27, 78, 216, 0.1)",
  sheetBackdrop: "rgba(0, 0, 0, 0.36)",
};

export const T3_DARK_PALETTE: MobileThemePalette = {
  isDark: true,
  screen: "#0a0a0a",
  card: "#111111",
  groupedCard: "#1a1b1b",
  subtle: "#111111",
  rowActive: "#16181c",
  foreground: "#f5f5f5",
  foregroundSecondary: "#a1a1aa",
  foregroundMuted: "#838383",
  border: "#1f1f22",
  separator: "rgba(39, 39, 42, 0.65)",
  primary: "#346bf1",
  primaryForeground: "#ffffff",
  primarySoft: "rgba(52, 107, 241, 0.16)",
  prominentAction: "#f5f5f5",
  prominentActionForeground: "#0a0a0a",
  danger: "#f87171",
  success: "#4ade80",
  miniPlayerBg: "#121316",
  miniPlayerFill: "rgba(52, 107, 241, 0.18)",
  sheetBackdrop: "rgba(0, 0, 0, 0.72)",
};

// Atmospheric dark stage kept consistently dark in Now Playing regardless of browse theme.
export const NOW_PLAYING_STAGE = {
  bg: "#090b10",
  surface: "#121622",
  surfaceStrong: "#1a2030",
  border: "rgba(255, 255, 255, 0.1)",
  ink: "#f5f7fb",
  inkSecondary: "#b0b8c8",
  inkMuted: "#798399",
  accent: "#7ea8ff",
  accentSoft: "rgba(126, 168, 255, 0.18)",
  duetSecondary: "#fbbf24",
  playButtonBg: "#f5f7fb",
  playButtonFg: "#090b10",
} as const;

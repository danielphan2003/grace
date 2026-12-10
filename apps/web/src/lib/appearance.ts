export type AppearanceMode = "system" | "light" | "dark";
type ResolvedAppearance = "light" | "dark";
type GraceThemeId = "t3-code" | "t3-chat" | "grove" | "ocean" | "ember" | "iris";

interface AppearancePreferences {
  readonly mode: AppearanceMode;
  readonly themeId: GraceThemeId;
  readonly sansFont: string;
  readonly interfaceFontSize: number;
  readonly fontSmoothing: boolean;
  readonly contrastBoost: number;
}

interface ThemeVariantTokens {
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
  readonly accent: string;
  readonly accentSoft: string;
  readonly scrubberTrack: string;
  readonly scrubberFill: string;
}

interface BuiltInThemePreset {
  readonly id: GraceThemeId;
  readonly label: string;
  readonly light: ThemeVariantTokens;
  readonly dark: ThemeVariantTokens;
}

const DEFAULT_SANS_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif';

const DEFAULT_APPEARANCE: AppearancePreferences = {
  mode: "system",
  themeId: "t3-code",
  sansFont: "",
  interfaceFontSize: 16,
  fontSmoothing: true,
  contrastBoost: 0,
};

/** Exact built-in OKLCH / neutral palettes reused from T3 Code (packages/shared/src/themePalettes.ts + index.css). */
export const BUILT_IN_THEMES: ReadonlyArray<BuiltInThemePreset> = [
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
      accent: "oklch(0.762 0.124 52.08)",
      accentSoft: "color-mix(in oklch, oklch(0.762 0.124 52.08) 22%, transparent)",
      scrubberTrack: "rgb(255 255 255 / 16%)",
      scrubberFill: "#ffffff",
    },
  },
];

const STORAGE_KEY = "grace:appearance:v1";
const listeners = new Set<() => void>();

const isValidMode = (value: unknown): value is AppearanceMode =>
  value === "system" || value === "light" || value === "dark";

const isValidThemeId = (value: unknown): value is GraceThemeId =>
  BUILT_IN_THEMES.some((theme) => theme.id === value);

const clampFontSize = (size: number): number => Math.min(18, Math.max(13, Math.round(size)));
const clampContrast = (boost: number): number => Math.min(100, Math.max(0, Math.round(boost)));

const loadStoredPreferences = (): AppearancePreferences => {
  if (typeof window === "undefined") return DEFAULT_APPEARANCE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return DEFAULT_APPEARANCE;
    const parsed = JSON.parse(raw) as Partial<AppearancePreferences>;
    return {
      mode: isValidMode(parsed.mode) ? parsed.mode : DEFAULT_APPEARANCE.mode,
      themeId: isValidThemeId(parsed.themeId) ? parsed.themeId : DEFAULT_APPEARANCE.themeId,
      sansFont: typeof parsed.sansFont === "string" ? parsed.sansFont : DEFAULT_APPEARANCE.sansFont,
      interfaceFontSize:
        typeof parsed.interfaceFontSize === "number" && Number.isFinite(parsed.interfaceFontSize)
          ? clampFontSize(parsed.interfaceFontSize)
          : DEFAULT_APPEARANCE.interfaceFontSize,
      fontSmoothing:
        typeof parsed.fontSmoothing === "boolean"
          ? parsed.fontSmoothing
          : DEFAULT_APPEARANCE.fontSmoothing,
      contrastBoost:
        typeof parsed.contrastBoost === "number" && Number.isFinite(parsed.contrastBoost)
          ? clampContrast(parsed.contrastBoost)
          : DEFAULT_APPEARANCE.contrastBoost,
    };
  } catch {
    return DEFAULT_APPEARANCE;
  }
};

let currentPreferences: AppearancePreferences = loadStoredPreferences();
let mediaListenerAttached = false;

const quoteFontFamily = (name: string): string => {
  const bare = name.trim();
  if (bare.length === 0) return "";
  if (/^(['"]).*\1$/u.test(bare)) return bare;
  if (/^[a-zA-Z][a-zA-Z0-9-]*$/u.test(bare)) return bare;
  return `"${bare.replaceAll('"', "")}"`;
};

const resolveFontStack = (custom: string): string | null => {
  const list = custom
    .split(",")
    .map(quoteFontFamily)
    .filter((entry) => entry.length > 0);
  return list.length > 0 ? `${list.join(", ")}, ${DEFAULT_SANS_FONT_STACK}` : null;
};

export const resolveAppearance = (mode: AppearanceMode): ResolvedAppearance => {
  if (mode === "light" || mode === "dark") return mode;
  if (typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
};

const applyAppearanceToDocument = (prefs: AppearancePreferences): void => {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const resolved = resolveAppearance(prefs.mode);
  root.classList.toggle("dark", resolved === "dark");
  root.style.colorScheme = resolved;

  const preset = BUILT_IN_THEMES.find((item) => item.id === prefs.themeId) ?? BUILT_IN_THEMES[0];
  if (preset !== undefined) {
    const tokens = resolved === "dark" ? preset.dark : preset.light;
    const contrastTarget = resolved === "dark" ? "#ffffff" : "#000000";
    const textBoost = Math.round(prefs.contrastBoost * 0.25);
    const borderBoost = Math.round(prefs.contrastBoost * 0.2);

    root.style.setProperty("--grace-canvas", tokens.canvas);
    root.style.setProperty("--grace-sidebar", tokens.sidebar);
    root.style.setProperty("--grace-deck", tokens.deck);
    root.style.setProperty("--grace-surface", tokens.surface);
    root.style.setProperty("--grace-elevated", tokens.elevated);
    root.style.setProperty("--grace-card", tokens.card);
    root.style.setProperty("--grace-hover", tokens.hover);
    root.style.setProperty("--grace-active", tokens.active);
    root.style.setProperty(
      "--grace-border",
      borderBoost > 0
        ? `color-mix(in srgb, ${tokens.border} ${100 - borderBoost}%, ${contrastTarget})`
        : tokens.border,
    );
    root.style.setProperty("--grace-border-strong", tokens.borderStrong);
    root.style.setProperty("--grace-ink", tokens.ink);
    root.style.setProperty(
      "--grace-ink-secondary",
      textBoost > 0
        ? `color-mix(in srgb, ${tokens.inkSecondary} ${100 - textBoost}%, ${contrastTarget})`
        : tokens.inkSecondary,
    );
    root.style.setProperty(
      "--grace-ink-muted",
      textBoost > 0
        ? `color-mix(in srgb, ${tokens.inkMuted} ${100 - textBoost}%, ${contrastTarget})`
        : tokens.inkMuted,
    );
    root.style.setProperty("--grace-theme-accent", tokens.accent);
    root.style.setProperty("--grace-theme-accent-soft", tokens.accentSoft);
    root.style.setProperty("--grace-scrubber-track", tokens.scrubberTrack);
    root.style.setProperty("--grace-scrubber-fill", tokens.scrubberFill);
  }

  const stack = resolveFontStack(prefs.sansFont);
  if (stack === null) root.style.removeProperty("--font-sans");
  else root.style.setProperty("--font-sans", stack);

  root.style.fontSize = `${clampFontSize(prefs.interfaceFontSize)}px`;
  root.dataset.fontSmoothing = prefs.fontSmoothing ? "on" : "off";
};

const emit = () => {
  for (const listener of listeners) listener();
};

export const initAppearance = (): void => {
  applyAppearanceToDocument(currentPreferences);
  if (typeof window !== "undefined" && !mediaListenerAttached) {
    mediaListenerAttached = true;
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if (currentPreferences.mode === "system") {
        applyAppearanceToDocument(currentPreferences);
        emit();
      }
    });
  }
};

export const appearanceStore = {
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot: (): AppearancePreferences => currentPreferences,
  update: (patch: Partial<AppearancePreferences>): void => {
    currentPreferences = {
      ...currentPreferences,
      ...patch,
      interfaceFontSize:
        patch.interfaceFontSize !== undefined
          ? clampFontSize(patch.interfaceFontSize)
          : currentPreferences.interfaceFontSize,
      contrastBoost:
        patch.contrastBoost !== undefined
          ? clampContrast(patch.contrastBoost)
          : currentPreferences.contrastBoost,
    };
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(currentPreferences));
      } catch {
        // Ignore storage quota errors in restricted browsing contexts.
      }
    }
    applyAppearanceToDocument(currentPreferences);
    emit();
  },
  reset: (): void => {
    appearanceStore.update(DEFAULT_APPEARANCE);
  },
};

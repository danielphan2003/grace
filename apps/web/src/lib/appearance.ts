import {
  DEFAULT_GRACE_THEME_ID,
  GRACE_BUILT_IN_THEMES,
  isGraceAppearanceMode,
  isGraceThemeId,
  type GraceAppearanceMode,
  type GraceResolvedAppearance,
  type GraceThemeId,
} from "@grace/client-runtime";

export type AppearanceMode = GraceAppearanceMode;
type ResolvedAppearance = GraceResolvedAppearance;

interface AppearancePreferences {
  readonly mode: AppearanceMode;
  readonly themeId: GraceThemeId;
  readonly sansFont: string;
  readonly interfaceFontSize: number;
  readonly fontSmoothing: boolean;
  readonly contrastBoost: number;
}

const DEFAULT_SANS_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif';

const DEFAULT_APPEARANCE: AppearancePreferences = {
  mode: "system",
  themeId: DEFAULT_GRACE_THEME_ID,
  sansFont: "",
  interfaceFontSize: 16,
  fontSmoothing: true,
  contrastBoost: 0,
};

export const BUILT_IN_THEMES = GRACE_BUILT_IN_THEMES;

const STORAGE_KEY = "grace:appearance:v1";
const listeners = new Set<() => void>();

const clampFontSize = (size: number): number => Math.min(18, Math.max(13, Math.round(size)));
const clampContrast = (boost: number): number => Math.min(100, Math.max(0, Math.round(boost)));

const loadStoredPreferences = (): AppearancePreferences => {
  if (typeof window === "undefined") return DEFAULT_APPEARANCE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return DEFAULT_APPEARANCE;
    const parsed = JSON.parse(raw) as Partial<AppearancePreferences>;
    return {
      mode: isGraceAppearanceMode(parsed.mode) ? parsed.mode : DEFAULT_APPEARANCE.mode,
      themeId: isGraceThemeId(parsed.themeId) ? parsed.themeId : DEFAULT_APPEARANCE.themeId,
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

    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", tokens.canvas);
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

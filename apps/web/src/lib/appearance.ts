export const GRACE_APPEARANCE_MODES = ["system", "light", "dark"] as const;
export type GraceAppearanceMode = (typeof GRACE_APPEARANCE_MODES)[number];

export const DEFAULT_THEME_HUE = 165;

const isGraceAppearanceMode = (value: unknown): value is GraceAppearanceMode =>
  typeof value === "string" && GRACE_APPEARANCE_MODES.some((mode) => mode === value);

function hslToHex(hue: number, saturationPct: number, lightnessPct: number): string {
  const h = (((hue % 360) + 360) % 360) / 60;
  const s = saturationPct / 100;
  const l = lightnessPct / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 1) {
    r = c;
    g = x;
  } else if (h < 2) {
    r = x;
    g = c;
  } else if (h < 3) {
    g = c;
    b = x;
  } else if (h < 4) {
    g = x;
    b = c;
  } else if (h < 5) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  const channel = (value: number) =>
    Math.round(Math.max(0, Math.min(255, (value + m) * 255)))
      .toString(16)
      .padStart(2, "0");
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}

// Matches `.shell`'s `--base` surface (`hsl(var(--hue) 26% 9%)` dark / `hsl(var(--hue) 21% 97%)` light)
// so browser chrome, PWA status bars, and Android gesture navigation bars blend into the canvas.
export function surfaceHexForHue(hue: number, dark: boolean): string {
  const safeHue = Number.isFinite(hue) ? hue : DEFAULT_THEME_HUE;
  return dark ? hslToHex(safeHue, 26, 9) : hslToHex(safeHue, 21, 97);
}

const key = "grace:appearance:v1";
const system = window.matchMedia("(prefers-color-scheme: dark)");
let currentHue = DEFAULT_THEME_HUE;

function syncBrowserChrome(mode: GraceAppearanceMode, hue: number) {
  const dark = mode === "dark" || (mode === "system" && system.matches);
  const color = surfaceHexForHue(hue, dark);
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.classList.toggle("light", mode === "light");
  if ("style" in root && root.style && typeof root.style.setProperty === "function") {
    root.style.setProperty("background-color", color);
  }
  if (
    "body" in document &&
    document.body &&
    "style" in document.body &&
    typeof document.body.style?.setProperty === "function"
  ) {
    document.body.style.setProperty("background-color", color);
  }
  const metas =
    typeof document.querySelectorAll === "function"
      ? document.querySelectorAll('meta[name="theme-color"]')
      : null;
  if (metas && metas.length > 0) {
    metas.forEach((meta) => {
      if (typeof meta.removeAttribute === "function") meta.removeAttribute("media");
      meta.setAttribute("content", color);
    });
  } else {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      if (typeof meta.removeAttribute === "function") meta.removeAttribute("media");
      meta.setAttribute("content", color);
    }
  }
}

function apply(mode: GraceAppearanceMode) {
  syncBrowserChrome(mode, currentHue);
}
export function initialMode() {
  try {
    const mode: unknown = JSON.parse(localStorage.getItem(key) ?? "{}").mode;
    if (isGraceAppearanceMode(mode)) return mode;
  } catch {
    // Storage can be disabled.
  }
  return "system";
}
let current = initialMode();
export function setThemeHue(hue: number) {
  const nextHue = Number.isFinite(hue) ? hue : DEFAULT_THEME_HUE;
  if (nextHue === currentHue) return;
  currentHue = nextHue;
  apply(current);
}
export function setAppearance(mode: GraceAppearanceMode) {
  current = mode;
  apply(mode);
  try {
    localStorage.setItem(key, JSON.stringify({ mode }));
  } catch {
    // Keep the selection for this session.
  }
}
export function initAppearance() {
  apply(current);
  system.addEventListener("change", () => apply(current));
}

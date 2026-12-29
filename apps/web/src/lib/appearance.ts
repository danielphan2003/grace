export const GRACE_APPEARANCE_MODES = ["system", "light", "dark"] as const;
export type GraceAppearanceMode = (typeof GRACE_APPEARANCE_MODES)[number];

export const DEFAULT_THEME_HUE = 165;

const isGraceAppearanceMode = (value: unknown): value is GraceAppearanceMode =>
  typeof value === "string" && GRACE_APPEARANCE_MODES.some((mode) => mode === value);

export type Rgba = readonly [number, number, number, number];

function hslToRgb(
  hue: number,
  saturationPct: number,
  lightnessPct: number,
): [number, number, number] {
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
  const channel = (value: number) => Math.round(Math.max(0, Math.min(255, (value + m) * 255)));
  return [channel(r), channel(g), channel(b)];
}

export function rgbToHex(r: number, g: number, b: number): string {
  const hex = (value: number) =>
    Math.round(Math.max(0, Math.min(255, value)))
      .toString(16)
      .padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

// Parse computed CSS rgb()/rgba()/color(srgb ...)/#hex colors without any third-party dependency.
export function parseCssColor(value: string | null | undefined): Rgba | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed === "transparent" || trimmed === "none") return null;
  if (trimmed.startsWith("#")) {
    const raw = trimmed.slice(1);
    if (raw.length === 3 || raw.length === 4) {
      const r = Number.parseInt(raw[0]! + raw[0]!, 16);
      const g = Number.parseInt(raw[1]! + raw[1]!, 16);
      const b = Number.parseInt(raw[2]! + raw[2]!, 16);
      const a = raw.length === 4 ? Number.parseInt(raw[3]! + raw[3]!, 16) / 255 : 1;
      return Number.isNaN(r + g + b + a) ? null : [r, g, b, a];
    }
    if (raw.length === 6 || raw.length === 8) {
      const r = Number.parseInt(raw.slice(0, 2), 16);
      const g = Number.parseInt(raw.slice(2, 4), 16);
      const b = Number.parseInt(raw.slice(4, 6), 16);
      const a = raw.length === 8 ? Number.parseInt(raw.slice(6, 8), 16) / 255 : 1;
      return Number.isNaN(r + g + b + a) ? null : [r, g, b, a];
    }
    return null;
  }
  const srgbMatch = trimmed.match(/^color\(\s*srgb\s+([^)]+)\)$/u);
  if (srgbMatch) {
    const parts = srgbMatch[1]!
      .split(/[\s/]+/u)
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length < 3) return null;
    const channel = (raw: string) =>
      raw.endsWith("%") ? (Number.parseFloat(raw) / 100) * 255 : Number.parseFloat(raw) * 255;
    const r = channel(parts[0]!);
    const g = channel(parts[1]!);
    const b = channel(parts[2]!);
    const rawAlpha = parts[3];
    const a =
      rawAlpha === undefined
        ? 1
        : rawAlpha.endsWith("%")
          ? Number.parseFloat(rawAlpha) / 100
          : Number.parseFloat(rawAlpha);
    if (![r, g, b, a].every(Number.isFinite)) return null;
    return [
      Math.max(0, Math.min(255, r)),
      Math.max(0, Math.min(255, g)),
      Math.max(0, Math.min(255, b)),
      Math.max(0, Math.min(1, a)),
    ];
  }
  const rgbMatch = trimmed.match(/^rgba?\(([^)]+)\)$/u);
  if (!rgbMatch) return null;
  const parts = rgbMatch[1]!
    .split(/[\s,/]+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 3) return null;
  const r = Number.parseFloat(parts[0]!);
  const g = Number.parseFloat(parts[1]!);
  const b = Number.parseFloat(parts[2]!);
  const rawAlpha = parts[3];
  const a =
    rawAlpha === undefined
      ? 1
      : rawAlpha.endsWith("%")
        ? Number.parseFloat(rawAlpha) / 100
        : Number.parseFloat(rawAlpha);
  if (![r, g, b, a].every(Number.isFinite)) return null;
  return [r, g, b, Math.max(0, Math.min(1, a))];
}

// Extract the leading visible stop of a linear-gradient() / radial-gradient() computed string.
export function parseFirstGradientColor(backgroundImage: string | null | undefined): Rgba | null {
  if (!backgroundImage || backgroundImage === "none") return null;
  const match = backgroundImage.match(/(?:linear|radial)-gradient\((.*)\)/iu);
  if (!match) return null;
  const inner = match[1]!;
  const colorMatch = inner.match(/color\(\s*srgb\s+[^)]+\)|rgba?\([^)]+\)|#[0-9a-f]{3,8}/iu);
  if (!colorMatch) return null;
  return parseCssColor(colorMatch[0]);
}

// Porter-Duff "source over destination" composite in sRGB.
export function compositeRgba(top: Rgba, bottom: Rgba): Rgba {
  const ta = Math.max(0, Math.min(1, top[3]));
  const ba = Math.max(0, Math.min(1, bottom[3]));
  const outA = ta + ba * (1 - ta);
  if (outA <= 0) return [0, 0, 0, 0];
  return [
    (top[0] * ta + bottom[0] * ba * (1 - ta)) / outA,
    (top[1] * ta + bottom[1] * ba * (1 - ta)) / outA,
    (top[2] * ta + bottom[2] * ba * (1 - ta)) / outA,
    outA,
  ];
}

// Matches `.shell`'s `--base` surface (`hsl(var(--hue) 26% 9%)` dark / `hsl(var(--hue) 21% 97%)` light)
// so browser chrome, PWA status bars, and Android gesture navigation bars blend into the canvas.
export function surfaceHexForHue(hue: number, dark: boolean): string {
  const safeHue = Number.isFinite(hue) ? hue : DEFAULT_THEME_HUE;
  const [r, g, b] = dark ? hslToRgb(safeHue, 26, 9) : hslToRgb(safeHue, 21, 97);
  return rgbToHex(r, g, b);
}

// Matches `.shell`'s `--mist` surface (`color-mix(in srgb, var(--tint) 12%, var(--base))`)
// used at the top edge of Now Playing `.haze` so the Android status bar has no seam.
export function sheetTopHexForHue(hue: number, dark: boolean): string {
  const safeHue = Number.isFinite(hue) ? hue : DEFAULT_THEME_HUE;
  const base = dark ? hslToRgb(safeHue, 26, 9) : hslToRgb(safeHue, 21, 97);
  const tint = dark ? hslToRgb(safeHue, 69, 79) : hslToRgb(safeHue, 66, 76);
  return rgbToHex(
    tint[0] * 0.12 + base[0] * 0.88,
    tint[1] * 0.12 + base[1] * 0.88,
    tint[2] * 0.12 + base[2] * 0.88,
  );
}

const key = "grace:appearance:v1";
const system = window.matchMedia("(prefers-color-scheme: dark)");
let currentHue = DEFAULT_THEME_HUE;
let currentSheetOpen = false;
let lastAppliedColor = "";

function writeThemeColorMeta(color: string) {
  const root = document.documentElement;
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
  lastAppliedColor = color;
}

function fallbackHex(mode: GraceAppearanceMode, hue: number, sheetOpen: boolean): string {
  const dark = mode === "dark" || (mode === "system" && system.matches);
  return sheetOpen ? sheetTopHexForHue(hue, dark) : surfaceHexForHue(hue, dark);
}

function syncBrowserChrome(mode: GraceAppearanceMode, hue: number, sheetOpen: boolean) {
  const dark = mode === "dark" || (mode === "system" && system.matches);
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  root.classList.toggle("light", mode === "light");
  writeThemeColorMeta(fallbackHex(mode, hue, sheetOpen));
}

function isIgnorableTopElement(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  return (
    tag === "svg" ||
    tag === "path" ||
    tag === "circle" ||
    tag === "line" ||
    tag === "span" ||
    tag === "small" ||
    tag === "strong" ||
    tag === "time" ||
    tag === "img"
  );
}

function samplePointColor(x: number, y: number, fallback: Rgba): Rgba {
  if (typeof document.elementsFromPoint !== "function" || typeof getComputedStyle !== "function") {
    return fallback;
  }
  const stack = document.elementsFromPoint(x, y);
  // Explicit opt-in attribute wins (standard IntersectionObserver / data-theme-color pattern).
  for (const el of stack) {
    if (el instanceof HTMLElement && el.dataset.statusBarColor) {
      const explicit = parseCssColor(el.dataset.statusBarColor);
      if (explicit && explicit[3] > 0.05) return compositeRgba(explicit, fallback);
    }
  }
  // Walk bottom-to-top, compositing background-color and gradient layers (including ::after for .haze).
  let acc: Rgba = fallback;
  for (let i = stack.length - 1; i >= 0; i--) {
    const el = stack[i]!;
    if (isIgnorableTopElement(el)) continue;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") continue;
    const opacity = Number.parseFloat(style.opacity || "1");
    if (!Number.isFinite(opacity) || opacity <= 0.01) continue;
    const bg = parseCssColor(style.backgroundColor);
    if (bg && bg[3] > 0.01) {
      acc = compositeRgba([bg[0], bg[1], bg[2], bg[3] * opacity], acc);
    }
    const grad = parseFirstGradientColor(style.backgroundImage);
    if (grad && grad[3] > 0.01) {
      acc = compositeRgba([grad[0], grad[1], grad[2], grad[3] * opacity], acc);
    }
    // Check ::after pseudo-element for .haze atmospheric top wash.
    if (el instanceof HTMLElement && el.classList.contains("haze")) {
      const after = getComputedStyle(el, "::after");
      const afterGrad = parseFirstGradientColor(after.backgroundImage);
      const afterOpacity = Number.parseFloat(after.opacity || "1");
      if (afterGrad && afterGrad[3] > 0.01 && Number.isFinite(afterOpacity)) {
        acc = compositeRgba(
          [afterGrad[0], afterGrad[1], afterGrad[2], afterGrad[3] * opacity * afterOpacity],
          acc,
        );
      }
    }
  }
  return acc;
}

/**
 * Zero-dependency viewport-top color sampler:
 * Reads rendered layers along the top 4px strip (including gradients, sheet overlays,
 * `.haze::after`, and modal scrims) and averages five horizontal sample points into one hex.
 */
export function sampleViewportTopColor(mode: GraceAppearanceMode = current): string {
  const baseHex = fallbackHex(mode, currentHue, currentSheetOpen);
  const parsedBase = parseCssColor(baseHex) ?? [17, 29, 26, 1];
  if (typeof window === "undefined" || typeof document.elementsFromPoint !== "function") {
    return baseHex;
  }
  const width = window.innerWidth || 0;
  if (width <= 0) return baseHex;
  const fractions = [0.12, 0.31, 0.5, 0.69, 0.88];
  const y = 4;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  for (const f of fractions) {
    const [r, g, b] = samplePointColor(Math.round(width * f), y, parsedBase);
    rSum += r;
    gSum += g;
    bSum += b;
  }
  return rgbToHex(rSum / fractions.length, gSum / fractions.length, bSum / fractions.length);
}

let scheduledFrame: number | null = null;
function scheduleStatusBarSample() {
  if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") return;
  if (scheduledFrame !== null) return;
  scheduledFrame = window.requestAnimationFrame(() => {
    scheduledFrame = null;
    const sampled = sampleViewportTopColor(current);
    if (sampled !== lastAppliedColor) {
      writeThemeColorMeta(sampled);
    }
  });
}

export function startStatusBarSampler(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const trigger = () => scheduleStatusBarSample();
  window.addEventListener("scroll", trigger, { capture: true, passive: true });
  window.addEventListener("resize", trigger, { passive: true });
  document.addEventListener("transitionend", trigger, true);
  document.addEventListener("animationend", trigger, true);
  const observer = typeof MutationObserver !== "undefined" ? new MutationObserver(trigger) : null;
  if (observer && document.body) {
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class", "style", "data-status-bar-color", "open"],
    });
  }
  trigger();
  return () => {
    window.removeEventListener("scroll", trigger, true);
    window.removeEventListener("resize", trigger);
    document.removeEventListener("transitionend", trigger, true);
    document.removeEventListener("animationend", trigger, true);
    observer?.disconnect();
    if (scheduledFrame !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(scheduledFrame);
      scheduledFrame = null;
    }
  };
}

function apply(mode: GraceAppearanceMode) {
  syncBrowserChrome(mode, currentHue, currentSheetOpen);
  scheduleStatusBarSample();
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
export function setThemeSheetOpen(open: boolean) {
  if (open === currentSheetOpen) return;
  currentSheetOpen = open;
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

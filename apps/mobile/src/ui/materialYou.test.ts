import { describe, expect, it } from "vite-plus/test";
import {
  buildAndroidNavigationConfigJson,
  buildArtworkPalette,
  buildGraceTheme,
  colorWithAlpha,
  contrastRatio,
  coverArtHue,
  FALLBACK_M3E_PALETTES,
  hslToHex,
  lerpHex,
  parseMaterialYouPalettes,
} from "./materialYou.logic.ts";

describe("materialYou", () => {
  it("parses valid light and dark system palettes", () => {
    const raw = JSON.stringify(FALLBACK_M3E_PALETTES);
    const parsed = parseMaterialYouPalettes(raw);
    expect(parsed).toEqual(FALLBACK_M3E_PALETTES);
  });

  it("rejects empty, malformed, or incomplete JSON", () => {
    expect(parseMaterialYouPalettes("")).toBeNull();
    expect(parseMaterialYouPalettes("not-json")).toBeNull();
    expect(parseMaterialYouPalettes(JSON.stringify({ light: { primary: "#fff" } }))).toBeNull();
  });

  it("applies clamped alpha channel to hex colors", () => {
    expect(colorWithAlpha("#112233", 0.5)).toBe("#11223380");
    expect(colorWithAlpha("#112233", 0)).toBe("#11223300");
    expect(colorWithAlpha("#112233", 2)).toBe("#112233ff");
  });

  it("builds artwork-driven palettes with warm dark and light surface steps", () => {
    expect(hslToHex(0, 1, 0.5)).toBe("#FF0000");
    expect(lerpHex("#000000", "#FFFFFF", 0.5)).toBe("#808080");
    const darkPalette = buildArtworkPalette(true, 347);
    const lightPalette = buildArtworkPalette(false, 347);
    expect(darkPalette.surface).toMatch(/^#[0-9A-F]{6}$/);
    expect(darkPalette.primary).toMatch(/^#[0-9A-F]{6}$/);
    expect(lightPalette.onPrimary).toBe("#FFFFFF");
    expect(darkPalette.surface).not.toBe(lightPalette.surface);
    expect(coverArtHue("Hot Baby", "BESTie", "Love Options")).toBeGreaterThanOrEqual(0);
  });

  it("computes WCAG contrast from linearized sRGB channels", () => {
    expect(contrastRatio("#000000", "#FFFFFF")).toBe(21);
    expect(contrastRatio("#FFFFFF", "#777777")).toBeCloseTo(4.478, 3);
    expect(contrastRatio("#FF0000", "#FF0000")).toBe(1);
  });

  const hues = Array.from({ length: 24 }, (_, index) => index * 15);
  for (const dark of [true, false]) {
    it.each(hues)(`keeps ${dark ? "dark" : "light"} artwork controls distinct at %i°`, (hue) => {
      const palette = buildArtworkPalette(dark, hue);
      const { primary, onPrimary, secondaryContainer, onSecondaryContainer, surface } = palette;
      expect(contrastRatio(primary, surface)).toBeGreaterThanOrEqual(5);
      expect(contrastRatio(onPrimary, primary)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(secondaryContainer, surface)).toBeGreaterThanOrEqual(dark ? 2 : 1.35);
      expect(contrastRatio(onSecondaryContainer, secondaryContainer)).toBeGreaterThanOrEqual(
        dark ? 6.5 : 7,
      );
      const highContrast = contrastRatio(palette.surfaceContainerHigh, surface);
      expect(highContrast).toBeGreaterThanOrEqual(dark ? 1.45 : 1.15);
      expect(contrastRatio(palette.surfaceContainerHighest, surface)).toBeGreaterThan(highContrast);
    });
  }

  it("builds theme tokens and Android navigation chrome config JSON", () => {
    const theme = buildGraceTheme(FALLBACK_M3E_PALETTES.dark, true);
    expect(theme.dark).toBe(true);
    expect(theme.screen).toBe(FALLBACK_M3E_PALETTES.dark.surface);
    const chrome = JSON.parse(buildAndroidNavigationConfigJson(theme)) as Record<string, unknown>;
    expect(chrome.dark).toBe(true);
    expect(chrome.screenBg).toBe(theme.screen);
    expect(chrome.actionBg).toBe(theme.primary);
    expect(chrome.primary).toBe(theme.primary);
    expect(chrome.secondaryContainer).toBe(theme.secondaryContainer);
  });
});

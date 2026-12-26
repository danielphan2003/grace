import { describe, expect, it } from "vite-plus/test";
import {
  buildAndroidNavigationConfigJson,
  buildArtworkPalette,
  buildGraceTheme,
  colorWithAlpha,
  contrastRatio,
  DEFAULT_GRACE_HUE,
  hslToHex,
  isNeutralArtworkHue,
  lerpHex,
  NEUTRAL_ARTWORK_HUE,
} from "./materialYou.logic.ts";

describe("materialYou", () => {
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

  it("builds pure neutral monochrome palettes for achromatic artwork", () => {
    expect(isNeutralArtworkHue(NEUTRAL_ARTWORK_HUE)).toBe(true);
    expect(isNeutralArtworkHue(-1)).toBe(false);
    expect(isNeutralArtworkHue(0)).toBe(false);
    expect(isNeutralArtworkHue(DEFAULT_GRACE_HUE)).toBe(false);

    const expectGrayscale = (hex: string) => {
      expect(hex).toMatch(/^#[0-9A-F]{6}$/);
      expect(hex.slice(1, 3)).toBe(hex.slice(3, 5));
      expect(hex.slice(3, 5)).toBe(hex.slice(5, 7));
    };

    for (const dark of [true, false]) {
      const palette = buildArtworkPalette(dark, NEUTRAL_ARTWORK_HUE);
      for (const token of [
        palette.primary,
        palette.onPrimary,
        palette.primaryContainer,
        palette.onPrimaryContainer,
        palette.secondaryContainer,
        palette.onSecondaryContainer,
        palette.surface,
        palette.onSurface,
        palette.onSurfaceVariant,
        palette.surfaceContainerLowest,
        palette.surfaceContainerLow,
        palette.surfaceContainer,
        palette.surfaceContainerHigh,
        palette.surfaceContainerHighest,
        palette.outline,
        palette.outlineVariant,
      ]) {
        expectGrayscale(token);
      }

      expect(contrastRatio(palette.primary, palette.surface)).toBeGreaterThanOrEqual(5);
      expect(contrastRatio(palette.onPrimary, palette.primary)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.secondaryContainer, palette.surface)).toBeGreaterThanOrEqual(
        dark ? 2 : 1.35,
      );
      expect(
        contrastRatio(palette.onSecondaryContainer, palette.secondaryContainer),
      ).toBeGreaterThanOrEqual(dark ? 6.5 : 7);
      const highContrast = contrastRatio(palette.surfaceContainerHigh, palette.surface);
      expect(highContrast).toBeGreaterThanOrEqual(dark ? 1.45 : 1.15);
      expect(contrastRatio(palette.surfaceContainerHighest, palette.surface)).toBeGreaterThan(
        highContrast,
      );
    }
  });

  it("builds theme tokens and Android navigation chrome config JSON", () => {
    const palette = buildArtworkPalette(true, DEFAULT_GRACE_HUE);
    const theme = buildGraceTheme(palette, true);
    expect(theme.dark).toBe(true);
    expect(theme.screen).toBe(palette.surface);
    const chrome = JSON.parse(buildAndroidNavigationConfigJson(theme)) as Record<string, unknown>;
    expect(chrome.dark).toBe(true);
    expect(chrome.screenBg).toBe(theme.screen);
    expect(chrome.actionBg).toBe(theme.primary);
    expect(chrome.primary).toBe(theme.primary);
    expect(chrome.secondaryContainer).toBe(theme.secondaryContainer);
  });
});

import { describe, expect, it } from "vite-plus/test";
import {
  buildAndroidNavigationConfigJson,
  buildArtworkPalette,
  buildGraceTheme,
  colorWithAlpha,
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

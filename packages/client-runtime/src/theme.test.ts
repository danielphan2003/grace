import { describe, expect, it } from "vite-plus/test";

import {
  coverGradientPalette,
  coverMonogram,
  generateWaveformHeights,
  getNativeThemeTokens,
  getUniwindThemeName,
  GRACE_BUILT_IN_THEMES,
  themeColorToNativeColor,
} from "./index.ts";

describe("shared theme tokens & native color conversion", () => {
  it("converts every built-in theme token to native hex or rgba without oklch/color-mix leftovers", () => {
    for (const preset of GRACE_BUILT_IN_THEMES) {
      for (const appearance of ["light", "dark"] as const) {
        const tokens = getNativeThemeTokens(preset.id, appearance);
        for (const [key, value] of Object.entries(tokens)) {
          expect(value, `${preset.id}.${appearance}.${key}`).not.toContain("oklch(");
          expect(value, `${preset.id}.${appearance}.${key}`).not.toContain("color-mix(");
          expect(
            /^#[0-9a-f]{6}$|^rgba\(\d+, \d+, \d+, [\d.]+\)$/iu.test(value),
            `${preset.id}.${appearance}.${key} = ${value}`,
          ).toBe(true);
        }
      }
    }
  });

  it("maps t3-code to light/dark and named themes to <id>-<appearance>", () => {
    expect(getUniwindThemeName("t3-code", "light")).toBe("light");
    expect(getUniwindThemeName("t3-code", "dark")).toBe("dark");
    expect(getUniwindThemeName("t3-chat", "dark")).toBe("t3-chat-dark");
    expect(getUniwindThemeName("iris", "light")).toBe("iris-light");
  });

  it("converts OKLCH and color-mix strings accurately", () => {
    expect(themeColorToNativeColor("#000000")).toBe("#000000");
    expect(themeColorToNativeColor("rgb(255 255 255 / 8%)")).toBe("rgba(255, 255, 255, 0.08)");
    expect(themeColorToNativeColor("oklch(0.571 0.21 264)")).toMatch(/^#[0-9a-f]{6}$/iu);
    expect(
      themeColorToNativeColor("color-mix(in oklch, oklch(0.488 0.217 264) 12%, transparent)"),
    ).toMatch(/^rgba\(\d+, \d+, \d+, 0\.12\)$/u);
  });

  it("produces deterministic cover gradients and 54-bar waveforms", () => {
    const a = coverGradientPalette("Nocturne Sessions");
    const b = coverGradientPalette("Nocturne Sessions");
    expect(a).toEqual(b);
    expect(coverMonogram("Nocturne Sessions")).toBe("N");
    expect(coverMonogram("   ")).toBe("G");

    const bars = generateWaveformHeights("track-1");
    expect(bars).toHaveLength(54);
    expect(bars.every((bar) => bar >= 0.16 && bar <= 1)).toBe(true);
  });
});

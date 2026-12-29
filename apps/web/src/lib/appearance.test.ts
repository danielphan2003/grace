import { describe, expect, it, vi } from "vite-plus/test";

describe("appearance surfaceHexForHue", () => {
  it("matches default light and dark root fallback colors and updates theme-color meta", async () => {
    const classes = new Set<string>();
    const styles = new Map<string, string>();
    const attrs = new Map<string, string>([
      ["content", "#f6f9f8"],
      ["media", "(prefers-color-scheme: light)"],
    ]);
    const meta = {
      setAttribute: (name: string, value: string) => {
        attrs.set(name, value);
      },
      removeAttribute: (name: string) => {
        attrs.delete(name);
      },
    };
    vi.stubGlobal("window", {
      matchMedia: () => ({
        matches: true,
        addEventListener: vi.fn(),
      }),
    });
    vi.stubGlobal("document", {
      documentElement: {
        classList: {
          toggle: (name: string, force?: boolean) => {
            if (force) classes.add(name);
            else classes.delete(name);
          },
        },
        style: {
          setProperty: (name: string, value: string) => {
            styles.set(name, value);
          },
        },
      },
      body: {
        style: {
          setProperty: (name: string, value: string) => {
            styles.set(`body:${name}`, value);
          },
        },
      },
      querySelectorAll: () => [meta],
      querySelector: () => meta,
    });
    vi.resetModules();
    const {
      compositeRgba,
      DEFAULT_THEME_HUE,
      parseCssColor,
      parseFirstGradientColor,
      setThemeHue,
      setThemeSheetOpen,
      sheetTopHexForHue,
      surfaceHexForHue,
    } = await import("./appearance.ts");

    expect(parseCssColor("rgb(29, 25, 17)")).toEqual([29, 25, 17, 1]);
    expect(parseCssColor("rgba(54, 48, 35, 0.5)")).toEqual([54, 48, 35, 0.5]);
    expect(parseCssColor("color(srgb 0.2 0.4 0.6 / 0.5)")).toEqual([51, 102, 153, 0.5]);
    expect(parseCssColor("#111d1a")).toEqual([17, 29, 26, 1]);
    expect(parseCssColor("transparent")).toBeNull();
    expect(
      parseFirstGradientColor("linear-gradient(rgb(54, 48, 35) 0%, rgba(0, 0, 0, 0) 35%)"),
    ).toEqual([54, 48, 35, 1]);
    expect(
      parseFirstGradientColor("linear-gradient(155deg, color(srgb 0.2 0.4 0.6), rgb(0, 0, 0))"),
    ).toEqual([51, 102, 153, 1]);
    expect(compositeRgba([255, 0, 0, 0.5], [0, 0, 255, 1])).toEqual([127.5, 0, 127.5, 1]);

    expect(surfaceHexForHue(DEFAULT_THEME_HUE, false)).toBe("#f6f9f8");
    expect(surfaceHexForHue(DEFAULT_THEME_HUE, true)).toBe("#111d1a");
    expect(surfaceHexForHue(DEFAULT_THEME_HUE + 360, true)).toBe("#111d1a");
    expect(surfaceHexForHue(Number.NaN, false)).toBe("#f6f9f8");
    expect(surfaceHexForHue(0, true)).toBe("#1d1111");
    expect(surfaceHexForHue(240, true)).toBe("#11111d");

    setThemeHue(0);
    expect(attrs.get("content")).toBe("#1d1111");
    expect(attrs.has("media")).toBe(false);
    expect(styles.get("background-color")).toBe("#1d1111");
    expect(styles.get("body:background-color")).toBe("#1d1111");
    expect(classes.has("dark")).toBe(true);

    setThemeHue(42);
    setThemeSheetOpen(true);
    const mist = sheetTopHexForHue(42, true);
    expect(mist).toBe("#363023");
    expect(attrs.get("content")).toBe(mist);
    setThemeSheetOpen(false);
    expect(attrs.get("content")).toBe(surfaceHexForHue(42, true));
    vi.unstubAllGlobals();
  });
});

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
    const { DEFAULT_THEME_HUE, setThemeHue, surfaceHexForHue } = await import("./appearance.ts");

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
    vi.unstubAllGlobals();
  });
});

import * as clientRuntime from "@grace/client-runtime";
import { LOCAL_ENVIRONMENT_ID } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as webHost from "../audio/webHost.ts";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useSyncExternalStore: (
      _subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => unknown,
    ) => getSnapshot(),
  };
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CoverArt } from "./CoverArt.tsx";

const track = {
  id: "trk_defer",
  album: "Defer Album",
  artist: "Defer Artist",
  title: "Defer Title",
  durationMs: 1_000,
  codec: "flac",
  hasLyrics: false,
  sizeBytes: 1,
  updatedAtMs: 0,
  coverHash: "cover-defer-1",
} as Track;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("CoverArt defer", () => {
  it("renders the artwork element without src or background image and skips cover resolution", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });
    const resolveSpy = vi.spyOn(webHost, "resolveCoverArtSrc");
    const discoverySpy = vi.spyOn(webHost, "resolveDiscoveryCoverSrc");
    const fallbackSpy = vi.spyOn(clientRuntime, "renderCoverArtSvg");
    const html = renderToStaticMarkup(
      createElement(CoverArt, {
        track: { ...track, album: "Deferred Fallback Album" },
        large: true,
        defer: true,
        envId: LOCAL_ENVIRONMENT_ID,
      }),
    );

    expect(html).toContain('class="grace-thumb"');
    expect(html).toContain("<img");
    expect(html).not.toContain(" src=");
    expect(html).not.toContain("style=");
    expect(html).not.toContain("background-image");
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(discoverySpy).not.toHaveBeenCalled();
    expect(fallbackSpy).not.toHaveBeenCalled();
  });

  it("mounts the large cover source once defer is cleared", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });
    const html = renderToStaticMarkup(
      createElement(CoverArt, {
        track,
        large: true,
        defer: false,
        envId: LOCAL_ENVIRONMENT_ID,
      }),
    );

    expect(html).toContain('src="/api/covers/cover-defer-1?w=1024"');
    expect(html).toContain('loading="eager"');
    expect(html.toLowerCase()).toContain('fetchpriority="high"');
  });
});

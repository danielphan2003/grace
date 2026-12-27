import { describe, expect, it, vi } from "vite-plus/test";
import * as clientRuntime from "@grace/client-runtime";
import { fallbackCoverSrc, resolveCoverImage } from "./CoverArt.tsx";

const DATA_URI_PREFIX = "data:image/svg+xml;charset=utf-8,";
const svgOf = (src: string) => decodeURIComponent(src.slice(DATA_URI_PREFIX.length));

describe("CoverArt compact fallbackCoverSrc", () => {
  it("renders a deterministic, sub-1KB compact SVG using the album hue and caches it", () => {
    const spy = vi.spyOn(clientRuntime, "renderCoverArtSvg");
    const album = "Wave19 Compact Album";
    const artist = "Wave19 Artist";

    const first = fallbackCoverSrc({ album, artist, title: "Opening Movement" });
    const second = fallbackCoverSrc({ album, artist, title: "Second Movement" });
    const third = fallbackCoverSrc({ album, artist, title: "Finale With A Much Longer Title" });

    expect(first).toBe(second);
    expect(second).toBe(third);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ album, artist, compact: true });
    spy.mockRestore();

    expect(first.startsWith(DATA_URI_PREFIX)).toBe(true);
    expect(new TextEncoder().encode(first).byteLength).toBeLessThan(1024);
    const svg = svgOf(first);
    const hue = clientRuntime.coverArtHue(album, artist);
    expect(svg).toContain(`hsl(${hue},42%,28%)`);
    expect(svg).toContain(">W</text>");
    expect(svg).not.toMatch(/<pattern|grain|NaN|undefined/);
    expect(fallbackCoverSrc({ album, artist, title: "Opening Movement" })).toBe(first);
  });

  it("keeps distinct artwork and cache entries for distinct albums and albumless singles", () => {
    const spy = vi.spyOn(clientRuntime, "renderCoverArtSvg");
    const artist = "Wave19 Single Artist";

    const singleA = fallbackCoverSrc({ album: "", artist, title: "Signal One" });
    const singleB = fallbackCoverSrc({ album: "", artist, title: "Signal Two" });
    const singleAAgain = fallbackCoverSrc({ album: "", artist, title: "Signal One" });
    const albumA = fallbackCoverSrc({ album: "Wave19 Album One", artist, title: "Track" });
    const albumB = fallbackCoverSrc({ album: "Wave19 Album Two", artist, title: "Track" });

    expect(singleA).not.toBe(singleB);
    expect(singleA).toBe(singleAAgain);
    expect(albumA).not.toBe(albumB);
    expect(spy).toHaveBeenCalledTimes(4);
    spy.mockRestore();
  });

  it("handles undefined track using the default Grace album key", () => {
    const a = fallbackCoverSrc(undefined);
    const b = fallbackCoverSrc({ album: "Grace", artist: "", title: "Ignored Title" });
    expect(a).toBe(b);
  });

  it("keeps full generative art for large hero fallbacks in a separate cache entry", () => {
    const track = { album: "Wave19 Hero Album", artist: "Wave19 Artist", title: "Track" };
    const compact = fallbackCoverSrc(track);
    const full = fallbackCoverSrc(track, false);
    expect(full).not.toBe(compact);
    expect(svgOf(full)).toContain("<pattern");
    expect(new TextEncoder().encode(full).byteLength).toBeGreaterThan(1024);
    expect(fallbackCoverSrc(track, false)).toBe(full);
  });

  it("replaces failed, loading, and missing remote covers with the compact fallback", () => {
    const track = { album: "Wave19 Broken Sleeve", artist: "Wave19 Artist", title: "Track" };
    const fallback = fallbackCoverSrc(track);

    expect(
      resolveCoverImage({
        track,
        hash: "cover-failed",
        onDemandArtwork: undefined,
        failed: "cover-failed",
        resolvedRemoteOrLocal: "blob:remote-stale",
        onDemandUrl: undefined,
      }),
    ).toEqual({ src: fallback, original: false, coverKey: "cover-failed" });
    expect(
      resolveCoverImage({
        track,
        hash: "cover-loading",
        onDemandArtwork: undefined,
        failed: undefined,
        resolvedRemoteOrLocal: undefined,
        onDemandUrl: undefined,
      }),
    ).toEqual({ src: fallback, original: true, coverKey: "cover-loading" });
    expect(
      resolveCoverImage({
        track,
        hash: "cover-loaded",
        onDemandArtwork: undefined,
        failed: undefined,
        resolvedRemoteOrLocal: "blob:remote-loaded",
        onDemandUrl: undefined,
      }),
    ).toEqual({ src: "blob:remote-loaded", original: true, coverKey: "cover-loaded" });
    expect(
      resolveCoverImage({
        track,
        hash: undefined,
        onDemandArtwork: "remote-art",
        failed: undefined,
        resolvedRemoteOrLocal: undefined,
        onDemandUrl: undefined,
      }),
    ).toEqual({ src: fallback, original: true, coverKey: "remote-art" });
    expect(
      resolveCoverImage({
        track,
        hash: undefined,
        onDemandArtwork: "remote-art",
        failed: undefined,
        resolvedRemoteOrLocal: undefined,
        onDemandUrl: "blob:remote-art",
      }),
    ).toEqual({ src: "blob:remote-art", original: true, coverKey: "remote-art" });
  });
});

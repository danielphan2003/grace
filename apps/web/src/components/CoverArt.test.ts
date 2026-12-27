import { describe, expect, it, vi } from "vite-plus/test";
import * as clientRuntime from "@grace/client-runtime";
import { fallbackCoverSrc } from "./CoverArt.tsx";

describe("CoverArt fallbackCoverSrc cache key deduplication", () => {
  it("reuses one cached SVG across tracks sharing album and artist regardless of title", () => {
    const spy = vi.spyOn(clientRuntime, "renderCoverArtSvg");
    const album = "Wave19 Dedup Album";
    const artist = "Wave19 Artist";

    const first = fallbackCoverSrc({ album, artist, title: "Opening Movement" });
    const second = fallbackCoverSrc({ album, artist, title: "Second Movement" });
    const third = fallbackCoverSrc({ album, artist, title: "Finale With A Much Longer Title" });

    expect(first).toBe(second);
    expect(second).toBe(third);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("keeps distinct artwork and cache entries for albumless singles", () => {
    const spy = vi.spyOn(clientRuntime, "renderCoverArtSvg");
    const artist = "Wave19 Single Artist";

    const singleA = fallbackCoverSrc({ album: "", artist, title: "Signal One" });
    const singleB = fallbackCoverSrc({ album: "", artist, title: "Signal Two" });
    const singleAAgain = fallbackCoverSrc({ album: "", artist, title: "Signal One" });

    expect(singleA).not.toBe(singleB);
    expect(singleA).toBe(singleAAgain);
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  it("handles undefined track using the default Grace album key", () => {
    const a = fallbackCoverSrc(undefined);
    const b = fallbackCoverSrc({ album: "Grace", artist: "", title: "Ignored Title" });
    expect(a).toBe(b);
  });
});

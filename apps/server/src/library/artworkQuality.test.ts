import { describe, expect, it } from "bun:test";

import { artworkUrlResolutionPx, isLikelyLowQualityCover } from "./artworkQuality.ts";

describe("artworkQuality", () => {
  it("reads provider artwork resolutions and prefers higher-resolution sources", () => {
    expect(
      artworkUrlResolutionPx(
        "https://is1-ssl.mzstatic.com/image/thumb/Music211/v4/aa/cover.jpg/3000x3000bb.jpg",
      ),
    ).toBe(3000);
    expect(
      artworkUrlResolutionPx(
        "https://cdn-images.dzcdn.net/images/cover/abc/1000x1000-000000-80-0-0.jpg",
      ),
    ).toBe(1000);
    expect(artworkUrlResolutionPx("https://i.ytimg.com/vi/abc/hqdefault.jpg")).toBe(0);
  });

  it("flags under-sized and heavily compressed canonical covers", () => {
    expect(isLikelyLowQualityCover(500, 500, 100_000)).toBe(true);
    expect(isLikelyLowQualityCover(500, 500, 18_000, "image/avif")).toBe(true);
    expect(isLikelyLowQualityCover(500, 500, 18_000, "image/webp")).toBe(true);
    expect(isLikelyLowQualityCover(1024, 1024, 100)).toBe(false);
    expect(isLikelyLowQualityCover(1024, 1024, 18_000)).toBe(true);
    expect(isLikelyLowQualityCover(1024, 1024, 18_000, "image/jpeg")).toBe(true);
    expect(isLikelyLowQualityCover(1024, 1024, 18_000, "image/avif")).toBe(false);
    expect(isLikelyLowQualityCover(1024, 1024, 18_000, "image/webp")).toBe(false);
    expect(isLikelyLowQualityCover(3000, 3000, 147_612, "image/webp")).toBe(false);
    expect(isLikelyLowQualityCover(1024, 1024, 58_126)).toBe(false);
    expect(isLikelyLowQualityCover(1024, 1024, 180_000)).toBe(false);
    expect(isLikelyLowQualityCover(0, 0, 0)).toBe(false);
  });
});

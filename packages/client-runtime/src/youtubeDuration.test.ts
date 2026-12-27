import { describe, expect, it } from "vite-plus/test";

import { isYoutubeDurationMismatch } from "./youtubeDuration.ts";

describe("isYoutubeDurationMismatch", () => {
  it("rejects short clips against a full-length track", () => {
    expect(isYoutubeDurationMismatch(15_000, 193_000)).toBe(true);
    expect(isYoutubeDurationMismatch(60_000, 193_000)).toBe(true);
    expect(isYoutubeDurationMismatch(193_000, 193_000)).toBe(false);
    expect(isYoutubeDurationMismatch(15_000, 0)).toBe(false);
  });
});

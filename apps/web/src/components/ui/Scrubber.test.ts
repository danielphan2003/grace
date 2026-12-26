import { describe, expect, it } from "vite-plus/test";
import { buildWaveBars } from "./Scrubber.tsx";

describe("Scrubber waveform cache", () => {
  it("reuses bars for repeated seeds and bounds the cache to 64 entries", () => {
    const first = buildWaveBars("scrubber-cache-seed");
    expect(first).toHaveLength(64);
    expect(buildWaveBars("scrubber-cache-seed")).toBe(first);
    for (let i = 0; i < 64; i += 1) {
      buildWaveBars(`scrubber-evict-fill-${i}`);
    }
    expect(buildWaveBars("scrubber-cache-seed")).not.toBe(first);
  });

  it("keeps recently accessed seeds alive across eviction pressure", () => {
    const hot = buildWaveBars("scrubber-hot-seed");
    for (let i = 0; i < 63; i += 1) {
      buildWaveBars(`scrubber-press-${i}`);
    }
    expect(buildWaveBars("scrubber-hot-seed")).toBe(hot);
    for (let i = 0; i < 63; i += 1) {
      buildWaveBars(`scrubber-after-${i}`);
    }
    expect(buildWaveBars("scrubber-hot-seed")).toBe(hot);
  });
});

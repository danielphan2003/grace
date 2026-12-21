import { describe, expect, it } from "vite-plus/test";
import { formatSleepSummary, formatSpeedLabel, stepPlaybackSpeed } from "./settings.logic.ts";

describe("settings.logic", () => {
  it("steps playback speed cleanly within bounds", () => {
    expect(stepPlaybackSpeed(1, 1)).toBe(1.15);
    expect(stepPlaybackSpeed(1, -1)).toBe(0.85);
    expect(stepPlaybackSpeed(2, 1)).toBe(2);
    expect(stepPlaybackSpeed(0.75, -1)).toBe(0.75);
  });

  it("formats speed and sleep labels", () => {
    expect(formatSpeedLabel(1)).toBe("1x");
    expect(formatSpeedLabel(1.25)).toBe("1.25x");
    expect(formatSleepSummary(0)).toBe("Off");
    expect(formatSleepSummary(-1)).toBe("End of song");
    expect(formatSleepSummary(30)).toBe("30 min");
  });
});

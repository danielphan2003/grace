import { describe, expect, it } from "vite-plus/test";
import {
  dampPullDistance,
  MAX_PULL,
  PULL_IGNORE_SELECTOR,
  PULL_THRESHOLD,
  pullProgress,
  shouldIgnorePullTarget,
} from "./PullToRefresh.tsx";

describe("PullToRefresh math", () => {
  it("clamps non-positive and non-finite drags to 0", () => {
    expect(dampPullDistance(0)).toBe(0);
    expect(dampPullDistance(-24)).toBe(0);
    expect(dampPullDistance(Number.NaN)).toBe(0);
    expect(pullProgress(0)).toBe(0);
    expect(pullProgress(-10)).toBe(0);
    expect(pullProgress(Number.NaN)).toBe(0);
  });

  it("applies monotonic damping capped below MAX_PULL", () => {
    const small = dampPullDistance(30);
    const medium = dampPullDistance(120);
    const huge = dampPullDistance(2000);
    expect(small).toBeGreaterThan(0);
    expect(medium).toBeGreaterThan(small);
    expect(huge).toBeGreaterThan(medium);
    expect(huge).toBeLessThanOrEqual(MAX_PULL);
    expect(medium).toBeCloseTo(PULL_THRESHOLD, 0);
  });

  it("normalizes pull progress to [0, 1]", () => {
    expect(pullProgress(PULL_THRESHOLD / 2)).toBeCloseTo(0.5, 4);
    expect(pullProgress(PULL_THRESHOLD)).toBe(1);
    expect(pullProgress(MAX_PULL)).toBe(1);
  });

  it("allows pull-to-refresh to start on row buttons while ignoring form/modal controls", () => {
    expect(PULL_IGNORE_SELECTOR).not.toContain("button");
    expect(PULL_IGNORE_SELECTOR).toContain("input");
    expect(PULL_IGNORE_SELECTOR).toContain("[role=dialog]");
    expect(PULL_IGNORE_SELECTOR).toContain("[role=slider]");
    expect(shouldIgnorePullTarget(null)).toBe(false);
  });
});

import { describe, expect, it } from "vite-plus/test";
import {
  resolveSwipeCommit,
  resolveSwipeOffset,
  SWIPE_MAX_PX,
  SWIPE_TRIGGER_PX,
} from "./SwipeRow.tsx";

describe("SwipeRow math", () => {
  it("returns zero for zero or non-finite drags", () => {
    expect(resolveSwipeOffset(0)).toBe(0);
    expect(resolveSwipeOffset(Number.NaN)).toBe(0);
    expect(resolveSwipeCommit(0)).toBeNull();
    expect(resolveSwipeCommit(Number.NaN)).toBeNull();
  });

  it("damps drags past SWIPE_TRIGGER_PX below SWIPE_MAX_PX", () => {
    expect(resolveSwipeOffset(40)).toBe(40);
    expect(resolveSwipeOffset(-40)).toBe(-40);
    expect(resolveSwipeOffset(500)).toBeGreaterThan(SWIPE_TRIGGER_PX);
    expect(resolveSwipeOffset(500)).toBeLessThanOrEqual(SWIPE_MAX_PX);
    expect(resolveSwipeOffset(-500)).toBeLessThan(-SWIPE_TRIGGER_PX);
    expect(resolveSwipeOffset(-500)).toBeGreaterThanOrEqual(-SWIPE_MAX_PX);
  });

  it("commits left for favorite and right for play next at threshold", () => {
    expect(resolveSwipeCommit(-SWIPE_TRIGGER_PX + 1)).toBeNull();
    expect(resolveSwipeCommit(-SWIPE_TRIGGER_PX)).toBe("left");
    expect(resolveSwipeCommit(SWIPE_TRIGGER_PX - 1)).toBeNull();
    expect(resolveSwipeCommit(SWIPE_TRIGGER_PX)).toBe("right");
  });
});

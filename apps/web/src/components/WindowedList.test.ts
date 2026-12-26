import { describe, expect, it } from "vite-plus/test";
import { restoreScrollPosition } from "./WindowedList.tsx";

function createScrollNode(clamp = Number.POSITIVE_INFINITY) {
  let value = 0;
  let reads = 0;
  let writes = 0;
  const node = {
    get scrollTop() {
      reads += 1;
      return value;
    },
    set scrollTop(next: number) {
      writes += 1;
      value = Math.min(clamp, next);
    },
    get stats() {
      return { reads, writes, value };
    },
  };
  return node;
}

describe("WindowedList scroll restoration", () => {
  it("skips the forced scrollTop write and read on first mount when target is zero", () => {
    const node = createScrollNode();
    const result = restoreScrollPosition(node, { mounted: false, target: 0, virtual: true });
    expect(result).toEqual({ mounted: true, restore: null });
    expect(node.stats).toEqual({ reads: 0, writes: 0, value: 0 });
  });

  it("restores a nonzero target on first mount and keeps it pending when virtual height clamps", () => {
    const node = createScrollNode();
    expect(restoreScrollPosition(node, { mounted: false, target: 240, virtual: true })).toEqual({
      mounted: true,
      restore: null,
    });
    expect(node.stats).toEqual({ reads: 1, writes: 1, value: 240 });

    const clamped = createScrollNode(100);
    expect(restoreScrollPosition(clamped, { mounted: false, target: 240, virtual: true })).toEqual({
      mounted: true,
      restore: 240,
    });
    expect(clamped.stats.value).toBe(100);
  });

  it("resets to zero on later view switches after the initial mount", () => {
    const node = createScrollNode();
    const first = restoreScrollPosition(node, { mounted: false, target: 0, virtual: true });
    expect(first.mounted).toBe(true);
    const switched = restoreScrollPosition(node, {
      mounted: first.mounted,
      target: 0,
      virtual: true,
    });
    expect(switched).toEqual({ mounted: true, restore: null });
    expect(node.stats).toEqual({ reads: 1, writes: 1, value: 0 });

    const moved = restoreScrollPosition(node, { mounted: true, target: 320, virtual: true });
    expect(moved).toEqual({ mounted: true, restore: null });
    expect(node.stats.value).toBe(320);
    const reset = restoreScrollPosition(node, { mounted: true, target: 0, virtual: true });
    expect(reset).toEqual({ mounted: true, restore: null });
    expect(node.stats.value).toBe(0);
    expect(node.stats.writes).toBe(3);
  });
});

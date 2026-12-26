import { describe, expect, it } from "vite-plus/test";
import { LruCache } from "./lruCache.ts";

describe("LruCache", () => {
  it("evicts the oldest entry when over capacity and refreshes recency on get and set", () => {
    const cache = new LruCache<string, number>(3);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);
    expect(cache.get("a")).toBe(1);
    cache.set("d", 4);
    expect(cache.size).toBe(3);
    expect(cache.has("a")).toBe(true);
    expect(cache.has("b")).toBe(false);
    expect(cache.has("c")).toBe(true);
    expect(cache.has("d")).toBe(true);

    cache.set("a", 10);
    cache.set("e", 5);
    expect(cache.has("c")).toBe(false);
    expect(cache.get("a")).toBe(10);
  });

  it("deletes entries and rejects invalid capacities", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    expect(cache.delete("a")).toBe(true);
    expect(cache.delete("a")).toBe(false);
    expect(cache.size).toBe(0);
    expect(() => new LruCache<string, number>(0)).toThrow(RangeError);
    expect(() => new LruCache<string, number>(1.5)).toThrow(RangeError);
  });
});

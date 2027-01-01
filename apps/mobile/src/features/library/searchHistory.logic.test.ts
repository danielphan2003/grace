import { describe, expect, it } from "vite-plus/test";
import {
  clearSearchHistory,
  readSearchHistory,
  recordSearchQuery,
  removeSearchQuery,
} from "./searchHistory.logic.ts";

describe("search history", () => {
  it("keeps recent searches across reads, deduplicates and clears them", () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key),
    };
    recordSearchQuery(storage, "  First song ");
    recordSearchQuery(storage, "Second song");
    expect(recordSearchQuery(storage, "first SONG")).toEqual(["first SONG", "Second song"]);
    expect(readSearchHistory(storage)).toEqual(["first SONG", "Second song"]);
    expect(removeSearchQuery(storage, "FIRST song")).toEqual(["Second song"]);
    expect(readSearchHistory(storage)).toEqual(["Second song"]);
    clearSearchHistory(storage);
    expect(readSearchHistory(storage)).toEqual([]);
  });
});

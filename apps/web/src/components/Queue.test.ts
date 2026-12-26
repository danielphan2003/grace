import { describe, expect, it } from "vite-plus/test";
import type { Track, TrackId } from "@grace/contracts";
import { queueRowsFor } from "./Queue.tsx";

function track(index: number, durationMs: number): Track {
  return {
    id: `q${index}` as TrackId,
    title: `Track ${index}`,
    artist: "Artist",
    album: "Album",
    durationMs,
    sizeBytes: 1000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: index,
  };
}

describe("queueRowsFor", () => {
  it("matches slice and reduce semantics for every queue index", () => {
    const queue = Array.from({ length: 40 }, (_, index) => track(index, 60_000 + index * 137));
    for (const first of [-1, 0, 1, 10, 39, 40, 100]) {
      const expectedRows = queue.slice(first);
      const expectedDuration = expectedRows.reduce((total, item) => total + item.durationMs, 0);
      const result = queueRowsFor(queue, first);
      expect(result.first).toBe(first);
      expect(result.rows).toEqual(expectedRows);
      expect(result.durationMs).toBe(expectedDuration);
    }
  });

  it("reuses cached rows when queue and index identities are unchanged", () => {
    const queue = [track(0, 1000), track(1, 2000), track(2, 3000)];
    const first = queueRowsFor(queue, 1);
    expect(queueRowsFor(queue, 1)).toBe(first);
    expect(first.rows).toEqual(queue.slice(1));
    expect(first.durationMs).toBe(5000);

    const nextIndex = queueRowsFor(queue, 2);
    expect(nextIndex).not.toBe(first);
    expect(nextIndex.durationMs).toBe(3000);

    const nextQueue = [...queue];
    const nextRows = queueRowsFor(nextQueue, 1);
    expect(nextRows).not.toBe(first);
    expect(nextRows).toEqual(first);
  });
});

import { describe, expect, it } from "vite-plus/test";
import type { Track, TrackId } from "@grace/contracts";
import { tracksByIdFor } from "./ListeningStats.tsx";

function track(id: string, title: string): Track {
  return {
    id: id as TrackId,
    title,
    artist: "Artist",
    album: "Album",
    durationMs: 1000,
    sizeBytes: 1000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 0,
  };
}

describe("tracksByIdFor", () => {
  it("builds the same lookup map as the uncached constructor", () => {
    const tracks = [track("a", "First"), track("b", "Second"), track("a", "Replacement")];
    const expected = new Map(tracks.map((item) => [item.id, item]));
    const actual = tracksByIdFor(tracks);
    expect(actual).toEqual(expected);
    expect(actual.get("a" as TrackId)?.title).toBe("Replacement");
    expect(actual.size).toBe(2);
  });

  it("reuses the map for the same tracks reference and invalidates on a new array", () => {
    const tracks = [track("a", "First"), track("b", "Second")];
    const first = tracksByIdFor(tracks);
    expect(tracksByIdFor(tracks)).toBe(first);

    const nextTracks = [...tracks, track("c", "Third")];
    const next = tracksByIdFor(nextTracks);
    expect(next).not.toBe(first);
    expect(next.get("c" as TrackId)?.title).toBe("Third");
    expect(first.has("c" as TrackId)).toBe(false);
  });

  it("handles an empty library", () => {
    const tracks: Track[] = [];
    const map = tracksByIdFor(tracks);
    expect(map.size).toBe(0);
    expect(tracksByIdFor(tracks)).toBe(map);
  });
});

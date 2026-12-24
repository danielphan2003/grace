import { expect, it } from "@effect/vitest";
import type { YoutubeMusicCommit, YoutubeMusicInput } from "@grace/contracts";
import { GraceApiClient } from "./api.ts";
import { parseSyncEventsResponse, parseWsServerMessage } from "./parsers.ts";

it("sends authenticated import previews and commits with explicit options", async () => {
  const payload: YoutubeMusicInput = [
    { filename: "songs.csv", content: "Song Title,Artist Name 1\nSong,Artist" },
  ];
  const input: YoutubeMusicCommit = {
    payload,
    importLiked: true,
    selectedPlaylists: [],
    playlistCollisionMode: "merge",
  };
  const report = { likedTracks: { matched: 1, unmatched: 0 }, playlists: [], unmatchedTracks: [] };
  const calls: unknown[] = [];
  const api = new GraceApiClient({
    getConnection: () => ({ serverUrl: "https://grace.local/", token: "test" }),
    fetch: async (url, init) => {
      expect(init?.method).toBe("POST");
      expect(init?.headers).toEqual({
        "Content-Type": "application/json",
        Authorization: "Bearer test",
      });
      calls.push([url, JSON.parse(String(init?.body))]);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(report),
        json: async () => report,
      };
    },
  });
  expect(await api.previewYoutubeMusicImport(payload)).toEqual(report);
  expect(await api.commitYoutubeMusicImport(input)).toEqual(report);
  expect(calls).toEqual([
    ["https://grace.local/api/library/import/ytmusic/preview", payload],
    ["https://grace.local/api/library/import/ytmusic/commit", input],
  ]);
});

it("accepts ordered playlist snapshots and rejects malformed sync frames", () => {
  const playlists = [{ name: "Morning", trackIds: ["b", "a", "b"] }];
  const frame = { _tag: "PlaylistsUpdated", playlists };
  expect(parseWsServerMessage(frame)).toEqual(frame);
  expect(() =>
    parseWsServerMessage({ ...frame, playlists: [{ name: "Morning", trackIds: [1] }] }),
  ).toThrow();
  const page = {
    fromCursor: 0,
    cursor: 1,
    serverMaxCursor: 1,
    hasMore: false,
    events: [{ _tag: "PlaylistsChanged", userId: "user", cursor: 1, playlists }],
  };
  expect(parseSyncEventsResponse(page)).toEqual(page);
});

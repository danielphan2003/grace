import { TrackId } from "@grace/contracts";
import { describe, expect, it } from "vite-plus/test";

import { GraceApiClient } from "./index.ts";

describe("@grace/client-runtime sync events API hardening", () => {
  it("clamps syncEvents cursor and limit to the server bounds", async () => {
    const urls: Array<string> = [];
    const api = new GraceApiClient({
      getConnection: () => ({ serverUrl: "https://music.example.test", token: "tok_test" }),
      fetch: async (url) => {
        urls.push(url);
        const body = {
          fromCursor: 5,
          cursor: 5,
          serverMaxCursor: 5,
          hasMore: false,
          events: [],
        };
        return {
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      },
    });
    await api.syncEvents(5, 5000);
    await api.syncEvents(5, 0);
    await api.syncEvents(-3, Number.NaN);
    expect(urls).toEqual([
      "https://music.example.test/api/sync/events?cursor=5&limit=2000",
      "https://music.example.test/api/sync/events?cursor=5&limit=1",
      "https://music.example.test/api/sync/events?cursor=0&limit=2000",
    ]);
  });

  it("forwards clientPlayId only when provided", async () => {
    const bodies: Array<unknown> = [];
    const api = new GraceApiClient({
      getConnection: () => ({ serverUrl: "https://music.example.test", token: "tok_test" }),
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        const body = {
          trackId: "trk_01",
          lastPlayedAtMs: 123_456,
          lastPositionMs: 1000,
          playCount: 1,
        };
        return {
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => JSON.stringify(body),
        };
      },
    });
    await api.recordPlay(TrackId.make("trk_01"), 1000, 123_456, "play_abc");
    await api.recordPlay(TrackId.make("trk_01"), 1000, 123_456, "");
    expect(bodies).toEqual([
      {
        trackId: "trk_01",
        positionMs: 1000,
        playedAtMs: 123_456,
        clientPlayId: "play_abc",
      },
      {
        trackId: "trk_01",
        positionMs: 1000,
        playedAtMs: 123_456,
      },
    ]);
  });
});

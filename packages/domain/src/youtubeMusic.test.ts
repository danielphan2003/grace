import { parseYoutubeMusicExport } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { youtubeMusicSnippet } from "./youtubeMusic.ts";

const label = (text: string) => ({ runs: [{ text }] });
const track = (videoId: string) => ({
  musicResponsiveListItemRenderer: {
    playlistItemData: { videoId },
    flexColumns: [videoId, "Άννα", "Blue"].map((text) => ({
      musicResponsiveListItemFlexColumnRenderer: { text: label(text) },
    })),
    fixedColumns: [{ musicResponsiveListItemFixedColumnRenderer: { text: label("3:04") } }],
  },
});
const card = (browseId: string) => ({
  musicTwoRowItemRenderer: {
    title: label("Morning"),
    navigationEndpoint: { browseEndpoint: { browseId } },
  },
});
const next = (token: string) => ({
  continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token } } },
});
const shelf = (...contents: unknown[]) => ({
  contents: { musicPlaylistShelfRenderer: { contents } },
});

async function run(pages: Record<string, unknown>, hostname = "music.youtube.com") {
  const config: Record<string, unknown> = {
    INNERTUBE_CONTEXT: { client: { visitorData: "visitor-private" } },
    SESSION_INDEX: 2,
    DELEGATED_SESSION_ID: "delegated-private",
  };
  const calls: string[] = [];
  const alert = vi.fn();
  const error = vi.fn();
  const click = vi.fn();
  const link = { click, download: "" };
  let download = "";
  const globals = {
    location: { hostname, origin: "https://" + hostname, protocol: "https:" },
    document: { cookie: "other=test; __Secure-3PAPISID=mock-session", createElement: () => link },
    window: { ytcfg: { get: (key: string) => config[key] } },
    alert,
    console: { log: vi.fn(), error },
    fetch: async (url: string, init: { body: string; headers: Record<string, string> }) => {
      expect(url).toBe("/youtubei/v1/browse");
      expect(init).toMatchObject({
        credentials: "include",
        mode: "same-origin",
        redirect: "error",
      });
      expect(init.headers.Authorization).toMatch(/^SAPISIDHASH \d+_[0-9a-f]{40}$/u);
      expect(init.headers).toMatchObject({
        "X-Goog-AuthUser": "2",
        "X-Goog-Visitor-Id": "visitor-private",
        "X-Goog-PageId": "delegated-private",
        "X-Origin": "https://music.youtube.com",
      });
      const body = JSON.parse(init.body);
      const key = body.browseId ?? body.continuation;
      calls.push(key);
      return { ok: key in pages, json: () => pages[key] };
    },
    Blob: function Download(parts: string[]) {
      download = parts.join("");
    },
    URL: { createObjectURL: () => "blob:mock", revokeObjectURL: vi.fn() },
    setTimeout: vi.fn(),
  };
  // Execute the exact text copied to the console, with no browser or network access.
  await Function(
    ...Object.keys(globals),
    "return " + youtubeMusicSnippet,
  )(...Object.values(globals));
  return { calls, alert, error, click, download, filename: link.download };
}

describe("YouTube Music browser export", () => {
  it("walks shelves, grid continuations and append actions without leaking account data", async () => {
    const result = await run({
      VLLM: shelf(track("new"), next("likes2")),
      likes2: {
        onResponseReceivedActions: [
          { appendContinuationItemsAction: { continuationItems: [track("old")] } },
        ],
      },
      FEmusic_liked_playlists: {
        contents: {
          gridRenderer: {
            items: [card("VLLM"), card("VLEP"), card("VLSE"), card("VLRDmix"), card("VLPLmine")],
            continuations: [{ nextContinuationData: { continuation: "page2" } }],
          },
        },
      },
      page2: {
        continuationContents: {
          gridContinuation: { items: [card("VLPLmine"), card("VLPLother")] },
        },
      },
      VLPLmine: {
        ...shelf(track("one"), next("list2")),
        header: { musicEditablePlaylistDetailHeaderRenderer: {} },
      },
      list2: {
        continuationContents: {
          musicPlaylistShelfContinuation: { contents: [track("two"), track("one")] },
        },
      },
      VLPLother: shelf(track("someone else's")),
    });
    expect(result.error).not.toHaveBeenCalled();
    expect(result.calls).toEqual([
      "VLLM",
      "likes2",
      "FEmusic_liked_playlists",
      "page2",
      "VLPLmine",
      "list2",
      "VLPLother",
    ]);
    expect(result.click).toHaveBeenCalledOnce();
    expect(result.filename).toMatch(/^grace-ytmusic-export-\d{4}-\d\d-\d\d\.json$/u);
    expect(result.download).not.toMatch(
      /mock-session|private|SAPISID|Authorization|likes2|list2|page2/u,
    );
    const data = parseYoutubeMusicExport(JSON.parse(result.download));
    expect(data.likedTracks.map((t) => t.videoId)).toEqual(["new", "old"]);
    expect(data.likedTracks[1]).toMatchObject({
      orderIndex: 1,
      durationMs: 184000,
      artists: ["Άννα"],
      album: "Blue",
    });
    expect(data.playlists).toHaveLength(1);
    expect(data.playlists[0]?.tracks.map((t) => t.title)).toEqual(["one", "two", "one"]);
  });
  it("stops on a different site or a repeated continuation without downloading a partial file", async () => {
    const wrong = await run({}, "example.com");
    expect(wrong.alert).toHaveBeenCalledOnce();
    expect(wrong.calls).toEqual([]);
    expect(wrong.click).not.toHaveBeenCalled();
    expect(wrong.download).toBe("");
    const repeated = await run({ VLLM: shelf(next("repeat")), repeat: shelf(next("repeat")) });
    expect(repeated.error).toHaveBeenCalledOnce();
    expect(repeated.click).not.toHaveBeenCalled();
    expect(repeated.download).toBe("");
  });
});

import { describe, expect, it } from "bun:test";
import * as NodeZlib from "node:zlib";

import {
  cleanTitle,
  decryptKrc,
  lookupBestLyrics,
  pinyinVariants,
  sameSong,
  stripCjkSubtitle,
  unwatermark,
} from "./LyricsFetcher.ts";

const AMLL_TTML =
  '<?xml version="1.0" encoding="UTF-8"?><ttml><body><p begin="00:00:01.000" end="00:00:03.000"><span begin="00:00:01.000" end="00:00:02.000">Hello</span></p></body></ttml>';

const NETEASE_SEARCH_BODY = JSON.stringify({
  result: {
    songs: [
      {
        id: 42,
        name: "Test Song",
        duration: 200_000,
        artists: [{ name: "Test Artist" }],
      },
    ],
  },
});

const withFetchMock = async <A>(
  handler: (url: string, init?: RequestInit) => Promise<Response>,
  run: (requests: Array<string>) => Promise<A>,
): Promise<A> => {
  const originalFetch = globalThis.fetch;
  const requests: Array<string> = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requests.push(url);
    return handler(url, init);
  }) as typeof fetch;
  try {
    return await run(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
};

describe("@grace/server/acquisition/LyricsFetcher", () => {
  it("strips CJK lyric subtitles while preserving version tags", () => {
    expect(stripCjkSubtitle("无情画(愿为你放下万千的荣华)")).toBe("无情画");
    expect(stripCjkSubtitle("无情画(DJ版)")).toBe("无情画(DJ版)");
    expect(stripCjkSubtitle("无情画(现场版)")).toBe("无情画(现场版)");
    expect(cleanTitle("Go Easy (Official Audio)")).toBe("Go Easy");
    expect(cleanTitle("帰ろう (Kaerou)")).toBe("帰ろう");
  });

  it("matches romanized Chinese artist names against native Hanzi credits via ICU pinyin", () => {
    const variants = pinyinVariants("王唯旖");
    expect(variants.has("wangweiyi")).toBe(true);
    expect(variants.has("weiyiwang")).toBe(true);
    expect(sameSong("无情画", ["王唯旖"], 221, "无情画", "Weiyi Wang", 221.8)).toBe(2);
    expect(sameSong("无情画 (DJ版)", ["王唯旖"], 221, "无情画", "Weiyi Wang", 221.8)).toBe(0);
    expect(sameSong("Go Easy", ["Dua Lipa"], 192, "Go Easy", "Dua Lipa", 192)).toBe(2);
  });

  it("decrypts Kugou KRC XOR + zlib payloads", () => {
    const key = Buffer.from([
      0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e,
      0x69,
    ]);
    const plain = "[0,1000]<0,500,0>Hello<500,500,0>World\n";
    const deflated = NodeZlib.deflateSync(Buffer.from(plain, "utf8"));
    const xored = Buffer.alloc(4 + deflated.length);
    xored.write("krc1", 0, "ascii");
    for (let i = 0; i < deflated.length; i++) {
      xored[4 + i] = deflated[i]! ^ key[i % 16]!;
    }
    expect(decryptKrc(xored)).toBe(plain);
  });

  it("removes Genius look-alike Cyrillic homoglyphs and section headers", () => {
    expect(unwatermark("[00:01.00][Chorus]\n[00:02.00]hеllo wоrld\n")).toBe(
      "[00:02.00]hello world\n",
    );
  });

  it("returns AMLL word-timed TTML without waiting for a hanging NetEase lyrics request", async () => {
    let resolveNeteaseLyrics: ((response: Response) => void) | undefined;
    const neteaseLyricsPromise = new Promise<Response>((resolve) => {
      resolveNeteaseLyrics = resolve;
    });
    await withFetchMock(
      async (url) => {
        if (url.includes("/api/search/get")) {
          return new Response(NETEASE_SEARCH_BODY, { status: 200 });
        }
        if (url.includes("/api/song/lyric/v1")) {
          return neteaseLyricsPromise;
        }
        if (url.includes("amll-ttml-db")) {
          return new Response(AMLL_TTML, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async (requests) => {
        const result = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        expect(result.source).toBe("amll");
        expect(result.level).toBe("word");
        expect(result.extension).toBe(".ttml");
        expect(result.content).toContain("Hello");
        expect(requests.filter((url) => url.includes("/api/search/get"))).toHaveLength(1);
        expect(requests.filter((url) => url.includes("/api/song/lyric/v1"))).toHaveLength(1);
        expect(requests.filter((url) => url.includes("amll-ttml-db"))).toHaveLength(1);
        expect(requests).toHaveLength(3);
        resolveNeteaseLyrics?.(new Response("{}", { status: 200 }));
      },
    );
  });

  it("preserves AMLL winner priority when both AMLL and NetEase lyrics succeed", async () => {
    const neteasePayload = JSON.stringify({
      lrc: {
        lyric:
          "[00:01.00]line one\n[00:02.00]line two\n[00:03.00]line three\n[00:04.00]line four\n[00:05.00]line five\n",
      },
    });
    await withFetchMock(
      async (url) => {
        if (url.includes("/api/search/get")) {
          return new Response(NETEASE_SEARCH_BODY, { status: 200 });
        }
        if (url.includes("/api/song/lyric/v1")) {
          return new Response(neteasePayload, { status: 200 });
        }
        if (url.includes("amll-ttml-db")) {
          return new Response(AMLL_TTML, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async (requests) => {
        const result = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        expect(result.source).toBe("amll");
        expect(result.level).toBe("word");
        expect(result.content).toContain("Hello");
        expect(requests).toHaveLength(3);
      },
    );
  });

  it("falls back to NetEase line lyrics when AMLL has no word-timed TTML", async () => {
    const neteasePayload = JSON.stringify({
      lrc: {
        lyric:
          "[00:01.00]line one\n[00:02.00]line two\n[00:03.00]line three\n[00:04.00]line four\n[00:05.00]line five\n",
      },
    });
    await withFetchMock(
      async (url) => {
        if (url.includes("/api/search/get")) {
          return new Response(NETEASE_SEARCH_BODY, { status: 200 });
        }
        if (url.includes("/api/song/lyric/v1")) {
          return new Response(neteasePayload, { status: 200 });
        }
        if (url.includes("amll-ttml-db")) {
          return new Response("missing", { status: 404 });
        }
        return new Response("not found", { status: 404 });
      },
      async (requests) => {
        const result = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 0);
        expect(result.source).toBe("netease");
        expect(result.level).toBe("line");
        expect(result.extension).toBe(".lrc");
        expect(result.content).toContain("line five");
        expect(requests.filter((url) => url.includes("/api/search/get"))).toHaveLength(1);
        expect(requests.filter((url) => url.includes("/api/song/lyric/v1"))).toHaveLength(1);
        expect(requests.filter((url) => url.includes("amll-ttml-db"))).toHaveLength(1);
      },
    );
  });
});

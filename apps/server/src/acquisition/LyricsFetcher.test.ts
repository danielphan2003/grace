import { describe, expect, it } from "bun:test";
import * as NodeZlib from "node:zlib";

import { TrackId } from "@grace/contracts";

import * as LyricsParser from "../scanner/LyricsParser.ts";
import {
  cleanTitle,
  decryptKrc,
  fixSpaces,
  lookupBestLyrics,
  decryptQrc,
  decryptQrcBytes,
  pinyinVariants,
  resetBetterLyricsThrottleForTest,
  sameSong,
  stripCjkSubtitle,
  uncensor,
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

const PARALLEL_REF_LRC = [
  "[00:01.00]alpha line one",
  "[00:04.00]beta line two",
  "[00:07.00]gamma line three",
  "[00:10.00]delta line four",
  "[00:13.00]epsilon line five",
].join("\n");

const PARALLEL_WORD_TTML = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word">
  <body dur="03:20.000">
    <div>
      <p begin="00:01.000" end="00:03.000"><span begin="00:01.000" end="00:01.500">alpha</span><span begin="00:01.500" end="00:03.000"> line one</span></p>
      <p begin="00:04.000" end="00:06.000"><span begin="00:04.000" end="00:04.500">beta</span><span begin="00:04.500" end="00:06.000"> line two</span></p>
      <p begin="00:07.000" end="00:09.000"><span begin="00:07.000" end="00:07.500">gamma</span><span begin="00:07.500" end="00:09.000"> line three</span></p>
      <p begin="00:10.000" end="00:12.000"><span begin="00:10.000" end="00:10.500">delta</span><span begin="00:10.500" end="00:12.000"> line four</span></p>
      <p begin="00:13.000" end="00:15.000"><span begin="00:13.000" end="00:13.500">epsilon</span><span begin="00:13.500" end="00:15.000"> line five</span></p>
    </div>
  </body>
</tt>`;

const PARALLEL_BETTER_WORD_BODY = JSON.stringify({ ttml: PARALLEL_WORD_TTML });

const PARALLEL_UNISON_WORD_BODY = JSON.stringify({
  success: true,
  data: {
    format: "ttml",
    syncType: "richsync",
    lyrics: PARALLEL_WORD_TTML,
    song: "Test Song",
    artist: "Test Artist",
  },
});

const makeDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const hangingResponse = (signal: AbortSignal | null | undefined): Promise<Response> => {
  if (signal?.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener(
      "abort",
      () => {
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
};

const isLrclibRequest = (url: string): boolean => url.includes("lrclib.net");

const lrclibSyncedResponse = (lyrics = PARALLEL_REF_LRC): Response =>
  new Response(JSON.stringify({ syncedLyrics: lyrics }), { status: 200 });

const PARALLEL_LINE_TTML = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Line">
  <body dur="03:20.000">
    <div>
      <p begin="00:01.000" end="00:03.000">alpha line one</p>
      <p begin="00:04.000" end="00:06.000">beta line two</p>
      <p begin="00:07.000" end="00:09.000">gamma line three</p>
      <p begin="00:10.000" end="00:12.000">delta line four</p>
      <p begin="00:13.000" end="00:15.000">epsilon line five</p>
    </div>
  </body>
</tt>`;

const PARALLEL_WRONG_REF_LRC = [
  "[00:01.00]wrong line one",
  "[00:04.00]wrong line two",
  "[00:07.00]wrong line three",
  "[00:10.00]wrong line four",
  "[00:13.00]wrong line five",
].join("\n");

const NCT_TEST_KEY = Buffer.from("Lyr1cjust4nct", "ascii");

const rc4Reference = (key: Buffer, data: Buffer): Buffer => {
  const box = new Uint8Array(256);
  for (let i = 0; i < 256; i++) box[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + box[i]! + key[i % key.length]!) & 0xff;
    const tmp = box[i]!;
    box[i] = box[j]!;
    box[j] = tmp;
  }
  const out = Buffer.allocUnsafe(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + box[i]!) & 0xff;
    const tmp = box[i]!;
    box[i] = box[j]!;
    box[j] = tmp;
    out[k] = data[k]! ^ box[(box[i]! + box[j]!) & 0xff]!;
  }
  return out;
};

const nuxtPage = (payload: unknown): string =>
  `<html><script id="__NUXT_DATA__" type="application/json">${JSON.stringify([payload])}</script></html>`;

const nctSearchPage = (key: string, title: string, artist: string, seconds: number): string =>
  nuxtPage({
    result: {
      key,
      name: title,
      duration: seconds,
      artistName: artist,
    },
  });

const nctDetailPage = (key: string, timedUrl: string): string =>
  nuxtPage({
    data: {
      [`dataDetail:${key}`]: {
        LyricDetail: {
          timedLyric: timedUrl,
        },
      },
    },
  });

const nctEncryptedLrc = (lrc: string): string =>
  rc4Reference(NCT_TEST_KEY, Buffer.from(lrc, "utf8")).toString("hex");

const flushMicrotasks = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};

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

// Independent BigInt reference matching the original QRC Triple DES implementation.
const REF_IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64,
  56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53,
  45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];
const REF_FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37,
  5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2,
  42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];
const REF_E = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19,
  20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];
const REF_P = [
  16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13,
  30, 6, 22, 11, 4, 25,
];
const REF_PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60,
  52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21,
  13, 5, 28, 20, 12, 4,
];
const REF_PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52,
  31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
const REF_SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const REF_S_BOXES = [
  "14 4 13 1 2 15 11 8 3 10 6 12 5 9 0 7 0 15 7 4 14 2 13 1 10 6 12 11 9 5 3 8 4 1 14 8 13 6 2 11 15 12 9 7 3 10 5 0 15 12 8 2 4 9 1 7 5 11 3 14 10 0 6 13",
  "15 1 8 14 6 11 3 4 9 7 2 13 12 0 5 10 3 13 4 7 15 2 8 15 12 0 1 10 6 9 11 5 0 14 7 11 10 4 13 1 5 8 12 6 9 3 2 15 13 8 10 1 3 15 4 2 11 6 7 12 0 5 14 9",
  "10 0 9 14 6 3 15 5 1 13 12 7 11 4 2 8 13 7 0 9 3 4 6 10 2 8 5 14 12 11 15 1 13 6 4 9 8 15 3 0 11 1 2 12 5 10 14 7 1 10 13 0 6 9 8 7 4 15 14 3 11 5 2 12",
  "7 13 14 3 0 6 9 10 1 2 8 5 11 12 4 15 13 8 11 5 6 15 0 3 4 7 2 12 1 10 14 9 10 6 9 0 12 11 7 13 15 1 3 14 5 2 8 4 3 15 0 6 10 10 13 8 9 4 5 11 12 7 2 14",
  "2 12 4 1 7 10 11 6 8 5 3 15 13 0 14 9 14 11 2 12 4 7 13 1 5 0 15 10 3 9 8 6 4 2 1 11 10 13 7 8 15 9 12 5 6 3 0 14 11 8 12 7 1 14 2 13 6 15 0 9 10 4 5 3",
  "12 1 10 15 9 2 6 8 0 13 3 4 14 7 5 11 10 15 4 2 7 12 9 5 6 1 13 14 0 11 3 8 9 14 15 5 2 8 12 3 7 0 4 10 1 13 11 6 4 3 2 12 9 5 15 10 11 14 1 7 6 0 8 13",
  "4 11 2 14 15 0 8 13 3 12 9 7 5 10 6 1 13 0 11 7 4 9 1 10 14 3 5 12 2 15 8 6 1 4 11 13 12 3 7 14 10 15 6 8 0 5 9 2 6 11 13 8 1 4 10 7 9 5 0 15 14 2 3 12",
  "13 2 8 4 6 15 11 1 10 9 3 14 5 0 12 7 1 15 13 8 10 3 7 4 12 5 6 11 0 14 9 2 7 11 4 1 9 12 14 2 0 6 10 13 15 3 5 8 2 1 14 7 4 10 8 13 15 12 9 0 3 5 6 11",
].map((row) => row.split(" ").map((n) => Number.parseInt(n, 10)));
const REF_QRC_KEY = Buffer.from("!@#)(*$%123ZXC!@!@#)(NHL", "ascii");

const refPermute = (value: bigint, table: ReadonlyArray<number>, width: number): bigint => {
  let out = 0n;
  for (const pos of table) {
    out = (out << 1n) | ((value >> BigInt(width - pos)) & 1n);
  }
  return out;
};
const refReadBlock = (buf: Buffer, offset: number): bigint =>
  (BigInt(buf.readUInt32LE(offset)) << 32n) | BigInt(buf.readUInt32LE(offset + 4));
const refWriteBlock = (value: bigint, out: Buffer, offset: number): void => {
  out.writeUInt32LE(Number((value >> 32n) & 0xffffffffn), offset);
  out.writeUInt32LE(Number(value & 0xffffffffn), offset + 4);
};
const refBuildSubkeys = (offset: number): Array<bigint> => {
  const cd = refPermute(refReadBlock(REF_QRC_KEY, offset), REF_PC1, 64);
  let c = cd >> 28n;
  let d = cd & 0xfffffffn;
  const keys: Array<bigint> = [];
  for (const shift of REF_SHIFTS) {
    const s = BigInt(shift);
    c = ((c << s) | (c >> (28n - s))) & 0xfffffffn;
    d = ((d << s) | (d >> (28n - s))) & 0xfffffffn;
    let key = refPermute(c, REF_PC2.slice(0, 24), 28);
    for (const pos of REF_PC2.slice(24)) {
      key = (key << 1n) | (((d << 4n) >> BigInt(59 - pos)) & 1n);
    }
    keys.push(key);
  }
  return keys;
};
const REF_K1 = refBuildSubkeys(0);
const REF_K2 = refBuildSubkeys(8);
const REF_K3 = refBuildSubkeys(16);
const REF_DECRYPT_KEYS = [[...REF_K3].reverse(), REF_K2, [...REF_K1].reverse()] as const;
const REF_ENCRYPT_KEYS = [REF_K1, [...REF_K2].reverse(), REF_K3] as const;

const refDesBlock = (block: bigint, keys: ReadonlyArray<bigint>): bigint => {
  const value = refPermute(block, REF_IP, 64);
  let left = value >> 32n;
  let right = value & 0xffffffffn;
  for (const key of keys) {
    const x = refPermute(right, REF_E, 32) ^ key;
    let s = 0n;
    for (let i = 0; i < 8; i++) {
      const six = Number((x >> BigInt(42 - 6 * i)) & 0x3fn);
      const idx = (six & 0x20) | ((six & 1) << 4) | ((six >> 1) & 0xf);
      s = (s << 4n) | BigInt(REF_S_BOXES[i]![idx]!);
    }
    const nextRight = left ^ refPermute(s, REF_P, 32);
    left = right;
    right = nextRight;
  }
  return refPermute((right << 32n) | left, REF_FP, 64);
};

const refDecryptBytes = (hexText: string): Buffer => {
  const data = Buffer.from(hexText, "hex");
  const usable = data.length - (data.length % 8);
  const out = Buffer.allocUnsafe(usable);
  for (let i = 0; i < usable; i += 8) {
    let val = refReadBlock(data, i);
    for (const keys of REF_DECRYPT_KEYS) val = refDesBlock(val, keys);
    refWriteBlock(val, out, i);
  }
  return out;
};

const refEncryptRaw = (raw: Buffer): string => {
  const padded = Buffer.concat([raw, Buffer.alloc((8 - (raw.length % 8)) % 8)]);
  const out = Buffer.allocUnsafe(padded.length);
  for (let i = 0; i < padded.length; i += 8) {
    let val = refReadBlock(padded, i);
    for (const keys of REF_ENCRYPT_KEYS) val = refDesBlock(val, keys);
    refWriteBlock(val, out, i);
  }
  return out.toString("hex");
};
const refEncryptPayload = (plain: Buffer): string => refEncryptRaw(NodeZlib.deflateSync(plain));

const deterministicBlock = (seed: number): Buffer => {
  const buf = Buffer.allocUnsafe(8);
  let state = seed >>> 0;
  for (let i = 0; i < 8; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    buf[i] = state & 0xff;
  }
  return buf;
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
        expect(requests.filter(isLrclibRequest).length).toBeGreaterThanOrEqual(1);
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
        expect(requests.filter((url) => url.includes("/api/search/get"))).toHaveLength(1);
        expect(requests.filter((url) => url.includes("/api/song/lyric/v1"))).toHaveLength(1);
        expect(requests.filter((url) => url.includes("amll-ttml-db"))).toHaveLength(1);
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

  it("matches the BigInt QRC Triple DES reference on 1,000 deterministic random blocks", () => {
    for (let i = 0; i < 1_000; i++) {
      const block = deterministicBlock(0x9e3779b9 ^ i);
      const hex = block.toString("hex");
      expect(decryptQrcBytes(hex)).toEqual(refDecryptBytes(hex));
    }
  });

  it("decrypts full QRC ciphertext payloads and handles truncated hex, empty and corrupt input", () => {
    for (const plain of [
      Buffer.from("[0,1000]<0,500,0>Hello<500,500,0>World\n", "utf8"),
      Buffer.from("[0,1000]<0,500,0>Hello<500,500,0>World\n".repeat(40), "utf8"),
    ]) {
      const cipherHex = refEncryptPayload(plain);
      expect(decryptQrc(cipherHex)).toBe(plain.toString("utf8"));
      expect(decryptQrcBytes(cipherHex)).toEqual(refDecryptBytes(cipherHex));
    }
    const plain = Buffer.from("[0,1000]<0,500,0>Hello<500,500,0>World\n".repeat(40), "utf8");
    const cipherHex = refEncryptPayload(plain);
    const withTrailingBytes = cipherHex + "a1b2c3";
    expect(decryptQrcBytes(withTrailingBytes)).toEqual(refDecryptBytes(withTrailingBytes));
    expect(decryptQrc(withTrailingBytes)).toBe(plain.toString("utf8"));

    expect(decryptQrcBytes("")).toEqual(Buffer.alloc(0));
    expect(() => decryptQrc("")).toThrow();

    expect(decryptQrcBytes("zz")).toEqual(Buffer.alloc(0));
    expect(() => decryptQrc("zz")).toThrow();

    const corrupt = Buffer.alloc(16, 0xff);
    const corruptHex = refEncryptRaw(corrupt);
    expect(decryptQrcBytes(corruptHex)).toEqual(refDecryptBytes(corruptHex));
    expect(() => decryptQrc(corruptHex)).toThrow();
  });

  it("requests NetEase rv=1 and preserves yromalrc on word-timed YRC as TTML", async () => {
    resetBetterLyricsThrottleForTest();
    const yrc = [
      "[1000,2000](1000,1000,0)悲しみ(2000,1000,0)がとまらない",
      "[4000,2000](4000,1000,0)あなたに(5000,1000,0)彼女",
      "[7000,2000](7000,1000,0)あの日(8000,1000,0)電話が",
      "[10000,2000](10000,1000,0)ふいに(11000,1000,0)鳴ったの",
      "[13000,2000](13000,1000,0)どうして(14000,1000,0)なの",
    ].join("\n");
    const yromalrc = [
      "[1000,2000](1000,1000,0)kanashimi (2000,1000,0)ga tomaranai",
      "[4000,2000](4000,1000,0)anata ni (5000,1000,0)kanojo",
      "[7000,2000](7000,1000,0)ano hi (8000,1000,0)denwa ga",
      "[10000,2000](10000,1000,0)fui ni (11000,1000,0)natta no",
      "[13000,2000](13000,1000,0)doushite (14000,1000,0)na no",
    ].join("\n");
    const neteasePayload = JSON.stringify({
      yrc: { lyric: yrc },
      yromalrc: { lyric: yromalrc },
    });

    await withFetchMock(
      async (url) => {
        if (url.includes("/api/search/get")) {
          return new Response(NETEASE_SEARCH_BODY, { status: 200 });
        }
        if (url.includes("/api/song/lyric/v1")) {
          expect(url).toContain("rv=1");
          return new Response(neteasePayload, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const result = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        expect(result.source).toBe("netease");
        expect(result.level).toBe("word");
        expect(result.extension).toBe(".ttml");
        expect(result.content).toContain('grace:romanization="kanashimi ga tomaranai"');
        const parsed = LyricsParser.parseTtmlLyrics(
          TrackId.make("trk_ncm_roma"),
          result.content ?? "",
        );
        expect(parsed.lines).toHaveLength(5);
        expect(parsed.lines[0]?.romanization).toBe("kanashimi ga tomaranai");
        expect(parsed.lines[0]?.words).toHaveLength(2);
        expect(parsed.lines[2]?.romanization).toBe("ano hi denwa ga");
      },
    );
  });

  it("requests QQ roma=1 and preserves decrypted QQ romanizations as word-timed TTML", async () => {
    resetBetterLyricsThrottleForTest();
    const rawQrc = [
      "[1000,2000]悲しみ(1000,1000)がとまらない(2000,1000)",
      "[4000,2000]あなたに(4000,1000)彼女(5000,1000)",
      "[7000,2000]あの日(7000,1000)電話が(8000,1000)",
      "[10000,2000]ふいに(10000,1000)鳴ったの(11000,1000)",
      "[13000,2000]どうして(13000,1000)なの(14000,1000)",
    ].join("\n");
    const rawRoma = [
      "[1000,2000]kanashimi (1000,1000)ga tomaranai(2000,1000)",
      "[4000,2000]anata ni (4000,1000)kanojo(5000,1000)",
      "[7000,2000]ano hi (7000,1000)denwa ga(8000,1000)",
      "[10000,2000]fui ni (10000,1000)natta no(11000,1000)",
      "[13000,2000]doushite (13000,1000)na no(14000,1000)",
    ].join("\n");
    const qrcHex = refEncryptPayload(
      Buffer.from(`<Lyric_1 LyricType="1" LyricContent="${rawQrc}"/>`, "utf8"),
    );
    const romaHex = refEncryptPayload(
      Buffer.from(`<Lyric_1 LyricType="1" LyricContent="${rawRoma}"/>`, "utf8"),
    );
    let sawRomaFlag = false;

    await withFetchMock(
      async (url, init) => {
        if (url.includes("c.y.qq.com/soso/fcgi-bin/client_search_cp")) {
          return new Response(
            JSON.stringify({
              data: {
                song: {
                  list: [
                    {
                      songid: 777,
                      songname: "Test Song",
                      interval: 200,
                      singer: [{ name: "Test Artist" }],
                    },
                  ],
                },
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes("u.y.qq.com/cgi-bin/musicu.fcg")) {
          const body = typeof init?.body === "string" ? init.body : "";
          sawRomaFlag = body.includes('"roma":1');
          return new Response(
            JSON.stringify({
              req: {
                data: {
                  qrc: 1,
                  lyric: qrcHex,
                  roma: romaHex,
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const result = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        expect(sawRomaFlag).toBe(true);
        expect(result.source).toBe("qq");
        expect(result.level).toBe("word");
        expect(result.extension).toBe(".ttml");
        const parsed = LyricsParser.parseTtmlLyrics(
          TrackId.make("trk_qq_roma"),
          result.content ?? "",
        );
        expect(parsed.lines).toHaveLength(5);
        expect(parsed.lines[0]?.romanization).toBe("kanashimi ga tomaranai");
        expect(parsed.lines[3]?.romanization).toBe("fui ni natta no");
      },
    );
  });

  it("preserves Kugou KRC language transliteration as word-timed TTML", async () => {
    resetBetterLyricsThrottleForTest();
    const krcKey = Buffer.from([
      0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e,
      0x69,
    ]);
    const languageHeader = Buffer.from(
      JSON.stringify({
        content: [
          {
            type: 1,
            lyricContent: [
              ["kanashimi", "ga", "tomaranai"],
              ["anata", "ni", "kanojo"],
              ["ano", "hi", "denwa", "ga"],
              ["fui", "ni", "natta", "no"],
              ["doushite", "na", "no"],
            ],
          },
        ],
        version: 0,
      }),
      "utf8",
    ).toString("base64");
    const plainKrc = [
      `[language:${languageHeader}]`,
      "[1000,2000]<0,1000,0>悲しみ<1000,1000,0>がとまらない",
      "[4000,2000]<0,1000,0>あなたに<1000,1000,0>彼女",
      "[7000,2000]<0,1000,0>あの日<1000,1000,0>電話が",
      "[10000,2000]<0,1000,0>ふいに<1000,1000,0>鳴ったの",
      "[13000,2000]<0,1000,0>どうして<1000,1000,0>なの",
    ].join("\n");
    const deflated = NodeZlib.deflateSync(Buffer.from(plainKrc, "utf8"));
    const xored = Buffer.alloc(4 + deflated.length);
    xored.write("krc1", 0, "ascii");
    for (let i = 0; i < deflated.length; i++) {
      xored[4 + i] = deflated[i]! ^ krcKey[i % 16]!;
    }
    const krcBase64 = xored.toString("base64");

    await withFetchMock(
      async (url) => {
        if (url.includes("mobilecdn.kugou.com/api/v3/search/song")) {
          return new Response(
            JSON.stringify({
              data: {
                info: [
                  {
                    songname: "Test Song",
                    singername: "Test Artist",
                    duration: 200,
                    hash: "abc123",
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes("krcs.kugou.com/search")) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  id: "1",
                  accesskey: "key",
                  song: "Test Song",
                  singer: "Test Artist",
                  duration: 200_000,
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("lyrics.kugou.com/download")) {
          return new Response(JSON.stringify({ content: krcBase64 }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const result = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        expect(result.source).toBe("kugou");
        expect(result.level).toBe("word");
        expect(result.extension).toBe(".ttml");
        const parsed = LyricsParser.parseTtmlLyrics(
          TrackId.make("trk_kugou_roma"),
          result.content ?? "",
        );
        expect(parsed.lines).toHaveLength(5);
        expect(parsed.lines[0]?.romanization).toBe("kanashimi ga tomaranai");
        expect(parsed.lines[4]?.romanization).toBe("doushite na no");
      },
    );
  });

  it("prefers word-timed lyrics over BetterLyrics line TTML while borrowing its transliterations, and falls back to line TTML before LRC", async () => {
    const refLrc = [
      "[00:01.00]悲しみがとまらない",
      "[00:04.00]あなたに彼女",
      "[00:07.00]あの日電話が",
      "[00:10.00]ふいに鳴ったの",
      "[00:13.00]どうしてなの",
    ].join("\n");
    const betterLineTtml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Line" xml:lang="ja">
  <head>
    <metadata>
      <iTunesMetadata xmlns="http://music.apple.com/lyric-ttml-internal">
        <transliterations>
          <transliteration xml:lang="ja-Latn">
            <text for="L1">kanashimi ga tomaranai</text>
            <text for="L2">anata ni kanojo</text>
            <text for="L3">ano hi denwa ga</text>
            <text for="L4">fui ni natta no</text>
            <text for="L5">doushite na no</text>
          </transliteration>
        </transliterations>
      </iTunesMetadata>
    </metadata>
  </head>
  <body dur="03:20.000">
    <div>
      <p begin="00:01.000" end="00:03.000" itunes:key="L1">悲しみがとまらない</p>
      <p begin="00:04.000" end="00:06.000" itunes:key="L2">あなたに彼女</p>
      <p begin="00:07.000" end="00:09.000" itunes:key="L3">あの日電話が</p>
      <p begin="00:10.000" end="00:12.000" itunes:key="L4">ふいに鳴ったの</p>
      <p begin="00:13.000" end="00:15.000" itunes:key="L5">どうしてなの</p>
    </div>
  </body>
</tt>`;
    const yrcWithoutRoma = [
      "[1000,2000](1000,1000,0)悲しみ(2000,1000,0)がとまらない",
      "[4000,2000](4000,1000,0)あなたに(5000,1000,0)彼女",
      "[7000,2000](7000,1000,0)あの日(8000,1000,0)電話が",
      "[10000,2000](10000,1000,0)ふいに(11000,1000,0)鳴ったの",
      "[13000,2000](13000,1000,0)どうして(14000,1000,0)なの",
    ].join("\n");

    // Case 1: Word-timed NetEase YRC wins over BetterLyrics line TTML, borrowing transliterations.
    resetBetterLyricsThrottleForTest();
    await withFetchMock(
      async (url) => {
        if (url.includes("/api/search/get")) {
          return new Response(NETEASE_SEARCH_BODY, { status: 200 });
        }
        if (url.includes("/api/song/lyric/v1")) {
          return new Response(JSON.stringify({ yrc: { lyric: yrcWithoutRoma } }), { status: 200 });
        }
        if (url.includes("lrclib.net/api/get")) {
          return new Response(JSON.stringify({ syncedLyrics: refLrc }), { status: 200 });
        }
        if (url.includes("api.betterlyrics.org/getLyrics")) {
          return new Response(JSON.stringify({ ttml: betterLineTtml }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const result = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        expect(result.source).toBe("netease");
        expect(result.level).toBe("word");
        expect(result.extension).toBe(".ttml");
        const parsed = LyricsParser.parseTtmlLyrics(
          TrackId.make("trk_word_plus_better"),
          result.content ?? "",
        );
        expect(parsed.lines).toHaveLength(5);
        expect(parsed.lines[0]?.words).toHaveLength(2);
        expect(parsed.lines[0]?.romanization).toBe("kanashimi ga tomaranai");
        expect(parsed.lines[2]?.romanization).toBe("ano hi denwa ga");
      },
    );

    // Case 2: No word-timed provider exists -> falls back to BetterLyrics line-timed TTML before LRCLIB LRC.
    resetBetterLyricsThrottleForTest();
    await withFetchMock(
      async (url) => {
        if (url.includes("lrclib.net/api/get")) {
          return new Response(JSON.stringify({ syncedLyrics: refLrc }), { status: 200 });
        }
        if (url.includes("api.betterlyrics.org/getLyrics")) {
          return new Response(JSON.stringify({ ttml: betterLineTtml }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const result = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        expect(result.source).toBe("betterlyrics");
        expect(result.level).toBe("line");
        expect(result.extension).toBe(".ttml");
        const parsed = LyricsParser.parseTtmlLyrics(
          TrackId.make("trk_better_line_fallback"),
          result.content ?? "",
        );
        expect(parsed.lines).toHaveLength(5);
        expect(parsed.lines[0]?.romanization).toBe("kanashimi ga tomaranai");
        expect(parsed.lines[4]?.romanization).toBe("doushite na no");
      },
    );
  });

  it("returns a line fallback in under 500ms when word providers hang and aborts them", async () => {
    resetBetterLyricsThrottleForTest();
    const hangingSignals: Array<AbortSignal> = [];
    await withFetchMock(
      async (url, init) => {
        if (isLrclibRequest(url)) return lrclibSyncedResponse();
        if (init?.signal) hangingSignals.push(init.signal);
        return hangingResponse(init?.signal);
      },
      async () => {
        const started = Bun.nanoseconds();
        const result = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        const elapsedMs = (Bun.nanoseconds() - started) / 1_000_000;
        expect(result.source).toBe("lrclib");
        expect(result.level).toBe("line");
        expect(elapsedMs).toBeLessThan(500);
        expect(hangingSignals.length).toBeGreaterThan(0);
        expect(hangingSignals.every((signal) => signal.aborted)).toBe(true);
      },
    );
  });

  it("accepts a validated word source arriving inside the grace window over a line fallback", async () => {
    resetBetterLyricsThrottleForTest();
    const lrclibServed = makeDeferred<void>();
    const betterStarted = makeDeferred<void>();
    const betterResponse = makeDeferred<Response>();
    await withFetchMock(
      async (url) => {
        if (isLrclibRequest(url)) {
          queueMicrotask(() => lrclibServed.resolve());
          return lrclibSyncedResponse();
        }
        if (url.includes("api.betterlyrics.org")) {
          betterStarted.resolve();
          return betterResponse.promise;
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const lookup = lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        await Promise.all([lrclibServed.promise, betterStarted.promise]);
        betterResponse.resolve(new Response(PARALLEL_BETTER_WORD_BODY, { status: 200 }));
        const result = await lookup;
        expect(result.source).toBe("betterlyrics");
        expect(result.level).toBe("word");
      },
    );
  });

  it("preserves provider priority when word sources settle together", async () => {
    resetBetterLyricsThrottleForTest();
    await withFetchMock(
      async (url) => {
        if (isLrclibRequest(url)) return lrclibSyncedResponse();
        if (url.includes("unison.betterlyrics.org")) {
          return new Response(PARALLEL_UNISON_WORD_BODY, { status: 200 });
        }
        if (url.includes("api.betterlyrics.org")) {
          return new Response(PARALLEL_BETTER_WORD_BODY, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const result = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        expect(result.source).toBe("unison");
        expect(result.level).toBe("word");
      },
    );
  });

  it("returns none when every provider misses", async () => {
    resetBetterLyricsThrottleForTest();
    await withFetchMock(
      async () => new Response("missing", { status: 404 }),
      async (requests) => {
        const result = await lookupBestLyrics("No Artist", "No Song", "No Album", 200);
        expect(result).toEqual({
          level: "none",
          extension: null,
          content: null,
          source: null,
        });
        expect(requests.length).toBeGreaterThan(0);
      },
    );
  });

  it("aborts background word providers and suppresses upgrades when the caller cancels", async () => {
    resetBetterLyricsThrottleForTest();
    const controller = new AbortController();
    const betterSignals: Array<AbortSignal> = [];
    const betterStarted = makeDeferred<void>();
    const betterResponse = makeDeferred<Response>();
    let upgrades = 0;
    await withFetchMock(
      async (url, init) => {
        if (isLrclibRequest(url)) return lrclibSyncedResponse();
        if (url.includes("api.betterlyrics.org")) {
          if (init?.signal) betterSignals.push(init.signal);
          betterStarted.resolve();
          return betterResponse.promise;
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const result = await lookupBestLyrics(
          "Test Artist",
          "Test Song",
          "Test Album",
          200,
          undefined,
          {
            graceMs: 0,
            onUpgrade: () => {
              upgrades += 1;
            },
            signal: controller.signal,
          },
        );
        expect(result.source).toBe("lrclib");
        await betterStarted.promise;
        const signal = betterSignals[0];
        expect(signal).toBeDefined();
        expect(signal?.aborted).toBe(false);
        controller.abort();
        expect(signal?.aborted).toBe(true);
        betterResponse.resolve(new Response(PARALLEL_BETTER_WORD_BODY, { status: 200 }));
        await Promise.resolve();
        await Promise.resolve();
        expect(upgrades).toBe(0);
      },
    );
  });

  it("supports GRACE_LYRICS_LOOKUP_MODE=sequential fallback", async () => {
    resetBetterLyricsThrottleForTest();
    const previousMode = process.env.GRACE_LYRICS_LOOKUP_MODE;
    process.env.GRACE_LYRICS_LOOKUP_MODE = "sequential";
    const amllStarted = makeDeferred<void>();
    const amllResponse = makeDeferred<Response>();
    try {
      await withFetchMock(
        async (url) => {
          if (url.includes("/api/search/get")) {
            return new Response(NETEASE_SEARCH_BODY, { status: 200 });
          }
          if (url.includes("/api/song/lyric/v1")) return new Response("{}", { status: 200 });
          if (url.includes("amll-ttml-db")) {
            amllStarted.resolve();
            return amllResponse.promise;
          }
          if (isLrclibRequest(url)) return lrclibSyncedResponse();
          return new Response("not found", { status: 404 });
        },
        async (requests) => {
          const lookup = lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
          await amllStarted.promise;
          expect(requests.some(isLrclibRequest)).toBe(false);
          amllResponse.resolve(new Response("missing", { status: 404 }));
          const result = await lookup;
          expect(result.source).toBe("lrclib");
          expect(requests.some(isLrclibRequest)).toBe(true);
        },
      );
    } finally {
      if (previousMode === undefined) delete process.env.GRACE_LYRICS_LOOKUP_MODE;
      else process.env.GRACE_LYRICS_LOOKUP_MODE = previousMode;
    }
  });

  it("survives malformed payloads and 401/404/500 provider errors", async () => {
    resetBetterLyricsThrottleForTest();
    await withFetchMock(
      async (url) => {
        if (isLrclibRequest(url)) return lrclibSyncedResponse();
        if (url.includes("/api/search/get")) return new Response("{not-json", { status: 200 });
        if (url.includes("unison.betterlyrics.org")) {
          return new Response("missing", { status: 404 });
        }
        if (url.includes("api.betterlyrics.org")) {
          return new Response("unauthorized", { status: 401 });
        }
        if (url.includes("qq.com")) return new Response("server error", { status: 500 });
        if (url.includes("kugou.com")) return new Response("{", { status: 200 });
        if (url.includes("zingmp3.vn")) return new Response("missing", { status: 404 });
        return new Response("missing", { status: 404 });
      },
      async () => {
        const result = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        expect(result.source).toBe("lrclib");
        expect(result.level).toBe("line");
      },
    );
  });

  it("skips throttled BetterLyrics requests without waiting for the global throttle window", async () => {
    resetBetterLyricsThrottleForTest();
    let betterRequests = 0;
    await withFetchMock(
      async (url) => {
        if (isLrclibRequest(url)) return lrclibSyncedResponse();
        if (url.includes("api.betterlyrics.org")) {
          betterRequests += 1;
          return new Response(PARALLEL_BETTER_WORD_BODY, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const first = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        expect(first.source).toBe("betterlyrics");
        expect(betterRequests).toBe(1);
        const started = Bun.nanoseconds();
        const second = await lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        const elapsedMs = (Bun.nanoseconds() - started) / 1_000_000;
        expect(second.source).toBe("lrclib");
        expect(second.level).toBe("line");
        expect(betterRequests).toBe(1);
        expect(elapsedMs).toBeLessThan(500);
      },
    );
    resetBetterLyricsThrottleForTest();
  });

  it("upgrades a returned fallback once in the background when word timing arrives later", async () => {
    resetBetterLyricsThrottleForTest();
    const unisonStarted = makeDeferred<void>();
    const unisonResponse = makeDeferred<Response>();
    const betterStarted = makeDeferred<void>();
    const betterResponse = makeDeferred<Response>();
    const upgraded = makeDeferred<{ readonly source: string | null; readonly level: string }>();
    let upgrades = 0;
    await withFetchMock(
      async (url) => {
        if (isLrclibRequest(url)) return lrclibSyncedResponse();
        if (url.includes("unison.betterlyrics.org")) {
          unisonStarted.resolve();
          return unisonResponse.promise;
        }
        if (url.includes("api.betterlyrics.org")) {
          betterStarted.resolve();
          return betterResponse.promise;
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const initial = await lookupBestLyrics(
          "Test Artist",
          "Test Song",
          "Test Album",
          200,
          undefined,
          {
            graceMs: 0,
            totalBudgetMs: 5_000,
            onUpgrade: (result) => {
              upgrades += 1;
              upgraded.resolve({ source: result.source, level: result.level });
            },
          },
        );
        expect(initial.source).toBe("lrclib");
        expect(initial.level).toBe("line");
        await Promise.all([unisonStarted.promise, betterStarted.promise]);
        unisonResponse.resolve(new Response(PARALLEL_UNISON_WORD_BODY, { status: 200 }));
        betterResponse.resolve(new Response(PARALLEL_BETTER_WORD_BODY, { status: 200 }));
        expect(await upgraded.promise).toEqual({ source: "unison", level: "word" });
        await Promise.resolve();
        await Promise.resolve();
        expect(upgrades).toBe(1);
      },
    );
    resetBetterLyricsThrottleForTest();
  });

  it("resolves none cleanly when every provider rejects or throws synchronously", async () => {
    resetBetterLyricsThrottleForTest();
    let calls = 0;
    await withFetchMock(
      (url) => {
        calls += 1;
        if (calls % 2 === 1) throw new Error(`sync failure ${url}`);
        return Promise.reject(new Error(`async failure ${url}`));
      },
      async (requests) => {
        const result = await lookupBestLyrics(
          "Throw Artist",
          "Throw Song",
          "Throw Album",
          200,
          undefined,
          { graceMs: 0, totalBudgetMs: 1_000 },
        );
        expect(result).toEqual({
          level: "none",
          extension: null,
          content: null,
          source: null,
        });
        expect(requests.length).toBeGreaterThan(0);
      },
    );
  });

  it("aborts hanging providers at the total budget when no fallback exists", async () => {
    resetBetterLyricsThrottleForTest();
    const hangingSignals: Array<AbortSignal> = [];
    await withFetchMock(
      async (_url, init) => {
        if (init?.signal) hangingSignals.push(init.signal);
        return hangingResponse(init?.signal);
      },
      async () => {
        const started = Bun.nanoseconds();
        const result = await lookupBestLyrics(
          "Budget Artist",
          "Budget Song",
          "Budget Album",
          200,
          undefined,
          { graceMs: 0, totalBudgetMs: 40 },
        );
        const elapsedMs = (Bun.nanoseconds() - started) / 1_000_000;
        expect(result.level).toBe("none");
        expect(elapsedMs).toBeLessThan(500);
        expect(hangingSignals.length).toBeGreaterThan(0);
        expect(hangingSignals.every((signal) => signal.aborted)).toBe(true);
      },
    );
  });

  it("resolves none and aborts all provider tasks when cancelled during an all-none lookup", async () => {
    resetBetterLyricsThrottleForTest();
    const controller = new AbortController();
    const signals: Array<AbortSignal> = [];
    const firstStarted = makeDeferred<void>();
    await withFetchMock(
      async (_url, init) => {
        if (init?.signal) signals.push(init.signal);
        firstStarted.resolve();
        return hangingResponse(init?.signal);
      },
      async () => {
        const lookup = lookupBestLyrics(
          "Cancel Artist",
          "Cancel Song",
          "Cancel Album",
          200,
          undefined,
          { signal: controller.signal, totalBudgetMs: 3_000 },
        );
        await firstStarted.promise;
        await flushMicrotasks();
        controller.abort();
        const result = await lookup;
        expect(result.level).toBe("none");
        expect(signals.length).toBeGreaterThan(0);
        expect(signals.every((signal) => signal.aborted)).toBe(true);
      },
    );
  });

  it("handles abort before start and double abort without starting work or upgrades", async () => {
    resetBetterLyricsThrottleForTest();
    const preAborted = new AbortController();
    preAborted.abort();
    let fetchCalls = 0;
    await withFetchMock(
      async () => {
        fetchCalls += 1;
        return new Response("not found", { status: 404 });
      },
      async () => {
        const result = await lookupBestLyrics(
          "Pre Abort Artist",
          "Pre Abort Song",
          "Pre Abort Album",
          200,
          undefined,
          { signal: preAborted.signal },
        );
        expect(result.level).toBe("none");
        expect(fetchCalls).toBe(0);
      },
    );

    const controller = new AbortController();
    const betterSignals: Array<AbortSignal> = [];
    const betterStarted = makeDeferred<void>();
    const betterResponse = makeDeferred<Response>();
    let upgrades = 0;
    await withFetchMock(
      async (url, init) => {
        if (isLrclibRequest(url)) return lrclibSyncedResponse();
        if (url.includes("api.betterlyrics.org")) {
          if (init?.signal) betterSignals.push(init.signal);
          betterStarted.resolve();
          return betterResponse.promise;
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const lookup = lookupBestLyrics(
          "Double Abort Artist",
          "Double Abort Song",
          "Double Abort Album",
          200,
          undefined,
          {
            graceMs: 0,
            onUpgrade: () => {
              upgrades += 1;
            },
            signal: controller.signal,
          },
        );
        const initial = await lookup;
        expect(initial.source).toBe("lrclib");
        expect(initial.level).toBe("line");
        await betterStarted.promise;
        const signal = betterSignals[0];
        expect(signal?.aborted).toBe(false);
        controller.abort();
        controller.abort();
        expect(signal?.aborted).toBe(true);
        betterResponse.resolve(new Response(PARALLEL_BETTER_WORD_BODY, { status: 200 }));
        await flushMicrotasks();
        expect(upgrades).toBe(0);
      },
    );
  });

  it("matches parallel results in sequential mode for a deterministic fixture", async () => {
    resetBetterLyricsThrottleForTest();
    const handler = async (url: string): Promise<Response> => {
      if (isLrclibRequest(url)) return lrclibSyncedResponse();
      if (url.includes("unison.betterlyrics.org")) {
        return new Response(PARALLEL_UNISON_WORD_BODY, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const parallel = await withFetchMock(handler, () =>
      lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200, undefined, {
        mode: "parallel",
      }),
    );
    resetBetterLyricsThrottleForTest();
    const sequential = await withFetchMock(handler, () =>
      lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200, undefined, {
        mode: "sequential",
      }),
    );
    expect(parallel.source).toBe("unison");
    expect(parallel.level).toBe("word");
    expect(sequential).toEqual(parallel);
  });

  it("uses a later higher-priority timed reference to validate in-flight word providers", async () => {
    resetBetterLyricsThrottleForTest();
    const lrclibStarted = makeDeferred<void>();
    const lrclibResponse = makeDeferred<Response>();
    const unisonStarted = makeDeferred<void>();
    const unisonResponse = makeDeferred<Response>();
    const neteasePayload = JSON.stringify({ lrc: { lyric: PARALLEL_WRONG_REF_LRC } });
    await withFetchMock(
      async (url) => {
        if (url.includes("/api/search/get")) {
          return new Response(NETEASE_SEARCH_BODY, { status: 200 });
        }
        if (url.includes("/api/song/lyric/v1")) {
          return new Response(neteasePayload, { status: 200 });
        }
        if (isLrclibRequest(url)) {
          lrclibStarted.resolve();
          return lrclibResponse.promise;
        }
        if (url.includes("unison.betterlyrics.org")) {
          unisonStarted.resolve();
          return unisonResponse.promise;
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const lookup = lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        await Promise.all([lrclibStarted.promise, unisonStarted.promise]);
        lrclibResponse.resolve(lrclibSyncedResponse());
        await flushMicrotasks();
        unisonResponse.resolve(new Response(PARALLEL_UNISON_WORD_BODY, { status: 200 }));
        const result = await lookup;
        expect(result.source).toBe("unison");
        expect(result.level).toBe("word");
        expect(result.extension).toBe(".ttml");
        expect(result.content).toContain(">alpha</span>");
      },
    );
  });

  it("drops a word candidate that disagrees with a higher-priority reference before acceptance", async () => {
    resetBetterLyricsThrottleForTest();
    const lrclibStarted = makeDeferred<void>();
    const lrclibResponse = makeDeferred<Response>();
    const unisonStarted = makeDeferred<void>();
    const unisonResponse = makeDeferred<Response>();
    const neteasePayload = JSON.stringify({ lrc: { lyric: PARALLEL_REF_LRC } });
    await withFetchMock(
      async (url) => {
        if (url.includes("/api/search/get")) {
          return new Response(NETEASE_SEARCH_BODY, { status: 200 });
        }
        if (url.includes("/api/song/lyric/v1")) {
          return new Response(neteasePayload, { status: 200 });
        }
        if (isLrclibRequest(url)) {
          lrclibStarted.resolve();
          return lrclibResponse.promise;
        }
        if (url.includes("unison.betterlyrics.org")) {
          unisonStarted.resolve();
          return unisonResponse.promise;
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const lookup = lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        await Promise.all([lrclibStarted.promise, unisonStarted.promise]);
        unisonResponse.resolve(new Response(PARALLEL_UNISON_WORD_BODY, { status: 200 }));
        await flushMicrotasks();
        lrclibResponse.resolve(lrclibSyncedResponse(PARALLEL_WRONG_REF_LRC));
        const result = await lookup;
        expect(result.source).toBe("lrclib");
        expect(result.level).toBe("line");
        expect(result.content).toContain("wrong line one");
      },
    );
  });

  it("starts BetterLyrics once timed reference arrives late from NhacCuaTui", async () => {
    resetBetterLyricsThrottleForTest();
    const nctKey = "nctkey";
    const timedUrl = "https://cdn.nct.test/timed.hex";
    const nctStarted = makeDeferred<void>();
    const nctResponse = makeDeferred<Response>();
    const betterStarted = makeDeferred<void>();
    const betterResponse = makeDeferred<Response>();
    let betterRequests = 0;
    const plainLyrics = PARALLEL_REF_LRC.split("\n")
      .map((line) => line.replace(/^\[[^\]]+\]/u, ""))
      .join("\n");
    await withFetchMock(
      async (url) => {
        if (isLrclibRequest(url)) {
          return new Response(JSON.stringify({ plainLyrics }), { status: 200 });
        }
        if (url.includes("nhaccuatui.com/search")) {
          nctStarted.resolve();
          return nctResponse.promise;
        }
        if (url.includes("nhaccuatui.com/song/")) {
          return new Response(nctDetailPage(nctKey, timedUrl), { status: 200 });
        }
        if (url === timedUrl) {
          return new Response(nctEncryptedLrc(PARALLEL_REF_LRC), { status: 200 });
        }
        if (url.includes("api.betterlyrics.org")) {
          betterRequests += 1;
          betterStarted.resolve();
          return betterResponse.promise;
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const lookup = lookupBestLyrics("Test Artist", "Test Song", "Test Album", 200);
        await nctStarted.promise;
        await flushMicrotasks();
        expect(betterRequests).toBe(0);
        nctResponse.resolve(
          new Response(nctSearchPage(nctKey, "Test Song", "Test Artist", 200), { status: 200 }),
        );
        await betterStarted.promise;
        betterResponse.resolve(new Response(PARALLEL_BETTER_WORD_BODY, { status: 200 }));
        const result = await lookup;
        expect(result.source).toBe("betterlyrics");
        expect(result.level).toBe("word");
        expect(betterRequests).toBe(1);
      },
    );
    resetBetterLyricsThrottleForTest();
  });

  it("promotes a late BetterLyrics line TTML over a delivered LRC fallback", async () => {
    resetBetterLyricsThrottleForTest();
    const betterStarted = makeDeferred<void>();
    const betterResponse = makeDeferred<Response>();
    const upgraded = makeDeferred<{
      readonly source: string | null;
      readonly level: string;
      readonly extension: string | null;
    }>();
    let upgrades = 0;
    await withFetchMock(
      async (url) => {
        if (isLrclibRequest(url)) return lrclibSyncedResponse();
        if (url.includes("api.betterlyrics.org")) {
          betterStarted.resolve();
          return betterResponse.promise;
        }
        return new Response("not found", { status: 404 });
      },
      async () => {
        const initial = await lookupBestLyrics(
          "Test Artist",
          "Test Song",
          "Test Album",
          200,
          undefined,
          {
            graceMs: 0,
            totalBudgetMs: 5_000,
            onUpgrade: (result) => {
              upgrades += 1;
              upgraded.resolve({
                source: result.source,
                level: result.level,
                extension: result.extension,
              });
            },
          },
        );
        expect(initial.source).toBe("lrclib");
        expect(initial.level).toBe("line");
        await betterStarted.promise;
        betterResponse.resolve(
          new Response(JSON.stringify({ ttml: PARALLEL_LINE_TTML }), { status: 200 }),
        );
        expect(await upgraded.promise).toEqual({
          source: "betterlyrics",
          level: "line",
          extension: ".ttml",
        });
        await flushMicrotasks();
        expect(upgrades).toBe(1);
      },
    );
    resetBetterLyricsThrottleForTest();
  });

  it("bounds concurrent outbound provider requests with an env limit", async () => {
    resetBetterLyricsThrottleForTest();
    const previousLimit = process.env.GRACE_LYRICS_MAX_CONCURRENT_REQUESTS;
    process.env.GRACE_LYRICS_MAX_CONCURRENT_REQUESTS = "1";
    try {
      let calls = 0;
      let active = 0;
      let maxConcurrent = 0;
      const firstStarted = makeDeferred<void>();
      const firstResponse = makeDeferred<Response>();
      await withFetchMock(
        async () => {
          calls += 1;
          active += 1;
          maxConcurrent = Math.max(maxConcurrent, active);
          if (calls === 1) {
            firstStarted.resolve();
            try {
              return await firstResponse.promise;
            } finally {
              active -= 1;
            }
          }
          active -= 1;
          return new Response("not found", { status: 404 });
        },
        async () => {
          const first = lookupBestLyrics(
            "Request Limit Artist",
            "Request Limit Song",
            "Request Limit Album",
            200,
            undefined,
            { graceMs: 0, totalBudgetMs: 1_000 },
          );
          const second = lookupBestLyrics(
            "Request Limit Artist Two",
            "Request Limit Song Two",
            "Request Limit Album Two",
            200,
            undefined,
            { graceMs: 0, totalBudgetMs: 1_000 },
          );
          await firstStarted.promise;
          await flushMicrotasks();
          expect(calls).toBe(1);
          firstResponse.resolve(new Response("not found", { status: 404 }));
          const [firstResult, secondResult] = await Promise.all([first, second]);
          expect(firstResult.level).toBe("none");
          expect(secondResult.level).toBe("none");
          expect(maxConcurrent).toBe(1);
        },
      );
    } finally {
      if (previousLimit === undefined) delete process.env.GRACE_LYRICS_MAX_CONCURRENT_REQUESTS;
      else process.env.GRACE_LYRICS_MAX_CONCURRENT_REQUESTS = previousLimit;
      resetBetterLyricsThrottleForTest();
    }
  });

  it("bounds concurrent lookup sessions and holds the slot through background upgrades", async () => {
    resetBetterLyricsThrottleForTest();
    const previousLimit = process.env.GRACE_LYRICS_MAX_CONCURRENT_LOOKUPS;
    process.env.GRACE_LYRICS_MAX_CONCURRENT_LOOKUPS = "1";
    const betterStarted = makeDeferred<void>();
    const betterResponse = makeDeferred<Response>();
    const upgraded = makeDeferred<void>();
    try {
      await withFetchMock(
        async (url) => {
          if (isLrclibRequest(url)) return lrclibSyncedResponse();
          if (url.includes("api.betterlyrics.org")) {
            betterStarted.resolve();
            return betterResponse.promise;
          }
          return new Response("not found", { status: 404 });
        },
        async (requests) => {
          const first = await lookupBestLyrics(
            "Lookup Limit Artist",
            "Lookup Limit Song",
            "Lookup Limit Album",
            200,
            undefined,
            {
              graceMs: 0,
              totalBudgetMs: 2_000,
              onUpgrade: () => upgraded.resolve(),
            },
          );
          expect(first.source).toBe("lrclib");
          expect(first.level).toBe("line");
          await betterStarted.promise;
          const requestsWhileBackground = requests.length;
          const secondLookup = lookupBestLyrics(
            "Lookup Limit Artist Two",
            "Lookup Limit Song Two",
            "Lookup Limit Album Two",
            200,
            undefined,
            { graceMs: 0, totalBudgetMs: 1_000 },
          );
          await flushMicrotasks();
          expect(requests.length).toBe(requestsWhileBackground);
          betterResponse.resolve(new Response(PARALLEL_BETTER_WORD_BODY, { status: 200 }));
          await upgraded.promise;
          const second = await secondLookup;
          expect(second.source).toBe("lrclib");
          expect(second.level).toBe("line");
          expect(requests.length).toBeGreaterThan(requestsWhileBackground);
          expect(requests.filter(isLrclibRequest)).toHaveLength(2);
        },
      );
    } finally {
      if (previousLimit === undefined) delete process.env.GRACE_LYRICS_MAX_CONCURRENT_LOOKUPS;
      else process.env.GRACE_LYRICS_MAX_CONCURRENT_LOOKUPS = previousLimit;
      resetBetterLyricsThrottleForTest();
    }
  });

  it("skips all outbound requests when GRACE_LYRICS_LOOKUP_DISABLED is set", async () => {
    resetBetterLyricsThrottleForTest();
    const previousDisabled = process.env.GRACE_LYRICS_LOOKUP_DISABLED;
    process.env.GRACE_LYRICS_LOOKUP_DISABLED = "1";
    try {
      let fetchCalls = 0;
      await withFetchMock(
        async () => {
          fetchCalls += 1;
          return new Response("not found", { status: 404 });
        },
        async () => {
          const parallel = await lookupBestLyrics(
            "Disabled Artist",
            "Disabled Song",
            "Disabled Album",
            200,
          );
          const sequential = await lookupBestLyrics(
            "Disabled Artist",
            "Disabled Song",
            "Disabled Album",
            200,
            undefined,
            { mode: "sequential" },
          );
          expect(parallel.level).toBe("none");
          expect(sequential.level).toBe("none");
          expect(fetchCalls).toBe(0);
        },
      );
    } finally {
      if (previousDisabled === undefined) delete process.env.GRACE_LYRICS_LOOKUP_DISABLED;
      else process.env.GRACE_LYRICS_LOOKUP_DISABLED = previousDisabled;
      resetBetterLyricsThrottleForTest();
    }
  });

  it("fixSpaces and uncensor preserve exact parity across timed, untimed, eLRC, Unicode, and censored inputs", () => {
    interface RefLine {
      readonly start: number;
      readonly end: number;
      readonly text: string;
      readonly cues: Array<{ readonly start: number; readonly end: number; readonly word: string }>;
    }
    type RefLyrics = ReadonlyArray<RefLine> | string | null;

    const parseStampMs = (mins: string, secs: string): number =>
      Math.round(
        (Number.parseInt(mins, 10) * 60 + Number.parseFloat(secs.replace(":", "."))) * 1_000,
      );
    const parseTtmlClockMs = (raw: string): number => {
      const parts = raw.trim().split(":");
      if (parts.length === 3) {
        return Math.round(
          (Number.parseInt(parts[0]!, 10) * 3_600 +
            Number.parseInt(parts[1]!, 10) * 60 +
            Number.parseFloat(parts[2]!)) *
            1_000,
        );
      }
      if (parts.length === 2) {
        return Math.round(
          (Number.parseInt(parts[0]!, 10) * 60 + Number.parseFloat(parts[1]!)) * 1_000,
        );
      }
      return Math.round(Number.parseFloat(raw) * 1_000);
    };
    const isTimedRef = (ref: RefLyrics): boolean =>
      Array.isArray(ref) && ref.some((l) => l.start > 0);
    const STAMP_RE = /[[<](\d+):(\d+(?:[.:]\d+)?)[\]>]|\bbegin="([^"]+)"/gu;
    const JOIN_RE = new RegExp(
      String.raw`(?<=[A-Za-z\u00c0-\u024f'])(<\d+:\d+[.:]\d+>|<\/span><span\b[^>]*>)(?=[A-Za-z\u00c0-\u024f])`,
      "gu",
    );
    const refFixSpaces = (text: string, reference: RefLyrics): string => {
      const joins = [...text.matchAll(JOIN_RE)];
      if (joins.length === 0 || !reference) return text;
      const stamps: Array<readonly [number, number]> = [];
      for (const m of text.matchAll(STAMP_RE)) {
        const ms = m[3] ? parseTtmlClockMs(m[3]) : parseStampMs(m[1]!, m[2]!);
        stamps.push([m.index ?? 0, ms]);
      }
      const timed = isTimedRef(reference);
      let out = "";
      let last = 0;
      for (const m of joins) {
        const pos = m.index ?? 0;
        const left = /[A-Za-z\u00c0-\u024f']+$/u.exec(text.slice(0, pos));
        const right = /^[A-Za-z\u00c0-\u024f']+/u.exec(text.slice(pos + m[0].length));
        if (!left || !right) continue;
        let ms: number | null = null;
        for (const [p, t] of stamps) {
          if (p < pos) ms = t;
          else break;
        }
        const near =
          timed && Array.isArray(reference) && ms !== null
            ? reference
                .filter((l) => l.start - 2_000 <= ms! && ms! <= l.end + 2_000)
                .map((l) => l.text)
                .join(" ")
            : typeof reference === "string"
              ? reference
              : reference.map((l) => l.text).join("\n");
        const seen = (near.replaceAll("’", "'").match(/[A-Za-z\u00c0-\u024f']+/gu) ?? []).map((w) =>
          w.toLowerCase(),
        );
        const a = left[0].toLowerCase();
        const b = right[0].toLowerCase();
        if (seen.includes(a + b)) continue;
        let adjacent = false;
        for (let i = 0; i + 1 < seen.length; i++) {
          if (seen[i] === a && seen[i + 1] === b) {
            adjacent = true;
            break;
          }
        }
        if (!adjacent) continue;
        const at = pos + (m[1]!.startsWith("</span>") ? "</span>".length : 0);
        out += `${text.slice(last, at)} `;
        last = at;
      }
      return out + text.slice(last);
    };

    const timedRef: ReadonlyArray<RefLine> = [
      { start: 10_000, end: 12_000, text: "I wanna hold you tight", cues: [] },
      { start: 12_100, end: 14_000, text: "Some one or someone else", cues: [] },
      { start: 14_500, end: 16_000, text: "...", cues: [] }, // punctuation-only line between two real lines
      { start: 16_100, end: 18_000, text: "Café résumé naïve don’t stop", cues: [] },
      { start: 50_000, end: 52_000, text: "Far away later", cues: [] },
      { start: 11_000, end: 13_000, text: "Out of order overlap", cues: [] },
    ];
    const untimedArrayRef: ReadonlyArray<RefLine> = [
      { start: 0, end: 0, text: "Hello world tonight", cues: [] },
      { start: 0, end: 0, text: "", cues: [] },
      { start: 0, end: 0, text: "Don’t break apart", cues: [] },
      { start: 0, end: 0, text: "Über cool café", cues: [] },
    ];
    const untimedStringRef =
      "Hello world tonight\nDon't stop believing\nSome one\nSomeone\nCafé résumé";

    const ttmlInput = [
      "<tt><body><div>",
      // Before first stamp (currentMs === null)
      "<p><span>Hello</span><span>world</span></p>",
      '<p begin="00:10.000" end="00:12.000"><span begin="00:10.000" end="00:10.500">I</span><span begin="00:10.500" end="00:11.000">wan</span><span begin="00:11.000" end="00:11.500">na</span><span begin="00:11.500" end="00:11.800">hold</span><span begin="00:11.800" end="00:12.000">you</span></p>',
      // Compound word "someone" present in reference -> must NOT insert space between "some" and "one"
      '<p begin="00:12.200" end="00:14.000"><span begin="00:12.200" end="00:12.800">some</span><span begin="00:12.800" end="00:13.200">one</span><span begin="00:13.200" end="00:13.500">else</span></p>',
      // Cross-line adjacency across punctuation-only line ("else" -> "Café"), Unicode + apostrophe
      '<p begin="00:15.900" end="00:18.000"><span begin="00:15.900" end="00:16.500">else</span><span begin="00:16.500" end="00:17.000">Café</span><span begin="00:17.000" end="00:17.300">résumé</span><span begin="00:17.300" end="00:17.600">don\'t</span><span begin="00:17.600" end="00:18.000">stop</span></p>',
      // Exact window gap (no active lines at 30s)
      '<p begin="00:30.000" end="00:32.000"><span begin="00:30.000" end="00:31.000">Far</span><span begin="00:31.000" end="00:32.000">away</span></p>',
      // Later window
      '<p begin="00:50.500" end="00:52.000"><span begin="00:50.500" end="00:51.000">Far</span><span begin="00:51.000" end="00:51.500">away</span><span begin="00:51.500" end="00:52.000">later</span></p>',
      "</div></body></tt>",
    ].join("\n");

    const elrcInput = [
      "[00:10.00]<00:10.00>I<00:10.20>wanna<00:10.50>hold<00:10.80>you<00:11.00>tight",
      "[00:16.10]<00:16.10>Café<00:16.40>résumé<00:16.80>naïve<00:17.20>don't<00:17.50>stop",
      "[00:50.00]<00:50.00>Far<00:50:40>away<00:50.80>later",
    ].join("\n");

    const noJoins = "<p><span>Hello</span> <span>world</span></p>";

    for (const input of [ttmlInput, elrcInput, noJoins, ""]) {
      for (const ref of [timedRef, untimedArrayRef, untimedStringRef, null, "", []]) {
        expect(fixSpaces(input, ref)).toBe(refFixSpaces(input, ref));
      }
    }

    // Specific behavioral checks for fixSpaces
    expect(fixSpaces(elrcInput, timedRef)).toContain(
      "[00:10.00]<00:10.00>I <00:10.20>wanna <00:10.50>hold <00:10.80>you <00:11.00>tight",
    );
    expect(fixSpaces(ttmlInput, timedRef)).toContain(
      'some</span><span begin="00:12.800" end="00:13.200">one</span>',
    );
    expect(fixSpaces(ttmlInput, timedRef)).toContain('else</span> <span begin="00:16.500"');

    // uncensor fast path (no asterisk) and censored cases
    expect(uncensor(ttmlInput, timedRef)).toBe(ttmlInput);
    expect(uncensor(elrcInput, timedRef)).toBe(elrcInput);
    expect(uncensor("", timedRef)).toBe("");
    expect(uncensor("f**k this sh*t", null)).toBe("fuck this shit");
    expect(
      uncensor("[00:10.00]what the f**k", [
        { start: 10_000, end: 12_000, text: "what the fuck", cues: [] },
      ]),
    ).toBe("[00:10.00]what the fuck");
    expect(
      uncensor("[00:10.00]my h**rt aches", [
        { start: 10_000, end: 12_000, text: "my heart aches", cues: [] },
      ]),
    ).toBe("[00:10.00]my heart aches");
    expect(
      uncensor("[00:10.00]lone *", [{ start: 10_000, end: 12_000, text: "lone star", cues: [] }]),
    ).toBe("[00:10.00]lone *");
  });
});

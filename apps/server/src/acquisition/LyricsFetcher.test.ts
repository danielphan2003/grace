import { describe, expect, it } from "bun:test";
import * as NodeZlib from "node:zlib";

import {
  cleanTitle,
  decryptKrc,
  lookupBestLyrics,
  decryptQrc,
  decryptQrcBytes,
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
});

import { describe, expect, it } from "bun:test";
import * as NodeZlib from "node:zlib";

import {
  cleanTitle,
  decryptKrc,
  pinyinVariants,
  sameSong,
  stripCjkSubtitle,
  unwatermark,
} from "./LyricsFetcher.ts";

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
});

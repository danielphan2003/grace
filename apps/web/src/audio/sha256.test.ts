import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  resetSha256FallbackCacheForTests,
  sha256FallbackHex,
  sha256Hex,
  sha256PureJsHex,
} from "./sha256.ts";

const utf8 = new TextEncoder();

const secureDigestHex = async (bytes: Uint8Array): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetSha256FallbackCacheForTests();
});

describe("SHA-256 local fallback", () => {
  it("matches NIST vectors and WebCrypto across block and WASM chunk boundaries", async () => {
    const vectors: ReadonlyArray<readonly [string, string]> = [
      ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
      ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
      [
        "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
      ],
    ];
    for (const [text, expected] of vectors) {
      const bytes = utf8.encode(text);
      expect(sha256PureJsHex(bytes)).toBe(expected);
      expect(sha256FallbackHex(bytes)).toBe(expected);
      expect(await sha256Hex(bytes)).toBe(expected);
    }

    for (const length of [1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 70_000]) {
      const base = new Uint8Array(length + 3);
      for (let i = 0; i < length; i += 1) {
        base[i + 3] = (i * 31 + 7) & 0xff;
      }
      const bytes = base.subarray(3);
      const expected = await secureDigestHex(bytes);
      expect(sha256PureJsHex(bytes)).toBe(expected);
      expect(sha256FallbackHex(bytes)).toBe(expected);
    }
  });

  it("falls back to pure JS when WebAssembly cannot compile or execute", () => {
    const bytes = utf8.encode("fallback");
    const expected = sha256PureJsHex(bytes);

    resetSha256FallbackCacheForTests();
    vi.stubGlobal("WebAssembly", {
      Module: function BlockedModule(): never {
        throw new Error("WebAssembly blocked");
      },
      Instance: function EmptyInstance() {},
    });
    expect(sha256FallbackHex(bytes)).toBe(expected);

    vi.unstubAllGlobals();
    resetSha256FallbackCacheForTests();
    class FailingInstance {
      readonly exports = {
        memory: { buffer: new ArrayBuffer(131_072) },
        __heap_base: 0,
        sha256_init: () => undefined,
        sha256_update: () => {
          throw new Error("WASM trap");
        },
        sha256_final: () => undefined,
      };
    }
    vi.stubGlobal("WebAssembly", {
      Module: function EmptyModule() {},
      Instance: FailingInstance,
    });
    expect(sha256FallbackHex(bytes)).toBe(expected);
    expect(sha256FallbackHex(bytes)).toBe(expected);
  });

  it("uses the local fallback when WebCrypto rejects or is unavailable", async () => {
    const bytes = utf8.encode("digest-rejects");
    const expected = await secureDigestHex(bytes);
    const digestSpy = vi
      .spyOn(crypto.subtle, "digest")
      .mockRejectedValueOnce(new Error("unavailable"));
    try {
      expect(await sha256Hex(bytes)).toBe(expected);
      expect(digestSpy).toHaveBeenCalledTimes(1);
    } finally {
      digestSpy.mockRestore();
    }

    vi.stubGlobal("crypto", undefined);
    expect(await sha256Hex(bytes)).toBe(expected);
  });
});

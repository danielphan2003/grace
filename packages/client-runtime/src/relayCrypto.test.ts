import { describe, expect, it, vi } from "vite-plus/test";
import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  bytesToHex,
  chacha20Poly1305Decrypt,
  chacha20Poly1305Encrypt,
  createLengthPrefixedDecoder,
  ctEqual,
  decryptRelayFrame,
  decryptRelayFrameAsync,
  deriveRelayKeys,
  encodeLengthPrefixedFrame,
  encryptRelayFrame,
  encryptRelayFrameAsync,
  encryptRelayFrameForVersion,
  generateRelayKey,
  hmacSha256,
  registerNativeAesGcmBackend,
  RELAY_FRAME_VERSION,
  RELAY_FRAME_VERSION_V2,
  sha256,
  supportsAsyncAesGcm,
  supportsSyncAesGcm,
  utf8Decode,
  utf8Encode,
  type NativeAesGcmBackend,
} from "./relayCrypto.ts";

const makeFakeSyncAesBackend = (): NativeAesGcmBackend => ({
  encrypt(key, nonce, plaintext, aad) {
    const out = new Uint8Array(plaintext.length + 16);
    for (let i = 0; i < plaintext.length; i += 1) {
      out[i] =
        plaintext[i]! ^ key[i % key.length]! ^ nonce[i % nonce.length]! ^ aad[i % aad.length]!;
    }
    for (let i = 0; i < 16; i += 1) {
      out[plaintext.length + i] = key[i]! ^ nonce[i]! ^ aad[i % aad.length]!;
    }
    return out;
  },
  decrypt(key, nonce, ciphertextWithTag, aad) {
    const plaintextLen = ciphertextWithTag.length - 16;
    if (plaintextLen < 0) throw new Error("Invalid ciphertext");
    for (let i = 0; i < 16; i += 1) {
      const expected = key[i]! ^ nonce[i]! ^ aad[i % aad.length]!;
      if (ciphertextWithTag[plaintextLen + i] !== expected) throw new Error("Invalid tag");
    }
    const out = new Uint8Array(plaintextLen);
    for (let i = 0; i < plaintextLen; i += 1) {
      out[i] =
        ciphertextWithTag[i]! ^
        key[i % key.length]! ^
        nonce[i % nonce.length]! ^
        aad[i % aad.length]!;
    }
    return out;
  },
});

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  const clean = hex.replace(/\s+/gu, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
};

describe("relayCrypto", () => {
  it("matches FIPS 180-4 SHA-256 test vectors", () => {
    expect(bytesToHex(sha256(utf8Encode("")))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(bytesToHex(sha256(utf8Encode("abc")))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(
      bytesToHex(sha256(utf8Encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))),
    ).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
  });

  it("matches RFC 4231 HMAC-SHA256 test vectors", () => {
    expect(bytesToHex(hmacSha256(new Uint8Array(20).fill(0x0b), utf8Encode("Hi There")))).toBe(
      "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
    );

    expect(
      bytesToHex(hmacSha256(utf8Encode("Jefe"), utf8Encode("what do ya want for nothing?"))),
    ).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");

    expect(
      bytesToHex(
        hmacSha256(
          new Uint8Array(131).fill(0xaa),
          utf8Encode("Test Using Larger Than Block-Size Key - Hash Key First"),
        ),
      ),
    ).toBe("60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54");
  });

  it("matches RFC 8439 Section 2.8.2 ChaCha20-Poly1305 AEAD test vector", () => {
    const key = hexToBytes("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
    const nonce = hexToBytes("070000004041424344454647");
    const aad = hexToBytes("50515253c0c1c2c3c4c5c6c7");
    const plaintext = utf8Encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
    const expectedCiphertext = hexToBytes(
      "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6" +
        "3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36" +
        "92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
        "3ff4def08e4b7a9de576d26586cec64b6116",
    );
    const expectedTag = hexToBytes("1ae10b594f09e26a7e902ecbd0600691");

    const sealed = chacha20Poly1305Encrypt(key, nonce, plaintext, aad);
    expect(bytesToHex(sealed.subarray(0, plaintext.length))).toBe(bytesToHex(expectedCiphertext));
    expect(bytesToHex(sealed.subarray(plaintext.length))).toBe(bytesToHex(expectedTag));

    const decrypted = chacha20Poly1305Decrypt(key, nonce, sealed, aad);
    expect(utf8Decode(decrypted)).toBe(utf8Decode(plaintext));
  });

  it("rejects tampered ciphertext, tag, nonce, aad, and truncated inputs", () => {
    const key = new Uint8Array(32).fill(0x42);
    const nonce = new Uint8Array(12).fill(0x11);
    const aad = utf8Encode("grace-relay-v1|req");
    const plaintext = utf8Encode('{"method":"GET","path":"/api/stats"}');

    const sealed = chacha20Poly1305Encrypt(key, nonce, plaintext, aad);

    const badCipher = new Uint8Array(sealed);
    badCipher[0] = (badCipher[0] ?? 0) ^ 0x01;
    expect(() => chacha20Poly1305Decrypt(key, nonce, badCipher, aad)).toThrow(
      "Relay decryption failed",
    );

    const badTag = new Uint8Array(sealed);
    badTag[badTag.length - 1] = (badTag[badTag.length - 1] ?? 0) ^ 0x80;
    expect(() => chacha20Poly1305Decrypt(key, nonce, badTag, aad)).toThrow(
      "Relay decryption failed",
    );

    const badNonce = new Uint8Array(nonce);
    badNonce[0] = (badNonce[0] ?? 0) ^ 0x02;
    expect(() => chacha20Poly1305Decrypt(key, badNonce, sealed, aad)).toThrow(
      "Relay decryption failed",
    );

    expect(() =>
      chacha20Poly1305Decrypt(key, nonce, sealed, utf8Encode("grace-relay-v1|res-head")),
    ).toThrow("Relay decryption failed");

    const wrongKey = new Uint8Array(32).fill(0x43);
    expect(() => chacha20Poly1305Decrypt(wrongKey, nonce, sealed, aad)).toThrow(
      "Relay decryption failed",
    );

    expect(() => chacha20Poly1305Decrypt(key, nonce, sealed.subarray(0, 15), aad)).toThrow(
      "Relay decryption failed",
    );
  });

  it("generates and derives separated relay keys and fingerprints", () => {
    const deterministicKey = generateRelayKey((len) => {
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) out[i] = i + 1;
      return out;
    });
    expect(deterministicKey).toHaveLength(43);
    expect(deterministicKey.includes("=")).toBe(false);

    const keys = deriveRelayKeys(deterministicKey);
    expect(keys.rootKey).toHaveLength(32);
    expect(keys.encKey).toHaveLength(32);
    expect(keys.nodeAuthProof).toMatch(/^[0-9a-f]{64}$/u);
    expect(keys.clientAuthProof).toMatch(/^[0-9a-f]{64}$/u);
    expect(keys.keyFingerprint).toMatch(/^[0-9a-f]{16}$/u);
    expect(keys.nodeAuthProof).not.toBe(keys.clientAuthProof);
    expect(keys.nodeAuthProof).not.toBe(bytesToHex(keys.encKey));
    expect(keys.clientAuthProof).not.toBe(bytesToHex(keys.encKey));

    expect(deriveRelayKeys(deterministicKey)).toEqual(keys);
    expect(() => deriveRelayKeys("short")).toThrow("Invalid relay root key");
  });

  it("encrypts and decrypts versioned relay frames and enforces context and version", () => {
    const key = generateRelayKey((len) => new Uint8Array(len).fill(7));
    const { encKey } = deriveRelayKeys(key);
    const nonce = new Uint8Array(12).fill(9);
    const payload = utf8Encode("hello relay frame");

    const frame = encryptRelayFrame(encKey, payload, "res-chunk:0", nonce);
    expect(frame[0]).toBe(RELAY_FRAME_VERSION);
    expect(frame.length).toBe(1 + 12 + payload.length + 16);

    const opened = decryptRelayFrame(encKey, frame, "res-chunk:0");
    expect(utf8Decode(opened)).toBe("hello relay frame");

    expect(() => decryptRelayFrame(encKey, frame, "res-chunk:1")).toThrow(
      "Relay decryption failed",
    );

    const wrongVersion = new Uint8Array(frame);
    wrongVersion[0] = 0x02;
    expect(() => decryptRelayFrame(encKey, wrongVersion, "res-chunk:0")).toThrow(
      "Relay decryption failed",
    );

    expect(() => decryptRelayFrame(encKey, frame.subarray(0, 28), "res-chunk:0")).toThrow(
      "Relay decryption failed",
    );
  });

  it("handles length-prefixed framing across arbitrary byte boundaries", () => {
    const f1 = utf8Encode("frame-one");
    const f2 = new Uint8Array(0);
    const f3 = new Uint8Array(512).fill(0xab);

    const p1 = encodeLengthPrefixedFrame(f1);
    const p2 = encodeLengthPrefixedFrame(f2);
    const p3 = encodeLengthPrefixedFrame(f3);

    const wire = new Uint8Array(p1.length + p2.length + p3.length);
    wire.set(p1, 0);
    wire.set(p2, p1.length);
    wire.set(p3, p1.length + p2.length);

    const decoder = createLengthPrefixedDecoder();
    const collected: Array<Uint8Array> = [];
    for (let i = 0; i < wire.length; i += 3) {
      const slice = wire.subarray(i, Math.min(i + 3, wire.length));
      for (const frame of decoder.push(slice)) {
        collected.push(frame);
      }
    }

    expect(decoder.pendingBytes).toBe(0);
    expect(collected).toHaveLength(3);
    expect(utf8Decode(collected[0]!)).toBe("frame-one");
    expect(collected[1]!).toHaveLength(0);
    expect(ctEqual(collected[2]!, f3)).toBe(true);

    decoder.push(new Uint8Array([0, 0, 0, 10, 1, 2]));
    expect(decoder.pendingBytes).toBe(6);
  });

  it("round-trips UTF-8, base64, and base64url encodings", () => {
    const text = "Grace 音楽 🎵 café";
    expect(utf8Decode(utf8Encode(text))).toBe(text);

    const sample = utf8Encode(text);
    expect(ctEqual(base64ToBytes(bytesToBase64(sample)), sample)).toBe(true);
    expect(ctEqual(base64UrlToBytes(bytesToBase64Url(sample)), sample)).toBe(true);
  });

  it("rejects invalid base64 input identically for base64 and base64url helpers", () => {
    const decodeBoth = (input: string) => {
      expect(() => base64ToBytes(input)).toThrow();
      expect(() => base64UrlToBytes(input)).toThrow();
    };
    expect(() => base64ToBytes("YQ===")).toThrow("Invalid base64 encoding");
    expect(() => base64UrlToBytes("YQ===")).toThrow("Invalid base64 encoding");
    expect(() => base64ToBytes("A")).toThrow("Invalid base64 encoding");
    expect(() => base64UrlToBytes("AAAAA")).toThrow("Invalid base64 encoding");
    decodeBoth("YQ=A");
    decodeBoth("Y Q==");
    decodeBoth("YQ!!");
    decodeBoth("éQ");
    decodeBoth("YQ\u0000");
    expect(base64ToBytes("  YQ==\n").length).toBe(1);
    expect(base64UrlToBytes("-_8").length).toBe(2);
    expect(ctEqual(base64ToBytes("+/8="), base64UrlToBytes("-_8"))).toBe(true);
    expect(base64ToBytes("YR").length).toBe(1);
  });

  it("decodes length-prefixed frames across 1-byte and 1KB chunks and rejects oversized frames", () => {
    const payloads: Array<Uint8Array> = [];
    for (let i = 0; i < 32; i += 1) {
      payloads.push(new Uint8Array(i === 0 ? 0 : 128 + i).fill(i & 0xff));
    }
    const encoded = payloads.map((payload) => encodeLengthPrefixedFrame(payload));
    const totalLength = encoded.reduce((sum, part) => sum + part.length, 0);
    const wire = new Uint8Array(totalLength);
    let offset = 0;
    for (const part of encoded) {
      wire.set(part, offset);
      offset += part.length;
    }

    const byteDecoder = createLengthPrefixedDecoder();
    const oneByteFrames: Array<Uint8Array> = [];
    for (let i = 0; i < wire.length; i += 1) {
      for (const frame of byteDecoder.push(wire.subarray(i, i + 1))) {
        oneByteFrames.push(frame);
      }
    }
    expect(byteDecoder.pendingBytes).toBe(0);
    expect(oneByteFrames).toHaveLength(payloads.length);
    for (let i = 0; i < payloads.length; i += 1) {
      expect(ctEqual(oneByteFrames[i]!, payloads[i]!)).toBe(true);
    }

    const chunkedDecoder = createLengthPrefixedDecoder();
    const chunkedFrames: Array<Uint8Array> = [];
    for (let i = 0; i < wire.length; i += 1024) {
      for (const frame of chunkedDecoder.push(wire.subarray(i, Math.min(i + 1024, wire.length)))) {
        chunkedFrames.push(frame);
      }
    }
    expect(chunkedDecoder.pendingBytes).toBe(0);
    expect(chunkedFrames).toHaveLength(payloads.length);
    for (let i = 0; i < payloads.length; i += 1) {
      expect(ctEqual(chunkedFrames[i]!, payloads[i]!)).toBe(true);
    }

    const emptyDecoder = createLengthPrefixedDecoder();
    expect(emptyDecoder.push(new Uint8Array(0))).toEqual([]);
    const oversized = new Uint8Array([0x7f, 0xff, 0xff, 0xff]);
    expect(() => emptyDecoder.push(oversized)).toThrow("Relay stream frame exceeds maximum size");
  });

  it("tracks native sync AES-GCM availability and decrypts v1 and v2 frames seamlessly", () => {
    const key = generateRelayKey((len) => new Uint8Array(len).fill(17));
    const { encKey } = deriveRelayKeys(key);
    const nonce = new Uint8Array(12).fill(4);
    const payload = utf8Encode("sync aes-gcm v2 frame");
    const v1Frame = encryptRelayFrame(encKey, payload, "ws-n2c", nonce);

    expect(supportsSyncAesGcm()).toBe(false);
    let v2Frame: Uint8Array<ArrayBuffer>;
    try {
      registerNativeAesGcmBackend(makeFakeSyncAesBackend());
      expect(supportsSyncAesGcm()).toBe(true);
      v2Frame = encryptRelayFrameForVersion(
        encKey,
        payload,
        "ws-n2c",
        RELAY_FRAME_VERSION_V2,
        nonce,
      );
      expect(v2Frame[0]).toBe(RELAY_FRAME_VERSION_V2);
      expect(utf8Decode(decryptRelayFrame(encKey, v2Frame, "ws-n2c"))).toBe(
        "sync aes-gcm v2 frame",
      );
      expect(utf8Decode(decryptRelayFrame(encKey, v1Frame, "ws-n2c"))).toBe(
        "sync aes-gcm v2 frame",
      );

      const tampered = new Uint8Array(v2Frame);
      tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0x01;
      expect(() => decryptRelayFrame(encKey, tampered, "ws-n2c")).toThrow(
        "Relay decryption failed",
      );
    } finally {
      registerNativeAesGcmBackend(undefined);
    }
    expect(supportsSyncAesGcm()).toBe(false);
    expect(() => decryptRelayFrame(encKey, v2Frame!, "ws-n2c")).toThrow("Relay decryption failed");
  });

  it("uses btoa/atob fast paths when Buffer is absent and preserves base64 semantics", () => {
    const sample = new Uint8Array(70_000);
    for (let i = 0; i < sample.length; i += 1) {
      sample[i] = (i * 31 + 7) & 0xff;
    }
    const expectedStd = bytesToBase64(sample);
    const expectedUrl = bytesToBase64Url(sample);
    expect(expectedStd).toMatch(/[+/]/u);
    expect(expectedUrl).not.toContain("+");
    expect(expectedUrl).not.toContain("/");
    expect(expectedUrl).not.toContain("=");

    const globals = globalThis as unknown as {
      Buffer?: unknown;
      btoa?: unknown;
      atob?: unknown;
    };
    const savedBuffer = globals.Buffer;
    const savedBtoa = globals.btoa;
    const savedAtob = globals.atob;
    try {
      globals.Buffer = undefined;
      expect(bytesToBase64(sample)).toBe(expectedStd);
      expect(bytesToBase64Url(sample)).toBe(expectedUrl);
      expect(bytesToBase64(new Uint8Array(0))).toBe("");
      expect(ctEqual(base64ToBytes(expectedStd), sample)).toBe(true);
      expect(ctEqual(base64UrlToBytes(expectedUrl), sample)).toBe(true);
      expect(base64ToBytes("").length).toBe(0);
      expect(base64ToBytes(" AA== ").length).toBe(1);

      const edgeBytes = new Uint8Array([0xfb, 0xff, 0xbf, 0x00, 0x10]);
      const edgeUrl = bytesToBase64Url(edgeBytes);
      expect(edgeUrl).not.toContain("+");
      expect(edgeUrl).not.toContain("/");
      expect(edgeUrl).not.toContain("=");
      expect(ctEqual(base64UrlToBytes(edgeUrl), edgeBytes)).toBe(true);
      expect(ctEqual(base64ToBytes(edgeUrl), edgeBytes)).toBe(true);
      expect(ctEqual(base64ToBytes(bytesToBase64(edgeBytes)), edgeBytes)).toBe(true);

      expect(() => base64ToBytes("A")).toThrow("Invalid base64 encoding");
      expect(() => base64ToBytes("A===")).toThrow("Invalid base64 encoding");
      expect(() => base64ToBytes("AA=A")).toThrow("Invalid base64 character");
      expect(() => base64ToBytes("A A")).toThrow("Invalid base64 character");
      expect(() => base64ToBytes("!!!!")).toThrow("Invalid base64 character");

      globals.btoa = undefined;
      globals.atob = undefined;
      expect(bytesToBase64(sample)).toBe(expectedStd);
      expect(bytesToBase64Url(sample)).toBe(expectedUrl);
      expect(ctEqual(base64ToBytes(expectedStd), sample)).toBe(true);
      expect(() => base64ToBytes("A A")).toThrow("Invalid base64 character");
      expect(() => base64ToBytes("A")).toThrow("Invalid base64 encoding");
    } finally {
      globals.Buffer = savedBuffer;
      globals.btoa = savedBtoa;
      globals.atob = savedAtob;
    }
  });

  it("reports async AES-GCM support from native backends or WebCrypto", () => {
    expect(supportsSyncAesGcm()).toBe(false);
    expect(supportsAsyncAesGcm()).toBe(true);
    try {
      registerNativeAesGcmBackend(makeFakeSyncAesBackend());
      expect(supportsAsyncAesGcm()).toBe(true);
    } finally {
      registerNativeAesGcmBackend(undefined);
    }
    vi.stubGlobal("crypto", {
      getRandomValues: (arr: Uint8Array) => arr,
    });
    try {
      expect(supportsAsyncAesGcm()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("round-trips large relay frames identically across v1 ChaCha20-Poly1305 and v2 AES-GCM", async () => {
    const { encKey } = deriveRelayKeys(generateRelayKey((len) => new Uint8Array(len).fill(23)));
    for (const size of [16 * 1024, 128 * 1024, 1024 * 1024]) {
      const payload = new Uint8Array(size);
      for (let i = 0; i < size; i += 1) {
        payload[i] = (i * 29 + 3) & 0xff;
      }
      const nonce = new Uint8Array(12).fill(9);
      const v1Frame = encryptRelayFrame(encKey, payload, "ws-c2n", nonce);
      expect(v1Frame[0]).toBe(RELAY_FRAME_VERSION);
      expect(ctEqual(decryptRelayFrame(encKey, v1Frame, "ws-c2n"), payload)).toBe(true);

      const v2Frame = await encryptRelayFrameAsync(encKey, payload, "ws-c2n", nonce);
      expect(v2Frame[0]).toBe(RELAY_FRAME_VERSION_V2);
      expect(ctEqual(await decryptRelayFrameAsync(encKey, v2Frame, "ws-c2n"), payload)).toBe(true);

      const downgraded = new Uint8Array(v2Frame);
      downgraded[0] = RELAY_FRAME_VERSION;
      expect(() => decryptRelayFrame(encKey, downgraded, "ws-c2n")).toThrow(
        "Relay decryption failed",
      );
    }
  });

  it("encrypts and decrypts v2 AES-256-GCM relay frames via WebCrypto and rejects tampering", async () => {
    const key = generateRelayKey((len) => new Uint8Array(len).fill(11));
    const { encKey } = deriveRelayKeys(key);
    const nonce = new Uint8Array(12).fill(5);
    const payload = utf8Encode("hello hardware aes-256-gcm relay frame");

    const frame = await encryptRelayFrameAsync(encKey, payload, "res-chunk:0", nonce);
    expect(frame[0]).toBe(RELAY_FRAME_VERSION_V2);
    expect(frame.length).toBe(1 + 12 + payload.length + 16);

    const opened = await decryptRelayFrameAsync(encKey, frame, "res-chunk:0");
    expect(utf8Decode(opened)).toBe("hello hardware aes-256-gcm relay frame");

    await expect(decryptRelayFrameAsync(encKey, frame, "res-chunk:1")).rejects.toThrow(
      "Relay decryption failed",
    );

    const tampered = new Uint8Array(frame);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0x01;
    await expect(decryptRelayFrameAsync(encKey, tampered, "res-chunk:0")).rejects.toThrow(
      "Relay decryption failed",
    );

    // Cross-version downgrade (v2 frame retagged as v1) must fail authentication.
    const downgraded = new Uint8Array(frame);
    downgraded[0] = RELAY_FRAME_VERSION;
    await expect(decryptRelayFrameAsync(encKey, downgraded, "res-chunk:0")).rejects.toThrow(
      "Relay decryption failed",
    );

    // Async decryptor remains backward-compatible with v1 ChaCha20-Poly1305 frames.
    const v1Frame = encryptRelayFrame(encKey, payload, "res-chunk:0", nonce);
    const openedV1 = await decryptRelayFrameAsync(encKey, v1Frame, "res-chunk:0");
    expect(utf8Decode(openedV1)).toBe("hello hardware aes-256-gcm relay frame");
  });

  it("decodes chunked pure-JS UTF-8 identically across chunk boundaries and malformed inputs", async () => {
    const savedDecoder = (globalThis as unknown as { TextDecoder?: unknown }).TextDecoder;
    try {
      vi.stubGlobal("TextDecoder", undefined);
      vi.resetModules();
      const pure = await import("./relayCrypto.ts");

      expect(pure.utf8Decode(new Uint8Array(0))).toBe("");

      // Place multi-byte sequences and a 4-byte emoji right across the 8192-unit flush boundary.
      const chunkBoundaryText = `${"a".repeat(8191)}🎵é音楽${"b".repeat(8192)}🚀${"z".repeat(100)}`;
      expect(pure.utf8Decode(utf8Encode(chunkBoundaryText))).toBe(chunkBoundaryText);

      // Malformed UTF-8 sequences must decode to U+FFFD replacement characters matching the original decoder.
      const cases: ReadonlyArray<readonly [Array<number>, string]> = [
        // Overlong 2-byte encoding of ASCII '/' (0x2F)
        [[0xc0, 0xaf], "\ufffd"],
        // Overlong 3-byte encoding of U+007F
        [[0xe0, 0x81, 0xbf], "\ufffd"],
        // Overlong 4-byte encoding of U+FFFF
        [[0xf0, 0x8f, 0xbf, 0xbf], "\ufffd"],
        // UTF-16 lone high surrogate U+D800
        [[0xed, 0xa0, 0x80], "\ufffd"],
        // Code point above U+10FFFF (U+110000)
        [[0xf4, 0x90, 0x80, 0x80], "\ufffd"],
        // Truncated 2, 3, and 4-byte sequences
        [[0xc2], "\ufffd"],
        [[0xe2, 0x82], "\ufffd\ufffd"],
        [[0xf0, 0x9f, 0x8e], "\ufffd\ufffd\ufffd"],
        // Stray continuation and invalid lead bytes
        [[0x80, 0xfe, 0xff], "\ufffd\ufffd\ufffd"],
        // Valid byte immediately following a bad lead byte
        [[0xc3, 0x41], "\ufffdA"],
      ];

      for (const [bytes, expected] of cases) {
        expect(pure.utf8Decode(new Uint8Array(bytes))).toBe(expected);
      }
    } finally {
      if (savedDecoder === undefined) {
        vi.unstubAllGlobals();
      } else {
        vi.stubGlobal("TextDecoder", savedDecoder);
      }
      vi.resetModules();
    }
  });
});

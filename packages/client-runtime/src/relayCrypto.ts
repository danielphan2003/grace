export const RELAY_FRAME_VERSION = 0x01;
export const RELAY_FRAME_VERSION_V2 = 0x02;
export type RelayFrameVersion = typeof RELAY_FRAME_VERSION | typeof RELAY_FRAME_VERSION_V2;
export const RELAY_NONCE_BYTES = 12;
export const RELAY_TAG_BYTES = 16;
export const RELAY_FRAME_MIN_BYTES = 1 + RELAY_NONCE_BYTES + RELAY_TAG_BYTES;

const RELAY_KEY_BYTES = 32;
const RELAY_AAD_PREFIX_V1 = "grace-relay-v1|";
const RELAY_AAD_PREFIX_V2 = "grace-relay-v2|";
const MAX_RELAY_FRAME_BYTES = 128 * 1024 * 1024;

export interface NativeAesGcmBackend {
  readonly encrypt: (
    key: Uint8Array,
    nonce: Uint8Array,
    plaintext: Uint8Array,
    aad: Uint8Array,
  ) => Uint8Array<ArrayBuffer>;
  readonly decrypt: (
    key: Uint8Array,
    nonce: Uint8Array,
    ciphertextWithTag: Uint8Array,
    aad: Uint8Array,
  ) => Uint8Array<ArrayBuffer>;
}

let nativeAesGcmBackend: NativeAesGcmBackend | undefined;

export function registerNativeAesGcmBackend(backend: NativeAesGcmBackend | undefined): void {
  nativeAesGcmBackend = backend;
}

export function supportsSyncAesGcm(): boolean {
  return nativeAesGcmBackend !== undefined;
}

interface SubtleCryptoLike {
  readonly importKey: (
    format: "raw",
    keyData: Uint8Array<ArrayBuffer>,
    algorithm: { readonly name: "AES-GCM" },
    extractable: boolean,
    keyUsages: ReadonlyArray<"encrypt" | "decrypt">,
  ) => Promise<unknown>;
  readonly encrypt: (
    algorithm: {
      readonly name: "AES-GCM";
      readonly iv: Uint8Array<ArrayBuffer>;
      readonly additionalData: Uint8Array<ArrayBuffer>;
      readonly tagLength: number;
    },
    key: unknown,
    data: Uint8Array<ArrayBuffer>,
  ) => Promise<ArrayBuffer>;
  readonly decrypt: (
    algorithm: {
      readonly name: "AES-GCM";
      readonly iv: Uint8Array<ArrayBuffer>;
      readonly additionalData: Uint8Array<ArrayBuffer>;
      readonly tagLength: number;
    },
    key: unknown,
    data: Uint8Array<ArrayBuffer>,
  ) => Promise<ArrayBuffer>;
}

const getSubtleCrypto = (): SubtleCryptoLike | undefined => {
  const cryptoObj = (
    globalThis as unknown as {
      readonly crypto?: { readonly subtle?: SubtleCryptoLike };
    }
  ).crypto;
  const subtle = cryptoObj?.subtle;
  if (
    subtle &&
    typeof subtle.importKey === "function" &&
    typeof subtle.encrypt === "function" &&
    typeof subtle.decrypt === "function"
  ) {
    return subtle;
  }
  return undefined;
};

export function supportsAsyncAesGcm(): boolean {
  return nativeAesGcmBackend !== undefined || getSubtleCrypto() !== undefined;
}

const subtleKeyCache = new WeakMap<Uint8Array, Promise<unknown>>();

function toOwnedBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function getOrImportSubtleKey(subtle: SubtleCryptoLike, encKey: Uint8Array): Promise<unknown> {
  const cached = subtleKeyCache.get(encKey);
  if (cached !== undefined) return cached;
  const pending = subtle.importKey("raw", toOwnedBufferBytes(encKey), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  subtleKeyCache.set(encKey, pending);
  return pending;
}

interface TextEncoderLike {
  readonly encode: (input: string) => Uint8Array;
}

interface TextDecoderLike {
  readonly decode: (input: Uint8Array) => string;
}

const nativeTextEncoder: TextEncoderLike | undefined = (() => {
  const Ctor = (globalThis as unknown as { readonly TextEncoder?: new () => TextEncoderLike })
    .TextEncoder;
  return typeof Ctor === "function" ? new Ctor() : undefined;
})();

const nativeTextDecoder: TextDecoderLike | undefined = (() => {
  const Ctor = (
    globalThis as unknown as { readonly TextDecoder?: new (label?: string) => TextDecoderLike }
  ).TextDecoder;
  return typeof Ctor === "function" ? new Ctor("utf-8") : undefined;
})();

interface BufferStaticLike {
  readonly from: (
    data: Uint8Array | string,
    encoding?: "base64" | "base64url" | "utf8",
  ) => Uint8Array & {
    readonly toString: (encoding: "base64" | "base64url" | "utf8") => string;
  };
}

const getNodeBuffer = (): BufferStaticLike | undefined => {
  const buf = (globalThis as unknown as { readonly Buffer?: BufferStaticLike }).Buffer;
  return typeof buf?.from === "function" ? buf : undefined;
};

type BtoaLike = (data: string) => string;
type AtobLike = (data: string) => string;

const getBtoa = (): BtoaLike | undefined => {
  const fn = (globalThis as unknown as { readonly btoa?: unknown }).btoa;
  return typeof fn === "function" ? (fn as BtoaLike) : undefined;
};

const getAtob = (): AtobLike | undefined => {
  const fn = (globalThis as unknown as { readonly atob?: unknown }).atob;
  return typeof fn === "function" ? (fn as AtobLike) : undefined;
};

const BTOA_CHUNK_BYTES = 0x8000;

const BASE64_STD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const BASE64_DECODE_TABLE = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_STD_ALPHABET.length; i += 1) {
    table[BASE64_STD_ALPHABET.charCodeAt(i)] = i;
  }
  table["-".charCodeAt(0)] = 62;
  table["_".charCodeAt(0)] = 63;
  return table;
})();

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

export interface RelayDerivedKeys {
  readonly rootKey: Uint8Array<ArrayBuffer>;
  readonly encKey: Uint8Array<ArrayBuffer>;
  readonly nodeAuthProof: string;
  readonly clientAuthProof: string;
  readonly keyFingerprint: string;
}

export interface LengthPrefixedDecoder {
  readonly push: (chunk: Uint8Array) => ReadonlyArray<Uint8Array<ArrayBuffer>>;
  readonly pendingBytes: number;
}

export function utf8Encode(str: string): Uint8Array<ArrayBuffer> {
  if (nativeTextEncoder !== undefined) {
    return toOwnedBufferBytes(nativeTextEncoder.encode(str));
  }
  const out: Array<number> = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
        out.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      } else {
        out.push(0xef, 0xbf, 0xbd);
      }
    } else if (code >= 0xd800 && code <= 0xdfff) {
      out.push(0xef, 0xbf, 0xbd);
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

const UTF8_DECODE_CHUNK_SIZE = 8192;
const UTF8_REPLACEMENT = 0xfffd;

export function utf8Decode(bytes: Uint8Array): string {
  if (nativeTextDecoder !== undefined) {
    return nativeTextDecoder.decode(bytes);
  }
  const len = bytes.length;
  if (len === 0) return "";
  let out = "";
  const chunk: Array<number> = [];
  let i = 0;
  while (i < len) {
    const b0 = bytes[i]!;
    if (b0 < 0x80) {
      chunk.push(b0);
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < len) {
      const b1 = bytes[i + 1]!;
      if ((b1 & 0xc0) === 0x80) {
        const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
        chunk.push(cp >= 0x80 ? cp : UTF8_REPLACEMENT);
        i += 2;
      } else {
        chunk.push(UTF8_REPLACEMENT);
        i += 1;
      }
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < len) {
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80) {
        const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
        chunk.push(cp >= 0x800 && (cp < 0xd800 || cp > 0xdfff) ? cp : UTF8_REPLACEMENT);
        i += 3;
      } else {
        chunk.push(UTF8_REPLACEMENT);
        i += 1;
      }
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < len) {
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const b3 = bytes[i + 3]!;
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80) {
        const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
        if (cp >= 0x10000 && cp <= 0x10ffff) {
          const adj = cp - 0x10000;
          chunk.push(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff));
        } else {
          chunk.push(UTF8_REPLACEMENT);
        }
        i += 4;
      } else {
        chunk.push(UTF8_REPLACEMENT);
        i += 1;
      }
    } else {
      chunk.push(UTF8_REPLACEMENT);
      i += 1;
    }
    if (chunk.length >= UTF8_DECODE_CHUNK_SIZE) {
      out += String.fromCharCode.apply(null, chunk);
      chunk.length = 0;
    }
  }
  if (chunk.length > 0) {
    out += String.fromCharCode.apply(null, chunk);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function encodeBase64(bytes: Uint8Array, alphabet: string, pad: boolean): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += alphabet[(triplet >> 18) & 0x3f]!;
    out += alphabet[(triplet >> 12) & 0x3f]!;
    out += has1 ? alphabet[(triplet >> 6) & 0x3f]! : pad ? "=" : "";
    out += has2 ? alphabet[triplet & 0x3f]! : pad ? "=" : "";
  }
  return out;
}

function encodeBase64WithBtoa(bytes: Uint8Array, btoa: BtoaLike, urlSafe: boolean): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += BTOA_CHUNK_BYTES) {
    const end = Math.min(offset + BTOA_CHUNK_BYTES, bytes.length);
    const chunk = bytes.subarray(offset, end);
    binary += String.fromCharCode.apply(null, chunk as unknown as Array<number>);
  }
  const encoded = btoa(binary);
  if (!urlSafe) return encoded;
  return encoded.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function decodeBase64WithAtob(str: string, atob: AtobLike): Uint8Array<ArrayBuffer> {
  const clean = str.trim();
  let unpaddedLen = clean.length;
  while (unpaddedLen > 0 && clean.charCodeAt(unpaddedLen - 1) === 61) {
    unpaddedLen -= 1;
  }
  const padCount = clean.length - unpaddedLen;
  if (padCount > 2 || unpaddedLen % 4 === 1) {
    throw new Error("Invalid base64 encoding");
  }
  if (unpaddedLen === 0) return new Uint8Array(0);
  const body = clean.slice(0, unpaddedLen);
  const normalized = body.replace(/-/gu, "+").replace(/_/gu, "/");
  const padTo = (4 - (unpaddedLen % 4)) % 4;
  const padded = padTo === 0 ? normalized : normalized + "=".repeat(padTo);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error("Invalid base64 character");
  }
  const outLen = Math.floor((unpaddedLen * 3) / 4);
  if (binary.length !== outLen) {
    // atob silently ignores interior whitespace, while the pure-JS decoder rejects it.
    throw new Error("Invalid base64 character");
  }
  const out = new Uint8Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function decodeBase64Pure(str: string): Uint8Array<ArrayBuffer> {
  const clean = str.trim();
  let unpaddedLen = clean.length;
  while (unpaddedLen > 0 && clean.charCodeAt(unpaddedLen - 1) === 61) {
    unpaddedLen -= 1;
  }
  const padCount = clean.length - unpaddedLen;
  if (padCount > 2 || unpaddedLen % 4 === 1) {
    throw new Error("Invalid base64 encoding");
  }
  const outLen = Math.floor((unpaddedLen * 3) / 4);
  const NodeBuf = getNodeBuffer();
  if (NodeBuf !== undefined) {
    const decoded = NodeBuf.from(clean, "base64");
    if (decoded.length !== outLen) {
      throw new Error("Invalid base64 character");
    }
    return decoded as Uint8Array<ArrayBuffer>;
  }
  const out = new Uint8Array(outLen);
  let outIdx = 0;

  for (let i = 0; i < unpaddedLen; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = i + 2 < unpaddedLen ? clean.charCodeAt(i + 2) : -1;
    const c3 = i + 3 < unpaddedLen ? clean.charCodeAt(i + 3) : -1;

    const v0 = c0 < 128 ? BASE64_DECODE_TABLE[c0]! : -1;
    const v1 = c1 < 128 ? BASE64_DECODE_TABLE[c1]! : -1;
    const v2 = c2 === -1 ? 0 : c2 < 128 ? BASE64_DECODE_TABLE[c2]! : -1;
    const v3 = c3 === -1 ? 0 : c3 < 128 ? BASE64_DECODE_TABLE[c3]! : -1;

    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      throw new Error("Invalid base64 character");
    }

    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outIdx] = (triplet >> 16) & 0xff;
    outIdx += 1;
    if (c2 !== -1) {
      out[outIdx] = (triplet >> 8) & 0xff;
      outIdx += 1;
    }
    if (c3 !== -1) {
      out[outIdx] = triplet & 0xff;
      outIdx += 1;
    }
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const NodeBuf = getNodeBuffer();
  if (NodeBuf !== undefined) {
    return NodeBuf.from(bytes).toString("base64");
  }
  const btoa = getBtoa();
  if (btoa !== undefined) {
    return encodeBase64WithBtoa(bytes, btoa, false);
  }
  return encodeBase64(bytes, BASE64_STD_ALPHABET, true);
}

export function base64ToBytes(str: string): Uint8Array<ArrayBuffer> {
  return decodeBase64(str);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  const NodeBuf = getNodeBuffer();
  if (NodeBuf !== undefined) {
    return NodeBuf.from(bytes).toString("base64url");
  }
  const btoa = getBtoa();
  if (btoa !== undefined) {
    return encodeBase64WithBtoa(bytes, btoa, true);
  }
  return encodeBase64(bytes, BASE64_URL_ALPHABET, false);
}

export function base64UrlToBytes(str: string): Uint8Array<ArrayBuffer> {
  return decodeBase64(str);
}

function decodeBase64(str: string): Uint8Array<ArrayBuffer> {
  if (getNodeBuffer() === undefined) {
    const atob = getAtob();
    if (atob !== undefined) {
      return decodeBase64WithAtob(str, atob);
    }
  }
  return decodeBase64Pure(str);
}

export function ctEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

const rotr32 = (x: number, n: number): number => ((x >>> n) | (x << (32 - n))) >>> 0;
const rotl32 = (x: number, n: number): number => ((x << n) | (x >>> (32 - n))) >>> 0;

export function sha256(data: Uint8Array): Uint8Array<ArrayBuffer> {
  const len = data.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[len] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  const hash = new Uint32Array(SHA256_IV);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = hash[0]!;
    let b = hash[1]!;
    let c = hash[2]!;
    let d = hash[3]!;
    let e = hash[4]!;
    let f = hash[5]!;
    let g = hash[6]!;
    let h = hash[7]!;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0]! + a) >>> 0;
    hash[1] = (hash[1]! + b) >>> 0;
    hash[2] = (hash[2]! + c) >>> 0;
    hash[3] = (hash[3]! + d) >>> 0;
    hash[4] = (hash[4]! + e) >>> 0;
    hash[5] = (hash[5]! + f) >>> 0;
    hash[6] = (hash[6]! + g) >>> 0;
    hash[7] = (hash[7]! + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i += 1) {
    outView.setUint32(i * 4, hash[i]!, false);
  }
  return out;
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const blockSize = 64;
  const k = key.length > blockSize ? sha256(key) : key;
  const ipadInput = new Uint8Array(blockSize + data.length);
  const opadInput = new Uint8Array(blockSize + 32);

  for (let i = 0; i < blockSize; i += 1) {
    const kb = i < k.length ? k[i]! : 0;
    ipadInput[i] = kb ^ 0x36;
    opadInput[i] = kb ^ 0x5c;
  }
  ipadInput.set(data, blockSize);
  opadInput.set(sha256(ipadInput), blockSize);
  return sha256(opadInput);
}

const readU32LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)) >>>
  0;

const writeU32LE = (bytes: Uint8Array, offset: number, val: number): void => {
  bytes[offset] = val & 0xff;
  bytes[offset + 1] = (val >>> 8) & 0xff;
  bytes[offset + 2] = (val >>> 16) & 0xff;
  bytes[offset + 3] = (val >>> 24) & 0xff;
};

function chacha20Block(key: Uint8Array, counter: number, nonce: Uint8Array, out: Uint8Array): void {
  const s0 = 0x61707865;
  const s1 = 0x3320646e;
  const s2 = 0x79622d32;
  const s3 = 0x6b206574;
  const s4 = readU32LE(key, 0);
  const s5 = readU32LE(key, 4);
  const s6 = readU32LE(key, 8);
  const s7 = readU32LE(key, 12);
  const s8 = readU32LE(key, 16);
  const s9 = readU32LE(key, 20);
  const s10 = readU32LE(key, 24);
  const s11 = readU32LE(key, 28);
  const s12 = counter >>> 0;
  const s13 = readU32LE(nonce, 0);
  const s14 = readU32LE(nonce, 4);
  const s15 = readU32LE(nonce, 8);

  let x0 = s0;
  let x1 = s1;
  let x2 = s2;
  let x3 = s3;
  let x4 = s4;
  let x5 = s5;
  let x6 = s6;
  let x7 = s7;
  let x8 = s8;
  let x9 = s9;
  let x10 = s10;
  let x11 = s11;
  let x12 = s12;
  let x13 = s13;
  let x14 = s14;
  let x15 = s15;

  for (let round = 0; round < 10; round += 1) {
    // Column rounds
    x0 = (x0 + x4) >>> 0;
    x12 = rotl32(x12 ^ x0, 16);
    x8 = (x8 + x12) >>> 0;
    x4 = rotl32(x4 ^ x8, 12);
    x0 = (x0 + x4) >>> 0;
    x12 = rotl32(x12 ^ x0, 8);
    x8 = (x8 + x12) >>> 0;
    x4 = rotl32(x4 ^ x8, 7);

    x1 = (x1 + x5) >>> 0;
    x13 = rotl32(x13 ^ x1, 16);
    x9 = (x9 + x13) >>> 0;
    x5 = rotl32(x5 ^ x9, 12);
    x1 = (x1 + x5) >>> 0;
    x13 = rotl32(x13 ^ x1, 8);
    x9 = (x9 + x13) >>> 0;
    x5 = rotl32(x5 ^ x9, 7);

    x2 = (x2 + x6) >>> 0;
    x14 = rotl32(x14 ^ x2, 16);
    x10 = (x10 + x14) >>> 0;
    x6 = rotl32(x6 ^ x10, 12);
    x2 = (x2 + x6) >>> 0;
    x14 = rotl32(x14 ^ x2, 8);
    x10 = (x10 + x14) >>> 0;
    x6 = rotl32(x6 ^ x10, 7);

    x3 = (x3 + x7) >>> 0;
    x15 = rotl32(x15 ^ x3, 16);
    x11 = (x11 + x15) >>> 0;
    x7 = rotl32(x7 ^ x11, 12);
    x3 = (x3 + x7) >>> 0;
    x15 = rotl32(x15 ^ x3, 8);
    x11 = (x11 + x15) >>> 0;
    x7 = rotl32(x7 ^ x11, 7);

    // Diagonal rounds
    x0 = (x0 + x5) >>> 0;
    x15 = rotl32(x15 ^ x0, 16);
    x10 = (x10 + x15) >>> 0;
    x5 = rotl32(x5 ^ x10, 12);
    x0 = (x0 + x5) >>> 0;
    x15 = rotl32(x15 ^ x0, 8);
    x10 = (x10 + x15) >>> 0;
    x5 = rotl32(x5 ^ x10, 7);

    x1 = (x1 + x6) >>> 0;
    x12 = rotl32(x12 ^ x1, 16);
    x11 = (x11 + x12) >>> 0;
    x6 = rotl32(x6 ^ x11, 12);
    x1 = (x1 + x6) >>> 0;
    x12 = rotl32(x12 ^ x1, 8);
    x11 = (x11 + x12) >>> 0;
    x6 = rotl32(x6 ^ x11, 7);

    x2 = (x2 + x7) >>> 0;
    x13 = rotl32(x13 ^ x2, 16);
    x8 = (x8 + x13) >>> 0;
    x7 = rotl32(x7 ^ x8, 12);
    x2 = (x2 + x7) >>> 0;
    x13 = rotl32(x13 ^ x2, 8);
    x8 = (x8 + x13) >>> 0;
    x7 = rotl32(x7 ^ x8, 7);

    x3 = (x3 + x4) >>> 0;
    x14 = rotl32(x14 ^ x3, 16);
    x9 = (x9 + x14) >>> 0;
    x4 = rotl32(x4 ^ x9, 12);
    x3 = (x3 + x4) >>> 0;
    x14 = rotl32(x14 ^ x3, 8);
    x9 = (x9 + x14) >>> 0;
    x4 = rotl32(x4 ^ x9, 7);
  }

  writeU32LE(out, 0, (x0 + s0) >>> 0);
  writeU32LE(out, 4, (x1 + s1) >>> 0);
  writeU32LE(out, 8, (x2 + s2) >>> 0);
  writeU32LE(out, 12, (x3 + s3) >>> 0);
  writeU32LE(out, 16, (x4 + s4) >>> 0);
  writeU32LE(out, 20, (x5 + s5) >>> 0);
  writeU32LE(out, 24, (x6 + s6) >>> 0);
  writeU32LE(out, 28, (x7 + s7) >>> 0);
  writeU32LE(out, 32, (x8 + s8) >>> 0);
  writeU32LE(out, 36, (x9 + s9) >>> 0);
  writeU32LE(out, 40, (x10 + s10) >>> 0);
  writeU32LE(out, 44, (x11 + s11) >>> 0);
  writeU32LE(out, 48, (x12 + s12) >>> 0);
  writeU32LE(out, 52, (x13 + s13) >>> 0);
  writeU32LE(out, 56, (x14 + s14) >>> 0);
  writeU32LE(out, 60, (x15 + s15) >>> 0);
}

function chacha20Xor(
  key: Uint8Array,
  initialCounter: number,
  nonce: Uint8Array,
  input: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(input.length);
  const block = new Uint8Array(64);
  let counter = initialCounter >>> 0;
  for (let offset = 0; offset < input.length; offset += 64) {
    chacha20Block(key, counter, nonce, block);
    counter = (counter + 1) >>> 0;
    const end = Math.min(64, input.length - offset);
    for (let i = 0; i < end; i += 1) {
      out[offset + i] = input[offset + i]! ^ block[i]!;
    }
  }
  return out;
}

function poly1305Mac(
  otk: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const r0 = (otk[0]! | (otk[1]! << 8)) & 0x1fff;
  const r1 = ((otk[1]! >>> 5) | (otk[2]! << 3) | ((otk[3]! & 0x0f) << 11)) & 0x1fff;
  const r2 = (((otk[3]! & 0x0f) >>> 2) | ((otk[4]! & 0xfc) << 6)) & 0x1fff;
  const r3 = (((otk[4]! & 0xfc) >>> 7) | (otk[5]! << 1) | (otk[6]! << 9)) & 0x1fff;
  const r4 = ((otk[6]! >>> 4) | ((otk[7]! & 0x0f) << 4) | ((otk[8]! & 0xfc) << 12)) & 0x1fff;
  const r5 = (((otk[8]! & 0xfc) >>> 1) | (otk[9]! << 7)) & 0x1fff;
  const r6 = ((otk[9]! >>> 6) | (otk[10]! << 2) | ((otk[11]! & 0x0f) << 10)) & 0x1fff;
  const r7 = (((otk[11]! & 0x0f) >>> 3) | ((otk[12]! & 0xfc) << 5)) & 0x1fff;
  const r8 = (otk[13]! | (otk[14]! << 8)) & 0x1fff;
  const r9 = ((otk[14]! >>> 5) | ((otk[15]! & 0x0f) << 3)) & 0x1fff;

  const s1 = r1 * 5;
  const s2 = r2 * 5;
  const s3 = r3 * 5;
  const s4 = r4 * 5;
  const s5 = r5 * 5;
  const s6 = r6 * 5;
  const s7 = r7 * 5;
  const s8 = r8 * 5;
  const s9 = r9 * 5;

  let h0 = 0;
  let h1 = 0;
  let h2 = 0;
  let h3 = 0;
  let h4 = 0;
  let h5 = 0;
  let h6 = 0;
  let h7 = 0;
  let h8 = 0;
  let h9 = 0;

  const block = new Uint8Array(17);

  const processBlock = (len: number) => {
    block[len] = 1;
    for (let i = len + 1; i < 17; i += 1) {
      block[i] = 0;
    }

    h0 += (block[0]! | (block[1]! << 8)) & 0x1fff;
    h1 += ((block[1]! >>> 5) | (block[2]! << 3) | (block[3]! << 11)) & 0x1fff;
    h2 += ((block[3]! >>> 2) | (block[4]! << 6)) & 0x1fff;
    h3 += ((block[4]! >>> 7) | (block[5]! << 1) | (block[6]! << 9)) & 0x1fff;
    h4 += ((block[6]! >>> 4) | (block[7]! << 4) | (block[8]! << 12)) & 0x1fff;
    h5 += ((block[8]! >>> 1) | (block[9]! << 7)) & 0x1fff;
    h6 += ((block[9]! >>> 6) | (block[10]! << 2) | (block[11]! << 10)) & 0x1fff;
    h7 += ((block[11]! >>> 3) | (block[12]! << 5)) & 0x1fff;
    h8 += (block[13]! | (block[14]! << 8)) & 0x1fff;
    h9 += ((block[14]! >>> 5) | (block[15]! << 3) | (block[16]! << 11)) & 0x1fff;

    const d0 =
      h0 * r0 +
      h1 * s9 +
      h2 * s8 +
      h3 * s7 +
      h4 * s6 +
      h5 * s5 +
      h6 * s4 +
      h7 * s3 +
      h8 * s2 +
      h9 * s1;
    let d1 =
      h0 * r1 +
      h1 * r0 +
      h2 * s9 +
      h3 * s8 +
      h4 * s7 +
      h5 * s6 +
      h6 * s5 +
      h7 * s4 +
      h8 * s3 +
      h9 * s2;
    let d2 =
      h0 * r2 +
      h1 * r1 +
      h2 * r0 +
      h3 * s9 +
      h4 * s8 +
      h5 * s7 +
      h6 * s6 +
      h7 * s5 +
      h8 * s4 +
      h9 * s3;
    let d3 =
      h0 * r3 +
      h1 * r2 +
      h2 * r1 +
      h3 * r0 +
      h4 * s9 +
      h5 * s8 +
      h6 * s7 +
      h7 * s6 +
      h8 * s5 +
      h9 * s4;
    let d4 =
      h0 * r4 +
      h1 * r3 +
      h2 * r2 +
      h3 * r1 +
      h4 * r0 +
      h5 * s9 +
      h6 * s8 +
      h7 * s7 +
      h8 * s6 +
      h9 * s5;
    let d5 =
      h0 * r5 +
      h1 * r4 +
      h2 * r3 +
      h3 * r2 +
      h4 * r1 +
      h5 * r0 +
      h6 * s9 +
      h7 * s8 +
      h8 * s7 +
      h9 * s6;
    let d6 =
      h0 * r6 +
      h1 * r5 +
      h2 * r4 +
      h3 * r3 +
      h4 * r2 +
      h5 * r1 +
      h6 * r0 +
      h7 * s9 +
      h8 * s8 +
      h9 * s7;
    let d7 =
      h0 * r7 +
      h1 * r6 +
      h2 * r5 +
      h3 * r4 +
      h4 * r3 +
      h5 * r2 +
      h6 * r1 +
      h7 * r0 +
      h8 * s9 +
      h9 * s8;
    let d8 =
      h0 * r8 +
      h1 * r7 +
      h2 * r6 +
      h3 * r5 +
      h4 * r4 +
      h5 * r3 +
      h6 * r2 +
      h7 * r1 +
      h8 * r0 +
      h9 * s9;
    let d9 =
      h0 * r9 +
      h1 * r8 +
      h2 * r7 +
      h3 * r6 +
      h4 * r5 +
      h5 * r4 +
      h6 * r3 +
      h7 * r2 +
      h8 * r1 +
      h9 * r0;

    let c = Math.floor(d0 / 8192);
    h0 = d0 & 0x1fff;
    d1 += c;
    c = Math.floor(d1 / 8192);
    h1 = d1 & 0x1fff;
    d2 += c;
    c = Math.floor(d2 / 8192);
    h2 = d2 & 0x1fff;
    d3 += c;
    c = Math.floor(d3 / 8192);
    h3 = d3 & 0x1fff;
    d4 += c;
    c = Math.floor(d4 / 8192);
    h4 = d4 & 0x1fff;
    d5 += c;
    c = Math.floor(d5 / 8192);
    h5 = d5 & 0x1fff;
    d6 += c;
    c = Math.floor(d6 / 8192);
    h6 = d6 & 0x1fff;
    d7 += c;
    c = Math.floor(d7 / 8192);
    h7 = d7 & 0x1fff;
    d8 += c;
    c = Math.floor(d8 / 8192);
    h8 = d8 & 0x1fff;
    d9 += c;
    c = Math.floor(d9 / 8192);
    h9 = d9 & 0x1fff;
    h0 += c * 5;
    c = Math.floor(h0 / 8192);
    h0 &= 0x1fff;
    h1 += c;
  };

  const feedPadded = (data: Uint8Array) => {
    for (let offset = 0; offset < data.length; offset += 16) {
      const end = Math.min(offset + 16, data.length);
      const len = end - offset;
      for (let i = 0; i < len; i += 1) {
        block[i] = data[offset + i]!;
      }
      for (let i = len; i < 16; i += 1) {
        block[i] = 0;
      }
      processBlock(16);
    }
  };

  feedPadded(aad);
  feedPadded(ciphertext);

  block.fill(0);
  const aadLo = aad.length >>> 0;
  const aadHi = Math.floor(aad.length / 0x100000000) >>> 0;
  const ctLo = ciphertext.length >>> 0;
  const ctHi = Math.floor(ciphertext.length / 0x100000000) >>> 0;
  writeU32LE(block, 0, aadLo);
  writeU32LE(block, 4, aadHi);
  writeU32LE(block, 8, ctLo);
  writeU32LE(block, 12, ctHi);
  processBlock(16);

  let c = h1 >>> 13;
  h1 &= 0x1fff;
  h2 += c;
  c = h2 >>> 13;
  h2 &= 0x1fff;
  h3 += c;
  c = h3 >>> 13;
  h3 &= 0x1fff;
  h4 += c;
  c = h4 >>> 13;
  h4 &= 0x1fff;
  h5 += c;
  c = h5 >>> 13;
  h5 &= 0x1fff;
  h6 += c;
  c = h6 >>> 13;
  h6 &= 0x1fff;
  h7 += c;
  c = h7 >>> 13;
  h7 &= 0x1fff;
  h8 += c;
  c = h8 >>> 13;
  h8 &= 0x1fff;
  h9 += c;
  c = h9 >>> 13;
  h9 &= 0x1fff;
  h0 += c * 5;
  c = h0 >>> 13;
  h0 &= 0x1fff;
  h1 += c;

  let g0 = h0 + 5;
  c = g0 >>> 13;
  g0 &= 0x1fff;
  let g1 = h1 + c;
  c = g1 >>> 13;
  g1 &= 0x1fff;
  let g2 = h2 + c;
  c = g2 >>> 13;
  g2 &= 0x1fff;
  let g3 = h3 + c;
  c = g3 >>> 13;
  g3 &= 0x1fff;
  let g4 = h4 + c;
  c = g4 >>> 13;
  g4 &= 0x1fff;
  let g5 = h5 + c;
  c = g5 >>> 13;
  g5 &= 0x1fff;
  let g6 = h6 + c;
  c = g6 >>> 13;
  g6 &= 0x1fff;
  let g7 = h7 + c;
  c = g7 >>> 13;
  g7 &= 0x1fff;
  let g8 = h8 + c;
  c = g8 >>> 13;
  g8 &= 0x1fff;
  let g9 = h9 + c;
  c = g9 >>> 13;
  g9 &= 0x1fff;

  const mask = (0 - c) | 0;
  h0 = (h0 & ~mask) | (g0 & mask);
  h1 = (h1 & ~mask) | (g1 & mask);
  h2 = (h2 & ~mask) | (g2 & mask);
  h3 = (h3 & ~mask) | (g3 & mask);
  h4 = (h4 & ~mask) | (g4 & mask);
  h5 = (h5 & ~mask) | (g5 & mask);
  h6 = (h6 & ~mask) | (g6 & mask);
  h7 = (h7 & ~mask) | (g7 & mask);
  h8 = (h8 & ~mask) | (g8 & mask);
  h9 = (h9 & ~mask) | (g9 & mask);

  let t0 = (h0 | (h1 << 13) | (h2 << 26)) >>> 0;
  let t1 = ((h2 >>> 6) | (h3 << 7) | (h4 << 20)) >>> 0;
  let t2 = ((h4 >>> 12) | (h5 << 1) | (h6 << 14) | (h7 << 27)) >>> 0;
  let t3 = ((h7 >>> 5) | (h8 << 8) | (h9 << 21)) >>> 0;

  let f = t0 + readU32LE(otk, 16);
  t0 = f >>> 0;
  f = t1 + readU32LE(otk, 20) + Math.floor(f / 0x100000000);
  t1 = f >>> 0;
  f = t2 + readU32LE(otk, 24) + Math.floor(f / 0x100000000);
  t2 = f >>> 0;
  f = t3 + readU32LE(otk, 28) + Math.floor(f / 0x100000000);
  t3 = f >>> 0;

  const tag = new Uint8Array(16);
  writeU32LE(tag, 0, t0);
  writeU32LE(tag, 4, t1);
  writeU32LE(tag, 8, t2);
  writeU32LE(tag, 12, t3);
  return tag;
}

const EMPTY_AAD = new Uint8Array(0);

export function chacha20Poly1305Encrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (key.length !== RELAY_KEY_BYTES) {
    throw new Error("Invalid ChaCha20-Poly1305 key length");
  }
  if (nonce.length !== RELAY_NONCE_BYTES) {
    throw new Error("Invalid ChaCha20-Poly1305 nonce length");
  }
  const aadBytes = aad ?? EMPTY_AAD;
  const otkBlock = new Uint8Array(64);
  chacha20Block(key, 0, nonce, otkBlock);
  const otk = otkBlock.subarray(0, 32);

  const ciphertext = chacha20Xor(key, 1, nonce, plaintext);
  const tag = poly1305Mac(otk, aadBytes, ciphertext);

  const out = new Uint8Array(ciphertext.length + RELAY_TAG_BYTES);
  out.set(ciphertext, 0);
  out.set(tag, ciphertext.length);
  return out;
}

export function chacha20Poly1305Decrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad?: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (
    key.length !== RELAY_KEY_BYTES ||
    nonce.length !== RELAY_NONCE_BYTES ||
    ciphertextWithTag.length < RELAY_TAG_BYTES
  ) {
    throw new Error("Relay decryption failed");
  }
  const aadBytes = aad ?? EMPTY_AAD;
  const ciphertextLen = ciphertextWithTag.length - RELAY_TAG_BYTES;
  const ciphertext = ciphertextWithTag.subarray(0, ciphertextLen);
  const tag = ciphertextWithTag.subarray(ciphertextLen);

  const otkBlock = new Uint8Array(64);
  chacha20Block(key, 0, nonce, otkBlock);
  const otk = otkBlock.subarray(0, 32);
  const expectedTag = poly1305Mac(otk, aadBytes, ciphertext);

  if (!ctEqual(tag, expectedTag)) {
    throw new Error("Relay decryption failed");
  }

  return chacha20Xor(key, 1, nonce, ciphertext);
}

function defaultRandomBytes(len: number): Uint8Array<ArrayBuffer> {
  const cryptoObj = (
    globalThis as {
      readonly crypto?: { readonly getRandomValues?: (arr: Uint8Array) => Uint8Array };
    }
  ).crypto;
  if (!cryptoObj?.getRandomValues) {
    throw new Error("Secure random generator unavailable");
  }
  const buf = new Uint8Array(len);
  cryptoObj.getRandomValues(buf);
  return buf;
}

export function generateRelayKey(randomBytes?: (len: number) => Uint8Array): string {
  const bytes = randomBytes ? randomBytes(RELAY_KEY_BYTES) : defaultRandomBytes(RELAY_KEY_BYTES);
  if (bytes.length !== RELAY_KEY_BYTES) {
    throw new Error("Relay key generator must return 32 bytes");
  }
  return bytesToBase64Url(bytes);
}

const ENC_DOMAIN = utf8Encode("grace-e2ee-enc-v1");
const NODE_AUTH_DOMAIN = utf8Encode("grace-relay-node-auth-v1");
const CLIENT_AUTH_DOMAIN = utf8Encode("grace-relay-client-auth-v1");

export function deriveRelayKeys(e2eeKey: string): RelayDerivedKeys {
  let rootKey: Uint8Array<ArrayBuffer>;
  try {
    rootKey = base64UrlToBytes(e2eeKey);
  } catch {
    throw new Error("Invalid relay root key");
  }
  if (rootKey.length !== RELAY_KEY_BYTES) {
    throw new Error("Invalid relay root key");
  }
  return {
    rootKey,
    encKey: hmacSha256(rootKey, ENC_DOMAIN),
    nodeAuthProof: bytesToHex(hmacSha256(rootKey, NODE_AUTH_DOMAIN)),
    clientAuthProof: bytesToHex(hmacSha256(rootKey, CLIENT_AUTH_DOMAIN)),
    keyFingerprint: bytesToHex(sha256(rootKey)).slice(0, 16),
  };
}

export function buildRelayAad(
  context: string,
  version: RelayFrameVersion = RELAY_FRAME_VERSION,
): Uint8Array<ArrayBuffer> {
  const prefix = version === RELAY_FRAME_VERSION_V2 ? RELAY_AAD_PREFIX_V2 : RELAY_AAD_PREFIX_V1;
  return utf8Encode(`${prefix}${context}`);
}

export function encryptRelayFrame(
  encKey: Uint8Array,
  plaintext: Uint8Array,
  context: string,
  nonceOverride?: Uint8Array,
  randomBytes?: (len: number) => Uint8Array,
): Uint8Array<ArrayBuffer> {
  return encryptRelayFrameForVersion(
    encKey,
    plaintext,
    context,
    RELAY_FRAME_VERSION,
    nonceOverride,
    randomBytes,
  );
}

export function encryptRelayFrameForVersion(
  encKey: Uint8Array,
  plaintext: Uint8Array,
  context: string,
  version: RelayFrameVersion,
  nonceOverride?: Uint8Array,
  randomBytes?: (len: number) => Uint8Array,
): Uint8Array<ArrayBuffer> {
  const nonce =
    nonceOverride ??
    (randomBytes ? randomBytes(RELAY_NONCE_BYTES) : defaultRandomBytes(RELAY_NONCE_BYTES));
  if (nonce.length !== RELAY_NONCE_BYTES) {
    throw new Error("Invalid relay frame nonce length");
  }
  const aad = buildRelayAad(context, version);
  let sealed: Uint8Array<ArrayBuffer>;
  if (version === RELAY_FRAME_VERSION_V2) {
    if (nativeAesGcmBackend === undefined) {
      throw new Error("Synchronous AES-256-GCM backend unavailable");
    }
    sealed = nativeAesGcmBackend.encrypt(encKey, nonce, plaintext, aad);
  } else {
    sealed = chacha20Poly1305Encrypt(encKey, nonce, plaintext, aad);
  }
  const frame = new Uint8Array(1 + RELAY_NONCE_BYTES + sealed.length);
  frame[0] = version;
  frame.set(nonce, 1);
  frame.set(sealed, 1 + RELAY_NONCE_BYTES);
  return frame;
}

export function decryptRelayFrame(
  encKey: Uint8Array,
  frame: Uint8Array,
  context: string,
): Uint8Array<ArrayBuffer> {
  if (frame.length < RELAY_FRAME_MIN_BYTES) {
    throw new Error("Relay decryption failed");
  }
  const version = frame[0];
  const nonce = frame.subarray(1, 1 + RELAY_NONCE_BYTES);
  const ciphertextWithTag = frame.subarray(1 + RELAY_NONCE_BYTES);
  if (version === RELAY_FRAME_VERSION) {
    const aad = buildRelayAad(context, RELAY_FRAME_VERSION);
    return chacha20Poly1305Decrypt(encKey, nonce, ciphertextWithTag, aad);
  }
  if (version === RELAY_FRAME_VERSION_V2 && nativeAesGcmBackend !== undefined) {
    const aad = buildRelayAad(context, RELAY_FRAME_VERSION_V2);
    try {
      return nativeAesGcmBackend.decrypt(encKey, nonce, ciphertextWithTag, aad);
    } catch {
      throw new Error("Relay decryption failed");
    }
  }
  throw new Error("Relay decryption failed");
}

export async function encryptRelayFrameAsync(
  encKey: Uint8Array,
  plaintext: Uint8Array,
  context: string,
  nonceOverride?: Uint8Array,
  randomBytes?: (len: number) => Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const nonce =
    nonceOverride ??
    (randomBytes ? randomBytes(RELAY_NONCE_BYTES) : defaultRandomBytes(RELAY_NONCE_BYTES));
  if (nonce.length !== RELAY_NONCE_BYTES) {
    throw new Error("Invalid relay frame nonce length");
  }
  if (nativeAesGcmBackend !== undefined) {
    return encryptRelayFrameForVersion(encKey, plaintext, context, RELAY_FRAME_VERSION_V2, nonce);
  }
  const subtle = getSubtleCrypto();
  if (subtle !== undefined) {
    const aad = buildRelayAad(context, RELAY_FRAME_VERSION_V2);
    const key = await getOrImportSubtleKey(subtle, encKey);
    const sealedBuf = await subtle.encrypt(
      {
        name: "AES-GCM",
        iv: toOwnedBufferBytes(nonce),
        additionalData: aad,
        tagLength: RELAY_TAG_BYTES * 8,
      },
      key,
      toOwnedBufferBytes(plaintext),
    );
    const sealed = new Uint8Array(sealedBuf);
    const frame = new Uint8Array(1 + RELAY_NONCE_BYTES + sealed.length);
    frame[0] = RELAY_FRAME_VERSION_V2;
    frame.set(nonce, 1);
    frame.set(sealed, 1 + RELAY_NONCE_BYTES);
    return frame;
  }
  return encryptRelayFrameForVersion(encKey, plaintext, context, RELAY_FRAME_VERSION, nonce);
}

export async function decryptRelayFrameAsync(
  encKey: Uint8Array,
  frame: Uint8Array,
  context: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (frame.length < RELAY_FRAME_MIN_BYTES) {
    throw new Error("Relay decryption failed");
  }
  const version = frame[0];
  if (version === RELAY_FRAME_VERSION) {
    return decryptRelayFrame(encKey, frame, context);
  }
  if (version !== RELAY_FRAME_VERSION_V2) {
    throw new Error("Relay decryption failed");
  }
  if (nativeAesGcmBackend !== undefined) {
    return decryptRelayFrame(encKey, frame, context);
  }
  const subtle = getSubtleCrypto();
  if (subtle === undefined) {
    throw new Error("Relay decryption failed");
  }
  const nonce = frame.subarray(1, 1 + RELAY_NONCE_BYTES);
  const ciphertextWithTag = frame.subarray(1 + RELAY_NONCE_BYTES);
  const aad = buildRelayAad(context, RELAY_FRAME_VERSION_V2);
  try {
    const key = await getOrImportSubtleKey(subtle, encKey);
    const plainBuf = await subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toOwnedBufferBytes(nonce),
        additionalData: aad,
        tagLength: RELAY_TAG_BYTES * 8,
      },
      key,
      toOwnedBufferBytes(ciphertextWithTag),
    );
    return new Uint8Array(plainBuf);
  } catch {
    throw new Error("Relay decryption failed");
  }
}

export function encodeLengthPrefixedFrame(frame: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4 + frame.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, frame.length, false);
  out.set(frame, 4);
  return out;
}

export function createLengthPrefixedDecoder(): LengthPrefixedDecoder {
  const chunks: Array<Uint8Array> = [];
  const emptyChunk = new Uint8Array(0);
  let head = 0;
  let headOffset = 0;
  let pending = 0;

  const byteAt = (index: number): number => {
    let remaining = index;
    for (let i = head; i < chunks.length; i += 1) {
      const start = i === head ? headOffset : 0;
      const chunk = chunks[i]!;
      const available = chunk.length - start;
      if (remaining < available) return chunk[start + remaining]!;
      remaining -= available;
    }
    return 0;
  };

  const consumeInto = (dest: Uint8Array | null, length: number): void => {
    let written = 0;
    while (written < length) {
      const chunk = chunks[head]!;
      const available = chunk.length - headOffset;
      const take = Math.min(available, length - written);
      if (dest !== null) {
        dest.set(chunk.subarray(headOffset, headOffset + take), written);
      }
      written += take;
      headOffset += take;
      if (headOffset === chunk.length) {
        chunks[head] = emptyChunk;
        head += 1;
        headOffset = 0;
      }
    }
    pending -= length;
  };

  const compactChunks = (): void => {
    if (head === chunks.length) {
      chunks.length = 0;
      head = 0;
      headOffset = 0;
      return;
    }
    if (head > 64 && head * 2 >= chunks.length) {
      chunks.splice(0, head);
      head = 0;
    }
  };

  return {
    get pendingBytes(): number {
      return pending;
    },
    push(chunk: Uint8Array): ReadonlyArray<Uint8Array<ArrayBuffer>> {
      if (chunk.length > 0) {
        chunks.push(chunk);
        pending += chunk.length;
      }

      const frames: Array<Uint8Array<ArrayBuffer>> = [];

      while (true) {
        if (pending < 4) break;
        const frameLen =
          ((byteAt(0) << 24) | (byteAt(1) << 16) | (byteAt(2) << 8) | byteAt(3)) >>> 0;
        if (frameLen > MAX_RELAY_FRAME_BYTES) {
          throw new Error("Relay stream frame exceeds maximum size");
        }
        if (pending < 4 + frameLen) {
          break;
        }
        consumeInto(null, 4);
        const frame = new Uint8Array(frameLen);
        if (frameLen > 0) {
          consumeInto(frame, frameLen);
        }
        frames.push(frame);
      }

      compactChunks();
      return frames;
    },
  };
}

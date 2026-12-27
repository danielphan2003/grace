// @effect-diagnostics globalTimers:off -- browser-local SHA-256 helpers: WebCrypto on secure origins, WASM and pure-TS fallbacks on insecure HTTP origins.
import { SHA256_WASM_BASE64 } from "./sha256FallbackWasm.ts";

const HEX_PAIRS: ReadonlyArray<string> = Array.from({ length: 256 }, (_, byte) =>
  byte.toString(16).padStart(2, "0"),
);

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

const hexFromBytes = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += HEX_PAIRS[bytes[i]!]!;
  }
  return out;
};

const hexFromWords = (
  h0: number,
  h1: number,
  h2: number,
  h3: number,
  h4: number,
  h5: number,
  h6: number,
  h7: number,
): string => {
  let out = "";
  for (const word of [h0, h1, h2, h3, h4, h5, h6, h7]) {
    const unsigned = word >>> 0;
    out +=
      HEX_PAIRS[(unsigned >>> 24) & 0xff]! +
      HEX_PAIRS[(unsigned >>> 16) & 0xff]! +
      HEX_PAIRS[(unsigned >>> 8) & 0xff]! +
      HEX_PAIRS[unsigned & 0xff]!;
  }
  return out;
};

const WASM_CHUNK_BYTES = 32 * 1024;
const WASM_OUT_BYTES = 32;
const WASM_INSTANCE_POOL_MAX = 4;
const ASYNC_YIELD_BYTES = 2 * 1024 * 1024;

interface Sha256WasmExports {
  readonly memory: WebAssembly.Memory;
  readonly __heap_base: number | WebAssembly.Global;
  readonly sha256_init: () => void;
  readonly sha256_update: (dataPtr: number, length: number) => void;
  readonly sha256_final: (outPtr: number) => void;
}

interface LoadedSha256Wasm {
  readonly exports: Sha256WasmExports;
  readonly inputPtr: number;
  readonly outPtr: number;
}

let cachedWasmModule: WebAssembly.Module | null | undefined;
const freeWasmInstances: Array<LoadedSha256Wasm> = [];

const decodeBase64 = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const disableWasm = (): void => {
  cachedWasmModule = null;
  freeWasmInstances.length = 0;
};

const ensureWasmMemory = (memory: WebAssembly.Memory, requiredBytes: number): void => {
  if (memory.buffer.byteLength >= requiredBytes) return;
  const missing = requiredBytes - memory.buffer.byteLength;
  memory.grow(Math.ceil(missing / 65_536));
};

const loadWasmModule = (): WebAssembly.Module | null => {
  if (cachedWasmModule !== undefined) return cachedWasmModule;
  try {
    if (typeof WebAssembly === "undefined" || typeof atob !== "function") {
      cachedWasmModule = null;
      return null;
    }
    cachedWasmModule = new WebAssembly.Module(decodeBase64(SHA256_WASM_BASE64));
    return cachedWasmModule;
  } catch {
    cachedWasmModule = null;
    return null;
  }
};

const createWasmInstance = (module: WebAssembly.Module): LoadedSha256Wasm | null => {
  try {
    const instance = new WebAssembly.Instance(module, {});
    const exports = instance.exports as unknown as Partial<Sha256WasmExports>;
    const heapBaseValue = exports.__heap_base;
    const heapBase =
      typeof heapBaseValue === "number"
        ? heapBaseValue
        : heapBaseValue !== undefined && typeof heapBaseValue === "object"
          ? heapBaseValue.value
          : undefined;
    if (
      typeof exports.sha256_init !== "function" ||
      typeof exports.sha256_update !== "function" ||
      typeof exports.sha256_final !== "function" ||
      exports.memory === undefined ||
      !(exports.memory.buffer instanceof ArrayBuffer) ||
      typeof heapBase !== "number" ||
      !Number.isFinite(heapBase)
    ) {
      return null;
    }
    const wasmExports = exports as Sha256WasmExports;
    const inputPtr = (Math.max(0, Math.trunc(heapBase)) + 7) & ~7;
    const outPtr = inputPtr + WASM_CHUNK_BYTES;
    ensureWasmMemory(wasmExports.memory, outPtr + WASM_OUT_BYTES);
    return { exports: wasmExports, inputPtr, outPtr };
  } catch {
    return null;
  }
};

const acquireWasmInstance = (): LoadedSha256Wasm | null => {
  const pooled = freeWasmInstances.pop();
  if (pooled !== undefined) return pooled;
  const module = loadWasmModule();
  if (module === null) return null;
  const created = createWasmInstance(module);
  if (created === null) disableWasm();
  return created;
};

const releaseWasmInstance = (instance: LoadedSha256Wasm): void => {
  if (cachedWasmModule === null) return;
  if (freeWasmInstances.length < WASM_INSTANCE_POOL_MAX) {
    freeWasmInstances.push(instance);
  }
};

const updateWasmInstance = (
  wasm: LoadedSha256Wasm,
  bytes: Uint8Array,
  offset: number,
  length: number,
): void => {
  new Uint8Array(wasm.exports.memory.buffer, wasm.inputPtr, length).set(
    bytes.subarray(offset, offset + length),
  );
  wasm.exports.sha256_update(wasm.inputPtr, length);
};

const digestFromWasm = (wasm: LoadedSha256Wasm): string => {
  wasm.exports.sha256_final(wasm.outPtr);
  return hexFromBytes(new Uint8Array(wasm.exports.memory.buffer, wasm.outPtr, WASM_OUT_BYTES));
};

const sha256WasmHex = (bytes: Uint8Array): string | null => {
  const wasm = acquireWasmInstance();
  if (wasm === null) return null;
  try {
    wasm.exports.sha256_init();
    let offset = 0;
    while (offset < bytes.length) {
      const length = Math.min(WASM_CHUNK_BYTES, bytes.length - offset);
      updateWasmInstance(wasm, bytes, offset, length);
      offset += length;
    }
    const digest = digestFromWasm(wasm);
    releaseWasmInstance(wasm);
    return digest;
  } catch {
    disableWasm();
    return null;
  }
};

const yieldToMainThread = (): Promise<void> => {
  const scheduler = (
    globalThis as { readonly scheduler?: { readonly yield?: () => Promise<void> } }
  ).scheduler;
  if (typeof scheduler?.yield === "function") return scheduler.yield();
  if (typeof MessageChannel === "function") {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.addEventListener(
        "message",
        () => {
          channel.port1.close();
          resolve();
        },
        { once: true },
      );
      channel.port2.postMessage(undefined);
    });
  }
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
};

const sha256WasmHexAsync = async (bytes: Uint8Array): Promise<string | null> => {
  const wasm = acquireWasmInstance();
  if (wasm === null) return null;
  try {
    wasm.exports.sha256_init();
    let offset = 0;
    while (offset < bytes.length) {
      const batchEnd = Math.min(offset + ASYNC_YIELD_BYTES, bytes.length);
      while (offset < batchEnd) {
        const length = Math.min(WASM_CHUNK_BYTES, batchEnd - offset);
        updateWasmInstance(wasm, bytes, offset, length);
        offset += length;
      }
      if (offset < bytes.length) await yieldToMainThread();
    }
    const digest = digestFromWasm(wasm);
    releaseWasmInstance(wasm);
    return digest;
  } catch {
    disableWasm();
    return null;
  }
};

const compressWords = (
  words: Int32Array,
  h: Uint32Array,
  block: Uint8Array,
  offset: number,
): void => {
  for (let i = 0; i < 16; i += 1) {
    const p = offset + i * 4;
    words[i] = (block[p]! << 24) | (block[p + 1]! << 16) | (block[p + 2]! << 8) | block[p + 3]! | 0;
  }
  let a = h[0]!;
  let b = h[1]!;
  let c = h[2]!;
  let d = h[3]!;
  let e = h[4]!;
  let f = h[5]!;
  let g = h[6]!;
  let x = h[7]!;
  for (let i = 0; i < 64; i += 1) {
    let wi: number;
    if (i < 16) {
      wi = words[i]!;
    } else {
      const w15 = words[(i - 15) & 15]!;
      const w2 = words[(i - 2) & 15]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      wi = (words[i & 15]! + s0 + words[(i - 7) & 15]! + s1) | 0;
      words[i & 15] = wi;
    }
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const t1 = (x + s1 + ch + SHA256_K[i]! + wi) | 0;
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (s0 + maj) | 0;
    x = g;
    g = f;
    f = e;
    e = (d + t1) | 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) | 0;
  }
  h[0] = (h[0]! + a) | 0;
  h[1] = (h[1]! + b) | 0;
  h[2] = (h[2]! + c) | 0;
  h[3] = (h[3]! + d) | 0;
  h[4] = (h[4]! + e) | 0;
  h[5] = (h[5]! + f) | 0;
  h[6] = (h[6]! + g) | 0;
  h[7] = (h[7]! + x) | 0;
};

interface Sha256JsState {
  readonly state: Uint32Array;
  readonly words: Int32Array;
  readonly buffer: Uint8Array;
  bufferLength: number;
  totalLength: number;
}

const createJsState = (): Sha256JsState => ({
  state: new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]),
  words: new Int32Array(16),
  buffer: new Uint8Array(64),
  bufferLength: 0,
  totalLength: 0,
});

const updateJsState = (hasher: Sha256JsState, chunk: Uint8Array): void => {
  const chunkLength = chunk.length;
  hasher.totalLength += chunkLength;
  let offset = 0;
  if (hasher.bufferLength > 0) {
    const needed = 64 - hasher.bufferLength;
    const take = Math.min(needed, chunkLength);
    hasher.buffer.set(chunk.subarray(0, take), hasher.bufferLength);
    hasher.bufferLength += take;
    offset += take;
    if (hasher.bufferLength === 64) {
      compressWords(hasher.words, hasher.state, hasher.buffer, 0);
      hasher.bufferLength = 0;
    }
  }
  while (offset + 64 <= chunkLength) {
    compressWords(hasher.words, hasher.state, chunk, offset);
    offset += 64;
  }
  const remaining = chunkLength - offset;
  if (remaining > 0) {
    hasher.buffer.set(chunk.subarray(offset), 0);
    hasher.bufferLength = remaining;
  }
};

const finalizeJsState = (hasher: Sha256JsState): string => {
  const totalLength = hasher.totalLength;
  const remainder = hasher.bufferLength;
  const tail = new Uint8Array(remainder < 56 ? 64 : 128);
  tail.set(hasher.buffer.subarray(0, remainder));
  tail[remainder] = 0x80;
  const bitLenHigh = Math.floor(totalLength / 0x2000_0000);
  const bitLenLow = (totalLength << 3) >>> 0;
  const tailLength = tail.length;
  tail[tailLength - 8] = (bitLenHigh >>> 24) & 0xff;
  tail[tailLength - 7] = (bitLenHigh >>> 16) & 0xff;
  tail[tailLength - 6] = (bitLenHigh >>> 8) & 0xff;
  tail[tailLength - 5] = bitLenHigh & 0xff;
  tail[tailLength - 4] = (bitLenLow >>> 24) & 0xff;
  tail[tailLength - 3] = (bitLenLow >>> 16) & 0xff;
  tail[tailLength - 2] = (bitLenLow >>> 8) & 0xff;
  tail[tailLength - 1] = bitLenLow & 0xff;
  for (let tailOffset = 0; tailOffset < tailLength; tailOffset += 64) {
    compressWords(hasher.words, hasher.state, tail, tailOffset);
  }
  return hexFromWords(
    hasher.state[0]!,
    hasher.state[1]!,
    hasher.state[2]!,
    hasher.state[3]!,
    hasher.state[4]!,
    hasher.state[5]!,
    hasher.state[6]!,
    hasher.state[7]!,
  );
};

export const sha256PureJsHex = (input: Uint8Array): string => {
  const hasher = createJsState();
  updateJsState(hasher, input);
  return finalizeJsState(hasher);
};

const sha256PureJsHexAsync = async (input: Uint8Array): Promise<string> => {
  const hasher = createJsState();
  let offset = 0;
  while (offset < input.length) {
    const length = Math.min(ASYNC_YIELD_BYTES, input.length - offset);
    updateJsState(hasher, input.subarray(offset, offset + length));
    offset += length;
    if (offset < input.length) await yieldToMainThread();
  }
  return finalizeJsState(hasher);
};

export const sha256FallbackHex = (bytes: Uint8Array): string =>
  sha256WasmHex(bytes) ?? sha256PureJsHex(bytes);

const sha256FallbackHexAsync = async (bytes: Uint8Array): Promise<string> => {
  const wasmDigest = await sha256WasmHexAsync(bytes);
  return wasmDigest ?? sha256PureJsHexAsync(bytes);
};

export const resetSha256FallbackCacheForTests = (): void => {
  cachedWasmModule = undefined;
  freeWasmInstances.length = 0;
};

export const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  if (typeof crypto !== "undefined" && crypto.subtle !== undefined) {
    try {
      const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
      return hexFromBytes(new Uint8Array(digest));
    } catch {
      // Fall through to the local fallback.
    }
  }
  return sha256FallbackHexAsync(bytes);
};

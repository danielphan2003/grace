// Must load first: installs Nitro UI runtime globals (`fetch`, timers, `WebSocket`) and `crypto`.
import "nitro-ui-runtime";
import { registerNativeAesGcmBackend } from "@grace/client-runtime";
import { gracePlatform } from "./native.ts";

class GraceFormDataShim {
  private readonly entries: Array<[string, unknown]> = [];

  append(name: string, value: unknown): void {
    this.entries.push([name, value]);
  }

  get(name: string): unknown {
    for (const [entryName, value] of this.entries) {
      if (entryName === name) return value;
    }
    return undefined;
  }

  has(name: string): boolean {
    return this.entries.some(([entryName]) => entryName === name);
  }
}

if (typeof globalThis.FormData === "undefined") {
  (globalThis as { FormData?: unknown }).FormData = GraceFormDataShim;
}

export const platformFetch: typeof globalThis.fetch = globalThis.fetch;

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

registerNativeAesGcmBackend({
  encrypt: (key, nonce, plaintext, aad) =>
    new Uint8Array(
      gracePlatform().aesGcmEncrypt(
        toOwnedArrayBuffer(key),
        toOwnedArrayBuffer(nonce),
        toOwnedArrayBuffer(plaintext),
        toOwnedArrayBuffer(aad),
      ),
    ),
  decrypt: (key, nonce, ciphertextWithTag, aad) =>
    new Uint8Array(
      gracePlatform().aesGcmDecrypt(
        toOwnedArrayBuffer(key),
        toOwnedArrayBuffer(nonce),
        toOwnedArrayBuffer(ciphertextWithTag),
        toOwnedArrayBuffer(aad),
      ),
    ),
});

function getRandomValues<T extends ArrayBufferView | null>(array: T): T {
  if (array === null) return array;
  const bytes = new Uint8Array(gracePlatform().randomBytes(array.byteLength));
  new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(bytes);
  return array;
}

function randomUUID(): string {
  const bytes = new Uint8Array(gracePlatform().randomBytes(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

if (globalThis.crypto === undefined) {
  (globalThis as { crypto: unknown }).crypto = { getRandomValues, randomUUID };
}

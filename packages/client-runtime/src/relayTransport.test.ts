import { describe, expect, it, vi } from "vite-plus/test";
import type { GraceHttpRequestInit, GraceHttpResponse } from "./host.ts";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  ctEqual,
  decryptRelayFrame,
  decryptRelayFrameAsync,
  deriveRelayKeys,
  encodeLengthPrefixedFrame,
  encryptRelayFrame,
  encryptRelayFrameAsync,
  encryptRelayFrameForVersion,
  generateRelayKey,
  registerNativeAesGcmBackend,
  RELAY_FRAME_VERSION,
  RELAY_FRAME_VERSION_V2,
  supportsAsyncAesGcm,
  supportsSyncAesGcm,
  utf8Decode,
  utf8Encode,
  type NativeAesGcmBackend,
} from "./relayCrypto.ts";
import {
  buildRelayClientWsUrl,
  buildRelayNodeWsUrl,
  buildRelayStatusUrl,
  buildRelayTunnelUrl,
  buildRelayVirtualServerUrl,
  createRelayGraceFetch,
  createRelayWebFetch,
  createRelayWebSocket,
  formatRelayPairQuery,
  normalizeRelayConfig,
  parseRelayPairingParams,
  parseRelayVirtualUrl,
  RELAY_HEADER_CLIENT_AUTH,
  type RelayConfig,
  type RelayHttpRequestEnvelope,
  type RelayWebSocketLike,
} from "./relayTransport.ts";

const makeFixedRandom = (seedByte: number) => (len: number) => new Uint8Array(len).fill(seedByte);

const makeSequentialRandom = () => {
  let counter = 0;
  return (len: number) => {
    counter += 1;
    return new Uint8Array(len).fill(counter);
  };
};

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
};

const makeTestRelay = (): RelayConfig => ({
  relayUrl: "https://relay.c-137.me",
  nodeId: "node_supercomputer",
  e2eeKey: generateRelayKey(makeFixedRandom(0x5a)),
});

const concatBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  let len = 0;
  for (const part of parts) len += part.length;
  const out = new Uint8Array(len);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const buildEncryptedTunnelResponse = (
  e2eeKey: string,
  status: number,
  headers: Record<string, string>,
  chunks: ReadonlyArray<Uint8Array>,
  options?: { readonly omitEof?: boolean },
): Uint8Array<ArrayBuffer> => {
  const { encKey } = deriveRelayKeys(e2eeKey);
  const rand = makeFixedRandom(0x22);
  const frames: Array<Uint8Array> = [];

  const headBytes = utf8Encode(JSON.stringify({ status, headers }));
  frames.push(
    encodeLengthPrefixedFrame(encryptRelayFrame(encKey, headBytes, "res-head", undefined, rand)),
  );

  for (let i = 0; i < chunks.length; i += 1) {
    frames.push(
      encodeLengthPrefixedFrame(
        encryptRelayFrame(encKey, chunks[i]!, `res-chunk:${i}`, undefined, rand),
      ),
    );
  }
  if (!options?.omitEof) {
    frames.push(
      encodeLengthPrefixedFrame(
        encryptRelayFrame(encKey, new Uint8Array(0), `res-chunk:${chunks.length}`, undefined, rand),
      ),
    );
  }
  return concatBytes(frames);
};

describe("relayTransport", () => {
  it("builds and parses relay URLs and pairing parameters", () => {
    const relay = makeTestRelay();
    const keys = deriveRelayKeys(relay.e2eeKey);

    expect(
      normalizeRelayConfig({
        relayUrl: " https://relay.c-137.me/// ",
        nodeId: " node_1 ",
        e2eeKey: ` ${relay.e2eeKey} `,
      }),
    ).toEqual({
      relayUrl: "https://relay.c-137.me",
      nodeId: "node_1",
      e2eeKey: relay.e2eeKey,
    });
    expect(
      normalizeRelayConfig({
        relayUrl: "ftp://relay.c-137.me",
        nodeId: "node_1",
        e2eeKey: relay.e2eeKey,
      }),
    ).toBeUndefined();
    expect(
      normalizeRelayConfig({
        relayUrl: "https://relay.c-137.me",
        nodeId: "node_1",
        e2eeKey: "bad-key",
      }),
    ).toBeUndefined();

    const virtualBase = buildRelayVirtualServerUrl("node/alpha");
    expect(virtualBase).toBe("https://grace-relay.local/node%2Falpha");
    expect(parseRelayVirtualUrl(`${virtualBase}/api/tracks?limit=50`)).toEqual({
      nodeId: "node/alpha",
      path: "/api/tracks?limit=50",
    });
    expect(parseRelayVirtualUrl(virtualBase)).toEqual({
      nodeId: "node/alpha",
      path: "/",
    });
    expect(parseRelayVirtualUrl("https://grace.c-137.me/api/tracks")).toBeNull();

    expect(buildRelayTunnelUrl("https://relay.c-137.me/", "node_1")).toBe(
      "https://relay.c-137.me/api/relay/tunnel/node_1",
    );
    expect(buildRelayStatusUrl("https://relay.c-137.me/", "node_1")).toBe(
      "https://relay.c-137.me/api/relay/status/node_1",
    );
    expect(buildRelayNodeWsUrl("https://relay.c-137.me/", "node_1")).toBe(
      "wss://relay.c-137.me/api/relay/node/node_1",
    );
    expect(buildRelayClientWsUrl("http://localhost:8787/", "node_1", keys.clientAuthProof)).toBe(
      `ws://localhost:8787/api/relay/client/node_1?auth=${keys.clientAuthProof}`,
    );

    const query = formatRelayPairQuery(relay);
    const paramsMap = new Map(
      `server=https%3A%2F%2Fgrace.c-137.me&code=123&${query}`.split("&").map((part) => {
        const [k, v = ""] = part.split("=");
        return [decodeURIComponent(k!), decodeURIComponent(v)] as const;
      }),
    );
    expect(parseRelayPairingParams({ get: (k) => paramsMap.get(k) ?? null })).toEqual(relay);
    expect(
      parseRelayPairingParams({ get: (k) => (k === "relay" ? "https://relay.c-137.me" : null) }),
    ).toBeUndefined();
  });

  it("tunnels GraceFetchFn requests with encrypted envelopes and chunked encrypted responses", async () => {
    const relay = makeTestRelay();
    const keys = deriveRelayKeys(relay.e2eeKey);
    const observedCalls: Array<{
      readonly url: string;
      readonly init: GraceHttpRequestInit | undefined;
      readonly envelope: RelayHttpRequestEnvelope;
    }> = [];

    const relayFetch = createRelayGraceFetch(
      relay,
      async (input, init): Promise<GraceHttpResponse> => {
        const bodyBytes = init?.body as Uint8Array;
        const envelope = JSON.parse(
          utf8Decode(await decryptRelayFrameAsync(keys.encKey, bodyBytes, "req")),
        ) as RelayHttpRequestEnvelope;
        observedCalls.push({ url: input, init, envelope });

        const payloadBytes = buildEncryptedTunnelResponse(
          relay.e2eeKey,
          201,
          { "content-type": "application/json", "x-grace-env": "supercomputer" },
          [utf8Encode('{"ok":'), utf8Encode('true,"count":2}')],
        );

        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () => "",
          arrayBuffer: async () => payloadBytes.buffer,
        };
      },
      { randomBytes: makeFixedRandom(0x13) },
    );

    const virtualUrl = `${buildRelayVirtualServerUrl(relay.nodeId)}/api/tracks?limit=50`;
    const res = await relayFetch(virtualUrl, {
      method: "POST",
      headers: {
        Authorization: "Bearer grc_secret_token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ hello: "world" }),
    });

    expect(observedCalls).toHaveLength(1);
    const call = observedCalls[0]!;
    expect(call.url).toBe("https://relay.c-137.me/api/relay/tunnel/node_supercomputer");
    expect(call.init?.headers?.[RELAY_HEADER_CLIENT_AUTH]).toBe(keys.clientAuthProof);
    expect(call.init?.headers?.Authorization).toBeUndefined();
    expect(call.envelope).toEqual({
      method: "POST",
      path: "/api/tracks?limit=50",
      headers: {
        Authorization: "Bearer grc_secret_token",
        "content-type": "application/json",
      },
      bodyBase64: "eyJoZWxsbyI6IndvcmxkIn0=",
      ...(typeof (globalThis as { readonly DecompressionStream?: unknown }).DecompressionStream ===
      "function"
        ? { acceptTunnelEncoding: "gzip" }
        : {}),
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe(201);
    expect(res.headers).toEqual({
      "content-type": "application/json",
      "x-grace-env": "supercomputer",
    });
    expect(await res.json()).toEqual({ ok: true, count: 2 });
  });

  it("rejects truncated, wrong-key, and node-error relay tunnel responses in createRelayGraceFetch", async () => {
    const relay = makeTestRelay();
    const otherKey = generateRelayKey(makeFixedRandom(0x99));

    const truncatedFetch = createRelayGraceFetch(relay, async () => {
      const payload = buildEncryptedTunnelResponse(
        relay.e2eeKey,
        200,
        {},
        [utf8Encode("partial")],
        { omitEof: true },
      );
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => "",
        arrayBuffer: async () => payload.buffer,
      };
    });
    await expect(truncatedFetch("/api/stats")).rejects.toThrow("Relay stream truncated before EOF");

    const wrongKeyFetch = createRelayGraceFetch(relay, async () => {
      const payload = buildEncryptedTunnelResponse(otherKey, 200, {}, [utf8Encode("secret")]);
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () => "",
        arrayBuffer: async () => payload.buffer,
      };
    });
    await expect(wrongKeyFetch("/api/stats")).rejects.toThrow("Relay decryption failed");

    const relay502Fetch = createRelayGraceFetch(relay, async () => ({
      ok: false,
      status: 502,
      json: async () => ({}),
      text: async () => "Node offline",
    }));
    await expect(relay502Fetch("/api/stats")).rejects.toThrow(
      "Relay tunnel error (502): Node offline",
    );
  });

  it("streams chunked responses in createRelayWebFetch, preserves media headers, and catches truncation", async () => {
    const relay = makeTestRelay();
    const audioChunk1 = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00]);
    const audioChunk2 = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05]);
    const fullWire = buildEncryptedTunnelResponse(
      relay.e2eeKey,
      206,
      {
        "content-type": "audio/flac",
        "content-range": "bytes 0-10/1024",
        "content-length": "11",
        "accept-ranges": "bytes",
        etag: '"flac-1"',
      },
      [audioChunk1, audioChunk2],
    );

    const WebReadableStream = (
      globalThis as unknown as {
        readonly ReadableStream: new (source: {
          pull?: (controller: { enqueue: (chunk: Uint8Array) => void; close: () => void }) => void;
          start?: (controller: { enqueue: (chunk: Uint8Array) => void; close: () => void }) => void;
        }) => unknown;
      }
    ).ReadableStream;
    const WebResponse = (
      globalThis as unknown as {
        readonly Response: new (
          body: unknown,
          init?: { readonly status?: number },
        ) => {
          readonly ok: boolean;
          readonly status: number;
          readonly headers: { get: (name: string) => string | null };
          arrayBuffer: () => Promise<ArrayBuffer>;
        };
      }
    ).Response;

    const streamingWebFetch = createRelayWebFetch(
      relay,
      async (_input: string, _init?: { readonly headers?: Record<string, string> }) => {
        let offset = 0;
        const body = new WebReadableStream({
          pull(controller) {
            if (offset >= fullWire.length) {
              controller.close();
              return;
            }
            const nextEnd = Math.min(offset + 7, fullWire.length);
            controller.enqueue(fullWire.subarray(offset, nextEnd));
            offset = nextEnd;
          },
        });
        return new WebResponse(body, { status: 200 });
      },
      { randomBytes: makeFixedRandom(0x41) },
    );

    const res = await streamingWebFetch(
      `${buildRelayVirtualServerUrl(relay.nodeId)}/api/tracks/trk_1/stream`,
      { headers: { Range: "bytes=0-10" } },
    );

    expect(res.status).toBe(206);
    expect(res.headers.get("content-type")).toBe("audio/flac");
    expect(res.headers.get("content-range")).toBe("bytes 0-10/1024");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("etag")).toBe('"flac-1"');

    const body = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(body)).toEqual([...audioChunk1, ...audioChunk2]);

    const truncatedWire = buildEncryptedTunnelResponse(
      relay.e2eeKey,
      200,
      { "content-type": "audio/flac" },
      [audioChunk1],
      { omitEof: true },
    );
    const truncatedWebFetch = createRelayWebFetch(relay, async (_input: string) => {
      const bodyStream = new WebReadableStream({
        start(controller) {
          controller.enqueue(truncatedWire);
          controller.close();
        },
      });
      return new WebResponse(bodyStream, { status: 200 });
    });

    const badRes = await truncatedWebFetch("/api/tracks/trk_1/stream");
    await expect(badRes.arrayBuffer()).rejects.toThrow("Relay stream truncated before EOF");
  });

  it("falls back to v1 WS frames when neither sync nor async AES-GCM is available", () => {
    const relay = makeTestRelay();
    const keys = deriveRelayKeys(relay.e2eeKey);
    vi.stubGlobal("crypto", {
      getRandomValues: (arr: Uint8Array) => arr,
    });
    try {
      expect(supportsSyncAesGcm()).toBe(false);
      expect(supportsAsyncAesGcm()).toBe(false);
      let capturedUrl = "";
      const sentWire: Array<string | Uint8Array> = [];
      const handlers = new Map<string, Array<(ev: { readonly data?: unknown }) => void>>();
      let state = 0;

      const fakeBaseCreate = (url: string): RelayWebSocketLike => {
        capturedUrl = url;
        return {
          get readyState() {
            return state;
          },
          addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void) {
            const list = handlers.get(type) ?? [];
            list.push(listener);
            handlers.set(type, list);
          },
          send(data) {
            sentWire.push(data);
          },
          close() {
            state = 3;
          },
        };
      };

      const ws = createRelayWebSocket(relay, fakeBaseCreate, {
        ticket: "ws_tkt_secret",
        randomBytes: makeFixedRandom(0x77),
      });

      expect(capturedUrl).toBe(
        `wss://relay.c-137.me/api/relay/client/node_supercomputer?auth=${keys.clientAuthProof}`,
      );
      expect(capturedUrl).not.toContain("ws_tkt_secret");
      expect(sentWire).toHaveLength(0);

      ws.send(JSON.stringify({ _tag: "Ping" }));
      expect(sentWire).toHaveLength(0);

      state = 1;
      for (const listener of handlers.get("open") ?? []) {
        listener({});
      }
      expect(sentWire).toHaveLength(2);

      const authFrameBytes =
        typeof sentWire[0] === "string" ? base64UrlToBytes(sentWire[0]) : sentWire[0]!;
      expect(authFrameBytes[0]).toBe(RELAY_FRAME_VERSION);
      expect(
        JSON.parse(utf8Decode(decryptRelayFrame(keys.encKey, authFrameBytes, "ws-c2n"))),
      ).toEqual({
        type: "auth",
        ticket: "ws_tkt_secret",
      });

      const received: Array<string> = [];
      let errorCount = 0;
      ws.addEventListener("message", (ev) => {
        received.push(String(ev.data));
      });
      ws.addEventListener("error", () => {
        errorCount += 1;
      });

      const serverFrame1 = encryptRelayFrame(
        keys.encKey,
        utf8Encode(JSON.stringify({ _tag: "Pong", serverTimeMs: 12345 })),
        "ws-n2c",
        undefined,
        makeFixedRandom(0x31),
      );
      for (const l of handlers.get("message") ?? []) {
        l({ data: bytesToBase64Url(serverFrame1) });
      }
      expect(received).toEqual(['{"_tag":"Pong","serverTimeMs":12345}']);

      const serverFrame2 = encryptRelayFrame(
        keys.encKey,
        utf8Encode(JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 9 })),
        "ws-n2c",
        undefined,
        makeFixedRandom(0x32),
      );
      for (const l of handlers.get("message") ?? []) {
        l({ data: serverFrame2 });
      }
      expect(received).toHaveLength(2);
      expect(JSON.parse(received[1]!)).toEqual({ _tag: "LibraryUpdated", syncCursor: 9 });

      const forgedFrame = new Uint8Array(serverFrame2);
      forgedFrame[forgedFrame.length - 1] = (forgedFrame[forgedFrame.length - 1] ?? 0) ^ 0xff;
      for (const l of handlers.get("message") ?? []) {
        l({ data: forgedFrame });
      }
      expect(received).toHaveLength(2);
      expect(errorCount).toBe(1);

      ws.close();
      expect(ws.readyState).toBe(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends v2 WS frames when a native sync AES-GCM backend is registered and decrypts v1 and v2 replies", () => {
    const relay = makeTestRelay();
    const keys = deriveRelayKeys(relay.e2eeKey);
    const fakeBackend: NativeAesGcmBackend = {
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
    };
    const sentWire: Array<string | Uint8Array> = [];
    const handlers = new Map<string, Array<(ev: { readonly data?: unknown }) => void>>();
    let state = 1;

    try {
      registerNativeAesGcmBackend(fakeBackend);
      expect(supportsSyncAesGcm()).toBe(true);
      const ws = createRelayWebSocket(
        relay,
        () => ({
          get readyState() {
            return state;
          },
          addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void) {
            const list = handlers.get(type) ?? [];
            list.push(listener);
            handlers.set(type, list);
          },
          send(data) {
            sentWire.push(data);
          },
          close() {
            state = 3;
          },
        }),
        { ticket: "ws_v2_ticket", randomBytes: makeFixedRandom(0x55) },
      );

      expect(sentWire).toHaveLength(1);
      const authFrameBytes =
        typeof sentWire[0] === "string" ? base64UrlToBytes(sentWire[0]) : sentWire[0]!;
      expect(authFrameBytes[0]).toBe(RELAY_FRAME_VERSION_V2);
      expect(
        JSON.parse(utf8Decode(decryptRelayFrame(keys.encKey, authFrameBytes, "ws-c2n"))),
      ).toEqual({ type: "auth", ticket: "ws_v2_ticket" });

      const received: Array<string> = [];
      ws.addEventListener("message", (event) => {
        received.push(String(event.data));
      });

      const v1Reply = encryptRelayFrame(
        keys.encKey,
        utf8Encode(JSON.stringify({ _tag: "Pong", serverTimeMs: 1 })),
        "ws-n2c",
        undefined,
        makeFixedRandom(0x11),
      );
      const v2Reply = encryptRelayFrameForVersion(
        keys.encKey,
        utf8Encode(JSON.stringify({ _tag: "Hello", environmentId: "env_v2" })),
        "ws-n2c",
        RELAY_FRAME_VERSION_V2,
        undefined,
        makeFixedRandom(0x22),
      );
      expect(v2Reply[0]).toBe(RELAY_FRAME_VERSION_V2);
      for (const listener of handlers.get("message") ?? []) {
        listener({ data: bytesToBase64Url(v1Reply) });
        listener({ data: v2Reply });
      }
      expect(received).toHaveLength(2);
      expect(JSON.parse(received[0]!)).toEqual({ _tag: "Pong", serverTimeMs: 1 });
      expect(JSON.parse(received[1]!)).toEqual({ _tag: "Hello", environmentId: "env_v2" });
      ws.close();
    } finally {
      registerNativeAesGcmBackend(undefined);
    }
    expect(supportsSyncAesGcm()).toBe(false);
  });

  it("negotiates v2 AES-GCM over WebCrypto without a native backend and preserves WS frame order", async () => {
    const relay = makeTestRelay();
    const keys = deriveRelayKeys(relay.e2eeKey);
    expect(supportsSyncAesGcm()).toBe(false);
    expect(supportsAsyncAesGcm()).toBe(true);
    const sentWire: Array<string | Uint8Array> = [];
    const handlers = new Map<string, Array<(ev: { readonly data?: unknown }) => void>>();
    const sentWaiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
    let state = 1;

    const waitForSent = (count: number): Promise<void> => {
      if (sentWire.length >= count) return Promise.resolve();
      return new Promise<void>((resolve) => {
        sentWaiters.push({ count, resolve });
      });
    };

    const ws = createRelayWebSocket(
      relay,
      () => ({
        get readyState() {
          return state;
        },
        addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void) {
          const list = handlers.get(type) ?? [];
          list.push(listener);
          handlers.set(type, list);
        },
        send(data) {
          sentWire.push(data);
          for (let i = sentWaiters.length - 1; i >= 0; i -= 1) {
            const waiter = sentWaiters[i]!;
            if (sentWire.length >= waiter.count) {
              sentWaiters.splice(i, 1);
              waiter.resolve();
            }
          }
        },
        close() {
          state = 3;
        },
      }),
      { ticket: "ws_web_ticket", randomBytes: makeSequentialRandom() },
    );

    await waitForSent(1);
    const authBytes =
      typeof sentWire[0] === "string" ? base64UrlToBytes(sentWire[0]) : sentWire[0]!;
    expect(authBytes[0]).toBe(RELAY_FRAME_VERSION_V2);
    expect(
      JSON.parse(utf8Decode(await decryptRelayFrameAsync(keys.encKey, authBytes, "ws-c2n"))),
    ).toEqual({ type: "auth", ticket: "ws_web_ticket" });

    ws.send("first");
    ws.send("second");
    ws.send("third");
    await waitForSent(4);
    const sentFrames = sentWire
      .slice(1)
      .map((wire) => (typeof wire === "string" ? base64UrlToBytes(wire) : wire));
    expect(sentFrames.map((frame) => frame[0])).toEqual([
      RELAY_FRAME_VERSION_V2,
      RELAY_FRAME_VERSION_V2,
      RELAY_FRAME_VERSION_V2,
    ]);
    const decodedSends: Array<string> = [];
    for (const frame of sentFrames) {
      decodedSends.push(utf8Decode(await decryptRelayFrameAsync(keys.encKey, frame, "ws-c2n")));
    }
    expect(decodedSends).toEqual(["first", "second", "third"]);

    const received: Array<string> = [];
    const receivedThree = deferred();
    const errored = deferred();
    ws.addEventListener("message", (event) => {
      received.push(String(event.data));
      if (received.length === 3) receivedThree.resolve();
    });
    ws.addEventListener("error", () => {
      errored.resolve();
    });

    const v2First = await encryptRelayFrameAsync(
      keys.encKey,
      utf8Encode('{"seq":1}'),
      "ws-n2c",
      new Uint8Array(12).fill(1),
    );
    const v1Legacy = encryptRelayFrame(
      keys.encKey,
      utf8Encode('{"seq":"legacy"}'),
      "ws-n2c",
      new Uint8Array(12).fill(2),
    );
    const v2Third = await encryptRelayFrameAsync(
      keys.encKey,
      utf8Encode('{"seq":3}'),
      "ws-n2c",
      new Uint8Array(12).fill(3),
    );
    for (const listener of handlers.get("message") ?? []) {
      listener({ data: bytesToBase64Url(v2First) });
      listener({ data: v1Legacy });
      listener({ data: bytesToBase64Url(v2Third) });
    }
    await receivedThree.promise;
    expect(received).toEqual(['{"seq":1}', '{"seq":"legacy"}', '{"seq":3}']);

    const tampered = new Uint8Array(v2Third);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff;
    for (const listener of handlers.get("message") ?? []) {
      listener({ data: bytesToBase64Url(tampered) });
    }
    await errored.promise;
    expect(received).toHaveLength(3);

    const largePlain = new Uint8Array(128 * 1024);
    for (let i = 0; i < largePlain.length; i += 1) {
      largePlain[i] = (i * 13) & 0xff;
    }
    ws.send(largePlain);
    await waitForSent(5);
    const largeWire = sentWire[4]!;
    const largeBytes = typeof largeWire === "string" ? base64UrlToBytes(largeWire) : largeWire;
    expect(largeBytes[0]).toBe(RELAY_FRAME_VERSION_V2);
    expect(
      ctEqual(await decryptRelayFrameAsync(keys.encKey, largeBytes, "ws-c2n"), largePlain),
    ).toBe(true);

    ws.close();
    expect(ws.readyState).toBe(3);
  });

  it("reports async v2 WS encryption failures to error listeners", async () => {
    const relay = makeTestRelay();
    vi.stubGlobal("crypto", {
      getRandomValues: (arr: Uint8Array) => arr,
      subtle: {
        importKey: async () => ({}),
        encrypt: async () => {
          throw new Error("encrypt failed");
        },
        decrypt: async () => new ArrayBuffer(0),
      },
    });
    try {
      const sentWire: Array<string | Uint8Array> = [];
      const handlers = new Map<string, Array<(ev: { readonly data?: unknown }) => void>>();
      const ws = createRelayWebSocket(
        relay,
        () => ({
          readyState: 1,
          addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void) {
            const list = handlers.get(type) ?? [];
            list.push(listener);
            handlers.set(type, list);
          },
          send(data) {
            sentWire.push(data);
          },
          close() {},
        }),
        { ticket: "ws_error_ticket", randomBytes: makeSequentialRandom() },
      );
      const errored = deferred();
      ws.addEventListener("error", () => {
        errored.resolve();
      });
      await errored.promise;
      expect(sentWire).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("drops queued WS sends when closed before async v2 encryption completes", async () => {
    const relay = makeTestRelay();
    const encryptStarted = deferred();
    const releaseEncrypt = deferred();
    let encryptCalls = 0;
    vi.stubGlobal("crypto", {
      getRandomValues: (arr: Uint8Array) => arr,
      subtle: {
        importKey: async () => ({}),
        encrypt: async () => {
          encryptCalls += 1;
          encryptStarted.resolve();
          await releaseEncrypt.promise;
          return new ArrayBuffer(16);
        },
        decrypt: async () => new ArrayBuffer(0),
      },
    });
    try {
      const sentWire: Array<string | Uint8Array> = [];
      const handlers = new Map<string, Array<(ev: { readonly data?: unknown }) => void>>();
      let state = 1;
      const ws = createRelayWebSocket(
        relay,
        () => ({
          get readyState() {
            return state;
          },
          addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void) {
            const list = handlers.get(type) ?? [];
            list.push(listener);
            handlers.set(type, list);
          },
          send(data) {
            sentWire.push(data);
          },
          close() {
            state = 3;
          },
        }),
        { ticket: "ws_close_send_ticket", randomBytes: makeSequentialRandom() },
      );
      ws.send("queued-second");
      await encryptStarted.promise;
      ws.close();
      releaseEncrypt.resolve();
      await flushMicrotasks();
      expect(encryptCalls).toBe(1);
      expect(sentWire).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("drops pending WS message dispatch when closed before async v2 decryption completes", async () => {
    const relay = makeTestRelay();
    const decryptStarted = deferred();
    const releaseDecrypt = deferred();
    vi.stubGlobal("crypto", {
      getRandomValues: (arr: Uint8Array) => arr,
      subtle: {
        importKey: async () => ({}),
        encrypt: async () => new ArrayBuffer(16),
        decrypt: async () => {
          decryptStarted.resolve();
          await releaseDecrypt.promise;
          return utf8Encode('{"late":true}').buffer;
        },
      },
    });
    try {
      const handlers = new Map<string, Array<(ev: { readonly data?: unknown }) => void>>();
      const ws = createRelayWebSocket(relay, () => ({
        readyState: 1,
        addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void) {
          const list = handlers.get(type) ?? [];
          list.push(listener);
          handlers.set(type, list);
        },
        send() {},
        close() {},
      }));
      const received: Array<string> = [];
      let errorCount = 0;
      ws.addEventListener("message", (event) => {
        received.push(String(event.data));
      });
      ws.addEventListener("error", () => {
        errorCount += 1;
      });
      const dummyV2Frame = new Uint8Array(1 + 12 + 16);
      dummyV2Frame[0] = RELAY_FRAME_VERSION_V2;
      for (const listener of handlers.get("message") ?? []) {
        listener({ data: dummyV2Frame });
      }
      await decryptStarted.promise;
      ws.close();
      releaseDecrypt.resolve();
      await flushMicrotasks();
      expect(received).toHaveLength(0);
      expect(errorCount).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("decompresses gzip-encoded v2 AES-GCM tunnel responses transparently", async () => {
    const relay = makeTestRelay();
    const { encKey } = deriveRelayKeys(relay.e2eeKey);
    const rand = makeFixedRandom(0x44);
    const largePayload = JSON.stringify({
      tracks: Array.from({ length: 40 }, (_, i) => ({
        id: `trk_${i}`,
        title: `Ambient Track ${i}`,
        artist: "Grace Artist",
      })),
    });

    const CompressionStreamCtor = (
      globalThis as unknown as {
        readonly CompressionStream: new (format: "gzip") => unknown;
      }
    ).CompressionStream;
    const WebReadableStream = (
      globalThis as unknown as {
        readonly ReadableStream: new (source: {
          start: (controller: { enqueue: (chunk: Uint8Array) => void; close: () => void }) => void;
        }) => { readonly pipeThrough: (t: unknown) => unknown };
      }
    ).ReadableStream;
    const WebResponse = (
      globalThis as unknown as {
        readonly Response: new (body: unknown) => {
          readonly arrayBuffer: () => Promise<ArrayBuffer>;
        };
      }
    ).Response;
    const compressedBuf = await new WebResponse(
      new WebReadableStream({
        start(controller) {
          controller.enqueue(utf8Encode(largePayload));
          controller.close();
        },
      }).pipeThrough(new CompressionStreamCtor("gzip")),
    ).arrayBuffer();
    const compressedBytes = new Uint8Array(compressedBuf);
    expect(compressedBytes.byteLength * 3).toBeLessThan(utf8Encode(largePayload).byteLength);

    const headFrame = await encryptRelayFrameAsync(
      encKey,
      utf8Encode(
        JSON.stringify({
          status: 200,
          headers: { "content-type": "application/json" },
          tunnelEncoding: "gzip",
        }),
      ),
      "res-head",
      undefined,
      rand,
    );
    const bodyFrame = await encryptRelayFrameAsync(
      encKey,
      compressedBytes,
      "res-chunk:0",
      undefined,
      rand,
    );
    const eofFrame = await encryptRelayFrameAsync(
      encKey,
      new Uint8Array(0),
      "res-chunk:1",
      undefined,
      rand,
    );
    const wire = concatBytes([
      encodeLengthPrefixedFrame(headFrame),
      encodeLengthPrefixedFrame(bodyFrame),
      encodeLengthPrefixedFrame(eofFrame),
    ]);

    const relayFetch = createRelayGraceFetch(relay, async () => ({
      ok: true,
      status: 200,
      json: async () => ({}),
      text: async () => "",
      arrayBuffer: async () => wire.buffer,
    }));

    const res = await relayFetch("/api/sync/delta?cursor=0");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(largePayload);
  });
});

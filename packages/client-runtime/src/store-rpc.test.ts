import { UserId, type ProviderSettingsResponse, type WsServerMessage } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { GraceApiClient } from "./api.ts";
import type { GraceHttpResponse } from "./host.ts";
import { createGraceRpcClient, type GraceWebSocketLike } from "./rpcClient.ts";
import { GraceClientStore } from "./store.ts";
import {
  flushMicrotasks,
  jsonResponse,
  makeCapabilitiesResponse,
  makeFakeAudio,
  makeStatsPayload,
  makeStatsResponse,
  makeSyncResponse,
} from "./store-test-helpers.ts";
import { makeStorage } from "./test-utils.ts";

type SocketEvent = { readonly data?: unknown };
type SocketListener = (event: SocketEvent) => void;

interface FakeSocket extends GraceWebSocketLike {
  readonly url: string;
  readonly sent: Array<string>;
  readonly emit: (type: "message" | "close" | "error" | "open", event?: SocketEvent) => void;
  readonly closeFromServer: () => void;
}

const makeFakeSocket = (
  url: string,
  onSend?: (data: string, socket: FakeSocket) => void,
): FakeSocket => {
  const listeners: Record<string, Set<SocketListener>> = {
    message: new Set(),
    close: new Set(),
    error: new Set(),
    open: new Set(),
  };
  const sent: Array<string> = [];
  let readyState = 1;
  const socket: FakeSocket = {
    url,
    get readyState() {
      return readyState;
    },
    sent,
    addEventListener: (type, listener) => {
      listeners[type]?.add(listener);
    },
    close: () => {
      readyState = 3;
    },
    send: (data: string | Uint8Array) => {
      const text = typeof data === "string" ? data : String(data);
      sent.push(text);
      onSend?.(text, socket);
    },
    emit: (type, event = {}) => {
      if (type === "close") readyState = 3;
      for (const listener of listeners[type] ?? []) listener(event);
    },
    closeFromServer: () => {
      socket.emit("close");
    },
  };
  return socket;
};

const HELLO_FRAME: WsServerMessage = {
  _tag: "Hello",
  user: {
    id: UserId.make("usr_rpc"),
    username: "danie",
    displayName: "Daniel",
    role: "member",
  },
  syncCursor: 1,
  queue: {
    userId: UserId.make("usr_rpc"),
    trackIds: [],
    currentIndex: 0,
    positionMs: 0,
    isPlaying: false,
    revision: 1,
    membershipRevision: 1,
    updatedAtMs: 1_800_000_000_000,
  },
  environmentId: "env_rpc",
  capabilities: {
    environmentId: "env_rpc",
    name: "RPC Box",
    kind: "remote",
    version: "1.0.0",
    features: {
      streaming: true,
      transcode: true,
      liveSync: true,
      acquisition: false,
      sonicRadio: false,
      scan: true,
      openSubsonic: false,
    },
  },
};

const PROVIDERS_RESPONSE: ProviderSettingsResponse = {
  providers: [
    {
      id: "ytmusic",
      name: "YouTube Music",
      description: "Streaming discovery provider",
      capabilities: ["streaming"],
      supportedEnvironments: ["remote"],
      health: { state: "ok" },
      environment: [],
    },
  ],
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const makeRpcServerOnSend = (
  rpcTags: Array<string>,
): ((data: string, socket: FakeSocket) => void) => {
  return (data, socket) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    if (parsed._tag === "Ping" || parsed._tag === "Ack") return;
    if (parsed._tag !== "Request") return;
    const requestId = parsed.id;
    const tag = parsed.tag;
    if (typeof tag !== "string") return;
    rpcTags.push(tag);
    if (tag === "sync.subscribe") {
      socket.emit("message", {
        data: JSON.stringify({
          _tag: "Chunk",
          requestId,
          values: [HELLO_FRAME],
        }),
      });
      return;
    }
    if (tag === "library.stats") {
      socket.emit("message", {
        data: JSON.stringify({
          _tag: "Exit",
          requestId,
          exit: {
            _tag: "Success",
            value: makeStatsPayload(),
          },
        }),
      });
      return;
    }
    if (tag === "providers.list") {
      socket.emit("message", {
        data: JSON.stringify({
          _tag: "Exit",
          requestId,
          exit: {
            _tag: "Success",
            value: PROVIDERS_RESPONSE,
          },
        }),
      });
      return;
    }
    if (tag === "playback.getQueue") {
      socket.emit("message", {
        data: JSON.stringify({
          _tag: "Exit",
          requestId,
          exit: {
            _tag: "Success",
            value: HELLO_FRAME.queue,
          },
        }),
      });
      return;
    }
    if (tag === "memories.list") {
      socket.emit("message", {
        data: JSON.stringify({
          _tag: "Exit",
          requestId,
          exit: {
            _tag: "Success",
            value: { memories: [] },
          },
        }),
      });
    }
  };
};

const makeFetch = (options: {
  readonly onTicket: () => GraceHttpResponse;
  readonly onProviders: () => GraceHttpResponse;
}): ((url: string) => Promise<GraceHttpResponse>) => {
  return async (url) => {
    if (url.includes("/api/capabilities")) {
      return makeCapabilitiesResponse("env_rpc", "RPC Box");
    }
    if (url.includes("/api/auth/ws-ticket")) return options.onTicket();
    if (url.includes("/api/sync?")) return makeSyncResponse([]);
    if (url.includes("/api/favorites")) {
      return jsonResponse({ trackIds: [], favoritedAtMs: {} });
    }
    if (url.includes("/api/history/ml-priors")) return jsonResponse({}, 404);
    if (url.includes("/api/ml/federated/model")) return jsonResponse({}, 404);
    if (url.includes("/api/history")) return jsonResponse({ entries: [] });
    if (url.includes("/api/stats")) return makeStatsResponse();
    if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
    if (url.includes("/api/providers")) return options.onProviders();
    if (url.includes("/api/queue")) return jsonResponse({}, 404);
    return jsonResponse({}, 404);
  };
};

describe("GraceClientStore RPC integration", () => {
  it("routes live sync and unary provider calls through the RPC client and reconnects", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const storage = makeStorage();
      const audio = makeFakeAudio();
      const rpcSockets: Array<FakeSocket> = [];
      const legacySockets: Array<FakeSocket> = [];
      const rpcTags: Array<string> = [];
      let ticketCount = 0;
      let providerHttpFetches = 0;
      const fetch = makeFetch({
        onTicket: () => {
          ticketCount += 1;
          return jsonResponse({ ticket: `tkt_rpc_${ticketCount}`, expiresAtMs: 600_000 });
        },
        onProviders: () => {
          providerHttpFetches += 1;
          return jsonResponse(PROVIDERS_RESPONSE);
        },
      });
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        createWebSocket: (url) => {
          const socket = makeFakeSocket(url, makeRpcServerOnSend(rpcTags));
          if (url.includes("/api/rpc")) rpcSockets.push(socket);
          else legacySockets.push(socket);
          return socket;
        },
        fetch,
      });

      store.setConnection({ serverUrl: "https://rpc.c-137.test", token: "tok_rpc" });
      await store.syncAll();
      await vi.advanceTimersByTimeAsync(20);
      await flushMicrotasks();

      expect(rpcSockets).toHaveLength(1);
      expect(legacySockets).toHaveLength(0);
      expect(rpcSockets[0]?.url).toBe("wss://rpc.c-137.test/api/rpc?ticket=tkt_rpc_1");
      expect(store.getSnapshot().syncStatus).toBe("live");
      expect(rpcTags).toContain("sync.subscribe");

      const settingsPromise = store.getProviderSettings();
      await vi.advanceTimersByTimeAsync(20);
      const settings = await settingsPromise;
      expect(settings.providers).toHaveLength(1);
      expect(rpcTags).toContain("providers.list");
      expect(providerHttpFetches).toBe(0);

      rpcSockets[0]?.closeFromServer();
      await vi.advanceTimersByTimeAsync(20);
      expect(store.getSnapshot().syncStatus).toBe("offline");
      await vi.advanceTimersByTimeAsync(1_500);
      await vi.advanceTimersByTimeAsync(20);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(20);
      expect(rpcSockets).toHaveLength(2);
      expect(rpcSockets[1]?.url).toBe("wss://rpc.c-137.test/api/rpc?ticket=tkt_rpc_2");
      expect(store.getSnapshot().syncStatus).toBe("live");
      expect(rpcTags.filter((tag) => tag === "sync.subscribe")).toHaveLength(2);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to legacy /api/ws and typed HTTP calls when /api/rpc is unavailable", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const storage = makeStorage();
      const audio = makeFakeAudio();
      const rpcSockets: Array<FakeSocket> = [];
      const legacySockets: Array<FakeSocket> = [];
      let ticketCount = 0;
      let providerHttpFetches = 0;
      const fetch = makeFetch({
        onTicket: () => {
          ticketCount += 1;
          return jsonResponse({ ticket: `tkt_legacy_${ticketCount}`, expiresAtMs: 600_000 });
        },
        onProviders: () => {
          providerHttpFetches += 1;
          return jsonResponse(PROVIDERS_RESPONSE);
        },
      });
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        createWebSocket: (url) => {
          const socket = makeFakeSocket(url, (_data, activeSocket) => {
            if (url.includes("/api/rpc")) {
              activeSocket.closeFromServer();
            }
          });
          if (url.includes("/api/rpc")) rpcSockets.push(socket);
          else legacySockets.push(socket);
          return socket;
        },
        fetch,
      });

      store.setConnection({ serverUrl: "https://legacy.c-137.test", token: "tok_legacy" });
      await store.syncAll();
      await vi.advanceTimersByTimeAsync(40);
      await flushMicrotasks();

      expect(rpcSockets).toHaveLength(1);
      expect(legacySockets).toHaveLength(1);
      expect(rpcSockets[0]?.url).toContain("/api/rpc?ticket=tkt_legacy_1");
      expect(legacySockets[0]?.url).toContain("/api/ws?ticket=tkt_legacy_2");

      legacySockets[0]?.emit("message", { data: JSON.stringify(HELLO_FRAME) });
      await vi.advanceTimersByTimeAsync(10);
      expect(store.getSnapshot().syncStatus).toBe("live");
      expect(providerHttpFetches).toBe(0);

      const settingsPromise = store.getProviderSettings();
      await vi.advanceTimersByTimeAsync(20);
      const settings = await settingsPromise;
      expect(settings.providers).toHaveLength(1);
      expect(providerHttpFetches).toBe(1);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-probes /api/rpc after a transient pre-Hello failure instead of disabling RPC", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_800_000_000_000);
      const storage = makeStorage();
      const audio = makeFakeAudio();
      const rpcSockets: Array<FakeSocket> = [];
      const legacySockets: Array<FakeSocket> = [];
      const rpcTags: Array<string> = [];
      let ticketCount = 0;
      const fetch = makeFetch({
        onTicket: () => {
          ticketCount += 1;
          return jsonResponse({
            ticket: `tkt_transient_${ticketCount}`,
            expiresAtMs: 600_000,
          });
        },
        onProviders: () => jsonResponse(PROVIDERS_RESPONSE),
      });
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        createWebSocket: (url) => {
          if (url.includes("/api/rpc")) {
            const attempt = rpcSockets.length;
            const socket = makeFakeSocket(url, (data, activeSocket) => {
              if (attempt === 0) {
                activeSocket.closeFromServer();
                return;
              }
              makeRpcServerOnSend(rpcTags)(data, activeSocket);
            });
            rpcSockets.push(socket);
            return socket;
          }
          const socket = makeFakeSocket(url);
          legacySockets.push(socket);
          return socket;
        },
        fetch,
      });

      store.setConnection({ serverUrl: "https://transient.c-137.test", token: "tok_transient" });
      await store.syncAll();
      await vi.advanceTimersByTimeAsync(40);
      await flushMicrotasks();
      expect(rpcSockets).toHaveLength(1);
      expect(legacySockets).toHaveLength(1);

      legacySockets[0]?.closeFromServer();
      await vi.advanceTimersByTimeAsync(1_500);
      await vi.advanceTimersByTimeAsync(20);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(20);
      await flushMicrotasks();

      expect(rpcSockets).toHaveLength(2);
      expect(rpcSockets[1]?.url).toContain("/api/rpc?ticket=tkt_transient_3");
      expect(store.getSnapshot().syncStatus).toBe("live");
      expect(rpcTags).toContain("sync.subscribe");
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry non-idempotent RPC mutations over HTTP after RpcClientError", async () => {
    vi.useFakeTimers();
    try {
      let httpCalls = 0;
      const socket = makeFakeSocket(
        "wss://rpc.c-137.test/api/rpc?ticket=tkt_mut",
        (data, active) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            return;
          }
          if (!isRecord(parsed) || parsed._tag !== "Request") return;
          if (parsed.tag === "memories.create") {
            active.closeFromServer();
          }
        },
      );
      const rpc = createGraceRpcClient({
        url: "wss://rpc.c-137.test/api/rpc?ticket=tkt_mut",
        createWebSocket: () => socket,
      });
      await rpc.connect();
      await vi.advanceTimersByTimeAsync(20);
      expect(rpc.isConnected()).toBe(true);

      const api = new GraceApiClient({
        getConnection: () => ({ serverUrl: "https://rpc.c-137.test", token: "tok_mut" }),
        fetch: async () => {
          httpCalls += 1;
          return jsonResponse({}, 404);
        },
      });
      api.attachRpcClient(rpc);

      const error = await api
        .createMemory({ recognizedTitle: "Song", recognizedArtist: "Artist" })
        .then(
          () => null,
          (cause: unknown) => cause,
        );
      expect(error).not.toBeNull();
      expect(httpCalls).toBe(0);
      rpc.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

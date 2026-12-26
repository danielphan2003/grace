import { describe, expect, it, vi } from "vite-plus/test";
import type { GraceAbortSignal } from "./host.ts";
import { createGraceRpcClient, type GraceWebSocketLike } from "./rpcClient.ts";

type SocketEvent = { readonly data?: unknown };
type SocketListener = (event: SocketEvent) => void;

interface FakeSocket extends GraceWebSocketLike {
  readonly sent: Array<string>;
  readonly emit: (type: "message" | "close" | "error" | "open", event?: SocketEvent) => void;
  readonly closeFromServer: () => void;
}

const makeFakeSocket = (onSend?: (data: string, socket: FakeSocket) => void): FakeSocket => {
  const listeners: Record<string, Set<SocketListener>> = {
    message: new Set(),
    close: new Set(),
    error: new Set(),
    open: new Set(),
  };
  const sent: Array<string> = [];
  let readyState = 1;
  const socket: FakeSocket = {
    get readyState() {
      return readyState;
    },
    sent,
    get addEventListener() {
      return (type: "message" | "close" | "error" | "open", listener: SocketListener) => {
        listeners[type]?.add(listener);
      };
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

describe("GraceRpcClient", () => {
  it("frames sync.subscribe over the websocket and decodes chunk messages", async () => {
    vi.useFakeTimers();
    try {
      const received: Array<{ readonly _tag: string }> = [];
      let socket: FakeSocket | null = null;
      socket = makeFakeSocket((data, activeSocket) => {
        const frame: unknown = JSON.parse(data);
        if (
          typeof frame === "object" &&
          frame !== null &&
          "_tag" in frame &&
          frame._tag === "Request" &&
          "id" in frame &&
          "tag" in frame &&
          frame.tag === "sync.subscribe"
        ) {
          activeSocket.emit("message", {
            data: JSON.stringify({
              _tag: "Chunk",
              requestId: frame.id,
              values: [
                {
                  _tag: "Hello",
                  user: {
                    id: "usr_rpc",
                    username: "danie",
                    displayName: "Daniel",
                    role: "member",
                  },
                  syncCursor: 1,
                  queue: {
                    userId: "usr_rpc",
                    trackIds: [],
                    currentIndex: 0,
                    positionMs: 0,
                    isPlaying: false,
                    revision: 1,
                    membershipRevision: 1,
                    updatedAtMs: 1_800_000_000_000,
                  },
                  environmentId: "env_rpc",
                },
              ],
            }),
          });
        }
      });
      const activeSocket = socket;
      let opened = false;
      let connectedInOnOpen = false;
      let subscribeErrored = false;
      let rpc: ReturnType<typeof createGraceRpcClient> | null = null;
      rpc = createGraceRpcClient({
        url: "wss://grace.test/api/rpc?ticket=tkt_rpc",
        createWebSocket: () => activeSocket,
        onOpen: () => {
          opened = true;
          connectedInOnOpen = rpc?.isConnected() ?? false;
        },
      });

      await rpc.connect();
      rpc.subscribeSync(
        (message) => received.push(message),
        () => {
          subscribeErrored = true;
        },
      );
      await vi.advanceTimersByTimeAsync(20);

      expect(rpc.isConnected()).toBe(true);
      expect(opened).toBe(true);
      expect(connectedInOnOpen).toBe(true);
      expect(activeSocket.sent.length).toBeGreaterThan(0);
      const requestFrame: unknown = JSON.parse(activeSocket.sent[0] ?? "{}");
      expect(requestFrame).toMatchObject({ _tag: "Request", tag: "sync.subscribe" });
      expect(received.some((message) => message._tag === "Hello")).toBe(true);
      expect(subscribeErrored).toBe(false);

      activeSocket.closeFromServer();
      await vi.advanceTimersByTimeAsync(20);
      expect(rpc.isConnected()).toBe(false);
      expect(subscribeErrored).toBe(true);
      rpc.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports disconnects to the caller when the websocket closes", async () => {
    vi.useFakeTimers();
    try {
      const socket = makeFakeSocket();
      let disconnects = 0;
      const rpc = createGraceRpcClient({
        url: "wss://grace.test/api/rpc?ticket=tkt_rpc",
        createWebSocket: () => socket,
        onDisconnect: () => {
          disconnects += 1;
        },
      });
      await rpc.connect();
      await vi.advanceTimersByTimeAsync(20);
      socket.emit("error");
      await vi.advanceTimersByTimeAsync(20);
      expect(disconnects).toBe(1);
      expect(rpc.isConnected()).toBe(false);
      rpc.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("interrupts the RPC request fiber when its AbortSignal fires", async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const abortListeners = new Set<(event?: unknown) => void>();
      const signal: GraceAbortSignal = {
        get aborted() {
          return aborted;
        },
        addEventListener: (_type, listener) => {
          abortListeners.add(listener);
        },
        removeEventListener: (_type, listener) => {
          abortListeners.delete(listener);
        },
      };
      const abort = (): void => {
        if (aborted) return;
        aborted = true;
        for (const listener of abortListeners) listener();
      };
      const socket = makeFakeSocket();
      const rpc = createGraceRpcClient({
        url: "wss://grace.test/api/rpc?ticket=tkt_rpc",
        createWebSocket: () => socket,
      });
      await rpc.connect();
      await vi.advanceTimersByTimeAsync(20);
      const client = rpc.client;
      if (client === null) throw new Error("RPC client is not connected");

      const promise = rpc.run(client["library.stats"](), signal);
      await vi.advanceTimersByTimeAsync(20);
      const frames = socket.sent.map(
        (raw) =>
          JSON.parse(raw) as {
            readonly _tag?: string;
            readonly id?: number;
            readonly requestId?: number;
            readonly tag?: string;
          },
      );
      const request = frames.find(
        (frame) => frame._tag === "Request" && frame.tag === "library.stats",
      );
      expect(request?.id).toBeDefined();

      abort();
      await expect(promise).rejects.toMatchObject({ name: "AbortError" });
      const interruptFrames = socket.sent
        .map((raw) => JSON.parse(raw) as { readonly _tag?: string; readonly requestId?: number })
        .filter((frame) => frame._tag === "Interrupt");
      expect(interruptFrames.some((frame) => frame.requestId === request?.id)).toBe(true);

      const sentBeforePreAborted = socket.sent.length;
      await expect(rpc.run(client["library.stats"](), signal)).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(socket.sent.length).toBe(sentBeforePreAborted);
      rpc.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

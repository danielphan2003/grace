import { GraceWsRpcGroup } from "@grace/contracts/rpc";
import type { WsServerMessage } from "@grace/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import type { GraceAbortSignal } from "./host.ts";
import { utf8Decode } from "./relayCrypto.ts";

const makeGraceRpcProtocolClient = RpcClient.make(GraceWsRpcGroup);
type GraceRpcClientFactory = typeof makeGraceRpcProtocolClient;
export type GraceWsRpcProtocolClient =
  GraceRpcClientFactory extends Effect.Effect<infer Client, unknown, unknown> ? Client : never;

const PING_INTERVAL = Duration.seconds(15);
const PING_TIMEOUT = Duration.seconds(15);

const closeQuietly = (ws: GraceWebSocketLike): void => {
  try {
    ws.close();
  } catch {
    // Ignore close errors.
  }
};

export interface GraceWebSocketLike {
  readonly addEventListener: (
    type: "message" | "close" | "error" | "open",
    listener: (event: { readonly data?: unknown }) => void,
  ) => void;
  readonly close: () => void;
  readonly send?: (data: string | Uint8Array) => void;
  readonly readyState?: number | undefined;
}

export type GraceWebSocketCreateFn = (url: string) => GraceWebSocketLike;

const socketOpenError = (cause: unknown): Socket.SocketError =>
  new Socket.SocketError({
    reason: new Socket.SocketOpenError({ kind: "Unknown", cause }),
  });

const socketReadError = (cause: unknown): Socket.SocketError =>
  new Socket.SocketError({ reason: new Socket.SocketReadError({ cause }) });

const socketWriteError = (cause: unknown): Socket.SocketError =>
  new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) });

const socketCloseError = (code = 1006): Socket.SocketError =>
  new Socket.SocketError({
    reason: new Socket.SocketCloseError({ code }),
  });

interface SocketState {
  readonly ws: GraceWebSocketLike;
  closed: boolean;
}

const makeGraceSocket = (url: string, createWebSocket: GraceWebSocketCreateFn): Socket.Socket => {
  let current: SocketState | null = null;
  const pendingWrites: Array<string> = [];

  const flushPending = (state: SocketState): void => {
    if (state.closed || current !== state) return;
    const send = state.ws.send;
    if (typeof send !== "function") return;
    while (pendingWrites.length > 0) {
      const next = pendingWrites.shift();
      if (next === undefined) break;
      try {
        send.call(state.ws, next);
      } catch {
        state.closed = true;
        break;
      }
    }
  };

  const writer: Socket.Socket["writer"] = Effect.succeed({
    write: (
      chunk: Uint8Array | string | Socket.CloseEvent,
    ): Effect.Effect<void, Socket.SocketError> =>
      Effect.suspend(() => {
        if (Socket.isCloseEvent(chunk)) {
          const state = current;
          if (state !== null) {
            state.closed = true;
            if (current === state) current = null;
            closeQuietly(state.ws);
          }
          return Effect.void;
        }
        const text = typeof chunk === "string" ? chunk : utf8Decode(chunk);
        const state = current;
        if (state === null) {
          pendingWrites.push(text);
          return Effect.void;
        }
        if (state.closed || state.ws.readyState === 3) {
          return Effect.fail(socketWriteError(new Error("WebSocket is closed")));
        }
        const send = state.ws.send;
        if (typeof send !== "function") {
          return Effect.fail(socketWriteError(new Error("WebSocket send is unavailable")));
        }
        if (state.ws.readyState === 0) {
          pendingWrites.push(text);
          return Effect.void;
        }
        return Effect.try({
          try: () => {
            send.call(state.ws, text);
          },
          catch: (cause) => socketWriteError(cause),
        });
      }),
    writeAll: Effect.fn("GraceRpcSocket.writeAll")(function* (
      chunks: ReadonlyArray<Uint8Array | string>,
    ) {
      for (const chunk of chunks) {
        const writeChunk = typeof chunk === "string" ? chunk : utf8Decode(chunk);
        const state = current;
        if (state === null) {
          pendingWrites.push(writeChunk);
          continue;
        }
        if (state.closed || state.ws.readyState === 3) {
          return yield* socketWriteError(new Error("WebSocket is closed"));
        }
        const send = state.ws.send;
        if (typeof send !== "function") {
          return yield* socketWriteError(new Error("WebSocket send is unavailable"));
        }
        if (state.ws.readyState === 0) {
          pendingWrites.push(writeChunk);
          continue;
        }
        yield* Effect.try({
          try: () => {
            send.call(state.ws, writeChunk);
          },
          catch: (cause) => socketWriteError(cause),
        });
      }
    }),
  });

  const reader: Socket.Socket["reader"] = Effect.gen(function* () {
    const ws = yield* Effect.try({
      try: () => createWebSocket(url),
      catch: (cause) => socketOpenError(cause),
    });
    if (typeof ws.send !== "function") {
      closeQuietly(ws);
      return yield* socketOpenError(new Error("WebSocket send is unavailable"));
    }
    const queue = yield* Queue.unbounded<string, Socket.SocketError>();
    const state: SocketState = { ws, closed: false };
    current = state;
    let pullFailed = false;
    const failPull = (error: Socket.SocketError): void => {
      if (pullFailed) return;
      pullFailed = true;
      state.closed = true;
      Queue.failCauseUnsafe(queue, Cause.fail(error));
    };

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (current === state) current = null;
        state.closed = true;
        closeQuietly(ws);
      }),
    );

    ws.addEventListener("message", (event) => {
      if (state.closed) return;
      const data = event.data;
      try {
        if (typeof data === "string") {
          if (data.length > 0) Queue.offerUnsafe(queue, data);
        } else if (data instanceof Uint8Array) {
          Queue.offerUnsafe(queue, utf8Decode(data));
        } else if (data instanceof ArrayBuffer) {
          Queue.offerUnsafe(queue, utf8Decode(new Uint8Array(data)));
        }
      } catch {
        // Ignore undecodable websocket frames.
      }
    });
    ws.addEventListener("close", () => {
      failPull(socketCloseError());
    });
    ws.addEventListener("error", () => {
      failPull(socketReadError(new Error("WebSocket error")));
    });

    yield* Effect.callback<void, Socket.SocketError>((resume) => {
      if (state.closed || pullFailed) {
        return resume(Effect.fail(socketOpenError(new Error("WebSocket is closed"))));
      }
      const readyState = ws.readyState;
      if (readyState === undefined || readyState === 1) return resume(Effect.void);
      if (readyState === 2 || readyState === 3) {
        return resume(Effect.fail(socketOpenError(new Error("WebSocket is closed"))));
      }
      let settled = false;
      const finish = (effect: Effect.Effect<void, Socket.SocketError>) => {
        if (settled) return;
        settled = true;
        resume(effect);
      };
      ws.addEventListener("open", () => {
        flushPending(state);
        finish(Effect.void);
      });
      ws.addEventListener("error", () =>
        finish(Effect.fail(socketOpenError(new Error("WebSocket open failed")))),
      );
      ws.addEventListener("close", () =>
        finish(Effect.fail(socketOpenError(new Error("WebSocket closed before open")))),
      );
      return Effect.sync(() => {
        settled = true;
      });
    });

    flushPending(state);

    return {
      upgrade: Socket.SocketUpgradeError.unsupported,
      pull: Effect.map(Queue.take(queue), (frame) => [frame] as const),
    };
  });

  return Socket.make({ reader, writer });
};

export interface GraceRpcClientOptions {
  readonly url: string;
  readonly createWebSocket: GraceWebSocketCreateFn;
  readonly onOpen?: () => void;
  readonly onDisconnect?: () => void;
  readonly pingInterval?: Duration.Input;
  readonly pingTimeout?: Duration.Input;
}

const createAbortError = (): Error => {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
};

export class GraceRpcClient {
  private readonly options: GraceRpcClientOptions;
  private scope: Scope.Closeable | null = null;
  private protocolClient: GraceWsRpcProtocolClient | null = null;
  private syncFiber: Fiber.Fiber<void, unknown> | null = null;
  private connected = false;
  private closed = false;
  private openPending = false;

  constructor(options: GraceRpcClientOptions) {
    this.options = options;
  }

  get client(): GraceWsRpcProtocolClient | null {
    return this.protocolClient;
  }

  isConnected(): boolean {
    return this.connected && !this.closed && this.protocolClient !== null;
  }

  hasClient(): boolean {
    return this.protocolClient !== null && !this.closed;
  }

  async connect(): Promise<void> {
    if (this.closed || this.protocolClient !== null) return;
    const scope = await Effect.runPromise(Scope.make());
    this.scope = scope;
    const socket = makeGraceSocket(this.options.url, this.options.createWebSocket);
    const hooks = {
      onConnect: Effect.sync(() => {
        if (this.closed) return;
        this.connected = true;
        if (this.protocolClient === null) {
          this.openPending = true;
          return;
        }
        this.options.onOpen?.();
      }),
      onDisconnect: Effect.sync(() => {
        this.connected = false;
        if (this.closed) return;
        this.options.onDisconnect?.();
      }),
    };
    const opts = this.options;
    const program = Effect.gen(function* () {
      const protocol = yield* RpcClient.makeProtocolSocket({
        pingInterval: opts.pingInterval ?? PING_INTERVAL,
        pingTimeout: opts.pingTimeout ?? PING_TIMEOUT,
        retryTransientErrors: false,
        retryPolicy: Schedule.recurs(0),
      }).pipe(
        Effect.provideService(Socket.Socket, socket),
        Effect.provideService(RpcSerialization.RpcSerialization, RpcSerialization.json),
        Effect.provideService(RpcClient.ConnectionHooks, hooks),
      );
      return yield* makeGraceRpcProtocolClient.pipe(
        Effect.provideService(RpcClient.Protocol, protocol),
      );
    }).pipe(Effect.withSpan("GraceRpcClient.connect"));
    let client: GraceWsRpcProtocolClient;
    try {
      client = await Effect.runPromise(program.pipe(Effect.provideService(Scope.Scope, scope)));
    } catch (error) {
      this.openPending = false;
      this.connected = false;
      this.scope = null;
      this.protocolClient = null;
      void Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => {});
      throw error;
    }
    if (this.closed) {
      this.openPending = false;
      void Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => {});
      return;
    }
    this.protocolClient = client;
    const notifyOpen = this.openPending && this.connected;
    this.openPending = false;
    if (notifyOpen) {
      this.options.onOpen?.();
    }
  }

  run<A, E>(effect: Effect.Effect<A, E, never>, signal?: GraceAbortSignal): Promise<A> {
    if (signal?.aborted) return Promise.reject(createAbortError());
    if (signal === undefined) return Effect.runPromise(effect);
    return new Promise<A>((resolve, reject) => {
      let settled = false;
      let fiber: Fiber.Fiber<A, E> | null = null;
      const cleanup = (): void => {
        signal.removeEventListener?.("abort", onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        const interrupted =
          fiber === null
            ? Promise.resolve()
            : Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
        void interrupted.then(() => reject(createAbortError()));
      };
      signal.addEventListener?.("abort", onAbort);
      if (signal.aborted) {
        onAbort();
        return;
      }
      fiber = Effect.runFork(effect);
      if (settled) {
        void Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
        return;
      }
      Effect.runPromise(Fiber.join(fiber)).then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(signal.aborted ? createAbortError() : error);
        },
      );
    });
  }

  subscribeSync(
    onMessage: (message: WsServerMessage) => void,
    onError: (error: unknown) => void,
  ): void {
    const client = this.protocolClient;
    if (client === null || this.closed) {
      onError(new Error("RPC client is not connected"));
      return;
    }
    const stream = client["sync.subscribe"]();
    const consume = Stream.runForEach(stream, (message) =>
      Effect.sync(() => {
        if (!this.closed) onMessage(message);
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          if (!this.closed) onError(Cause.squash(cause));
        }),
      ),
    );
    this.syncFiber = Effect.runFork(consume);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    this.openPending = false;
    const fiber = this.syncFiber;
    this.syncFiber = null;
    if (fiber !== null) {
      void Effect.runPromise(Fiber.interrupt(fiber)).catch(() => {});
    }
    const scope = this.scope;
    this.scope = null;
    this.protocolClient = null;
    if (scope !== null) {
      void Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => {});
    }
  }
}

export const createGraceRpcClient = (options: GraceRpcClientOptions): GraceRpcClient =>
  new GraceRpcClient(options);

export const isRpcClientError = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  return "_tag" in error && error._tag === "RpcClientError";
};

const GRACE_RPC_ERROR_STATUS: Readonly<Record<string, number>> = {
  GraceRpcBadRequestError: 400,
  GraceRpcUnauthorizedError: 401,
  GraceRpcForbiddenError: 403,
  GraceRpcNotFoundError: 404,
  GraceRpcConflictError: 409,
  GraceRpcServiceUnavailableError: 503,
  GraceRpcInternalError: 500,
};

export interface GraceRpcTypedError {
  readonly _tag: keyof typeof GRACE_RPC_ERROR_STATUS;
  readonly error: string;
}

export const isGraceRpcTypedError = (error: unknown): error is GraceRpcTypedError => {
  if (typeof error !== "object" || error === null) return false;
  if (!("_tag" in error) || typeof error._tag !== "string") return false;
  return error._tag in GRACE_RPC_ERROR_STATUS;
};

export const graceRpcErrorStatus = (error: GraceRpcTypedError): number =>
  GRACE_RPC_ERROR_STATUS[error._tag] ?? 500;

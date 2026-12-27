// @effect-diagnostics nodeBuiltinImport:off globalTimers:off preferSchemaOverJson:off effectFnOpportunity:off -- RelayServer implements zero-plaintext relay routing with constant-time auth and bounded per-request idle timers.
import * as NodeCrypto from "node:crypto";

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  base64ToBytes,
  bytesToBase64Url,
  encodeLengthPrefixedFrame,
} from "../../../../packages/client-runtime/src/relayCrypto.ts";
import {
  RELAY_HEADER_CLIENT_AUTH,
  RELAY_HEADER_NODE_AUTH,
} from "../../../../packages/client-runtime/src/relayTransport.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as HttpConditional from "../http/HttpConditional.ts";
import {
  BIN_OP_HTTP_FRAME,
  BIN_OP_HTTP_REQ,
  decodeRelayBinaryFrame,
  encodeRelayBinaryFrame,
  RELAY_FEATURE_HTTP_ACK,
  RELAY_FEATURE_HTTP_ACK_SEQ,
  RELAY_FEATURE_LARGE_FRAMES,
} from "./RelayFraming.ts";

const MAX_NODES = 64;
const MAX_INFLIGHT_HTTP_PER_NODE = 32;
const MAX_CLIENT_WS_PER_NODE = 32;
const MAX_TUNNEL_REQUEST_BYTES = 16 * 1024 * 1024;
// Bound each slow tunnel to 64 frames and 8 MB of queued payload bytes while
// absorbing bursts from legacy nodes that do not implement http_ack flow control.
const HTTP_TUNNEL_QUEUE_CAPACITY = 64;
const HTTP_TUNNEL_QUEUE_BYTE_LIMIT = 8 * 1024 * 1024;
// 512 KB plaintext chunks plus AEAD nonce/tag and binary frame headers stay far below 1 MB.
const MAX_TUNNEL_FRAME_BYTES = 1024 * 1024;
const MAX_RELAY_CONTROL_MESSAGE_BYTES = 2 * 1024 * 1024;
const HTTP_ACK_BATCH_FRAMES = 4;
const TUNNEL_DRAIN_CHECK_INTERVAL_MS = 5_000;
const TUNNEL_DRAIN_TIMEOUT_MS = 30_000;
const NODE_OUTBOUND_QUEUE_CAPACITY = 256;
const CLIENT_OUTBOUND_QUEUE_CAPACITY = 256;
const REQUEST_IDLE_TIMEOUT_MS = 60_000;
const MAX_NODE_ID_LENGTH = 128;

const textDecoder = new TextDecoder("utf-8");

const RelayTunnelFailureCode = Schema.Literals([
  "forbidden",
  "relay_disabled",
  "relay_capacity_exceeded",
  "node_offline",
  "node_replaced",
  "too_many_requests",
  "too_many_streams",
  "tunnel_backpressure",
  "invalid_node_frame",
  "oversized_node_frame",
  "empty_node_response",
  "node_error",
  "relay_request_timeout",
]);
type RelayTunnelFailureCode = typeof RelayTunnelFailureCode.Type;

export class RelayTunnelError extends Schema.TaggedError<RelayTunnelError>()("RelayTunnelError", {
  code: RelayTunnelFailureCode,
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const relayTunnelErrorStatus = (code: RelayTunnelFailureCode): number => {
  switch (code) {
    case "forbidden":
      return 403;
    case "relay_disabled":
      return 404;
    case "too_many_requests":
    case "too_many_streams":
    case "tunnel_backpressure":
      return 429;
    case "invalid_node_frame":
    case "oversized_node_frame":
    case "empty_node_response":
    case "node_error":
      return 502;
    case "relay_capacity_exceeded":
    case "node_offline":
    case "node_replaced":
      return 503;
    case "relay_request_timeout":
      return 504;
  }
};

const relayTunnelErrorResponse = (err: RelayTunnelError) =>
  json({ error: err.reason }, relayTunnelErrorStatus(err.code));

class PayloadTooLargeError extends Schema.TaggedError<PayloadTooLargeError>()(
  "PayloadTooLargeError",
  {},
) {
  override get message(): string {
    return "Relay tunnel request exceeds 16 MB limit.";
  }
}

const isValidAuthProof = (value: string | undefined): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/iu.test(value);

const isValidNodeId = (value: string | undefined): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= MAX_NODE_ID_LENGTH &&
  !value.includes("/") &&
  !value.includes("\0");

const timingSafeEqualHex = (left: string, right: string): boolean => {
  const a = Buffer.from(left.toLowerCase(), "utf8");
  const b = Buffer.from(right.toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return NodeCrypto.timingSafeEqual(a, b);
};

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status });

const TUNNEL_END = Symbol("RelayTunnelEnd");
type TunnelQueueItem = Uint8Array | typeof TUNNEL_END;

interface InflightHttpEntry {
  readonly reqId: string;
  readonly firstFrameDeferred: Deferred.Deferred<Uint8Array<ArrayBuffer>, RelayTunnelError>;
  readonly queue: Queue.Queue<TunnelQueueItem, RelayTunnelError>;
  started: boolean;
  settled: boolean;
  failed: boolean;
  closed: boolean;
  endPending: boolean;
  queuedBytes: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  watchdog: Fiber.Fiber<void> | undefined;
  readonly resetIdleTimer: () => void;
  readonly noteQueued: () => void;
  readonly noteConsumed: () => void;
  readonly fail: (code: RelayTunnelFailureCode, reason?: string, notifyNode?: boolean) => void;
  readonly cleanup: () => void;
}

interface ClientStreamEntry {
  readonly streamId: string;
  readonly send: (frame: string) => void;
  readonly close: () => void;
}

interface RegisteredNode {
  readonly nodeId: string;
  readonly nodeAuthProof: string;
  readonly clientAuthProof: string;
  readonly connectedAtMs: number;
  readonly sendToNode: (payload: string | Uint8Array) => boolean;
  readonly closeNode: (code: number, reason: string) => void;
  readonly inflightHttp: Map<string, InflightHttpEntry>;
  readonly clientStreams: Map<string, ClientStreamEntry>;
  readonly cleanupChildren: (code: RelayTunnelFailureCode, reason?: string) => void;
}

export class RelayHub extends Context.Service<
  RelayHub,
  {
    readonly getNodeStatus: (
      nodeId: string,
      clientAuthProof: string,
    ) => Effect.Effect<
      { readonly online: boolean; readonly connectedAtMs?: number },
      RelayTunnelError
    >;
    readonly verifyNodeAccess: (
      nodeId: string,
      nodeAuthProof: string,
    ) => Effect.Effect<void, RelayTunnelError>;
    readonly registerNode: (input: {
      readonly nodeId: string;
      readonly nodeAuthProof: string;
      readonly clientAuthProof: string;
      readonly sendToNode: (payload: string | Uint8Array) => boolean;
      readonly closeNode: (code: number, reason: string) => void;
    }) => Effect.Effect<RegisteredNode, RelayTunnelError>;
    readonly unregisterNode: (nodeId: string, entry: RegisteredNode) => void;
    readonly handleNodeMessage: (entry: RegisteredNode, raw: string | Uint8Array) => void;
    readonly openTunnelRequest: (input: {
      readonly nodeId: string;
      readonly clientAuthProof: string;
      readonly bodyBytes: Uint8Array;
    }) => Effect.Effect<
      {
        readonly firstFrame: Uint8Array<ArrayBuffer>;
        readonly rest: Stream.Stream<Uint8Array, RelayTunnelError>;
      },
      RelayTunnelError
    >;
    readonly verifyClientAccess: (
      nodeId: string,
      clientAuthProof: string,
    ) => Effect.Effect<void, RelayTunnelError>;
    readonly openClientStream: (input: {
      readonly nodeId: string;
      readonly clientAuthProof: string;
      readonly send: (frame: string) => void;
      readonly close: () => void;
    }) => Effect.Effect<
      { readonly node: RegisteredNode; readonly streamId: string },
      RelayTunnelError
    >;
    readonly relayClientFrame: (node: RegisteredNode, streamId: string, frame: string) => void;
    readonly closeClientStream: (node: RegisteredNode, streamId: string) => void;
  }
>()("@grace/server/relay/RelayServer/RelayHub") {}

const makeHub = Effect.sync(() => {
  const nodes = new Map<string, RegisteredNode>();

  const getNodeStatus = Effect.fn("RelayHub.getNodeStatus")(function* (
    nodeId: string,
    clientAuthProof: string,
  ) {
    if (!isValidAuthProof(clientAuthProof)) {
      return yield* new RelayTunnelError({ code: "forbidden", reason: "forbidden" });
    }
    const existing = nodes.get(nodeId);
    if (existing === undefined) {
      return { online: false };
    }
    if (!timingSafeEqualHex(clientAuthProof, existing.clientAuthProof)) {
      return yield* new RelayTunnelError({ code: "forbidden", reason: "forbidden" });
    }
    return { online: true, connectedAtMs: existing.connectedAtMs };
  });

  const verifyNodeAccess = Effect.fn("RelayHub.verifyNodeAccess")(function* (
    nodeId: string,
    nodeAuthProof: string,
  ) {
    const existing = nodes.get(nodeId);
    if (existing !== undefined) {
      if (!timingSafeEqualHex(nodeAuthProof, existing.nodeAuthProof)) {
        return yield* new RelayTunnelError({ code: "forbidden", reason: "forbidden" });
      }
      return;
    }
    if (nodes.size >= MAX_NODES) {
      return yield* new RelayTunnelError({
        code: "relay_capacity_exceeded",
        reason: "relay_capacity_exceeded",
      });
    }
  });

  const registerNode = Effect.fn("RelayHub.registerNode")(function* (input: {
    readonly nodeId: string;
    readonly nodeAuthProof: string;
    readonly clientAuthProof: string;
    readonly sendToNode: (payload: string | Uint8Array) => boolean;
    readonly closeNode: (code: number, reason: string) => void;
  }) {
    const existing = nodes.get(input.nodeId);
    if (existing !== undefined) {
      if (!timingSafeEqualHex(input.nodeAuthProof, existing.nodeAuthProof)) {
        return yield* new RelayTunnelError({ code: "forbidden", reason: "forbidden" });
      }
      nodes.delete(input.nodeId);
      existing.cleanupChildren("node_replaced");
      existing.closeNode(1000, "replaced");
    } else if (nodes.size >= MAX_NODES) {
      return yield* new RelayTunnelError({
        code: "relay_capacity_exceeded",
        reason: "relay_capacity_exceeded",
      });
    }

    const connectedAtMs = yield* Clock.currentTimeMillis;
    const inflightHttp = new Map<string, InflightHttpEntry>();
    const clientStreams = new Map<string, ClientStreamEntry>();

    const entry: RegisteredNode = {
      nodeId: input.nodeId,
      nodeAuthProof: input.nodeAuthProof.toLowerCase(),
      clientAuthProof: input.clientAuthProof.toLowerCase(),
      connectedAtMs,
      sendToNode: input.sendToNode,
      closeNode: input.closeNode,
      inflightHttp,
      clientStreams,
      cleanupChildren: (code: RelayTunnelFailureCode, reason = code) => {
        for (const req of Array.from(inflightHttp.values())) {
          req.fail(code, reason, false);
        }
        inflightHttp.clear();
        for (const stream of Array.from(clientStreams.values())) {
          stream.close();
        }
        clientStreams.clear();
      },
    };

    nodes.set(input.nodeId, entry);
    return entry;
  });

  const unregisterNode = (nodeId: string, entry: RegisteredNode): void => {
    if (nodes.get(nodeId) === entry) {
      nodes.delete(nodeId);
    }
    entry.cleanupChildren("node_offline");
  };

  const notifyNodeCancel = (node: RegisteredNode, reqId: string): void => {
    if (nodes.get(node.nodeId) === node) {
      node.sendToNode(JSON.stringify({ type: "http_cancel", reqId }));
    }
  };

  const notifyNodeAck = (
    node: RegisteredNode,
    reqId: string,
    frames: number,
    seq: number,
  ): void => {
    if (nodes.get(node.nodeId) === node) {
      node.sendToNode(JSON.stringify({ type: "http_ack", reqId, frames, seq }));
    }
  };

  const deliverHttpFrame = (entry: RegisteredNode, reqId: string, frameBytes: Uint8Array): void => {
    const req = entry.inflightHttp.get(reqId);
    if (req === undefined || req.settled) return;
    if (frameBytes.byteLength > MAX_TUNNEL_FRAME_BYTES) {
      req.fail("oversized_node_frame");
      return;
    }
    req.resetIdleTimer();
    const framed = encodeLengthPrefixedFrame(frameBytes);
    if (!req.started) {
      req.started = true;
      req.noteQueued();
      Deferred.doneUnsafe(req.firstFrameDeferred, Effect.succeed(framed));
    } else if (
      req.queuedBytes + framed.byteLength > HTTP_TUNNEL_QUEUE_BYTE_LIMIT ||
      !Queue.offerUnsafe(req.queue, framed)
    ) {
      req.fail("tunnel_backpressure");
    } else {
      req.queuedBytes += framed.byteLength;
      req.noteQueued();
    }
  };

  const handleNodeMessage = (entry: RegisteredNode, raw: string | Uint8Array): void => {
    if (raw instanceof Uint8Array) {
      const frame = decodeRelayBinaryFrame(raw, BIN_OP_HTTP_FRAME);
      if (frame !== undefined) {
        deliverHttpFrame(entry, frame.reqId, frame.payload);
        return;
      }
      if (
        raw.byteLength > MAX_RELAY_CONTROL_MESSAGE_BYTES ||
        (raw.byteLength > 0 && raw[0] === BIN_OP_HTTP_FRAME)
      ) {
        return;
      }
    }
    if (typeof raw === "string" && raw.length > MAX_RELAY_CONTROL_MESSAGE_BYTES) {
      return;
    }
    const text = typeof raw === "string" ? raw : textDecoder.decode(raw);
    let msg: unknown;
    try {
      msg = JSON.parse(text) as unknown;
    } catch {
      return;
    }
    if (!Predicate.isObject(msg) || typeof msg.type !== "string") return;

    switch (msg.type) {
      case "ping": {
        entry.sendToNode(JSON.stringify({ type: "pong" }));
        return;
      }
      case "http_frame": {
        if (typeof msg.reqId !== "string" || typeof msg.frameBase64 !== "string") return;
        const req = entry.inflightHttp.get(msg.reqId);
        if (req === undefined || req.settled) return;
        if (msg.frameBase64.length > Math.ceil(MAX_TUNNEL_FRAME_BYTES / 3) * 4) {
          req.fail("oversized_node_frame");
          return;
        }
        let frameBytes: Uint8Array<ArrayBuffer>;
        try {
          frameBytes = base64ToBytes(msg.frameBase64);
        } catch {
          req.fail("invalid_node_frame");
          return;
        }
        deliverHttpFrame(entry, msg.reqId, frameBytes);
        return;
      }
      case "http_end": {
        if (typeof msg.reqId !== "string") return;
        const req = entry.inflightHttp.get(msg.reqId);
        if (req === undefined || req.settled) return;
        if (!req.started) {
          req.fail("empty_node_response", "empty_node_response", false);
          return;
        }
        req.settled = true;
        if (req.idleTimer !== undefined) {
          clearTimeout(req.idleTimer);
          req.idleTimer = undefined;
        }
        entry.inflightHttp.delete(msg.reqId);
        if (!Queue.offerUnsafe(req.queue, TUNNEL_END)) {
          req.endPending = true;
        }
        return;
      }
      case "http_err": {
        if (typeof msg.reqId !== "string") return;
        const req = entry.inflightHttp.get(msg.reqId);
        if (req === undefined || req.settled) return;
        const reason =
          typeof msg.message === "string" && msg.message.length > 0 ? msg.message : "node_error";
        req.fail("node_error", reason, false);
        return;
      }
      case "ws_n2c": {
        if (typeof msg.streamId !== "string" || typeof msg.frame !== "string") return;
        const stream = entry.clientStreams.get(msg.streamId);
        if (stream === undefined) return;
        stream.send(msg.frame);
        return;
      }
      case "ws_close": {
        if (typeof msg.streamId !== "string") return;
        const stream = entry.clientStreams.get(msg.streamId);
        if (stream === undefined) return;
        entry.clientStreams.delete(msg.streamId);
        stream.close();
        return;
      }
      default:
        return;
    }
  };

  const openTunnelRequest = Effect.fn("RelayHub.openTunnelRequest")(function* (input: {
    readonly nodeId: string;
    readonly clientAuthProof: string;
    readonly bodyBytes: Uint8Array;
  }) {
    const node = nodes.get(input.nodeId);
    if (node === undefined) {
      return yield* new RelayTunnelError({ code: "node_offline", reason: "node_offline" });
    }
    if (
      !isValidAuthProof(input.clientAuthProof) ||
      !timingSafeEqualHex(input.clientAuthProof, node.clientAuthProof)
    ) {
      return yield* new RelayTunnelError({ code: "forbidden", reason: "forbidden" });
    }
    if (node.inflightHttp.size >= MAX_INFLIGHT_HTTP_PER_NODE) {
      return yield* new RelayTunnelError({
        code: "too_many_requests",
        reason: "too_many_requests",
      });
    }

    const reqId = NodeCrypto.randomBytes(12).toString("hex");
    const firstFrameDeferred = yield* Deferred.make<Uint8Array<ArrayBuffer>, RelayTunnelError>();
    const queue = yield* Queue.bounded<TunnelQueueItem, RelayTunnelError>(
      HTTP_TUNNEL_QUEUE_CAPACITY,
    );
    let queuedVersion = 0;
    let consumedVersion = 0;

    const entry: InflightHttpEntry = {
      reqId,
      firstFrameDeferred,
      queue,
      started: false,
      settled: false,
      failed: false,
      closed: false,
      endPending: false,
      queuedBytes: 0,
      idleTimer: undefined,
      watchdog: undefined,
      resetIdleTimer: () => {
        if (entry.idleTimer !== undefined) {
          clearTimeout(entry.idleTimer);
        }
        entry.idleTimer = setTimeout(() => {
          entry.fail("relay_request_timeout");
        }, REQUEST_IDLE_TIMEOUT_MS);
      },
      noteQueued: () => {
        queuedVersion += 1;
      },
      noteConsumed: () => {
        consumedVersion += 1;
      },
      fail: (code: RelayTunnelFailureCode, reason = code, notifyNode = true) => {
        if (entry.failed || entry.closed) return;
        entry.failed = true;
        entry.settled = true;
        if (entry.idleTimer !== undefined) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = undefined;
        }
        const watchdog = entry.watchdog;
        entry.watchdog = undefined;
        watchdog?.interruptUnsafe();
        node.inflightHttp.delete(reqId);
        const err = new RelayTunnelError({ code, reason });
        if (!entry.started) {
          Deferred.doneUnsafe(firstFrameDeferred, Effect.fail(err));
        }
        Queue.failCauseUnsafe(queue, Cause.fail(err));
        Queue.shutdownUnsafe(queue);
        if (notifyNode) {
          notifyNodeCancel(node, reqId);
        }
      },
      cleanup: () => {
        if (entry.closed) return;
        entry.closed = true;
        if (entry.idleTimer !== undefined) {
          clearTimeout(entry.idleTimer);
          entry.idleTimer = undefined;
        }
        const watchdog = entry.watchdog;
        entry.watchdog = undefined;
        watchdog?.interruptUnsafe();
        node.inflightHttp.delete(reqId);
        if (!entry.settled) {
          entry.settled = true;
          Queue.shutdownUnsafe(queue);
          notifyNodeCancel(node, reqId);
        }
      },
    };

    node.inflightHttp.set(reqId, entry);
    entry.resetIdleTimer();
    entry.watchdog = yield* Effect.forkDetach(
      Effect.gen(function* () {
        let lastQueued = queuedVersion;
        let lastConsumed = consumedVersion;
        let stalledChecks = 0;
        const maxStalledChecks = Math.ceil(
          TUNNEL_DRAIN_TIMEOUT_MS / TUNNEL_DRAIN_CHECK_INTERVAL_MS,
        );
        while (!entry.closed && !entry.failed) {
          yield* Effect.sleep(Duration.millis(TUNNEL_DRAIN_CHECK_INTERVAL_MS));
          if (entry.closed || entry.failed) return;
          if (Queue.sizeUnsafe(queue) === 0) {
            lastQueued = queuedVersion;
            lastConsumed = consumedVersion;
            stalledChecks = 0;
            continue;
          }
          if (queuedVersion !== lastQueued || consumedVersion !== lastConsumed) {
            lastQueued = queuedVersion;
            lastConsumed = consumedVersion;
            stalledChecks = 0;
            continue;
          }
          stalledChecks += 1;
          if (stalledChecks >= maxStalledChecks) {
            entry.watchdog = undefined;
            entry.fail("tunnel_backpressure");
            return;
          }
        }
      }),
    );

    const sent = node.sendToNode(encodeRelayBinaryFrame(BIN_OP_HTTP_REQ, reqId, input.bodyBytes));
    if (!sent) {
      entry.cleanup();
      return yield* new RelayTunnelError({ code: "node_offline", reason: "node_offline" });
    }

    const firstFrame = yield* Deferred.await(firstFrameDeferred).pipe(
      Effect.onInterrupt(() => Effect.sync(() => entry.cleanup())),
    );
    let unackedConsumed = 0;
    let consumedFrames = 0;
    const rest = Stream.fromQueue(queue).pipe(
      Stream.takeWhile((item): item is Uint8Array => item !== TUNNEL_END),
      Stream.tap((item) =>
        Effect.sync(() => {
          entry.queuedBytes = Math.max(0, entry.queuedBytes - item.byteLength);
          consumedFrames += 1;
          entry.noteConsumed();
          if (!entry.settled) {
            unackedConsumed += 1;
            if (unackedConsumed >= HTTP_ACK_BATCH_FRAMES) {
              notifyNodeAck(node, reqId, unackedConsumed, consumedFrames);
              unackedConsumed = 0;
            }
          }
          if (entry.endPending && Queue.offerUnsafe(queue, TUNNEL_END)) {
            entry.endPending = false;
          }
        }),
      ),
      Stream.ensuring(Effect.sync(() => entry.cleanup())),
    );
    return { firstFrame, rest };
  });

  const verifyClientAccess = Effect.fn("RelayHub.verifyClientAccess")(function* (
    nodeId: string,
    clientAuthProof: string,
  ) {
    const node = nodes.get(nodeId);
    if (node === undefined) {
      return yield* new RelayTunnelError({ code: "node_offline", reason: "node_offline" });
    }
    if (
      !isValidAuthProof(clientAuthProof) ||
      !timingSafeEqualHex(clientAuthProof, node.clientAuthProof)
    ) {
      return yield* new RelayTunnelError({ code: "forbidden", reason: "forbidden" });
    }
    if (node.clientStreams.size >= MAX_CLIENT_WS_PER_NODE) {
      return yield* new RelayTunnelError({
        code: "too_many_streams",
        reason: "too_many_streams",
      });
    }
  });

  const openClientStream = Effect.fn("RelayHub.openClientStream")(function* (input: {
    readonly nodeId: string;
    readonly clientAuthProof: string;
    readonly send: (frame: string) => void;
    readonly close: () => void;
  }) {
    const node = nodes.get(input.nodeId);
    if (node === undefined) {
      return yield* new RelayTunnelError({ code: "node_offline", reason: "node_offline" });
    }
    if (
      !isValidAuthProof(input.clientAuthProof) ||
      !timingSafeEqualHex(input.clientAuthProof, node.clientAuthProof)
    ) {
      return yield* new RelayTunnelError({ code: "forbidden", reason: "forbidden" });
    }
    if (node.clientStreams.size >= MAX_CLIENT_WS_PER_NODE) {
      return yield* new RelayTunnelError({
        code: "too_many_streams",
        reason: "too_many_streams",
      });
    }
    const streamId = NodeCrypto.randomBytes(12).toString("hex");
    node.clientStreams.set(streamId, {
      streamId,
      send: input.send,
      close: input.close,
    });
    const sent = node.sendToNode(JSON.stringify({ type: "ws_open", streamId }));
    if (!sent) {
      node.clientStreams.delete(streamId);
      return yield* new RelayTunnelError({ code: "node_offline", reason: "node_offline" });
    }
    return { node, streamId };
  });

  const relayClientFrame = (node: RegisteredNode, streamId: string, frame: string): void => {
    if (nodes.get(node.nodeId) !== node) return;
    node.sendToNode(JSON.stringify({ type: "ws_c2n", streamId, frame }));
  };

  const closeClientStream = (node: RegisteredNode, streamId: string): void => {
    const existed = node.clientStreams.delete(streamId);
    if (existed && nodes.get(node.nodeId) === node) {
      node.sendToNode(JSON.stringify({ type: "ws_close", streamId }));
    }
  };

  return RelayHub.of({
    getNodeStatus,
    verifyNodeAccess,
    registerNode,
    unregisterNode,
    handleNodeMessage,
    openTunnelRequest,
    verifyClientAccess,
    openClientStream,
    relayClientFrame,
    closeClientStream,
  });
});

export const layer = Layer.effect(RelayHub, makeHub);

const isPayloadTooLargeError = Schema.is(PayloadTooLargeError);

const readBoundedBody = Effect.fn("RelayServer.readBoundedBody")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const contentLengthRaw = HttpConditional.readHeaderValue(request.headers, "content-length");
  if (contentLengthRaw !== undefined) {
    const contentLength = Number.parseInt(contentLengthRaw, 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_TUNNEL_REQUEST_BYTES) {
      return yield* new PayloadTooLargeError();
    }
  }
  const collected = yield* request.stream.pipe(
    Stream.runFold(
      () => ({ chunks: [] as Array<Uint8Array>, total: 0 }),
      (acc, chunk) => {
        const nextTotal = acc.total + chunk.byteLength;
        if (nextTotal > MAX_TUNNEL_REQUEST_BYTES) {
          throw new PayloadTooLargeError();
        }
        acc.chunks.push(chunk);
        acc.total = nextTotal;
        return acc;
      },
    ),
    Effect.catchDefect((defect) =>
      isPayloadTooLargeError(defect) ? Effect.fail(defect) : Effect.die(defect),
    ),
  );
  const out = new Uint8Array(collected.total);
  let offset = 0;
  for (const chunk of collected.chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
});

const relayRoutes = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const hub = yield* RelayHub;

  const ensureEnabled = Effect.fnUntraced(function* () {
    if (config.relayEnabled !== true) {
      return yield* new RelayTunnelError({ code: "relay_disabled", reason: "relay_disabled" });
    }
  });

  const statusHandler = Effect.gen(function* () {
    yield* ensureEnabled();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const nodeId = params.nodeId;
    if (!isValidNodeId(nodeId)) {
      return json({ error: "invalid_node_id" }, 400);
    }
    const clientAuth =
      HttpConditional.readHeaderValue(request.headers, RELAY_HEADER_CLIENT_AUTH) ?? "";
    const status = yield* hub.getNodeStatus(nodeId, clientAuth);
    return json(status, 200);
  }).pipe(
    Effect.catchTags({
      RelayTunnelError: (err) => Effect.succeed(relayTunnelErrorResponse(err)),
    }),
  );

  const nodeWsHandler = Effect.gen(function* () {
    yield* ensureEnabled();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const nodeId = params.nodeId;
    if (!isValidNodeId(nodeId)) {
      return json({ error: "invalid_node_id" }, 400);
    }

    const url = new URL(request.url, "http://grace.local");
    const headerNodeAuth = HttpConditional.readHeaderValue(request.headers, RELAY_HEADER_NODE_AUTH);
    const queryNodeAuth = url.searchParams.get("nodeAuth")?.trim() || undefined;
    const headerClientAuth = HttpConditional.readHeaderValue(
      request.headers,
      RELAY_HEADER_CLIENT_AUTH,
    );
    const queryClientAuth = url.searchParams.get("clientAuth")?.trim() || undefined;

    if (
      headerNodeAuth !== undefined &&
      queryNodeAuth !== undefined &&
      !timingSafeEqualHex(headerNodeAuth, queryNodeAuth)
    ) {
      return json({ error: "forbidden" }, 403);
    }
    if (
      headerClientAuth !== undefined &&
      queryClientAuth !== undefined &&
      !timingSafeEqualHex(headerClientAuth, queryClientAuth)
    ) {
      return json({ error: "forbidden" }, 403);
    }

    const nodeAuthProof = headerNodeAuth ?? queryNodeAuth;
    const clientAuthProof = headerClientAuth ?? queryClientAuth;
    if (!isValidAuthProof(nodeAuthProof) || !isValidAuthProof(clientAuthProof)) {
      return json({ error: "forbidden" }, 403);
    }

    yield* hub.verifyNodeAccess(nodeId, nodeAuthProof);
    const socket = yield* request.upgrade;
    const outboundQueue = yield* Queue.bounded<string | Uint8Array | Socket.CloseEvent>(
      NODE_OUTBOUND_QUEUE_CAPACITY,
    );
    const closeSignal = yield* Deferred.make<void>();
    let nodeClosing = false;
    const requestNodeClose = (code: number, reason: string) => {
      if (nodeClosing) return;
      nodeClosing = true;
      Queue.offerUnsafe(outboundQueue, new Socket.CloseEvent(code, reason));
      Deferred.doneUnsafe(closeSignal, Exit.succeed(undefined));
    };

    const registered = yield* hub
      .registerNode({
        nodeId,
        nodeAuthProof,
        clientAuthProof,
        sendToNode: (payload) => {
          if (nodeClosing) return false;
          const accepted = Queue.offerUnsafe(outboundQueue, payload);
          if (!accepted) {
            requestNodeClose(1013, "node_backpressure");
          }
          return accepted;
        },
        closeNode: requestNodeClose,
      })
      .pipe(
        Effect.catchTags({
          RelayTunnelError: (err) =>
            Effect.scoped(
              Effect.gen(function* () {
                const { write } = yield* socket.writer;
                const code = err.code === "forbidden" ? 4003 : 4008;
                yield* write(new Socket.CloseEvent(code, err.reason)).pipe(Effect.ignore);
              }),
            ).pipe(Effect.andThen(Effect.fail(err))),
        }),
      );

    registered.sendToNode(
      JSON.stringify({
        type: "relay_capabilities",
        features: [RELAY_FEATURE_HTTP_ACK, RELAY_FEATURE_HTTP_ACK_SEQ, RELAY_FEATURE_LARGE_FRAMES],
      }),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const { write } = yield* socket.writer;
        const { pull } = yield* socket.reader;

        yield* Queue.take(outboundQueue).pipe(
          Effect.flatMap((item) => write(item)),
          Effect.forever,
          Effect.ignore,
          Effect.forkScoped,
        );

        const pullLoop = pull.pipe(
          Effect.flatMap((batch) =>
            Effect.sync(() => {
              for (const chunk of batch) {
                hub.handleNodeMessage(registered, chunk);
              }
            }),
          ),
          Effect.forever,
          Effect.ignore,
        );

        yield* Effect.raceFirst(pullLoop, Deferred.await(closeSignal));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            Queue.shutdownUnsafe(outboundQueue);
            hub.unregisterNode(nodeId, registered);
          }),
        ),
        Effect.ignore,
      ),
    );

    return HttpServerResponse.empty();
  }).pipe(
    Effect.catchTags({
      RelayTunnelError: (err) => Effect.succeed(relayTunnelErrorResponse(err)),
      HttpServerError: () => Effect.succeed(json({ error: "websocket upgrade required" }, 426)),
    }),
  );

  const tunnelHandler = Effect.gen(function* () {
    yield* ensureEnabled();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const nodeId = params.nodeId;
    if (!isValidNodeId(nodeId)) {
      return json({ error: "invalid_node_id" }, 400);
    }
    const clientAuthProof =
      HttpConditional.readHeaderValue(request.headers, RELAY_HEADER_CLIENT_AUTH) ?? "";
    const bodyBytes = yield* readBoundedBody(request);
    if (bodyBytes.byteLength === 0) {
      return json({ error: "empty_request_body" }, 400);
    }
    const tunnel = yield* hub.openTunnelRequest({
      nodeId,
      clientAuthProof,
      bodyBytes,
    });
    const stream = Stream.concat(Stream.succeed(tunnel.firstFrame), tunnel.rest);
    return HttpServerResponse.stream(stream, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
      },
    });
  }).pipe(
    Effect.catchTags({
      RelayTunnelError: (err) => Effect.succeed(relayTunnelErrorResponse(err)),
      PayloadTooLargeError: (err) => Effect.succeed(json({ error: err.message }, 413)),
      HttpServerError: () => Effect.succeed(json({ error: "invalid_request_body" }, 400)),
    }),
  );

  const clientWsHandler = Effect.gen(function* () {
    yield* ensureEnabled();
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const nodeId = params.nodeId;
    if (!isValidNodeId(nodeId)) {
      return json({ error: "invalid_node_id" }, 400);
    }
    const url = new URL(request.url, "http://grace.local");
    const clientAuthProof =
      url.searchParams.get("auth")?.trim() ??
      HttpConditional.readHeaderValue(request.headers, RELAY_HEADER_CLIENT_AUTH) ??
      "";

    yield* hub.verifyClientAccess(nodeId, clientAuthProof);
    const socket = yield* request.upgrade;

    const outboundQueue = yield* Queue.bounded<string | Socket.CloseEvent>(
      CLIENT_OUTBOUND_QUEUE_CAPACITY,
    );
    const closeSignal = yield* Deferred.make<void>();
    let clientClosing = false;
    const requestClientClose = (code: number, reason: string) => {
      if (clientClosing) return;
      clientClosing = true;
      Queue.offerUnsafe(outboundQueue, new Socket.CloseEvent(code, reason));
      Deferred.doneUnsafe(closeSignal, Exit.succeed(undefined));
    };

    yield* Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* hub.openClientStream({
          nodeId,
          clientAuthProof,
          send: (frame) => {
            if (clientClosing) return;
            if (!Queue.offerUnsafe(outboundQueue, frame)) {
              requestClientClose(1013, "client_backpressure");
            }
          },
          close: () => requestClientClose(1000, "stream_closed"),
        });

        try {
          const { write } = yield* socket.writer;
          const { pull } = yield* socket.reader;

          yield* Queue.take(outboundQueue).pipe(
            Effect.flatMap((item) => write(item)),
            Effect.forever,
            Effect.ignore,
            Effect.forkScoped,
          );

          const pullLoop = pull.pipe(
            Effect.flatMap((batch) =>
              Effect.sync(() => {
                for (const chunk of batch) {
                  const wire = typeof chunk === "string" ? chunk : bytesToBase64Url(chunk);
                  hub.relayClientFrame(opened.node, opened.streamId, wire);
                }
              }),
            ),
            Effect.forever,
            Effect.ignore,
          );

          yield* Effect.raceFirst(pullLoop, Deferred.await(closeSignal));
        } finally {
          Queue.shutdownUnsafe(outboundQueue);
          hub.closeClientStream(opened.node, opened.streamId);
        }
      }).pipe(Effect.ignore),
    );

    return HttpServerResponse.empty();
  }).pipe(
    Effect.catchTags({
      RelayTunnelError: (err) => Effect.succeed(relayTunnelErrorResponse(err)),
      HttpServerError: () => Effect.succeed(json({ error: "websocket upgrade required" }, 426)),
    }),
  );

  return [
    HttpRouter.route("GET", "/api/relay/status/:nodeId", statusHandler),
    HttpRouter.route("GET", "/api/relay/node/:nodeId", nodeWsHandler),
    HttpRouter.route("POST", "/api/relay/tunnel/:nodeId", tunnelHandler),
    HttpRouter.route("GET", "/api/relay/client/:nodeId", clientWsHandler),
  ];
});

export const routesLayer = HttpRouter.addAll(relayRoutes);

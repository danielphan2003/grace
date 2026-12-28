import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { describe, expect, it } from "../testing/effectTest.ts";
import {
  BIN_OP_HTTP_FRAME,
  BIN_OP_HTTP_REQ,
  decodeRelayBinaryFrame,
  encodeRelayBinaryFrame,
} from "./RelayFraming.ts";
import * as RelayServer from "./RelayServer.ts";

const yieldTimes = (count: number) =>
  Effect.gen(function* () {
    for (let index = 0; index < count; index += 1) {
      yield* Effect.yieldNow;
    }
  });

describe("RelayHub backpressure", () => {
  it.effect("aborts a slow tunnel cleanly without disrupting the node or other tunnels", () =>
    Effect.gen(function* () {
      const hub = yield* RelayServer.RelayHub;
      const nodeId = "slow-tunnel-node";
      const nodeAuthProof = "a".repeat(64);
      const clientAuthProof = "b".repeat(64);
      const reqIdQueue = yield* Queue.unbounded<string>();
      const controlMessages: Array<string> = [];
      let closeCount = 0;

      const node = yield* hub.registerNode({
        nodeId,
        nodeAuthProof,
        clientAuthProof,
        sendToNode: (payload) => {
          if (payload instanceof Uint8Array) {
            const frame = decodeRelayBinaryFrame(payload, BIN_OP_HTTP_REQ);
            if (frame !== undefined) {
              Queue.offerUnsafe(reqIdQueue, frame.reqId);
            }
          } else {
            controlMessages.push(payload);
          }
          return true;
        },
        closeNode: () => {
          closeCount += 1;
        },
      });

      const openTunnel = Effect.fnUntraced(function* () {
        const fiber = yield* Effect.forkChild(
          hub.openTunnelRequest({
            nodeId,
            clientAuthProof,
            bodyBytes: new Uint8Array([1, 2, 3]),
          }),
        );
        const reqId = yield* Queue.take(reqIdQueue);
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array([9])),
        );
        const tunnel = yield* Fiber.join(fiber);
        return { reqId, tunnel };
      });

      const slow = yield* openTunnel();
      for (let index = 0; index < 100; index += 1) {
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, slow.reqId, new Uint8Array(128)),
        );
      }

      const slowError = yield* Effect.flip(slow.tunnel.rest.pipe(Stream.runDrain));
      expect(slowError).toMatchObject({
        _tag: "RelayTunnelError",
        code: "tunnel_backpressure",
        reason: "tunnel_backpressure",
      });
      expect(
        controlMessages.some(
          (message) => message.includes("http_cancel") && message.includes(slow.reqId),
        ),
      ).toBe(true);

      // Other tunnels on the same node still work after one tunnel is aborted.
      const healthy = yield* openTunnel();
      const frameA = encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, healthy.reqId, new Uint8Array([1]));
      const frameB = encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, healthy.reqId, new Uint8Array([2]));
      hub.handleNodeMessage(node, frameA);
      hub.handleNodeMessage(node, frameB);
      hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId: healthy.reqId }));
      const received = yield* healthy.tunnel.rest.pipe(Stream.runCollect);
      expect(received).toHaveLength(2);
      // Settled short responses do not emit redundant http_ack control traffic.
      expect(
        controlMessages.some(
          (message) => message.includes("http_ack") && message.includes(healthy.reqId),
        ),
      ).toBe(false);

      // Dropping a tunnel stream cancels the in-flight node request.
      const dropped = yield* openTunnel();
      const drainFiber = yield* Effect.forkChild(dropped.tunnel.rest.pipe(Stream.runDrain));
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(drainFiber);
      expect(
        controlMessages.some(
          (message) => message.includes("http_cancel") && message.includes(dropped.reqId),
        ),
      ).toBe(true);

      const status = yield* hub.getNodeStatus(nodeId, clientAuthProof);
      expect(status.online).toBe(true);
      expect(closeCount).toBe(0);
    }).pipe(Effect.provide(RelayServer.layer)),
  );

  it.effect("drains a 5 MB steady consumer byte-for-byte without aborting", () =>
    Effect.gen(function* () {
      const hub = yield* RelayServer.RelayHub;
      const nodeId = "steady-tunnel-node";
      const nodeAuthProof = "c".repeat(64);
      const clientAuthProof = "d".repeat(64);
      const reqIdQueue = yield* Queue.unbounded<string>();
      const controlMessages: Array<string> = [];
      const node = yield* hub.registerNode({
        nodeId,
        nodeAuthProof,
        clientAuthProof,
        sendToNode: (payload) => {
          if (payload instanceof Uint8Array) {
            const frame = decodeRelayBinaryFrame(payload, BIN_OP_HTTP_REQ);
            if (frame !== undefined) Queue.offerUnsafe(reqIdQueue, frame.reqId);
          } else {
            controlMessages.push(payload);
          }
          return true;
        },
        closeNode: () => {},
      });

      const openFiber = yield* Effect.forkChild(
        hub.openTunnelRequest({
          nodeId,
          clientAuthProof,
          bodyBytes: new Uint8Array([1, 2, 3]),
        }),
      );
      const reqId = yield* Queue.take(reqIdQueue);
      hub.handleNodeMessage(
        node,
        encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array([9])),
      );
      const tunnel = yield* Fiber.join(openFiber);

      const chunkBytes = 128 * 1024;
      const frameCount = 40;
      let sentFrames = 0;
      const sendNextBatch = (count: number) => {
        for (let i = 0; i < count && sentFrames < frameCount; i += 1) {
          const chunk = new Uint8Array(chunkBytes).fill((sentFrames % 251) + 1);
          hub.handleNodeMessage(node, encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, chunk));
          sentFrames += 1;
        }
        if (sentFrames === frameCount) {
          hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId }));
        }
      };
      sendNextBatch(16);

      let receivedFrames = 0;
      let receivedBytes = 0;
      yield* tunnel.rest.pipe(
        Stream.runForEach((frame) =>
          Effect.gen(function* () {
            const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
            const payloadLength = view.getUint32(0, false);
            expect(payloadLength).toBe(chunkBytes);
            const payload = frame.subarray(4);
            expect(payload.byteLength).toBe(chunkBytes);
            const expectedByte = (receivedFrames % 251) + 1;
            expect(payload[0]).toBe(expectedByte);
            expect(payload[payload.byteLength - 1]).toBe(expectedByte);
            receivedFrames += 1;
            receivedBytes += payload.byteLength;
            if (receivedFrames % 4 === 0 && sentFrames < frameCount) {
              sendNextBatch(4);
            }
            yield* Effect.yieldNow;
          }),
        ),
      );
      expect(receivedFrames).toBe(frameCount);
      expect(receivedBytes).toBe(frameCount * chunkBytes);
      const ackMessages = controlMessages
        .map((message) => JSON.parse(message) as { type?: string; frames?: number; seq?: number })
        .filter((msg) => msg.type === "http_ack");
      expect(ackMessages.length).toBeGreaterThanOrEqual(6);
      expect(ackMessages.length).toBeLessThan(frameCount);
      expect(ackMessages.every((msg) => msg.frames === 4)).toBe(true);
      expect(ackMessages.every((msg, index) => msg.seq === (index + 1) * 4)).toBe(true);
    }).pipe(Effect.provide(RelayServer.layer)),
  );

  it.effect("aborts a stalled 5 MB consumer after the drain timeout", () =>
    Effect.gen(function* () {
      const hub = yield* RelayServer.RelayHub;
      const nodeId = "dead-tunnel-node";
      const nodeAuthProof = "e".repeat(64);
      const clientAuthProof = "f".repeat(64);
      const reqIdQueue = yield* Queue.unbounded<string>();
      const controlMessages: Array<string> = [];
      const node = yield* hub.registerNode({
        nodeId,
        nodeAuthProof,
        clientAuthProof,
        sendToNode: (payload) => {
          if (payload instanceof Uint8Array) {
            const frame = decodeRelayBinaryFrame(payload, BIN_OP_HTTP_REQ);
            if (frame !== undefined) Queue.offerUnsafe(reqIdQueue, frame.reqId);
          } else {
            controlMessages.push(payload);
          }
          return true;
        },
        closeNode: () => {},
      });

      const openFiber = yield* Effect.forkChild(
        hub.openTunnelRequest({
          nodeId,
          clientAuthProof,
          bodyBytes: new Uint8Array([1, 2, 3]),
        }),
      );
      const reqId = yield* Queue.take(reqIdQueue);
      hub.handleNodeMessage(
        node,
        encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array([9])),
      );
      const tunnel = yield* Fiber.join(openFiber);
      yield* yieldTimes(5);

      for (let index = 0; index < 40; index += 1) {
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array(128 * 1024)),
        );
      }
      hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId }));

      yield* TestClock.adjust("40 seconds");
      const error = yield* Effect.flip(tunnel.rest.pipe(Stream.runDrain));
      expect(error).toMatchObject({
        _tag: "RelayTunnelError",
        code: "tunnel_backpressure",
        reason: "tunnel_backpressure",
      });
      expect(
        controlMessages.some(
          (message) => message.includes("http_cancel") && message.includes(reqId),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(RelayServer.layer)),
  );

  it.effect("bounds a slow 512 KB tunnel queue by bytes before the frame capacity", () =>
    Effect.gen(function* () {
      const hub = yield* RelayServer.RelayHub;
      const nodeId = "byte-bound-node";
      const nodeAuthProof = "9".repeat(64);
      const clientAuthProof = "8".repeat(64);
      const reqIdQueue = yield* Queue.unbounded<string>();
      const controlMessages: Array<string> = [];
      const node = yield* hub.registerNode({
        nodeId,
        nodeAuthProof,
        clientAuthProof,
        sendToNode: (payload) => {
          if (payload instanceof Uint8Array) {
            const frame = decodeRelayBinaryFrame(payload, BIN_OP_HTTP_REQ);
            if (frame !== undefined) Queue.offerUnsafe(reqIdQueue, frame.reqId);
          } else {
            controlMessages.push(payload);
          }
          return true;
        },
        closeNode: () => {},
      });

      const openFiber = yield* Effect.forkChild(
        hub.openTunnelRequest({
          nodeId,
          clientAuthProof,
          bodyBytes: new Uint8Array([1, 2, 3]),
        }),
      );
      const reqId = yield* Queue.take(reqIdQueue);
      hub.handleNodeMessage(
        node,
        encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array([9])),
      );
      const tunnel = yield* Fiber.join(openFiber);

      const chunkBytes = 512 * 1024;
      for (let index = 0; index < 20; index += 1) {
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array(chunkBytes)),
        );
      }

      const error = yield* Effect.flip(tunnel.rest.pipe(Stream.runDrain));
      expect(error).toMatchObject({
        _tag: "RelayTunnelError",
        code: "tunnel_backpressure",
        reason: "tunnel_backpressure",
      });
      expect(
        controlMessages.some(
          (message) => message.includes("http_cancel") && message.includes(reqId),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(RelayServer.layer)),
  );

  it.effect("ignores late frames from legacy nodes after cancellation in O(1)", () =>
    Effect.gen(function* () {
      const hub = yield* RelayServer.RelayHub;
      const nodeId = "legacy-node";
      const nodeAuthProof = "1".repeat(64);
      const clientAuthProof = "2".repeat(64);
      const reqIdQueue = yield* Queue.unbounded<string>();
      const controlMessages: Array<string> = [];
      let closeCount = 0;
      const node = yield* hub.registerNode({
        nodeId,
        nodeAuthProof,
        clientAuthProof,
        sendToNode: (payload) => {
          if (payload instanceof Uint8Array) {
            const frame = decodeRelayBinaryFrame(payload, BIN_OP_HTTP_REQ);
            if (frame !== undefined) Queue.offerUnsafe(reqIdQueue, frame.reqId);
          } else {
            controlMessages.push(payload);
          }
          return true;
        },
        closeNode: () => {
          closeCount += 1;
        },
      });

      const openTunnel = Effect.fnUntraced(function* () {
        const fiber = yield* Effect.forkChild(
          hub.openTunnelRequest({
            nodeId,
            clientAuthProof,
            bodyBytes: new Uint8Array([1, 2, 3]),
          }),
        );
        const reqId = yield* Queue.take(reqIdQueue);
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array([9])),
        );
        const tunnel = yield* Fiber.join(fiber);
        return { reqId, tunnel };
      });

      const slow = yield* openTunnel();
      for (let index = 0; index < 100; index += 1) {
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, slow.reqId, new Uint8Array(128)),
        );
      }
      const error = yield* Effect.flip(slow.tunnel.rest.pipe(Stream.runDrain));
      expect(error).toMatchObject({ _tag: "RelayTunnelError", reason: "tunnel_backpressure" });

      const cancelCount = controlMessages.filter(
        (message) => message.includes("http_cancel") && message.includes(slow.reqId),
      ).length;
      expect(cancelCount).toBe(1);
      const controlCountBeforeLateFrames = controlMessages.length;

      // Old node ignores http_cancel and keeps pumping frames for the canceled reqId.
      for (let index = 0; index < 1_000; index += 1) {
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, slow.reqId, new Uint8Array(128 * 1024)),
        );
      }
      hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId: slow.reqId }));
      hub.handleNodeMessage(
        node,
        JSON.stringify({ type: "http_err", reqId: slow.reqId, message: "late_error" }),
      );

      expect(controlMessages.length).toBe(controlCountBeforeLateFrames);
      const healthy = yield* openTunnel();
      hub.handleNodeMessage(
        node,
        encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, healthy.reqId, new Uint8Array([7])),
      );
      hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId: healthy.reqId }));
      const received = yield* healthy.tunnel.rest.pipe(Stream.runCollect);
      expect(received).toHaveLength(1);

      const status = yield* hub.getNodeStatus(nodeId, clientAuthProof);
      expect(status.online).toBe(true);
      expect(closeCount).toBe(0);
    }).pipe(Effect.provide(RelayServer.layer)),
  );

  it.effect("reclaims queued byte accounting so a steady 12 MB stream passes the 8 MB limit", () =>
    Effect.gen(function* () {
      const hub = yield* RelayServer.RelayHub;
      const nodeId = "steady-bytes-node";
      const nodeAuthProof = "3".repeat(64);
      const clientAuthProof = "4".repeat(64);
      const reqIdQueue = yield* Queue.unbounded<string>();
      const controlMessages: Array<string> = [];
      const node = yield* hub.registerNode({
        nodeId,
        nodeAuthProof,
        clientAuthProof,
        sendToNode: (payload) => {
          if (payload instanceof Uint8Array) {
            const frame = decodeRelayBinaryFrame(payload, BIN_OP_HTTP_REQ);
            if (frame !== undefined) Queue.offerUnsafe(reqIdQueue, frame.reqId);
          } else {
            controlMessages.push(payload);
          }
          return true;
        },
        closeNode: () => {},
      });

      const openFiber = yield* Effect.forkChild(
        hub.openTunnelRequest({
          nodeId,
          clientAuthProof,
          bodyBytes: new Uint8Array([1, 2, 3]),
        }),
      );
      const reqId = yield* Queue.take(reqIdQueue);
      hub.handleNodeMessage(
        node,
        encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array([9])),
      );
      const tunnel = yield* Fiber.join(openFiber);

      const chunkBytes = 512 * 1024;
      const frameCount = 24;
      let sentFrames = 0;
      let streamClosed = false;
      const sendNextBatch = (count: number) => {
        if (streamClosed) return;
        for (let i = 0; i < count && sentFrames < frameCount; i += 1) {
          const chunk = new Uint8Array(chunkBytes).fill((sentFrames % 251) + 1);
          hub.handleNodeMessage(node, encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, chunk));
          sentFrames += 1;
        }
        if (sentFrames === frameCount) {
          hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId }));
        }
      };
      // 12 frames sit near the byte cap without crossing it; the stream must
      // continue past the cap as the consumer drains queued bytes.
      sendNextBatch(12);

      let receivedFrames = 0;
      let receivedBytes = 0;
      yield* tunnel.rest.pipe(
        Stream.runForEach((frame) =>
          Effect.gen(function* () {
            const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
            expect(view.getUint32(0, false)).toBe(chunkBytes);
            const payload = frame.subarray(4);
            const expectedByte = (receivedFrames % 251) + 1;
            expect(payload[0]).toBe(expectedByte);
            expect(payload[payload.byteLength - 1]).toBe(expectedByte);
            receivedFrames += 1;
            receivedBytes += payload.byteLength;
            if (receivedFrames % 2 === 0 && sentFrames < frameCount) {
              sendNextBatch(2);
            }
            yield* Effect.yieldNow;
          }),
        ),
      );
      streamClosed = true;
      expect(receivedFrames).toBe(frameCount);
      expect(receivedBytes).toBe(frameCount * chunkBytes);
      const ackMessages = controlMessages
        .map((message) => JSON.parse(message) as { type?: string; frames?: number; seq?: number })
        .filter((msg) => msg.type === "http_ack");
      expect(ackMessages.length).toBeGreaterThanOrEqual(3);
      expect(ackMessages.every((msg) => msg.frames === 4)).toBe(true);
      expect(ackMessages.every((msg, index) => msg.seq === (index + 1) * 4)).toBe(true);
    }).pipe(Effect.provide(RelayServer.layer)),
  );

  it.effect("keeps accounting isolated across concurrent fast and slow tunnels on one node", () =>
    Effect.gen(function* () {
      const hub = yield* RelayServer.RelayHub;
      const nodeId = "concurrent-tunnels-node";
      const nodeAuthProof = "5".repeat(64);
      const clientAuthProof = "6".repeat(64);
      const reqIdQueue = yield* Queue.unbounded<string>();
      const controlMessages: Array<string> = [];
      const node = yield* hub.registerNode({
        nodeId,
        nodeAuthProof,
        clientAuthProof,
        sendToNode: (payload) => {
          if (payload instanceof Uint8Array) {
            const frame = decodeRelayBinaryFrame(payload, BIN_OP_HTTP_REQ);
            if (frame !== undefined) Queue.offerUnsafe(reqIdQueue, frame.reqId);
          } else {
            controlMessages.push(payload);
          }
          return true;
        },
        closeNode: () => {},
      });

      const openTunnel = Effect.fnUntraced(function* () {
        const fiber = yield* Effect.forkChild(
          hub.openTunnelRequest({
            nodeId,
            clientAuthProof,
            bodyBytes: new Uint8Array([1, 2]),
          }),
        );
        const reqId = yield* Queue.take(reqIdQueue);
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array([9])),
        );
        const tunnel = yield* Fiber.join(fiber);
        return { reqId, tunnel };
      });

      const slow = yield* openTunnel();
      const fast = yield* openTunnel();
      for (let index = 0; index < 15; index += 1) {
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, slow.reqId, new Uint8Array(512 * 1024)),
        );
      }

      const fastChunks: Array<Uint8Array> = [];
      for (let index = 0; index < 6; index += 1) {
        const chunk = new Uint8Array(512 * 1024).fill(index + 1);
        hub.handleNodeMessage(node, encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, fast.reqId, chunk));
        fastChunks.push(chunk);
        yield* Effect.yieldNow;
      }
      hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId: fast.reqId }));
      const fastReceived: Array<Uint8Array> = [];
      yield* fast.tunnel.rest.pipe(
        Stream.runForEach((frame) =>
          Effect.sync(() => {
            fastReceived.push(frame.subarray(4));
          }),
        ),
      );
      expect(fastReceived).toHaveLength(6);
      expect(fastReceived[0]![0]).toBe(1);
      expect(fastReceived[5]![0]).toBe(6);

      // The slow tunnel is still at 15 queued frames, so one more frame must
      // trip its own byte cap without touching the already-drained fast tunnel.
      hub.handleNodeMessage(
        node,
        encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, slow.reqId, new Uint8Array(512 * 1024)),
      );
      const slowError = yield* Effect.flip(slow.tunnel.rest.pipe(Stream.runDrain));
      expect(slowError).toMatchObject({
        _tag: "RelayTunnelError",
        code: "tunnel_backpressure",
        reason: "tunnel_backpressure",
      });
      expect(
        controlMessages.some(
          (message) => message.includes("http_cancel") && message.includes(slow.reqId),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(RelayServer.layer)),
  );

  it.effect(
    "rejects oversized node frames and ignores corrupt frames without killing the node",
    () =>
      Effect.gen(function* () {
        const hub = yield* RelayServer.RelayHub;
        const nodeId = "framing-node";
        const nodeAuthProof = "7".repeat(64);
        const clientAuthProof = "8".repeat(64);
        const reqIdQueue = yield* Queue.unbounded<string>();
        const controlMessages: Array<string> = [];
        let closeCount = 0;
        const node = yield* hub.registerNode({
          nodeId,
          nodeAuthProof,
          clientAuthProof,
          sendToNode: (payload) => {
            if (payload instanceof Uint8Array) {
              const frame = decodeRelayBinaryFrame(payload, BIN_OP_HTTP_REQ);
              if (frame !== undefined) Queue.offerUnsafe(reqIdQueue, frame.reqId);
            } else {
              controlMessages.push(payload);
            }
            return true;
          },
          closeNode: () => {
            closeCount += 1;
          },
        });

        const startPendingTunnel = Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            hub.openTunnelRequest({
              nodeId,
              clientAuthProof,
              bodyBytes: new Uint8Array([1, 2, 3]),
            }),
          );
          const reqId = yield* Queue.take(reqIdQueue);
          return { fiber, reqId };
        });

        const oversizedFirst = yield* startPendingTunnel;
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(
            BIN_OP_HTTP_FRAME,
            oversizedFirst.reqId,
            new Uint8Array(1024 * 1024 + 1),
          ),
        );
        const oversizedError = yield* Effect.flip(Fiber.join(oversizedFirst.fiber));
        expect(oversizedError).toMatchObject({
          _tag: "RelayTunnelError",
          code: "oversized_node_frame",
          reason: "oversized_node_frame",
        });

        const healthy = yield* startPendingTunnel;
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, healthy.reqId, new Uint8Array([9])),
        );
        const tunnel = yield* Fiber.join(healthy.fiber);

        // Malformed binary frames are dropped; malformed base64 frames fail only
        // their own request.
        hub.handleNodeMessage(node, new Uint8Array([BIN_OP_HTTP_FRAME, 255, 1, 2, 3]));
        hub.handleNodeMessage(node, new Uint8Array([0x7b, 0xff, 0xfe]));
        hub.handleNodeMessage(
          node,
          JSON.stringify({ type: "http_frame", reqId: healthy.reqId, frameBase64: "!!!" }),
        );
        const corruptError = yield* Effect.flip(tunnel.rest.pipe(Stream.runDrain));
        expect(corruptError).toMatchObject({
          _tag: "RelayTunnelError",
          code: "invalid_node_frame",
          reason: "invalid_node_frame",
        });

        const oversizedQueued = yield* startPendingTunnel;
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, oversizedQueued.reqId, new Uint8Array([1])),
        );
        const queuedTunnel = yield* Fiber.join(oversizedQueued.fiber);
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(
            BIN_OP_HTTP_FRAME,
            oversizedQueued.reqId,
            new Uint8Array(1024 * 1024 + 1),
          ),
        );
        const queuedError = yield* Effect.flip(queuedTunnel.rest.pipe(Stream.runDrain));
        expect(queuedError).toMatchObject({
          _tag: "RelayTunnelError",
          code: "oversized_node_frame",
          reason: "oversized_node_frame",
        });

        const oversizedJson = yield* startPendingTunnel;
        hub.handleNodeMessage(
          node,
          JSON.stringify({
            type: "http_frame",
            reqId: oversizedJson.reqId,
            frameBase64: "A".repeat(Math.ceil((1024 * 1024) / 3) * 4 + 4),
          }),
        );
        const jsonError = yield* Effect.flip(Fiber.join(oversizedJson.fiber));
        expect(jsonError).toMatchObject({
          code: "oversized_node_frame",
          reason: "oversized_node_frame",
        });

        // Huge non-frame control payloads are dropped before text decoding or JSON parsing.
        hub.handleNodeMessage(node, "x".repeat(2 * 1024 * 1024 + 1));
        hub.handleNodeMessage(node, new Uint8Array(2 * 1024 * 1024 + 1));

        const final = yield* startPendingTunnel;
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, final.reqId, new Uint8Array([4])),
        );
        const finalTunnel = yield* Fiber.join(final.fiber);
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, final.reqId, new Uint8Array([5])),
        );
        hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId: final.reqId }));
        const collected = yield* finalTunnel.rest.pipe(Stream.runCollect);
        expect(collected).toHaveLength(1);
        expect(controlMessages.some((message) => message.includes("http_cancel"))).toBe(true);
        const status = yield* hub.getNodeStatus(nodeId, clientAuthProof);
        expect(status.online).toBe(true);
        expect(closeCount).toBe(0);
      }).pipe(Effect.provide(RelayServer.layer)),
  );

  it.effect(
    "fails pending tunnels on abrupt node unregister and ignores late traffic without leaked cancellation",
    () =>
      Effect.gen(function* () {
        const hub = yield* RelayServer.RelayHub;
        const nodeId = "abrupt-node";
        const nodeAuthProof = "c".repeat(64);
        const clientAuthProof = "d".repeat(64);
        const reqIdQueue = yield* Queue.unbounded<string>();
        const controlMessages: Array<string> = [];
        const makeNode = () =>
          hub.registerNode({
            nodeId,
            nodeAuthProof,
            clientAuthProof,
            sendToNode: (payload) => {
              if (payload instanceof Uint8Array) {
                const frame = decodeRelayBinaryFrame(payload, BIN_OP_HTTP_REQ);
                if (frame !== undefined) Queue.offerUnsafe(reqIdQueue, frame.reqId);
              } else {
                controlMessages.push(payload);
              }
              return true;
            },
            closeNode: () => {},
          });

        const node = yield* makeNode();
        const startedFiber = yield* Effect.forkChild(
          hub.openTunnelRequest({
            nodeId,
            clientAuthProof,
            bodyBytes: new Uint8Array([1, 2, 3]),
          }),
        );
        const startedReqId = yield* Queue.take(reqIdQueue);
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, startedReqId, new Uint8Array([9])),
        );
        const started = yield* Fiber.join(startedFiber);
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, startedReqId, new Uint8Array([1])),
        );

        const pendingFiber = yield* Effect.forkChild(
          hub.openTunnelRequest({
            nodeId,
            clientAuthProof,
            bodyBytes: new Uint8Array([4, 5, 6]),
          }),
        );
        const pendingReqId = yield* Queue.take(reqIdQueue);
        yield* Effect.yieldNow;

        hub.unregisterNode(nodeId, node);
        const startedError = yield* Effect.flip(started.rest.pipe(Stream.runDrain));
        expect(startedError).toMatchObject({
          _tag: "RelayTunnelError",
          code: "node_offline",
          reason: "node_offline",
        });
        const pendingError = yield* Effect.flip(Fiber.join(pendingFiber));
        expect(pendingError).toMatchObject({
          _tag: "RelayTunnelError",
          code: "node_offline",
          reason: "node_offline",
        });
        expect(controlMessages).toEqual([]);

        for (let index = 0; index < 50; index += 1) {
          hub.handleNodeMessage(
            node,
            encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, startedReqId, new Uint8Array(512 * 1024)),
          );
        }
        hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId: startedReqId }));
        hub.handleNodeMessage(
          node,
          JSON.stringify({ type: "http_err", reqId: pendingReqId, message: "late_error" }),
        );
        yield* TestClock.adjust("40 seconds");
        expect(controlMessages).toEqual([]);

        const replacement = yield* makeNode();
        const freshFiber = yield* Effect.forkChild(
          hub.openTunnelRequest({
            nodeId,
            clientAuthProof,
            bodyBytes: new Uint8Array([7, 8, 9]),
          }),
        );
        const freshReqId = yield* Queue.take(reqIdQueue);
        hub.handleNodeMessage(
          replacement,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, freshReqId, new Uint8Array([10])),
        );
        const fresh = yield* Fiber.join(freshFiber);
        hub.handleNodeMessage(
          replacement,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, freshReqId, new Uint8Array([11])),
        );
        hub.handleNodeMessage(replacement, JSON.stringify({ type: "http_end", reqId: freshReqId }));
        const received = yield* fresh.rest.pipe(Stream.runCollect);
        expect(received).toHaveLength(1);
        expect(received[0]![4]).toBe(11);
      }).pipe(Effect.provide(RelayServer.layer)),
  );

  it.effect(
    "ignores duplicate ends, late frames, and late errors after a tunnel response settles",
    () =>
      Effect.gen(function* () {
        const hub = yield* RelayServer.RelayHub;
        const nodeId = "settled-tunnel-node";
        const nodeAuthProof = "e".repeat(63) + "1";
        const clientAuthProof = "f".repeat(63) + "2";
        const reqIdQueue = yield* Queue.unbounded<string>();
        const controlMessages: Array<string> = [];
        const node = yield* hub.registerNode({
          nodeId,
          nodeAuthProof,
          clientAuthProof,
          sendToNode: (payload) => {
            if (payload instanceof Uint8Array) {
              const frame = decodeRelayBinaryFrame(payload, BIN_OP_HTTP_REQ);
              if (frame !== undefined) Queue.offerUnsafe(reqIdQueue, frame.reqId);
            } else {
              controlMessages.push(payload);
            }
            return true;
          },
          closeNode: () => {},
        });

        const openFiber = yield* Effect.forkChild(
          hub.openTunnelRequest({
            nodeId,
            clientAuthProof,
            bodyBytes: new Uint8Array([1]),
          }),
        );
        const reqId = yield* Queue.take(reqIdQueue);
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array([9])),
        );
        const tunnel = yield* Fiber.join(openFiber);
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array([1])),
        );
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array([2])),
        );
        hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId }));
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array([3])),
        );
        hub.handleNodeMessage(
          node,
          encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, reqId, new Uint8Array(512 * 1024)),
        );
        hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId }));
        hub.handleNodeMessage(
          node,
          JSON.stringify({ type: "http_err", reqId, message: "late_error" }),
        );

        const collected = yield* tunnel.rest.pipe(Stream.runCollect);
        expect(collected).toHaveLength(2);
        expect(collected.map((frame) => frame[4])).toEqual([1, 2]);
        expect(controlMessages).toEqual([]);
      }).pipe(Effect.provide(RelayServer.layer)),
  );

  it.effect("enforces the per-node in-flight tunnel quota and releases it on interruption", () =>
    Effect.gen(function* () {
      const hub = yield* RelayServer.RelayHub;
      const nodeId = "quota-node";
      const nodeAuthProof = "a".repeat(63) + "1";
      const clientAuthProof = "b".repeat(63) + "2";
      const reqIdQueue = yield* Queue.unbounded<string>();
      const node = yield* hub.registerNode({
        nodeId,
        nodeAuthProof,
        clientAuthProof,
        sendToNode: (payload) => {
          if (payload instanceof Uint8Array) {
            const frame = decodeRelayBinaryFrame(payload, BIN_OP_HTTP_REQ);
            if (frame !== undefined) Queue.offerUnsafe(reqIdQueue, frame.reqId);
          }
          return true;
        },
        closeNode: () => {},
      });

      const fibers: Array<Fiber.Fiber<unknown, unknown>> = [];
      for (let index = 0; index < 32; index += 1) {
        fibers.push(
          yield* Effect.forkChild(
            hub.openTunnelRequest({
              nodeId,
              clientAuthProof,
              bodyBytes: new Uint8Array([index]),
            }),
          ),
        );
      }
      yield* yieldTimes(64);
      const quotaError = yield* Effect.flip(
        hub.openTunnelRequest({
          nodeId,
          clientAuthProof,
          bodyBytes: new Uint8Array([99]),
        }),
      );
      expect(quotaError).toMatchObject({
        _tag: "RelayTunnelError",
        code: "too_many_requests",
        reason: "too_many_requests",
      });
      for (const fiber of fibers) {
        yield* Fiber.interrupt(fiber);
      }
      for (let index = 0; index < 32; index += 1) {
        yield* Queue.take(reqIdQueue);
      }
      const freshFiber = yield* Effect.forkChild(
        hub.openTunnelRequest({
          nodeId,
          clientAuthProof,
          bodyBytes: new Uint8Array([3]),
        }),
      );
      const freshReqId = yield* Queue.take(reqIdQueue);
      hub.handleNodeMessage(
        node,
        encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, freshReqId, new Uint8Array([1])),
      );
      const freshTunnel = yield* Fiber.join(freshFiber);
      hub.handleNodeMessage(
        node,
        encodeRelayBinaryFrame(BIN_OP_HTTP_FRAME, freshReqId, new Uint8Array([2])),
      );
      hub.handleNodeMessage(node, JSON.stringify({ type: "http_end", reqId: freshReqId }));
      const collected = yield* freshTunnel.rest.pipe(Stream.runCollect);
      expect(collected).toHaveLength(1);
    }).pipe(Effect.provide(RelayServer.layer)),
  );
});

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
        status: 429,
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
        .map((message) => JSON.parse(message) as { type?: string; frames?: number })
        .filter((msg) => msg.type === "http_ack");
      expect(ackMessages.length).toBeGreaterThanOrEqual(6);
      expect(ackMessages.length).toBeLessThan(frameCount);
      expect(ackMessages.every((msg) => msg.frames === 4)).toBe(true);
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
        status: 429,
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
        status: 429,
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
});

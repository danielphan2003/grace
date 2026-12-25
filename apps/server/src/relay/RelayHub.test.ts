import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { describe, expect, it } from "../testing/effectTest.ts";
import {
  BIN_OP_HTTP_FRAME,
  BIN_OP_HTTP_REQ,
  decodeRelayBinaryFrame,
  encodeRelayBinaryFrame,
} from "./RelayFraming.ts";
import * as RelayServer from "./RelayServer.ts";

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
      for (let index = 0; index < 40; index += 1) {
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
});

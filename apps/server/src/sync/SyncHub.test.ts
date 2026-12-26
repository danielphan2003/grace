import { TrackId, UserId, decodeWsServerMessage } from "@grace/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { describe, expect, it } from "../testing/effectTest.ts";
import * as SyncHub from "./SyncHub.ts";

const yieldTimes = (count: number) =>
  Effect.gen(function* () {
    for (let index = 0; index < count; index += 1) {
      yield* Effect.yieldNow;
    }
  });

describe("SyncHub backpressure", () => {
  it.effect("keeps fast subscribers flowing while bounding and closing a stalled subscriber", () =>
    Effect.gen(function* () {
      const hub = yield* SyncHub.SyncHub;
      const userId = UserId.make("usr_sync_hub_test");
      const eventCount = 400;
      const totalMessages = eventCount + 1;

      const slowStarted = yield* Deferred.make<void>();
      const slowRelease = yield* Deferred.make<void>();
      let slowMessages = 0;
      let slowFirst = true;

      const slowFiber = yield* Effect.forkChild(
        hub.streamForUser(userId).pipe(
          Stream.runForEach(() => {
            slowMessages += 1;
            if (slowFirst) {
              slowFirst = false;
              return Deferred.succeed(slowStarted, undefined).pipe(
                Effect.andThen(Deferred.await(slowRelease)),
              );
            }
            return Effect.void;
          }),
          Effect.flip,
        ),
      );
      const fastFiber = yield* Effect.forkChild(
        hub.streamForUser(userId).pipe(Stream.take(totalMessages), Stream.runCollect),
      );

      yield* yieldTimes(10);
      yield* hub.publishFavorites(userId, [TrackId.make("trk_warmup")]);
      yield* Deferred.await(slowStarted);

      for (let index = 0; index < eventCount; index += 1) {
        yield* hub.publishFavorites(userId, [TrackId.make(`trk_${index}`)]);
        yield* Effect.yieldNow;
      }

      const fastMessages = yield* Fiber.join(fastFiber);
      expect(fastMessages).toHaveLength(totalMessages);
      const first = yield* decodeWsServerMessage(JSON.parse(fastMessages[0]!));
      expect(first).toEqual({
        _tag: "FavoritesUpdated",
        trackIds: [TrackId.make("trk_warmup")],
      });
      const last = yield* decodeWsServerMessage(JSON.parse(fastMessages[totalMessages - 1]!));
      expect(last).toEqual({
        _tag: "FavoritesUpdated",
        trackIds: [TrackId.make(`trk_${eventCount - 1}`)],
      });

      yield* Deferred.succeed(slowRelease, undefined);
      const slowError = yield* Fiber.join(slowFiber);
      expect(slowError).toMatchObject({
        _tag: "SlowConsumerError",
        message: "slow_consumer",
      });
      expect(slowMessages).toBe(1);
    }).pipe(Effect.provide(SyncHub.layer)),
  );

  it.effect("absorbs a brief burst up to the subscriber watermark without dropping", () =>
    Effect.gen(function* () {
      const hub = yield* SyncHub.SyncHub;
      const userId = UserId.make("usr_sync_hub_burst");
      const eventCount = 200;

      const fiber = yield* Effect.forkChild(
        hub.streamForUser(userId).pipe(Stream.take(eventCount), Stream.runCollect),
      );
      yield* yieldTimes(10);
      for (let index = 0; index < eventCount; index += 1) {
        yield* hub.publishFavorites(userId, [TrackId.make(`trk_burst_${index}`)]);
      }

      const messages = yield* Fiber.join(fiber);
      expect(messages).toHaveLength(eventCount);
      const last = yield* decodeWsServerMessage(JSON.parse(messages[eventCount - 1]!));
      expect(last).toEqual({
        _tag: "FavoritesUpdated",
        trackIds: [TrackId.make(`trk_burst_${eventCount - 1}`)],
      });
    }).pipe(Effect.provide(SyncHub.layer)),
  );
});

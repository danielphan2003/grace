import {
  type PlaybackQueueState,
  type SyncCursor,
  type UserId,
  WsServerMessage,
} from "@grace/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

export type HubEvent =
  | { readonly _tag: "QueueUpdated"; readonly userId: UserId; readonly queue: PlaybackQueueState }
  | { readonly _tag: "LibraryUpdated"; readonly syncCursor: SyncCursor };

export class SyncHub extends Context.Service<
  SyncHub,
  {
    readonly publishQueue: (queue: PlaybackQueueState) => Effect.Effect<void>;
    readonly publishLibrary: (syncCursor: SyncCursor) => Effect.Effect<void>;
    readonly streamForUser: (userId: UserId) => Stream.Stream<WsServerMessage>;
  }
>()("@grace/server/sync/SyncHub") {}

const make = Effect.gen(function* () {
  const pubsub = yield* PubSub.unbounded<HubEvent>();

  const publishQueue = Effect.fn("SyncHub.publishQueue")(function* (queue: PlaybackQueueState) {
    yield* PubSub.publish(pubsub, {
      _tag: "QueueUpdated",
      userId: queue.userId,
      queue,
    });
  });

  const publishLibrary = Effect.fn("SyncHub.publishLibrary")(function* (syncCursor: SyncCursor) {
    yield* PubSub.publish(pubsub, {
      _tag: "LibraryUpdated",
      syncCursor,
    });
  });

  const streamForUser = (userId: UserId): Stream.Stream<WsServerMessage> =>
    Stream.fromPubSub(pubsub).pipe(
      Stream.filter((event) => event._tag === "LibraryUpdated" || event.userId === userId),
      Stream.map((event) =>
        event._tag === "LibraryUpdated"
          ? WsServerMessage.cases.LibraryUpdated.make({ syncCursor: event.syncCursor })
          : WsServerMessage.cases.QueueUpdated.make({ queue: event.queue }),
      ),
    );

  return SyncHub.of({
    publishQueue,
    publishLibrary,
    streamForUser,
  });
});

export const layer = Layer.effect(SyncHub, make);

import {
  type LibraryPlaylist,
  type ListeningHistoryEntry,
  type MemoryId,
  type MusicMemory,
  type PlaybackQueueState,
  type PlaybackQueueStatePatch,
  type SyncCursor,
  type TrackId,
  type UserId,
  WsServerMessage,
} from "@grace/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Scope from "effect/Scope";

const SUBSCRIBER_QUEUE_CAPACITY = 256;

export class SlowConsumerError extends Schema.TaggedError<SlowConsumerError>()(
  "SlowConsumerError",
  {},
) {
  override get message(): string {
    return "slow_consumer";
  }
}

type SyncSubscriber =
  | {
      readonly kind: "encoded";
      readonly userId: UserId;
      readonly queue: Queue.Queue<string, Cause.Done | SlowConsumerError>;
    }
  | {
      readonly kind: "message";
      readonly userId: UserId;
      readonly queue: Queue.Queue<WsServerMessage, Cause.Done | SlowConsumerError>;
    };

export class SyncHub extends Context.Service<
  SyncHub,
  {
    readonly publishQueue: (queue: PlaybackQueueState) => Effect.Effect<void>;
    readonly publishQueueState: (state: PlaybackQueueStatePatch) => Effect.Effect<void>;
    readonly publishLibrary: (syncCursor: SyncCursor) => Effect.Effect<void>;
    readonly publishPlaylists: (
      userId: UserId,
      playlists: readonly LibraryPlaylist[],
    ) => Effect.Effect<void>;
    readonly publishFavorites: (
      userId: UserId,
      trackIds: ReadonlyArray<TrackId>,
      favoritedAtMs?: Readonly<Record<string, number>>,
    ) => Effect.Effect<void>;
    readonly publishFavoriteToggled: (
      userId: UserId,
      trackId: TrackId,
      favorite: boolean,
      updatedAtMs: number,
    ) => Effect.Effect<void>;
    readonly publishHistory: (userId: UserId, entry: ListeningHistoryEntry) => Effect.Effect<void>;
    readonly publishMemoryRecorded: (userId: UserId, memory: MusicMemory) => Effect.Effect<void>;
    readonly publishMemoryDeleted: (userId: UserId, memoryId: MemoryId) => Effect.Effect<void>;
    readonly publishMemoriesUpdated: (
      userId: UserId,
      memories: ReadonlyArray<MusicMemory>,
    ) => Effect.Effect<void>;
    readonly streamForUser: (userId: UserId) => Stream.Stream<string, SlowConsumerError>;
    readonly subscribeForUser: (
      userId: UserId,
    ) => Effect.Effect<Stream.Stream<string, SlowConsumerError>, never, Scope.Scope>;
    readonly subscribeMessagesForUser: (
      userId: UserId,
    ) => Effect.Effect<Stream.Stream<WsServerMessage, SlowConsumerError>, never, Scope.Scope>;
  }
>()("@grace/server/sync/SyncHub") {}

const make = Effect.sync(() => {
  const subscribers = new Map<number, SyncSubscriber>();
  let nextSubscriberId = 0;

  const hasSubscriberForUser = (userId: UserId | undefined): boolean => {
    if (subscribers.size === 0) return false;
    if (userId === undefined) return true;
    for (const subscriber of subscribers.values()) {
      if (subscriber.userId === userId) return true;
    }
    return false;
  };

  const offerOrDrop = <T>(
    id: number,
    queue: Queue.Queue<T, Cause.Done | SlowConsumerError>,
    item: T,
  ): void => {
    if (!Queue.offerUnsafe(queue, item)) {
      subscribers.delete(id);
      Queue.failCauseUnsafe(queue, Cause.fail(new SlowConsumerError()));
      Queue.shutdownUnsafe(queue);
    }
  };

  // Short-circuits when no subscriber matches userId; encodes JSON at most once for raw WS listeners.
  const publishMessage = (
    userId: UserId | undefined,
    makeMessage: () => WsServerMessage,
  ): Effect.Effect<void> =>
    Effect.sync(() => {
      if (!hasSubscriberForUser(userId)) return;
      const message = makeMessage();
      let encoded: string | undefined;
      for (const [id, subscriber] of subscribers) {
        if (userId !== undefined && subscriber.userId !== userId) continue;
        if (subscriber.kind === "message") {
          offerOrDrop(id, subscriber.queue, message);
        } else {
          if (encoded === undefined) {
            // @effect-diagnostics-next-line preferSchemaOverJson:off -- WsServerMessage uses pure JSON values; SyncHub.test.ts asserts byte-for-byte parity with Schema.fromJsonString.
            encoded = JSON.stringify(message);
          }
          offerOrDrop(id, subscriber.queue, encoded);
        }
      }
    });

  const publishQueue = Effect.fn("SyncHub.publishQueue")(function* (queue: PlaybackQueueState) {
    yield* publishMessage(queue.userId, () => WsServerMessage.cases.QueueUpdated.make({ queue }));
  });

  const publishQueueState = Effect.fn("SyncHub.publishQueueState")(function* (
    state: PlaybackQueueStatePatch,
  ) {
    yield* publishMessage(state.userId, () =>
      WsServerMessage.cases.QueueStateUpdated.make({ state }),
    );
  });

  const publishLibrary = Effect.fn("SyncHub.publishLibrary")(function* (syncCursor: SyncCursor) {
    yield* publishMessage(undefined, () =>
      WsServerMessage.cases.LibraryUpdated.make({ syncCursor }),
    );
  });

  const publishPlaylists = Effect.fn("SyncHub.publishPlaylists")(function* (
    userId: UserId,
    playlists: readonly LibraryPlaylist[],
  ) {
    yield* publishMessage(userId, () => WsServerMessage.cases.PlaylistsUpdated.make({ playlists }));
  });

  const publishFavorites = Effect.fn("SyncHub.publishFavorites")(function* (
    userId: UserId,
    trackIds: ReadonlyArray<TrackId>,
    favoritedAtMs?: Readonly<Record<string, number>>,
  ) {
    yield* publishMessage(userId, () =>
      WsServerMessage.cases.FavoritesUpdated.make({
        trackIds,
        ...(favoritedAtMs && { favoritedAtMs }),
      }),
    );
  });

  const publishFavoriteToggled = Effect.fn("SyncHub.publishFavoriteToggled")(function* (
    userId: UserId,
    trackId: TrackId,
    favorite: boolean,
    updatedAtMs: number,
  ) {
    yield* publishMessage(userId, () =>
      WsServerMessage.cases.FavoriteToggled.make({ trackId, favorite, updatedAtMs }),
    );
  });

  const publishHistory = Effect.fn("SyncHub.publishHistory")(function* (
    userId: UserId,
    entry: ListeningHistoryEntry,
  ) {
    yield* publishMessage(userId, () => WsServerMessage.cases.HistoryUpdated.make({ entry }));
  });

  const publishMemoryRecorded = Effect.fn("SyncHub.publishMemoryRecorded")(function* (
    userId: UserId,
    memory: MusicMemory,
  ) {
    yield* publishMessage(userId, () => WsServerMessage.cases.MemoryRecorded.make({ memory }));
  });

  const publishMemoryDeleted = Effect.fn("SyncHub.publishMemoryDeleted")(function* (
    userId: UserId,
    memoryId: MemoryId,
  ) {
    yield* publishMessage(userId, () => WsServerMessage.cases.MemoryDeleted.make({ memoryId }));
  });

  const publishMemoriesUpdated = Effect.fn("SyncHub.publishMemoriesUpdated")(function* (
    userId: UserId,
    memories: ReadonlyArray<MusicMemory>,
  ) {
    yield* publishMessage(userId, () => WsServerMessage.cases.MemoriesUpdated.make({ memories }));
  });

  const subscribeForUser = Effect.fn("SyncHub.subscribeForUser")(function* (userId: UserId) {
    const id = nextSubscriberId;
    nextSubscriberId += 1;
    const queue = yield* Queue.bounded<string, Cause.Done | SlowConsumerError>(
      SUBSCRIBER_QUEUE_CAPACITY,
    );
    subscribers.set(id, { kind: "encoded", userId, queue });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        subscribers.delete(id);
        Queue.shutdownUnsafe(queue);
      }),
    );
    return Stream.fromQueue(queue);
  });

  const subscribeMessagesForUser = Effect.fn("SyncHub.subscribeMessagesForUser")(function* (
    userId: UserId,
  ) {
    const id = nextSubscriberId;
    nextSubscriberId += 1;
    const queue = yield* Queue.bounded<WsServerMessage, Cause.Done | SlowConsumerError>(
      SUBSCRIBER_QUEUE_CAPACITY,
    );
    subscribers.set(id, { kind: "message", userId, queue });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        subscribers.delete(id);
        Queue.shutdownUnsafe(queue);
      }),
    );
    return Stream.fromQueue(queue);
  });

  const streamForUser = (userId: UserId): Stream.Stream<string, SlowConsumerError> =>
    Stream.unwrap(subscribeForUser(userId));

  return SyncHub.of({
    publishQueue,
    publishQueueState,
    publishLibrary,
    publishPlaylists,
    publishFavorites,
    publishFavoriteToggled,
    publishHistory,
    publishMemoryRecorded,
    publishMemoryDeleted,
    publishMemoriesUpdated,
    streamForUser,
    subscribeForUser,
    subscribeMessagesForUser,
  });
});

export const layer = Layer.effect(SyncHub, make);

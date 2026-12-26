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

const encodeWsServerMessage = Schema.encodeEffect(Schema.fromJsonString(WsServerMessage));

export class SlowConsumerError extends Schema.TaggedError<SlowConsumerError>()(
  "SlowConsumerError",
  {},
) {
  override get message(): string {
    return "slow_consumer";
  }
}

interface SyncSubscriber {
  readonly userId: UserId;
  readonly queue: Queue.Queue<string, Cause.Done | SlowConsumerError>;
}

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
  }
>()("@grace/server/sync/SyncHub") {}

const make = Effect.sync(() => {
  const subscribers = new Map<number, SyncSubscriber>();
  let nextSubscriberId = 0;

  // Shared encode-once fanout helper covered by each publish span.
  const publishEncoded = Effect.fnUntraced(function* (
    userId: UserId | undefined,
    message: WsServerMessage,
  ) {
    const encoded = yield* encodeWsServerMessage(message).pipe(Effect.orDie);
    for (const [id, subscriber] of subscribers) {
      if (userId !== undefined && subscriber.userId !== userId) continue;
      if (!Queue.offerUnsafe(subscriber.queue, encoded)) {
        subscribers.delete(id);
        Queue.failCauseUnsafe(subscriber.queue, Cause.fail(new SlowConsumerError()));
        Queue.shutdownUnsafe(subscriber.queue);
      }
    }
  });

  const publishQueue = Effect.fn("SyncHub.publishQueue")(function* (queue: PlaybackQueueState) {
    yield* publishEncoded(queue.userId, WsServerMessage.cases.QueueUpdated.make({ queue }));
  });

  const publishQueueState = Effect.fn("SyncHub.publishQueueState")(function* (
    state: PlaybackQueueStatePatch,
  ) {
    yield* publishEncoded(state.userId, WsServerMessage.cases.QueueStateUpdated.make({ state }));
  });

  const publishLibrary = Effect.fn("SyncHub.publishLibrary")(function* (syncCursor: SyncCursor) {
    yield* publishEncoded(undefined, WsServerMessage.cases.LibraryUpdated.make({ syncCursor }));
  });

  const publishPlaylists = Effect.fn("SyncHub.publishPlaylists")(function* (
    userId: UserId,
    playlists: readonly LibraryPlaylist[],
  ) {
    yield* publishEncoded(userId, WsServerMessage.cases.PlaylistsUpdated.make({ playlists }));
  });

  const publishFavorites = Effect.fn("SyncHub.publishFavorites")(function* (
    userId: UserId,
    trackIds: ReadonlyArray<TrackId>,
    favoritedAtMs?: Readonly<Record<string, number>>,
  ) {
    yield* publishEncoded(
      userId,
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
    yield* publishEncoded(
      userId,
      WsServerMessage.cases.FavoriteToggled.make({ trackId, favorite, updatedAtMs }),
    );
  });

  const publishHistory = Effect.fn("SyncHub.publishHistory")(function* (
    userId: UserId,
    entry: ListeningHistoryEntry,
  ) {
    yield* publishEncoded(userId, WsServerMessage.cases.HistoryUpdated.make({ entry }));
  });

  const publishMemoryRecorded = Effect.fn("SyncHub.publishMemoryRecorded")(function* (
    userId: UserId,
    memory: MusicMemory,
  ) {
    yield* publishEncoded(userId, WsServerMessage.cases.MemoryRecorded.make({ memory }));
  });

  const publishMemoryDeleted = Effect.fn("SyncHub.publishMemoryDeleted")(function* (
    userId: UserId,
    memoryId: MemoryId,
  ) {
    yield* publishEncoded(userId, WsServerMessage.cases.MemoryDeleted.make({ memoryId }));
  });

  const publishMemoriesUpdated = Effect.fn("SyncHub.publishMemoriesUpdated")(function* (
    userId: UserId,
    memories: ReadonlyArray<MusicMemory>,
  ) {
    yield* publishEncoded(userId, WsServerMessage.cases.MemoriesUpdated.make({ memories }));
  });

  const subscribeForUser = Effect.fn("SyncHub.subscribeForUser")(function* (userId: UserId) {
    const id = nextSubscriberId;
    nextSubscriberId += 1;
    const queue = yield* Queue.bounded<string, Cause.Done | SlowConsumerError>(
      SUBSCRIBER_QUEUE_CAPACITY,
    );
    subscribers.set(id, { userId, queue });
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
  });
});

export const layer = Layer.effect(SyncHub, make);

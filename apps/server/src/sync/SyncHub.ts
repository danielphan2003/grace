import {
  type LibraryPlaylist,
  type ListeningHistoryEntry,
  type PlaybackQueueState,
  type PlaybackQueueStatePatch,
  type SyncCursor,
  type TrackId,
  type UserId,
  WsServerMessage,
} from "@grace/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

export type HubEvent =
  | {
      readonly _tag: "PlaylistsUpdated";
      readonly userId: UserId;
      readonly playlists: readonly LibraryPlaylist[];
    }
  | { readonly _tag: "QueueUpdated"; readonly userId: UserId; readonly queue: PlaybackQueueState }
  | {
      readonly _tag: "QueueStateUpdated";
      readonly userId: UserId;
      readonly state: PlaybackQueueStatePatch;
    }
  | { readonly _tag: "LibraryUpdated"; readonly syncCursor: SyncCursor }
  | {
      readonly _tag: "FavoritesUpdated";
      readonly favoritedAtMs?: Readonly<Record<string, number>>;
      readonly userId: UserId;
      readonly trackIds: ReadonlyArray<TrackId>;
    }
  | {
      readonly _tag: "FavoriteToggled";
      readonly userId: UserId;
      readonly trackId: TrackId;
      readonly favorite: boolean;
      readonly updatedAtMs: number;
    }
  | {
      readonly _tag: "HistoryUpdated";
      readonly userId: UserId;
      readonly entry: ListeningHistoryEntry;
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

  const publishQueueState = Effect.fn("SyncHub.publishQueueState")(function* (
    state: PlaybackQueueStatePatch,
  ) {
    yield* PubSub.publish(pubsub, {
      _tag: "QueueStateUpdated",
      userId: state.userId,
      state,
    });
  });

  const publishLibrary = Effect.fn("SyncHub.publishLibrary")(function* (syncCursor: SyncCursor) {
    yield* PubSub.publish(pubsub, {
      _tag: "LibraryUpdated",
      syncCursor,
    });
  });

  const publishPlaylists = Effect.fn("SyncHub.publishPlaylists")(function* (
    userId: UserId,
    playlists: readonly LibraryPlaylist[],
  ) {
    yield* PubSub.publish(pubsub, { _tag: "PlaylistsUpdated", userId, playlists });
  });

  const publishFavorites = Effect.fn("SyncHub.publishFavorites")(function* (
    userId: UserId,
    trackIds: ReadonlyArray<TrackId>,
    favoritedAtMs?: Readonly<Record<string, number>>,
  ) {
    yield* PubSub.publish(pubsub, {
      _tag: "FavoritesUpdated",
      ...(favoritedAtMs && { favoritedAtMs }),
      userId,
      trackIds,
    });
  });

  const publishFavoriteToggled = Effect.fn("SyncHub.publishFavoriteToggled")(function* (
    userId: UserId,
    trackId: TrackId,
    favorite: boolean,
    updatedAtMs: number,
  ) {
    yield* PubSub.publish(pubsub, {
      _tag: "FavoriteToggled",
      userId,
      trackId,
      favorite,
      updatedAtMs,
    });
  });

  const publishHistory = Effect.fn("SyncHub.publishHistory")(function* (
    userId: UserId,
    entry: ListeningHistoryEntry,
  ) {
    yield* PubSub.publish(pubsub, {
      _tag: "HistoryUpdated",
      userId,
      entry,
    });
  });

  const streamForUser = (userId: UserId): Stream.Stream<WsServerMessage> =>
    Stream.fromPubSub(pubsub).pipe(
      Stream.filter((event) => event._tag === "LibraryUpdated" || event.userId === userId),
      Stream.map((event) => {
        if (event._tag === "LibraryUpdated") {
          return WsServerMessage.cases.LibraryUpdated.make({ syncCursor: event.syncCursor });
        }
        if (event._tag === "PlaylistsUpdated") {
          return WsServerMessage.cases.PlaylistsUpdated.make({ playlists: event.playlists });
        }
        if (event._tag === "FavoritesUpdated") {
          return WsServerMessage.cases.FavoritesUpdated.make({
            trackIds: event.trackIds,
            ...(event.favoritedAtMs && { favoritedAtMs: event.favoritedAtMs }),
          });
        }
        if (event._tag === "FavoriteToggled") {
          return WsServerMessage.cases.FavoriteToggled.make({
            trackId: event.trackId,
            favorite: event.favorite,
            updatedAtMs: event.updatedAtMs,
          });
        }
        if (event._tag === "HistoryUpdated") {
          return WsServerMessage.cases.HistoryUpdated.make({ entry: event.entry });
        }
        if (event._tag === "QueueStateUpdated") {
          return WsServerMessage.cases.QueueStateUpdated.make({ state: event.state });
        }
        return WsServerMessage.cases.QueueUpdated.make({ queue: event.queue });
      }),
    );

  return SyncHub.of({
    publishQueue,
    publishQueueState,
    publishLibrary,
    publishPlaylists,
    publishFavorites,
    publishFavoriteToggled,
    publishHistory,
    streamForUser,
  });
});

export const layer = Layer.effect(SyncHub, make);

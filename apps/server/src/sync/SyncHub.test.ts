import {
  MemoryId,
  TrackId,
  UserId,
  WsServerMessage,
  decodeWsServerMessage,
  type LibraryPlaylist,
  type ListeningHistoryEntry,
  type MusicMemory,
  type PlaybackQueueState,
  type PlaybackQueueStatePatch,
  type UserIdentity,
} from "@grace/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { describe, expect, it } from "../testing/effectTest.ts";
import * as SyncHub from "./SyncHub.ts";

const encodeWsServerMessage = Schema.encodeEffect(Schema.fromJsonString(WsServerMessage));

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

describe("SyncHub encoding and typed fanout", () => {
  it.effect("JSON.stringify matches Schema.fromJsonString for every WsServerMessage case", () =>
    Effect.gen(function* () {
      const user: UserIdentity = {
        id: UserId.make("usr_parity"),
        username: "danie",
        displayName: "Daniel",
        role: "admin",
      };
      const queue: PlaybackQueueState = {
        userId: user.id,
        trackIds: [TrackId.make("trk_1"), TrackId.make("trk_2")],
        currentIndex: 0,
        positionMs: 1234,
        isPlaying: true,
        revision: 3,
        membershipRevision: 1,
        updatedAtMs: 1_796_880_000_000,
      };
      const state: PlaybackQueueStatePatch = {
        userId: user.id,
        currentIndex: 1,
        positionMs: 5678,
        isPlaying: false,
        revision: 4,
        membershipRevision: 1,
        updatedAtMs: 1_796_880_001_000,
      };
      const playlist: LibraryPlaylist = {
        name: "Night Drive",
        trackIds: [TrackId.make("trk_1")],
        description: "Desc",
        createdAtMs: 1_796_880_000_000,
      };
      const entry: ListeningHistoryEntry = {
        trackId: TrackId.make("trk_1"),
        lastPlayedAtMs: 1_796_880_000_000,
        lastPositionMs: 900,
        playCount: 7,
      };
      const memory: MusicMemory = {
        id: MemoryId.make("mem_1"),
        userId: user.id,
        trackId: TrackId.make("trk_1"),
        recognizedTitle: "Song",
        recognizedArtist: "Artist",
        heardAtMs: 1_796_880_000_000,
        placeLabel: "Home",
        note: "Great",
        source: "listen",
      };

      const messages: ReadonlyArray<WsServerMessage> = [
        WsServerMessage.cases.Hello.make({
          playlists: [playlist],
          user,
          syncCursor: 10,
          queue,
          environmentId: "env_1",
          capabilities: {
            environmentId: "env_1",
            name: "Server",
            kind: "remote",
            version: "1.0.0",
            features: {
              streaming: true,
              transcode: false,
              liveSync: true,
              acquisition: false,
              recognition: true,
              sonicRadio: false,
              scan: true,
              openSubsonic: false,
            },
          },
        }),
        WsServerMessage.cases.Hello.make({
          user,
          syncCursor: 0,
          queue,
        }),
        WsServerMessage.cases.QueueUpdated.make({ queue }),
        WsServerMessage.cases.QueueStateUpdated.make({ state }),
        WsServerMessage.cases.LibraryUpdated.make({ syncCursor: 11 }),
        WsServerMessage.cases.PlaylistsUpdated.make({ playlists: [playlist] }),
        WsServerMessage.cases.FavoritesUpdated.make({
          favoritedAtMs: { trk_1: 100 },
          trackIds: [TrackId.make("trk_1")],
        }),
        WsServerMessage.cases.FavoritesUpdated.make({
          trackIds: [TrackId.make("trk_1")],
        }),
        WsServerMessage.cases.FavoriteToggled.make({
          trackId: TrackId.make("trk_1"),
          favorite: true,
          updatedAtMs: 1_796_880_000_000,
        }),
        WsServerMessage.cases.HistoryUpdated.make({ entry }),
        WsServerMessage.cases.MemoryRecorded.make({ memory }),
        WsServerMessage.cases.MemoryDeleted.make({ memoryId: memory.id }),
        WsServerMessage.cases.MemoriesUpdated.make({ memories: [memory] }),
        WsServerMessage.cases.Pong.make({ serverTimeMs: 1_796_880_000_000 }),
      ];

      for (const message of messages) {
        const schemaJson = yield* encodeWsServerMessage(message);
        expect(JSON.stringify(message)).toBe(schemaJson);
        expect(yield* decodeWsServerMessage(JSON.parse(schemaJson))).toEqual(message);
      }
    }),
  );

  it.effect(
    "short-circuits unmatched publishes, skips stringify for typed RPC, and encodes once for multiple WS listeners",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const hub = yield* SyncHub.SyncHub;
          const userId = UserId.make("usr_fanout_target");
          const otherUserId = UserId.make("usr_fanout_other");
          const trackId = TrackId.make("trk_fanout");

          const originalStringify = JSON.stringify;
          let stringifyCalls = 0;
          JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
            stringifyCalls += 1;
            return originalStringify(...args);
          }) as typeof JSON.stringify;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              JSON.stringify = originalStringify;
            }),
          );

          // 0 subscribers: no stringify
          yield* hub.publishFavorites(userId, [trackId]);
          expect(stringifyCalls).toBe(0);

          // Unmatched subscriber: no stringify
          const otherStream = yield* hub.subscribeForUser(otherUserId);
          yield* hub.publishFavorites(userId, [trackId]);
          expect(stringifyCalls).toBe(0);
          void otherStream;

          // Typed RPC subscriber only: delivers object directly with 0 stringify calls
          const typedStream = yield* hub.subscribeMessagesForUser(userId);
          yield* hub.publishFavoriteToggled(userId, trackId, true, 42);
          expect(stringifyCalls).toBe(0);
          const typedMessages = yield* typedStream.pipe(Stream.take(1), Stream.runCollect);
          expect(typedMessages[0]).toEqual({
            _tag: "FavoriteToggled",
            trackId,
            favorite: true,
            updatedAtMs: 42,
          });

          // 2 raw WS subscribers + 1 typed RPC subscriber: stringify called exactly once
          const wsA = yield* hub.subscribeForUser(userId);
          const wsB = yield* hub.subscribeForUser(userId);
          yield* hub.publishFavorites(userId, [trackId]);
          expect(stringifyCalls).toBe(1);

          const [aMsgs, bMsgs, tMsgs] = yield* Effect.all([
            wsA.pipe(Stream.take(1), Stream.runCollect),
            wsB.pipe(Stream.take(1), Stream.runCollect),
            typedStream.pipe(Stream.take(1), Stream.runCollect),
          ]);
          expect(aMsgs[0]).toBe(bMsgs[0]);
          expect(tMsgs[0]).toEqual(yield* decodeWsServerMessage(JSON.parse(aMsgs[0]!)));
        }).pipe(Effect.provide(SyncHub.layer)),
      ),
  );
});

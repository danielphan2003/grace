import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  decodeDurableEvent,
  decodeEnvironmentCapabilities,
  decodeHealthResponse,
  decodeLyricsDocument,
  decodeMutationEnvelope,
  decodeMobileExchangeRequest,
  decodeMobilePairResponse,
  decodeSyncDeltaResponse,
  decodeSyncEvent,
  decodeTrack,
  decodeWsServerMessage,
  decodeWsTicketResponse,
  TrackId,
} from "./index.ts";

describe("@grace/contracts", () => {
  it.effect("decodes valid track, health, and karaoke lyrics payloads", () =>
    Effect.gen(function* () {
      const track = yield* decodeTrack({
        id: "trk_01",
        title: "Grace Note",
        artist: "Erid Ensemble",
        album: "Tau Ceti Sessions",
        trackNumber: 1,
        durationMs: 245_000,
        sizeBytes: 31_457_280,
        sampleRateHz: 44_100,
        bitDepth: 16,
        codec: "flac",
        replayGainTrackDb: -6.2,
        hasLyrics: true,
        updatedAtMs: 1_796_880_000_000,
      });

      expect(track.id).toBe(TrackId.make("trk_01"));
      expect(track.codec).toBe("flac");

      const health = yield* decodeHealthResponse({
        status: "ok",
        service: "grace-server",
        version: "0.1.0",
        runtime: "bun",
        sqliteWal: true,
        fts5Enabled: true,
        incrementalVacuumEnabled: true,
        syncCursor: 4,
      });

      expect(health.sqliteWal).toBe(true);
      expect(health.fts5Enabled).toBe(true);

      const lyrics = yield* decodeLyricsDocument({
        trackId: "trk_01",
        format: "ttml",
        language: "ja",
        lines: [
          {
            startMs: 500,
            endMs: 2_500,
            text: "星を聴く",
            romanization: "hoshi o kiku",
            translation: "listening to the stars",
            voice: "lead",
            words: [
              { startMs: 500, endMs: 1_200, text: "星を", romanization: "hoshi o" },
              { startMs: 1_200, endMs: 2_500, text: "聴く", romanization: "kiku" },
            ],
          },
        ],
      });

      expect(lyrics.lines).toHaveLength(1);
      expect(lyrics.lines[0]?.words).toHaveLength(2);

      const favMsg = yield* decodeWsServerMessage({
        _tag: "FavoritesUpdated",
        trackIds: ["trk_01"],
      });
      expect(favMsg._tag).toBe("FavoritesUpdated");

      const delta = yield* decodeSyncDeltaResponse({
        fromCursor: 0,
        cursor: 2,
        hasMore: false,
        upsertedTracks: [],
        removedTrackIds: [],
        serverMaxCursor: 5,
      });
      expect(delta.serverMaxCursor).toBe(5);

      const exchange = yield* decodeMobileExchangeRequest({
        code: "abc",
        codeVerifier: "verifier_123",
        state: "state_xyz",
      });
      expect(exchange.codeVerifier).toBe("verifier_123");
      expect(exchange.state).toBe("state_xyz");

      const wsTicket = yield* decodeWsTicketResponse({
        ticket: "tkt_123",
        expiresAtMs: 1_796_880_060_000,
      });
      expect(wsTicket.ticket).toBe("tkt_123");

      const pair = yield* decodeMobilePairResponse({
        code: "pair_123",
        expiresAtMs: 1_796_880_120_000,
        pairUri: "grace://pair?server=https%3A%2F%2Fgrace.c-137.me&code=pair_123",
      });
      expect(pair.code).toBe("pair_123");
    }),
  );

  it.effect("decodes versioned mutations and durable library events", () =>
    Effect.gen(function* () {
      const mutation = yield* decodeMutationEnvelope({
        version: 1,
        mutationId: "mutation-01",
        userId: "user-01",
        issuedAtMs: 1_796_880_000_000,
        mutation: {
          _tag: "Queue",
          mutation: {
            _tag: "ReplaceQueue",
            input: {
              trackIds: ["trk_01", "trk_02"],
              currentIndex: 0,
              positionMs: 12_500,
              isPlaying: true,
            },
          },
        },
      });

      expect(mutation.version).toBe(1);
      expect(mutation.mutation._tag).toBe("Queue");

      const favoriteMutation = yield* decodeMutationEnvelope({
        version: 1,
        mutationId: "mutation-02",
        userId: "user-01",
        issuedAtMs: 1_796_880_000_001,
        mutation: {
          _tag: "Favorite",
          mutation: {
            _tag: "SetFavorite",
            trackId: "trk_02",
            favorite: true,
          },
        },
      });
      expect(favoriteMutation.mutation._tag).toBe("Favorite");

      const favoriteEvent = yield* decodeDurableEvent({
        _tag: "FavoritesChanged",
        cursor: 7,
        userId: "user-01",
        trackIds: ["trk_01", "trk_02"],
      });
      expect(favoriteEvent.cursor).toBe(7);
      if (favoriteEvent._tag === "FavoritesChanged") {
        expect(favoriteEvent.trackIds).toEqual([TrackId.make("trk_01"), TrackId.make("trk_02")]);
      }

      const queueEvent = yield* decodeSyncEvent({
        _tag: "QueueChanged",
        cursor: 8,
        queue: {
          userId: "user-01",
          trackIds: ["trk_01"],
          currentIndex: 0,
          positionMs: 12_500,
          isPlaying: true,
          revision: 3,
          updatedAtMs: 1_796_880_000_000,
        },
      });
      if (queueEvent._tag === "QueueChanged") {
        expect(queueEvent.queue.revision).toBe(3);
      }
    }),
  );

  it.effect("decodes EnvironmentCapabilities and Hello frames with and without capabilities", () =>
    Effect.gen(function* () {
      const capabilities = yield* decodeEnvironmentCapabilities({
        environmentId: "env_1234",
        name: "supercomputer",
        kind: "remote",
        version: "0.1.0",
        features: {
          streaming: true,
          transcode: true,
          liveSync: true,
          acquisition: true,
          sonicRadio: false,
          scan: true,
          openSubsonic: true,
        },
      });
      expect(capabilities.environmentId).toBe("env_1234");
      expect(capabilities.kind).toBe("remote");
      expect(capabilities.features.acquisition).toBe(true);
      expect(capabilities.features.sonicRadio).toBe(false);
      expect(capabilities.relay).toBeUndefined();

      const relayedCapabilities = yield* decodeEnvironmentCapabilities({
        environmentId: "env_relay",
        name: "supercomputer (relayed)",
        kind: "remote",
        version: "0.1.0",
        features: {
          streaming: true,
          transcode: true,
          liveSync: true,
          acquisition: true,
          sonicRadio: false,
          scan: true,
          openSubsonic: true,
        },
        relay: {
          relayUrl: "https://relay.c-137.me",
          nodeId: "node_supercomputer",
        },
      });
      expect(relayedCapabilities.relay).toEqual({
        relayUrl: "https://relay.c-137.me",
        nodeId: "node_supercomputer",
      });

      const baseHelloPayload = {
        _tag: "Hello",
        user: {
          id: "usr_01",
          username: "danie",
          displayName: "Daniel",
          role: "admin",
        },
        syncCursor: 4,
        queue: {
          userId: "usr_01",
          trackIds: [],
          currentIndex: -1,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 1_796_880_000_000,
        },
      };

      const legacyHello = yield* decodeWsServerMessage(baseHelloPayload);
      expect(legacyHello._tag).toBe("Hello");
      if (legacyHello._tag === "Hello") {
        expect(legacyHello.environmentId).toBeUndefined();
        expect(legacyHello.capabilities).toBeUndefined();
      }

      const fullHello = yield* decodeWsServerMessage({
        ...baseHelloPayload,
        environmentId: "env_1234",
        capabilities,
      });
      expect(fullHello._tag).toBe("Hello");
      if (fullHello._tag === "Hello") {
        expect(fullHello.environmentId).toBe("env_1234");
        expect(fullHello.capabilities?.name).toBe("supercomputer");
      }
    }),
  );
});

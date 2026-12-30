import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  base64UrlToBytes,
  buildRelayVirtualServerUrl,
  bytesToBase64Url,
  deriveRelayKeys,
  encodeLengthPrefixedFrame,
  encodeTrackRef,
  encryptRelayFrame,
  foldSearchText,
  generateRelayKey,
  LOCAL_ENVIRONMENT_ID,
  mergeEnvironmentLibraries,
  RELAY_HEADER_CLIENT_AUTH,
  scopedStorageKey,
  STORAGE_KEY_LINKED_ENVIRONMENTS,
  utf8Decode,
  utf8Encode,
  type GraceFetchFn,
  type RelayConfig,
  type RelayHttpRequestEnvelope,
} from "./index.ts";
import type { GraceAudioHost } from "./host.ts";
import { CatalogPersistence } from "./catalogPersistence.ts";
import { decryptRelayFrameAsync } from "./relayCrypto.ts";
import { GraceClientStore } from "./store.ts";
import { makeStorage, makeTrack } from "./test-utils.ts";
import {
  flushMicrotasks,
  jsonResponse,
  makeAudioSnapshot,
  makeStatsPayload,
  makeStatsResponse,
  makeSyncPayload,
  makeSyncResponse,
  makeCapabilitiesPayload,
  makeCapabilitiesResponse,
  makeFakeAudio,
  sampleTrack,
} from "./store-test-helpers.ts";

describe("GraceClientStore sync", () => {
  it("auto-recovers from offline mode and re-syncs once the server is reachable again", async () => {
    vi.useFakeTimers();
    const storage = makeStorage();
    const audio = makeFakeAudio();
    let online = false;
    let wsCreatedCount = 0;
    let syncCalls = 0;

    try {
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        createWebSocket: () => {
          wsCreatedCount += 1;
          return {
            addEventListener: () => {},
            close: () => {},
          };
        },
        fetch: async (url) => {
          if (!online) {
            throw new Error("Network unreachable");
          }
          if (url.includes("/api/auth/ws-ticket")) {
            return jsonResponse({ ticket: "tkt_recover", expiresAtMs: 600_000 });
          }
          if (url.includes("/api/sync?")) {
            syncCalls += 1;
            return makeSyncResponse([sampleTrack]);
          }
          if (url.includes("/api/favorites"))
            return jsonResponse({ trackIds: [], favoritedAtMs: {} });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) {
            return makeStatsResponse();
          }
          return jsonResponse({});
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
      await vi.advanceTimersByTimeAsync(10);
      expect(store.getSnapshot().syncStatus).toBe("offline");

      // Server comes back online; advancing past the 1s reconnect delay recovers automatically.
      online = true;
      await vi.advanceTimersByTimeAsync(1_500);

      expect(wsCreatedCount).toBeGreaterThanOrEqual(1);
      expect(syncCalls).toBeGreaterThan(0);
      expect(store.getSnapshot().syncStatus).toBe("live");
      expect(store.getSnapshot().statusMessage).toBeNull();
      expect(store.getSnapshot().tracks).toHaveLength(1);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("syncs /api/queue across devices and switches On Demand YouTube audio candidates", async () => {
    vi.useFakeTimers();
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const trackB: Track = { ...sampleTrack, id: "trk_2" as TrackId, title: "Houdini" };
    const wsMessageHandlers: Array<(event: { readonly data?: unknown }) => void> = [];
    const putQueues: Array<unknown> = [];

    try {
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        createWebSocket: () => ({
          addEventListener: (type, listener) => {
            if (type === "message") wsMessageHandlers.push(listener);
          },
          close: () => {},
        }),
        fetch: async (url, init) => {
          if (url.includes("/api/auth/ws-ticket"))
            return jsonResponse({ ticket: "tkt_q", expiresAtMs: 600_000 });
          if (url.includes("/api/sync?")) {
            return makeSyncResponse([sampleTrack, trackB]);
          }
          if (url.includes("/api/favorites"))
            return jsonResponse({ trackIds: [], favoritedAtMs: {} });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) {
            return makeStatsResponse({ trackCount: 2 });
          }
          if (url.endsWith("/api/queue") && init?.method === "PUT") {
            const body = JSON.parse(String(init.body ?? "{}"));
            putQueues.push(body);
            return jsonResponse({
              userId: "usr_1",
              ...body,
              revision: 2,
              membershipRevision: 2,
              updatedAtMs: 1000,
            });
          }
          if (url.endsWith("/api/queue")) {
            return jsonResponse({
              userId: "usr_1",
              trackIds: [sampleTrack.id, trackB.id],
              currentIndex: 1,
              positionMs: 12_000,
              isPlaying: false,
              revision: 1,
              membershipRevision: 1,
              updatedAtMs: 900,
            });
          }
          if (url.includes("/api/discovery/youtube/match")) {
            return jsonResponse({
              best: {
                id: "vid_1",
                title: "Official Audio",
                channel: "Artist",
                durationMs: 200_000,
              },
              candidates: [
                { id: "vid_1", title: "Official Audio", channel: "Artist", durationMs: 200_000 },
                { id: "vid_2", title: "Live Session", channel: "Session", durationMs: 205_000 },
              ],
            });
          }
          if (url.includes("/api/discovery/upgrade")) {
            return jsonResponse({
              status: "no_match",
              trackId: "od_test",
              artist: "Artist",
              title: "Title",
              album: "Album",
              durationMs: 1000,
              updatedAtMs: 1,
            });
          }
          return jsonResponse({});
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
      await vi.advanceTimersByTimeAsync(20);

      // Remote queue from syncAll applied while paused.
      expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([sampleTrack.id, trackB.id]);
      expect(store.getSnapshot().queueIndex).toBe(1);

      // Local edit pushes debounced PUT /api/queue.
      store.playQueue([sampleTrack], 0, "Songs", false);
      await vi.advanceTimersByTimeAsync(350);
      expect(putQueues.length).toBe(1);

      // Incoming WS QueueUpdated with higher revision updates paused client.
      for (const handler of wsMessageHandlers) {
        handler({
          data: JSON.stringify({
            _tag: "QueueUpdated",
            queue: {
              userId: "usr_1",
              trackIds: [trackB.id, sampleTrack.id],
              currentIndex: 0,
              positionMs: 5_000,
              isPlaying: false,
              revision: 5,
              membershipRevision: 5,
              updatedAtMs: 2000,
            },
          }),
        });
      }
      expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([trackB.id, sampleTrack.id]);
      expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);

      // On Demand candidate selection switches active stream URL immediately.
      const odTrack: Track = {
        ...sampleTrack,
        id: "od_999" as TrackId,
        codec: "opus",
        sizeBytes: 0,
      };
      store.playQueue([odTrack], 0, "On Demand", true);
      await store.loadOnDemandCandidates(odTrack);
      expect(store.getSnapshot().onDemand["od_999"]?.youtubeCandidates).toHaveLength(2);
      await store.selectOnDemandCandidate(odTrack.id, "vid_2");
      expect(audio.getQueue()[0]?.streamUrl).toBe(
        "https://grace.c-137.me/api/discovery/youtube/vid_2/stream",
      );
      expect(store.getSnapshot().onDemand["od_999"]?.durationMs).toBe(205_000);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pushes only queue entries available on the primary server, including matching on-demand tracks", async () => {
    vi.useFakeTimers();
    try {
      const storage = makeStorage();
      const audio = makeFakeAudio();
      const putQueues: Array<{ readonly trackIds: Array<string>; readonly currentIndex: number }> =
        [];
      const odMissing: Track = {
        ...sampleTrack,
        id: "od_missing" as TrackId,
        codec: "opus",
        sizeBytes: 0,
      };
      const odPresent: Track = {
        ...sampleTrack,
        id: "od_present" as TrackId,
        codec: "opus",
        sizeBytes: 0,
      };
      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        fetch: async (url, init) => {
          if (url.endsWith("/api/queue") && init?.method === "PUT") {
            const body = JSON.parse(String(init.body)) as {
              readonly trackIds: Array<string>;
              readonly currentIndex: number;
            };
            putQueues.push(body);
            return jsonResponse({
              userId: "usr_1",
              trackIds: body.trackIds,
              currentIndex: body.currentIndex,
              positionMs: 0,
              isPlaying: false,
              revision: 1,
              membershipRevision: 1,
              updatedAtMs: 1,
            });
          }
          if (url.includes("/api/sync?")) {
            return makeSyncResponse([sampleTrack, odPresent], { cursor: 1 });
          }
          if (url.includes("/api/favorites"))
            return jsonResponse({ trackIds: [], favoritedAtMs: {} });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: 2 });
          if (url.endsWith("/api/queue")) return jsonResponse(null, 404);
          return jsonResponse({}, 404);
        },
      });
      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
      await store.syncAll();

      store.playQueue([sampleTrack, odMissing, odPresent], 0, "Mixed", false);
      await vi.advanceTimersByTimeAsync(350);

      expect(putQueues).toHaveLength(1);
      expect(putQueues[0]?.trackIds).toEqual([sampleTrack.id, odPresent.id]);
      expect(putQueues[0]?.currentIndex).toBe(0);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores WS QueueStateUpdated echoes while buffering or during an in-flight PATCH", async () => {
    vi.useFakeTimers();
    const storage = makeStorage();
    const seekCalls: Array<{ index: number; pos: number; autoPlay: boolean }> = [];
    const fake = makeFakeAudio();
    const audio: GraceAudioHost = {
      ...fake.host,
      seekToIndex: (index, pos, autoPlay) => {
        seekCalls.push({ index, pos, autoPlay });
      },
    };

    const trackA: Track = { ...sampleTrack, id: "trk_a" as TrackId, title: "Die for you" };
    const trackB: Track = { ...sampleTrack, id: "trk_b" as TrackId, title: "Moral of the Story" };
    const wsMessageHandlers: Array<(event: { readonly data?: unknown }) => void> = [];
    let resolvePatch!: () => void;
    const patchGate = new Promise<void>((resolve) => {
      resolvePatch = resolve;
    });

    try {
      const store = new GraceClientStore({
        storage,
        audio,
        createWebSocket: () => ({
          addEventListener: (type, listener) => {
            if (type === "message") wsMessageHandlers.push(listener);
          },
          close: () => {},
        }),
        fetch: async (url, init) => {
          if (url.includes("/api/auth/ws-ticket"))
            return jsonResponse({ ticket: "tkt_echo", expiresAtMs: 600_000 });
          if (url.includes("/api/sync?")) {
            return makeSyncResponse([trackA, trackB]);
          }
          if (url.includes("/api/favorites"))
            return jsonResponse({ trackIds: [], favoritedAtMs: {} });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) {
            return makeStatsResponse({ trackCount: 2 });
          }
          if (url.endsWith("/api/queue") && init?.method === "PUT") {
            return jsonResponse({
              userId: "usr_1",
              trackIds: [trackA.id, trackB.id],
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
              revision: 1,
              membershipRevision: 1,
              updatedAtMs: 1000,
            });
          }
          if (url.endsWith("/api/queue")) {
            return jsonResponse({
              userId: "usr_1",
              trackIds: [trackA.id, trackB.id],
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
              revision: 1,
              membershipRevision: 1,
              updatedAtMs: 1000,
            });
          }
          if (url.endsWith("/api/queue/state") && init?.method === "PATCH") {
            await patchGate;
            return jsonResponse({
              userId: "usr_1",
              currentIndex: 1,
              positionMs: 0,
              isPlaying: false,
              revision: 2,
              membershipRevision: 1,
              updatedAtMs: 2000,
            });
          }
          return jsonResponse({});
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_echo" });
      await vi.advanceTimersByTimeAsync(20);
      seekCalls.length = 0;

      // Transition to trackA in buffering state (isPlaying=false, isBuffering=true).
      fake.emitSnapshot(
        makeAudioSnapshot({
          isBuffering: true,
          durationMs: trackA.durationMs,
          currentIndex: 0,
          activeTrackId: trackA.id,
        }),
      );

      // Incoming WS QueueStateUpdated pointing to trackB while buffering must NOT yank or pause.
      for (const h of wsMessageHandlers) {
        h({
          data: JSON.stringify({
            _tag: "QueueStateUpdated",
            state: {
              userId: "usr_1",
              currentIndex: 1,
              positionMs: 0,
              isPlaying: false,
              revision: 2,
              membershipRevision: 1,
              updatedAtMs: 1500,
            },
          }),
        });
      }
      expect(seekCalls).toHaveLength(0);
      expect(store.getSnapshot().currentTrack?.id).toBe(trackA.id);

      // Transient audio retry states (isPlaying=false, isBuffering=false) must also not be
      // hijacked or paused by incoming WS QueueStateUpdated or QueueUpdated events.
      const retryErrors = [
        "Reconnecting...",
        "Waiting for connection...",
        "Retrying playback...",
      ];
      for (const [idx, retryError] of retryErrors.entries()) {
        fake.emitSnapshot(
          makeAudioSnapshot({
            isPlaying: false,
            isBuffering: false,
            durationMs: trackA.durationMs,
            currentIndex: 0,
            activeTrackId: trackA.id,
            error: retryError,
          }),
        );
        for (const h of wsMessageHandlers) {
          h({
            data: JSON.stringify({
              _tag: "QueueStateUpdated",
              state: {
                userId: "usr_1",
                currentIndex: 1,
                positionMs: 0,
                isPlaying: false,
                revision: 3 + idx,
                membershipRevision: 1,
                updatedAtMs: 1600 + idx,
              },
            }),
          });
        }
        expect(seekCalls).toHaveLength(0);
        expect(store.getSnapshot().currentTrack?.id).toBe(trackA.id);
      }

      // Incoming WS QueueUpdated with the active track missing must not clear or stop playback
      // while reconnecting.
      for (const h of wsMessageHandlers) {
        h({
          data: JSON.stringify({
            _tag: "QueueUpdated",
            queue: {
              userId: "usr_1",
              trackIds: [trackB.id],
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
              revision: 6,
              membershipRevision: 2,
              updatedAtMs: 1700,
            },
          }),
        });
      }
      expect(seekCalls).toHaveLength(0);
      expect(store.getSnapshot().currentTrack?.id).toBe(trackA.id);

      // Even when not buffering, a WS echo arriving while our own PATCH is in flight must not yank.
      fake.emitSnapshot(
        makeAudioSnapshot({
          durationMs: trackB.durationMs,
          currentIndex: 1,
          activeTrackId: trackB.id,
        }),
      );
      await vi.advanceTimersByTimeAsync(1_050);
      for (const h of wsMessageHandlers) {
        h({
          data: JSON.stringify({
            _tag: "QueueStateUpdated",
            state: {
              userId: "usr_1",
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
              revision: 7,
              membershipRevision: 2,
              updatedAtMs: 2500,
            },
          }),
        });
      }
      expect(seekCalls).toHaveLength(0);
      expect(store.getSnapshot().currentTrack?.id).toBe(trackB.id);

      resolvePatch();
      await vi.advanceTimersByTimeAsync(10);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("pairs, probes, syncs, and receives encrypted live WS events for a relayed environment", async () => {
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const e2eeKey = generateRelayKey((len) => new Uint8Array(len).fill(0x2a));
    const relay: RelayConfig = {
      relayUrl: "https://relay.c-137.me",
      nodeId: "node_supercomputer",
      e2eeKey,
    };
    const keys = deriveRelayKeys(e2eeKey);
    const virtualUrl = buildRelayVirtualServerUrl(relay.nodeId);
    const tunneledPaths: Array<string> = [];
    const wsUrls: Array<string> = [];
    const wsSentFrames: Array<string> = [];
    const wsMessageListeners: Array<(ev: { readonly data?: unknown }) => void> = [];
    let resolveWsSent!: () => void;
    const wsSent = new Promise<void>((resolve) => {
      resolveWsSent = resolve;
    });

    const encodeTunnelJson = (status: number, body: unknown): Uint8Array<ArrayBuffer> => {
      const rand = (len: number) => new Uint8Array(len).fill(0x17);
      const head = encodeLengthPrefixedFrame(
        encryptRelayFrame(
          keys.encKey,
          utf8Encode(JSON.stringify({ status, headers: { "content-type": "application/json" } })),
          "res-head",
          undefined,
          rand,
        ),
      );
      const chunk0 = encodeLengthPrefixedFrame(
        encryptRelayFrame(
          keys.encKey,
          utf8Encode(JSON.stringify(body)),
          "res-chunk:0",
          undefined,
          rand,
        ),
      );
      const eof = encodeLengthPrefixedFrame(
        encryptRelayFrame(keys.encKey, new Uint8Array(0), "res-chunk:1", undefined, rand),
      );
      const out = new Uint8Array(head.length + chunk0.length + eof.length);
      out.set(head, 0);
      out.set(chunk0, head.length);
      out.set(eof, head.length + chunk0.length);
      return out;
    };

    const relayedTrack: Track = {
      ...sampleTrack,
      id: "trk_relayed_1" as TrackId,
      title: "Relayed Note",
      coverHash: "cov_relay",
    };
    let serverCursor = 1;

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      createWebSocket: (url) => {
        wsUrls.push(url);
        return {
          readyState: 1,
          addEventListener: (type, listener) => {
            if (type === "message") wsMessageListeners.push(listener);
          },
          send: (data: string | Uint8Array) => {
            wsSentFrames.push(String(data));
            resolveWsSent();
          },
          close: () => {},
        };
      },
      fetch: async (url, init) => {
        if (url !== "https://relay.c-137.me/api/relay/tunnel/node_supercomputer") {
          throw new Error(`Unexpected direct fetch to ${url}`);
        }
        expect(init?.headers?.[RELAY_HEADER_CLIENT_AUTH]).toBe(keys.clientAuthProof);
        const envelope = JSON.parse(
          utf8Decode(await decryptRelayFrameAsync(keys.encKey, init?.body as Uint8Array, "req")),
        ) as RelayHttpRequestEnvelope;
        tunneledPaths.push(`${envelope.method} ${envelope.path}`);

        let payload: Uint8Array<ArrayBuffer>;
        if (envelope.path === "/api/auth/mobile-exchange") {
          payload = encodeTunnelJson(200, {
            token: "tok_relayed",
            id: "tok_relayed",
            label: "Device",
            user: { id: "danie", username: "danie", displayName: "Daniel", role: "member" },
          });
        } else if (envelope.path === "/api/capabilities") {
          payload = encodeTunnelJson(
            200,
            makeCapabilitiesPayload(
              "env_super",
              "supercomputer",
              { acquisition: true, openSubsonic: true },
              { relay: { relayUrl: relay.relayUrl, nodeId: relay.nodeId } },
            ),
          );
        } else if (envelope.path.startsWith("/api/sync?")) {
          payload = encodeTunnelJson(
            200,
            makeSyncPayload(
              serverCursor === 1
                ? [relayedTrack]
                : [
                    relayedTrack,
                    { ...relayedTrack, id: "trk_relayed_2" as TrackId, title: "Relayed Two" },
                  ],
              { cursor: serverCursor },
            ),
          );
        } else if (envelope.path === "/api/favorites") {
          payload = encodeTunnelJson(200, { trackIds: ["trk_relayed_1"], favoritedAtMs: {} });
        } else if (envelope.path.startsWith("/api/history")) {
          payload = encodeTunnelJson(200, { entries: [] });
        } else if (envelope.path === "/api/stats") {
          payload = encodeTunnelJson(
            200,
            makeStatsPayload({ trackCount: serverCursor, syncCursor: serverCursor }),
          );
        } else if (envelope.path === "/api/auth/ws-ticket") {
          payload = encodeTunnelJson(200, { ticket: "tkt_relay_ws", expiresAtMs: 600_000 });
        } else if (envelope.path === "/api/queue") {
          payload = encodeTunnelJson(404, { error: "empty" });
        } else {
          payload = encodeTunnelJson(404, { error: "not found" });
        }

        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () => "",
          arrayBuffer: async () => payload.buffer,
        };
      },
    });

    const probed = await store.probeServer("", relay);
    expect(probed.reachable).toBe(true);
    expect(probed.environmentId).toBe("env_super");
    expect(probed.capabilities.relay).toEqual({
      relayUrl: "https://relay.c-137.me",
      nodeId: "node_supercomputer",
    });

    const summary = await store.addEnvironmentWithPairCode(virtualUrl, "PAIR-R1", "Phone", relay);
    expect(summary.id).toBe("env_super");
    expect(summary.isRelayed).toBe(true);
    expect(summary.relayUrl).toBe("https://relay.c-137.me");
    expect(store.getLinkedEnvironments()).toHaveLength(1);
    expect(store.getLinkedEnvironments()[0]?.relay).toEqual(relay);

    await wsSent;
    expect(wsUrls.length).toBeGreaterThanOrEqual(1);
    expect(wsSentFrames.length).toBeGreaterThanOrEqual(1);
    expect(wsMessageListeners.length).toBeGreaterThanOrEqual(1);

    expect(tunneledPaths).toContain("POST /api/auth/mobile-exchange");
    expect(tunneledPaths).toContain("GET /api/capabilities");
    expect(tunneledPaths).toContain("POST /api/auth/ws-ticket");
    expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual(["trk_relayed_1"]);

    expect(wsUrls[0]).toBe(
      `wss://relay.c-137.me/api/relay/client/node_supercomputer?auth=${keys.clientAuthProof}`,
    );
    const firstWsRaw = wsSentFrames[0]!;
    const authPayload = JSON.parse(
      utf8Decode(await decryptRelayFrameAsync(keys.encKey, base64UrlToBytes(firstWsRaw), "ws-c2n")),
    ) as { readonly type: string; readonly ticket: string };
    expect(authPayload).toEqual({ type: "auth", ticket: "tkt_relay_ws" });

    serverCursor = 2;
    const encryptedUpdate = encryptRelayFrame(
      keys.encKey,
      utf8Encode(JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 2 })),
      "ws-n2c",
      undefined,
      (len) => new Uint8Array(len).fill(0x55),
    );
    for (const listener of wsMessageListeners) {
      listener({ data: bytesToBase64Url(encryptedUpdate) });
    }

    await store.syncAll();
    expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual(["trk_relayed_1", "trk_relayed_2"]);

    store.dispose();
  });

  it("suppresses store notifications for playing position-only ticks while updating clock and previous()", async () => {
    vi.useFakeTimers();
    const storage = makeStorage();
    const audio = makeFakeAudio();
    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async () => jsonResponse({}),
    });
    store.setLocalTracks([sampleTrack]);
    store.playQueue([sampleTrack], 0, "Songs", true);

    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 1_000,
        durationMs: sampleTrack.durationMs,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
      }),
    );

    let storeNotifies = 0;
    let clockNotifies = 0;
    const unsubStore = store.subscribe(() => {
      storeNotifies += 1;
    });
    const unsubClock = store.clock.subscribeClock("timeline")(() => {
      clockNotifies += 1;
    });

    // Steady 250ms playing ticks should not fire store subscribers, only clock on second rollovers.
    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 1_250,
        durationMs: sampleTrack.durationMs,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
      }),
    );
    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 1_500,
        durationMs: sampleTrack.durationMs,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
      }),
    );
    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 2_050,
        durationMs: sampleTrack.durationMs,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
      }),
    );

    expect(storeNotifies).toBe(0);
    expect(clockNotifies).toBe(1);
    expect(store.getClockSnapshot().positionMs).toBe(2_050);

    // previous() still observes live latestAudioPositionMs > 3000 even without store re-emit.
    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 5_200,
        durationMs: sampleTrack.durationMs,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
      }),
    );
    expect(storeNotifies).toBe(0);
    store.previous();
    expect(audio.seeks).toContain(0);

    // Pause is a discrete change and emits immediately to store subscribers.
    audio.emitSnapshot(
      makeAudioSnapshot({
        positionMs: 5_200,
        durationMs: sampleTrack.durationMs,
        currentIndex: 0,
        activeTrackId: sampleTrack.id,
      }),
    );
    expect(storeNotifies).toBe(1);
    expect(store.getSnapshot().audio.isPlaying).toBe(false);
    expect(store.getSnapshot().audio.positionMs).toBe(5_200);

    // subscribeClock returns a referentially stable subscribe function per demand.
    expect(store.clock.subscribeClock("lyrics-line")).toBe(
      store.clock.subscribeClock("lyrics-line"),
    );

    unsubClock();
    unsubStore();
    store.dispose();
    vi.useRealTimers();
  });

  it("halts PlaybackClock wakeups, closes LiveSync after grace, and defers lyrics/prev-prewarm while backgrounded", async () => {
    vi.useFakeTimers();
    try {
      const storage = makeStorage();
      const audio = makeFakeAudio();
      const trackA: Track = { ...sampleTrack, id: "trk_a" as TrackId, title: "Alpha" };
      const trackB: Track = { ...sampleTrack, id: "trk_b" as TrackId, title: "Beta" };
      const trackC: Track = { ...sampleTrack, id: "trk_c" as TrackId, title: "Gamma" };

      let wsConnectCount = 0;
      let wsCloseCount = 0;
      let lyricsFetches = 0;
      let syncFetches = 0;
      const prewarmedPaths: Array<string> = [];

      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        liveHiddenGraceMs: 5_000,
        createWebSocket: () => {
          wsConnectCount += 1;
          const handlers = new Map<string, Array<(e: { readonly data?: unknown }) => void>>();
          return {
            addEventListener: (type, listener) => {
              const list = handlers.get(type) ?? [];
              list.push(listener);
              handlers.set(type, list);
            },
            close: () => {
              wsCloseCount += 1;
              for (const fn of handlers.get("close") ?? []) fn({});
            },
          };
        },
        fetch: async (url) => {
          if (url.includes("/api/auth/ws-ticket"))
            return jsonResponse({ ticket: "tkt_1", expiresAtMs: 600_000 });
          if (url.includes("/lyrics")) {
            lyricsFetches += 1;
            return jsonResponse({
              trackId: trackB.id,
              format: "lrc",
              lines: [{ startMs: 0, endMs: 4_000, text: "Line one", voice: "lead", words: [] }],
            });
          }
          if (url.includes("/prewarm")) {
            prewarmedPaths.push(url);
            return jsonResponse({ ok: true });
          }
          if (url.includes("/api/sync?")) {
            syncFetches += 1;
            return makeSyncResponse([trackA, trackB, trackC]);
          }
          if (url.includes("/api/favorites"))
            return jsonResponse({ trackIds: [], favoritedAtMs: {} });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) {
            return makeStatsResponse({ trackCount: 3 });
          }
          if (url.includes("/api/queue")) {
            return jsonResponse({
              userId: "usr_1",
              trackIds: [trackA.id],
              currentIndex: 0,
              positionMs: 0,
              isPlaying: false,
              revision: 2,
              membershipRevision: 2,
              updatedAtMs: 1,
            });
          }
          return jsonResponse({}, 404);
        },
      });

      store.setConnection({ serverUrl: "https://grace.c-137.me", token: "tok_test" });
      await store.connectLive();
      await vi.advanceTimersByTimeAsync(20);
      await flushMicrotasks();
      expect(wsConnectCount).toBeGreaterThanOrEqual(1);

      store.playQueue([trackA, trackB, trackC], 1, "Songs", true);
      audio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 12_950,
          durationMs: trackB.durationMs,
          currentIndex: 1,
          activeTrackId: trackB.id,
        }),
      );

      // Lyrics panel is closed, so remote lyrics must not have been fetched yet.
      expect(lyricsFetches).toBe(0);

      let timelineTicks = 0;
      const unsubTimeline = store.clock.subscribeClock("timeline")(() => {
        timelineTicks += 1;
      });

      // Background the app: PlaybackClock must stop firing completely even while playing.
      store.setAppVisible(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(timelineTicks).toBe(0);
      // LiveSync socket should have been closed after the 5s hidden grace window and not reconnected.
      expect(wsCloseCount).toBeGreaterThanOrEqual(1);
      expect(wsConnectCount).toBeGreaterThanOrEqual(1);

      // Background track transition must not fetch lyrics and must skip previous-track prewarm.
      prewarmedPaths.length = 0;
      audio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          durationMs: trackC.durationMs,
          currentIndex: 2,
          activeTrackId: trackC.id,
        }),
      );
      expect(lyricsFetches).toBe(0);
      expect(prewarmedPaths.some((u) => u.includes("trk_b"))).toBe(false);

      // Returning to foreground reconnects LiveSync, runs catch-up sync, and resumes timeline ticks.
      const syncBefore = syncFetches;
      store.setAppVisible(true);
      await vi.advanceTimersByTimeAsync(2_200);
      expect(wsConnectCount).toBeGreaterThanOrEqual(2);
      expect(syncFetches).toBeGreaterThan(syncBefore);
      expect(timelineTicks).toBeGreaterThan(0);

      // Opening lyrics while visible triggers the deferred lyrics fetch.
      store.setLyricsVisible(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(lyricsFetches).toBe(1);

      unsubTimeline();
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies incremental track deltas in sorted order and updates searchIndex for changed tracks", async () => {
    const storage = makeStorage({
      "grace.connection.v1": JSON.stringify({
        serverUrl: "https://grace.c-137.me",
        token: "tok_incremental",
      }),
    });
    const audio = makeFakeAudio();
    const makeSyncTrack = (id: string, title: string): Track => ({
      ...sampleTrack,
      id: id as TrackId,
      title,
      artist: "Artist",
      album: "Album",
    });
    const trackA = makeSyncTrack("trk_inc_a", "Alpha");
    const trackB = makeSyncTrack("trk_inc_b", "Bravo");
    const trackC = makeSyncTrack("trk_inc_c", "Charlie");
    const trackD = makeSyncTrack("trk_inc_d", "Delta");
    const trackE = makeSyncTrack("trk_inc_e", "Echo");
    const trackF = makeSyncTrack("trk_inc_f", "Foxtrot");
    const trackG = makeSyncTrack("trk_inc_g", "Golf");
    let phase = 0;

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      fetch: async (url) => {
        if (url.includes("/api/capabilities")) {
          return makeCapabilitiesResponse("env_inc", "Incremental");
        }
        if (url.includes("/api/sync?")) {
          if (phase === 0) {
            return makeSyncResponse([trackC, trackA, trackE, trackB, trackD], { cursor: 1 });
          }
          if (phase === 1) {
            return makeSyncResponse([trackF, { ...trackB, title: "Bravo Updated" }], {
              fromCursor: 1,
              cursor: 2,
              removedTrackIds: [trackD.id],
            });
          }
          if (phase === 2) {
            return makeSyncResponse([trackG], {
              fromCursor: 2,
              cursor: 3,
              removedTrackIds: [trackA.id],
            });
          }
          return makeSyncResponse([], { fromCursor: 3, cursor: 3 });
        }
        if (url.includes("/api/favorites"))
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) return makeStatsResponse();
        if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
        if (url.includes("/api/queue")) return jsonResponse({}, 404);
        return jsonResponse({}, 404);
      },
    });

    await store.syncAll();
    const envId = store.getSnapshot().primaryEnvironmentId!;
    expect(envId).toBe("env_inc");
    expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual([
      trackA.id,
      trackB.id,
      trackC.id,
      trackD.id,
      trackE.id,
    ]);
    const initialSearchIndex = store.getSnapshot().searchIndex;
    expect(initialSearchIndex.get(trackB.id)).toBe(
      foldSearchText(`${trackB.title} ${trackB.artist} ${trackB.album}`),
    );

    phase = 1;
    await store.syncEnvironment(envId);
    expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual([
      trackA.id,
      trackB.id,
      trackC.id,
      trackE.id,
      trackF.id,
    ]);
    expect(store.getSnapshot().searchIndex.get(trackB.id)).toBe(
      foldSearchText("Bravo Updated Artist Album"),
    );
    expect(store.getSnapshot().searchIndex.get(trackD.id)).toBeUndefined();
    expect(store.getSnapshot().searchIndex.get(trackF.id)).toBe(
      foldSearchText(`${trackF.title} ${trackF.artist} ${trackF.album}`),
    );
    expect(store.getSnapshot().searchIndex.get(trackC.id)).toBe(
      foldSearchText(`${trackC.title} ${trackC.artist} ${trackC.album}`),
    );

    phase = 2;
    await store.syncEnvironment(envId);
    expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual([
      trackB.id,
      trackC.id,
      trackE.id,
      trackF.id,
      trackG.id,
    ]);
    expect(store.getSnapshot().searchIndex.get(trackA.id)).toBeUndefined();

    phase = 3;
    await store.syncEnvironment(envId);
    expect(store.getSnapshot().tracks.map((t) => t.id)).toEqual([
      trackB.id,
      trackC.id,
      trackE.id,
      trackF.id,
      trackG.id,
    ]);
    store.dispose();
  });

  it("coalesces catalog persistence and flushes on demand, timer, and dispose", async () => {
    vi.useFakeTimers();
    try {
      const baseStorage = makeStorage({
        "grace.connection.v1": JSON.stringify({
          serverUrl: "https://grace.c-137.me",
          token: "tok_catalog",
        }),
      });
      const writeKeys: Array<string> = [];
      const storage = {
        getItem: (key: string) => baseStorage.getItem(key),
        setItem: (key: string, value: string) => {
          writeKeys.push(key);
          baseStorage.setItem(key, value);
        },
        removeItem: (key: string) => baseStorage.removeItem(key),
      };
      const audio = makeFakeAudio();
      const trackA: Track = { ...sampleTrack, id: "trk_cat_a" as TrackId, title: "Catalog A" };
      const trackB: Track = { ...sampleTrack, id: "trk_cat_b" as TrackId, title: "Catalog B" };
      let phase = 0;

      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        fetch: async (url) => {
          if (url.includes("/api/capabilities")) {
            return makeCapabilitiesResponse("env_cat", "Catalog");
          }
          if (url.includes("/api/sync?")) {
            if (phase === 0) return makeSyncResponse([trackA], { cursor: 1 });
            return makeSyncResponse([trackB], { fromCursor: 1, cursor: 2 });
          }
          if (url.includes("/api/favorites"))
            return jsonResponse({ trackIds: [], favoritedAtMs: {} });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) return makeStatsResponse();
          if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
          if (url.includes("/api/queue")) return jsonResponse({}, 404);
          return jsonResponse({}, 404);
        },
      });

      await store.syncAll();
      const envId = store.getSnapshot().primaryEnvironmentId!;
      expect(writeKeys.some((key) => key.includes("catalog"))).toBe(false);
      store.flushPersistence();
      expect(
        CatalogPersistence.restore(
          baseStorage,
          "grace.catalog.v1",
          "grace.cursor.v1",
          true,
        ).tracks.map((track) => track.id),
      ).toEqual([trackA.id]);
      expect(baseStorage.getItem("grace.catalog.v1")).toBeNull();
      const baseStorageSnapshot = () =>
        [...baseStorage.data.entries()]
          .filter(
            ([key]) => key.startsWith("grace.catalog.v1.base.") || key === "grace.catalog.v1.meta",
          )
          .sort(([left], [right]) => left.localeCompare(right));
      const baseBeforeDelta = baseStorageSnapshot();

      writeKeys.length = 0;
      phase = 1;
      await store.syncEnvironment(envId);
      expect(writeKeys.some((key) => key.includes("catalog"))).toBe(false);
      await vi.advanceTimersByTimeAsync(250);
      expect(writeKeys.some((key) => key.includes("catalog"))).toBe(true);
      expect(baseStorageSnapshot()).toEqual(baseBeforeDelta);
      const manifest = JSON.parse(baseStorage.getItem("grace.catalog.v1.delta") ?? "null") as {
        readonly version: number;
        readonly segments: ReadonlyArray<{ readonly index: number }>;
      } | null;
      expect(manifest?.version).toBe(3);
      expect(manifest?.segments.map((segment) => segment.index)).toEqual([0]);
      const restored = CatalogPersistence.restore(
        baseStorage,
        "grace.catalog.v1",
        "grace.cursor.v1",
        true,
      );
      expect(restored.tracks.map((track) => track.id)).toEqual([trackA.id, trackB.id]);
      expect(restored.cursor).toBe(2);

      writeKeys.length = 0;
      phase = 1;
      await store.syncEnvironment(envId);
      expect(writeKeys.some((key) => key.includes("catalog"))).toBe(false);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("updates favorites without rebuilding tracks, playlists, or environments", async () => {
    vi.useFakeTimers();
    const storage = makeStorage({
      "grace.connection.v1": JSON.stringify({
        serverUrl: "https://grace.c-137.me",
        token: "tok_fav_only",
      }),
    });
    const audio = makeFakeAudio();
    const wsMessageHandlers: Array<(event: { readonly data?: unknown }) => void> = [];
    const trackA: Track = { ...sampleTrack, id: "trk_fav_a" as TrackId, title: "Fav A" };
    const trackB: Track = { ...sampleTrack, id: "trk_fav_b" as TrackId, title: "Fav B" };

    const store = new GraceClientStore({
      storage,
      audio: audio.host,
      createWebSocket: () => ({
        addEventListener: (type, listener) => {
          if (type === "message") wsMessageHandlers.push(listener);
        },
        close: () => {},
      }),
      fetch: async (url) => {
        if (url.includes("/api/capabilities")) {
          return makeCapabilitiesResponse("env_fav", "Favorites");
        }
        if (url.includes("/api/auth/ws-ticket"))
          return jsonResponse({ ticket: "tkt_fav", expiresAtMs: 600_000 });
        if (url.includes("/api/sync?")) return makeSyncResponse([trackA, trackB], { cursor: 1 });
        if (url.includes("/api/favorites")) {
          return jsonResponse({ trackIds: [trackA.id], favoritedAtMs: { [trackA.id]: 1_000 } });
        }
        if (url.includes("/favorite")) return jsonResponse({ ok: true });
        if (url.includes("/api/history")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: 2 });
        if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
        if (url.includes("/api/queue")) return jsonResponse({}, 404);
        return jsonResponse({}, 404);
      },
    });

    await store.syncAll();
    await store.connectLive();
    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    const before = store.getSnapshot();
    expect(before.favoriteIds.has(trackA.id)).toBe(true);
    await store.toggleFavorite(trackB.id);
    const afterToggle = store.getSnapshot();
    expect(afterToggle.favoriteIds.has(trackB.id)).toBe(true);
    expect(afterToggle.tracks).toBe(before.tracks);
    expect(afterToggle.searchIndex).toBe(before.searchIndex);
    expect(afterToggle.playlists).toBe(before.playlists);
    expect(afterToggle.environments).toBe(before.environments);
    expect(afterToggle.memories).toBe(before.memories);

    for (const handler of wsMessageHandlers) {
      handler({
        data: JSON.stringify({
          _tag: "FavoriteToggled",
          trackId: trackA.id,
          favorite: false,
          updatedAtMs: 2_000,
        }),
      });
    }
    const afterWs = store.getSnapshot();
    expect(afterWs.favoriteIds.has(trackA.id)).toBe(false);
    expect(afterWs.favoriteIds.has(trackB.id)).toBe(true);
    expect(afterWs.tracks).toBe(before.tracks);
    expect(afterWs.searchIndex).toBe(before.searchIndex);
    expect(afterWs.playlists).toBe(before.playlists);
    expect(afterWs.environments).toBe(before.environments);
    expect(afterWs.memories).toBe(before.memories);
    store.dispose();
    vi.useRealTimers();
  });

  it("compares remote queue membership as a multiset while shuffle is active", async () => {
    vi.useFakeTimers();
    try {
      const storage = makeStorage({
        "grace.connection.v1": JSON.stringify({
          serverUrl: "https://grace.c-137.me",
          token: "tok_queue_multi",
        }),
      });
      const audio = makeFakeAudio();
      const wsMessageHandlers: Array<(event: { readonly data?: unknown }) => void> = [];
      const trackA: Track = { ...sampleTrack, id: "trk_qm_a" as TrackId, title: "Queue A" };
      const trackB: Track = { ...sampleTrack, id: "trk_qm_b" as TrackId, title: "Queue B" };
      const trackC: Track = { ...sampleTrack, id: "trk_qm_c" as TrackId, title: "Queue C" };

      const store = new GraceClientStore({
        storage,
        audio: audio.host,
        createWebSocket: () => ({
          addEventListener: (type, listener) => {
            if (type === "message") wsMessageHandlers.push(listener);
          },
          close: () => {},
        }),
        fetch: async (url, init) => {
          if (url.includes("/api/capabilities")) {
            return makeCapabilitiesResponse("env_qm", "Queue Multiset");
          }
          if (url.includes("/api/auth/ws-ticket"))
            return jsonResponse({ ticket: "tkt_qm", expiresAtMs: 600_000 });
          if (url.includes("/api/sync?")) {
            return makeSyncResponse([trackA, trackB, trackC], { cursor: 1 });
          }
          if (url.includes("/api/favorites"))
            return jsonResponse({ trackIds: [], favoritedAtMs: {} });
          if (url.includes("/api/history")) return jsonResponse({ entries: [] });
          if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: 3 });
          if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
          if (url.endsWith("/api/queue") && init?.method === "PUT") {
            const body = JSON.parse(String(init.body ?? "{}")) as {
              readonly trackIds: ReadonlyArray<TrackId>;
              readonly currentIndex: number;
              readonly positionMs: number;
              readonly isPlaying: boolean;
            };
            return jsonResponse({
              userId: "usr_1",
              ...body,
              revision: 1,
              membershipRevision: 1,
              updatedAtMs: 1_000,
            });
          }
          if (url.includes("/api/queue")) return jsonResponse({}, 404);
          return jsonResponse({}, 404);
        },
      });

      await store.syncAll();
      await store.connectLive();
      store.playShuffledQueue([trackA, trackA, trackB], "Queue", true);
      audio.emitSnapshot(
        makeAudioSnapshot({
          isPlaying: true,
          positionMs: 1_000,
          durationMs: trackA.durationMs,
          currentIndex: 0,
          activeTrackId: store.getSnapshot().queue[0]!.id,
        }),
      );
      await vi.advanceTimersByTimeAsync(350);
      const beforeQueue = store.getSnapshot().queue;
      expect(beforeQueue).toHaveLength(3);
      expect(store.getSnapshot().shuffle).toBe(true);

      const emitQueue = (revision: number, trackIds: ReadonlyArray<TrackId>) => {
        for (const handler of wsMessageHandlers) {
          handler({
            data: JSON.stringify({
              _tag: "QueueUpdated",
              queue: {
                userId: "usr_1",
                trackIds,
                currentIndex: 0,
                positionMs: 1_000,
                isPlaying: true,
                revision,
                membershipRevision: revision,
                updatedAtMs: revision,
              },
            }),
          });
        }
      };

      // Same multiset in a different order must keep the shuffled local queue untouched.
      emitQueue(5, [trackA.id, trackB.id, trackA.id]);
      expect(store.getSnapshot().queue).toBe(beforeQueue);

      // Different multiset replaces the queue.
      emitQueue(6, [trackA.id, trackB.id, trackC.id]);
      expect(store.getSnapshot().queue.map((t) => t.id)).toEqual([trackA.id, trackB.id, trackC.id]);
      expect(store.getSnapshot().shuffle).toBe(false);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("replays pending favorites and plays with bounded concurrency and persists once per batch", async () => {
    const tracks = Array.from({ length: 24 }, (_, index) => makeTrack(`trk_outbox_${index + 1}`));
    const pendingFavorites: Record<string, boolean> = {};
    for (const [index, item] of tracks.entries()) {
      pendingFavorites[item.id] = index % 2 === 0;
    }
    const pendingPlays = tracks.map((item, index) => ({
      trackId: item.id,
      positionMs: 1000 + index,
      playedAtMs: 1_796_880_000_000 + index,
    }));
    const rawStorage = makeStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: JSON.stringify([
        {
          id: "env_a",
          name: "env_a",
          serverUrl: "https://a.test",
          authKind: "bearer",
          token: "tok_a",
          addedAtMs: 1,
        },
      ]),
      "grace.pendingFavorites.v1": JSON.stringify(pendingFavorites),
      "grace.pendingPlays.v1": JSON.stringify(pendingPlays),
    });
    const pendingWrites = { favorites: 0, plays: 0 };
    const storage = {
      getItem: (key: string) => rawStorage.getItem(key),
      removeItem: (key: string) => rawStorage.removeItem(key),
      setItem: (key: string, value: string) => {
        if (key === "grace.pendingFavorites.v1") pendingWrites.favorites += 1;
        if (key === "grace.pendingPlays.v1") pendingWrites.plays += 1;
        rawStorage.setItem(key, value);
      },
    };
    let inFlight = 0;
    let maxInFlight = 0;
    const releases: Array<() => void> = [];
    const favoriteRequests: Array<{ readonly id: string; readonly favorite: boolean }> = [];
    const playRequests: Array<{
      readonly trackId: TrackId;
      readonly positionMs: number;
      readonly playedAtMs: number;
    }> = [];
    const serverFavorites = new Set<string>();
    const fetch: GraceFetchFn = async (url, init) => {
      const favoriteMatch = /\/api\/tracks\/([^/?]+)\/favorite(?:\?|$)/u.exec(url);
      if (favoriteMatch) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => releases.push(resolve));
        inFlight -= 1;
        const id = decodeURIComponent(favoriteMatch[1] ?? "");
        const favorite = init?.method === "PUT";
        if (favorite) serverFavorites.add(id);
        else serverFavorites.delete(id);
        favoriteRequests.push({ id, favorite });
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/history/play")) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => releases.push(resolve));
        inFlight -= 1;
        playRequests.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            readonly trackId: TrackId;
            readonly positionMs: number;
            readonly playedAtMs: number;
          },
        );
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/capabilities")) return makeCapabilitiesResponse("env_a", "env_a");
      if (url.includes("/api/sync?")) return makeSyncResponse(tracks, { cursor: 1 });
      if (url.includes("/api/favorites")) {
        return jsonResponse({ trackIds: [...serverFavorites], favoritedAtMs: {} });
      }
      if (url.includes("/api/history?")) return jsonResponse({ entries: [] });
      if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: tracks.length });
      return jsonResponse({}, 404);
    };
    const store = new GraceClientStore({ storage, audio: makeFakeAudio().host, fetch });
    const syncPromise = store.syncEnvironment("env_a");
    await flushMicrotasks(40);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(16);
    while (releases.length > 0) {
      releases.pop()!();
      await flushMicrotasks(40);
    }
    await syncPromise;
    expect(maxInFlight).toBeLessThanOrEqual(16);
    expect(favoriteRequests).toHaveLength(tracks.length);
    expect(playRequests).toHaveLength(tracks.length);
    expect(pendingWrites).toEqual({ favorites: 1, plays: 1 });
    expect(JSON.parse(rawStorage.getItem("grace.pendingFavorites.v1") ?? "{}")).toEqual({});
    expect(JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]")).toEqual([]);
    for (const request of favoriteRequests) {
      expect(request.favorite).toBe(pendingFavorites[request.id]);
    }
    const expectedFavoriteIds = tracks
      .filter((_, index) => index % 2 === 0)
      .map((item) => item.id)
      .sort();
    expect([...store.getSnapshot().favoriteIds].sort()).toEqual(expectedFavoriteIds);
    const expectedPlays = new Map(pendingPlays.map((play) => [play.trackId, play]));
    for (const request of playRequests) {
      expect(request.positionMs).toBe(expectedPlays.get(request.trackId)?.positionMs);
      expect(request.playedAtMs).toBe(expectedPlays.get(request.trackId)?.playedAtMs);
    }
    store.dispose();
  });

  it("retains failed pending favorites and plays for the next replay", async () => {
    const tracks = ["trk_fail_1", "trk_fail_2", "trk_fail_3", "trk_fail_4"].map((id) =>
      makeTrack(id),
    );
    const pendingFavorites = {
      trk_fail_1: true,
      trk_fail_2: false,
      trk_fail_3: true,
      trk_fail_4: false,
    };
    const pendingPlays = tracks.map((item, index) => ({
      trackId: item.id,
      positionMs: 500 + index,
      playedAtMs: 1_796_880_100_000 + index,
    }));
    const rawStorage = makeStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: JSON.stringify([
        {
          id: "env_a",
          name: "env_a",
          serverUrl: "https://a.test",
          authKind: "bearer",
          token: "tok_a",
          addedAtMs: 1,
        },
      ]),
      "grace.pendingFavorites.v1": JSON.stringify(pendingFavorites),
      "grace.pendingPlays.v1": JSON.stringify(pendingPlays),
    });
    let failFavoriteId = "trk_fail_2";
    let failPlayId = "trk_fail_3";
    const favoriteRequests: Array<string> = [];
    const playRequests: Array<{
      readonly trackId: TrackId;
      readonly positionMs: number;
      readonly playedAtMs: number;
    }> = [];
    const fetch: GraceFetchFn = async (url, init) => {
      const favoriteMatch = /\/api\/tracks\/([^/?]+)\/favorite(?:\?|$)/u.exec(url);
      if (favoriteMatch) {
        const id = decodeURIComponent(favoriteMatch[1] ?? "");
        if (id === failFavoriteId) return jsonResponse({ error: "failed" }, 503);
        favoriteRequests.push(`${init?.method ?? ""}:${id}`);
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/history/play")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          readonly trackId: TrackId;
          readonly positionMs: number;
          readonly playedAtMs: number;
        };
        if (body.trackId === failPlayId) return jsonResponse({ error: "failed" }, 503);
        playRequests.push(body);
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/capabilities")) return makeCapabilitiesResponse("env_a", "env_a");
      if (url.includes("/api/sync?")) return makeSyncResponse(tracks, { cursor: 1 });
      if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [], favoritedAtMs: {} });
      if (url.includes("/api/history?")) return jsonResponse({ entries: [] });
      if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: tracks.length });
      return jsonResponse({}, 404);
    };
    const store = new GraceClientStore({
      storage: rawStorage,
      audio: makeFakeAudio().host,
      fetch,
    });

    await store.syncEnvironment("env_a");
    expect(JSON.parse(rawStorage.getItem("grace.pendingFavorites.v1") ?? "{}")).toEqual({
      trk_fail_2: false,
    });
    expect(JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]")).toEqual([
      pendingPlays[2],
    ]);
    expect(favoriteRequests.sort()).toEqual([
      "DELETE:trk_fail_4",
      "PUT:trk_fail_1",
      "PUT:trk_fail_3",
    ]);
    expect(playRequests.map((play) => play.trackId).sort()).toEqual([
      "trk_fail_1",
      "trk_fail_2",
      "trk_fail_4",
    ]);

    failFavoriteId = "";
    failPlayId = "";
    favoriteRequests.length = 0;
    playRequests.length = 0;
    await store.syncEnvironment("env_a");
    expect(JSON.parse(rawStorage.getItem("grace.pendingFavorites.v1") ?? "{}")).toEqual({});
    expect(JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]")).toEqual([]);
    expect(favoriteRequests).toEqual(["DELETE:trk_fail_2"]);
    expect(playRequests).toHaveLength(1);
    expect(playRequests[0]).toMatchObject(pendingPlays[2]!);
    store.dispose();
  });

  it("keeps local cleanup and targetEnvId filtering during concurrent replay", async () => {
    const envBTrackId = encodeTrackRef("env_b", "trk_b1") as TrackId;
    const rawStorage = makeStorage({
      [STORAGE_KEY_LINKED_ENVIRONMENTS]: JSON.stringify([
        {
          id: "env_a",
          name: "env_a",
          serverUrl: "https://a.test",
          authKind: "bearer",
          token: "tok_a",
          addedAtMs: 1,
        },
        {
          id: "env_b",
          name: "env_b",
          serverUrl: "https://b.test",
          authKind: "bearer",
          token: "tok_b",
          addedAtMs: 2,
        },
      ]),
      "grace.pendingFavorites.v1": JSON.stringify({
        local_1: true,
        trk_a1: true,
        [envBTrackId]: true,
        trk_a2: false,
      }),
      "grace.pendingPlays.v1": JSON.stringify([
        { trackId: "local_1", positionMs: 1, playedAtMs: 10 },
        { trackId: "trk_a1", positionMs: 2, playedAtMs: 11 },
        { trackId: envBTrackId, positionMs: 3, playedAtMs: 12 },
        { trackId: "trk_a2", positionMs: 4, playedAtMs: 13 },
      ]),
    });
    const favoriteRequests: Array<string> = [];
    const playRequests: Array<{ readonly trackId: string; readonly playedAtMs?: number }> = [];
    const fetch: GraceFetchFn = async (url, init) => {
      const favoriteMatch = /\/api\/tracks\/([^/?]+)\/favorite(?:\?|$)/u.exec(url);
      if (favoriteMatch) {
        const id = decodeURIComponent(favoriteMatch[1] ?? "");
        favoriteRequests.push(`${init?.method ?? ""}:${id}`);
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/history/play")) {
        playRequests.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            readonly trackId: string;
            readonly playedAtMs?: number;
          },
        );
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/capabilities")) return makeCapabilitiesResponse("env_a", "env_a");
      if (url.includes("/api/sync?")) return makeSyncResponse([], { cursor: 1 });
      if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [], favoritedAtMs: {} });
      if (url.includes("/api/history?")) return jsonResponse({ entries: [] });
      if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: 0 });
      return jsonResponse({}, 404);
    };
    const store = new GraceClientStore({
      storage: rawStorage,
      audio: makeFakeAudio().host,
      fetch,
    });

    await store.syncEnvironment("env_a");
    expect(favoriteRequests.sort()).toEqual(["DELETE:trk_a2", "PUT:trk_a1"]);
    expect(playRequests.map((play) => play.trackId).sort()).toEqual(["trk_a1", "trk_a2"]);
    expect(JSON.parse(rawStorage.getItem("grace.pendingFavorites.v1") ?? "{}")).toEqual({
      [envBTrackId]: true,
    });
    expect(JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]")).toEqual([
      { trackId: envBTrackId, positionMs: 3, playedAtMs: 12 },
    ]);
    store.dispose();
  });

  it("assigns increasing playedAtMs to legacy pending plays without timestamps", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_796_880_000_000);
      const rawStorage = makeStorage({
        [STORAGE_KEY_LINKED_ENVIRONMENTS]: JSON.stringify([
          {
            id: "env_a",
            name: "env_a",
            serverUrl: "https://a.test",
            authKind: "bearer",
            token: "tok_a",
            addedAtMs: 1,
          },
        ]),
        "grace.pendingPlays.v1": JSON.stringify([
          { trackId: "trk_legacy_1", positionMs: 1 },
          { trackId: "trk_legacy_2", positionMs: 2 },
          { trackId: "trk_legacy_3", positionMs: 3 },
        ]),
      });
      const timestampsByTrack = new Map<string, number>();
      const fetch: GraceFetchFn = async (url, init) => {
        if (url.includes("/api/history/play")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            readonly trackId: string;
            readonly playedAtMs: number;
          };
          timestampsByTrack.set(body.trackId, body.playedAtMs);
          return jsonResponse({ ok: true });
        }
        if (url.includes("/api/capabilities")) return makeCapabilitiesResponse("env_a", "env_a");
        if (url.includes("/api/sync?")) return makeSyncResponse([], { cursor: 1 });
        if (url.includes("/api/favorites")) {
          return jsonResponse({ trackIds: [], favoritedAtMs: {} });
        }
        if (url.includes("/api/history?")) return jsonResponse({ entries: [] });
        if (url.includes("/api/stats")) return makeStatsResponse({ trackCount: 0 });
        return jsonResponse({}, 404);
      };
      const store = new GraceClientStore({
        storage: rawStorage,
        audio: makeFakeAudio().host,
        fetch,
      });
      await store.syncEnvironment("env_a");
      expect(timestampsByTrack.get("trk_legacy_1")).toBe(1_796_879_999_997);
      expect(timestampsByTrack.get("trk_legacy_2")).toBe(1_796_879_999_998);
      expect(timestampsByTrack.get("trk_legacy_3")).toBe(1_796_879_999_999);
      expect(JSON.parse(rawStorage.getItem("grace.pendingPlays.v1") ?? "[]")).toEqual([]);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches full naive rebuild under seeded randomized catalog, favorite, and queue operations", async () => {
    vi.useFakeTimers();
    try {
      const baseTime = 1_800_000_000_000;
      vi.setSystemTime(baseTime);
      const collator = new Intl.Collator(undefined, { sensitivity: "variant" });
      const compareTracks = (a: Track, b: Track): number => {
        const byTitle = collator.compare(a.title, b.title);
        if (byTitle !== 0) return byTitle;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      };
      const makeRng = (seed: number) => {
        let state = seed >>> 0;
        return (): number => {
          state = (state + 0x6d2b79f5) >>> 0;
          let t = state;
          t = Math.imul(t ^ (t >>> 15), t | 1);
          t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
          return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
        };
      };
      const titlePool = [
        "Café Del Mar",
        "Cafe Del Mar",
        "café  del mar",
        "東京",
        "東京 Live",
        "Alpha",
        "alpha",
        "Ångström",
        "Angstrom",
        "Œuvre",
        "Oeuvre",
        "Song 1",
        "Song 1",
        "Søren",
        "Soren",
      ];
      const artistPool = ["Énergy 52", "Energy 52", "宇多田ヒカル", "Utada", "Beyoncé", "Beyonce"];
      const albumPool = ["Classics", "Classics (Deluxe)", "海", "Sea", "Älp", "Alp"];
      const envUrl = (envId: string): string =>
        envId === "env_a" ? "https://a.test" : "https://b.test";
      const envForUrl = (url: string): string =>
        url.startsWith("https://a.test") ? "env_a" : "env_b";

      const runScenario = async (options: {
        readonly seed: number;
        readonly ops: number;
        readonly envIds: ReadonlyArray<"env_a" | "env_b">;
        readonly withLocal: boolean;
      }): Promise<void> => {
        const rng = makeRng(options.seed);
        const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(rng() * items.length)]!;
        interface DeltaPayload {
          readonly fromCursor: number;
          readonly cursor: number;
          readonly hasMore: boolean;
          readonly upsertedTracks: ReadonlyArray<Track>;
          readonly removedTrackIds: ReadonlyArray<TrackId>;
        }
        interface EnvModel {
          readonly id: string;
          readonly url: string;
          readonly tracks: Map<string, Track>;
          readonly favorites: Set<TrackId>;
          readonly favoriteAddedAtMs: Map<TrackId, number>;
          readonly deltas: Array<DeltaPayload>;
          cursor: number;
        }
        const envModels = new Map<string, EnvModel>();
        const linkedConfigs = options.envIds.map((envId, idx) => ({
          id: envId,
          name: envId,
          serverUrl: envUrl(envId),
          authKind: "bearer",
          token: `tok_${envId}`,
          addedAtMs: idx + 1,
        }));
        const storage = makeStorage({
          [STORAGE_KEY_LINKED_ENVIRONMENTS]: JSON.stringify(linkedConfigs),
        });
        const audio = makeFakeAudio();
        let trackSeq = 0;
        const nextRawId = (envId: string): TrackId => `trk_${envId}_${(trackSeq += 1)}` as TrackId;
        const makeRandomTrack = (envId: string): Track =>
          makeTrack(nextRawId(envId), {
            title: pick(titlePool),
            artist: pick(artistPool),
            album: pick(albumPool),
            updatedAtMs: baseTime + (trackSeq += 1),
          });
        for (const envId of options.envIds) {
          const model: EnvModel = {
            id: envId,
            url: envUrl(envId),
            tracks: new Map<string, Track>(),
            favorites: new Set<TrackId>(),
            favoriteAddedAtMs: new Map<TrackId, number>(),
            deltas: [],
            cursor: 1,
          };
          for (let i = 0; i < 12; i += 1) {
            const track = makeRandomTrack(envId);
            model.tracks.set(track.id, track);
          }
          const seededFavorites = [...model.tracks.values()].slice(0, 3);
          for (let i = 0; i < seededFavorites.length; i += 1) {
            const id = seededFavorites[i]!.id;
            model.favorites.add(id);
            model.favoriteAddedAtMs.set(id, baseTime - 50_000 + i);
          }
          model.deltas.push({
            fromCursor: 0,
            cursor: 1,
            hasMore: false,
            upsertedTracks: Array.from(model.tracks.values()),
            removedTrackIds: [],
          });
          envModels.set(envId, model);
        }
        let localTracks: Array<Track> = options.withLocal
          ? [
              makeTrack("local_diff_1", {
                title: "Café Del Mar",
                artist: "Local Artist",
                album: "Local Album",
                updatedAtMs: baseTime + 1,
              }),
              makeTrack("local_diff_2", {
                title: "東京",
                artist: "Local Artist",
                album: "海",
                updatedAtMs: baseTime + 2,
              }),
            ]
          : [];
        const localFavorites = new Set<TrackId>();
        const localFavoriteAddedAtMs = new Map<TrackId, number>();
        if (localTracks.length > 0) {
          localFavorites.add(localTracks[0]!.id);
          localFavoriteAddedAtMs.set(localTracks[0]!.id, baseTime - 40_000);
          storage.setItem(
            scopedStorageKey(LOCAL_ENVIRONMENT_ID, "favorites.v1"),
            JSON.stringify([...localFavorites]),
          );
          storage.setItem(
            scopedStorageKey(LOCAL_ENVIRONMENT_ID, "favoriteTimestamps.v1"),
            JSON.stringify(Object.fromEntries(localFavoriteAddedAtMs)),
          );
        }
        let queueRevision = 0;
        let pendingQueuePayload: Record<string, unknown> | null = null;

        const enqueueDelta = (
          envId: string,
          upsertedTracks: ReadonlyArray<Track>,
          removedTrackIds: ReadonlyArray<TrackId>,
          splitPages: boolean,
        ): void => {
          const model = envModels.get(envId);
          if (!model) return;
          if (splitPages && upsertedTracks.length + removedTrackIds.length >= 2) {
            const upsertMid = Math.ceil(upsertedTracks.length / 2);
            const removedMid = Math.ceil(removedTrackIds.length / 2);
            model.cursor += 1;
            model.deltas.push({
              fromCursor: model.cursor - 1,
              cursor: model.cursor,
              hasMore: true,
              upsertedTracks: upsertedTracks.slice(0, upsertMid),
              removedTrackIds: removedTrackIds.slice(0, removedMid),
            });
            model.cursor += 1;
            model.deltas.push({
              fromCursor: model.cursor - 1,
              cursor: model.cursor,
              hasMore: false,
              upsertedTracks: upsertedTracks.slice(upsertMid),
              removedTrackIds: removedTrackIds.slice(removedMid),
            });
            return;
          }
          model.cursor += 1;
          model.deltas.push({
            fromCursor: model.cursor - 1,
            cursor: model.cursor,
            hasMore: false,
            upsertedTracks,
            removedTrackIds,
          });
        };

        const store = new GraceClientStore({
          storage,
          audio: audio.host,
          fetch: async (url, init) => {
            const envId = envForUrl(url);
            const model = envModels.get(envId);
            if (url.includes("/api/capabilities")) {
              return makeCapabilitiesResponse(envId, envId);
            }
            if (url.includes("/api/sync?")) {
              const delta = model?.deltas.shift();
              if (delta) return jsonResponse(delta);
              const cursor = model?.cursor ?? 0;
              return jsonResponse({
                fromCursor: cursor,
                cursor,
                hasMore: false,
                upsertedTracks: [],
                removedTrackIds: [],
              });
            }
            if (url.includes("/api/favorites")) {
              return jsonResponse({
                trackIds: model ? [...model.favorites] : [],
                favoritedAtMs: model ? Object.fromEntries(model.favoriteAddedAtMs) : {},
              });
            }
            if (url.includes("/api/history/ml-priors")) return jsonResponse({}, 404);
            if (url.includes("/api/ml/federated/model")) return jsonResponse({}, 404);
            if (url.includes("/api/history")) return jsonResponse({ entries: [] });
            if (url.includes("/api/stats")) {
              let trackCount = localTracks.length;
              for (const entry of envModels.values()) trackCount += entry.tracks.size;
              return makeStatsResponse({ trackCount });
            }
            if (url.includes("/api/queue")) {
              if (envId === "env_a" && pendingQueuePayload !== null) {
                const payload = pendingQueuePayload;
                pendingQueuePayload = null;
                return jsonResponse(payload);
              }
              return jsonResponse({}, 404);
            }
            if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
            if (url.includes("/favorite") && init?.method) return jsonResponse({ ok: true });
            return jsonResponse({}, 404);
          },
        });

        const assertMatchesOracle = (label: string): void => {
          const slices: Array<{
            readonly environmentId: string;
            readonly status: "local" | "connected";
            readonly tracks: ReadonlyArray<Track>;
            readonly favoriteIds?: ReadonlySet<TrackId>;
            readonly favoriteAddedAtMs?: ReadonlyMap<TrackId, number>;
          }> = [];
          if (options.withLocal) {
            slices.push({
              environmentId: LOCAL_ENVIRONMENT_ID,
              status: "local",
              tracks: localTracks,
              favoriteIds: localFavorites,
              favoriteAddedAtMs: localFavoriteAddedAtMs,
            });
          }
          for (const envId of options.envIds) {
            const model = envModels.get(envId)!;
            slices.push({
              environmentId: envId,
              status: "connected",
              tracks: [...model.tracks.values()],
              favoriteIds: model.favorites,
              favoriteAddedAtMs: model.favoriteAddedAtMs,
            });
          }
          const merged = mergeEnvironmentLibraries(slices, {
            primaryRemoteEnvId: "env_a",
            pinnedTrackIds: new Set(),
          });
          const expectedTracks = [...merged.tracks].sort(compareTracks);
          const state = store.getSnapshot();
          expect(
            state.tracks.map((track) => track.id),
            `${label}: track order`,
          ).toEqual(expectedTracks.map((track) => track.id));
          expect(
            state.tracks.map((track) => ({
              id: track.id,
              title: track.title,
              artist: track.artist,
              album: track.album,
            })),
            `${label}: track fields`,
          ).toEqual(
            expectedTracks.map((track) => ({
              id: track.id,
              title: track.title,
              artist: track.artist,
              album: track.album,
            })),
          );
          const cache = (
            store as unknown as {
              readonly cachedTrackIndexKey: {
                readonly tracksById: ReadonlyMap<TrackId, Track>;
              } | null;
            }
          ).cachedTrackIndexKey;
          expect(cache, `${label}: tracksById cache`).not.toBeNull();
          expect(cache!.tracksById.size, `${label}: tracksById size`).toBe(expectedTracks.length);
          for (const track of expectedTracks) {
            expect(cache!.tracksById.get(track.id), `${label}: tracksById ${track.id}`).toEqual(
              track,
            );
          }
          expect(state.searchIndex.size, `${label}: searchIndex size`).toBe(expectedTracks.length);
          for (const track of expectedTracks) {
            expect(state.searchIndex.get(track.id), `${label}: searchIndex ${track.id}`).toBe(
              foldSearchText(`${track.title} ${track.artist} ${track.album}`),
            );
          }
          for (const query of ["alpha", "café", "cafe", "東京", "ång", "ang", "song", "zzz"]) {
            const folded = foldSearchText(query);
            const actualMatches = state.tracks
              .filter((track) => (state.searchIndex.get(track.id) ?? "").includes(folded))
              .map((track) => track.id);
            const expectedMatches = expectedTracks
              .filter((track) =>
                foldSearchText(`${track.title} ${track.artist} ${track.album}`).includes(folded),
              )
              .map((track) => track.id);
            expect(actualMatches, `${label}: query ${query}`).toEqual(expectedMatches);
          }
          expect([...state.favoriteIds].sort(), `${label}: favoriteIds`).toEqual(
            [...merged.favoriteIds].sort(),
          );
          const sortEntries = (
            entries: Iterable<readonly [TrackId, number]>,
          ): Array<readonly [TrackId, number]> =>
            [...entries].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
          expect(sortEntries(state.favoriteAddedAtMs), `${label}: favoriteAddedAtMs`).toEqual(
            sortEntries(merged.favoriteAddedAtMs),
          );
        };

        if (localTracks.length > 0) store.setLocalTracks(localTracks);
        await store.syncAll();
        assertMatchesOracle(`seed ${options.seed} initial`);

        for (let opIndex = 0; opIndex < options.ops; opIndex += 1) {
          vi.setSystemTime(baseTime + 10_000 + opIndex * 1_000);
          const roll = rng();
          if (roll < 0.35) {
            const envId = pick(options.envIds);
            const model = envModels.get(envId)!;
            const upserted: Array<Track> = [];
            const removed: Array<TrackId> = [];
            const changeCount = rng() < 0.15 ? 2 : 1;
            for (let changeIndex = 0; changeIndex < changeCount; changeIndex += 1) {
              const action = rng();
              const existingValues = [...model.tracks.values()];
              if (action < 0.35 && existingValues.length > 0) {
                const existing = pick(existingValues);
                if (removed.includes(existing.id)) continue;
                const updated = makeTrack(existing.id, {
                  title: rng() < 0.7 ? pick(titlePool) : existing.title,
                  artist: rng() < 0.6 ? pick(artistPool) : existing.artist,
                  album: rng() < 0.6 ? pick(albumPool) : existing.album,
                  updatedAtMs: baseTime + 20_000 + opIndex * 10 + changeIndex,
                });
                model.tracks.set(updated.id, updated);
                upserted.push(updated);
              } else if (action < 0.55 && existingValues.length > 0) {
                const existing = pick(existingValues);
                if (
                  removed.includes(existing.id) ||
                  upserted.some((track) => track.id === existing.id)
                ) {
                  continue;
                }
                model.tracks.delete(existing.id);
                removed.push(existing.id);
              } else {
                const track = makeRandomTrack(envId);
                model.tracks.set(track.id, track);
                upserted.push(track);
              }
            }
            if (upserted.length > 0 || removed.length > 0) {
              enqueueDelta(envId, upserted, removed, rng() < 0.15);
            }
            await store.syncEnvironment(envId);
          } else if (roll < 0.5) {
            const envId = pick(options.envIds);
            const model = envModels.get(envId)!;
            if (model.tracks.size > 0) {
              const existing = pick([...model.tracks.values()]);
              model.tracks.delete(existing.id);
              enqueueDelta(envId, [], [existing.id], false);
              await store.syncEnvironment(envId);
            }
          } else if (roll < 0.65) {
            const snapshot = store.getSnapshot();
            if (snapshot.tracks.length > 0) {
              const track = pick([...snapshot.tracks]);
              const wasFavorite = snapshot.favoriteIds.has(track.id);
              const origin = store.getTrackOrigin(track.id);
              await store.toggleFavorite(track.id);
              const now = baseTime + 10_000 + opIndex * 1_000;
              if (origin.environmentId === LOCAL_ENVIRONMENT_ID) {
                if (wasFavorite) {
                  localFavorites.delete(origin.rawTrackId);
                  localFavoriteAddedAtMs.delete(origin.rawTrackId);
                } else {
                  localFavorites.add(origin.rawTrackId);
                  localFavoriteAddedAtMs.set(origin.rawTrackId, now);
                }
              } else {
                const model = envModels.get(origin.environmentId)!;
                if (wasFavorite) {
                  model.favorites.delete(origin.rawTrackId);
                  model.favoriteAddedAtMs.delete(origin.rawTrackId);
                } else {
                  model.favorites.add(origin.rawTrackId);
                  model.favoriteAddedAtMs.set(origin.rawTrackId, now);
                }
              }
            }
          } else if (roll < 0.72) {
            const envId = pick(options.envIds);
            const model = envModels.get(envId)!;
            const values = [...model.tracks.values()];
            if (values.length > 0) {
              const track = pick(values);
              if (model.favorites.has(track.id)) {
                model.favorites.delete(track.id);
                model.favoriteAddedAtMs.delete(track.id);
              } else {
                model.favorites.add(track.id);
                model.favoriteAddedAtMs.set(track.id, baseTime + 10_000 + opIndex * 1_000);
              }
            }
            await store.syncEnvironment(envId);
          } else if (roll < 0.82) {
            const model = envModels.get("env_a")!;
            const rawIds = [...model.tracks.keys()];
            const queueLength = rawIds.length === 0 ? 0 : Math.floor(rng() * 5);
            const trackIds: Array<TrackId> = [];
            for (let i = 0; i < queueLength; i += 1) {
              trackIds.push(pick(rawIds) as TrackId);
            }
            queueRevision += 1;
            pendingQueuePayload = {
              userId: "usr_1",
              trackIds,
              currentIndex: queueLength === 0 ? 0 : Math.floor(rng() * queueLength),
              positionMs: Math.floor(rng() * 100_000),
              isPlaying: false,
              revision: queueRevision,
              membershipRevision: queueRevision,
              updatedAtMs: queueRevision,
            };
            await store.syncEnvironment("env_a");
          } else if (roll < 0.92) {
            if (options.withLocal && rng() < 0.5) {
              const index = Math.floor(rng() * localTracks.length);
              const existing = localTracks[index]!;
              const updated = makeTrack(existing.id, {
                title: pick(titlePool),
                artist: pick(artistPool),
                album: pick(albumPool),
                updatedAtMs: baseTime + 30_000 + opIndex,
              });
              const nextLocalTracks = localTracks.slice();
              nextLocalTracks[index] = updated;
              localTracks = nextLocalTracks;
              store.setLocalTracks(localTracks);
            } else {
              await store.syncAll();
            }
          } else {
            await store.syncAll();
          }
          assertMatchesOracle(`seed ${options.seed} op ${opIndex} roll ${roll.toFixed(4)}`);
        }
        store.dispose();
      };

      await runScenario({
        seed: 0x5eed0001,
        ops: 600,
        envIds: ["env_a"],
        withLocal: false,
      });
      await runScenario({
        seed: 0x5eed0002,
        ops: 520,
        envIds: ["env_a", "env_b"],
        withLocal: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

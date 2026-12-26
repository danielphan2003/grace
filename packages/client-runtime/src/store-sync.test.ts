import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  base64UrlToBytes,
  buildRelayVirtualServerUrl,
  bytesToBase64Url,
  decryptRelayFrame,
  deriveRelayKeys,
  encodeLengthPrefixedFrame,
  encryptRelayFrame,
  generateRelayKey,
  RELAY_HEADER_CLIENT_AUTH,
  utf8Decode,
  utf8Encode,
  type RelayConfig,
  type RelayHttpRequestEnvelope,
} from "./index.ts";
import type { GraceAudioHost } from "./host.ts";
import { decryptRelayFrameAsync } from "./relayCrypto.ts";
import { GraceClientStore } from "./store.ts";
import { makeStorage } from "./test-utils.ts";
import {
  jsonResponse,
  makeAudioSnapshot,
  makeStatsPayload,
  makeStatsResponse,
  makeSyncPayload,
  makeSyncResponse,
  makeCapabilitiesPayload,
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
            return jsonResponse({ ticket: "tkt_recover" });
          }
          if (url.includes("/api/sync?")) {
            syncCalls += 1;
            return makeSyncResponse([sampleTrack]);
          }
          if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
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

      expect(wsCreatedCount).toBe(1);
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
          if (url.includes("/api/auth/ws-ticket")) return jsonResponse({ ticket: "tkt_q" });
          if (url.includes("/api/sync?")) {
            return makeSyncResponse([sampleTrack, trackB]);
          }
          if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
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
            return jsonResponse({ status: "no_match" });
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
          if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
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
          if (url.includes("/api/auth/ws-ticket")) return jsonResponse({ ticket: "tkt_echo" });
          if (url.includes("/api/sync?")) {
            return makeSyncResponse([trackA, trackB]);
          }
          if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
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
              revision: 3,
              membershipRevision: 1,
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
          payload = encodeTunnelJson(200, { token: "tok_relayed", user: { id: "danie" } });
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
          payload = encodeTunnelJson(200, { ticket: "tkt_relay_ws" });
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
      utf8Decode(decryptRelayFrame(keys.encKey, base64UrlToBytes(firstWsRaw), "ws-c2n")),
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
          if (url.includes("/api/auth/ws-ticket")) return jsonResponse({ ticket: "tkt_1" });
          if (url.includes("/lyrics")) {
            lyricsFetches += 1;
            return jsonResponse({
              trackId: trackB.id,
              format: "synced",
              lines: [{ startMs: 0, endMs: 4_000, text: "Line one", words: [] }],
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
          if (url.includes("/api/favorites")) return jsonResponse({ trackIds: [] });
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
      expect(wsConnectCount).toBe(1);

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
      expect(wsCloseCount).toBe(1);
      expect(wsConnectCount).toBe(1);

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
      expect(wsConnectCount).toBe(2);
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
});

import type { Track, TrackId } from "@grace/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { CatalogPersistence } from "./catalogPersistence.ts";
import { STORAGE_KEY_LINKED_ENVIRONMENTS } from "./environments.ts";
import { GraceClientStore } from "./store.ts";
import { makeStorage, makeTrack } from "./test-utils.ts";
import {
  flushMicrotasks,
  jsonResponse,
  makeAudioSnapshot,
  makeCapabilitiesResponse,
  makeFakeAudio,
  makeStatsResponse,
  makeSyncResponse,
} from "./store-test-helpers.ts";

const TRACK_A = makeTrack("trk_life_a", { title: "Lifecycle A", durationMs: 200_000 });
const TRACK_B = makeTrack("trk_life_b", { title: "Lifecycle B", durationMs: 200_000 });

const makeCountingStorage = () => {
  const base = makeStorage();
  const writes: Array<{ readonly key: string; readonly value: string }> = [];
  const storage = {
    getItem: (key: string) => base.getItem(key),
    setItem: (key: string, value: string) => {
      writes.push({ key, value });
      base.setItem(key, value);
    },
    removeItem: (key: string) => {
      base.removeItem(key);
    },
  };
  return { storage, base, writes };
};

const setupLifecycleStore = async (options?: {
  readonly tracks?: ReadonlyArray<Track>;
  readonly favoriteIds?: ReadonlyArray<TrackId>;
}) => {
  const tracks = options?.tracks ?? [TRACK_A, TRACK_B];
  const favoriteIds = options?.favoriteIds ?? [];
  const { storage, base, writes } = makeCountingStorage();
  base.setItem(
    STORAGE_KEY_LINKED_ENVIRONMENTS,
    JSON.stringify([
      {
        id: "env_life",
        name: "Lifecycle",
        serverUrl: "https://life.test",
        authKind: "bearer",
        token: "tok_life",
        addedAtMs: 1,
      },
    ]),
  );
  const audio = makeFakeAudio();
  const wsMessageHandlers: Array<(event: { readonly data?: unknown }) => void> = [];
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
        return makeCapabilitiesResponse("env_life", "Lifecycle");
      }
      if (url.includes("/api/auth/ws-ticket"))
        return jsonResponse({ ticket: "tkt_life", expiresAtMs: 600_000 });
      if (url.includes("/api/sync?")) return makeSyncResponse(tracks, { cursor: 1 });
      if (url.includes("/api/favorites")) {
        return jsonResponse({ trackIds: [...favoriteIds], favoritedAtMs: {} });
      }
      if (url.includes("/favorite") && init?.method) return jsonResponse({ ok: true });
      if (url.includes("/api/history/ml-priors")) return jsonResponse({}, 404);
      if (url.includes("/api/ml/federated/model")) return jsonResponse({}, 404);
      if (url.includes("/api/history")) return jsonResponse({ entries: [] });
      if (url.includes("/api/stats")) {
        return makeStatsResponse({ trackCount: tracks.length });
      }
      if (url.includes("/api/memories")) return jsonResponse({ memories: [] });
      if (url.includes("/api/queue")) return jsonResponse({}, 404);
      return jsonResponse({}, 404);
    },
  });
  await store.syncAll();
  await store.connectLive();
  await vi.advanceTimersByTimeAsync(20);
  await flushMicrotasks();
  const emitWs = (frame: Record<string, unknown>): void => {
    for (const handler of wsMessageHandlers) {
      handler({ data: JSON.stringify(frame) });
    }
  };
  const finishTelemetryEvent = (): void => {
    store.playQueue([TRACK_A, TRACK_B], 0, "Songs", true);
    audio.emitSnapshot(
      makeAudioSnapshot({
        isPlaying: true,
        positionMs: 15_000,
        durationMs: TRACK_A.durationMs,
        currentIndex: 0,
        activeTrackId: TRACK_A.id,
      }),
    );
    store.next("notification");
  };
  return { store, storage, base, writes, audio, emitWs, finishTelemetryEvent };
};

describe("GraceClientStore lifecycle persistence", () => {
  it("flushes all pending catalog, favorite, and telemetry writes on background and dispose", async () => {
    vi.useFakeTimers();
    try {
      const baseTime = 1_800_000_000_000;
      vi.setSystemTime(baseTime);
      for (const mode of ["background", "dispose"] as const) {
        const { store, base, writes, emitWs, finishTelemetryEvent } = await setupLifecycleStore();
        expect(base.getItem("grace.catalog.v1")).toBeNull();
        expect(base.getItem("grace.favorites.v1")).toBeNull();
        expect(base.getItem("grace.telemetry.local.v1")).toBeNull();

        emitWs({
          _tag: "FavoriteToggled",
          trackId: TRACK_B.id,
          favorite: true,
          updatedAtMs: baseTime + 1_000,
        });
        finishTelemetryEvent();
        expect(base.getItem("grace.catalog.v1")).toBeNull();
        expect(base.getItem("grace.favorites.v1")).toBeNull();
        expect(base.getItem("grace.telemetry.local.v1")).toBeNull();

        if (mode === "background") {
          store.setAppVisible(false);
        } else {
          store.dispose();
        }

        expect(
          CatalogPersistence.restore(base, "grace.catalog.v1", "grace.cursor.v1", true).tracks,
        ).toHaveLength(2);
        expect(base.getItem("grace.catalog.v1")).toBeNull();
        expect(base.getItem("grace.favorites.v1")).toBeNull();
        expect(base.getItem("grace.favoriteTimestamps.v1")).toBeNull();
        expect(base.getItem("grace.favoriteJournal.v1")).not.toBeNull();
        expect(JSON.parse(base.getItem("grace.telemetry.local.v1") ?? "[]")).toHaveLength(1);
        const writesAfterFlush = writes.length;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(writes.length).toBe(writesAfterFlush);
        const reloaded = new GraceClientStore({
          storage: base,
          audio: makeFakeAudio().host,
          fetch: async () => jsonResponse({}, 404),
        });
        expect(reloaded.getSnapshot().favoriteIds.has(TRACK_B.id)).toBe(true);
        expect(reloaded.getSnapshot().favoriteAddedAtMs.get(TRACK_B.id)).toBe(baseTime + 1_000);
        reloaded.dispose();
        if (mode === "background") store.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels pending catalog, favorite, and telemetry timers on disconnect and reset", async () => {
    vi.useFakeTimers();
    try {
      const baseTime = 1_800_000_000_000;
      vi.setSystemTime(baseTime);
      {
        const { store, base, writes, emitWs, finishTelemetryEvent } = await setupLifecycleStore();
        emitWs({
          _tag: "FavoriteToggled",
          trackId: TRACK_B.id,
          favorite: true,
          updatedAtMs: baseTime + 1_000,
        });
        finishTelemetryEvent();
        expect(base.getItem("grace.catalog.v1")).toBeNull();
        expect(base.getItem("grace.favorites.v1")).toBeNull();
        expect(base.getItem("grace.telemetry.local.v1")).toBeNull();

        store.disconnect();
        expect(base.getItem("grace.catalog.v1")).toBeNull();
        expect(base.getItem("grace.favorites.v1")).toBeNull();
        expect(base.getItem("grace.favoriteTimestamps.v1")).toBeNull();
        expect(base.getItem("grace.favoriteSnapshot.v1")).toBeNull();
        expect(base.getItem("grace.favoriteJournal.v1")).toBeNull();
        expect(
          [...base.data.keys()].some((key) => key.startsWith("grace.favoriteJournal.v1.")),
        ).toBe(false);
        expect(base.getItem("grace.telemetry.local.v1")).not.toBeNull();
        const writesAfterDisconnect = writes.length;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(writes.length).toBe(writesAfterDisconnect);
        expect(base.getItem("grace.catalog.v1")).toBeNull();
        expect(base.getItem("grace.favorites.v1")).toBeNull();
        expect(base.getItem("grace.favoriteTimestamps.v1")).toBeNull();
        expect(base.getItem("grace.favoriteSnapshot.v1")).toBeNull();
        expect(base.getItem("grace.favoriteJournal.v1")).toBeNull();
        store.dispose();
      }
      {
        const { store, base, emitWs, finishTelemetryEvent } = await setupLifecycleStore();
        emitWs({
          _tag: "FavoriteToggled",
          trackId: TRACK_B.id,
          favorite: true,
          updatedAtMs: baseTime + 2_000,
        });
        finishTelemetryEvent();
        store.resetLocalMlData();
        expect(base.getItem("grace.telemetry.local.v1")).toBeNull();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(base.getItem("grace.telemetry.local.v1")).toBeNull();
        store.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists the latest state across rapid favorite toggles and reload", async () => {
    vi.useFakeTimers();
    try {
      const baseTime = 1_800_000_000_000;
      vi.setSystemTime(baseTime);
      const { store, base } = await setupLifecycleStore();
      vi.setSystemTime(baseTime + 1_000);
      await store.toggleFavorite(TRACK_B.id);
      vi.setSystemTime(baseTime + 2_000);
      await store.toggleFavorite(TRACK_B.id);
      vi.setSystemTime(baseTime + 3_000);
      await store.toggleFavorite(TRACK_B.id);
      expect(store.getSnapshot().favoriteIds.has(TRACK_B.id)).toBe(true);
      expect(store.getSnapshot().favoriteAddedAtMs.get(TRACK_B.id)).toBe(baseTime + 3_000);

      vi.setSystemTime(baseTime + 4_000);
      const first = store.toggleFavorite(TRACK_B.id);
      vi.setSystemTime(baseTime + 5_000);
      const second = store.toggleFavorite(TRACK_B.id);
      await Promise.all([first, second]);
      expect(store.getSnapshot().favoriteIds.has(TRACK_B.id)).toBe(true);
      expect(store.getSnapshot().favoriteAddedAtMs.get(TRACK_B.id)).toBe(baseTime + 5_000);
      store.flushPersistence();
      expect(base.getItem("grace.favorites.v1")).toBeNull();
      expect(base.getItem("grace.favoriteTimestamps.v1")).toBeNull();
      expect(base.getItem("grace.favoriteJournal.v1")).not.toBeNull();
      store.dispose();

      const reloaded = new GraceClientStore({
        storage: base,
        audio: makeFakeAudio().host,
        fetch: async () => jsonResponse({}, 404),
      });
      expect(reloaded.getSnapshot().favoriteIds.has(TRACK_B.id)).toBe(true);
      expect(reloaded.getSnapshot().favoriteAddedAtMs.get(TRACK_B.id)).toBe(baseTime + 5_000);
      reloaded.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

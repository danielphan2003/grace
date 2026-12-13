import { describe, expect, it, vi } from "@effect/vitest";
import { LyricsDocument, Track, TrackId, UserId } from "@grace/contracts";
import type {
  AudioPlaybackSnapshot,
  AudioQueueItem,
  GraceAudio,
  ReplayGainMode,
} from "@grace/mobile-audio-native";
import type { GraceStore } from "@grace/mobile-store-native";

import { buildLibraryIndex } from "../lib/library.ts";
import { createMobileGraceController, type MobileWebSocketLike } from "./MobileGraceStore.ts";

class FakeGraceAudio implements GraceAudio {
  readonly name = "GraceAudio";
  readonly equals = () => false;
  readonly dispose = () => {};

  queue: Array<AudioQueueItem> = [];
  prefetched: Array<AudioQueueItem> = [];
  pinned: Set<string> = new Set();
  cached: Set<string> = new Set();
  systemBarsDark: boolean | null = null;
  playbackRate = 1;
  replayGainMode: ReplayGainMode = "track";
  authHeader = "";
  clockMs = 0;
  private listeners = new Set<(snapshot: AudioPlaybackSnapshot) => void>();
  private remoteListeners = new Set<(action: string) => void>();
  private snapshot: AudioPlaybackSnapshot = {
    state: "idle",
    currentIndex: -1,
    positionMs: 0,
    durationMs: 0,
    bufferedMs: 0,
    cacheUsedBytes: 0,
  };

  reorderQueue(items: AudioQueueItem[], currentIndex: number) {
    this.queue = items;
    this.snapshot = { ...this.snapshot, currentIndex };
    this.emit();
  }

  async loadQueue(items: AudioQueueItem[], startIndex: number): Promise<void> {
    this.queue = [...items];
    const active = items[startIndex];
    this.snapshot = {
      ...this.snapshot,
      state: "paused",
      currentIndex: startIndex,
      positionMs: 0,
      durationMs: active?.durationMs ?? 0,
    };
    this.emit();
  }

  play(): void {
    this.snapshot = { ...this.snapshot, state: "playing" };
    this.emit();
  }

  pause(): void {
    this.snapshot = { ...this.snapshot, state: "paused" };
    this.emit();
  }

  seekTo(positionMs: number): void {
    this.clockMs = positionMs;
    this.snapshot = { ...this.snapshot, positionMs };
    this.emit();
  }

  skipToIndex(index: number): void {
    const active = this.queue[index];
    this.clockMs = 0;
    this.snapshot = {
      ...this.snapshot,
      currentIndex: index,
      positionMs: 0,
      durationMs: active?.durationMs ?? 0,
    };
    this.emit();
  }

  setPlaybackRate(rate: number): void {
    this.playbackRate = rate;
  }

  emitSnapshot(patch: Partial<AudioPlaybackSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    this.emit();
  }

  setRepeatMode(_mode: string): void {}

  async insertNext(items: AudioQueueItem[]): Promise<void> {
    const idx =
      this.snapshot.currentIndex >= 0 && this.snapshot.currentIndex < this.queue.length
        ? this.snapshot.currentIndex + 1
        : this.queue.length;
    this.queue.splice(idx, 0, ...items);
  }

  async appendQueue(items: AudioQueueItem[]): Promise<void> {
    this.queue.push(...items);
  }

  async removeQueueItem(index: number): Promise<void> {
    if (index < 0 || index >= this.queue.length) return;
    this.queue.splice(index, 1);
    let nextIndex = this.snapshot.currentIndex;
    if (this.queue.length === 0) {
      nextIndex = -1;
    } else if (index < nextIndex) {
      nextIndex -= 1;
    } else if (index === nextIndex) {
      nextIndex = Math.min(index, this.queue.length - 1);
    }
    this.snapshot = { ...this.snapshot, currentIndex: nextIndex };
    this.emit();
  }

  async moveQueueItem(fromIndex: number, toIndex: number): Promise<void> {
    if (
      fromIndex < 0 ||
      fromIndex >= this.queue.length ||
      toIndex < 0 ||
      toIndex >= this.queue.length
    ) {
      return;
    }
    const [moved] = this.queue.splice(fromIndex, 1);
    if (moved !== undefined) {
      this.queue.splice(toIndex, 0, moved);
    }
    let nextIndex = this.snapshot.currentIndex;
    if (nextIndex === fromIndex) {
      nextIndex = toIndex;
    } else if (fromIndex < nextIndex && toIndex >= nextIndex) {
      nextIndex -= 1;
    } else if (fromIndex > nextIndex && toIndex <= nextIndex) {
      nextIndex += 1;
    }
    this.snapshot = { ...this.snapshot, currentIndex: nextIndex };
    this.emit();
  }

  getCachedTrackIds(): string[] {
    return [...new Set([...this.cached, ...this.pinned])];
  }

  async pinTracks(items: AudioQueueItem[]): Promise<void> {
    for (const item of items) {
      this.pinned.add(item.trackId);
      this.cached.add(item.trackId);
    }
  }

  evictTrack(trackId: string): void {
    this.pinned.delete(trackId);
    this.cached.delete(trackId);
  }

  clearCache(): void {
    this.cached.clear();
  }

  setSystemBarsStyle(isDark: boolean): void {
    this.systemBarsDark = isDark;
  }

  onRemoteAction(listener: (action: string) => void): () => void {
    this.remoteListeners.add(listener);
    return () => this.remoteListeners.delete(listener);
  }

  getMaterialYouPaletteJson(): string {
    return JSON.stringify({ supported: false });
  }

  async extractArtworkPaletteJson(): Promise<string> {
    return "";
  }

  setPredictiveBackMode(_mode: string): void {}

  onPredictiveBackEvent(): () => void {
    return () => {};
  }

  triggerRemoteAction(action: string): void {
    for (const listener of this.remoteListeners) {
      listener(action);
    }
  }

  setReplayGain(mode: ReplayGainMode): void {
    this.replayGainMode = mode;
  }

  setAuthHeader(headerValue: string): void {
    this.authHeader = headerValue;
  }

  configurePrefetch(): void {}

  async prefetchTracks(items: AudioQueueItem[]): Promise<void> {
    this.prefetched = items;
    for (const item of items) {
      this.cached.add(item.trackId);
    }
  }

  getPlaybackClockMs(): number {
    return this.clockMs;
  }

  getSnapshot(): AudioPlaybackSnapshot {
    return this.snapshot;
  }

  onStateChange(listener: (snapshot: AudioPlaybackSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener(this.snapshot);
    }
  }
}

class FakeGraceStore implements GraceStore {
  readonly name = "GraceStore";
  readonly equals = () => false;
  readonly dispose = () => {};

  private tracks = new Map<string, Track>();
  private lyrics = new Map<string, string>();
  private meta = new Map<string, string>();
  private favoriteIds: Array<string> = [];
  private pendingFavoriteOps: Array<{
    readonly trackId: string;
    readonly isFavorite: boolean;
    readonly updatedAtMs: number;
  }> = [];
  private pinnedTrackIds = new Set<string>();
  private recentSearches: Array<string> = [];
  private queueStateJson: string | undefined = undefined;
  private cursor = 0;

  open(): void {}

  upsertTracksJson(tracksJson: string): number {
    const parsed = JSON.parse(tracksJson) as ReadonlyArray<Track>;
    for (const track of parsed) {
      this.tracks.set(track.id, track);
    }
    return parsed.length;
  }

  removeTrackIds(trackIds: string[]): number {
    let count = 0;
    for (const id of trackIds) {
      if (this.tracks.delete(id)) count += 1;
    }
    return count;
  }

  searchTracksJson(query: string, limit: number): string {
    const q = query.trim().toLowerCase();
    const all = [...this.tracks.values()];
    const matched =
      q.length === 0
        ? all
        : all.filter(
            (track) =>
              track.title.toLowerCase().includes(q) ||
              track.artist.toLowerCase().includes(q) ||
              track.album.toLowerCase().includes(q),
          );
    return JSON.stringify(matched.slice(0, limit));
  }

  saveLyricsJson(trackId: string, lyricsJson: string): void {
    this.lyrics.set(trackId, lyricsJson);
  }

  getLyricsJson(trackId: string): string | undefined {
    return this.lyrics.get(trackId);
  }

  getSyncCursor(): number {
    return this.cursor;
  }

  setSyncCursor(cursor: number): void {
    this.cursor = cursor;
  }

  getMeta(key: string): string | undefined {
    return this.meta.get(key);
  }

  setMeta(key: string, value: string): void {
    this.meta.set(key, value);
  }

  getTrackCount(): number {
    return this.tracks.size;
  }

  getFavoriteIds(): string[] {
    return [...this.favoriteIds];
  }

  setFavoriteIds(ids: string[]): void {
    this.favoriteIds = [...ids];
  }

  enqueueFavoriteOp(trackId: string, isFavorite: boolean): void {
    this.pendingFavoriteOps = this.pendingFavoriteOps.filter((op) => op.trackId !== trackId);
    this.pendingFavoriteOps.push({
      trackId,
      isFavorite,
      updatedAtMs: this.pendingFavoriteOps.length + 1,
    });
  }

  getPendingFavoriteOpsJson(): string {
    return JSON.stringify(this.pendingFavoriteOps);
  }

  clearPendingFavoriteOps(): void {
    this.pendingFavoriteOps = [];
  }

  getPinnedTrackIds(): string[] {
    return [...this.pinnedTrackIds];
  }

  setTrackPinned(trackId: string, pinned: boolean): void {
    if (pinned) {
      this.pinnedTrackIds.add(trackId);
    } else {
      this.pinnedTrackIds.delete(trackId);
    }
  }

  saveQueueStateJson(json: string): void {
    this.queueStateJson = json;
  }

  getQueueStateJson(): string | undefined {
    return this.queueStateJson;
  }

  recordRecentSearch(query: string): void {
    const trimmed = query.trim();
    if (trimmed.length === 0) return;
    this.recentSearches = [trimmed, ...this.recentSearches.filter((q) => q !== trimmed)];
  }

  getRecentSearches(limit: number): string[] {
    return this.recentSearches.slice(0, limit);
  }

  clearRecentSearches(): void {
    this.recentSearches = [];
  }

  close(): void {}
}

class FakeWebSocket implements MobileWebSocketLike {
  readyState = 1;
  private openListeners = new Set<() => void>();
  private messageListeners = new Set<(event: { readonly data: unknown }) => void>();
  private closeListeners = new Set<() => void>();
  sent: Array<string> = [];
  closed = false;

  addEventListener(type: "open" | "error" | "close", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(
    type: "open" | "error" | "close" | "message",
    listener: (() => void) | ((event: { readonly data: unknown }) => void),
  ): void {
    if (type === "open") {
      this.openListeners.add(listener as () => void);
    } else if (type === "close") {
      this.closeListeners.add(listener as () => void);
    } else if (type === "message") {
      this.messageListeners.add(listener as (event: { readonly data: unknown }) => void);
    }
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
    for (const listener of this.closeListeners) {
      listener();
    }
  }

  triggerOpen(): void {
    for (const listener of this.openListeners) {
      listener();
    }
  }

  triggerMessage(payload: unknown): void {
    const event = { data: JSON.stringify(payload) };
    for (const listener of this.messageListeners) {
      listener(event);
    }
  }
}

const makeTrack = (id: string, title: string, sizeBytes = 30_000_000): Track =>
  Track.make({
    id: TrackId.make(id),
    title,
    artist: "Erid Ensemble",
    album: "Tau Ceti Sessions",
    durationMs: 2_000,
    sizeBytes,
    codec: "flac",
    replayGainTrackDb: -6.1,
    hasLyrics: id === "trk_01",
    updatedAtMs: 1_796_880_000_000,
  });

describe("@grace/mobile runtime", () => {
  it("syncs delta library into native store, plans lookahead prefetch, and samples the native karaoke clock", async () => {
    const track1 = makeTrack("trk_01", "Grace Note");
    const track2 = makeTrack("trk_02", "Tau Ceti Dawn");
    const lyrics1 = LyricsDocument.make({
      trackId: track1.id,
      format: "ttml",
      language: "ja",
      lines: [
        {
          startMs: 100,
          endMs: 1_000,
          text: "星を 聴く",
          romanization: "hoshi o kiku",
          translation: "listening to the stars",
          voice: "lead",
          words: [
            { startMs: 100, endMs: 500, text: "星を" },
            { startMs: 500, endMs: 1_000, text: "聴く" },
          ],
        },
      ],
    });

    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();

    const fakeFetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/sync")) {
        return new Response(
          JSON.stringify({
            fromCursor: 0,
            cursor: 2,
            hasMore: false,
            upsertedTracks: [track1, track2],
            removedTrackIds: [],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/lyrics")) {
        return new Response(JSON.stringify(lyrics1), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const controller = createMobileGraceController({
      audio,
      store,
      fetcher: fakeFetch,
      enableAnimationClock: false,
    });
    controller.initialize();
    await controller.syncLibrary();

    expect(controller.getSnapshot().trackCount).toBe(2);
    expect(controller.getSnapshot().syncCursor).toBe(2);

    controller.searchLocal("Dawn");
    expect(controller.getSnapshot().tracks).toHaveLength(1);
    controller.searchLocal("");
    expect(controller.getSnapshot().tracks).toHaveLength(2);

    await controller.playTrackAt(0);
    expect(audio.queue).toHaveLength(2);
    expect(audio.prefetched.map((item) => item.trackId)).toEqual(["trk_02"]);

    await controller.loadLyrics(track1);
    audio.clockMs = 600;
    const pos = controller.sampleKaraokeClock();
    expect(pos.lineIndex).toBe(0);
    expect(pos.wordIndex).toBe(1);

    controller.cycleReplayGain();
    expect(audio.replayGainMode).toBe("album");

    controller.dispose();
  });

  it("hydrates favorites, pinned tracks, recent searches, saved queue on cold start and handles remote actions", () => {
    const track1 = makeTrack("trk_01", "Grace Note");
    const track2 = makeTrack("trk_02", "Tau Ceti Dawn");
    const audio = new FakeGraceAudio();
    audio.cached.add(track1.id);

    const store = new FakeGraceStore();
    store.setMeta("auth_token", "grc_saved");
    store.setFavoriteIds([track1.id]);
    store.setTrackPinned(track2.id, true);
    store.recordRecentSearch("Erid");
    store.recordRecentSearch("Dawn");
    store.saveQueueStateJson(
      JSON.stringify({
        queue: [track1, track2],
        currentIndex: 1,
        queueSourceLabel: "Offline Mix",
      }),
    );

    const controller = createMobileGraceController({
      audio,
      store,
      fetcher: (async () => new Response("offline", { status: 503 })) as typeof fetch,
      enableAnimationClock: false,
    });
    controller.initialize();

    const snap = controller.getSnapshot();
    expect(snap.connectionState).toBe("connecting");
    expect([...snap.favoriteIds]).toEqual(["trk_01"]);
    expect([...snap.pinnedTrackIds]).toEqual(["trk_02"]);
    expect([...snap.cachedTrackIds]).toEqual(["trk_01"]);
    expect(snap.recentSearches).toEqual(["Dawn", "Erid"]);
    expect(snap.queue.map((t) => t.id)).toEqual(["trk_01", "trk_02"]);
    expect(snap.currentIndex).toBe(1);
    expect(snap.currentTrack?.id).toBe("trk_02");
    expect(snap.queueSourceLabel).toBe("Offline Mix");

    audio.triggerRemoteAction("favorite");
    expect(controller.getSnapshot().favoriteIds.has(track2.id)).toBe(true);
    audio.triggerRemoteAction("shuffle");
    expect(controller.getSnapshot().shuffle).toBe(true);
    audio.triggerRemoteAction("repeat");
    expect(controller.getSnapshot().repeatMode).toBe("all");

    controller.recordRecentSearch("Ceti");
    expect(controller.getSnapshot().recentSearches).toEqual(["Ceti", "Dawn", "Erid"]);
    controller.clearRecentSearches();
    expect(controller.getSnapshot().recentSearches).toEqual([]);

    controller.dispose();
  });

  it("handles PKCE login URL, state verification, pair URI, server probe, and signOut", async () => {
    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();
    const sockets: Array<FakeWebSocket> = [];
    const seenUrls: Array<string> = [];
    const exchangeBodies: Array<Record<string, unknown>> = [];

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/api/me")) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      if (url.endsWith("/api/auth/mobile-exchange")) {
        exchangeBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            token: "grc_pkce_token",
            user: { displayName: "Daniel" },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/sync")) {
        return new Response(
          JSON.stringify({
            fromCursor: 0,
            cursor: 0,
            hasMore: false,
            upsertedTracks: [],
            removedTrackIds: [],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/auth/ws-ticket")) {
        return new Response(JSON.stringify({ ticket: "wst_1", expiresAtMs: 9_999 }), {
          status: 200,
        });
      }
      if (url.endsWith("/api/auth/logout")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const controller = createMobileGraceController({
      audio,
      store,
      fetcher: fakeFetch,
      enableAnimationClock: false,
      createWebSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
    });
    controller.initialize();

    const reachable = await controller.probeServer();
    expect(reachable).toBe(true);
    expect(controller.getSnapshot().connectionState).toBe("unauthenticated");

    const pkce = await controller.createPkceLoginRequest();
    expect(pkce.url).toContain("/api/auth/mobile-login?code_challenge=");
    expect(pkce.url).toContain("code_challenge_method=S256");
    expect(pkce.url).toContain(`state=${encodeURIComponent(pkce.state)}`);
    expect(pkce.codeVerifier.length).toBeGreaterThan(20);

    const mismatched = await controller.completeAuthCallbackUrl(
      "grace://auth/callback?code=code_bad&state=wrong_state",
    );
    expect(mismatched).toBe(false);
    expect(exchangeBodies).toHaveLength(0);

    const pkce2 = await controller.createPkceLoginRequest();
    const ok = await controller.completeAuthCallbackUrl(
      `grace://auth/callback?code=code_good&state=${encodeURIComponent(pkce2.state)}`,
    );
    expect(ok).toBe(true);
    expect(exchangeBodies[0]).toMatchObject({
      code: "code_good",
      codeVerifier: pkce2.codeVerifier,
      state: pkce2.state,
    });
    expect(controller.getSnapshot().authToken).toBe("grc_pkce_token");
    expect(controller.getSnapshot().connectionState).toBe("online");
    expect(sockets).toHaveLength(1);
    sockets[0]?.triggerOpen();
    expect(controller.getSnapshot().wsStatus).toBe("live");

    const paired = await controller.completeAuthCallbackUrl(
      "grace://pair?server=https%3A%2F%2Fhome.c-137.me%2F&code=pair_code_1",
    );
    expect(paired).toBe(true);
    expect(controller.getSnapshot().serverUrl).toBe("https://home.c-137.me");
    expect(exchangeBodies[1]).toMatchObject({ code: "pair_code_1" });

    await controller.signOut();
    expect(seenUrls.some((url) => url.endsWith("/api/auth/logout"))).toBe(true);
    expect(controller.getSnapshot().authToken).toBe("");
    expect(controller.getSnapshot().connectionState).toBe("unauthenticated");
    expect(controller.getSnapshot().wsStatus).toBe("disconnected");
    expect(controller.getSnapshot().statusMessage).toBe("Signed out.");

    controller.dispose();
  });

  it("flushes offline favorite ops on sync and handles 401 auth-expired", async () => {
    const track1 = makeTrack("trk_01", "Grace Note");
    const track2 = makeTrack("trk_02", "Tau Ceti Dawn");
    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();
    store.setMeta("auth_token", "grc_token");

    let online = false;
    let expireNext = false;
    const serverFavorites = new Set<string>();

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (expireNext) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      if (!online) {
        throw new TypeError("network down");
      }
      if (url.includes("/favorite")) {
        const encodedId = url.split("/api/tracks/")[1]?.split("/favorite")[0] ?? "";
        const id = decodeURIComponent(encodedId);
        if (init?.method === "PUT") {
          serverFavorites.add(id);
        } else {
          serverFavorites.delete(id);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes("/api/favorites")) {
        return new Response(JSON.stringify({ trackIds: [...serverFavorites] }), { status: 200 });
      }
      if (url.includes("/api/sync")) {
        return new Response(
          JSON.stringify({
            fromCursor: 0,
            cursor: 1,
            hasMore: false,
            upsertedTracks: [track1, track2],
            removedTrackIds: [],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const controller = createMobileGraceController({
      audio,
      store,
      fetcher: fakeFetch,
      enableAnimationClock: false,
    });
    controller.initialize();

    controller.toggleFavorite(track1.id);
    expect(controller.getSnapshot().favoriteIds.has(track1.id)).toBe(true);
    expect(store.getFavoriteIds()).toEqual(["trk_01"]);

    online = true;
    await controller.syncLibrary();
    expect([...serverFavorites]).toEqual(["trk_01"]);
    expect(JSON.parse(store.getPendingFavoriteOpsJson())).toEqual([]);
    expect([...controller.getSnapshot().favoriteIds]).toEqual(["trk_01"]);

    expireNext = true;
    await controller.syncLibrary();
    expect(controller.getSnapshot().connectionState).toBe("auth-expired");

    controller.dispose();
  });

  it("recovers from sync cursor regression when serverMaxCursor < localCursor", async () => {
    const track1 = makeTrack("trk_01", "Grace Note");
    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();
    store.setSyncCursor(50);

    const requestedCursors: Array<string> = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/sync")) {
        const cursorParam = url.split("cursor=")[1]?.split("&")[0] ?? "";
        requestedCursors.push(cursorParam);
        if (cursorParam === "50") {
          return new Response(
            JSON.stringify({
              fromCursor: 50,
              cursor: 50,
              hasMore: false,
              upsertedTracks: [],
              removedTrackIds: [],
              serverMaxCursor: 10,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            fromCursor: 0,
            cursor: 10,
            hasMore: false,
            upsertedTracks: [track1],
            removedTrackIds: [],
            serverMaxCursor: 10,
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const controller = createMobileGraceController({
      audio,
      store,
      fetcher: fakeFetch,
      enableAnimationClock: false,
    });
    controller.initialize();
    await controller.syncLibrary();

    expect(requestedCursors).toEqual(["50", "0"]);
    expect(controller.getSnapshot().syncCursor).toBe(10);
    expect(controller.getSnapshot().trackCount).toBe(1);

    controller.dispose();
  });

  it("handles live WebSocket events, AppState suspend/resume, and backoff reconnect", async () => {
    vi.useFakeTimers();
    try {
      const track1 = makeTrack("trk_01", "Grace Note");
      const audio = new FakeGraceAudio();
      const store = new FakeGraceStore();
      store.setMeta("auth_token", "grc_token");

      const sockets: Array<FakeWebSocket> = [];
      let resolveSync!: () => void;
      const syncDone = new Promise<void>((resolve) => {
        resolveSync = resolve;
      });
      let syncCalls = 0;
      const fakeFetch = (async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/api/auth/ws-ticket")) {
          return new Response(JSON.stringify({ ticket: "wst_live", expiresAtMs: 9_999 }), {
            status: 200,
          });
        }
        if (url.includes("/api/sync")) {
          syncCalls += 1;
          resolveSync();
          return new Response(
            JSON.stringify({
              fromCursor: 0,
              cursor: 3,
              hasMore: false,
              upsertedTracks: [track1],
              removedTrackIds: [],
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const controller = createMobileGraceController({
        audio,
        store,
        fetcher: fakeFetch,
        enableAnimationClock: false,
        createWebSocket: () => {
          const ws = new FakeWebSocket();
          sockets.push(ws);
          return ws;
        },
      });
      controller.initialize();
      await controller.connectWebSocket();
      expect(sockets).toHaveLength(1);
      sockets[0]?.triggerOpen();
      expect(controller.getSnapshot().wsStatus).toBe("live");

      sockets[0]?.triggerMessage({
        _tag: "FavoritesUpdated",
        trackIds: ["trk_01"],
      });
      expect([...controller.getSnapshot().favoriteIds]).toEqual(["trk_01"]);
      expect(store.getFavoriteIds()).toEqual(["trk_01"]);

      sockets[0]?.triggerMessage({
        _tag: "LibraryUpdated",
        syncCursor: 3,
      });
      await syncDone;
      await vi.advanceTimersByTimeAsync(0);
      expect(syncCalls).toBeGreaterThanOrEqual(1);
      expect(controller.getSnapshot().trackCount).toBe(1);

      sockets[0]?.triggerMessage({
        _tag: "QueueUpdated",
        queue: {
          userId: UserId.make("usr_1"),
          trackIds: [track1.id],
          currentIndex: 0,
          positionMs: 0,
          isPlaying: false,
          revision: 1,
          updatedAtMs: 1_796_880_000_000,
        },
      });
      expect(controller.getSnapshot().queue.map((t) => t.id)).toEqual(["trk_01"]);

      sockets[0]?.close();
      expect(controller.getSnapshot().wsStatus).toBe("disconnected");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sockets).toHaveLength(2);
      sockets[1]?.triggerOpen();

      controller.handleAppStateChange("background");
      expect(controller.getSnapshot().wsStatus).toBe("disconnected");
      const beforeResumeSync = syncCalls;
      controller.handleAppStateChange("active");
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets).toHaveLength(3);
      expect(syncCalls).toBeGreaterThan(beforeResumeSync);

      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports gapless queue ops, playback rate, pinning, cache eviction, and system bars", async () => {
    const track1 = makeTrack("trk_01", "Grace Note", 10_000_000);
    const track2 = makeTrack("trk_02", "Tau Ceti Dawn", 10_000_000);
    const track3 = makeTrack("trk_03", "Orbit Waltz", 10_000_000);
    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();

    const fakeFetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/sync")) {
        return new Response(
          JSON.stringify({
            fromCursor: 0,
            cursor: 3,
            hasMore: false,
            upsertedTracks: [track1, track2, track3],
            removedTrackIds: [],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const controller = createMobileGraceController({
      audio,
      store,
      fetcher: fakeFetch,
      maxCacheBytes: 25_000_000,
      enableAnimationClock: false,
    });
    controller.initialize();
    await controller.syncLibrary();

    await controller.playFromList([track1, track2], 0, "Album");
    expect(audio.cached.has("trk_02")).toBe(true);

    await controller.playNextInQueue(track3);
    expect(controller.getSnapshot().queue.map((t) => t.id)).toEqual(["trk_01", "trk_03", "trk_02"]);
    expect(audio.queue.map((i) => i.trackId)).toEqual(["trk_01", "trk_03", "trk_02"]);

    await controller.moveQueueItem(2, 1);
    expect(controller.getSnapshot().queue.map((t) => t.id)).toEqual(["trk_01", "trk_02", "trk_03"]);
    expect(audio.queue.map((i) => i.trackId)).toEqual(["trk_01", "trk_02", "trk_03"]);

    await controller.addToQueue(track1);
    expect(controller.getSnapshot().queue.map((t) => t.id)).toEqual([
      "trk_01",
      "trk_02",
      "trk_03",
      "trk_01",
    ]);

    await controller.removeQueueItem(3);
    expect(controller.getSnapshot().queue.map((t) => t.id)).toEqual(["trk_01", "trk_02", "trk_03"]);

    controller.setPlaybackRate(1.5);
    expect(audio.playbackRate).toBe(1.5);
    expect(controller.getSnapshot().playbackRate).toBe(1.5);

    await controller.pinTrack(track1);
    expect(controller.getSnapshot().pinnedTrackIds.has(track1.id)).toBe(true);
    expect(controller.getSnapshot().cachedTrackIds.has(track1.id)).toBe(true);

    controller.unpinTrack(track1.id);
    expect(controller.getSnapshot().pinnedTrackIds.has(track1.id)).toBe(false);
    expect(controller.getSnapshot().cachedTrackIds.has(track1.id)).toBe(false);

    controller.clearOfflineCache();
    expect(controller.getSnapshot().cachedTrackIds.size).toBe(0);

    controller.setSystemBarsStyle(true);
    expect(audio.systemBarsDark).toBe(true);

    controller.dispose();
  });

  it("keeps resume sync silent without showing a toast and persists per-track lyrics offset & dynamic theme prefs", async () => {
    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();
    const track1 = makeTrack("trk_10", "Night Call");
    const track2 = makeTrack("trk_11", "Daybreak");

    const fakeFetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/sync")) {
        return new Response(
          JSON.stringify({
            fromCursor: 0,
            cursor: 2,
            hasMore: false,
            upsertedTracks: [track1, track2],
            removedTrackIds: [],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/favorites")) {
        return new Response(JSON.stringify({ trackIds: [] }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const controller = createMobileGraceController({
      audio,
      store,
      fetcher: fakeFetch,
      enableAnimationClock: false,
    });
    controller.initialize();
    controller.setAuthToken("grc_test_token");
    controller.dismissStatusMessage();

    await controller.syncLibrary({ silent: true });
    expect(controller.getSnapshot().trackCount).toBe(2);
    expect(controller.getSnapshot().statusMessage).toBeNull();

    await controller.playFromList([track1, track2], 0, "Library");
    controller.setLyricsOffsetMs(250);
    expect(controller.getSnapshot().lyricsOffsetMs).toBe(250);

    await controller.playFromList([track1, track2], 1, "Library");
    expect(controller.getSnapshot().lyricsOffsetMs).toBe(0);

    await controller.playFromList([track1, track2], 0, "Library");
    expect(controller.getSnapshot().lyricsOffsetMs).toBe(250);

    controller.setThemeId("material-you");
    controller.setMatchSongColors(true);
    expect(controller.getSnapshot().themeId).toBe("material-you");
    expect(controller.getSnapshot().matchSongColors).toBe(true);

    controller.dispose();
  });

  it("decouples high-frequency playback clock sampling from root state subscribers", async () => {
    const track1 = makeTrack("trk_01", "Grace Note");
    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();

    const controller = createMobileGraceController({
      audio,
      store,
      fetcher: (async () => new Response("not found", { status: 404 })) as typeof fetch,
      enableAnimationClock: false,
    });
    controller.initialize();
    await controller.playFromList([track1], 0, "Library");

    let rootNotifications = 0;
    let clockNotifications = 0;
    const unsubRoot = controller.subscribe(() => {
      rootNotifications += 1;
    });
    const unsubClock = controller.subscribeClock(() => {
      clockNotifications += 1;
    });

    // Simulate 120Hz frame ticks across 500ms of playback.
    for (let ms = 16; ms <= 500; ms += 16) {
      audio.clockMs = ms;
      controller.sampleKaraokeClock();
    }

    expect(rootNotifications).toBe(0);
    expect(clockNotifications).toBeGreaterThan(0);
    expect(clockNotifications).toBeLessThan(15);
    expect(controller.getClockSnapshot().positionMs).toBeGreaterThanOrEqual(440);

    unsubRoot();
    unsubClock();
    controller.dispose();
  });

  it("deduplicates redundant playback snapshots and loads cached lyrics synchronously", async () => {
    const track1 = makeTrack("trk_01", "Grace Note");
    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();
    store.open();
    const cachedDoc = LyricsDocument.make({
      trackId: TrackId.make("trk_01"),
      format: "ttml",
      lines: [
        {
          startMs: 0,
          endMs: 2_000,
          text: "Cached line",
          voice: "lead",
          words: [],
        },
      ],
    });
    store.saveLyricsJson("trk_01", JSON.stringify(cachedDoc));

    const controller = createMobileGraceController({
      audio,
      store,
      fetcher: (async () => new Response("not found", { status: 404 })) as typeof fetch,
      enableAnimationClock: false,
    });
    controller.initialize();

    const playPromise = controller.playFromList([track1], 0, "Library");
    // Cached lyrics must already be populated before loadQueue even resolves.
    expect(controller.getSnapshot().lyrics?.lines[0]?.text).toBe("Cached line");
    await playPromise;

    let rootNotifications = 0;
    const unsubRoot = controller.subscribe(() => {
      rootNotifications += 1;
    });

    // Simulate 60 rapid native playback snapshots where only positionMs advances.
    for (let i = 1; i <= 60; i += 1) {
      audio.clockMs = i * 50;
      audio.emitSnapshot({
        state: "playing",
        currentIndex: 0,
        positionMs: i * 50,
        durationMs: track1.durationMs,
        bufferedMs: 0,
      });
    }

    expect(rootNotifications).toBe(0);
    expect(controller.getClockSnapshot().positionMs).toBe(3000);

    unsubRoot();
    controller.dispose();
  });

  it("uses one demand-driven timer and stops it on pause, background and unsubscribe", async () => {
    vi.useFakeTimers();
    try {
      const audio = new FakeGraceAudio();
      const store = new FakeGraceStore();
      const track = makeTrack("trk_01", "Night");
      store.saveLyricsJson(
        track.id,
        JSON.stringify(
          LyricsDocument.make({
            trackId: track.id,
            format: "ttml",
            lines: [{ startMs: 320, endMs: 1000, text: "Night", voice: "lead", words: [] }],
          }),
        ),
      );
      const controller = createMobileGraceController({ audio, store });
      controller.initialize();
      await controller.playFromList([track], 0);
      expect(vi.getTimerCount()).toBe(0);
      const mini = controller.subscribeClock(() => {}, "mini");
      expect(vi.getTimerCount()).toBe(1);
      audio.clockMs = 800;
      vi.advanceTimersByTime(1999);
      expect(controller.getClockSnapshot().positionMs).toBe(0);
      vi.advanceTimersByTime(1);
      expect(controller.getClockSnapshot().positionMs).toBe(800);
      audio.clockMs = 0;
      const timeline = controller.subscribeClock(() => {}, "timeline");
      audio.clockMs = 1000;
      vi.advanceTimersByTime(1000);
      expect(controller.getClockSnapshot().positionMs).toBe(1000);
      audio.clockMs = 0;
      const lyrics = controller.subscribeClock(() => {}, "lyrics");
      audio.clockMs = 320;
      vi.advanceTimersByTime(319);
      expect(controller.getClockSnapshot().activeLyric.lineIndex).toBe(-1);
      vi.advanceTimersByTime(1);
      expect(controller.getClockSnapshot().activeLyric.lineIndex).toBe(0);
      expect(vi.getTimerCount()).toBe(1);
      controller.handleAppStateChange("background");
      expect(vi.getTimerCount()).toBe(0);
      controller.handleAppStateChange("active");
      expect(vi.getTimerCount()).toBe(1);
      audio.pause();
      expect(vi.getTimerCount()).toBe(0);
      audio.play();
      lyrics();
      timeline();
      mini();
      expect(vi.getTimerCount()).toBe(0);
      controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("hydrates every song and keeps temporary streams out of Offline", async () => {
    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();
    const tracks = Array.from({ length: 1801 }, (_, index) =>
      makeTrack("song_" + index, "Song " + index),
    );
    store.upsertTracksJson(JSON.stringify(tracks));
    audio.cached.add("song_0");
    const controller = createMobileGraceController({ audio, store });
    controller.initialize();
    expect(controller.getSnapshot().tracks).toHaveLength(1801);
    const target = tracks[1800]!;
    await controller.pinTrack(target);
    const { favoriteIds, pinnedTrackIds } = controller.getSnapshot();
    expect(buildLibraryIndex(tracks, favoriteIds, pinnedTrackIds).offlineTracks).toEqual([target]);
    controller.clearOfflineCache();
    expect(audio.pinned.has(target.id)).toBe(true);
    expect(controller.getSnapshot().cachedTrackIds).toEqual(new Set([target.id]));
    expect(controller.getSnapshot().pinnedTrackIds.has(target.id)).toBe(true);
    controller.dispose();
  });

  it("keeps the active track across shuffle and restores the edited order", async () => {
    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();
    const tracks = ["A", "B", "C", "D"].map((title) => makeTrack("song_" + title, title));
    const controller = createMobileGraceController({ audio, store });
    controller.initialize();
    await controller.playFromList(tracks, 2);
    controller.toggleShuffle();
    expect(controller.getSnapshot().currentTrack).toEqual(tracks[2]);
    expect(audio.queue.map((item) => item.trackId)).toEqual(
      controller.getSnapshot().queue.map((track) => track.id),
    );
    await controller.removeQueueItem(
      controller.getSnapshot().queue.findIndex((track) => track.title === "B"),
    );
    controller.toggleShuffle();
    expect(controller.getSnapshot().queue.map((track) => track.title)).toEqual(["A", "C", "D"]);
    expect(controller.getSnapshot().currentIndex).toBe(1);
    controller.playNext();
    expect(controller.getSnapshot().currentTrack).toEqual(tracks[3]);
    controller.cycleRepeatMode();
    controller.playNext();
    expect(controller.getSnapshot().currentTrack).toEqual(tracks[0]);
    controller.dispose();
  });

  it("hydrates history, resumes the saved position and wakes on HistoryUpdated", async () => {
    const audio = new FakeGraceAudio();
    const store = new FakeGraceStore();
    const socket = new FakeWebSocket();
    const track = { ...makeTrack("song_a", "A"), durationMs: 200_000 };
    const history = {
      trackId: track.id,
      lastPlayedAtMs: 1000,
      lastPositionMs: 45000,
      playCount: 2,
    };
    let reads = 0;
    const plays: string[] = [];
    const fetcher = (async (input: string | Request | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/history?")) {
        reads++;
        return Response.json({ entries: [history] });
      }
      if (url.endsWith("/api/history/play")) {
        plays.push(String(init?.body));
        return Response.json({});
      }
      if (url.endsWith("/api/auth/ws-ticket")) return Response.json({ ticket: "test" });
      if (url.includes("/api/sync?"))
        return Response.json({
          fromCursor: 0,
          cursor: 1,
          hasMore: false,
          upsertedTracks: [track],
          removedTrackIds: [],
        });
      return new Response("", { status: 404 });
    }) as typeof fetch;
    const controller = createMobileGraceController({
      audio,
      store,
      fetcher,
      createWebSocket: () => socket,
    });
    controller.initialize();
    await controller.syncLibrary();
    expect(controller.getSnapshot().recentTrackIds).toEqual([track.id]);
    await controller.resumeRecent([track]);
    expect(audio.clockMs).toBe(45000);
    expect(plays).toEqual([JSON.stringify({ trackId: track.id, positionMs: 45000 })]);
    await controller.connectWebSocket();
    socket.triggerOpen();
    socket.triggerMessage({ _tag: "HistoryUpdated", entry: history });
    expect(reads).toBe(2);
    controller.dispose();
  });
});

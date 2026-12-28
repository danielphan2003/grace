// @effect-diagnostics globalFetch:off globalTimers:off globalRandom:off -- visibility controls browser sockets, catch-up requests, jittered retry timers.
import * as Predicate from "effect/Predicate";
import {
  createRelayWebSocket,
  parseFavoritesWithTimestamps,
  parseListeningHistoryResponse,
  parseMusicMemory,
  parsePlaybackQueueState,
  parsePlaybackQueueStatePatch,
  parseSyncDeltaResponse,
  parseSyncEventsResponse,
  parseWsServerMessage,
  type EnvironmentCapabilities,
  type EnvironmentId,
  type FavoritesResponse,
  type RelayClientWebSocket,
  type RelayConfig,
  type RelayWebSocketLike,
} from "@grace/client-runtime";
import type {
  LibraryPlaylist,
  ListeningHistoryEntry,
  MemoryId,
  MusicMemory,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  Track,
  TrackId,
  UpdatePlaybackQueueInput,
  UpdatePlaybackStateInput,
  WsServerMessage,
} from "@grace/contracts";
import { shouldKeepLiveConnection } from "@grace/domain";
import {
  getAuthHeaders,
  getAuthHeadersForEnv,
  getFetchForEnv,
  getRemoteConnectionById,
  hasRemoteConnection,
  resolveEnvApiUrl,
  resolveEnvWsUrl,
  resolveRemoteApiUrl,
  resolveRemoteWsUrl,
} from "./webAuth.ts";

const HIDDEN_GRACE_MS = 5_000;
const SYNC_PAGE_LIMIT = 1_000;
const SYNC_EVENTS_PAGE_LIMIT = 2_000;
const STABLE_CONNECTION_WINDOW_MS = 10_000;

export const jitteredReconnectDelayMs = (attempt: number, randomUnit = Math.random()): number => {
  const base = Math.min(60_000, 1_000 * 2 ** Math.min(Math.max(0, attempt), 6));
  const offset = (Math.max(0, Math.min(1, randomUnit)) * 2 - 1) * 0.2;
  return Math.max(1, Math.round(base * (1 + offset)));
};

const isNavigatorOnline = (): boolean => navigator.onLine !== false;

export interface LiveSyncReceivers {
  readonly envId?: EnvironmentId;
  readonly hasConnection?: () => boolean;
  readonly getAuthHeaders?: () => Record<string, string>;
  readonly getFetch?: () => typeof globalThis.fetch;
  readonly getRelayConfig?: () => RelayConfig | undefined;
  readonly resolveApiUrl?: (path: string) => string;
  readonly resolveWsUrl?: (ticket?: string) => string;
  readonly onEnvironmentId?: (environmentId: EnvironmentId) => void;
  readonly onCapabilities?: (
    capabilities: EnvironmentCapabilities,
    environmentId?: EnvironmentId,
  ) => void;
  status: (value: "live" | "offline") => void;
  onAuthState?: (state: "authenticated" | "unlinked" | "auth_error") => void;
  isPlaying?: () => boolean;
  getCursor?: () => number | Promise<number>;
  onCursor?: (cursor: number) => Promise<void> | void;
  library: () => Promise<void>;
  libraryDelta?: (
    upserted: ReadonlyArray<Track>,
    removedIds: ReadonlyArray<TrackId>,
    cursor: number,
    options?: { readonly deferPersist?: boolean; readonly deferPublish?: boolean },
  ) => Promise<void> | void;
  flushLibrary?: () => Promise<boolean> | Promise<void> | void;
  playlists?: (value: readonly LibraryPlaylist[]) => void;
  favorites: (
    trackIds: ReadonlyArray<TrackId>,
    favoritedAtMs?: Readonly<Record<string, number>>,
  ) => void;
  favoriteToggled?: (trackId: TrackId, favorite: boolean, updatedAtMs: number) => void;
  hasPendingFavorites?: () => boolean;
  replayPendingFavorites?: () => Promise<boolean>;
  historyEntry: (entry: ListeningHistoryEntry) => void;
  historyEntries?: (entries: ReadonlyArray<ListeningHistoryEntry>) => void;
  replaceHistory?: (entries: ReadonlyArray<ListeningHistoryEntry>) => void;
  memoryRecorded?: (memory: MusicMemory) => void;
  memoryDeleted?: (memoryId: MemoryId) => void;
  memoriesUpdated?: (memories: ReadonlyArray<MusicMemory>) => void;
  queue: (value: PlaybackQueueState, force?: boolean) => void;
  queueState?: (patch: PlaybackQueueStatePatch) => void;
}

export type QueuePublishPayload =
  | { readonly _tag: "UpdateQueue"; readonly input: UpdatePlaybackQueueInput }
  | { readonly _tag: "UpdatePlaybackState"; readonly input: UpdatePlaybackStateInput };

export class LiveSync {
  private socket: WebSocket | RelayClientWebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  private stableTimer: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private coldStartIncomplete = false;

  private cursor = 0;
  private cursorInitialized = false;
  private targetCursor = 0;
  private running = false;
  private controller = new AbortController();
  private authenticated = true;
  private ticketInFlight = false;
  private pendingPublish: QueuePublishPayload | null = null;
  private bootstrapWsFavoritesSeen = false;
  private bootstrapWsHistoryEntries: Array<ListeningHistoryEntry> = [];
  private favoritesCache: {
    readonly identity: string;
    readonly etag: string;
    readonly favorites: FavoritesResponse;
  } | null = null;
  private readonly receive: LiveSyncReceivers;
  constructor(receive: LiveSyncReceivers, initialCursor?: number) {
    this.receive = receive;
    if (initialCursor !== undefined) {
      this.cursor = initialCursor;
      this.cursorInitialized = true;
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("online", this.onOnline);
      window.addEventListener("offline", this.onOffline);
    }
  }
  private hasRemoteConn(): boolean {
    if (this.receive.hasConnection) return this.receive.hasConnection();
    if (this.receive.envId) return getRemoteConnectionById(this.receive.envId) !== null;
    return hasRemoteConnection();
  }
  private resolveApi(path: string): string {
    if (this.receive.resolveApiUrl) return this.receive.resolveApiUrl(path);
    if (this.receive.envId) return resolveEnvApiUrl(this.receive.envId, path);
    return resolveRemoteApiUrl(path);
  }
  private resolveWs(ticket?: string): string {
    if (this.receive.resolveWsUrl) return this.receive.resolveWsUrl(ticket);
    if (this.receive.envId) return resolveEnvWsUrl(this.receive.envId, ticket);
    return resolveRemoteWsUrl(ticket);
  }
  private resolveAuthHeaders(): Record<string, string> {
    if (this.receive.getAuthHeaders) return this.receive.getAuthHeaders();
    if (this.receive.envId) return getAuthHeadersForEnv(this.receive.envId);
    return getAuthHeaders();
  }
  private resolveFetch(): typeof globalThis.fetch {
    if (this.receive.getFetch) return this.receive.getFetch();
    if (this.receive.envId) return getFetchForEnv(this.receive.envId);
    return globalThis.fetch;
  }
  private resolveRelay(): RelayConfig | undefined {
    if (this.receive.getRelayConfig) return this.receive.getRelayConfig();
    if (this.receive.envId) return getRemoteConnectionById(this.receive.envId)?.relay;
    return undefined;
  }
  private fetchApi(path: string, init: RequestInit = {}): Promise<Response> {
    const url = this.resolveApi(path);
    const authHeaders = this.resolveAuthHeaders();
    const fetchFn = this.resolveFetch();
    if (Object.keys(authHeaders).length === 0) {
      return fetchFn(url, init);
    }
    const headers = new Headers(init.headers);
    for (const [k, v] of Object.entries(authHeaders)) {
      if (!headers.has(k)) headers.set(k, v);
    }
    return fetchFn(url, { ...init, headers });
  }
  private favoritesIdentity(): string {
    const authHeaders = this.resolveAuthHeaders();
    const authorization = Object.entries(authHeaders)
      .map(([name, value]) => `${name.toLowerCase()}=${value}`)
      .sort()
      .join("\0");
    return `${this.receive.envId ?? ""}\0${this.resolveApi("/api/favorites")}\0${authorization}`;
  }
  private async fetchFavoritesSnapshot(signal: AbortSignal): Promise<{
    readonly status: number;
    readonly favorites: FavoritesResponse | null;
  }> {
    const identity = this.favoritesIdentity();
    if (this.favoritesCache !== null && this.favoritesCache.identity !== identity) {
      this.favoritesCache = null;
    }
    const cached = this.favoritesCache;
    const request = (ifNoneMatch?: string) =>
      this.fetchApi(
        "/api/favorites",
        ifNoneMatch !== undefined
          ? { signal, headers: { "If-None-Match": ifNoneMatch } }
          : { signal },
      );
    let response = await request(cached?.etag);
    if (response.status === 304) {
      if (cached !== null && this.favoritesIdentity() === identity) {
        await response.arrayBuffer().catch(() => undefined);
        return { status: response.status, favorites: cached.favorites };
      }
      response = await request(undefined);
      if (response.status === 304) {
        throw new Error("Sync unavailable");
      }
    }
    if (response.status === 401) {
      return { status: response.status, favorites: null };
    }
    if (!response.ok) {
      return { status: response.status, favorites: null };
    }
    const etag = response.headers.get("etag");
    const favorites = parseFavoritesWithTimestamps(await response.json());
    if (this.favoritesIdentity() === identity) {
      if (etag !== null && etag.length > 0) {
        this.favoritesCache = { identity, etag, favorites };
      } else {
        this.favoritesCache = null;
      }
    }
    return { status: response.status, favorites };
  }
  private handleUnauthorized(): void {
    this.favoritesCache = null;
    this.authenticated = false;
    this.receive.onAuthState?.(this.hasRemoteConn() ? "auth_error" : "unlinked");
    this.closeSocket();
  }
  resetForEnvironmentChange(authenticated = true): void {
    this.favoritesCache = null;
    this.closeSocket();
    this.cursor = 0;
    this.cursorInitialized = false;
    this.targetCursor = 0;
    this.attempts = 0;
    this.coldStartIncomplete = false;
    this.pendingPublish = null;
    this.authenticated = authenticated;
    if (authenticated) {
      this.reconcile();
    }
  }
  private readonly onOnline = () => {
    if (!this.authenticated || !this.enabled() || !isNavigatorOnline()) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    if (!this.socket) {
      this.attempts = 0;
    } else if (this.receive.hasPendingFavorites?.() && this.receive.replayPendingFavorites) {
      void this.receive.replayPendingFavorites().catch(() => undefined);
    }
    if (this.pendingPublish !== null && this.socket?.readyState !== WebSocket.OPEN) {
      void this.flushPendingPublish(this.pendingPublish);
    }
    this.reconcile();
  };
  private readonly onOffline = () => {
    clearTimeout(this.retry);
    this.retry = undefined;
    if (!this.socket) {
      this.receive.status("offline");
    }
  };
  private enabled() {
    return shouldKeepLiveConnection({
      appVisible: !document.hidden,
      authenticated: this.authenticated,
    });
  }
  private closeSocket() {
    clearTimeout(this.hiddenTimer);
    this.hiddenTimer = undefined;
    clearTimeout(this.stableTimer);
    this.stableTimer = undefined;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.ticketInFlight = false;
    this.controller.abort();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    this.receive.status("offline");
  }
  dispose() {
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("online", this.onOnline);
      window.removeEventListener("offline", this.onOffline);
    }
    this.favoritesCache = null;
    this.closeSocket();
  }
  reconcile = () => {
    if (!this.authenticated || typeof WebSocket === "undefined") {
      this.closeSocket();
      return;
    }
    if (!this.enabled() || !isNavigatorOnline()) {
      clearTimeout(this.retry);
      this.retry = undefined;
      if (!this.enabled()) {
        if (this.socket !== null) {
          if (!(this.receive.isPlaying?.() ?? false)) {
            this.closeSocket();
          } else if (this.hiddenTimer === undefined) {
            this.hiddenTimer = setTimeout(() => {
              this.hiddenTimer = undefined;
              if (!this.enabled()) this.closeSocket();
            }, HIDDEN_GRACE_MS);
          }
        } else {
          this.receive.status("offline");
        }
      } else if (this.socket === null) {
        this.receive.status("offline");
      }
      return;
    }
    clearTimeout(this.hiddenTimer);
    this.hiddenTimer = undefined;
    if (this.socket || this.ticketInFlight) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.controller = new AbortController();
    if (this.hasRemoteConn()) {
      void this.connectWithWsTicket();
      return;
    }
    this.openWebSocket(this.resolveWs());
  };
  private async connectWithWsTicket(): Promise<void> {
    this.ticketInFlight = true;
    const { signal } = this.controller;
    try {
      const res = await this.fetchApi("/api/auth/ws-ticket", { method: "POST", signal });
      if (signal.aborted || !this.authenticated || !this.hasRemoteConn()) return;
      if (res.status === 401 || res.status === 403) {
        this.handleUnauthorized();
        return;
      }
      if (!res.ok) {
        if (this.enabled() && isNavigatorOnline() && !this.socket && !this.retry) {
          this.retry = setTimeout(this.reconcile, jitteredReconnectDelayMs(this.attempts++));
        }
        return;
      }
      const body = (await res.json().catch(() => null)) as unknown;
      const ticket =
        Predicate.isObject(body) && typeof body.ticket === "string" ? body.ticket : null;
      if (!ticket) {
        if (this.enabled() && isNavigatorOnline() && !this.socket && !this.retry) {
          this.retry = setTimeout(this.reconcile, jitteredReconnectDelayMs(this.attempts++));
        }
        return;
      }
      this.openWebSocket(this.resolveWs(ticket), ticket);
    } catch {
      if (!signal.aborted && this.enabled() && isNavigatorOnline() && !this.socket && !this.retry) {
        this.retry = setTimeout(this.reconcile, jitteredReconnectDelayMs(this.attempts++));
      }
    } finally {
      this.ticketInFlight = false;
    }
  }
  private async verifyCookieSessionBeforeRetry(signal: AbortSignal): Promise<void> {
    try {
      const fetchFn = this.resolveFetch();
      const res = await fetchFn(this.resolveApi("/api/me"), { signal });
      if (signal.aborted) return;
      const contentType = res.headers.get("content-type") ?? "";
      if (
        res.status === 401 ||
        res.status === 403 ||
        res.status === 404 ||
        contentType.includes("text/html")
      ) {
        this.handleUnauthorized();
        return;
      }
    } catch {
      if (signal.aborted) return;
    }
    if (this.enabled() && isNavigatorOnline() && !this.socket && !this.retry) {
      this.retry = setTimeout(this.reconcile, jitteredReconnectDelayMs(this.attempts++));
    }
  }
  private openWebSocket(url: string | URL, ticket?: string): void {
    let hadHello = false;
    const controller = this.controller;
    const relay = this.resolveRelay();
    const socket =
      relay !== undefined
        ? createRelayWebSocket(
            relay,
            (wsUrl): RelayWebSocketLike => {
              const rawWs = new WebSocket(wsUrl);
              rawWs.binaryType = "arraybuffer";
              return {
                get readyState() {
                  return rawWs.readyState;
                },
                addEventListener: (type, listener) => {
                  rawWs.addEventListener(type, (event) => {
                    listener({ data: "data" in event ? (event as MessageEvent).data : undefined });
                  });
                },
                close: () => {
                  rawWs.close();
                },
                send: (data) => {
                  rawWs.send(typeof data === "string" ? data : new Uint8Array(data));
                },
              };
            },
            ticket !== undefined ? { ticket } : undefined,
          )
        : new WebSocket(url);
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket || typeof event.data !== "string") return;
      let frame: WsServerMessage;
      try {
        frame = parseWsServerMessage(JSON.parse(event.data));
      } catch {
        return;
      }
      switch (frame._tag) {
        case "Hello": {
          this.receive.playlists?.(frame.playlists ?? []);
          hadHello = true;
          clearTimeout(this.stableTimer);
          this.stableTimer = setTimeout(() => {
            this.stableTimer = undefined;
            if (this.socket === socket) this.attempts = 0;
          }, STABLE_CONNECTION_WINDOW_MS);
          if (frame.environmentId !== undefined) {
            this.receive.onEnvironmentId?.(frame.environmentId);
          }
          if (frame.capabilities !== undefined) {
            this.receive.onCapabilities?.(frame.capabilities, frame.environmentId);
          }
          this.receive.onAuthState?.("authenticated");
          this.receive.status("live");
          const pending = this.pendingPublish;
          if (pending !== null && socket.readyState === WebSocket.OPEN) {
            if (
              pending._tag === "UpdatePlaybackState" &&
              (frame.queue.membershipRevision ?? frame.queue.revision) !==
                pending.input.baseRevision
            ) {
              this.pendingPublish = null;
              this.receive.queue(frame.queue);
            } else {
              this.pendingPublish = null;
              socket.send?.(JSON.stringify(pending));
            }
          } else {
            this.receive.queue(frame.queue);
          }
          if (this.receive.hasPendingFavorites?.() && this.receive.replayPendingFavorites) {
            void this.replayThenSyncCursor(frame.syncCursor, socket);
          } else {
            void this.handleSyncCursor(frame.syncCursor, socket);
          }
          break;
        }
        case "QueueUpdated":
          this.receive.queue(frame.queue);
          break;
        case "QueueStateUpdated":
          this.receive.queueState?.(frame.state);
          break;
        case "PlaylistsUpdated":
          this.receive.playlists?.(frame.playlists);
          break;
        case "FavoritesUpdated":
          this.bootstrapWsFavoritesSeen = true;
          if (this.receive.hasPendingFavorites?.() && this.receive.replayPendingFavorites) {
            void this.replayThenApplyFavorites(frame.trackIds, socket, frame.favoritedAtMs);
          } else {
            this.receive.favorites(frame.trackIds, frame.favoritedAtMs);
          }
          break;
        case "FavoriteToggled":
          this.bootstrapWsFavoritesSeen = true;
          this.receive.favoriteToggled?.(frame.trackId, frame.favorite, frame.updatedAtMs);
          break;
        case "HistoryUpdated":
          if (this.running) {
            this.bootstrapWsHistoryEntries.push(frame.entry);
          }
          this.receive.historyEntry(frame.entry);
          break;
        case "MemoryRecorded":
          this.receive.memoryRecorded?.(frame.memory);
          break;
        case "MemoryDeleted":
          this.receive.memoryDeleted?.(frame.memoryId);
          break;
        case "MemoriesUpdated":
          this.receive.memoriesUpdated?.(frame.memories);
          break;
        case "LibraryUpdated":
          void this.handleSyncCursor(frame.syncCursor, socket);
          break;
        case "Pong":
          break;
      }
    });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      clearTimeout(this.hiddenTimer);
      this.hiddenTimer = undefined;
      clearTimeout(this.stableTimer);
      this.stableTimer = undefined;
      this.receive.status("offline");
      if (this.enabled() && isNavigatorOnline()) {
        if (!hadHello && !this.hasRemoteConn()) {
          void this.verifyCookieSessionBeforeRetry(controller.signal);
        } else {
          this.retry = setTimeout(this.reconcile, jitteredReconnectDelayMs(this.attempts++));
        }
      }
    });
    socket.addEventListener("error", () => socket.close());
  }
  private async replayPendingFavoritesResult(): Promise<boolean> {
    try {
      return (await this.receive.replayPendingFavorites?.()) ?? false;
    } catch {
      // Pending favorite mutations remain persisted for the next reconnect.
      return false;
    }
  }
  private async replayPendingFavoritesIfPending(): Promise<boolean> {
    if (this.receive.hasPendingFavorites?.() && this.receive.replayPendingFavorites) {
      return this.replayPendingFavoritesResult();
    }
    return false;
  }
  private async replayThenSyncCursor(
    remoteCursor: number,
    socket: WebSocket | RelayClientWebSocket,
  ) {
    await this.replayPendingFavoritesResult();
    if (this.socket !== socket || this.controller.signal.aborted) return;
    await this.handleSyncCursor(remoteCursor, socket);
  }
  private async replayThenApplyFavorites(
    trackIds: ReadonlyArray<TrackId>,
    socket: WebSocket | RelayClientWebSocket,
    favoritedAtMs?: Readonly<Record<string, number>>,
  ) {
    const replayed = await this.replayPendingFavoritesResult();
    if (this.socket !== socket || this.controller.signal.aborted) return;
    if (!replayed) {
      this.receive.favorites(trackIds, favoritedAtMs);
    }
  }
  private async handleSyncCursor(remoteCursor: number, socket: WebSocket | RelayClientWebSocket) {
    const { signal } = this.controller;
    if (!this.cursorInitialized) {
      this.cursorInitialized = true;
      if (this.receive.getCursor) {
        const local = this.receive.getCursor();
        this.cursor = typeof local === "number" ? local : await local;
        if (this.socket !== socket || signal.aborted) return;
      }
    }
    if (remoteCursor < this.cursor) {
      this.cursor = 0;
      this.targetCursor = remoteCursor;
      await this.receive.onCursor?.(0);
      if (this.socket !== socket || signal.aborted) return;
    }
    if (remoteCursor > this.cursor) {
      this.targetCursor = Math.max(this.targetCursor, remoteCursor);
      void this.drain();
    } else if (this.coldStartIncomplete) {
      void this.drain();
    }
  }
  private async bootstrapColdStart(signal: AbortSignal, startCursor = 0): Promise<number | null> {
    this.coldStartIncomplete = true;
    const firstSyncRes = await this.fetchApi(
      `/api/sync?cursor=${startCursor}&limit=${SYNC_PAGE_LIMIT}`,
      { signal },
    );
    if (firstSyncRes.status === 401) {
      this.handleUnauthorized();
      return null;
    }
    if (!firstSyncRes.ok) {
      throw new Error("Sync unavailable");
    }

    const firstPage = parseSyncDeltaResponse(await firstSyncRes.json());
    if (
      firstPage.fromCursor !== startCursor ||
      firstPage.cursor < startCursor ||
      (firstPage.hasMore && firstPage.cursor === startCursor)
    ) {
      throw new Error("Invalid sync cursor");
    }

    const boundaryCursor = Math.max(firstPage.cursor, firstPage.serverMaxCursor ?? 0);
    let cursor = Math.max(startCursor, firstPage.cursor);
    let observedMaxCursor = boundaryCursor;
    const incremental = this.receive.libraryDelta !== undefined;
    const upsertedMap = new Map<TrackId, Track>();
    const removedSet = new Set<TrackId>();
    let appliedIncremental = false;
    let deferredPublish = false;
    let lastAppliedCursor = startCursor;
    let lastPersistedCursor = startCursor;

    const applyPage = async (
      page: ReturnType<typeof parseSyncDeltaResponse>,
      deferPublish = false,
    ): Promise<void> => {
      if (incremental) {
        const hasChanges = page.upsertedTracks.length > 0 || page.removedTrackIds.length > 0;
        if (hasChanges || page.cursor > lastAppliedCursor) {
          await this.receive.libraryDelta!(
            page.upsertedTracks,
            page.removedTrackIds,
            page.cursor,
            deferPublish ? { deferPersist: true, deferPublish: true } : { deferPersist: true },
          );
          if (hasChanges) appliedIncremental = true;
          lastAppliedCursor = Math.max(lastAppliedCursor, page.cursor);
          if (deferPublish) {
            deferredPublish = true;
            return;
          }
          this.cursor = Math.max(this.cursor, page.cursor);
          if (this.cursor !== lastPersistedCursor) {
            await this.receive.onCursor?.(this.cursor);
            lastPersistedCursor = this.cursor;
          }
        }
        return;
      }
      for (const id of page.removedTrackIds) {
        upsertedMap.delete(id);
        removedSet.add(id);
      }
      for (const track of page.upsertedTracks) {
        removedSet.delete(track.id);
        upsertedMap.set(track.id, track);
      }
    };

    const flushDeferredPublish = async (): Promise<void> => {
      if (!incremental || !deferredPublish) return;
      deferredPublish = false;
      await this.receive.libraryDelta!([], [], lastAppliedCursor, { deferPersist: true });
      this.cursor = Math.max(this.cursor, lastAppliedCursor);
      if (this.cursor !== lastPersistedCursor) {
        await this.receive.onCursor?.(this.cursor);
        lastPersistedCursor = this.cursor;
      }
    };

    await applyPage(firstPage, false);
    if (signal.aborted) return null;

    if (startCursor === 0) {
      this.bootstrapWsFavoritesSeen = false;
      this.bootstrapWsHistoryEntries = [];
    }

    const fetchOptionalQueue = async (): Promise<Response | null> => {
      try {
        return await this.fetchApi("/api/queue", { signal });
      } catch (error) {
        if (signal.aborted) throw error;
        return null;
      }
    };

    const fetchOptionalMemories = async (): Promise<Response | null> => {
      if (!this.receive.memoriesUpdated) return null;
      try {
        return await this.fetchApi("/api/memories", { signal });
      } catch (error) {
        if (signal.aborted) throw error;
        return null;
      }
    };

    const fetchRemainingSyncPages = async () => {
      let more = firstPage.hasMore;
      let caught = false;
      try {
        while (more && !signal.aborted) {
          const nextRes = await this.fetchApi(
            `/api/sync?cursor=${cursor}&limit=${SYNC_PAGE_LIMIT}`,
            {
              signal,
            },
          );
          if (nextRes.status === 401) {
            this.handleUnauthorized();
            return false;
          }
          if (!nextRes.ok) throw new Error("Sync unavailable");
          const page = parseSyncDeltaResponse(await nextRes.json());
          if (
            page.fromCursor !== cursor ||
            page.cursor < cursor ||
            (page.hasMore && page.cursor === cursor)
          ) {
            throw new Error("Invalid sync cursor");
          }
          await applyPage(page, true);
          cursor = Math.max(cursor, page.cursor);
          observedMaxCursor = Math.max(observedMaxCursor, page.cursor, page.serverMaxCursor ?? 0);
          more = page.hasMore;
        }
        return !signal.aborted;
      } catch (error) {
        caught = true;
        if (!signal.aborted) {
          await flushDeferredPublish().catch(() => undefined);
        }
        throw error;
      } finally {
        if (!caught && !signal.aborted) {
          await flushDeferredPublish();
        }
      }
    };

    const [favResult, histRes, queueRes, memoriesRes, syncOk] = await Promise.all([
      this.fetchFavoritesSnapshot(signal),
      this.fetchApi("/api/history?limit=24", { signal }),
      fetchOptionalQueue(),
      fetchOptionalMemories(),
      fetchRemainingSyncPages(),
    ]);
    if (!syncOk || signal.aborted) return null;

    if (
      favResult.status === 401 ||
      histRes.status === 401 ||
      queueRes?.status === 401 ||
      memoriesRes?.status === 401
    ) {
      this.handleUnauthorized();
      return null;
    }
    if (favResult.favorites === null || !histRes.ok) {
      throw new Error("Sync unavailable");
    }

    const [histRaw, queueRaw, memoriesRaw] = await Promise.all([
      histRes.json() as Promise<unknown>,
      queueRes !== null && queueRes.ok
        ? (queueRes.json() as Promise<unknown>).catch(() => null)
        : Promise.resolve(null),
      memoriesRes !== null && memoriesRes.ok
        ? (memoriesRes.json() as Promise<unknown>).catch(() => null)
        : Promise.resolve(null),
    ]);
    const favoritesSnapshot = favResult.favorites;
    const historySnapshot = parseListeningHistoryResponse(histRaw).entries;
    let queueSnapshot: PlaybackQueueState | null = null;
    if (queueRaw !== null) {
      try {
        queueSnapshot = parsePlaybackQueueState(queueRaw);
      } catch {
        queueSnapshot = null;
      }
    }
    let memoriesSnapshot: ReadonlyArray<MusicMemory> | null = null;
    if (Predicate.isObject(memoriesRaw) && Array.isArray(memoriesRaw.memories)) {
      const parsedMemories: Array<MusicMemory> = [];
      for (const item of memoriesRaw.memories) {
        try {
          parsedMemories.push(parseMusicMemory(item));
        } catch {
          // Ignore malformed memory entry.
        }
      }
      memoriesSnapshot = parsedMemories;
    }
    if (signal.aborted) return null;

    const commitCursor = firstPage.serverMaxCursor !== undefined ? boundaryCursor : cursor;
    if (observedMaxCursor > commitCursor) {
      this.targetCursor = Math.max(this.targetCursor, observedMaxCursor);
    }

    if (incremental) {
      if (deferredPublish || commitCursor > lastAppliedCursor) {
        deferredPublish = false;
        const flushCursor = Math.max(commitCursor, lastAppliedCursor);
        await this.receive.libraryDelta!([], [], flushCursor, { deferPersist: true });
        lastAppliedCursor = flushCursor;
      }
      if (appliedIncremental) {
        await this.receive.flushLibrary?.();
      }
      this.cursor = Math.max(this.cursor, commitCursor);
      if (this.cursor !== lastPersistedCursor) {
        await this.receive.onCursor?.(this.cursor);
        lastPersistedCursor = this.cursor;
      }
    } else if (upsertedMap.size > 0 || removedSet.size > 0) {
      await this.receive.library();
    }
    if (signal.aborted) return null;

    const replayed = await this.replayPendingFavoritesIfPending();
    if (signal.aborted) return null;
    if (!replayed && !this.bootstrapWsFavoritesSeen) {
      this.receive.favorites(favoritesSnapshot.trackIds, favoritesSnapshot.favoritedAtMs);
    }

    if (this.receive.replaceHistory) {
      this.receive.replaceHistory(historySnapshot);
    } else if (historySnapshot.length > 0) {
      const chronological = [...historySnapshot].reverse();
      if (this.receive.historyEntries) {
        this.receive.historyEntries(chronological);
      } else {
        for (const entry of chronological) {
          this.receive.historyEntry(entry);
        }
      }
    }
    if (this.bootstrapWsHistoryEntries.length > 0) {
      const wsEntries = this.bootstrapWsHistoryEntries;
      this.bootstrapWsHistoryEntries = [];
      if (this.receive.historyEntries) {
        this.receive.historyEntries(wsEntries);
      } else {
        for (const entry of wsEntries) {
          this.receive.historyEntry(entry);
        }
      }
    }

    if (queueSnapshot !== null && this.pendingPublish === null) {
      this.receive.queue(queueSnapshot);
    }

    if (memoriesSnapshot !== null) {
      this.receive.memoriesUpdated?.(memoriesSnapshot);
    }

    this.coldStartIncomplete = false;
    return commitCursor;
  }

  private async drain() {
    if (this.running) return;
    this.running = true;
    const { signal } = this.controller;
    let coldBootstrapped = false;
    let usedBootstrap = false;
    try {
      while ((this.targetCursor > this.cursor || this.coldStartIncomplete) && !signal.aborted) {
        const startCursor = this.cursor;
        let pageCursor: number;

        if ((startCursor === 0 || this.coldStartIncomplete) && !coldBootstrapped) {
          coldBootstrapped = true;
          usedBootstrap = true;
          const bootstrapped = await this.bootstrapColdStart(signal, startCursor);
          if (bootstrapped === null || signal.aborted) return;
          pageCursor = bootstrapped;
        } else {
          let more = true;
          let cursor = startCursor;
          const upsertedMap = new Map<TrackId, Track>();
          const removedSet = new Set<TrackId>();
          const recordedMemories = new Map<MemoryId, MusicMemory>();
          const deletedMemoryIds = new Set<MemoryId>();
          const favoriteUpdates: Array<
            | { readonly kind: "snapshot"; readonly trackIds: ReadonlyArray<TrackId> }
            | {
                readonly kind: "toggle";
                readonly trackId: TrackId;
                readonly favorite: boolean;
                readonly updatedAtMs: number;
              }
          > = [];
          let latestPlaylists: ReadonlyArray<LibraryPlaylist> | null = null;
          const historyEntries: Array<ListeningHistoryEntry> = [];
          const queueUpdate: {
            full: PlaybackQueueState | null;
            patch: PlaybackQueueStatePatch | null;
          } = { full: null, patch: null };

          while (more && !signal.aborted) {
            const response = await this.fetchApi(
              `/api/sync/events?cursor=${cursor}&limit=${SYNC_EVENTS_PAGE_LIMIT}&favorites=delta`,
              { signal },
            );
            if (signal.aborted) return;
            if (response.status === 401) {
              this.handleUnauthorized();
              return;
            }
            if (!response.ok) throw new Error("Sync unavailable");
            const page = parseSyncEventsResponse(await response.json());
            if (signal.aborted) return;
            if (
              page.fromCursor !== cursor ||
              page.cursor < cursor ||
              page.cursor > page.serverMaxCursor ||
              (page.hasMore && page.cursor === cursor)
            )
              throw new Error("Invalid sync cursor");
            if (page.events.length > SYNC_EVENTS_PAGE_LIMIT) {
              throw new Error("Invalid sync page size");
            }
            for (const event of page.events) {
              if (event.cursor <= cursor || event.cursor > page.cursor)
                throw new Error("Unordered sync events");
              cursor = event.cursor;
              switch (event._tag) {
                case "TrackUpserted":
                  removedSet.delete(event.track.id);
                  upsertedMap.set(event.track.id, event.track);
                  break;
                case "TrackRemoved":
                  upsertedMap.delete(event.trackId);
                  removedSet.add(event.trackId);
                  break;
                case "PlaylistsChanged":
                  latestPlaylists = event.playlists;
                  break;
                case "FavoritesChanged": {
                  const lastFavoriteUpdate = favoriteUpdates[favoriteUpdates.length - 1];
                  if (lastFavoriteUpdate?.kind === "snapshot") {
                    favoriteUpdates[favoriteUpdates.length - 1] = {
                      kind: "snapshot",
                      trackIds: event.trackIds,
                    };
                  } else {
                    favoriteUpdates.push({ kind: "snapshot", trackIds: event.trackIds });
                  }
                  break;
                }
                case "FavoriteToggled":
                  favoriteUpdates.push({
                    kind: "toggle",
                    trackId: event.trackId,
                    favorite: event.favorite,
                    updatedAtMs: event.updatedAtMs,
                  });
                  break;
                case "HistoryChanged":
                  historyEntries.push(event.entry);
                  break;
                case "QueueChanged":
                  queueUpdate.full = event.queue;
                  queueUpdate.patch = null;
                  break;
                case "QueueStateChanged":
                  if (
                    queueUpdate.full !== null &&
                    (queueUpdate.full.membershipRevision ?? queueUpdate.full.revision) ===
                      event.state.membershipRevision
                  ) {
                    queueUpdate.full = {
                      ...queueUpdate.full,
                      currentIndex: event.state.currentIndex,
                      positionMs: event.state.positionMs,
                      isPlaying: event.state.isPlaying,
                      revision: event.state.revision,
                      membershipRevision: event.state.membershipRevision,
                      updatedAtMs: event.state.updatedAtMs,
                    };
                    queueUpdate.patch = null;
                  } else {
                    queueUpdate.full = null;
                    queueUpdate.patch = event.state;
                  }
                  break;
                case "MemoryRecorded":
                  deletedMemoryIds.delete(event.memory.id);
                  recordedMemories.set(event.memory.id, event.memory);
                  break;
                case "MemoryDeleted":
                  recordedMemories.delete(event.memoryId);
                  deletedMemoryIds.add(event.memoryId);
                  break;
              }
            }
            cursor = Math.max(cursor, page.cursor);
            more = page.hasMore;
            if (!more && page.serverMaxCursor > cursor) {
              cursor = page.serverMaxCursor;
            }
          }
          if (signal.aborted) return;
          pageCursor = cursor;
          if (upsertedMap.size > 0 || removedSet.size > 0) {
            if (this.receive.libraryDelta) {
              await this.receive.libraryDelta(
                [...upsertedMap.values()],
                [...removedSet],
                pageCursor,
              );
            } else {
              await this.receive.library();
            }
          }
          if (favoriteUpdates.length > 0) {
            const replayed = await this.replayPendingFavoritesIfPending();
            if (signal.aborted) return;
            if (!replayed) {
              for (const update of favoriteUpdates) {
                if (update.kind === "snapshot") {
                  this.receive.favorites(update.trackIds);
                } else {
                  this.receive.favoriteToggled?.(
                    update.trackId,
                    update.favorite,
                    update.updatedAtMs,
                  );
                }
              }
            }
          }
          if (historyEntries.length > 0) {
            if (this.receive.historyEntries) {
              this.receive.historyEntries(historyEntries);
            } else {
              for (const entry of historyEntries) {
                this.receive.historyEntry(entry);
              }
            }
          }
          if (queueUpdate.full !== null) {
            this.receive.queue(queueUpdate.full);
          } else if (queueUpdate.patch !== null) {
            this.receive.queueState?.(queueUpdate.patch);
          }
          if (latestPlaylists !== null) {
            this.receive.playlists?.(latestPlaylists);
          }
          for (const memoryId of deletedMemoryIds) {
            this.receive.memoryDeleted?.(memoryId);
          }
          for (const memory of recordedMemories.values()) {
            this.receive.memoryRecorded?.(memory);
          }
        }

        if (!signal.aborted) {
          const previousCursor = this.cursor;
          this.cursor = Math.max(this.cursor, pageCursor);
          if (!usedBootstrap || previousCursor !== this.cursor) {
            await this.receive.onCursor?.(this.cursor);
          }
        }
        if (pageCursor <= startCursor && !(startCursor === 0 && this.targetCursor > this.cursor)) {
          // A successful response made no forward cursor progress; clamp any stale
          // targetCursor so the finally block does not spin in a recursive drain loop.
          if (this.targetCursor > this.cursor) {
            this.targetCursor = this.cursor;
          }
          break;
        }
      }
    } catch {
      if (!signal.aborted) this.socket?.close();
    } finally {
      this.running = false;
      if (
        this.targetCursor > this.cursor &&
        this.enabled() &&
        this.socket?.readyState === WebSocket.OPEN
      )
        void this.drain();
    }
  }
  private async flushPendingPublish(message: QueuePublishPayload): Promise<void> {
    if (!this.authenticated || !isNavigatorOnline()) return;
    const url = message._tag === "UpdatePlaybackState" ? "/api/queue/state" : "/api/queue";
    const method = message._tag === "UpdatePlaybackState" ? "PATCH" : "PUT";
    try {
      const response = await this.fetchApi(url, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(message.input),
        keepalive: true,
      });
      if (response.status === 401) {
        if (this.pendingPublish === message) this.pendingPublish = null;
        this.handleUnauthorized();
        return;
      }
      if (response.status === 409) {
        if (this.pendingPublish === message) this.pendingPublish = null;
        const body = (await response.json().catch(() => null)) as unknown;
        if (Predicate.isObject(body) && body.queue !== undefined) {
          try {
            const serverQueue = parsePlaybackQueueState(body.queue);
            this.receive.queue(serverQueue, true);
          } catch {
            // Ignore malformed 409 payload.
          }
        }
        return;
      }
      if (!response.ok) return;
      if (this.pendingPublish === message) this.pendingPublish = null;
      const body = (await response.json().catch(() => null)) as unknown;
      if (body !== null) {
        const rawQueue = Predicate.isObject(body) && body.queue !== undefined ? body.queue : body;
        try {
          const savedQueue = parsePlaybackQueueState(rawQueue);
          this.receive.queue(savedQueue);
        } catch {
          const rawPatch = Predicate.isObject(body) && body.state !== undefined ? body.state : body;
          const patch = parsePlaybackQueueStatePatch(rawPatch);
          this.receive.queueState?.(patch);
        }
      }
    } catch {
      // Keep pendingPublish retained so it flushes on next online or WS Hello.
    }
  }
  publish(payload: UpdatePlaybackQueueInput | QueuePublishPayload) {
    const message: QueuePublishPayload =
      "_tag" in payload ? payload : { _tag: "UpdateQueue", input: payload };
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.pendingPublish = null;
      this.socket.send?.(JSON.stringify(message));
      return;
    }
    this.pendingPublish = message;
    if (this.authenticated && isNavigatorOnline()) {
      void this.flushPendingPublish(message);
    }
  }
}

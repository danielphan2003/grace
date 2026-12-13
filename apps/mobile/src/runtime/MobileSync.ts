// @effect-diagnostics globalFetch:off globalTimers:off -- mobile HTTP, WebSocket and reconnect lifecycle.
import { nextReconnectDelayMs } from "@grace/client-runtime";
import {
  ListeningHistoryResponse,
  type PlaybackQueueState,
  type SyncDeltaResponse,
  type Track,
  TrackId,
  WsServerMessage,
} from "@grace/contracts";
import { shouldKeepLiveConnection } from "@grace/domain";
import {
  META_RECENT_TRACK_IDS,
  MAX_RECENT_TRACKS,
  normalizeServerUrl,
  toTrackIdSet,
  sanitizeErrorMessage,
  type MobileWebSocketLike,
  type RuntimeContext,
} from "./MobileState.ts";
interface PendingFavoriteOp {
  readonly trackId: string;
  readonly isFavorite: boolean;
}

const toWsUrl = (baseUrl: string, ticket: string): string => {
  const wsBase = baseUrl.replace(/^http:/iu, "ws:").replace(/^https:/iu, "wss:");
  return `${wsBase}/api/ws?ticket=${encodeURIComponent(ticket)}`;
};

export class MobileSync {
  private readonly context: RuntimeContext;
  constructor(context: RuntimeContext) {
    this.context = context;
  }
  private get state() {
    return this.context.state;
  }
  private get deps() {
    return this.context.deps;
  }
  private foreground = new AbortController();
  suspend() {
    this.foreground.abort();
    this.foreground = new AbortController();
    this.disconnectWebSocket();
    this.context.setState({ isSyncing: false });
  }
  private generation = 0;
  private historyRevision = 0;
  readonly historyPositions = new Map<TrackId, number>();
  private enabled() {
    return (
      !this.context.disposed &&
      shouldKeepLiveConnection({
        appVisible: this.context.appVisible,
        authenticated:
          this.state.authToken.trim().length > 0 || this.state.connectionState === "online",
      })
    );
  }
  private readonly pendingFavoriteRequests = new Set<Promise<void>>();
  private wsReconnectTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private ws: MobileWebSocketLike | null = null;
  private wsReconnectAttempt = 0;
  recordLocalPlay(trackId: TrackId, positionMs: number): void {
    this.historyPositions.set(trackId, positionMs);
    this.remember(trackId);
    if (this.state.connectionState === "online" || this.state.authToken.trim().length > 0) {
      const baseUrl = normalizeServerUrl(this.state.serverUrl);
      void this.deps
        .fetcher(`${baseUrl}/api/history/play`, {
          method: "POST",
          headers: { ...this.authHeaders(), "content-type": "application/json" },
          body: JSON.stringify({ trackId, positionMs: Math.max(0, Math.floor(positionMs)) }),
        })
        .catch(() => undefined);
    }
  }

  authHeaders(): Record<string, string> {
    const token = this.state.authToken.trim();
    return token.length > 0 ? { Authorization: `Bearer ${token}` } : {};
  }

  private scheduleWsReconnect(): void {
    if (
      this.context.disposed ||
      !this.context.appVisible ||
      this.state.connectionState === "auth-expired" ||
      this.state.authToken.trim().length === 0
    ) {
      return;
    }
    if (this.wsReconnectTimeoutId !== null) {
      clearTimeout(this.wsReconnectTimeoutId);
    }
    const delayMs = nextReconnectDelayMs(this.wsReconnectAttempt);
    this.wsReconnectAttempt += 1;
    this.wsReconnectTimeoutId = setTimeout(() => {
      this.wsReconnectTimeoutId = null;
      void this.connectWebSocket();
    }, delayMs);
  }

  private applyRemoteQueue(queueState: PlaybackQueueState): void {
    if (this.state.playback.state !== "idle") return;
    const byId = new Map<string, Track>();
    for (const track of this.state.queue) byId.set(track.id, track);
    for (const track of this.state.tracks) byId.set(track.id, track);
    const missing = queueState.trackIds.some((id) => !byId.has(id));
    if (missing) {
      for (const track of JSON.parse(
        this.deps.store.searchTracksJson("", this.deps.store.getTrackCount()),
      ) as ReadonlyArray<Track>) {
        byId.set(track.id, track);
      }
    }
    const resolved: Array<Track> = [];
    for (const id of queueState.trackIds) {
      const match = byId.get(id);
      if (match !== undefined) resolved.push(match);
    }
    const nextIndex =
      queueState.currentIndex >= 0 && queueState.currentIndex < resolved.length
        ? queueState.currentIndex
        : resolved.length > 0
          ? 0
          : -1;
    const nextTrack = nextIndex >= 0 ? (resolved[nextIndex] ?? null) : null;
    this.context.setState({
      queue: resolved,
      queueSourceLabel: "Synced queue",
      shuffle: false,
      currentIndex: nextIndex,
      currentTrack: nextTrack,
    });
    this.context.persistQueueState(resolved, nextIndex, "Synced queue");
  }

  private handleWsMessage(rawData: unknown): void {
    if (typeof rawData !== "string") return;
    let message: WsServerMessage;
    try {
      message = WsServerMessage.make(JSON.parse(rawData));
    } catch {
      return;
    }
    if (message._tag === "Hello") {
      this.wsReconnectAttempt = 0;
      this.context.setState({ wsStatus: "live", connectionState: "online" });
      if (message.syncCursor > this.state.syncCursor) {
        void this.syncLibrary({ silent: true });
      }
      if (this.state.queue.length === 0 && message.queue.trackIds.length > 0) {
        this.applyRemoteQueue(message.queue);
      }
      return;
    }
    if (message._tag === "LibraryUpdated") {
      void this.syncLibrary({ silent: true });
      return;
    }
    if (message._tag === "FavoritesUpdated") {
      if (this.pendingFavoriteRequests.size || this.deps.store.getPendingFavoriteOpsJson() !== "[]")
        return;
      const favoriteIds = toTrackIdSet(message.trackIds);
      try {
        this.deps.store.setFavoriteIds([...favoriteIds]);
      } catch {
        // Ignore if store is closed.
      }
      this.context.setState({ favoriteIds });
      return;
    }
    if (message._tag === "QueueUpdated") {
      this.applyRemoteQueue(message.queue);
      return;
    }

    if (message._tag === "HistoryUpdated") {
      this.historyPositions.set(message.entry.trackId, message.entry.lastPositionMs);
      this.remember(message.entry.trackId);
      void this.refreshHistory();
    }
  }
  private remember(trackId: TrackId) {
    this.historyRevision++;
    const recentTrackIds = [
      trackId,
      ...this.state.recentTrackIds.filter((id) => id !== trackId),
    ].slice(0, MAX_RECENT_TRACKS);
    this.context.setState({ recentTrackIds });
    try {
      this.deps.store.setMeta(META_RECENT_TRACK_IDS, JSON.stringify(recentTrackIds));
    } catch {
      /* Listening can continue if local storage is full. */
    }
  }
  async refreshHistory() {
    if (!this.context.appVisible || this.context.disposed) return;
    const revision = ++this.historyRevision;
    const { serverUrl, authToken } = this.state;
    try {
      const response = await this.deps.fetcher(
        normalizeServerUrl(this.state.serverUrl) + "/api/history?limit=" + MAX_RECENT_TRACKS,
        { headers: this.authHeaders(), signal: this.foreground.signal },
      );
      if (!response.ok) return;
      const { entries } = ListeningHistoryResponse.make(await response.json());
      if (
        revision !== this.historyRevision ||
        serverUrl !== this.state.serverUrl ||
        authToken !== this.state.authToken ||
        !this.context.appVisible ||
        this.context.disposed
      )
        return;
      this.historyPositions.clear();
      for (const entry of entries) this.historyPositions.set(entry.trackId, entry.lastPositionMs);
      const recentTrackIds = [...new Set(entries.map((entry) => entry.trackId))].slice(
        0,
        MAX_RECENT_TRACKS,
      );
      this.context.setState({ recentTrackIds });
      this.deps.store.setMeta(META_RECENT_TRACK_IDS, JSON.stringify(recentTrackIds));
    } catch {
      // Older servers and offline sessions keep local history.
    }
  }
  async connectWebSocket(): Promise<void> {
    if (!this.enabled()) return;
    if (this.state.wsStatus === "connecting" || this.state.wsStatus === "live") {
      return;
    }
    if (this.wsReconnectTimeoutId !== null) {
      clearTimeout(this.wsReconnectTimeoutId);
      this.wsReconnectTimeoutId = null;
    }

    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    const attempt = ++this.generation;
    this.context.setState({ wsStatus: "connecting" });

    try {
      const res = await this.deps.fetcher(`${baseUrl}/api/auth/ws-ticket`, {
        signal: this.foreground.signal,
        method: "POST",
        headers: this.authHeaders(),
      });
      if (attempt !== this.generation) return;
      if (res.status === 401) {
        this.context.setState({
          wsStatus: "disconnected",
          connectionState: "auth-expired",
        });
        return;
      }
      if (!res.ok) {
        this.context.setState({ wsStatus: "disconnected" });
        this.scheduleWsReconnect();
        return;
      }
      const data = (await res.json()) as { readonly ticket?: string };
      if (attempt !== this.generation) return;
      if (typeof data.ticket !== "string" || data.ticket.length === 0) {
        this.context.setState({ wsStatus: "disconnected" });
        this.scheduleWsReconnect();
        return;
      }
      if (!this.enabled()) {
        this.context.setState({ wsStatus: "disconnected" });
        return;
      }
      const wsUrl = toWsUrl(baseUrl, data.ticket);
      const socket = this.deps.createWebSocket
        ? this.deps.createWebSocket(wsUrl)
        : typeof WebSocket === "function"
          ? (new WebSocket(wsUrl) as unknown as MobileWebSocketLike)
          : null;
      if (socket === null) {
        this.context.setState({ wsStatus: "disconnected" });
        return;
      }
      this.ws = socket;
      socket.addEventListener("open", () => {
        if (this.ws !== socket) return;
        this.wsReconnectAttempt = 0;
        this.context.setState({ wsStatus: "live", connectionState: "online" });
      });
      socket.addEventListener("message", (event) => {
        if (this.ws !== socket) return;
        this.handleWsMessage(event.data);
      });
      socket.addEventListener("error", () => {
        // Close handler manages state transitions and backoff reconnects.
      });
      socket.addEventListener("close", () => {
        if (this.ws !== socket) return;
        this.ws = null;
        this.context.setState({ wsStatus: "disconnected" });
        this.scheduleWsReconnect();
      });
    } catch {
      if (attempt !== this.generation) return;
      this.context.setState({ wsStatus: "disconnected" });
      this.scheduleWsReconnect();
    }
  }

  disconnectWebSocket(): void {
    this.generation++;
    if (this.wsReconnectTimeoutId !== null) {
      clearTimeout(this.wsReconnectTimeoutId);
      this.wsReconnectTimeoutId = null;
    }
    this.wsReconnectAttempt = 0;
    const socket = this.ws;
    this.ws = null;
    if (socket !== null) {
      try {
        socket.close();
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }
    if (this.state.wsStatus !== "disconnected") {
      this.context.setState({ wsStatus: "disconnected" });
    }
  }

  toggleFavorite(trackId: TrackId): void {
    const next = new Set(this.state.favoriteIds);
    const shouldFav = !next.has(trackId);
    if (shouldFav) {
      next.add(trackId);
    } else {
      next.delete(trackId);
    }
    try {
      this.deps.store.setFavoriteIds([...next]);
    } catch {
      // Ignore if store has not opened yet.
    }
    this.context.setState({ favoriteIds: next });
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    const req = this.deps
      .fetcher(`${baseUrl}/api/tracks/${encodeURIComponent(trackId)}/favorite`, {
        method: shouldFav ? "PUT" : "DELETE",
        headers: this.authHeaders(),
      })
      .then((res) => {
        if (!res.ok) {
          try {
            this.deps.store.enqueueFavoriteOp(trackId, shouldFav);
          } catch {
            // Ignore if store is closed.
          }
        }
      })
      .catch(() => {
        try {
          this.deps.store.enqueueFavoriteOp(trackId, shouldFav);
        } catch {
          // Ignore if store is closed.
        }
      })
      .finally(() => {
        this.pendingFavoriteRequests.delete(req);
      });
    this.pendingFavoriteRequests.add(req);
  }

  private async flushPendingFavoriteOps(baseUrl: string, signal: AbortSignal) {
    const raw = this.deps.store.getPendingFavoriteOpsJson();
    let ops: ReadonlyArray<PendingFavoriteOp>;
    try {
      ops = JSON.parse(raw) as ReadonlyArray<PendingFavoriteOp>;
    } catch {
      return;
    }
    if (!Array.isArray(ops) || ops.length === 0) return;
    let allFlushed = true;
    for (const op of ops) {
      if (signal.aborted) return;
      try {
        const res = await this.deps.fetcher(
          `${baseUrl}/api/tracks/${encodeURIComponent(op.trackId)}/favorite`,
          {
            signal,
            method: op.isFavorite ? "PUT" : "DELETE",
            headers: this.authHeaders(),
          },
        );
        if (!res.ok) {
          allFlushed = false;
          break;
        }
      } catch {
        allFlushed = false;
        break;
      }
    }
    if (allFlushed && !signal.aborted && raw === this.deps.store.getPendingFavoriteOpsJson()) {
      this.deps.store.clearPendingFavoriteOps();
    }
  }

  async syncLibrary(options?: { readonly silent?: boolean }): Promise<void> {
    if (!this.context.appVisible || this.context.disposed || this.state.isSyncing) return;
    const { signal } = this.foreground;
    const silent = options?.silent === true;
    const baseUrl = normalizeServerUrl(this.state.serverUrl);
    this.context.setState(
      silent ? { isSyncing: true } : { isSyncing: true, statusMessage: "Syncing library..." },
    );

    try {
      if (this.pendingFavoriteRequests.size > 0) {
        await Promise.all(this.pendingFavoriteRequests);
      }

      let cursor = this.deps.store.getSyncCursor();
      let hasMore = true;
      let totalUpserted = 0;
      let totalRemoved = 0;
      let didResetForRegression = false;

      while (hasMore) {
        if (signal.aborted) return;
        const res = await this.deps.fetcher(`${baseUrl}/api/sync?cursor=${cursor}&limit=200`, {
          signal,
          headers: this.authHeaders(),
        });
        if (res.status === 401) {
          this.context.setState({
            isSyncing: false,
            connectionState: "auth-expired",
            statusMessage: "Session expired. Please sign in again.",
          });
          return;
        }
        if (!res.ok) {
          throw new Error(`Sync failed (${res.status})`);
        }
        const delta = (await res.json()) as SyncDeltaResponse;
        if (signal.aborted) return;
        if (
          delta.hasMore &&
          delta.cursor <= cursor &&
          !(delta.serverMaxCursor !== undefined && delta.serverMaxCursor < cursor)
        )
          throw new Error("Sync cursor did not advance.");
        if (
          !didResetForRegression &&
          delta.serverMaxCursor !== undefined &&
          delta.serverMaxCursor < cursor
        ) {
          didResetForRegression = true;
          cursor = 0;
          this.deps.store.setSyncCursor(0);
          totalUpserted = 0;
          totalRemoved = 0;
          hasMore = true;
          continue;
        }
        if (delta.upsertedTracks.length > 0) {
          totalUpserted += this.deps.store.upsertTracksJson(JSON.stringify(delta.upsertedTracks));
        }
        if (delta.removedTrackIds.length > 0) {
          totalRemoved += this.deps.store.removeTrackIds([...delta.removedTrackIds]);
        }
        cursor = delta.cursor;
        this.deps.store.setSyncCursor(cursor);
        hasMore = delta.hasMore;
      }

      await this.flushPendingFavoriteOps(baseUrl, signal);
      if (signal.aborted) return;

      const beforeFavorites = this.state.favoriteIds;
      try {
        const favRes = await this.deps.fetcher(`${baseUrl}/api/favorites`, {
          signal,
          headers: this.authHeaders(),
        });
        if (
          favRes.ok &&
          this.deps.store.getPendingFavoriteOpsJson() === "[]" &&
          !this.pendingFavoriteRequests.size
        ) {
          const favJson = (await favRes.json()) as { readonly trackIds?: ReadonlyArray<TrackId> };
          if (
            !signal.aborted &&
            this.state.favoriteIds === beforeFavorites &&
            Array.isArray(favJson.trackIds)
          ) {
            const favoriteIds = toTrackIdSet(favJson.trackIds);
            this.context.setState({ favoriteIds });
            this.deps.store.setFavoriteIds([...favoriteIds]);
          }
        }
      } catch {
        // Non-fatal if favorites endpoint is temporarily unreachable.
      }

      if (signal.aborted) return;
      await this.refreshHistory();
      if (signal.aborted) return;
      const trackCount = this.deps.store.getTrackCount();
      const tracks =
        totalUpserted || totalRemoved || trackCount !== this.state.trackCount
          ? this.context.readLocalTracks(this.state.query)
          : this.state.tracks;
      this.context.setState({
        isSyncing: false,
        connectionState: "online",
        tracks,
        trackCount,
        syncCursor: cursor,
        ...(silent
          ? {}
          : {
              statusMessage: `Synced ${totalUpserted} updated, ${totalRemoved} removed (${trackCount} local).`,
            }),
      });
    } catch (error) {
      if (signal.aborted) return;
      this.context.setState({
        isSyncing: false,
        connectionState: this.state.connectionState === "auth-expired" ? "auth-expired" : "offline",
        ...(silent ? {} : { statusMessage: sanitizeErrorMessage(error, "Library sync failed.") }),
      });
    }
  }
}

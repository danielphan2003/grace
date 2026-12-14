// @effect-diagnostics globalFetch:off globalTimers:off globalRandom:off -- visibility controls browser sockets, catch-up requests, jittered retry timers.
import type {
  ListeningHistoryEntry,
  ListeningHistoryResponse,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  SyncEventsResponse,
  Track,
  TrackId,
  UpdatePlaybackQueueInput,
  UpdatePlaybackStateInput,
  WsServerMessage,
} from "@grace/contracts";
import { shouldKeepLiveConnection } from "@grace/domain";
import {
  isInt,
  isNonEmptyString,
  isRecord,
  isSyncCursor,
  parseSyncDeltaResponse,
  parseTrack,
} from "./Catalog.ts";

const HIDDEN_GRACE_MS = 5_000;

export const jitteredReconnectDelayMs = (attempt: number, randomUnit = Math.random()): number => {
  const base = Math.min(60_000, 1_000 * 2 ** Math.min(Math.max(0, attempt), 6));
  const offset = (Math.max(0, Math.min(1, randomUnit)) * 2 - 1) * 0.2;
  return Math.max(1, Math.round(base * (1 + offset)));
};

const isNavigatorOnline = (): boolean =>
  typeof navigator === "undefined" || navigator.onLine !== false;

export const parsePlaybackQueueState = (raw: unknown): PlaybackQueueState => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.userId) ||
    !Array.isArray(raw.trackIds) ||
    !raw.trackIds.every(isNonEmptyString) ||
    !isInt(raw.currentIndex) ||
    raw.currentIndex < -1 ||
    !isInt(raw.positionMs) ||
    raw.positionMs < 0 ||
    typeof raw.isPlaying !== "boolean" ||
    !isSyncCursor(raw.revision) ||
    (raw.membershipRevision !== undefined && !isSyncCursor(raw.membershipRevision)) ||
    !isInt(raw.updatedAtMs)
  ) {
    throw new Error("Invalid queue state");
  }
  return raw as unknown as PlaybackQueueState;
};

const parsePlaybackQueueStatePatch = (raw: unknown): PlaybackQueueStatePatch => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.userId) ||
    !isInt(raw.currentIndex) ||
    raw.currentIndex < -1 ||
    !isInt(raw.positionMs) ||
    raw.positionMs < 0 ||
    typeof raw.isPlaying !== "boolean" ||
    !isSyncCursor(raw.revision) ||
    !isSyncCursor(raw.membershipRevision) ||
    !isInt(raw.updatedAtMs)
  ) {
    throw new Error("Invalid queue state patch");
  }
  return raw as unknown as PlaybackQueueStatePatch;
};

const parseListeningHistoryEntry = (raw: unknown): ListeningHistoryEntry => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.trackId) ||
    !isInt(raw.lastPlayedAtMs) ||
    !isInt(raw.lastPositionMs) ||
    raw.lastPositionMs < 0 ||
    !isInt(raw.playCount) ||
    raw.playCount < 1
  ) {
    throw new Error("Invalid history entry");
  }
  return raw as unknown as ListeningHistoryEntry;
};

export const parseListeningHistoryResponse = (raw: unknown): ListeningHistoryResponse => {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) {
    throw new Error("Invalid listening history response");
  }
  for (const entry of raw.entries) {
    parseListeningHistoryEntry(entry);
  }
  return raw as unknown as ListeningHistoryResponse;
};

const parseFavoritesResponse = (raw: unknown): ReadonlyArray<TrackId> => {
  if (!isRecord(raw) || !Array.isArray(raw.trackIds) || !raw.trackIds.every(isNonEmptyString)) {
    throw new Error("Invalid favorites response");
  }
  return raw.trackIds as unknown as ReadonlyArray<TrackId>;
};

const parseWsServerMessage = (raw: unknown): WsServerMessage => {
  if (!isRecord(raw) || typeof raw._tag !== "string") {
    throw new Error("Invalid WS message");
  }
  switch (raw._tag) {
    case "Hello":
      if (!isRecord(raw.user) || !isNonEmptyString(raw.user.id) || !isSyncCursor(raw.syncCursor)) {
        throw new Error("Invalid Hello frame");
      }
      parsePlaybackQueueState(raw.queue);
      return raw as unknown as WsServerMessage;
    case "QueueUpdated":
      parsePlaybackQueueState(raw.queue);
      return raw as unknown as WsServerMessage;
    case "QueueStateUpdated":
      parsePlaybackQueueStatePatch(raw.state);
      return raw as unknown as WsServerMessage;
    case "LibraryUpdated":
      if (!isSyncCursor(raw.syncCursor)) throw new Error("Invalid LibraryUpdated frame");
      return raw as unknown as WsServerMessage;
    case "FavoritesUpdated":
      if (!Array.isArray(raw.trackIds) || !raw.trackIds.every(isNonEmptyString)) {
        throw new Error("Invalid FavoritesUpdated frame");
      }
      return raw as unknown as WsServerMessage;
    case "HistoryUpdated":
      parseListeningHistoryEntry(raw.entry);
      return raw as unknown as WsServerMessage;
    case "Pong":
      if (!isInt(raw.serverTimeMs)) throw new Error("Invalid Pong frame");
      return raw as unknown as WsServerMessage;
    default:
      throw new Error("Unknown WS message tag");
  }
};

const parseSyncEventsResponse = (raw: unknown): SyncEventsResponse => {
  if (
    !isRecord(raw) ||
    !isSyncCursor(raw.fromCursor) ||
    !isSyncCursor(raw.cursor) ||
    !isSyncCursor(raw.serverMaxCursor) ||
    typeof raw.hasMore !== "boolean" ||
    !Array.isArray(raw.events)
  ) {
    throw new Error("Invalid sync events response");
  }
  for (const event of raw.events) {
    if (!isRecord(event) || !isSyncCursor(event.cursor) || typeof event._tag !== "string") {
      throw new Error("Invalid sync event");
    }
    switch (event._tag) {
      case "TrackUpserted":
        parseTrack(event.track);
        break;
      case "TrackRemoved":
        if (!isNonEmptyString(event.trackId)) throw new Error("Invalid TrackRemoved");
        break;
      case "MemoryRecorded":
        if (!isRecord(event.memory) || !isNonEmptyString(event.memory.id)) {
          throw new Error("Invalid MemoryRecorded");
        }
        break;
      case "FavoritesChanged":
        if (
          !isNonEmptyString(event.userId) ||
          !Array.isArray(event.trackIds) ||
          !event.trackIds.every(isNonEmptyString)
        ) {
          throw new Error("Invalid FavoritesChanged");
        }
        break;
      case "QueueChanged":
        parsePlaybackQueueState(event.queue);
        break;
      case "QueueStateChanged":
        parsePlaybackQueueStatePatch(event.state);
        break;
      case "HistoryChanged":
        if (!isNonEmptyString(event.userId)) throw new Error("Invalid HistoryChanged");
        parseListeningHistoryEntry(event.entry);
        break;
      default:
        throw new Error("Unknown sync event tag");
    }
  }
  return raw as unknown as SyncEventsResponse;
};

export interface LiveSyncReceivers {
  status: (value: "live" | "offline") => void;
  isPlaying?: () => boolean;
  getCursor?: () => number | Promise<number>;
  onCursor?: (cursor: number) => Promise<void> | void;
  library: () => Promise<void>;
  libraryDelta?: (
    upserted: ReadonlyArray<Track>,
    removedIds: ReadonlyArray<TrackId>,
    cursor: number,
  ) => Promise<void> | void;
  flushLibrary?: () => Promise<boolean> | Promise<void> | void;
  favorites: (trackIds: ReadonlyArray<TrackId>) => void;
  hasPendingFavorites?: () => boolean;
  replayPendingFavorites?: () => Promise<boolean>;
  historyEntry: (entry: ListeningHistoryEntry) => void;
  historyEntries?: (entries: ReadonlyArray<ListeningHistoryEntry>) => void;
  replaceHistory?: (entries: ReadonlyArray<ListeningHistoryEntry>) => void;
  queue: (value: PlaybackQueueState, force?: boolean) => void;
  queueState?: (patch: PlaybackQueueStatePatch) => void;
}

export type QueuePublishPayload =
  | { readonly _tag: "UpdateQueue"; readonly input: UpdatePlaybackQueueInput }
  | { readonly _tag: "UpdatePlaybackState"; readonly input: UpdatePlaybackStateInput };

export class LiveSync {
  private socket: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;

  private cursor = 0;
  private cursorInitialized = false;
  private targetCursor = 0;
  private running = false;
  private controller = new AbortController();
  private authenticated = true;
  private pendingPublish: QueuePublishPayload | null = null;
  private bootstrapWsFavoritesSeen = false;
  private bootstrapWsHistoryEntries: Array<ListeningHistoryEntry> = [];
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
    clearTimeout(this.retry);
    this.retry = undefined;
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
    this.closeSocket();
  }
  reconcile = () => {
    if (!this.authenticated) {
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
    if (this.socket) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.controller = new AbortController();
    const url = new URL("/api/ws", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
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
          this.attempts = 0;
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
              socket.send(JSON.stringify(pending));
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
        case "FavoritesUpdated":
          this.bootstrapWsFavoritesSeen = true;
          if (this.receive.hasPendingFavorites?.() && this.receive.replayPendingFavorites) {
            void this.replayThenApplyFavorites(frame.trackIds, socket);
          } else {
            this.receive.favorites(frame.trackIds);
          }
          break;
        case "HistoryUpdated":
          if (this.running) {
            this.bootstrapWsHistoryEntries.push(frame.entry);
          }
          this.receive.historyEntry(frame.entry);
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
      this.receive.status("offline");
      if (this.enabled() && isNavigatorOnline())
        this.retry = setTimeout(this.reconcile, jitteredReconnectDelayMs(this.attempts++));
    });
    socket.addEventListener("error", () => socket.close());
  };
  private async replayThenSyncCursor(remoteCursor: number, socket: WebSocket) {
    try {
      await this.receive.replayPendingFavorites?.();
    } catch {
      // Pending favorite mutations remain persisted for the next reconnect.
    }
    if (this.socket !== socket || this.controller.signal.aborted) return;
    await this.handleSyncCursor(remoteCursor, socket);
  }
  private async replayThenApplyFavorites(trackIds: ReadonlyArray<TrackId>, socket: WebSocket) {
    let replayed = false;
    try {
      replayed = (await this.receive.replayPendingFavorites?.()) ?? false;
    } catch {
      // Pending favorite mutations remain persisted for the next reconnect.
    }
    if (this.socket !== socket || this.controller.signal.aborted) return;
    if (!replayed) {
      this.receive.favorites(trackIds);
    }
  }
  private async handleSyncCursor(remoteCursor: number, socket: WebSocket) {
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
    }
  }
  private async bootstrapColdStart(signal: AbortSignal): Promise<number | null> {
    const firstSyncRes = await fetch("/api/sync?cursor=0&limit=200", { signal });
    if (firstSyncRes.status === 401) {
      this.authenticated = false;
      this.reconcile();
      return null;
    }
    if (!firstSyncRes.ok) {
      throw new Error("Sync unavailable");
    }

    const firstPage = parseSyncDeltaResponse(await firstSyncRes.json());
    if (
      firstPage.fromCursor !== 0 ||
      firstPage.cursor < 0 ||
      (firstPage.hasMore && firstPage.cursor === 0)
    ) {
      throw new Error("Invalid sync cursor");
    }

    const boundaryCursor = Math.max(firstPage.cursor, firstPage.serverMaxCursor ?? 0);
    let cursor = firstPage.cursor;
    let observedMaxCursor = boundaryCursor;
    const upsertedMap = new Map<TrackId, Track>();
    const removedSet = new Set<TrackId>();

    for (const id of firstPage.removedTrackIds) {
      upsertedMap.delete(id);
      removedSet.add(id);
    }
    for (const track of firstPage.upsertedTracks) {
      removedSet.delete(track.id);
      upsertedMap.set(track.id, track);
    }

    this.bootstrapWsFavoritesSeen = false;
    this.bootstrapWsHistoryEntries = [];

    const fetchOptionalQueue = async (): Promise<Response | null> => {
      try {
        return await fetch("/api/queue", { signal });
      } catch (error) {
        if (signal.aborted) throw error;
        return null;
      }
    };

    const fetchRemainingSyncPages = async () => {
      let more = firstPage.hasMore;
      while (more && !signal.aborted) {
        const nextRes = await fetch(`/api/sync?cursor=${cursor}&limit=200`, { signal });
        if (nextRes.status === 401) {
          this.authenticated = false;
          this.reconcile();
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
        for (const id of page.removedTrackIds) {
          upsertedMap.delete(id);
          removedSet.add(id);
        }
        for (const track of page.upsertedTracks) {
          removedSet.delete(track.id);
          upsertedMap.set(track.id, track);
        }
        cursor = Math.max(cursor, page.cursor);
        observedMaxCursor = Math.max(observedMaxCursor, page.cursor, page.serverMaxCursor ?? 0);
        more = page.hasMore;
      }
      return !signal.aborted;
    };

    const [favRes, histRes, queueRes, syncOk] = await Promise.all([
      fetch("/api/favorites", { signal }),
      fetch("/api/history?limit=24", { signal }),
      fetchOptionalQueue(),
      fetchRemainingSyncPages(),
    ]);
    if (!syncOk || signal.aborted) return null;

    if (favRes.status === 401 || histRes.status === 401 || queueRes?.status === 401) {
      this.authenticated = false;
      this.reconcile();
      return null;
    }
    if (!favRes.ok || !histRes.ok) {
      throw new Error("Sync unavailable");
    }

    const [favRaw, histRaw, queueRaw] = await Promise.all([
      favRes.json() as Promise<unknown>,
      histRes.json() as Promise<unknown>,
      queueRes !== null && queueRes.ok
        ? (queueRes.json() as Promise<unknown>).catch(() => null)
        : Promise.resolve(null),
    ]);
    const favoriteTrackIds = parseFavoritesResponse(favRaw);
    const historySnapshot = parseListeningHistoryResponse(histRaw).entries;
    let queueSnapshot: PlaybackQueueState | null = null;
    if (queueRaw !== null) {
      try {
        queueSnapshot = parsePlaybackQueueState(queueRaw);
      } catch {
        queueSnapshot = null;
      }
    }
    if (signal.aborted) return null;

    const commitCursor = firstPage.serverMaxCursor !== undefined ? boundaryCursor : cursor;
    if (observedMaxCursor > commitCursor) {
      this.targetCursor = Math.max(this.targetCursor, observedMaxCursor);
    }

    if (upsertedMap.size > 0 || removedSet.size > 0) {
      if (this.receive.libraryDelta) {
        await this.receive.libraryDelta([...upsertedMap.values()], [...removedSet], commitCursor);
        await this.receive.flushLibrary?.();
      } else {
        await this.receive.library();
      }
    }
    if (signal.aborted) return null;

    let replayed = false;
    if (this.receive.hasPendingFavorites?.() && this.receive.replayPendingFavorites) {
      try {
        replayed = await this.receive.replayPendingFavorites();
      } catch {
        // Pending favorite mutations remain persisted for the next reconnect.
      }
    }
    if (signal.aborted) return null;
    if (!replayed && !this.bootstrapWsFavoritesSeen) {
      this.receive.favorites(favoriteTrackIds);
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

    return commitCursor;
  }

  private async drain() {
    if (this.running) return;
    this.running = true;
    const { signal } = this.controller;
    let coldBootstrapped = false;
    try {
      while (this.targetCursor > this.cursor && !signal.aborted) {
        const startCursor = this.cursor;
        let pageCursor: number;

        if (startCursor === 0 && !coldBootstrapped) {
          coldBootstrapped = true;
          const bootstrapped = await this.bootstrapColdStart(signal);
          if (bootstrapped === null || signal.aborted) return;
          pageCursor = bootstrapped;
        } else {
          let more = true;
          let cursor = startCursor;
          const upsertedMap = new Map<TrackId, Track>();
          const removedSet = new Set<TrackId>();
          let latestFavorites: ReadonlyArray<TrackId> | null = null;
          const historyEntries: Array<ListeningHistoryEntry> = [];
          const queueUpdate: {
            full: PlaybackQueueState | null;
            patch: PlaybackQueueStatePatch | null;
          } = { full: null, patch: null };

          while (more && !signal.aborted) {
            const response = await fetch(`/api/sync/events?cursor=${cursor}&limit=200`, { signal });
            if (response.status === 401) {
              this.authenticated = false;
              this.reconcile();
              return;
            }
            if (!response.ok) throw new Error("Sync unavailable");
            const page = parseSyncEventsResponse(await response.json());
            if (
              page.fromCursor !== cursor ||
              page.cursor < cursor ||
              (page.hasMore && page.cursor === cursor)
            )
              throw new Error("Invalid sync cursor");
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
                case "FavoritesChanged":
                  latestFavorites = event.trackIds;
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
          if (latestFavorites !== null) {
            let replayed = false;
            if (this.receive.hasPendingFavorites?.() && this.receive.replayPendingFavorites) {
              try {
                replayed = await this.receive.replayPendingFavorites();
              } catch {
                // Pending favorite mutations remain persisted for the next reconnect.
              }
            }
            if (signal.aborted) return;
            if (!replayed) {
              this.receive.favorites(latestFavorites);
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
        }

        if (!signal.aborted) {
          this.cursor = Math.max(this.cursor, pageCursor);
          await this.receive.onCursor?.(this.cursor);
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
      const response = await fetch(url, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(message.input),
        keepalive: true,
      });
      if (response.status === 401) {
        if (this.pendingPublish === message) this.pendingPublish = null;
        this.authenticated = false;
        this.reconcile();
        return;
      }
      if (response.status === 409) {
        if (this.pendingPublish === message) this.pendingPublish = null;
        const body = (await response.json().catch(() => null)) as unknown;
        if (isRecord(body) && body.queue !== undefined) {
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
        const rawQueue = isRecord(body) && body.queue !== undefined ? body.queue : body;
        try {
          const savedQueue = parsePlaybackQueueState(rawQueue);
          this.receive.queue(savedQueue);
        } catch {
          const rawPatch = isRecord(body) && body.state !== undefined ? body.state : body;
          try {
            const patch = parsePlaybackQueueStatePatch(rawPatch);
            this.receive.queueState?.(patch);
          } catch {
            // Minimal mocks may return {} for PUT /api/queue.
          }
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
      this.socket.send(JSON.stringify(message));
      return;
    }
    this.pendingPublish = message;
    if (this.authenticated && isNavigatorOnline()) {
      void this.flushPendingPublish(message);
    }
  }
}

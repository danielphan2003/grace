// @effect-diagnostics globalFetch:off globalTimers:off -- visibility controls browser sockets, catch-up requests and retry timers.
import {
  SyncEventsResponse,
  WsServerMessage,
  type PlaybackQueueState,
  type UpdatePlaybackQueueInput,
} from "@grace/contracts";
import { shouldKeepLiveConnection } from "@grace/domain";

interface Receivers {
  status: (value: "live" | "offline") => void;
  library: () => Promise<void>;
  favorites: () => Promise<void>;
  history: () => Promise<void>;
  queue: (value: PlaybackQueueState) => void;
}

export class LiveSync {
  private socket: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;

  private cursor = 0;

  private pending = new Set<string>();
  private running = false;
  private controller = new AbortController();
  private authenticated = true;
  private readonly receive: Receivers;
  constructor(receive: Receivers) {
    this.receive = receive;
  }
  private enabled() {
    return shouldKeepLiveConnection({
      appVisible: !document.hidden,
      authenticated: this.authenticated,
    });
  }
  reconcile = () => {
    if (!this.enabled()) {
      clearTimeout(this.retry);
      this.controller.abort();
      const socket = this.socket;
      this.socket = null;
      socket?.close();
      this.receive.status("offline");
      return;
    }
    if (this.socket) return;
    clearTimeout(this.retry);
    this.controller = new AbortController();
    const url = new URL("/api/ws", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket || typeof event.data !== "string") return;
      let frame: WsServerMessage;
      try {
        frame = WsServerMessage.make(JSON.parse(event.data));
      } catch {
        return;
      }
      if (frame._tag === "Hello") {
        this.attempts = 0;
        this.receive.status("live");
        this.receive.queue(frame.queue);
        if (this.cursor === 0 || this.cursor > frame.syncCursor) this.cursor = frame.syncCursor;
        this.pending.add("LibraryUpdated");
        this.pending.add("FavoritesUpdated");
        this.pending.add("HistoryUpdated");
      }
      this.pending.add(frame._tag);
      void this.drain();
    });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (!this.attempts && this.enabled()) {
        void this.receive.library();
        void this.receive.history();
        void this.receive.favorites();
      }
      this.receive.status("offline");
      if (this.enabled())
        this.retry = setTimeout(this.reconcile, Math.min(60000, 1000 * 2 ** this.attempts++));
    });
    socket.addEventListener("error", () => socket.close());
  };
  private async drain() {
    if (this.running) return;
    this.running = true;
    const { signal } = this.controller;
    try {
      while (this.pending.size && !signal.aborted) {
        const dirty = this.pending;
        this.pending = new Set();
        let more = true;
        let cursor = this.cursor;
        while (more) {
          const response = await fetch(`/api/sync/events?cursor=${cursor}&limit=200`, { signal });
          if (response.status === 401) {
            this.authenticated = false;
            this.reconcile();
            return;
          }
          if (!response.ok) throw new Error("Sync unavailable");
          const page = SyncEventsResponse.make(await response.json());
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
              case "TrackRemoved":
                dirty.add("LibraryUpdated");
                break;
              case "FavoritesChanged":
                dirty.add("FavoritesUpdated");
                break;
              case "HistoryChanged":
                dirty.add("HistoryUpdated");
                break;
              case "QueueChanged":
                this.receive.queue(event.queue);
                break;
            }
          }
          cursor = page.cursor;
          more = page.hasMore;
        }
        if (signal.aborted) return;
        await Promise.all([
          dirty.has("LibraryUpdated") && this.receive.library(),
          dirty.has("FavoritesUpdated") && this.receive.favorites(),
          dirty.has("HistoryUpdated") && this.receive.history(),
        ]);
        if (!signal.aborted) this.cursor = cursor;
      }
    } catch {
      if (!signal.aborted) this.socket?.close();
    } finally {
      this.running = false;
      if (this.pending.size && this.enabled() && this.socket?.readyState === WebSocket.OPEN)
        void this.drain();
    }
  }
  publish(input: UpdatePlaybackQueueInput) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ _tag: "UpdateQueue", input }));
    } else if (this.enabled() || input.isPlaying) {
      void fetch("/api/queue", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      }).catch(() => undefined);
    }
  }
}

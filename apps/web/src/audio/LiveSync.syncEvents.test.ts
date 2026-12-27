import type { Track, TrackId } from "@grace/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { LiveSync } from "./LiveSync.ts";

const tid = (id: string) => id as TrackId;

const track: Track = {
  id: tid("sync-page-track"),
  album: "Sync Album",
  title: "Sync Track",
  artist: "Sync Artist",
  durationMs: 2000,
  codec: "flac",
  hasLyrics: false,
  sizeBytes: 4,
  updatedAtMs: 0,
};

interface MockSocket {
  readyState: number;
  listeners: Map<string, Array<(event: unknown) => void>>;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  emit: (event: string, data: unknown) => void;
}

const setupLiveSyncEnv = (options: { readonly emitClose?: boolean } = {}) => {
  vi.stubGlobal("document", { hidden: false });
  vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
  vi.stubGlobal("navigator", { onLine: true });
  const sockets: Array<MockSocket> = [];
  class MockWebSocket {
    static OPEN = 1;
    readyState = 1;
    listeners = new Map<string, Array<(event: unknown) => void>>();
    send = vi.fn();
    close = vi.fn(() => {
      if (this.readyState === 3) return;
      this.readyState = 3;
      if (options.emitClose === true) this.emit("close", {});
    });
    addEventListener(event: string, callback: (event: unknown) => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(callback);
      this.listeners.set(event, list);
    }
    emit(event: string, data: unknown) {
      for (const callback of this.listeners.get(event) ?? []) callback(data);
    }
    constructor() {
      sockets.push(this);
    }
  }
  vi.stubGlobal("WebSocket", MockWebSocket);
  return { sockets };
};

const createSync = (
  overrides: Partial<ConstructorParameters<typeof LiveSync>[0]> = {},
  initialCursor = 10,
) =>
  new LiveSync(
    {
      status: vi.fn(),
      library: vi.fn(async () => undefined),
      libraryDelta: vi.fn(async () => undefined),
      favorites: vi.fn(),
      historyEntry: vi.fn(),
      queue: vi.fn(),
      playlists: vi.fn(),
      onCursor: vi.fn(),
      ...overrides,
    },
    initialCursor,
  );

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("LiveSync sync event page hardening", () => {
  it("applies a full 2000-event page exactly once with the bounded limit", async () => {
    const { sockets } = setupLiveSyncEnv();
    const events = Array.from({ length: 2000 }, (_, index) => ({
      _tag: "TrackUpserted" as const,
      cursor: 11 + index,
      track: { ...track, id: tid(`page-track-${index}`), title: `Track ${index}` },
    }));
    const requests: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        requests.push(url);
        return Response.json({
          fromCursor: 10,
          cursor: 2010,
          serverMaxCursor: 2010,
          hasMore: false,
          events,
        });
      }),
    );
    let doneResolve!: () => void;
    const done = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });
    const applied: Array<string> = [];
    const cursorUpdates: Array<number> = [];
    const sync = createSync({
      libraryDelta: async (upserts, _removed, cursor) => {
        for (const item of upserts) applied.push(item.id);
        cursorUpdates.push(cursor);
      },
      onCursor: (cursor) => {
        if (cursor === 2010) doneResolve();
      },
    });
    sync.reconcile();
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 2010 }),
    });
    await done;
    expect(requests).toEqual(["/api/sync/events?cursor=10&limit=2000&favorites=delta"]);
    expect(applied).toHaveLength(2000);
    expect(new Set(applied).size).toBe(2000);
    expect(cursorUpdates).toEqual([2010]);
    sync.dispose();
  });

  it("does not advance cursor or apply partial pages when a later page fails, then retries cleanly", async () => {
    vi.useFakeTimers();
    const { sockets } = setupLiveSyncEnv({ emitClose: true });
    let failSecondPage = true;
    const fetched: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("/api/sync/events")) fetched.push(url);
        if (url === "/api/sync/events?cursor=10&limit=2000&favorites=delta") {
          return Response.json({
            fromCursor: 10,
            cursor: 11,
            serverMaxCursor: 12,
            hasMore: true,
            events: [
              {
                _tag: "TrackUpserted",
                cursor: 11,
                track: { ...track, id: tid("retry-a"), title: "Retry A" },
              },
            ],
          });
        }
        if (url === "/api/sync/events?cursor=11&limit=2000&favorites=delta") {
          if (failSecondPage) return Response.json({ error: "unavailable" }, { status: 503 });
          return Response.json({
            fromCursor: 11,
            cursor: 12,
            serverMaxCursor: 12,
            hasMore: false,
            events: [
              {
                _tag: "TrackUpserted",
                cursor: 12,
                track: { ...track, id: tid("retry-b"), title: "Retry B" },
              },
            ],
          });
        }
        return Response.json({});
      }),
    );
    const applied: Array<string> = [];
    const cursorUpdates: Array<number> = [];
    let closedResolve!: () => void;
    const closed = new Promise<void>((resolve) => {
      closedResolve = resolve;
    });
    let doneResolve!: () => void;
    const done = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });
    const sync = createSync({
      libraryDelta: async (upserts, _removed, cursor) => {
        for (const item of upserts) applied.push(item.id);
        cursorUpdates.push(cursor);
      },
      onCursor: (cursor) => {
        if (cursor === 12) doneResolve();
      },
    });
    sync.reconcile();
    const firstSocket = sockets[0]!;
    const closeListener = firstSocket.listeners.get("close")?.[0];
    firstSocket.close = vi.fn(() => {
      if (firstSocket.readyState === 3) return;
      firstSocket.readyState = 3;
      closeListener?.({});
      closedResolve();
    });
    firstSocket.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 12 }),
    });
    await closed;
    expect(fetched).toEqual([
      "/api/sync/events?cursor=10&limit=2000&favorites=delta",
      "/api/sync/events?cursor=11&limit=2000&favorites=delta",
    ]);
    expect(applied).toEqual([]);
    expect(cursorUpdates).toEqual([]);

    failSecondPage = false;
    await vi.advanceTimersByTimeAsync(65_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 12 }),
    });
    await done;
    expect(applied).toEqual(["retry-a", "retry-b"]);
    expect(cursorUpdates).toEqual([12]);
    sync.dispose();
  });

  it("closes on malformed, unordered, or looping event pages without applying events", async () => {
    const responses = [
      new Response("{not-json", { status: 200 }),
      Response.json({
        fromCursor: 10,
        cursor: 11,
        serverMaxCursor: 11,
        hasMore: false,
        events: [{ _tag: "UnknownEvent", cursor: 11 }],
      }),
      Response.json({
        fromCursor: 10,
        cursor: 11,
        serverMaxCursor: 11,
        hasMore: false,
        events: [
          { _tag: "TrackUpserted", cursor: 11, track: { ...track, id: tid("dup-a") } },
          { _tag: "TrackUpserted", cursor: 11, track: { ...track, id: tid("dup-b") } },
        ],
      }),
      Response.json({
        fromCursor: 10,
        cursor: 10,
        serverMaxCursor: 10,
        hasMore: true,
        events: [],
      }),
      Response.json({
        fromCursor: 10,
        cursor: 11,
        serverMaxCursor: 11,
        hasMore: false,
        events: Array.from({ length: 2001 }, (_, index) => ({
          _tag: "TrackRemoved",
          cursor: 11,
          trackId: tid(`oversize-${index}`),
        })),
      }),
    ];
    for (const response of responses) {
      vi.unstubAllGlobals();
      const { sockets } = setupLiveSyncEnv();
      const applied = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => response.clone()),
      );
      let closedResolve!: () => void;
      const closed = new Promise<void>((resolve) => {
        closedResolve = resolve;
      });
      const sync = createSync({
        libraryDelta: async (upserts) => {
          applied(upserts);
        },
      });
      sync.reconcile();
      const socket = sockets[0]!;
      socket.close = vi.fn(() => {
        socket.readyState = 3;
        closedResolve();
      });
      socket.emit("message", {
        data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 11 }),
      });
      await closed;
      expect(applied).not.toHaveBeenCalled();
      sync.dispose();
    }
  });

  it("aborts an in-flight page request on dispose without applying its response", async () => {
    const { sockets } = setupLiveSyncEnv();
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((resolve) => {
            capturedSignal = init?.signal ?? undefined;
            resolveFetch = resolve;
          }),
      ),
    );
    const applied = vi.fn();
    const sync = createSync({
      libraryDelta: async (upserts) => {
        applied(upserts);
      },
    });
    sync.reconcile();
    sockets[0]!.emit("message", {
      data: JSON.stringify({ _tag: "LibraryUpdated", syncCursor: 12 }),
    });
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);
    sync.dispose();
    expect(capturedSignal?.aborted).toBe(true);
    resolveFetch(
      Response.json({
        fromCursor: 10,
        cursor: 12,
        serverMaxCursor: 12,
        hasMore: false,
        events: [
          {
            _tag: "TrackUpserted",
            cursor: 12,
            track: { ...track, id: tid("aborted-track") },
          },
        ],
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(applied).not.toHaveBeenCalled();
  });
});

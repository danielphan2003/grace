import {
  LOCAL_ENVIRONMENT_ID,
  STORAGE_KEY_LINKED_ENVIRONMENTS,
  type EnvironmentId,
} from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { GracePlayerStore } from "./GracePlayerStore.ts";

const tid = (id: string) => id as TrackId;

const makeTrack = (id: string, coverHash: string): Track => ({
  id: tid(id),
  album: "Album",
  title: id,
  artist: "Artist",
  durationMs: 120_000,
  codec: "flac",
  hasLyrics: false,
  sizeBytes: 1_000,
  updatedAtMs: 0,
  coverHash,
});

interface PrewarmInternals {
  state: {
    queue: ReadonlyArray<Track>;
    queueIndex: number;
    repeatMode: "off" | "all" | "one";
    cellularLossless: boolean;
    pinned: Set<TrackId>;
    trackEnvironments: Map<TrackId, EnvironmentId>;
  };
  sessions: Map<
    EnvironmentId,
    {
      api: {
        prewarmTrack: (trackId: TrackId, format?: string, bitrateKbps?: number) => Promise<void>;
      };
    }
  >;
  trackOrigins: Map<TrackId, never>;
  localDuplicateMap: Map<TrackId, TrackId>;
  cache: { isCached: (trackId: TrackId) => boolean };
  remoteExplicitlyUnlinked: boolean;
  prewarmAdjacentMedia: (index: number) => void;
}

const createStore = (queue: ReadonlyArray<Track>) => {
  const store = Object.create(GracePlayerStore.prototype) as GracePlayerStore;
  const internals = store as unknown as PrewarmInternals;
  internals.state = {
    queue,
    queueIndex: 0,
    repeatMode: "off",
    cellularLossless: false,
    pinned: new Set(),
    trackEnvironments: new Map(),
  };
  internals.sessions = new Map();
  internals.trackOrigins = new Map<TrackId, never>();
  internals.localDuplicateMap = new Map();
  internals.cache = { isCached: () => false };
  internals.remoteExplicitlyUnlinked = false;
  return internals;
};

const stubLocalStorage = (
  linkedEnvironments?: ReadonlyArray<{
    readonly id: string;
    readonly name?: string;
    readonly serverUrl: string;
  }>,
) => {
  const store = new Map<string, string>();
  if (linkedEnvironments !== undefined) {
    store.set(
      STORAGE_KEY_LINKED_ENVIRONMENTS,
      JSON.stringify(
        linkedEnvironments.map((environment) => ({
          id: environment.id,
          name: environment.name ?? environment.id,
          serverUrl: environment.serverUrl,
          authKind: "bearer",
          addedAtMs: 1,
        })),
      ),
    );
  }
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  });
};

const stubImage = () => {
  const sources: Array<string> = [];
  class MockImage {
    decoding = "";
    private value = "";
    set src(source: string) {
      this.value = source;
      sources.push(source);
    }
    get src() {
      return this.value;
    }
  }
  vi.stubGlobal("Image", MockImage);
  return sources;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("prewarmAdjacentMedia cover prefetch", () => {
  it("prewarms only the next track cover on lan-wifi", () => {
    stubLocalStorage();
    const sources = stubImage();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });
    const queue = [
      makeTrack("cur", "cover-cur"),
      makeTrack("next", "cover-next"),
      makeTrack("next2", "cover-next2"),
      makeTrack("next3", "cover-next3"),
      makeTrack("prev", "cover-prev"),
    ];
    const internals = createStore(queue);

    internals.prewarmAdjacentMedia(1);

    expect(sources).toEqual(["/api/covers/cover-next2?w=1024"]);
  });

  it("skips cover prefetch on cellular while keeping two-track audio prewarm", () => {
    stubLocalStorage();
    const sources = stubImage();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "cellular" } });
    const queue = [
      makeTrack("cur", "cover-cur"),
      makeTrack("next", "cover-next"),
      makeTrack("next2", "cover-next2"),
      makeTrack("next3", "cover-next3"),
    ];
    const internals = createStore(queue);
    const prewarmTrack = vi.fn(async () => {});
    internals.sessions.set(LOCAL_ENVIRONMENT_ID, { api: { prewarmTrack } });

    internals.prewarmAdjacentMedia(0);

    expect(sources).toEqual([]);
    expect(prewarmTrack).toHaveBeenCalledTimes(2);
    expect(prewarmTrack).toHaveBeenNthCalledWith(1, tid("next"), "opus", 160);
    expect(prewarmTrack).toHaveBeenNthCalledWith(2, tid("next2"), "opus", 160);
  });

  it("skips cover prefetch when saveData is enabled", () => {
    stubLocalStorage();
    const sources = stubImage();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi", saveData: true } });
    const queue = [
      makeTrack("cur", "cover-cur"),
      makeTrack("next", "cover-next"),
      makeTrack("next2", "cover-next2"),
    ];
    const internals = createStore(queue);

    internals.prewarmAdjacentMedia(0);

    expect(sources).toEqual([]);
  });

  it("skips cover and audio prefetch on cellular with saveData", () => {
    stubLocalStorage();
    const sources = stubImage();
    vi.stubGlobal("navigator", {
      onLine: true,
      connection: { type: "cellular", saveData: true },
    });
    const queue = [makeTrack("cur", "cover-cur"), makeTrack("next", "cover-next")];
    const internals = createStore(queue);
    const prewarmTrack = vi.fn(async () => {});
    internals.sessions.set(LOCAL_ENVIRONMENT_ID, { api: { prewarmTrack } });

    internals.prewarmAdjacentMedia(0);

    expect(sources).toEqual([]);
    expect(prewarmTrack).not.toHaveBeenCalled();
  });

  it("skips all prefetch when offline", () => {
    stubLocalStorage();
    const sources = stubImage();
    vi.stubGlobal("navigator", { onLine: false, connection: { type: "wifi" } });
    const queue = [makeTrack("cur", "cover-cur"), makeTrack("next", "cover-next")];
    const internals = createStore(queue);
    const prewarmTrack = vi.fn(async () => {});
    internals.sessions.set(LOCAL_ENVIRONMENT_ID, { api: { prewarmTrack } });

    internals.prewarmAdjacentMedia(0);

    expect(sources).toEqual([]);
    expect(prewarmTrack).not.toHaveBeenCalled();
  });

  it("skips prefetch at the end of a non-repeating queue", () => {
    stubLocalStorage();
    const sources = stubImage();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "cellular" } });
    const queue = [makeTrack("cur", "cover-cur"), makeTrack("last", "cover-last")];
    const internals = createStore(queue);
    const prewarmTrack = vi.fn(async () => {});
    internals.sessions.set(LOCAL_ENVIRONMENT_ID, { api: { prewarmTrack } });

    internals.prewarmAdjacentMedia(1);

    expect(sources).toEqual([]);
    expect(prewarmTrack).not.toHaveBeenCalled();
  });

  it("wraps to the first queued track when repeat-all prefetch reaches the end", () => {
    stubLocalStorage();
    const sources = stubImage();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });
    const queue = [makeTrack("first", "cover-first"), makeTrack("cur", "cover-cur")];
    const internals = createStore(queue);
    internals.state.repeatMode = "all";

    internals.prewarmAdjacentMedia(1);

    expect(sources).toEqual(["/api/covers/cover-first?w=1024"]);
  });

  it("skips prefetch when repeat-one keeps the current track playing", () => {
    stubLocalStorage();
    const sources = stubImage();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "cellular" } });
    const queue = [makeTrack("cur", "cover-cur"), makeTrack("next", "cover-next")];
    const internals = createStore(queue);
    internals.state.repeatMode = "one";
    const prewarmTrack = vi.fn(async () => {});
    internals.sessions.set(LOCAL_ENVIRONMENT_ID, { api: { prewarmTrack } });

    internals.prewarmAdjacentMedia(0);

    expect(sources).toEqual([]);
    expect(prewarmTrack).not.toHaveBeenCalled();
  });

  it("skips local and missing covers while keeping remote next-track cover prefetch", () => {
    stubLocalStorage();
    const sources = stubImage();
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });
    const localQueue = [makeTrack("cur", "cover-cur"), makeTrack("next", "local_cov_abc")];
    const localInternals = createStore(localQueue);
    localInternals.prewarmAdjacentMedia(0);
    expect(sources).toEqual([]);

    const missingQueue = [
      makeTrack("cur", "cover-cur"),
      { ...makeTrack("next", "unused"), coverHash: undefined },
    ];
    const missingInternals = createStore(missingQueue);
    missingInternals.prewarmAdjacentMedia(0);
    expect(sources).toEqual([]);
  });

  it("prefetches the next cover through its remote environment connection", () => {
    stubLocalStorage([{ id: "env_remote", name: "Remote", serverUrl: "https://remote.c-137.me" }]);
    const sources = stubImage();
    const fetchMock = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          blob: async () => new Blob([new Uint8Array([1, 2, 3])]),
        }) as unknown as Response,
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:remote-1"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("navigator", { onLine: true, connection: { type: "wifi" } });
    const queue = [makeTrack("cur", "cover-cur"), makeTrack("next", "cover-next")];
    const internals = createStore(queue);
    internals.state.trackEnvironments.set(tid("next"), "env_remote" as EnvironmentId);

    internals.prewarmAdjacentMedia(0);

    expect(sources).toEqual([]);
    expect(fetchMock).toHaveBeenCalledWith("https://remote.c-137.me/api/covers/cover-next?w=1024");
  });
});

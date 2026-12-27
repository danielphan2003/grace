import { LOCAL_ENVIRONMENT_ID, type EnvironmentId } from "@grace/client-runtime";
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

const stubLocalStorage = () => {
  const store = new Map<string, string>();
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
});

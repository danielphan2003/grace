import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { PlaybackMlSettings, Track, TrackId } from "@grace/contracts";
import { GracePlayerStore } from "./GracePlayerStore.ts";

const tid = (id: string) => id as TrackId;

function makeTrack(id: string, index: number): Track {
  return {
    id: tid(id),
    title: `Song ${index}`,
    artist: `Artist ${index % 4}`,
    album: `Album ${index % 3}`,
    durationMs: 180_000,
    sizeBytes: 4_000_000,
    codec: "flac",
    hasLyrics: false,
    updatedAtMs: 1_000,
  };
}

function setupStoreGlobals(): void {
  const localMap = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => localMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      localMap.set(k, v);
    },
    removeItem: (k: string) => {
      localMap.delete(k);
    },
  });
  vi.stubGlobal("document", {
    hidden: true,
    addEventListener: () => {},
  });
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  vi.stubGlobal("location", { href: "https://grace.test/", protocol: "https:" });
  vi.stubGlobal(
    "WebSocket",
    class {
      static OPEN = 1;
      readyState = 1;
      addEventListener = vi.fn();
      send = vi.fn();
      close = vi.fn();
    },
  );
  vi.stubGlobal("caches", {
    open: async () => ({
      keys: async () => [],
      match: async () => undefined,
      put: async () => undefined,
      delete: async () => false,
    }),
    match: async () => undefined,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({})),
  );
  class Context {
    state = "running";
    sampleRate = 48_000;
    currentTime = 0;
    createGain() {
      return { connect: vi.fn(), gain: { setTargetAtTime: vi.fn() } };
    }
    createBufferSource() {
      return {
        playbackRate: { value: 1 },
        start: vi.fn(),
        stop: vi.fn(),
        connect: vi.fn(),
        disconnect: vi.fn(),
        addEventListener: vi.fn(),
      };
    }
    async decodeAudioData() {
      return { duration: 2, length: 4, numberOfChannels: 2 };
    }
    async suspend() {}
    async resume() {}
  }
  vi.stubGlobal("AudioContext", Context);
}

interface InternalStore {
  state: {
    tracks: ReadonlyArray<Track>;
    favoriteIds: ReadonlySet<TrackId>;
    favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
    currentTrack: Track | null;
    mlSettings: PlaybackMlSettings;
  };
  telemetry: {
    suggestTracks: (...args: Array<unknown>) => ReadonlyArray<unknown>;
    setSettings: (patch: Partial<PlaybackMlSettings>) => PlaybackMlSettings;
  };
  setMlSettings: (patch: Partial<PlaybackMlSettings>) => void;
  getSuggestions: (limit?: number) => ReadonlyArray<{
    readonly track: Track;
  }>;
}

function createStore(tracks: ReadonlyArray<Track>): InternalStore {
  const store = new GracePlayerStore() as unknown as InternalStore;
  store.state = {
    ...store.state,
    tracks,
    favoriteIds: new Set(),
    favoriteAddedAtMs: new Map(),
    currentTrack: null,
  };
  store.setMlSettings({ smartSuggestions: true });
  return store;
}

beforeEach(() => {
  setupStoreGlobals();
});

describe("GracePlayerStore suggestion cache", () => {
  it("returns cached suggestions across current-track changes and promotes the next pick", () => {
    const tracks = Array.from({ length: 12 }, (_, index) =>
      makeTrack(`trk_suggest_${index}`, index),
    );
    const store = createStore(tracks);
    const suggestSpy = vi.spyOn(store.telemetry, "suggestTracks");

    const first = store.getSuggestions(6);
    expect(first).toHaveLength(6);
    expect(suggestSpy).toHaveBeenCalledTimes(1);
    const top = first[0]!.track;
    const next = first[1]!.track;

    store.state.currentTrack = top;
    const withTopCurrent = store.getSuggestions(6);
    expect(suggestSpy).toHaveBeenCalledTimes(1);
    expect(withTopCurrent).toHaveLength(6);
    expect(withTopCurrent.every((pick) => pick.track.id !== top.id)).toBe(true);
    expect(withTopCurrent[0]?.track.id).toBe(next.id);

    store.state.currentTrack = next;
    const withNextCurrent = store.getSuggestions(6);
    expect(suggestSpy).toHaveBeenCalledTimes(1);
    expect(withNextCurrent.every((pick) => pick.track.id !== next.id)).toBe(true);
    expect(withNextCurrent[0]?.track.id).toBe(top.id);

    store.state.currentTrack = null;
    const withoutCurrent = store.getSuggestions(6);
    expect(suggestSpy).toHaveBeenCalledTimes(1);
    expect(withoutCurrent[0]?.track.id).toBe(top.id);
  });

  it("invalidates on tracks, favorites, timestamps, telemetry revision, settings, and limit", () => {
    const tracks = Array.from({ length: 12 }, (_, index) =>
      makeTrack(`trk_invalidate_${index}`, index),
    );
    const store = createStore(tracks);
    const suggestSpy = vi.spyOn(store.telemetry, "suggestTracks");

    store.getSuggestions(6);
    expect(suggestSpy).toHaveBeenCalledTimes(1);

    store.state = { ...store.state, tracks: [...tracks] };
    store.getSuggestions(6);
    expect(suggestSpy).toHaveBeenCalledTimes(2);

    store.state = { ...store.state, favoriteIds: new Set([tracks[0]!.id]) };
    store.getSuggestions(6);
    expect(suggestSpy).toHaveBeenCalledTimes(3);

    store.state = {
      ...store.state,
      favoriteAddedAtMs: new Map([[tracks[0]!.id, 1_000]]),
    };
    store.getSuggestions(6);
    expect(suggestSpy).toHaveBeenCalledTimes(4);

    store.state = { ...store.state, mlSettings: { ...store.state.mlSettings } };
    store.getSuggestions(6);
    expect(suggestSpy).toHaveBeenCalledTimes(5);

    store.getSuggestions(5);
    expect(suggestSpy).toHaveBeenCalledTimes(6);
    store.getSuggestions(5);
    expect(suggestSpy).toHaveBeenCalledTimes(6);

    store.telemetry.setSettings({ smartSuggestions: true });
    store.getSuggestions(5);
    expect(suggestSpy).toHaveBeenCalledTimes(7);
    store.getSuggestions(5);
    expect(suggestSpy).toHaveBeenCalledTimes(7);
  });
});

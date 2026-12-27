import type { Track, TrackId } from "@grace/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { OpfsAudioCache } from "./OpfsCache.ts";

const makeTrack = (id: string, coverHash?: string, updatedAtMs = 1000): Track => ({
  id: id as TrackId,
  album: "Album",
  title: `Track ${id}`,
  artist: "Artist",
  durationMs: 120_000,
  codec: "flac",
  hasLyrics: false,
  sizeBytes: 4,
  updatedAtMs,
  audioUpdatedAtMs: updatedAtMs,
  ...(coverHash === undefined ? {} : { coverHash }),
});

const pinAudioPath = (id: string) => `/.grace/pins/${encodeURIComponent(id)}`;
const pinMetaPath = (id: string) => `/.grace/pin-meta/${encodeURIComponent(id)}`;
const pinLyricsPath = (id: string) => `/.grace/pin-lyrics/${encodeURIComponent(id)}`;
const pinCoverPath = (coverHash: string) => `/api/covers/${encodeURIComponent(coverHash)}?w=1024`;

type StoredMeta = {
  readonly kind: "meta";
  readonly body: string;
};

type StoredBlob = {
  readonly kind: "blob";
  readonly bytes: Uint8Array;
  readonly contentType?: string;
};

type StoredEntry = StoredMeta | StoredBlob;

interface MockCachesStats {
  metaKeysCalls: number;
  metaMatchCalls: number;
  metaScanMatchCalls: number;
  metaJsonParses: number;
  coverDeletes: number;
}

const createMockCaches = (options?: {
  readonly onMetaKeys?: (
    callIndex: number,
    defaultKeys: () => Promise<Array<{ url: string }>>,
  ) => Promise<Array<{ url: string }>>;
  readonly corruptMetaPath?: { value: string | null };
}) => {
  const stores = new Map<string, Map<string, StoredEntry>>();
  const getStore = (name: string) => {
    let map = stores.get(name);
    if (!map) {
      map = new Map<string, StoredEntry>();
      stores.set(name, map);
    }
    return map;
  };
  const pinAudio = getStore("grace-pins-v1");
  const pinMeta = getStore("grace-pins-meta-v1");

  const stats: MockCachesStats = {
    metaKeysCalls: 0,
    metaMatchCalls: 0,
    metaScanMatchCalls: 0,
    metaJsonParses: 0,
    coverDeletes: 0,
  };

  let activeUnpinMetaKey: string | null = null;

  const toResponse = (entry: StoredEntry): Response => {
    if (entry.kind === "meta") {
      return {
        ok: true,
        status: 200,
        json: async () => {
          stats.metaJsonParses += 1;
          return JSON.parse(entry.body) as unknown;
        },
        text: async () => entry.body,
      } as Response;
    }
    return new Response(new Uint8Array(entry.bytes), {
      headers: entry.contentType ? { "content-type": entry.contentType } : {},
    });
  };

  const seedPinned = (track: Track) => {
    pinAudio.set(pinAudioPath(track.id), { kind: "blob", bytes: new Uint8Array([1, 2, 3, 4]) });
    pinMeta.set(pinMetaPath(track.id), {
      kind: "meta",
      body: JSON.stringify({
        ...(track.coverHash ? { coverHash: track.coverHash } : {}),
        updatedAtMs: track.updatedAtMs,
        audioUpdatedAtMs: track.audioUpdatedAtMs ?? track.updatedAtMs,
        audioRevision: `${track.updatedAtMs}:${track.sizeBytes}`,
      }),
    });
    if (track.coverHash && !pinMeta.has(pinCoverPath(track.coverHash))) {
      pinMeta.set(pinCoverPath(track.coverHash), {
        kind: "blob",
        bytes: new Uint8Array([9, 8, 7]),
        contentType: "image/png",
      });
    }
  };

  const openCache = (name: string) => {
    const map = getStore(name);
    return {
      keys: async () => {
        const list = () =>
          Promise.resolve(
            [...map.keys()].map((p) => ({ url: new URL(p, "https://grace.test").href })),
          );
        if (name === "grace-pins-meta-v1") {
          stats.metaKeysCalls += 1;
          if (options?.onMetaKeys) {
            return options.onMetaKeys(stats.metaKeysCalls, list);
          }
        }
        return list();
      },
      match: async (key: string) => {
        if (name === "grace-pins-meta-v1") {
          stats.metaMatchCalls += 1;
          if (key !== activeUnpinMetaKey) {
            stats.metaScanMatchCalls += 1;
          }
          if (options?.corruptMetaPath?.value === key) {
            return {
              ok: true,
              status: 200,
              json: async () => {
                throw new SyntaxError("Unexpected token");
              },
              text: async () => "{bad",
            } as unknown as Response;
          }
        }
        const entry = map.get(key);
        return entry ? toResponse(entry) : undefined;
      },
      put: async (key: string, value: Response) => {
        if (name === "grace-pins-meta-v1" && key.startsWith("/.grace/pin-meta/")) {
          map.set(key, { kind: "meta", body: await value.text() });
          return;
        }
        const bytes = new Uint8Array(await value.arrayBuffer());
        map.set(key, { kind: "blob", bytes });
      },
      delete: async (key: string) => {
        if (name === "grace-pins-meta-v1" && key.startsWith("/api/covers/")) {
          stats.coverDeletes += 1;
        }
        return map.delete(key);
      },
    };
  };

  const caches = {
    open: async (name: string) => openCache(name),
    match: async (key: string, opts?: { readonly cacheName?: string }) => {
      const name = opts?.cacheName ?? "grace-pins-v1";
      const map = getStore(name);
      if (name === "grace-pins-meta-v1") {
        stats.metaMatchCalls += 1;
        if (key !== activeUnpinMetaKey) {
          stats.metaScanMatchCalls += 1;
        }
      }
      const entry = map.get(key);
      return entry ? toResponse(entry) : undefined;
    },
  };

  const fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith("/api/covers/")) {
      return new Response(new Uint8Array([9, 8, 7]), {
        headers: { "content-type": "image/png" },
      });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]));
  });

  return {
    caches,
    pinAudio,
    pinMeta,
    stats,
    seedPinned,
    fetchMock,
    setActiveUnpinTrack: (trackId: string | null) => {
      activeUnpinMetaKey = trackId === null ? null : pinMetaPath(trackId);
    },
    hasCover: (coverHash: string) => pinMeta.has(pinCoverPath(coverHash)),
    remainingCoverCount: () =>
      [...pinMeta.keys()].filter((k) => k.startsWith("/api/covers/")).length,
  };
};

const installFakeBroadcastChannel = () => {
  const byName = new Map<string, Set<FakeBroadcastChannel>>();

  class FakeBroadcastChannel {
    readonly name: string;
    private readonly listeners = new Set<(event: MessageEvent) => void>();
    closed = false;

    constructor(name: string) {
      this.name = name;
      let peers = byName.get(name);
      if (!peers) {
        peers = new Set();
        byName.set(name, peers);
      }
      peers.add(this);
    }

    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") this.listeners.add(listener);
    }

    removeEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") this.listeners.delete(listener);
    }

    postMessage(data: unknown) {
      if (this.closed) return;
      const peers = byName.get(this.name);
      if (!peers) return;
      const event = { data } as MessageEvent;
      for (const peer of peers) {
        if (peer === this || peer.closed) continue;
        for (const listener of peer.listeners) {
          listener(event);
        }
      }
    }

    close() {
      this.closed = true;
      byName.get(this.name)?.delete(this);
    }

    unref() {
      return this;
    }
  }

  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
  return {
    peerCount: (name: string) => byName.get(name)?.size ?? 0,
    sendExternal: (name: string, data: unknown) => {
      const sender = new FakeBroadcastChannel(name);
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage takes only one argument
      sender.postMessage(data);
      sender.close();
    },
  };
};

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpfsAudioCache cover reference index", () => {
  it("keeps shared covers until the last referencing track unpins and skips extra scans", async () => {
    installFakeBroadcastChannel();
    const env = createMockCaches();
    vi.stubGlobal("caches", env.caches);
    vi.stubGlobal("fetch", env.fetchMock);

    const t1 = makeTrack("env_alpha:trk/1", "shared-cover");
    const t2 = makeTrack("trk_2", "shared-cover");
    const t3 = makeTrack("trk_3", "solo-cover");
    env.seedPinned(t1);
    env.seedPinned(t2);
    env.seedPinned(t3);
    env.pinMeta.set(pinLyricsPath(t1.id), { kind: "meta", body: JSON.stringify({ lines: [] }) });

    const cache = new OpfsAudioCache(1024);
    try {
      env.setActiveUnpinTrack(t1.id);
      await cache.setPinned(t1, false);
      expect(env.hasCover("shared-cover")).toBe(true);
      expect(env.hasCover("solo-cover")).toBe(true);
      expect(env.stats.metaKeysCalls).toBe(1);
      expect(env.stats.metaScanMatchCalls).toBe(2);

      env.setActiveUnpinTrack(t3.id);
      await cache.setPinned(t3, false);
      expect(env.hasCover("solo-cover")).toBe(false);
      expect(env.hasCover("shared-cover")).toBe(true);
      expect(env.stats.metaKeysCalls).toBe(1);
      expect(env.stats.metaScanMatchCalls).toBe(2);

      env.setActiveUnpinTrack(t2.id);
      await cache.setPinned(t2, false);
      expect(env.hasCover("shared-cover")).toBe(false);
      expect(env.stats.metaKeysCalls).toBe(1);
      expect(env.stats.metaScanMatchCalls).toBe(2);
    } finally {
      cache.dispose();
    }
  });

  it("tracks cover swaps and removals across refreshPinnedMetadata and re-pinning", async () => {
    installFakeBroadcastChannel();
    const env = createMockCaches();
    vi.stubGlobal("caches", env.caches);
    vi.stubGlobal("fetch", env.fetchMock);

    const t1 = makeTrack("trk_1", "cover-a", 100);
    const t2 = makeTrack("trk_2", "cover-a", 100);
    env.seedPinned(t1);
    env.seedPinned(t2);

    const cache = new OpfsAudioCache(1024);
    try {
      // Swap t1 from cover-a to cover-b: cover-a stays referenced by t2.
      await cache.refreshPinnedMetadata(makeTrack("trk_1", "cover-b", 200));
      expect(env.hasCover("cover-a")).toBe(true);
      expect(env.hasCover("cover-b")).toBe(true);
      expect(env.stats.metaKeysCalls).toBe(1);

      // Swap t2 from cover-a to cover-c: cover-a is now unreferenced and deleted.
      await cache.refreshPinnedMetadata(makeTrack("trk_2", "cover-c", 200));
      expect(env.hasCover("cover-a")).toBe(false);
      expect(env.hasCover("cover-b")).toBe(true);
      expect(env.hasCover("cover-c")).toBe(true);
      expect(env.stats.metaKeysCalls).toBe(1);

      // Remove coverHash from t1 via refreshPinnedMetadata: cover-b is deleted.
      await cache.refreshPinnedMetadata(makeTrack("trk_1", undefined, 300));
      expect(env.hasCover("cover-b")).toBe(false);
      expect(env.hasCover("cover-c")).toBe(true);
      expect(env.stats.metaKeysCalls).toBe(1);

      // Re-pin t1 with cover-d, then unpin t1: cover-d is deleted without rescanning.
      await cache.setPinned(makeTrack("trk_1", "cover-d", 400), true);
      expect(env.hasCover("cover-d")).toBe(true);
      env.setActiveUnpinTrack("trk_1");
      await cache.setPinned(makeTrack("trk_1", "cover-d", 400), false);
      expect(env.hasCover("cover-d")).toBe(false);
      expect(env.hasCover("cover-c")).toBe(true);
      expect(env.stats.metaKeysCalls).toBe(1);
    } finally {
      cache.dispose();
    }
  });

  it("invalidates the cached index on clear()", async () => {
    installFakeBroadcastChannel();
    const env = createMockCaches();
    vi.stubGlobal("caches", env.caches);
    vi.stubGlobal("fetch", env.fetchMock);

    const t1 = makeTrack("trk_1", "cover-x");
    const t2 = makeTrack("trk_2", "cover-y");
    const t3 = makeTrack("trk_3", "cover-x");
    env.seedPinned(t1);
    env.seedPinned(t2);

    const cache = new OpfsAudioCache(1024);
    try {
      env.setActiveUnpinTrack(t2.id);
      await cache.setPinned(t2, false);
      expect(env.stats.metaKeysCalls).toBe(1);

      // Simulate an external pin write with no BroadcastChannel notification.
      env.seedPinned(t3);
      await cache.clear();

      env.setActiveUnpinTrack(t1.id);
      await cache.setPinned(t1, false);
      expect(env.stats.metaKeysCalls).toBe(2);
      expect(env.hasCover("cover-x")).toBe(true);
    } finally {
      cache.dispose();
    }
  });

  it("invalidates via BroadcastChannel so another tab's pin prevents premature deletion", async () => {
    const bc = installFakeBroadcastChannel();
    const env = createMockCaches();
    vi.stubGlobal("caches", env.caches);
    vi.stubGlobal("fetch", env.fetchMock);

    const t1 = makeTrack("trk_1", "shared-cover");
    const t2 = makeTrack("trk_2", "other-cover");
    const t3 = makeTrack("trk_3", "shared-cover");
    env.seedPinned(t1);
    env.seedPinned(t2);

    const tabA = new OpfsAudioCache(1024);
    const tabB = new OpfsAudioCache(1024);
    try {
      // Warm Tab A's index by unpinning t2.
      env.setActiveUnpinTrack(t2.id);
      await tabA.setPinned(t2, false);
      expect(env.stats.metaKeysCalls).toBe(1);
      expect(bc.peerCount("grace-opfs-pin-meta")).toBe(1);

      // Tab B pins t3 sharing shared-cover, broadcasting invalidation to Tab A.
      await tabB.setPinned(t3, true);
      expect(bc.peerCount("grace-opfs-pin-meta")).toBe(2);

      // Tab A unpins t1: must rebuild, observe t3, and keep shared-cover.
      env.setActiveUnpinTrack(t1.id);
      await tabA.setPinned(t1, false);
      expect(env.stats.metaKeysCalls).toBe(2);
      expect(env.hasCover("shared-cover")).toBe(true);

      // Tab B unpins t3: now shared-cover has zero references and is deleted.
      env.setActiveUnpinTrack(t3.id);
      await tabB.setPinned(t3, false);
      expect(env.hasCover("shared-cover")).toBe(false);
    } finally {
      tabA.dispose();
      tabB.dispose();
      expect(bc.peerCount("grace-opfs-pin-meta")).toBe(0);
    }
  });

  it("coalesces concurrent index builds and retries when invalidated mid-scan", async () => {
    const bc = installFakeBroadcastChannel();
    const keysStarted = createDeferred<void>();
    const firstKeys = createDeferred<Array<{ url: string }>>();
    const env = createMockCaches({
      onMetaKeys: async (callIndex, defaultKeys) => {
        if (callIndex === 1) {
          keysStarted.resolve();
          return firstKeys.promise;
        }
        return defaultKeys();
      },
    });
    vi.stubGlobal("caches", env.caches);
    vi.stubGlobal("fetch", env.fetchMock);

    const t1 = makeTrack("trk_1", "cover-1");
    const t2 = makeTrack("trk_2", "cover-2");
    const t3 = makeTrack("trk_3", "cover-1");
    env.seedPinned(t1);
    env.seedPinned(t2);

    const cache = new OpfsAudioCache(1024);
    try {
      const p1 = cache.refreshPinnedMetadata(makeTrack("trk_1", "cover-1-new", 200));
      const p2 = cache.refreshPinnedMetadata(makeTrack("trk_2", "cover-2-new", 200));

      await keysStarted.promise;
      await Promise.resolve();
      expect(env.stats.metaKeysCalls).toBe(1);

      // Concurrent mutation from another tab arrives before the first scan finishes.
      env.seedPinned(t3);
      bc.sendExternal("grace-opfs-pin-meta", { type: "pin-meta-changed" });

      firstKeys.resolve([
        { url: new URL(pinMetaPath(t1.id), "https://grace.test").href },
        { url: new URL(pinMetaPath(t2.id), "https://grace.test").href },
      ]);

      await Promise.all([p1, p2]);
      expect(env.stats.metaKeysCalls).toBe(2);
      // t3 still references cover-1, so it must not be deleted.
      expect(env.hasCover("cover-1")).toBe(true);
      expect(env.hasCover("cover-2")).toBe(false);
    } finally {
      cache.dispose();
    }
  });

  it("does O(P) cold and 0 warm scan reads when batch-unpinning 100 of 1,000 pinned tracks", async () => {
    installFakeBroadcastChannel();
    const env = createMockCaches();
    vi.stubGlobal("caches", env.caches);
    vi.stubGlobal("fetch", env.fetchMock);

    const tracks: Array<Track> = [];
    for (let i = 0; i < 1000; i += 1) {
      const t = makeTrack(`trk_${String(i).padStart(4, "0")}`, `cover_${Math.floor(i / 10)}`);
      tracks.push(t);
      env.seedPinned(t);
    }

    const cache = new OpfsAudioCache(1024);
    try {
      for (let i = 0; i < 100; i += 1) {
        const track = tracks[i]!;
        env.setActiveUnpinTrack(track.id);
        await cache.setPinned(track, false);
      }
      expect(env.stats.metaKeysCalls).toBe(1);
      // 999 remaining entries scanned once on the first unpin, 0 scan reads on unpins 2..100.
      expect(env.stats.metaScanMatchCalls).toBe(999);
      expect(env.stats.coverDeletes).toBe(10);
      expect(env.remainingCoverCount()).toBe(90);
    } finally {
      cache.dispose();
    }
  });

  it("does not poison the index when a meta entry fails to parse during build", async () => {
    installFakeBroadcastChannel();
    const corruptMetaPath = { value: pinMetaPath("trk_bad") as string | null };
    const env = createMockCaches({ corruptMetaPath });
    vi.stubGlobal("caches", env.caches);
    vi.stubGlobal("fetch", env.fetchMock);

    const t1 = makeTrack("trk_1", "cover-safe");
    const tBad = makeTrack("trk_bad", "cover-safe");
    env.seedPinned(t1);
    env.seedPinned(tBad);

    const cache = new OpfsAudioCache(1024);
    try {
      env.setActiveUnpinTrack(t1.id);
      await cache.setPinned(t1, false);
      // Corrupt entry aborted the scan, so cover-safe must NOT be deleted.
      expect(env.hasCover("cover-safe")).toBe(true);
      expect(env.stats.metaKeysCalls).toBe(1);

      // Once the corrupt entry is repaired, the next unpin rebuilds and succeeds.
      corruptMetaPath.value = null;
      env.setActiveUnpinTrack(tBad.id);
      await cache.setPinned(tBad, false);
      expect(env.stats.metaKeysCalls).toBe(2);
      expect(env.hasCover("cover-safe")).toBe(false);
    } finally {
      cache.dispose();
    }
  });
});

const makeBuffer = (byteLength: number, fillByte: number): ArrayBuffer => {
  const bytes = new Uint8Array(byteLength);
  bytes.fill(fillByte);
  return bytes.buffer;
};

describe("OpfsAudioCache trim", () => {
  it("skips sorting and eviction when under or exactly at quota", async () => {
    const cache = new OpfsAudioCache(100);
    const sortSpy = vi.spyOn(Array.prototype, "sort");
    try {
      await cache.write("trk_1", makeBuffer(30, 1));
      await cache.write("trk_2", makeBuffer(30, 2));
      await cache.write("trk_3", makeBuffer(40, 3));

      expect(sortSpy).not.toHaveBeenCalled();
      expect(cache.getCachedBytes()).toBe(100);
      expect(cache.getCachedCount()).toBe(3);
      expect(cache.isCached("trk_1" as TrackId)).toBe(true);
      expect(cache.isCached("trk_2" as TrackId)).toBe(true);
      expect(cache.isCached("trk_3" as TrackId)).toBe(true);

      // Replacing an existing entry while staying at quota still skips sorting.
      await cache.write("trk_1", makeBuffer(30, 9));
      expect(sortSpy).not.toHaveBeenCalled();
      expect(cache.getCachedBytes()).toBe(100);
      expect(cache.getCachedCount()).toBe(3);
      expect((await cache.read("trk_1" as TrackId))?.byteLength).toBe(30);
    } finally {
      sortSpy.mockRestore();
      cache.dispose();
    }
  });

  it("evicts oldest transient records in exact LRU order when over quota while preserving pinned records", async () => {
    installFakeBroadcastChannel();
    const env = createMockCaches();
    vi.stubGlobal("caches", env.caches);
    vi.stubGlobal("fetch", env.fetchMock);
    vi.useFakeTimers();

    const pinned = makeTrack("trk_pinned");
    env.seedPinned(pinned);

    const cache = new OpfsAudioCache(100);
    const sortSpy = vi.spyOn(Array.prototype, "sort");
    try {
      vi.setSystemTime(1_000);
      await cache.write("trk_1", makeBuffer(40, 1));
      vi.setSystemTime(2_000);
      await cache.write("trk_2", makeBuffer(40, 2));
      vi.setSystemTime(3_000);
      await cache.write("trk_3", makeBuffer(20, 3));

      expect(sortSpy).not.toHaveBeenCalled();
      expect(cache.getCachedBytes()).toBe(100);

      // Touch trk_1 so eviction order becomes trk_2 (2000), trk_3 (3000), trk_1 (4000).
      vi.setSystemTime(4_000);
      expect((await cache.read("trk_1" as TrackId))?.byteLength).toBe(40);

      vi.setSystemTime(5_000);
      await cache.write("trk_4", makeBuffer(50, 4));

      // Incoming 50B over 100B cap requires evicting trk_2 (40B) and trk_3 (20B) -> 90B left.
      expect(sortSpy).toHaveBeenCalledTimes(1);
      expect(cache.isCached("trk_2" as TrackId)).toBe(false);
      expect(cache.isCached("trk_3" as TrackId)).toBe(false);
      expect(cache.isCached("trk_1" as TrackId)).toBe(true);
      expect(cache.isCached("trk_4" as TrackId)).toBe(true);
      expect(cache.getCachedBytes()).toBe(90);
      expect(cache.getCachedCount()).toBe(2);

      // Pinned entry lives in Cache Storage and remains intact.
      expect(env.pinAudio.has(pinAudioPath(pinned.id))).toBe(true);
      expect((await cache.read(pinned.id))?.byteLength).toBe(4);
    } finally {
      sortSpy.mockRestore();
      vi.useRealTimers();
      cache.dispose();
    }
  });

  it("skips sorting during hydrate() when cached bytes are within quota", async () => {
    const indexEntries = [
      { cacheKey: "trk_a", trackId: "trk_a", sizeBytes: 40, lastUsedAtMs: 1_000 },
      { cacheKey: "trk_b", trackId: "trk_b", sizeBytes: 60, lastUsedAtMs: 2_000 },
    ];
    const files = new Map<string, string>([
      ["cache-index.json", JSON.stringify(indexEntries)],
      ["trk_a.bin", "a"],
      ["trk_b.bin", "b"],
    ]);
    const dir = {
      getFileHandle: async (name: string) => ({
        kind: "file",
        getFile: async () => ({
          size: files.get(name)?.length ?? 0,
          lastModified: 1_000,
          text: async () => files.get(name) ?? "",
        }),
      }),
      entries: async function* () {
        for (const name of files.keys()) {
          yield [name, { kind: "file" }] as const;
        }
      },
      removeEntry: async (name: string) => {
        files.delete(name);
      },
    };
    vi.stubGlobal("navigator", {
      storage: {
        getDirectory: async () => ({
          getDirectoryHandle: async () => dir,
        }),
      },
    });

    const cache = new OpfsAudioCache(100);
    const sortSpy = vi.spyOn(Array.prototype, "sort");
    try {
      await cache.hydrate();
      expect(sortSpy).not.toHaveBeenCalled();
      expect(cache.getCachedBytes()).toBe(100);
      expect(cache.getCachedCount()).toBe(2);
    } finally {
      sortSpy.mockRestore();
      cache.dispose();
    }
  });
});

describe("OpfsAudioCache concurrent pin downloads", () => {
  it("coalesces shared cover fetches while pinning tracks concurrently", async () => {
    installFakeBroadcastChannel();
    const env = createMockCaches();
    const coverStarted = createDeferred<void>();
    const coverGate = createDeferred<Response>();
    let coverFetchCount = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith("/api/covers/")) {
        coverFetchCount += 1;
        coverStarted.resolve();
        return coverGate.promise;
      }
      return new Response(new Uint8Array([1, 2, 3, 4]));
    });
    vi.stubGlobal("caches", env.caches);
    vi.stubGlobal("fetch", fetchMock);

    const t1 = makeTrack("trk_conc_1", "cover-concurrent");
    const t2 = makeTrack("trk_conc_2", "cover-concurrent");
    const cache = new OpfsAudioCache(1024);
    try {
      const pinOne = cache.setPinned(t1, true);
      const pinTwo = cache.setPinned(t2, true);
      await coverStarted.promise;
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      expect(coverFetchCount).toBe(1);

      coverGate.resolve(
        new Response(new Uint8Array([9, 8, 7]), {
          headers: { "content-type": "image/png" },
        }),
      );
      await Promise.all([pinOne, pinTwo]);

      expect(coverFetchCount).toBe(1);
      expect(env.pinAudio.has(pinAudioPath(t1.id))).toBe(true);
      expect(env.pinAudio.has(pinAudioPath(t2.id))).toBe(true);
      expect(env.hasCover("cover-concurrent")).toBe(true);
      expect(await cache.listPins()).toEqual(new Set([t1.id, t2.id]));
    } finally {
      cache.dispose();
    }
  });

  it("aborts an in-flight pinned audio fetch without storing the track", async () => {
    const env = createMockCaches();
    const audioStarted = createDeferred<void>();
    const audioGate = createDeferred<Response>();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/stream")) {
        audioStarted.resolve();
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
          audioGate.promise.then(resolve, reject);
        });
      }
      return env.fetchMock(url);
    });
    vi.stubGlobal("caches", env.caches);
    vi.stubGlobal("fetch", fetchMock);

    const t = makeTrack("trk_abort_pin", "cover-abort");
    const cache = new OpfsAudioCache(1024);
    const controller = new AbortController();
    try {
      const pin = cache.setPinned(t, true, undefined, { signal: controller.signal });
      await audioStarted.promise;
      controller.abort();
      await expect(pin).rejects.toThrow("Aborted");
      expect(env.pinAudio.has(pinAudioPath(t.id))).toBe(false);
      expect(env.hasCover("cover-abort")).toBe(false);
    } finally {
      cache.dispose();
    }
  });
});

import type { EnvironmentId } from "@grace/client-runtime";
import { describe, expect, it, vi } from "vite-plus/test";

import { LiveSync } from "./LiveSync.ts";

interface FavoritesRequest {
  readonly url: string;
  readonly ifNoneMatch: string | null;
  readonly authorization: string | null;
}

const makeSync = (options: {
  readonly fetchImpl: typeof globalThis.fetch;
  readonly envId?: EnvironmentId;
  readonly getAuthHeaders?: () => Record<string, string>;
}) => {
  const favorites = vi.fn();
  const onAuthState = vi.fn();
  const sync = new LiveSync(
    {
      ...(options.envId !== undefined ? { envId: options.envId } : {}),
      hasConnection: () => false,
      ...(options.getAuthHeaders !== undefined ? { getAuthHeaders: options.getAuthHeaders } : {}),
      getFetch: () => options.fetchImpl,
      resolveApiUrl: (path) => `https://grace.test${path}`,
      status: vi.fn(),
      onAuthState,
      library: vi.fn(async () => undefined),
      favorites,
      historyEntry: vi.fn(),
      queue: vi.fn(),
      onCursor: vi.fn(),
    },
    0,
  );
  return { sync, favorites, onAuthState };
};

const bootstrap = (sync: LiveSync, signal: AbortSignal = new AbortController().signal) =>
  (
    sync as unknown as {
      readonly bootstrapColdStart: (
        signal: AbortSignal,
        startCursor?: number,
      ) => Promise<number | null>;
    }
  ).bootstrapColdStart(signal, 0);

const makeBaseFetch = (onFavorites: (request: FavoritesRequest) => Response) =>
  vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.endsWith("/api/favorites")) {
      return onFavorites({
        url,
        ifNoneMatch: headers.get("if-none-match"),
        authorization: headers.get("authorization"),
      });
    }
    if (url.includes("/api/sync?")) {
      return Response.json({
        fromCursor: 0,
        cursor: 1,
        serverMaxCursor: 1,
        hasMore: false,
        upsertedTracks: [],
        removedTrackIds: [],
      });
    }
    if (url.includes("/api/history")) {
      return Response.json({ entries: [] });
    }
    if (url.includes("/api/queue")) {
      return Response.json({
        userId: "usr_1",
        trackIds: [],
        currentIndex: 0,
        positionMs: 0,
        isPlaying: false,
        revision: 0,
        updatedAtMs: 0,
      });
    }
    return Response.json({}, { status: 404 });
  }) as unknown as typeof globalThis.fetch;

describe("LiveSync favorites conditional cache", () => {
  it("captures the favorites ETag, sends If-None-Match, and reuses the cached body on 304", async () => {
    const requests: Array<FavoritesRequest> = [];
    const payload = {
      trackIds: ["trk_fav_1"],
      favoritedAtMs: { trk_fav_1: 1_700_000_000_000 },
    };
    const fetchImpl = makeBaseFetch((request) => {
      requests.push(request);
      if (request.ifNoneMatch === '"fav-1"') {
        return new Response(null, { status: 304, headers: { ETag: '"fav-1"' } });
      }
      return Response.json(payload, { headers: { ETag: '"fav-1"' } });
    });
    const { sync, favorites } = makeSync({ fetchImpl });

    await bootstrap(sync);
    await bootstrap(sync);

    expect(requests).toHaveLength(2);
    expect(requests[0]?.ifNoneMatch).toBeNull();
    expect(requests[1]?.ifNoneMatch).toBe('"fav-1"');
    expect(favorites).toHaveBeenCalledTimes(2);
    expect(favorites.mock.calls[0]).toEqual([["trk_fav_1"], { trk_fav_1: 1_700_000_000_000 }]);
    expect(favorites.mock.calls[1]).toEqual(favorites.mock.calls[0]);
    sync.dispose();
  });

  it("replaces the cached favorites when a conditional request returns a new ETag and body", async () => {
    const requests: Array<FavoritesRequest> = [];
    let etag = '"fav-1"';
    let payload: unknown = {
      trackIds: ["trk_fav_1"],
      favoritedAtMs: { trk_fav_1: 1_700_000_000_000 },
    };
    const fetchImpl = makeBaseFetch((request) => {
      requests.push(request);
      if (request.ifNoneMatch === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag } });
      }
      return Response.json(payload, { headers: { ETag: etag } });
    });
    const { sync, favorites } = makeSync({ fetchImpl });

    await bootstrap(sync);
    etag = '"fav-2"';
    payload = { trackIds: ["trk_fav_1", "trk_fav_2"], favoritedAtMs: { trk_fav_2: 2 } };
    await bootstrap(sync);
    await bootstrap(sync);

    expect(requests.map((request) => request.ifNoneMatch)).toEqual([null, '"fav-1"', '"fav-2"']);
    expect(favorites.mock.calls[0]).toEqual([["trk_fav_1"], { trk_fav_1: 1_700_000_000_000 }]);
    expect(favorites.mock.calls[1]).toEqual([["trk_fav_1", "trk_fav_2"], { trk_fav_2: 2 }]);
    expect(favorites.mock.calls[2]).toEqual(favorites.mock.calls[1]);
    sync.dispose();
  });

  it("retries favorites unconditionally when a 304 arrives without a cached body", async () => {
    const requests: Array<FavoritesRequest> = [];
    let favoriteFetches = 0;
    const etag = '"fav-fallback"';
    const payload = {
      trackIds: ["trk_fallback"],
      favoritedAtMs: { trk_fallback: 1_700_000_003_000 },
    };
    const fetchImpl = makeBaseFetch((request) => {
      requests.push(request);
      favoriteFetches += 1;
      if (favoriteFetches === 1) {
        return new Response(null, { status: 304, headers: { ETag: '"fav-orphan"' } });
      }
      if (request.ifNoneMatch === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag } });
      }
      return Response.json(payload, { headers: { ETag: etag } });
    });
    const { sync, favorites } = makeSync({ fetchImpl });

    await bootstrap(sync);

    expect(requests).toHaveLength(2);
    expect(requests[0]?.ifNoneMatch).toBeNull();
    expect(requests[1]?.ifNoneMatch).toBeNull();
    expect(favorites).toHaveBeenCalledTimes(1);
    expect(favorites.mock.calls[0]).toEqual([
      ["trk_fallback"],
      { trk_fallback: 1_700_000_003_000 },
    ]);

    await bootstrap(sync);
    expect(requests).toHaveLength(3);
    expect(requests[2]?.ifNoneMatch).toBe('"fav-fallback"');
    expect(favorites).toHaveBeenCalledTimes(2);
    expect(favorites.mock.calls[1]).toEqual(favorites.mock.calls[0]);
    sync.dispose();
  });

  it("isolates the cache by token and environment, clears on logout, and resets on environment change", async () => {
    const requests: Array<FavoritesRequest> = [];
    let token = "tok_a";
    let etag = '"a-1"';
    let payload: unknown = { trackIds: ["trk_a"], favoritedAtMs: { trk_a: 1 } };
    let unauthorized = false;
    const fetchImpl = makeBaseFetch((request) => {
      requests.push(request);
      if (unauthorized) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (request.ifNoneMatch === etag) {
        return new Response(null, { status: 304, headers: { ETag: etag } });
      }
      return Response.json(payload, { headers: { ETag: etag } });
    });
    const { sync, favorites, onAuthState } = makeSync({
      fetchImpl,
      envId: "env_a" as EnvironmentId,
      getAuthHeaders: () => ({ Authorization: `Bearer ${token}` }),
    });

    await bootstrap(sync);
    expect(requests[0]?.authorization).toBe("Bearer tok_a");
    expect(requests[0]?.ifNoneMatch).toBeNull();

    token = "tok_b";
    etag = '"b-1"';
    payload = { trackIds: ["trk_b"], favoritedAtMs: { trk_b: 2 } };
    await bootstrap(sync);
    expect(requests[1]?.authorization).toBe("Bearer tok_b");
    expect(requests[1]?.ifNoneMatch).toBeNull();

    token = "tok_a";
    etag = '"a-2"';
    payload = { trackIds: ["trk_a"], favoritedAtMs: { trk_a: 3 } };
    await bootstrap(sync);
    expect(requests[2]?.authorization).toBe("Bearer tok_a");
    expect(requests[2]?.ifNoneMatch).toBeNull();

    sync.resetForEnvironmentChange(false);
    await bootstrap(sync);
    expect(requests[3]?.ifNoneMatch).toBeNull();
    expect(favorites).toHaveBeenCalledTimes(4);

    unauthorized = true;
    await bootstrap(sync);
    expect(onAuthState).toHaveBeenCalledWith("unlinked");
    unauthorized = false;
    token = "tok_c";
    etag = '"c-1"';
    payload = { trackIds: ["trk_c"], favoritedAtMs: { trk_c: 4 } };
    await bootstrap(sync);
    expect(favorites.mock.calls.at(-1)).toEqual([["trk_c"], { trk_c: 4 }]);
    expect(requests.at(-1)?.authorization).toBe("Bearer tok_c");
    expect(requests.at(-1)?.ifNoneMatch).toBeNull();

    const otherRequests: Array<FavoritesRequest> = [];
    const otherFetch = makeBaseFetch((request) => {
      otherRequests.push(request);
      return Response.json(
        { trackIds: ["trk_other"], favoritedAtMs: {} },
        {
          headers: { ETag: '"other-1"' },
        },
      );
    });
    const other = makeSync({
      fetchImpl: otherFetch,
      envId: "env_b" as EnvironmentId,
      getAuthHeaders: () => ({ Authorization: "Bearer tok_c" }),
    });
    await bootstrap(other.sync);
    expect(otherRequests[0]?.ifNoneMatch).toBeNull();
    expect(other.favorites).toHaveBeenCalledTimes(1);
    other.sync.dispose();
    sync.dispose();
  });

  it("normalizes legacy favorites payloads missing favoritedAtMs across cached 304 revalidation", async () => {
    const requests: Array<FavoritesRequest> = [];
    const fetchImpl = makeBaseFetch((request) => {
      requests.push(request);
      if (request.ifNoneMatch === '"fav-legacy"') {
        return new Response(null, { status: 304, headers: { ETag: '"fav-legacy"' } });
      }
      return Response.json({ trackIds: ["trk_legacy"] }, { headers: { ETag: '"fav-legacy"' } });
    });
    const { sync, favorites } = makeSync({ fetchImpl });

    await bootstrap(sync);
    await bootstrap(sync);

    expect(requests.map((request) => request.ifNoneMatch)).toEqual([null, '"fav-legacy"']);
    expect(favorites.mock.calls[0]).toEqual([["trk_legacy"], {}]);
    expect(favorites.mock.calls[1]).toEqual(favorites.mock.calls[0]);
    sync.dispose();
  });
});

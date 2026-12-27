// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off globalFetchInEffect:off -- Tests the acquisition HTTP server against an in-process fake upstream fetch.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { spyOn } from "bun:test";
import * as Effect from "effect/Effect";

import { closeLoopbackServer, listenLoopbackServer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import {
  createAcquisitionServer,
  resetAcquisitionSearchCachesForTest,
} from "./AcquisitionServer.ts";

const makeTempCache = () =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-acq-cache-test-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

const startCacheServer = (cacheDir: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const server = createAcquisitionServer({ youtubeCacheDir: cacheDir });
      const url = await listenLoopbackServer(server);
      return { server, url };
    }),
    ({ server }) =>
      Effect.promise(async () => {
        const closed = closeLoopbackServer(server);
        server.closeAllConnections();
        await closed;
      }),
  );

const makeBarrier = (expected: number) => {
  let remaining = expected;
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    wait,
    arrive: () => {
      remaining -= 1;
      if (remaining <= 0) open();
    },
  };
};

const itunesCatalogPayload = () =>
  JSON.stringify({
    results: [
      {
        trackId: 101,
        trackName: "Grace Note",
        artistName: "Erid Ensemble",
        collectionName: "Grace Notes",
        collectionArtistName: "Erid Ensemble",
        collectionType: "Album",
        trackCount: 10,
        trackNumber: 1,
        discNumber: 1,
        trackTimeMillis: 200_040,
        releaseDate: "2020-03-20T07:00:00Z",
        artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/grace/100x100bb.jpg",
      },
    ],
  });

const itunesMetadataPayload = () =>
  JSON.stringify({
    results: [
      {
        trackId: 101,
        trackName: "Blinding Lights",
        artistName: "The Weeknd",
        collectionName: "After Hours",
        collectionArtistName: "The Weeknd",
        collectionType: "Album",
        trackCount: 14,
        trackNumber: 9,
        discNumber: 1,
        trackTimeMillis: 200_040,
        releaseDate: "2020-03-20T07:00:00Z",
        artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/album/100x100bb.jpg",
      },
    ],
  });

const installFakeFetch = (
  baseUrl: string,
  origFetch: typeof fetch,
  handlers: {
    readonly itunesCatalog?: () => Promise<Response>;
    readonly itunesMetadata?: () => Promise<Response>;
  },
) => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(baseUrl)) return origFetch(input, init);
    if (url.startsWith("https://itunes.apple.com/search")) {
      const limit = new URL(url).searchParams.get("limit");
      if (limit === "32") {
        return handlers.itunesCatalog
          ? handlers.itunesCatalog()
          : new Response("offline", { status: 500 });
      }
      return handlers.itunesMetadata
        ? handlers.itunesMetadata()
        : new Response("offline", { status: 500 });
    }
    if (url.startsWith("https://api.deezer.com/search")) {
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("https://api.deezer.com/album/")) {
      return new Response(JSON.stringify({ release_date: "2020-03-20", record_type: "album" }), {
        status: 200,
      });
    }
    if (url.startsWith("https://musicbrainz.org/ws/2/recording/")) {
      return new Response(JSON.stringify({ recordings: [] }), { status: 200 });
    }
    throw new Error("offline test provider");
  }) as typeof fetch;
};

const restoreEnvAndCaches = (prevYtDlpPath: string | undefined) => {
  if (prevYtDlpPath === undefined) delete process.env.GRACE_YTDLP_PATH;
  else process.env.GRACE_YTDLP_PATH = prevYtDlpPath;
  resetAcquisitionSearchCachesForTest();
};

describe("@grace/server/acquisition/AcquisitionServer provider search caches", () => {
  it.effect(
    "caches catalog search and single-flights concurrent duplicates without caching invalid queries",
    () =>
      Effect.gen(function* () {
        resetAcquisitionSearchCachesForTest();
        const cacheDir = yield* makeTempCache();
        const { server, url: baseUrl } = yield* startCacheServer(cacheDir);
        const origFetch = globalThis.fetch;
        const prevYtDlpPath = process.env.GRACE_YTDLP_PATH;
        process.env.GRACE_YTDLP_PATH = "";
        let activeBarrier: ReturnType<typeof makeBarrier> | undefined;
        server.on("request", () => {
          const barrier = activeBarrier;
          if (barrier !== undefined) queueMicrotask(() => barrier.arrive());
        });
        let itunesCalls = 0;
        installFakeFetch(baseUrl, origFetch, {
          itunesCatalog: async () => {
            itunesCalls += 1;
            if (activeBarrier !== undefined) await activeBarrier.wait;
            return new Response(itunesCatalogPayload(), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        });

        yield* Effect.ensuring(
          Effect.promise(async () => {
            activeBarrier = makeBarrier(8);
            const coldResponses = await Promise.all(
              Array.from({ length: 8 }, () =>
                origFetch(`${baseUrl}/catalog/search?q=${encodeURIComponent("grace note")}`),
              ),
            );
            expect(coldResponses.map((response) => response.status)).toEqual(Array(8).fill(200));
            const coldBodies = (await Promise.all(
              coldResponses.map((response) => response.json()),
            )) as Array<{ results: ReadonlyArray<unknown> }>;
            for (const body of coldBodies) expect(body).toEqual(coldBodies[0]!);
            expect(coldBodies[0]!.results.length).toBe(1);
            expect(itunesCalls).toBe(1);

            activeBarrier = undefined;
            const repeat = await origFetch(
              `${baseUrl}/catalog/search?q=${encodeURIComponent("grace note")}`,
            );
            expect(repeat.status).toBe(200);
            expect(await repeat.json()).toEqual(coldBodies[0]!);
            expect(itunesCalls).toBe(1);

            const invalidEmpty = await origFetch(`${baseUrl}/catalog/search?q=%20%20`);
            expect(invalidEmpty.status).toBe(400);
            await invalidEmpty.arrayBuffer();
            const invalidLong = await origFetch(`${baseUrl}/catalog/search?q=${"x".repeat(201)}`);
            expect(invalidLong.status).toBe(400);
            await invalidLong.arrayBuffer();
            expect(itunesCalls).toBe(1);
          }),
          Effect.sync(() => {
            globalThis.fetch = origFetch;
            restoreEnvAndCaches(prevYtDlpPath);
          }),
        );
      }),
  );

  it.effect("refetches catalog search after the TTL expires", () =>
    Effect.gen(function* () {
      resetAcquisitionSearchCachesForTest();
      const cacheDir = yield* makeTempCache();
      const { url: baseUrl } = yield* startCacheServer(cacheDir);
      const origFetch = globalThis.fetch;
      const prevYtDlpPath = process.env.GRACE_YTDLP_PATH;
      process.env.GRACE_YTDLP_PATH = "";
      const baseNow = 1_800_000_000_000;
      const nowSpy = spyOn(Date, "now").mockReturnValue(baseNow);
      let itunesCalls = 0;
      installFakeFetch(baseUrl, origFetch, {
        itunesCatalog: async () => {
          itunesCalls += 1;
          return new Response(itunesCatalogPayload(), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });

      yield* Effect.ensuring(
        Effect.promise(async () => {
          const first = await origFetch(
            `${baseUrl}/catalog/search?q=${encodeURIComponent("ttl grace")}`,
          );
          expect(first.status).toBe(200);
          await first.json();
          expect(itunesCalls).toBe(1);

          const cached = await origFetch(
            `${baseUrl}/catalog/search?q=${encodeURIComponent("ttl grace")}`,
          );
          expect(cached.status).toBe(200);
          await cached.json();
          expect(itunesCalls).toBe(1);

          nowSpy.mockReturnValue(baseNow + 10 * 60_000 + 1);
          const expired = await origFetch(
            `${baseUrl}/catalog/search?q=${encodeURIComponent("ttl grace")}`,
          );
          expect(expired.status).toBe(200);
          await expired.json();
          expect(itunesCalls).toBe(2);
        }),
        Effect.sync(() => {
          nowSpy.mockRestore();
          globalThis.fetch = origFetch;
          restoreEnvAndCaches(prevYtDlpPath);
        }),
      );
    }),
  );

  it.effect(
    "caches metadata candidates, single-flights concurrent duplicates, keys all input fields, and rejects invalid queries",
    () =>
      Effect.gen(function* () {
        resetAcquisitionSearchCachesForTest();
        const cacheDir = yield* makeTempCache();
        const { server, url: baseUrl } = yield* startCacheServer(cacheDir);
        const origFetch = globalThis.fetch;
        const prevYtDlpPath = process.env.GRACE_YTDLP_PATH;
        process.env.GRACE_YTDLP_PATH = "";
        let activeBarrier: ReturnType<typeof makeBarrier> | undefined;
        server.on("request", () => {
          const barrier = activeBarrier;
          if (barrier !== undefined) queueMicrotask(() => barrier.arrive());
        });
        let itunesCalls = 0;
        let upstreamCalls = 0;
        installFakeFetch(baseUrl, origFetch, {
          itunesMetadata: async () => {
            itunesCalls += 1;
            upstreamCalls += 1;
            if (activeBarrier !== undefined) await activeBarrier.wait;
            return new Response(itunesMetadataPayload(), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          },
        });
        const originalFakeFetch = globalThis.fetch;
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (!url.startsWith(baseUrl) && url.startsWith("https://")) {
            upstreamCalls += 1;
          }
          return originalFakeFetch(input, init);
        }) as typeof fetch;

        const body = {
          title: "Blinding Lights",
          artist: "The Weeknd",
          album: "After Hours",
          durationMs: 200_000,
          limit: 5,
        };

        yield* Effect.ensuring(
          Effect.promise(async () => {
            activeBarrier = makeBarrier(8);
            const coldResponses = await Promise.all(
              Array.from({ length: 8 }, () =>
                origFetch(`${baseUrl}/metadata/candidates`, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                }),
              ),
            );
            expect(coldResponses.map((response) => response.status)).toEqual(Array(8).fill(200));
            const coldBodies = (await Promise.all(
              coldResponses.map((response) => response.json()),
            )) as Array<{ candidates: ReadonlyArray<unknown> }>;
            for (const payload of coldBodies) expect(payload).toEqual(coldBodies[0]!);
            expect(coldBodies[0]!.candidates.length).toBeGreaterThan(0);
            expect(itunesCalls).toBe(1);
            const callsAfterCold = upstreamCalls;

            activeBarrier = undefined;
            const repeat = await origFetch(`${baseUrl}/metadata/candidates`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            });
            expect(repeat.status).toBe(200);
            expect(await repeat.json()).toEqual(coldBodies[0]!);
            expect(upstreamCalls).toBe(callsAfterCold);

            // Changing limit is part of the cache key and refetches.
            const changedLimit = await origFetch(`${baseUrl}/metadata/candidates`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ...body, limit: 4 }),
            });
            expect(changedLimit.status).toBe(200);
            await changedLimit.json();
            expect(itunesCalls).toBe(2);

            const invalid = await origFetch(`${baseUrl}/metadata/candidates`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({}),
            });
            expect(invalid.status).toBe(400);
            await invalid.arrayBuffer();
            expect(itunesCalls).toBe(2);
          }),
          Effect.sync(() => {
            globalThis.fetch = origFetch;
            restoreEnvAndCaches(prevYtDlpPath);
          }),
        );
      }),
  );

  it.effect("refetches metadata candidates after the TTL expires", () =>
    Effect.gen(function* () {
      resetAcquisitionSearchCachesForTest();
      const cacheDir = yield* makeTempCache();
      const { url: baseUrl } = yield* startCacheServer(cacheDir);
      const origFetch = globalThis.fetch;
      const prevYtDlpPath = process.env.GRACE_YTDLP_PATH;
      process.env.GRACE_YTDLP_PATH = "";
      const baseNow = 1_800_000_000_000;
      const nowSpy = spyOn(Date, "now").mockReturnValue(baseNow);
      let itunesCalls = 0;
      installFakeFetch(baseUrl, origFetch, {
        itunesMetadata: async () => {
          itunesCalls += 1;
          return new Response(itunesMetadataPayload(), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
      const body = {
        title: "Blinding Lights",
        artist: "The Weeknd",
        album: "After Hours",
        durationMs: 200_000,
      };

      yield* Effect.ensuring(
        Effect.promise(async () => {
          const request = () =>
            origFetch(`${baseUrl}/metadata/candidates`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            });
          const first = await request();
          expect(first.status).toBe(200);
          await first.json();
          expect(itunesCalls).toBe(1);

          const cached = await request();
          expect(cached.status).toBe(200);
          await cached.json();
          expect(itunesCalls).toBe(1);

          nowSpy.mockReturnValue(baseNow + 10 * 60_000 + 1);
          const expired = await request();
          expect(expired.status).toBe(200);
          await expired.json();
          expect(itunesCalls).toBe(2);
        }),
        Effect.sync(() => {
          nowSpy.mockRestore();
          globalThis.fetch = origFetch;
          restoreEnvAndCaches(prevYtDlpPath);
        }),
      );
    }),
  );
});

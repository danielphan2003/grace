import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { TrackId } from "@grace/contracts";
import { vi } from "vite-plus/test";
import { GraceApiClient } from "./api.ts";
import {
  getGraceHttpApiClients,
  getGraceHttpApiUrlBuilder,
  getGraceHttpClient,
  GraceHttpError,
  GraceRequestSignal,
  GraceRequestTimeout,
} from "./httpClient.ts";
import type { GraceAbortSignal, GraceHttpHost, GraceHttpResponse } from "./host.ts";
import { utf8Encode } from "./relayCrypto.ts";
import type { GraceRpcClient } from "./rpcClient.ts";

const makeResponse = (
  body: unknown,
  status = 200,
  headers: Readonly<Record<string, string>> = {},
): GraceHttpResponse => {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const bytes = utf8Encode(text);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    json: async () => JSON.parse(text) as unknown,
    text: async () => text,
    arrayBuffer: async () => {
      const buffer = new ArrayBuffer(bytes.length);
      new Uint8Array(buffer).set(bytes);
      return buffer;
    },
  };
};

describe("Grace Effect HttpClient adapter", () => {
  it.effect(
    "preserves ETag and 304 responses and forwards conditional headers, auth, and signals",
    () =>
      Effect.gen(function* () {
        const requests: Array<{
          readonly url: string;
          readonly headers: Record<string, string>;
          readonly signal: GraceAbortSignal | undefined;
        }> = [];
        const host: GraceHttpHost = {
          getConnection: () => ({ serverUrl: "https://grace.c-137.me/", token: "tok_etag" }),
          fetch: async (url, init) => {
            requests.push({
              url,
              headers: { ...init?.headers },
              signal: init?.signal,
            });
            return makeResponse(undefined, 304, {
              ETag: '"sync-v42"',
              "Cache-Control": "private, max-age=60",
            });
          },
        };
        const signal: GraceAbortSignal = { aborted: false };
        const request = HttpClientRequest.get(
          "https://grace.invalid/api/sync?cursor=4&limit=25",
        ).pipe(HttpClientRequest.setHeader("If-None-Match", '"sync-v42"'));
        const response = yield* getGraceHttpClient(host)
          .execute(request)
          .pipe(
            Effect.provideService(GraceRequestSignal, signal),
            Effect.provideService(GraceRequestTimeout, 2_500),
          );

        expect(response.status).toBe(304);
        expect(response.headers.etag).toBe('"sync-v42"');
        expect(response.headers["cache-control"]).toBe("private, max-age=60");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.url).toBe("https://grace.c-137.me/api/sync?cursor=4&limit=25");
        expect(requests[0]?.headers["If-None-Match"]).toBe('"sync-v42"');
        expect(requests[0]?.headers.Authorization).toBe("Bearer tok_etag");
        expect(requests[0]?.signal).toBeDefined();
        expect(requests[0]?.signal?.aborted).toBe(false);
      }),
  );

  it.effect("decodes typed HttpApiClient responses and rejects invalid payloads", () =>
    Effect.gen(function* () {
      const captureError = (fn: () => Promise<unknown>) =>
        Effect.promise(() =>
          fn().then(
            () => null,
            (error: unknown) => error,
          ),
        );
      const host: GraceHttpHost = {
        getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_api" }),
        fetch: async (url) => {
          if (url.includes("/api/favorites")) {
            return makeResponse({
              trackIds: ["trk_1", "trk_2"],
              favoritedAtMs: { trk_1: 1_700_000_000_000, trk_2: 1_700_000_001_000 },
            });
          }
          if (url.includes("/api/tracks/trk_bad/lyrics")) {
            return makeResponse({ trackId: "trk_bad", format: "missing-fields" });
          }
          return makeResponse({ error: "not found" }, 404);
        },
      };
      const api = new GraceApiClient(host);
      const favorites = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
      expect(favorites.trackIds).toEqual(["trk_1", "trk_2"]);
      expect(favorites.favoritedAtMs.trk_1).toBe(1_700_000_000_000);

      const error = yield* captureError(() => api.getLyrics(TrackId.make("trk_bad")));
      expect(error).toBeInstanceOf(Error);
      if (error instanceof Error) {
        expect(error.message).toContain("Invalid lyrics document");
      }
    }),
  );

  it.effect("maps HTTP error responses to GraceHttpError with server messages", () =>
    Effect.gen(function* () {
      const host: GraceHttpHost = {
        getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_err" }),
        fetch: async () => makeResponse({ error: "track unavailable" }, 409),
      };
      const api = new GraceApiClient(host);
      const error = yield* Effect.promise(() =>
        api.fetchTrackMetadataCandidates(TrackId.make("trk_conflict")).then(
          () => null,
          (cause: unknown) => cause,
        ),
      );
      expect(error).toBeInstanceOf(GraceHttpError);
      if (error instanceof GraceHttpError) {
        expect(error.status).toBe(409);
        expect(error.message).toBe("Track unavailable");
      }
    }),
  );

  it.effect("negotiates compact favorite toggles and accepts legacy full responses", () =>
    Effect.gen(function* () {
      const requests: Array<{
        readonly url: string;
        readonly method: string;
        readonly auth: string | undefined;
      }> = [];
      let mode: "delta" | "legacy" = "delta";
      const host: GraceHttpHost = {
        getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_fav" }),
        fetch: async (url, init) => {
          requests.push({
            url,
            method: init?.method ?? "GET",
            auth: init?.headers?.Authorization,
          });
          if (mode === "delta") {
            return makeResponse({
              trackId: "trk_1",
              favorite: init?.method === "PUT",
              updatedAtMs: 1_760_000_000_000,
            });
          }
          return makeResponse({ trackIds: ["trk_1"], favoritedAtMs: { trk_1: 1 } });
        },
      };
      const api = new GraceApiClient(host);
      const delta = yield* Effect.promise(() => api.setFavorite(TrackId.make("trk_1"), true));
      expect(delta).toEqual({
        kind: "delta",
        trackId: "trk_1",
        favorite: true,
        updatedAtMs: 1_760_000_000_000,
      });
      expect(requests[0]).toEqual({
        url: "https://grace.c-137.me/api/tracks/trk_1/favorite?delta=1",
        method: "PUT",
        auth: "Bearer tok_fav",
      });

      mode = "legacy";
      const legacy = yield* Effect.promise(() => api.setFavorite(TrackId.make("trk_1"), false));
      expect(legacy).toEqual({
        kind: "snapshot",
        trackIds: ["trk_1"],
        favoritedAtMs: { trk_1: 1 },
      });
      expect(requests[1]?.url).toBe("https://grace.c-137.me/api/tracks/trk_1/favorite?delta=1");
      expect(requests[1]?.method).toBe("DELETE");
      expect(requests[1]?.auth).toBe("Bearer tok_fav");
    }),
  );

  it.effect("accepts a legacy full favorite snapshot from an old RPC server ignoring delta", () =>
    Effect.gen(function* () {
      const rpcCalls: Array<{
        readonly trackId: TrackId;
        readonly favorite: boolean;
        readonly delta?: boolean;
      }> = [];
      let httpCalls = 0;
      const legacyRpc = {
        isConnected: () => true,
        run: async <T>(value: T) => value,
        client: {
          "library.setFavorite": (payload: {
            readonly trackId: TrackId;
            readonly favorite: boolean;
            readonly delta?: boolean;
          }) => {
            rpcCalls.push(payload);
            return Promise.resolve({
              trackIds: [payload.trackId],
              favoritedAtMs: { [payload.trackId]: 1_760_000_000_000 },
            });
          },
        },
      } as unknown as GraceRpcClient;
      const api = new GraceApiClient({
        getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_fav_rpc" }),
        fetch: async () => {
          httpCalls += 1;
          return makeResponse({ error: "unexpected" }, 500);
        },
      });
      api.attachRpcClient(legacyRpc);
      const result = yield* Effect.promise(() => api.setFavorite(TrackId.make("trk_1"), true));
      expect(result).toEqual({
        kind: "snapshot",
        trackIds: ["trk_1"],
        favoritedAtMs: { trk_1: 1_760_000_000_000 },
      });
      expect(rpcCalls).toEqual([{ trackId: TrackId.make("trk_1"), favorite: true, delta: true }]);
      expect(httpCalls).toBe(0);
    }),
  );

  it.effect("installs a minimal FormData shim when globalThis.FormData is missing", () =>
    Effect.promise(async () => {
      const scope = globalThis as unknown as { FormData?: unknown };
      try {
        vi.stubGlobal("FormData", undefined);
        vi.resetModules();
        await import("./httpClient.ts");
        expect(typeof scope.FormData).toBe("function");
        const FormDataCtor = scope.FormData as new () => {
          append(name: string, value: unknown): void;
          get(name: string): unknown;
          has(name: string): boolean;
        };
        const form = new FormDataCtor();
        form.append("name", "value");
        expect(form.get("name")).toBe("value");
        expect(form.has("name")).toBe(true);
        expect(form instanceof FormDataCtor).toBe(true);
      } finally {
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    }),
  );

  it.effect("detects HTML sign-in pages on arrayBuffer and text-only hosts", () =>
    Effect.gen(function* () {
      const captureError = (fn: () => Promise<unknown>) =>
        Effect.promise(() =>
          fn().then(
            () => null,
            (error: unknown) => error,
          ),
        );
      const html = "<!doctype html><html><body>Sign in</body></html>";
      const hosts: Array<{ readonly name: string; readonly host: GraceHttpHost }> = [
        {
          name: "arrayBuffer",
          host: {
            getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_html" }),
            fetch: async () => makeResponse(html, 200, { "content-type": "text/html" }),
          },
        },
        {
          name: "text",
          host: {
            getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_html" }),
            fetch: async () => ({
              ok: true,
              status: 200,
              headers: { "content-type": "text/html" },
              json: async () => {
                throw new SyntaxError("Unexpected token <");
              },
              text: async () => html,
            }),
          },
        },
      ];
      for (const { host } of hosts) {
        const api = new GraceApiClient(host);
        const error = yield* captureError(() => api.getStats());
        expect(error).toBeInstanceOf(Error);
        if (error instanceof Error) {
          expect(error.message).toContain("Server returned an HTML sign-in page");
        }
      }

      const errorHost: GraceHttpHost = {
        getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_html" }),
        fetch: async () => makeResponse(html, 502, { "content-type": "text/html" }),
      };
      const error = yield* captureError(() => new GraceApiClient(errorHost).getStats());
      expect(error).toBeInstanceOf(GraceHttpError);
      if (error instanceof GraceHttpError) {
        expect(error.status).toBe(502);
        expect(error.message).toContain("Server returned an HTML sign-in page");
      }
    }),
  );

  it.effect("keeps legitimate HTML text responses from auth.mobileLogin", () =>
    Effect.gen(function* () {
      const html = "<!doctype html><html><body>Sign in to Grace</body></html>";
      const host: GraceHttpHost = {
        getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_login" }),
        fetch: async () => makeResponse(html, 200, { "content-type": "text/html; charset=utf-8" }),
      };
      const clients = getGraceHttpApiClients(getGraceHttpClient(host));
      const value = yield* clients.auth.mobileLogin({ query: { state: "state_123" } });
      expect(value).toBe(html);
    }),
  );

  it.effect("supports older server payloads and normalizes metadata candidates", () =>
    Effect.gen(function* () {
      const host: GraceHttpHost = {
        getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_legacy" }),
        fetch: async (url) => {
          if (url.includes("/api/favorites")) {
            return makeResponse({ trackIds: ["trk_legacy"] });
          }
          if (url.includes("/api/capabilities")) {
            return makeResponse({
              environmentId: "env_legacy",
              name: "Legacy",
              kind: "remote",
              version: "1",
              features: { streaming: true },
            });
          }
          if (url.includes("/metadata/candidates")) {
            return makeResponse({
              trackId: "trk_meta",
              query: "Legacy query",
              current: {
                title: "Song",
                artist: "Artist",
                album: "Album",
                isCompilation: false,
              },
              candidates: [
                {
                  id: "itunes:1",
                  source: "itunes",
                  title: "Song",
                  artist: "Artist",
                  album: "",
                  albumArtist: "",
                  durationMs: 0,
                  releaseType: "single",
                  isCompilation: false,
                  isDeluxe: false,
                  artworkUrl: "",
                  artworkThumbUrl: "",
                  score: 1,
                },
              ],
            });
          }
          return makeResponse({ error: "not found" }, 404);
        },
      };
      const api = new GraceApiClient(host);
      const favorites = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
      expect(favorites.trackIds).toEqual(["trk_legacy"]);
      expect(favorites.favoritedAtMs).toEqual({});

      const capabilities = yield* Effect.promise(() => api.getCapabilities());
      expect(capabilities.features.streaming).toBe(true);
      expect(capabilities.features.transcode).toBe(false);
      expect(capabilities.features.sonicRadio).toBe(false);
      expect(capabilities.features.openSubsonic).toBe(false);

      const metadata = yield* Effect.promise(() => api.fetchTrackMetadataCandidates("trk_meta"));
      expect(metadata.candidates[0]?.album).toBe("Single");
      expect(metadata.candidates[0]?.albumArtist).toBe("Artist");
      expect(metadata.candidates[0]?.durationMs).toBeUndefined();
      expect(metadata.candidates[0]?.artworkUrl).toBeUndefined();
      expect(metadata.candidates[0]?.artworkThumbUrl).toBeUndefined();
    }),
  );

  it("matches the contract URL builder for media fast paths and preserves validation fallbacks", () => {
    const bases = [
      "",
      "https://grace.c-137.me",
      "https://grace.c-137.me/",
      "https://grace.c-137.me/base",
      "HTTPS://Example.COM:443",
    ];
    const ids = ["trk_01", "a/b", "a b", "café", "星", "a?b", "a#b", "a%20b", "a'b(c)*!~"];
    const hashes = ["cov_1", ...ids];
    for (const base of bases) {
      const host: GraceHttpHost = {
        getConnection: () => (base.length > 0 ? { serverUrl: base, token: "tok_parity" } : null),
        fetch: async () => makeResponse({}),
      };
      const api = new GraceApiClient(host);
      const builder = getGraceHttpApiUrlBuilder(base);
      for (const id of ids) {
        expect(api.streamUrl(id)).toBe(
          builder.media.streamTrack({ params: { id: TrackId.make(id) }, query: {} }),
        );
        expect(api.streamUrl(id, "opus", 160)).toBe(
          builder.media.streamTrack({
            params: { id: TrackId.make(id) },
            query: { format: "opus", bitrate: 160 },
          }),
        );
      }
      for (const hash of hashes) {
        for (const width of [512, 127.6, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
          const normalizedWidth = Number.isFinite(width) ? Math.max(1, Math.round(width)) : 512;
          expect(api.coverUrl(hash, width)).toBe(
            builder.media.cover({ params: { hash }, query: { w: normalizedWidth } }),
          );
        }
      }
      for (const id of ["", ".", ".."]) {
        expect(() =>
          builder.media.streamTrack({ params: { id: TrackId.make(id) }, query: {} }),
        ).toThrow();
        expect(() => api.streamUrl(id)).toThrow();
      }
      for (const hash of [".", ".."]) {
        expect(() => builder.media.cover({ params: { hash }, query: { w: 512 } })).toThrow();
        expect(() => api.coverUrl(hash, 512)).toThrow();
      }
    }
    const api = new GraceApiClient({
      getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_parity" }),
      fetch: async () => makeResponse({}),
    });
    expect(() => api.streamUrl("trk_01", "opus", 128.5)).toThrow();
    expect(api.coverUrl(undefined)).toBeNull();
    expect(api.coverUrl("")).toBeNull();
    expect(api.streamUrl("trk_01")).toBe("https://grace.c-137.me/api/tracks/trk_01/stream");
  });

  it("caches the bearer auth header per token and refreshes when the connection changes", () => {
    let token = "tok_one";
    const host: GraceHttpHost = {
      getConnection: () =>
        token.length > 0 ? { serverUrl: "https://grace.c-137.me", token } : null,
      fetch: async () => makeResponse({}),
    };
    const api = new GraceApiClient(host);
    const first = api.getAuthHeader();
    expect(first).toBe("Bearer tok_one");
    expect(api.getAuthHeader()).toBe(first);
    token = "tok_two";
    expect(api.getAuthHeader()).toBe("Bearer tok_two");
    token = "";
    expect(api.getAuthHeader()).toBeNull();
  });

  it.effect("normalizes fractional and non-finite width and durationMs values", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const host: GraceHttpHost = {
        getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_num" }),
        fetch: async (url) => {
          calls.push(url);
          if (url.includes("/api/discovery/lyrics")) {
            return makeResponse({ error: "not found" }, 404);
          }
          if (url.includes("/api/discovery/youtube/match")) {
            return makeResponse({ best: null, candidates: [] });
          }
          return makeResponse({ error: "not found" }, 404);
        },
      };
      const api = new GraceApiClient(host);
      expect(api.coverUrl("cov_1", 127.6)).toContain("w=128");
      expect(api.coverUrl("cov_1", 0)).toContain("w=1");
      expect(api.coverUrl("cov_1", Number.NaN)).toContain("w=512");

      const lyrics = yield* Effect.promise(() =>
        api.getOnDemandLyrics({
          trackId: "od_numeric",
          artist: "Artist",
          title: "Title",
          album: "Album",
          durationMs: 1234.6,
        }),
      );
      expect(lyrics).toBeNull();
      expect(calls[0]).toContain("durationMs=1235");

      const match = yield* Effect.promise(() =>
        api.matchOnDemandYoutube("Artist", "Title", 1234.6),
      );
      expect(match.best).toBeNull();
      expect(calls[1]).toContain("durationMs=1235");
      expect(calls[1]).not.toContain("1234.6");

      yield* Effect.promise(() => api.matchOnDemandYoutube("Artist", "Title", Number.NaN));
      expect(calls[2]).toContain("durationMs=0");
    }),
  );

  it.effect(
    "decodes text, json, and arrayBuffer consistently from a single raw read while isolating buffer mutations",
    () =>
      Effect.gen(function* () {
        const payload = { title: "Café", artist: "Björk", note: "🎵" };
        const expectedText = JSON.stringify(payload);
        const expectedBytes = utf8Encode(expectedText);
        let rawArrayBufferCalls = 0;

        const host: GraceHttpHost = {
          getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_buf" }),
          fetch: async () => ({
            ok: true,
            status: 200,
            headers: { "content-type": "application/json" },
            json: async () => {
              throw new Error("should read via arrayBuffer");
            },
            text: async () => {
              throw new Error("should read via arrayBuffer");
            },
            arrayBuffer: async () => {
              rawArrayBufferCalls += 1;
              const buffer = new ArrayBuffer(expectedBytes.length);
              new Uint8Array(buffer).set(expectedBytes);
              return buffer;
            },
          }),
        };

        const response = yield* getGraceHttpClient(host).execute(
          HttpClientRequest.get("https://grace.invalid/api/track"),
        );

        const firstBuf = yield* response.arrayBuffer;
        expect(new Uint8Array(firstBuf)).toEqual(expectedBytes);
        // Mutating caller-owned ArrayBuffer must not affect cached bytes or subsequent reads.
        new Uint8Array(firstBuf).fill(0x58);

        const secondBuf = yield* response.arrayBuffer;
        expect(new Uint8Array(secondBuf)).toEqual(expectedBytes);
        expect(yield* response.text).toBe(expectedText);
        expect(yield* response.text).toBe(expectedText);
        expect(yield* response.json).toEqual(payload);
        expect(rawArrayBufferCalls).toBe(1);
      }),
  );

  it.effect(
    "reads raw.text() directly for text and json, handles empty bodies, and supports arrayBuffer afterward",
    () =>
      Effect.gen(function* () {
        const payload = { title: "Café", artist: "Björk", note: "🎵" };
        const expectedText = JSON.stringify(payload);
        const expectedBytes = utf8Encode(expectedText);
        let rawTextCalls = 0;
        let rawArrayBufferCalls = 0;
        let rawJsonCalls = 0;

        const host: GraceHttpHost = {
          getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_text" }),
          fetch: async (url) => ({
            ok: true,
            status: 200,
            headers: { "content-type": "application/json" },
            json: async () => {
              rawJsonCalls += 1;
              return JSON.parse(expectedText) as unknown;
            },
            text: async () => {
              rawTextCalls += 1;
              return url.endsWith("/empty") ? "" : expectedText;
            },
            arrayBuffer: async () => {
              rawArrayBufferCalls += 1;
              throw new Error("arrayBuffer should not be called when text/json reads first");
            },
          }),
        };

        const response = yield* getGraceHttpClient(host).execute(
          HttpClientRequest.get("https://grace.invalid/api/track"),
        );

        expect(yield* response.json).toEqual(payload);
        expect(yield* response.text).toBe(expectedText);
        const buf = yield* response.arrayBuffer;
        expect(new Uint8Array(buf)).toEqual(expectedBytes);
        expect(rawTextCalls).toBe(1);
        expect(rawArrayBufferCalls).toBe(0);
        expect(rawJsonCalls).toBe(0);

        const emptyResponse = yield* getGraceHttpClient(host).execute(
          HttpClientRequest.get("https://grace.invalid/api/empty"),
        );
        expect(yield* emptyResponse.json).toBeNull();
        expect(yield* emptyResponse.text).toBe("");
        expect(rawTextCalls).toBe(2);
      }),
  );

  it.effect("falls back cleanly when raw.text and raw.arrayBuffer are absent", () =>
    Effect.gen(function* () {
      const payload = { ok: true, count: 3 };
      const host: GraceHttpHost = {
        getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_json_only" }),
        fetch: async () =>
          ({
            ok: true,
            status: 200,
            headers: { "content-type": "application/json" },
            json: async () => payload,
          }) as unknown as GraceHttpResponse,
      };

      const response = yield* getGraceHttpClient(host).execute(
        HttpClientRequest.get("https://grace.invalid/api/fallback"),
      );
      expect(yield* response.text).toBe(JSON.stringify(payload));
      expect(yield* response.json).toEqual(payload);
    }),
  );

  it.effect(
    "caches history ML priors per tz offset with ETag revalidation and refetches on changed ETags",
    () =>
      Effect.gen(function* () {
        const makePriors = (totalPlays: number) => ({
          totalPlays,
          earliestPlayAtMs: 100,
          latestPlayAtMs: 200,
          daypartPlays: [1, 0, 0, 0, 0, 0, 0, 0],
          dayOfWeekPlays: [1, 0, 0, 0, 0, 0, 0],
          quarterPlays: [1, 0, 0, 0],
          tracks: [],
          artists: [],
        });
        const requests: Array<{
          readonly url: string;
          readonly headers: Record<string, string>;
          readonly signal: GraceAbortSignal | undefined;
        }> = [];
        let etag = '"priors-1"';
        let payload = makePriors(1);
        const host: GraceHttpHost = {
          getConnection: () => ({ serverUrl: "https://grace.c-137.me/base", token: "tok_priors" }),
          fetch: async (url, init) => {
            requests.push({
              url,
              headers: { ...init?.headers },
              signal: init?.signal,
            });
            if (init?.headers?.["If-None-Match"] === etag) {
              return makeResponse(undefined, 304, { ETag: etag });
            }
            return makeResponse(payload, 200, { ETag: etag, "content-type": "application/json" });
          },
        };
        const api = new GraceApiClient(host);
        const signal: GraceAbortSignal = { aborted: false };

        const first = yield* Effect.promise(() => api.getHistoryMlPriors(420, signal));
        expect(first.totalPlays).toBe(1);
        expect(requests[0]?.url).toBe(
          "https://grace.c-137.me/base/api/history/ml-priors?tzOffsetMin=420",
        );
        expect(requests[0]?.headers.Authorization).toBe("Bearer tok_priors");
        expect(requests[0]?.headers["If-None-Match"]).toBeUndefined();
        expect(requests[0]?.signal).toBeDefined();
        expect(requests[0]?.signal?.aborted).toBe(false);

        const second = yield* Effect.promise(() => api.getHistoryMlPriors(420));
        expect(second).toBe(first);
        expect(requests[1]?.headers["If-None-Match"]).toBe('"priors-1"');

        etag = '"priors-2"';
        payload = makePriors(2);
        const third = yield* Effect.promise(() => api.getHistoryMlPriors(420));
        expect(third.totalPlays).toBe(2);
        expect(requests[2]?.headers["If-None-Match"]).toBe('"priors-1"');

        const otherOffset = yield* Effect.promise(() => api.getHistoryMlPriors(-300));
        expect(otherOffset.totalPlays).toBe(2);
        expect(requests[3]?.url).toBe(
          "https://grace.c-137.me/base/api/history/ml-priors?tzOffsetMin=-300",
        );
        expect(requests[3]?.headers["If-None-Match"]).toBeUndefined();

        const fourth = yield* Effect.promise(() => api.getHistoryMlPriors(420));
        expect(fourth.totalPlays).toBe(2);
        expect(requests[4]?.headers["If-None-Match"]).toBe('"priors-2"');
      }),
  );

  it.effect("preserves history ML priors 404, HTML, invalid payload, and network errors", () =>
    Effect.gen(function* () {
      const captureError = (fn: () => Promise<unknown>) =>
        Effect.promise(() =>
          fn().then(
            () => null,
            (error: unknown) => error,
          ),
        );
      const baseUrl = { serverUrl: "https://grace.c-137.me", token: "tok_priors_err" };
      const notFound = yield* captureError(() =>
        new GraceApiClient({
          getConnection: () => baseUrl,
          fetch: async () => makeResponse({ error: "priors unavailable" }, 404),
        }).getHistoryMlPriors(420),
      );
      expect(notFound).toBeInstanceOf(GraceHttpError);
      if (notFound instanceof GraceHttpError) {
        expect(notFound.status).toBe(404);
        expect(notFound.message).toBe("Priors unavailable");
      }

      const htmlError = yield* captureError(() =>
        new GraceApiClient({
          getConnection: () => baseUrl,
          fetch: async () =>
            makeResponse("<!doctype html><html><body>Sign in</body></html>", 200, {
              "content-type": "text/html",
            }),
        }).getHistoryMlPriors(420),
      );
      expect(htmlError).toBeInstanceOf(Error);
      if (htmlError instanceof Error) {
        expect(htmlError.message).toContain("Server returned an HTML sign-in page");
      }

      const invalid = yield* captureError(() =>
        new GraceApiClient({
          getConnection: () => baseUrl,
          fetch: async () => makeResponse({ totalPlays: -1 }, 200),
        }).getHistoryMlPriors(420),
      );
      expect(invalid).toBeInstanceOf(Error);
      if (invalid instanceof Error) {
        expect(invalid.message).toBe("Could not load history ML priors");
      }

      const network = yield* captureError(() =>
        new GraceApiClient({
          getConnection: () => baseUrl,
          fetch: async () => {
            throw new Error("network down");
          },
        }).getHistoryMlPriors(420),
      );
      expect(network).toBeInstanceOf(Error);
      if (network instanceof Error) {
        expect(network.message).toBe("network down");
      }
    }),
  );

  it.effect(
    "caches favorites with ETag capture, conditional revalidation, 304 reuse, 200 replacement, and legacy parity",
    () =>
      Effect.gen(function* () {
        const requests: Array<{
          readonly url: string;
          readonly headers: Record<string, string>;
          readonly signal: GraceAbortSignal | undefined;
        }> = [];
        let etag = '"fav-1"';
        let payload: unknown = {
          trackIds: ["trk_1", "trk_2"],
          favoritedAtMs: { trk_1: 1_700_000_000_000 },
        };
        const host: GraceHttpHost = {
          getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_fav_cache" }),
          fetch: async (url, init) => {
            requests.push({
              url,
              headers: { ...init?.headers },
              signal: init?.signal,
            });
            if (init?.headers?.["If-None-Match"] === etag) {
              return makeResponse(undefined, 304, { ETag: etag });
            }
            return makeResponse(payload, 200, {
              ETag: etag,
              "content-type": "application/json",
            });
          },
        };
        const api = new GraceApiClient(host);
        const signal: GraceAbortSignal = { aborted: false };

        const first = yield* Effect.promise(() => api.getFavoritesWithTimestamps(signal));
        expect(first.trackIds).toEqual(["trk_1", "trk_2"]);
        expect(first.favoritedAtMs).toEqual({ trk_1: 1_700_000_000_000 });
        expect(requests[0]?.url).toBe("https://grace.c-137.me/api/favorites");
        expect(requests[0]?.headers.Authorization).toBe("Bearer tok_fav_cache");
        expect(requests[0]?.headers["If-None-Match"]).toBeUndefined();
        expect(requests[0]?.signal).toBeDefined();
        expect(requests[0]?.signal?.aborted).toBe(false);

        const second = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
        expect(second).toBe(first);
        expect(requests[1]?.headers["If-None-Match"]).toBe('"fav-1"');

        etag = '"fav-2"';
        payload = {
          trackIds: ["trk_1", "trk_3"],
          favoritedAtMs: { trk_1: 1_700_000_000_000, trk_3: 1_700_000_002_000 },
        };
        const third = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
        expect(third.trackIds).toEqual(["trk_1", "trk_3"]);
        expect(third.favoritedAtMs).toEqual({
          trk_1: 1_700_000_000_000,
          trk_3: 1_700_000_002_000,
        });
        expect(requests[2]?.headers["If-None-Match"]).toBe('"fav-1"');

        const fourth = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
        expect(fourth).toBe(third);
        expect(requests[3]?.headers["If-None-Match"]).toBe('"fav-2"');

        etag = '"fav-legacy"';
        payload = { trackIds: ["trk_legacy"] };
        const legacy = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
        expect(legacy.trackIds).toEqual(["trk_legacy"]);
        expect(legacy.favoritedAtMs).toEqual({});
        expect(requests[4]?.headers["If-None-Match"]).toBe('"fav-2"');

        const legacyCached = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
        expect(legacyCached).toBe(legacy);
        expect(requests[5]?.headers["If-None-Match"]).toBe('"fav-legacy"');
      }),
  );

  it.effect(
    "retries favorites unconditionally when a server returns 304 without a cached body",
    () =>
      Effect.gen(function* () {
        const requests: Array<{ readonly headers: Record<string, string> }> = [];
        let favoriteFetches = 0;
        const host: GraceHttpHost = {
          getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_fav_empty" }),
          fetch: async (url, init) => {
            if (!url.includes("/api/favorites")) return makeResponse({ error: "not found" }, 404);
            requests.push({ headers: { ...init?.headers } });
            favoriteFetches += 1;
            if (favoriteFetches === 1) {
              return makeResponse(undefined, 304, { ETag: '"fav-orphan"' });
            }
            if (init?.headers?.["If-None-Match"] === '"fav-fallback"') {
              return makeResponse(undefined, 304, { ETag: '"fav-fallback"' });
            }
            return makeResponse(
              { trackIds: ["trk_fallback"], favoritedAtMs: { trk_fallback: 1_700_000_003_000 } },
              200,
              { ETag: '"fav-fallback"' },
            );
          },
        };
        const api = new GraceApiClient(host);
        const favorites = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
        expect(favorites.trackIds).toEqual(["trk_fallback"]);
        expect(favorites.favoritedAtMs).toEqual({ trk_fallback: 1_700_000_003_000 });
        expect(favoriteFetches).toBe(2);
        expect(requests[0]?.headers["If-None-Match"]).toBeUndefined();
        expect(requests[1]?.headers["If-None-Match"]).toBeUndefined();

        const cached = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
        expect(cached).toBe(favorites);
        expect(requests[2]?.headers["If-None-Match"]).toBe('"fav-fallback"');
      }),
  );

  it.effect("isolates favorites cache by token, server, logout, and client instance", () =>
    Effect.gen(function* () {
      const requests: Array<{
        readonly url: string;
        readonly headers: Record<string, string>;
      }> = [];
      let connection = { serverUrl: "https://a.example", token: "tok_a" };
      let etag = '"a-1"';
      let payload: unknown = { trackIds: ["trk_a"], favoritedAtMs: { trk_a: 1 } };
      let unauthorized = false;
      const host: GraceHttpHost = {
        getConnection: () => connection,
        fetch: async (url, init) => {
          requests.push({ url, headers: { ...init?.headers } });
          if (unauthorized) return makeResponse({ error: "unauthorized" }, 401);
          if (init?.headers?.["If-None-Match"] === etag) {
            return makeResponse(undefined, 304, { ETag: etag });
          }
          return makeResponse(payload, 200, { ETag: etag });
        },
      };
      const api = new GraceApiClient(host);

      const first = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
      expect(first.trackIds).toEqual(["trk_a"]);
      expect(requests[0]?.headers.Authorization).toBe("Bearer tok_a");
      expect(requests[0]?.headers["If-None-Match"]).toBeUndefined();

      connection = { serverUrl: "https://a.example", token: "tok_b" };
      etag = '"b-1"';
      payload = { trackIds: ["trk_b"], favoritedAtMs: { trk_b: 2 } };
      const second = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
      expect(second.trackIds).toEqual(["trk_b"]);
      expect(requests[1]?.headers.Authorization).toBe("Bearer tok_b");
      expect(requests[1]?.headers["If-None-Match"]).toBeUndefined();

      connection = { serverUrl: "https://b.example", token: "tok_b" };
      etag = '"srv-1"';
      payload = { trackIds: ["trk_srv"], favoritedAtMs: { trk_srv: 3 } };
      const third = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
      expect(third.trackIds).toEqual(["trk_srv"]);
      expect(requests[2]?.url).toBe("https://b.example/api/favorites");
      expect(requests[2]?.headers.Authorization).toBe("Bearer tok_b");
      expect(requests[2]?.headers["If-None-Match"]).toBeUndefined();

      connection = { serverUrl: "https://b.example", token: "" };
      unauthorized = true;
      const authError = yield* Effect.promise(() =>
        api.getFavoritesWithTimestamps().then(
          () => null,
          (error: unknown) => error,
        ),
      );
      expect(authError).toBeInstanceOf(GraceHttpError);
      if (authError instanceof GraceHttpError) {
        expect(authError.status).toBe(401);
      }
      expect(requests[3]?.headers.Authorization).toBeUndefined();
      expect(requests[3]?.headers["If-None-Match"]).toBeUndefined();

      connection = { serverUrl: "https://b.example", token: "tok_c" };
      unauthorized = false;
      etag = '"c-1"';
      payload = { trackIds: ["trk_c"], favoritedAtMs: { trk_c: 4 } };
      const fourth = yield* Effect.promise(() => api.getFavoritesWithTimestamps());
      expect(fourth.trackIds).toEqual(["trk_c"]);
      expect(requests[4]?.headers["If-None-Match"]).toBeUndefined();

      const otherRequests: Array<Record<string, string>> = [];
      const otherApi = new GraceApiClient({
        getConnection: () => ({ serverUrl: "https://b.example", token: "tok_c" }),
        fetch: async (_url, init) => {
          otherRequests.push({ ...init?.headers });
          return makeResponse({ trackIds: ["trk_other"], favoritedAtMs: {} }, 200, {
            ETag: '"other-1"',
          });
        },
      });
      const other = yield* Effect.promise(() => otherApi.getFavoritesWithTimestamps());
      expect(other.trackIds).toEqual(["trk_other"]);
      expect(otherRequests[0]?.Authorization).toBe("Bearer tok_c");
      expect(otherRequests[0]?.["If-None-Match"]).toBeUndefined();
      expect(requests[4]?.headers.Authorization).toBe("Bearer tok_c");
    }),
  );

  it("fast-paths on-demand and ws URLs with exact contract URL builder parity", async () => {
    const { getGraceHttpApiUrlBuilder } = await import("./httpClient.ts");
    const bases = [
      "",
      "https://grace.c-137.me",
      "https://grace.c-137.me/",
      "https://grace.c-137.me/base",
      "HTTPS://Example.COM:443",
      "http://localhost:8080/",
    ];
    const values = [
      "dQw4w9WgXcQ",
      "a/b",
      "a b",
      "café",
      "星",
      "a?b",
      "a#b",
      "a%20b",
      "a'b(c)*!~",
      "a+b",
      "a&b",
      "a=b",
      "~!*'()",
      "émoji 🎵",
      ".",
      "..",
      "",
      "a\\b",
      "a:b",
      "a@b",
      "a$b",
      "a,b",
      "a;b",
      "a[b]",
    ];
    const toWsUrl = (httpUrl: string): string =>
      httpUrl.startsWith("https://")
        ? `wss://${httpUrl.slice(8)}`
        : httpUrl.startsWith("http://")
          ? `ws://${httpUrl.slice(7)}`
          : httpUrl;
    for (const base of bases) {
      const host: GraceHttpHost = {
        getConnection: () => (base.length > 0 ? { serverUrl: base, token: "tok_urls" } : null),
        fetch: async () => makeResponse({}),
      };
      const api = new GraceApiClient(host);
      const builder = getGraceHttpApiUrlBuilder(base);
      for (const value of values) {
        if (value.length === 0) {
          expect(api.onDemandCoverUrl(value)).toBeNull();
        } else {
          expect(api.onDemandCoverUrl(value)).toBe(
            builder.media.discoveryCover({ query: { url: value } }),
          );
        }
        expect(api.wsUrl(value)).toBe(toWsUrl(builder.sync.ws({ query: { ticket: value } })));
        if (value === "" || value === "." || value === "..") {
          expect(() => api.onDemandStreamUrl(value)).toThrow();
        } else {
          expect(api.onDemandStreamUrl(value)).toBe(
            builder.media.youtubeStream({ params: { id: value } }),
          );
        }
      }
    }
    expect(
      new GraceApiClient({
        getConnection: () => ({ serverUrl: "https://grace.c-137.me", token: "tok_urls" }),
        fetch: async () => makeResponse({}),
      }).onDemandCoverUrl(undefined),
    ).toBeNull();
    for (const base of [
      "",
      "https://grace.c-137.me",
      "https://grace.c-137.me/",
      "https://grace.c-137.me/base",
    ]) {
      const api = new GraceApiClient({
        getConnection: () => (base.length > 0 ? { serverUrl: base, token: "tok_urls" } : null),
        fetch: async () => makeResponse({}),
      });
      const expectedBase = base.replace(/\/+$/u, "");
      expect(api.onDemandCoverUrl("/api/covers/abc")).toBe(`${expectedBase}/api/covers/abc`);
    }
  });
});

// @effect-diagnostics nodeBuiltinImport:off -- verifies HTTP compression wire bytes with node:zlib gunzip and a loopback acquisition stub.
import * as NodeZlib from "node:zlib";

import * as BunServices from "@effect/platform-bun/BunServices";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";

import {
  closeLoopbackServer,
  makeTestHttpLayer,
  serverUrl,
  startLoopbackServer,
} from "../testing/app.testkit.ts";

const searchPayload = {
  id: "search-1",
  status: "complete",
  results: Array.from({ length: 5_000 }, (_, index) => ({
    username: `peer-${index % 50}`,
    filename: `/music/Artist/Album/${String(index).padStart(4, "0")} - Signal Line Across Tau Ceti.flac`,
    size: 30_000_000 + index,
    bitrate: 1_411,
    durationMs: 210_000 + index,
    slotsFree: true,
    uploadSpeed: 1_000_000,
    queueLength: 0,
  })),
};

const lyricsPayload = {
  extension: ".lrc",
  content: Array.from(
    { length: 60 },
    (_, index) =>
      `[00:${String(index).padStart(2, "0")}.00]Signal line ${index} across tau ceti frequencies`,
  ).join("\n"),
};

const createAcquisitionStub = () =>
  startLoopbackServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/soulseek/searches/search-1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(searchPayload));
      return;
    }
    if (url.pathname === "/soulseek/searches/missing") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "search not found" }));
      return;
    }
    if (url.pathname === "/lyrics") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(lyricsPayload));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

describe("@grace/server discovery compression", () => {
  it.effect("compresses discovery proxy polls and on-demand lyrics with gzip and zstd", () =>
    Effect.gen(function* () {
      const stub = yield* Effect.acquireRelease(
        Effect.promise(() => createAcquisitionStub()),
        (server) => Effect.promise(() => closeLoopbackServer(server)),
      );
      const acquisitionUrl = Option.some(serverUrl(stub));
      const httpLayer = makeTestHttpLayer({ acquisitionUrl });
      yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(httpLayer)),
        (webHandler) =>
          Effect.gen(function* () {
            const request = (path: string, headers?: Record<string, string>) =>
              Effect.promise(() =>
                webHandler.handler(
                  new Request(
                    `http://grace.local${path}`,
                    headers === undefined ? {} : { headers },
                  ),
                  undefined as never,
                ),
              );

            for (const path of [
              "/api/discovery/soulseek/searches/search-1",
              "/api/discovery/lyrics?trackId=od_preview&artist=Erid&title=Signal",
            ]) {
              const rawRes = yield* request(path);
              expect(rawRes.status).toBe(200);
              expect(rawRes.headers.get("content-encoding")).toBeNull();
              const rawBytes = new Uint8Array(yield* Effect.promise(() => rawRes.arrayBuffer()));
              expect(rawBytes.byteLength).toBeGreaterThanOrEqual(512);

              const gzipRes = yield* request(path, { "accept-encoding": "gzip" });
              expect(gzipRes.status).toBe(200);
              expect(gzipRes.headers.get("content-encoding")).toBe("gzip");
              expect(gzipRes.headers.get("vary")).toContain("Accept-Encoding");
              const gzipBytes = new Uint8Array(yield* Effect.promise(() => gzipRes.arrayBuffer()));
              expect(gzipBytes.byteLength).toBeLessThan(rawBytes.byteLength);
              expect(new Uint8Array(NodeZlib.gunzipSync(gzipBytes))).toEqual(rawBytes);

              const zstdRes = yield* request(path, { "accept-encoding": "zstd, gzip" });
              expect(zstdRes.status).toBe(200);
              expect(zstdRes.headers.get("content-encoding")).toBe("zstd");
              expect(zstdRes.headers.get("vary")).toContain("Accept-Encoding");
              const zstdBytes = new Uint8Array(yield* Effect.promise(() => zstdRes.arrayBuffer()));
              expect(zstdBytes.byteLength).toBeLessThan(rawBytes.byteLength);
              expect(new Uint8Array(Bun.zstdDecompressSync(zstdBytes))).toEqual(rawBytes);
            }

            const missingRes = yield* request("/api/discovery/soulseek/searches/missing", {
              "accept-encoding": "gzip",
            });
            expect(missingRes.status).toBe(404);
            expect(missingRes.headers.get("content-encoding")).toBeNull();
            expect(yield* Effect.promise(() => missingRes.json())).toEqual({
              error: "search not found",
            });
          }),
        (webHandler) => Effect.promise(() => webHandler.dispose()),
      );
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "compresses static assets with zstd preferred over gzip, including >2 MB files, with ETag/304/HEAD parity",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const webDistDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-static-compress-" });
        yield* fs.makeDirectory(path.join(webDistDir, "assets"), { recursive: true });
        const encoder = new TextEncoder();
        const makeContent = (length: number) => {
          const unit = 'export const line = "Signal line across tau ceti 0123456789";\n';
          let content = "";
          while (content.length < length) content += unit;
          return content.slice(0, length);
        };
        const smallBytes = encoder.encode(makeContent(1_200_000));
        const largeBytes = encoder.encode(makeContent(2_200_000));
        yield* fs.writeFile(path.join(webDistDir, "assets/small.js"), smallBytes);
        yield* fs.writeFile(path.join(webDistDir, "assets/large.js"), largeBytes);
        yield* fs.writeFileString(
          path.join(webDistDir, "index.html"),
          "<!doctype html><html><body>ok</body></html>",
        );

        const httpLayer = makeTestHttpLayer({ webDistDir: Option.some(webDistDir) });
        yield* Effect.acquireUseRelease(
          Effect.sync(() => HttpRouter.toWebHandler(httpLayer)),
          (webHandler) =>
            Effect.gen(function* () {
              const request = (pathName: string, init?: RequestInit) =>
                Effect.promise(() =>
                  webHandler.handler(
                    new Request(`http://grace.local${pathName}`, init),
                    undefined as never,
                  ),
                );
              for (const [assetPath, raw] of [
                ["/assets/small.js", smallBytes],
                ["/assets/large.js", largeBytes],
              ] as const) {
                const zstdOnly = yield* request(assetPath, {
                  headers: { "accept-encoding": "zstd" },
                });
                expect(zstdOnly.status).toBe(200);
                expect(zstdOnly.headers.get("content-encoding")).toBe("zstd");
                expect(zstdOnly.headers.get("vary")).toContain("Accept-Encoding");
                expect(zstdOnly.headers.get("cache-control")).toBe(
                  "public, max-age=31536000, immutable",
                );
                const zstdEtag = zstdOnly.headers.get("etag") ?? "";
                expect(zstdEtag.length).toBeGreaterThan(0);
                const zstdBytes = new Uint8Array(
                  yield* Effect.promise(() => zstdOnly.arrayBuffer()),
                );
                expect(zstdBytes.byteLength).toBeLessThan(raw.byteLength);
                expect(new Uint8Array(Bun.zstdDecompressSync(zstdBytes))).toEqual(raw);

                const both = yield* request(assetPath, {
                  headers: { "accept-encoding": "gzip, zstd" },
                });
                expect(both.status).toBe(200);
                expect(both.headers.get("content-encoding")).toBe("zstd");
                expect(both.headers.get("etag")).toBe(zstdEtag);
                const bothBytes = new Uint8Array(yield* Effect.promise(() => both.arrayBuffer()));
                expect(new Uint8Array(Bun.zstdDecompressSync(bothBytes))).toEqual(raw);

                const gzipOnly = yield* request(assetPath, {
                  headers: { "accept-encoding": "gzip" },
                });
                expect(gzipOnly.status).toBe(200);
                expect(gzipOnly.headers.get("content-encoding")).toBe("gzip");
                expect(gzipOnly.headers.get("etag")).toBe(zstdEtag);
                const gzipBytes = new Uint8Array(
                  yield* Effect.promise(() => gzipOnly.arrayBuffer()),
                );
                expect(gzipBytes.byteLength).toBeLessThan(raw.byteLength);
                expect(new Uint8Array(NodeZlib.gunzipSync(gzipBytes))).toEqual(raw);

                const identity = yield* request(assetPath, {
                  headers: { "accept-encoding": "identity" },
                });
                expect(identity.status).toBe(200);
                expect(identity.headers.get("content-encoding")).toBeNull();
                const identityBytes = new Uint8Array(
                  yield* Effect.promise(() => identity.arrayBuffer()),
                );
                expect(identityBytes).toEqual(raw);

                const notModified = yield* request(assetPath, {
                  headers: { "if-none-match": zstdEtag },
                });
                expect(notModified.status).toBe(304);
                expect(notModified.headers.get("etag")).toBe(zstdEtag);
                expect(notModified.headers.get("cache-control")).toBe(
                  "public, max-age=31536000, immutable",
                );
                expect((yield* Effect.promise(() => notModified.arrayBuffer())).byteLength).toBe(0);

                const head = yield* request(assetPath, {
                  method: "HEAD",
                  headers: { "accept-encoding": "zstd, gzip" },
                });
                expect(head.status).toBe(200);
                expect(head.headers.get("etag")).toBe(zstdEtag);
                expect(head.headers.get("cache-control")).toBe(
                  "public, max-age=31536000, immutable",
                );
                expect(head.headers.get("content-type")).toContain("javascript");
                expect(head.headers.get("content-length")).toBe(String(raw.byteLength));
                expect((yield* Effect.promise(() => head.arrayBuffer())).byteLength).toBe(0);
              }
            }),
          (webHandler) => Effect.promise(() => webHandler.dispose()),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );
});

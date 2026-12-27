// @effect-diagnostics nodeBuiltinImport:off globalFetchInEffect:off -- tests synthesize FLAC fixtures, spy on child process spawns, and call the loopback HTTP test server.
import { spyOn } from "bun:test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as TestClock from "effect/testing/TestClock";

import * as Main from "../Main.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as LibraryScanner from "../scanner/LibraryScanner.ts";
import {
  bunSqliteDriver,
  FIXTURES_TRACKS_DIR,
  makeTestConfigLayer,
  makeTestServicesLayer,
} from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as CoverOptimizer from "./CoverOptimizer.ts";
import * as CoverStorage from "./CoverStorage.ts";
import * as CoverVariants from "./CoverVariants.ts";
import * as LibraryStore from "./LibraryStore.ts";

const makeWebp = (size: number, fill: number): Uint8Array => {
  const bytes = new Uint8Array(Math.max(16, size)).fill(fill);
  bytes.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 0);
  return bytes;
};

const makeLargePng = (width: number, height: number, size: number, fill: number): Uint8Array => {
  const bytes = new Uint8Array(size).fill(fill);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
};

const concatBytes = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const makeFlacWithEmbeddedCover = (fixture: Uint8Array, png: Uint8Array): Uint8Array => {
  const blocks: Array<{ readonly type: number; readonly payload: Uint8Array }> = [];
  let offset = 4;
  while (offset + 4 <= fixture.byteLength) {
    const header = fixture[offset]!;
    const isLast = (header & 0x80) !== 0;
    const type = header & 0x7f;
    const length =
      ((fixture[offset + 1] ?? 0) << 16) |
      ((fixture[offset + 2] ?? 0) << 8) |
      (fixture[offset + 3] ?? 0);
    offset += 4;
    const payload = fixture.subarray(offset, offset + length);
    offset += length;
    if (type !== 6) blocks.push({ type, payload });
    if (isLast) break;
  }
  const mime = new TextEncoder().encode("image/png");
  const u32 = (value: number): Uint8Array => {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value, false);
    return bytes;
  };
  const picture = concatBytes([
    u32(3),
    u32(mime.byteLength),
    mime,
    u32(0),
    u32(1024),
    u32(1024),
    u32(24),
    u32(0),
    u32(png.byteLength),
    png,
  ]);
  blocks.push({ type: 6, payload: picture });
  const chunks: Array<Uint8Array> = [new TextEncoder().encode("fLaC")];
  blocks.forEach((block, index) => {
    const header = new Uint8Array(4);
    header[0] = (index === blocks.length - 1 ? 0x80 : 0) | block.type;
    header[1] = (block.payload.byteLength >> 16) & 0xff;
    header[2] = (block.payload.byteLength >> 8) & 0xff;
    header[3] = block.payload.byteLength & 0xff;
    chunks.push(header, block.payload);
  });
  return concatBytes(chunks);
};

interface FakeBunImageController {
  readonly encodeCalls: ReadonlyArray<{
    readonly width: number;
    readonly quality: number | undefined;
    readonly inputLength: number;
  }>;
  readonly spawnCalls: () => number;
  readonly releaseOptimizeGate: () => void;
  readonly setMode: (mode: "shrink" | "fail") => void;
  readonly restore: () => void;
}

const installFakeBunImage = (
  initialMode: "shrink" | "fail" = "shrink",
  options?: { readonly gateOptimize?: boolean },
): FakeBunImageController => {
  CoverVariants.clearCoverVariantMemoryCache();
  const bunGlobal = (globalThis as { Bun?: { Image?: unknown } }).Bun;
  const originalImage = bunGlobal?.Image;
  const calls: Array<{
    readonly width: number;
    readonly quality: number | undefined;
    readonly inputLength: number;
  }> = [];
  let mode = initialMode;
  let gateOpen = options?.gateOptimize !== true;
  let releaseGate!: () => void;
  const optimizeGate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let spawnCalls = 0;

  class FakeBunImage {
    private readonly input: Uint8Array;
    private width = 0;
    private quality: number | undefined;

    constructor(input: Uint8Array) {
      this.input = input;
    }

    resize(width: number) {
      this.width = width;
      return this;
    }

    webp(webpOptions?: { readonly quality?: number }) {
      this.quality = webpOptions?.quality;
      return this;
    }

    jpeg() {
      return this;
    }

    async bytes(): Promise<Uint8Array> {
      calls.push({
        width: this.width,
        quality: this.quality,
        inputLength: this.input.byteLength,
      });
      if (!gateOpen && this.width >= CoverVariants.CANONICAL_COVER_MAX_WIDTH) {
        await optimizeGate;
      }
      if (mode === "fail") throw new Error("fake encoder failure");
      const size =
        this.width === 128
          ? Math.max(64, Math.floor(this.input.byteLength / 64))
          : Math.max(64, Math.floor(this.input.byteLength / 32));
      return makeWebp(size, (this.input.byteLength + this.width) % 251);
    }
  }

  if (bunGlobal !== undefined) {
    bunGlobal.Image = FakeBunImage;
  }
  const spawnSpy = spyOn(NodeChildProcess, "spawn").mockImplementation((() => {
    spawnCalls += 1;
    const child = {
      on(event: string, listener: (...args: Array<unknown>) => void) {
        if (event === "close") {
          queueMicrotask(() => listener(1, null));
        }
        return child;
      },
    };
    return child as unknown as ReturnType<typeof NodeChildProcess.spawn>;
  }) as typeof NodeChildProcess.spawn);

  return {
    encodeCalls: calls,
    spawnCalls: () => spawnCalls,
    releaseOptimizeGate: () => {
      gateOpen = true;
      releaseGate();
    },
    setMode: (nextMode) => {
      mode = nextMode;
    },
    restore: () => {
      gateOpen = true;
      releaseGate();
      spawnSpy.mockRestore();
      if (bunGlobal !== undefined) {
        bunGlobal.Image = originalImage;
      }
      CoverVariants.clearCoverVariantMemoryCache();
    },
  };
};

const withFakeBunImage = <A, E, R>(
  initialMode: "shrink" | "fail",
  options: { readonly gateOptimize?: boolean } | undefined,
  use: (fake: FakeBunImageController) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => installFakeBunImage(initialMode, options)),
    use,
    (fake) => Effect.sync(fake.restore),
  );

const makeFileServicesLayer = (dbPath: string, musicDir: string) =>
  Main.services.pipe(
    Layer.provideMerge(
      Sqlite.makeLayer(bunSqliteDriver, {
        filename: dbPath,
        backgroundMaintenance: false,
      }),
    ),
    Layer.provideMerge(Reactivity.layer),
    Layer.provideMerge(makeTestConfigLayer({ dbPath, musicDir })),
    Layer.provideMerge(BunServices.layer),
  );

describe("@grace/server/library/CoverOptimization", () => {
  it.effect(
    "defers scan cover optimization, serves raw covers, optimizes in bounded batches, and skips re-enqueue on rescan",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-cover-defer-" });
        const fixture = yield* fs.readFile(path.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac"));
        const rawCovers: Array<Uint8Array> = [];
        for (let i = 0; i < 3; i += 1) {
          const png = makeLargePng(1024, 1024, 20_000 + i * 17, i + 1);
          rawCovers.push(png);
          yield* fs.writeFile(
            path.join(tempDir, `track-${i}.flac`),
            makeFlacWithEmbeddedCover(fixture, png),
          );
        }

        yield* withFakeBunImage("shrink", undefined, (fake) =>
          Effect.gen(function* () {
            const layer = makeTestServicesLayer({ musicDir: tempDir });
            yield* Effect.gen(function* () {
              const scanner = yield* LibraryScanner.LibraryScanner;
              const store = yield* LibraryStore.LibraryStore;
              const optimizer = yield* CoverOptimizer.CoverOptimizer;
              const now = yield* Clock.currentTimeMillis;

              const first = yield* scanner.scanNow();
              expect(first.coversExtracted).toBe(3);
              expect(fake.encodeCalls).toHaveLength(0);

              const tracks = yield* store.searchTracks("");
              expect(tracks).toHaveLength(3);
              const hashes = tracks.map((track) => track.coverHash);
              expect(hashes.every((hash) => hash !== undefined)).toBe(true);
              const uniqueHashes = new Set(hashes.filter((hash) => hash !== undefined));
              expect(uniqueHashes.size).toBe(3);

              for (const hash of uniqueHashes) {
                const meta = Option.getOrThrow(yield* store.getCoverMeta(hash));
                expect(meta.mimeType).toBe("image/png");
                expect(meta.optimizeAttempted).toBe(false);
                expect(meta.version).toBe(0);
                const cover = Option.getOrThrow(yield* store.getCover(hash));
                expect(cover.data.byteLength).toBe(meta.sizeBytes);
                expect(cover.data[0]).toBe(0x89);
              }
              const pendingBefore = yield* store.listPendingCoverOptimizations(
                CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
                10,
                now,
                CoverOptimizer.CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
              );
              expect(pendingBefore).toHaveLength(3);

              const rescan = yield* scanner.scanNow();
              expect(rescan.indexedTracks).toBe(0);
              expect(rescan.skippedUnchanged).toBe(3);
              expect(rescan.coversExtracted).toBe(0);
              expect(fake.encodeCalls).toHaveLength(0);
              const pendingAfterRescan = yield* store.listPendingCoverOptimizations(
                CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
                10,
                now,
                CoverOptimizer.CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
              );
              expect(pendingAfterRescan).toHaveLength(3);

              const firstBatch = yield* optimizer.processPending(2);
              expect(firstBatch.checked).toBe(2);
              expect(firstBatch.optimized).toBe(2);
              expect(firstBatch.failed).toBe(0);
              expect(fake.encodeCalls).toHaveLength(2);
              expect(
                fake.encodeCalls.every(
                  (call) => call.width === CoverVariants.CANONICAL_COVER_MAX_WIDTH,
                ),
              ).toBe(true);
              const pendingAfterFirstBatch = yield* store.listPendingCoverOptimizations(
                CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
                10,
                now,
                CoverOptimizer.CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
              );
              expect(pendingAfterFirstBatch).toHaveLength(1);

              const secondBatch = yield* optimizer.processPending(10);
              expect(secondBatch.checked).toBe(1);
              expect(secondBatch.optimized).toBe(1);
              expect(fake.encodeCalls).toHaveLength(3);
              const pendingAfterOptimize = yield* store.listPendingCoverOptimizations(
                CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
                10,
                now,
                CoverOptimizer.CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
              );
              expect(pendingAfterOptimize).toHaveLength(0);

              for (const hash of uniqueHashes) {
                const meta = Option.getOrThrow(yield* store.getCoverMeta(hash));
                expect(meta.mimeType).toBe("image/webp");
                expect(meta.optimizeAttempted).toBe(true);
                expect(meta.version).toBe(1);
                expect(meta.sizeBytes).toBeLessThan(20_000);
                const cover = Option.getOrThrow(yield* store.getCover(hash));
                expect(CoverVariants.isValidWebpPayload(cover.data)).toBe(true);
              }

              // Rescan and re-storing an existing optimized hash do not reopen optimization.
              const rescanAfterOptimize = yield* scanner.scanNow();
              expect(rescanAfterOptimize.skippedUnchanged).toBe(3);
              expect(rescanAfterOptimize.coversExtracted).toBe(0);
              for (const rawCover of rawCovers) {
                const storedHash = yield* CoverStorage.storeCanonicalCoverFromSource(
                  store,
                  rawCover,
                  "image/png",
                );
                expect(uniqueHashes.has(storedHash)).toBe(true);
              }
              expect(fake.encodeCalls).toHaveLength(3);
              const pendingAfterReStore = yield* store.listPendingCoverOptimizations(
                CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
                10,
                now,
                CoverOptimizer.CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
              );
              expect(pendingAfterReStore).toHaveLength(0);
            }).pipe(Effect.provide(layer));
          }),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "bounds failed cover optimization attempts with backoff and marks exhausted covers attempted",
    () =>
      withFakeBunImage("fail", undefined, (fake) =>
        Effect.gen(function* () {
          const layer = makeTestServicesLayer();
          yield* Effect.gen(function* () {
            const store = yield* LibraryStore.LibraryStore;
            const optimizer = yield* CoverOptimizer.CoverOptimizer;
            const sql = yield* SqlClient.SqlClient;
            const source = makeLargePng(1024, 1024, 24_000, 0x33);
            const baseNow = 1_000_000;
            yield* TestClock.setTime(baseNow);
            const hash = yield* CoverStorage.storeCanonicalCoverFromSource(
              store,
              source,
              "image/png",
            );
            expect(fake.encodeCalls).toHaveLength(0);

            const first = yield* optimizer.optimizeHash(hash);
            expect(first).toBe("failed");
            expect(fake.encodeCalls).toHaveLength(1);
            expect(fake.spawnCalls()).toBe(1);
            const firstRow = yield* sql<{
              readonly optimize_attempts: number;
              readonly optimize_next_attempt_at: number;
              readonly optimize_attempted: number;
            }>`SELECT optimize_attempts, optimize_next_attempt_at, optimize_attempted FROM covers WHERE hash = ${hash}`;
            expect(firstRow[0]?.optimize_attempts).toBe(1);
            expect(firstRow[0]?.optimize_attempted).toBe(0);
            expect(firstRow[0]?.optimize_next_attempt_at).toBe(
              baseNow + CoverOptimizer.CANONICAL_COVER_OPTIMIZE_BACKOFF_MS[0],
            );
            const immediatePending = yield* store.listPendingCoverOptimizations(
              CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
              10,
              baseNow,
              CoverOptimizer.CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
            );
            expect(immediatePending).toHaveLength(0);
            expect(yield* optimizer.optimizeHash(hash)).toBe("skipped");
            expect(fake.encodeCalls).toHaveLength(1);

            yield* TestClock.adjust(
              `${CoverOptimizer.CANONICAL_COVER_OPTIMIZE_BACKOFF_MS[0]} millis`,
            );
            const second = yield* optimizer.optimizeHash(hash);
            expect(second).toBe("failed");
            expect(fake.encodeCalls).toHaveLength(2);
            expect(fake.spawnCalls()).toBe(2);

            yield* TestClock.adjust(
              `${CoverOptimizer.CANONICAL_COVER_OPTIMIZE_BACKOFF_MS[1]} millis`,
            );
            const third = yield* optimizer.optimizeHash(hash);
            expect(third).toBe("failed");
            expect(fake.encodeCalls).toHaveLength(3);
            expect(fake.spawnCalls()).toBe(3);

            const terminalRow = yield* sql<{
              readonly optimize_attempts: number;
              readonly optimize_next_attempt_at: number;
              readonly optimize_attempted: number;
            }>`SELECT optimize_attempts, optimize_next_attempt_at, optimize_attempted FROM covers WHERE hash = ${hash}`;
            expect(terminalRow[0]?.optimize_attempts).toBe(3);
            expect(terminalRow[0]?.optimize_attempted).toBe(1);
            expect(terminalRow[0]?.optimize_next_attempt_at).toBe(0);
            expect(yield* optimizer.optimizeHash(hash)).toBe("skipped");
            expect(fake.encodeCalls).toHaveLength(3);
            const meta = Option.getOrThrow(yield* store.getCoverMeta(hash));
            expect(meta.optimizeAttempted).toBe(true);
            expect(meta.version).toBe(0);
            const pendingAfterExhaustion = yield* store.listPendingCoverOptimizations(
              CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
              10,
              baseNow + 10 * 60 * 60 * 1_000,
              CoverOptimizer.CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
            );
            expect(pendingAfterExhaustion).toHaveLength(0);
            expect(
              yield* CoverStorage.storeCanonicalCoverFromSource(store, source, "image/png"),
            ).toBe(hash);
            expect(yield* optimizer.optimizeHash(hash)).toBe("skipped");
          }).pipe(Effect.provide(layer));
        }),
      ).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "serves raw covers, lazily optimizes on first cover request, and versions ETags and variants across the byte change",
    () =>
      withFakeBunImage("shrink", { gateOptimize: true }, (fake) =>
        Effect.gen(function* () {
          const serverLayer = HttpRouter.serve(Main.router, { disableLogger: true }).pipe(
            Layer.provideMerge(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 })),
            Layer.provideMerge(
              Sqlite.makeLayer(bunSqliteDriver, {
                filename: ":memory:",
                backgroundMaintenance: false,
              }),
            ),
            Layer.provideMerge(Reactivity.layer),
            Layer.provideMerge(makeTestConfigLayer()),
            Layer.provideMerge(BunServices.layer),
          );
          const ctx = yield* Layer.build(serverLayer);
          const httpServer = yield* Effect.service(HttpServer.HttpServer).pipe(Effect.provide(ctx));
          const store = yield* Effect.service(LibraryStore.LibraryStore).pipe(Effect.provide(ctx));
          const optimizer = yield* Effect.service(CoverOptimizer.CoverOptimizer).pipe(
            Effect.provide(ctx),
          );
          const address = httpServer.address;
          if (address._tag !== "InetAddressV4" && address._tag !== "InetAddressV6") {
            return yield* Effect.die(new Error(`Expected Inet address, got ${address._tag}`));
          }
          const baseUrl = `http://127.0.0.1:${address.port}`;
          const request = (path: string, headers?: Readonly<Record<string, string>>) =>
            Effect.promise(async () => {
              const response = await fetch(`${baseUrl}${path}`, { headers });
              const bytes = new Uint8Array(await response.arrayBuffer());
              return { response, bytes };
            });

          const raw = makeLargePng(1024, 1024, 20_000, 0x44);
          const hash = yield* CoverStorage.storeCanonicalCoverFromSource(store, raw, "image/png");
          expect(fake.encodeCalls).toHaveLength(0);
          const rawMeta = Option.getOrThrow(yield* store.getCoverMeta(hash));
          expect(rawMeta.mimeType).toBe("image/png");
          expect(rawMeta.version).toBe(0);
          expect(rawMeta.optimizeAttempted).toBe(false);

          const canonicalBefore = yield* request(`/api/covers/${hash}`);
          expect(canonicalBefore.response.status).toBe(200);
          expect(canonicalBefore.response.headers.get("content-type")).toBe("image/png");
          expect(canonicalBefore.response.headers.get("etag")).toBe(`"${hash}"`);
          expect(Array.from(canonicalBefore.bytes)).toEqual(Array.from(raw));

          const variantBefore = yield* request(`/api/covers/${hash}?w=128`, {
            accept: "image/webp",
          });
          expect(variantBefore.response.status).toBe(200);
          expect(variantBefore.response.headers.get("content-type")).toBe("image/webp");
          expect(variantBefore.response.headers.get("etag")).toBe(`"${hash}-w128-webp"`);
          expect(CoverVariants.isValidWebpPayload(variantBefore.bytes)).toBe(true);

          fake.releaseOptimizeGate();
          yield* optimizer.drain;

          const optimizedMeta = Option.getOrThrow(yield* store.getCoverMeta(hash));
          expect(optimizedMeta.mimeType).toBe("image/webp");
          expect(optimizedMeta.version).toBe(1);
          expect(optimizedMeta.optimizeAttempted).toBe(true);
          expect(optimizedMeta.sizeBytes).toBeLessThan(raw.byteLength);
          const optimizedCover = Option.getOrThrow(yield* store.getCover(hash));
          expect(CoverVariants.isValidWebpPayload(optimizedCover.data)).toBe(true);

          const canonicalAfter = yield* request(`/api/covers/${hash}`);
          expect(canonicalAfter.response.status).toBe(200);
          expect(canonicalAfter.response.headers.get("content-type")).toBe("image/webp");
          expect(canonicalAfter.response.headers.get("etag")).toBe(`"${hash}-v1"`);
          expect(Array.from(canonicalAfter.bytes)).toEqual(Array.from(optimizedCover.data));
          expect(Array.from(canonicalAfter.bytes)).not.toEqual(Array.from(raw));

          const variantAfter = yield* request(`/api/covers/${hash}?w=128`, {
            accept: "image/webp",
          });
          expect(variantAfter.response.status).toBe(200);
          expect(variantAfter.response.headers.get("etag")).toBe(`"${hash}-v1-w128-webp"`);
          expect(variantAfter.bytes).not.toEqual(variantBefore.bytes);

          const staleCanonical = yield* request(`/api/covers/${hash}`, {
            "if-none-match": `"${hash}"`,
          });
          expect(staleCanonical.response.status).toBe(200);
          expect(staleCanonical.response.headers.get("etag")).toBe(`"${hash}-v1"`);
          expect(Array.from(staleCanonical.bytes)).toEqual(Array.from(optimizedCover.data));

          const currentCanonical = yield* request(`/api/covers/${hash}`, {
            "if-none-match": `"${hash}-v1"`,
          });
          expect(currentCanonical.response.status).toBe(304);

          const staleVariant = yield* request(`/api/covers/${hash}?w=128`, {
            accept: "image/webp",
            "if-none-match": `"${hash}-w128-webp"`,
          });
          expect(staleVariant.response.status).toBe(200);
          expect(staleVariant.response.headers.get("etag")).toBe(`"${hash}-v1-w128-webp"`);
          expect(Array.from(staleVariant.bytes)).toEqual(Array.from(variantAfter.bytes));

          const currentVariant = yield* request(`/api/covers/${hash}?w=128`, {
            accept: "image/webp",
            "if-none-match": `"${hash}-v1-w128-webp"`,
          });
          expect(currentVariant.response.status).toBe(304);
        }),
      ).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "forces synchronous cover optimization when GRACE_DEFER_COVER_OPTIMIZATION is disabled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-cover-sync-" });
        const fixture = yield* fs.readFile(path.join(FIXTURES_TRACKS_DIR, "01-grace-note.flac"));
        for (let i = 0; i < 2; i += 1) {
          const png = makeLargePng(1024, 1024, 21_000 + i * 13, i + 0x51);
          yield* fs.writeFile(
            path.join(tempDir, `track-${i}.flac`),
            makeFlacWithEmbeddedCover(fixture, png),
          );
        }

        yield* withFakeBunImage("shrink", undefined, (fake) =>
          Effect.gen(function* () {
            const layer = makeTestServicesLayer({
              musicDir: tempDir,
              deferCoverOptimization: false,
            });
            yield* Effect.gen(function* () {
              const scanner = yield* LibraryScanner.LibraryScanner;
              const store = yield* LibraryStore.LibraryStore;
              const now = yield* Clock.currentTimeMillis;
              const summary = yield* scanner.scanNow();
              expect(summary.coversExtracted).toBe(2);
              expect(fake.encodeCalls).toHaveLength(2);
              const tracks = yield* store.searchTracks("");
              expect(tracks).toHaveLength(2);
              for (const track of tracks) {
                expect(track.coverHash).toBeDefined();
                if (track.coverHash === undefined) continue;
                const meta = Option.getOrThrow(yield* store.getCoverMeta(track.coverHash));
                expect(meta.mimeType).toBe("image/webp");
                expect(meta.optimizeAttempted).toBe(true);
                expect(meta.version).toBe(0);
                const cover = Option.getOrThrow(yield* store.getCover(track.coverHash));
                expect(CoverVariants.isValidWebpPayload(cover.data)).toBe(true);
              }
              const pending = yield* store.listPendingCoverOptimizations(
                CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
                10,
                now,
                CoverOptimizer.CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
              );
              expect(pending).toHaveLength(0);
              const rescan = yield* scanner.scanNow();
              expect(rescan.skippedUnchanged).toBe(2);
              expect(fake.encodeCalls).toHaveLength(2);
            }).pipe(Effect.provide(layer));
          }),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("resumes persisted pending optimization after a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "grace-cover-restart-" });
      const dbPath = path.join(tempDir, "grace.sqlite");
      const raw = makeLargePng(1024, 1024, 22_000, 0x66);
      let hash = "";
      yield* withFakeBunImage("shrink", undefined, (fake) =>
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            const store = yield* LibraryStore.LibraryStore;
            hash = yield* CoverStorage.storeCanonicalCoverFromSource(store, raw, "image/png");
            const meta = Option.getOrThrow(yield* store.getCoverMeta(hash));
            expect(meta.optimizeAttempted).toBe(false);
            expect(fake.encodeCalls).toHaveLength(0);
          }).pipe(Effect.provide(makeFileServicesLayer(dbPath, tempDir)));

          yield* Effect.gen(function* () {
            const store = yield* LibraryStore.LibraryStore;
            const optimizer = yield* CoverOptimizer.CoverOptimizer;
            const pending = yield* store.listPendingCoverOptimizations(
              CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
              10,
              yield* Clock.currentTimeMillis,
              CoverOptimizer.CANONICAL_COVER_OPTIMIZE_MAX_ATTEMPTS,
            );
            expect(pending.map((candidate) => candidate.hash)).toContain(hash);
            const result = yield* optimizer.processPending(10);
            expect(result.optimized).toBe(1);
            expect(fake.encodeCalls).toHaveLength(1);
            const meta = Option.getOrThrow(yield* store.getCoverMeta(hash));
            expect(meta.mimeType).toBe("image/webp");
            expect(meta.optimizeAttempted).toBe(true);
            expect(meta.version).toBe(1);
          }).pipe(Effect.provide(makeFileServicesLayer(dbPath, tempDir)));
        }),
      );
      expect(NodeFS.existsSync(dbPath)).toBe(true);
    }).pipe(Effect.provide(BunServices.layer)),
  );
});

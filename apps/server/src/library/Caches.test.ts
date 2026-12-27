// @effect-diagnostics nodeBuiltinImport:off -- tests cover cache invalidation and bounded memory caps with real byte buffers.
import { MemoryId, MusicMemory, Track, TrackId, UserId } from "@grace/contracts";
import { spyOn } from "bun:test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "../testing/effectTest.ts";
import { makeTestServicesLayer } from "../testing/app.testkit.ts";
import * as CoverVariants from "./CoverVariants.ts";
import * as LibraryStore from "./LibraryStore.ts";

const makeWebp = (size: number, fill: number): Uint8Array => {
  const bytes = new Uint8Array(size).fill(fill);
  bytes.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 0);
  return bytes;
};

const withFailingCoverTranscode = <A, E, R>(
  use: (spawnCalls: () => number) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      CoverVariants.clearCoverVariantMemoryCache();
      const bunGlobal = (globalThis as { Bun?: { Image?: unknown } }).Bun;
      const originalImage = bunGlobal?.Image;
      let spawnCalls = 0;
      class FailingBunImage {
        resize() {
          return this;
        }
        webp() {
          return this;
        }
        jpeg() {
          return this;
        }
        async bytes(): Promise<Uint8Array> {
          throw new Error("decode failed");
        }
      }
      if (bunGlobal !== undefined) {
        bunGlobal.Image = FailingBunImage;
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
        spawnCalls: () => spawnCalls,
        restore: () => {
          spawnSpy.mockRestore();
          if (bunGlobal !== undefined) {
            bunGlobal.Image = originalImage;
          }
          CoverVariants.clearCoverVariantMemoryCache();
        },
      };
    }),
    (state) => use(state.spawnCalls),
    (state) => Effect.sync(() => state.restore()),
  );

const memory = (
  userId: string,
  id: string,
  title: string,
  artist: string,
  heardAtMs: number,
  source: "listen" | "playback" = "listen",
) =>
  MusicMemory.make({
    id: MemoryId.make(id),
    userId: UserId.make(userId),
    recognizedTitle: title,
    recognizedArtist: artist,
    heardAtMs,
    source,
  });

const makeTrack = (id: string, coverHash: string) =>
  Track.make({
    id: TrackId.make(id),
    title: "Cache Track",
    artist: "Cache Artist",
    album: "Cache Album",
    durationMs: 180_000,
    sizeBytes: 1_000,
    codec: "flac",
    hasLyrics: false,
    coverHash,
    updatedAtMs: 1,
  });

describe("LibraryStore and cover caches", () => {
  it.effect(
    "findRecentListenMemory uses the indexed window with exact listen and case-insensitive semantics",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const userId = UserId.make("usr_lookup_test");
        const otherUserId = UserId.make("usr_lookup_other");
        const t0 = 1_700_000_000_000;
        yield* store.recordMemory(
          memory(userId, "mem_c", "Grace Note", "Erid Ensemble", t0 - 10_000),
        );
        yield* store.recordMemory(memory(userId, "mem_a", "Grace Note", "Erid Ensemble", t0));
        yield* store.recordMemory(
          memory(userId, "mem_b", "Grace Note", "Erid Ensemble", t0 + 1_000),
        );
        yield* store.recordMemory(
          memory(userId, "mem_play", "Playback Only", "Artist", t0, "playback"),
        );
        yield* store.recordMemory(
          memory(userId, "mem_unicode", "Café Éclair", "Érid Ensemble", t0),
        );
        yield* store.recordMemory(
          memory(otherUserId, "mem_other", "Grace Note", "Erid Ensemble", t0 + 1_500),
        );

        const mostRecent = yield* store.findRecentListenMemory(
          userId,
          "grace note",
          "erid ensemble",
          t0 - 500,
          t0 + 2_000,
        );
        expect(Option.getOrThrow(mostRecent).id).toBe(MemoryId.make("mem_b"));

        const exactLower = yield* store.findRecentListenMemory(
          userId,
          "grace note",
          "erid ensemble",
          t0 + 1_000,
          t0 + 1_000,
        );
        expect(Option.getOrThrow(exactLower).id).toBe(MemoryId.make("mem_b"));
        expect(
          Option.isNone(
            yield* store.findRecentListenMemory(
              userId,
              "grace note",
              "erid ensemble",
              t0 + 1_001,
              t0 + 2_000,
            ),
          ),
        ).toBe(true);
        const earlier = yield* store.findRecentListenMemory(
          userId,
          "grace note",
          "erid ensemble",
          t0 - 10_000,
          t0 - 1,
        );
        expect(Option.getOrThrow(earlier).id).toBe(MemoryId.make("mem_c"));

        const unicodeLower = yield* store.findRecentListenMemory(
          userId,
          "café éclair",
          "érid ensemble",
          t0 - 1,
          t0 + 1,
        );
        expect(Option.getOrThrow(unicodeLower).id).toBe(MemoryId.make("mem_unicode"));
        const unicodeUpper = yield* store.findRecentListenMemory(
          userId,
          "CAFÉ ÉCLAIR",
          "ÉRID ENSEMBLE",
          t0 - 1,
          t0 + 1,
        );
        expect(Option.getOrThrow(unicodeUpper).id).toBe(MemoryId.make("mem_unicode"));

        expect(
          Option.isNone(
            yield* store.findRecentListenMemory(userId, "playback only", "artist", t0 - 1, t0 + 1),
          ),
        ).toBe(true);
        expect(
          Option.isNone(
            yield* store.findRecentListenMemory(
              otherUserId,
              "grace note",
              "erid ensemble",
              t0,
              t0 + 1_000,
            ),
          ),
        ).toBe(true);
        const other = yield* store.findRecentListenMemory(
          otherUserId,
          "grace note",
          "erid ensemble",
          t0 + 1_500,
          t0 + 1_500,
        );
        expect(Option.getOrThrow(other).id).toBe(MemoryId.make("mem_other"));
        const defaultUntil = yield* store.findRecentListenMemory(
          userId,
          "grace note",
          "erid ensemble",
          t0 + 1_000,
        );
        expect(Option.getOrThrow(defaultUntil).id).toBe(MemoryId.make("mem_b"));
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "invalidates cover meta, canonical bytes, and variant caches on replace, orphan cleanup, and concurrent reads",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const dbPath = ":memory:";
        const hashA = "cachetesta000000000000001";
        const orphanHash = "cachetestorphan000000001";
        const oldBytes = makeWebp(256, 0x11);
        const newBytes = makeWebp(512, 0x22);
        yield* store.upsertTrack({
          track: makeTrack("trk_cache_test", hashA),
          filePath: "cache.flac",
          mtimeMs: 1,
        });
        yield* store.upsertCover({
          hash: hashA,
          mimeType: "image/webp",
          data: oldBytes,
          sizeBytes: oldBytes.byteLength,
        });
        yield* store.upsertCover({
          hash: orphanHash,
          mimeType: "image/webp",
          data: oldBytes,
          sizeBytes: oldBytes.byteLength,
        });

        const meta1 = Option.getOrThrow(yield* store.getCoverMeta(hashA));
        expect(meta1.sizeBytes).toBe(oldBytes.byteLength);
        const cover1 = Option.getOrThrow(yield* store.getCover(hashA));
        expect(cover1.data).toEqual(oldBytes);
        const warmStats = yield* store.getCoverCacheStats();
        expect(warmStats.metaEntries).toBeGreaterThanOrEqual(1);
        expect(warmStats.bytesEntries).toBeGreaterThanOrEqual(1);
        expect(warmStats.bytesTotal).toBeGreaterThanOrEqual(oldBytes.byteLength);
        const variant1 = Option.getOrThrow(
          yield* CoverVariants.getOrCreateVariant({
            dbPath,
            hash: hashA,
            width: 1024,
            format: "webp",
            loadOriginal: store.getCover(hashA),
          }),
        );
        expect(variant1.bytes).toEqual(oldBytes);

        yield* store.replaceCover({
          hash: hashA,
          mimeType: "image/webp",
          data: newBytes,
          sizeBytes: newBytes.byteLength,
        });
        const meta2 = Option.getOrThrow(yield* store.getCoverMeta(hashA));
        expect(meta2.sizeBytes).toBe(newBytes.byteLength);
        const cover2 = Option.getOrThrow(yield* store.getCover(hashA));
        expect(cover2.data).toEqual(newBytes);
        const variant2 = Option.getOrThrow(
          yield* CoverVariants.getOrCreateVariant({
            dbPath,
            hash: hashA,
            width: 1024,
            format: "webp",
            loadOriginal: store.getCover(hashA),
          }),
        );
        expect(variant2.bytes).toEqual(newBytes);

        expect(Option.isSome(yield* store.getCoverMeta(orphanHash))).toBe(true);
        expect(Option.isSome(yield* store.getCover(orphanHash))).toBe(true);
        const removed = yield* store.deleteOrphanedCovers();
        expect(removed).toBeGreaterThanOrEqual(1);
        expect(Option.isNone(yield* store.getCoverMeta(orphanHash))).toBe(true);
        expect(Option.isNone(yield* store.getCover(orphanHash))).toBe(true);
        expect(Option.isSome(yield* store.getCoverMeta(hashA))).toBe(true);
        expect(Option.isSome(yield* store.getCover(hashA))).toBe(true);

        const concurrentHash = "cachetestconcurrent0001";
        const baseBytes = makeWebp(1024, 0x33);
        yield* store.upsertCover({
          hash: concurrentHash,
          mimeType: "image/webp",
          data: baseBytes,
          sizeBytes: baseBytes.byteLength,
        });
        const concurrentVariant = () =>
          CoverVariants.getOrCreateVariant({
            dbPath,
            hash: concurrentHash,
            width: 1024,
            format: "webp",
            loadOriginal: store.getCover(concurrentHash),
          });
        yield* Effect.all([concurrentVariant(), concurrentVariant()], { concurrency: 2 });
        const nextBytes = makeWebp(1536, 0x44);
        const [reads] = yield* Effect.all(
          [
            Effect.forEach(Array.from({ length: 16 }), concurrentVariant, { concurrency: 16 }),
            store.replaceCover({
              hash: concurrentHash,
              mimeType: "image/webp",
              data: nextBytes,
              sizeBytes: nextBytes.byteLength,
            }),
          ],
          { concurrency: 2 },
        );
        for (const read of reads) {
          const result = Option.getOrThrow(read);
          expect(
            result.bytes.byteLength === baseBytes.byteLength ||
              result.bytes.byteLength === nextBytes.byteLength,
          ).toBe(true);
        }
        const afterReplace = Option.getOrThrow(yield* concurrentVariant());
        expect(afterReplace.bytes).toEqual(nextBytes);
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "caches failed-transcode fallback, retries after TTL expiry, and clears on replaceCover",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const hash = "fallbackmemorycache000001";
        const original = makeWebp(256, 0x11);
        const replacement = makeWebp(384, 0x22);
        yield* store.upsertCover({
          hash,
          mimeType: "image/webp",
          data: original,
          sizeBytes: original.byteLength,
        });
        yield* TestClock.setTime(1_000_000);
        let loads = 0;
        const call = () =>
          CoverVariants.getOrCreateVariant({
            dbPath: ":memory:",
            hash,
            width: 128,
            format: "webp",
            loadOriginal: Effect.gen(function* () {
              loads += 1;
              return yield* store.getCover(hash);
            }),
          });
        yield* withFailingCoverTranscode((spawnCalls) =>
          Effect.gen(function* () {
            const first = Option.getOrThrow(yield* call());
            expect(first.isFallback).toBe(true);
            expect(first.bytes).toEqual(original);
            expect(first.contentType).toBe("image/webp");
            expect(loads).toBe(1);
            expect(spawnCalls()).toBe(1);
            const statsAfterFirst = CoverVariants.getCoverVariantMemoryCacheStats();
            expect(statsAfterFirst.entries).toBe(1);
            expect(statsAfterFirst.totalBytes).toBe(original.byteLength);

            const cached = Option.getOrThrow(yield* call());
            expect(cached.isFallback).toBe(true);
            expect(cached.bytes).toEqual(original);
            expect(loads).toBe(1);
            expect(spawnCalls()).toBe(1);

            yield* TestClock.adjust("59 seconds");
            yield* call();
            expect(loads).toBe(1);
            expect(spawnCalls()).toBe(1);

            yield* TestClock.adjust("1 second");
            const expired = Option.getOrThrow(yield* call());
            expect(expired.isFallback).toBe(true);
            expect(loads).toBe(2);
            expect(spawnCalls()).toBe(2);

            yield* store.replaceCover({
              hash,
              mimeType: "image/webp",
              data: replacement,
              sizeBytes: replacement.byteLength,
            });
            expect(CoverVariants.getCoverVariantMemoryCacheStats().totalBytes).toBe(0);
            const afterReplace = Option.getOrThrow(yield* call());
            expect(afterReplace.isFallback).toBe(true);
            expect(afterReplace.bytes).toEqual(replacement);
            expect(loads).toBe(3);
            expect(spawnCalls()).toBe(3);
          }),
        );
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "keeps failed-transcode fallback entries within the cover variant memory byte cap",
    () =>
      Effect.gen(function* () {
        const big = makeWebp(1024 * 1024, 0x77);
        const maxBytes = CoverVariants.COVER_VARIANT_MEMORY_CACHE_MAX_BYTES;
        yield* withFailingCoverTranscode((spawnCalls) =>
          Effect.gen(function* () {
            for (let i = 0; i < 70; i += 1) {
              const result = yield* CoverVariants.getOrCreateVariant({
                dbPath: ":memory:",
                hash: `fallbackcap${String(i).padStart(6, "0")}`,
                width: 128,
                format: "webp",
                loadOriginal: Effect.succeedSome({ data: big, mimeType: "image/webp" }),
              });
              expect(Option.getOrThrow(result).isFallback).toBe(true);
            }
            const stats = CoverVariants.getCoverVariantMemoryCacheStats();
            expect(stats.maxBytes).toBe(maxBytes);
            expect(stats.totalBytes).toBeLessThanOrEqual(maxBytes);
            expect(stats.entries).toBeLessThan(70);
            expect(stats.entries).toBeLessThanOrEqual(Math.floor(maxBytes / big.byteLength));
            expect(spawnCalls()).toBe(70);

            let reloads = 0;
            const reloaded = yield* CoverVariants.getOrCreateVariant({
              dbPath: ":memory:",
              hash: "fallbackcap000000",
              width: 128,
              format: "webp",
              loadOriginal: Effect.sync(() => {
                reloads += 1;
                return Option.some({ data: big, mimeType: "image/webp" });
              }),
            });
            expect(Option.getOrThrow(reloaded).isFallback).toBe(true);
            expect(reloads).toBe(1);
            expect(spawnCalls()).toBe(71);
          }),
        );
      }),
  );

  it.effect(
    "keeps the cover variant memory LRU strictly under its byte cap across 5k unique covers",
    () =>
      Effect.gen(function* () {
        CoverVariants.clearCoverVariantMemoryCache();
        const maxBytes = CoverVariants.COVER_VARIANT_MEMORY_CACHE_MAX_BYTES;
        const entrySize = 16 * 1024;
        let firstLoads = 0;
        for (let i = 0; i < 5_000; i += 1) {
          const hash = `capvariant${String(i).padStart(6, "0")}`;
          const bytes = makeWebp(entrySize, i % 251);
          const result = yield* CoverVariants.getOrCreateVariant({
            dbPath: ":memory:",
            hash,
            width: 1024,
            format: "webp",
            loadOriginal: Effect.succeedSome({ data: bytes, mimeType: "image/webp" }),
          });
          expect(Option.isSome(result)).toBe(true);
        }
        const stats = CoverVariants.getCoverVariantMemoryCacheStats();
        expect(stats.maxBytes).toBe(maxBytes);
        expect(stats.totalBytes).toBeLessThanOrEqual(maxBytes);
        expect(stats.entries).toBeLessThan(5_000);
        expect(stats.entries).toBeLessThanOrEqual(Math.floor(maxBytes / entrySize));
        yield* CoverVariants.getOrCreateVariant({
          dbPath: ":memory:",
          hash: "capvariant000000",
          width: 1024,
          format: "webp",
          loadOriginal: Effect.sync(() => {
            firstLoads += 1;
            return Option.some({
              data: makeWebp(entrySize, 1),
              mimeType: "image/webp",
            });
          }),
        });
        expect(firstLoads).toBe(1);
        CoverVariants.clearCoverVariantMemoryCache();
      }),
  );

  it.effect(
    "keeps canonical cover meta and bytes caches strictly under caps across 5k unique covers",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const entrySize = 8 * 1024;
        const rows = [];
        for (let i = 0; i < 5_000; i += 1) {
          const bytes = makeWebp(entrySize, i % 251);
          rows.push({
            hash: `capcover${String(i).padStart(6, "0")}`,
            mime_type: "image/webp",
            data: bytes,
            size_bytes: bytes.byteLength,
          });
        }
        for (let i = 0; i < rows.length; i += 250) {
          const [first, ...rest] = rows.slice(i, i + 250);
          if (first !== undefined) {
            yield* sql`INSERT INTO covers ${sql.insert([first, ...rest])}`;
          }
        }
        for (const row of rows) {
          const meta = yield* store.getCoverMeta(row.hash);
          expect(Option.isSome(meta)).toBe(true);
          const cover = yield* store.getCover(row.hash);
          expect(Option.isSome(cover)).toBe(true);
        }
        const stats = yield* store.getCoverCacheStats();
        expect(stats.bytesTotal).toBeLessThanOrEqual(stats.maxBytes);
        expect(stats.bytesEntries).toBeLessThan(5_000);
        expect(stats.bytesEntries).toBeLessThanOrEqual(Math.floor(stats.maxBytes / entrySize));
        expect(stats.metaEntries).toBeLessThanOrEqual(4096);
        expect(stats.metaEntries).toBeGreaterThan(0);
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it.effect(
    "optimizes canonical covers once when unshrinkable, skips attempted covers, and retries transient encoder failures",
    () =>
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        const sql = yield* SqlClient.SqlClient;
        const bunGlobal = (globalThis as { Bun?: { Image?: unknown } }).Bun;
        const originalImage = bunGlobal?.Image;
        const origWriteFile = NodeFSP.writeFile;
        const source = new Uint8Array(CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES + 1024).fill(
          0xaa,
        );
        const largerWebp = makeWebp(source.byteLength + 4096, 0xbb);
        const smallerWebp = makeWebp(source.byteLength - 4096, 0xcc);
        const qualities: Array<number | undefined> = [];
        let mode: "larger" | "smaller" | "fail" = "larger";
        let canonicalTmpWrites = 0;

        class FakeBunImage {
          resize() {
            return this;
          }
          webp(opts?: { readonly quality?: number }) {
            qualities.push(opts?.quality);
            return this;
          }
          jpeg() {
            return this;
          }
          async bytes() {
            if (mode === "fail") throw new Error("transient encoder failure");
            return mode === "larger" ? largerWebp : smallerWebp;
          }
        }

        const writeSpy = spyOn(NodeFSP, "writeFile").mockImplementation(async (path, ...rest) => {
          if (typeof path === "string" && path.includes("grace-canonical-")) {
            canonicalTmpWrites += 1;
          }
          return origWriteFile(path, ...rest);
        });

        try {
          if (bunGlobal !== undefined) {
            bunGlobal.Image = FakeBunImage;
          }

          // (a) Non-shrinkable cover encodes once at q=82 with zero /tmp writes.
          mode = "larger";
          qualities.length = 0;
          canonicalTmpWrites = 0;
          const unshrinkable = yield* Effect.promise(() =>
            CoverVariants.optimizeCanonicalCover(source, "image/jpeg"),
          );
          expect(unshrinkable.optimized).toBe(false);
          expect(unshrinkable.attempted).toBe(true);
          expect(unshrinkable.mimeType).toBe("image/jpeg");
          expect(unshrinkable.data).toBe(source);
          if (bunGlobal !== undefined) {
            expect(qualities).toEqual([82]);
            expect(canonicalTmpWrites).toBe(0);
          }

          // (b) Subsequent listOptimizableCoverHashes skips already-attempted covers.
          const legacyHash = "optlegacy0000000000000001";
          const preAttemptedHash = "optpreattempted000000001";
          const transientHash = "opttransient000000000001";
          yield* store.upsertCover({
            hash: legacyHash,
            mimeType: "image/jpeg",
            data: source,
            sizeBytes: source.byteLength,
          });
          yield* store.upsertCover({
            hash: preAttemptedHash,
            mimeType: "image/jpeg",
            data: source,
            sizeBytes: source.byteLength,
            optimizeAttempted: true,
          });
          yield* store.upsertCover({
            hash: transientHash,
            mimeType: "image/jpeg",
            data: source,
            sizeBytes: source.byteLength,
          });
          const pendingBefore = yield* store.listOptimizableCoverHashes(
            CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
            100,
          );
          expect(pendingBefore).toContain(legacyHash);
          expect(pendingBefore).toContain(transientHash);
          expect(pendingBefore).not.toContain(preAttemptedHash);

          qualities.length = 0;
          const legacyCover = Option.getOrThrow(yield* store.getCover(legacyHash));
          const legacyResult = yield* Effect.promise(() =>
            CoverVariants.optimizeCanonicalCover(legacyCover.data, legacyCover.mimeType),
          );
          expect(legacyResult.optimized).toBe(false);
          expect(legacyResult.attempted).toBe(true);
          yield* store.markCoverOptimizeAttempted(legacyHash);
          const flagged = yield* sql<{ readonly optimize_attempted: number }>`
            SELECT optimize_attempted FROM covers WHERE hash = ${legacyHash}
          `;
          expect(flagged[0]?.optimize_attempted).toBe(1);

          const pendingAfter = yield* store.listOptimizableCoverHashes(
            CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
            100,
          );
          expect(pendingAfter).not.toContain(legacyHash);
          expect(pendingAfter).not.toContain(preAttemptedHash);
          expect(pendingAfter).toContain(transientHash);

          // (c) Shrinkable cover still optimizes identically to WebP.
          mode = "smaller";
          qualities.length = 0;
          const shrinkable = yield* Effect.promise(() =>
            CoverVariants.optimizeCanonicalCover(source, "image/jpeg"),
          );
          if (bunGlobal !== undefined) {
            expect(shrinkable.optimized).toBe(true);
            expect(shrinkable.attempted).toBe(true);
            expect(shrinkable.mimeType).toBe("image/webp");
            expect(shrinkable.data).toEqual(smallerWebp);
            expect(qualities).toEqual([82]);
          }

          // (d) Transient encoder failure does not permanently suppress future attempts.
          mode = "fail";
          qualities.length = 0;
          const failed = yield* Effect.promise(() =>
            CoverVariants.optimizeCanonicalCover(new Uint8Array(source), "image/jpeg"),
          );
          expect(failed.optimized).toBe(false);
          expect(failed.attempted).toBe(false);
          if (bunGlobal !== undefined) {
            expect(qualities).toEqual([82]);
          }
          if (failed.attempted) {
            yield* store.markCoverOptimizeAttempted(transientHash);
          }
          const pendingAfterFailure = yield* store.listOptimizableCoverHashes(
            CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
            100,
          );
          expect(pendingAfterFailure).toContain(transientHash);
        } finally {
          writeSpy.mockRestore();
          if (bunGlobal !== undefined) {
            bunGlobal.Image = originalImage;
          }
        }
      }).pipe(Effect.provide(makeTestServicesLayer())),
  );

  it("createPermitPool preserves FIFO ordering, concurrency bounds, and release on rejection", async () => {
    const withPermit = CoverVariants.createPermitPool(2);
    let active = 0;
    let maxActive = 0;
    const started: Array<number> = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const tasks: Array<Promise<number>> = [];
    for (let i = 0; i < 160; i += 1) {
      const id = i;
      tasks.push(
        withPermit(async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          started.push(id);
          try {
            if (id === 0 || id === 1) await gate;
            if (id === 2) throw new Error("boom");
            return id;
          } finally {
            active -= 1;
          }
        }).catch((err: unknown) => {
          if (id === 2 && err instanceof Error && err.message === "boom") return -2;
          throw err;
        }),
      );
    }
    releaseFirst();
    const results = await Promise.all(tasks);
    expect(maxActive).toBe(2);
    expect(active).toBe(0);
    expect(started).toEqual(Array.from({ length: 160 }, (_, i) => i));
    expect(results[2]).toBe(-2);
    expect(results[159]).toBe(159);
  });

  it("evicts disk cache variants in ascending mtime order across monotonic, out-of-order, equal-mtime, and empty transitions", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-lru-test-"));
    const unlinked: Array<string> = [];
    const origUnlink = NodeFSP.unlink;
    const unlinkSpy = spyOn(NodeFSP, "unlink").mockImplementation(async (filePath) => {
      if (typeof filePath === "string" && filePath.startsWith(tmpDir)) {
        unlinked.push(NodePath.basename(filePath));
        return;
      }
      return origUnlink(filePath);
    });

    try {
      const p = (name: string) => NodePath.join(tmpDir, name);
      const t0 = 1_700_000_000_000;

      // Initialize empty directory cache.
      await CoverVariants.evictDirectoryLru(tmpDir, 400, t0);

      // Monotonic writes including equal mtimeMs.
      await CoverVariants.recordCacheWrite(tmpDir, p("a"), 100, t0 + 10, 400, t0 + 10);
      await CoverVariants.recordCacheWrite(tmpDir, p("b"), 100, t0 + 10, 400, t0 + 10);
      await CoverVariants.recordCacheWrite(tmpDir, p("c"), 100, t0 + 20, 400, t0 + 20);
      await CoverVariants.recordCacheWrite(tmpDir, p("d"), 100, t0 + 30, 400, t0 + 30);
      expect(unlinked).toEqual([]);

      // Touch oldest entry monotonically so it moves to the tail.
      CoverVariants.recordCacheTouch(tmpDir, p("a"), t0 + 40);

      // Write triggering single eviction: "b" (t0 + 10) must be evicted first.
      await CoverVariants.recordCacheWrite(tmpDir, p("e"), 100, t0 + 50, 400, t0 + 50);
      expect(unlinked).toEqual(["b"]);

      // Out-of-order write and out-of-order touch invalidate sortedness.
      await CoverVariants.recordCacheWrite(tmpDir, p("old_write"), 100, t0 + 5, 600, t0 + 50);
      CoverVariants.recordCacheTouch(tmpDir, p("d"), t0 + 12);
      // Remaining: old_write(5), d(12), c(20), a(40), e(50) => 500 bytes.
      // Trigger eviction to 300 bytes: must evict old_write then d.
      await CoverVariants.evictDirectoryLru(tmpDir, 300, t0 + 50);
      expect(unlinked).toEqual(["b", "old_write", "d"]);

      // Overwrite existing entry with older mtimeMs, then evict down to 200 bytes.
      await CoverVariants.recordCacheWrite(tmpDir, p("e"), 100, t0 + 15, 300, t0 + 50);
      // Remaining: e(15), c(20), a(40) => 300 bytes.
      await CoverVariants.evictDirectoryLru(tmpDir, 200, t0 + 50);
      expect(unlinked).toEqual(["b", "old_write", "d", "e"]);

      // Evict everything to empty (maxBytes = 0), then insert a much smaller mtimeMs.
      await CoverVariants.evictDirectoryLru(tmpDir, 0, t0 + 50);
      expect(unlinked).toEqual(["b", "old_write", "d", "e", "c", "a"]);

      await CoverVariants.recordCacheWrite(tmpDir, p("fresh1"), 100, 100, 200, 100);
      await CoverVariants.recordCacheWrite(tmpDir, p("fresh2"), 100, 200, 200, 200);
      await CoverVariants.recordCacheWrite(tmpDir, p("fresh3"), 100, 300, 200, 300);
      expect(unlinked).toEqual(["b", "old_write", "d", "e", "c", "a", "fresh1"]);
    } finally {
      unlinkSpy.mockRestore();
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

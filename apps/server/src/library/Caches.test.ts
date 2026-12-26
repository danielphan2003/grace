// @effect-diagnostics nodeBuiltinImport:off -- tests cover cache invalidation and bounded memory caps with real byte buffers.
import { MemoryId, MusicMemory, Track, TrackId, UserId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "../testing/effectTest.ts";
import { makeTestServicesLayer } from "../testing/app.testkit.ts";
import * as CoverVariants from "./CoverVariants.ts";
import * as LibraryStore from "./LibraryStore.ts";

const makeWebp = (size: number, fill: number): Uint8Array => {
  const bytes = new Uint8Array(size).fill(fill);
  bytes.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], 0);
  return bytes;
};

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
});

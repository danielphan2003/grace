// @effect-diagnostics nodeBuiltinImport:off -- tests disk-backed cover files and SQLite compaction size.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as BunServices from "@effect/platform-bun/BunServices";
import { LyricsDocument, Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import { bunSqliteDriver, makeTestConfigLayer, makeTestHttpLayer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as LibraryStore from "./LibraryStore.ts";
import * as LyricsCodec from "./LyricsCodec.ts";

const makeSampleLyrics = (trackId: TrackId, lineCount = 80): LyricsDocument => {
  const lines = [];
  for (let i = 0; i < lineCount; i += 1) {
    const startMs = i * 3_500;
    const voice: "lead" | "duet" | "background" =
      i % 7 === 0 ? "background" : i % 5 === 0 ? "duet" : "lead";
    lines.push({
      startMs,
      endMs: startMs + 3_100,
      text: `Midnight neon skyline fading line ${i}`,
      voice,
      ...(i % 3 === 0 ? { romanization: `mayonaka neon line ${i}` } : {}),
      ...(i % 4 === 0 ? { translation: `Translated midnight skyline ${i}` } : {}),
      words: [
        {
          startMs,
          endMs: startMs + 600,
          text: "Midnight",
          spaceBefore: false,
          ...(i % 3 === 0 ? { romanization: "mayonaka" } : {}),
          ...(i % 6 === 0
            ? {
                parts: [
                  { startMs, endMs: startMs + 300, text: "Mid" },
                  { startMs: startMs + 300, endMs: startMs + 600, text: "night" },
                ],
              }
            : {}),
        },
        { startMs: startMs + 620, endMs: startMs + 1_200, text: "neon", spaceBefore: true },
        { startMs: startMs + 1_250, endMs: startMs + 2_000, text: "skyline", spaceBefore: true },
        { startMs: startMs + 2_050, endMs: startMs + 2_700, text: "fading" },
        { startMs: startMs + 2_720, endMs: startMs + 3_100, text: `line ${i}`, spaceBefore: true },
      ],
    });
  }
  return LyricsDocument.make({
    trackId,
    format: "ttml",
    language: "en",
    lines,
  });
};

describe("Storage compaction (LyricsCodec, external covers, AVIF passthrough)", () => {
  it("round-trips full karaoke LyricsDocument losslessly with >5x compression", () => {
    const trackId = TrackId.make("trk_lyrics_codec_test");
    const doc = makeSampleLyrics(trackId, 80);
    const jsonBytes = Buffer.byteLength(JSON.stringify(doc), "utf8");
    const blob = LyricsCodec.encodeCompactLyricsBlob(doc);
    const decoded = LyricsCodec.decodeCompactLyricsBlob(trackId, blob);

    expect(decoded).toEqual(doc);
    expect(blob.byteLength * 5).toBeLessThan(jsonBytes);
  });

  it("round-trips timingSource and decodes legacy 4-tuple blobs without it", () => {
    const trackId = TrackId.make("trk_lyrics_timing_source");
    const base = makeSampleLyrics(trackId, 3);
    const alignedDoc = LyricsDocument.make({ ...base, timingSource: "aligned" });
    const providerDoc = LyricsDocument.make({ ...base, timingSource: "provider" });

    expect(
      LyricsCodec.decodeCompactLyricsBlob(trackId, LyricsCodec.encodeCompactLyricsBlob(alignedDoc)),
    ).toEqual(alignedDoc);
    expect(
      LyricsCodec.decodeCompactLyricsBlob(
        trackId,
        LyricsCodec.encodeCompactLyricsBlob(providerDoc),
      ),
    ).toEqual(providerDoc);

    // Legacy 4-tuple blob with no timingSource slot.
    const legacyPayload = [1, "lrc", "en", [[0, 2000, "Legacy line", 0, []]]];
    const legacyBlob = new Uint8Array(
      NodeZlib.deflateRawSync(Buffer.from(JSON.stringify(legacyPayload), "utf8")),
    );
    const decodedLegacy = LyricsCodec.decodeCompactLyricsBlob(trackId, legacyBlob);
    expect(decodedLegacy.timingSource).toBeUndefined();
    expect(decodedLegacy.lines[0]?.text).toBe("Legacy line");
  });

  it.effect(
    "externalizes covers to disk, cleans orphan cover files, and compacts legacy SQLite rows",
    () =>
      Effect.acquireUseRelease(
        Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-compact-"))),
        (tmpDir) => {
          const dbPath = NodePath.join(tmpDir, "grace.sqlite");
          const coversDir = NodePath.join(tmpDir, "covers");
          const configLayer = makeTestConfigLayer({ dbPath, musicDir: tmpDir });
          const storeLayer = LibraryStore.layer.pipe(
            Layer.provideMerge(
              Sqlite.makeLayer(bunSqliteDriver, {
                filename: dbPath,
                backgroundMaintenance: false,
              }),
            ),
            Layer.provideMerge(Reactivity.layer),
            Layer.provideMerge(configLayer),
            Layer.provideMerge(BunServices.layer),
          );

          return Effect.gen(function* () {
            const store = yield* LibraryStore.LibraryStore;
            const sql = yield* SqlClient.SqlClient;

            const trackId = TrackId.make("trk_compact_1");
            const activeHash = "a1b2c3d4e5f6a1b2c3d4e5f6";
            const orphanHash = "ffffffffffffffffffffffff";
            const activeBytes = new Uint8Array(64 * 1024).fill(0x5a);
            const orphanBytes = new Uint8Array(32 * 1024).fill(0x3c);

            yield* store.upsertCover({
              hash: activeHash,
              mimeType: "image/avif",
              data: activeBytes,
              sizeBytes: activeBytes.byteLength,
            });
            yield* store.upsertCover({
              hash: orphanHash,
              mimeType: "image/webp",
              data: orphanBytes,
              sizeBytes: orphanBytes.byteLength,
            });

            // New covers on disk-backed stores live under <dataDir>/covers/ with empty SQLite BLOB.
            expect(NodeFS.existsSync(NodePath.join(coversDir, `${activeHash}.avif`))).toBe(true);
            expect(NodeFS.existsSync(NodePath.join(coversDir, `${orphanHash}.webp`))).toBe(true);
            const dbBlobRow = yield* sql<{ readonly len: number }>`
              SELECT length(data) AS len FROM covers WHERE hash = ${activeHash}
            `;
            expect(dbBlobRow[0]?.len).toBe(0);

            const loadedCover = yield* store.getCover(activeHash);
            expect(Option.isSome(loadedCover)).toBe(true);
            if (Option.isSome(loadedCover)) {
              expect(loadedCover.value.data.byteLength).toBe(activeBytes.byteLength);
              expect(loadedCover.value.mimeType).toBe("image/avif");
            }
            const meta = yield* store.getCoverMeta(activeHash);
            expect(Option.isSome(meta)).toBe(true);
            if (Option.isSome(meta)) {
              expect(meta.value.sizeBytes).toBe(activeBytes.byteLength);
            }

            // Link activeHash to a track, then purge orphans and verify orphan file is removed.
            yield* store.upsertTrack({
              track: Track.make({
                id: trackId,
                title: "Compact Track",
                artist: "Artist",
                album: "Album",
                durationMs: 200_000,
                sizeBytes: 1_000_000,
                codec: "flac",
                hasLyrics: true,
                lyricsFormat: "ttml",
                coverHash: activeHash,
                updatedAtMs: 1_796_880_000_000,
              }),
              filePath: "compact.flac",
              mtimeMs: 1_796_880_000_000,
            });
            const removedOrphans = yield* store.deleteOrphanedCovers();
            expect(removedOrphans).toBe(1);
            expect(NodeFS.existsSync(NodePath.join(coversDir, `${orphanHash}.webp`))).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(coversDir, `${activeHash}.avif`))).toBe(true);

            // Seed a legacy SQLite BLOB cover and legacy document_json lyrics row, then compact.
            const legacyHash = "11223344556677889900aabb";
            const legacyCoverBytes = new Uint8Array(128 * 1024).fill(0x7e);
            const sampleLyrics = makeSampleLyrics(trackId, 60);
            const sampleLyricsJson = JSON.stringify(sampleLyrics);
            yield* sql`
              INSERT INTO covers (hash, mime_type, data, size_bytes)
              VALUES (${legacyHash}, 'image/jpeg', ${legacyCoverBytes}, ${legacyCoverBytes.byteLength})
            `;
            yield* sql`
              INSERT INTO lyrics_cache (track_id, format, language, document_json, document_zblob, source_mtime_ms)
              VALUES (${trackId}, 'ttml', 'en', ${sampleLyricsJson}, NULL, 1234)
            `;

            const summary = yield* store.compactStorage();
            expect(summary.compressedLyrics).toBe(1);
            expect(summary.externalizedCovers).toBe(1);

            expect(NodeFS.existsSync(NodePath.join(coversDir, `${legacyHash}.jpg`))).toBe(true);
            const legacyDbRow = yield* sql<{ readonly len: number }>`
              SELECT length(data) AS len FROM covers WHERE hash = ${legacyHash}
            `;
            expect(legacyDbRow[0]?.len).toBe(0);

            const legacyCoverRead = yield* store.getCover(legacyHash);
            expect(Option.isSome(legacyCoverRead)).toBe(true);
            if (Option.isSome(legacyCoverRead)) {
              expect(legacyCoverRead.value.data.byteLength).toBe(legacyCoverBytes.byteLength);
            }

            const lyricsRow = yield* sql<{
              readonly json_len: number;
              readonly zblob_len: number;
            }>`
              SELECT length(document_json) AS json_len, length(document_zblob) AS zblob_len
              FROM lyrics_cache
              WHERE track_id = ${trackId}
            `;
            expect(lyricsRow[0]?.json_len).toBe(0);
            expect((lyricsRow[0]?.zblob_len ?? 0) * 5).toBeLessThan(
              Buffer.byteLength(sampleLyricsJson, "utf8"),
            );

            const decodedLyrics = yield* store.getLyrics(trackId);
            expect(Option.isSome(decodedLyrics)).toBe(true);
            if (Option.isSome(decodedLyrics)) {
              expect(decodedLyrics.value).toEqual(sampleLyrics);
            }
          }).pipe(Effect.provide(storeLayer));
        },
        (tmpDir) => Effect.sync(() => NodeFS.rmSync(tmpDir, { recursive: true, force: true })),
      ),
  );

  it.effect("passes through canonical image/avif at w=1024 when client accepts AVIF", () => {
    const hash = "abcdef1234567890abcdef12";
    const fakeAvif = new Uint8Array([
      0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
    ]);
    const seededHttpLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const store = yield* LibraryStore.LibraryStore;
        yield* store.upsertCover({
          hash,
          mimeType: "image/avif",
          data: fakeAvif,
          sizeBytes: fakeAvif.byteLength,
        });
      }),
    ).pipe(Layer.provideMerge(makeTestHttpLayer()));

    return Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(seededHttpLayer)),
      (webHandler) =>
        Effect.gen(function* () {
          const res = yield* Effect.promise(() =>
            webHandler.handler(
              new Request(`http://grace.local/api/covers/${hash}?w=1024`, {
                headers: { Accept: "image/avif, image/webp, image/jpeg" },
              }),
            ),
          );
          expect(res.status).toBe(200);
          expect(res.headers.get("content-type")).toBe("image/avif");
          const body = new Uint8Array(yield* Effect.promise(() => res.arrayBuffer()));
          expect(body).toEqual(fakeAvif);
        }),
      (webHandler) => Effect.promise(() => webHandler.dispose()),
    );
  });
});

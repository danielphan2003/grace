// @effect-diagnostics nodeBuiltinImport:off -- uses node:crypto SHA-256 for deterministic track and cover IDs.
import * as NodeCrypto from "node:crypto";

import {
  type AudioCodec,
  type LyricsFormat,
  ScanSummary,
  SyncCursor,
  Track,
  TrackId,
} from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as DrainableWorker from "../util/DrainableWorker.ts";
import * as FlacParser from "./FlacParser.ts";
import * as LyricsParser from "./LyricsParser.ts";

export class LibraryScanError extends Schema.TaggedError<LibraryScanError>()("LibraryScanError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Library scan failed during ${this.operation}.`;
  }
}

export class LibraryScanner extends Context.Service<
  LibraryScanner,
  {
    readonly scanNow: () => Effect.Effect<ScanSummary, LibraryScanError>;
    readonly enqueueScan: () => Effect.Effect<boolean>;
    readonly drain: Effect.Effect<void>;
  }
>()("@grace/server/scanner/LibraryScanner") {}

const AUDIO_EXTENSIONS = new Map<string, AudioCodec>([
  [".flac", "flac"],
  [".opus", "opus"],
  [".m4a", "aac"],
  [".aac", "aac"],
  [".mp3", "mp3"],
  [".alac", "alac"],
  [".wav", "wav"],
]);

const LYRICS_SIDECARS: ReadonlyArray<{ readonly ext: string; readonly format: LyricsFormat }> = [
  { ext: ".ttml", format: "ttml" },
  { ext: ".elrc", format: "elrc" },
  { ext: ".lrc", format: "lrc" },
  { ext: ".txt", format: "plain" },
];

const FOLDER_COVER_CANDIDATES: ReadonlyArray<{ readonly name: string; readonly mimeType: string }> =
  [
    { name: "cover.jpg", mimeType: "image/jpeg" },
    { name: "cover.jpeg", mimeType: "image/jpeg" },
    { name: "cover.png", mimeType: "image/png" },
    { name: "folder.jpg", mimeType: "image/jpeg" },
    { name: "folder.png", mimeType: "image/png" },
  ];

const sha256Hex = (data: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

const deterministicTrackId = (relPath: string): TrackId =>
  TrackId.make(`trk_${sha256Hex(relPath).slice(0, 16)}`);

const scanError =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new LibraryScanError({ operation, cause })));

const toMillis = (date: Option.Option<Date>): number =>
  Option.isSome(date) ? Math.floor(date.value.getTime()) : 0;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* LibraryStore.LibraryStore;

  const collectAudioFiles = Effect.fn("LibraryScanner.collectAudioFiles")(function* (
    rootDir: string,
  ) {
    const exists = yield* fs.exists(rootDir);
    if (!exists)
      return [] as Array<{
        readonly absPath: string;
        readonly relPath: string;
        readonly codec: AudioCodec;
      }>;

    const found: Array<{
      readonly absPath: string;
      readonly relPath: string;
      readonly codec: AudioCodec;
    }> = [];
    const stack: Array<string> = [rootDir];

    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) break;
      const entries = yield* fs.readDirectory(current);
      for (const entry of entries) {
        if (entry.startsWith(".")) continue;
        const abs = path.join(current, entry);
        const info = yield* fs.stat(abs);
        if (info.type === "Directory") {
          stack.push(abs);
          continue;
        }
        if (info.type !== "File") continue;
        const ext = path.extname(entry).toLowerCase();
        const codec = AUDIO_EXTENSIONS.get(ext);
        if (codec === undefined) continue;
        const relPath = path.relative(rootDir, abs).replaceAll("\\", "/");
        found.push({ absPath: abs, relPath, codec });
      }
    }

    found.sort((left, right) => left.relPath.localeCompare(right.relPath));
    return found;
  });

  const findSidecarLyrics = Effect.fnUntraced(function* (audioAbsPath: string) {
    const ext = path.extname(audioAbsPath);
    const stem = audioAbsPath.slice(0, audioAbsPath.length - ext.length);
    for (const candidate of LYRICS_SIDECARS) {
      const sidecarPath = `${stem}${candidate.ext}`;
      if (yield* fs.exists(sidecarPath)) {
        const info = yield* fs.stat(sidecarPath);
        const content = yield* fs.readFileString(sidecarPath);
        return Option.some({
          format: candidate.format,
          content,
          mtimeMs: toMillis(info.mtime),
        });
      }
    }
    return Option.none();
  });

  const findFolderCover = Effect.fnUntraced(function* (dirPath: string) {
    for (const candidate of FOLDER_COVER_CANDIDATES) {
      const candidatePath = path.join(dirPath, candidate.name);
      if (yield* fs.exists(candidatePath)) {
        const data = yield* fs.readFile(candidatePath);
        if (data.length > 0) {
          return Option.some({ mimeType: candidate.mimeType, data });
        }
      }
    }
    return Option.none();
  });

  const scanNow = Effect.fn("LibraryScanner.scanNow")(function* () {
    const rootDir = path.resolve(config.musicDir);
    const files = yield* collectAudioFiles(rootDir);
    const existingIndex = yield* store.listTrackIndex();
    const existingByPath = new Map(existingIndex.map((entry) => [entry.filePath, entry]));
    const folderCoverCache = new Map<string, string | null>();
    const seenPaths = new Set<string>();

    let indexedTracks = 0;
    let skippedUnchanged = 0;
    let lyricsIndexed = 0;
    let coversExtracted = 0;
    let latestCursor = (yield* store.stats()).syncCursor;
    const now = yield* Clock.currentTimeMillis;

    for (const file of files) {
      seenPaths.add(file.relPath);
      const info = yield* fs.stat(file.absPath);
      const mtimeMs = toMillis(info.mtime);
      const sizeBytes = Number(info.size);
      const audioBytes = yield* fs.readFile(file.absPath);
      const flacMeta = file.codec === "flac" ? FlacParser.parseFlacMetadata(audioBytes) : undefined;

      const sidecarLyrics = yield* findSidecarLyrics(file.absPath);
      const folderCover =
        flacMeta?.picture === undefined
          ? yield* findFolderCover(path.dirname(file.absPath))
          : Option.none();
      const sourceFingerprint = sha256Hex(
        [
          Option.isSome(sidecarLyrics)
            ? `sidecar:${sidecarLyrics.value.format}:${sidecarLyrics.value.content}`
            : "sidecar:none",
          Option.isSome(folderCover)
            ? `folder:${folderCover.value.mimeType}:${sha256Hex(folderCover.value.data)}`
            : "folder:none",
          flacMeta?.picture === undefined
            ? "embedded:none"
            : `embedded:${sha256Hex(flacMeta.picture.data)}`,
        ].join("\0"),
      );

      const existing = existingByPath.get(file.relPath);
      if (
        existing !== undefined &&
        existing.mtimeMs === mtimeMs &&
        existing.sizeBytes === sizeBytes &&
        existing.sourceFingerprint === sourceFingerprint
      ) {
        skippedUnchanged += 1;
        continue;
      }

      const trackId = deterministicTrackId(file.relPath);
      const baseTitle = path.basename(file.relPath, path.extname(file.relPath));
      const parentDirName = path.basename(path.dirname(file.absPath));

      let coverHash: string | undefined;
      if (flacMeta?.picture !== undefined) {
        const hash = sha256Hex(flacMeta.picture.data).slice(0, 24);
        yield* store.upsertCover({
          hash,
          mimeType: flacMeta.picture.mimeType,
          data: flacMeta.picture.data,
          sizeBytes: flacMeta.picture.data.length,
        });
        coverHash = hash;
        coversExtracted += 1;
      } else {
        const dirPath = path.dirname(file.absPath);
        let cached = folderCoverCache.get(dirPath);
        if (cached === undefined) {
          if (Option.isSome(folderCover)) {
            const hash = sha256Hex(folderCover.value.data).slice(0, 24);
            yield* store.upsertCover({
              hash,
              mimeType: folderCover.value.mimeType,
              data: folderCover.value.data,
              sizeBytes: folderCover.value.data.length,
            });
            cached = hash;
            coversExtracted += 1;
          } else {
            cached = null;
          }
          folderCoverCache.set(dirPath, cached);
        }
        if (cached !== null) coverHash = cached;
      }

      let parsedLyricsFormat: LyricsFormat | undefined;
      let parsedLyricsDoc: ReturnType<typeof LyricsParser.parseLyricsByFormat> | undefined;
      let lyricsMtimeMs = mtimeMs;

      if (Option.isSome(sidecarLyrics)) {
        parsedLyricsFormat = sidecarLyrics.value.format;
        parsedLyricsDoc = LyricsParser.parseLyricsByFormat(
          trackId,
          sidecarLyrics.value.format,
          sidecarLyrics.value.content,
        );
        lyricsMtimeMs = sidecarLyrics.value.mtimeMs;
      } else if (flacMeta?.embeddedLyrics !== undefined) {
        const format: LyricsFormat = flacMeta.embeddedLyrics.includes("[00:") ? "lrc" : "plain";
        parsedLyricsFormat = format;
        parsedLyricsDoc = LyricsParser.parseLyricsByFormat(
          trackId,
          format,
          flacMeta.embeddedLyrics,
        );
      }

      const hasLyrics = parsedLyricsDoc !== undefined && parsedLyricsDoc.lines.length > 0;
      const bitrateKbps =
        flacMeta !== undefined && flacMeta.durationMs > 0
          ? Math.round((sizeBytes * 8) / flacMeta.durationMs)
          : undefined;

      const track = Track.make({
        id: trackId,
        title: flacMeta?.title ?? baseTitle,
        artist: flacMeta?.artist ?? "Unknown Artist",
        album: flacMeta?.album ?? (parentDirName || "Unknown Album"),
        ...(flacMeta?.trackNumber !== undefined ? { trackNumber: flacMeta.trackNumber } : {}),
        ...(flacMeta?.discNumber !== undefined ? { discNumber: flacMeta.discNumber } : {}),
        durationMs: flacMeta?.durationMs ?? 0,
        sizeBytes,
        ...(flacMeta?.sampleRateHz !== undefined ? { sampleRateHz: flacMeta.sampleRateHz } : {}),
        ...(flacMeta?.bitDepth !== undefined ? { bitDepth: flacMeta.bitDepth } : {}),
        ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
        codec: file.codec,
        ...(flacMeta?.replayGainTrackDb !== undefined
          ? { replayGainTrackDb: flacMeta.replayGainTrackDb }
          : {}),
        ...(flacMeta?.replayGainAlbumDb !== undefined
          ? { replayGainAlbumDb: flacMeta.replayGainAlbumDb }
          : {}),
        ...(flacMeta?.replayGainTrackPeak !== undefined
          ? { replayGainTrackPeak: flacMeta.replayGainTrackPeak }
          : {}),
        ...(flacMeta?.replayGainAlbumPeak !== undefined
          ? { replayGainAlbumPeak: flacMeta.replayGainAlbumPeak }
          : {}),
        hasLyrics,
        ...(hasLyrics && parsedLyricsFormat !== undefined
          ? { lyricsFormat: parsedLyricsFormat }
          : {}),
        ...(coverHash !== undefined ? { coverHash } : {}),
        updatedAtMs: now,
      });

      latestCursor = yield* store.upsertTrack({
        track,
        filePath: file.relPath,
        mtimeMs,
        sourceFingerprint,
      });
      indexedTracks += 1;

      if (hasLyrics && parsedLyricsDoc !== undefined) {
        yield* store.upsertLyrics(parsedLyricsDoc, lyricsMtimeMs);
        lyricsIndexed += 1;
      }
    }

    let removedTracks = 0;
    for (const existing of existingIndex) {
      if (!seenPaths.has(existing.filePath)) {
        latestCursor = yield* store.removeTrackById(existing.id);
        removedTracks += 1;
      }
    }

    return ScanSummary.make({
      scannedFiles: files.length,
      indexedTracks,
      skippedUnchanged,
      removedTracks,
      lyricsIndexed,
      coversExtracted,
      syncCursor: SyncCursor.make(latestCursor),
    });
  }, scanError("LibraryScanner.scanNow"));

  const worker = yield* DrainableWorker.makeDrainableWorker((_trigger: "scan") =>
    scanNow().pipe(Effect.asVoid),
  );

  const enqueueScan = Effect.fn("LibraryScanner.enqueueScan")(function* () {
    return yield* worker.enqueue("scan");
  });

  return LibraryScanner.of({
    scanNow,
    enqueueScan,
    drain: worker.drain,
  });
});

export const layer = Layer.effect(LibraryScanner, make);

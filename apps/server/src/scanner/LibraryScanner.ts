// @effect-diagnostics nodeBuiltinImport:off -- uses node:crypto SHA-256 and node:child_process ffprobe for track metadata and IDs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import * as Mediabunny from "mediabunny";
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
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as AudioMuseClient from "../library/AudioMuseClient.ts";
import * as CoverVariants from "../library/CoverVariants.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as DrainableWorker from "../util/DrainableWorker.ts";
import { audioEncoding, audioFormats } from "./AudioQuality.ts";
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

const FFPROBE_BIN = process.env.GRACE_FFPROBE_BIN ?? ["ff", "probe"].join("");
const FFMPEG_BIN = process.env.GRACE_FFMPEG_BIN ?? ["ff", "mpeg"].join("");
const FFPROBE_TIMEOUT_MS = 10_000;
const FFPROBE_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_EMBEDDED_COVER_BYTES = 20 * 1024 * 1024;
const SCAN_STAT_CONCURRENCY = 8;
const SCAN_BATCH_SIZE = 32;

interface ProbedTrackMetadata {
  readonly codec?: AudioCodec;
  readonly sampleRateHz: number | undefined;
  readonly bitDepth: number | undefined;
  readonly durationMs: number;
  readonly bitrateKbps: number | undefined;
  readonly title: string | undefined;
  readonly artist: string | undefined;
  readonly artists: ReadonlyArray<string>;
  readonly album: string | undefined;
  readonly trackNumber: number | undefined;
  readonly discNumber: number | undefined;
  readonly replayGainTrackDb: number | undefined;
  readonly replayGainAlbumDb: number | undefined;
  readonly replayGainTrackPeak: number | undefined;
  readonly replayGainAlbumPeak: number | undefined;
  readonly embeddedLyrics: string | undefined;
  readonly picture: FlacParser.EmbeddedPicture | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
};

const parsePositiveInt = (raw: unknown): number | undefined => {
  const str = asNonEmptyString(raw);
  if (str === undefined) return undefined;
  const first = str.split("/")[0]?.trim() ?? "";
  const parsed = Number.parseInt(first, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
};

const parseDurationMs = (raw: unknown): number => {
  const str = asNonEmptyString(raw);
  if (str === undefined) return 0;
  const seconds = Number.parseFloat(str);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1_000) : 0;
};

const parseBitrateKbps = (raw: unknown): number | undefined => {
  const str = asNonEmptyString(raw);
  if (str === undefined) return undefined;
  const bps = Number.parseInt(str, 10);
  return Number.isFinite(bps) && bps > 0 ? Math.round(bps / 1_000) : undefined;
};

const parseReplayGainDb = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const cleaned = raw.replace(/\s*db\s*$/iu, "").trim();
  const parsed = Number.parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const parseFiniteFloat = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const parsed = Number.parseFloat(raw.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
};

const collectNormalizedTags = (sources: ReadonlyArray<unknown>): Map<string, string> => {
  const tags = new Map<string, string>();
  for (const source of sources) {
    if (!isRecord(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      const normalizedKey = key.trim().toUpperCase();
      const str = asNonEmptyString(value);
      if (normalizedKey.length > 0 && str !== undefined && !tags.has(normalizedKey)) {
        tags.set(normalizedKey, str);
      }
    }
  }
  return tags;
};

const findEmbeddedLyricsTag = (tags: Map<string, string>): string | undefined => {
  const direct = tags.get("LYRICS") ?? tags.get("UNSYNCEDLYRICS");
  if (direct !== undefined) return direct;
  for (const [key, value] of tags.entries()) {
    if (key.startsWith("LYRICS-") || key.startsWith("UNSYNCEDLYRICS-")) {
      return value;
    }
  }
  return undefined;
};

interface AttachedPictureRef {
  readonly streamIndex: number;
  readonly mimeType: string;
}

const pictureMimeFromCodec = (codecName: unknown): string => {
  const name = asNonEmptyString(codecName)?.toLowerCase();
  switch (name) {
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "bmp":
      return "image/bmp";
    default:
      return "image/jpeg";
  }
};

const parseFfprobeJson = (
  raw: unknown,
):
  | { readonly meta: ProbedTrackMetadata; readonly attachedPic: AttachedPictureRef | undefined }
  | undefined => {
  if (!isRecord(raw)) return undefined;
  const format = isRecord(raw.format) ? raw.format : undefined;
  const streams = Array.isArray(raw.streams) ? raw.streams : [];
  const audioStream = streams.find(
    (entry): entry is Record<string, unknown> => isRecord(entry) && entry.codec_type === "audio",
  );
  if (format === undefined && audioStream === undefined) {
    return undefined;
  }

  const pictureStream = streams.find((entry): entry is Record<string, unknown> => {
    if (!isRecord(entry) || entry.codec_type !== "video") return false;
    const disp = isRecord(entry.disposition) ? entry.disposition : undefined;
    return disp?.attached_pic === 1 || disp?.attached_pic === "1";
  });
  const picStreamIndex =
    pictureStream !== undefined &&
    typeof pictureStream.index === "number" &&
    Number.isInteger(pictureStream.index) &&
    pictureStream.index >= 0
      ? pictureStream.index
      : undefined;
  const attachedPic: AttachedPictureRef | undefined =
    picStreamIndex !== undefined
      ? { streamIndex: picStreamIndex, mimeType: pictureMimeFromCodec(pictureStream?.codec_name) }
      : undefined;

  const tags = collectNormalizedTags([format?.tags, audioStream?.tags]);
  const primaryArtistTag = tags.get("ARTISTS") ?? tags.get("ARTIST");
  const fallbackAlbumArtist = tags.get("ALBUMARTIST") ?? tags.get("ALBUM_ARTIST");
  const artists = FlacParser.normalizeArtists(
    primaryArtistTag !== undefined
      ? [primaryArtistTag]
      : fallbackAlbumArtist !== undefined
        ? [fallbackAlbumArtist]
        : [],
  );
  const formatDurationMs = parseDurationMs(format?.duration);
  const durationMs =
    formatDurationMs > 0 ? formatDurationMs : parseDurationMs(audioStream?.duration);

  return {
    meta: {
      sampleRateHz: parsePositiveInt(audioStream?.sample_rate),
      bitDepth:
        parsePositiveInt(audioStream?.bits_per_raw_sample) ??
        parsePositiveInt(audioStream?.bits_per_sample),
      durationMs,
      bitrateKbps: parseBitrateKbps(format?.bit_rate) ?? parseBitrateKbps(audioStream?.bit_rate),
      title: tags.get("TITLE"),
      artist: artists.length > 0 ? artists.join(", ") : undefined,
      artists,
      album: tags.get("ALBUM"),
      trackNumber: parsePositiveInt(tags.get("TRACK") ?? tags.get("TRACKNUMBER")),
      discNumber: parsePositiveInt(tags.get("DISC") ?? tags.get("DISCNUMBER")),
      replayGainTrackDb: parseReplayGainDb(tags.get("REPLAYGAIN_TRACK_GAIN")),
      replayGainAlbumDb: parseReplayGainDb(tags.get("REPLAYGAIN_ALBUM_GAIN")),
      replayGainTrackPeak: parseFiniteFloat(tags.get("REPLAYGAIN_TRACK_PEAK")),
      replayGainAlbumPeak: parseFiniteFloat(tags.get("REPLAYGAIN_ALBUM_PEAK")),
      embeddedLyrics: findEmbeddedLyricsTag(tags),
      picture: undefined,
    },
    attachedPic,
  };
};

const extractAttachedPicture = (
  absPath: string,
  ref: AttachedPictureRef,
): Promise<FlacParser.EmbeddedPicture | undefined> =>
  CoverVariants.withFfprobePermit(
    () =>
      new Promise<FlacParser.EmbeddedPicture | undefined>((resolve) => {
        const child = NodeChildProcess.spawn(
          FFMPEG_BIN,
          [
            "-v",
            "error",
            "-i",
            absPath,
            "-map",
            `0:${ref.streamIndex}`,
            "-frames:v",
            "1",
            "-c:v",
            "copy",
            "-f",
            "image2pipe",
            "pipe:1",
          ],
          {
            stdio: ["ignore", "pipe", "ignore"],
            timeout: FFPROBE_TIMEOUT_MS,
            killSignal: "SIGKILL",
          },
        );
        const chunks: Array<Buffer> = [];
        let totalBytes = 0;
        let overflowed = false;
        let settled = false;
        const finish = (value: FlacParser.EmbeddedPicture | undefined) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        child.stdout.on("data", (chunk: Uint8Array) => {
          if (overflowed) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (totalBytes + buf.byteLength > MAX_EMBEDDED_COVER_BYTES) {
            overflowed = true;
            child.kill("SIGKILL");
            return;
          }
          chunks.push(buf);
          totalBytes += buf.byteLength;
        });
        child.on("error", () => finish(undefined));
        child.on("close", (code, signal) => {
          if (code !== 0 || signal !== null || overflowed || totalBytes === 0) {
            finish(undefined);
            return;
          }
          finish({
            mimeType: ref.mimeType,
            data: new Uint8Array(Buffer.concat(chunks)),
          });
        });
      }),
  );

const probeWithFfprobe = async (absPath: string): Promise<ProbedTrackMetadata | undefined> => {
  const probed = await CoverVariants.withFfprobePermit(
    () =>
      new Promise<
        | {
            readonly meta: ProbedTrackMetadata;
            readonly attachedPic: AttachedPictureRef | undefined;
          }
        | undefined
      >((resolve) => {
        const child = NodeChildProcess.spawn(
          FFPROBE_BIN,
          ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", absPath],
          {
            stdio: ["ignore", "pipe", "ignore"],
            timeout: FFPROBE_TIMEOUT_MS,
            killSignal: "SIGKILL",
          },
        );
        const chunks: Array<Buffer> = [];
        let totalBytes = 0;
        let settled = false;
        const finish = (
          value:
            | {
                readonly meta: ProbedTrackMetadata;
                readonly attachedPic: AttachedPictureRef | undefined;
              }
            | undefined,
        ) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        child.stdout.on("data", (chunk: Uint8Array) => {
          if (totalBytes >= FFPROBE_MAX_OUTPUT_BYTES) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          chunks.push(buf);
          totalBytes += buf.byteLength;
        });
        child.on("error", () => finish(undefined));
        child.on("close", (code, signal) => {
          if (code !== 0 || signal !== null) {
            finish(undefined);
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
            finish(parseFfprobeJson(parsed));
          } catch {
            finish(undefined);
          }
        });
      }),
  );
  if (probed === undefined) return undefined;
  if (probed.attachedPic === undefined) return probed.meta;
  const picture = await extractAttachedPicture(absPath, probed.attachedPic);
  return picture !== undefined ? { ...probed.meta, picture } : probed.meta;
};

const collectMediabunnyRawTags = (raw: Mediabunny.MetadataTags["raw"]): Map<string, string> => {
  const out = new Map<string, string>();
  if (raw === undefined) return out;
  const recordEntry = (key: string, value: unknown) => {
    const normalized = key.trim().toUpperCase();
    if (normalized.length === 0 || out.has(normalized)) return;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) out.set(normalized, trimmed);
    } else if (Array.isArray(value)) {
      const first = value.find(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      );
      if (first !== undefined) out.set(normalized, first.trim());
    }
  };
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined || value instanceof Uint8Array) continue;
    if (isRecord(value) && !(value instanceof Mediabunny.RichImageData)) {
      for (const [subKey, subVal] of Object.entries(value)) {
        recordEntry(subKey, subVal);
      }
      continue;
    }
    recordEntry(key, value);
  }
  return out;
};

const probeWithMediabunny = async (
  absPath: string,
  sizeBytes: number,
): Promise<ProbedTrackMetadata | undefined> => {
  const input = new Mediabunny.Input({
    source: new Mediabunny.FilePathSource(absPath),
    formats: audioFormats,
  });
  try {
    const [durationSec, audioTrack, tags] = await Promise.all([
      input.computeDuration(),
      input.getPrimaryAudioTrack(),
      input.getMetadataTags(),
    ]);
    const durationMs =
      Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1_000) : 0;
    if (audioTrack === null && durationMs === 0) {
      return undefined;
    }
    const rawTags = collectMediabunnyRawTags(tags.raw);
    const preferredImage =
      tags.images?.find((img) => img.kind === "coverFront") ?? tags.images?.[0];
    const picture: FlacParser.EmbeddedPicture | undefined =
      preferredImage !== undefined &&
      preferredImage.data.byteLength > 0 &&
      preferredImage.data.byteLength <= MAX_EMBEDDED_COVER_BYTES
        ? {
            mimeType: preferredImage.mimeType || "image/jpeg",
            data: preferredImage.data,
          }
        : undefined;
    const sampleRateHz =
      audioTrack !== null && Number.isInteger(audioTrack.sampleRate) && audioTrack.sampleRate > 0
        ? audioTrack.sampleRate
        : undefined;
    const bitrateKbps =
      durationMs > 0 && sizeBytes > 0 ? Math.round((sizeBytes * 8) / durationMs) : undefined;
    const embeddedLyrics = asNonEmptyString(tags.lyrics) ?? findEmbeddedLyricsTag(rawTags);
    const primaryArtistTag =
      rawTags.get("ARTISTS") ?? asNonEmptyString(tags.artist) ?? rawTags.get("ARTIST");
    const fallbackAlbumArtist =
      asNonEmptyString(tags.albumArtist) ??
      rawTags.get("ALBUMARTIST") ??
      rawTags.get("ALBUM_ARTIST");
    const artists = FlacParser.normalizeArtists(
      primaryArtistTag !== undefined
        ? [primaryArtistTag]
        : fallbackAlbumArtist !== undefined
          ? [fallbackAlbumArtist]
          : [],
    );

    // In-place upgrades preserve the path (and track ID) across codec changes.
    const encoding = audioTrack && (await audioEncoding(audioTrack, absPath));
    return {
      ...(encoding ? { codec: encoding.codec } : {}),
      sampleRateHz,
      bitDepth: encoding?.bitDepth,
      durationMs,
      bitrateKbps,
      title: asNonEmptyString(tags.title) ?? rawTags.get("TITLE"),
      artist: artists.length > 0 ? artists.join(", ") : undefined,
      artists,
      album: asNonEmptyString(tags.album) ?? rawTags.get("ALBUM"),
      trackNumber:
        parsePositiveInt(tags.trackNumber) ??
        parsePositiveInt(rawTags.get("TRACK") ?? rawTags.get("TRACKNUMBER")),
      discNumber:
        parsePositiveInt(tags.discNumber) ??
        parsePositiveInt(rawTags.get("DISC") ?? rawTags.get("DISCNUMBER")),
      replayGainTrackDb: parseReplayGainDb(rawTags.get("REPLAYGAIN_TRACK_GAIN")),
      replayGainAlbumDb: parseReplayGainDb(rawTags.get("REPLAYGAIN_ALBUM_GAIN")),
      replayGainTrackPeak: parseFiniteFloat(rawTags.get("REPLAYGAIN_TRACK_PEAK")),
      replayGainAlbumPeak: parseFiniteFloat(rawTags.get("REPLAYGAIN_ALBUM_PEAK")),
      embeddedLyrics,
      picture,
    };
  } catch {
    return undefined;
  } finally {
    input.dispose();
  }
};

const probeNonFlacTrack = async (
  absPath: string,
  sizeBytes: number,
): Promise<ProbedTrackMetadata | undefined> => {
  const fast = await probeWithMediabunny(absPath, sizeBytes);
  if (fast !== undefined) return fast;
  return probeWithFfprobe(absPath);
};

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

const readExact = Effect.fnUntraced(function* (file: FileSystem.File, length: number) {
  const buffer = new Uint8Array(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = yield* file.read(buffer.subarray(offset));
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return offset === length ? buffer : buffer.subarray(0, offset);
});

const readFlacMetadataBytes = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  absPath: string,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(absPath, { flag: "r" });
      const magic = yield* readExact(file, 4);
      if (
        magic.length < 4 ||
        magic[0] !== 0x66 ||
        magic[1] !== 0x4c ||
        magic[2] !== 0x61 ||
        magic[3] !== 0x43
      ) {
        return undefined;
      }

      const keptBlocks: Array<{
        readonly blockType: number;
        readonly payload: Uint8Array;
      }> = [];
      let seenPicture = false;

      while (true) {
        const header = yield* readExact(file, 4);
        if (header.length < 4) break;
        const firstByte = header[0] ?? 0;
        const isLast = (firstByte & 0x80) !== 0;
        const blockType = firstByte & 0x7f;
        const blockLength = ((header[1] ?? 0) << 16) | ((header[2] ?? 0) << 8) | (header[3] ?? 0);

        const shouldKeep = blockType === 0 || blockType === 4 || (blockType === 6 && !seenPicture);

        if (shouldKeep) {
          const payload = blockLength > 0 ? yield* readExact(file, blockLength) : new Uint8Array(0);
          if (payload.length < blockLength) break;
          keptBlocks.push({ blockType, payload });
          if (blockType === 6) seenPicture = true;
        } else if (blockLength > 0) {
          yield* file.seek(BigInt(blockLength), "current");
        }

        if (isLast) break;
      }

      if (keptBlocks.length === 0) {
        return undefined;
      }

      let totalSize = 4;
      for (const block of keptBlocks) {
        totalSize += 4 + block.payload.length;
      }

      const combined = new Uint8Array(totalSize);
      combined.set(magic, 0);
      let cursor = 4;
      for (let i = 0; i < keptBlocks.length; i += 1) {
        const block = keptBlocks[i];
        if (block === undefined) continue;
        const lastFlag = i === keptBlocks.length - 1 ? 0x80 : 0;
        const len = block.payload.length;
        combined[cursor] = lastFlag | (block.blockType & 0x7f);
        combined[cursor + 1] = (len >>> 16) & 0xff;
        combined[cursor + 2] = (len >>> 8) & 0xff;
        combined[cursor + 3] = len & 0xff;
        combined.set(block.payload, cursor + 4);
        cursor += 4 + len;
      }
      return combined;
    }),
  );
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* LibraryStore.LibraryStore;
  const audioMuse = yield* AudioMuseClient.AudioMuseClient;

  interface WalkedFileStat {
    readonly absPath: string;
    readonly mtimeMs: number;
    readonly sizeBytes: number;
  }

  const collectLibraryFiles = Effect.fn("LibraryScanner.collectAudioFiles")(function* (
    rootDir: string,
  ) {
    const filesByDir = new Map<string, Map<string, WalkedFileStat>>();
    const found: Array<{
      readonly absPath: string;
      readonly relPath: string;
      readonly codec: AudioCodec;
      readonly mtimeMs: number;
      readonly sizeBytes: number;
    }> = [];

    const exists = yield* fs.exists(rootDir);
    if (!exists) {
      return { files: found, filesByDir };
    }

    const stack: Array<string> = [rootDir];

    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) break;
      const entries = yield* fs.readDirectory(current);
      const visibleEntries = entries.filter((entry) => !entry.startsWith("."));
      const entryStats = yield* Effect.forEach(
        visibleEntries,
        (entry) => {
          const abs = path.join(current, entry);
          return fs.stat(abs).pipe(Effect.map((info) => ({ entry, abs, info })));
        },
        { concurrency: SCAN_STAT_CONCURRENCY },
      );
      const dirMap = new Map<string, WalkedFileStat>();
      filesByDir.set(current, dirMap);

      for (const { entry, abs, info } of entryStats) {
        if (info.type === "Directory") {
          stack.push(abs);
          continue;
        }
        if (info.type !== "File") continue;
        const mtimeMs = toMillis(info.mtime);
        const sizeBytes = Number(info.size);
        dirMap.set(entry, { absPath: abs, mtimeMs, sizeBytes });

        const ext = path.extname(entry).toLowerCase();
        const codec = AUDIO_EXTENSIONS.get(ext);
        if (codec === undefined) continue;
        const relPath = path.relative(rootDir, abs).replaceAll("\\", "/");
        found.push({
          absPath: abs,
          relPath,
          codec,
          mtimeMs,
          sizeBytes,
        });
      }
    }

    found.sort((left, right) => left.relPath.localeCompare(right.relPath));
    return { files: found, filesByDir };
  });

  const lookupSidecarLyrics = (
    filesByDir: ReadonlyMap<string, ReadonlyMap<string, WalkedFileStat>>,
    audioAbsPath: string,
  ) => {
    const dirMap = filesByDir.get(path.dirname(audioAbsPath));
    if (dirMap === undefined) {
      return Option.none<{
        readonly path: string;
        readonly format: LyricsFormat;
        readonly mtimeMs: number;
        readonly sizeBytes: number;
      }>();
    }
    const baseName = path.basename(audioAbsPath);
    const ext = path.extname(baseName);
    const stem = baseName.slice(0, baseName.length - ext.length);
    for (const candidate of LYRICS_SIDECARS) {
      const hit = dirMap.get(`${stem}${candidate.ext}`);
      if (hit !== undefined) {
        return Option.some({
          path: hit.absPath,
          format: candidate.format,
          mtimeMs: hit.mtimeMs,
          sizeBytes: hit.sizeBytes,
        });
      }
    }
    return Option.none<{
      readonly path: string;
      readonly format: LyricsFormat;
      readonly mtimeMs: number;
      readonly sizeBytes: number;
    }>();
  };

  const lookupFolderCover = (
    filesByDir: ReadonlyMap<string, ReadonlyMap<string, WalkedFileStat>>,
    dirPath: string,
  ) => {
    const dirMap = filesByDir.get(dirPath);
    if (dirMap === undefined) {
      return Option.none<{
        readonly path: string;
        readonly mimeType: string;
        readonly mtimeMs: number;
        readonly sizeBytes: number;
      }>();
    }
    for (const candidate of FOLDER_COVER_CANDIDATES) {
      const hit = dirMap.get(candidate.name);
      if (hit !== undefined && hit.sizeBytes > 0) {
        return Option.some({
          path: hit.absPath,
          mimeType: candidate.mimeType,
          mtimeMs: hit.mtimeMs,
          sizeBytes: hit.sizeBytes,
        });
      }
    }
    return Option.none<{
      readonly path: string;
      readonly mimeType: string;
      readonly mtimeMs: number;
      readonly sizeBytes: number;
    }>();
  };

  const buildSourceFingerprint = (
    sidecarStat: Option.Option<{
      readonly format: LyricsFormat;
      readonly mtimeMs: number;
      readonly sizeBytes: number;
    }>,
    folderStat: Option.Option<{
      readonly mimeType: string;
      readonly mtimeMs: number;
      readonly sizeBytes: number;
    }>,
    hasEmbeddedPicture: boolean,
  ): string => {
    const sidecarPart = Option.isSome(sidecarStat)
      ? `sidecar:${sidecarStat.value.format}:${sidecarStat.value.mtimeMs}:${sidecarStat.value.sizeBytes}`
      : "sidecar:none";
    const folderPart =
      !hasEmbeddedPicture && Option.isSome(folderStat)
        ? `folder:${folderStat.value.mimeType}:${folderStat.value.mtimeMs}:${folderStat.value.sizeBytes}`
        : "folder:none";
    const embeddedPart = hasEmbeddedPicture ? "embedded:present" : "embedded:none";
    const digest = sha256Hex([sidecarPart, folderPart, embeddedPart].join("\0"));
    const prefix = "v7:";
    return `${prefix}${hasEmbeddedPicture ? "e1" : "e0"}:${digest}`;
  };

  const scanSemaphore = yield* Semaphore.make(1);

  const scanNowInner = Effect.fn("LibraryScanner.scanNow")(function* () {
    const rootDir = path.resolve(config.musicDir);
    const { files, filesByDir } = yield* collectLibraryFiles(rootDir);
    const existingIndex = yield* store.listTrackIndex();
    const existingByPath = new Map(existingIndex.map((entry) => [entry.filePath, entry]));
    const folderCoverStatCache = new Map<
      string,
      Option.Option<{
        readonly path: string;
        readonly mimeType: string;
        readonly mtimeMs: number;
        readonly sizeBytes: number;
      }>
    >();
    const folderCoverHashCache = new Map<string, string | null>();
    const knownCoverHashes = new Set<string>();
    const seenPaths = new Set<string>();

    const getFolderCoverStat = (dirPath: string) => {
      const cached = folderCoverStatCache.get(dirPath);
      if (cached !== undefined) return cached;
      const resolved = lookupFolderCover(filesByDir, dirPath);
      folderCoverStatCache.set(dirPath, resolved);
      return resolved;
    };

    let indexedTracks = 0;
    let skippedUnchanged = 0;
    let lyricsIndexed = 0;
    let coversExtracted = 0;
    let latestCursor = (yield* store.stats()).syncCursor;
    const now = yield* Clock.currentTimeMillis;

    const filesToIndex: Array<{
      readonly file: (typeof files)[number];
      readonly sidecarStat: ReturnType<typeof lookupSidecarLyrics>;
    }> = [];

    for (const file of files) {
      seenPaths.add(file.relPath);
      const sidecarStat = lookupSidecarLyrics(filesByDir, file.absPath);
      const { mtimeMs, sizeBytes } = file;
      const dirPath = path.dirname(file.absPath);
      const existing = existingByPath.get(file.relPath);

      if (
        existing !== undefined &&
        existing.mtimeMs === mtimeMs &&
        existing.sizeBytes === sizeBytes &&
        existing.sourceFingerprint !== undefined
      ) {
        let expectedFingerprint: string | undefined;
        const embeddedPrefix = "v7:e1:";
        const noEmbeddedPrefix = "v7:e0:";
        if (existing.sourceFingerprint.startsWith(embeddedPrefix)) {
          expectedFingerprint = buildSourceFingerprint(sidecarStat, Option.none(), true);
        } else if (existing.sourceFingerprint.startsWith(noEmbeddedPrefix)) {
          const folderStat = getFolderCoverStat(dirPath);
          expectedFingerprint = buildSourceFingerprint(sidecarStat, folderStat, false);
        }

        if (
          expectedFingerprint !== undefined &&
          existing.sourceFingerprint === expectedFingerprint
        ) {
          skippedUnchanged += 1;
          continue;
        }
      }

      filesToIndex.push({ file, sidecarStat });
    }

    for (let batchStart = 0; batchStart < filesToIndex.length; batchStart += SCAN_BATCH_SIZE) {
      const batch = filesToIndex.slice(batchStart, batchStart + SCAN_BATCH_SIZE);
      const probedEntries = yield* Effect.forEach(
        batch,
        Effect.fnUntraced(function* ({ file, sidecarStat }) {
          let meta: ProbedTrackMetadata | undefined;
          if (file.codec === "flac") {
            const flacHeaderBytes = yield* readFlacMetadataBytes(fs, file.absPath);
            const flacMeta =
              flacHeaderBytes !== undefined
                ? FlacParser.parseFlacMetadata(flacHeaderBytes)
                : undefined;
            if (flacMeta !== undefined) {
              meta = {
                sampleRateHz: flacMeta.sampleRateHz,
                bitDepth: flacMeta.bitDepth,
                durationMs: flacMeta.durationMs,
                bitrateKbps:
                  flacMeta.durationMs > 0
                    ? Math.round((file.sizeBytes * 8) / flacMeta.durationMs)
                    : undefined,
                title: flacMeta.title,
                artist: flacMeta.artist,
                artists: flacMeta.artists,
                album: flacMeta.album,
                trackNumber: flacMeta.trackNumber,
                discNumber: flacMeta.discNumber,
                replayGainTrackDb: flacMeta.replayGainTrackDb,
                replayGainAlbumDb: flacMeta.replayGainAlbumDb,
                replayGainTrackPeak: flacMeta.replayGainTrackPeak,
                replayGainAlbumPeak: flacMeta.replayGainAlbumPeak,
                embeddedLyrics: flacMeta.embeddedLyrics,
                picture: flacMeta.picture,
              };
            }
          } else {
            meta = yield* Effect.promise(() => probeNonFlacTrack(file.absPath, file.sizeBytes));
          }

          const sidecarContent = Option.isSome(sidecarStat)
            ? yield* fs.readFileString(sidecarStat.value.path)
            : undefined;

          return { file, sidecarStat, meta, sidecarContent };
        }),
        { concurrency: SCAN_STAT_CONCURRENCY },
      );

      // Deduplicate and optimize unique covers across the batch before committing SQLite rows.
      const pendingCovers = new Map<
        string,
        { readonly rawBytes: Uint8Array; readonly rawMimeType: string }
      >();
      const entryCoverHashes: Array<string | undefined> = [];

      for (const { file, meta } of probedEntries) {
        const dirPath = path.dirname(file.absPath);
        if (meta?.picture !== undefined) {
          const hash = sha256Hex(meta.picture.data).slice(0, 24);
          if (!knownCoverHashes.has(hash) && !pendingCovers.has(hash)) {
            pendingCovers.set(hash, {
              rawBytes: meta.picture.data,
              rawMimeType: meta.picture.mimeType,
            });
          }
          entryCoverHashes.push(hash);
          coversExtracted += 1;
        } else {
          let cached = folderCoverHashCache.get(dirPath);
          if (cached === undefined) {
            const folderStat = getFolderCoverStat(dirPath);
            if (Option.isSome(folderStat)) {
              const folderData = yield* fs.readFile(folderStat.value.path);
              if (folderData.length > 0) {
                const hash = sha256Hex(folderData).slice(0, 24);
                if (!knownCoverHashes.has(hash) && !pendingCovers.has(hash)) {
                  pendingCovers.set(hash, {
                    rawBytes: folderData,
                    rawMimeType: folderStat.value.mimeType,
                  });
                }
                cached = hash;
                coversExtracted += 1;
              } else {
                cached = null;
              }
            } else {
              cached = null;
            }
            folderCoverHashCache.set(dirPath, cached);
          }
          entryCoverHashes.push(cached ?? undefined);
        }
      }

      if (pendingCovers.size > 0) {
        yield* Effect.forEach(
          [...pendingCovers.entries()],
          Effect.fnUntraced(function* ([hash, { rawBytes, rawMimeType }]) {
            const existingCover = yield* store.getCoverMeta(hash);
            if (Option.isNone(existingCover)) {
              const optimized = yield* Effect.promise(() =>
                CoverVariants.optimizeCanonicalCover(rawBytes, rawMimeType),
              );
              yield* store.upsertCover({
                hash,
                mimeType: optimized.mimeType,
                data: optimized.data,
                sizeBytes: optimized.data.byteLength,
              });
            }
            knownCoverHashes.add(hash);
          }),
          { concurrency: 4, discard: true },
        );
      }

      const batchItems: Array<LibraryStore.BatchTrackUpsertItem> = [];
      for (let i = 0; i < probedEntries.length; i += 1) {
        const entry = probedEntries[i];
        if (entry === undefined) continue;
        const { file, sidecarStat, meta, sidecarContent } = entry;
        const { mtimeMs, sizeBytes } = file;
        const dirPath = path.dirname(file.absPath);
        const hasEmbeddedPicture = meta?.picture !== undefined;
        const folderStat = hasEmbeddedPicture ? Option.none() : getFolderCoverStat(dirPath);
        const sourceFingerprint = buildSourceFingerprint(
          sidecarStat,
          folderStat,
          hasEmbeddedPicture,
        );

        const trackId = deterministicTrackId(file.relPath);
        const baseTitle = path.basename(file.relPath, path.extname(file.relPath));
        const parentDirName = path.basename(dirPath);
        const coverHash = entryCoverHashes[i];
        const trackArtists =
          meta?.artists !== undefined && meta.artists.length > 0
            ? meta.artists
            : FlacParser.normalizeArtists([meta?.artist ?? "Unknown Artist"]);
        const displayTitle = meta?.title ?? baseTitle;
        const displayArtist =
          trackArtists.length > 0 ? trackArtists.join(", ") : (meta?.artist ?? "Unknown Artist");
        const lyricsOptions = {
          title: displayTitle,
          artist: meta?.artist ?? displayArtist,
          artists: trackArtists,
        };

        let parsedLyricsFormat: LyricsFormat | undefined;
        let parsedLyricsDoc: ReturnType<typeof LyricsParser.parseLyricsByFormat> | undefined;
        let lyricsMtimeMs = mtimeMs;

        if (Option.isSome(sidecarStat) && sidecarContent !== undefined) {
          parsedLyricsFormat = sidecarStat.value.format;
          parsedLyricsDoc = LyricsParser.parseLyricsByFormat(
            trackId,
            sidecarStat.value.format,
            sidecarContent,
            lyricsOptions,
          );
          lyricsMtimeMs = sidecarStat.value.mtimeMs;
        } else if (meta?.embeddedLyrics !== undefined) {
          const format = LyricsParser.detectLyricsFormat(meta.embeddedLyrics);
          parsedLyricsFormat = format;
          parsedLyricsDoc = LyricsParser.parseLyricsByFormat(
            trackId,
            format,
            meta.embeddedLyrics,
            lyricsOptions,
          );
        }

        const hasLyrics = parsedLyricsDoc !== undefined && parsedLyricsDoc.lines.length > 0;
        const bitrateKbps =
          meta?.bitrateKbps ??
          (meta !== undefined && meta.durationMs > 0
            ? Math.round((sizeBytes * 8) / meta.durationMs)
            : undefined);
        const truncatedMtimeMs = Math.trunc(mtimeMs);
        const existing = existingByPath.get(file.relPath);
        let audioUpdatedAtMs = truncatedMtimeMs;
        if (existing !== undefined && Math.trunc(existing.mtimeMs) === truncatedMtimeMs) {
          if (existing.sizeBytes !== sizeBytes) {
            audioUpdatedAtMs = Math.max(
              truncatedMtimeMs,
              (existing.audioUpdatedAtMs ?? truncatedMtimeMs) + 1,
            );
          } else if (existing.audioUpdatedAtMs !== undefined) {
            audioUpdatedAtMs = existing.audioUpdatedAtMs;
          }
        }

        const track = Track.make({
          id: trackId,
          title: displayTitle,
          artist: displayArtist,
          ...(trackArtists.length > 0 ? { artists: [...trackArtists] } : {}),
          album: meta?.album ?? (parentDirName || "Unknown Album"),
          ...(meta?.trackNumber !== undefined ? { trackNumber: meta.trackNumber } : {}),
          ...(meta?.discNumber !== undefined ? { discNumber: meta.discNumber } : {}),
          durationMs: meta?.durationMs ?? 0,
          sizeBytes,
          ...(meta?.sampleRateHz !== undefined ? { sampleRateHz: meta.sampleRateHz } : {}),
          ...(meta?.bitDepth !== undefined ? { bitDepth: meta.bitDepth } : {}),
          ...(bitrateKbps !== undefined ? { bitrateKbps } : {}),
          codec: meta?.codec ?? file.codec,
          ...(meta?.replayGainTrackDb !== undefined
            ? { replayGainTrackDb: meta.replayGainTrackDb }
            : {}),
          ...(meta?.replayGainAlbumDb !== undefined
            ? { replayGainAlbumDb: meta.replayGainAlbumDb }
            : {}),
          ...(meta?.replayGainTrackPeak !== undefined
            ? { replayGainTrackPeak: meta.replayGainTrackPeak }
            : {}),
          ...(meta?.replayGainAlbumPeak !== undefined
            ? { replayGainAlbumPeak: meta.replayGainAlbumPeak }
            : {}),
          hasLyrics,
          ...(hasLyrics && parsedLyricsFormat !== undefined
            ? { lyricsFormat: parsedLyricsFormat }
            : {}),
          ...(coverHash !== undefined ? { coverHash } : {}),
          updatedAtMs: now,
          audioUpdatedAtMs,
        });

        batchItems.push({
          input: {
            track,
            filePath: file.relPath,
            mtimeMs,
            sourceFingerprint,
          },
          ...(hasLyrics && parsedLyricsDoc !== undefined
            ? { lyrics: { doc: parsedLyricsDoc, sourceMtimeMs: lyricsMtimeMs } }
            : {}),
        });
        indexedTracks += 1;
        if (hasLyrics && parsedLyricsDoc !== undefined) {
          lyricsIndexed += 1;
        }
      }

      if (batchItems.length > 0) {
        latestCursor = yield* store.upsertTrackBatch(batchItems);
      }
    }

    const removedIds: Array<TrackId> = [];
    for (const existing of existingIndex) {
      if (!existing.filePath.startsWith("youtube://") && !seenPaths.has(existing.filePath)) {
        removedIds.push(existing.id);
      }
    }
    const removedTracks = removedIds.length;
    if (removedIds.length > 0) {
      latestCursor = yield* store.removeTrackBatch(removedIds);
    }

    const propagated = yield* store.propagateAlbumCovers();
    if (propagated.updatedTracks > 0) {
      latestCursor = propagated.cursor;
    }

    let compactedCovers = 0;
    const prunedCovers =
      indexedTracks > 0 || removedTracks > 0 || propagated.updatedTracks > 0
        ? yield* store.deleteOrphanedCovers()
        : 0;
    const optimizableHashes = yield* store.listOptimizableCoverHashes(
      CoverVariants.CANONICAL_COVER_OPTIMIZE_MIN_BYTES,
      1000,
    );
    if (optimizableHashes.length > 0) {
      yield* Effect.forEach(
        optimizableHashes,
        (hash) =>
          Effect.gen(function* () {
            const cover = yield* store.getCover(hash);
            if (Option.isNone(cover)) return;
            const optimized = yield* Effect.promise(() =>
              CoverVariants.optimizeCanonicalCover(cover.value.data, cover.value.mimeType),
            );
            if (optimized.optimized) {
              yield* store.replaceCover({
                hash,
                mimeType: optimized.mimeType,
                data: optimized.data,
                sizeBytes: optimized.data.byteLength,
              });
              compactedCovers += 1;
            }
          }),
        { concurrency: 4, discard: true },
      );
    }
    if (prunedCovers > 0 || compactedCovers > 0) {
      yield* store.reclaimFreeSpace();
    }

    if (indexedTracks > 0 || removedTracks > 0) {
      yield* audioMuse.triggerAnalysis();
    }

    return ScanSummary.make({
      scannedFiles: files.length,
      indexedTracks: indexedTracks + propagated.updatedTracks,
      skippedUnchanged,
      removedTracks,
      lyricsIndexed,
      coversExtracted,
      syncCursor: SyncCursor.make(latestCursor),
    });
  }, scanError("LibraryScanner.scanNow"));

  const scanNow = () => scanSemaphore.withPermits(1)(scanNowInner());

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

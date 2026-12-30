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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as AudioMuseClient from "../library/AudioMuseClient.ts";
import * as CoverVariants from "../library/CoverVariants.ts";
import * as CoverStorage from "../library/CoverStorage.ts";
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

interface PathScanResult {
  readonly summary: ScanSummary;
  readonly trackIdsByPath: ReadonlyMap<string, TrackId>;
}

export class LibraryScanner extends Context.Service<
  LibraryScanner,
  {
    readonly scanNow: () => Effect.Effect<ScanSummary, LibraryScanError>;
    readonly scanPaths: (
      relativePaths: ReadonlyArray<string>,
    ) => Effect.Effect<PathScanResult, LibraryScanError>;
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

const SIDECAR_LYRICS_EXTENSIONS = new Set(LYRICS_SIDECARS.map((candidate) => candidate.ext));

const FOLDER_COVER_NAMES = new Set(
  FOLDER_COVER_CANDIDATES.map((candidate) => candidate.name.toLowerCase()),
);

const FFPROBE_BIN = process.env.GRACE_FFPROBE_BIN ?? "ffprobe";
const FFMPEG_BIN = process.env.GRACE_FFMPEG_BIN ?? "ffmpeg";
const FFPROBE_TIMEOUT_MS = 10_000;
const FFPROBE_MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_EMBEDDED_COVER_BYTES = 20 * 1024 * 1024;
const SCAN_STAT_CONCURRENCY = 8;
const SCAN_BATCH_SIZE = 256;

export interface ProbedTrackMetadata {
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

const resolveArtists = (
  primaryArtistTag: string | undefined,
  fallbackAlbumArtist: string | undefined,
): ReadonlyArray<string> =>
  FlacParser.normalizeArtists(
    primaryArtistTag !== undefined
      ? [primaryArtistTag]
      : fallbackAlbumArtist !== undefined
        ? [fallbackAlbumArtist]
        : [],
  );

const bitrateKbpsFromSize = (durationMs: number, sizeBytes: number): number | undefined =>
  durationMs > 0 ? Math.round((sizeBytes * 8) / durationMs) : undefined;

const makeProbedMetadata = (input: {
  readonly codec?: AudioCodec;
  readonly sampleRateHz: number | undefined;
  readonly bitDepth: number | undefined;
  readonly durationMs: number;
  readonly bitrateKbps: number | undefined;
  readonly title: string | undefined;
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
}): ProbedTrackMetadata => ({
  ...(input.codec !== undefined ? { codec: input.codec } : {}),
  sampleRateHz: input.sampleRateHz,
  bitDepth: input.bitDepth,
  durationMs: input.durationMs,
  bitrateKbps: input.bitrateKbps,
  title: input.title,
  artist: input.artists.length > 0 ? input.artists.join(", ") : undefined,
  artists: input.artists,
  album: input.album,
  trackNumber: input.trackNumber,
  discNumber: input.discNumber,
  replayGainTrackDb: input.replayGainTrackDb,
  replayGainAlbumDb: input.replayGainAlbumDb,
  replayGainTrackPeak: input.replayGainTrackPeak,
  replayGainAlbumPeak: input.replayGainAlbumPeak,
  embeddedLyrics: input.embeddedLyrics,
  picture: input.picture,
});

const collectNormalizedTags = (sources: ReadonlyArray<unknown>): Map<string, string> => {
  const tags = new Map<string, string>();
  for (const source of sources) {
    if (!Predicate.isObject(source)) continue;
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
  if (!Predicate.isObject(raw)) return undefined;
  const format = Predicate.isObject(raw.format) ? raw.format : undefined;
  const streams = Array.isArray(raw.streams) ? raw.streams : [];
  const audioStream = streams.find(
    (entry): entry is Record<string, unknown> =>
      Predicate.isObject(entry) && entry.codec_type === "audio",
  );
  if (format === undefined && audioStream === undefined) {
    return undefined;
  }

  const pictureStream = streams.find((entry): entry is Record<string, unknown> => {
    if (!Predicate.isObject(entry) || entry.codec_type !== "video") return false;
    const disp = Predicate.isObject(entry.disposition) ? entry.disposition : undefined;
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
  const artists = resolveArtists(primaryArtistTag, fallbackAlbumArtist);
  const formatDurationMs = parseDurationMs(format?.duration);
  const durationMs =
    formatDurationMs > 0 ? formatDurationMs : parseDurationMs(audioStream?.duration);

  return {
    meta: makeProbedMetadata({
      sampleRateHz: FlacParser.parsePositiveInt(audioStream?.sample_rate),
      bitDepth:
        FlacParser.parsePositiveInt(audioStream?.bits_per_raw_sample) ??
        FlacParser.parsePositiveInt(audioStream?.bits_per_sample),
      durationMs,
      bitrateKbps: parseBitrateKbps(format?.bit_rate) ?? parseBitrateKbps(audioStream?.bit_rate),
      title: tags.get("TITLE"),
      artists,
      album: tags.get("ALBUM"),
      trackNumber: FlacParser.parsePositiveInt(tags.get("TRACK") ?? tags.get("TRACKNUMBER")),
      discNumber: FlacParser.parsePositiveInt(tags.get("DISC") ?? tags.get("DISCNUMBER")),
      replayGainTrackDb: FlacParser.parseReplayGainDb(tags.get("REPLAYGAIN_TRACK_GAIN")),
      replayGainAlbumDb: FlacParser.parseReplayGainDb(tags.get("REPLAYGAIN_ALBUM_GAIN")),
      replayGainTrackPeak: FlacParser.parseFiniteFloat(tags.get("REPLAYGAIN_TRACK_PEAK")),
      replayGainAlbumPeak: FlacParser.parseFiniteFloat(tags.get("REPLAYGAIN_ALBUM_PEAK")),
      embeddedLyrics: findEmbeddedLyricsTag(tags),
      picture: undefined,
    }),
    attachedPic,
  };
};

const collectProcessOutput = <T>(
  bin: string,
  args: ReadonlyArray<string>,
  options: {
    readonly maxBytes: number;
    readonly overflow: "kill" | "truncate";
  },
  onComplete: (output: Buffer) => T | undefined,
): Promise<T | undefined> =>
  new Promise<T | undefined>((resolve) => {
    const child = NodeChildProcess.spawn(bin, args, {
      stdio: ["ignore", "pipe", "ignore"],
      timeout: FFPROBE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    let overflowed = false;
    let settled = false;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.stdout.on("data", (chunk: Uint8Array) => {
      if (overflowed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (options.overflow === "kill") {
        if (totalBytes + buf.byteLength > options.maxBytes) {
          overflowed = true;
          child.kill("SIGKILL");
          return;
        }
      } else if (totalBytes >= options.maxBytes) {
        return;
      }
      chunks.push(buf);
      totalBytes += buf.byteLength;
    });
    child.on("error", () => finish(undefined));
    child.on("close", (code, signal) => {
      if (code !== 0 || signal !== null || overflowed) {
        finish(undefined);
        return;
      }
      finish(onComplete(Buffer.concat(chunks)));
    });
  });

const extractAttachedPicture = (
  absPath: string,
  ref: AttachedPictureRef,
): Promise<FlacParser.EmbeddedPicture | undefined> =>
  CoverVariants.withFfprobePermit(() =>
    collectProcessOutput(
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
      { maxBytes: MAX_EMBEDDED_COVER_BYTES, overflow: "kill" },
      (output) =>
        output.byteLength === 0
          ? undefined
          : { mimeType: ref.mimeType, data: new Uint8Array(output) },
    ),
  );

const probeWithFfprobe = async (absPath: string): Promise<ProbedTrackMetadata | undefined> => {
  const probed = await CoverVariants.withFfprobePermit(() =>
    collectProcessOutput(
      FFPROBE_BIN,
      ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", absPath],
      { maxBytes: FFPROBE_MAX_OUTPUT_BYTES, overflow: "truncate" },
      (output) => {
        try {
          const parsed = JSON.parse(output.toString("utf8")) as unknown;
          return parseFfprobeJson(parsed);
        } catch {
          return undefined;
        }
      },
    ),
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
    if (Predicate.isObject(value) && !(value instanceof Mediabunny.RichImageData)) {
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
    const [audioTrack, tags] = await Promise.all([
      input.getPrimaryAudioTrack(),
      input.getMetadataTags(),
    ]);
    let durationSec = await input.getDurationFromMetadata();
    if (durationSec === null || !Number.isFinite(durationSec) || durationSec <= 0) {
      durationSec = await input.computeDuration();
    }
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
      durationMs > 0 && sizeBytes > 0 ? bitrateKbpsFromSize(durationMs, sizeBytes) : undefined;
    const embeddedLyrics = asNonEmptyString(tags.lyrics) ?? findEmbeddedLyricsTag(rawTags);
    const primaryArtistTag =
      rawTags.get("ARTISTS") ?? asNonEmptyString(tags.artist) ?? rawTags.get("ARTIST");
    const fallbackAlbumArtist =
      asNonEmptyString(tags.albumArtist) ??
      rawTags.get("ALBUMARTIST") ??
      rawTags.get("ALBUM_ARTIST");
    const artists = resolveArtists(primaryArtistTag, fallbackAlbumArtist);

    // In-place upgrades preserve the path (and track ID) across codec changes.
    const encoding = audioTrack && (await audioEncoding(audioTrack, absPath));
    return makeProbedMetadata({
      ...(encoding ? { codec: encoding.codec } : {}),
      sampleRateHz,
      bitDepth: encoding?.bitDepth,
      durationMs,
      bitrateKbps,
      title: asNonEmptyString(tags.title) ?? rawTags.get("TITLE"),
      artists,
      album: asNonEmptyString(tags.album) ?? rawTags.get("ALBUM"),
      trackNumber:
        FlacParser.parsePositiveInt(tags.trackNumber) ??
        FlacParser.parsePositiveInt(rawTags.get("TRACK") ?? rawTags.get("TRACKNUMBER")),
      discNumber:
        FlacParser.parsePositiveInt(tags.discNumber) ??
        FlacParser.parsePositiveInt(rawTags.get("DISC") ?? rawTags.get("DISCNUMBER")),
      replayGainTrackDb: FlacParser.parseReplayGainDb(rawTags.get("REPLAYGAIN_TRACK_GAIN")),
      replayGainAlbumDb: FlacParser.parseReplayGainDb(rawTags.get("REPLAYGAIN_ALBUM_GAIN")),
      replayGainTrackPeak: FlacParser.parseFiniteFloat(rawTags.get("REPLAYGAIN_TRACK_PEAK")),
      replayGainAlbumPeak: FlacParser.parseFiniteFloat(rawTags.get("REPLAYGAIN_ALBUM_PEAK")),
      embeddedLyrics,
      picture,
    });
  } catch {
    return undefined;
  } finally {
    input.dispose();
  }
};

export const mergeProbedFallback = (
  fast: ProbedTrackMetadata,
  fallback: ProbedTrackMetadata,
): ProbedTrackMetadata => ({
  ...fallback,
  ...fast,
  durationMs: fast.durationMs > 0 ? fast.durationMs : fallback.durationMs,
  bitrateKbps: fast.bitrateKbps ?? fallback.bitrateKbps,
  sampleRateHz: fast.sampleRateHz ?? fallback.sampleRateHz,
  bitDepth: fast.bitDepth ?? fallback.bitDepth,
  title: fast.title ?? fallback.title,
  artist: fast.artist ?? fallback.artist,
  artists: fast.artists.length > 0 ? fast.artists : fallback.artists,
  album: fast.album ?? fallback.album,
  trackNumber: fast.trackNumber ?? fallback.trackNumber,
  discNumber: fast.discNumber ?? fallback.discNumber,
  replayGainTrackDb: fast.replayGainTrackDb ?? fallback.replayGainTrackDb,
  replayGainAlbumDb: fast.replayGainAlbumDb ?? fallback.replayGainAlbumDb,
  replayGainTrackPeak: fast.replayGainTrackPeak ?? fallback.replayGainTrackPeak,
  replayGainAlbumPeak: fast.replayGainAlbumPeak ?? fallback.replayGainAlbumPeak,
  embeddedLyrics: fast.embeddedLyrics ?? fallback.embeddedLyrics,
  picture: fast.picture ?? fallback.picture,
});

const probeNonFlacTrack = async (
  absPath: string,
  sizeBytes: number,
): Promise<ProbedTrackMetadata | undefined> => {
  const fast = await probeWithMediabunny(absPath, sizeBytes);
  if (fast !== undefined && fast.durationMs > 0) return fast;
  const fallback = await probeWithFfprobe(absPath);
  if (fallback === undefined) return fast;
  return fast === undefined ? fallback : mergeProbedFallback(fast, fallback);
};

const sha256Hex = (data: string | Uint8Array): string =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");

const FP_EMBEDDED_NO_SIDECAR = `v8:e1:${sha256Hex("sidecar:none\0folder:none\0embedded:present")}`;
const FP_NO_EMBEDDED_NO_ASSETS = `v8:e0:${sha256Hex("sidecar:none\0folder:none\0embedded:none")}`;

export interface FingerprintSidecarInput {
  readonly format: LyricsFormat;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
}

export interface FingerprintFolderInput {
  readonly mimeType: string;
  readonly mtimeMs: number;
  readonly sizeBytes: number;
}

export const buildSourceFingerprint = (
  sidecarStat: Option.Option<FingerprintSidecarInput>,
  folderStat: Option.Option<FingerprintFolderInput>,
  hasEmbeddedPicture: boolean,
  folderFingerprintCache?: Map<string, string>,
): string => {
  const hasSidecar = Option.isSome(sidecarStat);
  const hasFolder = !hasEmbeddedPicture && Option.isSome(folderStat);
  if (!hasSidecar && !hasFolder) {
    return hasEmbeddedPicture ? FP_EMBEDDED_NO_SIDECAR : FP_NO_EMBEDDED_NO_ASSETS;
  }
  if (!hasSidecar && hasFolder && folderFingerprintCache !== undefined) {
    const folder = folderStat.value;
    const cacheKey = `${hasEmbeddedPicture ? 1 : 0}:${folder.mimeType}:${folder.mtimeMs}:${folder.sizeBytes}`;
    const cached = folderFingerprintCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const digest = sha256Hex(
      `sidecar:none\0folder:${folder.mimeType}:${folder.mtimeMs}:${folder.sizeBytes}\0embedded:none`,
    );
    const fingerprint = `v8:e0:${digest}`;
    folderFingerprintCache.set(cacheKey, fingerprint);
    return fingerprint;
  }
  const sidecarPart = hasSidecar
    ? `sidecar:${sidecarStat.value.format}:${sidecarStat.value.mtimeMs}:${sidecarStat.value.sizeBytes}`
    : "sidecar:none";
  const folderPart = hasFolder
    ? `folder:${folderStat.value.mimeType}:${folderStat.value.mtimeMs}:${folderStat.value.sizeBytes}`
    : "folder:none";
  const embeddedPart = hasEmbeddedPicture ? "embedded:present" : "embedded:none";
  const digest = sha256Hex([sidecarPart, folderPart, embeddedPart].join("\0"));
  return `v8:${hasEmbeddedPicture ? "e1" : "e0"}:${digest}`;
};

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

const readFlacMetadataBlocks = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  absPath: string,
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(absPath, { flag: "r" });
      const magic = yield* readExact(file, 4);
      if (!FlacParser.isFlacMagic(magic)) {
        return undefined;
      }

      const blocks: Array<FlacParser.FlacMetadataBlock> = [];
      let seenPicture = false;

      while (true) {
        const headerBytes = yield* readExact(file, 4);
        const header = FlacParser.readFlacBlockHeader(headerBytes, 0);
        if (header === undefined) break;
        const { blockType, blockLength, isLast } = header;

        const shouldKeep = blockType === 0 || blockType === 4 || (blockType === 6 && !seenPicture);

        if (shouldKeep) {
          const payload = blockLength > 0 ? yield* readExact(file, blockLength) : new Uint8Array(0);
          if (payload.length < blockLength) break;
          blocks.push({ blockType, payload });
          if (blockType === 6) seenPicture = true;
        } else if (blockLength > 0) {
          yield* file.seek(BigInt(blockLength), "current");
        }

        if (isLast) break;
      }

      return blocks.length === 0 ? undefined : blocks;
    }),
  );
});

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const deferCoverOptimization = config.deferCoverOptimization !== false;
  const coverOptimizationDisabled = config.coverOptimizationDisabled === true;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* LibraryStore.LibraryStore;
  const audioMuse = yield* AudioMuseClient.AudioMuseClient;

  interface WalkedFileStat {
    readonly absPath: string;
    readonly mtimeMs: number;
    readonly sizeBytes: number;
  }

  interface SidecarStat {
    readonly path: string;
    readonly format: LyricsFormat;
    readonly mtimeMs: number;
    readonly sizeBytes: number;
  }

  interface FolderCoverStat {
    readonly path: string;
    readonly mimeType: string;
    readonly mtimeMs: number;
    readonly sizeBytes: number;
  }

  interface CollectedAudioFile {
    readonly absPath: string;
    readonly relPath: string;
    readonly codec: AudioCodec;
    readonly mtimeMs: number;
    readonly sizeBytes: number;
  }

  const collectLibraryFiles = Effect.fn("LibraryScanner.collectAudioFiles")(function* (
    rootDir: string,
    startDir: string = rootDir,
  ) {
    const filesByDir = new Map<string, Map<string, WalkedFileStat>>();
    const found: Array<CollectedAudioFile> = [];

    const exists = yield* fs.exists(startDir);
    if (!exists) {
      return { files: found, filesByDir };
    }

    const isWithinRoot = (candidate: string, base: string): boolean => {
      const rel = path.relative(base, candidate);
      return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    };
    const rootReal = yield* fs
      .realPath(rootDir)
      .pipe(Effect.orElseSucceed(() => path.resolve(rootDir)));
    const startReal = yield* fs
      .realPath(startDir)
      .pipe(Effect.orElseSucceed(() => path.resolve(startDir)));
    const visitedDirs = new Set<string>([startReal]);
    const stack: Array<string> = [startDir];

    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) break;
      const entries = yield* fs
        .readDirectory(current)
        .pipe(Effect.orElseSucceed((): Array<string> => []));
      const visibleEntries = entries.filter((entry) => !entry.startsWith("."));
      const entryStats = yield* Effect.forEach(
        visibleEntries,
        (entry) => {
          const abs = path.join(current, entry);
          return fs.stat(abs).pipe(
            Effect.map((info) => ({ entry, abs, info })),
            Effect.orElseSucceed(() => null),
          );
        },
        { concurrency: SCAN_STAT_CONCURRENCY },
      );
      const dirMap = new Map<string, WalkedFileStat>();
      filesByDir.set(current, dirMap);

      for (const item of entryStats) {
        if (item === null) continue;
        const { entry, abs, info } = item;
        if (info.type === "Directory") {
          const dirReal = yield* fs.realPath(abs).pipe(Effect.orElseSucceed(() => null));
          if (dirReal === null || !isWithinRoot(dirReal, rootReal) || visitedDirs.has(dirReal)) {
            continue;
          }
          visitedDirs.add(dirReal);
          stack.push(abs);
          continue;
        }
        if (info.type !== "File") continue;
        const fileReal = yield* fs.realPath(abs).pipe(Effect.orElseSucceed(() => null));
        if (fileReal === null || !isWithinRoot(fileReal, rootReal)) continue;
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
      return Option.none<SidecarStat>();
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
    return Option.none<SidecarStat>();
  };

  const lookupFolderCover = (
    filesByDir: ReadonlyMap<string, ReadonlyMap<string, WalkedFileStat>>,
    dirPath: string,
  ) => {
    const dirMap = filesByDir.get(dirPath);
    if (dirMap === undefined) {
      return Option.none<FolderCoverStat>();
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
    return Option.none<FolderCoverStat>();
  };

  const scanSemaphore = yield* Semaphore.make(1);

  // Untraced helper: called inside LibraryScanner.scanNow and LibraryScanner.scanPaths spans.
  const readDirectoryMap = Effect.fnUntraced(function* (
    dirPath: string,
    relevantNames?: ReadonlySet<string>,
  ) {
    const dirMap = new Map<string, WalkedFileStat>();
    const entries = yield* fs.readDirectory(dirPath);
    const visibleEntries = entries.filter(
      (entry) =>
        !entry.startsWith(".") && (relevantNames === undefined || relevantNames.has(entry)),
    );
    const entryStats = yield* Effect.forEach(
      visibleEntries,
      (entry) => {
        const abs = path.join(dirPath, entry);
        return fs.stat(abs).pipe(Effect.map((info) => ({ entry, abs, info })));
      },
      { concurrency: SCAN_STAT_CONCURRENCY },
    );
    for (const { entry, abs, info } of entryStats) {
      if (info.type !== "File") continue;
      dirMap.set(entry, {
        absPath: abs,
        mtimeMs: toMillis(info.mtime),
        sizeBytes: Number(info.size),
      });
    }
    return dirMap;
  });

  const toCollectedAudioFile = (
    rootDir: string,
    absPath: string,
    mtimeMs: number,
    sizeBytes: number,
  ): CollectedAudioFile | undefined => {
    const codec = AUDIO_EXTENSIONS.get(path.extname(absPath).toLowerCase());
    if (codec === undefined) return undefined;
    return {
      absPath,
      relPath: path.relative(rootDir, absPath).replaceAll("\\", "/"),
      codec,
      mtimeMs,
      sizeBytes,
    };
  };

  // Untraced helper: called inside LibraryScanner.scanNow and LibraryScanner.scanPaths spans.
  const indexCollectedFiles = Effect.fnUntraced(function* (input: {
    readonly files: ReadonlyArray<CollectedAudioFile>;
    readonly filesByDir: ReadonlyMap<string, ReadonlyMap<string, WalkedFileStat>>;
    readonly existingByPath: ReadonlyMap<string, LibraryStore.TrackIndexEntry>;
    readonly now: number;
    readonly initialCursor: number;
    readonly collectTrackIds: boolean;
    readonly existingCoverHashes?: ReadonlyMap<string, string | undefined>;
  }) {
    const ignoredPaths = yield* store.listIgnoredTrackPaths();
    const files = input.files.filter((file) => !ignoredPaths.has(file.relPath));
    const { filesByDir, existingByPath, now } = input;
    const folderCoverStatCache = new Map<string, Option.Option<FolderCoverStat>>();
    const folderCoverHashCache = new Map<string, string | null>();
    const folderFingerprintCache = new Map<string, string>();
    const knownCoverHashes = new Map<string, string>();
    const trackIdsByPath = new Map<string, TrackId>();

    const getFolderCoverStat = (dirPath: string) => {
      const cached = folderCoverStatCache.get(dirPath);
      if (cached !== undefined) return cached;
      const resolved = lookupFolderCover(filesByDir, dirPath);
      folderCoverStatCache.set(dirPath, resolved);
      return resolved;
    };

    const coverSemaphore = yield* Semaphore.make(4);
    const coverJobs = new Map<string, Deferred.Deferred<string, LibraryStore.LibraryStoreError>>();
    // Per-row helper already covered by the enclosing LibraryScanner.scanNow span.
    const storeCover = Effect.fnUntraced(function* (
      sourceHash: string,
      data: Uint8Array,
      mimeType: string,
    ) {
      const known = knownCoverHashes.get(sourceHash);
      if (known !== undefined) return known;
      const inFlight = coverJobs.get(sourceHash);
      if (inFlight !== undefined) {
        return yield* Deferred.await(inFlight);
      }
      const job = Deferred.makeUnsafe<string, LibraryStore.LibraryStoreError>();
      coverJobs.set(sourceHash, job);
      const work = Effect.gen(function* () {
        const effectiveHash = yield* coverSemaphore.withPermits(1)(
          CoverStorage.storeCanonicalCoverFromSource(store, data, mimeType, {
            deferOptimization: deferCoverOptimization,
            optimizationDisabled: coverOptimizationDisabled,
          }),
        );
        knownCoverHashes.set(sourceHash, effectiveHash);
        return effectiveHash;
      });
      yield* work.pipe(Effect.onExit((exit) => Deferred.done(job, exit).pipe(Effect.asVoid)));
      return yield* Deferred.await(job);
    });

    let indexedTracks = 0;
    let skippedUnchanged = 0;
    let lyricsIndexed = 0;
    let coversExtracted = 0;
    let coversChanged = false;
    let newTracks = 0;
    let latestCursor = input.initialCursor;

    const filesToIndex: Array<{
      readonly file: CollectedAudioFile;
      readonly sidecarStat: ReturnType<typeof lookupSidecarLyrics>;
    }> = [];

    for (const file of files) {
      if (input.collectTrackIds) {
        const existingEntry = existingByPath.get(file.relPath);
        trackIdsByPath.set(file.relPath, existingEntry?.id ?? deterministicTrackId(file.relPath));
      }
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
        const embeddedPrefix = "v8:e1:";
        const noEmbeddedPrefix = "v8:e0:";
        if (existing.sourceFingerprint.startsWith(embeddedPrefix)) {
          expectedFingerprint = buildSourceFingerprint(
            sidecarStat,
            Option.none(),
            true,
            folderFingerprintCache,
          );
        } else if (existing.sourceFingerprint.startsWith(noEmbeddedPrefix)) {
          const folderStat = getFolderCoverStat(dirPath);
          expectedFingerprint = buildSourceFingerprint(
            sidecarStat,
            folderStat,
            false,
            folderFingerprintCache,
          );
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
            const flacBlocks = yield* readFlacMetadataBlocks(fs, file.absPath);
            const flacMeta =
              flacBlocks !== undefined
                ? FlacParser.parseFlacMetadataFromBlocks(flacBlocks)
                : undefined;
            if (flacMeta !== undefined) {
              meta = {
                ...flacMeta,
                bitrateKbps: bitrateKbpsFromSize(flacMeta.durationMs, file.sizeBytes),
              };
            }
          } else {
            meta = yield* Effect.promise(() => probeNonFlacTrack(file.absPath, file.sizeBytes));
          }

          let coverHash: string | undefined;
          let hasEmbeddedPicture = false;
          if (meta?.picture !== undefined) {
            const picture = meta.picture;
            const sourceHash = sha256Hex(picture.data).slice(0, 24);
            coverHash = yield* storeCover(sourceHash, picture.data, picture.mimeType);
            hasEmbeddedPicture = true;
            coversExtracted += 1;
            meta = { ...meta, picture: undefined };
          }

          const sidecarContent = Option.isSome(sidecarStat)
            ? yield* fs.readFileString(sidecarStat.value.path)
            : undefined;

          return { file, sidecarStat, meta, sidecarContent, coverHash, hasEmbeddedPicture };
        }),
        { concurrency: SCAN_STAT_CONCURRENCY },
      );

      const batchItems: Array<LibraryStore.BatchTrackUpsertItem> = [];
      for (let i = 0; i < probedEntries.length; i += 1) {
        const entry = probedEntries[i];
        if (entry === undefined) continue;
        const {
          file,
          sidecarStat,
          meta,
          sidecarContent,
          coverHash: embeddedCoverHash,
          hasEmbeddedPicture,
        } = entry;
        const { mtimeMs, sizeBytes } = file;
        const dirPath = path.dirname(file.absPath);
        let coverHash = embeddedCoverHash;
        if (!hasEmbeddedPicture) {
          let cached = folderCoverHashCache.get(dirPath);
          if (cached === undefined) {
            const folderStat = getFolderCoverStat(dirPath);
            if (Option.isSome(folderStat)) {
              const folderData = yield* fs.readFile(folderStat.value.path);
              if (folderData.length > 0) {
                const sourceHash = sha256Hex(folderData).slice(0, 24);
                cached = yield* storeCover(sourceHash, folderData, folderStat.value.mimeType);
                coversExtracted += 1;
              } else {
                cached = null;
              }
            } else {
              cached = null;
            }
            folderCoverHashCache.set(dirPath, cached);
          }
          coverHash = cached ?? undefined;
        }
        const folderStat = hasEmbeddedPicture ? Option.none() : getFolderCoverStat(dirPath);
        const sourceFingerprint = buildSourceFingerprint(
          sidecarStat,
          folderStat,
          hasEmbeddedPicture,
          folderFingerprintCache,
        );

        const trackId = deterministicTrackId(file.relPath);
        const baseTitle = path.basename(file.relPath, path.extname(file.relPath));
        const parentDirName = path.basename(dirPath);
        const trackArtists =
          meta?.artists !== undefined && meta.artists.length > 0
            ? meta.artists
            : FlacParser.normalizeArtists([meta?.artist ?? "Unknown Artist"]);
        const displayTitle = meta?.title ?? baseTitle;
        const displayArtist = trackArtists.join(", ");
        const lyricsOptions = {
          title: displayTitle,
          artist: meta?.artist ?? displayArtist,
          artists: trackArtists,
        };

        let parsedLyrics:
          | {
              readonly format: LyricsFormat;
              readonly doc: ReturnType<typeof LyricsParser.parseLyricsByFormat>;
            }
          | undefined;
        let lyricsMtimeMs = mtimeMs;

        if (Option.isSome(sidecarStat) && sidecarContent !== undefined) {
          const format = sidecarStat.value.format;
          parsedLyrics = {
            format,
            doc: LyricsParser.parseLyricsByFormat(trackId, format, sidecarContent, lyricsOptions),
          };
          lyricsMtimeMs = sidecarStat.value.mtimeMs;
        } else if (meta?.embeddedLyrics !== undefined) {
          const format = LyricsParser.detectLyricsFormat(meta.embeddedLyrics);
          parsedLyrics = {
            format,
            doc: LyricsParser.parseLyricsByFormat(
              trackId,
              format,
              meta.embeddedLyrics,
              lyricsOptions,
            ),
          };
        }

        const lyrics =
          parsedLyrics !== undefined && parsedLyrics.doc.lines.length > 0
            ? parsedLyrics
            : undefined;
        const hasLyrics = lyrics !== undefined;
        const bitrateKbps =
          meta?.bitrateKbps ??
          (meta !== undefined ? bitrateKbpsFromSize(meta.durationMs, sizeBytes) : undefined);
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
          artists: [...trackArtists],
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
          ...(lyrics !== undefined ? { lyricsFormat: lyrics.format } : {}),
          ...(coverHash !== undefined ? { coverHash } : {}),
          updatedAtMs: now,
          audioUpdatedAtMs,
        });

        const oldCoverHash =
          existing !== undefined && input.existingCoverHashes !== undefined
            ? input.existingCoverHashes.get(existing.id)
            : undefined;
        if (track.coverHash !== oldCoverHash) {
          coversChanged = true;
        }
        if (existing === undefined) {
          newTracks += 1;
        }

        batchItems.push({
          input: {
            track,
            filePath: file.relPath,
            mtimeMs,
            sourceFingerprint,
          },
          ...(lyrics !== undefined
            ? { lyrics: { doc: lyrics.doc, sourceMtimeMs: lyricsMtimeMs } }
            : {}),
        });
        indexedTracks += 1;
        if (lyrics !== undefined) {
          lyricsIndexed += 1;
        }
      }

      if (batchItems.length > 0) {
        latestCursor = yield* store.upsertTrackBatch(batchItems);
      }
    }

    return {
      indexedTracks,
      skippedUnchanged,
      lyricsIndexed,
      coversExtracted,
      coversChanged,
      newTracks,
      cursor: latestCursor,
      trackIdsByPath,
    };
  });

  const scanNowInner = Effect.fn("LibraryScanner.scanNow")(function* () {
    const rootDir = path.resolve(config.musicDir);
    const { files, filesByDir } = yield* collectLibraryFiles(rootDir);
    const existingIndex = yield* store.listTrackIndex();
    const existingByPath = new Map(existingIndex.map((entry) => [entry.filePath, entry]));
    const seenPaths = new Set(files.map((file) => file.relPath));
    const initialCursor = yield* store.getGlobalSyncCursor();
    const now = yield* Clock.currentTimeMillis;

    const indexed = yield* indexCollectedFiles({
      files,
      filesByDir,
      existingByPath,
      now,
      initialCursor,
      collectTrackIds: false,
    });
    let latestCursor = indexed.cursor;
    const { indexedTracks, skippedUnchanged, lyricsIndexed, coversExtracted } = indexed;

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

    const prunedCovers =
      indexedTracks > 0 || removedTracks > 0 || propagated.updatedTracks > 0
        ? yield* store.deleteOrphanedCovers()
        : 0;
    if (prunedCovers > 0) {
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

  const normalizeLibraryRelativePath = (rootDir: string, rawPath: string): string | undefined => {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) return undefined;
    const slashed = trimmed.replaceAll("\\", "/");
    if (slashed.startsWith("/") || path.isAbsolute(slashed) || /^[A-Za-z]:\//u.test(slashed)) {
      return undefined;
    }
    const normalized = path.normalize(slashed).replaceAll("\\", "/");
    if (
      normalized.length === 0 ||
      normalized === "." ||
      normalized === ".." ||
      normalized.startsWith("../") ||
      normalized.split("/").some((segment) => segment.startsWith("."))
    ) {
      return undefined;
    }
    const absPath = path.resolve(rootDir, normalized);
    const relative = path.relative(rootDir, absPath).replaceAll("\\", "/");
    if (
      relative.length === 0 ||
      relative === ".." ||
      relative.startsWith("../") ||
      path.isAbsolute(relative)
    ) {
      return undefined;
    }
    return relative;
  };

  const scanPathsInner = Effect.fn("LibraryScanner.scanPaths")(function* (
    relativePaths: ReadonlyArray<string>,
  ) {
    const rootDir = path.resolve(config.musicDir);
    const normalizedPaths: Array<string> = [];
    const seenNormalized = new Set<string>();
    for (const rawPath of relativePaths) {
      const normalized = normalizeLibraryRelativePath(rootDir, rawPath);
      if (normalized === undefined || seenNormalized.has(normalized)) continue;
      seenNormalized.add(normalized);
      normalizedPaths.push(normalized);
    }

    const initialCursor = yield* store.getGlobalSyncCursor();
    if (normalizedPaths.length === 0) {
      return {
        summary: ScanSummary.make({
          scannedFiles: 0,
          indexedTracks: 0,
          skippedUnchanged: 0,
          removedTracks: 0,
          lyricsIndexed: 0,
          coversExtracted: 0,
          syncCursor: SyncCursor.make(initialCursor),
        }),
        trackIdsByPath: new Map<string, TrackId>(),
      };
    }

    const now = yield* Clock.currentTimeMillis;
    const audioFiles = new Map<string, CollectedAudioFile>();
    const filesByDir = new Map<string, Map<string, WalkedFileStat>>();
    const pendingAudioDirs = new Map<string, Set<string>>();
    const existingByPath = new Map<string, LibraryStore.TrackIndexEntry>();
    const removedIds = new Set<TrackId>();
    const loadedPrefixes = new Set<string>();
    const checkedExactPaths = new Set<string>();
    let folderCoverTouched = false;
    let hasFullDirEvent = false;

    // Untraced helper: called inside LibraryScanner.scanPaths span.
    const loadPrefix = Effect.fnUntraced(function* (prefix: string) {
      if (prefix.length === 0 || loadedPrefixes.has(prefix)) return;
      loadedPrefixes.add(prefix);
      const rows = yield* store.listTrackIndexByFilePathPrefix(prefix);
      for (const row of rows) {
        existingByPath.set(row.filePath, row);
      }
    });

    // Untraced helper: called inside LibraryScanner.scanPaths span.
    const ensureExactExisting = Effect.fnUntraced(function* (relPath: string) {
      if (checkedExactPaths.has(relPath) || existingByPath.has(relPath)) return;
      for (const prefix of loadedPrefixes) {
        if (prefix.length > 0 && relPath.startsWith(prefix)) return;
      }
      checkedExactPaths.add(relPath);
      const row = yield* store.getTrackIndexByFilePath(relPath);
      if (Option.isSome(row)) {
        existingByPath.set(relPath, row.value);
      }
    });

    const addAudioFile = (file: CollectedAudioFile) => {
      if (!audioFiles.has(file.relPath)) {
        audioFiles.set(file.relPath, file);
      }
    };

    // Untraced helper: called inside LibraryScanner.scanPaths span.
    const loadDirAudioFiles = Effect.fnUntraced(function* (
      dirAbsPath: string,
      options?: { readonly stem?: string },
    ) {
      const exists = yield* fs.exists(dirAbsPath);
      if (!exists) return [] as Array<string>;
      const dirMap = yield* readDirectoryMap(dirAbsPath).pipe(
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(new Map<string, WalkedFileStat>())
              : Effect.fail(error),
        }),
      );
      filesByDir.set(dirAbsPath, dirMap);
      const added: Array<string> = [];
      for (const [entry, stat] of dirMap.entries()) {
        const ext = path.extname(entry).toLowerCase();
        if (!AUDIO_EXTENSIONS.has(ext)) continue;
        if (options?.stem !== undefined) {
          const entryStem = entry.slice(0, entry.length - ext.length);
          if (entryStem !== options.stem) continue;
        }
        const file = toCollectedAudioFile(rootDir, stat.absPath, stat.mtimeMs, stat.sizeBytes);
        if (file !== undefined) {
          addAudioFile(file);
          added.push(file.relPath);
        }
      }
      return added;
    });

    // Untraced helper: called inside LibraryScanner.scanPaths span.
    const loadExistingForDirectory = Effect.fnUntraced(function* (
      dirRelPath: string,
      audioRelPaths: ReadonlyArray<string>,
    ) {
      if (audioRelPaths.length === 0) return;
      if (dirRelPath === "." || dirRelPath.length === 0) {
        for (const relPath of audioRelPaths) {
          yield* ensureExactExisting(relPath);
        }
        return;
      }
      yield* loadPrefix(`${dirRelPath}/`);
    });

    for (const relPath of normalizedPaths) {
      const absPath = path.resolve(rootDir, relPath);
      const infoOpt = yield* fs.stat(absPath).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound" ? Effect.succeedNone : Effect.fail(error),
        }),
      );

      if (Option.isNone(infoOpt)) {
        const exact = yield* store.getTrackIndexByFilePath(relPath);
        if (Option.isSome(exact)) {
          removedIds.add(exact.value.id);
        }
        const prefixRows = yield* store.listTrackIndexByFilePathPrefix(`${relPath}/`);
        for (const row of prefixRows) {
          removedIds.add(row.id);
        }

        const baseName = path.basename(relPath);
        const ext = path.extname(baseName).toLowerCase();
        if (SIDECAR_LYRICS_EXTENSIONS.has(ext)) {
          hasFullDirEvent = true;
          const dirAbs = path.dirname(absPath);
          const dirRel = path.relative(rootDir, dirAbs).replaceAll("\\", "/") || ".";
          const stem = baseName.slice(0, baseName.length - ext.length);
          const added = yield* loadDirAudioFiles(dirAbs, { stem });
          yield* loadExistingForDirectory(dirRel, added);
        } else if (FOLDER_COVER_NAMES.has(baseName.toLowerCase())) {
          hasFullDirEvent = true;
          folderCoverTouched = true;
          const dirAbs = path.dirname(absPath);
          const dirRel = path.relative(rootDir, dirAbs).replaceAll("\\", "/") || ".";
          const added = yield* loadDirAudioFiles(dirAbs);
          yield* loadExistingForDirectory(dirRel, added);
        }
        continue;
      }

      const info = infoOpt.value;
      if (info.type === "Directory") {
        hasFullDirEvent = true;
        const walked = yield* collectLibraryFiles(rootDir, absPath);
        for (const [dirPath, dirMap] of walked.filesByDir.entries()) {
          filesByDir.set(dirPath, dirMap);
        }
        const walkedPaths = new Set<string>();
        for (const file of walked.files) {
          addAudioFile(file);
          walkedPaths.add(file.relPath);
        }
        const prefix = `${relPath}/`;
        yield* loadPrefix(prefix);
        for (const row of existingByPath.values()) {
          if (
            row.filePath.startsWith(prefix) &&
            !row.filePath.startsWith("youtube://") &&
            !walkedPaths.has(row.filePath)
          ) {
            removedIds.add(row.id);
          }
        }
        continue;
      }

      if (info.type !== "File") continue;
      const baseName = path.basename(relPath);
      const ext = path.extname(baseName).toLowerCase();
      const dirAbs = path.dirname(absPath);
      const dirRel = path.relative(rootDir, dirAbs).replaceAll("\\", "/") || ".";

      if (FOLDER_COVER_NAMES.has(baseName.toLowerCase())) {
        hasFullDirEvent = true;
        folderCoverTouched = true;
        const added = yield* loadDirAudioFiles(dirAbs);
        yield* loadExistingForDirectory(dirRel, added);
        continue;
      }

      if (SIDECAR_LYRICS_EXTENSIONS.has(ext)) {
        hasFullDirEvent = true;
        const stem = baseName.slice(0, baseName.length - ext.length);
        const added = yield* loadDirAudioFiles(dirAbs, { stem });
        yield* loadExistingForDirectory(dirRel, added);
        continue;
      }

      const codec = AUDIO_EXTENSIONS.get(ext);
      if (codec !== undefined) {
        const file = toCollectedAudioFile(
          rootDir,
          absPath,
          toMillis(info.mtime),
          Number(info.size),
        );
        if (file !== undefined) {
          addAudioFile(file);
          let stems = pendingAudioDirs.get(dirAbs);
          if (stems === undefined) {
            stems = new Set<string>();
            pendingAudioDirs.set(dirAbs, stems);
          }
          stems.add(baseName.slice(0, baseName.length - ext.length));
          yield* ensureExactExisting(file.relPath);
        }
      }
    }

    if (audioFiles.size === 0 && removedIds.size === 0) {
      return {
        summary: ScanSummary.make({
          scannedFiles: 0,
          indexedTracks: 0,
          skippedUnchanged: 0,
          removedTracks: 0,
          lyricsIndexed: 0,
          coversExtracted: 0,
          syncCursor: SyncCursor.make(initialCursor),
        }),
        trackIdsByPath: new Map<string, TrackId>(),
      };
    }

    // Read each affected audio parent directory once immediately before indexing.
    // On audio-only batches, stat only sidecar and folder-cover candidates that
    // lookupSidecarLyrics and lookupFolderCover inspect.
    for (const [dirAbs, stems] of pendingAudioDirs.entries()) {
      if (filesByDir.has(dirAbs)) continue;
      let relevantNames: ReadonlySet<string> | undefined;
      if (!hasFullDirEvent) {
        const candidates = new Set<string>();
        for (const cover of FOLDER_COVER_CANDIDATES) {
          candidates.add(cover.name);
        }
        for (const stem of stems) {
          for (const sidecar of LYRICS_SIDECARS) {
            candidates.add(`${stem}${sidecar.ext}`);
          }
        }
        relevantNames = candidates;
      }
      const dirMap = yield* readDirectoryMap(dirAbs, relevantNames).pipe(
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(new Map<string, WalkedFileStat>())
              : Effect.fail(error),
        }),
      );
      filesByDir.set(dirAbs, dirMap);
    }

    for (const relPath of audioFiles.keys()) {
      yield* ensureExactExisting(relPath);
    }

    const existingCoverHashes = new Map<string, string | undefined>();
    if (existingByPath.size > 0) {
      const ids = [...new Set([...existingByPath.values()].map((entry) => entry.id))];
      const tracks = yield* store.getTracksByIds(ids);
      for (const track of tracks) {
        existingCoverHashes.set(track.id, track.coverHash);
      }
    }

    const files = [...audioFiles.values()].sort((left, right) =>
      left.relPath.localeCompare(right.relPath),
    );
    const indexed = yield* indexCollectedFiles({
      files,
      filesByDir,
      existingByPath,
      now,
      initialCursor,
      collectTrackIds: true,
      existingCoverHashes,
    });
    let latestCursor = indexed.cursor;

    const removedTracks = removedIds.size;
    if (removedTracks > 0) {
      latestCursor = yield* store.removeTrackBatch([...removedIds]);
    }

    const needsPropagation =
      indexed.coversChanged || indexed.newTracks > 0 || removedTracks > 0 || folderCoverTouched;
    const propagated = needsPropagation
      ? yield* store.propagateAlbumCovers()
      : { updatedTracks: 0, cursor: SyncCursor.make(latestCursor) };
    if (propagated.updatedTracks > 0) {
      latestCursor = propagated.cursor;
    }

    const coversTouched =
      indexed.coversChanged ||
      folderCoverTouched ||
      removedTracks > 0 ||
      propagated.updatedTracks > 0;
    const prunedCovers = coversTouched ? yield* store.deleteOrphanedCovers() : 0;
    if (prunedCovers > 0) {
      yield* store.reclaimFreeSpace();
    }

    if (indexed.indexedTracks > 0 || removedTracks > 0) {
      yield* audioMuse.triggerAnalysis();
    }

    return {
      summary: ScanSummary.make({
        scannedFiles: files.length,
        indexedTracks: indexed.indexedTracks + propagated.updatedTracks,
        skippedUnchanged: indexed.skippedUnchanged,
        removedTracks,
        lyricsIndexed: indexed.lyricsIndexed,
        coversExtracted: indexed.coversExtracted,
        syncCursor: SyncCursor.make(latestCursor),
      }),
      trackIdsByPath: indexed.trackIdsByPath,
    };
  }, scanError("LibraryScanner.scanPaths"));

  const scanNow = () => scanSemaphore.withPermits(1)(scanNowInner());
  const scanPaths = (relativePaths: ReadonlyArray<string>) =>
    scanSemaphore.withPermits(1)(scanPathsInner(relativePaths));

  const worker = yield* DrainableWorker.makeDrainableWorker((_trigger: "scan") =>
    scanNow().pipe(Effect.asVoid),
  );

  const enqueueScan = Effect.fn("LibraryScanner.enqueueScan")(function* () {
    return yield* worker.enqueue("scan");
  });

  return LibraryScanner.of({
    scanNow,
    scanPaths,
    enqueueScan,
    drain: worker.drain,
  });
});

export const layer = Layer.effect(LibraryScanner, make);

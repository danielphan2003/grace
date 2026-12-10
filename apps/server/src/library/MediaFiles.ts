import type { AudioCodec } from "@grace/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as HttpConditional from "../http/HttpConditional.ts";

class MediaFileNotFoundError extends Schema.TaggedError<MediaFileNotFoundError>()(
  "MediaFileNotFoundError",
  {
    path: Schema.String,
  },
) {
  override get message(): string {
    return "Requested media file could not be found.";
  }
}

class MediaFilePathViolationError extends Schema.TaggedError<MediaFilePathViolationError>()(
  "MediaFilePathViolationError",
  {
    path: Schema.String,
  },
) {
  override get message(): string {
    return "Requested media path resolves outside the configured music directory.";
  }
}

class MediaFileRangeError extends Schema.TaggedError<MediaFileRangeError>()("MediaFileRangeError", {
  sizeBytes: Schema.Int,
}) {
  override get message(): string {
    return "Requested byte range cannot be satisfied.";
  }
}

class MediaFileReadError extends Schema.TaggedError<MediaFileReadError>()("MediaFileReadError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to read media file.";
  }
}

export type MediaFileError =
  | MediaFileNotFoundError
  | MediaFilePathViolationError
  | MediaFileRangeError
  | MediaFileReadError;

export interface ByteRange {
  readonly start: number;
  readonly end: number;
}

const parseByteRange = (
  header: string | undefined,
  sizeBytes: number,
): ByteRange | "invalid" | undefined => {
  if (header === undefined || header.trim().length === 0) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header.trim());
  if (match === null) return "invalid";
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart.length === 0 && rawEnd.length === 0) return "invalid";
  if (sizeBytes <= 0) return "invalid";

  if (rawStart.length === 0) {
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return "invalid";
    const start = Math.max(0, sizeBytes - suffixLength);
    return { start, end: sizeBytes - 1 };
  }

  const start = Number.parseInt(rawStart, 10);
  const end =
    rawEnd.length === 0 ? sizeBytes - 1 : Math.min(sizeBytes - 1, Number.parseInt(rawEnd, 10));
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start > end ||
    start >= sizeBytes
  ) {
    return "invalid";
  }
  return { start, end };
};

const CODEC_MIME: Readonly<Record<AudioCodec, string>> = {
  flac: "audio/flac",
  opus: "audio/ogg",
  aac: "audio/mp4",
  mp3: "audio/mpeg",
  alac: "audio/mp4",
  wav: "audio/wav",
};

interface BunLikeFile {
  slice(start?: number, end?: number): Blob;
  stream(): ReadableStream<Uint8Array>;
}

interface BunLikeGlobal {
  readonly file: (path: string) => BunLikeFile;
}

const getBunGlobal = (): BunLikeGlobal | undefined => {
  if (!("Bun" in globalThis)) return undefined;
  const candidate = (globalThis as { readonly Bun?: unknown }).Bun;
  if (typeof candidate === "object" && candidate !== null && "file" in candidate) {
    return candidate as BunLikeGlobal;
  }
  return undefined;
};

export class MediaFiles extends Context.Service<
  MediaFiles,
  {
    readonly streamTrack: (input: {
      readonly relPath: string;
      readonly codec: AudioCodec;
      readonly rangeHeader: string | undefined;
      readonly etag: string;
      readonly ifNoneMatchHeader?: string | undefined;
      readonly ifRangeHeader?: string | undefined;
      readonly method?: string | undefined;
    }) => Effect.Effect<HttpServerResponse.HttpServerResponse, MediaFileError>;
  }
>()("@grace/server/library/MediaFiles") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const musicRoot = path.resolve(config.musicDir);

  const streamTrack = Effect.fn("MediaFiles.streamTrack")(function* (input: {
    readonly relPath: string;
    readonly codec: AudioCodec;
    readonly rangeHeader: string | undefined;
    readonly etag: string;
    readonly ifNoneMatchHeader?: string | undefined;
    readonly ifRangeHeader?: string | undefined;
    readonly method?: string | undefined;
  }) {
    const resolved = path.resolve(musicRoot, input.relPath);
    const relative = path.relative(musicRoot, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return yield* new MediaFilePathViolationError({ path: input.relPath });
    }

    const exists = yield* fs
      .exists(resolved)
      .pipe(Effect.mapError((cause) => new MediaFileReadError({ cause })));
    if (!exists) {
      return yield* new MediaFileNotFoundError({ path: input.relPath });
    }

    const cacheControl = "private, max-age=31536000, immutable";
    if (HttpConditional.matchesIfNoneMatch(input.ifNoneMatchHeader, input.etag)) {
      return HttpConditional.notModifiedResponse(input.etag, cacheControl);
    }

    const info = yield* fs
      .stat(resolved)
      .pipe(Effect.mapError((cause) => new MediaFileReadError({ cause })));
    const sizeBytes = Number(info.size);
    const effectiveRangeHeader = HttpConditional.matchesIfRange(input.ifRangeHeader, input.etag)
      ? input.rangeHeader
      : undefined;
    const parsedRange = parseByteRange(effectiveRangeHeader, sizeBytes);
    if (parsedRange === "invalid") {
      return yield* new MediaFileRangeError({ sizeBytes });
    }

    const contentType = CODEC_MIME[input.codec];
    const baseHeaders: Record<string, string> = {
      "content-type": contentType,
      "accept-ranges": "bytes",
      etag: HttpConditional.formatEtag(input.etag),
      "cache-control": cacheControl,
    };

    if (input.method === "HEAD") {
      if (parsedRange !== undefined) {
        const length = parsedRange.end - parsedRange.start + 1;
        return HttpServerResponse.empty({
          status: 206,
          headers: {
            ...baseHeaders,
            "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${sizeBytes}`,
            "content-length": String(length),
          },
        });
      }
      return HttpServerResponse.empty({
        status: 200,
        headers: {
          ...baseHeaders,
          "content-length": String(sizeBytes),
        },
      });
    }

    const bun = getBunGlobal();
    if (bun !== undefined) {
      if (parsedRange !== undefined) {
        const length = parsedRange.end - parsedRange.start + 1;
        const slice = bun.file(resolved).slice(parsedRange.start, parsedRange.end + 1);
        return HttpServerResponse.raw(slice, {
          status: 206,
          headers: {
            ...baseHeaders,
            "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${sizeBytes}`,
            "content-length": String(length),
          },
        });
      }
      // When the request carried a Range header that If-Range rejected, return a
      // ReadableStream so Bun.serve does not re-apply Range slicing automatically.
      const wholeBody =
        input.rangeHeader !== undefined
          ? bun.file(resolved).stream()
          : bun.file(resolved).slice(0, sizeBytes);
      return HttpServerResponse.raw(wholeBody, {
        status: 200,
        headers: {
          ...baseHeaders,
          "content-length": String(sizeBytes),
        },
      });
    }

    // Node fallback for Vitest runs.
    const bytes = yield* fs
      .readFile(resolved)
      .pipe(Effect.mapError((cause) => new MediaFileReadError({ cause })));
    if (parsedRange !== undefined) {
      const slice = bytes.subarray(parsedRange.start, parsedRange.end + 1);
      return HttpServerResponse.uint8Array(slice, {
        status: 206,
        headers: {
          ...baseHeaders,
          "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${sizeBytes}`,
          "content-length": String(slice.length),
        },
      });
    }
    return HttpServerResponse.uint8Array(bytes, {
      status: 200,
      headers: {
        ...baseHeaders,
        "content-length": String(bytes.length),
      },
    });
  });

  return MediaFiles.of({ streamTrack });
});

export const layer = Layer.effect(MediaFiles, make);

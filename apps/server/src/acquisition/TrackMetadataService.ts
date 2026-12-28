// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off preferSchemaOverJson:off -- Orchestrates metadata candidate lookup, atomic retagging via grace-library-importer, and LibraryStore rescan/cache busting.

import type {
  ApplyTrackMetadataRequest,
  ApplyTrackMetadataResponse,
  MetadataCandidate,
  RetagFormatStatus,
  Track,
  TrackId,
} from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as CoverStorage from "../library/CoverStorage.ts";
import * as CoverVariants from "../library/CoverVariants.ts";
import type * as LibraryStore from "../library/LibraryStore.ts";
import type * as LibraryScanner from "../scanner/LibraryScanner.ts";
import { cleanArtistString, detectCompilation, stripReleaseSuffix } from "./MetadataResolver.ts";

export interface TrackMetadataServices {
  readonly store: LibraryStore.LibraryStore["Service"];
  readonly scanner: LibraryScanner.LibraryScanner["Service"];
  readonly acquisitionBaseUrl: string | undefined;
  readonly importBaseUrl: string | undefined;
  readonly deferCoverOptimization?: boolean | undefined;
  readonly coverOptimizationDisabled?: boolean | undefined;
}

const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/u;

export const extractYoutubeVideoId = (filePath: string): string | null => {
  if (!filePath.startsWith("youtube://")) return null;
  const videoId = filePath.slice("youtube://".length).trim();
  return YOUTUBE_VIDEO_ID_RE.test(videoId) ? videoId : null;
};

const youtubeThumbnailPreviewUrl = (videoId: string): string =>
  `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

const youtubeThumbnailUrls = (videoId: string): ReadonlyArray<string> => [
  `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`,
  `https://i.ytimg.com/vi/${videoId}/sddefault.jpg`,
  youtubeThumbnailPreviewUrl(videoId),
];

export const buildYoutubeThumbnailCandidate = (
  track: Pick<Track, "title" | "artist" | "album" | "durationMs">,
  videoId: string,
): MetadataCandidate => {
  const thumbUrl = youtubeThumbnailPreviewUrl(videoId);
  return {
    id: `youtube:${videoId}`,
    source: "youtube",
    title: track.title,
    artist: track.artist,
    album: track.album,
    albumArtist: track.artist,
    ...(track.durationMs > 0 ? { durationMs: track.durationMs } : {}),
    releaseType: "single",
    isCompilation: false,
    isDeluxe: false,
    artworkUrl: thumbUrl,
    artworkThumbUrl: thumbUrl,
    score: 0,
  };
};

const extractYoutubeThumbnailVideoId = (rawUrl: string): string | null => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== "i.ytimg.com") return null;
    const match = /^\/vi\/([A-Za-z0-9_-]{11})\//u.exec(parsed.pathname);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
};
export type RemoteCoverResult =
  | { readonly ok: true; readonly mimeType: string; readonly data: Uint8Array }
  | {
      readonly ok: false;
      readonly permanent: boolean;
      readonly status?: number;
      readonly reason: string;
    };

const PERMANENT_COVER_FAILURE_STATUSES = new Set([400, 404, 410, 413, 415]);

export const fetchRemoteCoverResult = async (
  acquisitionBaseUrl: string,
  artworkUrl: string,
  timeoutMs = 10_000,
): Promise<RemoteCoverResult> => {
  try {
    const res = await fetch(
      new URL(`/cover?url=${encodeURIComponent(artworkUrl)}`, acquisitionBaseUrl),
      {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!res.ok) {
      return {
        ok: false,
        permanent: PERMANENT_COVER_FAILURE_STATUSES.has(res.status),
        status: res.status,
        reason: `http ${res.status}`,
      };
    }
    const mimeType = res.headers.get("content-type") ?? "image/jpeg";
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.byteLength === 0) {
      return { ok: false, permanent: true, status: res.status, reason: "empty cover body" };
    }
    return { ok: true, mimeType, data };
  } catch (error) {
    return {
      ok: false,
      permanent: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
};

export const fetchRemoteCover = async (
  acquisitionBaseUrl: string,
  artworkUrl: string,
  timeoutMs = 10_000,
): Promise<{ readonly mimeType: string; readonly data: Uint8Array } | null> => {
  const result = await fetchRemoteCoverResult(acquisitionBaseUrl, artworkUrl, timeoutMs);
  return result.ok ? { mimeType: result.mimeType, data: result.data } : null;
};

export const fetchYoutubeThumbnailCover = async (
  acquisitionBaseUrl: string,
  videoId: string,
): Promise<{ readonly mimeType: string; readonly data: Uint8Array } | null> => {
  for (const url of youtubeThumbnailUrls(videoId)) {
    const cover = await fetchRemoteCover(acquisitionBaseUrl, url);
    if (cover !== null) return cover;
  }
  return null;
};

const postJson = async <A extends object>(
  url: URL,
  body: unknown,
  timeoutMs: number,
): Promise<A | null> => {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const payload: unknown = await res.json();
    return typeof payload === "object" && payload !== null ? (payload as A) : null;
  } catch {
    return null;
  }
};

export const applyTrackMetadataToLibrary = Effect.fn(
  "TrackMetadataService.applyTrackMetadataToLibrary",
)(function* (
  services: TrackMetadataServices,
  params: {
    readonly trackId: TrackId;
    readonly input: ApplyTrackMetadataRequest;
    readonly markVerified: boolean;
    readonly defaultSource: string;
  },
) {
  const { store, scanner, acquisitionBaseUrl, importBaseUrl } = services;
  const trackFileOpt = yield* store.getTrackFile(params.trackId);
  if (Option.isNone(trackFileOpt)) {
    return Option.none();
  }

  const { track: existingTrack, filePath } = trackFileOpt.value;
  const now = yield* Clock.currentTimeMillis;

  const nextTitle = (params.input.title ?? existingTrack.title).trim() || existingTrack.title;
  const nextArtist =
    cleanArtistString(params.input.artist ?? existingTrack.artist) || existingTrack.artist;
  const nextAlbum = stripReleaseSuffix(params.input.album) || params.input.album.trim();
  const nextAlbumArtist = cleanArtistString(params.input.albumArtist ?? nextArtist) || nextArtist;
  const nextTrackNumber = params.input.trackNumber ?? existingTrack.trackNumber;
  const nextDiscNumber = params.input.discNumber ?? existingTrack.discNumber;
  const source = (params.input.source ?? params.defaultSource).trim() || params.defaultSource;
  const verifiedAtMs = params.markVerified ? now : null;

  const youtubeVideoId = extractYoutubeVideoId(filePath);
  let fetchedCover: { readonly mimeType: string; readonly data: Uint8Array } | null = null;
  if (acquisitionBaseUrl !== undefined) {
    const requestedArtworkUrl = params.input.artworkUrl?.trim() ?? "";
    if (requestedArtworkUrl.length > 0) {
      const thumbVideoId = extractYoutubeThumbnailVideoId(requestedArtworkUrl);
      if (thumbVideoId !== null) {
        fetchedCover = yield* Effect.promise(() =>
          fetchYoutubeThumbnailCover(acquisitionBaseUrl, thumbVideoId),
        );
      }
      if (fetchedCover === null) {
        fetchedCover = yield* Effect.promise(() =>
          fetchRemoteCover(acquisitionBaseUrl, requestedArtworkUrl),
        );
      }
    }
    if (fetchedCover === null && existingTrack.coverHash === undefined && youtubeVideoId !== null) {
      fetchedCover = yield* Effect.promise(() =>
        fetchYoutubeThumbnailCover(acquisitionBaseUrl, youtubeVideoId),
      );
    }
  }

  const existingCoverMeta =
    existingTrack.coverHash !== undefined
      ? yield* store.getCoverMeta(existingTrack.coverHash).pipe(Effect.orElseSucceed(Option.none))
      : Option.none();
  const shouldUseFetchedCover =
    fetchedCover !== null &&
    (existingTrack.coverHash === undefined ||
      CoverVariants.shouldReplaceCanonicalCover(
        Option.getOrUndefined(existingCoverMeta),
        fetchedCover.data,
        { allowEqual: true, allowLower: true, replaceUnknown: true },
      ));

  let formatStatus: RetagFormatStatus = "virtual_track";
  let retaggedOnDisk = false;
  let scannedCoverHash: string | undefined;

  if (!filePath.startsWith("youtube://")) {
    if (importBaseUrl === undefined) {
      formatStatus = "importer_unavailable";
    } else {
      const retagResult = yield* Effect.promise(() =>
        postJson<{ status?: unknown }>(
          new URL("/retag", importBaseUrl),
          {
            relativePath: filePath,
            title: nextTitle,
            artist: nextArtist,
            album: nextAlbum,
            albumArtist: nextAlbumArtist,
            ...(params.input.releaseYear !== undefined ? { year: params.input.releaseYear } : {}),
            ...(nextTrackNumber !== undefined ? { trackNumber: nextTrackNumber } : {}),
            ...(nextDiscNumber !== undefined ? { discNumber: nextDiscNumber } : {}),
            clearCompilation: true,
            ...(shouldUseFetchedCover && fetchedCover !== null
              ? {
                  cover: {
                    mimeType: fetchedCover.mimeType,
                    dataBase64: Buffer.from(fetchedCover.data).toString("base64"),
                  },
                }
              : {}),
          },
          20_000,
        ),
      );

      if (retagResult?.status === "retagged") {
        retaggedOnDisk = true;
        formatStatus = "retagged";
        // Re-index the updated file so mtime, sizeBytes, sourceFingerprint, and embedded cover stay in sync.
        yield* scanner.scanPaths([filePath]);
        const rescanned = yield* store.getTrack(params.trackId);
        if (Option.isSome(rescanned)) {
          scannedCoverHash = rescanned.value.coverHash;
        }
      } else if (retagResult?.status === "unsupported_format") {
        formatStatus = "unsupported_format";
      } else {
        formatStatus = "importer_unavailable";
      }
    }
  }

  let coverHash: string | undefined = shouldUseFetchedCover
    ? (scannedCoverHash ?? existingTrack.coverHash)
    : (existingTrack.coverHash ?? scannedCoverHash);
  if (shouldUseFetchedCover && fetchedCover !== null) {
    const currentMeta =
      coverHash !== undefined
        ? yield* store.getCoverMeta(coverHash).pipe(Effect.orElseSucceed(Option.none))
        : Option.none();
    if (
      coverHash === undefined ||
      CoverVariants.shouldReplaceCanonicalCover(
        Option.getOrUndefined(currentMeta),
        fetchedCover.data,
        { allowEqual: true, allowLower: true, replaceUnknown: true },
      )
    ) {
      coverHash = yield* CoverStorage.storeCanonicalCoverFromSource(
        store,
        fetchedCover.data,
        fetchedCover.mimeType,
        {
          deferOptimization: services.deferCoverOptimization ?? true,
          optimizationDisabled: services.coverOptimizationDisabled === true,
        },
      );
    }
  }

  const updatedOpt = yield* store.applyTrackMetadataUpdate({
    id: params.trackId,
    title: nextTitle,
    artist: nextArtist,
    artists: [nextArtist],
    album: nextAlbum,
    ...(nextTrackNumber !== undefined ? { trackNumber: nextTrackNumber } : {}),
    ...(nextDiscNumber !== undefined ? { discNumber: nextDiscNumber } : {}),
    ...(coverHash !== undefined ? { coverHash } : {}),
    verifiedAtMs,
    source,
    updatedAtMs: now,
  });

  if (Option.isNone(updatedOpt)) {
    return Option.none();
  }

  return Option.some<ApplyTrackMetadataResponse>({
    track: updatedOpt.value.track,
    cursor: updatedOpt.value.cursor,
    retaggedOnDisk,
    formatStatus,
    ...(verifiedAtMs !== null ? { metadataVerifiedAt: verifiedAtMs } : {}),
    metadataSource: source,
  });
});

/**
 * Best-effort automatic compilation cleanup for newly imported Soulseek downloads.
 * Never overwrites tracks marked as user-verified and never fails the import if offline.
 */
export const cleanupImportedTrackMetadata = Effect.fn(
  "TrackMetadataService.cleanupImportedTrackMetadata",
)(function* (services: TrackMetadataServices, trackId: TrackId) {
  const { store, acquisitionBaseUrl } = services;
  if (acquisitionBaseUrl === undefined) {
    return { cleaned: false };
  }

  const verificationResult = yield* store.getTrackMetadataVerification(trackId).pipe(Effect.option);
  if (Option.isNone(verificationResult)) {
    return { cleaned: false };
  }
  const verification = verificationResult.value;
  if (Option.isSome(verification) && verification.value.metadataVerifiedAt !== null) {
    return { cleaned: false };
  }

  const trackOpt = yield* store.getTrack(trackId).pipe(Effect.orElseSucceed(Option.none));
  if (Option.isNone(trackOpt)) {
    return { cleaned: false };
  }
  const track = trackOpt.value;
  const detection = detectCompilation({
    album: track.album,
    artist: track.artist,
  });
  if (!detection.isCompilation) {
    return { cleaned: false };
  }

  const candidatesPayload = yield* Effect.promise(() =>
    postJson<{ candidates?: ReadonlyArray<MetadataCandidate> }>(
      new URL("/metadata/candidates", acquisitionBaseUrl),
      {
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationMs: track.durationMs,
        limit: 5,
      },
      10_000,
    ),
  );

  const best = candidatesPayload?.candidates?.find((c) => !c.isCompilation && c.score > 0);
  if (best === undefined) {
    return { cleaned: false };
  }

  const applied = yield* applyTrackMetadataToLibrary(services, {
    trackId,
    input: {
      title: best.title,
      artist: best.artist,
      album: best.album,
      albumArtist: best.albumArtist,
      ...(best.releaseYear !== undefined ? { releaseYear: best.releaseYear } : {}),
      ...(best.trackNumber !== undefined ? { trackNumber: best.trackNumber } : {}),
      ...(best.discNumber !== undefined ? { discNumber: best.discNumber } : {}),
      ...(best.artworkUrl !== undefined ? { artworkUrl: best.artworkUrl } : {}),
      source: `auto:${best.source}`,
    },
    markVerified: false,
    defaultSource: "auto_import",
  }).pipe(Effect.orElseSucceed(Option.none));

  if (Option.isNone(applied)) {
    return { cleaned: false };
  }
  return {
    cleaned: true,
    track: applied.value.track,
    cursor: applied.value.cursor,
  };
});

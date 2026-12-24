// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off preferSchemaOverJson:off -- Orchestrates metadata candidate lookup, atomic retagging via grace-library-importer, and LibraryStore rescan/cache busting.
import * as NodeCrypto from "node:crypto";

import type {
  ApplyTrackMetadataRequest,
  ApplyTrackMetadataResponse,
  MetadataCandidate,
  RetagFormatStatus,
  TrackId,
} from "@grace/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as CoverVariants from "../library/CoverVariants.ts";
import type * as LibraryStore from "../library/LibraryStore.ts";
import * as FlacParser from "../scanner/FlacParser.ts";
import type * as LibraryScanner from "../scanner/LibraryScanner.ts";
import { cleanArtistString, detectCompilation, stripReleaseSuffix } from "./MetadataResolver.ts";

export interface TrackMetadataServices {
  readonly store: LibraryStore.LibraryStore["Service"];
  readonly scanner: LibraryScanner.LibraryScanner["Service"];
  readonly acquisitionBaseUrl: string | undefined;
  readonly importBaseUrl: string | undefined;
}

const fetchRemoteCover = async (
  acquisitionBaseUrl: string,
  artworkUrl: string,
): Promise<{ readonly mimeType: string; readonly data: Uint8Array } | null> => {
  try {
    const res = await fetch(
      new URL(`/cover?url=${encodeURIComponent(artworkUrl)}`, acquisitionBaseUrl),
      {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) return null;
    const mimeType = res.headers.get("content-type") ?? "image/jpeg";
    const data = new Uint8Array(await res.arrayBuffer());
    return data.byteLength > 0 ? { mimeType, data } : null;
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

  let fetchedCover: { readonly mimeType: string; readonly data: Uint8Array } | null = null;
  if (
    params.input.artworkUrl !== undefined &&
    params.input.artworkUrl.trim().length > 0 &&
    acquisitionBaseUrl !== undefined
  ) {
    fetchedCover = yield* Effect.promise(() =>
      fetchRemoteCover(acquisitionBaseUrl, params.input.artworkUrl!),
    );
  }

  let formatStatus: RetagFormatStatus = "virtual_track";
  let retaggedOnDisk = false;
  let scannedCoverHash: string | undefined;

  if (!filePath.startsWith("youtube://")) {
    if (importBaseUrl === undefined) {
      formatStatus = "importer_unavailable";
    } else {
      const retagResult = yield* Effect.tryPromise({
        try: async () => {
          const res = await fetch(new URL("/retag", importBaseUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              relativePath: filePath,
              title: nextTitle,
              artist: nextArtist,
              album: nextAlbum,
              albumArtist: nextAlbumArtist,
              ...(params.input.releaseYear !== undefined ? { year: params.input.releaseYear } : {}),
              ...(nextTrackNumber !== undefined ? { trackNumber: nextTrackNumber } : {}),
              ...(nextDiscNumber !== undefined ? { discNumber: nextDiscNumber } : {}),
              clearCompilation: true,
              ...(fetchedCover !== null
                ? {
                    cover: {
                      mimeType: fetchedCover.mimeType,
                      dataBase64: Buffer.from(fetchedCover.data).toString("base64"),
                    },
                  }
                : {}),
            }),
            redirect: "error",
            signal: AbortSignal.timeout(20_000),
          });
          if (!res.ok) return null;
          return (await res.json()) as { status?: unknown };
        },
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));

      if (retagResult?.status === "retagged") {
        retaggedOnDisk = true;
        formatStatus = "retagged";
        // Re-index the updated file so mtime, sizeBytes, sourceFingerprint, and embedded cover stay in sync.
        yield* scanner.scanNow();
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

  let coverHash: string | undefined = scannedCoverHash;
  if (fetchedCover !== null && coverHash === undefined) {
    const hash = NodeCrypto.createHash("sha256")
      .update(fetchedCover.data)
      .digest("hex")
      .slice(0, 24);
    const existingCover = yield* store.getCoverMeta(hash);
    if (Option.isNone(existingCover)) {
      const optimized = yield* Effect.promise(() =>
        CoverVariants.optimizeCanonicalCover(fetchedCover.data, fetchedCover.mimeType),
      );
      yield* store.upsertCover({
        hash,
        mimeType: optimized.mimeType,
        data: optimized.data,
        sizeBytes: optimized.data.byteLength,
      });
    }
    coverHash = hash;
  }

  const artists = FlacParser.normalizeArtists([nextArtist]);
  const updatedOpt = yield* store.applyTrackMetadataUpdate({
    id: params.trackId,
    title: nextTitle,
    artist: nextArtist,
    artists: artists.length > 0 ? artists : [nextArtist],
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

  const verification = yield* store
    .getTrackMetadataVerification(trackId)
    .pipe(Effect.orElseSucceed(Option.none));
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

  const candidatesPayload = yield* Effect.tryPromise({
    try: async () => {
      const res = await fetch(new URL("/metadata/candidates", acquisitionBaseUrl), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: track.title,
          artist: track.artist,
          album: track.album,
          durationMs: track.durationMs,
          limit: 5,
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      return (await res.json()) as { candidates?: ReadonlyArray<MetadataCandidate> };
    },
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null));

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

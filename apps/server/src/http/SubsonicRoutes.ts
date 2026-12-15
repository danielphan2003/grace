import { type LyricsDocument, type Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AuthService from "../auth/AuthService.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as AudioMuseClient from "../library/AudioMuseClient.ts";
import * as CoverVariants from "../library/CoverVariants.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as MediaFiles from "../library/MediaFiles.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import * as HttpConditional from "./HttpConditional.ts";
import * as Routes from "./Routes.ts";

const SUBSONIC_VERSION = "1.16.1";
const SERVER_NAME = "grace-server";
const SERVER_VERSION = "0.1.0";
const COVER_CACHE_CONTROL = "private, max-age=31536000, immutable";
const COVER_FALLBACK_CACHE_CONTROL = "private, max-age=60";
const SUBSONIC_RESPONSE_CACHE_CONTROL = "private, no-cache";
const textEncoder = new TextEncoder();

const escapeXml = (raw: string): string =>
  raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isXmlPrimitive = (value: unknown): value is string | number | boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

const serializeXmlEntry = (tagName: string, value: unknown): string => {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) {
    return value.map((item) => serializeXmlEntry(tagName, item)).join("");
  }
  if (isXmlPrimitive(value)) {
    return `<${tagName}>${escapeXml(String(value))}</${tagName}>`;
  }
  if (!isPlainObject(value)) {
    return "";
  }

  const attrs: Array<string> = [];
  const children: Array<string> = [];
  for (const [key, child] of Object.entries(value)) {
    if (child === undefined || child === null) continue;
    if (isXmlPrimitive(child)) {
      attrs.push(`${key}="${escapeXml(String(child))}"`);
    } else {
      children.push(serializeXmlEntry(key, child));
    }
  }

  const attrPart = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
  const childPart = children.join("");
  if (childPart.length === 0) {
    return `<${tagName}${attrPart}/>`;
  }
  return `<${tagName}${attrPart}>${childPart}</${tagName}>`;
};

const serializeXmlPayload = (payload: Record<string, unknown>): string => {
  const parts: Array<string> = [];
  for (const [key, value] of Object.entries(payload)) {
    parts.push(serializeXmlEntry(key, value));
  }
  return parts.join("");
};

const subsonicOk = (
  request: HttpServerRequest.HttpServerRequest,
  payload: Record<string, unknown>,
  format: string,
) => {
  if (format === "xml") {
    const body = serializeXmlPayload(payload);
    const rootAttrs = `xmlns="http://subsonic.org/restapi" status="ok" version="${SUBSONIC_VERSION}" type="${SERVER_NAME}" serverVersion="${SERVER_VERSION}" openSubsonic="true"`;
    const xml =
      body.length === 0
        ? `<?xml version="1.0" encoding="UTF-8"?><subsonic-response ${rootAttrs}/>`
        : `<?xml version="1.0" encoding="UTF-8"?><subsonic-response ${rootAttrs}>${body}</subsonic-response>`;
    const bytes = textEncoder.encode(xml);
    return HttpConditional.respondWithConditionalBytes(request, {
      data: bytes,
      contentType: "application/xml; charset=utf-8",
      etag: `subsonic-xml-${HttpConditional.sha256Prefix(bytes)}`,
      cacheControl: SUBSONIC_RESPONSE_CACHE_CONTROL,
    });
  }
  const bytes = textEncoder.encode(
    JSON.stringify({
      "subsonic-response": {
        status: "ok",
        version: SUBSONIC_VERSION,
        type: SERVER_NAME,
        serverVersion: SERVER_VERSION,
        openSubsonic: true,
        ...payload,
      },
    }),
  );
  return HttpConditional.respondWithConditionalBytes(request, {
    data: bytes,
    contentType: "application/json; charset=utf-8",
    etag: `subsonic-json-${HttpConditional.sha256Prefix(bytes)}`,
    cacheControl: SUBSONIC_RESPONSE_CACHE_CONTROL,
  });
};

const subsonicError = (
  request: HttpServerRequest.HttpServerRequest,
  code: number,
  message: string,
  format: string,
) => {
  if (format === "xml") {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><subsonic-response xmlns="http://subsonic.org/restapi" status="failed" version="${SUBSONIC_VERSION}" type="${SERVER_NAME}" serverVersion="${SERVER_VERSION}" openSubsonic="true"><error code="${code}" message="${escapeXml(message)}"/></subsonic-response>`;
    const bytes = textEncoder.encode(xml);
    return HttpConditional.respondWithConditionalBytes(request, {
      data: bytes,
      contentType: "application/xml; charset=utf-8",
      etag: `subsonic-err-xml-${HttpConditional.sha256Prefix(bytes)}`,
      cacheControl: SUBSONIC_RESPONSE_CACHE_CONTROL,
    });
  }
  const bytes = textEncoder.encode(
    JSON.stringify({
      "subsonic-response": {
        status: "failed",
        version: SUBSONIC_VERSION,
        type: SERVER_NAME,
        serverVersion: SERVER_VERSION,
        openSubsonic: true,
        error: { code, message },
      },
    }),
  );
  return HttpConditional.respondWithConditionalBytes(request, {
    data: bytes,
    contentType: "application/json; charset=utf-8",
    etag: `subsonic-err-json-${HttpConditional.sha256Prefix(bytes)}`,
    cacheControl: SUBSONIC_RESPONSE_CACHE_CONTROL,
  });
};

const generatedCover = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(
    Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String, Schema.String])),
  ),
);
const encodeCover = Schema.encodeSync(generatedCover);
const decodeCover = Schema.decodeUnknownOption(generatedCover);
const generatedCoverId = (album: string, artist: string, title = "") =>
  `gen_${encodeCover([album, artist, album ? "" : title])}`;

const toSubsonicSong = (track: Track) => ({
  id: track.id,
  title: track.title,
  artist: track.artist,
  album: track.album,
  ...(track.trackNumber !== undefined ? { track: track.trackNumber } : {}),
  ...(track.discNumber !== undefined ? { discNumber: track.discNumber } : {}),
  duration: Math.round(track.durationMs / 1_000),
  size: track.sizeBytes,
  suffix: track.codec,
  contentType: track.codec === "flac" ? "audio/flac" : `audio/${track.codec}`,
  ...(track.bitrateKbps !== undefined ? { bitRate: track.bitrateKbps } : {}),
  ...(track.sampleRateHz !== undefined ? { samplingRate: track.sampleRateHz } : {}),
  ...(track.bitDepth !== undefined ? { bitDepth: track.bitDepth } : {}),
  coverArt: track.coverHash ?? generatedCoverId(track.album, track.artist, track.title),
  replayGain: {
    ...(track.replayGainTrackDb !== undefined ? { trackGain: track.replayGainTrackDb } : {}),
    ...(track.replayGainAlbumDb !== undefined ? { albumGain: track.replayGainAlbumDb } : {}),
    ...(track.replayGainTrackPeak !== undefined ? { trackPeak: track.replayGainTrackPeak } : {}),
    ...(track.replayGainAlbumPeak !== undefined ? { albumPeak: track.replayGainAlbumPeak } : {}),
  },
});

const toStructuredLyrics = (doc: LyricsDocument) => {
  const tracks: Array<Record<string, unknown>> = [
    {
      displayArtist: "",
      displayTitle: "",
      lang: doc.language ?? "und",
      synced: doc.format !== "plain",
      line: doc.lines.map((line) => ({
        start: line.startMs,
        value: line.text,
        ...(line.words.length > 0
          ? {
              words: line.words.map((word) => ({
                start: word.startMs,
                end: word.endMs,
                value: word.text,
              })),
            }
          : {}),
      })),
    },
  ];

  const romanizedLines = doc.lines
    .filter((line) => line.romanization !== undefined && line.romanization.length > 0)
    .map((line) => ({
      start: line.startMs,
      value: line.romanization ?? "",
    }));
  if (romanizedLines.length > 0) {
    tracks.push({
      lang: `${doc.language ?? "und"}-Latn`,
      synced: true,
      line: romanizedLines,
    });
  }

  const translatedLines = doc.lines
    .filter((line) => line.translation !== undefined && line.translation.length > 0)
    .map((line) => ({
      start: line.startMs,
      value: line.translation ?? "",
    }));
  if (translatedLines.length > 0) {
    tracks.push({
      lang: "en",
      synced: true,
      line: translatedLines,
    });
  }

  return tracks;
};

const toSubsonicArtist = (artist: LibraryStore.ArtistSummary) => {
  const entry: Record<string, unknown> = {
    id: `art_${artist.name}`,
    name: artist.name,
    albumCount: artist.albumCount,
  };
  if (artist.coverHash !== undefined) entry.coverArt = artist.coverHash;
  return entry;
};

const toSubsonicAlbum = (album: LibraryStore.AlbumSummary) => {
  const entry: Record<string, unknown> = {
    id: `alb_${album.artist}::${album.name}`,
    name: album.name,
    artist: album.artist,
    songCount: album.trackCount,
    duration: Math.round(album.durationMs / 1_000),
  };
  entry.coverArt = album.coverHash ?? generatedCoverId(album.name, album.artist);
  return entry;
};

const subsonicRoutes = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const auth = yield* AuthService.AuthService;
  const store = yield* LibraryStore.LibraryStore;
  const audioMuse = yield* AudioMuseClient.AudioMuseClient;
  const media = yield* MediaFiles.MediaFiles;
  const hub = yield* SyncHub.SyncHub;

  const handle = Effect.fn("SubsonicRoutes.handle")(function* (
    method: string,
    handler: (
      params: URLSearchParams,
      request: HttpServerRequest.HttpServerRequest,
      format: string,
    ) => Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      AuthService.UnauthorizedError | LibraryStore.LibraryStoreError | MediaFiles.MediaFileError
    >,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(request.url, "http://grace.local");
    const params = url.searchParams;
    const format = (params.get("f") ?? "xml").toLowerCase();
    return yield* handler(params, request, format).pipe(
      Effect.catchTags({
        UnauthorizedError: () => subsonicError(request, 40, "Wrong username or password", format),
        LibraryStoreError: () => subsonicError(request, 0, `Failed to execute ${method}`, format),
        MediaFileNotFoundError: () =>
          subsonicError(request, 70, "Requested media not found", format),
        MediaFilePathViolationError: () =>
          subsonicError(request, 50, "Forbidden media path", format),
        MediaFileRangeError: ({ sizeBytes }) =>
          Effect.succeed(
            HttpServerResponse.empty({
              status: 416,
              headers: { "content-range": `bytes */${sizeBytes}` },
            }),
          ),
        MediaFileReadError: () => subsonicError(request, 0, "Failed to read media file", format),
      }),
    );
  });

  const ping = handle("ping", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      return yield* subsonicOk(request, {}, format);
    }),
  );

  const extensions = handle("getOpenSubsonicExtensions", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      return yield* subsonicOk(
        request,
        {
          openSubsonicExtensions: [
            { name: "songLyrics", versions: [1] },
            { name: "transcodeOffset", versions: [1] },
          ],
        },
        format,
      );
    }),
  );

  const license = handle("getLicense", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      return yield* subsonicOk(request, { license: { valid: true } }, format);
    }),
  );

  const artists = handle("getArtists", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const list = yield* store.listArtists();
      return yield* subsonicOk(
        request,
        {
          artists: {
            index: [
              {
                name: "#",
                artist: list.map(toSubsonicArtist),
              },
            ],
          },
        },
        format,
      );
    }),
  );

  const albumList2 = handle("getAlbumList2", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const size = Number.parseInt(params.get("size") ?? "50", 10);
      const offset = Number.parseInt(params.get("offset") ?? "0", 10);
      const albums = yield* store.listAlbums(
        undefined,
        Number.isFinite(size) ? size : 50,
        Number.isFinite(offset) ? offset : 0,
      );
      return yield* subsonicOk(
        request,
        {
          albumList2: {
            album: albums.map(toSubsonicAlbum),
          },
        },
        format,
      );
    }),
  );

  const getAlbum = handle("getAlbum", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const id = params.get("id")?.trim();
      if (id === undefined || id.length === 0) {
        return yield* subsonicError(request, 10, "Missing required parameter: id", format);
      }
      let artist: string | undefined;
      let albumName = id;
      if (id.startsWith("alb_")) {
        const body = id.slice(4);
        const sep = body.indexOf("::");
        if (sep >= 0) {
          artist = body.slice(0, sep);
          albumName = body.slice(sep + 2);
        } else {
          albumName = body;
        }
      }
      const tracks = yield* store.listTracksByAlbum(albumName, artist);
      if (tracks.length === 0) {
        return yield* subsonicError(request, 70, "Album not found", format);
      }
      const first = tracks[0];
      const coverArt = tracks.find((track) => track.coverHash !== undefined)?.coverHash;
      const durationMs = tracks.reduce((sum, track) => sum + track.durationMs, 0);
      return yield* subsonicOk(
        request,
        {
          album: {
            id,
            name: first?.album ?? albumName,
            artist: first?.artist ?? artist ?? "Unknown Artist",
            songCount: tracks.length,
            duration: Math.round(durationMs / 1_000),
            coverArt:
              coverArt ??
              generatedCoverId(
                first?.album ?? albumName,
                first?.artist ?? artist ?? "Unknown Artist",
              ),
            song: tracks.map(toSubsonicSong),
          },
        },
        format,
      );
    }),
  );

  const similarSongsHandler = (wrapperKey: "similarSongs" | "similarSongs2") =>
    handle(
      wrapperKey === "similarSongs" ? "getSimilarSongs" : "getSimilarSongs2",
      (params, request, format) =>
        Effect.gen(function* () {
          const user = yield* auth.authenticateSubsonicParams(params);
          const id = params.get("id")?.trim();
          if (id === undefined || id.length === 0) {
            return yield* subsonicError(request, 10, "Missing required parameter: id", format);
          }
          const found = yield* store.getTrack(TrackId.make(id));
          if (Option.isNone(found)) {
            return yield* subsonicError(request, 70, "Song not found", format);
          }
          const countRaw = Number.parseInt(params.get("count") ?? "25", 10);
          const count = Number.isFinite(countRaw) ? countRaw : 25;
          const result = yield* audioMuse.similarTracks(found.value, count, user.id);
          return yield* subsonicOk(
            request,
            {
              [wrapperKey]: {
                song: result.tracks.map(toSubsonicSong),
              },
            },
            format,
          );
        }),
    );

  const getSimilarSongs = similarSongsHandler("similarSongs");
  const getSimilarSongs2 = similarSongsHandler("similarSongs2");

  const getSong = handle("getSong", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const id = params.get("id")?.trim();
      if (id === undefined || id.length === 0) {
        return yield* subsonicError(request, 10, "Missing required parameter: id", format);
      }
      const found = yield* store.getTrack(TrackId.make(id));
      if (Option.isNone(found)) {
        return yield* subsonicError(request, 70, "Song not found", format);
      }
      return yield* subsonicOk(request, { song: toSubsonicSong(found.value) }, format);
    }),
  );

  const musicFolders = handle("getMusicFolders", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      return yield* subsonicOk(
        request,
        {
          musicFolders: {
            musicFolder: [{ id: 1, name: "Music" }],
          },
        },
        format,
      );
    }),
  );

  const playlists = handle("getPlaylists", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      return yield* subsonicOk(
        request,
        {
          playlists: {
            playlist: [],
          },
        },
        format,
      );
    }),
  );

  const search3 = handle("search3", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const query = params.get("query") ?? "";
      const parsedCount = Number.parseInt(params.get("songCount") ?? "20", 10);
      const parsedOffset = Number.parseInt(params.get("songOffset") ?? "0", 10);
      const songCount = Number.isFinite(parsedCount) ? Math.max(0, parsedCount) : 20;
      const songOffset = Number.isFinite(parsedOffset) ? Math.max(0, parsedOffset) : 0;
      const tracks = songCount === 0 ? [] : yield* store.searchTracks(query, songCount, songOffset);
      return yield* subsonicOk(
        request,
        {
          searchResult3: {
            song: tracks.map(toSubsonicSong),
          },
        },
        format,
      );
    }),
  );

  const lyricsBySongId = handle("getLyricsBySongId", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const id = params.get("id")?.trim();
      if (id === undefined || id.length === 0) {
        return yield* subsonicError(request, 10, "Missing required parameter: id", format);
      }
      const doc = yield* store.getLyrics(TrackId.make(id));
      if (Option.isNone(doc)) {
        return yield* subsonicOk(request, { lyricsList: { structuredLyrics: [] } }, format);
      }
      return yield* subsonicOk(
        request,
        {
          lyricsList: {
            structuredLyrics: toStructuredLyrics(doc.value),
          },
        },
        format,
      );
    }),
  );

  const stream = handle("stream", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const id = params.get("id")?.trim();
      if (id === undefined || id.length === 0) {
        return yield* subsonicError(request, 10, "Missing required parameter: id", format);
      }
      const found = yield* store.getTrackFile(TrackId.make(id));
      if (Option.isNone(found)) {
        return yield* subsonicError(request, 70, "Song not found", format);
      }
      const rangeHeader = HttpConditional.readHeaderValue(request.headers, "range");
      const ifNoneMatchHeader = HttpConditional.readHeaderValue(request.headers, "if-none-match");
      const ifRangeHeader = HttpConditional.readHeaderValue(request.headers, "if-range");
      const transcode = MediaFiles.parseOpusTranscodeOptions(
        params.get("format"),
        params.get("maxBitRate"),
      );
      return yield* media.streamTrack({
        trackId: found.value.track.id,
        relPath: found.value.filePath,
        codec: found.value.track.codec,
        rangeHeader,
        etag: `${found.value.track.id}-${found.value.mtimeMs}-${found.value.track.sizeBytes}`,
        mtimeMs: found.value.mtimeMs,
        sizeBytes: found.value.track.sizeBytes,
        ifNoneMatchHeader,
        ifRangeHeader,
        method: request.method,
        transcode,
      });
    }),
  );

  const coverArt = handle("getCoverArt", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const id = params.get("id")?.trim();
      if (id === undefined || id.length === 0) {
        return yield* subsonicError(request, 10, "Missing required parameter: id", format);
      }
      if (id.startsWith("gen_")) {
        const fields = decodeCover(id.slice(4));
        if (Option.isNone(fields)) {
          return yield* subsonicError(request, 70, "Cover art not found", format);
        }
        return yield* Routes.generatedCoverResponse(
          request,
          ...fields.value,
          CoverVariants.parseCoverWidth(params.get("size")),
        );
      }
      const meta = yield* store.getCoverMeta(id);
      if (Option.isNone(meta)) {
        return yield* subsonicError(request, 70, "Cover art not found", format);
      }

      const acceptHeader = HttpConditional.readHeaderValue(request.headers, "accept");
      const requestedWidth = CoverVariants.parseCoverWidth(params.get("size"));
      const needsAvifFallback =
        requestedWidth === undefined &&
        meta.value.mimeType === "image/avif" &&
        !CoverVariants.acceptsCoverFormat(acceptHeader, "image/avif");
      const width: CoverVariants.CoverWidth | undefined = needsAvifFallback
        ? CoverVariants.CANONICAL_COVER_MAX_WIDTH
        : requestedWidth;
      const variantFormat =
        width !== undefined ? CoverVariants.selectCoverFormat(acceptHeader) : undefined;
      const etag = CoverVariants.coverVariantEtag(meta.value.hash, width, variantFormat);
      const vary =
        width !== undefined || meta.value.mimeType === "image/avif" ? "Accept" : undefined;

      if (
        HttpConditional.matchesIfNoneMatch(
          HttpConditional.readHeaderValue(request.headers, "if-none-match"),
          etag,
        )
      ) {
        return HttpConditional.notModifiedResponse(etag, COVER_CACHE_CONTROL, vary);
      }

      if (request.method === "HEAD") {
        if (width !== undefined && variantFormat !== undefined) {
          const directCanonicalAvif =
            width === CoverVariants.CANONICAL_COVER_MAX_WIDTH &&
            variantFormat === "avif" &&
            meta.value.mimeType === "image/avif";
          const cachedSize = directCanonicalAvif
            ? meta.value.sizeBytes
            : yield* CoverVariants.statCachedVariant(
                config.dbPath,
                meta.value.hash,
                width,
                variantFormat,
              );
          return HttpServerResponse.empty({
            status: 200,
            headers: {
              "content-type": CoverVariants.coverVariantMimeType(variantFormat),
              etag: HttpConditional.formatEtag(etag),
              "cache-control": COVER_CACHE_CONTROL,
              vary: "Accept",
              ...(cachedSize !== undefined ? { "content-length": String(cachedSize) } : {}),
            },
          });
        }
        return HttpServerResponse.empty({
          status: 200,
          headers: {
            "content-type": meta.value.mimeType,
            "content-length": String(meta.value.sizeBytes),
            etag: HttpConditional.formatEtag(etag),
            "cache-control": COVER_CACHE_CONTROL,
            ...(vary !== undefined ? { vary } : {}),
          },
        });
      }

      if (width !== undefined && variantFormat !== undefined) {
        const variant = yield* CoverVariants.getOrCreateVariant({
          dbPath: config.dbPath,
          hash: meta.value.hash,
          width,
          format: variantFormat,
          loadOriginal: store.getCover(meta.value.hash),
        });
        if (Option.isNone(variant)) {
          return yield* subsonicError(request, 70, "Cover art not found", format);
        }
        return yield* HttpConditional.respondWithConditionalBytes(request, {
          data: variant.value.bytes,
          contentType: variant.value.contentType,
          etag: variant.value.isFallback ? meta.value.hash : etag,
          cacheControl: variant.value.isFallback
            ? COVER_FALLBACK_CACHE_CONTROL
            : COVER_CACHE_CONTROL,
          vary: "Accept",
        });
      }

      const cover = yield* store.getCover(meta.value.hash);
      if (Option.isNone(cover)) {
        return yield* subsonicError(request, 70, "Cover art not found", format);
      }
      return yield* HttpConditional.respondWithConditionalBytes(request, {
        data: cover.value.data,
        contentType: cover.value.mimeType,
        etag,
        cacheControl: COVER_CACHE_CONTROL,
        ...(vary !== undefined ? { vary } : {}),
      });
    }),
  );

  const getPlayQueue = handle("getPlayQueue", (params, request, format) =>
    Effect.gen(function* () {
      const user = yield* auth.authenticateSubsonicParams(params);
      const queue = yield* store.getQueue(user.id);
      const tracks = yield* store.getTracksByIds(queue.trackIds);
      const songs = tracks.map(toSubsonicSong);
      return yield* subsonicOk(
        request,
        {
          playQueue: {
            username: user.username,
            position: queue.positionMs,
            ...(queue.currentIndex >= 0 && queue.trackIds[queue.currentIndex] !== undefined
              ? { current: queue.trackIds[queue.currentIndex] }
              : {}),
            entry: songs,
          },
        },
        format,
      );
    }),
  );

  const scrobble = handle("scrobble", (params, request, format) =>
    Effect.gen(function* () {
      const user = yield* auth.authenticateSubsonicParams(params);
      const ids = params
        .getAll("id")
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
      if (ids.length === 0) {
        return yield* subsonicError(request, 10, "Missing required parameter: id", format);
      }
      const trackIds = ids.map((rawId) => TrackId.make(rawId));
      for (const trackId of trackIds) {
        const found = yield* store.getTrack(trackId);
        if (Option.isNone(found)) {
          return yield* subsonicError(request, 70, "Song not found", format);
        }
      }
      const submissionParam = params.get("submission")?.trim().toLowerCase();
      const isSubmission = submissionParam !== "false";
      if (isSubmission) {
        const times = params.getAll("time");
        for (const [index, trackId] of trackIds.entries()) {
          const rawTime = times[index] ?? times[0];
          const parsedTime =
            rawTime !== undefined && rawTime.trim().length > 0
              ? Number.parseInt(rawTime.trim(), 10)
              : Number.NaN;
          const playedAtMs = Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : undefined;
          const recorded = yield* store.recordPlay(
            user.id,
            {
              trackId,
              positionMs: 0,
              ...(playedAtMs !== undefined ? { playedAtMs } : {}),
            },
            { preservePosition: true, source: "subsonic" },
          );
          yield* hub.publishHistory(user.id, recorded.entry);
        }
      }
      return yield* subsonicOk(request, {}, format);
    }),
  );

  const endpoints: ReadonlyArray<
    readonly [
      string,
      Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        never,
        HttpServerRequest.HttpServerRequest
      >,
    ]
  > = [
    ["ping", ping],
    ["getOpenSubsonicExtensions", extensions],
    ["getLicense", license],
    ["getMusicFolders", musicFolders],
    ["getPlaylists", playlists],
    ["getArtists", artists],
    ["getAlbumList2", albumList2],
    ["getAlbum", getAlbum],
    ["getSong", getSong],
    ["getSimilarSongs", getSimilarSongs],
    ["getSimilarSongs2", getSimilarSongs2],
    ["search3", search3],
    ["getLyricsBySongId", lyricsBySongId],
    ["stream", stream],
    ["download", stream],
    ["getCoverArt", coverArt],
    ["getPlayQueue", getPlayQueue],
    ["scrobble", scrobble],
  ];

  return endpoints.flatMap(([name, handler]) => [
    HttpRouter.route("GET", `/rest/${name}`, handler),
    HttpRouter.route("GET", `/rest/${name}.view`, handler),
  ]);
});

export const layer = HttpRouter.addAll(subsonicRoutes);

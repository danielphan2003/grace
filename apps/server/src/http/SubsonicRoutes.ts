import { type LyricsDocument, type Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AuthService from "../auth/AuthService.ts";
import * as ServerConfig from "../config/ServerConfig.ts";
import * as AudioMuseClient from "../library/AudioMuseClient.ts";
import * as CoverOptimizer from "../library/CoverOptimizer.ts";
import * as CoverVariants from "../library/CoverVariants.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as MediaFiles from "../library/MediaFiles.ts";
import * as SyncHub from "../sync/SyncHub.ts";
import * as HttpConditional from "./HttpConditional.ts";
import * as Routes from "./Routes.ts";

const SUBSONIC_VERSION = "1.16.1";
const SERVER_NAME = "grace";
const SERVER_VERSION = "0.3.0";
const SUBSONIC_RESPONSE_CACHE_CONTROL = HttpConditional.NO_CACHE_CONTROL;

const XML_ESCAPE_RE = /[&<>"']/u;

export const escapeXml = (raw: string): string => {
  if (!XML_ESCAPE_RE.test(raw)) return raw;
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
};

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
  if (!Predicate.isObject(value)) {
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

export const serializeXmlPayload = (payload: Record<string, unknown>): string => {
  const parts: Array<string> = [];
  for (const [key, value] of Object.entries(payload)) {
    parts.push(serializeXmlEntry(key, value));
  }
  return parts.join("");
};

interface CachedSubsonicPayload {
  readonly bytes: Uint8Array;
  readonly etag: string;
  readonly contentType: string;
}

const createBoundedSubsonicPayloadCache = (maxEntries: number, maxBytes: number) => {
  const entries = new Map<string, CachedSubsonicPayload>();
  let totalBytes = 0;
  return {
    get: (key: string): CachedSubsonicPayload | undefined => {
      const hit = entries.get(key);
      if (hit === undefined) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set: (key: string, value: CachedSubsonicPayload): void => {
      const existing = entries.get(key);
      if (existing !== undefined) {
        entries.delete(key);
        totalBytes = Math.max(0, totalBytes - existing.bytes.byteLength);
      }
      const bytes = value.bytes.byteLength;
      if (bytes > maxBytes) return;
      while (entries.size > 0 && (entries.size >= maxEntries || totalBytes + bytes > maxBytes)) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        const evicted = entries.get(oldest);
        entries.delete(oldest);
        if (evicted !== undefined) {
          totalBytes = Math.max(0, totalBytes - evicted.bytes.byteLength);
        }
      }
      entries.set(key, value);
      totalBytes += bytes;
    },
  };
};

const buildSubsonicOkPayload = (
  payload: Record<string, unknown>,
  format: string,
): CachedSubsonicPayload => {
  if (format === "xml") {
    const body = serializeXmlPayload(payload);
    const rootAttrs = `xmlns="http://subsonic.org/restapi" status="ok" version="${SUBSONIC_VERSION}" type="${SERVER_NAME}" serverVersion="${SERVER_VERSION}" openSubsonic="true"`;
    const xml =
      body.length === 0
        ? `<?xml version="1.0" encoding="UTF-8"?><subsonic-response ${rootAttrs}/>`
        : `<?xml version="1.0" encoding="UTF-8"?><subsonic-response ${rootAttrs}>${body}</subsonic-response>`;
    const bytes = HttpConditional.textEncoder.encode(xml);
    return {
      bytes,
      contentType: "application/xml; charset=utf-8",
      etag: `subsonic-xml-${HttpConditional.sha256Prefix(bytes)}`,
    };
  }
  const bytes = HttpConditional.textEncoder.encode(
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
  return {
    bytes,
    contentType: "application/json; charset=utf-8",
    etag: `subsonic-json-${HttpConditional.sha256Prefix(bytes)}`,
  };
};

const respondSubsonicOkPayload = (
  request: HttpServerRequest.HttpServerRequest,
  payload: CachedSubsonicPayload,
) =>
  HttpConditional.respondWithConditionalBytes(request, {
    data: payload.bytes,
    contentType: payload.contentType,
    etag: payload.etag,
    cacheControl: SUBSONIC_RESPONSE_CACHE_CONTROL,
  });

const subsonicOk = (
  request: HttpServerRequest.HttpServerRequest,
  payload: Record<string, unknown>,
  format: string,
) => respondSubsonicOkPayload(request, buildSubsonicOkPayload(payload, format));

const subsonicError = (
  request: HttpServerRequest.HttpServerRequest,
  code: number,
  message: string,
  format: string,
) => {
  if (format === "xml") {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><subsonic-response xmlns="http://subsonic.org/restapi" status="failed" version="${SUBSONIC_VERSION}" type="${SERVER_NAME}" serverVersion="${SERVER_VERSION}" openSubsonic="true"><error code="${code}" message="${escapeXml(message)}"/></subsonic-response>`;
    const bytes = HttpConditional.textEncoder.encode(xml);
    return HttpConditional.respondWithConditionalBytes(request, {
      data: bytes,
      contentType: "application/xml; charset=utf-8",
      etag: `subsonic-err-xml-${HttpConditional.sha256Prefix(bytes)}`,
      cacheControl: SUBSONIC_RESPONSE_CACHE_CONTROL,
    });
  }
  const bytes = HttpConditional.textEncoder.encode(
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
export const decodeCover = Schema.decodeUnknownOption(generatedCover);
export const generatedCoverId = (album: string, artist: string, title = "") =>
  `gen_${Buffer.from(JSON.stringify([album, artist, album ? "" : title]), "utf8").toString("base64url")}`;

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
  contentType: `audio/${track.codec}`,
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

  const romanizedLines = doc.lines.flatMap((line) =>
    line.romanization !== undefined && line.romanization.length > 0
      ? [{ start: line.startMs, value: line.romanization }]
      : [],
  );
  if (romanizedLines.length > 0) {
    tracks.push({
      lang: `${doc.language ?? "und"}-Latn`,
      synced: true,
      line: romanizedLines,
    });
  }

  const translatedLines = doc.lines.flatMap((line) =>
    line.translation !== undefined && line.translation.length > 0
      ? [{ start: line.startMs, value: line.translation }]
      : [],
  );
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
  const coverOptimizer = yield* CoverOptimizer.CoverOptimizer;
  const audioMuse = yield* AudioMuseClient.AudioMuseClient;
  const media = yield* MediaFiles.MediaFiles;
  const hub = yield* SyncHub.SyncHub;
  const acquisitionBaseUrl = Option.getOrUndefined(config.acquisitionUrl ?? Option.none());
  const artistsPayloadCache = createBoundedSubsonicPayloadCache(64, 8 * 1024 * 1024);
  const albumListPayloadCache = createBoundedSubsonicPayloadCache(256, 8 * 1024 * 1024);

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
          Effect.succeed(Routes.rangeNotSatisfiableResponse(sizeBytes)),
        MediaFileReadError: () => subsonicError(request, 0, "Failed to read media file", format),
      }),
    );
  });

  const requireIdParam = (
    params: URLSearchParams,
    request: HttpServerRequest.HttpServerRequest,
    format: string,
  ): string | Effect.Effect<HttpServerResponse.HttpServerResponse> => {
    const id = params.get("id")?.trim();
    return id === undefined || id.length === 0
      ? subsonicError(request, 10, "Missing required parameter: id", format)
      : id;
  };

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
      const cacheKey = `${format}\0${store.getCatalogGeneration()}`;
      const cached = artistsPayloadCache.get(cacheKey);
      if (cached !== undefined) {
        return yield* respondSubsonicOkPayload(request, cached);
      }
      const list = yield* store.listArtists();
      const payload = buildSubsonicOkPayload(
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
      artistsPayloadCache.set(cacheKey, payload);
      return yield* respondSubsonicOkPayload(request, payload);
    }),
  );

  const albumList2 = handle("getAlbumList2", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const parsedSize = Number.parseInt(params.get("size") ?? "50", 10);
      const parsedOffset = Number.parseInt(params.get("offset") ?? "0", 10);
      const size = Number.isFinite(parsedSize) ? parsedSize : 50;
      const offset = Number.isFinite(parsedOffset) ? parsedOffset : 0;
      const cacheKey = `${format}\0${store.getCatalogGeneration()}\0${size}\0${offset}`;
      const cached = albumListPayloadCache.get(cacheKey);
      if (cached !== undefined) {
        return yield* respondSubsonicOkPayload(request, cached);
      }
      const albums = yield* store.listAlbums(undefined, size, offset);
      const payload = buildSubsonicOkPayload(
        {
          albumList2: {
            album: albums.map(toSubsonicAlbum),
          },
        },
        format,
      );
      albumListPayloadCache.set(cacheKey, payload);
      return yield* respondSubsonicOkPayload(request, payload);
    }),
  );

  const getAlbum = handle("getAlbum", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const id = requireIdParam(params, request, format);
      if (typeof id !== "string") return yield* id;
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
          const id = requireIdParam(params, request, format);
          if (typeof id !== "string") return yield* id;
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
      const id = requireIdParam(params, request, format);
      if (typeof id !== "string") return yield* id;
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
      const id = requireIdParam(params, request, format);
      if (typeof id !== "string") return yield* id;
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
      const id = requireIdParam(params, request, format);
      if (typeof id !== "string") return yield* id;
      const found = yield* store.getTrackFile(TrackId.make(id));
      if (Option.isNone(found)) {
        return yield* subsonicError(request, 70, "Song not found", format);
      }
      if (found.value.filePath.startsWith("youtube://")) {
        return yield* Routes.proxyYoutubeStreamById(
          request,
          acquisitionBaseUrl,
          found.value.filePath.slice("youtube://".length),
        );
      }
      return yield* media.streamTrack(
        Routes.buildStreamTrackInput(request, found.value, params, "maxBitRate"),
      );
    }),
  );

  const coverArt = handle("getCoverArt", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const id = requireIdParam(params, request, format);
      if (typeof id !== "string") return yield* id;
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
      const response = yield* Routes.coverAssetResponse(
        request,
        config.dbPath,
        meta.value,
        CoverVariants.parseCoverWidth(params.get("size")),
        {
          allowCanonicalAvifPassthrough: false,
          notFound: () => subsonicError(request, 70, "Cover art not found", format),
          store,
        },
      );
      if (
        meta.value.optimizeAttempted === false &&
        CoverVariants.isCanonicalCoverOptimizable(meta.value.mimeType, meta.value.sizeBytes)
      ) {
        yield* coverOptimizer.requestOptimize(meta.value.hash);
      }
      return response;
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
      const foundTracks = yield* store.getTracksByIds(trackIds);
      const foundIds = new Set(foundTracks.map((track) => track.id));
      for (const trackId of trackIds) {
        if (!foundIds.has(trackId)) {
          return yield* subsonicError(request, 70, "Song not found", format);
        }
      }
      const submissionParam = params.get("submission")?.trim().toLowerCase();
      const isSubmission = submissionParam !== "false";
      if (isSubmission) {
        const times = params.getAll("time");
        const inputs = trackIds.map((trackId, index) => {
          const rawTime = times[index] ?? times[0];
          const parsedTime =
            rawTime !== undefined && rawTime.trim().length > 0
              ? Number.parseInt(rawTime.trim(), 10)
              : Number.NaN;
          const playedAtMs = Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : undefined;
          if (playedAtMs !== undefined) {
            return { trackId, positionMs: 0, playedAtMs };
          }
          return { trackId, positionMs: 0 };
        });
        const recorded = yield* store.recordPlayBatch(user.id, inputs, {
          preservePosition: true,
          source: "subsonic",
        });
        for (const entry of recorded.entries) {
          yield* hub.publishHistory(user.id, entry);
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

import { type LyricsDocument, type Track, TrackId } from "@grace/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as AuthService from "../auth/AuthService.ts";
import * as LibraryStore from "../library/LibraryStore.ts";
import * as MediaFiles from "../library/MediaFiles.ts";
import * as HttpConditional from "./HttpConditional.ts";

const SUBSONIC_VERSION = "1.16.1";
const SERVER_NAME = "grace-server";
const SERVER_VERSION = "0.1.0";

const subsonicOk = (payload: Record<string, unknown>, format: string) => {
  if (format === "xml") {
    return HttpServerResponse.text(
      `<?xml version="1.0" encoding="UTF-8"?><subsonic-response xmlns="http://subsonic.org/restapi" status="ok" version="${SUBSONIC_VERSION}" type="${SERVER_NAME}" serverVersion="${SERVER_VERSION}" openSubsonic="true"/>`,
      { status: 200, headers: { "content-type": "application/xml; charset=utf-8" } },
    );
  }
  return HttpServerResponse.jsonUnsafe({
    "subsonic-response": {
      status: "ok",
      version: SUBSONIC_VERSION,
      type: SERVER_NAME,
      serverVersion: SERVER_VERSION,
      openSubsonic: true,
      ...payload,
    },
  });
};

const subsonicError = (code: number, message: string, format: string) => {
  if (format === "xml") {
    return HttpServerResponse.text(
      `<?xml version="1.0" encoding="UTF-8"?><subsonic-response xmlns="http://subsonic.org/restapi" status="failed" version="${SUBSONIC_VERSION}" type="${SERVER_NAME}" serverVersion="${SERVER_VERSION}" openSubsonic="true"><error code="${code}" message="${message.replaceAll('"', "&quot;")}"/></subsonic-response>`,
      { status: 200, headers: { "content-type": "application/xml; charset=utf-8" } },
    );
  }
  return HttpServerResponse.jsonUnsafe({
    "subsonic-response": {
      status: "failed",
      version: SUBSONIC_VERSION,
      type: SERVER_NAME,
      serverVersion: SERVER_VERSION,
      openSubsonic: true,
      error: { code, message },
    },
  });
};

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
  ...(track.coverHash !== undefined ? { coverArt: track.coverHash } : {}),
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
  if (album.coverHash !== undefined) entry.coverArt = album.coverHash;
  return entry;
};

const subsonicRoutes = Effect.gen(function* () {
  const auth = yield* AuthService.AuthService;
  const store = yield* LibraryStore.LibraryStore;
  const media = yield* MediaFiles.MediaFiles;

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
        UnauthorizedError: () =>
          Effect.succeed(subsonicError(40, "Wrong username or password", format)),
        LibraryStoreError: () =>
          Effect.succeed(subsonicError(0, `Failed to execute ${method}`, format)),
        MediaFileNotFoundError: () =>
          Effect.succeed(subsonicError(70, "Requested media not found", format)),
        MediaFilePathViolationError: () =>
          Effect.succeed(subsonicError(50, "Forbidden media path", format)),
        MediaFileRangeError: ({ sizeBytes }) =>
          Effect.succeed(
            HttpServerResponse.empty({
              status: 416,
              headers: { "content-range": `bytes */${sizeBytes}` },
            }),
          ),
        MediaFileReadError: () =>
          Effect.succeed(subsonicError(0, "Failed to read media file", format)),
      }),
    );
  });

  const ping = handle("ping", (params, _req, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      return subsonicOk({}, format);
    }),
  );

  const extensions = handle("getOpenSubsonicExtensions", (params, _req, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      return subsonicOk(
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

  const license = handle("getLicense", (params, _req, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      return subsonicOk({ license: { valid: true } }, format);
    }),
  );

  const artists = handle("getArtists", (params, _req, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const list = yield* store.listArtists();
      return subsonicOk(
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

  const albumList2 = handle("getAlbumList2", (params, _req, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const size = Number.parseInt(params.get("size") ?? "50", 10);
      const albums = yield* store.listAlbums(undefined, Number.isFinite(size) ? size : 50);
      return subsonicOk(
        {
          albumList2: {
            album: albums.map(toSubsonicAlbum),
          },
        },
        format,
      );
    }),
  );

  const getSong = handle("getSong", (params, _req, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const id = params.get("id")?.trim();
      if (id === undefined || id.length === 0) {
        return subsonicError(10, "Missing required parameter: id", format);
      }
      const found = yield* store.getTrack(TrackId.make(id));
      if (Option.isNone(found)) {
        return subsonicError(70, "Song not found", format);
      }
      return subsonicOk({ song: toSubsonicSong(found.value) }, format);
    }),
  );

  const search3 = handle("search3", (params, _req, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const query = params.get("query") ?? "";
      const songCount = Number.parseInt(params.get("songCount") ?? "20", 10);
      const tracks = yield* store.searchTracks(query, Number.isFinite(songCount) ? songCount : 20);
      return subsonicOk(
        {
          searchResult3: {
            song: tracks.map(toSubsonicSong),
          },
        },
        format,
      );
    }),
  );

  const lyricsBySongId = handle("getLyricsBySongId", (params, _req, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const id = params.get("id")?.trim();
      if (id === undefined || id.length === 0) {
        return subsonicError(10, "Missing required parameter: id", format);
      }
      const doc = yield* store.getLyrics(TrackId.make(id));
      if (Option.isNone(doc)) {
        return subsonicOk({ lyricsList: { structuredLyrics: [] } }, format);
      }
      return subsonicOk(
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
        return subsonicError(10, "Missing required parameter: id", format);
      }
      const found = yield* store.getTrackFile(TrackId.make(id));
      if (Option.isNone(found)) {
        return subsonicError(70, "Song not found", format);
      }
      const rangeHeader = HttpConditional.readHeaderValue(request.headers, "range");
      const ifNoneMatchHeader = HttpConditional.readHeaderValue(request.headers, "if-none-match");
      const ifRangeHeader = HttpConditional.readHeaderValue(request.headers, "if-range");
      return yield* media.streamTrack({
        relPath: found.value.filePath,
        codec: found.value.track.codec,
        rangeHeader,
        etag: `${found.value.track.id}-${found.value.mtimeMs}`,
        ifNoneMatchHeader,
        ifRangeHeader,
        method: request.method,
      });
    }),
  );

  const coverArt = handle("getCoverArt", (params, request, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      const id = params.get("id")?.trim();
      if (id === undefined || id.length === 0) {
        return subsonicError(10, "Missing required parameter: id", format);
      }
      const cover = yield* store.getCover(id);
      if (Option.isNone(cover)) {
        return subsonicError(70, "Cover art not found", format);
      }
      return HttpConditional.respondWithConditionalBytes(request, {
        data: cover.value.data,
        contentType: cover.value.mimeType,
        etag: cover.value.hash,
        cacheControl: "private, max-age=31536000, immutable",
      });
    }),
  );

  const getPlayQueue = handle("getPlayQueue", (params, _req, format) =>
    Effect.gen(function* () {
      const user = yield* auth.authenticateSubsonicParams(params);
      const queue = yield* store.getQueue(user.id);
      const entries = yield* Effect.forEach(queue.trackIds, (trackId) => store.getTrack(trackId));
      const songs = entries.flatMap((item) =>
        Option.isSome(item) ? [toSubsonicSong(item.value)] : [],
      );
      return subsonicOk(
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

  const scrobble = handle("scrobble", (params, _req, format) =>
    Effect.gen(function* () {
      yield* auth.authenticateSubsonicParams(params);
      return subsonicOk({}, format);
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
    ["getArtists", artists],
    ["getAlbumList2", albumList2],
    ["getSong", getSong],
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

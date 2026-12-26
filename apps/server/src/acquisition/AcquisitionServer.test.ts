// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalFetchInEffect:off -- Tests cached YouTube disk streaming with real loopback HTTP requests and temp cache files.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { closeLoopbackServer, listenLoopbackServer } from "../testing/app.testkit.ts";
import { describe, expect, it } from "../testing/effectTest.ts";
import {
  buildYoutubeMatchQueries,
  createAcquisitionServer,
  matchYoutubeForSongWithSearch,
  primaryArtistCredit,
  scoreYoutubeCandidate,
  statDiskYoutubeAudio,
} from "./AcquisitionServer.ts";

const VIDEO_ID = "dQw4w9WgXcQ";

const makeTempCache = () =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grace-acq-test-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

const startCacheServer = (cacheDir: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const server = createAcquisitionServer({ youtubeCacheDir: cacheDir });
      const url = await listenLoopbackServer(server);
      return { server, url };
    }),
    ({ server }) =>
      Effect.promise(async () => {
        const closed = closeLoopbackServer(server);
        server.closeAllConnections();
        await closed;
      }),
  );

const writeAudioCache = async (
  cacheDir: string,
  id: string,
  bytes: Uint8Array,
  meta?: string,
): Promise<void> => {
  await NodeFSP.writeFile(NodePath.join(cacheDir, `${id}.audio`), bytes);
  if (meta !== undefined) {
    await NodeFSP.writeFile(NodePath.join(cacheDir, `${id}.json`), meta, "utf8");
  }
};

const webmBytes = (size: number): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(size);
  bytes.set([0x1a, 0x45, 0xdf, 0xa3], 0);
  for (let i = 4; i < size; i += 1) bytes[i] = i & 0xff;
  return bytes;
};

const fetchBytes = (url: string, init?: RequestInit) =>
  Effect.promise(async () => {
    const response = await fetch(url, init);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { response, bytes };
  });

const abortRangeRequest = (port: number, id: string) =>
  new Promise<void>((resolve) => {
    const request = NodeHttp.get(
      {
        host: "127.0.0.1",
        port,
        path: `/youtube/${id}/stream`,
        headers: { range: "bytes=0-4194303" },
      },
      (response) => {
        response.once("close", () => resolve());
        response.once("error", () => resolve());
        response.pause();
        response.destroy();
      },
    );
    request.once("error", () => resolve());
  });

describe("@grace/server/acquisition/AcquisitionServer YouTube disk cache", () => {
  it.effect(
    "streams cached disk audio for range and full requests with 416 and invalid-id handling",
    () =>
      Effect.gen(function* () {
        const cacheDir = yield* makeTempCache();
        const bytes = webmBytes(4096);
        yield* Effect.promise(() =>
          writeAudioCache(
            cacheDir,
            VIDEO_ID,
            bytes,
            JSON.stringify({ contentType: "audio/webm", codec: "opus" }),
          ),
        );
        const { url: baseUrl } = yield* startCacheServer(cacheDir);

        const range = yield* fetchBytes(`${baseUrl}/youtube/${VIDEO_ID}/stream`, {
          headers: { range: "bytes=100-199" },
        });
        expect(range.response.status).toBe(206);
        expect(range.response.headers.get("content-length")).toBe("100");
        expect(range.response.headers.get("content-range")).toBe("bytes 100-199/4096");
        expect(range.response.headers.get("accept-ranges")).toBe("bytes");
        expect(range.response.headers.get("content-type")).toBe("audio/webm");
        expect(range.response.headers.get("cache-control")).toBe("private, max-age=86400");
        expect(range.response.headers.get("x-grace-audio-codec")).toBe("opus");
        expect(range.response.headers.get("x-grace-audio-source")).toBe("youtube");
        expect(range.response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(range.bytes).toEqual(bytes.slice(100, 200));

        const suffix = yield* fetchBytes(`${baseUrl}/youtube/${VIDEO_ID}/stream`, {
          headers: { range: "bytes=-50" },
        });
        expect(suffix.response.status).toBe(206);
        expect(suffix.response.headers.get("content-range")).toBe("bytes 4046-4095/4096");
        expect(suffix.bytes).toEqual(bytes.slice(4046));

        const full = yield* fetchBytes(`${baseUrl}/youtube/${VIDEO_ID}/stream`);
        expect(full.response.status).toBe(200);
        expect(full.response.headers.get("content-length")).toBe("4096");
        expect(full.response.headers.get("content-range")).toBeNull();
        expect(full.response.headers.get("content-type")).toBe("audio/webm");
        expect(full.response.headers.get("x-grace-audio-codec")).toBe("opus");
        expect(full.bytes).toEqual(bytes);

        const invalidRange = yield* fetchBytes(`${baseUrl}/youtube/${VIDEO_ID}/stream`, {
          headers: { range: "bytes=5000-6000" },
        });
        expect(invalidRange.response.status).toBe(416);
        expect(invalidRange.response.headers.get("content-range")).toBe("bytes */4096");
        expect(invalidRange.response.headers.get("content-type")).toBe("audio/webm");
        expect(invalidRange.response.headers.get("x-grace-audio-codec")).toBe("opus");
        expect(invalidRange.bytes.byteLength).toBe(0);

        const malformedRange = yield* fetchBytes(`${baseUrl}/youtube/${VIDEO_ID}/stream`, {
          headers: { range: "bytes=abc" },
        });
        expect(malformedRange.response.status).toBe(416);
        expect(malformedRange.response.headers.get("content-range")).toBe("bytes */4096");

        const invalidId = yield* fetchBytes(`${baseUrl}/youtube/bad/stream`);
        expect(invalidId.response.status).toBe(404);
      }),
  );

  it.effect("probes only the first 16 bytes when metadata is corrupt or missing", () =>
    Effect.gen(function* () {
      const cacheDir = yield* makeTempCache();
      const webm = webmBytes(256);
      const mp4 = new Uint8Array(256);
      mp4.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 0);
      const corruptId = "corruptMet1";
      const missingMetaId = "missingMet1";
      yield* Effect.promise(() => writeAudioCache(cacheDir, corruptId, webm, "{not valid json"));
      yield* Effect.promise(() => writeAudioCache(cacheDir, missingMetaId, mp4));

      const { url: baseUrl } = yield* startCacheServer(cacheDir);

      const corrupt = yield* fetchBytes(`${baseUrl}/youtube/${corruptId}/stream`, {
        headers: { range: "bytes=0-15" },
      });
      expect(corrupt.response.status).toBe(206);
      expect(corrupt.response.headers.get("content-type")).toBe("audio/webm");
      expect(corrupt.response.headers.get("x-grace-audio-codec")).toBe("opus");
      expect(corrupt.response.headers.get("content-range")).toBe("bytes 0-15/256");
      expect(corrupt.bytes).toEqual(webm.slice(0, 16));

      const missing = yield* fetchBytes(`${baseUrl}/youtube/${missingMetaId}/stream`);
      expect(missing.response.status).toBe(200);
      expect(missing.response.headers.get("content-type")).toBe("audio/mp4");
      expect(missing.response.headers.get("x-grace-audio-codec")).toBe("aac");
      expect(missing.bytes).toEqual(mp4);
    }),
  );

  it.effect("statDiskYoutubeAudio deletes expired cache entries and rejects invalid IDs", () =>
    Effect.gen(function* () {
      const cacheDir = yield* makeTempCache();
      const expiredId = "expiredVid1";
      const freshId = "freshVid000";
      const bytes = webmBytes(128);
      yield* Effect.promise(() =>
        writeAudioCache(cacheDir, expiredId, bytes, JSON.stringify({ cachedAt: 0 })),
      );
      yield* Effect.promise(() =>
        writeAudioCache(
          cacheDir,
          freshId,
          bytes,
          JSON.stringify({ contentType: "audio/webm", codec: "opus" }),
        ),
      );

      const expired = yield* Effect.promise(() => statDiskYoutubeAudio(expiredId, cacheDir));
      expect(expired).toBeNull();
      expect(NodeFS.existsSync(NodePath.join(cacheDir, `${expiredId}.audio`))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(cacheDir, `${expiredId}.json`))).toBe(false);

      const fresh = yield* Effect.promise(() => statDiskYoutubeAudio(freshId, cacheDir));
      expect(fresh).toMatchObject({
        size: 128,
        contentType: "audio/webm",
        codec: "opus",
      });
      expect(NodeFS.existsSync(NodePath.join(cacheDir, `${freshId}.audio`))).toBe(true);

      const invalid = yield* Effect.promise(() => statDiskYoutubeAudio("bad", cacheDir));
      expect(invalid).toBeNull();
    }),
  );

  it.effect("cleans up aborted disk streams and keeps serving subsequent ranges", () =>
    Effect.gen(function* () {
      const cacheDir = yield* makeTempCache();
      const id = "abortVid001";
      const bytes = webmBytes(4 * 1024 * 1024);
      yield* Effect.promise(() =>
        writeAudioCache(
          cacheDir,
          id,
          bytes,
          JSON.stringify({ contentType: "audio/webm", codec: "opus" }),
        ),
      );
      const { server, url: baseUrl } = yield* startCacheServer(cacheDir);
      const port = Number(new URL(baseUrl).port);

      for (let i = 0; i < 4; i += 1) {
        yield* Effect.promise(() => abortRangeRequest(port, id));
      }

      const afterAbort = yield* fetchBytes(`${baseUrl}/youtube/${id}/stream`, {
        headers: { range: "bytes=0-99" },
      });
      expect(afterAbort.response.status).toBe(206);
      expect(afterAbort.response.headers.get("content-range")).toBe(
        `bytes 0-99/${bytes.byteLength}`,
      );
      expect(afterAbort.bytes).toEqual(bytes.slice(0, 100));
      expect(server.listening).toBe(true);
    }),
  );

  it("extracts primary artist and falls back when multi-artist YouTube queries return empty", async () => {
    const artist = "Harmonie, Thế Anh Shinichi, Jayden, Phạm Huyền Trân, Trần Thế Anh";
    const title = "Hơn Cả Nắm Tay";
    expect(primaryArtistCredit(artist)).toBe("Harmonie");
    expect(buildYoutubeMatchQueries(artist, title)).toEqual([
      `${artist} ${title} audio`,
      `Harmonie ${title}`,
      `Harmonie ${title} audio`,
    ]);

    const seenQueries: string[] = [];
    const matched = await matchYoutubeForSongWithSearch(artist, title, 0, async (query) => {
      seenQueries.push(query);
      if (query.includes("Jayden")) return [];
      return [
        {
          id: "AdUwCd1A7IM",
          title: "Chính Em Mà",
          channel: "Harmonie - Topic",
          durationMs: 205_000,
          webpageUrl: "https://www.youtube.com/watch?v=AdUwCd1A7IM",
        },
        {
          id: "Us6Ictt9oCI",
          title: "Hơn Cả Nắm Tay - Harmonie ft. Thế Anh Shinichi (Prod. Jayden)",
          channel: "Chang",
          durationMs: 214_000,
          webpageUrl: "https://www.youtube.com/watch?v=Us6Ictt9oCI",
        },
        {
          id: "Mm7YXdp1Yr8",
          title: "Hơn Cả Nắm Tay (feat. Thế Anh Shinichi)",
          channel: "Harmonie - Topic",
          durationMs: 214_000,
          webpageUrl: "https://www.youtube.com/watch?v=Mm7YXdp1Yr8",
        },
      ];
    });

    expect(seenQueries).toEqual([`${artist} ${title} audio`, `Harmonie ${title}`]);
    expect(matched.best?.id).toBe("Mm7YXdp1Yr8");
    expect(matched.candidates.map((candidate) => candidate.id)).toEqual([
      "Mm7YXdp1Yr8",
      "Us6Ictt9oCI",
      "AdUwCd1A7IM",
    ]);
  });

  it("never lets a Topic channel bonus outrank a matching title", () => {
    const artist = "Harmonie, Thế Anh Shinichi, Jayden, Phạm Huyền Trân, Trần Thế Anh";
    const title = "Hơn Cả Nắm Tay";
    const wrongSongTopic = scoreYoutubeCandidate(
      {
        id: "AdUwCd1A7IM",
        title: "Chính Em Mà",
        channel: "Harmonie - Topic",
        durationMs: 205_000,
        webpageUrl: "https://www.youtube.com/watch?v=AdUwCd1A7IM",
      },
      artist,
      title,
      0,
    );
    const rightSongNonTopic = scoreYoutubeCandidate(
      {
        id: "Us6Ictt9oCI",
        title: "Hơn Cả Nắm Tay - Harmonie ft. Thế Anh Shinichi (Prod. Jayden)",
        channel: "Chang",
        durationMs: 214_000,
        webpageUrl: "https://www.youtube.com/watch?v=Us6Ictt9oCI",
      },
      artist,
      title,
      0,
    );
    expect(rightSongNonTopic).toBeGreaterThan(wrongSongTopic);
  });
});

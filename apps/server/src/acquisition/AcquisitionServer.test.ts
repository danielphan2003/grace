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
  isYoutubeDurationMismatch,
  lookupLyrics,
  matchYoutubeForSongWithSearch,
  primaryArtistCredit,
  proxyDirectYoutubeStream,
  resetLyricsCacheForTest,
  scoreYoutubeCandidate,
  statDiskYoutubeAudio,
} from "./AcquisitionServer.ts";
import { resetBetterLyricsThrottleForTest } from "./LyricsFetcher.ts";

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

const LYRICS_CACHE_LRC = [
  "[00:01.00]alpha line one",
  "[00:04.00]beta line two",
  "[00:07.00]gamma line three",
  "[00:10.00]delta line four",
  "[00:13.00]epsilon line five",
].join("\n");

const LYRICS_CACHE_WORD_TTML = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word">
  <body dur="03:20.000">
    <div>
      <p begin="00:01.000" end="00:03.000"><span begin="00:01.000" end="00:01.500">alpha</span><span begin="00:01.500" end="00:03.000"> line one</span></p>
      <p begin="00:04.000" end="00:06.000"><span begin="00:04.000" end="00:04.500">beta</span><span begin="00:04.500" end="00:06.000"> line two</span></p>
      <p begin="00:07.000" end="00:09.000"><span begin="00:07.000" end="00:07.500">gamma</span><span begin="00:07.500" end="00:09.000"> line three</span></p>
      <p begin="00:10.000" end="00:12.000"><span begin="00:10.000" end="00:10.500">delta</span><span begin="00:10.500" end="00:12.000"> line four</span></p>
      <p begin="00:13.000" end="00:15.000"><span begin="00:13.000" end="00:13.500">epsilon</span><span begin="00:13.500" end="00:15.000"> line five</span></p>
    </div>
  </body>
</tt>`;

const LYRICS_CACHE_LINE_TTML = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Line">
  <body dur="03:20.000">
    <div>
      <p begin="00:01.000" end="00:03.000">alpha line one</p>
      <p begin="00:04.000" end="00:06.000">beta line two</p>
      <p begin="00:07.000" end="00:09.000">gamma line three</p>
      <p begin="00:10.000" end="00:12.000">delta line four</p>
      <p begin="00:13.000" end="00:15.000">epsilon line five</p>
    </div>
  </body>
</tt>`;

const LYRICS_CACHE_LRC_V2 = [
  "[00:01.00]fresh line one",
  "[00:04.00]fresh line two",
  "[00:07.00]fresh line three",
  "[00:10.00]fresh line four",
  "[00:13.00]fresh line five",
].join("\n");

const requestUrlString = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const flushMicrotasks = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};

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

  it("rejects implausibly short YouTube clips and selects the full-length result", async () => {
    const short = {
      id: "SHORTVID001",
      title: "Indelible - Use of indelible pencil",
      channel: "DreAw - Topic",
      durationMs: 15_000,
      webpageUrl: "https://www.youtube.com/watch?v=SHORTVID001",
    };
    const full = {
      id: "FULLVID0001",
      title: "Indelible",
      channel: "DreAw - Topic",
      durationMs: 193_000,
      webpageUrl: "https://www.youtube.com/watch?v=FULLVID0001",
    };
    expect(isYoutubeDurationMismatch(short.durationMs, 193_000)).toBe(true);
    expect(isYoutubeDurationMismatch(full.durationMs, 193_000)).toBe(false);

    const seenQueries: string[] = [];
    const matched = await matchYoutubeForSongWithSearch(
      "DreAw, FiGDee",
      "Indelible",
      193_000,
      async (query) => {
        seenQueries.push(query);
        return query.includes("DreAw, FiGDee") ? [short] : [short, full];
      },
    );
    expect(seenQueries.length).toBeGreaterThanOrEqual(2);
    expect(matched.best?.id).toBe(full.id);
    expect(matched.candidates.map((candidate) => candidate.id)).toEqual([full.id, short.id]);
  });

  it("returns no automatic match when only duration-mismatched YouTube clips exist", async () => {
    const short = {
      id: "SHORTVID002",
      title: "Indelible",
      channel: "DreAw - Topic",
      durationMs: 15_000,
      webpageUrl: "https://www.youtube.com/watch?v=SHORTVID002",
    };
    const matched = await matchYoutubeForSongWithSearch("DreAw", "Indelible", 193_000, async () => [
      short,
    ]);
    expect(matched.best).toBeNull();
    expect(matched.candidates.map((candidate) => candidate.id)).toEqual([short.id]);
  });

  it("penalizes piano/instrumental derivatives and prefers the official artist channel", async () => {
    const artist = "Hikaru Utada";
    const title = "真夏の通り雨 - Manatsu No Tooriame";
    const durationMs = 339_000;
    const piano = {
      id: "zkn9axtNL84",
      title:
        "Manatsu no Tooriame 真夏の通り雨 (Piano & String Version) - 宇多田ヒカル Utada Hikaru",
      channel: "SamYungOfficial",
      durationMs: 321_000,
      webpageUrl: "https://www.youtube.com/watch?v=zkn9axtNL84",
    };
    const fan = {
      id: "5Ps7RMg6qjY",
      title: "[ 真夏の通り雨 ] 宇多田ヒカル Hikaru Utada",
      channel: "necoicon531",
      durationMs: 343_000,
      webpageUrl: "https://www.youtube.com/watch?v=5Ps7RMg6qjY",
    };
    const official = {
      id: "f_M3V4C8nWY",
      title: "宇多田ヒカル - 真夏の通り雨",
      channel: "Hikaru Utada",
      durationMs: 345_000,
      webpageUrl: "https://www.youtube.com/watch?v=f_M3V4C8nWY",
    };
    expect(scoreYoutubeCandidate(official, artist, title, durationMs)).toBeGreaterThan(
      scoreYoutubeCandidate(piano, artist, title, durationMs),
    );
    expect(scoreYoutubeCandidate(official, artist, title, durationMs)).toBeGreaterThan(
      scoreYoutubeCandidate(fan, artist, title, durationMs),
    );

    const matched = await matchYoutubeForSongWithSearch(artist, title, durationMs, async () => [
      piano,
      official,
      fan,
    ]);
    expect(matched.best?.id).toBe(official.id);
    expect(matched.candidates.map((candidate) => candidate.id)).toEqual([
      official.id,
      fan.id,
      piano.id,
    ]);
  });

  it("does not auto-select derivative-only YouTube results", async () => {
    const piano = {
      id: "zkn9axtNL84",
      title:
        "Manatsu no Tooriame 真夏の通り雨 (Piano & String Version) - 宇多田ヒカル Utada Hikaru",
      channel: "SamYungOfficial",
      durationMs: 321_000,
      webpageUrl: "https://www.youtube.com/watch?v=zkn9axtNL84",
    };
    const matched = await matchYoutubeForSongWithSearch(
      "Hikaru Utada",
      "真夏の通り雨 - Manatsu No Tooriame",
      339_000,
      async () => [piano],
    );
    expect(matched.best).toBeNull();
  });
});

describe("@grace/server/acquisition/AcquisitionServer proxyDirectYoutubeStream", () => {
  const TOTAL_SIZE = 1_600_000;
  const FIRST_CHUNK = 512 * 1024;
  const PROBE_BYTES = 64 * 1024;
  const PROBE_START = TOTAL_SIZE - PROBE_BYTES;
  const EXPIRES_AT = 1_900_000_000_000;

  const makePayload = (size: number): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) out[i] = (i * 31 + 7) & 0xff;
    return out;
  };

  const makeDeferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const makeTrackedBody = (slice: Uint8Array, onCancel?: () => void) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (slice.byteLength > 0) controller.enqueue(slice);
        controller.close();
      },
      cancel() {
        onCancel?.();
      },
    });

  const makeMockProvider = (
    streams: ReadonlyArray<{
      readonly url: string;
      readonly contentLength: number;
      readonly contentType: string;
      readonly codec: string;
      readonly itag?: string;
      readonly clientName: "IOS" | "ANDROID_VR";
      readonly userAgent: string;
      readonly expiresAt: number;
    }>,
  ) =>
    ({
      stream: async (_id: string, skipped: ReadonlySet<string>) =>
        streams.find((entry) => !skipped.has(entry.clientName)) ?? null,
    }) as never;

  const runProxy = async (
    deps: Parameters<typeof proxyDirectYoutubeStream>[3],
    rangeHeader?: string,
  ) => {
    const server = NodeHttp.createServer((request, response) => {
      void proxyDirectYoutubeStream(VIDEO_ID, request, response, deps).then((handled) => {
        if (!handled && !response.writableEnded) {
          response.writeHead(404);
          response.end();
        }
      });
    });
    const url = await listenLoopbackServer(server);
    try {
      const headers = rangeHeader !== undefined ? { range: rangeHeader } : undefined;
      const res = await fetch(url, { headers });
      const body = new Uint8Array(await res.arrayBuffer());
      return { res, body };
    } finally {
      const closed = closeLoopbackServer(server);
      server.closeAllConnections();
      await closed;
    }
  };

  it("dispatches tail probe and first chunk concurrently and streams exact multi-chunk payload", async () => {
    const payload = makePayload(TOTAL_SIZE);
    const seenRanges: Array<string> = [];
    const bothStarted = makeDeferred<void>();
    const probeResponse = makeDeferred<Response>();
    const firstChunkResponse = makeDeferred<Response>();
    let probeCancelled = false;

    const mockFetch: (
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response> = async (input, init) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      seenRanges.push(range);
      expect(String(input)).toBe("https://rr1.googlevideo.com/good");
      if (range === `bytes=${PROBE_START}-${TOTAL_SIZE - 1}`) {
        if (seenRanges.length === 2) bothStarted.resolve();
        await bothStarted.promise;
        return probeResponse.promise;
      }
      if (range === `bytes=0-${FIRST_CHUNK - 1}`) {
        if (seenRanges.length === 2) bothStarted.resolve();
        await bothStarted.promise;
        return firstChunkResponse.promise;
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (match === null) throw new Error(`unexpected range: ${range}`);
      const start = Number(match[1]);
      const end = Number(match[2]);
      return new Response(makeTrackedBody(payload.slice(start, end + 1)), {
        status: 206,
        headers: { "content-range": `bytes ${start}-${end}/${TOTAL_SIZE}` },
      });
    };

    const proxyPromise = runProxy({
      getYoutube: async () =>
        makeMockProvider([
          {
            url: "https://rr1.googlevideo.com/good",
            contentLength: TOTAL_SIZE,
            contentType: "audio/webm",
            codec: "opus",
            clientName: "ANDROID_VR",
            userAgent: "test-agent",
            expiresAt: EXPIRES_AT,
          },
        ]),
      fetch: mockFetch,
    });

    // Resolves ONLY if both probe and first slice are dispatched before either completes.
    await bothStarted.promise;
    expect(seenRanges).toContain(`bytes=${PROBE_START}-${TOTAL_SIZE - 1}`);
    expect(seenRanges).toContain(`bytes=0-${FIRST_CHUNK - 1}`);

    probeResponse.resolve(
      new Response(
        makeTrackedBody(payload.slice(PROBE_START), () => {
          probeCancelled = true;
        }),
        {
          status: 206,
          headers: { "content-range": `bytes ${PROBE_START}-${TOTAL_SIZE - 1}/${TOTAL_SIZE}` },
        },
      ),
    );
    firstChunkResponse.resolve(
      new Response(makeTrackedBody(payload.slice(0, FIRST_CHUNK)), {
        status: 206,
        headers: { "content-range": `bytes 0-${FIRST_CHUNK - 1}/${TOTAL_SIZE}` },
      }),
    );

    const { res, body } = await proxyPromise;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/webm");
    expect(res.headers.get("content-length")).toBe(String(TOTAL_SIZE));
    expect(res.headers.get("x-grace-audio-codec")).toBe("opus");
    expect(res.headers.get("x-grace-youtube-client")).toBe("ANDROID_VR");
    expect(body).toEqual(payload);
    expect(probeCancelled).toBe(true);
  });

  it("streams the first direct chunk immediately and continues from the matching background download", async () => {
    const payload = makePayload(TOTAL_SIZE);
    const seenRanges: Array<string> = [];
    const downloadCalls: Array<{ id: string; cacheDir: string; formatId: string }> = [];
    let downloadStarted = false;

    const mockFetch: (
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response> = async (_input, init) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      seenRanges.push(range);
      if (range === `bytes=0-${FIRST_CHUNK - 1}`) {
        return new Response(makeTrackedBody(payload.slice(0, FIRST_CHUNK)), {
          status: 206,
          headers: { "content-range": `bytes 0-${FIRST_CHUNK - 1}/${TOTAL_SIZE}` },
        });
      }
      return new Response("forbidden", { status: 403 });
    };

    const cacheDir = "/tmp/grace-yt-hybrid-test";
    const { res, body } = await runProxy({
      getYoutube: async () =>
        makeMockProvider([
          {
            url: "https://rr1.googlevideo.com/capped-direct",
            contentLength: TOTAL_SIZE,
            contentType: "audio/webm",
            codec: "opus",
            itag: "251",
            clientName: "ANDROID_VR",
            userAgent: "test-agent",
            expiresAt: EXPIRES_AT,
          },
        ]),
      fetch: mockFetch,
      cacheDir,
      download: async (id, dir, formatId) => {
        downloadCalls.push({ id, cacheDir: dir, formatId });
        downloadStarted = true;
        return {
          data: Buffer.from(payload),
          contentType: "audio/webm",
          codec: "opus",
          expiresAt: EXPIRES_AT,
        };
      },
    });

    expect(downloadStarted).toBe(true);
    expect(downloadCalls).toEqual([{ id: VIDEO_ID, cacheDir, formatId: "251" }]);
    expect(seenRanges).not.toContain(`bytes=${PROBE_START}-${TOTAL_SIZE - 1}`);
    expect(seenRanges).toContain(`bytes=0-${FIRST_CHUNK - 1}`);
    expect(seenRanges).toContain(
      `bytes=${FIRST_CHUNK}-${Math.min(TOTAL_SIZE - 1, FIRST_CHUNK + 1024 * 1024 - 1)}`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(TOTAL_SIZE));
    expect(res.headers.get("x-grace-youtube-client")).toBe("ANDROID_VR");
    expect(body).toEqual(payload);
  });

  it("does not splice a different-itag background download into a direct stream", async () => {
    const payload = makePayload(TOTAL_SIZE);
    const mockFetch: (
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response> = async (_input, init) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      if (range === `bytes=0-${FIRST_CHUNK - 1}`) {
        return new Response(makeTrackedBody(payload.slice(0, FIRST_CHUNK)), {
          status: 206,
          headers: { "content-range": `bytes 0-${FIRST_CHUNK - 1}/${TOTAL_SIZE}` },
        });
      }
      return new Response("forbidden", { status: 403 });
    };
    const server = NodeHttp.createServer((request, response) => {
      void proxyDirectYoutubeStream(VIDEO_ID, request, response, {
        getYoutube: async () =>
          makeMockProvider([
            {
              url: "https://rr1.googlevideo.com/aac-direct",
              contentLength: TOTAL_SIZE,
              contentType: "audio/mp4",
              codec: "aac",
              itag: "140",
              clientName: "ANDROID_VR",
              userAgent: "test-agent",
              expiresAt: EXPIRES_AT,
            },
          ]),
        fetch: mockFetch,
        download: async () => ({
          data: Buffer.from(makePayload(TOTAL_SIZE)),
          contentType: "audio/webm",
          codec: "opus",
          itag: "251",
          expiresAt: EXPIRES_AT,
        }),
      });
    });
    const url = await listenLoopbackServer(server);
    try {
      const outcome = await new Promise<{ aborted: boolean; bytes: number }>((resolve, reject) => {
        const req = NodeHttp.get(url, (response) => {
          let bytes = 0;
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.byteLength;
          });
          response.on("aborted", () => resolve({ aborted: true, bytes }));
          response.on("end", () => resolve({ aborted: false, bytes }));
          response.on("error", () => resolve({ aborted: true, bytes }));
        });
        req.on("error", reject);
      });
      expect(outcome.aborted).toBe(true);
      expect(outcome.bytes).toBeLessThan(TOTAL_SIZE);
    } finally {
      const closed = closeLoopbackServer(server);
      server.closeAllConnections();
      await closed;
    }
  });

  it("cancels and aborts in-flight first chunk when probe fails and falls back to next client", async () => {
    const payload = makePayload(TOTAL_SIZE);
    let firstBodyCancelled = false;
    let firstSignalAborted = false;
    const seenUrls: Array<string> = [];

    const mockFetch: (
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response> = async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      const range = new Headers(init?.headers).get("range") ?? "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (match === null) throw new Error(`unexpected range: ${range}`);
      const start = Number(match[1]);
      const end = Number(match[2]);

      if (url.endsWith("/capped-ios")) {
        if (range === `bytes=0-${FIRST_CHUNK - 1}`) {
          init?.signal?.addEventListener("abort", () => {
            firstSignalAborted = true;
          });
          return new Response(
            makeTrackedBody(payload.slice(0, FIRST_CHUNK), () => {
              firstBodyCancelled = true;
            }),
            {
              status: 206,
              headers: { "content-range": `bytes 0-${FIRST_CHUNK - 1}/${TOTAL_SIZE}` },
            },
          );
        }
        return new Response("forbidden", { status: 403 });
      }

      return new Response(makeTrackedBody(payload.slice(start, end + 1)), {
        status: 206,
        headers: { "content-range": `bytes ${start}-${end}/${TOTAL_SIZE}` },
      });
    };

    const { res, body } = await runProxy({
      getYoutube: async () =>
        makeMockProvider([
          {
            url: "https://rr1.googlevideo.com/capped-ios",
            contentLength: TOTAL_SIZE,
            contentType: "audio/mp4",
            codec: "aac",
            clientName: "IOS",
            userAgent: "ios-agent",
            expiresAt: EXPIRES_AT,
          },
          {
            url: "https://rr2.googlevideo.com/good-vr",
            contentLength: TOTAL_SIZE,
            contentType: "audio/webm",
            codec: "opus",
            clientName: "ANDROID_VR",
            userAgent: "vr-agent",
            expiresAt: EXPIRES_AT,
          },
        ]),
      fetch: mockFetch,
    });

    expect(firstSignalAborted).toBe(true);
    expect(firstBodyCancelled).toBe(true);
    expect(seenUrls.some((u) => u.endsWith("/capped-ios"))).toBe(true);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-grace-youtube-client")).toBe("ANDROID_VR");
    expect(res.headers.get("x-grace-audio-codec")).toBe("opus");
    expect(body).toEqual(payload);
  });

  it("handles first chunk rejection and 403 without unhandled rejections and falls back", async () => {
    const payload = makePayload(TOTAL_SIZE);
    let errorBodyCancelled = false;

    const mockFetch: (
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response> = async (input, init) => {
      const url = String(input);
      const range = new Headers(init?.headers).get("range") ?? "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (match === null) throw new Error(`unexpected range: ${range}`);
      const start = Number(match[1]);
      const end = Number(match[2]);

      if (url.endsWith("/reject-first") && start === 0) {
        throw new Error("simulated network reset");
      }
      if (url.endsWith("/403-first") && start === 0) {
        return new Response(
          makeTrackedBody(new Uint8Array([1, 2, 3]), () => {
            errorBodyCancelled = true;
          }),
          { status: 403 },
        );
      }
      return new Response(makeTrackedBody(payload.slice(start, end + 1)), {
        status: 206,
        headers: { "content-range": `bytes ${start}-${end}/${TOTAL_SIZE}` },
      });
    };

    const { res, body } = await runProxy(
      {
        getYoutube: async () =>
          makeMockProvider([
            {
              url: "https://rr1.googlevideo.com/reject-first",
              contentLength: TOTAL_SIZE,
              contentType: "audio/mp4",
              codec: "aac",
              clientName: "IOS",
              userAgent: "ios-agent",
              expiresAt: EXPIRES_AT,
            },
            {
              url: "https://rr2.googlevideo.com/403-first",
              contentLength: TOTAL_SIZE,
              contentType: "audio/webm",
              codec: "opus",
              clientName: "ANDROID_VR",
              userAgent: "vr-agent",
              expiresAt: EXPIRES_AT,
            },
          ]),
        fetch: mockFetch,
      },
      `bytes=0-${TOTAL_SIZE - 1}`,
    );

    expect(errorBodyCancelled).toBe(true);
    expect(res.status).toBe(404);
    expect(body.byteLength).toBe(0);
  });

  it("skips tail probe when requested range fits within first chunk plus probe window", async () => {
    const smallTotal = 400 * 1024;
    const payload = makePayload(smallTotal);
    const seenRanges: Array<string> = [];

    const mockFetch: (
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response> = async (_input, init) => {
      const range = new Headers(init?.headers).get("range") ?? "";
      seenRanges.push(range);
      return new Response(makeTrackedBody(payload), {
        status: 206,
        headers: { "content-range": `bytes 0-${smallTotal - 1}/${smallTotal}` },
      });
    };

    const { res, body } = await runProxy({
      getYoutube: async () =>
        makeMockProvider([
          {
            url: "https://rr1.googlevideo.com/small",
            contentLength: smallTotal,
            contentType: "audio/webm",
            codec: "opus",
            clientName: "ANDROID_VR",
            userAgent: "vr-agent",
            expiresAt: EXPIRES_AT,
          },
        ]),
      fetch: mockFetch,
    });

    expect(seenRanges).toEqual([`bytes=0-${smallTotal - 1}`]);
    expect(res.status).toBe(200);
    expect(body).toEqual(payload);
  });

  it("handles probe throw when first chunk rejects without unhandled rejections", async () => {
    const mockFetch: (
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response> = async () => {
      throw new Error("simulated network down");
    };

    const { res, body } = await runProxy({
      getYoutube: async () =>
        makeMockProvider([
          {
            url: "https://rr1.googlevideo.com/down",
            contentLength: TOTAL_SIZE,
            contentType: "audio/webm",
            codec: "opus",
            clientName: "ANDROID_VR",
            userAgent: "vr-agent",
            expiresAt: EXPIRES_AT,
          },
        ]),
      fetch: mockFetch,
    });

    expect(res.status).toBe(404);
    expect(body.byteLength).toBe(0);
  });

  it("cancels rejected 403 first chunk body and falls back to healthy client", async () => {
    const payload = makePayload(TOTAL_SIZE);
    let errorBodyCancelled = false;

    const mockFetch: (
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise<Response> = async (input, init) => {
      const url = String(input);
      const range = new Headers(init?.headers).get("range") ?? "";
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (match === null) throw new Error(`unexpected range: ${range}`);
      const start = Number(match[1]);
      const end = Number(match[2]);

      if (url.endsWith("/403-first") && start === 0) {
        return new Response(
          makeTrackedBody(new Uint8Array([1, 2, 3]), () => {
            errorBodyCancelled = true;
          }),
          { status: 403 },
        );
      }
      return new Response(makeTrackedBody(payload.slice(start, end + 1)), {
        status: 206,
        headers: { "content-range": `bytes ${start}-${end}/${TOTAL_SIZE}` },
      });
    };

    const { res, body } = await runProxy(
      {
        getYoutube: async () =>
          makeMockProvider([
            {
              url: "https://rr1.googlevideo.com/403-first",
              contentLength: TOTAL_SIZE,
              contentType: "audio/mp4",
              codec: "aac",
              clientName: "IOS",
              userAgent: "ios-agent",
              expiresAt: EXPIRES_AT,
            },
            {
              url: "https://rr2.googlevideo.com/healthy",
              contentLength: TOTAL_SIZE,
              contentType: "audio/webm",
              codec: "opus",
              clientName: "ANDROID_VR",
              userAgent: "vr-agent",
              expiresAt: EXPIRES_AT,
            },
          ]),
        fetch: mockFetch,
      },
      `bytes=0-${TOTAL_SIZE - 1}`,
    );

    expect(errorBodyCancelled).toBe(true);
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 0-${TOTAL_SIZE - 1}/${TOTAL_SIZE}`);
    expect(res.headers.get("x-grace-youtube-client")).toBe("ANDROID_VR");
    expect(body).toEqual(payload);
  });
});

describe("@grace/server/acquisition/AcquisitionServer lyrics cache", () => {
  it.effect("serves repeated /lyrics lookups from cache without provider requests", () =>
    Effect.gen(function* () {
      resetBetterLyricsThrottleForTest();
      const cacheDir = yield* makeTempCache();
      const { url: baseUrl } = yield* startCacheServer(cacheDir);
      const origFetch = globalThis.fetch;
      let lrclibRequests = 0;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrlString(input);
        if (url.startsWith(baseUrl)) return origFetch(input, init);
        if (url.includes("lrclib.net")) {
          lrclibRequests += 1;
          return new Response(JSON.stringify({ syncedLyrics: LYRICS_CACHE_LRC }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const queryUrl = `${baseUrl}/lyrics?artist=${encodeURIComponent("Cache Artist")}&title=${encodeURIComponent("Cache Song")}&album=${encodeURIComponent("Cache Album")}&durationMs=200000`;
          const first = yield* Effect.promise(() => origFetch(queryUrl));
          expect(first.status).toBe(200);
          const firstPayload = (yield* Effect.promise(() => first.json())) as {
            readonly source?: string;
            readonly level?: string;
          };
          expect(firstPayload.source).toBe("lrclib");
          expect(firstPayload.level).toBe("line");
          const requestsAfterFirst = lrclibRequests;
          expect(requestsAfterFirst).toBe(1);
          const second = yield* Effect.promise(() => origFetch(queryUrl));
          expect(second.status).toBe(200);
          expect(yield* Effect.promise(() => second.json())).toEqual(firstPayload);
          expect(lrclibRequests).toBe(requestsAfterFirst);
        }),
        Effect.sync(() => {
          globalThis.fetch = origFetch;
          resetBetterLyricsThrottleForTest();
        }),
      );
    }),
  );

  it.effect("upgrades a cached line result when word timing arrives later", () =>
    Effect.gen(function* () {
      resetBetterLyricsThrottleForTest();
      const origFetch = globalThis.fetch;
      let betterRequests = 0;
      let resolveBetterStarted!: () => void;
      const betterStarted = new Promise<void>((resolve) => {
        resolveBetterStarted = resolve;
      });
      let resolveBetterResponse!: (response: Response) => void;
      const betterResponse = new Promise<Response>((resolve) => {
        resolveBetterResponse = resolve;
      });
      let resolveUpgradeApplied!: () => void;
      const upgradeApplied = new Promise<void>((resolve) => {
        resolveUpgradeApplied = resolve;
      });
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = requestUrlString(input);
        if (url.includes("lrclib.net")) {
          return new Response(JSON.stringify({ syncedLyrics: LYRICS_CACHE_LRC }), { status: 200 });
        }
        if (url.includes("api.betterlyrics.org")) {
          betterRequests += 1;
          resolveBetterStarted();
          return betterResponse;
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const first = yield* Effect.promise(() =>
            lookupLyrics("Upgrade Artist", "Upgrade Song", "Upgrade Album", 200_000, {
              onUpgradeApplied: () => resolveUpgradeApplied(),
            }),
          );
          expect(first.source).toBe("lrclib");
          expect(first.level).toBe("line");
          expect(betterRequests).toBe(1);
          yield* Effect.promise(() => betterStarted);
          resolveBetterResponse(
            new Response(JSON.stringify({ ttml: LYRICS_CACHE_WORD_TTML }), { status: 200 }),
          );
          yield* Effect.promise(() => upgradeApplied);
          const second = yield* Effect.promise(() =>
            lookupLyrics("Upgrade Artist", "Upgrade Song", "Upgrade Album", 200_000),
          );
          expect(second.source).toBe("betterlyrics");
          expect(second.level).toBe("word");
          expect(betterRequests).toBe(1);
        }),
        Effect.sync(() => {
          globalThis.fetch = origFetch;
          resetBetterLyricsThrottleForTest();
        }),
      );
    }),
  );

  it.effect("promotes a late line TTML upgrade and serves it idempotently", () =>
    Effect.gen(function* () {
      resetLyricsCacheForTest();
      resetBetterLyricsThrottleForTest();
      const origFetch = globalThis.fetch;
      let betterRequests = 0;
      let resolveBetterStarted!: () => void;
      const betterStarted = new Promise<void>((resolve) => {
        resolveBetterStarted = resolve;
      });
      let resolveBetterResponse!: (response: Response) => void;
      const betterResponse = new Promise<Response>((resolve) => {
        resolveBetterResponse = resolve;
      });
      let upgradeCount = 0;
      let resolveUpgradeApplied!: () => void;
      const upgradeApplied = new Promise<void>((resolve) => {
        resolveUpgradeApplied = resolve;
      });
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = requestUrlString(input);
        if (url.includes("lrclib.net")) {
          return new Response(JSON.stringify({ syncedLyrics: LYRICS_CACHE_LRC }), { status: 200 });
        }
        if (url.includes("api.betterlyrics.org")) {
          betterRequests += 1;
          if (betterRequests === 1) {
            resolveBetterStarted();
            return betterResponse;
          }
          return new Response("not found", { status: 404 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const first = yield* Effect.promise(() =>
            lookupLyrics("Line Ttml Artist", "Line Ttml Song", "Line Ttml Album", 200_000, {
              onUpgradeApplied: () => {
                upgradeCount += 1;
                resolveUpgradeApplied();
              },
            }),
          );
          expect(first.source).toBe("lrclib");
          expect(first.level).toBe("line");
          expect(first.extension).toBe(".lrc");
          yield* Effect.promise(() => betterStarted);
          resolveBetterResponse(
            new Response(JSON.stringify({ ttml: LYRICS_CACHE_LINE_TTML }), { status: 200 }),
          );
          yield* Effect.promise(() => upgradeApplied);
          expect(upgradeCount).toBe(1);
          const second = yield* Effect.promise(() =>
            lookupLyrics("Line Ttml Artist", "Line Ttml Song", "Line Ttml Album", 200_000),
          );
          expect(second.source).toBe("betterlyrics");
          expect(second.level).toBe("line");
          expect(second.extension).toBe(".ttml");
          expect(upgradeCount).toBe(1);
          expect(betterRequests).toBe(1);
        }),
        Effect.sync(() => {
          globalThis.fetch = origFetch;
          resetBetterLyricsThrottleForTest();
          resetLyricsCacheForTest();
        }),
      );
    }),
  );

  it.effect("ignores a stale background upgrade after a newer cache entry exists", () =>
    Effect.gen(function* () {
      resetLyricsCacheForTest();
      resetBetterLyricsThrottleForTest();
      const origFetch = globalThis.fetch;
      let lrclibRequests = 0;
      let betterRequests = 0;
      let resolveBetterStarted!: () => void;
      const betterStarted = new Promise<void>((resolve) => {
        resolveBetterStarted = resolve;
      });
      let resolveBetterResponse!: (response: Response) => void;
      const betterResponse = new Promise<Response>((resolve) => {
        resolveBetterResponse = resolve;
      });
      let upgradeCount = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = requestUrlString(input);
        if (url.includes("lrclib.net")) {
          lrclibRequests += 1;
          return new Response(
            JSON.stringify({
              syncedLyrics: lrclibRequests === 1 ? LYRICS_CACHE_LRC : LYRICS_CACHE_LRC_V2,
            }),
            { status: 200 },
          );
        }
        if (url.includes("api.betterlyrics.org")) {
          betterRequests += 1;
          if (betterRequests === 1) {
            resolveBetterStarted();
            return betterResponse;
          }
          return new Response("not found", { status: 404 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const first = yield* Effect.promise(() =>
            lookupLyrics("Race Artist", "Race Song", "Race Album", 200_000, {
              onUpgradeApplied: () => {
                upgradeCount += 1;
              },
            }),
          );
          expect(first.source).toBe("lrclib");
          expect(first.content).toContain("alpha line one");
          yield* Effect.promise(() => betterStarted);
          resetLyricsCacheForTest();
          const second = yield* Effect.promise(() =>
            lookupLyrics("Race Artist", "Race Song", "Race Album", 200_000),
          );
          expect(second.source).toBe("lrclib");
          expect(second.level).toBe("line");
          expect(second.content).toContain("fresh line one");
          expect(lrclibRequests).toBe(2);
          resolveBetterResponse(
            new Response(JSON.stringify({ ttml: LYRICS_CACHE_WORD_TTML }), { status: 200 }),
          );
          yield* Effect.promise(flushMicrotasks);
          expect(upgradeCount).toBe(0);
          const third = yield* Effect.promise(() =>
            lookupLyrics("Race Artist", "Race Song", "Race Album", 200_000),
          );
          expect(third.source).toBe("lrclib");
          expect(third.content).toContain("fresh line one");
          expect(lrclibRequests).toBe(2);
        }),
        Effect.sync(() => {
          globalThis.fetch = origFetch;
          resetBetterLyricsThrottleForTest();
          resetLyricsCacheForTest();
        }),
      );
    }),
  );

  it.effect("does not resurrect an expired cache entry from a late background upgrade", () =>
    Effect.gen(function* () {
      resetLyricsCacheForTest();
      resetBetterLyricsThrottleForTest();
      const origFetch = globalThis.fetch;
      let lrclibRequests = 0;
      let betterRequests = 0;
      let resolveBetterStarted!: () => void;
      const betterStarted = new Promise<void>((resolve) => {
        resolveBetterStarted = resolve;
      });
      let resolveBetterResponse!: (response: Response) => void;
      const betterResponse = new Promise<Response>((resolve) => {
        resolveBetterResponse = resolve;
      });
      let upgradeCount = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = requestUrlString(input);
        if (url.includes("lrclib.net")) {
          lrclibRequests += 1;
          return new Response(JSON.stringify({ syncedLyrics: LYRICS_CACHE_LRC }), { status: 200 });
        }
        if (url.includes("api.betterlyrics.org")) {
          betterRequests += 1;
          if (betterRequests === 1) {
            resolveBetterStarted();
            return betterResponse;
          }
          return new Response("not found", { status: 404 });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const first = yield* Effect.promise(() =>
            lookupLyrics("Expire Artist", "Expire Song", "Expire Album", 200_000, {
              onUpgradeApplied: () => {
                upgradeCount += 1;
              },
            }),
          );
          expect(first.source).toBe("lrclib");
          yield* Effect.promise(() => betterStarted);
          resetLyricsCacheForTest();
          resolveBetterResponse(
            new Response(JSON.stringify({ ttml: LYRICS_CACHE_WORD_TTML }), { status: 200 }),
          );
          yield* Effect.promise(flushMicrotasks);
          expect(upgradeCount).toBe(0);
          const second = yield* Effect.promise(() =>
            lookupLyrics("Expire Artist", "Expire Song", "Expire Album", 200_000),
          );
          expect(second.source).toBe("lrclib");
          expect(second.level).toBe("line");
          expect(lrclibRequests).toBe(2);
        }),
        Effect.sync(() => {
          globalThis.fetch = origFetch;
          resetBetterLyricsThrottleForTest();
          resetLyricsCacheForTest();
        }),
      );
    }),
  );

  it.effect("single-flights concurrent lookups and notifies every upgrade listener once", () =>
    Effect.gen(function* () {
      resetLyricsCacheForTest();
      resetBetterLyricsThrottleForTest();
      const origFetch = globalThis.fetch;
      let lrclibRequests = 0;
      let betterRequests = 0;
      let resolveLrclibStarted!: () => void;
      const lrclibStarted = new Promise<void>((resolve) => {
        resolveLrclibStarted = resolve;
      });
      let resolveLrclibResponse!: (response: Response) => void;
      const lrclibResponse = new Promise<Response>((resolve) => {
        resolveLrclibResponse = resolve;
      });
      let resolveBetterStarted!: () => void;
      const betterStarted = new Promise<void>((resolve) => {
        resolveBetterStarted = resolve;
      });
      let resolveBetterResponse!: (response: Response) => void;
      const betterResponse = new Promise<Response>((resolve) => {
        resolveBetterResponse = resolve;
      });
      let firstCallbacks = 0;
      let secondCallbacks = 0;
      let resolveFirstCallback!: () => void;
      const firstCallback = new Promise<void>((resolve) => {
        resolveFirstCallback = resolve;
      });
      let resolveSecondCallback!: () => void;
      const secondCallback = new Promise<void>((resolve) => {
        resolveSecondCallback = resolve;
      });
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = requestUrlString(input);
        if (url.includes("lrclib.net")) {
          lrclibRequests += 1;
          resolveLrclibStarted();
          return lrclibResponse;
        }
        if (url.includes("api.betterlyrics.org")) {
          betterRequests += 1;
          resolveBetterStarted();
          return betterResponse;
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const firstLookup = lookupLyrics(
            "Flight Artist",
            "Flight Song",
            "Flight Album",
            200_000,
            {
              onUpgradeApplied: () => {
                firstCallbacks += 1;
                resolveFirstCallback();
              },
            },
          );
          yield* Effect.promise(() => lrclibStarted);
          const secondLookup = lookupLyrics(
            "Flight Artist",
            "Flight Song",
            "Flight Album",
            200_000,
            {
              onUpgradeApplied: () => {
                secondCallbacks += 1;
                resolveSecondCallback();
              },
            },
          );
          resolveLrclibResponse(
            new Response(JSON.stringify({ syncedLyrics: LYRICS_CACHE_LRC }), { status: 200 }),
          );
          const [first, second] = yield* Effect.promise(() =>
            Promise.all([firstLookup, secondLookup]),
          );
          expect(first.source).toBe("lrclib");
          expect(second.source).toBe("lrclib");
          expect(lrclibRequests).toBe(1);
          expect(firstCallbacks).toBe(0);
          expect(secondCallbacks).toBe(0);
          yield* Effect.promise(() => betterStarted);
          resolveBetterResponse(
            new Response(JSON.stringify({ ttml: LYRICS_CACHE_WORD_TTML }), { status: 200 }),
          );
          yield* Effect.promise(() => Promise.all([firstCallback, secondCallback]));
          expect(firstCallbacks).toBe(1);
          expect(secondCallbacks).toBe(1);
          const third = yield* Effect.promise(() =>
            lookupLyrics("Flight Artist", "Flight Song", "Flight Album", 200_000),
          );
          expect(third.source).toBe("betterlyrics");
          expect(third.level).toBe("word");
          expect(betterRequests).toBe(1);
        }),
        Effect.sync(() => {
          globalThis.fetch = origFetch;
          resetBetterLyricsThrottleForTest();
          resetLyricsCacheForTest();
        }),
      );
    }),
  );
});

describe("@grace/server/acquisition/AcquisitionServer single-flight deduplication", () => {
  it.effect(
    "deduplicates 8 concurrent cold artist, album, and cover lookups and retries immediately after failure",
    () =>
      Effect.gen(function* () {
        const cacheDir = yield* makeTempCache();
        const { server, url: baseUrl } = yield* startCacheServer(cacheDir);
        const origFetch = globalThis.fetch;

        const makeBarrier = (expected: number) => {
          let remaining = expected;
          let open!: () => void;
          const wait = new Promise<void>((resolve) => {
            open = resolve;
          });
          return {
            wait,
            arrive: () => {
              remaining -= 1;
              if (remaining <= 0) open();
            },
          };
        };

        let activeBarrier: ReturnType<typeof makeBarrier> | undefined;
        server.on("request", () => {
          const barrier = activeBarrier;
          if (barrier !== undefined) {
            queueMicrotask(() => barrier.arrive());
          }
        });

        const pngBytes = new Uint8Array(2048);
        pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
        let coverAttempts = 0;
        let failNextCover = false;
        let albumDeezerCalls = 0;
        let artistDeezerCalls = 0;
        const distinctAlbumCalls = new Set<string>();

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.startsWith(baseUrl)) {
            return origFetch(input, init);
          }
          if (activeBarrier !== undefined) {
            await activeBarrier.wait;
          }
          if (url.includes("is1-ssl.mzstatic.com")) {
            coverAttempts += 1;
            if (failNextCover) {
              return new Response("upstream failure", { status: 500 });
            }
            return new Response(pngBytes, {
              status: 200,
              headers: { "content-type": "image/png" },
            });
          }
          if (url.includes("api.deezer.com/search/album")) {
            albumDeezerCalls += 1;
            distinctAlbumCalls.add(url);
            return new Response(
              JSON.stringify({
                data: [
                  {
                    id: 99,
                    title: "Single Flight LP",
                    cover_xl: "https://e-cdns-images.dzcdn.net/images/cover/sf.jpg",
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (url.includes("api.deezer.com/search/artist")) {
            artistDeezerCalls += 1;
            return new Response(
              JSON.stringify({
                data: [
                  {
                    id: 77,
                    name: "Single Flight Artist",
                    picture_xl: "https://e-cdns-images.dzcdn.net/images/artist/sf.jpg",
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({}), { status: 404 });
        }) as typeof fetch;

        yield* Effect.ensuring(
          Effect.promise(async () => {
            // 8x concurrent cold artist metadata lookup
            activeBarrier = makeBarrier(8);
            const artistResponses = await Promise.all(
              Array.from({ length: 8 }, () =>
                origFetch(`${baseUrl}/artist/metadata?name=SingleFlightArtist`),
              ),
            );
            const artistPayloads = await Promise.all(artistResponses.map((r) => r.text()));
            expect(artistResponses.map((r) => r.status)).toEqual(Array(8).fill(200));
            expect(new Set(artistPayloads).size).toBe(1);
            expect(artistDeezerCalls).toBe(1);

            // 8x concurrent cold album metadata lookup
            activeBarrier = makeBarrier(8);
            const albumResponses = await Promise.all(
              Array.from({ length: 8 }, () =>
                origFetch(
                  `${baseUrl}/album/metadata?artist=SingleFlightArtist&album=SingleFlightLP`,
                ),
              ),
            );
            const albumPayloads = await Promise.all(albumResponses.map((r) => r.text()));
            expect(albumResponses.map((r) => r.status)).toEqual(Array(8).fill(200));
            expect(new Set(albumPayloads).size).toBe(1);
            expect(albumDeezerCalls).toBe(1);

            // Distinct serialized artist/album pairs containing delimiters do not collide.
            activeBarrier = makeBarrier(2);
            const [delimA, delimB] = await Promise.all([
              origFetch(
                `${baseUrl}/album/metadata?artist=${encodeURIComponent("A\0B")}&album=${encodeURIComponent("C")}`,
              ),
              origFetch(
                `${baseUrl}/album/metadata?artist=${encodeURIComponent("A")}&album=${encodeURIComponent("B\0C")}`,
              ),
            ]);
            expect(delimA.status).toBe(200);
            expect(delimB.status).toBe(200);
            await delimA.text();
            await delimB.text();
            expect(distinctAlbumCalls.size).toBe(3);

            // 8x concurrent cold cover fetch
            const okCoverUrl = encodeURIComponent(
              "https://is1-ssl.mzstatic.com/image/thumb/sf-ok.png",
            );
            activeBarrier = makeBarrier(8);
            const coverResponses = await Promise.all(
              Array.from({ length: 8 }, () => origFetch(`${baseUrl}/cover?url=${okCoverUrl}`)),
            );
            const coverBodies = await Promise.all(
              coverResponses.map(async (r) => new Uint8Array(await r.arrayBuffer())),
            );
            expect(coverResponses.map((r) => r.status)).toEqual(Array(8).fill(200));
            expect(coverAttempts).toBe(1);
            for (const body of coverBodies) {
              expect(body).toEqual(pngBytes);
            }

            // Failed shared cover fetch clears in-flight entry and allows immediate retry.
            const retryCoverUrl = encodeURIComponent(
              "https://is1-ssl.mzstatic.com/image/thumb/sf-retry.png",
            );
            failNextCover = true;
            activeBarrier = makeBarrier(4);
            const failedBatch = await Promise.all(
              Array.from({ length: 4 }, () => origFetch(`${baseUrl}/cover?url=${retryCoverUrl}`)),
            );
            expect(failedBatch.every((r) => !r.ok)).toBe(true);
            for (const r of failedBatch) await r.arrayBuffer();
            expect(coverAttempts).toBe(2);

            failNextCover = false;
            activeBarrier = undefined;
            const retryRes = await origFetch(`${baseUrl}/cover?url=${retryCoverUrl}`);
            expect(retryRes.status).toBe(200);
            expect(new Uint8Array(await retryRes.arrayBuffer())).toEqual(pngBytes);
            expect(coverAttempts).toBe(3);
          }),
          Effect.sync(() => {
            activeBarrier = undefined;
            globalThis.fetch = origFetch;
          }),
        );
      }),
  );
});

// @effect-diagnostics nodeBuiltinImport:off -- spawns ffmpeg fixtures and inspects transcode cache files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as BunServices from "@effect/platform-bun/BunServices";
import { describe, expect, it } from "../testing/effectTest.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config/ServerConfig.ts";
import * as HttpConditional from "../http/HttpConditional.ts";
import * as MediaFiles from "./MediaFiles.ts";

type WebHandler = ReturnType<typeof HttpRouter.toWebHandler>;

const createChunkReader = (response: Response) => {
  if (response.body === null) throw new Error("missing response body");
  return response.body.getReader();
};

type BodyReader = ReturnType<typeof createChunkReader>;

const handleRequest = (webHandler: WebHandler, request: Request): Promise<Response> =>
  webHandler.handler(request, undefined as never);

const makeConfigLayer = (options: { readonly musicDir: string; readonly dbPath: string }) =>
  Layer.succeed(ServerConfig.ServerConfig, {
    host: "127.0.0.1",
    port: 0,
    unixSocket: Option.none(),
    dbPath: options.dbPath,
    musicDir: options.musicDir,
    webDistDir: Option.none(),
    version: "0.1.0-test",
    trustProxyAuth: true,
    adminGroups: ["admins"],
    devUser: Option.some("danie"),
    scanOnStart: false,
    scanIntervalSec: 0,
    audioMuseUrl: Option.none(),
    audioMuseApiToken: Option.none(),
    subsonicServiceUser: Option.none(),
    subsonicServicePassword: Option.none(),
  });

const streamRoute = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const params = yield* HttpRouter.params;
  const name = typeof params.name === "string" ? params.name : "";
  const url = new URL(request.url, "http://grace.local");
  const media = yield* MediaFiles.MediaFiles;
  return yield* media
    .streamTrack({
      trackId: name,
      relPath: `${name}.flac`,
      codec: "flac",
      rangeHeader: HttpConditional.readHeaderValue(request.headers, "range"),
      etag: `etag-${name}`,
      ifNoneMatchHeader: HttpConditional.readHeaderValue(request.headers, "if-none-match"),
      ifRangeHeader: HttpConditional.readHeaderValue(request.headers, "if-range"),
      method: request.method,
      transcode: MediaFiles.parseOpusTranscodeOptions(
        url.searchParams.get("format"),
        url.searchParams.get("bitrate"),
      ),
    })
    .pipe(
      Effect.catchTags({
        MediaFileNotFoundError: () => Effect.succeed(HttpServerResponse.empty({ status: 404 })),
        MediaFilePathViolationError: () =>
          Effect.succeed(HttpServerResponse.empty({ status: 403 })),
        MediaFileRangeError: ({ sizeBytes }) =>
          Effect.succeed(
            HttpServerResponse.empty({
              status: 416,
              headers: { "content-range": `bytes */${sizeBytes}` },
            }),
          ),
        MediaFileReadError: () => Effect.succeed(HttpServerResponse.empty({ status: 500 })),
      }),
    );
});

const prewarmRoute = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const params = yield* HttpRouter.params;
  const name = typeof params.name === "string" ? params.name : "";
  const url = new URL(request.url, "http://grace.local");
  const media = yield* MediaFiles.MediaFiles;
  yield* media
    .prewarmTrack({
      trackId: name,
      relPath: `${name}.flac`,
      codec: "flac",
      transcode: MediaFiles.parseOpusTranscodeOptions(
        url.searchParams.get("format"),
        url.searchParams.get("bitrate"),
      ),
    })
    .pipe(Effect.ignore, Effect.forkDetach);
  return HttpServerResponse.empty({ status: 202 });
});

const makeMediaHttpLayer = (options: { readonly musicDir: string; readonly dbPath: string }) =>
  HttpRouter.addAll([
    HttpRouter.route("GET", "/stream/:name", streamRoute),
    HttpRouter.route("POST", "/prewarm/:name", prewarmRoute),
  ]).pipe(
    Layer.provideMerge(MediaFiles.layer),
    Layer.provideMerge(makeConfigLayer(options)),
    Layer.provideMerge(Layer.merge(HttpServer.layerServices, BunServices.layer)),
  );

const withMediaHandler = <A, E, R>(
  options: { readonly musicDir: string; readonly dbPath: string },
  use: (webHandler: WebHandler) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => HttpRouter.toWebHandler(makeMediaHttpLayer(options))),
    use,
    (webHandler) => Effect.promise(() => webHandler.dispose()),
  );

const webRequest = (
  webHandler: WebHandler,
  path: string,
  init?: RequestInit,
): Effect.Effect<Response> =>
  Effect.promise(() => handleRequest(webHandler, new Request(`http://grace.local${path}`, init)));

const runFfmpeg = (args: ReadonlyArray<string>): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Uint8Array) => {
      stderr += Buffer.from(chunk).toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr}`));
    });
  });

const makeFlacFixture = async (
  musicDir: string,
  names: ReadonlyArray<string>,
  durationSec: number,
): Promise<void> => {
  const base = NodePath.join(musicDir, "fixture-base.flac");
  await runFfmpeg([
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:duration=${durationSec}`,
    "-c:a",
    "flac",
    base,
  ]);
  for (const name of names) {
    NodeFS.linkSync(base, NodePath.join(musicDir, `${name}.flac`));
  }
};

const writeExecutableScript = (scriptPath: string, content: string): void => {
  NodeFS.mkdirSync(NodePath.dirname(scriptPath), { recursive: true });
  NodeFS.writeFileSync(scriptPath, content, { mode: 0o755 });
  NodeFS.chmodSync(scriptPath, 0o755);
};

const readAllBytes = async (response: Response): Promise<Uint8Array> =>
  new Uint8Array(await response.arrayBuffer());

const readChunks = async (response: Response): Promise<Array<Uint8Array>> => {
  const reader = createChunkReader(response);
  const chunks: Array<Uint8Array> = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value !== undefined) chunks.push(value);
  }
  return chunks;
};

const concatChunks = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

const readFirstChunk = async (
  response: Response,
): Promise<{
  readonly reader: BodyReader;
  readonly chunk: Uint8Array;
}> => {
  const reader = createChunkReader(response);
  const first = await reader.read();
  if (first.done || first.value === undefined) throw new Error("response body ended early");
  return { reader, chunk: first.value };
};

const readUntilError = async (
  reader: BodyReader,
): Promise<{ readonly bytes: Uint8Array; readonly failed: boolean }> => {
  const chunks: Array<Uint8Array> = [];
  let failed = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value !== undefined) chunks.push(value);
    }
  } catch {
    failed = true;
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, failed };
};

const waitForDirectory = (
  dir: string,
  predicate: (entries: ReadonlyArray<string>) => boolean,
): Promise<void> =>
  new Promise((resolve, reject) => {
    let watcher: NodeFS.FSWatcher | undefined;
    const check = () => {
      let entries: Array<string>;
      try {
        entries = NodeFS.readdirSync(dir);
      } catch {
        return;
      }
      if (!predicate(entries)) return;
      watcher?.close();
      resolve();
    };
    watcher = NodeFS.watch(dir, check);
    watcher.on("error", (error) => {
      watcher?.close();
      reject(error);
    });
    check();
  });

const restoreEnv = (key: string, previous: string | undefined): void => {
  if (previous === undefined) delete process.env[key];
  else process.env[key] = previous;
};

const pidsFromLog = (logPath: string): Array<number> => {
  if (!NodeFS.existsSync(logPath)) return [];
  return NodeFS.readFileSync(logPath, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0)
    .map((line) => Number.parseInt(line.trim(), 10));
};

describe("@grace/server/library/MediaFiles", () => {
  it("parses live and full byte range headers with safe fallbacks", () => {
    expect(MediaFiles.parseLiveRange(undefined)).toEqual({ start: 0, end: undefined });
    expect(MediaFiles.parseLiveRange("")).toEqual({ start: 0, end: undefined });
    expect(MediaFiles.parseLiveRange("bytes=0-")).toEqual({ start: 0, end: undefined });
    expect(MediaFiles.parseLiveRange("bytes=1024-")).toEqual({ start: 1024, end: undefined });
    expect(MediaFiles.parseLiveRange("bytes=1024-2048")).toEqual({ start: 1024, end: 2048 });
    expect(MediaFiles.parseLiveRange("bytes=-500")).toBeUndefined();
    expect(MediaFiles.parseLiveRange("bytes=0-1,4-5")).toBeUndefined();
    expect(MediaFiles.parseLiveRange("bytes=abc")).toBeUndefined();
    expect(MediaFiles.parseLiveRange("bytes=10-5")).toBeUndefined();
    expect(MediaFiles.parseLiveRange("items=0-1")).toBeUndefined();
    expect(MediaFiles.parseLiveRange("bytes=9007199254740993-")).toBeUndefined();
    expect(MediaFiles.parseLiveRange("bytes=0-9007199254740993")).toBeUndefined();

    expect(MediaFiles.parseByteRange(undefined, 100)).toBeUndefined();
    expect(MediaFiles.parseByteRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
    expect(MediaFiles.parseByteRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(MediaFiles.parseByteRange("bytes=90-200", 100)).toEqual({ start: 90, end: 99 });
    expect(MediaFiles.parseByteRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(MediaFiles.parseByteRange("bytes=-0", 100)).toBe("invalid");
    expect(MediaFiles.parseByteRange("bytes=-", 100)).toBe("invalid");
    expect(MediaFiles.parseByteRange("bytes=100-", 100)).toBe("invalid");
    expect(MediaFiles.parseByteRange("bytes=10-5", 100)).toBe("invalid");
    expect(MediaFiles.parseByteRange("bytes=abc", 100)).toBe("invalid");
    expect(MediaFiles.parseByteRange("bytes=0-1,2-3", 100)).toBeUndefined();
    expect(MediaFiles.parseByteRange("bytes=200-300,400-500", 100)).toBe("invalid");
    expect(MediaFiles.parseByteRange("bytes=0-1,", 100)).toBe("invalid");
  });

  it.effect(
    "replays a prewarmed live transcode to a late subscriber and commits byte-identical cache",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-prewarm-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["prewarm"], 240));

        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const prewarmRes = yield* webRequest(
                webHandler,
                "/prewarm/prewarm?format=opus&bitrate=160",
                { method: "POST" },
              );
              expect(prewarmRes.status).toBe(202);

              // Wait until the shared prewarm job has written bytes into its growing temp file.
              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) => {
                  if (entries.some((entry) => !entry.includes(".tmp-"))) return true;
                  const tmp = entries.find((entry) => entry.includes(".tmp-"));
                  if (tmp === undefined) return false;
                  try {
                    return NodeFS.statSync(NodePath.join(cacheDir, tmp)).size > 0;
                  } catch {
                    return false;
                  }
                }),
              );

              const streamRes = yield* webRequest(
                webHandler,
                "/stream/prewarm?format=opus&bitrate=160",
              );
              expect(streamRes.status).toBe(200);
              expect(streamRes.headers.get("content-type")).toBe("audio/ogg");
              const bytes = yield* Effect.promise(() => readAllBytes(streamRes));
              expect(bytes.byteLength).toBeGreaterThan(1024);
              expect(String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!)).toBe("OggS");

              const entries = NodeFS.readdirSync(cacheDir);
              expect(entries.some((entry) => entry.includes(".tmp-"))).toBe(false);
              expect(entries).toHaveLength(1);
              const cached = NodeFS.readFileSync(NodePath.join(cacheDir, entries[0]!));
              expect(Buffer.compare(Buffer.from(bytes), cached)).toBe(0);
            }),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "shares one live ffmpeg transcode across two concurrent subscribers with byte-identical output",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-shared-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const wrapperPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const logPath = NodePath.join(tmpRoot, "ffmpeg.log");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["shared"], 240));
        writeExecutableScript(
          wrapperPath,
          `#!/bin/sh\nprintf '%s\\n' "$$" >> "$GRACE_FFMPEG_TEST_LOG"\nexec ffmpeg "$@"\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousLog = process.env.GRACE_FFMPEG_TEST_LOG;
        process.env.GRACE_FFMPEG_BIN = wrapperPath;
        process.env.GRACE_FFMPEG_TEST_LOG = logPath;
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const responses = yield* Effect.promise(() =>
                Promise.all([
                  handleRequest(
                    webHandler,
                    new Request("http://grace.local/stream/shared?format=opus&bitrate=160"),
                  ),
                  handleRequest(
                    webHandler,
                    new Request("http://grace.local/stream/shared?format=opus&bitrate=160"),
                  ),
                ]),
              );
              const first = responses[0]!;
              const second = responses[1]!;
              expect(first.status).toBe(200);
              expect(second.status).toBe(200);
              // Live responses omit Content-Length; cached responses include it.
              expect(first.headers.get("content-length")).toBeNull();
              expect(second.headers.get("content-length")).toBeNull();
              const [bytesA, bytesB] = yield* Effect.promise(() =>
                Promise.all([readAllBytes(first), readAllBytes(second)]),
              );
              expect(bytesA.byteLength).toBeGreaterThan(1024);
              expect(Buffer.compare(Buffer.from(bytesA), Buffer.from(bytesB))).toBe(0);

              const entries = NodeFS.readdirSync(cacheDir);
              expect(entries.some((entry) => entry.includes(".tmp-"))).toBe(false);
              expect(entries).toHaveLength(1);
              const cached = NodeFS.readFileSync(NodePath.join(cacheDir, entries[0]!));
              expect(Buffer.compare(Buffer.from(bytesA), cached)).toBe(0);
              expect(pidsFromLog(logPath)).toHaveLength(1);
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("GRACE_FFMPEG_TEST_LOG", previousLog);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "canceling live subscribers kills ffmpeg, frees permits, and cleans temp files for the next track",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-cancel-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const wrapperPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const logPath = NodePath.join(tmpRoot, "ffmpeg.log");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() =>
          makeFlacFixture(musicDir, ["skip1", "skip2", "skip3", "fourth"], 240),
        );
        writeExecutableScript(
          wrapperPath,
          `#!/bin/sh\nprintf '%s\\n' "$$" >> "$GRACE_FFMPEG_TEST_LOG"\nexec ffmpeg "$@"\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousLog = process.env.GRACE_FFMPEG_TEST_LOG;
        const previousGrace = process.env.GRACE_TRANSCODE_ABORT_GRACE_MS;
        process.env.GRACE_FFMPEG_BIN = wrapperPath;
        process.env.GRACE_FFMPEG_TEST_LOG = logPath;
        process.env.GRACE_TRANSCODE_ABORT_GRACE_MS = "0";
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              for (const name of ["skip1", "skip2", "skip3"]) {
                const res = yield* webRequest(
                  webHandler,
                  `/stream/${name}?format=opus&bitrate=160`,
                );
                expect(res.status).toBe(200);
                const { reader } = yield* Effect.promise(() => readFirstChunk(res));
                yield* Effect.promise(() => reader.cancel());
              }
              const skippedPids = pidsFromLog(logPath);
              expect(skippedPids).toHaveLength(3);

              const fourthRes = yield* webRequest(
                webHandler,
                "/stream/fourth?format=opus&bitrate=160",
              );
              expect(fourthRes.status).toBe(200);
              expect(fourthRes.headers.get("content-length")).toBeNull();
              const fourth = yield* Effect.promise(() => readFirstChunk(fourthRes));
              expect(fourth.chunk.byteLength).toBeGreaterThan(0);
              for (const pid of skippedPids) {
                expect(NodeFS.existsSync(`/proc/${pid}`)).toBe(false);
              }
              yield* Effect.promise(() => fourth.reader.cancel());

              yield* Effect.promise(() =>
                waitForDirectory(
                  cacheDir,
                  (entries) => !entries.some((entry) => entry.includes(".tmp-")),
                ),
              );
              expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);
              for (const pid of pidsFromLog(logPath)) {
                expect(NodeFS.existsSync(`/proc/${pid}`)).toBe(false);
              }
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("GRACE_FFMPEG_TEST_LOG", previousLog);
              restoreEnv("GRACE_TRANSCODE_ABORT_GRACE_MS", previousGrace);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "serves uncached prefix ranges live while cached and mid-file ranges return exact 206 responses",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-ranges-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["prefix", "probe", "midfile"], 240));

        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const prefixRes = yield* webRequest(
                webHandler,
                "/stream/prefix?format=opus&bitrate=160",
                { headers: { range: "bytes=0-262143" } },
              );
              expect(prefixRes.status).toBe(206);
              expect(prefixRes.headers.get("content-type")).toBe("audio/ogg");
              expect(prefixRes.headers.get("accept-ranges")).toBe("bytes");
              expect(prefixRes.headers.get("content-range")).toBe("bytes 0-262143/*");
              expect(prefixRes.headers.get("content-length")).toBe("262144");
              const prefixBytes = yield* Effect.promise(() => readAllBytes(prefixRes));
              expect(prefixBytes.byteLength).toBe(262144);
              expect(
                String.fromCharCode(
                  prefixBytes[0]!,
                  prefixBytes[1]!,
                  prefixBytes[2]!,
                  prefixBytes[3]!,
                ),
              ).toBe("OggS");

              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some((entry) => !entry.includes(".tmp-")),
                ),
              );
              const prefixEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("prefix-"),
              );
              expect(prefixEntry).toBeDefined();
              const prefixCache = NodeFS.readFileSync(NodePath.join(cacheDir, prefixEntry!));
              expect(
                Buffer.compare(Buffer.from(prefixBytes), prefixCache.subarray(0, 262144)),
              ).toBe(0);

              const cachedRangeRes = yield* webRequest(
                webHandler,
                "/stream/prefix?format=opus&bitrate=160",
                { headers: { range: "bytes=0-63" } },
              );
              expect(cachedRangeRes.status).toBe(206);
              expect(cachedRangeRes.headers.get("content-range")).toBe(
                `bytes 0-63/${prefixCache.byteLength}`,
              );
              expect(cachedRangeRes.headers.get("content-length")).toBe("64");
              const cachedRangeBytes = yield* Effect.promise(() => readAllBytes(cachedRangeRes));
              expect(
                Buffer.compare(Buffer.from(cachedRangeBytes), prefixCache.subarray(0, 64)),
              ).toBe(0);

              const probeRes = yield* webRequest(
                webHandler,
                "/stream/probe?format=opus&bitrate=160",
                { headers: { range: "bytes=0-1" } },
              );
              expect(probeRes.status).toBe(206);
              expect(probeRes.headers.get("content-range")).toBe("bytes 0-1/*");
              expect(probeRes.headers.get("content-length")).toBe("2");
              const probeBytes = yield* Effect.promise(() => readAllBytes(probeRes));
              expect(probeBytes.byteLength).toBe(2);

              yield* Effect.promise(() =>
                waitForDirectory(
                  cacheDir,
                  (entries) => entries.filter((entry) => !entry.includes(".tmp-")).length >= 2,
                ),
              );
              const probeEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("probe-"),
              );
              expect(probeEntry).toBeDefined();
              const probeCache = NodeFS.readFileSync(NodePath.join(cacheDir, probeEntry!));
              expect(Buffer.compare(Buffer.from(probeBytes), probeCache.subarray(0, 2))).toBe(0);

              const midRes = yield* webRequest(
                webHandler,
                "/stream/midfile?format=opus&bitrate=160",
                { headers: { range: "bytes=500000-600000" } },
              );
              expect(midRes.status).toBe(206);
              expect(midRes.headers.get("content-range")).toMatch(
                /^bytes 500000-600000\/(\*|\d+)$/u,
              );
              expect(midRes.headers.get("content-length")).toBe("100001");
              const midBytes = yield* Effect.promise(() => readAllBytes(midRes));
              expect(midBytes.byteLength).toBe(100001);

              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some((entry) => !entry.includes(".tmp-") && entry.startsWith("midfile-")),
                ),
              );
              const midEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("midfile-"),
              );
              expect(midEntry).toBeDefined();
              const midCache = NodeFS.readFileSync(NodePath.join(cacheDir, midEntry!));
              expect(midCache.byteLength).toBeGreaterThan(600001);
              expect(Buffer.compare(Buffer.from(midBytes), midCache.subarray(500000, 600001))).toBe(
                0,
              );

              expect(NodeFS.readdirSync(cacheDir).some((entry) => entry.includes(".tmp-"))).toBe(
                false,
              );
            }),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "serves non-zero bounded and open-ended live ranges with byte-exact slices from the cache",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-nonzero-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() =>
          makeFlacFixture(musicDir, ["openrange", "boundedrange", "fullrange"], 30),
        );

        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const openRes = yield* webRequest(
                webHandler,
                "/stream/openrange?format=opus&bitrate=160",
                { headers: { range: "bytes=1024-" } },
              );
              expect(openRes.status).toBe(206);
              expect(openRes.headers.get("content-type")).toBe("audio/ogg");
              expect(openRes.headers.get("accept-ranges")).toBe("bytes");
              const openContentRange = openRes.headers.get("content-range") ?? "";
              expect(openContentRange).toMatch(/^bytes 1024-\d+\/\d+$/);
              const openBytes = yield* Effect.promise(() => readAllBytes(openRes));
              expect(openRes.headers.get("content-length")).toBe(String(openBytes.byteLength));
              expect(openBytes.byteLength).toBeGreaterThan(1024);

              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some(
                    (entry) => !entry.includes(".tmp-") && entry.startsWith("openrange-"),
                  ),
                ),
              );
              const openEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("openrange-"),
              );
              expect(openEntry).toBeDefined();
              const openCache = NodeFS.readFileSync(NodePath.join(cacheDir, openEntry!));
              expect(Buffer.compare(Buffer.from(openBytes), openCache.subarray(1024))).toBe(0);

              const boundedRes = yield* webRequest(
                webHandler,
                "/stream/boundedrange?format=opus&bitrate=160",
                { headers: { range: "bytes=1024-20000" } },
              );
              expect(boundedRes.status).toBe(206);
              expect(boundedRes.headers.get("content-range")).toBe("bytes 1024-20000/*");
              expect(boundedRes.headers.get("content-length")).toBe("18977");
              const boundedBytes = yield* Effect.promise(() => readAllBytes(boundedRes));
              expect(boundedBytes.byteLength).toBe(18977);

              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some(
                    (entry) => !entry.includes(".tmp-") && entry.startsWith("boundedrange-"),
                  ),
                ),
              );
              const boundedEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("boundedrange-"),
              );
              expect(boundedEntry).toBeDefined();
              const boundedCache = NodeFS.readFileSync(NodePath.join(cacheDir, boundedEntry!));
              expect(
                Buffer.compare(Buffer.from(boundedBytes), boundedCache.subarray(1024, 20001)),
              ).toBe(0);

              const fullRes = yield* webRequest(
                webHandler,
                "/stream/fullrange?format=opus&bitrate=160",
                { headers: { range: "bytes=0-" } },
              );
              expect(fullRes.status).toBe(200);
              expect(fullRes.headers.get("content-range")).toBeNull();
              expect(fullRes.headers.get("content-length")).toBeNull();
              const fullBytes = yield* Effect.promise(() => readAllBytes(fullRes));
              expect(fullBytes.byteLength).toBeGreaterThan(1024);

              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some(
                    (entry) => !entry.includes(".tmp-") && entry.startsWith("fullrange-"),
                  ),
                ),
              );
              const fullEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("fullrange-"),
              );
              expect(fullEntry).toBeDefined();
              const fullCache = NodeFS.readFileSync(NodePath.join(cacheDir, fullEntry!));
              expect(Buffer.compare(Buffer.from(fullBytes), fullCache)).toBe(0);

              expect(NodeFS.readdirSync(cacheDir).some((entry) => entry.includes(".tmp-"))).toBe(
                false,
              );
            }),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "attaches a non-zero range seek to an in-flight transcode while a slow subscriber is paused",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-seek-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const wrapperPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const logPath = NodePath.join(tmpRoot, "ffmpeg.log");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["seek"], 30));
        writeExecutableScript(
          wrapperPath,
          `#!/bin/sh\nprintf '%s\\n' "$$" >> "$GRACE_FFMPEG_TEST_LOG"\nexec ffmpeg "$@"\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousLog = process.env.GRACE_FFMPEG_TEST_LOG;
        process.env.GRACE_FFMPEG_BIN = wrapperPath;
        process.env.GRACE_FFMPEG_TEST_LOG = logPath;
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const firstRes = yield* webRequest(
                webHandler,
                "/stream/seek?format=opus&bitrate=160",
              );
              expect(firstRes.status).toBe(200);
              const first = yield* Effect.promise(() => readFirstChunk(firstRes));

              const seekRes = yield* webRequest(
                webHandler,
                "/stream/seek?format=opus&bitrate=160",
                { headers: { range: "bytes=1024-150000" } },
              );
              expect(seekRes.status).toBe(206);
              expect(seekRes.headers.get("content-range")).toBe("bytes 1024-150000/*");
              expect(seekRes.headers.get("content-length")).toBe("148977");
              const seekBytes = yield* Effect.promise(() => readAllBytes(seekRes));
              expect(seekBytes.byteLength).toBe(148977);

              const firstRest = yield* Effect.promise(() => readUntilError(first.reader));
              expect(firstRest.failed).toBe(false);
              const firstBytes = new Uint8Array(
                first.chunk.byteLength + firstRest.bytes.byteLength,
              );
              firstBytes.set(first.chunk, 0);
              firstBytes.set(firstRest.bytes, first.chunk.byteLength);
              expect(
                Buffer.compare(
                  Buffer.from(seekBytes),
                  Buffer.from(firstBytes.subarray(1024, 150001)),
                ),
              ).toBe(0);

              const entries = NodeFS.readdirSync(cacheDir);
              expect(entries.some((entry) => entry.includes(".tmp-"))).toBe(false);
              expect(entries).toHaveLength(1);
              const cached = NodeFS.readFileSync(NodePath.join(cacheDir, entries[0]!));
              expect(Buffer.compare(Buffer.from(firstBytes), cached)).toBe(0);
              expect(pidsFromLog(logPath)).toHaveLength(1);
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("GRACE_FFMPEG_TEST_LOG", previousLog);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "serves one reader while several paused subscribers stay attached and cancels them cleanly",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-slow-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const wrapperPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const logPath = NodePath.join(tmpRoot, "ffmpeg.log");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["slow"], 30));
        writeExecutableScript(
          wrapperPath,
          `#!/bin/sh\nprintf '%s\\n' "$$" >> "$GRACE_FFMPEG_TEST_LOG"\nexec ffmpeg "$@"\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousLog = process.env.GRACE_FFMPEG_TEST_LOG;
        process.env.GRACE_FFMPEG_BIN = wrapperPath;
        process.env.GRACE_FFMPEG_TEST_LOG = logPath;
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const paused = yield* Effect.promise(() =>
                Promise.all(
                  Array.from({ length: 4 }, () =>
                    handleRequest(
                      webHandler,
                      new Request("http://grace.local/stream/slow?format=opus&bitrate=160"),
                    ),
                  ),
                ),
              );
              for (const response of paused) {
                expect(response.status).toBe(200);
              }
              const readerRes = yield* webRequest(
                webHandler,
                "/stream/slow?format=opus&bitrate=160",
              );
              expect(readerRes.status).toBe(200);
              const readerBytes = yield* Effect.promise(() => readAllBytes(readerRes));
              expect(readerBytes.byteLength).toBeGreaterThan(1024);

              const entries = NodeFS.readdirSync(cacheDir);
              expect(entries.some((entry) => entry.includes(".tmp-"))).toBe(false);
              expect(entries).toHaveLength(1);
              const cached = NodeFS.readFileSync(NodePath.join(cacheDir, entries[0]!));
              expect(Buffer.compare(Buffer.from(readerBytes), cached)).toBe(0);
              expect(pidsFromLog(logPath)).toHaveLength(1);

              yield* Effect.promise(() =>
                Promise.all(
                  paused.map(async (response) => {
                    const reader = createChunkReader(response);
                    await reader.cancel();
                  }),
                ),
              );
              expect(NodeFS.readdirSync(cacheDir)).toHaveLength(1);
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("GRACE_FFMPEG_TEST_LOG", previousLog);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "errors all concurrent subscribers cleanly when ffmpeg fails mid-stream and leaves no cache",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-fail-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const scriptPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const releasePath = NodePath.join(tmpRoot, "release");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["partial"], 20));
        writeExecutableScript(
          scriptPath,
          `#!/bin/sh\nprintf 'partial-bytes'\nwhile [ ! -f "$FAKE_FFMPEG_RELEASE" ]; do sleep 0.01; done\nexit 1\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousRelease = process.env.FAKE_FFMPEG_RELEASE;
        process.env.GRACE_FFMPEG_BIN = scriptPath;
        process.env.FAKE_FFMPEG_RELEASE = releasePath;
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const responses = yield* Effect.promise(() =>
                Promise.all([
                  handleRequest(
                    webHandler,
                    new Request("http://grace.local/stream/partial?format=opus&bitrate=160"),
                  ),
                  handleRequest(
                    webHandler,
                    new Request("http://grace.local/stream/partial?format=opus&bitrate=160"),
                  ),
                ]),
              );
              const first = responses[0]!;
              const second = responses[1]!;
              expect(first.status).toBe(200);
              expect(second.status).toBe(200);
              expect(first.headers.get("content-length")).toBeNull();
              expect(second.headers.get("content-length")).toBeNull();
              const firstChunk = yield* Effect.promise(() => readFirstChunk(first));
              const secondChunk = yield* Effect.promise(() => readFirstChunk(second));
              expect(firstChunk.chunk.byteLength).toBeGreaterThan(0);
              expect(secondChunk.chunk.byteLength).toBeGreaterThan(0);

              NodeFS.writeFileSync(releasePath, "go");
              const firstRest = yield* Effect.promise(() => readUntilError(firstChunk.reader));
              const secondRest = yield* Effect.promise(() => readUntilError(secondChunk.reader));
              expect(firstRest.failed).toBe(true);
              expect(secondRest.failed).toBe(true);
              expect(Buffer.from(firstChunk.chunk).toString("utf8")).toContain("partial-bytes");
              expect(Buffer.from(secondChunk.chunk).toString("utf8")).toContain("partial-bytes");
              expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("FAKE_FFMPEG_RELEASE", previousRelease);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "releases ffmpeg permits after failed transcodes and falls back cleanly on zero-byte failure",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-fallback-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const scriptPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() =>
          makeFlacFixture(musicDir, ["fail1", "fail2", "fail3", "valid"], 20),
        );
        writeExecutableScript(scriptPath, "#!/bin/sh\nexit 1\n");

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const restore = () => restoreEnv("GRACE_FFMPEG_BIN", previousBin);
        process.env.GRACE_FFMPEG_BIN = scriptPath;
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              for (const name of ["fail1", "fail2", "fail3"]) {
                const res = yield* webRequest(
                  webHandler,
                  `/stream/${name}?format=opus&bitrate=160`,
                );
                expect(res.status).toBe(200);
                expect(res.headers.get("x-grace-transcode")).toBe("fallback");
                expect(res.headers.get("content-type")).toBe("audio/flac");
                const body = yield* Effect.promise(() => readAllBytes(res));
                const source = NodeFS.readFileSync(NodePath.join(musicDir, `${name}.flac`));
                expect(Buffer.compare(Buffer.from(body), source)).toBe(0);
              }
              expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);

              restore();
              const validRes = yield* webRequest(
                webHandler,
                "/stream/valid?format=opus&bitrate=160",
              );
              expect(validRes.status).toBe(200);
              expect(validRes.headers.get("content-type")).toBe("audio/ogg");
              const validBytes = yield* Effect.promise(() => readAllBytes(validRes));
              expect(validBytes.byteLength).toBeGreaterThan(1024);
              expect(
                String.fromCharCode(validBytes[0]!, validBytes[1]!, validBytes[2]!, validBytes[3]!),
              ).toBe("OggS");
              const entries = NodeFS.readdirSync(cacheDir);
              expect(entries.some((entry) => entry.includes(".tmp-"))).toBe(false);
              expect(entries).toHaveLength(1);
            }),
        ).pipe(Effect.ensuring(Effect.sync(restore)));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "serves multi-range live and preserves exact suffix, invalid, and out-of-range fallbacks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "grace-media-fallback-ranges-",
        });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() =>
          makeFlacFixture(
            musicDir,
            ["suffix", "multi", "multifallback", "invalidrange", "beyond"],
            20,
          ),
        );

        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const suffixRes = yield* webRequest(
                webHandler,
                "/stream/suffix?format=opus&bitrate=160",
                { headers: { range: "bytes=-64" } },
              );
              expect(suffixRes.status).toBe(206);
              expect(suffixRes.headers.get("content-length")).toBe("64");
              const suffixBytes = yield* Effect.promise(() => readAllBytes(suffixRes));
              expect(suffixBytes.byteLength).toBe(64);
              const suffixEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("suffix-"),
              );
              expect(suffixEntry).toBeDefined();
              const suffixCache = NodeFS.readFileSync(NodePath.join(cacheDir, suffixEntry!));
              expect(suffixRes.headers.get("content-range")).toBe(
                `bytes ${suffixCache.byteLength - 64}-${suffixCache.byteLength - 1}/${suffixCache.byteLength}`,
              );
              expect(
                Buffer.compare(
                  Buffer.from(suffixBytes),
                  suffixCache.subarray(suffixCache.byteLength - 64),
                ),
              ).toBe(0);

              const multiRes = yield* webRequest(
                webHandler,
                "/stream/multi?format=opus&bitrate=160",
                { headers: { range: "bytes=0-1,10-11" } },
              );
              expect(multiRes.status).toBe(200);
              expect(multiRes.headers.get("content-range")).toBeNull();
              expect(multiRes.headers.get("content-length")).toBeNull();
              const multiBytes = yield* Effect.promise(() => readAllBytes(multiRes));
              const multiEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("multi-"),
              );
              expect(multiEntry).toBeDefined();
              const multiCache = NodeFS.readFileSync(NodePath.join(cacheDir, multiEntry!));
              expect(Buffer.compare(Buffer.from(multiBytes), multiCache)).toBe(0);

              const multiFallbackRes = yield* webRequest(
                webHandler,
                "/stream/multifallback?format=opus&bitrate=160",
                { headers: { range: "bytes=200-300,400-500" } },
              );
              expect(multiFallbackRes.status).toBe(200);
              expect(multiFallbackRes.headers.get("content-range")).toBeNull();
              expect(multiFallbackRes.headers.get("content-length")).toBeNull();
              expect(multiFallbackRes.headers.get("x-grace-transcode")).toBeNull();
              const multiFallbackBytes = yield* Effect.promise(() =>
                readAllBytes(multiFallbackRes),
              );
              const multiFallbackEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("multifallback-"),
              );
              expect(multiFallbackEntry).toBeDefined();
              const multiFallbackCache = NodeFS.readFileSync(
                NodePath.join(cacheDir, multiFallbackEntry!),
              );
              expect(Buffer.compare(Buffer.from(multiFallbackBytes), multiFallbackCache)).toBe(0);

              const invalidRes = yield* webRequest(
                webHandler,
                "/stream/invalidrange?format=opus&bitrate=160",
                { headers: { range: "bytes=abc" } },
              );
              expect(invalidRes.status).toBe(416);
              const invalidEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("invalidrange-"),
              );
              expect(invalidEntry).toBeDefined();
              const invalidCache = NodeFS.readFileSync(NodePath.join(cacheDir, invalidEntry!));
              expect(invalidRes.headers.get("content-range")).toBe(
                `bytes */${invalidCache.byteLength}`,
              );

              const beyondRes = yield* webRequest(
                webHandler,
                "/stream/beyond?format=opus&bitrate=160",
                { headers: { range: "bytes=999999999-" } },
              );
              expect(beyondRes.status).toBe(416);
              const beyondEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("beyond-"),
              );
              expect(beyondEntry).toBeDefined();
              const beyondCache = NodeFS.readFileSync(NodePath.join(cacheDir, beyondEntry!));
              expect(beyondRes.headers.get("content-range")).toBe(
                `bytes */${beyondCache.byteLength}`,
              );
              expect(NodeFS.readdirSync(cacheDir).some((entry) => entry.includes(".tmp-"))).toBe(
                false,
              );
            }),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "answers HEAD without starting a transcode and serves cached HEAD ranges from the cache",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-head-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["head"], 20));

        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const headBefore = yield* webRequest(
                webHandler,
                "/stream/head?format=opus&bitrate=160",
                { method: "HEAD", headers: { range: "bytes=100-199" } },
              );
              expect(headBefore.status).toBe(200);
              expect(headBefore.headers.get("content-type")).toBe("audio/ogg");
              expect(headBefore.headers.get("content-length")).toBeNull();
              expect(headBefore.headers.get("content-range")).toBeNull();
              expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);

              const getRes = yield* webRequest(webHandler, "/stream/head?format=opus&bitrate=160");
              expect(getRes.status).toBe(200);
              const getBytes = yield* Effect.promise(() => readAllBytes(getRes));
              expect(getBytes.byteLength).toBeGreaterThan(1024);
              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some((entry) => !entry.includes(".tmp-")),
                ),
              );
              const cacheEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("head-"),
              );
              expect(cacheEntry).toBeDefined();
              const cached = NodeFS.readFileSync(NodePath.join(cacheDir, cacheEntry!));

              const headRange = yield* webRequest(
                webHandler,
                "/stream/head?format=opus&bitrate=160",
                { method: "HEAD", headers: { range: "bytes=10-19" } },
              );
              expect(headRange.status).toBe(206);
              expect(headRange.headers.get("content-range")).toBe(
                `bytes 10-19/${cached.byteLength}`,
              );
              expect(headRange.headers.get("content-length")).toBe("10");
              expect((yield* Effect.promise(() => readAllBytes(headRange))).byteLength).toBe(0);

              const headFull = yield* webRequest(
                webHandler,
                "/stream/head?format=opus&bitrate=160",
                { method: "HEAD" },
              );
              expect(headFull.status).toBe(200);
              expect(headFull.headers.get("content-range")).toBeNull();
              expect(headFull.headers.get("content-length")).toBe(String(cached.byteLength));
            }),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("bounds each live subscriber chunk to 64KiB and streams byte-identical output", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-chunks-" });
      const musicDir = NodePath.join(tmpRoot, "music");
      const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
      NodeFS.mkdirSync(musicDir, { recursive: true });
      NodeFS.mkdirSync(cacheDir, { recursive: true });
      yield* Effect.promise(() => makeFlacFixture(musicDir, ["chunks"], 20));

      yield* withMediaHandler(
        { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
        (webHandler) =>
          Effect.gen(function* () {
            const res = yield* webRequest(webHandler, "/stream/chunks?format=opus&bitrate=160");
            expect(res.status).toBe(200);
            const chunks = yield* Effect.promise(() => readChunks(res));
            expect(chunks.length).toBeGreaterThan(1);
            for (const chunk of chunks) {
              expect(chunk.byteLength).toBeGreaterThan(0);
              expect(chunk.byteLength).toBeLessThanOrEqual(64 * 1024);
            }
            const bytes = concatChunks(chunks);
            yield* Effect.promise(() =>
              waitForDirectory(cacheDir, (entries) =>
                entries.some((entry) => !entry.includes(".tmp-")),
              ),
            );
            const cacheEntry = NodeFS.readdirSync(cacheDir).find(
              (entry) => !entry.includes(".tmp-") && entry.startsWith("chunks-"),
            );
            expect(cacheEntry).toBeDefined();
            const cached = NodeFS.readFileSync(NodePath.join(cacheDir, cacheEntry!));
            expect(Buffer.compare(Buffer.from(bytes), cached)).toBe(0);
          }),
      );
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "reuses an in-flight live transcode for an immediate non-zero range reattach during abort grace",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-grace-reuse-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const wrapperPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const logPath = NodePath.join(tmpRoot, "ffmpeg.log");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["gracereuse"], 240));
        writeExecutableScript(
          wrapperPath,
          `#!/bin/sh\nprintf '%s\\n' "$$" >> "$GRACE_FFMPEG_TEST_LOG"\nexec ffmpeg "$@"\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousLog = process.env.GRACE_FFMPEG_TEST_LOG;
        const previousGrace = process.env.GRACE_TRANSCODE_ABORT_GRACE_MS;
        process.env.GRACE_FFMPEG_BIN = wrapperPath;
        process.env.GRACE_FFMPEG_TEST_LOG = logPath;
        process.env.GRACE_TRANSCODE_ABORT_GRACE_MS = "5000";
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const firstRes = yield* webRequest(
                webHandler,
                "/stream/gracereuse?format=opus&bitrate=160",
              );
              expect(firstRes.status).toBe(200);
              const first = yield* Effect.promise(() => readFirstChunk(firstRes));
              yield* Effect.promise(() => first.reader.cancel());

              const reattachRes = yield* webRequest(
                webHandler,
                "/stream/gracereuse?format=opus&bitrate=160",
                { headers: { range: "bytes=1024-" } },
              );
              expect(reattachRes.status).toBe(206);
              const reattachRange = reattachRes.headers.get("content-range") ?? "";
              expect(reattachRange).toMatch(/^bytes 1024-\d+\/\d+$/);
              const bytes = yield* Effect.promise(() => readAllBytes(reattachRes));
              expect(reattachRes.headers.get("content-length")).toBe(String(bytes.byteLength));
              expect(bytes.byteLength).toBeGreaterThan(1024);

              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some((entry) => !entry.includes(".tmp-")),
                ),
              );
              const entries = NodeFS.readdirSync(cacheDir);
              expect(entries.some((entry) => entry.includes(".tmp-"))).toBe(false);
              expect(entries).toHaveLength(1);
              const cached = NodeFS.readFileSync(NodePath.join(cacheDir, entries[0]!));
              expect(Buffer.compare(Buffer.from(bytes), cached.subarray(1024))).toBe(0);
              expect(pidsFromLog(logPath)).toHaveLength(1);
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("GRACE_FFMPEG_TEST_LOG", previousLog);
              restoreEnv("GRACE_TRANSCODE_ABORT_GRACE_MS", previousGrace);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("kills ffmpeg and removes temp output after the abort grace expires when idle", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-grace-cleanup-" });
      const musicDir = NodePath.join(tmpRoot, "music");
      const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
      const wrapperPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
      const logPath = NodePath.join(tmpRoot, "ffmpeg.log");
      NodeFS.mkdirSync(musicDir, { recursive: true });
      NodeFS.mkdirSync(cacheDir, { recursive: true });
      yield* Effect.promise(() => makeFlacFixture(musicDir, ["gracecleanup"], 240));
      writeExecutableScript(
        wrapperPath,
        `#!/bin/sh\nprintf '%s\\n' "$$" >> "$GRACE_FFMPEG_TEST_LOG"\nexec ffmpeg "$@"\n`,
      );

      const previousBin = process.env.GRACE_FFMPEG_BIN;
      const previousLog = process.env.GRACE_FFMPEG_TEST_LOG;
      const previousGrace = process.env.GRACE_TRANSCODE_ABORT_GRACE_MS;
      process.env.GRACE_FFMPEG_BIN = wrapperPath;
      process.env.GRACE_FFMPEG_TEST_LOG = logPath;
      process.env.GRACE_TRANSCODE_ABORT_GRACE_MS = "60";
      yield* withMediaHandler(
        { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
        (webHandler) =>
          Effect.gen(function* () {
            const res = yield* webRequest(
              webHandler,
              "/stream/gracecleanup?format=opus&bitrate=160",
            );
            expect(res.status).toBe(200);
            const first = yield* Effect.promise(() => readFirstChunk(res));
            yield* Effect.promise(() => first.reader.cancel());

            yield* Effect.promise(() =>
              waitForDirectory(cacheDir, (entries) => entries.length === 0),
            );
            const pid = pidsFromLog(logPath)[0]!;
            expect(NodeFS.existsSync(`/proc/${pid}`)).toBe(false);
            expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);
          }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoreEnv("GRACE_FFMPEG_BIN", previousBin);
            restoreEnv("GRACE_FFMPEG_TEST_LOG", previousLog);
            restoreEnv("GRACE_TRANSCODE_ABORT_GRACE_MS", previousGrace);
          }),
        ),
      );
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("cleans up and clears abort grace when ffmpeg fails during grace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-grace-fail-" });
      const musicDir = NodePath.join(tmpRoot, "music");
      const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
      const scriptPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
      const releasePath = NodePath.join(tmpRoot, "release");
      const logPath = NodePath.join(tmpRoot, "ffmpeg.log");
      NodeFS.mkdirSync(musicDir, { recursive: true });
      NodeFS.mkdirSync(cacheDir, { recursive: true });
      yield* Effect.promise(() => makeFlacFixture(musicDir, ["gracefail"], 20));
      writeExecutableScript(
        scriptPath,
        `#!/bin/sh\nprintf '%s\\n' "$$" >> "$GRACE_FFMPEG_TEST_LOG"\nprintf 'partial-bytes'\nwhile [ ! -f "$FAKE_FFMPEG_RELEASE" ]; do sleep 0.01; done\nexit 1\n`,
      );

      const previousBin = process.env.GRACE_FFMPEG_BIN;
      const previousLog = process.env.GRACE_FFMPEG_TEST_LOG;
      const previousRelease = process.env.FAKE_FFMPEG_RELEASE;
      const previousGrace = process.env.GRACE_TRANSCODE_ABORT_GRACE_MS;
      process.env.GRACE_FFMPEG_BIN = scriptPath;
      process.env.GRACE_FFMPEG_TEST_LOG = logPath;
      process.env.FAKE_FFMPEG_RELEASE = releasePath;
      process.env.GRACE_TRANSCODE_ABORT_GRACE_MS = "5000";
      yield* withMediaHandler(
        { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
        (webHandler) =>
          Effect.gen(function* () {
            const firstRes = yield* webRequest(
              webHandler,
              "/stream/gracefail?format=opus&bitrate=160",
            );
            expect(firstRes.status).toBe(200);
            const first = yield* Effect.promise(() => readFirstChunk(firstRes));
            yield* Effect.promise(() => first.reader.cancel());

            NodeFS.writeFileSync(releasePath, "go");
            yield* Effect.promise(() =>
              waitForDirectory(cacheDir, (entries) => entries.length === 0),
            );
            expect(pidsFromLog(logPath)).toHaveLength(1);
            const firstPid = pidsFromLog(logPath)[0]!;
            expect(NodeFS.existsSync(`/proc/${firstPid}`)).toBe(false);

            NodeFS.unlinkSync(releasePath);
            const secondRes = yield* webRequest(
              webHandler,
              "/stream/gracefail?format=opus&bitrate=160",
            );
            expect(secondRes.status).toBe(200);
            const second = yield* Effect.promise(() => readFirstChunk(secondRes));
            NodeFS.writeFileSync(releasePath, "go");
            const secondRest = yield* Effect.promise(() => readUntilError(second.reader));
            const secondBytes = concatChunks([second.chunk, secondRest.bytes]);
            expect(secondRest.failed).toBe(true);
            expect(Buffer.from(secondBytes).toString("utf8")).toContain("partial-bytes");
            expect(pidsFromLog(logPath)).toHaveLength(2);
            expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);
          }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoreEnv("GRACE_FFMPEG_BIN", previousBin);
            restoreEnv("GRACE_FFMPEG_TEST_LOG", previousLog);
            restoreEnv("FAKE_FFMPEG_RELEASE", previousRelease);
            restoreEnv("GRACE_TRANSCODE_ABORT_GRACE_MS", previousGrace);
          }),
        ),
      );
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "keeps an in-flight transcode alive when one of several offset subscribers cancels",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-offsets-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const wrapperPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const logPath = NodePath.join(tmpRoot, "ffmpeg.log");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["offsets"], 240));
        writeExecutableScript(
          wrapperPath,
          `#!/bin/sh\nprintf '%s\\n' "$$" >> "$GRACE_FFMPEG_TEST_LOG"\nexec ffmpeg "$@"\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousLog = process.env.GRACE_FFMPEG_TEST_LOG;
        const previousGrace = process.env.GRACE_TRANSCODE_ABORT_GRACE_MS;
        process.env.GRACE_FFMPEG_BIN = wrapperPath;
        process.env.GRACE_FFMPEG_TEST_LOG = logPath;
        process.env.GRACE_TRANSCODE_ABORT_GRACE_MS = "0";
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const fullRes = yield* webRequest(
                webHandler,
                "/stream/offsets?format=opus&bitrate=160",
              );
              expect(fullRes.status).toBe(200);
              const full = yield* Effect.promise(() => readFirstChunk(fullRes));

              const rangedRes = yield* webRequest(
                webHandler,
                "/stream/offsets?format=opus&bitrate=160",
                { headers: { range: "bytes=1024-2047" } },
              );
              expect(rangedRes.status).toBe(206);
              expect(rangedRes.headers.get("content-range")).toBe("bytes 1024-2047/*");
              expect(rangedRes.headers.get("content-length")).toBe("1024");

              const tailRes = yield* webRequest(
                webHandler,
                "/stream/offsets?format=opus&bitrate=160",
              );
              expect(tailRes.status).toBe(200);
              yield* Effect.promise(() => full.reader.cancel());

              const rangedBytes = yield* Effect.promise(() => readAllBytes(rangedRes));
              expect(rangedBytes.byteLength).toBe(1024);
              const tailBytes = yield* Effect.promise(() => readAllBytes(tailRes));
              expect(tailBytes.byteLength).toBeGreaterThan(1024);

              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some((entry) => !entry.includes(".tmp-")),
                ),
              );
              const entries = NodeFS.readdirSync(cacheDir);
              expect(entries.some((entry) => entry.includes(".tmp-"))).toBe(false);
              expect(entries).toHaveLength(1);
              const cached = NodeFS.readFileSync(NodePath.join(cacheDir, entries[0]!));
              expect(Buffer.compare(Buffer.from(tailBytes), cached)).toBe(0);
              expect(Buffer.compare(Buffer.from(rangedBytes), cached.subarray(1024, 2048))).toBe(0);
              expect(pidsFromLog(logPath)).toHaveLength(1);
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("GRACE_FFMPEG_TEST_LOG", previousLog);
              restoreEnv("GRACE_TRANSCODE_ABORT_GRACE_MS", previousGrace);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("aborts in-flight live transcodes and removes temp output on handler shutdown", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-shutdown-" });
      const musicDir = NodePath.join(tmpRoot, "music");
      const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
      const wrapperPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
      const logPath = NodePath.join(tmpRoot, "ffmpeg.log");
      NodeFS.mkdirSync(musicDir, { recursive: true });
      NodeFS.mkdirSync(cacheDir, { recursive: true });
      yield* Effect.promise(() => makeFlacFixture(musicDir, ["shutdown"], 240));
      writeExecutableScript(
        wrapperPath,
        `#!/bin/sh\nprintf '%s\\n' "$$" >> "$GRACE_FFMPEG_TEST_LOG"\nexec ffmpeg "$@"\n`,
      );

      const previousBin = process.env.GRACE_FFMPEG_BIN;
      const previousLog = process.env.GRACE_FFMPEG_TEST_LOG;
      const previousGrace = process.env.GRACE_TRANSCODE_ABORT_GRACE_MS;
      process.env.GRACE_FFMPEG_BIN = wrapperPath;
      process.env.GRACE_FFMPEG_TEST_LOG = logPath;
      process.env.GRACE_TRANSCODE_ABORT_GRACE_MS = "5000";
      let openReader: BodyReader | undefined;
      yield* withMediaHandler(
        { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
        (webHandler) =>
          Effect.gen(function* () {
            const res = yield* webRequest(webHandler, "/stream/shutdown?format=opus&bitrate=160");
            expect(res.status).toBe(200);
            const first = yield* Effect.promise(() => readFirstChunk(res));
            openReader = first.reader;
          }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoreEnv("GRACE_FFMPEG_BIN", previousBin);
            restoreEnv("GRACE_FFMPEG_TEST_LOG", previousLog);
            restoreEnv("GRACE_TRANSCODE_ABORT_GRACE_MS", previousGrace);
          }),
        ),
      );
      const reader = openReader;
      if (reader !== undefined) {
        yield* Effect.promise(() => reader.cancel().catch(() => undefined));
      }
      yield* Effect.promise(() => waitForDirectory(cacheDir, (entries) => entries.length === 0));
      const pid = pidsFromLog(logPath)[0]!;
      expect(NodeFS.existsSync(`/proc/${pid}`)).toBe(false);
      expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "falls back to the source when ffmpeg fails before a bounded live range completes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-bounded-fail-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const scriptPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const releasePath = NodePath.join(tmpRoot, "release");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["boundedfail"], 20));
        writeExecutableScript(
          scriptPath,
          `#!/bin/sh\nprintf '0123456789'\nwhile [ ! -f "$FAKE_FFMPEG_RELEASE" ]; do sleep 0.01; done\nexit 1\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousRelease = process.env.FAKE_FFMPEG_RELEASE;
        process.env.GRACE_FFMPEG_BIN = scriptPath;
        process.env.FAKE_FFMPEG_RELEASE = releasePath;
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const responsePromise = handleRequest(
                webHandler,
                new Request("http://grace.local/stream/boundedfail?format=opus&bitrate=160", {
                  headers: { range: "bytes=4-100" },
                }),
              );
              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some(
                    (entry) => entry.includes(".tmp-") && entry.startsWith("boundedfail-"),
                  ),
                ),
              );
              NodeFS.writeFileSync(releasePath, "go");
              const res = yield* Effect.promise(() => responsePromise);
              expect(res.status).toBe(206);
              expect(res.headers.get("content-type")).toBe("audio/flac");
              expect(res.headers.get("x-grace-transcode")).toBe("fallback");
              const source = NodeFS.readFileSync(NodePath.join(musicDir, "boundedfail.flac"));
              expect(res.headers.get("content-range")).toBe(`bytes 4-100/${source.byteLength}`);
              expect(res.headers.get("content-length")).toBe("97");
              const bytes = yield* Effect.promise(() => readAllBytes(res));
              expect(Buffer.compare(Buffer.from(bytes), source.subarray(4, 101))).toBe(0);
              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) => entries.length === 0),
              );
              expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("FAKE_FFMPEG_RELEASE", previousRelease);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "completes a bounded live range even if ffmpeg fails after the requested bytes are written",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "grace-media-bounded-late-fail-",
        });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const scriptPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const releasePath = NodePath.join(tmpRoot, "release");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["boundedlate"], 20));
        writeExecutableScript(
          scriptPath,
          `#!/bin/sh\ni=0\nwhile [ "$i" -lt 20 ]; do printf '0123456789'; i=$((i + 1)); done\nwhile [ ! -f "$FAKE_FFMPEG_RELEASE" ]; do sleep 0.01; done\nexit 1\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousRelease = process.env.FAKE_FFMPEG_RELEASE;
        process.env.GRACE_FFMPEG_BIN = scriptPath;
        process.env.FAKE_FFMPEG_RELEASE = releasePath;
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const res = yield* webRequest(
                webHandler,
                "/stream/boundedlate?format=opus&bitrate=160",
                { headers: { range: "bytes=4-100" } },
              );
              expect(res.status).toBe(206);
              expect(res.headers.get("content-range")).toBe("bytes 4-100/*");
              expect(res.headers.get("content-length")).toBe("97");
              const bytes = yield* Effect.promise(() => readAllBytes(res));
              expect(
                Buffer.compare(
                  Buffer.from(bytes),
                  Buffer.from("0123456789".repeat(20).slice(4, 101)),
                ),
              ).toBe(0);
              NodeFS.writeFileSync(releasePath, "go");
              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) => entries.length === 0),
              );
              expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("FAKE_FFMPEG_RELEASE", previousRelease);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("clamps a bounded live range end beyond committed output to the exact cache size", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-bounded-clamp-" });
      const musicDir = NodePath.join(tmpRoot, "music");
      const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
      NodeFS.mkdirSync(musicDir, { recursive: true });
      NodeFS.mkdirSync(cacheDir, { recursive: true });
      yield* Effect.promise(() => makeFlacFixture(musicDir, ["clamped"], 20));

      yield* withMediaHandler(
        { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
        (webHandler) =>
          Effect.gen(function* () {
            const res = yield* webRequest(webHandler, "/stream/clamped?format=opus&bitrate=160", {
              headers: { range: "bytes=1024-999999999" },
            });
            expect(res.status).toBe(206);
            expect(res.headers.get("content-type")).toBe("audio/ogg");
            const entry = NodeFS.readdirSync(cacheDir).find(
              (name) => !name.includes(".tmp-") && name.startsWith("clamped-"),
            );
            expect(entry).toBeDefined();
            const cached = NodeFS.readFileSync(NodePath.join(cacheDir, entry!));
            expect(cached.byteLength).toBeGreaterThan(1024);
            expect(res.headers.get("content-range")).toBe(
              `bytes 1024-${cached.byteLength - 1}/${cached.byteLength}`,
            );
            expect(res.headers.get("content-length")).toBe(String(cached.byteLength - 1024));
            const bytes = yield* Effect.promise(() => readAllBytes(res));
            expect(bytes.byteLength).toBe(cached.byteLength - 1024);
            expect(Buffer.compare(Buffer.from(bytes), cached.subarray(1024))).toBe(0);
            expect(NodeFS.readdirSync(cacheDir).some((name) => name.includes(".tmp-"))).toBe(false);
          }),
      );
    }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "streams satisfiable multi-range requests as a live full 200 response before ffmpeg exits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-multi-live-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const scriptPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const releasePath = NodePath.join(tmpRoot, "release");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["multilive", "staleifrange"], 20));
        writeExecutableScript(
          scriptPath,
          `#!/bin/sh\nprintf '0123456789'\nwhile [ ! -f "$FAKE_FFMPEG_RELEASE" ]; do sleep 0.01; done\nexit 0\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousRelease = process.env.FAKE_FFMPEG_RELEASE;
        process.env.GRACE_FFMPEG_BIN = scriptPath;
        process.env.FAKE_FFMPEG_RELEASE = releasePath;
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const res = yield* webRequest(
                webHandler,
                "/stream/multilive?format=opus&bitrate=160",
                { headers: { range: "bytes=0-1,10-11" } },
              );
              expect(res.status).toBe(200);
              expect(res.headers.get("content-range")).toBeNull();
              expect(res.headers.get("content-length")).toBeNull();
              const first = yield* Effect.promise(() => readFirstChunk(res));
              NodeFS.writeFileSync(releasePath, "go");
              const rest = yield* Effect.promise(() => readUntilError(first.reader));
              expect(rest.failed).toBe(false);
              const bytes = concatChunks([first.chunk, rest.bytes]);
              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some((entry) => !entry.includes(".tmp-")),
                ),
              );
              const entry = NodeFS.readdirSync(cacheDir).find(
                (name) => !name.includes(".tmp-") && name.startsWith("multilive-"),
              );
              expect(entry).toBeDefined();
              const cached = NodeFS.readFileSync(NodePath.join(cacheDir, entry!));
              expect(Buffer.compare(Buffer.from(bytes), cached)).toBe(0);
              expect(Buffer.from(cached).toString("utf8")).toBe("0123456789");

              NodeFS.unlinkSync(releasePath);
              const staleRes = yield* webRequest(
                webHandler,
                "/stream/staleifrange?format=opus&bitrate=160",
                { headers: { range: "bytes=1024-", "if-range": '"stale-etag"' } },
              );
              expect(staleRes.status).toBe(200);
              expect(staleRes.headers.get("content-range")).toBeNull();
              expect(staleRes.headers.get("content-length")).toBeNull();
              NodeFS.writeFileSync(releasePath, "go");
              const staleBytes = yield* Effect.promise(() => readAllBytes(staleRes));
              expect(Buffer.from(staleBytes).toString("utf8")).toBe("0123456789");
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("FAKE_FFMPEG_RELEASE", previousRelease);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "streams uncertain multi-range live after its lowest start and falls back or returns exact 416",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-multi-probe-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const scriptPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const releasePath = NodePath.join(tmpRoot, "release");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() =>
          makeFlacFixture(musicDir, ["multilatency", "multiunsat", "multifail"], 20),
        );
        writeExecutableScript(
          scriptPath,
          `#!/bin/sh\ni=0\nwhile [ "$i" -lt 30 ]; do printf '0123456789'; i=$((i + 1)); done\nwhile [ ! -f "$FAKE_FFMPEG_RELEASE" ]; do sleep 0.01; done\nexit "$(cat "$FAKE_FFMPEG_RELEASE")"\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousRelease = process.env.FAKE_FFMPEG_RELEASE;
        process.env.GRACE_FFMPEG_BIN = scriptPath;
        process.env.FAKE_FFMPEG_RELEASE = releasePath;
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const liveRes = yield* webRequest(
                webHandler,
                "/stream/multilatency?format=opus&bitrate=160",
                { headers: { range: "bytes=200-300,400-500" } },
              );
              expect(liveRes.status).toBe(200);
              expect(liveRes.headers.get("content-range")).toBeNull();
              expect(liveRes.headers.get("content-length")).toBeNull();
              const first = yield* Effect.promise(() => readFirstChunk(liveRes));
              NodeFS.writeFileSync(releasePath, "0");
              const rest = yield* Effect.promise(() => readUntilError(first.reader));
              expect(rest.failed).toBe(false);
              const bytes = concatChunks([first.chunk, rest.bytes]);
              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some(
                    (entry) => !entry.includes(".tmp-") && entry.startsWith("multilatency-"),
                  ),
                ),
              );
              const liveEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("multilatency-"),
              );
              expect(liveEntry).toBeDefined();
              const liveCache = NodeFS.readFileSync(NodePath.join(cacheDir, liveEntry!));
              expect(liveCache.byteLength).toBe(300);
              expect(Buffer.compare(Buffer.from(bytes), liveCache)).toBe(0);

              NodeFS.unlinkSync(releasePath);
              const unsatPromise = handleRequest(
                webHandler,
                new Request("http://grace.local/stream/multiunsat?format=opus&bitrate=160", {
                  headers: { range: "bytes=400-500,600-700" },
                }),
              );
              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some(
                    (entry) => entry.includes(".tmp-") && entry.startsWith("multiunsat-"),
                  ),
                ),
              );
              NodeFS.writeFileSync(releasePath, "0");
              const unsatRes = yield* Effect.promise(() => unsatPromise);
              expect(unsatRes.status).toBe(416);
              const unsatEntry = NodeFS.readdirSync(cacheDir).find(
                (entry) => !entry.includes(".tmp-") && entry.startsWith("multiunsat-"),
              );
              expect(unsatEntry).toBeDefined();
              const unsatCache = NodeFS.readFileSync(NodePath.join(cacheDir, unsatEntry!));
              expect(unsatCache.byteLength).toBe(300);
              expect(unsatRes.headers.get("content-range")).toBe("bytes */300");

              NodeFS.unlinkSync(releasePath);
              const failPromise = handleRequest(
                webHandler,
                new Request("http://grace.local/stream/multifail?format=opus&bitrate=160", {
                  headers: { range: "bytes=400-500,600-700" },
                }),
              );
              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) =>
                  entries.some(
                    (entry) => entry.includes(".tmp-") && entry.startsWith("multifail-"),
                  ),
                ),
              );
              NodeFS.writeFileSync(releasePath, "1");
              const failRes = yield* Effect.promise(() => failPromise);
              expect(failRes.status).toBe(200);
              expect(failRes.headers.get("content-type")).toBe("audio/flac");
              expect(failRes.headers.get("x-grace-transcode")).toBe("fallback");
              const source = NodeFS.readFileSync(NodePath.join(musicDir, "multifail.flac"));
              expect(failRes.headers.get("content-length")).toBe(String(source.byteLength));
              const failBytes = yield* Effect.promise(() => readAllBytes(failRes));
              expect(Buffer.compare(Buffer.from(failBytes), source)).toBe(0);
              expect(
                NodeFS.readdirSync(cacheDir).some(
                  (entry) => entry.includes(".tmp-") || entry.startsWith("multifail-"),
                ),
              ).toBe(false);
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("FAKE_FFMPEG_RELEASE", previousRelease);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "falls back to source for suffix and invalid ranges when transcode fails and cleans temp",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-suffix-fail-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const scriptPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["suffixfail", "invalidfail"], 20));
        writeExecutableScript(scriptPath, "#!/bin/sh\nexit 1\n");

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        process.env.GRACE_FFMPEG_BIN = scriptPath;
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              const suffixRes = yield* webRequest(
                webHandler,
                "/stream/suffixfail?format=opus&bitrate=160",
                { headers: { range: "bytes=-64" } },
              );
              expect(suffixRes.status).toBe(206);
              expect(suffixRes.headers.get("content-type")).toBe("audio/flac");
              expect(suffixRes.headers.get("x-grace-transcode")).toBe("fallback");
              const suffixSource = NodeFS.readFileSync(NodePath.join(musicDir, "suffixfail.flac"));
              expect(suffixRes.headers.get("content-range")).toBe(
                `bytes ${suffixSource.byteLength - 64}-${suffixSource.byteLength - 1}/${suffixSource.byteLength}`,
              );
              expect(suffixRes.headers.get("content-length")).toBe("64");
              const suffixBytes = yield* Effect.promise(() => readAllBytes(suffixRes));
              expect(
                Buffer.compare(
                  Buffer.from(suffixBytes),
                  suffixSource.subarray(suffixSource.byteLength - 64),
                ),
              ).toBe(0);

              const invalidRes = yield* webRequest(
                webHandler,
                "/stream/invalidfail?format=opus&bitrate=160",
                { headers: { range: "bytes=abc" } },
              );
              expect(invalidRes.status).toBe(416);
              const invalidSource = NodeFS.readFileSync(
                NodePath.join(musicDir, "invalidfail.flac"),
              );
              expect(invalidRes.headers.get("content-range")).toBe(
                `bytes */${invalidSource.byteLength}`,
              );
              expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);
            }),
        ).pipe(Effect.ensuring(Effect.sync(() => restoreEnv("GRACE_FFMPEG_BIN", previousBin))));
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect(
    "errors a non-zero open-ended live range after partial bytes and cleans temp output",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-open-fail-" });
        const musicDir = NodePath.join(tmpRoot, "music");
        const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
        const scriptPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
        const releasePath = NodePath.join(tmpRoot, "release");
        NodeFS.mkdirSync(musicDir, { recursive: true });
        NodeFS.mkdirSync(cacheDir, { recursive: true });
        yield* Effect.promise(() => makeFlacFixture(musicDir, ["openfail"], 20));
        writeExecutableScript(
          scriptPath,
          `#!/bin/sh\nprintf '0123456789'\nwhile [ ! -f "$FAKE_FFMPEG_RELEASE" ]; do sleep 0.01; done\nexit 1\n`,
        );

        const previousBin = process.env.GRACE_FFMPEG_BIN;
        const previousRelease = process.env.FAKE_FFMPEG_RELEASE;
        process.env.GRACE_FFMPEG_BIN = scriptPath;
        process.env.FAKE_FFMPEG_RELEASE = releasePath;
        yield* withMediaHandler(
          { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
          (webHandler) =>
            Effect.gen(function* () {
              NodeFS.writeFileSync(releasePath, "go");
              const res = yield* webRequest(
                webHandler,
                "/stream/openfail?format=opus&bitrate=160",
                { headers: { range: "bytes=4-" } },
              );
              expect(res.status).toBe(206);
              expect(res.headers.get("content-range")).toMatch(/^bytes 4-\d+\/\d+$/);
              expect(res.headers.get("x-grace-transcode")).toBe("fallback");
              const bytes = yield* Effect.promise(() => readAllBytes(res));
              expect(res.headers.get("content-length")).toBe(String(bytes.byteLength));
              yield* Effect.promise(() =>
                waitForDirectory(cacheDir, (entries) => entries.length === 0),
              );
              expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restoreEnv("GRACE_FFMPEG_BIN", previousBin);
              restoreEnv("FAKE_FFMPEG_RELEASE", previousRelease);
            }),
          ),
        );
      }).pipe(Effect.provide(BunServices.layer)),
  );

  it.effect("cleans up when a paused subscriber cancels before reading any body bytes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tmpRoot = yield* fs.makeTempDirectoryScoped({ prefix: "grace-media-paused-cancel-" });
      const musicDir = NodePath.join(tmpRoot, "music");
      const cacheDir = NodePath.join(tmpRoot, "transcode-cache");
      const wrapperPath = NodePath.join(tmpRoot, "bin", "ffmpeg");
      const logPath = NodePath.join(tmpRoot, "ffmpeg.log");
      NodeFS.mkdirSync(musicDir, { recursive: true });
      NodeFS.mkdirSync(cacheDir, { recursive: true });
      yield* Effect.promise(() => makeFlacFixture(musicDir, ["pausedcancel"], 20));
      writeExecutableScript(
        wrapperPath,
        `#!/bin/sh\nprintf '%s\\n' "$$" >> "$GRACE_FFMPEG_TEST_LOG"\nexec ffmpeg "$@"\n`,
      );

      const previousBin = process.env.GRACE_FFMPEG_BIN;
      const previousLog = process.env.GRACE_FFMPEG_TEST_LOG;
      const previousGrace = process.env.GRACE_TRANSCODE_ABORT_GRACE_MS;
      process.env.GRACE_FFMPEG_BIN = wrapperPath;
      process.env.GRACE_FFMPEG_TEST_LOG = logPath;
      process.env.GRACE_TRANSCODE_ABORT_GRACE_MS = "0";
      yield* withMediaHandler(
        { musicDir, dbPath: NodePath.join(tmpRoot, "grace.sqlite") },
        (webHandler) =>
          Effect.gen(function* () {
            const res = yield* webRequest(
              webHandler,
              "/stream/pausedcancel?format=opus&bitrate=160",
            );
            expect(res.status).toBe(200);
            const reader = createChunkReader(res);
            yield* Effect.promise(() => reader.cancel());
            yield* Effect.promise(() =>
              waitForDirectory(cacheDir, (entries) => entries.length === 0),
            );
            expect(NodeFS.readdirSync(cacheDir)).toHaveLength(0);
            const pid = pidsFromLog(logPath)[0]!;
            expect(NodeFS.existsSync(`/proc/${pid}`)).toBe(false);
          }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoreEnv("GRACE_FFMPEG_BIN", previousBin);
            restoreEnv("GRACE_FFMPEG_TEST_LOG", previousLog);
            restoreEnv("GRACE_TRANSCODE_ABORT_GRACE_MS", previousGrace);
          }),
        ),
      );
    }).pipe(Effect.provide(BunServices.layer)),
  );
});

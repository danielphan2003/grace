// @effect-diagnostics globalTimers:off globalFetch:off globalDate:off nodeBuiltinImport:off -- Runs the isolated provider bridge and its bounded child processes outside the Effect server runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";

type YoutubeSearchResult = {
  readonly id: string;
  readonly title: string;
  readonly channel: string;
  readonly durationMs: number;
  readonly thumbnailUrl?: string;
  readonly webpageUrl: string;
};

const MAX_QUERY_LENGTH = 200;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const MAX_AUDIO_CACHE_BYTES = 96 * 1024 * 1024;
const AUDIO_CACHE_TTL_MS = 15 * 60_000;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/u;
const SLUG = /^[A-Za-z0-9._-]{1,160}$/u;

type CachedAudio = {
  readonly data: Buffer;
  readonly contentType: string;
  readonly expiresAt: number;
};

const youtubeAudioCache = new Map<string, CachedAudio>();
const youtubeAudioInflight = new Map<string, Promise<CachedAudio>>();
let youtubeAudioCacheBytes = 0;

const config = {
  host: process.env.GRACE_ACQUISITION_HOST ?? "127.0.0.1",
  port: Number.parseInt(process.env.GRACE_ACQUISITION_PORT ?? "5031", 10),
  ytDlp: process.env.GRACE_YTDLP_PATH ?? "yt-dlp",
  soulseekUrl: process.env.GRACE_SLSKR_URL ?? "http://127.0.0.1:5030",
  soulseekToken: process.env.GRACE_SLSKR_TOKEN ?? "",
};

const json = (response: NodeHttp.ServerResponse, body: unknown, status = 200): void => {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
};

const runBoundedBytes = async (
  executable: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  maxBytes: number,
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(executable, [...args], {
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        PATH: process.env.PATH ?? "",
        ...(process.env.SSL_CERT_FILE === undefined
          ? {}
          : { SSL_CERT_FILE: process.env.SSL_CERT_FILE }),
      },
    });
    const chunks: Array<Uint8Array> = [];
    let outputBytes = 0;
    let settled = false;
    const finishError = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    };
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      finishError(new Error("provider timeout"));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Uint8Array) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > maxBytes) {
        child.kill("SIGKILL");
        finishError(new Error("provider output limit"));
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", (error) => {
      finishError(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error("provider command failed"));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });

const runBounded = async (
  executable: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<string> =>
  (await runBoundedBytes(executable, args, timeoutMs, MAX_OUTPUT_BYTES)).toString("utf8");

const safeHttpsUrl = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
};

const pickThumbnailUrl = (entry: Record<string, unknown>): string | undefined => {
  const direct = safeHttpsUrl(entry.thumbnail);
  if (direct !== undefined) return direct;
  if (!Array.isArray(entry.thumbnails)) return undefined;
  let fallback: string | undefined;
  let bestUrl: string | undefined;
  let bestWidth = Number.POSITIVE_INFINITY;
  for (const item of entry.thumbnails) {
    if (typeof item !== "object" || item === null) continue;
    const candidate = item as { url?: unknown; width?: unknown };
    const url = safeHttpsUrl(candidate.url);
    if (url === undefined) continue;
    fallback = url;
    if (
      typeof candidate.width === "number" &&
      Number.isFinite(candidate.width) &&
      candidate.width >= 180 &&
      candidate.width < bestWidth
    ) {
      bestWidth = candidate.width;
      bestUrl = url;
    }
  }
  return bestUrl ?? fallback;
};

const searchYoutube = async (query: string): Promise<ReadonlyArray<YoutubeSearchResult>> => {
  const output = await runBounded(
    config.ytDlp,
    [
      "--dump-single-json",
      "--flat-playlist",
      "--no-warnings",
      "--no-progress",
      "--ignore-errors",
      "--playlist-end",
      "8",
      `ytsearch8:${query}`,
    ],
    12_000,
  );
  const payload = JSON.parse(output) as { entries?: ReadonlyArray<Record<string, unknown>> };
  return (payload.entries ?? [])
    .filter((entry) => typeof entry.id === "string" && YOUTUBE_ID.test(entry.id))
    .map((entry) => {
      const result: {
        id: string;
        title: string;
        channel: string;
        durationMs: number;
        thumbnailUrl?: string;
        webpageUrl: string;
      } = {
        id: entry.id as string,
        title: typeof entry.title === "string" ? entry.title : "Untitled",
        channel:
          typeof entry.channel === "string"
            ? entry.channel
            : typeof entry.uploader === "string"
              ? entry.uploader
              : "YouTube",
        durationMs:
          typeof entry.duration === "number" && Number.isFinite(entry.duration)
            ? Math.max(0, Math.round(entry.duration * 1000))
            : 0,
        webpageUrl: `https://www.youtube.com/watch?v=${entry.id as string}`,
      };
      const thumbnailUrl = pickThumbnailUrl(entry);
      if (thumbnailUrl !== undefined) {
        result.thumbnailUrl = thumbnailUrl;
      }
      return result;
    });
};

const detectAudioContentType = (data: Buffer): string => {
  if (
    data.byteLength >= 4 &&
    data[0] === 0x1a &&
    data[1] === 0x45 &&
    data[2] === 0xdf &&
    data[3] === 0xa3
  ) {
    return "audio/webm";
  }
  if (
    data.byteLength >= 8 &&
    data[4] === 0x66 &&
    data[5] === 0x74 &&
    data[6] === 0x79 &&
    data[7] === 0x70
  ) {
    return "audio/mp4";
  }
  if (
    data.byteLength >= 4 &&
    data[0] === 0x4f &&
    data[1] === 0x67 &&
    data[2] === 0x67 &&
    data[3] === 0x53
  ) {
    return "audio/ogg";
  }
  return "application/octet-stream";
};

const evictExpiredAudio = (now: number): void => {
  for (const [key, entry] of youtubeAudioCache) {
    if (entry.expiresAt <= now) {
      youtubeAudioCache.delete(key);
      youtubeAudioCacheBytes -= entry.data.byteLength;
    }
  }
};

const cacheYoutubeAudio = (id: string, entry: CachedAudio): void => {
  const existing = youtubeAudioCache.get(id);
  if (existing !== undefined) {
    youtubeAudioCache.delete(id);
    youtubeAudioCacheBytes -= existing.data.byteLength;
  }
  evictExpiredAudio(Date.now());
  while (
    youtubeAudioCache.size > 0 &&
    youtubeAudioCacheBytes + entry.data.byteLength > MAX_AUDIO_CACHE_BYTES
  ) {
    const oldestKey = youtubeAudioCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = youtubeAudioCache.get(oldestKey);
    youtubeAudioCache.delete(oldestKey);
    if (oldest !== undefined) youtubeAudioCacheBytes -= oldest.data.byteLength;
  }
  if (entry.data.byteLength <= MAX_AUDIO_CACHE_BYTES) {
    youtubeAudioCache.set(id, entry);
    youtubeAudioCacheBytes += entry.data.byteLength;
  }
};

const downloadYoutubeAudio = async (id: string): Promise<CachedAudio> => {
  if (!YOUTUBE_ID.test(id)) throw new Error("invalid video id");
  const now = Date.now();
  const cached = youtubeAudioCache.get(id);
  if (cached !== undefined && cached.expiresAt > now) {
    youtubeAudioCache.delete(id);
    youtubeAudioCache.set(id, cached);
    return cached;
  }
  const inflight = youtubeAudioInflight.get(id);
  if (inflight !== undefined) return inflight;

  const job = (async (): Promise<CachedAudio> => {
    const data = await runBoundedBytes(
      config.ytDlp,
      [
        "--no-warnings",
        "--no-progress",
        "--no-playlist",
        "--format",
        "bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio",
        "-o",
        "-",
        `https://www.youtube.com/watch?v=${id}`,
      ],
      90_000,
      MAX_AUDIO_BYTES,
    );
    if (data.byteLength === 0) throw new Error("empty audio stream");
    const entry: CachedAudio = {
      data,
      contentType: detectAudioContentType(data),
      expiresAt: Date.now() + AUDIO_CACHE_TTL_MS,
    };
    cacheYoutubeAudio(id, entry);
    return entry;
  })();

  youtubeAudioInflight.set(id, job);
  try {
    return await job;
  } finally {
    youtubeAudioInflight.delete(id);
  }
};

const parseByteRange = (
  header: string,
  total: number,
): { readonly start: number; readonly end: number } | "invalid" => {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (match === null) return "invalid";
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (startRaw.length === 0 && endRaw.length === 0) return "invalid";
  if (startRaw.length === 0) {
    const suffix = Number.parseInt(endRaw, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, total - suffix);
    return { start, end: total - 1 };
  }
  const start = Number.parseInt(startRaw, 10);
  const end = endRaw.length === 0 ? total - 1 : Math.min(total - 1, Number.parseInt(endRaw, 10));
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= total ||
    end < start
  ) {
    return "invalid";
  }
  return { start, end };
};

const readJsonBody = async (request: NodeHttp.IncomingMessage): Promise<unknown> => {
  const pieces: Array<Uint8Array> = [];
  let size = 0;
  for await (const part of request) {
    const chunk = part as Uint8Array;
    size += chunk.byteLength;
    if (size > 16 * 1024) throw new Error("request too large");
    pieces.push(chunk);
  }
  return JSON.parse(Buffer.concat(pieces).toString("utf8"));
};

const soulseek = async (path: string, init: RequestInit = {}): Promise<Response> =>
  fetch(new URL(path, config.soulseekUrl), {
    ...init,
    headers: {
      accept: "application/json",
      authorization: `Bearer ${config.soulseekToken}`,
      origin: config.soulseekUrl,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...init.headers,
    },
    signal: AbortSignal.timeout(8_000),
    redirect: "error",
  });

const server = NodeHttp.createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://acquisition.local");
  try {
    if (request.method === "GET" && url.pathname === "/health") {
      json(response, { status: "ok", service: "grace-acquisition" });
      return;
    }

    if (request.method === "GET" && url.pathname === "/youtube/search") {
      const query = (url.searchParams.get("q") ?? "").trim();
      if (query.length === 0 || query.length > MAX_QUERY_LENGTH) {
        json(response, { error: "invalid query" }, 400);
        return;
      }
      json(response, { query, results: await searchYoutube(query) });
      return;
    }

    const youtubeStream = /^\/youtube\/([A-Za-z0-9_-]{11})\/stream$/u.exec(url.pathname);
    if (request.method === "GET" && youtubeStream !== null) {
      const audio = await downloadYoutubeAudio(youtubeStream[1]!);
      const total = audio.data.byteLength;
      const baseHeaders: Record<string, string> = {
        "accept-ranges": "bytes",
        "cache-control": "private, no-store",
        "content-type": audio.contentType,
        "x-content-type-options": "nosniff",
      };
      const rangeHeader = request.headers.range;
      if (rangeHeader !== undefined) {
        const range = parseByteRange(rangeHeader, total);
        if (range === "invalid") {
          response.writeHead(416, {
            ...baseHeaders,
            "content-range": `bytes */${total}`,
          });
          response.end();
          return;
        }
        const slice = audio.data.subarray(range.start, range.end + 1);
        response.writeHead(206, {
          ...baseHeaders,
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${range.start}-${range.end}/${total}`,
        });
        response.end(slice);
        return;
      }
      response.writeHead(200, {
        ...baseHeaders,
        "content-length": String(total),
      });
      response.end(audio.data);
      return;
    }

    if (request.method === "POST" && url.pathname === "/soulseek/searches") {
      const body = (await readJsonBody(request)) as { query?: unknown };
      const query = typeof body.query === "string" ? body.query.trim() : "";
      if (query.length === 0 || query.length > MAX_QUERY_LENGTH) {
        json(response, { error: "invalid query" }, 400);
        return;
      }
      const upstream = await soulseek("/api/v0/searches", {
        method: "POST",
        body: JSON.stringify({ query, target: "global" }),
      });
      const payload: unknown = await upstream.json();
      json(response, payload, upstream.status);
      return;
    }

    const soulseekSearch = /^\/soulseek\/searches\/([A-Za-z0-9._-]{1,160})$/u.exec(url.pathname);
    if (request.method === "GET" && soulseekSearch !== null) {
      const upstream = await soulseek(`/api/v0/searches/${encodeURIComponent(soulseekSearch[1]!)}`);
      const payload: unknown = await upstream.json();
      json(response, payload, upstream.status);
      return;
    }

    if (request.method === "POST" && url.pathname === "/soulseek/transfers") {
      const body = (await readJsonBody(request)) as {
        peerUsername?: unknown;
        filename?: unknown;
      };
      if (
        typeof body.peerUsername !== "string" ||
        !SLUG.test(body.peerUsername) ||
        typeof body.filename !== "string" ||
        body.filename.length === 0 ||
        body.filename.length > 4096 ||
        body.filename.includes("\0")
      ) {
        json(response, { error: "invalid transfer target" }, 400);
        return;
      }
      const upstream = await soulseek("/api/v0/transfers", {
        method: "POST",
        body: JSON.stringify({
          direction: "download",
          peer_username: body.peerUsername,
          filename: body.filename,
        }),
      });
      const payload: unknown = await upstream.json();
      json(response, payload, upstream.status);
      return;
    }

    const transferId = /^\/soulseek\/transfers\/([A-Za-z0-9._-]{1,160})$/u.exec(url.pathname);
    if (request.method === "GET" && transferId !== null) {
      const upstream = await soulseek(`/api/v0/transfers/${encodeURIComponent(transferId[1]!)}`);
      const payload: unknown = await upstream.json();
      json(response, payload, upstream.status);
      return;
    }

    json(response, { error: "not found" }, 404);
  } catch (error) {
    if (!response.headersSent) {
      const message =
        error instanceof Error && error.message === "invalid video id"
          ? "invalid video id"
          : "provider unavailable";
      json(response, { error: message }, message === "invalid video id" ? 400 : 502);
    } else {
      response.destroy();
    }
  }
});

server.listen(config.port, config.host);

const shutdown = (): void => {
  server.close();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

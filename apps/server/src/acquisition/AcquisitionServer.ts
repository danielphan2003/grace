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
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/u;
const SLUG = /^[A-Za-z0-9._-]{1,160}$/u;
const youtubeStreamCache = new Map<
  string,
  {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly expiresAt: number;
  }
>();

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

const runBounded = async (
  executable: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<string> =>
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
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("provider timeout"));
    }, timeoutMs);
    child.stdout.on("data", (chunk: Uint8Array) => {
      outputBytes += chunk.byteLength;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        child.kill("SIGKILL");
        clearTimeout(timeout);
        reject(new Error("provider output limit"));
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error("provider command failed"));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });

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

const resolveYoutubeStream = async (
  id: string,
): Promise<{ readonly url: string; readonly headers: Readonly<Record<string, string>> }> => {
  if (!YOUTUBE_ID.test(id)) throw new Error("invalid video id");
  const cached = youtubeStreamCache.get(id);
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached;
  const output = await runBounded(
    config.ytDlp,
    [
      "--no-warnings",
      "--no-progress",
      "--format",
      "bestaudio",
      "--dump-single-json",
      `https://www.youtube.com/watch?v=${id}`,
    ],
    12_000,
  );
  const info = JSON.parse(output) as { url?: unknown; http_headers?: unknown };
  const url = typeof info.url === "string" ? info.url : "";
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !/(^|\.)googlevideo\.com$/u.test(parsed.hostname)) {
    throw new Error("unexpected stream host");
  }
  const allowedHeaders = new Set([
    "accept",
    "accept-language",
    "origin",
    "referer",
    "sec-fetch-mode",
    "user-agent",
  ]);
  const headers: Record<string, string> = {};
  if (typeof info.http_headers === "object" && info.http_headers !== null) {
    for (const [name, value] of Object.entries(info.http_headers)) {
      const normalizedName = name.toLowerCase();
      if (allowedHeaders.has(normalizedName) && typeof value === "string") {
        headers[normalizedName] = value;
      }
    }
  }
  if (headers["user-agent"] === undefined) {
    throw new Error("yt-dlp did not provide stream request headers");
  }
  const stream = {
    url: parsed.href,
    headers,
  };
  const providerExpirySeconds = Number.parseInt(parsed.searchParams.get("expire") ?? "", 10);
  const providerExpiry = Number.isFinite(providerExpirySeconds)
    ? providerExpirySeconds * 1000
    : Date.now() + 60_000;
  const expiresAt = Math.min(providerExpiry - 30_000, Date.now() + 10 * 60_000);
  youtubeStreamCache.set(id, { ...stream, expiresAt });
  if (youtubeStreamCache.size > 128) {
    const oldest = youtubeStreamCache.keys().next().value;
    if (oldest !== undefined) youtubeStreamCache.delete(oldest);
  }
  return stream;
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
      const source = await resolveYoutubeStream(youtubeStream[1]!);
      const headers = new Headers(source.headers);
      const range = request.headers.range;
      if (range !== undefined) headers.set("range", range);
      const upstream = await fetch(source.url, {
        headers,
        signal: AbortSignal.timeout(30_000),
        redirect: "error",
      });
      const allowedHeaders: Record<string, string> = {};
      for (const name of ["accept-ranges", "content-length", "content-range", "content-type"]) {
        const value = upstream.headers.get(name);
        if (value !== null) allowedHeaders[name] = value;
      }
      allowedHeaders["cache-control"] = "private, no-store";
      allowedHeaders["x-content-type-options"] = "nosniff";
      response.writeHead(upstream.status, allowedHeaders);
      if (upstream.body === null) {
        response.end();
        return;
      }
      const reader = upstream.body.getReader();
      response.once("close", () => void reader.cancel());
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (!response.write(chunk.value)) {
          await new Promise<void>((resolve) => response.once("drain", resolve));
        }
      }
      response.end();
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

// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalDate:off globalTimers:off -- Bun providers run bounded media tools and HTTPS lookups outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type {
  MusicProvider,
  ProviderRegistry,
  SongRecognitionProvider,
  RecognizedSong,
} from "./index.ts";

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value && typeof value === "object" ? (value as Json) : {};
const string = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);

const formats = new Map([
  ["audio/webm", "matroska"],
  ["audio/mp4", "mov"],
  ["audio/m4a", "mov"],
  ["audio/x-m4a", "mov"],
  ["audio/ogg", "ogg"],
  ["audio/mpeg", "mp3"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/flac", "flac"],
  ["audio/aac", "aac"],
]);

export const supportsAudio = (mime: string) => formats.has(mime);

const FFMPEG_TIMEOUT_MS = 5_000;
const TOOL_TIMEOUT_MS = 12_000;
const REMOTE_TIMEOUT_MS = 22_000;
const MAX_STDOUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;
const RATE_LIMIT_STDERR_PATTERN = /429 Too Many Requests|QuotaExceeded|rate-limited/i;

const clampRetryAfterSec = (value: number): number =>
  Number.isFinite(value) ? Math.max(5, Math.ceil(value)) : 60;

export class RecognitionRateLimitedError extends Error {
  readonly retryAfterSec: number;

  constructor(retryAfterSec = 60, message = "Recognition rate limited") {
    super(message);
    this.name = "RecognitionRateLimitedError";
    this.retryAfterSec = clampRetryAfterSec(retryAfterSec);
  }
}

function parseRetryAfterHeader(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, (dateMs - Date.now()) / 1000);
  }
  return undefined;
}

async function parseRetryAfterSec(response: Response, fallback = 60): Promise<number> {
  const fromHeader = parseRetryAfterHeader(response.headers.get("retry-after"));
  if (fromHeader !== undefined) return fromHeader;
  const body = object(await response.json().catch(() => null));
  if (typeof body.retryAfterSec === "number" && Number.isFinite(body.retryAfterSec)) {
    return body.retryAfterSec;
  }
  return fallback;
}

export interface ShazamCooldownState {
  untilMs: number;
}

const sharedShazamCooldown: ShazamCooldownState = { untilMs: 0 };

export function resetShazamCooldown(): void {
  sharedShazamCooldown.untilMs = 0;
}

type Tool = (clip: Uint8Array, mime: string) => Promise<unknown>;

// Only decode the declared audio container, with no external protocols or playlist inputs.
// SongRec and fpcalc get a short, seekable WAV in a private directory.
function localTool(
  name: "songrec" | "fpcalc",
  executable = Bun.which(name) ?? undefined,
  ffmpeg = Bun.which("ffmpeg") ?? undefined,
): Tool | undefined {
  if (!executable || !ffmpeg) return;
  return async (clip, mime) => {
    const format = formats.get(mime);
    if (!format) throw new Error("Unsupported audio format");
    const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "grace-listen-"));
    try {
      const file = NodePath.join(dir, "clip.wav");
      await run(
        ffmpeg,
        [
          "-v",
          "error",
          "-protocol_whitelist",
          "pipe",
          "-f",
          format,
          "-i",
          "pipe:0",
          "-map",
          "0:a:0",
          "-t",
          "15",
          "-ac",
          "1",
          "-ar",
          "16000",
          "-map_metadata",
          "-1",
          file,
        ],
        clip,
        undefined,
        FFMPEG_TIMEOUT_MS,
      );
      return JSON.parse(
        await run(
          executable,
          [name === "songrec" ? "audio-file-to-recognized-song" : "-json", file],
          undefined,
          { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir },
          TOOL_TIMEOUT_MS,
        ),
      );
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  };
}

export function createSongRecTool(executable?: string, ffmpeg?: string): Tool | undefined {
  return localTool("songrec", executable, ffmpeg);
}

function run(
  command: string,
  args: string[],
  input?: Uint8Array,
  env?: NodeJS.ProcessEnv,
  timeoutMs = TOOL_TIMEOUT_MS,
) {
  return new Promise<string>((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      ...(env ? { env } : {}),
    });
    const stdoutChunks: Array<Buffer> = [];
    let stdoutBytes = 0;
    let stderrTail = "";
    let settled = false;

    const finishError = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finishError(new Error("Recognition tool failed"));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Uint8Array) => {
      const buf = Buffer.from(chunk);
      stdoutBytes += buf.byteLength;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        child.kill("SIGKILL");
        finishError(new Error("Recognition tool failed"));
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr?.on("data", (chunk: Uint8Array) => {
      const text = Buffer.from(chunk).toString("utf8");
      if (text.length >= MAX_STDERR_BYTES) {
        stderrTail = text.slice(-MAX_STDERR_BYTES);
      } else {
        stderrTail = (stderrTail + text).slice(-MAX_STDERR_BYTES);
      }
      if (RATE_LIMIT_STDERR_PATTERN.test(stderrTail)) {
        child.kill("SIGKILL");
        finishError(new RecognitionRateLimitedError(60));
      }
    });

    child.once("error", () => {
      finishError(new Error("Recognition tool failed"));
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (RATE_LIMIT_STDERR_PATTERN.test(stderrTail)) {
        reject(new RecognitionRateLimitedError(60));
        return;
      }
      if (code !== 0 || signal !== null) {
        reject(new Error("Recognition tool failed"));
        return;
      }
      resolve(Buffer.concat(stdoutChunks).toString("utf8"));
    });

    if (input !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE on early child exit; close handler reports the failure.
      });
      child.stdin.end(input);
    }
  });
}

type Request = (url: string, init: RequestInit) => Promise<Response>;
async function post(request: Request, url: string, body: FormData | URLSearchParams) {
  const response = await request(url, {
    method: "POST",
    body,
    redirect: "error",
    signal: AbortSignal.timeout(12000),
  });
  if (response.status === 429) {
    throw new RecognitionRateLimitedError(await parseRetryAfterSec(response));
  }
  if (!response.ok) throw new Error("Recognition lookup failed");
  const data = object(await response.json());
  if (data.status !== "success" && data.status !== "ok")
    throw new Error("Recognition lookup rejected");
  return data;
}

abstract class Recognizer implements SongRecognitionProvider {
  abstract readonly id: string;
  abstract readonly name: string;
  readonly capabilities = ["recognize"] as const;
  readonly supportedEnvironments = ["server", "desktop"] as const;
  abstract health(): { state: string };
  abstract recognize(clip: Uint8Array, mime: string): Promise<RecognizedSong | null>;

  protected song(title: unknown, artist: unknown, extra: Partial<RecognizedSong>): RecognizedSong {
    if (!string(title) || !string(artist)) throw new Error("Incomplete recognition result");
    return { ...extra, title: string(title), artist: string(artist), providerId: this.id };
  }
}

export class ShazamProvider extends Recognizer {
  readonly id = "shazam";
  readonly name = "Shazam";
  private readonly tool: Tool | undefined;
  private readonly now: () => number;
  private readonly cooldown: ShazamCooldownState;

  constructor(
    tool = localTool("songrec"),
    now?: () => number,
    cooldownState?: ShazamCooldownState,
  ) {
    super();
    this.tool = tool;
    this.now = now ?? Date.now;
    this.cooldown = cooldownState ?? (now === undefined ? sharedShazamCooldown : { untilMs: 0 });
  }
  health() {
    return { state: this.tool ? "ready" : "disabled" };
  }
  async recognize(clip: Uint8Array, mime: string) {
    if (!this.tool) return null;
    const currentMs = this.now();
    if (currentMs < this.cooldown.untilMs) {
      throw new RecognitionRateLimitedError(
        Math.max(1, Math.ceil((this.cooldown.untilMs - currentMs) / 1000)),
      );
    }
    let raw: unknown;
    try {
      raw = await this.tool(clip, mime);
    } catch (error) {
      if (error instanceof RecognitionRateLimitedError) {
        this.cooldown.untilMs = Math.max(
          this.cooldown.untilMs,
          this.now() + error.retryAfterSec * 1000,
        );
      }
      throw error;
    }
    const data = object(raw);
    if (!data.track && (!Array.isArray(data.matches) || !data.matches.length)) return null;
    const track = object(data.track);
    const album = string(
      list(track.sections)
        .flatMap((section) => list(section.metadata))
        .find((item) => item.title === "Album")?.text,
    );
    const artworkUrl = string(object(track.images).coverart);
    return this.song(track.title, track.subtitle, {
      ...(album && { album }),
      ...(artworkUrl && { artworkUrl }),
      ...(string(track.isrc) && { isrc: string(track.isrc) }),
      ...(string(track.key) && { externalId: string(track.key) }),
    });
  }
}

export class AcrCloudProvider extends Recognizer {
  readonly id = "acrcloud";
  readonly name = "ACRCloud";
  readonly #host: string;
  readonly #accessKey: string;
  readonly #accessSecret: string;
  private readonly request: Request;
  private readonly now: () => number;

  constructor(
    host = "",
    accessKey = "",
    accessSecret = "",
    request: Request = fetch,
    now: () => number = Date.now,
  ) {
    super();
    this.#host = host
      .trim()
      .replace(/^https?:\/\//iu, "")
      .replace(/\/+$/u, "");
    this.#accessKey = accessKey.trim();
    this.#accessSecret = accessSecret.trim();
    this.request = request;
    this.now = now;
  }

  health() {
    return {
      state: this.#host && this.#accessKey && this.#accessSecret ? "ready" : "disabled",
    };
  }

  async recognize(clip: Uint8Array, mime: string) {
    if (!this.#host || !this.#accessKey || !this.#accessSecret) return null;
    const timestamp = String(Math.floor(this.now() / 1000));
    const stringToSign = ["POST", "/v1/identify", this.#accessKey, "audio", "1", timestamp].join(
      "\n",
    );
    const signature = NodeCrypto.createHmac("sha1", this.#accessSecret)
      .update(stringToSign)
      .digest("base64");
    const form = new FormData();
    form.set("access_key", this.#accessKey);
    form.set("data_type", "audio");
    form.set("signature_version", "1");
    form.set("signature", signature);
    form.set("sample_bytes", String(clip.byteLength));
    form.set("timestamp", timestamp);
    const extension =
      mime === "audio/mp4" || mime === "audio/m4a" || mime === "audio/x-m4a"
        ? "m4a"
        : (formats.get(mime) ?? "bin");
    form.set("sample", new Blob([Uint8Array.from(clip)], { type: mime }), "sample." + extension);
    const response = await this.request(`https://${this.#host}/v1/identify`, {
      method: "POST",
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    if (response.status === 429) {
      throw new RecognitionRateLimitedError(await parseRetryAfterSec(response));
    }
    if (!response.ok) throw new Error("Recognition lookup failed");
    const data = object(await response.json());
    const status = object(data.status);
    if (Number(status.code) !== 0) {
      if (Number(status.code) === 1001) return null;
      throw new Error("Recognition lookup rejected");
    }
    const metadata = object(data.metadata);
    const matches = [...list(metadata.music), ...list(metadata.humming)].sort((a, b) => {
      const scoreA = Number(a.score);
      const scoreB = Number(b.score);
      return (Number.isFinite(scoreB) ? scoreB : 0) - (Number.isFinite(scoreA) ? scoreA : 0);
    });
    for (const match of matches) {
      const title = string(match.title);
      const artist = list(match.artists)
        .map((item) => string(item.name))
        .filter(Boolean)
        .join(", ");
      if (!title || !artist) continue;
      const album = string(object(match.album).name);
      const isrc = string(object(match.external_ids).isrc) || string(match.isrc);
      const rawScore = Number(match.score);
      const confidence = Number.isFinite(rawScore)
        ? rawScore > 1
          ? Math.min(100, rawScore) / 100
          : Math.max(0, rawScore)
        : undefined;
      return this.song(title, artist, {
        ...(album && { album }),
        ...(isrc && { isrc }),
        ...(confidence !== undefined && { confidence }),
        ...(string(match.acrid) && { externalId: string(match.acrid) }),
      });
    }
    return null;
  }
}

export class AuddProvider extends Recognizer {
  readonly id = "audd";
  readonly name = "AudD";
  readonly #token: string;
  private readonly request: Request;
  constructor(token = "", request: Request = fetch) {
    super();
    this.#token = token.trim();
    this.request = request;
  }
  health() {
    return { state: this.#token ? "ready" : "disabled" };
  }
  async recognize(clip: Uint8Array, mime: string) {
    if (!this.#token) return null;
    const form = new FormData();
    form.set("api_token", this.#token);
    form.set(
      "file",
      new Blob([Uint8Array.from(clip)], { type: mime }),
      "clip." + (formats.get(mime) ?? "bin"),
    );
    const data = await post(this.request, "https://api.audd.io/", form);
    if (data.result === null) return null;
    const result = object(data.result);
    return this.song(result.title, result.artist, {
      ...(string(result.album) && { album: string(result.album) }),
      ...(string(result.song_link) && { externalId: string(result.song_link) }),
    });
  }
}

export class AcoustIdProvider extends Recognizer {
  readonly id = "acoustid";
  readonly name = "AcoustID";
  readonly #token: string;
  private readonly request: Request;
  private readonly tool: Tool | undefined;
  constructor(token = "", tool = localTool("fpcalc"), request: Request = fetch) {
    super();
    this.#token = token.trim();
    this.tool = tool;
    this.request = request;
  }
  health() {
    return { state: this.#token && this.tool ? "ready" : "disabled" };
  }
  async recognize(clip: Uint8Array, mime: string) {
    if (!this.#token || !this.tool) return null;
    const { duration, fingerprint } = object(await this.tool(clip, mime));
    if (!string(fingerprint) || typeof duration !== "number" || duration <= 0)
      throw new Error("Invalid fingerprint");
    const data = await post(
      this.request,
      "https://api.acoustid.org/v2/lookup",
      new URLSearchParams({
        client: this.#token,
        meta: "recordings",
        duration: String(Math.round(duration)),
        fingerprint: string(fingerprint),
      }),
    );
    if (!Array.isArray(data.results)) throw new Error("Invalid AcoustID response");
    for (const result of list(data.results).sort((a, b) => Number(b.score) - Number(a.score))) {
      for (const recording of list(result.recordings)) {
        const artist = list(recording.artists)
          .map((item) => string(item.name))
          .filter(Boolean)
          .join(", ");
        if (!artist || !string(recording.title)) continue;
        return this.song(recording.title, artist, {
          ...(typeof result.score === "number" && { confidence: result.score }),
          ...(typeof recording.duration === "number" && {
            durationMs: Math.round(recording.duration * 1000),
          }),
          ...(string(recording.id) && { externalId: string(recording.id) }),
        });
      }
    }
    return null;
  }
}

export interface RemoteRecognitionCredentials {
  readonly acrcloud?: {
    readonly host: string;
    readonly accessKey: string;
    readonly accessSecret: string;
  };
  readonly audd?: { readonly token: string };
  readonly acoustid?: { readonly token: string };
}

export class RemoteRecognitionProvider extends Recognizer {
  readonly id = "remote";
  readonly name = "Acquisition Bridge";
  private readonly baseUrl: string;
  private readonly request: Request;
  private readonly credentials: RemoteRecognitionCredentials | undefined;
  constructor(baseUrl = "", request: Request = fetch, credentials?: RemoteRecognitionCredentials) {
    super();
    this.baseUrl = baseUrl.trim().replace(/\/+$/u, "");
    this.request = request;
    this.credentials = credentials;
  }
  health() {
    return { state: this.baseUrl ? "ready" : "disabled" };
  }
  async recognize(clip: Uint8Array, mime: string) {
    if (!this.baseUrl) return null;
    const payload: Record<string, unknown> = {
      audioBase64: Buffer.from(clip).toString("base64"),
      mimeType: mime,
    };
    if (
      this.credentials &&
      (this.credentials.acrcloud || this.credentials.audd || this.credentials.acoustid)
    ) {
      payload.providers = this.credentials;
    }
    const response = await this.request(`${this.baseUrl}/recognition/identify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
    });
    if (response.status === 429) {
      throw new RecognitionRateLimitedError(await parseRetryAfterSec(response));
    }
    if (!response.ok) throw new Error("Remote recognition lookup failed");
    const data = object(await response.json());
    if (data.song === null || data.song === undefined) return null;
    const song = object(data.song);
    const providerId = string(song.providerId) || this.id;
    const title = string(song.title);
    const artist = string(song.artist);
    if (!title || !artist) throw new Error("Incomplete remote recognition result");
    return {
      title,
      artist,
      providerId,
      ...(string(song.album) && { album: string(song.album) }),
      ...(typeof song.durationMs === "number" && { durationMs: song.durationMs }),
      ...(string(song.artworkUrl) && { artworkUrl: string(song.artworkUrl) }),
      ...(string(song.isrc) && { isrc: string(song.isrc) }),
      ...(typeof song.confidence === "number" && { confidence: song.confidence }),
      ...(string(song.externalId) && { externalId: string(song.externalId) }),
    };
  }
}

const recognizes = (p: MusicProvider): p is SongRecognitionProvider =>
  p.capabilities.includes("recognize") && "recognize" in p && typeof p.recognize === "function";

export class RecognitionService {
  private readonly providers: SongRecognitionProvider[];
  constructor(registry: ProviderRegistry) {
    this.providers = registry.active.filter(recognizes);
  }
  status() {
    return this.providers.map((p) => ({ id: p.id, name: p.name, state: p.health().state }));
  }
  get available() {
    return this.providers.some((p) => p.health().state === "ready");
  }
  async identify(clip: Uint8Array, mime: string) {
    let answered = false;
    let rateLimited: RecognitionRateLimitedError | undefined;
    for (const provider of this.providers) {
      if (provider.health().state !== "ready") continue;
      try {
        const result = await provider.recognize(clip, mime);
        if (result) return result;
        answered = true;
      } catch (error) {
        if (error instanceof RecognitionRateLimitedError && !rateLimited) {
          rateLimited = error;
        }
        // Do not surface provider payloads, tokens or tool output to callers.
      }
    }
    if (!answered) {
      if (rateLimited) throw rateLimited;
      throw new Error("Recognition unavailable");
    }
    return null;
  }
}

// @effect-diagnostics globalFetch:off globalDate:off globalTimers:off -- Portable acquisition uses web APIs without an Effect runtime.
import { base64ToU8 } from "bgutils-js/utils";
import { SabrStream } from "googlevideo/sabr-stream";
import { buildSabrFormat, EnabledTrackTypes, Logger } from "googlevideo/utils";
import { Constants, Innertube, Log, Platform, Player, YTNodes } from "youtubei.js";

import { evaluatePlayer, initializeBotGuard } from "./BotGuard.ts";
import type { MusicProvider } from "./index.ts";
import { PoTokenMinter } from "./PoTokenMinter.ts";

export { initializeBotGuard, PoTokenMinter };

export const timedYoutubeFetch = ((input, init) => {
  const timeout = AbortSignal.timeout(8_000);
  const signal = init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
  return fetch(input, { ...init, signal });
}) as typeof fetch;
const sharedMinter = new PoTokenMinter(() => initializeBotGuard(timedYoutubeFetch));
const profiles = ["ANDROID_VR", "IOS", "TV_EMBEDDED", "YTMUSIC", "WEB"] as const;
type Profile = (typeof profiles)[number];
type Info = Awaited<ReturnType<Innertube["getBasicInfo"]>>;

function mediaUrl(raw: string) {
  const url = new URL(raw);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".googlevideo.com"))
    throw new Error("Invalid media host");
  return url;
}

function audioFormats(info: Info) {
  return (info.streaming_data?.adaptive_formats ?? [])
    .filter(
      (format) =>
        format.has_audio && !format.has_video && !format.drm_families?.length && !format.is_dubbed,
    )
    .sort((a, b) => b.bitrate - a.bitrate);
}

export interface YoutubeSearchResult {
  readonly id: string;
  readonly title: string;
  readonly channel: string;
  readonly durationMs: number;
  readonly thumbnailUrl?: string;
  readonly webpageUrl: string;
}

export interface YoutubeMusicArtistProfile {
  readonly name: string;
  readonly portraitUrl?: string;
  readonly bio?: string;
  readonly monthlyListeners?: string;
  readonly topSongs: ReadonlyArray<{
    readonly title: string;
    readonly album?: string;
    readonly durationMs?: number;
    readonly coverUrl?: string;
  }>;
  readonly discography: ReadonlyArray<{
    readonly title: string;
    readonly year?: number;
    readonly type: "album" | "ep" | "single";
    readonly coverUrl?: string;
  }>;
  readonly similarArtists: ReadonlyArray<{
    readonly name: string;
    readonly avatarUrl?: string;
  }>;
}

export class YoutubeVideoUnavailableError extends Error {
  readonly videoId: string;
  readonly reason: string;

  constructor(videoId: string, reason = "Video unavailable") {
    super(reason);
    this.name = "YoutubeVideoUnavailableError";
    this.videoId = videoId;
    this.reason = reason;
  }
}

const TRANSIENT_UNPLAYABLE_REASON =
  /reload|try again|sign in|confirm.*not a bot|temporarily|rate limit/iu;

function isPermanentPlayabilityStatus(
  status: string | undefined,
  reason: string | undefined,
): boolean {
  if (status !== "UNPLAYABLE") return false;
  if (typeof reason === "string" && TRANSIENT_UNPLAYABLE_REASON.test(reason)) return false;
  return true;
}

interface DirectStream {
  url: string;
  contentLength: number | undefined;
  contentType: string;
  codec: string;
  itag?: string;
  clientName: Profile;
  userAgent: string;
  expiresAt: number;
}

export class YoutubeProvider implements MusicProvider {
  readonly id = "youtube";
  readonly name = "YouTube";
  readonly supportedEnvironments = ["server", "desktop", "mobile", "web"] as const;
  readonly capabilities = ["search", "stream", "download"] as const;
  readonly tokens: PoTokenMinter;
  private readonly request: typeof fetch;
  private session: Promise<Innertube> | undefined;
  private player: Promise<Player> | undefined;
  private readonly direct = new Map<string, Promise<DirectStream | null>>();

  constructor(request = timedYoutubeFetch, tokens = sharedMinter) {
    this.request = request;
    this.tokens = tokens;
  }

  health() {
    return { state: this.tokens.state, poTokenWarm: this.tokens.warm };
  }

  private client(fresh = false) {
    if (fresh) this.session = undefined;
    if (this.session) return this.session;
    Log.setLevel(Log.Level.NONE);
    Logger.getInstance().setLogLevels();
    Platform.shim.eval = (data) => evaluatePlayer(data.output);
    return (this.session = Innertube.create({
      fetch: this.request,
      retrieve_player: false,
      generate_session_locally: true,
      retrieve_innertube_config: false,
      enable_session_cache: false,
    }).catch((error) => {
      this.session = undefined;
      throw error;
    }));
  }

  private async loadPlayer() {
    const client = await this.client();
    client.session.player = await (this.player ??= Player.create(undefined, this.request).catch(
      (error) => {
        this.player = undefined;
        throw error;
      },
    ));
    return client.session.player;
  }

  async search(query: string, limit = 8): Promise<YoutubeSearchResult[]> {
    const search = await (await this.client()).search(query, { type: "video" });
    const results: YoutubeSearchResult[] = [];
    for (const video of search.videos) {
      let id, title, channel, thumbnailUrl, duration;
      if (video.is(YTNodes.Video)) {
        id = video.video_id;
        title = video.title.toString();
        channel = video.author.name;
        thumbnailUrl = video.best_thumbnail?.url;
        duration = video.duration.seconds;
      } else if (video.is(YTNodes.LockupView) && video.content_type === "VIDEO") {
        id = video.content_id;
        title = video.metadata?.title?.toString();
        channel = video.metadata?.metadata?.metadata_rows[0]?.metadata_parts?.[0]?.text?.toString();
        if (video.content_image?.is(YTNodes.ThumbnailView))
          thumbnailUrl = video.content_image.image[0]?.url;
        duration = video.duration.seconds;
      }
      if (!id || !/^[\w-]{11}$/u.test(id) || !title) continue;
      results.push({
        id,
        title,
        channel: channel ?? "YouTube",
        durationMs: duration && Number.isFinite(duration) ? duration * 1000 : 0,
        webpageUrl: `https://www.youtube.com/watch?v=${id}`,
        ...(thumbnailUrl?.startsWith("https://") ? { thumbnailUrl } : {}),
      });
      if (results.length >= limit) break;
    }
    return results;
  }

  async getMusicArtistProfile(name: string): Promise<YoutubeMusicArtistProfile | null> {
    const query = name.trim();
    if (query.length === 0) return null;
    try {
      const client = await this.client();
      const search = await client.music.search(query, { type: "artist" });
      const rawArtists = (search.artists?.contents ?? []) as ReadonlyArray<Record<string, unknown>>;
      const normalizedQuery = query.toLowerCase();
      let channelId: string | undefined;
      let matchedName = query;
      for (const item of rawArtists) {
        const candidateId =
          typeof item.id === "string"
            ? item.id
            : typeof item.browse_id === "string"
              ? item.browse_id
              : undefined;
        const candidateName =
          typeof item.name === "string"
            ? item.name
            : typeof item.title === "string"
              ? item.title
              : undefined;
        if (!candidateId) continue;
        if (!channelId) {
          channelId = candidateId;
          if (candidateName) matchedName = candidateName;
        }
        if (candidateName && candidateName.trim().toLowerCase() === normalizedQuery) {
          channelId = candidateId;
          matchedName = candidateName;
          break;
        }
      }
      if (!channelId) return null;

      const artist = (await client.music.getArtist(channelId)) as unknown as Record<
        string,
        unknown
      >;
      const asRec = (value: unknown): Record<string, unknown> | undefined =>
        typeof value === "object" && value !== null && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : undefined;
      const readText = (value: unknown): string | undefined => {
        if (typeof value === "string") {
          const t = value.trim();
          return t.length > 0 ? t : undefined;
        }
        const rec = asRec(value);
        if (!rec) return undefined;
        if (typeof rec.text === "string" && rec.text.trim().length > 0) return rec.text.trim();
        if (typeof rec.toString === "function" && rec.toString !== Object.prototype.toString) {
          const rendered = String(rec).trim();
          if (rendered.length > 0 && rendered !== "[object Object]") return rendered;
        }
        return undefined;
      };
      const bestThumb = (value: unknown): string | undefined => {
        const list = Array.isArray(value)
          ? value
          : Array.isArray(asRec(value)?.contents)
            ? (asRec(value)?.contents as unknown[])
            : [];
        let bestUrl: string | undefined;
        let bestWidth = -1;
        for (const entry of list) {
          const rec = asRec(entry);
          const url = typeof rec?.url === "string" ? rec.url : undefined;
          const width = typeof rec?.width === "number" ? rec.width : 0;
          if (url && url.startsWith("https://") && width >= bestWidth) {
            bestUrl = url;
            bestWidth = width;
          }
        }
        return bestUrl;
      };

      const header = asRec(artist.header);
      const headerName = readText(header?.title);
      if (headerName) matchedName = headerName;
      const portraitUrl =
        bestThumb(header?.thumbnail) ?? bestThumb(asRec(header?.thumbnail)?.contents);
      const bio = readText(header?.description);
      const monthlyListeners =
        readText(header?.monthly_listener_count) ??
        readText(header?.subscription_button) ??
        readText(header?.subtitle);

      const topSongs: Array<{
        readonly title: string;
        readonly album?: string;
        readonly durationMs?: number;
        readonly coverUrl?: string;
      }> = [];
      const discography: Array<{
        readonly title: string;
        readonly year?: number;
        readonly type: "album" | "ep" | "single";
        readonly coverUrl?: string;
      }> = [];
      const similarArtists: Array<{
        readonly name: string;
        readonly avatarUrl?: string;
      }> = [];

      const sections = Array.isArray(artist.sections) ? artist.sections : [];
      for (const rawSection of sections) {
        const section = asRec(rawSection);
        if (!section) continue;
        const heading = (readText(asRec(section.header)?.title) ?? readText(section.title) ?? "")
          .toLowerCase()
          .trim();
        const contents = Array.isArray(section.contents) ? section.contents : [];
        if (heading.includes("song")) {
          for (const rawItem of contents) {
            const item = asRec(rawItem);
            if (!item) continue;
            const title = readText(item.title);
            if (!title) continue;
            const album = readText(asRec(item.album)?.name) ?? readText(item.album);
            const durSec = asRec(item.duration)?.seconds;
            const durationMs =
              typeof durSec === "number" && Number.isFinite(durSec) && durSec > 0
                ? Math.round(durSec * 1000)
                : undefined;
            const coverUrl = bestThumb(item.thumbnail) ?? bestThumb(item.thumbnails);
            topSongs.push({
              title,
              ...(album ? { album } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(coverUrl ? { coverUrl } : {}),
            });
          }
        } else if (heading.includes("album") || heading.includes("single")) {
          const defaultType: "album" | "ep" | "single" = heading.includes("single")
            ? "single"
            : "album";
          for (const rawItem of contents) {
            const item = asRec(rawItem);
            if (!item) continue;
            const title = readText(item.title);
            if (!title) continue;
            const subtitle = readText(item.subtitle) ?? readText(item.year) ?? "";
            const yearMatch = /\b(19\d{2}|20\d{2})\b/u.exec(subtitle);
            const year = yearMatch ? Number.parseInt(yearMatch[1]!, 10) : undefined;
            const lowerSub = subtitle.toLowerCase();
            const type: "album" | "ep" | "single" = lowerSub.includes("ep")
              ? "ep"
              : lowerSub.includes("single")
                ? "single"
                : lowerSub.includes("album")
                  ? "album"
                  : defaultType;
            const coverUrl = bestThumb(item.thumbnail) ?? bestThumb(item.thumbnails);
            discography.push({
              title,
              ...(year !== undefined ? { year } : {}),
              type,
              ...(coverUrl ? { coverUrl } : {}),
            });
          }
        } else if (heading.includes("fans might also like") || heading.includes("similar")) {
          for (const rawItem of contents) {
            const item = asRec(rawItem);
            if (!item) continue;
            const artistName = readText(item.title) ?? readText(item.name);
            if (!artistName) continue;
            const avatarUrl = bestThumb(item.thumbnail) ?? bestThumb(item.thumbnails);
            similarArtists.push({
              name: artistName,
              ...(avatarUrl ? { avatarUrl } : {}),
            });
          }
        }
      }

      return {
        name: matchedName,
        ...(portraitUrl ? { portraitUrl } : {}),
        ...(bio ? { bio } : {}),
        ...(monthlyListeners && /listener|subscriber/iu.test(monthlyListeners)
          ? { monthlyListeners }
          : {}),
        topSongs,
        discography,
        similarArtists,
      };
    } catch {
      return null;
    }
  }

  prefetch(ids: readonly string[]) {
    this.tokens.prefetch(ids);
    for (const id of ids.slice(0, 3)) void this.stream(id).catch(() => {});
  }

  async stream(id: string, skipped: ReadonlySet<string> = new Set()): Promise<DirectStream | null> {
    const previous = this.direct.get(id);
    if (previous) {
      const cached = await previous;
      if (cached && cached.expiresAt > Date.now() && !skipped.has(cached.clientName)) return cached;
      if (!cached) return null;
    }
    const pending = this.resolve(id, skipped);
    if (this.direct.size >= 128) this.direct.delete(this.direct.keys().next().value!);
    this.direct.set(id, pending);
    let result: DirectStream | null = null;
    try {
      result = await pending;
      return result;
    } finally {
      if (!result && this.direct.get(id) === pending) this.direct.delete(id);
    }
  }

  private async resolve(id: string, skipped: ReadonlySet<string>) {
    let lastError: unknown;
    let failed = false;
    let attemptedCount = 0;
    let unplayableCount = 0;
    let unplayableReason: string | undefined;
    for (const profile of profiles) {
      if (skipped.has(profile)) continue;
      attemptedCount += 1;
      // ANDROID_VR intermittently answers LOGIN_REQUIRED with an empty streaming_data on a
      // cold session. Refresh the session once before falling back to a profile whose URL
      // only serves the leading bytes of the file (IOS stops at 1 MiB).
      const attempts = profile === "ANDROID_VR" ? 2 : 1;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const client = await this.client(attempt > 0);
        try {
          const web = profile === "WEB" || profile === "YTMUSIC";
          const token = web ? await this.tokens.mint(id) : undefined;
          const info = await client.getBasicInfo(id, {
            client: profile,
            ...(token ? { po_token: token } : {}),
          });
          const format = audioFormats(info).find((f) => f.url || f.signature_cipher || f.cipher);
          if (!format) {
            const playability = info.playability_status;
            if (isPermanentPlayabilityStatus(playability?.status, playability?.reason)) {
              unplayableCount += 1;
              if (
                unplayableReason === undefined &&
                typeof playability?.reason === "string" &&
                playability.reason.trim().length > 0
              ) {
                unplayableReason = playability.reason.trim();
              }
              break;
            }
            continue;
          }
          const raw =
            format.url && !new URL(format.url).searchParams.has("n")
              ? format.url
              : await format.decipher(await this.loadPlayer());
          const url = mediaUrl(raw);
          if (token) url.searchParams.set("pot", token);
          const config = Constants.CLIENTS[profile];
          return {
            url: url.href,
            contentType: format.mime_type.split(";")[0]!,
            contentLength: format.content_length,
            codec: format.mime_type.includes("opus") ? "opus" : "aac",
            itag: String(format.itag),
            clientName: profile,
            userAgent:
              "USER_AGENT" in config ? config.USER_AGENT : client.session.context.client.userAgent,
            expiresAt: Math.min(info.streaming_data!.expires.getTime(), Date.now() + 45 * 60_000),
          };
        } catch (error) {
          // A rejected client or unusable player response only rules out this profile.
          failed = true;
          lastError = error;
          break;
        }
      }
    }
    if (
      skipped.size === 0 &&
      (unplayableCount >= 2 ||
        (unplayableCount > 0 && unplayableCount === attemptedCount && !failed))
    ) {
      throw new YoutubeVideoUnavailableError(id, unplayableReason ?? "Video unavailable");
    }
    if (failed) {
      throw lastError instanceof Error
        ? lastError
        : new Error("YouTube resolve failed", { cause: lastError });
    }
    return null;
  }

  // SABR has no HTTP byte ranges. Assemble bounded audio for Grace's seekable cache.
  async download(id: string, maxBytes: number): Promise<Uint8Array> {
    const client = await this.client();
    let exceededLimit = false;
    let lastError: unknown;
    let failed = false;
    let unplayableCount = 0;
    let unplayableReason: string | undefined;
    for (const profile of ["WEB", "YTMUSIC"] as const) {
      let limitExceeded = false;
      try {
        const token = await this.tokens.mint(id);
        const info = await client.getBasicInfo(id, { client: profile, po_token: token });
        const raw = info.streaming_data?.server_abr_streaming_url;
        const config =
          info.player_config?.media_common_config.media_ustreamer_request_config
            ?.video_playback_ustreamer_config;
        if (!raw || !config) {
          const playability = info.playability_status;
          if (isPermanentPlayabilityStatus(playability?.status, playability?.reason)) {
            unplayableCount += 1;
            if (
              unplayableReason === undefined &&
              typeof playability?.reason === "string" &&
              playability.reason.trim().length > 0
            ) {
              unplayableReason = playability.reason.trim();
            }
          }
          continue;
        }
        const url = mediaUrl(raw);
        const formats = audioFormats(info).map(buildSabrFormat);
        const audio = formats[0];
        if (!audio) continue;
        if ((audio.contentLength ?? 0) > maxBytes) {
          exceededLimit = true;
          continue;
        }
        let poTokenRenewals = 0;
        const sabr = new SabrStream({
          videoId: id,
          serverAbrStreamingUrl: url.searchParams.has("n")
            ? await (await this.loadPlayer()).decipher(raw)
            : raw,
          videoPlaybackUstreamerConfig: config,
          formats,
          poToken: token,
          clientInfo: {
            clientName: profile === "WEB" ? 1 : 67,
            clientVersion: Constants.CLIENTS[profile].VERSION,
          },
          callbacks: {
            onMintPoToken: async () => {
              if (poTokenRenewals >= 1) {
                void sabr.abort();
                throw new Error("PO token renewal limit reached");
              }
              poTokenRenewals += 1;
              return base64ToU8(await this.tokens.mint(id, true));
            },
          },
          fetchFunction: ((input, init) => {
            const target = mediaUrl(input instanceof Request ? input.url : String(input));
            return this.request(target, { ...init, redirect: "error" });
          }) as typeof fetch,
        });
        const { audioStream } = sabr.start({
          enabledTrackTypes: EnabledTrackTypes.AUDIO_ONLY,
          audioFormat: audio,
          isPostLiveDvr: false,
          maxRetries: 1,
        });
        const reader = audioStream.getReader();
        let firstByteReceived = false;
        const firstByteDeadline = setTimeout(() => {
          if (!firstByteReceived) void sabr.abort();
        }, 4_000);
        const deadline = setTimeout(() => void sabr.abort(), 15_000);
        try {
          const chunks: Uint8Array[] = [];
          let size = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!firstByteReceived && value.byteLength > 0) {
              firstByteReceived = true;
              clearTimeout(firstByteDeadline);
            }
            size += value.byteLength;
            if (size > maxBytes) {
              limitExceeded = true;
              throw new Error("Audio exceeds limit");
            }
            chunks.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
          }
          if (!size) continue;
          const data = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) {
            data.set(chunk, offset);
            offset += chunk.length;
          }
          return data;
        } finally {
          clearTimeout(firstByteDeadline);
          clearTimeout(deadline);
          await reader.cancel().catch(() => {});
        }
      } catch (error) {
        if (limitExceeded) {
          exceededLimit = true;
        } else {
          // A second web profile may have usable streaming data.
          failed = true;
          lastError = error;
        }
      }
    }
    if (exceededLimit) throw new Error("Audio exceeds limit");
    if (unplayableCount >= 2 || (unplayableCount > 0 && !failed)) {
      throw new YoutubeVideoUnavailableError(id, unplayableReason ?? "Video unavailable");
    }
    if (failed) throw new Error("Audio unavailable", { cause: lastError });
    throw new Error("Audio unavailable");
  }
}

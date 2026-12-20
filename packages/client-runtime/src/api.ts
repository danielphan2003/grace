// @effect-diagnostics globalFetch:off -- shared Grace HTTP API client delegating transport to GraceHttpHost.
import type {
  CreateMusicMemoryInput,
  LibraryStats,
  ListeningHistoryResponse,
  LyricsDocument,
  MemoryId,
  MusicMemory,
  PlaybackQueueState,
  ScanSummary,
  SimilarTracksSource,
  SyncDeltaResponse,
  SyncEventsResponse,
  Track,
  TrackId,
  UpdatePlaybackQueueInput,
  UpdatePlaybackStateInput,
} from "@grace/contracts";
import type { GraceHttpHost, GraceHttpRequestInit, GraceHttpResponse } from "./host.ts";
import {
  isNonEmptyString,
  isRecord,
  type OnDemandCatalogSong,
  type OnDemandUpgradeStatus,
  type OnDemandYoutubeCandidate,
  parseFavoritesResponse,
  parseLibraryStats,
  parseListeningHistoryResponse,
  parsePlaybackQueueState,
  parseSyncDeltaResponse,
  parseSyncEventsResponse,
  parseTrack,
} from "./parsers.ts";

export interface OnDemandMatchResponse {
  readonly best: OnDemandYoutubeCandidate | null;
  readonly candidates: ReadonlyArray<OnDemandYoutubeCandidate>;
}

export interface OnDemandUpgradeJobResponse {
  readonly status: OnDemandUpgradeStatus;
  readonly codec?: string;
  readonly filename?: string;
  readonly track?: Track;
  readonly error?: string;
}

export interface SaveOnDemandPayload {
  readonly trackId: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly youtubeVideoId: string;
  readonly artworkUrl?: string;
  readonly favorite?: boolean;
}

export interface StartOnDemandUpgradePayload {
  readonly trackId: string;
  readonly artist: string;
  readonly title: string;
  readonly album: string;
  readonly durationMs: number;
}

export interface SimilarTracksResponse {
  readonly source: SimilarTracksSource;
  readonly tracks: ReadonlyArray<Track>;
}

const extractErrorMessage = (body: string, fallback: string): string => {
  const trimmed = body.trim();
  if (!trimmed) return fallback;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isRecord(parsed)) {
      const msg = isNonEmptyString(parsed.error)
        ? parsed.error
        : isNonEmptyString(parsed.message)
          ? parsed.message
          : null;
      if (msg) {
        return msg.charAt(0).toUpperCase() + msg.slice(1);
      }
    }
  } catch {
    // Non-JSON response body.
  }
  return trimmed;
};

const trimTrailingSlashes = (url: string): string => {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
};

const buildQuery = (
  params: ReadonlyArray<readonly [string, string | number | undefined]>,
): string => {
  const parts: Array<string> = [];
  for (const [key, value] of params) {
    if (value === undefined || value === "") continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
};

const parseYoutubeCandidate = (raw: unknown): OnDemandYoutubeCandidate | null => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.title) ||
    typeof raw.channel !== "string"
  ) {
    return null;
  }
  const durationMs =
    typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)
      ? Math.max(0, Math.round(raw.durationMs))
      : 0;
  return {
    id: raw.id,
    title: raw.title,
    channel: raw.channel,
    durationMs,
    ...(isNonEmptyString(raw.thumbnailUrl) ? { thumbnailUrl: raw.thumbnailUrl } : {}),
  };
};

const parseCatalogSong = (raw: unknown): OnDemandCatalogSong | null => {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.title) ||
    !isNonEmptyString(raw.artist)
  ) {
    return null;
  }
  const durationMs =
    typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)
      ? Math.max(0, Math.round(raw.durationMs))
      : 0;
  return {
    id: raw.id,
    title: raw.title,
    artist: raw.artist,
    album: typeof raw.album === "string" ? raw.album : "",
    durationMs,
    ...(isNonEmptyString(raw.artworkUrl) ? { artworkUrl: raw.artworkUrl } : {}),
    ...(isNonEmptyString(raw.artworkThumbUrl) ? { artworkThumbUrl: raw.artworkThumbUrl } : {}),
  };
};

const parseUpgradeStatus = (value: unknown): OnDemandUpgradeStatus => {
  switch (value) {
    case "searching":
    case "downloading":
    case "importing":
    case "ready":
    case "no_match":
    case "failed":
      return value;
    default:
      return "failed";
  }
};

export class GraceApiClient {
  private readonly host: GraceHttpHost;

  constructor(host: GraceHttpHost) {
    this.host = host;
  }

  private resolveUrl(path: string): string {
    const conn = this.host.getConnection();
    const base = conn?.serverUrl ? trimTrailingSlashes(conn.serverUrl) : "";
    return `${base}${path}`;
  }

  getAuthHeader(): string | null {
    const token = this.host.getConnection()?.token;
    return token && token.length > 0 ? `Bearer ${token}` : null;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = { ...extra };
    const auth = this.getAuthHeader();
    if (auth) out.Authorization = auth;
    return out;
  }

  private async request(path: string, init?: GraceHttpRequestInit): Promise<GraceHttpResponse> {
    return this.host.fetch(this.resolveUrl(path), {
      ...init,
      headers: this.headers(init?.headers),
    });
  }

  private async requestJson(path: string, init?: GraceHttpRequestInit): Promise<unknown> {
    const res = await this.request(path, init);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(extractErrorMessage(text, `HTTP ${res.status}`));
    }
    return res.json();
  }

  coverUrl(coverId: string | undefined, width = 512): string | null {
    if (!coverId) return null;
    return this.resolveUrl(`/api/covers/${encodeURIComponent(coverId)}?w=${width}`);
  }

  streamUrl(trackId: string, format?: "opus"): string {
    const query = format === "opus" ? "?format=opus&bitrate=160" : "";
    return this.resolveUrl(`/api/tracks/${encodeURIComponent(trackId)}/stream${query}`);
  }

  onDemandStreamUrl(videoId: string): string {
    return this.resolveUrl(`/api/discovery/youtube/${encodeURIComponent(videoId)}/stream`);
  }

  onDemandCoverUrl(url: string | undefined): string | null {
    if (!url) return null;
    if (url.startsWith("/api/")) return this.resolveUrl(url);
    return this.resolveUrl(`/api/discovery/cover?url=${encodeURIComponent(url)}`);
  }

  wsUrl(ticket: string): string {
    const conn = this.host.getConnection();
    const base = conn?.serverUrl ? trimTrailingSlashes(conn.serverUrl) : "";
    const wsBase = base.startsWith("https://")
      ? `wss://${base.slice(8)}`
      : base.startsWith("http://")
        ? `ws://${base.slice(7)}`
        : base;
    return `${wsBase}/api/ws?ticket=${encodeURIComponent(ticket)}`;
  }

  async exchangePairingCode(
    serverUrl: string,
    pairingCode: string,
    deviceName: string,
    pkce?: { readonly codeVerifier?: string; readonly state?: string },
  ): Promise<{ readonly token: string; readonly userId?: string }> {
    const clean = trimTrailingSlashes(serverUrl);
    const res = await this.host.fetch(`${clean}/api/auth/mobile-exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: pairingCode,
        label: deviceName,
        ...(pkce?.codeVerifier ? { codeVerifier: pkce.codeVerifier } : {}),
        ...(pkce?.state ? { state: pkce.state } : {}),
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(extractErrorMessage(text, `Pairing failed (${res.status})`));
    }
    const raw = (await res.json()) as unknown;
    if (!isRecord(raw) || !isNonEmptyString(raw.token)) {
      throw new Error("Server returned an invalid pairing token");
    }
    const userId = isNonEmptyString(raw.userId)
      ? raw.userId
      : isRecord(raw.user) && isNonEmptyString(raw.user.id)
        ? raw.user.id
        : undefined;
    return {
      token: raw.token,
      ...(userId !== undefined ? { userId } : {}),
    };
  }

  async logout(): Promise<void> {
    await this.request("/api/auth/logout", { method: "POST" }).catch(() => {});
  }

  async requestWsTicket(): Promise<string> {
    const raw = await this.requestJson("/api/auth/ws-ticket", { method: "POST" });
    if (!isRecord(raw) || !isNonEmptyString(raw.ticket)) {
      throw new Error("Invalid WebSocket ticket response");
    }
    return raw.ticket;
  }

  async getStats(): Promise<LibraryStats> {
    return parseLibraryStats(await this.requestJson("/api/stats"));
  }

  async syncDelta(cursor: number, limit = 200): Promise<SyncDeltaResponse> {
    return parseSyncDeltaResponse(
      await this.requestJson(`/api/sync?cursor=${cursor}&limit=${limit}`),
    );
  }

  async syncEvents(cursor: number, limit = 200): Promise<SyncEventsResponse> {
    return parseSyncEventsResponse(
      await this.requestJson(`/api/sync/events?cursor=${cursor}&limit=${limit}`),
    );
  }

  async getQueue(): Promise<PlaybackQueueState> {
    return parsePlaybackQueueState(await this.requestJson("/api/queue"));
  }

  async putQueue(input: UpdatePlaybackQueueInput): Promise<PlaybackQueueState> {
    return parsePlaybackQueueState(
      await this.requestJson("/api/queue", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      }),
    );
  }

  async patchQueueState(input: UpdatePlaybackStateInput): Promise<PlaybackQueueState> {
    return parsePlaybackQueueState(
      await this.requestJson("/api/queue/state", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      }),
    );
  }

  async getFavorites(): Promise<ReadonlyArray<TrackId>> {
    return parseFavoritesResponse(await this.requestJson("/api/favorites"));
  }

  async setFavorite(trackId: TrackId, favorite: boolean): Promise<void> {
    const res = await this.request(`/api/tracks/${encodeURIComponent(trackId)}/favorite`, {
      method: favorite ? "PUT" : "DELETE",
    });
    if (!res.ok) throw new Error(`Favorite update failed (${res.status})`);
  }

  async getHistory(limit = 24): Promise<ListeningHistoryResponse> {
    return parseListeningHistoryResponse(await this.requestJson(`/api/history?limit=${limit}`));
  }

  async recordPlay(trackId: TrackId, positionMs: number): Promise<void> {
    await this.request("/api/history/play", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trackId, positionMs: Math.max(0, Math.round(positionMs)) }),
    }).catch(() => {});
  }

  async getLyrics(trackId: TrackId): Promise<LyricsDocument | null> {
    const res = await this.request(`/api/tracks/${encodeURIComponent(trackId)}/lyrics`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Lyrics fetch failed (${res.status})`);
    return (await res.json()) as LyricsDocument;
  }

  async getOnDemandLyrics(params: {
    readonly trackId: string;
    readonly artist: string;
    readonly title: string;
    readonly album: string;
    readonly durationMs: number;
  }): Promise<LyricsDocument | null> {
    const query = buildQuery([
      ["trackId", params.trackId],
      ["artist", params.artist],
      ["title", params.title],
      ["album", params.album],
      ["durationMs", params.durationMs],
    ]);
    const res = await this.request(`/api/discovery/lyrics${query}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`On Demand lyrics fetch failed (${res.status})`);
    return (await res.json()) as LyricsDocument;
  }

  async searchOnDemand(query: string): Promise<ReadonlyArray<OnDemandCatalogSong>> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const raw = await this.requestJson(
      `/api/discovery/catalog/search?q=${encodeURIComponent(trimmed)}`,
    );
    if (!isRecord(raw)) return [];
    const list = Array.isArray(raw.results)
      ? raw.results
      : Array.isArray(raw.songs)
        ? raw.songs
        : [];
    const songs: Array<OnDemandCatalogSong> = [];
    for (const item of list) {
      const parsed = parseCatalogSong(item);
      if (parsed) songs.push(parsed);
    }
    return songs;
  }

  async matchOnDemandYoutube(
    artist: string,
    title: string,
    durationMs: number,
  ): Promise<OnDemandMatchResponse> {
    const query = buildQuery([
      ["artist", artist],
      ["title", title],
      ["durationMs", durationMs],
    ]);
    const raw = await this.requestJson(`/api/discovery/youtube/match${query}`);
    if (!isRecord(raw)) return { best: null, candidates: [] };
    const candidates: Array<OnDemandYoutubeCandidate> = [];
    if (Array.isArray(raw.candidates)) {
      for (const item of raw.candidates) {
        const parsed = parseYoutubeCandidate(item);
        if (parsed) candidates.push(parsed);
      }
    }
    const best = parseYoutubeCandidate(raw.best) ?? candidates[0] ?? null;
    return { best, candidates };
  }

  async saveOnDemandTrack(payload: SaveOnDemandPayload): Promise<void> {
    await this.requestJson("/api/discovery/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  async startOnDemandUpgrade(
    payload: StartOnDemandUpgradePayload,
  ): Promise<OnDemandUpgradeJobResponse> {
    const raw = await this.requestJson("/api/discovery/upgrade", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return this.parseUpgradeJob(raw);
  }

  async getOnDemandUpgradeStatus(trackId: string): Promise<OnDemandUpgradeJobResponse> {
    const raw = await this.requestJson(`/api/discovery/upgrade/${encodeURIComponent(trackId)}`);
    return this.parseUpgradeJob(raw);
  }

  private parseUpgradeJob(raw: unknown): OnDemandUpgradeJobResponse {
    if (!isRecord(raw)) return { status: "failed", error: "Invalid upgrade response" };
    let track: Track | undefined;
    const rawTrack = raw.upgradedTrack ?? raw.track;
    if (rawTrack !== undefined) {
      try {
        track = parseTrack(rawTrack);
      } catch {
        track = undefined;
      }
    }
    const codec = isNonEmptyString(raw.selectedCodec)
      ? raw.selectedCodec
      : isNonEmptyString(raw.codec)
        ? raw.codec
        : undefined;
    const filename = isNonEmptyString(raw.selectedFilename)
      ? raw.selectedFilename
      : isNonEmptyString(raw.filename)
        ? raw.filename
        : undefined;
    return {
      status: parseUpgradeStatus(raw.status),
      ...(codec !== undefined ? { codec } : {}),
      ...(filename !== undefined ? { filename } : {}),
      ...(track ? { track } : {}),
      ...(isNonEmptyString(raw.error) ? { error: raw.error } : {}),
    };
  }

  async getMemories(): Promise<ReadonlyArray<MusicMemory>> {
    const raw = await this.requestJson("/api/memories");
    if (!isRecord(raw) || !Array.isArray(raw.memories)) return [];
    return raw.memories as ReadonlyArray<MusicMemory>;
  }

  async createMemory(input: CreateMusicMemoryInput): Promise<MusicMemory> {
    const raw = await this.requestJson("/api/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return raw as MusicMemory;
  }

  async deleteMemory(id: MemoryId): Promise<void> {
    const res = await this.request(`/api/memories/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!res.ok) throw new Error(`Memory delete failed (${res.status})`);
  }

  async getSimilarTracks(trackId: TrackId, limit = 25): Promise<SimilarTracksResponse> {
    const raw = await this.requestJson(
      `/api/tracks/${encodeURIComponent(trackId)}/similar?limit=${limit}`,
    );
    if (!isRecord(raw) || !Array.isArray(raw.tracks)) {
      return { source: "fallback", tracks: [] };
    }
    const tracks: Array<Track> = [];
    for (const item of raw.tracks) {
      try {
        tracks.push(parseTrack(item));
      } catch {
        // Ignore malformed similar entries.
      }
    }
    const source: SimilarTracksSource = raw.source === "audiomuse" ? "audiomuse" : "fallback";
    return { source, tracks };
  }

  async triggerScan(): Promise<ScanSummary> {
    return (await this.requestJson("/api/scan", { method: "POST" })) as ScanSummary;
  }
}

// @effect-diagnostics globalFetch:off -- shared Grace HTTP API client delegating transport to GraceHttpHost.
import type {
  ApplyTrackLyricsRequest,
  ApplyTrackLyricsResponse,
  ApplyTrackMetadataRequest,
  ApplyTrackMetadataResponse,
  YoutubeMusicCommit,
  YoutubeMusicInput,
  YoutubeMusicReport,
  CreateMusicMemoryInput,
  ShazamImportInput,
  ShazamImportReport,
  IdentifySongInput,
  IdentifySongResponse,
  FederatedGlobalModelResponse,
  FederatedModelUpdateInput,
  HistoryMlPriorsResponse,
  ProviderEnvironmentUpdate,
  ProviderSettingsResponse,
  LibraryStats,
  ListeningHistoryResponse,
  ListeningStatsRange,
  ListeningStatsResponse,
  LyricsDocument,
  MemoryId,
  MusicMemory,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  ScanSummary,
  SimilarTracksSource,
  SyncDeltaResponse,
  SyncEventsResponse,
  Track,
  TrackId,
  TrackLyricsCandidatesRequest,
  TrackLyricsCandidatesResponse,
  TrackMetadataCandidatesRequest,
  TrackMetadataCandidatesResponse,
  UpdatePlaybackQueueInput,
  UpdatePlaybackStateInput,
} from "@grace/contracts";
import type { EnvironmentCapabilities } from "./environments.ts";
import type {
  GraceAbortSignal,
  GraceHttpHost,
  GraceHttpRequestInit,
  GraceHttpResponse,
} from "./host.ts";
import {
  type FavoritesResponse,
  isNonEmptyString,
  isRecord,
  type OnDemandCatalogSong,
  type OnDemandUpgradeStatus,
  type OnDemandYoutubeCandidate,
  parseApplyTrackLyricsResponse,
  parseApplyTrackMetadataResponse,
  parseEnvironmentCapabilities,
  parseFavoritesResponse,
  parseFavoritesWithTimestamps,
  parseLibraryStats,
  parseListeningHistoryResponse,
  parsePlaybackQueueState,
  parsePlaybackQueueStatePatch,
  parseProviderSettingsResponse,
  parseSyncDeltaResponse,
  parseSyncEventsResponse,
  parseTrack,
  parseTrackLyricsCandidatesResponse,
  parseTrackMetadataCandidatesResponse,
} from "./parsers.ts";

export interface OnDemandMatchResponse {
  readonly best: OnDemandYoutubeCandidate | null;
  readonly candidates: ReadonlyArray<OnDemandYoutubeCandidate>;
}

export interface OnDemandUpgradeJobResponse {
  readonly status: OnDemandUpgradeStatus;
  readonly codec?: string;
  readonly filename?: string;
  readonly transferStatus?: string;
  readonly bytesTransferred?: number;
  readonly totalBytes?: number;
  readonly progress?: number;
  readonly candidateIndex?: number;
  readonly candidateCount?: number;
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
  readonly artworkUrl?: string;
  readonly searchQuery?: string;
}

export interface SimilarTracksResponse {
  readonly source: SimilarTracksSource;
  readonly tracks: ReadonlyArray<Track>;
}

const looksLikeHtml = (body: string): boolean => {
  const trimmed = body.trimStart().toLowerCase();
  return (
    trimmed.startsWith("<!doctype") ||
    trimmed.startsWith("<html") ||
    trimmed.startsWith("<head") ||
    trimmed.startsWith("<body") ||
    trimmed.startsWith("<")
  );
};

const extractErrorMessage = (body: string, fallback: string): string => {
  const trimmed = body.trim();
  if (!trimmed) return fallback;
  if (looksLikeHtml(trimmed)) {
    return `Server returned a sign-in page instead of JSON (${fallback}). Check that the server URL is https://grace.c-137.me and sign in again.`;
  }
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

const parseJsonBody = async (res: GraceHttpResponse, contextLabel: string): Promise<unknown> => {
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(extractErrorMessage(text, `${contextLabel} (${res.status})`));
  }
  if (!text.trim()) {
    throw new Error(`${contextLabel}: empty response from server.`);
  }
  if (looksLikeHtml(text)) {
    throw new Error(
      "Server returned an HTML sign-in page instead of Grace API data. Check that the server URL is https://grace.c-137.me and sign in again.",
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${contextLabel}: server returned invalid JSON.`);
  }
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
  const youtubeVideoId = isNonEmptyString(raw.youtubeVideoId)
    ? raw.youtubeVideoId
    : raw.id.startsWith("yt_")
      ? raw.id.slice(3)
      : undefined;
  return {
    id: raw.id,
    title: raw.title,
    artist: raw.artist,
    album: typeof raw.album === "string" ? raw.album : "",
    durationMs,
    ...(isNonEmptyString(raw.artworkUrl) ? { artworkUrl: raw.artworkUrl } : {}),
    ...(isNonEmptyString(raw.artworkThumbUrl) ? { artworkThumbUrl: raw.artworkThumbUrl } : {}),
    ...(youtubeVideoId ? { youtubeVideoId } : {}),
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
    const mergedHeaders = this.headers(init?.headers);
    const hasHeaders = Object.keys(mergedHeaders).length > 0;
    const nextInit: GraceHttpRequestInit | undefined =
      init !== undefined || hasHeaders
        ? {
            ...init,
            ...(hasHeaders ? { headers: mergedHeaders } : {}),
          }
        : undefined;
    return this.host.fetch(this.resolveUrl(path), nextInit);
  }

  private async requestJson(path: string, init?: GraceHttpRequestInit): Promise<unknown> {
    const res = await this.request(path, init);
    return parseJsonBody(res, `HTTP ${res.status}`);
  }

  coverUrl(coverId: string | undefined, width = 512): string | null {
    if (!coverId) return null;
    return this.resolveUrl(`/api/covers/${encodeURIComponent(coverId)}?w=${width}`);
  }

  streamUrl(trackId: string, format?: "opus", bitrateKbps = 128): string {
    const query = format === "opus" ? `?format=opus&bitrate=${bitrateKbps}` : "";
    return this.resolveUrl(`/api/tracks/${encodeURIComponent(trackId)}/stream${query}`);
  }

  async prewarmTrack(trackId: TrackId, format?: "opus", bitrateKbps = 128): Promise<void> {
    const query = format === "opus" ? `?format=opus&bitrate=${bitrateKbps}` : "";
    await this.request(`/api/tracks/${encodeURIComponent(trackId)}/prewarm${query}`, {
      method: "POST",
    }).catch(() => {});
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
    const raw = await parseJsonBody(res, "Pairing failed");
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

  async createPairingCode(): Promise<{
    readonly code: string;
    readonly expiresAtMs: number;
    readonly pairUri: string;
  }> {
    const raw = await this.requestJson("/api/auth/pair", { method: "POST" });
    if (
      !isRecord(raw) ||
      !isNonEmptyString(raw.code) ||
      typeof raw.expiresAtMs !== "number" ||
      !isNonEmptyString(raw.pairUri)
    ) {
      throw new Error("Server returned an invalid pairing code");
    }
    return {
      code: raw.code,
      expiresAtMs: raw.expiresAtMs,
      pairUri: raw.pairUri,
    };
  }

  async startDeviceCode(
    serverUrl: string,
    deviceName: string,
  ): Promise<{
    readonly code: string;
    readonly secret: string;
    readonly expiresAtMs: number;
  }> {
    const clean = trimTrailingSlashes(serverUrl);
    const res = await this.host.fetch(`${clean}/api/auth/device-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: deviceName }),
    });
    const raw = await parseJsonBody(res, "Could not request pairing code");
    if (
      !isRecord(raw) ||
      !isNonEmptyString(raw.code) ||
      !isNonEmptyString(raw.secret) ||
      typeof raw.expiresAtMs !== "number"
    ) {
      throw new Error("Server returned an invalid device code response");
    }
    return {
      code: raw.code,
      secret: raw.secret,
      expiresAtMs: raw.expiresAtMs,
    };
  }

  async pollDeviceCode(
    serverUrl: string,
    secret: string,
  ): Promise<
    | { readonly status: "pending"; readonly expiresAtMs?: number }
    | { readonly status: "expired" }
    | { readonly status: "approved"; readonly token: string; readonly userId?: string }
  > {
    const clean = trimTrailingSlashes(serverUrl);
    const res = await this.host.fetch(`${clean}/api/auth/device-code/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret }),
    });
    if (res.status === 410 || res.status === 404) {
      return { status: "expired" };
    }
    const raw = await parseJsonBody(res, "Pairing poll failed");
    if (!isRecord(raw)) return { status: "expired" };
    if (raw.status === "approved" && isNonEmptyString(raw.token)) {
      const userId = isRecord(raw.user) && isNonEmptyString(raw.user.id) ? raw.user.id : undefined;
      return {
        status: "approved",
        token: raw.token,
        ...(userId !== undefined ? { userId } : {}),
      };
    }
    if (raw.status === "expired") {
      return { status: "expired" };
    }
    return {
      status: "pending",
      ...(typeof raw.expiresAtMs === "number" ? { expiresAtMs: raw.expiresAtMs } : {}),
    };
  }

  async approveDeviceCode(code: string): Promise<{ readonly label: string }> {
    const raw = await this.requestJson("/api/auth/device-code/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: code.trim() }),
    });
    return {
      label: isRecord(raw) && isNonEmptyString(raw.label) ? raw.label : "Device",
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

  async getCapabilities(signal?: GraceAbortSignal): Promise<EnvironmentCapabilities> {
    return parseEnvironmentCapabilities(
      await this.requestJson("/api/capabilities", signal ? { signal } : undefined),
    );
  }

  async getStats(): Promise<LibraryStats> {
    return parseLibraryStats(await this.requestJson("/api/stats"));
  }

  async getProviderSettings(signal?: GraceAbortSignal): Promise<ProviderSettingsResponse> {
    return parseProviderSettingsResponse(
      await this.requestJson("/api/providers", signal ? { signal } : undefined),
    );
  }

  async updateProviderEnvironment(
    providerId: string,
    update: ProviderEnvironmentUpdate,
    signal?: GraceAbortSignal,
  ): Promise<ProviderSettingsResponse> {
    const raw = await this.requestJson(
      `/api/providers/${encodeURIComponent(providerId)}/environment`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(update),
        ...(signal ? { signal } : {}),
      },
    );
    return parseProviderSettingsResponse(raw);
  }

  async syncDelta(
    cursor: number,
    limit = 200,
    signal?: GraceAbortSignal,
  ): Promise<SyncDeltaResponse> {
    return parseSyncDeltaResponse(
      await this.requestJson(
        `/api/sync?cursor=${cursor}&limit=${limit}`,
        signal ? { signal } : undefined,
      ),
    );
  }

  async syncEvents(
    cursor: number,
    limit = 200,
    signal?: GraceAbortSignal,
  ): Promise<SyncEventsResponse> {
    return parseSyncEventsResponse(
      await this.requestJson(
        `/api/sync/events?cursor=${cursor}&limit=${limit}`,
        signal ? { signal } : undefined,
      ),
    );
  }

  async getQueue(signal?: GraceAbortSignal): Promise<PlaybackQueueState> {
    return parsePlaybackQueueState(
      await this.requestJson("/api/queue", signal ? { signal } : undefined),
    );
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

  async patchQueueState(input: UpdatePlaybackStateInput): Promise<PlaybackQueueStatePatch> {
    return parsePlaybackQueueStatePatch(
      await this.requestJson("/api/queue/state", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      }),
    );
  }

  private async youtubeMusicImport(
    action: "preview" | "commit",
    input: YoutubeMusicInput | YoutubeMusicCommit,
  ): Promise<YoutubeMusicReport> {
    const raw = await this.requestJson("/api/library/import/ytmusic/" + action, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    const counts = (v: unknown) =>
      isRecord(v) && Number.isInteger(v.matched) && Number.isInteger(v.unmatched);
    const validPlayHistory =
      raw !== null &&
      isRecord(raw) &&
      (raw.playHistory === undefined ||
        (counts(raw.playHistory) &&
          Number.isInteger((raw.playHistory as Record<string, unknown>).inserted)));
    if (
      !isRecord(raw) ||
      !counts(raw.likedTracks) ||
      !validPlayHistory ||
      !Array.isArray(raw.playlists) ||
      !raw.playlists.every(
        (p) =>
          counts(p) &&
          isNonEmptyString(p.id) &&
          isNonEmptyString(p.name) &&
          typeof p.collision === "boolean",
      ) ||
      !Array.isArray(raw.unmatchedTracks) ||
      !raw.unmatchedTracks.every(
        (track) =>
          isRecord(track) &&
          isNonEmptyString(track.title) &&
          Array.isArray(track.artists) &&
          track.artists.every(isNonEmptyString),
      )
    ) {
      throw new Error("Invalid YouTube Music import report");
    }
    return raw as unknown as YoutubeMusicReport;
  }

  previewYoutubeMusicImport(payload: YoutubeMusicInput): Promise<YoutubeMusicReport> {
    return this.youtubeMusicImport("preview", payload);
  }

  commitYoutubeMusicImport(input: YoutubeMusicCommit): Promise<YoutubeMusicReport> {
    return this.youtubeMusicImport("commit", input);
  }

  async getFavorites(): Promise<ReadonlyArray<TrackId>> {
    return parseFavoritesResponse(await this.requestJson("/api/favorites"));
  }

  async getFavoritesWithTimestamps(signal?: GraceAbortSignal): Promise<FavoritesResponse> {
    return parseFavoritesWithTimestamps(
      await this.requestJson("/api/favorites", signal ? { signal } : undefined),
    );
  }

  async setFavorite(trackId: TrackId, favorite: boolean): Promise<void> {
    const res = await this.request(`/api/tracks/${encodeURIComponent(trackId)}/favorite`, {
      method: favorite ? "PUT" : "DELETE",
    });
    if (!res.ok) throw new Error(`Favorite update failed (${res.status})`);
  }

  async getHistory(limit = 24, signal?: GraceAbortSignal): Promise<ListeningHistoryResponse> {
    return parseListeningHistoryResponse(
      await this.requestJson(`/api/history?limit=${limit}`, signal ? { signal } : undefined),
    );
  }

  async getListeningStats(
    range: ListeningStatsRange,
    tzOffsetMin: number,
    signal?: GraceAbortSignal,
  ): Promise<ListeningStatsResponse> {
    const query = buildQuery([
      ["range", range],
      ["tzOffsetMin", Math.round(tzOffsetMin)],
    ]);
    return (await this.requestJson(
      `/api/history/stats${query}`,
      signal ? { signal } : undefined,
    )) as ListeningStatsResponse;
  }

  async getHistoryMlPriors(
    tzOffsetMin: number,
    signal?: GraceAbortSignal,
  ): Promise<HistoryMlPriorsResponse> {
    const query = buildQuery([["tzOffsetMin", Math.round(tzOffsetMin)]]);
    return (await this.requestJson(
      `/api/history/ml-priors${query}`,
      signal ? { signal } : undefined,
    )) as HistoryMlPriorsResponse;
  }

  async recordPlay(trackId: TrackId, positionMs: number): Promise<void> {
    const res = await this.request("/api/history/play", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trackId, positionMs: Math.max(0, Math.round(positionMs)) }),
    });
    if (!res.ok) throw new Error(`Play record failed (${res.status})`);
  }

  async getLyrics(trackId: TrackId): Promise<LyricsDocument | null> {
    const res = await this.request(`/api/tracks/${encodeURIComponent(trackId)}/lyrics`);
    if (res.status === 404) return null;
    return (await parseJsonBody(res, "Lyrics fetch failed")) as LyricsDocument;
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
    return (await parseJsonBody(res, "On Demand lyrics fetch failed")) as LyricsDocument;
  }

  async searchOnDemand(
    query: string,
    signal?: GraceAbortSignal,
  ): Promise<ReadonlyArray<OnDemandCatalogSong>> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const raw = await this.requestJson(
      `/api/discovery/catalog/search?q=${encodeURIComponent(trimmed)}`,
      signal ? { signal } : undefined,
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

  async searchOnDemandYoutube(
    query: string,
    signal?: GraceAbortSignal,
  ): Promise<ReadonlyArray<OnDemandYoutubeCandidate>> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const raw = await this.requestJson(
      `/api/discovery/youtube/search?q=${encodeURIComponent(trimmed)}`,
      signal ? { signal } : undefined,
    );
    if (!isRecord(raw) || !Array.isArray(raw.results)) return [];
    const results: Array<OnDemandYoutubeCandidate> = [];
    for (const item of raw.results) {
      const parsed = parseYoutubeCandidate(item);
      if (parsed) results.push(parsed);
    }
    return results;
  }

  async searchTracks(query: string, signal?: GraceAbortSignal): Promise<ReadonlyArray<Track>> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const raw = await this.requestJson(
      `/api/tracks?q=${encodeURIComponent(trimmed)}&limit=50`,
      signal ? { signal } : undefined,
    );
    if (!isRecord(raw) || !Array.isArray(raw.tracks)) return [];
    const tracks: Array<Track> = [];
    for (const item of raw.tracks) {
      try {
        tracks.push(parseTrack(item));
      } catch {
        // Ignore malformed search rows.
      }
    }
    return tracks;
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

  async saveOnDemandTrack(payload: SaveOnDemandPayload): Promise<ReadonlyArray<TrackId> | null> {
    const raw = await this.requestJson("/api/discovery/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (isRecord(raw) && Array.isArray(raw.trackIds)) {
      return parseFavoritesResponse(raw);
    }
    return null;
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

  async getOnDemandUpgradeStatus(trackId: string): Promise<OnDemandUpgradeJobResponse | null> {
    const res = await this.request(`/api/discovery/upgrade/${encodeURIComponent(trackId)}`);
    if (res.status === 404) return null;
    const raw = await parseJsonBody(res, "Upgrade status fetch failed");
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
    const transferStatus = isNonEmptyString(raw.transferStatus) ? raw.transferStatus : undefined;
    const bytesTransferred =
      typeof raw.bytesTransferred === "number" &&
      Number.isFinite(raw.bytesTransferred) &&
      raw.bytesTransferred >= 0
        ? Math.round(raw.bytesTransferred)
        : undefined;
    const totalBytes =
      typeof raw.totalBytes === "number" && Number.isFinite(raw.totalBytes) && raw.totalBytes > 0
        ? Math.round(raw.totalBytes)
        : undefined;
    const progress =
      typeof raw.progress === "number" && Number.isFinite(raw.progress)
        ? Math.max(0, Math.min(1, raw.progress))
        : undefined;
    const candidateIndex =
      typeof raw.candidateIndex === "number" &&
      Number.isInteger(raw.candidateIndex) &&
      raw.candidateIndex > 0
        ? raw.candidateIndex
        : undefined;
    const candidateCount =
      typeof raw.candidateCount === "number" &&
      Number.isInteger(raw.candidateCount) &&
      raw.candidateCount > 0
        ? raw.candidateCount
        : undefined;
    return {
      status: parseUpgradeStatus(raw.status),
      ...(codec !== undefined ? { codec } : {}),
      ...(filename !== undefined ? { filename } : {}),
      ...(transferStatus !== undefined ? { transferStatus } : {}),
      ...(bytesTransferred !== undefined ? { bytesTransferred } : {}),
      ...(totalBytes !== undefined ? { totalBytes } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(candidateIndex !== undefined ? { candidateIndex } : {}),
      ...(candidateCount !== undefined ? { candidateCount } : {}),
      ...(track ? { track } : {}),
      ...(isNonEmptyString(raw.error) ? { error: raw.error } : {}),
    };
  }

  private async postMusicInput(path: string, input: ShazamImportInput | IdentifySongInput) {
    return this.requestJson(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  }

  async previewShazamImport(input: ShazamImportInput): Promise<ShazamImportReport> {
    return (await this.postMusicInput(
      "/api/memories/import/shazam/preview",
      input,
    )) as ShazamImportReport;
  }

  async commitShazamImport(input: ShazamImportInput): Promise<ShazamImportReport> {
    return (await this.postMusicInput(
      "/api/memories/import/shazam/commit",
      input,
    )) as ShazamImportReport;
  }

  async identifySong(input: IdentifySongInput): Promise<IdentifySongResponse> {
    return (await this.postMusicInput("/api/recognition/identify", input)) as IdentifySongResponse;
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

  async fetchTrackMetadataCandidates(
    trackId: string,
    options?: TrackMetadataCandidatesRequest,
    signal?: GraceAbortSignal,
  ): Promise<TrackMetadataCandidatesResponse> {
    const raw = await this.requestJson(
      `/api/tracks/${encodeURIComponent(trackId)}/metadata/candidates`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options ?? {}),
        ...(signal ? { signal } : {}),
      },
    );
    return parseTrackMetadataCandidatesResponse(raw);
  }

  async applyTrackMetadata(
    trackId: string,
    input: ApplyTrackMetadataRequest,
  ): Promise<ApplyTrackMetadataResponse> {
    const raw = await this.requestJson(
      `/api/tracks/${encodeURIComponent(trackId)}/metadata/apply`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
    return parseApplyTrackMetadataResponse(raw);
  }

  async fetchTrackLyricsCandidates(
    trackId: string,
    options?: TrackLyricsCandidatesRequest,
    signal?: GraceAbortSignal,
  ): Promise<TrackLyricsCandidatesResponse> {
    const raw = await this.requestJson(
      `/api/tracks/${encodeURIComponent(trackId)}/lyrics/candidates`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options ?? {}),
        ...(signal ? { signal } : {}),
      },
    );
    return parseTrackLyricsCandidatesResponse(raw);
  }

  async applyTrackLyrics(
    trackId: string,
    input: ApplyTrackLyricsRequest,
  ): Promise<ApplyTrackLyricsResponse> {
    const raw = await this.requestJson(`/api/tracks/${encodeURIComponent(trackId)}/lyrics/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    return parseApplyTrackLyricsResponse(raw);
  }

  async triggerScan(): Promise<ScanSummary> {
    return (await this.requestJson("/api/scan", { method: "POST" })) as ScanSummary;
  }

  async getFederatedModel(): Promise<FederatedGlobalModelResponse | null> {
    const raw = await this.requestJson("/api/ml/federated/model");
    return parseFederatedGlobalModel(raw);
  }

  async submitFederatedModelUpdate(
    update: FederatedModelUpdateInput,
  ): Promise<FederatedGlobalModelResponse | null> {
    const raw = await this.requestJson("/api/ml/federated/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update),
    });
    return parseFederatedGlobalModel(raw);
  }
}

function parseNumberArray(raw: unknown): Array<number> | null {
  if (!Array.isArray(raw)) return null;
  const out: Array<number> = [];
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isFinite(item)) return null;
    out.push(item);
  }
  return out;
}

function parseFederatedGlobalModel(raw: unknown): FederatedGlobalModelResponse | null {
  if (!isRecord(raw) || !isRecord(raw.weights)) return null;
  const w = raw.weights;
  const skipWeights = parseNumberArray(w.skipWeights);
  const shuffleWeights = parseNumberArray(w.shuffleWeights);
  const suggestionWeights = parseNumberArray(w.suggestionWeights);
  const zoneSkipLogits = parseNumberArray(w.zoneSkipLogits);
  const flowSkipLogits = parseNumberArray(w.flowSkipLogits);
  if (
    !skipWeights ||
    !shuffleWeights ||
    !suggestionWeights ||
    !zoneSkipLogits ||
    !flowSkipLogits ||
    typeof raw.modelVersion !== "number" ||
    typeof raw.round !== "number" ||
    typeof raw.totalSamples !== "number" ||
    typeof raw.contributorUpdates !== "number" ||
    typeof raw.updatedAtMs !== "number" ||
    typeof w.modelVersion !== "number" ||
    typeof w.skipBias !== "number" ||
    typeof w.shuffleBias !== "number" ||
    typeof w.suggestionBias !== "number"
  ) {
    return null;
  }
  return {
    modelVersion: Math.round(raw.modelVersion),
    round: Math.max(0, Math.round(raw.round)),
    totalSamples: Math.max(0, Math.round(raw.totalSamples)),
    contributorUpdates: Math.max(0, Math.round(raw.contributorUpdates)),
    updatedAtMs: Math.round(raw.updatedAtMs),
    weights: {
      modelVersion: Math.round(w.modelVersion),
      skipWeights,
      skipBias: w.skipBias,
      shuffleWeights,
      shuffleBias: w.shuffleBias,
      suggestionWeights,
      suggestionBias: w.suggestionBias,
      zoneSkipLogits,
      flowSkipLogits,
    },
    ...(typeof raw.accepted === "boolean" ? { accepted: raw.accepted } : {}),
  };
}

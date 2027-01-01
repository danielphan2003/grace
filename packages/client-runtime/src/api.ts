import type {
  AlbumMetadataResponse,
  ApplyTrackLyricsRequest,
  ApplyTrackLyricsResponse,
  ApplyTrackMetadataRequest,
  ApplyTrackMetadataResponse,
  ArtistDetailResponse,
  CoverUpgradeStatus,
  CreateMusicMemoryInput,
  FederatedGlobalModelResponse,
  FederatedModelUpdateInput,
  HistoryExportResponse,
  HistoryMlPriorsResponse,
  IdentifySongInput,
  IdentifySongResponse,
  LibraryStats,
  ListeningHistoryResponse,
  ListeningStatsRange,
  ListeningStatsResponse,
  LyricsDocument,
  MemoryId,
  MusicMemory,
  OnDemandMatchResponse as ContractOnDemandMatchResponse,
  OnDemandUpgradeJobResponse as WireOnDemandUpgradeJobResponse,
  PlaybackQueueState,
  PlaybackQueueStatePatch,
  ProviderEnvironmentUpdate,
  ProviderSettingsResponse,
  SaveOnDemandPayload as ContractSaveOnDemandPayload,
  ScanSummary,
  ShazamImportInput,
  ShazamImportReport,
  SimilarTracksSource,
  StartOnDemandUpgradePayload as ContractStartOnDemandUpgradePayload,
  SyncDeltaResponse,
  SyncEventsResponse,
  Track,
  TrackLyricsCandidatesRequest,
  TrackLyricsCandidatesResponse,
  TrackMetadataCandidatesRequest,
  TrackMetadataCandidatesResponse,
  UpdatePlaybackQueueInput,
  UpdatePlaybackStateInput,
  YoutubeMusicCommit,
  YoutubeMusicInput,
  YoutubeMusicReport,
} from "@grace/contracts";
import { TrackId } from "@grace/contracts";
import type * as Effect from "effect/Effect";

import type { EnvironmentCapabilities } from "./environments.ts";
import type { GraceAbortSignal, GraceHttpHost } from "./host.ts";
import {
  getGraceHttpApiClients,
  getGraceHttpApiUrlBuilder,
  getGraceHttpClient,
  GraceHttpError,
  INTERNAL_BASE_URL,
  requestGraceConditionalJson,
  runGraceEffect,
  withGraceRequestOptions,
  type GraceApiErrorContext,
  type GraceHttpApiClients,
} from "./httpClient.ts";
import {
  type FavoriteMutationResult,
  type FavoritesResponse,
  InvalidCapabilitiesError,
  type OnDemandCatalogSong,
  type OnDemandUpgradeStatus,
  type OnDemandYoutubeCandidate,
  parseFavoriteMutationResponse,
  parseFavoritesWithTimestamps,
  parseHistoryMlPriorsResponse,
} from "./parsers.ts";
import {
  graceRpcErrorStatus,
  isGraceRpcTypedError,
  isRpcClientError,
  type GraceRpcClient,
  type GraceWsRpcProtocolClient,
} from "./rpcClient.ts";

export { GraceHttpError } from "./httpClient.ts";

export type OnDemandMatchResponse = ContractOnDemandMatchResponse;
export type SaveOnDemandPayload = ContractSaveOnDemandPayload;
export type StartOnDemandUpgradePayload = ContractStartOnDemandUpgradePayload;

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

export interface SimilarTracksResponse {
  readonly source: SimilarTracksSource;
  readonly tracks: ReadonlyArray<Track>;
}

const capitalizeFirst = (value: string): string =>
  value.length === 0 ? value : value.charAt(0).toUpperCase() + value.slice(1);

const normalizeDurationMs = (durationMs: number): number =>
  Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0;

const normalizeCoverWidth = (width: number): number =>
  Number.isFinite(width) ? Math.max(1, Math.round(width)) : 512;

interface RpcFirstOptions {
  readonly signal?: GraceAbortSignal | undefined;
  readonly allowFallbackOnError?: boolean | undefined;
}

const trimTrailingSlashes = (url: string): string => {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
};

const URL_QUERY_ESCAPES: Readonly<Record<string, string>> = {
  "!": "%21",
  "'": "%27",
  "(": "%28",
  ")": "%29",
  "~": "%7E",
};

const encodeUrlQueryValue = (value: string): string =>
  encodeURIComponent(value).replace(/[!'()~]|%20/g, (match) =>
    match === "%20" ? "+" : (URL_QUERY_ESCAPES[match] ?? match),
  );

const toWebSocketUrl = (httpUrl: string): string => {
  if (httpUrl.startsWith("https://")) return `wss://${httpUrl.slice(8)}`;
  if (httpUrl.startsWith("http://")) return `ws://${httpUrl.slice(7)}`;
  return httpUrl;
};

const mapUpgradeJob = (job: WireOnDemandUpgradeJobResponse): OnDemandUpgradeJobResponse => ({
  status: job.status,
  ...(job.selectedCodec !== undefined && job.selectedCodec.length > 0
    ? { codec: job.selectedCodec }
    : {}),
  ...(job.selectedFilename !== undefined && job.selectedFilename.length > 0
    ? { filename: job.selectedFilename }
    : {}),
  ...(job.transferStatus !== undefined && job.transferStatus.length > 0
    ? { transferStatus: job.transferStatus }
    : {}),
  ...(job.bytesTransferred !== undefined ? { bytesTransferred: job.bytesTransferred } : {}),
  ...(job.totalBytes !== undefined ? { totalBytes: job.totalBytes } : {}),
  ...(job.progress !== undefined ? { progress: job.progress } : {}),
  ...(job.candidateIndex !== undefined ? { candidateIndex: job.candidateIndex } : {}),
  ...(job.candidateCount !== undefined ? { candidateCount: job.candidateCount } : {}),
  ...(job.upgradedTrack !== undefined ? { track: job.upgradedTrack } : {}),
  ...(job.error !== undefined && job.error.length > 0 ? { error: job.error } : {}),
});

export class GraceApiClient {
  private readonly host: GraceHttpHost;
  private clientsCache: GraceHttpApiClients | null = null;
  private rpcClient: GraceRpcClient | null = null;
  private cachedAuthToken: string | null = null;
  private cachedAuthHeaderValue: string | null = null;
  private directMediaBaseCache: { readonly base: string; readonly usable: boolean } | null = null;

  constructor(host: GraceHttpHost) {
    this.host = host;
  }

  attachRpcClient(client: GraceRpcClient | null): void {
    this.rpcClient = client;
  }

  getRpcClient(): GraceRpcClient | null {
    return this.rpcClient;
  }

  private baseUrl(): string {
    const conn = this.host.getConnection();
    return conn?.serverUrl ? trimTrailingSlashes(conn.serverUrl) : "";
  }

  private resolveUrl(path: string): string {
    return `${this.baseUrl()}${path}`;
  }

  private clients(): GraceHttpApiClients {
    if (this.clientsCache === null) {
      this.clientsCache = getGraceHttpApiClients(getGraceHttpClient(this.host));
    }
    return this.clientsCache;
  }

  private urlBuilder() {
    return getGraceHttpApiUrlBuilder(this.baseUrl());
  }

  getAuthHeader(): string | null {
    const token = this.host.getConnection()?.token;
    if (!token || token.length === 0) return null;
    if (token === this.cachedAuthToken) return this.cachedAuthHeaderValue;
    const header = `Bearer ${token}`;
    this.cachedAuthToken = token;
    this.cachedAuthHeaderValue = header;
    return header;
  }

  private directMediaBase(): string | null {
    const base = this.baseUrl();
    const cached = this.directMediaBaseCache;
    if (cached !== null && cached.base === base) {
      return cached.usable ? base : null;
    }
    const usable =
      base.length === 0 ||
      this.urlBuilder().media.cover({ params: { hash: "probe" }, query: { w: 1 } }) ===
        `${base}/api/covers/probe?w=1`;
    this.directMediaBaseCache = { base, usable };
    return usable ? base : null;
  }

  private run<T, E>(
    effect: Effect.Effect<T, E, never>,
    context?: GraceApiErrorContext,
  ): Promise<T> {
    return runGraceEffect(effect, context);
  }

  private runWithSignal<T, E>(
    effect: Effect.Effect<T, E, never>,
    signal: GraceAbortSignal | undefined,
    context?: GraceApiErrorContext,
  ): Promise<T> {
    return runGraceEffect(withGraceRequestOptions(effect, { signal }), context);
  }

  private rpcAvailable(): GraceRpcClient | null {
    const rpc = this.rpcClient;
    return rpc !== null && rpc.isConnected() ? rpc : null;
  }

  private async rpcFirst<T, E>(
    effect: (client: GraceWsRpcProtocolClient) => Effect.Effect<T, E, never>,
    fallback: () => Promise<T>,
    options?: RpcFirstOptions,
  ): Promise<T> {
    const rpc = this.rpcAvailable();
    const client = rpc?.client ?? null;
    if (rpc === null || client === null) return fallback();
    try {
      return await rpc.run(effect(client), options?.signal);
    } catch (error) {
      if (isGraceRpcTypedError(error)) {
        throw new GraceHttpError(capitalizeFirst(error.error), graceRpcErrorStatus(error));
      }
      if (isRpcClientError(error)) {
        if (options?.allowFallbackOnError === false) throw error;
        return fallback();
      }
      throw error;
    }
  }

  private async requireOkResponse(
    responsePromise: Promise<{ readonly status: number }>,
    prefix: string,
  ): Promise<void> {
    const response = await responsePromise;
    if (response.status < 200 || response.status >= 300) {
      throw new GraceHttpError(`${prefix} (${response.status})`, response.status);
    }
  }

  private async runIgnoringNotFound<T>(request: () => Promise<T>): Promise<T | null> {
    try {
      return await request();
    } catch (error) {
      if (error instanceof GraceHttpError && error.status === 404) return null;
      throw error;
    }
  }

  coverUrl(coverId: string | undefined, width = 512): string | null {
    if (!coverId) return null;
    const normalizedWidth = normalizeCoverWidth(width);
    const base = this.directMediaBase();
    if (base !== null && typeof coverId === "string" && coverId !== "." && coverId !== "..") {
      return `${base}/api/covers/${encodeURIComponent(coverId)}?w=${normalizedWidth}`;
    }
    return this.urlBuilder().media.cover({
      params: { hash: coverId },
      query: { w: normalizedWidth },
    });
  }

  streamUrl(trackId: string, format?: "opus", bitrateKbps = 128): string {
    const useOpus = format === "opus";
    const base = this.directMediaBase();
    if (
      base !== null &&
      typeof trackId === "string" &&
      trackId.length > 0 &&
      trackId !== "." &&
      trackId !== ".." &&
      (!useOpus || Number.isInteger(bitrateKbps))
    ) {
      const path = `${base}/api/tracks/${encodeURIComponent(trackId)}/stream`;
      return useOpus ? `${path}?format=opus&bitrate=${bitrateKbps}` : path;
    }
    return this.urlBuilder().media.streamTrack({
      params: { id: TrackId.make(trackId) },
      query: format === "opus" ? { format, bitrate: bitrateKbps } : {},
    });
  }

  async prewarmTrack(trackId: TrackId, format?: "opus", bitrateKbps = 128): Promise<void> {
    const { library } = this.clients();
    await this.run(
      library.prewarmTrack({
        params: { id: trackId },
        query: format === "opus" ? { format, bitrate: bitrateKbps } : {},
        responseMode: "response-only",
      }),
      { label: "Prewarm failed" },
    ).catch(() => {});
  }

  private readonly historyMlPriorsCache = new Map<
    number,
    { readonly etag: string; readonly priors: HistoryMlPriorsResponse }
  >();
  private favoritesCache: {
    readonly identity: string;
    readonly etag: string;
    readonly favorites: FavoritesResponse;
  } | null = null;
  private directUrlBaseCache: { readonly base: string; readonly usable: boolean } | null = null;

  private directUrlBase(): string | null {
    const base = this.baseUrl();
    const cached = this.directUrlBaseCache;
    if (cached !== null && cached.base === base) {
      return cached.usable ? base : null;
    }
    const usable =
      base.length === 0 ||
      this.urlBuilder().sync.ws({ query: { ticket: "probe" } }) === `${base}/api/ws?ticket=probe`;
    this.directUrlBaseCache = { base, usable };
    return usable ? base : null;
  }

  onDemandStreamUrl(videoId: string): string {
    const base = this.directUrlBase();
    if (
      base !== null &&
      typeof videoId === "string" &&
      videoId.length > 0 &&
      videoId !== "." &&
      videoId !== ".."
    ) {
      return `${base}/api/discovery/youtube/${encodeURIComponent(videoId)}/stream`;
    }
    return this.urlBuilder().media.youtubeStream({ params: { id: videoId } });
  }

  onDemandCoverUrl(url: string | undefined): string | null {
    if (!url) return null;
    if (url.startsWith("/api/")) return this.resolveUrl(url);
    const base = this.directUrlBase();
    if (base !== null && typeof url === "string") {
      return `${base}/api/discovery/cover?url=${encodeUrlQueryValue(url)}`;
    }
    return this.urlBuilder().media.discoveryCover({ query: { url } });
  }

  wsUrl(ticket: string): string {
    const base = this.directUrlBase();
    if (base !== null && typeof ticket === "string") {
      return toWebSocketUrl(`${base}/api/ws?ticket=${encodeUrlQueryValue(ticket)}`);
    }
    const httpUrl = this.urlBuilder().sync.ws({ query: { ticket } });
    return toWebSocketUrl(httpUrl);
  }

  rpcUrl(ticket: string): string {
    const base = this.baseUrl();
    return toWebSocketUrl(`${base}/api/rpc?ticket=${encodeURIComponent(ticket)}`);
  }

  async exchangePairingCode(
    serverUrl: string,
    pairingCode: string,
    deviceName: string,
    pkce?: { readonly codeVerifier?: string; readonly state?: string },
  ): Promise<{ readonly token: string; readonly userId?: string }> {
    const clean = trimTrailingSlashes(serverUrl);
    const { auth } = this.clients();
    const result = await this.run(
      withGraceRequestOptions(
        auth.mobileExchange({
          payload: {
            code: pairingCode,
            label: deviceName,
            ...(pkce?.codeVerifier ? { codeVerifier: pkce.codeVerifier } : {}),
            ...(pkce?.state ? { state: pkce.state } : {}),
          },
        }),
        { baseUrl: clean, skipAuth: true },
      ),
      { label: "Pairing failed", invalidMessage: "Invalid pairing token" },
    );
    return {
      token: result.token,
      userId: result.user.id,
    };
  }

  async createPairingCode(): Promise<{
    readonly code: string;
    readonly expiresAtMs: number;
    readonly pairUri: string;
  }> {
    const { auth } = this.clients();
    const result = await this.run(auth.pair(), {
      label: "Pairing failed",
      invalidMessage: "Invalid pairing code",
    });
    return {
      code: result.code,
      expiresAtMs: result.expiresAtMs,
      pairUri: result.pairUri,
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
    const { auth } = this.clients();
    const result = await this.run(
      withGraceRequestOptions(auth.deviceCode({ payload: { label: deviceName } }), {
        baseUrl: clean,
        skipAuth: true,
      }),
      {
        label: "Could not request pairing code",
        invalidMessage: "Invalid device code response",
      },
    );
    return {
      code: result.code,
      secret: result.secret,
      expiresAtMs: result.expiresAtMs,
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
    const { auth } = this.clients();
    let result;
    try {
      result = await this.run(
        withGraceRequestOptions(auth.deviceCodePoll({ payload: { secret } }), {
          baseUrl: clean,
          skipAuth: true,
        }),
        { label: "Pairing poll failed" },
      );
    } catch (error) {
      if (error instanceof GraceHttpError && (error.status === 410 || error.status === 404)) {
        return { status: "expired" };
      }
      throw error;
    }
    if (result.status === "approved" && result.token !== undefined && result.token.length > 0) {
      const userId = result.user?.id;
      return {
        status: "approved",
        token: result.token,
        ...(userId !== undefined ? { userId } : {}),
      };
    }
    if (result.status === "expired") {
      return { status: "expired" };
    }
    return {
      status: "pending",
      ...(result.expiresAtMs !== undefined ? { expiresAtMs: result.expiresAtMs } : {}),
    };
  }

  async approveDeviceCode(code: string): Promise<{ readonly label: string }> {
    const { auth } = this.clients();
    const result = await this.run(auth.deviceCodeApprove({ payload: { code: code.trim() } }), {
      label: "Could not approve pairing code",
      invalidMessage: "Invalid device approval response",
    });
    return {
      label: result.label.length > 0 ? result.label : "Device",
    };
  }

  async logout(): Promise<void> {
    try {
      const { auth } = this.clients();
      await this.run(auth.logout({ responseMode: "response-only" }));
    } catch {
      // Logout failures are ignored.
    }
  }

  async requestWsTicket(): Promise<string> {
    const { auth } = this.clients();
    const result = await this.run(auth.wsTicket(), {
      label: "Could not request WebSocket ticket",
      invalidMessage: "Invalid WebSocket ticket response",
    });
    return result.ticket;
  }

  async getCapabilities(signal?: GraceAbortSignal): Promise<EnvironmentCapabilities> {
    const { system } = this.clients();
    return this.runWithSignal(system.capabilities(), signal, {
      label: "Could not load server capabilities",
      invalidError: () => new InvalidCapabilitiesError(),
    });
  }

  async getStats(): Promise<LibraryStats> {
    const rpc = this.rpcAvailable();
    if (rpc !== null) {
      return this.rpcFirst(
        (client) => client["library.stats"](),
        () => this.httpGetStats(),
      );
    }
    return this.httpGetStats();
  }

  private async httpGetStats(): Promise<LibraryStats> {
    const { system } = this.clients();
    return this.run(system.stats(), { label: "Could not load library stats" });
  }

  async getProviderSettings(signal?: GraceAbortSignal): Promise<ProviderSettingsResponse> {
    return this.rpcFirst(
      (client) => client["providers.list"](),
      async () => {
        const { providers } = this.clients();
        return this.runWithSignal(providers.list(), signal, {
          label: "Could not load provider settings",
        });
      },
      { signal },
    );
  }

  async updateProviderEnvironment(
    providerId: string,
    update: ProviderEnvironmentUpdate,
    signal?: GraceAbortSignal,
  ): Promise<ProviderSettingsResponse> {
    return this.rpcFirst(
      (client) => client["providers.updateEnvironment"]({ providerId, update }),
      async () => {
        const { providers } = this.clients();
        return this.runWithSignal(
          providers.updateEnvironment({ params: { id: providerId }, payload: update }),
          signal,
          { label: "Could not update provider environment" },
        );
      },
      { signal },
    );
  }

  async syncDelta(
    cursor: number,
    limit = 200,
    signal?: GraceAbortSignal,
  ): Promise<SyncDeltaResponse> {
    const { sync } = this.clients();
    return this.runWithSignal(sync.delta({ query: { cursor, limit } }), signal, {
      label: "Sync failed",
    });
  }

  async syncEvents(
    cursor: number,
    limit = 2000,
    signal?: GraceAbortSignal,
  ): Promise<SyncEventsResponse> {
    const { sync } = this.clients();
    const safeCursor = Number.isFinite(cursor) ? Math.max(0, Math.floor(cursor)) : 0;
    const safeLimit = Number.isFinite(limit)
      ? Math.max(1, Math.min(Math.floor(limit), 2000))
      : 2000;
    return this.runWithSignal(
      sync.events({ query: { cursor: safeCursor, limit: safeLimit } }),
      signal,
      {
        label: "Sync events failed",
      },
    );
  }

  async getQueue(signal?: GraceAbortSignal): Promise<PlaybackQueueState> {
    return this.rpcFirst(
      (client) => client["playback.getQueue"](),
      async () => {
        const { playback } = this.clients();
        return this.runWithSignal(playback.queue(), signal, {
          label: "Could not load playback queue",
        });
      },
      { signal },
    );
  }

  async putQueue(input: UpdatePlaybackQueueInput): Promise<PlaybackQueueState> {
    return this.rpcFirst(
      (client) => client["playback.putQueue"](input),
      async () => {
        const { playback } = this.clients();
        return this.run(playback.putQueue({ payload: input }), {
          label: "Could not update playback queue",
        });
      },
    );
  }

  async patchQueueState(input: UpdatePlaybackStateInput): Promise<PlaybackQueueStatePatch> {
    return this.rpcFirst(
      (client) => client["playback.updateState"](input),
      async () => {
        const { playback } = this.clients();
        return this.run(playback.queueState({ payload: input }), {
          label: "Could not update playback state",
        });
      },
    );
  }

  async previewYoutubeMusicImport(payload: YoutubeMusicInput): Promise<YoutubeMusicReport> {
    const { library } = this.clients();
    return this.run(library.previewYoutubeMusicImport({ payload }), {
      label: "YouTube Music import preview failed",
      invalidMessage: "Invalid YouTube Music import report",
    });
  }

  async commitYoutubeMusicImport(input: YoutubeMusicCommit): Promise<YoutubeMusicReport> {
    const { library } = this.clients();
    return this.run(library.commitYoutubeMusicImport({ payload: input }), {
      label: "YouTube Music import failed",
      invalidMessage: "Invalid YouTube Music import report",
    });
  }

  async getFavorites(): Promise<ReadonlyArray<TrackId>> {
    return (await this.getFavoritesWithTimestamps()).trackIds;
  }

  private favoritesIdentity(): string {
    const conn = this.host.getConnection();
    return `${trimTrailingSlashes(conn?.serverUrl ?? "")}\0${conn?.token ?? ""}`;
  }

  async getFavoritesWithTimestamps(signal?: GraceAbortSignal): Promise<FavoritesResponse> {
    const identity = this.favoritesIdentity();
    if (this.favoritesCache !== null && this.favoritesCache.identity !== identity) {
      this.favoritesCache = null;
    }
    const cached = this.favoritesCache;
    const path = getGraceHttpApiUrlBuilder("").library.favorites();
    const url = `${INTERNAL_BASE_URL}${path}`;
    const context: GraceApiErrorContext = {
      label: "Could not load favorites",
      invalidMessage: "Invalid favorites response",
    };
    const request = (ifNoneMatch?: string) =>
      requestGraceConditionalJson({
        host: this.host,
        url,
        ...(ifNoneMatch !== undefined ? { ifNoneMatch } : {}),
        ...(signal !== undefined ? { signal } : {}),
        parse: parseFavoritesWithTimestamps,
        context,
      });
    let result = await request(cached?.etag);
    if (result.status === 304) {
      if (cached !== null && this.favoritesIdentity() === identity) {
        return cached.favorites;
      }
      result = await request(undefined);
    }
    if (result.value === null) {
      throw new Error("Could not load favorites");
    }
    if (this.favoritesIdentity() === identity) {
      if (result.etag !== null && result.etag.length > 0) {
        this.favoritesCache = { identity, etag: result.etag, favorites: result.value };
      } else {
        this.favoritesCache = null;
      }
    }
    return result.value;
  }

  async setFavorite(trackId: TrackId, favorite: boolean): Promise<FavoriteMutationResult | null> {
    const raw = await this.rpcFirst<unknown, unknown>(
      (client) => client["library.setFavorite"]({ trackId, favorite, delta: true }),
      async () => {
        const { library } = this.clients();
        const effect = favorite
          ? library.setFavorite({
              params: { id: trackId },
              query: { delta: "1" },
              responseMode: "response-only",
            })
          : library.unsetFavorite({
              params: { id: trackId },
              query: { delta: "1" },
              responseMode: "response-only",
            });
        const response = await this.run(effect, { label: "Favorite update failed" });
        await this.requireOkResponse(Promise.resolve(response), "Favorite update failed");
        try {
          return await this.run(response.json, { label: "Favorite update failed" });
        } catch {
          return null;
        }
      },
    );
    if (raw === null) return null;
    try {
      return parseFavoriteMutationResponse(raw);
    } catch {
      return null;
    }
  }

  async getHistory(limit = 24, signal?: GraceAbortSignal): Promise<ListeningHistoryResponse> {
    const { playback } = this.clients();
    return this.runWithSignal(playback.history({ query: { limit } }), signal, {
      label: "Could not load listening history",
    });
  }

  async getPlaybackHistory(
    limit = 100,
    offset = 0,
    beforeMs?: number,
  ): Promise<HistoryExportResponse> {
    const { playback } = this.clients();
    return this.run(
      playback.historyExport({
        query: { limit, offset, ...(beforeMs === undefined ? {} : { beforeMs }) },
      }),
      {
        label: "Could not load playback history",
      },
    );
  }

  async getListeningStats(
    range: ListeningStatsRange,
    tzOffsetMin: number,
    signal?: GraceAbortSignal,
  ): Promise<ListeningStatsResponse> {
    const { playback } = this.clients();
    return this.runWithSignal(
      playback.historyStats({ query: { range, tzOffsetMin: Math.round(tzOffsetMin) } }),
      signal,
      { label: "Could not load listening stats" },
    );
  }

  async getHistoryMlPriors(
    tzOffsetMin: number,
    signal?: GraceAbortSignal,
  ): Promise<HistoryMlPriorsResponse> {
    const normalizedTz = Math.round(tzOffsetMin);
    const cached = this.historyMlPriorsCache.get(normalizedTz);
    const path = getGraceHttpApiUrlBuilder("").playback.historyMlPriors({
      query: { tzOffsetMin: normalizedTz },
    });
    const result = await requestGraceConditionalJson({
      host: this.host,
      url: `${INTERNAL_BASE_URL}${path}`,
      ...(cached !== undefined ? { ifNoneMatch: cached.etag } : {}),
      ...(signal !== undefined ? { signal } : {}),
      parse: parseHistoryMlPriorsResponse,
      context: { label: "Could not load history ML priors" },
    });
    if (result.status === 304) {
      if (cached !== undefined) return cached.priors;
      throw new Error("Could not load history ML priors");
    }
    if (result.value === null) {
      throw new Error("Could not load history ML priors");
    }
    if (result.etag !== null && result.etag.length > 0) {
      this.historyMlPriorsCache.set(normalizedTz, {
        etag: result.etag,
        priors: result.value,
      });
    } else {
      this.historyMlPriorsCache.delete(normalizedTz);
    }
    return result.value;
  }

  async recordPlay(
    trackId: TrackId,
    positionMs: number,
    playedAtMs?: number,
    clientPlayId?: string,
  ): Promise<void> {
    const payload = {
      trackId,
      positionMs: Math.max(0, Math.round(positionMs)),
      ...(playedAtMs !== undefined ? { playedAtMs: Math.max(0, Math.round(playedAtMs)) } : {}),
      ...(clientPlayId !== undefined && clientPlayId.length > 0 ? { clientPlayId } : {}),
    };
    await this.rpcFirst(
      (client) => client["playback.recordPlay"](payload),
      async () => {
        const { playback } = this.clients();
        await this.requireOkResponse(
          this.run(playback.recordPlay({ payload, responseMode: "response-only" }), {
            label: "Play record failed",
          }),
          "Play record failed",
        );
      },
      { allowFallbackOnError: false },
    );
  }

  async getLyrics(trackId: TrackId): Promise<LyricsDocument | null> {
    return this.runIgnoringNotFound(() =>
      this.rpcFirst(
        (client) => client["lyrics.get"]({ trackId }),
        async () => {
          const { library } = this.clients();
          return this.run(library.lyrics({ params: { id: trackId } }), {
            label: "Lyrics fetch failed",
            invalidMessage: "Invalid lyrics document",
          });
        },
      ),
    );
  }

  async getOnDemandLyrics(params: {
    readonly trackId: string;
    readonly artist: string;
    readonly title: string;
    readonly album: string;
    readonly durationMs: number;
  }): Promise<LyricsDocument | null> {
    const normalized = { ...params, durationMs: normalizeDurationMs(params.durationMs) };
    return this.runIgnoringNotFound(() =>
      this.rpcFirst(
        (client) => client["discovery.lyrics"](normalized),
        async () => {
          const { discovery } = this.clients();
          return this.run(
            discovery.lyrics({
              query: {
                ...(normalized.trackId.length > 0 ? { trackId: normalized.trackId } : {}),
                artist: normalized.artist,
                title: normalized.title,
                ...(normalized.album.length > 0 ? { album: normalized.album } : {}),
                durationMs: normalized.durationMs,
              },
            }),
            { label: "On Demand lyrics fetch failed", invalidMessage: "Invalid lyrics document" },
          );
        },
      ),
    );
  }

  async searchOnDemand(
    query: string,
    signal?: GraceAbortSignal,
  ): Promise<ReadonlyArray<OnDemandCatalogSong>> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const results = await this.rpcFirst(
      (client) => client["discovery.catalogSearch"]({ query: trimmed }),
      async () => {
        const { discovery } = this.clients();
        return this.runWithSignal(discovery.catalogSearch({ query: { q: trimmed } }), signal, {
          label: "On Demand catalog search failed",
        });
      },
      { signal },
    );
    return results.results;
  }

  async searchOnDemandYoutube(
    query: string,
    signal?: GraceAbortSignal,
  ): Promise<ReadonlyArray<OnDemandYoutubeCandidate>> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const results = await this.rpcFirst(
      (client) => client["discovery.youtubeSearch"]({ query: trimmed }),
      async () => {
        const { discovery } = this.clients();
        return this.runWithSignal(discovery.youtubeSearch({ query: { q: trimmed } }), signal, {
          label: "On Demand YouTube search failed",
        });
      },
      { signal },
    );
    return results.results;
  }

  async searchTracks(query: string, signal?: GraceAbortSignal): Promise<ReadonlyArray<Track>> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const response = await this.rpcFirst(
      (client) => client["library.search"]({ query: trimmed, limit: 50 }),
      async () => {
        const { library } = this.clients();
        return this.runWithSignal(library.tracks({ query: { q: trimmed, limit: 50 } }), signal, {
          label: "Track search failed",
        });
      },
      { signal },
    );
    return response.tracks;
  }

  async matchOnDemandYoutube(
    artist: string,
    title: string,
    durationMs: number,
  ): Promise<OnDemandMatchResponse> {
    const normalizedDurationMs = normalizeDurationMs(durationMs);
    const result = await this.rpcFirst(
      (client) =>
        client["discovery.youtubeMatch"]({ artist, title, durationMs: normalizedDurationMs }),
      async () => {
        const { discovery } = this.clients();
        return this.run(
          discovery.youtubeMatch({ query: { artist, title, durationMs: normalizedDurationMs } }),
          {
            label: "On Demand YouTube match failed",
          },
        );
      },
    );
    return {
      ...result,
      best: result.best ?? result.candidates[0] ?? null,
    };
  }

  async saveOnDemandTrack(payload: SaveOnDemandPayload): Promise<ReadonlyArray<TrackId> | null> {
    try {
      const result = await this.rpcFirst(
        (client) => client["discovery.saveOnDemand"](payload),
        async () => {
          const { discovery } = this.clients();
          return this.run(discovery.save({ payload }), {
            label: "On Demand save failed",
          });
        },
        { allowFallbackOnError: false },
      );
      return result.trackIds ?? null;
    } catch (error) {
      if (error instanceof GraceHttpError && error.status === 404) return null;
      throw error;
    }
  }

  async startOnDemandUpgrade(
    payload: StartOnDemandUpgradePayload,
  ): Promise<OnDemandUpgradeJobResponse> {
    const job = await this.rpcFirst(
      (client) => client["discovery.startUpgrade"](payload),
      async () => {
        const { discovery } = this.clients();
        return this.run(discovery.startUpgrade({ payload }), {
          label: "On Demand upgrade failed",
        });
      },
      { allowFallbackOnError: false },
    );
    return mapUpgradeJob(job);
  }

  async getOnDemandUpgradeStatus(trackId: string): Promise<OnDemandUpgradeJobResponse | null> {
    return this.runIgnoringNotFound(() =>
      this.rpcFirst(
        (client) => client["discovery.getUpgradeStatus"]({ trackId: TrackId.make(trackId) }),
        async () => {
          const { discovery } = this.clients();
          return this.run(discovery.upgradeStatus({ params: { trackId: TrackId.make(trackId) } }), {
            label: "Upgrade status fetch failed",
          });
        },
      ),
    ).then((job) => (job === null ? null : mapUpgradeJob(job)));
  }

  async previewShazamImport(input: ShazamImportInput): Promise<ShazamImportReport> {
    const { memories } = this.clients();
    return this.run(memories.previewShazamImport({ payload: input }), {
      label: "Shazam import preview failed",
      invalidMessage: "Invalid Shazam import report",
    });
  }

  async commitShazamImport(input: ShazamImportInput): Promise<ShazamImportReport> {
    const { memories } = this.clients();
    return this.run(memories.commitShazamImport({ payload: input }), {
      label: "Shazam import failed",
      invalidMessage: "Invalid Shazam import report",
    });
  }

  async identifySong(input: IdentifySongInput): Promise<IdentifySongResponse> {
    const { memories } = this.clients();
    return this.run(memories.identify({ payload: input }), {
      label: "Song identification failed",
      invalidMessage: "Invalid recognition response",
    });
  }

  async getMemories(): Promise<ReadonlyArray<MusicMemory>> {
    const response = await this.rpcFirst(
      (client) => client["memories.list"](),
      async () => {
        const { memories } = this.clients();
        return this.run(memories.list(), { label: "Could not load memories" });
      },
    );
    return response.memories;
  }

  async createMemory(input: CreateMusicMemoryInput): Promise<MusicMemory> {
    return this.rpcFirst(
      (client) => client["memories.create"](input),
      async () => {
        const { memories } = this.clients();
        return this.run(memories.create({ payload: input }), {
          label: "Could not save memory",
          invalidMessage: "Invalid memory payload",
        });
      },
      { allowFallbackOnError: false },
    );
  }

  async deleteMemory(id: MemoryId): Promise<void> {
    await this.rpcFirst(
      (client) => client["memories.delete"]({ id }),
      async () => {
        const { memories } = this.clients();
        await this.requireOkResponse(
          this.run(memories.delete({ params: { id }, responseMode: "response-only" }), {
            label: "Memory delete failed",
          }),
          "Memory delete failed",
        );
        return undefined;
      },
    );
  }

  async getSimilarTracks(trackId: TrackId, limit = 25): Promise<SimilarTracksResponse> {
    const response = await this.rpcFirst(
      (client) => client["library.similar"]({ trackId, limit }),
      async () => {
        const { library } = this.clients();
        return this.run(library.similarTracks({ params: { id: trackId }, query: { limit } }), {
          label: "Could not load similar tracks",
        });
      },
    );
    return { source: response.source, tracks: response.tracks };
  }

  async getArtistDetail(
    name: string,
    signal?: GraceAbortSignal,
  ): Promise<ArtistDetailResponse | null> {
    const trimmed = name.trim();
    if (!trimmed) return null;
    try {
      const { library } = this.clients();
      return await this.runWithSignal(library.artistDetail({ params: { name: trimmed } }), signal, {
        label: "Could not load artist details",
      });
    } catch {
      return null;
    }
  }

  async getAlbumMetadata(
    artist: string,
    album: string,
    signal?: GraceAbortSignal,
  ): Promise<AlbumMetadataResponse | null> {
    const cleanArtist = artist.trim();
    const cleanAlbum = album.trim();
    if (!cleanArtist || !cleanAlbum) return null;
    try {
      const { library } = this.clients();
      return await this.runWithSignal(
        library.albumMetadata({ query: { artist: cleanArtist, album: cleanAlbum } }),
        signal,
        {
          label: "Could not load album metadata",
        },
      );
    } catch {
      return null;
    }
  }

  async fetchTrackMetadataCandidates(
    trackId: string,
    options?: TrackMetadataCandidatesRequest,
    signal?: GraceAbortSignal,
  ): Promise<TrackMetadataCandidatesResponse> {
    const branded = TrackId.make(trackId);
    const payload: TrackMetadataCandidatesRequest = options ?? {};
    const { library } = this.clients();
    return this.runWithSignal(
      library.metadataCandidates({
        params: { id: branded },
        payload,
      }),
      signal,
      {
        label: "Could not fetch song info",
        invalidMessage: "Invalid track metadata candidates response",
      },
    );
  }

  async applyTrackMetadata(
    trackId: string,
    input: ApplyTrackMetadataRequest,
  ): Promise<ApplyTrackMetadataResponse> {
    const branded = TrackId.make(trackId);
    const { library } = this.clients();
    return this.run(library.applyMetadata({ params: { id: branded }, payload: input }), {
      label: "Could not update song info",
      invalidMessage: "Invalid apply track metadata response",
    });
  }

  async fetchTrackLyricsCandidates(
    trackId: string,
    options?: TrackLyricsCandidatesRequest,
    signal?: GraceAbortSignal,
  ): Promise<TrackLyricsCandidatesResponse> {
    const branded = TrackId.make(trackId);
    const payload: TrackLyricsCandidatesRequest = options ?? {};
    return this.rpcFirst(
      (client) => client["lyrics.candidates"]({ trackId: branded, ...payload }),
      async () => {
        const { library } = this.clients();
        return this.runWithSignal(
          library.lyricsCandidates({
            params: { id: branded },
            payload,
          }),
          signal,
          {
            label: "Could not fetch lyrics candidates",
            invalidMessage: "Invalid track lyrics candidates response",
          },
        );
      },
      { signal },
    );
  }

  async applyTrackLyrics(
    trackId: string,
    input: ApplyTrackLyricsRequest,
  ): Promise<ApplyTrackLyricsResponse> {
    const branded = TrackId.make(trackId);
    return this.rpcFirst(
      (client) => client["lyrics.apply"]({ trackId: branded, ...input }),
      async () => {
        const { library } = this.clients();
        return this.run(library.applyLyrics({ params: { id: branded }, payload: input }), {
          label: "Could not update lyrics",
          invalidMessage: "Invalid apply track lyrics response",
        });
      },
    );
  }

  async triggerScan(): Promise<ScanSummary> {
    return this.rpcFirst(
      (client) => client["library.scan"](),
      async () => {
        const { system } = this.clients();
        return this.run(system.scan(), { label: "Scan failed" });
      },
      { allowFallbackOnError: false },
    );
  }

  async getCoverUpgradeStatus(): Promise<CoverUpgradeStatus> {
    const { library } = this.clients();
    return this.run(library.coverUpgradeStatus(), {
      label: "Could not load cover art status",
      invalidMessage: "Invalid cover upgrade status response",
    });
  }

  async triggerCoverUpgrade(): Promise<CoverUpgradeStatus> {
    const { library } = this.clients();
    return this.run(library.triggerCoverUpgrade(), {
      label: "Could not start cover art upgrade",
      invalidMessage: "Invalid cover upgrade status response",
    });
  }

  async getFederatedModel(): Promise<FederatedGlobalModelResponse | null> {
    const { playback } = this.clients();
    try {
      return await this.run(playback.federatedModel());
    } catch (error) {
      if (error instanceof GraceHttpError && error.status === 404) return null;
      throw error;
    }
  }

  async submitFederatedModelUpdate(
    update: FederatedModelUpdateInput,
  ): Promise<FederatedGlobalModelResponse | null> {
    const { playback } = this.clients();
    try {
      return await this.run(playback.submitFederatedModelUpdate({ payload: update }));
    } catch (error) {
      if (error instanceof GraceHttpError && error.status === 404) return null;
      throw error;
    }
  }
}

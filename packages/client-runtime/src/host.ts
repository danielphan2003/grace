export type ReplayGainMode = "track" | "album" | "off";

export interface GraceConnectionConfig {
  readonly serverUrl: string;
  readonly token: string;
}

export interface GraceAbortSignal {
  readonly aborted: boolean;
  readonly addEventListener?: (type: "abort", listener: (event?: unknown) => void) => void;
  readonly removeEventListener?: (type: "abort", listener: (event?: unknown) => void) => void;
}

export interface GraceHttpRequestInit {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: string | Uint8Array<ArrayBuffer>;
  readonly signal?: GraceAbortSignal;
}

export interface GraceHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly json: () => Promise<unknown>;
  readonly text: () => Promise<string>;
  readonly arrayBuffer?: () => Promise<ArrayBuffer>;
}

export type GraceFetchFn = (
  input: string,
  init?: GraceHttpRequestInit,
) => Promise<GraceHttpResponse>;

export interface GraceHttpHost {
  readonly getConnection: () => GraceConnectionConfig | null;
  readonly fetch: GraceFetchFn;
}

export interface GraceStorageHost {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
  // Optional key enumeration lets cleanup remove orphaned base chunk and segment keys; hosts
  // without it (Android SharedPreferences) still clean keys derivable from persisted metadata.
  readonly listKeys?: () => ReadonlyArray<string>;
}

export interface GraceAudioTrackRef {
  readonly id: string;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly streamUrl: string;
  readonly coverUrl: string | null;
  readonly authHeader: string | null;
  readonly replayGainDb: number | null;
  readonly replayGainPeak: number | null;
  readonly isFavorite: boolean;
}

export interface GraceAudioSnapshot {
  readonly isPlaying: boolean;
  readonly isBuffering: boolean;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly currentIndex: number;
  readonly activeTrackId: string | null;
  readonly error: string | null;
}

export interface GraceAudioHost {
  readonly setQueue: (
    tracks: ReadonlyArray<GraceAudioTrackRef>,
    startIndex: number,
    startPositionMs: number,
    autoPlay: boolean,
  ) => void;
  readonly updateUpcomingQueue?: (
    tracks: ReadonlyArray<GraceAudioTrackRef>,
    currentIndex: number,
  ) => void;
  readonly seekToIndex?: (index: number, positionMs: number, autoPlay: boolean) => void;
  readonly play: () => void;
  readonly pause: () => void;
  readonly seek: (positionMs: number) => void;
  readonly next: () => void;
  readonly previous: () => void;
  readonly setReplayGainMode: (mode: ReplayGainMode) => void;
  readonly setRepeatMode?: (mode: "off" | "all" | "one") => void;
  readonly updateTrackFavorite?: (trackId: string, favorite: boolean) => void;
  readonly prewarmUrl?: (url: string, authHeader: string) => void;
  /** Remove cached audio when a track switches to a different source. */
  readonly invalidateTrackCache?: (trackId: string) => Promise<void>;
  readonly clearStreamCache?: () => Promise<void>;
  readonly clearAuth?: () => void;
  readonly getSnapshot: () => GraceAudioSnapshot;
  readonly getLiveQueue?: () => ReadonlyArray<GraceAudioTrackRef>;
  readonly subscribe: (listener: (snapshot: GraceAudioSnapshot) => void) => () => void;
  readonly subscribeRemoteCommand?: (
    listener: (
      command: "next" | "previous" | "toggleFavorite" | "volumeNext" | "volumePrevious",
    ) => void,
  ) => () => void;
}

export interface GraceOfflineHost {
  readonly isTrackPinned: (trackId: string) => boolean;
  readonly getLocalAudioUri: (trackId: string) => string | null;
  readonly invalidateLocalAudioUri?: (trackId: string) => void;
  readonly refreshLocalState?: () => void;
  readonly revalidateLocalTrack?: (trackId: string) => void;
  readonly getLocalCoverUri?: (trackId: string) => string | null;
  readonly pinCover?: (trackId: string, url: string, authHeader: string) => Promise<void>;
  readonly getLocalLyrics?: (trackId: string) => string | null;
  readonly saveLocalLyrics?: (trackId: string, json: string) => void;
  readonly pinTrack: (track: GraceAudioTrackRef) => Promise<void>;
  readonly unpinTrack: (trackId: string) => Promise<void>;
  readonly clearAllPins?: () => Promise<void>;
  readonly listPinnedTrackIds: () => ReadonlyArray<string>;
}

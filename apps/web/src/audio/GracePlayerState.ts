import type { Track, TrackId, LibraryStats, ScanSummary, MusicMemory } from "@grace/contracts";
import type {
  OnDemandEntry,
  LyricsDisplayPrefs,
  OfflinePolicy,
  OfflineProgress,
  EnvironmentSummary,
  EnvironmentId,
  EnvironmentFeatures,
  RelayConfig,
} from "@grace/client-runtime";
import type { LyricsDocument, PlaybackMlSettings } from "@grace/contracts";
import type { ShuffleConfig, DomainRepeatMode } from "@grace/domain";
import type { AudioEngineSnapshot } from "./WebAudioEngine.ts";
import type { RemoteEnvCapabilities } from "./webAuth.ts";
type SleepTimerMode = "off" | "end-of-track" | "countdown";
export interface GracePlayerState {
  readonly tracks: ReadonlyArray<Track>;
  readonly onDemand: Readonly<Record<string, OnDemandEntry>>;

  readonly stats: LibraryStats | null;
  readonly isScanning: boolean;
  readonly lastScan: ScanSummary | null;
  readonly queue: ReadonlyArray<Track>;
  readonly queueIndex: number;
  readonly queueSourceLabel: string;
  readonly currentTrack: Track | null;
  readonly favoriteIds: ReadonlySet<TrackId>;
  readonly favoriteAddedAtMs: ReadonlyMap<TrackId, number>;
  readonly recentTrackIds: ReadonlyArray<TrackId>;
  readonly memories: ReadonlyArray<MusicMemory>;
  readonly lyrics: LyricsDocument | null;
  readonly lyricsStatus: "idle" | "loading" | "ready" | "absent" | "error";
  readonly lyricsOffsetMs: number;
  readonly lyricsPrefs: LyricsDisplayPrefs;
  /** Snapshot captured on non-position audio transitions; live UI reads PlaybackClock instead. */
  readonly audio: AudioEngineSnapshot;
  readonly shuffle: boolean;
  readonly shuffleBypassedTiering: boolean;
  readonly shuffleConfig: ShuffleConfig;
  readonly mlSettings: PlaybackMlSettings;
  readonly telemetryRevision: number;
  readonly repeatMode: DomainRepeatMode;
  readonly sleepTimerMode: SleepTimerMode;
  readonly sleepTimerMinutes: number | null;
  readonly sleepDeadlineMs: number | null;
  readonly pinned: ReadonlySet<TrackId>;
  readonly pinning: ReadonlySet<TrackId>;
  readonly cachedTrackCount: number;
  readonly cachedBytes: number;
  readonly cachedTrackIds: ReadonlySet<TrackId>;
  readonly cacheStorageMode: "opfs" | "memory";
  readonly wsStatus: "connecting" | "live" | "offline";
  readonly statusMessage: string | null;
  readonly cellularLossless: boolean;
  readonly offlinePolicy: OfflinePolicy;
  readonly offlineProgress: OfflineProgress;
  readonly searchIndex: ReadonlyMap<TrackId, string>;
  readonly localTrackCount: number;
  readonly remoteStatus: "unlinked" | "connecting" | "connected" | "auth_error";
  readonly remoteName: string | null;
  readonly remoteServerUrl: string;
  readonly remoteCapabilities: RemoteEnvCapabilities;
  readonly environments: ReadonlyArray<EnvironmentSummary>;
  readonly environmentFilter: "all" | EnvironmentId;
  readonly effectiveCapabilities: EnvironmentFeatures;
  readonly trackEnvironments: ReadonlyMap<TrackId, EnvironmentId>;
  readonly unavailableTrackIds: ReadonlySet<TrackId>;
  readonly pairingSession: {
    readonly serverUrl: string;
    readonly code: string;
    readonly secret: string;
    readonly expiresAtMs: number;
    readonly relay?: RelayConfig;
  } | null;
}

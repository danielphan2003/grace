export type Environment = "server" | "desktop" | "mobile" | "web";
export type Capability = "search" | "stream" | "download" | "lossless" | "p2p" | "recognize";
export interface MusicProvider {
  readonly id: string;
  readonly name: string;
  readonly capabilities: readonly Capability[];
  readonly supportedEnvironments: readonly Environment[];
  health(): { readonly state: string; readonly [key: string]: unknown };
}

export class ProviderRegistry {
  readonly active: readonly MusicProvider[];

  constructor(environment: Environment, providers: readonly MusicProvider[]) {
    this.active = providers.filter((provider) =>
      provider.supportedEnvironments.includes(environment),
    );
  }

  status() {
    return this.active.map((provider) => ({
      id: provider.id,
      name: provider.name,
      capabilities: provider.capabilities,
      supportedEnvironments: provider.supportedEnvironments,
      health: provider.health(),
    }));
  }
}

export interface RecognizedSong {
  readonly title: string;
  readonly artist: string;
  readonly album?: string;
  readonly durationMs?: number;
  readonly artworkUrl?: string;
  readonly isrc?: string;
  readonly confidence?: number;
  readonly providerId: string;
  readonly externalId?: string;
}

export interface SongRecognitionProvider extends MusicProvider {
  recognize(clip: Uint8Array, mime: string): Promise<RecognizedSong | null>;
}

export {
  ShazamProvider,
  AcrCloudProvider,
  AuddProvider,
  AcoustIdProvider,
  RemoteRecognitionProvider,
  type RemoteRecognitionCredentials,
  RecognitionRateLimitedError,
  RecognitionService,
  supportsAudio,
} from "./Recognition.ts";

export type Environment = "server" | "desktop" | "mobile" | "web";
export type Capability = "search" | "stream" | "download" | "lossless" | "p2p";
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

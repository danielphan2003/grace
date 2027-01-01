import type { ArtistDiscographyRelease } from "@grace/contracts";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { createSheetStackNavigator } from "./createSheetStackNavigator.tsx";

export type PlayerTab = "cover" | "queue" | "lyrics";
export type DiscographyFilter = "all" | "library" | "album" | "ep";

export type RootStackParamList = {
  Library: undefined;
  Search: { readonly initialQuery?: string } | undefined;
  SearchHistory: undefined;
  PlaybackHistory: undefined;
  AlbumDetail: { readonly album: string; readonly artist: string; readonly seedTrackId: string };
  ArtistDetail: { readonly artist: string };
  ArtistChooser: { readonly artists: ReadonlyArray<string> };
  ArtistDiscography: {
    readonly artist: string;
    readonly initialFilter?: DiscographyFilter;
    readonly releases?: ReadonlyArray<ArtistDiscographyRelease>;
  };
  MemoryDetail: { readonly memoryId: string };
  Settings: undefined;
  SettingsEnvironments: undefined;
  SettingsProviders: undefined;
  AddEnvironment: undefined;
  SettingsPlayback: undefined;
  SettingsNowPlaying: undefined;
  SettingsIntelligence: undefined;
  SettingsLyrics: undefined;
  SettingsAppearance: undefined;
  PlaybackSettings: undefined;
  OfflinePolicy: undefined;
  ListeningStats: undefined;
  PairDevice: { readonly envId?: string } | undefined;
  SaveMemory: { readonly trackId: string };
  AudioSource: { readonly trackId: string };
  RefetchMetadata: { readonly trackId: string };
  LyricsSearch: { readonly trackId: string };
};

export type RootNavigationProp = StackNavigationProp<RootStackParamList>;

export const RootStack = createSheetStackNavigator<RootStackParamList>();

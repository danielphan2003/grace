import type { StackNavigationProp } from "nitro-ui-navigation";
import { createSheetStackNavigator } from "./createSheetStackNavigator.tsx";

export type PlayerTab = "cover" | "queue" | "lyrics";

export type RootStackParamList = {
  Library: undefined;
  Search: { readonly initialQuery?: string } | undefined;
  AlbumDetail: { readonly album: string; readonly artist: string; readonly seedTrackId: string };
  ArtistDetail: { readonly artist: string };
  MemoryDetail: { readonly memoryId: string };
  Settings: undefined;
  SettingsPlayback: undefined;
  SettingsLyrics: undefined;
  SettingsAppearance: undefined;
  PlaybackSettings: undefined;
  OfflinePolicy: undefined;
  ListeningStats: undefined;
  PairDevice: undefined;
  SaveMemory: { readonly trackId: string };
  AudioSource: { readonly trackId: string };
};

export type RootNavigationProp = StackNavigationProp<RootStackParamList>;

export const RootStack = createSheetStackNavigator<RootStackParamList>();

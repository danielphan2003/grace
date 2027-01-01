import { memo, useCallback, type ComponentRef, useEffect, useRef, useState } from "react";
import { NavigationContainer } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { AlbumDetailScreen } from "./features/library/AlbumDetailScreen.tsx";
import { ArtistChooserScreen } from "./features/library/ArtistChooserScreen.tsx";
import { ArtistDetailScreen } from "./features/library/ArtistDetailScreen.tsx";
import { ArtistDiscographyScreen } from "./features/library/ArtistDiscographyScreen.tsx";
import { buildAlbumSharedKey } from "./features/library/libraryList.logic.ts";
import { LibraryScreen } from "./features/library/LibraryScreen.tsx";
import { PlaybackHistoryScreen, SearchHistoryScreen } from "./features/library/HistoryScreens.tsx";
import { MemoryDetailScreen } from "./features/library/MemoryDetailScreen.tsx";
import { SearchScreen } from "./features/library/SearchScreen.tsx";
import { PairingScreen } from "./features/pairing/PairingScreen.tsx";
import { WelcomeScreen } from "./features/pairing/WelcomeScreen.tsx";
import { ExpandablePlayer } from "./features/player/ExpandablePlayer.tsx";
import { AppearanceScreen } from "./features/settings/AppearanceScreen.tsx";
import { AudioSourceSheet } from "./features/settings/AudioSourceSheet.tsx";
import { EnvironmentsScreen } from "./features/settings/EnvironmentsScreen.tsx";
import { ListeningStatsSheet } from "./features/settings/ListeningStatsSheet.tsx";
import { LyricsSettingsContent } from "./features/settings/LyricsSettingsContent.tsx";
import { OfflinePolicySheet } from "./features/settings/OfflinePolicySheet.tsx";
import { PairDeviceSheet } from "./features/settings/PairDeviceSheet.tsx";
import {
  IntelligenceSettingsContent,
  NowPlayingSettingsContent,
  PlaybackSettingsContent,
} from "./features/settings/PlaybackSettingsContent.tsx";
import { PlaybackSheet } from "./features/settings/PlaybackSheet.tsx";
import { ProvidersScreen } from "./features/settings/ProvidersScreen.tsx";
import { LyricsSearchSheet } from "./features/settings/LyricsSearchSheet.tsx";
import { RefetchMetadataSheet } from "./features/settings/RefetchMetadataSheet.tsx";
import { SaveMemorySheet } from "./features/settings/SaveMemorySheet.tsx";
import { SettingsScreen } from "./features/settings/SettingsScreen.tsx";
import { createSheetStackNavigator } from "./navigation/createSheetStackNavigator.tsx";
import { RootStack } from "./navigation/routes.ts";
import { AppPrefsProvider, useAppPrefs } from "./state/appPrefs.tsx";
import {
  consumePendingDeepLink,
  setLocalModeDismissed,
  useActiveArtworkHue,
  useGraceSelector,
  useLocalModeDismissed,
  usePendingDeepLink,
} from "./state/graceStore.ts";
import { GraceGlassScope } from "./ui/GraceGlass.ts";
import { type NativeViewHandle } from "./ui/Motion.ts";
import { ScrollPage } from "./ui/ScrollPage.tsx";
import { ThemeProvider, useTheme, useWindowSize } from "./ui/theme.ts";

function sheetDetentFor(targetDp: number, windowHeight: number, maxFraction: number): number {
  const usable = Math.max(540, windowHeight - 36);
  const fraction = targetDp / usable;
  return Math.round(Math.min(maxFraction, Math.max(0.42, fraction)) * 100) / 100;
}

const ConnectedNavigator = memo(function ConnectedNavigator() {
  const theme = useTheme();
  const windowSize = useWindowSize();
  const navRef = useRef<ComponentRef<typeof NavigationContainer> | null>(null);
  const navHostRef = useRef<NativeViewHandle | null>(null);
  const collapsePlayerRef = useRef<(() => void) | null>(null);
  const [navReady, setNavReady] = useState(false);
  const pendingDeepLink = usePendingDeepLink();
  const handlePlayerOpaqueChange = useCallback((opaque: boolean) => {
    navHostRef.current?.setHidden(opaque);
  }, []);
  const navigateTo = (name: string, params?: Record<string, unknown>) => {
    navRef.current?.navigate(name, params);
  };
  const [activeRouteName, setActiveRouteName] = useState<string>("Library");

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- dispatches queued Android intent deep links into the imperative NavigationContainer router once mounted
  useEffect(() => {
    if (!navReady || !pendingDeepLink) return;
    const nav = navRef.current;
    if (!nav || !nav.isReady()) return;
    consumePendingDeepLink(pendingDeepLink);
    collapsePlayerRef.current?.();
    if (pendingDeepLink.kind === "memory") {
      nav.navigate("MemoryDetail", { memoryId: pendingDeepLink.memoryId });
    } else if (pendingDeepLink.kind === "search") {
      nav.navigate("Search", { initialQuery: pendingDeepLink.initialQuery });
    }
  }, [navReady, pendingDeepLink]);

  const showMiniPlayer =
    activeRouteName === "Library" ||
    activeRouteName === "Search" ||
    activeRouteName === "SearchHistory" ||
    activeRouteName === "PlaybackHistory" ||
    activeRouteName === "AlbumDetail" ||
    activeRouteName === "ArtistDetail" ||
    activeRouteName === "ArtistChooser" ||
    activeRouteName === "ArtistDiscography" ||
    activeRouteName === "MemoryDetail";

  const playbackDetent = sheetDetentFor(740, windowSize.height, 0.9);
  const memoryDetent = sheetDetentFor(470, windowSize.height, 0.84);
  const audioSourceDetent = sheetDetentFor(560, windowSize.height, 0.86);
  const refetchMetadataDetent = sheetDetentFor(640, windowSize.height, 0.9);
  const lyricsSearchDetent = sheetDetentFor(620, windowSize.height, 0.88);

  return (
    <GraceGlassScope
      includeParent={false}
      layout={{ flex: 1 }}
      style={{ background: theme.screen }}
    >
      <View ref={navHostRef} layout={{ flex: 1 }}>
        <NavigationContainer
          ref={navRef}
          onReady={() => {
            setNavReady(true);
          }}
          onStateChange={() => {
            const current = navRef.current?.getCurrentRoute()?.name;
            if (current) setActiveRouteName(current);
          }}
        >
          <RootStack.Navigator
            initialRouteName="Library"
            screenOptions={{
              headerTintColor: theme.foreground,
            }}
          >
            <RootStack.Screen name="Library" options={{ headerShown: true, title: "Library" }}>
              {({ navigation }) => <LibraryScreen navigation={navigation} />}
            </RootStack.Screen>

            <RootStack.Screen name="Search" options={{ headerShown: false, title: "Search" }}>
              {({ navigation, route }) => (
                <SearchScreen navigation={navigation} initialQuery={route.params?.initialQuery} />
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="SearchHistory"
              options={{ headerShown: true, title: "Search history" }}
            >
              {({ navigation }) => <SearchHistoryScreen navigation={navigation} />}
            </RootStack.Screen>

            <RootStack.Screen
              name="PlaybackHistory"
              options={{ headerShown: true, title: "Playback history" }}
            >
              {({ navigation }) => <PlaybackHistoryScreen navigation={navigation} />}
            </RootStack.Screen>

            <RootStack.Screen
              name="AlbumDetail"
              options={({ route }) => ({
                headerShown: false,
                title: route.params.album,
                sharedElementId: buildAlbumSharedKey(route.params.album, route.params.artist),
              })}
            >
              {({ navigation, route }) => (
                <AlbumDetailScreen
                  navigation={navigation}
                  album={route.params.album}
                  artist={route.params.artist}
                  seedTrackId={route.params.seedTrackId}
                />
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="ArtistDetail"
              options={({ route }) => ({
                headerShown: false,
                title: route.params.artist,
              })}
            >
              {({ navigation, route }) => (
                <ArtistDetailScreen navigation={navigation} artist={route.params.artist} />
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="ArtistChooser"
              options={{ headerShown: true, title: "Artists" }}
            >
              {({ navigation, route }) => (
                <ArtistChooserScreen navigation={navigation} artists={route.params.artists} />
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="ArtistDiscography"
              options={({ route }) => ({
                headerShown: false,
                title: route.params.artist,
              })}
            >
              {({ navigation, route }) => (
                <ArtistDiscographyScreen
                  navigation={navigation}
                  artist={route.params.artist}
                  initialFilter={route.params.initialFilter}
                  releases={route.params.releases}
                />
              )}
            </RootStack.Screen>

            <RootStack.Screen name="MemoryDetail" options={{ headerShown: true, title: "Memory" }}>
              {({ navigation, route }) => (
                <MemoryDetailScreen navigation={navigation} memoryId={route.params.memoryId} />
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="Settings"
              options={{ presentation: "card", headerShown: true, title: "Settings" }}
            >
              {({ navigation }) => <SettingsScreen navigation={navigation} />}
            </RootStack.Screen>

            <RootStack.Screen
              name="SettingsEnvironments"
              options={{ presentation: "card", headerShown: true, title: "Environments" }}
            >
              {({ navigation }) => <EnvironmentsScreen navigation={navigation} />}
            </RootStack.Screen>

            <RootStack.Screen
              name="SettingsProviders"
              options={{ presentation: "card", headerShown: true, title: "Song recognition" }}
            >
              {() => <ProvidersScreen />}
            </RootStack.Screen>

            <RootStack.Screen
              name="AddEnvironment"
              options={{ presentation: "card", headerShown: true, title: "Add environment" }}
            >
              {({ navigation }) => (
                <PairingScreen mode="add" onComplete={() => navigation.goBack()} />
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="SettingsPlayback"
              options={{ presentation: "card", headerShown: true, title: "Playback" }}
            >
              {() => (
                <ScrollPage>
                  <PlaybackSettingsContent />
                </ScrollPage>
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="SettingsNowPlaying"
              options={{ presentation: "card", headerShown: true, title: "Now Playing" }}
            >
              {() => (
                <ScrollPage>
                  <NowPlayingSettingsContent />
                </ScrollPage>
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="SettingsIntelligence"
              options={{ presentation: "card", headerShown: true, title: "Intelligence" }}
            >
              {() => (
                <ScrollPage>
                  <IntelligenceSettingsContent />
                </ScrollPage>
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="SettingsLyrics"
              options={{ presentation: "card", headerShown: true, title: "Lyrics" }}
            >
              {() => (
                <ScrollPage>
                  <LyricsSettingsContent />
                </ScrollPage>
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="SettingsAppearance"
              options={{ presentation: "card", headerShown: true, title: "Appearance" }}
            >
              {() => <AppearanceScreen />}
            </RootStack.Screen>

            <RootStack.Screen
              name="OfflinePolicy"
              options={{ presentation: "card", headerShown: true, title: "Downloads & Storage" }}
            >
              {() => <OfflinePolicySheet />}
            </RootStack.Screen>

            <RootStack.Screen
              name="ListeningStats"
              options={{ presentation: "card", headerShown: true, title: "Listening stats" }}
            >
              {({ navigation }) => <ListeningStatsSheet navigation={navigation} />}
            </RootStack.Screen>

            <RootStack.Screen
              name="PairDevice"
              options={{ presentation: "card", headerShown: true, title: "Pair another device" }}
            >
              {({ route }) => <PairDeviceSheet envId={route.params?.envId} />}
            </RootStack.Screen>

            <RootStack.Screen
              name="PlaybackSettings"
              options={{
                presentation: "formSheet",
                sheetDetents: [playbackDetent],
                headerShown: false,
                title: "Playback & Now Playing",
              }}
            >
              {({ navigation }) => <PlaybackSheet navigation={navigation} />}
            </RootStack.Screen>

            <RootStack.Screen
              name="SaveMemory"
              options={{
                presentation: "formSheet",
                sheetDetents: [memoryDetent],
                headerShown: false,
                title: "Save memory",
              }}
            >
              {({ navigation, route }) => (
                <SaveMemorySheet navigation={navigation} trackId={route.params.trackId} />
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="AudioSource"
              options={{
                presentation: "formSheet",
                sheetDetents: [audioSourceDetent],
                headerShown: false,
                title: "Audio source",
              }}
            >
              {({ navigation, route }) => (
                <AudioSourceSheet navigation={navigation} trackId={route.params.trackId} />
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="RefetchMetadata"
              options={{
                presentation: "formSheet",
                sheetDetents: [refetchMetadataDetent],
                headerShown: false,
                title: "Refetch song info",
              }}
            >
              {({ navigation, route }) => (
                <RefetchMetadataSheet navigation={navigation} trackId={route.params.trackId} />
              )}
            </RootStack.Screen>

            <RootStack.Screen
              name="LyricsSearch"
              options={{
                presentation: "formSheet",
                sheetDetents: [lyricsSearchDetent],
                headerShown: false,
                title: "Search lyrics",
              }}
            >
              {({ navigation, route }) => (
                <LyricsSearchSheet navigation={navigation} trackId={route.params.trackId} />
              )}
            </RootStack.Screen>
          </RootStack.Navigator>
        </NavigationContainer>
      </View>

      <ExpandablePlayer
        miniHidden={!showMiniPlayer}
        collapseRef={collapsePlayerRef}
        onOpaqueCoverChange={handlePlayerOpaqueChange}
        onNavigateAlbum={(album, artist, seedTrackId) => {
          navigateTo("AlbumDetail", { album, artist, seedTrackId });
        }}
        onNavigateArtist={(artist, artists) => {
          if (artists !== undefined && artists.length > 1) {
            navigateTo("ArtistChooser", { artists });
          } else {
            navigateTo("ArtistDetail", { artist: artists?.[0] ?? artist });
          }
        }}
        onOpenPlaybackSettings={() => {
          navigateTo("PlaybackSettings");
        }}
        onOpenSaveMemory={(trackId) => {
          navigateTo("SaveMemory", { trackId });
        }}
        onOpenAudioSource={(trackId) => {
          navigateTo("AudioSource", { trackId });
        }}
        onOpenRefetchMetadata={(trackId) => {
          navigateTo("RefetchMetadata", { trackId });
        }}
        onOpenLyricsSearch={(trackId) => {
          navigateTo("LyricsSearch", { trackId });
        }}
      />
    </GraceGlassScope>
  );
});

type OnboardingStackParamList = {
  Welcome: undefined;
  ConnectServer: undefined;
};

const OnboardingStack = createSheetStackNavigator<OnboardingStackParamList>();

const OnboardingNavigator = memo(function OnboardingNavigator() {
  const theme = useTheme();
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationContainer>
        <OnboardingStack.Navigator
          initialRouteName="Welcome"
          screenOptions={{
            headerTintColor: theme.foreground,
          }}
        >
          <OnboardingStack.Screen name="Welcome" options={{ headerShown: false, title: "Welcome" }}>
            {({ navigation }) => (
              <WelcomeScreen
                onConnect={() => navigation.navigate("ConnectServer")}
                onUseLocal={() => setLocalModeDismissed(true)}
              />
            )}
          </OnboardingStack.Screen>
          <OnboardingStack.Screen
            name="ConnectServer"
            options={{ presentation: "card", headerShown: true, title: "Connect to a server" }}
          >
            {() => <PairingScreen mode="onboarding" />}
          </OnboardingStack.Screen>
        </OnboardingStack.Navigator>
      </NavigationContainer>
    </View>
  );
});

function AppShell() {
  const hasLibrary = useGraceSelector((s) => s.connected || s.localTrackCount > 0);
  const localModeDismissed = useLocalModeDismissed();
  const { appearance } = useAppPrefs();
  const artworkHue = useActiveArtworkHue();
  const showApp = hasLibrary || localModeDismissed;

  return (
    <ThemeProvider appearance={appearance} artworkHue={artworkHue}>
      {showApp ? <ConnectedNavigator /> : <OnboardingNavigator />}
    </ThemeProvider>
  );
}

export function App() {
  return (
    <AppPrefsProvider>
      <AppShell />
    </AppPrefsProvider>
  );
}

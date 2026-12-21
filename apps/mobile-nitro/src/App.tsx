import { type ComponentRef, useRef, useState } from "react";
import { NavigationContainer } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { AlbumDetailScreen } from "./features/library/AlbumDetailScreen.tsx";
import { ArtistDetailScreen } from "./features/library/ArtistDetailScreen.tsx";
import { LibraryScreen } from "./features/library/LibraryScreen.tsx";
import { MemoryDetailScreen } from "./features/library/MemoryDetailScreen.tsx";
import { PairingScreen } from "./features/pairing/PairingScreen.tsx";
import { MiniPlayerBar } from "./features/player/MiniPlayerBar.tsx";
import { PlayerSheet } from "./features/player/PlayerSheet.tsx";
import { ListeningStatsSheet } from "./features/settings/ListeningStatsSheet.tsx";
import { OfflinePolicySheet } from "./features/settings/OfflinePolicySheet.tsx";
import { PairDeviceSheet } from "./features/settings/PairDeviceSheet.tsx";
import { PlaybackSheet } from "./features/settings/PlaybackSheet.tsx";
import { SaveMemorySheet } from "./features/settings/SaveMemorySheet.tsx";
import { RootStack } from "./navigation/routes.ts";
import { AppPrefsProvider, useAppPrefs } from "./state/appPrefs.tsx";
import { useGraceState } from "./state/graceStore.ts";
import { ThemeProvider, useTheme } from "./ui/theme.ts";

function ConnectedNavigator() {
  const theme = useTheme();
  const navRef = useRef<ComponentRef<typeof NavigationContainer> | null>(null);
  const [activeRouteName, setActiveRouteName] = useState<string>("Library");

  const showMiniPlayer =
    activeRouteName === "Library" ||
    activeRouteName === "AlbumDetail" ||
    activeRouteName === "ArtistDetail" ||
    activeRouteName === "MemoryDetail";

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationContainer
        ref={navRef}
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
          <RootStack.Screen name="Library" options={{ headerShown: false, title: "Grace" }}>
            {({ navigation }) => <LibraryScreen navigation={navigation} />}
          </RootStack.Screen>

          <RootStack.Screen
            name="AlbumDetail"
            options={({ route }) => ({
              headerShown: true,
              title: route.params.album,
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
              headerShown: true,
              title: route.params.artist,
            })}
          >
            {({ navigation, route }) => (
              <ArtistDetailScreen navigation={navigation} artist={route.params.artist} />
            )}
          </RootStack.Screen>

          <RootStack.Screen name="MemoryDetail" options={{ headerShown: true, title: "Memory" }}>
            {({ navigation, route }) => (
              <MemoryDetailScreen navigation={navigation} memoryId={route.params.memoryId} />
            )}
          </RootStack.Screen>

          <RootStack.Screen
            name="Player"
            options={{
              presentation: "pageSheet",
              sheetDetents: [1],
              headerShown: false,
              title: "Now playing",
            }}
          >
            {({ navigation, route }) => (
              <PlayerSheet navigation={navigation} initialTab={route.params?.initialTab} />
            )}
          </RootStack.Screen>

          <RootStack.Screen
            name="PlaybackSettings"
            options={{
              presentation: "formSheet",
              sheetDetents: [0.88],
              headerShown: true,
              title: "Settings",
            }}
          >
            {({ navigation }) => <PlaybackSheet navigation={navigation} />}
          </RootStack.Screen>

          <RootStack.Screen
            name="OfflinePolicy"
            options={{
              presentation: "formSheet",
              sheetDetents: [0.75],
              headerShown: true,
              title: "Offline downloads",
            }}
          >
            {() => <OfflinePolicySheet />}
          </RootStack.Screen>

          <RootStack.Screen
            name="ListeningStats"
            options={{
              presentation: "formSheet",
              sheetDetents: [0.8],
              headerShown: true,
              title: "Listening stats",
            }}
          >
            {() => <ListeningStatsSheet />}
          </RootStack.Screen>

          <RootStack.Screen
            name="PairDevice"
            options={{
              presentation: "formSheet",
              sheetDetents: [0.85],
              headerShown: true,
              title: "Pair device",
            }}
          >
            {() => <PairDeviceSheet />}
          </RootStack.Screen>

          <RootStack.Screen
            name="SaveMemory"
            options={{
              presentation: "formSheet",
              sheetDetents: [0.72],
              headerShown: true,
              title: "Save memory",
            }}
          >
            {({ navigation, route }) => (
              <SaveMemorySheet navigation={navigation} trackId={route.params.trackId} />
            )}
          </RootStack.Screen>
        </RootStack.Navigator>
      </NavigationContainer>

      {showMiniPlayer ? (
        <MiniPlayerBar
          onOpenPlayer={() => {
            navRef.current?.navigate("Player" as never);
          }}
        />
      ) : null}
    </View>
  );
}

function AppShell() {
  const state = useGraceState();
  const { appearance } = useAppPrefs();

  return (
    <ThemeProvider appearance={appearance}>
      {state.connected ? <ConnectedNavigator /> : <PairingScreen />}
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

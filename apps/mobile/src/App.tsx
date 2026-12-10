import "../global.css";

import { DMSans_400Regular, DMSans_500Medium, DMSans_700Bold } from "@expo-google-fonts/dm-sans";
import { useFonts } from "expo-font";
import {
  getNativeThemeTokens,
  getUniwindThemeName,
  type GraceResolvedAppearance,
} from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import {
  DefaultTheme,
  NavigationContainer,
  useNavigationContainerRef,
} from "@react-navigation/native";
import * as SplashScreen from "expo-splash-screen";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useState, useSyncExternalStore } from "react";
import { AppState, Linking, StatusBar, useColorScheme } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { Uniwind } from "uniwind";

import { buildLibraryIndex } from "./lib/library.ts";
import { GraceAppProvider } from "./navigation/GraceAppContext.tsx";
import { RootNavigator } from "./navigation/RootNavigator.tsx";
import type { GraceRootStackParamList } from "./navigation/types.ts";
import { getMobileGraceController } from "./runtime/nativeController.ts";

const isGraceAuthCallbackOrPair = (url: string): boolean =>
  url.startsWith("grace://auth/callback") || url.startsWith("grace://pair");

function GraceMobileShell() {
  const controller = getMobileGraceController();
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const insets = useSafeAreaInsets();
  const systemScheme = useColorScheme();
  const navigationRef = useNavigationContainerRef<GraceRootStackParamList>();

  const [fontsLoaded, fontError] = useFonts({
    DMSans_400Regular,
    DMSans_500Medium,
    DMSans_700Bold,
  });

  const [currentRouteName, setCurrentRouteName] = useState<keyof GraceRootStackParamList>("Home");
  const [queueOpen, setQueueOpen] = useState(false);
  const [dspOpen, setDspOpen] = useState(false);
  const [speedOpen, setSpeedOpen] = useState(false);
  const [sleepTimerOpen, setSleepTimerOpen] = useState(false);
  const [actionTrack, setActionTrack] = useState<Track | null>(null);

  const resolvedAppearance: GraceResolvedAppearance =
    state.appearanceMode === "system"
      ? systemScheme === "light"
        ? "light"
        : "dark"
      : state.appearanceMode;

  const uniwindThemeName = getUniwindThemeName(state.themeId, resolvedAppearance);
  const tokens = getNativeThemeTokens(state.themeId, resolvedAppearance);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- hides native splash screen once DM Sans fonts finish loading
  useEffect(() => {
    if (fontsLoaded || fontError !== null) {
      void SplashScreen.hideAsync();
    }
  }, [fontError, fontsLoaded]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- applies resolved theme to Uniwind stylesheet runtime and Android system bars
  useEffect(() => {
    Uniwind.setTheme(uniwindThemeName);
    controller.setSystemBarsStyle(resolvedAppearance === "dark");
  }, [controller, resolvedAppearance, uniwindThemeName]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes to AppState foreground/background transitions for live WebSocket sync
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      controller.handleAppStateChange(nextState);
    });
    return () => subscription.remove();
  }, [controller]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes to deep links for PKCE Authelia callback and pairing URLs
  useEffect(() => {
    const handleUrl = (url: string | null | undefined) => {
      if (url === null || url === undefined) return;
      if (isGraceAuthCallbackOrPair(url)) {
        void controller.completeAuthCallbackUrl(url);
      }
    };
    void Linking.getInitialURL().then(handleUrl);
    const subscription = Linking.addEventListener("url", (event) => handleUrl(event.url));
    return () => subscription.remove();
  }, [controller]);

  if (!fontsLoaded && fontError === null) {
    return null;
  }

  const openAutheliaSignIn = async () => {
    try {
      const req = await controller.createPkceLoginRequest();
      const result = await WebBrowser.openAuthSessionAsync(req.url, "grace://auth/callback");
      if (result.type === "success") {
        await controller.completeAuthCallbackUrl(result.url);
      }
    } catch {
      // Auth session errors surface through controller status messages or cancellation.
    }
  };

  const libraryIndex = buildLibraryIndex(
    state.tracks,
    state.favoriteIds,
    state.cachedTrackIds,
    state.pinnedTrackIds,
  );

  const navTheme = {
    ...DefaultTheme,
    dark: resolvedAppearance === "dark",
    colors: {
      ...DefaultTheme.colors,
      primary: tokens.accent,
      background: tokens.canvas,
      card: tokens.elevated,
      text: tokens.ink,
      border: tokens.border,
      notification: tokens.accent,
    },
  };

  return (
    <GraceAppProvider
      value={{
        controller,
        state,
        tokens,
        resolvedAppearance,
        insets,
        albums: libraryIndex.albums,
        artists: libraryIndex.artists,
        albumMap: libraryIndex.albumMap,
        artistMap: libraryIndex.artistMap,
        favoriteTracks: libraryIndex.favoriteTracks,
        offlineTracks: libraryIndex.offlineTracks,
        openAutheliaSignIn,
        openTrackActions: (track) => setActionTrack(track),
        openQueue: () => setQueueOpen(true),
        openDsp: () => setDspOpen(true),
        openSleepTimer: () => setSleepTimerOpen(true),
        openSpeedSheet: () => setSpeedOpen(true),
      }}
    >
      <StatusBar
        barStyle={
          currentRouteName === "NowPlaying" || resolvedAppearance === "dark"
            ? "light-content"
            : "dark-content"
        }
      />

      <NavigationContainer
        ref={navigationRef}
        theme={navTheme}
        onReady={() => {
          const name = navigationRef.getCurrentRoute()?.name;
          if (name !== undefined) {
            setCurrentRouteName(name as keyof GraceRootStackParamList);
          }
        }}
        onStateChange={() => {
          const name = navigationRef.getCurrentRoute()?.name;
          if (name !== undefined) {
            setCurrentRouteName(name as keyof GraceRootStackParamList);
          }
        }}
      >
        <RootNavigator
          navigationRef={navigationRef}
          currentRouteName={currentRouteName}
          queueOpen={queueOpen}
          dspOpen={dspOpen}
          speedOpen={speedOpen}
          sleepTimerOpen={sleepTimerOpen}
          actionTrack={actionTrack}
          onCloseQueue={() => setQueueOpen(false)}
          onCloseDsp={() => setDspOpen(false)}
          onCloseSpeed={() => setSpeedOpen(false)}
          onCloseSleepTimer={() => setSleepTimerOpen(false)}
          onCloseActionTrack={() => setActionTrack(null)}
        />
      </NavigationContainer>
    </GraceAppProvider>
  );
}

export function App() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <GraceMobileShell />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

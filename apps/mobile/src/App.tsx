import "../global.css";

import { DMSans_400Regular, DMSans_500Medium, DMSans_700Bold } from "@expo-google-fonts/dm-sans";
import {
  buildSongTintedThemeTokens,
  getNativeThemeTokens,
  getUniwindThemeName,
  type GraceResolvedAppearance,
  tokensToUniwindVariables,
} from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import {
  DefaultTheme,
  NavigationContainer,
  useNavigationContainerRef,
} from "@react-navigation/native";
import { useFonts } from "expo-font";
import * as SplashScreen from "expo-splash-screen";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Linking, StatusBar, useColorScheme } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { useSharedValue, withSpring } from "react-native-reanimated";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { Uniwind } from "uniwind";

import { buildLibraryIndex } from "./lib/library.ts";
import { GraceAppProvider } from "./navigation/GraceAppContext.tsx";
import { PredictiveBackProvider } from "./navigation/PredictiveBackScene.tsx";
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
  const [speedOpen, setSpeedOpen] = useState(false);
  const [sleepTimerOpen, setSleepTimerOpen] = useState(false);
  const [lyricsOffsetOpen, setLyricsOffsetOpen] = useState(false);
  const [actionTrackState, setActionTrackState] = useState<{
    readonly track: Track;
    readonly fromNowPlaying: boolean;
  } | null>(null);

  const backProgress = useSharedValue(0);
  const backEdge = useSharedValue(0);
  const overlayCloseRef = useRef<(() => boolean) | null>(null);

  overlayCloseRef.current = () => {
    if (actionTrackState !== null) {
      setActionTrackState(null);
      return true;
    }
    if (lyricsOffsetOpen) {
      setLyricsOffsetOpen(false);
      return true;
    }
    if (speedOpen) {
      setSpeedOpen(false);
      return true;
    }
    if (sleepTimerOpen) {
      setSleepTimerOpen(false);
      return true;
    }
    return false;
  };

  const resolvedAppearance: GraceResolvedAppearance =
    state.appearanceMode === "system"
      ? systemScheme === "light"
        ? "light"
        : "dark"
      : state.appearanceMode;

  const baseTokens =
    state.themeId === "material-you"
      ? (state.materialYouPalettes?.[resolvedAppearance] ??
        getNativeThemeTokens("t3-code", resolvedAppearance))
      : getNativeThemeTokens(state.themeId, resolvedAppearance);

  const usesSongTint = state.matchSongColors && state.songPalette !== null;
  const usesDynamicTheme = state.themeId === "material-you" || usesSongTint;

  const tokens =
    usesSongTint && state.songPalette !== null
      ? buildSongTintedThemeTokens(baseTokens, state.songPalette, resolvedAppearance)
      : baseTokens;

  const uniwindThemeName =
    state.themeId === "material-you" || usesSongTint
      ? (`dynamic-${resolvedAppearance}` as const)
      : getUniwindThemeName(state.themeId, resolvedAppearance);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- hides native splash screen once DM Sans fonts finish loading
  useEffect(() => {
    if (fontsLoaded || fontError !== null) {
      void SplashScreen.hideAsync();
    }
  }, [fontError, fontsLoaded]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- applies static or dynamic Material You / per-song theme to Uniwind and system bars
  useEffect(() => {
    if (usesDynamicTheme) {
      const groupedCard = resolvedAppearance === "dark" ? tokens.card : tokens.surface;
      Uniwind.updateCSSVariables(uniwindThemeName, tokensToUniwindVariables(tokens, groupedCard));
    }
    Uniwind.setTheme(uniwindThemeName);
    controller.setSystemBarsStyle(
      currentRouteName === "NowPlaying" || resolvedAppearance === "dark",
    );
  }, [
    controller,
    currentRouteName,
    resolvedAppearance,
    tokens,
    uniwindThemeName,
    usesDynamicTheme,
  ]);

  const hasOpenOverlay =
    speedOpen || sleepTimerOpen || lyricsOffsetOpen || actionTrackState !== null;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- syncs native Android predictive back mode with active navigation screen and overlays
  useEffect(() => {
    if (hasOpenOverlay || currentRouteName === "NowPlaying") {
      controller.setPredictiveBackMode("none");
    } else if (currentRouteName === "Home") {
      controller.setPredictiveBackMode("system");
    } else {
      controller.setPredictiveBackMode("card");
    }
  }, [controller, currentRouteName, hasOpenOverlay]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes to native Android 14-17 predictive back gesture progress callbacks
  useEffect(() => {
    const unsubscribe = controller.onPredictiveBackEvent((phase, progress, edge) => {
      if (phase === "start") {
        backEdge.value = edge;
        backProgress.value = 0;
        return;
      }
      if (phase === "progress") {
        backEdge.value = edge;
        backProgress.value = progress;
        return;
      }
      if (phase === "cancel") {
        backProgress.value = withSpring(0, { damping: 24, stiffness: 320 });
        return;
      }
      if (phase === "commit") {
        backProgress.value = 0;
        if (overlayCloseRef.current?.() === true) {
          return;
        }
        if (navigationRef.isReady() && navigationRef.canGoBack()) {
          navigationRef.goBack();
        }
      }
    });
    return unsubscribe;
  }, [backEdge, backProgress, controller, navigationRef]);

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
        openTrackActions: (track, options) =>
          setActionTrackState({ track, fromNowPlaying: options?.fromNowPlaying === true }),
        openQueue: () => {
          if (navigationRef.isReady()) {
            navigationRef.navigate("UpNext");
          }
        },
        openDsp: () => {
          if (navigationRef.isReady()) {
            navigationRef.navigate("EqualizerDsp");
          }
        },
        openSleepTimer: () => setSleepTimerOpen(true),
        openSpeedSheet: () => setSpeedOpen(true),
        openLyricsOffset: () => setLyricsOffsetOpen(true),
      }}
    >
      <PredictiveBackProvider progress={backProgress} edge={backEdge}>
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
            backProgress.value = 0;
            const name = navigationRef.getCurrentRoute()?.name;
            if (name !== undefined) {
              setCurrentRouteName(name as keyof GraceRootStackParamList);
            }
          }}
        >
          <RootNavigator
            navigationRef={navigationRef}
            currentRouteName={currentRouteName}
            speedOpen={speedOpen}
            sleepTimerOpen={sleepTimerOpen}
            lyricsOffsetOpen={lyricsOffsetOpen}
            actionTrack={actionTrackState?.track ?? null}
            actionFromNowPlaying={actionTrackState?.fromNowPlaying ?? false}
            onCloseSpeed={() => setSpeedOpen(false)}
            onCloseSleepTimer={() => setSleepTimerOpen(false)}
            onCloseLyricsOffset={() => setLyricsOffsetOpen(false)}
            onCloseActionTrack={() => setActionTrackState(null)}
          />
        </NavigationContainer>
      </PredictiveBackProvider>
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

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
import { Appearance, AppState, Linking, StatusBar, useColorScheme } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { Easing, runOnJS, useSharedValue, withSpring, withTiming } from "react-native-reanimated";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { Uniwind } from "uniwind";

import { buildLibraryIndex } from "./lib/library.ts";
import { GraceAppProvider } from "./navigation/GraceAppContext.tsx";
import { PredictiveBackProvider } from "./navigation/PredictiveBackScene.tsx";
import { RootNavigator, type NowPlayingPanel } from "./navigation/RootNavigator.tsx";
import type { GraceRootStackParamList } from "./navigation/types.ts";
import { getMobileGraceController } from "./runtime/nativeController.ts";

const isGraceAuthCallbackOrPair = (url: string): boolean =>
  url.startsWith("grace://auth/callback") || url.startsWith("grace://pair");

const SHEET_COLLAPSE_SPRING = { damping: 28, stiffness: 300, mass: 0.85 };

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
  const [playerExpanded, setPlayerExpanded] = useState(false);
  const [nowPlayingPanel, setNowPlayingPanel] = useState<NowPlayingPanel>(null);
  const [speedOpen, setSpeedOpen] = useState(false);
  const [sleepTimerOpen, setSleepTimerOpen] = useState(false);
  const [lyricsOffsetOpen, setLyricsOffsetOpen] = useState(false);
  const [actionTrackState, setActionTrackState] = useState<{
    readonly track: Track;
    readonly fromNowPlaying: boolean;
  } | null>(null);

  const playerExpandProgress = useSharedValue(0);
  const backProgress = useSharedValue(0);
  const backEdge = useSharedValue(0);
  const backExitOpacity = useSharedValue(1);
  const backTargetId = useSharedValue("");

  const backActionRef = useRef<{
    readonly closeModalOverlay: () => boolean;
    readonly closeNowPlayingPanel: () => boolean;
    readonly collapsePlayer: () => boolean;
    readonly popNavigation: () => void;
    readonly getCardBackTargetId: () => string | null;
  } | null>(null);

  const lastThemeSigRef = useRef<string>("");
  const lastBarsDarkRef = useRef<boolean | null>(null);

  const resolvedAppearance: GraceResolvedAppearance =
    state.appearanceMode === "system"
      ? systemScheme === "light"
        ? "light"
        : "dark"
      : state.appearanceMode;

  const syncSystemBarsImmediate = (expanded: boolean, panel: NowPlayingPanel) => {
    const barsDark = expanded || panel !== null || resolvedAppearance === "dark";
    if (lastBarsDarkRef.current !== barsDark) {
      lastBarsDarkRef.current = barsDark;
      controller.setSystemBarsStyle(barsDark);
    }
  };

  const handlePlayerExpandedChange = (expanded: boolean) => {
    syncSystemBarsImmediate(expanded, nowPlayingPanel);
    setPlayerExpanded(expanded);
  };

  const collapsePlayerSmooth = () => {
    playerExpandProgress.value = withSpring(0, SHEET_COLLAPSE_SPRING);
    handlePlayerExpandedChange(false);
  };

  backActionRef.current = {
    closeModalOverlay: () => {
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
    },
    closeNowPlayingPanel: () => {
      if (nowPlayingPanel !== null) {
        syncSystemBarsImmediate(playerExpanded, null);
        setNowPlayingPanel(null);
        return true;
      }
      return false;
    },
    collapsePlayer: () => {
      if (playerExpanded) {
        collapsePlayerSmooth();
        return true;
      }
      return false;
    },
    popNavigation: () => {
      if (navigationRef.isReady() && navigationRef.canGoBack()) {
        navigationRef.goBack();
        return;
      }
      if (
        navigationRef.isReady() &&
        (currentRouteName === "Library" || currentRouteName === "Offline")
      ) {
        navigationRef.reset({ index: 0, routes: [{ name: "Home" }] });
      }
    },
    getCardBackTargetId: () => {
      if (nowPlayingPanel !== null) {
        return `panel:${nowPlayingPanel}`;
      }
      if (
        currentRouteName !== "Home" &&
        currentRouteName !== "Library" &&
        currentRouteName !== "Offline" &&
        !playerExpanded &&
        navigationRef.isReady()
      ) {
        return navigationRef.getCurrentRoute()?.key ?? null;
      }
      return null;
    },
  };

  const baseTokens =
    state.themeId === "material-you"
      ? (state.materialYouPalettes?.[resolvedAppearance] ??
        getNativeThemeTokens("grace", resolvedAppearance))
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

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- collapses sheet cleanly if active track clears
  useEffect(() => {
    if (state.currentTrack === null && playerExpanded) {
      playerExpandProgress.value = 0;
      setPlayerExpanded(false);
      setNowPlayingPanel(null);
    }
  }, [playerExpandProgress, playerExpanded, state.currentTrack]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- restores OS color scheme tracking when switching back to System mode so Uniwind's internal Appearance.setColorScheme override does not pin Light/Dark
  useEffect(() => {
    if (state.appearanceMode === "system") {
      Appearance.setColorScheme("unspecified");
    }
  }, [state.appearanceMode]);

  const darkChromeActive = playerExpanded || nowPlayingPanel !== null;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- applies theme changes to Uniwind only when the resolved theme signature changes
  useEffect(() => {
    const groupedCard = resolvedAppearance === "dark" ? tokens.card : tokens.surface;
    const signature = `${uniwindThemeName}|${usesDynamicTheme ? "1" : "0"}|${tokens.canvas}|${tokens.accent}|${groupedCard}|${tokens.elevated}`;
    if (lastThemeSigRef.current !== signature) {
      lastThemeSigRef.current = signature;
      if (usesDynamicTheme) {
        Uniwind.updateCSSVariables(uniwindThemeName, tokensToUniwindVariables(tokens, groupedCard));
      }
      Uniwind.setTheme(uniwindThemeName);
      if (state.appearanceMode === "system") {
        Appearance.setColorScheme("unspecified");
      }
    }

    const barsDark = darkChromeActive || resolvedAppearance === "dark";
    if (lastBarsDarkRef.current !== barsDark) {
      lastBarsDarkRef.current = barsDark;
      controller.setSystemBarsStyle(barsDark);
    }
  }, [
    controller,
    darkChromeActive,
    resolvedAppearance,
    state.appearanceMode,
    tokens,
    uniwindThemeName,
    usesDynamicTheme,
  ]);

  const hasOpenOverlay =
    speedOpen || sleepTimerOpen || lyricsOffsetOpen || actionTrackState !== null;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- syncs native Android predictive back mode with active navigation screen, player sheet, and overlays
  useEffect(() => {
    if (hasOpenOverlay) {
      controller.setPredictiveBackMode("none");
    } else if (nowPlayingPanel !== null) {
      // Sub-panels (Up Next / DSP) above Now Playing support smooth predictive back straight back to live Now Playing.
      controller.setPredictiveBackMode("card");
    } else if (playerExpanded) {
      // Expanded Now Playing collapses smoothly down to MiniPlayer on back instead of awkward card shrink.
      controller.setPredictiveBackMode("none");
    } else if (currentRouteName === "Home") {
      controller.setPredictiveBackMode("system");
    } else if (currentRouteName === "Library" || currentRouteName === "Offline") {
      // Secondary root destinations return cleanly to Listen on back without a card-peel animation.
      controller.setPredictiveBackMode("none");
    } else {
      controller.setPredictiveBackMode("card");
    }
  }, [controller, currentRouteName, hasOpenOverlay, nowPlayingPanel, playerExpanded]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes to native Android 14-17 predictive back gesture callbacks scoped by target sceneId to prevent snap-back or nested Home flash
  useEffect(() => {
    const completeCardBack = () => {
      const actions = backActionRef.current;
      if (actions === null) return;
      if (actions.closeNowPlayingPanel()) {
        return;
      }
      actions.popNavigation();
    };

    const unsubscribe = controller.onPredictiveBackEvent((phase, progress, edge) => {
      if (phase === "start") {
        backTargetId.value = backActionRef.current?.getCardBackTargetId() ?? "";
        backEdge.value = edge;
        backProgress.value = 0;
        backExitOpacity.value = 1;
        return;
      }
      if (phase === "progress") {
        if (backTargetId.value === "") {
          backTargetId.value = backActionRef.current?.getCardBackTargetId() ?? "";
        }
        backEdge.value = edge;
        backProgress.value = progress;
        return;
      }
      if (phase === "cancel") {
        backProgress.value = withSpring(0, { damping: 24, stiffness: 320 });
        backExitOpacity.value = withTiming(1, { duration: 120 });
        return;
      }
      if (phase === "commit") {
        const actions = backActionRef.current;
        if (actions === null) return;
        if (actions.closeModalOverlay()) {
          backTargetId.value = "";
          backProgress.value = 0;
          backExitOpacity.value = 1;
          return;
        }
        const targetId = actions.getCardBackTargetId();
        if (targetId !== null && backProgress.value > 0.02) {
          backTargetId.value = targetId;
          // Continue the predictive card motion smoothly to exit on ONLY this sceneId.
          // The underlying previous screen has a different sceneId so it stays opacity=1 on every frame.
          backProgress.value = withTiming(1.2, {
            duration: 115,
            easing: Easing.out(Easing.cubic),
          });
          backExitOpacity.value = withTiming(
            0,
            { duration: 115, easing: Easing.out(Easing.cubic) },
            (finished) => {
              if (finished) {
                runOnJS(completeCardBack)();
              }
            },
          );
          return;
        }
        backTargetId.value = "";
        backProgress.value = 0;
        backExitOpacity.value = 1;
        if (actions.closeNowPlayingPanel()) return;
        if (actions.collapsePlayer()) return;
        actions.popNavigation();
      }
    });
    return unsubscribe;
  }, [backEdge, backExitOpacity, backProgress, backTargetId, controller]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes to AppState foreground/background transitions for live WebSocket sync
  useEffect(() => {
    controller.handleAppStateChange(AppState.currentState ?? "active");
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

  const openTrackActions = (track: Track, options?: { readonly fromNowPlaying?: boolean }) => {
    setActionTrackState({ track, fromNowPlaying: options?.fromNowPlaying === true });
  };

  const openQueue = () => setNowPlayingPanel("up-next");
  const openDsp = () => setNowPlayingPanel("dsp");
  const openSleepTimer = () => setSleepTimerOpen(true);
  const openSpeedSheet = () => setSpeedOpen(true);
  const openLyricsOffset = () => setLyricsOffsetOpen(true);

  const libraryIndex = buildLibraryIndex(state.tracks, state.favoriteIds, state.pinnedTrackIds);

  const trackById = new Map<string, Track>();
  for (const track of state.tracks) {
    trackById.set(track.id, track);
  }
  const recentTracks: Array<Track> = [];
  for (const id of state.recentTrackIds) {
    const match = trackById.get(id);
    if (match !== undefined) recentTracks.push(match);
  }

  const isPrimaryDestinationRoute =
    currentRouteName === "Home" || currentRouteName === "Library" || currentRouteName === "Offline";

  const miniPlayerInset = isPrimaryDestinationRoute
    ? state.currentTrack !== null
      ? 80
      : 20
    : state.currentTrack !== null
      ? 72 + Math.max(insets.bottom, 8) + 8
      : Math.max(insets.bottom, 16) + 12;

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

  const appContextValue = {
    controller,
    state,
    tokens,
    resolvedAppearance,
    insets,
    miniPlayerInset,
    albums: libraryIndex.albums,
    artists: libraryIndex.artists,
    albumMap: libraryIndex.albumMap,
    artistMap: libraryIndex.artistMap,
    favoriteTracks: libraryIndex.favoriteTracks,
    offlineTracks: libraryIndex.offlineTracks,
    recentTracks,
    openAutheliaSignIn,
    openTrackActions,
    openQueue,
    openDsp,
    openSleepTimer,
    openSpeedSheet,
    openLyricsOffset,
  };

  if (!fontsLoaded && fontError === null) {
    return null;
  }

  return (
    <GraceAppProvider value={appContextValue}>
      <PredictiveBackProvider
        progress={backProgress}
        edge={backEdge}
        exitOpacity={backExitOpacity}
        activeTargetId={backTargetId}
      >
        <StatusBar
          barStyle={
            darkChromeActive || resolvedAppearance === "dark" ? "light-content" : "dark-content"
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
            playerExpandProgress={playerExpandProgress}
            playerExpanded={playerExpanded}
            nowPlayingPanel={nowPlayingPanel}
            speedOpen={speedOpen}
            sleepTimerOpen={sleepTimerOpen}
            lyricsOffsetOpen={lyricsOffsetOpen}
            actionTrack={actionTrackState?.track ?? null}
            actionFromNowPlaying={actionTrackState?.fromNowPlaying ?? false}
            onPlayerExpandedChange={handlePlayerExpandedChange}
            onCloseNowPlayingPanel={() => {
              syncSystemBarsImmediate(playerExpanded, null);
              setNowPlayingPanel(null);
            }}
            onCollapsePlayer={collapsePlayerSmooth}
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

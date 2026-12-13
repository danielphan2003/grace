import { buildSongTintedThemeTokens, getNativeThemeTokens } from "@grace/client-runtime";
import { useRoute, type NavigationContainerRefWithCurrent } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import type { ComponentType } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { Easing, SlideInRight, type SharedValue } from "react-native-reanimated";

import { PlayerSheet } from "../components/PlayerSheet.tsx";
import {
  PRIMARY_TAB_BAR_BASE_HEIGHT,
  PrimaryDestinationNav,
  type PrimaryDestination,
} from "../components/PrimaryDestinationNav.tsx";
import {
  LyricsOffsetDialog,
  PlaybackSpeedDialog,
  SleepTimerDialog,
  TrackActionSheet,
} from "../components/Sheets.tsx";
import { Toast } from "../components/Toast.tsx";
import { buildAlbumKey } from "../lib/library.ts";
import { AlbumDetailScreen } from "../screens/AlbumDetailScreen.tsx";
import { ArtistDetailScreen } from "../screens/ArtistDetailScreen.tsx";
import {
  AlbumsScreen,
  ArtistsScreen,
  FavoritesScreen,
  OfflineScreen,
} from "../screens/CollectionScreens.tsx";
import { EqualizerDspScreen } from "../screens/EqualizerDspScreen.tsx";
import { HomeScreen } from "../screens/HomeScreen.tsx";
import { LibraryScreen } from "../screens/LibraryScreen.tsx";
import { SearchScreen } from "../screens/SearchScreen.tsx";
import {
  SettingsAccountScreen,
  SettingsAppearanceScreen,
  SettingsAudioScreen,
  SettingsLyricsScreen,
  SettingsScreen,
  SettingsStorageScreen,
} from "../screens/SettingsScreens.tsx";
import { UpNextScreen } from "../screens/UpNextScreen.tsx";
import { useGraceApp } from "./GraceAppContext.tsx";
import { PredictiveBackScene } from "./PredictiveBackScene.tsx";
import type { GraceRootStackParamList } from "./types.ts";

export type NowPlayingPanel = "up-next" | "dsp" | null;

const Stack = createNativeStackNavigator<GraceRootStackParamList>();

function withPredictiveBack<P extends object>(ScreenComponent: ComponentType<P>) {
  return function PredictiveBackWrappedScreen(props: P) {
    const { tokens } = useGraceApp();
    const route = useRoute();
    return (
      <PredictiveBackScene backgroundColor={tokens.canvas} sceneId={route.key}>
        <ScreenComponent {...props} />
      </PredictiveBackScene>
    );
  };
}

const PredictiveFavoritesScreen = withPredictiveBack(FavoritesScreen);
const PredictiveAlbumsScreen = withPredictiveBack(AlbumsScreen);
const PredictiveArtistsScreen = withPredictiveBack(ArtistsScreen);
const PredictiveAlbumDetailScreen = withPredictiveBack(AlbumDetailScreen);
const PredictiveArtistDetailScreen = withPredictiveBack(ArtistDetailScreen);
const PredictiveSearchScreen = withPredictiveBack(SearchScreen);
const PredictiveSettingsScreen = withPredictiveBack(SettingsScreen);
const PredictiveSettingsAppearanceScreen = withPredictiveBack(SettingsAppearanceScreen);
const PredictiveSettingsAccountScreen = withPredictiveBack(SettingsAccountScreen);
const PredictiveSettingsAudioScreen = withPredictiveBack(SettingsAudioScreen);
const PredictiveSettingsLyricsScreen = withPredictiveBack(SettingsLyricsScreen);
const PredictiveSettingsStorageScreen = withPredictiveBack(SettingsStorageScreen);

const PRIMARY_TAB_OPTIONS = {
  animation: "none" as const,
};

const PREDICTIVE_CARD_OPTIONS = {
  presentation: "transparentModal" as const,
  animation: "slide_from_right" as const,
  contentStyle: { backgroundColor: "transparent" },
};

const PREDICTIVE_FADE_OPTIONS = {
  presentation: "transparentModal" as const,
  animation: "fade" as const,
  contentStyle: { backgroundColor: "transparent" },
};

const MINI_PLAYER_HIDDEN_ROUTES = new Set<keyof GraceRootStackParamList>([
  "Search",
  "Settings",
  "SettingsAppearance",
  "SettingsAccount",
  "SettingsAudio",
  "SettingsLyrics",
  "SettingsStorage",
]);

export interface RootNavigatorProps {
  readonly navigationRef: NavigationContainerRefWithCurrent<GraceRootStackParamList>;
  readonly currentRouteName: keyof GraceRootStackParamList;
  readonly playerExpandProgress: SharedValue<number>;
  readonly playerExpanded: boolean;
  readonly nowPlayingPanel: NowPlayingPanel;
  readonly speedOpen: boolean;
  readonly sleepTimerOpen: boolean;
  readonly lyricsOffsetOpen: boolean;
  readonly actionTrack: ReturnType<typeof useGraceApp>["state"]["currentTrack"];
  readonly actionFromNowPlaying: boolean;
  readonly onPlayerExpandedChange: (expanded: boolean) => void;
  readonly onCloseNowPlayingPanel: () => void;
  readonly onCollapsePlayer: () => void;
  readonly onCloseSpeed: () => void;
  readonly onCloseSleepTimer: () => void;
  readonly onCloseLyricsOffset: () => void;
  readonly onCloseActionTrack: () => void;
}

export function RootNavigator({
  navigationRef,
  currentRouteName,
  playerExpandProgress,
  playerExpanded,
  nowPlayingPanel,
  speedOpen,
  sleepTimerOpen,
  lyricsOffsetOpen,
  actionTrack,
  actionFromNowPlaying,
  onPlayerExpandedChange,
  onCloseNowPlayingPanel,
  onCollapsePlayer,
  onCloseSpeed,
  onCloseSleepTimer,
  onCloseLyricsOffset,
  onCloseActionTrack,
}: RootNavigatorProps) {
  const { controller, state, tokens, insets, openLyricsOffset, openDsp } = useGraceApp();

  const dockHidden = MINI_PLAYER_HIDDEN_ROUTES.has(currentRouteName);
  const activePrimaryDestination: PrimaryDestination | null =
    currentRouteName === "Home"
      ? "listen"
      : currentRouteName === "Library"
        ? "library"
        : currentRouteName === "Offline"
          ? "offline"
          : null;
  const showTabBar = activePrimaryDestination !== null;
  const tabBarHeight = PRIMARY_TAB_BAR_BASE_HEIGHT + Math.max(insets.bottom, 8);
  const bottomDockOffset = showTabBar ? tabBarHeight + 8 : Math.max(insets.bottom, 8) + 8;
  const showMiniPlayerOffset = state.currentTrack !== null && !dockHidden && !playerExpanded;

  const toastBottomOffset = showMiniPlayerOffset
    ? 62 + bottomDockOffset + 10
    : showTabBar
      ? tabBarHeight + 12
      : Math.max(insets.bottom, 16) + 12;

  const selectPrimaryDestination = (destination: PrimaryDestination) => {
    if (!navigationRef.isReady() || destination === activePrimaryDestination) return;
    const routeName =
      destination === "listen" ? "Home" : destination === "library" ? "Library" : "Offline";
    navigationRef.reset({
      index: 0,
      routes: [{ name: routeName }],
    });
  };

  const navigateToAlbum = (album: string, artist: string) => {
    if (!navigationRef.isReady()) return;
    onCloseNowPlayingPanel();
    if (playerExpanded) {
      onCollapsePlayer();
    }
    navigationRef.navigate("AlbumDetail", { albumKey: buildAlbumKey(album, artist) });
  };

  const navigateToArtist = (artist: string) => {
    if (!navigationRef.isReady()) return;
    onCloseNowPlayingPanel();
    if (playerExpanded) {
      onCollapsePlayer();
    }
    navigationRef.navigate("ArtistDetail", { artist });
  };

  const nowPlayingBaseDark =
    state.themeId === "material-you"
      ? (state.materialYouPalettes?.dark ?? getNativeThemeTokens("grace", "dark"))
      : getNativeThemeTokens(state.themeId, "dark");
  const nowPlayingOverlayTokens =
    state.songPalette !== null
      ? buildSongTintedThemeTokens(nowPlayingBaseDark, state.songPalette, "dark")
      : nowPlayingBaseDark;
  const dialogTokens =
    playerExpanded || nowPlayingPanel !== null ? nowPlayingOverlayTokens : tokens;
  const actionSheetTokens = actionFromNowPlaying ? nowPlayingOverlayTokens : tokens;

  return (
    <View className="flex-1 bg-canvas">
      <View className="flex-1">
        <Stack.Navigator
          initialRouteName="Home"
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: tokens.canvas },
          }}
        >
          <Stack.Screen name="Home" component={HomeScreen} options={PRIMARY_TAB_OPTIONS} />
          <Stack.Screen name="Library" component={LibraryScreen} options={PRIMARY_TAB_OPTIONS} />
          <Stack.Screen
            name="Favorites"
            component={PredictiveFavoritesScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
          <Stack.Screen
            name="Albums"
            component={PredictiveAlbumsScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
          <Stack.Screen
            name="Artists"
            component={PredictiveArtistsScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
          <Stack.Screen name="Offline" component={OfflineScreen} options={PRIMARY_TAB_OPTIONS} />
          <Stack.Screen
            name="AlbumDetail"
            component={PredictiveAlbumDetailScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
          <Stack.Screen
            name="ArtistDetail"
            component={PredictiveArtistDetailScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
          <Stack.Screen
            name="Search"
            component={PredictiveSearchScreen}
            options={PREDICTIVE_FADE_OPTIONS}
          />
          <Stack.Screen
            name="Settings"
            component={PredictiveSettingsScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
          <Stack.Screen
            name="SettingsAppearance"
            component={PredictiveSettingsAppearanceScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
          <Stack.Screen
            name="SettingsAccount"
            component={PredictiveSettingsAccountScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
          <Stack.Screen
            name="SettingsAudio"
            component={PredictiveSettingsAudioScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
          <Stack.Screen
            name="SettingsLyrics"
            component={PredictiveSettingsLyricsScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
          <Stack.Screen
            name="SettingsStorage"
            component={PredictiveSettingsStorageScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
        </Stack.Navigator>
      </View>

      {showTabBar && activePrimaryDestination !== null ? (
        <PrimaryDestinationNav
          active={activePrimaryDestination}
          onSelect={selectPrimaryDestination}
        />
      ) : null}

      {/* Persistent Unified Expandable Player Sheet (Floating MiniPlayer <-> Full Now Playing) */}
      <PlayerSheet
        expandProgress={playerExpandProgress}
        isExpanded={playerExpanded}
        covered={nowPlayingPanel !== null}
        dockHidden={dockHidden}
        bottomDockOffset={bottomDockOffset}
        onExpandedChange={onPlayerExpandedChange}
        onNavigateArtist={navigateToArtist}
        onNavigateAlbum={navigateToAlbum}
      />

      {/* Dark Song-Harmonized Now Playing Sub-Panels (Up Next / Audio & DSP) */}
      {nowPlayingPanel !== null ? (
        <Animated.View
          entering={SlideInRight.duration(210).easing(Easing.out(Easing.cubic))}
          style={[StyleSheet.absoluteFill, { zIndex: 60 }]}
        >
          <PredictiveBackScene
            backgroundColor={nowPlayingOverlayTokens.canvas}
            sceneId={`panel:${nowPlayingPanel}`}
            forceFocused
          >
            {nowPlayingPanel === "up-next" ? (
              <UpNextScreen
                onClose={onCloseNowPlayingPanel}
                panelTokens={nowPlayingOverlayTokens}
              />
            ) : (
              <EqualizerDspScreen
                onClose={onCloseNowPlayingPanel}
                panelTokens={nowPlayingOverlayTokens}
              />
            )}
          </PredictiveBackScene>
        </Animated.View>
      ) : null}

      <Toast
        message={state.statusMessage}
        bottomOffset={toastBottomOffset}
        tokens={dialogTokens}
        onDismiss={() => controller.dismissStatusMessage()}
      />

      <SleepTimerDialog
        visible={sleepTimerOpen}
        mode={state.sleepTimerMode}
        currentMinutes={state.sleepTimerMinutes}
        tokens={dialogTokens}
        onSelect={(setting, options) => controller.setSleepTimer(setting, options)}
        onClose={onCloseSleepTimer}
      />

      <PlaybackSpeedDialog
        visible={speedOpen}
        playbackRate={state.playbackRate}
        tokens={dialogTokens}
        onPreviewRate={(rate) => controller.previewPlaybackRate(rate)}
        onSelectRate={(rate) => controller.setPlaybackRate(rate)}
        onClose={onCloseSpeed}
      />

      <LyricsOffsetDialog
        visible={lyricsOffsetOpen}
        offsetMs={state.lyricsOffsetMs}
        tokens={dialogTokens}
        onSetOffsetMs={(offsetMs) => controller.setLyricsOffsetMs(offsetMs)}
        onClose={onCloseLyricsOffset}
      />

      <TrackActionSheet
        track={actionTrack}
        fromNowPlaying={actionFromNowPlaying}
        lyricsOffsetMs={state.lyricsOffsetMs}
        isFavorite={actionTrack !== null && state.favoriteIds.has(actionTrack.id)}
        isPinned={actionTrack !== null && state.pinnedTrackIds.has(actionTrack.id)}
        tokens={actionSheetTokens}
        bottomInset={insets.bottom}
        onClose={onCloseActionTrack}
        onPlayNext={(track) => void controller.playNextInQueue(track)}
        onAddToQueue={(track) => void controller.addToQueue(track)}
        onToggleFavorite={(track) => controller.toggleFavorite(track.id)}
        onTogglePinOffline={(track, currentlyPinned) => {
          if (currentlyPinned) {
            controller.unpinTrack(track.id);
          } else {
            void controller.pinTrack(track);
          }
        }}
        onViewAlbum={(track) => navigateToAlbum(track.album, track.artist)}
        onViewArtist={(track) => navigateToArtist(track.artist)}
        onOpenLyricsOffset={openLyricsOffset}
        onOpenDsp={openDsp}
      />
    </View>
  );
}

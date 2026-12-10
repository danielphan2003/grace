import { buildSongTintedThemeTokens, getNativeThemeTokens } from "@grace/client-runtime";
import type { NavigationContainerRefWithCurrent } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import type { ComponentType } from "react";
import { View } from "react-native";

import { MiniPlayer } from "../components/MiniPlayer.tsx";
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
import { NowPlayingScreen } from "../screens/NowPlayingScreen.tsx";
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

const Stack = createNativeStackNavigator<GraceRootStackParamList>();

function withPredictiveBack<P extends object>(ScreenComponent: ComponentType<P>) {
  return function PredictiveBackWrappedScreen(props: P) {
    const { tokens } = useGraceApp();
    return (
      <PredictiveBackScene backgroundColor={tokens.canvas}>
        <ScreenComponent {...props} />
      </PredictiveBackScene>
    );
  };
}

const PredictiveFavoritesScreen = withPredictiveBack(FavoritesScreen);
const PredictiveAlbumsScreen = withPredictiveBack(AlbumsScreen);
const PredictiveArtistsScreen = withPredictiveBack(ArtistsScreen);
const PredictiveOfflineScreen = withPredictiveBack(OfflineScreen);
const PredictiveAlbumDetailScreen = withPredictiveBack(AlbumDetailScreen);
const PredictiveArtistDetailScreen = withPredictiveBack(ArtistDetailScreen);
const PredictiveSearchScreen = withPredictiveBack(SearchScreen);
const PredictiveUpNextScreen = withPredictiveBack(UpNextScreen);
const PredictiveEqualizerDspScreen = withPredictiveBack(EqualizerDspScreen);
const PredictiveSettingsScreen = withPredictiveBack(SettingsScreen);
const PredictiveSettingsAppearanceScreen = withPredictiveBack(SettingsAppearanceScreen);
const PredictiveSettingsAccountScreen = withPredictiveBack(SettingsAccountScreen);
const PredictiveSettingsAudioScreen = withPredictiveBack(SettingsAudioScreen);
const PredictiveSettingsLyricsScreen = withPredictiveBack(SettingsLyricsScreen);
const PredictiveSettingsStorageScreen = withPredictiveBack(SettingsStorageScreen);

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
  "NowPlaying",
  "Search",
  "UpNext",
  "EqualizerDsp",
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
  readonly speedOpen: boolean;
  readonly sleepTimerOpen: boolean;
  readonly lyricsOffsetOpen: boolean;
  readonly actionTrack: ReturnType<typeof useGraceApp>["state"]["currentTrack"];
  readonly actionFromNowPlaying: boolean;
  readonly onCloseSpeed: () => void;
  readonly onCloseSleepTimer: () => void;
  readonly onCloseLyricsOffset: () => void;
  readonly onCloseActionTrack: () => void;
}

export function RootNavigator({
  navigationRef,
  currentRouteName,
  speedOpen,
  sleepTimerOpen,
  lyricsOffsetOpen,
  actionTrack,
  actionFromNowPlaying,
  onCloseSpeed,
  onCloseSleepTimer,
  onCloseLyricsOffset,
  onCloseActionTrack,
}: RootNavigatorProps) {
  const { controller, state, tokens, insets, openLyricsOffset, openDsp } = useGraceApp();

  const isPlaying = state.playback.state === "playing";
  const activeQueue = state.queue.length > 0 ? state.queue : state.tracks;
  const canNext =
    state.currentTrack !== null &&
    (state.repeatMode !== "off" || state.currentIndex < activeQueue.length - 1);

  const showMiniPlayer =
    state.currentTrack !== null && !MINI_PLAYER_HIDDEN_ROUTES.has(currentRouteName);

  const toastBottomOffset = showMiniPlayer
    ? 68 + Math.max(insets.bottom, 8) + 12
    : Math.max(insets.bottom, 16) + 12;

  const navigateFromSheet = (
    target:
      | { readonly name: "AlbumDetail"; readonly params: { readonly albumKey: string } }
      | { readonly name: "ArtistDetail"; readonly params: { readonly artist: string } },
  ) => {
    if (!navigationRef.isReady()) return;
    if (currentRouteName === "NowPlaying") {
      navigationRef.goBack();
    }
    if (target.name === "AlbumDetail") {
      navigationRef.navigate("AlbumDetail", target.params);
    } else {
      navigationRef.navigate("ArtistDetail", target.params);
    }
  };

  const nowPlayingBaseDark =
    state.themeId === "material-you"
      ? (state.materialYouPalettes?.dark ?? getNativeThemeTokens("t3-code", "dark"))
      : getNativeThemeTokens(state.themeId, "dark");
  const nowPlayingOverlayTokens =
    state.songPalette !== null
      ? buildSongTintedThemeTokens(nowPlayingBaseDark, state.songPalette, "dark")
      : nowPlayingBaseDark;
  const dialogTokens = currentRouteName === "NowPlaying" ? nowPlayingOverlayTokens : tokens;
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
          <Stack.Screen name="Home" component={HomeScreen} />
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
          <Stack.Screen
            name="Offline"
            component={PredictiveOfflineScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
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
            name="UpNext"
            component={PredictiveUpNextScreen}
            options={PREDICTIVE_CARD_OPTIONS}
          />
          <Stack.Screen
            name="EqualizerDsp"
            component={PredictiveEqualizerDspScreen}
            options={PREDICTIVE_CARD_OPTIONS}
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
          <Stack.Screen
            name="NowPlaying"
            component={NowPlayingScreen}
            options={{
              presentation: "fullScreenModal",
              animation: "slide_from_bottom",
            }}
          />
        </Stack.Navigator>
      </View>

      {showMiniPlayer ? (
        <MiniPlayer
          controller={controller}
          track={state.currentTrack}
          serverUrl={state.serverUrl}
          authToken={state.authToken}
          tokens={tokens}
          isPlaying={isPlaying}
          durationMs={state.playback.durationMs || state.currentTrack?.durationMs || 0}
          bottomInset={insets.bottom}
          canNext={canNext}
          onOpenNowPlaying={() => {
            if (navigationRef.isReady()) {
              navigationRef.navigate("NowPlaying");
            }
          }}
          onTogglePlay={() => controller.togglePlay()}
          onNext={() => controller.playNext()}
          onPrevious={() => controller.playPrevious()}
        />
      ) : null}

      <Toast
        message={state.statusMessage}
        bottomOffset={toastBottomOffset}
        tokens={tokens}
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
        onViewAlbum={(track) => {
          navigateFromSheet({
            name: "AlbumDetail",
            params: { albumKey: buildAlbumKey(track.album, track.artist) },
          });
        }}
        onViewArtist={(track) => {
          navigateFromSheet({
            name: "ArtistDetail",
            params: { artist: track.artist },
          });
        }}
        onOpenLyricsOffset={openLyricsOffset}
        onOpenDsp={openDsp}
      />
    </View>
  );
}

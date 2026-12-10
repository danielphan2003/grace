import type { NavigationContainerRefWithCurrent } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { View } from "react-native";

import { MiniPlayer } from "../components/MiniPlayer.tsx";
import {
  AudioDspSheet,
  PlaybackSpeedSheet,
  QueueSheet,
  SleepTimerSheet,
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
import { useGraceApp } from "./GraceAppContext.tsx";
import type { GraceRootStackParamList } from "./types.ts";

const Stack = createNativeStackNavigator<GraceRootStackParamList>();

const MINI_PLAYER_HIDDEN_ROUTES = new Set<keyof GraceRootStackParamList>([
  "NowPlaying",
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
  readonly queueOpen: boolean;
  readonly dspOpen: boolean;
  readonly speedOpen: boolean;
  readonly sleepTimerOpen: boolean;
  readonly actionTrack: ReturnType<typeof useGraceApp>["state"]["currentTrack"];
  readonly onCloseQueue: () => void;
  readonly onCloseDsp: () => void;
  readonly onCloseSpeed: () => void;
  readonly onCloseSleepTimer: () => void;
  readonly onCloseActionTrack: () => void;
}

export function RootNavigator({
  navigationRef,
  currentRouteName,
  queueOpen,
  dspOpen,
  speedOpen,
  sleepTimerOpen,
  actionTrack,
  onCloseQueue,
  onCloseDsp,
  onCloseSpeed,
  onCloseSleepTimer,
  onCloseActionTrack,
}: RootNavigatorProps) {
  const { controller, state, tokens, insets } = useGraceApp();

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
          <Stack.Screen name="Favorites" component={FavoritesScreen} />
          <Stack.Screen name="Albums" component={AlbumsScreen} />
          <Stack.Screen name="Artists" component={ArtistsScreen} />
          <Stack.Screen name="Offline" component={OfflineScreen} />
          <Stack.Screen name="AlbumDetail" component={AlbumDetailScreen} />
          <Stack.Screen name="ArtistDetail" component={ArtistDetailScreen} />
          <Stack.Screen name="Search" component={SearchScreen} options={{ presentation: "card" }} />
          <Stack.Screen
            name="Settings"
            component={SettingsScreen}
            options={{ presentation: "card" }}
          />
          <Stack.Screen
            name="SettingsAppearance"
            component={SettingsAppearanceScreen}
            options={{ presentation: "card" }}
          />
          <Stack.Screen
            name="SettingsAccount"
            component={SettingsAccountScreen}
            options={{ presentation: "card" }}
          />
          <Stack.Screen
            name="SettingsAudio"
            component={SettingsAudioScreen}
            options={{ presentation: "card" }}
          />
          <Stack.Screen
            name="SettingsLyrics"
            component={SettingsLyricsScreen}
            options={{ presentation: "card" }}
          />
          <Stack.Screen
            name="SettingsStorage"
            component={SettingsStorageScreen}
            options={{ presentation: "card" }}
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
          track={state.currentTrack}
          serverUrl={state.serverUrl}
          authToken={state.authToken}
          tokens={tokens}
          isPlaying={isPlaying}
          positionMs={state.playback.positionMs}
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

      <QueueSheet
        visible={queueOpen}
        queue={activeQueue}
        currentIndex={state.currentIndex}
        isPlaying={isPlaying}
        serverUrl={state.serverUrl}
        authToken={state.authToken}
        tokens={tokens}
        bottomInset={insets.bottom}
        onSelectIndex={(idx) => controller.jumpToQueueIndex(idx)}
        onRemoveIndex={(idx) => void controller.removeQueueItem(idx)}
        onMoveItem={(from, to) => void controller.moveQueueItem(from, to)}
        onClose={onCloseQueue}
      />

      <AudioDspSheet
        visible={dspOpen}
        replayGainMode={state.replayGainMode}
        network={state.network}
        tokens={tokens}
        bottomInset={insets.bottom}
        onSetReplayGainMode={(mode) => controller.setReplayGainMode(mode)}
        onSetNetworkProfile={(profile) => controller.setNetworkProfile(profile)}
        onClose={onCloseDsp}
      />

      <PlaybackSpeedSheet
        visible={speedOpen}
        playbackRate={state.playbackRate}
        tokens={tokens}
        bottomInset={insets.bottom}
        onSelectRate={(rate) => controller.setPlaybackRate(rate)}
        onClose={onCloseSpeed}
      />

      <SleepTimerSheet
        visible={sleepTimerOpen}
        mode={state.sleepTimerMode}
        tokens={tokens}
        bottomInset={insets.bottom}
        onSelect={(setting) => controller.setSleepTimer(setting)}
        onClose={onCloseSleepTimer}
      />

      <TrackActionSheet
        track={actionTrack}
        isFavorite={actionTrack !== null && state.favoriteIds.has(actionTrack.id)}
        isPinned={actionTrack !== null && state.pinnedTrackIds.has(actionTrack.id)}
        tokens={tokens}
        bottomInset={insets.bottom}
        onClose={onCloseActionTrack}
        onPlayNext={(track) => controller.playNextInQueue(track)}
        onAddToQueue={(track) => controller.addToQueue(track)}
        onToggleFavorite={(track) => controller.toggleFavorite(track.id)}
        onTogglePinOffline={(track, currentlyPinned) => {
          if (currentlyPinned) {
            controller.unpinTrack(track.id);
          } else {
            controller.pinTrack(track);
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
      />
    </View>
  );
}

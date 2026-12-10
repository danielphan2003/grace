import "../global.css";

import {
  getNativeThemeTokens,
  getUniwindThemeName,
  type GraceResolvedAppearance,
} from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import {
  ArrowLeft,
  ChevronRight,
  Disc3,
  Heart,
  LogIn,
  Play,
  RefreshCw,
  Search,
  Settings,
  Shuffle,
  Users,
  X,
} from "lucide-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  FlatList,
  Linking,
  Pressable,
  RefreshControl,
  ScrollView,
  StatusBar,
  Text,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { Uniwind } from "uniwind";

import { AlbumCard, type AlbumSummary } from "./components/AlbumCard.tsx";
import { CoverArt } from "./components/CoverArt.tsx";
import { MiniPlayer } from "./components/MiniPlayer.tsx";
import { NowPlayingModal } from "./components/NowPlayingModal.tsx";
import { SearchModal } from "./components/SearchModal.tsx";
import { SettingsModal } from "./components/SettingsModal.tsx";
import {
  AudioDspSheet,
  QueueSheet,
  SleepTimerSheet,
  TrackActionSheet,
} from "./components/Sheets.tsx";
import { TrackRow } from "./components/TrackRow.tsx";
import { getMobileGraceController } from "./runtime/nativeController.ts";

type BrowseSection = "home" | "favorites" | "albums" | "artists";

interface ArtistSummary {
  readonly artist: string;
  readonly coverHash?: string | undefined;
  readonly trackCount: number;
}

const parseAuthCallbackCode = (url: string): string | null => {
  if (!url.startsWith("grace://auth/callback")) return null;
  const queryStart = url.indexOf("?");
  if (queryStart < 0) return null;
  const params = new URLSearchParams(url.slice(queryStart + 1));
  const code = params.get("code");
  return code !== null && code.trim().length > 0 ? code.trim() : null;
};

function GraceMobileShell() {
  const controller = getMobileGraceController();
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const insets = useSafeAreaInsets();
  const systemScheme = useColorScheme();

  const [section, setSection] = useState<BrowseSection>("home");
  const [selectedAlbumKey, setSelectedAlbumKey] = useState<string | null>(null);
  const [selectedArtist, setSelectedArtist] = useState<string | null>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nowPlayingOpen, setNowPlayingOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [dspOpen, setDspOpen] = useState(false);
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

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- applies the persisted theme variant to Uniwind's native stylesheet runtime
  useEffect(() => {
    Uniwind.setTheme(uniwindThemeName);
  }, [uniwindThemeName]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes to Android deep-link callback events for 1-tap Authelia login
  useEffect(() => {
    const handleUrl = (url: string | null | undefined) => {
      if (url === null || url === undefined) return;
      const code = parseAuthCallbackCode(url);
      if (code !== null) {
        void controller.exchangeMobileLoginCode(code);
      }
    };
    void Linking.getInitialURL().then(handleUrl);
    const subscription = Linking.addEventListener("url", (event) => handleUrl(event.url));
    return () => subscription.remove();
  }, [controller]);

  const albumMap = new Map<string, AlbumSummary>();
  const artistMap = new Map<string, ArtistSummary>();
  const favoriteTracks: Array<Track> = [];

  for (const track of state.tracks) {
    if (state.favoriteIds.has(track.id)) {
      favoriteTracks.push(track);
    }
    const albumKey = `${track.album}::${track.artist}`;
    const existingAlbum = albumMap.get(albumKey);
    if (existingAlbum === undefined) {
      albumMap.set(albumKey, {
        key: albumKey,
        album: track.album,
        artist: track.artist,
        coverHash: track.coverHash,
        trackCount: 1,
      });
    } else {
      albumMap.set(albumKey, {
        ...existingAlbum,
        trackCount: existingAlbum.trackCount + 1,
      });
    }

    const existingArtist = artistMap.get(track.artist);
    if (existingArtist === undefined) {
      artistMap.set(track.artist, {
        artist: track.artist,
        coverHash: track.coverHash,
        trackCount: 1,
      });
    } else {
      artistMap.set(track.artist, {
        ...existingArtist,
        trackCount: existingArtist.trackCount + 1,
      });
    }
  }

  const albums = Array.from(albumMap.values());
  const artists = Array.from(artistMap.values());

  const activeAlbum = selectedAlbumKey !== null ? (albumMap.get(selectedAlbumKey) ?? null) : null;
  const isDrilledIn = section !== "home" || activeAlbum !== null || selectedArtist !== null;

  const visibleTracks = (() => {
    if (activeAlbum !== null) {
      return state.tracks.filter((track) => `${track.album}::${track.artist}` === activeAlbum.key);
    }
    if (selectedArtist !== null) {
      return state.tracks.filter((track) => track.artist === selectedArtist);
    }
    if (section === "favorites") return favoriteTracks;
    return state.tracks;
  })();

  const headerTitle =
    activeAlbum !== null
      ? activeAlbum.album
      : selectedArtist !== null
        ? selectedArtist
        : section === "favorites"
          ? "Favorites"
          : section === "albums"
            ? "Albums"
            : section === "artists"
              ? "Artists"
              : "Grace";

  const navigateBack = () => {
    if (selectedAlbumKey !== null) {
      setSelectedAlbumKey(null);
      return;
    }
    if (selectedArtist !== null) {
      setSelectedArtist(null);
      return;
    }
    setSection("home");
  };

  const openAutheliaSignIn = () => {
    void Linking.openURL(controller.getMobileLoginUrl());
  };

  const isPlaying = state.playback.state === "playing";
  const activeQueue = state.queue.length > 0 ? state.queue : state.tracks;
  const canNext =
    state.currentTrack !== null &&
    (state.repeatMode !== "off" || state.currentIndex < activeQueue.length - 1);

  return (
    <View style={{ flex: 1, paddingTop: insets.top }} className="bg-canvas">
      <StatusBar barStyle={resolvedAppearance === "dark" ? "light-content" : "dark-content"} />

      {/* Borderless Mobile Header matching Grace Web (< lg) 1:1 */}
      <View className="h-13 shrink-0 flex-row items-center justify-between px-4">
        <View className="min-w-0 flex-1 flex-row items-center" style={{ gap: 8 }}>
          {isDrilledIn ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Back"
              onPress={navigateBack}
              className="-ml-2 h-11 w-11 items-center justify-center rounded-full active:bg-hover"
            >
              <ArrowLeft size={21} color={tokens.ink} strokeWidth={1.9} />
            </Pressable>
          ) : null}

          {isDrilledIn ? (
            <Text
              numberOfLines={1}
              className="flex-1 text-base font-semibold tracking-tight text-ink"
            >
              {headerTitle}
            </Text>
          ) : (
            <View className="flex-row items-baseline" style={{ gap: 4 }}>
              <Text className="text-[17px] font-bold tracking-tight text-ink">Grace</Text>
              <Text className="text-[15px] font-normal text-ink-muted">Music</Text>
            </View>
          )}
        </View>

        <View className="flex-row items-center">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Search library"
            onPress={() => setSearchOpen(true)}
            className="h-11 w-11 items-center justify-center rounded-full active:bg-hover"
          >
            <Search size={19} color={tokens.inkSecondary} strokeWidth={1.9} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open settings"
            onPress={() => setSettingsOpen(true)}
            className="h-11 w-11 items-center justify-center rounded-full active:bg-hover"
          >
            <Settings size={19} color={tokens.inkSecondary} strokeWidth={1.9} />
          </Pressable>
        </View>
      </View>

      {/* Compact Dismissible Status Banner */}
      {state.statusMessage !== null ? (
        <View
          style={{ borderColor: tokens.border, borderWidth: 1 }}
          className="mx-4 mb-2 flex-row items-center justify-between rounded-xl bg-surface px-3.5 py-2"
        >
          <Text numberOfLines={2} className="flex-1 pr-2 text-xs text-ink-secondary">
            {state.statusMessage}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss message"
            onPress={() => controller.dismissStatusMessage()}
            hitSlop={8}
            className="p-1"
          >
            <X size={14} color={tokens.inkMuted} />
          </Pressable>
        </View>
      ) : null}

      {/* Main Content Area */}
      {state.tracks.length === 0 ? (
        <ScrollView
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: "center",
            paddingHorizontal: 20,
            paddingBottom: 32,
          }}
          refreshControl={
            <RefreshControl
              refreshing={state.isSyncing}
              onRefresh={() => void controller.syncLibrary()}
              tintColor={tokens.accent}
            />
          }
        >
          <View
            style={{ borderColor: tokens.borderStrong, borderWidth: 1, borderStyle: "dashed" }}
            className="items-center rounded-2xl bg-surface px-6 py-12"
          >
            <View
              style={{ borderColor: tokens.border, borderWidth: 1 }}
              className="mb-4 h-12 w-12 items-center justify-center rounded-2xl bg-elevated"
            >
              <Disc3 size={24} color={tokens.ink} strokeWidth={1.8} />
            </View>
            <Text className="text-base font-semibold text-ink">
              {state.query.length > 0 ? "No matching songs" : "Connect to Grace"}
            </Text>
            <Text className="mt-1.5 text-center text-xs leading-5 text-ink-secondary">
              {state.query.length > 0
                ? "Try another title, artist, or album."
                : "Sign in with Authelia to sync your lossless library, covers, and word-by-word lyrics."}
            </Text>

            {state.query.length === 0 ? (
              <View className="mt-5 w-full" style={{ gap: 10 }}>
                <Pressable
                  accessibilityRole="button"
                  onPress={openAutheliaSignIn}
                  style={{ backgroundColor: tokens.ink }}
                  className="h-11 flex-row items-center justify-center rounded-xl active:opacity-90"
                >
                  <LogIn size={16} color={tokens.canvas} strokeWidth={2} />
                  <Text
                    style={{ color: tokens.canvas }}
                    className="ml-2 text-[13.5px] font-semibold"
                  >
                    Sign in with Authelia
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  disabled={state.isSyncing}
                  onPress={() => void controller.syncLibrary()}
                  style={{ borderColor: tokens.borderStrong, borderWidth: 1 }}
                  className="h-10 flex-row items-center justify-center rounded-xl bg-elevated active:opacity-80"
                >
                  <RefreshCw size={14} color={tokens.accent} strokeWidth={2} />
                  <Text className="ml-1.5 text-xs font-medium text-ink">
                    {state.isSyncing ? "Syncing..." : "Sync library"}
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        </ScrollView>
      ) : section === "albums" && activeAlbum === null && selectedArtist === null ? (
        <FlatList
          data={albums}
          keyExtractor={(item) => item.key}
          numColumns={2}
          columnWrapperStyle={{ gap: 8, paddingHorizontal: 12 }}
          contentContainerStyle={{ paddingTop: 6, paddingBottom: 24, gap: 10 }}
          refreshControl={
            <RefreshControl
              refreshing={state.isSyncing}
              onRefresh={() => void controller.syncLibrary()}
              tintColor={tokens.accent}
            />
          }
          renderItem={({ item }) => (
            <AlbumCard
              item={item}
              serverUrl={state.serverUrl}
              authToken={state.authToken}
              tokens={tokens}
              isActive={
                state.currentTrack !== null &&
                `${state.currentTrack.album}::${state.currentTrack.artist}` === item.key
              }
              onPress={() => setSelectedAlbumKey(item.key)}
              className="flex-1"
            />
          )}
        />
      ) : section === "artists" && activeAlbum === null && selectedArtist === null ? (
        <FlatList
          data={artists}
          keyExtractor={(item) => item.artist}
          contentContainerStyle={{ paddingHorizontal: 12, paddingTop: 4, paddingBottom: 24 }}
          refreshControl={
            <RefreshControl
              refreshing={state.isSyncing}
              onRefresh={() => void controller.syncLibrary()}
              tintColor={tokens.accent}
            />
          }
          renderItem={({ item }) => (
            <Pressable
              accessibilityRole="button"
              onPress={() => setSelectedArtist(item.artist)}
              className="min-h-[60px] flex-row items-center rounded-xl px-2 py-2 active:bg-hover"
              style={{ gap: 12 }}
            >
              <View
                style={{ borderColor: tokens.border, borderWidth: 1 }}
                className="h-11 w-11 shrink-0 overflow-hidden rounded-full bg-surface"
              >
                <CoverArt
                  serverUrl={state.serverUrl}
                  authToken={state.authToken}
                  coverHash={item.coverHash}
                  seedText={item.artist}
                  size={44}
                  monogramClassName="text-base"
                />
              </View>
              <View className="min-w-0 flex-1">
                <Text numberOfLines={1} className="text-[14px] font-medium text-ink">
                  {item.artist}
                </Text>
                <Text className="mt-0.5 text-xs text-ink-secondary">
                  {item.trackCount} {item.trackCount === 1 ? "song" : "songs"}
                </Text>
              </View>
              <ChevronRight size={17} color={tokens.inkMuted} />
            </Pressable>
          )}
        />
      ) : (
        <FlatList
          data={visibleTracks}
          keyExtractor={(item) => item.id}
          contentContainerStyle={{ paddingHorizontal: 12, paddingTop: 4, paddingBottom: 28 }}
          refreshControl={
            <RefreshControl
              refreshing={state.isSyncing}
              onRefresh={() => void controller.syncLibrary()}
              tintColor={tokens.accent}
            />
          }
          ListHeaderComponent={
            activeAlbum !== null ? (
              /* Selected Album Hero Banner matching Grace Web 1:1 */
              <View
                style={{ borderColor: tokens.border, borderWidth: 1 }}
                className="mx-1 mb-4 flex-row items-center rounded-2xl bg-surface p-3.5"
              >
                <View
                  style={{ borderColor: tokens.borderStrong, borderWidth: 1 }}
                  className="h-22 w-22 shrink-0 overflow-hidden rounded-xl bg-elevated"
                >
                  <CoverArt
                    serverUrl={state.serverUrl}
                    authToken={state.authToken}
                    coverHash={activeAlbum.coverHash}
                    seedText={activeAlbum.album}
                    size={88}
                    monogramClassName="text-3xl"
                  />
                </View>
                <View className="ml-3.5 min-w-0 flex-1">
                  <Text numberOfLines={2} className="text-lg font-bold tracking-tight text-ink">
                    {activeAlbum.album}
                  </Text>
                  <Text numberOfLines={1} className="mt-0.5 text-xs text-ink-secondary">
                    {activeAlbum.artist} · {activeAlbum.trackCount}{" "}
                    {activeAlbum.trackCount === 1 ? "track" : "tracks"}
                  </Text>
                  <View className="mt-3 flex-row items-center" style={{ gap: 8 }}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() =>
                        void controller.playFromList(visibleTracks, 0, activeAlbum.album)
                      }
                      style={{ backgroundColor: tokens.accent }}
                      className="h-9 flex-row items-center rounded-full px-4 active:opacity-90"
                    >
                      <Play size={14} color="#ffffff" fill="#ffffff" />
                      <Text className="ml-1.5 text-xs font-semibold text-white">Play</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() =>
                        void controller.playShuffledList(visibleTracks, activeAlbum.album)
                      }
                      style={{ borderColor: tokens.borderStrong, borderWidth: 1 }}
                      className="h-9 flex-row items-center rounded-full bg-elevated px-3.5 active:opacity-80"
                    >
                      <Shuffle size={13} color={tokens.inkSecondary} strokeWidth={2} />
                      <Text className="ml-1.5 text-xs font-medium text-ink">Shuffle</Text>
                    </Pressable>
                  </View>
                </View>
              </View>
            ) : section === "home" && selectedArtist === null ? (
              <View className="mb-2" style={{ gap: 20 }}>
                {/* Compact Mobile Pill Chip Strip matching Grace Web 1:1 */}
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ paddingHorizontal: 4, gap: 8 }}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void controller.playShuffleAll()}
                    style={{ borderColor: tokens.accentSoft, borderWidth: 1 }}
                    className="h-9 flex-row items-center rounded-full bg-active px-3.5 active:opacity-85"
                  >
                    <Shuffle size={14} color={tokens.accent} strokeWidth={2} />
                    <Text className="ml-1.5 text-xs font-medium text-ink">Shuffle</Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setSection("favorites")}
                    style={{ borderColor: tokens.border, borderWidth: 1 }}
                    className="h-9 flex-row items-center rounded-full bg-surface px-3.5 active:opacity-80"
                  >
                    <Heart size={14} color={tokens.inkSecondary} strokeWidth={1.9} />
                    <Text className="ml-1.5 text-xs font-medium text-ink-secondary">Favorites</Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setSection("artists")}
                    style={{ borderColor: tokens.border, borderWidth: 1 }}
                    className="h-9 flex-row items-center rounded-full bg-surface px-3.5 active:opacity-80"
                  >
                    <Users size={14} color={tokens.inkSecondary} strokeWidth={1.9} />
                    <Text className="ml-1.5 text-xs font-medium text-ink-secondary">Artists</Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setSection("albums")}
                    style={{ borderColor: tokens.border, borderWidth: 1 }}
                    className="h-9 flex-row items-center rounded-full bg-surface px-3.5 active:opacity-80"
                  >
                    <Disc3 size={14} color={tokens.inkSecondary} strokeWidth={1.9} />
                    <Text className="ml-1.5 text-xs font-medium text-ink-secondary">Albums</Text>
                  </Pressable>
                </ScrollView>

                {/* Albums Artwork Shelf: single clean "Albums >" heading matching Grace Web */}
                {albums.length > 0 ? (
                  <View>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setSection("albums")}
                      className="mb-1.5 flex-row items-center self-start px-1 py-1 active:opacity-75"
                      style={{ gap: 2 }}
                    >
                      <Text className="text-[15px] font-semibold tracking-tight text-ink">
                        Albums
                      </Text>
                      <ChevronRight size={16} color={tokens.inkMuted} strokeWidth={2} />
                    </Pressable>

                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={{ paddingHorizontal: 0, gap: 4 }}
                    >
                      {albums.slice(0, 16).map((item) => (
                        <AlbumCard
                          key={item.key}
                          item={item}
                          serverUrl={state.serverUrl}
                          authToken={state.authToken}
                          tokens={tokens}
                          artSize={124}
                          className="w-[136px]"
                          isActive={
                            state.currentTrack !== null &&
                            `${state.currentTrack.album}::${state.currentTrack.artist}` === item.key
                          }
                          onPress={() => setSelectedAlbumKey(item.key)}
                        />
                      ))}
                    </ScrollView>
                  </View>
                ) : null}

                {/* Clean Sentence-Case Songs Heading */}
                <View className="px-1">
                  <Text className="text-[15px] font-semibold tracking-tight text-ink">Songs</Text>
                </View>
              </View>
            ) : undefined
          }
          ListEmptyComponent={
            <View className="items-center py-12">
              <Text className="text-sm text-ink-secondary">
                {section === "favorites" ? "No favorite songs yet." : "No songs here yet."}
              </Text>
            </View>
          }
          renderItem={({ item, index }) => (
            <TrackRow
              track={item}
              serverUrl={state.serverUrl}
              authToken={state.authToken}
              tokens={tokens}
              isActive={state.currentTrack?.id === item.id}
              isPlaying={isPlaying}
              isFavorite={state.favoriteIds.has(item.id)}
              onPress={() =>
                void controller.playFromList(
                  visibleTracks,
                  index,
                  activeAlbum?.album ??
                    selectedArtist ??
                    (section === "favorites" ? "Favorites" : "Library"),
                )
              }
              onOpenActions={() => setActionTrack(item)}
            />
          )}
        />
      )}

      {/* Symfonium Full-Bleed Tonal-Progress Mini-Player matching Grace Web 1:1 */}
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
        onOpenNowPlaying={() => setNowPlayingOpen(true)}
        onTogglePlay={() => controller.togglePlay()}
        onNext={() => controller.playNext()}
      />

      {/* Atmospheric Blurred-Cover Now Playing Modal */}
      <NowPlayingModal
        visible={nowPlayingOpen}
        state={state}
        topInset={insets.top}
        bottomInset={insets.bottom}
        onClose={() => setNowPlayingOpen(false)}
        onTogglePlay={() => controller.togglePlay()}
        onPrevious={() => controller.playPrevious()}
        onNext={() => controller.playNext()}
        onSeekTo={(ms) => controller.seekTo(ms)}
        onToggleShuffle={() => controller.toggleShuffle()}
        onCycleRepeat={() => controller.cycleRepeatMode()}
        onToggleFavorite={() => {
          if (state.currentTrack !== null) controller.toggleFavorite(state.currentTrack.id);
        }}
        onOpenQueue={() => setQueueOpen(true)}
        onOpenDsp={() => setDspOpen(true)}
        onOpenSleepTimer={() => setSleepTimerOpen(true)}
        onOpenMoreActions={() => {
          if (state.currentTrack !== null) setActionTrack(state.currentTrack);
        }}
        onAdjustLyricsOffset={(delta) => controller.adjustLyricsOffset(delta)}
      />

      {/* Unified Command Palette / Instant FTS5 Search Modal */}
      <SearchModal
        visible={searchOpen}
        query={state.query}
        tracks={state.tracks}
        serverUrl={state.serverUrl}
        authToken={state.authToken}
        tokens={tokens}
        topInset={insets.top}
        bottomInset={insets.bottom}
        onChangeQuery={(q) => controller.searchLocal(q)}
        onSelectTrack={(_track, idx) => void controller.playFromList(state.tracks, idx, "Search")}
        onShuffleAll={() => void controller.playShuffleAll()}
        onSyncLibrary={() => void controller.syncLibrary()}
        onOpenSettings={() => setSettingsOpen(true)}
        onClose={() => setSearchOpen(false)}
      />

      {/* Full T3 Code Settings Modal with All 6 Built-In Themes */}
      <SettingsModal
        visible={settingsOpen}
        state={state}
        resolvedAppearance={resolvedAppearance}
        tokens={tokens}
        topInset={insets.top}
        bottomInset={insets.bottom}
        onClose={() => setSettingsOpen(false)}
        onSetAppearanceMode={(mode) => controller.setAppearanceMode(mode)}
        onSetThemeId={(id) => controller.setThemeId(id)}
        onSetServerUrl={(url) => controller.setServerUrl(url)}
        onSetAuthToken={(token) => controller.setAuthToken(token)}
        onSignInAuthelia={openAutheliaSignIn}
        onSyncNow={() => void controller.syncLibrary()}
        onDisconnect={() => controller.setAuthToken("")}
        onSetReplayGainMode={(mode) => controller.setReplayGainMode(mode)}
        onSetNetworkProfile={(profile) => controller.setNetworkProfile(profile)}
        onUpdateLyricsPrefs={(patch) => controller.updateLyricsPrefs(patch)}
        onAdjustLyricsOffset={(delta) => controller.adjustLyricsOffset(delta)}
      />

      {/* Bottom Sheets: Queue, DSP, Sleep Timer, Track Actions */}
      <QueueSheet
        visible={queueOpen}
        queue={activeQueue}
        currentIndex={state.currentIndex}
        serverUrl={state.serverUrl}
        authToken={state.authToken}
        tokens={tokens}
        bottomInset={insets.bottom}
        onSelectIndex={(idx) => controller.jumpToQueueIndex(idx)}
        onClose={() => setQueueOpen(false)}
      />

      <AudioDspSheet
        visible={dspOpen}
        replayGainMode={state.replayGainMode}
        network={state.network}
        tokens={tokens}
        bottomInset={insets.bottom}
        onSetReplayGainMode={(mode) => controller.setReplayGainMode(mode)}
        onSetNetworkProfile={(profile) => controller.setNetworkProfile(profile)}
        onClose={() => setDspOpen(false)}
      />

      <SleepTimerSheet
        visible={sleepTimerOpen}
        mode={state.sleepTimerMode}
        tokens={tokens}
        bottomInset={insets.bottom}
        onSelect={(setting) => controller.setSleepTimer(setting)}
        onClose={() => setSleepTimerOpen(false)}
      />

      <TrackActionSheet
        track={actionTrack}
        isFavorite={actionTrack !== null && state.favoriteIds.has(actionTrack.id)}
        tokens={tokens}
        bottomInset={insets.bottom}
        onClose={() => setActionTrack(null)}
        onPlayNext={(track) => controller.playNextInQueue(track)}
        onAddToQueue={(track) => controller.addToQueue(track)}
        onToggleFavorite={(track) => controller.toggleFavorite(track.id)}
        onViewAlbum={(track) => {
          setNowPlayingOpen(false);
          setSelectedArtist(null);
          setSelectedAlbumKey(`${track.album}::${track.artist}`);
        }}
        onViewArtist={(track) => {
          setNowPlayingOpen(false);
          setSelectedAlbumKey(null);
          setSelectedArtist(track.artist);
        }}
      />
    </View>
  );
}

export function App() {
  return (
    <SafeAreaProvider>
      <GraceMobileShell />
    </SafeAreaProvider>
  );
}

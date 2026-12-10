import {
  ArrowLeft,
  ChevronDown,
  Disc3,
  Heart,
  ListMusic,
  LogIn,
  MicVocal,
  Minus,
  Monitor,
  Moon,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Repeat1,
  Search,
  Settings,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Sun,
  X,
} from "lucide-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  FlatList,
  Image,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";

import { getMobileGraceController } from "./runtime/nativeController.ts";
import {
  type MobileAppearanceMode,
  type MobileThemePalette,
  NOW_PLAYING_STAGE,
  T3_DARK_PALETTE,
  T3_LIGHT_PALETTE,
} from "./theme.ts";

const formatDuration = (ms: number): string => {
  const secs = Math.max(0, Math.floor(ms / 1_000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
};

const formatCacheMb = (bytes: number): string => {
  if (bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  return mb < 0.1 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${mb.toFixed(1)} MB`;
};

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

const needsWordSpace = (current: string, next: string | undefined): boolean => {
  if (next === undefined) return false;
  if (CJK_CHAR_RE.test(current) && CJK_CHAR_RE.test(next)) return false;
  return true;
};

const coverUriFor = (serverUrl: string, coverHash?: string): string | null => {
  if (coverHash === undefined) return null;
  const base = serverUrl.trim().replace(/\/+$/u, "");
  return `${base}/api/covers/${encodeURIComponent(coverHash)}`;
};

type MobileSection = "songs" | "albums" | "artists" | "favorites";

const SECTIONS: ReadonlyArray<{ readonly id: MobileSection; readonly label: string }> = [
  { id: "songs", label: "Songs" },
  { id: "albums", label: "Albums" },
  { id: "artists", label: "Artists" },
  { id: "favorites", label: "Favorites" },
];

const APPEARANCE_OPTIONS: ReadonlyArray<{
  readonly id: MobileAppearanceMode;
  readonly label: string;
}> = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

export function App() {
  return (
    <SafeAreaProvider>
      <GraceMobileShell />
    </SafeAreaProvider>
  );
}

function GraceMobileShell() {
  const insets = useSafeAreaInsets();
  const systemScheme = useColorScheme();
  const controller = getMobileGraceController();
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  const [section, setSection] = useState<MobileSection>("songs");
  const [selectedAlbumKey, setSelectedAlbumKey] = useState<string | null>(null);
  const [selectedArtist, setSelectedArtist] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [stageOpen, setStageOpen] = useState(false);
  const [inlineLyricsOpen, setInlineLyricsOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [dspSheetOpen, setDspSheetOpen] = useState(false);
  const [scrubberWidth, setScrubberWidth] = useState(280);

  const palette: MobileThemePalette =
    state.appearanceMode === "light"
      ? T3_LIGHT_PALETTE
      : state.appearanceMode === "dark"
        ? T3_DARK_PALETTE
        : systemScheme === "light"
          ? T3_LIGHT_PALETTE
          : T3_DARK_PALETTE;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribes to React Native Linking deep-link events for grace://auth/callback
  useEffect(() => {
    const handleCallbackUrl = (url: string | null | undefined) => {
      if (typeof url !== "string" || !url.startsWith("grace://auth/callback")) return;
      const match = /[?&]code=([^&]+)/u.exec(url);
      if (match?.[1] === undefined) return;
      const code = decodeURIComponent(match[1]);
      setSettingsOpen(false);
      void controller.exchangeMobileLoginCode(code);
    };

    void Linking.getInitialURL().then(handleCallbackUrl);
    const sub = Linking.addEventListener("url", (event) => handleCallbackUrl(event.url));
    return () => {
      sub.remove();
    };
  }, [controller]);

  const openAutheliaLogin = () => {
    void Linking.openURL(controller.getMobileLoginUrl());
  };

  const isSignedIn = state.authToken.trim().length > 0;
  const currentTrack = state.currentTrack;
  const isPlaying = state.playback.state === "playing";
  const isFavorite = currentTrack !== null && state.favoriteIds.has(currentTrack.id);
  const progressRatio =
    state.playback.durationMs > 0
      ? Math.min(1, Math.max(0, state.playback.positionMs / state.playback.durationMs))
      : 0;
  const currentCoverUri = coverUriFor(state.serverUrl, currentTrack?.coverHash);
  const coverHeaders = isSignedIn
    ? { Authorization: `Bearer ${state.authToken.trim()}` }
    : undefined;

  const favoriteTracks = state.tracks.filter((track) => state.favoriteIds.has(track.id));

  const albumMap = new Map<
    string,
    {
      readonly key: string;
      readonly album: string;
      readonly artist: string;
      readonly coverHash?: string | undefined;
      readonly trackCount: number;
    }
  >();
  const artistMap = new Map<
    string,
    {
      readonly artist: string;
      readonly trackCount: number;
      readonly coverHash?: string | undefined;
    }
  >();

  for (const track of state.tracks) {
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
      albumMap.set(albumKey, { ...existingAlbum, trackCount: existingAlbum.trackCount + 1 });
    }

    const existingArtist = artistMap.get(track.artist);
    if (existingArtist === undefined) {
      artistMap.set(track.artist, {
        artist: track.artist,
        trackCount: 1,
        coverHash: track.coverHash,
      });
    } else {
      artistMap.set(track.artist, {
        ...existingArtist,
        trackCount: existingArtist.trackCount + 1,
      });
    }
  }

  const albums = Array.from(albumMap.values());
  const artists = Array.from(artistMap.values()).sort((a, b) => a.artist.localeCompare(b.artist));

  const visibleTracks = state.tracks.filter((track) => {
    if (selectedAlbumKey !== null) {
      return `${track.album}::${track.artist}` === selectedAlbumKey;
    }
    if (selectedArtist !== null) {
      return track.artist === selectedArtist;
    }
    if (section === "favorites") {
      return state.favoriteIds.has(track.id);
    }
    return true;
  });

  const activeAlbum = selectedAlbumKey !== null ? (albumMap.get(selectedAlbumKey) ?? null) : null;

  const playVisibleAt = (index: number) => {
    const target = visibleTracks[index];
    if (target === undefined) return;
    const globalIdx = state.tracks.findIndex((item) => item.id === target.id);
    if (globalIdx >= 0) {
      void controller.playTrackAt(globalIdx);
    }
  };

  const shuffleAll = () => {
    if (state.tracks.length === 0) return;
    if (!state.shuffle) controller.toggleShuffle();
    void controller.playTrackAt(0);
  };

  const topInset = Math.max(insets.top, 12);
  const bottomInset = Math.max(insets.bottom, 10);

  return (
    <View style={[styles.root, { backgroundColor: palette.screen }]}>
      <StatusBar barStyle={palette.isDark ? "light-content" : "dark-content"} />

      {/* T3 Code Header Bar */}
      <View
        style={[
          styles.header,
          {
            paddingTop: topInset + 6,
            backgroundColor: palette.screen,
            borderBottomColor: palette.separator,
          },
        ]}
      >
        {activeAlbum !== null || selectedArtist !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back to library"
            style={styles.backRow}
            onPress={() => {
              setSelectedAlbumKey(null);
              setSelectedArtist(null);
            }}
          >
            <ArrowLeft size={20} color={palette.foreground} strokeWidth={2} />
            <Text numberOfLines={1} style={[styles.breadcrumbTitle, { color: palette.foreground }]}>
              {activeAlbum !== null ? activeAlbum.album : selectedArtist}
            </Text>
          </Pressable>
        ) : (
          <View style={styles.wordmarkRow} accessibilityRole="header">
            <Text style={[styles.wordmarkPrimary, { color: palette.foreground }]}>Grace</Text>
            <Text style={[styles.wordmarkSecondary, { color: palette.foregroundMuted }]}>
              Music
            </Text>
          </View>
        )}

        <View style={styles.headerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Search library"
            style={({ pressed }) => [
              styles.iconBtn,
              { backgroundColor: pressed ? palette.groupedCard : "transparent" },
            ]}
            onPress={() => setSearchOpen((prev) => !prev)}
          >
            <Search size={19} color={palette.foregroundSecondary} strokeWidth={1.9} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Open settings"
            style={({ pressed }) => [
              styles.iconBtn,
              { backgroundColor: pressed ? palette.groupedCard : "transparent" },
            ]}
            onPress={() => setSettingsOpen(true)}
          >
            <Settings size={19} color={palette.foregroundSecondary} strokeWidth={1.9} />
          </Pressable>
        </View>
      </View>

      {/* Inline Search Bar */}
      {searchOpen ? (
        <View
          style={[
            styles.searchWrap,
            {
              backgroundColor: palette.screen,
              borderBottomColor: palette.separator,
            },
          ]}
        >
          <View
            style={[
              styles.searchBox,
              {
                backgroundColor: palette.groupedCard,
                borderColor: palette.border,
              },
            ]}
          >
            <Search size={16} color={palette.foregroundMuted} strokeWidth={2} />
            <TextInput
              style={[styles.searchInput, { color: palette.foreground }]}
              value={state.query}
              onChangeText={(text) => controller.searchLocal(text)}
              placeholder="Search songs, albums, artists..."
              placeholderTextColor={palette.foregroundMuted}
              autoFocus
              returnKeyType="search"
            />
            {state.query.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear search"
                onPress={() => controller.searchLocal("")}
                hitSlop={8}
              >
                <X size={16} color={palette.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* Compact Single-Line Status Banner */}
      {state.statusMessage !== null ? (
        <View
          style={[
            styles.statusBanner,
            {
              backgroundColor: palette.groupedCard,
              borderColor: palette.border,
            },
          ]}
        >
          <Text
            numberOfLines={2}
            style={[styles.statusText, { color: palette.foregroundSecondary }]}
          >
            {state.statusMessage}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss notice"
            onPress={() => controller.dismissStatusMessage()}
            hitSlop={8}
          >
            <X size={15} color={palette.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}

      {/* Compact Filter Strip */}
      {activeAlbum === null && selectedArtist === null && state.tracks.length > 0 ? (
        <View style={styles.filterStrip}>
          <View style={styles.filterChips}>
            {SECTIONS.map((tab) => {
              const active = section === tab.id;
              return (
                <Pressable
                  key={tab.id}
                  accessibilityRole="button"
                  onPress={() => setSection(tab.id)}
                  style={[
                    styles.filterChip,
                    active
                      ? { backgroundColor: palette.groupedCard, borderColor: palette.border }
                      : { backgroundColor: "transparent", borderColor: "transparent" },
                  ]}
                >
                  <Text
                    style={[
                      styles.filterChipText,
                      {
                        color: active ? palette.foreground : palette.foregroundMuted,
                        fontWeight: active ? "600" : "500",
                      },
                    ]}
                  >
                    {tab.id === "favorites" && favoriteTracks.length > 0
                      ? `${tab.label} ${favoriteTracks.length}`
                      : tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Shuffle library"
            onPress={shuffleAll}
            style={[
              styles.shuffleChip,
              { backgroundColor: palette.card, borderColor: palette.border },
            ]}
          >
            <Shuffle size={14} color={palette.foregroundSecondary} strokeWidth={2} />
          </Pressable>
        </View>
      ) : null}

      {/* Main Content */}
      {section === "albums" && activeAlbum === null && selectedArtist === null ? (
        <FlatList
          data={albums}
          keyExtractor={(item) => item.key}
          numColumns={2}
          columnWrapperStyle={styles.albumGridRow}
          contentContainerStyle={styles.listContent}
          renderItem={({ item }) => {
            const uri = coverUriFor(state.serverUrl, item.coverHash);
            return (
              <Pressable
                accessibilityRole="button"
                style={[
                  styles.albumCard,
                  { backgroundColor: palette.card, borderColor: palette.border },
                ]}
                onPress={() => setSelectedAlbumKey(item.key)}
              >
                {uri !== null ? (
                  <Image
                    source={coverHeaders !== undefined ? { uri, headers: coverHeaders } : { uri }}
                    style={styles.albumGridArt}
                  />
                ) : (
                  <View
                    style={[
                      styles.albumGridArt,
                      styles.artFallback,
                      { backgroundColor: palette.groupedCard },
                    ]}
                  >
                    <Disc3 size={28} color={palette.foregroundMuted} strokeWidth={1.6} />
                  </View>
                )}
                <View style={styles.albumCardMeta}>
                  <Text
                    numberOfLines={1}
                    style={[styles.albumCardTitle, { color: palette.foreground }]}
                  >
                    {item.album}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[styles.albumCardSub, { color: palette.foregroundMuted }]}
                  >
                    {item.artist}
                  </Text>
                </View>
              </Pressable>
            );
          }}
        />
      ) : section === "artists" && activeAlbum === null && selectedArtist === null ? (
        <FlatList
          data={artists}
          keyExtractor={(item) => item.artist}
          contentContainerStyle={styles.listContent}
          ItemSeparatorComponent={() => (
            <View style={[styles.rowSeparator, { backgroundColor: palette.separator }]} />
          )}
          renderItem={({ item }) => {
            const uri = coverUriFor(state.serverUrl, item.coverHash);
            return (
              <Pressable
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.artistRow,
                  { backgroundColor: pressed ? palette.rowActive : "transparent" },
                ]}
                onPress={() => setSelectedArtist(item.artist)}
              >
                {uri !== null ? (
                  <Image
                    source={coverHeaders !== undefined ? { uri, headers: coverHeaders } : { uri }}
                    style={styles.artistAvatar}
                  />
                ) : (
                  <View
                    style={[
                      styles.artistAvatar,
                      styles.artFallback,
                      { backgroundColor: palette.groupedCard },
                    ]}
                  >
                    <Text style={[styles.avatarInitial, { color: palette.foregroundSecondary }]}>
                      {item.artist.slice(0, 1).toUpperCase()}
                    </Text>
                  </View>
                )}
                <View style={styles.trackMeta}>
                  <Text
                    numberOfLines={1}
                    style={[styles.trackTitle, { color: palette.foreground }]}
                  >
                    {item.artist}
                  </Text>
                  <Text style={[styles.trackSub, { color: palette.foregroundMuted }]}>
                    {item.trackCount} {item.trackCount === 1 ? "song" : "songs"}
                  </Text>
                </View>
              </Pressable>
            );
          }}
        />
      ) : (
        <FlatList
          data={visibleTracks}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          ListHeaderComponent={
            section === "songs" &&
            activeAlbum === null &&
            selectedArtist === null &&
            state.query.length === 0 &&
            albums.length > 0 ? (
              <View style={styles.railSection}>
                <View style={styles.sectionHeaderRow}>
                  <Text style={[styles.sectionLabel, { color: palette.foregroundMuted }]}>
                    ALBUMS
                  </Text>
                  <Pressable onPress={() => setSection("albums")} hitSlop={8}>
                    <Text style={[styles.sectionAction, { color: palette.primary }]}>
                      See all ({albums.length})
                    </Text>
                  </Pressable>
                </View>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.albumRailContent}
                >
                  {albums.slice(0, 14).map((item) => {
                    const uri = coverUriFor(state.serverUrl, item.coverHash);
                    return (
                      <Pressable
                        key={item.key}
                        accessibilityRole="button"
                        style={styles.railCard}
                        onPress={() => setSelectedAlbumKey(item.key)}
                      >
                        {uri !== null ? (
                          <Image
                            source={
                              coverHeaders !== undefined ? { uri, headers: coverHeaders } : { uri }
                            }
                            style={[styles.railArt, { borderColor: palette.border }]}
                          />
                        ) : (
                          <View
                            style={[
                              styles.railArt,
                              styles.artFallback,
                              { backgroundColor: palette.groupedCard, borderColor: palette.border },
                            ]}
                          >
                            <Disc3 size={26} color={palette.foregroundMuted} strokeWidth={1.6} />
                          </View>
                        )}
                        <Text
                          numberOfLines={1}
                          style={[styles.railTitle, { color: palette.foreground }]}
                        >
                          {item.album}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[styles.railSub, { color: palette.foregroundMuted }]}
                        >
                          {item.artist}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
                <Text
                  style={[
                    styles.sectionLabel,
                    styles.songsSectionLabel,
                    { color: palette.foregroundMuted },
                  ]}
                >
                  SONGS ({visibleTracks.length})
                </Text>
              </View>
            ) : undefined
          }
          ListEmptyComponent={
            <View
              style={[
                styles.emptyCard,
                { backgroundColor: palette.card, borderColor: palette.border },
              ]}
            >
              <View style={[styles.emptyIconBox, { backgroundColor: palette.groupedCard }]}>
                <Disc3 size={24} color={palette.foregroundSecondary} strokeWidth={1.7} />
              </View>
              <Text style={[styles.emptyTitle, { color: palette.foreground }]}>
                {state.query.length > 0
                  ? "No matching songs"
                  : section === "favorites"
                    ? "No favorite songs yet"
                    : "Connect to Grace"}
              </Text>
              <Text style={[styles.emptyBody, { color: palette.foregroundMuted }]}>
                {state.query.length > 0
                  ? "Try a different song, artist, or album name."
                  : section === "favorites"
                    ? "Tap the heart on any song to pin it here."
                    : "Sign in with Authelia to sync your lossless library and word-synced lyrics."}
              </Text>
              {state.query.length === 0 && section !== "favorites" ? (
                <View style={styles.emptyActions}>
                  <Pressable
                    accessibilityRole="button"
                    style={[styles.prominentBtn, { backgroundColor: palette.prominentAction }]}
                    onPress={() => {
                      if (isSignedIn) {
                        void controller.syncLibrary();
                      } else {
                        openAutheliaLogin();
                      }
                    }}
                  >
                    <LogIn size={16} color={palette.prominentActionForeground} strokeWidth={2} />
                    <Text
                      style={[
                        styles.prominentBtnText,
                        { color: palette.prominentActionForeground },
                      ]}
                    >
                      {isSignedIn
                        ? state.isSyncing
                          ? "Syncing library..."
                          : "Sync library now"
                        : "Sign in with Authelia"}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setSettingsOpen(true)}
                    style={styles.secondaryLinkBtn}
                  >
                    <Text style={[styles.secondaryLinkText, { color: palette.foregroundMuted }]}>
                      Server settings
                    </Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          }
          ItemSeparatorComponent={() => (
            <View style={[styles.rowSeparator, { backgroundColor: palette.separator }]} />
          )}
          renderItem={({ item, index }) => {
            const isActive = currentTrack?.id === item.id;
            const isFav = state.favoriteIds.has(item.id);
            const thumbUri = coverUriFor(state.serverUrl, item.coverHash);
            return (
              <Pressable
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.trackRow,
                  {
                    backgroundColor: isActive
                      ? palette.rowActive
                      : pressed
                        ? palette.rowActive
                        : "transparent",
                  },
                ]}
                onPress={() => playVisibleAt(index)}
              >
                {thumbUri !== null ? (
                  <Image
                    source={
                      coverHeaders !== undefined
                        ? { uri: thumbUri, headers: coverHeaders }
                        : { uri: thumbUri }
                    }
                    style={[styles.trackThumb, { borderColor: palette.border }]}
                  />
                ) : (
                  <View
                    style={[
                      styles.trackThumb,
                      styles.artFallback,
                      { backgroundColor: palette.groupedCard, borderColor: palette.border },
                    ]}
                  >
                    <Text style={[styles.thumbInitial, { color: palette.foregroundMuted }]}>
                      {(item.album || item.title).slice(0, 1).toUpperCase()}
                    </Text>
                  </View>
                )}

                <View style={styles.trackMeta}>
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.trackTitle,
                      { color: isActive ? palette.primary : palette.foreground },
                    ]}
                  >
                    {item.title}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[styles.trackSub, { color: palette.foregroundMuted }]}
                  >
                    {item.artist} · {item.album}
                  </Text>
                </View>

                {isFav ? (
                  <Heart size={14} color={palette.primary} fill={palette.primary} strokeWidth={2} />
                ) : null}
                <Text style={[styles.trackDuration, { color: palette.foregroundMuted }]}>
                  {formatDuration(item.durationMs)}
                </Text>
              </Pressable>
            );
          }}
        />
      )}

      {/* Symfonium Full-Bleed Tonal-Progress Mini-Player */}
      <View
        style={[
          styles.miniShell,
          {
            backgroundColor: palette.miniPlayerBg,
            borderTopColor: palette.border,
            paddingBottom: bottomInset,
          },
        ]}
      >
        <View style={styles.miniProgressTrack}>
          <View
            style={[
              styles.miniTonalFill,
              {
                width: `${progressRatio * 100}%`,
                backgroundColor: palette.miniPlayerFill,
              },
            ]}
          />
          <View style={styles.miniBody}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open now playing"
              disabled={currentTrack === null}
              style={styles.miniTrackTouch}
              onPress={() => setStageOpen(true)}
            >
              {currentCoverUri !== null ? (
                <Image
                  source={
                    coverHeaders !== undefined
                      ? { uri: currentCoverUri, headers: coverHeaders }
                      : { uri: currentCoverUri }
                  }
                  style={[styles.miniThumb, { borderColor: palette.border }]}
                />
              ) : (
                <View
                  style={[
                    styles.miniThumb,
                    styles.artFallback,
                    { backgroundColor: palette.groupedCard, borderColor: palette.border },
                  ]}
                >
                  <Disc3 size={18} color={palette.foregroundMuted} strokeWidth={1.8} />
                </View>
              )}
              <View style={styles.miniMeta}>
                <Text numberOfLines={1} style={[styles.miniTitle, { color: palette.foreground }]}>
                  {currentTrack !== null ? currentTrack.title : "Nothing playing"}
                </Text>
                <Text
                  numberOfLines={1}
                  style={[styles.miniArtist, { color: palette.foregroundMuted }]}
                >
                  {currentTrack !== null ? currentTrack.artist : "Select a song to listen"}
                </Text>
              </View>
            </Pressable>

            <View style={styles.miniControls}>
              {currentTrack !== null ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={isFavorite ? "Remove favorite" : "Favorite song"}
                  style={styles.miniIconBtn}
                  onPress={() => controller.toggleFavorite(currentTrack.id)}
                >
                  <Heart
                    size={18}
                    color={isFavorite ? palette.primary : palette.foregroundSecondary}
                    fill={isFavorite ? palette.primary : "none"}
                    strokeWidth={1.9}
                  />
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={isPlaying ? "Pause" : "Play"}
                style={styles.miniIconBtn}
                onPress={() => controller.togglePlay()}
              >
                {isPlaying ? (
                  <Pause size={20} color={palette.foreground} fill={palette.foreground} />
                ) : (
                  <Play size={20} color={palette.foreground} fill={palette.foreground} />
                )}
              </Pressable>
              {currentTrack !== null ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Next song"
                  style={styles.miniIconBtn}
                  onPress={() => controller.playNext()}
                >
                  <SkipForward size={19} color={palette.foregroundSecondary} strokeWidth={1.9} />
                </Pressable>
              ) : null}
            </View>
          </View>
        </View>
      </View>

      {/* T3 Code Settings Modal */}
      <Modal
        visible={settingsOpen}
        animationType="slide"
        onRequestClose={() => setSettingsOpen(false)}
      >
        <View style={[styles.modalRoot, { backgroundColor: palette.screen }]}>
          <View
            style={[
              styles.modalHeader,
              {
                paddingTop: topInset + 8,
                borderBottomColor: palette.separator,
              },
            ]}
          >
            <Text style={[styles.modalTitle, { color: palette.foreground }]}>Settings</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => setSettingsOpen(false)}
              style={[
                styles.modalDoneBtn,
                { backgroundColor: palette.groupedCard, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.modalDoneText, { color: palette.foreground }]}>Done</Text>
            </Pressable>
          </View>

          <ScrollView
            contentContainerStyle={[styles.settingsScroll, { paddingBottom: bottomInset + 24 }]}
          >
            {/* Account & Server */}
            <Text style={[styles.settingsGroupTitle, { color: palette.foregroundMuted }]}>
              ACCOUNT & SERVER
            </Text>
            <View
              style={[
                styles.settingsGroup,
                { backgroundColor: palette.card, borderColor: palette.border },
              ]}
            >
              <View style={styles.settingsFieldBlock}>
                <View style={styles.settingsRowBetween}>
                  <Text style={[styles.settingsLabel, { color: palette.foreground }]}>
                    Server URL
                  </Text>
                  <Text
                    style={[
                      styles.settingsBadge,
                      { color: isSignedIn ? palette.success : palette.foregroundMuted },
                    ]}
                  >
                    {isSignedIn ? "Signed in" : "Not signed in"}
                  </Text>
                </View>
                <TextInput
                  style={[
                    styles.settingsInput,
                    {
                      backgroundColor: palette.groupedCard,
                      borderColor: palette.border,
                      color: palette.foreground,
                    },
                  ]}
                  value={state.serverUrl}
                  onChangeText={(text) => controller.setServerUrl(text)}
                  placeholder="https://grace.c-137.me"
                  placeholderTextColor={palette.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              </View>

              <View style={[styles.settingsDivider, { backgroundColor: palette.separator }]} />

              <View style={styles.settingsButtonsRow}>
                <Pressable
                  accessibilityRole="button"
                  style={[
                    styles.prominentBtn,
                    styles.settingsHalfBtn,
                    { backgroundColor: palette.prominentAction },
                  ]}
                  onPress={openAutheliaLogin}
                >
                  <LogIn size={15} color={palette.prominentActionForeground} strokeWidth={2} />
                  <Text
                    style={[styles.prominentBtnText, { color: palette.prominentActionForeground }]}
                  >
                    {isSignedIn ? "Re-sign in" : "Sign in"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  disabled={state.isSyncing}
                  style={[
                    styles.outlineBtn,
                    styles.settingsHalfBtn,
                    { backgroundColor: palette.groupedCard, borderColor: palette.border },
                  ]}
                  onPress={() => void controller.syncLibrary()}
                >
                  <RefreshCw size={15} color={palette.foreground} strokeWidth={2} />
                  <Text style={[styles.outlineBtnText, { color: palette.foreground }]}>
                    {state.isSyncing ? "Syncing..." : "Sync library"}
                  </Text>
                </Pressable>
              </View>
            </View>

            {/* Appearance */}
            <Text style={[styles.settingsGroupTitle, { color: palette.foregroundMuted }]}>
              APPEARANCE
            </Text>
            <View
              style={[
                styles.settingsGroup,
                { backgroundColor: palette.card, borderColor: palette.border },
              ]}
            >
              <View style={styles.settingsFieldBlock}>
                <Text style={[styles.settingsLabel, { color: palette.foreground }]}>Theme</Text>
                <Text style={[styles.settingsDesc, { color: palette.foregroundMuted }]}>
                  Follows T3 Code light and dark tokens. Now Playing keeps its dark stage.
                </Text>
                <View
                  style={[
                    styles.segmentedTrack,
                    { backgroundColor: palette.groupedCard, borderColor: palette.border },
                  ]}
                >
                  {APPEARANCE_OPTIONS.map((opt) => {
                    const active = state.appearanceMode === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        accessibilityRole="button"
                        onPress={() => controller.setAppearanceMode(opt.id)}
                        style={[
                          styles.segmentedBtn,
                          active
                            ? { backgroundColor: palette.card, borderColor: palette.border }
                            : undefined,
                        ]}
                      >
                        {opt.id === "system" ? (
                          <Monitor
                            size={14}
                            color={active ? palette.foreground : palette.foregroundMuted}
                          />
                        ) : opt.id === "light" ? (
                          <Sun
                            size={14}
                            color={active ? palette.foreground : palette.foregroundMuted}
                          />
                        ) : (
                          <Moon
                            size={14}
                            color={active ? palette.foreground : palette.foregroundMuted}
                          />
                        )}
                        <Text
                          style={[
                            styles.segmentedText,
                            { color: active ? palette.foreground : palette.foregroundMuted },
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>

            {/* Audio & Playback */}
            <Text style={[styles.settingsGroupTitle, { color: palette.foregroundMuted }]}>
              AUDIO & PLAYBACK
            </Text>
            <View
              style={[
                styles.settingsGroup,
                { backgroundColor: palette.card, borderColor: palette.border },
              ]}
            >
              <View style={styles.settingsFieldBlock}>
                <Text style={[styles.settingsLabel, { color: palette.foreground }]}>
                  Streaming quality
                </Text>
                <View
                  style={[
                    styles.segmentedTrack,
                    { backgroundColor: palette.groupedCard, borderColor: palette.border },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => controller.setNetworkProfile("lan-wifi")}
                    style={[
                      styles.segmentedBtn,
                      state.network === "lan-wifi"
                        ? { backgroundColor: palette.card, borderColor: palette.border }
                        : undefined,
                    ]}
                  >
                    <Text
                      style={[
                        styles.segmentedText,
                        {
                          color:
                            state.network === "lan-wifi"
                              ? palette.foreground
                              : palette.foregroundMuted,
                        },
                      ]}
                    >
                      Wi-Fi (Lossless)
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => controller.setNetworkProfile("cellular")}
                    style={[
                      styles.segmentedBtn,
                      state.network === "cellular"
                        ? { backgroundColor: palette.card, borderColor: palette.border }
                        : undefined,
                    ]}
                  >
                    <Text
                      style={[
                        styles.segmentedText,
                        {
                          color:
                            state.network === "cellular"
                              ? palette.foreground
                              : palette.foregroundMuted,
                        },
                      ]}
                    >
                      Cellular (Opus)
                    </Text>
                  </Pressable>
                </View>
              </View>

              <View style={[styles.settingsDivider, { backgroundColor: palette.separator }]} />

              <Pressable
                accessibilityRole="button"
                style={styles.settingsRowItem}
                onPress={() => controller.cycleReplayGain()}
              >
                <View>
                  <Text style={[styles.settingsLabel, { color: palette.foreground }]}>
                    ReplayGain 2.0
                  </Text>
                  <Text style={[styles.settingsDesc, { color: palette.foregroundMuted }]}>
                    Tap to cycle Track, Album, or Off (-18 LUFS).
                  </Text>
                </View>
                <Text style={[styles.settingsValue, { color: palette.primary }]}>
                  {state.replayGainMode.toUpperCase()}
                </Text>
              </Pressable>
            </View>

            {/* Offline Storage */}
            <Text style={[styles.settingsGroupTitle, { color: palette.foregroundMuted }]}>
              OFFLINE STORAGE
            </Text>
            <View
              style={[
                styles.settingsGroup,
                { backgroundColor: palette.card, borderColor: palette.border },
              ]}
            >
              <View style={styles.settingsRowItem}>
                <Text style={[styles.settingsLabel, { color: palette.foreground }]}>
                  Local library
                </Text>
                <Text style={[styles.settingsValue, { color: palette.foregroundSecondary }]}>
                  {state.trackCount} songs
                </Text>
              </View>
              <View style={[styles.settingsDivider, { backgroundColor: palette.separator }]} />
              <View style={styles.settingsRowItem}>
                <Text style={[styles.settingsLabel, { color: palette.foreground }]}>
                  Sync cursor
                </Text>
                <Text style={[styles.settingsValue, { color: palette.foregroundSecondary }]}>
                  {state.syncCursor}
                </Text>
              </View>
              <View style={[styles.settingsDivider, { backgroundColor: palette.separator }]} />
              <View style={styles.settingsRowItem}>
                <Text style={[styles.settingsLabel, { color: palette.foreground }]}>
                  Audio cache
                </Text>
                <Text style={[styles.settingsValue, { color: palette.foregroundSecondary }]}>
                  {formatCacheMb(state.playback.cacheUsedBytes)}
                </Text>
              </View>
            </View>

            {/* About */}
            <Text style={[styles.settingsGroupTitle, { color: palette.foregroundMuted }]}>
              ABOUT
            </Text>
            <View
              style={[
                styles.settingsGroup,
                { backgroundColor: palette.card, borderColor: palette.border },
              ]}
            >
              <View style={styles.settingsRowItem}>
                <Text style={[styles.settingsLabel, { color: palette.foreground }]}>
                  Grace Music
                </Text>
                <Text style={[styles.settingsValue, { color: palette.foregroundMuted }]}>
                  v0.1.0 · me.c137.grace
                </Text>
              </View>
            </View>
          </ScrollView>
        </View>
      </Modal>

      {/* Atmospheric Dark Now Playing Stage */}
      <Modal visible={stageOpen} animationType="slide" onRequestClose={() => setStageOpen(false)}>
        <View
          style={[styles.stageRoot, { paddingTop: topInset + 6, paddingBottom: bottomInset + 10 }]}
        >
          <StatusBar barStyle="light-content" />

          {/* Stage Top Bar */}
          <View style={styles.stageTopBar}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close now playing"
              style={styles.stageIconBtn}
              onPress={() => setStageOpen(false)}
            >
              <ChevronDown size={22} color={NOW_PLAYING_STAGE.ink} />
            </Pressable>
            <View style={styles.stageCodecPill}>
              <Text style={styles.stageCodecText}>
                {currentTrack !== null
                  ? `${currentTrack.codec.toUpperCase()}${
                      currentTrack.sampleRateHz !== undefined
                        ? ` · ${(currentTrack.sampleRateHz / 1000).toFixed(1).replace(/\.0$/u, "")} kHz`
                        : ""
                    }`
                  : "LOSSLESS"}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Open queue"
              style={styles.stageIconBtn}
              onPress={() => setQueueOpen(true)}
            >
              <ListMusic size={20} color={NOW_PLAYING_STAGE.inkSecondary} />
            </Pressable>
          </View>

          {/* Center Artwork or 120fps Karaoke Lyrics */}
          {inlineLyricsOpen ? (
            <ScrollView
              style={styles.lyricsScroll}
              contentContainerStyle={styles.lyricsScrollContent}
              showsVerticalScrollIndicator={false}
            >
              {state.lyrics !== null && state.lyrics.lines.length > 0 ? (
                state.lyrics.lines.map((line, lineIdx) => {
                  const isActiveLine = lineIdx === state.activeLyric.lineIndex;
                  const isPast =
                    state.activeLyric.lineIndex >= 0 && lineIdx < state.activeLyric.lineIndex;
                  const isDuet = line.voice === "duet";
                  const isBackground = line.voice === "background";
                  const prevVoice =
                    lineIdx > 0 ? state.lyrics?.lines[lineIdx - 1]?.voice : undefined;
                  const showVoiceTag = !isBackground && prevVoice !== line.voice && isDuet;

                  return (
                    <Pressable
                      key={`${line.startMs}-${lineIdx}`}
                      style={[styles.lyricLineBlock, isDuet ? styles.lyricLineRight : undefined]}
                      onPress={() => controller.seekTo(line.startMs)}
                    >
                      {showVoiceTag ? (
                        <Text
                          style={[
                            styles.agentTag,
                            {
                              color: isDuet
                                ? NOW_PLAYING_STAGE.duetSecondary
                                : NOW_PLAYING_STAGE.accent,
                            },
                          ]}
                        >
                          {isDuet ? "Vocal 2" : "Vocal 1"}
                        </Text>
                      ) : null}

                      <Text
                        style={[
                          styles.lyricText,
                          isActiveLine
                            ? styles.lyricTextActive
                            : isPast
                              ? styles.lyricTextPast
                              : styles.lyricTextUpcoming,
                          isDuet ? styles.textRight : undefined,
                        ]}
                      >
                        {line.words.length > 0
                          ? line.words.map((word, wIdx) => {
                              const sung =
                                isPast ||
                                (isActiveLine &&
                                  (wIdx < state.activeLyric.wordIndex ||
                                    (wIdx === state.activeLyric.wordIndex &&
                                      state.activeLyric.wordProgress >= 0.35)));
                              const nextWord = line.words[wIdx + 1]?.text;
                              const suffix = needsWordSpace(word.text, nextWord) ? " " : "";
                              return (
                                <Text
                                  key={`${word.startMs}-${wIdx}`}
                                  style={
                                    isActiveLine
                                      ? sung
                                        ? styles.wordSung
                                        : styles.wordUnsung
                                      : undefined
                                  }
                                >
                                  {word.text}
                                  {suffix}
                                </Text>
                              );
                            })
                          : line.text}
                      </Text>

                      {line.romanization !== undefined && line.romanization.length > 0 ? (
                        <Text style={[styles.lyricRomaji, isDuet ? styles.textRight : undefined]}>
                          {line.romanization}
                        </Text>
                      ) : null}
                      {line.translation !== undefined && line.translation.length > 0 ? (
                        <Text
                          style={[styles.lyricTranslation, isDuet ? styles.textRight : undefined]}
                        >
                          {line.translation}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })
              ) : (
                <View style={styles.emptyLyricsBox}>
                  <MicVocal size={28} color={NOW_PLAYING_STAGE.inkMuted} />
                  <Text style={styles.emptyLyricsTitle}>No synced lyrics for this track</Text>
                </View>
              )}
            </ScrollView>
          ) : (
            <View style={styles.heroWrap}>
              {currentCoverUri !== null ? (
                <Image
                  source={
                    coverHeaders !== undefined
                      ? { uri: currentCoverUri, headers: coverHeaders }
                      : { uri: currentCoverUri }
                  }
                  style={styles.heroArt}
                />
              ) : (
                <View style={[styles.heroArt, styles.heroFallback]}>
                  <Disc3 size={64} color={NOW_PLAYING_STAGE.inkMuted} strokeWidth={1.2} />
                </View>
              )}
            </View>
          )}

          {/* Track Meta + Heart */}
          <View style={styles.stageMetaRow}>
            <View style={styles.stageMetaText}>
              <Text numberOfLines={1} style={styles.stageTitle}>
                {currentTrack !== null ? currentTrack.title : "Nothing playing"}
              </Text>
              <Text numberOfLines={1} style={styles.stageArtist}>
                {currentTrack !== null ? `${currentTrack.artist} · ${currentTrack.album}` : ""}
              </Text>
            </View>
            {currentTrack !== null ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={isFavorite ? "Remove favorite" : "Favorite song"}
                style={styles.stageIconBtn}
                onPress={() => controller.toggleFavorite(currentTrack.id)}
              >
                <Heart
                  size={22}
                  color={isFavorite ? NOW_PLAYING_STAGE.accent : NOW_PLAYING_STAGE.inkSecondary}
                  fill={isFavorite ? NOW_PLAYING_STAGE.accent : "none"}
                  strokeWidth={1.9}
                />
              </Pressable>
            ) : null}
          </View>

          {/* Interactive Scrubber */}
          <View style={styles.scrubberSection}>
            <Pressable
              accessibilityRole="adjustable"
              accessibilityLabel="Seek playback position"
              style={styles.scrubberHitArea}
              onLayout={(event) => setScrubberWidth(Math.max(1, event.nativeEvent.layout.width))}
              onPress={(event) => {
                if (state.playback.durationMs <= 0) return;
                const ratio = Math.min(1, Math.max(0, event.nativeEvent.locationX / scrubberWidth));
                controller.seekTo(ratio * state.playback.durationMs);
              }}
            >
              <View style={styles.scrubberRail}>
                <View style={[styles.scrubberFill, { width: `${progressRatio * 100}%` }]} />
              </View>
            </Pressable>
            <View style={styles.scrubberTimes}>
              <Text style={styles.scrubberTimeText}>
                {formatDuration(state.playback.positionMs)}
              </Text>
              <Text style={styles.scrubberTimeText}>
                {formatDuration(state.playback.durationMs)}
              </Text>
            </View>
          </View>

          {/* Transport Row */}
          <View style={styles.transportRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Toggle shuffle"
              style={styles.transportSideBtn}
              onPress={() => controller.toggleShuffle()}
            >
              <Shuffle
                size={20}
                color={state.shuffle ? NOW_PLAYING_STAGE.accent : NOW_PLAYING_STAGE.inkMuted}
              />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Previous song"
              style={styles.transportBtn}
              onPress={() => controller.playPrevious()}
            >
              <SkipBack size={26} color={NOW_PLAYING_STAGE.ink} fill={NOW_PLAYING_STAGE.ink} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isPlaying ? "Pause" : "Play"}
              style={styles.transportPlayBtn}
              onPress={() => controller.togglePlay()}
            >
              {isPlaying ? (
                <Pause
                  size={28}
                  color={NOW_PLAYING_STAGE.playButtonFg}
                  fill={NOW_PLAYING_STAGE.playButtonFg}
                />
              ) : (
                <Play
                  size={28}
                  color={NOW_PLAYING_STAGE.playButtonFg}
                  fill={NOW_PLAYING_STAGE.playButtonFg}
                />
              )}
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Next song"
              style={styles.transportBtn}
              onPress={() => controller.playNext()}
            >
              <SkipForward size={26} color={NOW_PLAYING_STAGE.ink} fill={NOW_PLAYING_STAGE.ink} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cycle repeat"
              style={styles.transportSideBtn}
              onPress={() => controller.cycleRepeatMode()}
            >
              {state.repeatMode === "one" ? (
                <Repeat1 size={20} color={NOW_PLAYING_STAGE.accent} />
              ) : (
                <Repeat
                  size={20}
                  color={
                    state.repeatMode === "all"
                      ? NOW_PLAYING_STAGE.accent
                      : NOW_PLAYING_STAGE.inkMuted
                  }
                />
              )}
            </Pressable>
          </View>

          {/* Lyrics Offset Controls (visible when karaoke lyrics open) */}
          {inlineLyricsOpen ? (
            <View style={styles.offsetBar}>
              <Pressable
                style={styles.offsetBtn}
                onPress={() => controller.adjustLyricsOffset(-100)}
              >
                <Minus size={14} color={NOW_PLAYING_STAGE.inkSecondary} />
              </Pressable>
              <Pressable onPress={() => controller.adjustLyricsOffset(0)}>
                <Text style={styles.offsetText}>
                  Sync{" "}
                  {state.lyricsOffsetMs > 0 ? `+${state.lyricsOffsetMs}` : state.lyricsOffsetMs} ms
                </Text>
              </Pressable>
              <Pressable
                style={styles.offsetBtn}
                onPress={() => controller.adjustLyricsOffset(100)}
              >
                <Plus size={14} color={NOW_PLAYING_STAGE.inkSecondary} />
              </Pressable>
            </View>
          ) : null}

          {/* Labeled Bottom Utility Bar */}
          <View style={styles.stageUtilityRow}>
            <Pressable
              accessibilityRole="button"
              style={[
                styles.stageUtilityBtn,
                inlineLyricsOpen ? styles.stageUtilityBtnActive : undefined,
              ]}
              onPress={() => setInlineLyricsOpen((prev) => !prev)}
            >
              <MicVocal
                size={18}
                color={inlineLyricsOpen ? NOW_PLAYING_STAGE.accent : NOW_PLAYING_STAGE.inkSecondary}
              />
              <Text
                style={[
                  styles.stageUtilityLabel,
                  inlineLyricsOpen ? styles.stageUtilityLabelActive : undefined,
                ]}
              >
                Lyrics
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              style={styles.stageUtilityBtn}
              onPress={() => setQueueOpen(true)}
            >
              <ListMusic size={18} color={NOW_PLAYING_STAGE.inkSecondary} />
              <Text style={styles.stageUtilityLabel}>Queue</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              style={styles.stageUtilityBtn}
              onPress={() => setDspSheetOpen(true)}
            >
              <SlidersHorizontal size={18} color={NOW_PLAYING_STAGE.inkSecondary} />
              <Text style={styles.stageUtilityLabel}>DSP</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      {/* Queue Sheet */}
      <Modal
        visible={queueOpen}
        animationType="slide"
        transparent
        onRequestClose={() => setQueueOpen(false)}
      >
        <View style={[styles.sheetBackdrop, { backgroundColor: palette.sheetBackdrop }]}>
          <View
            style={[
              styles.bottomSheet,
              {
                backgroundColor: palette.card,
                borderColor: palette.border,
                paddingBottom: bottomInset + 16,
              },
            ]}
          >
            <View style={styles.sheetHeaderRow}>
              <Text style={[styles.sheetHeading, { color: palette.foreground }]}>
                Up next ({state.queue.length})
              </Text>
              <Pressable onPress={() => setQueueOpen(false)} hitSlop={8}>
                <X size={20} color={palette.foregroundMuted} />
              </Pressable>
            </View>
            <FlatList
              data={state.queue}
              keyExtractor={(item, idx) => `${item.id}-${idx}`}
              style={styles.queueList}
              renderItem={({ item, index }) => {
                const active = index === state.currentIndex;
                return (
                  <Pressable
                    style={[
                      styles.queueRow,
                      active ? { backgroundColor: palette.rowActive } : undefined,
                    ]}
                    onPress={() => {
                      void controller.playTrackAt(index);
                      setQueueOpen(false);
                    }}
                  >
                    <View style={styles.trackMeta}>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.trackTitle,
                          { color: active ? palette.primary : palette.foreground },
                        ]}
                      >
                        {item.title}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={[styles.trackSub, { color: palette.foregroundMuted }]}
                      >
                        {item.artist}
                      </Text>
                    </View>
                    <Text style={[styles.trackDuration, { color: palette.foregroundMuted }]}>
                      {formatDuration(item.durationMs)}
                    </Text>
                  </Pressable>
                );
              }}
            />
          </View>
        </View>
      </Modal>

      {/* Audio & DSP Sheet */}
      <Modal
        visible={dspSheetOpen}
        animationType="slide"
        transparent
        onRequestClose={() => setDspSheetOpen(false)}
      >
        <View style={[styles.sheetBackdrop, { backgroundColor: palette.sheetBackdrop }]}>
          <View
            style={[
              styles.bottomSheet,
              {
                backgroundColor: palette.card,
                borderColor: palette.border,
                paddingBottom: bottomInset + 16,
              },
            ]}
          >
            <View style={styles.sheetHeaderRow}>
              <Text style={[styles.sheetHeading, { color: palette.foreground }]}>Audio & DSP</Text>
              <Pressable onPress={() => setDspSheetOpen(false)} hitSlop={8}>
                <X size={20} color={palette.foregroundMuted} />
              </Pressable>
            </View>
            <Text style={[styles.settingsDesc, { color: palette.foregroundMuted }]}>
              ReplayGain 2.0 normalizes lossless FLAC playback to -18 LUFS.
            </Text>
            <Pressable
              accessibilityRole="button"
              style={[
                styles.prominentBtn,
                styles.dspBtn,
                { backgroundColor: palette.prominentAction },
              ]}
              onPress={() => controller.cycleReplayGain()}
            >
              <Text style={[styles.prominentBtnText, { color: palette.prominentActionForeground }]}>
                ReplayGain: {state.replayGainMode.toUpperCase()}
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  wordmarkRow: {
    flexDirection: "row",
    alignItems: "baseline",
    gap: 6,
  },
  wordmarkPrimary: {
    fontSize: 22,
    fontWeight: "700",
    letterSpacing: -0.6,
  },
  wordmarkSecondary: {
    fontSize: 21,
    fontWeight: "500",
    letterSpacing: -0.5,
  },
  backRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flex: 1,
    marginRight: 12,
  },
  breadcrumbTitle: {
    fontSize: 17,
    fontWeight: "600",
    letterSpacing: -0.3,
    flex: 1,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  searchWrap: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    height: 40,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 0,
  },
  statusBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    marginHorizontal: 16,
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: 1,
  },
  statusText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  filterStrip: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 6,
    gap: 8,
  },
  filterChips: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flex: 1,
  },
  filterChip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  filterChipText: {
    fontSize: 13,
  },
  shuffleChip: {
    width: 34,
    height: 32,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  listContent: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 24,
  },
  railSection: {
    marginBottom: 8,
  },
  sectionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 10,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.7,
  },
  sectionAction: {
    fontSize: 12,
    fontWeight: "500",
  },
  albumRailContent: {
    gap: 12,
    paddingBottom: 6,
  },
  railCard: {
    width: 124,
  },
  railArt: {
    width: 124,
    height: 124,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 6,
  },
  railTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  railSub: {
    fontSize: 11,
    marginTop: 2,
  },
  songsSectionLabel: {
    marginTop: 14,
    marginBottom: 4,
  },
  albumGridRow: {
    gap: 12,
    marginBottom: 12,
  },
  albumCard: {
    flex: 1,
    borderRadius: 12,
    borderWidth: 1,
    overflow: "hidden",
  },
  albumGridArt: {
    width: "100%",
    aspectRatio: 1,
  },
  albumCardMeta: {
    padding: 10,
  },
  albumCardTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  albumCardSub: {
    fontSize: 12,
    marginTop: 2,
  },
  artistRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 10,
    paddingHorizontal: 4,
    borderRadius: 10,
  },
  artistAvatar: {
    width: 42,
    height: 42,
    borderRadius: 21,
  },
  avatarInitial: {
    fontSize: 16,
    fontWeight: "600",
  },
  trackRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingVertical: 9,
    paddingHorizontal: 6,
    borderRadius: 10,
  },
  rowSeparator: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 62,
  },
  trackThumb: {
    width: 44,
    height: 44,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  artFallback: {
    alignItems: "center",
    justifyContent: "center",
  },
  thumbInitial: {
    fontSize: 15,
    fontWeight: "600",
  },
  trackMeta: {
    flex: 1,
    minWidth: 0,
  },
  trackTitle: {
    fontSize: 14,
    fontWeight: "600",
    letterSpacing: -0.15,
  },
  trackSub: {
    fontSize: 12,
    marginTop: 2,
  },
  trackDuration: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  emptyCard: {
    marginTop: 28,
    padding: 24,
    borderRadius: 16,
    borderWidth: 1,
    alignItems: "center",
  },
  emptyIconBox: {
    width: 48,
    height: 48,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 14,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: "600",
    letterSpacing: -0.2,
  },
  emptyBody: {
    fontSize: 13,
    lineHeight: 19,
    textAlign: "center",
    marginTop: 6,
    maxWidth: 280,
  },
  emptyActions: {
    marginTop: 18,
    width: "100%",
    alignItems: "center",
    gap: 10,
  },
  prominentBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    height: 44,
    paddingHorizontal: 20,
    borderRadius: 10,
    width: "100%",
  },
  prominentBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  outlineBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    height: 44,
    paddingHorizontal: 16,
    borderRadius: 10,
    borderWidth: 1,
  },
  outlineBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
  secondaryLinkBtn: {
    paddingVertical: 6,
    paddingHorizontal: 12,
  },
  secondaryLinkText: {
    fontSize: 13,
    fontWeight: "500",
  },
  miniShell: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  miniProgressTrack: {
    position: "relative",
    overflow: "hidden",
  },
  miniTonalFill: {
    position: "absolute",
    top: 0,
    left: 0,
    bottom: 0,
  },
  miniBody: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 9,
    gap: 10,
  },
  miniTrackTouch: {
    flexDirection: "row",
    alignItems: "center",
    gap: 11,
    flex: 1,
    minWidth: 0,
  },
  miniThumb: {
    width: 40,
    height: 40,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  miniMeta: {
    flex: 1,
    minWidth: 0,
  },
  miniTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  miniArtist: {
    fontSize: 12,
    marginTop: 1,
  },
  miniControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  miniIconBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: "center",
    justifyContent: "center",
  },
  modalRoot: {
    flex: 1,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: "600",
    letterSpacing: -0.3,
  },
  modalDoneBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 8,
    borderWidth: 1,
  },
  modalDoneText: {
    fontSize: 13,
    fontWeight: "600",
  },
  settingsScroll: {
    paddingHorizontal: 16,
    paddingTop: 18,
  },
  settingsGroupTitle: {
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.7,
    marginBottom: 8,
    marginTop: 14,
    marginLeft: 4,
  },
  settingsGroup: {
    borderRadius: 14,
    borderWidth: 1,
    overflow: "hidden",
  },
  settingsFieldBlock: {
    padding: 14,
    gap: 8,
  },
  settingsRowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  settingsRowItem: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 13,
    gap: 12,
  },
  settingsLabel: {
    fontSize: 14,
    fontWeight: "500",
  },
  settingsDesc: {
    fontSize: 12,
    lineHeight: 17,
    marginTop: 2,
  },
  settingsBadge: {
    fontSize: 12,
    fontWeight: "600",
  },
  settingsValue: {
    fontSize: 13,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  settingsInput: {
    height: 42,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  settingsDivider: {
    height: StyleSheet.hairlineWidth,
  },
  settingsButtonsRow: {
    flexDirection: "row",
    gap: 10,
    padding: 14,
  },
  settingsHalfBtn: {
    flex: 1,
    width: undefined,
  },
  segmentedTrack: {
    flexDirection: "row",
    borderRadius: 10,
    borderWidth: 1,
    padding: 3,
    gap: 3,
    marginTop: 4,
  },
  segmentedBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    height: 34,
    borderRadius: 7,
    borderWidth: 1,
    borderColor: "transparent",
  },
  segmentedText: {
    fontSize: 12,
    fontWeight: "600",
  },
  stageRoot: {
    flex: 1,
    backgroundColor: NOW_PLAYING_STAGE.bg,
    paddingHorizontal: 22,
  },
  stageTopBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 14,
  },
  stageIconBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  stageCodecPill: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: NOW_PLAYING_STAGE.surface,
    borderWidth: 1,
    borderColor: NOW_PLAYING_STAGE.border,
  },
  stageCodecText: {
    color: NOW_PLAYING_STAGE.inkSecondary,
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.4,
  },
  heroWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 12,
  },
  heroArt: {
    width: "100%",
    maxWidth: 330,
    aspectRatio: 1,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: NOW_PLAYING_STAGE.border,
  },
  heroFallback: {
    backgroundColor: NOW_PLAYING_STAGE.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  lyricsScroll: {
    flex: 1,
  },
  lyricsScrollContent: {
    paddingVertical: 16,
    gap: 20,
  },
  lyricLineBlock: {
    gap: 4,
  },
  lyricLineRight: {
    alignItems: "flex-end",
  },
  agentTag: {
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.3,
  },
  lyricText: {
    fontSize: 22,
    lineHeight: 30,
    fontWeight: "700",
    letterSpacing: -0.3,
  },
  lyricTextActive: {
    color: NOW_PLAYING_STAGE.ink,
  },
  lyricTextPast: {
    color: "rgba(245, 247, 251, 0.42)",
  },
  lyricTextUpcoming: {
    color: "rgba(245, 247, 251, 0.52)",
  },
  wordSung: {
    color: NOW_PLAYING_STAGE.ink,
  },
  wordUnsung: {
    color: "rgba(245, 247, 251, 0.48)",
  },
  lyricRomaji: {
    fontSize: 13,
    color: NOW_PLAYING_STAGE.inkSecondary,
  },
  lyricTranslation: {
    fontSize: 13,
    fontStyle: "italic",
    color: NOW_PLAYING_STAGE.inkMuted,
  },
  textRight: {
    textAlign: "right",
  },
  emptyLyricsBox: {
    paddingVertical: 64,
    alignItems: "center",
    gap: 10,
  },
  emptyLyricsTitle: {
    color: NOW_PLAYING_STAGE.inkMuted,
    fontSize: 14,
  },
  stageMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    marginTop: 8,
  },
  stageMetaText: {
    flex: 1,
    minWidth: 0,
  },
  stageTitle: {
    color: NOW_PLAYING_STAGE.ink,
    fontSize: 21,
    fontWeight: "700",
    letterSpacing: -0.4,
  },
  stageArtist: {
    color: NOW_PLAYING_STAGE.inkSecondary,
    fontSize: 14,
    marginTop: 3,
  },
  scrubberSection: {
    marginTop: 14,
  },
  scrubberHitArea: {
    paddingVertical: 10,
  },
  scrubberRail: {
    height: 4,
    borderRadius: 2,
    backgroundColor: NOW_PLAYING_STAGE.surfaceStrong,
    overflow: "hidden",
  },
  scrubberFill: {
    height: "100%",
    backgroundColor: NOW_PLAYING_STAGE.ink,
    borderRadius: 2,
  },
  scrubberTimes: {
    flexDirection: "row",
    justifyContent: "space-between",
  },
  scrubberTimeText: {
    color: NOW_PLAYING_STAGE.inkMuted,
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  transportRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: 12,
    marginBottom: 14,
  },
  transportSideBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  transportBtn: {
    width: 50,
    height: 50,
    alignItems: "center",
    justifyContent: "center",
  },
  transportPlayBtn: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: NOW_PLAYING_STAGE.playButtonBg,
    alignItems: "center",
    justifyContent: "center",
  },
  offsetBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 14,
    marginBottom: 10,
  },
  offsetBtn: {
    width: 32,
    height: 32,
    borderRadius: 8,
    backgroundColor: NOW_PLAYING_STAGE.surface,
    borderWidth: 1,
    borderColor: NOW_PLAYING_STAGE.border,
    alignItems: "center",
    justifyContent: "center",
  },
  offsetText: {
    color: NOW_PLAYING_STAGE.inkSecondary,
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  stageUtilityRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-around",
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: NOW_PLAYING_STAGE.border,
  },
  stageUtilityBtn: {
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingVertical: 6,
    paddingHorizontal: 16,
    borderRadius: 10,
  },
  stageUtilityBtnActive: {
    backgroundColor: NOW_PLAYING_STAGE.accentSoft,
  },
  stageUtilityLabel: {
    color: NOW_PLAYING_STAGE.inkSecondary,
    fontSize: 11,
    fontWeight: "500",
  },
  stageUtilityLabelActive: {
    color: NOW_PLAYING_STAGE.accent,
  },
  sheetBackdrop: {
    flex: 1,
    justifyContent: "flex-end",
  },
  bottomSheet: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: 1,
    borderLeftWidth: 1,
    borderRightWidth: 1,
    paddingHorizontal: 18,
    paddingTop: 16,
    maxHeight: "70%",
  },
  sheetHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 12,
  },
  sheetHeading: {
    fontSize: 16,
    fontWeight: "600",
  },
  queueList: {
    maxHeight: 360,
  },
  queueRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 10,
    paddingHorizontal: 8,
    borderRadius: 8,
    gap: 10,
  },
  dspBtn: {
    marginTop: 16,
  },
});

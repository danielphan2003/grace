import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Disc3,
  Heart,
  LibraryBig,
  LogIn,
  Pin,
  RefreshCw,
  Search,
  Settings,
  Shuffle,
  Users,
} from "lucide-react-native";
import { useState } from "react";
import { FlatList, RefreshControl, ScrollView, Text, TextInput, View } from "react-native";

import { AlbumCard } from "../components/AlbumCard.tsx";
import { IconPressable } from "../components/IconPressable.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { PrimaryDestinationNav } from "../components/PrimaryDestinationNav.tsx";
import { TrackRow } from "../components/TrackRow.tsx";
import { GRACE_SHAPE, TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { GraceRootStackParamList } from "../navigation/types.ts";

type HomeNav = NativeStackNavigationProp<GraceRootStackParamList, "Home">;

export function HomeScreen() {
  const navigation = useNavigation<HomeNav>();
  const {
    controller,
    state,
    tokens,
    insets,
    miniPlayerInset,
    albums,
    openAutheliaSignIn,
    openTrackActions,
  } = useGraceApp();
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const isPlaying = state.playback.state === "playing";
  const isLive = state.wsStatus === "live";

  return (
    <View style={{ flex: 1, paddingTop: insets.top }} className="bg-canvas">
      {/* Borderless Grace Music Header */}
      <View className="h-14 shrink-0 flex-row items-center justify-between px-4">
        <View className="flex-row items-center" style={{ gap: 8 }}>
          <View className="flex-row items-baseline" style={{ gap: 5 }}>
            <Text className="font-grace-bold text-title tracking-tight text-ink">Grace</Text>
            <Text className="font-grace-medium text-base text-ink-muted">Music</Text>
          </View>
          <View
            accessibilityLabel={isLive ? "Live sync connected" : "Live sync idle"}
            style={{
              width: 7,
              height: 7,
              borderRadius: 999,
              backgroundColor: isLive ? tokens.live : tokens.inkMuted,
              opacity: isLive ? 1 : 0.35,
            }}
          />
        </View>

        <View className="flex-row items-center">
          <IconPressable
            accessibilityRole="button"
            accessibilityLabel="Open library"
            haptic="light"
            onPress={() => navigation.navigate("Library")}
            className="h-12 w-12 items-center justify-center"
          >
            <LibraryBig size={20} color={tokens.inkSecondary} strokeWidth={1.9} />
          </IconPressable>
          <IconPressable
            accessibilityRole="button"
            accessibilityLabel="Search library"
            haptic="light"
            onPress={() => navigation.navigate("Search")}
            className="h-12 w-12 items-center justify-center"
          >
            <Search size={20} color={tokens.inkSecondary} strokeWidth={1.9} />
          </IconPressable>
          <IconPressable
            accessibilityRole="button"
            accessibilityLabel="Open settings"
            haptic="light"
            onPress={() => navigation.navigate("Settings")}
            className="-mr-2 h-12 w-12 items-center justify-center"
          >
            <Settings size={20} color={tokens.inkSecondary} strokeWidth={1.9} />
          </IconPressable>
        </View>
      </View>

      <PrimaryDestinationNav active="listen" />

      {state.tracks.length === 0 ? (
        <ScrollView
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: "center",
            paddingHorizontal: 20,
            paddingBottom: 36,
          }}
          refreshControl={
            <RefreshControl
              refreshing={state.isSyncing}
              onRefresh={() => void controller.syncLibrary()}
              tintColor={tokens.accent}
            />
          }
        >
          {state.query.length > 0 ? (
            <View className="items-center px-4 py-12">
              <Text className="font-grace-bold text-headline text-ink">No matching songs</Text>
              <Text className="font-grace mt-1.5 text-center text-sm text-ink-secondary">
                Clear the active search filter to view your library.
              </Text>
              <RowPressable
                accessibilityRole="button"
                haptic="light"
                onPress={() => controller.searchLocal("")}
                style={{ backgroundColor: tokens.accent }}
                className="mt-6 h-12 flex-row items-center justify-center rounded-full px-6"
              >
                <Text className="font-grace-bold text-sm text-white">Show all songs</Text>
              </RowPressable>
            </View>
          ) : (
            <View className="items-center px-2">
              <View className="mb-6 h-16 w-16 items-center justify-center rounded-3xl bg-grouped-card">
                <Disc3 size={30} color={tokens.accent} strokeWidth={1.8} />
              </View>

              <Text className="text-center font-grace-bold text-2xl tracking-tight text-ink">
                Your lossless music, anywhere
              </Text>
              <Text className="font-grace mt-2.5 max-w-[300px] text-center text-sm leading-5 text-ink-secondary">
                Stream FLAC, keep albums offline, and follow synced word-by-word lyrics from your
                Grace server.
              </Text>

              <View className="mt-7 w-full max-w-[340px]" style={{ gap: 12 }}>
                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() => void openAutheliaSignIn()}
                  style={{ backgroundColor: tokens.ink }}
                  className="h-12 flex-row items-center justify-center rounded-full px-6"
                >
                  <LogIn size={17} color={tokens.canvas} strokeWidth={2} />
                  <Text style={{ color: tokens.canvas }} className="ml-2 font-grace-bold text-sm">
                    Sign in with Authelia
                  </Text>
                </RowPressable>

                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() => setAdvancedOpen((prev) => !prev)}
                  className="h-12 flex-row items-center justify-center rounded-full px-4"
                >
                  <Text className="font-grace-medium text-xs text-ink-muted">
                    Advanced: Server URL & token
                  </Text>
                  {advancedOpen ? (
                    <ChevronUp size={15} color={tokens.inkMuted} className="ml-1" />
                  ) : (
                    <ChevronDown size={15} color={tokens.inkMuted} className="ml-1" />
                  )}
                </RowPressable>

                {advancedOpen ? (
                  <View
                    style={{ borderRadius: GRACE_SHAPE.group, gap: 12 }}
                    className="bg-grouped-card p-4"
                  >
                    <View>
                      <Text className="mb-1.5 font-grace-medium text-xs text-ink-secondary">
                        Server URL
                      </Text>
                      <TextInput
                        value={state.serverUrl}
                        onChangeText={(url) => controller.setServerUrl(url)}
                        autoCapitalize="none"
                        autoCorrect={false}
                        keyboardType="url"
                        placeholder="https://grace.c-137.me"
                        placeholderTextColor={tokens.inkMuted}
                        selectionColor={tokens.accent}
                        style={{ color: tokens.ink, fontFamily: "DMSans_400Regular" }}
                        className="h-12 rounded-2xl bg-elevated px-3.5 text-sm"
                      />
                    </View>

                    <View>
                      <Text className="mb-1.5 font-grace-medium text-xs text-ink-secondary">
                        Bearer token (optional)
                      </Text>
                      <TextInput
                        value={state.authToken}
                        onChangeText={(token) => controller.setAuthToken(token)}
                        autoCapitalize="none"
                        autoCorrect={false}
                        secureTextEntry
                        placeholder="grc_..."
                        placeholderTextColor={tokens.inkMuted}
                        selectionColor={tokens.accent}
                        style={{ color: tokens.ink, fontFamily: "DMSans_400Regular" }}
                        className="h-12 rounded-2xl bg-elevated px-3.5 text-sm"
                      />
                    </View>

                    <RowPressable
                      accessibilityRole="button"
                      disabled={state.isSyncing}
                      haptic="light"
                      onPress={() => {
                        void controller.syncLibrary({ silent: false }).then(() => {
                          if (state.authToken.trim().length > 0) {
                            void controller.connectWebSocket();
                          }
                        });
                      }}
                      className="h-12 flex-row items-center justify-center rounded-full bg-elevated px-4"
                    >
                      <RefreshCw size={15} color={tokens.accent} strokeWidth={2} />
                      <Text className="ml-2 font-grace-medium text-sm text-ink">
                        {state.isSyncing ? "Syncing..." : "Sync library"}
                      </Text>
                    </RowPressable>
                  </View>
                ) : null}
              </View>
            </View>
          )}
        </ScrollView>
      ) : (
        <FlatList
          data={state.tracks}
          keyExtractor={(item) => item.id}
          initialNumToRender={12}
          maxToRenderPerBatch={8}
          windowSize={5}
          removeClippedSubviews
          contentContainerStyle={{ paddingTop: 4, paddingBottom: miniPlayerInset }}
          refreshControl={
            <RefreshControl
              refreshing={state.isSyncing}
              onRefresh={() => void controller.syncLibrary()}
              tintColor={tokens.accent}
            />
          }
          ListHeaderComponent={
            <View className="mb-3" style={{ gap: 22 }}>
              {/* 16px-aligned 48dp tonal pill chips */}
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ paddingHorizontal: 16, gap: 10 }}
              >
                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() => void controller.playShuffleAll()}
                  style={{ backgroundColor: tokens.accentSoft }}
                  className="h-12 flex-row items-center rounded-full px-4"
                >
                  <Shuffle size={15} color={tokens.accent} strokeWidth={2.1} />
                  <Text className="ml-2 font-grace-bold text-xs text-ink">Shuffle</Text>
                </RowPressable>

                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() => navigation.navigate("Favorites")}
                  className="h-12 flex-row items-center rounded-full bg-grouped-card px-4"
                >
                  <Heart size={15} color={tokens.inkSecondary} strokeWidth={1.9} />
                  <Text className="ml-2 font-grace-medium text-xs text-ink">Favorites</Text>
                </RowPressable>

                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() => navigation.navigate("Artists")}
                  className="h-12 flex-row items-center rounded-full bg-grouped-card px-4"
                >
                  <Users size={15} color={tokens.inkSecondary} strokeWidth={1.9} />
                  <Text className="ml-2 font-grace-medium text-xs text-ink">Artists</Text>
                </RowPressable>

                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() => navigation.navigate("Albums")}
                  className="h-12 flex-row items-center rounded-full bg-grouped-card px-4"
                >
                  <Disc3 size={15} color={tokens.inkSecondary} strokeWidth={1.9} />
                  <Text className="ml-2 font-grace-medium text-xs text-ink">Albums</Text>
                </RowPressable>

                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() => navigation.navigate("Offline")}
                  className="h-12 flex-row items-center rounded-full bg-grouped-card px-4"
                >
                  <Pin size={15} color={tokens.inkSecondary} strokeWidth={1.9} />
                  <Text className="ml-2 font-grace-medium text-xs text-ink">Offline</Text>
                </RowPressable>
              </ScrollView>

              {/* Albums Shelf */}
              {albums.length > 0 ? (
                <View>
                  <View className="mb-2 flex-row items-center justify-between px-4">
                    <Text className="font-grace-bold text-headline tracking-tight text-ink">
                      Albums
                    </Text>
                    <RowPressable
                      accessibilityRole="button"
                      accessibilityLabel="See all albums"
                      haptic="light"
                      onPress={() => navigation.navigate("Albums")}
                      className="h-10 flex-row items-center rounded-full pl-3 pr-1.5"
                    >
                      <Text className="font-grace-medium text-xs text-ink-secondary">See all</Text>
                      <ChevronRight size={15} color={tokens.inkMuted} strokeWidth={2} />
                    </RowPressable>
                  </View>

                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={{ paddingHorizontal: 16, gap: 12 }}
                  >
                    {albums.slice(0, 16).map((item) => (
                      <AlbumCard
                        key={item.key}
                        item={item}
                        serverUrl={state.serverUrl}
                        authToken={state.authToken}
                        tokens={tokens}
                        artSize={136}
                        className="w-[136px]"
                        isActive={
                          state.currentTrack !== null &&
                          `${state.currentTrack.album}::${state.currentTrack.artist}` === item.key
                        }
                        isPlaying={isPlaying}
                        onPress={() => navigation.navigate("AlbumDetail", { albumKey: item.key })}
                      />
                    ))}
                  </ScrollView>
                </View>
              ) : null}

              {/* Songs Heading */}
              <View className="flex-row items-baseline justify-between px-4">
                <Text className="font-grace-bold text-headline tracking-tight text-ink">Songs</Text>
                <Text style={TABULAR_NUMS_STYLE} className="font-grace text-xs text-ink-muted">
                  {state.tracks.length}
                </Text>
              </View>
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
              isCached={state.cachedTrackIds.has(item.id)}
              isPinned={state.pinnedTrackIds.has(item.id)}
              onPress={() => void controller.playFromList(state.tracks, index, "Library")}
              onOpenActions={() => openTrackActions(item)}
            />
          )}
        />
      )}
    </View>
  );
}

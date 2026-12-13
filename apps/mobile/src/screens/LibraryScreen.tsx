import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { ChevronRight, Play, Search, Settings, Shuffle } from "lucide-react-native";
import { useState } from "react";
import { FlatList, RefreshControl, StyleSheet, Text, View } from "react-native";

import { AlbumCard } from "../components/AlbumCard.tsx";
import { CoverArt } from "../components/CoverArt.tsx";
import { IconPressable } from "../components/IconPressable.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { TRACK_ROW_HEIGHT, TrackRow } from "../components/TrackRow.tsx";
import { cn } from "../lib/cn.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { GraceRootStackParamList } from "../navigation/types.ts";

type LibraryNavigation = NativeStackNavigationProp<GraceRootStackParamList, "Library">;
type LibrarySegment = "albums" | "artists" | "songs" | "favorites";

const SEGMENTS: ReadonlyArray<{ readonly id: LibrarySegment; readonly label: string }> = [
  { id: "albums", label: "Albums" },
  { id: "artists", label: "Artists" },
  { id: "songs", label: "Songs" },
  { id: "favorites", label: "Favorites" },
];

export function LibraryScreen() {
  const navigation = useNavigation<LibraryNavigation>();
  const {
    controller,
    state,
    tokens,
    insets,
    miniPlayerInset,
    albums,
    artists,
    favoriteTracks,
    openTrackActions,
  } = useGraceApp();
  const [segment, setSegment] = useState<LibrarySegment>("albums");
  const isPlaying = state.playback.state === "playing";

  const activeCount =
    segment === "albums"
      ? albums.length
      : segment === "artists"
        ? artists.length
        : segment === "favorites"
          ? favoriteTracks.length
          : state.tracks.length;

  return (
    <View style={{ flex: 1, paddingTop: insets.top }} className="bg-canvas">
      <View className="h-14 shrink-0 flex-row items-center justify-between px-5">
        <View className="flex-row items-baseline" style={{ gap: 8 }}>
          <Text className="font-grace-bold text-2xl tracking-tight text-ink">Library</Text>
          <Text style={TABULAR_NUMS_STYLE} className="font-grace text-xs text-ink-muted">
            {activeCount}
          </Text>
        </View>
        <View className="flex-row items-center">
          <IconPressable
            accessibilityRole="button"
            accessibilityLabel="Search library"
            haptic="light"
            onPress={() => navigation.navigate("Search")}
            className="h-11 w-11 items-center justify-center"
          >
            <Search size={20} color={tokens.inkSecondary} strokeWidth={1.85} />
          </IconPressable>
          <IconPressable
            accessibilityRole="button"
            accessibilityLabel="Open settings"
            haptic="light"
            onPress={() => navigation.navigate("Settings")}
            className="-mr-2 h-11 w-11 items-center justify-center"
          >
            <Settings size={20} color={tokens.inkSecondary} strokeWidth={1.85} />
          </IconPressable>
        </View>
      </View>

      {/* Direct 4-way browse switcher (zero intermediate menu) */}
      <View className="px-4 pt-1 pb-3">
        <View
          style={{
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: tokens.border,
          }}
          className="flex-row rounded-2xl bg-grouped-card p-1"
        >
          {SEGMENTS.map(({ id, label }) => {
            const selected = segment === id;
            return (
              <RowPressable
                key={id}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                haptic="selection"
                onPress={() => setSegment(id)}
                className={cn(
                  "h-9 flex-1 items-center justify-center rounded-xl",
                  selected ? "bg-elevated" : "bg-transparent",
                )}
              >
                <Text
                  className={cn(
                    "text-xs tracking-tight",
                    selected ? "font-grace-bold text-ink" : "font-grace-medium text-ink-secondary",
                  )}
                >
                  {label}
                </Text>
              </RowPressable>
            );
          })}
        </View>
      </View>

      {segment === "albums" ? (
        <FlatList
          key="library-albums-grid"
          data={albums}
          keyExtractor={(item) => item.key}
          numColumns={2}
          columnWrapperStyle={{ gap: 14, paddingHorizontal: 16 }}
          contentContainerStyle={{ paddingTop: 4, paddingBottom: miniPlayerInset, gap: 18 }}
          refreshControl={
            <RefreshControl
              refreshing={state.isSyncing}
              onRefresh={() => void controller.syncLibrary()}
              tintColor={tokens.accent}
            />
          }
          ListEmptyComponent={
            <View className="items-center px-6 py-16">
              <Text className="font-grace-medium text-base text-ink">No albums yet</Text>
              <Text className="font-grace mt-1 text-center text-sm text-ink-secondary">
                Sync with your server to populate albums.
              </Text>
            </View>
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
              isPlaying={isPlaying}
              onPress={() => navigation.navigate("AlbumDetail", { albumKey: item.key })}
              className="flex-1"
            />
          )}
        />
      ) : segment === "artists" ? (
        <FlatList
          key="library-artists-list"
          data={artists}
          keyExtractor={(item) => item.artist}
          contentContainerStyle={{
            paddingHorizontal: 12,
            paddingTop: 4,
            paddingBottom: miniPlayerInset,
          }}
          refreshControl={
            <RefreshControl
              refreshing={state.isSyncing}
              onRefresh={() => void controller.syncLibrary()}
              tintColor={tokens.accent}
            />
          }
          ListEmptyComponent={
            <View className="items-center px-6 py-16">
              <Text className="font-grace-medium text-base text-ink">No artists yet</Text>
            </View>
          }
          renderItem={({ item }) => (
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={`View artist ${item.artist}`}
              haptic="light"
              onPress={() => navigation.navigate("ArtistDetail", { artist: item.artist })}
              className="min-h-[68px] flex-row items-center rounded-2xl px-2 py-2"
            >
              <View className="flex-1 flex-row items-center" style={{ gap: 14 }}>
                <View
                  style={{
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: tokens.border,
                  }}
                  className="h-12 w-12 shrink-0 overflow-hidden rounded-full bg-grouped-card"
                >
                  <CoverArt
                    serverUrl={state.serverUrl}
                    authToken={state.authToken}
                    coverHash={item.coverHash}
                    seedText={item.artist}
                    size={48}
                    monogramClassName="text-lg"
                  />
                </View>
                <View className="min-w-0 flex-1">
                  <Text numberOfLines={1} className="font-grace-medium text-base text-ink">
                    {item.artist}
                  </Text>
                  <Text
                    style={TABULAR_NUMS_STYLE}
                    className="font-grace mt-0.5 text-xs text-ink-secondary"
                  >
                    {item.albumCount} {item.albumCount === 1 ? "album" : "albums"},{" "}
                    {item.trackCount} {item.trackCount === 1 ? "song" : "songs"}
                  </Text>
                </View>
                <ChevronRight size={18} color={tokens.inkMuted} />
              </View>
            </RowPressable>
          )}
        />
      ) : (
        <FlatList
          key={`library-${segment}-tracks`}
          data={segment === "favorites" ? favoriteTracks : state.tracks}
          keyExtractor={(item) => item.id}
          initialNumToRender={12}
          maxToRenderPerBatch={8}
          windowSize={5}
          removeClippedSubviews
          getItemLayout={(_data, index) => ({
            length: TRACK_ROW_HEIGHT,
            offset: TRACK_ROW_HEIGHT * index,
            index,
          })}
          contentContainerStyle={{ paddingTop: 4, paddingBottom: miniPlayerInset }}
          refreshControl={
            <RefreshControl
              refreshing={state.isSyncing}
              onRefresh={() => void controller.syncLibrary()}
              tintColor={tokens.accent}
            />
          }
          ListHeaderComponent={
            (segment === "favorites" ? favoriteTracks : state.tracks).length > 0 ? (
              <View className="mb-3 flex-row items-center px-4" style={{ gap: 10 }}>
                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() =>
                    void controller.playFromList(
                      segment === "favorites" ? favoriteTracks : state.tracks,
                      0,
                      segment === "favorites" ? "Favorites" : "Library",
                    )
                  }
                  style={{ backgroundColor: tokens.accent }}
                  className="h-11 flex-1 flex-row items-center justify-center rounded-full px-5"
                >
                  <Play size={15} color={tokens.canvas} fill={tokens.canvas} />
                  <Text style={{ color: tokens.canvas }} className="ml-2 font-grace-bold text-sm">
                    Play all
                  </Text>
                </RowPressable>

                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() =>
                    void controller.playShuffledList(
                      segment === "favorites" ? favoriteTracks : state.tracks,
                      segment === "favorites" ? "Favorites" : "Library",
                    )
                  }
                  style={{
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: tokens.border,
                  }}
                  className="h-11 flex-1 flex-row items-center justify-center rounded-full bg-grouped-card px-5"
                >
                  <Shuffle size={14} color={tokens.ink} strokeWidth={2} />
                  <Text className="ml-2 font-grace-medium text-sm text-ink">Shuffle</Text>
                </RowPressable>
              </View>
            ) : undefined
          }
          ListEmptyComponent={
            <View className="items-center px-6 py-16">
              <Text className="font-grace-medium text-base text-ink">
                {segment === "favorites" ? "No favorite songs yet" : "No songs synced yet"}
              </Text>
              <Text className="font-grace mt-1.5 text-center text-sm text-ink-secondary">
                {segment === "favorites"
                  ? "Tap the heart on any song to save it here."
                  : "Pull to refresh to sync your server."}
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
              isPinned={state.pinnedTrackIds.has(item.id)}
              onPress={() =>
                void controller.playFromList(
                  segment === "favorites" ? favoriteTracks : state.tracks,
                  index,
                  segment === "favorites" ? "Favorites" : "Library",
                )
              }
              onOpenActions={() => openTrackActions(item)}
            />
          )}
        />
      )}
    </View>
  );
}

import { formatTemporaryAudio } from "../lib/library.ts";

import type { Track } from "@grace/contracts";
import { MOBILE_TRANSIENT_CACHE_DEFAULT_BYTES } from "@grace/domain";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { ArrowLeft, ChevronRight, Play, Search, Settings, Shuffle } from "lucide-react-native";
import type { ReactNode } from "react";
import { FlatList, RefreshControl, StyleSheet, Text, View } from "react-native";

import { AlbumCard } from "../components/AlbumCard.tsx";
import { CoverArt } from "../components/CoverArt.tsx";
import { IconPressable } from "../components/IconPressable.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { TRACK_ROW_HEIGHT, TrackRow } from "../components/TrackRow.tsx";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { GraceRootStackParamList } from "../navigation/types.ts";

type StackNav = NativeStackNavigationProp<GraceRootStackParamList>;

function CollectionHeader({
  title,
  count,
  trailing,
  rootDestination = false,
}: {
  readonly title: string;
  readonly count?: number;
  readonly trailing?: ReactNode;
  readonly rootDestination?: boolean;
}) {
  const navigation = useNavigation<StackNav>();
  const { tokens, insets } = useGraceApp();

  return (
    <View style={{ paddingTop: insets.top }} className="shrink-0 bg-canvas">
      <View className="h-14 flex-row items-center justify-between px-5">
        <View className="min-w-0 flex-1 flex-row items-baseline" style={{ gap: 8 }}>
          {!rootDestination ? (
            <IconPressable
              accessibilityRole="button"
              accessibilityLabel="Back"
              haptic="light"
              onPress={() => navigation.goBack()}
              className="-ml-3 mr-0.5 h-11 w-11 items-center justify-center self-center"
            >
              <ArrowLeft size={21} color={tokens.ink} strokeWidth={2} />
            </IconPressable>
          ) : null}
          <Text
            numberOfLines={1}
            className={
              rootDestination
                ? "shrink font-grace-bold text-2xl tracking-tight text-ink"
                : "shrink font-grace-bold text-title tracking-tight text-ink"
            }
          >
            {title}
          </Text>
          {count !== undefined ? (
            <Text style={TABULAR_NUMS_STYLE} className="font-grace text-xs text-ink-muted">
              {count}
            </Text>
          ) : null}
        </View>

        {trailing ?? (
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
            {rootDestination ? (
              <IconPressable
                accessibilityRole="button"
                accessibilityLabel="Open settings"
                haptic="light"
                onPress={() => navigation.navigate("Settings")}
                className="-mr-2 h-11 w-11 items-center justify-center"
              >
                <Settings size={20} color={tokens.inkSecondary} strokeWidth={1.85} />
              </IconPressable>
            ) : null}
          </View>
        )}
      </View>
    </View>
  );
}

function PlayShuffleBar({
  tracks,
  sourceLabel,
}: {
  readonly tracks: ReadonlyArray<Track>;
  readonly sourceLabel: string;
}) {
  const { controller, tokens } = useGraceApp();
  if (tracks.length === 0) return null;

  return (
    <View className="mb-3 flex-row items-center px-4" style={{ gap: 10 }}>
      <RowPressable
        accessibilityRole="button"
        haptic="light"
        onPress={() => void controller.playFromList(tracks, 0, sourceLabel)}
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
        onPress={() => void controller.playShuffledList(tracks, sourceLabel)}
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
  );
}

export function FavoritesScreen() {
  const { controller, state, tokens, miniPlayerInset, favoriteTracks, openTrackActions } =
    useGraceApp();
  const isPlaying = state.playback.state === "playing";

  return (
    <View className="flex-1 bg-canvas">
      <CollectionHeader title="Favorites" count={favoriteTracks.length} />
      <FlatList
        data={favoriteTracks}
        keyExtractor={(item) => item.id}
        getItemLayout={(_data, index) => ({
          length: TRACK_ROW_HEIGHT,
          offset: TRACK_ROW_HEIGHT * index,
          index,
        })}
        contentContainerStyle={{ paddingTop: 6, paddingBottom: miniPlayerInset }}
        refreshControl={
          <RefreshControl
            refreshing={state.isSyncing}
            onRefresh={() => void controller.syncLibrary()}
            tintColor={tokens.accent}
          />
        }
        ListHeaderComponent={<PlayShuffleBar tracks={favoriteTracks} sourceLabel="Favorites" />}
        ListEmptyComponent={
          <View className="items-center px-6 py-16">
            <Text className="font-grace-medium text-base text-ink">No favorite songs yet</Text>
            <Text className="font-grace mt-1.5 text-center text-sm text-ink-secondary">
              Tap the heart on any song to keep it close.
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
            isFavorite={true}
            isPinned={state.pinnedTrackIds.has(item.id)}
            onPress={() => void controller.playFromList(favoriteTracks, index, "Favorites")}
            onOpenActions={() => openTrackActions(item)}
          />
        )}
      />
    </View>
  );
}

export function AlbumsScreen() {
  const navigation = useNavigation<StackNav>();
  const { controller, state, tokens, miniPlayerInset, albums } = useGraceApp();
  const isPlaying = state.playback.state === "playing";

  return (
    <View className="flex-1 bg-canvas">
      <CollectionHeader title="Albums" count={albums.length} />
      <FlatList
        key="albums-grid-2"
        data={albums}
        keyExtractor={(item) => item.key}
        numColumns={2}
        columnWrapperStyle={{ gap: 14, paddingHorizontal: 16 }}
        contentContainerStyle={{ paddingTop: 8, paddingBottom: miniPlayerInset, gap: 18 }}
        refreshControl={
          <RefreshControl
            refreshing={state.isSyncing}
            onRefresh={() => void controller.syncLibrary()}
            tintColor={tokens.accent}
          />
        }
        ListEmptyComponent={
          <View className="items-center px-6 py-16">
            <Text className="font-grace-medium text-base text-ink">No albums synced yet</Text>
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
    </View>
  );
}

export function ArtistsScreen() {
  const navigation = useNavigation<StackNav>();
  const { controller, state, tokens, miniPlayerInset, artists } = useGraceApp();

  return (
    <View className="flex-1 bg-canvas">
      <CollectionHeader title="Artists" count={artists.length} />
      <FlatList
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
            <Text className="font-grace-medium text-base text-ink">No artists synced yet</Text>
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
                  {item.albumCount} {item.albumCount === 1 ? "album" : "albums"}, {item.trackCount}{" "}
                  {item.trackCount === 1 ? "song" : "songs"}
                </Text>
              </View>
              <ChevronRight size={18} color={tokens.inkMuted} />
            </View>
          </RowPressable>
        )}
      />
    </View>
  );
}

export function OfflineScreen() {
  const { controller, state, tokens, miniPlayerInset, offlineTracks, openTrackActions } =
    useGraceApp();
  const isPlaying = state.playback.state === "playing";
  const cacheBudgetRatio = Math.min(
    1,
    Math.max(0, state.playback.cacheUsedBytes / MOBILE_TRANSIENT_CACHE_DEFAULT_BYTES),
  );

  return (
    <View className="flex-1 bg-canvas">
      <CollectionHeader title="Offline" rootDestination />
      <FlatList
        data={offlineTracks}
        keyExtractor={(item) => item.id}
        getItemLayout={(_data, index) => ({
          length: TRACK_ROW_HEIGHT,
          offset: TRACK_ROW_HEIGHT * index,
          index,
        })}
        contentContainerStyle={{ paddingTop: 6, paddingBottom: miniPlayerInset }}
        refreshControl={
          <RefreshControl
            refreshing={state.isSyncing}
            onRefresh={() => void controller.syncLibrary()}
            tintColor={tokens.accent}
          />
        }
        ListHeaderComponent={
          <View style={{ gap: 14 }}>
            <View className="gap-2 px-5 pt-3">
              <View className="flex-row items-baseline justify-between">
                <Text className="font-grace-bold text-base text-ink">Temporary audio</Text>
                <Text style={TABULAR_NUMS_STYLE} className="font-grace text-xs text-ink-secondary">
                  {formatTemporaryAudio(state.playback.cacheUsedBytes)} of 128 MiB
                </Text>
              </View>
              <View className="h-1 overflow-hidden rounded-full bg-elevated">
                <View
                  style={{
                    width: `${Math.round(cacheBudgetRatio * 100)}%`,
                    backgroundColor: tokens.accent,
                  }}
                  className="h-full rounded-full"
                />
              </View>
              <Text className="font-grace text-sm text-ink-secondary">
                Streamed audio makes replays faster. Grace clears it as space fills up.
              </Text>
              <RowPressable
                accessibilityRole="button"
                haptic="light"
                onPress={() => controller.clearOfflineCache()}
                className="h-11 justify-center self-start"
              >
                <Text style={{ color: tokens.accent }} className="font-grace-medium text-sm">
                  Clear temporary audio
                </Text>
              </RowPressable>
            </View>
            <View className="px-5 pt-3">
              <Text className="font-grace-bold text-headline tracking-tight text-ink">
                Pinned songs
              </Text>
              <Text className="mt-1 font-grace text-sm text-ink-secondary">
                Available offline, even after clearing temporary audio.
              </Text>
            </View>
            <PlayShuffleBar tracks={offlineTracks} sourceLabel="Offline" />
          </View>
        }
        ListEmptyComponent={
          <View className="items-center px-6 py-16">
            <Text className="font-grace-medium text-base text-ink">Nothing saved offline yet</Text>
            <Text className="font-grace mt-1.5 max-w-[280px] text-center text-sm text-ink-secondary">
              Pin songs from track actions to keep them available without a connection.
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
            onPress={() => void controller.playFromList(offlineTracks, index, "Offline")}
            onOpenActions={() => openTrackActions(item)}
          />
        )}
      />
    </View>
  );
}

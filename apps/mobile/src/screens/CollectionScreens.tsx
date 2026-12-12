import { formatBytes } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { ArrowLeft, ChevronRight, Play, Search, Shuffle } from "lucide-react-native";
import type { ReactNode } from "react";
import { FlatList, RefreshControl, Text, View } from "react-native";

import { AlbumCard } from "../components/AlbumCard.tsx";
import { CoverArt } from "../components/CoverArt.tsx";
import { IconPressable } from "../components/IconPressable.tsx";
import { PrimaryDestinationNav } from "../components/PrimaryDestinationNav.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { TrackRow } from "../components/TrackRow.tsx";
import { GRACE_SHAPE, TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { GraceRootStackParamList } from "../navigation/types.ts";

type StackNav = NativeStackNavigationProp<GraceRootStackParamList>;

function CollectionHeader({
  title,
  count,
  trailing,
  active,
}: {
  readonly title: string;
  readonly count?: number;
  readonly trailing?: ReactNode;
  readonly active?: "offline";
}) {
  const navigation = useNavigation<StackNav>();
  const { tokens, insets } = useGraceApp();

  return (
    <View style={{ paddingTop: insets.top }} className="shrink-0 bg-canvas">
      <View className="h-14 flex-row items-center justify-between px-4">
        <View className="min-w-0 flex-1 flex-row items-center" style={{ gap: 6 }}>
          <IconPressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            haptic="light"
            onPress={() => navigation.goBack()}
            className="-ml-2 h-12 w-12 items-center justify-center"
          >
            <ArrowLeft size={21} color={tokens.ink} strokeWidth={2} />
          </IconPressable>
          <Text
            numberOfLines={1}
            className="shrink font-grace-bold text-title tracking-tight text-ink"
          >
            {title}
          </Text>
          {count !== undefined ? (
            <Text style={TABULAR_NUMS_STYLE} className="font-grace ml-1 text-xs text-ink-muted">
              {count}
            </Text>
          ) : null}
        </View>

        {trailing ?? (
          <IconPressable
            accessibilityRole="button"
            accessibilityLabel="Search library"
            haptic="light"
            onPress={() => navigation.navigate("Search")}
            className="-mr-2 h-12 w-12 items-center justify-center"
          >
            <Search size={20} color={tokens.inkSecondary} strokeWidth={1.9} />
          </IconPressable>
        )}
      </View>
      {active === "offline" ? <PrimaryDestinationNav active="offline" /> : null}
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
        className="h-12 flex-1 flex-row items-center justify-center rounded-full px-5"
      >
        <Play size={16} color="#ffffff" fill="#ffffff" />
        <Text className="ml-2 font-grace-bold text-sm text-white">Play all</Text>
      </RowPressable>

      <RowPressable
        accessibilityRole="button"
        haptic="light"
        onPress={() => void controller.playShuffledList(tracks, sourceLabel)}
        className="h-12 flex-1 flex-row items-center justify-center rounded-full bg-grouped-card px-5"
      >
        <Shuffle size={15} color={tokens.ink} strokeWidth={2} />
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
            isCached={state.cachedTrackIds.has(item.id)}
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
        columnWrapperStyle={{ gap: 12, paddingHorizontal: 16 }}
        contentContainerStyle={{ paddingTop: 8, paddingBottom: miniPlayerInset, gap: 16 }}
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
              <View className="h-12 w-12 shrink-0 overflow-hidden rounded-full bg-grouped-card">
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
                  {item.albumCount} {item.albumCount === 1 ? "album" : "albums"} · {item.trackCount}{" "}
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

  return (
    <View className="flex-1 bg-canvas">
      <CollectionHeader title="Offline" count={offlineTracks.length} active="offline" />
      <FlatList
        data={offlineTracks}
        keyExtractor={(item) => item.id}
        contentContainerStyle={{ paddingTop: 6, paddingBottom: miniPlayerInset }}
        refreshControl={
          <RefreshControl
            refreshing={state.isSyncing}
            onRefresh={() => void controller.syncLibrary()}
            tintColor={tokens.accent}
          />
        }
        ListHeaderComponent={
          <View style={{ gap: 12 }}>
            <View
              style={{ borderRadius: GRACE_SHAPE.group }}
              className="mx-4 flex-row items-center justify-between bg-grouped-card p-4"
            >
              <View>
                <Text className="font-grace-medium text-sm text-ink">Ready offline</Text>
                <Text
                  style={TABULAR_NUMS_STYLE}
                  className="font-grace mt-0.5 text-xs text-ink-secondary"
                >
                  {state.pinnedTrackIds.size} pinned · {state.cachedTrackIds.size} cached
                </Text>
              </View>
              <View className="items-end">
                <Text style={TABULAR_NUMS_STYLE} className="font-grace-bold text-sm text-ink">
                  {formatBytes(state.playback.cacheUsedBytes)}
                </Text>
                <Text className="font-grace mt-0.5 text-3xs text-ink-muted">Audio cache</Text>
              </View>
            </View>
            <PlayShuffleBar tracks={offlineTracks} sourceLabel="Offline" />
          </View>
        }
        ListEmptyComponent={
          <View className="items-center px-6 py-16">
            <Text className="font-grace-medium text-base text-ink">Nothing saved offline yet</Text>
            <Text className="font-grace mt-1.5 text-center text-sm text-ink-secondary">
              Pin songs from track actions or play tracks to cache them locally.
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
            isCached={state.cachedTrackIds.has(item.id)}
            isPinned={state.pinnedTrackIds.has(item.id)}
            onPress={() => void controller.playFromList(offlineTracks, index, "Offline")}
            onOpenActions={() => openTrackActions(item)}
          />
        )}
      />
    </View>
  );
}

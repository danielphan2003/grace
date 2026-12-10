import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { ArrowLeft, Clock, RefreshCw, Search, Settings, Shuffle, X } from "lucide-react-native";
import { useState } from "react";
import { FlatList, ScrollView, Text, TextInput, View } from "react-native";

import { AlbumCard } from "../components/AlbumCard.tsx";
import { CoverArt } from "../components/CoverArt.tsx";
import { IconPressable } from "../components/IconPressable.tsx";
import { ListRow, ListSection } from "../components/ListSection.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { TrackRow } from "../components/TrackRow.tsx";
import { buildLibraryIndex } from "../lib/library.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { GraceRootStackParamList } from "../navigation/types.ts";

type SearchNav = NativeStackNavigationProp<GraceRootStackParamList, "Search">;

export function SearchScreen() {
  const navigation = useNavigation<SearchNav>();
  const { controller, state, tokens, insets, openTrackActions } = useGraceApp();
  const [searchQuery, setSearchQuery] = useState("");

  const trimmedQuery = searchQuery.trim();
  const hasQuery = trimmedQuery.length > 0;
  const isPlaying = state.playback.state === "playing";
  const matchedTracks = hasQuery ? controller.queryLocalTracks(trimmedQuery) : [];

  const matchedIndex = hasQuery
    ? buildLibraryIndex(
        matchedTracks,
        state.favoriteIds,
        state.cachedTrackIds,
        state.pinnedTrackIds,
      )
    : null;

  const matchedArtists = matchedIndex?.artists.slice(0, 5) ?? [];
  const matchedAlbums = matchedIndex?.albums.slice(0, 8) ?? [];

  const handleClose = () => {
    navigation.goBack();
  };

  return (
    <View style={{ flex: 1, paddingTop: insets.top }} className="bg-canvas">
      {/* Search Bar Header */}
      <View className="h-14 flex-row items-center px-3" style={{ gap: 6 }}>
        <IconPressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          haptic="light"
          onPress={handleClose}
          className="h-12 w-12 items-center justify-center"
        >
          <ArrowLeft size={21} color={tokens.ink} strokeWidth={2} />
        </IconPressable>

        <View className="h-12 flex-1 flex-row items-center rounded-full bg-grouped-card px-4">
          <Search size={17} color={tokens.inkMuted} strokeWidth={1.9} />
          <TextInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            onSubmitEditing={() => {
              if (trimmedQuery.length > 0) {
                controller.recordRecentSearch(trimmedQuery);
              }
            }}
            placeholder="Search songs, albums, artists..."
            placeholderTextColor={tokens.inkMuted}
            selectionColor={tokens.accent}
            autoFocus
            returnKeyType="search"
            style={{ color: tokens.ink, fontFamily: "DMSans_400Regular" }}
            className="ml-2.5 flex-1 text-base"
          />
          {searchQuery.length > 0 ? (
            <IconPressable
              accessibilityRole="button"
              accessibilityLabel="Clear search"
              haptic="light"
              onPress={() => setSearchQuery("")}
              className="-mr-2 h-10 w-10 items-center justify-center"
            >
              <X size={16} color={tokens.inkMuted} strokeWidth={2} />
            </IconPressable>
          ) : null}
        </View>
      </View>

      {!hasQuery ? (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: Math.max(insets.bottom, 24),
            gap: 20,
          }}
        >
          {state.recentSearches.length > 0 ? (
            <ListSection
              title="Recent searches"
              trailing={
                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() => controller.clearRecentSearches()}
                  className="h-9 items-center justify-center rounded-full px-3"
                >
                  <Text className="font-grace-medium text-xs text-accent">Clear</Text>
                </RowPressable>
              }
            >
              {state.recentSearches.map((term, idx) => (
                <ListRow
                  key={`${term}-${idx}`}
                  showDivider={idx > 0}
                  leading={<Clock size={17} color={tokens.inkMuted} strokeWidth={1.9} />}
                  title={term}
                  tokens={tokens}
                  onPress={() => setSearchQuery(term)}
                />
              ))}
            </ListSection>
          ) : null}

          <ListSection title="Quick actions">
            <ListRow
              leading={<Shuffle size={18} color={tokens.accent} strokeWidth={2} />}
              title="Shuffle library"
              subtitle={`${state.trackCount} songs indexed`}
              disabled={state.trackCount === 0}
              tokens={tokens}
              onPress={() => {
                void controller.playShuffleAll();
                navigation.goBack();
              }}
            />
            <ListRow
              showDivider
              leading={<RefreshCw size={18} color={tokens.inkSecondary} strokeWidth={1.9} />}
              title="Sync library"
              subtitle={state.isSyncing ? "Syncing deltas..." : "Pull latest tracks and covers"}
              tokens={tokens}
              onPress={() => {
                void controller.syncLibrary();
              }}
            />
            <ListRow
              showDivider
              leading={<Settings size={18} color={tokens.inkSecondary} strokeWidth={1.9} />}
              title="Open settings"
              showChevron
              tokens={tokens}
              onPress={() => navigation.navigate("Settings")}
            />
          </ListSection>
        </ScrollView>
      ) : (
        <FlatList
          data={matchedTracks}
          keyExtractor={(item) => item.id}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            paddingTop: 8,
            paddingBottom: Math.max(insets.bottom, 24),
          }}
          ListHeaderComponent={
            <View className="mb-2" style={{ gap: 20 }}>
              {matchedArtists.length > 0 ? (
                <View>
                  <Text className="mb-2 px-4 font-grace-bold text-label text-ink-muted">
                    Artists
                  </Text>
                  <View className="px-4">
                    <ListSection>
                      {matchedArtists.map((artist, idx) => (
                        <ListRow
                          key={artist.artist}
                          showDivider={idx > 0}
                          leading={
                            <View className="h-9 w-9 overflow-hidden rounded-full bg-surface">
                              <CoverArt
                                serverUrl={state.serverUrl}
                                authToken={state.authToken}
                                coverHash={artist.coverHash}
                                seedText={artist.artist}
                                size={36}
                                monogramClassName="text-xs"
                              />
                            </View>
                          }
                          title={artist.artist}
                          subtitle={`${artist.trackCount} ${artist.trackCount === 1 ? "song" : "songs"}`}
                          showChevron
                          tokens={tokens}
                          onPress={() => {
                            controller.recordRecentSearch(trimmedQuery);
                            navigation.navigate("ArtistDetail", { artist: artist.artist });
                          }}
                        />
                      ))}
                    </ListSection>
                  </View>
                </View>
              ) : null}

              {matchedAlbums.length > 0 ? (
                <View>
                  <Text className="mb-2 px-4 font-grace-bold text-label text-ink-muted">
                    Albums
                  </Text>
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={{ paddingHorizontal: 16, gap: 12 }}
                  >
                    {matchedAlbums.map((album) => (
                      <AlbumCard
                        key={album.key}
                        item={album}
                        serverUrl={state.serverUrl}
                        authToken={state.authToken}
                        tokens={tokens}
                        artSize={124}
                        className="w-[124px]"
                        isActive={
                          state.currentTrack !== null &&
                          `${state.currentTrack.album}::${state.currentTrack.artist}` === album.key
                        }
                        isPlaying={isPlaying}
                        onPress={() => {
                          controller.recordRecentSearch(trimmedQuery);
                          navigation.navigate("AlbumDetail", { albumKey: album.key });
                        }}
                      />
                    ))}
                  </ScrollView>
                </View>
              ) : null}

              {matchedTracks.length > 0 ? (
                <View className="flex-row items-center justify-between px-4">
                  <Text className="font-grace-bold text-label text-ink-muted">Songs</Text>
                  <Text style={TABULAR_NUMS_STYLE} className="font-grace text-xs text-ink-muted">
                    {matchedTracks.length}
                  </Text>
                </View>
              ) : null}
            </View>
          }
          ListEmptyComponent={
            <View className="items-center px-6 py-16">
              <Text className="font-grace-medium text-base text-ink">No matching results</Text>
              <Text className="font-grace mt-1.5 text-center text-sm text-ink-secondary">
                Try another song title, artist, or album.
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
              onPress={() => {
                controller.recordRecentSearch(trimmedQuery);
                void controller.playFromList(matchedTracks, index, "Search");
              }}
              onOpenActions={() => openTrackActions(item)}
            />
          )}
        />
      )}
    </View>
  );
}

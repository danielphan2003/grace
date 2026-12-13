import { useState } from "react";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { ChevronRight, Disc3, Play, Search, Settings, Shuffle } from "lucide-react-native";
import { FlatList, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";

import { AlbumCard } from "../components/AlbumCard.tsx";
import { CoverArt } from "../components/CoverArt.tsx";
import { IconPressable } from "../components/IconPressable.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { TRACK_ROW_HEIGHT, TrackRow } from "../components/TrackRow.tsx";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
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
    recentTracks,
    openAutheliaSignIn,
    openTrackActions,
  } = useGraceApp();

  const [shelfHeight, setShelfHeight] = useState(0);
  const isPlaying = state.playback.state === "playing";
  const resumeTrack = state.currentTrack === null ? recentTracks[0] : undefined;
  const shelf = recentTracks.filter(
    (track) => track.id !== state.currentTrack?.id && track.id !== resumeTrack?.id,
  );

  return (
    <View style={{ flex: 1, paddingTop: insets.top }} className="bg-canvas">
      {/* Calm editorial header */}
      <View className="h-14 shrink-0 flex-row items-center justify-between px-5">
        <Text className="font-grace-bold text-2xl tracking-tight text-ink">Listen</Text>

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

      {state.tracks.length === 0 ? (
        <ScrollView
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: "center",
            paddingHorizontal: 24,
            paddingBottom: 40,
          }}
          refreshControl={
            <RefreshControl
              refreshing={state.isSyncing}
              onRefresh={() => void controller.syncLibrary()}
              tintColor={tokens.accent}
            />
          }
        >
          <View className="items-center gap-3">
            <Disc3 size={40} strokeWidth={1.4} color={tokens.accent} />
            <Text className="font-grace-bold text-title text-ink">
              {state.isSyncing
                ? "Loading your library"
                : state.authToken
                  ? "No songs yet"
                  : "Sign in to Grace"}
            </Text>
            {!state.isSyncing ? (
              <RowPressable
                accessibilityRole="button"
                haptic="light"
                onPress={() =>
                  state.authToken ? void controller.syncLibrary() : void openAutheliaSignIn()
                }
                style={{ backgroundColor: tokens.accent }}
                className="mt-2 h-12 flex-row items-center justify-center rounded-full px-6"
              >
                <Text style={{ color: tokens.canvas }} className="font-grace-bold text-sm">
                  {state.authToken ? "Sync library" : "Sign in with Authelia"}
                </Text>
              </RowPressable>
            ) : null}
            <RowPressable
              accessibilityRole="button"
              haptic="light"
              onPress={() => navigation.navigate("SettingsAccount")}
              className="h-11 justify-center"
            >
              <Text className="font-grace-medium text-sm text-ink-secondary">
                Account &amp; Server
              </Text>
            </RowPressable>
          </View>
        </ScrollView>
      ) : (
        <FlatList
          data={state.tracks}
          keyExtractor={(item) => item.id}
          initialNumToRender={12}
          maxToRenderPerBatch={8}
          windowSize={5}
          removeClippedSubviews
          getItemLayout={(_data, index) => ({
            length: TRACK_ROW_HEIGHT,
            offset: shelfHeight + TRACK_ROW_HEIGHT * index,
            index,
          })}
          contentContainerStyle={{ paddingBottom: miniPlayerInset }}
          refreshControl={
            <RefreshControl
              refreshing={state.isSyncing}
              onRefresh={() => void controller.syncLibrary()}
              tintColor={tokens.accent}
            />
          }
          ListHeaderComponent={
            <View
              onLayout={(event) => setShelfHeight(event.nativeEvent.layout.height)}
              className="pb-3 pt-1.5"
              style={{ gap: 24 }}
            >
              {resumeTrack ? (
                <RowPressable
                  accessibilityRole="button"
                  accessibilityLabel={"Resume " + resumeTrack.title}
                  haptic="light"
                  onPress={() => void controller.resumeRecent(recentTracks)}
                >
                  <View className="flex-row items-center gap-4 px-5">
                    <View className="overflow-hidden rounded-xl">
                      <CoverArt
                        serverUrl={state.serverUrl}
                        authToken={state.authToken}
                        coverHash={resumeTrack.coverHash}
                        seedText={resumeTrack.album || resumeTrack.title}
                        size={84}
                        monogramClassName="text-2xl"
                      />
                    </View>
                    <View className="min-w-0 flex-1">
                      <Text className="font-grace-medium text-xs text-ink-secondary">
                        Continue listening
                      </Text>
                      <Text
                        numberOfLines={1}
                        className="mt-1 font-grace-bold text-lg tracking-tight text-ink"
                      >
                        {resumeTrack.title}
                      </Text>
                      <Text numberOfLines={1} className="font-grace text-sm text-ink-secondary">
                        {resumeTrack.artist}
                      </Text>
                    </View>
                    <View
                      style={{ backgroundColor: tokens.accent }}
                      className="h-11 w-11 items-center justify-center rounded-full"
                    >
                      <Play size={17} color={tokens.canvas} fill={tokens.canvas} />
                    </View>
                  </View>
                </RowPressable>
              ) : null}

              {/* Recently played shelf */}
              {shelf.length > 0 ? (
                <View>
                  <View className="mb-3 flex-row items-center justify-between px-5">
                    <Text className="font-grace-bold text-headline tracking-tight text-ink">
                      Recently played
                    </Text>
                  </View>
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={{ paddingHorizontal: 20, gap: 12 }}
                  >
                    {shelf.slice(0, 12).map((track, index) => (
                      <RowPressable
                        key={track.id}
                        accessibilityRole="button"
                        accessibilityLabel={`Play ${track.title} by ${track.artist}`}
                        haptic="light"
                        onPress={() =>
                          void controller.playFromList(shelf, index, "Recently played")
                        }
                        className="w-[132px] shrink-0"
                      >
                        <View
                          style={{
                            width: 132,
                            height: 132,
                            borderRadius: 14,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: tokens.border,
                          }}
                          className="overflow-hidden bg-grouped-card"
                        >
                          <CoverArt
                            serverUrl={state.serverUrl}
                            authToken={state.authToken}
                            coverHash={track.coverHash}
                            seedText={track.album || track.title}
                            size={132}
                            monogramClassName="text-3xl"
                          />
                        </View>
                        <Text
                          numberOfLines={1}
                          className="mt-2 font-grace-medium text-xs tracking-tight text-ink"
                        >
                          {track.title}
                        </Text>
                        <Text
                          numberOfLines={1}
                          className="font-grace mt-0.5 text-2xs text-ink-secondary"
                        >
                          {track.artist}
                        </Text>
                      </RowPressable>
                    ))}
                  </ScrollView>
                </View>
              ) : null}

              {albums.length > 0 ? (
                <View>
                  <View className="mb-2.5 flex-row items-center justify-between px-5">
                    <Text className="font-grace-bold text-headline tracking-tight text-ink">
                      Albums
                    </Text>
                    <RowPressable
                      accessibilityRole="button"
                      accessibilityLabel="See all albums"
                      haptic="light"
                      onPress={() => navigation.navigate("Albums")}
                      className="h-9 flex-row items-center rounded-full pl-3 pr-1"
                    >
                      <Text className="font-grace-medium text-xs text-ink-secondary">See all</Text>
                      <ChevronRight size={15} color={tokens.inkMuted} strokeWidth={2} />
                    </RowPressable>
                  </View>

                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={{ paddingHorizontal: 20, gap: 14 }}
                  >
                    {albums.slice(0, 14).map((item) => (
                      <AlbumCard
                        key={item.key}
                        item={item}
                        serverUrl={state.serverUrl}
                        authToken={state.authToken}
                        tokens={tokens}
                        artSize={148}
                        className="w-[148px]"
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

              <View className="flex-row items-center justify-between px-5">
                <View className="flex-row items-baseline gap-2">
                  <Text className="font-grace-bold text-headline tracking-tight text-ink">
                    Songs
                  </Text>
                  <Text style={TABULAR_NUMS_STYLE} className="font-grace text-xs text-ink-muted">
                    {state.tracks.length}
                  </Text>
                </View>
                <IconPressable
                  accessibilityRole="button"
                  accessibilityLabel="Shuffle songs"
                  haptic="light"
                  onPress={() => void controller.playShuffleAll()}
                  className="h-11 w-11 items-center justify-center"
                >
                  <Shuffle size={18} color={tokens.accent} />
                </IconPressable>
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

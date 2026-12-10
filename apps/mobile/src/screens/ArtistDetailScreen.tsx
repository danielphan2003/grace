import { useNavigation, useRoute, type RouteProp } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { Image } from "expo-image";
import { ArrowLeft, Play, Shuffle } from "lucide-react-native";
import { ScrollView, Text, View } from "react-native";
import Animated, {
  Extrapolation,
  interpolate,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

import { AlbumCard } from "../components/AlbumCard.tsx";
import { buildAuthHeaders, buildCoverUri, CoverArt } from "../components/CoverArt.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { TrackRow } from "../components/TrackRow.tsx";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { GraceRootStackParamList } from "../navigation/types.ts";

type ArtistDetailRoute = RouteProp<GraceRootStackParamList, "ArtistDetail">;
type ArtistDetailNav = NativeStackNavigationProp<GraceRootStackParamList, "ArtistDetail">;

export function ArtistDetailScreen() {
  const navigation = useNavigation<ArtistDetailNav>();
  const route = useRoute<ArtistDetailRoute>();
  const { controller, state, tokens, insets, artistMap, albums, openTrackActions } = useGraceApp();

  const artistEntry = artistMap.get(route.params.artist) ?? null;
  const artistAlbums = albums.filter((album) => album.artist === route.params.artist);
  const scrollY = useSharedValue(0);

  const scrollHandler = useAnimatedScrollHandler({
    onScroll: (event) => {
      scrollY.value = event.contentOffset.y;
    },
  });

  const stickyBgStyle = useAnimatedStyle(() => ({
    opacity: interpolate(scrollY.value, [110, 185], [0, 1], Extrapolation.CLAMP),
  }));

  const stickyTitleStyle = useAnimatedStyle(() => ({
    opacity: interpolate(scrollY.value, [140, 200], [0, 1], Extrapolation.CLAMP),
    transform: [
      {
        translateY: interpolate(scrollY.value, [140, 200], [6, 0], Extrapolation.CLAMP),
      },
    ],
  }));

  const heroStyle = useAnimatedStyle(() => ({
    opacity: interpolate(scrollY.value, [0, 170], [1, 0.25], Extrapolation.CLAMP),
    transform: [
      {
        scale: interpolate(scrollY.value, [-120, 0, 180], [1.08, 1, 0.92], Extrapolation.CLAMP),
      },
    ],
  }));

  if (artistEntry === null) {
    return (
      <View style={{ flex: 1, paddingTop: insets.top }} className="bg-canvas">
        <View className="h-14 flex-row items-center px-4">
          <RowPressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            haptic="light"
            onPress={() => navigation.goBack()}
            className="-ml-2 h-12 w-12 items-center justify-center rounded-full"
          >
            <ArrowLeft size={21} color={tokens.ink} strokeWidth={2} />
          </RowPressable>
        </View>
        <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 24 }}>
          <Text className="text-center font-grace-medium text-base text-ink-secondary">
            Artist not found in local library.
          </Text>
        </ScrollView>
      </View>
    );
  }

  const coverUri = buildCoverUri(state.serverUrl, artistEntry.coverHash);
  const headers = buildAuthHeaders(state.authToken);
  const isPlaying = state.playback.state === "playing";
  const headerBarHeight = insets.top + 56;

  return (
    <View className="flex-1 bg-canvas">
      {/* Sticky Collapsible 56dp Header */}
      <View
        pointerEvents="box-none"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: headerBarHeight,
          paddingTop: insets.top,
          zIndex: 20,
        }}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            {
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              backgroundColor: tokens.canvas,
            },
            stickyBgStyle,
          ]}
        />
        <View className="h-14 flex-row items-center justify-between px-4">
          <RowPressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            haptic="light"
            onPress={() => navigation.goBack()}
            className="-ml-2 h-12 w-12 items-center justify-center rounded-full"
          >
            <ArrowLeft size={21} color={tokens.ink} strokeWidth={2} />
          </RowPressable>

          <Animated.View style={[{ flex: 1, paddingHorizontal: 8 }, stickyTitleStyle]}>
            <Text numberOfLines={1} className="font-grace-bold text-headline text-ink">
              {artistEntry.artist}
            </Text>
          </Animated.View>

          <Animated.View style={stickyTitleStyle}>
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={`Play ${artistEntry.artist}`}
              haptic="light"
              onPress={() =>
                void controller.playFromList(artistEntry.tracks, 0, artistEntry.artist)
              }
              style={{ backgroundColor: tokens.accent }}
              className="h-10 flex-row items-center rounded-full px-4"
            >
              <Play size={14} color="#ffffff" fill="#ffffff" />
              <Text className="ml-1.5 font-grace-bold text-xs text-white">Play</Text>
            </RowPressable>
          </Animated.View>
        </View>
      </View>

      <Animated.FlatList
        data={[...artistEntry.tracks]}
        keyExtractor={(item) => item.id}
        onScroll={scrollHandler}
        scrollEventThrottle={16}
        contentContainerStyle={{ paddingBottom: 28 }}
        ListHeaderComponent={
          <View>
            <View
              className="relative overflow-hidden pb-5"
              style={{ paddingTop: headerBarHeight + 8 }}
            >
              {coverUri !== null ? (
                <Image
                  source={headers !== undefined ? { uri: coverUri, headers } : { uri: coverUri }}
                  blurRadius={50}
                  contentFit="cover"
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                    height: 300,
                    opacity: 0.24,
                  }}
                />
              ) : null}

              <View
                pointerEvents="none"
                style={{ position: "absolute", top: 0, left: 0, right: 0, height: 310 }}
              >
                <Svg width="100%" height="100%" preserveAspectRatio="none">
                  <Defs>
                    <LinearGradient id="artistHeroFade" x1="0%" y1="0%" x2="0%" y2="100%">
                      <Stop offset="0%" stopColor={tokens.canvas} stopOpacity="0.15" />
                      <Stop offset="70%" stopColor={tokens.canvas} stopOpacity="0.78" />
                      <Stop offset="100%" stopColor={tokens.canvas} stopOpacity="1" />
                    </LinearGradient>
                  </Defs>
                  <Rect x="0" y="0" width="100%" height="100%" fill="url(#artistHeroFade)" />
                </Svg>
              </View>

              <Animated.View style={heroStyle} className="items-center px-6">
                <View
                  style={{
                    width: 176,
                    height: 176,
                    shadowColor: "#000000",
                    shadowOffset: { width: 0, height: 10 },
                    shadowOpacity: 0.22,
                    shadowRadius: 18,
                    elevation: 8,
                  }}
                  className="overflow-hidden rounded-full bg-grouped-card"
                >
                  <CoverArt
                    serverUrl={state.serverUrl}
                    authToken={state.authToken}
                    coverHash={artistEntry.coverHash}
                    seedText={artistEntry.artist}
                    size={176}
                    monogramClassName="text-5xl"
                  />
                </View>

                <Text
                  numberOfLines={2}
                  className="mt-5 text-center font-grace-bold text-title tracking-tight text-ink"
                >
                  {artistEntry.artist}
                </Text>

                <Text style={TABULAR_NUMS_STYLE} className="font-grace mt-1 text-xs text-ink-muted">
                  {artistEntry.albumCount} {artistEntry.albumCount === 1 ? "album" : "albums"} ·{" "}
                  {artistEntry.trackCount} {artistEntry.trackCount === 1 ? "song" : "songs"}
                </Text>

                <View
                  className="mt-5 w-full max-w-[340px] flex-row items-center"
                  style={{ gap: 12 }}
                >
                  <RowPressable
                    accessibilityRole="button"
                    haptic="light"
                    onPress={() =>
                      void controller.playFromList(artistEntry.tracks, 0, artistEntry.artist)
                    }
                    style={{ backgroundColor: tokens.accent }}
                    className="h-12 flex-1 flex-row items-center justify-center rounded-full px-5"
                  >
                    <Play size={16} color="#ffffff" fill="#ffffff" />
                    <Text className="ml-2 font-grace-bold text-sm text-white">Play</Text>
                  </RowPressable>

                  <RowPressable
                    accessibilityRole="button"
                    haptic="light"
                    onPress={() =>
                      void controller.playShuffledList(artistEntry.tracks, artistEntry.artist)
                    }
                    className="h-12 flex-1 flex-row items-center justify-center rounded-full bg-grouped-card px-5"
                  >
                    <Shuffle size={15} color={tokens.ink} strokeWidth={2} />
                    <Text className="ml-2 font-grace-medium text-sm text-ink">Shuffle</Text>
                  </RowPressable>
                </View>
              </Animated.View>
            </View>

            {artistAlbums.length > 0 ? (
              <View className="mb-4">
                <Text className="mb-2 px-4 font-grace-bold text-headline text-ink">Albums</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ paddingHorizontal: 16, gap: 12 }}
                >
                  {artistAlbums.map((item) => (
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

            <Text className="mb-1 px-4 font-grace-bold text-headline text-ink">Songs</Text>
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
            onPress={() =>
              void controller.playFromList(artistEntry.tracks, index, artistEntry.artist)
            }
            onOpenActions={() => openTrackActions(item)}
          />
        )}
      />
    </View>
  );
}

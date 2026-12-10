import { coverGradientPalette, formatDuration, formatSampleRate } from "@grace/client-runtime";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { Image } from "expo-image";
import {
  ChevronDown,
  Gauge,
  Heart,
  ListMusic,
  MicVocal,
  Moon,
  MoreVertical,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
} from "lucide-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Dimensions, Pressable, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Extrapolation,
  FadeIn,
  FadeOut,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import Svg, { Defs, LinearGradient, RadialGradient, Rect, Stop } from "react-native-svg";

import { buildAuthHeaders, buildCoverUri, CoverArt } from "../components/CoverArt.tsx";
import { KaraokeLyrics } from "../components/KaraokeLyrics.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { WaveformScrubber } from "../components/WaveformScrubber.tsx";
import { impactMedium, tickLight } from "../lib/haptics.ts";
import { buildAlbumKey } from "../lib/library.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { GraceRootStackParamList } from "../navigation/types.ts";

type NowPlayingNav = NativeStackNavigationProp<GraceRootStackParamList, "NowPlaying">;

export function NowPlayingScreen() {
  const navigation = useNavigation<NowPlayingNav>();
  const {
    controller,
    state,
    insets,
    openTrackActions,
    openQueue,
    openDsp,
    openSleepTimer,
    openSpeedSheet,
    openLyricsOffset,
  } = useGraceApp();

  const clock = useSyncExternalStore(controller.subscribeClock, controller.getClockSnapshot);
  const [lyricsVisible, setLyricsVisible] = useState(false);
  const [heroBounds, setHeroBounds] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: 0, height: 0 });

  const translateY = useSharedValue(0);
  const playRadius = useSharedValue(state.playback.state === "playing" ? 20 : 32);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- springs play/pause button between circle (paused) and Material 3 squircle (playing)
  useEffect(() => {
    playRadius.value = withSpring(state.playback.state === "playing" ? 20 : 32, {
      damping: 18,
      stiffness: 260,
    });
  }, [playRadius, state.playback.state]);

  const playButtonRadiusStyle = useAnimatedStyle(() => ({
    borderRadius: playRadius.value,
  }));

  const dismissScreen = () => {
    navigation.goBack();
  };

  const makePullDownGesture = () =>
    Gesture.Pan()
      .activeOffsetY(8)
      .failOffsetY(-14)
      .failOffsetX([-28, 28])
      .onUpdate((event) => {
        translateY.value = Math.max(0, event.translationY);
      })
      .onEnd((event) => {
        if (event.translationY > 80 || event.velocityY > 550) {
          translateY.value = withTiming(420, { duration: 160 }, (finished) => {
            if (finished) {
              runOnJS(dismissScreen)();
            }
          });
        } else {
          translateY.value = withSpring(0, { damping: 22, stiffness: 280 });
        }
      });

  const headerPullDownGesture = makePullDownGesture();
  const artworkPullDownGesture = makePullDownGesture();

  const containerAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
    opacity: interpolate(translateY.value, [0, 320], [1, 0.35], Extrapolation.CLAMP),
  }));

  const track = state.currentTrack;
  const isPlaying = state.playback.state === "playing";
  const isFavorite = track !== null && state.favoriteIds.has(track.id);
  const sampleRateLabel = formatSampleRate(track?.sampleRateHz);
  const qualityBadge =
    track !== null
      ? track.codec === "flac"
        ? sampleRateLabel !== null
          ? `FLAC · ${sampleRateLabel}`
          : "Lossless"
        : track.codec.toUpperCase()
      : null;

  const fallbackPalette = coverGradientPalette(track?.album ?? track?.title ?? "Grace");
  const songPalette = state.songPalette;
  const backdropTop = songPalette?.backdropTopHex ?? fallbackPalette.backdropHex;
  const backdropMid = songPalette?.backdropMidHex ?? "#14161a";
  const backdropBottom = songPalette?.backdropBottomHex ?? "#0a0b0e";
  const accentHex = songPalette?.accentHex ?? fallbackPalette.accentHex;
  const accentOnHex = songPalette?.accentOnHex ?? "#09090b";

  const coverUri = buildCoverUri(state.serverUrl, track?.coverHash);
  const headers = buildAuthHeaders(state.authToken);
  const activeListLength = Math.max(state.queue.length, state.tracks.length);
  const canNext =
    track !== null && (state.repeatMode !== "off" || state.currentIndex < activeListLength - 1);

  const screenWidth = Dimensions.get("window").width;
  const maxArtworkWidth = Math.max(260, screenWidth - 32);
  const artworkSize =
    heroBounds.width > 0 && heroBounds.height > 0
      ? Math.max(240, Math.min(heroBounds.width, heroBounds.height - 8, maxArtworkWidth))
      : maxArtworkWidth;

  const navigateToArtist = () => {
    if (track === null) return;
    tickLight();
    navigation.replace("ArtistDetail", { artist: track.artist });
  };

  const navigateToAlbum = () => {
    if (track === null) return;
    tickLight();
    navigation.replace("AlbumDetail", { albumKey: buildAlbumKey(track.album, track.artist) });
  };

  const hasCustomSpeed = Math.abs(state.playbackRate - 1) >= 0.01;

  return (
    <Animated.View
      style={[
        {
          flex: 1,
          backgroundColor: backdropBottom,
        },
        containerAnimatedStyle,
      ]}
      className="relative overflow-hidden"
    >
      {/* Full-bleed edge-to-edge per-song tonal backdrop (under status bar & gesture bar) */}
      <View
        pointerEvents="none"
        style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      >
        <Svg
          width="100%"
          height="100%"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        >
          <Defs>
            <LinearGradient id="npBaseWash" x1="0%" y1="0%" x2="0%" y2="100%">
              <Stop offset="0%" stopColor={backdropTop} stopOpacity="1" />
              <Stop offset="48%" stopColor={backdropMid} stopOpacity="1" />
              <Stop offset="100%" stopColor={backdropBottom} stopOpacity="1" />
            </LinearGradient>
            <RadialGradient id="npAccentBloom" cx="30%" cy="22%" r="72%">
              <Stop offset="0%" stopColor={accentHex} stopOpacity="0.26" />
              <Stop offset="100%" stopColor={backdropTop} stopOpacity="0" />
            </RadialGradient>
          </Defs>
          <Rect x="0" y="0" width="100" height="100" fill="url(#npBaseWash)" />
          <Rect x="0" y="0" width="100" height="100" fill="url(#npAccentBloom)" />
        </Svg>

        {coverUri !== null ? (
          <Image
            source={headers !== undefined ? { uri: coverUri, headers } : { uri: coverUri }}
            blurRadius={72}
            contentFit="cover"
            style={{
              position: "absolute",
              top: -40,
              left: -40,
              right: -40,
              bottom: -40,
              opacity: 0.24,
            }}
          />
        ) : null}

        {/* Self-contained scrim SVG with its own Defs so gradient always resolves cleanly */}
        <Svg
          width="100%"
          height="100%"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        >
          <Defs>
            <LinearGradient id="npReadabilityScrim" x1="0%" y1="0%" x2="0%" y2="100%">
              <Stop offset="0%" stopColor={backdropTop} stopOpacity="0.22" />
              <Stop offset="50%" stopColor={backdropMid} stopOpacity="0.34" />
              <Stop offset="100%" stopColor={backdropBottom} stopOpacity="0.72" />
            </LinearGradient>
          </Defs>
          <Rect x="0" y="0" width="100" height="100" fill="url(#npReadabilityScrim)" />
        </Svg>
      </View>

      {/* Foreground Content with Safe Area Insets */}
      <View
        style={{
          flex: 1,
          paddingTop: insets.top + 2,
          paddingBottom: Math.max(insets.bottom, 10),
        }}
      >
        {/* Whisper-quiet Top Bar (pulls down to dismiss; zero cluttered pills) */}
        <GestureDetector gesture={headerPullDownGesture}>
          <View className="z-10 shrink-0">
            <View className="items-center pt-1.5 pb-0.5">
              <View className="h-1 w-9 rounded-full bg-white/25" />
            </View>
            <View className="h-11 flex-row items-center justify-between px-3">
              <RowPressable
                accessibilityRole="button"
                accessibilityLabel="Close now playing"
                haptic="light"
                onPress={dismissScreen}
                className="h-11 w-11 items-center justify-center rounded-full"
              >
                <ChevronDown size={22} color="rgba(255,255,255,0.85)" strokeWidth={2} />
              </RowPressable>

              <Text
                numberOfLines={1}
                className="max-w-[60%] font-grace-medium text-xs text-white/60"
              >
                {state.queueSourceLabel}
              </Text>

              <View className="h-11 w-11" />
            </View>
          </View>
        </GestureDetector>

        {/* Locked Hero Region: Big Album Cover OR In-Place Lyrics (zero shift below!) */}
        <View
          onLayout={(event) => {
            const { width, height } = event.nativeEvent.layout;
            if (
              Math.abs(width - heroBounds.width) > 2 ||
              Math.abs(height - heroBounds.height) > 2
            ) {
              setHeroBounds({ width, height });
            }
          }}
          className="z-10 flex-1 justify-center px-4"
        >
          {lyricsVisible ? (
            <Animated.View
              key="lyrics-hero"
              entering={FadeIn.duration(180)}
              exiting={FadeOut.duration(140)}
              className="flex-1 px-1"
            >
              <KaraokeLyrics
                lyrics={state.lyrics}
                activeLyric={clock.activeLyric}
                accentColor={accentHex}
                prefs={state.lyricsPrefs}
                lyricsOffsetMs={state.lyricsOffsetMs}
                onSeekToMs={(ms) => controller.seekTo(ms)}
                onOpenOffsetDialog={openLyricsOffset}
              />
            </Animated.View>
          ) : (
            <GestureDetector gesture={artworkPullDownGesture}>
              <Animated.View
                key="artwork-hero"
                entering={FadeIn.duration(180)}
                exiting={FadeOut.duration(140)}
                className="flex-1 items-center justify-center"
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Show synced lyrics"
                  onPress={() => {
                    tickLight();
                    setLyricsVisible(true);
                  }}
                  style={{
                    width: artworkSize,
                    height: artworkSize,
                    shadowColor: "#000000",
                    shadowOffset: { width: 0, height: 16 },
                    shadowOpacity: 0.36,
                    shadowRadius: 24,
                    elevation: 12,
                  }}
                  className="overflow-hidden rounded-[20px] bg-black/25 active:opacity-95"
                >
                  <CoverArt
                    serverUrl={state.serverUrl}
                    authToken={state.authToken}
                    coverHash={track?.coverHash}
                    seedText={track?.album ?? track?.title ?? "Grace"}
                    size={artworkSize}
                    monogramClassName="text-6xl"
                  />
                </Pressable>
              </Animated.View>
            </GestureDetector>
          )}
        </View>

        {/* Rock-Solid Bottom Control Stack (never moves when switching Artwork <-> Lyrics) */}
        <View className="z-10 shrink-0 px-5 pt-3">
          {/* Title + Tappable Artist/Album + Favorite + More */}
          <View className="flex-row items-center justify-between" style={{ gap: 8 }}>
            <View className="min-w-0 flex-1">
              <Text
                numberOfLines={1}
                className="font-grace-bold text-title tracking-tight text-white"
              >
                {track?.title ?? "Nothing playing"}
              </Text>

              <View className="mt-1 flex-row items-center" style={{ gap: 6 }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={track === null}
                  onPress={navigateToArtist}
                  hitSlop={6}
                  className="shrink active:opacity-75"
                >
                  <Text numberOfLines={1} className="font-grace-medium text-sm text-white/80">
                    {track?.artist ?? "Choose a song"}
                  </Text>
                </Pressable>
              </View>

              <Pressable
                accessibilityRole="button"
                disabled={track === null}
                onPress={navigateToAlbum}
                hitSlop={6}
                className="mt-0.5 self-start active:opacity-75"
              >
                <Text numberOfLines={1} className="font-grace text-xs text-white/55">
                  {track?.album ?? " "}
                </Text>
              </Pressable>
            </View>

            <View className="flex-row items-center">
              <RowPressable
                accessibilityRole="button"
                accessibilityLabel={isFavorite ? "Remove from favorites" : "Add to favorites"}
                haptic="light"
                onPress={() => {
                  if (track !== null) controller.toggleFavorite(track.id);
                }}
                className="h-11 w-11 items-center justify-center rounded-full"
              >
                <Heart
                  size={21}
                  color={isFavorite ? accentHex : "rgba(255,255,255,0.8)"}
                  fill={isFavorite ? accentHex : "none"}
                  strokeWidth={1.9}
                />
              </RowPressable>
              <RowPressable
                accessibilityRole="button"
                accessibilityLabel="More actions"
                haptic="light"
                onPress={() => {
                  if (track !== null) openTrackActions(track, { fromNowPlaying: true });
                }}
                className="h-11 w-11 items-center justify-center rounded-full"
              >
                <MoreVertical size={20} color="rgba(255,255,255,0.8)" strokeWidth={1.9} />
              </RowPressable>
            </View>
          </View>

          {/* Waveform Scrubber + Timestamps + Subtle Codec Readout */}
          <View className="mt-3">
            <WaveformScrubber
              seed={track?.id ?? "grace-idle"}
              value={clock.positionMs}
              max={Math.max(1, state.playback.durationMs || track?.durationMs || 1)}
              accentColor={accentHex}
              disabled={track === null}
              onChange={(ms) => controller.seekTo(ms)}
            />
            <View className="mt-0.5 flex-row items-center justify-between px-1">
              <Text style={TABULAR_NUMS_STYLE} className="font-grace-medium text-3xs text-white/60">
                {formatDuration(clock.positionMs)}
              </Text>
              {qualityBadge !== null ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Audio quality: ${qualityBadge}`}
                  onPress={() => {
                    tickLight();
                    openDsp();
                  }}
                  hitSlop={6}
                  className="active:opacity-70"
                >
                  <Text
                    style={TABULAR_NUMS_STYLE}
                    className="font-grace-medium text-3xs text-white/50"
                  >
                    {qualityBadge}
                  </Text>
                </Pressable>
              ) : null}
              <Text style={TABULAR_NUMS_STYLE} className="font-grace-medium text-3xs text-white/60">
                {formatDuration(state.playback.durationMs || track?.durationMs || 0)}
              </Text>
            </View>
          </View>

          {/* Transport Row */}
          <View className="mt-4 flex-row items-center justify-between">
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={state.shuffle ? "Disable shuffle" : "Enable shuffle"}
              haptic="light"
              onPress={() => controller.toggleShuffle()}
              className="h-12 w-12 items-center justify-center rounded-full"
            >
              <Shuffle
                size={20}
                color={state.shuffle ? accentHex : "rgba(255,255,255,0.68)"}
                strokeWidth={1.9}
              />
            </RowPressable>

            <RowPressable
              accessibilityRole="button"
              accessibilityLabel="Previous track"
              disabled={track === null}
              haptic="light"
              onPress={() => controller.playPrevious()}
              className="h-12 w-12 items-center justify-center rounded-full"
            >
              <SkipBack size={26} color="#ffffff" strokeWidth={1.9} />
            </RowPressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isPlaying ? "Pause" : "Play"}
              onPress={() => {
                impactMedium();
                controller.togglePlay();
              }}
              className="active:opacity-90"
            >
              <Animated.View
                style={[
                  {
                    width: 64,
                    height: 64,
                    backgroundColor: accentHex,
                  },
                  playButtonRadiusStyle,
                ]}
                className="items-center justify-center"
              >
                {isPlaying ? (
                  <Pause size={26} color={accentOnHex} fill={accentOnHex} />
                ) : (
                  <Play
                    size={26}
                    color={accentOnHex}
                    fill={accentOnHex}
                    style={{ marginLeft: 2 }}
                  />
                )}
              </Animated.View>
            </Pressable>

            <RowPressable
              accessibilityRole="button"
              accessibilityLabel="Next track"
              disabled={!canNext}
              haptic="light"
              onPress={() => controller.playNext()}
              style={{ opacity: canNext ? 1 : 0.35 }}
              className="h-12 w-12 items-center justify-center rounded-full"
            >
              <SkipForward size={26} color="#ffffff" strokeWidth={1.9} />
            </RowPressable>

            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={`Repeat: ${state.repeatMode}`}
              haptic="light"
              onPress={() => controller.cycleRepeatMode()}
              className="h-12 w-12 items-center justify-center rounded-full"
            >
              {state.repeatMode === "one" ? (
                <Repeat1 size={20} color={accentHex} strokeWidth={1.9} />
              ) : (
                <Repeat
                  size={20}
                  color={state.repeatMode !== "off" ? accentHex : "rgba(255,255,255,0.68)"}
                  strokeWidth={1.9}
                />
              )}
            </RowPressable>
          </View>

          {/* Minimal 5-Icon Bottom Utility Dock (Symfonium-inspired) */}
          <View className="mt-4 flex-row items-center justify-around pt-1">
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel="Sleep timer"
              haptic="light"
              onPress={openSleepTimer}
              className="h-11 flex-1 items-center justify-center rounded-2xl"
            >
              <Moon
                size={19}
                color={state.sleepTimerMode !== "off" ? accentHex : "rgba(255,255,255,0.68)"}
                strokeWidth={1.85}
              />
            </RowPressable>

            <RowPressable
              accessibilityRole="button"
              accessibilityLabel="Playback speed"
              haptic="light"
              onPress={openSpeedSheet}
              className="h-11 flex-1 items-center justify-center rounded-2xl"
            >
              <Gauge
                size={19}
                color={hasCustomSpeed ? accentHex : "rgba(255,255,255,0.68)"}
                strokeWidth={1.85}
              />
            </RowPressable>

            <RowPressable
              accessibilityRole="button"
              accessibilityLabel="Up next queue"
              haptic="light"
              onPress={openQueue}
              className="h-11 flex-1 items-center justify-center rounded-2xl"
            >
              <ListMusic size={19} color="rgba(255,255,255,0.75)" strokeWidth={1.85} />
            </RowPressable>

            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={lyricsVisible ? "Show album artwork" : "Show synced lyrics"}
              haptic="light"
              onPress={() => setLyricsVisible((prev) => !prev)}
              onLongPress={openLyricsOffset}
              className="h-11 flex-1 items-center justify-center rounded-2xl"
            >
              <MicVocal
                size={19}
                color={lyricsVisible ? accentHex : "rgba(255,255,255,0.68)"}
                strokeWidth={1.85}
              />
            </RowPressable>

            <RowPressable
              accessibilityRole="button"
              accessibilityLabel="Audio and DSP"
              haptic="light"
              onPress={openDsp}
              className="h-11 flex-1 items-center justify-center rounded-2xl"
            >
              <SlidersHorizontal size={19} color="rgba(255,255,255,0.68)" strokeWidth={1.85} />
            </RowPressable>
          </View>
        </View>
      </View>
    </Animated.View>
  );
}

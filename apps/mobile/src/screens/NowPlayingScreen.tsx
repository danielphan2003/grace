import { coverGradientPalette, formatDuration, formatSampleRate } from "@grace/client-runtime";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { Image } from "expo-image";
import {
  ChevronDown,
  Heart,
  ListMusic,
  Maximize2,
  MicVocal,
  Minimize2,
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
import { useState } from "react";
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
import { buildAlbumKey, formatPlaybackRate } from "../lib/library.ts";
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
  } = useGraceApp();

  const [inlineLyricsOpen, setInlineLyricsOpen] = useState(false);
  const [fullLyricsOpen, setFullLyricsOpen] = useState(false);

  const translateY = useSharedValue(0);

  const dismissScreen = () => {
    if (fullLyricsOpen) {
      setFullLyricsOpen(false);
      return;
    }
    navigation.goBack();
  };

  const pullDownGesture = Gesture.Pan()
    .activeOffsetY([14, 999])
    .failOffsetX([-20, 20])
    .onUpdate((event) => {
      translateY.value = Math.max(0, event.translationY);
    })
    .onEnd((event) => {
      if (event.translationY > 110 || event.velocityY > 750) {
        translateY.value = withTiming(420, { duration: 160 }, (finished) => {
          if (finished) {
            runOnJS(dismissScreen)();
          }
        });
      } else {
        translateY.value = withSpring(0, { damping: 22, stiffness: 280 });
      }
    });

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
          ? `Lossless · ${sampleRateLabel}`
          : "Lossless"
        : track.codec.toUpperCase()
      : null;

  const palette = coverGradientPalette(track?.album ?? track?.title ?? "Grace");
  const coverUri = buildCoverUri(state.serverUrl, track?.coverHash);
  const headers = buildAuthHeaders(state.authToken);
  const activeListLength = Math.max(state.queue.length, state.tracks.length);
  const canNext =
    track !== null && (state.repeatMode !== "off" || state.currentIndex < activeListLength - 1);

  const screenWidth = Dimensions.get("window").width;
  const artworkSize = Math.min(344, Math.max(236, screenWidth - 48));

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

  const topChrome = (
    <View>
      <View className="items-center pt-2 pb-1">
        <View className="h-1 w-10 rounded-full bg-white/30" />
      </View>

      <View className="h-12 flex-row items-center justify-between px-3">
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel="Close now playing"
          haptic="light"
          onPress={dismissScreen}
          className="h-12 w-12 items-center justify-center rounded-full"
        >
          <ChevronDown size={24} color="rgba(255,255,255,0.9)" strokeWidth={2} />
        </RowPressable>

        <Text numberOfLines={1} className="max-w-[48%] font-grace-medium text-xs text-white/65">
          {fullLyricsOpen ? "Synced lyrics" : state.queueSourceLabel}
        </Text>

        <View className="flex-row items-center" style={{ gap: 4 }}>
          <RowPressable
            accessibilityRole="button"
            accessibilityLabel="Playback speed"
            haptic="light"
            onPress={openSpeedSheet}
            className="h-10 min-w-[48px] items-center justify-center rounded-full bg-white/12 px-3"
          >
            <Text style={TABULAR_NUMS_STYLE} className="font-grace-bold text-2xs text-white">
              {formatPlaybackRate(state.playbackRate)}
            </Text>
          </RowPressable>

          {inlineLyricsOpen || fullLyricsOpen ? (
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={fullLyricsOpen ? "Exit full-screen lyrics" : "Expand lyrics"}
              haptic="light"
              onPress={() => setFullLyricsOpen((prev) => !prev)}
              className="h-12 w-12 items-center justify-center rounded-full"
            >
              {fullLyricsOpen ? (
                <Minimize2 size={18} color="rgba(255,255,255,0.9)" strokeWidth={1.9} />
              ) : (
                <Maximize2 size={18} color="rgba(255,255,255,0.9)" strokeWidth={1.9} />
              )}
            </RowPressable>
          ) : null}
        </View>
      </View>
    </View>
  );

  return (
    <Animated.View
      style={[
        {
          flex: 1,
          backgroundColor: "#09090b",
          paddingTop: insets.top + 2,
          paddingBottom: Math.max(insets.bottom, 12),
        },
        containerAnimatedStyle,
      ]}
      className="relative overflow-hidden"
    >
      {/* Atmospheric ambient radial gradient glow */}
      <Svg
        width="100%"
        height="100%"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      >
        <Defs>
          <RadialGradient id="npGlowTop" cx="25%" cy="18%" r="68%">
            <Stop offset="0%" stopColor={palette.backdropHex} stopOpacity="0.92" />
            <Stop offset="100%" stopColor="#09090b" stopOpacity="0" />
          </RadialGradient>
          <RadialGradient id="npGlowBot" cx="82%" cy="85%" r="65%">
            <Stop offset="0%" stopColor={palette.backdropHex} stopOpacity="0.54" />
            <Stop offset="100%" stopColor="#09090b" stopOpacity="0" />
          </RadialGradient>
          <LinearGradient id="npScrim" x1="0%" y1="0%" x2="0%" y2="100%">
            <Stop offset="0%" stopColor="#09090b" stopOpacity="0.28" />
            <Stop offset="48%" stopColor="#09090b" stopOpacity="0.22" />
            <Stop offset="100%" stopColor="#09090b" stopOpacity="0.78" />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100" height="100" fill="#09090b" />
        <Rect x="0" y="0" width="100" height="100" fill="url(#npGlowTop)" />
        <Rect x="0" y="0" width="100" height="100" fill="url(#npGlowBot)" />
      </Svg>

      {/* Richer blurred cover backdrop */}
      {coverUri !== null ? (
        <Image
          source={headers !== undefined ? { uri: coverUri, headers } : { uri: coverUri }}
          blurRadius={60}
          contentFit="cover"
          style={{
            position: "absolute",
            top: -48,
            left: -48,
            right: -48,
            bottom: -48,
            opacity: 0.54,
          }}
        />
      ) : null}

      {/* Softer readability scrim */}
      <Svg
        width="100%"
        height="100%"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        pointerEvents="none"
      >
        <Rect x="0" y="0" width="100" height="100" fill="url(#npScrim)" />
      </Svg>

      {/* Top Bar (always pulls down to dismiss) */}
      <GestureDetector gesture={pullDownGesture}>
        <View className="z-10">{topChrome}</View>
      </GestureDetector>

      {/* Hero Slot: Artwork OR Karaoke Lyrics */}
      <View className="z-10 flex-1 justify-center px-5">
        {inlineLyricsOpen || fullLyricsOpen ? (
          <Animated.View
            key="lyrics-hero"
            entering={FadeIn.duration(180)}
            exiting={FadeOut.duration(140)}
            className="flex-1"
          >
            <KaraokeLyrics
              lyrics={state.lyrics}
              activeLyric={state.activeLyric}
              accentColor={palette.accentHex}
              prefs={state.lyricsPrefs}
              lyricsOffsetMs={state.lyricsOffsetMs}
              fullScreen={fullLyricsOpen}
              onSeekToMs={(ms) => controller.seekTo(ms)}
              onAdjustLyricsOffset={(delta) => controller.adjustLyricsOffset(delta)}
            />
          </Animated.View>
        ) : (
          <GestureDetector gesture={pullDownGesture}>
            <Animated.View
              key="artwork-hero"
              entering={FadeIn.duration(180)}
              exiting={FadeOut.duration(140)}
              className="items-center justify-center py-2"
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Show synced lyrics"
                onPress={() => {
                  tickLight();
                  setInlineLyricsOpen(true);
                }}
                style={{
                  width: artworkSize,
                  height: artworkSize,
                  shadowColor: "#000000",
                  shadowOffset: { width: 0, height: 14 },
                  shadowOpacity: 0.38,
                  shadowRadius: 24,
                  elevation: 12,
                }}
                className="overflow-hidden rounded-2xl bg-[#141418] active:opacity-95"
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

      {/* Bottom Unified Control Stack */}
      {!fullLyricsOpen ? (
        <View className="z-10 shrink-0 px-5 pt-2">
          {/* Title + Tappable Artist/Album + Quality Pill + Favorite + More */}
          <View className="flex-row items-start justify-between" style={{ gap: 8 }}>
            <View className="min-w-0 flex-1">
              <Text
                numberOfLines={inlineLyricsOpen ? 1 : 2}
                className={
                  inlineLyricsOpen
                    ? "font-grace-bold text-base tracking-tight text-white"
                    : "font-grace-bold text-title tracking-tight text-white"
                }
              >
                {track?.title ?? "Nothing playing"}
              </Text>

              <View className="mt-1 flex-row flex-wrap items-center" style={{ gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  disabled={track === null}
                  onPress={navigateToArtist}
                  hitSlop={6}
                  className="active:opacity-75"
                >
                  <Text numberOfLines={1} className="font-grace-medium text-sm text-white/85">
                    {track?.artist ?? "Choose a song"}
                  </Text>
                </Pressable>

                {qualityBadge !== null ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Audio quality: ${qualityBadge}`}
                    onPress={() => {
                      tickLight();
                      openDsp();
                    }}
                    className="rounded-full bg-white/14 px-2.5 py-0.5 active:bg-white/25"
                  >
                    <Text className="font-grace-medium text-3xs text-white/85">{qualityBadge}</Text>
                  </Pressable>
                ) : null}
              </View>

              {track !== null && !inlineLyricsOpen ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={navigateToAlbum}
                  hitSlop={6}
                  className="mt-0.5 self-start active:opacity-75"
                >
                  <Text numberOfLines={1} className="text-xs text-white/55">
                    {track.album}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            <View className="flex-row items-center">
              <RowPressable
                accessibilityRole="button"
                accessibilityLabel={isFavorite ? "Remove from favorites" : "Add to favorites"}
                haptic="light"
                onPress={() => {
                  if (track !== null) controller.toggleFavorite(track.id);
                }}
                className="h-12 w-12 items-center justify-center rounded-full"
              >
                <Heart
                  size={21}
                  color={isFavorite ? palette.accentHex : "rgba(255,255,255,0.8)"}
                  fill={isFavorite ? palette.accentHex : "none"}
                  strokeWidth={1.9}
                />
              </RowPressable>
              <RowPressable
                accessibilityRole="button"
                accessibilityLabel="More actions"
                haptic="light"
                onPress={() => {
                  if (track !== null) openTrackActions(track);
                }}
                className="h-12 w-12 items-center justify-center rounded-full"
              >
                <MoreVertical size={21} color="rgba(255,255,255,0.8)" strokeWidth={1.9} />
              </RowPressable>
            </View>
          </View>

          {/* Waveform Scrubber + Flanking Tabular Timestamps */}
          <View className={inlineLyricsOpen ? "mt-2" : "mt-3"}>
            <WaveformScrubber
              seed={track?.id ?? "grace-idle"}
              value={state.playback.positionMs}
              max={Math.max(1, state.playback.durationMs || track?.durationMs || 1)}
              accentColor={palette.accentHex}
              disabled={track === null}
              compact={inlineLyricsOpen}
              onChange={(ms) => controller.seekTo(ms)}
            />
            <View className="mt-0.5 flex-row items-center justify-between px-1">
              <Text style={TABULAR_NUMS_STYLE} className="font-grace-medium text-3xs text-white/65">
                {formatDuration(state.playback.positionMs)}
              </Text>
              <Text style={TABULAR_NUMS_STYLE} className="font-grace-medium text-3xs text-white/65">
                {formatDuration(state.playback.durationMs || track?.durationMs || 0)}
              </Text>
            </View>
          </View>

          {/* Transport Row */}
          <View
            className={
              inlineLyricsOpen
                ? "mt-2 flex-row items-center justify-between"
                : "mt-4 flex-row items-center justify-between"
            }
          >
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={state.shuffle ? "Disable shuffle" : "Enable shuffle"}
              haptic="light"
              onPress={() => controller.toggleShuffle()}
              className="h-12 w-12 items-center justify-center rounded-full"
            >
              <Shuffle
                size={20}
                color={state.shuffle ? palette.accentHex : "rgba(255,255,255,0.7)"}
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
              style={{
                width: inlineLyricsOpen ? 56 : 68,
                height: inlineLyricsOpen ? 56 : 68,
                borderRadius: 999,
                backgroundColor: palette.accentHex,
              }}
              className="items-center justify-center active:opacity-90"
            >
              {isPlaying ? (
                <Pause size={inlineLyricsOpen ? 24 : 28} color="#09090b" fill="#09090b" />
              ) : (
                <Play
                  size={inlineLyricsOpen ? 24 : 28}
                  color="#09090b"
                  fill="#09090b"
                  style={{ marginLeft: 2 }}
                />
              )}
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
                <Repeat1 size={20} color={palette.accentHex} strokeWidth={1.9} />
              ) : (
                <Repeat
                  size={20}
                  color={state.repeatMode !== "off" ? palette.accentHex : "rgba(255,255,255,0.7)"}
                  strokeWidth={1.9}
                />
              )}
            </RowPressable>
          </View>

          {/* Clean 4-Action Bottom Utility Bar */}
          <View
            className={
              inlineLyricsOpen
                ? "mt-3 flex-row items-center justify-around pt-1"
                : "mt-4 flex-row items-center justify-around pt-2"
            }
          >
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel="Sleep timer"
              haptic="light"
              onPress={openSleepTimer}
              className="min-h-[48px] flex-1 items-center justify-center rounded-2xl"
            >
              <View className="items-center" style={{ gap: 3 }}>
                <Moon
                  size={18}
                  color={
                    state.sleepTimerMode !== "off" ? palette.accentHex : "rgba(255,255,255,0.7)"
                  }
                  strokeWidth={1.85}
                />
                <Text
                  style={{
                    color:
                      state.sleepTimerMode !== "off" ? palette.accentHex : "rgba(255,255,255,0.7)",
                  }}
                  className="font-grace-medium text-3xs"
                >
                  Sleep
                </Text>
              </View>
            </RowPressable>

            <RowPressable
              accessibilityRole="button"
              accessibilityLabel="Up next queue"
              haptic="light"
              onPress={openQueue}
              className="min-h-[48px] flex-1 items-center justify-center rounded-2xl"
            >
              <View className="items-center" style={{ gap: 3 }}>
                <ListMusic size={18} color="rgba(255,255,255,0.8)" strokeWidth={1.85} />
                <Text className="font-grace-medium text-3xs text-white/80">Queue</Text>
              </View>
            </RowPressable>

            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={inlineLyricsOpen ? "Show album artwork" : "Show synced lyrics"}
              haptic="light"
              onPress={() => setInlineLyricsOpen((prev) => !prev)}
              className="min-h-[48px] flex-1 items-center justify-center rounded-2xl"
            >
              <View className="items-center" style={{ gap: 3 }}>
                <MicVocal
                  size={18}
                  color={inlineLyricsOpen ? palette.accentHex : "rgba(255,255,255,0.7)"}
                  strokeWidth={1.85}
                />
                <Text
                  style={{
                    color: inlineLyricsOpen ? palette.accentHex : "rgba(255,255,255,0.7)",
                  }}
                  className="font-grace-medium text-3xs"
                >
                  Lyrics
                </Text>
              </View>
            </RowPressable>

            <RowPressable
              accessibilityRole="button"
              accessibilityLabel="Audio and DSP settings"
              haptic="light"
              onPress={openDsp}
              className="min-h-[48px] flex-1 items-center justify-center rounded-2xl"
            >
              <View className="items-center" style={{ gap: 3 }}>
                <SlidersHorizontal size={18} color="rgba(255,255,255,0.7)" strokeWidth={1.85} />
                <Text className="font-grace-medium text-3xs text-white/70">DSP</Text>
              </View>
            </RowPressable>
          </View>
        </View>
      ) : (
        <View className="z-10 flex-row items-center justify-between px-5 pt-2">
          <View className="min-w-0 flex-1 pr-3">
            <Text numberOfLines={1} className="font-grace-bold text-sm text-white">
              {track?.title ?? "Nothing playing"}
            </Text>
            <Text numberOfLines={1} className="text-xs text-white/65">
              {track?.artist ?? ""}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={isPlaying ? "Pause" : "Play"}
            onPress={() => {
              impactMedium();
              controller.togglePlay();
            }}
            style={{
              width: 48,
              height: 48,
              borderRadius: 999,
              backgroundColor: palette.accentHex,
            }}
            className="items-center justify-center active:opacity-90"
          >
            {isPlaying ? (
              <Pause size={21} color="#09090b" fill="#09090b" />
            ) : (
              <Play size={21} color="#09090b" fill="#09090b" style={{ marginLeft: 2 }} />
            )}
          </Pressable>
        </View>
      )}
    </Animated.View>
  );
}

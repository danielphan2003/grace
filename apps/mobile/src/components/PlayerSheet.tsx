import {
  coverGradientPalette,
  formatDuration,
  formatSampleRate,
  type GraceThemeTokens,
} from "@grace/client-runtime";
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
import { memo, startTransition, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Easing,
  Extrapolation,
  FadeIn,
  FadeOut,
  interpolate,
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import Svg, { Defs, LinearGradient, RadialGradient, Rect, Stop } from "react-native-svg";

import { impactMedium, tickLight } from "../lib/haptics.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { MobileGraceController } from "../runtime/MobileGraceStore.ts";
import { CoverArt } from "./CoverArt.tsx";
import { IconPressable } from "./IconPressable.tsx";
import { KaraokeLyrics } from "./KaraokeLyrics.tsx";
import { PlaybackScrubber } from "./PlaybackScrubber.tsx";

const SHEET_SPRING = { damping: 28, stiffness: 300, mass: 0.85 };

export interface PlayerSheetProps {
  readonly expandProgress: SharedValue<number>;
  readonly isExpanded: boolean;
  readonly covered: boolean;
  readonly dockHidden: boolean;
  readonly bottomDockOffset: number;
  readonly onExpandedChange: (expanded: boolean) => void;
  readonly onNavigateArtist: (artist: string) => void;
  readonly onNavigateAlbum: (album: string, artist: string) => void;
}

const NowPlayingBackdropSvg = memo(function NowPlayingBackdropSvg({
  backdropTop,
  backdropMid,
  backdropBottom,
  accentHex,
}: {
  readonly backdropTop: string;
  readonly backdropMid: string;
  readonly backdropBottom: string;
  readonly accentHex: string;
}) {
  return (
    <View pointerEvents="none" renderToHardwareTextureAndroid style={StyleSheet.absoluteFill}>
      <Svg
        width="100%"
        height="100%"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        style={StyleSheet.absoluteFill}
      >
        <Defs>
          <LinearGradient id="npBaseWash" x1="0%" y1="0%" x2="0%" y2="100%">
            <Stop offset="0%" stopColor={backdropTop} stopOpacity="1" />
            <Stop offset="48%" stopColor={backdropMid} stopOpacity="1" />
            <Stop offset="84%" stopColor={backdropBottom} stopOpacity="1" />
            <Stop offset="100%" stopColor="#090a0c" stopOpacity="1" />
          </LinearGradient>
          <RadialGradient id="npAccentBloom" cx="35%" cy="18%" r="66%">
            <Stop offset="0%" stopColor={accentHex} stopOpacity="0.18" />
            <Stop offset="100%" stopColor={backdropTop} stopOpacity="0" />
          </RadialGradient>
        </Defs>
        <Rect x="0" y="0" width="100" height="100" fill="url(#npBaseWash)" />
        <Rect x="0" y="0" width="100" height="100" fill="url(#npAccentBloom)" />
      </Svg>
    </View>
  );
});

const MiniPlayerProgressBar = memo(function MiniPlayerProgressBar({
  controller,
  active,
  accentColor,
  durationMs,
}: {
  readonly controller: MobileGraceController;
  readonly active: boolean;
  readonly accentColor: string;
  readonly durationMs: number;
}) {
  const progress = useSharedValue(0);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- drives GPU scaleX progress rail at 0.5Hz from the playback clock with zero React re-renders
  useEffect(() => {
    let lastPosMs = -1;
    const syncProgress = (force: boolean) => {
      const posMs = controller.getClockSnapshot().positionMs;
      if (!force && lastPosMs >= 0 && Math.abs(posMs - lastPosMs) < 500) return;
      lastPosMs = posMs;
      progress.value = durationMs > 0 ? Math.min(1, Math.max(0, posMs / durationMs)) : 0;
    };
    syncProgress(true);
    if (!active) return;
    return controller.subscribeClock(() => syncProgress(false), "mini");
  }, [active, controller, durationMs, progress]);

  const barStyle = useAnimatedStyle(() => ({
    transform: [{ scaleX: progress.value }],
  }));

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        {
          position: "absolute",
          bottom: 0,
          left: 0,
          right: 0,
          height: 2,
          backgroundColor: accentColor,
          transformOrigin: "left",
        },
        barStyle,
      ]}
    />
  );
});

const NowPlayingTimeline = memo(function NowPlayingTimeline({
  controller,
  active,
  trackId,
  durationMs,
  accentHex,
  qualityBadge,
  onOpenDsp,
}: {
  readonly controller: MobileGraceController;
  readonly active: boolean;
  readonly trackId: string;
  readonly durationMs: number;
  readonly accentHex: string;
  readonly qualityBadge: string;
  readonly onOpenDsp: () => void;
}) {
  const safeDuration = Math.max(1, durationMs);
  const initialPosMs = controller.getClockSnapshot().positionMs;
  const [displaySecondMs, setDisplaySecondMs] = useState(
    () => Math.floor(initialPosMs / 1000) * 1000,
  );
  const liveRatio = useSharedValue(Math.min(1, Math.max(0, initialPosMs / safeDuration)));

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- updates playhead SharedValue and elapsed label on 1Hz second boundaries
  useEffect(() => {
    const syncNow = () => {
      const posMs = controller.getClockSnapshot().positionMs;
      liveRatio.value = Math.min(1, Math.max(0, posMs / safeDuration));
      const nextSecondMs = Math.floor(posMs / 1000) * 1000;
      startTransition(() => {
        setDisplaySecondMs((prev) => (prev === nextSecondMs ? prev : nextSecondMs));
      });
    };
    syncNow();
    if (!active) return;
    return controller.subscribeClock(syncNow, "timeline");
  }, [active, controller, liveRatio, safeDuration, trackId]);

  return (
    <View className="mt-3">
      <PlaybackScrubber
        value={displaySecondMs}
        max={safeDuration}
        accentColor={accentHex}
        liveRatio={liveRatio}
        onChange={(ms) => controller.seekTo(ms)}
      />
      <View className="mt-0.5 flex-row items-center justify-between px-1">
        <Text style={TABULAR_NUMS_STYLE} className="font-grace text-2xs text-white/60">
          {formatDuration(displaySecondMs)}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Audio quality: ${qualityBadge}`}
          onPress={() => {
            tickLight();
            onOpenDsp();
          }}
          hitSlop={6}
          className="active:opacity-70"
        >
          <Text style={TABULAR_NUMS_STYLE} className="font-grace-medium text-2xs text-white/50">
            {qualityBadge}
          </Text>
        </Pressable>
        <Text style={TABULAR_NUMS_STYLE} className="font-grace text-2xs text-white/60">
          {formatDuration(durationMs)}
        </Text>
      </View>
    </View>
  );
});

const NowPlayingLyricsSlot = memo(function NowPlayingLyricsSlot({
  controller,
  accentHex,
  onOpenOffsetDialog,
}: {
  readonly controller: MobileGraceController;
  readonly accentHex: string;
  readonly onOpenOffsetDialog: () => void;
}) {
  const { state } = useGraceApp();
  const [activeLyric, setActiveLyric] = useState(() => controller.getClockSnapshot().activeLyric);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- subscribe to native clock cue changes while the lyrics surface is visible
  useEffect(() => {
    const syncLyric = () => {
      const next = controller.getClockSnapshot().activeLyric;
      startTransition(() =>
        setActiveLyric((prev) =>
          prev.lineIndex === next.lineIndex && prev.wordIndex === next.wordIndex ? prev : next,
        ),
      );
    };
    const unsubscribe = controller.subscribeClock(syncLyric, "lyrics");
    syncLyric();
    return unsubscribe;
  }, [controller]);

  return (
    <KaraokeLyrics
      lyrics={state.lyrics}
      activeLyric={activeLyric}
      accentColor={accentHex}
      prefs={state.lyricsPrefs}
      lyricsOffsetMs={state.lyricsOffsetMs}
      isLoading={state.currentTrack?.hasLyrics === true && state.lyrics === null}
      onSeekToMs={(ms) => controller.seekTo(ms)}
      onOpenOffsetDialog={onOpenOffsetDialog}
    />
  );
});

export function PlayerSheet({
  expandProgress,
  isExpanded,
  covered,
  dockHidden,
  bottomDockOffset,
  onExpandedChange,
  onNavigateArtist,
  onNavigateAlbum,
}: PlayerSheetProps) {
  const {
    controller,
    state,
    tokens,
    insets,
    openTrackActions,
    openQueue,
    openDsp,
    openSleepTimer,
    openSpeedSheet,
    openLyricsOffset,
  } = useGraceApp();

  const { width: screenWidth, height: screenHeight } = useWindowDimensions();

  const [lyricsVisible, setLyricsVisible] = useState(false);
  const [heroBounds, setHeroBounds] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: 0, height: 0 });

  const miniCardHeight = 62;
  const miniHeight = miniCardHeight + bottomDockOffset;
  const collapsedY = Math.max(1, screenHeight - miniHeight);

  const dockOffset = useSharedValue(dockHidden ? miniHeight + 24 : 0);
  const miniTranslateX = useSharedValue(0);
  const miniAxis = useSharedValue(0);
  const miniStartAbsX = useSharedValue(0);
  const miniStartAbsY = useSharedValue(0);
  const miniStartProgress = useSharedValue(0);
  const collapseStartAbsY = useSharedValue(0);

  const track = state.currentTrack;
  const isPlaying = state.playback.state === "playing";
  const isActiveTransport = isPlaying || state.playback.state === "buffering";
  const playRadius = useSharedValue(isActiveTransport ? 20 : 32);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- slides docked MiniPlayer below screen edge on Settings/Search without unmounting CoverArt
  useEffect(() => {
    const target = dockHidden && !isExpanded ? miniHeight + 24 : 0;
    dockOffset.value = withTiming(target, {
      duration: 180,
      easing: Easing.out(Easing.cubic),
    });
  }, [dockHidden, dockOffset, isExpanded, miniHeight]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- springs Play/Pause shape without flickering during brief seek buffering
  useEffect(() => {
    playRadius.value = withSpring(isActiveTransport ? 20 : 32, {
      damping: 18,
      stiffness: 260,
    });
  }, [isActiveTransport, playRadius]);

  const expandAnimated = () => {
    expandProgress.value = withSpring(1, SHEET_SPRING);
    onExpandedChange(true);
  };

  const collapseAnimated = () => {
    expandProgress.value = withSpring(0, SHEET_SPRING);
    onExpandedChange(false);
  };

  const triggerNext = () => {
    tickLight();
    controller.playNext();
  };

  const triggerPrevious = () => {
    tickLight();
    controller.playPrevious();
  };

  const activeQueue = state.queue.length > 0 ? state.queue : state.tracks;
  const canNext =
    track !== null && (state.repeatMode !== "off" || state.currentIndex < activeQueue.length - 1);

  const miniPanGesture = Gesture.Pan()
    .enabled(!isExpanded && !dockHidden)
    .minDistance(8)
    .onBegin((event) => {
      miniAxis.value = 0;
      miniStartAbsX.value = event.absoluteX;
      miniStartAbsY.value = event.absoluteY;
      miniStartProgress.value = expandProgress.value;
    })
    .onUpdate((event) => {
      const dx = event.absoluteX - miniStartAbsX.value;
      const dy = event.absoluteY - miniStartAbsY.value;
      if (miniAxis.value === 0) {
        if (Math.abs(dy) >= Math.abs(dx) && dy < 0) {
          miniAxis.value = 2;
        } else if (Math.abs(dx) > Math.abs(dy)) {
          miniAxis.value = 1;
        }
      }
      if (miniAxis.value === 2) {
        const nextP = Math.max(0, Math.min(1, miniStartProgress.value - dy / collapsedY));
        expandProgress.value = nextP;
      } else if (miniAxis.value === 1) {
        miniTranslateX.value = Math.max(-72, Math.min(72, dx * 0.6));
      }
    })
    .onEnd((event) => {
      const dx = event.absoluteX - miniStartAbsX.value;
      if (miniAxis.value === 2) {
        const shouldExpand = expandProgress.value > 0.14 || event.velocityY < -450;
        expandProgress.value = withSpring(shouldExpand ? 1 : 0, SHEET_SPRING);
        if (shouldExpand) {
          runOnJS(onExpandedChange)(true);
        }
      } else if (miniAxis.value === 1) {
        const vx = event.velocityX;
        miniTranslateX.value = withSpring(0, { damping: 22, stiffness: 280 });
        if ((dx < -36 || vx < -420) && canNext) {
          runOnJS(triggerNext)();
        } else if (dx > 36 || vx > 420) {
          runOnJS(triggerPrevious)();
        }
      }
      miniAxis.value = 0;
    })
    .onFinalize((_event, success) => {
      if (!success) {
        if (miniAxis.value === 2) {
          expandProgress.value = withSpring(isExpanded ? 1 : 0, SHEET_SPRING);
        }
        miniTranslateX.value = withSpring(0, { damping: 22, stiffness: 280 });
        miniAxis.value = 0;
      }
    });

  const makeCollapsePan = () =>
    Gesture.Pan()
      .enabled(isExpanded)
      .activeOffsetY(8)
      .failOffsetY(-16)
      .failOffsetX([-26, 26])
      .onBegin((event) => {
        collapseStartAbsY.value = event.absoluteY;
      })
      .onUpdate((event) => {
        const dy = Math.max(0, event.absoluteY - collapseStartAbsY.value);
        expandProgress.value = Math.max(0, Math.min(1, 1 - dy / collapsedY));
      })
      .onEnd((event) => {
        const dy = Math.max(0, event.absoluteY - collapseStartAbsY.value);
        const shouldCollapse = dy > screenHeight * 0.22 || event.velocityY > 750;
        expandProgress.value = withSpring(shouldCollapse ? 0 : 1, SHEET_SPRING);
        if (shouldCollapse) {
          runOnJS(onExpandedChange)(false);
        }
      })
      .onFinalize((_event, success) => {
        if (!success && isExpanded) {
          expandProgress.value = withSpring(1, SHEET_SPRING);
        }
      });

  const headerCollapsePan = makeCollapsePan();
  const artworkCollapsePan = makeCollapsePan();
  const emptyLyricsCollapsePan = makeCollapsePan();

  const scrimAnimatedStyle = useAnimatedStyle(() => ({
    opacity: interpolate(expandProgress.value, [0, 1], [0, 0.54], Extrapolation.CLAMP),
  }));

  const sheetAnimatedStyle = useAnimatedStyle(() => {
    const p = expandProgress.value;
    const translateY =
      interpolate(p, [0, 1], [collapsedY, 0], Extrapolation.CLAMP) + dockOffset.value;
    const radius = interpolate(p, [0, 0.06, 0.9, 1], [0, 28, 28, 0], Extrapolation.CLAMP);
    return {
      transform: [{ translateY }],
      borderTopLeftRadius: radius,
      borderTopRightRadius: radius,
    };
  }, [collapsedY]);

  const sheetBackdropAnimatedStyle = useAnimatedStyle(() => ({
    opacity: interpolate(expandProgress.value, [0, 0.14], [0, 1], Extrapolation.CLAMP),
  }));

  const miniChromeAnimatedStyle = useAnimatedStyle(() => ({
    opacity: interpolate(expandProgress.value, [0, 0.22], [1, 0], Extrapolation.CLAMP),
  }));

  const miniTrackSlideStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: miniTranslateX.value }],
  }));

  const fullChromeAnimatedStyle = useAnimatedStyle(() => ({
    opacity: interpolate(expandProgress.value, [0.14, 0.52], [0, 1], Extrapolation.CLAMP),
  }));

  const playButtonRadiusStyle = useAnimatedStyle(() => ({
    borderRadius: playRadius.value,
  }));

  if (track === null) {
    return null;
  }

  const isFavorite = state.favoriteIds.has(track.id);
  const sampleRateLabel = formatSampleRate(track.sampleRateHz);
  const qualityBadge =
    track.codec === "flac"
      ? sampleRateLabel !== null
        ? `FLAC ${sampleRateLabel}`
        : "Lossless"
      : track.codec.toUpperCase();

  const fallbackPalette = coverGradientPalette(track.album || track.title || "Grace");
  const songPalette = state.songPalette;
  const backdropTop = songPalette?.backdropTopHex ?? fallbackPalette.backdropHex;
  const backdropMid = songPalette?.backdropMidHex ?? "#121417";
  const backdropBottom = songPalette?.backdropBottomHex ?? "#090a0c";
  const accentHex = songPalette?.accentHex ?? "#7ec8be";

  const durationMs = state.playback.durationMs || track.durationMs || 0;
  const maxArtworkWidth = Math.max(1, screenWidth - 32);
  const artworkSize =
    heroBounds.width > 0 && heroBounds.height > 0
      ? Math.max(1, Math.min(heroBounds.width - 32, heroBounds.height - 8, maxArtworkWidth))
      : maxArtworkWidth;

  const hasCustomSpeed = Math.abs(state.playbackRate - 1) >= 0.01;
  const deckTokens: GraceThemeTokens = tokens;

  return (
    <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, { zIndex: 40 }]}>
      {/* Live underlying screen dim scrim (never a solid black void) */}
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: "#000000" }, scrimAnimatedStyle]}
      />

      {/* Unified Persistent Expandable Sheet */}
      <Animated.View
        pointerEvents={isExpanded ? "auto" : "box-none"}
        style={[
          {
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            height: screenHeight,
            backgroundColor: "transparent",
            overflow: "hidden",
          },
          sheetAnimatedStyle,
        ]}
      >
        {/* Full-bleed dark tonal veil (fades in smoothly as sheet lifts from floating MiniPlayer) */}
        <Animated.View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: "#090a0c" },
            sheetBackdropAnimatedStyle,
          ]}
        >
          <NowPlayingBackdropSvg
            backdropTop={backdropTop}
            backdropMid={backdropMid}
            backdropBottom={backdropBottom}
            accentHex={accentHex}
          />
        </Animated.View>

        <Animated.View
          pointerEvents={isExpanded ? "auto" : "none"}
          accessibilityElementsHidden={!isExpanded}
          importantForAccessibility={isExpanded ? "yes" : "no-hide-descendants"}
          style={[
            {
              flex: 1,
              paddingTop: insets.top + 2,
              paddingBottom: Math.max(insets.bottom, 10),
            },
            fullChromeAnimatedStyle,
          ]}
        >
          <GestureDetector gesture={headerCollapsePan}>
            <View className="z-10 shrink-0">
              <View className="items-center pt-1.5 pb-0.5">
                <View className="h-1 w-9 rounded-full bg-white/25" />
              </View>
              <View className="h-11 flex-row items-center justify-between px-3">
                <IconPressable
                  accessibilityRole="button"
                  accessibilityLabel="Close now playing"
                  haptic="light"
                  onPress={collapseAnimated}
                  className="h-11 w-11 items-center justify-center"
                >
                  <ChevronDown size={22} color="rgba(255,255,255,0.85)" strokeWidth={2} />
                </IconPressable>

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
            className="relative z-10 flex-1 justify-center px-4"
          >
            <GestureDetector gesture={artworkCollapsePan}>
              <View
                pointerEvents={lyricsVisible ? "none" : "auto"}
                accessibilityElementsHidden={lyricsVisible}
                importantForAccessibility={lyricsVisible ? "no-hide-descendants" : "auto"}
                style={{ opacity: lyricsVisible ? 0 : 1 }}
                className="flex-1 items-center justify-center"
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Show synced lyrics"
                  android_ripple={undefined}
                  onPress={() => {
                    tickLight();
                    setLyricsVisible(true);
                  }}
                  style={{
                    width: artworkSize,
                    height: artworkSize,
                  }}
                  className="overflow-hidden rounded-[20px] active:opacity-95"
                >
                  <CoverArt
                    serverUrl={state.serverUrl}
                    authToken={state.authToken}
                    coverHash={track.coverHash}
                    seedText={track.album || track.title || "Grace"}
                    size={artworkSize}
                    monogramClassName="text-6xl"
                  />
                </Pressable>
              </View>
            </GestureDetector>

            {lyricsVisible && isExpanded && !covered ? (
              state.lyrics !== null && state.lyrics.lines.length > 0 ? (
                <Animated.View
                  key="lyrics-hero"
                  entering={FadeIn.duration(100)}
                  exiting={FadeOut.duration(90)}
                  style={StyleSheet.absoluteFill}
                  className="px-5"
                >
                  <NowPlayingLyricsSlot
                    controller={controller}
                    accentHex={accentHex}
                    onOpenOffsetDialog={openLyricsOffset}
                  />
                </Animated.View>
              ) : (
                <GestureDetector gesture={emptyLyricsCollapsePan}>
                  <Animated.View
                    key="lyrics-empty-hero"
                    entering={FadeIn.duration(100)}
                    exiting={FadeOut.duration(90)}
                    style={StyleSheet.absoluteFill}
                    className="px-5"
                  >
                    <NowPlayingLyricsSlot
                      controller={controller}
                      accentHex={accentHex}
                      onOpenOffsetDialog={openLyricsOffset}
                    />
                  </Animated.View>
                </GestureDetector>
              )
            ) : null}
          </View>

          {/* Bottom Control Stack */}
          <View className="z-10 shrink-0 px-5 pt-3">
            <View className="flex-row items-center justify-between" style={{ gap: 8 }}>
              <View className="min-w-0 flex-1">
                <Text
                  numberOfLines={1}
                  className="font-grace-bold text-title tracking-tight text-white"
                >
                  {track.title}
                </Text>

                <View className="mt-1 flex-row items-center" style={{ gap: 6 }}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      tickLight();
                      collapseAnimated();
                      onNavigateArtist(track.artist);
                    }}
                    hitSlop={6}
                    className="shrink active:opacity-70"
                  >
                    <Text numberOfLines={1} className="font-grace-medium text-sm text-white/80">
                      {track.artist}
                    </Text>
                  </Pressable>
                </View>

                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    tickLight();
                    collapseAnimated();
                    onNavigateAlbum(track.album, track.artist);
                  }}
                  hitSlop={6}
                  className="mt-0.5 self-start active:opacity-70"
                >
                  <Text numberOfLines={1} className="font-grace text-xs text-white/55">
                    {track.album}
                  </Text>
                </Pressable>
              </View>

              <View className="flex-row items-center">
                <IconPressable
                  accessibilityRole="button"
                  accessibilityLabel={isFavorite ? "Remove from favorites" : "Add to favorites"}
                  haptic="light"
                  onPress={() => controller.toggleFavorite(track.id)}
                  className="h-11 w-11 items-center justify-center"
                >
                  <Heart
                    size={21}
                    color={isFavorite ? accentHex : "rgba(255,255,255,0.82)"}
                    fill={isFavorite ? accentHex : "none"}
                    strokeWidth={1.9}
                  />
                </IconPressable>
                <IconPressable
                  accessibilityRole="button"
                  accessibilityLabel="More actions"
                  haptic="light"
                  onPress={() => openTrackActions(track, { fromNowPlaying: true })}
                  className="h-11 w-11 items-center justify-center"
                >
                  <MoreVertical size={20} color="rgba(255,255,255,0.82)" strokeWidth={1.9} />
                </IconPressable>
              </View>
            </View>

            <NowPlayingTimeline
              controller={controller}
              active={isExpanded && !covered}
              trackId={track.id}
              durationMs={durationMs}
              accentHex={accentHex}
              qualityBadge={qualityBadge}
              onOpenDsp={openDsp}
            />

            {/* Transport Row */}
            <View className="mt-4 flex-row items-center justify-between px-2">
              <IconPressable
                accessibilityRole="button"
                accessibilityLabel={state.shuffle ? "Disable shuffle" : "Enable shuffle"}
                haptic="selection"
                onPress={() => controller.toggleShuffle()}
                className="h-12 w-12 items-center justify-center"
              >
                <Shuffle
                  size={20}
                  color={state.shuffle ? accentHex : "rgba(255,255,255,0.65)"}
                  strokeWidth={2}
                />
              </IconPressable>

              <IconPressable
                accessibilityRole="button"
                accessibilityLabel="Previous track"
                haptic="light"
                onPress={() => controller.playPrevious()}
                className="h-14 w-14 items-center justify-center"
              >
                <SkipBack size={26} color="#ffffff" strokeWidth={1.9} />
              </IconPressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={isPlaying ? "Pause" : "Play"}
                onPress={() => {
                  impactMedium();
                  controller.togglePlay();
                }}
                className="active:opacity-85"
              >
                <Animated.View
                  style={[
                    {
                      width: 64,
                      height: 64,
                      backgroundColor: "#f5f4f0",
                      alignItems: "center",
                      justifyContent: "center",
                    },
                    playButtonRadiusStyle,
                  ]}
                >
                  {isPlaying ? (
                    <Pause size={26} color="#111214" fill="#111214" />
                  ) : (
                    <Play size={26} color="#111214" fill="#111214" />
                  )}
                </Animated.View>
              </Pressable>

              <IconPressable
                accessibilityRole="button"
                accessibilityLabel="Next track"
                disabled={!canNext}
                haptic="light"
                onPress={() => controller.playNext()}
                style={{ opacity: canNext ? 1 : 0.35 }}
                className="h-14 w-14 items-center justify-center"
              >
                <SkipForward size={26} color="#ffffff" strokeWidth={1.9} />
              </IconPressable>

              <IconPressable
                accessibilityRole="button"
                accessibilityLabel={`Repeat: ${state.repeatMode}`}
                haptic="selection"
                onPress={() => controller.cycleRepeatMode()}
                className="h-12 w-12 items-center justify-center"
              >
                {state.repeatMode === "one" ? (
                  <Repeat1 size={20} color={accentHex} strokeWidth={2.1} />
                ) : (
                  <Repeat
                    size={20}
                    color={state.repeatMode === "all" ? accentHex : "rgba(255,255,255,0.65)"}
                    strokeWidth={2}
                  />
                )}
              </IconPressable>
            </View>

            <View className="mt-3 flex-row items-center justify-between">
              {[
                {
                  label: "Sleep",
                  Icon: Moon,
                  active: state.sleepTimerMode !== "off",
                  press: openSleepTimer,
                },
                { label: "Speed", Icon: Gauge, active: hasCustomSpeed, press: openSpeedSheet },
                { label: "Queue", Icon: ListMusic, active: false, press: openQueue },
                {
                  label: "Lyrics",
                  Icon: MicVocal,
                  active: lyricsVisible,
                  press: () => setLyricsVisible((prev) => !prev),
                },
                {
                  label: "Audio",
                  Icon: SlidersHorizontal,
                  active: state.replayGainMode !== "off",
                  press: openDsp,
                },
              ].map(({ label, Icon, active, press }) => {
                const color = active ? accentHex : "rgba(245,244,240,0.72)";
                return (
                  <IconPressable
                    key={label}
                    accessibilityRole="button"
                    accessibilityLabel={
                      label === "Lyrics" && lyricsVisible ? "Show artwork" : label
                    }
                    haptic="light"
                    onPress={press}
                    className="h-12 flex-1 items-center justify-center gap-1"
                  >
                    <Icon size={19} color={color} strokeWidth={1.8} />
                    <Text style={{ color }} className="font-grace-medium text-2xs">
                      {label}
                    </Text>
                  </IconPressable>
                );
              })}
            </View>
          </View>
        </Animated.View>

        {/* FLOATING STUDIO MINI-PLAYER (sits cleanly above bottom tab bar, expands into full Now Playing) */}
        <GestureDetector gesture={miniPanGesture}>
          <Animated.View
            pointerEvents={isExpanded || dockHidden ? "none" : "auto"}
            accessibilityElementsHidden={isExpanded || dockHidden}
            importantForAccessibility={isExpanded || dockHidden ? "no-hide-descendants" : "yes"}
            style={[
              {
                position: "absolute",
                top: 0,
                left: 10,
                right: 10,
                height: miniCardHeight,
                borderRadius: 16,
                backgroundColor: deckTokens.elevated,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: deckTokens.borderStrong,
                overflow: "hidden",
              },
              miniChromeAnimatedStyle,
            ]}
          >
            <MiniPlayerProgressBar
              controller={controller}
              active={!isExpanded && !dockHidden}
              accentColor={deckTokens.accent}
              durationMs={durationMs}
            />

            <Animated.View
              style={[{ gap: 4 }, miniTrackSlideStyle]}
              className="h-full flex-row items-center pl-2.5 pr-1.5"
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open now playing for ${track.title}`}
                onPress={() => {
                  tickLight();
                  expandAnimated();
                }}
                className="h-full flex-1 flex-row items-center pr-2 active:opacity-80"
              >
                <View className="flex-1 flex-row items-center" style={{ gap: 11 }}>
                  <View
                    style={{
                      width: 42,
                      height: 42,
                      borderRadius: 10,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: deckTokens.border,
                    }}
                    className="shrink-0 overflow-hidden bg-grouped-card"
                  >
                    <CoverArt
                      serverUrl={state.serverUrl}
                      authToken={state.authToken}
                      coverHash={track.coverHash}
                      seedText={track.album || track.title}
                      size={42}
                      monogramClassName="text-base"
                    />
                  </View>

                  <View className="min-w-0 flex-1">
                    <Text
                      numberOfLines={1}
                      style={{ color: deckTokens.ink }}
                      className="font-grace-medium text-sm tracking-tight"
                    >
                      {track.title}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={{ color: deckTokens.inkSecondary }}
                      className="mt-0.5 font-grace text-xs"
                    >
                      {track.artist}
                    </Text>
                  </View>
                </View>
              </Pressable>

              <View className="flex-row items-center">
                <IconPressable
                  accessibilityRole="button"
                  accessibilityLabel={isPlaying ? "Pause" : "Play"}
                  haptic="light"
                  onPress={() => controller.togglePlay()}
                  className="h-11 w-11 items-center justify-center"
                >
                  {isPlaying ? (
                    <Pause size={19} color={deckTokens.ink} fill={deckTokens.ink} />
                  ) : (
                    <Play size={19} color={deckTokens.ink} fill={deckTokens.ink} />
                  )}
                </IconPressable>

                <IconPressable
                  accessibilityRole="button"
                  accessibilityLabel="Next track"
                  disabled={!canNext}
                  haptic="light"
                  onPress={() => controller.playNext()}
                  style={{ opacity: canNext ? 1 : 0.35 }}
                  className="h-11 w-11 items-center justify-center"
                >
                  <SkipForward size={18} color={deckTokens.inkSecondary} strokeWidth={1.9} />
                </IconPressable>
              </View>
            </Animated.View>
          </Animated.View>
        </GestureDetector>
      </Animated.View>
    </View>
  );
}

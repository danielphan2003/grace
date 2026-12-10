import type { GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { Pause, Play, SkipForward } from "lucide-react-native";
import { useSyncExternalStore } from "react";
import { StyleSheet, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Easing,
  FadeInDown,
  FadeOutDown,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

import { tickLight } from "../lib/haptics.ts";
import type { MobileGraceController } from "../runtime/MobileGraceStore.ts";
import { CoverArt } from "./CoverArt.tsx";
import { RowPressable } from "./RowPressable.tsx";

export interface MiniPlayerProps {
  readonly controller: MobileGraceController;
  readonly track: Track | null;
  readonly serverUrl: string;
  readonly authToken: string;
  readonly tokens: GraceThemeTokens;
  readonly isPlaying: boolean;
  readonly durationMs: number;
  readonly bottomInset: number;
  readonly canNext: boolean;
  readonly onOpenNowPlaying: () => void;
  readonly onTogglePlay: () => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
}

export function MiniPlayer({
  controller,
  track,
  serverUrl,
  authToken,
  tokens,
  isPlaying,
  durationMs,
  bottomInset,
  canNext,
  onOpenNowPlaying,
  onTogglePlay,
  onNext,
  onPrevious,
}: MiniPlayerProps) {
  const clock = useSyncExternalStore(controller.subscribeClock, controller.getClockSnapshot);
  const translateX = useSharedValue(0);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  if (track === null) {
    return null;
  }

  const progressPct =
    durationMs > 0 ? Math.min(100, Math.max(0, (clock.positionMs / durationMs) * 100)) : 0;

  const triggerSwipeNext = () => {
    tickLight();
    onNext();
  };

  const triggerSwipePrevious = () => {
    tickLight();
    onPrevious();
  };

  const triggerSwipeUp = () => {
    tickLight();
    onOpenNowPlaying();
  };

  const panGesture = Gesture.Pan()
    .activeOffsetX([-14, 14])
    .activeOffsetY([-18, 18])
    .onUpdate((event) => {
      if (Math.abs(event.translationX) > Math.abs(event.translationY)) {
        translateX.value = Math.max(-72, Math.min(72, event.translationX * 0.55));
      }
    })
    .onEnd((event) => {
      const dx = event.translationX;
      const dy = event.translationY;
      translateX.value = withSpring(0, { damping: 20, stiffness: 260 });

      if (dy < -36 && Math.abs(dy) > Math.abs(dx)) {
        runOnJS(triggerSwipeUp)();
        return;
      }
      if (dx < -54 && canNext) {
        runOnJS(triggerSwipeNext)();
      } else if (dx > 54) {
        runOnJS(triggerSwipePrevious)();
      }
    });

  return (
    <GestureDetector gesture={panGesture}>
      <Animated.View
        entering={FadeInDown.duration(200).easing(Easing.out(Easing.cubic))}
        exiting={FadeOutDown.duration(150)}
        style={{
          paddingBottom: Math.max(bottomInset, 8),
          borderTopWidth: StyleSheet.hairlineWidth,
          borderTopColor: tokens.border,
        }}
        className="relative shrink-0 overflow-hidden bg-deck"
      >
        {progressPct > 0 ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: 0,
              width: `${progressPct}%`,
            }}
          >
            <Svg width="100%" height="100%" preserveAspectRatio="none">
              <Defs>
                <LinearGradient id="miniWash" x1="0%" y1="0%" x2="100%" y2="0%">
                  <Stop offset="0%" stopColor={tokens.accent} stopOpacity="0.09" />
                  <Stop offset="100%" stopColor={tokens.accent} stopOpacity="0.04" />
                </LinearGradient>
              </Defs>
              <Rect x="0" y="0" width="100%" height="100%" fill="url(#miniWash)" />
            </Svg>
          </View>
        ) : null}

        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            height: 2,
            width: `${progressPct}%`,
            backgroundColor: tokens.accent,
          }}
        />

        <Animated.View
          style={[{ gap: 4 }, animatedStyle]}
          className="h-[68px] flex-row items-center px-4"
        >
          <RowPressable
            accessibilityRole="button"
            accessibilityLabel={`Open now playing for ${track.title}`}
            haptic="light"
            onPress={onOpenNowPlaying}
            className="min-h-[52px] flex-1 flex-row items-center rounded-xl py-1 pr-2"
          >
            <View className="flex-1 flex-row items-center" style={{ gap: 12 }}>
              <View className="h-11 w-11 shrink-0 overflow-hidden rounded-xl bg-grouped-card">
                <CoverArt
                  serverUrl={serverUrl}
                  authToken={authToken}
                  coverHash={track.coverHash}
                  seedText={track.album || track.title}
                  size={44}
                  monogramClassName="text-base"
                />
              </View>

              <View className="min-w-0 flex-1">
                <Text
                  numberOfLines={1}
                  className="font-grace-medium text-sm tracking-tight text-ink"
                >
                  {track.title}
                </Text>
                <Text numberOfLines={1} className="mt-0.5 font-grace text-xs text-ink-secondary">
                  {track.artist}
                </Text>
              </View>
            </View>
          </RowPressable>

          <View className="flex-row items-center">
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={isPlaying ? "Pause" : "Play"}
              haptic="light"
              onPress={onTogglePlay}
              className="h-12 w-12 items-center justify-center rounded-full"
            >
              {isPlaying ? (
                <Pause size={21} color={tokens.ink} fill={tokens.ink} />
              ) : (
                <Play size={21} color={tokens.ink} fill={tokens.ink} />
              )}
            </RowPressable>

            <RowPressable
              accessibilityRole="button"
              accessibilityLabel="Next track"
              disabled={!canNext}
              haptic="light"
              onPress={onNext}
              style={{ opacity: canNext ? 1 : 0.35 }}
              className="h-12 w-12 items-center justify-center rounded-full"
            >
              <SkipForward size={20} color={tokens.inkSecondary} strokeWidth={1.9} />
            </RowPressable>
          </View>
        </Animated.View>
      </Animated.View>
    </GestureDetector>
  );
}

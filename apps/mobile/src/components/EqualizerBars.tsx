import { useEffect } from "react";
import { View } from "react-native";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";

export interface EqualizerBarsProps {
  readonly isPlaying: boolean;
  readonly color: string;
  readonly height?: number;
  readonly barWidth?: number;
  readonly gap?: number;
}

function AnimatedBar({
  isPlaying,
  color,
  height,
  width,
  delayMs,
  durationMs,
  minScale,
}: {
  readonly isPlaying: boolean;
  readonly color: string;
  readonly height: number;
  readonly width: number;
  readonly delayMs: number;
  readonly durationMs: number;
  readonly minScale: number;
}) {
  const scale = useSharedValue(isPlaying ? 0.85 : 0.28);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- drives Reanimated scaleY worklet animation when playback state changes
  useEffect(() => {
    if (!isPlaying) {
      cancelAnimation(scale);
      scale.value = withTiming(0.28, { duration: 160 });
      return;
    }

    scale.value = withDelay(
      delayMs,
      withRepeat(
        withSequence(
          withTiming(1, { duration: durationMs }),
          withTiming(minScale, { duration: durationMs }),
        ),
        -1,
        true,
      ),
    );
  }, [delayMs, durationMs, isPlaying, minScale, scale]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ scaleY: scale.value }],
  }));

  return (
    <View style={{ height, width, justifyContent: "flex-end" }}>
      <Animated.View
        style={[
          {
            width,
            height,
            borderRadius: width,
            backgroundColor: color,
            transformOrigin: "bottom",
          },
          animatedStyle,
        ]}
      />
    </View>
  );
}

export function EqualizerBars({
  isPlaying,
  color,
  height = 13,
  barWidth = 2.5,
  gap = 2,
}: EqualizerBarsProps) {
  return (
    <View
      pointerEvents="none"
      className="flex-row items-end justify-center"
      style={{ height, gap }}
    >
      <AnimatedBar
        isPlaying={isPlaying}
        color={color}
        height={height}
        width={barWidth}
        delayMs={0}
        durationMs={340}
        minScale={0.32}
      />
      <AnimatedBar
        isPlaying={isPlaying}
        color={color}
        height={height}
        width={barWidth}
        delayMs={110}
        durationMs={280}
        minScale={0.28}
      />
      <AnimatedBar
        isPlaying={isPlaying}
        color={color}
        height={height}
        width={barWidth}
        delayMs={60}
        durationMs={390}
        minScale={0.36}
      />
    </View>
  );
}

import { formatDuration, generateWaveformHeights } from "@grace/client-runtime";
import { memo, useState } from "react";
import { type LayoutChangeEvent, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";

import { tickLight } from "../lib/haptics.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";

export interface WaveformScrubberProps {
  readonly seed: string;
  readonly value: number;
  readonly max: number;
  readonly accentColor: string;
  readonly liveRatio?: SharedValue<number>;
  readonly disabled?: boolean;
  readonly compact?: boolean;
  readonly onChange: (nextValue: number) => void;
}

const clamp = (value: number, min: number, max: number): number => {
  "worklet";
  return Math.min(max, Math.max(min, value));
};

const TRACK_INSET_PX = 4;

export const WaveformScrubber = memo(function WaveformScrubber({
  seed,
  value,
  max,
  accentColor,
  liveRatio,
  disabled = false,
  compact = false,
  onChange,
}: WaveformScrubberProps) {
  const [width, setWidth] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [scrubSecondMs, setScrubSecondMs] = useState<number | null>(null);

  const bars = generateWaveformHeights(seed, 54);
  const safeMax = Math.max(1, max);
  const baseRatio = clamp(value / safeMax, 0, 1);

  const usableWidth = Math.max(1, width - TRACK_INSET_PX * 2);
  const isScrubbing = useSharedValue(0);
  const scrubRatio = useSharedValue(baseRatio);
  const lastSecondRef = useSharedValue(-1);

  const effectiveRatio =
    dragging && scrubSecondMs !== null ? clamp(scrubSecondMs / safeMax, 0, 1) : baseRatio;

  const startScrubJs = (targetMs: number) => {
    tickLight();
    setDragging(true);
    setScrubSecondMs(targetMs);
  };

  const updateSecondJs = (targetMs: number) => {
    setScrubSecondMs(targetMs);
  };

  const finishScrubJs = (targetMs: number) => {
    tickLight();
    setDragging(false);
    setScrubSecondMs(null);
    onChange(targetMs);
  };

  const cancelScrubJs = () => {
    setDragging(false);
    setScrubSecondMs(null);
  };

  const tapSeekJs = (targetMs: number) => {
    tickLight();
    onChange(targetMs);
  };

  const panGesture = Gesture.Pan()
    .enabled(!disabled && width > 0)
    .activeOffsetX([-4, 4])
    .onStart((event) => {
      const frac = clamp((event.x - TRACK_INSET_PX) / usableWidth, 0, 1);
      const ms = Math.round(frac * safeMax);
      isScrubbing.value = 1;
      scrubRatio.value = frac;
      lastSecondRef.value = Math.floor(ms / 1000);
      runOnJS(startScrubJs)(ms);
    })
    .onUpdate((event) => {
      const frac = clamp((event.x - TRACK_INSET_PX) / usableWidth, 0, 1);
      scrubRatio.value = frac;
      const ms = Math.round(frac * safeMax);
      const sec = Math.floor(ms / 1000);
      if (sec !== lastSecondRef.value) {
        lastSecondRef.value = sec;
        runOnJS(updateSecondJs)(ms);
      }
    })
    .onEnd((event) => {
      const frac = clamp((event.x - TRACK_INSET_PX) / usableWidth, 0, 1);
      const ms = Math.round(frac * safeMax);
      isScrubbing.value = 0;
      lastSecondRef.value = -1;
      runOnJS(finishScrubJs)(ms);
    })
    .onFinalize((_event, success) => {
      if (!success) {
        isScrubbing.value = 0;
        lastSecondRef.value = -1;
        runOnJS(cancelScrubJs)();
      }
    });

  const tapGesture = Gesture.Tap()
    .enabled(!disabled && width > 0)
    .onEnd((event, success) => {
      if (success) {
        const frac = clamp((event.x - TRACK_INSET_PX) / usableWidth, 0, 1);
        runOnJS(tapSeekJs)(Math.round(frac * safeMax));
      }
    });

  const composed = Gesture.Exclusive(panGesture, tapGesture);

  const playheadAnimatedStyle = useAnimatedStyle(() => {
    const r = isScrubbing.value === 1 ? scrubRatio.value : (liveRatio?.value ?? baseRatio);
    const x = TRACK_INSET_PX + clamp(r * usableWidth, 0, usableWidth) - 1.5;
    return {
      transform: [{ translateX: x }],
    };
  }, [baseRatio, liveRatio, usableWidth]);

  const tooltipAnimatedStyle = useAnimatedStyle(() => {
    const r = isScrubbing.value === 1 ? scrubRatio.value : (liveRatio?.value ?? baseRatio);
    const x = TRACK_INSET_PX + clamp(r * usableWidth, 0, usableWidth) - 26;
    const clampedX = clamp(x, 0, Math.max(0, width - 52));
    return {
      transform: [{ translateX: clampedX }],
    };
  }, [baseRatio, liveRatio, usableWidth, width]);

  const handleLayout = (event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    if (Math.abs(nextWidth - width) > 1) {
      setWidth(nextWidth);
    }
  };

  const maxBarHeight = compact ? 26 : 34;

  return (
    <GestureDetector gesture={composed}>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Seek playback position"
        onLayout={handleLayout}
        className={
          compact
            ? "relative h-12 w-full flex-row items-center"
            : "relative h-14 w-full flex-row items-center"
        }
        style={{
          opacity: disabled ? 0.35 : 1,
          paddingHorizontal: TRACK_INSET_PX,
          gap: 2,
        }}
      >
        {/* Floating live time tooltip pill while scrubbing */}
        {dragging && scrubSecondMs !== null && width > 0 ? (
          <Animated.View
            pointerEvents="none"
            style={[
              {
                position: "absolute",
                top: -26,
                left: 0,
                minWidth: 52,
                backgroundColor: "rgba(24, 24, 27, 0.92)",
                borderRadius: 999,
                paddingHorizontal: 10,
                paddingVertical: 4,
                alignItems: "center",
              },
              tooltipAnimatedStyle,
            ]}
          >
            <Text style={TABULAR_NUMS_STYLE} className="font-grace-bold text-3xs text-white">
              {formatDuration(scrubSecondMs)}
            </Text>
          </Animated.View>
        ) : null}

        {bars.map((height, idx) => {
          const barPosition = (idx + 0.5) / bars.length;
          const isPlayed = barPosition <= effectiveRatio;
          return (
            <View
              key={idx}
              style={{
                flex: 1,
                height: Math.max(5, Math.round(height * maxBarHeight)),
                borderRadius: 999,
                backgroundColor: isPlayed ? accentColor : "rgba(255, 255, 255, 0.22)",
              }}
            />
          );
        })}

        {!disabled && width > 0 ? (
          <Animated.View
            pointerEvents="none"
            style={[
              {
                position: "absolute",
                left: 0,
                width: 3,
                height: dragging ? 38 : compact ? 28 : 34,
                borderRadius: 999,
                backgroundColor: "#ffffff",
              },
              playheadAnimatedStyle,
            ]}
          />
        ) : null}
      </View>
    </GestureDetector>
  );
});

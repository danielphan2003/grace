import { formatDuration } from "@grace/client-runtime";
import { memo, useState } from "react";
import { type LayoutChangeEvent, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { tickLight } from "../lib/haptics.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";

export interface PlaybackScrubberProps {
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

const TRACK_INSET_PX = 6;

/**
 * Tactile precision hairline scrubber driven directly on the UI thread via SharedValue.
 * Keeps zero fake waveform bars and zero per-frame React reconciliation.
 */
export const PlaybackScrubber = memo(function PlaybackScrubber({
  value,
  max,
  accentColor,
  liveRatio,
  disabled = false,
  compact = false,
  onChange,
}: PlaybackScrubberProps) {
  const [width, setWidth] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [scrubSecondMs, setScrubSecondMs] = useState<number | null>(null);

  const safeMax = Math.max(1, max);
  const baseRatio = clamp(value / safeMax, 0, 1);

  const usableWidth = Math.max(1, width - TRACK_INSET_PX * 2);
  const isScrubbing = useSharedValue(0);
  const scrubRatio = useSharedValue(baseRatio);
  const lastSecondRef = useSharedValue(-1);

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

  const trackHeightStyle = useAnimatedStyle(() => ({
    height: withTiming(isScrubbing.value === 1 ? 6 : compact ? 3 : 4, { duration: 110 }),
  }));

  const fillAnimatedStyle = useAnimatedStyle(() => {
    const r = isScrubbing.value === 1 ? scrubRatio.value : (liveRatio?.value ?? baseRatio);
    return {
      transform: [{ scaleX: clamp(r, 0, 1) }],
    };
  }, [baseRatio, liveRatio]);

  const thumbAnimatedStyle = useAnimatedStyle(() => {
    const r = isScrubbing.value === 1 ? scrubRatio.value : (liveRatio?.value ?? baseRatio);
    const active = isScrubbing.value === 1;
    const x = TRACK_INSET_PX + clamp(r * usableWidth, 0, usableWidth) - 7;
    return {
      transform: [
        { translateX: x },
        { scale: withTiming(active ? 1.25 : 0.85, { duration: 110 }) },
      ],
      opacity: withTiming(active ? 1 : 0.92, { duration: 110 }),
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

  return (
    <GestureDetector gesture={composed}>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel="Seek playback position"
        accessibilityValue={{
          min: 0,
          max: safeMax,
          now: clamp(value, 0, safeMax),
          text: formatDuration(value),
        }}
        accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
        onAccessibilityAction={({ nativeEvent }) => {
          if (!disabled)
            onChange(
              clamp(value + (nativeEvent.actionName === "increment" ? 10000 : -10000), 0, safeMax),
            );
        }}
        onLayout={handleLayout}
        className={
          compact ? "relative h-9 w-full justify-center" : "relative h-10 w-full justify-center"
        }
        style={{
          opacity: disabled ? 0.35 : 1,
          paddingHorizontal: TRACK_INSET_PX,
        }}
      >
        {dragging && scrubSecondMs !== null && width > 0 ? (
          <Animated.View
            pointerEvents="none"
            style={[
              {
                position: "absolute",
                top: -26,
                left: 0,
                minWidth: 52,
                backgroundColor: "rgba(18, 19, 22, 0.92)",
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

        <Animated.View
          style={[
            {
              width: "100%",
              borderRadius: 999,
              backgroundColor: "rgba(255, 255, 255, 0.18)",
              overflow: "hidden",
            },
            trackHeightStyle,
          ]}
        >
          <Animated.View
            style={[
              {
                width: "100%",
                height: "100%",
                backgroundColor: accentColor,
                borderRadius: 999,
                transformOrigin: "left",
              },
              fillAnimatedStyle,
            ]}
          />
        </Animated.View>

        {!disabled && width > 0 ? (
          <Animated.View
            pointerEvents="none"
            style={[
              {
                position: "absolute",
                left: 0,
                width: 14,
                height: 14,
                borderRadius: 999,
                backgroundColor: "#f5f4f0",
              },
              thumbAnimatedStyle,
            ]}
          />
        ) : null}
      </View>
    </GestureDetector>
  );
});

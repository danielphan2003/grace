import { formatDuration, generateWaveformHeights } from "@grace/client-runtime";
import { useState } from "react";
import { type LayoutChangeEvent, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { runOnJS } from "react-native-reanimated";

import { tickLight } from "../lib/haptics.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";

export interface WaveformScrubberProps {
  readonly seed: string;
  readonly value: number;
  readonly max: number;
  readonly accentColor: string;
  readonly disabled?: boolean;
  readonly compact?: boolean;
  readonly onChange: (nextValue: number) => void;
}

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const TRACK_INSET_PX = 4;

export function WaveformScrubber({
  seed,
  value,
  max,
  accentColor,
  disabled = false,
  compact = false,
  onChange,
}: WaveformScrubberProps) {
  const [width, setWidth] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [scrubMs, setScrubMs] = useState<number | null>(null);

  const bars = generateWaveformHeights(seed, 54);
  const safeMax = Math.max(1, max);
  const effectiveValue = dragging && scrubMs !== null ? scrubMs : value;
  const ratio = clamp(effectiveValue / safeMax, 0, 1);

  const usableWidth = Math.max(1, width - TRACK_INSET_PX * 2);
  const playheadLeft = TRACK_INSET_PX + clamp(ratio * usableWidth, 0, usableWidth) - 1.5;

  const valueForX = (x: number): number => {
    const fraction = clamp((x - TRACK_INSET_PX) / usableWidth, 0, 1);
    return Math.round(fraction * safeMax);
  };

  const handleStart = (x: number) => {
    if (disabled || width <= 0) return;
    tickLight();
    setDragging(true);
    setScrubMs(valueForX(x));
  };

  const handleMove = (x: number) => {
    if (disabled || width <= 0) return;
    setScrubMs(valueForX(x));
  };

  const handleEnd = (x: number) => {
    if (disabled || width <= 0) {
      setDragging(false);
      setScrubMs(null);
      return;
    }
    const targetMs = valueForX(x);
    tickLight();
    setDragging(false);
    setScrubMs(null);
    onChange(targetMs);
  };

  const handleCancel = () => {
    setDragging(false);
    setScrubMs(null);
  };

  const handleTap = (x: number) => {
    if (disabled || width <= 0) return;
    tickLight();
    onChange(valueForX(x));
  };

  const panGesture = Gesture.Pan()
    .enabled(!disabled)
    .activeOffsetX([-4, 4])
    .onStart((event) => {
      runOnJS(handleStart)(event.x);
    })
    .onUpdate((event) => {
      runOnJS(handleMove)(event.x);
    })
    .onEnd((event) => {
      runOnJS(handleEnd)(event.x);
    })
    .onFinalize((_event, success) => {
      if (!success) {
        runOnJS(handleCancel)();
      }
    });

  const tapGesture = Gesture.Tap()
    .enabled(!disabled)
    .onEnd((event, success) => {
      if (success) {
        runOnJS(handleTap)(event.x);
      }
    });

  const composed = Gesture.Exclusive(panGesture, tapGesture);

  const handleLayout = (event: LayoutChangeEvent) => {
    setWidth(event.nativeEvent.layout.width);
  };

  const maxBarHeight = compact ? 26 : 34;
  const tooltipLeft = clamp(playheadLeft - 24, 0, Math.max(0, width - 52));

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
        {dragging && scrubMs !== null && width > 0 ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              top: -26,
              left: tooltipLeft,
              minWidth: 52,
              backgroundColor: "rgba(24, 24, 27, 0.92)",
              borderRadius: 999,
              paddingHorizontal: 10,
              paddingVertical: 4,
              alignItems: "center",
            }}
          >
            <Text style={TABULAR_NUMS_STYLE} className="font-grace-bold text-3xs text-white">
              {formatDuration(scrubMs)}
            </Text>
          </View>
        ) : null}

        {bars.map((height, idx) => {
          const barPosition = (idx + 0.5) / bars.length;
          const isPlayed = barPosition <= ratio;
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
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              left: playheadLeft,
              width: 3,
              height: dragging ? 38 : compact ? 28 : 34,
              borderRadius: 999,
              backgroundColor: "#ffffff",
            }}
          />
        ) : null}
      </View>
    </GestureDetector>
  );
}

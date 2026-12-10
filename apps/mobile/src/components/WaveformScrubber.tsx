import { generateWaveformHeights } from "@grace/client-runtime";
import { useRef, useState } from "react";
import { type LayoutChangeEvent, PanResponder, View } from "react-native";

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
  const widthRef = useRef(0);
  const maxRef = useRef(max);
  const disabledRef = useRef(disabled);
  const onChangeRef = useRef(onChange);

  maxRef.current = Math.max(1, max);
  disabledRef.current = disabled;
  onChangeRef.current = onChange;

  const bars = generateWaveformHeights(seed, 54);
  const safeMax = Math.max(1, max);
  const ratio = clamp(value / safeMax, 0, 1);

  const commitLocationX = (locationX: number) => {
    if (disabledRef.current || widthRef.current <= 0) return;
    const fraction = clamp(locationX / widthRef.current, 0, 1);
    onChangeRef.current(Math.round(fraction * maxRef.current));
  };

  const panResponderRef = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => !disabledRef.current,
      onMoveShouldSetPanResponder: () => !disabledRef.current,
      onPanResponderGrant: (event) => {
        setDragging(true);
        commitLocationX(event.nativeEvent.locationX);
      },
      onPanResponderMove: (event) => {
        commitLocationX(event.nativeEvent.locationX);
      },
      onPanResponderRelease: () => {
        setDragging(false);
      },
      onPanResponderTerminate: () => {
        setDragging(false);
      },
    }),
  );

  const handleLayout = (event: LayoutChangeEvent) => {
    const nextWidth = event.nativeEvent.layout.width;
    widthRef.current = nextWidth;
    setWidth(nextWidth);
  };

  const maxBarHeight = compact ? 28 : 34;

  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Seek playback position"
      onLayout={handleLayout}
      {...panResponderRef.current.panHandlers}
      className={
        compact
          ? "relative h-10 w-full flex-row items-center"
          : "relative h-12 w-full flex-row items-center"
      }
      style={{ opacity: disabled ? 0.35 : 1, gap: 2 }}
    >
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
            left: Math.max(0, Math.min(width - 3, ratio * width - 1.5)),
            width: dragging ? 3.5 : 3,
            height: dragging ? 38 : 32,
            borderRadius: 999,
            backgroundColor: "#ffffff",
          }}
        />
      ) : null}
    </View>
  );
}

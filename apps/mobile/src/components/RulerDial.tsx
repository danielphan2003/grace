import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { runOnJS } from "react-native-reanimated";

import { selection } from "../lib/haptics.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";

export interface RulerDialProps {
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly majorEvery: number;
  readonly value: number;
  readonly onChange: (nextValue: number) => void;
  readonly formatMajorLabel: (value: number) => string;
  readonly accentColor: string;
  readonly tickColor: string;
  readonly labelColor: string;
  readonly tickSpacingPx?: number;
}

const roundToStep = (raw: number, min: number, max: number, step: number): number => {
  const clamped = Math.max(min, Math.min(max, raw));
  const steps = Math.round((clamped - min) / step);
  const snapped = min + steps * step;
  return Number(Math.max(min, Math.min(max, snapped)).toFixed(4));
};

export function RulerDial({
  min,
  max,
  step,
  majorEvery,
  value,
  onChange,
  formatMajorLabel,
  accentColor,
  tickColor,
  labelColor,
  tickSpacingPx = 12,
}: RulerDialProps) {
  const [width, setWidth] = useState(280);
  const [visualValue, setVisualValue] = useState<number | null>(null);
  const startValueRef = useRef(value);
  const lastEmittedRef = useRef(value);

  const totalSteps = Math.max(1, Math.round((max - min) / step));
  const effectiveValue = visualValue ?? value;
  const currentStepFloat = (effectiveValue - min) / step;

  const beginDrag = () => {
    startValueRef.current = value;
    lastEmittedRef.current = value;
    setVisualValue(value);
  };

  const updateDrag = (translationX: number) => {
    const stepDelta = -translationX / tickSpacingPx;
    const rawContinuous = Math.max(min, Math.min(max, startValueRef.current + stepDelta * step));
    setVisualValue(rawContinuous);
    const snapped = roundToStep(rawContinuous, min, max, step);
    if (Math.abs(snapped - lastEmittedRef.current) > step * 0.01) {
      lastEmittedRef.current = snapped;
      selection();
      onChange(snapped);
    }
  };

  const endDrag = (translationX: number, velocityX: number) => {
    const momentumPx = Math.max(-tickSpacingPx * 8, Math.min(tickSpacingPx * 8, velocityX * 0.09));
    const stepDelta = -(translationX + momentumPx) / tickSpacingPx;
    const snapped = roundToStep(startValueRef.current + stepDelta * step, min, max, step);
    setVisualValue(null);
    if (Math.abs(snapped - lastEmittedRef.current) > step * 0.01) {
      lastEmittedRef.current = snapped;
      selection();
      onChange(snapped);
    }
  };

  const handleTap = (tapX: number) => {
    const deltaFromCenter = tapX - width / 2;
    if (Math.abs(deltaFromCenter) < 10) return;
    const stepShift = Math.round(deltaFromCenter / tickSpacingPx);
    if (stepShift === 0) return;
    const next = roundToStep(value + stepShift * step, min, max, step);
    if (Math.abs(next - value) > step * 0.01) {
      selection();
      onChange(next);
    }
  };

  const panGesture = Gesture.Pan()
    .activeOffsetX([-2, 2])
    .minDistance(2)
    .onBegin(() => {
      runOnJS(beginDrag)();
    })
    .onUpdate((event) => {
      runOnJS(updateDrag)(event.translationX);
    })
    .onEnd((event) => {
      runOnJS(endDrag)(event.translationX, event.velocityX);
    })
    .onFinalize((_event, success) => {
      if (!success) {
        runOnJS(setVisualValue)(null);
      }
    });

  const tapGesture = Gesture.Tap().onEnd((event, success) => {
    if (success) {
      runOnJS(handleTap)(event.x);
    }
  });

  const composedGesture = Gesture.Exclusive(panGesture, tapGesture);

  const halfCount = Math.ceil(width / (2 * tickSpacingPx)) + 2;
  const centerStep = Math.round(currentStepFloat);
  const startStep = Math.max(0, centerStep - halfCount);
  const endStep = Math.min(totalSteps, centerStep + halfCount);

  const visibleTicks: Array<{
    readonly index: number;
    readonly tickValue: number;
    readonly offsetPx: number;
    readonly isMajor: boolean;
    readonly distRatio: number;
  }> = [];

  for (let i = startStep; i <= endStep; i += 1) {
    const offsetPx = (i - currentStepFloat) * tickSpacingPx;
    const distRatio = Math.min(1, Math.abs(offsetPx) / Math.max(1, width / 2));
    const tickValue = Number((min + i * step).toFixed(4));
    visibleTicks.push({
      index: i,
      tickValue,
      offsetPx,
      isMajor: Math.round(tickValue / step) % majorEvery === 0,
      distRatio,
    });
  }

  return (
    <GestureDetector gesture={composedGesture}>
      <View
        accessible
        accessibilityRole="adjustable"
        onLayout={(event) => {
          const measured = event.nativeEvent.layout.width;
          if (measured > 0 && Math.abs(measured - width) > 1) {
            setWidth(measured);
          }
        }}
        style={{ height: 68 }}
        className="relative w-full justify-center overflow-hidden"
      >
        {visibleTicks.map((tick) => {
          const opacity = Math.max(0.12, 1 - tick.distRatio * 0.88);
          const x = width / 2 + tick.offsetPx;
          return (
            <View
              key={tick.index}
              pointerEvents="none"
              style={{
                position: "absolute",
                left: x - 28,
                width: 56,
                top: 8,
                alignItems: "center",
                opacity,
              }}
            >
              <View
                style={{
                  width: tick.isMajor ? 2 : 1.25,
                  height: tick.isMajor ? 28 : 18,
                  marginTop: tick.isMajor ? 0 : 5,
                  borderRadius: 999,
                  backgroundColor: tickColor,
                }}
              />
              {tick.isMajor ? (
                <Text
                  numberOfLines={1}
                  style={[TABULAR_NUMS_STYLE, { color: labelColor, fontSize: 10, marginTop: 6 }]}
                  className="font-grace-medium"
                >
                  {formatMajorLabel(tick.tickValue)}
                </Text>
              ) : null}
            </View>
          );
        })}

        {/* Center active indicator needle */}
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: width / 2 - 1.5,
            top: 4,
            width: 3,
            height: 36,
            borderRadius: 999,
            backgroundColor: accentColor,
          }}
        />
      </View>
    </GestureDetector>
  );
}

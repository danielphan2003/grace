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
  const startValueRef = useRef(value);
  const lastEmittedRef = useRef(value);

  const totalSteps = Math.max(1, Math.round((max - min) / step));
  const currentStepFloat = (value - min) / step;

  const commitDrag = (translationX: number) => {
    const stepDelta = -translationX / tickSpacingPx;
    const next = roundToStep(startValueRef.current + stepDelta * step, min, max, step);
    if (Math.abs(next - lastEmittedRef.current) > step * 0.01) {
      lastEmittedRef.current = next;
      selection();
      onChange(next);
    }
  };

  const beginDrag = () => {
    startValueRef.current = value;
    lastEmittedRef.current = value;
  };

  const panGesture = Gesture.Pan()
    .activeOffsetX([-4, 4])
    .onBegin(() => {
      runOnJS(beginDrag)();
    })
    .onUpdate((event) => {
      runOnJS(commitDrag)(event.translationX);
    });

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
    <GestureDetector gesture={panGesture}>
      <View
        onLayout={(event) => {
          const measured = event.nativeEvent.layout.width;
          if (measured > 0 && Math.abs(measured - width) > 1) {
            setWidth(measured);
          }
        }}
        style={{ height: 64 }}
        className="relative w-full justify-center overflow-hidden"
      >
        {/* Tick marks + major labels */}
        {visibleTicks.map((tick) => {
          const opacity = Math.max(0.14, 1 - tick.distRatio * 0.85);
          const x = width / 2 + tick.offsetPx;
          return (
            <View
              key={tick.index}
              pointerEvents="none"
              style={{
                position: "absolute",
                left: x - 28,
                width: 56,
                top: 6,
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
            top: 2,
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

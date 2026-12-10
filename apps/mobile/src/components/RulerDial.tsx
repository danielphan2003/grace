import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";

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

const roundToStepWorklet = (raw: number, min: number, max: number, step: number): number => {
  "worklet";
  const clamped = Math.max(min, Math.min(max, raw));
  const steps = Math.round((clamped - min) / step);
  const snapped = Math.max(min, Math.min(max, min + steps * step));
  return Math.round(snapped * 10000) / 10000;
};

/**
 * Symfonium-style tactile horizontal ruler dial.
 * Sub-step drag sliding runs 100% on the Reanimated UI thread via translateX;
 * JS state only updates on discrete detent crossings, keeping frame times flat.
 */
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
  const totalSteps = Math.max(1, Math.round((max - min) / step));
  const currentStep = Math.round((Math.max(min, Math.min(max, value)) - min) / step);

  const subStepPx = useSharedValue(0);
  const dragStartStep = useSharedValue(currentStep);
  const lastEmittedStep = useSharedValue(currentStep);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- syncs shared detent anchor when external preset chips change value
  useEffect(() => {
    lastEmittedStep.value = currentStep;
  }, [currentStep, lastEmittedStep]);

  const emitStepValue = (stepIndex: number) => {
    const next = roundToStepWorklet(min + stepIndex * step, min, max, step);
    selection();
    onChange(next);
  };

  const handleTap = (tapX: number) => {
    const deltaFromCenter = tapX - width / 2;
    if (Math.abs(deltaFromCenter) < 10) return;
    const stepShift = Math.round(deltaFromCenter / tickSpacingPx);
    if (stepShift === 0) return;
    const targetStep = Math.max(0, Math.min(totalSteps, currentStep + stepShift));
    if (targetStep !== currentStep) {
      emitStepValue(targetStep);
    }
  };

  const panGesture = Gesture.Pan()
    .activeOffsetX([-2, 2])
    .minDistance(2)
    .onBegin(() => {
      dragStartStep.value = currentStep;
      lastEmittedStep.value = currentStep;
      subStepPx.value = 0;
    })
    .onUpdate((event) => {
      const continuousStep = Math.max(
        0,
        Math.min(totalSteps, dragStartStep.value - event.translationX / tickSpacingPx),
      );
      const nearestStep = Math.round(continuousStep);
      // Offset strip smoothly between discrete detents entirely on the UI thread.
      subStepPx.value = (nearestStep - continuousStep) * tickSpacingPx;
      if (nearestStep !== lastEmittedStep.value) {
        lastEmittedStep.value = nearestStep;
        runOnJS(emitStepValue)(nearestStep);
      }
    })
    .onEnd((event) => {
      const momentumPx = Math.max(
        -tickSpacingPx * 8,
        Math.min(tickSpacingPx * 8, event.velocityX * 0.085),
      );
      const targetStep = Math.max(
        0,
        Math.min(
          totalSteps,
          Math.round(dragStartStep.value - (event.translationX + momentumPx) / tickSpacingPx),
        ),
      );
      subStepPx.value = withSpring(0, { damping: 24, stiffness: 360 });
      if (targetStep !== lastEmittedStep.value) {
        lastEmittedStep.value = targetStep;
        runOnJS(emitStepValue)(targetStep);
      }
    })
    .onFinalize((_event, success) => {
      if (!success) {
        subStepPx.value = withSpring(0, { damping: 24, stiffness: 360 });
      }
    });

  const tapGesture = Gesture.Tap().onEnd((event, success) => {
    if (success) {
      runOnJS(handleTap)(event.x);
    }
  });

  const composedGesture = Gesture.Exclusive(panGesture, tapGesture);

  const stripAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: subStepPx.value }],
  }));

  const halfCount = Math.ceil(width / (2 * tickSpacingPx)) + 4;
  const startStep = Math.max(0, currentStep - halfCount);
  const endStep = Math.min(totalSteps, currentStep + halfCount);

  const visibleTicks: Array<{
    readonly index: number;
    readonly tickValue: number;
    readonly offsetPx: number;
    readonly isMajor: boolean;
    readonly distRatio: number;
  }> = [];

  for (let i = startStep; i <= endStep; i += 1) {
    const offsetPx = (i - currentStep) * tickSpacingPx;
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
        <Animated.View
          pointerEvents="none"
          style={[
            { position: "absolute", top: 0, left: 0, right: 0, bottom: 0 },
            stripAnimatedStyle,
          ]}
        >
          {visibleTicks.map((tick) => {
            const opacity = Math.max(0.12, 1 - tick.distRatio * 0.88);
            const x = width / 2 + tick.offsetPx;
            return (
              <View
                key={tick.index}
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
        </Animated.View>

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

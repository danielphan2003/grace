import { useIsFocused } from "@react-navigation/native";
import { createContext, use, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  Extrapolation,
  interpolate,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";

interface PredictiveBackContextValue {
  readonly progress: SharedValue<number>;
  readonly edge: SharedValue<number>;
  readonly exitOpacity: SharedValue<number>;
  readonly activeTargetId: SharedValue<string>;
}

const PredictiveBackContext = createContext<PredictiveBackContextValue | null>(null);

export function PredictiveBackProvider({
  progress,
  edge,
  exitOpacity,
  activeTargetId,
  children,
}: {
  readonly progress: SharedValue<number>;
  readonly edge: SharedValue<number>;
  readonly exitOpacity: SharedValue<number>;
  readonly activeTargetId: SharedValue<string>;
  readonly children: ReactNode;
}) {
  return (
    <PredictiveBackContext value={{ progress, edge, exitOpacity, activeTargetId }}>
      {children}
    </PredictiveBackContext>
  );
}

/**
 * Wraps pushed screens (and top-layer Now Playing panels) so Android 14-17
 * predictive back smoothly shrinks, shifts, and rounds ONLY the active target
 * scene without per-frame elevation stalls, snap-back-to-1.0x flicker, or
 * leaking exitOpacity=0 onto the newly revealed previous screen on nested pops.
 */
export function PredictiveBackScene({
  children,
  backgroundColor,
  sceneId,
  forceFocused,
}: {
  readonly children: ReactNode;
  readonly backgroundColor: string;
  readonly sceneId: string;
  readonly forceFocused?: boolean;
}) {
  const ctx = use(PredictiveBackContext);
  const navFocused = useIsFocused();
  const isFocused = forceFocused ?? navFocused;
  const fallbackProgress = useSharedValue(0);
  const fallbackEdge = useSharedValue(0);
  const fallbackOpacity = useSharedValue(1);
  const fallbackTargetId = useSharedValue("");
  const progress = ctx?.progress ?? fallbackProgress;
  const edge = ctx?.edge ?? fallbackEdge;
  const exitOpacity = ctx?.exitOpacity ?? fallbackOpacity;
  const activeTargetId = ctx?.activeTargetId ?? fallbackTargetId;

  const scrimStyle = useAnimatedStyle(() => {
    if (!isFocused || activeTargetId.value !== sceneId) {
      return { opacity: 0 };
    }
    return {
      opacity:
        interpolate(progress.value, [0, 0.06, 1], [0, 0.22, 0.05], Extrapolation.CLAMP) *
        exitOpacity.value,
    };
  }, [isFocused, sceneId]);

  const animatedStyle = useAnimatedStyle(() => {
    if (!isFocused || activeTargetId.value !== sceneId) {
      return {
        transform: [{ translateX: 0 }, { scale: 1 }],
        borderRadius: 0,
        opacity: 1,
      };
    }
    const p = progress.value;
    const scale = interpolate(p, [0, 1, 1.2], [1, 0.9, 0.86], Extrapolation.CLAMP);
    const direction = edge.value === 1 ? -1 : 1;
    const translateX = direction * interpolate(p, [0, 1, 1.2], [0, 26, 56], Extrapolation.CLAMP);
    // Ramp rounded clip once at gesture onset and hold constant 28dp to avoid per-frame Android HWUI clip re-rasterization on long lists.
    const borderRadius = interpolate(p, [0, 0.06, 1.2], [0, 28, 28], Extrapolation.CLAMP);
    return {
      transform: [{ translateX }, { scale }],
      borderRadius,
      opacity: exitOpacity.value,
    };
  }, [isFocused, sceneId]);

  return (
    <View
      style={{ flex: 1 }}
      accessibilityElementsHidden={!isFocused}
      importantForAccessibility={isFocused ? "yes" : "no-hide-descendants"}
    >
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: "#000000" }, scrimStyle]}
      />
      <Animated.View
        style={[
          {
            flex: 1,
            backgroundColor,
            overflow: "hidden",
          },
          animatedStyle,
        ]}
      >
        {children}
      </Animated.View>
    </View>
  );
}

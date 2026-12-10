import { useIsFocused } from "@react-navigation/native";
import { createContext, use, type ReactNode } from "react";
import { View } from "react-native";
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
}

const PredictiveBackContext = createContext<PredictiveBackContextValue | null>(null);

export function PredictiveBackProvider({
  progress,
  edge,
  children,
}: {
  readonly progress: SharedValue<number>;
  readonly edge: SharedValue<number>;
  readonly children: ReactNode;
}) {
  return <PredictiveBackContext value={{ progress, edge }}>{children}</PredictiveBackContext>;
}

/**
 * Wraps pushed navigation screens so Android 14-17 predictive back gestures
 * smoothly shrink, shift, and round the active screen while revealing the
 * live previous screen behind a subtle depth scrim.
 */
export function PredictiveBackScene({
  children,
  backgroundColor,
}: {
  readonly children: ReactNode;
  readonly backgroundColor: string;
}) {
  const ctx = use(PredictiveBackContext);
  const isFocused = useIsFocused();
  const fallbackProgress = useSharedValue(0);
  const fallbackEdge = useSharedValue(0);
  const progress = ctx?.progress ?? fallbackProgress;
  const edge = ctx?.edge ?? fallbackEdge;

  const scrimStyle = useAnimatedStyle(
    () => ({
      opacity: isFocused
        ? interpolate(progress.value, [0, 0.05, 1], [0, 0.24, 0.08], Extrapolation.CLAMP)
        : 0,
    }),
    [isFocused],
  );

  const animatedStyle = useAnimatedStyle(() => {
    if (!isFocused) {
      return {
        transform: [{ translateX: 0 }, { scale: 1 }],
        borderRadius: 0,
      };
    }
    const p = progress.value;
    const scale = interpolate(p, [0, 1], [1, 0.9], Extrapolation.CLAMP);
    const direction = edge.value === 1 ? -1 : 1;
    const translateX = direction * interpolate(p, [0, 1], [0, 22], Extrapolation.CLAMP);
    const borderRadius = interpolate(p, [0, 0.06, 1], [0, 18, 28], Extrapolation.CLAMP);
    return {
      transform: [{ translateX }, { scale }],
      borderRadius,
    };
  }, [isFocused]);

  return (
    <View style={{ flex: 1 }}>
      <Animated.View
        pointerEvents="none"
        style={[
          {
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: "#000000",
          },
          scrimStyle,
        ]}
      />
      <Animated.View
        style={[
          {
            flex: 1,
            backgroundColor,
            overflow: "hidden",
            shadowColor: "#000000",
            shadowOffset: { width: 0, height: 10 },
            shadowOpacity: 0.34,
            shadowRadius: 22,
            elevation: 16,
          },
          animatedStyle,
        ]}
      >
        {children}
      </Animated.View>
    </View>
  );
}

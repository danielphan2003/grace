import { useIsFocused } from "@react-navigation/native";
import { createContext, use, type ReactNode } from "react";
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
 * live previous screen underneath.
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

  const animatedStyle = useAnimatedStyle(() => {
    if (!isFocused) {
      return {
        transform: [{ translateX: 0 }, { scale: 1 }],
        borderRadius: 0,
      };
    }
    const p = progress.value;
    const scale = interpolate(p, [0, 1], [1, 0.9], Extrapolation.CLAMP);
    // Swipe from left edge (0) nudges card right; swipe from right edge (1) nudges card left.
    const direction = edge.value === 1 ? -1 : 1;
    const translateX = direction * interpolate(p, [0, 1], [0, 22], Extrapolation.CLAMP);
    const borderRadius = interpolate(p, [0, 0.08, 1], [0, 18, 28], Extrapolation.CLAMP);
    return {
      transform: [{ translateX }, { scale }],
      borderRadius,
    };
  }, [isFocused]);

  return (
    <Animated.View
      style={[
        {
          flex: 1,
          backgroundColor,
          overflow: "hidden",
          shadowColor: "#000000",
          shadowOffset: { width: 0, height: 10 },
          shadowOpacity: 0.3,
          shadowRadius: 20,
          elevation: 16,
        },
        animatedStyle,
      ]}
    >
      {children}
    </Animated.View>
  );
}

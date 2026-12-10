import type { ComponentProps, ReactNode } from "react";
import { Pressable, type GestureResponderEvent } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";

import { selection, tickLight } from "../lib/haptics.ts";

export type IconPressableHaptic = "none" | "light" | "selection";

export type IconPressableProps = Omit<
  ComponentProps<typeof Pressable>,
  "children" | "android_ripple"
> & {
  readonly children: ReactNode;
  readonly className?: string;
  readonly haptic?: IconPressableHaptic;
  readonly activeScale?: number;
  readonly activeOpacity?: number;
};

const SPRING_IN = { damping: 24, stiffness: 460, mass: 0.6 };
const SPRING_OUT = { damping: 18, stiffness: 360, mass: 0.7 };

/**
 * Tactile pressable for transparent/borderless icon buttons.
 * Uses pure UI-thread micro-scale + opacity feedback instead of boxy Android
 * ripple rectangles around transparent icons.
 */
export function IconPressable({
  children,
  className,
  haptic = "light",
  activeScale = 0.86,
  activeOpacity = 0.56,
  disabled,
  onPress,
  onPressIn,
  onPressOut,
  style,
  ...props
}: IconPressableProps) {
  const pressed = useSharedValue(0);

  const animatedStyle = useAnimatedStyle(() => {
    const p = pressed.value;
    return {
      transform: [{ scale: 1 - (1 - activeScale) * p }],
      opacity: 1 - (1 - activeOpacity) * p,
    };
  });

  const handlePressIn = (event: GestureResponderEvent) => {
    if (!disabled) {
      pressed.value = withSpring(1, SPRING_IN);
    }
    onPressIn?.(event);
  };

  const handlePressOut = (event: GestureResponderEvent) => {
    pressed.value = withSpring(0, SPRING_OUT);
    onPressOut?.(event);
  };

  const handlePress = (event: GestureResponderEvent) => {
    if (haptic === "light") {
      tickLight();
    } else if (haptic === "selection") {
      selection();
    }
    onPress?.(event);
  };

  return (
    <Pressable
      {...props}
      disabled={disabled}
      android_ripple={undefined}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      onPress={onPress !== undefined ? handlePress : undefined}
      style={style}
      {...(className !== undefined ? { className } : {})}
    >
      <Animated.View
        pointerEvents="none"
        style={[{ alignItems: "center", justifyContent: "center" }, animatedStyle]}
      >
        {children}
      </Animated.View>
    </Pressable>
  );
}

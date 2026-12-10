import type { ComponentProps, ReactNode } from "react";
import { Platform, Pressable, type GestureResponderEvent } from "react-native";

import { cn } from "../lib/cn.ts";
import { selection, tickLight } from "../lib/haptics.ts";

export type RowPressableHaptic = "none" | "light" | "selection";

export type RowPressableProps = Omit<ComponentProps<typeof Pressable>, "children"> & {
  readonly children: ReactNode;
  readonly className?: string;
  readonly rippleColor?: string;
  readonly haptic?: RowPressableHaptic;
};

export function RowPressable({
  children,
  className,
  rippleColor = "rgba(128, 128, 136, 0.16)",
  haptic = "none",
  onPress,
  android_ripple,
  unstable_pressDelay,
  ...props
}: RowPressableProps) {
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
      onPress={onPress !== undefined ? handlePress : undefined}
      unstable_pressDelay={unstable_pressDelay ?? 50}
      android_ripple={
        android_ripple ??
        (Platform.OS === "android"
          ? {
              color: rippleColor,
              borderless: false,
            }
          : undefined)
      }
      className={cn("relative overflow-hidden", className)}
      style={({ pressed }) => [
        Platform.OS !== "android" && pressed && !props.disabled ? { opacity: 0.72 } : undefined,
        typeof props.style === "function" ? props.style({ pressed }) : props.style,
      ]}
    >
      {children}
    </Pressable>
  );
}

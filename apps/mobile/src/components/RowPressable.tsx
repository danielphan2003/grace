import type { ComponentProps, ReactNode } from "react";
import { Pressable, type GestureResponderEvent } from "react-native";

import { cn } from "../lib/cn.ts";
import { selection, tickLight } from "../lib/haptics.ts";

export type RowPressableHaptic = "none" | "light" | "selection";

export type RowPressableProps = Omit<ComponentProps<typeof Pressable>, "children"> & {
  readonly children: ReactNode;
  readonly className?: string;
  readonly haptic?: RowPressableHaptic;
};

/**
 * Pressable for surface-backed rows, pills, cards, and filled buttons.
 * Uses clean clipped press opacity rather than Android Fabric's unclipped
 * rectangular ripple overflow on rounded surfaces.
 */
export function RowPressable({
  children,
  className,
  haptic = "none",
  onPress,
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
      android_ripple={undefined}
      onPress={onPress !== undefined ? handlePress : undefined}
      unstable_pressDelay={unstable_pressDelay ?? 40}
      className={cn("relative overflow-hidden", className)}
      style={({ pressed }) => [
        pressed && !props.disabled ? { opacity: 0.74 } : undefined,
        typeof props.style === "function" ? props.style({ pressed }) : props.style,
      ]}
    >
      {children}
    </Pressable>
  );
}

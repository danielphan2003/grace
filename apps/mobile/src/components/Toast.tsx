// @effect-diagnostics globalTimers:off -- transient UI toast auto-dismiss timer
import type { GraceThemeTokens } from "@grace/client-runtime";
import { X } from "lucide-react-native";
import { useEffect } from "react";
import { Pressable, Text, View } from "react-native";
import Animated, { Easing, FadeInDown, FadeOutDown } from "react-native-reanimated";

import { GRACE_SHAPE } from "../lib/typography.ts";

export interface ToastProps {
  readonly message: string | null;
  readonly bottomOffset: number;
  readonly tokens: GraceThemeTokens;
  readonly onDismiss: () => void;
}

export function Toast({ message, bottomOffset, tokens, onDismiss }: ToastProps) {
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- schedules auto-dismiss timer for transient status toast
  useEffect(() => {
    if (message === null) return;
    const timerId = setTimeout(() => {
      onDismiss();
    }, 3200);
    return () => clearTimeout(timerId);
  }, [message, onDismiss]);

  if (message === null) return null;

  return (
    <Animated.View
      entering={FadeInDown.duration(180).easing(Easing.out(Easing.cubic))}
      exiting={FadeOutDown.duration(140)}
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: 16,
        right: 16,
        bottom: bottomOffset,
        zIndex: 90,
      }}
      className="items-center"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss notification"
        onPress={onDismiss}
        style={{
          borderRadius: GRACE_SHAPE.toast,
          shadowColor: "#000000",
          shadowOffset: { width: 0, height: 6 },
          shadowOpacity: 0.22,
          shadowRadius: 14,
          elevation: 8,
        }}
        className="w-full max-w-[420px] flex-row items-center justify-between bg-elevated px-4 py-3 active:opacity-90"
      >
        <Text numberOfLines={2} className="flex-1 pr-3 font-grace-medium text-xs text-ink">
          {message}
        </Text>
        <View className="h-6 w-6 items-center justify-center rounded-full bg-surface">
          <X size={13} color={tokens.inkMuted} strokeWidth={2.2} />
        </View>
      </Pressable>
    </Animated.View>
  );
}

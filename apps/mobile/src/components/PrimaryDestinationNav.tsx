import { Headphones, LibraryBig, Pin } from "lucide-react-native";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { tickLight } from "../lib/haptics.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";

export type PrimaryDestination = "listen" | "library" | "offline";

export const PRIMARY_TAB_BAR_BASE_HEIGHT = 58;

export function PrimaryDestinationNav({
  active,
  onSelect,
}: {
  readonly active: PrimaryDestination;
  readonly onSelect: (destination: PrimaryDestination) => void;
}) {
  const { tokens, insets } = useGraceApp();

  const destinations = [
    { id: "listen", label: "Listen", icon: Headphones },
    { id: "library", label: "Library", icon: LibraryBig },
    { id: "offline", label: "Offline", icon: Pin },
  ] as const;

  const bottomPad = Math.max(insets.bottom, 8);

  return (
    <View
      style={{
        height: PRIMARY_TAB_BAR_BASE_HEIGHT + bottomPad,
        paddingBottom: bottomPad,
        backgroundColor: tokens.canvas,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: tokens.border,
      }}
      className="shrink-0 flex-row items-center px-4"
    >
      {destinations.map(({ id, label, icon: Icon }) => {
        const selected = active === id;
        return (
          <Pressable
            key={id}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            accessibilityLabel={label}
            android_ripple={undefined}
            onPress={() => {
              if (!selected) {
                tickLight();
                onSelect(id);
              }
            }}
            className="h-full flex-1 items-center justify-center active:opacity-70"
          >
            <Icon
              size={20}
              color={selected ? tokens.accent : tokens.inkMuted}
              strokeWidth={selected ? 2.15 : 1.75}
            />
            <Text
              style={{ color: selected ? tokens.ink : tokens.inkMuted }}
              className={`mt-1 text-[11px] tracking-tight ${selected ? "font-grace-bold" : "font-grace-medium"}`}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

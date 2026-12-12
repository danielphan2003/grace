import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { Headphones, LibraryBig, Pin } from "lucide-react-native";
import { Text, View } from "react-native";

import { RowPressable } from "./RowPressable.tsx";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { GraceRootStackParamList } from "../navigation/types.ts";

type PrimaryDestination = "listen" | "library" | "offline";
type PrimaryDestinationNavigation = NativeStackNavigationProp<GraceRootStackParamList>;

export function PrimaryDestinationNav({ active }: { readonly active: PrimaryDestination }) {
  const navigation = useNavigation<PrimaryDestinationNavigation>();
  const { tokens } = useGraceApp();

  const destinations = [
    { id: "listen", label: "Listen", icon: Headphones, route: "Home" },
    { id: "library", label: "Library", icon: LibraryBig, route: "Library" },
    { id: "offline", label: "Offline", icon: Pin, route: "Offline" },
  ] as const;

  return (
    <View className="mx-4 mt-1 flex-row rounded-2xl bg-grouped-card p-1">
      {destinations.map(({ id, label, icon: Icon, route }) => {
        const selected = active === id;
        return (
          <RowPressable
            key={id}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            accessibilityLabel={label}
            haptic="light"
            onPress={() => navigation.navigate(route)}
            className={`h-11 flex-1 flex-row items-center justify-center rounded-xl ${selected ? "bg-canvas" : ""}`}
          >
            <Icon size={16} color={selected ? tokens.accent : tokens.inkMuted} strokeWidth={1.9} />
            <Text
              className={`ml-2 font-grace-medium text-xs ${selected ? "text-ink" : "text-ink-muted"}`}
            >
              {label}
            </Text>
          </RowPressable>
        );
      })}
    </View>
  );
}

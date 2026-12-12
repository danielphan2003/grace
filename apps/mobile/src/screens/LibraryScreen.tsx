import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import {
  ChevronRight,
  Disc3,
  Heart,
  LibraryBig,
  Music2,
  Pin,
  Search,
  Settings,
  Users,
} from "lucide-react-native";
import { ScrollView, Text, View } from "react-native";

import { IconPressable } from "../components/IconPressable.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { PrimaryDestinationNav } from "../components/PrimaryDestinationNav.tsx";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";
import type { GraceRootStackParamList } from "../navigation/types.ts";

type LibraryNavigation = NativeStackNavigationProp<GraceRootStackParamList, "Library">;

export function LibraryScreen() {
  const navigation = useNavigation<LibraryNavigation>();
  const { state, tokens, insets, miniPlayerInset, albums, artists, favoriteTracks, offlineTracks } =
    useGraceApp();

  const rows = [
    {
      label: "Songs",
      detail: `${state.tracks.length.toLocaleString()} songs`,
      icon: Music2,
      onPress: () => navigation.navigate("Home"),
    },
    {
      label: "Albums",
      detail: `${albums.length.toLocaleString()} albums`,
      icon: Disc3,
      onPress: () => navigation.navigate("Albums"),
    },
    {
      label: "Artists",
      detail: `${artists.length.toLocaleString()} artists`,
      icon: Users,
      onPress: () => navigation.navigate("Artists"),
    },
    {
      label: "Favorites",
      detail: `${favoriteTracks.length.toLocaleString()} saved`,
      icon: Heart,
      onPress: () => navigation.navigate("Favorites"),
    },
    {
      label: "Offline",
      detail: `${offlineTracks.length.toLocaleString()} ready without a connection`,
      icon: Pin,
      onPress: () => navigation.navigate("Offline"),
    },
  ] as const;

  return (
    <View style={{ flex: 1, paddingTop: insets.top }} className="bg-canvas">
      <View className="h-14 shrink-0 flex-row items-center justify-between px-4">
        <View className="flex-row items-center" style={{ gap: 10 }}>
          <LibraryBig size={20} color={tokens.accent} strokeWidth={1.9} />
          <Text className="font-grace-bold text-title tracking-tight text-ink">Library</Text>
        </View>
        <View className="flex-row items-center">
          <IconPressable
            accessibilityRole="button"
            accessibilityLabel="Search library"
            haptic="light"
            onPress={() => navigation.navigate("Search")}
            className="h-12 w-12 items-center justify-center"
          >
            <Search size={20} color={tokens.inkSecondary} strokeWidth={1.9} />
          </IconPressable>
          <IconPressable
            accessibilityRole="button"
            accessibilityLabel="Open settings"
            haptic="light"
            onPress={() => navigation.navigate("Settings")}
            className="-mr-2 h-12 w-12 items-center justify-center"
          >
            <Settings size={20} color={tokens.inkSecondary} strokeWidth={1.9} />
          </IconPressable>
        </View>
      </View>

      <PrimaryDestinationNav active="library" />

      <ScrollView
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 20,
          paddingBottom: miniPlayerInset + 24,
        }}
        showsVerticalScrollIndicator={false}
      >
        <Text className="font-grace-bold text-3xl tracking-tight text-ink">
          Find your way back in.
        </Text>
        <Text className="font-grace mt-2 max-w-[320px] text-sm leading-5 text-ink-secondary">
          Your collection stays simple here. Choose a shape of listening, then press play.
        </Text>

        <View className="mt-8 overflow-hidden rounded-3xl bg-grouped-card">
          {rows.map(({ label, detail, icon: Icon, onPress }, index) => (
            <RowPressable
              key={label}
              accessibilityRole="button"
              accessibilityLabel={`${label}, ${detail}`}
              haptic="light"
              onPress={onPress}
              className={`min-h-[76px] flex-row items-center px-4 ${index === 0 ? "" : "border-t border-ink/10"}`}
            >
              <View className="h-11 w-11 items-center justify-center rounded-2xl bg-canvas">
                <Icon size={19} color={tokens.accent} strokeWidth={1.9} />
              </View>
              <View className="ml-3 flex-1">
                <Text className="font-grace-medium text-[15px] text-ink">{label}</Text>
                <Text className="font-grace mt-0.5 text-xs text-ink-muted">{detail}</Text>
              </View>
              <ChevronRight size={18} color={tokens.inkMuted} strokeWidth={1.8} />
            </RowPressable>
          ))}
        </View>

        <View className="mt-8 rounded-3xl bg-elevated px-5 py-5">
          <Text className="font-grace-medium text-sm text-ink">A quieter promise</Text>
          <Text className="font-grace mt-2 text-sm leading-5 text-ink-secondary">
            Grace keeps downloads bounded and lets the music keep playing while you browse.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

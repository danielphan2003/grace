import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { useGraceState } from "../../state/graceStore.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SheetHeader } from "../../ui/SheetHeader.tsx";
import { useTheme } from "../../ui/theme.ts";

export function ListeningStatsSheet(props: { readonly navigation: RootNavigationProp }) {
  const state = useGraceState();
  const theme = useTheme();

  const totalSongs = state.stats?.trackCount ?? state.tracks.length;
  const totalAlbums = state.stats?.albumCount ?? new Set(state.tracks.map((t) => t.album)).size;
  const totalArtists = state.stats?.artistCount ?? new Set(state.tracks.map((t) => t.artist)).size;
  const totalHours = Math.round(
    state.tracks.reduce((sum, t) => sum + Math.max(0, t.durationMs), 0) / 3_600_000,
  );

  const cards = [
    { label: "Songs", value: String(totalSongs) },
    { label: "Albums", value: String(totalAlbums) },
    { label: "Artists", value: String(totalArtists) },
    { label: "Favorites", value: String(state.favoriteIds.size) },
  ];

  return (
    <ScrollPage
      sheet
      gap={14}
      paddingTop={4}
      paddingBottom={18}
      header={<SheetHeader title="Listening stats" onClose={() => props.navigation.goBack()} />}
    >
      <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
        {cards.map((card) => (
          <View
            key={card.label}
            layout={{ width: "48%", padding: 16, gap: 4 }}
            style={{ background: theme.surfaceContainer, cornerRadius: 24 }}
          >
            <Text fontSize={26} fontWeight="bold" color={theme.primary}>
              {card.value}
            </Text>
            <Text fontSize={13} color={theme.muted}>
              {card.label}
            </Text>
          </View>
        ))}
      </View>

      <GroupedSection title="Storage & Runtime">
        <GroupedRow
          icon="headphones"
          title="Library duration"
          detail={
            totalHours > 0 ? `${totalHours} ${totalHours === 1 ? "hour" : "hours"}` : "Under 1 hour"
          }
        />
        <GroupedRow
          icon="offline_pin"
          title="Saved offline"
          detail={`${state.pinnedTrackIds.size} ${state.pinnedTrackIds.size === 1 ? "song" : "songs"}`}
        />
        <GroupedRow
          icon="location_on"
          title="Listening memories"
          detail={String(state.memories.length)}
        />
      </GroupedSection>
    </ScrollPage>
  );
}

import { useEffect, useMemo, useState } from "react";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { CopyableText } from "../../ui/CopyableText.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { MINI_PLAYER_HEIGHT, useTheme } from "../../ui/theme.ts";
import { showNativeMenu, triggerHaptic } from "../../ui/uikit.ts";
import { memoryById, trackById } from "./detailIndexes.ts";

export function MemoryDetailScreen(props: {
  readonly navigation: RootNavigationProp;
  readonly memoryId: string;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const bottomPadding = state.currentTrack ? MINI_PLAYER_HEIGHT + 36 : 28;

  const memory = useMemo(
    () => memoryById(state.memories, props.memoryId),
    [state.memories, props.memoryId],
  );
  const track = useMemo(
    () => (memory ? trackById(state.tracks, memory.trackId) : null),
    [memory, state.tracks],
  );
  const [loadedMemoryId, setLoadedMemoryId] = useState<string | null>(null);
  const needsFetch = !memory && state.connected && loadedMemoryId !== props.memoryId;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- refreshes memories when a notification deep link opens before the latest server sync arrives
  useEffect(() => {
    if (!needsFetch) return;
    let cancelled = false;
    void store.loadMemories().finally(() => {
      if (!cancelled) setLoadedMemoryId(props.memoryId);
    });
    return () => {
      cancelled = true;
    };
  }, [needsFetch, props.memoryId, store]);

  if (!memory) {
    return (
      <ScrollPage paddingBottom={bottomPadding}>
        <Text fontSize={15} color={theme.muted}>
          {needsFetch ? "Loading memory..." : "Memory not found."}
        </Text>
      </ScrollPage>
    );
  }

  return (
    <ScrollPage gap={18} paddingBottom={bottomPadding}>
      <GroupedSection>
        <View layout={{ padding: 18, gap: 14, alignItems: "center" }}>
          <RemoteImage
            url={track ? store.getCoverUrlForTrack(track, 256) : null}
            authHeader={track ? store.getAuthHeaderForTrack(track) : null}
            album={track?.album ?? ""}
            artist={memory.recognizedArtist}
            title={memory.recognizedTitle}
            size={156}
            cornerRadius={20}
          />
          <View layout={{ alignSelf: "stretch", alignItems: "center", gap: 4 }}>
            <CopyableText
              fontSize={20}
              fontWeight="bold"
              color={theme.foreground}
              textAlign="center"
              numberOfLines={0}
            >
              {memory.recognizedTitle}
            </CopyableText>
            <CopyableText fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
              {memory.recognizedArtist}
            </CopyableText>
          </View>

          {memory.placeLabel ? (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <MaterialIcon name="location_on" size={18} color={theme.primary} />
              <Text fontSize={14} fontWeight="semibold" color={theme.primary}>
                {memory.placeLabel}
              </Text>
            </View>
          ) : null}

          {memory.note ? (
            <Text
              fontSize={15}
              lineHeight={22}
              color={theme.foreground}
              textAlign="center"
              numberOfLines={0}
            >
              {memory.note}
            </Text>
          ) : null}
        </View>
      </GroupedSection>

      <View layout={{ gap: 10 }}>
        {track ? (
          <M3Button
            variant="filled"
            label="Play song"
            icon="play_arrow"
            onPress={() => {
              triggerHaptic("impact");
              void store.playQueue([track], 0);
            }}
          />
        ) : null}
        <M3Button
          variant="tonal"
          label="Find song"
          icon="search"
          contentDescription="Search for this song"
          onPress={() => {
            triggerHaptic("selection");
            props.navigation.navigate("Search", {
              initialQuery: `${memory.recognizedTitle} ${memory.recognizedArtist}`.trim(),
            });
          }}
        />
        <M3Button
          variant="outlined"
          label="Delete memory"
          icon="delete_outline"
          onPress={() => {
            showNativeMenu(
              "Delete this memory?",
              [
                {
                  id: "delete",
                  title: "Delete memory",
                  subtitle: "This cannot be undone",
                  icon: "delete_outline",
                  destructive: true,
                },
              ],
              (actionId) => {
                if (actionId === "delete") {
                  triggerHaptic("impact");
                  void store.deleteMemory(memory.id).finally(() => {
                    props.navigation.goBack();
                  });
                }
              },
            );
          }}
        />
      </View>
    </ScrollPage>
  );
}

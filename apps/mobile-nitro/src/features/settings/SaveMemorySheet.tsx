import { useMemo, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";

export function SaveMemorySheet(props: {
  readonly navigation: RootNavigationProp;
  readonly trackId: string;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const authHeader = store.api.getAuthHeader();

  const track = useMemo(
    () =>
      state.tracks.find((t) => t.id === props.trackId) ??
      (state.currentTrack?.id === props.trackId ? state.currentTrack : null),
    [state.tracks, state.currentTrack, props.trackId],
  );

  const [place, setPlace] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

  if (!track) {
    return (
      <ScrollPage>
        <Text fontSize={15} color={theme.muted}>
          Track not found.
        </Text>
      </ScrollPage>
    );
  }

  return (
    <ScrollPage gap={18} paddingTop={6} paddingBottom={28}>
      <GroupedSection>
        <View layout={{ flexDirection: "row", alignItems: "center", padding: 14, gap: 12 }}>
          <RemoteImage
            url={store.getTrackCoverUrl(track, 128)}
            authHeader={authHeader}
            album={track.album}
            artist={track.artist}
            title={track.title}
            size={52}
            cornerRadius={12}
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text fontSize={16} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
              {track.title}
            </Text>
            <Text fontSize={13} color={theme.muted} numberOfLines={1}>
              {track.artist}
            </Text>
          </View>
        </View>
      </GroupedSection>

      <GroupedSection title="Memory details">
        <View layout={{ padding: 16, gap: 12 }}>
          <TextInput
            defaultValue={place}
            onTextChanged={(change) => setPlace(change.text)}
            placeholder="Where are you listening?"
            layout={{ height: 48, paddingHorizontal: 14 }}
            style={{ background: theme.surfaceContainerLowest, cornerRadius: 16 }}
          />
          <TextInput
            defaultValue={note}
            onTextChanged={(change) => setNote(change.text)}
            placeholder="Add a note about this moment..."
            multiline
            layout={{ height: 84, paddingHorizontal: 14, paddingVertical: 10 }}
            style={{ background: theme.surfaceContainerLowest, cornerRadius: 16 }}
          />
        </View>
      </GroupedSection>

      <M3Button
        variant="filled"
        label={saving ? "Saving..." : "Save listening memory"}
        icon="bookmark_add"
        enabled={!saving}
        onPress={() => {
          setSaving(true);
          triggerHaptic("confirm");
          void store.saveMemory(track, place.trim(), note.trim()).finally(() => {
            setSaving(false);
            props.navigation.goBack();
          });
        }}
      />
    </ScrollPage>
  );
}

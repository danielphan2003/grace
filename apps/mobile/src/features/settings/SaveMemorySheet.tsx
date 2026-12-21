import { useMemo, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SheetHeader } from "../../ui/SheetHeader.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, triggerHaptic } from "../../ui/uikit.ts";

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
  const [error, setError] = useState<string | null>(null);

  if (!track) {
    return (
      <ScrollPage
        sheet
        header={<SheetHeader title="Save memory" onClose={() => props.navigation.goBack()} />}
      >
        <Text fontSize={15} color={theme.muted}>
          Track not found.
        </Text>
      </ScrollPage>
    );
  }

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    dismissKeyboard();
    try {
      const ok = await store.saveMemory(track, place.trim(), note.trim());
      if (ok) {
        triggerHaptic("confirm");
        props.navigation.goBack();
      } else {
        triggerHaptic("reject");
        setError("Could not save memory. Check your connection and try again.");
      }
    } catch {
      triggerHaptic("reject");
      setError("Could not save memory. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollPage
      sheet
      gap={14}
      paddingTop={4}
      paddingBottom={20}
      header={<SheetHeader title="Save memory" onClose={() => props.navigation.goBack()} />}
    >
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
            onTextChanged={(change) => {
              setPlace(change.text);
              if (error) setError(null);
            }}
            placeholder="Where are you listening?"
            layout={{ height: 48, paddingHorizontal: 14 }}
            style={{ background: theme.surfaceContainerLowest, cornerRadius: 16 }}
          />
          <TextInput
            defaultValue={note}
            onTextChanged={(change) => {
              setNote(change.text);
              if (error) setError(null);
            }}
            placeholder="Add a note about this moment..."
            multiline
            layout={{ height: 84, paddingHorizontal: 14, paddingVertical: 10 }}
            style={{ background: theme.surfaceContainerLowest, cornerRadius: 16 }}
          />
        </View>
      </GroupedSection>

      {error ? (
        <View
          layout={{ padding: 14 }}
          style={{ background: theme.errorContainer, cornerRadius: 20 }}
        >
          <Text fontSize={14} color={theme.onErrorContainer} numberOfLines={0}>
            {error}
          </Text>
        </View>
      ) : null}

      <M3Button
        variant="filled"
        label={saving ? "Saving..." : "Save listening memory"}
        icon="bookmark_add"
        enabled={!saving}
        onPress={() => void handleSave()}
      />
    </ScrollPage>
  );
}

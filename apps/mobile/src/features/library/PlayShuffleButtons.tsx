import type { Track } from "@grace/contracts";
import { View } from "nitro-ui-renderer";
import { getGraceStore } from "../../state/graceStore.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { triggerHaptic } from "../../ui/uikit.ts";

export function PlayShuffleButtons(props: {
  readonly tracks: ReadonlyArray<Track>;
  readonly shuffleTitle: string;
  readonly shuffleContentDescription: string;
  readonly playContentDescription?: string;
  readonly fillWidth?: boolean;
}) {
  const store = getGraceStore();
  const enabled = props.tracks.length > 0;
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: 12,
        ...(props.fillWidth ? { width: "100%" } : {}),
      }}
    >
      <M3Button
        variant="filled"
        label="Play"
        icon="play_arrow"
        contentDescription={props.playContentDescription}
        enabled={enabled}
        onPress={() => {
          triggerHaptic("impact");
          void store.playQueue(props.tracks, 0);
        }}
        layout={{ flex: 1 }}
      />
      <M3Button
        variant="tonal"
        label="Shuffle"
        icon="shuffle"
        contentDescription={props.shuffleContentDescription}
        enabled={enabled}
        onPress={() => {
          triggerHaptic("selection");
          store.playShuffledQueue(props.tracks, props.shuffleTitle, true);
        }}
        onLongPress={() => {
          store.playShuffledQueue(props.tracks, props.shuffleTitle, true, {
            ignoreTiering: true,
          });
        }}
        layout={{ flex: 1 }}
      />
    </View>
  );
}

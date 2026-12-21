import { memo } from "react";
import { Text, View } from "nitro-ui-renderer";
import { getGraceStore } from "../../state/graceStore.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import type { AlbumSummary } from "./libraryList.logic.ts";

export const AlbumCard = memo(function AlbumCard(props: {
  readonly album: AlbumSummary;
  readonly authHeader: string | null;
  readonly onPress: () => void;
}) {
  const store = getGraceStore();
  const theme = useTheme();
  const { album } = props;
  const coverUrl = store.getTrackCoverUrl(album.seed, 256);

  return (
    <Pressable
      onPress={() => {
        triggerHaptic("selection");
        props.onPress();
      }}
      layout={{
        flex: 1,
        padding: 10,
        gap: 10,
      }}
      style={{
        background: theme.surfaceContainerLow,
        cornerRadius: 22,
      }}
    >
      <View layout={{ width: "100%", aspectRatio: 1, overflow: "hidden" }}>
        <RemoteImage
          url={coverUrl}
          authHeader={props.authHeader}
          album={album.album}
          artist={album.artist}
          title={album.seed.title}
          size={164}
          cornerRadius={16}
          layout={{ width: "100%", height: "100%" }}
        />
      </View>
      <View layout={{ gap: 2, paddingHorizontal: 2 }}>
        <Text fontSize={14} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
          {album.album}
        </Text>
        <Text fontSize={12} color={theme.muted} numberOfLines={1}>
          {`${album.artist} · ${album.trackCount} ${album.trackCount === 1 ? "song" : "songs"}`}
        </Text>
      </View>
    </Pressable>
  );
});

import { memo } from "react";
import { SharedElement } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { getGraceStore } from "../../state/graceStore.ts";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, triggerHaptic } from "../../ui/uikit.ts";
import { type AlbumSummary, buildAlbumSharedKey } from "./libraryList.logic.ts";

export const AlbumCard = memo(function AlbumCard(props: {
  readonly album: AlbumSummary;
  readonly onPress: () => void;
}) {
  const store = getGraceStore();
  const theme = useTheme();
  const { album } = props;
  const coverUrl = store.getCoverUrlForTrack(album.seed, 256);
  const authHeader = store.getAuthHeaderForTrack(album.seed);
  const sharedKey = buildAlbumSharedKey(album.album, album.artist);

  return (
    <Pressable
      onPress={() => {
        triggerHaptic("selection");
        props.onPress();
      }}
      onLongPress={() => {
        if (!album.album.trim()) return;
        triggerHaptic("confirm");
        copyText(album.album);
      }}
      layout={{
        flex: 1,
        gap: 8,
      }}
      style={{
        cornerRadius: 16,
      }}
    >
      <SharedElement id={sharedKey} layout={{ width: "100%", aspectRatio: 1, overflow: "hidden" }}>
        <RemoteImage
          url={coverUrl}
          authHeader={authHeader}
          album={album.album}
          artist={album.artist}
          title={album.seed.title}
          size={172}
          cornerRadius={14}
          borderColor={colorWithAlpha(theme.foreground, theme.dark ? 0.1 : 0.08)}
          layout={{ width: "100%", height: "100%" }}
        />
      </SharedElement>
      <View layout={{ gap: 1, paddingHorizontal: 2 }}>
        <Text fontSize={14} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
          {album.album}
        </Text>
        <Text fontSize={12} color={theme.muted} numberOfLines={1}>
          {album.artist}
        </Text>
      </View>
    </Pressable>
  );
});

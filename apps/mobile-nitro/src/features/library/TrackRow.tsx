import { memo } from "react";
import type { Track } from "@grace/contracts";
import { Text, View } from "nitro-ui-renderer";
import { getGraceStore } from "../../state/graceStore.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showNativeMenu, triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";
import { buildTrackMenuActions } from "./libraryList.logic.ts";

export const TrackRow = memo(function TrackRow(props: {
  readonly track: Track;
  readonly authHeader: string | null;
  readonly isActive: boolean;
  readonly isFavorite: boolean;
  readonly isPinned: boolean;
  readonly showTrackNumber?: number;
  readonly onPress: () => void;
  readonly onOpenAlbum?: () => void;
  readonly onOpenArtist?: () => void;
  readonly onSaveMemory?: () => void;
}) {
  const store = getGraceStore();
  const theme = useTheme();
  const { track, isActive, isFavorite, isPinned } = props;
  const coverUrl = store.getTrackCoverUrl(track, 128);

  const openMenu = () => {
    const actions = buildTrackMenuActions({
      isFavorite,
      isPinned,
      hasAlbum: Boolean(props.onOpenAlbum && track.album.trim()),
      hasArtist: Boolean(props.onOpenArtist && track.artist.trim()),
      includeQueueActions: true,
    });
    showNativeMenu(track.title, actions, (actionId) => {
      if (actionId === "play_next") store.playNext(track);
      else if (actionId === "add_queue") store.addToQueue(track);
      else if (actionId === "favorite") void store.toggleFavorite(track.id);
      else if (actionId === "pin") void store.togglePinTrack(track);
      else if (actionId === "radio") void store.startSonicRadio(track);
      else if (actionId === "memory") props.onSaveMemory?.();
      else if (actionId === "album") props.onOpenAlbum?.();
      else if (actionId === "artist") props.onOpenArtist?.();
    });
  };

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        marginHorizontal: 8,
        marginVertical: 2,
        paddingLeft: 8,
        paddingRight: 4,
        paddingVertical: 3,
      }}
      style={{
        background: isActive ? theme.secondaryContainer : undefined,
        cornerRadius: 18,
      }}
    >
      <Pressable
        onPress={() => {
          triggerHaptic("selection");
          props.onPress();
        }}
        onLongPress={() => {
          triggerHaptic("impact");
          openMenu();
        }}
        layout={{
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingHorizontal: 4,
          paddingVertical: 4,
        }}
        style={{
          cornerRadius: 14,
        }}
      >
        {props.showTrackNumber !== undefined ? (
          <View layout={{ width: 28, alignItems: "center", justifyContent: "center" }}>
            {isActive ? (
              <MaterialIcon name="graphic_eq" size={18} color={theme.onSecondaryContainer} />
            ) : (
              <Text fontSize={14} fontWeight="medium" color={theme.muted}>
                {String(props.showTrackNumber)}
              </Text>
            )}
          </View>
        ) : (
          <RemoteImage
            url={coverUrl}
            authHeader={props.authHeader}
            album={track.album}
            artist={track.artist}
            title={track.title}
            size={50}
            cornerRadius={12}
          />
        )}

        <View layout={{ flex: 1, gap: 2 }}>
          <Text
            fontSize={15}
            fontWeight={isActive ? "bold" : "semibold"}
            color={isActive ? theme.onSecondaryContainer : theme.foreground}
            numberOfLines={1}
          >
            {track.title}
          </Text>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {isPinned ? (
              <MaterialIcon
                name="offline_pin"
                size={13}
                color={isActive ? theme.onSecondaryContainer : theme.primary}
              />
            ) : null}
            <Text
              fontSize={13}
              color={isActive ? theme.onSecondaryContainer : theme.muted}
              numberOfLines={1}
              layout={{ flex: 1 }}
            >
              {`${track.artist} · ${formatClock(track.durationMs)}`}
            </Text>
          </View>
        </View>
      </Pressable>

      <M3Button
        variant="icon"
        icon={isFavorite ? "favorite" : "favorite_border"}
        checked={isFavorite}
        checkable
        iconSize={20}
        contentDescription={isFavorite ? "Unfavorite" : "Favorite"}
        onPress={() => {
          triggerHaptic("selection");
          void store.toggleFavorite(track.id);
        }}
      />
      <M3Button
        variant="icon"
        icon="more_horiz"
        iconSize={20}
        contentDescription="Track options"
        onPress={openMenu}
      />
    </View>
  );
});

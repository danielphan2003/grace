import { memo } from "react";
import { isOnDemandTrackId } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { Text, View } from "nitro-ui-renderer";
import { getGraceStore } from "../../state/graceStore.ts";
import { FavoriteHeartButton } from "../../ui/FavoriteHeartButton.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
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
  readonly isPlaying?: boolean;
  readonly isFavorite: boolean;
  readonly isPinned: boolean;
  readonly isPinning?: boolean;
  readonly showTrackNumber?: number;
  readonly onPress: () => void;
  readonly onOpenAlbum?: () => void;
  readonly onOpenArtist?: () => void;
  readonly onSaveMemory?: () => void;
  readonly onOpenAudioSource?: () => void;
}) {
  const store = getGraceStore();
  const theme = useTheme();
  const { track, isActive, isPlaying = false, isFavorite, isPinned, isPinning = false } = props;
  const coverUrl = store.getTrackCoverUrl(track, 128);

  const openMenu = () => {
    const actions = buildTrackMenuActions({
      isFavorite,
      isPinned,
      hasAlbum: Boolean(props.onOpenAlbum && track.album.trim()),
      hasArtist: Boolean(props.onOpenArtist && track.artist.trim()),
      includeQueueActions: true,
      isOnDemand: Boolean(props.onOpenAudioSource && isOnDemandTrackId(track.id)),
    });
    showNativeMenu(track.title, actions, (actionId) => {
      if (actionId === "play_next") store.playNext(track);
      else if (actionId === "add_queue") store.addToQueue(track);
      else if (actionId === "favorite") void store.toggleFavorite(track.id);
      else if (actionId === "pin") void store.togglePinTrack(track);
      else if (actionId === "audio_source") {
        void store.loadOnDemandCandidates(track);
        props.onOpenAudioSource?.();
      } else if (actionId === "radio") void store.startSonicRadio(track);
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
        marginHorizontal: 10,
        marginVertical: 2,
        paddingLeft: 10,
        paddingRight: 2,
        minHeight: 68,
      }}
      style={{
        background: isActive
          ? colorWithAlpha(theme.secondaryContainer, theme.dark ? 0.44 : 0.56)
          : undefined,
        cornerRadius: 16,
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
          paddingRight: 6,
          paddingVertical: 8,
          minHeight: 60,
        }}
        style={{
          cornerRadius: 14,
        }}
      >
        {props.showTrackNumber !== undefined ? (
          <View layout={{ width: 28, alignItems: "center", justifyContent: "center" }}>
            {isActive ? (
              <MaterialIcon name="graphic_eq" size={18} color={theme.primary} />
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
            size={48}
            cornerRadius={10}
          />
        )}

        <View layout={{ flex: 1, gap: 2 }}>
          <Text
            fontSize={15}
            fontWeight="bold"
            color={isActive ? theme.primary : theme.foreground}
            numberOfLines={1}
          >
            {track.title}
          </Text>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            {isActive && isPlaying && props.showTrackNumber === undefined ? (
              <MaterialIcon name="graphic_eq" size={15} color={theme.primary} />
            ) : null}
            {isPinning ? (
              <MaterialIcon name="downloading" size={14} color={theme.primary} />
            ) : isPinned ? (
              <MaterialIcon name="offline_pin" size={14} color={theme.primary} />
            ) : null}
            <Text fontSize={13} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
              {track.artist}
            </Text>
          </View>
        </View>

        <Text fontSize={12} color={theme.muted} numberOfLines={1}>
          {formatClock(track.durationMs)}
        </Text>
      </Pressable>

      <FavoriteHeartButton
        favorite={isFavorite}
        label={isFavorite ? `Remove ${track.title} from favorites` : `Favorite ${track.title}`}
        onPress={() => {
          triggerHaptic("selection");
          void store.toggleFavorite(track.id);
        }}
      />
      <M3Button
        variant="icon"
        icon="more_horiz"
        iconSize={20}
        contentDescription={`Options for ${track.title}`}
        onPress={openMenu}
      />
    </View>
  );
});

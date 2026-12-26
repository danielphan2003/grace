import { memo, useMemo } from "react";
import { isOnDemandTrackId, LOCAL_ENVIRONMENT_ID } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { Text, View } from "nitro-ui-renderer";
import { getGraceStore } from "../../state/graceStore.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { FavoriteHeartButton } from "../../ui/FavoriteHeartButton.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { SwipeActions, type SwipeActionSpec } from "../../ui/SwipeActions.tsx";
import { useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";
import { buildTrackMenuActions } from "./libraryList.logic.ts";

export const TrackRow = memo(function TrackRow(props: {
  readonly track: Track;
  readonly isActive: boolean;
  readonly isPlaying?: boolean;
  readonly isFavorite: boolean;
  readonly isPinned: boolean;
  readonly isPinning?: boolean;
  readonly isUnavailable?: boolean;
  readonly showTrackNumber?: number;
  readonly subtitleOverride?: string | null;
  readonly onPress: () => void;
  readonly onOpenAlbum?: () => void;
  readonly onOpenArtist?: () => void;
  readonly onSaveMemory?: () => void;
  readonly onOpenAudioSource?: () => void;
  readonly onRefetchMetadata?: () => void;
}) {
  const store = getGraceStore();
  const theme = useTheme();
  const {
    track,
    isActive,
    isPlaying = false,
    isFavorite,
    isPinned,
    isPinning = false,
    isUnavailable = false,
  } = props;
  const coverUrl = store.getCoverUrlForTrack(track, 128);
  const trackAuthHeader = store.getAuthHeaderForTrack(track);
  const favoriteLabel = isFavorite
    ? `Remove ${track.title} from favorites`
    : `Favorite ${track.title}`;

  const getMenuActions = () => {
    const snap = store.getSnapshot();
    const origin = store.getTrackOrigin(track.id);
    const isLocal = origin.environmentId === LOCAL_ENVIRONMENT_ID;
    return buildTrackMenuActions({
      isFavorite,
      isPinned,
      hasAlbum: Boolean(props.onOpenAlbum && track.album.trim()),
      hasArtist: Boolean(props.onOpenArtist && track.artist.trim()),
      includeQueueActions: true,
      isOnDemand: Boolean(props.onOpenAudioSource && isOnDemandTrackId(origin.rawTrackId)),
      isLocal,
      canMemory: snap.connected,
      canRefetchMetadata: Boolean(props.onRefetchMetadata && !isLocal && snap.connected),
    });
  };

  const handleMenuAction = (actionId: string) => {
    if (actionId === "play_next") store.playNext(track);
    else if (actionId === "add_queue") store.addToQueue(track);
    else if (actionId === "favorite") void store.toggleFavorite(track.id);
    else if (actionId === "pin") void store.togglePinTrack(track);
    else if (actionId === "audio_source") {
      void store.loadOnDemandCandidates(track);
      props.onOpenAudioSource?.();
    } else if (actionId === "refetch_metadata") props.onRefetchMetadata?.();
    else if (actionId === "memory") props.onSaveMemory?.();
    else if (actionId === "album") props.onOpenAlbum?.();
    else if (actionId === "artist") props.onOpenArtist?.();
  };

  const swipeActions = useMemo(
    (): ReadonlyArray<SwipeActionSpec> => [
      {
        id: "favorite",
        title: isFavorite ? "Unfavorite" : "Favorite",
        accessibilityLabel: favoriteLabel,
        icon: isFavorite ? "favorite_border" : "favorite",
        tone: isFavorite ? "secondary" : "tertiary",
        fullSwipe: "close",
      },
      {
        id: "play_next",
        title: "Play next",
        accessibilityLabel: `Play ${track.title} next`,
        icon: "playlist_play",
        tone: "primary",
        fullSwipe: "close",
      },
    ],
    [favoriteLabel, isFavorite, track.title],
  );

  const handleSwipeAction = (actionId: string) => {
    if (actionId === "favorite") {
      void store.toggleFavorite(track.id);
    } else if (actionId === "play_next") {
      store.playNext(track);
    }
  };

  return (
    <SwipeActions actions={swipeActions} resetKey={track.id} compact onAction={handleSwipeAction}>
      <ContextMenu title={track.title} items={getMenuActions} onSelect={handleMenuAction}>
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
            ...(isUnavailable ? { opacity: 0.55 } : {}),
          }}
        >
          <Pressable
            onPress={() => {
              triggerHaptic("selection");
              props.onPress();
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
                authHeader={trackAuthHeader}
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
              {(() => {
                const subtitleText =
                  props.subtitleOverride !== undefined ? props.subtitleOverride : track.artist;
                const hasEq = isActive && isPlaying && props.showTrackNumber === undefined;
                const hasStatusIcon = isUnavailable || isPinning || isPinned;
                if (subtitleText === null && !hasEq && !hasStatusIcon) return null;
                return (
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                    {hasEq ? (
                      <MaterialIcon name="graphic_eq" size={15} color={theme.primary} />
                    ) : null}
                    {isUnavailable ? (
                      <MaterialIcon name="cloud_off" size={14} color={theme.muted} />
                    ) : isPinning ? (
                      <MaterialIcon name="downloading" size={14} color={theme.primary} />
                    ) : isPinned ? (
                      <MaterialIcon name="offline_pin" size={14} color={theme.primary} />
                    ) : null}
                    {subtitleText !== null ? (
                      <Text
                        fontSize={13}
                        color={theme.muted}
                        numberOfLines={1}
                        layout={{ flex: 1 }}
                      >
                        {subtitleText}
                      </Text>
                    ) : null}
                  </View>
                );
              })()}
            </View>

            <Text fontSize={12} color={theme.muted} numberOfLines={1}>
              {formatClock(track.durationMs)}
            </Text>
          </Pressable>

          <FavoriteHeartButton
            favorite={isFavorite}
            label={favoriteLabel}
            onPress={() => {
              triggerHaptic("selection");
              void store.toggleFavorite(track.id);
            }}
          />
        </View>
      </ContextMenu>
    </SwipeActions>
  );
});

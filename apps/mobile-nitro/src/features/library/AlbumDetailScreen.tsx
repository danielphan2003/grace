import { useMemo } from "react";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { MINI_PLAYER_HEIGHT, useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";
import { TrackRow } from "./TrackRow.tsx";

export function AlbumDetailScreen(props: {
  readonly navigation: RootNavigationProp;
  readonly album: string;
  readonly artist: string;
  readonly seedTrackId: string;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const authHeader = store.api.getAuthHeader();

  const albumTracks = useMemo(() => {
    const key = props.album.trim().toLowerCase();
    return state.tracks
      .filter((t) => (t.album.trim() || "Singles").toLowerCase() === key)
      .toSorted((a, b) => (a.trackNumber ?? 999) - (b.trackNumber ?? 999));
  }, [state.tracks, props.album]);

  const seed = useMemo(
    () => state.tracks.find((t) => t.id === props.seedTrackId) ?? albumTracks[0] ?? null,
    [state.tracks, props.seedTrackId, albumTracks],
  );

  const totalMs = useMemo(
    () => albumTracks.reduce((sum, t) => sum + Math.max(0, t.durationMs), 0),
    [albumTracks],
  );

  const bottomPadding = state.currentTrack ? MINI_PLAYER_HEIGHT + 36 : 24;

  return (
    <ScrollPage paddingHorizontal={0} paddingBottom={bottomPadding} gap={16}>
      <View layout={{ alignItems: "center", paddingHorizontal: 24, paddingTop: 12, gap: 14 }}>
        <RemoteImage
          url={seed ? store.getTrackCoverUrl(seed, 512) : null}
          authHeader={authHeader}
          album={props.album}
          artist={props.artist}
          title={seed?.title ?? props.album}
          size={220}
          cornerRadius={24}
          borderColor={theme.separator}
        />
        <View layout={{ alignItems: "center", gap: 4 }}>
          <Text
            fontSize={22}
            fontWeight="bold"
            color={theme.foreground}
            textAlign="center"
            numberOfLines={2}
          >
            {props.album}
          </Text>
          <Text fontSize={15} color={theme.muted} textAlign="center" numberOfLines={1}>
            {`${props.artist} · ${albumTracks.length} ${albumTracks.length === 1 ? "song" : "songs"} · ${formatClock(totalMs)}`}
          </Text>
        </View>

        <View layout={{ flexDirection: "row", gap: 12, width: "100%" }}>
          <M3Button
            variant="filled"
            label="Play"
            icon="play_arrow"
            enabled={albumTracks.length > 0}
            onPress={() => {
              triggerHaptic("impact");
              void store.playQueue(albumTracks, 0);
            }}
            layout={{ flex: 1 }}
          />
          <M3Button
            variant="tonal"
            label="Shuffle"
            icon="shuffle"
            enabled={albumTracks.length > 0}
            onPress={() => {
              triggerHaptic("selection");
              if (!state.shuffle) store.toggleShuffle();
              void store.playQueue(albumTracks, 0);
            }}
            layout={{ flex: 1 }}
          />
        </View>
      </View>

      <View layout={{ gap: 2 }}>
        {albumTracks.map((track, idx) => (
          <TrackRow
            key={track.id}
            track={track}
            authHeader={authHeader}
            isActive={state.currentTrack?.id === track.id}
            isFavorite={state.favoriteIds.has(track.id)}
            isPinned={state.pinnedTrackIds.has(track.id)}
            showTrackNumber={track.trackNumber ?? idx + 1}
            onPress={() => {
              void store.playQueue(albumTracks, idx);
            }}
            onOpenArtist={() => props.navigation.navigate("ArtistDetail", { artist: track.artist })}
            onSaveMemory={() => props.navigation.navigate("SaveMemory", { trackId: track.id })}
          />
        ))}
      </View>
    </ScrollPage>
  );
}

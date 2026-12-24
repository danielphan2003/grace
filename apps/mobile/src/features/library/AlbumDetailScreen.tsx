import { useMemo } from "react";
import { SharedElement } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { MINI_PLAYER_HEIGHT, useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";
import { buildAlbumSharedKey } from "./libraryList.logic.ts";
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

  const bottomPadding = state.currentTrack ? MINI_PLAYER_HEIGHT + 36 : 28;
  const sharedKey = buildAlbumSharedKey(props.album, props.artist);

  return (
    <ScrollPage paddingHorizontal={0} paddingBottom={bottomPadding} gap={16}>
      <View layout={{ alignItems: "center", paddingHorizontal: 24, paddingTop: 12, gap: 14 }}>
        <SharedElement id={sharedKey} layout={{ width: 220, height: 220, overflow: "hidden" }}>
          <RemoteImage
            url={seed ? store.getCoverUrlForTrack(seed, 512) : null}
            authHeader={seed ? store.getAuthHeaderForTrack(seed) : null}
            album={props.album}
            artist={props.artist}
            title={seed?.title ?? props.album}
            size={220}
            cornerRadius={24}
            borderColor={theme.separator}
            layout={{ width: 220, height: 220 }}
          />
        </SharedElement>
        <View layout={{ alignItems: "center", gap: 4 }}>
          <Pressable
            disabled={!props.artist.trim()}
            onPress={() => {
              triggerHaptic("selection");
              props.navigation.navigate("ArtistDetail", { artist: props.artist });
            }}
            layout={{
              paddingHorizontal: 14,
              paddingVertical: 10,
              minHeight: 48,
              justifyContent: "center",
            }}
            style={{ cornerRadius: 16 }}
          >
            <Text fontSize={16} fontWeight="semibold" color={theme.primary} textAlign="center">
              {props.artist}
            </Text>
          </Pressable>
          <Text fontSize={13} color={theme.muted} textAlign="center" numberOfLines={1}>
            {`${albumTracks.length} ${albumTracks.length === 1 ? "song" : "songs"} · ${formatClock(totalMs)}`}
          </Text>
        </View>

        <View layout={{ flexDirection: "row", gap: 12, width: "100%" }}>
          <M3Button
            variant="filled"
            label="Play"
            icon="play_arrow"
            contentDescription="Play album"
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
            contentDescription="Shuffle album. Long press to ignore tiering"
            enabled={albumTracks.length > 0}
            onPress={() => {
              triggerHaptic("selection");
              store.playShuffledQueue(albumTracks, props.album.trim() || "Album", true);
            }}
            onLongPress={() => {
              store.playShuffledQueue(albumTracks, props.album.trim() || "Album", true, {
                ignoreTiering: true,
              });
            }}
            layout={{ flex: 1 }}
          />
        </View>
      </View>

      {albumTracks.length === 0 ? (
        <View layout={{ paddingHorizontal: 24, paddingVertical: 32, alignItems: "center" }}>
          <Text fontSize={15} color={theme.muted} textAlign="center">
            No songs from this album are in your library.
          </Text>
        </View>
      ) : (
        <View layout={{ gap: 2 }}>
          {albumTracks.map((track, idx) => (
            <TrackRow
              key={track.id}
              track={track}
              isActive={state.currentTrack?.id === track.id}
              isPlaying={state.currentTrack?.id === track.id && state.audio.isPlaying}
              isFavorite={state.favoriteIds.has(track.id)}
              isPinned={state.pinnedTrackIds.has(track.id)}
              isPinning={state.pinningTrackIds.has(track.id)}
              isUnavailable={state.unavailableTrackIds.has(track.id)}
              showTrackNumber={track.trackNumber ?? idx + 1}
              onPress={() => {
                void store.playQueue(albumTracks, idx);
              }}
              onOpenArtist={() =>
                props.navigation.navigate("ArtistDetail", { artist: track.artist })
              }
              onSaveMemory={() => props.navigation.navigate("SaveMemory", { trackId: track.id })}
              onRefetchMetadata={() =>
                props.navigation.navigate("RefetchMetadata", { trackId: track.id })
              }
            />
          ))}
        </View>
      )}
    </ScrollPage>
  );
}

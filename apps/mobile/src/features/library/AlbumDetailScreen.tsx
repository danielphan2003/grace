import { useMemo } from "react";
import { SharedElement } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { MINI_PLAYER_HEIGHT, useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";
import { albumTracksFor, trackById } from "./detailIndexes.ts";
import {
  buildAlbumSharedKey,
  formatSongCount,
  totalDurationMs,
  trackRowFlags,
} from "./libraryList.logic.ts";
import { PlayShuffleButtons } from "./PlayShuffleButtons.tsx";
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
    return albumTracksFor(state.tracks, props.album, props.artist).toSorted(
      (a, b) => (a.trackNumber ?? 999) - (b.trackNumber ?? 999),
    );
  }, [state.tracks, props.album, props.artist]);

  const seed = useMemo(
    () => trackById(state.tracks, props.seedTrackId) ?? albumTracks[0] ?? null,
    [state.tracks, props.seedTrackId, albumTracks],
  );

  const totalMs = useMemo(() => totalDurationMs(albumTracks), [albumTracks]);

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
            {`${formatSongCount(albumTracks.length)} · ${formatClock(totalMs)}`}
          </Text>
        </View>

        <PlayShuffleButtons
          tracks={albumTracks}
          shuffleTitle={props.album.trim() || "Album"}
          shuffleContentDescription="Shuffle album. Long press to ignore tiering"
          playContentDescription="Play album"
          fillWidth
        />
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
              {...trackRowFlags(state, track.id)}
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

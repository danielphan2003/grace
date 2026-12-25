import { useMemo } from "react";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { CONTENT_GUTTER, MINI_PLAYER_HEIGHT, useTheme } from "../../ui/theme.ts";
import { AlbumPairRow } from "./AlbumPairRow.tsx";
import {
  albumDetailParams,
  chunkPairs,
  formatAlbumCount,
  formatSongCount,
  groupAlbums,
  trackRowFlags,
} from "./libraryList.logic.ts";
import { PlayShuffleButtons } from "./PlayShuffleButtons.tsx";
import { TrackRow } from "./TrackRow.tsx";

export function ArtistDetailScreen(props: {
  readonly navigation: RootNavigationProp;
  readonly artist: string;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();

  const artistTracks = useMemo(() => {
    const key = props.artist.trim().toLowerCase();
    return state.tracks.filter((t) => t.artist.trim().toLowerCase() === key);
  }, [state.tracks, props.artist]);

  const artistAlbums = useMemo(() => groupAlbums(artistTracks, "", "Newest"), [artistTracks]);
  const albumPairs = useMemo(() => chunkPairs(artistAlbums), [artistAlbums]);
  const bottomPadding = state.currentTrack ? MINI_PLAYER_HEIGHT + 36 : 24;

  return (
    <ScrollPage paddingHorizontal={0} paddingBottom={bottomPadding} gap={18}>
      <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingTop: 12, gap: 12 }}>
        <View layout={{ gap: 4 }}>
          <Text fontSize={26} fontWeight="bold" color={theme.foreground} numberOfLines={2}>
            {props.artist}
          </Text>
          <Text fontSize={14} color={theme.muted}>
            {`${formatSongCount(artistTracks.length)} · ${formatAlbumCount(artistAlbums.length)}`}
          </Text>
        </View>

        <PlayShuffleButtons
          tracks={artistTracks}
          shuffleTitle={props.artist.trim() || "Artist"}
          shuffleContentDescription="Shuffle artist. Long press to ignore tiering"
        />
      </View>

      {albumPairs.length > 0 ? (
        <View layout={{ gap: 10, paddingHorizontal: CONTENT_GUTTER }}>
          <Text fontSize={15} fontWeight="semibold" color={theme.primary}>
            Albums
          </Text>
          {albumPairs.map(([left, right]) => (
            <AlbumPairRow
              key={left.key}
              left={left}
              right={right}
              onOpenAlbum={(album) =>
                props.navigation.navigate("AlbumDetail", albumDetailParams(album))
              }
            />
          ))}
        </View>
      ) : null}

      <View layout={{ gap: 4 }}>
        <Text
          fontSize={15}
          fontWeight="semibold"
          color={theme.primary}
          layout={{ paddingHorizontal: CONTENT_GUTTER, paddingBottom: 4 }}
        >
          Songs
        </Text>
        {artistTracks.length === 0 ? (
          <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingVertical: 24 }}>
            <Text fontSize={15} color={theme.muted}>
              No songs by this artist are in your library.
            </Text>
          </View>
        ) : (
          artistTracks.map((track, idx) => (
            <TrackRow
              key={track.id}
              track={track}
              {...trackRowFlags(state, track.id)}
              onPress={() => {
                void store.playQueue(artistTracks, idx);
              }}
              onOpenAlbum={() =>
                props.navigation.navigate("AlbumDetail", {
                  album: track.album,
                  artist: track.artist,
                  seedTrackId: track.id,
                })
              }
              onSaveMemory={() => props.navigation.navigate("SaveMemory", { trackId: track.id })}
              onRefetchMetadata={() =>
                props.navigation.navigate("RefetchMetadata", { trackId: track.id })
              }
            />
          ))
        )}
      </View>
    </ScrollPage>
  );
}

import { useMemo } from "react";
import { Text, View } from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { CONTENT_GUTTER, MINI_PLAYER_HEIGHT, useTheme } from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import { AlbumCard } from "./AlbumCard.tsx";
import { chunkPairs, groupAlbums } from "./libraryList.logic.ts";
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
            {`${artistTracks.length} ${artistTracks.length === 1 ? "song" : "songs"} · ${artistAlbums.length} ${artistAlbums.length === 1 ? "album" : "albums"}`}
          </Text>
        </View>

        <View layout={{ flexDirection: "row", gap: 12 }}>
          <M3Button
            variant="filled"
            label="Play"
            icon="play_arrow"
            enabled={artistTracks.length > 0}
            onPress={() => {
              triggerHaptic("impact");
              void store.playQueue(artistTracks, 0);
            }}
            layout={{ flex: 1 }}
          />
          <M3Button
            variant="tonal"
            label="Shuffle"
            icon="shuffle"
            contentDescription="Shuffle artist. Long press to ignore tiering"
            enabled={artistTracks.length > 0}
            onPress={() => {
              triggerHaptic("selection");
              store.playShuffledQueue(artistTracks, props.artist.trim() || "Artist", true);
            }}
            onLongPress={() => {
              store.playShuffledQueue(artistTracks, props.artist.trim() || "Artist", true, {
                ignoreTiering: true,
              });
            }}
            layout={{ flex: 1 }}
          />
        </View>
      </View>

      {albumPairs.length > 0 ? (
        <View layout={{ gap: 10, paddingHorizontal: CONTENT_GUTTER }}>
          <Text fontSize={15} fontWeight="semibold" color={theme.primary}>
            Albums
          </Text>
          {albumPairs.map(([left, right]) => (
            <View key={left.key} layout={{ flexDirection: "row", gap: 16 }}>
              <AlbumCard
                album={left}
                onPress={() =>
                  props.navigation.navigate("AlbumDetail", {
                    album: left.album,
                    artist: left.artist,
                    seedTrackId: left.seed.id,
                  })
                }
              />
              {right ? (
                <AlbumCard
                  album={right}
                  onPress={() =>
                    props.navigation.navigate("AlbumDetail", {
                      album: right.album,
                      artist: right.artist,
                      seedTrackId: right.seed.id,
                    })
                  }
                />
              ) : (
                <View layout={{ flex: 1 }} />
              )}
            </View>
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
              isActive={state.currentTrack?.id === track.id}
              isPlaying={state.currentTrack?.id === track.id && state.audio.isPlaying}
              isFavorite={state.favoriteIds.has(track.id)}
              isPinned={state.pinnedTrackIds.has(track.id)}
              isPinning={state.pinningTrackIds.has(track.id)}
              isUnavailable={state.unavailableTrackIds.has(track.id)}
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

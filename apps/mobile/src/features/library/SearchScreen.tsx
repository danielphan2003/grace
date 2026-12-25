// @effect-diagnostics globalTimers:off -- uses short debounce timer for On-Demand catalog search and mount focus.
import { useEffect, useMemo, useRef, useState } from "react";
import type { OnDemandCatalogSong } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import {
  Image,
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  type TextInputRef,
  useKeyboardInset,
  View,
} from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import { getGraceStore, useActiveBlurredCover, useGraceState } from "../../state/graceStore.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { FavoriteHeartButton } from "../../ui/FavoriteHeartButton.tsx";
import { GraceListHost } from "../../ui/GraceListHost.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { SwipeActions } from "../../ui/SwipeActions.tsx";
import { CONTENT_GUTTER, MINI_PLAYER_HEIGHT, useSafeAreaInsets, useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";
import { type AlbumSummary, filterAndSortTracks, groupAlbums } from "./libraryList.logic.ts";
import { TrackRow } from "./TrackRow.tsx";

type SearchRowTypes = {
  readonly heading: {
    readonly title: string;
    readonly icon?: "public";
    readonly loading?: boolean;
    readonly themeKey: string;
  };
  readonly albumsStrip: {
    readonly albums: ReadonlyArray<AlbumSummary>;
    readonly themeKey: string;
  };
  readonly track: {
    readonly track: Track;
    readonly index: number;
    readonly isActive: boolean;
    readonly isPlaying: boolean;
    readonly isFavorite: boolean;
    readonly isPinned: boolean;
    readonly isPinning: boolean;
    readonly isUnavailable: boolean;
    readonly themeKey: string;
  };
  readonly onDemand: {
    readonly result: OnDemandCatalogSong;
    readonly themeKey: string;
  };
  readonly empty: {
    readonly message: string;
    readonly themeKey: string;
  };
  readonly spacer: {
    readonly height: number;
  };
};

export function SearchScreen(props: {
  readonly navigation: RootNavigationProp;
  readonly initialQuery?: string;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const { sort } = useAppPrefs();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const keyboardInset = useKeyboardInset();
  const blurredCover = useActiveBlurredCover();

  const initialQuery = props.initialQuery?.trim() ?? "";
  const [query, setQuery] = useState(initialQuery);
  const [lyricMatches, setLyricMatches] = useState<{
    readonly query: string;
    readonly tracks: ReadonlyArray<Track>;
  }>({ query: "", tracks: [] });
  const inputRef = useRef<TextInputRef | null>(null);
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const updateQuery = (nextText: string) => {
    setQuery(nextText);
    if (searchDebounceRef.current !== null) {
      clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    const nextTrimmed = nextText.trim();
    if (nextTrimmed.length < 2 || !store.getSnapshot().effectiveCapabilities.acquisition) return;
    searchDebounceRef.current = setTimeout(() => {
      searchDebounceRef.current = null;
      if (store.getSnapshot().effectiveCapabilities.acquisition) {
        void store.searchOnDemand(nextTrimmed);
      }
    }, 240);
  };

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- focuses search pill once screen transitions in, triggers initial On-Demand lookup if seeded, and clears pending debounce timer on unmount
  useEffect(() => {
    if (initialQuery.length >= 2 && store.getSnapshot().effectiveCapabilities.acquisition) {
      void store.searchOnDemand(initialQuery);
    }
    const timer = setTimeout(() => {
      if (initialQuery.length === 0) {
        inputRef.current?.focus();
      }
    }, 80);
    return () => {
      clearTimeout(timer);
      if (searchDebounceRef.current !== null) {
        clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
    };
  }, [initialQuery, store]);

  const trimmed = query.trim();
  const canAcquisition = state.effectiveCapabilities.acquisition;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- queries connected servers for lyric matches when the search text settles
  useEffect(() => {
    if (trimmed.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void store
        .searchLibraryTracks(trimmed)
        .then((tracks) => {
          if (!cancelled) setLyricMatches({ query: trimmed, tracks });
        })
        .catch(() => {
          if (!cancelled) setLyricMatches({ query: trimmed, tracks: [] });
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trimmed, store]);
  const activeLyricMatches = lyricMatches.query === trimmed ? lyricMatches.tracks : [];

  const activeTrackId = state.currentTrack?.id ?? null;
  const envStateKey = state.environments.map((e) => `${e.id}:${e.status}`).join(",");
  const themeKey = `${theme.dark ? "d" : "l"}:${theme.primary}:${theme.secondaryContainer}:${envStateKey}`;

  const recentTracks = useMemo(() => {
    if (trimmed.length > 0) return [];
    const byId = new Map<string, Track>();
    for (const track of state.tracks) {
      byId.set(track.id, track);
    }
    const seen = new Set<string>();
    const out: Track[] = [];
    for (const id of state.recentTrackIds) {
      if (seen.has(id)) continue;
      const found = byId.get(id);
      if (found) {
        seen.add(id);
        out.push(found);
      }
    }
    return out;
  }, [trimmed, state.tracks, state.recentTrackIds]);

  const matchingTracks = useMemo(() => {
    if (trimmed.length === 0) return recentTracks;
    const localMatches = filterAndSortTracks({
      tracks: state.tracks,
      favoriteIds: state.favoriteIds,
      pinnedTrackIds: state.pinnedTrackIds,
      filter: "Songs",
      sort,
      query: trimmed,
      searchIndex: state.searchIndex,
    });
    if (activeLyricMatches.length === 0) return localMatches;
    const stateTracksById = new Map(state.tracks.map((track) => [track.id, track]));
    const seen = new Set(localMatches.map((track) => track.id));
    const combined = [...localMatches];
    for (const row of activeLyricMatches) {
      const track = stateTracksById.get(row.id) ?? row;
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      combined.push(track);
    }
    return combined;
  }, [
    trimmed,
    recentTracks,
    state.tracks,
    state.favoriteIds,
    state.pinnedTrackIds,
    sort,
    state.searchIndex,
    activeLyricMatches,
  ]);

  const matchingAlbums = useMemo(() => {
    if (trimmed.length === 0) return [];
    return groupAlbums(state.tracks, trimmed, sort, state.searchIndex).slice(0, 10);
  }, [trimmed, state.tracks, sort, state.searchIndex]);

  const miniReserve = state.currentTrack
    ? MINI_PLAYER_HEIGHT + Math.max(insets.bottom, 16) + 28
    : Math.max(insets.bottom, 16) + 20;
  const bottomSpacerHeight = Math.max(miniReserve, keyboardInset + 20);

  const items = useMemo((): ReadonlyArray<ListItem<SearchRowTypes>> => {
    const rows: Array<ListItem<SearchRowTypes>> = [];

    if (trimmed.length === 0) {
      rows.push({
        key: "hdr-recent",
        type: "heading",
        data: { title: "Recently played", themeKey },
      });
      if (matchingTracks.length === 0) {
        rows.push({
          key: "empty-recent",
          type: "empty",
          data: { message: "Recently played songs will appear here.", themeKey },
        });
      } else {
        for (let idx = 0; idx < matchingTracks.length; idx++) {
          const track = matchingTracks[idx]!;
          const isActive = track.id === activeTrackId;
          rows.push({
            key: `rec:${track.id}`,
            type: "track",
            data: {
              track,
              index: idx,
              isActive,
              isPlaying: isActive && state.audio.isPlaying,
              isFavorite: state.favoriteIds.has(track.id),
              isPinned: state.pinnedTrackIds.has(track.id),
              isPinning: state.pinningTrackIds.has(track.id),
              isUnavailable: state.unavailableTrackIds.has(track.id),
              themeKey,
            },
          });
        }
      }
    } else {
      if (matchingAlbums.length > 0) {
        rows.push({
          key: "hdr-albums",
          type: "heading",
          data: { title: "Albums", themeKey },
        });
        rows.push({
          key: `albums-strip:${trimmed}`,
          type: "albumsStrip",
          data: { albums: matchingAlbums, themeKey },
        });
      }

      rows.push({
        key: "hdr-library",
        type: "heading",
        data: { title: "In Library", themeKey },
      });

      if (matchingTracks.length === 0) {
        rows.push({
          key: "empty-library",
          type: "empty",
          data: { message: "No library matches. Try another title, album, or artist.", themeKey },
        });
      } else {
        for (let idx = 0; idx < matchingTracks.length; idx++) {
          const track = matchingTracks[idx]!;
          const isActive = track.id === activeTrackId;
          rows.push({
            key: `lib:${track.id}`,
            type: "track",
            data: {
              track,
              index: idx,
              isActive,
              isPlaying: isActive && state.audio.isPlaying,
              isFavorite: state.favoriteIds.has(track.id),
              isPinned: state.pinnedTrackIds.has(track.id),
              isPinning: state.pinningTrackIds.has(track.id),
              isUnavailable: state.unavailableTrackIds.has(track.id),
              themeKey,
            },
          });
        }
      }

      if (trimmed.length >= 2 && canAcquisition) {
        const isCurrentQuery = state.onDemandQuery.trim().toLowerCase() === trimmed.toLowerCase();
        const odLoading = state.onDemandSearching;
        const odResults = isCurrentQuery ? state.onDemandResults : [];
        rows.push({
          key: "hdr-ondemand",
          type: "heading",
          data: {
            title: "On Demand",
            icon: "public",
            loading: odLoading,
            themeKey,
          },
        });
        if (!odLoading && odResults.length === 0) {
          rows.push({
            key: "empty-ondemand",
            type: "empty",
            data: { message: "No On Demand matches found.", themeKey },
          });
        } else {
          for (const result of odResults) {
            rows.push({
              key: `od:${result.id}`,
              type: "onDemand",
              data: { result, themeKey },
            });
          }
        }
      }
    }

    rows.push({
      key: "spacer",
      type: "spacer",
      data: { height: bottomSpacerHeight },
    });

    return rows;
  }, [
    trimmed,
    matchingTracks,
    matchingAlbums,
    activeTrackId,
    state.audio.isPlaying,
    state.favoriteIds,
    state.pinnedTrackIds,
    state.pinningTrackIds,
    state.unavailableTrackIds,
    canAcquisition,
    state.onDemandQuery,
    state.onDemandSearching,
    state.onDemandResults,
    bottomSpacerHeight,
    themeKey,
  ]);

  const [dataSource] = useState(() => {
    const ds = new ListDataSource<SearchRowTypes>({
      isContentEqualByType: {
        heading: (a, b) =>
          a.data.title === b.data.title &&
          a.data.icon === b.data.icon &&
          a.data.loading === b.data.loading &&
          a.data.themeKey === b.data.themeKey,
        albumsStrip: (a, b) =>
          a.data.albums === b.data.albums && a.data.themeKey === b.data.themeKey,
        track: (a, b) =>
          a.data.track === b.data.track &&
          a.data.index === b.data.index &&
          a.data.isActive === b.data.isActive &&
          a.data.isPlaying === b.data.isPlaying &&
          a.data.isFavorite === b.data.isFavorite &&
          a.data.isPinned === b.data.isPinned &&
          a.data.isPinning === b.data.isPinning &&
          a.data.isUnavailable === b.data.isUnavailable &&
          a.data.themeKey === b.data.themeKey,
        onDemand: (a, b) => a.data.result === b.data.result && a.data.themeKey === b.data.themeKey,
        empty: (a, b) => a.data.message === b.data.message && a.data.themeKey === b.data.themeKey,
        spacer: (a, b) => a.data.height === b.data.height,
      },
    });
    ds.replaceData(items, false);
    return ds;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- updates virtualized Search results list when query or results change
  useEffect(() => {
    dataSource.replaceData(items, false);
  }, [dataSource, items]);

  const renderers: ListRenderers<SearchRowTypes> = {
    heading: ({ item }) => (
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: CONTENT_GUTTER,
          paddingTop: 14,
          paddingBottom: 6,
          gap: 8,
        }}
      >
        {item.data.icon ? (
          <MaterialIcon name={item.data.icon} size={18} color={theme.foreground} />
        ) : null}
        <Text fontSize={18} fontWeight="bold" color={theme.foreground} layout={{ flex: 1 }}>
          {item.data.title}
        </Text>
        {item.data.loading ? (
          <M3LoadingIndicator size={18} contentDescription="Searching On Demand" />
        ) : null}
      </View>
    ),
    albumsStrip: ({ item }) => (
      <ScrollView
        showsHorizontalScrollIndicator={false}
        showsVerticalScrollIndicator={false}
        layout={{ flex: 0, flexDirection: "row", width: "100%", height: 158, marginBottom: 4 }}
      >
        <ScrollViewContent
          layout={{
            flexDirection: "row",
            flexShrink: 0,
            paddingHorizontal: CONTENT_GUTTER,
            paddingTop: 4,
            gap: 12,
          }}
        >
          {item.data.albums.map((album) => (
            <Pressable
              key={album.key}
              onPress={() => {
                triggerHaptic("selection");
                dismissKeyboard();
                props.navigation.navigate("AlbumDetail", {
                  album: album.album,
                  artist: album.artist,
                  seedTrackId: album.seed.id,
                });
              }}
              layout={{ width: 108, gap: 6 }}
              style={{ cornerRadius: 12 }}
            >
              <RemoteImage
                url={store.getCoverUrlForTrack(album.seed, 256)}
                authHeader={store.getAuthHeaderForTrack(album.seed)}
                album={album.album}
                artist={album.artist}
                title={album.seed.title}
                size={108}
                cornerRadius={12}
              />
              <View layout={{ gap: 1 }}>
                <Text fontSize={13} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
                  {album.album}
                </Text>
                <Text fontSize={12} color={theme.muted} numberOfLines={1}>
                  {album.artist}
                </Text>
              </View>
            </Pressable>
          ))}
        </ScrollViewContent>
      </ScrollView>
    ),
    track: ({ item }) => {
      const { track, index, isActive, isPlaying, isFavorite, isPinned, isPinning, isUnavailable } =
        item.data;
      return (
        <TrackRow
          track={track}
          isActive={isActive}
          isPlaying={isPlaying}
          isFavorite={isFavorite}
          isPinned={isPinned}
          isPinning={isPinning}
          isUnavailable={isUnavailable}
          onPress={() => {
            dismissKeyboard();
            void store.playQueue(matchingTracks, index);
          }}
          onOpenAlbum={() => {
            dismissKeyboard();
            props.navigation.navigate("AlbumDetail", {
              album: track.album,
              artist: track.artist,
              seedTrackId: track.id,
            });
          }}
          onOpenArtist={() => {
            dismissKeyboard();
            props.navigation.navigate("ArtistDetail", {
              artist: track.artist,
            });
          }}
          onSaveMemory={() =>
            props.navigation.navigate("SaveMemory", {
              trackId: track.id,
            })
          }
          onOpenAudioSource={() => {
            dismissKeyboard();
            props.navigation.navigate("AudioSource", {
              trackId: track.id,
            });
          }}
          onRefetchMetadata={() => {
            dismissKeyboard();
            props.navigation.navigate("RefetchMetadata", {
              trackId: track.id,
            });
          }}
        />
      );
    },
    onDemand: ({ item }) => {
      const { result } = item.data;
      const acquisitionApi = store.getApiForCapability("acquisition") ?? store.api;
      const onDemandAuthHeader = acquisitionApi.getAuthHeader();
      const handleOnDemandAction = (actionId: string) => {
        if (actionId === "play") {
          dismissKeyboard();
          void store.playOnDemand(result);
        } else if (actionId === "favorite") {
          void store.toggleOnDemandFavorite(result);
        }
      };
      return (
        <SwipeActions
          resetKey={result.id}
          compact
          actions={() => [
            {
              id: "favorite",
              title: "Favorite",
              accessibilityLabel: `Save ${result.title} to favorites`,
              icon: "favorite",
              tone: "tertiary",
              fullSwipe: "close",
            },
            {
              id: "play",
              title: "Play",
              accessibilityLabel: `Play ${result.title}`,
              icon: "play_arrow",
              tone: "primary",
              fullSwipe: "close",
            },
          ]}
          onAction={handleOnDemandAction}
        >
          <ContextMenu
            title={result.title}
            items={() => [
              { id: "play", title: "Play now", icon: "play_arrow" },
              { id: "favorite", title: "Save to favorites", icon: "favorite" },
            ]}
            onSelect={handleOnDemandAction}
          >
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                marginHorizontal: 10,
                paddingLeft: 10,
                paddingRight: 2,
                minHeight: 68,
              }}
            >
              <Pressable
                onPress={() => {
                  triggerHaptic("selection");
                  dismissKeyboard();
                  void store.playOnDemand(result);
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
                style={{ cornerRadius: 14 }}
              >
                <RemoteImage
                  url={acquisitionApi.onDemandCoverUrl(result.artworkThumbUrl ?? result.artworkUrl)}
                  authHeader={onDemandAuthHeader}
                  album={result.album ?? ""}
                  artist={result.artist}
                  title={result.title}
                  size={48}
                  cornerRadius={10}
                />
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={15} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
                    {result.title}
                  </Text>
                  <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                    {result.album ? `${result.artist} · ${result.album}` : result.artist}
                  </Text>
                </View>
                <Text fontSize={12} color={theme.muted} numberOfLines={1}>
                  {formatClock(result.durationMs)}
                </Text>
              </Pressable>
              <FavoriteHeartButton
                favorite={false}
                label={`Save ${result.title} to favorites`}
                onPress={() => {
                  triggerHaptic("impact");
                  void store.toggleOnDemandFavorite(result);
                }}
              />
            </View>
          </ContextMenu>
        </SwipeActions>
      );
    },
    empty: ({ item }) => (
      <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingVertical: 14 }}>
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {item.data.message}
        </Text>
      </View>
    ),
    spacer: ({ item }) => <View layout={{ height: item.data.height }} />,
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {blurredCover ? (
        <Image
          image={blurredCover}
          resizeMode="cover"
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          style={{ opacity: theme.dark ? 0.09 : 0.06 }}
        />
      ) : null}

      <View
        layout={{
          flex: 1,
          paddingTop: Math.max(insets.top + 6, 14),
        }}
      >
        {/* OG Grace borderless search header: Back + single rounded pill input + inline Clear */}
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 8,
            paddingRight: CONTENT_GUTTER,
            paddingTop: 4,
            paddingBottom: 8,
            gap: 4,
          }}
        >
          <M3Button
            variant="icon"
            icon="arrow_back"
            contentDescription="Back"
            onPress={() => {
              triggerHaptic("selection");
              dismissKeyboard();
              props.navigation.goBack();
            }}
          />
          <View
            layout={{
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 16,
              paddingRight: 4,
              minHeight: 50,
            }}
            style={{
              background: theme.surfaceContainerHigh,
              cornerRadius: 25,
            }}
          >
            <TextInput
              ref={inputRef}
              defaultValue={query}
              onTextChanged={(change) => updateQuery(change.text)}
              placeholder="Songs, albums or artists"
              layout={{ flex: 1, height: 48 }}
              style={{ background: "transparent" }}
            />
            {query.length > 0 ? (
              <M3Button
                variant="icon"
                icon="close"
                iconSize={18}
                contentDescription="Clear search"
                onPress={() => {
                  triggerHaptic("selection");
                  updateQuery("");
                  inputRef.current?.setText("");
                }}
              />
            ) : null}
          </View>
        </View>

        <GraceListHost showScrollBar={items.length > 12} layout={{ flex: 1 }}>
          <List dataSource={dataSource} renderers={renderers} layout={{ flex: 1 }} />
        </GraceListHost>
      </View>
    </View>
  );
}

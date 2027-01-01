// @effect-diagnostics globalTimers:off -- uses short debounce timer for On-Demand catalog search and mount focus.
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { Track } from "@grace/contracts";
import {
  Image,
  List,
  type ListRenderers,
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  type TextInputRef,
  useKeyboardInset,
  View,
} from "nitro-ui-renderer";
import { openArtistForTrack } from "../../navigation/artistNavigation.ts";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import {
  getGraceStore,
  shallowEqualRecord,
  useActiveBlurredCover,
  useGraceSelector,
} from "../../state/graceStore.ts";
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
import {
  dedupeTracksById,
  filterAndSortTracks,
  findSearchTrackActionIndex,
  groupAlbums,
  isOnDemandResultFavorite,
  resolveLatestSearchTrack,
  type SearchRowTypes,
  selectSearchScreenState,
  tracksByIdFor,
} from "./libraryList.logic.ts";
import { SearchTrackRow, type SearchTrackActions } from "./SearchTrackRow.tsx";
import { SearchHistoryPreview } from "./HistoryScreens.tsx";
import { rememberSearch } from "./searchHistory.ts";
import { useSearchScreenList } from "./searchScreenList.ts";

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const NO_TRACKS: ReadonlyArray<Track> = [];

function OnDemandFavoriteButton(props: {
  readonly id: string;
  readonly title: string;
  readonly onPress: () => void;
}) {
  const favorite = useGraceSelector((state) => isOnDemandResultFavorite(state, props.id));
  return (
    <FavoriteHeartButton
      favorite={favorite}
      label={`${favorite ? "Remove" : "Save"} ${props.title} ${favorite ? "from" : "to"} favorites`}
      onPress={props.onPress}
    />
  );
}

const SearchBackdrop = memo(function SearchBackdrop() {
  const blurredCover = useActiveBlurredCover();
  const theme = useTheme();
  if (!blurredCover) return null;
  return (
    <Image
      image={blurredCover}
      resizeMode="cover"
      isUserInteractionEnabled={false}
      layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      style={{ opacity: theme.dark ? 0.09 : 0.06 }}
    />
  );
});

export function SearchScreen(props: {
  readonly navigation: RootNavigationProp;
  readonly initialQuery?: string;
}) {
  const store = getGraceStore();
  const state = useGraceSelector(selectSearchScreenState, shallowEqualRecord);
  const { sort } = useAppPrefs();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const keyboardInset = useKeyboardInset();

  const initialQuery = props.initialQuery?.trim() ?? "";
  const [query, setQuery] = useState(initialQuery);
  const queryRef = useRef(query);
  queryRef.current = query;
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
      rememberSearch(queryRef.current);
      clearTimeout(timer);
      if (searchDebounceRef.current !== null) {
        clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
    };
  }, [initialQuery, store]);

  const trimmed = query.trim();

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
  const activeLyricMatches = lyricMatches.query === trimmed ? lyricMatches.tracks : NO_TRACKS;

  const recentTracks = useMemo(() => {
    if (trimmed.length > 0) return [];
    const byId = tracksByIdFor(state.tracks);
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
    // Songs filter never inspects favoriteIds or pinnedTrackIds, so pass a stable empty set
    // to keep favorite/pin toggles from recomputing full catalog search/sort.
    const localMatches = filterAndSortTracks({
      tracks: state.tracks,
      favoriteIds: EMPTY_STRING_SET,
      pinnedTrackIds: EMPTY_STRING_SET,
      filter: "Songs",
      sort,
      query: trimmed,
      searchIndex: state.searchIndex,
      alreadySortedByTitle: true,
    });
    if (activeLyricMatches.length === 0) return dedupeTracksById(localMatches);
    const stateTracksById = tracksByIdFor(state.tracks);
    const seen = new Set(localMatches.map((track) => track.id));
    const combined = [...localMatches];
    for (const row of activeLyricMatches) {
      const track = stateTracksById.get(row.id) ?? row;
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      combined.push(track);
    }
    return dedupeTracksById(combined);
  }, [trimmed, recentTracks, state.tracks, sort, state.searchIndex, activeLyricMatches]);

  const matchingAlbums = useMemo(() => {
    if (trimmed.length === 0) return [];
    return groupAlbums(state.tracks, trimmed, sort, state.searchIndex).slice(0, 10);
  }, [trimmed, state.tracks, sort, state.searchIndex]);

  const miniReserve = state.hasCurrentTrack
    ? MINI_PLAYER_HEIGHT + Math.max(insets.bottom, 16) + 28
    : Math.max(insets.bottom, 16) + 20;
  const bottomSpacerHeight = Math.max(miniReserve, keyboardInset + 20);

  const { items, dataSource } = useSearchScreenList({
    state,
    trimmed,
    matchingTracks,
    matchingAlbums,
    bottomSpacerHeight,
  });

  const matchingTracksRef = useRef(matchingTracks);
  matchingTracksRef.current = matchingTracks;
  const libraryTracksRef = useRef(state.tracks);
  libraryTracksRef.current = state.tracks;
  const navigationRef = useRef(props.navigation);
  navigationRef.current = props.navigation;

  const trackActions = useMemo<SearchTrackActions>(
    () => ({
      onPress: (track, index) => {
        rememberSearch(queryRef.current);
        dismissKeyboard();
        const tracks = matchingTracksRef.current;
        const targetIndex = findSearchTrackActionIndex(tracks, track, index);
        if (targetIndex >= 0) {
          void store.playQueue(tracks, targetIndex);
        } else {
          const latest = resolveLatestSearchTrack(
            tracks,
            tracksByIdFor(libraryTracksRef.current),
            track,
          );
          void store.playQueue([latest], 0);
        }
      },
      onOpenAlbum: (track) => {
        rememberSearch(queryRef.current);
        dismissKeyboard();
        const latest = resolveLatestSearchTrack(
          matchingTracksRef.current,
          tracksByIdFor(libraryTracksRef.current),
          track,
        );
        navigationRef.current.navigate("AlbumDetail", {
          album: latest.album,
          artist: latest.artist,
          seedTrackId: latest.id,
        });
      },
      onOpenArtist: (track) => {
        rememberSearch(queryRef.current);
        dismissKeyboard();
        const latest = resolveLatestSearchTrack(
          matchingTracksRef.current,
          tracksByIdFor(libraryTracksRef.current),
          track,
        );
        openArtistForTrack(navigationRef.current, latest);
      },
      onSaveMemory: (track) => {
        navigationRef.current.navigate("SaveMemory", {
          trackId: track.id,
        });
      },
      onOpenAudioSource: (track) => {
        dismissKeyboard();
        navigationRef.current.navigate("AudioSource", {
          trackId: track.id,
        });
      },
      onRefetchMetadata: (track) => {
        dismissKeyboard();
        navigationRef.current.navigate("RefetchMetadata", {
          trackId: track.id,
        });
      },
    }),
    [store],
  );

  const renderers = useMemo<ListRenderers<SearchRowTypes>>(
    () => ({
      historyPreview: () => (
        <SearchHistoryPreview
          navigation={navigationRef.current}
          onSelectSearch={(selected) => {
            rememberSearch(selected);
            updateQuery(selected);
            inputRef.current?.setText(selected);
          }}
        />
      ),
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
                  rememberSearch(queryRef.current);
                  triggerHaptic("selection");
                  dismissKeyboard();
                  navigationRef.current.navigate("AlbumDetail", {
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
        const { track, index } = item.data;
        return <SearchTrackRow key={track.id} track={track} index={index} actions={trackActions} />;
      },
      onDemand: ({ item }) => {
        const { result } = item.data;
        const acquisitionApi = store.getApiForCapability("acquisition") ?? store.api;
        const onDemandAuthHeader = acquisitionApi.getAuthHeader();
        const handleOnDemandAction = (actionId: string) => {
          if (actionId === "play") {
            rememberSearch(queryRef.current);
            dismissKeyboard();
            void store.playOnDemand(result);
          } else if (actionId === "favorite") {
            rememberSearch(queryRef.current);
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
                    rememberSearch(queryRef.current);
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
                    url={acquisitionApi.onDemandCoverUrl(
                      result.artworkThumbUrl ?? result.artworkUrl,
                    )}
                    authHeader={onDemandAuthHeader}
                    album={result.album ?? ""}
                    artist={result.artist}
                    title={result.title}
                    size={48}
                    cornerRadius={10}
                  />
                  <View layout={{ flex: 1, gap: 2 }}>
                    <Text
                      fontSize={15}
                      fontWeight="bold"
                      color={theme.foreground}
                      numberOfLines={1}
                    >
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
                <OnDemandFavoriteButton
                  id={result.id}
                  title={result.title}
                  onPress={() => {
                    rememberSearch(queryRef.current);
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
    }),
    [store, theme, trackActions],
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <SearchBackdrop />

      <View
        layout={{
          flex: 1,
          paddingTop: Math.max(insets.top + 6, 14),
        }}
      >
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
              rememberSearch(queryRef.current);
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
                  rememberSearch(queryRef.current);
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

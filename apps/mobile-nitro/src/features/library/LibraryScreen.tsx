import { useEffect, useMemo, useRef, useState } from "react";
import type { OnDemandCatalogSong } from "@grace/client-runtime";
import type { MusicMemory, Track } from "@grace/contracts";
import {
  Image,
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  Text,
  TextInput,
  View,
} from "nitro-ui-renderer";
import { M3E_MOTION, type NativeViewHandle, useEntranceSpring } from "../../ui/Motion.ts";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import {
  getGraceStore,
  LIBRARY_FILTERS,
  LIBRARY_SORTS,
  useGraceState,
  useOfflineReconcileProgress,
} from "../../state/graceStore.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup, type M3ButtonGroupItem } from "../../ui/M3ButtonGroup.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { M3WavyProgress } from "../../ui/M3WavyProgress.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { getBrandMarkLoader, RemoteImage } from "../../ui/RemoteImage.tsx";
import { CONTENT_GUTTER, MINI_PLAYER_HEIGHT, useSafeAreaInsets, useTheme } from "../../ui/theme.ts";
import { showNativeMenu, triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";
import { AlbumCard } from "./AlbumCard.tsx";
import {
  type AlbumSummary,
  chunkPairs,
  filterAndSortTracks,
  filterMemories,
  groupAlbums,
} from "./libraryList.logic.ts";
import { TrackRow } from "./TrackRow.tsx";

const FILTER_ITEMS: ReadonlyArray<M3ButtonGroupItem> = [
  { label: "Favorites" },
  { label: "Albums" },
  { label: "Songs" },
  { label: "Offline" },
  { label: "Memories" },
];

type LibraryListTypes = {
  readonly track: {
    readonly track: Track;
    readonly index: number;
    readonly isActive: boolean;
    readonly isFavorite: boolean;
    readonly isPinned: boolean;
    readonly themeKey: string;
  };
  readonly albumPair: {
    readonly left: AlbumSummary;
    readonly right: AlbumSummary | null;
    readonly themeKey: string;
  };
  readonly memory: {
    readonly memory: MusicMemory;
    readonly themeKey: string;
  };
  readonly sectionHeader: {
    readonly title: string;
    readonly themeKey: string;
  };
  readonly onDemand: {
    readonly result: OnDemandCatalogSong;
    readonly themeKey: string;
  };
  readonly empty: {
    readonly title: string;
    readonly subtitle: string;
    readonly themeKey: string;
  };
  readonly spacer: {
    readonly height: number;
  };
};

export function LibraryScreen(props: { readonly navigation: RootNavigationProp }) {
  const store = getGraceStore();
  const state = useGraceState();
  const offlineProgress = useOfflineReconcileProgress();
  const { filter, sort, setFilter, setSort } = useAppPrefs();
  const theme = useTheme();
  const insets = useSafeAreaInsets();

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchBarRef = useRef<NativeViewHandle | null>(null);

  useEntranceSpring(searchBarRef, {
    triggerKey: searchOpen ? 1 : 0,
    fromY: -10,
    fromScale: 0.98,
    duration: M3E_MOTION.fastSpatial.duration,
    dampingRatio: M3E_MOTION.fastSpatial.dampingRatio,
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- triggers debounced on-demand search when query changes
  useEffect(() => {
    const trimmed = query.trim();
    if (!searchOpen || trimmed.length < 2) return;
    void store.searchOnDemand(trimmed);
  }, [query, searchOpen, store]);

  const authHeader = store.api.getAuthHeader();
  const activeTrackId = state.currentTrack?.id ?? null;
  const themeKey = `${theme.dark ? "d" : "l"}:${theme.primary}:${authHeader ?? ""}`;

  const visibleTracks = useMemo(
    () =>
      filterAndSortTracks({
        tracks: state.tracks,
        favoriteIds: state.favoriteIds,
        pinnedTrackIds: state.pinnedTrackIds,
        filter,
        sort,
        query: searchOpen ? query : "",
      }),
    [state.tracks, state.favoriteIds, state.pinnedTrackIds, filter, sort, searchOpen, query],
  );

  const visibleAlbums = useMemo(
    () => (filter === "Albums" ? groupAlbums(state.tracks, searchOpen ? query : "", sort) : []),
    [filter, state.tracks, searchOpen, query, sort],
  );

  const visibleMemories = useMemo(
    () => (filter === "Memories" ? filterMemories(state.memories, searchOpen ? query : "") : []),
    [filter, state.memories, searchOpen, query],
  );

  const bottomSpacerHeight = state.currentTrack
    ? MINI_PLAYER_HEIGHT + Math.max(insets.bottom, 16) + 24
    : Math.max(insets.bottom, 16) + 16;

  const listItems = useMemo((): ReadonlyArray<ListItem<LibraryListTypes>> => {
    const rows: Array<ListItem<LibraryListTypes>> = [];

    if (filter === "Albums") {
      if (visibleAlbums.length === 0) {
        rows.push({
          key: "empty-albums",
          type: "empty",
          data: {
            title: "No albums found",
            subtitle: query.trim() ? "Try another search." : "Sync your library to browse albums.",
            themeKey,
          },
        });
      } else {
        for (const [left, right] of chunkPairs(visibleAlbums)) {
          rows.push({
            key: `alb:${left.key}:${right?.key ?? "none"}`,
            type: "albumPair",
            data: { left, right, themeKey },
          });
        }
      }
    } else if (filter === "Memories") {
      if (visibleMemories.length === 0) {
        rows.push({
          key: "empty-memories",
          type: "empty",
          data: {
            title: "No memories yet",
            subtitle: "Save a listening memory from any song menu.",
            themeKey,
          },
        });
      } else {
        for (const memory of visibleMemories) {
          rows.push({
            key: `mem:${memory.id}`,
            type: "memory",
            data: { memory, themeKey },
          });
        }
      }
    } else {
      if (visibleTracks.length === 0) {
        rows.push({
          key: `empty-${filter}`,
          type: "empty",
          data: {
            title:
              filter === "Favorites"
                ? "No favorites yet"
                : filter === "Offline"
                  ? "No offline songs"
                  : "No songs found",
            subtitle:
              filter === "Favorites"
                ? "Tap the heart on any song to keep it here."
                : filter === "Offline"
                  ? "Save songs offline or pick an offline policy in Settings."
                  : "Pull or tap sync to refresh your library.",
            themeKey,
          },
        });
      } else {
        for (let index = 0; index < visibleTracks.length; index++) {
          const track = visibleTracks[index]!;
          rows.push({
            key: `trk:${track.id}`,
            type: "track",
            data: {
              track,
              index,
              isActive: track.id === activeTrackId,
              isFavorite: state.favoriteIds.has(track.id),
              isPinned: state.pinnedTrackIds.has(track.id),
              themeKey,
            },
          });
        }
      }
    }

    if (searchOpen && query.trim().length >= 2 && state.onDemandResults.length > 0) {
      rows.push({
        key: "ondemand-hdr",
        type: "sectionHeader",
        data: { title: "YouTube & On-Demand", themeKey },
      });
      for (const result of state.onDemandResults) {
        rows.push({
          key: `od:${result.id}`,
          type: "onDemand",
          data: { result, themeKey },
        });
      }
    }

    rows.push({
      key: "bottom-spacer",
      type: "spacer",
      data: { height: bottomSpacerHeight },
    });

    return rows;
  }, [
    filter,
    visibleAlbums,
    visibleMemories,
    visibleTracks,
    activeTrackId,
    state.favoriteIds,
    state.pinnedTrackIds,
    state.onDemandResults,
    searchOpen,
    query,
    bottomSpacerHeight,
    themeKey,
  ]);

  const [dataSource] = useState(() => {
    const ds = new ListDataSource<LibraryListTypes>({
      isContentEqualByType: {
        track: (a, b) =>
          a.data.track === b.data.track &&
          a.data.index === b.data.index &&
          a.data.isActive === b.data.isActive &&
          a.data.isFavorite === b.data.isFavorite &&
          a.data.isPinned === b.data.isPinned &&
          a.data.themeKey === b.data.themeKey,
        albumPair: (a, b) =>
          a.data.left === b.data.left &&
          a.data.right === b.data.right &&
          a.data.themeKey === b.data.themeKey,
        memory: (a, b) => a.data.memory === b.data.memory && a.data.themeKey === b.data.themeKey,
        sectionHeader: (a, b) =>
          a.data.title === b.data.title && a.data.themeKey === b.data.themeKey,
        onDemand: (a, b) => a.data.result === b.data.result && a.data.themeKey === b.data.themeKey,
        empty: (a, b) =>
          a.data.title === b.data.title &&
          a.data.subtitle === b.data.subtitle &&
          a.data.themeKey === b.data.themeKey,
        spacer: (a, b) => a.data.height === b.data.height,
      },
    });
    ds.replaceData(listItems, false);
    return ds;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- updates virtualized Library ListDataSource when filtered items change
  useEffect(() => {
    dataSource.replaceData(listItems, false);
  }, [dataSource, listItems]);

  const renderers: ListRenderers<LibraryListTypes> = {
    track: ({ item }) => {
      const { track, index, isActive, isFavorite, isPinned } = item.data;
      return (
        <TrackRow
          track={track}
          authHeader={authHeader}
          isActive={isActive}
          isFavorite={isFavorite}
          isPinned={isPinned}
          onPress={() => {
            void store.playQueue(visibleTracks, index);
          }}
          onOpenAlbum={() =>
            props.navigation.navigate("AlbumDetail", {
              album: track.album,
              artist: track.artist,
              seedTrackId: track.id,
            })
          }
          onOpenArtist={() =>
            props.navigation.navigate("ArtistDetail", {
              artist: track.artist,
            })
          }
          onSaveMemory={() =>
            props.navigation.navigate("SaveMemory", {
              trackId: track.id,
            })
          }
        />
      );
    },
    albumPair: ({ item }) => (
      <View
        layout={{
          flexDirection: "row",
          gap: 12,
          paddingHorizontal: CONTENT_GUTTER,
          paddingBottom: 12,
        }}
      >
        <AlbumCard
          album={item.data.left}
          authHeader={authHeader}
          onPress={() =>
            props.navigation.navigate("AlbumDetail", {
              album: item.data.left.album,
              artist: item.data.left.artist,
              seedTrackId: item.data.left.seed.id,
            })
          }
        />
        {item.data.right ? (
          <AlbumCard
            album={item.data.right}
            authHeader={authHeader}
            onPress={() =>
              props.navigation.navigate("AlbumDetail", {
                album: item.data.right!.album,
                artist: item.data.right!.artist,
                seedTrackId: item.data.right!.seed.id,
              })
            }
          />
        ) : (
          <View layout={{ flex: 1 }} />
        )}
      </View>
    ),
    memory: ({ item }) => {
      const { memory } = item.data;
      return (
        <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingBottom: 10 }}>
          <Pressable
            onPress={() => {
              triggerHaptic("selection");
              props.navigation.navigate("MemoryDetail", { memoryId: memory.id });
            }}
            layout={{ padding: 16, gap: 6 }}
            style={{ background: theme.surfaceContainer, cornerRadius: 24 }}
          >
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <MaterialIcon name="location_on" size={16} color={theme.primary} />
              <Text fontSize={13} fontWeight="semibold" color={theme.primary} numberOfLines={1}>
                {memory.placeLabel || "Listening memory"}
              </Text>
            </View>
            <Text fontSize={16} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
              {memory.recognizedTitle}
            </Text>
            <Text fontSize={13} color={theme.muted} numberOfLines={1}>
              {memory.recognizedArtist}
            </Text>
            {memory.note ? (
              <Text fontSize={14} color={theme.foreground} numberOfLines={2}>
                {memory.note}
              </Text>
            ) : null}
          </Pressable>
        </View>
      );
    },
    sectionHeader: ({ item }) => (
      <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingTop: 18, paddingBottom: 8 }}>
        <Text fontSize={14} fontWeight="semibold" color={theme.primary}>
          {item.data.title}
        </Text>
      </View>
    ),
    onDemand: ({ item }) => {
      const { result } = item.data;
      return (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 12,
            paddingRight: 4,
            paddingVertical: 3,
          }}
        >
          <Pressable
            onPress={() => {
              triggerHaptic("selection");
              void store.playOnDemand(result);
            }}
            layout={{
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingHorizontal: 6,
              paddingVertical: 6,
            }}
            style={{ cornerRadius: 18 }}
          >
            <RemoteImage
              url={store.api.onDemandCoverUrl(result.artworkThumbUrl ?? result.artworkUrl)}
              authHeader={authHeader}
              album={result.album ?? ""}
              artist={result.artist}
              title={result.title}
              size={50}
              cornerRadius={12}
            />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={15} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
                {result.title}
              </Text>
              <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                {`${result.artist} · ${formatClock(result.durationMs)}`}
              </Text>
            </View>
          </Pressable>
          <M3Button
            variant="icon"
            icon="favorite_border"
            iconSize={20}
            contentDescription="Save to favorites"
            onPress={() => {
              triggerHaptic("impact");
              void store.toggleOnDemandFavorite(result);
            }}
          />
        </View>
      );
    },
    empty: ({ item }) => (
      <View
        layout={{
          paddingHorizontal: 32,
          paddingVertical: 56,
          alignItems: "center",
          gap: 8,
        }}
      >
        <Text fontSize={18} fontWeight="semibold" color={theme.foreground} textAlign="center">
          {item.data.title}
        </Text>
        <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
          {item.data.subtitle}
        </Text>
      </View>
    ),
    spacer: ({ item }) => <View layout={{ height: item.data.height }} />,
  };

  const selectedFilterIndex = Math.max(0, LIBRARY_FILTERS.indexOf(filter));
  const brandMark = getBrandMarkLoader();

  const openSortMenu = () => {
    showNativeMenu(
      "Sort library",
      LIBRARY_SORTS.map((s) => ({
        id: s,
        title: s,
        checked: s === sort,
      })),
      (actionId) => {
        const picked = LIBRARY_SORTS.find((s) => s === actionId);
        if (picked) {
          triggerHaptic("selection");
          setSort(picked);
        }
      },
    );
  };

  return (
    <View
      layout={{
        flex: 1,
        paddingTop: Math.max(insets.top + 4, 12),
      }}
      style={{ background: theme.screen }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: CONTENT_GUTTER,
          paddingRight: 8,
          paddingVertical: 6,
          gap: 10,
        }}
      >
        <Image image={brandMark} resizeMode="contain" layout={{ width: 28, height: 28 }} />
        <Text
          fontSize={24}
          fontWeight="bold"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ flex: 1 }}
        >
          Grace
        </Text>

        <M3Button
          variant="icon"
          icon={searchOpen ? "close" : "search"}
          checked={searchOpen}
          checkable
          contentDescription={searchOpen ? "Close search" : "Search"}
          onPress={() => {
            triggerHaptic("selection");
            setSearchOpen((prev) => {
              if (prev) setQuery("");
              return !prev;
            });
          }}
        />
        <M3Button
          variant="icon"
          icon="sort"
          contentDescription="Sort library"
          onPress={openSortMenu}
        />
        {state.syncStatus === "syncing" ? (
          <View layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}>
            <M3LoadingIndicator size={26} />
          </View>
        ) : (
          <M3Button
            variant="icon"
            icon="sync"
            contentDescription="Sync library"
            onPress={() => {
              triggerHaptic("selection");
              void store.syncAll();
            }}
          />
        )}
        <M3Button
          variant="icon"
          icon="settings"
          contentDescription="Settings"
          onPress={() => {
            triggerHaptic("selection");
            props.navigation.navigate("PlaybackSettings");
          }}
        />
      </View>

      {searchOpen ? (
        <View
          ref={searchBarRef}
          layout={{
            paddingHorizontal: CONTENT_GUTTER,
            paddingBottom: 10,
          }}
        >
          <TextInput
            defaultValue={query}
            onTextChanged={(change) => setQuery(change.text)}
            placeholder="Search songs, albums, artists, YouTube..."
            layout={{ height: 46, paddingHorizontal: 16 }}
            style={{
              background: theme.surfaceContainerHigh,
              cornerRadius: 23,
            }}
          />
        </View>
      ) : null}

      <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingBottom: 10 }}>
        <M3ButtonGroup
          items={FILTER_ITEMS}
          selectedIndex={selectedFilterIndex}
          scrollable
          onSelect={(idx) => {
            const next = LIBRARY_FILTERS[idx];
            if (next) {
              triggerHaptic("selection");
              setFilter(next);
            }
          }}
        />
      </View>

      {offlineProgress.active && offlineProgress.total > 0 ? (
        <View
          layout={{
            marginHorizontal: CONTENT_GUTTER,
            marginBottom: 10,
            paddingHorizontal: 14,
            paddingVertical: 10,
            gap: 6,
          }}
          style={{ background: theme.surfaceContainer, cornerRadius: 18 }}
        >
          <Text fontSize={12} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {`Downloading ${offlineProgress.completed}/${offlineProgress.total}${offlineProgress.currentTitle ? ` · ${offlineProgress.currentTitle}` : ""}`}
          </Text>
          <M3WavyProgress
            progress={offlineProgress.completed / Math.max(1, offlineProgress.total)}
            wavy
          />
        </View>
      ) : null}

      <List dataSource={dataSource} renderers={renderers} layout={{ flex: 1 }} />
    </View>
  );
}

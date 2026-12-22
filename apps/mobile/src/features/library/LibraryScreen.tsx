import { useLayoutEffect, useMemo, useState } from "react";
import type { MusicMemory, Track } from "@grace/contracts";
import {
  Image,
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
} from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import {
  getGraceStore,
  LIBRARY_FILTERS,
  LIBRARY_SORTS,
  type LibraryFilter,
  useActiveBlurredCover,
  useGraceState,
  useOfflineReconcileProgress,
} from "../../state/graceStore.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GraceListHost } from "../../ui/GraceListHost.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { M3WavyProgress } from "../../ui/M3WavyProgress.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import {
  CONTENT_GUTTER,
  MINI_PLAYER_HEIGHT,
  useSafeAreaInsets,
  useTheme,
  useWindowSize,
} from "../../ui/theme.ts";
import { triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";
import { AlbumCard } from "./AlbumCard.tsx";
import {
  type AlbumSummary,
  chunkPairs,
  filterAndSortTracks,
  groupAlbums,
} from "./libraryList.logic.ts";
import { TrackRow } from "./TrackRow.tsx";

function formatSongSummary(tracks: ReadonlyArray<Track>): string {
  const totalMs = tracks.reduce((sum, t) => sum + Math.max(0, t.durationMs), 0);
  const minutes = Math.round(totalMs / 60_000);
  let duration: string;
  if (minutes === 0) duration = formatClock(totalMs);
  else if (minutes < 60) duration = `${minutes} min`;
  else if (minutes % 60 === 0) duration = `${minutes / 60} hr`;
  else duration = `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
  return `${tracks.length} ${tracks.length === 1 ? "song" : "songs"} · ${duration}`;
}

type LibraryListTypes = {
  readonly top: {
    readonly filter: LibraryFilter;
  };
  readonly shuffle: {
    readonly filter: LibraryFilter;
    readonly count: number;
    readonly summary: string;
    readonly first: Track;
    readonly second: Track;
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
  const windowSize = useWindowSize();
  const blurredCover = useActiveBlurredCover();

  const authHeader = store.api.getAuthHeader();
  const activeTrackId = state.currentTrack?.id ?? null;
  const narrow = windowSize.width < 385;
  const themeKey = `${theme.dark ? "d" : "l"}:${theme.primary}:${theme.secondaryContainer}:${authHeader ?? ""}`;

  const visibleTracks = useMemo(
    () =>
      filterAndSortTracks({
        tracks: state.tracks,
        favoriteIds: state.favoriteIds,
        pinnedTrackIds: state.pinnedTrackIds,
        filter,
        sort,
        query: "",
      }),
    [state.tracks, state.favoriteIds, state.pinnedTrackIds, filter, sort],
  );

  const visibleAlbums = useMemo(
    () => (filter === "Albums" ? groupAlbums(state.tracks, "", sort) : []),
    [filter, state.tracks, sort],
  );

  const visibleMemories = useMemo(
    () => (filter === "Memories" ? state.memories : []),
    [filter, state.memories],
  );

  const bottomSpacerHeight = state.currentTrack
    ? MINI_PLAYER_HEIGHT + Math.max(insets.bottom, 16) + 28
    : Math.max(insets.bottom, 16) + 20;

  const listItems = useMemo((): ReadonlyArray<ListItem<LibraryListTypes>> => {
    const rows: Array<ListItem<LibraryListTypes>> = [
      {
        key: `top:${filter}`,
        type: "top",
        data: { filter },
      },
    ];

    if (filter === "Albums") {
      if (visibleAlbums.length === 0) {
        rows.push({
          key: "empty-albums",
          type: "empty",
          data: {
            title: "No albums found",
            subtitle: "Pull down to refresh your library.",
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
                  : "Pull down to refresh your library.",
            themeKey,
          },
        });
      } else {
        if (visibleTracks.length > 1) {
          rows.push({
            key: `shuffle:${filter}`,
            type: "shuffle",
            data: {
              filter,
              count: visibleTracks.length,
              summary: formatSongSummary(visibleTracks),
              first: visibleTracks[0]!,
              second: visibleTracks[1] ?? visibleTracks[0]!,
              themeKey,
            },
          });
        }
        for (let index = 0; index < visibleTracks.length; index++) {
          const track = visibleTracks[index]!;
          rows.push({
            key: `trk:${track.id}`,
            type: "track",
            data: {
              track,
              index,
              isActive: track.id === activeTrackId,
              isPlaying: state.audio.isPlaying,
              isFavorite: state.favoriteIds.has(track.id),
              isPinned: state.pinnedTrackIds.has(track.id),
              isPinning: state.pinningTrackIds.has(track.id),
              themeKey,
            },
          });
        }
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
    state.audio.isPlaying,
    state.favoriteIds,
    state.pinnedTrackIds,
    state.pinningTrackIds,
    bottomSpacerHeight,
    themeKey,
  ]);

  const [dataSource] = useState(() => {
    const ds = new ListDataSource<LibraryListTypes>({
      isContentEqualByType: {
        top: (a, b) => a.data.filter === b.data.filter,
        shuffle: (a, b) =>
          a.data.filter === b.data.filter &&
          a.data.count === b.data.count &&
          a.data.summary === b.data.summary &&
          a.data.first.id === b.data.first.id &&
          a.data.second.id === b.data.second.id &&
          a.data.themeKey === b.data.themeKey,
        track: (a, b) =>
          a.data.track === b.data.track &&
          a.data.index === b.data.index &&
          a.data.isActive === b.data.isActive &&
          a.data.isPlaying === b.data.isPlaying &&
          a.data.isFavorite === b.data.isFavorite &&
          a.data.isPinned === b.data.isPinned &&
          a.data.isPinning === b.data.isPinning &&
          a.data.themeKey === b.data.themeKey,
        albumPair: (a, b) =>
          a.data.left === b.data.left &&
          a.data.right === b.data.right &&
          a.data.themeKey === b.data.themeKey,
        memory: (a, b) => a.data.memory === b.data.memory && a.data.themeKey === b.data.themeKey,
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

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronously updates virtualized Library ListDataSource before native paint to avoid tab-switch flicker
  useLayoutEffect(() => {
    dataSource.replaceData(listItems, false);
  }, [dataSource, listItems]);

  const renderers: ListRenderers<LibraryListTypes> = {
    top: () => <View layout={{ height: 4 }} />,
    shuffle: ({ item }) => {
      const { filter: tabName, summary, first, second } = item.data;
      return (
        <View layout={{ marginHorizontal: 10, marginBottom: 4 }}>
          <Pressable
            onPress={() => {
              triggerHaptic("impact");
              store.playShuffledQueue(visibleTracks, filter, true);
            }}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingHorizontal: 10,
              paddingVertical: 8,
              minHeight: 68,
            }}
            style={{ cornerRadius: 16 }}
          >
            <View layout={{ width: 48, height: 48 }}>
              <View layout={{ position: "absolute", top: 0, left: 0 }}>
                <RemoteImage
                  url={store.getTrackCoverUrl(first, 128)}
                  authHeader={authHeader}
                  album={first.album}
                  artist={first.artist}
                  title={first.title}
                  size={34}
                  cornerRadius={8}
                />
              </View>
              <View layout={{ position: "absolute", top: 3, left: 7 }}>
                <RemoteImage
                  url={store.getTrackCoverUrl(second, 128)}
                  authHeader={authHeader}
                  album={second.album}
                  artist={second.artist}
                  title={second.title}
                  size={34}
                  cornerRadius={8}
                />
              </View>
              <View
                layout={{
                  position: "absolute",
                  bottom: 0,
                  right: 0,
                  width: 34,
                  height: 34,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 1,
                }}
                style={{
                  background: theme.primaryContainer,
                  cornerRadius: 10,
                  borderColor: colorWithAlpha("#FFFFFF", theme.dark ? 0.25 : 0.65),
                }}
              >
                <MaterialIcon name="shuffle" size={18} color={theme.onPrimaryContainer} />
              </View>
            </View>
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={15} fontWeight="bold" color={theme.primary} numberOfLines={1}>
                {`Shuffle ${tabName.toLowerCase()}`}
              </Text>
              <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                {summary}
              </Text>
            </View>
          </Pressable>
        </View>
      );
    },
    track: ({ item }) => {
      const { track, index, isActive, isPlaying, isFavorite, isPinned, isPinning } = item.data;
      return (
        <TrackRow
          track={track}
          authHeader={authHeader}
          isActive={isActive}
          isPlaying={isPlaying}
          isFavorite={isFavorite}
          isPinned={isPinned}
          isPinning={isPinning}
          onPress={() => {
            void store.playQueue(visibleTracks, index);
          }}
          onOpenAlbum={() => {
            props.navigation.navigate("AlbumDetail", {
              album: track.album,
              artist: track.artist,
              seedTrackId: track.id,
            });
          }}
          onOpenArtist={() => {
            props.navigation.navigate("ArtistDetail", {
              artist: track.artist,
            });
          }}
          onSaveMemory={() =>
            props.navigation.navigate("SaveMemory", {
              trackId: track.id,
            })
          }
          onOpenAudioSource={() =>
            props.navigation.navigate("AudioSource", {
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
          gap: 16,
          paddingHorizontal: CONTENT_GUTTER,
          paddingBottom: 20,
        }}
      >
        <AlbumCard
          album={item.data.left}
          authHeader={authHeader}
          onPress={() => {
            props.navigation.navigate("AlbumDetail", {
              album: item.data.left.album,
              artist: item.data.left.artist,
              seedTrackId: item.data.left.seed.id,
            });
          }}
        />
        {item.data.right ? (
          <AlbumCard
            album={item.data.right}
            authHeader={authHeader}
            onPress={() => {
              props.navigation.navigate("AlbumDetail", {
                album: item.data.right!.album,
                artist: item.data.right!.artist,
                seedTrackId: item.data.right!.seed.id,
              });
            }}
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
            style={{
              background: colorWithAlpha(theme.surfaceContainer, theme.dark ? 0.65 : 0.78),
              cornerRadius: 18,
            }}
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

  const sortMenuItems = useMemo(
    () =>
      LIBRARY_SORTS.map((s) => ({
        id: s,
        title: s,
        checked: s === sort,
      })),
    [sort],
  );

  const handleSortSelect = (actionId: string) => {
    const picked = LIBRARY_SORTS.find((s) => s === actionId);
    if (picked) {
      triggerHaptic("selection");
      setSort(picked);
    }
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
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: CONTENT_GUTTER,
            paddingRight: 8,
            minHeight: 62,
          }}
        >
          <Text
            fontSize={narrow ? 28 : 32}
            fontWeight="bold"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1 }}
          >
            Library
          </Text>

          <View layout={{ flexDirection: "row", alignItems: "center", gap: 0 }}>
            {narrow ? (
              <ContextMenu
                opensOnTap
                menuGravity="end"
                title="Sort library"
                items={sortMenuItems}
                onSelect={handleSortSelect}
              >
                <M3Button
                  variant="icon"
                  icon="sort"
                  contentDescription={`Sort library (${sort})`}
                  onPress={() => {}}
                />
              </ContextMenu>
            ) : (
              <ContextMenu
                opensOnTap
                menuGravity="end"
                title="Sort library"
                items={sortMenuItems}
                onSelect={handleSortSelect}
              >
                <Pressable
                  onPress={() => {}}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    minHeight: 48,
                    paddingHorizontal: 10,
                    gap: 6,
                  }}
                  style={{ cornerRadius: 24 }}
                >
                  <MaterialIcon name="sort" size={22} color={theme.foreground} />
                  <Text
                    fontSize={14}
                    fontWeight="semibold"
                    color={theme.foreground}
                    numberOfLines={1}
                  >
                    {sort}
                  </Text>
                </Pressable>
              </ContextMenu>
            )}
            <M3Button
              variant="icon"
              icon="search"
              contentDescription="Search"
              onPress={() => {
                triggerHaptic("selection");
                props.navigation.navigate("Search");
              }}
            />
            {state.syncStatus === "syncing" ? (
              <View
                layout={{ width: 40, height: 48, alignItems: "center", justifyContent: "center" }}
              >
                <M3LoadingIndicator size={22} contentDescription="Syncing library" />
              </View>
            ) : null}
            <M3Button
              variant="icon"
              icon="settings"
              contentDescription="Settings"
              onPress={() => {
                triggerHaptic("selection");
                props.navigation.navigate("Settings");
              }}
            />
          </View>
        </View>

        <ScrollView
          showsHorizontalScrollIndicator={false}
          showsVerticalScrollIndicator={false}
          layout={{ flex: 0, flexDirection: "row", width: "100%", height: 58, marginBottom: 4 }}
        >
          <ScrollViewContent
            layout={{
              flexDirection: "row",
              flexShrink: 0,
              alignItems: "flex-start",
              paddingHorizontal: CONTENT_GUTTER,
              paddingTop: 2,
              gap: 6,
            }}
          >
            {LIBRARY_FILTERS.map((item) => {
              const active = item === filter;
              const showOfflineDot = item === "Offline" && offlineProgress.active;
              return (
                <View key={item} layout={{ alignItems: "center", gap: 5 }}>
                  <Pressable
                    onPress={() => {
                      triggerHaptic("selection");
                      setFilter(item);
                    }}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      minWidth: 48,
                      minHeight: 48,
                      paddingHorizontal: narrow ? 12 : 14,
                      gap: 6,
                    }}
                    style={{
                      background: active
                        ? theme.secondaryContainer
                        : colorWithAlpha(theme.surfaceContainer, theme.dark ? 0.6 : 0.72),
                      cornerRadius: 24,
                    }}
                  >
                    <Text
                      fontSize={narrow ? 13 : 14}
                      fontWeight={active ? "bold" : "semibold"}
                      color={active ? theme.onSecondaryContainer : theme.muted}
                      numberOfLines={1}
                    >
                      {item}
                    </Text>
                    {showOfflineDot ? (
                      <View
                        layout={{ width: 7, height: 7 }}
                        style={{ background: theme.primary, cornerRadius: 4 }}
                      />
                    ) : null}
                  </Pressable>
                  <View
                    isUserInteractionEnabled={false}
                    layout={{ width: 22, height: 2.5 }}
                    style={{
                      background: active ? theme.primary : undefined,
                      cornerRadius: 2,
                      opacity: active ? 0.9 : 0,
                    }}
                  />
                </View>
              );
            })}
          </ScrollViewContent>
        </ScrollView>

        {state.syncStatus === "offline" || state.syncStatus === "error" ? (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              marginHorizontal: CONTENT_GUTTER,
              marginBottom: 8,
              paddingLeft: 14,
              paddingRight: 8,
              paddingVertical: 6,
              gap: 8,
            }}
            style={{
              background:
                state.syncStatus === "error" ? theme.errorContainer : theme.surfaceContainerHigh,
              cornerRadius: 16,
            }}
          >
            <Text
              fontSize={13}
              color={state.syncStatus === "error" ? theme.onErrorContainer : theme.foreground}
              numberOfLines={2}
              layout={{ flex: 1 }}
            >
              {state.syncStatus === "offline"
                ? "Offline mode · showing saved library"
                : "Could not sync with server"}
            </Text>
            <M3Button
              variant="text"
              label="Retry"
              contentDescription="Retry library sync"
              onPress={() => {
                triggerHaptic("selection");
                void store.syncAll();
              }}
            />
          </View>
        ) : null}

        {offlineProgress.active && offlineProgress.total > 0 ? (
          <View
            layout={{
              marginHorizontal: CONTENT_GUTTER,
              marginBottom: 8,
              paddingHorizontal: 14,
              paddingVertical: 10,
              gap: 6,
            }}
            style={{
              background: colorWithAlpha(theme.surfaceContainer, theme.dark ? 0.78 : 0.88),
              cornerRadius: 16,
            }}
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

        <GraceListHost showScrollBar layout={{ flex: 1 }}>
          <List
            dataSource={dataSource}
            renderers={renderers}
            anchorItem={{ type: "top", key: `top:${filter}`, alignment: 0 }}
            contentPadding={{ top: 4 }}
            refreshControl={{
              refreshing: state.syncStatus === "syncing",
              onRefresh: () => {
                triggerHaptic("selection");
                void store.syncAll();
              },
              tintColor: theme.primary,
            }}
            layout={{ flex: 1 }}
          />
        </GraceListHost>
      </View>
    </View>
  );
}

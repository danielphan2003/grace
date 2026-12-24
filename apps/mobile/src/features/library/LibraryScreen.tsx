import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { filterTracksByEnvironment, foldSearchText } from "@grace/client-runtime";
import type { MusicMemory, Track } from "@grace/contracts";
import {
  Image,
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "nitro-ui-renderer";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { gracePlatform } from "../../platform/native.ts";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import {
  getGraceStore,
  LIBRARY_FILTERS,
  LIBRARY_SORTS,
  type LibraryFilter,
  pickAndScanLocalAudioFolder,
  shallowEqualRecord,
  useActiveBlurredCover,
  useGraceSelector,
  useOfflineReconcileProgress,
} from "../../state/graceStore.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GraceListHost } from "../../ui/GraceListHost.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup } from "../../ui/M3ButtonGroup.tsx";
import { M3WavyProgress } from "../../ui/M3WavyProgress.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { SwipeActions, type SwipeActionSpec } from "../../ui/SwipeActions.tsx";
import { CONTENT_GUTTER, MINI_PLAYER_HEIGHT, useSafeAreaInsets, useTheme } from "../../ui/theme.ts";
import { type NativeMenuAction, triggerHaptic } from "../../ui/uikit.ts";
import { formatClock } from "../player/playerMotion.logic.ts";
import { AlbumCard } from "./AlbumCard.tsx";
import {
  type AlbumSummary,
  chunkPairs,
  filterAndSortTracks,
  filterMemoriesByEnvironment,
  getFilterableEnvironments,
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
  readonly suggestions: {
    readonly title: string;
    readonly subtitle: string;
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
    readonly isUnavailable: boolean;
    readonly themeKey: string;
  };
  readonly albumPair: {
    readonly left: AlbumSummary;
    readonly right: AlbumSummary | null;
    readonly themeKey: string;
  };
  readonly memory: {
    readonly memory: MusicMemory;
    readonly linkedTrack: Track | null;
    readonly isActive: boolean;
    readonly isPlaying: boolean;
    readonly isFavorite: boolean;
    readonly themeKey: string;
  };
  readonly searchCatalog: {
    readonly query: string;
    readonly themeKey: string;
  };
  readonly empty: {
    readonly title: string;
    readonly subtitle: string;
    readonly showOnboardingActions?: boolean;
    readonly themeKey: string;
  };
  readonly spacer: {
    readonly height: number;
  };
};

function IdentifySong() {
  const store = getGraceStore();
  const theme = useTheme();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function capture() {
    const api = store.getApiForCapability("recognition");
    if (!api || busy) return;
    setBusy(true);
    setMessage("");
    try {
      const audioBase64 = await gracePlatform().captureSong();
      if (!audioBase64) return;
      if (audioBase64 === "denied" || audioBase64 === "error") {
        setMessage("Check microphone access and try again.");
        return;
      }
      setMessage("Identifying song...");
      const { song } = await api.identifySong({
        audioBase64,
        mimeType: "audio/mp4",
        saveMemory: true,
      });
      if (song) {
        setMessage("Saved " + song.title + " by " + song.artist);
        await store.loadMemories();
      } else setMessage("No match. Try closer to the music.");
    } catch {
      setMessage("Could not identify this clip. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <View
      layout={{
        marginHorizontal: CONTENT_GUTTER,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
      }}
    >
      <M3Button
        variant="text"
        label="Identify and save"
        icon="music_note"
        enabled={!busy}
        onPress={() => void capture()}
      />
      {message ? (
        <Text fontSize={13} color={theme.muted} numberOfLines={2} layout={{ flex: 1 }}>
          {message}
        </Text>
      ) : null}
    </View>
  );
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

const OfflineProgressBanner = memo(function OfflineProgressBanner() {
  const offlineProgress = useOfflineReconcileProgress();
  const theme = useTheme();
  if (!offlineProgress.active || offlineProgress.total <= 0) return null;
  return (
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
  );
});

export function LibraryScreen(props: { readonly navigation: RootNavigationProp }) {
  const store = getGraceStore();
  const { filter, sort, setFilter, setSort } = useAppPrefs();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const blurredCover = useActiveBlurredCover();
  const [searchQuery, setSearchQuery] = useState("");
  const [userRefreshing, setUserRefreshing] = useState(false);
  const trimmedSearch = searchQuery.trim();
  const hasSearch = trimmedSearch.length > 0;

  const state = useGraceSelector(
    (s) => ({
      tracks: s.tracks,
      favoriteIds: s.favoriteIds,
      pinnedTrackIds: s.pinnedTrackIds,
      pinningTrackIds: s.pinningTrackIds,
      unavailableTrackIds: s.unavailableTrackIds,
      environments: s.environments,
      environmentFilter: s.environmentFilter,
      trackEnvironments: s.trackEnvironments,
      memories: s.memories,
      connected: s.connected,
      localTrackCount: s.localTrackCount,
      syncStatus: s.syncStatus,
      activeTrackId: s.currentTrack?.id ?? null,
      hasCurrentTrack: s.currentTrack !== null,
      isPlaying: s.audio.isPlaying,
      canAcquisition: s.effectiveCapabilities.acquisition,
      canRecognition: s.effectiveCapabilities.recognition,
      smartSuggestions: s.mlSettings.smartSuggestions,
      telemetryRevision: s.telemetryRevision,
      searchIndex: hasSearch ? s.searchIndex : undefined,
    }),
    shallowEqualRecord,
  );

  const activeTrackId = state.activeTrackId;
  const envStateKey = state.environments.map((e) => `${e.id}:${e.status}`).join(",");
  const themeKey = `${theme.dark ? "d" : "l"}:${theme.primary}:${theme.secondaryContainer}:${envStateKey}`;

  const filterableEnvs = useMemo(
    () => getFilterableEnvironments(state.environments),
    [state.environments],
  );
  const showEnvPills = filterableEnvs.length > 1;
  const activeEnvFilter =
    state.environmentFilter !== "all" &&
    filterableEnvs.some((env) => env.id === state.environmentFilter)
      ? state.environmentFilter
      : "all";

  const favIdsForFilter = filter === "Favorites" ? state.favoriteIds : EMPTY_STRING_SET;
  const pinnedIdsForFilter = filter === "Offline" ? state.pinnedTrackIds : EMPTY_STRING_SET;
  const searchIndexForFilter = hasSearch ? state.searchIndex : undefined;

  const visibleTracks = useMemo(
    () =>
      filterAndSortTracks({
        tracks: state.tracks,
        favoriteIds: favIdsForFilter,
        pinnedTrackIds: pinnedIdsForFilter,
        filter,
        sort,
        query: trimmedSearch,
        environmentFilter: activeEnvFilter,
        trackEnvironments: state.trackEnvironments,
        searchIndex: searchIndexForFilter,
        alreadySortedByTitle: true,
      }),
    [
      state.tracks,
      favIdsForFilter,
      pinnedIdsForFilter,
      filter,
      sort,
      trimmedSearch,
      activeEnvFilter,
      state.trackEnvironments,
      searchIndexForFilter,
    ],
  );

  const visibleAlbums = useMemo(() => {
    if (filter !== "Albums") return [];
    const envTracks =
      activeEnvFilter === "all"
        ? state.tracks
        : filterTracksByEnvironment(state.tracks, state.trackEnvironments, activeEnvFilter);
    return groupAlbums(envTracks, trimmedSearch, sort, searchIndexForFilter);
  }, [
    filter,
    state.tracks,
    state.trackEnvironments,
    activeEnvFilter,
    trimmedSearch,
    sort,
    searchIndexForFilter,
  ]);

  const visibleMemories = useMemo(() => {
    if (filter !== "Memories") return [];
    return filterMemoriesByEnvironment(
      state.memories,
      activeEnvFilter,
      state.trackEnvironments,
      trimmedSearch,
    );
  }, [filter, state.memories, activeEnvFilter, state.trackEnvironments, trimmedSearch]);

  const suggestedCard = useMemo(() => {
    if (filter !== "Songs" || hasSearch || !state.smartSuggestions || visibleTracks.length < 3) {
      return null;
    }
    // Depend on tracks, favorites, active track, and ML telemetry revision only;
    // avoid re-scoring thousands of tracks on play/pause or offline download ticks.
    void state.tracks;
    void state.favoriteIds;
    void state.telemetryRevision;
    void activeTrackId;
    const picks = store.getSuggestions(6);
    if (picks.length === 0) return null;
    const top = picks[0]!;
    const second = picks[1]?.track ?? top.track;
    return {
      key: `suggestions:${state.telemetryRevision}`,
      title: "Suggested for now",
      subtitle: `${top.tag} · ${top.track.title}`,
      first: top.track,
      second,
    };
  }, [
    filter,
    hasSearch,
    state.smartSuggestions,
    visibleTracks.length,
    state.tracks,
    state.favoriteIds,
    state.telemetryRevision,
    activeTrackId,
    store,
  ]);

  const bottomSpacerHeight = state.hasCurrentTrack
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
        const tracksById = new Map<string, Track>();
        const tracksBySignature = new Map<string, Track>();
        for (const track of state.tracks) {
          tracksById.set(track.id, track);
          const sig = `${foldSearchText(track.title)}\0${foldSearchText(track.artist)}`;
          if (!tracksBySignature.has(sig)) tracksBySignature.set(sig, track);
        }
        for (const memory of visibleMemories) {
          const linkedTrack =
            (memory.trackId !== undefined ? tracksById.get(memory.trackId) : undefined) ??
            tracksBySignature.get(
              `${foldSearchText(memory.recognizedTitle)}\0${foldSearchText(memory.recognizedArtist)}`,
            ) ??
            null;
          const isActive = linkedTrack !== null && linkedTrack.id === activeTrackId;
          rows.push({
            key: `mem:${memory.id}`,
            type: "memory",
            data: {
              memory,
              linkedTrack,
              isActive,
              isPlaying: isActive && state.isPlaying,
              isFavorite: linkedTrack !== null && state.favoriteIds.has(linkedTrack.id),
              themeKey,
            },
          });
        }
      }
    } else {
      if (visibleTracks.length === 0) {
        const isUnconfiguredLocal = !state.connected && state.localTrackCount === 0;
        rows.push({
          key: `empty-${filter}`,
          type: "empty",
          data: {
            title: isUnconfiguredLocal
              ? "Your library is empty"
              : filter === "Favorites"
                ? "No favorites yet"
                : filter === "Offline"
                  ? "No offline songs"
                  : "No songs found",
            subtitle: isUnconfiguredLocal
              ? "Import an on-device music folder or connect a Grace server."
              : filter === "Favorites"
                ? "Tap the heart on any song to keep it here."
                : filter === "Offline"
                  ? "Save songs offline or pick an offline policy in Settings."
                  : "Pull down to refresh your library.",
            showOnboardingActions: isUnconfiguredLocal,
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
        if (suggestedCard) {
          rows.push({
            key: suggestedCard.key,
            type: "suggestions",
            data: {
              title: suggestedCard.title,
              subtitle: suggestedCard.subtitle,
              first: suggestedCard.first,
              second: suggestedCard.second,
              themeKey,
            },
          });
        }
        for (let index = 0; index < visibleTracks.length; index++) {
          const track = visibleTracks[index]!;
          const isActive = track.id === activeTrackId;
          rows.push({
            key: `trk:${track.id}`,
            type: "track",
            data: {
              track,
              index,
              isActive,
              isPlaying: isActive && state.isPlaying,
              isFavorite: state.favoriteIds.has(track.id),
              isPinned: state.pinnedTrackIds.has(track.id),
              isPinning: state.pinningTrackIds.has(track.id),
              isUnavailable: state.unavailableTrackIds.has(track.id),
              themeKey,
            },
          });
        }
      }
    }

    if (trimmedSearch.length >= 2 && state.canAcquisition) {
      rows.push({
        key: `search-catalog:${trimmedSearch}`,
        type: "searchCatalog",
        data: { query: trimmedSearch, themeKey },
      });
    }

    rows.push({
      key: "bottom-spacer",
      type: "spacer",
      data: { height: bottomSpacerHeight },
    });

    return rows;
  }, [
    filter,
    trimmedSearch,
    visibleAlbums,
    visibleMemories,
    visibleTracks,
    suggestedCard,
    activeTrackId,
    state.isPlaying,
    state.favoriteIds,
    state.pinnedTrackIds,
    state.pinningTrackIds,
    state.unavailableTrackIds,
    state.connected,
    state.localTrackCount,
    state.canAcquisition,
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
        suggestions: (a, b) =>
          a.data.title === b.data.title &&
          a.data.subtitle === b.data.subtitle &&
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
          a.data.isUnavailable === b.data.isUnavailable &&
          a.data.themeKey === b.data.themeKey,
        albumPair: (a, b) =>
          a.data.left === b.data.left &&
          a.data.right === b.data.right &&
          a.data.themeKey === b.data.themeKey,
        memory: (a, b) =>
          a.data.memory === b.data.memory &&
          a.data.linkedTrack === b.data.linkedTrack &&
          a.data.isActive === b.data.isActive &&
          a.data.isPlaying === b.data.isPlaying &&
          a.data.isFavorite === b.data.isFavorite &&
          a.data.themeKey === b.data.themeKey,
        searchCatalog: (a, b) =>
          a.data.query === b.data.query && a.data.themeKey === b.data.themeKey,
        empty: (a, b) =>
          a.data.title === b.data.title &&
          a.data.subtitle === b.data.subtitle &&
          a.data.showOnboardingActions === b.data.showOnboardingActions &&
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

  const visibleTracksRef = useRef(visibleTracks);
  visibleTracksRef.current = visibleTracks;
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const navigationRef = useRef(props.navigation);
  navigationRef.current = props.navigation;

  const renderers = useMemo<ListRenderers<LibraryListTypes>>(
    () => ({
      top: () => <View layout={{ height: 4 }} />,
      shuffle: ({ item }) => {
        const { filter: tabName, summary, first, second } = item.data;
        return (
          <View layout={{ marginHorizontal: 10, marginBottom: 4 }}>
            <Pressable
              onPress={() => {
                triggerHaptic("impact");
                store.playShuffledQueue(visibleTracksRef.current, filterRef.current, true);
              }}
              onLongPress={() => {
                triggerHaptic("impact");
                store.playShuffledQueue(visibleTracksRef.current, filterRef.current, true, {
                  ignoreTiering: true,
                });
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
                    url={store.getCoverUrlForTrack(first, 128)}
                    authHeader={store.getAuthHeaderForTrack(first)}
                    album={first.album}
                    artist={first.artist}
                    title={first.title}
                    size={34}
                    cornerRadius={8}
                  />
                </View>
                <View layout={{ position: "absolute", top: 3, left: 7 }}>
                  <RemoteImage
                    url={store.getCoverUrlForTrack(second, 128)}
                    authHeader={store.getAuthHeaderForTrack(second)}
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
      suggestions: ({ item }) => {
        const { title, subtitle, first, second } = item.data;
        return (
          <View layout={{ marginHorizontal: 10, marginBottom: 4 }}>
            <Pressable
              onPress={() => {
                triggerHaptic("impact");
                store.playSuggestions(0);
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
                    url={store.getCoverUrlForTrack(first, 128)}
                    authHeader={store.getAuthHeaderForTrack(first)}
                    album={first.album}
                    artist={first.artist}
                    title={first.title}
                    size={34}
                    cornerRadius={8}
                  />
                </View>
                <View layout={{ position: "absolute", top: 3, left: 7 }}>
                  <RemoteImage
                    url={store.getCoverUrlForTrack(second, 128)}
                    authHeader={store.getAuthHeaderForTrack(second)}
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
                  <MaterialIcon name="auto_awesome" size={18} color={theme.onPrimaryContainer} />
                </View>
              </View>
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={15} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
                  {title}
                </Text>
                <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                  {subtitle}
                </Text>
              </View>
            </Pressable>
          </View>
        );
      },
      track: ({ item }) => {
        const {
          track,
          index,
          isActive,
          isPlaying,
          isFavorite,
          isPinned,
          isPinning,
          isUnavailable,
        } = item.data;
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
              void store.playQueue(visibleTracksRef.current, index);
            }}
            onOpenAlbum={() => {
              navigationRef.current.navigate("AlbumDetail", {
                album: track.album,
                artist: track.artist,
                seedTrackId: track.id,
              });
            }}
            onOpenArtist={() => {
              navigationRef.current.navigate("ArtistDetail", {
                artist: track.artist,
              });
            }}
            onSaveMemory={() =>
              navigationRef.current.navigate("SaveMemory", {
                trackId: track.id,
              })
            }
            onOpenAudioSource={() =>
              navigationRef.current.navigate("AudioSource", {
                trackId: track.id,
              })
            }
            onRefetchMetadata={() =>
              navigationRef.current.navigate("RefetchMetadata", {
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
            onPress={() => {
              navigationRef.current.navigate("AlbumDetail", {
                album: item.data.left.album,
                artist: item.data.left.artist,
                seedTrackId: item.data.left.seed.id,
              });
            }}
          />
          {item.data.right ? (
            <AlbumCard
              album={item.data.right}
              onPress={() => {
                navigationRef.current.navigate("AlbumDetail", {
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
        const { memory, linkedTrack, isActive, isPlaying, isFavorite } = item.data;
        const coverUrl = linkedTrack ? store.getCoverUrlForTrack(linkedTrack, 128) : null;
        const authHeader = linkedTrack ? store.getAuthHeaderForTrack(linkedTrack) : null;
        const dateLabel = new Intl.DateTimeFormat(undefined, {
          month: "short",
          day: "numeric",
          year: "numeric",
        }).format(memory.heardAtMs);

        const getMenuItems = (): ReadonlyArray<NativeMenuAction> => {
          const actions: Array<NativeMenuAction> = [];
          if (linkedTrack) {
            actions.push(
              { id: "play", title: "Play", icon: "play_arrow" },
              { id: "playNext", title: "Play next", icon: "playlist_play" },
              { id: "addQueue", title: "Add to queue", icon: "playlist_add" },
              {
                id: "favorite",
                title: isFavorite ? "Remove from favorites" : "Add to favorites",
                icon: isFavorite ? "favorite" : "favorite_border",
              },
            );
            if (linkedTrack.album.trim()) {
              actions.push({
                id: "album",
                title: "Go to album",
                subtitle: linkedTrack.album,
                icon: "album",
              });
            }
            if (linkedTrack.artist.trim()) {
              actions.push({
                id: "artist",
                title: "Go to artist",
                subtitle: linkedTrack.artist,
                icon: "person",
              });
            }
          } else {
            actions.push({
              id: "search",
              title: "Search for song",
              icon: "search",
            });
          }
          actions.push(
            { id: "details", title: "Memory details", icon: "location_on" },
            { id: "delete", title: "Delete memory", icon: "delete_outline", destructive: true },
          );
          return actions;
        };

        const handleMenuSelect = (actionId: string) => {
          triggerHaptic("selection");
          if (actionId === "play" && linkedTrack) {
            void store.playQueue([linkedTrack], 0);
          } else if (actionId === "playNext" && linkedTrack) {
            store.playNext(linkedTrack);
          } else if (actionId === "addQueue" && linkedTrack) {
            store.addToQueue(linkedTrack);
          } else if (actionId === "favorite" && linkedTrack) {
            void store.toggleFavorite(linkedTrack.id);
          } else if (actionId === "album" && linkedTrack) {
            navigationRef.current.navigate("AlbumDetail", {
              album: linkedTrack.album,
              artist: linkedTrack.artist,
              seedTrackId: linkedTrack.id,
            });
          } else if (actionId === "artist" && linkedTrack) {
            navigationRef.current.navigate("ArtistDetail", { artist: linkedTrack.artist });
          } else if (actionId === "search") {
            navigationRef.current.navigate("Search", {
              initialQuery: `${memory.recognizedTitle} ${memory.recognizedArtist}`.trim(),
            });
          } else if (actionId === "details") {
            navigationRef.current.navigate("MemoryDetail", { memoryId: memory.id });
          } else if (actionId === "delete") {
            triggerHaptic("impact");
            void store.deleteMemory(memory.id);
          }
        };

        // Swiping left reveals Delete (index 0); swiping right queues the linked track (index 1).
        const swipeActions: Array<SwipeActionSpec> = [
          {
            id: "delete",
            title: "Delete",
            accessibilityLabel: `Delete memory for ${memory.recognizedTitle}`,
            icon: "delete_outline",
            tone: "danger",
            fullSwipe: "dismiss",
          },
        ];
        if (linkedTrack) {
          swipeActions.push({
            id: "playNext",
            title: "Play next",
            accessibilityLabel: `Play ${memory.recognizedTitle} next`,
            icon: "playlist_play",
            tone: "primary",
            fullSwipe: "close",
          });
        }

        return (
          <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingBottom: 10 }}>
            <SwipeActions
              actions={swipeActions}
              resetKey={memory.id}
              onAction={(actionId) => {
                if (actionId === "delete") {
                  triggerHaptic("impact");
                  void store.deleteMemory(memory.id);
                } else if (actionId === "playNext" && linkedTrack) {
                  triggerHaptic("selection");
                  store.playNext(linkedTrack);
                }
              }}
            >
              <ContextMenu
                title={memory.recognizedTitle}
                items={getMenuItems}
                onSelect={handleMenuSelect}
              >
                <Pressable
                  onPress={() => {
                    triggerHaptic("selection");
                    if (linkedTrack) {
                      void store.playQueue([linkedTrack], 0);
                    } else {
                      navigationRef.current.navigate("MemoryDetail", { memoryId: memory.id });
                    }
                  }}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    padding: 12,
                  }}
                  style={{
                    background: isActive
                      ? colorWithAlpha(theme.primaryContainer, theme.dark ? 0.42 : 0.6)
                      : colorWithAlpha(theme.surfaceContainer, theme.dark ? 0.65 : 0.78),
                    cornerRadius: 18,
                  }}
                >
                  <RemoteImage
                    url={coverUrl}
                    authHeader={authHeader}
                    album={linkedTrack?.album ?? ""}
                    artist={memory.recognizedArtist}
                    title={memory.recognizedTitle}
                    size={52}
                    cornerRadius={12}
                  />
                  <View layout={{ flex: 1, gap: 3 }}>
                    <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      {isActive && isPlaying ? (
                        <MaterialIcon name="graphic_eq" size={15} color={theme.primary} />
                      ) : null}
                      <Text
                        fontSize={15}
                        fontWeight="bold"
                        color={isActive ? theme.primary : theme.foreground}
                        numberOfLines={1}
                        layout={{ flex: 1 }}
                      >
                        {memory.recognizedTitle}
                      </Text>
                    </View>
                    <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                      {memory.recognizedArtist}
                    </Text>
                    <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text fontSize={12} color={theme.muted} numberOfLines={1}>
                        {dateLabel}
                      </Text>
                      {memory.placeLabel ? (
                        <>
                          <Text fontSize={12} color={theme.muted}>
                            ·
                          </Text>
                          <MaterialIcon name="location_on" size={13} color={theme.primary} />
                          <Text
                            fontSize={12}
                            fontWeight="semibold"
                            color={theme.primary}
                            numberOfLines={1}
                            layout={{ flex: 1 }}
                          >
                            {memory.placeLabel}
                          </Text>
                        </>
                      ) : null}
                    </View>
                    {memory.note ? (
                      <Text fontSize={13} color={theme.foreground} numberOfLines={2}>
                        {memory.note}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              </ContextMenu>
            </SwipeActions>
          </View>
        );
      },
      searchCatalog: ({ item }) => (
        <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingTop: 6, paddingBottom: 8 }}>
          <Pressable
            onPress={() => {
              triggerHaptic("selection");
              navigationRef.current.navigate("Search", { initialQuery: item.data.query });
            }}
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingHorizontal: 14,
              paddingVertical: 12,
              minHeight: 54,
            }}
            style={{
              background: theme.surfaceContainerHigh,
              cornerRadius: 18,
            }}
          >
            <MaterialIcon name="public" size={20} color={theme.primary} />
            <Text
              fontSize={14}
              fontWeight="semibold"
              color={theme.foreground}
              numberOfLines={1}
              layout={{ flex: 1 }}
            >
              {`Search On Demand for "${item.data.query}"`}
            </Text>
            <MaterialIcon name="chevron_right" size={20} color={theme.muted} />
          </Pressable>
        </View>
      ),
      empty: ({ item }) => (
        <View
          layout={{
            paddingHorizontal: 32,
            paddingVertical: 56,
            alignItems: "center",
            gap: 10,
          }}
        >
          <Text fontSize={18} fontWeight="semibold" color={theme.foreground} textAlign="center">
            {item.data.title}
          </Text>
          <Text fontSize={14} color={theme.muted} textAlign="center" numberOfLines={0}>
            {item.data.subtitle}
          </Text>
          {item.data.showOnboardingActions ? (
            <View layout={{ flexDirection: "row", gap: 10, paddingTop: 8 }}>
              <M3Button
                variant="tonal"
                label="Import folder"
                icon="folder_open"
                onPress={() => {
                  triggerHaptic("selection");
                  void pickAndScanLocalAudioFolder();
                }}
              />
              <M3Button
                variant="outlined"
                label="Add server"
                icon="add"
                onPress={() => {
                  triggerHaptic("selection");
                  navigationRef.current.navigate("AddEnvironment");
                }}
              />
            </View>
          ) : null}
        </View>
      ),
      spacer: ({ item }) => <View layout={{ height: item.data.height }} />,
    }),
    [store, theme],
  );

  const sortFilterItems = useMemo(
    () =>
      LIBRARY_SORTS.map((s) => ({
        id: s,
        title: s,
        group: "sort",
        on: s === sort,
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
      <NavigationBar
        title="Library"
        subtitle={userRefreshing ? "Syncing..." : undefined}
        search={{
          placeholder: "Search library",
          onChange: setSearchQuery,
          onSubmit: (submitted) => {
            const cleaned = submitted.trim();
            if (cleaned.length > 0) {
              triggerHaptic("selection");
              props.navigation.navigate("Search", { initialQuery: cleaned });
            }
          },
        }}
        filters={{
          title: "Sort library",
          items: sortFilterItems,
          onSelect: handleSortSelect,
        }}
        actions={[
          {
            id: "settings",
            title: "Settings",
            icon: "settings",
            onPress: () => {
              triggerHaptic("selection");
              props.navigation.navigate("Settings");
            },
          },
        ]}
      />

      {blurredCover ? (
        <Image
          image={blurredCover}
          resizeMode="cover"
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          style={{ opacity: theme.dark ? 0.08 : 0.05 }}
        />
      ) : null}

      <View
        layout={{
          flex: 1,
          paddingTop: 10,
        }}
      >
        <M3ButtonGroup
          scrollable
          items={LIBRARY_FILTERS.map((item) => ({ label: item }))}
          selectedIndex={Math.max(0, LIBRARY_FILTERS.indexOf(filter))}
          onSelect={(index) => {
            const picked = LIBRARY_FILTERS[index];
            if (!picked) return;
            triggerHaptic("selection");
            setFilter(picked);
          }}
          layout={{ marginHorizontal: CONTENT_GUTTER, marginBottom: 8 }}
        />

        {showEnvPills ? (
          <M3ButtonGroup
            scrollable
            items={[{ label: "All" }, ...filterableEnvs.map((env) => ({ label: env.name }))]}
            selectedIndex={Math.max(
              0,
              [{ id: "all" }, ...filterableEnvs].findIndex((env) => env.id === activeEnvFilter),
            )}
            onSelect={(index) => {
              const picked = [{ id: "all" }, ...filterableEnvs][index];
              if (!picked) return;
              triggerHaptic("selection");
              store.setEnvironmentFilter(picked.id);
            }}
            layout={{ marginHorizontal: CONTENT_GUTTER, marginBottom: 8 }}
          />
        ) : null}

        {filter === "Memories" && state.canRecognition ? <IdentifySong /> : null}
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

        <OfflineProgressBanner />

        <GraceListHost
          showScrollBar={listItems.length > 12}
          refreshEnabled
          refreshing={userRefreshing}
          onRefresh={() => {
            triggerHaptic("selection");
            setUserRefreshing(true);
            void store.syncAll().finally(() => {
              setUserRefreshing(false);
            });
          }}
          layout={{ flex: 1 }}
        >
          <List
            dataSource={dataSource}
            renderers={renderers}
            anchorItem={{ type: "top", key: `top:${filter}`, alignment: 0 }}
            contentPadding={{ top: 4 }}
            layout={{ flex: 1 }}
          />
        </GraceListHost>
      </View>
    </View>
  );
}

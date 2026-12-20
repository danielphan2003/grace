// @effect-diagnostics globalTimers:off globalDate:off globalRandom:off -- debounces Search queries, formats memory dates, and picks a random shuffle start track in UI.
import { useEffect, useMemo, useState } from "react";
import {
  foldSearchText,
  formatBytes,
  formatDuration,
  isOnDemandTrackId,
  type OnDemandCatalogSong,
} from "@grace/client-runtime";
import type { MusicMemory, Track, TrackId } from "@grace/contracts";
import {
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  useSafeAreaInsets,
  View,
} from "nitro-ui-renderer";
import {
  getGraceStore,
  LIBRARY_FILTERS,
  type LibraryFilter,
  type LibrarySort,
  useGraceState,
} from "../state/graceStore.ts";
import { FavoriteHeartButton, Glass, GlyphButton } from "../ui/Glass.tsx";
import { M3EButton } from "../ui/M3E.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { RemoteImage } from "../ui/RemoteImage.tsx";
import { CONTENT_GUTTER, CONTROL_GUTTER, type GracePalette } from "../ui/theme.ts";

declare function setTimeout(callback: () => void, ms: number): unknown;
declare function clearTimeout(handle: unknown): void;

export type CollectionRoute =
  | { readonly kind: "library" }
  | { readonly kind: "search" }
  | {
      readonly kind: "album";
      readonly album: string;
      readonly artist: string;
      readonly seed: Track;
    }
  | { readonly kind: "artist"; readonly artist: string };

export type MenuPanel =
  | { readonly kind: "sort" }
  | { readonly kind: "playback" }
  | { readonly kind: "pair" }
  | { readonly kind: "track"; readonly track: Track }
  | { readonly kind: "memory"; readonly track: Track }
  | { readonly kind: "audioSource"; readonly track: Track };

function sortTracks(
  tracks: ReadonlyArray<Track>,
  sort: LibrarySort,
  byAlbum = false,
): ReadonlyArray<Track> {
  const list = [...tracks];
  const cmpStr = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
  list.sort((a, b) => {
    switch (sort) {
      case "Newest":
        return b.updatedAtMs - a.updatedAtMs || cmpStr(a.id, b.id);
      case "Oldest":
        return a.updatedAtMs - b.updatedAtMs || cmpStr(a.id, b.id);
      case "Title":
        return (
          cmpStr(byAlbum ? a.album : a.title, byAlbum ? b.album : b.title) || cmpStr(a.id, b.id)
        );
      case "Artist":
        return (
          cmpStr(a.artist, b.artist) ||
          cmpStr(byAlbum ? a.album : a.title, byAlbum ? b.album : b.title) ||
          cmpStr(a.id, b.id)
        );
    }
  });
  return list;
}

function groupAlbums(tracks: ReadonlyArray<Track>, sort: LibrarySort): ReadonlyArray<Track> {
  const map = new Map<string, Track>();
  for (const track of tracks) {
    const key = `${track.artist.toLowerCase()}::${track.album.toLowerCase()}`;
    const prev = map.get(key);
    if (!prev || track.updatedAtMs > prev.updatedAtMs) {
      map.set(key, track);
    }
  }
  return sortTracks([...map.values()], sort, true);
}

function songSummary(songs: ReadonlyArray<Track>): string {
  const totalMs = songs.reduce((sum, s) => sum + Math.max(0, s.durationMs), 0);
  const minutes = Math.round(totalMs / 60_000);
  const duration =
    minutes === 0
      ? formatDuration(totalMs)
      : minutes < 60
        ? `${minutes} min`
        : minutes % 60 === 0
          ? `${minutes / 60} hr`
          : `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
  return `${songs.length} ${songs.length === 1 ? "song" : "songs"} · ${duration}`;
}

function formatMemoryDate(ms: number): string {
  try {
    return new Date(ms).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  } catch {
    return "";
  }
}

export function CollectionScreen({
  palette,
  route,
  filter,
  sort,
  onSelectFilter,
  onNavigate,
  onBack,
  onShowPanel,
  onExpandPlayer,
}: {
  readonly palette: GracePalette;
  readonly route: CollectionRoute;
  readonly filter: LibraryFilter;
  readonly sort: LibrarySort;
  readonly onSelectFilter: (filter: LibraryFilter) => void;
  readonly onNavigate: (route: CollectionRoute) => void;
  readonly onBack: () => void;
  readonly onShowPanel: (panel: MenuPanel) => void;
  readonly onExpandPlayer: () => void;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const insets = useSafeAreaInsets();
  const [searchQuery, setSearchQuery] = useState("");
  const authHeader = store.api.getAuthHeader();

  const isLibrary = route.kind === "library";
  const isSearch = route.kind === "search";
  const isAlbum = route.kind === "album";
  const isArtist = route.kind === "artist";
  const isMemories = isLibrary && filter === "Memories";
  const isAlbumsTab = isLibrary && filter === "Albums";
  const isOfflineTab = isLibrary && filter === "Offline";

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads Music Memories from server when opening the Memories tab
  useEffect(() => {
    if (isMemories) {
      void store.loadMemories();
    }
  }, [isMemories, store]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- debounces On Demand catalog search inside the Search route
  useEffect(() => {
    if (!isSearch) return;
    const trimmed = searchQuery.trim();
    if (trimmed.length < 2) {
      void store.searchOnDemand("");
      return;
    }
    const timer = setTimeout(() => {
      void store.searchOnDemand(trimmed);
    }, 250);
    return () => clearTimeout(timer);
  }, [isSearch, searchQuery, store]);

  const tracksById = useMemo(() => {
    const map = new Map<TrackId, Track>();
    for (const track of state.tracks) map.set(track.id, track);
    return map;
  }, [state.tracks]);

  const displayedTracks = useMemo<ReadonlyArray<Track>>(() => {
    if (isSearch) {
      const trimmed = searchQuery.trim();
      if (!trimmed) {
        const seen = new Set<string>();
        const recent: Array<Track> = [];
        for (const id of state.recentTrackIds) {
          if (seen.has(id)) continue;
          const found = tracksById.get(id);
          if (found) {
            seen.add(id);
            recent.push(found);
          }
        }
        return recent;
      }
      const tokens = foldSearchText(trimmed).split(/\s+/u).filter(Boolean);
      const matches = state.tracks.filter((track) => {
        const indexed = state.searchIndex.get(track.id) ?? "";
        return tokens.every((token) => indexed.includes(token));
      });
      return sortTracks(matches, sort);
    }

    if (isAlbum) {
      return state.tracks
        .filter((t) => t.album === route.album && t.artist === route.artist)
        .sort(
          (a, b) =>
            (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
            (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
            a.title.localeCompare(b.title),
        );
    }

    if (isArtist) {
      const target = route.artist.toLowerCase();
      return state.tracks
        .filter((t) => {
          if (t.artist.toLowerCase() === target) return true;
          return (t.artists ?? []).some((name) => name.toLowerCase() === target);
        })
        .sort(
          (a, b) =>
            a.album.localeCompare(b.album) ||
            (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
            (a.trackNumber ?? 0) - (b.trackNumber ?? 0),
        );
    }

    if (filter === "Favorites") {
      return sortTracks(
        state.tracks.filter((t) => state.favoriteIds.has(t.id)),
        sort,
      );
    }
    if (filter === "Offline") {
      return sortTracks(
        state.tracks.filter((t) => state.pinnedTrackIds.has(t.id)),
        sort,
      );
    }
    if (filter === "Albums") {
      return groupAlbums(state.tracks, sort);
    }
    if (filter === "Memories") {
      return [];
    }
    return sortTracks(state.tracks, sort);
  }, [
    filter,
    isAlbum,
    isArtist,
    isSearch,
    route,
    searchQuery,
    sort,
    state.favoriteIds,
    state.pinnedTrackIds,
    state.recentTrackIds,
    state.searchIndex,
    state.tracks,
    tracksById,
  ]);

  const sortedMemories = useMemo<ReadonlyArray<MusicMemory>>(() => {
    if (!isMemories) return [];
    const list = [...state.memories];
    list.sort((a, b) => {
      switch (sort) {
        case "Newest":
          return b.heardAtMs - a.heardAtMs;
        case "Oldest":
          return a.heardAtMs - b.heardAtMs;
        case "Title":
          return a.recognizedTitle.localeCompare(b.recognizedTitle);
        case "Artist":
          return a.recognizedArtist.localeCompare(b.recognizedArtist);
      }
    });
    return list;
  }, [isMemories, sort, state.memories]);

  const albumPairs = useMemo(() => {
    if (!isAlbumsTab) return [];
    const rows: Array<readonly [Track, Track | null]> = [];
    for (let i = 0; i < displayedTracks.length; i += 2) {
      rows.push([displayedTracks[i]!, displayedTracks[i + 1] ?? null]);
    }
    return rows;
  }, [displayedTracks, isAlbumsTab]);

  const bottomInset =
    state.currentTrack !== null
      ? Math.max(106, insets.bottom + 98)
      : Math.max(24, insets.bottom + 16);

  const shufflePlayTracks = (songs: ReadonlyArray<Track>, label: string) => {
    if (songs.length === 0) return;
    if (!state.shuffle) store.toggleShuffle();
    const startIdx = Math.floor(Math.random() * songs.length);
    store.playQueue(songs, startIdx, label, true);
    onExpandPlayer();
  };

  const renderSongRow = (
    track: Track,
    index: number,
    list: ReadonlyArray<Track>,
    source: string,
  ) => {
    const active = state.currentTrack?.id === track.id;
    const playing = active && state.audio.isPlaying;
    const favorite = state.favoriteIds.has(track.id);
    const pinned = state.pinnedTrackIds.has(track.id);
    const pinning = state.pinningTrackIds.has(track.id);
    const coverUrl = store.getTrackCoverUrl(track, 128);

    return (
      <View
        key={track.id}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: 68,
          marginHorizontal: 8,
        }}
        style={{
          background: active ? palette.secondaryContainerSoft : undefined,
          cornerRadius: 14,
        }}
      >
        <Pressable
          onPress={() => {
            store.playQueue(list, index, source, true);
            onExpandPlayer();
          }}
          onLongPress={() => onShowPanel({ kind: "track", track })}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingLeft: 12,
            paddingRight: 6,
            paddingVertical: 8,
          }}
        >
          <RemoteImage
            url={coverUrl}
            authHeader={authHeader}
            seed={`${track.artist}:${track.album}`}
            label={track.album || track.title}
            size={48}
            cornerRadius={10}
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text
              fontSize={15}
              fontWeight="semibold"
              color={active ? palette.accent : palette.ink}
              numberOfLines={1}
            >
              {track.title}
            </Text>
            <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
              {pinning ? "Saving offline..." : track.artist}
            </Text>
          </View>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {pinned ? (
              <Text fontSize={13} fontWeight="bold" color={palette.accent}>
                ↓
              </Text>
            ) : null}
            <Text fontSize={12} color={playing ? palette.accent : palette.quiet}>
              {playing ? "ılı" : formatDuration(track.durationMs)}
            </Text>
          </View>
        </Pressable>

        <FavoriteHeartButton
          favorite={favorite}
          palette={palette}
          onPress={() => void store.toggleFavorite(track.id)}
        />
        <GlyphButton
          icon="···"
          color={palette.quiet}
          size={42}
          iconSize={18}
          onPress={() => onShowPanel({ kind: "track", track })}
        />
      </View>
    );
  };

  const renderOnDemandRow = (song: OnDemandCatalogSong) => {
    const odId = (isOnDemandTrackId(song.id) ? song.id : `od_${song.id}`) as TrackId;
    const entry = state.onDemand[odId];
    const upgradedId = entry?.upgradedTrack?.id;
    const active =
      state.currentTrack?.id === odId ||
      (upgradedId !== undefined && state.currentTrack?.id === upgradedId);
    const favorite =
      state.favoriteIds.has(odId) ||
      (upgradedId !== undefined && state.favoriteIds.has(upgradedId));
    const coverUrl = store.api.onDemandCoverUrl(song.artworkThumbUrl ?? song.artworkUrl);
    const subtitle = song.album ? `${song.artist} · ${song.album}` : song.artist;

    return (
      <View
        key={`od_${song.id}`}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          minHeight: 68,
          marginHorizontal: 8,
        }}
        style={{
          background: active ? palette.secondaryContainerSoft : undefined,
          cornerRadius: 14,
        }}
      >
        <Pressable
          onPress={() => {
            void store.playOnDemand(song);
            onExpandPlayer();
          }}
          onLongPress={() => onShowPanel({ kind: "track", track: store.ensureOnDemandEntry(song) })}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingLeft: 12,
            paddingRight: 6,
            paddingVertical: 8,
          }}
        >
          <RemoteImage
            url={coverUrl}
            authHeader={authHeader}
            seed={`${song.artist}:${song.album}`}
            label={song.title}
            size={48}
            cornerRadius={10}
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text
              fontSize={15}
              fontWeight="semibold"
              color={active ? palette.accent : palette.ink}
              numberOfLines={1}
            >
              {song.title}
            </Text>
            <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
              {subtitle}
            </Text>
          </View>
          <Text fontSize={12} color={palette.quiet}>
            {formatDuration(song.durationMs)}
          </Text>
        </Pressable>

        <FavoriteHeartButton
          favorite={favorite}
          palette={palette}
          onPress={() => void store.toggleOnDemandFavorite(song)}
        />
        <GlyphButton
          icon="···"
          color={palette.quiet}
          size={42}
          iconSize={18}
          onPress={() => onShowPanel({ kind: "track", track: store.ensureOnDemandEntry(song) })}
        />
      </View>
    );
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: palette.base }}>
      {/* Ambient top Haze wash matching Theme.kt */}
      <View
        layout={{ position: "absolute", top: 0, left: 0, right: 0, height: 240 }}
        style={{
          background: { type: "linear-gradient", colors: [palette.hazeTop, palette.base] },
        }}
      />

      {/* Top Header */}
      <View layout={{ paddingTop: Math.max(12, insets.top + 6) }}>
        {isSearch ? (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: CONTROL_GUTTER,
              paddingRight: CONTENT_GUTTER,
              paddingVertical: 8,
              gap: 6,
            }}
          >
            <GlyphButton icon="←" color={palette.ink} onPress={onBack} />
            <View
              layout={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                minHeight: 50,
                paddingLeft: 16,
                paddingRight: 6,
              }}
              style={{
                background: palette.panel,
                cornerRadius: 28,
              }}
            >
              <TextInput
                defaultValue={searchQuery}
                onTextChanged={(e) => setSearchQuery(e.text)}
                placeholder="Songs, albums or artists"
                layout={{ flex: 1, height: 40 }}
                style={{ background: "#00000000" }}
              />
              {searchQuery.length > 0 ? (
                <GlyphButton
                  icon="✕"
                  color={palette.quiet}
                  size={38}
                  iconSize={15}
                  onPress={() => setSearchQuery("")}
                />
              ) : null}
            </View>
          </View>
        ) : isLibrary ? (
          <View>
            {/* LibraryHeader matching Collection.kt */}
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                minHeight: 64,
                paddingLeft: CONTENT_GUTTER,
                paddingRight: CONTROL_GUTTER,
              }}
            >
              <Text fontSize={32} fontWeight="bold" color={palette.ink} layout={{ flex: 1 }}>
                Library
              </Text>
              <Pressable
                onPress={() => onShowPanel({ kind: "sort" })}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  height: 44,
                  paddingHorizontal: 10,
                  gap: 5,
                }}
                style={{ cornerRadius: 22 }}
              >
                <Text fontSize={16} color={palette.ink}>
                  ↕
                </Text>
                <Text fontSize={14} fontWeight="semibold" color={palette.ink}>
                  {sort}
                </Text>
              </Pressable>
              <GlyphButton
                icon="⌕"
                color={palette.ink}
                iconSize={23}
                onPress={() => onNavigate({ kind: "search" })}
              />
              <GlyphButton
                icon="⚙"
                color={palette.ink}
                iconSize={21}
                onPress={() => onShowPanel({ kind: "playback" })}
              />
            </View>

            {/* Horizontal Filter Pills matching Collection.kt: Favorites, Albums, Songs, Offline, Memories */}
            <ScrollView showsHorizontalScrollIndicator={false} layout={{ height: 54, flex: 0 }}>
              <ScrollViewContent
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  paddingHorizontal: CONTENT_GUTTER,
                  paddingVertical: 6,
                  gap: 8,
                }}
              >
                {LIBRARY_FILTERS.map((item) => {
                  const active = item === filter;
                  return (
                    <Pressable
                      key={item}
                      onPress={() => onSelectFilter(item)}
                      layout={{
                        minHeight: 42,
                        paddingHorizontal: 16,
                        paddingVertical: 10,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                      style={{
                        background: active ? palette.secondaryContainer : palette.panelSoft,
                        cornerRadius: active ? 14 : 24,
                        cornerCurve: "continuous",
                      }}
                    >
                      <Text
                        fontSize={14}
                        fontWeight={active ? "bold" : "semibold"}
                        color={active ? palette.onSecondaryContainer : palette.quiet}
                      >
                        {item}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollViewContent>
            </ScrollView>
          </View>
        ) : (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: CONTROL_GUTTER,
              paddingVertical: 8,
              gap: 6,
            }}
          >
            <GlyphButton icon="←" color={palette.ink} onPress={onBack} />
            <Text
              fontSize={22}
              fontWeight="bold"
              color={palette.ink}
              numberOfLines={1}
              layout={{ flex: 1 }}
            >
              {isAlbum ? route.album : route.artist}
            </Text>
            {isAlbum ? (
              <GlyphButton
                icon="···"
                color={palette.ink}
                onPress={() => onShowPanel({ kind: "track", track: route.seed })}
              />
            ) : null}
          </View>
        )}
      </View>

      {/* Dismissible status/error notice (only shown when non-null) */}
      {state.statusMessage !== null ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            marginHorizontal: CONTENT_GUTTER,
            marginTop: 6,
            paddingHorizontal: 14,
            paddingVertical: 10,
            gap: 10,
            borderWidth: 1,
          }}
          style={{
            background: palette.panel,
            cornerRadius: 16,
            borderColor: palette.outline,
          }}
        >
          <Text fontSize={13} color={palette.ink} layout={{ flex: 1 }}>
            {state.statusMessage}
          </Text>
          <Pressable onPress={() => store.clearStatusMessage()} layout={{ padding: 4 }}>
            <Text fontSize={14} color={palette.quiet}>
              ✕
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Main Content */}
      <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
        <ScrollViewContent layout={{ paddingTop: 6, paddingBottom: bottomInset }}>
          {/* Memories Tab */}
          {isMemories ? (
            <View layout={{ paddingHorizontal: CONTENT_GUTTER, gap: 10 }}>
              {sortedMemories.length === 0 ? (
                <Text fontSize={14} color={palette.quiet} layout={{ paddingVertical: 24 }}>
                  Choose Save memory in a song's menu to remember where and when it found you.
                </Text>
              ) : (
                sortedMemories.map((memory) => {
                  const linked = memory.trackId ? tracksById.get(memory.trackId) : undefined;
                  const coverUrl = linked ? store.getTrackCoverUrl(linked, 128) : null;
                  return (
                    <View
                      key={memory.id}
                      layout={{
                        flexDirection: "row",
                        alignItems: "center",
                        paddingLeft: 10,
                        paddingRight: 4,
                        paddingVertical: 10,
                        gap: 10,
                      }}
                      style={{ background: palette.panelSoft, cornerRadius: 16 }}
                    >
                      <Pressable
                        disabled={!linked}
                        onPress={() => {
                          if (!linked) return;
                          store.playQueue([linked], 0, "Memories", true);
                          onExpandPlayer();
                        }}
                        layout={{
                          flex: 1,
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 10,
                        }}
                      >
                        <RemoteImage
                          url={coverUrl}
                          authHeader={authHeader}
                          seed={`${memory.recognizedArtist}:${memory.recognizedTitle}`}
                          label={memory.recognizedTitle}
                          size={48}
                          cornerRadius={10}
                        />
                        <View layout={{ flex: 1, gap: 3 }}>
                          <Text
                            fontSize={15}
                            fontWeight="semibold"
                            color={palette.ink}
                            numberOfLines={1}
                          >
                            {memory.recognizedTitle}
                          </Text>
                          <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                            {memory.recognizedArtist}
                          </Text>
                          <Text fontSize={12} color={palette.accent} numberOfLines={1}>
                            {formatMemoryDate(memory.heardAtMs)}
                            {memory.placeLabel ? ` · ${memory.placeLabel}` : ""}
                          </Text>
                          {memory.note ? (
                            <Text fontSize={13} color={palette.ink} numberOfLines={3}>
                              {memory.note}
                            </Text>
                          ) : null}
                        </View>
                      </Pressable>
                      <GlyphButton
                        icon="✕"
                        color={palette.quiet}
                        size={40}
                        iconSize={15}
                        onPress={() => void store.deleteMemory(memory.id)}
                      />
                    </View>
                  );
                })
              )}
            </View>
          ) : isAlbumsTab && albumPairs.length > 0 ? (
            /* 2-Column Albums Grid matching Collection.kt */
            <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingTop: 6, gap: 20 }}>
              {albumPairs.map(([left, right]) => (
                <View key={left.id} layout={{ flexDirection: "row", gap: 15 }}>
                  {[left, right].map((albumTrack, colIndex) =>
                    albumTrack ? (
                      <Pressable
                        key={albumTrack.id}
                        onPress={() =>
                          onNavigate({
                            kind: "album",
                            album: albumTrack.album,
                            artist: albumTrack.artist,
                            seed: albumTrack,
                          })
                        }
                        layout={{ flex: 1, gap: 8 }}
                      >
                        <RemoteImage
                          url={store.getTrackCoverUrl(albumTrack, 512)}
                          authHeader={authHeader}
                          seed={`${albumTrack.artist}:${albumTrack.album}`}
                          label={albumTrack.album}
                          size={162}
                          cornerRadius={13}
                        />
                        <View layout={{ gap: 2 }}>
                          <Text
                            fontSize={14}
                            fontWeight="bold"
                            color={palette.ink}
                            numberOfLines={2}
                          >
                            {albumTrack.album || "Unknown Album"}
                          </Text>
                          <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                            {albumTrack.artist}
                          </Text>
                        </View>
                      </Pressable>
                    ) : (
                      <View key={`empty_${colIndex}`} layout={{ flex: 1 }} />
                    ),
                  )}
                </View>
              ))}
            </View>
          ) : (
            <View>
              {/* Search section heading */}
              {isSearch ? (
                <Text
                  fontSize={19}
                  fontWeight="bold"
                  color={palette.ink}
                  layout={{ paddingHorizontal: CONTENT_GUTTER, paddingVertical: 10 }}
                >
                  {searchQuery.trim().length === 0 ? "Recently played" : "In Library"}
                </Text>
              ) : null}

              {/* Album Hero matching Collection.kt AlbumHero */}
              {isAlbum && displayedTracks.length > 0 ? (
                <View
                  layout={{
                    alignItems: "center",
                    paddingHorizontal: CONTENT_GUTTER,
                    paddingVertical: 14,
                    gap: 12,
                  }}
                >
                  <RemoteImage
                    url={store.getTrackCoverUrl(route.seed, 512)}
                    authHeader={authHeader}
                    seed={`${route.artist}:${route.album}`}
                    label={route.album}
                    size={216}
                    cornerRadius={18}
                    borderColor={palette.glassBorder}
                  />
                  <Pressable
                    onPress={() => onNavigate({ kind: "artist", artist: route.artist })}
                    layout={{ paddingHorizontal: 12, paddingVertical: 4 }}
                  >
                    <Text fontSize={15} fontWeight="semibold" color={palette.accent}>
                      {route.artist}
                    </Text>
                  </Pressable>
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <M3EButton
                      palette={palette}
                      icon="▶"
                      label="Play album"
                      variant="filled"
                      onPress={() => {
                        store.playQueue(displayedTracks, 0, route.album, true);
                        onExpandPlayer();
                      }}
                    />
                    <M3EButton
                      palette={palette}
                      icon="⇄"
                      label="Shuffle"
                      variant="tonal"
                      onPress={() => shufflePlayTracks(displayedTracks, route.album)}
                    />
                    <M3EButton
                      palette={palette}
                      icon={
                        displayedTracks.every((t) => state.pinnedTrackIds.has(t.id)) ? "✓" : "↓"
                      }
                      variant="tonal"
                      selected={displayedTracks.every((t) => state.pinnedTrackIds.has(t.id))}
                      onPress={() => {
                        const allPinned = displayedTracks.every((t) =>
                          state.pinnedTrackIds.has(t.id),
                        );
                        for (const song of displayedTracks) {
                          if (allPinned || !state.pinnedTrackIds.has(song.id)) {
                            void store.togglePinTrack(song);
                          }
                        }
                      }}
                    />
                  </View>
                </View>
              ) : null}

              {/* ShuffleRow matching Collection.kt */}
              {isLibrary && !isAlbumsTab && displayedTracks.length > 0 ? (
                <Pressable
                  onPress={() => shufflePlayTracks(displayedTracks, filter)}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    minHeight: 68,
                    marginHorizontal: 8,
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    gap: 12,
                  }}
                >
                  <Glass
                    palette={palette}
                    radius={12}
                    primary
                    layout={{
                      width: 48,
                      height: 48,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text fontSize={20} fontWeight="bold" color={palette.onPrimary}>
                      ⇄
                    </Text>
                  </Glass>
                  <View layout={{ flex: 1, gap: 2 }}>
                    <Text fontSize={15} fontWeight="bold" color={palette.accent}>
                      {`Shuffle ${filter.toLowerCase()}`}
                    </Text>
                    <Text fontSize={13} color={palette.quiet}>
                      {songSummary(displayedTracks)}
                    </Text>
                  </View>
                </Pressable>
              ) : null}

              {/* Empty states matching Collection.kt */}
              {displayedTracks.length === 0 ? (
                <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingVertical: 24, gap: 12 }}>
                  <Text fontSize={15} color={palette.quiet}>
                    {state.syncStatus === "syncing"
                      ? "Syncing..."
                      : state.tracks.length === 0
                        ? "Your library is quiet."
                        : isSearch && searchQuery.trim().length === 0
                          ? "Recently played songs will appear here."
                          : isSearch
                            ? "No matches. Try another title or artist."
                            : isOfflineTab
                              ? "Pin songs from a track's menu to listen without a connection."
                              : filter === "Favorites"
                                ? "Tap the heart on any song to save it here."
                                : "No songs available."}
                  </Text>
                  {state.tracks.length === 0 && state.syncStatus !== "syncing" ? (
                    <Pressable
                      onPress={() => void store.syncAll()}
                      layout={{
                        alignSelf: "flex-start",
                        paddingHorizontal: 16,
                        paddingVertical: 10,
                      }}
                      style={{ background: palette.secondaryContainer, cornerRadius: 16 }}
                    >
                      <Text
                        fontSize={14}
                        fontWeight="semibold"
                        color={palette.onSecondaryContainer}
                      >
                        Sync library
                      </Text>
                    </Pressable>
                  ) : isLibrary && filter !== "Songs" ? (
                    <Pressable
                      onPress={() => onSelectFilter("Songs")}
                      layout={{
                        alignSelf: "flex-start",
                        paddingHorizontal: 16,
                        paddingVertical: 10,
                      }}
                      style={{ background: palette.secondaryContainer, cornerRadius: 16 }}
                    >
                      <Text
                        fontSize={14}
                        fontWeight="semibold"
                        color={palette.onSecondaryContainer}
                      >
                        Browse songs
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : (
                displayedTracks.map((track, idx) =>
                  renderSongRow(
                    track,
                    idx,
                    displayedTracks,
                    isAlbum ? route.album : isArtist ? route.artist : isSearch ? "Search" : filter,
                  ),
                )
              )}

              {/* Offline storage summary */}
              {isOfflineTab && displayedTracks.length > 0 ? (
                <Text
                  fontSize={13}
                  color={palette.quiet}
                  layout={{ paddingHorizontal: CONTENT_GUTTER, paddingVertical: 12 }}
                >
                  {`${displayedTracks.length} saved · ${formatBytes(
                    displayedTracks.reduce((sum, t) => sum + t.sizeBytes, 0),
                  )}`}
                </Text>
              ) : null}

              {/* On Demand Search Results matching Collection.kt */}
              {isSearch && searchQuery.trim().length >= 2 ? (
                <View layout={{ marginTop: 10 }}>
                  <View
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingHorizontal: CONTENT_GUTTER,
                      paddingVertical: 10,
                    }}
                  >
                    <Text fontSize={19} fontWeight="bold" color={palette.ink}>
                      On Demand
                    </Text>
                    {state.onDemandSearching ? (
                      <Text fontSize={12} color={palette.quiet}>
                        Searching...
                      </Text>
                    ) : null}
                  </View>
                  {!state.onDemandSearching && state.onDemandResults.length === 0 ? (
                    <Text
                      fontSize={14}
                      color={palette.quiet}
                      layout={{ paddingHorizontal: CONTENT_GUTTER, paddingVertical: 8 }}
                    >
                      No On Demand matches found.
                    </Text>
                  ) : (
                    state.onDemandResults.map(renderOnDemandRow)
                  )}
                </View>
              ) : null}
            </View>
          )}
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}

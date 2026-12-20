// @effect-diagnostics globalTimers:off -- debounces On Demand catalog search queries in Nitro UI.
import { useEffect, useMemo, useState } from "react";
import { foldSearchText, formatDuration, type OnDemandCatalogSong } from "@grace/client-runtime";
import type { Track, TrackId } from "@grace/contracts";
import {
  List,
  ListDataSource,
  type ListRenderers,
  Text,
  TextInput,
  useSafeAreaInsets,
  View,
} from "nitro-ui-renderer";
import { getGraceStore, useGraceState } from "../state/graceStore.ts";
import { Pressable } from "../ui/Pressable.tsx";
import { CoverArt } from "../ui/RemoteImage.tsx";
import type { GracePalette } from "../ui/theme.ts";

type LibraryTab = "songs" | "favorites" | "recent" | "albums" | "artists";

interface LibraryRowData {
  readonly track: Track;
  readonly queue: ReadonlyArray<Track>;
  readonly queueIndex: number;
  readonly sourceLabel: string;
  readonly isActive: boolean;
  readonly isFav: boolean;
  readonly isPinned: boolean;
  readonly coverUrl: string | null;
  readonly palette: GracePalette;
  readonly onPlay: () => void;
  readonly onFavorite: () => void;
  readonly onMenu: () => void;
}

interface OnDemandRowData {
  readonly song: OnDemandCatalogSong;
  readonly isActive: boolean;
  readonly isFav: boolean;
  readonly upgradeStatus?: string;
  readonly coverUrl: string | null;
  readonly palette: GracePalette;
  readonly onPlay: () => void;
  readonly onFavorite: () => void;
  readonly onMenu: () => void;
}

interface GroupRowData {
  readonly title: string;
  readonly subtitle: string;
  readonly coverUrl: string | null;
  readonly palette: GracePalette;
  readonly onPress: () => void;
}

interface HeaderRowData {
  readonly title: string;
  readonly subtitle?: string;
  readonly palette: GracePalette;
}

type LibraryListTypes = {
  header: HeaderRowData;
  song: LibraryRowData;
  ondemand: OnDemandRowData;
  group: GroupRowData;
};

const listRenderers: ListRenderers<LibraryListTypes> = {
  header: ({ item }) => (
    <View
      layout={{
        paddingHorizontal: 16,
        paddingTop: 14,
        paddingBottom: 6,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
      }}
    >
      <Text fontSize={13} fontWeight="bold" color={item.data.palette.inkMuted}>
        {item.data.title}
      </Text>
      {item.data.subtitle ? (
        <Text fontSize={12} color={item.data.palette.inkDim}>
          {item.data.subtitle}
        </Text>
      ) : null}
    </View>
  ),
  song: ({ item }) => {
    const d = item.data;
    const p = d.palette;
    return (
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 14,
          paddingRight: 6,
          paddingVertical: 6,
          marginHorizontal: 8,
          gap: 10,
        }}
        style={{
          background: d.isActive ? p.accentSoft : undefined,
          cornerRadius: 12,
        }}
      >
        <Pressable
          onPress={d.onPlay}
          onLongPress={d.onMenu}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingVertical: 4,
          }}
        >
          <CoverArt
            url={d.coverUrl}
            label={d.track.album || d.track.title}
            size={46}
            cornerRadius={8}
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text
              fontSize={15}
              fontWeight={d.isActive ? "bold" : "medium"}
              color={d.isActive ? p.accent : p.ink}
              numberOfLines={1}
            >
              {d.track.title}
            </Text>
            <Text fontSize={13} color={p.inkMuted} numberOfLines={1}>
              {`${d.track.artist}${d.track.album ? ` · ${d.track.album}` : ""}`}
            </Text>
          </View>
          <View layout={{ alignItems: "flex-end", gap: 2 }}>
            <Text fontSize={11} color={p.inkDim}>
              {formatDuration(d.track.durationMs)}
            </Text>
            {d.isPinned ? (
              <Text fontSize={10} fontWeight="semibold" color={p.accent}>
                OFFLINE
              </Text>
            ) : null}
          </View>
        </Pressable>

        <Pressable
          onPress={d.onFavorite}
          layout={{ width: 40, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Text fontSize={18} color={d.isFav ? p.heart : p.inkDim}>
            {d.isFav ? "♥" : "♡"}
          </Text>
        </Pressable>

        <Pressable
          onPress={d.onMenu}
          layout={{ width: 38, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Text fontSize={18} fontWeight="bold" color={p.inkMuted}>
            ⋯
          </Text>
        </Pressable>
      </View>
    );
  },
  ondemand: ({ item }) => {
    const d = item.data;
    const p = d.palette;
    return (
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 14,
          paddingRight: 6,
          paddingVertical: 6,
          marginHorizontal: 8,
          gap: 10,
        }}
        style={{
          background: d.isActive ? p.accentSoft : undefined,
          cornerRadius: 12,
        }}
      >
        <Pressable
          onPress={d.onPlay}
          onLongPress={d.onMenu}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingVertical: 4,
          }}
        >
          <CoverArt
            url={d.coverUrl}
            label={d.song.album || d.song.title}
            size={46}
            cornerRadius={8}
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text
              fontSize={15}
              fontWeight={d.isActive ? "bold" : "medium"}
              color={d.isActive ? p.accent : p.ink}
              numberOfLines={1}
            >
              {d.song.title}
            </Text>
            <Text fontSize={13} color={p.inkMuted} numberOfLines={1}>
              {`${d.song.artist}${d.song.album ? ` · ${d.song.album}` : ""}`}
            </Text>
          </View>
          <View
            layout={{ paddingHorizontal: 7, paddingVertical: 3 }}
            style={{ background: p.surfaceElevated, cornerRadius: 6 }}
          >
            <Text fontSize={10} fontWeight="semibold" color={p.accent}>
              {d.upgradeStatus ? d.upgradeStatus.toUpperCase() : "ON DEMAND"}
            </Text>
          </View>
        </Pressable>

        <Pressable
          onPress={d.onFavorite}
          layout={{ width: 40, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Text fontSize={18} color={d.isFav ? p.heart : p.inkDim}>
            {d.isFav ? "♥" : "♡"}
          </Text>
        </Pressable>

        <Pressable
          onPress={d.onMenu}
          layout={{ width: 38, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Text fontSize={18} fontWeight="bold" color={p.inkMuted}>
            ⋯
          </Text>
        </Pressable>
      </View>
    );
  },
  group: ({ item }) => {
    const d = item.data;
    const p = d.palette;
    return (
      <Pressable
        onPress={d.onPress}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 14,
          paddingVertical: 10,
          marginHorizontal: 8,
          gap: 12,
        }}
        style={{ cornerRadius: 12 }}
      >
        <CoverArt url={d.coverUrl} label={d.title} size={48} cornerRadius={10} />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={15} fontWeight="semibold" color={p.ink} numberOfLines={1}>
            {d.title}
          </Text>
          <Text fontSize={13} color={p.inkMuted} numberOfLines={1}>
            {d.subtitle}
          </Text>
        </View>
        <Text fontSize={16} color={p.inkDim}>
          ›
        </Text>
      </Pressable>
    );
  },
};

export function LibraryScreen(props: {
  readonly palette: GracePalette;
  readonly filterAlbum: string | null;
  readonly filterArtist: string | null;
  readonly onClearFilter: () => void;
  readonly onSelectAlbum: (album: string) => void;
  readonly onSelectArtist: (artist: string) => void;
  readonly onOpenMenu: (track: Track) => void;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const insets = useSafeAreaInsets();
  const p = props.palette;

  const [tab, setTab] = useState<LibraryTab>("songs");
  const [query, setQuery] = useState("");
  const [dataSource] = useState(
    () =>
      new ListDataSource<LibraryListTypes>({
        isContentEqualByType: {
          header: () => false,
          song: () => false,
          ondemand: () => false,
          group: () => false,
        },
      }),
  );

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- debounces On Demand catalog search timer against the Grace acquisition bridge
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      if (state.onDemandQuery.length > 0) void store.searchOnDemand("");
      return;
    }
    const timer = setTimeout(() => {
      void store.searchOnDemand(trimmed);
    }, 320);
    return () => clearTimeout(timer);
  }, [query, state.onDemandQuery.length, store]);

  const filteredTracks = useMemo(() => {
    let base = state.tracks;
    if (props.filterAlbum) {
      base = base.filter((t) => t.album === props.filterAlbum);
    } else if (props.filterArtist) {
      base = base.filter((t) => t.artist === props.filterArtist);
    } else if (tab === "favorites") {
      base = base.filter((t) => state.favoriteIds.has(t.id));
    } else if (tab === "recent") {
      const byId = new Map<TrackId, Track>();
      for (const t of base) byId.set(t.id, t);
      base = state.recentTrackIds
        .map((id) => byId.get(id))
        .filter((t): t is Track => t !== undefined);
    }
    const folded = foldSearchText(query);
    if (!folded) return base;
    const terms = folded.split(" ").filter(Boolean);
    return base.filter((t) => {
      const hay =
        state.searchIndex.get(t.id) ?? foldSearchText(`${t.title} ${t.artist} ${t.album}`);
      return terms.every((term) => hay.includes(term));
    });
  }, [
    props.filterAlbum,
    props.filterArtist,
    query,
    state.favoriteIds,
    state.recentTrackIds,
    state.searchIndex,
    state.tracks,
    tab,
  ]);

  const albums = useMemo(() => {
    const map = new Map<string, { artist: string; count: number; coverUrl: string | null }>();
    for (const t of state.tracks) {
      const key = t.album || "Unknown Album";
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(key, {
          artist: t.artist,
          count: 1,
          coverUrl: store.getTrackCoverUrl(t, 128),
        });
      }
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [state.tracks, store]);

  const artists = useMemo(() => {
    const map = new Map<string, { count: number; coverUrl: string | null }>();
    for (const t of state.tracks) {
      const key = t.artist || "Unknown Artist";
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(key, { count: 1, coverUrl: store.getTrackCoverUrl(t, 128) });
      }
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [state.tracks, store]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- pushes row snapshots into the native RecyclerView ListDataSource outside React
  useEffect(() => {
    const items: Array<
      | { type: "header"; key: string; data: HeaderRowData }
      | { type: "song"; key: string; data: LibraryRowData }
      | { type: "ondemand"; key: string; data: OnDemandRowData }
      | { type: "group"; key: string; data: GroupRowData }
    > = [];

    const hasDrilldown = props.filterAlbum !== null || props.filterArtist !== null;
    const isSearching = query.trim().length > 0;

    if (!hasDrilldown && !isSearching && tab === "albums") {
      items.push({
        type: "header",
        key: "hdr-albums",
        data: { title: "ALBUMS", subtitle: `${albums.length}`, palette: p },
      });
      for (const [album, meta] of albums) {
        items.push({
          type: "group",
          key: `alb:${album}`,
          data: {
            title: album,
            subtitle: `${meta.artist} · ${meta.count} songs`,
            coverUrl: meta.coverUrl,
            palette: p,
            onPress: () => props.onSelectAlbum(album),
          },
        });
      }
    } else if (!hasDrilldown && !isSearching && tab === "artists") {
      items.push({
        type: "header",
        key: "hdr-artists",
        data: { title: "ARTISTS", subtitle: `${artists.length}`, palette: p },
      });
      for (const [artist, meta] of artists) {
        items.push({
          type: "group",
          key: `art:${artist}`,
          data: {
            title: artist,
            subtitle: `${meta.count} songs`,
            coverUrl: meta.coverUrl,
            palette: p,
            onPress: () => props.onSelectArtist(artist),
          },
        });
      }
    } else {
      const label =
        props.filterAlbum ??
        props.filterArtist ??
        (tab === "favorites" ? "Favorites" : tab === "recent" ? "Recent" : "Library");
      items.push({
        type: "header",
        key: "hdr-library",
        data: {
          title: isSearching ? "IN YOUR LIBRARY" : label.toUpperCase(),
          subtitle: `${filteredTracks.length} songs`,
          palette: p,
        },
      });
      filteredTracks.forEach((track, idx) => {
        items.push({
          type: "song",
          key: `trk:${track.id}`,
          data: {
            track,
            queue: filteredTracks,
            queueIndex: idx,
            sourceLabel: label,
            isActive: state.currentTrack?.id === track.id,
            isFav: state.favoriteIds.has(track.id),
            isPinned: state.pinnedTrackIds.has(track.id),
            coverUrl: store.getTrackCoverUrl(track, 128),
            palette: p,
            onPlay: () => store.playQueue(filteredTracks, idx, label, true),
            onFavorite: () => void store.toggleFavorite(track.id),
            onMenu: () => props.onOpenMenu(track),
          },
        });
      });

      if (isSearching && (state.onDemandSearching || state.onDemandResults.length > 0)) {
        items.push({
          type: "header",
          key: "hdr-ondemand",
          data: {
            title: "ON DEMAND",
            subtitle: state.onDemandSearching
              ? "Searching..."
              : `${state.onDemandResults.length} results`,
            palette: p,
          },
        });
        for (const song of state.onDemandResults) {
          const entry = state.onDemand[song.id];
          items.push({
            type: "ondemand",
            key: `od:${song.id}`,
            data: {
              song,
              isActive: state.currentTrack?.id === song.id,
              isFav: state.favoriteIds.has(song.id as TrackId),
              ...(entry?.upgradeStatus ? { upgradeStatus: entry.upgradeStatus } : {}),
              coverUrl: store.api.onDemandCoverUrl(song.artworkThumbUrl ?? song.artworkUrl),
              palette: p,
              onPlay: () => void store.playOnDemand(song),
              onFavorite: () => void store.toggleOnDemandFavorite(song),
              onMenu: () => {
                const track = store.ensureOnDemandEntry(song);
                props.onOpenMenu(track);
              },
            },
          });
        }
      }
    }

    dataSource.replaceData(items);
  }, [
    albums,
    artists,
    dataSource,
    filteredTracks,
    p,
    props,
    query,
    state.currentTrack?.id,
    state.favoriteIds,
    state.onDemand,
    state.onDemandResults,
    state.onDemandSearching,
    state.pinnedTrackIds,
    store,
    tab,
  ]);

  const tabs: ReadonlyArray<{ readonly id: LibraryTab; readonly label: string }> = [
    { id: "songs", label: "Songs" },
    { id: "favorites", label: "Favorites" },
    { id: "recent", label: "Recent" },
    { id: "albums", label: "Albums" },
    { id: "artists", label: "Artists" },
  ];

  return (
    <View
      layout={{ flex: 1, paddingTop: insets.top + 8 }}
      style={{
        background: {
          type: "linear-gradient",
          colors: [p.bgGradientTop, p.bgGradientBottom],
        },
      }}
    >
      <View
        layout={{
          paddingHorizontal: 16,
          paddingBottom: 10,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1 }}>
          {props.filterAlbum || props.filterArtist ? (
            <Pressable
              onPress={props.onClearFilter}
              layout={{ paddingHorizontal: 12, paddingVertical: 8 }}
              style={{ background: p.surfaceElevated, cornerRadius: 10 }}
            >
              <Text fontSize={14} fontWeight="semibold" color={p.ink}>
                ‹ Back
              </Text>
            </Pressable>
          ) : null}
          <Text fontSize={24} fontWeight="bold" color={p.ink} numberOfLines={1}>
            {props.filterAlbum ?? props.filterArtist ?? "Grace"}
          </Text>
        </View>
        <Pressable
          onPress={() => void store.syncAll()}
          layout={{ paddingHorizontal: 12, paddingVertical: 8 }}
          style={{ background: p.surfaceElevated, cornerRadius: 10 }}
        >
          <Text fontSize={12} fontWeight="semibold" color={p.inkMuted}>
            {state.syncStatus === "syncing" ? "Syncing..." : "Sync"}
          </Text>
        </Pressable>
      </View>

      <View
        layout={{
          marginHorizontal: 14,
          marginBottom: 10,
          paddingHorizontal: 14,
          paddingVertical: 10,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        }}
        style={{ background: p.surfaceElevated, cornerRadius: 12, borderColor: p.border }}
      >
        <TextInput
          defaultValue={query}
          placeholder="Search library & On Demand..."
          onTextChanged={(e) => setQuery(e.text)}
          layout={{ flex: 1, height: 22 }}
        />
        {query.length > 0 ? (
          <Pressable
            onPress={() => setQuery("")}
            layout={{ paddingHorizontal: 6, paddingVertical: 2 }}
          >
            <Text fontSize={13} color={p.inkMuted}>
              Clear
            </Text>
          </Pressable>
        ) : null}
      </View>

      {!props.filterAlbum && !props.filterArtist ? (
        <View
          layout={{
            flexDirection: "row",
            paddingHorizontal: 12,
            paddingBottom: 8,
            gap: 6,
            flexWrap: "wrap",
          }}
        >
          {tabs.map((item) => {
            const active = tab === item.id;
            return (
              <Pressable
                key={item.id}
                onPress={() => setTab(item.id)}
                layout={{ paddingHorizontal: 12, paddingVertical: 7 }}
                style={{
                  background: active ? p.accent : p.surfaceElevated,
                  cornerRadius: 16,
                }}
              >
                <Text
                  fontSize={13}
                  fontWeight={active ? "semibold" : "medium"}
                  color={active ? p.onAccent : p.inkMuted}
                >
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {state.statusMessage ? (
        <View
          layout={{
            marginHorizontal: 14,
            marginBottom: 6,
            paddingHorizontal: 12,
            paddingVertical: 8,
          }}
          style={{ background: p.surfaceElevated, cornerRadius: 10 }}
        >
          <Text fontSize={12} color={p.inkMuted}>
            {state.statusMessage}
          </Text>
        </View>
      ) : null}

      <List dataSource={dataSource} renderers={listRenderers} layout={{ flex: 1 }} />
    </View>
  );
}

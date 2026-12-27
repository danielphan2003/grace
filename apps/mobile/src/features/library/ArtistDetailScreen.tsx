import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import type { ArtistDetailResponse, ArtistDiscographyRelease, Track } from "@grace/contracts";
import {
  Image,
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "nitro-ui-renderer";
import type { DiscographyFilter, RootNavigationProp } from "../../navigation/routes.ts";
import { gracePlatform } from "../../platform/native.ts";
import { getGraceStore, shallowEqualRecord, useGraceSelector } from "../../state/graceStore.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GraceGlassPill, GraceGlassScope } from "../../ui/GraceGlass.ts";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup, type M3ButtonGroupItem } from "../../ui/M3ButtonGroup.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage, useBlurredCoverLoader } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { CONTENT_GUTTER, MINI_PLAYER_HEIGHT, useSafeAreaInsets, useTheme } from "../../ui/theme.ts";
import { copyText, triggerHaptic } from "../../ui/uikit.ts";
import { computeDetailHeroFadeStops } from "../player/playerMotion.logic.ts";
import {
  buildDiscographyFilterOptions,
  DiscographyGridRow,
  filterAndSortDiscography,
  releasesFromLocalAlbums,
} from "./ArtistDiscographyScreen.tsx";
import { artistTracksFor, tracksByIds } from "./detailIndexes.ts";
import {
  albumDetailParams,
  type AlbumSummary,
  formatAlbumCount,
  formatSongCount,
  groupAlbums,
  selectDetailTrackState,
  trackRowFlags,
} from "./libraryList.logic.ts";
import { TrackRow } from "./TrackRow.tsx";

const HERO_HEIGHT = 312;
const TOP_SONGS_PREVIEW_LIMIT = 4;
const DISCOGRAPHY_PREVIEW_LIMIT = 4;
const PLACEHOLDER_BIO_RE = /^(?:n\/?a|none|null|unknown|-+|\u2014+)$/iu;

function cleanDisplayBio(bio: string | undefined): string | null {
  const trimmed = bio?.trim();
  if (!trimmed || PLACEHOLDER_BIO_RE.test(trimmed)) return null;
  return trimmed;
}

type SimilarArtistRowTypes = {
  readonly artist: {
    readonly name: string;
    readonly avatarUrl: string | null;
    readonly isLast: boolean;
    readonly themeKey: string;
  };
};

export function ArtistDetailScreen(props: {
  readonly navigation: RootNavigationProp;
  readonly artist: string;
}) {
  const store = getGraceStore();
  const state = useGraceSelector(selectDetailTrackState, shallowEqualRecord);
  const theme = useTheme();
  const safeInsets = useSafeAreaInsets();

  const [detail, setDetail] = useState<ArtistDetailResponse | null>(null);
  const [showAllSongs, setShowAllSongs] = useState(false);
  const [discFilter, setDiscFilter] = useState<DiscographyFilter>("all");
  const [bioExpanded, setBioExpanded] = useState(false);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- hydrates remote artist metadata from Grace server while local library renders immediately
  useEffect(() => {
    let cancelled = false;
    setDetail(null);
    setShowAllSongs(false);
    setDiscFilter("all");
    setBioExpanded(false);
    void store.getArtistDetail(props.artist).then((fetched) => {
      if (!cancelled && fetched) setDetail(fetched);
    });
    return () => {
      cancelled = true;
    };
  }, [props.artist, store]);

  const artistTracks = useMemo(
    () => artistTracksFor(state.tracks, props.artist),
    [state.tracks, props.artist],
  );
  const artistAlbums = useMemo(() => groupAlbums(artistTracks, "", "Newest"), [artistTracks]);
  const localAlbumsByLower = useMemo(
    () =>
      new Map<string, AlbumSummary>(
        artistAlbums.map((album) => [album.album.trim().toLowerCase(), album]),
      ),
    [artistAlbums],
  );

  const seedTrack = artistTracks[0] ?? null;
  const seedCoverUrl = seedTrack ? (store.getCoverUrlForTrack(seedTrack, 256) ?? "") : "";
  const seedAuthHeader = seedTrack ? (store.getAuthHeaderForTrack(seedTrack) ?? "") : "";
  const blurKey =
    !detail?.portraitUrl && seedTrack
      ? `artist-blur|${seedCoverUrl}|${seedTrack.album}|${props.artist}`
      : null;
  const blurredCover = useBlurredCoverLoader(blurKey, () =>
    gracePlatform().renderBlurredCover(
      seedCoverUrl,
      seedAuthHeader,
      seedTrack?.album ?? "",
      props.artist,
      seedTrack?.title ?? props.artist,
    ),
  );

  const fadeStops = computeDetailHeroFadeStops();
  const bottomPadding = state.activeTrackId !== null ? MINI_PLAYER_HEIGHT + 36 : 28;

  // Build ordered playable tracks: prioritize matched remote top songs, then remaining library tracks
  const orderedSongs = useMemo(() => {
    const ordered: Track[] = [];
    const seenSongIds = new Set<string>();
    const topSongIds: string[] = [];
    for (const topSong of detail?.topSongs ?? []) {
      if (topSong.libraryTrackId) topSongIds.push(topSong.libraryTrackId);
    }
    const topSongTracks = tracksByIds(state.tracks, topSongIds);
    for (const topSong of detail?.topSongs ?? []) {
      if (!topSong.libraryTrackId) continue;
      const found = topSongTracks.get(topSong.libraryTrackId);
      if (found && !seenSongIds.has(found.id)) {
        seenSongIds.add(found.id);
        ordered.push(found);
      }
    }
    for (const track of artistTracks) {
      if (!seenSongIds.has(track.id)) {
        seenSongIds.add(track.id);
        ordered.push(track);
      }
    }
    return ordered;
  }, [detail, state.tracks, artistTracks]);

  const visibleSongs = useMemo(
    () => (showAllSongs ? orderedSongs : orderedSongs.slice(0, TOP_SONGS_PREVIEW_LIMIT)),
    [showAllSongs, orderedSongs],
  );
  const hasRemoteTopSongs = useMemo(
    () => Boolean(detail && detail.topSongs.some((s) => s.inLibrary)),
    [detail],
  );

  // Discography releases (merged remote + local, or local-only when offline)
  const allReleases = useMemo<ReadonlyArray<ArtistDiscographyRelease>>(
    () =>
      detail && detail.discography.length > 0
        ? detail.discography
        : releasesFromLocalAlbums(artistAlbums),
    [detail, artistAlbums],
  );
  const filterOptions = useMemo(() => buildDiscographyFilterOptions(allReleases), [allReleases]);
  const activeFilter = filterOptions.some((opt) => opt.id === discFilter) ? discFilter : "all";
  const selectedFilterIndex = Math.max(
    0,
    filterOptions.findIndex((opt) => opt.id === activeFilter),
  );
  const filterItems = useMemo<ReadonlyArray<M3ButtonGroupItem>>(
    () => filterOptions.map((opt) => ({ label: opt.label })),
    [filterOptions],
  );
  const filteredReleases = useMemo(
    () => filterAndSortDiscography(allReleases, activeFilter, "newest"),
    [allReleases, activeFilter],
  );
  const previewPairs = useMemo(() => {
    const previewReleases = filteredReleases.slice(0, DISCOGRAPHY_PREVIEW_LIMIT);
    const pairs: Array<readonly [ArtistDiscographyRelease, ArtistDiscographyRelease | null]> = [];
    for (let i = 0; i < previewReleases.length; i += 2) {
      pairs.push([previewReleases[i]!, previewReleases[i + 1] ?? null]);
    }
    return pairs;
  }, [filteredReleases]);
  const hasMoreReleases = filteredReleases.length > DISCOGRAPHY_PREVIEW_LIMIT;

  const onlineMetaParts = [detail?.origin, detail?.activeSince, detail?.monthlyListeners].filter(
    (part): part is string => Boolean(part && part.trim().length > 0),
  );
  const heroMetaText =
    onlineMetaParts.length > 0
      ? onlineMetaParts.join(" · ")
      : `${formatAlbumCount(artistAlbums.length)} · ${formatSongCount(artistTracks.length)} in library`;

  const openDiscography = () => {
    triggerHaptic("selection");
    props.navigation.navigate("ArtistDiscography", {
      artist: props.artist,
      initialFilter: activeFilter,
      releases: allReleases,
    });
  };

  const openLibraryAlbum = (album: AlbumSummary) => {
    props.navigation.navigate("AlbumDetail", albumDetailParams(album));
  };

  const openExternalRelease = (release: ArtistDiscographyRelease) => {
    props.navigation.navigate("Search", {
      initialQuery: `${props.artist} ${release.title}`.trim(),
    });
  };

  return (
    <GraceGlassScope
      includeParent={false}
      layout={{ flex: 1 }}
      style={{ background: theme.screen }}
    >
      <ScrollPage paddingHorizontal={0} paddingTop={0} paddingBottom={bottomPadding} gap={20}>
        {/* Full-bleed hero portrait or blurred cover offline fallback */}
        <View layout={{ width: "100%", height: HERO_HEIGHT, overflow: "hidden" }}>
          {detail?.portraitUrl ? (
            <RemoteImage
              url={detail.portraitUrl}
              authHeader={null}
              artist={props.artist}
              title={props.artist}
              size={HERO_HEIGHT}
              cornerRadius={0}
              layout={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                width: "100%",
                height: HERO_HEIGHT,
              }}
            />
          ) : blurredCover ? (
            <Image
              image={blurredCover}
              recyclingKey={blurKey ?? props.artist}
              resizeMode="cover"
              layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
            />
          ) : (
            <RemoteImage
              url={null}
              authHeader={null}
              album={seedTrack?.album ?? ""}
              artist={props.artist}
              title={props.artist}
              size={HERO_HEIGHT}
              cornerRadius={0}
              layout={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                width: "100%",
                height: HERO_HEIGHT,
              }}
            />
          )}

          {/* Top protective scrim for status bar + floating pills */}
          <View
            isUserInteractionEnabled={false}
            layout={{ position: "absolute", top: 0, left: 0, right: 0, height: 108 }}
            style={{
              background: {
                type: "linear-gradient",
                colors: ["rgba(0,0,0,0.56)", "rgba(0,0,0,0.22)", "rgba(0,0,0,0)"],
                locations: [0, 0.52, 1],
                start: { x: 0, y: 0 },
                end: { x: 0, y: 1 },
              },
            }}
          />

          {/* Bottom smoothstep S-curve melt into screen surface */}
          <View
            isUserInteractionEnabled={false}
            layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
            style={{
              background: {
                type: "linear-gradient",
                colors: fadeStops.map((stop) => colorWithAlpha(theme.screen, stop.alpha)),
                locations: fadeStops.map((stop) => stop.location),
                start: { x: 0, y: 0 },
                end: { x: 0, y: 1 },
              },
            }}
          />

          {/* Artist display title + meta anchored at bottom of hero */}
          <View
            layout={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 6,
              paddingHorizontal: CONTENT_GUTTER,
              gap: 6,
            }}
          >
            <Pressable
              onPress={() => {}}
              onLongPress={() => {
                if (!props.artist.trim()) return;
                triggerHaptic("confirm");
                copyText(props.artist);
              }}
              style={{ cornerRadius: 10 }}
            >
              <Text fontSize={31} fontWeight="bold" color={theme.foreground} numberOfLines={2}>
                {props.artist}
              </Text>
            </Pressable>
            <Text fontSize={13} color={theme.muted} numberOfLines={2}>
              {heroMetaText}
            </Text>
          </View>
        </View>

        {/* M3 Expressive action row: Play / Shuffle / Radio */}
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: CONTENT_GUTTER,
            gap: 10,
          }}
        >
          <M3Button
            variant="filled"
            label="Play"
            icon="play_arrow"
            contentDescription={`Play ${props.artist}`}
            enabled={orderedSongs.length > 0}
            onPress={() => {
              triggerHaptic("impact");
              void store.playQueue(orderedSongs, 0);
            }}
            layout={{ flex: 1 }}
          />
          <M3Button
            variant="tonal"
            label="Shuffle"
            icon="shuffle"
            contentDescription="Shuffle artist. Long press to ignore tiering"
            enabled={orderedSongs.length > 0}
            onPress={() => {
              triggerHaptic("selection");
              store.playShuffledQueue(orderedSongs, props.artist.trim() || "Artist", true);
            }}
            onLongPress={() => {
              store.playShuffledQueue(orderedSongs, props.artist.trim() || "Artist", true, {
                ignoreTiering: true,
              });
            }}
            layout={{ flex: 1 }}
          />
          <M3Button
            variant="iconTonal"
            icon="radio"
            contentDescription={`Start radio from ${props.artist}`}
            enabled={orderedSongs.length > 0}
            onPress={() => {
              const first = orderedSongs[0];
              if (!first) return;
              triggerHaptic("selection");
              void store.startSonicRadio(first);
            }}
          />
        </View>

        {/* Top songs (capped at 4 with single See all toggle) */}
        <View layout={{ gap: 6 }}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: CONTENT_GUTTER,
            }}
          >
            <Text fontSize={17} fontWeight="bold" color={theme.foreground}>
              {hasRemoteTopSongs ? "Top songs" : "In your library"}
            </Text>
            {orderedSongs.length > TOP_SONGS_PREVIEW_LIMIT ? (
              <Pressable
                onPress={() => {
                  triggerHaptic("selection");
                  setShowAllSongs((prev) => !prev);
                }}
                layout={{ paddingHorizontal: 6, paddingVertical: 4 }}
                style={{ cornerRadius: 8 }}
              >
                <Text fontSize={13} fontWeight="semibold" color={theme.primary}>
                  {showAllSongs ? "Show less" : "See all"}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {visibleSongs.length === 0 ? (
            <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingVertical: 16 }}>
              <Text fontSize={14} color={theme.muted}>
                No songs by this artist are in your library.
              </Text>
            </View>
          ) : (
            <View layout={{ gap: 1 }}>
              {visibleSongs.map((track, idx) => (
                <TrackRow
                  key={track.id}
                  track={track}
                  {...trackRowFlags(state, track.id)}
                  subtitleOverride={track.album}
                  onPress={() => {
                    void store.playQueue(orderedSongs, idx);
                  }}
                  onOpenAlbum={() =>
                    props.navigation.navigate("AlbumDetail", {
                      album: track.album,
                      artist: track.artist,
                      seedTrackId: track.id,
                    })
                  }
                  onSaveMemory={() =>
                    props.navigation.navigate("SaveMemory", { trackId: track.id })
                  }
                  onRefetchMetadata={() =>
                    props.navigation.navigate("RefetchMetadata", { trackId: track.id })
                  }
                />
              ))}
            </View>
          )}
        </View>

        {/* Discography: vertical 2-column preview capped at 4 + SINGLE header See all (N) button */}
        {allReleases.length > 0 ? (
          <View layout={{ gap: 10 }}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: CONTENT_GUTTER,
              }}
            >
              <Text fontSize={17} fontWeight="bold" color={theme.foreground}>
                Discography
              </Text>
              {hasMoreReleases ? (
                <Pressable
                  onPress={openDiscography}
                  layout={{ paddingHorizontal: 6, paddingVertical: 4 }}
                  style={{ cornerRadius: 8 }}
                >
                  <Text fontSize={13} fontWeight="semibold" color={theme.primary}>
                    {`See all (${filteredReleases.length})`}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {filterItems.length > 0 ? (
              <View layout={{ paddingHorizontal: CONTENT_GUTTER }}>
                <M3ButtonGroup
                  items={filterItems}
                  selectedIndex={selectedFilterIndex}
                  scrollable
                  onSelect={(index) => {
                    const picked = filterOptions[index];
                    if (picked) {
                      triggerHaptic("selection");
                      setDiscFilter(picked.id);
                    }
                  }}
                />
              </View>
            ) : null}

            <View layout={{ paddingHorizontal: CONTENT_GUTTER, gap: 16 }}>
              {previewPairs.map(([left, right]) => (
                <DiscographyGridRow
                  key={`${left.title}-${left.year ?? "na"}-${left.type}`}
                  artist={props.artist}
                  left={left}
                  right={right}
                  localAlbumsByLower={localAlbumsByLower}
                  onOpenLibraryAlbum={openLibraryAlbum}
                  onOpenExternalRelease={openExternalRelease}
                />
              ))}
            </View>
          </View>
        ) : null}

        {/* Borderless editorial About */}
        {(() => {
          const cleanBio = cleanDisplayBio(detail?.bio);
          if (!cleanBio) return null;
          const canExpandBio =
            cleanBio.length > 140 ||
            cleanBio.includes("\n") ||
            Boolean(detail?.genres && detail.genres.length > 0);
          return (
            <View layout={{ paddingHorizontal: CONTENT_GUTTER, gap: 8 }}>
              <Text fontSize={17} fontWeight="bold" color={theme.foreground}>
                About
              </Text>
              <Text fontSize={14} color={theme.muted} numberOfLines={bioExpanded ? undefined : 3}>
                {cleanBio}
              </Text>
              {bioExpanded && detail?.genres && detail.genres.length > 0 ? (
                <Text fontSize={12} color={theme.muted}>
                  {detail.genres.join(" · ")}
                </Text>
              ) : null}
              {canExpandBio ? (
                <Pressable
                  onPress={() => {
                    triggerHaptic("selection");
                    setBioExpanded((prev) => !prev);
                  }}
                  layout={{ alignSelf: "flex-start", paddingVertical: 2 }}
                  style={{ cornerRadius: 8 }}
                >
                  <Text fontSize={13} fontWeight="semibold" color={theme.primary}>
                    {bioExpanded ? "Show less" : "Read more"}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          );
        })()}

        {/* Horizontal Similar artists avatar strip */}
        {detail && detail.similarArtists.length > 0 ? (
          <View layout={{ gap: 10 }}>
            <Text
              fontSize={17}
              fontWeight="bold"
              color={theme.foreground}
              layout={{ paddingHorizontal: CONTENT_GUTTER }}
            >
              Similar artists
            </Text>
            <SimilarArtistsStrip
              artists={detail.similarArtists}
              onOpenArtist={(name) => {
                triggerHaptic("selection");
                props.navigation.navigate("ArtistDetail", { artist: name });
              }}
            />
          </View>
        ) : null}
      </ScrollPage>

      {/* Floating glass top bar (Back + More) */}
      <View
        layout={{
          position: "absolute",
          top: safeInsets.top + 8,
          left: 14,
          right: 14,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <GraceGlassPill
          seekFeedback={false}
          layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
        >
          <Pressable
            onPress={() => {
              triggerHaptic("selection");
              props.navigation.goBack();
            }}
            layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
            style={{ cornerRadius: 20 }}
          >
            <MaterialIcon name="arrow_back" size={20} color="#FFFFFF" />
          </Pressable>
        </GraceGlassPill>

        <ContextMenu
          opensOnTap
          menuGravity="end"
          title={props.artist}
          items={() => [
            { id: "copy_artist", title: "Copy artist name" },
            ...(orderedSongs.length > 0 ? [{ id: "radio", title: "Start sonic radio" }] : []),
          ]}
          onSelect={(actionId) => {
            if (actionId === "copy_artist") {
              triggerHaptic("confirm");
              copyText(props.artist);
            } else if (actionId === "radio" && orderedSongs[0]) {
              triggerHaptic("selection");
              void store.startSonicRadio(orderedSongs[0]);
            }
          }}
        >
          <GraceGlassPill
            seekFeedback={false}
            layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
          >
            <View
              layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
            >
              <MaterialIcon name="more_horiz" size={20} color="#FFFFFF" />
            </View>
          </GraceGlassPill>
        </ContextMenu>
      </View>
    </GraceGlassScope>
  );
}

function SimilarArtistsStrip(props: {
  readonly artists: ArtistDetailResponse["similarArtists"];
  readonly onOpenArtist: (name: string) => void;
}) {
  const theme = useTheme();
  const themeKey = `${theme.dark ? "d" : "l"}:${theme.foreground}`;

  const items = useMemo<ReadonlyArray<ListItem<SimilarArtistRowTypes>>>(
    () =>
      props.artists.map((similar, index) => ({
        key: similar.name,
        type: "artist" as const,
        data: {
          name: similar.name,
          avatarUrl: similar.avatarUrl ?? null,
          isLast: index === props.artists.length - 1,
          themeKey,
        },
      })),
    [props.artists, themeKey],
  );

  const [dataSource] = useState(() => {
    const ds = new ListDataSource<SimilarArtistRowTypes>({
      isContentEqualByType: {
        artist: (a, b) =>
          a.data.name === b.data.name &&
          a.data.avatarUrl === b.data.avatarUrl &&
          a.data.isLast === b.data.isLast &&
          a.data.themeKey === b.data.themeKey,
      },
    });
    ds.replaceData(items, false);
    return ds;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronously updates virtualized horizontal list items before paint
  useLayoutEffect(() => {
    dataSource.replaceData(items, false);
  }, [dataSource, items]);

  const renderers = useMemo<ListRenderers<SimilarArtistRowTypes>>(
    () => ({
      artist: ({ item }) => (
        <View layout={{ paddingRight: item.data.isLast ? 0 : 14 }}>
          <Pressable
            onPress={() => props.onOpenArtist(item.data.name)}
            layout={{ width: 82, alignItems: "center", gap: 7 }}
            style={{ cornerRadius: 12 }}
          >
            <RemoteImage
              url={item.data.avatarUrl}
              authHeader={null}
              artist={item.data.name}
              title={item.data.name}
              size={76}
              cornerRadius={38}
              borderColor={colorWithAlpha(theme.foreground, theme.dark ? 0.1 : 0.08)}
            />
            <Text
              fontSize={12}
              fontWeight="medium"
              color={theme.foreground}
              textAlign="center"
              numberOfLines={2}
            >
              {item.data.name}
            </Text>
          </Pressable>
        </View>
      ),
    }),
    [props.onOpenArtist, theme.dark, theme.foreground],
  );

  return (
    <List
      horizontal
      dataSource={dataSource}
      renderers={renderers}
      estimatedItemSize={96}
      contentPadding={{ left: CONTENT_GUTTER, right: CONTENT_GUTTER }}
      showsHorizontalScrollIndicator={false}
      showsVerticalScrollIndicator={false}
      layout={{ height: 118, flex: 0 }}
    />
  );
}

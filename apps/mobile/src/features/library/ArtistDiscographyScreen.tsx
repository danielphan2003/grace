import { useEffect, useState } from "react";
import { compareCollationText } from "@grace/client-runtime";
import type { ArtistDiscographyRelease } from "@grace/contracts";
import { Text, View } from "nitro-ui-renderer";
import type { DiscographyFilter, RootNavigationProp } from "../../navigation/routes.ts";
import { getGraceStore, useGraceState } from "../../state/graceStore.ts";
import { GraceGlassPill, GraceGlassScope } from "../../ui/GraceGlass.ts";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup, type M3ButtonGroupItem } from "../../ui/M3ButtonGroup.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { CONTENT_GUTTER, MINI_PLAYER_HEIGHT, useSafeAreaInsets, useTheme } from "../../ui/theme.ts";
import { copyText, triggerHaptic } from "../../ui/uikit.ts";
import { AlbumCard } from "./AlbumCard.tsx";
import { AlbumPairRow } from "./AlbumPairRow.tsx";
import { artistTracksFor } from "./detailIndexes.ts";
import {
  albumDetailParams,
  type AlbumSummary,
  formatSongCount,
  groupAlbums,
} from "./libraryList.logic.ts";

export interface DiscographyFilterOption {
  readonly id: DiscographyFilter;
  readonly label: string;
}

export function buildDiscographyFilterOptions(
  releases: ReadonlyArray<ArtistDiscographyRelease>,
): ReadonlyArray<DiscographyFilterOption> {
  const hasExternal = releases.some((r) => !r.inLibrary);
  const hasEps = releases.some((r) => r.type === "ep" || r.type === "single");
  if (!hasExternal && !hasEps) return [];
  return [
    { id: "all", label: "All" },
    ...(hasExternal ? [{ id: "library" as const, label: "Library" }] : []),
    { id: "album", label: "Albums" },
    ...(hasEps ? [{ id: "ep" as const, label: "Singles & EPs" }] : []),
  ];
}

export function filterAndSortDiscography(
  releases: ReadonlyArray<ArtistDiscographyRelease>,
  filter: DiscographyFilter,
  sort: "newest" | "oldest",
): ReadonlyArray<ArtistDiscographyRelease> {
  const filtered = releases.filter((r) => {
    if (filter === "library") return r.inLibrary;
    if (filter === "album") return r.type === "album";
    if (filter === "ep") return r.type === "ep" || r.type === "single";
    return true;
  });
  return filtered.toSorted((a, b) => {
    const ay = a.year ?? 0;
    const by = b.year ?? 0;
    if (ay !== by) return sort === "oldest" ? ay - by : by - ay;
    return compareCollationText(a.title, b.title);
  });
}

export function formatReleaseTypeLabel(type: ArtistDiscographyRelease["type"]): string {
  if (type === "ep") return "EP";
  if (type === "single") return "Single";
  return "Album";
}

export function releasesFromLocalAlbums(
  albums: ReadonlyArray<AlbumSummary>,
): ReadonlyArray<ArtistDiscographyRelease> {
  return albums.map((album) => ({
    title: album.album,
    type: album.trackCount <= 2 ? "single" : album.trackCount <= 6 ? "ep" : "album",
    trackCount: album.trackCount,
    inLibrary: true,
    libraryAlbumKey: album.album,
  }));
}

export function matchLibraryAlbum(
  release: ArtistDiscographyRelease,
  localAlbumsByLower: ReadonlyMap<string, AlbumSummary>,
): AlbumSummary | null {
  const key = (release.libraryAlbumKey ?? release.title).trim().toLowerCase();
  return localAlbumsByLower.get(key) ?? null;
}

export function DiscographyGridRow(props: {
  readonly artist: string;
  readonly left: ArtistDiscographyRelease;
  readonly right: ArtistDiscographyRelease | null;
  readonly localAlbumsByLower: ReadonlyMap<string, AlbumSummary>;
  readonly onOpenLibraryAlbum: (album: AlbumSummary) => void;
  readonly onOpenExternalRelease: (release: ArtistDiscographyRelease) => void;
}) {
  const leftLocal = matchLibraryAlbum(props.left, props.localAlbumsByLower);
  const rightLocal = props.right ? matchLibraryAlbum(props.right, props.localAlbumsByLower) : null;

  if (leftLocal && (!props.right || rightLocal)) {
    return (
      <AlbumPairRow left={leftLocal} right={rightLocal} onOpenAlbum={props.onOpenLibraryAlbum} />
    );
  }

  return (
    <View layout={{ flexDirection: "row", gap: 16 }}>
      {leftLocal ? (
        <AlbumCard album={leftLocal} onPress={() => props.onOpenLibraryAlbum(leftLocal)} />
      ) : (
        <ExternalReleaseCard
          artist={props.artist}
          release={props.left}
          onPress={() => props.onOpenExternalRelease(props.left)}
        />
      )}
      {props.right ? (
        rightLocal ? (
          <AlbumCard album={rightLocal} onPress={() => props.onOpenLibraryAlbum(rightLocal)} />
        ) : (
          <ExternalReleaseCard
            artist={props.artist}
            release={props.right}
            onPress={() => props.onOpenExternalRelease(props.right!)}
          />
        )
      ) : (
        <View layout={{ flex: 1 }} />
      )}
    </View>
  );
}

function ExternalReleaseCard(props: {
  readonly artist: string;
  readonly release: ArtistDiscographyRelease;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const { release } = props;
  const subParts = [
    release.year !== undefined ? String(release.year) : null,
    formatReleaseTypeLabel(release.type),
  ].filter((part): part is string => part !== null);

  return (
    <Pressable
      onPress={() => {
        triggerHaptic("selection");
        props.onPress();
      }}
      onLongPress={() => {
        if (!release.title.trim()) return;
        triggerHaptic("confirm");
        copyText(release.title);
      }}
      layout={{ flex: 1, gap: 8 }}
      style={{ cornerRadius: 16 }}
    >
      <View layout={{ width: "100%", aspectRatio: 1, overflow: "hidden" }}>
        <RemoteImage
          url={release.coverUrl ?? null}
          authHeader={null}
          album={release.title}
          artist={props.artist}
          title={release.title}
          size={172}
          cornerRadius={14}
          borderColor={colorWithAlpha(theme.foreground, theme.dark ? 0.1 : 0.08)}
          layout={{ width: "100%", height: "100%" }}
        />
      </View>
      <View layout={{ gap: 2, paddingHorizontal: 2 }}>
        <Text fontSize={14} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
          {release.title}
        </Text>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <MaterialIcon name="add" size={12} color={theme.muted} />
          <Text fontSize={12} color={theme.muted} numberOfLines={1} layout={{ flex: 1 }}>
            {subParts.join(" · ")}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}

export function ArtistDiscographyScreen(props: {
  readonly navigation: RootNavigationProp;
  readonly artist: string;
  readonly initialFilter?: DiscographyFilter;
  readonly releases?: ReadonlyArray<ArtistDiscographyRelease>;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const safeInsets = useSafeAreaInsets();

  const [filter, setFilter] = useState<DiscographyFilter>(props.initialFilter ?? "all");
  const [sort, setSort] = useState<"newest" | "oldest">("newest");
  const [layoutMode, setLayoutMode] = useState<"grid" | "list">("grid");
  const [fetchedReleases, setFetchedReleases] =
    useState<ReadonlyArray<ArtistDiscographyRelease> | null>(props.releases ?? null);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads artist discography from Grace server when navigated directly without preloaded releases
  useEffect(() => {
    if (props.releases && props.releases.length > 0) return;
    let cancelled = false;
    void store.getArtistDetail(props.artist).then((detail) => {
      if (!cancelled && detail && detail.discography.length > 0) {
        setFetchedReleases(detail.discography);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [props.artist, props.releases, store]);

  const artistTracks = artistTracksFor(state.tracks, props.artist);
  const localAlbums = groupAlbums(artistTracks, "", "Newest");
  const localAlbumsByLower = new Map<string, AlbumSummary>(
    localAlbums.map((album) => [album.album.trim().toLowerCase(), album]),
  );

  const allReleases =
    fetchedReleases && fetchedReleases.length > 0
      ? fetchedReleases
      : releasesFromLocalAlbums(localAlbums);

  const filterOptions = buildDiscographyFilterOptions(allReleases);
  const activeFilter = filterOptions.some((opt) => opt.id === filter) ? filter : "all";
  const selectedFilterIndex = Math.max(
    0,
    filterOptions.findIndex((opt) => opt.id === activeFilter),
  );
  const filterItems: ReadonlyArray<M3ButtonGroupItem> = filterOptions.map((opt) => ({
    label: opt.label,
  }));

  const visibleReleases = filterAndSortDiscography(allReleases, activeFilter, sort);
  const releasePairs: Array<readonly [ArtistDiscographyRelease, ArtistDiscographyRelease | null]> =
    [];
  for (let i = 0; i < visibleReleases.length; i += 2) {
    releasePairs.push([visibleReleases[i]!, visibleReleases[i + 1] ?? null]);
  }

  const bottomPadding = state.currentTrack ? MINI_PLAYER_HEIGHT + 36 : 28;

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
      <ScrollPage
        paddingHorizontal={0}
        paddingTop={safeInsets.top + 8}
        paddingBottom={bottomPadding}
        gap={14}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 14,
            gap: 10,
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
              <MaterialIcon name="arrow_back" size={20} color={theme.foreground} />
            </Pressable>
          </GraceGlassPill>

          <View layout={{ flex: 1, gap: 1 }}>
            <Text fontSize={17} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
              {props.artist}
            </Text>
            <Text fontSize={12} color={theme.muted} numberOfLines={1}>
              {`${visibleReleases.length} ${visibleReleases.length === 1 ? "release" : "releases"}`}
            </Text>
          </View>

          <GraceGlassPill
            seekFeedback={false}
            layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
          >
            <Pressable
              onPress={() => {
                triggerHaptic("selection");
                setLayoutMode((prev) => (prev === "grid" ? "list" : "grid"));
              }}
              layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
              style={{ cornerRadius: 20 }}
            >
              <MaterialIcon
                name={layoutMode === "grid" ? "sort" : "album"}
                size={20}
                color={theme.foreground}
              />
            </Pressable>
          </GraceGlassPill>
        </View>

        <View
          layout={{
            paddingHorizontal: CONTENT_GUTTER,
            gap: 10,
          }}
        >
          {filterItems.length > 0 ? (
            <M3ButtonGroup
              items={filterItems}
              selectedIndex={selectedFilterIndex}
              scrollable
              onSelect={(index) => {
                const picked = filterOptions[index];
                if (picked) {
                  triggerHaptic("selection");
                  setFilter(picked.id);
                }
              }}
            />
          ) : null}

          <View layout={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end" }}>
            <M3Button
              variant="tonal"
              icon="sort"
              label={sort === "newest" ? "Newest" : "Oldest"}
              onPress={() => {
                triggerHaptic("selection");
                setSort((prev) => (prev === "newest" ? "oldest" : "newest"));
              }}
              layout={{ height: 36, minHeight: 36 }}
            />
          </View>
        </View>

        {visibleReleases.length === 0 ? (
          <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingVertical: 28 }}>
            <Text fontSize={15} color={theme.muted}>
              No matching releases found.
            </Text>
          </View>
        ) : layoutMode === "grid" ? (
          <View layout={{ paddingHorizontal: CONTENT_GUTTER, gap: 16 }}>
            {releasePairs.map(([left, right]) => (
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
        ) : (
          <View layout={{ paddingHorizontal: 12, gap: 2 }}>
            {visibleReleases.map((release) => {
              const localAlbum = matchLibraryAlbum(release, localAlbumsByLower);
              const coverUrl = localAlbum
                ? store.getCoverUrlForTrack(localAlbum.seed, 128)
                : (release.coverUrl ?? null);
              const authHeader = localAlbum ? store.getAuthHeaderForTrack(localAlbum.seed) : null;
              const subParts = [
                release.year !== undefined ? String(release.year) : null,
                formatReleaseTypeLabel(release.type),
                release.trackCount !== undefined ? formatSongCount(release.trackCount) : null,
              ].filter((part): part is string => part !== null);

              return (
                <Pressable
                  key={`${release.title}-${release.year ?? "na"}-${release.type}`}
                  onPress={() => {
                    triggerHaptic("selection");
                    if (localAlbum) openLibraryAlbum(localAlbum);
                    else openExternalRelease(release);
                  }}
                  onLongPress={() => {
                    if (!release.title.trim()) return;
                    triggerHaptic("confirm");
                    copyText(release.title);
                  }}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 12,
                    paddingHorizontal: 8,
                    paddingVertical: 7,
                    minHeight: 66,
                  }}
                  style={{ cornerRadius: 14 }}
                >
                  <RemoteImage
                    url={coverUrl}
                    authHeader={authHeader}
                    album={release.title}
                    artist={props.artist}
                    title={localAlbum?.seed.title ?? release.title}
                    size={52}
                    cornerRadius={10}
                    borderColor={colorWithAlpha(theme.foreground, theme.dark ? 0.1 : 0.08)}
                  />
                  <View layout={{ flex: 1, gap: 2 }}>
                    <Text
                      fontSize={14}
                      fontWeight="bold"
                      color={theme.foreground}
                      numberOfLines={1}
                    >
                      {release.title}
                    </Text>
                    <View layout={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                      {localAlbum ? (
                        <View
                          layout={{ width: 6, height: 6 }}
                          style={{ background: theme.primary, cornerRadius: 3 }}
                        />
                      ) : (
                        <MaterialIcon name="add" size={12} color={theme.muted} />
                      )}
                      <Text
                        fontSize={12}
                        color={theme.muted}
                        numberOfLines={1}
                        layout={{ flex: 1 }}
                      >
                        {subParts.join(" · ")}
                      </Text>
                    </View>
                  </View>
                  <MaterialIcon name="chevron_right" size={18} color={theme.muted} />
                </Pressable>
              );
            })}
          </View>
        )}
      </ScrollPage>
    </GraceGlassScope>
  );
}

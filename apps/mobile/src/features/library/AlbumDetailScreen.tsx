import { useEffect, useMemo, useState } from "react";
import { compareCollationText } from "@grace/client-runtime";
import type { AlbumMetadataResponse, Track } from "@grace/contracts";
import { SharedElement } from "nitro-ui-navigation";
import { Image, Text, View } from "nitro-ui-renderer";
import { openArtistForTrack } from "../../navigation/artistNavigation.ts";
import type { RootNavigationProp } from "../../navigation/routes.ts";
import { gracePlatform } from "../../platform/native.ts";
import { getGraceStore, shallowEqualRecord, useGraceSelector } from "../../state/graceStore.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GraceGlassPill, GraceGlassScope } from "../../ui/GraceGlass.ts";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage, useBlurredCoverLoader } from "../../ui/RemoteImage.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { CONTENT_GUTTER, MINI_PLAYER_HEIGHT, useSafeAreaInsets, useTheme } from "../../ui/theme.ts";
import { copyText, triggerHaptic } from "../../ui/uikit.ts";
import { computeDetailHeroFadeStops } from "../player/playerMotion.logic.ts";
import { AlbumPairRow } from "./AlbumPairRow.tsx";
import { albumDetailTracksFor } from "./detailIndexes.ts";
import {
  albumDetailParams,
  buildAlbumSharedKey,
  formatSongCount,
  groupAlbums,
  selectDetailTrackState,
  totalDurationMs,
  trackRowFlags,
} from "./libraryList.logic.ts";
import { TrackRow } from "./TrackRow.tsx";

const AMBIENT_WASH_HEIGHT = 310;

function formatMinutesLabel(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60_000));
  return `${totalMinutes} min`;
}

function formatAlbumCodecSpec(tracks: ReadonlyArray<Track>): string | null {
  const sample = tracks[0];
  if (!sample) return null;
  const parts: string[] = [sample.codec.toUpperCase()];
  if (sample.bitDepth !== undefined && sample.bitDepth > 0) {
    parts.push(`${sample.bitDepth}-bit`);
  }
  if (sample.sampleRateHz !== undefined && sample.sampleRateHz > 0) {
    const khz = sample.sampleRateHz / 1000;
    parts.push(`${Number.isInteger(khz) ? khz : khz.toFixed(1)} kHz`);
  } else if (sample.bitrateKbps !== undefined && sample.bitrateKbps > 0) {
    parts.push(`${sample.bitrateKbps} kbps`);
  }
  return parts.join(" · ");
}

function formatYearFromReleaseDate(releaseDate: string | undefined): string | null {
  if (!releaseDate) return null;
  const match = /\b(19\d{2}|20\d{2})\b/u.exec(releaseDate);
  return match ? match[1]! : null;
}

function featuredSubtitleForAlbumTrack(track: Track, albumArtist: string): string | null {
  const normalizedAlbumArtist = albumArtist.trim().toLowerCase();
  const trackArtist = track.artist.trim();
  if (trackArtist.length === 0) return null;
  if (trackArtist.toLowerCase() === normalizedAlbumArtist) return null;
  return trackArtist;
}

export function AlbumDetailScreen(props: {
  readonly navigation: RootNavigationProp;
  readonly album: string;
  readonly artist: string;
  readonly seedTrackId: string;
}) {
  const store = getGraceStore();
  const state = useGraceSelector(selectDetailTrackState, shallowEqualRecord);
  const theme = useTheme();
  const safeInsets = useSafeAreaInsets();

  const [albumMeta, setAlbumMeta] = useState<AlbumMetadataResponse | null>(null);
  const [noteExpanded, setNoteExpanded] = useState(false);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- hydrates remote album release metadata from Grace server while local library renders immediately
  useEffect(() => {
    let cancelled = false;
    setAlbumMeta(null);
    setNoteExpanded(false);
    void store.getAlbumMetadata(props.artist, props.album).then((fetched) => {
      if (!cancelled && fetched) setAlbumMeta(fetched);
    });
    return () => {
      cancelled = true;
    };
  }, [props.artist, props.album, store]);

  const detailTracks = useMemo(
    () => albumDetailTracksFor(state.tracks, props.album, props.artist, props.seedTrackId),
    [state.tracks, props.album, props.artist, props.seedTrackId],
  );

  const albumTracks = useMemo(
    () =>
      detailTracks.albumTracks.toSorted(
        (a, b) =>
          (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
          (a.trackNumber ?? 999) - (b.trackNumber ?? 999) ||
          compareCollationText(a.title, b.title),
      ),
    [detailTracks.albumTracks],
  );

  const seed = useMemo(
    () => detailTracks.seed ?? albumTracks[0] ?? null,
    [detailTracks.seed, albumTracks],
  );
  const totalMs = useMemo(() => totalDurationMs(albumTracks), [albumTracks]);
  const bottomPadding = state.activeTrackId !== null ? MINI_PLAYER_HEIGHT + 36 : 28;
  const sharedKey = buildAlbumSharedKey(props.album, props.artist);

  const coverUrl = seed ? store.getCoverUrlForTrack(seed, 512) : (albumMeta?.coverUrl ?? null);
  const coverAuthHeader = seed ? store.getAuthHeaderForTrack(seed) : null;
  const blurUrl = seed ? (store.getCoverUrlForTrack(seed, 128) ?? "") : "";
  const blurKey = seed ? `album-blur|${blurUrl}|${props.album}|${props.artist}` : null;
  const ambientBlurredCover = useBlurredCoverLoader(blurKey, () =>
    gracePlatform().renderBlurredCover(
      blurUrl,
      coverAuthHeader ?? "",
      props.album,
      props.artist,
      seed?.title ?? props.album,
    ),
  );

  const fadeStops = computeDetailHeroFadeStops();

  // Group tracks by disc number
  const discs = useMemo(() => {
    const discMap = new Map<number, Track[]>();
    for (const track of albumTracks) {
      const disc = track.discNumber && track.discNumber > 0 ? track.discNumber : 1;
      const list = discMap.get(disc);
      if (list) list.push(track);
      else discMap.set(disc, [track]);
    }
    return [...discMap.entries()].toSorted(([a], [b]) => a - b);
  }, [albumTracks]);
  const isMultiDisc = discs.length > 1;

  // Offline pin state for album
  const allPinned = useMemo(
    () =>
      albumTracks.length > 0 && albumTracks.every((track) => state.pinnedTrackIds.has(track.id)),
    [albumTracks, state.pinnedTrackIds],
  );
  const togglePinAlbum = () => {
    if (albumTracks.length === 0) return;
    triggerHaptic("selection");
    for (const track of albumTracks) {
      const isPinned = state.pinnedTrackIds.has(track.id);
      if (allPinned ? isPinned : !isPinned) {
        void store.togglePinTrack(track);
      }
    }
  };

  // More by Artist (other albums by same artist in library, capped at 2)
  const allArtistAlbums = useMemo(
    () => groupAlbums(detailTracks.artistTracks, "", "Newest"),
    [detailTracks.artistTracks],
  );
  const moreByAlbums = useMemo(() => {
    const normalizedAlbum = props.album.trim().toLowerCase();
    return allArtistAlbums.filter((item) => item.album.trim().toLowerCase() !== normalizedAlbum);
  }, [allArtistAlbums, props.album]);
  const moreByLeft = moreByAlbums[0] ?? null;
  const moreByRight = moreByAlbums[1] ?? null;

  const year = formatYearFromReleaseDate(albumMeta?.releaseDate);
  const releaseMetaParts = [
    year,
    formatSongCount(albumTracks.length),
    totalMs > 0 ? formatMinutesLabel(totalMs) : null,
  ].filter((part): part is string => part !== null);
  const codecSpec = useMemo(() => formatAlbumCodecSpec(albumTracks), [albumTracks]);

  const colophonParts = [
    albumMeta?.releaseDate ? `Released ${albumMeta.releaseDate}` : null,
    albumMeta?.label ?? null,
  ].filter((part): part is string => Boolean(part));
  const colophonMetaText =
    colophonParts.length > 0
      ? colophonParts.join(" · ")
      : `${formatSongCount(albumTracks.length)}, ${formatMinutesLabel(totalMs)}`;

  const trackIndexById = useMemo(
    () => new Map<string, number>(albumTracks.map((t, idx) => [t.id, idx])),
    [albumTracks],
  );

  return (
    <GraceGlassScope
      includeParent={false}
      layout={{ flex: 1 }}
      style={{ background: theme.screen }}
    >
      <ScrollPage paddingHorizontal={0} paddingTop={0} paddingBottom={bottomPadding} gap={18}>
        {/* Ambient blurred cover wash + centered 220dp artwork + identity + actions */}
        <View
          layout={{
            alignItems: "center",
            paddingTop: safeInsets.top + 62,
            paddingHorizontal: CONTENT_GUTTER,
            gap: 14,
          }}
        >
          <View
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              height: AMBIENT_WASH_HEIGHT,
              overflow: "hidden",
            }}
          >
            {ambientBlurredCover ? (
              <Image
                image={ambientBlurredCover}
                recyclingKey={blurKey ?? props.album}
                resizeMode="cover"
                layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                style={{ opacity: theme.dark ? 0.44 : 0.24 }}
              />
            ) : null}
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
          </View>

          <SharedElement id={sharedKey} layout={{ width: 220, height: 220, overflow: "hidden" }}>
            <RemoteImage
              url={coverUrl}
              authHeader={coverAuthHeader}
              album={props.album}
              artist={props.artist}
              title={seed?.title ?? props.album}
              size={220}
              cornerRadius={20}
              borderColor={colorWithAlpha(theme.foreground, theme.dark ? 0.1 : 0.08)}
              shadowColor={colorWithAlpha("#000000", theme.dark ? 0.45 : 0.16)}
              layout={{ width: 220, height: 220 }}
            />
          </SharedElement>

          <View layout={{ alignItems: "center", gap: 4, width: "100%" }}>
            <Pressable
              onPress={() => {}}
              onLongPress={() => {
                if (!props.album.trim()) return;
                triggerHaptic("confirm");
                copyText(props.album);
              }}
              layout={{ paddingHorizontal: 8, paddingVertical: 2 }}
              style={{ cornerRadius: 10 }}
            >
              <Text
                fontSize={22}
                fontWeight="bold"
                color={theme.foreground}
                textAlign="center"
                numberOfLines={2}
              >
                {props.album}
              </Text>
            </Pressable>

            <Pressable
              disabled={!props.artist.trim()}
              onPress={() => {
                triggerHaptic("selection");
                props.navigation.navigate("ArtistDetail", { artist: props.artist });
              }}
              onLongPress={() => {
                if (!props.artist.trim()) return;
                triggerHaptic("confirm");
                copyText(props.artist);
              }}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 2,
                paddingHorizontal: 10,
                paddingVertical: 6,
                minHeight: 36,
              }}
              style={{ cornerRadius: 12 }}
            >
              <Text fontSize={15} fontWeight="semibold" color={theme.primary} textAlign="center">
                {props.artist}
              </Text>
              <MaterialIcon name="chevron_right" size={16} color={theme.primary} />
            </Pressable>

            <Text fontSize={13} color={theme.muted} textAlign="center" numberOfLines={1}>
              {releaseMetaParts.join(" · ")}
            </Text>

            {codecSpec ? (
              <Text fontSize={11} color={theme.muted} textAlign="center" numberOfLines={1}>
                {codecSpec}
              </Text>
            ) : null}
          </View>

          {/* M3 Expressive action row: Play / Shuffle / Offline Pin */}
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 10, width: "100%" }}>
            <M3Button
              variant="filled"
              label="Play"
              icon="play_arrow"
              contentDescription="Play album"
              enabled={albumTracks.length > 0}
              onPress={() => {
                triggerHaptic("impact");
                void store.playQueue(albumTracks, 0);
              }}
              layout={{ flex: 1 }}
            />
            <M3Button
              variant="tonal"
              label="Shuffle"
              icon="shuffle"
              contentDescription="Shuffle album. Long press to ignore tiering"
              enabled={albumTracks.length > 0}
              onPress={() => {
                triggerHaptic("selection");
                store.playShuffledQueue(albumTracks, props.album.trim() || "Album", true);
              }}
              onLongPress={() => {
                store.playShuffledQueue(albumTracks, props.album.trim() || "Album", true, {
                  ignoreTiering: true,
                });
              }}
              layout={{ flex: 1 }}
            />
            <M3Button
              variant="iconTonal"
              icon={allPinned ? "offline_pin" : "download"}
              checked={allPinned}
              checkable
              contentDescription={
                allPinned ? "Remove offline album pins" : "Pin album for offline playback"
              }
              enabled={albumTracks.length > 0}
              onPress={togglePinAlbum}
            />
          </View>
        </View>

        {/* Disc-grouped tracklist */}
        {albumTracks.length === 0 ? (
          <View layout={{ paddingHorizontal: 24, paddingVertical: 28, alignItems: "center" }}>
            <Text fontSize={15} color={theme.muted} textAlign="center">
              No songs from this album are in your library.
            </Text>
          </View>
        ) : (
          <View layout={{ gap: 2 }}>
            {discs.map(([discNumber, discTracks]) => (
              <View key={`disc-${discNumber}`} layout={{ gap: 2 }}>
                {isMultiDisc ? (
                  <View
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      paddingHorizontal: CONTENT_GUTTER,
                      paddingTop: 10,
                      paddingBottom: 4,
                    }}
                  >
                    <Text fontSize={12} fontWeight="semibold" color={theme.muted}>
                      {`Disc ${discNumber}`}
                    </Text>
                    <View layout={{ flex: 1, height: 1 }} style={{ background: theme.separator }} />
                  </View>
                ) : null}

                {discTracks.map((track, idx) => {
                  const queueIdx = trackIndexById.get(track.id) ?? idx;
                  return (
                    <TrackRow
                      key={track.id}
                      track={track}
                      {...trackRowFlags(state, track.id)}
                      showTrackNumber={track.trackNumber ?? idx + 1}
                      subtitleOverride={featuredSubtitleForAlbumTrack(track, props.artist)}
                      onPress={() => {
                        void store.playQueue(albumTracks, queueIdx);
                      }}
                      onOpenArtist={() => openArtistForTrack(props.navigation, track)}
                      onSaveMemory={() =>
                        props.navigation.navigate("SaveMemory", { trackId: track.id })
                      }
                      onRefetchMetadata={() =>
                        props.navigation.navigate("RefetchMetadata", { trackId: track.id })
                      }
                    />
                  );
                })}
              </View>
            ))}
          </View>
        )}

        {/* Borderless colophon & expandable editorial note */}
        <View
          layout={{
            marginHorizontal: CONTENT_GUTTER,
            gap: 8,
          }}
        >
          <View layout={{ height: 1, marginBottom: 8 }} style={{ background: theme.separator }} />
          {albumMeta?.note ? (
            <>
              <Text fontSize={13} color={theme.muted} numberOfLines={noteExpanded ? undefined : 2}>
                {albumMeta.note}
              </Text>
              <Pressable
                onPress={() => {
                  triggerHaptic("selection");
                  setNoteExpanded((prev) => !prev);
                }}
                layout={{ alignSelf: "flex-start", paddingVertical: 2 }}
                style={{ cornerRadius: 8 }}
              >
                <Text fontSize={13} fontWeight="semibold" color={theme.primary}>
                  {noteExpanded ? "Show less" : "Read more"}
                </Text>
              </Pressable>
            </>
          ) : null}
          <Text fontSize={12} color={theme.muted}>
            {colophonMetaText}
          </Text>
        </View>

        {/* More by <Artist>: 2-column vertical pair + See all opening ArtistDiscography */}
        {moreByLeft ? (
          <View layout={{ paddingHorizontal: CONTENT_GUTTER, gap: 10 }}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <Text fontSize={17} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
                {`More by ${props.artist}`}
              </Text>
              {allArtistAlbums.length > 2 ? (
                <Pressable
                  onPress={() => {
                    triggerHaptic("selection");
                    props.navigation.navigate("ArtistDiscography", {
                      artist: props.artist,
                      initialFilter: "all",
                    });
                  }}
                  layout={{ paddingHorizontal: 6, paddingVertical: 4 }}
                  style={{ cornerRadius: 8 }}
                >
                  <Text fontSize={13} fontWeight="semibold" color={theme.primary}>
                    See all
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <AlbumPairRow
              left={moreByLeft}
              right={moreByRight}
              onOpenAlbum={(album) =>
                props.navigation.navigate("AlbumDetail", albumDetailParams(album))
              }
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
            <MaterialIcon name="arrow_back" size={20} color={theme.foreground} />
          </Pressable>
        </GraceGlassPill>

        <ContextMenu
          opensOnTap
          menuGravity="end"
          title={props.album}
          items={() => [
            { id: "copy_album", title: "Copy album title" },
            { id: "copy_artist", title: "Copy artist name" },
            ...(props.artist.trim() ? [{ id: "open_artist", title: "Go to artist" }] : []),
          ]}
          onSelect={(actionId) => {
            if (actionId === "copy_album") {
              triggerHaptic("confirm");
              copyText(props.album);
            } else if (actionId === "copy_artist") {
              triggerHaptic("confirm");
              copyText(props.artist);
            } else if (actionId === "open_artist") {
              triggerHaptic("selection");
              props.navigation.navigate("ArtistDetail", { artist: props.artist });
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
              <MaterialIcon name="more_horiz" size={20} color={theme.foreground} />
            </View>
          </GraceGlassPill>
        </ContextMenu>
      </View>
    </GraceGlassScope>
  );
}

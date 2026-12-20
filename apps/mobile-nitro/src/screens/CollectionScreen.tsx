import { useMemo, useState } from "react";
import type { MusicMemory, Track } from "@grace/contracts";
import {
  ScrollView,
  ScrollViewContent,
  Text,
  TextInput,
  useSafeAreaInsets,
  View,
} from "nitro-ui-renderer";
import type { ImageLoader } from "nitro-ui-renderer/hybrids";
import {
  getGraceStore,
  LIBRARY_FILTERS,
  OFFLINE_POLICIES,
  useGraceState,
  useOfflineReconcileProgress,
  type LibraryFilter,
  type LibrarySort,
  type OfflinePolicyId,
} from "../state/graceStore.ts";
import { FavoriteHeartButton, Glass, GlyphButton, Haze } from "../ui/Glass.tsx";
import { MaterialIcon } from "../ui/MaterialIcon.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { RemoteImage } from "../ui/RemoteImage.tsx";
import {
  CONTENT_GUTTER,
  CONTROL_GUTTER,
  MINI_HEIGHT,
  useScreenSize,
  type GracePalette,
} from "../ui/theme.ts";
import { formatClock } from "../ui/WaveformSeekBar.tsx";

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
  | { readonly kind: "offlinePolicy" }
  | { readonly kind: "stats" }
  | { readonly kind: "pair" }
  | { readonly kind: "track"; readonly track: Track }
  | { readonly kind: "memory"; readonly track: Track };

interface AlbumGroup {
  readonly key: string;
  readonly album: string;
  readonly artist: string;
  readonly seed: Track;
  readonly tracks: ReadonlyArray<Track>;
  readonly newestMs: number;
}

function sortTracks(tracks: ReadonlyArray<Track>, sort: LibrarySort): ReadonlyArray<Track> {
  const copy = [...tracks];
  copy.sort((a, b) => {
    switch (sort) {
      case "Newest":
        return b.updatedAtMs - a.updatedAtMs || a.title.localeCompare(b.title);
      case "Oldest":
        return a.updatedAtMs - b.updatedAtMs || a.title.localeCompare(b.title);
      case "Title":
        return a.title.localeCompare(b.title) || a.artist.localeCompare(b.artist);
      case "Artist":
        return (
          a.artist.localeCompare(b.artist) ||
          a.album.localeCompare(b.album) ||
          (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
          a.title.localeCompare(b.title)
        );
    }
  });
  return copy;
}

function groupAlbums(tracks: ReadonlyArray<Track>, sort: LibrarySort): ReadonlyArray<AlbumGroup> {
  const byKey = new Map<string, Track[]>();
  for (const track of tracks) {
    const albumName = track.album || "Singles";
    const key = `${albumName.toLowerCase()}::${track.artist.toLowerCase()}`;
    const list = byKey.get(key);
    if (list) list.push(track);
    else byKey.set(key, [track]);
  }
  const groups: AlbumGroup[] = [];
  for (const [key, list] of byKey.entries()) {
    list.sort(
      (a, b) =>
        (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
        (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
        a.title.localeCompare(b.title),
    );
    const seed = list.find((t) => t.coverHash) ?? list[0]!;
    const newestMs = list.reduce((acc, t) => Math.max(acc, t.updatedAtMs), 0);
    groups.push({
      key,
      album: seed.album || "Singles",
      artist: seed.artist,
      seed,
      tracks: list,
      newestMs,
    });
  }
  groups.sort((a, b) => {
    switch (sort) {
      case "Newest":
        return b.newestMs - a.newestMs || a.album.localeCompare(b.album);
      case "Oldest":
        return a.newestMs - b.newestMs || a.album.localeCompare(b.album);
      case "Artist":
        return a.artist.localeCompare(b.artist) || a.album.localeCompare(b.album);
      case "Title":
        return a.album.localeCompare(b.album);
    }
  });
  return groups;
}

function formatTotalMinutes(tracks: ReadonlyArray<Track>): string {
  const totalMs = tracks.reduce((sum, t) => sum + Math.max(0, t.durationMs), 0);
  const mins = Math.max(1, Math.round(totalMs / 60_000));
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hrs} hr ${rem} min` : `${hrs} hr`;
  }
  return `${mins} min`;
}

function formatMemoryDate(ms: number): string {
  const days = Math.floor(ms / 86_400_000);
  // Howard Hinnant civil_from_days algorithm (no Date constructor needed).
  const z = days + 719_468;
  const era = Math.floor((z >= 0 ? z : z - 146_096) / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1_460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const monthIdx = mp < 10 ? mp + 2 : mp - 10;
  const year = y + (monthIdx <= 1 ? 1 : 0);
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return `${months[monthIdx] ?? ""} ${day}, ${year}`;
}

function SongRow({
  track,
  palette,
  active,
  playing,
  favorite,
  pinned,
  coverUrl,
  authHeader,
  onPlay,
  onToggleFavorite,
  onOpenMenu,
}: {
  readonly track: Track;
  readonly palette: GracePalette;
  readonly active: boolean;
  readonly playing: boolean;
  readonly favorite: boolean;
  readonly pinned: boolean;
  readonly coverUrl: string | null;
  readonly authHeader: string | null;
  readonly onPlay: () => void;
  readonly onToggleFavorite: () => void;
  readonly onOpenMenu: () => void;
}) {
  return (
    <View
      layout={{
        paddingHorizontal: CONTROL_GUTTER,
        marginVertical: 2,
      }}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 8,
          paddingRight: 2,
          paddingVertical: 7,
        }}
        style={{
          background: active ? palette.secondaryContainerSoft : undefined,
          cornerRadius: 16,
          cornerCurve: "continuous",
        }}
      >
        <Pressable
          onPress={onPlay}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 13,
          }}
        >
          <RemoteImage
            url={coverUrl}
            authHeader={authHeader}
            album={track.album}
            artist={track.artist}
            title={track.title}
            size={52}
            cornerRadius={10}
          />
          <View layout={{ flex: 1, gap: 2 }}>
            <Text
              fontSize={16}
              fontWeight={active ? "bold" : "semibold"}
              color={active ? palette.accent : palette.ink}
              numberOfLines={1}
            >
              {track.title}
            </Text>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              {active && playing ? (
                <MaterialIcon name="graphic_eq" size={14} color={palette.accent} />
              ) : null}
              {pinned ? <MaterialIcon name="offline_pin" size={14} color={palette.accent} /> : null}
              <Text fontSize={13} color={palette.quiet} numberOfLines={1} layout={{ flex: 1 }}>
                {track.artist}
              </Text>
            </View>
          </View>
        </Pressable>

        <View layout={{ flexDirection: "row", alignItems: "center" }}>
          <Text fontSize={12} color={palette.quiet} layout={{ marginRight: 2 }}>
            {formatClock(track.durationMs)}
          </Text>
          <FavoriteHeartButton favorite={favorite} palette={palette} onPress={onToggleFavorite} />
          <GlyphButton
            icon="more_horiz"
            color={palette.quiet}
            size={40}
            iconSize={20}
            onPress={onOpenMenu}
          />
        </View>
      </View>
    </View>
  );
}

/**
 * Exact 3-layer fanned ShuffleRow matching Collection.kt (`04-library-songs.png`):
 * rotated -14deg sleeve + rotated +5deg sleeve + front 38dp primary Glass(10dp) with Shuffle icon.
 */
function ShuffleRow({
  label,
  tracks,
  palette,
  authHeader,
  coverUrlFor,
  onPress,
}: {
  readonly label: string;
  readonly tracks: ReadonlyArray<Track>;
  readonly palette: GracePalette;
  readonly authHeader: string | null;
  readonly coverUrlFor: (track: Track) => string | null;
  readonly onPress: () => void;
}) {
  const first = tracks[0];
  const second = tracks[1] ?? tracks[0];
  const countText = `${tracks.length} ${tracks.length === 1 ? "song" : "songs"} · ${formatTotalMinutes(tracks)}`;

  return (
    <Pressable
      onPress={onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: CONTENT_GUTTER,
        paddingVertical: 10,
        gap: 15,
      }}
    >
      <View
        layout={{
          width: 52,
          height: 52,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {first ? (
          <View
            layout={{ position: "absolute", width: 38, height: 38 }}
            style={{ translateX: -3, translateY: -3, rotate: -14 }}
          >
            <RemoteImage
              url={coverUrlFor(first)}
              authHeader={authHeader}
              album={first.album}
              artist={first.artist}
              title={first.title}
              size={38}
              cornerRadius={8}
            />
          </View>
        ) : null}
        {second ? (
          <View
            layout={{ position: "absolute", width: 38, height: 38 }}
            style={{ translateX: 2, translateY: -1, rotate: 5 }}
          >
            <RemoteImage
              url={coverUrlFor(second)}
              authHeader={authHeader}
              album={second.album}
              artist={second.artist}
              title={second.title}
              size={38}
              cornerRadius={8}
            />
          </View>
        ) : null}
        <Glass
          palette={palette}
          radius={10}
          primary
          elevated={false}
          layout={{
            width: 38,
            height: 38,
            alignItems: "center",
            justifyContent: "center",
          }}
          style={{ translateX: 4, translateY: 4 }}
        >
          <MaterialIcon name="shuffle" size={20} color={palette.onPrimary} />
        </Glass>
      </View>

      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} fontWeight="bold" color={palette.accent}>
          {label}
        </Text>
        <Text fontSize={13} color={palette.quiet}>
          {countText}
        </Text>
      </View>
    </Pressable>
  );
}

/**
 * Exact OfflinePolicyBanner matching Collection.kt (`08-library-offline.png`).
 */
function OfflinePolicyBanner({
  policyId,
  palette,
  onPress,
}: {
  readonly policyId: OfflinePolicyId;
  readonly palette: GracePalette;
  readonly onPress: () => void;
}) {
  const progress = useOfflineReconcileProgress();
  const option = OFFLINE_POLICIES.find((p) => p.id === policyId) ?? OFFLINE_POLICIES[0]!;
  const subtitle = progress.active
    ? `Saving ${progress.completed + 1} of ${progress.total} · ${progress.currentTitle}`
    : progress.failed > 0
      ? `${progress.completed} saved · ${progress.failed} failed`
      : option.summary;

  return (
    <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingTop: 4, paddingBottom: 14 }}>
      <Pressable
        onPress={onPress}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 14,
          paddingVertical: 14,
          gap: 13,
        }}
        style={{
          background: palette.panelSoft,
          cornerRadius: 18,
          cornerCurve: "continuous",
        }}
      >
        <MaterialIcon
          name={progress.active ? "downloading" : "offline_pin"}
          size={22}
          color={palette.accent}
        />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={15} fontWeight="semibold" color={palette.ink} numberOfLines={1}>
            Offline policy · {option.label}
          </Text>
          <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
            {subtitle}
          </Text>
        </View>
        <MaterialIcon name="chevron_right" size={20} color={palette.quiet} />
      </Pressable>
    </View>
  );
}

function EmptyMessage({
  text,
  actionLabel,
  palette,
  onAction,
}: {
  readonly text: string;
  readonly actionLabel?: string;
  readonly palette: GracePalette;
  readonly onAction?: () => void;
}) {
  return (
    <View
      layout={{
        paddingHorizontal: CONTENT_GUTTER,
        paddingTop: 18,
        gap: 18,
        alignItems: "flex-start",
      }}
    >
      <Text fontSize={16} lineHeight={23} color={palette.quiet}>
        {text}
      </Text>
      {actionLabel && onAction ? (
        <Pressable onPress={onAction} layout={{ paddingHorizontal: 12, paddingVertical: 10 }}>
          <Text fontSize={15} fontWeight="semibold" color={palette.accent}>
            {actionLabel}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function CollectionScreen({
  palette,
  blurredCover,
  route,
  filter,
  sort,
  offlinePolicy,
  onSelectFilter,
  onNavigate,
  onBack,
  onShowPanel,
  onExpandPlayer,
}: {
  readonly palette: GracePalette;
  readonly blurredCover: ImageLoader | null;
  readonly route: CollectionRoute;
  readonly filter: LibraryFilter;
  readonly sort: LibrarySort;
  readonly offlinePolicy: OfflinePolicyId;
  readonly onSelectFilter: (next: LibraryFilter) => void;
  readonly onNavigate: (next: CollectionRoute) => void;
  readonly onBack: () => void;
  readonly onShowPanel: (panel: MenuPanel) => void;
  readonly onExpandPlayer: () => void;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const insets = useSafeAreaInsets();
  const screen = useScreenSize();
  const offlineProgress = useOfflineReconcileProgress();
  const [searchQuery, setSearchQuery] = useState("");

  const authHeader = store.api.getAuthHeader();
  const bottomSpacer = state.currentTrack ? MINI_HEIGHT + insets.bottom + 36 : insets.bottom + 28;
  const topInset = Math.max(insets.top + 8, 28);
  const contentWidth = Math.min(screen.width, 620);
  const albumColWidth = Math.max(120, Math.floor((contentWidth - CONTENT_GUTTER * 2 - 15) / 2));

  const sortedTracks = useMemo(() => sortTracks(state.tracks, sort), [state.tracks, sort]);
  const favoriteTracks = useMemo(
    () => sortedTracks.filter((t) => state.favoriteIds.has(t.id)),
    [sortedTracks, state.favoriteIds],
  );
  const offlineTracks = useMemo(
    () => sortedTracks.filter((t) => state.pinnedTrackIds.has(t.id)),
    [sortedTracks, state.pinnedTrackIds],
  );
  const albums = useMemo(() => groupAlbums(state.tracks, sort), [state.tracks, sort]);

  const coverUrlFor = (track: Track, width: number = 128) => store.getTrackCoverUrl(track, width);

  const playList = (tracks: ReadonlyArray<Track>, index: number) => {
    const target = tracks[index];
    if (!target) return;
    store.playQueue(tracks, index);
  };

  const shuffleList = (tracks: ReadonlyArray<Track>) => {
    if (tracks.length === 0) return;
    const shuffled = [...tracks];
    let seed = (shuffled.length * 2_654_435_761 + state.queue.length * 31 + 17) >>> 0;
    for (let i = shuffled.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      const j = seed % (i + 1);
      const tmp = shuffled[i]!;
      shuffled[i] = shuffled[j]!;
      shuffled[j] = tmp;
    }
    store.playQueue(shuffled, 0);
  };

  if (route.kind === "search") {
    const q = searchQuery.trim().toLowerCase();
    const matchedTracks =
      q.length > 0
        ? state.tracks.filter(
            (t) =>
              t.title.toLowerCase().includes(q) ||
              t.artist.toLowerCase().includes(q) ||
              t.album.toLowerCase().includes(q),
          )
        : [];
    const matchedAlbums =
      q.length > 0
        ? albums.filter(
            (a) => a.album.toLowerCase().includes(q) || a.artist.toLowerCase().includes(q),
          )
        : [];
    const recentTracks = state.recentTrackIds
      .map((id) => state.tracks.find((t) => t.id === id))
      .filter((t): t is Track => t !== undefined);

    return (
      <View layout={{ flex: 1 }}>
        <Haze palette={palette} blurredCover={blurredCover} strong={false} />

        {/* Search top bar */}
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingTop: topInset,
            paddingBottom: 12,
            paddingLeft: CONTROL_GUTTER,
            paddingRight: CONTENT_GUTTER,
            gap: 8,
          }}
        >
          <GlyphButton icon="arrow_back" color={palette.ink} onPress={onBack} />
          <View
            layout={{
              flex: 1,
              height: 48,
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 18,
              paddingRight: 8,
            }}
            style={{
              background: palette.panelInput,
              cornerRadius: 24,
              cornerCurve: "continuous",
            }}
          >
            <TextInput
              defaultValue={searchQuery}
              onTextChanged={(e) => {
                setSearchQuery(e.text);
                void store.searchOnDemand(e.text);
              }}
              placeholder="Songs, albums or artists"
              layout={{ flex: 1, height: 38 }}
              style={{ background: "#00000000" }}
            />
            {searchQuery.length > 0 ? (
              <GlyphButton
                icon="close"
                color={palette.quiet}
                size={36}
                iconSize={18}
                onPress={() => {
                  setSearchQuery("");
                  void store.searchOnDemand("");
                }}
              />
            ) : null}
          </View>
        </View>

        <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
          <ScrollViewContent layout={{ paddingBottom: bottomSpacer }}>
            {q.length === 0 ? (
              <View layout={{ gap: 6 }}>
                <Text
                  fontSize={19}
                  fontWeight="bold"
                  color={palette.ink}
                  layout={{ paddingHorizontal: CONTENT_GUTTER, paddingTop: 6, paddingBottom: 6 }}
                >
                  Recently played
                </Text>
                {recentTracks.length === 0 ? (
                  <EmptyMessage text="Recently played songs will appear here." palette={palette} />
                ) : (
                  recentTracks.map((track, idx) => (
                    <SongRow
                      key={`${track.id}-${idx}`}
                      track={track}
                      palette={palette}
                      active={state.currentTrack?.id === track.id}
                      playing={state.audio.isPlaying}
                      favorite={state.favoriteIds.has(track.id)}
                      pinned={state.pinnedTrackIds.has(track.id)}
                      coverUrl={coverUrlFor(track)}
                      authHeader={authHeader}
                      onPlay={() => playList(recentTracks, idx)}
                      onToggleFavorite={() => void store.toggleFavorite(track.id)}
                      onOpenMenu={() => onShowPanel({ kind: "track", track })}
                    />
                  ))
                )}
              </View>
            ) : (
              <View layout={{ gap: 14 }}>
                {matchedAlbums.length > 0 ? (
                  <View layout={{ gap: 10 }}>
                    <Text
                      fontSize={16}
                      fontWeight="bold"
                      color={palette.ink}
                      layout={{ paddingHorizontal: CONTENT_GUTTER }}
                    >
                      Albums
                    </Text>
                    <ScrollView
                      layout={{ flex: 0, flexGrow: 0, width: "100%", height: 176 }}
                      showsHorizontalScrollIndicator={false}
                      showsVerticalScrollIndicator={false}
                    >
                      <ScrollViewContent
                        layout={{
                          flexDirection: "row",
                          paddingHorizontal: CONTENT_GUTTER,
                          gap: 14,
                        }}
                      >
                        {matchedAlbums.slice(0, 10).map((group) => (
                          <Pressable
                            key={group.key}
                            onPress={() =>
                              onNavigate({
                                kind: "album",
                                album: group.album,
                                artist: group.artist,
                                seed: group.seed,
                              })
                            }
                            layout={{ width: 128, gap: 6 }}
                          >
                            <RemoteImage
                              url={coverUrlFor(group.seed, 256)}
                              authHeader={authHeader}
                              album={group.album}
                              artist={group.artist}
                              title={group.seed.title}
                              size={128}
                              cornerRadius={13}
                            />
                            <Text
                              fontSize={14}
                              fontWeight="semibold"
                              color={palette.ink}
                              numberOfLines={1}
                            >
                              {group.album}
                            </Text>
                            <Text fontSize={12} color={palette.quiet} numberOfLines={1}>
                              {group.artist}
                            </Text>
                          </Pressable>
                        ))}
                      </ScrollViewContent>
                    </ScrollView>
                  </View>
                ) : null}

                {matchedTracks.length > 0 ? (
                  <View layout={{ gap: 2 }}>
                    <Text
                      fontSize={16}
                      fontWeight="bold"
                      color={palette.ink}
                      layout={{ paddingHorizontal: CONTENT_GUTTER, paddingBottom: 4 }}
                    >
                      Songs
                    </Text>
                    {matchedTracks.slice(0, 30).map((track, idx) => (
                      <SongRow
                        key={track.id}
                        track={track}
                        palette={palette}
                        active={state.currentTrack?.id === track.id}
                        playing={state.audio.isPlaying}
                        favorite={state.favoriteIds.has(track.id)}
                        pinned={state.pinnedTrackIds.has(track.id)}
                        coverUrl={coverUrlFor(track)}
                        authHeader={authHeader}
                        onPlay={() => playList(matchedTracks, idx)}
                        onToggleFavorite={() => void store.toggleFavorite(track.id)}
                        onOpenMenu={() => onShowPanel({ kind: "track", track })}
                      />
                    ))}
                  </View>
                ) : null}

                {state.onDemandResults.length > 0 || state.onDemandSearching ? (
                  <View layout={{ gap: 6 }}>
                    <View
                      layout={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 8,
                        paddingHorizontal: CONTENT_GUTTER,
                      }}
                    >
                      <MaterialIcon name="public" size={16} color={palette.accent} />
                      <Text fontSize={16} fontWeight="bold" color={palette.ink}>
                        On demand
                      </Text>
                    </View>
                    {state.onDemandSearching ? (
                      <Text
                        fontSize={14}
                        color={palette.quiet}
                        layout={{ paddingHorizontal: CONTENT_GUTTER }}
                      >
                        Searching catalog...
                      </Text>
                    ) : (
                      state.onDemandResults.map((song) => {
                        const odId = `od_${song.id}`;
                        const fav = state.favoriteIds.has(odId as never);
                        return (
                          <View
                            key={song.id}
                            layout={{
                              flexDirection: "row",
                              alignItems: "center",
                              paddingHorizontal: CONTENT_GUTTER,
                              paddingVertical: 7,
                              gap: 12,
                            }}
                          >
                            <Pressable
                              onPress={() => {
                                void store.playOnDemand(song);
                                onExpandPlayer();
                              }}
                              layout={{
                                flex: 1,
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 12,
                              }}
                            >
                              <RemoteImage
                                url={
                                  song.artworkUrl
                                    ? store.api.onDemandCoverUrl(song.artworkUrl)
                                    : null
                                }
                                authHeader={authHeader}
                                album={song.album}
                                artist={song.artist}
                                title={song.title}
                                size={50}
                                cornerRadius={10}
                              />
                              <View layout={{ flex: 1, gap: 2 }}>
                                <Text
                                  fontSize={15}
                                  fontWeight="semibold"
                                  color={palette.ink}
                                  numberOfLines={1}
                                >
                                  {song.title}
                                </Text>
                                <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                                  {song.artist}
                                </Text>
                              </View>
                            </Pressable>
                            <FavoriteHeartButton
                              favorite={fav}
                              palette={palette}
                              onPress={() => void store.toggleOnDemandFavorite(song)}
                            />
                          </View>
                        );
                      })
                    )}
                  </View>
                ) : null}

                {matchedTracks.length === 0 &&
                matchedAlbums.length === 0 &&
                state.onDemandResults.length === 0 &&
                !state.onDemandSearching ? (
                  <EmptyMessage
                    text={`No matches for "${searchQuery.trim()}".`}
                    palette={palette}
                  />
                ) : null}
              </View>
            )}
          </ScrollViewContent>
        </ScrollView>
      </View>
    );
  }

  if (route.kind === "album") {
    const albumTracks = state.tracks
      .filter(
        (t) =>
          (t.album || "Singles").toLowerCase() === route.album.toLowerCase() &&
          t.artist.toLowerCase() === route.artist.toLowerCase(),
      )
      .sort(
        (a, b) =>
          (a.discNumber ?? 1) - (b.discNumber ?? 1) ||
          (a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
          a.title.localeCompare(b.title),
      );
    const list = albumTracks.length > 0 ? albumTracks : [route.seed];
    const allPinned = list.every((t) => state.pinnedTrackIds.has(t.id));
    const heroSize = Math.round(Math.min(contentWidth * 0.66, 280));

    return (
      <View layout={{ flex: 1 }}>
        <Haze palette={palette} blurredCover={blurredCover} strong={false} />

        {/* Album top bar */}
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingTop: topInset,
            paddingBottom: 6,
            paddingHorizontal: CONTROL_GUTTER,
          }}
        >
          <GlyphButton icon="arrow_back" color={palette.ink} onPress={onBack} />
          <Text
            fontSize={22}
            fontWeight="bold"
            color={palette.ink}
            numberOfLines={1}
            layout={{ flex: 1, marginLeft: 4 }}
          >
            {route.album}
          </Text>
          <GlyphButton
            icon="more_horiz"
            color={palette.ink}
            onPress={() => onShowPanel({ kind: "track", track: route.seed })}
          />
        </View>

        <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
          <ScrollViewContent layout={{ paddingBottom: bottomSpacer }}>
            {/* Centered 66% AlbumHero matching 07-album-detail.png */}
            <View
              layout={{
                alignItems: "center",
                paddingHorizontal: CONTENT_GUTTER,
                paddingTop: 12,
                paddingBottom: 18,
                gap: 14,
              }}
            >
              <RemoteImage
                url={coverUrlFor(route.seed, 512)}
                authHeader={authHeader}
                album={route.album}
                artist={route.artist}
                title={route.seed.title}
                size={heroSize}
                cornerRadius={18}
              />

              <Pressable onPress={() => onNavigate({ kind: "artist", artist: route.artist })}>
                <Text fontSize={15} fontWeight="semibold" color={palette.accent}>
                  {route.artist}
                </Text>
              </Pressable>

              {/* Play album | Shuffle | Pin Glass pills */}
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 10,
                }}
              >
                <Glass palette={palette} radius={26} primary layout={{ height: 48 }}>
                  <Pressable
                    onPress={() => playList(list, 0)}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      height: 48,
                      paddingHorizontal: 20,
                      gap: 7,
                    }}
                  >
                    <MaterialIcon name="play_arrow" size={20} color={palette.onPrimary} />
                    <Text fontSize={15} fontWeight="semibold" color={palette.onPrimary}>
                      Play album
                    </Text>
                  </Pressable>
                </Glass>

                <Glass palette={palette} radius={26} layout={{ height: 48 }}>
                  <Pressable
                    onPress={() => shuffleList(list)}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      height: 48,
                      paddingHorizontal: 18,
                      gap: 7,
                    }}
                  >
                    <MaterialIcon name="shuffle" size={19} color={palette.ink} />
                    <Text fontSize={15} fontWeight="semibold" color={palette.ink}>
                      Shuffle
                    </Text>
                  </Pressable>
                </Glass>

                <Glass palette={palette} radius={24} layout={{ width: 48, height: 48 }}>
                  <Pressable
                    onPress={() => {
                      for (const t of list) {
                        const isPinned = state.pinnedTrackIds.has(t.id);
                        if (allPinned && isPinned) void store.togglePinTrack(t);
                        else if (!allPinned && !isPinned) void store.togglePinTrack(t);
                      }
                    }}
                    layout={{
                      width: 48,
                      height: 48,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <MaterialIcon
                      name={allPinned ? "offline_pin" : "download"}
                      size={21}
                      color={allPinned ? palette.accent : palette.ink}
                    />
                  </Pressable>
                </Glass>
              </View>
            </View>

            {list.map((track, idx) => (
              <SongRow
                key={track.id}
                track={track}
                palette={palette}
                active={state.currentTrack?.id === track.id}
                playing={state.audio.isPlaying}
                favorite={state.favoriteIds.has(track.id)}
                pinned={state.pinnedTrackIds.has(track.id)}
                coverUrl={coverUrlFor(track)}
                authHeader={authHeader}
                onPlay={() => playList(list, idx)}
                onToggleFavorite={() => void store.toggleFavorite(track.id)}
                onOpenMenu={() => onShowPanel({ kind: "track", track })}
              />
            ))}
          </ScrollViewContent>
        </ScrollView>
      </View>
    );
  }

  if (route.kind === "artist") {
    const artistTracks = sortedTracks.filter(
      (t) => t.artist.toLowerCase() === route.artist.toLowerCase(),
    );
    const artistAlbums = albums.filter(
      (a) => a.artist.toLowerCase() === route.artist.toLowerCase(),
    );

    return (
      <View layout={{ flex: 1 }}>
        <Haze palette={palette} blurredCover={blurredCover} strong={false} />
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingTop: topInset,
            paddingBottom: 6,
            paddingHorizontal: CONTROL_GUTTER,
          }}
        >
          <GlyphButton icon="arrow_back" color={palette.ink} onPress={onBack} />
          <Text
            fontSize={22}
            fontWeight="bold"
            color={palette.ink}
            numberOfLines={1}
            layout={{ flex: 1, marginLeft: 4 }}
          >
            {route.artist}
          </Text>
        </View>
        <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
          <ScrollViewContent layout={{ paddingBottom: bottomSpacer }}>
            {artistTracks.length > 0 ? (
              <ShuffleRow
                label="Shuffle artist"
                tracks={artistTracks}
                palette={palette}
                authHeader={authHeader}
                coverUrlFor={coverUrlFor}
                onPress={() => shuffleList(artistTracks)}
              />
            ) : null}

            {artistAlbums.length > 0 ? (
              <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingVertical: 10, gap: 10 }}>
                <Text fontSize={17} fontWeight="bold" color={palette.ink}>
                  Albums
                </Text>
                <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 15 }}>
                  {artistAlbums.map((group) => (
                    <Pressable
                      key={group.key}
                      onPress={() =>
                        onNavigate({
                          kind: "album",
                          album: group.album,
                          artist: group.artist,
                          seed: group.seed,
                        })
                      }
                      layout={{ width: albumColWidth, gap: 6 }}
                    >
                      <RemoteImage
                        url={coverUrlFor(group.seed, 512)}
                        authHeader={authHeader}
                        album={group.album}
                        artist={group.artist}
                        title={group.seed.title}
                        size={albumColWidth}
                        cornerRadius={13}
                      />
                      <Text fontSize={15} fontWeight="bold" color={palette.ink} numberOfLines={1}>
                        {group.album}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            ) : null}

            {artistTracks.map((track, idx) => (
              <SongRow
                key={track.id}
                track={track}
                palette={palette}
                active={state.currentTrack?.id === track.id}
                playing={state.audio.isPlaying}
                favorite={state.favoriteIds.has(track.id)}
                pinned={state.pinnedTrackIds.has(track.id)}
                coverUrl={coverUrlFor(track)}
                authHeader={authHeader}
                onPlay={() => playList(artistTracks, idx)}
                onToggleFavorite={() => void store.toggleFavorite(track.id)}
                onOpenMenu={() => onShowPanel({ kind: "track", track })}
              />
            ))}
          </ScrollViewContent>
        </ScrollView>
      </View>
    );
  }

  return (
    <View layout={{ flex: 1 }}>
      <Haze palette={palette} blurredCover={blurredCover} strong={false} />

      {/* Top Header: Library | Sort Newest | Search | Settings */}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingTop: topInset + 4,
          paddingBottom: 10,
          paddingLeft: CONTENT_GUTTER,
          paddingRight: CONTROL_GUTTER,
        }}
      >
        <Text fontSize={30} fontWeight="bold" color={palette.ink} layout={{ flex: 1 }}>
          Library
        </Text>

        <Pressable
          onPress={() => onShowPanel({ kind: "sort" })}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            height: 44,
            paddingHorizontal: 10,
            gap: 6,
          }}
          style={{ cornerRadius: 22 }}
        >
          <MaterialIcon name="sort" size={20} color={palette.ink} />
          <Text fontSize={14} fontWeight="semibold" color={palette.ink}>
            {sort}
          </Text>
        </Pressable>

        <GlyphButton
          icon="search"
          color={palette.ink}
          size={44}
          iconSize={22}
          onPress={() => onNavigate({ kind: "search" })}
        />
        <GlyphButton
          icon="settings"
          color={palette.ink}
          size={44}
          iconSize={22}
          onPress={() => onShowPanel({ kind: "playback" })}
        />
      </View>

      {/* Filter Pills Bar: Favorites | Albums | Songs | Offline | Memories */}
      <View layout={{ height: 52, justifyContent: "center" }}>
        <ScrollView
          layout={{ flex: 0, flexGrow: 0, width: "100%", height: 52 }}
          showsHorizontalScrollIndicator={false}
          showsVerticalScrollIndicator={false}
        >
          <ScrollViewContent
            layout={{
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: CONTENT_GUTTER,
              gap: 9,
            }}
          >
            {LIBRARY_FILTERS.map((tab) => {
              const selected = tab === filter;
              const showDownloadDot = tab === "Offline" && offlineProgress.active;
              return (
                <Pressable
                  key={tab}
                  onPress={() => onSelectFilter(tab)}
                  layout={{
                    height: 42,
                    paddingHorizontal: 18,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                  }}
                  style={{
                    background: selected ? palette.secondaryContainer : palette.panelSoft,
                    cornerRadius: 24,
                    cornerCurve: "continuous",
                  }}
                >
                  <Text
                    fontSize={14}
                    fontWeight={selected ? "bold" : "medium"}
                    color={selected ? palette.onSecondaryContainer : palette.ink}
                  >
                    {tab}
                  </Text>
                  {showDownloadDot ? (
                    <View
                      layout={{ width: 6, height: 6 }}
                      style={{ background: palette.accent, cornerRadius: 3 }}
                    />
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      </View>

      {/* Active Tab Content */}
      <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
        <ScrollViewContent layout={{ paddingTop: 6, paddingBottom: bottomSpacer }}>
          {filter === "Favorites" ? (
            favoriteTracks.length === 0 ? (
              <EmptyMessage
                text="Tap the heart on any song to save it here."
                actionLabel="Browse songs"
                palette={palette}
                onAction={() => onSelectFilter("Songs")}
              />
            ) : (
              <View>
                <ShuffleRow
                  label="Shuffle favorites"
                  tracks={favoriteTracks}
                  palette={palette}
                  authHeader={authHeader}
                  coverUrlFor={coverUrlFor}
                  onPress={() => shuffleList(favoriteTracks)}
                />
                {favoriteTracks.map((track, idx) => (
                  <SongRow
                    key={track.id}
                    track={track}
                    palette={palette}
                    active={state.currentTrack?.id === track.id}
                    playing={state.audio.isPlaying}
                    favorite={true}
                    pinned={state.pinnedTrackIds.has(track.id)}
                    coverUrl={coverUrlFor(track)}
                    authHeader={authHeader}
                    onPlay={() => playList(favoriteTracks, idx)}
                    onToggleFavorite={() => void store.toggleFavorite(track.id)}
                    onOpenMenu={() => onShowPanel({ kind: "track", track })}
                  />
                ))}
              </View>
            )
          ) : filter === "Albums" ? (
            albums.length === 0 ? (
              <EmptyMessage text="Your albums will appear here after syncing." palette={palette} />
            ) : (
              <View
                layout={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  paddingHorizontal: CONTENT_GUTTER,
                  paddingTop: 8,
                  columnGap: 15,
                  rowGap: 20,
                }}
              >
                {albums.map((group) => (
                  <Pressable
                    key={group.key}
                    onPress={() =>
                      onNavigate({
                        kind: "album",
                        album: group.album,
                        artist: group.artist,
                        seed: group.seed,
                      })
                    }
                    layout={{ width: albumColWidth, gap: 7 }}
                  >
                    <RemoteImage
                      url={coverUrlFor(group.seed, 512)}
                      authHeader={authHeader}
                      album={group.album}
                      artist={group.artist}
                      title={group.seed.title}
                      size={albumColWidth}
                      cornerRadius={13}
                    />
                    <View layout={{ gap: 2 }}>
                      <Text fontSize={15} fontWeight="bold" color={palette.ink} numberOfLines={1}>
                        {group.album}
                      </Text>
                      <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                        {group.artist}
                      </Text>
                    </View>
                  </Pressable>
                ))}
              </View>
            )
          ) : filter === "Songs" ? (
            sortedTracks.length === 0 ? (
              <EmptyMessage text="Your library is empty." palette={palette} />
            ) : (
              <View>
                <ShuffleRow
                  label="Shuffle songs"
                  tracks={sortedTracks}
                  palette={palette}
                  authHeader={authHeader}
                  coverUrlFor={coverUrlFor}
                  onPress={() => shuffleList(sortedTracks)}
                />
                {sortedTracks.map((track, idx) => (
                  <SongRow
                    key={track.id}
                    track={track}
                    palette={palette}
                    active={state.currentTrack?.id === track.id}
                    playing={state.audio.isPlaying}
                    favorite={state.favoriteIds.has(track.id)}
                    pinned={state.pinnedTrackIds.has(track.id)}
                    coverUrl={coverUrlFor(track)}
                    authHeader={authHeader}
                    onPlay={() => playList(sortedTracks, idx)}
                    onToggleFavorite={() => void store.toggleFavorite(track.id)}
                    onOpenMenu={() => onShowPanel({ kind: "track", track })}
                  />
                ))}
              </View>
            )
          ) : filter === "Offline" ? (
            <View>
              <OfflinePolicyBanner
                policyId={offlinePolicy}
                palette={palette}
                onPress={() => onShowPanel({ kind: "offlinePolicy" })}
              />
              {offlineTracks.length === 0 ? (
                <EmptyMessage
                  text="Pin songs or pick an offline policy to listen without a connection."
                  actionLabel="Browse songs"
                  palette={palette}
                  onAction={() => onSelectFilter("Songs")}
                />
              ) : (
                <View>
                  <ShuffleRow
                    label="Shuffle offline"
                    tracks={offlineTracks}
                    palette={palette}
                    authHeader={authHeader}
                    coverUrlFor={coverUrlFor}
                    onPress={() => shuffleList(offlineTracks)}
                  />
                  {offlineTracks.map((track, idx) => (
                    <SongRow
                      key={track.id}
                      track={track}
                      palette={palette}
                      active={state.currentTrack?.id === track.id}
                      playing={state.audio.isPlaying}
                      favorite={state.favoriteIds.has(track.id)}
                      pinned={true}
                      coverUrl={coverUrlFor(track)}
                      authHeader={authHeader}
                      onPlay={() => playList(offlineTracks, idx)}
                      onToggleFavorite={() => void store.toggleFavorite(track.id)}
                      onOpenMenu={() => onShowPanel({ kind: "track", track })}
                    />
                  ))}
                </View>
              )}
            </View>
          ) : // Memories tab (matches 09-library-memories.png)
          state.memories.length === 0 ? (
            <EmptyMessage
              text="Choose Save memory in a song's menu to remember where and when it found you."
              palette={palette}
            />
          ) : (
            <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingTop: 8, gap: 12 }}>
              {state.memories.map((memory: MusicMemory) => {
                const track = memory.trackId
                  ? state.tracks.find((t) => t.id === memory.trackId)
                  : undefined;
                return (
                  <View
                    key={memory.id}
                    layout={{
                      padding: 16,
                      gap: 10,
                    }}
                    style={{
                      background: palette.panelSoft,
                      cornerRadius: 18,
                      cornerCurve: "continuous",
                    }}
                  >
                    <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                      <Pressable
                        onPress={() => {
                          if (track) {
                            const idx = sortedTracks.findIndex((t) => t.id === track.id);
                            store.playQueue(sortedTracks, idx >= 0 ? idx : 0);
                          }
                        }}
                        layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 12 }}
                      >
                        <RemoteImage
                          url={track ? coverUrlFor(track) : null}
                          authHeader={authHeader}
                          album={track?.album ?? ""}
                          artist={track?.artist ?? memory.recognizedArtist}
                          title={track?.title ?? memory.recognizedTitle}
                          size={46}
                          cornerRadius={10}
                        />
                        <View layout={{ flex: 1, gap: 2 }}>
                          <Text
                            fontSize={15}
                            fontWeight="bold"
                            color={palette.ink}
                            numberOfLines={1}
                          >
                            {track?.title ?? memory.recognizedTitle}
                          </Text>
                          <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                            {track?.artist ?? memory.recognizedArtist} ·{" "}
                            {formatMemoryDate(memory.heardAtMs)}
                          </Text>
                        </View>
                      </Pressable>
                      <GlyphButton
                        icon="delete_outline"
                        color={palette.quiet}
                        size={38}
                        iconSize={19}
                        onPress={() => void store.deleteMemory(memory.id)}
                      />
                    </View>
                    {memory.note ? (
                      <Text fontSize={15} lineHeight={21} color={palette.ink}>
                        {memory.note}
                      </Text>
                    ) : null}
                    {memory.placeLabel ? (
                      <View layout={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                        <MaterialIcon name="location_on" size={14} color={palette.accent} />
                        <Text fontSize={12} color={palette.quiet}>
                          {memory.placeLabel}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          )}
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}

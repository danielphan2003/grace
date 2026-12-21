import { useEffect, useMemo, useRef, useState } from "react";
import type { Track } from "@grace/contracts";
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
import { M3E_MOTION, type NativeViewHandle, useEntranceSpring } from "../../ui/Motion.ts";
import type { PlayerTab, RootNavigationProp } from "../../navigation/routes.ts";
import {
  getGraceStore,
  useActiveBlurredCover,
  useGraceClock,
  useGraceState,
} from "../../state/graceStore.ts";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3ButtonGroup, type M3ButtonGroupItem } from "../../ui/M3ButtonGroup.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { M3Slider } from "../../ui/M3Slider.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { CONTENT_GUTTER, useSafeAreaInsets, useTheme } from "../../ui/theme.ts";
import { showNativeMenu, triggerHaptic } from "../../ui/uikit.ts";
import { buildTrackMenuActions } from "../library/libraryList.logic.ts";
import { formatClock, formatCodecBadge } from "./playerMotion.logic.ts";

const PLAYER_TABS: ReadonlyArray<PlayerTab> = ["cover", "queue", "lyrics"];
const PLAYER_TAB_ITEMS: ReadonlyArray<M3ButtonGroupItem> = [
  { label: "Cover" },
  { label: "Queue" },
  { label: "Lyrics" },
];

type QueueRowTypes = {
  readonly header: { readonly count: number; readonly totalMs: number; readonly themeKey: string };
  readonly empty: { readonly themeKey: string };
  readonly item: {
    readonly track: Track;
    readonly realIdx: number;
    readonly canMoveUp: boolean;
    readonly canMoveDown: boolean;
    readonly themeKey: string;
  };
};

function PlayerQueueList(props: {
  readonly upcoming: ReadonlyArray<Track>;
  readonly queueIndex: number;
  readonly queueLength: number;
  readonly authHeader: string | null;
}) {
  const store = getGraceStore();
  const theme = useTheme();
  const themeKey = `${theme.dark ? "d" : "l"}:${theme.primary}:${props.authHeader ?? ""}`;

  const upcomingMs = useMemo(
    () => props.upcoming.reduce((sum, t) => sum + Math.max(0, t.durationMs), 0),
    [props.upcoming],
  );

  const items = useMemo((): ReadonlyArray<ListItem<QueueRowTypes>> => {
    const out: Array<ListItem<QueueRowTypes>> = [
      {
        key: "header",
        type: "header",
        data: { count: props.upcoming.length, totalMs: upcomingMs, themeKey },
      },
    ];
    if (props.upcoming.length === 0) {
      out.push({ key: "empty", type: "empty", data: { themeKey } });
      return out;
    }
    for (let offset = 0; offset < props.upcoming.length; offset++) {
      const track = props.upcoming[offset]!;
      const realIdx = props.queueIndex + 1 + offset;
      out.push({
        key: `${track.id}#${realIdx}`,
        type: "item",
        data: {
          track,
          realIdx,
          canMoveUp: offset > 0,
          canMoveDown: realIdx + 1 < props.queueLength,
          themeKey,
        },
      });
    }
    return out;
  }, [props.upcoming, props.queueIndex, props.queueLength, upcomingMs, themeKey]);

  const [dataSource] = useState(() => {
    const ds = new ListDataSource<QueueRowTypes>({
      isContentEqualByType: {
        header: (a, b) =>
          a.data.count === b.data.count &&
          a.data.totalMs === b.data.totalMs &&
          a.data.themeKey === b.data.themeKey,
        empty: (a, b) => a.data.themeKey === b.data.themeKey,
        item: (a, b) =>
          a.data.track === b.data.track &&
          a.data.realIdx === b.data.realIdx &&
          a.data.canMoveUp === b.data.canMoveUp &&
          a.data.canMoveDown === b.data.canMoveDown &&
          a.data.themeKey === b.data.themeKey,
      },
    });
    ds.replaceData(items, false);
    return ds;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- syncs virtualized queue list items when queue updates
  useEffect(() => {
    dataSource.replaceData(items, false);
  }, [dataSource, items]);

  const renderers: ListRenderers<QueueRowTypes> = {
    header: ({ item }) => (
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: CONTENT_GUTTER,
          paddingVertical: 12,
        }}
      >
        <Text fontSize={20} fontWeight="bold" color={theme.foreground}>
          Up next
        </Text>
        <Text fontSize={13} color={theme.muted}>
          {`${item.data.count} ${item.data.count === 1 ? "song" : "songs"} · ${formatClock(item.data.totalMs)}`}
        </Text>
      </View>
    ),
    empty: () => (
      <View layout={{ paddingHorizontal: CONTENT_GUTTER, paddingVertical: 24 }}>
        <Text fontSize={15} color={theme.muted}>
          End of queue
        </Text>
      </View>
    ),
    item: ({ item }) => {
      const { track, realIdx, canMoveUp, canMoveDown } = item.data;
      return (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: CONTENT_GUTTER,
            paddingRight: 8,
            paddingVertical: 6,
            gap: 8,
          }}
        >
          <Pressable
            onPress={() => {
              triggerHaptic("selection");
              store.jumpToQueueIndex(realIdx);
            }}
            layout={{
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingVertical: 4,
            }}
            style={{ cornerRadius: 14 }}
          >
            <RemoteImage
              url={store.getTrackCoverUrl(track, 128)}
              authHeader={props.authHeader}
              album={track.album}
              artist={track.artist}
              title={track.title}
              size={46}
              cornerRadius={12}
            />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={15} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
                {track.title}
              </Text>
              <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                {track.artist}
              </Text>
            </View>
          </Pressable>
          <M3Button
            variant="icon"
            icon="more_horiz"
            contentDescription="Queue item options"
            onPress={() => {
              showNativeMenu(
                track.title,
                [
                  ...(canMoveUp ? [{ id: "up", title: "Move up" }] : []),
                  ...(canMoveDown ? [{ id: "down", title: "Move down" }] : []),
                  { id: "remove", title: "Remove from queue", destructive: true },
                ],
                (actionId) => {
                  if (actionId === "up") store.moveQueueItem(realIdx, realIdx - 1);
                  else if (actionId === "down") store.moveQueueItem(realIdx, realIdx + 1);
                  else if (actionId === "remove") store.removeFromQueue(realIdx);
                },
              );
            }}
          />
        </View>
      );
    },
  };

  return <List dataSource={dataSource} renderers={renderers} layout={{ flex: 1 }} />;
}

export function PlayerSheet(props: {
  readonly navigation: RootNavigationProp;
  readonly initialTab?: PlayerTab;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const blurredCover = useActiveBlurredCover();
  const [tab, setTab] = useState<PlayerTab>(props.initialTab ?? "cover");
  const [scrubMs, setScrubMs] = useState<number | null>(null);
  const clock = useGraceClock(tab === "lyrics" ? "lyrics" : "timeline");

  const artworkRef = useRef<NativeViewHandle | null>(null);
  const tabBodyRef = useRef<NativeViewHandle | null>(null);

  const track = state.currentTrack;

  useEntranceSpring(artworkRef, {
    triggerKey: track?.id ?? "",
    fromY: 10,
    fromScale: 0.94,
    duration: M3E_MOTION.spatial.duration,
    dampingRatio: M3E_MOTION.spatial.dampingRatio,
  });

  useEntranceSpring(tabBodyRef, {
    triggerKey: tab,
    fromY: 12,
    fromScale: 0.98,
    duration: M3E_MOTION.fastSpatial.duration,
    dampingRatio: M3E_MOTION.fastSpatial.dampingRatio,
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads lyrics document when switching to Lyrics tab or changing tracks
  useEffect(() => {
    if (tab === "lyrics" && track) {
      void store.loadLyricsForTrack(track);
    }
  }, [tab, store, track]);

  if (!track) {
    return (
      <View
        layout={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 12 }}
        style={{ background: theme.screen }}
      >
        <Text fontSize={16} color={theme.muted}>
          Nothing is playing right now.
        </Text>
        <M3Button variant="tonal" label="Close" onPress={() => props.navigation.goBack()} />
      </View>
    );
  }

  const authHeader = store.api.getAuthHeader();
  const coverUrl = store.getTrackCoverUrl(track, 512);
  const durationMs = state.audio.durationMs > 0 ? state.audio.durationMs : track.durationMs;
  const effectivePosMs = scrubMs ?? clock.positionMs;
  const isFavorite = state.favoriteIds.has(track.id);
  const isPinned = state.pinnedTrackIds.has(track.id);
  const hasNext = state.queueIndex + 1 < state.queue.length || state.repeatMode === "all";
  const codecBadge = formatCodecBadge(track);
  const tabIndex = PLAYER_TABS.indexOf(tab);
  const upcoming = state.queue.slice(state.queueIndex + 1);
  const lyrics = state.lyrics;
  const activeLineIndex = lyrics ? clock.activeLyric.lineIndex : -1;
  const hasTranslation = lyrics?.lines.some((l) => Boolean(l.translation)) ?? false;
  const hasRomanization = lyrics?.lines.some((l) => Boolean(l.romanization)) ?? false;

  const openTrackMenu = () => {
    const actions = buildTrackMenuActions({
      isFavorite,
      isPinned,
      hasAlbum: track.album.trim().length > 0,
      hasArtist: track.artist.trim().length > 0,
    });
    showNativeMenu(track.title, actions, (actionId) => {
      if (actionId === "favorite") void store.toggleFavorite(track.id);
      else if (actionId === "pin") void store.togglePinTrack(track);
      else if (actionId === "radio") void store.startSonicRadio(track);
      else if (actionId === "memory")
        props.navigation.navigate("SaveMemory", { trackId: track.id });
      else if (actionId === "album") {
        props.navigation.goBack();
        props.navigation.navigate("AlbumDetail", {
          album: track.album,
          artist: track.artist,
          seedTrackId: track.id,
        });
      } else if (actionId === "artist") {
        props.navigation.goBack();
        props.navigation.navigate("ArtistDetail", { artist: track.artist });
      }
    });
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {blurredCover ? (
        <Image
          image={blurredCover}
          resizeMode="cover"
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          style={{ opacity: theme.dark ? 0.16 : 0.1 }}
        />
      ) : null}

      <View
        layout={{
          flex: 1,
          paddingTop: 8,
          paddingBottom: Math.max(insets.bottom + 12, 20),
          gap: 12,
        }}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: CONTENT_GUTTER,
            gap: 8,
          }}
        >
          <M3ButtonGroup
            items={PLAYER_TAB_ITEMS}
            selectedIndex={tabIndex < 0 ? 0 : tabIndex}
            onSelect={(idx) => {
              const next = PLAYER_TABS[idx];
              if (next) {
                triggerHaptic("selection");
                setTab(next);
              }
            }}
            layout={{ flex: 1 }}
          />
          <M3Button
            variant="icon"
            icon="tune"
            contentDescription="Playback settings"
            onPress={() => props.navigation.navigate("PlaybackSettings")}
          />
        </View>

        <View ref={tabBodyRef} layout={{ flex: 1 }}>
          {tab === "cover" ? (
            <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
              <ScrollViewContent
                layout={{
                  paddingHorizontal: 24,
                  paddingTop: 12,
                  paddingBottom: 16,
                  gap: 20,
                  alignItems: "center",
                }}
              >
                <View ref={artworkRef} layout={{ alignItems: "center", paddingTop: 4 }}>
                  <RemoteImage
                    url={coverUrl}
                    authHeader={authHeader}
                    album={track.album}
                    artist={track.artist}
                    title={track.title}
                    size={296}
                    cornerRadius={28}
                    borderColor={theme.separator}
                  />
                </View>

                <View
                  layout={{
                    width: "100%",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <Pressable
                    onPress={() => {
                      if (track.album.trim()) {
                        props.navigation.goBack();
                        props.navigation.navigate("AlbumDetail", {
                          album: track.album,
                          artist: track.artist,
                          seedTrackId: track.id,
                        });
                      }
                    }}
                    layout={{ flex: 1, gap: 4, paddingVertical: 4 }}
                    style={{ cornerRadius: 12 }}
                  >
                    <Text
                      fontSize={22}
                      fontWeight="bold"
                      color={theme.foreground}
                      numberOfLines={2}
                    >
                      {track.title}
                    </Text>
                    <Text fontSize={15} color={theme.muted} numberOfLines={1}>
                      {track.artist}
                    </Text>
                  </Pressable>
                  <M3Button
                    variant="icon"
                    icon={isFavorite ? "favorite" : "favorite_border"}
                    checked={isFavorite}
                    checkable
                    contentDescription={isFavorite ? "Remove favorite" : "Favorite"}
                    onPress={() => {
                      triggerHaptic("impact");
                      void store.toggleFavorite(track.id);
                    }}
                  />
                  <M3Button
                    variant="icon"
                    icon="more_horiz"
                    contentDescription="Track options"
                    onPress={openTrackMenu}
                  />
                </View>

                <View layout={{ width: "100%", gap: 4 }}>
                  {state.audio.error ? (
                    <M3Button
                      variant="outlined"
                      icon="refresh"
                      label={`${state.audio.error} · Retry`}
                      onPress={() => store.togglePlayPause()}
                    />
                  ) : null}

                  <M3Slider
                    value={Math.min(effectivePosMs, Math.max(1, durationMs))}
                    min={0}
                    max={Math.max(1, durationMs)}
                    enabled={durationMs > 0}
                    onValueChange={(val) => setScrubMs(val)}
                    onChangeFinished={(val) => {
                      setScrubMs(null);
                      store.seek(val);
                    }}
                    layout={{ width: "100%" }}
                  />

                  <View
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingHorizontal: 4,
                    }}
                  >
                    <Text fontSize={12} color={theme.muted}>
                      {formatClock(effectivePosMs)}
                    </Text>
                    {codecBadge ? (
                      <Text fontSize={11} fontWeight="medium" color={theme.primary}>
                        {codecBadge}
                      </Text>
                    ) : null}
                    <Text fontSize={12} color={theme.muted}>
                      {formatClock(durationMs)}
                    </Text>
                  </View>
                </View>

                <View
                  layout={{
                    width: "100%",
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingTop: 4,
                  }}
                >
                  <M3Button
                    variant="icon"
                    icon="shuffle"
                    checked={state.shuffle}
                    checkable
                    contentDescription="Shuffle"
                    onPress={() => {
                      triggerHaptic("selection");
                      store.toggleShuffle();
                    }}
                  />
                  <M3Button
                    variant="iconTonal"
                    icon="skip_previous"
                    iconSize={26}
                    contentDescription="Previous track"
                    onPress={() => {
                      triggerHaptic("selection");
                      store.previous();
                    }}
                    layout={{ width: 56, height: 56 }}
                  />
                  {state.audio.isBuffering ? (
                    <View
                      layout={{
                        width: 68,
                        height: 68,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <M3LoadingIndicator size={48} />
                    </View>
                  ) : (
                    <M3Button
                      variant="iconFilled"
                      icon={state.audio.isPlaying ? "pause" : "play_arrow"}
                      iconSize={32}
                      checked={state.audio.isPlaying}
                      checkable
                      contentDescription={state.audio.isPlaying ? "Pause" : "Play"}
                      onPress={() => {
                        triggerHaptic("impact");
                        store.togglePlayPause();
                      }}
                      layout={{ width: 68, height: 68 }}
                    />
                  )}
                  <M3Button
                    variant="iconTonal"
                    icon="skip_next"
                    iconSize={26}
                    enabled={hasNext}
                    contentDescription="Next track"
                    onPress={() => {
                      triggerHaptic("selection");
                      store.next();
                    }}
                    layout={{ width: 56, height: 56 }}
                  />
                  <M3Button
                    variant="icon"
                    icon={state.repeatMode === "one" ? "repeat_one" : "repeat"}
                    checked={state.repeatMode !== "off"}
                    checkable
                    contentDescription="Repeat mode"
                    onPress={() => {
                      triggerHaptic("selection");
                      store.cycleRepeatMode();
                    }}
                  />
                </View>
              </ScrollViewContent>
            </ScrollView>
          ) : tab === "queue" ? (
            <PlayerQueueList
              upcoming={upcoming}
              queueIndex={state.queueIndex}
              queueLength={state.queue.length}
              authHeader={authHeader}
            />
          ) : (
            <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
              <ScrollViewContent
                layout={{
                  paddingHorizontal: 24,
                  paddingTop: 12,
                  paddingBottom: 32,
                  gap: 18,
                }}
              >
                {hasTranslation || hasRomanization ? (
                  <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    {hasTranslation ? (
                      <M3Button
                        variant={state.lyricsPrefs.showTranslation ? "tonal" : "outlined"}
                        label="Translation"
                        icon={state.lyricsPrefs.showTranslation ? "check" : undefined}
                        onPress={() =>
                          store.updateLyricsPrefs({
                            showTranslation: !state.lyricsPrefs.showTranslation,
                          })
                        }
                      />
                    ) : null}
                    {hasRomanization ? (
                      <M3Button
                        variant={state.lyricsPrefs.showRomanization ? "tonal" : "outlined"}
                        label="Romanization"
                        icon={state.lyricsPrefs.showRomanization ? "check" : undefined}
                        onPress={() =>
                          store.updateLyricsPrefs({
                            showRomanization: !state.lyricsPrefs.showRomanization,
                          })
                        }
                      />
                    ) : null}
                  </View>
                ) : null}

                {state.lyricsStatus === "loading" ? (
                  <View layout={{ alignItems: "center", paddingVertical: 40, gap: 12 }}>
                    <M3LoadingIndicator size={40} />
                    <Text fontSize={14} color={theme.muted}>
                      Loading lyrics...
                    </Text>
                  </View>
                ) : !lyrics || lyrics.lines.length === 0 ? (
                  <View layout={{ paddingVertical: 40 }}>
                    <Text fontSize={16} color={theme.muted}>
                      No lyrics found for this song.
                    </Text>
                  </View>
                ) : (
                  <View layout={{ gap: 22 }}>
                    {lyrics.lines.map((line, idx) => {
                      const isActive = idx === activeLineIndex;
                      const isSynced = line.startMs !== undefined;
                      return (
                        <Pressable
                          key={idx}
                          disabled={!isSynced}
                          onPress={() => {
                            if (line.startMs !== undefined) {
                              triggerHaptic("selection");
                              store.seek(line.startMs);
                            }
                          }}
                          layout={{ gap: 4, paddingVertical: 4 }}
                          style={{ cornerRadius: 12 }}
                        >
                          <Text
                            fontSize={isActive ? 24 : 20}
                            lineHeight={isActive ? 32 : 28}
                            fontWeight="bold"
                            color={isActive ? theme.primary : theme.foreground}
                            style={{ opacity: !isSynced || isActive ? 1 : 0.42 }}
                          >
                            {line.text}
                          </Text>
                          {state.lyricsPrefs.showRomanization && line.romanization ? (
                            <Text
                              fontSize={14}
                              lineHeight={20}
                              color={theme.muted}
                              style={{ opacity: !isSynced || isActive ? 0.92 : 0.38 }}
                            >
                              {line.romanization}
                            </Text>
                          ) : null}
                          {state.lyricsPrefs.showTranslation && line.translation ? (
                            <Text
                              fontSize={14}
                              lineHeight={20}
                              color={theme.muted}
                              style={{ opacity: !isSynced || isActive ? 0.88 : 0.38 }}
                            >
                              {line.translation}
                            </Text>
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                )}
              </ScrollViewContent>
            </ScrollView>
          )}
        </View>
      </View>
    </View>
  );
}

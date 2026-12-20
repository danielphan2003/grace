import { useEffect, useMemo, useState } from "react";
import type { Track } from "@grace/contracts";
import {
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  ScrollView,
  ScrollViewContent,
  Text,
  useSafeAreaInsets,
  View,
} from "nitro-ui-renderer";
import type { ImageLoader } from "nitro-ui-renderer/hybrids";
import { getGraceStore, useGraceClock, useGraceState, useSleepTimer } from "../state/graceStore.ts";
import {
  FavoriteHeartButton,
  Glass,
  GlyphButton,
  Hairline,
  Haze,
  SheetHandle,
} from "../ui/Glass.tsx";
import { MaterialIcon, type MaterialIconName } from "../ui/MaterialIcon.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { RemoteImage } from "../ui/RemoteImage.tsx";
import {
  CONTENT_GUTTER,
  CONTROL_GUTTER,
  CONTROL_SIZE,
  useScreenSize,
  type GracePalette,
} from "../ui/theme.ts";
import { formatClock, WaveformSeekBar } from "../ui/WaveformSeekBar.tsx";
import type { MenuPanel } from "./CollectionScreen.tsx";

export type PlayerPage = "mini" | "cover" | "queue" | "lyrics";

function ModeButton({
  icon,
  active,
  palette,
  onPress,
}: {
  readonly icon: MaterialIconName;
  readonly active: boolean;
  readonly palette: GracePalette;
  readonly onPress: () => void;
}) {
  return (
    <View
      layout={{
        width: CONTROL_SIZE,
        height: CONTROL_SIZE,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <GlyphButton
        icon={icon}
        color={active ? palette.accent : palette.quiet}
        size={CONTROL_SIZE}
        iconSize={22}
        onPress={onPress}
      />
      {active ? (
        <View
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", bottom: 4, width: 4, height: 4 }}
          style={{ background: palette.accent, cornerRadius: 2 }}
        />
      ) : null}
    </View>
  );
}

/**
 * Exact port of Jetpack Compose `CoverScreen`, `QueueContent`, and `LyricsContent`
 * (`Listen.kt`, `Queue.kt`, `Lyrics.kt`).
 */
type QueueRowTypes = {
  readonly header: { readonly count: number; readonly totalMs: number; readonly themeKey: string };
  readonly empty: { readonly themeKey: string };
  readonly item: {
    readonly track: Track;
    readonly offset: number;
    readonly realIdx: number;
    readonly expanded: boolean;
    readonly queueLength: number;
    readonly themeKey: string;
  };
};

function VirtualizedQueueList({
  upcoming,
  upcomingMs,
  queueIndex,
  queueLength,
  expandedQueueIdx,
  palette,
  authHeader,
  onToggleExpand,
  onJump,
  onRemove,
  onMove,
}: {
  readonly upcoming: ReadonlyArray<Track>;
  readonly upcomingMs: number;
  readonly queueIndex: number;
  readonly queueLength: number;
  readonly expandedQueueIdx: number | null;
  readonly palette: GracePalette;
  readonly authHeader: string | null;
  readonly onToggleExpand: (idx: number | null) => void;
  readonly onJump: (idx: number) => void;
  readonly onRemove: (idx: number) => void;
  readonly onMove: (from: number, to: number) => void;
}) {
  const store = getGraceStore();
  const themeKey = `${palette.isDark ? "d" : "l"}:${palette.hue}:${palette.accent}:${authHeader ?? ""}`;

  const items = useMemo((): ReadonlyArray<ListItem<QueueRowTypes>> => {
    const out: Array<ListItem<QueueRowTypes>> = [
      {
        key: "header",
        type: "header",
        data: { count: upcoming.length, totalMs: upcomingMs, themeKey },
      },
    ];
    if (upcoming.length === 0) {
      out.push({ key: "empty", type: "empty", data: { themeKey } });
      return out;
    }
    for (let offset = 0; offset < upcoming.length; offset++) {
      const track = upcoming[offset]!;
      const realIdx = queueIndex + 1 + offset;
      out.push({
        key: `${track.id}#${realIdx}`,
        type: "item",
        data: {
          track,
          offset,
          realIdx,
          expanded: expandedQueueIdx === realIdx,
          queueLength,
          themeKey,
        },
      });
    }
    return out;
  }, [expandedQueueIdx, queueIndex, queueLength, themeKey, upcoming, upcomingMs]);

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
          a.data.offset === b.data.offset &&
          a.data.realIdx === b.data.realIdx &&
          a.data.expanded === b.data.expanded &&
          a.data.queueLength === b.data.queueLength &&
          a.data.themeKey === b.data.themeKey,
      },
    });
    ds.replaceData(items, false);
    return ds;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- updates virtualized Queue ListDataSource when upcoming tracks change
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
          paddingBottom: 14,
        }}
      >
        <Text fontSize={24} fontWeight="bold" color={palette.ink}>
          Up next
        </Text>
        <Text fontSize={13} color={palette.quiet}>
          {`${item.data.count} ${item.data.count === 1 ? "song" : "songs"} · ${formatClock(item.data.totalMs)}`}
        </Text>
      </View>
    ),
    empty: () => (
      <Text
        fontSize={16}
        color={palette.quiet}
        layout={{ paddingHorizontal: CONTENT_GUTTER, paddingTop: 14 }}
      >
        End of queue
      </Text>
    ),
    item: ({ item }) => {
      const { track, offset, realIdx, expanded } = item.data;
      return (
        <View layout={{ paddingHorizontal: CONTROL_GUTTER }}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              paddingVertical: 6,
              paddingHorizontal: 4,
              gap: 8,
            }}
          >
            <GlyphButton
              icon="drag_handle"
              color={expanded ? palette.accent : palette.quiet}
              size={38}
              iconSize={20}
              onPress={() => onToggleExpand(expanded ? null : realIdx)}
            />
            <Pressable
              onPress={() => onJump(realIdx)}
              layout={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
              }}
            >
              <RemoteImage
                url={store.getTrackCoverUrl(track, 128)}
                authHeader={authHeader}
                album={track.album}
                artist={track.artist}
                title={track.title}
                size={44}
                cornerRadius={10}
              />
              <View layout={{ flex: 1, gap: 1 }}>
                <Text fontSize={15} fontWeight="semibold" color={palette.ink} numberOfLines={1}>
                  {track.title}
                </Text>
                <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                  {track.artist}
                </Text>
              </View>
            </Pressable>
            <GlyphButton
              icon="close"
              color={palette.quiet}
              size={38}
              iconSize={19}
              onPress={() => {
                onToggleExpand(null);
                onRemove(realIdx);
              }}
            />
          </View>

          {expanded ? (
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingLeft: 46,
                paddingBottom: 8,
              }}
            >
              {offset > 0 ? (
                <Pressable
                  onPress={() => {
                    onMove(realIdx, queueIndex + 1);
                    onToggleExpand(null);
                  }}
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                  }}
                  style={{ background: palette.panelSoft, cornerRadius: 16 }}
                >
                  <MaterialIcon name="playlist_play" size={16} color={palette.ink} />
                  <Text fontSize={12} fontWeight="semibold" color={palette.ink}>
                    Play next
                  </Text>
                </Pressable>
              ) : null}
              {offset > 0 ? (
                <GlyphButton
                  icon="keyboard_arrow_up"
                  color={palette.ink}
                  size={36}
                  iconSize={20}
                  background={palette.panelSoft}
                  onPress={() => {
                    onMove(realIdx, realIdx - 1);
                    onToggleExpand(realIdx - 1);
                  }}
                />
              ) : null}
              {realIdx + 1 < item.data.queueLength ? (
                <GlyphButton
                  icon="keyboard_arrow_down"
                  color={palette.ink}
                  size={36}
                  iconSize={20}
                  background={palette.panelSoft}
                  onPress={() => {
                    onMove(realIdx, realIdx + 1);
                    onToggleExpand(realIdx + 1);
                  }}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      );
    },
  };

  return (
    <List
      dataSource={dataSource}
      renderers={renderers}
      estimatedItemSize={60}
      contentPadding={{ top: 14, bottom: 24 }}
      showsVerticalScrollIndicator={false}
      layout={{ flex: 1 }}
    />
  );
}

export function PlayerOverlay({
  palette,
  blurredCover,
  page,
  onChangePage,
  onOpenAlbum,
  onShowPanel,
}: {
  readonly palette: GracePalette;
  readonly blurredCover: ImageLoader | null;
  readonly page: Exclude<PlayerPage, "mini">;
  readonly onChangePage: (next: PlayerPage) => void;
  readonly onOpenAlbum: (album: string, artist: string, seed: Track) => void;
  readonly onOpenArtist: (artist: string) => void;
  readonly onShowPanel: (panel: MenuPanel) => void;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const clock = useGraceClock(page === "lyrics" ? "lyrics" : "timeline");
  const sleepMinutes = useSleepTimer();
  const insets = useSafeAreaInsets();
  const screen = useScreenSize();
  const [expandedQueueIdx, setExpandedQueueIdx] = useState<number | null>(null);

  const track = state.currentTrack;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads lyrics document when opening the Lyrics page or switching tracks
  useEffect(() => {
    if (page === "lyrics" && track) {
      void store.loadLyricsForTrack(track);
    }
  }, [page, store, track]);

  if (!track) return null;

  const authHeader = store.api.getAuthHeader();
  const coverUrl = store.getTrackCoverUrl(track, 512);
  const thumbUrl = store.getTrackCoverUrl(track, 128);
  const favorite = state.favoriteIds.has(track.id);
  const duration = state.audio.durationMs > 0 ? state.audio.durationMs : track.durationMs;
  const hasNext = state.queueIndex + 1 < state.queue.length || state.repeatMode === "all";
  const topInset = Math.max(insets.top + 4, 24);
  const bottomInset = Math.max(insets.bottom + 10, 20);

  if (page === "queue" || page === "lyrics") {
    const upcoming = state.queue.slice(state.queueIndex + 1);
    const upcomingMs = upcoming.reduce((sum, t) => sum + Math.max(0, t.durationMs), 0);
    const lyrics = state.lyrics;
    const activeLineIndex = lyrics ? clock.activeLyric.lineIndex : -1;
    const hasTranslation = lyrics?.lines.some((l) => Boolean(l.translation)) ?? false;
    const hasRomanization = lyrics?.lines.some((l) => Boolean(l.romanization)) ?? false;

    return (
      <View layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}>
        <Haze palette={palette} blurredCover={blurredCover} strong={page === "lyrics"} />

        <View
          layout={{
            flex: 1,
            paddingTop: topInset,
            paddingBottom: bottomInset,
            width: "100%",
            maxWidth: 620,
            alignSelf: "center",
          }}
        >
          <SheetHandle palette={palette} />

          {/* Compact header matching Listen.kt showSecondary */}
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              minHeight: 64,
              paddingHorizontal: CONTROL_GUTTER,
            }}
          >
            <GlyphButton
              icon="keyboard_arrow_down"
              color={palette.ink}
              size={CONTROL_SIZE}
              iconSize={26}
              onPress={() => onChangePage("cover")}
            />
            <Pressable
              onPress={() => onChangePage("cover")}
              layout={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                paddingVertical: 6,
                paddingRight: 6,
              }}
            >
              <RemoteImage
                url={thumbUrl}
                authHeader={authHeader}
                album={track.album}
                artist={track.artist}
                title={track.title}
                size={44}
                cornerRadius={10}
              />
              <View layout={{ flex: 1, gap: 1 }}>
                <Text fontSize={15} fontWeight="bold" color={palette.ink} numberOfLines={1}>
                  {track.title}
                </Text>
                <Text fontSize={13} color={palette.quiet} numberOfLines={1}>
                  {track.artist}
                </Text>
              </View>
            </Pressable>

            <GlyphButton
              icon={state.audio.isPlaying ? "pause" : "play_arrow"}
              color={palette.ink}
              size={44}
              iconSize={24}
              onPress={() => store.togglePlayPause()}
            />
            <GlyphButton
              icon="skip_next"
              color={palette.ink}
              size={44}
              iconSize={24}
              disabled={!hasNext}
              onPress={() => store.next()}
            />
          </View>

          <Hairline palette={palette} marginHorizontal={CONTENT_GUTTER} />

          {page === "queue" ? (
            <VirtualizedQueueList
              upcoming={upcoming}
              upcomingMs={upcomingMs}
              queueIndex={state.queueIndex}
              queueLength={state.queue.length}
              expandedQueueIdx={expandedQueueIdx}
              palette={palette}
              authHeader={authHeader}
              onToggleExpand={setExpandedQueueIdx}
              onJump={(idx) => store.jumpToQueueIndex(idx)}
              onRemove={(idx) => store.removeFromQueue(idx)}
              onMove={(from, to) => store.moveQueueItem(from, to)}
            />
          ) : (
            // LYRICS PAGE (matches 15-lyrics.png)
            <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
              <ScrollViewContent
                layout={{
                  paddingHorizontal: CONTENT_GUTTER,
                  paddingTop: 14,
                  paddingBottom: 36,
                  gap: 18,
                }}
              >
                <View layout={{ gap: 10 }}>
                  <Text fontSize={24} fontWeight="bold" color={palette.ink}>
                    Lyrics
                  </Text>
                  {hasTranslation || hasRomanization ? (
                    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                      {hasTranslation ? (
                        <Pressable
                          onPress={() =>
                            store.updateLyricsPrefs({
                              showTranslation: !state.lyricsPrefs.showTranslation,
                            })
                          }
                          layout={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 5,
                            paddingHorizontal: 14,
                            paddingVertical: 7,
                          }}
                          style={{
                            background: state.lyricsPrefs.showTranslation
                              ? palette.secondaryContainer
                              : palette.panelSoft,
                            cornerRadius: 20,
                          }}
                        >
                          {state.lyricsPrefs.showTranslation ? (
                            <MaterialIcon name="check" size={15} color={palette.accent} />
                          ) : null}
                          <Text fontSize={13} fontWeight="semibold" color={palette.ink}>
                            Translation
                          </Text>
                        </Pressable>
                      ) : null}
                      {hasRomanization ? (
                        <Pressable
                          onPress={() =>
                            store.updateLyricsPrefs({
                              showRomanization: !state.lyricsPrefs.showRomanization,
                            })
                          }
                          layout={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 5,
                            paddingHorizontal: 14,
                            paddingVertical: 7,
                          }}
                          style={{
                            background: state.lyricsPrefs.showRomanization
                              ? palette.secondaryContainer
                              : palette.panelSoft,
                            cornerRadius: 20,
                          }}
                        >
                          {state.lyricsPrefs.showRomanization ? (
                            <MaterialIcon name="check" size={15} color={palette.accent} />
                          ) : null}
                          <Text fontSize={13} fontWeight="semibold" color={palette.ink}>
                            Romanization
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}
                </View>

                {state.lyricsStatus === "loading" ? (
                  <Text fontSize={16} color={palette.quiet}>
                    Loading lyrics...
                  </Text>
                ) : !lyrics || lyrics.lines.length === 0 ? (
                  <Text fontSize={16} color={palette.quiet}>
                    No lyrics found for this song.
                  </Text>
                ) : (
                  <View layout={{ gap: 28, paddingTop: 14 }}>
                    {lyrics.lines.map((line, idx) => {
                      const isActive = idx === activeLineIndex;
                      const isSynced = line.startMs !== undefined;
                      return (
                        <Pressable
                          key={idx}
                          onPress={() => {
                            if (line.startMs !== undefined) store.seek(line.startMs);
                          }}
                          layout={{ gap: 4 }}
                        >
                          <Text
                            fontSize={23}
                            lineHeight={31}
                            fontWeight="bold"
                            color={palette.ink}
                            style={{ opacity: !isSynced || isActive ? 1 : 0.36 }}
                          >
                            {line.text}
                          </Text>
                          {state.lyricsPrefs.showRomanization && line.romanization ? (
                            <Text
                              fontSize={15}
                              lineHeight={21}
                              color={palette.quiet}
                              style={{ opacity: !isSynced || isActive ? 0.9 : 0.34 }}
                            >
                              {line.romanization}
                            </Text>
                          ) : null}
                          {state.lyricsPrefs.showTranslation && line.translation ? (
                            <Text
                              fontSize={15}
                              lineHeight={21}
                              color={palette.quiet}
                              style={{ opacity: !isSynced || isActive ? 0.85 : 0.34 }}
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
    );
  }

  const maxWidth = Math.min(screen.width, 620);
  const compact = screen.height < 690 || maxWidth < 355;
  const side = Math.max(16, Math.min(28, Math.round(maxWidth * 0.05)));
  const artSide = Math.max(12, Math.min(20, Math.round(maxWidth * 0.038)));
  const controlsReserve = compact ? 378 : 424;
  const artSize = Math.round(
    Math.min(
      maxWidth - artSide * 2,
      Math.max(180, screen.height - topInset - bottomInset - controlsReserve),
    ),
  );
  const titleSize = compact || track.title.length > 12 ? 21 : 30;
  const transportWidth = maxWidth - (side - 12) * 2;
  const transportHeight = Math.max(68, Math.min(84, Math.round(transportWidth * 0.2)));
  const transportGap = Math.max(5, Math.min(9, Math.round(transportWidth * 0.018)));
  const skipWidth = Math.max(
    CONTROL_SIZE,
    Math.round((transportWidth - CONTROL_SIZE * 2 - transportGap * 2) / 4),
  );
  const seekWidth = Math.max(200, maxWidth - side * 2);

  const onDemand = state.onDemand[track.id];
  const codecBadge = onDemand
    ? onDemand.upgradeStatus === "ready"
      ? "FLAC"
      : `YouTube · ${track.codec.toUpperCase()}`
    : track.codec.toUpperCase();

  return (
    <View layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}>
      <Haze palette={palette} blurredCover={blurredCover} strong />

      <View
        layout={{
          flex: 1,
          width: "100%",
          maxWidth: 620,
          alignSelf: "center",
          paddingTop: topInset,
          paddingBottom: bottomInset,
          alignItems: "center",
        }}
      >
        <SheetHandle palette={palette} />

        {/* Top bar: Minimize | Album Icon + Album Name | Headphones (Playback settings) */}
        <View
          layout={{
            width: "100%",
            height: 50,
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: side - 12,
          }}
        >
          <GlyphButton
            icon="keyboard_arrow_down"
            color={palette.ink}
            size={CONTROL_SIZE}
            iconSize={26}
            onPress={() => onChangePage("mini")}
          />

          <Pressable
            onPress={() => onOpenAlbum(track.album || "Singles", track.artist, track)}
            layout={{
              flex: 1,
              height: 48,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 7,
              paddingHorizontal: 8,
            }}
          >
            <MaterialIcon name="album" size={18} color={palette.quiet} />
            <Text fontSize={14} fontWeight="semibold" color={palette.ink} numberOfLines={1}>
              {track.album || "Singles"}
            </Text>
          </Pressable>

          <View layout={{ width: CONTROL_SIZE, height: CONTROL_SIZE }}>
            <GlyphButton
              icon="headphones"
              color={palette.ink}
              size={CONTROL_SIZE}
              iconSize={22}
              onPress={() => onShowPanel({ kind: "playback" })}
            />
            {sleepMinutes !== 0 ? (
              <View
                isUserInteractionEnabled={false}
                layout={{ position: "absolute", top: 10, right: 10, width: 6, height: 6 }}
                style={{ background: palette.accent, cornerRadius: 3 }}
              />
            ) : null}
          </View>
        </View>

        {/* Hero Cover Art (22dp radius, drop shadow + subtle rim border) */}
        <View
          layout={{
            width: "100%",
            height: artSize + 18,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <RemoteImage
            url={coverUrl}
            authHeader={authHeader}
            album={track.album}
            artist={track.artist}
            title={track.title}
            size={artSize}
            cornerRadius={22}
            borderColor={palette.isDark ? "#FFFFFF1A" : "#00000024"}
            shadowColor={palette.isDark ? "#00000080" : "#00000038"}
          />
        </View>

        <View layout={{ flex: 0.28, minHeight: compact ? 6 : 14 }} />

        {/* Track title + artist + Heart + Lyrics + MoreHoriz */}
        <View
          layout={{
            width: "100%",
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: side,
            gap: 2,
          }}
        >
          <View layout={{ flex: 1, paddingRight: 4, gap: 2 }}>
            <Text
              fontSize={titleSize}
              lineHeight={titleSize + 6}
              fontWeight="bold"
              color={palette.ink}
              numberOfLines={2}
            >
              {track.title}
            </Text>
            <Text fontSize={16} lineHeight={22} color={palette.quiet} numberOfLines={1}>
              {track.artist}
            </Text>
          </View>

          <FavoriteHeartButton
            favorite={favorite}
            palette={palette}
            prominent={false}
            onPress={() => void store.toggleFavorite(track.id)}
          />
          <GlyphButton
            icon="lyrics"
            color={palette.quiet}
            size={44}
            iconSize={22}
            onPress={() => onChangePage("lyrics")}
          />
          <GlyphButton
            icon="more_horiz"
            color={palette.quiet}
            size={44}
            iconSize={22}
            onPress={() => onShowPanel({ kind: "track", track })}
          />
        </View>

        <View layout={{ flex: 0.32, minHeight: compact ? 8 : 16 }} />

        {/* Mirrored-reflection Waveform Scrubber + FLAC badge */}
        <View layout={{ width: "100%", paddingHorizontal: side }}>
          {state.audio.error ? (
            <Pressable
              onPress={() => store.togglePlayPause()}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                paddingBottom: 6,
              }}
            >
              <MaterialIcon name="refresh" size={15} color={palette.accent} />
              <Text fontSize={12} fontWeight="semibold" color={palette.accent} numberOfLines={1}>
                {state.audio.error} · Retry
              </Text>
            </Pressable>
          ) : null}

          <WaveformSeekBar
            songId={`${track.id}:${duration}`}
            positionMs={clock.positionMs}
            durationMs={duration}
            width={seekWidth}
            codecBadge={codecBadge}
            isUpgradeable={Boolean(onDemand && onDemand.upgradeStatus !== "ready")}
            palette={palette}
            onSeek={(ms) => store.seek(ms)}
          />
        </View>

        <View layout={{ flex: 0.35, minHeight: compact ? 10 : 18 }} />

        {/* Exact Transport cluster matching 12-cover-player.png */}
        <View
          layout={{
            width: "100%",
            height: transportHeight,
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: side - 12,
          }}
        >
          <ModeButton
            icon="shuffle"
            active={state.shuffle}
            palette={palette}
            onPress={() => store.toggleShuffle()}
          />

          <View
            layout={{
              flex: 1,
              height: transportHeight,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: transportGap,
            }}
          >
            {/* Circular Glass Previous */}
            <Glass
              palette={palette}
              radius={transportHeight / 2}
              layout={{ width: skipWidth, height: transportHeight }}
            >
              <Pressable
                onPress={() => store.previous()}
                layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
              >
                <MaterialIcon name="skip_previous" size={28} color={palette.ink} />
              </Pressable>
            </Glass>

            {/* Wide 22dp Primary Glass Play/Pause */}
            <Glass
              palette={palette}
              radius={22}
              primary
              layout={{ flex: 1, height: transportHeight }}
            >
              <Pressable
                onPress={() => store.togglePlayPause()}
                layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
              >
                <MaterialIcon
                  name={state.audio.isPlaying ? "pause" : "play_arrow"}
                  size={36}
                  color={palette.onPrimary}
                />
              </Pressable>
            </Glass>

            {/* Circular Glass Next */}
            <Glass
              palette={palette}
              radius={transportHeight / 2}
              layout={{ width: skipWidth, height: transportHeight }}
            >
              <Pressable
                disabled={!hasNext}
                onPress={() => store.next()}
                layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
              >
                <MaterialIcon
                  name="skip_next"
                  size={28}
                  color={palette.ink}
                  opacity={hasNext ? 1 : 0.4}
                />
              </Pressable>
            </Glass>
          </View>

          <ModeButton
            icon={state.repeatMode === "one" ? "repeat_one" : "repeat"}
            active={state.repeatMode !== "off"}
            palette={palette}
            onPress={() => store.cycleRepeatMode()}
          />
        </View>

        <View layout={{ flex: 0.45, minHeight: compact ? 6 : 16 }} />

        {/* Bottom Up next button */}
        <Pressable
          onPress={() => onChangePage("queue")}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            height: 48,
            paddingHorizontal: 24,
            gap: 6,
          }}
          style={{ cornerRadius: 24 }}
        >
          <MaterialIcon name="keyboard_arrow_up" size={20} color={palette.quiet} />
          <Text fontSize={14} fontWeight="semibold" color={palette.quiet}>
            Up next
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

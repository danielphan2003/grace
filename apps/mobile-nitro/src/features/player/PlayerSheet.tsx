// @effect-diagnostics globalTimers:off -- uses short UI timers for post-seek thumb hold and modal dismiss navigation sequencing.
import { useEffect, useMemo, useRef, useState } from "react";
import type { LyricLine, LyricWord, Track } from "@grace/contracts";
import {
  GestureRecognizerState,
  Image,
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  PanGestureRecognizer,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
} from "nitro-ui-renderer";
import type { PlayerTab, RootNavigationProp } from "../../navigation/routes.ts";
import {
  getGraceStore,
  useActiveBlurredCover,
  useGraceClock,
  useGraceState,
  useSleepTimer,
} from "../../state/graceStore.ts";
import { FavoriteHeartButton } from "../../ui/FavoriteHeartButton.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { M3Slider } from "../../ui/M3Slider.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import {
  M3E_MOTION,
  type NativeViewHandle,
  runSpring,
  useEntranceSpring,
} from "../../ui/Motion.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { CONTENT_GUTTER, useSafeAreaInsets, useTheme, useWindowSize } from "../../ui/theme.ts";
import { showNativeMenu, triggerHaptic } from "../../ui/uikit.ts";
import { buildTrackMenuActions } from "../library/libraryList.logic.ts";
import {
  clampMiniSwipeOffset,
  computeCoverSize,
  describeRepeatMode,
  formatClock,
  formatCodecBadge,
  resolveLyricScrollIndex,
  resolveMiniSwipeAction,
} from "./playerMotion.logic.ts";

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

function lyricWordGap(previous: LyricWord, next: LyricWord): string {
  if (next.spaceBefore !== undefined) return next.spaceBefore ? " " : "";
  return !(CJK_RE.test(previous.text) && CJK_RE.test(next.text)) ? " " : "";
}

function PlayerSeekBar(props: {
  readonly trackId: string;
  readonly durationMs: number;
  readonly codecBadge: string;
  readonly error: string | null;
  readonly compact: boolean;
}) {
  const store = getGraceStore();
  const theme = useTheme();
  const clock = useGraceClock("timeline");
  const [scrubMs, setScrubMs] = useState<number | null>(null);
  const [pendingSeekMs, setPendingSeekMs] = useState<number | null>(null);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- resets scrub/hold state on track change and clears timer on unmount
  useEffect(() => {
    setScrubMs(null);
    setPendingSeekMs(null);
    return () => {
      if (holdTimerRef.current !== null) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
    };
  }, [props.trackId]);

  const settledSeek = pendingSeekMs !== null && Math.abs(clock.positionMs - pendingSeekMs) <= 1_500;
  const effectivePosMs =
    scrubMs ?? (pendingSeekMs !== null && !settledSeek ? pendingSeekMs : clock.positionMs);
  const knownDuration = props.durationMs > 0;
  const safeDuration = Math.max(1, props.durationMs);

  return (
    <View layout={{ width: "100%", gap: 4 }}>
      {props.error ? (
        <M3Button
          variant="outlined"
          icon="refresh"
          label={`${props.error} · Retry`}
          onPress={() => store.togglePlayPause()}
        />
      ) : null}

      <M3Slider
        value={Math.min(effectivePosMs, safeDuration)}
        min={0}
        max={safeDuration}
        enabled={knownDuration}
        valueFormat={`waveform:${props.trackId}:${props.durationMs}`}
        contentDescription="Playback position"
        onValueChange={(val) => setScrubMs(val)}
        onChangeFinished={(val) => {
          setScrubMs(null);
          setPendingSeekMs(val);
          if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current);
          holdTimerRef.current = setTimeout(() => {
            setPendingSeekMs(null);
            holdTimerRef.current = null;
          }, 900);
          store.seek(val);
        }}
        layout={{ width: "100%", height: 48 }}
      />

      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text fontSize={12} fontWeight="medium" color={theme.muted}>
          {knownDuration ? formatClock(effectivePosMs) : "--:--"}
        </Text>
        {props.codecBadge ? (
          <View
            layout={{
              paddingHorizontal: 10,
              paddingVertical: 3,
            }}
            style={{
              background: theme.dark
                ? colorWithAlpha("#000000", 0.26)
                : colorWithAlpha(theme.foreground, 0.07),
              cornerRadius: 8,
            }}
          >
            <Text fontSize={11} fontWeight="semibold" color={theme.muted} numberOfLines={1}>
              {props.codecBadge}
            </Text>
          </View>
        ) : null}
        <Text fontSize={12} fontWeight="medium" color={theme.muted}>
          {knownDuration ? formatClock(props.durationMs) : "--:--"}
        </Text>
      </View>
    </View>
  );
}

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
  readonly bottomPadding: number;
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
    const seen = new Map<string, number>();
    for (let offset = 0; offset < props.upcoming.length; offset++) {
      const track = props.upcoming[offset]!;
      const realIdx = props.queueIndex + 1 + offset;
      const occ = (seen.get(track.id) ?? 0) + 1;
      seen.set(track.id, occ);
      out.push({
        key: `${track.id}#${occ}`,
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
          paddingTop: 14,
          paddingBottom: 10,
          gap: 8,
        }}
      >
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={20} fontWeight="bold" color={theme.foreground}>
            Up next
          </Text>
          <Text fontSize={13} color={theme.muted}>
            {`${item.data.count} ${item.data.count === 1 ? "song" : "songs"} · ${formatClock(item.data.totalMs)}`}
          </Text>
        </View>
        {item.data.count > 0 ? (
          <M3Button
            variant="text"
            icon="clear_all"
            label="Clear"
            contentDescription="Clear upcoming queue"
            onPress={() => {
              showNativeMenu(
                "Clear up next?",
                [{ id: "clear", title: "Remove upcoming songs", destructive: true }],
                (actionId) => {
                  if (actionId === "clear") {
                    triggerHaptic("impact");
                    for (let idx = props.queueLength - 1; idx > props.queueIndex; idx--) {
                      store.removeFromQueue(idx);
                    }
                  }
                },
              );
            }}
          />
        ) : null}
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
              minHeight: 52,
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
              cornerRadius={10}
            />
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontSize={15} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
                {track.title}
              </Text>
              <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                {track.artist}
              </Text>
            </View>
            <Text fontSize={12} color={theme.muted} numberOfLines={1}>
              {formatClock(track.durationMs)}
            </Text>
          </Pressable>
          <M3Button
            variant="icon"
            icon="more_horiz"
            contentDescription={`Queue options for ${track.title}`}
            onPress={() => {
              showNativeMenu(
                track.title,
                [
                  ...(canMoveUp
                    ? [{ id: "up", title: "Move up", icon: "keyboard_arrow_up" as const }]
                    : []),
                  ...(canMoveDown
                    ? [{ id: "down", title: "Move down", icon: "keyboard_arrow_down" as const }]
                    : []),
                  {
                    id: "remove",
                    title: "Remove from queue",
                    icon: "delete_outline",
                    destructive: true,
                  },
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

  return (
    <List
      dataSource={dataSource}
      renderers={renderers}
      contentPadding={{ bottom: props.bottomPadding }}
      layout={{ flex: 1 }}
    />
  );
}

type LyricRowTypes = {
  readonly controls: {
    readonly hasTranslation: boolean;
    readonly hasRomanization: boolean;
    readonly showTranslation: boolean;
    readonly showRomanization: boolean;
    readonly themeKey: string;
  };
  readonly line: {
    readonly line: LyricLine;
    readonly isActive: boolean;
    readonly activeWordIndex: number;
    readonly showRomanization: boolean;
    readonly showTranslation: boolean;
    readonly themeKey: string;
  };
};

function PlayerLyricsView(props: { readonly track: Track; readonly bottomPadding: number }) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const clock = useGraceClock("lyrics");

  const lyrics = state.lyrics;
  const activeLineIndex = lyrics ? clock.activeLyric.lineIndex : -1;
  const activeWordIndex = lyrics ? clock.activeLyric.wordIndex : -1;
  const hasTranslation = lyrics?.lines.some((l) => Boolean(l.translation)) ?? false;
  const hasRomanization = lyrics?.lines.some((l) => Boolean(l.romanization)) ?? false;
  const themeKey = `${theme.dark ? "d" : "l"}:${theme.primary}`;

  const scrollAnchorIndex = useMemo(
    () => (lyrics ? resolveLyricScrollIndex(lyrics.lines, activeLineIndex, clock.positionMs) : -1),
    [lyrics, activeLineIndex, clock.positionMs],
  );

  const items = useMemo((): ReadonlyArray<ListItem<LyricRowTypes>> => {
    if (!lyrics || lyrics.lines.length === 0) return [];
    const out: Array<ListItem<LyricRowTypes>> = [];
    if (hasTranslation || hasRomanization) {
      out.push({
        key: "controls",
        type: "controls",
        data: {
          hasTranslation,
          hasRomanization,
          showTranslation: state.lyricsPrefs.showTranslation,
          showRomanization: state.lyricsPrefs.showRomanization,
          themeKey,
        },
      });
    }
    for (let idx = 0; idx < lyrics.lines.length; idx++) {
      const line = lyrics.lines[idx]!;
      const isActive = idx === activeLineIndex;
      out.push({
        key: `line-${idx}`,
        type: "line",
        data: {
          line,
          isActive,
          activeWordIndex: isActive ? activeWordIndex : -1,
          showRomanization: state.lyricsPrefs.showRomanization,
          showTranslation: state.lyricsPrefs.showTranslation,
          themeKey,
        },
      });
    }
    return out;
  }, [
    lyrics,
    hasTranslation,
    hasRomanization,
    state.lyricsPrefs.showTranslation,
    state.lyricsPrefs.showRomanization,
    activeLineIndex,
    activeWordIndex,
    themeKey,
  ]);

  const [dataSource] = useState(() => {
    const ds = new ListDataSource<LyricRowTypes>({
      isContentEqualByType: {
        controls: (a, b) =>
          a.data.hasTranslation === b.data.hasTranslation &&
          a.data.hasRomanization === b.data.hasRomanization &&
          a.data.showTranslation === b.data.showTranslation &&
          a.data.showRomanization === b.data.showRomanization &&
          a.data.themeKey === b.data.themeKey,
        line: (a, b) =>
          a.data.line === b.data.line &&
          a.data.isActive === b.data.isActive &&
          a.data.activeWordIndex === b.data.activeWordIndex &&
          a.data.showRomanization === b.data.showRomanization &&
          a.data.showTranslation === b.data.showTranslation &&
          a.data.themeKey === b.data.themeKey,
      },
    });
    ds.replaceData(items, false);
    return ds;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- syncs virtualized lyric rows on active line/word or preference changes
  useEffect(() => {
    dataSource.replaceData(items, false);
  }, [dataSource, items]);

  if (state.lyricsStatus === "loading") {
    return (
      <View layout={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12 }}>
        <M3LoadingIndicator size={40} contentDescription="Loading lyrics" />
        <Text fontSize={14} color={theme.muted}>
          Loading lyrics...
        </Text>
      </View>
    );
  }

  if (state.lyricsStatus === "error") {
    return (
      <View
        layout={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: 24,
          gap: 12,
        }}
      >
        <Text fontSize={15} color={theme.muted} textAlign="center">
          Could not load lyrics for this song.
        </Text>
        <M3Button
          variant="tonal"
          icon="refresh"
          label="Retry"
          onPress={() => void store.loadLyricsForTrack(props.track)}
        />
      </View>
    );
  }

  if (!lyrics || lyrics.lines.length === 0) {
    return (
      <View layout={{ flex: 1, paddingHorizontal: 24, paddingVertical: 40 }}>
        <Text fontSize={16} color={theme.muted}>
          No lyrics found for this song.
        </Text>
      </View>
    );
  }

  const inactiveOpacity = theme.dark ? 0.56 : 0.64;

  const renderers: ListRenderers<LyricRowTypes> = {
    controls: ({ item }) => (
      <View
        layout={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          paddingHorizontal: 24,
          paddingTop: 12,
          paddingBottom: 12,
        }}
      >
        {item.data.hasTranslation ? (
          <M3Button
            variant={item.data.showTranslation ? "tonal" : "outlined"}
            label="Translation"
            icon={item.data.showTranslation ? "check" : undefined}
            onPress={() =>
              store.updateLyricsPrefs({
                showTranslation: !item.data.showTranslation,
              })
            }
          />
        ) : null}
        {item.data.hasRomanization ? (
          <M3Button
            variant={item.data.showRomanization ? "tonal" : "outlined"}
            label="Romanization"
            icon={item.data.showRomanization ? "check" : undefined}
            onPress={() =>
              store.updateLyricsPrefs({
                showRomanization: !item.data.showRomanization,
              })
            }
          />
        ) : null}
      </View>
    ),
    line: ({ item }) => {
      const {
        line,
        isActive,
        activeWordIndex: wordIdx,
        showRomanization,
        showTranslation,
      } = item.data;
      const isSynced = line.startMs !== undefined;
      const hasWordHighlight = isActive && line.words.length > 0 && wordIdx >= 0;

      return (
        <View layout={{ paddingHorizontal: 24, paddingVertical: 4 }}>
          <Pressable
            disabled={!isSynced}
            onPress={() => {
              if (line.startMs !== undefined) {
                triggerHaptic("selection");
                store.seek(line.startMs);
              }
            }}
            layout={{ gap: 4, paddingVertical: 10, minHeight: 48 }}
            style={{ cornerRadius: 12 }}
          >
            {hasWordHighlight ? (
              <View layout={{ flexDirection: "row", flexWrap: "wrap", rowGap: 2 }}>
                {line.words.map((word, j) => {
                  const prev = j > 0 ? line.words[j - 1] : undefined;
                  const prefix = prev ? lyricWordGap(prev, word) : "";
                  const isSung = j <= wordIdx;
                  return (
                    <Text
                      key={j}
                      fontSize={22}
                      lineHeight={30}
                      fontWeight="bold"
                      color={isSung ? theme.primary : theme.foreground}
                      style={{ opacity: isSung ? 1 : inactiveOpacity }}
                    >
                      {`${prefix}${word.text}`}
                    </Text>
                  );
                })}
              </View>
            ) : (
              <Text
                fontSize={22}
                lineHeight={30}
                fontWeight="bold"
                color={isActive ? theme.primary : theme.foreground}
                style={{ opacity: !isSynced || isActive ? 1 : inactiveOpacity }}
              >
                {line.text}
              </Text>
            )}
            {showRomanization && line.romanization ? (
              <Text
                fontSize={14}
                lineHeight={20}
                color={theme.muted}
                style={{ opacity: !isSynced || isActive ? 0.92 : inactiveOpacity }}
              >
                {line.romanization}
              </Text>
            ) : null}
            {showTranslation && line.translation ? (
              <Text
                fontSize={14}
                lineHeight={20}
                color={theme.muted}
                style={{ opacity: !isSynced || isActive ? 0.88 : inactiveOpacity }}
              >
                {line.translation}
              </Text>
            ) : null}
          </Pressable>
        </View>
      );
    },
  };

  const anchorItem =
    scrollAnchorIndex >= 0
      ? { type: "line" as const, key: `line-${scrollAnchorIndex}`, alignment: 0.42 }
      : undefined;

  return (
    <List
      dataSource={dataSource}
      renderers={renderers}
      anchorItem={anchorItem}
      contentPadding={{ top: 8, bottom: props.bottomPadding + 24 }}
      layout={{ flex: 1 }}
    />
  );
}

export function PlayerSheet(props: {
  readonly navigation: RootNavigationProp;
  readonly initialTab?: PlayerTab;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const sleepMinutes = useSleepTimer();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const windowSize = useWindowSize();
  const blurredCover = useActiveBlurredCover();
  const [tab, setTab] = useState<PlayerTab>(props.initialTab ?? "cover");

  const artworkRef = useRef<NativeViewHandle | null>(null);
  const tabBodyRef = useRef<NativeViewHandle | null>(null);

  const track = state.currentTrack;

  useEntranceSpring(artworkRef, {
    triggerKey: track?.id ?? "",
    fromY: 8,
    fromScale: 0.94,
    duration: M3E_MOTION.spatial.duration,
    dampingRatio: M3E_MOTION.spatial.dampingRatio,
  });

  useEntranceSpring(tabBodyRef, {
    triggerKey: tab,
    fromY: 14,
    fromScale: 0.985,
    duration: M3E_MOTION.fastSpatial.duration,
    dampingRatio: M3E_MOTION.fastSpatial.dampingRatio,
  });

  const artworkPanRecognizers = useMemo(() => {
    const pan = new PanGestureRecognizer();
    pan.onPan = (recognizer, view) => {
      const target = artworkRef.current ?? view;
      const t = recognizer.translation(view);
      if (recognizer.state === GestureRecognizerState.Changed) {
        if (Math.abs(t.x) >= Math.abs(t.y)) {
          target.setTranslation(clampMiniSwipeOffset(t.x), 0, 0);
        }
        return;
      }
      if (
        recognizer.state === GestureRecognizerState.Ended ||
        recognizer.state === GestureRecognizerState.Cancelled ||
        recognizer.state === GestureRecognizerState.Failed
      ) {
        const v = recognizer.velocity(view);
        const action =
          recognizer.state === GestureRecognizerState.Ended
            ? resolveMiniSwipeAction(t.x, 0, v.x, 0)
            : "none";
        runSpring(
          target,
          () => {
            target.setTranslation(0, 0, 0);
          },
          M3E_MOTION.fastSpatial,
        );
        if (action === "next") {
          triggerHaptic("selection");
          store.next();
        } else if (action === "previous") {
          triggerHaptic("selection");
          store.previous();
        }
      }
    };
    return [pan];
  }, [store]);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- loads lyrics document when switching to Lyrics view or changing tracks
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
  const coverUrl = store.getTrackCoverUrl(track, 1024);
  const durationMs = state.audio.durationMs > 0 ? state.audio.durationMs : track.durationMs;
  const isFavorite = state.favoriteIds.has(track.id);
  const isPinned = state.pinnedTrackIds.has(track.id);
  const hasNext = state.queueIndex + 1 < state.queue.length || state.repeatMode === "all";
  const codecBadge = formatCodecBadge(track);
  const upcoming = state.queue.slice(state.queueIndex + 1);
  const coverSize = computeCoverSize(windowSize.width, windowSize.height);
  const isCompact = windowSize.height < 720;
  const bottomPadding = Math.max(insets.bottom + 10, 16);

  const navigateAfterDismiss = (fn: () => void) => {
    props.navigation.goBack();
    setTimeout(fn, 80);
  };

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
        navigateAfterDismiss(() =>
          props.navigation.navigate("AlbumDetail", {
            album: track.album,
            artist: track.artist,
            seedTrackId: track.id,
          }),
        );
      } else if (actionId === "artist") {
        navigateAfterDismiss(() =>
          props.navigation.navigate("ArtistDetail", { artist: track.artist }),
        );
      }
    });
  };

  const titleFontSize = isCompact || track.title.length > 16 ? 21 : 28;
  const isUltraShort = windowSize.height < 520;
  const transportHeight = isCompact ? 62 : 74;
  const skipWidth = isCompact ? 56 : 68;
  const glassBorder = colorWithAlpha("#FFFFFF", theme.dark ? 0.16 : 0.68);
  const primaryGlassBorder = colorWithAlpha("#FFFFFF", theme.dark ? 0.24 : 0.78);

  const coverBody = (
    <>
      <View
        ref={artworkRef}
        gestureRecognizers={artworkPanRecognizers}
        layout={{ alignItems: "center", width: "100%" }}
      >
        <RemoteImage
          url={coverUrl}
          authHeader={authHeader}
          album={track.album}
          artist={track.artist}
          title={track.title}
          size={coverSize}
          cornerRadius={22}
          borderColor={colorWithAlpha(theme.foreground, theme.dark ? 0.12 : 0.14)}
        />
      </View>

      <View
        layout={{
          width: "100%",
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 6,
          gap: 0,
        }}
      >
        <Pressable
          disabled={!track.artist.trim()}
          onPress={() => {
            triggerHaptic("selection");
            navigateAfterDismiss(() =>
              props.navigation.navigate("ArtistDetail", { artist: track.artist }),
            );
          }}
          layout={{
            flex: 1,
            minHeight: 52,
            justifyContent: "center",
            gap: 2,
            paddingRight: 4,
          }}
          style={{ cornerRadius: 12 }}
        >
          <Text
            fontSize={titleFontSize}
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
        <FavoriteHeartButton
          favorite={isFavorite}
          label={isFavorite ? "Remove from favorites" : "Add to favorites"}
          onPress={() => {
            triggerHaptic("impact");
            void store.toggleFavorite(track.id);
          }}
        />
        <M3Button
          variant="icon"
          icon="lyrics"
          contentDescription="Lyrics"
          onPress={() => {
            triggerHaptic("selection");
            setTab("lyrics");
          }}
        />
        <M3Button
          variant="icon"
          icon="more_horiz"
          contentDescription="Track options"
          onPress={openTrackMenu}
        />
      </View>

      <View layout={{ width: "100%", paddingHorizontal: 6 }}>
        <PlayerSeekBar
          trackId={track.id}
          durationMs={durationMs}
          codecBadge={codecBadge}
          error={state.audio.error}
          compact={isCompact}
        />
      </View>

      {/* Sculpted OG Grace Glass Transport Bar */}
      <View
        layout={{
          width: "100%",
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 6,
          height: transportHeight,
          gap: isCompact ? 4 : 6,
        }}
      >
        <View layout={{ alignItems: "center" }}>
          <M3Button
            variant="icon"
            icon="shuffle"
            checked={state.shuffle}
            checkable
            contentDescription={state.shuffle ? "Shuffle on" : "Shuffle off"}
            onPress={() => {
              triggerHaptic("selection");
              store.toggleShuffle();
            }}
          />
          <View
            isUserInteractionEnabled={false}
            layout={{ width: 5, height: 5 }}
            style={{
              background: state.shuffle ? theme.primary : undefined,
              cornerRadius: 3,
              opacity: state.shuffle ? 1 : 0,
            }}
          />
        </View>

        <View
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            height: transportHeight,
            gap: isCompact ? 6 : 8,
          }}
        >
          <View
            layout={{
              width: skipWidth,
              height: transportHeight,
              overflow: "hidden",
              borderWidth: 1,
            }}
            style={{
              background: colorWithAlpha(theme.secondaryContainer, theme.dark ? 0.68 : 0.84),
              cornerRadius: Math.round(transportHeight / 2),
              borderColor: glassBorder,
            }}
          >
            <M3Button
              variant="icon"
              icon="skip_previous"
              iconSize={isCompact ? 26 : 28}
              contentDescription="Previous track"
              onPress={() => {
                triggerHaptic("selection");
                store.previous();
              }}
              layout={{ width: "100%", height: "100%" }}
            />
          </View>

          <View
            layout={{
              flex: 1,
              height: transportHeight,
              overflow: "hidden",
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
            }}
            style={{
              background: colorWithAlpha(theme.primaryContainer, theme.dark ? 0.84 : 0.94),
              cornerRadius: 22,
              borderColor: primaryGlassBorder,
            }}
          >
            {state.audio.isBuffering ? (
              <Pressable
                onPress={() => {
                  triggerHaptic("impact");
                  store.togglePlayPause();
                }}
                layout={{
                  width: "100%",
                  height: "100%",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <M3LoadingIndicator size={34} contentDescription="Buffering, tap to pause" />
              </Pressable>
            ) : (
              <M3Button
                variant="icon"
                icon={state.audio.isPlaying ? "pause" : "play_arrow"}
                iconSize={isCompact ? 32 : 36}
                contentDescription={state.audio.isPlaying ? "Pause" : "Play"}
                onPress={() => {
                  triggerHaptic("impact");
                  store.togglePlayPause();
                }}
                layout={{ width: "100%", height: "100%" }}
              />
            )}
          </View>

          <View
            layout={{
              width: skipWidth,
              height: transportHeight,
              overflow: "hidden",
              borderWidth: 1,
            }}
            style={{
              background: colorWithAlpha(theme.secondaryContainer, theme.dark ? 0.68 : 0.84),
              cornerRadius: Math.round(transportHeight / 2),
              borderColor: glassBorder,
            }}
          >
            <M3Button
              variant="icon"
              icon="skip_next"
              iconSize={isCompact ? 26 : 28}
              enabled={hasNext}
              contentDescription="Next track"
              onPress={() => {
                triggerHaptic("selection");
                store.next();
              }}
              layout={{ width: "100%", height: "100%" }}
            />
          </View>
        </View>

        <View layout={{ alignItems: "center" }}>
          <M3Button
            variant="icon"
            icon={state.repeatMode === "one" ? "repeat_one" : "repeat"}
            checked={state.repeatMode !== "off"}
            checkable
            contentDescription={describeRepeatMode(state.repeatMode)}
            onPress={() => {
              triggerHaptic("selection");
              store.cycleRepeatMode();
            }}
          />
          <View
            isUserInteractionEnabled={false}
            layout={{ width: 5, height: 5 }}
            style={{
              background: state.repeatMode !== "off" ? theme.primary : undefined,
              cornerRadius: 3,
              opacity: state.repeatMode !== "off" ? 1 : 0,
            }}
          />
        </View>
      </View>

      <Pressable
        onPress={() => {
          triggerHaptic("selection");
          setTab("queue");
        }}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          minHeight: 48,
          paddingHorizontal: 22,
          gap: 6,
          maxWidth: "100%",
        }}
        style={{
          cornerRadius: 24,
        }}
      >
        <MaterialIcon name="keyboard_arrow_up" size={20} color={theme.muted} />
        <Text fontSize={14} fontWeight="semibold" color={theme.muted} numberOfLines={1}>
          {upcoming.length > 0 ? `Up next · ${upcoming[0]!.title}` : "Up next"}
        </Text>
      </Pressable>
    </>
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {blurredCover ? (
        <Image
          image={blurredCover}
          resizeMode="cover"
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          style={{ opacity: theme.dark ? 0.26 : 0.16 }}
        />
      ) : null}

      <View
        layout={{
          flex: 1,
          paddingTop: Math.max(insets.top, 0) + 14,
          paddingBottom: bottomPadding,
        }}
      >
        {tab === "cover" ? (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: 8,
              minHeight: 48,
              gap: 4,
            }}
          >
            <M3Button
              variant="icon"
              icon="keyboard_arrow_down"
              contentDescription="Minimize player"
              onPress={() => {
                triggerHaptic("selection");
                props.navigation.goBack();
              }}
            />
            <Pressable
              disabled={!track.album.trim()}
              onPress={() => {
                triggerHaptic("selection");
                navigateAfterDismiss(() =>
                  props.navigation.navigate("AlbumDetail", {
                    album: track.album,
                    artist: track.artist,
                    seedTrackId: track.id,
                  }),
                );
              }}
              layout={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                minHeight: 48,
                paddingHorizontal: 8,
                gap: 7,
              }}
              style={{ cornerRadius: 16 }}
            >
              <MaterialIcon name="album" size={17} color={theme.muted} />
              <Text fontSize={14} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
                {track.album || "Now playing"}
              </Text>
            </Pressable>
            <View
              layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
            >
              <M3Button
                variant="icon"
                icon="headphones"
                contentDescription="Playback settings"
                onPress={() => {
                  triggerHaptic("selection");
                  props.navigation.navigate("PlaybackSettings");
                }}
              />
              {sleepMinutes !== 0 ? (
                <View
                  isUserInteractionEnabled={false}
                  layout={{ position: "absolute", top: 10, right: 10, width: 6, height: 6 }}
                  style={{ background: theme.primary, cornerRadius: 3 }}
                />
              ) : null}
            </View>
          </View>
        ) : (
          <View>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                paddingHorizontal: 8,
                paddingBottom: 6,
                minHeight: 56,
                gap: 4,
              }}
            >
              <M3Button
                variant="icon"
                icon="keyboard_arrow_down"
                contentDescription="Back to cover"
                onPress={() => {
                  triggerHaptic("selection");
                  setTab("cover");
                }}
              />
              <Pressable
                onPress={() => {
                  triggerHaptic("selection");
                  setTab("cover");
                }}
                layout={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 10,
                  minHeight: 48,
                  paddingRight: 4,
                }}
                style={{ cornerRadius: 14 }}
              >
                <RemoteImage
                  url={store.getTrackCoverUrl(track, 128)}
                  authHeader={authHeader}
                  album={track.album}
                  artist={track.artist}
                  title={track.title}
                  size={42}
                  cornerRadius={9}
                />
                <View layout={{ flex: 1, gap: 1 }}>
                  <Text fontSize={15} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
                    {track.title}
                  </Text>
                  <Text fontSize={13} color={theme.muted} numberOfLines={1}>
                    {track.artist}
                  </Text>
                </View>
              </Pressable>
              <M3Button
                variant="icon"
                icon={tab === "lyrics" ? "playlist_play" : "lyrics"}
                contentDescription={tab === "lyrics" ? "Open queue" : "Open lyrics"}
                onPress={() => {
                  triggerHaptic("selection");
                  setTab(tab === "lyrics" ? "queue" : "lyrics");
                }}
              />
              <M3Button
                variant="icon"
                icon={state.audio.isPlaying ? "pause" : "play_arrow"}
                iconSize={26}
                contentDescription={state.audio.isPlaying ? "Pause" : "Play"}
                onPress={() => {
                  triggerHaptic("impact");
                  store.togglePlayPause();
                }}
              />
            </View>
            <View
              layout={{ height: 1, marginHorizontal: CONTENT_GUTTER }}
              style={{ background: theme.separator }}
            />
          </View>
        )}

        <View ref={tabBodyRef} layout={{ flex: 1 }}>
          {tab === "cover" ? (
            isUltraShort ? (
              <ScrollView layout={{ flex: 1 }} showsVerticalScrollIndicator={false}>
                <ScrollViewContent
                  layout={{
                    paddingHorizontal: 14,
                    paddingTop: 6,
                    paddingBottom: 6,
                    gap: 10,
                    alignItems: "center",
                  }}
                >
                  {coverBody}
                </ScrollViewContent>
              </ScrollView>
            ) : (
              <View
                layout={{
                  flex: 1,
                  paddingHorizontal: 14,
                  paddingTop: isCompact ? 4 : 8,
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                {coverBody}
              </View>
            )
          ) : tab === "queue" ? (
            <PlayerQueueList
              upcoming={upcoming}
              queueIndex={state.queueIndex}
              queueLength={state.queue.length}
              authHeader={authHeader}
              bottomPadding={bottomPadding}
            />
          ) : (
            <PlayerLyricsView track={track} bottomPadding={bottomPadding} />
          )}
        </View>
      </View>
    </View>
  );
}

// @effect-diagnostics globalTimers:off -- uses a short UI timer for post-seek thumb hold.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isLikelyInstrumentalTrack, resolveLyricTranslation } from "@grace/client-runtime";
import type { LyricLine, Track } from "@grace/contracts";
import {
  List,
  ListDataSource,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "nitro-ui-renderer";
import { useAppPrefs } from "../../state/appPrefs.tsx";
import {
  getGraceStore,
  shallowEqualRecord,
  useGraceClock,
  useGraceSelector,
} from "../../state/graceStore.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { GraceListHost } from "../../ui/GraceListHost.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { M3LyricLine } from "../../ui/M3LyricLine.tsx";
import { M3Slider } from "../../ui/M3Slider.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { MaterialIcon, type MaterialIconName } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { SwipeActions, type SwipeActionSpec } from "../../ui/SwipeActions.tsx";
import { CONTENT_GUTTER, useTheme } from "../../ui/theme.ts";
import { areAnimatorsEnabled, type NativeMenuAction, triggerHaptic } from "../../ui/uikit.ts";
import { selectPlayerLyricsViewState, selectPlayerQueueListState } from "./playerPanels.logic.ts";
import { formatClock, resolveLyricScrollIndex } from "./playerMotion.logic.ts";

function useListDataSource<T>(
  items: ReadonlyArray<ListItem<T>>,
  createDataSource: () => ListDataSource<T>,
): ListDataSource<T> {
  const [dataSource] = useState(() => {
    const ds = createDataSource();
    ds.replaceData(items, false);
    return ds;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronously updates virtualized list items before paint
  useLayoutEffect(() => {
    dataSource.replaceData(items, false);
  }, [dataSource, items]);

  return dataSource;
}

function LyricSecondaryText(props: {
  readonly text: string;
  readonly lineFontSize: number;
  readonly align: "start" | "center" | "end";
  readonly color: string;
  readonly opacity: number;
}) {
  return (
    <Text
      fontSize={Math.max(12, Math.round(props.lineFontSize * 0.62))}
      lineHeight={Math.max(18, Math.round(props.lineFontSize * 0.88))}
      textAlign={props.align}
      color={props.color}
      style={{ opacity: props.opacity }}
    >
      {props.text}
    </Text>
  );
}

export function PlayerSeekBar(props: {
  readonly trackId: string;
  readonly durationMs: number;
  readonly isPlaying: boolean;
  readonly active: boolean;
  readonly codecBadge: string;
  readonly codecBadgeIcon?: MaterialIconName;
  readonly codecBadgeProminent?: boolean;
  readonly onCodecPress?: () => void;
  readonly error: string | null;
  readonly onScrubActiveChange?: (active: boolean) => void;
}) {
  const store = getGraceStore();
  const theme = useTheme();
  const { seekbarStyle } = useAppPrefs();
  const clock = useGraceClock(props.active ? "timeline" : "none");
  const [showRemaining, setShowRemaining] = useState(false);
  const [seekState, setSeekState] = useState<{
    readonly trackId: string;
    readonly scrubMs: number | null;
    readonly pendingSeekMs: number | null;
  }>({
    trackId: props.trackId,
    scrubMs: null,
    pendingSeekMs: null,
  });
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- clears the pending post-seek hold timer on unmount
  useEffect(() => {
    return () => {
      if (holdTimerRef.current !== null) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
    };
  }, []);

  const sameTrack = seekState.trackId === props.trackId;
  const scrubMs = sameTrack ? seekState.scrubMs : null;
  const pendingSeekMs = sameTrack ? seekState.pendingSeekMs : null;

  const settledSeek = pendingSeekMs !== null && Math.abs(clock.positionMs - pendingSeekMs) <= 1_500;
  const effectivePosMs =
    scrubMs ?? (pendingSeekMs !== null && !settledSeek ? pendingSeekMs : clock.positionMs);
  const knownDuration = props.durationMs > 0;
  const safeDuration = Math.max(1, props.durationMs);
  const remainingMs = Math.max(0, props.durationMs - effectivePosMs);

  return (
    <View layout={{ width: "100%", gap: 4 }}>
      {props.error ? (
        <View layout={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
          <View layout={{ flex: 1 }}>
            <M3Button
              variant="outlined"
              icon="refresh"
              label={`${props.error} · Retry`}
              onPress={() => store.togglePlayPause()}
            />
          </View>
          {props.onCodecPress ? (
            <M3Button
              variant="tonal"
              icon="tune"
              label="Source"
              contentDescription="Switch audio source"
              onPress={props.onCodecPress}
            />
          ) : null}
        </View>
      ) : null}

      <M3Slider
        value={Math.min(effectivePosMs, safeDuration)}
        min={0}
        max={safeDuration}
        enabled={knownDuration}
        valueFormat={
          seekbarStyle === "waveform"
            ? `waveform:${props.trackId}:${props.durationMs}`
            : `seekbar:${seekbarStyle}:${props.isPlaying ? "playing" : "paused"}`
        }
        contentDescription="Playback position"
        onChangeStart={() => {
          if (holdTimerRef.current !== null) {
            clearTimeout(holdTimerRef.current);
            holdTimerRef.current = null;
          }
          props.onScrubActiveChange?.(true);
        }}
        onValueChange={(val) =>
          setSeekState({ trackId: props.trackId, scrubMs: val, pendingSeekMs: null })
        }
        onChangeFinished={(val) => {
          props.onScrubActiveChange?.(false);
          setSeekState({ trackId: props.trackId, scrubMs: null, pendingSeekMs: val });
          if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current);
          holdTimerRef.current = setTimeout(() => {
            setSeekState((prev) =>
              prev.trackId === props.trackId ? { ...prev, pendingSeekMs: null } : prev,
            );
            holdTimerRef.current = null;
          }, 900);
          store.seek(val);
        }}
        layout={{ width: "100%", height: seekbarStyle === "waveform" ? 48 : 44 }}
      />

      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View layout={{ flex: 1, alignItems: "flex-start", justifyContent: "center" }}>
          <Text fontSize={12} fontWeight="medium" color={theme.muted}>
            {knownDuration ? formatClock(effectivePosMs) : "--:--"}
          </Text>
        </View>
        {props.codecBadge ? (
          props.onCodecPress ? (
            <Pressable
              onPress={props.onCodecPress}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                paddingHorizontal: 10,
                paddingVertical: 4,
                gap: 5,
              }}
              style={{
                background: props.codecBadgeProminent
                  ? theme.primary
                  : colorWithAlpha(theme.primaryContainer, theme.dark ? 0.55 : 0.7),
                cornerRadius: 10,
              }}
            >
              <MaterialIcon
                name={props.codecBadgeIcon ?? "tune"}
                size={13}
                color={props.codecBadgeProminent ? theme.onPrimary : theme.onPrimaryContainer}
              />
              <Text
                fontSize={11}
                fontWeight="semibold"
                color={props.codecBadgeProminent ? theme.onPrimary : theme.onPrimaryContainer}
                numberOfLines={1}
              >
                {props.codecBadge}
              </Text>
            </Pressable>
          ) : (
            <View
              layout={{
                paddingHorizontal: 10,
                paddingVertical: 3,
                borderWidth: 1,
              }}
              style={{
                background: theme.dark
                  ? colorWithAlpha(theme.foreground, 0.11)
                  : colorWithAlpha(theme.foreground, 0.07),
                borderColor: colorWithAlpha(theme.foreground, theme.dark ? 0.14 : 0.1),
                cornerRadius: 8,
              }}
            >
              <Text
                fontSize={11}
                fontWeight="semibold"
                color={colorWithAlpha(theme.foreground, 0.86)}
                numberOfLines={1}
              >
                {props.codecBadge}
              </Text>
            </View>
          )
        ) : null}
        <View layout={{ flex: 1, alignItems: "flex-end", justifyContent: "center" }}>
          <Pressable
            disabled={!knownDuration}
            onPress={() => {
              triggerHaptic("selection");
              setShowRemaining((prev) => !prev);
            }}
            layout={{
              minHeight: 32,
              paddingHorizontal: 6,
              justifyContent: "center",
              alignItems: "flex-end",
            }}
            style={{ cornerRadius: 8 }}
          >
            <Text fontSize={12} fontWeight="medium" color={theme.muted}>
              {knownDuration
                ? showRemaining
                  ? `-${formatClock(remainingMs)}`
                  : formatClock(props.durationMs)
                : "--:--"}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

type QueueRowTypes = {
  readonly header: {
    readonly count: number;
    readonly totalMs: number;
    readonly queueIndex: number;
    readonly queueLength: number;
    readonly themeKey: string;
  };
  readonly empty: { readonly themeKey: string };
  readonly item: {
    readonly track: Track;
    readonly realIdx: number;
    readonly queueIndex: number;
    readonly canMoveUp: boolean;
    readonly canMoveDown: boolean;
    readonly isFavorite: boolean;
    readonly themeKey: string;
  };
};

export function PlayerQueueList(props: {
  readonly upcoming: ReadonlyArray<Track>;
  readonly queueIndex: number;
  readonly queueLength: number;
  readonly bottomPadding: number;
}) {
  const store = getGraceStore();
  const { favoriteIds, environments } = useGraceSelector(
    selectPlayerQueueListState,
    shallowEqualRecord,
  );
  const theme = useTheme();
  const envStateKey = environments.map((e) => `${e.id}:${e.status}`).join(",");
  const themeKey = `${theme.dark ? "d" : "l"}:${theme.primary}:${envStateKey}`;

  const upcomingMs = useMemo(
    () => props.upcoming.reduce((sum, t) => sum + Math.max(0, t.durationMs), 0),
    [props.upcoming],
  );

  const items = useMemo((): ReadonlyArray<ListItem<QueueRowTypes>> => {
    const out: Array<ListItem<QueueRowTypes>> = [
      {
        key: "header",
        type: "header",
        data: {
          count: props.upcoming.length,
          totalMs: upcomingMs,
          queueIndex: props.queueIndex,
          queueLength: props.queueLength,
          themeKey,
        },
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
          queueIndex: props.queueIndex,
          canMoveUp: offset > 0,
          canMoveDown: realIdx + 1 < props.queueLength,
          isFavorite: favoriteIds.has(track.id),
          themeKey,
        },
      });
    }
    return out;
  }, [props.upcoming, props.queueIndex, props.queueLength, upcomingMs, favoriteIds, themeKey]);

  const dataSource = useListDataSource(
    items,
    () =>
      new ListDataSource<QueueRowTypes>({
        isContentEqualByType: {
          header: (a, b) =>
            a.data.count === b.data.count &&
            a.data.totalMs === b.data.totalMs &&
            a.data.queueIndex === b.data.queueIndex &&
            a.data.queueLength === b.data.queueLength &&
            a.data.themeKey === b.data.themeKey,
          empty: (a, b) => a.data.themeKey === b.data.themeKey,
          item: (a, b) =>
            a.data.track === b.data.track &&
            a.data.realIdx === b.data.realIdx &&
            a.data.queueIndex === b.data.queueIndex &&
            a.data.canMoveUp === b.data.canMoveUp &&
            a.data.canMoveDown === b.data.canMoveDown &&
            a.data.isFavorite === b.data.isFavorite &&
            a.data.themeKey === b.data.themeKey,
        },
      }),
  );

  const handleQueueReorder = useCallback(
    (fromUpcomingIndex: number, toUpcomingIndex: number) => {
      if (
        fromUpcomingIndex === toUpcomingIndex ||
        fromUpcomingIndex < 0 ||
        toUpcomingIndex < 0 ||
        fromUpcomingIndex >= props.upcoming.length ||
        toUpcomingIndex >= props.upcoming.length
      ) {
        return;
      }
      triggerHaptic("selection");
      store.moveQueueItem(
        props.queueIndex + 1 + fromUpcomingIndex,
        props.queueIndex + 1 + toUpcomingIndex,
      );
    },
    [store, props.queueIndex, props.upcoming.length],
  );

  const renderers = useMemo<ListRenderers<QueueRowTypes>>(
    () => ({
      header: ({ item }) => (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: CONTENT_GUTTER,
            paddingTop: 14,
            paddingBottom: 10,
            gap: 12,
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
            <ContextMenu
              opensOnTap
              menuGravity="end"
              title="Clear up next?"
              layout={{ flexShrink: 0 }}
              items={[
                {
                  id: "clear",
                  title: "Remove upcoming songs",
                  icon: "delete_outline",
                  destructive: true,
                },
              ]}
              onSelect={(actionId) => {
                if (actionId === "clear") {
                  triggerHaptic("impact");
                  store.clearUpcomingQueue();
                }
              }}
            >
              <View
                layout={{
                  minHeight: 40,
                  justifyContent: "center",
                }}
              >
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    height: 32,
                    paddingHorizontal: 11,
                    gap: 5,
                    borderWidth: 1,
                  }}
                  style={{
                    background: colorWithAlpha(theme.foreground, theme.dark ? 0.08 : 0.055),
                    borderColor: colorWithAlpha(theme.foreground, theme.dark ? 0.14 : 0.1),
                    cornerRadius: 16,
                  }}
                >
                  <MaterialIcon
                    name="clear_all"
                    size={16}
                    color={colorWithAlpha(theme.foreground, 0.84)}
                  />
                  <Text
                    fontSize={13}
                    fontWeight="semibold"
                    color={colorWithAlpha(theme.foreground, 0.88)}
                    numberOfLines={1}
                  >
                    Clear
                  </Text>
                </View>
              </View>
            </ContextMenu>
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
        const { track, realIdx, queueIndex, canMoveUp, canMoveDown, isFavorite } = item.data;

        const menuActions: ReadonlyArray<NativeMenuAction> = [
          ...(canMoveUp
            ? [{ id: "up", title: "Move up", icon: "keyboard_arrow_up" as const }]
            : []),
          ...(canMoveDown
            ? [{ id: "down", title: "Move down", icon: "keyboard_arrow_down" as const }]
            : []),
          ...(canMoveUp
            ? [{ id: "play_next", title: "Play next", icon: "playlist_play" as const }]
            : []),
          {
            id: "favorite",
            title: isFavorite ? "Remove from favorites" : "Add to favorites",
            icon: isFavorite ? "favorite" : "favorite_border",
          },
          {
            id: "remove",
            title: "Remove from queue",
            icon: "delete_outline",
            destructive: true,
          },
        ];

        const handleMenuSelect = (actionId: string) => {
          if (actionId === "up") {
            triggerHaptic("selection");
            store.moveQueueItem(realIdx, realIdx - 1);
          } else if (actionId === "down") {
            triggerHaptic("selection");
            store.moveQueueItem(realIdx, realIdx + 1);
          } else if (actionId === "play_next") {
            triggerHaptic("selection");
            store.moveQueueItem(realIdx, queueIndex + 1);
          } else if (actionId === "favorite") {
            triggerHaptic("selection");
            void store.toggleFavorite(track.id);
          } else if (actionId === "remove") {
            triggerHaptic("impact");
            store.removeFromQueue(realIdx);
          }
        };

        const swipeActions: ReadonlyArray<SwipeActionSpec> = [
          {
            id: "remove",
            title: "Remove from queue",
            accessibilityLabel: `Remove ${track.title} from queue`,
            icon: "delete_outline",
            tone: "danger",
            fullSwipe: "dismiss",
          },
          canMoveUp
            ? {
                id: "play_next",
                title: "Play next",
                accessibilityLabel: `Move ${track.title} to play next`,
                icon: "playlist_play",
                tone: "primary",
                fullSwipe: "close",
              }
            : {
                id: "favorite",
                title: isFavorite ? "Remove from favorites" : "Add to favorites",
                accessibilityLabel: isFavorite
                  ? `Remove ${track.title} from favorites`
                  : `Add ${track.title} to favorites`,
                icon: isFavorite ? "favorite_border" : "favorite",
                tone: "tertiary",
                fullSwipe: "close",
              },
        ];

        return (
          <SwipeActions
            resetKey={`${track.id}:${realIdx}:${queueIndex}`}
            compact
            actions={swipeActions}
            onAction={handleMenuSelect}
          >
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
                  url={store.getCoverUrlForTrack(track, 128)}
                  authHeader={store.getAuthHeaderForTrack(track)}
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
              <ContextMenu
                opensOnTap
                menuGravity="end"
                title={track.title}
                items={menuActions}
                onSelect={handleMenuSelect}
              >
                <M3Button
                  variant="icon"
                  icon="more_horiz"
                  contentDescription={`Queue options for ${track.title}`}
                />
              </ContextMenu>
            </View>
          </SwipeActions>
        );
      },
    }),
    [store, theme],
  );

  return (
    <GraceListHost
      showScrollBar={false}
      disableOverscroll
      reorderable
      reorderMinIndex={1}
      onReorder={handleQueueReorder}
      layout={{ flex: 1 }}
    >
      <List
        dataSource={dataSource}
        renderers={renderers}
        contentPadding={{ bottom: props.bottomPadding }}
        layout={{ flex: 1 }}
      />
    </GraceListHost>
  );
}

type LyricRowTypes = {
  readonly line: {
    readonly line: LyricLine;
    readonly isPlain: boolean;
    readonly isActive: boolean;
    readonly playing: boolean;
    readonly positionMs: number;
    readonly showRomanization: boolean;
    readonly showTranslation: boolean;
    readonly syllableSync: boolean;
    readonly reducedMotion: boolean;
    readonly centerText: boolean;
    readonly fontSizePx: number;
    readonly offsetMs: number;
    readonly themeKey: string;
  };
  readonly footer: {
    readonly label: string;
    readonly centerText: boolean;
    readonly themeKey: string;
  };
};

export function PlayerLyricsView(props: {
  readonly track: Track;
  readonly bottomPadding: number;
  readonly compact?: boolean;
  readonly viewportRevision?: number;
  readonly onSearchLyrics?: () => void;
}) {
  const store = getGraceStore();
  const state = useGraceSelector(selectPlayerLyricsViewState, shallowEqualRecord);
  const theme = useTheme();
  const clock = useGraceClock("lyrics-line");

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- registers Lyrics panel mount lifecycle with GraceClientStore so remote lyrics fetches defer until visible
  useEffect(() => {
    store.setLyricsVisible(true);
    return () => {
      store.setLyricsVisible(false);
    };
  }, [store]);

  const [prevTrackId, setPrevTrackId] = useState(props.track.id);
  const [prevCompact, setPrevCompact] = useState(props.compact === true);
  const [manualBrowse, setManualBrowse] = useState(false);
  const [resumeNonce, setResumeNonce] = useState(0);
  if (prevTrackId !== props.track.id) {
    setPrevTrackId(props.track.id);
    if (manualBrowse) setManualBrowse(false);
  }
  if (prevCompact !== (props.compact === true)) {
    setPrevCompact(props.compact === true);
    if (manualBrowse) setManualBrowse(false);
    setResumeNonce((n) => n + 1);
  }

  const lyrics = state.lyrics;
  const isPlain = lyrics?.format === "plain";
  const offsetMs = state.lyricsOffsetMs;
  const prefs = state.lyricsPrefs;
  const reducedMotion = !areAnimatorsEnabled();
  const fontSizePx = Math.max(16, Math.min(34, Math.round(prefs.fontSizePx || 24)));
  const activeLineIndex = lyrics && !isPlain ? clock.activeLyric.lineIndex : -1;

  const themeKey = `${theme.dark ? "d" : "l"}:${theme.primary}`;

  const effectivePositionMs = Math.max(0, clock.positionMs + offsetMs);
  const rawScrollAnchorIndex = useMemo(
    () =>
      lyrics && !isPlain
        ? resolveLyricScrollIndex(lyrics.lines, activeLineIndex, effectivePositionMs)
        : -1,
    [lyrics, isPlain, activeLineIndex, effectivePositionMs],
  );

  // If the anchored line is a hidden background vocal, fall back to the nearest visible line.
  const scrollAnchorKey = useMemo(() => {
    if (!lyrics || isPlain || rawScrollAnchorIndex < 0) return null;
    for (let idx = rawScrollAnchorIndex; idx >= 0; idx--) {
      const line = lyrics.lines[idx];
      if (!line) continue;
      if (line.voice === "background" && !prefs.showBackgroundVoices) continue;
      return `line-${idx}`;
    }
    return null;
  }, [lyrics, isPlain, rawScrollAnchorIndex, prefs.showBackgroundVoices]);

  const items = useMemo((): ReadonlyArray<ListItem<LyricRowTypes>> => {
    if (!lyrics || lyrics.lines.length === 0) return [];
    const out: Array<ListItem<LyricRowTypes>> = [];
    for (let idx = 0; idx < lyrics.lines.length; idx++) {
      const line = lyrics.lines[idx]!;
      if (line.voice === "background" && !prefs.showBackgroundVoices) continue;
      const isActive = !isPlain && idx === activeLineIndex;
      out.push({
        key: `line-${idx}`,
        type: "line",
        data: {
          line,
          isPlain,
          isActive,
          playing: isActive && state.isPlaying,
          positionMs: isActive ? effectivePositionMs : 0,
          showRomanization: prefs.showRomanization,
          showTranslation: prefs.showTranslation,
          syllableSync: prefs.syllableSync,
          reducedMotion,
          centerText: prefs.centerText,
          fontSizePx,
          offsetMs,
          themeKey,
        },
      });
    }
    if (lyrics.timingSource === "aligned") {
      out.push({
        key: "footer-timing-source",
        type: "footer",
        data: {
          label: "Word timing aligned by Grace",
          centerText: prefs.centerText,
          themeKey,
        },
      });
    }
    return out;
  }, [
    lyrics,
    isPlain,
    prefs.showTranslation,
    prefs.showRomanization,
    prefs.syllableSync,
    reducedMotion,
    prefs.showBackgroundVoices,
    prefs.centerText,
    fontSizePx,
    offsetMs,
    activeLineIndex,
    state.isPlaying,
    effectivePositionMs,
    themeKey,
  ]);

  const dataSource = useListDataSource(
    items,
    () =>
      new ListDataSource<LyricRowTypes>({
        isContentEqualByType: {
          line: (a, b) =>
            a.data.line === b.data.line &&
            a.data.isPlain === b.data.isPlain &&
            a.data.isActive === b.data.isActive &&
            a.data.playing === b.data.playing &&
            a.data.positionMs === b.data.positionMs &&
            a.data.showRomanization === b.data.showRomanization &&
            a.data.showTranslation === b.data.showTranslation &&
            a.data.syllableSync === b.data.syllableSync &&
            a.data.reducedMotion === b.data.reducedMotion &&
            a.data.centerText === b.data.centerText &&
            a.data.fontSizePx === b.data.fontSizePx &&
            a.data.offsetMs === b.data.offsetMs &&
            a.data.themeKey === b.data.themeKey,
          footer: (a, b) =>
            a.data.label === b.data.label &&
            a.data.centerText === b.data.centerText &&
            a.data.themeKey === b.data.themeKey,
        },
      }),
  );

  const handleUserDragStart = useCallback(() => {
    if (!isPlain) {
      setManualBrowse(true);
    }
  }, [isPlain]);

  const inactiveOpacity = theme.dark ? 0.56 : 0.64;

  const renderers = useMemo<ListRenderers<LyricRowTypes>>(
    () => ({
      line: ({ item }) => {
        const {
          line,
          isPlain: plainMode,
          isActive,
          playing,
          positionMs,
          showRomanization,
          showTranslation,
          syllableSync,
          reducedMotion,
          centerText,
          fontSizePx: baseSize,
          offsetMs: lineOffsetMs,
        } = item.data;
        const isSynced = !plainMode;
        const isDuet = line.voice === "duet";
        const isBackground = line.voice === "background";
        const lineFontSize = isBackground ? Math.max(14, Math.round(baseSize * 0.8)) : baseSize;
        const align = isDuet ? "end" : centerText ? "center" : "start";
        const flexAlign = isDuet ? "flex-end" : centerText ? "center" : "flex-start";

        return (
          <View
            layout={{
              paddingHorizontal: 24,
              paddingLeft: isBackground && !centerText ? 34 : 24,
              paddingVertical: isBackground ? 2 : 4,
            }}
          >
            <Pressable
              disabled={!isSynced}
              onPress={() => {
                triggerHaptic("selection");
                store.seek(Math.max(0, line.startMs - lineOffsetMs));
              }}
              layout={{
                gap: 4,
                paddingVertical: isBackground ? 4 : 8,
                minHeight: 48,
                alignItems: flexAlign,
              }}
              style={{ cornerRadius: 12 }}
            >
              <M3LyricLine
                words={line.words}
                text={line.text}
                active={isActive}
                playing={playing}
                positionMs={positionMs}
                syllableSync={syllableSync}
                reducedMotion={reducedMotion}
                fontSizeSp={lineFontSize}
                alignment={align}
                backgroundVoice={isBackground}
                activeColor={theme.foreground}
                inactiveColor={colorWithAlpha(theme.foreground, inactiveOpacity)}
                accentColor={theme.primary}
                onWordTap={
                  isSynced
                    ? (ms) => {
                        triggerHaptic("selection");
                        store.seek(
                          Math.max(0, (line.words.length > 0 ? ms : line.startMs) - lineOffsetMs),
                        );
                      }
                    : undefined
                }
              />
              {showRomanization && line.romanization ? (
                <LyricSecondaryText
                  text={line.romanization}
                  lineFontSize={lineFontSize}
                  align={align}
                  color={theme.muted}
                  opacity={!isSynced || isActive ? 0.92 : inactiveOpacity}
                />
              ) : null}
              {(() => {
                const translation = showTranslation ? resolveLyricTranslation(line) : undefined;
                return translation ? (
                  <LyricSecondaryText
                    text={translation}
                    lineFontSize={lineFontSize}
                    align={align}
                    color={theme.muted}
                    opacity={!isSynced || isActive ? 0.88 : inactiveOpacity}
                  />
                ) : null;
              })()}
            </Pressable>
          </View>
        );
      },
      footer: ({ item }) => (
        <View
          layout={{
            paddingHorizontal: 24,
            paddingTop: 16,
            paddingBottom: 8,
            alignItems: item.data.centerText ? "center" : "flex-start",
          }}
        >
          <Text
            fontSize={12}
            lineHeight={16}
            textAlign={item.data.centerText ? "center" : "start"}
            color={colorWithAlpha(theme.muted, 0.72)}
          >
            {item.data.label}
          </Text>
        </View>
      ),
    }),
    [store, theme, inactiveOpacity],
  );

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
    const instrumental = isLikelyInstrumentalTrack(props.track);
    return (
      <View
        layout={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          paddingHorizontal: 24,
          paddingBottom: props.bottomPadding,
          gap: 14,
        }}
      >
        <Text fontSize={16} color={theme.muted} textAlign="center">
          {instrumental ? "Instrumental track" : "No lyrics found"}
        </Text>
        {!instrumental && props.onSearchLyrics ? (
          <M3Button
            variant="tonal"
            icon="search"
            label="Search lyrics"
            onPress={() => {
              triggerHaptic("selection");
              props.onSearchLyrics?.();
            }}
          />
        ) : null}
      </View>
    );
  }

  const anchorItem =
    !manualBrowse && scrollAnchorKey !== null
      ? {
          type: "line" as const,
          key: scrollAnchorKey,
          alignment:
            0.42 +
            (resumeNonce % 2) * 0.0001 +
            (props.compact ? 0.0002 : 0) +
            (props.viewportRevision ?? 0) * 0.000001,
        }
      : undefined;

  return (
    <View layout={{ flex: 1 }}>
      <GraceListHost
        showScrollBar={false}
        disableOverscroll
        onUserDragStart={handleUserDragStart}
        layout={{ flex: 1 }}
      >
        <List
          dataSource={dataSource}
          renderers={renderers}
          anchorItem={anchorItem}
          contentPadding={{
            top: props.compact ? 4 : 8,
            bottom: props.bottomPadding + (props.compact ? 8 : 56),
          }}
          layout={{ flex: 1 }}
        />
      </GraceListHost>
      {manualBrowse && scrollAnchorKey !== null ? (
        <View
          layout={{
            position: "absolute",
            right: CONTENT_GUTTER,
            bottom: props.bottomPadding + (props.compact ? 8 : 12),
          }}
        >
          <M3Button
            variant="tonal"
            icon="sync"
            label="Resume sync"
            contentDescription="Resume automatic lyrics scroll"
            onPress={() => {
              triggerHaptic("selection");
              setManualBrowse(false);
              setResumeNonce((n) => n + 1);
            }}
          />
        </View>
      ) : null}
    </View>
  );
}

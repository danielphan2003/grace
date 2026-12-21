// @effect-diagnostics globalTimers:off globalDate:off -- uses short UI timers for post-seek thumb hold and auto-scroll grace detection.
import { useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { getGraceStore, useGraceClock, useGraceState } from "../../state/graceStore.ts";
import { ContextMenu } from "../../ui/ContextMenu.tsx";
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { M3LyricLine } from "../../ui/M3LyricLine.tsx";
import { M3Slider } from "../../ui/M3Slider.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { SwipeActions, type SwipeActionSpec } from "../../ui/SwipeActions.tsx";
import { CONTENT_GUTTER, useTheme } from "../../ui/theme.ts";
import { type NativeMenuAction, triggerHaptic } from "../../ui/uikit.ts";
import { formatClock, resolveLyricScrollIndex } from "./playerMotion.logic.ts";

export function PlayerSeekBar(props: {
  readonly trackId: string;
  readonly durationMs: number;
  readonly isPlaying: boolean;
  readonly codecBadge: string;
  readonly onCodecPress?: () => void;
  readonly error: string | null;
  readonly onScrubActiveChange?: (active: boolean) => void;
}) {
  const store = getGraceStore();
  const theme = useTheme();
  const { seekbarStyle } = useAppPrefs();
  const clock = useGraceClock("timeline");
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
        valueFormat={`seekbar:${seekbarStyle}:${props.isPlaying ? "playing" : "paused"}`}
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
        layout={{ width: "100%", height: 44 }}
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
                background: colorWithAlpha(theme.primaryContainer, theme.dark ? 0.55 : 0.7),
                cornerRadius: 10,
              }}
            >
              <MaterialIcon name="tune" size={13} color={theme.onPrimaryContainer} />
              <Text
                fontSize={11}
                fontWeight="semibold"
                color={theme.onPrimaryContainer}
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
  readonly authHeader: string | null;
  readonly bottomPadding: number;
}) {
  const store = getGraceStore();
  const { favoriteIds } = useGraceState();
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

  const [dataSource] = useState(() => {
    const ds = new ListDataSource<QueueRowTypes>({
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
    });
    ds.replaceData(items, false);
    return ds;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronously updates virtualized queue list items before paint
  useLayoutEffect(() => {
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
          <ContextMenu
            opensOnTap
            menuGravity="end"
            title="Clear up next?"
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
                for (let idx = item.data.queueLength - 1; idx > item.data.queueIndex; idx--) {
                  store.removeFromQueue(idx);
                }
              }
            }}
          >
            <M3Button
              variant="text"
              icon="clear_all"
              label="Clear"
              contentDescription="Clear upcoming queue"
            />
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
        ...(canMoveUp ? [{ id: "up", title: "Move up", icon: "keyboard_arrow_up" as const }] : []),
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
          <ContextMenu title={track.title} items={menuActions} onSelect={handleMenuSelect}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                paddingLeft: CONTENT_GUTTER,
                paddingRight: 8,
                paddingVertical: 6,
                gap: 8,
              }}
              style={{ background: theme.screen }}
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
          </ContextMenu>
        </SwipeActions>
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
    readonly hasSyllables: boolean;
    readonly hasBackgroundVoices: boolean;
    readonly showTranslation: boolean;
    readonly showRomanization: boolean;
    readonly syllableSync: boolean;
    readonly showBackgroundVoices: boolean;
    readonly offsetMs: number;
    readonly themeKey: string;
  };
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
};

export function PlayerLyricsView(props: {
  readonly track: Track;
  readonly bottomPadding: number;
  readonly compact?: boolean;
}) {
  const store = getGraceStore();
  const state = useGraceState();
  const theme = useTheme();
  const clock = useGraceClock("lyrics");

  const [prevTrackId, setPrevTrackId] = useState(props.track.id);
  const [manualBrowse, setManualBrowse] = useState(false);
  const [resumeNonce, setResumeNonce] = useState(0);
  if (prevTrackId !== props.track.id) {
    setPrevTrackId(props.track.id);
    if (manualBrowse) setManualBrowse(false);
  }

  const autoScrollUntilRef = useRef(0);
  const lastScrollYRef = useRef(0);
  const lastAnchorKeyRef = useRef<string | null>(null);

  const lyrics = state.lyrics;
  const isPlain = lyrics?.format === "plain";
  const offsetMs = state.lyricsOffsetMs;
  const prefs = state.lyricsPrefs;
  const fontSizePx = Math.max(16, Math.min(34, Math.round(prefs.fontSizePx || 24)));
  const activeLineIndex = lyrics && !isPlain ? clock.activeLyric.lineIndex : -1;

  const hasTranslation = lyrics?.lines.some((l) => Boolean(l.translation)) ?? false;
  const hasRomanization = lyrics?.lines.some((l) => Boolean(l.romanization)) ?? false;
  const hasSyllables =
    lyrics?.lines.some((l) => l.words.some((w) => (w.parts?.length ?? 0) > 0)) ?? false;
  const hasBackgroundVoices = lyrics?.lines.some((l) => l.voice === "background") ?? false;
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
    if (
      !props.compact &&
      (hasTranslation || hasRomanization || hasSyllables || hasBackgroundVoices || offsetMs !== 0)
    ) {
      out.push({
        key: "controls",
        type: "controls",
        data: {
          hasTranslation,
          hasRomanization,
          hasSyllables,
          hasBackgroundVoices,
          showTranslation: prefs.showTranslation,
          showRomanization: prefs.showRomanization,
          syllableSync: prefs.syllableSync,
          showBackgroundVoices: prefs.showBackgroundVoices,
          offsetMs,
          themeKey,
        },
      });
    }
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
          playing: isActive && state.audio.isPlaying,
          positionMs: isActive ? effectivePositionMs : 0,
          showRomanization: prefs.showRomanization,
          showTranslation: prefs.showTranslation,
          syllableSync: prefs.syllableSync,
          reducedMotion: prefs.reducedMotion,
          centerText: prefs.centerText,
          fontSizePx,
          offsetMs,
          themeKey,
        },
      });
    }
    return out;
  }, [
    lyrics,
    props.compact,
    isPlain,
    hasTranslation,
    hasRomanization,
    hasSyllables,
    hasBackgroundVoices,
    prefs.showTranslation,
    prefs.showRomanization,
    prefs.syllableSync,
    prefs.reducedMotion,
    prefs.showBackgroundVoices,
    prefs.centerText,
    fontSizePx,
    offsetMs,
    activeLineIndex,
    state.audio.isPlaying,
    effectivePositionMs,
    themeKey,
  ]);

  const [dataSource] = useState(() => {
    const ds = new ListDataSource<LyricRowTypes>({
      isContentEqualByType: {
        controls: (a, b) =>
          a.data.hasTranslation === b.data.hasTranslation &&
          a.data.hasRomanization === b.data.hasRomanization &&
          a.data.hasSyllables === b.data.hasSyllables &&
          a.data.hasBackgroundVoices === b.data.hasBackgroundVoices &&
          a.data.showTranslation === b.data.showTranslation &&
          a.data.showRomanization === b.data.showRomanization &&
          a.data.syllableSync === b.data.syllableSync &&
          a.data.showBackgroundVoices === b.data.showBackgroundVoices &&
          a.data.offsetMs === b.data.offsetMs &&
          a.data.themeKey === b.data.themeKey,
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
      },
    });
    ds.replaceData(items, false);
    return ds;
  });

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- synchronously syncs virtualized lyric rows and auto-scroll grace timestamp before paint
  useLayoutEffect(() => {
    dataSource.replaceData(items, false);
    if (!manualBrowse && scrollAnchorKey !== lastAnchorKeyRef.current) {
      lastAnchorKeyRef.current = scrollAnchorKey;
      autoScrollUntilRef.current = Date.now() + 500;
    }
  }, [dataSource, items, manualBrowse, scrollAnchorKey]);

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

  const seekLyricTimestamp = (targetMs: number, currentOffsetMs: number) => {
    triggerHaptic("selection");
    store.seek(Math.max(0, targetMs - currentOffsetMs));
  };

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
        {item.data.hasSyllables ? (
          <M3Button
            variant={item.data.syllableSync ? "tonal" : "outlined"}
            label="Syllables"
            icon={item.data.syllableSync ? "check" : undefined}
            onPress={() =>
              store.updateLyricsPrefs({
                syllableSync: !item.data.syllableSync,
              })
            }
          />
        ) : null}
        {item.data.hasBackgroundVoices ? (
          <M3Button
            variant={item.data.showBackgroundVoices ? "tonal" : "outlined"}
            label="Background"
            icon={item.data.showBackgroundVoices ? "check" : undefined}
            onPress={() =>
              store.updateLyricsPrefs({
                showBackgroundVoices: !item.data.showBackgroundVoices,
              })
            }
          />
        ) : null}
        {item.data.offsetMs !== 0 ? (
          <M3Button
            variant="outlined"
            label={`Offset ${item.data.offsetMs > 0 ? "+" : ""}${item.data.offsetMs} ms`}
            contentDescription="Reset lyrics timing offset to 0 ms"
            onPress={() => {
              triggerHaptic("selection");
              store.setLyricsOffsetMs(0);
            }}
          />
        ) : null}
      </View>
    ),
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
            paddingLeft: isBackground && !isDuet && !centerText ? 34 : 24,
            paddingRight: isBackground && isDuet ? 34 : 24,
            paddingVertical: isBackground ? 2 : 4,
          }}
        >
          <Pressable
            disabled={!isSynced}
            onPress={() => {
              if (isSynced) {
                seekLyricTimestamp(line.startMs, lineOffsetMs);
              }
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
                      seekLyricTimestamp(line.words.length > 0 ? ms : line.startMs, lineOffsetMs);
                    }
                  : undefined
              }
            />
            {showRomanization && line.romanization ? (
              <Text
                fontSize={Math.max(12, Math.round(lineFontSize * 0.62))}
                lineHeight={Math.max(18, Math.round(lineFontSize * 0.88))}
                textAlign={align}
                color={theme.muted}
                style={{ opacity: !isSynced || isActive ? 0.92 : inactiveOpacity }}
              >
                {line.romanization}
              </Text>
            ) : null}
            {showTranslation && line.translation ? (
              <Text
                fontSize={Math.max(12, Math.round(lineFontSize * 0.62))}
                lineHeight={Math.max(18, Math.round(lineFontSize * 0.88))}
                textAlign={align}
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
    !manualBrowse && scrollAnchorKey !== null
      ? {
          type: "line" as const,
          key: scrollAnchorKey,
          alignment: 0.42 + (resumeNonce % 2) * 0.0001,
        }
      : undefined;

  return (
    <View layout={{ flex: 1 }}>
      <List
        dataSource={dataSource}
        renderers={renderers}
        anchorItem={anchorItem}
        onScroll={(event) => {
          const y = event.contentOffset.y;
          const delta = Math.abs(y - lastScrollYRef.current);
          lastScrollYRef.current = y;
          if (!isPlain && !manualBrowse && Date.now() > autoScrollUntilRef.current && delta > 18) {
            setManualBrowse(true);
          }
        }}
        contentPadding={{
          top: props.compact ? 4 : 8,
          bottom: props.bottomPadding + (props.compact ? 8 : 56),
        }}
        layout={{ flex: 1 }}
      />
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
              autoScrollUntilRef.current = Date.now() + 600;
              setManualBrowse(false);
              setResumeNonce((n) => n + 1);
            }}
          />
        </View>
      ) : null}
    </View>
  );
}

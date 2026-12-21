// @effect-diagnostics globalTimers:off globalDate:off -- uses short UI timers for post-seek thumb hold and auto-scroll grace detection.
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LyricLine, LyricWord, Track } from "@grace/contracts";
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
import { M3Button } from "../../ui/M3Button.tsx";
import { M3LoadingIndicator } from "../../ui/M3LoadingIndicator.tsx";
import { M3Slider } from "../../ui/M3Slider.tsx";
import { colorWithAlpha } from "../../ui/materialYou.logic.ts";
import { MaterialIcon } from "../../ui/MaterialIcon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { RemoteImage } from "../../ui/RemoteImage.tsx";
import { CONTENT_GUTTER, useTheme } from "../../ui/theme.ts";
import { showNativeMenu, triggerHaptic } from "../../ui/uikit.ts";
import { formatClock, resolveLyricScrollIndex } from "./playerMotion.logic.ts";

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

function lyricWordGap(previous: LyricWord, next: LyricWord): string {
  if (next.spaceBefore !== undefined) return next.spaceBefore ? " " : "";
  return !(CJK_RE.test(previous.text) && CJK_RE.test(next.text)) ? " " : "";
}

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
        <Text fontSize={12} fontWeight="medium" color={theme.muted}>
          {knownDuration ? formatClock(effectivePosMs) : "--:--"}
        </Text>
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

export function PlayerQueueList(props: {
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
    readonly activeWordIndex: number;
    readonly activePartIndex: number;
    readonly showRomanization: boolean;
    readonly showTranslation: boolean;
    readonly syllableSync: boolean;
    readonly centerText: boolean;
    readonly fontSizePx: number;
    readonly offsetMs: number;
    readonly themeKey: string;
  };
};

export function PlayerLyricsView(props: { readonly track: Track; readonly bottomPadding: number }) {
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
  const activeWordIndex = lyrics && !isPlain ? clock.activeLyric.wordIndex : -1;
  const activePartIndex = lyrics && !isPlain ? clock.activeLyric.partIndex : -1;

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
      hasTranslation ||
      hasRomanization ||
      hasSyllables ||
      hasBackgroundVoices ||
      offsetMs !== 0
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
          activeWordIndex: isActive ? activeWordIndex : -1,
          activePartIndex: isActive ? activePartIndex : -1,
          showRomanization: prefs.showRomanization,
          showTranslation: prefs.showTranslation,
          syllableSync: prefs.syllableSync,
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
    isPlain,
    hasTranslation,
    hasRomanization,
    hasSyllables,
    hasBackgroundVoices,
    prefs.showTranslation,
    prefs.showRomanization,
    prefs.syllableSync,
    prefs.showBackgroundVoices,
    prefs.centerText,
    fontSizePx,
    offsetMs,
    activeLineIndex,
    activeWordIndex,
    activePartIndex,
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
          a.data.activeWordIndex === b.data.activeWordIndex &&
          a.data.activePartIndex === b.data.activePartIndex &&
          a.data.showRomanization === b.data.showRomanization &&
          a.data.showTranslation === b.data.showTranslation &&
          a.data.syllableSync === b.data.syllableSync &&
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
        activeWordIndex: wordIdx,
        activePartIndex: partIdx,
        showRomanization,
        showTranslation,
        syllableSync,
        centerText,
        fontSizePx: baseSize,
        offsetMs: lineOffsetMs,
      } = item.data;
      const isSynced = !plainMode;
      const isDuet = line.voice === "duet";
      const isBackground = line.voice === "background";
      const lineFontSize = isBackground ? Math.max(14, Math.round(baseSize * 0.8)) : baseSize;
      const lineHeight = Math.round(lineFontSize * 1.35);
      const lineWeight = isBackground ? "medium" : "bold";
      const align = isDuet ? "end" : centerText ? "center" : "start";
      const flexAlign = isDuet ? "flex-end" : centerText ? "center" : "flex-start";
      const hasWordHighlight = isActive && isSynced && line.words.length > 0 && wordIdx >= 0;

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
              paddingVertical: isBackground ? 6 : 10,
              minHeight: 48,
              alignItems: flexAlign,
            }}
            style={{ cornerRadius: 12 }}
          >
            {hasWordHighlight ? (
              <View
                layout={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  justifyContent: flexAlign,
                  rowGap: 2,
                }}
              >
                {line.words.map((word, j) => {
                  const prev = j > 0 ? line.words[j - 1] : undefined;
                  const prefix = prev ? lyricWordGap(prev, word) : "";
                  const isBeforeCurrent = j < wordIdx;
                  const isCurrentWord = j === wordIdx;
                  const useParts =
                    isCurrentWord && syllableSync && word.parts && word.parts.length > 0;
                  const activeColor = isBackground ? theme.secondary : theme.primary;
                  const wordSung = isBeforeCurrent || isCurrentWord;

                  return (
                    <Pressable
                      key={j}
                      onPress={() => seekLyricTimestamp(word.startMs, lineOffsetMs)}
                      layout={{ flexDirection: "row", alignItems: "baseline" }}
                      style={{ cornerRadius: 6 }}
                    >
                      {useParts ? (
                        <>
                          {prefix ? (
                            <Text
                              fontSize={lineFontSize}
                              lineHeight={lineHeight}
                              fontWeight={lineWeight}
                              color={activeColor}
                            >
                              {prefix}
                            </Text>
                          ) : null}
                          {word.parts!.map((part, pIdx) => {
                            const partSung = pIdx <= partIdx;
                            return (
                              <Text
                                key={pIdx}
                                fontSize={lineFontSize}
                                lineHeight={lineHeight}
                                fontWeight={lineWeight}
                                color={partSung ? activeColor : theme.foreground}
                                style={{ opacity: partSung ? 1 : inactiveOpacity }}
                              >
                                {part.text}
                              </Text>
                            );
                          })}
                        </>
                      ) : (
                        <Text
                          fontSize={lineFontSize}
                          lineHeight={lineHeight}
                          fontWeight={lineWeight}
                          color={wordSung ? activeColor : theme.foreground}
                          style={{
                            opacity: wordSung
                              ? isBackground
                                ? 0.9
                                : 1
                              : isBackground
                                ? inactiveOpacity * 0.82
                                : inactiveOpacity,
                          }}
                        >
                          {`${prefix}${word.text}`}
                        </Text>
                      )}
                    </Pressable>
                  );
                })}
              </View>
            ) : (
              <Text
                fontSize={lineFontSize}
                lineHeight={lineHeight}
                fontWeight={lineWeight}
                textAlign={align}
                color={
                  isActive
                    ? isBackground
                      ? theme.secondary
                      : theme.primary
                    : isBackground
                      ? theme.muted
                      : theme.foreground
                }
                style={{
                  opacity:
                    !isSynced || isActive
                      ? isBackground
                        ? 0.9
                        : 1
                      : isBackground
                        ? inactiveOpacity * 0.85
                        : inactiveOpacity,
                }}
              >
                {line.text}
              </Text>
            )}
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
        contentPadding={{ top: 8, bottom: props.bottomPadding + 56 }}
        layout={{ flex: 1 }}
      />
      {manualBrowse && scrollAnchorKey !== null ? (
        <View
          layout={{
            position: "absolute",
            right: CONTENT_GUTTER,
            bottom: props.bottomPadding + 12,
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

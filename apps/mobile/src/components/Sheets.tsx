import type { GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import {
  Disc3,
  Gauge,
  Heart,
  ListEnd,
  ListPlus,
  Moon,
  Pin,
  PinOff,
  SlidersHorizontal,
  Timer,
  Users,
} from "lucide-react-native";
import { useEffect, useState, type ReactNode } from "react";
import { Dimensions, Pressable, Switch, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  runOnJS,
  SlideInDown,
  SlideOutDown,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
  ZoomIn,
} from "react-native-reanimated";

import { selection, tickLight } from "../lib/haptics.ts";
import { formatPlaybackRate } from "../lib/library.ts";
import { GRACE_SHAPE, TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import type { MobileSleepTimerMode } from "../runtime/MobileGraceStore.ts";
import { RowPressable } from "./RowPressable.tsx";
import { RulerDial } from "./RulerDial.tsx";

const DIALOG_ENTER = ZoomIn.duration(175)
  .easing(Easing.out(Easing.cubic))
  .withInitialValues({ transform: [{ scale: 0.93 }] });
const DIALOG_EXIT = FadeOut.duration(120);

function CenteredDialogOverlay({
  visible,
  onClose,
  children,
}: {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  if (!visible) return null;

  return (
    <Animated.View
      entering={FadeIn.duration(160)}
      exiting={FadeOut.duration(130)}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 100,
        backgroundColor: "rgba(0, 0, 0, 0.62)",
      }}
      className="items-center justify-center px-5"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss dialog"
        style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        onPress={onClose}
      />
      <Animated.View entering={DIALOG_ENTER} exiting={DIALOG_EXIT} className="w-full items-center">
        {children}
      </Animated.View>
    </Animated.View>
  );
}

export interface SleepTimerDialogProps {
  readonly visible: boolean;
  readonly mode: MobileSleepTimerMode;
  readonly currentMinutes: number | null;
  readonly tokens: GraceThemeTokens;
  readonly onSelect: (
    setting: number | "end-of-track" | null,
    options?: { readonly finishCurrentTrack?: boolean },
  ) => void;
  readonly onClose: () => void;
}

export function SleepTimerDialog({
  visible,
  mode,
  currentMinutes,
  tokens,
  onSelect,
  onClose,
}: SleepTimerDialogProps) {
  const [minutes, setMinutes] = useState(currentMinutes ?? 15);
  const [finishTrack, setFinishTrack] = useState(mode === "end-of-track");

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- syncs dialog dial to active sleep timer state on open
  useEffect(() => {
    if (!visible) return;
    setMinutes(currentMinutes ?? 15);
    setFinishTrack(mode === "end-of-track");
  }, [currentMinutes, mode, visible]);

  return (
    <CenteredDialogOverlay visible={visible} onClose={onClose}>
      <View
        style={{
          borderRadius: 28,
          backgroundColor: tokens.elevated,
          borderColor: tokens.border,
          borderWidth: 1,
          shadowColor: "#000000",
          shadowOffset: { width: 0, height: 14 },
          shadowOpacity: 0.34,
          shadowRadius: 28,
          elevation: 16,
        }}
        className="w-full max-w-[380px] px-5 pt-5 pb-5"
      >
        <View className="flex-row items-center" style={{ gap: 8 }}>
          <Moon size={18} color={tokens.accent} strokeWidth={2} />
          <Text style={{ color: tokens.ink }} className="font-grace-bold text-base">
            Sleep timer
          </Text>
        </View>
        <Text
          style={[TABULAR_NUMS_STYLE, { color: tokens.ink }]}
          className="mt-3 text-center font-grace-bold text-title"
        >
          {minutes} {minutes === 1 ? "minute" : "minutes"}
        </Text>

        <View className="mt-3">
          <RulerDial
            min={1}
            max={120}
            step={1}
            majorEvery={5}
            value={minutes}
            onChange={setMinutes}
            formatMajorLabel={(v) => String(Math.round(v))}
            accentColor={tokens.accent}
            tickColor={tokens.inkMuted}
            labelColor={tokens.inkMuted}
            tickSpacingPx={13}
          />
        </View>

        <View className="mt-3 flex-row items-center justify-between px-1">
          <Text style={{ color: tokens.ink }} className="font-grace-medium text-sm">
            Finish current track
          </Text>
          <Switch
            accessibilityLabel="Finish current track"
            value={finishTrack}
            onValueChange={(next) => {
              selection();
              setFinishTrack(next);
            }}
            trackColor={{ false: tokens.borderStrong, true: tokens.accent }}
            thumbColor="#ffffff"
          />
        </View>

        <View className="mt-5 flex-row items-center justify-end" style={{ gap: 8 }}>
          {mode !== "off" ? (
            <RowPressable
              accessibilityRole="button"
              haptic="light"
              onPress={() => {
                onSelect(null);
                onClose();
              }}
              className="mr-auto h-10 items-center justify-center rounded-full px-3.5"
            >
              <Text className="font-grace-medium text-sm text-red-400">Turn off</Text>
            </RowPressable>
          ) : null}

          <RowPressable
            accessibilityRole="button"
            haptic="light"
            onPress={onClose}
            className="h-10 items-center justify-center rounded-full px-4"
          >
            <Text style={{ color: tokens.inkSecondary }} className="font-grace-medium text-sm">
              Close
            </Text>
          </RowPressable>

          <RowPressable
            accessibilityRole="button"
            haptic="light"
            onPress={() => {
              onSelect(minutes, { finishCurrentTrack: finishTrack });
              onClose();
            }}
            style={{ backgroundColor: tokens.accent }}
            className="h-10 items-center justify-center rounded-full px-5"
          >
            <Text style={{ color: tokens.canvas }} className="font-grace-bold text-xs">
              Start
            </Text>
          </RowPressable>
        </View>
      </View>
    </CenteredDialogOverlay>
  );
}

const SPEED_CHIPS: ReadonlyArray<number> = [0.8, 1.0, 1.2, 1.5, 2.0];

export interface PlaybackSpeedDialogProps {
  readonly visible: boolean;
  readonly playbackRate: number;
  readonly tokens: GraceThemeTokens;
  readonly onPreviewRate?: (rate: number) => void;
  readonly onSelectRate: (rate: number) => void;
  readonly onClose: () => void;
}

export function PlaybackSpeedDialog({
  visible,
  playbackRate,
  tokens,
  onPreviewRate,
  onSelectRate,
  onClose,
}: PlaybackSpeedDialogProps) {
  const [prevVisible, setPrevVisible] = useState(visible);
  const [draftRate, setDraftRate] = useState(playbackRate);
  if (visible !== prevVisible) {
    setPrevVisible(visible);
    if (visible) {
      setDraftRate(playbackRate);
    }
  }

  const handleDragRate = (nextRate: number) => {
    setDraftRate(nextRate);
    onPreviewRate?.(nextRate);
  };

  const handleCloseAndCommit = () => {
    if (Math.abs(draftRate - playbackRate) >= 0.005) {
      onSelectRate(draftRate);
    }
    onClose();
  };

  return (
    <CenteredDialogOverlay visible={visible} onClose={handleCloseAndCommit}>
      <View
        style={{
          borderRadius: 28,
          backgroundColor: tokens.elevated,
          borderColor: tokens.border,
          borderWidth: 1,
          shadowColor: "#000000",
          shadowOffset: { width: 0, height: 14 },
          shadowOpacity: 0.34,
          shadowRadius: 28,
          elevation: 16,
        }}
        className="w-full max-w-[380px] px-5 pt-5 pb-5"
      >
        <View className="flex-row items-center" style={{ gap: 8 }}>
          <Gauge size={18} color={tokens.accent} strokeWidth={2} />
          <Text style={{ color: tokens.ink }} className="font-grace-bold text-base">
            Playback speed
          </Text>
        </View>

        <Text
          style={[TABULAR_NUMS_STYLE, { color: tokens.ink }]}
          className="mt-3 text-center font-grace-bold text-title"
        >
          {formatPlaybackRate(draftRate)}
        </Text>

        <View className="mt-3">
          <RulerDial
            min={0.5}
            max={2.0}
            step={0.05}
            majorEvery={2}
            value={draftRate}
            onChange={handleDragRate}
            formatMajorLabel={(v) => v.toFixed(1)}
            accentColor={tokens.accent}
            tickColor={tokens.inkMuted}
            labelColor={tokens.inkMuted}
            tickSpacingPx={14}
          />
        </View>

        <View className="mt-3 flex-row items-center justify-center" style={{ gap: 10 }}>
          {SPEED_CHIPS.map((rate) => {
            const active = Math.abs(draftRate - rate) < 0.02;
            return (
              <Pressable
                key={rate}
                accessibilityRole="button"
                android_ripple={undefined}
                onPress={() => {
                  selection();
                  setDraftRate(rate);
                  onSelectRate(rate);
                }}
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 999,
                  borderWidth: 1.5,
                  borderColor: active ? tokens.accent : tokens.borderStrong,
                  backgroundColor: active ? tokens.accentSoft : "transparent",
                }}
                className="items-center justify-center active:opacity-80"
              >
                <Text
                  style={[
                    TABULAR_NUMS_STYLE,
                    { color: active ? tokens.accent : tokens.inkSecondary },
                  ]}
                  className="font-grace-bold text-xs"
                >
                  {rate.toFixed(1)}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View className="mt-5 flex-row justify-end">
          <RowPressable
            accessibilityRole="button"
            haptic="light"
            onPress={handleCloseAndCommit}
            style={{ backgroundColor: tokens.accent }}
            className="h-10 items-center justify-center rounded-full px-5"
          >
            <Text style={{ color: tokens.canvas }} className="font-grace-bold text-xs">
              Done
            </Text>
          </RowPressable>
        </View>
      </View>
    </CenteredDialogOverlay>
  );
}

export interface LyricsOffsetDialogProps {
  readonly visible: boolean;
  readonly offsetMs: number;
  readonly tokens: GraceThemeTokens;
  readonly onSetOffsetMs: (offsetMs: number) => void;
  readonly onClose: () => void;
}

export function LyricsOffsetDialog({
  visible,
  offsetMs,
  tokens,
  onSetOffsetMs,
  onClose,
}: LyricsOffsetDialogProps) {
  const [prevVisible, setPrevVisible] = useState(visible);
  const [draftOffsetMs, setDraftOffsetMs] = useState(offsetMs);
  if (visible !== prevVisible) {
    setPrevVisible(visible);
    if (visible) {
      setDraftOffsetMs(offsetMs);
    }
  }

  const handleCloseAndCommit = () => {
    if (draftOffsetMs !== offsetMs) {
      onSetOffsetMs(draftOffsetMs);
    }
    onClose();
  };

  const formatted = draftOffsetMs > 0 ? `+${draftOffsetMs} ms` : `${draftOffsetMs} ms`;

  return (
    <CenteredDialogOverlay visible={visible} onClose={handleCloseAndCommit}>
      <View
        style={{
          borderRadius: 28,
          backgroundColor: tokens.elevated,
          borderColor: tokens.border,
          borderWidth: 1,
          shadowColor: "#000000",
          shadowOffset: { width: 0, height: 14 },
          shadowOpacity: 0.34,
          shadowRadius: 28,
          elevation: 16,
        }}
        className="w-full max-w-[380px] px-5 pt-5 pb-5"
      >
        <View className="flex-row items-center" style={{ gap: 8 }}>
          <Timer size={18} color={tokens.accent} strokeWidth={2} />
          <Text style={{ color: tokens.ink }} className="font-grace-bold text-base">
            Lyrics timing offset
          </Text>
        </View>

        <Text
          style={[TABULAR_NUMS_STYLE, { color: tokens.ink }]}
          className="mt-3 text-center font-grace-bold text-title"
        >
          {formatted}
        </Text>

        <View className="mt-3">
          <RulerDial
            min={-5000}
            max={5000}
            step={50}
            majorEvery={10}
            value={draftOffsetMs}
            onChange={setDraftOffsetMs}
            formatMajorLabel={(v) => (v === 0 ? "0" : `${v > 0 ? "+" : ""}${Math.round(v)}`)}
            accentColor={tokens.accent}
            tickColor={tokens.inkMuted}
            labelColor={tokens.inkMuted}
            tickSpacingPx={10}
          />
        </View>

        <View className="mt-3 flex-row items-center justify-center" style={{ gap: 8 }}>
          {([-250, -100, 0, 100, 250] as const).map((delta) => {
            const label = delta === 0 ? "Reset" : delta > 0 ? `+${delta}` : String(delta);
            return (
              <Pressable
                key={delta}
                accessibilityRole="button"
                android_ripple={undefined}
                onPress={() => {
                  tickLight();
                  const nextOffset =
                    delta === 0 ? 0 : Math.max(-5000, Math.min(5000, draftOffsetMs + delta));
                  setDraftOffsetMs(nextOffset);
                  onSetOffsetMs(nextOffset);
                }}
                style={{
                  borderColor: tokens.borderStrong,
                  borderWidth: 1,
                }}
                className="h-9 items-center justify-center rounded-full px-3 active:opacity-75"
              >
                <Text
                  style={[TABULAR_NUMS_STYLE, { color: tokens.inkSecondary }]}
                  className="font-grace-medium text-xs"
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View className="mt-5 flex-row justify-end">
          <RowPressable
            accessibilityRole="button"
            haptic="light"
            onPress={handleCloseAndCommit}
            style={{ backgroundColor: tokens.accent }}
            className="h-10 items-center justify-center rounded-full px-5"
          >
            <Text style={{ color: tokens.canvas }} className="font-grace-bold text-xs">
              Done
            </Text>
          </RowPressable>
        </View>
      </View>
    </CenteredDialogOverlay>
  );
}

export interface TrackActionSheetProps {
  readonly track: Track | null;
  readonly fromNowPlaying: boolean;
  readonly lyricsOffsetMs: number;
  readonly isFavorite: boolean;
  readonly isPinned: boolean;
  readonly tokens: GraceThemeTokens;
  readonly bottomInset: number;
  readonly onClose: () => void;
  readonly onPlayNext: (track: Track) => void;
  readonly onAddToQueue: (track: Track) => void;
  readonly onToggleFavorite: (track: Track) => void;
  readonly onTogglePinOffline: (track: Track, currentlyPinned: boolean) => void;
  readonly onViewAlbum: (track: Track) => void;
  readonly onViewArtist: (track: Track) => void;
  readonly onOpenLyricsOffset: () => void;
  readonly onOpenDsp: () => void;
}

export function TrackActionSheet({
  track,
  fromNowPlaying,
  lyricsOffsetMs,
  isFavorite,
  isPinned,
  tokens,
  bottomInset,
  onClose,
  onPlayNext,
  onAddToQueue,
  onToggleFavorite,
  onTogglePinOffline,
  onViewAlbum,
  onViewArtist,
  onOpenLyricsOffset,
  onOpenDsp,
}: TrackActionSheetProps) {
  const dragY = useSharedValue(0);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- resets sheet drag offset whenever a new track action sheet opens
  useEffect(() => {
    dragY.value = 0;
  }, [dragY, track]);

  const dismissPan = Gesture.Pan()
    .activeOffsetY(6)
    .failOffsetY(-14)
    .failOffsetX([-28, 28])
    .onUpdate((event) => {
      dragY.value = Math.max(0, event.translationY);
    })
    .onEnd((event) => {
      if (event.translationY > 64 || event.velocityY > 500) {
        dragY.value = withTiming(380, { duration: 140 }, (finished) => {
          if (finished) {
            runOnJS(onClose)();
          }
        });
      } else {
        dragY.value = withSpring(0, { damping: 24, stiffness: 300 });
      }
    });

  const sheetDragStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: dragY.value }],
  }));

  if (track === null) return null;

  const offsetBadge =
    lyricsOffsetMs !== 0
      ? lyricsOffsetMs > 0
        ? `+${lyricsOffsetMs} ms`
        : `${lyricsOffsetMs} ms`
      : undefined;

  return (
    <Animated.View
      entering={FadeIn.duration(160)}
      exiting={FadeOut.duration(130)}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 100,
        backgroundColor: "rgba(0, 0, 0, 0.58)",
      }}
      className="justify-end"
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Dismiss actions"
        className="flex-1"
        onPress={onClose}
      />

      <Animated.View
        entering={SlideInDown.duration(220).easing(Easing.out(Easing.cubic))}
        exiting={SlideOutDown.duration(160).easing(Easing.in(Easing.cubic))}
      >
        <GestureDetector gesture={dismissPan}>
          <Animated.View
            style={[
              {
                maxHeight: Dimensions.get("window").height * 0.82,
                borderTopLeftRadius: GRACE_SHAPE.sheet,
                borderTopRightRadius: GRACE_SHAPE.sheet,
                paddingBottom: Math.max(bottomInset, 16),
                backgroundColor: tokens.canvas,
                borderTopWidth: 1,
                borderColor: tokens.border,
              },
              sheetDragStyle,
            ]}
            className="overflow-hidden px-4 pt-3"
          >
            <View className="items-center pb-2.5">
              <View
                style={{ backgroundColor: tokens.borderStrong }}
                className="h-1 w-9 rounded-full"
              />
            </View>

            <View className="px-2 pb-3">
              <Text
                numberOfLines={1}
                style={{ color: tokens.ink }}
                className="font-grace-bold text-base"
              >
                {track.title}
              </Text>
              <Text
                numberOfLines={1}
                style={{ color: tokens.inkSecondary }}
                className="mt-0.5 font-grace text-xs"
              >
                {track.artist} · {track.album}
              </Text>
            </View>

            <View style={{ gap: 6 }}>
              {fromNowPlaying ? (
                <>
                  <RowPressable
                    accessibilityRole="button"
                    haptic="light"
                    onPress={() => {
                      onClose();
                      onOpenLyricsOffset();
                    }}
                    style={{ backgroundColor: tokens.card }}
                    className="min-h-[50px] flex-row items-center justify-between rounded-2xl px-4"
                  >
                    <View className="flex-row items-center" style={{ gap: 14 }}>
                      <Timer size={18} color={tokens.accent} strokeWidth={1.9} />
                      <Text style={{ color: tokens.ink }} className="font-grace-medium text-sm">
                        Lyrics timing offset
                      </Text>
                    </View>
                    {offsetBadge !== undefined ? (
                      <Text
                        style={[TABULAR_NUMS_STYLE, { color: tokens.inkMuted }]}
                        className="font-grace-medium text-xs"
                      >
                        {offsetBadge}
                      </Text>
                    ) : null}
                  </RowPressable>

                  <RowPressable
                    accessibilityRole="button"
                    haptic="light"
                    onPress={() => {
                      onClose();
                      onOpenDsp();
                    }}
                    style={{ backgroundColor: tokens.card }}
                    className="min-h-[50px] flex-row items-center rounded-2xl px-4"
                  >
                    <View className="flex-row items-center" style={{ gap: 14 }}>
                      <SlidersHorizontal size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
                      <Text style={{ color: tokens.ink }} className="font-grace-medium text-sm">
                        Audio & DSP
                      </Text>
                    </View>
                  </RowPressable>
                </>
              ) : (
                <>
                  <RowPressable
                    accessibilityRole="button"
                    haptic="light"
                    onPress={() => {
                      onPlayNext(track);
                      onClose();
                    }}
                    style={{ backgroundColor: tokens.card }}
                    className="min-h-[50px] flex-row items-center rounded-2xl px-4"
                  >
                    <View className="flex-row items-center" style={{ gap: 14 }}>
                      <ListEnd size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
                      <Text style={{ color: tokens.ink }} className="font-grace-medium text-sm">
                        Play next
                      </Text>
                    </View>
                  </RowPressable>

                  <RowPressable
                    accessibilityRole="button"
                    haptic="light"
                    onPress={() => {
                      onAddToQueue(track);
                      onClose();
                    }}
                    style={{ backgroundColor: tokens.card }}
                    className="min-h-[50px] flex-row items-center rounded-2xl px-4"
                  >
                    <View className="flex-row items-center" style={{ gap: 14 }}>
                      <ListPlus size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
                      <Text style={{ color: tokens.ink }} className="font-grace-medium text-sm">
                        Add to queue
                      </Text>
                    </View>
                  </RowPressable>
                </>
              )}

              <RowPressable
                accessibilityRole="button"
                haptic="light"
                onPress={() => {
                  onToggleFavorite(track);
                  onClose();
                }}
                style={{ backgroundColor: tokens.card }}
                className="min-h-[50px] flex-row items-center rounded-2xl px-4"
              >
                <View className="flex-row items-center" style={{ gap: 14 }}>
                  <Heart
                    size={18}
                    color={isFavorite ? tokens.accent : tokens.inkSecondary}
                    fill={isFavorite ? tokens.accent : "none"}
                    strokeWidth={1.9}
                  />
                  <Text style={{ color: tokens.ink }} className="font-grace-medium text-sm">
                    {isFavorite ? "Remove from favorites" : "Add to favorites"}
                  </Text>
                </View>
              </RowPressable>

              <RowPressable
                accessibilityRole="button"
                haptic="light"
                onPress={() => {
                  onTogglePinOffline(track, isPinned);
                  onClose();
                }}
                style={{ backgroundColor: tokens.card }}
                className="min-h-[50px] flex-row items-center rounded-2xl px-4"
              >
                <View className="flex-row items-center" style={{ gap: 14 }}>
                  {isPinned ? (
                    <PinOff size={18} color={tokens.accent} strokeWidth={1.9} />
                  ) : (
                    <Pin size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
                  )}
                  <Text style={{ color: tokens.ink }} className="font-grace-medium text-sm">
                    {isPinned ? "Unpin offline download" : "Pin for offline playback"}
                  </Text>
                </View>
              </RowPressable>

              <RowPressable
                accessibilityRole="button"
                haptic="light"
                onPress={() => {
                  onViewAlbum(track);
                  onClose();
                }}
                style={{ backgroundColor: tokens.card }}
                className="min-h-[50px] flex-row items-center rounded-2xl px-4"
              >
                <View className="flex-row items-center" style={{ gap: 14 }}>
                  <Disc3 size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
                  <Text style={{ color: tokens.ink }} className="font-grace-medium text-sm">
                    Go to album
                  </Text>
                </View>
              </RowPressable>

              <RowPressable
                accessibilityRole="button"
                haptic="light"
                onPress={() => {
                  onViewArtist(track);
                  onClose();
                }}
                style={{ backgroundColor: tokens.card }}
                className="min-h-[50px] flex-row items-center rounded-2xl px-4"
              >
                <View className="flex-row items-center" style={{ gap: 14 }}>
                  <Users size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
                  <Text style={{ color: tokens.ink }} className="font-grace-medium text-sm">
                    Go to artist
                  </Text>
                </View>
              </RowPressable>
            </View>
          </Animated.View>
        </GestureDetector>
      </Animated.View>
    </Animated.View>
  );
}

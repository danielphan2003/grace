import type { GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import {
  Disc3,
  Gauge,
  Heart,
  ListEnd,
  ListPlus,
  Pin,
  PinOff,
  SlidersHorizontal,
  Timer,
  Users,
} from "lucide-react-native";
import { useEffect, useState } from "react";
import { Modal, Pressable, Switch, Text, View } from "react-native";

import { selection, tickLight } from "../lib/haptics.ts";
import { formatPlaybackRate } from "../lib/library.ts";
import { GRACE_SHAPE, TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import type { MobileSleepTimerMode } from "../runtime/MobileGraceStore.ts";
import { RowPressable } from "./RowPressable.tsx";
import { RulerDial } from "./RulerDial.tsx";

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
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View className="flex-1 items-center justify-center bg-black/65 px-6">
        <Pressable
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          onPress={onClose}
        />
        <View
          style={{
            borderRadius: 28,
            backgroundColor: tokens.elevated,
            borderColor: tokens.border,
            borderWidth: 1,
          }}
          className="w-full max-w-[360px] px-5 pt-6 pb-5"
        >
          <Text className="text-center font-grace-bold text-headline text-ink">Sleep timer</Text>
          <Text
            style={TABULAR_NUMS_STYLE}
            className="mt-1.5 text-center font-grace-medium text-sm text-ink-secondary"
          >
            {minutes} {minutes === 1 ? "minute" : "minutes"}
          </Text>

          <View className="mt-4">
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
            <Text className="font-grace-medium text-sm text-ink">Finish current track</Text>
            <Switch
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
              <Text className="font-grace-medium text-sm text-ink-secondary">Close</Text>
            </RowPressable>

            <RowPressable
              accessibilityRole="button"
              haptic="light"
              onPress={() => {
                onSelect(minutes, { finishCurrentTrack: finishTrack });
                onClose();
              }}
              className="h-10 items-center justify-center rounded-full px-4"
            >
              <Text style={{ color: tokens.accent }} className="font-grace-bold text-sm">
                Start
              </Text>
            </RowPressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const SPEED_CHIPS: ReadonlyArray<number> = [0.8, 1.0, 1.2, 1.5, 2.0];

export interface PlaybackSpeedDialogProps {
  readonly visible: boolean;
  readonly playbackRate: number;
  readonly tokens: GraceThemeTokens;
  readonly onSelectRate: (rate: number) => void;
  readonly onClose: () => void;
}

export function PlaybackSpeedDialog({
  visible,
  playbackRate,
  tokens,
  onSelectRate,
  onClose,
}: PlaybackSpeedDialogProps) {
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View className="flex-1 items-center justify-center bg-black/65 px-5">
        <Pressable
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          onPress={onClose}
        />
        <View
          style={{
            borderRadius: 28,
            backgroundColor: tokens.elevated,
            borderColor: tokens.border,
            borderWidth: 1,
          }}
          className="w-full max-w-[380px] px-5 pt-5 pb-5"
        >
          <View className="flex-row items-center" style={{ gap: 8 }}>
            <Gauge size={18} color={tokens.accent} strokeWidth={2} />
            <Text className="font-grace-bold text-base text-ink">Playback speed</Text>
          </View>

          <Text
            style={TABULAR_NUMS_STYLE}
            className="mt-3 text-center font-grace-bold text-title text-ink"
          >
            {formatPlaybackRate(playbackRate)}
          </Text>

          <View className="mt-3">
            <RulerDial
              min={0.5}
              max={2.0}
              step={0.05}
              majorEvery={2}
              value={playbackRate}
              onChange={onSelectRate}
              formatMajorLabel={(v) => v.toFixed(1)}
              accentColor={tokens.accent}
              tickColor={tokens.inkMuted}
              labelColor={tokens.inkMuted}
              tickSpacingPx={14}
            />
          </View>

          <View className="mt-3 flex-row items-center justify-center" style={{ gap: 10 }}>
            {SPEED_CHIPS.map((rate) => {
              const active = Math.abs(playbackRate - rate) < 0.02;
              return (
                <Pressable
                  key={rate}
                  accessibilityRole="button"
                  onPress={() => {
                    selection();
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
              onPress={onClose}
              style={{ backgroundColor: tokens.accent }}
              className="h-10 items-center justify-center rounded-full px-5"
            >
              <Text style={{ color: tokens.canvas }} className="font-grace-bold text-xs">
                Close
              </Text>
            </RowPressable>
          </View>
        </View>
      </View>
    </Modal>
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
  const formatted = offsetMs > 0 ? `+${offsetMs} ms` : `${offsetMs} ms`;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View className="flex-1 items-center justify-center bg-black/65 px-5">
        <Pressable
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          onPress={onClose}
        />
        <View
          style={{
            borderRadius: 28,
            backgroundColor: tokens.elevated,
            borderColor: tokens.border,
            borderWidth: 1,
          }}
          className="w-full max-w-[380px] px-5 pt-5 pb-5"
        >
          <View className="flex-row items-center" style={{ gap: 8 }}>
            <Timer size={18} color={tokens.accent} strokeWidth={2} />
            <Text className="font-grace-bold text-base text-ink">Lyrics timing offset</Text>
          </View>

          <Text
            style={TABULAR_NUMS_STYLE}
            className="mt-3 text-center font-grace-bold text-title text-ink"
          >
            {formatted}
          </Text>

          <View className="mt-3">
            <RulerDial
              min={-5000}
              max={5000}
              step={50}
              majorEvery={10}
              value={offsetMs}
              onChange={onSetOffsetMs}
              formatMajorLabel={(v) => (v === 0 ? "0" : `${v > 0 ? "+" : ""}${Math.round(v)}`)}
              accentColor={tokens.accent}
              tickColor={tokens.inkMuted}
              labelColor={tokens.inkMuted}
              tickSpacingPx={10}
            />
          </View>

          <View className="mt-3 flex-row items-center justify-center" style={{ gap: 10 }}>
            {([-250, -100, 0, 100, 250] as const).map((delta) => {
              const label = delta === 0 ? "Reset" : delta > 0 ? `+${delta}` : String(delta);
              return (
                <Pressable
                  key={delta}
                  accessibilityRole="button"
                  onPress={() => {
                    tickLight();
                    onSetOffsetMs(delta === 0 ? 0 : offsetMs + delta);
                  }}
                  style={{
                    borderColor: tokens.borderStrong,
                    borderWidth: 1,
                  }}
                  className="h-9 items-center justify-center rounded-full px-3 active:opacity-75"
                >
                  <Text
                    style={TABULAR_NUMS_STYLE}
                    className="font-grace-medium text-xs text-ink-secondary"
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
              onPress={onClose}
              style={{ backgroundColor: tokens.accent }}
              className="h-10 items-center justify-center rounded-full px-5"
            >
              <Text style={{ color: tokens.canvas }} className="font-grace-bold text-xs">
                Done
              </Text>
            </RowPressable>
          </View>
        </View>
      </View>
    </Modal>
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
  const offsetBadge =
    lyricsOffsetMs !== 0
      ? lyricsOffsetMs > 0
        ? `+${lyricsOffsetMs} ms`
        : `${lyricsOffsetMs} ms`
      : undefined;

  return (
    <Modal visible={track !== null} transparent animationType="slide" onRequestClose={onClose}>
      <View className="flex-1 justify-end bg-black/60">
        <Pressable className="flex-1" onPress={onClose} />
        <View
          style={{
            borderTopLeftRadius: GRACE_SHAPE.sheet,
            borderTopRightRadius: GRACE_SHAPE.sheet,
            paddingBottom: Math.max(bottomInset, 16),
            backgroundColor: tokens.canvas,
          }}
          className="max-h-[82%] overflow-hidden px-4 pt-3"
        >
          <View className="items-center pb-2">
            <View className="h-1 w-9 rounded-full bg-edge-strong" />
          </View>

          {track !== null ? (
            <>
              <View className="px-2 pb-3">
                <Text numberOfLines={1} className="font-grace-bold text-base text-ink">
                  {track.title}
                </Text>
                <Text numberOfLines={1} className="mt-0.5 text-xs text-ink-secondary">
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
                      className="min-h-[50px] flex-row items-center justify-between rounded-2xl bg-grouped-card px-4"
                    >
                      <View className="flex-row items-center" style={{ gap: 14 }}>
                        <Timer size={18} color={tokens.accent} strokeWidth={1.9} />
                        <Text className="font-grace-medium text-sm text-ink">
                          Lyrics timing offset
                        </Text>
                      </View>
                      {offsetBadge !== undefined ? (
                        <Text
                          style={TABULAR_NUMS_STYLE}
                          className="font-grace-medium text-xs text-ink-muted"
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
                      className="min-h-[50px] flex-row items-center rounded-2xl bg-grouped-card px-4"
                    >
                      <View className="flex-row items-center" style={{ gap: 14 }}>
                        <SlidersHorizontal
                          size={18}
                          color={tokens.inkSecondary}
                          strokeWidth={1.9}
                        />
                        <Text className="font-grace-medium text-sm text-ink">Audio & DSP</Text>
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
                      className="min-h-[50px] flex-row items-center rounded-2xl bg-grouped-card px-4"
                    >
                      <View className="flex-row items-center" style={{ gap: 14 }}>
                        <ListEnd size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
                        <Text className="font-grace-medium text-sm text-ink">Play next</Text>
                      </View>
                    </RowPressable>

                    <RowPressable
                      accessibilityRole="button"
                      haptic="light"
                      onPress={() => {
                        onAddToQueue(track);
                        onClose();
                      }}
                      className="min-h-[50px] flex-row items-center rounded-2xl bg-grouped-card px-4"
                    >
                      <View className="flex-row items-center" style={{ gap: 14 }}>
                        <ListPlus size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
                        <Text className="font-grace-medium text-sm text-ink">Add to queue</Text>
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
                  className="min-h-[50px] flex-row items-center rounded-2xl bg-grouped-card px-4"
                >
                  <View className="flex-row items-center" style={{ gap: 14 }}>
                    <Heart
                      size={18}
                      color={isFavorite ? tokens.accent : tokens.inkSecondary}
                      fill={isFavorite ? tokens.accent : "none"}
                      strokeWidth={1.9}
                    />
                    <Text className="font-grace-medium text-sm text-ink">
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
                  className="min-h-[50px] flex-row items-center rounded-2xl bg-grouped-card px-4"
                >
                  <View className="flex-row items-center" style={{ gap: 14 }}>
                    {isPinned ? (
                      <PinOff size={18} color={tokens.accent} strokeWidth={1.9} />
                    ) : (
                      <Pin size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
                    )}
                    <Text className="font-grace-medium text-sm text-ink">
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
                  className="min-h-[50px] flex-row items-center rounded-2xl bg-grouped-card px-4"
                >
                  <View className="flex-row items-center" style={{ gap: 14 }}>
                    <Disc3 size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
                    <Text className="font-grace-medium text-sm text-ink">Go to album</Text>
                  </View>
                </RowPressable>

                <RowPressable
                  accessibilityRole="button"
                  haptic="light"
                  onPress={() => {
                    onViewArtist(track);
                    onClose();
                  }}
                  className="min-h-[50px] flex-row items-center rounded-2xl bg-grouped-card px-4"
                >
                  <View className="flex-row items-center" style={{ gap: 14 }}>
                    <Users size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
                    <Text className="font-grace-medium text-sm text-ink">Go to artist</Text>
                  </View>
                </RowPressable>
              </View>
            </>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

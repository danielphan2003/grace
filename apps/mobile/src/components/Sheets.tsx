import { formatDuration, type GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import type { ReplayGainMode } from "@grace/mobile-audio-native";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Disc3,
  Gauge,
  Heart,
  ListEnd,
  ListPlus,
  Moon,
  Pin,
  PinOff,
  Trash2,
  Users,
  X,
} from "lucide-react-native";
import { FlatList, Modal, Pressable, Text, View } from "react-native";

import { cn } from "../lib/cn.ts";
import { formatPlaybackRate } from "../lib/library.ts";
import { GRACE_SHAPE, TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import type { MobileSleepTimerMode } from "../runtime/MobileGraceStore.ts";
import { CoverArt } from "./CoverArt.tsx";
import { EqualizerBars } from "./EqualizerBars.tsx";
import { RowPressable } from "./RowPressable.tsx";

interface BaseSheetProps {
  readonly visible: boolean;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly tokens: GraceThemeTokens;
  readonly bottomInset: number;
  readonly onClose: () => void;
  readonly children: React.ReactNode;
}

function BottomSheet({
  visible,
  title,
  subtitle,
  tokens,
  bottomInset,
  onClose,
  children,
}: BaseSheetProps) {
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View className="flex-1 justify-end bg-black/60">
        <Pressable className="flex-1" onPress={onClose} />
        <View
          style={{
            borderTopLeftRadius: GRACE_SHAPE.sheet,
            borderTopRightRadius: GRACE_SHAPE.sheet,
            paddingBottom: Math.max(bottomInset, 16),
          }}
          className="max-h-[78%] overflow-hidden bg-elevated"
        >
          <View className="items-center pt-3 pb-1">
            <View className="h-1 w-10 rounded-full bg-edge-strong" />
          </View>
          <View className="flex-row items-center justify-between px-5 py-3">
            <View className="min-w-0 flex-1 pr-3">
              <Text numberOfLines={1} className="font-grace-bold text-headline text-ink">
                {title}
              </Text>
              {subtitle !== undefined ? (
                <Text numberOfLines={1} className="mt-0.5 text-xs text-ink-secondary">
                  {subtitle}
                </Text>
              ) : null}
            </View>
            <RowPressable
              accessibilityRole="button"
              accessibilityLabel={`Close ${title}`}
              haptic="light"
              onPress={onClose}
              className="h-12 w-12 items-center justify-center rounded-full bg-grouped-card"
            >
              <X size={18} color={tokens.inkMuted} strokeWidth={2} />
            </RowPressable>
          </View>
          <View className="h-[0.5px] bg-edge" />
          {children}
        </View>
      </View>
    </Modal>
  );
}

export interface QueueSheetProps {
  readonly visible: boolean;
  readonly queue: ReadonlyArray<Track>;
  readonly currentIndex: number;
  readonly isPlaying: boolean;
  readonly serverUrl: string;
  readonly authToken: string;
  readonly tokens: GraceThemeTokens;
  readonly bottomInset: number;
  readonly onSelectIndex: (index: number) => void;
  readonly onRemoveIndex: (index: number) => void;
  readonly onMoveItem: (fromIndex: number, toIndex: number) => void;
  readonly onClose: () => void;
}

export function QueueSheet({
  visible,
  queue,
  currentIndex,
  isPlaying,
  serverUrl,
  authToken,
  tokens,
  bottomInset,
  onSelectIndex,
  onRemoveIndex,
  onMoveItem,
  onClose,
}: QueueSheetProps) {
  return (
    <BottomSheet
      visible={visible}
      title="Up next"
      subtitle={`${queue.length} ${queue.length === 1 ? "song" : "songs"} in queue`}
      tokens={tokens}
      bottomInset={bottomInset}
      onClose={onClose}
    >
      <FlatList
        data={queue}
        keyExtractor={(item, idx) => `${item.id}-${idx}`}
        contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 10, gap: 2 }}
        ListEmptyComponent={
          <View className="items-center py-10">
            <Text className="text-sm text-ink-secondary">Queue is empty.</Text>
          </View>
        }
        renderItem={({ item, index }) => {
          const active = index === currentIndex;
          const canMoveUp = index > 0;
          const canMoveDown = index < queue.length - 1;
          return (
            <View
              className={cn(
                "min-h-[60px] flex-row items-center rounded-2xl",
                active ? "bg-grouped-card" : "bg-transparent",
              )}
            >
              <RowPressable
                accessibilityRole="button"
                accessibilityLabel={`Play ${item.title} from queue`}
                haptic="light"
                onPress={() => {
                  onSelectIndex(index);
                  onClose();
                }}
                className="min-h-[60px] flex-1 flex-row items-center rounded-2xl px-3 py-1.5"
              >
                <View className="flex-1 flex-row items-center" style={{ gap: 12 }}>
                  <View className="relative h-11 w-11 shrink-0 overflow-hidden rounded-xl bg-grouped-card">
                    <CoverArt
                      serverUrl={serverUrl}
                      authToken={authToken}
                      coverHash={item.coverHash}
                      seedText={item.album || item.title}
                      size={44}
                      monogramClassName="text-xs"
                    />
                    {active ? (
                      <View className="absolute inset-0 items-center justify-center bg-black/55">
                        <EqualizerBars
                          isPlaying={isPlaying}
                          color="#ffffff"
                          height={12}
                          barWidth={2}
                        />
                      </View>
                    ) : null}
                  </View>
                  <View className="min-w-0 flex-1">
                    <Text
                      numberOfLines={1}
                      className={cn(
                        "text-sm tracking-tight",
                        active ? "font-grace-bold text-accent" : "font-grace-medium text-ink",
                      )}
                    >
                      {item.title}
                    </Text>
                    <View className="mt-0.5 flex-row items-center" style={{ gap: 6 }}>
                      <Text numberOfLines={1} className="shrink text-xs text-ink-secondary">
                        {item.artist}
                      </Text>
                      <Text style={TABULAR_NUMS_STYLE} className="text-xs text-ink-muted">
                        · {formatDuration(item.durationMs)}
                      </Text>
                    </View>
                  </View>
                </View>
              </RowPressable>

              <View className="flex-row items-center pr-1">
                {canMoveUp ? (
                  <RowPressable
                    accessibilityRole="button"
                    accessibilityLabel={`Move ${item.title} up`}
                    haptic="selection"
                    onPress={() => onMoveItem(index, index - 1)}
                    className="h-10 w-9 items-center justify-center rounded-full"
                  >
                    <ArrowUp size={15} color={tokens.inkMuted} strokeWidth={1.9} />
                  </RowPressable>
                ) : null}
                {canMoveDown ? (
                  <RowPressable
                    accessibilityRole="button"
                    accessibilityLabel={`Move ${item.title} down`}
                    haptic="selection"
                    onPress={() => onMoveItem(index, index + 1)}
                    className="h-10 w-9 items-center justify-center rounded-full"
                  >
                    <ArrowDown size={15} color={tokens.inkMuted} strokeWidth={1.9} />
                  </RowPressable>
                ) : null}
                <RowPressable
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${item.title} from queue`}
                  haptic="light"
                  onPress={() => onRemoveIndex(index)}
                  className="h-12 w-10 items-center justify-center rounded-full"
                >
                  <Trash2 size={16} color={tokens.inkMuted} strokeWidth={1.9} />
                </RowPressable>
              </View>
            </View>
          );
        }}
      />
    </BottomSheet>
  );
}

export interface AudioDspSheetProps {
  readonly visible: boolean;
  readonly replayGainMode: ReplayGainMode;
  readonly network: "lan-wifi" | "cellular";
  readonly tokens: GraceThemeTokens;
  readonly bottomInset: number;
  readonly onSetReplayGainMode: (mode: ReplayGainMode) => void;
  readonly onSetNetworkProfile: (profile: "lan-wifi" | "cellular") => void;
  readonly onClose: () => void;
}

export function AudioDspSheet({
  visible,
  replayGainMode,
  network,
  tokens,
  bottomInset,
  onSetReplayGainMode,
  onSetNetworkProfile,
  onClose,
}: AudioDspSheetProps) {
  return (
    <BottomSheet
      visible={visible}
      title="Audio & DSP"
      subtitle="Native Media3 lossless pipeline"
      tokens={tokens}
      bottomInset={bottomInset}
      onClose={onClose}
    >
      <View className="p-4" style={{ gap: 20 }}>
        <View>
          <Text className="px-1 font-grace-medium text-label text-ink-secondary">
            ReplayGain loudness
          </Text>
          <View className="mt-2.5 flex-row rounded-2xl bg-grouped-card p-1.5" style={{ gap: 6 }}>
            {(
              [
                { id: "album", label: "Album" },
                { id: "track", label: "Track" },
                { id: "off", label: "Off" },
              ] as const
            ).map((opt) => {
              const active = replayGainMode === opt.id;
              return (
                <RowPressable
                  key={opt.id}
                  accessibilityRole="button"
                  haptic="selection"
                  onPress={() => onSetReplayGainMode(opt.id)}
                  className={cn(
                    "h-12 flex-1 items-center justify-center rounded-xl",
                    active ? "bg-elevated" : "bg-transparent",
                  )}
                >
                  <Text
                    className={cn(
                      "text-xs",
                      active ? "font-grace-bold text-ink" : "font-grace-medium text-ink-secondary",
                    )}
                  >
                    {opt.label}
                  </Text>
                </RowPressable>
              );
            })}
          </View>
        </View>

        <View>
          <Text className="px-1 font-grace-medium text-label text-ink-secondary">
            Streaming quality
          </Text>
          <View className="mt-2.5 flex-row rounded-2xl bg-grouped-card p-1.5" style={{ gap: 6 }}>
            {(
              [
                { id: "lan-wifi", label: "Wi-Fi (Lossless)" },
                { id: "cellular", label: "Cellular (Opus 320)" },
              ] as const
            ).map((opt) => {
              const active = network === opt.id;
              return (
                <RowPressable
                  key={opt.id}
                  accessibilityRole="button"
                  haptic="selection"
                  onPress={() => onSetNetworkProfile(opt.id)}
                  className={cn(
                    "h-12 flex-1 items-center justify-center rounded-xl",
                    active ? "bg-elevated" : "bg-transparent",
                  )}
                >
                  <Text
                    className={cn(
                      "text-xs",
                      active ? "font-grace-bold text-ink" : "font-grace-medium text-ink-secondary",
                    )}
                  >
                    {opt.label}
                  </Text>
                </RowPressable>
              );
            })}
          </View>
        </View>
      </View>
    </BottomSheet>
  );
}

const SPEED_OPTIONS: ReadonlyArray<number> = [0.75, 0.9, 1.0, 1.1, 1.25, 1.5, 2.0];

export interface PlaybackSpeedSheetProps {
  readonly visible: boolean;
  readonly playbackRate: number;
  readonly tokens: GraceThemeTokens;
  readonly bottomInset: number;
  readonly onSelectRate: (rate: number) => void;
  readonly onClose: () => void;
}

export function PlaybackSpeedSheet({
  visible,
  playbackRate,
  tokens,
  bottomInset,
  onSelectRate,
  onClose,
}: PlaybackSpeedSheetProps) {
  return (
    <BottomSheet
      visible={visible}
      title="Playback speed"
      subtitle={`Current: ${formatPlaybackRate(playbackRate)}`}
      tokens={tokens}
      bottomInset={bottomInset}
      onClose={onClose}
    >
      <View className="p-4" style={{ gap: 6 }}>
        {SPEED_OPTIONS.map((rate) => {
          const active = Math.abs(playbackRate - rate) < 0.01;
          return (
            <RowPressable
              key={rate}
              accessibilityRole="button"
              haptic="selection"
              onPress={() => {
                onSelectRate(rate);
                onClose();
              }}
              className={cn(
                "min-h-[52px] flex-row items-center justify-between rounded-2xl px-4",
                active ? "bg-grouped-card" : "bg-transparent",
              )}
            >
              <View className="flex-row items-center" style={{ gap: 12 }}>
                <Gauge
                  size={18}
                  color={active ? tokens.accent : tokens.inkSecondary}
                  strokeWidth={1.9}
                />
                <Text
                  style={TABULAR_NUMS_STYLE}
                  className={cn(
                    "text-sm",
                    active ? "font-grace-bold text-accent" : "font-grace-medium text-ink",
                  )}
                >
                  {formatPlaybackRate(rate)}
                </Text>
              </View>
              {active ? <Check size={18} color={tokens.accent} strokeWidth={2.4} /> : null}
            </RowPressable>
          );
        })}
      </View>
    </BottomSheet>
  );
}

export interface SleepTimerSheetProps {
  readonly visible: boolean;
  readonly mode: MobileSleepTimerMode;
  readonly tokens: GraceThemeTokens;
  readonly bottomInset: number;
  readonly onSelect: (setting: number | "end-of-track" | null) => void;
  readonly onClose: () => void;
}

export function SleepTimerSheet({
  visible,
  mode,
  tokens,
  bottomInset,
  onSelect,
  onClose,
}: SleepTimerSheetProps) {
  const options: ReadonlyArray<{
    readonly label: string;
    readonly value: number | "end-of-track" | null;
  }> = [
    { label: "15 minutes", value: 15 },
    { label: "30 minutes", value: 30 },
    { label: "45 minutes", value: 45 },
    { label: "60 minutes", value: 60 },
    { label: "End of current song", value: "end-of-track" },
    ...(mode !== "off" ? [{ label: "Turn off timer", value: null }] : []),
  ];

  return (
    <BottomSheet
      visible={visible}
      title="Sleep timer"
      subtitle={mode === "off" ? "Pause playback automatically" : `Active (${mode})`}
      tokens={tokens}
      bottomInset={bottomInset}
      onClose={onClose}
    >
      <View className="p-4" style={{ gap: 4 }}>
        {options.map((opt) => (
          <RowPressable
            key={opt.label}
            accessibilityRole="button"
            haptic="light"
            onPress={() => {
              onSelect(opt.value);
              onClose();
            }}
            className="min-h-[52px] flex-row items-center rounded-2xl px-4"
          >
            <View className="flex-row items-center" style={{ gap: 12 }}>
              <Moon size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
              <Text className="font-grace-medium text-sm text-ink">{opt.label}</Text>
            </View>
          </RowPressable>
        ))}
      </View>
    </BottomSheet>
  );
}

export interface TrackActionSheetProps {
  readonly track: Track | null;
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
}

export function TrackActionSheet({
  track,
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
}: TrackActionSheetProps) {
  return (
    <BottomSheet
      visible={track !== null}
      title={track?.title ?? ""}
      subtitle={track !== null ? `${track.artist} · ${track.album}` : undefined}
      tokens={tokens}
      bottomInset={bottomInset}
      onClose={onClose}
    >
      {track !== null ? (
        <View className="p-4" style={{ gap: 4 }}>
          <RowPressable
            accessibilityRole="button"
            haptic="light"
            onPress={() => {
              onPlayNext(track);
              onClose();
            }}
            className="min-h-[52px] flex-row items-center rounded-2xl px-4"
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
            className="min-h-[52px] flex-row items-center rounded-2xl px-4"
          >
            <View className="flex-row items-center" style={{ gap: 14 }}>
              <ListPlus size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
              <Text className="font-grace-medium text-sm text-ink">Add to queue</Text>
            </View>
          </RowPressable>

          <RowPressable
            accessibilityRole="button"
            haptic="light"
            onPress={() => {
              onToggleFavorite(track);
              onClose();
            }}
            className="min-h-[52px] flex-row items-center rounded-2xl px-4"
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
            className="min-h-[52px] flex-row items-center rounded-2xl px-4"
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
            className="min-h-[52px] flex-row items-center rounded-2xl px-4"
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
            className="min-h-[52px] flex-row items-center rounded-2xl px-4"
          >
            <View className="flex-row items-center" style={{ gap: 14 }}>
              <Users size={18} color={tokens.inkSecondary} strokeWidth={1.9} />
              <Text className="font-grace-medium text-sm text-ink">Go to artist</Text>
            </View>
          </RowPressable>
        </View>
      ) : null}
    </BottomSheet>
  );
}

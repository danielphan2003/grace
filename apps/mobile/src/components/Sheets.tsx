import { formatDuration, type GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import type { ReplayGainMode } from "@grace/mobile-audio-native";
import { Disc3, Heart, ListEnd, ListPlus, Moon, Users, X } from "lucide-react-native";
import { FlatList, Modal, Pressable, Text, View } from "react-native";

import type { MobileSleepTimerMode } from "../runtime/MobileGraceStore.ts";
import { CoverArt } from "./CoverArt.tsx";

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
            borderTopColor: tokens.borderStrong,
            borderTopWidth: 1,
            paddingBottom: Math.max(bottomInset, 16),
          }}
          className="max-h-[76%] rounded-t-3xl bg-elevated"
        >
          <View className="items-center pt-2.5 pb-1">
            <View className="h-1 w-9 rounded-full bg-edge-strong" />
          </View>
          <View
            style={{ borderBottomColor: tokens.border, borderBottomWidth: 1 }}
            className="flex-row items-center justify-between px-4 py-2.5"
          >
            <View className="min-w-0 flex-1 pr-2">
              <Text numberOfLines={1} className="text-[15px] font-semibold text-ink">
                {title}
              </Text>
              {subtitle !== undefined ? (
                <Text numberOfLines={1} className="mt-0.5 text-xs text-ink-secondary">
                  {subtitle}
                </Text>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Close ${title}`}
              onPress={onClose}
              className="h-9 w-9 items-center justify-center rounded-full active:bg-hover"
            >
              <X size={18} color={tokens.inkMuted} strokeWidth={1.9} />
            </Pressable>
          </View>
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
  readonly serverUrl: string;
  readonly authToken: string;
  readonly tokens: GraceThemeTokens;
  readonly bottomInset: number;
  readonly onSelectIndex: (index: number) => void;
  readonly onClose: () => void;
}

export function QueueSheet({
  visible,
  queue,
  currentIndex,
  serverUrl,
  authToken,
  tokens,
  bottomInset,
  onSelectIndex,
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
        contentContainerStyle={{ padding: 10 }}
        ListEmptyComponent={
          <View className="items-center py-8">
            <Text className="text-sm text-ink-secondary">Queue is empty.</Text>
          </View>
        }
        renderItem={({ item, index }) => {
          const active = index === currentIndex;
          return (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                onSelectIndex(index);
                onClose();
              }}
              className={
                active
                  ? "min-h-[54px] flex-row items-center rounded-xl bg-hover px-2.5 py-1.5"
                  : "min-h-[54px] flex-row items-center rounded-xl px-2.5 py-1.5 active:bg-hover"
              }
              style={{ gap: 10 }}
            >
              <View
                style={{ borderColor: tokens.border, borderWidth: 1 }}
                className="h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-surface"
              >
                <CoverArt
                  serverUrl={serverUrl}
                  authToken={authToken}
                  coverHash={item.coverHash}
                  seedText={item.album || item.title}
                  size={40}
                  monogramClassName="text-xs"
                />
              </View>
              <View className="min-w-0 flex-1">
                <Text
                  numberOfLines={1}
                  className={
                    active
                      ? "text-[13.5px] font-semibold text-accent"
                      : "text-[13.5px] font-medium text-ink"
                  }
                >
                  {item.title}
                </Text>
                <Text numberOfLines={1} className="text-xs text-ink-secondary">
                  {item.artist}
                </Text>
              </View>
              <Text className="text-xs text-ink-muted">{formatDuration(item.durationMs)}</Text>
            </Pressable>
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
      <View className="p-4" style={{ gap: 18 }}>
        <View>
          <Text className="text-[13px] font-medium text-ink">ReplayGain loudness</Text>
          <View className="mt-2.5 flex-row rounded-xl bg-surface p-1" style={{ gap: 4 }}>
            {(
              [
                { id: "album", label: "Album" },
                { id: "track", label: "Track" },
                { id: "off", label: "Off" },
              ] as const
            ).map((opt) => {
              const active = replayGainMode === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  onPress={() => onSetReplayGainMode(opt.id)}
                  style={
                    active
                      ? { borderColor: tokens.borderStrong, borderWidth: 1 }
                      : { borderColor: "transparent", borderWidth: 1 }
                  }
                  className={
                    active
                      ? "h-10 flex-1 items-center justify-center rounded-lg bg-card"
                      : "h-10 flex-1 items-center justify-center rounded-lg"
                  }
                >
                  <Text
                    className={
                      active
                        ? "text-xs font-semibold text-ink"
                        : "text-xs font-medium text-ink-secondary"
                    }
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View>
          <Text className="text-[13px] font-medium text-ink">Network profile</Text>
          <View className="mt-2.5 flex-row rounded-xl bg-surface p-1" style={{ gap: 4 }}>
            {(
              [
                { id: "lan-wifi", label: "Wi-Fi (Lossless)" },
                { id: "cellular", label: "Cellular (Opus 320)" },
              ] as const
            ).map((opt) => {
              const active = network === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  onPress={() => onSetNetworkProfile(opt.id)}
                  style={
                    active
                      ? { borderColor: tokens.borderStrong, borderWidth: 1 }
                      : { borderColor: "transparent", borderWidth: 1 }
                  }
                  className={
                    active
                      ? "h-10 flex-1 items-center justify-center rounded-lg bg-card"
                      : "h-10 flex-1 items-center justify-center rounded-lg"
                  }
                >
                  <Text
                    className={
                      active
                        ? "text-xs font-semibold text-ink"
                        : "text-xs font-medium text-ink-secondary"
                    }
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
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
      <View className="p-3" style={{ gap: 4 }}>
        {options.map((opt) => (
          <Pressable
            key={opt.label}
            accessibilityRole="button"
            onPress={() => {
              onSelect(opt.value);
              onClose();
            }}
            className="h-12 flex-row items-center rounded-xl px-3.5 active:bg-hover"
            style={{ gap: 10 }}
          >
            <Moon size={16} color={tokens.inkSecondary} strokeWidth={1.9} />
            <Text className="text-[14px] font-medium text-ink">{opt.label}</Text>
          </Pressable>
        ))}
      </View>
    </BottomSheet>
  );
}

export interface TrackActionSheetProps {
  readonly track: Track | null;
  readonly isFavorite: boolean;
  readonly tokens: GraceThemeTokens;
  readonly bottomInset: number;
  readonly onClose: () => void;
  readonly onPlayNext: (track: Track) => void;
  readonly onAddToQueue: (track: Track) => void;
  readonly onToggleFavorite: (track: Track) => void;
  readonly onViewAlbum: (track: Track) => void;
  readonly onViewArtist: (track: Track) => void;
}

export function TrackActionSheet({
  track,
  isFavorite,
  tokens,
  bottomInset,
  onClose,
  onPlayNext,
  onAddToQueue,
  onToggleFavorite,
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
        <View className="p-3" style={{ gap: 4 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              onPlayNext(track);
              onClose();
            }}
            className="h-12 flex-row items-center rounded-xl px-3.5 active:bg-hover"
            style={{ gap: 12 }}
          >
            <ListEnd size={17} color={tokens.inkSecondary} strokeWidth={1.9} />
            <Text className="text-[14px] font-medium text-ink">Play next</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => {
              onAddToQueue(track);
              onClose();
            }}
            className="h-12 flex-row items-center rounded-xl px-3.5 active:bg-hover"
            style={{ gap: 12 }}
          >
            <ListPlus size={17} color={tokens.inkSecondary} strokeWidth={1.9} />
            <Text className="text-[14px] font-medium text-ink">Add to queue</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => {
              onToggleFavorite(track);
              onClose();
            }}
            className="h-12 flex-row items-center rounded-xl px-3.5 active:bg-hover"
            style={{ gap: 12 }}
          >
            <Heart
              size={17}
              color={isFavorite ? tokens.accent : tokens.inkSecondary}
              fill={isFavorite ? tokens.accent : "none"}
              strokeWidth={1.9}
            />
            <Text className="text-[14px] font-medium text-ink">
              {isFavorite ? "Remove from favorites" : "Add to favorites"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => {
              onViewAlbum(track);
              onClose();
            }}
            className="h-12 flex-row items-center rounded-xl px-3.5 active:bg-hover"
            style={{ gap: 12 }}
          >
            <Disc3 size={17} color={tokens.inkSecondary} strokeWidth={1.9} />
            <Text className="text-[14px] font-medium text-ink">Go to album</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            onPress={() => {
              onViewArtist(track);
              onClose();
            }}
            className="h-12 flex-row items-center rounded-xl px-3.5 active:bg-hover"
            style={{ gap: 12 }}
          >
            <Users size={17} color={tokens.inkSecondary} strokeWidth={1.9} />
            <Text className="text-[14px] font-medium text-ink">Go to artist</Text>
          </Pressable>
        </View>
      ) : null}
    </BottomSheet>
  );
}

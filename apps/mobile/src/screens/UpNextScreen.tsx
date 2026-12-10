import { foldSearchText, formatDuration, type GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Repeat,
  Repeat1,
  Search,
  Shuffle,
  Trash2,
  X,
} from "lucide-react-native";
import { memo, useState } from "react";
import { FlatList, Pressable, Text, TextInput, View } from "react-native";

import { CoverArt } from "../components/CoverArt.tsx";
import { EqualizerBars } from "../components/EqualizerBars.tsx";
import { IconPressable } from "../components/IconPressable.tsx";
import { RowPressable } from "../components/RowPressable.tsx";
import { selection, tickLight } from "../lib/haptics.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { useGraceApp } from "../navigation/GraceAppContext.tsx";

const UP_NEXT_ROW_HEIGHT = 62;

const formatTotalQueueDuration = (totalMs: number): string => {
  const totalSec = Math.max(0, Math.floor(totalMs / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}h ${String(mins).padStart(2, "0")}m`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
};

interface UpNextRowProps {
  readonly track: Track;
  readonly originalIndex: number;
  readonly active: boolean;
  readonly isPlaying: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly serverUrl: string;
  readonly authToken: string;
  readonly tokens: GraceThemeTokens;
  readonly onSelect: (index: number) => void;
  readonly onMoveUp: (index: number) => void;
  readonly onMoveDown: (index: number) => void;
  readonly onRemove: (index: number) => void;
}

const UpNextRow = memo(function UpNextRow({
  track,
  originalIndex,
  active,
  isPlaying,
  canMoveUp,
  canMoveDown,
  serverUrl,
  authToken,
  tokens,
  onSelect,
  onMoveUp,
  onMoveDown,
  onRemove,
}: UpNextRowProps) {
  return (
    <View
      style={{
        height: UP_NEXT_ROW_HEIGHT,
        paddingVertical: 1,
      }}
    >
      <View
        style={{ backgroundColor: active ? tokens.card : "transparent" }}
        className="h-[60px] flex-row items-center rounded-2xl"
      >
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel={`Play ${track.title} from queue`}
          haptic="light"
          onPress={() => onSelect(originalIndex)}
          className="h-[60px] flex-1 flex-row items-center rounded-2xl px-3 py-1.5"
        >
          <View className="flex-1 flex-row items-center" style={{ gap: 12 }}>
            <View className="h-11 w-11 shrink-0 overflow-hidden rounded-xl">
              <CoverArt
                serverUrl={serverUrl}
                authToken={authToken}
                coverHash={track.coverHash}
                seedText={track.album || track.title}
                size={44}
                monogramClassName="text-xs"
              />
            </View>
            <View className="min-w-0 flex-1">
              <View className="flex-row items-center" style={{ gap: 6 }}>
                {active ? (
                  isPlaying ? (
                    <EqualizerBars
                      isPlaying={true}
                      color={tokens.accent}
                      height={10}
                      barWidth={1.8}
                    />
                  ) : (
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 999,
                        backgroundColor: tokens.accent,
                      }}
                    />
                  )
                ) : null}
                <Text
                  numberOfLines={1}
                  style={{ color: active ? tokens.accent : tokens.ink }}
                  className={
                    active
                      ? "min-w-0 flex-1 font-grace-bold text-sm tracking-tight"
                      : "min-w-0 flex-1 font-grace-medium text-sm tracking-tight"
                  }
                >
                  {track.title}
                </Text>
              </View>
              <View className="mt-0.5 flex-row items-center" style={{ gap: 6 }}>
                <Text
                  numberOfLines={1}
                  style={{ color: tokens.inkSecondary }}
                  className="font-grace shrink text-xs"
                >
                  {track.artist}
                </Text>
                <Text
                  style={[TABULAR_NUMS_STYLE, { color: tokens.inkMuted }]}
                  className="font-grace text-xs"
                >
                  · {formatDuration(track.durationMs)}
                </Text>
              </View>
            </View>
          </View>
        </RowPressable>

        {/* Lightweight Pressable controls (zero per-row Reanimated shared values on 200+ song queues) */}
        <View className="flex-row items-center pr-1">
          {canMoveUp ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Move ${track.title} up`}
              android_ripple={undefined}
              onPress={() => {
                selection();
                onMoveUp(originalIndex);
              }}
              className="h-10 w-8 items-center justify-center active:opacity-50"
            >
              <ArrowUp size={15} color={tokens.inkMuted} strokeWidth={1.9} />
            </Pressable>
          ) : null}
          {canMoveDown ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Move ${track.title} down`}
              android_ripple={undefined}
              onPress={() => {
                selection();
                onMoveDown(originalIndex);
              }}
              className="h-10 w-8 items-center justify-center active:opacity-50"
            >
              <ArrowDown size={15} color={tokens.inkMuted} strokeWidth={1.9} />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Remove ${track.title} from queue`}
            android_ripple={undefined}
            onPress={() => {
              tickLight();
              onRemove(originalIndex);
            }}
            className="h-11 w-9 items-center justify-center active:opacity-50"
          >
            <Trash2 size={15} color={tokens.inkMuted} strokeWidth={1.9} />
          </Pressable>
        </View>
      </View>
    </View>
  );
});

export interface UpNextScreenProps {
  readonly onClose: () => void;
  readonly panelTokens?: GraceThemeTokens;
}

export function UpNextScreen({ onClose, panelTokens }: UpNextScreenProps) {
  const { controller, state, tokens: appTokens, insets } = useGraceApp();
  const tokens = panelTokens ?? appTokens;
  const [filterText, setFilterText] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);

  const queue = state.queue.length > 0 ? state.queue : state.tracks;
  const isPlaying = state.playback.state === "playing";
  const totalMs = queue.reduce((sum, item) => sum + item.durationMs, 0);
  const currentPos = state.currentIndex >= 0 ? state.currentIndex + 1 : 0;

  const foldedQuery = foldSearchText(filterText);
  const indexedQueue = queue.map((track, originalIndex) => ({ track, originalIndex }));
  const filteredQueue =
    foldedQuery.length === 0
      ? indexedQueue
      : indexedQueue.filter(
          ({ track }) =>
            foldSearchText(track.title).includes(foldedQuery) ||
            foldSearchText(track.artist).includes(foldedQuery) ||
            foldSearchText(track.album).includes(foldedQuery),
        );

  const handleSelect = (originalIndex: number) => {
    controller.jumpToQueueIndex(originalIndex);
    onClose();
  };

  const handleMoveUp = (originalIndex: number) => {
    void controller.moveQueueItem(originalIndex, originalIndex - 1);
  };

  const handleMoveDown = (originalIndex: number) => {
    void controller.moveQueueItem(originalIndex, originalIndex + 1);
  };

  const handleRemove = (originalIndex: number) => {
    void controller.removeQueueItem(originalIndex);
  };

  return (
    <View style={{ flex: 1, paddingTop: insets.top, backgroundColor: tokens.canvas }}>
      {/* Header */}
      <View className="shrink-0 px-4 pt-1 pb-2">
        <View className="h-12 flex-row items-center justify-between">
          <View className="min-w-0 flex-1 flex-row items-center">
            <IconPressable
              accessibilityRole="button"
              accessibilityLabel="Back"
              haptic="light"
              onPress={onClose}
              className="-ml-2 h-11 w-11 items-center justify-center"
            >
              <ArrowLeft size={21} color={tokens.ink} strokeWidth={2} />
            </IconPressable>
            <View className="ml-1 min-w-0 flex-1">
              <Text
                numberOfLines={1}
                style={{ color: tokens.ink }}
                className="font-grace-bold text-headline"
              >
                Up next
              </Text>
              <Text
                numberOfLines={1}
                style={[TABULAR_NUMS_STYLE, { color: tokens.inkSecondary }]}
                className="font-grace text-xs"
              >
                {queue.length > 0
                  ? `${currentPos > 0 ? `${currentPos} of ` : ""}${queue.length} · ${formatTotalQueueDuration(totalMs)}`
                  : "Queue is empty"}
              </Text>
            </View>
          </View>

          <View className="flex-row items-center" style={{ gap: 2 }}>
            <IconPressable
              accessibilityRole="button"
              accessibilityLabel="Filter queue"
              haptic="light"
              onPress={() => {
                setFilterOpen((prev) => {
                  if (prev) setFilterText("");
                  return !prev;
                });
              }}
              className="h-11 w-11 items-center justify-center"
            >
              <Search
                size={19}
                color={filterOpen ? tokens.accent : tokens.inkSecondary}
                strokeWidth={1.9}
              />
            </IconPressable>
            <IconPressable
              accessibilityRole="button"
              accessibilityLabel={state.shuffle ? "Disable shuffle" : "Enable shuffle"}
              haptic="selection"
              onPress={() => controller.toggleShuffle()}
              className="h-11 w-11 items-center justify-center"
            >
              <Shuffle
                size={19}
                color={state.shuffle ? tokens.accent : tokens.inkSecondary}
                strokeWidth={1.9}
              />
            </IconPressable>
            <IconPressable
              accessibilityRole="button"
              accessibilityLabel={`Repeat: ${state.repeatMode}`}
              haptic="selection"
              onPress={() => controller.cycleRepeatMode()}
              className="h-11 w-11 items-center justify-center"
            >
              {state.repeatMode === "one" ? (
                <Repeat1 size={19} color={tokens.accent} strokeWidth={1.9} />
              ) : (
                <Repeat
                  size={19}
                  color={state.repeatMode !== "off" ? tokens.accent : tokens.inkSecondary}
                  strokeWidth={1.9}
                />
              )}
            </IconPressable>
          </View>
        </View>

        {filterOpen ? (
          <View
            style={{ backgroundColor: tokens.card }}
            className="mt-2 h-11 flex-row items-center rounded-full px-3.5"
          >
            <Search size={16} color={tokens.inkMuted} strokeWidth={1.9} />
            <TextInput
              value={filterText}
              onChangeText={setFilterText}
              placeholder="Filter queue..."
              placeholderTextColor={tokens.inkMuted}
              selectionColor={tokens.accent}
              autoFocus
              style={{ color: tokens.ink, fontFamily: "DMSans_400Regular" }}
              className="ml-2.5 flex-1 text-sm"
            />
            {filterText.length > 0 ? (
              <IconPressable
                accessibilityRole="button"
                accessibilityLabel="Clear filter"
                haptic="light"
                onPress={() => setFilterText("")}
                className="h-8 w-8 items-center justify-center"
              >
                <X size={15} color={tokens.inkMuted} />
              </IconPressable>
            ) : null}
          </View>
        ) : null}
      </View>

      <FlatList
        data={filteredQueue}
        keyExtractor={({ track, originalIndex }) => `${track.id}-${originalIndex}`}
        getItemLayout={(_data, index) => ({
          length: UP_NEXT_ROW_HEIGHT,
          offset: UP_NEXT_ROW_HEIGHT * index,
          index,
        })}
        initialNumToRender={14}
        maxToRenderPerBatch={8}
        windowSize={5}
        removeClippedSubviews
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: 12,
          paddingTop: 4,
          paddingBottom: Math.max(insets.bottom, 20) + 16,
        }}
        ListEmptyComponent={
          <View className="items-center py-16">
            <Text style={{ color: tokens.inkSecondary }} className="font-grace text-sm">
              {filterText.length > 0 ? "No matching songs in queue." : "Queue is empty."}
            </Text>
          </View>
        }
        renderItem={({ item: { track, originalIndex } }) => {
          const active = originalIndex === state.currentIndex;
          const canReorder = foldedQuery.length === 0;
          return (
            <UpNextRow
              track={track}
              originalIndex={originalIndex}
              active={active}
              isPlaying={isPlaying}
              canMoveUp={canReorder && originalIndex > 0}
              canMoveDown={canReorder && originalIndex < queue.length - 1}
              serverUrl={state.serverUrl}
              authToken={state.authToken}
              tokens={tokens}
              onSelect={handleSelect}
              onMoveUp={handleMoveUp}
              onMoveDown={handleMoveDown}
              onRemove={handleRemove}
            />
          );
        }}
      />
    </View>
  );
}

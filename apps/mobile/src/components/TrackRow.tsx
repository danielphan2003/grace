import { formatDuration, type GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { Heart, MoreVertical, Pin } from "lucide-react-native";
import { memo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { cn } from "../lib/cn.ts";
import { tickLight } from "../lib/haptics.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { CoverArt } from "./CoverArt.tsx";
import { EqualizerBars } from "./EqualizerBars.tsx";
import { RowPressable } from "./RowPressable.tsx";

export const TRACK_ROW_HEIGHT = 64;

export interface TrackRowProps {
  readonly track: Track;
  readonly serverUrl: string;
  readonly authToken: string;
  readonly tokens: GraceThemeTokens;
  readonly isActive: boolean;
  readonly isPlaying: boolean;
  readonly isFavorite: boolean;
  readonly isPinned?: boolean;
  readonly onPress: () => void;
  readonly onOpenActions: () => void;
}

export const TrackRow = memo(function TrackRow({
  track,
  serverUrl,
  authToken,
  tokens,
  isActive,
  isPlaying,
  isFavorite,
  isPinned = false,
  onPress,
  onOpenActions,
}: TrackRowProps) {
  return (
    <View
      style={{ height: TRACK_ROW_HEIGHT }}
      className={cn("w-full flex-row items-center", isActive ? "bg-active" : "bg-transparent")}
    >
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={`Play ${track.title} by ${track.artist}`}
        haptic="light"
        onPress={onPress}
        className="h-full flex-1 flex-row items-center pl-4 pr-1"
      >
        <View className="flex-1 flex-row items-center" style={{ gap: 13 }}>
          <View
            style={{
              width: 46,
              height: 46,
              borderRadius: 10,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: tokens.border,
            }}
            className="shrink-0 overflow-hidden bg-grouped-card"
          >
            <CoverArt
              serverUrl={serverUrl}
              authToken={authToken}
              coverHash={track.coverHash}
              seedText={track.album || track.title}
              size={46}
              monogramClassName="text-sm"
            />
          </View>

          <View className="min-w-0 flex-1">
            <View className="flex-row items-center" style={{ gap: 7 }}>
              {isActive ? (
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
                className={cn(
                  "min-w-0 flex-1 text-[15px] tracking-tight",
                  isActive ? "font-grace-bold text-accent" : "font-grace-medium text-ink",
                )}
              >
                {track.title}
              </Text>
            </View>
            <View className="mt-0.5 flex-row items-center" style={{ gap: 6 }}>
              <Text numberOfLines={1} className="font-grace shrink text-xs text-ink-secondary">
                {track.artist}
              </Text>
              <Text
                style={TABULAR_NUMS_STYLE}
                className="font-grace shrink-0 text-xs text-ink-muted"
              >
                {formatDuration(track.durationMs)}
              </Text>
              {isPinned ? <Pin size={10} color={tokens.accent} strokeWidth={2.2} /> : null}
              {isFavorite ? <Heart size={10} color={tokens.accent} fill={tokens.accent} /> : null}
            </View>
          </View>
        </View>
      </RowPressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`More actions for ${track.title}`}
        android_ripple={undefined}
        onPress={() => {
          tickLight();
          onOpenActions();
        }}
        className="mr-1 h-12 w-12 shrink-0 items-center justify-center active:opacity-50"
      >
        <MoreVertical size={18} color={tokens.inkMuted} strokeWidth={1.8} />
      </Pressable>
    </View>
  );
});

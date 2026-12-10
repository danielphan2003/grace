import { formatDuration, type GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { CheckCircle2, Heart, MoreVertical, Pin } from "lucide-react-native";
import { memo } from "react";
import { Pressable, Text, View } from "react-native";

import { cn } from "../lib/cn.ts";
import { tickLight } from "../lib/haptics.ts";
import { TABULAR_NUMS_STYLE } from "../lib/typography.ts";
import { CoverArt } from "./CoverArt.tsx";
import { EqualizerBars } from "./EqualizerBars.tsx";
import { RowPressable } from "./RowPressable.tsx";

export interface TrackRowProps {
  readonly track: Track;
  readonly serverUrl: string;
  readonly authToken: string;
  readonly tokens: GraceThemeTokens;
  readonly isActive: boolean;
  readonly isPlaying: boolean;
  readonly isFavorite: boolean;
  readonly isCached?: boolean;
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
  isCached = false,
  isPinned = false,
  onPress,
  onOpenActions,
}: TrackRowProps) {
  return (
    <View
      className={cn(
        "min-h-[60px] w-full flex-row items-center rounded-2xl",
        isActive ? "bg-grouped-card" : "bg-transparent",
      )}
    >
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={`Play ${track.title} by ${track.artist}`}
        haptic="light"
        onPress={onPress}
        className="min-h-[60px] flex-1 flex-row items-center rounded-2xl py-2 pl-4 pr-1"
      >
        <View className="flex-1 flex-row items-center" style={{ gap: 12 }}>
          <View className="h-11 w-11 shrink-0 overflow-hidden rounded-xl bg-grouped-card">
            <CoverArt
              serverUrl={serverUrl}
              authToken={authToken}
              coverHash={track.coverHash}
              seedText={track.album || track.title}
              size={44}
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
                  "min-w-0 flex-1 text-sm tracking-tight",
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
                · {formatDuration(track.durationMs)}
              </Text>
              {isPinned ? (
                <Pin size={11} color={tokens.accent} strokeWidth={2.2} />
              ) : isCached ? (
                <CheckCircle2 size={11} color={tokens.live} strokeWidth={2.2} />
              ) : null}
              {isFavorite ? <Heart size={11} color={tokens.accent} fill={tokens.accent} /> : null}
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
        <MoreVertical size={18} color={tokens.inkMuted} strokeWidth={1.9} />
      </Pressable>
    </View>
  );
});

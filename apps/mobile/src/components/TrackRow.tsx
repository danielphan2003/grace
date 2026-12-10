import { formatDuration, type GraceThemeTokens } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { Heart, MoreVertical, Pause } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";

import { cn } from "../lib/cn.ts";
import { CoverArt } from "./CoverArt.tsx";

export interface TrackRowProps {
  readonly track: Track;
  readonly serverUrl: string;
  readonly authToken: string;
  readonly tokens: GraceThemeTokens;
  readonly isActive: boolean;
  readonly isPlaying: boolean;
  readonly isFavorite: boolean;
  readonly onPress: () => void;
  readonly onOpenActions: () => void;
}

export function TrackRow({
  track,
  serverUrl,
  authToken,
  tokens,
  isActive,
  isPlaying,
  isFavorite,
  onPress,
  onOpenActions,
}: TrackRowProps) {
  return (
    <View
      className={cn(
        "min-h-[58px] w-full flex-row items-center rounded-xl pl-2 pr-0.5",
        isActive ? "bg-hover" : "bg-transparent",
      )}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Play ${track.title} by ${track.artist}`}
        onPress={onPress}
        className="min-h-[58px] flex-1 flex-row items-center py-1.5 active:opacity-80"
        style={{ gap: 12 }}
      >
        <View
          style={{ borderColor: tokens.border, borderWidth: 1 }}
          className="relative h-[42px] w-[42px] shrink-0 overflow-hidden rounded-lg bg-surface"
        >
          <CoverArt
            serverUrl={serverUrl}
            authToken={authToken}
            coverHash={track.coverHash}
            seedText={track.album || track.title}
            size={42}
            monogramClassName="text-sm"
          />

          {isActive ? (
            <View className="absolute inset-0 items-center justify-center bg-black/50">
              {isPlaying ? (
                <View className="flex-row items-end" style={{ gap: 2, height: 12 }}>
                  <View
                    style={{ width: 2, height: 6, borderRadius: 2, backgroundColor: "#ffffff" }}
                  />
                  <View
                    style={{ width: 2, height: 12, borderRadius: 2, backgroundColor: "#ffffff" }}
                  />
                  <View
                    style={{ width: 2, height: 8, borderRadius: 2, backgroundColor: "#ffffff" }}
                  />
                </View>
              ) : (
                <Pause size={14} color="#ffffff" fill="#ffffff" />
              )}
            </View>
          ) : null}
        </View>

        <View className="min-w-0 flex-1">
          <Text
            numberOfLines={1}
            className={cn(
              "text-[14px] tracking-tight",
              isActive ? "font-semibold text-accent" : "font-medium text-ink",
            )}
          >
            {track.title}
          </Text>
          <View className="mt-0.5 flex-row items-center" style={{ gap: 6 }}>
            <Text numberOfLines={1} className="shrink text-xs text-ink-secondary">
              {track.artist}
            </Text>
            <Text className="shrink-0 text-xs text-ink-muted">
              · {formatDuration(track.durationMs)}
            </Text>
            {isFavorite ? <Heart size={11} color={tokens.accent} fill={tokens.accent} /> : null}
          </View>
        </View>
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`More actions for ${track.title}`}
        onPress={onOpenActions}
        hitSlop={6}
        className="h-11 w-10 shrink-0 items-center justify-center rounded-full active:bg-hover"
      >
        <MoreVertical size={17} color={tokens.inkMuted} strokeWidth={1.85} />
      </Pressable>
    </View>
  );
}

import type { GraceThemeTokens } from "@grace/client-runtime";
import { StyleSheet, Text, View } from "react-native";

import { cn } from "../lib/cn.ts";
import type { AlbumSummary } from "../lib/library.ts";
import { CoverArt } from "./CoverArt.tsx";
import { EqualizerBars } from "./EqualizerBars.tsx";
import { RowPressable } from "./RowPressable.tsx";

export type { AlbumSummary };

export interface AlbumCardProps {
  readonly item: AlbumSummary;
  readonly serverUrl: string;
  readonly authToken: string;
  readonly tokens: GraceThemeTokens;
  readonly isActive: boolean;
  readonly isPlaying?: boolean;
  readonly onPress: () => void;
  readonly className?: string;
  readonly artSize?: number;
}

export function AlbumCard({
  item,
  serverUrl,
  authToken,
  tokens,
  isActive,
  isPlaying = true,
  onPress,
  className,
  artSize,
}: AlbumCardProps) {
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={`View album ${item.album} by ${item.artist}`}
      haptic="light"
      onPress={onPress}
      className={cn("shrink-0 pb-1", className)}
    >
      <View
        style={[
          artSize !== undefined ? { width: artSize, height: artSize } : undefined,
          {
            borderRadius: 14,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: tokens.border,
          },
        ]}
        className={cn(
          "relative overflow-hidden bg-grouped-card",
          artSize === undefined ? "aspect-square w-full" : undefined,
        )}
      >
        <CoverArt
          serverUrl={serverUrl}
          authToken={authToken}
          coverHash={item.coverHash}
          seedText={item.album}
          monogramClassName="text-3xl"
        />
      </View>

      <View className="mt-2.5 flex-row items-center" style={{ gap: 6 }}>
        {isActive ? (
          isPlaying ? (
            <EqualizerBars isPlaying={true} color={tokens.accent} height={10} barWidth={1.75} />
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
            "min-w-0 flex-1 font-grace-medium text-sm tracking-tight",
            isActive ? "text-accent" : "text-ink",
          )}
        >
          {item.album}
        </Text>
      </View>
      <Text numberOfLines={1} className="font-grace mt-0.5 text-xs text-ink-secondary">
        {item.artist}
      </Text>
    </RowPressable>
  );
}

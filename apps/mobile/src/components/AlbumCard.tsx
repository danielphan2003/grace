import type { GraceThemeTokens } from "@grace/client-runtime";
import { Text, View } from "react-native";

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
      className={cn("shrink-0 rounded-xl px-0.5 pb-1", className)}
    >
      <View
        style={
          artSize !== undefined
            ? {
                width: artSize,
                height: artSize,
                ...(isActive ? { borderColor: tokens.accent, borderWidth: 2 } : {}),
              }
            : isActive
              ? { borderColor: tokens.accent, borderWidth: 2 }
              : undefined
        }
        className={cn(
          "relative overflow-hidden rounded-2xl bg-grouped-card",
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

        {isActive ? (
          <View
            pointerEvents="none"
            className="absolute right-2 bottom-2 h-7 w-7 items-center justify-center rounded-full bg-black/70"
          >
            <EqualizerBars isPlaying={isPlaying} color={tokens.accent} height={12} barWidth={2} />
          </View>
        ) : null}
      </View>

      <Text
        numberOfLines={1}
        className={cn(
          "mt-2 font-grace-medium text-sm tracking-tight",
          isActive ? "text-accent" : "text-ink",
        )}
      >
        {item.album}
      </Text>
      <Text numberOfLines={1} className="mt-0.5 text-xs text-ink-secondary">
        {item.artist}
      </Text>
    </RowPressable>
  );
}

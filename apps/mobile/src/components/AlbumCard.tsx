import type { GraceThemeTokens } from "@grace/client-runtime";
import { Pressable, Text, View } from "react-native";

import { cn } from "../lib/cn.ts";
import { CoverArt } from "./CoverArt.tsx";

export interface AlbumSummary {
  readonly key: string;
  readonly album: string;
  readonly artist: string;
  readonly coverHash?: string | undefined;
  readonly trackCount: number;
}

export interface AlbumCardProps {
  readonly item: AlbumSummary;
  readonly serverUrl: string;
  readonly authToken: string;
  readonly tokens: GraceThemeTokens;
  readonly isActive: boolean;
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
  onPress,
  className,
  artSize,
}: AlbumCardProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`View album ${item.album} by ${item.artist}`}
      onPress={onPress}
      className={cn("shrink-0 rounded-2xl p-1.5 active:opacity-80", className)}
    >
      <View
        style={
          artSize !== undefined
            ? {
                width: artSize,
                height: artSize,
                borderColor: isActive ? tokens.accent : tokens.border,
                borderWidth: isActive ? 2 : 1,
              }
            : {
                borderColor: isActive ? tokens.accent : tokens.border,
                borderWidth: isActive ? 2 : 1,
              }
        }
        className={cn(
          "relative overflow-hidden rounded-xl bg-surface",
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
            className="absolute right-2 bottom-2 h-7 w-7 flex-row items-end justify-center rounded-full bg-black/70 pb-2"
            style={{ gap: 2 }}
          >
            <View
              style={{
                width: 2,
                height: 6,
                borderRadius: 2,
                backgroundColor: tokens.accent,
              }}
            />
            <View
              style={{
                width: 2,
                height: 11,
                borderRadius: 2,
                backgroundColor: tokens.accent,
              }}
            />
            <View
              style={{
                width: 2,
                height: 8,
                borderRadius: 2,
                backgroundColor: tokens.accent,
              }}
            />
          </View>
        ) : null}
      </View>

      <Text numberOfLines={1} className="mt-2 text-[13.5px] font-semibold tracking-tight text-ink">
        {item.album}
      </Text>
      <Text numberOfLines={1} className="mt-0.5 text-xs text-ink-secondary">
        {item.artist}
      </Text>
    </Pressable>
  );
}

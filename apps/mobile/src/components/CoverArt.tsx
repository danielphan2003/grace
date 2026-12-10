import { coverGradientPalette, coverMonogram } from "@grace/client-runtime";
import { Image } from "expo-image";
import { useState } from "react";
import { Text, View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

import { cn } from "../lib/cn.ts";

export interface CoverArtProps {
  readonly serverUrl: string;
  readonly authToken: string;
  readonly coverHash?: string | undefined;
  readonly seedText: string;
  readonly size?: number;
  readonly monogramClassName?: string;
  readonly className?: string;
}

export const buildCoverUri = (serverUrl: string, coverHash?: string): string | null => {
  if (coverHash === undefined || coverHash.length === 0) return null;
  const base = serverUrl.trim().replace(/\/+$/u, "");
  if (base.length === 0) return null;
  return `${base}/api/covers/${encodeURIComponent(coverHash)}`;
};

export const buildAuthHeaders = (authToken: string): Record<string, string> | undefined => {
  const trimmed = authToken.trim();
  return trimmed.length > 0 ? { Authorization: `Bearer ${trimmed}` } : undefined;
};

export function CoverArt({
  serverUrl,
  authToken,
  coverHash,
  seedText,
  size,
  monogramClassName,
  className,
}: CoverArtProps) {
  const errorKey = `${coverHash ?? ""}:${authToken}`;
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const uri = buildCoverUri(serverUrl, coverHash);
  const headers = buildAuthHeaders(authToken);
  const showImage = uri !== null && failedKey !== errorKey;

  const sizeStyle = size !== undefined ? { width: size, height: size } : undefined;

  if (showImage) {
    return (
      <Image
        source={headers !== undefined ? { uri, headers } : { uri }}
        contentFit="cover"
        cachePolicy="memory-disk"
        transition={180}
        onError={() => setFailedKey(errorKey)}
        style={[{ width: "100%", height: "100%" }, sizeStyle]}
        {...(className !== undefined ? { className } : {})}
      />
    );
  }

  const palette = coverGradientPalette(seedText);
  const gradId = `grace-cover-${palette.hue}-${seedText.length}`;

  return (
    <View
      style={sizeStyle}
      className={cn(
        "relative h-full w-full items-center justify-center overflow-hidden",
        className,
      )}
    >
      <Svg
        width="100%"
        height="100%"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
      >
        <Defs>
          <LinearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <Stop offset="0%" stopColor={palette.startHex} />
            <Stop offset="100%" stopColor={palette.endHex} />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100" height="100" fill={`url(#${gradId})`} />
      </Svg>
      <Text
        numberOfLines={1}
        className={cn(
          "font-grace-bold tracking-tight text-white/85",
          monogramClassName ?? "text-xl",
        )}
      >
        {coverMonogram(seedText)}
      </Text>
    </View>
  );
}

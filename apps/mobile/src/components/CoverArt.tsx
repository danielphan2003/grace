import { coverGradientPalette, coverMonogram } from "@grace/client-runtime";
import { Image, type ImageSource } from "expo-image";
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

const buildCoverUri = (serverUrl: string, coverHash?: string): string | null => {
  if (coverHash === undefined || coverHash.length === 0) return null;
  const base = serverUrl.trim().replace(/\/+$/u, "");
  if (base.length === 0) return null;
  return `${base}/api/covers/${encodeURIComponent(coverHash)}`;
};

// Referentially stable expo-image source cache so rapid re-renders and list recycling
// never allocate a fresh { uri, headers } object or trigger redundant bitmap decodes.
const STABLE_SOURCE_CACHE = new Map<string, ImageSource>();

const getStableCoverSource = (uri: string, authToken: string, coverHash?: string): ImageSource => {
  const trimmedToken = authToken.trim();
  const key = `${uri}|${trimmedToken}|${coverHash ?? ""}`;
  const cached = STABLE_SOURCE_CACHE.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const source: ImageSource = {
    uri,
    ...(trimmedToken.length > 0 ? { headers: { Authorization: `Bearer ${trimmedToken}` } } : {}),
    ...(coverHash !== undefined && coverHash.length > 0 ? { cacheKey: coverHash } : {}),
  };
  if (STABLE_SOURCE_CACHE.size > 400) {
    STABLE_SOURCE_CACHE.clear();
  }
  STABLE_SOURCE_CACHE.set(key, source);
  return source;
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
  const showImage = uri !== null && failedKey !== errorKey;
  const palette = coverGradientPalette(seedText);
  const sizeStyle = size !== undefined ? { width: size, height: size } : undefined;

  if (showImage) {
    const source = getStableCoverSource(uri, authToken, coverHash);
    return (
      <View
        style={[{ width: "100%", height: "100%", backgroundColor: palette.startHex }, sizeStyle]}
        className={cn("overflow-hidden", className)}
      >
        <Image
          source={source}
          recyclingKey={coverHash ?? uri}
          contentFit="cover"
          cachePolicy="memory-disk"
          priority="high"
          transition={0}
          onError={() => setFailedKey(errorKey)}
          style={{ width: "100%", height: "100%" }}
        />
      </View>
    );
  }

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

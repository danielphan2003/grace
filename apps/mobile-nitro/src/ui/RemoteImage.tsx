// @effect-diagnostics globalFetch:off -- loads authenticated Grace artwork bytes for native ImageLoader.
import { coverMonogram, hashCoverHue } from "@grace/client-runtime";
import { Image, Text, View } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";
import { platformFetch } from "../platform/globals.ts";
import { hslToHex } from "./theme.ts";

const loaders = new Map<string, ImageLoader>();
const MAX_LOADERS = 300;

function imageLoaderFor(url: string, authHeader: string | null): ImageLoader {
  const key = `${authHeader ?? ""}|${url}`;
  const cached = loaders.get(key);
  if (cached !== undefined) return cached;
  if (loaders.size >= MAX_LOADERS) {
    const first = loaders.keys().next().value;
    if (first !== undefined) {
      const evicted = loaders.get(first);
      evicted?.dispose();
      loaders.delete(first);
    }
  }
  const loader = new ImageLoader(
    async () => {
      const response = await platformFetch(
        url,
        authHeader ? { headers: { Authorization: authHeader } } : undefined,
      );
      if (!response.ok) throw new Error(`Image request failed (${response.status})`);
      return response.arrayBuffer();
    },
    { allowCaching: true },
  );
  loaders.set(key, loader);
  return loader;
}

export function RemoteImage({
  url,
  authHeader,
  seed,
  label,
  size,
  cornerRadius = 10,
  borderColor,
}: {
  readonly url: string | null;
  readonly authHeader: string | null;
  readonly seed: string;
  readonly label?: string;
  readonly size: number;
  readonly cornerRadius?: number;
  readonly borderColor?: string | undefined;
}) {
  const hue = hashCoverHue(seed);
  const bg = hslToHex(hue, 0.32, 0.24);
  const fg = hslToHex(hue, 0.52, 0.84);
  const monogram = coverMonogram(label ?? seed);

  if (url) {
    return (
      <View
        layout={{
          width: size,
          height: size,
          overflow: "hidden",
          ...(borderColor ? { borderWidth: 1 } : {}),
        }}
        style={{
          background: bg,
          cornerRadius,
          cornerCurve: "continuous",
          ...(borderColor ? { borderColor } : {}),
        }}
      >
        <Image
          image={imageLoaderFor(url, authHeader)}
          resizeMode="cover"
          layout={{ width: size, height: size }}
        />
      </View>
    );
  }

  return (
    <View
      layout={{
        width: size,
        height: size,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
        ...(borderColor ? { borderWidth: 1 } : {}),
      }}
      style={{
        background: bg,
        cornerRadius,
        cornerCurve: "continuous",
        ...(borderColor ? { borderColor } : {}),
      }}
    >
      <Text
        fontSize={Math.max(13, Math.round(size * 0.34))}
        fontWeight="bold"
        color={fg}
        textAlign="center"
      >
        {monogram}
      </Text>
    </View>
  );
}

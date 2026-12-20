// @effect-diagnostics globalFetch:off -- loads authenticated Grace artwork bytes for native ImageLoader.
import { Image, View, type ViewProps } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";
import { platformFetch } from "../platform/globals.ts";
import { gracePlatform } from "../platform/native.ts";

const remoteLoaders = new Map<string, ImageLoader>();
const generatedLoaders = new Map<string, ImageLoader>();
const qrLoaders = new Map<string, ImageLoader>();
let brandMarkLoader: ImageLoader | null = null;
const MAX_LOADERS = 260;

function evictOldest(cache: Map<string, ImageLoader>): void {
  if (cache.size < MAX_LOADERS) return;
  const first = cache.keys().next().value;
  if (first !== undefined) {
    cache.get(first)?.dispose();
    cache.delete(first);
  }
}

function remoteImageLoaderFor(url: string, authHeader: string | null): ImageLoader {
  const key = `${authHeader ?? ""}|${url}`;
  const cached = remoteLoaders.get(key);
  if (cached !== undefined) return cached;
  evictOldest(remoteLoaders);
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
  remoteLoaders.set(key, loader);
  return loader;
}

function generatedCoverLoaderFor(
  album: string,
  artist: string,
  title: string,
  sizePx: number,
): ImageLoader {
  const bucket = sizePx > 256 ? 512 : 256;
  const key = `${album}\0${artist}\0${album ? "" : title}\0${bucket}`;
  const cached = generatedLoaders.get(key);
  if (cached !== undefined) return cached;
  evictOldest(generatedLoaders);
  const loader = new ImageLoader(
    async () => gracePlatform().renderGeneratedCover(album, artist, title, bucket),
    { allowCaching: true },
  );
  generatedLoaders.set(key, loader);
  return loader;
}

export function getBrandMarkLoader(): ImageLoader {
  if (brandMarkLoader === null) {
    brandMarkLoader = new ImageLoader(async () => gracePlatform().renderBrandMark(256), {
      allowCaching: true,
    });
  }
  return brandMarkLoader;
}

export function getQrCodeLoader(content: string): ImageLoader {
  const cached = qrLoaders.get(content);
  if (cached !== undefined) return cached;
  if (qrLoaders.size > 16) {
    const first = qrLoaders.keys().next().value;
    if (first !== undefined) {
      qrLoaders.get(first)?.dispose();
      qrLoaders.delete(first);
    }
  }
  const loader = new ImageLoader(async () => gracePlatform().renderQrCode(content, 440), {
    allowCaching: true,
  });
  qrLoaders.set(content, loader);
  return loader;
}

/**
 * Exact Compose `Cover` component: displays network artwork when available
 * and renders the exact native CoverArt.kt print sleeve (HARBOR, PALM, TIDE)
 * as fallback or placeholder.
 */
export function RemoteImage({
  url,
  authHeader,
  album = "",
  artist = "",
  title = "",
  size,
  cornerRadius = 10,
  borderColor,
  shadowColor,
  layout,
  style,
}: {
  readonly url: string | null;
  readonly authHeader: string | null;
  readonly seed?: string;
  readonly label?: string;
  readonly album?: string;
  readonly artist?: string;
  readonly title?: string;
  readonly size: number;
  readonly cornerRadius?: number;
  readonly borderColor?: string | undefined;
  readonly shadowColor?: string | undefined;
  readonly layout?: ViewProps["layout"];
  readonly style?: ViewProps["style"];
}) {
  const fallbackLoader = generatedCoverLoaderFor(album, artist, title, Math.round(size * 2.5));

  return (
    <View
      layout={{
        width: size,
        height: size,
        overflow: "hidden",
        ...(borderColor ? { borderWidth: 1 } : {}),
        ...layout,
      }}
      style={{
        cornerRadius,
        cornerCurve: "continuous",
        ...(borderColor ? { borderColor } : {}),
        ...(shadowColor
          ? {
              boxShadow: [
                {
                  offsetX: 0,
                  offsetY: 10,
                  blurRadius: 24,
                  spreadDistance: 0,
                  color: shadowColor,
                },
              ],
            }
          : {}),
        ...style,
      }}
    >
      <Image
        image={fallbackLoader}
        resizeMode="cover"
        layout={{ position: "absolute", top: 0, left: 0, width: size, height: size }}
      />
      {url ? (
        <Image
          image={remoteImageLoaderFor(url, authHeader)}
          resizeMode="cover"
          layout={{ position: "absolute", top: 0, left: 0, width: size, height: size }}
        />
      ) : null}
    </View>
  );
}

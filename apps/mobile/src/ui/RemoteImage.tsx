// @effect-diagnostics globalFetch:off -- loads authenticated Grace artwork bytes for native ImageLoader.
import { useEffect, useState } from "react";
import { Image, View, type ViewProps } from "nitro-ui-renderer";
import { ImageLoader, type Image as NativeImage } from "nitro-ui-renderer/hybrids";
import { gracePlatform } from "../platform/native.ts";
import {
  COVER_LOADER_POOL_OPTIONS,
  generatedCoverBucket,
  generatedLoaderPoolTier,
  RefCountedLoaderPool,
  remoteLoaderPoolTier,
  THUMBNAIL_LOADER_POOL_OPTIONS,
} from "./imageLoaderPool.ts";

const remoteLoaderPool = new RefCountedLoaderPool<ImageLoader>(THUMBNAIL_LOADER_POOL_OPTIONS);
const remoteCoverLoaderPool = new RefCountedLoaderPool<ImageLoader>(COVER_LOADER_POOL_OPTIONS);
const generatedLoaderPool = new RefCountedLoaderPool<ImageLoader>(THUMBNAIL_LOADER_POOL_OPTIONS);
const generatedCoverLoaderPool = new RefCountedLoaderPool<ImageLoader>(COVER_LOADER_POOL_OPTIONS);
const qrLoaderPool = new RefCountedLoaderPool<ImageLoader>({ maxIdle: 8 });
const blurLoaderPool = new RefCountedLoaderPool<ImageLoader>({ maxIdle: 16 });
const eagerImageCache = new WeakMap<ImageLoader, NativeImage>();
let brandMarkLoader: ImageLoader | null = null;

function useEagerImage(
  loader: ImageLoader | null,
  eager: boolean,
): NativeImage | ImageLoader | null {
  const cached = eager && loader !== null ? (eagerImageCache.get(loader) ?? null) : null;
  const [resolved, setResolved] = useState<{
    readonly loader: ImageLoader;
    readonly image: NativeImage;
  } | null>(null);

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- preloads off-screen carousel artwork into an in-memory Image so VisibleImageView paints during native translation
  useEffect(() => {
    if (!eager || loader === null) return;
    if (eagerImageCache.has(loader)) return;
    let cancelled = false;
    void loader
      .loadImage()
      .then((img) => {
        eagerImageCache.set(loader, img);
        if (!cancelled) {
          setResolved({ loader, image: img });
        }
      })
      .catch(() => {
        // Fallback artwork remains visible underneath if remote artwork fails to load.
      });
    return () => {
      cancelled = true;
    };
  }, [eager, loader]);

  if (!eager || loader === null) return loader;
  if (cached !== null) return cached;
  if (resolved !== null && resolved.loader === loader) return resolved.image;
  return loader;
}

function useManagedImageLoader(
  pool: RefCountedLoaderPool<ImageLoader>,
  key: string | null,
  factory: () => ImageLoader,
): ImageLoader | null {
  const entry = key !== null ? pool.getOrCreate(key, factory) : null;

  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- holds a native ImageLoader reference in the pool until unmount
  useEffect(() => {
    if (entry === null) return;
    pool.acquire(entry);
    return () => {
      pool.release(entry);
    };
  }, [pool, entry]);

  return entry?.value ?? null;
}

export function getBrandMarkLoader(): ImageLoader {
  if (brandMarkLoader === null) {
    brandMarkLoader = new ImageLoader(async () => gracePlatform().renderBrandMark(256), {
      allowCaching: true,
    });
  }
  return brandMarkLoader;
}

export function useQrCodeLoader(content: string | null): ImageLoader | null {
  return useManagedImageLoader(
    qrLoaderPool,
    content,
    () =>
      new ImageLoader(async () => gracePlatform().renderQrCode(content ?? "", 440), {
        allowCaching: true,
      }),
  );
}

export function useBlurredCoverLoader(
  key: string | null,
  load: () => Promise<ArrayBuffer>,
): ImageLoader | null {
  return useManagedImageLoader(
    blurLoaderPool,
    key,
    () => new ImageLoader(load, { allowCaching: true }),
  );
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
  eager = false,
  layout,
  style,
}: {
  readonly url: string | null;
  readonly authHeader: string | null;
  readonly album?: string;
  readonly artist?: string;
  readonly title?: string;
  readonly size: number;
  readonly cornerRadius?: number;
  readonly borderColor?: string | undefined;
  readonly shadowColor?: string | undefined;
  readonly eager?: boolean;
  readonly layout?: ViewProps["layout"];
  readonly style?: ViewProps["style"];
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showFallback = !url || failedUrl === url;
  const bucket = generatedCoverBucket(size);
  const generatedPool =
    generatedLoaderPoolTier(bucket) === "cover" ? generatedCoverLoaderPool : generatedLoaderPool;
  const fallbackKey = showFallback ? `${album}\0${artist}\0${album ? "" : title}\0${bucket}` : null;
  const fallbackLoader = useManagedImageLoader(
    generatedPool,
    fallbackKey,
    () =>
      new ImageLoader(
        async () => gracePlatform().renderGeneratedCover(album, artist, title, bucket),
        {
          allowCaching: true,
        },
      ),
  );

  const remotePool =
    remoteLoaderPoolTier(size) === "cover" ? remoteCoverLoaderPool : remoteLoaderPool;
  const remoteKey = url ? (url.startsWith("file://") ? url : `${authHeader ?? ""}|${url}`) : null;
  const remoteLoader = useManagedImageLoader(
    remotePool,
    remoteKey,
    () =>
      new ImageLoader(
        async () => {
          const targetUrl = url ?? "";
          try {
            if (targetUrl.startsWith("file://")) {
              return await gracePlatform().readLocalCover(targetUrl);
            }
            return await gracePlatform().fetchCoverBytes(targetUrl, authHeader ?? "");
          } catch (error) {
            setFailedUrl(targetUrl);
            throw error;
          }
        },
        { allowCaching: true },
      ),
  );

  const fallbackImage = useEagerImage(fallbackLoader, eager && showFallback);
  const remoteImage = useEagerImage(remoteLoader, eager);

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
      {showFallback && fallbackImage && fallbackKey ? (
        <Image
          image={fallbackImage}
          recyclingKey={fallbackKey}
          resizeMode="cover"
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        />
      ) : null}
      {remoteImage && url && !showFallback ? (
        <Image
          image={remoteImage}
          recyclingKey={url}
          resizeMode="cover"
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        />
      ) : null}
    </View>
  );
}

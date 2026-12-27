import type { EnvironmentId } from "@grace/client-runtime";
import { renderCoverArtSvg } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";
import {
  resolveCoverArtSrc,
  resolveDiscoveryCoverSrc,
  subscribeCoverUrls,
} from "../audio/webHost.ts";

const FALLBACK_SVG_CACHE_LIMIT = 500;
const fallbackSvgCache = new Map<string, string>();

export function fallbackCoverSrc(
  track: Pick<Track, "album" | "artist" | "title"> | undefined,
  compact = true,
): string {
  const input: { album: string; artist?: string; title?: string } = track ?? { album: "Grace" };
  const key = `${compact ? "" : "full\0"}${input.album}\0${input.artist ?? ""}\0${input.album ? "" : (input.title ?? "")}`;
  const cached = fallbackSvgCache.get(key);
  if (cached !== undefined) {
    fallbackSvgCache.delete(key);
    fallbackSvgCache.set(key, cached);
    return cached;
  }
  const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    renderCoverArtSvg({ ...input, compact }),
  )}`;
  if (fallbackSvgCache.size >= FALLBACK_SVG_CACHE_LIMIT) {
    const oldest = fallbackSvgCache.keys().next().value;
    if (oldest !== undefined) fallbackSvgCache.delete(oldest);
  }
  fallbackSvgCache.set(key, src);
  return src;
}

export function resolveCoverImage({
  track,
  hash,
  onDemandArtwork,
  failed,
  resolvedRemoteOrLocal,
  onDemandUrl,
  compact = true,
  defer = false,
}: {
  track: Pick<Track, "album" | "artist" | "title"> | undefined;
  hash: string | undefined;
  onDemandArtwork: string | undefined;
  failed: string | undefined;
  resolvedRemoteOrLocal: string | undefined;
  onDemandUrl: string | undefined;
  compact?: boolean;
  defer?: boolean;
}) {
  const coverKey = hash ?? onDemandArtwork;
  const original = Boolean(coverKey && coverKey !== failed);
  if (defer) return { src: undefined, original, coverKey };
  const fallback = () => fallbackCoverSrc(track, compact);
  const src =
    original && hash
      ? (resolvedRemoteOrLocal ?? fallback())
      : original && onDemandUrl
        ? onDemandUrl
        : fallback();
  return { src, original, coverKey };
}

export function DiscoveryCover({
  artworkUrl,
  envId,
  fallback = null,
}: {
  artworkUrl: string | undefined;
  envId: EnvironmentId | undefined;
  fallback?: ReactNode;
}) {
  const src = useSyncExternalStore(subscribeCoverUrls, () =>
    resolveDiscoveryCoverSrc(artworkUrl, envId),
  );
  if (!src) return <>{fallback}</>;
  return <img src={src} alt="" loading="lazy" />;
}

export function CoverArt({
  track,
  large = false,
  size,
  envId,
  defer = false,
}: {
  track?: Track | undefined;
  large?: boolean;
  size?: number;
  envId?: EnvironmentId;
  defer?: boolean;
}) {
  const [failed, setFailed] = useState<string>();
  const hash = track?.coverHash;
  const resolvedEnvId = envId ?? (track ? player.getTrackEnvironmentId(track.id) : undefined);
  const onDemandArtwork = track ? player.getSnapshot().onDemand[track.id]?.artworkUrl : undefined;
  const onDemandEnvId = resolvedEnvId ?? player.getEnvIdForCapability("acquisition") ?? undefined;
  const onDemandUrl = useSyncExternalStore(subscribeCoverUrls, () =>
    defer ? undefined : resolveDiscoveryCoverSrc(onDemandArtwork, onDemandEnvId),
  );
  const targetWidth = (size ?? (large ? 1024 : 46)) <= 96 ? 128 : large ? 1024 : 512;
  const resolvedRemoteOrLocal = useSyncExternalStore(subscribeCoverUrls, () =>
    defer ? undefined : resolveCoverArtSrc(hash, targetWidth, resolvedEnvId),
  );
  const resolvedThumb = useSyncExternalStore(subscribeCoverUrls, () =>
    !defer && large ? resolveCoverArtSrc(hash, 128, resolvedEnvId) : undefined,
  );
  const { src, original, coverKey } = resolveCoverImage({
    track,
    hash,
    onDemandArtwork,
    failed,
    resolvedRemoteOrLocal,
    onDemandUrl,
    compact: !large,
    defer,
  });
  const thumbFallback =
    large && original && resolvedThumb
      ? {
          backgroundImage: `url("${resolvedThumb}")`,
          backgroundSize: "contain",
          backgroundPosition: "center",
          backgroundRepeat: "no-repeat",
        }
      : undefined;
  return (
    <img
      className="grace-thumb"
      draggable={false}
      alt=""
      loading={large ? "eager" : "lazy"}
      fetchPriority={large ? "high" : undefined}
      decoding="async"
      style={defer ? undefined : thumbFallback}
      src={defer ? undefined : src}
      onError={!defer && original && coverKey ? () => setFailed(coverKey) : undefined}
    />
  );
}

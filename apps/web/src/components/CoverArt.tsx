import type { EnvironmentId } from "@grace/client-runtime";
import { coverArtHue, renderCoverArtSvg } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { useState, useSyncExternalStore } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";
import { resolveCoverArtSrc, subscribeCoverUrls } from "../audio/webHost.ts";

export function sky(seed: string, artist = "", title = "") {
  return coverArtHue(seed, artist, title);
}

export function CoverArt({
  track,
  large = false,
  size,
  envId,
}: {
  track?: Track | undefined;
  large?: boolean;
  size?: number;
  envId?: EnvironmentId;
}) {
  const [failed, setFailed] = useState<string>();
  const hash = track?.coverHash;
  const resolvedEnvId = envId ?? (track ? player.getTrackEnvironmentId(track.id) : undefined);
  const onDemandUrl = player.getOnDemandCoverUrl(track?.id);
  const targetWidth = (size ?? (large ? 1024 : 46)) <= 96 ? 128 : large ? 1024 : 512;
  const resolvedRemoteOrLocal = useSyncExternalStore(subscribeCoverUrls, () =>
    resolveCoverArtSrc(hash, targetWidth, resolvedEnvId),
  );
  const resolvedThumb = useSyncExternalStore(subscribeCoverUrls, () =>
    large ? resolveCoverArtSrc(hash, 128, resolvedEnvId) : undefined,
  );
  const coverKey = hash ?? onDemandUrl;
  const original = Boolean(coverKey && coverKey !== failed);
  const src =
    original && hash
      ? (resolvedRemoteOrLocal ??
        `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderCoverArtSvg(track ?? { album: "Grace" }))}`)
      : original && onDemandUrl
        ? onDemandUrl
        : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderCoverArtSvg(track ?? { album: "Grace" }))}`;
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
      style={thumbFallback}
      src={src}
      onError={original && coverKey ? () => setFailed(coverKey) : undefined}
    />
  );
}

import { coverArtHue, renderCoverArtSvg } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { useState } from "react";
import { gracePlayerStore as player } from "../audio/GracePlayerStore.ts";

export function sky(seed: string, artist = "", title = "") {
  return coverArtHue(seed, artist, title);
}

export function CoverArt({
  track,
  large = false,
  size,
}: {
  track?: Track | undefined;
  large?: boolean;
  size?: number;
}) {
  const [failed, setFailed] = useState<string>();
  const hash = track?.coverHash;
  const onDemandUrl = player.getOnDemandCoverUrl(track?.id);
  const targetWidth = (size ?? (large ? 1024 : 46)) <= 96 ? 128 : large ? 1024 : 512;
  const coverKey = hash ?? onDemandUrl;
  const original = Boolean(coverKey && coverKey !== failed);
  const src = original
    ? hash
      ? `/api/covers/${encodeURIComponent(hash)}?w=${targetWidth}`
      : onDemandUrl!
    : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderCoverArtSvg(track ?? { album: "Grace" }))}`;
  const thumbFallback =
    large && original && hash
      ? {
          backgroundImage: `url("/api/covers/${encodeURIComponent(hash)}?w=128")`,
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

import { coverArtHue, renderCoverArtSvg } from "@grace/client-runtime";
import type { Track } from "@grace/contracts";
import { useState } from "react";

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
  const targetWidth = (size ?? (large ? 1024 : 46)) <= 96 ? 128 : large ? 1024 : 512;
  const original = hash && hash !== failed;
  const src = original
    ? `/api/covers/${encodeURIComponent(hash)}?w=${targetWidth}`
    : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderCoverArtSvg(track ?? { album: "Grace" }))}`;
  const thumbFallback =
    large && original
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
      onError={original ? () => setFailed(hash) : undefined}
    />
  );
}

import type { Track } from "@grace/contracts";
import { useId, useState } from "react";

// Match Kotlin String.hashCode over UTF-16 code units, including surrogate pairs.
export function sky(seed: string) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (Math.imul(31, hash) + seed.charCodeAt(i)) | 0;
  return seed === "Grace" ? 232 : (hash & 65535) % 360;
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
  const id = useId();
  const hash = track?.coverHash;
  const targetWidth = (size ?? (large ? 512 : 46)) <= 96 ? 128 : 512;
  if (hash && hash !== failed)
    return (
      <img
        className="grace-thumb"
        draggable={false}
        alt=""
        loading={large ? "eager" : "lazy"}
        decoding="async"
        src={`/api/covers/${encodeURIComponent(hash)}?w=${targetWidth}`}
        onError={() => setFailed(hash)}
      />
    );
  const hue = sky(track?.album || "Grace");
  return (
    <svg aria-hidden="true" className="grace-thumb" viewBox="0 0 100 100">
      <defs>
        <linearGradient id={id} x2="0" y2="1">
          <stop stopColor={`hsl(${hue} 52% 34%)`} />
          <stop offset="1" stopColor={`hsl(${hue + 34} 80% 78%)`} />
        </linearGradient>
      </defs>
      <rect width="100" height="100" fill={`url(#${id})`} />
      <circle cx="62" cy="46" r="29" fill="#ffe4bb" />
      {[0, 1, 2].map((n) => (
        <path
          key={n}
          transform={`translate(0 ${n * 8.5})`}
          fill={`hsl(${hue} 48% ${42 - n * 11}%)`}
          d="M0 70C30 35 55 102 100 56V100H0Z"
        />
      ))}
      <path fill="white" d="M26 38Q40 35 46 43Q55 30 74 29Q52 39 46 53Q41 42 26 38" />
    </svg>
  );
}

import type { CSSProperties } from "react";

import { cn } from "../lib/cn.ts";

export interface CoverArtProps {
  readonly coverHash?: string | undefined;
  readonly seedText: string;
  readonly alt?: string;
  readonly className?: string;
  readonly imgClassName?: string;
  readonly sizes?: number;
  readonly loading?: "lazy" | "eager";
  readonly onImageLoad?: (image: HTMLImageElement) => void;
}

const hashHue = (seed: string): number => {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  // Keep fallback sleeves in warm studio palettes (amber, copper, sage, slate-indigo, plum).
  const palette = [28, 38, 155, 205, 330, 18, 225, 46];
  return palette[Math.abs(hash) % palette.length] ?? 32;
};

const monogramFor = (seed: string): string => {
  const trimmed = seed.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 1).toUpperCase() : "G";
};

export function CoverArt({
  coverHash,
  seedText,
  alt = "",
  className,
  imgClassName,
  sizes,
  loading = "lazy",
  onImageLoad,
}: CoverArtProps) {
  if (coverHash !== undefined) {
    return (
      <img
        className={cn("h-full w-full object-cover", imgClassName, className)}
        src={`/api/covers/${coverHash}`}
        alt={alt}
        width={sizes}
        height={sizes}
        loading={loading}
        crossOrigin="anonymous"
        onLoad={(event) => onImageLoad?.(event.currentTarget)}
      />
    );
  }

  const hue = hashHue(seedText);
  const style: CSSProperties = {
    backgroundImage: [
      `radial-gradient(125% 115% at 18% 12%, hsl(${hue} 44% 42%), hsl(${hue} 38% 18%) 72%)`,
      "repeating-linear-gradient(120deg, rgba(255,244,230,0.05) 0 1px, transparent 1px 6px)",
    ].join(", "),
  };

  return (
    <span
      aria-hidden="true"
      style={style}
      className={cn(
        "flex h-full w-full items-center justify-center font-serif italic text-ink/85 select-none",
        className,
      )}
    >
      {monogramFor(seedText)}
    </span>
  );
}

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
  const palette = [212, 262, 160, 342, 195, 28, 286, 178];
  return palette[Math.abs(hash) % palette.length] ?? 212;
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
    backgroundImage: `linear-gradient(135deg, hsl(${hue} 55% 42%), hsl(${(hue + 30) % 360} 42% 18%))`,
  };

  return (
    <span
      aria-hidden="true"
      style={style}
      className={cn(
        "flex h-full w-full items-center justify-center font-semibold tracking-tight text-white/85 select-none",
        className,
      )}
    >
      {monogramFor(seedText)}
    </span>
  );
}

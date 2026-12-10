import { coverGradientPalette, coverMonogram } from "@grace/client-runtime";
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

  const palette = coverGradientPalette(seedText);
  const style: CSSProperties = {
    backgroundImage: `linear-gradient(135deg, ${palette.startHex}, ${palette.endHex})`,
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
      {coverMonogram(seedText)}
    </span>
  );
}

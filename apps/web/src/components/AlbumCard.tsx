import { Play } from "lucide-react";

import { cn } from "../lib/cn.ts";
import { CoverArt } from "./CoverArt.tsx";

export interface AlbumSummary {
  readonly key: string;
  readonly album: string;
  readonly artist: string;
  readonly coverHash?: string | undefined;
  readonly trackCount: number;
  readonly firstTrackIndex: number;
}

export interface AlbumCardProps {
  readonly item: AlbumSummary;
  readonly isActive: boolean;
  readonly isSelectedFilter: boolean;
  readonly onOpenAlbum: () => void;
  readonly onPlayAlbum: () => void;
  readonly className?: string;
}

export function AlbumCard({
  item,
  isActive,
  isSelectedFilter,
  onOpenAlbum,
  onPlayAlbum,
  className,
}: AlbumCardProps) {
  return (
    <div
      className={cn(
        "group relative flex shrink-0 flex-col rounded-2xl p-2.5 transition-colors duration-150",
        isSelectedFilter ? "bg-white/[0.1] ring-1 ring-white/20" : "hover:bg-white/[0.05]",
        className,
      )}
    >
      <div
        className={cn(
          "relative aspect-square w-full overflow-hidden rounded-xl bg-elevated shadow-[0_10px_28px_rgba(0,0,0,0.45)]",
          isActive ? "ring-2 ring-[rgb(var(--grace-accent-rgb))]/75" : "ring-1 ring-white/[0.08]",
        )}
      >
        <button
          type="button"
          onClick={onOpenAlbum}
          aria-label={`View album ${item.album} by ${item.artist}`}
          className="block h-full w-full cursor-pointer border-0 bg-transparent p-0 text-left"
        >
          <CoverArt
            coverHash={item.coverHash}
            seedText={item.album}
            alt={`${item.album} cover`}
            imgClassName="transition-transform duration-300 group-hover:scale-[1.03]"
            className="text-3xl"
          />
        </button>

        {/* Quiet active equalizer badge on currently playing album */}
        {isActive ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-2.5 bottom-2.5 flex h-7 w-7 items-center justify-center rounded-full bg-black/70 backdrop-blur-md ring-1 ring-white/15 group-hover:opacity-0 transition-opacity"
          >
            <span className="flex h-3 items-end gap-[2px]">
              <span className="h-1.5 w-[2px] animate-[grace-eq_0.85s_ease-in-out_infinite] rounded-full bg-[rgb(var(--grace-accent-rgb))]" />
              <span className="h-3 w-[2px] animate-[grace-eq_0.68s_ease-in-out_0.16s_infinite] rounded-full bg-[rgb(var(--grace-accent-rgb))]" />
              <span className="h-2 w-[2px] animate-[grace-eq_0.78s_ease-in-out_0.3s_infinite] rounded-full bg-[rgb(var(--grace-accent-rgb))]" />
            </span>
          </span>
        ) : null}

        {/* Spotify / YT Music floating white Play button on hover/focus */}
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onPlayAlbum();
          }}
          aria-label={`Play ${item.album}`}
          className="absolute right-2.5 bottom-2.5 flex h-10 w-10 translate-y-1.5 cursor-pointer items-center justify-center rounded-full bg-white text-black opacity-0 shadow-[0_8px_24px_rgba(0,0,0,0.6)] transition-[opacity,transform] duration-200 hover:scale-105 active:scale-95 group-hover:translate-y-0 group-hover:opacity-100 focus-visible:translate-y-0 focus-visible:opacity-100"
        >
          <Play className="h-4.5 w-4.5 translate-x-[1px] fill-current" />
        </button>
      </div>

      <button
        type="button"
        onClick={onOpenAlbum}
        className="mt-2.5 block w-full cursor-pointer border-0 bg-transparent p-0 text-left"
      >
        <span className="block truncate text-[13.5px] font-semibold leading-snug tracking-[-0.01em] text-ink">
          {item.album}
        </span>
        <span className="mt-0.5 block truncate text-xs text-ink-secondary">{item.artist}</span>
      </button>
    </div>
  );
}
